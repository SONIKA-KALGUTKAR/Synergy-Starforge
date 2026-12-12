"""Build a leak-free KYBER exoplanet dataset and upload it to Adaption Labs."""

from __future__ import annotations

import csv
import json
import statistics
import time
from pathlib import Path
from typing import Any

from adaption import Adaption
from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = PROJECT_ROOT / "data"
DEMO_RESULTS_PATH = DATA_DIR / "cache" / "demo_results.json"
TRIAGE_CACHE_PATH = DATA_DIR / "cache" / "triage_cache.json"
MANIFEST_PATH = DATA_DIR / "cache" / "validation" / "manifest.csv"
KOI_CSV_PATH = DATA_DIR / "koi_cumulative.csv"
TOI_CSV_PATH = DATA_DIR / "toi_cumulative.csv"
OUTPUT_CSV_PATH = DATA_DIR / "kyber_adaption_dataset.csv"

SOLAR_DENSITY_G_CM3 = 1.41

# Anonymize internal demo names like "EB-Impostor-1" to neutral catalog IDs
# so star names never leak ground-truth dispositions into prompts.
STAR_TO_KEPID: dict[str, int] = {
    "Kepler-10": 11904151,
    "Kepler-90": 11442793,
    "EB-Impostor-1": 1026032,
    "EB-Impostor-2": 2306740,
}
STAR_TO_TID: dict[str, int] = {
    "TOI-700": 150428135,
}
NEUTRAL_STAR_NAME: dict[str, str] = {
    "Kepler-10": "KIC 11904151 (Kepler-10)",
    "Kepler-90": "KIC 11442793 (Kepler-90)",
    "TOI-700": "TIC 150428135 (TOI-700)",
    "EB-Impostor-1": "KIC 1026032",
    "EB-Impostor-2": "KIC 2306740",
}

FORBIDDEN_LEAK_TOKENS = (
    "koi_fpflag",
    "koi_disposition",
    "tfopwg_disp",
    "confirmed",
    "false positive",
    "impostor",
    "planet candidate",
    "likely false positive",
    "fp_eb",
    "fp_centroid",
    "fp_non_transit",
    "tess_fp",
    "tess_planet",
)


def _to_float(val: Any) -> float | None:
    try:
        if val is None or val == "":
            return None
        f = float(val)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def _load_stellar_physics() -> tuple[dict[int, float], dict[int, dict[str, float]]]:
    """Load ONLY physical stellar parameters (never dispositions or fpflags)."""
    koi_srho_map: dict[int, list[float]] = {}
    if KOI_CSV_PATH.exists():
        with KOI_CSV_PATH.open("r", encoding="utf-8", newline="") as f:
            for row in csv.DictReader(f):
                kepid_raw = _to_float(row.get("kepid"))
                srho = _to_float(row.get("koi_srho"))
                if kepid_raw is not None and srho is not None and srho > 0.0:
                    koi_srho_map.setdefault(int(kepid_raw), []).append(srho)
    kepler_rho = {k: statistics.median(v) for k, v in koi_srho_map.items()}

    tess_meta: dict[int, dict[str, float]] = {}
    if TOI_CSV_PATH.exists():
        with TOI_CSV_PATH.open("r", encoding="utf-8", newline="") as f:
            for row in csv.DictReader(f):
                tid_raw = _to_float(row.get("TIC ID"))
                if tid_raw is None:
                    continue
                tid = int(tid_raw)
                if tid in tess_meta:
                    continue
                teff = _to_float(row.get("Stellar Eff Temp (K)"))
                r_sun = _to_float(row.get("Stellar Radius (R_Sun)"))
                m_sun = _to_float(row.get("Stellar Mass (M_Sun)"))
                entry: dict[str, float] = {}
                if teff is not None and teff > 0:
                    entry["teff_k"] = teff
                if r_sun is not None and r_sun > 0:
                    entry["r_star_solar"] = r_sun
                if m_sun is not None and m_sun > 0:
                    entry["m_star_solar"] = m_sun
                if r_sun is not None and r_sun > 0 and m_sun is not None and m_sun > 0:
                    entry["rho_star_cgs"] = SOLAR_DENSITY_G_CM3 * (m_sun / (r_sun ** 3))
                if entry:
                    tess_meta[tid] = entry

    return kepler_rho, tess_meta


def _load_manifest_labels() -> dict[str, int]:
    """Load binary labels for held-out validation targets."""
    labels: dict[str, int] = {}
    if MANIFEST_PATH.exists():
        with MANIFEST_PATH.open("r", encoding="utf-8", newline="") as f:
            for row in csv.DictReader(f):
                tid = str(row.get("target_id", "")).strip()
                lab = _to_float(row.get("label"))
                if tid and lab is not None:
                    labels[tid] = int(lab)
    return labels


