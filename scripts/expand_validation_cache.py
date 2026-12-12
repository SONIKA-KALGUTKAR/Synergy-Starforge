"""Download and cache ~75-90 unseen Kepler and TESS light curves for validation."""

from __future__ import annotations

import logging
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import requests

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from kyber.ingest import DATA_DIR, _search_mast_lightcurves, _to_float_array, normalize_lightcurve

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger(__name__)

VALIDATION_DIR = DATA_DIR / "cache" / "validation"
MANIFEST_PATH = VALIDATION_DIR / "manifest.csv"
KOI_CSV_PATH = DATA_DIR / "koi_cumulative.csv"
TOI_CSV_PATH = DATA_DIR / "toi_cumulative.csv"

EXCLUDED_KEPIDS = {11904151, 11442793, 1026032, 2306740}
EXCLUDED_TIDS = {150428135}


def _load_koi_catalog() -> pd.DataFrame:
    """Load KOI cumulative table (astroquery first, local CSV fallback)."""
    cols = (
        "kepid,kepoi_name,koi_disposition,koi_period,koi_time0bk,"
        "koi_depth,koi_duration,koi_model_snr,koi_srho,"
        "koi_fpflag_nt,koi_fpflag_ss,koi_fpflag_co,koi_fpflag_ec"
    )
    try:
        from astroquery.ipac.nexsci.nasa_exoplanet_archive import NasaExoplanetArchive

        logger.info("Querying NASA Exoplanet Archive cumulative table...")
        tab = NasaExoplanetArchive.query_criteria(table="cumulative", select=cols)
        df = tab.to_pandas()
        df.columns = [c.lower() for c in df.columns]
        return df
    except Exception as exc:
        logger.warning("NEA cumulative query unavailable (%s); using local %s", exc, KOI_CSV_PATH)
        return pd.read_csv(KOI_CSV_PATH)


def _load_toi_catalog() -> pd.DataFrame:
    """Load TESS TOI catalog (astroquery first, ExoFOP/local CSV fallback)."""
    try:
        from astroquery.ipac.nexsci.nasa_exoplanet_archive import NasaExoplanetArchive

        logger.info("Querying NASA Exoplanet Archive TOI table...")
        tab = NasaExoplanetArchive.query_criteria(
            table="toi",
            select="toi,tid,tfopwg_disp,pl_orbper,pl_tranmid,pl_trandurh,pl_trandep",
        )
        df = tab.to_pandas()
        df.columns = [c.lower() for c in df.columns]
        return df.rename(
            columns={
                "tid": "tic_id",
                "tfopwg_disp": "disp",
                "pl_orbper": "period_days",
                "pl_tranmid": "epoch_bjd",
                "pl_trandurh": "duration_hr",
                "pl_trandep": "depth_ppm",
            }
        )
    except Exception as exc:
        logger.warning("NEA TOI query unavailable (%s); checking ExoFOP/local TOI CSV", exc)
        if not TOI_CSV_PATH.exists():
            r = requests.get(
                "https://exofop.ipac.caltech.edu/tess/download_toi.php?sort=toi&output=csv",
                timeout=60,
            )
            r.raise_for_status()
            TOI_CSV_PATH.write_text(r.text, encoding="utf-8")
        raw = pd.read_csv(TOI_CSV_PATH)
        return raw.rename(
            columns={
                "TIC ID": "tic_id",
                "TOI": "toi",
                "TFOPWG Disposition": "disp",
                "Period (days)": "period_days",
                "Epoch (BJD)": "epoch_bjd",
                "Duration (hours)": "duration_hr",
                "Depth (ppm)": "depth_ppm",
            }
        )


