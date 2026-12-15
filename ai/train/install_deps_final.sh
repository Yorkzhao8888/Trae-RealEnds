#!/usr/bin/env bash
set -euo pipefail

# 屏蔽挂了的内网 proxy — 只用环境变量，不用 --proxy 参数（避免引号陷阱）
export PIP_PROXY=
export HTTP_PROXY=
export HTTPS_PROXY=
export http_proxy=
export https_proxy=
export PIP_INDEX_URL=https://pypi.org/simple/

echo "============================================================"
echo "BTOS LoRA 依赖安装"
echo "============================================================"
echo "python: $(which python)"

# 用 python -m pip 确保绑定当前 venv 的解释器（经验 71098）
PIP_CMD="python -m pip"

# === Step 0: 先看真实状态 ===
echo ""
echo "[0/4] 现状检查"
echo "------------------------------------------------------------"
python -m pip list 2>/dev/null | grep -iE "torch|bitsandbytes|trl|peft|accelerate|transformers|datasets" || true
echo "------------------------------------------------------------"
python -c "
import torch
print(f'torch={torch.__version__}  cuda={torch.cuda.is_available()}')
print(f'gpu={torch.cuda.get_device_name(0) if torch.cuda.is_available() else \"N/A\"}')
for p in ['bitsandbytes','trl','peft','accelerate','datasets','transformers']:
    try:
        m = __import__(p)
        print(f'  OK  {p}={getattr(m, \"__version__\", \"?\")}')
    except ImportError:
        print(f'  MISS  {p}')
"

# === Step 1: bitsandbytes ===
echo ""
echo "[1/4] bitsandbytes"
if python -c "import bitsandbytes; print(bitsandbytes.__version__)" 2>/dev/null; then
    echo "  已装，跳过"
else
    echo "  安装 bitsandbytes..."
    $PIP_CMD install bitsandbytes 2>&1 | tail -5
fi

# === Step 2: 核心训练依赖 ===
echo ""
echo "[2/4] 核心依赖 (trl peft accelerate datasets transformers)"
$PIP_CMD install trl peft accelerate 'datasets>=2.18' 'transformers>=4.40' 'sentencepiece>=0.2' 2>&1 | tail -5

# === Step 3: Unsloth (PyPI 包，不是 git clone) ===
echo ""
echo "[3/4] Unsloth (PyPI 包)"
if $PIP_CMD install 'unsloth[colab-new]' 2>&1 | tail -3; then
    echo "  Unsloth 安装成功 ✅"
else
    echo "  Unsloth 装不上 — 训练脚本已做 fallback，不影响"
fi

# === Step 4: 最终验证 ===
echo ""
echo "[4/4] 最终验证"
echo "============================================================"
python -c "
import torch
print(f'torch={torch.__version__}  cuda={torch.cuda.is_available()}')
print(f'gpu={torch.cuda.get_device_name(0) if torch.cuda.is_available() else \"N/A\"}')
for p in ['trl','peft','accelerate','datasets','transformers','bitsandbytes']:
    try:
        m = __import__(p)
        print(f'  OK  {p}={getattr(m, \"__version__\", \"?\")}')
    except ImportError:
        print(f'  MISS  {p}  <-- 需要装')
try:
    import unsloth
    print('  OK  unsloth (fast mode)')
except ImportError:
    print('  FALL  unsloth 不可用 — 将用原生 peft+trl (功能等价)')
"
echo "============================================================"
echo "完成！下一步：拷训练数据 + 跑 sanity check"
