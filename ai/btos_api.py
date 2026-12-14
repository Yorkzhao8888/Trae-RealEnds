"""BTOS 专家接口代理（OpenAI 兼容）。

在 mlx_lm.server 前面加两件事：
1. 缺省注入 BTOS 系统提示，并强制关闭 thinking（否则 content 为 null）
2. 对返回的答案跑标识符白名单校验（btos_guard），把编造的 API 名 / 错误码 /
   事件名 / 路由 / 组件名拦下来

环境变量：
  BTOS_UPSTREAM   上游地址，默认 http://127.0.0.1:18099/v1/chat/completions
  BTOS_PORT       监听端口，默认 18100
  BTOS_SP_FILE    系统提示来源文件，默认 ~/btos-data/train.jsonl（取首条 system）
  BTOS_GUARD_MODE strict（默认，拦截整条）| warn（原文返回并追加待核提示）| off
"""

import json
import os
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import btos_guard
import btos_rag

UPSTREAM = os.environ.get("BTOS_UPSTREAM", "http://127.0.0.1:18099/v1/chat/completions")
PORT = int(os.environ.get("BTOS_PORT", "18100"))
SP_FILE = os.path.expanduser(os.environ.get("BTOS_SP_FILE", "~/btos-data/train.jsonl"))
MODE = os.environ.get("BTOS_GUARD_MODE", "strict").lower()
CORPUS = os.path.expanduser(os.environ.get("BTOS_CORPUS", "~/btos-corpus.jsonl"))
RAG_K = int(os.environ.get("BTOS_RAG_K", "4"))
RAG_ON = os.environ.get("BTOS_RAG", "on").lower() != "off"

CHUNKS, INDEX, CITE_INDEX = [], None, None


def load_index():
    """加载/重载语料，供启动与 /reload 共用。"""
    global CHUNKS, INDEX, CITE_INDEX
    CHUNKS, INDEX, CITE_INDEX = [], None, None
    if not (RAG_ON and os.path.exists(CORPUS)):
        return 0
    with open(CORPUS, encoding="utf-8") as f:
        CHUNKS = [json.loads(line) for line in f if line.strip()]
    INDEX = btos_rag.BM25(CHUNKS)
    CITE_INDEX = btos_rag._build_cite_index(CHUNKS)
    return len(CHUNKS)


_N = load_index()
print(f"[btos-api] RAG {'已启用：' + str(_N) + ' 块' if _N else '未启用'}, k={RAG_K}")


def load_system_prompt():
    with open(SP_FILE, encoding="utf-8") as f:
        first = json.loads(f.readline())
    for m in first["messages"]:
        if m.get("role") == "system":
            return m["content"]
    raise SystemExit(f"{SP_FILE} 首条没有 system 消息")


SYSTEM_PROMPT = load_system_prompt()


def build_payload(req):
    msgs = req.get("messages") or []
    anchors = []
    user_has_system = any(m.get("role") == "system" for m in msgs)
    question = ""
    for m in reversed(msgs):
        if m.get("role") == "user":
            question = m.get("content") or ""
            break

    if INDEX is not None and question and not user_has_system:
        hits = INDEX.search(question, RAG_K)
        anchors = [c["anchor"] for _, c in hits]
        msgs = btos_rag.build_messages(question, hits)
    elif not user_has_system:
        msgs = [{"role": "system", "content": SYSTEM_PROMPT}] + msgs

    payload = {
        "messages": msgs,
        "max_tokens": min(int(req.get("max_tokens", 400)), 1500),
        "temperature": float(req.get("temperature", 0.0)),
        "chat_template_kwargs": {"enable_thinking": False},
    }
    return payload, anchors


def call_upstream(payload):
    data = json.dumps(payload).encode()
    req = urllib.request.Request(
        UPSTREAM, data=data, headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=300) as r:
        return json.loads(r.read())


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/health"):
            self._send(200, {"ok": True, "model": "btos-expert", "guard": MODE, "rag": len(CHUNKS)})
        elif self.path.startswith("/reload"):
            n = load_index()
            self._send(200, {"ok": True, "rag": n})
        elif self.path.startswith("/v1/models"):
            self._send(200, {"object": "list", "data": [{"id": "btos-expert", "object": "model"}]})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        if not self.path.startswith("/v1/chat/completions"):
            self._send(404, {"error": "not found"})
            return

        length = int(self.headers.get("Content-Length") or 0)
        try:
            req = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            self._send(400, {"error": "invalid json"})
            return

        try:
            payload, anchors = build_payload(req)
            resp = call_upstream(payload)
        except urllib.error.URLError as e:
            self._send(502, {"error": f"upstream: {e}"})
            return

        if anchors:
            resp["btos_retrieved"] = anchors

        if MODE != "off":
            try:
                msg = resp["choices"][0]["message"]
                original = msg.get("content") or ""
                extra = []
                if CHUNKS:
                    extra = [
                        ("citation", t)
                        for t in btos_rag.check_citations(original, CHUNKS, CITE_INDEX)
                    ]
                guarded, violations = btos_guard.apply(original, MODE, extra)
                if violations:
                    msg["content"] = guarded
                    resp["btos_guard"] = {
                        "mode": MODE,
                        "blocked": MODE == "strict",
                        "violations": [{"kind": k, "token": t} for k, t in violations],
                        "original": original,
                    }
            except (KeyError, IndexError, TypeError):
                pass

        self._send(200, resp)


if __name__ == "__main__":
    print(f"[btos-api] :{PORT} -> {UPSTREAM} guard={MODE}")
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
