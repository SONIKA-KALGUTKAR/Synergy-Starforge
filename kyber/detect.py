"""Dual-stage transit detection: fast BLS shortlist followed by limb-darkened TLS + batman fit."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import batman
import numpy as np
from astropy.timeseries import BoxLeastSquares
from scipy.optimize import least_squares
from transitleastsquares import transitleastsquares
from transitleastsquares.grid import period_grid
from wotan import transit_mask

from kyber.clean import CleanResult, clean_lightcurve


@dataclass
class TransitCandidate:
    """Detected exoplanet transit candidate with TLS + batman parameters."""

    candidate_index: int
    period: float
    t0: float
    depth_ppm: float
    duration_days: float
    duration_hours: float
    sde: float
    tls_sde: float
    bls_sde: float
    snr: float
    odd_even_mismatch: float
    depth_odd_ppm: float
    depth_odd_err_ppm: float
    depth_even_ppm: float
    depth_even_err_ppm: float
    per_transit_depths: np.ndarray
    per_transit_uncertainties: np.ndarray
    transit_times: np.ndarray
    per_transit_count: np.ndarray
    empty_transit_count: int
    rp_rs: float
    a_rs: float
    inc_deg: float
    impact_parameter: float
    folded_phase: np.ndarray
    folded_flux: np.ndarray
    folded_flux_err: np.ndarray
    model_phase: np.ndarray
    model_flux: np.ndarray
    bls_periods: np.ndarray
    bls_power: np.ndarray
    clean_result: CleanResult
    vetting: dict[str, Any] = field(default_factory=dict)


def _bin_lightcurve(
    time: np.ndarray,
    flux: np.ndarray,
    flux_err: np.ndarray,
    bin_minutes: float = 15.0,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Bin a dense light curve into uniform time bins."""
    bin_days = float(bin_minutes) / 1440.0
    t0 = float(time[0])
    bin_idx = np.floor((time - t0) / bin_days).astype(np.int64)
    unique_bins, inverse = np.unique(bin_idx, return_inverse=True)

    counts = np.bincount(inverse)
    w = 1.0 / np.maximum(flux_err, 1e-6) ** 2
    w_sum = np.bincount(inverse, weights=w)
    t_binned = np.bincount(inverse, weights=time * w) / w_sum
    f_binned = np.bincount(inverse, weights=flux * w) / w_sum
    fe_binned = np.sqrt(1.0 / np.maximum(w_sum, 1e-12))

    valid = counts > 0
    return t_binned[valid], f_binned[valid], fe_binned[valid]


def _is_harmonic_or_near(period: float, existing: list[float], tol: float = 0.04) -> bool:
    """Return True if ``period`` is close to any existing period or its low-order harmonics."""
    ratios = (1.0, 0.5, 2.0, 1.0 / 3.0, 3.0, 2.0 / 3.0, 1.5)
    for ref in existing:
        for ratio in ratios:
            target = ref * ratio
            if abs(period - target) / max(target, 1e-9) < tol:
                return True
    return False


def _shortlist_bls_peaks(
    periods: np.ndarray,
    power: np.ndarray,
    max_peaks: int = 5,
    tol: float = 0.04,
) -> list[tuple[float, float]]:
    """Select up to ``max_peaks`` distinct BLS period peaks filtering harmonics."""
    order = np.argsort(power)[::-1]
    peaks: list[tuple[float, float]] = []
    selected_periods: list[float] = []

    for idx in order:
        p = float(periods[idx])
        pwr = float(power[idx])
        if not np.isfinite(p) or not np.isfinite(pwr):
            continue
        if _is_harmonic_or_near(p, selected_periods, tol=tol):
            continue
        peaks.append((p, pwr))
        selected_periods.append(p)
        if len(peaks) >= max_peaks:
            break

    return peaks


def _compute_bls_sde(power: np.ndarray, peak_power: float) -> float:
    """Compute Signal Detection Efficiency of a BLS peak above periodogram noise."""
    finite = power[np.isfinite(power)]
    if len(finite) < 10:
        return 0.0
    med = float(np.median(finite))
    mad = float(np.median(np.abs(finite - med)))
    sigma = 1.4826 * mad
    if sigma <= 0.0:
        sigma = float(np.std(finite))
    if sigma <= 0.0:
        return 0.0
    return float((peak_power - med) / sigma)


