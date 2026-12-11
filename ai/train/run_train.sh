#!/usr/bin/env bash
# ======================================================================
# BTOS LoRA 微调 — DGX Spark 一键启动脚本
#
# 用法（SSH 到任意一台 DGX Spark 节点后）：
#
#   1. 先把训练数据和脚本拷过去（假设 Mac Studio 上有仓库）：
#        scp -r ai dgx-node-01:~/btos-train/
#
#   2. 先跑 SANITY CHECK（5 条数据 × 1 step，~2-5 分钟）：
#        bash run_train.sh sanity
#
#   3. sanity check 通过后，跑全量训练（439 条 × 3 epoch，~4-6 小时）：
#        bash run_train.sh full
#
#   4. 断点续训（如果 SSH 断了或中途挂了）：
#        bash run_train.sh resume
#
#   5. 实时看日志：
#        tail -f /mnt/nvme/btos-lora-output/train.log
#
# ======================================================================

set -euo pipefail

# ====== 配置 ======
BTOS_MODEL="${BTOS_MODEL:-deepseek-v4-flash}"
BTOS_TRAIN_DATA="${BTOS_TRAIN_DATA:-$(dirname "$0")/btos-lora-train.jsonl}"
BTOS_OUTPUT_DIR="${BTOS_OUTPUT_DIR:-/mnt/nvme/btos-lora-output}"
NPROC_PER_NODE="${NPROC_PER_NODE:-1}"
RDZV_PORT="${RDZV_PORT:-29500}"

# ====== 集群配置（NVIDIA Sync 自动探测，也可以手动指定）======
# 如果 NVIDIA Sync 已经帮你建好了集群，下面这行会拿到正确的 rank/world_size
WORLD_SIZE="${WORLD_SIZE:-$(sync cluster info --json 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("node_count", 1))' 2>/dev/null || echo 1)}"
MASTER_ADDR="${MASTER_ADDR:-$(hostname -I | awk '{print $1}')}"
MASTER_PORT="${MASTER_PORT:-$RDZV_PORT}"

echo "============================================================"
echo "BTOS LoRA Fine-Tune Launcher"
echo "============================================================"
echo "  model:       $BTOS_MODEL"
echo "  data:        $BTOS_TRAIN_DATA"
echo "  output:      $BTOS_OUTPUT_DIR"
echo "  nodes:       $WORLD_SIZE (world_size)"
echo "  master:      $MASTER_ADDR:$MASTER_PORT"
echo "  nproc/node:  $NPROC_PER_NODE"
echo "============================================================"

# ====== 先做设备层自检（经验 1308714：nvidia-smi 先查）======
echo ""
echo "[preflight] nvidia-smi..."
if ! command -v nvidia-smi &>/dev/null; then
  echo "❌ nvidia-smi 找不到 — 你确定在 DGX Spark 上跑吗？"
  exit 1
fi
nvidia-smi | head -15

echo ""
echo "[preflight] /dev/nvidia*..."
ls -la /dev/nvidia* 2>/dev/null || {
  echo "❌ /dev/nvidia* 没挂载 — CUDA driver 没加载"
  exit 1
}

echo ""
echo "[preflight] python + torch + cuda..."
PY="$(which python3)"
echo "  python: $PY"
$PY -c "import torch; print(f'  torch: {torch.__version__}'); print(f'  cuda:  {torch.cuda.is_available()}'); print(f'  gpus:  {torch.cuda.device_count()}')"

echo ""
echo "[preflight] 关键依赖..."
for pkg in unsloth trl peft datasets transformers; do
  if $PY -c "import $pkg" 2>/dev/null; then
    echo "  ✅ $pkg"
  else
    echo "  ❌ $pkg 缺失 — 跑: pip install $pkg"
    exit 1
  fi
done

echo ""
echo "[preflight] 训练数据..."
if [ ! -f "$BTOS_TRAIN_DATA" ]; then
  echo "❌ $BTOS_TRAIN_DATA 不存在"
  echo "   先把 ai/btos-lora-train.jsonl 拷过来"
  exit 1
fi
LINE_COUNT=$(wc -l < "$BTOS_TRAIN_DATA")
echo "  ✅ $BTOS_TRAIN_DATA ($LINE_COUNT 条)"

echo ""
echo "[preflight] 输出目录..."
mkdir -p "$BTOS_OUTPUT_DIR"
if [ -w "$BTOS_OUTPUT_DIR" ]; then
  echo "  ✅ $BTOS_OUTPUT_DIR 可写"
else
  echo "❌ $BTOS_OUTPUT_DIR 不可写 — 检查权限或改 BTOS_OUTPUT_DIR"
  exit 1
fi

# ====== 根据模式决定参数 ======
MODE="${1:-full}"

case "$MODE" in
  sanity)
    echo ""
    echo "⚠️  SANITY CHECK 模式 — 5 条数据 × 1 step"
    EP_ARGS="--sanity-check"
    LOG_SUFFIX="sanity"
    ;;
  full)
    echo ""
    echo "🚀  FULL TRAINING 模式 — 439 条 × 3 epoch"
    EP_ARGS=""
    LOG_SUFFIX="full"
    ;;
  resume)
    echo ""
    echo "🔄  RESUME 模式 — 从断点续训"
    EP_ARGS="--resume"
    LOG_SUFFIX="resume"
    ;;
  *)
    echo "用法: $0 {sanity|full|resume}"
    exit 1
    ;;
esac

# ====== 启动训练（用 torchrun 分布式，DGX Spark NVIDIA Sync 自动同步）======
LOG_FILE="$BTOS_OUTPUT_DIR/train_${LOG_SUFFIX}_$(date +%Y%m%d-%H%M%S).log"

echo ""
echo "启动训练，日志写入: $LOG_FILE"
echo ""
echo "实时看日志: tail -f $LOG_FILE"
echo "============================================================"

cd "$(dirname "$0")"

nohup torchrun \
  --nnodes="$WORLD_SIZE" \
  --nproc_per_node="$NPROC_PER_NODE" \
  --rdzv_backend=c10d \
  --rdzv_endpoint="$MASTER_ADDR:$MASTER_PORT" \
  train_btos_dgx_spark.py $EP_ARGS \
  > "$LOG_FILE" 2>&1 &

PID=$!
echo "训练已启动，PID=$PID"
echo ""
echo "完整命令（如果你想手动跑一遍）："
echo "  torchrun --nnodes=$WORLD_SIZE --nproc_per_node=$NPROC_PER_NODE \\"
echo "    --rdzv_backend=c10d --rdzv_endpoint=$MASTER_ADDR:$MASTER_PORT \\"
echo "    train_btos_dgx_spark.py $EP_ARGS"
echo ""
echo "============================================================"
echo "下一步："
echo "  1. tail -f $LOG_FILE              # 实时看训练日志"
echo "  2. ps aux | grep train_btos        # 确认进程还活着"
echo "  3. 训练完成后看 $BTOS_OUTPUT_DIR/adapter_model.safetensors"
echo "============================================================"
