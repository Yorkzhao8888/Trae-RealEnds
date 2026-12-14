# IoT 网关 profile 匹配规则（对齐 `iot-gateway/src/profiles.js`）

profile 是设备型号的**归一化契约**，不是业务规则，也不是权限开关。新增型号只加一个 profile 加一份 fixture，不改网关代码。

## 一、profile 是什么

- 标识格式：小写点分，如 `retail.scanner.v1`，正则 `^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)+$`，长度上限 64
- 允许字段只有七个：`profile` / `kind` / `description` / `staleAfterMs` / `match` / `metrics` / `actions`
- 同名 profile 重复加载直接报错，不会静默覆盖

## 二、设备如何匹配到 profile

按 `resolveProfile()` 的三级顺序，**不是按 model 也不是按品牌**：

1. **显式 profile 优先**：设备带上 `profile` 字段且能在 profile 表里命中，直接采用，不再匹配。
2. **否则按 transport + 元数据做最具体匹配**：先要求 `p.match.transport === device.transport`，transport 不同直接跳过；再逐个比对 `vid` / `pid` / `model` / `manufacturer`——profile 里声明了哪个字段就比哪个，全部相等才通过。
3. **多命中取最具体**：得分等于命中字段数加一，取分最高者。也就是声明字段更多的 profile 赢。
4. **都不命中返回 null**：设备进入未映射集合（`unmappedDevices`），不上报台账、不进看板、不参与指标校验。这是正常状态，不是错误。

## 三、profile 与 model 的关系

DyardOS 载荷里的 `model` 可能是硬件型号，也可能是 profile 标识。契约 v0.1 起独立出 `profile` 字段并**显式优先**；`model` 仅在符合点分格式时作为旧载荷兼容回退（如 `retail.gate.v1`），否则不当作 profile。

## 四、明确不存在的东西

- profile 里没有 `brand` 字段，品牌差异不靠 profile 区分
- profile 不承载权限：把 profile 当权限开关是反模式
- 不同门店的同类设备（如 A 店扫码枪、B 店温湿度传感器）用**同一份** profiles 定义，匹配结果由设备自身上报的 transport 与 vid/pid/model 决定，与门店无关
