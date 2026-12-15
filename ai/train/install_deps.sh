#!/usr/bin/env bash
# ======================================================================
# BTOS LoRA — DGX Spark 依赖一键安装
#
# 设计原则：
#   1. bitsandbytes 不锁版本 — aarch64 轮子跳过了 0.43.0，torch 已经装了 0.50.2
#   2. trl/peft/accelerate/datasets/transformers 先装 — 不依赖 Unsloth
#   3. Unsloth 最后尝试（PyPI 包，不用 git clone）— 失败不致命，脚本会 fallback
#   4. 所有 pip 命令绕过内网 proxy（/etc/pip.conf 里的 10.10.80.70:7899 挂了）
#
# 用法（在 DGX Spark 上）：
#   source ~/venv/bin/activate          # 先激活已有 venv
#   bash install_deps.sh               # 一键装完所有依赖
# ======================================================================

set -euo pipefail

# ===== 屏蔽 proxy（/etc/pip.conf 里的内网 proxy 挂了）=====
export PIP_PROXY="" HTTP_PROXY="" HTTPS_PROXY="" http_proxy="" https_proxy=""
export PIP_INDEX_URL="https://pypi.org/simple/"

PIP="python -m pip --proxy '' --no-cache-dir"

echo "============================================================"
echo "BTOS LoRA — DGX Spark 依赖安装"
echo "============================================================"
echo "  python: $(which python)"
echo "  python_version: $(python -c 'import sys; print(sys.version.split()[0])')"
echo "  pip: $(python -m pip --version)"
echo ""
echo "  proxy: 已屏蔽（走直连 PyPI）"
echo "============================================================"

# ===== Step 0: 确认 PyTorch + CUDA 状态 =====
echo ""
echo "[0] 确认 PyTorch + CUDA..."
python -c "
import torch
print(f'  torch={torch.__version__}')
print(f'  cuda={torch.cuda.is_available()}')
print(f'  gpus={torch.cuda.device_count()}')
if torch.cuda.is_available():
    print(f'  gpu_name={torch.cuda.get_device_name(0)}')
    print(f'  sm_cap={torch.cuda.get_device_capability(0)}')
print(f'  bitsandbytes: ', end='')
try:
    import bitsandbytes
    print(f'{bitsandbytes.__version__} ✅')
except ImportError:
    print('missing ❌')
"

# ===== Step 1: 装 bitsandbytes（不锁版本！aarch64 轮子 0.43.0 不存在）=====
echo ""
echo "[1] bitsandbytes（不锁版本，避免 0.43.0 无 ARM 轮子问题）..."
$PIP install --upgrade bitsandbytes 2>&1 | tail -3

# ===== Step 2: 装核心训练依赖（trl, peft, accelerate, datasets, transformers）=====
echo ""
echo "[2] 核心训练依赖（trl + peft + accelerate + datasets + transformers）..."
# 不指定 bitsandbytes 版本让 pip 自己解析（会用已有的 0.50.2）
$PIP install trl peft accelerate 'datasets>=2.18' 'transformers>=4.40' 'sentencepiece>=0.2' 2>&1 | tail -5

# ===== Step 3: 尝试装 Unsloth（PyPI 包，不是 git clone）=====
echo ""
echo "[3] Unsloth（PyPI 包，尝试中...）"
if $PIP install 'unsloth[colab-new]' 2>&1 | tail -5; then
    echo "  ✅ Unsloth 安装成功"
    UNSLOTH_OK=true
else
    echo "  ⚠️  Unsloth 安装失败（不致命）— 将 fallback 到原生 peft+trl"
    UNSLOTH_OK=false
fi

# ===== Step 4: 最终验证 =====
echo ""
echo "============================================================"
echo "[4] 最终验证"
echo "============================================================"
python -c "
import torch
print(f'  torch={torch.__version__} cuda={torch.cuda.is_available()}')
print(f'  gpu={torch.cuda.get_device_name(0) if torch.cuda.is_available() else \"N/A\"}')

pkgs = ['trl', 'peft', 'accelerate', 'datasets', 'transformers', 'bitsandbytes']
for p in pkgs:
    try:
        mod = __import__(p)
        ver = getattr(mod, '__version__', '?')
        print(f'  ✅ {p}={ver}')
    except ImportError:
        print(f'  ❌ {p} MISSING')

try:
    import unsloth
    print(f'  ✅ unsloth={getattr(unsloth, \"__version__\", \"?\")}')
except ImportError:
    print(f'  ⚠️  unsloth — 将用原生 peft+trl（训练脚本已做 fallback）')
"

echo ""
echo "============================================================"
echo "✅ 依赖安装完成！下一步："
echo "  1. scp 训练数据 + 脚本到 DGX"
echo "  2. python sanity_check.py        # 跑 100 step sanity"
echo "  3. python train_btos_dgx_spark.py --sanity-check  # 集群版 sanity"
echo "============================================================"
