import { randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { submitComposer } from "./composer-submit.mjs";

// Strip CSI, OSC, DCS/APC and single-character ESC sequences while preserving
// readable line breaks and UTF-8 text for LLM consumption.
const ANSI_PATTERN = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\|_[^\x1b]*\x1b\\|\^[^\x1b]*\x1b\\|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

export function stripAnsiText(input) {
  if (typeof input !== "string" || !input) return "";
  return input
    .replace(ANSI_PATTERN, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n");
}

export function diffTerminalLines(beforeText, afterText) {
  const before = stripAnsiText(beforeText).split("\n");
  const after = stripAnsiText(afterText).split("\n");
  while (before.length && before.at(-1) === "") before.pop();
  while (after.length && after.at(-1) === "") after.pop();
  if (!before.length) return after.join("\n");
  if (!after.length) return "";

  // Match the longest suffix of `before` (up to last 40 non-empty anchor lines)
  // inside `after` so scrolled TUI/shell output yields clean newly added lines.
  const anchorLen = Math.min(20, before.length);
  const anchor = before.slice(-anchorLen);
  for (let idx = after.length - anchorLen; idx >= 0; idx--) {
    let matched = true;
    for (let j = 0; j < anchorLen; j++) {
      if (after[idx + j] !== anchor[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return after.slice(idx + anchorLen).join("\n");
    }
  }

  // Fallback for full-screen TUI redraws: strip identical leading prefix rows.
  let commonPrefix = 0;
  const maxPrefix = Math.min(before.length, after.length);
  while (commonPrefix < maxPrefix && before[commonPrefix] === after[commonPrefix]) {
    commonPrefix += 1;
  }
  return after.slice(commonPrefix).join("\n");
}

function safeTokenMatch(expected, candidate) {
  if (typeof expected !== "string" || !expected || typeof candidate !== "string" || !candidate) {
    return false;
  }
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function extractRequestToken(request) {
  const auth = `${request.headers["authorization"] || ""}`.trim();
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  const headerToken = `${request.headers["x-agent-token"] || ""}`.trim();
  return headerToken || "";
}

const SPECIAL_KEYS = Object.freeze({
  enter: { pty: "\r", tmux: "Enter" },
  escape: { pty: "\x1b", tmux: "Escape" },
  esc: { pty: "\x1b", tmux: "Escape" },
  tab: { pty: "\t", tmux: "Tab" },
  "shift-tab": { pty: "\x1b[Z", tmux: "BTab" },
  "ctrl-c": { pty: "\x03", tmux: "C-c" },
  "ctrl-d": { pty: "\x04", tmux: "C-d" },
  "ctrl-l": { pty: "\x0c", tmux: "C-l" },
  "ctrl-z": { pty: "\x1a", tmux: "C-z" },
  up: { pty: "\x1b[A", tmux: "Up" },
  down: { pty: "\x1b[B", tmux: "Down" },
  right: { pty: "\x1b[C", tmux: "Right" },
  left: { pty: "\x1b[D", tmux: "Left" },
  space: { pty: " ", tmux: "Space" },
  backspace: { pty: "\x7f", tmux: "BSpace" },
});

const MCP_TOOLS = [
  {
    name: "tmux_list_sessions",
    description: "List all active tmux sessions on Codex Terminal Hub, including session names, labels, working directories, active commands (codex, agy, zsh, etc.), windows, and activity timestamps.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "tmux_read_output",
    description: "Read clean plain-text (or ANSI) terminal screen and scrollback output from a tmux session without resizing or interrupting the browser UI. Optionally wait until ongoing output settles.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string", description: "tmux session name (e.g. 'codex-website', '3d') or slug." },
        lines: { type: "integer", minimum: 1, maximum: 3000, default: 120, description: "Number of lines from the bottom of the pane to read." },
        window: { type: "integer", minimum: 0, description: "Optional tmux window index (defaults to the active window)." },
        ansi: { type: "boolean", default: false, description: "Set true to preserve ANSI escape codes; false returns clean plain text." },
        waitForIdleMs: { type: "integer", minimum: 0, maximum: 30000, default: 0, description: "If > 0, wait until terminal output stops changing for this many milliseconds before returning." },
        timeoutMs: { type: "integer", minimum: 500, maximum: 120000, default: 30000, description: "Maximum total wait time in milliseconds when waitForIdleMs > 0." },
      },
      required: ["session"],
      additionalProperties: false,
    },
  },
  {
    name: "tmux_send_input",
    description: "Send a prompt, shell command, or control key (enter, escape, ctrl-c, shift-tab, up, down, etc.) to a tmux session, and optionally wait for the command/LLM output to settle and return the result.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string", description: "tmux session name or slug." },
        text: { type: "string", description: "Text prompt or command to type into the session." },
        submit: { type: "boolean", default: true, description: "Press Enter 100ms after sending text (compatible with Codex, agy, Claude Code, and shells)." },
        key: {
          type: "string",
          enum: Object.keys(SPECIAL_KEYS),
          description: "Optional special key to send (alone or after text when submit is false).",
        },
        window: { type: "integer", minimum: 0, description: "Optional tmux window index (defaults to the active window)." },
        waitForIdleMs: { type: "integer", minimum: 0, maximum: 30000, default: 0, description: "If > 0 (e.g. 2500), wait for new output and return once output stays idle for this duration." },
        timeoutMs: { type: "integer", minimum: 500, maximum: 120000, default: 30000, description: "Maximum wait time in milliseconds when waitForIdleMs > 0." },
        lines: { type: "integer", minimum: 1, maximum: 3000, default: 120, description: "Number of trailing lines to include in the response." },
      },
      required: ["session"],
      additionalProperties: false,
    },
  },
  {
    name: "tmux_select_window",
    description: "Switch the active window of a tmux session by window index.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string", description: "tmux session name or slug." },
        index: { type: "integer", minimum: 0, description: "Target tmux window index." },
      },
      required: ["session", "index"],
      additionalProperties: false,
    },
  },
];

