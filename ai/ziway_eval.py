#!/usr/bin/env python3
"""Ziway-Lora 评估跑分器（走本地 HTTP 服务，不加载模型）。

用法：
  python3 ziway_eval.py                        # 默认 http://127.0.0.1:18100
  URL=http://127.0.0.1:18110 TAG=ziway python3 ziway_eval.py
"""
import json
import os
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
EVAL = os.path.join(HERE, "ziway-eval-holdout.jsonl")
URL = os.environ.get("URL", "http://127.0.0.1:18100").rstrip("/")
TAG = os.environ.get("TAG", "ziway")
OUT = os.path.expanduser(f"~/ziway-eval-{TAG}.jsonl")


def ask(msgs):
    body = json.dumps({"messages": msgs, "max_tokens": 400}).encode()
    req = urllib.request.Request(
        URL + "/v1/chat/completions", data=body,
        headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=180) as r:
        return json.loads(r.read())


def main():
    rows = [json.loads(l) for l in open(EVAL, encoding="utf-8")]
    print(f"服务={URL} 题数={len(rows)} -> {OUT}", flush=True)
    with open(OUT, "w", encoding="utf-8") as f:
        for i, r in enumerate(rows, 1):
            t0 = time.time()
            try:
                d = ask(r["messages"])
                msg = d["choices"][0]["message"]
                ans = (msg.get("content") or "").strip()
                if not ans and msg.get("reasoning"):
                    ans = "[thinking]" + msg["reasoning"][:200]
                got = d.get("btos_retrieved")
            except Exception as e:  # 服务不可用要能看见，不吞
                ans, got = f"ERROR {e}", None
            r["answer"], r["sec"] = ans, round(time.time() - t0, 1)
            r["retrieved"] = got
            print(f"[{i:2d}/{len(rows)}] {r['id']} {r['cat']} {r['sec']}s", flush=True)
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
            f.flush()
    print("写入", OUT)


if __name__ == "__main__":
    sys.exit(main())