def _fold_phase(time: np.ndarray, period: float, t0: float) -> np.ndarray:
    """Fold timestamps into phase [-0.5, 0.5) centered at primary transit phase 0.0."""
    return ((time - t0 + 0.5 * period) % period) / period - 0.5


def _fit_batman_model(
    time: np.ndarray,
    flux: np.ndarray,
    flux_err: np.ndarray,
    period: float,
    t0: float,
    duration_days: float,
    depth_init: float,
) -> dict[str, Any]:
    """Fit a quadratic limb-darkened batman transit model to the light curve."""
    depth_init = float(np.clip(depth_init, 1e-5, 0.5))
    rp_init = float(np.sqrt(depth_init))

    # Approximate a/R* from circular duration relation: T ~ (P / pi) * (R*/a)
    dur_frac = np.clip(duration_days / max(period, 1e-4), 1e-3, 0.25)
    a_init = float(np.clip(1.0 / (np.pi * dur_frac), 1.5, 250.0))
    inc_init = 89.0

    # Restrict optimization to points near transit (+/- 2.5 durations) for speed & stability
    phase = _fold_phase(time, period, t0)
    dur_phase = duration_days / period
    fit_window = np.abs(phase) <= max(2.5 * dur_phase, 0.06)
    if np.sum(fit_window) < 15:
        fit_window = np.ones(len(time), dtype=bool)

    t_fit = time[fit_window]
    f_fit = flux[fit_window]
    fe_fit = np.maximum(flux_err[fit_window], 1e-6)

    params = batman.TransitParams()
    params.t0 = float(t0)
    params.per = float(period)
    params.rp = rp_init
    params.a = a_init
    params.inc = inc_init
    params.ecc = 0.0
    params.w = 90.0
    params.u = [0.4, 0.25]
    params.limb_dark = "quadratic"

    try:
        model_obj = batman.TransitModel(params, t_fit)

        def residuals(theta: np.ndarray) -> np.ndarray:
            dt0, rp_rs, a_rs, inc = theta
            if a_rs <= 1.05 or rp_rs <= 0.0 or rp_rs >= 0.9:
                return np.full(len(t_fit), 1e3)
            # Ensure cos(inc) * a_rs < 1 + rp_rs so transit occurs
            b_val = a_rs * np.cos(np.radians(inc))
            if b_val >= 1.0 + rp_rs:
                return np.full(len(t_fit), 1e3)
            params.t0 = t0 + dt0
            params.rp = float(rp_rs)
            params.a = float(a_rs)
            params.inc = float(inc)
            m = model_obj.light_curve(params)
            return (f_fit - m) / fe_fit

        dt_bound = max(0.5 * duration_days, 0.02)
        x0 = np.array([0.0, rp_init, a_init, inc_init], dtype=np.float64)
        lower = np.array([-dt_bound, 0.001, max(1.1, 0.2 * a_init), 60.0], dtype=np.float64)
        upper = np.array([dt_bound, 0.7, min(400.0, 5.0 * a_init), 90.0], dtype=np.float64)

        opt = least_squares(residuals, x0=x0, bounds=(lower, upper), max_nfev=80)
        dt0_fit, rp_fit, a_fit, inc_fit = [float(v) for v in opt.x]
    except Exception:
        dt0_fit, rp_fit, a_fit, inc_fit = 0.0, rp_init, a_init, inc_init

    t0_refined = float(t0 + dt0_fit)
    params.t0 = t0_refined
    params.rp = rp_fit
    params.a = a_fit
    params.inc = inc_fit

    # Evaluate model on dense phase grid [-0.5, 0.5]
    model_phase = np.linspace(-0.5, 0.5, 1001, dtype=np.float64)
    model_time = t0_refined + model_phase * period
    dense_model = batman.TransitModel(params, model_time)
    model_flux = np.asarray(dense_model.light_curve(params), dtype=np.float64)

    depth_ppm = float(max(0.0, (1.0 - np.min(model_flux)) * 1e6))
    in_transit_grid = model_flux < 1.0 - 1e-6
    if np.any(in_transit_grid):
        dur_phase_fit = float(model_phase[in_transit_grid][-1] - model_phase[in_transit_grid][0])
        duration_days_fit = max(dur_phase_fit * period, 1e-3)
    else:
        duration_days_fit = float(duration_days)

    impact_b = float(a_fit * np.cos(np.radians(inc_fit)))
    return {
        "t0": t0_refined,
        "rp_rs": rp_fit,
        "a_rs": a_fit,
        "inc_deg": inc_fit,
        "impact_parameter": impact_b,
        "depth_ppm": depth_ppm,
        "duration_days": duration_days_fit,
        "duration_hours": duration_days_fit * 24.0,
        "model_phase": model_phase,
        "model_flux": model_flux,
    }


