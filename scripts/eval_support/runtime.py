"""Pinned runtime identity verification, isolated store materialization, and bounded MCP subprocess execution."""
from __future__ import annotations

import hashlib
import json
import os
import queue
import re
import subprocess
import tempfile
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


HASH_ALGO_VERSION = "memex-runtime-sha256-v1"


class RuntimeIdentityError(RuntimeError):
    """Raised when a checkout fails commit, tree, cleanliness, or runtime digest verification."""


@dataclass(frozen=True)
class RuntimeSpec:
    name: str
    root: str
    commit: str
    tree: str
    runtime_sha256: str
    capabilities: dict[str, Any] = field(default_factory=dict)
    entry_relpath: str = "packages/memex-mcp/bin/server.mjs"
    allow_dirty: bool = False
    skip_verify: bool = False


def _runtime_files(root: Path) -> list[Path]:
    candidates: list[Path] = []
    root_pkg = root / "package.json"
    if root_pkg.is_file():
        candidates.append(root_pkg)
    pkgs_dir = root / "packages"
    if pkgs_dir.is_dir():
        for pkg_dir in sorted(pkgs_dir.iterdir()):
            if not pkg_dir.is_dir() or pkg_dir.name == "memex":
                continue
            for path in sorted(pkg_dir.rglob("*")):
                if not path.is_file():
                    continue
                rel_parts = path.relative_to(pkg_dir).parts
                if "node_modules" in rel_parts or "modules" in rel_parts or "__pycache__" in rel_parts:
                    continue
                if path.suffix in {".js", ".mjs", ".json"}:
                    candidates.append(path)
    return sorted(candidates, key=lambda p: str(p.relative_to(root)))


def compute_runtime_sha256(root: Path | str) -> str:
    root_path = Path(root).resolve()
    hasher = hashlib.sha256()
    hasher.update(f"algo:{HASH_ALGO_VERSION}\n".encode("utf-8"))
    for file_path in _runtime_files(root_path):
        rel = file_path.relative_to(root_path).as_posix()
        data = file_path.read_bytes()
        file_digest = hashlib.sha256(data).hexdigest()
        hasher.update(f"{rel}\t{len(data)}\t{file_digest}\n".encode("utf-8"))
    return hasher.hexdigest()


def verify_runtime(spec: RuntimeSpec) -> dict[str, Any]:
    root_path = Path(spec.root).resolve()
    if not root_path.is_dir():
        raise RuntimeIdentityError(f"Runtime {spec.name} root does not exist: {root_path}")
    if spec.skip_verify:
        return {
            "name": spec.name,
            "root": str(root_path),
            "commit": spec.commit,
            "tree": spec.tree,
            "runtime_sha256": spec.runtime_sha256,
            "hash_algo": HASH_ALGO_VERSION,
            "clean": True,
            "capabilities": dict(spec.capabilities),
        }

    try:
        actual_commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root_path, text=True, stderr=subprocess.PIPE).strip()
        actual_tree = subprocess.check_output(["git", "rev-parse", "HEAD^{tree}"], cwd=root_path, text=True, stderr=subprocess.PIPE).strip()
        porcelain = subprocess.check_output(["git", "status", "--porcelain", "--untracked-files=normal"], cwd=root_path, text=True, stderr=subprocess.PIPE)
    except subprocess.CalledProcessError as exc:
        raise RuntimeIdentityError(f"Runtime {spec.name} git inspection failed at {root_path}: {exc.stderr}") from exc

    dirty_lines = [line for line in porcelain.splitlines() if line.strip()]
    clean = len(dirty_lines) == 0
    if not spec.allow_dirty and not clean:
        raise RuntimeIdentityError(f"Runtime {spec.name} working tree is dirty: {dirty_lines[:5]}")
    if spec.commit and actual_commit != spec.commit:
        raise RuntimeIdentityError(f"Runtime {spec.name} commit mismatch: expected {spec.commit}, got {actual_commit}")
    if spec.tree and actual_tree != spec.tree:
        raise RuntimeIdentityError(f"Runtime {spec.name} tree mismatch: expected {spec.tree}, got {actual_tree}")

    actual_digest = compute_runtime_sha256(root_path)
    if spec.runtime_sha256 and actual_digest != spec.runtime_sha256:
        raise RuntimeIdentityError(
            f"Runtime {spec.name} runtime_sha256 mismatch: expected {spec.runtime_sha256}, got {actual_digest}"
        )

    pkg_version = None
    pkg_json = root_path / "package.json"
    if pkg_json.is_file():
        pkg_version = json.loads(pkg_json.read_text(encoding="utf-8")).get("version")

    return {
        "name": spec.name,
        "root": str(root_path),
        "package_version": pkg_version,
        "commit": actual_commit,
        "tree": actual_tree,
        "runtime_sha256": actual_digest,
        "hash_algo": HASH_ALGO_VERSION,
        "clean": clean,
        "dirty_entries": dirty_lines,
        "capabilities": dict(spec.capabilities),
    }


