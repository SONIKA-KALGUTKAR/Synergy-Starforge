"""FastAPI backend serving KYBER's Liquid Glass web command center."""

from __future__ import annotations

import functools
import json
import time
from dataclasses import asdict
from pathlib import Path
from typing import Any

import batman
import numpy as np
import pandas as pd
import plotly
from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from pydantic import BaseModel, Field

from kyber.clean import clean_lightcurve, naive_detrend
from kyber.detect import detect_candidates
from kyber.ingest import CACHE_DIR, DATA_DIR, load_csv, load_parquet
from kyber.model import (
    GRAVITATIONAL_CONST_CGS,
    SOLAR_DENSITY_G_CM3,
    prepare_local_view,
    score_candidate,
)
from kyber.orbital3d import (
    STATIC_DIR,
    build_orbital_payload,
    compute_physical_properties,
    resolve_star_metadata,
)
from kyber.report import build_html_audit_report
from kyber.stress import run_stress_scenario
from kyber.triage import compute_nasa_agreement, resolve_nasa_disposition
from kyber.vet import vet_candidate
from scripts.kyber_narrator import explain_candidate, extract_metrics_from_candidate

PROJECT_ROOT = Path(__file__).resolve().parent
WEB_DIR = PROJECT_ROOT / "web"
ASSETS_DIR = WEB_DIR / "assets"
DEMO_RESULTS_PATH = CACHE_DIR / "demo_results.json"
BENCHMARKS_PATH = DATA_DIR / "benchmarks.json"
TRIAGE_CACHE_PATH = CACHE_DIR / "triage_cache.json"

CORE_PRESETS = [
    {
        "key": "Kepler-10",
        "short_label": "Kepler-10 · Confirmed",
        "detail_label": "Kepler-10 [KIC 11904151 · KOI K00072 · CONFIRMED]",
        "group": "Core Benchmark",
        "mission": "Kepler",
    },
    {
        "key": "Kepler-90",
        "short_label": "Kepler-90 · Multi-Planet",
        "detail_label": "Kepler-90 [KIC 11442793 · KOI K00351 · Multi-Planet CONFIRMED]",
        "group": "Core Benchmark",
        "mission": "Kepler",
    },
    {
        "key": "TOI-700",
        "short_label": "TOI-700 · TESS Planet",
        "detail_label": "TOI-700 [TIC 150428135 · TOI 700 · Confirmed M-dwarf System]",
        "group": "Core Benchmark",
        "mission": "TESS",
    },
    {
        "key": "EB-Impostor-1",
        "short_label": "EB-Impostor-1 · False Pos.",
        "detail_label": "EB-Impostor-1 [KIC 1026032 · KOI K06252.01 · NASA KOI False Positive]",
        "group": "Core Benchmark",
        "mission": "Kepler",
    },
    {
        "key": "EB-Impostor-2",
        "short_label": "EB-Impostor-2 · False Pos.",
        "detail_label": "EB-Impostor-2 [KIC 2306740 · KOI K06265.01 · NASA KOI False Positive]",
        "group": "Core Benchmark",
        "mission": "Kepler",
    },
]

app = FastAPI(title="KYBER Exoplanet Signal Hunter API", version="2.0.0")
app.add_middleware(GZipMiddleware, minimum_size=1024)
_RUNTIME_STAR_CACHE: dict[str, dict[str, Any]] = {}
_ENRICHED_STAR_CACHE: dict[str, dict[str, Any]] = {}


@functools.lru_cache(maxsize=1)
def _load_demo_results() -> dict[str, Any]:
    if not DEMO_RESULTS_PATH.exists():
        return {}
    return json.loads(DEMO_RESULTS_PATH.read_text(encoding="utf-8"))


@functools.lru_cache(maxsize=1)
def _load_benchmarks() -> dict[str, Any]:
    if not BENCHMARKS_PATH.exists():
        return {}
    return json.loads(BENCHMARKS_PATH.read_text(encoding="utf-8"))


@functools.lru_cache(maxsize=1)
def _load_triage_cache() -> dict[str, Any]:
    if not TRIAGE_CACHE_PATH.exists():
        return {}
    return json.loads(TRIAGE_CACHE_PATH.read_text(encoding="utf-8"))


def _downsample_series(time_arr: np.ndarray, values_dict: dict[str, np.ndarray], max_points: int = 2000) -> dict[str, list[float]]:
    n = len(time_arr)
    idx = np.arange(n) if n <= max_points else np.linspace(0, n - 1, max_points, dtype=int)
    out = {"time": [float(v) for v in time_arr[idx]]}
    for key, arr in values_dict.items():
        out[key] = [float(v) for v in arr[idx]]
    return out


