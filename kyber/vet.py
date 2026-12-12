"""Physics-based false-positive vetting gates and red-noise uncertainty inflation."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np
from astropy.timeseries import BoxLeastSquares
from scipy.optimize import least_squares
from scipy.stats import trim_mean

from kyber.detect import TransitCandidate
from kyber.orbital3d import compute_physical_properties  # noqa: F401

SOLAR_DENSITY_G_CM3 = 1.41
GRAVITATIONAL_CONST_CGS = 6.67430e-8


@dataclass
class VettingGateResult:
    """Structured result for a single physics vetting gate."""

    gate_id: str
    name: str
    severity: str  # "HARD" or "SOFT"
    passed: bool
    flagged: bool
    metric_name: str
    metric_value: float
    threshold_desc: str
    reason: str


@dataclass
class VettingReport:
    """Complete physics vetting summary for a transit candidate."""

    disposition: str
    score: float
    beta_red_noise: float
    depth_ppm_err: float
    duration_hours_err: float
    snr_red_corrected: float
    gates: list[VettingGateResult]
    hard_flags: list[str]
    soft_flags: list[str]
    summary_reasons: list[str]


def _robust_scatter(values: np.ndarray) -> float:
    """Estimate 1-sigma scatter via MAD with std fallback."""
    finite = values[np.isfinite(values)]
    if len(finite) == 0:
        return 1e-4
    med = float(np.median(finite))
    sigma = 1.4826 * float(np.median(np.abs(finite - med)))
    if not np.isfinite(sigma) or sigma <= 0.0:
        sigma = float(np.std(finite))
    if not np.isfinite(sigma) or sigma <= 0.0:
        sigma = 1e-4
    return sigma


def compute_red_noise_beta(candidate: TransitCandidate) -> float:
    """Compute Pont et al. (2006) beta red-noise inflation factor on out-of-transit flux."""
    clean = candidate.clean_result
    t = clean.time
    f = clean.flux

    phase = ((t - candidate.t0 + 0.5 * candidate.period) % candidate.period) / candidate.period - 0.5
    dur_phase = candidate.duration_days / max(candidate.period, 1e-6)
    # Exclude primary transit and phase 0.5 secondary window when measuring OOT noise
    oot_mask = (np.abs(phase) > max(1.25 * dur_phase, 0.02)) & (
        np.abs(np.abs(phase) - 0.5) > max(1.25 * dur_phase, 0.02)
    )
    if np.sum(oot_mask) < 30:
        oot_mask = np.abs(phase) > max(1.25 * dur_phase, 0.02)
    if np.sum(oot_mask) < 20:
        return 1.0

    t_oot = t[oot_mask]
    r_oot = f[oot_mask] - 1.0
    sigma_1 = _robust_scatter(r_oot)

    dt = float(np.median(np.diff(t))) if len(t) > 1 else 0.02
    n_bin = max(2, int(round(candidate.duration_days / max(dt, 1e-5))))

    # Bin contiguous segments (split at gaps > 3 * dt)
    bin_means: list[float] = []
    gap_splits = np.where(np.diff(t_oot) > 3.0 * max(dt, 1e-5))[0] + 1
    segments = np.split(r_oot, gap_splits)
    for seg in segments:
        if len(seg) < n_bin:
            continue
        n_blocks = len(seg) // n_bin
        trimmed = seg[: n_blocks * n_bin].reshape(n_blocks, n_bin)
        bin_means.extend(np.mean(trimmed, axis=1).tolist())

    if len(bin_means) < 5:
        return 1.0

    sigma_n_obs = float(np.std(bin_means, ddof=1))
    sigma_n_white = sigma_1 / np.sqrt(float(n_bin))
    if not np.isfinite(sigma_n_white) or sigma_n_white <= 0.0:
        return 1.0

    beta = sigma_n_obs / sigma_n_white
    return float(np.clip(beta, 1.0, 10.0))


def _gate_odd_even(candidate: TransitCandidate) -> VettingGateResult:
    """Gate 1 [HARD]: Odd vs. even transit depth difference > 3.0 sigma."""
    oe_sigma = float(candidate.odd_even_mismatch)
    odd_ppm = float(candidate.depth_odd_ppm)
    even_ppm = float(candidate.depth_even_ppm)

    if not np.isfinite(oe_sigma):
        # Fallback directly from odd/even depth means & errors if available
        err_comb = float(np.hypot(candidate.depth_odd_err_ppm, candidate.depth_even_err_ppm))
        oe_sigma = abs(odd_ppm - even_ppm) / err_comb if err_comb > 0.0 else 0.0

    flagged = oe_sigma > 3.0
    if flagged:
        reason = (
            f"Odd vs. even transit depths differ by {oe_sigma:.2f}σ (> 3.0σ; "
            f"odd={odd_ppm:.0f} ppm, even={even_ppm:.0f} ppm), consistent with an eclipsing binary."
        )
    else:
        reason = (
            f"Odd and even transit depths agree within {oe_sigma:.2f}σ (<= 3.0σ; "
            f"odd={odd_ppm:.0f} ppm, even={even_ppm:.0f} ppm)."
        )

    return VettingGateResult(
        gate_id="odd_even",
        name="Odd/Even Depth Mismatch",
        severity="HARD",
        passed=not flagged,
        flagged=flagged,
        metric_name="odd_even_sigma",
        metric_value=oe_sigma,
        threshold_desc="<= 3.0 sigma",
        reason=reason,
    )


def _gate_secondary_eclipse(candidate: TransitCandidate, beta: float) -> VettingGateResult:
    """Gate 2 [HARD]: Secondary dip near phase 0.5 (circular or eccentric) > 3.0 sigma."""
    phase = candidate.folded_phase
    flux = candidate.folded_flux
    dur_phase = candidate.duration_days / max(candidate.period, 1e-6)

    # Local baseline excludes primary transit (phase ~ 0) and secondary region (|phase| >= 0.25)
    base_mask = (np.abs(phase) > max(1.5 * dur_phase, 0.08)) & (np.abs(phase) < 0.25)
    if np.sum(base_mask) < 20:
        base_mask = np.abs(phase) > max(1.5 * dur_phase, 0.06)

    if np.sum(base_mask) < 10:
        return VettingGateResult(
            gate_id="secondary_eclipse",
            name="Secondary Eclipse Check",
            severity="HARD",
            passed=True,
            flagged=False,
            metric_name="secondary_sigma",
            metric_value=0.0,
            threshold_desc="<= 3.0 sigma",
            reason="Insufficient out-of-transit baseline to evaluate secondary eclipse.",
        )

    baseline_med = float(np.median(flux[base_mask]))
    baseline_sigma = _robust_scatter(flux[base_mask])

    def _window_stats(mask: np.ndarray) -> tuple[float, float, int]:
        n_pts = int(np.sum(mask))
        if n_pts < 3:
            return 0.0, 0.0, n_pts
        # 10% trimmed mean prevents single downward glitches from mimicking a shallow dip
        loc = float(trim_mean(flux[mask], proportiontocut=0.1)) if n_pts >= 10 else float(np.median(flux[mask]))
        depth = max(0.0, baseline_med - loc)
        err = (baseline_sigma * beta) / np.sqrt(float(n_pts))
        sig = float(depth / max(err, 1e-9))
        return sig, float(depth * 1e6), n_pts

    # 1. Exact circular secondary check at phase 0.5 +/- duration/2 (3.0 sigma threshold)
    sec_mask_circ = np.abs(np.abs(phase) - 0.5) <= max(0.5 * dur_phase, 1e-3)
    circ_sigma, circ_depth_ppm, circ_n = _window_stats(sec_mask_circ)

    best_sigma = circ_sigma
    best_depth_ppm = circ_depth_ppm
    best_n = circ_n
    best_phase_loc = 0.5
    flagged = circ_n >= 3 and circ_sigma > 3.0

    # 2. Eccentric secondary scan across phase [0.25, 0.75] (excluding primary)
    # Use a 4.5-sigma threshold away from 0.5 to account for the look-elsewhere effect.
    phase_01 = np.where(phase < 0.0, phase + 1.0, phase)
    half_win = max(0.5 * dur_phase, 1e-3)
    step = max(0.25 * dur_phase, 0.004)
    centers = np.arange(0.25 + half_win, 0.75 - half_win + 1e-9, step)
    ecc_best_sigma = 0.0
    ecc_best_depth_ppm = 0.0
    ecc_best_n = 0
    ecc_best_phase = 0.5

    for center in centers:
        if center <= max(2.0 * dur_phase, 0.08) or (1.0 - center) <= max(2.0 * dur_phase, 0.08):
            continue
        w_mask = np.abs(phase_01 - center) <= half_win
        sig, d_ppm, n_pts = _window_stats(w_mask)
        if sig > ecc_best_sigma:
            ecc_best_sigma = sig
            ecc_best_depth_ppm = d_ppm
            ecc_best_n = n_pts
            ecc_best_phase = float(center)

    if ecc_best_n >= 3 and ecc_best_sigma > 4.5 and ecc_best_sigma > best_sigma:
        best_sigma = ecc_best_sigma
        best_depth_ppm = ecc_best_depth_ppm
        best_n = ecc_best_n
        best_phase_loc = ecc_best_phase
        flagged = True

    if best_n < 3:
        return VettingGateResult(
            gate_id="secondary_eclipse",
            name="Secondary Eclipse Check",
            severity="HARD",
            passed=True,
            flagged=False,
            metric_name="secondary_sigma",
            metric_value=0.0,
            threshold_desc="<= 3.0 sigma",
            reason="Insufficient phase coverage around secondary phase 0.5.",
        )

    if flagged:
        thresh_used = "3.0σ" if abs(best_phase_loc - 0.5) <= max(0.5 * dur_phase, 1e-3) else "4.5σ eccentric"
        reason = (
            f"Detected secondary dip near phase {best_phase_loc:.3f} with {best_sigma:.2f}σ significance "
            f"(> {thresh_used}; depth={best_depth_ppm:.0f} ppm), indicating a self-luminous companion (eclipsing binary)."
        )
    else:
        reason = (
            f"No significant secondary eclipse near phase 0.5 ({best_sigma:.2f}σ <= 3.0σ; "
            f"depth={best_depth_ppm:.0f} ppm)."
        )

    return VettingGateResult(
        gate_id="secondary_eclipse",
        name="Secondary Eclipse Check",
        severity="HARD",
        passed=not flagged,
        flagged=flagged,
        metric_name="secondary_sigma",
        metric_value=best_sigma,
        threshold_desc="<= 3.0 sigma",
        reason=reason,
    )


def _gate_duration_anomaly(
    candidate: TransitCandidate,
    stellar_density: float | None = None,
) -> VettingGateResult:
    """Gate 3 [HARD]: Observed vs. Kepler's 3rd Law expected duration outside [0.25, 1.65]."""
    rho = (
        float(stellar_density)
        if stellar_density is not None and np.isfinite(stellar_density) and stellar_density > 0.0
        else SOLAR_DENSITY_G_CM3
    )
    p_sec = candidate.period * 86400.0
    a_rs = ((GRAVITATIONAL_CONST_CGS * rho * (p_sec ** 2)) / (3.0 * np.pi)) ** (1.0 / 3.0)
    arg = min(0.999, (1.0 + max(candidate.rp_rs, 0.01)) / max(a_rs, 1.05))
    expected_days = (candidate.period / np.pi) * np.arcsin(arg)
    expected_hours = max(expected_days * 24.0, 1e-3)

    ratio = float(candidate.duration_hours / expected_hours)
    flagged = ratio < 0.25 or ratio > 1.65

    if flagged:
        reason = (
            f"Observed duration ({candidate.duration_hours:.2f} h) vs. Kepler's 3rd Law expectation "
            f"({expected_hours:.2f} h at ρ*={rho:.2f} g/cm³) gives ratio {ratio:.2f}, outside [0.25, 1.65]."
        )
    else:
        reason = (
            f"Transit duration ({candidate.duration_hours:.2f} h) matches Kepler's 3rd Law expectation "
            f"({expected_hours:.2f} h at ρ*={rho:.2f} g/cm³; ratio={ratio:.2f} within [0.25, 1.65])."
        )

    return VettingGateResult(
        gate_id="duration_anomaly",
        name="Duration Consistency (Kepler 3rd Law)",
        severity="HARD",
        passed=not flagged,
        flagged=flagged,
        metric_name="duration_ratio",
        metric_value=ratio,
        threshold_desc="0.25 <= ratio <= 1.65",
        reason=reason,
    )


