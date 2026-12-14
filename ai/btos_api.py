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

UPSTREAM = os.environ.get("BTOS_UPSTREAM", "http://127.0.0.1:18099/v1/chat/completions")
PORT = int(os.environ.get("BTOS_PORT", "18100"))
SP_FILE = os.path.expanduser(os.environ.get("BTOS_SP_FILE", "~/btos-data/train.jsonl"))
MODE = os.environ.get("BTOS_GUARD_MODE", "strict").lower()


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
    if not any(m.get("role") == "system" for m in msgs):
        msgs = [{"role": "system", "content": SYSTEM_PROMPT}] + msgs
    return {
        "messages": msgs,
        "max_tokens": min(int(req.get("max_tokens", 400)), 1500),
        "temperature": float(req.get("temperature", 0.0)),
        "chat_template_kwargs": {"enable_thinking": False},
    }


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
            self._send(200, {"ok": True, "model": "btos-expert", "guard": MODE})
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
            resp = call_upstream(build_payload(req))
        except urllib.error.URLError as e:
            self._send(502, {"error": f"upstream: {e}"})
            return

        if MODE != "off":
            try:
                msg = resp["choices"][0]["message"]
                original = msg.get("content") or ""
                guarded, violations = btos_guard.apply(original, MODE)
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
