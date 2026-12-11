#!/usr/bin/env python3
"""
BTOS LoRA 微调脚本 — 针对 NVIDIA DGX Spark 4 节点集群（512GB 统一内存池）

适用硬件：4 × DGX Spark（GB10 Grace Blackwell SoC，128GB 统一内存 × 4 节点）
基座模型：DeepSeek V4 Flash（INT4 基座 ~166GB，QLoRA 4bit 总显存 ~280-340GB）
训练数据：ai/btos-lora-train.jsonl（439 条 ChatML 格式）

运行前必须：
  1. NVIDIA Sync 集群助手已创建集群：sync cluster create --name btos-cluster --nodes 4
  2. 数据已放到各节点同路径（或共享存储）
  3. DGX Spark 预装 NVIDIA AI 栈（Unsloth + PyTorch 2.4 + CUDA 12.8 + trl + peft）

启动命令（任意一台节点上跑）：
  torchrun --nnodes=4 --nproc_per_node=1 \
    --rdzv_backend=c10d --rdzv_endpoint=<node01-ip>:29500 \
    train_btos_dgx_spark.py --sanity-check   # 先跑 5 条自检
  torchrun --nnodes=4 --nproc_per_node=1 \
    --rdzv_backend=c10d --rdzv_endpoint=<node01-ip>:29500 \
    train_btos_dgx_spark.py                   # 全量 439 条训练
"""

import os
import sys
import argparse
import json
import time
from pathlib import Path

# ====== 强制用当前解释器（避免经验 286637 的"主进程 cmrx 子进程 base"漂移）======
PY = sys.executable
print(f"[init] python = {PY}")
print(f"[init] sys.path[0] = {sys.path[0]}")

# ====== 环境自检（经验 1308714：先查设备层可见性，再查框架层）======
def preflight_check():
    """DGX Spark 集群环境自检，任何一项不通过直接 exit 1"""
    errors = []

    # 1. PyTorch + CUDA 可见性
    try:
        import torch
        torch_ver = torch.__version__
        cuda_available = torch.cuda.is_available()
        cuda_count = torch.cuda.device_count() if cuda_available else 0
        print(f"[preflight] torch={torch_ver} cuda={cuda_available} gpus={cuda_count}")
        if not cuda_available:
            errors.append("CUDA 不可用 — 检查 DGX Spark CUDA driver 是否已加载 (nvidia-smi)")
        if cuda_count < 1:
            errors.append("看不到 GPU — /dev/nvidia* 是否挂载？")
    except ImportError:
        errors.append("torch 未安装 — DGX Spark 应预装 NVIDIA AI 栈")

    # 2. 关键依赖（Unsloth + trl + peft + datasets）
    for pkg, import_name in [
        ("unsloth", "unsloth"),
        ("trl", "trl"),
        ("peft", "peft"),
        ("datasets", "datasets"),
        ("transformers", "transformers"),
    ]:
        try:
            __import__(import_name)
        except ImportError:
            errors.append(f"{pkg} 未安装 — 跑 pip install {pkg}")

    # 3. 训练数据存在性
    train_path = os.environ.get("BTOS_TRAIN_DATA", "btos-lora-train.jsonl")
    if not os.path.exists(train_path):
        errors.append(f"训练数据不存在: {train_path}")
    else:
        with open(train_path) as f:
            line_count = sum(1 for _ in f)
        print(f"[preflight] 训练数据: {train_path} ({line_count} 条)")
        if line_count < 5:
            errors.append(f"训练数据太少（{line_count} 条 < 5）")

    # 4. 输出目录可写
    output_dir = os.environ.get("BTOS_OUTPUT_DIR", "/mnt/nvme/btos-lora-output")
    try:
        os.makedirs(output_dir, exist_ok=True)
        # 实际写测试
        test_file = Path(output_dir) / ".write_test"
        test_file.write_text("ok")
        test_file.unlink()
        print(f"[preflight] 输出目录可写: {output_dir}")
    except Exception as e:
        errors.append(f"输出目录不可写 {output_dir}: {e}")

    if errors:
        print("\n❌ PREFLIGHT FAILED:")
        for e in errors:
            print(f"  - {e}")
        sys.exit(1)

    print("✅ PREFLIGHT PASSED")
    return train_path, output_dir