def _trapezoid_model(
    phase: np.ndarray,
    depth: float,
    total_width: float,
    flat_frac: float,
    center: float = 0.0,
) -> np.ndarray:
    """Evaluate a symmetric trapezoid transit model on phase values."""
    abs_p = np.abs(phase - center)
    half_total = 0.5 * max(total_width, 1e-5)
    half_flat = 0.5 * np.clip(flat_frac, 0.0, 0.99) * total_width

    model = np.ones_like(phase, dtype=np.float64)
    in_flat = abs_p <= half_flat
    model[in_flat] = 1.0 - depth

    slope_mask = (abs_p > half_flat) & (abs_p < half_total)
    slope_width = max(half_total - half_flat, 1e-9)
    frac_out = (abs_p[slope_mask] - half_flat) / slope_width
    model[slope_mask] = 1.0 - depth * (1.0 - frac_out)
    return model


def _gate_v_shape(candidate: TransitCandidate) -> VettingGateResult:
    """Gate 4 [SOFT]: Trapezoid fit flat-bottom fraction < 0.25 indicates grazing/V-shape."""
    dur_phase = candidate.duration_days / max(candidate.period, 1e-6)
    window = max(2.2 * dur_phase, 0.03)
    mask = np.abs(candidate.folded_phase) <= window

    if np.sum(mask) < 10:
        return VettingGateResult(
            gate_id="v_shape",
            name="V-Shape vs. U-Shape Geometry",
            severity="SOFT",
            passed=True,
            flagged=False,
            metric_name="flat_bottom_fraction",
            metric_value=0.5,
            threshold_desc=">= 0.25",
            reason="Insufficient in-transit samples for reliable trapezoid shape fitting.",
        )

    p_fit = candidate.folded_phase[mask]
    f_fit = candidate.folded_flux[mask]
    fe_fit = np.maximum(candidate.folded_flux_err[mask], 1e-6)
    depth_init = float(np.clip(candidate.depth_ppm / 1e6, 1e-5, 0.5))

    best_cost = np.inf
    best_flat_frac = 0.5

    for init_flat in (0.10, 0.45, 0.80):
        x0 = np.array([depth_init, dur_phase, init_flat, 0.0], dtype=np.float64)
        lower = np.array([1e-5, 0.25 * dur_phase, 0.0, -0.25 * dur_phase], dtype=np.float64)
        upper = np.array([0.8, 2.5 * dur_phase, 0.98, 0.25 * dur_phase], dtype=np.float64)

        try:
            opt = least_squares(
                lambda th: (f_fit - _trapezoid_model(p_fit, th[0], th[1], th[2], th[3])) / fe_fit,
                x0=np.clip(x0, lower + 1e-7, upper - 1e-7),
                bounds=(lower, upper),
                max_nfev=80,
            )
            if opt.cost < best_cost:
                best_cost = opt.cost
                best_flat_frac = float(opt.x[2])
        except Exception:
            continue

    flagged = best_flat_frac < 0.25
    if flagged:
        reason = (
            f"Trapezoid fit flat-bottom fraction is {best_flat_frac:.2f} (< 0.25), "
            "indicating a V-shaped grazing transit or eclipsing binary."
        )
    else:
        reason = (
            f"Trapezoid fit shows a flat-bottomed U-shape (flat fraction={best_flat_frac:.2f} >= 0.25)."
        )

    return VettingGateResult(
        gate_id="v_shape",
        name="V-Shape vs. U-Shape Geometry",
        severity="SOFT",
        passed=not flagged,
        flagged=flagged,
        metric_name="flat_bottom_fraction",
        metric_value=best_flat_frac,
        threshold_desc=">= 0.25",
        reason=reason,
    )


