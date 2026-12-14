"""RAG 对照实验：同一套 32 题，分别在 Base 与 LoRA 适配器上跑。

用法（在 Mac Studio 上）：
  TAG=rag-base ~/mlxenv/bin/python ~/rag_eval.py
  ADAPTER=~/btos-lora-v3 TAG=rag-v3 ~/mlxenv/bin/python ~/rag_eval.py

环境变量：
  MODEL   默认 ~/models/qwen35-4bit
  ADAPTER 不设则为 Base
  TAG     输出 ~/btos-eval-{TAG}.jsonl
  K       检索块数，默认 4
  CORPUS  默认 ~/btos-corpus.jsonl
"""

import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import btos_rag  # noqa: E402

from mlx_lm import generate, load  # noqa: E402

MODEL = os.path.expanduser(os.environ.get("MODEL", "~/models/qwen35-4bit"))
ADAPTER = os.path.expanduser(os.environ["ADAPTER"]) if os.environ.get("ADAPTER") else None
TAG = os.environ.get("TAG", "rag")
K = int(os.environ.get("K", "4"))
CORPUS = os.path.expanduser(os.environ.get("CORPUS", "~/btos-corpus.jsonl"))
EVAL = os.path.expanduser(os.environ.get("EVAL", "~/btos-eval-holdout.jsonl"))
OUT = os.path.expanduser(f"~/btos-eval-{TAG}.jsonl")

chunks = [json.loads(l) for l in open(CORPUS, encoding="utf-8")]
index = btos_rag.BM25(chunks)
rows = [json.loads(l) for l in open(EVAL, encoding="utf-8")]

print(f"adapter={ADAPTER or 'BASE'} k={K} 题数={len(rows)} 语料块={len(chunks)}")
model, tokenizer = load(MODEL, adapter_path=ADAPTER)


def ask(question):
    hits = index.search(question, K)
    messages = btos_rag.build_messages(question, hits)
    prompt = tokenizer.apply_chat_template(
        messages, add_generation_prompt=True, enable_thinking=False
    )
    t0 = time.time()
    try:
        text = generate(model, tokenizer, prompt=prompt, max_tokens=400, temp=0.0, verbose=False)
    except TypeError:
        text = generate(model, tokenizer, prompt=prompt, max_tokens=400, verbose=False)
    return text, time.time() - t0, [c["anchor"] for _, c in hits]


with open(OUT, "w", encoding="utf-8") as f:
    for i, r in enumerate(rows, 1):
        q = r["messages"][-1]["content"]
        answer, sec, anchors = ask(q)
        missing = btos_rag.check_citations(answer, chunks)
        rec = dict(r)
        rec["answer"] = answer
        rec["sec"] = round(sec, 2)
        rec["retrieved"] = anchors
        rec["bad_citations"] = missing
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        f.flush()
        flag = f" 引文异常={missing}" if missing else ""
        print(f"[{i:2d}/{len(rows)}] {r['id']} {r['cat']} {sec:.1f}s{flag}")

print(f"写入 {OUT}")
