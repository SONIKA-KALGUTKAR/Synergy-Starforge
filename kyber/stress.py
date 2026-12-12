"""Adversarial Stress Lab engine for KYBER (perturbation injection + real pipeline evaluation)."""

from __future__ import annotations

from dataclasses import asdict
from typing import Any

import batman
import numpy as np
import pandas as pd

from kyber.clean import clean_lightcurve
from kyber.detect import detect_candidates
from kyber.ingest import load_parquet
from kyber.model import GRAVITATIONAL_CONST_CGS, SOLAR_DENSITY_G_CM3, prepare_local_view, score_candidate
from kyber.vet import vet_candidate


def _inject_batman_transit(
    t_arr: np.ndarray,
    period: float,
    depth_ppm: float,
    impact_b: float,
    t0: float,
    secondary_depth_ppm: float = 0.0,
) -> tuple[np.ndarray, float]:
    """Generate a physical batman transit light curve (and optional secondary eclipse at phase 0.5)."""
    p_sec = float(period) * 86400.0
    a_rs = ((GRAVITATIONAL_CONST_CGS * SOLAR_DENSITY_G_CM3 * (p_sec ** 2)) / (3.0 * np.pi)) ** (1.0 / 3.0)
    rp_rs = float(np.sqrt(max(depth_ppm, 10.0) * 1e-6))

    params = batman.TransitParams()
    params.t0 = float(t0)
    params.per = float(period)
    params.rp = rp_rs
    params.a = float(a_rs)
    params.inc = float(np.degrees(np.arccos(np.clip(impact_b / max(a_rs, 1.05), -0.999, 0.999))))
    params.ecc = 0.0
    params.w = 90.0
    params.u = [0.4, 0.25]
    params.limb_dark = "quadratic"

    lc = np.asarray(batman.TransitModel(params, t_arr).light_curve(params), dtype=np.float64)
    actual_depth_ppm = float((1.0 - np.min(lc)) * 1e6)

    if secondary_depth_ppm > 0.0:
        sec_params = batman.TransitParams()
        sec_params.t0 = float(t0 + 0.5 * period)
        sec_params.per = float(period)
        sec_params.rp = float(np.sqrt(secondary_depth_ppm * 1e-6))
        sec_params.a = float(a_rs)
        sec_params.inc = params.inc
        sec_params.ecc = 0.0
        sec_params.w = 90.0
        sec_params.u = [0.4, 0.25]
        sec_params.limb_dark = "quadratic"
        sec_lc = np.asarray(batman.TransitModel(sec_params, t_arr).light_curve(sec_params), dtype=np.float64)
        lc = lc * sec_lc

    return lc, actual_depth_ppm


