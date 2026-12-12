"""KYBER Astrophysics Vetting Narrator (Cloud LoRA Endpoint + Offline Physics Fallback).

Supports two inference paths without ever attempting to load 120B base weights locally:
1. Cloud LoRA Endpoint (`remote_lora`): OpenAI-compatible `/chat/completions` endpoint
   configured via `KYBER_NARRATOR_BASE_URL`, `KYBER_NARRATOR_API_KEY`, and `KYBER_NARRATOR_MODEL`.
2. Offline Physics Fallback (`offline_physics`): Deterministic narrative grounded strictly in
   KYBER's 5 physics vetting gates and Pont beta red-noise metrics (zero NASA catalog flags).
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import statistics
from pathlib import Path
from typing import Any

import requests
from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = PROJECT_ROOT / "data"
DEMO_RESULTS_PATH = DATA_DIR / "cache" / "demo_results.json"
TRIAGE_CACHE_PATH = DATA_DIR / "cache" / "triage_cache.json"
KOI_CSV_PATH = DATA_DIR / "koi_cumulative.csv"
TOI_CSV_PATH = DATA_DIR / "toi_cumulative.csv"

DEFAULT_CHECKPOINT_MODEL_ID = "kyber-gpt-oss-120b-lora"

STAR_TO_KEPID = {
    "Kepler-10": 11904151,
    "Kepler-90": 11442793,
    "EB-Impostor-1": 1026032,
    "EB-Impostor-2": 2306740,
}
STAR_TO_TID = {"TOI-700": 150428135}
NEUTRAL_NAMES = {
    "Kepler-10": "KIC 11904151 (Kepler-10)",
    "Kepler-90": "KIC 11442793 (Kepler-90)",
    "TOI-700": "TIC 150428135 (TOI-700)",
    "EB-Impostor-1": "KIC 1026032",
    "EB-Impostor-2": "KIC 2306740",
}

NARRATOR_SYSTEM_PROMPT = (
    "You are KYBER's astrophysics vetting narrator. Explain the transit candidate concisely in plain English "
    "strictly from its measured light-curve observables and 5 physics vetting gates (odd/even depth mismatch, "
    "secondary eclipse, Kepler's 3rd Law duration ratio, V-vs-U trapezoid shape, period alias, and Pont beta red noise). "
    "Never mention NASA catalog flags."
)


def _to_float(val: Any) -> float | None:
    try:
        if val is None or val == "":
            return None
        f = float(val)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def _load_all_cached_stars() -> dict[str, dict[str, Any]]:
    stars: dict[str, dict[str, Any]] = {}
    if DEMO_RESULTS_PATH.exists():
        stars.update(json.loads(DEMO_RESULTS_PATH.read_text(encoding="utf-8")))
    if TRIAGE_CACHE_PATH.exists():
        tc = json.loads(TRIAGE_CACHE_PATH.read_text(encoding="utf-8"))
        stars.update(tc.get("star_payloads", {}))
    return stars


def _lookup_stellar_density(star_key: str) -> str:
    mission = "TESS" if (star_key.startswith("TIC_") or star_key.startswith("TOI")) else "Kepler"
    if mission == "Kepler" and KOI_CSV_PATH.exists():
        kepid = STAR_TO_KEPID.get(star_key)
        if kepid is None and star_key.startswith("KIC_"):
            try:
                kepid = int(star_key.split("_", 1)[1])
            except ValueError:
                kepid = None
        if kepid is not None:
            vals: list[float] = []
            with KOI_CSV_PATH.open("r", encoding="utf-8", newline="") as f:
                for row in csv.DictReader(f):
                    kp = _to_float(row.get("kepid"))
                    sr = _to_float(row.get("koi_srho"))
                    if kp is not None and int(kp) == kepid and sr is not None and sr > 0:
                        vals.append(sr)
            if vals:
                return f"stellar_density={statistics.median(vals):.3f} g/cm^3"

    if mission == "TESS" and TOI_CSV_PATH.exists():
        tid = STAR_TO_TID.get(star_key)
        if tid is None and star_key.startswith("TIC_"):
            try:
                tid = int(star_key.split("_", 1)[1])
            except ValueError:
                tid = None
        if tid is not None:
            with TOI_CSV_PATH.open("r", encoding="utf-8", newline="") as f:
                for row in csv.DictReader(f):
                    rtid = _to_float(row.get("TIC ID"))
                    if rtid is not None and int(rtid) == tid:
                        teff = _to_float(row.get("Stellar Eff Temp (K)"))
                        rsun = _to_float(row.get("Stellar Radius (R_Sun)"))
                        msun = _to_float(row.get("Stellar Mass (M_Sun)"))
                        parts = []
                        if teff:
                            parts.append(f"Teff={teff:.0f} K")
                        if rsun:
                            parts.append(f"R_star={rsun:.2f} R_sun")
                        if rsun and msun:
                            parts.append(f"stellar_density={1.41 * msun / (rsun ** 3):.3f} g/cm^3")
                        if parts:
                            return ", ".join(parts)
                        break

    return "stellar_density=1.41 g/cm^3 (solar default)"


def extract_metrics_from_candidate(star_key: str, cand: dict[str, Any]) -> dict[str, Any]:
    """Normalize a KYBER candidate payload into metrics consumed by narrator prompts."""
    mission = "TESS" if (star_key.startswith("TIC_") or star_key.startswith("TOI")) else "Kepler"
    star_name = NEUTRAL_NAMES.get(star_key, star_key.replace("_", " "))
    gates = {g.get("gate_id"): g for g in cand.get("vetting", {}).get("gates", [])}
    ml = cand.get("ml", {})
    snr = float(cand.get("snr", 0.0))

    return {
        "star_key": star_key,
        "star_name": star_name,
        "mission": mission,
        "candidate_index": int(cand.get("candidate_index", 1)),
        "stellar_desc": _lookup_stellar_density(star_key),
        "period": float(cand.get("period", 0.0)),
        "depth_ppm": float(cand.get("depth_ppm", 0.0)),
        "depth_ppm_err": float(cand.get("depth_ppm_err", 0.0)),
        "duration_hours": float(cand.get("duration_hours", 0.0)),
        "duration_hours_err": float(cand.get("duration_hours_err", 0.0)),
        "duration_ratio": float(gates.get("duration_anomaly", {}).get("metric_value", 1.0)),
        "snr": snr,
        "snr_red_corrected": float(cand.get("snr_red_corrected", snr)),
        "sde": float(cand.get("sde", 0.0)),
        "pont_beta": float(cand.get("beta_red_noise", 1.0)),
        "impact_parameter": float(cand.get("impact_parameter", 0.0)),
        "odd_even_sigma": float(gates.get("odd_even", {}).get("metric_value", cand.get("odd_even_mismatch", 0.0))),
        "depth_odd_ppm": float(cand.get("depth_odd_ppm", cand.get("depth_ppm", 0.0))),
        "depth_even_ppm": float(cand.get("depth_even_ppm", cand.get("depth_ppm", 0.0))),
        "secondary_sigma": float(gates.get("secondary_eclipse", {}).get("metric_value", 0.0)),
        "v_shape_flat_fraction": float(gates.get("v_shape", {}).get("metric_value", 0.5)),
        "period_alias_score": float(gates.get("period_alias", {}).get("metric_value", 0.0)),
        "disposition": "INSUFFICIENT EVIDENCE" if cand.get("insufficient_evidence") else str(ml.get("final_verdict", "NEEDS REVIEW")),
        "calibrated_score": _to_float(ml.get("calibrated_score")),
        "gates": list(gates.values()),
    }


def format_metrics_prompt(metrics: dict[str, Any]) -> str:
    """Build the exact AutoScientist vetting prompt from candidate physics observables."""
    star_name = str(metrics.get("star_name") or metrics.get("star_key") or "Target Star")
    mission = str(metrics.get("mission") or "Kepler")
    cand_idx = int(metrics.get("candidate_index") or 1)
    stellar_desc = str(metrics.get("stellar_desc") or "stellar_density=1.41 g/cm^3 (solar default)")

    period = float(metrics.get("period") or 0.0)
    depth_ppm = float(metrics.get("depth_ppm") or 0.0)
    depth_err = float(metrics.get("depth_ppm_err") or 0.0)
    dur_h = float(metrics.get("duration_hours") or 0.0)
    dur_err = float(metrics.get("duration_hours_err") or 0.0)
    snr = float(metrics.get("snr") or 0.0)
    snr_red = float(metrics.get("snr_red_corrected") if metrics.get("snr_red_corrected") is not None else snr)
    sde = float(metrics.get("sde") or 0.0)
    beta = float(metrics.get("pont_beta") or 1.0)
    impact_b = float(metrics.get("impact_parameter") or 0.0)
    oe_sig = float(metrics.get("odd_even_sigma") or 0.0)
    odd_ppm = float(metrics.get("depth_odd_ppm") or depth_ppm)
    even_ppm = float(metrics.get("depth_even_ppm") or depth_ppm)
    sec_sig = float(metrics.get("secondary_sigma") or 0.0)
    dur_ratio = float(metrics.get("duration_ratio") if metrics.get("duration_ratio") is not None else 1.0)
    flat_frac = float(metrics.get("v_shape_flat_fraction") if metrics.get("v_shape_flat_fraction") is not None else 0.5)
    alias_score = float(metrics.get("period_alias_score") or 0.0)
    disp = metrics.get("disposition")

    disp_line = f"- Current KYBER Assessment: {disp}\n" if disp else ""
    return (
        f"Exoplanet Transit Vetting Assessment\n"
        f"Star: {star_name} | Mission: {mission} | Candidate Index: {cand_idx}\n"
        f"Host Parameters: {stellar_desc}\n"
        f"Measured Transit Observables:\n"
        f"- Orbital Period: {period:.5f} days\n"
        f"- Transit Depth: {depth_ppm:.1f} +/- {depth_err:.1f} ppm\n"
        f"- Transit Duration: {dur_h:.2f} +/- {dur_err:.2f} hours\n"
        f"- Detection SNR: {snr:.2f} (Red-Noise Corrected SNR: {snr_red:.2f}, SDE: {sde:.2f}, Pont beta: {beta:.2f})\n"
        f"- Fitted Impact Parameter b: {impact_b:.2f}\n"
        f"Measured Physics Vetting Metrics:\n"
        f"- Odd/Even Depth Mismatch: {oe_sig:.2f} sigma (odd={odd_ppm:.0f} ppm, even={even_ppm:.0f} ppm)\n"
        f"- Secondary Eclipse Significance: {sec_sig:.2f} sigma\n"
        f"- Duration Ratio vs. Kepler's 3rd Law: {dur_ratio:.3f}\n"
        f"- V-vs-U Shape Flat-Bottom Fraction: {flat_frac:.3f}\n"
        f"- Period-Alias Score (P/2, 2P, 3P): {alias_score:.3f}\n"
        f"{disp_line}"
        f"Task: Provide a concise, plain-English astrophysics vetting explanation grounded strictly in these measured checks."
    )


def _format_candidate_prompt(star_key: str, cand: dict[str, Any]) -> str:
    return format_metrics_prompt(extract_metrics_from_candidate(star_key, cand))


def _infer_remote_lora(
    prompt: str,
    base_url: str | None = None,
    api_key: str | None = None,
    model_id: str | None = None,
    timeout_s: float = 25.0,
) -> tuple[str | None, str | None]:
    """Call OpenAI-compatible cloud multi-LoRA `/chat/completions` endpoint when configured."""
    load_dotenv(PROJECT_ROOT / ".env")
    eff_url = (base_url if base_url is not None else os.environ.get("KYBER_NARRATOR_BASE_URL", "")).strip()
    eff_key = (api_key if api_key is not None else os.environ.get("KYBER_NARRATOR_API_KEY", "")).strip()
    eff_model = (model_id if model_id is not None else os.environ.get("KYBER_NARRATOR_MODEL", "")).strip()

    if not eff_url or not eff_model:
        return None, None

    endpoint = f"{eff_url.rstrip('/')}/chat/completions"
    headers = {"Content-Type": "application/json"}
    if eff_key:
        headers["Authorization"] = f"Bearer {eff_key}"

    payload = {
        "model": eff_model,
        "messages": [
            {"role": "system", "content": NARRATOR_SYSTEM_PROMPT},
            {"role": "user", "content": prompt},
        ],
        "temperature": 0.2,
        "max_tokens": 384,
    }
    try:
        resp = requests.post(endpoint, headers=headers, json=payload, timeout=timeout_s)
        resp.raise_for_status()
        data = resp.json()
        choices = data.get("choices") or []
        if not choices:
            return None, None
        text = str((choices[0].get("message") or {}).get("content") or "").strip()
        if not text:
            return None, None
        return text, eff_model
    except Exception:
        return None, None


def build_offline_physics_explanation(metrics: dict[str, Any]) -> str:
    """Deterministic astrophysics vetting explanation grounded in KYBER's 5 physics gates."""
    star_name = str(metrics.get("star_name") or metrics.get("star_key") or "Target Star")
    period = float(metrics.get("period") or 0.0)
    depth_ppm = float(metrics.get("depth_ppm") or 0.0)
    dur_ratio = float(metrics.get("duration_ratio") if metrics.get("duration_ratio") is not None else 1.0)
    oe_sig = float(metrics.get("odd_even_sigma") or 0.0)
    sec_sig = float(metrics.get("secondary_sigma") or 0.0)
    beta = float(metrics.get("pont_beta") or 1.0)
    flat_frac = float(metrics.get("v_shape_flat_fraction") if metrics.get("v_shape_flat_fraction") is not None else 0.5)
    alias_score = float(metrics.get("period_alias_score") or 0.0)
    snr_red = float(metrics.get("snr_red_corrected") if metrics.get("snr_red_corrected") is not None else (metrics.get("snr") or 0.0))
    disp = str(metrics.get("disposition") or "NEEDS REVIEW")
    score = _to_float(metrics.get("calibrated_score"))

    flags: list[str] = []
    passes: list[str] = []

    if oe_sig > 3.0:
        flags.append(
            f"Hard Odd/Even Depth Mismatch ({oe_sig:.2f}σ > 3.0σ), indicating alternate eclipses have unequal depths "
            "characteristic of an eclipsing binary at 2× orbital period"
        )
    else:
        passes.append(f"odd and even transits agree within {oe_sig:.2f}σ (≤ 3.0σ)")

    if sec_sig > 3.0:
        flags.append(
            f"Hard Secondary Eclipse detected near phase 0.5 ({sec_sig:.2f}σ > 3.0σ), pointing to a self-luminous stellar companion "
            "rather than a cool planetary atmosphere"
        )
    else:
        passes.append(f"no significant secondary eclipse exists at phase 0.5 ({sec_sig:.2f}σ)")

    if dur_ratio < 0.25 or dur_ratio > 1.65:
        flags.append(
            f"Duration Ratio mismatch ({dur_ratio:.2f}× outside [0.25, 1.65] Kepler's 3rd Law envelope for stellar density)"
        )
    else:
        passes.append(f"transit duration matches Kepler's 3rd Law (ratio {dur_ratio:.2f}×)")

    if flat_frac < 0.25:
        flags.append(
            f"Soft V-shape trapezoid geometry (flat-bottom fraction {flat_frac:.2f} < 0.25), consistent with a grazing trajectory or diluted binary"
        )
    else:
        passes.append(f"U-shaped flat-bottomed ingress/egress (flat fraction {flat_frac:.2f})")

    if alias_score >= 0.92:
        flags.append(f"Period Alias competition at P/2, 2P, or 3P (alias ratio {alias_score:.2f})")
    else:
        passes.append(f"clean fundamental period dominance (alias ratio {alias_score:.2f})")

    header = (
        f"{star_name} shows a periodic {depth_ppm:.1f} ppm dip"
        + (f" at P = {period:.4f} d" if period > 0 else "")
        + f" with red-noise corrected SNR {snr_red:.1f} (Pont β = {beta:.2f}×)"
        + (f", classified {disp}" + (f" ({score:.0f}/100)." if score is not None else ".") )
    )
    if flags:
        flag_clause = "Rejecting / caution evidence: " + "; ".join(flags) + "."
        pass_clause = (" Passing checks: " + ", ".join(passes) + ".") if passes else ""
        return f"{header} {flag_clause}{pass_clause}"
    return f"{header} All 5 physics vetting gates pass cleanly: {', '.join(passes)}."