def _bin_lightcurve_df(df: pd.DataFrame, bin_minutes: float = 12.0) -> pd.DataFrame:
    """Bin dense TESS light curves to ~12 min cadence when > 15,000 points."""
    time = df["time"].to_numpy(dtype=np.float64)
    flux = df["flux"].to_numpy(dtype=np.float64)
    flux_err = df["flux_err"].to_numpy(dtype=np.float64)

    bin_days = float(bin_minutes) / 1440.0
    bin_idx = np.floor((time - time[0]) / bin_days).astype(np.int64)
    _, inverse = np.unique(bin_idx, return_inverse=True)

    w = 1.0 / np.maximum(flux_err, 1e-6) ** 2
    w_sum = np.bincount(inverse, weights=w)
    t_b = np.bincount(inverse, weights=time * w) / w_sum
    f_b = np.bincount(inverse, weights=flux * w) / w_sum
    fe_b = np.sqrt(1.0 / np.maximum(w_sum, 1e-12))

    return normalize_lightcurve(
        pd.DataFrame({"time": t_b, "flux": f_b, "flux_err": fe_b}),
        normalize_flux=True,
    )


def _fetch_and_save_lightcurve(
    target_query: str,
    mission: str,
    max_cadences: int,
    dest_path: Path,
    bin_if_over: int | None = None,
) -> pd.DataFrame | None:
    """Fetch up to ``max_cadences`` quarters/sectors via lightkurve, clean, normalize, and save Parquet."""
    if dest_path.exists():
        df = pd.read_parquet(dest_path)
        if len(df) >= 200:
            return df

    import lightkurve as lk

    search_res = _search_mast_lightcurves(target_query, mission=mission)
    if len(search_res) == 0:
        return None

    subset = search_res[:max_cadences]
    try:
        lc_collection = subset.download_all(flux_column="pdcsap_flux")
    except Exception:
        lc_collection = subset.download_all()

    if lc_collection is None or len(lc_collection) == 0:
        return None

    norm_lcs = []
    for lc in lc_collection:
        clean_lc = lc.remove_nans()
        if len(clean_lc) == 0:
            continue
        med = float(np.nanmedian(_to_float_array(clean_lc.flux)))
        if np.isfinite(med) and med != 0.0:
            clean_lc = clean_lc / med
        norm_lcs.append(clean_lc)

    if not norm_lcs:
        return None

    if len(norm_lcs) == 1:
        stitched = norm_lcs[0]
    else:
        stitched = lk.LightCurveCollection(norm_lcs).stitch(corrector_func=lambda x: x)

    stitched = stitched.remove_nans()
    time = _to_float_array(stitched.time)
    flux = _to_float_array(stitched.flux)
    flux_err = (
        _to_float_array(stitched.flux_err)
        if getattr(stitched, "flux_err", None) is not None
        else np.full(len(flux), np.nan, dtype=np.float64)
    )

    df = normalize_lightcurve(
        pd.DataFrame({"time": time, "flux": flux, "flux_err": flux_err}),
        normalize_flux=True,
    )

    if bin_if_over is not None and len(df) > bin_if_over:
        df = _bin_lightcurve_df(df, bin_minutes=12.0)

    if len(df) < 200:
        return None

    dest_path.parent.mkdir(parents=True, exist_ok=True)
    df.to_parquet(dest_path, index=False)
    return df


