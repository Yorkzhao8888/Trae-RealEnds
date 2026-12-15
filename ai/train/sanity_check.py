"""
BTOS LoRA Training - Sanity Check (Minimal)
===========================================
PyTorch + (Unsloth 可选) + QLoRA 4bit + DeepSeek V4 Flash
单机 DGX Spark (GB10 Blackwell) 123GB 统一内存
训练数据: btos-lora-train.jsonl (439 条)
预期训练时间: ~3-5 min (sanity, 100 step)

设计原则：
  - Unsloth 可用时优先用（快 2x + 显存省 30%）
  - Unsloth 不可用时自动 fallback 到原生 peft + trl + transformers
"""

import torch
import sys
import os

print("=" * 60)
print("BTOS LoRA Sanity Check")
print("=" * 60)

# ===== 1. PyTorch + CUDA 健康检查 =====
print("\n[1] PyTorch + CUDA")
print(f"  torch={torch.__version__}")
print(f"  cuda_available={torch.cuda.is_available()}")
print(f"  cuda_version={torch.version.cuda}")
print(f"  device_count={torch.cuda.device_count()}")
if torch.cuda.is_available():
    print(f"  device_name={torch.cuda.get_device_name(0)}")
    print(f"  device_cap={torch.cuda.get_device_capability(0)}")
    mem = torch.cuda.get_device_properties(0).total_mem / 1e9
    print(f"  device_mem={mem:.1f} GB")
else:
    print("  ❌ CUDA 不可用，退出")
    sys.exit(1)

# ===== 2. Unsloth 可选检测 =====
UNSLOTH_AVAILABLE = False
print("\n[2] Unsloth (可选)")
try:
    from unsloth import FastLanguageModel
    UNSLOTH_AVAILABLE = True
    print("  ✅ unsloth 导入成功 — 将使用 FastLanguageModel 加速")
except ImportError as e:
    print(f"  ⚠️  unsloth 不可用: {e}")
    print("  → 将 fallback 到原生 peft + trl + transformers")

# ===== 3. 加载训练数据 =====
print("\n[3] 训练数据")
DATA_PATH = os.environ.get("BTOS_JSONL", "btos-lora-train.jsonl")
if not os.path.exists(DATA_PATH):
    script_dir = os.path.dirname(os.path.abspath(__file__))
    DATA_PATH = os.path.join(script_dir, "btos-lora-train.jsonl")
print(f"  路径: {DATA_PATH}")

import json
with open(DATA_PATH) as f:
    lines = [json.loads(l) for l in f]
print(f"  样本数: {len(lines)}")
print(f"  格式: ChatML (messages 字段)")
print(f"  首条 user 内容: {lines[0]['messages'][1]['content'][:80]}...")

# ===== 4. 加载 DeepSeek V4 Flash =====
print("\n[4] 加载 DeepSeek V4 Flash (QLoRA 4bit)")
MAX_SEQ_LENGTH = 2048

if UNSLOTH_AVAILABLE:
    print("  方式: Unsloth FastLanguageModel")
    model, tokenizer = FastLanguageModel.from_pretrained(
        model_name="deepseek-v4-flash",
        max_seq_length=MAX_SEQ_LENGTH,
        load_in_4bit=True,
        dtype=None,
    )
    print("  ✅ 基座加载成功 (Unsloth)")
else:
    print("  方式: 原生 transformers + BitsAndBytes 4bit")
    from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig

    bnb_config = BitsAndBytesConfig(
        load_in_4bit=True,
        bnb_4bit_quant_type="nf4",
        bnb_4bit_compute_dtype=torch.bfloat16,
        bnb_4bit_use_double_quant=True,
    )
    tokenizer = AutoTokenizer.from_pretrained("deepseek-v4-flash", trust_remote_code=True)
    model = AutoModelForCausalLM.from_pretrained(
        "deepseek-v4-flash",
        quantization_config=bnb_config,
        device_map="auto",
        trust_remote_code=True,
        torch_dtype=torch.bfloat16,
    )
    # gradient checkpointing 省显存
    model.gradient_checkpointing_enable()
    print("  ✅ 基座加载成功 (原生 transformers)")

# ===== 5. 注入 LoRA =====
print("\n[5] 注入 LoRA")
if UNSLOTH_AVAILABLE:
    model = FastLanguageModel.get_peft_model(
        model,
        r=16,
        lora_alpha=32,
        lora_dropout=0,
        bias="none",
        use_gradient_checkpointing=True,
        random_state=42,
    )
else:
    from peft import LoraConfig, get_peft_model, TaskType

    lora_config = LoraConfig(
        task_type=TaskType.CAUSAL_LM,
        r=16,
        lora_alpha=32,
        lora_dropout=0,
        bias="none",
        target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
    )
    model = get_peft_model(model, lora_config)

trainable, total = model.get_nb_trainable_parameters() if UNSLOTH_AVAILABLE else (
    sum(p.numel() for p in model.parameters() if p.requires_grad),
    sum(p.numel() for p in model.parameters()),
)
print(f"  ✅ LoRA 注入成功")
print(f"  可训练参数: {trainable:,} ({trainable / total * 100:.2f}%)")

# ===== 6. 跑 100 step sanity 训练 =====
print("\n[6] Sanity Training (100 step)")
from trl import SFTTrainer
from transformers import TrainingArguments

trainer = SFTTrainer(
    model=model,
    tokenizer=tokenizer,
    train_dataset=lines,
    args=TrainingArguments(
        per_device_train_batch_size=2,
        gradient_accumulation_steps=2,
        warmup_steps=5,
        max_steps=100,
        learning_rate=2e-4,
        fp16=False,
        bf16=True,
        output_dir="/tmp/btos-sanity",
        report_to="none",
        logging_steps=10,
        save_strategy="no",
    ),
    data_collator=None,
)

import time
t0 = time.time()
trainer.train()
elapsed = time.time() - t0
print(f"  ✅ Sanity 训练完成!")
print(f"  耗时: {elapsed:.1f}s")
print(f"  平均 step 时间: {elapsed/100:.2f}s/step")

# ===== 7. 导出 sanity LoRA 权重 =====
print("\n[7] 导出 LoRA (sanity checkpoint)")
os.makedirs("/tmp/btos-sanity-export", exist_ok=True)

if UNSLOTH_AVAILABLE:
    model.save_pretrained_merged("/tmp/btos-sanity-export", save_method="lora")
else:
    model.save_pretrained("/tmp/btos-sanity-export")
    tokenizer.save_pretrained("/tmp/btos-sanity-export")

print(f"  ✅ 导出到 /tmp/btos-sanity-export")
import subprocess
result = subprocess.run(["du", "-sh", "/tmp/btos-sanity-export"], capture_output=True, text=True)
print(f"  大小: {result.stdout.strip()}")

# ===== 8. 快速推理验证 =====
print("\n[8] 推理验证")
if UNSLOTH_AVAILABLE:
    FastLanguageModel.for_inference(model)

inputs = tokenizer(
    ["你是 BTOS 架构专家。DyardOS 和壳的关系是什么？"],
    return_tensors="pt"
).to(model.device if not UNSLOTH_AVAILABLE else "cuda")

t0 = time.time()
with torch.no_grad():
    outputs = model.generate(**inputs, max_new_tokens=200)
elapsed = time.time() - t0
result = tokenizer.decode(outputs[0], skip_special_tokens=True)
print(f"  输出 ({elapsed:.1f}s, {len(outputs[0])} tokens):")
print(f"  {result[:200]}...")

print("\n" + "=" * 60)
print("✅ SANITY CHECK 通过！可以跑全量训练")
print("=" * 60)
