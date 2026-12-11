#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * BTOS LoRA 训练数据生成器（三层架构）
 *
 * Layer 1: Anchor QA   — 手工编写的高质量单轮问答（术语零漂移）
 * Layer 2: Safe Variants — 程序生成：对每条 anchor 套安全模板换角度问，
 *                          答案**完全复用** anchor 的 a（术语零漂移）
 * Layer 3: Multi-turn   — 手工编写的多轮 follow-up 对话组
 *
 * 输出：ai/btos-lora-train.jsonl（DeepSeek FineTune 兼容格式）
 * 格式：每行 {"messages": [system?, user, assistant, user, assistant, ...]}
 *
 * 用法：node ai/generate-lora-jsonl.mjs        # 完整扩展（推荐）
 *       node ai/generate-lora-jsonl.mjs --anchor-only  # 只输出 anchor（113 条）
 *       node ai/generate-lora-jsonl.mjs --variants=N   # 每条 anchor 扩 N 条变体
 *
 * 设计原则：
 *  1. 高质量 > 高数量：每条答案必须追溯到仓库文档中的确定事实
 *  2. 口径强一致：同一概念在所有 QA 中用词完全相同
 *     （DyardOS = BTOS 只读孪生层，壳 = 人机边缘，iot.write = E_UNSUPPORTED）
 *  3. Safe variants 的答案完全复用 anchor 的 a——模板只改问题，答案一行不差
 *  4. System prompt 不含上下文块（微调后模型应"记住"知识，而非每次 ICL 注入）
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = resolve(__dirname, 'btos-lora-train.jsonl');

// === System Prompt（精炼版，无 ICL 上下文注入） ===
const SYSTEM_PROMPT = `你是 BTOS（真实端壳收集仓）的架构专家。BTOS 是四宝产品矩阵（Beaulife/Cajob/XSO/Xeco）背后的统一架构。

## 回答规则
1. 只用 BTOS 架构体系内的术语回答，不引入外部概念。
2. 明确区分：壳（人机边缘）、DyardOS（BTOS 只读孪生层）、IoT gateway（只读采集网关）、edge-store（店根）。
3. 对于已知的约束边界，必须显式说明（如"iot.write 仍 E_UNSUPPORTED"、"DyardOS 只发 GET"）。
4. 对比类问题优先用表格。
5. 不知道就说"该信息不在 BTOS 架构文档中"，禁止编造。`;

// ================================================================
// Layer 1: ANCHOR QA — 零漂移，原样保留。答案是唯一事实源。
// ================================================================

