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
from kyber.triage import compute_nasa_agreement, resolve_nasa_disposition
from kyber.vet import vet_candidate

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

    enriched_cands = []
    for cand in star_data.get("candidates", []):
        phys = compute_physical_properties(cand, star_meta)
        nasa_disp, nasa_cid = ("HIDDEN (Blind)", "Unseen Test") if is_blind else resolve_nasa_disposition(
            star_key, mission, cand_period=float(cand["period"])
        )
        agrees = "Blind" if is_blind else compute_nasa_agreement(cand["ml"]["final_verdict"], nasa_disp)
        c_copy = dict(cand)
        c_copy["physical"] = phys
        c_copy["nasa_disposition"] = nasa_disp
        c_copy["nasa_catalog_id"] = nasa_cid
        c_copy["agrees_with_nasa"] = agrees
        enriched_cands.append(c_copy)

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


@app.get("/api/stars")
def api_stars() -> dict[str, Any]:
    stars = list(CORE_PRESETS)
    blind_pool = _load_benchmarks().get("unseen_generalization", {}).get("blind_demo_pool", [])
    for entry in blind_pool:
        stars.append(
            {
                "key": entry["blind_id"],
                "short_label": f"{entry['blind_id']} · {entry['mission']} Blind",
                "detail_label": entry["display_label"],
                "group": "Unseen Blind Pool",
                "mission": entry["mission"],
            }
        )
    core_keys = {s["key"] for s in CORE_PRESETS}
    triage_payloads = _load_triage_cache().get("star_payloads", {})
    for sid in sorted(triage_payloads.keys()):
        if sid in core_keys:
            continue
        mission = "TESS" if sid.startswith("TIC_") else "Kepler"
        stars.append(
            {
                "key": sid,
                "short_label": f"{sid} · {mission}",
                "detail_label": f"{sid} [{mission} · Triage Cache]",
                "group": "Triage Batch Cache",
                "mission": mission,
            }
        )
    return {"stars": stars}


@app.get("/api/star/{star_key}")
def api_get_star(star_key: str) -> JSONResponse:
    if star_key in _ENRICHED_STAR_CACHE:
        return JSONResponse(_ENRICHED_STAR_CACHE[star_key])
    star_data, blind_entry = _resolve_star_data(star_key)
    enriched = _enrich_star_response(star_key, star_data, blind_entry)
    _ENRICHED_STAR_CACHE[star_key] = enriched
    return JSONResponse(enriched)


@app.post("/api/star/{star_key}/rerun")
def api_rerun_star(star_key: str) -> JSONResponse:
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


@app.get("/api/benchmarks")
def api_benchmarks() -> JSONResponse:
    return JSONResponse(_load_benchmarks())


@app.get("/api/news")
def api_news() -> dict[str, Any]:
    return {
        "items": [
            {
                "id": "kepler-10b",
                "star_key": "Kepler-10",
                "tag": "FAINT SUPER-EARTH · KIC 11904151",
                "title": "Kepler-10b: Ultra-Short-Period Lava World Recovered at 176 ppm",
                "summary": "KYBER isolates the 0.8375-day signal (1.45 R⊕, Teq ≈ 1961 K) while preserving 96%+ of transit depth during biweight detrending.",
                "metric": "100/100 · PLANET CANDIDATE",
                "accent": "#10b981",
                "image": "/assets/news/kepler-10b.jpg",
                "image_credit": "NASA / Ames / Dana Berry",
                "gradient": "radial-gradient(circle at 72% 32%, rgba(251,146,60,0.45), rgba(16,185,129,0.14) 52%, rgba(10,14,22,0.92))",
            },
            {
                "id": "kepler-90",
                "star_key": "Kepler-90",
                "tag": "MULTI-PLANET SYSTEM · KIC 11442793",
                "title": "Kepler-90: Iterative Multi-Planet Masking Uncovers 59.75 d World",
                "summary": "After masking dominant dips, iterative BLS→TLS search locks onto Kepler-90d (2.57 R⊕) cleanly with all 5 physics gates passing.",
                "metric": "3 SIGNALS · MULTI-PLANET",
                "accent": "#38bdf8",
                "image": "/assets/news/kepler-90.jpg",
                "image_credit": "NASA / Ames / JPL-Caltech",
                "gradient": "radial-gradient(circle at 68% 36%, rgba(56,189,248,0.42), rgba(99,102,241,0.18) 54%, rgba(10,14,22,0.92))",
            },
            {
                "id": "toi-700",
                "star_key": "TOI-700",
                "tag": "CROSS-MISSION TESS · TIC 150428135",
                "title": "TOI-700: M-Dwarf Planetary System Validated Across TESS Cadence",
                "summary": "Using real ExoFOP-TESS stellar parameters (0.42 R☉, 3482 K), KYBER recovers the 16.05-day Neptune-class transit cleanly.",
                "metric": "TESS · 2.13 R⊕ · 327 K",
                "accent": "#818cf8",
                "image": "/assets/news/toi-700.jpg",
                "image_credit": "NASA / Goddard / JPL-Caltech",
                "gradient": "radial-gradient(circle at 70% 35%, rgba(248,113,113,0.40), rgba(56,189,248,0.16) 54%, rgba(10,14,22,0.92))",
            },
            {
                "id": "eb-impostor-1",
                "star_key": "EB-Impostor-1",
                "tag": "FALSE POSITIVE LAB · KOI K06252.01",
                "title": "EB-Impostor-1: Secondary Eclipse & V-Shape Trap Unmasks Binary",
                "summary": "A 76,738 ppm eclipsing binary mimics a deep transit—until KYBER's Phase 0.5 secondary eclipse detector raises a HARD flag.",
                "metric": "0/100 · LIKELY FALSE POSITIVE",
                "accent": "#ef4444",
                "image": "/assets/news/eb-impostor.jpg",
                "image_credit": "NASA / JPL-Caltech / T. Pyle",
                "gradient": "radial-gradient(circle at 70% 34%, rgba(239,68,68,0.42), rgba(245,158,11,0.15) 54%, rgba(10,14,22,0.92))",
            },
        ]
    }
