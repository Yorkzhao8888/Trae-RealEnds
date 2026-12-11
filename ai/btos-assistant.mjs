#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * BTOS 架构 ICL 问答（零依赖）
 *
 * 把 BTOS 知识资产（docs + 关键源码）一次性塞进 1M 上下文，
 * 用 DeepSeek-V4.1-Flash-1017 做推理问答。
 *
 * 设计约束（来自经验 100037242 + 100028385）：
 *  1. schema 固化：显式 messages + reasoning_effort=high，无隐式 fallback；
 *  2. 强约束注入：上下文切片编号 [C1][C2]...，回答必须带引用块号，
 *     缺失信息输出"未知"，禁止编造。
 *
 * 用法：
 *   node btos-assistant.mjs --question "IoT gateway 的 profile 匹配规则？"
 *   node btos-assistant.mjs --interactive
 *   node btos-assistant.mjs --dry-run            # 只打印上下文体量
 *   APIKEY=xxx BASE=xxx MODEL=xxx node btos-assistant.mjs -q "..."
 */

import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

// === 1. 知识资产清单（与 README 关键口径对齐） ===
const SOURCES = [
  // 五层架构总览（最新 v1.6，2026-12-11，服从 22 号 v2.8）
  { file: 'docs/btos-five-layer-architecture-v1.6.md', role: 'architecture', sliceAt: '\n# ' },
  // 架构与总览
  { file: 'README.md', role: 'overview', sliceAt: '## ' },
  { file: 'STATUS.md', role: 'status', sliceAt: '\n## ' },
  // 壳契约（核心）
  { file: 'docs/shell-contract.md', role: 'contract', sliceAt: '\n## ' },
  { file: 'docs/uendos-dev-onboarding-v0.3.1.md', role: 'guide', sliceAt: '\n## ' },
  { file: 'docs/btos-oas-auth-protocol.md', role: 'protocol', sliceAt: '\n## ' },
  // SDK
  { file: 'sdk/README.md', role: 'sdk', sliceAt: '\n## ' },
  // IoT gateway（源码为主）
  { file: 'iot-gateway/src/profiles.js', role: 'iot_src', sliceAt: '\nfunction ' },
  { file: 'iot-gateway/src/gateway.js', role: 'iot_src', sliceAt: '\nfunction ' },
  // Edge store
  { file: 'edge-store/README.md', role: 'edge', sliceAt: '\n## ' },
  { file: 'edge-store/src/server.js', role: 'edge_src', sliceAt: '\nfunction ' },
  // Shell core
  { file: 'shell-core/core.js', role: 'shell_core', sliceAt: '\n// ===' },
];

// === 2. 上下文组装 ===
// 每条切片 ≤ 6000 字节（~1500 token），避免单块太粗。
const MAX_CHUNK_BYTES = 6000;

function readText(p) {
  const full = join(REPO_ROOT, p);
  if (!existsSync(full)) return null;
  return readFileSync(full, 'utf8');
}

function sliceByMarker(text, marker) {
  // 按标题/函数签名等 marker 切，marker 留在第二段开头。
  const parts = [];
  let last = 0;
  let idx = text.indexOf(marker);
  let guard = 0;
  while (idx !== -1 && guard++ < 2000) {
    if (idx > last) parts.push(text.slice(last, idx));
    // 必须跳 marker 本身，否则 idxOf(idx) 下一轮还卡在同一个位置 → 死循环
    last = idx + marker.length;
    idx = text.indexOf(marker, last);
  }
  if (guard >= 2000) console.warn(`[btos-assistant] sliceByMarker guard hit for "${marker.slice(0,12)}"`);
  if (last < text.length) parts.push(text.slice(last));
  return parts.filter((s) => s.trim().length > 20);
}

function chunkSplit(slices, maxBytes = MAX_CHUNK_BYTES) {
  // 合并过小的切片，不超 maxBytes；过大的切片二次硬切。
  const out = [];
  let buf = '';
  for (const s of slices) {
    if (buf.length + s.length + 1 > maxBytes && buf.length > 0) {
      out.push(buf.trim());
      buf = '';
    }
    if (s.length > maxBytes) {
      // 硬切：按行切，不破坏语义
      let remain = s;
      while (remain.length > maxBytes) {
        let cutAt = remain.lastIndexOf('\n', maxBytes);
        if (cutAt < maxBytes / 2) cutAt = maxBytes;
        out.push(remain.slice(0, cutAt).trim());
        remain = remain.slice(cutAt);
      }
      if (remain.trim().length > 20) buf = remain;
    } else {
      buf += (buf ? '\n' : '') + s;
    }
  }
  if (buf.trim().length > 0) out.push(buf.trim());
  return out;
}

