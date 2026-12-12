"""1D-CNN transit shape classifier with Grad-CAM + calibrated XGBoost fusion + SHAP."""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

import batman
import joblib
import numpy as np
import pandas as pd
import shap
import torch
import torch.nn as nn
import torch.nn.functional as F
import xgboost as xgb
from sklearn.calibration import CalibratedClassifierCV
from sklearn.model_selection import GroupShuffleSplit
from torch.utils.data import DataLoader, TensorDataset
from xgboost import XGBClassifier

logger = logging.getLogger(__name__)

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = PROJECT_ROOT / "data"
MODELS_DIR = DATA_DIR / "models"
KOI_CSV_PATH = DATA_DIR / "koi_cumulative.csv"
VALIDATION_MANIFEST_PATH = DATA_DIR / "cache" / "validation" / "manifest.csv"

SOLAR_DENSITY_G_CM3 = 1.41
GRAVITATIONAL_CONST_CGS = 6.67430e-8
N_PHASE_BINS = 201

KOI_CATALOG_FEATURES = [
    "koi_period",
    "koi_depth",
    "koi_duration",
    "koi_model_snr",
    "koi_srho",
    "duration_ratio",
]

FEATURE_NAMES = [
    "snr",
    "sde",
    "depth_ppm",
    "duration_ratio",
    "odd_even_sigma",
    "secondary_sigma",
    "flat_bottom_fraction",
    "beta_red_noise",
    "cnn_prob",
]


class TransitCNN(nn.Module):
    """Lightweight 1D-CNN operating on 201-bin phase-folded local transit views."""

    def __init__(self) -> None:
        super().__init__()
        self.conv1 = nn.Conv1d(1, 16, kernel_size=7, padding=3)
        self.pool1 = nn.MaxPool1d(2)
        self.conv2 = nn.Conv1d(16, 32, kernel_size=5, padding=2)
        self.pool2 = nn.MaxPool1d(2)
        self.conv3 = nn.Conv1d(32, 64, kernel_size=5, padding=2)
        self.head = nn.Sequential(
            nn.Linear(64, 32),
            nn.ReLU(),
            nn.Dropout(0.15),
            nn.Linear(32, 1),
        )

    def forward_features(self, x: torch.Tensor) -> torch.Tensor:
        x = self.pool1(F.relu(self.conv1(x)))
        x = self.pool2(F.relu(self.conv2(x)))
        x = F.relu(self.conv3(x))
        return x

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        feats = self.forward_features(x)
        pooled = feats.mean(dim=-1)
        return self.head(pooled).squeeze(-1)


def prepare_local_view(
    folded_phase: np.ndarray,
    folded_flux: np.ndarray,
    duration_days: float,
    period_days: float,
    n_bins: int = N_PHASE_BINS,
) -> np.ndarray:
    """Bin a phase-folded transit curve into a centered 201-bin local view."""
    phase = np.asarray(folded_phase, dtype=np.float64)
    flux = np.asarray(folded_flux, dtype=np.float64)
    valid = np.isfinite(phase) & np.isfinite(flux)
    phase = phase[valid]
    flux = flux[valid]

    if len(phase) < 5:
        return np.ones(n_bins, dtype=np.float32)

    dur_phase = float(duration_days) / max(float(period_days), 1e-6)
    half_window = float(np.clip(2.5 * dur_phase, 0.002, 0.45))

    in_win = np.abs(phase) <= half_window
    if np.sum(in_win) < 5:
        in_win = np.ones(len(phase), dtype=bool)

    p_win = phase[in_win]
    f_win = flux[in_win]

    edges = np.linspace(-half_window, half_window, n_bins + 1)
    bin_idx = np.clip(np.digitize(p_win, edges) - 1, 0, n_bins - 1)
    binned = np.full(n_bins, np.nan, dtype=np.float64)
    for b in range(n_bins):
        pts = f_win[bin_idx == b]
        if len(pts) > 0:
            binned[b] = float(np.median(pts))

    finite = np.isfinite(binned)
    if np.sum(finite) >= 2:
        x_grid = np.arange(n_bins, dtype=np.float64)
        binned = np.interp(x_grid, x_grid[finite], binned[finite])
    else:
        binned = np.ones(n_bins, dtype=np.float64)

    return binned.astype(np.float32)


def _normalize_view_for_cnn(view_201: np.ndarray) -> np.ndarray:
    """Center baseline at 0 and scale dip depth so CNN focuses on transit morphology."""
    arr = np.asarray(view_201, dtype=np.float64).reshape(-1)
    if len(arr) != N_PHASE_BINS:
        arr = np.interp(
            np.linspace(0.0, 1.0, N_PHASE_BINS),
            np.linspace(0.0, 1.0, len(arr)),
            arr,
        )

    wings = np.concatenate([arr[:35], arr[-35:]])
    baseline = float(np.median(wings))
    wing_mad = 1.4826 * float(np.median(np.abs(wings - baseline)))
    centered = arr - baseline

    center_depth = float(max(0.0, -np.percentile(centered[70:131], 5)))
    full_span = float(np.max(np.abs(centered)))
    scale = max(center_depth, 3.0 * wing_mad, 0.25 * full_span, 1e-5)
    normed = np.clip(centered / scale, -2.5, 2.5)
    return normed.astype(np.float32)


def _generate_ar1_noise(rng: np.random.Generator, n: int, sigma: float, rho: float) -> np.ndarray:
    """Generate correlated AR(1) red noise."""
    eps = rng.normal(0.0, sigma, size=n)
    out = np.empty(n, dtype=np.float64)
    out[0] = eps[0]
    scale = np.sqrt(max(1.0 - rho * rho, 1e-4))
    for i in range(1, n):
        out[i] = rho * out[i - 1] + scale * eps[i]
    return out


