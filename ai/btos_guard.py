"""BTOS 回答标识符白名单校验。

模型在 4bit + 16 层 LoRA 下会稳定地编造 BTOS 内部标识符（Shell 方法名、
错误码、事件名、路由、环境变量常量）。这类编造无法靠继续加训练样本压住，
但可以确定性拦截：回答里出现的标识符逐个比对文档确认过的清单。

只做一件事：抽出候选标识符，比对白名单，返回违规列表。
不判断语义正确性，也不改写正常回答。
"""

import os
import re

# ---- 文档确认过的 Shell 方法（能力 ID + 动作）----
ALLOWED_SHELL = {
    "entries", "diagnostics", "events", "events.recent", "call", "capabilities",
    "plugins", "env", "theme", "platform", "version", "on",
    "core.bridge", "core.ready", "core.statusBar", "core.backButton",
    "core.splash", "core.openExternal", "core.vibrate", "core.safeArea",
    "core.share", "core.push", "core.deeplink",
    "geo.current", "geo.watch",
    "io.camera", "io.file", "io.clipboard",
    "net.state", "net.offlineQueue",
    "store.localMirror", "edge.storeRoot", "sec.attest",
    "obs.telemetry", "policy.fetch", "sys.biometric", "identity",
    "identity.current", "identity.refresh",
    "secure.get", "secure.set", "secure.remove",
    "iot.devices", "iot.read", "iot.write", "iot.gateway.status",
    "entry.open",
}

# 只允许单独出现的命名空间根（Shell.core 这类写法），其下具体方法仍要逐个确认
ALLOWED_SHELL_ROOTS = {
    "core", "net", "io", "geo", "store", "edge", "sec",
    "obs", "policy", "sys", "iot", "entry", "secure", "identity",
}

# ---- 契约错误码 ----
ALLOWED_ERRORS = {
    "E_UNAVAILABLE", "E_PERMISSION_DENIED", "E_USER_CANCEL", "E_TIMEOUT",
    "E_OFFLINE", "E_CONFLICT", "E_RATE_LIMITED", "E_BAD_ARGS", "E_INTERNAL",
    "E_UNSUPPORTED", "E_DENIED", "E_NATIVE",
}

# ---- shell: 事件 ----
ALLOWED_EVENTS = {
    "shell:ready", "shell:resume", "shell:pause", "shell:net-change",
    "shell:back", "shell:push-token", "shell:push-received", "shell:push-action",
    "shell:deeplink", "shell:permission-change", "shell:queue-flush",
    "shell:policy-update", "shell:error", "shell:identity-changed",
    "shell:identity-expired", "shell:queue-restored",
    "shell:iot-device", "shell:iot-data", "shell:iot-ack", "shell:iot-error",
    "shell:entry-open",
}

# ---- 环境变量 / 常量 ----
ALLOWED_CONSTS = {
    "IOT_DYARD_CONFIG", "IOT_MQTT_CONFIG", "IOT_VENDOR_CONFIG",
    "IOT_DEVICES", "IOT_EVENTS", "IOT_FIXTURE_INTERVAL_MS",
    "IOT_EDGE_URL", "IOT_EDGE_TOKEN", "IOT_GATEWAY_ID",
    "IOT_PROFILES_DIR", "IOT_SPOOL", "IOT_FLUSH_MS", "IOT_HEARTBEAT_MS",
    "IOT_DEVICE_REFRESH_MS", "IOT_TRANSPORTS", "EDGE_TOKEN", "BRIDGE_VERSION",
} | ALLOWED_ERRORS

# ---- 路由（:id 归一后比对）----
ALLOWED_PATHS = {
    "/iot/ingest", "/iot/heartbeat", "/iot/devices", "/iot/devices/:id",
    "/iot/gateways", "/iot/stream", "/series", "/stream",
    "/edge/lease", "/edge/commit", "/edge/snapshot", "/edge/catalog",
    "/edge/health", "/edge/ui/conflicts", "/edge/ui/iot",
    "/cloud/events", "/cloud/catalog",
    "/dyard/devices", "/dyard/events",
    "/api/things", "/api/dyardos/contract/readonly/devices",
}

SHELL_RE = re.compile(r"\bShell((?:\.[A-Za-z_][A-Za-z0-9_]*)+)")
ERROR_RE = re.compile(r"\bE_[A-Z][A-Z0-9_]*\b")
EVENT_RE = re.compile(r"\bshell:[a-z][a-z0-9-]*")
PATH_RE = re.compile(r"(?<![\w:/])/(?:edge|iot|cloud|dyard|api)/[A-Za-z0-9/_:.-]*")
CONST_RE = re.compile(r"\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b")

# 文档里出现过的 shell-* 组件名只有这三个
ALLOWED_SHELL_COMP = {"shell-core", "shell-contract", "shell-selftest"}
SHELL_COMP_RE = re.compile(r"\bshell-[a-z][a-z0-9-]*")