export function createAgentBridge({
  readWriteToken = "",
  readOnlyToken = "",
  allowUnauthenticated = false,
  listSessions,
  runTmux,
  exactTarget,
  fieldSeparator,
  terminalBrokers,
  touchSessionActivity = () => {},
  notifySessionsChanged = () => {},
  readJson,
  sendJson,
  log = () => {},
}) {
  const rwToken = `${readWriteToken || ""}`.trim();
  const roToken = `${readOnlyToken || ""}`.trim();
  const openAccess = allowUnauthenticated === true;
  const enabled = Boolean(rwToken || roToken || openAccess);

  function authenticate(request, { write = false } = {}) {
    if (!enabled) {
      const error = new Error("Agent API is disabled. Configure CODEX_TERMINAL_AGENT_TOKEN in .env.");
      error.statusCode = 503;
      throw error;
    }
    const candidate = extractRequestToken(request);
    const isRw = rwToken && safeTokenMatch(rwToken, candidate);
    const isRo = !isRw && roToken && safeTokenMatch(roToken, candidate);
    if (openAccess && !isRo) {
      return { mode: "readwrite" };
    }
    if (!isRw && !isRo) {
      const error = new Error("Invalid or missing Agent bearer token");
      error.statusCode = 401;
      throw error;
    }
    if (write && !isRw) {
      const error = new Error("This Agent token is read-only");
      error.statusCode = 403;
      throw error;
    }
    return { mode: isRw ? "readwrite" : "readonly" };
  }

  async function findSession(identifier) {
    const key = `${identifier || ""}`.trim();
    if (!key) {
      const error = new Error("Session name or slug is required");
      error.statusCode = 400;
      throw error;
    }
    const sessions = await listSessions();
    const found = sessions.find(
      (item) => item.name === key || item.slug === key || item.displayName === key,
    );
    if (!found) {
      const error = new Error(`tmux session not found: ${key}`);
      error.statusCode = 404;
      throw error;
    }
    return found;
  }

  function paneTarget(sessionName, windowIndex) {
    if (Number.isInteger(windowIndex) && windowIndex >= 0) {
      return `${exactTarget(sessionName)}:${windowIndex}`;
    }
    return `${exactTarget(sessionName)}:`;
  }

  async function capturePaneSnapshot(session, { lines = 120, windowIndex = null, ansi = false } = {}) {
    const clampedLines = Math.max(1, Math.min(3000, Math.floor(Number(lines) || 120)));
    const target = paneTarget(session.name, windowIndex);
    const metaRaw = await runTmux([
      "display-message",
      "-p",
      "-t",
      target,
      [
        "#{pane_id}",
        "#{window_index}",
        "#{window_name}",
        "#{pane_width}",
        "#{pane_height}",
        "#{history_size}",
        "#{alternate_on}",
        "#{pane_mode}",
        "#{pane_current_command}",
        "#{pane_current_path}",
      ].join(fieldSeparator),
    ], { timeoutMs: 5000 });
    const [
      paneId,
      winIdx,
      winName,
      paneWidthVal,
      paneHeightVal,
      historySizeVal,
      alternateVal,
      paneMode,
      currentCommand,
      currentPath,
    ] = metaRaw.split(fieldSeparator);
    const paneWidth = Number(paneWidthVal) || 80;
    const paneHeight = Number(paneHeightVal) || 24;
    const historySize = Number(historySizeVal) || 0;
    const startRow = -Math.max(0, clampedLines - paneHeight);
    const captureArgs = [
      "capture-pane",
      ...(ansi ? ["-e"] : []),
      "-p",
      "-S",
      String(startRow),
      "-E",
      String(paneHeight - 1),
      "-t",
      paneId || target,
    ];
    const raw = await runTmux(captureArgs, {
      timeoutMs: 8000,
      preserveWhitespace: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    const text = ansi ? raw : stripAnsiText(raw);
    const trimmedRows = text.split("\n");
    while (trimmedRows.length > 1 && trimmedRows.at(-1) === "") trimmedRows.pop();
    const output = trimmedRows.join("\n");
    const broker = terminalBrokers.get(session.name);

    return {
      session: {
        name: session.name,
        slug: session.slug,
        displayName: session.displayName || "",
        windowIndex: Number(winIdx) || 0,
        windowName: winName || "",
        command: currentCommand || "",
        path: currentPath || session.path || "",
      },
      pane: {
        id: paneId || "",
        width: paneWidth,
        height: paneHeight,
        historySize,
        alternateScreen: alternateVal === "1",
        mode: paneMode || "",
        brokerConnected: Boolean(broker && !broker.closed && broker.pty),
        brokerSeq: broker && !broker.closed ? broker.seq : null,
      },
      linesReturned: trimmedRows.length,
      output,
    };
  }

  async function waitForSettledPane(
    session,
    {
      lines = 120,
      windowIndex = null,
      ansi = false,
      waitForIdleMs = 0,
      timeoutMs = 30000,
      baselineFingerprint = null,
      firstChangeWaitMs = 4000,
    } = {},
  ) {
    const idleTargetMs = Math.max(0, Math.min(30000, Math.floor(Number(waitForIdleMs) || 0)));
    const totalBudgetMs = Math.max(500, Math.min(120000, Math.floor(Number(timeoutMs) || 30000)));
    let current = await capturePaneSnapshot(session, { lines, windowIndex, ansi });
    if (idleTargetMs <= 0) {
      return { ...current, settled: true, waitedMs: 0 };
    }

    const startedAt = Date.now();
    const deadline = startedAt + totalBudgetMs;
    const fingerprintOf = (snap) => `${snap.pane.historySize}:${snap.pane.brokerSeq ?? ""}:${stripAnsiText(snap.output)}`;
    let lastFingerprint = fingerprintOf(current);
    let sawChange = baselineFingerprint === null || lastFingerprint !== baselineFingerprint;
    let lastChangedAt = Date.now();
    const pollMs = Math.min(350, Math.max(150, Math.floor(idleTargetMs / 4)));

    while (Date.now() < deadline) {
      await delay(pollMs);
      current = await capturePaneSnapshot(session, { lines, windowIndex, ansi });
      const nextFingerprint = fingerprintOf(current);
      const now = Date.now();
      if (nextFingerprint !== lastFingerprint) {
        lastFingerprint = nextFingerprint;
        lastChangedAt = now;
        if (baselineFingerprint === null || nextFingerprint !== baselineFingerprint) {
          sawChange = true;
        }
        continue;
      }
      if (!sawChange && now - startedAt < Math.min(firstChangeWaitMs, totalBudgetMs)) {
        continue;
      }
      if (now - lastChangedAt >= idleTargetMs) {
        return { ...current, settled: true, waitedMs: now - startedAt };
      }
    }

    return { ...current, settled: false, waitedMs: Date.now() - startedAt };
  }

  async function readSessionOutput(identifier, options = {}) {
    const session = await findSession(identifier);
    const windowIndex = Number.isInteger(Number(options.window)) && options.window !== null && options.window !== ""
      ? Math.max(0, Math.floor(Number(options.window)))
      : null;
    const snap = await waitForSettledPane(session, {
      lines: options.lines,
      windowIndex,
      ansi: Boolean(options.ansi),
      waitForIdleMs: options.waitForIdleMs,
      timeoutMs: options.timeoutMs,
    });
    return { ok: true, ...snap };
  }

  async function sendSessionInput(identifier, payload = {}) {
    const session = await findSession(identifier);
    const hasText = typeof payload.text === "string" && payload.text.length > 0;
    const keyName = payload.key ? `${payload.key}`.trim().toLowerCase() : "";
    if (!hasText && !keyName) {
      const error = new Error("Either 'text' or 'key' must be provided");
      error.statusCode = 400;
      throw error;
    }
    if (hasText && payload.text.length > 40000) {
      const error = new Error("Input text exceeds 40000 characters");
      error.statusCode = 400;
      throw error;
    }
    if (keyName && !Object.hasOwn(SPECIAL_KEYS, keyName)) {
      const error = new Error(`Unsupported key '${payload.key}'. Supported: ${Object.keys(SPECIAL_KEYS).join(", ")}`);
      error.statusCode = 400;
      throw error;
    }

    const windowIndex = Number.isInteger(Number(payload.window)) && payload.window !== null && payload.window !== ""
      ? Math.max(0, Math.floor(Number(payload.window)))
      : null;
    const lines = Math.max(1, Math.min(3000, Math.floor(Number(payload.lines) || 120)));
    const waitForIdleMs = Math.max(0, Math.min(30000, Math.floor(Number(payload.waitForIdleMs) || 0)));
    const submit = payload.submit !== false;

    const beforeSnap = await capturePaneSnapshot(session, { lines, windowIndex, ansi: false });
    const paneId = beforeSnap.pane.id || paneTarget(session.name, windowIndex);
    if (beforeSnap.pane.mode === "copy-mode") {
      await runTmux(["send-keys", "-t", paneId, "-X", "cancel"]);
    } else if (beforeSnap.pane.mode) {
      const error = new Error(`Pane is currently in '${beforeSnap.pane.mode}'; exit it before sending input`);
      error.statusCode = 409;
      throw error;
    }

    // Use live TerminalBroker when targeting the active window and already attached
    // (zero resize), otherwise send directly through tmux without opening a new PTY.
    const activeWindow = (session.windowList || []).find((w) => w.active);
    const targetsActiveWindow = windowIndex === null || activeWindow?.index === windowIndex;
    const broker = targetsActiveWindow ? terminalBrokers.get(session.name) : null;
    const useBroker = Boolean(broker && !broker.closed && broker.pty);

    if (hasText) {
      if (useBroker) {
        if (submit) {
          await submitComposer((chunk) => broker.write(chunk), payload.text);
        } else {
          broker.write(payload.text);
        }
      } else {
        const cleanText = payload.text.endsWith("\r") ? payload.text.slice(0, -1) : payload.text;
        if (cleanText.includes("\n")) {
          const bufName = `agent_${randomUUID().slice(0, 8)}`;
          await runTmux(["set-buffer", "-b", bufName, "--", cleanText]);
          await runTmux(["paste-buffer", "-p", "-d", "-b", bufName, "-t", paneId]);
        } else if (cleanText) {
          await runTmux(["send-keys", "-t", paneId, "-l", "--", cleanText]);
        }
        if (submit) {
          await delay(100);
          await runTmux(["send-keys", "-t", paneId, "Enter"]);
        }
      }
    }

    if (keyName) {
      if (hasText) await delay(80);
      const mapped = SPECIAL_KEYS[keyName];
      if (useBroker) broker.write(mapped.pty);
      else await runTmux(["send-keys", "-t", paneId, mapped.tmux]);
    }

    touchSessionActivity(session.name, "input");
    log("agent input sent", `session=${session.name} textLen=${hasText ? payload.text.length : 0} key=${keyName || "-"} submit=${submit}`);

    if (waitForIdleMs <= 0) {
      return {
        ok: true,
        delivered: true,
        via: useBroker ? "broker" : "tmux",
        session: beforeSnap.session,
        pane: beforeSnap.pane,
      };
    }

    const baselineFingerprint = `${beforeSnap.pane.historySize}:${beforeSnap.pane.brokerSeq ?? ""}:${stripAnsiText(beforeSnap.output)}`;
    const afterSnap = await waitForSettledPane(session, {
      lines,
      windowIndex,
      ansi: Boolean(payload.ansi),
      waitForIdleMs,
      timeoutMs: payload.timeoutMs,
      baselineFingerprint,
    });
    const newOutput = diffTerminalLines(beforeSnap.output, afterSnap.output);

    return {
      ok: true,
      delivered: true,
      via: useBroker ? "broker" : "tmux",
      ...afterSnap,
      newOutput,
    };
  }

  async function selectSessionWindow(identifier, indexValue) {
    const session = await findSession(identifier);
    const index = Number(indexValue);
    if (!Number.isInteger(index) || index < 0) {
      const error = new Error("Window index must be a non-negative integer");
      error.statusCode = 400;
      throw error;
    }
    await runTmux(["select-window", "-t", `${exactTarget(session.name)}:${index}`]);
    touchSessionActivity(session.name, "visit");
    notifySessionsChanged("select-window");
    return { ok: true, session: session.name, windowIndex: index };
  }

  async function listAgentSessions() {
    const sessions = await listSessions();
    return sessions.map((session) => {
      const broker = terminalBrokers.get(session.name);
      const activeWin = (session.windowList || []).find((w) => w.active) || session.windowList?.[0] || null;
      return {
        name: session.name,
        slug: session.slug,
        displayName: session.displayName || "",
        path: activeWin?.path || session.path || "",
        command: activeWin?.command || "",
        windows: session.windows,
        attached: session.attached,
        activity: session.activity,
        brokerConnected: Boolean(broker && !broker.closed && broker.pty),
        brokerSeq: broker && !broker.closed ? broker.seq : null,
        windowList: session.windowList || [],
      };
    });
  }

  async function handleRest(request, response, url) {
    if (!url.pathname.startsWith("/api/agent")) return false;

    if (request.method === "GET" && (url.pathname === "/api/agent" || url.pathname === "/api/agent/")) {
      const auth = authenticate(request, { write: false });
      sendJson(response, 200, {
        ok: true,
        mode: auth.mode,
        mcpEndpoint: "/mcp",
        endpoints: {
          listSessions: "GET /api/agent/sessions",
          readOutput: "GET /api/agent/sessions/:session/output?lines=120&waitForIdleMs=0",
          sendInput: "POST /api/agent/sessions/:session/send",
          selectWindow: "POST /api/agent/sessions/:session/select-window",
        },
        supportedKeys: Object.keys(SPECIAL_KEYS),
      });
      return true;
    }

    if (request.method === "GET" && url.pathname === "/api/agent/sessions") {
      authenticate(request, { write: false });
      sendJson(response, 200, { ok: true, sessions: await listAgentSessions() });
      return true;
    }

    const match = url.pathname.match(/^\/api\/agent\/sessions\/([^/]+)\/(output|send|select-window)$/);
    if (!match) return false;
    const target = decodeURIComponent(match[1]);
    const action = match[2];

    if (action === "output" && request.method === "GET") {
      authenticate(request, { write: false });
      const result = await readSessionOutput(target, {
        lines: url.searchParams.get("lines") || 120,
        window: url.searchParams.get("window"),
        ansi: url.searchParams.get("ansi") === "1" || url.searchParams.get("ansi") === "true",
        waitForIdleMs: url.searchParams.get("waitForIdleMs") || 0,
        timeoutMs: url.searchParams.get("timeoutMs") || 30000,
      });
      sendJson(response, 200, result);
      return true;
    }

    if (action === "send" && request.method === "POST") {
      authenticate(request, { write: true });
      const payload = await readJson(request);
      const result = await sendSessionInput(target, payload);
      sendJson(response, 200, result);
      return true;
    }

    if (action === "select-window" && request.method === "POST") {
      authenticate(request, { write: true });
      const payload = await readJson(request);
      const result = await selectSessionWindow(target, payload.index);
      sendJson(response, 200, result);
      return true;
    }

    return false;
  }

  async function executeMcpRpc(auth, rpc) {
    if (!rpc || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: rpc?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      };
    }

    const { id, method, params = {} } = rpc;
    if (id === undefined) return null; // JSON-RPC notification

    try {
      if (method === "initialize") {
        const requestedVersion = typeof params?.protocolVersion === "string"
          ? params.protocolVersion
          : "2025-03-26";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "codex-terminal-hub", version: "0.3.0" },
            instructions: "Inspect, read output from, and send prompts/commands to shared tmux sessions (codex, agy, shells) running on Codex Terminal Hub.",
          },
        };
      }

      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }

      if (method === "tools/list") {
        const tools = auth.mode === "readonly"
          ? MCP_TOOLS.filter((tool) => tool.name === "tmux_list_sessions" || tool.name === "tmux_read_output")
          : MCP_TOOLS;
        return { jsonrpc: "2.0", id, result: { tools } };
      }

      if (method === "tools/call") {
        const toolName = `${params?.name || ""}`;
        const args = (params?.arguments && typeof params.arguments === "object") ? params.arguments : {};

        if (toolName === "tmux_list_sessions") {
          const sessions = await listAgentSessions();
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ sessions }, null, 2) }],
              structuredContent: { sessions },
              isError: false,
            },
          };
        }

        if (toolName === "tmux_read_output") {
          const data = await readSessionOutput(args.session, args);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: data.output || "(empty screen)" }],
              structuredContent: data,
              isError: false,
            },
          };
        }

        if (toolName === "tmux_send_input") {
          if (auth.mode !== "readwrite") {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: "Error: This Agent token is read-only." }],
                isError: true,
              },
            };
          }
          const data = await sendSessionInput(args.session, args);
          const summaryText = data.newOutput !== undefined
            ? (data.newOutput || data.output || "(input delivered; no new output yet)")
            : `Input delivered to ${data.session.name} via ${data.via}.`;
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: summaryText }],
              structuredContent: data,
              isError: false,
            },
          };
        }

        if (toolName === "tmux_select_window") {
          if (auth.mode !== "readwrite") {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: "Error: This Agent token is read-only." }],
                isError: true,
              },
            };
          }
          const data = await selectSessionWindow(args.session, args.index);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `Switched ${data.session} to window ${data.windowIndex}.` }],
              structuredContent: data,
              isError: false,
            },
          };
        }

        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Error: ${error.message || error}` }],
          isError: true,
        },
      };
    }
  }

  async function handleMcp(request, response, url) {
    if (url.pathname !== "/mcp") return false;

    if (request.method === "GET") {
      const auth = authenticate(request, { write: false });
      sendJson(response, 200, {
        ok: true,
        protocol: "mcp-streamable-http",
        server: "codex-terminal-hub",
        mode: auth.mode,
      });
      return true;
    }

    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "GET, POST" });
      response.end();
      return true;
    }

    const auth = authenticate(request, { write: false });
    const payload = await readJson(request);
    if (Array.isArray(payload)) {
      const replies = (await Promise.all(payload.map((item) => executeMcpRpc(auth, item)))).filter(Boolean);
      if (!replies.length) {
        response.writeHead(202);
        response.end();
        return true;
      }
      sendJson(response, 200, replies);
      return true;
    }

    const reply = await executeMcpRpc(auth, payload);
    if (!reply) {
      response.writeHead(202);
      response.end();
      return true;
    }
    sendJson(response, 200, reply);
    return true;
  }

  return {
    enabled,
    status() {
      return {
        enabled,
        allowUnauthenticated: openAccess,
        readWriteConfigured: Boolean(rwToken),
        readOnlyConfigured: Boolean(roToken),
        restBasePath: "/api/agent",
        mcpPath: "/mcp",
      };
    },
    handleRest,
    handleMcp,
  };
}
