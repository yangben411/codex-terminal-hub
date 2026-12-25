# Tailscale 同网络 LLM / Agent 联合接入指南

`codex-terminal-hub` 内置了独立于浏览器单窗口锁之外的 **Agent REST API（`/api/agent/*`）** 与 **远程 MCP 服务端（`/mcp`）**。同 Tailscale 网络（tailnet）内的任意 LLM、Agent、脚本或 MCP 客户端均可并行读取 `tmux` 会话输出并投递指令协同运行，**不会抢占网页控制权，也不会改变现有终端列宽/行数**。

---

## 1. 配置与鉴权

在 `.env` 中配置高强度令牌，或在**仅限个人受控设备的私有 Tailnet（服务绑定 `127.0.0.1` + Tailscale Serve）**中显式开启免 Token 模式：

```dotenv
# 方式 A（推荐）：配置静态读写令牌
CODEX_TERMINAL_AGENT_TOKEN=cth_...

# 可选只读令牌：仅允许列出会话与读取输出
# CODEX_TERMINAL_AGENT_READONLY_TOKEN=cth_ro_...

# 方式 B（仅限私有个人 Tailnet）：允许同 Tailscale 内网免 Token 直接读写
# CODEX_TERMINAL_AGENT_ALLOW_UNAUTHENTICATED=1
```

若使用令牌鉴权，所有请求通过请求头携带令牌（二选一）：
- `Authorization: Bearer <TOKEN>`
- `X-Agent-Token: <TOKEN>`

（当 `.env` 开启 `CODEX_TERMINAL_AGENT_ALLOW_UNAUTHENTICATED=1` 时，可省略上述请求头直接调用。）

通过 Tailscale Serve 暴露的内网地址（仅你的 Tailnet 设备可达）：
- Base URL：`https://<你的机器名>.<你的tailnet>.ts.net`

---

## 2. 方式一：标准 MCP 客户端直接挂载（Claude / Cursor / Codex / Antigravity 等）

支持 Streamable HTTP 的 MCP 客户端直接填入 `/mcp` 端点即可自动获得 4 个工具（`tmux_list_sessions`、`tmux_read_output`、`tmux_send_input`、`tmux_select_window`）：

```json
{
  "mcpServers": {
    "mac-studio-tmux": {
      "type": "http",
      "url": "https://YOUR-HOST.YOUR-TAILNET.ts.net/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_CODEX_TERMINAL_AGENT_TOKEN"
      }
    }
  }
}
```

---

## 3. 方式二：HTTP REST API（供任意本地/远程 LLM Tool Calling、Python、脚本调用）

`:session` 参数同时支持 **`tmux` 原名**（如 `codex-website`、`3d`）、**备注显示名** 或 **`slug`**。

### 3.1 列出当前所有 `tmux` 会话

```bash
curl -sS https://YOUR-HOST.YOUR-TAILNET.ts.net/api/agent/sessions \
  -H "Authorization: Bearer $AGENT_TOKEN" | jq .
```

### 3.2 读取指定会话的纯文本结果与最近历史

默认自动剥离 ANSI 颜色控制符与行尾空白，节省 LLM 上下文 Token：

```bash
# 读取最近 150 行；如会话正在输出，可加 waitForIdleMs=2000 等待输出静止后再返回
curl -sS "https://YOUR-HOST.YOUR-TAILNET.ts.net/api/agent/sessions/codex-website/output?lines=150&waitForIdleMs=0" \
  -H "Authorization: Bearer $AGENT_TOKEN" | jq .
```

### 3.3 向指定会话发送指令/提示词并等待结果（联合运行）

`submit: true`（默认）兼容 `codex`、`agy`、`claude` 等 TUI 与普通 Shell（自动退出 `copy-mode`、支持多行粘贴并间隔 100ms 发送回车）；设置 `waitForIdleMs` 后会自动等待新输出产生并静止指定毫秒数，直接在响应中返回完整屏幕 `output` 与本次新增输出 `newOutput`：

```bash
curl -sS -X POST "https://YOUR-HOST.YOUR-TAILNET.ts.net/api/agent/sessions/codex-website/send" \
  -H "Authorization: Bearer $AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "text": "运行测试并汇报失败项摘要",
    "submit": true,
    "waitForIdleMs": 3000,
    "timeoutMs": 60000,
    "lines": 150
  }' | jq '{settled, waitedMs, newOutput, output}'
```

也可以单独发送控制按键（支持 `enter`、`escape`、`tab`、`shift-tab`、`ctrl-c`、`ctrl-d`、`ctrl-l`、`up`、`down`、`left`、`right`、`space`、`backspace`）：

```bash
curl -sS -X POST "https://YOUR-HOST.YOUR-TAILNET.ts.net/api/agent/sessions/codex-website/send" \
  -H "Authorization: Bearer $AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key": "escape", "submit": false}'
```
