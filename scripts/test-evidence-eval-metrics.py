#!/usr/bin/env python3
"""Contract tests for T02: strict acceptance scoring, cross-round split quantiles, and non-zero failure gates."""
from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from eval_support.gates import evaluate_release_gates  # noqa: E402
from eval_support.metrics import (  # noqa: E402
    score_acceptance,
    score_split_strict,
    summarize_rounds,
)


class TestEvidenceEvalMetrics(unittest.TestCase):
    def test_mixed_gold_wrong_is_not_exact_support(self) -> None:
        res = score_acceptance(["rec-gold", "rec-wrong"], ["rec-gold"])
        self.assertTrue(res["at_least_one_correct"])
        self.assertFalse(res["all_accepted_valid"])
        self.assertFalse(res["exact_support"])
        self.assertEqual(res["extra_wrong_ids"], ["rec-wrong"])
        self.assertEqual(res["extra_wrong_count"], 1)

        # Empty accepted set is never supported
        empty = score_acceptance([], ["rec-gold"])
        self.assertFalse(empty["at_least_one_correct"])
        self.assertFalse(empty["all_accepted_valid"])
        self.assertFalse(empty["exact_support"])

        # Required evidence groups: missing second group fails exact_support even if all accepted are allowed
        partial_group = score_acceptance(["g1-a"], ["g1-a", "g2-b"], required_groups=[["g1-a"], ["g2-b"]])
        self.assertTrue(partial_group["all_accepted_valid"])
        self.assertFalse(partial_group["exact_support"])

        full_group = score_acceptance(["g1-a", "g2-b"], ["g1-a", "g2-b"], required_groups=[["g1-a"], ["g2-b"]])
        self.assertTrue(full_group["exact_support"])

    def test_split_quantiles_use_all_rounds_without_cross_split_pollution(self) -> None:
        samples = []
        for r_idx, hold_lat in enumerate([1.0, 10.0, 100.0]):
            for qid in ("h1", "h2"):
                samples.append({
                    "arm": "C67_on",
                    "round": r_idx,
                    "query_id": qid,
                    "split": "holdout",
                    "family_id": "F1",
                    "elapsed_ms": hold_lat,
                    "error": None,
                })
            for qid in ("d1", "d2"):
                samples.append({
                    "arm": "C67_on",
                    "round": r_idx,
                    "query_id": qid,
                    "split": "dev",
                    "family_id": "FD",
                    "elapsed_ms": 500.0,
                    "error": None,
                })
        hold_summary = summarize_rounds(samples, "holdout", "C67_on")
        self.assertEqual(hold_summary["latency_ms"]["p50"], 10.0)
        self.assertEqual(hold_summary["latency_ms"]["p95"], 10.0)
        self.assertEqual([r["p95"] for r in hold_summary["per_round"]], [1.0, 10.0, 100.0])
        self.assertEqual(hold_summary["error_count"], 0)

    def test_candidate_baseline_has_no_acceptance_metric_and_degenerate_bootstrap_flagged(self) -> None:
        eval_items = [
            {"id": "q_ans", "split": "holdout", "family_id": "F1", "answerable": True, "relevant_ids": ["r1"]},
            {"id": "q_unans", "split": "holdout", "family_id": "F1", "answerable": False, "category": "missing_entity_common_words", "relevant_ids": []},
        ]
        base_samples = [
            {"arm": "B66", "round": 0, "query_id": "q_ans", "split": "holdout", "family_id": "F1", "hit_ids": ["r1"], "accepted_ids": [], "status": None, "error": None, "elapsed_ms": 5.0, "bytes_read": 0, "evidence_tokens": 0},
            {"arm": "B66", "round": 0, "query_id": "q_unans", "split": "holdout", "family_id": "F1", "hit_ids": ["r_lex"], "accepted_ids": [], "status": None, "error": None, "elapsed_ms": 5.0, "bytes_read": 0, "evidence_tokens": 0},
        ]
        cand_samples = [
            {"arm": "C67_on", "round": 0, "query_id": "q_ans", "split": "holdout", "family_id": "F1", "hit_ids": ["r1"], "accepted_ids": ["r1", "r_wrong"], "status": "supported", "error": None, "elapsed_ms": 5.5, "bytes_read": 100, "evidence_tokens": 25},
            {"arm": "C67_on", "round": 0, "query_id": "q_unans", "split": "holdout", "family_id": "F1", "hit_ids": ["r_lex"], "accepted_ids": [], "status": "insufficient", "error": None, "elapsed_ms": 5.5, "bytes_read": 100, "evidence_tokens": 0},
        ]
        b_score = score_split_strict(base_samples, base_samples, eval_items, has_acceptance_layer=False)
        self.assertFalse(b_score["has_acceptance_layer"])
        self.assertIsNone(b_score["exact_support_count"])
        self.assertIsNone(b_score["false_acceptance_count"])
        self.assertEqual(b_score["unanswerable_with_lexical_candidates"], 1)

        c_score = score_split_strict(cand_samples, base_samples, eval_items, has_acceptance_layer=True)
        # Mixed [r1, r_wrong] MUST NOT count as exact_support!
        self.assertEqual(c_score["at_least_one_correct_count"], 1)
        self.assertEqual(c_score["exact_support_count"], 0)
        self.assertEqual(c_score["extra_wrong_acceptance_count"], 1)
        self.assertTrue(c_score["cluster_bootstrap_degenerate"])
        self.assertEqual(c_score["error_families_count"], 0)

    def test_missing_arm_timeout_protocol_hash_or_quality_failure_exits_nonzero(self) -> None:
        proto_bytes = (REPO_ROOT / "docs/research/v0.67/protocol.md").read_bytes()
        good_proto_sha = hashlib.sha256(proto_bytes).hexdigest()

        good_report = {
            "protocol_sha256": good_proto_sha,
            "expected_protocol_sha256": good_proto_sha,
            "required_arms": ["B66", "C67_off", "C67_on"],
            "splits": {
                "holdout": {
                    "B66": {
                        "has_acceptance_layer": False,
                        "expected_n": 600,
                        "observed_n": 600,
                        "error_count": 0,
                        "answerable_top5_recall": 0.80,
                        "performance": {"p95": 8.0},
                    },
                    "C67_off": {
                        "has_acceptance_layer": False,
                        "expected_n": 600,
                        "observed_n": 600,
                        "error_count": 0,
                        "answerable_top5_recall": 0.80,
                        "performance": {"p95": 8.0},
                    },
                    "C67_on": {
                        "has_acceptance_layer": True,
                        "verification_level": "production",
                        "expected_n": 600,
                        "observed_n": 600,
                        "error_count": 0,
                        "answerable_top5_recall": 0.99,
                        "recall_delta_vs_baseline": 0.19,
                        "exact_support_rate": 0.99,
                        "false_acceptance_rate": 0.0,
                        "performance": {"p95": 9.2},
                    },
                }
            },
            "scoped_contract": {"false_acceptances": 0, "positive_checks": 4, "positive_supported": 4},
        }
        res_ok = evaluate_release_gates(good_report)
        self.assertTrue(res_ok["passed"], res_ok["failures"])

        # 1. Protocol hash mismatch
        bad_proto = {**good_report, "protocol_sha256": "0" * 64}
        self.assertFalse(evaluate_release_gates(bad_proto)["passed"])

        # 2. Missing arm
        missing_arm = {**good_report, "splits": {"holdout": {"B66": good_report["splits"]["holdout"]["B66"]}}}
        self.assertFalse(evaluate_release_gates(missing_arm)["passed"])

        # 3. Timeout / RPC error > 0
        with_err = json.loads(json.dumps(good_report))
        with_err["splits"]["holdout"]["C67_on"]["error_count"] = 1
        self.assertFalse(evaluate_release_gates(with_err)["passed"])

        # 4. Ablation level cannot pass production gate
        ablation = json.loads(json.dumps(good_report))
        ablation["splits"]["holdout"]["C67_on"]["verification_level"] = "ablation"
        self.assertFalse(evaluate_release_gates(ablation)["passed"])

        # 5. CLI verify-unscoped-evidence.py exits non-zero when --runtime-manifest has bad protocol_sha256
        with tempfile.TemporaryDirectory() as tmp:
            bad_manifest = Path(tmp) / "bad-manifest.json"
            bad_manifest.write_text(json.dumps({
                "protocol_path": str(REPO_ROOT / "docs/research/v0.67/protocol.md"),
                "protocol_sha256": "f" * 64,
                "runtimes": {},
            }))
            proc = subprocess.run(
                [sys.executable, str(SCRIPTS_DIR / "verify-unscoped-evidence.py"), "--runtime-manifest", str(bad_manifest), "--out-dir", tmp],
                cwd=REPO_ROOT,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(proc.returncode, 0, "CLI must exit non-zero on protocol hash mismatch or missing arms")


if __name__ == "__main__":
    unittest.main()