def _simulate_batman_view(
    rng: np.random.Generator,
    rp: float,
    b_impact: float,
    a_rs: float,
    phase_span: float,
    t0_shift: float = 0.0,
) -> np.ndarray:
    """Simulate a 201-bin batman transit view."""
    params = batman.TransitParams()
    params.per = 5.0
    params.t0 = float(t0_shift) * params.per
    params.rp = float(rp)
    params.a = float(a_rs)
    cos_i = np.clip(b_impact / max(a_rs, 1.05), -0.999, 0.999)
    params.inc = float(np.degrees(np.arccos(cos_i)))
    params.ecc = 0.0
    params.w = 90.0
    params.u = [float(rng.uniform(0.25, 0.55)), float(rng.uniform(0.10, 0.35))]
    params.limb_dark = "quadratic"

    phase = np.linspace(-phase_span, phase_span, N_PHASE_BINS)
    t = phase * params.per
    model = batman.TransitModel(params, t)
    return np.asarray(model.light_curve(params), dtype=np.float64)


def generate_synthetic_cnn_dataset(
    n_samples: int = 2400,
    seed: int = 42,
) -> tuple[np.ndarray, np.ndarray]:
    """Generate 201-bin local views for U-transits vs. V-grazing, EB, odd/even, and red noise."""
    rng = np.random.default_rng(seed)
    n_pos = n_samples // 2
    n_neg = n_samples - n_pos

    X_list: list[np.ndarray] = []
    y_list: list[float] = []

    # Positive class: limb-darkened U-shaped planetary transits
    for _ in range(n_pos):
        rp = float(rng.uniform(0.015, 0.11))
        b = float(rng.uniform(0.0, 0.65))
        a_rs = float(rng.uniform(5.0, 35.0))
        dur_approx = (1.0 / np.pi) * np.sqrt(max((1.0 + rp) ** 2 - b * b, 0.05)) / a_rs
        phase_span = max(2.5 * dur_approx, 0.003)
        t0_shift = float(rng.normal(0.0, 0.05 * dur_approx))
        clean_lc = _simulate_batman_view(rng, rp=rp, b_impact=b, a_rs=a_rs, phase_span=phase_span, t0_shift=t0_shift)

        depth = max(1.0 - float(np.min(clean_lc)), 1e-4)
        noise_level = depth * float(rng.uniform(0.03, 0.38))
        noise = _generate_ar1_noise(rng, N_PHASE_BINS, sigma=noise_level, rho=float(rng.uniform(0.0, 0.40)))
        X_list.append(_normalize_view_for_cnn(clean_lc + noise))
        y_list.append(1.0)

    # Negative class: 4 false-positive archetypes
    for i in range(n_neg):
        kind = i % 4
        if kind == 0:
            # V-shaped grazing transit / grazing eclipsing binary
            rp = float(rng.uniform(0.18, 0.50))
            b = float(rng.uniform(0.86, 1.0 + 0.6 * rp))
            a_rs = float(rng.uniform(3.5, 18.0))
            dur_approx = (1.0 / np.pi) * np.sqrt(max((1.0 + rp) ** 2 - b * b, 0.02)) / a_rs
            phase_span = max(2.5 * dur_approx, 0.003)
            clean_lc = _simulate_batman_view(rng, rp=rp, b_impact=b, a_rs=a_rs, phase_span=phase_span)
            depth = max(1.0 - float(np.min(clean_lc)), 1e-4)
            noise = _generate_ar1_noise(rng, N_PHASE_BINS, sigma=depth * float(rng.uniform(0.03, 0.18)), rho=0.25)
            view = clean_lc + noise
        elif kind == 1:
            # Eclipsing binary with asymmetric secondary/blended dip or wing distortion
            rp = float(rng.uniform(0.10, 0.30))
            b = float(rng.uniform(0.5, 0.95))
            a_rs = float(rng.uniform(4.0, 15.0))
            dur_approx = (1.0 / np.pi) * np.sqrt(max((1.0 + rp) ** 2 - b * b, 0.05)) / a_rs
            phase_span = max(2.5 * dur_approx, 0.003)
            primary = _simulate_batman_view(rng, rp=rp, b_impact=b, a_rs=a_rs, phase_span=phase_span)
            sec_shift = float(rng.choice([-1.0, 1.0]) * rng.uniform(0.8, 1.6) * dur_approx)
            secondary = _simulate_batman_view(
                rng, rp=rp * float(rng.uniform(0.45, 0.85)), b_impact=b, a_rs=a_rs, phase_span=phase_span, t0_shift=sec_shift
            )
            clean_lc = primary * secondary
            depth = max(1.0 - float(np.min(clean_lc)), 1e-4)
            noise = _generate_ar1_noise(rng, N_PHASE_BINS, sigma=depth * 0.08, rho=0.3)
            view = clean_lc + noise
        elif kind == 2:
            # Odd/even depth mismatch (step-like double profile + elevated in-transit dispersion)
            rp_odd = float(rng.uniform(0.06, 0.16))
            rp_even = rp_odd * float(rng.uniform(0.40, 0.65))
            a_rs = float(rng.uniform(5.0, 20.0))
            b = float(rng.uniform(0.2, 0.7))
            dur_approx = (1.0 / np.pi) * np.sqrt(max((1.0 + rp_odd) ** 2 - b * b, 0.05)) / a_rs
            phase_span = max(2.5 * dur_approx, 0.003)
            lc_odd = _simulate_batman_view(rng, rp=rp_odd, b_impact=b, a_rs=a_rs, phase_span=phase_span)
            lc_even = _simulate_batman_view(rng, rp=rp_even, b_impact=b, a_rs=a_rs, phase_span=phase_span)
            # Alternating odd/even cadence pattern inside folded view creates jagged/mismatched floor
            idx = np.arange(N_PHASE_BINS)
            mixed = np.where(idx % 2 == 0, lc_odd, lc_even)
            # Also add slight off-center phase jitter / secondary asymmetry
            wing_dip = 1.0 - (1.0 - lc_odd) * 0.3 * np.exp(-0.5 * ((idx - 145) / 8.0) ** 2)
            view = mixed * wing_dip + rng.normal(0.0, 0.0005, N_PHASE_BINS)
        else:
            # Red-noise non-transit / sinusoidal variability / spike artifact
            t_grid = np.linspace(-1.0, 1.0, N_PHASE_BINS)
            freq = float(rng.uniform(1.0, 3.5))
            phase0 = float(rng.uniform(0.0, 2.0 * np.pi))
            sine_wave = 1.0 + 0.002 * np.sin(2.0 * np.pi * freq * t_grid + phase0)
            red = _generate_ar1_noise(rng, N_PHASE_BINS, sigma=0.002, rho=float(rng.uniform(0.65, 0.92)))
            view = sine_wave + red
            if rng.random() < 0.4:
                # Single-point or 2-point glitch
                g_idx = int(rng.integers(75, 125))
                view[g_idx : g_idx + 2] -= float(rng.uniform(0.004, 0.01))

        X_list.append(_normalize_view_for_cnn(view))
        y_list.append(0.0)

    X = np.stack(X_list)[:, np.newaxis, :]
    y = np.asarray(y_list, dtype=np.float32)

    perm = rng.permutation(len(y))
    return X[perm], y[perm]


