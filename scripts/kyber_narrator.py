"""CLI helper to produce plain-English astrophysics vetting explanations for KYBER candidates.

Supports:
1. Local AutoScientist checkpoint inference (from extracted `data/kyber-autoscientist-checkpoint.tgz`
   when `transformers` + `torch` are available).
2. Adaption Labs Responses API fallback (`client.responses.create`).
3. Deterministic physics gate narrative fallback when running fully offline without LLM weights.
"""

from __future__ import annotations

import argparse
import csv
import json
import statistics
import tarfile
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = PROJECT_ROOT / "data"
DEMO_RESULTS_PATH = DATA_DIR / "cache" / "demo_results.json"
TRIAGE_CACHE_PATH = DATA_DIR / "cache" / "triage_cache.json"
KOI_CSV_PATH = DATA_DIR / "koi_cumulative.csv"
TOI_CSV_PATH = DATA_DIR / "toi_cumulative.csv"
CHECKPOINT_ARCHIVE_PATH = DATA_DIR / "kyber-autoscientist-checkpoint.tgz"
CHECKPOINT_EXTRACT_DIR = DATA_DIR / "checkpoint_extracted"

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
            kepid = int(star_key.split("_", 1)[1])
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
            tid = int(star_key.split("_", 1)[1])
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


def _format_candidate_prompt(star_key: str, cand: dict[str, Any]) -> str:
    mission = "TESS" if (star_key.startswith("TIC_") or star_key.startswith("TOI")) else "Kepler"
    star_name = NEUTRAL_NAMES.get(star_key, star_key.replace("_", " "))
    stellar_desc = _lookup_stellar_density(star_key)
    gates = {g["gate_id"]: g for g in cand.get("vetting", {}).get("gates", [])}

    oe_sig = float(gates.get("odd_even", {}).get("metric_value", cand.get("odd_even_mismatch", 0.0)))
    sec_sig = float(gates.get("secondary_eclipse", {}).get("metric_value", 0.0))
    dur_ratio = float(gates.get("duration_anomaly", {}).get("metric_value", 1.0))
    flat_frac = float(gates.get("v_shape", {}).get("metric_value", 0.5))
    alias_ratio = float(gates.get("period_alias", {}).get("metric_value", 0.0))

    return (
        f"Exoplanet Transit Vetting Assessment\n"
        f"Star: {star_name} | Mission: {mission} | Candidate Index: {int(cand['candidate_index'])}\n"
        f"Host Parameters: {stellar_desc}\n"
        f"Measured Transit Observables:\n"
        f"- Orbital Period: {float(cand['period']):.5f} days\n"
        f"- Transit Depth: {float(cand['depth_ppm']):.1f} +/- {float(cand.get('depth_ppm_err', 0.0)):.1f} ppm\n"
        f"- Transit Duration: {float(cand['duration_hours']):.2f} +/- {float(cand.get('duration_hours_err', 0.0)):.2f} hours\n"
        f"- Detection SNR: {float(cand['snr']):.2f} (Red-Noise Corrected SNR: {float(cand.get('snr_red_corrected', cand['snr'])):.2f}, "
        f"SDE: {float(cand.get('sde', 0.0)):.2f}, Pont beta: {float(cand.get('beta_red_noise', 1.0)):.2f})\n"
        f"- Fitted Impact Parameter b: {float(cand.get('impact_parameter', 0.0)):.2f}\n"
        f"Measured Physics Vetting Metrics:\n"
        f"- Odd/Even Depth Mismatch: {oe_sig:.2f} sigma (odd={float(cand.get('depth_odd_ppm', 0.0)):.0f} ppm, even={float(cand.get('depth_even_ppm', 0.0)):.0f} ppm)\n"
        f"- Secondary Eclipse Significance: {sec_sig:.2f} sigma\n"
        f"- Duration Ratio vs. Kepler's 3rd Law: {dur_ratio:.3f}\n"
        f"- V-vs-U Shape Flat-Bottom Fraction: {flat_frac:.3f}\n"
        f"- Period-Alias Score (P/2, 2P, 3P): {alias_ratio:.3f}\n"
        f"Task: Provide a concise, plain-English astrophysics vetting explanation grounded strictly in these measured checks."
    )


def _ensure_checkpoint_extracted() -> Path | None:
    if CHECKPOINT_EXTRACT_DIR.exists() and any(CHECKPOINT_EXTRACT_DIR.rglob("*.safetensors")):
        return CHECKPOINT_EXTRACT_DIR
    if not CHECKPOINT_ARCHIVE_PATH.exists():
        return None
    CHECKPOINT_EXTRACT_DIR.mkdir(parents=True, exist_ok=True)
    with tarfile.open(CHECKPOINT_ARCHIVE_PATH, "r:gz") as tf:
        tf.extractall(CHECKPOINT_EXTRACT_DIR)
    return CHECKPOINT_EXTRACT_DIR


