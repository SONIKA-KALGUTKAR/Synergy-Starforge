"""Light curve ingestion from local Parquet cache, CSV uploads, and NASA MAST."""

from __future__ import annotations

import logging
import re
from pathlib import Path
from typing import IO, Any, Iterable

import numpy as np
import pandas as pd

logger = logging.getLogger(__name__)

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = PROJECT_ROOT / "data"
CACHE_DIR = DATA_DIR / "cache"

REQUIRED_COLUMNS = ("time", "flux")
STANDARD_COLUMNS = ("time", "flux", "flux_err")


def sanitize_label(label: str) -> str:
    """Convert a star identifier or label into a safe cache filename stem."""
    cleaned = re.sub(r"[^\w\-.]+", "_", label.strip())
    return cleaned.strip("_") or "lightcurve"


def get_cache_path(label: str, cache_dir: Path = CACHE_DIR) -> Path:
    """Return the Parquet cache file path for a given label."""
    return Path(cache_dir) / f"{sanitize_label(label)}.parquet"


def list_cached_targets(cache_dir: Path = CACHE_DIR) -> list[str]:
    """List available cached target labels in the local Parquet cache."""
    cache_path = Path(cache_dir)
    if not cache_path.exists():
        return []
    return sorted(p.stem for p in cache_path.glob("*.parquet"))


def _to_float_array(values: Any) -> np.ndarray:
    """Convert astropy Quantity, MaskedArray, or array-like to float64 ndarray."""
    if values is None:
        return np.array([], dtype=np.float64)
    raw = getattr(values, "value", values)
    if np.ma.isMaskedArray(raw):
        raw = np.ma.filled(raw, np.nan)
    return np.asarray(raw, dtype=np.float64)


def _estimate_flux_err(flux: np.ndarray) -> np.ndarray:
    """Estimate per-point flux uncertainty robustly via point-to-point MAD."""
    if len(flux) < 2:
        return np.full_like(flux, 1e-4, dtype=np.float64)
    diffs = np.diff(flux)
    mad = np.nanmedian(np.abs(diffs - np.nanmedian(diffs)))
    sigma = float(1.4826 * mad / np.sqrt(2.0))
    if not np.isfinite(sigma) or sigma <= 0.0:
        mad_level = np.nanmedian(np.abs(flux - np.nanmedian(flux)))
        sigma = float(1.4826 * mad_level)
    if not np.isfinite(sigma) or sigma <= 0.0:
        sigma = 1e-4
    return np.full(len(flux), sigma, dtype=np.float64)


def normalize_lightcurve(df: pd.DataFrame, normalize_flux: bool = True) -> pd.DataFrame:
    """Clean NaNs/infs, sort by time, ensure flux_err, and median-normalize flux."""
    if "time" not in df.columns or "flux" not in df.columns:
        raise ValueError("Light curve data must contain 'time' and 'flux' columns.")

    time = pd.to_numeric(df["time"], errors="coerce").to_numpy(dtype=np.float64)
    flux = pd.to_numeric(df["flux"], errors="coerce").to_numpy(dtype=np.float64)

    has_err = "flux_err" in df.columns
    if has_err:
        flux_err = pd.to_numeric(df["flux_err"], errors="coerce").to_numpy(dtype=np.float64)
    else:
        flux_err = np.full(len(flux), np.nan, dtype=np.float64)

    valid = np.isfinite(time) & np.isfinite(flux)
    time = time[valid]
    flux = flux[valid]
    flux_err = flux_err[valid]

    if len(time) == 0:
        raise ValueError("Light curve contains no finite (time, flux) data points.")

    order = np.argsort(time, kind="mergesort")
    time = time[order]
    flux = flux[order]
    flux_err = flux_err[order]

    if normalize_flux:
        median_flux = float(np.nanmedian(flux))
        if not np.isfinite(median_flux) or median_flux == 0.0:
            raise ValueError("Cannot median-normalize light curve with zero or non-finite median flux.")
        flux = flux / median_flux
        flux_err = flux_err / abs(median_flux)

    err_valid = np.isfinite(flux_err) & (flux_err > 0.0)
    if not np.any(err_valid):
        flux_err = _estimate_flux_err(flux)
    elif not np.all(err_valid):
        fallback_err = float(np.nanmedian(flux_err[err_valid]))
        flux_err = np.where(err_valid, flux_err, fallback_err)

    out = pd.DataFrame(
        {
            "time": time.astype(np.float64),
            "flux": flux.astype(np.float64),
            "flux_err": flux_err.astype(np.float64),
        }
    )
    return out


