"""End-to-end Adaption Labs pipeline for KYBER:
Stage 1: Adaptive Data Expansion & Reasoning Traces (datasets.adapt + evaluation + JSONL export)
Stage 2: Automated Recipe Search & Custom Model Training (autoscientist.recommend_hyperparams + create)
Stage 3: Customer-Owned Checkpoint Download (autoscientist.download)
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Any

from adaption import Adaption, APIStatusError
from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = PROJECT_ROOT / "data"
SEED_DATASET_ID = "737d820f-8cc6-454d-9aaf-a30e8d3fbd5d"
EVAL_REPORT_PATH = DATA_DIR / "adaption_eval_report.json"
ADAPTED_JSONL_PATH = DATA_DIR / "kyber_adapted_dataset.jsonl"
CHECKPOINT_PATH = DATA_DIR / "kyber-autoscientist-checkpoint.tgz"
PIPELINE_STATE_PATH = DATA_DIR / "adaption_pipeline_state.json"

KYBER_BLUEPRINT = (
    "You are KYBER, an exoplanet transit vetting astrophysicist. "
    "Evaluate each light-curve candidate strictly from measured physical observables and KYBER's 5 physics vetting gates: "
    "(1) Odd/Even depth mismatch sigma (<= 3.0 sigma), "
    "(2) Secondary Eclipse significance near phase 0.5 (<= 3.0 sigma circular / <= 4.5 sigma eccentric), "
    "(3) Kepler's 3rd Law duration ratio ([0.25, 1.65]), "
    "(4) V-vs-U trapezoid flat-bottom fraction (>= 0.25), and "
    "(5) Period Alias harmonic power ratio P/2, 2P, 3P (<= 1.05), alongside Pont beta red-noise inflation. "
    "Explicitly emphasize challenging regimes: underrepresented single-sector (~27-day) TESS transits, "
    "low-SNR planetary candidates, and subtle eclipsing-binary impostors. "
    "Provide clear step-by-step astrophysical reasoning traces leading to CONFIRMED PLANET or FALSE POSITIVE. "
    "Never reference or rely on NASA catalog disposition or false-positive flags (such as koi_fpflag_*)."
)


def _model_dump(obj: Any) -> Any:
    if hasattr(obj, "model_dump"):
        return obj.model_dump(mode="json")
    return obj


def _build_adapt_kwargs(*, estimate: bool, use_expand: bool = True) -> dict[str, Any]:
    kwargs: dict[str, Any] = {
        "column_mapping": {"prompt": "prompt", "completion": "completion"},
        "recipe_specification": {
            "recipes": {
                "prompt_rephrase": True,
                "reasoning_traces": True,
                "deduplication": True,
            }
        },
        "brand_controls": {
            "length": "concise",
            "blueprint": KYBER_BLUEPRINT,
        },
        "training_type": "instruction_dataset",
        "estimate": estimate,
    }
    if use_expand:
        # 30 seed rows + 820 similar + 180 domain = ~1,030 rows (>= 1,000 required for AutoScientist)
        kwargs["expand"] = {
            "similar_rows": 820,
            "domain_rows": 180,
            "general_rows": 0,
        }
    return kwargs


def _poll_dataset_ready(client: Adaption, dataset_id: str, timeout_sec: float = 3600.0) -> Any:
    start = time.monotonic()
    interval = 3.0
    while True:
        status = client.datasets.get_status(dataset_id)
        pct = status.progress.percent if status.progress and status.progress.percent is not None else None
        proc = status.progress.processed_rows if status.progress and status.progress.processed_rows is not None else None
        tot = status.progress.total_rows if status.progress and status.progress.total_rows is not None else status.row_count
        prog_str = f"progress={pct}% ({proc}/{tot})" if pct is not None else f"row_count={status.row_count}"
        print(f"  [dataset {dataset_id}] status={status.status} {prog_str}", flush=True)

        if status.status in {"succeeded", "completed"}:
            return status
        if status.status == "failed":
            msg = status.error_data.message if status.error_data else "unknown dataset error"
            raise RuntimeError(f"Dataset adaptation failed for {dataset_id}: {msg}")
        if time.monotonic() - start >= timeout_sec:
            raise TimeoutError(f"Timed out waiting for dataset {dataset_id} (last status={status.status})")
        time.sleep(interval)
        interval = min(interval * 1.5, 20.0)


def _poll_evaluation(client: Adaption, dataset_id: str, timeout_sec: float = 600.0) -> Any:
    start = time.monotonic()
    while True:
        ev = client.datasets.get_evaluation(dataset_id)
        print(f"  [evaluation {dataset_id}] status={ev.status}", flush=True)
        if ev.status in {"succeeded", "failed", "skipped"}:
            return ev
        if time.monotonic() - start >= timeout_sec:
            return ev
        time.sleep(5.0)


def _poll_autoscientist(client: Adaption, run_id: str, timeout_sec: float = 43200.0) -> Any:
    start = time.monotonic()
    interval = 10.0
    while True:
        run = client.autoscientist.get(run_id)
        print(
            f"  [autoscientist {run.id}] status={run.status} model={run.model} "
            f"iter={int(run.iterations_completed)}/{int(run.max_iterations)} "
            f"best_win_rate={run.best_win_rate}",
            flush=True,
        )
        if run.status in {"succeeded", "failed", "cancelled"}:
            return run
        if time.monotonic() - start >= timeout_sec:
            raise TimeoutError(f"Timed out waiting for AutoScientist run {run_id}")
        time.sleep(interval)
        interval = min(interval * 1.3, 30.0)


def _print_recommend_config(client: Adaption, dataset_id: str, augmentation_domain_rows: int = 0) -> None:
    try:
        rec_kwargs: dict[str, Any] = {"dataset_id": dataset_id}
        if augmentation_domain_rows > 0:
            rec_kwargs["augmentation_domain_rows"] = augmentation_domain_rows
        rec = client.autoscientist.recommend_hyperparams(**rec_kwargs)
        print("\n[Stage 2] Recommended AutoScientist Configuration:")
        print(f"  Base model:    {rec.model}")
        print(f"  Training type: {rec.hyperparams.training_type}")
        print(f"  Augmentation:  domain_rows={augmentation_domain_rows}")
        print(f"  Hyperparams:   {json.dumps(_model_dump(rec.hyperparams), indent=2)}")
    except APIStatusError as exc:
        print(f"\n[Stage 2] recommend_hyperparams preview unavailable for {dataset_id} ({exc.status_code}): {exc.message}")
        models_resp = client.autoscientist.list_models()
        model_ids = [f"{m.id} ({m.model_size}, {m.training_types})" for m in models_resp.models]
        print("  Available AutoScientist base models (0.8B-122B):")
        for item in model_ids:
            print(f"    - {item}")
        print("  Planned launch config: max_iterations=3, target_win_rate=0.75, idempotency_key='kyber-v1-run'")


def run_pipeline(dry_run: bool, confirm: bool, adapted_dataset_id_arg: str | None = None, run_id_arg: str | None = None) -> int:
    load_dotenv(PROJECT_ROOT / ".env")
    client = Adaption()

    seed_status = client.datasets.get_status(SEED_DATASET_ID)
    print(f"Seed dataset {SEED_DATASET_ID}: status={seed_status.status}, row_count={seed_status.row_count}")

    if adapted_dataset_id_arg:
        adapted_dataset_id = adapted_dataset_id_arg
        print(f"\n=== Stage 1: Resuming with Existing Adapted Dataset {adapted_dataset_id} ===")
        final_ds_status = _poll_dataset_ready(client, adapted_dataset_id)
        eval_resp = _poll_evaluation(client, adapted_dataset_id)
        if not EVAL_REPORT_PATH.exists():
            EVAL_REPORT_PATH.write_text(json.dumps(_model_dump(eval_resp), indent=2), encoding="utf-8")
        if not ADAPTED_JSONL_PATH.exists():
            with client.datasets.with_streaming_response.download(adapted_dataset_id, file_format="jsonl") as dl_resp:
                dl_resp.stream_to_file(ADAPTED_JSONL_PATH)
        n_jsonl_lines = sum(1 for _ in ADAPTED_JSONL_PATH.open("r", encoding="utf-8"))
        print(f"  Using {ADAPTED_JSONL_PATH} ({n_jsonl_lines} lines)")
    else:
        # Stage 1A: Credit estimate
        print("\n=== Stage 1: Adaptive Data Expansion & Reasoning Traces (Estimate) ===")
        use_expand = True
        try:
            est_resp = client.datasets.adapt(SEED_DATASET_ID, **_build_adapt_kwargs(estimate=True, use_expand=True))
        except APIStatusError as exc:
            print(f"Estimate with expand returned {exc.status_code} ({exc.message}); retrying estimate without expand...")
            use_expand = False
            est_resp = client.datasets.adapt(SEED_DATASET_ID, **_build_adapt_kwargs(estimate=True, use_expand=False))

        est_credits = float(est_resp.estimated_credits_consumed)
        est_minutes = float(est_resp.estimated_minutes)
        print(f"  estimate={est_resp.estimate}, use_expand={use_expand}")
        print(f"  estimated_credits_consumed={est_credits}")
        print(f"  estimated_minutes={est_minutes}")
        if est_resp.blueprint:
            print(f"  blueprint_chars={len(est_resp.blueprint)}")

        if dry_run:
            print("\n[--dry-run] Stopping before launching paid jobs.")
            _print_recommend_config(client, SEED_DATASET_ID)
            return 0

        if not confirm and est_credits > 100.0:
            print(
                f"\nEstimated credits ({est_credits}) exceed auto-approval threshold (100). "
                "Re-run with --confirm to execute.",
                file=sys.stderr,
            )
            return 2

        # Stage 1B: Launch adaptation
        print("\n=== Stage 1: Launching datasets.adapt(estimate=False) ===")
        adapt_resp = client.datasets.adapt(SEED_DATASET_ID, **_build_adapt_kwargs(estimate=False, use_expand=use_expand))
        adapted_dataset_id = adapt_resp.dataset_id or SEED_DATASET_ID
        print(f"  run_id={adapt_resp.run_id}, adapted_dataset_id={adapted_dataset_id}")

        final_ds_status = _poll_dataset_ready(client, adapted_dataset_id)
        print(f"  Adaptation finished: status={final_ds_status.status}, row_count={final_ds_status.row_count}")

        # Stage 1C: Evaluation report & adapted JSONL download
        print("\n=== Stage 1: Fetching Evaluation & Downloading Adapted JSONL ===")
        eval_resp = _poll_evaluation(client, adapted_dataset_id)
        eval_payload = _model_dump(eval_resp)
        EVAL_REPORT_PATH.write_text(json.dumps(eval_payload, indent=2), encoding="utf-8")
        print(f"  Saved evaluation report -> {EVAL_REPORT_PATH}")
        if eval_resp.quality:
            q = eval_resp.quality
            print(
                f"  Quality Before -> After: {q.score_before} ({q.grade_before}) -> "
                f"{q.score_after} ({q.grade_after}), improvement={q.improvement_percent}%"
            )

        with client.datasets.with_streaming_response.download(adapted_dataset_id, file_format="jsonl") as dl_resp:
            dl_resp.stream_to_file(ADAPTED_JSONL_PATH)
        n_jsonl_lines = sum(1 for _ in ADAPTED_JSONL_PATH.open("r", encoding="utf-8"))
        print(f"  Downloaded adapted rows -> {ADAPTED_JSONL_PATH} ({n_jsonl_lines} lines)")

    effective_rows = max(n_jsonl_lines, int(final_ds_status.row_count or 0))
    aug_domain_rows = max(0, 1050 - effective_rows) if effective_rows < 1000 else 0

    # Stage 2: Recommend hyperparams & launch AutoScientist
    print("\n=== Stage 2: AutoScientist Recipe Search & Custom Model Training ===")
    _print_recommend_config(client, adapted_dataset_id, augmentation_domain_rows=aug_domain_rows)

    create_kwargs: dict[str, Any] = {
        "dataset_id": adapted_dataset_id,
        "max_iterations": 3,
        "target_win_rate": 0.75,
        "idempotency_key": "kyber-v1-run",
    }
    if aug_domain_rows > 0:
        create_kwargs["augmentation_domain_rows"] = aug_domain_rows

    if run_id_arg:
        run = client.autoscientist.get(run_id_arg)
        print(
            f"  Resumed AutoScientist run: id={run.id}, status={run.status}, "
            f"model={run.model}, max_iterations={run.max_iterations}, target_win_rate={run.target_win_rate}"
        )
    else:
        run = client.autoscientist.create(**create_kwargs)
        print(
            f"  Launched AutoScientist run: id={run.id}, status={run.status}, "
            f"model={run.model}, max_iterations={run.max_iterations}, target_win_rate={run.target_win_rate}"
        )

    final_run = _poll_autoscientist(client, run.id)
    if final_run.status != "succeeded":
        raise RuntimeError(f"AutoScientist run {final_run.id} ended with status={final_run.status}: {final_run.error}")

    # Stage 3: Download customer-owned checkpoint
    print("\n=== Stage 3: Downloading Customer-Owned Checkpoint ===")
    if not final_run.download_available:
        raise RuntimeError(f"Run {final_run.id} succeeded but download_available is False.")

    with client.autoscientist.with_streaming_response.download(final_run.id) as ckpt_resp:
        ckpt_resp.stream_to_file(CHECKPOINT_PATH)
    ckpt_mb = CHECKPOINT_PATH.stat().st_size / (1024 * 1024)
    print(f"  Saved checkpoint archive -> {CHECKPOINT_PATH} ({ckpt_mb:.2f} MB)")

    state = {
        "seed_dataset_id": SEED_DATASET_ID,
        "adapted_dataset_id": adapted_dataset_id,
        "adapted_row_count": final_ds_status.row_count,
        "evaluation_quality": _model_dump(eval_resp.quality) if eval_resp.quality else None,
        "autoscientist_run_id": final_run.id,
        "resolved_base_model": final_run.model,
        "best_win_rate": final_run.best_win_rate,
        "best_hyperparams": _model_dump(final_run.best_hyperparams) if final_run.best_hyperparams else None,
        "checkpoint_path": str(CHECKPOINT_PATH),
    }
    PIPELINE_STATE_PATH.write_text(json.dumps(state, indent=2), encoding="utf-8")

    print("\n=== PIPELINE COMPLETE ===")
    print(f"  adapted_dataset_id:   {adapted_dataset_id}")
    if eval_resp.quality:
        q = eval_resp.quality
        print(f"  eval_before_after:    {q.score_before} ({q.grade_before}) -> {q.score_after} ({q.grade_after})")
    print(f"  autoscientist_run_id: {final_run.id}")
    print(f"  resolved_base_model:  {final_run.model}")
    print(f"  best_win_rate:        {final_run.best_win_rate}")
    print(f"  checkpoint_path:      {CHECKPOINT_PATH}")
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(description="Run KYBER x Adaption Labs end-to-end pipeline.")
    parser.add_argument("--dry-run", action="store_true", help="Run credit estimate and config inspection only.")
    parser.add_argument("--confirm", action="store_true", help="Execute full adaptation, AutoScientist training, and download.")
    parser.add_argument("--adapted-dataset-id", default=None, help="Resume Stage 2/3 from an already-adapted dataset ID.")
    parser.add_argument("--run-id", default=None, help="Resume polling/downloading an already-created AutoScientist run ID.")
    args = parser.parse_args()
    raise SystemExit(
        run_pipeline(
            dry_run=args.dry_run,
            confirm=args.confirm,
            adapted_dataset_id_arg=args.adapted_dataset_id,
            run_id_arg=args.run_id,
        )
    )


if __name__ == "__main__":
    main()