const QA = [
  // ===== 1. 核心口径澄清 =====
  { q: 'DyardOS 现在的定位是什么？', a: 'DyardOS 是 BTOS 的横切只读孪生层（视图）。它订阅 ThingOS / PlazOS / BoothOS / BXPOS / FinOS 五域的设备、场域、铺位、商品数据，聚合成只读接口，不占五层架构中的任何一层。' },
  { q: 'DyardOS 和之前说的"物物边缘"是什么关系？', a: '"物物边缘"是旧口径（2026-11-11 及之前），当时因 BTOS 域模型尚未定音而临时归类。2026-12-11 按 49 号《统一域模型 v1.0》与 v1.6《五层架构链路》校正为"BTOS 横切只读孪生层（视图）"。定位变了，但接入事实不变——网关接的仍是 DyardOS 只读接口。' },
  { q: 'UendOS 壳的定位是什么？', a: 'UendOS 壳（真实端壳收集仓）是"人机边缘"——负责界面、能力桥与入口分发。壳与 DyardOS 不合并成一个产品，壳不接管 BTOS 域编排，DyardOS 不接管 UI 与人类身份。' },
  { q: '四宝产品矩阵是哪四个？', a: '四宝 = 生活宝 Beaulife、工作宝 Cajob、经营宝 XSO、生态宝 Xeco。BCP/BJP/BRP/BHP/GMP/GVP 作为业务端 entry 聚合进四宝，不再各自独立成包。Ziway 是"食业"产业互联网生态品牌，保留但不等于 Xeco。' },
  { q: 'BTOS 有哪五个业务域？', a: 'ThingOS（设备域）、PlazOS（场域）、BoothOS（铺位域）、BXPOS（交易域）、FinOS（财务域）。DyardOS 作为横切只读孪生层订阅这五域数据做聚合视图。' },
  { q: 'DyardOS 的只读红线是什么？', a: 'DyardOS 只订阅各域事件与查询接口，不建业务表、不反向写。worker 只发 GET，不调用任何控制或写入接口。iot.write 仍返回 E_UNSUPPORTED。若将来需要下发指令，必须单独设计命令面（租约、责任人、审计、回执、幂等），不得复用事件通道。' },
  { q: '为什么 DyardOS 不和壳合并成一个产品？', a: '壳是人机边缘，负责 UI、能力桥、入口分发与人类身份；DyardOS 是 BTOS 只读读侧，负责五域聚合视图。两者职责正交：壳面向人，DyardOS 面向数据。合并会让壳被迫接手域编排复杂度，同时让 DyardOS 承担 UI 耦合，违反单一职责。' },
  { q: 'UendOS 和 BTOS 是什么关系？', a: 'UendOS 是壳运行时 + SDK（开发者工具链），负责把四宝矩阵的业务入口打包成各端（iOS/Android/PC/小程序）可分发的产物。BTOS 是后端统一架构（五域 + 横切孪生层）。UendOS 壳运行时接 BTOS 的只读数据面，是 BTOS 的人机边缘。' },
  { q: 'thing_code 是什么？', a: 'thing_code 是 DyardOS 对外暴露的业务键，落店根设备 id。UUID 只进 meta.uuid，不直接对外——这样重建租户不会断历史。' },
  { q: '为什么 DyardOS 要区分 profile 和 model？', a: 'profile 是能力档（比如"支持扫码 + 温湿度 + 联网"），model 是硬件型号（比如"ZKTeco INBO-2"）。分开映射后，同一 profile 可以匹配多个硬件型号，profile 匹配规则不会因为换硬件而失效。' },

  // ===== 2. 架构层关系 =====
  { q: 'BTOS 的五层架构是什么？', a: '五层从上到下：① 人机边缘（UendOS 壳）、② 场域编排（PlazOS 编排层）、③ 业务域服务（ThingOS/BoothOS/BXPOS/FinOS）、④ 数据面（只读孪生层 DyardOS + 各域数据库）、⑤ 基础设施（OAS 鉴权、消息总线、存储）。DyardOS 是横切层，不占五层中的任何一层。' },
  { q: '五层架构中，IoT 网关在哪一层？', a: 'IoT 网关（iot-gateway）位于人机边缘与数据面之间——它负责从 DyardOS 只读孪生层/MQTT/厂商云采集数据，归一后通过 POST /iot/ingest 落店根（edge-store），不新开数据面。壳、SDK 与四品牌桥零改动。' },
  { q: '店根（edge-store）在架构中的位置？', a: '店根是门店边缘服务，运行在门店本地盒子上。它从 IoT 网关接收设备数据（/iot/ingest），同时从云根接收商品读模型（下行），负责本地原子扣减、租约、冲突分级、定时退避回传。P2 阶段完成了 IoT 只读数据面与看板。' },
  { q: '云根（cloud-root）和店根（edge-store）的关系？', a: '云根是参考实现，运行在 47 机常驻（systemd + Caddy），负责上行幂等接收店根数据、冲突判定、下行商品读模型。店根是门店本地实例，两者端到端打通。云根还负责商店 M1 授权（租户/座位/门店配额/过期）和 M2 下载统计与灰度。' },
  { q: '壳的"两层一面"定位是什么意思？', a: '"两层一面"指壳同时承担：① 入口编排层（entry.open / entries()）、② 能力桥接层（iot.* / secure.* / identity.* 等能力）、③ 安全面（identity 令牌只存安全存储、secureStore 拒绝 localStorage）。' },
  { q: 'BTOS 的域模型由哪个文档定义？', a: '49 号《统一域模型 v1.0》定义 BTOS 五域（ThingOS/PlazOS/BoothOS/BXPOS/FinOS）的统一口径与跨域关联。v1.6《五层架构链路》定义每层的职责边界与调用方向。shell-contract §39 对齐这两份文档，DyardOS 定位校正即基于此。' },
  { q: 'UendOS 壳的四品牌桥是什么？', a: '四品牌桥由同一份 core.js 生成，通过 window.Shell + 品牌别名（如 window.XiaoShell）暴露统一 API，实现"一套壳、四品牌名"。包含主题 CSS 变量、插件注册、离线队列、事件回看、IoT 接入等能力。' },

  // ===== 3. 技术实现细节 =====
  { q: 'IoT gateway 支持哪些 worker 类型？', a: '四种 worker：fixture（假设备源，零依赖）、mqtt（MQTT 3.1.1 订阅端，QoS 0-1、TLS、断线重连/重订阅）、vendor-http（厂商云 HTTP 只读轮询，多 source 失败隔离）、dyard（DyardOS 只读孪生层，GET 名册 + 可选事件通道）。workers 数组决定启用哪些。' },
  { q: 'DyardOS worker 的设备名册增量机制是怎样的？', a: '名册通过 GET /api/dyardos/contract/readonly/devices 获取，支持 ?since= 时间戳 + If-None-Match: <etag>。304 时复用当前台账，200 时全量替换。网关按 IOT_DEVICE_REFRESH_MS 定时重取（建议 300000ms），新增设备免重启，除显式归档外只增改不删。' },
  { q: 'DyardOS 的归档闭环是什么？', a: '闭环四步：① DyardOS 名册返回 {thing_code, status: "archived", updated_at}；② worker 转成 {id, archived: true} 发给 gateway；③ gateway 清本地台账、心跳不再上报该设备；④ 店根保留历史记录，靠 staleAfterMs 自然转超期。归档不丢历史。' },
  { q: 'DyardOS 上报的 iot_protocol 如何映射？', a: 'iot_protocol 由网关映射为四种物理传输：rs485→serial、zigbee/lora→mqtt、tcp→http、其它（ble/nfc）直接映射。profile 匹配规则用映射后的 transport 字段，因此不受上游命名变化影响。' },
  { q: 'DyardOS 的身份头规范（OAS v0.7）？', a: '三个头：x-oas-user-id（缺省 iot-gateway）、x-oas-auth-scope（缺省 dyardos:read）、x-oas-subject（恒为 m2m，只有 subject=org 才带 x-oas-org）。网关从不省略 subject——省略会被 OAS 当 human 轨放行，违反只读约束。' },
  { q: 'IoT gateway 的 profile 契约包含哪些字段？', a: 'profile 包含：profile（能力档名，如 retail.scanner.v1）、vid/pid（硬件厂商/型号，可选匹配）、capabilities（支持的读数类型）、transport（物理传输类型）、timezone（时区）。schema 在 iot-gateway/schema/profile.schema.json，示例 4 个（扫码枪/温湿度/门禁/工牌）。' },
  { q: 'MQTT worker 的 retain 消息为什么标 degraded？', a: 'retain 消息表示 broker 存了最后一条，但 gateway 无法判断消息新鲜度——可能是几毫秒前也可能是几小时前。因此 retain=True 时 gateway 标 degraded 状态，供店根根据业务逻辑决定是否信任。' },
  { q: 'vendor-http worker 的失败隔离机制？', a: '多个 source 逐个拉取，互不拖累。一个 source 失败只记 lastError 和失败计数，其余继续采集。恢复后自动回到正常。itemsPath 支持嵌套 JSON 路径提取数组，tokenEnv 从环境变量取凭证。' },
  { q: 'IoT gateway 的 spool 文件重试机制？', a: '网关采集后先尝试 POST /iot/ingest 给店根；店根不可达时落到本地 spool 队列，带时间戳递增文件名。下一次 ingest 成功后自动清理最早的 spool 文件。避免因店根短暂离线丢数据。' },
  { q: 'IoT gateway 的 heartbeats 包含什么？', a: '网关每 IOT_HEARTBEAT_MS（默认 30000ms）发心跳，包含：gatewayId、worker 状态（各 source 是否在线、最后错误）、设备总数、已归档数。店根 90s 未收到即判网关离线。' },
  { q: 'Shell core 的离线队列（shell:queue-restored）？', a: 'Shell 为每个品牌作用域维护独立离线队列。当网络不可用时，entry.open 等调用进队；网络恢复时自动 flush，触发 shell:queue-restored 事件让业务端知道"队列已回灌完毕"。队列不跨品牌串扰。' },
  { q: 'Shell events 的回看能力？', a: 'Shell.events.recent 保留最近 N 条已触发事件（含事件名、payload、时间戳）。业务端在重连时可消费历史事件，不丢上下文。默认保留 100 条，可配置。' },
  { q: 'SDK 的一键出包支持哪些平台？', a: 'App 端（iOS/Android）用 Capacitor 6，一键出 Debug APK 和 --release 签名；PC 端（macOS/Windows）用 Electron 33，一套代码出两平台；小程序端原生。lite/standard/pro 三档裁剪。' },
  { q: 'SDK 的 Ed25519 插件签名机制？', a: 'uendos plugin sig 命令生成签名，trusted.json 记录已信任的 signer，默认拒绝未签名插件，已安装插件需 manifest + signer 匹配。uendos.plugins.lock 固定依赖版本与签名，防止供应链攻击。' },
  { q: 'Shell 运行时的版本档位（lite/standard/pro）裁剪？', a: 'lite：无 IoT、无 secureStore、无入口编排（适合极简壳）；standard：IoT + secureStore + 基础入口（主力档）；pro：全能力（含插件注册、更新通道、灰度、诊断快照）。SDK init 时 --edition 选择，构建期裁剪无效代码。' },

  // ===== 4. 安全与边界 =====
  { q: '为什么 iot.write 返回 E_UNSUPPORTED？', a: 'iot-gateway 是只读网关——四种 worker（fixture/mqtt/vendor-http/dyard）全部是只读采集源，没有下发控制指令的通道。iot.write 返回 E_UNSUPPORTED 是有意的设计约束，防止调用方误以为 gateway 能控制设备。若要控制，需单独设计命令面。' },
  { q: '为什么 identity 的令牌只存 secureStore 不存 localStorage？', a: 'localStorage 可被任何同源脚本读取，存在 XSS 泄漏风险。secureStore 由壳层原生实现（iOS Keychain / Android Keystore / Electron safeStorage），JS 层只暴露 get/set/remove 接口，令牌不出 JS 上下文。这是壳安全面的硬约束。' },
  { q: '为什么 Shell.diagnostics() 不返回令牌？', a: 'diagnostics 用于诊断上报（心跳、自检），会被发到运维端。identity.current 只返回用户身份标识（userID、tenant、displayName），敏感令牌只在 secureStore 内部，从不进事件、诊断快照或外部回调。' },
  { q: 'OAS 鉴权接入协议的核心流程？', a: '授权码 + PKCE：App 生成 PKCE→OAS 授权→回传 auth code→用 code + PKCE 换 access/refresh token。跨 App ticket：OAS 签发一次性 ticket，有效期内另一个 App 可免授权直接登录。token 含 scope、租户、角色 claims。' },
  { q: '什么情况下 shell:identity-expired 会触发？', a: 'refresh token 过期、OAS 端主动吊销、或 identity.current 调用返回 401 时触发。业务端应在此时引导用户重新登录，期间 secureStore 不自动尝试刷新——壳不替业务做登录状态恢复。' },
  { q: '壳的能力白名单 caps.allow 有什么作用？', a: 'caps.allow 是构建期注入的白名单，只有列出的能力才会在 Shell 对象上暴露。比如 lite 档 caps.allow 不含 iot.devices，Shell.iot 就不存在，业务端调用会直接报 undefined 而非 E_UNSUPPORTED。比运行时检查更彻底。' },

  // ===== 5. 对比与选型 =====
  { q: 'MQTT vs DyardOS 接入：各有什么优缺点？', a: 'MQTT：实时性高、支持离线消息（retain），但需要在每个门店维护 MQTT broker，运维成本高；DyardOS：集中式名册管理、设备身份由 DyardOS 统一发，不用管 broker，但有秒级延迟，且只读。两者可共存——同一份 profile，不同 worker。优先级：IOT_DYARD_CONFIG > IOT_MQTT_CONFIG > fixture。' },
  { q: 'fixture worker 为什么默认启用？', a: 'fixture 是零依赖假设备源，用于本地开发和 CI 测试。启动即用，不需要 MQTT broker、厂商云账号或 DyardOS 只读接口。真实部署时关掉 fixture，打开 mqtt / vendor-http / dyard 其中一种。profile 契约不变。' },
  { q: 'shell:iot-ack 事件和直接读 iot.devices 有什么区别？', a: 'iot.devices 是同步 API，返回当前已知设备台账的快照；shell:iot-ack 是事件，每次 gateway 上报新读数时触发，payload 含设备 id 和最新值。前者适合查询，后者适合订阅。两者来源相同——都是 gateway 的 ingest 数据经店根回传后暴露给壳。' },
  { q: 'IoT gateway adapter（@uendos/plugin-iot-gateway）和直接访问 DyardOS 有什么区别？', a: 'adapter 是构建期插件，在壳里注入 iot.gateway 只读代理，提供 iot.gateway.devices / iot.gateway.readings / iot.gateway.events 长轮询接口；直接访问 DyardOS 需要在每个接入方实现身份头、ETag 增量、字段映射等。adapter 把这些封装成壳能力，业务端零配置。adapter 不声明 write——仍只读。' },
  { q: 'lite/standard/pro 三档怎么选？', a: 'lite：极简壳、无 IoT、无 secureStore——适合纯信息展示类应用；standard（主力）：IoT + secureStore + 基础入口——适合经营类/运营类应用；pro：全能力 + 插件注册 + 更新通道 + 灰度——适合需要独立迭代的大型生态应用。同一套源码通过 --edition 构建时裁剪。' },
  { q: '为什么 SDK 的 uendos 命令要在 App 模板目录下运行？', a: 'uendos.config.json 放在 App 根目录，是该 App 的唯一配置源。uendos init 在指定目录创建模板，之后 sync/conformance/doctor 都从当前目录读取 config。多 App 各自有独立配置，互不干扰。' },

  // ===== 6. 工程实践与约束 =====
  { q: '版本档位是在哪个阶段决定的？构建期还是运行时？', a: '构建期。uendos init --edition standard 在 uendos.config.json 里写 edition 字段，之后 uendos build 时按 edition 裁剪代码（比如 lite 档不打包 shell:iot-ack 相关逻辑）。运行时 caps.allow 由壳读取 config 注入，不再有 edition 概念。' },
  { q: '更新通道 stable/beta 是怎么工作的？', a: 'publish --channel stable|beta 各自有独立的指针文件（release/channels.json 记录 stablePtr 和 betaPtr）。壳启动时读 channels.json 看自己的通道版本是否落后。灰度 publish --rollout 可以控制 beta 只覆盖一定比例设备。软回滚 publish --rollback 切回上一个 stable 版本。注意：只切壳内配置和插件版本，不做二进制降级。' },
  { q: 'Shell.diagnostics() 应该在什么场景调用？', a: '诊断调用场景：① 真机自检页（壳启动后首次展示，用户可主动触发）；② 心跳附带（壳定时上报状态摘要给运维）；③ 异常捕获时（try/catch 里把 diagnostics 打出来帮助排查）。返回：网关状态、IoT 最新读数、队列积压、版本信息、最近事件回看。' },
  { q: 'plugin init / plugin add / plugin update 这三个命令分别做什么？', a: 'plugin init：初始化一个新插件脚手架（生成 manifest.json、index.js、example 入口）；plugin add：把已有插件接入当前 App（写入 uendos.plugins.lock）；plugin update：从插件仓库拉取新版本、更新 lock、校验签名（manifest + signer 必须匹配）。' },
  { q: '为什么 IOT_DEVICE_REFRESH_MS 建议设成 300000（5 分钟）？', a: 'DyardOS 名册变化频率低——设备不会每秒钟增删，但新增后需要及时下发到店根。5 分钟间隔在实时性和 DyardOS 负载之间取平衡。配置为 0 表示只启动时取一次，适合设备台账基本不变的场景。运行期重取不重启 gateway。' },
  { q: 'fixture 假设备源的 profile 匹配和真实设备是一样的吗？', a: '完全一样。fixture worker 生成的事件走同一条 ingest 链路，用同一个 profiles.js 做 profile 匹配，失败时也计 unmappedDevices。好处是开发时用 fixture 就能完整测 profile 契约，不用接真实硬件。' },
  { q: '为什么 DyardOS 事件通道可选（eventsPath: null）不算启动错误？', a: '有些硬件场景下事件由设备直连店根（如 MQTT 直接订阅），DyardOS 只负责设备名册下发。eventsPath: null 表示 gateway 只从 DyardOS 取名册，事件由其他路径提供。这种场景下 gateway 正常启动，事件通道只是空。' },
  { q: 'BTOS 的"只读数据面"约束是什么？', a: '所有 IoT 采集路径（MQTT / vendor-http / DyardOS / fixture）都是只读。数据方向：设备 → gateway → 店根 → 云根。任何反向控制（店根发指令给设备）都必须单独设计命令面，不复用 ingest 链路。这是架构级约束，shell-contract §39 和 edge-store README 都有明确说明。' },
  { q: 'shell-contract §39 的第 2-12 条是什么？', a: '§39 的第 2-12 条是 DyardOS 接入规范——包括 worker 契约、只读接口约束（只发 GET）、字段映射（thing_code→meta、iot_protocol→transport）、OAS v0.7 身份头、名册增量（since + ETag）、归档闭环、配置兜底优先级、错误处理。定位段改写为"BTOS 只读孪生层"后这些条款**全部保留**，因为它们描述的是网关接 DyardOS 的技术事实，与定位无关。' },
  { q: 'BTOS 的测试矩阵规模？', a: 'iot-gateway 26 项（含新增 OAS 身份头校验、v0.5 规范字段、404/403 错误体归类）、edge-store 31 项、SDK 43 项、shell-core 含 conformance 55 项断言。全仓约 150+ 测试。每轮改动后需保证零回退。' },

  // ===== 7. 额外边界条件 =====
  { q: 'DyardOS 名册为空时 gateway 会怎么启动？', a: '空名册按 0 台设备正常启动。这是契约明确规定的行为——网关不能因为 DyardOS 返回空数组就启动失败，因为"这个门店暂时没有 IoT 设备"是合法状态。只有 DyardOS 不可达且本地兜底配置也为空时才启动失败。' },
  { q: 'DyardOS 字段不完整（缺 profile）但有 vid/pid 时会怎么样？', a: '先按 profile 字段匹配；profile 缺失时回退到 vid/pid 匹配。两者都缺的设备计 unmappedDevices，不上看板，不进店根。这样做避免了"因为 DyardOS 某条设备数据不完整就整个 gateway 崩掉"的连锁失败。' },
  { q: 'DyardOS 临时不可达时 gateway 会怎么样？', a: '如果本地配置里 IOT_DYARD_CONFIG 有 devices 兜底条目，gateway 按兜底建台账继续运行，同时 worker 持续重试 DyardOS（退避策略）。如果没有兜底，首次启动时 DyardOS 不可达会导致启动失败——因为没有任何数据源。运行期 DyardOS 临时不可达时只记 lastError，不重启。' },
  { q: '多品牌壳（XU/XPN/XPZL/XECO）之间会不会串扰？', a: '不会。Shell.core 按品牌作用域隔离：每个品牌有独立的离线队列、独立的事件回看、独立的 secureStore key 前缀。Shell.events.recent 也是按品牌隔离的——XiaoShell.events.recent 和 ZhiweiShell.events.recent 是两份独立数组。' },
  { q: '为什么 IoT gateway 要做成零依赖？', a: 'gateway 运行在门店本地盒子上，盒子可能资源紧张（低内存、无外网安装包）、可能隔离（内网环境）。零依赖（只用 Node 18+ 内置模块）保证 gateway 能在任意 Node 18 环境直接启动，npm install 都不需要。MQTT 3.1.1 也是自实现的，不依赖 mqtt.js 库。' },
  { q: '为什么 SDK 的 doctor 命令要做 release-check 和 integrity？', a: 'release-check：检查当前版本是否是最新 stable，是否需要更新；integrity：校验插件 manifest 与签名是否匹配、壳产物 hash 是否与清单一致。两者一起防止"线上壳是最新但插件版本落后"和"插件被篡改"两种供应链风险。' },
  { q: 'entry.routes 是什么？', a: 'entry.routes 是一个路由表，把 entry.id 映射到 URL 路径。比如 bcp-home → /pages/home.html。entry.open(entry.id) 先查 routes 找到路径再 open。有了 routes 后，业务端不用硬编码 URL，壳可以自由调整入口物理位置。' },
  { q: 'shell/picker.html 是什么？', a: '生成式入口选择页——当 SDK 发现一个 App 有多个 entry 但没有指定默认入口时，自动生成 picker.html 让用户选择要进入哪个入口。picker 的样式由 theme 注入（CSS 变量），业务端可以通过 theme 定制。entry 命令执行时会在 shell/ 目录下生成。' },
  { q: 'BTOS 四宝矩阵的 XF 品牌标识对应什么？', a: '四宝各自有品牌标识：Beaulife→XUF、Cajob→XPN（也叫职聘云）、XSO→XPZL（也叫工场云）、Xeco→XECO（也叫知味云）。品牌标识出现在 Shell 品牌别名、入口 URL、app.json package name 等处。Ziway 保留为"食业"产业互联网生态品牌，不等于 Xeco。' },
  { q: 'BTOS 的 v1.6 五层架构链路服从哪份文档？', a: 'v1.6《五层架构链路》服从 49 号《统一域模型 v1.0》。BTOS 域模型由 49 号文档定义五域（ThingOS/PlazOS/BoothOS/BXPOS/FinOS）的统一口径与跨域关联，v1.6 定义每层职责边界与调用方向（人机边缘 → 场域编排 → 业务域 → 数据面 → 基础设施）。shell-contract §39 的 DyardOS 定位校正即对齐这两份文档。' },

  // ===== 8. 术语易混澄清 =====
  { q: 'UendOS、uendos、UendOS SDK 是什么关系？', a: 'UendOS（大写）是壳运行时 + SDK 的产品总称；uendos（小写）是 CLI 命令名；UendOS SDK 是 @uendos/contract + @uendos/shell + @uendos/conformance + @uendos/types + uendos CLI 这个 workspace 包集的统称。实际源码在 sdk/ 目录，零依赖 Node workspace。' },
  { q: 'shell-contract 和 shell-core 是什么关系？', a: 'shell-contract（docs/shell-contract.md）是壳契约文档，定义 API 签名、能力边界、版本档位、安全约束等规范；shell-core（shell-core/core.js）是契约的 JS 实现，单文件、无构建依赖，四品牌桥由它生成。契约是规范、core 是实现。' },
  { q: 'edge-store 和 cloud-root 都是"store"，有什么区别？', a: 'edge-store 是门店本地实例（Node 24 + SQLite），负责本地原子扣减、租约、冲突分级、定时回传、IoT 看板；cloud-root 是云端参考实现，负责上行幂等接收、冲突判定、下行商品读模型、商店授权与下载统计。edge-store 是 P2 阶段、cloud-root 是 v0.1.2。' },
  { q: 'DyardOS 和 Wave3 厂商云是什么关系？', a: '两者都是 IoT gateway 的数据源，但性质不同：DyardOS 是 BTOS 的只读孪生层（订阅五域数据聚合），Wave3 厂商云是第三方厂商的设备管理平台。在 gateway 里它们是并列的 vendor-http worker 实例——都是 HTTP 只读轮询、字段映射、失败隔离。但 DyardOS 有额外的 OAS v0.7 身份头和 ETag 增量机制。' },
  { q: 'worker 这个词在 BTOS 里有两层含义？', a: '是的。第一层：IoT gateway 的采集 worker（fixture/mqtt/vendor-http/dyard），负责从数据源读设备和事件；第二层：BTOS 业务域的后台处理进程（thing-worker/plaz-worker 等），负责异步业务逻辑。两者不相关。IoT 语境下 worker 特指前者。' },
  { q: '为什么 DyardOS 设备上报 transport 字段而不是 iot_protocol？', a: 'iot_protocol 是 DyardOS 内部的字段名，包含 rs485/zigbee/tcp 等物理协议族；transport 是 gateway 归一后的统一字段，只有 serial/ble/mqtt/nfc/http 五种。profile 匹配用 transport——因为 profile 只关心"这个设备通过什么方式连进来"，不关心底层是 rs485 还是 zigbee。归一化减少了上游命名变化对下游的影响。' },
  { q: 'store/ 和 ict/ 目录在仓库里还存在吗？', a: 'store/ 和 ict/ 目录名已弃用。原 store/ 就是现在的 edge-store/，原 ict/ 的职责已拆分到 docs/shell-contract.md 与 shell-core/。仓库当前的正式结构在 README 顶部目录表中列出。' },
  { q: 'BTOS 里的"P2"阶段指什么？', a: 'P2 是 edge-store 的完成标志——IoT 只读数据面与看板（设备台账、最新值、时序、长轮询、网关存活运维面）+ UDP 发现。IoT gateway 对应阶段是 G1（骨架）+ G3（壳适配器）+ G4（运维面），四阶段独立命名。' },

  // ===== 9. 场景部署 =====
  { q: '我想做一个"设备直连 MQTT、网关只取名册"的门店部署，BTOS 支持吗？', a: '完全支持。配置方案：① IOT_MQTT_CONFIG 填 broker 信息（设备直接订阅）；② IOT_DYARD_CONFIG 只取名册——在 DyardOS 配置里设 eventsPath: null，让 gateway 知道"事件不由我发"；③ gateway 启动后 DyardOS worker 只 GET 名册，MQTT worker 从 broker 收事件；④ 数据都走 POST /iot/ingest 落 edge-store。DyardOS 侧返回的 eventsPath: null 不算错误，gateway 正常启动。' },
  { q: '我在新租户里重建了设备，thing_code 没变但 UUID 变了，店根的历史会断吗？', a: '不会。thing_code 是对外业务键、落店根设备 id，UUID 只进 meta.uuid。重建租户后 thing_code 不变 → 店根按 id 匹配，历史台账保持连续。meta.uuid 变了也没事——店根只认 id，不认 uuid。这是故意设计的：thing_code 是稳定的业务主键，UUID 是内部身份标识，不对外暴露。' },
  { q: '我们的设备有型号相同但 profile 不同的情况（比如同一硬件一个开扫码一个开温湿度），profile 匹配会冲突吗？', a: '不会。profile 匹配优先级：先按 profile 字段精确匹配；profile 缺失时按 vid+pid 匹配；vid+pid 也缺失时计入 unmappedDevices。同一硬件 vid/pid 相同但 profile 字段不同的情况下，profile 精确匹配会优先命中各自 profile，不会冲突。只有 profile 字段也缺失、vid/pid 相同时才会冲突——这种情况需要在 DyardOS 侧补 profile 字段。' },
  { q: '我们需要在门店盒子离线时也能看到 IoT 看板数据，BTOS 支持吗？', a: '支持。edge-store 本地落 SQLite，IoT 看板读本地 store，不依赖云根。门店盒子离线时：① 已采集的设备数据和历史时序全部在本地看板可见；② gateway 持续采集（只要硬件还通），数据先落本地 edge-store；③ 云根恢复后 edge-store 自动回传积压数据（定时退避 + 幂等），云根不丢。只有本地盒子完全断电才看不到。' },
  { q: '我想让壳上显示网关心跳状态，BTOS 怎么接？', a: '两种方式。方式一（壳原生）：SDK pro 档起 IoT gateway adapter（@uendos/plugin-iot-gateway），注入 iot.gateway 只读代理——iot.gateway.events 长轮询 gateway 上报的事件，心跳是 events 中的一种 event type。方式二（运维台）：edge-store 自带网关存活运维面（在其 HTTP server 的 /iot/dashboard），直接浏览器打开就能看 gateway 心跳、设备台账、最后错误。两种都不需要壳/SDK 改任何代码。' },
  { q: 'DyardOS 新增设备后 gateway 和店根要多久能看到？', a: 'gateway 在下一次 IOT_DEVICE_REFRESH_MS 重取时看到（默认 5 分钟，建议 300000ms）——GET 名册 ?since= + ETag，新设备会在下一次 200 响应里出现。gateway 不重启就能发现。店根在 gateway 下一次 heartbeat 上报台账变化时同步到看板（heartbeat 默认 30 秒一次）。整个链路延迟：DyardOS 新增 → 5 分钟内 gateway 重取 → 30 秒内 heartbeat 上报 → 店根看板更新。如果想更快，可以把 IOT_DEVICE_REFRESH_MS 调小（最低不低于 60000，避免打爆 DyardOS）。' },

  // ===== 10. 错误处理与运维 =====
  { q: 'DyardOS 404 响应（devices 分组不存在）是我们这边配置错了吗？', a: 'DyardOS 返回 404 route_missing 表示 /api/dyardos/contract/readonly/devices 路由不存在。这是 DyardOS 侧还没上线 devices 分组（"未 push develop"），不是 gateway 配置错。gateway 侧 DyardOS worker 会将 404 归类为 route_missing 错误体，持续重试（退避策略），直到 DyardOS 上线或本地兜底生效。不需要 gateway 代码改动。' },
  { q: 'DyardOS 返回 403 forbidden 是什么情况？', a: '403 forbidden 表示 DyardOS 拒绝了请求。常见原因：① token 缺失（IOT_DYARD_CONFIG 里没填 token）；② token 权限不够（只给了读设备名册但没给读事件）；③ subject 被当成 human 轨（x-oas-subject 省略了，OAS 把 m2m 身份当成 human）。gateway 的 DyardOS worker 会强制 subject=m2m，所以第三种不会发生。第一种和第二种需要 DyardOS 管理员给正确的只读 token。' },
  { q: 'gateway 日志里看到 unmappedDevices 在涨，是什么问题？', a: 'unmappedDevices 表示 DyardOS/MQTT/厂商云上报的设备在本地找不到匹配的 profile——profile 字段缺失且 vid/pid 也缺失，或者 profile 存在但 profiles.js 里没注册。解决步骤：① 查 gateway 日志 unmappedDevices 计数；② 找到对应设备的 DyardOS 原始上报；③ 补 profile 字段或 vid/pid 映射；④ 新 profile 丢到 profiles/ 目录（gateway 热加载，不用重启）；⑤ 下次重取名册后 unmappedDevices 应该清掉。' },
  { q: 'gateway 启动失败、报"无数据源"，怎么排查？', a: 'gateway 启动时按优先级检查：IOT_DYARD_CONFIG > IOT_MQTT_CONFIG > fixture。三种都没配（或 IOT_DYARD_CONFIG 和 IOT_MQTT_CONFIG 配了但 DyardOS/MQTT broker 都不可达且无兜底）→ 启动失败。排查：① 检查环境变量是否都没设；② 如果设了 IOT_DYARD_CONFIG，看 DyardOS 能不能 curl 通（/api/dyardos/contract/readonly/devices）；③ 如果 DyardOS 不可达，IOT_DYARD_CONFIG.devices 里有没有兜底条目？没有就补几条 dummy 设备；④ 兜底到位后 gateway 按兜底台账启动，同时持续重试 DyardOS。' },
  { q: 'MQTT 断开后 gateway 自动重连吗？', a: '自动重连，且重连成功后自动重订阅之前的 topic。reconnectDelay 指数退避（默认 250ms → 2s → 最大 30s），重连后 reconnection 事件触发时自动执行 reSubscribe()。连接丢失期间产生的消息不会丢（MQTT QoS 1 保证至少一次投递），但 retain 消息会在重连后重新投递——retain 标 degraded 正是为了避免重连后旧消息被当成新鲜数据。' },

  // ===== 11. Shell API Deep Dive =====
  { q: 'Shell.identity.current 返回什么？', a: '返回当前登录用户的身份对象，包含 userId、tenant、displayName、roles、expiresAt，不含 accessToken 或 refreshToken 明文。令牌只在 secureStore 内部。调用失败（未登录或 token 过期）时返回 null。' },
  { q: 'Shell.identity.refresh 的作用？', a: '主动触发 token 刷新。壳内部用 secureStore 里的 refreshToken 去 OAS 换一对新的 access/refresh token，成功后覆盖 secureStore，触发 shell:identity-changed 事件。调用失败（refresh token 过期、被吊销）时触发 shell:identity-expired。' },
  { q: 'Shell.secureStore 和 Shell.secure.* 有什么区别？', a: 'Shell.secureStore 是完整的 KV 接口（get/set/remove/keys），适合存业务自定义敏感数据；Shell.secure.* 是原子操作（secure.set / secure.get / secure.remove），语义上更轻量。底层都是原生安全存储，都拒绝 localStorage。' },
  { q: 'Shell.diagnostics() 的返回结构？', a: '返回对象包含：gateway（网关状态：online/offline、worker 各 source 在线数）、iot（最新读数概览、未处理事件计数）、queue（离线队列积压条数）、version（壳版本、edition、插件列表）、events（最近 N 条事件回看，不含 payload 全量）。**不含任何 token 明文**。' },
  { q: 'Shell.plugins.register 和 Shell.plugins.list？', a: 'register：构建期注入（SDK plugin add 时写入 uendos.plugins.lock），运行时只读——壳启动时从 lock 文件加载已签名插件并暴露到 Shell 对象；list：返回已注册插件数组，每项含 id、version、signer、manifest 摘要。运行时动态添加插件不支持——防止供应链注入。' },
  { q: 'Shell.entry.open(entryId) 找不到 entry 时会怎样？', a: '先查 entry.routes 表。找不到 entryId 对应路由时：如果只有一个 entry，直接打开；如果有多个且没有默认 entryId，自动打开 shell/picker.html 让用户选；如果 picker 也不存在，触发 shell:entry-open-failed 事件，业务端可监听此事件做降级（比如显示"该入口暂时不可用"）。' },
  { q: 'Shell.iot.gateway 和 Shell.iot.devices 的区别？', a: 'Shell.iot.devices 是运行时实时 API（同步读 edge-store 本地设备台账快照）；Shell.iot.gateway 是通过 adapter 注入的构建期插件能力，提供 iot.gateway.devices（长轮询 gateway 台账）、iot.gateway.readings（长轮询读数时序）、iot.gateway.events（长轮询事件流）。前者轻量、只读本地 store；后者直接连 gateway、近实时。两者数据同源，adapter 只在需要近实时的场景用。' },
  { q: 'Shell.events.recent 的回放窗口？', a: '默认保留最近 100 条已触发事件（含事件名、触发时间、payload 截断到 512 字符）。shell.events.config.retainCount 可构建期配置（最大 1000，防止内存泄漏）。超过窗口的事件自动从 recent 里移除——壳不承诺无限回看，长时间回溯需要业务端自己落库。' },

  // ===== 12. SDK 与开发流程 =====
  { q: 'uendos init 会生成哪些文件？', a: 'App 端（--platform app）：Capacitor 配置、uendos.config.json、index.html、shell/core.js、默认入口。PC 端（--platform pc）：Electron main.js + preload.js、uendos.config.json、shell/core.js。小程序端：原生小程序骨架 + uendos.config.json。所有模板默认 edition=standard，可 --edition lite/pro 覆盖。' },
  { q: 'uendos conformance 检查哪些东西？', a: '55 项断言，分三类：壳契约一致性（Shell 对象暴露的 API 签名是否与 shell-contract §3-§7 一致）、安全约束（secureStore 是否拒绝 localStorage、identity 是否不暴露令牌明文）、构建期产物完整性（插件签名是否匹配、manifest 是否有 signer）。conformance --fix 可自动修复壳对象暴露的缺失方法，但不修复安全约束类问题。' },
  { q: 'uendos doctor --release-check 和 --integrity 分别做什么？', a: 'release-check：比对当前壳版本与 release/channels.json 的 stablePtr，落后时提示"有新版本可升级"；integrity：校验壳产物 hash 与清单是否一致、插件 manifest 与签名是否匹配、trusted.json 里的 signer 是否仍被信任。两者组合成 --release-check --integrity 用于上线前检查。' },
  { q: 'uendos plugins.lock 文件是怎么来的？', a: '两种来源：① SDK plugin add 时自动写入（记录插件 id、version、manifest 摘要、signer 公钥）；② uendos build 时从已注册插件自动收集。lock 文件是版本锁定，和 package-lock.json 类似——保证同一个版本的 App 在不同机器上构建时用完全相同的插件集。lock 手动编辑无效，构建时会校验一致性。' },
  { q: 'uendos publish --rollout 灰度发布原理？', a: 'publish --rollout 50 时，壳会把当前 beta 版本的 hash 写进 release/channels.json 的 rollout 字段（记录比例和时间戳）。壳启动时读 channels.json：本机的 identity.userId 做 hash 取模，命中 rollout 范围的设备升级到 beta，其余继续用 stable。灰度期间 stablePtr 不变，betaPtr 指向新版本。' },
  { q: 'ziway-ecosystem.mjs scaffold 做什么？', a: '根据 apps/ziway/ecosystem.json 投影 BCP/BJP（业务端）的壳工程到 apps/ziway/ 子目录。ecosystem.lock.json 记录配置哈希，sdk/scripts/ziway-ecosystem.mjs check 可校验投影与清单的漂移——防止手动改了子工程但忘了改 ecosystem.json。XU（身份/分发中枢）不投影，保持 Web 形态。' },
  { q: 'App 壳的蓝渐变主题（#1F6FEB→#0B3F9E）是硬编码的吗？', a: '不是。主题通过 CSS 变量在 shell-core 里注入（--shell-brand-primary、--shell-brand-gradient-start/end）。uendos.config.json 的 theme.brand 可覆盖默认值。Capacitor 壳和 Electron 壳用同一份 CSS 变量模板，修改一处全端生效。' },

  // ===== 13. 配置与环境变量 =====
  { q: 'IoT gateway 有哪些关键环境变量？', a: 'IOT_DYARD_CONFIG（DyardOS 只读接口配置）、IOT_MQTT_CONFIG（MQTT broker 配置）、IOT_VENDOR_CONFIG（厂商云 HTTP 轮询配置）、IOT_FIXTURE_INTERVAL_MS（fixture 发数间隔）、IOT_HEARTBEAT_MS（心跳间隔）、IOT_EDGE_URL（店根 ingest 地址）、IOT_EDGE_TOKEN（店根鉴权 token）、IOT_GATEWAY_ID（网关心跳身份）、IOT_DEVICE_REFRESH_MS（名册重取间隔）。优先级：DYARD > MQTT > VENDOR > fixture。' },
  { q: 'IOT_DYARD_CONFIG 的 devices 数组是做什么的？', a: '兜底与覆盖。兜底：DyardOS 不可达时，gateway 按 IOT_DYARD_CONFIG.devices 里的条目建初始台账（让 gateway 能启动）；覆盖：DyardOS 名册里某些设备的 profile 或 vid/pid 不对时，用同名（id 匹配）的 config 条目覆盖。DyardOS 恢复后兜底条目与 DyardOS 实时数据合并。' },
  { q: 'uendos.runtime.json 和 uendos.config.json 的区别？', a: 'uendos.config.json 是**构建期**配置：edition、caps.allow、entry 列表、theme、plugin 声明、iot 代理——这些会影响构建产物的代码裁剪和资源打包；uendos.runtime.json 是**运行时**配置：默认入口、队列保留条数、事件回看窗口——这些在运行时由壳读取，构建期不裁剪。两者严格分离，构建期配置不能在运行时改。' },

  // ===== 14. 更多对比与架构细节 =====
  { q: 'DyardOS 的 v0.5 规范字段有哪些？', a: '规范名：transport（物理传输，替代 iot_protocol）、model（硬件型号，替代 iot_model）、kind（设备类型，替代 iot_type）、online（在线状态，boolean）。iot_protocol/iot_model/iot_type 旧载荷仍兜底兼容——gateway 收到时自动映射到规范字段，下游 profile 匹配只用规范名。规范字段从 v0.5 契约引入，v0.7 身份头是增量更新。' },
  { q: '为什么 DyardOS 设备上报里 parent_gateway_code 要进 meta.parentGateway？', a: 'parent_gateway_code 表示该设备的父网关（比如一个工业网关下挂多台传感器）。meta 命名空间专门放这类非核心字段——core 字段只保留 id、profile、transport、model、online、thing_code、updated_at。meta.parentGateway 让店根能在看板上按父网关分组展示子设备，不影响核心台账结构。' },
  { q: 'BTOS 为什么选 Node 24 而不是 Node 20？', a: 'Node 24 内置了 fetch（我们在 iot-gateway 零依赖实现里正好用 fetch 调 DyardOS 和 ingest），而且 Node 24 的 SQLite 原生集成（edge-store 内置 SQLite 零依赖）比 Node 20 更成熟。IoT gateway 要求 Node 18+（保守兼容最广），但 edge-store 和 cloud-root 要求 Node 24——因为用了更新的 SQLite API。' },
  { q: 'BTOS 五域中，ThingOS 和 DyardOS 的关系？', a: 'ThingOS 是设备域的业务服务（负责设备注册、配置、固件升级等写操作）；DyardOS 作为 BTOS 只读孪生层，订阅 ThingOS 的设备事件（新增/归档/配置变更）来构建只读视图。DyardOS 不直接操作 ThingOS 的业务表——它只订阅事件和查询只读接口，保持只读红线。设备从 ThingOS 写入 → 事件 → DyardOS 聚合 → gateway 名册看到新设备，整条链路只读（对 DyardOS 而言）。' },
  { q: 'BTOS 五层架构中，PlazOS 场域编排层在什么位置？', a: 'PlazOS 编排层是五层的第二层（人机边缘 ← 场域编排 ← 业务域服务）。它负责跨业务域的场景编排——比如"开店"要同时在 BoothOS 创建铺位、ThingOS 注册设备、BXPOS 开通 POS、FinOS 建立结算账户。编排层只发起调用、不持有业务数据，失败时负责补偿。DyardOS 只读孪生层订阅它的编排结果做聚合视图。' },

  // ===== 15. OAS 鉴权细节 =====
  { q: 'OAS 鉴权协议的 scope 机制？', a: 'scope 在授权时声明，决定 access token 的权限范围。BTOS 约定 scope 格式是 domain:action，比如 iot:read、iot:write、device:read。DyardOS worker 用 dyardos:read 作为 scope（OAS v0.7 身份头的 x-oas-auth-scope）。scope 过大可能被 OAS 拒绝授权（最小权限原则）。' },
  { q: '跨 App ticket 怎么用？', a: '场景：用户先登录 BCP（生活宝），打开 BJP（工作宝）时不想再输密码。流程：① BJP 调用 Shell.identity.current 发现用户已在另一个 App 登录；② BJP 向 OAS 请求一次性 ticket（ticket 有效期 5 分钟、单次消费）；③ 用 ticket 换 access token。ticket 是 OAS 签发的一次性、跨 App 的授权凭证，不存壳、不跨设备。' },
  { q: 'OAS 鉴权的 tenant 和 role claims 做什么？', a: 'tenant 声明 token 属于哪个租户（门店/企业），壳把 tenant 存到 identity.current，业务端可以据此做多租户隔离；role 声明用户在该租户下的角色（owner/manager/staff），业务端可以据此控制界面元素（owner 看到配置页、staff 只看到操作页）。两者都是 token payload 里的 JWT claims，OAS 签发、壳只透传不修改。' },
  { q: '为什么 identity.current 只返回 userID 不返回 accessToken？', a: '两种考虑：① 安全——业务端直接持有 access token 容易通过日志、埋点泄漏；② 壳作为统一鉴权代理的角色——壳持有 token、业务端通过 Shell API 做操作（Shell.iot.* / Shell.secure.*），壳内部用 token 调后端。如果业务端确实需要直接调后端（绕过壳），有两种方式：Shell.identity.requestToken（需要 caps.allow 显式声明）或后端走 OAS 直接换 token。默认都走壳代理。' },

  // ===== 16. 版本与历史 =====
  { q: 'shell-contract v0.7.0 的主要变化？', a: 'v0.7.0（当前版本）新增：IoT 网关代理适配器与运维面、MQTT 只读接入、厂商云轮询、四宝产品矩阵、BTOS 只读孪生层（DyardOS）接入。v0.6 是 IoT 接入与入口化，v0.5 是插件与产物完整性、更新通道与软回滚。v0.7 的 DyardOS 定位校正（从"物物边缘"改为"只读孪生层"）在 §39 标题和定位段，技术接入规范（§39 第 2-12 条）不变。' },
  { q: 'BTOS 的版本档位迭代历史？', a: '2026-11-06 四宝矩阵定档（apps/btos/product-matrix.json）：BCP/BJP 等业务端聚合进四宝。2026-11-11 DyardOS 只读接入（iot-gateway + edge-store README），当时定位为"物物边缘"。2026-12-11 定位校正（服从 49 号《统一域模型 v1.0》），改为"BTOS 横切只读孪生层"——定位变了，技术接入规范不变，iot-gateway 测试扩至 26/26。' },
  { q: '为什么 BTOS 文档里要用"未提交"标注变更？', a: '仓库是真实开发记录，所有变更日志条目都按实际提交状态标注。已提交的写 commit hash（git log 可追），未提交的写"未提交"——方便协作者判断哪些是历史事实、哪些是当前在做的事。这是开发流程透明度的体现，不是功能状态标注。' },
];