def _gate_period_alias(candidate: TransitCandidate) -> VettingGateResult:
    """Gate 5 [SOFT]: Check BLS power at P/2, 2P, and 3P for stronger alias explanations."""
    p0 = candidate.period
    t = candidate.clean_result.time
    f = candidate.clean_result.flux
    fe = candidate.clean_result.flux_err
    span = float(t[-1] - t[0])

    bls = BoxLeastSquares(t, f, dy=fe)

    def eval_bls_snr(target_p: float) -> float:
        if target_p < 0.25 or target_p > 0.55 * span:
            return 0.0
        try:
            dur = min(candidate.duration_days, 0.8 * target_p)
            grid = np.linspace(target_p * 0.99, target_p * 1.01, 21)
            res = bls.power(grid, dur, objective="snr")
            return float(np.nanmax(res.power))
        except Exception:
            return 0.0

    power_p0 = max(eval_bls_snr(p0), 1e-6)
    alias_checks = {
        "P/2": eval_bls_snr(0.5 * p0),
        "2P": eval_bls_snr(2.0 * p0),
        "3P": eval_bls_snr(3.0 * p0),
    }

    best_alias_label = max(alias_checks, key=alias_checks.get)
    best_alias_power = alias_checks[best_alias_label]
    power_ratio = float(best_alias_power / power_p0)

    # Also check if >33% transits are empty, indicating true period may be 2P
    empty_frac = float(candidate.empty_transit_count) / max(len(candidate.transit_times), 1)
    alias_stronger = power_ratio > 1.05 or (empty_frac > 0.35 and alias_checks["2P"] > 0.85 * power_p0)

    if alias_stronger:
        reason = (
            f"Period alias {best_alias_label} shows stronger/competitive coherent power "
            f"(ratio={power_ratio:.2f}, empty_transits={empty_frac:.0%}); verify true orbital period."
        )
    else:
        reason = (
            f"Detected period P={p0:.4f} d dominates harmonic aliases P/2, 2P, 3P "
            f"(max alias ratio={power_ratio:.2f})."
        )

    return VettingGateResult(
        gate_id="period_alias",
        name="Period Alias Check (P/2, 2P, 3P)",
        severity="SOFT",
        passed=not alias_stronger,
        flagged=alias_stronger,
        metric_name="max_alias_power_ratio",
        metric_value=power_ratio,
        threshold_desc="<= 1.05",
        reason=reason,
    )