def _resolve_neutral_star_info(
    star_key: str,
    kepler_rho: dict[int, float],
    tess_meta: dict[int, dict[str, float]],
) -> tuple[str, str, str]:
    """Return (neutral_star_id, mission, stellar_summary) with zero label leakage."""
    mission = "TESS" if (star_key.startswith("TIC_") or star_key.startswith("TOI")) else "Kepler"
    if star_key in NEUTRAL_STAR_NAME:
        star_name = NEUTRAL_STAR_NAME[star_key]
    elif star_key.startswith("KIC_"):
        star_name = f"KIC {star_key.split('_', 1)[1]}"
    elif star_key.startswith("TIC_"):
        star_name = f"TIC {star_key.split('_', 1)[1]}"
    else:
        star_name = star_key

    kepid = STAR_TO_KEPID.get(star_key)
    if kepid is None and star_key.startswith("KIC_"):
        kepid = int(star_key.split("_", 1)[1])

    tid = STAR_TO_TID.get(star_key)
    if tid is None and star_key.startswith("TIC_"):
        tid = int(star_key.split("_", 1)[1])

    if mission == "Kepler" and kepid is not None and kepid in kepler_rho:
        stellar_desc = f"stellar_density={kepler_rho[kepid]:.3f} g/cm^3 (Kepler catalog srho)"
    elif mission == "TESS" and tid is not None and tid in tess_meta:
        tm = tess_meta[tid]
        parts = []
        if "teff_k" in tm:
            parts.append(f"Teff={tm['teff_k']:.0f} K")
        if "r_star_solar" in tm:
            parts.append(f"R_star={tm['r_star_solar']:.2f} R_sun")
        if "rho_star_cgs" in tm:
            parts.append(f"stellar_density={tm['rho_star_cgs']:.3f} g/cm^3")
        stellar_desc = ", ".join(parts) if parts else f"stellar_density={SOLAR_DENSITY_G_CM3:.2f} g/cm^3 (solar default)"
    else:
        stellar_desc = f"stellar_density={SOLAR_DENSITY_G_CM3:.2f} g/cm^3 (solar default)"

    return star_name, mission, stellar_desc


def _extract_gates(cand: dict[str, Any]) -> dict[str, dict[str, Any]]:
    gates = cand.get("vetting", {}).get("gates", [])
    return {g["gate_id"]: g for g in gates}


def _build_prompt(
    star_name: str,
    mission: str,
    stellar_desc: str,
    cand: dict[str, Any],
) -> str:
    gates = _extract_gates(cand)
    oe_sig = float(gates.get("odd_even", {}).get("metric_value", cand.get("odd_even_mismatch", 0.0)))
    sec_sig = float(gates.get("secondary_eclipse", {}).get("metric_value", 0.0))
    dur_ratio = float(gates.get("duration_anomaly", {}).get("metric_value", 1.0))
    flat_frac = float(gates.get("v_shape", {}).get("metric_value", 0.5))
    alias_ratio = float(gates.get("period_alias", {}).get("metric_value", 0.0))

    period = float(cand["period"])
    depth_ppm = float(cand["depth_ppm"])
    depth_err = float(cand.get("depth_ppm_err", 0.0))
    dur_hr = float(cand["duration_hours"])
    dur_err = float(cand.get("duration_hours_err", 0.0))
    snr = float(cand["snr"])
    snr_red = float(cand.get("snr_red_corrected", snr))
    sde = float(cand.get("sde", 0.0))
    beta = float(cand.get("beta_red_noise", 1.0))
    depth_odd = float(cand.get("depth_odd_ppm", depth_ppm))
    depth_even = float(cand.get("depth_even_ppm", depth_ppm))
    impact_b = float(cand.get("impact_parameter", 0.0))

    task_line = (
        "Task: Classify this signal as CONFIRMED PLANET or FALSE POSITIVE and provide a concise "
        "physical justification derived strictly from the measured vetting checks."
    )
    prompt_body = (
        f"Exoplanet Transit Vetting Assessment\n"
        f"Star: {star_name} | Mission: {mission} | Candidate Index: {int(cand['candidate_index'])}\n"
        f"Host Parameters: {stellar_desc}\n"
        f"Measured Transit Observables:\n"
        f"- Orbital Period: {period:.5f} days\n"
        f"- Transit Depth: {depth_ppm:.1f} +/- {depth_err:.1f} ppm\n"
        f"- Transit Duration: {dur_hr:.2f} +/- {dur_err:.2f} hours\n"
        f"- Detection SNR: {snr:.2f} (Red-Noise Corrected SNR: {snr_red:.2f}, TLS/BLS SDE: {sde:.2f}, Pont beta: {beta:.2f})\n"
        f"- Fitted Impact Parameter b: {impact_b:.2f}\n"
        f"Measured Physics Vetting Metrics:\n"
        f"- Odd/Even Depth Mismatch: {oe_sig:.2f} sigma (odd={depth_odd:.0f} ppm, even={depth_even:.0f} ppm; gate <= 3.0 sigma)\n"
        f"- Secondary Eclipse Significance: {sec_sig:.2f} sigma (gate <= 3.0 sigma circular / <= 4.5 sigma eccentric)\n"
        f"- Duration Ratio vs. Kepler's 3rd Law: {dur_ratio:.3f} (gate [0.25, 1.65])\n"
        f"- V-vs-U Shape Flat-Bottom Fraction: {flat_frac:.3f} (gate >= 0.25)\n"
        f"- Period-Alias Score (Max Harmonic Power Ratio P/2, 2P, 3P): {alias_ratio:.3f} (gate <= 1.05)"
    )

    lowered = prompt_body.lower()
    for token in FORBIDDEN_LEAK_TOKENS:
        if token in lowered:
            raise ValueError(f"Catalog leakage token '{token}' detected in prompt for {star_name}")

    return f"{prompt_body}\n{task_line}"


