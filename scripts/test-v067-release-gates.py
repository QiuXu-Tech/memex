#!/usr/bin/env python3
"""Fault-injection tests for scripts/check-v067-release-gates.py (T11)."""
from __future__ import annotations

import copy
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("check_gates", REPO_ROOT / "scripts" / "check-v067-release-gates.py")
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)
QA_TEST_SPEC = importlib.util.spec_from_file_location("test_qa", REPO_ROOT / "scripts" / "test-qa-manifest.py")
assert QA_TEST_SPEC and QA_TEST_SPEC.loader
QA_TEST = importlib.util.module_from_spec(QA_TEST_SPEC)
QA_TEST_SPEC.loader.exec_module(QA_TEST)


def make_cell(cell_id: str, source_mode: str, arm: str, runtime: str, p95: float, p99: float, concurrency: int = 1, offered: int = 1000, rss: float = 120.0) -> dict:
    return {
        "cellId": cell_id,
        "sourceMode": source_mode,
        "arm": arm,
        "runtime": runtime,
        "cacheState": "warm_process",
        "concurrency": concurrency,
        "rounds": 5,
        "offeredRequestsPerRound": offered,
        "candidateTop5Recall": 1.0,
        "clientElapsedMs": {"p50": p95 * 0.7, "p95": p95, "p99": p99},
        "osPeakRssMib": rss,
        "errorCount": 0,
        "perRound": [{"round": r, "offeredCount": offered, "completedOkCount": offered, "errorCount": 0} for r in range(5)],
    }


def write_green_fixtures(tmp: Path) -> dict[str, Path]:
    cand = {
        "runtimes": {
            "B66": {"commit": "3bbd1c3", "tree": "87c6571", "runtime_sha256": "sha_b66"},
            "M66": {"commit": "fcce7f2", "tree": "92fe4cc", "runtime_sha256": "sha_m66"},
            "C67": {"commit": "c67commit", "tree": "c67tree", "runtime_sha256": "sha_c67"},
        }
    }
    r1 = {
        "runtimes": {
            "B66": {"commit": "3bbd1c3", "runtime_sha256": "sha_b66"},
            "C67": {"commit": "c67commit", "runtime_sha256": "sha_c67"},
        },
        "arms": {
            "B66": {"splits": {"holdout": {"top5_recall": 0.7967, "latency_ms": {"p95": 8.5}}}},
            "C67_off": {"splits": {"holdout": {"top5_recall": 0.99, "latency_ms": {"p95": 9.0}}}},
            "C67_c2_full": {
                "splits": {
                    "holdout": {
                        "top5_recall": 1.0,
                        "exact_support_rate": 1.0,
                        "extra_wrong_count": 0,
                        "false_acceptance_count": 0,
                        "false_acceptance_rate": 0.0,
                        "latency_ms": {"p95": 10.2},
                    },
                    "scoped_contract": {"false_acceptance_count": 0, "error_or_timeout_count": 0},
                }
            },
        },
    }
    scale_10m = {
        "status": "completed",
        "runtimes": {
            "B66": {"commit": "3bbd1c3", "runtimeSha256": "sha_b66"},
            "C67": {"commit": "c67commit", "runtimeSha256": "sha_c67"},
        },
        "storeStatsByRuntime": {
            "shared-uniform:B66": {"sqliteIndexBytes": 160_000_000},
            "shared-uniform:C67": {"sqliteIndexBytes": 162_000_000},
        },
        "mutationsProtocol": {
            "byRuntime": {
                "B66": {"latencyMs": {"insert": {"p95": 1.2}}},
                "C67": {"latencyMs": {"insert": {"p95": 1.25}}},
            }
        },
        "cells": [
            make_cell("10m/shared-uniform/c1/warm_process/mcp", "shared-uniform", "B66", "B66", 120.0, 140.0),
            make_cell("10m/shared-uniform/c1/warm_process/mcp", "shared-uniform", "C67_off", "C67", 45.0, 55.0, rss=124.0),
            make_cell("10m/shared-uniform/c1/warm_process/mcp", "shared-uniform", "C67_on", "C67", 52.0, 62.0, rss=126.0),
            make_cell("10m/shared-zipf/c1/warm_process/mcp", "shared-zipf", "B66", "B66", 200.0, 240.0),
            make_cell("10m/shared-zipf/c1/warm_process/mcp", "shared-zipf", "C67_off", "C67", 60.0, 75.0),
            make_cell("10m/unique/c1/warm_process/mcp", "unique", "B66", "B66", 2.0, 3.0),
            make_cell("10m/unique/c1/warm_process/mcp", "unique", "C67_off", "C67", 2.2, 3.1),
            make_cell("10m/unscoped-default/c1/warm_process/mcp", "unscoped-default", "B66", "B66", 15.0, 18.0, offered=200),
            make_cell("10m/unscoped-default/c1/warm_process/mcp", "unscoped-default", "C67_off", "C67", 15.4, 18.5, offered=200),
            make_cell("10m/shared-uniform/c16/warm_process/mcp", "shared-uniform", "C67_off", "C67", 35.0, 45.0, concurrency=16, offered=96),
        ],
    }
    scale_100m = {"status": "completed", "precheck": {"passed": True}}
    ci = {
        "all_passed": True,
        "suites": {
            "audit_install": True,
            "adapter_evidence_config": True,
            "upgrade_v066_to_v067": True,
            "docs_and_manifests": True,
        },
    }
    qa_manifest_path = QA_TEST.build_valid_bundle(tmp / "qa")
    new_qa = copy.deepcopy(r1)

    r1_dir = tmp / "r1"
    r1_dir.mkdir(parents=True, exist_ok=True)
    (r1_dir / "raw-samples.jsonl").write_text('{"id":"1"}\n', encoding="utf-8")

    paths = {
        "cand": tmp / "cand.json",
        "r1": r1_dir / "summary.json",
        "s10": tmp / "s10.json",
        "s100": tmp / "s100.json",
        "qa_manifest": qa_manifest_path,
        "new_qa": tmp / "new_qa.json",
        "ci": tmp / "ci.json",
    }
    paths["cand"].write_text(json.dumps(cand), encoding="utf-8")
    paths["r1"].write_text(json.dumps(r1), encoding="utf-8")
    paths["s10"].write_text(json.dumps(scale_10m), encoding="utf-8")
    paths["s100"].write_text(json.dumps(scale_100m), encoding="utf-8")
    paths["new_qa"].write_text(json.dumps(new_qa), encoding="utf-8")
    paths["ci"].write_text(json.dumps(ci), encoding="utf-8")
    return paths