function buildCorpus() {
  const blocks = [];
  let idx = 1;
  for (const src of SOURCES) {
    const text = readText(src.file);
    if (!text) continue;
    const slices = sliceByMarker(text, src.sliceAt);
    const chunks = chunkSplit(slices);
    for (const chunk of chunks) {
      blocks.push({
        id: `C${idx++}`,
        src: src.file,
        role: src.role,
        text: chunk,
      });
    }
  }
  return blocks;
}

function contextBytes(blocks) {
  return blocks.reduce((s, b) => s + b.text.length, 0);
}

// === 3. 约束式 System Prompt ===
// 经验 100028385：上下文块带编号、回答必须标引用、缺失输出"未知"。
// 双箭头：先收元信息（块数、体量），再收实际块数组 → 返回最终 system prompt。
const SYSTEM_TEMPLATE = (blockCount, totalBytes) => (blocks) => `你是 BTOS（真实端壳收集仓）的架构专家。你只能引用下方编号的上下文块 [C1]…[C${blockCount}] 回答。

## BTOS 核心术语硬约束（不可混淆，优先于上下文）

| 术语 | 定义 |
|---|---|
| **DyardOS** | BTOS 横切只读孪生层（视图），不占五层架构任何一层；**只发 GET，不写任何业务表**；iot.write 仍 E_UNSUPPORTED |
| **UendOS 壳** | "人机边缘"——界面、能力桥、入口分发；与 DyardOS 不合并、不互相托管 |
| **四宝矩阵** | Beaulife（生活宝 XUF）/ Cajob（工作宝 XPN 职聘云）/ XSO（经营宝 XPZL 工场云）/ Xeco（生态宝 XECO 知味云）；BCP/BJP/BRP/BHP/GMP/GVP 聚合进四宝 |
| **thing_code** | DyardOS 对外业务主键，落店根设备 id；UUID 只进 meta.uuid（租户重建不丢历史） |
| **IoT gateway** | 只读采集网关，4 种 worker：fixture/mqtt/vendor-http/dyard；零依赖 Node 18+ |
| **OAS v0.7 身份头** | x-oas-subject 恒为 m2m（省略会被 OAS 当 human 轨，违反只读约束） |
| **P2 阶段** | edge-store 完成标志：IoT 只读数据面与看板 + UDP 发现 |

## 回答规则（必须严格遵守）

1. **只引用上下文**：所有事实必须能追溯到某个 [Cn] 块。上下文里找不到的信息，必须回答"**未知：该信息不在 BTOS 架构文档中**"，**禁止编造**。
2. **必须标引用**：回答中的每个事实/结论后面都要带块号，格式如：\`…因此 Shell 层只负责怎么送、送多少、何时送，不裁决业务 [C3, C12]\`。
3. **可以拒绝回答**：如果问题超出 BTOS 架构范围（如 iOS 越狱、React 源码），说"这超出了我的知识范围"。
4. **代码类问题**：给出代码片段时，在开头注明来源文件（如"来自 iot-gateway/src/profiles.js [C${blockCount}]"）。
5. **对比类问题**：用表格列出每个方案的约束/收益，每条结论后标引用块号。

## 知识上下文（${blockCount} 块 · ${(totalBytes / 4).toFixed(0)} tokens 估算）

${blocks.map((b) => `### ${b.id} (${b.src} · ${b.role})\n${b.text}`).join('\n\n---\n\n')}

现在，请回答用户问题。`;

// === 4. API 调用（schema 固化，不留 fallback） ===
// 经验 100037242：显式 messages schema + reasoning_effort 固定 + 失败即报错。
async function chat({ apiKey, base, model, messages, stream = false }) {
  const body = {
    model,
    messages,
    max_tokens: 2048,
    reasoning_effort: 'high',       // Flash 支持 low/high/max；high 足够问答且更经济
    stream,
    temperature: 0.1,               // 知识问答要稳定，不要发散
  };
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '(no body)');
    throw new Error(`api_${res.status}: ${detail.slice(0, 300)}`);
  }
  if (stream) return res.body;
  return res.json();
}

async function streamChat({ apiKey, base, model, messages }) {
  const body = {
    model,
    messages,
    max_tokens: 2048,
    reasoning_effort: 'high',
    stream: true,
    temperature: 0.1,
  };
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '(no body)');
    throw new Error(`api_${res.status}: ${detail.slice(0, 300)}`);
  }
  // DeepSeek Flash 输出 reasoning_content + content，跳过 reasoning 只打正文
  let buffer = '';
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let obj;
      try { obj = JSON.parse(payload); } catch { continue; }
      const delta = obj.choices?.[0]?.delta?.content;
      if (delta) process.stdout.write(delta);
    }
  }
  process.stdout.write('\n');
}

// === 5. CLI ===
function parseArgs(argv) {
  const out = { interactive: false, dryRun: false, question: null, stream: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--interactive' || a === '-i') out.interactive = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--question' || a === '-q') out.question = argv[++i];
    else if (a === '--no-stream') out.stream = false;
    else if (a === '--help' || a === '-h') {
      console.log(`
