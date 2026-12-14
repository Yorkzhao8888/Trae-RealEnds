# 只读证据链与数据链路（D5 / A8 口径）

## 一、如何证明壳不可能泄露令牌

三条证据，全部来自壳契约已定义的方法与字段：

1. **`Shell.identity.current` 的返回结构里没有令牌**
   返回 `{ identity: { deviceId, owner, scopes, expiresAt, source } | null, backend }`；
   `identity.refresh` 成功后返回同一套元数据。两者都不返回、不记录令牌。

2. **`Shell.diagnostics()` 的快照里没有令牌**
   快照字段固定为 `{ version, bridge, brand, env, platform, online, capabilities, plugins,
   queue: { count, oldestAt }, events, at }`；`security.secureStore` 只报后端类型，
   不报键名、数量与值；`security.identity` 只报 `'device' | 'none'`。

3. **令牌只落在 `secureStore`，且只做保管不做校验**
   `secureStore` 是凭证保管，不是身份校验；令牌有效性仍由云根/店根判定。
   `uendos doctor --json` 与 `Shell.diagnostics()` 字段对齐，URL 去查询串，令牌与手机号打码。

结论：壳的可观测面（`identity.current` / `diagnostics` / `doctor`）在结构上就没有令牌字段，
因此"壳泄露登录凭据"在契约层面不成立；壳只持有网关连接信息与 secureStore 内部的令牌。

## 二、数据链路

主链路（业务正本，单向写）：

```
设备 → IoT 网关（四种只读 worker） → 店根 edge-store（本地权威、落库） → 云根 cloud-root
```

**只读采集段只有「设备 → 网关 → 店根」这一段**；店根 → 云根是业务事件上行（串行补传），不是采集只读段。

- **设备到网关**：物理传输（serial / ble / mqtt / nfc / http），由 profile 解释字段含义。
- **网关到店根**：`POST /iot/ingest` 单向提交，网关不读店根业务数据。
- **店根到云根**：串行补传，断网期间进品牌作用域的离线队列，恢复后按 `idem` 幂等重放。
- **反向控制**：主链路**没有**回程。任何设备控制（云根/业务系统 → 设备）必须
  单独设计命令面，不复用 ingest 链路；`iot.write` 仍返回 `E_UNSUPPORTED`。

旁路（只读孪生，单向读）：

```
店根 / 云根 → DyardOS（横切只读孪生层）→ 消费方（大屏、仿真、跨域聚合）
```

DyardOS 侧只发 `GET`，不持业务正本、不反向写；它对自有世界数据（世界坐标、空间拓扑、
物物关系、孪生映射）持写权威，但该写只发生在孪生域内部，不回流业务系统。

一句话：**业务正本走"设备→网关→店根→云根"，孪生视图走"店根/云根→DyardOS→消费方"，两条链路方向相反、互不承载对方职责。**