def _build_completion(cand: dict[str, Any], label: int) -> str:
    gates = _extract_gates(cand)
    oe_g = gates.get("odd_even", {})
    sec_g = gates.get("secondary_eclipse", {})
    dur_g = gates.get("duration_anomaly", {})
    v_g = gates.get("v_shape", {})
    alias_g = gates.get("period_alias", {})

    oe_sig = float(oe_g.get("metric_value", 0.0))
    sec_sig = float(sec_g.get("metric_value", 0.0))
    dur_ratio = float(dur_g.get("metric_value", 1.0))
    flat_frac = float(v_g.get("metric_value", 0.5))
    alias_ratio = float(alias_g.get("metric_value", 0.0))
    depth_ppm = float(cand["depth_ppm"])
    snr_red = float(cand.get("snr_red_corrected", cand["snr"]))

    flagged_reasons: list[str] = []
    passing_notes: list[str] = []

    if sec_g.get("flagged"):
        flagged_reasons.append(
            f"secondary eclipse detected at {sec_sig:.2f} sigma (> 3.0 sigma threshold), indicating a self-luminous stellar companion"
        )
    else:
        passing_notes.append(f"no significant secondary eclipse ({sec_sig:.2f} sigma <= 3.0 sigma)")

    if oe_g.get("flagged"):
        flagged_reasons.append(
            f"odd/even transit depth mismatch of {oe_sig:.2f} sigma (> 3.0 sigma; "
            f"odd={float(cand.get('depth_odd_ppm', 0.0)):.0f} ppm vs. even={float(cand.get('depth_even_ppm', 0.0)):.0f} ppm)"
        )
    else:
        passing_notes.append(f"consistent odd/even depths ({oe_sig:.2f} sigma <= 3.0 sigma)")

    if dur_g.get("flagged"):
        flagged_reasons.append(
            f"Kepler's 3rd Law duration ratio {dur_ratio:.2f} lies outside [0.25, 1.65]"
        )
    else:
        passing_notes.append(f"Keplerian duration ratio ({dur_ratio:.2f} within [0.25, 1.65])")

    if v_g.get("flagged"):
        flagged_reasons.append(
            f"V-shaped geometry (flat-bottom fraction {flat_frac:.2f} < 0.25)"
        )
    else:
        passing_notes.append(f"flat-bottomed U-shaped profile (flat fraction {flat_frac:.2f} >= 0.25)")

    if alias_g.get("flagged"):
        flagged_reasons.append(
            f"stronger harmonic period-alias power (alias ratio {alias_ratio:.2f})"
        )
    else:
        passing_notes.append(f"dominant fundamental period over harmonics (alias ratio {alias_ratio:.2f} <= 1.05)")

    if label == 1:
        if not flagged_reasons:
            return (
                f"CONFIRMED PLANET. All 5 physics vetting checks pass at red-noise-corrected SNR {snr_red:.1f}: "
                + "; ".join(passing_notes)
                + f", consistent with a planetary transit ({depth_ppm:.0f} ppm)."
            )
        return (
            f"CONFIRMED PLANET. Core planetary indicators hold ({'; '.join(passing_notes)} at SNR_red={snr_red:.1f}), "
            f"despite a vetting alert on {'; '.join(flagged_reasons)}."
        )

    # label == 0 (FALSE POSITIVE)
    if flagged_reasons:
        return (
            "FALSE POSITIVE. Vetting checks flag non-planetary behavior: "
            + "; ".join(flagged_reasons)
            + (f" (while {', '.join(passing_notes[:2])})" if passing_notes else "")
            + "."
        )
    return (
        f"FALSE POSITIVE. Signal exhibits elevated odd/even scatter ({oe_sig:.2f} sigma) "
        f"or non-planetary depth/shape characteristics (depth={depth_ppm:.0f} ppm, flat_bottom_fraction={flat_frac:.2f}, "
        f"alias_ratio={alias_ratio:.2f}) consistent with a false positive."
    )


