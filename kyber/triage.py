"""Survey-scale batch triage & NASA catalog agreement verification for KYBER."""

from __future__ import annotations

import functools
import json
import logging
import time
from dataclasses import asdict
from pathlib import Path
from typing import Any, Callable

import numpy as np
import pandas as pd

from kyber.clean import clean_lightcurve, naive_detrend
from kyber.detect import detect_candidates
from kyber.ingest import CACHE_DIR, DATA_DIR, load_parquet
from kyber.model import (
    VALIDATION_MANIFEST_PATH,
    prepare_local_view,
    score_candidate,
    split_validation_manifest,
)
from kyber.orbital3d import compute_physical_properties, resolve_star_metadata
from kyber.vet import vet_candidate

logger = logging.getLogger(__name__)

PROJECT_ROOT = Path(__file__).resolve().parent.parent
KOI_CSV_PATH = DATA_DIR / "koi_cumulative.csv"
TOI_CSV_PATH = DATA_DIR / "toi_cumulative.csv"
DEMO_RESULTS_PATH = CACHE_DIR / "demo_results.json"
TRIAGE_CACHE_PATH = CACHE_DIR / "triage_cache.json"

CORE_TARGETS = [
    ("Kepler-10", "Kepler"),
    ("Kepler-90", "Kepler"),
    ("TOI-700", "TESS"),
    ("EB-Impostor-1", "Kepler"),
    ("EB-Impostor-2", "Kepler"),
]

TARGET_KEPID_MAP = {
    "Kepler-10": 11904151,
    "Kepler-90": 11442793,
    "EB-Impostor-1": 1026032,
    "EB-Impostor-2": 2306740,
}

TARGET_TID_MAP = {
    "TOI-700": 150428135,
}

BATCH_CORE = "Core Benchmark Stars (5 stars)"
BATCH_UNSEEN = "Unseen Held-Out Validation Set (35 stars)"
BATCH_FULL = "Full Cached Survey Batch (40 stars: 5 Core + 35 Unseen)"
TRIAGE_BATCH_OPTIONS = [BATCH_FULL, BATCH_CORE, BATCH_UNSEEN]


@functools.lru_cache(maxsize=1)
def _load_koi_catalog() -> pd.DataFrame | None:
    """Load cached NASA KOI cumulative table."""
    if not KOI_CSV_PATH.exists():
        return None
    try:
        return pd.read_csv(KOI_CSV_PATH)
    except Exception:
        return None


@functools.lru_cache(maxsize=1)
def _load_toi_catalog() -> pd.DataFrame | None:
    """Load cached ExoFOP-TESS TOI table."""
    if not TOI_CSV_PATH.exists():
        return None
    try:
        return pd.read_csv(TOI_CSV_PATH)
    except Exception:
        return None


def _normalize_disposition_label(raw_disp: str | None) -> str:
    """Normalize NASA KOI/TOI dispositions into CONFIRMED, FALSE POSITIVE, or CANDIDATE."""
    s = str(raw_disp or "").strip().upper()
    if s in {"CONFIRMED", "CP", "KP"}:
        return "CONFIRMED"
    if s in {"FALSE POSITIVE", "FP", "FA"}:
        return "FALSE POSITIVE"
    if s in {"CANDIDATE", "PC", "APC"}:
        return "CANDIDATE"
    return "CANDIDATE"