def run_stress_scenario(
    base_star: str = "Kepler-10",
    depth_ppm: float = 1200.0,
    period: float = 5.5,
    impact_b: float = 0.20,
    stellar_rotation: bool = False,
    stellar_flares: bool = False,
    noise_multiplier: float = 1.0,
    downlink_gaps: bool = False,
    shallow_earth: bool = False,
    eb_impostor: bool = False,
    multi_planet: bool = False,
    seed: int = 42,
) -> dict[str, Any]:
    """Inject realistic astronomical perturbations and run the full KYBER pipeline."""
    rng = np.random.default_rng(seed)

    if base_star == "synthetic_quiet":
        t_arr = np.arange(0.0, 60.0, 29.4 / 1440.0, dtype=np.float64)
        f_arr = 1.0 + rng.normal(0.0, 8e-5, size=len(t_arr))
        fe_arr = np.full(len(t_arr), 8e-5, dtype=np.float64)
    else:
        df_base = load_parquet(base_star)
        t_arr = df_base["time"].to_numpy(dtype=np.float64)
        f_arr = df_base["flux"].to_numpy(dtype=np.float64)
        fe_arr = df_base["flux_err"].to_numpy(dtype=np.float64)
        # Keep up to 4500 points (~90 d Kepler or ~27 d TESS) for fast interactive stress runs
        if len(t_arr) > 4500:
            t_arr = t_arr[:4500]
            f_arr = f_arr[:4500]
            fe_arr = fe_arr[:4500]

    t_span = float(t_arr[-1] - t_arr[0])
    eff_depth = 100.0 if shallow_earth else float(depth_ppm)
    eff_b = 0.88 if eb_impostor else float(impact_b)
    sec_depth = 0.42 * eff_depth if eb_impostor else 0.0

    t0_1 = float(t_arr[0] + 0.37 * period)
    lc1, actual_depth1 = _inject_batman_transit(t_arr, period, eff_depth, eff_b, t0_1, secondary_depth_ppm=sec_depth)
    flux_mod = f_arr * lc1

    injected_targets = [{"label": "Primary Injection", "period": float(period), "depth_ppm": actual_depth1, "is_eb": eb_impostor}]

    if multi_planet:
        p2 = float(min(max(period * 1.63, 1.8), 28.0))
        d2 = float(max(180.0, eff_depth * 0.72))
        t0_2 = float(t_arr[0] + 0.61 * p2)
        lc2, actual_depth2 = _inject_batman_transit(t_arr, p2, d2, 0.25, t0_2)
        flux_mod = flux_mod * lc2
        injected_targets.append({"label": "Sibling Planet", "period": p2, "depth_ppm": actual_depth2, "is_eb": False})

    # Apply Attack Conditions
    t_rel = t_arr - t_arr[0]
    if stellar_rotation:
        rot_p = 7.4
        flux_mod = flux_mod * (1.0 + 0.0028 * np.sin(2 * np.pi * t_rel / rot_p) + 0.0014 * np.cos(2 * np.pi * t_rel / (rot_p * 0.52)))

    if stellar_flares:
        n_flares = max(3, int(t_span / 12.0))
        flare_times = rng.uniform(t_arr[0] + 1.0, t_arr[-1] - 1.0, size=n_flares)
        for ft in flare_times:
            dt_f = t_arr - ft
            mask_f = (dt_f >= 0.0) & (dt_f < 0.25)
            flux_mod[mask_f] += rng.uniform(0.0035, 0.0085) * np.exp(-dt_f[mask_f] / 0.045)

    if noise_multiplier > 1.0:
        base_sig = float(np.nanmedian(fe_arr)) if len(fe_arr) else 1e-4
        extra_sig = base_sig * (float(noise_multiplier) - 1.0)
        white = rng.normal(0.0, extra_sig, size=len(t_arr))
        red = np.zeros(len(t_arr), dtype=np.float64)
        for i in range(1, len(t_arr)):
            red[i] = 0.72 * red[i - 1] + 0.45 * white[i]
        flux_mod = flux_mod + white + red
        fe_arr = fe_arr * float(noise_multiplier)

    if downlink_gaps:
        # Remove a 2.5-day TESS-style mid-sector downlink gap every 13.7 days
        keep = np.ones(len(t_arr), dtype=bool)
        g_start = t_arr[0] + 12.5
        while g_start < t_arr[-1]:
            keep &= ~((t_arr >= g_start) & (t_arr <= g_start + 2.5))
            g_start += 13.7
        # Also drop 8% random missing cadences
        keep &= rng.random(len(t_arr)) > 0.08
        t_arr = t_arr[keep]
        flux_mod = flux_mod[keep]
        fe_arr = fe_arr[keep]

    # Run actual KYBER pipeline
    cands = detect_candidates(t_arr, flux_mod, fe_arr, max_planets=3)
    scored: list[dict[str, Any]] = []
    for c in cands:
        v = vet_candidate(c)
        loc201 = prepare_local_view(c.folded_phase, c.folded_flux, duration_days=c.duration_days, period_days=c.period)
        s_res = score_candidate(
            {
                "period": c.period, "duration_days": c.duration_days, "duration_hours": c.duration_hours,
                "depth_ppm": c.depth_ppm, "snr": c.snr, "sde": c.sde, "odd_even_mismatch": c.odd_even_mismatch,
                "folded_phase": c.folded_phase, "folded_flux": c.folded_flux, "folded_flux_201": loc201,
            },
            {
                "gates": [asdict(g) for g in v.gates], "hard_flags": v.hard_flags,
                "soft_flags": v.soft_flags, "beta_red_noise": v.beta_red_noise,
            },
        )
        scored.append((c, v, s_res))

    # Match injected targets to recovered candidates
    matched_idx = None
    best_per_err = 999.0
    for i, (c, _, _) in enumerate(scored):
        rel_err = abs(c.period - period) / max(period, 1e-6)
        # Also accept 0.5x or 2x harmonic for explanation clarity, but track exact match < 2%
        if rel_err < best_per_err:
            best_per_err = rel_err
            matched_idx = i

    recovered_count = 0
    for inj in injected_targets:
        if any(abs(c.period - inj["period"]) / max(inj["period"], 1e-6) < 0.02 for c, _, _ in scored):
            recovered_count += 1

    detection_rate = recovered_count / max(len(injected_targets), 1)
    spurious_count = max(0, len(scored) - recovered_count)
    false_positive_rate = spurious_count / max(len(scored), 1) if scored else 0.0

    matched_out = None
    depth_preservation_pct = 0.0
    period_error_days = None
    period_error_ppm = None
    if matched_idx is not None:
        mc, mv, ms = scored[matched_idx]
        period_error_days = abs(float(mc.period) - float(period))
        period_error_ppm = 1e6 * period_error_days / max(float(period), 1e-6)
        depth_preservation_pct = min(150.0, 100.0 * float(mc.depth_ppm) / max(actual_depth1, 1e-6))
        if eb_impostor and ms["final_verdict"] == "PLANET CANDIDATE":
            false_positive_rate = 1.0

        n_f = len(mc.folded_phase)
        f_idx = np.linspace(0, n_f - 1, min(n_f, 450), dtype=int) if n_f > 0 else np.array([], dtype=int)
        matched_out = {
            "period": float(mc.period),
            "depth_ppm": float(mc.depth_ppm),
            "duration_hours": float(mc.duration_hours),
            "impact_parameter": float(mc.impact_parameter),
            "snr": float(mc.snr),
            "sde": float(mc.sde),
            "verdict": ms["final_verdict"],
            "calibrated_score": float(ms["calibrated_score"]),
            "hard_flags": list(mv.hard_flags),
            "soft_flags": list(mv.soft_flags),
            "gates": [asdict(g) for g in mv.gates],
            "folded": {
                "phase": [float(x) for x in mc.folded_phase[f_idx]] if len(f_idx) else [],
                "flux": [float(x) for x in mc.folded_flux[f_idx]] if len(f_idx) else [],
                "model_phase": [float(x) for x in mc.model_phase],
                "model_flux": [float(x) for x in mc.model_flux],
            },
        }

    # Build plain-English failure / survival explanation
    if eb_impostor and matched_out:
        if matched_out["verdict"] == "LIKELY FALSE POSITIVE":
            explanation = (
                f"SURVIVED IMPOSTOR TRAP: KYBER recovered P={matched_out['period']:.4f} d and immediately rejected it as "
                f"LIKELY FALSE POSITIVE via {', '.join(matched_out['hard_flags'] or ['physics gates'])}."
            )
        else:
            explanation = f"WARNING: Eclipsing binary received verdict {matched_out['verdict']} ({', '.join(matched_out['soft_flags'])})."
    elif matched_out and best_per_err < 0.02:
        explanation = (
            f"RECOVERED UNDER STRESS: Masked biweight cleaning preserved {depth_preservation_pct:.1f}% of the {actual_depth1:.0f} ppm dip "
            f"(period error {period_error_days:.5f} d), reaching SNR={matched_out['snr']:.1f}, SDE={matched_out['sde']:.1f} "
            f"→ {matched_out['verdict']}."
        )
    elif matched_out:
        explanation = (
            f"ALIAS / PARTIAL RECOVERY: Closest signal found at P={matched_out['period']:.4f} d "
            f"(injected {period:.4f} d, ΔP={period_error_days:.4f} d) due to gaps/noise floor."
        )
    else:
        explanation = (
            f"MISSED BELOW DETECTION THRESHOLD: Under noise multiplier {noise_multiplier:.1f}× and active perturbations, "
            f"the {actual_depth1:.0f} ppm dip fell below KYBER's SDE ≥ 7.5 detection floor."
        )

    clean_res = scored[0][0].clean_result if scored else clean_lightcurve(t_arr, flux_mod, fe_arr)
    n_p = len(clean_res.raw_time)
    p_idx = np.linspace(0, n_p - 1, min(n_p, 450), dtype=int) if n_p > 0 else np.array([], dtype=int)
    n_c = len(clean_res.time)
    c_idx = np.linspace(0, n_c - 1, min(n_c, 450), dtype=int) if n_c > 0 else np.array([], dtype=int)

    return {
        "injected": {
            "base_star": base_star,
            "period": float(period),
            "depth_ppm": float(actual_depth1),
            "impact_b": float(eff_b),
            "attacks": {
                "stellar_rotation": stellar_rotation,
                "stellar_flares": stellar_flares,
                "noise_multiplier": float(noise_multiplier),
                "downlink_gaps": downlink_gaps,
                "shallow_earth": shallow_earth,
                "eb_impostor": eb_impostor,
                "multi_planet": multi_planet,
            },
            "targets": injected_targets,
        },
        "metrics": {
            "detection_rate": round(float(detection_rate), 3),
            "false_positive_rate": round(float(false_positive_rate), 3),
            "depth_preservation_pct": round(float(depth_preservation_pct), 1),
            "period_error_days": round(float(period_error_days), 6) if period_error_days is not None else None,
            "period_error_ppm": round(float(period_error_ppm), 1) if period_error_ppm is not None else None,
            "n_recovered_signals": int(len(scored)),
        },
        "plain_english_summary": explanation,
        "matched": matched_out,
        "raw_series": {
            "time": [float(x) for x in clean_res.raw_time[p_idx]] if len(p_idx) else [],
            "flux": [float(x) for x in clean_res.raw_flux[p_idx]] if len(p_idx) else [],
            "trend": [float(x) for x in clean_res.trend[p_idx]] if len(p_idx) else [],
        },
        "clean_series": {
            "time": [float(x) for x in clean_res.time[c_idx]] if len(c_idx) else [],
            "flux": [float(x) for x in clean_res.flux[c_idx]] if len(c_idx) else [],
        },
    }