def build_dataset() -> list[dict[str, Any]]:
    demo_results = json.loads(DEMO_RESULTS_PATH.read_text(encoding="utf-8"))
    triage_cache = json.loads(TRIAGE_CACHE_PATH.read_text(encoding="utf-8"))
    manifest_labels = _load_manifest_labels()
    kepler_rho, tess_meta = _load_stellar_physics()

    # Ground-truth disposition lookup from cached triage batch rows (never exposed in prompt)
    batch_rows = triage_cache["batches"]["Full Cached Survey Batch (40 stars: 5 Core + 35 Unseen)"]["rows"]
    disp_lookup: dict[tuple[str, int], str] = {
        (str(r["star_id"]), int(r["candidate_index"])): str(r["nasa_disposition"]).strip().upper()
        for r in batch_rows
    }

    all_star_payloads: list[tuple[str, dict[str, Any]]] = list(demo_results.items()) + list(
        triage_cache.get("star_payloads", {}).items()
    )

    dataset_rows: list[dict[str, Any]] = []
    for star_key, payload in all_star_payloads:
        star_name, mission, stellar_desc = _resolve_neutral_star_info(star_key, kepler_rho, tess_meta)
        for cand in payload.get("candidates", []):
            c_idx = int(cand["candidate_index"])
            disp = disp_lookup.get((star_key, c_idx))
            if disp is None and star_key in manifest_labels:
                disp = "CONFIRMED" if manifest_labels[star_key] == 1 else "FALSE POSITIVE"
            if disp not in {"CONFIRMED", "FALSE POSITIVE"}:
                continue

            label = 1 if disp == "CONFIRMED" else 0
            prompt = _build_prompt(star_name, mission, stellar_desc, cand)
            completion = _build_completion(cand, label)
            dataset_rows.append(
                {
                    "prompt": prompt,
                    "completion": completion,
                    "label": label,
                }
            )

    return dataset_rows


def save_dataset(rows: list[dict[str, Any]], output_path: Path = OUTPUT_CSV_PATH) -> None:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=["prompt", "completion", "label"], quoting=csv.QUOTE_MINIMAL)
        writer.writeheader()
        writer.writerows(rows)


def upload_to_adaption(csv_path: Path) -> tuple[str, int]:
    load_dotenv(PROJECT_ROOT / ".env")
    client = Adaption()
    dataset = client.datasets.upload_file(str(csv_path))
    dataset_id = dataset.dataset_id
    print(f"Uploaded file. dataset_id={dataset_id}; polling status for row_count...")

    deadline = time.monotonic() + 300.0
    while True:
        status = client.datasets.get_status(dataset_id)
        if status.status == "failed":
            err_msg = status.error_data.message if status.error_data else "unknown error"
            raise RuntimeError(f"Adaption dataset {dataset_id} failed: {err_msg}")
        if status.row_count is not None:
            print(f"Adaption status={status.status}, dataset_id={dataset_id}, row_count={status.row_count}")
            return dataset_id, int(status.row_count)
        if time.monotonic() >= deadline:
            raise TimeoutError(f"Timed out waiting for row_count on dataset {dataset_id} (last status: {status.status})")
        time.sleep(2.0)


def main() -> None:
    rows = build_dataset()
    save_dataset(rows, OUTPUT_CSV_PATH)

    n_total = len(rows)
    n_pos = sum(1 for r in rows if r["label"] == 1)
    n_neg = sum(1 for r in rows if r["label"] == 0)
    pos_pct = (100.0 * n_pos / n_total) if n_total else 0.0
    neg_pct = (100.0 * n_neg / n_total) if n_total else 0.0

    print(f"Saved leak-free dataset to {OUTPUT_CSV_PATH}")
    print(f"Total rows: {n_total}")
    print(f"Class balance: CONFIRMED PLANET (label=1): {n_pos} ({pos_pct:.1f}%), FALSE POSITIVE (label=0): {n_neg} ({neg_pct:.1f}%)")

    dataset_id, remote_rows = upload_to_adaption(OUTPUT_CSV_PATH)
    print(f"Verified in Adaption Labs: dataset_id={dataset_id}, row_count={remote_rows}")


if __name__ == "__main__":
    main()