def resolve_nasa_disposition(
    star_id: str,
    mission: str,
    cand_period: float | None = None,
    manifest_label: int | None = None,
) -> tuple[str, str]:
    """Cross-reference star/candidate against KOI, TOI, and validation manifest."""
    koi_df = _load_koi_catalog()
    toi_df = _load_toi_catalog()

    kepid = TARGET_KEPID_MAP.get(star_id)
    if kepid is None and star_id.startswith("KIC_"):
        try:
            kepid = int(star_id.split("_", 1)[1])
        except ValueError:
            kepid = None

    tid = TARGET_TID_MAP.get(star_id)
    if tid is None and star_id.startswith("TIC_"):
        try:
            tid = int(star_id.split("_", 1)[1])
        except ValueError:
            tid = None

    if koi_df is not None and kepid is not None and "kepid" in koi_df.columns:
        sub = koi_df.loc[koi_df["kepid"] == kepid]
        if len(sub) > 0:
            chosen_row = None
            if cand_period is not None and cand_period > 0 and "koi_period" in sub.columns:
                best_err = 999.0
                for _, r in sub.iterrows():
                    kp = pd.to_numeric(r.get("koi_period"), errors="coerce")
                    if pd.notna(kp) and float(kp) > 0:
                        kp_f = float(kp)
                        err = min(
                            abs(kp_f - cand_period) / kp_f,
                            abs(0.5 * kp_f - cand_period) / (0.5 * kp_f),
                            abs(2.0 * kp_f - cand_period) / (2.0 * kp_f),
                        )
                        if err < 0.05 and err < best_err:
                            best_err = err
                            chosen_row = r
            if chosen_row is not None:
                disp = _normalize_disposition_label(chosen_row.get("koi_disposition"))
                cid = str(chosen_row.get("kepoi_name", f"KIC {kepid}"))
                return disp, cid

            disps = [_normalize_disposition_label(d) for d in sub["koi_disposition"].dropna().tolist()]
            cid = str(sub["kepoi_name"].iloc[0]) if "kepoi_name" in sub.columns else f"KIC {kepid}"
            if "CONFIRMED" in disps:
                return "CONFIRMED", cid
            if "FALSE POSITIVE" in disps:
                return "FALSE POSITIVE", cid
            if disps:
                return disps[0], cid

    if toi_df is not None and tid is not None and "TIC ID" in toi_df.columns:
        sub = toi_df.loc[toi_df["TIC ID"] == tid]
        if len(sub) > 0:
            chosen_row = None
            if cand_period is not None and cand_period > 0 and "Period (days)" in sub.columns:
                best_err = 999.0
                for _, r in sub.iterrows():
                    tp = pd.to_numeric(r.get("Period (days)"), errors="coerce")
                    if pd.notna(tp) and float(tp) > 0:
                        tp_f = float(tp)
                        err = min(
                            abs(tp_f - cand_period) / tp_f,
                            abs(0.5 * tp_f - cand_period) / (0.5 * tp_f),
                            abs(2.0 * tp_f - cand_period) / (2.0 * tp_f),
                        )
                        if err < 0.05 and err < best_err:
                            best_err = err
                            chosen_row = r
            if chosen_row is not None:
                disp = _normalize_disposition_label(chosen_row.get("TFOPWG Disposition"))
                toi_val = chosen_row.get("TOI", tid)
                return disp, f"TOI {toi_val}"

            disps = [
                _normalize_disposition_label(d)
                for d in sub.get("TFOPWG Disposition", pd.Series(dtype=object)).dropna().tolist()
            ]
            toi_val = sub["TOI"].iloc[0] if "TOI" in sub.columns else tid
            cid = f"TOI {toi_val}"
            if "CONFIRMED" in disps:
                return "CONFIRMED", cid
            if "FALSE POSITIVE" in disps:
                return "FALSE POSITIVE", cid
            if disps:
                return disps[0], cid

    if manifest_label is not None:
        return ("CONFIRMED" if int(manifest_label) == 1 else "FALSE POSITIVE"), f"{mission} Held-Out"
    return "CANDIDATE", star_id


def compute_nasa_agreement(kyber_verdict: str, nasa_disposition: str) -> str:
    """Compare KYBER verdict against NASA catalog disposition."""
    v = str(kyber_verdict).strip().upper()
    n = _normalize_disposition_label(nasa_disposition)

    if v == "NEEDS REVIEW" or n == "CANDIDATE":
        return "Review"
    if v == "PLANET CANDIDATE":
        return "✓" if n == "CONFIRMED" else "✗"
    if v == "LIKELY FALSE POSITIVE":
        return "✓" if n == "FALSE POSITIVE" else "✗"
    if v == "NO TRANSIT DETECTED":
        return "✓" if n == "FALSE POSITIVE" else "✗"
    return "Review"