REFUSAL = (
    "该信息不在 BTOS 架构文档中。"
    "回答中出现了未经文档确认的标识符：{tokens}。"
    "为避免误用，本条回答已被拦截。"
)


def _norm_path(p):
    p = p.split("?")[0].rstrip(".,;:，。；：）)")
    p = p.rstrip("/")
    p = re.sub(r"/\d+(?=/|$)", "/:id", p)
    return p


def check(text):
    """返回违规列表 [(kind, token)]，空列表表示全部通过。"""
    if not text:
        return []

    violations = []
    seen = set()

    def add(kind, token):
        key = (kind, token)
        if key not in seen:
            seen.add(key)
            violations.append((kind, token))

    for m in SHELL_RE.finditer(text):
        chain = m.group(1).lstrip(".")
        parts = chain.split(".")
        ok = False
        if len(parts) == 1 and parts[0] in ALLOWED_SHELL_ROOTS:
            ok = True
        # 逐级前缀匹配：core.statusBar.setStyle 命中 core.statusBar
        if not ok:
            for i in range(len(parts), 0, -1):
                if ".".join(parts[:i]) in ALLOWED_SHELL:
                    ok = True
                    break
        if not ok:
            add("shell-method", "Shell." + chain)

    for m in ERROR_RE.finditer(text):
        tok = m.group(0)
        if tok not in ALLOWED_ERRORS:
            add("error-code", tok)

    for m in EVENT_RE.finditer(text):
        tok = m.group(0)
        if tok not in ALLOWED_EVENTS:
            add("event", tok)

    for m in PATH_RE.finditer(text):
        tok = m.group(0)
        if _norm_path(tok) not in ALLOWED_PATHS:
            add("path", tok)

    for m in CONST_RE.finditer(text):
        tok = m.group(0)
        if tok in ALLOWED_CONSTS:
            continue
        if tok.startswith("E_") or tok.startswith("SHELL_"):
            continue
        add("constant", tok)

    for m in SHELL_COMP_RE.finditer(text):
        tok = m.group(0)
        if tok not in ALLOWED_SHELL_COMP:
            add("shell-component", tok)

    return violations


def apply(text, mode=None, extra=None):
    """按模式处理。strict 替换整条回答，warn 追加提示。返回 (new_text, violations)。"""
    mode = (mode or os.environ.get("BTOS_GUARD_MODE") or "strict").lower()
    violations = check(text) + list(extra or [])
    if not violations:
        return text, []

    tokens = "、".join(t for _, t in violations)
    if mode == "warn":
        return text.rstrip() + f"\n\n⚠ 待核：以上回答包含未经文档确认的标识符 {tokens}。", violations
    return REFUSAL.format(tokens=tokens), violations


if __name__ == "__main__":
    SAMPLES = [
        # (期望是否通过, 文本, 说明)
        (False, "通过 Shell.api.thingos.readPlaza，走场域只读接口。", "v3 A7 编造方法"),
        (True, "壳用 Shell.iot.devices 取名册，iot.write 返回 E_UNSUPPORTED。", "合法方法与错误码"),
        (True, "Shell.core.statusBar.setStyle 与 Shell.diagnostics() 都是真实的。", "合法链式方法"),
        (False, "DyardOS 不可达会打印 DYARD_UNREACHABLE 警告。", "v4 D6 编造常量"),
        (False, "网关会打印 MISSING_CONFIG 与 CLOUD_UNREACHABLE。", "v4 D6 编造常量 x2"),
        (True, "配置项是 IOT_DYARD_CONFIG 与 IOT_MQTT_CONFIG。", "合法环境变量"),
        (False, "回调地址是 /api/plazos/schedule。", "v4 编造路由"),
        (True, "店根接口是 /edge/lease、/edge/commit，网关落 /iot/ingest。", "合法路由"),
        (False, "重连后派发 shell:queue-restored-v2。", "编造事件"),
        (True, "重连后按 shell:queue-restored 对账。", "合法事件"),
        (True, "该信息不在 BTOS 架构文档中。", "标准拒答不应被拦"),
        (False, "入口层有 shell-cli 与 shell-gateway 两个组件。", "v4 D2 编造组件名"),
        (True, "README 在 shell-core 仓，契约见 shell-contract，自检页是 shell-selftest。", "合法组件名"),
    ]
    ok = 0
    for expect_pass, text, note in SAMPLES:
        v = check(text)
        passed = not v
        mark = "✓" if passed == expect_pass else "✗"
        if passed == expect_pass:
            ok += 1
        print(f"{mark} pass={passed} expect={expect_pass} | {note}")
        if v:
            print(f"    violations={v}")
    print(f"\n{ok}/{len(SAMPLES)} 符合预期")