def _infer_local_checkpoint(prompt: str) -> str | None:
    ckpt_root = _ensure_checkpoint_extracted()
    if ckpt_root is None:
        return None

    safetensors = list(ckpt_root.rglob("*.safetensors"))
    if not safetensors:
        return None
    model_dir = safetensors[0].parent

    try:
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer
    except ImportError:
        return None

    adapter_cfg = model_dir / "adapter_config.json"
    if adapter_cfg.exists():
        try:
            from peft import PeftModel

            cfg = json.loads(adapter_cfg.read_text(encoding="utf-8"))
            base_id = cfg.get("base_model_name_or_path")
            if not base_id:
                return None
            tokenizer = AutoTokenizer.from_pretrained(str(model_dir))
            base_model = AutoModelForCausalLM.from_pretrained(
                base_id,
                torch_dtype=torch.float16 if torch.cuda.is_available() else torch.float32,
                device_map="auto" if torch.cuda.is_available() else None,
            )
            model = PeftModel.from_pretrained(base_model, str(model_dir))
        except Exception:
            return None
    else:
        tokenizer = AutoTokenizer.from_pretrained(str(model_dir))
        model = AutoModelForCausalLM.from_pretrained(
            str(model_dir),
            torch_dtype=torch.float16 if torch.cuda.is_available() else torch.float32,
            device_map="auto" if torch.cuda.is_available() else None,
        )

    messages = [
        {"role": "system", "content": NARRATOR_SYSTEM_PROMPT},
        {"role": "user", "content": prompt},
    ]
    if hasattr(tokenizer, "apply_chat_template"):
        text = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
    else:
        text = f"{NARRATOR_SYSTEM_PROMPT}\n\n{prompt}\n\nExplanation:"

    inputs = tokenizer(text, return_tensors="pt").to(model.device)
    with torch.no_grad():
        outputs = model.generate(**inputs, max_new_tokens=280, do_sample=False)
    gen_tokens = outputs[0][inputs["input_ids"].shape[1] :]
    return tokenizer.decode(gen_tokens, skip_special_tokens=True).strip()


def _infer_adaption_api(prompt: str, model_id: str) -> str | None:
    load_dotenv(PROJECT_ROOT / ".env")
    try:
        from adaption import Adaption

        client = Adaption()
        resp = client.responses.create(
            model=model_id,
            instructions=NARRATOR_SYSTEM_PROMPT,
            input=prompt,
            max_output_tokens=512,
            temperature=0.2,
        )
        return (resp.output_text or "").strip() or None
    except Exception:
        return None


def _offline_physics_narrative(star_key: str, cand: dict[str, Any]) -> str:
    ml = cand.get("ml", {})
    vet = cand.get("vetting", {})
    verdict = ml.get("final_verdict", "NEEDS REVIEW")
    score = float(ml.get("calibrated_score", 0.0))
    reasons = vet.get("summary_reasons", [])
    return (
        f"[Offline Physics Summary] {star_key} Candidate #{int(cand['candidate_index'])} -> "
        f"{verdict} (calibrated score {score:.1f}/100; P={float(cand['period']):.4f} d, "
        f"depth={float(cand['depth_ppm']):.1f} ppm, SNR_red={float(cand.get('snr_red_corrected', cand['snr'])):.1f}, "
        f"beta={float(cand.get('beta_red_noise', 1.0)):.2f}). "
        + " ".join(str(r) for r in reasons)
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate plain-English KYBER vetting narratives.")
    parser.add_argument("--star", default="Kepler-10", help="Star key from demo_results.json or triage_cache.json.")
    parser.add_argument("--candidate", type=int, default=1, help="1-based candidate index.")
    parser.add_argument("--api-model", default="gemma-4-26b-a4b-it", help="Adaption Responses API fallback model.")
    parser.add_argument("--no-api", action="store_true", help="Disable Adaption Responses API fallback.")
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

    cand = matched[0]
    prompt = _format_candidate_prompt(args.star, cand)
    print("=== Input Physics Assessment ===")
    print(prompt)

    print("\n=== KYBER Narrator Explanation ===")
    local_out = _infer_local_checkpoint(prompt)
    if local_out:
        print("[Backend: Local AutoScientist Checkpoint]")
        print(local_out)
        return

    if not args.no_api:
        api_out = _infer_adaption_api(prompt, model_id=args.api_model)
        if api_out:
            print(f"[Backend: Adaption Responses API ({args.api_model})]")
            print(api_out)
            return

    print(_offline_physics_narrative(args.star, cand))


if __name__ == "__main__":
    main()
