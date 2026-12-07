"""Shared evaluation runtime, strict metrics, and release gate primitives for Memex v0.67."""
from __future__ import annotations

from .gates import DEFAULT_GATE_THRESHOLDS, evaluate_release_gates
from .metrics import (
    clopper_pearson_upper_95,
    cluster_bootstrap_ci,
    percentile_nearest_rank,
    score_acceptance,
    score_split_strict,
    summarize_rounds,
)
from .runtime import (
    RuntimeIdentityError,
    RuntimeSpec,
    compute_runtime_sha256,
    load_runtime_manifest,
    materialize_store_for_runtime,
    run_mcp,
    verify_runtime,
)

__all__ = [
    "DEFAULT_GATE_THRESHOLDS",
    "RuntimeIdentityError",
    "RuntimeSpec",
    "clopper_pearson_upper_95",
    "cluster_bootstrap_ci",
    "compute_runtime_sha256",
    "evaluate_release_gates",
    "load_runtime_manifest",
    "materialize_store_for_runtime",
    "percentile_nearest_rank",
    "run_mcp",
    "score_acceptance",
    "score_split_strict",
    "summarize_rounds",
    "verify_runtime",
]