def _select_kepler_candidates(koi_df: pd.DataFrame) -> list[dict[str, Any]]:
    """Build stratified candidate pools for Group A (Confirmed) and Group B (False Positives)."""
    df = koi_df.copy()
    df = df[~df["kepid"].isin(EXCLUDED_KEPIDS)]
    df = df[
        df["koi_period"].between(0.7, 25.0)
        & df["koi_depth"].notna()
        & (df["koi_depth"] > 40.0)
        & df["koi_duration"].notna()
        & (df["koi_duration"] > 0.2)
    ].copy()

    selected: list[dict[str, Any]] = []
    used_kepids: set[int] = set()

    # Group A: Confirmed Kepler Planets across 3 depth regimes
    conf = df[df["koi_disposition"] == "CONFIRMED"].copy()
    group_a_bins = [
        ("confirmed_super_earth", conf[conf["koi_depth"] < 500.0], 10, 18),
        ("confirmed_neptune", conf[(conf["koi_depth"] >= 500.0) & (conf["koi_depth"] <= 2500.0)], 10, 18),
        ("confirmed_jupiter", conf[conf["koi_depth"] > 2500.0], 9, 16),
    ]
    for cat, sub, target_n, pool_n in group_a_bins:
        sub_u = sub.drop_duplicates(subset=["kepid"]).sample(
            n=min(pool_n, len(sub.drop_duplicates(subset=["kepid"]))),
            random_state=42,
        )
        added = 0
        for _, row in sub_u.iterrows():
            kepid = int(row["kepid"])
            if kepid in used_kepids:
                continue
            used_kepids.add(kepid)
            selected.append(
                {
                    "target_id": f"KIC_{kepid}",
                    "query": f"KIC {kepid}",
                    "mission": "Kepler",
                    "star_id": f"KIC_{kepid}",
                    "label": 1,
                    "fp_category": cat,
                    "known_period": float(row["koi_period"]),
                    "known_t0": float(row["koi_time0bk"]),
                    "known_duration_hr": float(row["koi_duration"]),
                    "known_depth_ppm": float(row["koi_depth"]),
                    "_quota_group": f"A_{cat}",
                    "_quota_max": target_n,
                }
            )
            added += 1

    # Group B: Kepler False Positives across 3 FP regimes
    fp = df[df["koi_disposition"] == "FALSE POSITIVE"].copy()
    fp_eb = fp[fp["koi_fpflag_ss"] == 1]
    fp_co = fp[((fp["koi_fpflag_co"] == 1) | (fp["koi_fpflag_ec"] == 1)) & (fp["koi_fpflag_ss"] == 0)]
    fp_nt = fp[(fp["koi_fpflag_nt"] == 1) & (fp["koi_fpflag_ss"] == 0)]

    group_b_bins = [
        ("fp_eb", fp_eb, 12, 22),
        ("fp_centroid_ephem", fp_co, 8, 16),
        ("fp_non_transit", fp_nt, 8, 16),
    ]
    for cat, sub, target_n, pool_n in group_b_bins:
        sub_u = sub.drop_duplicates(subset=["kepid"]).sample(
            n=min(pool_n, len(sub.drop_duplicates(subset=["kepid"]))),
            random_state=42,
        )
        for _, row in sub_u.iterrows():
            kepid = int(row["kepid"])
            if kepid in used_kepids:
                continue
            used_kepids.add(kepid)
            selected.append(
                {
                    "target_id": f"KIC_{kepid}",
                    "query": f"KIC {kepid}",
                    "mission": "Kepler",
                    "star_id": f"KIC_{kepid}",
                    "label": 0,
                    "fp_category": cat,
                    "known_period": float(row["koi_period"]),
                    "known_t0": float(row["koi_time0bk"]),
                    "known_duration_hr": float(row["koi_duration"]),
                    "known_depth_ppm": float(row["koi_depth"]),
                    "_quota_group": f"B_{cat}",
                    "_quota_max": target_n,
                }
            )

    return selected