def load_parquet(
    path_or_label: str | Path,
    cache_dir: Path = CACHE_DIR,
    normalize: bool = True,
) -> pd.DataFrame:
    """Load a light curve from a local Parquet file or cache label."""
    candidate = Path(path_or_label)
    if not candidate.exists():
        # Try exact stem inside cache_dir, then sanitized label
        direct_cache = Path(cache_dir) / f"{path_or_label}.parquet"
        sanitized_cache = get_cache_path(str(path_or_label), cache_dir=cache_dir)
        if direct_cache.exists():
            candidate = direct_cache
        elif sanitized_cache.exists():
            candidate = sanitized_cache
        else:
            raise FileNotFoundError(
                f"Parquet light curve not found for '{path_or_label}' in {cache_dir}."
            )

    df = pd.read_parquet(candidate)
    if normalize:
        df = normalize_lightcurve(df, normalize_flux=True)
    else:
        for col in STANDARD_COLUMNS:
            if col not in df.columns and col == "flux_err":
                df["flux_err"] = _estimate_flux_err(df["flux"].to_numpy(dtype=np.float64))
        df = df[list(STANDARD_COLUMNS)].copy()

    df.attrs["source"] = "parquet"
    df.attrs["path"] = str(candidate)
    df.attrs["label"] = candidate.stem
    return df


def _resolve_csv_columns(columns: Iterable[str]) -> dict[str, str]:
    """Map case-insensitive CSV column names to standard KYBER names."""
    normalized = {col.strip().lower(): col for col in columns}

    time_aliases = ("time", "bjd", "btjd", "bkjd", "t", "mjd")
    flux_aliases = ("flux", "pdcsap_flux", "sap_flux", "rel_flux", "relative_flux")
    err_aliases = ("flux_err", "pdcsap_flux_err", "sap_flux_err", "err", "error", "sigma")

    mapping: dict[str, str] = {}
    for alias in time_aliases:
        if alias in normalized:
            mapping[normalized[alias]] = "time"
            break
    for alias in flux_aliases:
        if alias in normalized:
            mapping[normalized[alias]] = "flux"
            break
    for alias in err_aliases:
        if alias in normalized:
            mapping[normalized[alias]] = "flux_err"
            break

    if "time" not in mapping.values() or "flux" not in mapping.values():
        raise ValueError(
            "CSV must include 'time' and 'flux' columns (optional 'flux_err'). "
            f"Found columns: {list(columns)}"
        )
    return mapping


def load_csv(
    source: str | Path | IO[bytes] | IO[str],
    normalize: bool = True,
) -> pd.DataFrame:
    """Load a light curve from a CSV file path or uploaded file-like stream."""
    if hasattr(source, "seek"):
        source.seek(0)
    raw_df = pd.read_csv(source)
    col_map = _resolve_csv_columns(raw_df.columns)
    renamed = raw_df.rename(columns=col_map)
    selected_cols = [c for c in STANDARD_COLUMNS if c in renamed.columns]
    df = normalize_lightcurve(renamed[selected_cols], normalize_flux=normalize)
    df.attrs["source"] = "csv"
    if isinstance(source, (str, Path)):
        df.attrs["path"] = str(source)
        df.attrs["label"] = Path(source).stem
    else:
        df.attrs["label"] = getattr(source, "name", "uploaded_csv")
    return df


def _search_mast_lightcurves(
    target: str,
    mission: str | tuple[str, ...] | None = None,
):
    """Search MAST with mission-aware author/exptime preferences and clean fallbacks."""
    import lightkurve as lk

    if mission is None:
        missions_to_try: tuple[str, ...] = ("Kepler", "K2", "TESS")
        res = lk.search_lightcurve(target, mission=missions_to_try)
        if len(res) == 0:
            res = lk.search_lightcurve(target)
        return res

    mission_norm = mission.strip().lower() if isinstance(mission, str) else ""
    if mission_norm == "tess":
        for kwargs in (
            {"mission": "TESS", "author": "SPOC", "exptime": 120},
            {"mission": "TESS", "author": "SPOC"},
            {"mission": "TESS", "author": "TESS-SPOC"},
            {"mission": "TESS"},
        ):
            res = lk.search_lightcurve(target, **kwargs)
            if len(res) > 0:
                return res
    elif mission_norm == "kepler":
        for kwargs in (
            {"mission": "Kepler", "author": "Kepler", "exptime": "long"},
            {"mission": "Kepler", "author": "Kepler"},
            {"mission": "Kepler"},
        ):
            res = lk.search_lightcurve(target, **kwargs)
            if len(res) > 0:
                return res
    elif mission_norm == "k2":
        for kwargs in (
            {"mission": "K2", "author": "K2", "exptime": "long"},
            {"mission": "K2", "author": "EVEREST"},
            {"mission": "K2"},
        ):
            res = lk.search_lightcurve(target, **kwargs)
            if len(res) > 0:
                return res

    return lk.search_lightcurve(target, mission=mission)