def split_validation_manifest(
    manifest_path: Path = VALIDATION_MANIFEST_PATH,
    test_size: float = 0.40,
    seed: int = 42,
) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Split cached validation manifest strictly by star_id (60% train / 40% unseen test)."""
    df = pd.read_csv(manifest_path)
    if len(df) == 0:
        return df.copy(), df.copy()

    train_parts: list[pd.DataFrame] = []
    test_parts: list[pd.DataFrame] = []

    for _mission, grp_df in df.groupby("mission", sort=True):
        grp_df = grp_df.reset_index(drop=True)
        unique_stars = grp_df["star_id"].nunique()
        if unique_stars < 2:
            test_parts.append(grp_df)
            continue
        splitter = GroupShuffleSplit(n_splits=1, test_size=test_size, random_state=seed)
        tr_idx, te_idx = next(splitter.split(grp_df, grp_df["label"], groups=grp_df["star_id"]))
        train_parts.append(grp_df.iloc[tr_idx])
        test_parts.append(grp_df.iloc[te_idx])

    train_df = pd.concat(train_parts, ignore_index=True) if train_parts else df.iloc[0:0].copy()
    test_df = pd.concat(test_parts, ignore_index=True) if test_parts else df.iloc[0:0].copy()
    return train_df, test_df


def extract_real_cnn_views(
    train_manifest: pd.DataFrame,
    seed: int = 42,
) -> tuple[np.ndarray, np.ndarray]:
    """Extract detrended 201-bin local transit views from the 60% validation training split."""
    from kyber.clean import clean_lightcurve

    rng = np.random.default_rng(seed)
    X_real: list[np.ndarray] = []
    y_real: list[float] = []

    for _, row in train_manifest.iterrows():
        pq_path = PROJECT_ROOT / str(row["parquet_path"])
        if not pq_path.exists():
            continue
        try:
            lc_df = pd.read_parquet(pq_path)
            t = lc_df["time"].to_numpy(dtype=np.float64)
            f = lc_df["flux"].to_numpy(dtype=np.float64)
            fe = lc_df["flux_err"].to_numpy(dtype=np.float64)

            period = float(row["known_period"])
            t0 = float(row["known_t0"])
            if str(row["mission"]).lower() == "tess" and t0 > 2400000.0:
                t0 -= 2457000.0
            dur_days = max(float(row["known_duration_hr"]) / 24.0, 0.02)
            label = int(row["label"])

            cleaned = clean_lightcurve(t, f, fe, period=period, t0=t0, duration=dur_days)
            phase = ((cleaned.time - t0 + 0.5 * period) % period) / period - 0.5
            dur_phase = dur_days / max(period, 1e-6)
            n_in_tr = int(np.sum(np.abs(phase) <= 0.5 * dur_phase))
            if label == 1 and n_in_tr < 3:
                continue

            raw_view = prepare_local_view(phase, cleaned.flux, dur_days, period, n_bins=N_PHASE_BINS)
            norm_view = _normalize_view_for_cnn(raw_view)

            # Original + mirrored augmentation
            for aug in (norm_view, norm_view[::-1].copy()):
                X_real.append(aug)
                y_real.append(float(label))
                noisy = np.clip(aug + rng.normal(0.0, 0.04, size=N_PHASE_BINS).astype(np.float32), -2.5, 2.5)
                X_real.append(noisy)
                y_real.append(float(label))
        except Exception as exc:
            logger.debug("Skipping real CNN view extraction for %s: %s", row.get("target_id"), exc)
            continue

    if not X_real:
        return np.empty((0, 1, N_PHASE_BINS), dtype=np.float32), np.empty((0,), dtype=np.float32)

    X_arr = np.stack(X_real)[:, np.newaxis, :].astype(np.float32)
    y_arr = np.asarray(y_real, dtype=np.float32)
    return X_arr, y_arr


def train_transit_cnn(
    n_samples: int = 2400,
    epochs: int = 18,
    batch_size: int = 64,
    lr: float = 1.5e-3,
    seed: int = 42,
    real_X: np.ndarray | None = None,
    real_y: np.ndarray | None = None,
) -> TransitCNN:
    """Train the lightweight PyTorch 1D-CNN on synthetic + real 201-bin views."""
    torch.manual_seed(seed)
    X_syn, y_syn = generate_synthetic_cnn_dataset(n_samples=n_samples, seed=seed)

    if real_X is not None and real_y is not None and len(real_X) > 0:
        # Repeat real views 3x so real Kepler/TESS morphology carries strong weight alongside synthetic shapes
        X_rep = np.repeat(real_X, 3, axis=0)
        y_rep = np.repeat(real_y, 3, axis=0)
        X = np.concatenate([X_syn, X_rep], axis=0)
        y = np.concatenate([y_syn, y_rep], axis=0)
        rng = np.random.default_rng(seed)
        perm = rng.permutation(len(y))
        X, y = X[perm], y[perm]
    else:
        X, y = X_syn, y_syn

    dataset = TensorDataset(torch.from_numpy(X), torch.from_numpy(y))
    loader = DataLoader(dataset, batch_size=batch_size, shuffle=True)

    model = TransitCNN()
    optimizer = torch.optim.Adam(model.parameters(), lr=lr, weight_decay=1e-4)
    criterion = nn.BCEWithLogitsLoss()

    model.train()
    for _ in range(epochs):
        for xb, yb in loader:
            optimizer.zero_grad()
            logits = model(xb)
            loss = criterion(logits, yb)
            loss.backward()
            optimizer.step()

    model.eval()
    return model


def _expected_duration_hours(period_days: float, srho: float) -> float:
    """Kepler's 3rd Law central transit duration expectation in hours."""
    rho = float(srho) if np.isfinite(srho) and srho > 0.0 else SOLAR_DENSITY_G_CM3
    p_sec = max(float(period_days), 1e-4) * 86400.0
    a_rs = ((GRAVITATIONAL_CONST_CGS * rho * (p_sec ** 2)) / (3.0 * np.pi)) ** (1.0 / 3.0)
    arg = min(0.999, 1.02 / max(a_rs, 1.05))
    return float((period_days / np.pi) * np.arcsin(arg) * 24.0)


