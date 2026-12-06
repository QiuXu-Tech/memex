#!/usr/bin/env python3
"""Contract tests for T01: pinned runtime identity, isolated stores, and bounded MCP subprocesses."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from eval_support.runtime import (  # noqa: E402
    RuntimeIdentityError,
    RuntimeSpec,
    compute_runtime_sha256,
    materialize_store_for_runtime,
    run_mcp,
    verify_runtime,
)


def make_mini_git_runtime(base: Path, *, version: str = "0.66.0", extra_marker: str = "A") -> RuntimeSpec:
    base.mkdir(parents=True, exist_ok=True)
    (base / "package.json").write_text(json.dumps({"name": "@qiuxu/memex-workspace", "version": version}) + "\n")
    core_dir = base / "packages/memex-core/lib"
    mcp_dir = base / "packages/memex-mcp/bin"
    core_dir.mkdir(parents=True)
    mcp_dir.mkdir(parents=True)
    (base / "packages/memex-core/package.json").write_text(json.dumps({"name": "@qiuxu/memex-core", "version": version}) + "\n")
    (base / "packages/memex-core/index.js").write_text(f"export const MARKER = {extra_marker!r}\n")
    (core_dir / "store.js").write_text(f"export const STORE_MARKER = {extra_marker!r}\n")
    (base / "packages/memex-mcp/package.json").write_text(json.dumps({"name": "@qiuxu/memex-mcp", "version": version}) + "\n")
    (mcp_dir / "server.mjs").write_text("export {}\n")

    subprocess.run(["git", "init", "-q"], cwd=base, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=base, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=base, check=True)
    subprocess.run(["git", "add", "."], cwd=base, check=True)
    subprocess.run(["git", "commit", "-q", "-m", f"init {extra_marker}"], cwd=base, check=True)
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=base, text=True).strip()
    tree = subprocess.check_output(["git", "rev-parse", "HEAD^{tree}"], cwd=base, text=True).strip()
    digest = compute_runtime_sha256(base)
    return RuntimeSpec(
        name=f"rt_{extra_marker}",
        root=str(base),
        commit=commit,
        tree=tree,
        runtime_sha256=digest,
        capabilities={"evidence_search": True, "verify_evidence": extra_marker == "M66", "eval_modes": False},
    )


class TestEvidenceEvalRuntime(unittest.TestCase):
    def setUp(self) -> None:
        self.node_bin = shutil.which("node")
        if not self.node_bin:
            self.skipTest("node not found in PATH")

    def test_runtime_identity_mismatch_stops_before_dispatch(self) -> None:
        """Manifest claiming B66 while pointing to M66 (same 0.66.0 version!) must fail before dispatch."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            b66 = make_mini_git_runtime(root / "b66", version="0.66.0", extra_marker="B66")
            m66 = make_mini_git_runtime(root / "m66", version="0.66.0", extra_marker="M66")

            ok_receipt = verify_runtime(b66)
            self.assertEqual(ok_receipt["commit"], b66.commit)
            self.assertTrue(ok_receipt["clean"])

            spoofed = RuntimeSpec(
                name="B66",
                root=m66.root,
                commit=b66.commit,
                tree=b66.tree,
                runtime_sha256=b66.runtime_sha256,
                capabilities=b66.capabilities,
            )
            with self.assertRaises(RuntimeIdentityError):
                verify_runtime(spoofed)

            # Dirty working tree must also be rejected even if HEAD matches
            (Path(b66.root) / "packages/memex-core/lib/store.js").write_text("export const STORE_MARKER = 'TAMPERED'\n")
            with self.assertRaises(RuntimeIdentityError):
                verify_runtime(b66)

    def test_store_isolation_per_runtime(self) -> None:
        """Each runtime builds into its own store root; shared store directories are rejected."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            spec_path = root / "spec.json"
            spec_path.write_text(json.dumps({
                "records": [{
                    "id": "rec-iso-1",
                    "kind": "fact",
                    "title": "Isolation check",
                    "summary": "Per-runtime store check",
                    "body": "Body value TOK-ISO-1",
                    "source": "synthetic://iso/1",
                    "version": "rev-1",
                    "observedAt": "2026-12-01T00:00:00.000Z",
                }],
            }))
            rt = RuntimeSpec(
                name="current",
                root=str(REPO_ROOT),
                commit=subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, text=True).strip(),
                tree=subprocess.check_output(["git", "rev-parse", "HEAD^{tree}"], cwd=REPO_ROOT, text=True).strip(),
                runtime_sha256=compute_runtime_sha256(REPO_ROOT),
                capabilities={"evidence_search": True, "verify_evidence": True, "eval_modes": True},
                allow_dirty=True,
            )
            store_a = root / "store-a"
            ws_dir = root / "ws"
            other_dir = root / "other"
            ws_dir.mkdir()
            other_dir.mkdir()
            receipt_a = materialize_store_for_runtime(self.node_bin, rt, spec_path, store_a, ws_dir, other_dir)
            self.assertTrue((store_a / "index.db").is_file())
            self.assertEqual(receipt_a["runtime_name"], "current")
            # Reusing a non-empty store root for another runtime build must fail closed
            with self.assertRaises(ValueError):
                materialize_store_for_runtime(self.node_bin, rt, spec_path, store_a, ws_dir, other_dir)

    def test_subprocess_faults_hang_wrong_id_bad_json_eof_and_huge_stderr(self) -> None:
        """Subprocess runner handles hangs, wrong JSON-RPC IDs, bad JSON, EOF, and huge stderr without leaking children or dropping denominator rows."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            reqs = [
                {"query_id": "q1", "method": "tools/call", "params": {"name": "memory_search", "arguments": {"query": "alpha"}}},
                {"query_id": "q2", "method": "tools/call", "params": {"name": "memory_search", "arguments": {"query": "beta"}}},
            ]

            def run_fake_server(mode: str, req_timeout: float = 0.25) -> dict:
                srv = root / f"fake-{mode}.mjs"
                srv.write_text(textwrap.dedent(f"""
                    import {{ createInterface }} from 'node:readline';
                    const mode = {mode!r};
                    const rl = createInterface({{ input: process.stdin }});
                    let n = 0;
                    rl.on('line', (line) => {{
                      const msg = JSON.parse(line);
                      if (msg.id === undefined) return;
                      if (msg.method === 'initialize') {{
                        if (mode === 'huge_stderr') {{
                          const chunk = 'E'.repeat(65536) + '\\n';
                          for (let i = 0; i < 48; i++) process.stderr.write(chunk);
                        }}
                        process.stdout.write(JSON.stringify({{ jsonrpc: '2.0', id: msg.id, result: {{ serverInfo: {{ name: 'memex', version: '0.66.0' }} }} }}) + '\\n');
                        return;
                      }}
                      n += 1;
                      if (mode === 'hang' && n === 1) {{
                        setInterval(() => {{}}, 1000);
                        return;
                      }}
                      if (mode === 'wrong_id' && n === 1) {{
                        process.stdout.write(JSON.stringify({{ jsonrpc: '2.0', id: msg.id + 999, result: {{ content: [{{ type: 'text', text: 'wrong' }}] }} }}) + '\\n');
                        return;
                      }}
                      if (mode === 'bad_json' && n === 1) {{
                        process.stdout.write('{{not-valid-json\\n');
                        return;
                      }}
                      if (mode === 'eof' && n === 1) {{
                        process.exit(2);
                      }}
                      process.stdout.write(JSON.stringify({{ jsonrpc: '2.0', id: msg.id, result: {{ content: [{{ type: 'text', text: '1. rec-1 [active] · ok' }}] }} }}) + '\\n');
                    }});
                """))
                spec = RuntimeSpec(
                    name=f"fake_{mode}",
                    root=str(root),
                    commit="0" * 40,
                    tree="0" * 40,
                    runtime_sha256="0" * 64,
                    capabilities={},
                    entry_relpath=srv.name,
                    skip_verify=True,
                )
                return run_mcp(
                    self.node_bin,
                    spec,
                    root / f"store-{mode}",
                    reqs,
                    cwd=root,
                    request_timeout_s=req_timeout,
                    run_timeout_s=3.0,
                )

            # 1. Huge stderr (3 MiB) must drain without deadlocking and succeed
            ok = run_fake_server("huge_stderr", req_timeout=2.0)
            self.assertEqual(len(ok["samples"]), 2)
            self.assertTrue(all(s["error"] is None for s in ok["samples"]))
            self.assertTrue(ok["process_reaped"])
            self.assertGreater(ok["stderr_bytes"], 2_000_000)

            # 2. Hang, wrong_id, bad_json, eof must reap subprocess and preserve all 2 requests in denominator with explicit error codes
            for fault, expected_code in [
                ("hang", "request_timeout"),
                ("wrong_id", "rpc_id_mismatch"),
                ("bad_json", "invalid_json"),
                ("eof", "unexpected_eof"),
            ]:
                res = run_fake_server(fault, req_timeout=0.25)
                self.assertEqual(len(res["samples"]), 2, f"{fault} must retain full denominator")
                self.assertEqual(res["samples"][0]["error"], expected_code)
                self.assertIsNotNone(res["samples"][1]["error"])
                self.assertTrue(res["process_reaped"], f"{fault} must terminate child process")


if __name__ == "__main__":
    unittest.main()
