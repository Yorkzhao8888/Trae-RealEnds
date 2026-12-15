"""BTOS 文档检索（BM25，纯标准库）。

语料只有几 MB，查询里全是 BoothOS / iot.write / eventsPath 这类专有词，
关键词检索足够，不需要向量库。

用法：
  python btos_rag.py build <repo_root> <out.jsonl>   生成语料块
  python btos_rag.py query <out.jsonl> "问题" [k]    本地试检索
"""

import glob
import json
import math
import os
import re
import sys
from collections import Counter

HEAD_RE = re.compile(r"^(#{1,4})\s+(.*)$")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
WORD_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_.]*")


def tokenize(text):
    """ASCII 词（含 . 与 _ 的再拆成子词）+ 中文二元组，足够做关键词召回。"""
    toks = []
    for w in WORD_RE.findall(text):
        w = w.lower()
        toks.append(w)
        if "." in w or "_" in w:
            toks.extend(p for p in re.split(r"[._]", w) if p)
    cjk = "".join(CJK_RE.findall(text))
    for i in range(len(cjk) - 1):
        toks.append(cjk[i:i + 2])
    return toks


def chunk_markdown(path, rel, max_chars=1400):
    """按标题切块，锚点保留「文件 §标题路径」。"""
    try:
        lines = open(path, encoding="utf-8", errors="ignore").read().splitlines()
    except OSError:
        return []

    chunks, stack, buf = [], [], []

    def flush():
        body = "\n".join(buf).strip()
        if len(body) >= 80:
            anchor = f"{rel} §" + " / ".join(stack) if stack else rel
            chunks.append({"anchor": anchor, "text": body})

    for line in lines:
        m = HEAD_RE.match(line)
        if m:
            flush()
            buf = []
            level = len(m.group(1))
            title = m.group(2).strip().replace("**", "").strip()
            stack[level - 1:] = [title]
        else:
            buf.append(line)
    flush()

    # 过长的块递归切分：空行 → 行 → 字符，保证每块都能被检索命中
    out = []
    for c in chunks:
        for i, piece in enumerate(_split_text(c["text"], max_chars)):
            anchor = c["anchor"] if i == 0 else f"{c['anchor']} ({i + 1})"
            out.append({"anchor": anchor, "text": piece})
    return out


def _split_text(text, max_chars):
    if len(text) <= max_chars:
        return [text]
    for sep in ("\n\n", "\n"):
        units = text.split(sep)
        if len(units) > 1:
            pieces, cur = [], ""
            for u in units:
                if len(cur) + len(u) > max_chars and cur:
                    pieces.append(cur)
                    cur = u
                else:
                    cur = (cur + sep + u) if cur else u
            if cur:
                pieces.append(cur)
            out = []
            for p in pieces:
                out.extend(_split_text(p, max_chars))
            return out
    return [text[i:i + max_chars] for i in range(0, len(text), max_chars)]


def build(repo_root, out_path):
    SKIP = ("dist/", "node_modules/", ".trae-html-share-packages/", ".git/", "build-artifacts/")
    roots = [repo_root] if isinstance(repo_root, str) else list(repo_root)
    multi = len(roots) > 1
    sources, seen_rel = [], set()
    for root in roots:
        base = os.path.basename(os.path.abspath(root)) or "root"
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in ("dist", "node_modules", ".git", ".trae-html-share-packages", "build-artifacts")]
            for fn in sorted(filenames):
                if not fn.lower().endswith(".md"):
                    continue
                path = os.path.join(dirpath, fn)
                rel = os.path.relpath(path, root)
                if multi:
                    rel = f"{base}/{rel}"
                if rel not in seen_rel:
                    seen_rel.add(rel)
                    sources.append((path, rel))

    seen, texts, chunks = set(), set(), []
    for path, rel in sources:
        if rel in seen or any(s in rel for s in SKIP):
            continue
        seen.add(rel)
        for c in chunk_markdown(path, rel):
            key = c["text"][:200]
            if key in texts:
                continue
            texts.add(key)
            chunks.append(c)

    with open(out_path, "w", encoding="utf-8") as f:
        for c in chunks:
            f.write(json.dumps(c, ensure_ascii=False) + "\n")
    sizes = [len(c["text"]) for c in chunks]
    print(f"语料块 {len(chunks)} 个，来源 {len(seen)} 个文件，字符中位数 {sorted(sizes)[len(sizes)//2]}")
    return chunks


class BM25:
    def __init__(self, chunks, k1=1.5, b=0.75):
        self.chunks = chunks
        self.docs = [tokenize(c["anchor"] + "\n" + c["text"]) for c in chunks]
        self.k1, self.b = k1, b
        self.avgdl = sum(len(d) for d in self.docs) / max(len(self.docs), 1)
        self.tf = [Counter(d) for d in self.docs]
        df = Counter()
        for d in self.docs:
            df.update(set(d))
        n = len(self.docs)
        self.idf = {t: math.log(1 + (n - c + 0.5) / (c + 0.5)) for t, c in df.items()}

    def search(self, query, k=3):
        q = tokenize(query)
        scored = []
        for i, tf in enumerate(self.tf):
            dl = len(self.docs[i])
            s = 0.0
            for t in q:
                if t not in tf:
                    continue
                s += self.idf.get(t, 0.0) * tf[t] * (self.k1 + 1) / (
                    tf[t] + self.k1 * (1 - self.b + self.b * dl / self.avgdl))
            if s > 0:
                # 规范文档优先于各仓 README
                if self.chunks[i]["anchor"].startswith("docs/"):
                    s *= 1.2
                scored.append((s, i))
        scored.sort(reverse=True)
        return [(round(s, 3), self.chunks[i]) for s, i in scored[:k]]


