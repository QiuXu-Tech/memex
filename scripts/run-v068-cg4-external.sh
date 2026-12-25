#!/usr/bin/env bash
# Memex v0.68 CG4 (W4-2) External Gate One-Click Execution & Verification Script
# Targets >= 42 GiB RAM hosts for 100M/200M effective window assembly (G5)
# and independent unsealed 600-item QA corpus verification (G2).

set -euo pipefail
unset BASH_ENV 2>/dev/null || true

ORIG_PWD="$(pwd)"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

MIN_RAM_GIB=42
MIN_RAM_BYTES=$((42 * 1024 * 1024 * 1024))

QA_MANIFEST=""
QA_EVAL_RESULTS=""
PRESETS="100m,200m"
OUT_DIR=""
SKIP_QA=0
QA_ONLY=0
SCALE_ONLY=0
SMOKE_SELFTEST=0
ALLOW_DIRTY=0

usage() {
  cat <<'EOF'
用法: bash scripts/run-v068-cg4-external.sh [选项]

选项:
  --qa-manifest <path>       指向独立评估者未拆封的 600 题 QA 清单 JSON
  --qa-eval-results <path>   指向独立拆封后真实运行的 600 题 QA 评测结果 JSON（含 totalQueries 与 falseAcceptances）
  --presets <list>           运行规模预设：100m | 200m | 100m,200m（默认: 100m,200m）
  --out-dir <dir>            回执与清单输出目录（默认: docs/research/v0.68）
  --skip-qa                  跳过 600 题 QA 核验步骤（分步执行规模装配）
  --scale-only               仅执行 100M/200M 有效窗口装配步骤（等价于 --skip-qa）
  --qa-only                  仅执行 600 题 QA 清单核验与回执生成步骤
  --allow-dirty              允许在非洁净 Git 工作树下运行本地调试（正式门禁默认要求洁净工作树）
  --smoke-selftest           专供 < 42 GiB CI/开发机的无副作用全链路自检
  -h, --help                 显示本帮助信息
EOF
}

ensure_node_sqlite_runtime() {
  local candidates=()
  if [[ -n "${NODE_BIN:-}" ]]; then
    candidates+=("$NODE_BIN")
  fi
  if command -v node >/dev/null 2>&1; then
    candidates+=("$(command -v node)")
  fi
  if [[ -n "${HOME:-}" ]]; then
    candidates+=("$HOME/tools/node24/bin/node" "$HOME/tools/node22/bin/node")
  fi
  candidates+=("/usr/local/bin/node")

  for cand in "${candidates[@]}"; do
    if [[ -x "$cand" ]] && "$cand" -e 'require("node:sqlite")' >/dev/null 2>&1; then
      export PATH="$(dirname "$cand"):$PATH"
      return 0
    fi
  done

  echo "[CG4 阻断] 未找到支持 node:sqlite 的 Node.js 运行时（需 Node.js >= 22.5，可通过 NODE_BIN 指定）。" >&2
  exit 2
}

