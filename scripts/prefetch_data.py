"""Prefetch benchmark light curves and the NASA Exoplanet Archive KOI table."""

from __future__ import annotations

import logging
import sys
from pathlib import Path

import pandas as pd

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from kyber.ingest import CACHE_DIR, DATA_DIR, get_cache_path, load_from_mast

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger(__name__)

BENCHMARK_TARGETS = [
    {
        "label": "Kepler-10",
        "target": "Kepler-10",
        "mission": "Kepler",
        "description": "Kepler faint super-Earth benchmark",
    },
    {
        "label": "Kepler-90",
        "target": "Kepler-90",
        "mission": "Kepler",
        "description": "Kepler multi-planet system benchmark",
    },
    {
        "label": "TOI-700",
        "target": "TIC 150428135",
        "mission": "TESS",
        "description": "TESS cross-mission benchmark",
    },
    {
        "label": "EB-Impostor-1",
        "target": "KIC 1026032",
        "mission": "Kepler",
        "description": "Kepler eclipsing binary false positive",
    },
    {
        "label": "EB-Impostor-2",
        "target": "KIC 2306740",
        "mission": "Kepler",
        "description": "Kepler eclipsing binary false positive",
    },
]

KOI_COLUMNS = [
    "kepid",
    "kepoi_name",
    "koi_disposition",
    "koi_period",
    "koi_time0bk",
    "koi_depth",
    "koi_duration",
    "koi_model_snr",
    "koi_srho",
    "koi_fpflag_nt",
    "koi_fpflag_ss",
    "koi_fpflag_co",
    "koi_fpflag_ec",
]


def prefetch_light_curves(max_cadences: int = 4, force: bool = False) -> list[Path]:
    """Download, stitch, clean, and cache all benchmark star light curves."""
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    saved_paths: list[Path] = []

    for entry in BENCHMARK_TARGETS:
        label = entry["label"]
        target = entry["target"]
        mission = entry["mission"]
        cache_path = get_cache_path(label, cache_dir=CACHE_DIR)

        logger.info(
            "Fetching %s (%s, %s) -> %s",
            label,
            target,
            mission,
            cache_path,
        )
        df = load_from_mast(
            target=target,
            mission=mission,
            max_cadences=max_cadences,
            label=label,
            cache_dir=CACHE_DIR,
            use_cache=not force,
        )
        logger.info(
            "Cached %s: %d rows, time=[%.2f, %.2f], median_flux=%.6f",
            label,
            len(df),
            df["time"].min(),
            df["time"].max(),
            df["flux"].median(),
        )
        saved_paths.append(cache_path)

    return saved_paths


def prefetch_koi_table(output_path: Path | None = None, force: bool = False) -> Path:
    """Download the NASA Exoplanet Archive KOI cumulative table to CSV."""
    dest = output_path or (DATA_DIR / "koi_cumulative.csv")
    dest.parent.mkdir(parents=True, exist_ok=True)

    if dest.exists() and not force:
        logger.info("KOI cumulative table already exists at %s", dest)
        return dest

    select_clause = ",".join(KOI_COLUMNS)
    df: pd.DataFrame | None = None

    try:
        from astroquery.ipac.nexsci.nasa_exoplanet_archive import NasaExoplanetArchive

        logger.info("Querying NASA Exoplanet Archive (cumulative KOI table) via astroquery...")
        table = NasaExoplanetArchive.query_criteria(
            table="cumulative",
            select=select_clause,
        )
        df = table.to_pandas()
    except Exception as exc:
        logger.warning("astroquery KOI query failed (%s); falling back to direct TAP CSV query.", exc)
        tap_url = (
            "https://exoplanetarchive.ipac.caltech.edu/TAP/sync"
            f"?query=select+{select_clause}+from+cumulative&format=csv"
        )
        df = pd.read_csv(tap_url)

    # Normalize column order and casing
    df.columns = [c.lower() for c in df.columns]
    df = df[KOI_COLUMNS]
    df.to_csv(dest, index=False)
    logger.info("Saved KOI cumulative table (%d rows) to %s", len(df), dest)
    return dest


def main() -> None:
    """Run all offline data prefetch tasks."""
    saved_lcs = prefetch_light_curves(max_cadences=4, force=False)
    koi_path = prefetch_koi_table(force=False)
    logger.info("Prefetch complete: %d light curves + %s", len(saved_lcs), koi_path)


if __name__ == "__main__":
    main()