// ================================================================
// Layer 2: SAFE VARIANT TEMPLATES
// 每个模板生成一个问题变体，**答案完全复用 anchor.a**
// 安全判定：模板只换表述不换核心意图 → 答案可 100% 复用
// ================================================================

const VARIANT_TEMPLATES = [
  // 模板 A：限定 BTOS 上下文（如果问题已含 BTOS 则跳过）
  (q) => (q.includes('BTOS') ? null : `在 BTOS 架构里，${q.replace(/^你能帮我|^请问|^想搞清楚/, '').replace(/[？?]$/, '')}，具体是什么？`),

  // 模板 B：换个方式问
  (q) => `换个角度问——${q.replace(/[？?]$/, '')}？`,

  // 模板 C：口语化版
  (q) => q.startsWith('为什么') ? q.replace('为什么', '为啥').replace(/[？?]$/, '（本质原因）？') : null,

  // 模板 D：加前缀限定
  (q) => q.length < 20 ? null : `想搞清楚一个 BTOS 相关的点：${q}`,

  // 模板 E：追问细节（"是什么" → "具体包含哪些方面"）
  (q) => q.endsWith('是什么？') ? q.replace('是什么？', '具体包含哪些方面？') : null,

  // 模板 F：对比式（如果问题是 "X 的 Y 是什么" 格式）
  (q) => {
    const m = q.match(/^(.+?)的(.+?)是什么[？?]$/);
    if (m) return `${m[1]}和${m[2]}各自的定位是什么？有什么区别？`;
    return null;
  },

  // 模板 G：如果问题含"和" → 强调对比
  (q) => q.includes('和') && q.includes('什么区别') ? `能不能用表格形式列出${q.replace(/什么区别[？?]$/, '的区别')}？` : null,

  // 模板 H：如果问题含"怎么" → 强调工程实践
  (q) => q.startsWith('怎么') || q.startsWith('如何') ? `实际工程里${q}能举个例子吗？` : null,

  // 模板 I：如果问题是纯名词（"X 是什么"）→ 加"BTOS 里的"限定
  (q) => /^[\u4e00-\u9fffA-Za-z0-9_\-\s]+是什么[？?]$/.test(q) && !q.includes('BTOS') ? `BTOS 架构里说的${q.split('是什么')[0]}是什么？` : null,

  // 模板 J：否定式（"X 不会怎么样吗" → "X 应该怎么样？不对会怎样"）
  (q) => null, // 否定式容易引入新约束，答案不能复用，跳过
];