def build_leakfree_koi_catalog_matrix(
    koi_df: pd.DataFrame,
) -> tuple[pd.DataFrame, np.ndarray, np.ndarray, pd.DataFrame]:
    """Build KOI benchmark matrix using ONLY measured physical observables (zero koi_fpflag_*)."""
    labeled = koi_df[koi_df["koi_disposition"].isin(["CONFIRMED", "FALSE POSITIVE"])].copy()
    labeled = labeled.reset_index(drop=True)

    period = labeled["koi_period"].clip(lower=0.1).to_numpy(dtype=np.float64)
    depth_med = float(labeled["koi_depth"].median())
    depth_ppm = labeled["koi_depth"].fillna(depth_med).clip(lower=1.0).to_numpy(dtype=np.float64)
    duration_h = labeled["koi_duration"].clip(lower=0.1).to_numpy(dtype=np.float64)
    snr_med = float(labeled["koi_model_snr"].median())
    snr = labeled["koi_model_snr"].fillna(snr_med).clip(lower=0.5).to_numpy(dtype=np.float64)
    srho = labeled["koi_srho"].fillna(SOLAR_DENSITY_G_CM3).clip(lower=0.01).to_numpy(dtype=np.float64)

    expected_h = np.array([_expected_duration_hours(p, r) for p, r in zip(period, srho)], dtype=np.float64)
    duration_ratio = np.clip(duration_h / np.maximum(expected_h, 0.05), 0.05, 10.0)

    X = pd.DataFrame(
        {
            "koi_period": period,
            "koi_depth": depth_ppm,
            "koi_duration": duration_h,
            "koi_model_snr": snr,
            "koi_srho": srho,
            "duration_ratio": duration_ratio,
        }
    )[KOI_CATALOG_FEATURES]

    y = (labeled["koi_disposition"] == "CONFIRMED").astype(int).to_numpy()
    groups = labeled["kepid"].to_numpy()
    return X, y, groups, labeled


def _cnn_prob_batch(cnn_model: TransitCNN, X_views: np.ndarray) -> np.ndarray:
    """Batch-score (N, 1, 201) views with TransitCNN."""
    if len(X_views) == 0:
        return np.empty((0,), dtype=np.float64)
    cnn_model.eval()
    with torch.no_grad():
        logits = cnn_model(torch.from_numpy(X_views.astype(np.float32)))
        probs = torch.sigmoid(logits).cpu().numpy().astype(np.float64)
    return np.clip(probs, 0.0, 1.0)


