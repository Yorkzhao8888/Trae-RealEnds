#!/usr/bin/env bash
# BTOS LoRA — DGX Spark 训练启动（纯 bash）
# 用法：bash step2_run_train.sh [sanity|full]
set -euo pipefail

MODE="${1:-sanity}"
export PIP_PROXY="" HTTP_PROXY="" HTTPS_PROXY="" http_proxy="" https_proxy=""
export BTOS_JSONL="${BTOS_JSONL:-btos-lora-train.jsonl}"

echo "============================================================"
echo "BTOS LoRA 训练启动"
echo "============================================================"
echo "模式: $MODE"
echo "数据: $BTOS_JSONL"

# 找训练脚本（和本脚本同目录）
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SANITY_PY="$SCRIPT_DIR/sanity_check.py"
FULL_PY="$SCRIPT_DIR/train_btos_dgx_spark.py"

case "$MODE" in
    sanity)
        echo ""
        echo "⚠️  SANITY CHECK — 100 step, 预计 3-5 min"
        python "$SANITY_PY" 2>&1 | tee /tmp/btos_sanity.log
        echo ""
        echo "===== Sanity 结果 ====="
        tail -20 /tmp/btos_sanity.log
        ;;
    full)
        echo ""
        echo "🚀  FULL TRAINING — 439 条 × 3 epoch"
        python "$FULL_PY" 2>&1 | tee /tmp/btos_full.log
        echo ""
        echo "===== Full 结果 ====="
        tail -30 /tmp/btos_full.log
        ;;
    *)
        echo "用法: $0 {sanity|full}"
        exit 1
        ;;
esac
echo "============================================================"
echo "日志: /tmp/btos_${MODE}.log"