class TestReleaseGateValidator(unittest.TestCase):
    def test_all_gates_pass_when_complete_and_matched(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            p = write_green_fixtures(Path(td))
            res = MOD.evaluate_release_gates(
                candidate_manifest_path=p["cand"],
                exposed_r1_summary_path=p["r1"],
                scale_10m_receipt_path=p["s10"],
                scale_100m_receipt_path=p["s100"],
                qa_manifest_path=p["qa_manifest"],
                new_qa_summary_path=p["new_qa"],
                ci_receipt_path=p["ci"],
                repo_root=REPO_ROOT,
            )
            self.assertEqual(res["release_status"], "passed")
            self.assertTrue(res["stable_tag_eligible"])

    def test_blocks_on_resource_abort_and_pending_qa(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            p = write_green_fixtures(Path(td))
            p["s100"].write_text(json.dumps({"status": "resource_abort", "precheck": {"reason": "insufficient_disk_budget"}}), encoding="utf-8")
            res = MOD.evaluate_release_gates(
                candidate_manifest_path=p["cand"],
                exposed_r1_summary_path=p["r1"],
                scale_10m_receipt_path=p["s10"],
                scale_100m_receipt_path=p["s100"],
                qa_manifest_path=REPO_ROOT / "docs/research/v0.67/qa-manifest.json",
                new_qa_summary_path=None,
                ci_receipt_path=p["ci"],
                repo_root=REPO_ROOT,
            )
            self.assertEqual(res["release_status"], "rc_blocked")
            self.assertFalse(res["stable_tag_eligible"])
            self.assertEqual(res["gate_results"]["G2"]["status"], "blocked")
            self.assertEqual(res["gate_results"]["G5"]["status"], "blocked")

    def test_fails_on_wrong_sha_missing_arm_unaccounted_requests_false_accept_and_perf_miss(self) -> None:
        # 1. Wrong SHA -> G0 failed
        with tempfile.TemporaryDirectory() as td:
            p = write_green_fixtures(Path(td))
            s10 = json.loads(p["s10"].read_text(encoding="utf-8"))
            s10["runtimes"]["C67"]["runtimeSha256"] = "tampered_sha"
            p["s10"].write_text(json.dumps(s10), encoding="utf-8")
            res = MOD.evaluate_release_gates(
                candidate_manifest_path=p["cand"], exposed_r1_summary_path=p["r1"],
                scale_10m_receipt_path=p["s10"], scale_100m_receipt_path=p["s100"],
                qa_manifest_path=p["qa_manifest"], new_qa_summary_path=p["new_qa"], ci_receipt_path=p["ci"],
            )
            self.assertEqual(res["gate_results"]["G0"]["status"], "failed")
            self.assertEqual(res["release_status"], "failed")

        # 2. Unaccounted dropped requests -> G0 failed
        with tempfile.TemporaryDirectory() as td:
            p = write_green_fixtures(Path(td))
            s10 = json.loads(p["s10"].read_text(encoding="utf-8"))
            s10["cells"][0]["perRound"][0]["completedOkCount"] = 998
            p["s10"].write_text(json.dumps(s10), encoding="utf-8")
            res = MOD.evaluate_release_gates(
                candidate_manifest_path=p["cand"], exposed_r1_summary_path=p["r1"],
                scale_10m_receipt_path=p["s10"], scale_100m_receipt_path=p["s100"],
                qa_manifest_path=p["qa_manifest"], new_qa_summary_path=p["new_qa"], ci_receipt_path=p["ci"],
            )
            self.assertEqual(res["gate_results"]["G0"]["status"], "failed")

        # 3. False acceptance / extra wrong -> G1 & G2 failed
        with tempfile.TemporaryDirectory() as td:
            p = write_green_fixtures(Path(td))
            r1 = json.loads(p["r1"].read_text(encoding="utf-8"))
            r1["arms"]["C67_c2_full"]["splits"]["holdout"]["extra_wrong_count"] = 1
            p["r1"].write_text(json.dumps(r1), encoding="utf-8")
            nq = json.loads(p["new_qa"].read_text(encoding="utf-8"))
            nq["arms"]["C67_c2_full"]["splits"]["holdout"]["false_acceptance_rate"] = 0.02
            p["new_qa"].write_text(json.dumps(nq), encoding="utf-8")
            res = MOD.evaluate_release_gates(
                candidate_manifest_path=p["cand"], exposed_r1_summary_path=p["r1"],
                scale_10m_receipt_path=p["s10"], scale_100m_receipt_path=p["s100"],
                qa_manifest_path=p["qa_manifest"], new_qa_summary_path=p["new_qa"], ci_receipt_path=p["ci"],
            )
            self.assertEqual(res["gate_results"]["G1"]["status"], "failed")
            self.assertEqual(res["gate_results"]["G2"]["status"], "failed")

        # 4. Missing arm or < 30% improvement on shared-zipf -> G3 failed
        with tempfile.TemporaryDirectory() as td:
            p = write_green_fixtures(Path(td))
            s10 = json.loads(p["s10"].read_text(encoding="utf-8"))
            for c in s10["cells"]:
                if c["cellId"] == "10m/shared-zipf/c1/warm_process/mcp" and c["arm"] == "C67_off":
                    c["clientElapsedMs"]["p95"] = 180.0  # only 10% reduction vs 200ms
            p["s10"].write_text(json.dumps(s10), encoding="utf-8")
            res = MOD.evaluate_release_gates(
                candidate_manifest_path=p["cand"], exposed_r1_summary_path=p["r1"],
                scale_10m_receipt_path=p["s10"], scale_100m_receipt_path=p["s100"],
                qa_manifest_path=p["qa_manifest"], new_qa_summary_path=p["new_qa"], ci_receipt_path=p["ci"],
            )
            self.assertEqual(res["gate_results"]["G3"]["status"], "failed")



    def test_explicit_scope_revision_marks_deferred_honestly_and_requires_plan_section(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp_path = Path(td)
            p = write_green_fixtures(tmp_path)
            p["s100"].write_text(json.dumps({"status": "resource_abort", "precheck": {"reason": "insufficient_disk_budget"}}), encoding="utf-8")
            # Passes under explicit scope revision when repo_root has §6.1 in v0.67.0-plan.zh-CN.md
            res = MOD.evaluate_release_gates(
                candidate_manifest_path=p["cand"],
                exposed_r1_summary_path=p["r1"],
                scale_10m_receipt_path=p["s10"],
                scale_100m_receipt_path=p["s100"],
                qa_manifest_path=REPO_ROOT / "docs/research/v0.67/qa-manifest.json",
                new_qa_summary_path=None,
                ci_receipt_path=p["ci"],
                scope_revision="v0.67.0-scoped-10m",
                repo_root=REPO_ROOT,
            )
            self.assertEqual(res["release_status"], "passed_scoped_v0.67.0")
            self.assertTrue(res["stable_tag_eligible"])
            self.assertEqual(res["gate_results"]["G2"]["status"], "deferred_to_v0.68")
            self.assertEqual(res["gate_results"]["G5"]["status"], "deferred_to_v0.68")

            # Fails if repo_root lacks explicit §6.1 plan revision (never silent default)
            fake_repo = tmp_path / "fake_repo"
            (fake_repo / "packages").mkdir(parents=True)
            for idx in range(14):
                pk = fake_repo / "packages" / f"p{idx}"
                pk.mkdir()
                (pk / "package.json").write_text('{"version":"0.67.0"}', encoding="utf-8")
            (fake_repo / "package.json").write_text('{"version":"0.67.0"}', encoding="utf-8")
            res_missing_plan = MOD.evaluate_release_gates(
                candidate_manifest_path=p["cand"],
                exposed_r1_summary_path=p["r1"],
                scale_10m_receipt_path=p["s10"],
                scale_100m_receipt_path=p["s100"],
                qa_manifest_path=REPO_ROOT / "docs/research/v0.67/qa-manifest.json",
                new_qa_summary_path=None,
                ci_receipt_path=p["ci"],
                scope_revision="v0.67.0-scoped-10m",
                repo_root=fake_repo,
            )
            self.assertEqual(res_missing_plan["release_status"], "failed")
            self.assertFalse(res_missing_plan["stable_tag_eligible"])


if __name__ == "__main__":
    unittest.main()
