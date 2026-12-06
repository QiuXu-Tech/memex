"""Shared evaluation runtime, strict metrics, and release gate primitives for Memex v0.67."""
from __future__ import annotations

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
    "RuntimeIdentityError",
    "RuntimeSpec",
    "compute_runtime_sha256",
    "load_runtime_manifest",
    "materialize_store_for_runtime",
    "run_mcp",
    "verify_runtime",
]