def _downsample_series(
    time_arr: np.ndarray,
    values_dict: dict[str, np.ndarray],
    max_points: int = 1200,
) -> dict[str, list[float]]:
    """Uniformly downsample aligned arrays for lightweight JSON serialization."""
    n = len(time_arr)
    idx = np.arange(n) if n <= max_points else np.linspace(0, n - 1, max_points, dtype=int)
    out = {"time": [float(v) for v in time_arr[idx]]}
    for key, arr in values_dict.items():
        out[key] = [float(v) for v in arr[idx]]
    return out


def _serialize_candidate_compact(
    cand: Any,
    vet_rep: Any,
    score_res: dict[str, Any],
    max_folded: int = 750,
    max_bls: int = 600,
) -> dict[str, Any]:
    """Serialize a scored TransitCandidate in demo_results.json-compatible schema."""
    n_fold = len(cand.folded_phase)
    f_idx = np.linspace(0, n_fold - 1, min(n_fold, max_folded), dtype=int) if n_fold > 0 else np.array([], dtype=int)
    n_bls = len(cand.bls_periods)
    b_idx = np.linspace(0, n_bls - 1, min(n_bls, max_bls), dtype=int) if n_bls > 0 else np.array([], dtype=int)
    if n_bls > 0:
        peak_idx = int(np.argmax(cand.bls_power))
        if peak_idx not in b_idx:
            b_idx = np.sort(np.unique(np.append(b_idx, peak_idx)))

    return {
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
        "folded": {
            "phase": [float(v) for v in cand.folded_phase[f_idx]] if len(f_idx) > 0 else [],
            "flux": [float(v) for v in cand.folded_flux[f_idx]] if len(f_idx) > 0 else [],
            "model_phase": [float(v) for v in cand.model_phase],
            "model_flux": [float(v) for v in cand.model_flux],
        },
        "bls_periodogram": {
            "periods": [float(v) for v in cand.bls_periods[b_idx]] if len(b_idx) > 0 else [],
            "power": [float(v) for v in cand.bls_power[b_idx]] if len(b_idx) > 0 else [],
        },
        "vetting": {
            "gates": [asdict(g) for g in vet_rep.gates],
            "hard_flags": list(vet_rep.hard_flags),
            "soft_flags": list(vet_rep.soft_flags),
            "summary_reasons": list(vet_rep.summary_reasons),
        },
        "ml": {
            "calibrated_score": float(score_res["calibrated_score"]),
            "cnn_prob": float(score_res["cnn_prob"]),
            "gradcam_weights": score_res["gradcam_weights"],
            "folded_flux_201": score_res["folded_flux_201"],
            "shap_values": score_res["shap_values"],
            "final_verdict": score_res["final_verdict"],
        },
    }


def _process_single_star(
    star_id: str,
    parquet_path: Path,
    max_planets: int = 2,
) -> dict[str, Any]:
    """Run leak-free end-to-end KYBER pipeline on a single cached Parquet star."""
    t0_star = time.perf_counter()
    df = pd.read_parquet(parquet_path)
    t_arr = df["time"].to_numpy(dtype=np.float64)
    f_arr = df["flux"].to_numpy(dtype=np.float64)
    fe_arr = (
        df["flux_err"].to_numpy(dtype=np.float64)
        if "flux_err" in df.columns
        else np.full(len(df), 1e-4, dtype=np.float64)
    )

    try:
        candidates = detect_candidates(t_arr, f_arr, fe_arr, max_planets=max_planets)
    except Exception as exc:
        logger.warning("Detection failed on %s: %s", star_id, exc)
        candidates = []

    scored_candidates: list[dict[str, Any]] = []
    for cand in candidates:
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
        scored_candidates.append(_serialize_candidate_compact(cand, vet_rep, score_res))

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
    return {
        "label": star_id,
        "n_points": int(len(df)),
        "time_span_days": float(t_arr[-1] - t_arr[0]),
        "runtime_sec": round(elapsed, 2),
        "depth_comparison": {
            "naive_depth_ppm": naive_depth_ppm,
            "kyber_depth_ppm": kyber_depth_ppm,
        },
        "raw_series": _downsample_series(clean_res.raw_time, {"flux": clean_res.raw_flux, "trend": clean_res.trend}),
        "clean_series": _downsample_series(clean_res.time, {"flux": clean_res.flux}),
        "naive_series": _downsample_series(naive_res.time, {"flux": naive_res.flux}),
        "candidates": scored_candidates,
    }


