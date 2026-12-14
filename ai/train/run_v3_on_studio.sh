#!/bin/bash
set -euo pipefail

DATA="$HOME/btos-data"
MODEL="$HOME/models/qwen35-4bit"
OUT="$HOME/btos-data-v3"
ADAPTER="$HOME/btos-lora-v3"
PY="$HOME/mlxenv/bin/python"
SHA_PREFIX="fe68e8f97c60c306"

fail() { echo "✗ $*"; exit 1; }

echo "== 1. 环境自检 =="
[ -d "$DATA" ]            || fail "找不到 $DATA —— 这台不是 Mac Studio，请在 zfj@10.10.80.246 上运行"
[ -f "$DATA/train.jsonl" ] || fail "缺 $DATA/train.jsonl（v2 的 516 条训练集）"
[ -f "$DATA/valid.jsonl" ] || fail "缺 $DATA/valid.jsonl（43 条验证集）"
[ -d "$MODEL" ]           || fail "缺 4bit 模型 $MODEL"
[ -x "$PY" ]              || fail "缺 mlx 环境 $PY"

echo "  数据目录 $DATA"
echo "  模型目录 $MODEL"
echo "  基线 train $(wc -l < "$DATA/train.jsonl") 条"

echo "== 2. 准备 v3 增量 =="
ADD="$DATA/btos-v3-additions.jsonl"
if [ -f "$ADD" ] && [ "$(shasum -a 256 "$ADD" | cut -c1-16)" = "$SHA_PREFIX" ]; then
  echo "  本地已有增量文件，跳过下载"
elif [ -n "${PAT:-}" ]; then
  echo "  本地无文件，尝试从 GitHub 下载"
  curl -fsSL --connect-timeout 15 -H "Authorization: Bearer $PAT" \
    -o "$ADD" \
    https://raw.githubusercontent.com/Yorkzhao8888/Trae-RealEnds/main/ai/btos-v3-additions-all.jsonl \
    || fail "下载失败且本地无可用文件。请在能上网的机器上下载后 scp 到 $ADD"
else
  fail "缺 $ADD，且未提供 PAT。请先 scp 该文件到 $DATA/"
fi

GOT=$(shasum -a 256 "$ADD" | cut -c1-16)
[ "$GOT" = "$SHA_PREFIX" ] || fail "sha256 不符，期望 $SHA_PREFIX 实际 $GOT"
echo "  ✓ 校验通过 $(wc -l < "$ADD") 条"

echo "== 3. 合并数据集 =="
mkdir -p "$OUT"
cat "$DATA/train.jsonl" "$DATA/btos-v3-additions.jsonl" > "$OUT/train.jsonl"
cp "$DATA/valid.jsonl" "$OUT/valid.jsonl"
echo "  train $(wc -l < "$OUT/train.jsonl") 条 / valid $(wc -l < "$OUT/valid.jsonl") 条"

"$PY" - "$OUT" <<'PY'
import json, os, sys
d = sys.argv[1]
for f in ("train.jsonl", "valid.jsonl"):
    p = os.path.join(d, f)
    n = 0
    for i, line in enumerate(open(p, encoding="utf-8"), 1):
        r = json.loads(line)
        assert r["messages"][0]["role"] == "system", (f, i, "缺 system")
        assert r["messages"][-1]["role"] == "assistant", (f, i, "末条非 assistant")
        n += 1
    print(f"  ✓ {f} {n} 条，JSON 与角色合法")
PY

echo "== 4. 启动训练 =="
if pgrep -f "mlx_lm lora" > /dev/null; then
  fail "已有 mlx_lm lora 进程在跑，先停掉再执行"
fi
if [ -e "$ADAPTER/adapters.safetensors" ]; then
  fail "$ADAPTER 已有权重，避免覆盖。确认要重训请先重命名该目录"
fi

nohup "$PY" -m mlx_lm lora \
  --model "$MODEL" \
  --train --data "$OUT" \
  --adapter-path "$ADAPTER" \
  --num-layers 16 --batch-size 1 --iters 920 \
  --max-seq-length 768 --grad-checkpoint \
  --save-every 50 --mask-prompt \
  --clear-cache-threshold 0.1 \
  > /tmp/train_v3.log 2>&1 &

PID=$!
echo "  PID $PID"
echo "  日志 /tmp/train_v3.log"
sleep 45

if kill -0 "$PID" 2>/dev/null; then
  echo "  ✓ 45 秒后仍存活，训练已进入迭代"
  echo "----- 日志尾部 -----"
  tail -n 15 /tmp/train_v3.log
else
  echo "  ✗ 进程已退出，日志尾部："
  tail -n 30 /tmp/train_v3.log
  exit 1
fi