// 生成所有 safe variants
function buildVariants(qaList, maxVariantsPerAnchor = 10) {
  const variants = [];
  for (const qa of qaList) {
    let count = 0;
    for (const tpl of VARIANT_TEMPLATES) {
      if (count >= maxVariantsPerAnchor) break;
      const vq = tpl(qa.q);
      if (vq && vq !== qa.q) {
        variants.push({ q: vq, a: qa.a, isVariant: true });
        count++;
      }
    }
  }
  return variants;
}

// ================================================================
// Layer 3: MULTI-TURN GROUPS
// 每段 messages 是多轮对话，system 只出现在第一条前
// ================================================================

const MULTI_TURN_GROUPS = [
  // 组 1：DyardOS 定位 → 旧口径 → 与壳的关系
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'DyardOS 现在在 BTOS 里算什么？' },
    { role: 'assistant', content: 'DyardOS 是 BTOS 的横切只读孪生层（视图），不占五层架构中的任何一层，订阅 ThingOS / PlazOS / BoothOS / BXPOS / FinOS 五域数据做聚合视图。' },
    { role: 'user', content: '哦？之前我记得有人说它是"物物边缘"？' },
    { role: 'assistant', content: '"物物边缘"是旧口径（2026-11-11 及之前），当时因 BTOS 域模型尚未定音而临时归类。2026-12-11 按 49 号《统一域模型 v1.0》校正为"BTOS 横切只读孪生层"。定位变了，但接入事实不变——网关接的仍是 DyardOS 只读接口。' },
    { role: 'user', content: '那它和壳（人机边缘）的关系到底是啥？' },
    { role: 'assistant', content: '壳是人机边缘，负责 UI、能力桥、入口分发与人类身份；DyardOS 是 BTOS 只读读侧，负责五域聚合视图。两者职责正交：壳面向人，DyardOS 面向数据。不合并、不互相托管——壳不接管域编排，DyardOS 不接管 UI。' },
  ],

  // 组 2：IoT 接入选型 → MQTT vs DyardOS → fixture 开发
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: '我想让 IoT 网关接入设备，选 MQTT 还是 DyardOS？' },
    { role: 'assistant', content: 'MQTT 和 DyardOS 各有优势。MQTT 实时性高、支持离线消息（retain），但需要在每个门店维护 broker，运维成本高；DyardOS 集中式名册管理、设备身份统一发，不用管 broker，但有秒级延迟、只读。两者可共存——同一份 profile，不同 worker。优先级：IOT_DYARD_CONFIG > IOT_MQTT_CONFIG > fixture。' },
    { role: 'user', content: '开发阶段不想接真实硬件怎么办？' },
    { role: 'assistant', content: 'fixture worker 默认启用——零依赖假设备源，启动即用，不需要 MQTT broker 或 DyardOS 接口。fixture 生成的事件走同一条 ingest 链路，profile 匹配规则和真实设备完全一样。真实部署时关掉 fixture，打开 mqtt / vendor-http / dyard 其中一种。' },
    { role: 'user', content: '网关的 spool 文件机制我听说过，是干嘛的？' },
    { role: 'assistant', content: 'spool 是店根离线时的兜底：网关采集后先尝试 POST /iot/ingest，店根不可达时落到本地 spool 队列（带时间戳递增文件名），下一次 ingest 成功后自动清理最早的 spool 文件。避免因店根短暂离线丢数据。' },
  ],

  // 组 3：安全约束 → iot.write → secureStore → identity
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: '为什么 iot-gateway 的 iot.write 是 E_UNSUPPORTED？' },
    { role: 'assistant', content: 'iot-gateway 是只读网关——四种 worker（fixture/mqtt/vendor-http/dyard）全部是只读采集源，没有下发控制指令的通道。iot.write 返回 E_UNSUPPORTED 是有意的设计约束，防止调用方误以为 gateway 能控制设备。若要控制设备，需单独设计命令面（租约、责任人、审计、回执、幂等），不复用 ingest 链路。' },
    { role: 'user', content: '壳那边为什么 identity 的令牌只存 secureStore 不存 localStorage？' },
    { role: 'assistant', content: 'localStorage 可被任何同源脚本读取，存在 XSS 泄漏风险。secureStore 由壳层原生实现（iOS Keychain / Android Keystore / Electron safeStorage），JS 层只暴露 get/set/remove 接口，令牌不出 JS 上下文。这是壳安全面的硬约束。' },
    { role: 'user', content: '那 Shell.diagnostics() 里会不会带令牌？' },
    { role: 'assistant', content: '不会。diagnostics 用于诊断上报（心跳、自检），会被发到运维端。identity.current 只返回用户身份标识（userId、tenant、displayName），敏感令牌只在 secureStore 内部，从不进事件、诊断快照或外部回调。' },
  ],

  // 组 4：版本档位 → 构建期 vs 运行时 → 插件签名
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'lite/standard/pro 三档是在构建期决定还是运行时？' },
    { role: 'assistant', content: '构建期。uendos init --edition standard 在 uendos.config.json 里写 edition 字段，之后 uendos build 时按 edition 裁剪代码（比如 lite 档不打包 shell:iot-ack 相关逻辑）。运行时 caps.allow 由壳读取 config 注入，不再有 edition 概念。' },
    { role: 'user', content: 'caps.allow 和 edition 是什么关系？' },
    { role: 'assistant', content: 'caps.allow 是构建期注入的白名单，只有列出的能力才会在 Shell 对象上暴露。edition 决定默认 caps.allow——lite 的 caps.allow 不含 iot.devices 和 secureStore，pro 的 caps.allow 包含全部。caps.allow 比运行时检查更彻底：比如 lite 档 caps.allow 不含 iot.devices，Shell.iot 就不存在，业务端调用直接报 undefined，不是 E_UNSUPPORTED。' },
    { role: 'user', content: '插件签名机制具体怎么做的？' },
    { role: 'assistant', content: 'SDK 用 Ed25519 插件签名：uendos plugin sig 生成签名，trusted.json 记录已信任的 signer，默认拒绝未签名插件。已安装插件需 manifest + signer 匹配。uendos.plugins.lock 固定依赖版本与签名，防止供应链攻击。lock 文件手动编辑无效，构建时校验一致性。' },
  ],

  // 组 5：设备直连 MQTT 场景 → eventsPath: null → DyardOS 兜底
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: '我想做一个"设备直连 MQTT、网关只取名册"的门店部署，BTOS 支持吗？' },
    { role: 'assistant', content: '完全支持。配置方案：① IOT_MQTT_CONFIG 填 broker 信息（设备直接订阅）；② IOT_DYARD_CONFIG 只取名册——在 DyardOS 配置里设 eventsPath: null，让 gateway 知道事件不由我发；③ 数据都走 POST /iot/ingest 落 edge-store。DyardOS 侧返回 eventsPath: null 不算错误，gateway 正常启动。' },
    { role: 'user', content: '如果 DyardOS 临时挂了，网关能启动吗？' },
    { role: 'assistant', content: '看 IOT_DYARD_CONFIG 里有没有 devices 兜底条目。有兜底：gateway 按兜底建台账继续运行，同时 worker 持续重试 DyardOS（退避策略）。没有兜底：首次启动时 DyardOS 不可达会导致启动失败——因为没有任何数据源。运行期 DyardOS 临时不可达时只记 lastError，不重启。' },
    { role: 'user', content: '空名册（DyardOS 返回 0 台）也能启动吗？' },
    { role: 'assistant', content: '能。空名册按 0 台设备正常启动。这是契约明确规定的行为——网关不能因为 DyardOS 返回空数组就启动失败，因为"这个门店暂时没有 IoT 设备"是合法状态。只有 DyardOS 不可达且本地兜底配置也为空时才启动失败。' },
  ],

  // 组 6：DyardOS 错误运维 → 404 → 403 → unmappedDevices
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'DyardOS 返回 404 route_missing 是什么情况？' },
    { role: 'assistant', content: '404 route_missing 表示 /api/dyardos/contract/readonly/devices 路由不存在。这是 DyardOS 侧还没上线 devices 分组，不是 gateway 配置错。gateway 侧 DyardOS worker 会将 404 归类为 route_missing 错误体，持续重试（退避策略），直到 DyardOS 上线或本地兜底生效。不需要 gateway 代码改动。' },
    { role: 'user', content: '那 403 forbidden 呢？' },
    { role: 'assistant', content: '403 forbidden 表示 DyardOS 拒绝了请求。常见原因：① token 缺失（IOT_DYARD_CONFIG 里没填 token）；② token 权限不够；③ subject 被当成 human 轨。第三种不会发生——gateway 的 DyardOS worker 强制 subject=m2m。前两种需要 DyardOS 管理员给正确的只读 token。' },
    { role: 'user', content: 'gateway 日志里 unmappedDevices 在涨，怎么排查？' },
    { role: 'assistant', content: 'unmappedDevices 表示设备找不到匹配的 profile——profile 字段缺失且 vid/pid 也缺失，或者 profile 存在但 profiles.js 里没注册。排查步骤：① 查 gateway 日志计数；② 找到对应设备的 DyardOS 原始上报；③ 补 profile 字段或 vid/pid 映射；④ 新 profile 丢到 profiles/ 目录（gateway 热加载，不用重启）；⑤ 下次重取名册后 unmappedDevices 应该清掉。' },
  ],

  // 组 7：thing_code vs UUID → 租户重建 → meta 命名空间
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'thing_code 和 UUID 在 DyardOS 里的分工？' },
    { role: 'assistant', content: 'thing_code 是 DyardOS 对外暴露的业务键，落店根设备 id；UUID 只进 meta.uuid，不直接对外。这样重建租户不会断历史——thing_code 不变 → 店根按 id 匹配，历史台账保持连续。' },
    { role: 'user', content: 'parent_gateway_code 为什么要进 meta？' },
    { role: 'assistant', content: 'meta 命名空间专门放非核心字段。core 字段只保留 id、profile、transport、model、online、thing_code、updated_at。parent_gateway_code 是子设备关联父网关的关系字段，不是设备核心属性，所以进 meta.parentGateway——让店根能在看板上按父网关分组展示，不影响核心台账结构。' },
  ],

  // 组 8：Shell API → identity → refresh → secureStore
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'Shell.identity.current 返回什么？' },
    { role: 'assistant', content: '返回当前登录用户的身份对象，包含 userId、tenant、displayName、roles、expiresAt，不含 accessToken 或 refreshToken 明文。令牌只在 secureStore 内部。调用失败（未登录或 token 过期）时返回 null。' },
    { role: 'user', content: 'token 过期了怎么办？' },
    { role: 'assistant', content: '两种方式：自动和手动。自动：壳监听 OAS 的 401 响应，调用 secureStore 里的 refreshToken 去换新的 access/refresh token，成功后覆盖 secureStore、触发 shell:identity-changed。手动：业务端调 Shell.identity.refresh 主动触发刷新。refresh token 也过期或被吊销时触发 shell:identity-expired，业务端应引导用户重新登录。' },
  ],

  // 组 9：SDK 工作流 → init → conformance → publish rollout
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'SDK 里 uendos 的工作流大概是怎样的？' },
    { role: 'assistant', content: '典型流程：① uendos init --platform app --edition standard 创建模板；② 在生成的 uendos.config.json 里配 entry、theme、iot 代理；③ uendos add-end 加业务入口；④ uendos plugin init/add 接插件；⑤ uendos conformance 跑 55 项契约检查；⑥ uendos build 产生产物；⑦ uendos publish --channel stable 发布，或 --rollout 50 灰度。' },
    { role: 'user', content: 'conformance 检查哪些东西？' },
    { role: 'assistant', content: '55 项断言，分三类：壳契约一致性（Shell 对象暴露的 API 签名是否与 shell-contract §3-§7 一致）、安全约束（secureStore 是否拒绝 localStorage、identity 是否不暴露令牌明文）、构建期产物完整性（插件签名是否匹配、manifest 是否有 signer）。conformance --fix 可自动修复壳对象暴露的缺失方法，但不修复安全约束类问题。' },
    { role: 'user', content: '灰度发布 --rollout 50 的原理？' },
    { role: 'assistant', content: 'publish --rollout 50 把当前 beta 版本的 hash 写进 release/channels.json 的 rollout 字段（记录比例和时间戳）。壳启动时读 channels.json：本机的 identity.userId 做 hash 取模，命中 rollout 范围的设备升级到 beta，其余继续用 stable。灰度期间 stablePtr 不变，betaPtr 指向新版本。' },
  ],

  // 组 10：OAS 鉴权 → scope → tenant/role → cross-app ticket
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'OAS 鉴权协议里，scope 机制是干嘛的？' },
    { role: 'assistant', content: 'scope 在授权时声明，决定 access token 的权限范围。BTOS 约定 scope 格式是 domain:action，比如 iot:read、iot:write、device:read。DyardOS worker 用 dyardos:read 作为 scope（OAS v0.7 身份头的 x-oas-auth-scope）。scope 过大可能被 OAS 拒绝授权（最小权限原则）。' },
    { role: 'user', content: 'tenant 和 role claims 在 token 里做什么？' },
    { role: 'assistant', content: 'tenant 声明 token 属于哪个租户（门店/企业），壳把 tenant 存到 identity.current，业务端可据此做多租户隔离；role 声明用户在该租户下的角色（owner/manager/staff），业务端可据此控制界面元素（owner 看到配置页、staff 只看到操作页）。两者都是 JWT claims，OAS 签发、壳只透传不修改。' },
    { role: 'user', content: '跨 App ticket 怎么用？' },
    { role: 'assistant', content: '场景：用户先登录 BCP（生活宝），打开 BJP（工作宝）时不想再输密码。流程：① BJP 调 Shell.identity.current 发现用户已在另一个 App 登录；② BJP 向 OAS 请求一次性 ticket（有效期 5 分钟、单次消费）；③ 用 ticket 换 access token。ticket 是 OAS 签发的一次性、跨 App 授权凭证，不存壳、不跨设备。' },
  ],

  // 组 11：跨域关联链路（ThingOS → DyardOS → gateway → edge-store）
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: '一台设备从注册到店根看板能看到，中间经过哪些环节？' },
    { role: 'assistant', content: '完整链路：① 设备在 ThingOS（设备域）注册，生成 thing_code（业务主键）和 UUID；② ThingOS 发事件 → DyardOS 只读孪生层订阅，聚合进设备名册；③ IoT gateway 的 dyard worker GET /api/dyardos/contract/readonly/devices 取名册，按 IOT_DEVICE_REFRESH_MS 定时重取；④ gateway 归一化 profile 匹配后，POST /iot/ingest 给 edge-store（店根）；⑤ edge-store 落本地 SQLite，IoT 看板查询本地 store 展示。整条链路对 DyardOS 只读，对 gateway 只读，只有 ThingOS 有写权限。' },
    { role: 'user', content: '如果 ThingOS 上设备被归档了，看板怎么清？' },
    { role: 'assistant', content: '归档闭环四步：① DyardOS 名册返回 {thing_code, status: "archived", updated_at}；② gateway 的 dyard worker 转成 {id, archived: true}；③ gateway 清本地台账、心跳不再上报该设备；④ 店根保留历史记录，靠 staleAfterMs 自然转超期。归档不丢历史——业务端还能查到旧数据，只是不再作为在线设备展示。' },
  ],

  // 组 12：profile 匹配优先级 → transport 归一 → unmappedDevices 排查
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'profile 匹配的优先级顺序？' },
    { role: 'assistant', content: '三级优先级：① profile 字段精确匹配（设备上报的 profile 值和 profiles.js 里完全一致）→ ② vid + pid 匹配（profile 缺失时回退到硬件厂商/型号）→ ③ 都缺失 → 计 unmappedDevices，不上看板、不进店根。profile 匹配用 transport 字段（gateway 归一后的物理传输），不用 iot_protocol（DyardOS 内部命名）。' },
    { role: 'user', content: '为什么 iot_protocol 不直接用来匹配？' },
    { role: 'assistant', content: 'iot_protocol 是 DyardOS 内部字段，包含 rs485/zigbee/tcp 等具体协议族；profile 只关心"这个设备通过什么方式连进来"——serial/ble/mqtt/nfc/http 五种即可。gateway 做了归一化：rs485→serial、zigbee/lora→mqtt、tcp→http。上游 DyardOS 如果换了命名（比如把 rs485 改成 serial），profile 匹配不会受影响，因为我们只用归一后的 transport。' },
  ],

  // 组 13：SDK 一键出包 → 四端 → 蓝渐变主题
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'SDK 一键出包支持哪些平台？' },
    { role: 'assistant', content: 'App 端（iOS/Android）用 Capacitor 6，一键出 Debug APK 和 --release 签名；PC 端（macOS/Windows）用 Electron 33，一套代码出两平台；小程序端原生。lite/standard/pro 三档裁剪。' },
    { role: 'user', content: 'App 壳的蓝渐变主题是硬编码的吗？' },
    { role: 'assistant', content: '不是。主题通过 CSS 变量在 shell-core 里注入（--shell-brand-primary、--shell-brand-gradient-start/end）。Capacitor 和 Electron 用同一份 CSS 变量模板，修改一处全端生效。uendos.config.json 的 theme.brand 可覆盖默认值。' },
  ],

  // 组 14：IoT gateway adapter → iot.gateway 只读代理 → 长轮询
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'SDK pro 档的 IoT gateway adapter 能做什么？' },
    { role: 'assistant', content: 'adapter 是构建期插件（@uendos/plugin-iot-gateway），在壳里注入 iot.gateway 只读代理：iot.gateway.devices（长轮询 gateway 设备台账）、iot.gateway.readings（长轮询读数时序）、iot.gateway.events（长轮询事件流）。业务端零配置，壳自动做身份头、ETag 增量、字段映射。adapter 不声明 write——仍只读。' },
    { role: 'user', content: '长轮询和直接 fetch 有什么区别？' },
    { role: 'assistant', content: '长轮询是 gateway adapter 内置的：请求发出后 gateway 有新数据立即返回，没数据等一个短暂超时（默认 30s）再返回空，客户端立即发起下一轮。这样壳能做到近实时（秒级），又比短轮询（每秒请求）省带宽。长轮询的实现对业务端透明——直接调用 iot.gateway.devices() 就行。' },
  ],

  // 组 15：五域分层 → ThingOS 写 vs DyardOS 读 → 只读红线
  [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: 'BTOS 五域里，哪个域能写哪个域只读？' },
    { role: 'assistant', content: '五个业务域（ThingOS/PlazOS/BoothOS/BXPOS/FinOS）各有自己的写权限——设备注册写 ThingOS、铺位创建写 BoothOS、交易写 BXPOS、财务结算写 FinOS。DyardOS 作为横切只读孪生层，订阅所有五域的事件来构建只读视图，自己不写任何业务表，只发 GET 请求。iot.write 仍 E_UNSUPPORTED——如果将来需要下发指令，必须单独设计命令面（租约、责任人、审计、回执、幂等），不复用 ingest 链路。' },
  ],
];