resolve_input_path() {
  local raw="$1"
  if [[ "$raw" = /* ]]; then
    printf '%s\n' "$raw"
  elif [[ -e "$ORIG_PWD/$raw" ]]; then
    printf '%s\n' "$(cd "$(dirname "$ORIG_PWD/$raw")" && pwd)/$(basename "$ORIG_PWD/$raw")"
  else
    printf '%s\n' "$REPO_ROOT/$raw"
  fi
}

resolve_out_dir() {
  local raw="$1"
  if [[ -z "$raw" ]]; then
    printf '%s\n' "$REPO_ROOT/docs/research/v0.68"
  elif [[ "$raw" = /* ]]; then
    printf '%s\n' "$raw"
  else
    mkdir -p "$ORIG_PWD/$raw"
    printf '%s\n' "$(cd "$ORIG_PWD/$raw" && pwd)"
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --qa-manifest)
      [[ $# -ge 2 ]] || { echo "[CG4 错误] --qa-manifest 需要路径参数" >&2; exit 2; }
      QA_MANIFEST="$2"
      shift 2
      ;;
    --qa-eval-results)
      [[ $# -ge 2 ]] || { echo "[CG4 错误] --qa-eval-results 需要路径参数" >&2; exit 2; }
      QA_EVAL_RESULTS="$2"
      shift 2
      ;;
    --presets)
      [[ $# -ge 2 ]] || { echo "[CG4 错误] --presets 需要参数 (100m|200m|100m,200m)" >&2; exit 2; }
      PRESETS="$2"
      shift 2
      ;;
    --out-dir)
      [[ $# -ge 2 ]] || { echo "[CG4 错误] --out-dir 需要目录参数" >&2; exit 2; }
      OUT_DIR="$2"
      shift 2
      ;;
    --skip-qa)
      SKIP_QA=1
      shift
      ;;
    --scale-only)
      SCALE_ONLY=1
      SKIP_QA=1
      shift
      ;;
    --qa-only)
      QA_ONLY=1
      shift
      ;;
    --allow-dirty)
      ALLOW_DIRTY=1
      shift
      ;;
    --smoke-selftest)
      SMOKE_SELFTEST=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[CG4 错误] 未知参数: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$QA_ONLY" -eq 1 && "$SCALE_ONLY" -eq 1 ]]; then
  echo "[CG4 错误] --qa-only 与 --scale-only 互斥，不能同时指定。" >&2
  exit 2
fi

ensure_node_sqlite_runtime
cd "$REPO_ROOT"

detect_ram_bytes() {
  if [[ -n "${MEMEX_CG4_RAM_BYTES_OVERRIDE:-}" ]]; then
    printf '%s\n' "$MEMEX_CG4_RAM_BYTES_OVERRIDE"
  else
    node -e 'process.stdout.write(String(require("node:os").totalmem()))'
  fi
}

format_ram_gib() {
  local bytes="$1"
  python3 -W error - "$bytes" <<'PY'
import sys
b = int(sys.argv[1])
print(f"{b / (1024 ** 3):.2f}")
PY
}

# ==============================================================================
# 模式一：小于 42 GiB CI/开发机全链路自检 (--smoke-selftest)
# ==============================================================================
if [[ "$SMOKE_SELFTEST" -eq 1 ]]; then
  SMOKE_TMP="$(mktemp -d "${TMPDIR:-/tmp}/memex-v068-cg4-selftest.XXXXXX")"
  trap 'rm -rf "$SMOKE_TMP"' EXIT

  RAM_BYTES="$(detect_ram_bytes)"
  RAM_GIB="$(format_ram_gib "$RAM_BYTES")"
  echo "[CG4 自检] 启动 --smoke-selftest（Node: $(node -v)，临时目录: ${SMOKE_TMP}，当前检测到物理内存: ${RAM_GIB} GiB）"

  echo "[CG4 自检 1/4] 链接工作区并校验 bundle 构建..."
  sh scripts/link-workspace.sh >/dev/null
  node scripts/build-bundle.mjs >/dev/null
  node scripts/check-bundle.mjs >/dev/null

  echo "[CG4 自检 2/4] 运行 extra-context-scale-assembly.mjs --preset smoke 验证装配器健康..."
  node --import ./test/register.mjs scripts/extra-context-scale-assembly.mjs \
    --preset smoke \
    --require-pass \
    --out "$SMOKE_TMP/scale-smoke.json" \
    --out-md "$SMOKE_TMP/scale-smoke.md" >/dev/null

  python3 -W error - "$SMOKE_TMP/scale-smoke.json" <<'PY'
import json, pathlib, sys
doc = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
if doc.get("status") != "ok" or doc.get("passed") is not True or doc.get("requiredContextCoverageRate") != 1:
    raise SystemExit(f"smoke assembly failed validation: {doc}")
PY

  echo "[CG4 自检 3/4] 验证 100m 预设在 < 42 GiB 条件下触发 Fail-Closed 退出码 2，且未拆封 QA 清单触发阻断..."
  if (( RAM_BYTES < MIN_RAM_BYTES )); then
    set +e
    node --import ./test/register.mjs scripts/extra-context-scale-assembly.mjs \
      --preset 100m \
      --require-pass \
      --out "$SMOKE_TMP/scale-100m-blocked.json" \
      --out-md "$SMOKE_TMP/scale-100m-blocked.md" >/dev/null 2>"$SMOKE_TMP/scale-100m-blocked.stderr"
    BLOCKED_RC=$?
    set -e
  else
    set +e
    node --import ./test/register.mjs -e '
      import { runScaleEffectiveAssembly } from "./scripts/extra-context-scale-assembly.mjs";
      const r = await runScaleEffectiveAssembly({
        preset: "100m",
        totalMemBytesOverride: 8 * (1024 ** 3),
        outPath: process.argv[1],
        outMdPath: process.argv[2],
      });
      process.exit(r.status === "blocked_insufficient_ram" ? 2 : 0);
    ' "$SMOKE_TMP/scale-100m-blocked.json" "$SMOKE_TMP/scale-100m-blocked.md" 2>"$SMOKE_TMP/scale-100m-blocked.stderr"
    BLOCKED_RC=$?
    set -e
  fi

  if [[ "$BLOCKED_RC" -ne 2 ]]; then
    echo "[CG4 自检失败] 预期 100m 在 < 42 GiB 时返回退出码 2，实际返回: $BLOCKED_RC" >&2
    exit 1
  fi
  python3 -W error - "$SMOKE_TMP/scale-100m-blocked.json" <<'PY'
import json, pathlib, sys
doc = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
if doc.get("status") != "blocked_insufficient_ram" or doc.get("passed") is not False:
    raise SystemExit(f"expected blocked_insufficient_ram receipt, got: {doc}")
PY

  set +e
  python3 -W error scripts/validate-qa-manifest.py \
    --manifest docs/research/v0.67/qa-manifest.json \
    --require-unsealed >"$SMOKE_TMP/qa-unsealed-check.json"
  QA_CHECK_RC=$?
  set -e
  if [[ "$QA_CHECK_RC" -ne 3 ]]; then
    echo "[CG4 自检失败] 预期未拆封 qa-manifest.json 在 --require-unsealed 下返回阻断码 3，实际返回: $QA_CHECK_RC" >&2
    exit 1
  fi
  python3 -W error - "$SMOKE_TMP/qa-unsealed-check.json" <<'PY'
import json, pathlib, sys
doc = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
if doc.get("status") != "blocked" or doc.get("ready_for_g2_pass") is not False:
    raise SystemExit(f"unexpected qa validator output: {doc}")
PY

  echo "[CG4 自检 4/4] 运行 check-v068-release-gates.py --mode offline_ci 校验离线门禁..."
  python3 -W error scripts/check-v068-release-gates.py \
    --offline-receipt docs/research/v0.68/offline-mechanism-receipt.json \
    --scale-10m-receipt docs/research/v0.68/scale-10m-effective-assembly.json \
    --mode offline_ci \
    --out-json "$SMOKE_TMP/release-gate-audit-offline.json" \
    --out-md "$SMOKE_TMP/release-gate-audit-offline.md" >/dev/null

  echo "[CG4 自检通过] smoke 装配健康、100m <42GiB Fail-Closed(exit 2)、未拆封 QA 阻断(exit 3) 与 offline_ci(exit 0) 全部核验通过。"
  exit 0
fi

# ==============================================================================
# 模式二：正式执行模式（无 --smoke-selftest）
# ==============================================================================
GIT_HEAD="$(git rev-parse HEAD)"
GIT_STATUS_PORCELAIN="$(git status --porcelain)"
if [[ -z "$GIT_STATUS_PORCELAIN" ]]; then
  GIT_CLEAN="true"
else
  GIT_CLEAN="false"
fi
NODE_VERSION="$(node -v)"
PYTHON_VERSION="$(python3 -V 2>&1)"
OS_KERNEL="$(uname -srm)"
RAM_BYTES="$(detect_ram_bytes)"
RAM_GIB="$(format_ram_gib "$RAM_BYTES")"

echo "=================================================================="
echo "[CG4 环境指纹] Memex v0.68 外部门禁执行器"
echo "  Git HEAD SHA   : $GIT_HEAD"
echo "  工作树洁净度   : $( [[ "$GIT_CLEAN" == "true" ]] && echo "CLEAN (洁净)" || echo "DIRTY (存在未提交更改)" )"
echo "  Node 版本      : $NODE_VERSION"
echo "  Python 版本    : $PYTHON_VERSION"
echo "  操作系统内核   : $OS_KERNEL"
echo "  物理内存容量   : ${RAM_GIB} GiB (${RAM_BYTES} bytes)"
echo "=================================================================="

if [[ "$GIT_CLEAN" != "true" && "$ALLOW_DIRTY" -ne 1 ]]; then
  echo "[CG4 阻断] 当前 Git 工作树存在未提交修改，拒绝生成正式门禁回执（调试可显式传 --allow-dirty）。" >&2
  exit 2
fi

RUN_SCALE=1
RUN_QA=1
if [[ "$QA_ONLY" -eq 1 ]]; then
  RUN_SCALE=0
fi
if [[ "$SKIP_QA" -eq 1 ]]; then
  RUN_QA=0
fi

if [[ "$RUN_SCALE" -eq 1 ]] && (( RAM_BYTES < MIN_RAM_BYTES )); then
  echo "[CG4 阻断] 物理内存不足：检测到 ${RAM_GIB} GiB，低于 CG4 (100M/200M 有效窗口装配) 硬性门槛 ${MIN_RAM_GIB}.00 GiB。已按 Fail-Closed 规则终止（退出码 2）。" >&2
  exit 2
fi

TARGET_OUT_DIR="$(resolve_out_dir "$OUT_DIR")"
mkdir -p "$TARGET_OUT_DIR"

if [[ -n "$QA_MANIFEST" ]]; then
  QA_MANIFEST="$(resolve_input_path "$QA_MANIFEST")"
fi
if [[ -n "$QA_EVAL_RESULTS" ]]; then
  QA_EVAL_RESULTS="$(resolve_input_path "$QA_EVAL_RESULTS")"
fi

STEP_LOG_JSONL="$(mktemp "${TMPDIR:-/tmp}/memex-cg4-steps.XXXXXX.jsonl")"
trap 'rm -f "$STEP_LOG_JSONL"' EXIT

record_step() {
  local step_name="$1"
  local cmd_desc="$2"
  local exit_code="$3"
  python3 -W error - "$STEP_LOG_JSONL" "$step_name" "$cmd_desc" "$exit_code" <<'PY'
import json, pathlib, sys
p = pathlib.Path(sys.argv[1])
row = {"step": sys.argv[2], "command": sys.argv[3], "exitCode": int(sys.argv[4])}
with p.open("a", encoding="utf-8") as f:
    f.write(json.dumps(row, ensure_ascii=False) + "\n")
PY
}

echo "[CG4 步骤 1] 链接工作区并构建/校验 bundle..."
sh scripts/link-workspace.sh
record_step "link_workspace" "sh scripts/link-workspace.sh" 0
node scripts/build-bundle.mjs
record_step "build_bundle" "node scripts/build-bundle.mjs" 0
node scripts/check-bundle.mjs
record_step "check_bundle" "node scripts/check-bundle.mjs" 0

FINAL_EXIT_CODE=0
ARTIFACT_PATHS=()

if [[ "$RUN_SCALE" -eq 1 ]]; then
  IFS=',' read -r -a PRESET_ARRAY <<< "$PRESETS"
  if [[ "${#PRESET_ARRAY[@]}" -eq 0 ]]; then
    echo "[CG4 错误] --presets 不能为空" >&2
    exit 2
  fi
  for raw_p in "${PRESET_ARRAY[@]}"; do
    p="$(printf '%s' "$raw_p" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
    if [[ "$p" != "100m" && "$p" != "200m" ]]; then
      if [[ "$p" == "smoke" && "${MEMEX_CG4_ALLOW_SMOKE_PRESET:-0}" == "1" ]]; then
        :
      else
        echo "[CG4 错误] 不支持的规模预设 '$p'（仅允许 100m、200m 或 100m,200m）" >&2
        exit 2
      fi
    fi
    SCALE_JSON="$TARGET_OUT_DIR/scale-${p}-effective-assembly.json"
    SCALE_MD="$TARGET_OUT_DIR/scale-${p}-effective-assembly.md"
    echo "[CG4 步骤 2] 运行大规模有效窗口装配基准 (--preset $p --require-pass)..."
    set +e
    node --import ./test/register.mjs scripts/extra-context-scale-assembly.mjs \
      --preset "$p" \
      --require-pass \
      --out "$SCALE_JSON" \
      --out-md "$SCALE_MD"
    SCALE_RC=$?
    set -e
    record_step "scale_assembly_${p}" "node --import ./test/register.mjs scripts/extra-context-scale-assembly.mjs --preset ${p} --require-pass" "$SCALE_RC"
    [[ -f "$SCALE_JSON" ]] && ARTIFACT_PATHS+=("$SCALE_JSON")
    [[ -f "$SCALE_MD" ]] && ARTIFACT_PATHS+=("$SCALE_MD")
    if [[ "$SCALE_RC" -ne 0 ]]; then
      echo "[CG4 阻断] 预设 ${p} 装配未通过（退出码 ${SCALE_RC}）。" >&2
      FINAL_EXIT_CODE="$SCALE_RC"
      break
    fi
  done
fi

QA_RECEIPT_PATH="$TARGET_OUT_DIR/unsealed-600-qa-receipt.json"
if [[ "$RUN_QA" -eq 1 ]]; then
  echo "[CG4 步骤 3] 核验独立未拆封 600 题 QA 语料清单..."
  if [[ -z "$QA_MANIFEST" ]]; then
    echo "[CG4 阻断] 未传入 --qa-manifest <path>（如仅分步运行规模基准请显式指定 --scale-only 或 --skip-qa）。严禁伪造 QA PASS 回执！" >&2
    python3 -W error - "$QA_RECEIPT_PATH" "$GIT_HEAD" <<'PY'
from datetime import datetime, timezone
import json, pathlib, sys

receipt = {
    "schemaVersion": "memex-extra-context-goals-v1.0",
    "evaluationTier": "offline_mechanism_only",
    "taskLevelImprovementClaimed": False,
    "taskGoals": None,
    "status": "BLOCKED",
    "totalQueries": 0,
    "unsealedIndependentCorpus": False,
    "falseAcceptances": None,
    "manifestSha256": None,
    "evaluatedCommit": sys.argv[2],
    "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "blockReason": "missing_qa_manifest_argument",
}
pathlib.Path(sys.argv[1]).write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY
    ARTIFACT_PATHS+=("$QA_RECEIPT_PATH")
    record_step "validate_qa_manifest" "missing --qa-manifest" 3
    [[ "$FINAL_EXIT_CODE" -eq 0 ]] && FINAL_EXIT_CODE=3
  elif [[ ! -f "$QA_MANIFEST" ]]; then
    echo "[CG4 错误] 找不到指定的 --qa-manifest 文件: $QA_MANIFEST" >&2
    record_step "validate_qa_manifest" "python3 -W error scripts/validate-qa-manifest.py --manifest $QA_MANIFEST --require-unsealed" 2
    [[ "$FINAL_EXIT_CODE" -eq 0 ]] && FINAL_EXIT_CODE=2
  else
    QA_VAL_STDOUT="$(mktemp "${TMPDIR:-/tmp}/memex-cg4-qaval.XXXXXX.json")"
    set +e
    python3 -W error scripts/validate-qa-manifest.py \
      --manifest "$QA_MANIFEST" \
      --require-unsealed >"$QA_VAL_STDOUT"
    QA_VAL_RC=$?
    set -e
    record_step "validate_qa_manifest" "python3 -W error scripts/validate-qa-manifest.py --manifest $QA_MANIFEST --require-unsealed" "$QA_VAL_RC"

    set +e
    python3 -W error - "$QA_MANIFEST" "$QA_VAL_RC" "$QA_VAL_STDOUT" "$QA_EVAL_RESULTS" "$GIT_HEAD" "$QA_RECEIPT_PATH" <<'PY'
from datetime import datetime, timezone
import hashlib, json, pathlib, sys

manifest_path = pathlib.Path(sys.argv[1])
val_rc = int(sys.argv[2])
val_stdout_path = pathlib.Path(sys.argv[3])
eval_results_arg = sys.argv[4]
git_head = sys.argv[5]
out_path = pathlib.Path(sys.argv[6])

manifest_sha = hashlib.sha256(manifest_path.read_bytes()).hexdigest()
generated_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

val_payload = {}
if val_stdout_path.is_file() and val_stdout_path.read_text(encoding="utf-8").strip():
    val_payload = json.loads(val_stdout_path.read_text(encoding="utf-8"))

status = "BLOCKED"
total_queries = int(val_payload.get("holdout_count") or 0)
unsealed_ok = bool(val_rc == 0 and val_payload.get("ready_for_g2_pass") is True)
false_acceptances = None
block_reason = None
exit_code = 0

if not unsealed_ok:
    status = "BLOCKED"
    unsealed_ok = False
    block_reason = str(val_payload.get("reason") or f"validate_qa_manifest_exit_{val_rc}")
    exit_code = 3 if val_rc == 0 else val_rc
elif not eval_results_arg:
    status = "BLOCKED"
    block_reason = "awaiting_real_qa_evaluation_results"
    exit_code = 3
else:
    res_path = pathlib.Path(eval_results_arg)
    if not res_path.is_file():
        status = "BLOCKED"
        block_reason = f"qa_eval_results_not_found:{eval_results_arg}"
        exit_code = 2
    else:
        ev = json.loads(res_path.read_text(encoding="utf-8"))
        if not isinstance(ev, dict):
            raise ValueError("qa-eval-results must be a JSON object")
        if any(bool(ev.get(flag, False)) for flag in ("simulated", "placeholder", "mock", "forged")):
            raise ValueError("qa-eval-results marked as simulated/placeholder; refusing to mint PASS receipt")
        if ev.get("manifestSha256") is not None and str(ev["manifestSha256"]).strip().lower() != manifest_sha:
            raise ValueError("qa-eval-results manifestSha256 mismatch against --qa-manifest")
        tq = ev.get("totalQueries")
        fa = ev.get("falseAcceptances")
        if isinstance(tq, bool) or not isinstance(tq, int) or tq < 600 or tq != total_queries:
            raise ValueError(f"qa-eval-results totalQueries invalid: {tq!r} (expected {total_queries} >= 600)")
        if isinstance(fa, bool) or not isinstance(fa, int) or fa < 0:
            raise ValueError(f"qa-eval-results falseAcceptances must be non-negative int, got {fa!r}")
        if ev.get("unsealedIndependentCorpus") is False:
            raise ValueError("qa-eval-results explicitly marked unsealedIndependentCorpus=False")
        total_queries = tq
        false_acceptances = fa
        if fa == 0:
            status = "PASS"
            exit_code = 0
        else:
            status = "FAIL"
            block_reason = f"nonzero_false_acceptances:{fa}"
            exit_code = 4

receipt = {
    "schemaVersion": "memex-extra-context-goals-v1.0",
    "evaluationTier": "offline_mechanism_only",
    "taskLevelImprovementClaimed": False,
    "taskGoals": None,
    "status": status,
    "totalQueries": total_queries,
    "unsealedIndependentCorpus": unsealed_ok,
    "falseAcceptances": false_acceptances,
    "manifestSha256": manifest_sha,
    "evaluatedCommit": git_head,
    "generatedAt": generated_at,
    "validatorSummary": val_payload,
}
if block_reason is not None:
    receipt["blockReason"] = block_reason

out_path.write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
raise SystemExit(exit_code)
PY
    QA_RECEIPT_RC=$?
    set -e
    rm -f "$QA_VAL_STDOUT"
    [[ -f "$QA_RECEIPT_PATH" ]] && ARTIFACT_PATHS+=("$QA_RECEIPT_PATH")
    record_step "build_unsealed_qa_receipt" "generate unsealed-600-qa-receipt.json" "$QA_RECEIPT_RC"
    if [[ "$QA_RECEIPT_RC" -ne 0 ]]; then
      echo "[CG4 阻断] 600 题 QA 回执状态未达 PASS（退出码 ${QA_RECEIPT_RC}），详见: $QA_RECEIPT_PATH" >&2
      [[ "$FINAL_EXIT_CODE" -eq 0 ]] && FINAL_EXIT_CODE="$QA_RECEIPT_RC"
    fi
  fi
fi

OFFLINE_RECEIPT_CANDIDATE="$TARGET_OUT_DIR/offline-mechanism-receipt.json"
if [[ ! -f "$OFFLINE_RECEIPT_CANDIDATE" ]]; then
  OFFLINE_RECEIPT_CANDIDATE="$REPO_ROOT/docs/research/v0.68/offline-mechanism-receipt.json"
fi
SCALE_10M_CANDIDATE="$TARGET_OUT_DIR/scale-10m-effective-assembly.json"
if [[ ! -f "$SCALE_10M_CANDIDATE" ]]; then
  SCALE_10M_CANDIDATE="$REPO_ROOT/docs/research/v0.68/scale-10m-effective-assembly.json"
fi

SCALE_CG4_CANDIDATE=""
if [[ -f "$TARGET_OUT_DIR/scale-200m-effective-assembly.json" ]]; then
  SCALE_CG4_CANDIDATE="$TARGET_OUT_DIR/scale-200m-effective-assembly.json"
elif [[ -f "$TARGET_OUT_DIR/scale-100m-effective-assembly.json" ]]; then
  SCALE_CG4_CANDIDATE="$TARGET_OUT_DIR/scale-100m-effective-assembly.json"
fi

GATE_AUDIT_JSON="$TARGET_OUT_DIR/cg4-release-gate-audit.json"
GATE_AUDIT_MD="$TARGET_OUT_DIR/cg4-release-gate-audit.md"
CG4_GATE_STATUS="NOT_AUDITED"

if [[ -f "$OFFLINE_RECEIPT_CANDIDATE" ]]; then
  GATE_ARGS=(
    --offline-receipt "$OFFLINE_RECEIPT_CANDIDATE"
    --mode offline_ci
    --out-json "$GATE_AUDIT_JSON"
    --out-md "$GATE_AUDIT_MD"
  )
  [[ -f "$SCALE_10M_CANDIDATE" ]] && GATE_ARGS+=(--scale-10m-receipt "$SCALE_10M_CANDIDATE")
  [[ -n "$SCALE_CG4_CANDIDATE" && -f "$SCALE_CG4_CANDIDATE" ]] && GATE_ARGS+=(--scale-100m-receipt "$SCALE_CG4_CANDIDATE")
  [[ -f "$QA_RECEIPT_PATH" ]] && GATE_ARGS+=(--unsealed-qa-receipt "$QA_RECEIPT_PATH")

  echo "[CG4 步骤 4] 调用 check-v068-release-gates.py 审计 CG4 门禁状态..."
  set +e
  python3 -W error scripts/check-v068-release-gates.py "${GATE_ARGS[@]}"
  GATE_RC=$?
  set -e
  record_step "audit_cg4_gate" "python3 -W error scripts/check-v068-release-gates.py" "$GATE_RC"
  [[ -f "$GATE_AUDIT_JSON" ]] && ARTIFACT_PATHS+=("$GATE_AUDIT_JSON")
  [[ -f "$GATE_AUDIT_MD" ]] && ARTIFACT_PATHS+=("$GATE_AUDIT_MD")

  if [[ -f "$GATE_AUDIT_JSON" ]]; then
    CG4_GATE_STATUS="$(python3 -W error - "$GATE_AUDIT_JSON" <<'PY'
import json, pathlib, sys
doc = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
print(doc.get("gates", {}).get("CG4", {}).get("status", "UNKNOWN"))
PY
)"
  fi
  if [[ "$GATE_RC" -ne 0 && "$FINAL_EXIT_CODE" -eq 0 ]]; then
    FINAL_EXIT_CODE="$GATE_RC"
  fi
  if [[ "$RUN_SCALE" -eq 1 && "$RUN_QA" -eq 1 && "$CG4_GATE_STATUS" != "PASS" && "$FINAL_EXIT_CODE" -eq 0 ]]; then
    FINAL_EXIT_CODE=2
  fi
fi

EXEC_MANIFEST_PATH="$TARGET_OUT_DIR/cg4-execution-manifest.json"
python3 -W error - \
  "$EXEC_MANIFEST_PATH" \
  "$STEP_LOG_JSONL" \
  "$GIT_HEAD" \
  "$GIT_CLEAN" \
  "$NODE_VERSION" \
  "$PYTHON_VERSION" \
  "$OS_KERNEL" \
  "$RAM_BYTES" \
  "$RAM_GIB" \
  "$CG4_GATE_STATUS" \
  "$FINAL_EXIT_CODE" \
  "${ARTIFACT_PATHS[@]:-}" <<'PY'
from datetime import datetime, timezone
import hashlib, json, pathlib, sys

out_manifest = pathlib.Path(sys.argv[1])
step_log = pathlib.Path(sys.argv[2])
git_head = sys.argv[3]
git_clean = sys.argv[4] == "true"
node_ver = sys.argv[5]
py_ver = sys.argv[6]
os_kernel = sys.argv[7]
ram_bytes = int(sys.argv[8])
ram_gib = float(sys.argv[9])
cg4_status = sys.argv[10]
final_rc = int(sys.argv[11])
raw_paths = [p for p in sys.argv[12:] if p]

steps = []
if step_log.is_file():
    for line in step_log.read_text(encoding="utf-8").splitlines():
        if line.strip():
            steps.append(json.loads(line))

artifacts = []
seen = set()
for raw in raw_paths:
    fp = pathlib.Path(raw)
    if not fp.is_file():
        continue
    resolved = str(fp.resolve())
    if resolved in seen:
        continue
    seen.add(resolved)
    data = fp.read_bytes()
    artifacts.append({
        "fileName": fp.name,
        "path": str(fp),
        "sizeBytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
    })

manifest = {
    "schemaVersion": "memex-v0.68-cg4-execution-manifest-v1.0",
    "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "environment": {
        "gitHead": git_head,
        "gitWorktreeClean": git_clean,
        "nodeVersion": node_ver,
        "pythonVersion": py_ver,
        "osKernel": os_kernel,
        "detectedRamBytes": ram_bytes,
        "detectedRamGiB": ram_gib,
    },
    "cg4GateStatus": cg4_status,
    "overallExitCode": final_rc,
    "steps": steps,
    "artifacts": artifacts,
}
out_manifest.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY

echo "[CG4 完成] 执行清单已生成: $EXEC_MANIFEST_PATH (CG4 状态: ${CG4_GATE_STATUS}, 退出码: ${FINAL_EXIT_CODE})"
exit "$FINAL_EXIT_CODE"
