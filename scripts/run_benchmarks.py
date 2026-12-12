"""Train KYBER models, run KOI + injection-recovery benchmarks, and precompute 5 demo star results."""

from __future__ import annotations

import json
import logging
import sys
import time
from dataclasses import asdict
from pathlib import Path
from typing import Any

import batman
import numpy as np
import pandas as pd
from astropy.timeseries import BoxLeastSquares
from sklearn.metrics import (
    average_precision_score,
    confusion_matrix,
    f1_score,
    precision_recall_curve,
    precision_score,
    recall_score,
)
from transitleastsquares.grid import period_grid

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from kyber.clean import clean_lightcurve, naive_detrend
from kyber.detect import TransitCandidate, detect_candidates
from kyber.ingest import CACHE_DIR, DATA_DIR, load_parquet
from kyber.model import (
    GRAVITATIONAL_CONST_CGS,
    MODELS_DIR,
    SOLAR_DENSITY_G_CM3,
    VALIDATION_MANIFEST_PATH,
    prepare_local_view,
    score_candidate,
    split_validation_manifest,
    train_and_save_models,
)
from kyber.vet import VettingReport, vet_candidate

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger(__name__)

DEMO_TARGETS = [
    "Kepler-10",
    "Kepler-90",
    "TOI-700",
    "EB-Impostor-1",
    "EB-Impostor-2",
]


def evaluate_koi_holdout(artifacts: dict[str, Any]) -> dict[str, Any]:
    """Evaluate leak-free KOI catalog classifier on the kepid-grouped test split."""
    cal_clf = artifacts.get("koi_catalog_clf") or artifacts["calibrated_clf"]
    X_test = artifacts["X_test"]
    y_test = artifacts["y_test"]

    y_prob = cal_clf.predict_proba(X_test)[:, 1]
    y_pred = (y_prob >= 0.5).astype(int)

    precision = float(precision_score(y_test, y_pred, zero_division=0))
    recall = float(recall_score(y_test, y_pred, zero_division=0))
    f1 = float(f1_score(y_test, y_pred, zero_division=0))
    pr_auc = float(average_precision_score(y_test, y_prob))
    cm = confusion_matrix(y_test, y_pred).tolist()

    pr_prec, pr_rec, pr_thresh = precision_recall_curve(y_test, y_prob)
    if len(pr_prec) > 200:
        idx = np.linspace(0, len(pr_prec) - 1, 200, dtype=int)
        pr_prec_ds = pr_prec[idx]
        pr_rec_ds = pr_rec[idx]
    else:
        pr_prec_ds = pr_prec
        pr_rec_ds = pr_rec

    return {
        "meta": artifacts["meta"],
        "precision": precision,
        "recall": recall,
        "f1": f1,
        "pr_auc": pr_auc,
        "confusion_matrix": cm,
        "pr_curve": {
            "precision": [float(v) for v in pr_prec_ds],
            "recall": [float(v) for v in pr_rec_ds],
            "n_thresholds": int(len(pr_thresh)),
        },
    }