def extract_real_pipeline_features(
    train_manifest: pd.DataFrame,
    cnn_model: TransitCNN,
    cache_path: Path | None = None,
) -> tuple[pd.DataFrame, np.ndarray]:
    """Extract real 9-feature KYBER pipeline vectors from the 60% validation training stars."""
    if cache_path is not None and cache_path.exists():
        cached = pd.read_csv(cache_path)
        if len(cached) > 0 and set(FEATURE_NAMES + ["label"]).issubset(cached.columns):
            return cached[FEATURE_NAMES].copy(), cached["label"].to_numpy(dtype=int)

    from kyber.detect import detect_candidates
    from kyber.vet import vet_candidate

    rows: list[dict[str, Any]] = []
    labels: list[int] = []

    for _, row in train_manifest.iterrows():
        pq_path = PROJECT_ROOT / str(row["parquet_path"])
        if not pq_path.exists():
            continue
        try:
            lc_df = pd.read_parquet(pq_path)
            t = lc_df["time"].to_numpy(dtype=np.float64)
            f = lc_df["flux"].to_numpy(dtype=np.float64)
            fe = lc_df["flux_err"].to_numpy(dtype=np.float64)
            cands = detect_candidates(t, f, fe, max_planets=2)
            label = int(row["label"])
            known_p = float(row["known_period"])

            if not cands:
                # For FP stars with no transit detected, include a non-detection row
                if label == 0:
                    rows.append(
                        {
                            "snr": 3.0,
                            "sde": 3.0,
                            "depth_ppm": 50.0,
                            "duration_ratio": 1.0,
                            "odd_even_sigma": 0.5,
                            "secondary_sigma": 0.5,
                            "flat_bottom_fraction": 0.15,
                            "beta_red_noise": 1.8,
                            "cnn_prob": 0.08,
                        }
                    )
                    labels.append(0)
                continue

            # For confirmed planets, match candidate closest to known_period if multiple exist
            if label == 1:
                cand = min(cands, key=lambda c: abs(c.period - known_p) / max(known_p, 1e-6))
            else:
                cand = cands[0]

            vet_rep = vet_candidate(cand)
            local_201 = prepare_local_view(
                cand.folded_phase,
                cand.folded_flux,
                duration_days=cand.duration_days,
                period_days=cand.period,
            )
            norm_view = _normalize_view_for_cnn(local_201)[np.newaxis, np.newaxis, :]
            cnn_p = float(_cnn_prob_batch(cnn_model, norm_view)[0])

            gate_map = {g.gate_id: float(g.metric_value) for g in vet_rep.gates}
            rows.append(
                {
                    "snr": float(cand.snr),
                    "sde": float(cand.sde),
                    "depth_ppm": float(cand.depth_ppm),
                    "duration_ratio": float(gate_map.get("duration_anomaly", 1.0)),
                    "odd_even_sigma": float(gate_map.get("odd_even", 0.0)),
                    "secondary_sigma": float(gate_map.get("secondary_eclipse", 0.0)),
                    "flat_bottom_fraction": float(gate_map.get("v_shape", 0.5)),
                    "beta_red_noise": float(vet_rep.beta_red_noise),
                    "cnn_prob": cnn_p,
                }
            )
            labels.append(label)
        except Exception as exc:
            logger.debug("Skipping pipeline feature extraction for %s: %s", row.get("target_id"), exc)
            continue

    df_out = pd.DataFrame(rows, columns=FEATURE_NAMES)
    y_out = np.asarray(labels, dtype=int)
    if cache_path is not None and len(df_out) > 0:
        save_df = df_out.copy()
        save_df["label"] = y_out
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        save_df.to_csv(cache_path, index=False)
    return df_out, y_out


def generate_synthetic_fusion_dataset(
    cnn_model: TransitCNN,
    n_samples: int = 1600,
    seed: int = 42,
) -> tuple[pd.DataFrame, np.ndarray]:
    """Generate physics-simulated 9-feature fusion samples scored by TransitCNN (zero catalog flags)."""
    rng = np.random.default_rng(seed)
    X_views, y_views = generate_synthetic_cnn_dataset(n_samples=n_samples, seed=seed)
    cnn_probs = _cnn_prob_batch(cnn_model, X_views)

    rows: list[dict[str, float]] = []
    labels: list[int] = []

    for i in range(len(y_views)):
        y_i = int(y_views[i])
        cnn_p = float(cnn_probs[i])
        if y_i == 1:
            snr = float(np.exp(rng.uniform(np.log(8.5), np.log(250.0))))
            sde = float(np.clip(7.5 + 0.30 * snr + rng.normal(0.0, 2.0), 7.5, 60.0))
            depth_ppm = float(np.exp(rng.uniform(np.log(70.0), np.log(20000.0))))
            dur_ratio = float(rng.uniform(0.45, 1.38))
            oe_sig = float(abs(rng.normal(0.0, 0.75)))
            sec_sig = float(abs(rng.normal(0.0, 0.80)))
            flat_bot = float(rng.uniform(0.30, 0.82))
            beta_red = float(rng.uniform(1.0, 1.55))
        else:
            mode = i % 4
            snr = float(np.exp(rng.uniform(np.log(6.0), np.log(600.0))))
            sde = float(np.clip(5.0 + 0.25 * snr + rng.normal(0.0, 2.5), 4.0, 60.0))
            if mode == 0:
                # Eclipsing binary with odd/even or secondary eclipse
                depth_ppm = float(np.exp(rng.uniform(np.log(1500.0), np.log(250000.0))))
                dur_ratio = float(rng.uniform(0.40, 1.50))
                oe_sig = float(rng.uniform(3.2, 35.0)) if rng.random() < 0.6 else float(abs(rng.normal(0.0, 1.0)))
                sec_sig = float(rng.uniform(3.5, 85.0)) if rng.random() < 0.7 else float(abs(rng.normal(0.0, 1.0)))
                flat_bot = float(rng.uniform(0.06, 0.32))
                beta_red = float(rng.uniform(1.0, 2.5))
            elif mode == 1:
                # Grazing V-shape impostor
                depth_ppm = float(np.exp(rng.uniform(np.log(500.0), np.log(80000.0))))
                dur_ratio = float(rng.uniform(0.28, 1.45))
                oe_sig = float(abs(rng.normal(0.0, 1.2)))
                sec_sig = float(abs(rng.normal(0.0, 1.2)))
                flat_bot = float(rng.uniform(0.04, 0.23))
                beta_red = float(rng.uniform(1.0, 1.8))
            elif mode == 2:
                # Duration anomaly (background EB / giant star blend)
                depth_ppm = float(np.exp(rng.uniform(np.log(300.0), np.log(100000.0))))
                dur_ratio = float(rng.uniform(1.70, 4.50)) if rng.random() < 0.65 else float(rng.uniform(0.08, 0.23))
                oe_sig = float(abs(rng.normal(0.0, 1.2)))
                sec_sig = float(abs(rng.normal(0.0, 1.2)))
                flat_bot = float(rng.uniform(0.15, 0.55))
                beta_red = float(rng.uniform(1.0, 2.2))
            else:
                # Red-noise variability / non-transit artifact
                depth_ppm = float(np.exp(rng.uniform(np.log(80.0), np.log(3000.0))))
                dur_ratio = float(rng.uniform(0.30, 1.80))
                oe_sig = float(abs(rng.normal(0.0, 1.4)))
                sec_sig = float(abs(rng.normal(0.0, 1.4)))
                flat_bot = float(rng.uniform(0.05, 0.38))
                beta_red = float(rng.uniform(1.65, 5.0))

        rows.append(
            {
                "snr": snr,
                "sde": sde,
                "depth_ppm": depth_ppm,
                "duration_ratio": dur_ratio,
                "odd_even_sigma": oe_sig,
                "secondary_sigma": sec_sig,
                "flat_bottom_fraction": flat_bot,
                "beta_red_noise": beta_red,
                "cnn_prob": cnn_p,
            }
        )
        labels.append(y_i)

    return pd.DataFrame(rows, columns=FEATURE_NAMES), np.asarray(labels, dtype=int)