def _select_tess_candidates(toi_df: pd.DataFrame) -> list[dict[str, Any]]:
    """Build stratified candidate pool for Group C (TESS CP/KP vs FP/FA)."""
    df = toi_df.copy()
    df["tic_id"] = pd.to_numeric(df["tic_id"], errors="coerce")
    df["period_days"] = pd.to_numeric(df["period_days"], errors="coerce")
    df["epoch_bjd"] = pd.to_numeric(df["epoch_bjd"], errors="coerce")
    df["duration_hr"] = pd.to_numeric(df["duration_hr"], errors="coerce")
    df["depth_ppm"] = pd.to_numeric(df["depth_ppm"], errors="coerce")

    df = df[
        df["tic_id"].notna()
        & (~df["tic_id"].isin(EXCLUDED_TIDS))
        & df["period_days"].between(0.7, 12.0)
        & df["depth_ppm"].notna()
        & (df["depth_ppm"] > 100.0)
        & df["duration_hr"].notna()
        & (df["duration_hr"] > 0.2)
    ].copy()

    selected: list[dict[str, Any]] = []
    used_tids: set[int] = set()

    tess_pos = df[df["disp"].isin(["CP", "KP"])].drop_duplicates(subset=["tic_id"]).sample(
        n=min(30, len(df[df["disp"].isin(["CP", "KP"])].drop_duplicates(subset=["tic_id"]))),
        random_state=42,
    )
    tess_fp = df[df["disp"].isin(["FP", "FA"])].drop_duplicates(subset=["tic_id"]).sample(
        n=min(30, len(df[df["disp"].isin(["FP", "FA"])].drop_duplicates(subset=["tic_id"]))),
        random_state=42,
    )

    for cat, sub, lbl, target_n in [
        ("tess_planet", tess_pos, 1, 14),
        ("tess_fp", tess_fp, 0, 14),
    ]:
        for _, row in sub.iterrows():
            tid = int(row["tic_id"])
            if tid in used_tids:
                continue
            used_tids.add(tid)
            epoch_val = float(row["epoch_bjd"]) if np.isfinite(row["epoch_bjd"]) else 0.0
            t0_btjd = epoch_val - 2457000.0 if epoch_val > 2400000.0 else epoch_val
            selected.append(
                {
                    "target_id": f"TIC_{tid}",
                    "query": f"TIC {tid}",
                    "mission": "TESS",
                    "star_id": f"TIC_{tid}",
                    "label": lbl,
                    "fp_category": cat,
                    "known_period": float(row["period_days"]),
                    "known_t0": float(t0_btjd),
                    "known_duration_hr": float(row["duration_hr"]),
                    "known_depth_ppm": float(row["depth_ppm"]),
                    "_quota_group": f"C_{cat}",
                    "_quota_max": target_n,
                }
            )

    return selected


def main() -> None:
    """Download and cache ~84 Kepler and TESS light curves and write manifest.csv."""
    VALIDATION_DIR.mkdir(parents=True, exist_ok=True)
    koi_df = _load_koi_catalog()
    toi_df = _load_toi_catalog()

    pool = _select_kepler_candidates(koi_df) + _select_tess_candidates(toi_df)
    quota_counts: dict[str, int] = {}
    manifest_rows: list[dict[str, Any]] = []

    for item in pool:
        q_grp = item["_quota_group"]
        q_max = item["_quota_max"]
        if quota_counts.get(q_grp, 0) >= q_max:
            continue

        target_id = item["target_id"]
        mission = item["mission"]
        dest_path = VALIDATION_DIR / f"{target_id}.parquet"
        max_cad = 2 if mission == "Kepler" else 1
        bin_thresh = 15000 if mission == "TESS" else None

        try:
            df_lc = _fetch_and_save_lightcurve(
                target_query=item["query"],
                mission=mission,
                max_cadences=max_cad,
                dest_path=dest_path,
                bin_if_over=bin_thresh,
            )
            if df_lc is None:
                logger.info("Skipped %s (%s): no usable light curve.", target_id, q_grp)
                continue

            quota_counts[q_grp] = quota_counts.get(q_grp, 0) + 1
            rel_path = dest_path.relative_to(PROJECT_ROOT).as_posix()
            manifest_rows.append(
                {
                    "target_id": target_id,
                    "mission": mission,
                    "star_id": item["star_id"],
                    "label": item["label"],
                    "fp_category": item["fp_category"],
                    "known_period": item["known_period"],
                    "known_t0": item["known_t0"],
                    "known_duration_hr": item["known_duration_hr"],
                    "known_depth_ppm": item["known_depth_ppm"],
                    "parquet_path": rel_path,
                }
            )
            logger.info(
                "Cached [%s %d/%d] %s (%s, %d pts)",
                q_grp,
                quota_counts[q_grp],
                q_max,
                target_id,
                mission,
                len(df_lc),
            )
        except Exception as exc:
            logger.warning("MAST error for %s (%s): %s — skipping.", target_id, mission, exc)
            continue

    manifest_df = pd.DataFrame(manifest_rows)
    manifest_df.to_csv(MANIFEST_PATH, index=False)
    logger.info(
        "Validation cache complete: %d light curves saved to %s",
        len(manifest_df),
        MANIFEST_PATH,
    )
    if len(manifest_df) > 0:
        logger.info("Breakdown:\n%s", manifest_df.groupby(["mission", "fp_category", "label"]).size())


if __name__ == "__main__":
    main()