def _run_tls_window(
    time: np.ndarray,
    flux: np.ndarray,
    flux_err: np.ndarray,
    period_center: float,
    window_frac: float = 0.03,
    min_period: float = 0.4,
    max_period: float = 55.0,
):
    """Run Transit Least Squares within a narrow +/- window_frac around ``period_center``."""
    p_min = max(min_period, period_center * (1.0 - window_frac))
    p_max = min(max_period, period_center * (1.0 + window_frac))
    if p_max <= p_min * 1.005:
        p_max = p_min * 1.02

    # Ensure TLS period grid always has sufficient baseline points for SDE
    tls_model = transitleastsquares(time, flux, flux_err, verbose=False)
    return tls_model.power(
        period_min=float(p_min),
        period_max=float(p_max),
        oversampling_factor=3,
        n_transits_min=2,
        show_progress_bar=False,
        use_threads=1,
    )


def _extract_odd_even_depths(tls_res: Any) -> tuple[float, float, float, float, float]:
    """Extract odd/even depth values (in ppm) and mismatch sigma from TLS result."""
    d_odd_mean, d_odd_std = tls_res.depth_mean_odd
    d_even_mean, d_even_std = tls_res.depth_mean_even

    depth_odd_ppm = float((1.0 - d_odd_mean) * 1e6) if np.isfinite(d_odd_mean) else 0.0
    depth_even_ppm = float((1.0 - d_even_mean) * 1e6) if np.isfinite(d_even_mean) else 0.0
    err_odd_ppm = float(d_odd_std * 1e6) if np.isfinite(d_odd_std) else 0.0
    err_even_ppm = float(d_even_std * 1e6) if np.isfinite(d_even_std) else 0.0
    mismatch = float(tls_res.odd_even_mismatch) if np.isfinite(tls_res.odd_even_mismatch) else 0.0
    return depth_odd_ppm, err_odd_ppm, depth_even_ppm, err_even_ppm, mismatch