// ================================================================
// 主生成逻辑
// ================================================================

function parseArgs(argv) {
  const out = { anchorOnly: false, variants: 3 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--anchor-only') out.anchorOnly = true;
    else if (a === '--variants') out.variants = parseInt(argv[++i], 10);
    else if (a === '-h' || a === '--help') {
      console.log(`BTOS LoRA 训练数据生成器

用法:
  node ai/generate-lora-jsonl.mjs                 # 完整扩展：anchor + variants + multi-turn
  node ai/generate-lora-jsonl.mjs --anchor-only  # 只输出 anchor（113 条）
  node ai/generate-lora-jsonl.mjs --variants=5    # 每条 anchor 扩 5 条变体（默认 3）`);
      process.exit(0);
    }
  }
  return out;
}

function entryFromMessages(messages) {
  return JSON.stringify({ messages }, null, 0);
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  const lines = [];

  // Layer 1: Anchor（单轮）
  for (const { q, a } of QA) {
    lines.push(entryFromMessages([
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: q },
      { role: 'assistant', content: a },
    ]));
  }

  // Layer 2: Safe Variants（如果不是 anchor-only）
  if (!args.anchorOnly) {
    const variants = buildVariants(QA, args.variants);
    for (const { q, a } of variants) {
      lines.push(entryFromMessages([
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: q },
        { role: 'assistant', content: a },
      ]));
    }

    // Layer 3: Multi-turn groups
    for (const group of MULTI_TURN_GROUPS) {
      lines.push(entryFromMessages(group));
    }
  }

  mkdirSync(__dirname, { recursive: true });
  writeFileSync(OUT_PATH, lines.join('\n') + '\n', 'utf8');

  // === 统计 ===
  const totalBytes = lines.join('\n').length;
  let valid = 0, invalid = 0;
  let anchorCount = 0, variantCount = 0, mtCount = 0;
  for (let i = 0; i < lines.length; i++) {
    try {
      const obj = JSON.parse(lines[i]);
      const msgs = obj.messages;
      const hasSystem = msgs[0]?.role === 'system';
      const hasUser = msgs.some((m) => m.role === 'user');
      const hasAssistant = msgs.some((m) => m.role === 'assistant');
      if (hasSystem && hasUser && hasAssistant) {
        valid++;
        if (!args.anchorOnly) {
          if (msgs.length <= 3) {
            // 单轮：anchor 还是 variant？看 user content
            const u = msgs[1].content;
            // anchor 的 q 在 QA 数组里可以找到原匹配
            const isAnchor = QA.some((qa) => qa.q === u);
            if (isAnchor) anchorCount++;
            else variantCount++;
          } else {
            mtCount++;
          }
        } else {
          anchorCount++;
        }
      } else {
        invalid++;
      }
    } catch {
      invalid++;
    }
  }

  console.log(`\n[btos-lora] 生成完成`);
  console.log(`  总计: ${valid} 条 / ${invalid} 条失败`);
  if (!args.anchorOnly) {
    console.log(`  ├─ Anchor QA    : ${anchorCount} 条（原始单轮，零漂移）`);
    console.log(`  ├─ Safe Variants: ${variantCount} 条（答案完全复用 anchor）`);
    console.log(`  └─ Multi-turn   : ${mtCount} 条（${MULTI_TURN_GROUPS.length} 组多轮对话）`);
  }
  console.log(`  体积: ${(totalBytes / 1024).toFixed(1)} KB`);
  console.log(`  路径: ${OUT_PATH}`);
  console.log();

  // === 关键术语一致性抽查 ===
  if (valid > 0) {
    const allText = lines.join('');
    const termChecks = [
      ['DyardOS 只读孪生层', 'DyardOS = BTOS 只读孪生层'],
      ['人机边缘', '壳 = 人机边缘'],
      ['E_UNSUPPORTED', 'iot.write 约束'],
      ['只发 GET', '只读红线'],
      ['thing_code', '业务键命名'],
    ];
    console.log('[btos-lora] 术语一致性抽查');
    for (const [term, label] of termChecks) {
      const c = (allText.match(new RegExp(term.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&'), 'g')) || []).length;
      console.log(`  "${term.padEnd(16)}" × ${c} 次  (${label})`);
    }
  }
}

main();