# ====== 训练参数（针对 DGX Spark 512GB 集群 + 439 条数据调优）======
def get_config():
    return {
        "model_name": os.environ.get("BTOS_MODEL", "deepseek-v4-flash"),
        "max_seq_length": 2048,          # 439 条都是短问答
        "load_in_4bit": True,              # 必须 QLoRA，否则 OOM
        "dtype": None,                      # 自动选 Blackwell 最优 (bf16)
        # LoRA 参数
        "lora_rank": 16,                    # rank=16 — 439 条数据别设大了，防过拟合
        "lora_alpha": 32,                   # alpha = 2 × rank（Unsloth 推荐）
        "lora_dropout": 0,                  # 小数据集别 dropout
        # 训练参数
        "per_device_batch_size": 2,         # 每台 DGX batch=2，集群总 batch=8
        "gradient_accumulation_steps": 2,   # 等效 batch=16
        "warmup_steps": 5,                  # 数据量小
        "num_train_epochs": 3,              # 3 epoch 足够
        "learning_rate": 2e-4,              # Unsloth 推荐 QLoRA 用 2e-4
        # DGX Spark 集群特化
        "bf16": True,                       # Blackwell 上 bf16 比 fp16 快
        "fp16": False,                      # 关掉 fp16
        "gradient_checkpointing": True,     # 省显存（训练时间换空间）
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--sanity-check", action="store_true",
                        help="只用前 5 条数据跑 1 个 step，验证训练流程能通")
    parser.add_argument("--resume", action="store_true",
                        help="从断点续训（output_dir 里找 checkpoint-*）")
    parser.add_argument("--epochs", type=int, default=None,
                        help="覆盖默认 epoch 数")
    args = parser.parse_args()

    train_path, output_dir = preflight_check()
    cfg = get_config()

    # 参数覆盖
    if args.epochs is not None:
        cfg["num_train_epochs"] = args.epochs
    if args.sanity_check:
        print("\n⚠️  SANITY CHECK 模式 — 只用前 5 条数据 + 1 step")
        cfg["num_train_epochs"] = 1
        cfg["per_device_batch_size"] = 1
        cfg["gradient_accumulation_steps"] = 1

    print(f"\n{'='*60}")
    print(f"BTOS LoRA Fine-Tune — DGX Spark 4-Node Cluster")
    print(f"{'='*60}")
    print(f"  model:       {cfg['model_name']}")
    print(f"  data:        {train_path}")
    print(f"  output:      {output_dir}")
    print(f"  lora_rank:   {cfg['lora_rank']}")
    print(f"  batch/step:  {cfg['per_device_batch_size']} × {cfg['gradient_accumulation_steps']} = {cfg['per_device_batch_size'] * cfg['gradient_accumulation_steps']}")
    print(f"  epochs:      {cfg['num_train_epochs']}")
    print(f"  bf16:        {cfg['bf16']}")
    print(f"{'='*60}\n")

    t_start = time.time()

    # ====== 1. 加载基座模型（Unsloth 原生加速 DGX Spark）======
    print("[1/4] Loading model...")
    from unsloth import FastLanguageModel

    model, tokenizer = FastLanguageModel.from_pretrained(
        model_name=cfg["model_name"],
        max_seq_length=cfg["max_seq_length"],
        load_in_4bit=cfg["load_in_4bit"],
        dtype=cfg["dtype"],
    )
    print(f"[1/4] Model loaded in {time.time()-t_start:.1f}s")

    # ====== 2. 注入 LoRA ======
    print("[2/4] Injecting LoRA...")
    model = FastLanguageModel.get_peft_model(
        model,
        r=cfg["lora_rank"],
        lora_alpha=cfg["lora_alpha"],
        lora_dropout=cfg["lora_dropout"],
        bias="none",
        use_gradient_checkpointing=cfg["gradient_checkpointing"],
        random_state=42,
    )

    # 打印可训练参数统计（避免经验 987157 的"梯度为 0"诊断盲点）
    trainable, total = 0, 0
    for p in model.parameters():
        total += p.numel()
        if p.requires_grad:
            trainable += p.numel()
    print(f"[2/4] LoRA injected — trainable: {trainable:,} ({100*trainable/total:.2f}% of {total:,})")

    # ====== 3. 加载训练数据 ======
    print("[3/4] Loading dataset...")
    from datasets import load_dataset

    dataset = load_dataset(
        "json",
        data_files=train_path,
        split="train",
    )

    if args.sanity_check:
        dataset = dataset.select(range(min(5, len(dataset))))
        print(f"[3/4] Sanity check — using {len(dataset)} samples")
    else:
        print(f"[3/4] Loaded {len(dataset)} samples")

    # ====== 4. 训练 ======
    print("[4/4] Starting training...")
    from trl import SFTTrainer
    from transformers import TrainingArguments

    # 断点恢复检查
    resume_from = None
    if args.resume:
        checkpoints = sorted(Path(output_dir).glob("checkpoint-*"))
        if checkpoints:
            resume_from = str(checkpoints[-1])
            print(f"[4/4] Resuming from {resume_from}")
        else:
            print("[4/4] No checkpoint found — starting fresh")

    trainer = SFTTrainer(
        model=model,
        tokenizer=tokenizer,
        train_dataset=dataset,
        args=TrainingArguments(
            per_device_train_batch_size=cfg["per_device_batch_size"],
            gradient_accumulation_steps=cfg["gradient_accumulation_steps"],
            warmup_steps=cfg["warmup_steps"],
            num_train_epochs=cfg["num_train_epochs"],
            learning_rate=cfg["learning_rate"],
            fp16=cfg["fp16"],
            bf16=cfg["bf16"],
            output_dir=output_dir,
            report_to="none",                   # DGX Spark 无 wandb，关掉
            logging_steps=1,                    # 每 step 都打日志（数据量小）
            save_strategy="epoch",               # 每 epoch 存一次 checkpoint
            save_total_limit=3,                 # 最多存 3 个 checkpoint
            remove_unused_columns=False,
            dataloader_num_workers=2,           # DGX Spark 统一内存，2 worker 够
        ),
        data_collator=None,                       # Unsloth 自动处理 ChatML
    )

    trainer.train(resume_from_checkpoint=resume_from)

    t_train = time.time() - t_start
    print(f"\n✅ Training done in {t_train/60:.1f} min")

    # ====== 5. 导出 LoRA adapter ======
    print("\n[export] Saving LoRA adapter...")
    model.save_pretrained_merged(
        output_dir,
        save_method="lora",
    )

    # 写出 run manifest（经验 286637：run bundle 可追溯）
    manifest = {
        "run_id": time.strftime("%Y%m%d-%H%M%S"),
        "model": cfg["model_name"],
        "lora_rank": cfg["lora_rank"],
        "lora_alpha": cfg["lora_alpha"],
        "epochs": cfg["num_train_epochs"],
        "batch_size": cfg["per_device_batch_size"] * cfg["gradient_accumulation_steps"],
        "learning_rate": cfg["learning_rate"],
        "dataset_size": len(dataset),
        "train_time_min": round(t_train / 60, 1),
        "trainable_params": trainable,
        "total_params": total,
        "sanity_check": args.sanity_check,
        "bf16": cfg["bf16"],
    }
    with open(Path(output_dir) / "run_manifest.json", "w") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)

    print(f"\n✅ All done. Output: {output_dir}")
    print(f"  adapter_model.safetensors — LoRA 权重（~500MB）")
    print(f"  run_manifest.json         — 训练参数快照")
    print(f"\n下一步：把 adapter_model.safetensors 拷到 Mac Studio 跑 Ollama 推理")


if __name__ == "__main__":
    main()