RAG_RULES = """你只能依据下面给出的文档片段回答，不得使用片段以外的知识。

术语口径（两套「五层」不可混用）：
- 业务五层 = 内核层 / 支撑层 / 领域层 / 发行层 / 入口层（38 号 v1.6 五层链路）
- 技术五层 = 人机边缘 / 场域编排 / 业务域服务 / 数据面 / 基础设施（部署与数据面分层）
题目问「五层架构」「五层链路」时按业务五层答；问「技术五层」「部署分层」时按技术五层答。

硬性规则：
1. 片段里没有的内容，直接回答「该信息不在 BTOS 架构文档中」，不得推测、不得补全。
2. 不要生成片段里没有出现过的接口名、方法名、错误码、事件名、字段名、路由或组件名。
3. 每个结论后标注来源锚点，格式如 [shell-contract.md §39]。
4. 答案控制在 200 字以内，先给结论再给依据。

文档片段：
{context}
"""


def build_messages(question, hits):
    ctx = "\n\n".join(f"【{c['anchor']}】\n{c['text']}" for _, c in hits)
    return [
        {"role": "system", "content": RAG_RULES.format(context=ctx)},
        {"role": "user", "content": question},
    ]


_SEC_NUM = re.compile(r"^\s*(\d+(?:\.\d+)?|[一二三四五六七八九十]+)")


def _norm(s):
    return re.sub(r"[\s（）()、,，.。/·—\-]+", "", s or "").lower()


def _build_cite_index(chunks):
    """把语料整理成 {文件名: {"hay": 文本指纹, "secs": 章节号集合}}，用于宽松校验。"""
    index = {}
    for c in chunks:
        anchor = c["anchor"]
        fname = anchor.split(" §")[0]
        key = _norm(fname.rsplit("/", 1)[-1].replace(".md", ""))
        slot = index.setdefault(key, {"hay": "", "secs": set()})
        slot["hay"] += _norm(anchor + " " + c["text"][:300])
        head = anchor.split(" §", 1)[1] if " §" in anchor else ""
        for comp in head.split(" / "):
            m = _SEC_NUM.match(comp)
            if m:
                slot["secs"].add(m.group(1))
    return index


def check_citations(answer, chunks, index=None):
    """回答里的 [文件名 §章节] 引用是否能在语料中找到真实的文件与章节号。

    模型很少逐字复述锚点，通常写成 `shell-contract.md §39`、
    `某文档标题 §4.3`、`shell-contract.md §35, §39` 这些形态，因此按
    「文件名或标题是否属于语料」+「章节号是否存在」两段宽松比对。
    """
    index = index or _build_cite_index(chunks)
    missing = []
    for raw in re.findall(r"\[([^\[\]]{3,160}?)\]", answer):
        tok = raw.strip()
        if not tok or "§" not in tok:
            continue
        left, rest = tok.split("§", 1)
        fkey = _norm(left.rsplit("/", 1)[-1].replace(".md", ""))
        if not fkey:
            continue
        hit = None
        if fkey in index:
            hit = index[fkey]
        else:
            for key, slot in index.items():
                if fkey and (fkey in slot["hay"] or key in fkey):
                    hit = slot
                    break
        if hit is None:
            missing.append(tok)
            continue
        secs = [m.group(1) for m in re.finditer(r"§?\s*(\d+(?:\.\d+)?|[一二三四五六七八九十]+)", rest)]
        secs = [s for s in secs if s]
        if secs and not any(s in hit["secs"] for s in secs):
            missing.append(tok)
    return missing


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print(__doc__)
        raise SystemExit(1)
    if sys.argv[1] == "build":
        if sys.argv[2].endswith(".jsonl"):
            build(sys.argv[3:], sys.argv[2])
        else:
            build(sys.argv[2], sys.argv[3])
    elif sys.argv[1] == "recheck":
        chunks = [json.loads(l) for l in open(sys.argv[2], encoding="utf-8")]
        index = _build_cite_index(chunks)
        rows = [json.loads(l) for l in open(sys.argv[3], encoding="utf-8")]
        bad = 0
        for r in rows:
            miss = check_citations(r.get("answer", ""), chunks, index)
            r["bad_citations"] = miss
            if miss:
                bad += 1
        with open(sys.argv[3], "w", encoding="utf-8") as f:
            for r in rows:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
        print(f"{len(rows)} 条重算完成，存在可疑引用的 {bad} 条 -> {sys.argv[3]}")
    elif sys.argv[1] == "query":
        chunks = [json.loads(l) for l in open(sys.argv[2], encoding="utf-8")]
        q = sys.argv[3]
        k = int(sys.argv[4]) if len(sys.argv) > 4 else 3
        for score, c in BM25(chunks).search(q, k):
            print(f"[{score}] {c['anchor']}")
            print("   " + c["text"][:160].replace("\n", " "))