def load_runtime_manifest(manifest_path: Path | str, *, base_dir: Path | None = None) -> tuple[dict[str, Any], dict[str, RuntimeSpec]]:
    path = Path(manifest_path).resolve()
    raw = json.loads(path.read_text(encoding="utf-8"))
    anchor = (base_dir or path.parent).resolve()
    specs: dict[str, RuntimeSpec] = {}
    for name, entry in raw.get("runtimes", {}).items():
        raw_root = Path(entry["root"])
        resolved_root = raw_root if raw_root.is_absolute() else (anchor / raw_root).resolve()
        specs[name] = RuntimeSpec(
            name=name,
            root=str(resolved_root),
            commit=entry["commit"],
            tree=entry["tree"],
            runtime_sha256=entry["runtime_sha256"],
            capabilities=dict(entry.get("capabilities", {})),
            entry_relpath=entry.get("entry_relpath", "packages/memex-mcp/bin/server.mjs"),
            allow_dirty=bool(entry.get("allow_dirty", False)),
        )
    return raw, specs


def materialize_store_for_runtime(
    node_bin: str,
    runtime: RuntimeSpec,
    archive_spec_path: Path | str,
    store_root: Path | str,
    workspace_dir: Path | str,
    other_ws_dir: Path | str,
    *,
    session_id: str = "r1-reader",
) -> dict[str, Any]:
    receipt_before = verify_runtime(runtime)
    store_path = Path(store_root).resolve()
    if store_path.exists() and any(store_path.iterdir()):
        raise ValueError(f"Store root {store_path} is non-empty; runtimes must never share a store directory")
    store_path.mkdir(parents=True, exist_ok=True)
    runtime_root = Path(runtime.root).resolve()

    core_index_url = (runtime_root / "packages/memex-core/index.js").as_uri()
    core_store_url = (runtime_root / "packages/memex-core/lib/store.js").as_uri()
    builder_js = f"""
import {{ readFileSync }} from 'node:fs';
import {{ memoryWorkspaceKey }} from {json.dumps(core_index_url)};
import {{ LocalStoreCore }} from {json.dumps(core_store_url)};

const [specPath, storeRoot, wsDir, otherWsDir, readerSession] = process.argv.slice(2);
const spec = JSON.parse(readFileSync(specPath, 'utf8'));
const wsKey = memoryWorkspaceKey(wsDir, readerSession);
const otherWsKey = memoryWorkspaceKey(otherWsDir, 'r1-foreign');
const store = new LocalStoreCore({{ root: storeRoot, capacityTokens: 100_000_000, sessionCapacityTokens: 10_000_000 }});
try {{
  for (const r of spec.records) {{
    const ns = r.namespace || 'workspace';
    const scope = r.scope || (ns.endsWith('session') ? 'session' : 'workspace');
    const sessionId = scope === 'session' ? (ns === 'current-session' ? readerSession : 'r1-isolated-other') : '';
    const targetWsKey = ns === 'other-workspace' ? otherWsKey : wsKey;
    const targetWs = ns === 'other-workspace' ? otherWsDir : wsDir;
    const evidence = {{ source: r.source, version: r.version, observedAt: r.observedAt }};
    if (r.validUntil) evidence.validUntil = r.validUntil;
    if (r.revoked === true) evidence.revoked = true;
    const extraProv = r.provenance && typeof r.provenance === 'object' ? r.provenance : {{}};
    store.write({{
      id: r.id,
      kind: r.kind,
      title: r.title,
      summary: r.summary,
      useWhen: r.summary,
      body: r.body,
      status: r.status || 'active',
      workspaceKey: targetWsKey,
      workspace: targetWs,
      scope,
      sessionId,
      links: r.links || {{}},
      provenance: {{ ...extraProv, evidence }},
    }});
    if (r.cold) store.archiveCold(r.id);
  }}
  store.enableLevel(readerSession, 'l2');
  store.enableLevel(readerSession, 'l3');
  const db = store.database();
  const userVer = db.prepare('PRAGMA user_version').get()?.user_version ?? 0;
  const recordCount = db.prepare('SELECT COUNT(*) AS c FROM records').get()?.c ?? 0;
  process.stdout.write(JSON.stringify({{ user_version: userVer, record_count: recordCount }}) + '\\n');
}} finally {{
  store.close();
}}
"""
    with tempfile.NamedTemporaryFile("w", suffix=".mjs", delete=False) as tmp_js:
        tmp_js.write(builder_js)
        js_path = Path(tmp_js.name)
    try:
        out = subprocess.check_output(
            [
                node_bin,
                str(js_path),
                str(Path(archive_spec_path).resolve()),
                str(store_path),
                str(Path(workspace_dir).resolve()),
                str(Path(other_ws_dir).resolve()),
                session_id,
            ],
            cwd=runtime_root,
            text=True,
            timeout=120,
        ).strip()
        schema_info = json.loads(out.splitlines()[-1]) if out else {}
    finally:
        js_path.unlink(missing_ok=True)

    receipt_after = verify_runtime(runtime)
    return {
        "runtime_name": runtime.name,
        "store_root": str(store_path),
        "runtime_before": receipt_before,
        "runtime_after": receipt_after,
        "schema": schema_info,
    }