def _heuristic_score(candidate: TransitCandidate, gates: list[VettingGateResult], beta: float) -> float:
    """Fallback 0-100 physics score when an ML calibrated score is not yet supplied."""
    snr_red = candidate.snr / max(beta, 1.0)
    base = 50.0 + 35.0 * (1.0 - np.exp(-max(snr_red - 5.0, 0.0) / 10.0))
    if candidate.sde >= 10.0:
        base += 10.0
    for gate in gates:
        if gate.flagged:
            base -= 35.0 if gate.severity == "HARD" else 15.0
    return float(np.clip(base, 0.0, 100.0))


def vet_candidate(
    candidate: TransitCandidate,
    stellar_density: float | None = None,
    calibrated_score: float | None = None,
) -> VettingReport:
    """Run all 5 physics vetting gates and red-noise uncertainty inflation on a candidate."""
    beta = compute_red_noise_beta(candidate)

    # Red-noise-inflated parameter uncertainties
    dur_phase = candidate.duration_days / max(candidate.period, 1e-6)
    in_tr = np.abs(candidate.folded_phase) <= 0.5 * dur_phase
    oot = np.abs(candidate.folded_phase) > max(1.5 * dur_phase, 0.05)
    n_in = max(int(np.sum(in_tr)), 1)
    oot_sigma = _robust_scatter(candidate.folded_flux[oot]) if np.any(oot) else 1e-3
    depth_err_ppm = float((oot_sigma * beta / np.sqrt(n_in)) * 1e6)
    duration_hours_err = float(candidate.duration_hours * (beta / max(candidate.snr, 1.0)))
    snr_red = float(candidate.snr / beta)

    gates = [
        _gate_odd_even(candidate),
        _gate_secondary_eclipse(candidate, beta=beta),
        _gate_duration_anomaly(candidate, stellar_density=stellar_density),
        _gate_v_shape(candidate),
        _gate_period_alias(candidate),
    ]

    hard_flags = [g.gate_id for g in gates if g.severity == "HARD" and g.flagged]
    soft_flags = [g.gate_id for g in gates if g.severity == "SOFT" and g.flagged]

    score = (
        float(np.clip(calibrated_score, 0.0, 100.0))
        if calibrated_score is not None
        else _heuristic_score(candidate, gates, beta)
    )

    if len(hard_flags) > 0:
        disposition = "LIKELY FALSE POSITIVE"
    elif score >= 80.0 and len(soft_flags) == 0:
        disposition = "PLANET CANDIDATE"
    else:
        disposition = "NEEDS REVIEW"

    summary_reasons = [f"[{g.severity}] {g.name}: {g.reason}" for g in gates if g.flagged]
    if not summary_reasons:
        summary_reasons = ["All 5 physics vetting gates passed with no false-positive flags."]

    return VettingReport(
        disposition=disposition,
        score=score,
        beta_red_noise=beta,
        depth_ppm_err=depth_err_ppm,
        duration_hours_err=duration_hours_err,
        snr_red_corrected=snr_red,
        gates=gates,
        hard_flags=hard_flags,
        soft_flags=soft_flags,
        summary_reasons=summary_reasons,
    )