def _run_search_pass(
    raw_t: np.ndarray,
    raw_f: np.ndarray,
    raw_fe: np.ndarray | None,
    max_planets: int,
    sde_threshold: float,
    min_period: float,
    max_period: float,
) -> list[TransitCandidate]:
    """Internal search pass up to ``max_planets`` within ``[min_period, max_period]``."""
    candidates: list[TransitCandidate] = []
    cumulative_mask = np.zeros(len(raw_t), dtype=bool)

    for idx in range(max_planets):
        active = ~cumulative_mask
        if np.sum(active) < 50:
            break

        t_act = raw_t[active]
        f_act = raw_f[active]
        fe_act = raw_fe[active] if raw_fe is not None else None

        # 1. Unmasked clean pass on currently unmasked data
        clean_pass1 = clean_lightcurve(t_act, f_act, fe_act)
        t_clean = clean_pass1.time
        f_clean = clean_pass1.flux
        fe_clean = clean_pass1.flux_err

        span = float(t_clean[-1] - t_clean[0])
        search_max_p = min(float(max_period), max(min_period * 2.0, 0.55 * span))
        if search_max_p <= min_period:
            break

        # 2. Fast BLS periodogram shortlist using optimal frequency spacing
        durations = np.geomspace(0.02, min(0.40, 0.8 * min_period), 8)
        pgrid = period_grid(
            R_star=1.0,
            M_star=1.0,
            time_span=span,
            period_min=float(min_period),
            period_max=float(search_max_p),
            oversampling_factor=2,
            n_transits_min=2,
        )
        if len(pgrid) < 10:
            pgrid = np.geomspace(float(min_period), float(search_max_p), 5000)

        bls = BoxLeastSquares(t_clean, f_clean, dy=fe_clean)
        bls_res = bls.power(
            pgrid,
            durations,
            objective="snr",
            method="fast",
        )

        bls_periods = np.asarray(bls_res.period, dtype=np.float64)
        bls_power = np.asarray(bls_res.power, dtype=np.float64)
        shortlist = _shortlist_bls_peaks(bls_periods, bls_power, max_peaks=5, tol=0.04)
        if not shortlist:
            break

        # 3. Bin only if len(time) > 25000 before narrow TLS refinement
        if len(t_clean) > 25000:
            t_tls, f_tls, fe_tls = _bin_lightcurve(t_clean, f_clean, fe_clean, bin_minutes=15.0)
        else:
            t_tls, f_tls, fe_tls = t_clean, f_clean, fe_clean

        best_tls = None
        best_bls_sde = 0.0
        best_score = -np.inf

        for peak_period, peak_power in shortlist:
            bls_sde = _compute_bls_sde(bls_power, peak_power)
            try:
                tls_res = _run_tls_window(
                    t_tls,
                    f_tls,
                    fe_tls,
                    period_center=peak_period,
                    window_frac=0.03,
                    min_period=max(0.4, min_period * 0.8),
                    max_period=search_max_p * 1.03,
                )
            except Exception:
                continue

            if not np.isfinite(tls_res.period) or not np.isfinite(tls_res.snr):
                continue

            score = float(tls_res.snr) + 0.2 * float(max(0.0, tls_res.SDE))
            if score > best_score:
                best_score = score
                best_tls = tls_res
                best_bls_sde = bls_sde

        if best_tls is None:
            break

        tls_sde_init = float(best_tls.SDE) if np.isfinite(best_tls.SDE) else 0.0
        effective_sde = max(tls_sde_init, best_bls_sde)
        if effective_sde < sde_threshold and float(best_tls.snr) < sde_threshold:
            break

        # 4. Re-run clean_lightcurve with the detected transit masked, then final TLS + batman fit
        clean_masked = clean_lightcurve(
            t_act,
            f_act,
            fe_act,
            period=float(best_tls.period),
            t0=float(best_tls.T0),
            duration=float(best_tls.duration),
        )

        if len(clean_masked.time) > 25000:
            t_final_tls, f_final_tls, fe_final_tls = _bin_lightcurve(
                clean_masked.time, clean_masked.flux, clean_masked.flux_err, bin_minutes=15.0
            )
        else:
            t_final_tls, f_final_tls, fe_final_tls = (
                clean_masked.time,
                clean_masked.flux,
                clean_masked.flux_err,
            )

        final_tls = _run_tls_window(
            t_final_tls,
            f_final_tls,
            fe_final_tls,
            period_center=float(best_tls.period),
            window_frac=0.03,
            min_period=max(0.4, min_period * 0.8),
            max_period=search_max_p * 1.03,
        )

        det_period = float(final_tls.period) if np.isfinite(final_tls.period) else float(best_tls.period)
        det_t0 = float(final_tls.T0) if np.isfinite(final_tls.T0) else float(best_tls.T0)
        det_dur = float(final_tls.duration) if np.isfinite(final_tls.duration) else float(best_tls.duration)
        det_depth_frac = float(1.0 - final_tls.depth) if np.isfinite(final_tls.depth) else float(1.0 - best_tls.depth)
        tls_sde_final = float(final_tls.SDE) if np.isfinite(final_tls.SDE) else tls_sde_init
        effective_sde_final = max(tls_sde_final, best_bls_sde)
        det_snr = float(final_tls.snr) if np.isfinite(final_tls.snr) else float(best_tls.snr)

        if effective_sde_final < sde_threshold:
            break

        is_same_period = any(
            abs(det_period - prev.period) / max(prev.period, 1e-6) < 0.02
            for prev in candidates
        )
        if is_same_period:
            dup_mask = np.asarray(
                transit_mask(
                    time=raw_t,
                    period=det_period,
                    duration=2.5 * det_dur,
                    T0=det_t0,
                ),
                dtype=bool,
            )
            cumulative_mask = cumulative_mask | dup_mask
            continue

        batman_fit = _fit_batman_model(
            clean_masked.time,
            clean_masked.flux,
            clean_masked.flux_err,
            period=det_period,
            t0=det_t0,
            duration_days=det_dur,
            depth_init=det_depth_frac,
        )

        refined_t0 = batman_fit["t0"]
        folded_phase = _fold_phase(clean_masked.time, det_period, refined_t0)
        fold_order = np.argsort(folded_phase)

        odd_ppm, odd_err_ppm, even_ppm, even_err_ppm, oe_mismatch = _extract_odd_even_depths(final_tls)

        candidate = TransitCandidate(
            candidate_index=len(candidates) + 1,
            period=det_period,
            t0=refined_t0,
            depth_ppm=batman_fit["depth_ppm"] if batman_fit["depth_ppm"] > 0 else det_depth_frac * 1e6,
            duration_days=batman_fit["duration_days"],
            duration_hours=batman_fit["duration_hours"],
            sde=effective_sde_final,
            tls_sde=tls_sde_final,
            bls_sde=best_bls_sde,
            snr=det_snr,
            odd_even_mismatch=oe_mismatch,
            depth_odd_ppm=odd_ppm,
            depth_odd_err_ppm=odd_err_ppm,
            depth_even_ppm=even_ppm,
            depth_even_err_ppm=even_err_ppm,
            per_transit_depths=np.asarray(final_tls.transit_depths, dtype=np.float64),
            per_transit_uncertainties=np.asarray(final_tls.transit_depths_uncertainties, dtype=np.float64),
            transit_times=np.asarray(final_tls.transit_times, dtype=np.float64),
            per_transit_count=np.asarray(final_tls.per_transit_count, dtype=np.int64),
            empty_transit_count=int(final_tls.empty_transit_count)
            if np.isfinite(final_tls.empty_transit_count)
            else 0,
            rp_rs=batman_fit["rp_rs"],
            a_rs=batman_fit["a_rs"],
            inc_deg=batman_fit["inc_deg"],
            impact_parameter=batman_fit["impact_parameter"],
            folded_phase=folded_phase[fold_order],
            folded_flux=clean_masked.flux[fold_order],
            folded_flux_err=clean_masked.flux_err[fold_order],
            model_phase=batman_fit["model_phase"],
            model_flux=batman_fit["model_flux"],
            bls_periods=bls_periods,
            bls_power=bls_power,
            clean_result=clean_masked,
        )
        candidates.append(candidate)

        found_mask = np.asarray(
            transit_mask(
                time=raw_t,
                period=det_period,
                duration=2.5 * det_dur,
                T0=refined_t0,
            ),
            dtype=bool,
        )
        cumulative_mask = cumulative_mask | found_mask

    return candidates