def _extract_top_flag_reason(cand: dict[str, Any]) -> str:
    """Summarize the leading vetting flag/reason for tabular display."""
    vet = cand.get("vetting", {})
    hard = list(vet.get("hard_flags", []))
    soft = list(vet.get("soft_flags", []))
    gates = vet.get("gates", [])

    if hard or soft:
        first_flag = hard[0] if hard else soft[0]
        for g in gates:
            if g.get("flagged") and (g.get("gate_id") == first_flag or first_flag in str(g.get("name", "")).lower().replace(" ", "_")):
                return f"[{g['severity']}] {g['name']}: {g['reason']}"
        # Fallback match by flagged gate list
        for g in gates:
            if g.get("flagged"):
                return f"[{g['severity']}] {g['name']}: {g['reason']}"
        return f"Flags: {', '.join(hard + soft)}"

    return "All 5 physics gates passed"


def _build_candidate_rows_for_star(
    star_id: str,
    mission: str,
    pool_group: str,
    star_data: dict[str, Any],
    manifest_label: int | None = None,
) -> list[dict[str, Any]]:
    """Build ranked triage table row(s) from one star's scored pipeline dict."""
    star_meta = resolve_star_metadata(star_id)
    cands = star_data.get("candidates", [])
    rows: list[dict[str, Any]] = []

    for cand in cands:
        phys = compute_physical_properties(cand, star_meta)
        ml = cand["ml"]
        verdict = str(ml["final_verdict"])
        score = float(ml["calibrated_score"])
        nasa_disp, nasa_cid = resolve_nasa_disposition(
            star_id=star_id,
            mission=mission,
            cand_period=float(cand["period"]),
            manifest_label=manifest_label,
        )
        agrees = compute_nasa_agreement(verdict, nasa_disp)
        rows.append(
            {
                "star_id": star_id,
                "mission": mission,
                "pool_group": pool_group,
                "candidate_index": int(cand["candidate_index"]),
                "period_days": round(float(cand["period"]), 5),
                "depth_ppm": round(float(cand["depth_ppm"]), 1),
                "duration_hours": round(float(cand["duration_hours"]), 2),
                "rp_rearth": round(float(phys["rp_rearth"]), 2),
                "size_class": str(phys["size_class"]),
                "snr": round(float(cand["snr"]), 1),
                "sde": round(float(cand["sde"]), 2),
                "calibrated_score": round(score, 1),
                "verdict": verdict,
                "top_flag_reason": _extract_top_flag_reason(cand),
                "nasa_disposition": nasa_disp,
                "nasa_catalog_id": nasa_cid,
                "agrees_with_nasa": agrees,
            }
        )
    return rows


def _assemble_batch_summary(
    batch_name: str,
    n_stars_scanned: int,
    elapsed_sec: float,
    candidate_rows: list[dict[str, Any]],
    no_detection_stars: list[dict[str, Any]],
    timing_source: str,
) -> dict[str, Any]:
    """Sort candidate rows and compute headline triage KPIs."""
    verdict_priority = {"PLANET CANDIDATE": 3, "NEEDS REVIEW": 2, "LIKELY FALSE POSITIVE": 1}
    sorted_rows = sorted(
        candidate_rows,
        key=lambda r: (
            float(r["calibrated_score"]),
            verdict_priority.get(r["verdict"], 0),
            float(r["snr"]),
        ),
        reverse=True,
    )

    n_planet_cands = sum(1 for r in sorted_rows if r["verdict"] == "PLANET CANDIDATE")
    n_review = sum(1 for r in sorted_rows if r["verdict"] == "NEEDS REVIEW")
    n_fp = sum(1 for r in sorted_rows if r["verdict"] == "LIKELY FALSE POSITIVE")

    n_agree = sum(1 for r in sorted_rows if r["agrees_with_nasa"] == "✓")
    n_disagree = sum(1 for r in sorted_rows if r["agrees_with_nasa"] == "✗")
    n_resolved = n_agree + n_disagree
    agreement_pct = (100.0 * n_agree / n_resolved) if n_resolved > 0 else 0.0

    safe_sec = max(float(elapsed_sec), 0.1)
    throughput = float(n_stars_scanned * 60.0 / safe_sec)

    return {
        "batch_name": batch_name,
        "n_stars_scanned": int(n_stars_scanned),
        "n_candidates_ranked": int(len(sorted_rows)),
        "n_no_detection_stars": int(len(no_detection_stars)),
        "elapsed_sec": round(safe_sec, 2),
        "throughput_stars_per_min": round(throughput, 1),
        "timing_source": timing_source,
        "n_planet_candidates": int(n_planet_cands),
        "n_needs_review": int(n_review),
        "n_likely_fp": int(n_fp),
        "n_agree": int(n_agree),
        "n_disagree": int(n_disagree),
        "n_resolved": int(n_resolved),
        "nasa_agreement_pct": round(agreement_pct, 1),
        "rows": sorted_rows,
        "no_detection_stars": no_detection_stars,
    }