def run_injection_recovery_benchmark(seed: int = 42) -> dict[str, Any]:
    """Inject synthetic batman transits on a 10x10 Depth x Period grid and measure recovery."""
    rng = np.random.default_rng(seed)

    # 90-day quiet Kepler-like star at 29.42-min cadence (~4,405 points)
    cadence_days = 29.42 / 1440.0
    time_arr = np.arange(0.0, 90.0, cadence_days, dtype=np.float64)
    noise_sigma = 110e-6  # 110 ppm per cadence
    stellar_var = 1.0 + 6.0e-4 * np.sin(2.0 * np.pi * time_arr / 14.3)
    base_flux = stellar_var + rng.normal(0.0, noise_sigma, size=len(time_arr))
    flux_err = np.full(len(time_arr), noise_sigma, dtype=np.float64)

    depths_ppm = np.round(np.geomspace(100.0, 5000.0, 10), 1)
    periods_days = np.round(np.linspace(1.0, 30.0, 10), 2)

    span = float(time_arr[-1] - time_arr[0])
    pgrid = period_grid(
        R_star=1.0,
        M_star=1.0,
        time_span=span,
        period_min=0.5,
        period_max=35.0,
        oversampling_factor=1.5,
        n_transits_min=2,
    )
    durations = np.geomspace(0.03, 0.35, 6)

    recovery_matrix = np.zeros((len(depths_ppm), len(periods_days)), dtype=int)
    snr_matrix = np.zeros((len(depths_ppm), len(periods_days)), dtype=float)
    period_err_matrix = np.zeros((len(depths_ppm), len(periods_days)), dtype=float)

    for i, depth_ppm in enumerate(depths_ppm):
        for j, period in enumerate(periods_days):
            p_sec = float(period) * 86400.0
            a_rs = ((GRAVITATIONAL_CONST_CGS * SOLAR_DENSITY_G_CM3 * (p_sec ** 2)) / (3.0 * np.pi)) ** (1.0 / 3.0)

            params = batman.TransitParams()
            params.t0 = float(0.37 * period)
            params.per = float(period)
            params.rp = float(np.sqrt(depth_ppm * 1e-6))
            params.a = float(a_rs)
            params.inc = 89.5
            params.ecc = 0.0
            params.w = 90.0
            params.u = [0.4, 0.25]
            params.limb_dark = "quadratic"

            model = batman.TransitModel(params, time_arr)
            transit_lc = np.asarray(model.light_curve(params), dtype=np.float64)
            injected_flux = base_flux * transit_lc

            in_tr = transit_lc < 1.0 - 1e-6
            n_in = int(np.sum(in_tr))
            expected_snr = float(((depth_ppm * 1e-6) / noise_sigma) * np.sqrt(max(n_in, 1)))
            snr_matrix[i, j] = expected_snr

            cleaned = clean_lightcurve(time_arr, injected_flux, flux_err)
            bls = BoxLeastSquares(cleaned.time, cleaned.flux, dy=cleaned.flux_err)
            bls_res = bls.power(pgrid, durations, objective="snr", method="fast")
            det_period = float(bls_res.period[np.argmax(bls_res.power)])

            rel_err = abs(det_period - float(period)) / float(period)
            period_err_matrix[i, j] = float(rel_err)
            recovery_matrix[i, j] = int(rel_err < 0.01)

    snr_ge_mask = snr_matrix >= 7.1
    n_snr_ge = int(np.sum(snr_ge_mask))
    recovery_rate_snr_ge_7_1 = (
        float(np.mean(recovery_matrix[snr_ge_mask])) if n_snr_ge > 0 else 0.0
    )

    return {
        "depths_ppm": [float(d) for d in depths_ppm],
        "periods_days": [float(p) for p in periods_days],
        "recovery_matrix": recovery_matrix.tolist(),
        "snr_matrix": np.round(snr_matrix, 2).tolist(),
        "period_error_matrix": np.round(period_err_matrix, 5).tolist(),
        "n_cells_snr_ge_7_1": n_snr_ge,
        "recovery_rate_snr_ge_7_1": recovery_rate_snr_ge_7_1,
        "overall_recovery_rate": float(np.mean(recovery_matrix)),
    }


def _downsample_series(time_arr: np.ndarray, values_dict: dict[str, np.ndarray], max_points: int = 2400) -> dict[str, list[float]]:
    """Downsample aligned arrays uniformly for lightweight JSON serialization."""
    n = len(time_arr)
    if n <= max_points:
        idx = np.arange(n)
    else:
        idx = np.linspace(0, n - 1, max_points, dtype=int)
    out = {"time": [float(v) for v in time_arr[idx]]}
    for key, arr in values_dict.items():
        out[key] = [float(v) for v in arr[idx]]
    return out