def train_and_save_models(
    koi_csv_path: Path = KOI_CSV_PATH,
    models_dir: Path = MODELS_DIR,
    seed: int = 42,
    validation_manifest_path: Path = VALIDATION_MANIFEST_PATH,
) -> dict[str, Any]:
    """Train 1D-CNN, leak-free 9-feature XGBoost fusion, and leak-free KOI catalog benchmark."""
    models_dir = Path(models_dir)
    models_dir.mkdir(parents=True, exist_ok=True)

    real_X_cnn: np.ndarray | None = None
    real_y_cnn: np.ndarray | None = None
    val_train = pd.DataFrame()
    if Path(validation_manifest_path).exists():
        val_train, _val_test = split_validation_manifest(validation_manifest_path, test_size=0.40, seed=seed)
        if len(val_train) > 0:
            real_X_cnn, real_y_cnn = extract_real_cnn_views(val_train, seed=seed)
            logger.info(
                "Extracted %d real 201-bin views from %d training validation stars.",
                len(real_X_cnn),
                int(val_train["star_id"].nunique()),
            )

    logger.info("Training 1D-CNN on synthetic + real 201-bin transit views...")
    cnn_model = train_transit_cnn(
        n_samples=2400,
        epochs=18,
        seed=seed,
        real_X=real_X_cnn,
        real_y=real_y_cnn,
    )
    torch.save(cnn_model.state_dict(), models_dir / "transit_cnn.pt")

    # 1. Train 9-feature live fusion XGBoost WITHOUT any koi_fpflag_* catalog flags
    X_syn, y_syn = generate_synthetic_fusion_dataset(cnn_model, n_samples=1600, seed=seed)
    if len(val_train) > 0:
        cache_feat_path = Path(validation_manifest_path).parent / "train_pipeline_features.csv"
        X_real_9, y_real_9 = extract_real_pipeline_features(val_train, cnn_model, cache_path=cache_feat_path)
        if len(X_real_9) > 0:
            X_real_rep = pd.concat([X_real_9] * 5, ignore_index=True)
            y_real_rep = np.tile(y_real_9, 5)
            X_fusion = pd.concat([X_syn, X_real_rep], ignore_index=True)[FEATURE_NAMES]
            y_fusion = np.concatenate([y_syn, y_real_rep])
        else:
            X_fusion, y_fusion = X_syn, y_syn
    else:
        X_fusion, y_fusion = X_syn, y_syn

    rng = np.random.default_rng(seed)
    perm = rng.permutation(len(y_fusion))
    X_fusion = X_fusion.iloc[perm].reset_index(drop=True)
    y_fusion = y_fusion[perm]

    xgb_params = dict(
        n_estimators=220,
        max_depth=4,
        learning_rate=0.06,
        subsample=0.85,
        colsample_bytree=0.85,
        eval_metric="logloss",
        random_state=seed,
        n_jobs=1,
    )

    calibrated_clf = CalibratedClassifierCV(
        estimator=XGBClassifier(**xgb_params),
        method="isotonic",
        cv=3,
    )
    calibrated_clf.fit(X_fusion, y_fusion)

    shap_clf = XGBClassifier(**xgb_params)
    shap_clf.fit(X_fusion, y_fusion)

    joblib.dump(calibrated_clf, models_dir / "xgb_calibrated.joblib")
    joblib.dump(shap_clf, models_dir / "xgb_shap.joblib")

    # 2. Train & evaluate leak-free KOI catalog benchmark on kepid-grouped split (zero koi_fpflag_*)
    logger.info("Loading KOI cumulative table from %s for leak-free catalog benchmark...", koi_csv_path)
    koi_df = pd.read_csv(koi_csv_path)
    X_koi, y_koi, groups_koi, _ = build_leakfree_koi_catalog_matrix(koi_df)

    splitter = GroupShuffleSplit(n_splits=1, test_size=0.20, random_state=seed)
    train_idx, test_idx = next(splitter.split(X_koi, y_koi, groups=groups_koi))
    X_koi_train, y_koi_train = X_koi.iloc[train_idx], y_koi[train_idx]
    X_koi_test, y_koi_test = X_koi.iloc[test_idx], y_koi[test_idx]

    koi_catalog_clf = CalibratedClassifierCV(
        estimator=XGBClassifier(**xgb_params),
        method="isotonic",
        cv=3,
    )
    koi_catalog_clf.fit(X_koi_train, y_koi_train)
    joblib.dump(koi_catalog_clf, models_dir / "xgb_koi_catalog.joblib")

    _ARTIFACT_CACHE.clear()

    meta = {
        "feature_names": FEATURE_NAMES,
        "koi_catalog_features": KOI_CATALOG_FEATURES,
        "zero_catalog_flags_used": True,
        "n_fusion_train_samples": int(len(X_fusion)),
        "n_real_train_stars": int(val_train["star_id"].nunique()) if len(val_train) else 0,
        "n_total": int(len(X_koi)),
        "n_train": int(len(X_koi_train)),
        "n_test": int(len(X_koi_test)),
        "n_unique_stars_train": int(len(np.unique(groups_koi[train_idx]))),
        "n_unique_stars_test": int(len(np.unique(groups_koi[test_idx]))),
        "positive_rate_train": float(np.mean(y_koi_train)),
        "positive_rate_test": float(np.mean(y_koi_test)),
    }
    (models_dir / "model_meta.json").write_text(json.dumps(meta, indent=2))

    return {
        "cnn_model": cnn_model,
        "calibrated_clf": calibrated_clf,
        "shap_clf": shap_clf,
        "koi_catalog_clf": koi_catalog_clf,
        "X_test": X_koi_test,
        "y_test": y_koi_test,
        "meta": meta,
    }