def explain_candidate(
    metrics: dict[str, Any],
    *,
    force_offline: bool = False,
    base_url: str | None = None,
    api_key: str | None = None,
    model_id: str | None = None,
) -> dict[str, Any]:
    """Return `{explanation, mode, model}` via remote LoRA endpoint or offline physics fallback."""
    prompt = format_metrics_prompt(metrics)
    if not force_offline:
        remote_text, used_model = _infer_remote_lora(
            prompt,
            base_url=base_url,
            api_key=api_key,
            model_id=model_id,
        )
        if remote_text and used_model:
            return {
                "explanation": remote_text,
                "mode": "remote_lora",
                "model": used_model,
            }

    return {
        "explanation": build_offline_physics_explanation(metrics),
        "mode": "offline_physics",
        "model": "kyber-physics-gates-v1 (offline fallback)",
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate plain-English KYBER vetting narratives.")
    parser.add_argument("--star", default="Kepler-10", help="Star key from demo_results.json or triage_cache.json.")
    parser.add_argument("--candidate", type=int, default=1, help="1-based candidate index.")
    parser.add_argument("--offline", action="store_true", help="Force offline deterministic physics fallback.")
    parser.add_argument("--json", action="store_true", help="Print JSON output.")
    parser.add_argument("--list", action="store_true", help="List cached stars and candidate counts.")
    args = parser.parse_args()

    stars = _load_all_cached_stars()
    if args.list:
        for sk, payload in stars.items():
            cands = payload.get("candidates", [])
            if cands:
                print(f"{sk}: {len(cands)} candidate(s)")
        return

    if args.star not in stars:
        raise SystemExit(f"Star '{args.star}' not found. Run with --list to see cached stars.")

    cands = stars[args.star].get("candidates", [])
    matched = [c for c in cands if int(c.get("candidate_index", 0)) == args.candidate]
    if not matched:
        raise SystemExit(f"Candidate #{args.candidate} not found on {args.star} (available: {[c['candidate_index'] for c in cands]}).")

    metrics = extract_metrics_from_candidate(args.star, matched[0])
    result = explain_candidate(metrics, force_offline=args.offline)
    if args.json:
        print(json.dumps(result, indent=2))
        return

    print("=== Input Physics Assessment ===")
    print(format_metrics_prompt(metrics))
    print("\n=== KYBER Narrator Explanation ===")
    print(f"[mode={result['mode']} | model={result['model']}]")
    print(result["explanation"])


if __name__ == "__main__":
    main()