def _serialize_candidate(cand: TransitCandidate, vet_rep: VettingReport, score_res: dict[str, Any]) -> dict[str, Any]:
    """Serialize a scored TransitCandidate and VettingReport for demo_results.json."""
    cand_dict = {
        "candidate_index": int(cand.candidate_index),
        "period": float(cand.period),
        "t0": float(cand.t0),
        "depth_ppm": float(cand.depth_ppm),
        "depth_ppm_err": float(vet_rep.depth_ppm_err),
        "duration_days": float(cand.duration_days),
        "duration_hours": float(cand.duration_hours),
        "duration_hours_err": float(vet_rep.duration_hours_err),
        "sde": float(cand.sde),
        "tls_sde": float(cand.tls_sde),
        "bls_sde": float(cand.bls_sde),
        "snr": float(cand.snr),
        "snr_red_corrected": float(vet_rep.snr_red_corrected),
        "beta_red_noise": float(vet_rep.beta_red_noise),
        "odd_even_mismatch": float(cand.odd_even_mismatch),
        "depth_odd_ppm": float(cand.depth_odd_ppm),
        "depth_even_ppm": float(cand.depth_even_ppm),
        "rp_rs": float(cand.rp_rs),
        "a_rs": float(cand.a_rs),
        "inc_deg": float(cand.inc_deg),
        "impact_parameter": float(cand.impact_parameter),
    }

    # Downsample phase-folded points to keep JSON responsive
    n_fold = len(cand.folded_phase)
    f_idx = np.linspace(0, n_fold - 1, min(n_fold, 1500), dtype=int)
    cand_dict["folded"] = {
        "phase": [float(v) for v in cand.folded_phase[f_idx]],
        "flux": [float(v) for v in cand.folded_flux[f_idx]],
        "model_phase": [float(v) for v in cand.model_phase],
        "model_flux": [float(v) for v in cand.model_flux],
    }

    # Downsample BLS periodogram for plotting
    n_bls = len(cand.bls_periods)
    b_idx = np.linspace(0, n_bls - 1, min(n_bls, 1000), dtype=int)
    # Keep sure peak is included
    peak_idx = int(np.argmax(cand.bls_power))
    if peak_idx not in b_idx:
        b_idx = np.sort(np.unique(np.append(b_idx, peak_idx)))
    cand_dict["bls_periodogram"] = {
        "periods": [float(v) for v in cand.bls_periods[b_idx]],
        "power": [float(v) for v in cand.bls_power[b_idx]],
    }

    cand_dict["vetting"] = {
        "gates": [asdict(g) for g in vet_rep.gates],
        "hard_flags": list(vet_rep.hard_flags),
        "soft_flags": list(vet_rep.soft_flags),
        "summary_reasons": list(vet_rep.summary_reasons),
    }
    cand_dict["ml"] = {
        "calibrated_score": float(score_res["calibrated_score"]),
        "cnn_prob": float(score_res["cnn_prob"]),
        "gradcam_weights": score_res["gradcam_weights"],
        "folded_flux_201": score_res["folded_flux_201"],
        "shap_values": score_res["shap_values"],
        "final_verdict": score_res["final_verdict"],
    }
    return cand_dict


def run_demo_stars_pipeline() -> dict[str, Any]:
    """Run full KYBER pipeline on all 5 cached demo stars and return JSON-ready dict."""
    results: dict[str, Any] = {}

    for label in DEMO_TARGETS:
        t0_star = time.perf_counter()
        logger.info("Running end-to-end KYBER pipeline on %s...", label)
        df = load_parquet(label)
        t_arr = df["time"].to_numpy(dtype=np.float64)
        f_arr = df["flux"].to_numpy(dtype=np.float64)
        fe_arr = df["flux_err"].to_numpy(dtype=np.float64)

        candidates = detect_candidates(t_arr, f_arr, fe_arr, max_planets=3)
        scored_candidates: list[dict[str, Any]] = []

        for cand in candidates:
            vet_rep = vet_candidate(cand)
            local_201 = prepare_local_view(
                cand.folded_phase,
                cand.folded_flux,
                duration_days=cand.duration_days,
                period_days=cand.period,
            )
            cand_input = {
                "period": cand.period,
                "duration_days": cand.duration_days,
                "duration_hours": cand.duration_hours,
                "depth_ppm": cand.depth_ppm,
                "snr": cand.snr,
                "sde": cand.sde,
                "odd_even_mismatch": cand.odd_even_mismatch,
                "folded_phase": cand.folded_phase,
                "folded_flux": cand.folded_flux,
                "folded_flux_201": local_201,
            }
            vet_input = {
                "gates": [asdict(g) for g in vet_rep.gates],
                "hard_flags": vet_rep.hard_flags,
                "soft_flags": vet_rep.soft_flags,
                "beta_red_noise": vet_rep.beta_red_noise,
            }
            score_res = score_candidate(cand_input, vet_input)
            scored_candidates.append(_serialize_candidate(cand, vet_rep, score_res))

        # Naive vs transit-safe comparison using primary candidate if available
        if candidates:
            lead = candidates[0]
            clean_res = lead.clean_result
            naive_res = naive_detrend(t_arr, f_arr, fe_arr, window_days=0.35)
            ph_n = ((naive_res.time - lead.t0 + 0.5 * lead.period) % lead.period) / lead.period - 0.5
            ph_k = ((clean_res.time - lead.t0 + 0.5 * lead.period) % lead.period) / lead.period - 0.5
            core_w = 0.25 * (lead.duration_days / lead.period)
            n_core = np.abs(ph_n) <= core_w
            k_core = np.abs(ph_k) <= core_w
            naive_depth_ppm = float((1.0 - np.median(naive_res.flux[n_core])) * 1e6) if np.any(n_core) else 0.0
            kyber_depth_ppm = float((1.0 - np.median(clean_res.flux[k_core])) * 1e6) if np.any(k_core) else 0.0
        else:
            clean_res = clean_lightcurve(t_arr, f_arr, fe_arr)
            naive_res = naive_detrend(t_arr, f_arr, fe_arr, window_days=0.35)
            naive_depth_ppm = 0.0
            kyber_depth_ppm = 0.0

        elapsed = time.perf_counter() - t0_star
        results[label] = {
            "label": label,
            "n_points": int(len(df)),
            "time_span_days": float(t_arr[-1] - t_arr[0]),
            "runtime_sec": round(elapsed, 2),
            "depth_comparison": {
                "naive_depth_ppm": naive_depth_ppm,
                "kyber_depth_ppm": kyber_depth_ppm,
            },
            "raw_series": _downsample_series(
                clean_res.raw_time,
                {"flux": clean_res.raw_flux, "trend": clean_res.trend},
            ),
            "clean_series": _downsample_series(
                clean_res.time,
                {"flux": clean_res.flux},
            ),
            "naive_series": _downsample_series(
                naive_res.time,
                {"flux": naive_res.flux},
            ),
            "candidates": scored_candidates,
        }
        logger.info("Finished %s in %.1fs (%d candidate(s)).", label, elapsed, len(scored_candidates))

    return results