BTOS 架构 ICL 问答 demo

用法:
  node btos-assistant.mjs -q "IoT gateway profile 匹配规则？"
  node btos-assistant.mjs -i                  # 多轮交互
  node btos-assistant.mjs --dry-run           # 只打印上下文体量
  node btos-assistant.mjs -q "..." --no-stream

环境变量:
  APIKEY  (必填)
  BASE    默认 https://xthings-ai.cewaycloud.com/v1
  MODEL   默认 DeepSeek-V4.1-Flash-1017
`);
      process.exit(0);
    }
  }
  return out;
}

function usageError(msg) {
  console.error('btos-assistant: ' + msg);
  console.error('用 --help 看用法。');
  process.exit(2);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const apiKey = process.env.APIKEY;
  const base = process.env.BASE || 'https://xthings-ai.cewaycloud.com/v1';
  const model = process.env.MODEL || 'DeepSeek-V4.1-Flash-1017';

  if (args.dryRun) {
    const blocks = buildCorpus();
    const bytes = contextBytes(blocks);
    console.log(`blocks=${blocks.length}  total_bytes=${bytes}  est_tokens=${(bytes / 4).toFixed(0)}`);
    const groups = {};
    for (const b of blocks) groups[b.src] = (groups[b.src] || 0) + 1;
    for (const [src, n] of Object.entries(groups)) console.log(`  ${String(n).padStart(2)}  ${src}`);
    return;
  }

  if (!apiKey) usageError('缺少 APIKEY 环境变量');
  if (!args.question && !args.interactive) usageError('必须指定 --question 或 --interactive');

  console.error('[btos-assistant] 正在组装知识上下文…');
  const blocks = buildCorpus();
  const totalBytes = contextBytes(blocks);
  const systemContent = SYSTEM_TEMPLATE(blocks.length, totalBytes)(blocks);
  console.error(`[btos-assistant] ${blocks.length} 块 · ${totalBytes}B ≈ ${(totalBytes / 4).toFixed(0)} tokens 已就绪`);

  const baseMessages = [{ role: 'system', content: systemContent }];

  if (args.interactive) {
    const hist = [];
    const prompt = `[btos] > `;
    process.stdout.write(prompt);
    for await (const line of consoleInput()) {
      const q = line.trim();
      if (!q) continue;
      if (['exit', 'quit', 'bye'].includes(q.toLowerCase())) break;
      const msgs = [...baseMessages, ...hist, { role: 'user', content: q }];
      console.error('[btos-assistant] 正在推理…');
      try {
        if (args.stream) {
          await streamChat({ apiKey, base, model, messages: msgs });
        } else {
          const r = await chat({ apiKey, base, model, messages: msgs });
          console.log(r.choices[0].message.content);
        }
        hist.push({ role: 'user', content: q });
        // 简化：不回灌完整 assistant 输出避免 token 膨胀；多轮只串用户问题。
        // 如果需要完整多轮，可把 assistant 输出也 push 进 hist。
      } catch (e) {
        console.error('[ERROR]', e.message);
      }
      process.stdout.write(prompt);
    }
    return;
  }

  // 单次
  const msgs = [...baseMessages, { role: 'user', content: args.question }];
  console.error('[btos-assistant] 正在推理…');
  try {
    if (args.stream) {
      await streamChat({ apiKey, base, model, messages: msgs });
    } else {
      const r = await chat({ apiKey, base, model, messages: msgs });
      console.log(r.choices[0].message.content);
    }
  } catch (e) {
    console.error('[ERROR]', e.message);
    process.exit(1);
  }
}

// 轻量行读取器（REPL 用）
async function* consoleInput() {
  const bufs = [];
  const p = new Promise((resolve) => {
    process.stdin.once('end', () => resolve());
    process.stdin.once('error', () => resolve());
  });
  process.stdin.setEncoding('utf8');
  let line = '';
  const iter = process.stdin[Symbol.asyncIterator]?.() || (async function* () {
    for await (const chunk of process.stdin) yield chunk;
  })();
  try {
    for await (const chunk of iter) {
      for (const ch of chunk) {
        if (ch === '\n') {
          yield line;
          line = '';
        } else line += ch;
      }
    }
    if (line) yield line;
  } finally {
    await p;
  }
}

main().catch((e) => {
  console.error('[btos-assistant][fatal]', e.message);
  process.exit(1);
});
