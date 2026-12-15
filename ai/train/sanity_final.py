"""BTOS LoRA Sanity Check — 单机 100 step，Unsloth 可选"""
import torch, sys, os, json, time

print("=" * 60); print("BTOS LoRA Sanity Check"); print("=" * 60)

# 1. CUDA
print("\n[1] CUDA")
print(f"  torch={torch.__version__} cuda={torch.cuda.is_available()}")
if not torch.cuda.is_available():
    sys.exit("CUDA 不可用")
print(f"  gpu={torch.cuda.get_device_name(0)}")

# 2. Unsloth 可选
print("\n[2] Unsloth")
try:
    from unsloth import FastLanguageModel
    UNSLOTH = True; print("  OK unsloth 启用")
except ImportError:
    UNSLOTH = False; print("  FALL unsloth 不可用 — 用原生 peft+trl")

# 3. 数据
print("\n[3] 训练数据")
DATA_PATH = os.environ.get("BTOS_JSONL", os.path.expanduser("~/btos-lora-train.jsonl"))
if not os.path.exists(DATA_PATH):
    DATA_PATH = "btos-lora-train.jsonl"
with open(DATA_PATH) as f:
    lines = [json.loads(l) for l in f]
print(f"  {len(lines)} 条 ChatML — {DATA_PATH}")

# 4. 基座加载
print("\n[4] 加载 DeepSeek V4 Flash QLoRA 4bit")
if UNSLOTH:
    model, tokenizer = FastLanguageModel.from_pretrained(
        model_name="deepseek-v4-flash", max_seq_length=2048, load_in_4bit=True, dtype=None)
else:
    from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig
    bnb = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4",
        bnb_4bit_compute_dtype=torch.bfloat16, bnb_4bit_use_double_quant=True)
    tokenizer = AutoTokenizer.from_pretrained("deepseek-v4-flash", trust_remote_code=True)
    model = AutoModelForCausalLM.from_pretrained("deepseek-v4-flash",
        quantization_config=bnb, device_map="auto", trust_remote_code=True, torch_dtype=torch.bfloat16)
    model.gradient_checkpointing_enable()
print("  OK 基座加载成功")

# 5. LoRA
print("\n[5] 注入 LoRA")
if UNSLOTH:
    model = FastLanguageModel.get_peft_model(model, r=16, lora_alpha=32, lora_dropout=0,
        bias="none", use_gradient_checkpointing=True, random_state=42)
else:
    from peft import LoraConfig, get_peft_model, TaskType
    model = get_peft_model(model, LoraConfig(task_type=TaskType.CAUSAL_LM, r=16, lora_alpha=32,
        lora_dropout=0, bias="none",
        target_modules=["q_proj","k_proj","v_proj","o_proj","gate_proj","up_proj","down_proj"]))
tr = sum(p.numel() for p in model.parameters() if p.requires_grad)
to = sum(p.numel() for p in model.parameters())
print(f"  OK LoRA trainable: {tr:,} ({tr/to*100:.2f}%)")

# 6. 训练
print("\n[6] Sanity Training (100 step)")
from trl import SFTTrainer
from transformers import TrainingArguments
trainer = SFTTrainer(model=model, tokenizer=tokenizer, train_dataset=lines,
    args=TrainingArguments(per_device_train_batch_size=2, gradient_accumulation_steps=2,
        warmup_steps=5, max_steps=100, learning_rate=2e-4, fp16=False, bf16=True,
        output_dir="/tmp/btos-sanity", report_to="none", logging_steps=10, save_strategy="no"),
    data_collator=None)
t0 = time.time()
trainer.train()
elapsed = time.time() - t0
print(f"  OK 训练完成！耗时 {elapsed:.1f}s, avg {elapsed/100:.2f}s/step")

print("\n" + "=" * 60)
print("SANITY CHECK 通过！可以跑全量训练")
print("=" * 60)
