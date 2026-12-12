"""Export real cached NASA MAST photometry and KYBER pipeline outputs to web/public/data/systems.json."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from kyber.ingest import CACHE_DIR, DATA_DIR
from kyber.orbital3d import compute_physical_properties, resolve_star_metadata
from kyber.stress import run_stress_scenario
from kyber.triage import compute_nasa_agreement, resolve_nasa_disposition

DEMO_RESULTS_PATH = CACHE_DIR / "demo_results.json"
TRIAGE_CACHE_PATH = CACHE_DIR / "triage_cache.json"
BENCHMARKS_PATH = DATA_DIR / "benchmarks.json"
OUT_PATH = PROJECT_ROOT / "web" / "public" / "data" / "systems.json"
STRESS_OUT_PATH = PROJECT_ROOT / "web" / "public" / "data" / "stress_lab.json"

OFFICIAL_PLANET_NAMES = {
    "Kepler-10": [
        (0.8375, 0.05, "Kepler-10 b"),
        (45.294, 0.50, "Kepler-10 c"),
    ],
    "Kepler-90": [
        (7.008, 0.15, "Kepler-90 b"),
        (8.719, 0.15, "Kepler-90 c"),
        (59.737, 0.60, "Kepler-90 d"),
        (91.939, 1.00, "Kepler-90 e"),
        (124.914, 1.00, "Kepler-90 f"),
        (210.607, 1.50, "Kepler-90 g"),
        (331.601, 2.00, "Kepler-90 h"),
        (14.449, 0.25, "Kepler-90 i"),
    ],
    "TOI-700": [
        (9.977, 0.20, "TOI-700 b"),
        (16.051, 0.25, "TOI-700 c"),
        (37.424, 0.50, "TOI-700 d"),
        (27.810, 0.50, "TOI-700 e"),
    ],
}


def format_confidence_pct(score: float) -> str:
    """Format calibrated 0-100 score as a percentage capped at '>99%'."""
    val = float(score)
    if val >= 99.5:
        return ">99%"
    if val <= 0.5:
        return "<1%"
    return f"{int(round(val))}%"


def match_candidate_name(star_key: str, cand: dict[str, Any], idx: int) -> tuple[str, bool]:
    """Return (display_name, is_official_match) for a detected candidate."""
    per = float(cand.get("period", 0.0))
    for known_p, tol, official_name in OFFICIAL_PLANET_NAMES.get(star_key, []):
        if abs(per - known_p) <= tol:
            return official_name, True
    if star_key.startswith("EB-Impostor"):
        return f"{star_key} Comp #{idx + 1}", False
    return f"Signal {idx + 1}", False


def enhance_soft_flag_note(star_key: str, cand: dict[str, Any], display_name: str) -> str:
    """Return plain-English soft-flag explanation if any soft flags are raised."""
    vet = cand.get("vetting", {})
    soft_flags = vet.get("soft_flags", []) or []
    if not soft_flags:
        return ""
    if star_key == "Kepler-10" and display_name == "Signal 3" and "period_alias" in soft_flags:
        return (
            f"Period Alias (SOFT): Signal 3 at {cand['period']:.2f} d sits close to "
            "Kepler-10 c (45.29 d) and may reflect residual harmonic/windowing power."
        )
    reasons = [
        g.get("reason", "")
        for g in vet.get("gates", [])
        if g.get("flagged") and g.get("severity") == "SOFT"
    ]
    return " | ".join(r for r in reasons if r)


def downsample_list(arr: list[float] | np.ndarray, max_points: int = 450) -> list[float]:
    """Downsample a 1D numeric sequence evenly to <= max_points."""
    n = len(arr)
    if n == 0:
        return []
    if n <= max_points:
        return [round(float(x), 6) for x in arr]
    idx = np.linspace(0, n - 1, max_points, dtype=int)
    return [round(float(arr[i]), 6) for i in idx]


def export_star(
    star_key: str,
    raw_payload: dict[str, Any],
    is_blind: bool = False,
    blind_entry: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build serializable web entry for one star."""
    star_meta = resolve_star_metadata(star_key)
    mission = (
        "TESS"
        if (star_key.startswith("TIC_") or star_key.startswith("TOI") or (blind_entry and blind_entry.get("mission") == "TESS"))
        else "Kepler"
    )

    raw_s = raw_payload.get("raw_series", {})
    clean_s = raw_payload.get("clean_series", {})
    naive_s = raw_payload.get("naive_series", {})
    dc = raw_payload.get("depth_comparison", {})

    photometry = {
        "raw_time": downsample_list(raw_s.get("time", []), 450),
        "raw_flux": downsample_list(raw_s.get("flux", []), 450),
        "trend_flux": downsample_list(raw_s.get("trend", []), 450),
        "clean_time": downsample_list(clean_s.get("time", []), 450),
        "clean_flux": downsample_list(clean_s.get("flux", []), 450),
        "naive_median_flux": downsample_list(naive_s.get("flux", []), 450),
        "naive_depth_ppm": round(float(dc.get("naive_depth_ppm", 0.0)), 2),
        "kyber_depth_ppm": round(float(dc.get("kyber_depth_ppm", 0.0)), 2),
    }

    cands_out: list[dict[str, Any]] = []
    for idx, cand in enumerate(raw_payload.get("candidates", [])):
        phys = compute_physical_properties(cand, star_meta)
        display_name, is_official = match_candidate_name(star_key, cand, idx)
        nasa_disp, nasa_cid = (
            ("HIDDEN (Blind)", "Unseen Test")
            if is_blind
            else resolve_nasa_disposition(star_key, mission, cand_period=float(cand["period"]))
        )
        agrees = "Blind" if is_blind else compute_nasa_agreement(cand["ml"]["final_verdict"], nasa_disp)
        score = float(cand["ml"]["calibrated_score"])
        soft_note = enhance_soft_flag_note(star_key, cand, display_name)

        folded = cand.get("folded", {})
        ml = cand.get("ml", {})
        cands_out.append(
            {
                "candidate_index": int(cand.get("candidate_index", idx + 1)),
                "display_name": display_name,
                "is_official_match": is_official,
                "period": round(float(cand["period"]), 6),
                "t0": round(float(cand["t0"]), 6),
                "depth_ppm": round(float(cand["depth_ppm"]), 2),
                "depth_ppm_err": round(float(cand.get("depth_ppm_err", 0.0)), 2),
                "duration_days": round(float(cand["duration_days"]), 6),
                "duration_hours": round(float(cand["duration_hours"]), 3),
                "duration_hours_err": round(float(cand.get("duration_hours_err", 0.0)), 3),
                "sde": round(float(cand["sde"]), 2),
                "snr": round(float(cand["snr"]), 2),
                "snr_red_corrected": round(float(cand.get("snr_red_corrected", cand["snr"])), 2),
                "beta_red_noise": round(float(cand.get("beta_red_noise", 1.0)), 3),
                "impact_parameter": round(float(cand.get("impact_parameter", 0.0)), 3),
                "rp_rs": round(float(cand.get("rp_rs", 0.0)), 5),
                "a_rs": round(float(cand.get("a_rs", 0.0)), 3),
                "confidence_pct": format_confidence_pct(score),
                "calibrated_score": round(score, 2),
                "verdict": ml.get("final_verdict", "NEEDS REVIEW"),
                "matches_nasa": agrees,
                "nasa_disposition": nasa_disp,
                "nasa_catalog_id": nasa_cid,
                "soft_flag_note": soft_note,
                "physical": phys,
                "vetting": cand.get("vetting", {}),
                "phase": downsample_list(folded.get("phase", []), 350),
                "folded_flux": downsample_list(folded.get("flux", []), 350),
                "batman_model_flux": downsample_list(folded.get("model_flux", []), 350),
                "model_phase": downsample_list(folded.get("model_phase", []), 350),
                "gradcam_weights": [round(float(w), 4) for w in ml.get("gradcam_weights", [])],
                "shap_values": ml.get("shap_values", {}),
            }
        )

    return {
        "star_key": star_key,
        "mission": mission,
        "star_meta": star_meta,
        "n_points": int(raw_payload.get("n_points", 0)),
        "time_span_days": round(float(raw_payload.get("time_span_days", 0.0)), 2),
        "photometry": photometry,
        "candidates": cands_out,
    }