_ARTIFACT_CACHE: dict[str, Any] = {}


def load_models(models_dir: Path = MODELS_DIR) -> tuple[TransitCNN, CalibratedClassifierCV, XGBClassifier]:
    """Load trained 1D-CNN and XGBoost artifacts, training them if missing."""
    cache_key = str(Path(models_dir).resolve())
    if cache_key in _ARTIFACT_CACHE:
        return _ARTIFACT_CACHE[cache_key]

    cnn_path = Path(models_dir) / "transit_cnn.pt"
    cal_path = Path(models_dir) / "xgb_calibrated.joblib"
    shap_path = Path(models_dir) / "xgb_shap.joblib"

    if not (cnn_path.exists() and cal_path.exists() and shap_path.exists()):
        artifacts = train_and_save_models(models_dir=models_dir)
        bundle = (artifacts["cnn_model"], artifacts["calibrated_clf"], artifacts["shap_clf"])
    else:
        cnn_model = TransitCNN()
        cnn_model.load_state_dict(torch.load(cnn_path, map_location="cpu", weights_only=True))
        cnn_model.eval()
        calibrated_clf = joblib.load(cal_path)
        shap_clf = joblib.load(shap_path)
        bundle = (cnn_model, calibrated_clf, shap_clf)

    _ARTIFACT_CACHE[cache_key] = bundle
    return bundle


def predict_cnn_probability(
    folded_flux_201: np.ndarray,
    models_dir: Path = MODELS_DIR,
) -> float:
    """Predict transit probability in [0, 1] from a 201-bin folded local view."""
    cnn_model, _, _ = load_models(models_dir=models_dir)
    normed = _normalize_view_for_cnn(folded_flux_201)
    tensor = torch.from_numpy(normed[np.newaxis, np.newaxis, :])
    with torch.no_grad():
        logit = cnn_model(tensor)
        prob = float(torch.sigmoid(logit).item())
    return float(np.clip(prob, 0.0, 1.0))


def get_gradcam_weights(
    folded_flux_201: np.ndarray,
    models_dir: Path = MODELS_DIR,
) -> list[float]:
    """Compute normalized [0, 1] 1D Grad-CAM activations across the 201 phase bins."""
    cnn_model, _, _ = load_models(models_dir=models_dir)
    cnn_model.eval()

    normed = _normalize_view_for_cnn(folded_flux_201)
    x = torch.from_numpy(normed[np.newaxis, np.newaxis, :]).requires_grad_(True)

    activations: dict[str, torch.Tensor] = {}
    gradients: dict[str, torch.Tensor] = {}

    def fwd_hook(_module, _inp, out):
        activations["conv3"] = out

    def bwd_hook(_module, _grad_in, grad_out):
        gradients["conv3"] = grad_out[0]

    h_fwd = cnn_model.conv3.register_forward_hook(fwd_hook)
    h_bwd = cnn_model.conv3.register_full_backward_hook(bwd_hook)
    try:
        cnn_model.zero_grad()
        logit = cnn_model(x)
        logit.sum().backward()

        act = activations["conv3"].detach()
        grad = gradients["conv3"].detach()
        weights = grad.mean(dim=-1, keepdim=True)
        cam = F.relu((weights * act).sum(dim=1, keepdim=True))
        cam_up = F.interpolate(cam, size=N_PHASE_BINS, mode="linear", align_corners=False)
        cam_arr = cam_up.squeeze().cpu().numpy().astype(np.float64)
    finally:
        h_fwd.remove()
        h_bwd.remove()

    cam_min = float(np.min(cam_arr))
    cam_max = float(np.max(cam_arr))
    if cam_max > cam_min:
        cam_norm = (cam_arr - cam_min) / (cam_max - cam_min)
    else:
        cam_norm = np.zeros(N_PHASE_BINS, dtype=np.float64)

    return [float(v) for v in np.clip(cam_norm, 0.0, 1.0)]