def load_from_mast(
    target: str,
    mission: str | tuple[str, ...] | None = None,
    max_cadences: int = 4,
    label: str | None = None,
    cache_dir: Path = CACHE_DIR,
    use_cache: bool = True,
    flux_column: str = "pdcsap_flux",
) -> pd.DataFrame:
    """Fetch a light curve from NASA MAST via lightkurve, stitch, normalize, and cache to Parquet."""
    cache_label = label or target
    cache_path = get_cache_path(cache_label, cache_dir=cache_dir)

    if use_cache and cache_path.exists():
        logger.info("Loading cached light curve for %s from %s", cache_label, cache_path)
        return load_parquet(cache_path, cache_dir=cache_dir, normalize=True)

    search_res = _search_mast_lightcurves(target, mission=mission)
    if len(search_res) == 0:
        raise ValueError(f"No light curves found on MAST for target='{target}' (mission={mission}).")

    subset = search_res[:max_cadences]
    try:
        lc_collection = subset.download_all(flux_column=flux_column)
    except Exception:
        lc_collection = subset.download_all()

    if lc_collection is None or len(lc_collection) == 0:
        raise RuntimeError(f"MAST download returned empty collection for target='{target}'.")

    normalized_lcs = []
    for lc in lc_collection:
        clean_lc = lc.remove_nans()
        if len(clean_lc) == 0:
            continue
        med = float(np.nanmedian(_to_float_array(clean_lc.flux)))
        if np.isfinite(med) and med != 0.0:
            clean_lc = clean_lc / med
        normalized_lcs.append(clean_lc)

    if not normalized_lcs:
        raise ValueError(f"All downloaded cadences for '{target}' were empty after NaN removal.")

    if len(normalized_lcs) == 1:
        stitched = normalized_lcs[0]
    else:
        import lightkurve as lk

        stitched = lk.LightCurveCollection(normalized_lcs).stitch(
            corrector_func=lambda lc_item: lc_item
        )

    stitched = stitched.remove_nans()

    time = _to_float_array(stitched.time)
    flux = _to_float_array(stitched.flux)
    if getattr(stitched, "flux_err", None) is not None:
        flux_err = _to_float_array(stitched.flux_err)
    else:
        flux_err = np.full(len(flux), np.nan, dtype=np.float64)

    df = normalize_lightcurve(
        pd.DataFrame({"time": time, "flux": flux, "flux_err": flux_err}),
        normalize_flux=True,
    )

    cache_path.parent.mkdir(parents=True, exist_ok=True)
    df.to_parquet(cache_path, index=False)

    df.attrs["source"] = "mast"
    df.attrs["target"] = target
    df.attrs["mission"] = mission
    df.attrs["label"] = cache_label
    df.attrs["path"] = str(cache_path)
    return df


def load_lightcurve(
    source: str | Path | IO[bytes] | IO[str],
    mission: str | tuple[str, ...] | None = None,
    max_cadences: int = 4,
    label: str | None = None,
    cache_dir: Path = CACHE_DIR,
    use_cache: bool = True,
) -> pd.DataFrame:
    """Unified loader for local Parquet cache, CSV uploads, or live NASA MAST targets."""
    if not isinstance(source, (str, Path)):
        return load_csv(source, normalize=True)

    source_str = str(source)
    source_path = Path(source_str)

    if source_str.lower().endswith(".csv") or (source_path.exists() and source_path.suffix.lower() == ".csv"):
        return load_csv(source_path, normalize=True)

    if source_str.lower().endswith(".parquet") or (
        source_path.exists() and source_path.suffix.lower() == ".parquet"
    ):
        return load_parquet(source_path, cache_dir=cache_dir, normalize=True)

    if use_cache:
        cache_key = label or source_str
        for candidate in (Path(cache_dir) / f"{cache_key}.parquet", get_cache_path(cache_key, cache_dir)):
            if candidate.exists():
                return load_parquet(candidate, cache_dir=cache_dir, normalize=True)

    return load_from_mast(
        target=source_str,
        mission=mission,
        max_cadences=max_cadences,
        label=label or source_str,
        cache_dir=cache_dir,
        use_cache=use_cache,
    )
