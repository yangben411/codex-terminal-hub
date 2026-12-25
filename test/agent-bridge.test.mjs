import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import { test } from "node:test";
import { promisify } from "node:util";
import { createAgentBridge, diffTerminalLines, stripAnsiText } from "../agent-bridge.mjs";
import { tmuxPath } from "../runtime-paths.mjs";

const execFileAsync = promisify(execFile);

test("stripAnsiText removes SGR/OSC escape codes and trailing padding while keeping content", () => {
  const dirty = "\x1b]0;Window Title\x07\x1b[38;2;255;100;0mHello\x1b[0m 世界   \r\n\x1b[1;32mLine 2\x1b[0m\t \r\n";
  assert.equal(stripAnsiText(dirty), "Hello 世界\nLine 2\n");
});

test("diffTerminalLines extracts newly appended lines after prompt submission", () => {
  const before = "user@mac ~ % ls\nfile1.txt\nuser@mac ~ %";
  const after = "user@mac ~ % ls\nfile1.txt\nuser@mac ~ % echo DONE_42\nDONE_42\nuser@mac ~ %";
  const diff = diffTerminalLines(before, after);
  assert.match(diff, /DONE_42/);
});

test("Agent bridge enforces rw/ro tokens and drives real tmux read/write + MCP tools", { timeout: 15000 }, async (t) => {
  try {
    await execFileAsync(tmuxPath, ["-V"]);
  } catch {
    t.skip("tmux is not installed");
    return;
  }

  const socket = `agent_bridge_${process.pid}_${Date.now()}`;
  const sep = "__sep__";
  const runTmux = async (args, options = {}) => {
    const res = await execFileAsync(tmuxPath, ["-L", socket, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      maxBuffer: options.maxBuffer || 4 * 1024 * 1024,
      timeout: options.timeoutMs || 5000,
    });
    return options.preserveWhitespace ? res.stdout : res.stdout.trimEnd();
  };
  t.after(async () => {
    await runTmux(["kill-server"]).catch(() => {});
  });

  await runTmux(["new-session", "-d", "-s", "worker", "-x", "100", "-y", "24", "/bin/bash --noprofile --norc"]);

  const bridge = createAgentBridge({
    readWriteToken: "rw_secret_token",
    readOnlyToken: "ro_secret_token",
    listSessions: async () => [{
      name: "worker",
      slug: "d29ya2Vy",
      displayName: "协作终端",
      path: "/tmp",
      windows: 1,
      attached: 0,
      activity: Math.floor(Date.now() / 1000),
      windowList: [{ index: 0, name: "bash", active: true, panes: 1, path: "/tmp", command: "bash" }],
    }],
    runTmux,
    exactTarget: (name) => `=${name}`,
    fieldSeparator: sep,
    terminalBrokers: new Map(),
    readJson: async (req) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    },
    sendJson: (res, code, body) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    },
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (await bridge.handleMcp(req, res, url)) return;
      if (await bridge.handleRest(req, res, url)) return;
      res.writeHead(404);
      res.end();
    } catch (err) {
      res.writeHead(err.statusCode || 400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. Auth checks: 401 without token, 403 when read-only token attempts write.
  assert.equal((await fetch(`${base}/api/agent/sessions`)).status, 401);
  assert.equal((await fetch(`${base}/api/agent/sessions`, {
    headers: { Authorization: "Bearer ro_secret_token" },
  })).status, 200);
  assert.equal((await fetch(`${base}/api/agent/sessions/worker/send`, {
    method: "POST",
    headers: { Authorization: "Bearer ro_secret_token", "Content-Type": "application/json" },
    body: JSON.stringify({ text: "echo nope" }),
  })).status, 403);

  // 2. Read/write round-trip with waitForIdleMs via REST.
  const marker = `AGENT_OK_${Date.now()}`;
  const sendRes = await fetch(`${base}/api/agent/sessions/worker/send`, {
    method: "POST",
    headers: { Authorization: "Bearer rw_secret_token", "Content-Type": "application/json" },
    body: JSON.stringify({
      text: `printf '%s%s\\n' 'AGENT_OK_' '${marker.slice(9)}'`,
      waitForIdleMs: 400,
      timeoutMs: 5000,
    }),
  });
  assert.equal(sendRes.status, 200);
  const sendBody = await sendRes.json();
  assert.equal(sendBody.ok, true);
  assert.equal(sendBody.settled, true);
  assert.match(sendBody.output, new RegExp(marker));

  // 3. MCP JSON-RPC initialize, tools/list (ro vs rw), and tools/call.
  const mcpCall = async (token, rpc) => {
    const r = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(rpc),
    });
    assert.equal(r.status, 200);
    return r.json();
  };

  const init = await mcpCall("rw_secret_token", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(init.result.serverInfo.name, "codex-terminal-hub");

  const roTools = await mcpCall("ro_secret_token", { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(roTools.result.tools.map((x) => x.name), ["tmux_list_sessions", "tmux_read_output"]);

  const rwTools = await mcpCall("rw_secret_token", { jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.equal(rwTools.result.tools.length, 4);

  const readTool = await mcpCall("rw_secret_token", {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "tmux_read_output", arguments: { session: "协作终端", lines: 40 } },
  });
  assert.equal(readTool.result.isError, false);
  assert.match(readTool.result.content[0].text, new RegExp(marker));
});

test("Agent bridge allowUnauthenticated permits tokenless REST and MCP access on private tailnet", async (t) => {
  const bridge = createAgentBridge({
    allowUnauthenticated: true,
    listSessions: async () => [{
      name: "demo",
      slug: "ZGVtbw",
      displayName: "演示",
      path: "/tmp",
      windows: 1,
      attached: 0,
      activity: 1,
      windowList: [{ index: 0, name: "zsh", active: true, panes: 1, path: "/tmp", command: "zsh" }],
    }],
    runTmux: async () => "",
    exactTarget: (name) => `=${name}`,
    fieldSeparator: "__sep__",
    terminalBrokers: new Map(),
    readJson: async (req) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    },
    sendJson: (res, code, body) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    },
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (await bridge.handleMcp(req, res, url)) return;
    if (await bridge.handleRest(req, res, url)) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const rest = await fetch(`${base}/api/agent/sessions`);
  assert.equal(rest.status, 200);
  const restBody = await rest.json();
  assert.equal(restBody.sessions[0].name, "demo");

  const mcp = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(mcp.status, 200);
  const mcpBody = await mcp.json();
  assert.equal(mcpBody.result.tools.length, 4);
});