def _get_batch_targets(batch_name: str, seed: int = 42) -> list[dict[str, Any]]:
    """Return ordered list of star specs for the selected triage batch."""
    core_specs = [
        {
            "star_id": sid,
            "mission": mission,
            "pool_group": "Core Benchmark",
            "parquet_path": CACHE_DIR / f"{sid}.parquet",
            "manifest_label": None,
        }
        for sid, mission in CORE_TARGETS
    ]

    unseen_specs: list[dict[str, Any]] = []
    if VALIDATION_MANIFEST_PATH.exists():
        _, val_test = split_validation_manifest(VALIDATION_MANIFEST_PATH, test_size=0.40, seed=seed)
        for _, r in val_test.iterrows():
            pq_path = PROJECT_ROOT / str(r["parquet_path"])
            if not pq_path.exists():
                continue
            unseen_specs.append(
                {
                    "star_id": str(r["target_id"]),
                    "mission": str(r["mission"]),
                    "pool_group": "Unseen Held-Out",
                    "parquet_path": pq_path,
                    "manifest_label": int(r["label"]),
                }
            )

    if batch_name == BATCH_CORE:
        return core_specs
    if batch_name == BATCH_UNSEEN:
        return unseen_specs
    return core_specs + unseen_specs


def run_triage_batch(
    batch_name: str,
    demo_results: dict[str, Any] | None = None,
    force_live: bool = False,
    progress_cb: Callable[[int, int, str], None] | None = None,
    max_planets: int = 2,
    seed: int = 42,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Run leak-free KYBER triage across a selected star batch, returning (batch_summary, star_payloads)."""
    targets = _get_batch_targets(batch_name, seed=seed)
    if demo_results is None and DEMO_RESULTS_PATH.exists():
        demo_results = json.loads(DEMO_RESULTS_PATH.read_text(encoding="utf-8"))
    demo_results = demo_results or {}

    candidate_rows: list[dict[str, Any]] = []
    no_detection_stars: list[dict[str, Any]] = []
    star_payloads: dict[str, Any] = {}

    wall_start = time.perf_counter()
    recorded_compute_sec = 0.0
    used_cache_only = True

    total = len(targets)
    for idx, spec in enumerate(targets, start=1):
        sid = spec["star_id"]
        mission = spec["mission"]
        pool_group = spec["pool_group"]
        if progress_cb is not None:
            progress_cb(idx - 1, total, f"Scanning {sid} ({mission}) [{idx}/{total}]...")

        if (not force_live) and sid in demo_results and pool_group == "Core Benchmark":
            star_data = demo_results[sid]
            recorded_compute_sec += float(star_data.get("runtime_sec", 2.0))
        else:
            used_cache_only = False
            star_data = _process_single_star(sid, spec["parquet_path"], max_planets=max_planets)
            recorded_compute_sec += float(star_data.get("runtime_sec", 0.5))

        star_payloads[sid] = star_data
        rows = _build_candidate_rows_for_star(
            star_id=sid,
            mission=mission,
            pool_group=pool_group,
            star_data=star_data,
            manifest_label=spec["manifest_label"],
        )
        if rows:
            candidate_rows.extend(rows)
        else:
            nasa_disp, nasa_cid = resolve_nasa_disposition(
                star_id=sid,
                mission=mission,
                cand_period=None,
                manifest_label=spec["manifest_label"],
            )
            no_detection_stars.append(
                {
                    "star_id": sid,
                    "mission": mission,
                    "pool_group": pool_group,
                    "verdict": "NO TRANSIT DETECTED",
                    "nasa_disposition": nasa_disp,
                    "nasa_catalog_id": nasa_cid,
                    "agrees_with_nasa": compute_nasa_agreement("NO TRANSIT DETECTED", nasa_disp),
                }
            )

        if progress_cb is not None:
            progress_cb(idx, total, f"Completed {sid} ({mission}) [{idx}/{total}]")

    wall_elapsed = time.perf_counter() - wall_start
    elapsed_for_throughput = recorded_compute_sec if used_cache_only else wall_elapsed
    timing_source = "recorded pipeline runtime" if used_cache_only else "measured live batch runtime"

    summary = _assemble_batch_summary(
        batch_name=batch_name,
        n_stars_scanned=len(targets),
        elapsed_sec=elapsed_for_throughput,
        candidate_rows=candidate_rows,
        no_detection_stars=no_detection_stars,
        timing_source=timing_source,
    )
    return summary, star_payloads


def prewarm_triage_cache(
    cache_path: Path = TRIAGE_CACHE_PATH,
    max_planets: int = 2,
    seed: int = 42,
) -> dict[str, Any]:
    """Run all 40 stars cleanly, compute all 3 batch summaries, and persist data/cache/triage_cache.json."""
    demo_results: dict[str, Any] = {}
    if DEMO_RESULTS_PATH.exists():
        demo_results = json.loads(DEMO_RESULTS_PATH.read_text(encoding="utf-8"))

    # Run Core (from demo_results if live runtime wasn't requested; time unseen 35 stars live cleanly)
    core_summary, _ = run_triage_batch(
        BATCH_CORE,
        demo_results=demo_results,
        force_live=False,
        max_planets=max_planets,
        seed=seed,
    )
    unseen_summary, unseen_payloads = run_triage_batch(
        BATCH_UNSEEN,
        demo_results=demo_results,
        force_live=True,
        max_planets=max_planets,
        seed=seed,
    )

    full_rows = core_summary["rows"] + unseen_summary["rows"]
    full_no_det = core_summary["no_detection_stars"] + unseen_summary["no_detection_stars"]
    full_elapsed = float(core_summary["elapsed_sec"]) + float(unseen_summary["elapsed_sec"])
    full_summary = _assemble_batch_summary(
        batch_name=BATCH_FULL,
        n_stars_scanned=core_summary["n_stars_scanned"] + unseen_summary["n_stars_scanned"],
        elapsed_sec=full_elapsed,
        candidate_rows=full_rows,
        no_detection_stars=full_no_det,
        timing_source="measured KYBER pipeline runtime",
    )

    payload = {
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "batches": {
            BATCH_CORE: core_summary,
            BATCH_UNSEEN: unseen_summary,
            BATCH_FULL: full_summary,
        },
        # Store compact 3D/Workbench payloads for the 35 unseen stars (Core stars load from demo_results.json)
        "star_payloads": unseen_payloads,
    }
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    logger.info("Saved triage cache to %s", cache_path)
    return payload


def load_triage_cache(cache_path: Path = TRIAGE_CACHE_PATH) -> dict[str, Any]:
    """Load pre-computed triage cache from disk."""
    if not Path(cache_path).exists():
        return {}
    return json.loads(Path(cache_path).read_text(encoding="utf-8"))


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
    out = prewarm_triage_cache()
    full = out["batches"][BATCH_FULL]
    print(
        f"Full Batch: {full['n_stars_scanned']} stars | {full['n_candidates_ranked']} candidates | "
        f"{full['throughput_stars_per_min']:.1f} stars/min | NASA Agreement: {full['nasa_agreement_pct']:.1f}%"
    )