def main() -> None:
    demo = json.loads(DEMO_RESULTS_PATH.read_text(encoding="utf-8")) if DEMO_RESULTS_PATH.exists() else {}
    triage = json.loads(TRIAGE_CACHE_PATH.read_text(encoding="utf-8")) if TRIAGE_CACHE_PATH.exists() else {}
    benchmarks = json.loads(BENCHMARKS_PATH.read_text(encoding="utf-8")) if BENCHMARKS_PATH.exists() else {}

    triage_payloads = triage.get("star_payloads", {})
    blind_pool = benchmarks.get("unseen_generalization", {}).get("blind_demo_pool", [])

    systems: dict[str, Any] = {}
    for k in ["Kepler-10", "Kepler-90", "TOI-700", "EB-Impostor-1", "EB-Impostor-2"]:
        if k in demo:
            systems[k] = export_star(k, demo[k], is_blind=False)

    for entry in blind_pool:
        bid = entry["blind_id"]
        tid = entry["target_id"]
        payload = triage_payloads.get(tid) or demo.get(bid)
        if payload is not None:
            systems[bid] = export_star(bid, payload, is_blind=True, blind_entry=entry)

    for sid, payload in triage_payloads.items():
        if sid not in systems:
            systems[sid] = export_star(sid, payload, is_blind=False)

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps({"systems": systems, "count": len(systems)}, separators=(",", ":")), encoding="utf-8")
    size_mb = OUT_PATH.stat().st_size / (1024 * 1024)
    print(f"Exported {len(systems)} stars to {OUT_PATH} ({size_mb:.2f} MB)")

    stress_presets = [
        ("clean_neptune", "Clean Neptune Baseline (1,500 ppm)", {"base_star": "synthetic_quiet", "depth_ppm": 1500.0, "period": 5.5, "impact_b": 0.20}),
        ("spots_flares", "Active Star: Spots + Flares", {"base_star": "synthetic_quiet", "depth_ppm": 1200.0, "period": 4.8, "impact_b": 0.22, "stellar_rotation": True, "stellar_flares": True}),
        ("tess_gaps", "TESS Sector + Downlink Gaps + 2× Noise", {"base_star": "TOI-700", "depth_ppm": 2200.0, "period": 6.2, "impact_b": 0.25, "noise_multiplier": 2.0, "downlink_gaps": True}),
        ("shallow_earth", "Shallow Earth (~100 ppm) on Quiet Star", {"base_star": "synthetic_quiet", "depth_ppm": 100.0, "period": 4.2, "impact_b": 0.15, "shallow_earth": True}),
        ("eb_impostor", "Eclipsing Binary Impostor (Phase 0.5 + V-Shape)", {"base_star": "synthetic_quiet", "depth_ppm": 4500.0, "period": 6.5, "impact_b": 0.88, "eb_impostor": True}),
        ("multi_planet", "Multi-Planet Overlapping Transits + Spots", {"base_star": "synthetic_quiet", "depth_ppm": 1400.0, "period": 4.1, "impact_b": 0.20, "stellar_rotation": True, "multi_planet": True}),
    ]
    scenarios = {}
    for key, title, kwargs in stress_presets:
        res = run_stress_scenario(**kwargs)
        res["preset_key"] = key
        res["preset_title"] = title
        scenarios[key] = res
    STRESS_OUT_PATH.write_text(json.dumps({"scenarios": scenarios, "count": len(scenarios)}, separators=(",", ":")), encoding="utf-8")
    print(f"Exported {len(scenarios)} stress scenarios to {STRESS_OUT_PATH}")


if __name__ == "__main__":
    main()
