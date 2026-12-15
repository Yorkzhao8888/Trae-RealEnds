"""BTOS / ZiwayOS 专家接口代理（OpenAI 兼容）。

在 mlx_lm.server 前面加四件事：
1. 缺省注入系统提示，并强制关闭 thinking（否则 content 为 null）
2. 检索增强：BM25 取 top-k，按 agent 的 corpus_tags 过滤
3. 直答卡：关键词命中直接返回锁定答案，不经过模型（不生成就不会编）
4. 标识符白名单校验（btos_guard），把编造的 API 名 / 错误码 / 事件名拦下来

路由：
  POST /v1/chat/completions                    默认 agent（gov-sp），行为与旧版一致
  POST /agents/{agent_id}/v1/chat/completions  按 agent profile 注入身份与语料范围
  GET  /agents                                 列出已加载的 agent

环境变量：
  BTOS_UPSTREAM   上游地址，默认 http://127.0.0.1:18099/v1/chat/completions
  BTOS_PORT       监听端口，默认 18100
  BTOS_SP_FILE    系统提示来源文件，默认 ~/btos-data/train.jsonl（取首条 system）
  BTOS_GUARD_MODE strict（默认，拦截整条）| warn（原文返回并追加待核提示）| off
  BTOS_CORPUS     语料文件，默认 ~/btos-corpus.jsonl
  BTOS_AGENTS     agent profile 目录，默认 ~/agents
  BTOS_CARDS      直答卡，默认 ~/ziway-cards.jsonl
  BTOS_DEFAULT_AGENT  默认 agent_id，默认 gov-sp
  BTOS_RAG_K      检索条数，默认 4
  BTOS_CARDS      off 可关闭直答卡
"""

import json
import os
import glob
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
AGENT_DIR = os.path.expanduser(os.environ.get("BTOS_AGENTS", "~/agents"))
CARDS_FILE = os.path.expanduser(os.environ.get("BTOS_CARDS", "~/ziway-cards.jsonl"))
DEFAULT_AGENT = os.environ.get("BTOS_DEFAULT_AGENT", "gov-sp")
RAG_K = int(os.environ.get("BTOS_RAG_K", "4"))
RAG_ON = os.environ.get("BTOS_RAG", "on").lower() != "off"

CHUNKS, INDEX, CITE_INDEX = [], None, None
AGENTS, CARDS = {}, []


def load_agents():
    """加载 agent profile。目录：逐文件读取；单个 .json：按 bundle 读取。"""
    global AGENTS
    AGENTS = {}
    if AGENT_DIR.endswith(".json"):
        try:
            with open(AGENT_DIR, encoding="utf-8") as f:
                AGENTS = json.load(f)
        except (OSError, ValueError):
            AGENTS = {}
        return len(AGENTS)
    for p in sorted(glob.glob(os.path.join(AGENT_DIR, "*.json"))):
        try:
            with open(p, encoding="utf-8") as f:
                a = json.load(f)
            AGENTS[a["agent_id"]] = a
        except (OSError, ValueError, KeyError):
            continue
    return len(AGENTS)


