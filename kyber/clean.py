"""Transit-safe biweight detrending, upward-only clipping, and naive baseline comparison."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd
from wotan import flatten, transit_mask


@dataclass
class CleanResult:
    """Container for detrended light curve arrays and masks."""

    time: np.ndarray
    flux: np.ndarray
    flux_err: np.ndarray
    trend: np.ndarray
    raw_time: np.ndarray
    raw_flux: np.ndarray
    raw_flux_err: np.ndarray
    transit_mask: np.ndarray
    keep_mask: np.ndarray


def _estimate_scatter(values: np.ndarray) -> float:
    """Estimate 1-sigma scatter robustly via MAD, falling back to std."""
    finite = values[np.isfinite(values)]
    if len(finite) == 0:
        return 1e-4
    med = float(np.median(finite))
    mad = float(np.median(np.abs(finite - med)))
    sigma = 1.4826 * mad
    if not np.isfinite(sigma) or sigma <= 0.0:
        sigma = float(np.std(finite))
    if not np.isfinite(sigma) or sigma <= 0.0:
        sigma = 1e-4
    return sigma


def _prepare_arrays(
    time: np.ndarray,
    flux: np.ndarray,
    flux_err: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Convert inputs to finite, time-sorted float64 arrays."""
    t = np.asarray(time, dtype=np.float64)
    f = np.asarray(flux, dtype=np.float64)
    if flux_err is None:
        fe = np.full(len(t), np.nan, dtype=np.float64)
    else:
        fe = np.asarray(flux_err, dtype=np.float64)

    valid = np.isfinite(t) & np.isfinite(f) & (f > 0.0)
    t = t[valid]
    f = f[valid]
    fe = fe[valid]

    if len(t) < 5:
        raise ValueError("Light curve requires at least 5 finite positive flux points.")

    order = np.argsort(t, kind="mergesort")
    t = t[order]
    f = f[order]
    fe = fe[order]

    med_flux = float(np.nanmedian(f))
    if np.isfinite(med_flux) and med_flux > 0.0:
        f = f / med_flux
        fe = fe / med_flux

    err_valid = np.isfinite(fe) & (fe > 0.0)
    if not np.any(err_valid):
        diffs = np.diff(f)
        sigma = _estimate_scatter(diffs) / np.sqrt(2.0)
        fe = np.full(len(f), max(sigma, 1e-5), dtype=np.float64)
    elif not np.all(err_valid):
        fe = np.where(err_valid, fe, float(np.nanmedian(fe[err_valid])))

    return t, f, fe


def clean_lightcurve(
    time: np.ndarray,
    flux: np.ndarray,
    flux_err: np.ndarray | None = None,
    period: float | None = None,
    t0: float | None = None,
    duration: float | None = None,
    sigma_upper: float = 3.0,
) -> CleanResult:
    """Detrend a light curve with transit-masked biweight smoothing and upward-only clipping.

    When ``period``, ``t0``, and ``duration`` (in days) are provided, points within
    ``2.5 * duration`` around predicted transits are masked before fitting the
    biweight trend, and the trend is interpolated across masked points so transit
    depths are preserved.
    """
    t, f, fe = _prepare_arrays(time, flux, flux_err)

    has_ephemeris = (
        period is not None
        and t0 is not None
        and duration is not None
        and np.isfinite(period)
        and np.isfinite(t0)
        and np.isfinite(duration)
        and period > 0.0
        and duration > 0.0
    )

    if has_ephemeris:
        mask = np.asarray(
            transit_mask(time=t, period=float(period), duration=2.5 * float(duration), T0=float(t0)),
            dtype=bool,
        )
        # Ensure enough out-of-transit points remain for trend estimation
        if np.sum(~mask) < max(10, int(0.1 * len(t))):
            mask = np.zeros(len(t), dtype=bool)
    else:
        mask = np.zeros(len(t), dtype=bool)

    window_length = max(0.5, 3.0 * float(duration if (duration is not None and duration > 0) else 0.3))
    time_span = float(t[-1] - t[0])
    if time_span > 0.0:
        window_length = min(window_length, max(0.2, 0.5 * time_span))

    t_oot = t[~mask]
    f_oot = f[~mask]

    _, trend_oot = flatten(
        t_oot,
        f_oot,
        method="biweight",
        window_length=window_length,
        return_trend=True,
    )

    valid_trend = np.isfinite(trend_oot) & (trend_oot > 0.0)
    if np.sum(valid_trend) >= 2:
        trend = np.interp(t, t_oot[valid_trend], trend_oot[valid_trend])
    else:
        trend = np.full(len(t), float(np.nanmedian(f_oot)), dtype=np.float64)

    flat_flux = f / trend
    flat_err = fe / trend

    # Upward-only sigma clipping: dips survive while upward spikes/flares are removed
    oot_flat = flat_flux[~mask] if np.any(~mask) else flat_flux
    std = _estimate_scatter(oot_flat)
    upper_limit = 1.0 + float(sigma_upper) * std
    keep_mask = np.isfinite(flat_flux) & (flat_flux < upper_limit)

    if np.sum(keep_mask) < 5:
        keep_mask = np.isfinite(flat_flux)

    return CleanResult(
        time=t[keep_mask],
        flux=flat_flux[keep_mask],
        flux_err=flat_err[keep_mask],
        trend=trend,
        raw_time=t,
        raw_flux=f,
        raw_flux_err=fe,
        transit_mask=mask,
        keep_mask=keep_mask,
    )


def naive_detrend(
    time: np.ndarray,
    flux: np.ndarray,
    flux_err: np.ndarray | None = None,
    window_days: float = 0.35,
) -> CleanResult:
    """Unmasked rolling median detrending for comparing transit depth erosion."""
    t, f, fe = _prepare_arrays(time, flux, flux_err)

    time_index = pd.to_timedelta(t - t[0], unit="D")
    series = pd.Series(f, index=time_index)
    win = pd.Timedelta(days=float(window_days))
    trend = series.rolling(win, center=True, min_periods=1).median().to_numpy(dtype=np.float64)
    trend = np.where(np.isfinite(trend) & (trend > 0.0), trend, 1.0)

    flat_flux = f / trend
    flat_err = fe / trend
    keep_mask = np.isfinite(flat_flux)

    return CleanResult(
        time=t[keep_mask],
        flux=flat_flux[keep_mask],
        flux_err=flat_err[keep_mask],
        trend=trend,
        raw_time=t,
        raw_flux=f,
        raw_flux_err=fe,
        transit_mask=np.zeros(len(t), dtype=bool),
        keep_mask=keep_mask,
    )
