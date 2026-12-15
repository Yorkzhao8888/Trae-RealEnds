# ai/agents/ —— 业务 Agent Profile

每个 JSON 是一份 agent 定义，代理层按 `agent_id` 加载，决定：注入什么提示词、只检索哪些语料、允许哪些动作。

## 字段

| 字段 | 含义 | 谁用 |
|---|---|---|
| `agent_id` | 唯一标识，`{层}-{铺码小写}` | 路由 |
| `name` / `display` / `code` | 知X 名 / 展示名 / 铺码 | 展示 |
| `layer` | 户侧综合铺 / 生态铺 / 平台铺 / 运营 / 治理 | 分组 |
| `subjects` | **匹配的主体户**（谁在用这个 agent） | 鉴权、合同主体判定 |
| `duty` | 职责一句话 | 提示词 |
| `faces.E` / `faces.M` | E 面执事 / M 面主事 的可执行动作 | 动作闸门 |
| `corpus_tags` | 语料锚点包含任一子串才可检索 | 检索过滤 |
| `guard_allow` | 该 agent 额外放行的标识符（白名单补充） | guard |

## 硬规则

1. **户不是 agent**。`subjects` 里出现的才是户；agent 只回答"在哪个铺做什么"。
2. `faces.E` 只允许 `propose / draft / simulate / notify`；`apply / approve / reject` 必须在 `faces.M`。
3. 资金动作必须带 `by human:<id>`；写动作必须带 guard `if <key>(<op><value>)`。
4. `corpus_tags` 是**子串匹配**，不是路径前缀——多根构建时锚点会带 `Trae-RealEnds/` 或 `BTOS商业计划书/` 前缀，用子串才不会漏。

## 路由约定

```
POST /agents/{agent_id}/v1/chat/completions
```

不带 `agent_id` 时走默认（`gov-ziway`），保持现有 `POST /v1/chat/completions` 行为不变。

## 当前 18 个，目标 22

缺 4 个（知售 EBCP 销售铺、知业 + 2 未定）。补齐时新增 JSON 即可，不改代码。
