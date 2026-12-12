"""Prefetch NASA Exoplanet Archive tables once into web/public/data/archive_snapshot.json.

All browser visualisations read ONLY the local cached snapshot at demo time
for 100% offline operation.
"""
from __future__ import annotations

import datetime as dt
import json
from pathlib import Path
from typing import Any

import pandas as pd
import requests

PROJECT_ROOT = Path(__file__).resolve().parent.parent
OUT_PATH = PROJECT_ROOT / "web" / "public" / "data" / "archive_snapshot.json"
TAP_URL = "https://exoplanetarchive.ipac.caltech.edu/TAP/sync"

SOLAR_SYSTEM_REFS = [
    {"pl_name": "Mercury", "pl_orbper": 87.97, "pl_rade": 0.383, "pl_bmasse": 0.055},
    {"pl_name": "Venus", "pl_orbper": 224.70, "pl_rade": 0.949, "pl_bmasse": 0.815},
    {"pl_name": "Earth", "pl_orbper": 365.25, "pl_rade": 1.000, "pl_bmasse": 1.000},
    {"pl_name": "Mars", "pl_orbper": 686.98, "pl_rade": 0.532, "pl_bmasse": 0.107},
    {"pl_name": "Jupiter", "pl_orbper": 4332.59, "pl_rade": 11.209, "pl_bmasse": 317.83},
    {"pl_name": "Saturn", "pl_orbper": 10759.22, "pl_rade": 9.449, "pl_bmasse": 95.16},
    {"pl_name": "Uranus", "pl_orbper": 30688.5, "pl_rade": 4.007, "pl_bmasse": 14.54},
    {"pl_name": "Neptune", "pl_orbper": 60182.0, "pl_rade": 3.883, "pl_bmasse": 17.15},
]


def _query_tap(adql: str, timeout: int = 45) -> list[dict[str, Any]]:
    resp = requests.get(TAP_URL, params={"query": adql, "format": "json"}, timeout=timeout)
    resp.raise_for_status()
    data = resp.json()
    if not isinstance(data, list):
        raise ValueError(f"Unexpected TAP response type: {type(data)}")
    return data


def _round_num(v: Any, digits: int = 4) -> float | None:
    try:
        if v is None or pd.isna(v):
            return None
        return round(float(v), digits)
    except Exception:
        return None


def main() -> None:
    print("Querying NASA Exoplanet Archive TAP pscomppars (confirmed planets)...")
    ps_rows = _query_tap(
        "select pl_name,hostname,discoverymethod,disc_year,pl_rade,pl_bmasse,pl_orbper from pscomppars"
    )
    confirmed: list[dict[str, Any]] = []
    for r in ps_rows:
        confirmed.append({
            "pl_name": r.get("pl_name"),
            "hostname": r.get("hostname"),
            "discoverymethod": r.get("discoverymethod") or "Other",
            "disc_year": int(r["disc_year"]) if r.get("disc_year") is not None else None,
            "pl_rade": _round_num(r.get("pl_rade"), 3),
            "pl_bmasse": _round_num(r.get("pl_bmasse"), 4),
            "pl_orbper": _round_num(r.get("pl_orbper"), 5),
        })
    print(f"Fetched {len(confirmed)} confirmed planets from pscomppars.")

    print("Querying NASA Exoplanet Archive TAP TOI & KOI candidate tables...")
    toi_rows_raw = _query_tap(
        "select toi,tid,tfopwg_disp,pl_orbper,pl_rade from toi where pl_orbper > 0 and pl_rade > 0"
    )
    toi_candidates = [
        {
            "id": f"TOI {r.get('toi')}",
            "tic_id": r.get("tid"),
            "mission": "TESS",
            "disp": r.get("tfopwg_disp") or "PC",
            "period": _round_num(r.get("pl_orbper"), 4),
            "radius": _round_num(r.get("pl_rade"), 3),
        }
        for r in toi_rows_raw
    ]
    print(f"Fetched {len(toi_candidates)} TOI rows.")

    koi_rows_raw = _query_tap(
        "select kepoi_name,kepid,koi_disposition,koi_period,koi_prad from cumulative where koi_period > 0 and koi_prad > 0"
    )
    koi_candidates = [
        {
            "id": r.get("kepoi_name"),
            "kepid": r.get("kepid"),
            "mission": "Kepler",
            "disp": r.get("koi_disposition") or "CANDIDATE",
            "period": _round_num(r.get("koi_period"), 4),
            "radius": _round_num(r.get("koi_prad"), 3),
        }
        for r in koi_rows_raw
    ]
    print(f"Fetched {len(koi_candidates)} KOI rows.")

    # Compact downsampled candidate cloud for responsive client-side plotting (~2,500 KOIs + all TOIs)
    koi_df = pd.DataFrame(koi_candidates)
    if len(koi_df) > 2500:
        koi_df = koi_df.sample(n=2500, random_state=42)
    koi_sample = koi_df.to_dict(orient="records")

    payload = {
        "snapshot_date": dt.date.today().isoformat(),
        "source": "NASA Exoplanet Archive TAP (pscomppars, cumulative, toi)",
        "counts": {
            "confirmed": len(confirmed),
            "koi_total": len(koi_candidates),
            "koi_plotted": len(koi_sample),
            "toi_total": len(toi_candidates),
        },
        "confirmed": confirmed,
        "candidates": toi_candidates + koi_sample,
        "solar_system_refs": SOLAR_SYSTEM_REFS,
    }
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    size_mb = OUT_PATH.stat().st_size / (1024 * 1024)
    print(f"Wrote {OUT_PATH} ({size_mb:.2f} MB) | snapshot_date={payload['snapshot_date']}")


if __name__ == "__main__":
    main()