def _compute_mission_metrics(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute unseen-star generalization metrics and FP rejection breakdown."""
    if not rows:
        return {
            "n_stars": 0,
            "n_planets": 0,
            "n_fp": 0,
            "pr_auc": 0.0,
            "precision": 0.0,
            "recall": 0.0,
            "f1": 0.0,
            "confusion_matrix": [[0, 0], [0, 0]],
            "fp_rejection_by_category": {},
        }

    y_true = np.array([int(r["label"]) for r in rows], dtype=int)
    y_prob = np.array([float(r["star_prob"]) for r in rows], dtype=float)
    y_pred = np.array([int(r["star_pred"]) for r in rows], dtype=int)

    pr_auc = float(average_precision_score(y_true, y_prob)) if len(np.unique(y_true)) > 1 else 0.0
    precision = float(precision_score(y_true, y_pred, zero_division=0))
    recall = float(recall_score(y_true, y_pred, zero_division=0))
    f1 = float(f1_score(y_true, y_pred, zero_division=0))
    cm = confusion_matrix(y_true, y_pred, labels=[0, 1]).tolist()

    fp_breakdown: dict[str, dict[str, Any]] = {}
    for r in rows:
        if int(r["label"]) != 0:
            continue
        cat = str(r["fp_category"])
        entry = fp_breakdown.setdefault(cat, {"n_total": 0, "n_rejected": 0, "rejection_rate": 0.0})
        entry["n_total"] += 1
        if int(r["star_pred"]) == 0:
            entry["n_rejected"] += 1
    for entry in fp_breakdown.values():
        entry["rejection_rate"] = float(entry["n_rejected"] / max(entry["n_total"], 1))

    return {
        "n_stars": int(len(rows)),
        "n_planets": int(np.sum(y_true == 1)),
        "n_fp": int(np.sum(y_true == 0)),
        "pr_auc": pr_auc,
        "precision": precision,
        "recall": recall,
        "f1": f1,
        "confusion_matrix": cm,
        "fp_rejection_by_category": fp_breakdown,
    }


def _select_blind_demo_pool(rows: list[dict[str, Any]], max_total: int = 10) -> list[dict[str, Any]]:
    """Select ~10 balanced unseen test stars (Kepler + TESS, planets + FPs) for blind UI testing."""
    kepler_pos = [r for r in rows if r["mission"] == "Kepler" and r["label"] == 1]
    kepler_fp = [r for r in rows if r["mission"] == "Kepler" and r["label"] == 0]
    tess_pos = [r for r in rows if r["mission"] == "TESS" and r["label"] == 1]
    tess_fp = [r for r in rows if r["mission"] == "TESS" and r["label"] == 0]

    chosen: list[dict[str, Any]] = []
    chosen.extend(kepler_pos[:3])
    chosen.extend(kepler_fp[:3])
    chosen.extend(tess_pos[:2])
    chosen.extend(tess_fp[:2])

    # Top up if any bucket had fewer entries
    seen_ids = {r["target_id"] for r in chosen}
    for r in rows:
        if len(chosen) >= max_total:
            break
        if r["target_id"] not in seen_ids:
            chosen.append(r)
            seen_ids.add(r["target_id"])

    pool: list[dict[str, Any]] = []
    k_idx = 0
    t_idx = 0
    for r in chosen[:max_total]:
        if r["mission"] == "Kepler":
            k_idx += 1
            blind_id = f"Blind-KPL-{k_idx:02d}"
        else:
            t_idx += 1
            blind_id = f"Blind-TESS-{t_idx:02d}"
        pool.append(
            {
                "blind_id": blind_id,
                "display_label": f"{blind_id} [{r['mission']} · Unseen Test]",
                "target_id": r["target_id"],
                "mission": r["mission"],
                "star_id": r["star_id"],
                "parquet_path": r["parquet_path"],
                "ground_truth_label": int(r["label"]),
                "ground_truth_text": "CONFIRMED PLANET" if int(r["label"]) == 1 else "FALSE POSITIVE",
                "fp_category": r["fp_category"],
                "known_period": float(r["known_period"]),
                "known_depth_ppm": float(r["known_depth_ppm"]),
            }
        )
    return pool


def evaluate_unseen_generalization(
    manifest_path: Path = VALIDATION_MANIFEST_PATH,
    seed: int = 42,
) -> dict[str, Any]:
    """Run full raw-flux KYBER pipeline across the 40% unseen star-grouped validation split."""
    if not Path(manifest_path).exists():
        return {"available": False, "reason": f"Manifest not found at {manifest_path}"}

    val_train, val_test = split_validation_manifest(manifest_path, test_size=0.40, seed=seed)
    logger.info(
        "Unseen validation split: %d train stars, %d unseen held-out stars",
        val_train["star_id"].nunique() if len(val_train) else 0,
        val_test["star_id"].nunique() if len(val_test) else 0,
    )

    star_rows: list[dict[str, Any]] = []
    for _, row in val_test.iterrows():
        pq_path = PROJECT_ROOT / str(row["parquet_path"])
        if not pq_path.exists():
            continue
        t_star = time.perf_counter()
        df = pd.read_parquet(pq_path)
        t_arr = df["time"].to_numpy(dtype=np.float64)
        f_arr = df["flux"].to_numpy(dtype=np.float64)
        fe_arr = df["flux_err"].to_numpy(dtype=np.float64)

        try:
            cands = detect_candidates(t_arr, f_arr, fe_arr, max_planets=2)
        except Exception as exc:
            logger.warning("Detection error on %s: %s", row["target_id"], exc)
            cands = []

        scored: list[dict[str, Any]] = []
        for cand in cands:
            vet_rep = vet_candidate(cand)
            local_201 = prepare_local_view(
                cand.folded_phase,
                cand.folded_flux,
                duration_days=cand.duration_days,
                period_days=cand.period,
            )
            cand_in = {
                "period": cand.period,
                "duration_days": cand.duration_days,
                "duration_hours": cand.duration_hours,
                "depth_ppm": cand.depth_ppm,
                "snr": cand.snr,
                "sde": cand.sde,
                "odd_even_mismatch": cand.odd_even_mismatch,
                "folded_phase": cand.folded_phase,
                "folded_flux": cand.folded_flux,
                "folded_flux_201": local_201,
            }
            vet_in = {
                "gates": [asdict(g) for g in vet_rep.gates],
                "hard_flags": vet_rep.hard_flags,
                "soft_flags": vet_rep.soft_flags,
                "beta_red_noise": vet_rep.beta_red_noise,
            }
            score_res = score_candidate(cand_in, vet_in)
            scored.append({"cand": cand, "vet": vet_rep, "score": score_res})

        if not scored:
            star_prob = 0.02
            star_pred = 0
            best_verdict = "NO TRANSIT DETECTED"
            det_period = 0.0
            det_depth = 0.0
            cal_score = 0.0
            hard_flags: list[str] = []
            soft_flags: list[str] = []
        else:
            def _eff_prob(entry: dict[str, Any]) -> float:
                sc = float(entry["score"]["calibrated_score"]) / 100.0
                if len(entry["vet"].hard_flags) > 0:
                    return min(0.25, 0.25 * sc)
                return sc

            best = max(scored, key=_eff_prob)
            star_prob = float(_eff_prob(best))
            best_verdict = str(best["score"]["final_verdict"])
            star_pred = int(best_verdict == "PLANET CANDIDATE" or star_prob >= 0.50)
            det_period = float(best["cand"].period)
            det_depth = float(best["cand"].depth_ppm)
            cal_score = float(best["score"]["calibrated_score"])
            hard_flags = list(best["vet"].hard_flags)
            soft_flags = list(best["vet"].soft_flags)

        star_rows.append(
            {
                "target_id": str(row["target_id"]),
                "mission": str(row["mission"]),
                "star_id": str(row["star_id"]),
                "label": int(row["label"]),
                "fp_category": str(row["fp_category"]),
                "known_period": float(row["known_period"]),
                "known_depth_ppm": float(row["known_depth_ppm"]),
                "parquet_path": str(row["parquet_path"]),
                "star_prob": round(star_prob, 4),
                "star_pred": star_pred,
                "best_verdict": best_verdict,
                "n_candidates": len(scored),
                "detected_period": round(det_period, 5),
                "detected_depth_ppm": round(det_depth, 1),
                "calibrated_score": round(cal_score, 1),
                "hard_flags": hard_flags,
                "soft_flags": soft_flags,
                "runtime_sec": round(time.perf_counter() - t_star, 2),
            }
        )
        logger.info(
            "Unseen [%s] %s (true=%d, %s) -> pred=%d (prob=%.2f, %s, P=%.3fd, %.1fs)",
            row["mission"],
            row["target_id"],
            int(row["label"]),
            row["fp_category"],
            star_pred,
            star_prob,
            best_verdict,
            det_period,
            star_rows[-1]["runtime_sec"],
        )

    kepler_rows = [r for r in star_rows if r["mission"] == "Kepler"]
    tess_rows = [r for r in star_rows if r["mission"] == "TESS"]

    return {
        "available": True,
        "n_train_stars": int(val_train["star_id"].nunique()) if len(val_train) else 0,
        "n_test_stars": int(val_test["star_id"].nunique()) if len(val_test) else 0,
        "kepler": _compute_mission_metrics(kepler_rows),
        "tess": _compute_mission_metrics(tess_rows),
        "combined": _compute_mission_metrics(star_rows),
        "blind_demo_pool": _select_blind_demo_pool(star_rows, max_total=10),
        "per_star_results": star_rows,
    }


def main() -> None:
    """Train models, run KOI + injection-recovery + unseen star benchmarks, and cache demo outputs."""
    t_total = time.perf_counter()

    artifacts = train_and_save_models(models_dir=MODELS_DIR, seed=42)
    koi_eval = evaluate_koi_holdout(artifacts)
    logger.info(
        "KOI Holdout -> PR-AUC=%.4f, Precision=%.4f, Recall=%.4f, F1=%.4f",
        koi_eval["pr_auc"],
        koi_eval["precision"],
        koi_eval["recall"],
        koi_eval["f1"],
    )

    logger.info("Running 10x10 batman synthetic injection-recovery benchmark...")
    inj_eval = run_injection_recovery_benchmark(seed=42)
    logger.info(
        "Injection-Recovery (SNR >= 7.1): %.1f%% (%d cells), Overall: %.1f%%",
        100.0 * inj_eval["recovery_rate_snr_ge_7_1"],
        inj_eval["n_cells_snr_ge_7_1"],
        100.0 * inj_eval["overall_recovery_rate"],
    )

    logger.info("Running unseen Kepler + TESS raw-flux generalization benchmark...")
    unseen_eval = evaluate_unseen_generalization(manifest_path=VALIDATION_MANIFEST_PATH, seed=42)

    benchmarks = {
        "koi_holdout": koi_eval,
        "injection_recovery": inj_eval,
        "unseen_generalization": unseen_eval,
    }
    benchmarks_path = DATA_DIR / "benchmarks.json"
    benchmarks_path.write_text(json.dumps(benchmarks, indent=2))
    logger.info("Saved benchmarks to %s", benchmarks_path)

    demo_results = run_demo_stars_pipeline()
    demo_path = CACHE_DIR / "demo_results.json"
    demo_path.write_text(json.dumps(demo_results, indent=2))
    logger.info("Saved demo star results to %s (total %.1fs)", demo_path, time.perf_counter() - t_total)


if __name__ == "__main__":
    main()