def _read_proc_stats_safe(pid: int) -> tuple[float | None, int | None]:
    try:
        clk = os.sysconf(os.sysconf_names["SC_CLK_TCK"])
        stat_txt = Path(f"/proc/{pid}/stat").read_text()
        rparen = stat_txt.rfind(")")
        after = stat_txt[rparen + 2 :].split()
        utime = int(after[11])
        stime = int(after[12])
        cpu_sec = (utime + stime) / float(clk)
        status_txt = Path(f"/proc/{pid}/status").read_text()
        m_hwm = re.search(r"^VmHWM:\s+(\d+)\s+kB", status_txt, re.M)
        m_rss = re.search(r"^VmRSS:\s+(\d+)\s+kB", status_txt, re.M)
        rss_kib = int(m_hwm.group(1)) if m_hwm else (int(m_rss.group(1)) if m_rss else None)
        return cpu_sec, rss_kib
    except OSError:
        return None, None


def run_mcp(
    node_bin: str,
    runtime: RuntimeSpec,
    store_root: Path | str,
    requests: list[dict[str, Any]],
    *,
    cwd: Path | str,
    session_id: str = "r1-reader",
    extra_args: list[str] | None = None,
    warmup_requests: list[dict[str, Any]] | None = None,
    request_timeout_s: float = 30.0,
    run_timeout_s: float = 300.0,
    stderr_max_bytes: int = 16384,
) -> dict[str, Any]:
    runtime_receipt = verify_runtime(runtime)
    runtime_root = Path(runtime.root).resolve()
    entry = runtime_root / runtime.entry_relpath
    if not entry.is_file():
        raise RuntimeIdentityError(f"MCP entry missing for {runtime.name}: {entry}")

    cmd = [node_bin, str(entry)]
    if runtime.entry_relpath == "packages/memex-mcp/bin/server.mjs":
        cmd.extend([
            "--root", str(Path(store_root).resolve()),
            "--cwd", str(Path(cwd).resolve()),
            "--session", session_id,
            "--levels", "l2,l3",
            "--all-tools",
        ])
    if extra_args:
        cmd.extend(extra_args)

    proc = subprocess.Popen(
        cmd,
        cwd=runtime_root,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    assert proc.stdin is not None and proc.stdout is not None and proc.stderr is not None

    stdout_q: queue.Queue[str | None] = queue.Queue()
    stderr_chunks: deque[str] = deque()
    stderr_retained = 0
    stderr_total_bytes = 0
    stderr_lock = threading.Lock()

    def _stdout_reader() -> None:
        try:
            for line in iter(proc.stdout.readline, ""):
                stdout_q.put(line)
        finally:
            stdout_q.put(None)

    def _stderr_drainer() -> None:
        nonlocal stderr_retained, stderr_total_bytes
        try:
            while True:
                chunk = proc.stderr.read(4096)
                if not chunk:
                    break
                b_len = len(chunk.encode("utf-8", errors="replace"))
                with stderr_lock:
                    stderr_total_bytes += b_len
                    stderr_chunks.append(chunk)
                    stderr_retained += b_len
                    while stderr_retained > stderr_max_bytes and len(stderr_chunks) > 1:
                        removed = stderr_chunks.popleft()
                        stderr_retained -= len(removed.encode("utf-8", errors="replace"))
        except OSError:
            pass

    t_out = threading.Thread(target=_stdout_reader, daemon=True)
    t_err = threading.Thread(target=_stderr_drainer, daemon=True)
    t_out.start()
    t_err.start()

    run_start = time.perf_counter()
    run_deadline = run_start + run_timeout_s
    seq_id = 0

    def _send_and_recv(method: str, params: dict[str, Any], timeout_s: float) -> tuple[dict[str, Any] | None, str | None, float]:
        nonlocal seq_id
        seq_id += 1
        req_id = seq_id
        now = time.perf_counter()
        remaining_run = run_deadline - now
        if remaining_run <= 0:
            return None, "run_timeout", 0.0
        eff_timeout = min(timeout_s, remaining_run)
        payload = json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}, ensure_ascii=False)
        t0 = time.perf_counter()
        try:
            proc.stdin.write(payload + "\n")
            proc.stdin.flush()
        except OSError:
            return None, "stdin_broken_pipe", (time.perf_counter() - t0) * 1000.0

        try:
            raw_line = stdout_q.get(timeout=eff_timeout)
        except queue.Empty:
            elapsed = (time.perf_counter() - t0) * 1000.0
            err_code = "run_timeout" if time.perf_counter() >= run_deadline else "request_timeout"
            return None, err_code, elapsed

        elapsed = (time.perf_counter() - t0) * 1000.0
        if raw_line is None:
            return None, "unexpected_eof", elapsed
        try:
            parsed = json.loads(raw_line)
        except json.JSONDecodeError:
            return None, "invalid_json", elapsed
        if not isinstance(parsed, dict) or parsed.get("id") != req_id:
            return None, "rpc_id_mismatch", elapsed
        if "error" in parsed and parsed["error"] is not None:
            return parsed, f"rpc_error:{parsed['error'].get('message', 'unknown')}", elapsed
        result = parsed.get("result")
        if isinstance(result, dict) and result.get("isError") is True:
            err_txt = ""
            content = result.get("content")
            if isinstance(content, list) and content:
                err_txt = str(content[0].get("text", ""))[:120]
            return result, f"tool_error:{err_txt}", elapsed
        return result, None, elapsed

    samples: list[dict[str, Any]] = []
    server_info: dict[str, Any] | None = None
    fatal_abort_error: str | None = None
    cpu_before: float | None = None
    cpu_after: float | None = None
    peak_rss_kib: int | None = None

    try:
        init_res, init_err, _ = _send_and_recv(
            "initialize",
            {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "memex-eval-v067", "version": "1.0"}},
            request_timeout_s,
        )
        if init_err is not None:
            fatal_abort_error = f"init_failed:{init_err}"
        else:
            server_info = (init_res or {}).get("serverInfo")
            try:
                proc.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}) + "\n")
                proc.stdin.flush()
            except OSError:
                fatal_abort_error = "init_notify_failed"

        if fatal_abort_error is None and warmup_requests:
            for wreq in warmup_requests:
                _, werr, _ = _send_and_recv(wreq.get("method", "tools/call"), wreq["params"], request_timeout_s)
                if werr in {"request_timeout", "run_timeout", "unexpected_eof", "invalid_json", "rpc_id_mismatch", "stdin_broken_pipe"}:
                    fatal_abort_error = f"warmup_failed:{werr}"
                    break

        cpu_before, _ = _read_proc_stats_safe(proc.pid)

        for idx, req in enumerate(requests):
            qid = req.get("query_id", f"req-{idx}")
            if fatal_abort_error is not None:
                samples.append({
                    "query_id": qid,
                    "split": req.get("split"),
                    "family_id": req.get("family_id"),
                    "elapsed_ms": None,
                    "error": f"aborted_after:{fatal_abort_error}",
                    "hit_ids": [],
                    "verification": None,
                    "response": None,
                })
                continue

            res, err, elapsed_ms = _send_and_recv(req.get("method", "tools/call"), req["params"], request_timeout_s)
            if err in {"request_timeout", "run_timeout", "unexpected_eof", "invalid_json", "rpc_id_mismatch", "stdin_broken_pipe"}:
                fatal_abort_error = err
                samples.append({
                    "query_id": qid,
                    "split": req.get("split"),
                    "family_id": req.get("family_id"),
                    "elapsed_ms": round(elapsed_ms, 4),
                    "error": err,
                    "hit_ids": [],
                    "verification": None,
                    "response": None,
                })
                continue

            hit_ids: list[str] = []
            verification = None
            if isinstance(res, dict):
                content = res.get("content")
                if isinstance(content, list) and content and isinstance(content[0], dict):
                    text = str(content[0].get("text", ""))
                    hit_ids = re.findall(r"^\d+\.\s+(\S+)\s+", text, re.M)
                sc = res.get("structuredContent")
                if isinstance(sc, dict):
                    verification = sc.get("verification")
                    if not hit_ids and isinstance(sc.get("hits"), list):
                        hit_ids = [str(h["id"]) for h in sc["hits"] if isinstance(h, dict) and "id" in h]

            samples.append({
                "query_id": qid,
                "split": req.get("split"),
                "family_id": req.get("family_id"),
                "elapsed_ms": round(elapsed_ms, 4),
                "error": err,
                "hit_ids": hit_ids,
                "verification": verification,
                "response": res,
            })

        cpu_after, peak_rss_kib = _read_proc_stats_safe(proc.pid)
    finally:
        try:
            proc.stdin.close()
        except OSError:
            pass
        if fatal_abort_error is not None and proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(timeout=2.0)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2.0)
        t_out.join(timeout=1.0)
        t_err.join(timeout=1.0)
        for stream in (proc.stdout, proc.stderr):
            try:
                stream.close()
            except OSError:
                pass

    with stderr_lock:
        stderr_tail = "".join(stderr_chunks)[-stderr_max_bytes:]

    cpu_ms = round((cpu_after - cpu_before) * 1000.0, 2) if (cpu_before is not None and cpu_after is not None) else None
    peak_rss_mib = round(peak_rss_kib / 1024.0, 2) if peak_rss_kib is not None else None
    reaped = proc.poll() is not None

    return {
        "runtime": runtime_receipt,
        "server_info": server_info,
        "exit_code": proc.returncode,
        "process_reaped": reaped,
        "fatal_abort_error": fatal_abort_error,
        "stderr_bytes": stderr_total_bytes,
        "stderr_tail": stderr_tail,
        "cpu_ms": cpu_ms,
        "peak_rss_mib": peak_rss_mib,
        "samples": samples,
    }
