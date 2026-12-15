#!/usr/bin/env bash
# BTOS LoRA — DGX Spark 依赖一键安装（纯 bash，兼容 zsh 执行 bash xxx.sh）
# 设计：绕过内网挂掉的 proxy、bitsandbytes 不锁版本、Unsloth 装不上不致命
set -euo pipefail

export PIP_PROXY="" HTTP_PROXY="" HTTPS_PROXY="" http_proxy="" https_proxy=""
PIP="python -m pip --proxy '' --no-cache-dir"

echo "============================================================"
echo "BTOS LoRA 依赖安装"
echo "============================================================"
echo "python: $(which python) | $(python -c 'import sys; print(sys.version.split()[0])')"

# Step 0: PyTorch + CUDA 健康检查
echo ""
echo "[0/4] PyTorch + CUDA 健康检查..."
python -c "
import torch
print(f'  torch={torch.__version__}')
print(f'  cuda={torch.cuda.is_available()}')
print(f'  gpu={torch.cuda.get_device_name(0) if torch.cuda.is_available() else \"N/A\"}')
try:
    import bitsandbytes
    print(f'  bitsandbytes={bitsandbytes.__version__}')
except ImportError:
    print('  bitsandbytes: 缺失')
"

# Step 1: bitsandbytes（不锁版本！aarch64 轮子 0.43.0 不存在）
echo ""
echo "[1/4] bitsandbytes（不锁版本）..."
$PIP install --upgrade bitsandbytes 2>&1 | tail -3

# Step 2: 核心训练依赖
echo ""
echo "[2/4] 核心依赖 (trl peft accelerate datasets transformers)..."
$PIP install trl peft accelerate 'datasets>=2.18' 'transformers>=4.40' 'sentencepiece>=0.2' 2>&1 | tail -5

# Step 3: 尝试 Unsloth（PyPI 包，不是 git clone）
echo ""
echo "[3/4] Unsloth (PyPI 包)..."
if $PIP install 'unsloth[colab-new]' 2>&1 | tail -3; then
    echo "  ✅ Unsloth 安装成功"
    UNSLOTH_OK=true
else
    echo "  ⚠️  Unsloth 装不上（不致命）— 训练脚本已做 fallback"
    UNSLOTH_OK=false
fi

# Step 4: 最终验证
echo ""
echo "[4/4] 最终验证"
echo "============================================================"
python -c "
import torch
print(f'torch={torch.__version__} cuda={torch.cuda.is_available()}')
print(f'gpu={torch.cuda.get_device_name(0) if torch.cuda.is_available() else \"N/A\"}')
for p in ['trl','peft','accelerate','datasets','transformers','bitsandbytes']:
    try:
        m=__import__(p); print(f'  ✅ {p}={getattr(m,\"__version__\",\"?\")}')
    except ImportError:
        print(f'  ❌ {p} MISSING')
try:
    import unsloth; print('  ✅ unsloth 已启用 (fast mode)')
except ImportError:
    print('  ⚠️  unsloth 不可用 — 将用原生 peft+trl (功能等价，稍慢)')
"
echo "============================================================"
echo "✅ 完成！下一步：scp 训练数据 + 脚本到 DGX 跑 sanity check"