def load_cards():
    """加载直答卡：关键词命中即锁定答案。"""
    global CARDS
    CARDS = []
    if not os.path.exists(CARDS_FILE):
        return 0
    with open(CARDS_FILE, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    CARDS.append(json.loads(line))
                except ValueError:
                    pass
    return len(CARDS)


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
_A = load_agents()
_C = load_cards()
print(f"[btos-api] RAG {'已启用：' + str(_N) + ' 块' if _N else '未启用'}, "
      f"agents={_A}, cards={_C}, k={RAG_K}")


def load_system_prompt():
    with open(SP_FILE, encoding="utf-8") as f:
        first = json.loads(f.readline())
    for m in first["messages"]:
        if m.get("role") == "system":
            return m["content"]
    raise SystemExit(f"{SP_FILE} 首条没有 system 消息")


SYSTEM_PROMPT = load_system_prompt()


def agent_system_prompt(agent):
    """基础口径 + 当前 agent 身份与边界。"""
    if not agent:
        return SYSTEM_PROMPT
    faces = agent.get("faces") or {}
    return (
        SYSTEM_PROMPT
        + "\n\n## 当前业务 Agent\n"
        + f"- 名称：{agent.get('display') or agent.get('name')}（铺码 {agent.get('code')}，{agent.get('layer')}）\n"
        + f"- 面向主体户：{'、'.join(agent.get('subjects') or []) or '未标注'}\n"
        + f"- 可做（can）：{agent.get('can') or '未标注'}\n"
        + f"- 不可做（cannot）：{agent.get('cannot') or '未标注'}\n"
        + f"- 可执行动作：E 面 {'/'.join(faces.get('E') or []) or '无'}；"
        + f"M 面 {'/'.join(faces.get('M') or []) or '无'}\n"
        + "- 只在本 agent 职责内作答；跨铺问题只转问询，不代答。\n"
    )


def card_hit(question):
    """直答卡命中：任一关键词出现在问题里即返回锁定答案。"""
    if not CARDS or not question:
        return None
    q = question.strip()
    for c in CARDS:
        for kw in c.get("kws") or []:
            if kw and kw in q:
                return c
    return None


def search(question, agent):
    """按 agent 的 corpus_tags 过滤后再排序，不足则回退全量。"""
    if INDEX is None:
        return []
    tags = (agent or {}).get("corpus_tags") or []

    def keep(c):
        if not tags:
            return True
        a = c.get("anchor", "")
        return any(t in a for t in tags)

    hits = INDEX.search(question, RAG_K * 6)
    filtered = [h for h in hits if keep(h[1])]
    if len(filtered) < RAG_K:
        seen = {id(c) for _, c in filtered}
        filtered += [h for h in hits if id(h[1]) not in seen]
    return filtered[:RAG_K]


def build_payload(req, agent=None):
    msgs = req.get("messages") or []
    anchors = []
    user_has_system = any(m.get("role") == "system" for m in msgs)
    question = ""
    for m in reversed(msgs):
        if m.get("role") == "user":
            question = m.get("content") or ""
            break

    if question and not user_has_system:
        hits = search(question, agent)
        if hits:
            anchors = [c["anchor"] for _, c in hits]
            msgs = btos_rag.build_messages(question, hits)
            if agent:
                msgs = [{"role": "system", "content": agent_system_prompt(agent)}] + msgs[1:]
        else:
            msgs = [{"role": "system", "content": agent_system_prompt(agent)}] + msgs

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


def card_response(card):
    """直答卡命中时的 OpenAI 形状响应，绕开模型。"""
    content = card["answer"]
    if card.get("cite"):
        content += f"\n\n依据：{card['cite']}"
    return {
        "object": "chat.completion",
        "model": "ziway-facts-card",
        "choices": [{"index": 0, "finish_reason": "stop",
                     "message": {"role": "assistant", "content": content}}],
        "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
        "btos_card": card.get("id"),
    }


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

    def _route(self):
        """返回 (agent_id 或 None)。/agents/{id}/v1/... 才算 agent 路由。"""
        p = self.path.split("?")[0]
        if p.startswith("/agents/"):
            rest = p[len("/agents/"):]
            if "/v1/chat/completions" in rest:
                return rest.split("/v1/chat/completions")[0] or None
        return None

    def do_GET(self):
        if self.path.startswith("/health"):
            self._send(200, {"ok": True, "model": "btos-expert", "guard": MODE,
                             "rag": len(CHUNKS), "agents": len(AGENTS), "cards": len(CARDS)})
        elif self.path.startswith("/reload"):
            n = load_index()
            a = load_agents()
            c = load_cards()
            self._send(200, {"ok": True, "rag": n, "agents": a, "cards": c})
        elif self.path.startswith("/agents"):
            self._send(200, {"object": "list", "data": [
                {"id": k, "display": v.get("display"), "code": v.get("code"),
                 "layer": v.get("layer"), "subjects": v.get("subjects")}
                for k, v in AGENTS.items()]})
        elif self.path.startswith("/v1/models"):
            self._send(200, {"object": "list", "data": [{"id": "btos-expert", "object": "model"}]})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        p = self.path.split("?")[0]
        aid = self._route()
        if aid is None and not p.startswith("/v1/chat/completions"):
            self._send(404, {"error": "not found"})
            return

        length = int(self.headers.get("Content-Length") or 0)
        try:
            req = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            self._send(400, {"error": "invalid json"})
            return

        agent = None
        if aid is not None:
            agent = AGENTS.get(aid)
            if agent is None:
                self._send(404, {"error": f"unknown agent: {aid}", "available": sorted(AGENTS)})
                return
        else:
            agent = AGENTS.get(DEFAULT_AGENT)

        question = ""
        for m in reversed(req.get("messages") or []):
            if m.get("role") == "user":
                question = m.get("content") or ""
                break
        if isinstance(question, list):
            question = "".join(x.get("text", "") for x in question if isinstance(x, dict))

        hit = card_hit(question)
        if hit:
            resp = card_response(hit)
            if agent:
                resp["btos_agent"] = agent["agent_id"]
            self._send(200, resp)
            return

        try:
            payload, anchors = build_payload(req, agent)
            resp = call_upstream(payload)
        except urllib.error.URLError as e:
            self._send(502, {"error": f"upstream: {e}"})
            return

        if anchors:
            resp["btos_retrieved"] = anchors
        if agent:
            resp["btos_agent"] = agent["agent_id"]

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
    print(f"[btos-api] :{PORT} -> {UPSTREAM} guard={MODE} default_agent={DEFAULT_AGENT}")
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