def _extract_gate_metric(vet_result_dict: dict[str, Any], gate_id: str, default: float) -> float:
    """Extract a numeric metric from a serialized or dataclass vetting dictionary."""
    if gate_id in vet_result_dict and isinstance(vet_result_dict[gate_id], (int, float)):
        return float(vet_result_dict[gate_id])
    gates = vet_result_dict.get("gates", [])
    for g in gates:
        gid = g.get("gate_id") if isinstance(g, dict) else getattr(g, "gate_id", None)
        if gid == gate_id:
            val = g.get("metric_value") if isinstance(g, dict) else getattr(g, "metric_value", default)
            return float(val) if np.isfinite(val) else default
    return float(default)


def _extract_flags(vet_result_dict: dict[str, Any]) -> tuple[list[str], list[str]]:
    """Extract raised HARD and SOFT flag IDs from a vetting result dict."""
    if "hard_flags" in vet_result_dict and "soft_flags" in vet_result_dict:
        return list(vet_result_dict["hard_flags"]), list(vet_result_dict["soft_flags"])

    hard_flags: list[str] = []
    soft_flags: list[str] = []
    for g in vet_result_dict.get("gates", []):
        flagged = g.get("flagged") if isinstance(g, dict) else getattr(g, "flagged", False)
        if not flagged:
            continue
        sev = g.get("severity") if isinstance(g, dict) else getattr(g, "severity", "SOFT")
        gid = g.get("gate_id") if isinstance(g, dict) else getattr(g, "gate_id", "unknown")
        if sev == "HARD":
            hard_flags.append(gid)
        else:
            soft_flags.append(gid)
    return hard_flags, soft_flags


def score_candidate(
    candidate_dict: dict[str, Any],
    vet_result_dict: dict[str, Any],
    models_dir: Path = MODELS_DIR,
) -> dict[str, Any]:
    """Compute calibrated 0-100 score, 1D-CNN prob, Grad-CAM, SHAP, and final verdict."""
    _, calibrated_clf, shap_clf = load_models(models_dir=models_dir)

    if "folded_flux_201" in candidate_dict and candidate_dict["folded_flux_201"] is not None:
        local_view = np.asarray(candidate_dict["folded_flux_201"], dtype=np.float32)
    else:
        local_view = prepare_local_view(
            candidate_dict["folded_phase"],
            candidate_dict["folded_flux"],
            duration_days=float(candidate_dict.get("duration_days", candidate_dict.get("duration_hours", 2.0) / 24.0)),
            period_days=float(candidate_dict["period"]),
            n_bins=N_PHASE_BINS,
        )

    cnn_prob = predict_cnn_probability(local_view, models_dir=models_dir)
    gradcam_weights = get_gradcam_weights(local_view, models_dir=models_dir)

    snr_val = float(candidate_dict.get("snr", 10.0))
    sde_val = float(candidate_dict.get("sde", 10.0))
    depth_ppm = float(candidate_dict.get("depth_ppm", 500.0))

    duration_ratio = float(
        vet_result_dict.get(
            "duration_ratio",
            _extract_gate_metric(vet_result_dict, "duration_anomaly", 1.0),
        )
    )
    odd_even_sigma = float(
        vet_result_dict.get(
            "odd_even_sigma",
            _extract_gate_metric(vet_result_dict, "odd_even", float(candidate_dict.get("odd_even_mismatch", 0.0))),
        )
    )
    secondary_sigma = float(
        vet_result_dict.get(
            "secondary_sigma",
            _extract_gate_metric(vet_result_dict, "secondary_eclipse", 0.0),
        )
    )
    flat_bottom = float(
        vet_result_dict.get(
            "flat_bottom_fraction",
            _extract_gate_metric(vet_result_dict, "v_shape", 0.5),
        )
    )
    beta_red = float(vet_result_dict.get("beta_red_noise", 1.0))

    feature_row = pd.DataFrame(
        [
            {
                "snr": snr_val,
                "sde": sde_val,
                "depth_ppm": depth_ppm,
                "duration_ratio": duration_ratio,
                "odd_even_sigma": odd_even_sigma,
                "secondary_sigma": secondary_sigma,
                "flat_bottom_fraction": flat_bottom,
                "beta_red_noise": beta_red,
                "cnn_prob": cnn_prob,
            }
        ]
    )[FEATURE_NAMES]

    prob = float(calibrated_clf.predict_proba(feature_row)[0, 1])
    calibrated_score = float(np.clip(prob * 100.0, 0.0, 100.0))

    try:
        explainer = shap.TreeExplainer(shap_clf)
        raw_shap = explainer.shap_values(feature_row)
        if isinstance(raw_shap, list):
            shap_arr = np.asarray(raw_shap[-1])[0]
        else:
            shap_arr = np.asarray(raw_shap)[0]
    except Exception:
        # XGBoost >= 3.x serializes base_score as '[...]' which breaks older shap.TreeExplainer;
        # XGBoost's native pred_contribs=True computes the exact TreeSHAP values.
        dmat = xgb.DMatrix(feature_row)
        contribs = shap_clf.get_booster().predict(dmat, pred_contribs=True)
        shap_arr = np.asarray(contribs)[0, :-1]
    shap_dict = {name: float(val) for name, val in zip(FEATURE_NAMES, shap_arr)}

    hard_flags, soft_flags = _extract_flags(vet_result_dict)
    if len(hard_flags) > 0:
        final_verdict = "LIKELY FALSE POSITIVE"
    elif calibrated_score >= 80.0 and len(soft_flags) == 0:
        final_verdict = "PLANET CANDIDATE"
    else:
        final_verdict = "NEEDS REVIEW"

    return {
        "calibrated_score": calibrated_score,
        "cnn_prob": cnn_prob,
        "gradcam_weights": gradcam_weights,
        "folded_flux_201": [float(v) for v in local_view],
        "shap_values": shap_dict,
        "hard_flags": hard_flags,
        "soft_flags": soft_flags,
        "final_verdict": final_verdict,
    }