def detect_candidates(
    time: np.ndarray,
    flux: np.ndarray,
    flux_err: np.ndarray | None = None,
    max_planets: int = 3,
    sde_threshold: float = 7.5,
    min_period: float = 0.5,
    max_period: float = 50.0,
) -> list[TransitCandidate]:
    """Detect and characterize up to ``max_planets`` periodic transit signals.

    Searches ``[min_period, max_period]`` first; if no candidate exceeds
    ``sde_threshold`` on a long baseline (> 110 days, e.g., outer multi-planet
    systems like Kepler-90), automatically extends the period search up to
    ``min(130.0, 0.55 * span)`` days.
    """
    raw_t = np.asarray(time, dtype=np.float64)
    raw_f = np.asarray(flux, dtype=np.float64)
    raw_fe = np.asarray(flux_err, dtype=np.float64) if flux_err is not None else None

    candidates = _run_search_pass(
        raw_t,
        raw_f,
        raw_fe,
        max_planets=max_planets,
        sde_threshold=sde_threshold,
        min_period=min_period,
        max_period=max_period,
    )
    if not candidates and len(raw_t) > 50:
        span = float(np.nanmax(raw_t) - np.nanmin(raw_t))
        if span > 110.0 and max_period < 130.0:
            extended_max = min(130.0, 0.55 * span)
            if extended_max > max_period:
                candidates = _run_search_pass(
                    raw_t,
                    raw_f,
                    raw_fe,
                    max_planets=max_planets,
                    sde_threshold=sde_threshold,
                    min_period=min_period,
                    max_period=extended_max,
                )
    return candidates