def _serialize_live_candidate(cand: Any, vet_rep: Any, score_res: dict[str, Any]) -> dict[str, Any]:
    n_fold = len(cand.folded_phase)
    f_idx = np.linspace(0, n_fold - 1, min(n_fold, 1200), dtype=int) if n_fold > 0 else np.array([], dtype=int)
    n_bls = len(cand.bls_periods)
    b_idx = np.linspace(0, n_bls - 1, min(n_bls, 900), dtype=int) if n_bls > 0 else np.array([], dtype=int)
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


def _run_pipeline_df(df: pd.DataFrame, label: str, max_planets: int = 3) -> dict[str, Any]:
    t_start = time.perf_counter()
    t_arr = df["time"].to_numpy(dtype=np.float64)
    f_arr = df["flux"].to_numpy(dtype=np.float64)
    fe_arr = df["flux_err"].to_numpy(dtype=np.float64) if "flux_err" in df.columns else np.full(len(df), 1e-4, dtype=np.float64)

    candidates = detect_candidates(t_arr, f_arr, fe_arr, max_planets=max_planets)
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
        scored_candidates.append(_serialize_live_candidate(cand, vet_rep, score_res))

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

    elapsed = time.perf_counter() - t_start
    return {
        "label": label,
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


def _get_blind_map() -> dict[str, dict[str, Any]]:
    pool = _load_benchmarks().get("unseen_generalization", {}).get("blind_demo_pool", [])
    return {entry["blind_id"]: entry for entry in pool}


def _resolve_star_data(star_key: str) -> tuple[dict[str, Any], dict[str, Any] | None]:
    if star_key in _RUNTIME_STAR_CACHE:
        return _RUNTIME_STAR_CACHE[star_key], _get_blind_map().get(star_key)

    demo = _load_demo_results()
    if star_key in demo:
        return demo[star_key], None

    triage_payloads = _load_triage_cache().get("star_payloads", {})
    if star_key in triage_payloads:
        return triage_payloads[star_key], None

    blind_map = _get_blind_map()
    if star_key in blind_map:
        entry = blind_map[star_key]
        pq_path = PROJECT_ROOT / str(entry["parquet_path"])
        if not pq_path.exists():
            raise HTTPException(status_code=404, detail=f"Parquet not found for {star_key}")
        df = load_parquet(pq_path)
        res = _run_pipeline_df(df, label=star_key, max_planets=2)
        _RUNTIME_STAR_CACHE[star_key] = res
        return res, entry

    raise HTTPException(status_code=404, detail=f"Star '{star_key}' not found in cache")


def _enrich_star_response(star_key: str, star_data: dict[str, Any], blind_entry: dict[str, Any] | None = None) -> dict[str, Any]:
    benchmarks = _load_benchmarks()
    triage_payloads = _load_triage_cache().get("star_payloads", {})
    pr_auc = benchmarks.get("koi_holdout", {}).get("pr_auc", 0.9319)
    rec_rate = benchmarks.get("injection_recovery", {}).get("recovery_rate_snr_ge_7_1", 0.989)
    n_cached = max(len(_load_demo_results()) + len(triage_payloads), 5)

    star_meta = resolve_star_metadata(star_key)
    mission = "TESS" if (star_key.startswith("TIC_") or star_key.startswith("TOI") or (blind_entry and blind_entry["mission"] == "TESS")) else "Kepler"
    is_blind = blind_entry is not None
    baseline_days = float(star_data.get("time_span_days", 0.0))
    cadence_desc = "2–12 min (TESS)" if mission == "TESS" else "29.4 min (Kepler)"

    enriched_cands = []
    for cand in star_data.get("candidates", []):
        phys = compute_physical_properties(cand, star_meta)
        nasa_disp, nasa_cid = ("HIDDEN (Blind)", "Unseen Test") if is_blind else resolve_nasa_disposition(
            star_key, mission, cand_period=float(cand["period"])
        )
        agrees = "Blind" if is_blind else compute_nasa_agreement(cand["ml"]["final_verdict"], nasa_disp)
        per = float(cand["period"])
        dur_d = float(cand.get("duration_days", 0.1))
        beta = float(cand.get("beta_red_noise", 1.0))
        snr_v = float(cand.get("snr", 7.0))
        n_tr = baseline_days / max(per, 0.1)
        per_err = max(1e-5, (dur_d * beta) / max(snr_v * max(1.0, n_tr), 1.0))

        verdict = cand["ml"]["final_verdict"]
        insuff = bool((baseline_days < 45.0 and n_tr < 3.0 and verdict != "LIKELY FALSE POSITIVE") or (snr_v < 7.1 and verdict != "LIKELY FALSE POSITIVE"))
        insuff_reason = ""
        if insuff:
            insuff_reason = (
                f"Single-sector {baseline_days:.1f} d baseline provides {n_tr:.1f} transits "
                f"(<3 transits for P={per:.2f} d or SNR={snr_v:.1f} < 7.1); multi-sector stitching required before ruling out a planet."
            )

        if verdict == "LIKELY FALSE POSITIVE":
            sci_conc = f"Rejected as astrophysical false positive ({', '.join(cand['vetting'].get('hard_flags', []))}); do not schedule RV follow-up."
        elif insuff:
            sci_conc = "Insufficient-evidence detection — multi-sector TESS/Kepler stitching or ground-based transit follow-up required."
        elif verdict == "PLANET CANDIDATE":
            sci_conc = f"Strong {phys.get('size_class', 'planet')} candidate — radial-velocity mass measurement or JWST/follow-up transit recommended."
        else:
            sci_conc = "Marginal / soft-flagged candidate — inspect odd-even residuals, alias periodograms, and pixel centroids before follow-up."

        bullets = [
            f"Photometry: {star_data.get('n_points', 0):,} cadences over {baseline_days:.1f} d ({cadence_desc}); β red-noise factor = {beta:.2f}.",
            f"Transit fit: P = {per:.5f} ± {per_err:.5f} d, δ = {cand['depth_ppm']:.1f} ± {cand['depth_ppm_err']:.1f} ppm, T14 = {cand['duration_hours']:.2f} ± {cand['duration_hours_err']:.2f} h.",
            f"Vetting & AI: {5 - len(cand['vetting'].get('hard_flags', [])) - len(cand['vetting'].get('soft_flags', []))}/5 gates clean; calibrated score {cand['ml']['calibrated_score']:.1f}/100 (model confidence ≠ physical confirmation).",
        ]

        c_copy = dict(cand)
        c_copy["period_err"] = round(per_err, 6)
        c_copy["expected_transits"] = round(n_tr, 2)
        c_copy["insufficient_evidence"] = insuff
        c_copy["insufficient_reason"] = insuff_reason
        c_copy["scientific_conclusion"] = sci_conc
        c_copy["evidence_bullets"] = bullets
        c_copy["evidence_passport"] = {
            "target_id": star_meta.get("catalog_id") or star_key,
            "mission": mission,
            "baseline_days": round(baseline_days, 2),
            "detrending": "wotan biweight (2.5x T14 transit mask)",
            "model_version": "kyber-v1.0-leakfree",
            "calibration_brier": benchmarks.get("calibration", {}).get("brier_score", 0.0678),
            "calibration_ece": benchmarks.get("calibration", {}).get("ece", 0.0184),
            "zero_catalog_flags_used": True,
            "utc_timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        c_copy["physical"] = phys
        c_copy["nasa_disposition"] = nasa_disp
        c_copy["nasa_catalog_id"] = nasa_cid
        c_copy["agrees_with_nasa"] = agrees
        enriched_cands.append(c_copy)

    star_insuff = bool(
        (baseline_days < 45.0 and len(enriched_cands) == 0)
        or any(c.get("insufficient_evidence") for c in enriched_cands)
    )
    star_insuff_msg = (
        f"Single-sector {baseline_days:.1f} d baseline provides <3 transits for periods >{baseline_days/3.0:.1f} d; multi-sector stitching required before ruling out a planet."
        if baseline_days < 45.0
        else "Long multi-quarter baseline provides ≥3 transits across 0.5–50 d search window."
    )

    enriched_data = dict(star_data)
    enriched_data["candidates"] = enriched_cands

    orbital_payload = build_orbital_payload(
        enriched_data,
        telemetry={
            "pr_auc": f"{pr_auc:.3f}",
            "stars_cached": str(n_cached),
            "recovery": f"{100.0 * rec_rate:.1f}%",
        },
    )

    return {
        "star_key": star_key,
        "star_meta": star_meta,
        "star_data": enriched_data,
        "orbital_payload": orbital_payload,
        "blind_meta": blind_entry,
        "mission_profile": {
            "mission": mission,
            "baseline_days": round(baseline_days, 2),
            "cadence_desc": cadence_desc,
            "insufficient_evidence": star_insuff,
            "note": star_insuff_msg,
        },
    }


@app.get("/", response_class=HTMLResponse)
def serve_index() -> FileResponse:
    return FileResponse(WEB_DIR / "index.html")


@app.get("/favicon.ico")
def serve_favicon() -> Response:
    return Response(status_code=204)


@app.get("/styles.css")
def serve_css() -> FileResponse:
    return FileResponse(WEB_DIR / "styles.css", media_type="text/css", headers={"Cache-Control": "public, max-age=300"})


@app.get("/app.js")
def serve_js() -> FileResponse:
    return FileResponse(WEB_DIR / "app.js", media_type="application/javascript", headers={"Cache-Control": "public, max-age=300"})


@app.get("/assets/{asset_path:path}")
def serve_asset(asset_path: str) -> FileResponse:
    assets_root = ASSETS_DIR.resolve()
    target = (assets_root / asset_path).resolve()
    if not target.is_relative_to(assets_root) or not target.is_file():
        raise HTTPException(status_code=404, detail="Asset not found")
    return FileResponse(target, headers={"Cache-Control": "public, max-age=86400"})


@app.get("/public/data/{filename}")
def serve_public_data(filename: str) -> FileResponse:
    pub_root = (WEB_DIR / "public" / "data").resolve()
    target = (pub_root / filename).resolve()
    if not target.is_relative_to(pub_root) or not target.is_file():
        raise HTTPException(status_code=404, detail="Public data file not found")
    return FileResponse(target, media_type="application/json")


@app.get("/vendor/three.min.js")
def serve_three() -> FileResponse:
    return FileResponse(STATIC_DIR / "three.min.js", media_type="application/javascript", headers={"Cache-Control": "public, max-age=86400"})


@app.get("/vendor/OrbitControls.js")
def serve_orbit_controls() -> FileResponse:
    return FileResponse(STATIC_DIR / "OrbitControls.js", media_type="application/javascript", headers={"Cache-Control": "public, max-age=86400"})


@app.get("/vendor/plotly.min.js")
def serve_plotly() -> FileResponse:
    plotly_js = Path(plotly.__file__).resolve().parent / "package_data" / "plotly.min.js"
    if not plotly_js.exists():
        raise HTTPException(status_code=404, detail="plotly.min.js not found in environment")
    return FileResponse(plotly_js, media_type="application/javascript", headers={"Cache-Control": "public, max-age=86400"})


@app.get("/api/health")
def api_health() -> dict[str, Any]:
    bm = _load_benchmarks()
    return {
        "status": "ok",
        "service": "kyber",
        "koi_pr_auc": bm.get("koi_holdout", {}).get("pr_auc", 0.9319),
        "recovery_rate": bm.get("injection_recovery", {}).get("recovery_rate_snr_ge_7_1", 0.989),
    }


def _star_slug(star_key: str) -> str:
    return star_key.strip().lower().replace("_", "-").replace(" ", "-")


def _build_star_aliases(
    key: str,
    catalog_id: str | None,
    kepid: int | None,
    tic_id: int | None,
) -> list[str]:
    aliases: list[str] = [key, key.replace("-", " ").replace("_", " "), _star_slug(key)]
    if kepid is not None:
        aliases.extend([f"KIC {kepid}", f"KIC_{kepid}", f"KIC-{kepid}", str(kepid)])
    if tic_id is not None:
        aliases.extend([f"TIC {tic_id}", f"TIC_{tic_id}", f"TIC-{tic_id}", str(tic_id)])
    if catalog_id:
        aliases.append(catalog_id)
        upper_cid = catalog_id.upper()
        # Expand e.g. K00351.01 -> K00351, KOI-351, KOI 351, 351
        if upper_cid.startswith("K") and "." in upper_cid:
            stem = upper_cid.split(".", 1)[0][1:].lstrip("0") or "0"
            aliases.extend([upper_cid.split(".", 1)[0], f"KOI-{stem}", f"KOI {stem}", f"KOI-{upper_cid.split('.', 1)[0][1:]}"])
        elif upper_cid.startswith("TOI"):
            stem = upper_cid.replace("TOI", "").strip().lstrip(" ").split(".", 1)[0]
            if stem:
                aliases.extend([f"TOI-{stem}", f"TOI {stem}"])
    # Deduplicate preserving order
    seen: set[str] = set()
    out: list[str] = []
    for a in aliases:
        norm = a.strip()
        if norm and norm.lower() not in seen:
            seen.add(norm.lower())
            out.append(norm)
    return out


@functools.lru_cache(maxsize=1)
def _build_stars_catalog() -> list[dict[str, Any]]:
    demo = _load_demo_results()
    triage_payloads = _load_triage_cache().get("star_payloads", {})
    blind_pool = _load_benchmarks().get("unseen_generalization", {}).get("blind_demo_pool", [])

    stars: list[dict[str, Any]] = []
    for preset in CORE_PRESETS:
        key = preset["key"]
        meta = resolve_star_metadata(key)
        cands = demo.get(key, {}).get("candidates", [])
        stars.append(
            {
                **preset,
                "slug": _star_slug(key),
                "catalog_id": meta.get("catalog_id"),
                "kepid": meta.get("kepid"),
                "tic_id": meta.get("tic_id"),
                "spectral_class": meta.get("spectral_class"),
                "teff_k": meta.get("teff_k"),
                "radius_solar": meta.get("radius_solar"),
                "signal_count": len(cands),
                "is_unseen": False,
                "aliases": _build_star_aliases(key, meta.get("catalog_id"), meta.get("kepid"), meta.get("tic_id")),
            }
        )

    for entry in blind_pool:
        key = entry["blind_id"]
        tid = entry.get("target_id")
        cands = triage_payloads.get(tid, {}).get("candidates", []) if tid else []
        stars.append(
            {
                "key": key,
                "slug": _star_slug(key),
                "short_label": f"{key} · {entry['mission']} Blind",
                "detail_label": entry["display_label"],
                "group": "Unseen Blind Pool",
                "mission": entry["mission"],
                "catalog_id": "Blind Unseen",
                "kepid": None,
                "tic_id": None,
                "spectral_class": None,
                "teff_k": None,
                "radius_solar": None,
                "signal_count": len(cands),
                "is_unseen": True,
                "aliases": _build_star_aliases(key, None, None, None),
            }
        )

    core_keys = {s["key"] for s in CORE_PRESETS}
    for sid in sorted(triage_payloads.keys()):
        if sid in core_keys:
            continue
        mission = "TESS" if sid.startswith("TIC_") else "Kepler"
        meta = resolve_star_metadata(sid)
        cands = triage_payloads.get(sid, {}).get("candidates", [])
        stars.append(
            {
                "key": sid,
                "slug": _star_slug(sid),
                "short_label": f"{sid} · {mission}",
                "detail_label": f"{sid} [{mission} · Triage Cache]",
                "group": "Triage Batch Cache",
                "mission": mission,
                "catalog_id": meta.get("catalog_id"),
                "kepid": meta.get("kepid"),
                "tic_id": meta.get("tic_id"),
                "spectral_class": meta.get("spectral_class"),
                "teff_k": meta.get("teff_k"),
                "radius_solar": meta.get("radius_solar"),
                "signal_count": len(cands),
                "is_unseen": True,
                "aliases": _build_star_aliases(sid, meta.get("catalog_id"), meta.get("kepid"), meta.get("tic_id")),
            }
        )
    return stars


@functools.lru_cache(maxsize=1)
def _canonical_key_map() -> dict[str, str]:
    m: dict[str, str] = {}
    for item in _build_stars_catalog():
        k = item["key"]
        m[k.lower()] = k
        m[item["slug"]] = k
        for al in item.get("aliases", []):
            m.setdefault(al.lower(), k)
    return m


def _canonical_star_key(raw_key: str) -> str:
    return _canonical_key_map().get(raw_key.strip().lower(), raw_key)


@app.get("/api/stars")
def api_stars() -> dict[str, Any]:
    return {"stars": _build_stars_catalog()}


@app.get("/api/star/{star_key}")
def api_get_star(star_key: str) -> JSONResponse:
    star_key = _canonical_star_key(star_key)
    if star_key in _ENRICHED_STAR_CACHE:
        return JSONResponse(_ENRICHED_STAR_CACHE[star_key])
    star_data, blind_entry = _resolve_star_data(star_key)
    enriched = _enrich_star_response(star_key, star_data, blind_entry)
    _ENRICHED_STAR_CACHE[star_key] = enriched
    return JSONResponse(enriched)


@app.post("/api/star/{star_key}/rerun")
def api_rerun_star(star_key: str) -> JSONResponse:
    star_key = _canonical_star_key(star_key)
    blind_map = _get_blind_map()
    if star_key in blind_map:
        pq_path = PROJECT_ROOT / str(blind_map[star_key]["parquet_path"])
        df = load_parquet(pq_path)
        res = _run_pipeline_df(df, label=star_key, max_planets=2)
        _RUNTIME_STAR_CACHE[star_key] = res
        enriched = _enrich_star_response(star_key, res, blind_map[star_key])
        _ENRICHED_STAR_CACHE[star_key] = enriched
        return JSONResponse(enriched)

    val_pq = CACHE_DIR / "validation" / f"{star_key}.parquet"
    if val_pq.exists():
        df = load_parquet(val_pq)
        res = _run_pipeline_df(df, label=star_key, max_planets=2)
    else:
        df = load_parquet(star_key)
        res = _run_pipeline_df(df, label=star_key, max_planets=3)
    _RUNTIME_STAR_CACHE[star_key] = res
    enriched = _enrich_star_response(star_key, res, None)
    _ENRICHED_STAR_CACHE[star_key] = enriched
    return JSONResponse(enriched)


@app.post("/api/upload")
async def api_upload_csv(file: UploadFile = File(...)) -> JSONResponse:
    if not file.filename:
        raise HTTPException(status_code=400, detail="Missing filename")
    df = load_csv(file.file)
    stem = Path(file.filename).stem or "CustomCSV"
    star_key = f"custom_{stem}"
    res = _run_pipeline_df(df, label=stem, max_planets=3)
    _RUNTIME_STAR_CACHE[star_key] = res
    return JSONResponse(_enrich_star_response(star_key, res, None))


@app.get("/api/star/{star_key}/report", response_class=HTMLResponse)
def api_star_report(star_key: str, cand_idx: int = Query(1, ge=1)) -> HTMLResponse:
    star_key = _canonical_star_key(star_key)
    star_data, _ = _resolve_star_data(star_key)
    cands = star_data.get("candidates", [])
    if not cands:
        raise HTTPException(status_code=404, detail="No candidates detected for this target")
    chosen = next((c for c in cands if int(c.get("candidate_index", 0)) == cand_idx), cands[0])
    star_meta = resolve_star_metadata(star_key)
    phys = compute_physical_properties(chosen, star_meta)
    html = build_html_audit_report(
        star_label=str(star_data.get("label", star_key)),
        cand=chosen,
        phys=phys,
        star_meta=star_meta,
        star_data=star_data,
    )
    return HTMLResponse(
        content=html,
        headers={
            "Content-Disposition": f'attachment; filename="{star_key}_cand{chosen["candidate_index"]}_audit_report.html"'
        },
    )


@app.get("/api/triage")
def api_triage() -> JSONResponse:
    cache = _load_triage_cache()
    if not cache:
        raise HTTPException(status_code=404, detail="triage_cache.json not found")
    return JSONResponse({"generated_at": cache.get("generated_at"), "batches": cache.get("batches", {})})


class SandboxRequest(BaseModel):
    base_star: str = Field("Kepler-10")
    depth_ppm: float = Field(1200.0, ge=100.0, le=5000.0)
    period: float = Field(5.5, ge=1.5, le=25.0)
    impact_b: float = Field(0.25, ge=0.0, le=0.92)


@app.post("/api/sandbox")
def api_sandbox(req: SandboxRequest) -> JSONResponse:
    df_base = load_parquet(req.base_star)
    t_arr = df_base["time"].to_numpy(dtype=np.float64)
    f_arr = df_base["flux"].to_numpy(dtype=np.float64)
    fe_arr = df_base["flux_err"].to_numpy(dtype=np.float64)

    p_sec = float(req.period) * 86400.0
    a_rs = ((GRAVITATIONAL_CONST_CGS * SOLAR_DENSITY_G_CM3 * (p_sec ** 2)) / (3.0 * np.pi)) ** (1.0 / 3.0)
    rp_rs = float(np.sqrt(req.depth_ppm * 1e-6))

    params = batman.TransitParams()
    params.t0 = float(t_arr[0] + 0.37 * req.period)
    params.per = float(req.period)
    params.rp = rp_rs
    params.a = float(a_rs)
    params.inc = float(np.degrees(np.arccos(np.clip(req.impact_b / max(a_rs, 1.05), -0.999, 0.999))))
    params.ecc = 0.0
    params.w = 90.0
    params.u = [0.4, 0.25]
    params.limb_dark = "quadratic"

    transit_lc = np.asarray(batman.TransitModel(params, t_arr).light_curve(params), dtype=np.float64)
    injected_flux = f_arr * transit_lc

    model_phase = np.linspace(-0.5, 0.5, 2001)
    dense_params = batman.TransitParams()
    dense_params.t0 = 0.0
    dense_params.per = float(req.period)
    dense_params.rp = rp_rs
    dense_params.a = float(a_rs)
    dense_params.inc = params.inc
    dense_params.ecc = 0.0
    dense_params.w = 90.0
    dense_params.u = [0.4, 0.25]
    dense_params.limb_dark = "quadratic"
    dense_lc = batman.TransitModel(dense_params, model_phase * req.period).light_curve(dense_params)
    tr_idx = dense_lc < 1.0 - 1e-6
    inj_dur_hours = float((model_phase[tr_idx][-1] - model_phase[tr_idx][0]) * req.period * 24.0) if np.any(tr_idx) else 2.5
    inj_actual_depth_ppm = float((1.0 - np.min(dense_lc)) * 1e6)

    inj_df = pd.DataFrame({"time": t_arr, "flux": injected_flux, "flux_err": fe_arr})
    res = _run_pipeline_df(inj_df, label=f"{req.base_star}+Injected", max_planets=2)
    cands = res.get("candidates", [])
    matched = min(cands, key=lambda c: abs(c["period"] - req.period) / max(req.period, 1e-6)) if cands else None

    return JSONResponse(
        {
            "injected": {
                "base_star": req.base_star,
                "period": float(req.period),
                "depth_ppm": inj_actual_depth_ppm,
                "requested_depth_ppm": float(req.depth_ppm),
                "duration_hours": inj_dur_hours,
                "impact_b": float(req.impact_b),
            },
            "matched": matched,
            "n_candidates": len(cands),
        }
    )


class StressRequest(BaseModel):
    base_star: str = Field("Kepler-10")
    depth_ppm: float = Field(1200.0, ge=50.0, le=10000.0)
    period: float = Field(5.5, ge=1.0, le=30.0)
    impact_b: float = Field(0.20, ge=0.0, le=0.92)
    stellar_rotation: bool = Field(False)
    stellar_flares: bool = Field(False)
    noise_multiplier: float = Field(1.0, ge=1.0, le=5.0)
    downlink_gaps: bool = Field(False)
    shallow_earth: bool = Field(False)
    eb_impostor: bool = Field(False)
    multi_planet: bool = Field(False)


@app.post("/api/stress")
def api_stress(req: StressRequest) -> JSONResponse:
    base_arg = req.base_star
    if base_arg != "synthetic_quiet":
        canon = _canonical_star_key(base_arg)
        blind_map = _get_blind_map()
        if canon in blind_map:
            base_arg = str(PROJECT_ROOT / str(blind_map[canon]["parquet_path"]))
        elif (CACHE_DIR / "validation" / f"{canon}.parquet").exists() and not (CACHE_DIR / f"{canon}.parquet").exists():
            base_arg = str(CACHE_DIR / "validation" / f"{canon}.parquet")
        else:
            base_arg = canon
    res = run_stress_scenario(
        base_star=base_arg,
        depth_ppm=req.depth_ppm,
        period=req.period,
        impact_b=req.impact_b,
        stellar_rotation=req.stellar_rotation,
        stellar_flares=req.stellar_flares,
        noise_multiplier=req.noise_multiplier,
        downlink_gaps=req.downlink_gaps,
        shallow_earth=req.shallow_earth,
        eb_impostor=req.eb_impostor,
        multi_planet=req.multi_planet,
    )
    return JSONResponse(res)


@app.get("/api/benchmarks")
def api_benchmarks() -> JSONResponse:
    return JSONResponse(_load_benchmarks())


@app.get("/api/news")
def api_news() -> dict[str, Any]:
    return {
        "items": [
            {
                "id": "excite-antarctica",
                "url": "https://science.nasa.gov/missions/scientific-balloons/nasas-excite-balloon-mission-ready-for-antarctic-flight/",
                "tag": "SCIENTIFIC BALLOONS · DEC 9, 2026",
                "title": "NASA’s EXCITE Balloon Mission Ready for Antarctic Flight",
                "summary": "NASA’s EXCITE scientific balloon mission has completed preparations for a multiday flight from Antarctica to study hot Jupiter exoplanet atmospheres.",
                "metric": "5 MIN READ · NASA SCIENCE",
                "accent": "#38bdf8",
                "image": "/assets/news/excite-balloon.jpg",
                "image_credit": "NASA / Scientific Balloons",
                "gradient": "radial-gradient(circle at 72% 32%, rgba(56,189,248,0.42), rgba(14,165,233,0.14) 52%, rgba(10,14,22,0.92))",
            },
            {
                "id": "roman-beta-carinae",
                "url": "https://science.nasa.gov/missions/roman-space-telescope/nasas-roman-successfully-masks-glare-of-nearby-star-beta-carinae/",
                "tag": "ROMAN SPACE TELESCOPE · DEC 7, 2026",
                "title": "NASA’s Roman Successfully Masks Glare of Nearby Star Beta Carinae",
                "summary": "Using the Coronagraph Instrument, astronomers cancelled out nearly all of the light from nearby star Beta Carinae to demonstrate direct exoplanet imaging.",
                "metric": "6 MIN READ · CORONAGRAPH",
                "accent": "#10b981",
                "image": "/assets/news/roman-coronagraph.jpg",
                "image_credit": "NASA / Roman / JPL-Caltech",
                "gradient": "radial-gradient(circle at 68% 36%, rgba(16,185,129,0.40), rgba(56,189,248,0.16) 54%, rgba(10,14,22,0.92))",
            },
            {
                "id": "lisa-gravitational-waves",
                "url": "https://science.nasa.gov/missions/lisa/gravitational-waves-can-reveal-new-worlds/",
                "tag": "LISA OBSERVATORY · NOV 10, 2026",
                "title": "NASA Scientists Show How Gravitational Waves Can Reveal New Worlds",
                "summary": "Two studies led by NASA astrophysicists show in new detail how the LISA gravitational-wave observatory could detect exoplanets around compact binaries.",
                "metric": "5 MIN READ · GRAVITATIONAL WAVES",
                "accent": "#818cf8",
                "image": "/assets/news/lisa-waves.jpg",
                "image_credit": "NASA / LISA Science",
                "gradient": "radial-gradient(circle at 70% 35%, rgba(129,140,248,0.42), rgba(56,189,248,0.16) 54%, rgba(10,14,22,0.92))",
            },
            {
                "id": "hubble-second-gen-planet",
                "url": "https://science.nasa.gov/missions/hubble/suspected-second-generation-planet-solves-nasa-hubble-cold-case/",
                "tag": "HUBBLE SPACE TELESCOPE · OCT 5, 2026",
                "title": "Suspected Second-generation Planet Solves NASA Hubble Cold Case",
                "summary": "New analysis of archival Hubble Space Telescope data points to the possibility of “dead” white dwarf stars hosting second-generation planetary systems.",
                "metric": "5 MIN READ · WHITE DWARF",
                "accent": "#f59e0b",
                "image": "/assets/news/hubble-whitedwarf.jpg",
                "image_credit": "NASA / ESA / Hubble",
                "gradient": "radial-gradient(circle at 70% 34%, rgba(245,158,11,0.40), rgba(56,189,248,0.15) 54%, rgba(10,14,22,0.92))",
            },
        ]
    }


class ExplainRequest(BaseModel):
    star_key: str | None = None
    candidate_index: int | None = None
    star_name: str | None = None
    mission: str | None = None
    period: float | None = None
    depth_ppm: float | None = None
    depth_ppm_err: float | None = None
    duration_hours: float | None = None
    duration_hours_err: float | None = None
    duration_ratio: float | None = None
    odd_even_sigma: float | None = None
    secondary_sigma: float | None = None
    pont_beta: float | None = None
    v_shape_flat_fraction: float | None = None
    period_alias_score: float | None = None
    snr: float | None = None
    snr_red_corrected: float | None = None
    sde: float | None = None
    disposition: str | None = None
    calibrated_score: float | None = None
    force_offline: bool = False


@app.post("/api/explain")
def api_explain(req: ExplainRequest) -> JSONResponse:
    metrics: dict[str, Any] = {}
    if req.star_key:
        canon = _canonical_star_key(req.star_key)
        try:
            star_data, _ = _resolve_star_data(canon)
            cands = star_data.get("candidates", [])
            if cands:
                target_idx = req.candidate_index if req.candidate_index is not None else 1
                chosen = next((c for c in cands if int(c.get("candidate_index", 0)) == target_idx), cands[0])
                metrics = extract_metrics_from_candidate(canon, chosen)
            else:
                metrics = {"star_key": canon, "star_name": star_data.get("label", canon)}
        except HTTPException:
            metrics = {"star_key": canon, "star_name": req.star_name or canon}

    req_dict = req.model_dump(exclude={"force_offline"}, exclude_none=True)
    metrics.update(req_dict)
    result = explain_candidate(metrics, force_offline=req.force_offline)
    return JSONResponse(result)
