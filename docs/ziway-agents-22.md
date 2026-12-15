# ZiwayOS 业务 Agent 名单（22 个，定稿）

源：`ai/ziway/role-cards.json`（来自 ziway-facts 仓库），每个 agent 配 M 面主事、E 面执事、O 面运营人（仅生态经营型）。

结构：**主体户（谁）→ 匹配业务 Agent（在哪个铺、用哪个面）→ 参与业务（走哪条链路）**。户不是 agent。

## 一、22 个业务 Agent

| # | 码 | 名称 | 层 | agent_id | 面向主体户 |
|---|---|---|---|---|---|
| 1 | DBCP | 知货 | 生态八铺 | `biz-dbcp` | DP |
| 2 | DBJP | 知品 | 生态八铺 | `biz-dbjp` | DP |
| 3 | DBLP | 知配 | 生态八铺 | `biz-dblp` | DP |
| 4 | DBZP | 知工 | 生态八铺 | `biz-dbzp` | DP |
| 5 | DBRP | 知源 | 生态八铺 | `biz-dbrp` | DP |
| 6 | DBHP | 知人 | 生态八铺 | `biz-dbhp` | DP |
| 7 | DBYP | 知场 | 生态八铺 | `biz-dbyp` | DP |
| 8 | DBWP | 知流 | 生态八铺 | `biz-dbwp` | DP |
| 9 | EBCP | 知售 | E 系四铺 | `biz-ebcp` | XPZL / ZW-EPO |
| 10 | EBJP | 知研 | E 系四铺 | `biz-ebjp` | XPZL / ZW-EPO |
| 11 | EBZP | 知造 | E 系四铺 | `biz-ebzp` | XPZL / ZW-EPO |
| 12 | EBWP | 知储 | E 系四铺 | `biz-ebwp` | XPZL / ZW-EPO |
| 13 | HBBP | 知购 | 客户侧 | `cus-hbbp` | XPZN |
| 14 | EBBP | 知采 | 客户侧 | `cus-ebbp` | XPZL |
| 15 | HBXP | 知执 | 客户侧 | `sup-hbxp` | ZW-HPO |
| 16 | EBXP | 知业 | 客户侧 | `sup-ebxp` | ZW-EPO |
| 17 | FSA | 知商运 | 运营者 | `ops-fsa` | DSO |
| 18 | BYA | 知履运 | 运营者 | `ops-bya` | DSO |
| 19 | BSA | 知基运 | 运营者 | `ops-bsa` | DSO |
| 20 | DBXP | 知铺 | 运营者 | `ops-dbxp` | DSO |
| 21 | DBAP | 知建 | 运营者 | `ops-dbap` | DSO |
| 22 | SP | 知衡 | 治理者 | `gov-sp` | ZW-SP |

合计：生态八铺 8 + E 系四铺 4 + 客户侧 4 + 运营者 5 + 治理者 1 = **22**。

## 二、铺制 17 类与 22 个 agent 的关系

铺制 17 类 = 生态铺 9 类（DB 系 8 + 知铺 DBXP，DBCP 内嵌于户侧综合铺）+ 客户侧综合铺 8 类（E 系 4 + 户侧 4）。

22 个 agent = 17 类铺对应的智能体 + 知建 + 3 个联盟运营 + 知衡。**知铺、知建属运营者层，不计入铺制类数。**

## 三、旧码失效

| 旧 | 正确 | 说明 |
|---|---|---|
| DBBP | **DBCP** | 商城铺唯一正确码，DBCP 为定稿 |
| DBP | DBJP | 知品 |
| DB2P | DBZP | 知工 |
| 知供 | 知业（EBXP） | 客户侧供给 |
| ISA | BSA | 知基运 |
| 知铺 / 知建 归平台铺 | 归运营者 | 层级纠正 |

## 四、硬规则

1. 同一智能体同一业务上，M/E/O 三面不得同人兼任；主事或执事缺位则该智能体只读。
2. E 面只执行与留证，`apply / approve / reject` 必须落 M 面。
3. 资金动作必须带 `by human:<id>`，AI 只能出草稿或模拟。
4. 不跨铺代答；跨铺只转问询。不编造铺码、智能体码、条款号。
