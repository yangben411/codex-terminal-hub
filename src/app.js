import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { isBareTerminalProtocolArtifact, isTerminalProtocolReply } from "./terminal-protocol.js";
import { terminalPlainText } from "./terminal-text.js";
import { renderStyledTerminal } from "./terminal-styled-text.js";
import { HistorySelectionGuard, initialTextSelection } from "./history-selection-guard.js";
import { GestureClipboard } from "./gesture-clipboard.js";
import { InputDelivery } from "./input-delivery.js";
import { connectionFailure, connectionTimeouts } from "./connection-health.js";
import {
  abortableDelay,
  historyRetryDelay,
  isFatalHistoryPageError,
  pollPendingHistory,
  retryUntilHistoryReady,
  timeoutSignal,
} from "./history-retry.js";
import { pageIdentity } from "./page-identity.js";
import "@xterm/xterm/css/xterm.css";

const { t, errorText } = window.hubI18n;
const languageSelect = document.getElementById("languageSelect");
languageSelect.value = window.hubI18n.language;
languageSelect.addEventListener("change", () => {
  flushInputDraft();
  try { localStorage.setItem(window.hubI18n.key, languageSelect.value); }
  catch { showToast(t("无法保存语言设置，请允许浏览器本地存储"), "error"); return; }
  // A reload keeps internal status values in one language and restores the
  // existing page identity / selected session. tmux processes are unaffected.
  location.reload();
});

const bootTimings = { appReadyMs: null, scriptDownloadMs: null, scriptBytes: null, firstInteractiveMs: null };

const state = {
  sessions: [],
  defaultCwd: "",
  mode: "overview",
  activeSlug: null,
  multiSelection: new Set(),
  multiOpen: [],
  targetSlug: null,
  search: "",
  clientId: null,
  clientActive: false,
  clientStatus: null,
  lastActivityAt: Date.now(),
  composerOpen: false,
  stream: null,
  streamReady: false,
  streamAttempt: 0,
  streamTimer: null,
  hasConnectedOnce: false,
  manualClaimInProgress: false,
  idleSuspended: false,
  inputHistoryIndex: -1,
  inputHistoryDraft: "",
  mobileDpadInputMode: false,
  inputDraftSlug: null,
  inputDraftTimer: null,
  viewportWidth: null,
  viewportHeight: null,
  keyboardBaseHeight: null,
  keyboardOpen: false,
  inputComposing: false,
  inputCompositionEndedAt: -Infinity,
};

const terminalViews = new Map();
const inputFailures = new Map();
const tmuxClipboard = new GestureClipboard();
let tmuxCopyGesture = null;
const terminalPanelKeepAliveMs = 15 * 60 * 1000;
const inputHistoryStorageKey = "codex-terminal-input-history-v1";
const inputHistoryLimit = 3;
const inputDraftStorageKey = "codex-terminal-input-drafts-v1";
const terminalTheme = {
  background: "#050607", foreground: "#eef3f7", cursor: "#79f2c0",
  selectionBackground: "#315947aa", black: "#0b0d11", brightBlack: "#66717d",
  red: "#ff7b86", green: "#79f2c0", yellow: "#ffcc66", blue: "#72a7ff",
  magenta: "#c792ea", cyan: "#6bd9e8", white: "#dce4ec",
};
const elements = Object.fromEntries([
  "sidebar", "scrim", "openSidebar", "closeSidebar", "connectionDot",
  "sessionSearch", "sessionList", "sessionScrollbar", "sessionScrollbarThumb",
  "newSessionButton", "refreshButton", "refreshTime",
  "viewTitle", "viewSubtitle", "overviewButton", "multiViewButton", "newWindowButton",
  "openTerminalTab", "overviewView", "terminalView", "emptyView", "sessionCount",
  "sessionGrid", "openSelectedMulti", "multiSelectionHint", "windowStrip", "terminalGrid",
  "composer", "composerToggle", "composerClose", "quickKeys", "mobileDpad", "composerStatus",
  "terminalInput", "sendInputButton", "dismissKeyboard", "mobileDirectionToggle", "newSessionDialog", "newSessionForm", "createSessionSubmit",
  "newWindowDialog", "newWindowForm", "newWindowContext", "createWindowSubmit", "clientTakeover",
  "clientTakeoverEyebrow", "clientTakeoverTitle", "clientTakeoverMessage", "clientPresenceDot",
  "clientPresenceLabel", "reclaimClient", "toast",
  "openCopyText", "copyTextDialog", "copyTextContext", "copyTextScope", "copyTextContent", "copyTextAll", "selectCopyText", "copyTextFeedback",
  "sessionLabelDialog", "sessionLabelForm", "sessionLabelInput", "sessionLabelOriginal", "sessionLabelSave",
  "newSessionCwd", "directorySuggestions", "directoryOptions", "directoryStatus",
].map((id) => [id, document.getElementById(id)]));

const inputDelivery = new InputDelivery({
  send: streamSend,
  onChange(job) {
    elements.terminalInput.readOnly = Boolean(job);
    elements.terminalInput.setAttribute("aria-busy", String(Boolean(job)));
    elements.sendInputButton.disabled = Boolean(job);
    elements.sendInputButton.textContent = !job ? t("发送 ↵") : job.phase === "queued" ? t("等待连接…") : t("等待确认…");
    updateComposerConnection();
  },
  onSuccess: completeComposerInput,
  onFailure(job) {
    inputFailures.set(job.sessionSlug, true);
    showToast(job.phase === "sent"
      ? t("发送确认超时，已停止等待，不会自动重发；内容可能已送达，请先检查终端")
      : t("连接超时，本次发送已取消，不会在重连后补发；输入已保留"), "error");
    updateComposerConnection();
  },
});

function terminalOptions({ history = false } = {}) {
  return {
    allowProposedApi: true,
    convertEol: history,
    cursorBlink: !history,
    cursorStyle: "bar",
    disableStdin: history,
    // tmux handles ordinary drags and copies to the server's clipboard on
    // release. Option-drag must select locally so Cmd+C copies on this device.
    macOptionClickForcesSelection: true,
    macOptionIsMeta: false,
    fontFamily: '"SFMono-Regular", Menlo, Monaco, Consolas, monospace',
    fontSize: 14,
    lineHeight: 1.15,
    scrollback: history ? 3000 : 300,
    scrollOnUserInput: true,
    smoothScrollDuration: history ? 0 : 140,
    theme: terminalTheme,
  };
}

// History pages are appended as the user reaches the top. Keep xterm's own
// scrollback large enough for everything already loaded; otherwise xterm will
// silently discard the oldest pages once the initial 3000-line buffer fills.
function ensureHistoryScrollback(view, content) {
  if (!view?.historyTerm) return;
  const logicalLines = Math.max(1, `${content || ""}`.split(/\r?\n/).length);
  const rows = Math.max(1, view.historyTerm.rows || 24);
  // A logical terminal line can wrap several times on a narrow mobile screen.
  // Leave generous room for wrapping plus the currently visible rows.
  const required = (logicalLines * 3) + (rows * 4);
  view.historyTerm.options.scrollback = Math.max(
    Number(view.historyTerm.options.scrollback) || 3000,
    required,
  );
}

function escapeHtml(value) {
  return `${value ?? ""}`
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

function sessionLabel(session) {
  return session?.displayName || session?.name || t("当前终端");
}

function compactPath(value) {
  return `${value || ""}`.replace(/^\/Users\/[^/]+/, "~");
}

function relativeTime(timestamp) {
  if (!timestamp) return t("暂无活动");
  const seconds = Math.max(0, Math.floor(Date.now() / 1000 - timestamp));
  if (seconds < 60) return t("刚刚活跃");
  if (seconds < 3600) return t`${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return t`${Math.floor(seconds / 3600)} 小时前`;
  return t`${Math.floor(seconds / 86400)} 天前`;
}

function compactBytes(bytes) {
  const size = Math.max(0, Number(bytes) || 0);
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function readInputHistoryStore() {
  try {
    const stored = JSON.parse(localStorage.getItem(inputHistoryStorageKey) || "{}");
    return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  } catch {
    return {};
  }
}

function inputHistoryFor(sessionSlug) {
  const entries = readInputHistoryStore()[sessionSlug];
  return Array.isArray(entries)
    ? entries.filter((entry) => typeof entry === "string" && entry.trim() && !isBareTerminalProtocolArtifact(entry)).slice(0, inputHistoryLimit)
    : [];
}

function rememberInput(sessionSlug, text) {
  if (!sessionSlug || !text.trim()) return;
  const store = readInputHistoryStore();
  const previous = Array.isArray(store[sessionSlug]) ? store[sessionSlug] : [];
  store[sessionSlug] = [text, ...previous.filter((entry) => entry !== text)].slice(0, inputHistoryLimit);
  try { localStorage.setItem(inputHistoryStorageKey, JSON.stringify(store)); } catch {}
}

function resetInputHistoryNavigation() {
  state.inputHistoryIndex = -1;
  state.inputHistoryDraft = "";
}

function navigateInputHistory(direction) {
  if (!state.targetSlug) return false;
  const entries = inputHistoryFor(state.targetSlug);
  if (!entries.length) return false;

  if (direction < 0) {
    if (state.inputHistoryIndex < 0) state.inputHistoryDraft = elements.terminalInput.value;
    state.inputHistoryIndex = Math.min(entries.length - 1, state.inputHistoryIndex + 1);
    elements.terminalInput.value = entries[state.inputHistoryIndex];
  } else {
    if (state.inputHistoryIndex < 0) return false;
    state.inputHistoryIndex -= 1;
    elements.terminalInput.value = state.inputHistoryIndex < 0
      ? state.inputHistoryDraft
      : entries[state.inputHistoryIndex];
  }
  const end = elements.terminalInput.value.length;
  elements.terminalInput.setSelectionRange(end, end);
  scheduleInputDraftSave();
  return true;
}

function readInputDraftStore() {
  try {
    const stored = JSON.parse(localStorage.getItem(inputDraftStorageKey) || "{}");
    return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  } catch {
    return {};
  }
}

function inputDraftFor(sessionSlug) {
  const draft = readInputDraftStore()[sessionSlug];
  if (isBareTerminalProtocolArtifact(draft)) {
    writeInputDraft(sessionSlug, "");
    return "";
  }
  return typeof draft === "string" ? draft : "";
}

function writeInputDraft(sessionSlug, text) {
  if (!sessionSlug) return;
  const store = readInputDraftStore();
  if (text) store[sessionSlug] = text.slice(0, 20000);
  else delete store[sessionSlug];
  try { localStorage.setItem(inputDraftStorageKey, JSON.stringify(store)); } catch {}
}

function flushInputDraft() {
  clearTimeout(state.inputDraftTimer);
  state.inputDraftTimer = null;
  if (state.inputDraftSlug) writeInputDraft(state.inputDraftSlug, elements.terminalInput.value);
}

function scheduleInputDraftSave() {
  clearTimeout(state.inputDraftTimer);
  state.inputDraftTimer = setTimeout(flushInputDraft, 180);
}

function touchLocalSessionActivity(sessionSlug) {
  const session = getSession(sessionSlug);
  if (!session) return;
  session.activity = Math.max(Number(session.activity) || 0, Date.now() / 1000);
}

function setInputTarget(sessionSlug) {
  if (state.targetSlug === sessionSlug && state.inputDraftSlug === sessionSlug) return;
  const targetChanged = state.targetSlug !== sessionSlug;
  flushInputDraft();
  state.targetSlug = sessionSlug;
  state.inputDraftSlug = sessionSlug;
  elements.terminalInput.value = inputDraftFor(sessionSlug);
  resetInputHistoryNavigation();
  updateComposerConnection();
  if (targetChanged && state.sessions.length) {
    touchLocalSessionActivity(sessionSlug);
    renderSessionList();
    updateTerminalSubtitle();
    if (state.mode === "multi" && state.clientActive) void refreshSessions({ quiet: true });
  }
}

function updateComposerConnection() {
  if (!elements.composerStatus) return;
  const slug = state.targetSlug;
  const view = slug && terminalViews.get(slug);
  const label = sessionLabel(getSession(slug));
  const job = inputDelivery.job;
  let status;
  if (!state.clientActive) status = ["offline", t("连接未就绪 · 点击重新连接后才能发送")];
  else if (inputFailures.has(slug)) status = ["error", t("发送已停止 · 输入已保留，请先检查终端")];
  else if (job?.phase === "queued") status = ["waiting", t("等待连接 · 输入栏已锁定，超时后取消")];
  else if (job) status = ["sending", t("等待终端确认 · 输入栏已锁定，请勿重复发送")];
  else if (view?.sessionConnected === false) status = ["offline", t("session 已断开 · 等待恢复连接")];
  else if (sessionLatency(view) === t("响应较慢")) status = ["waiting", t("响应较慢 · 保留连接，等待恢复")];
  else if (sessionLatency(view).endsWith(" ms")) status = ["ready", t("已连接 · 可以输入并发送")];
  else if (state.streamTimer || [WebSocket.CONNECTING, WebSocket.OPEN].includes(state.stream?.readyState)) status = ["connecting", t("正在连接终端 · 发送内容会暂存")];
  else status = ["offline", t("终端未连接 · 输入会暂存，连接后发送")];
  elements.composerStatus.dataset.state = status[0];
  elements.composerStatus.querySelector(".composer-session-name").textContent = label ? `${label} · ` : "";
  elements.composerStatus.querySelector(".composer-state-label").textContent = status[1];
}

function activeWindow(session) {
  const list = Array.isArray(session?.windowList) ? session.windowList : [];
  return list.find((window) => window.active) || list[0];
}

function sessionStatus(session) {
  const command = activeWindow(session)?.command;
  if (command && !["zsh", "bash", "fish"].includes(command)) {
    return { label: t`${command} 运行中`, className: "live" };
  }
  if (session.attached > 0) return { label: t("网页已连接"), className: "live" };
  return { label: t("后台待命"), className: "idle" };
}

function getSession(slug) {
  const list = Array.isArray(state.sessions) ? state.sessions : [];
  return list.find((session) => session.slug === slug);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(state.clientId ? { "X-Terminal-Client-Id": state.clientId } : {}),
      ...(options.headers || {}),
    },
  });
  let data;
  try {
    data = await response.json();
  } catch (error) {
    if (response.ok) throw error;
    data = {};
  }
  if (!response.ok) {
    if (response.status === 409 && state.clientActive) void heartbeat();
    const error = new Error(errorText(data.error) || t`请求失败 (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function createClientId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function getOrCreateClientId() {
  let session, local, previous;
  try { session = sessionStorage; } catch {}
  try { local = localStorage; } catch {}
  const prefix = "codex-terminal-hub:";
  try {
    if (window.name.startsWith(prefix)) previous = window.name.slice(prefix.length);
  } catch {}
  const id = pageIdentity({ standalone: isStandaloneApp(), session, local, previous, createId: createClientId });
  try { window.name = `${prefix}${id}`; } catch {}
  return id;
}

function isStandaloneApp() {
  return navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
}

function rememberedSession() {
  const requested = new URLSearchParams(location.search).get("session");
  if (requested && getSession(requested)) return requested;
  try {
    const slug = (isStandaloneApp() ? localStorage : sessionStorage).getItem("codex-terminal-last-session");
    if (getSession(slug)) return slug;
  } catch {}
  return null;
}

async function restoreClaimedSession({ refresh = false } = {}) {
  const restoreSelection = refresh || !state.sessions.length;
  markActivity();
  checkStreamHealth();
  if (refresh || !state.sessions.length) await refreshSessions();
  else void refreshSessions({ quiet: true });
  if (!state.clientActive) return;
  if (restoreSelection && state.mode === "overview") {
    const slug = rememberedSession();
    if (slug) openSession(slug, { refresh: false });
  }
  syncVisibleTerminals();
}

function telemetry() {
  return {
    connection: {
      version: "20261223-seamless-reconnect", standalone: isStandaloneApp(),
      timings: bootTimings,
      socketState: state.stream?.readyState ?? -1, ready: state.streamReady,
      verifying: Boolean(foregroundRecovery), idle: state.idleSuspended,
      sessionSelected: Boolean(state.activeSlug),
      inputReady: Boolean(terminalViews.get(state.activeSlug)?.inputReady),
    },
    visible: !document.hidden,
    focused: document.hasFocus(),
    lastActivityAt: state.lastActivityAt,
  };
}

function presenceLabel(status) {
  if (!status?.occupied) return t("等待连接");
  if (status.phase === "grace") return t`断线保护 ${Math.max(1, Math.ceil(status.graceRemainingMs / 1000))} 秒`;
  if (status.phase === "stale") return t("原页面已离线");
  if (status.inUse) return t("另一页面正在使用");
  if (status.displayed) return t("另一页面正在展示");
  return t("另一页面在后台");
}

function showTakeover(status) {
  document.getElementById("connectionProgress").hidden = true;
  inputDelivery.fail();
  state.clientActive = false;
  state.clientStatus = status;
  closeStream(false);
  elements.connectionDot.classList.remove("online");
  elements.clientTakeoverTitle.textContent = status?.occupied ? t("另一页面已连接") : t("终端等待连接");
  elements.clientPresenceLabel.textContent = presenceLabel(status);
  elements.clientPresenceDot.className = `client-presence-dot ${status?.phase || "stale"}`;
  elements.clientTakeoverMessage.textContent = status?.phase === "grace"
    ? t("原页面可能只是短暂断网，服务仍在保护窗口内。需要切换到这里时，请手动重新连接。")
    : t("tmux 和 Codex 仍在后台运行。点击重新连接后，本页面会成为唯一活动页面。");
  elements.clientTakeover.hidden = false;
  updateComposerConnection();
}

let claimEpoch = 0;
let claimPending = 0;
let foregroundRecovery = null;
let foregroundRecoveryNeeded = false;
let heartbeatInFlight = false;
let streamProbeCounter = 0;
let pendingStreamProbe = null;
let connectionStep = null;
let connectionStepAt = 0;
let connectionProgressHide = null;
let connectionProgressDelay = null;
let connectionWaiting = false;

function connectionProgress(step, detail = "", waiting = false) {
  clearTimeout(connectionProgressDelay);
  connectionProgressDelay = null;
  const labels = [t("确认本页连接资格"), t("建立实时通道"), t("打开当前会话"), t("加载并显示首屏"), t("已连接，可以输入")];
  const panel = document.getElementById("connectionProgress");
  clearTimeout(connectionProgressHide);
  if (connectionStep !== step || panel.hidden) connectionStepAt = Date.now();
  connectionStep = step;
  connectionWaiting = waiting;
  panel.hidden = false;
  document.getElementById("connectionProgressTitle").textContent = `${step + 1}/5 · ${labels[step]}`;
  document.getElementById("connectionProgressDetail").textContent = detail || t("正在处理，请稍候；后台任务继续运行。");
  panel.querySelectorAll("li").forEach((item, index) => { item.dataset.done = String(index <= step); });
  renderConnectionProgressTime();
  if (step === 4) {
    state.manualClaimInProgress = false;
    connectionProgressHide = setTimeout(() => { panel.hidden = true; }, 1500);
  }
}

function autoConnectionProgress(step, detail = "", waiting = false) {
  if (!state.hasConnectedOnce || state.manualClaimInProgress) {
    connectionProgress(step, detail, waiting);
    return;
  }
  const panel = document.getElementById("connectionProgress");
  if (step === 4) {
    clearTimeout(connectionProgressDelay);
    connectionProgressDelay = null;
    if (!panel.hidden) connectionProgress(4, detail, waiting);
    return;
  }
  if (!panel.hidden) {
    connectionProgress(step, detail, waiting);
    return;
  }
  clearTimeout(connectionProgressDelay);
  connectionProgressDelay = setTimeout(() => {
    connectionProgressDelay = null;
    if (!state.streamReady || ![...terminalViews.values()].some((v) => v.visible && v.inputReady)) {
      connectionProgress(step, detail, waiting);
    }
  }, 3500);
}

function renderConnectionProgressTime() {
  if (document.getElementById("connectionProgress").hidden) return;
  document.getElementById("connectionProgressTime").textContent = connectionWaiting ? t("等待选择") : t`本步 ${Math.floor((Date.now() - connectionStepAt) / 1000)} 秒`;
}

function pingStream() {
  if (pendingStreamProbe || !state.streamReady) return;
  // Keep the outstanding probe ID so a slow but valid reply is still accepted,
  // while re-transmitting the probe on each interval in case a mobile packet dropped.
  const clientAt = (state.streamProbeAt && Date.now() - state.streamProbeAt < connectionTimeouts.silent)
    ? state.streamProbeAt
    : (streamProbeCounter = Math.max(Date.now(), streamProbeCounter + 1));
  state.streamProbeAt = clientAt;
  const sessions = [...terminalViews.values()].filter(view => view.visible && view.serverActive && view.inputReady);
  for (const view of sessions) { view.sessionProbeAt = clientAt; view.sessionCheckStartedAt ||= Date.now(); }
  streamSend({ type: "ping", clientAt, presence: telemetry(), sessions: sessions.map(view => view.slug) });
}

function verifyForegroundStream() {
  pendingStreamProbe?.finish(false);
  if (!state.streamReady || state.stream?.readyState !== WebSocket.OPEN) return Promise.resolve(false);
  return new Promise(resolve => {
    const socket = state.stream;
    const clientAt = streamProbeCounter = Math.max(Date.now(), streamProbeCounter + 1);
    const timer = setTimeout(() => finish(false), connectionTimeouts.foreground);
    const finish = ok => {
      clearTimeout(timer);
      if (pendingStreamProbe?.clientAt === clientAt) pendingStreamProbe = null;
      resolve(ok && state.stream === socket);
    };
    pendingStreamProbe = { clientAt, finish };
    state.streamProbeAt = clientAt;
    const sessions = [...terminalViews.values()].filter(view => view.visible && view.serverActive && view.inputReady);
    for (const view of sessions) { view.sessionProbeAt = clientAt; view.sessionCheckStartedAt ||= Date.now(); }
    if (!streamSend({ type: "ping", clientAt, presence: telemetry(), sessions: sessions.map(view => view.slug) })) finish(false);
  });
}

function sendPresenceUpdate() {
  if (!state.streamReady || state.stream?.readyState !== WebSocket.OPEN) return false;
  const clientAt = (streamProbeCounter = Math.max(Date.now(), streamProbeCounter + 1));
  if (!pendingStreamProbe) state.streamProbeAt = clientAt;
  const sessions = [...terminalViews.values()].filter(view => view.visible && view.serverActive && view.inputReady);
  return streamSend({ type: "ping", clientAt, presence: telemetry(), sessions: sessions.map(view => view.slug) });
}

async function recoverClaimedStream() {
  // Do not cancel a fresh handshake or a newly opened socket awaiting initial
  // "ready": its delayed upgrade/init can otherwise evict or thrash sockets.
  if ((state.stream?.readyState === WebSocket.CONNECTING
    || (state.stream?.readyState === WebSocket.OPEN && !state.streamReady))
    && Date.now() - state.streamStartedAt < connectionTimeouts.handshake) return true;
  const epoch = claimEpoch;
  const socket = state.stream;
  const verified = await verifyForegroundStream();
  if (!state.clientActive || epoch !== claimEpoch) return false;
  if (!verified && state.stream === socket) {
    inputDelivery.fail();
    closeStream(false);
  }
  connectStream();
  return true;
}

async function claimBrowser({ force = false, reason = "open", connect = true } = {}) {
  if (force) state.manualClaimInProgress = true;
  autoConnectionProgress(0, force ? t("正在将控制权交给本页。") : t("只有本页获准后才开始连接终端。") );
  const epoch = ++claimEpoch;
  claimPending++;
  try {
    const result = await api("/api/client/claim", {
      method: "POST",
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ clientId: state.clientId, force, reason, ...telemetry() }),
    });
    if (epoch !== claimEpoch) return false;
    state.clientStatus = result;
    if (!result.active) {
      showTakeover(result);
      return false;
    }
    state.clientActive = true;
    elements.clientTakeover.hidden = true;
    elements.connectionDot.classList.add("online");
    elements.connectionDot.title = t("控制连接已建立");
    if (connect) connectStream();
    updateComposerConnection();
    return true;
  } finally { claimPending--; }
}

function resumeForeground() {
  if (document.hidden || !state.clientId || claimPending) return Promise.resolve(false);
  if (foregroundRecovery) return foregroundRecovery;
  claimEpoch++; // Ignore HTTP heartbeat responses from before this recovery.
  foregroundRecoveryNeeded = true;
  foregroundRecovery = (async () => {
    // A non-forced claim is accepted only for the current owner or an empty
    // server. Never steal ownership back from a newer manually claimed page.
    // Existing owner reconnects directly; the upgrade validates ownership.
    // HTTP claim is only required on first entry or after loss of ownership.
    const accepted = state.clientActive || await claimBrowser({ reason: "foreground", connect: false });
    foregroundRecoveryNeeded = false;
    if (!accepted) return false;
    if (!(await recoverClaimedStream())) return false;
    await restoreClaimedSession();
    return true;
  })().catch(() => {
    // A failed foreground request is retried by subsequent heartbeats.
    foregroundRecoveryNeeded = true;
    elements.connectionDot.classList.remove("online");
    return false;
  }).finally(() => { foregroundRecovery = null; });
  return foregroundRecovery;
}

async function heartbeat() {
  if (!state.clientId || claimPending || foregroundRecovery || heartbeatInFlight) return;
  // One live WS probe carries both presence and terminal readiness. No
  // parallel HTTP polling for healthy or unapproved pages.
  if (state.streamReady || (!state.clientActive && !foregroundRecoveryNeeded)) return;
  heartbeatInFlight = true;
  const epoch = claimEpoch;
  try {
    const status = await api("/api/client/heartbeat", {
      method: "POST",
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ clientId: state.clientId, ...telemetry() }),
    });
    if (epoch !== claimEpoch || claimPending) return;
    if (!document.hidden && (!status.occupied || status.phase === "stale" || !status.inUse || foregroundRecoveryNeeded || (status.active && !state.clientActive))) {
      await resumeForeground();
      return;
    }
    if (!status.active && state.clientActive) showTakeover(status);
    else if (!state.clientActive) {
      state.clientStatus = status;
      elements.clientPresenceLabel.textContent = presenceLabel(status);
    }
  } catch {
    if (epoch !== claimEpoch || claimPending) return;
    elements.connectionDot.classList.remove("online");
    updateComposerConnection();
  } finally { heartbeatInFlight = false; }
}

function streamSend(payload) {
  if (!state.streamReady || state.stream?.readyState !== WebSocket.OPEN) return false;
  state.stream.send(JSON.stringify(payload));
  return true;
}

function streamUrl() {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}/api/terminal-stream?clientId=${encodeURIComponent(state.clientId)}&attempt=${state.streamGeneration}`;
}

function connectStream() {
  if (!state.clientActive || [WebSocket.OPEN, WebSocket.CONNECTING].includes(state.stream?.readyState)) return;
  autoConnectionProgress(1, t("本页已获准，正在连接服务端。历史缓存稍后加载。") );
  clearTimeout(state.streamTimer);
  state.streamReady = false;
  resetSessionLatency();
  state.streamGeneration = Math.max(Date.now(), (state.streamGeneration || 0) + 1);
  const socket = new WebSocket(streamUrl());
  state.stream = socket;
  state.streamStartedAt = Date.now();
  state.streamPongAt = 0;
  state.streamProbeAt = 0;
  socket.addEventListener("open", () => {
    if (state.stream !== socket) return;
    elements.connectionDot.classList.add("online");
    updateComposerConnection();
  });
  socket.addEventListener("message", (event) => {
    if (state.stream !== socket) return;
    try {
      handleStreamMessage(JSON.parse(event.data));
    } catch (error) {
      showToast(t`终端数据错误：${error.message}`, "error");
    }
  });
  socket.addEventListener("close", (event) => {
    if (state.stream !== socket) return;
    const wasReady = state.streamReady;
    pendingStreamProbe?.finish(false);
    inputDelivery.fail();
    state.streamReady = false;
    for (const view of terminalViews.values()) {
      view.serverActive = false;
      view.inputReady = false;
      view.lastSentCols = 0;
      view.lastSentRows = 0;
    }
    elements.connectionDot.classList.remove("online");
    resetSessionLatency();
    updateComposerConnection();
    if (event.code === 4001) {
      showTakeover({ occupied: true, phase: "live", inUse: true });
      return;
    }
    if (!wasReady && event.code === 1006 && state.clientActive) {
      void heartbeat();
    }
    if (state.clientActive) {
      autoConnectionProgress(1, t`通道已断开（${event.code}），正在自动重试；不会重发输入。`);
      const delay = Math.min(10000, 500 * (2 ** state.streamAttempt++));
      state.streamTimer = setTimeout(connectStream, delay);
    }
  });
}

function checkStreamHealth() {
  if (!state.clientActive || document.hidden || claimPending || pendingStreamProbe || foregroundRecovery) return;
  if (!state.stream) {
    if (!state.streamTimer) connectStream();
    return;
  }
  const failure = connectionFailure({
    now: Date.now(), startedAt: state.streamStartedAt, ready: state.streamReady,
    pongAt: state.streamPongAt, subscriptions: [...terminalViews.values()],
  });
  if (!failure) return;
  const failureMessage = t(failure);
  // Retire the old socket immediately: Safari may never deliver its close event.
  // Never replay input whose delivery is uncertain.
  inputDelivery.fail();
  closeStream(false);
  elements.connectionDot.classList.remove("online");
  const delay = Math.min(10000, 500 * (2 ** Math.min(state.streamAttempt++, 5)));
  showToast(t`${failureMessage}，正在重新连接`, "error");
  autoConnectionProgress(1, t`${failureMessage}，正在更换连接。`);
  state.streamTimer = setTimeout(() => {
    state.streamTimer = null;
    connectStream();
  }, delay);
}

function closeStream(clearClient = true) {
  pendingStreamProbe?.finish(false);
  tmuxClipboard.cancel();
  tmuxCopyGesture = null;
  clearTimeout(state.streamTimer);
  state.streamTimer = null;
  if (clearClient) state.clientActive = false;
  const socket = state.stream;
  state.stream = null;
  state.streamReady = false;
  if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, "Page inactive");
  for (const view of terminalViews.values()) {
    view.serverActive = false;
    view.inputReady = false;
    view.lastSentCols = 0;
    view.lastSentRows = 0;
  }
  resetSessionLatency();
  updateComposerConnection();
}

const sessionProbeTimeoutMs = 45000;

function sessionLatency(view) {
  if (!state.clientActive || !state.streamReady || state.stream?.readyState !== WebSocket.OPEN) {
    return (foregroundRecovery || pendingStreamProbe) ? t("确认连接中") : t("已断开");
  }
  if (view?.sessionConnected === false || [t("会话已结束"), t("连接错误")].includes(view?.flowState)) return t("已断开");
  if (!view || !view.serverActive || !view.inputReady) {
    return (foregroundRecovery || pendingStreamProbe) ? t("确认连接中") : t("未连接");
  }
  if (inputFailures.has(view.slug)) return t("输入未确认");
  const now = Date.now();
  if (now - (state.streamPongAt || state.streamStartedAt) > connectionTimeouts.slow
    || (view.sessionPongAt && now - view.sessionPongAt > connectionTimeouts.slow)
    || (!view.sessionPongAt && view.sessionCheckStartedAt && now - view.sessionCheckStartedAt > connectionTimeouts.slow)) {
    return (foregroundRecovery || pendingStreamProbe) ? t("确认连接中") : t("响应较慢");
  }
  if (!view.sessionPongAt || view.sessionLatencyMs == null) return t("确认连接中");
  return `${Math.round(view.sessionLatencyMs)} ms`;
}

function resetSessionLatency() {
  for (const view of terminalViews.values()) {
    view.sessionPongAt = 0;
    view.sessionProbeAt = 0;
    view.sessionCheckStartedAt = 0;
    view.sessionLatencyMs = null;
    view.sessionConnected = null;
    updateTerminalStatus(view);
  }
  updateTerminalSubtitle();
}

function probeSession(view) {
  if (!state.streamReady || !view.serverActive || !view.inputReady) return;
  const now = Date.now();
  if (view.sessionProbeAt && now - view.sessionProbeAt <= sessionProbeTimeoutMs) return;
  view.sessionCheckStartedAt ||= now;
  view.sessionProbeAt = now;
  streamSend({ type: "session-ping", session: view.slug, clientAt: now });
}

function handleStreamMessage(message) {
  if (message.type === "session-pong") {
    const view = terminalViews.get(message.session);
    if (!view || !view.serverActive || !view.inputReady
      || (message.clientAt !== view.sessionProbeAt && message.clientAt !== state.streamProbeAt)) return;
    view.sessionProbeAt = 0;
    view.sessionConnected = message.connected === true;
    view.sessionPongAt = message.connected ? Date.now() : 0;
    view.sessionLatencyMs = message.connected ? Date.now() - message.clientAt : null;
    if (message.connected) {
      if (bootTimings.firstInteractiveMs === null) bootTimings.firstInteractiveMs = Math.round(performance.now());
      state.hasConnectedOnce = true;
    }
    if (view.visible && message.connected && connectionStep !== 4) autoConnectionProgress(4, t("当前会话已确认可操作，历史在后台按需加载。") );
    updateTerminalStatus(view);
    updateTerminalSubtitle();
    updateComposerConnection();
    if (message.connected) scheduleHistoryPreload(view);
    return;
  }
  if (message.type === "pong") {
    if (message.clientAt !== state.streamProbeAt) return;
    state.streamProbeAt = 0;
    state.streamPongAt = Date.now();
    state.streamAttempt = 0;
    pendingStreamProbe?.finish(true);
    for (const session of message.sessions || []) handleStreamMessage({ type: "session-pong", session: session.session, clientAt: message.clientAt, connected: session.connected });
    return;
  }
  if (message.type === "ready") {
    state.streamReady = true;
    pingStream();
    syncVisibleTerminals();
    if (!visibleSessions().length) autoConnectionProgress(2, t("实时通道已建立；请选择要打开的 session，或新建一个。"), true);
    updateComposerConnection();
    return;
  }
  if (message.type === "input-ack") {
    inputDelivery.ack(message.inputId, message.session);
    return;
  }
  if (message.type === "sessions-changed") {
    void refreshSessions({ quiet: true });
    return;
  }
  handleSessionMessage(message);
}

function completeComposerInput(pending) {
  inputFailures.delete(pending.sessionSlug);
  rememberInput(pending.sessionSlug, pending.text);
  if (state.inputDraftSlug === pending.sessionSlug && elements.terminalInput.value === pending.text) {
    elements.terminalInput.value = "";
    resetInputHistoryNavigation();
    writeInputDraft(pending.sessionSlug, "");
  } else if (state.inputDraftSlug === pending.sessionSlug) {
    writeInputDraft(pending.sessionSlug, elements.terminalInput.value);
  } else if (inputDraftFor(pending.sessionSlug) === pending.text) {
    writeInputDraft(pending.sessionSlug, "");
  }
  const session = getSession(pending.sessionSlug);
  showToast(t`已发送到 ${sessionLabel(session)}`);
  // A late ACK must not reopen a keyboard the user has already dismissed.
  if ([elements.terminalInput, elements.sendInputButton].includes(document.activeElement)) {
    elements.terminalInput.focus({ preventScroll: true });
  }
  updateComposerConnection();
}

function handleSessionMessage(message) {
  if (["error", "exit"].includes(message.type) && inputDelivery.job
    && (!message.session || message.session === inputDelivery.job.sessionSlug)) inputDelivery.fail();
  const view = terminalViews.get(message.session);
  if (!view) {
    if (message.type === "error") showToast(message.message || t("终端连接错误"), "error");
    return;
  }
  if (message.type === "clipboard") {
    if (view.visible && state.clientActive && !document.hidden
      && Date.now() - (view.lastClipboardActionAt || 0) < 15000
      && typeof message.text === "string" && message.text.length <= 1024 * 1024) {
      receiveTmuxClipboard(view, message.text);
    }
    return;
  }
  if (message.type === "snapshot") {
    if (view.visible) autoConnectionProgress(3, t("首屏已收到，正在渲染并确认输入通道。") );
    const sourceSocket = state.stream;
    const incoming = message.data || "";
    const unchanged = view.lastSnapshotData !== null
      && !view.outputSinceSnapshot
      && view.lastSnapshotData === incoming
      && view.lastSnapshotCols === view.term.cols
      && view.lastSnapshotRows === view.term.rows;
    if (unchanged) {
      view.lastSeq = message.seq;
      streamSend({ type: "ack", session: view.slug, seq: message.seq });
      view.flowState = t("实时");
      view.inputReady = true;
      probeSession(view);
      updateTerminalStatus(view);
      updateComposerConnection();
      flushQueuedComposerInput(view.slug);
      return;
    }
    view.flowState = t("同步缓存");
    updateTerminalStatus(view);
    view.lastSnapshotData = incoming;
    view.lastSnapshotCols = view.term.cols;
    view.lastSnapshotRows = view.term.rows;
    view.outputSinceSnapshot = false;
    view.term.reset();
    view.term.write(incoming, () => {
      if (state.stream !== sourceSocket || !view.serverActive) return;
      view.lastSeq = message.seq;
      streamSend({ type: "ack", session: view.slug, seq: message.seq });
      view.flowState = t("实时");
      view.inputReady = true;
      probeSession(view);
      if (!view.historyActive) view.term.scrollToBottom();
      updateTerminalStatus(view);
      updateComposerConnection();
      flushQueuedComposerInput(view.slug);
    });
    return;
  }
  if (message.type === "output") {
    const sourceSocket = state.stream;
    view.outputSinceSnapshot = true;
    view.liveOutputBytes += (message.data || "").length;
    view.lastOutputAt = Date.now();
    view.term.write(message.data || "", () => {
      if (state.stream !== sourceSocket || !view.serverActive) return;
      view.lastSeq = message.seq;
      streamSend({ type: "ack", session: view.slug, seq: message.seq });
      if (!view.historyActive) view.term.scrollToBottom();
      if (state.keyboardOpen || mobileSessionInputFocused()) syncTerminalBottom(view);
      updateTerminalStatus(view);
    });
    return;
  }
  if (message.type === "flow") {
    view.flowState = message.state === "buffering" ? t("正在稳流") : t("实时");
    updateTerminalStatus(view);
    return;
  }
  if (message.type === "exit") {
    view.inputReady = false;
    view.sessionLatencyMs = null;
    updateTerminalSubtitle();
    updateComposerConnection();
    view.flowState = t("会话已结束");
    view.term.write(t("\r\n\x1b[33m[tmux 会话已结束；终端连接已关闭]\x1b[0m\r\n"));
    updateTerminalStatus(view);
    showToast(t("tmux session 已结束，正在返回总览"));
    void refreshSessions({ quiet: true });
    setTimeout(() => refreshSessions({ quiet: true }), 1500);
    return;
  }
  if (message.type === "error") {
    view.inputReady = false;
    view.sessionLatencyMs = null;
    updateTerminalSubtitle();
    updateComposerConnection();
    view.flowState = t("连接错误");
    updateTerminalStatus(view);
    showToast(message.message || t("终端连接错误"), "error");
  }
}

function updateTerminalStatus(view) {
  if (view.historyActive) {
    const ageSeconds = view.historyFrozenAt
      ? Math.max(0, Math.round((Date.now() - view.historyFrozenAt) / 1000))
      : 0;
    const newOutputBytes = Math.max(0, view.liveOutputBytes - view.historyLiveBaseline);
    const earlierState = view.historyLoadingEarlier
      ? t(" · 加载更早内容…")
      : view.historyEarlierRetrying
        ? t` · 重试加载更早内容（${view.historyEarlierRetryCount}）…`
        : view.historyHasEarlier ? t(" · 顶部继续加载") : t(" · 已到最早");
    view.status.textContent = view.historyOpening
      ? (view.historyRetryCount > 0
        ? t`正在重试加载缓存（${view.historyRetryCount}）… · 回实时`
        : t("正在冻结当前屏幕… · 回实时"))
      : t`缓存 · 冻结 ${ageSeconds}s${newOutputBytes ? ` · +${compactBytes(newOutputBytes)}` : ""}${earlierState} · 回实时`;
    view.status.classList.add("history");
    view.status.hidden = false;
    return;
  }
  const behind = Math.max(0, view.term.buffer.active.baseY - view.term.buffer.active.viewportY);
  view.behind = behind;
  const latency = sessionLatency(view);
  view.status.textContent = behind > 0
    ? t`缓存历史 · 距实时 ${behind} 行`
    : view.flowState === t("实时")
      ? t`${view.historyReady ? t("缓存已就绪") : t("缓存建立中")} · 延迟 ${latency}`
      : t`${view.flowState} · 延迟 ${latency}`;
  view.status.classList.toggle("history", behind > 0);
  view.status.hidden = false;
}

function updateTerminalSubtitle() {
  const sessions = visibleSessions();
  if (!sessions.length) return;
  const latency = sessionLatency(terminalViews.get(state.targetSlug || sessions[0].slug));
  elements.viewSubtitle.textContent = sessions.length === 1
    ? t`延迟 ${latency} · 滚动缓存按需加载 · ${compactPath(sessions[0].path)}`
    : t`延迟 ${latency} · 一条连接 · ${sessions.length} 个 tmux sessions`;
}

const historyRequestTimeoutMs = connectionTimeouts.handshake;

function canPreloadHistory(view) {
  return terminalViews.get(view?.slug) === view
    && state.clientActive && state.streamReady
    && view.serverActive && view.inputReady && view.sessionConnected === true
    && view.visible && !document.hidden
    && !view.historyReady && !view.historyActive && !view.historyOpening;
}

function scheduleHistoryPreload(view, delayMs = 1000) {
  if (!canPreloadHistory(view) || view.historyPromise || view.historyPreloadTimer) return;
  view.historyPreloadTimer = setTimeout(async () => {
    view.historyPreloadTimer = null;
    if (!canPreloadHistory(view) || view.historyPromise) return;
    // Use the cache endpoint: it registers background interest and reuses a
    // captured page, retrying continuously until initial history is ready.
    const controller = new AbortController();
    view.historyPreloadAbort = controller;
    const snapshot = await loadHistoryCache(view, { refresh: false, signal: controller.signal });
    if (view.historyPreloadAbort === controller) view.historyPreloadAbort = null;
    if (snapshot && view.historyReady) {
      view.historyPreloadAttempt = 0;
      updateTerminalStatus(view);
      return;
    }
    if (controller.signal.aborted || !canPreloadHistory(view)) return;
    view.historyPreloadAttempt = (view.historyPreloadAttempt || 0) + 1;
    const retryDelay = historyRetryDelay(view.historyPreloadAttempt, { baseMs: 1000, maxMs: 10000 });
    scheduleHistoryPreload(view, retryDelay);
  }, delayMs);
}

async function loadHistoryCache(view, { refresh = false, signal = null } = {}) {
  if (view.historyPromise) {
    if (!refresh || view.historyPromiseRefresh) return view.historyPromise;
    // Cancel an in-flight background preload so an explicit history open does
    // not wait behind a slow background transfer before starting ?refresh=1.
    view.historyPreloadAbort?.abort();
    await view.historyPromise.catch(() => null);
  }
  if (signal?.aborted) return null;
  view.historyPromiseRefresh = refresh;
  const requestTimer = timeoutSignal(historyRequestTimeoutMs, signal);
  view.historyPromise = pollPendingHistory(
    () => api(`/api/sessions/${view.slug}/history${refresh ? "?refresh=1" : ""}`, { signal: requestTimer.signal }),
    () => api(`/api/sessions/${view.slug}/history`, { signal: requestTimer.signal }),
    { signal: requestTimer.signal, maxWaitMs: 15000 },
  )
    .then((snapshot) => {
      if (requestTimer.signal.aborted) return null;
      if (!snapshot || snapshot.pending || typeof snapshot.content !== "string") throw new Error(t("最新缓存尚未就绪，请稍后重试"));
      if (!refresh && view.historyReady && view.historyCapturedAt === snapshot.capturedAt) {
        view.historyError = null;
        return snapshot;
      }
      view.historyCapturedAt = snapshot.capturedAt;
      view.historyContent = snapshot.content;
      view.historySnapshotId = snapshot.snapshotId;
      view.historyNextBefore = snapshot.nextBefore ?? null;
      view.historyHasEarlier = Boolean(snapshot.hasEarlier && snapshot.nextBefore !== null);
      view.historyReady = false;
      ensureHistoryScrollback(view, snapshot.content);
      view.historyTerm.reset();
      return new Promise((resolve) => {
        view.historyTerm.write(snapshot.content, () => {
          view.historyReady = true;
          view.historyError = null;
          view.historyTerm.scrollToBottom();
          updateTerminalStatus(view);
          resolve(snapshot);
        });
      });
    })
    .catch((error) => {
      if (!signal?.aborted) view.historyError = error.message || `${error}`;
      return null;
    })
    .finally(() => {
      requestTimer.cleanup();
      view.historyPromise = null;
      view.historyPromiseRefresh = false;
    });
  return view.historyPromise;
}

function isNearHistoryTop(view) {
  const readerContent = view.selectionLayer?.classList.contains("native-history-reader")
    ? view.selectionLayer.querySelector("pre")
    : null;
  if (readerContent && !readerContent.hidden) {
    return readerContent.scrollTop <= readerContent.clientHeight * 2;
  }
  const preloadRows = Math.max(8, view.historyTerm.rows * 2);
  return view.historyTerm.buffer.active.viewportY <= preloadRows;
}

function scheduleEarlierHistoryRetry(view, generation) {
  clearTimeout(view.historyEarlierRetryTimer);
  const delay = historyRetryDelay(view.historyEarlierRetryCount || 1, { baseMs: 1000, maxMs: 6000 });
  view.historyEarlierRetryTimer = setTimeout(() => {
    view.historyEarlierRetryTimer = null;
    if (!view.historyActive || view.historyGeneration !== generation || composerHasFocus() || !view.historyHasEarlier) {
      view.historyEarlierRetrying = false;
      updateTerminalStatus(view);
      return;
    }
    if (document.hidden || historyTextSelected(view)) {
      scheduleEarlierHistoryRetry(view, generation);
      return;
    }
    if (isNearHistoryTop(view)) void loadEarlierHistory(view);
    else {
      view.historyEarlierRetrying = false;
      updateTerminalStatus(view);
    }
  }, delay);
}

async function loadEarlierHistory(view) {
  if (historyTextSelected(view)) return;
  if (!view.historyActive || view.historyOpening || view.historyLoadingEarlier || !view.historyHasEarlier || view.historyNextBefore === null || composerHasFocus()) return;
  const generation = view.historyGeneration;
  clearTimeout(view.historyEarlierRetryTimer);
  view.historyEarlierRetryTimer = null;
  view.historyEarlierAbort?.abort();
  const pageAbort = new AbortController();
  view.historyEarlierAbort = pageAbort;
  const pageTimer = timeoutSignal(historyRequestTimeoutMs, pageAbort.signal);
  view.historyLoadingEarlier = true;
  updateTerminalStatus(view);
  const before = view.historyNextBefore;
  let pageAdvanced = false;
  try {
    const page = await api(`/api/sessions/${view.slug}/history?before=${encodeURIComponent(before)}&snapshot=${encodeURIComponent(view.historySnapshotId || "")}`, {
      signal: pageTimer.signal,
    });
    if (page.snapshotId !== view.historySnapshotId) throw new Error("History snapshot changed; return to live and reopen history.");
    // Discard responses from a reading session exited while the request ran.
    if (!view.historyActive || view.historyGeneration !== generation || composerHasFocus() || historyTextSelected(view)) return;
    if (!page?.content || !page.lines) {
      view.historyHasEarlier = false;
      view.historyNextBefore = null;
      view.historyEarlierRetryCount = 0;
      view.historyEarlierRetrying = false;
      return;
    }
    const needsSeparator = view.historyContent && page.content
      && !page.content.endsWith("\n") && !view.historyContent.startsWith("\n");
    const content = `${page.content}${needsSeparator ? "\r\n" : ""}${view.historyContent || ""}`;
    // Never reset the visible terminal. Parse the larger page offscreen, while
    // the reader can keep scrolling the old one, then swap at its latest position.
    const stagingHost = document.createElement("div");
    stagingHost.style.cssText = "position:absolute;inset:0;visibility:hidden;pointer-events:none";
    view.historyHost.append(stagingHost);
    const nextTerm = new Terminal({ ...terminalOptions({ history: true }), cols: view.historyTerm.cols, rows: view.historyTerm.rows });
    const nextFit = new FitAddon();
    const nextSearch = new SearchAddon();
    nextTerm.loadAddon(nextFit);
    nextTerm.loadAddon(nextSearch);
    nextTerm.open(stagingHost);
    let installed = false;
    try {
      ensureHistoryScrollback({ historyTerm: nextTerm }, content);
      await new Promise(resolve => nextTerm.write(content, resolve));
      if (!view.historyActive || view.historyGeneration !== generation || composerHasFocus() || historyTextSelected(view)) return;
      const oldTerm = view.historyTerm;
      const top = oldTerm.buffer.active.viewportY;
      const addedRows = nextTerm.buffer.active.length - oldTerm.buffer.active.length;
      nextTerm.scrollToLine(Math.max(0, top + addedRows));
      view.historyTerm = nextTerm;
      view.historyFit = nextFit;
      view.historySearch = nextSearch;
      view.historyContent = content;
      nextTerm.onScroll(() => updateTerminalStatus(view));
      const oldHost = view.historyRenderHost;
      oldTerm.dispose();
      oldHost?.remove();
      view.historyRenderHost = stagingHost;
      stagingHost.style.cssText = "position:absolute;inset:0";
      installed = true;
      refreshNativeHistory(view);
    } finally {
      if (!installed) { nextTerm.dispose(); stagingHost.remove(); }
    }
    view.historyNextBefore = page.nextBefore ?? null;
    view.historyHasEarlier = Boolean(page.hasEarlier && page.nextBefore !== null);
    pageAdvanced = view.historyNextBefore !== null && view.historyNextBefore > before;
    view.historyEarlierRetryCount = 0;
    view.historyEarlierRetrying = false;
    view.historyError = null;
  } catch (error) {
    if (pageAbort.signal.aborted || !view.historyActive || view.historyGeneration !== generation) return;
    view.historyError = error.message || `${error}`;
    if (isFatalHistoryPageError(error)) {
      view.historyEarlierRetrying = false;
      showToast(t`历史缓存加载失败：${view.historyError}`, "error");
    } else {
      view.historyEarlierRetryCount = (view.historyEarlierRetryCount || 0) + 1;
      view.historyEarlierRetrying = true;
      scheduleEarlierHistoryRetry(view, generation);
    }
  } finally {
    pageTimer.cleanup();
    if (view.historyEarlierAbort === pageAbort) view.historyEarlierAbort = null;
    view.historyLoadingEarlier = false;
    if (view.historyActive && view.historyGeneration === generation) fitTerminal(view);
    updateTerminalStatus(view);
    // Continue a gesture-initiated read if a short page still leaves us near
    // the boundary. Do not chain failed requests or a stale reading session.
    if (pageAdvanced && view.historyGeneration === generation) {
      requestAnimationFrame(() => {
        if (view.historyGeneration === generation) requestEarlierHistory(view);
      });
    }
  }
}

async function openHistoryCache(view, { native = true } = {}) {
  if (composerHasFocus() || !view.visible) return false;
  if (view.historyActive) return view.historyOpenPromise || true;
  const generation = ++view.historyGeneration;
  clearTimeout(view.historyPreloadTimer);
  view.historyPreloadTimer = null;
  view.historyPreloadAbort?.abort();
  view.historyOpenAbort?.abort();
  const openAbort = new AbortController();
  view.historyOpenAbort = openAbort;
  view.historyActive = true;
  view.historyOpening = true;
  view.historyRetryCount = 0;
  view.historyError = null;
  view.historyLayer.setAttribute("aria-busy", "true");
  const waitLabel = view.historyLayer.querySelector(".history-wait");
  if (waitLabel) waitLabel.textContent = t("正在加载最新缓存，请稍候…");
  for (const cancel of view.cancelHistoryGestures) cancel();
  view.historyFrozenAt = Date.now();
  view.historyLiveBaseline = view.liveOutputBytes;
  view.historyLayer.hidden = false;
  updateTerminalStatus(view);

  const openTask = (async () => {
    // Capture tmux when history mode starts and retry continuously until
    // ready, unless the user returns to live mode or leaves the view.
    const snapshot = await retryUntilHistoryReady(
      async () => {
        const loaded = await loadHistoryCache(view, { refresh: true, signal: openAbort.signal });
        return (loaded && view.historyReady) ? loaded : null;
      },
      {
        signal: openAbort.signal,
        shouldContinue: () => view.historyActive && view.historyGeneration === generation && !composerHasFocus() && view.visible,
        isPaused: () => document.hidden,
        baseMs: 800,
        maxMs: 5000,
        onRetry: (attempt) => {
          view.historyRetryCount = attempt;
          if (waitLabel) waitLabel.textContent = t`正在持续加载最新缓存（重试 ${attempt}）…`;
          updateTerminalStatus(view);
        },
      },
    );
    if (view.historyOpenAbort === openAbort) view.historyOpenAbort = null;
    if (!snapshot || !view.historyActive || view.historyGeneration !== generation || composerHasFocus() || !view.visible) {
      if (view.historyActive && view.historyGeneration === generation) returnToLive(view, { focus: false });
      return false;
    }
    view.historyRetryCount = 0;
    view.historyError = null;
    view.historyFrozenAt = snapshot?.capturedAt || Date.now();
    requestAnimationFrame(() => {
      if (!view.historyActive || view.historyGeneration !== generation || composerHasFocus()) return;
      try { view.historyFit.fit(); } catch {}
      view.historyTerm.scrollToBottom();
      view.historyTerm.scrollLines(-4);
      view.historyOpening = false;
      view.historyLayer.removeAttribute("aria-busy");
      if (native && navigator.maxTouchPoints > 0 && window.matchMedia("(max-width: 900px)").matches) {
        showHistorySelection(view, nativeHistoryText(view), { reader: true });
      }
      updateTerminalStatus(view);
    });
    updateTerminalStatus(view);
    return true;
  })().finally(() => {
    if (view.historyOpenPromise === openTask) view.historyOpenPromise = null;
  });
  view.historyOpenPromise = openTask;
  return openTask;
}

function returnToLive(view, { focus = true } = {}) {
  closeHistorySelection(view);
  for (const cancel of view.cancelHistoryGestures) cancel();
  view.historyGeneration += 1;
  view.historyOpenAbort?.abort();
  view.historyOpenAbort = null;
  view.historyEarlierAbort?.abort();
  view.historyEarlierAbort = null;
  clearTimeout(view.historyEarlierRetryTimer);
  view.historyEarlierRetryTimer = null;
  view.historyRetryCount = 0;
  view.historyEarlierRetryCount = 0;
  view.historyEarlierRetrying = false;
  if (!view.historyActive) {
    view.term.scrollToBottom();
    updateTerminalStatus(view);
    return;
  }
  view.historyActive = false;
  view.historyOpening = false;
  view.historyLayer.hidden = true;
  view.historyLayer.removeAttribute("aria-busy");
  view.term.scrollToBottom();
  if (focus) view.term.focus();
  updateTerminalStatus(view);
  if (view.visible && !view.historyReady) scheduleHistoryPreload(view, 300);
}

function composerHasFocus() {
  return elements.composer.contains(document.activeElement);
}

// Start pagination from reading gestures, with continuation after a successful
// page. Never start it from xterm reset/write/fit scroll events.
function requestEarlierHistory(view) {
  const preloadRows = Math.max(8, view.historyTerm.rows * 2);
  if (view.historyTerm.buffer.active.viewportY <= preloadRows) loadEarlierHistory(view);
}

function installTouchScroller(view, host, getTerminal, { openHistoryOnUp = false } = {}) {
  let gesture = null;
  let momentum = 0;
  const cancelPositionRestore = () => {
    if (view.historyPositionFrame) cancelAnimationFrame(view.historyPositionFrame);
    view.historyPositionFrame = null;
  };
  for (const name of ["wheel", "pointerdown", "keydown", "touchmove"]) {
    host.addEventListener(name, cancelPositionRestore, { capture: true, passive: true });
  }
  const stopMomentum = () => {
    if (momentum) cancelAnimationFrame(momentum);
    momentum = 0;
  };
  const cancelGesture = () => { gesture = null; stopMomentum(); };
  view.cancelHistoryGestures.push(cancelGesture);
  host.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch") return;
    if (composerHasFocus()) document.activeElement.blur();
    stopMomentum();
    gesture = { id: event.pointerId, y: event.clientY, lastY: event.clientY, lastAt: performance.now(), velocity: 0, carried: 0 };
  }, { capture: true });
  host.addEventListener("pointermove", (event) => {
    if (view.historyOpening) { event.preventDefault(); cancelGesture(); return; }
    if (!gesture || event.pointerId !== gesture.id) return;
    const now = performance.now();
    const delta = event.clientY - gesture.lastY;
    if (Math.abs(event.clientY - gesture.y) > 5) {
      event.preventDefault();
      if (openHistoryOnUp && !view.historyActive && delta > 0) {
        openHistoryCache(view);
        if (!gesture) return;
        gesture.lastY = event.clientY;
        gesture.lastAt = now;
        gesture.velocity = 0;
        gesture.carried = 0;
        return;
      }
      const terminal = getTerminal();
      const cellHeight = Math.max(12, host.clientHeight / Math.max(1, terminal.rows));
      gesture.carried += delta / cellHeight;
      const lines = Math.trunc(gesture.carried);
      if (lines) {
        terminal.scrollLines(-lines);
        if (lines > 0) requestEarlierHistory(view);
        gesture.carried -= lines;
      }
      gesture.velocity = delta / Math.max(8, now - gesture.lastAt);
    }
    gesture.lastY = event.clientY;
    gesture.lastAt = now;
  }, { passive: false, capture: true });
  const finish = (event) => {
    if (!gesture || event.pointerId !== gesture.id) return;
    let velocity = gesture.velocity;
    gesture = null;
    const step = () => {
      if (!view.visible || !view.historyActive || view.historyOpening || composerHasFocus()) { cancelGesture(); return; }
      velocity *= 0.92;
      if (Math.abs(velocity) < 0.015) {
        momentum = 0;
        return;
      }
      const terminal = getTerminal();
      const cellHeight = Math.max(12, host.clientHeight / Math.max(1, terminal.rows));
      cancelPositionRestore();
      terminal.scrollLines(Math.round((-velocity * 16) / cellHeight) || (velocity > 0 ? -1 : 1));
      if (velocity > 0) requestEarlierHistory(view);
      momentum = requestAnimationFrame(step);
    };
    if (Math.abs(velocity) > 0.05) momentum = requestAnimationFrame(step);
  };
  host.addEventListener("pointerup", finish, { capture: true });
  host.addEventListener("pointercancel", cancelGesture, { capture: true });
  host.addEventListener("wheel", (event) => {
    if (event.deltaY < 0 && view.historyActive) requestAnimationFrame(() => requestEarlierHistory(view));
  }, { passive: true });
  host.addEventListener("pointermove", (event) => {
    if (event.pointerType === "mouse" && event.buttons && view.historyActive) {
      requestAnimationFrame(() => requestEarlierHistory(view));
    }
  }, { passive: true });
  host.addEventListener("keydown", (event) => {
    if (["ArrowUp", "PageUp", "Home"].includes(event.key) && view.historyActive) {
      requestAnimationFrame(() => requestEarlierHistory(view));
    }
  });
  if (openHistoryOnUp) {
    host.addEventListener("wheel", (event) => {
      if (event.deltaY < 0 && !view.historyActive) {
        event.preventDefault();
        if (composerHasFocus()) document.activeElement.blur();
        openHistoryCache(view);
      }
    }, { passive: false, capture: true });
  }
}

function ensureTerminalView(session) {
  let view = terminalViews.get(session.slug);
  if (view) {
    view.name.textContent = sessionLabel(session);
    view.name.title = t`原名：${session.name}`;
    view.path.textContent = compactPath(activeWindow(session)?.path || session.path);
    return view;
  }
  const panel = document.createElement("article");
  panel.className = "terminal-panel";
  panel.dataset.terminalPanel = session.slug;
  panel.hidden = true;
  panel.innerHTML = t`
    <header class="terminal-panel-heading">
      <strong data-terminal-name title="原名：${escapeHtml(session.name)}">${escapeHtml(sessionLabel(session))}</strong>
      <span data-terminal-path>${escapeHtml(compactPath(activeWindow(session)?.path || session.path))}</span>
      <span class="terminal-panel-spacer"></span>
      <button type="button" class="terminal-copy" title="打开纯文本，选择并复制">复制</button>
      <button type="button" class="terminal-search" title="查找当前缓存">查找</button>
      <button type="button" class="terminal-close-session" title="结束这个 tmux session">关闭</button>
    </header>
    <div class="xterm-host" data-xterm-host></div>
    <section class="xterm-history-layer" data-history-layer hidden>
      <div class="xterm-history-host" data-history-host></div>
      <div class="history-wait" role="status">正在加载最新缓存，请稍候…</div>
    </section>
    <button type="button" class="terminal-history-status" hidden>实时</button>`;
  elements.terminalGrid.append(panel);
  const host = panel.querySelector("[data-xterm-host]");
  const historyLayer = panel.querySelector("[data-history-layer]");
  const historyHost = panel.querySelector("[data-history-host]");
  for (const type of ["wheel", "touchmove", "pointerdown", "keydown"]) {
    historyLayer.addEventListener(type, (event) => {
      if (!view.historyOpening) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, { capture: true, passive: false });
  }
  const fit = new FitAddon();
  const search = new SearchAddon();
  const historyFit = new FitAddon();
  const historySearch = new SearchAddon();
  const historyTerm = new Terminal(terminalOptions({ history: true }));
  const term = new Terminal(terminalOptions());
  term.loadAddon(fit);
  term.loadAddon(search);
  term.loadAddon(new WebLinksAddon());
  term.open(host);
  historyTerm.loadAddon(historyFit);
  historyTerm.loadAddon(historySearch);
  historyTerm.open(historyHost);
  view = {
    slug: session.slug, panel, host, fit, search, term,
    historyLayer, historyHost, historyFit, historySearch, historyTerm,
    name: panel.querySelector("[data-terminal-name]"),
    path: panel.querySelector("[data-terminal-path]"),
    status: panel.querySelector(".terminal-history-status"),
    visible: false, serverActive: false, lastVisibleAt: Date.now(), lastSeq: 0,
    flowState: t("连接中"), behind: 0, fitTimer: null,
    historyActive: false, historyOpening: false, historyReady: false, historyPromise: null,
    historyGeneration: 0, cancelHistoryGestures: [],
    historyCapturedAt: null, historyFrozenAt: null, historyError: null,
    historyContent: "", historyNextBefore: null, historyHasEarlier: false, historyLoadingEarlier: false,
    liveOutputBytes: 0, lastOutputAt: 0, lastKeyboardLift: 0, lastSentCols: 0, lastSentRows: 0,
    lastSnapshotData: null, lastSnapshotCols: 0, lastSnapshotRows: 0, outputSinceSnapshot: false,
    historyLiveBaseline: 0, inputReady: false,
  };
  terminalViews.set(session.slug, view);
  for (const eventName of ["pointerdown", "focusin"]) {
    panel.addEventListener(eventName, () => setInputTarget(view.slug));
  }
  // Only accept terminal copy requests following interaction with this screen.
  for (const eventName of ["pointerdown", "pointerup", "keydown"]) {
    host.addEventListener(eventName, () => { view.lastClipboardActionAt = Date.now(); }, { capture: true });
  }
  host.addEventListener("pointermove", (event) => {
    if (event.buttons) view.lastClipboardActionAt = Date.now();
  }, { passive: true });
  host.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.pointerType !== "mouse" || event.altKey || event.shiftKey
      || view.historyActive || term.modes.mouseTrackingMode === "none") return;
    tmuxCopyGesture = { view, pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
  }, { capture: true });
  term.onData((data) => {
    if (isTerminalProtocolReply(data)) return;
    state.lastActivityAt = Date.now();
    touchLocalSessionActivity(view.slug);
    if (!streamSend({ type: "input", session: view.slug, data })) showToast(t("终端正在重连，请稍后重试"), "error");
  });
  term.onBinary((data) => {
    touchLocalSessionActivity(view.slug);
    if (!streamSend({ type: "input", session: view.slug, data: btoa(data), encoding: "base64" })) {
      showToast(t("终端正在重连，请稍后重试"), "error");
    }
  });
  term.onResize(({ cols, rows }) => {
    term.options.scrollback = Math.max(200, rows * 9);
    if (view.serverActive && (cols !== view.lastSentCols || rows !== view.lastSentRows)) {
      view.lastSentCols = cols;
      view.lastSentRows = rows;
      streamSend({ type: "resize", session: view.slug, cols, rows });
    }
  });
  term.onScroll(() => updateTerminalStatus(view));
  term.onRender(() => {
    if (state.keyboardOpen || mobileSessionInputFocused()) syncTerminalBottom(view);
  });
  view.status.addEventListener("click", () => {
    if (view.historyActive) returnToLive(view);
    else {
      if (composerHasFocus()) document.activeElement.blur();
      openHistoryCache(view);
    }
  });
  term.attachCustomWheelEventHandler((event) => {
    if (event.deltaY < 0 && !view.historyActive) {
      if (composerHasFocus()) document.activeElement.blur();
      openHistoryCache(view);
      return false;
    }
    return true;
  });
  panel.querySelector(".terminal-search").addEventListener("click", () => {
    const needle = prompt(t("查找当前终端缓存中的文字："));
    if (needle) (view.historyActive ? view.historySearch : search).findNext(needle, {
      incremental: true,
      decorations: { matchBackground: "#705d19", activeMatchBackground: "#4a8067" },
    });
  });
  panel.querySelector(".terminal-close-session").addEventListener("click", () => closeSession(session.slug));
  panel.querySelector(".terminal-copy").addEventListener("click", () => openCopyText(view.slug));
  historyTerm.onScroll(() => {
    updateTerminalStatus(view);
  });
  const resizeObserver = new ResizeObserver(() => {
    if (!view.visible) return;
    clearTimeout(view.fitTimer);
    view.fitTimer = setTimeout(() => fitTerminal(view), 50);
  });
  resizeObserver.observe(host);
  resizeObserver.observe(historyHost);
  view.resizeObserver = resizeObserver;
  installTouchScroller(view, host, () => view.historyActive ? view.historyTerm : term, { openHistoryOnUp: true });
  installTouchScroller(view, historyHost, () => view.historyTerm);
  // Defer background history transfer until the live first screen is usable.
  return view;
}

function mobileSessionInputFocused() {
  return navigator.maxTouchPoints > 0 && (composerHasFocus()
    || document.activeElement?.matches(".xterm-host textarea"));
}

function syncTerminalBottom(view) {
  const terminal = view.term.element;
  const screen = terminal?.querySelector(".xterm-screen");
  if (!terminal || !screen || !view.visible) return;
  const padding = getComputedStyle(view.host);
  const available = Math.max(0, view.host.clientHeight
    - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom));
  const availableWidth = Math.max(0, view.host.clientWidth
    - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight));
  const keyboardInput = state.keyboardOpen || mobileSessionInputFocused();
  // Fit the existing columns using xterm's own font metrics, not CSS scale:
  // xterm's mouse/selection coordinates do not compensate for a CSS transform.
  // The input and footer remain in one grid; no PTY resize or line reflow.
  if (keyboardInput && screen.offsetWidth > 0 && availableWidth > 0) {
    view.keyboardFont ??= { size: view.term.options.fontSize, width: screen.offsetWidth };
    const fontSize = Math.max(1, Math.min(view.keyboardFont.size,
      Math.floor(view.keyboardFont.size * availableWidth / view.keyboardFont.width)));
    if (view.term.options.fontSize !== fontSize) view.term.options.fontSize = fontSize;
  } else if (!keyboardInput && view.keyboardFont) {
    view.term.options.fontSize = view.keyboardFont.size;
    view.keyboardFont = null;
  }
  const screenHeight = screen.offsetHeight;
  let lift = 0;
  if (keyboardInput) {
    const buffer = view.term.buffer.active;
    const rowHeight = screenHeight / view.term.rows;
    const cursorRow = Math.max(0, Math.min(view.term.rows - 1,
      buffer.baseY + buffer.cursorY - buffer.viewportY));
    let lastContentRow = cursorRow;
    for (let row = view.term.rows - 1; row > cursorRow; row--) {
      if (buffer.getLine(buffer.viewportY + row)?.translateToString(true).trim()) {
        lastContentRow = row;
        break;
      }
    }
    // Anchor occupied rows, not the unused bottom of a sparse terminal. TUIs
    // such as agy may park the protocol cursor at row 0 while rendering their
    // actual input/footer below it; that cursor must not veto the bottom lift.
    lift = Math.max(0, Math.min(screenHeight - available,
      (lastContentRow + 1) * rowHeight - available));
    // Briefly tolerate split clear/redraw chunks, but never extend the hold
    // with each new output. Otherwise streaming TUIs can remain clipped at an
    // obsolete offset indefinitely. A timer also releases a final clear chunk.
    const now = Date.now();
    if (lift < (view.lastKeyboardLift || 0) && now - (view.lastOutputAt || 0) < 180) {
      view.keyboardLiftDeadline ??= now + 180;
      if (now < view.keyboardLiftDeadline) {
        if (!view.keyboardLiftTimer) {
          view.keyboardLiftTimer = setTimeout(() => {
            view.keyboardLiftTimer = null;
            syncTerminalBottom(view);
          }, view.keyboardLiftDeadline - now + 1);
        }
        lift = Math.max(0, Math.min(screenHeight - available, view.lastKeyboardLift));
      } else {
        view.lastKeyboardLift = lift;
        view.keyboardLiftDeadline = null;
        clearTimeout(view.keyboardLiftTimer);
        view.keyboardLiftTimer = null;
      }
    } else {
      view.lastKeyboardLift = lift;
      view.keyboardLiftDeadline = null;
      clearTimeout(view.keyboardLiftTimer);
      view.keyboardLiftTimer = null;
    }
  } else {
    view.lastKeyboardLift = 0;
    view.keyboardLiftDeadline = null;
    clearTimeout(view.keyboardLiftTimer);
    view.keyboardLiftTimer = null;
  }
  // Preserve the PTY's rows/columns, but clip the TOP of its rendered screen.
  // Moving the xterm root also keeps its cursor, IME textarea and hit targets
  // in the same coordinate system. The composer retains its own grid row.
  terminal.style.height = lift ? `${screenHeight}px` : "";
  terminal.style.transform = lift ? `translateY(-${lift}px)` : "";
}

function fitTerminal(view) {
  if (!view.visible || view.panel.hidden || !view.host.clientWidth || !view.host.clientHeight) return;
  // All fit paths (including ResizeObserver and pending timers) pass here.
  // The keyboard clips the viewport; it must not resize/reflow the tmux pane.
  if (state.keyboardOpen || mobileSessionInputFocused()) {
    syncTerminalBottom(view);
    return;
  }
  try {
    syncTerminalBottom(view);
    view.fit.fit();
    syncTerminalBottom(view);
    if (view.historyActive && !view.historyLoadingEarlier && !view.selectionLayer?.classList.contains("native-history-reader")) {
      const terminal = view.historyTerm;
      // Anchor the logical line, not distance from the changing bottom. Reflow
      // can change wrapped row counts when Safari's viewport changes size.
      const buffer = terminal.buffer.active;
      let logicalLine = 0, wrappedRow = 0;
      for (let i = 1; i <= buffer.viewportY; i++) {
        if (buffer.getLine(i)?.isWrapped) wrappedRow++;
        else { logicalLine++; wrappedRow = 0; }
      }
      view.historyFit.fit();
      let row = 0, logical = 0;
      while (row + 1 < buffer.length && logical < logicalLine) {
        row++;
        if (!buffer.getLine(row)?.isWrapped) logical++;
      }
      while (wrappedRow-- > 0 && buffer.getLine(row + 1)?.isWrapped) row++;
      terminal.scrollToLine(row);
      // xterm synchronizes its DOM viewport on the next frame after resize;
      // restore after that pass too, otherwise the old scrollTop wins.
      if (view.historyPositionFrame) cancelAnimationFrame(view.historyPositionFrame);
      const generation = view.historyGeneration;
      view.historyPositionFrame = requestAnimationFrame(() => {
        view.historyPositionFrame = null;
        if (view.historyActive && view.historyGeneration === generation && view.historyTerm === terminal) terminal.scrollToLine(row);
      });
    }
    if (view.serverActive && (view.term.cols !== view.lastSentCols || view.term.rows !== view.lastSentRows)) {
      view.lastSentCols = view.term.cols;
      view.lastSentRows = view.term.rows;
      streamSend({ type: "resize", session: view.slug, cols: view.term.cols, rows: view.term.rows });
    }
  } catch {}
}

let viewportFitTimer = null;
let composerFitTimer = null;
let keyboardViewportFrame = null;

function followKeyboardViewport() {
  if (keyboardViewportFrame !== null) cancelAnimationFrame(keyboardViewportFrame);
  let lastGeometry = "";
  let blurredAt = null;
  const root = document.documentElement;
  let currentShift = parseFloat(root.style.getPropertyValue("--app-keyboard-shift")) || 0;
  const tick = () => {
    const focused = mobileSessionInputFocused();
    if (focused) blurredAt = null;
    else blurredAt ??= performance.now();
    const viewport = window.visualViewport;
    const geometry = [viewport?.width, viewport?.height, viewport?.offsetTop, viewport?.offsetLeft, window.innerHeight].join(":");
    if (geometry !== lastGeometry) {
      lastGeometry = geometry;
      syncVisualViewport();
    }
    // Reconstruct the uncorrected composer bottom from currentShift instead of
    // removing and re-adding --app-keyboard-shift on every 60fps animation frame.
    const bottom = (viewport?.offsetTop || 0) + (viewport?.height || window.innerHeight);
    const rect = elements.composer.getBoundingClientRect();
    const uncorrectedBottom = rect.bottom + currentShift;
    const shift = !elements.composer.hidden && rect.height > 0
      ? Math.max(0, Math.round(uncorrectedBottom - bottom)) : 0;
    if (shift <= 1 && currentShift !== 0) {
      root.style.removeProperty("--app-keyboard-shift");
      currentShift = 0;
    } else if (shift > 1 && Math.abs(shift - currentShift) > 1) {
      root.style.setProperty("--app-keyboard-shift", `${shift}px`);
      currentShift = shift;
    }
    if (!focused && performance.now() - blurredAt > 800) {
      root.style.removeProperty("--app-keyboard-shift");
      keyboardViewportFrame = null;
      return;
    }
    keyboardViewportFrame = requestAnimationFrame(tick);
  };
  keyboardViewportFrame = requestAnimationFrame(tick);
}

function refitVisibleTerminals() {
  for (const view of terminalViews.values()) if (view.visible) fitTerminal(view);
}

function syncComposerLayout({ fit = true } = {}) {
  // CSS grid reserves input space synchronously; only the terminals need refit.
  requestAnimationFrame(() => {
    for (const view of terminalViews.values()) syncTerminalBottom(view);
  });
  if (!fit) return;
  requestAnimationFrame(refitVisibleTerminals);
  clearTimeout(composerFitTimer);
  composerFitTimer = setTimeout(refitVisibleTerminals, 80);
}

function syncVisualViewport() {
  const viewport = window.visualViewport;
  const measuredWidth = Math.max(1, Math.round(viewport?.width || window.innerWidth));
  const height = Math.max(1, Math.round(viewport?.height || window.innerHeight));
  const previousHeight = state.viewportHeight || height;
  const widthChanged = state.viewportWidth !== null && Math.abs(measuredWidth - state.viewportWidth) > 2;
  if (state.keyboardBaseHeight === null || widthChanged || (!state.keyboardOpen && height > state.keyboardBaseHeight)) {
    state.keyboardBaseHeight = height;
  }
  const baseHeight = state.keyboardBaseHeight || previousHeight;
  const keyboardOpening = !widthChanged && (height < previousHeight - 60 || height < baseHeight - 80);
  const keyboardClosing = state.keyboardOpen && !keyboardOpening
    && (height > previousHeight + 60 || height >= baseHeight - 40);
  // iOS may report a narrower visual viewport while the keyboard is visible.
  // Keep the layout width stable; only an actual browser/orientation resize may
  // establish a new width.
  if (state.viewportWidth === null || widthChanged || !state.keyboardOpen) {
    state.viewportWidth = measuredWidth;
  }
  state.keyboardOpen = keyboardOpening || (state.keyboardOpen && !keyboardClosing);
  if (!state.keyboardOpen) state.keyboardBaseHeight = Math.max(state.keyboardBaseHeight || 0, height);
  if (!state.keyboardOpen && !composerHasFocus()) document.documentElement.style.removeProperty("--app-keyboard-shift");
  state.viewportHeight = height;
  document.documentElement.style.setProperty("--app-viewport-width", `${state.viewportWidth}px`);
  document.documentElement.style.setProperty("--app-viewport-height", `${height}px`);
  document.documentElement.style.setProperty("--app-viewport-top", `${Math.max(0, Math.round(viewport?.offsetTop || 0))}px`);
  document.documentElement.style.setProperty("--app-viewport-left", `${Math.max(0, Math.round(viewport?.offsetLeft || 0))}px`);
  // Safari can emit several visualViewport events while its address bar moves.
  // Wait for the viewport to settle so tmux receives one final resize.
  clearTimeout(viewportFitTimer);
  if (state.keyboardOpen && !keyboardClosing) {
    // Let CSS move the bottom composer into the visible viewport. Do not fit
    // xterm or send tmux a new size while the keyboard is animating.
    syncComposerLayout({ fit: false });
    return;
  }
  viewportFitTimer = setTimeout(() => {
    state.keyboardOpen = false;
    syncComposerLayout();
    refitVisibleTerminals();
  }, 180);
}

function activateTerminalView(session) {
  const view = ensureTerminalView(session);
  view.visible = true;
  view.lastVisibleAt = Date.now();
  view.panel.hidden = false;
  requestAnimationFrame(() => {
    if (!view.visible) return;
    fitTerminal(view);
    if (!view.serverActive && state.streamReady) {
      autoConnectionProgress(2, t`正在打开 ${sessionLabel(session)}，只同步当前屏幕。`);
      view.inputReady = false;
      view.sessionPongAt = 0;
      view.sessionProbeAt = 0;
      view.sessionCheckStartedAt = 0;
      view.sessionLatencyMs = null;
      view.sessionConnected = null;
      view.serverActive = true;
      view.subscriptionStartedAt = Date.now();
      view.lastSentCols = view.term.cols;
      view.lastSentRows = view.term.rows;
      streamSend({ type: "subscribe", session: view.slug, cols: view.term.cols, rows: view.term.rows });
    } else if (view.serverActive && view.inputReady && view.sessionConnected === true && !view.historyReady) {
      scheduleHistoryPreload(view, 300);
    }
  });
  return view;
}

function deactivateTerminalView(view) {
  tmuxClipboard.cancel(view.slug);
  if (tmuxCopyGesture?.view === view) tmuxCopyGesture = null;
  if (!view.visible) return;
  view.visible = false;
  returnToLive(view, { focus: false });
  view.lastVisibleAt = Date.now();
  view.panel.hidden = true;
  if (view.serverActive) streamSend({ type: "active", session: view.slug, active: false });
  view.serverActive = false;
  view.lastSentCols = 0;
  view.lastSentRows = 0;
}

function visibleSessions() {
  if (state.mode === "focus") return [getSession(state.activeSlug)].filter(Boolean);
  if (state.mode === "multi") return state.multiOpen.map(getSession).filter(Boolean);
  return [];
}

function syncVisibleTerminals() {
  const sessions = visibleSessions();
  const visible = new Set(sessions.map((session) => session.slug));
  for (const view of terminalViews.values()) {
    if (!visible.has(view.slug)) deactivateTerminalView(view);
  }
  if (!state.idleSuspended) sessions.forEach(activateTerminalView);
}

function renderSessionList() {
  const query = state.search.toLowerCase();
  const filtered = state.sessions.filter((session) => `${sessionLabel(session)} ${session.name} ${session.path}`.toLowerCase().includes(query));
  elements.sessionList.innerHTML = filtered.length ? filtered.map((session) => {
    const status = sessionStatus(session);
    const active = state.mode === "multi"
      ? state.targetSlug === session.slug
      : state.activeSlug === session.slug;
    return t`<div class="session-list-row"><button class="session-item ${active ? "active" : ""}" data-open-session="${session.slug}" title="原名：${escapeHtml(session.name)}">
      <span class="status-dot ${status.className}"></span><span class="session-copy"><strong>${escapeHtml(sessionLabel(session))}</strong>
      <small>${escapeHtml(compactPath(session.path))}</small></span><span class="session-badge">${session.windows}W</span></button>
      <button class="session-label-edit" data-edit-label="${session.slug}" title="修改显示名称" aria-label="修改 ${escapeHtml(sessionLabel(session))} 的显示名称">✎</button></div>`;
  }).join("") : `<div class="session-list-empty">${state.sessions.length ? t("没有匹配的会话") : t("还没有 tmux session")}</div>`;
  requestAnimationFrame(syncSessionScrollbar);
}

function sessionScrollGeometry() {
  const list = elements.sessionList;
  const track = elements.sessionScrollbar;
  const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
  const trackHeight = Math.max(0, track.clientHeight);
  const thumbHeight = Math.min(trackHeight, Math.max(34, Math.round(trackHeight * list.clientHeight / Math.max(1, list.scrollHeight))));
  const thumbTravel = Math.max(0, trackHeight - thumbHeight);
  return { maxScroll, trackHeight, thumbHeight, thumbTravel };
}

function syncSessionScrollbar() {
  const list = elements.sessionList;
  const track = elements.sessionScrollbar;
  const thumb = elements.sessionScrollbarThumb;
  const scrollable = list.scrollHeight - list.clientHeight > 1;
  track.hidden = !scrollable;
  if (!scrollable) return;

  const geometry = sessionScrollGeometry();
  const thumbTop = geometry.maxScroll
    ? Math.round((list.scrollTop / geometry.maxScroll) * geometry.thumbTravel)
    : 0;
  thumb.style.height = `${geometry.thumbHeight}px`;
  thumb.style.transform = `translateY(${thumbTop}px)`;
  track.setAttribute("aria-valuemax", String(Math.round(geometry.maxScroll)));
  track.setAttribute("aria-valuenow", String(Math.round(list.scrollTop)));
}

let sessionScrollDrag = null;

function moveSessionScrollbar(clientY, thumbOffset) {
  const trackRect = elements.sessionScrollbar.getBoundingClientRect();
  const geometry = sessionScrollGeometry();
  if (!geometry.maxScroll || !geometry.thumbTravel) return;
  const thumbTop = Math.max(0, Math.min(geometry.thumbTravel, clientY - trackRect.top - thumbOffset));
  elements.sessionList.scrollTop = (thumbTop / geometry.thumbTravel) * geometry.maxScroll;
}

function stopSessionScrollbarDrag(pointerId) {
  if (!sessionScrollDrag || (pointerId != null && pointerId !== sessionScrollDrag.pointerId)) return;
  try { elements.sessionScrollbar.releasePointerCapture(sessionScrollDrag.pointerId); } catch {}
  sessionScrollDrag = null;
  elements.sessionScrollbar.classList.remove("dragging");
}

function renderOverview() {
  elements.sessionCount.textContent = state.sessions.length;
  elements.emptyView.hidden = state.sessions.length > 0;
  elements.overviewView.hidden = state.sessions.length === 0 || state.mode !== "overview";
  elements.sessionGrid.innerHTML = state.sessions.map((session) => {
    const status = sessionStatus(session);
    const window = activeWindow(session);
    const selected = state.multiSelection.has(session.slug);
    return t`<article class="session-card ${selected ? "selected" : ""}">
      <div class="session-card-top"><div><span class="status-line"><i class="status-dot ${status.className}"></i>${status.label}</span>
      <h3 title="原名：${escapeHtml(session.name)}">${escapeHtml(sessionLabel(session))}</h3></div><label class="multi-check" title="加入多窗"><input type="checkbox" data-multi-select="${session.slug}" ${selected ? "checked" : ""}></label></div>
      <p class="session-path" title="${escapeHtml(session.path)}">${escapeHtml(compactPath(session.path))}</p>
      <div class="session-meta"><span>${escapeHtml(window?.name || "shell")}</span><span>${session.windows} windows</span><span>${relativeTime(session.activity)}</span></div>
      <div class="session-card-actions"><button class="primary-button" data-open-session="${session.slug}">打开终端</button>
      <button class="quiet-button" data-add-window="${session.slug}">＋ Window</button>
      <button class="quiet-button" data-edit-label="${session.slug}">备注名</button>
      <button class="quiet-button session-close-button" data-close-session="${session.slug}">关闭</button></div></article>`;
  }).join("");
  updateMultiHint();
}

function renderWindowStrip(sessions) {
  if (sessions.length !== 1) {
    elements.windowStrip.innerHTML = t`<span class="window-pill active">多窗模式 · ${sessions.length} sessions</span>`;
    return;
  }
  const session = sessions[0];
  elements.windowStrip.innerHTML = session.windowList.map((window) =>
    `<button class="window-pill ${window.active ? "active" : ""}" data-window-index="${window.index}" data-session-slug="${session.slug}">${window.index}: ${escapeHtml(window.name)}</button>`,
  ).join("");
}

function renderTerminal() {
  const sessions = visibleSessions();
  elements.terminalView.hidden = !sessions.length;
  elements.overviewView.hidden = true;
  elements.emptyView.hidden = true;
  elements.terminalGrid.classList.toggle("multi", sessions.length > 1);
  renderWindowStrip(sessions);
  if (!sessions.length) return showOverview();
  if (!sessions.some((session) => session.slug === state.targetSlug)) setInputTarget(sessions[0].slug);
  else if (state.inputDraftSlug !== state.targetSlug) setInputTarget(state.targetSlug);
  elements.composer.hidden = false;
  document.querySelector(".main-area").classList.add("terminal-active");
  setComposer(true);
  // Reserve the composer before creating/subscribing xterm. Otherwise the first
  // fit uses the full screen and a second fit shrinks tmux by several rows.
  syncComposerLayout();
  syncVisibleTerminals();
  elements.newWindowButton.disabled = sessions.length !== 1;
  elements.openTerminalTab.disabled = sessions.length !== 1;
  elements.openCopyText.hidden = false;
  if (sessions.length === 1) {
    elements.viewTitle.textContent = sessionLabel(sessions[0]);
  } else {
    elements.viewTitle.textContent = t("多窗终端");
  }
  updateTerminalSubtitle();
  renderSessionList();
}

function syncTerminalMetadata(sessions) {
  renderWindowStrip(sessions);
  for (const session of sessions) {
    const view = terminalViews.get(session.slug);
    if (!view) continue;
    view.name.textContent = sessionLabel(session);
    view.name.title = t`原名：${session.name}`;
    view.path.textContent = compactPath(activeWindow(session)?.path || session.path);
  }
  elements.newWindowButton.disabled = sessions.length !== 1;
  elements.openTerminalTab.disabled = sessions.length !== 1;
  elements.openCopyText.hidden = false;
  if (sessions.length === 1) {
    elements.viewTitle.textContent = sessionLabel(sessions[0]);
  } else {
    elements.viewTitle.textContent = t("多窗终端");
  }
  updateTerminalSubtitle();
  updateComposerConnection();
  renderSessionList();
}

function showOverview({ refresh = true } = {}) {
  flushInputDraft();
  state.mode = "overview";
  state.activeSlug = null;
  elements.terminalView.hidden = true;
  elements.composer.hidden = true;
  document.querySelector(".main-area").classList.remove("terminal-active");
  setComposer(false);
  for (const view of terminalViews.values()) deactivateTerminalView(view);
  elements.viewTitle.textContent = "Sessions";
  elements.viewSubtitle.textContent = t("全部 tmux 工作区");
  elements.newWindowButton.disabled = true;
  elements.openTerminalTab.disabled = true;
  elements.openCopyText.hidden = true;
  renderSessionList();
  renderOverview();
  if (refresh) {
    elements.sessionList.scrollTop = 0;
    if (state.clientActive) void refreshSessions({ quiet: true });
  }
}

function openSession(slug, { refresh = true } = {}) {
  if (!getSession(slug)) return;
  try { (isStandaloneApp() ? localStorage : sessionStorage).setItem("codex-terminal-last-session", slug); } catch {}
  touchLocalSessionActivity(slug);
  state.mode = "focus";
  state.activeSlug = slug;
  setInputTarget(slug);
  renderTerminal();
  closeSidebar();
  if (refresh) void refreshSessions({ quiet: true });
}

function openMulti(slugs) {
  const valid = [...new Set(slugs)].filter(getSession).slice(0, 4);
  if (!valid.length) return;
  state.mode = "multi";
  state.multiOpen = valid;
  state.activeSlug = null;
  setInputTarget(valid[0]);
  renderTerminal();
  closeSidebar();
  void refreshSessions({ quiet: true });
}

let refreshSessionsPromise = null;
let refreshSessionsQueued = false;
let refreshSessionsQuiet = true;

async function refreshSessions({ quiet = false } = {}) {
  if (!state.clientActive) return;
  if (!quiet) refreshSessionsQuiet = false;
  if (refreshSessionsPromise) {
    refreshSessionsQueued = true;
    return refreshSessionsPromise;
  }
  refreshSessionsPromise = (async () => {
    do {
      refreshSessionsQueued = false;
      const currentQuiet = refreshSessionsQuiet;
      refreshSessionsQuiet = true;
      try {
        const previousVisible = visibleSessions().map((session) => session.slug).join(",");
        const data = await api("/api/sessions", { signal: AbortSignal.timeout(15000) });
        if (!Array.isArray(data?.sessions)) throw new Error(t("会话列表数据无效"));
        state.sessions = data.sessions;
        if (typeof data.defaultCwd === "string") state.defaultCwd = data.defaultCwd;
        const valid = new Set(state.sessions.map((session) => session.slug));
        state.multiSelection = new Set([...state.multiSelection].filter((slug) => valid.has(slug)));
        state.multiOpen = state.multiOpen.filter((slug) => valid.has(slug));
        if (state.activeSlug && !valid.has(state.activeSlug)) {
          showOverview({ refresh: false });
        } else if (state.mode === "overview") {
          renderSessionList();
          renderOverview();
        } else {
          const nextSessions = visibleSessions();
          const nextVisible = nextSessions.map((session) => session.slug).join(",");
          if (!nextSessions.length) {
            showOverview({ refresh: false });
          } else if (previousVisible === nextVisible && nextSessions.every((session) => terminalViews.get(session.slug)?.visible)) {
            syncTerminalMetadata(nextSessions);
          } else {
            renderTerminal();
          }
        }
        elements.refreshTime.textContent = t`更新于 ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
      } catch (error) {
        if (!currentQuiet && error?.name !== "AbortError" && !document.hidden) showToast(error.message, "error");
      }
    } while (refreshSessionsQueued && state.clientActive);
  })().finally(() => {
    refreshSessionsPromise = null;
  });
  return refreshSessionsPromise;
}

function setComposer(open) {
  state.composerOpen = Boolean(state.mode !== "overview" && state.clientActive);
  elements.composer.classList.toggle("open", state.composerOpen);
  elements.composer.classList.toggle("docked", state.composerOpen);
  elements.composer.setAttribute("aria-hidden", String(!state.composerOpen));
  elements.composerToggle.setAttribute("aria-expanded", String(state.composerOpen));
  elements.composerToggle.hidden = true;
  if (!state.composerOpen) {
    elements.mobileDirectionToggle?.setAttribute("aria-expanded", "false");
    elements.mobileDirectionToggle?.closest(".mobile-control-deck")?.classList.remove("controls-open");
  }
  requestAnimationFrame(syncComposerLayout);
}

function showToast(message, type = "success") {
  elements.toast.textContent = type === "error" ? errorText(message) : message;
  elements.toast.className = `toast show ${type}`;
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => { elements.toast.className = "toast"; }, 3200);
}

let copyTextSnapshot = null;

function historyTextSelected(view) {
  if (view.historySelectionGuard?.blocked || view.selectionLayer?.querySelector("textarea:not([hidden])")) return true;
  return historyDOMSelection(view);
}

function historyDOMSelection(view) {
  const selection = window.getSelection();
  return Boolean(view.selectionLayer && selection && !selection.isCollapsed
    && view.selectionLayer.contains(selection.anchorNode));
}

function nativeHistoryText(view) {
  const buffer = view.historyTerm.buffer.active;
  return Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true) || "").join("\n");
}

function refreshNativeHistory(view) {
  const layer = view.selectionLayer;
  if (!layer?.classList.contains("native-history-reader") || historyTextSelected(view)) return;
  const content = layer.querySelector("pre");
  const previousHeight = content.scrollHeight;
  const previousTop = content.scrollTop;
  renderStyledTerminal(content, view.historyTerm);
  content.scrollTop = previousTop + content.scrollHeight - previousHeight;
}

function closeHistorySelection(view) {
  if (!view.selectionLayer) return;
  const selection = window.getSelection();
  if (selection?.anchorNode && view.selectionLayer.contains(selection.anchorNode)) selection.removeAllRanges();
  // Clean up event listeners
  if (view.cleanupSelectionHandlers) {
    view.cleanupSelectionHandlers();
    view.cleanupSelectionHandlers = null;
  }
  view.selectionLayer.remove();
  view.selectionLayer = null;
  view.historySelectionGuard = null;
  view.panel.classList.remove("selecting-history");
}

function showHistorySelection(view, text, { reader = false } = {}) {
  if (view.selectionLayer) return;
  for (const cancel of view.cancelHistoryGestures) cancel();
  const layer = document.createElement("section");
  layer.className = "history-text-selection";
  layer.classList.toggle("native-history-reader", reader);
  layer.setAttribute("aria-label", t("历史屏幕文字选择"));
  layer.innerHTML = t`<div class="history-selection-actions">
    <button type="button" data-copy-selection>复制选中</button>
    <button type="button" data-copy-screen>${reader ? t("复制已加载") : t("复制整屏")}</button>
    <button type="button" data-native-select>系统选字</button>
    <button type="button" data-close-selection>${reader ? t("实时") : t("返回历史")}</button>
    </div><p role="status">长按下方文字，拖动选择手柄，使用系统“复制”或“复制选中”。</p>
    <pre aria-label="可长按选择的历史文字"></pre>
    <textarea class="history-native-input" readonly wrap="off" spellcheck="false" aria-label="系统文字选择" hidden></textarea>`;
  const content = layer.querySelector("pre");
  const nativeInput = layer.querySelector("textarea");
  content.textContent = text;
  if (reader) renderStyledTerminal(content, view.historyTerm);
  content.style.fontFamily = view.historyTerm.options.fontFamily;
  content.style.fontSize = `${view.historyTerm.options.fontSize}px`;
  if (reader) {
    // fit() can update rows before the renderer updates screen height. Measure
    // a rendered row, never divide a stale screen height by the new row count.
    const measured = view.historyTerm.element?.querySelector(".xterm-rows > div")?.getBoundingClientRect().height;
    const rowHeight = measured >= view.historyTerm.options.fontSize
      ? measured : view.historyTerm.options.fontSize * view.historyTerm.options.lineHeight;
    content.style.lineHeight = `${rowHeight}px`;
    content.style.color = terminalTheme.foreground;
    content.style.backgroundColor = terminalTheme.background;
  }
  const feedback = layer.querySelector("p");
  let selectedText = "";
  const rememberSelection = () => {
    if (!nativeInput.hidden) {
      selectedText = nativeInput.value.slice(nativeInput.selectionStart, nativeInput.selectionEnd);
      return selectedText;
    }
    const selection = window.getSelection();
    if (selection?.anchorNode && content.contains(selection.anchorNode)
      && selection.focusNode && content.contains(selection.focusNode)) selectedText = selection.toString();
    return selectedText;
  };
  // Read the selection before a button focus change can collapse iOS handles.
  layer.addEventListener("pointerdown", event => {
    if (event.target.closest("button")) rememberSelection();
    else selectedText = "";
  }, { capture: true });
  const copy = async value => {
    if (!value) { feedback.textContent = t("请先长按并选中要复制的文字。"); return; }
    try {
      await navigator.clipboard.writeText(value);
      feedback.textContent = t("已复制到剪贴板。");
    } catch {
      feedback.textContent = t("浏览器未允许直接复制，请长按文字并使用系统菜单中的“复制”。");
    }
  };
  layer.querySelector("[data-copy-selection]").addEventListener("click", () => copy(rememberSelection()));
  layer.querySelector("[data-copy-screen]").addEventListener("click", () => copy(content.textContent));
  const nativeButton = layer.querySelector("[data-native-select]");
  let originalTop = 0;
  nativeButton.addEventListener("click", () => {
    if (!nativeInput.hidden) {
      nativeInput.hidden = true;
      content.hidden = false;
      content.scrollTop = originalTop;
      nativeButton.textContent = t("系统选字");
      return;
    }
    originalTop = content.scrollTop;
    nativeInput.value = content.textContent;
    nativeInput.style.font = getComputedStyle(content).font;
    const row = Math.floor(originalTop / parseFloat(getComputedStyle(content).lineHeight));
    const initial = initialTextSelection(nativeInput.value, row);
    content.hidden = true;
    nativeInput.hidden = false;
    nativeInput.focus({ preventScroll: true });
    nativeInput.setSelectionRange(initial.start, initial.end);
    nativeInput.scrollTop = initial.row * parseFloat(getComputedStyle(content).lineHeight);
    nativeButton.textContent = t("彩色浏览");
    feedback.textContent = t("已切到系统选字，可长按调整范围，或点“复制选中”。内容不会刷新。");
  });
  layer.querySelector("[data-close-selection]").addEventListener("click", () => reader ? returnToLive(view, { focus: false }) : closeHistorySelection(view));
  view.selectionLayer = layer;
  view.panel.classList.add("selecting-history");
  view.historyLayer.append(layer);
  if (reader) {
    const guard = new HistorySelectionGuard();
    view.historySelectionGuard = guard;
    const lineHeight = parseFloat(getComputedStyle(content).lineHeight);
    content.scrollTop = view.historyTerm.buffer.active.viewportY * lineHeight;
    
    // Ensure content is always selectable and touchable
    content.style.userSelect = "text";
    content.style.webkitUserSelect = "text";
    content.style.touchAction = "auto";
    
    const scrollHandler = () => {
      view.historyTerm.scrollToLine(Math.floor(content.scrollTop / lineHeight));
      if (content.scrollTop <= content.clientHeight * 2 && !historyTextSelected(view)) loadEarlierHistory(view);
    };
    content.addEventListener("scroll", scrollHandler, { passive: true });
    
    const pointerDownHandler = event => {
      if (event.pointerType !== "touch") return;
      guard.start(event.clientX, event.clientY, performance.now(), historyDOMSelection(view));
    };
    content.addEventListener("pointerdown", pointerDownHandler, { passive: true });
    
    const pointerMoveHandler = event => {
      if (event.pointerType === "touch") guard.move(event.clientX, event.clientY, performance.now(), historyDOMSelection(view));
    };
    content.addEventListener("pointermove", pointerMoveHandler, { passive: true });
    
    const pointerCancelHandler = () => guard.cancel(historyDOMSelection(view));
    content.addEventListener("pointercancel", pointerCancelHandler, { passive: true });
    
    // Touch events continue to describe physical contact after Safari cancels
    // pointer delivery for native scrolling / long-press selection.
    const touchStartHandler = event => {
      const touch = event.touches[0];
      if (touch) guard.start(touch.clientX, touch.clientY, performance.now(), historyDOMSelection(view));
    };
    content.addEventListener("touchstart", touchStartHandler, { passive: true });
    
    const touchMoveHandler = event => {
      const touch = event.touches[0];
      if (touch) guard.move(touch.clientX, touch.clientY, performance.now(), historyDOMSelection(view));
    };
    content.addEventListener("touchmove", touchMoveHandler, { passive: true });
    
    const endTouch = event => {
      if (event.type === "pointerup" && event.pointerType !== "touch") return;
      if (event.touches?.length) return;
      if (event.type === "touchcancel") guard.cancel(historyDOMSelection(view));
      guard.end(performance.now(), historyDOMSelection(view));
      requestAnimationFrame(() => {
        if (view.selectionLayer === layer && content.scrollTop <= content.clientHeight * 2 && !historyTextSelected(view)) loadEarlierHistory(view);
      });
    };
    for (const type of ["pointerup", "touchend", "touchcancel"]) content.addEventListener(type, endTouch, { passive: true });
    
    // Store cleanup function for explicit removal
    view.cleanupSelectionHandlers = () => {
      content.removeEventListener("scroll", scrollHandler);
      content.removeEventListener("pointerdown", pointerDownHandler);
      content.removeEventListener("pointermove", pointerMoveHandler);
      content.removeEventListener("pointercancel", pointerCancelHandler);
      content.removeEventListener("touchstart", touchStartHandler);
      content.removeEventListener("touchmove", touchMoveHandler);
      for (const type of ["pointerup", "touchend", "touchcancel"]) content.removeEventListener(type, endTouch);
    };
    
    feedback.textContent = t("直接长按选字，可拖动手柄跨屏选择；选中期间暂停加载更早历史。");
  }
}

function updateCopyText() {
  elements.copyTextContent.value = copyTextSnapshot?.[elements.copyTextScope.value] || "";
  elements.copyTextContent.scrollTop = 0;
  elements.copyTextAll.disabled = !elements.copyTextContent.value.trim();
  elements.copyTextFeedback.textContent = t("长按文字选择并复制，也可以一键复制全部。");
}

function buildCopyTextSnapshot(view) {
  const terminal = view.historyActive ? view.historyTerm : view.term;
  const screen = terminalPlainText(terminal);
  // Live xterm is attached to tmux's client alternate screen (\x1b[?1049h),
  // which only holds 1 viewport of lines. When historyTerm already has cached
  // tmux scrollback loaded, use it for the full "loaded" copy scope.
  const loadedSource = (!view.historyActive && view.historyReady && view.historyTerm.buffer.active.length > view.term.buffer.active.length)
    ? view.historyTerm
    : terminal;
  return {
    screen,
    loaded: terminalPlainText(loadedSource, { viewportOnly: false }),
  };
}

function openCopyText(slug = state.targetSlug || state.activeSlug, snapshot = null) {
  const view = terminalViews.get(slug);
  if (!view?.visible) return showToast(t("请先打开一个 session"), "error");
  if (view.historyOpening) return showToast(t("缓存正在加载，请稍后复制"), "error");
  copyTextSnapshot = snapshot || buildCopyTextSnapshot(view);
  elements.copyTextContext.textContent = t`${sessionLabel(getSession(slug))} · ${view.historyActive ? t("历史缓存") : t("实时屏幕")}的文字副本，打开后不再刷新。`;
  elements.copyTextScope.value = "screen";
  elements.copyTextScope.disabled = false;
  updateCopyText();
  elements.copyTextDialog.showModal();
}

async function receiveTmuxClipboard(view, text) {
  // Remember which request this is so a late permission rejection cannot
  // replace the text of a newer selection.
  const request = {};
  receiveTmuxClipboard.latest = request;
  const copied = await tmuxClipboard.write(view.slug, text);
  if (receiveTmuxClipboard.latest !== request) return;
  showToast(copied ? t("所选文字已复制到当前设备") : t("浏览器未允许自动复制，剪贴板未更新"), copied ? "success" : "error");
}

document.addEventListener("pointermove", (event) => {
  const gesture = tmuxCopyGesture;
  if (!gesture || event.pointerId !== gesture.pointerId) return;
  if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 4) gesture.moved = true;
  gesture.view.lastClipboardActionAt = Date.now();
}, { capture: true, passive: true });
document.addEventListener("pointerup", (event) => {
  const gesture = tmuxCopyGesture;
  if (!gesture || event.pointerId !== gesture.pointerId) return;
  tmuxCopyGesture = null;
  const view = gesture.view;
  if (!gesture.moved || !view.visible || view.historyActive || !state.clientActive || document.hidden) return;
  view.lastClipboardActionAt = Date.now();
  tmuxClipboard.begin(view.slug);
}, { capture: true });
document.addEventListener("pointercancel", () => { tmuxCopyGesture = null; });

elements.openCopyText.addEventListener("click", async () => {
  if (!window.matchMedia("(max-width: 900px)").matches) return openCopyText();
  const slug = state.targetSlug || state.activeSlug;
  const view = terminalViews.get(slug);
  if (!view?.visible) return showToast(t("请先打开一个 session"), "error");
  if (view.historyOpening) return showToast(t("缓存正在加载，请稍后复制"), "error");
  if (view.historyActive) {
    showHistorySelection(view, terminalPlainText(view.historyTerm));
    return;
  }
  const snapshot = buildCopyTextSnapshot(view);
  if (!snapshot.screen.trim()) return showToast(t("当前屏幕没有可复制的文字"));
  // Start clipboard access directly in the tap gesture, with locally available
  // rendered text. No server round trip or mouse-only selection is required.
  try {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
    await navigator.clipboard.writeText(snapshot.screen);
    showToast(t("当前屏幕文字已复制"));
  } catch {
    openCopyText(slug, snapshot);
    elements.copyTextFeedback.textContent = t("浏览器未允许直接复制，请长按下方文字选择并复制。");
  }
});
elements.copyTextScope.addEventListener("change", updateCopyText);
elements.selectCopyText.addEventListener("click", () => {
  elements.copyTextContent.focus();
  elements.copyTextContent.select();
  elements.copyTextContent.setSelectionRange(0, elements.copyTextContent.value.length);
  elements.copyTextFeedback.textContent = t("已全选，可使用系统菜单复制。");
});
elements.copyTextAll.addEventListener("click", async () => {
  const text = elements.copyTextContent.value;
  try {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard API unavailable");
    await navigator.clipboard.writeText(text);
    elements.copyTextFeedback.textContent = t("已复制到当前设备的剪贴板。");
  } catch {
    elements.copyTextContent.focus();
    elements.copyTextContent.select();
    elements.copyTextContent.setSelectionRange(0, text.length);
    let copied = false;
    try { copied = document.execCommand("copy"); } catch {}
    elements.copyTextFeedback.textContent = copied
      ? t("已复制到当前设备的剪贴板。")
      : t("浏览器未允许一键复制。文字已全选，请长按并选择系统菜单中的复制。");
  }
});
elements.copyTextDialog.addEventListener("close", () => {
  copyTextSnapshot = null;
  elements.copyTextContent.value = "";
});

function openSidebar() {
  elements.sidebar.classList.add("open");
  elements.scrim.classList.add("open");
  elements.sessionList.scrollTop = 0;
  void refreshSessions({ quiet: true });
}
function closeSidebar() { elements.sidebar.classList.remove("open"); elements.scrim.classList.remove("open"); }

function updateMultiHint() {
  const count = state.multiSelection.size;
  elements.multiSelectionHint.textContent = count ? t`已选择 ${count} 个（最多 4 个）` : t("未选择会话");
  elements.openSelectedMulti.disabled = count === 0;
}

function openNewSessionDialog() {
  const form = elements.newSessionForm;
  form.reset();
  form.elements.cwd.value = `${state.defaultCwd.replace(/\/+$/, "")}/`;
  form.elements.windowName.value = "codex";
  elements.newSessionDialog.showModal();
}

const directoryCompletion = { timer: null, controller: null, generation: 0, items: [], active: -1 };

function hideDirectorySuggestions() {
  clearTimeout(directoryCompletion.timer);
  directoryCompletion.controller?.abort();
  directoryCompletion.generation += 1;
  directoryCompletion.items = [];
  directoryCompletion.active = -1;
  elements.directorySuggestions.hidden = true;
  elements.directoryOptions.replaceChildren();
  elements.newSessionCwd.setAttribute("aria-expanded", "false");
  elements.newSessionCwd.removeAttribute("aria-activedescendant");
}

function requestDirectorySuggestions() {
  hideDirectorySuggestions();
  if (!elements.newSessionDialog.open) return;
  const generation = directoryCompletion.generation;
  const value = elements.newSessionCwd.value;
  elements.directorySuggestions.hidden = false;
  elements.directoryStatus.textContent = t("正在读取文件夹…");
  elements.newSessionCwd.setAttribute("aria-expanded", "true");
  directoryCompletion.timer = setTimeout(async () => {
    const controller = new AbortController();
    directoryCompletion.controller = controller;
    try {
      const result = await api(`/api/directories?path=${encodeURIComponent(value)}`, { signal: controller.signal });
      if (generation !== directoryCompletion.generation || !elements.newSessionDialog.open) return;
      directoryCompletion.items = result.directories;
      elements.directoryStatus.textContent = result.directories.length
        ? `${result.parent} · ${result.truncated ? t("前 80 项，请继续输入缩小范围") : t`${result.directories.length} 个文件夹`}`
        : t("没有匹配的子文件夹；已有路径可直接用于创建。");
      elements.directoryOptions.innerHTML = result.directories.map((item, index) =>
        `<button type="button" class="directory-option" id="directory-option-${index}" role="option" aria-selected="false" data-directory-index="${index}" data-directory-path="${escapeHtml(item.path)}">${escapeHtml(item.name)}/</button>`
      ).join("");
    } catch (error) {
      if (generation !== directoryCompletion.generation || error.name === "AbortError") return;
      elements.directoryStatus.textContent = t`无法列出目录：${error.message}`;
    }
  }, 150);
}

function chooseDirectory(index) {
  const item = directoryCompletion.items[index];
  if (!item) return;
  selectDirectoryPath(item.path);
}

function selectDirectoryPath(path) {
  elements.newSessionCwd.value = `${path.replace(/\/+$/, "")}/`;
  elements.newSessionCwd.focus({ preventScroll: true });
  elements.newSessionCwd.setSelectionRange(elements.newSessionCwd.value.length, elements.newSessionCwd.value.length);
  requestDirectorySuggestions();
}

elements.newSessionCwd.addEventListener("focus", requestDirectorySuggestions);
elements.newSessionCwd.addEventListener("input", (event) => {
  if (!event.isComposing) requestDirectorySuggestions();
});
elements.newSessionCwd.addEventListener("compositionend", requestDirectorySuggestions);
elements.newSessionCwd.addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  const { items } = directoryCompletion;
  if (["ArrowDown", "ArrowUp"].includes(event.key) && items.length) {
    event.preventDefault();
    const direction = event.key === "ArrowDown" ? 1 : -1;
    directoryCompletion.active = directoryCompletion.active < 0
      ? (direction > 0 ? 0 : items.length - 1)
      : (directoryCompletion.active + direction + items.length) % items.length;
    for (const [index, button] of [...elements.directoryOptions.children].entries()) {
      button.setAttribute("aria-selected", String(index === directoryCompletion.active));
    }
    const selected = elements.directoryOptions.children[directoryCompletion.active];
    elements.newSessionCwd.setAttribute("aria-activedescendant", selected.id);
    selected.scrollIntoView({ block: "nearest" });
  } else if (event.key === "Enter" && !elements.directorySuggestions.hidden) {
    event.preventDefault();
    if (directoryCompletion.active >= 0) chooseDirectory(directoryCompletion.active);
    else hideDirectorySuggestions();
  } else if (event.key === "Escape" && !elements.directorySuggestions.hidden) {
    event.preventDefault();
    hideDirectorySuggestions();
  }
});
elements.directoryOptions.addEventListener("click", (event) => {
  const button = event.target.closest("[data-directory-path]");
  if (button) selectDirectoryPath(button.dataset.directoryPath);
});
elements.newSessionDialog.addEventListener("close", hideDirectorySuggestions);
// Safari can blur the input with relatedTarget=null when a suggestion is
// pressed. Removing the options in focusout would swallow its subsequent
// click. Dismiss only on an explicit interaction outside the picker.
elements.newSessionForm.addEventListener("focusin", (event) => {
  if (!event.target.closest(".directory-picker")) hideDirectorySuggestions();
});
document.addEventListener("pointerdown", (event) => {
  if (elements.newSessionDialog.open && !event.target.closest(".directory-picker")) hideDirectorySuggestions();
}, { capture: true });
document.querySelectorAll("[data-close-dialog]").forEach((button) => {
  button.addEventListener("click", () => document.getElementById(button.dataset.closeDialog).close());
});

function openSessionLabelDialog(slug) {
  const session = getSession(slug);
  if (!session) return;
  elements.sessionLabelForm.dataset.session = slug;
  elements.sessionLabelOriginal.textContent = t`原名：${session.name}`;
  elements.sessionLabelInput.value = session.displayName || "";
  elements.sessionLabelDialog.showModal();
  elements.sessionLabelInput.focus();
  elements.sessionLabelInput.select();
}

elements.sessionLabelInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) {
    event.preventDefault();
    if (!elements.sessionLabelSave.disabled) elements.sessionLabelForm.requestSubmit(elements.sessionLabelSave);
  }
});

elements.sessionLabelForm.addEventListener("submit", async (event) => {
  if (event.submitter?.value === "cancel") return;
  event.preventDefault();
  const slug = elements.sessionLabelForm.dataset.session;
  elements.sessionLabelSave.disabled = true;
  try {
    const data = await api(`/api/sessions/${slug}/display-name`, {
      method: "POST",
      body: JSON.stringify({ displayName: elements.sessionLabelInput.value.trim() }),
    });
    const session = getSession(slug);
    if (session) session.displayName = data.session.displayName;
    // Update labels without resubscribing, fitting or resetting terminals.
    renderSessionList();
    if (state.mode === "overview") renderOverview();
    for (const view of terminalViews.values()) {
      const current = getSession(view.slug);
      if (current) view.name.textContent = sessionLabel(current);
    }
    updateComposerConnection();
    const visible = visibleSessions();
    if (visible.length === 1) elements.viewTitle.textContent = sessionLabel(visible[0]);
    elements.sessionLabelDialog.close();
    showToast(data.session.displayName ? t("显示名称已保存") : t("已恢复显示原名"));
  } catch (error) {
    showToast(error.message, "error");
  } finally {
    elements.sessionLabelSave.disabled = false;
  }
});

function openNewWindowDialog(slug = state.targetSlug || state.activeSlug) {
  const session = getSession(slug);
  if (!session) return showToast(t("请先打开一个 session"), "error");
  setInputTarget(slug);
  const form = elements.newWindowForm;
  form.elements.name.value = `codex-${session.windows + 1}`;
  form.elements.cwd.value = activeWindow(session)?.path || session.path;
  elements.newWindowContext.textContent = t`将在 ${sessionLabel(session)} 中创建新的 tmux window。`;
  elements.newWindowDialog.showModal();
}

async function closeSession(slug) {
  const session = getSession(slug);
  if (!session || !confirm(t`确定结束 tmux session “${sessionLabel(session)}”（原名：${session.name}）吗？其中运行的程序会一并终止。`)) return;
  try {
    await api(`/api/sessions/${slug}`, { method: "DELETE" });
    const view = terminalViews.get(slug);
    if (view) disposeTerminalView(view);
    state.sessions = state.sessions.filter((item) => item.slug !== slug);
    state.multiSelection.delete(slug);
    state.multiOpen = state.multiOpen.filter((item) => item !== slug);
    showToast(t`Session ${sessionLabel(session)} 已结束`);
    if (state.mode === "multi" && state.multiOpen.length > 0) {
      renderTerminal();
    } else if (state.activeSlug === slug || state.mode === "overview" || !visibleSessions().length) {
      showOverview({ refresh: false });
    } else {
      renderSessionList();
    }
    await refreshSessions({ quiet: true });
  } catch (error) { showToast(error.message, "error"); }
}

function disposeTerminalView(view) {
  returnToLive(view, { focus: false });
  if (view.serverActive) streamSend({ type: "active", session: view.slug, active: false });
  view.resizeObserver?.disconnect();
  view.historyPreloadAbort?.abort();
  clearTimeout(view.historyPreloadTimer);
  clearTimeout(view.historyEarlierRetryTimer);
  clearTimeout(view.keyboardLiftTimer);
  view.term.dispose();
  view.historyTerm.dispose();
  view.panel.remove();
  terminalViews.delete(view.slug);
}

function sendKey(key) {
  if (key === "shift-tab") {
    const view = terminalViews.get(state.targetSlug);
    if (!view?.inputReady || !sessionLatency(view).endsWith(" ms") || inputDelivery.job) {
      showToast(t("请等待终端可操作且当前发送完成后，再切换模式"), "error");
      return;
    }
    if (streamSend({ type: "input", session: view.slug, data: "\x1b[Z" })) {
      touchLocalSessionActivity(view.slug);
      showToast(t("已发送 Shift+Tab，当前模式以终端提示为准"));
    } else showToast(t("终端正在重连，未发送模式切换"), "error");
    return;
  }
  const codes = { escape: "\x1b", tab: "\t", enter: "\r", up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D", "shift-left": "\x1b[1;2D", "ctrl-c": "\x03", "ctrl-l": "\x0c" };
  const data = codes[key];
  if (!data || !state.targetSlug) return;
  if (streamSend({ type: "input", session: state.targetSlug, data })) touchLocalSessionActivity(state.targetSlug);
  else showToast(t("终端正在重连"), "error");
}

function flushQueuedComposerInput(sessionSlug) {
  const view = terminalViews.get(sessionSlug);
  inputDelivery.flush(sessionSlug, state.streamReady && view?.serverActive && view.inputReady);
}

function submitComposerInput() {
  if (inputDelivery.job) return;
  const text = elements.terminalInput.value;
  if (!text.trim() || !state.targetSlug) return;
  const sessionSlug = state.targetSlug;
  touchLocalSessionActivity(sessionSlug);
  const view = terminalViews.get(sessionSlug);
  if (view) returnToLive(view, { focus: false });
  flushInputDraft();
  inputFailures.delete(sessionSlug);
  inputDelivery.submit(text, sessionSlug);
  flushQueuedComposerInput(sessionSlug);
  if (inputDelivery.job?.phase === "queued") connectStream();
}

elements.sessionList.addEventListener("click", (event) => {
  const edit = event.target.closest("[data-edit-label]");
  if (edit) {
    void refreshSessions({ quiet: true });
    return openSessionLabelDialog(edit.dataset.editLabel);
  }
  const button = event.target.closest("[data-open-session]");
  if (button) {
    openSession(button.dataset.openSession);
    return;
  }
  void refreshSessions({ quiet: true });
});
elements.sidebar.addEventListener("click", (event) => {
  if (sessionScrollDrag) return;
  if (event.target.closest("#sessionList, #closeSidebar, #refreshButton, #newSessionButton, #languageSelect")) return;
  void refreshSessions({ quiet: true });
});
elements.sessionSearch.addEventListener("focus", () => {
  void refreshSessions({ quiet: true });
});
elements.sessionList.addEventListener("scroll", syncSessionScrollbar, { passive: true });
elements.sessionScrollbar.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 && event.pointerType === "mouse") return;
  const thumbRect = elements.sessionScrollbarThumb.getBoundingClientRect();
  const onThumb = event.target === elements.sessionScrollbarThumb;
  const thumbOffset = onThumb
    ? event.clientY - thumbRect.top
    : Math.max(0, thumbRect.height / 2);
  sessionScrollDrag = { pointerId: event.pointerId, thumbOffset };
  elements.sessionScrollbar.setPointerCapture(event.pointerId);
  elements.sessionScrollbar.classList.add("dragging");
  moveSessionScrollbar(event.clientY, thumbOffset);
  event.preventDefault();
});
elements.sessionScrollbar.addEventListener("pointermove", (event) => {
  if (!sessionScrollDrag || event.pointerId !== sessionScrollDrag.pointerId) return;
  moveSessionScrollbar(event.clientY, sessionScrollDrag.thumbOffset);
  event.preventDefault();
});
elements.sessionScrollbar.addEventListener("pointerup", (event) => stopSessionScrollbarDrag(event.pointerId));
elements.sessionScrollbar.addEventListener("pointercancel", (event) => stopSessionScrollbarDrag(event.pointerId));
elements.sessionScrollbar.addEventListener("lostpointercapture", () => stopSessionScrollbarDrag());
elements.sessionScrollbar.addEventListener("keydown", (event) => {
  const amount = Math.max(44, Math.round(elements.sessionList.clientHeight * 0.85));
  const commands = {
    ArrowUp: () => elements.sessionList.scrollBy({ top: -44, behavior: "smooth" }),
    ArrowDown: () => elements.sessionList.scrollBy({ top: 44, behavior: "smooth" }),
    PageUp: () => elements.sessionList.scrollBy({ top: -amount, behavior: "smooth" }),
    PageDown: () => elements.sessionList.scrollBy({ top: amount, behavior: "smooth" }),
    Home: () => elements.sessionList.scrollTo({ top: 0, behavior: "smooth" }),
    End: () => elements.sessionList.scrollTo({ top: elements.sessionList.scrollHeight, behavior: "smooth" }),
  };
  if (!commands[event.key]) return;
  commands[event.key]();
  event.preventDefault();
});
elements.sessionGrid.addEventListener("click", (event) => {
  const edit = event.target.closest("[data-edit-label]");
  if (edit) return openSessionLabelDialog(edit.dataset.editLabel);
  const open = event.target.closest("[data-open-session]");
  if (open) openSession(open.dataset.openSession);
  const add = event.target.closest("[data-add-window]");
  if (add) openNewWindowDialog(add.dataset.addWindow);
  const close = event.target.closest("[data-close-session]");
  if (close) closeSession(close.dataset.closeSession);
});
elements.sessionGrid.addEventListener("change", (event) => {
  const input = event.target.closest("[data-multi-select]");
  if (!input) return;
  if (input.checked && state.multiSelection.size >= 4) {
    input.checked = false;
    return showToast(t("多窗最多同时打开 4 个 session"), "error");
  }
  if (input.checked) state.multiSelection.add(input.dataset.multiSelect);
  else state.multiSelection.delete(input.dataset.multiSelect);
  renderOverview();
});
elements.windowStrip.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-window-index]");
  if (!button) return;
  try {
    await api(`/api/sessions/${button.dataset.sessionSlug}/select-window`, {
      method: "POST", body: JSON.stringify({ index: Number(button.dataset.windowIndex) }),
    });
    await refreshSessions({ quiet: true });
  } catch (error) { showToast(error.message, "error"); }
});
elements.newSessionForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (event.submitter?.value === "cancel") return elements.newSessionDialog.close();
  const form = event.currentTarget;
  const payload = Object.fromEntries(new FormData(form));
  elements.createSessionSubmit.disabled = true;
  try {
    const data = await api("/api/sessions", { method: "POST", body: JSON.stringify(payload) });
    elements.newSessionDialog.close();
    await refreshSessions({ quiet: true });
    openSession(data.session.slug, { refresh: false });
    showToast(t`Session ${sessionLabel(data.session)} 已创建`);
  } catch (error) { showToast(error.message, "error"); }
  finally { elements.createSessionSubmit.disabled = false; }
});
elements.newWindowForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (event.submitter?.value === "cancel") return elements.newWindowDialog.close();
  const session = getSession(state.targetSlug);
  if (!session) return;
  elements.createWindowSubmit.disabled = true;
  try {
    await api(`/api/sessions/${session.slug}/windows`, { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) });
    elements.newWindowDialog.close();
    await refreshSessions({ quiet: true });
    openSession(session.slug, { refresh: false });
    showToast(t`已在 ${sessionLabel(session)} 中创建 Window`);
  } catch (error) { showToast(error.message, "error"); }
  finally { elements.createWindowSubmit.disabled = false; }
});
// Keep the textarea focused: dismissing the soft keyboard on pointerdown can
// move this button before the subsequent click and swallow the tap on Safari.
elements.sendInputButton.addEventListener("pointerdown", (event) => {
  if (event.button === 0 && !state.inputComposing && document.activeElement === elements.terminalInput) event.preventDefault();
});
elements.sendInputButton.addEventListener("click", submitComposerInput);
elements.terminalInput.addEventListener("compositionstart", () => { state.inputComposing = true; });
elements.terminalInput.addEventListener("compositionend", () => {
  state.inputComposing = false;
  state.inputCompositionEndedAt = performance.now();
});
elements.terminalInput.addEventListener("keydown", (event) => {
  if (inputDelivery.job) { event.preventDefault(); event.stopPropagation(); return; }
  // 229 is used by iOS/Android IMEs for punctuation and composition events.
  // It must never suppress the textarea's native input handling. Only avoid
  // submitting Enter while an IME is actively composing.
  if (state.inputComposing || event.isComposing || event.keyCode === 229) return;
  // Some Chinese IMEs emit compositionend BEFORE the Enter used to commit
  // punctuation/candidates. That Enter belongs to the IME, not Send.
  if (event.key === "Enter" && performance.now() - state.inputCompositionEndedAt < 250) return;
  if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === "ArrowUp") {
    if (navigateInputHistory(-1)) event.preventDefault();
    return;
  }
  if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === "ArrowDown") {
    if (navigateInputHistory(1)) event.preventDefault();
    return;
  }
  if (event.key === "Enter" && !event.shiftKey && !event.repeat) {
    event.preventDefault();
    event.stopPropagation();
    if (!elements.sendInputButton.disabled) submitComposerInput();
  }
});
elements.terminalInput.addEventListener("input", () => {
  resetInputHistoryNavigation();
  scheduleInputDraftSave();
});
elements.quickKeys.addEventListener("click", (event) => { const button = event.target.closest("[data-key]"); if (button) sendKey(button.dataset.key); });
elements.mobileDpad.addEventListener("pointerdown", () => {
  state.mobileDpadInputMode = document.activeElement === elements.terminalInput;
}, { capture: true });
elements.mobileDpad.addEventListener("click", (event) => {
  const button = event.target.closest("[data-key]");
  if (!button) return;
  const direction = button.dataset.key === "up" ? -1 : button.dataset.key === "down" ? 1 : 0;
  if (state.mobileDpadInputMode && direction) {
    if (inputDelivery.job) return;
    navigateInputHistory(direction);
    elements.terminalInput.focus({ preventScroll: true });
    state.mobileDpadInputMode = false;
    return;
  }
  state.mobileDpadInputMode = false;
  sendKey(button.dataset.key);
});
elements.composerToggle.addEventListener("click", () => setComposer(true));
elements.composerClose.addEventListener("click", () => setComposer(false));
elements.dismissKeyboard.addEventListener("pointerdown", event => event.preventDefault());
elements.dismissKeyboard.addEventListener("click", () => {
  document.activeElement?.blur();
  elements.mobileDirectionToggle.closest(".mobile-control-deck").classList.remove("controls-open");
  elements.mobileDirectionToggle.setAttribute("aria-expanded", "false");
  syncVisualViewport();
});
elements.mobileDirectionToggle.addEventListener("click", () => {
  const deck = elements.mobileDirectionToggle.closest(".mobile-control-deck");
  const open = !deck.classList.contains("controls-open");
  deck.classList.toggle("controls-open", open);
  elements.mobileDirectionToggle.setAttribute("aria-expanded", String(open));
});
elements.newSessionButton.addEventListener("click", openNewSessionDialog);
elements.newWindowButton.addEventListener("click", () => openNewWindowDialog());
elements.overviewButton.addEventListener("click", showOverview);
document.querySelectorAll('[data-action="overview"]').forEach((item) => item.addEventListener("click", (event) => { event.preventDefault(); showOverview(); }));
document.querySelectorAll('[data-action="new-session"]').forEach((item) => item.addEventListener("click", openNewSessionDialog));
elements.multiViewButton.addEventListener("click", () => openMulti(state.multiSelection.size ? [...state.multiSelection] : state.sessions.slice(0, 2).map((s) => s.slug)));
elements.openSelectedMulti.addEventListener("click", () => openMulti([...state.multiSelection]));
elements.openTerminalTab.addEventListener("click", () => { if (state.activeSlug) window.open(`/?session=${encodeURIComponent(state.activeSlug)}`, "_blank", "noopener"); });
elements.refreshButton.addEventListener("click", () => refreshSessions());
elements.sessionSearch.addEventListener("input", () => { state.search = elements.sessionSearch.value; renderSessionList(); });
elements.openSidebar.addEventListener("click", openSidebar);
elements.closeSidebar.addEventListener("click", closeSidebar);
elements.scrim.addEventListener("click", closeSidebar);
elements.reclaimClient.addEventListener("click", async () => {
  elements.reclaimClient.disabled = true;
  try {
    if (await claimBrowser({ force: true, reason: "manual", connect: false })
      && await recoverClaimedStream()) await restoreClaimedSession({ refresh: true });
  } catch (error) { showToast(error.message, "error"); }
  finally { elements.reclaimClient.disabled = false; }
});

function markActivity() {
  state.lastActivityAt = Date.now();
  if (state.idleSuspended) {
    state.idleSuspended = false;
    for (const view of terminalViews.values()) {
      if (view.visible) {
        view.flowState = t("正在恢复");
        updateTerminalStatus(view);
      }
    }
    syncVisibleTerminals();
  }
}

function returnVisibleHistoryToLive() {
  for (const view of terminalViews.values()) {
    if (view.visible) returnToLive(view, { focus: false });
  }
}

function isInsideSessionScreen(target) {
  const element = target instanceof Element ? target : target?.parentElement;
  return Boolean(element?.closest(
    ".xterm-host, .xterm-history-layer, .terminal-history-status, .terminal-search, .terminal-copy, #openCopyText, #copyTextDialog",
  ));
}

function isOutsideSessionControl(target) {
  const element = target instanceof Element ? target : target?.parentElement;
  return !isInsideSessionScreen(element) && Boolean(element?.closest(
    "button, input, textarea, select, a[href], [contenteditable='true'], [role='button'], #scrim",
  ));
}

// Only explicit page controls exit history. Browser selection UI can move
// focus/retarget events to body; that is not permission to destroy its Range.
document.addEventListener("pointerdown", (event) => {
  if (isOutsideSessionControl(event.target)) returnVisibleHistoryToLive();
}, { capture: true });
document.addEventListener("focusin", (event) => {
  if (isOutsideSessionControl(event.target)) returnVisibleHistoryToLive();
  if (mobileSessionInputFocused()) {
    syncComposerLayout({ fit: false });
    followKeyboardViewport();
  }
});
elements.terminalInput.addEventListener("focus", () => {
  returnVisibleHistoryToLive();
  syncVisualViewport();
});

for (const name of ["pointerdown", "keydown", "touchstart"]) {
  window.addEventListener(name, markActivity, { passive: true });
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    flushInputDraft();
    if (!sendPresenceUpdate()) void heartbeat();
  } else {
    void resumeForeground();
    for (const view of terminalViews.values()) {
      if (view.visible && !view.historyReady && !view.historyActive) scheduleHistoryPreload(view, 300);
    }
  }
});
window.addEventListener("pageshow", resumeForeground);
window.addEventListener("blur", () => {
  sendPresenceUpdate();
});
window.addEventListener("focus", () => {
  if (document.hidden) return;
  if (state.clientActive) {
    sendPresenceUpdate();
    if (!state.streamReady) void resumeForeground();
    void refreshSessions({ quiet: true });
  } else {
    void resumeForeground();
  }
});
window.addEventListener("online", () => {
  // An online event is only a network hint, not proof that the socket died.
  // Verify it first; preserve pending input and the current screen if it works.
  resumeForeground();
});
// Browser chrome, app switching and tab visibility are not an explicit request
// to leave history. Only page controls / the live button resume live output.
window.addEventListener("resize", syncVisualViewport, { passive: true });
window.visualViewport?.addEventListener("resize", syncVisualViewport, { passive: true });
window.visualViewport?.addEventListener("scroll", syncVisualViewport, { passive: true });
const composerResizeObserver = new ResizeObserver(syncComposerLayout);
composerResizeObserver.observe(elements.composer);
const sessionListResizeObserver = new ResizeObserver(syncSessionScrollbar);
sessionListResizeObserver.observe(elements.sessionList);
window.addEventListener("beforeunload", () => {
  flushInputDraft();
  closeStream(false);
});

setInterval(heartbeat, 10000);
setInterval(checkStreamHealth, 1000);
setInterval(renderConnectionProgressTime, 1000);
setInterval(pingStream, 15000);
setInterval(() => {
  for (const view of terminalViews.values()) if (view.visible) updateTerminalStatus(view);
  updateTerminalSubtitle();
  updateComposerConnection();
}, 1000);
setInterval(() => {
  if (!document.hidden && state.clientActive) void refreshSessions({ quiet: true });
}, 30000);
setInterval(() => {
  const cutoff = Date.now() - terminalPanelKeepAliveMs;
  for (const view of terminalViews.values()) if (!view.visible && view.lastVisibleAt < cutoff) disposeTerminalView(view);
}, 60000);
setInterval(() => {
  // Never suspend a terminal that is actively visible on screen (e.g. watching
  // a long Codex/agy run). Only pause hidden background tabs after idle timeout.
  if (!document.hidden || !state.clientActive || state.idleSuspended || Date.now() - state.lastActivityAt < terminalPanelKeepAliveMs) return;
  state.idleSuspended = true;
  for (const view of terminalViews.values()) {
    if (!view.visible) continue;
    if (view.serverActive) streamSend({ type: "active", session: view.slug, active: false });
    view.serverActive = false;
    view.lastSentCols = 0;
    view.lastSentRows = 0;
    view.flowState = t("闲置暂停 · 操作即恢复");
    updateTerminalStatus(view);
  }
}, 30000);

async function start() {
  bootTimings.appReadyMs = Math.round(performance.now());
  const resource = performance.getEntriesByType("resource").filter(entry => {
    try { return new URL(entry.name).pathname === "/terminal.js"; } catch { return false; }
  }).at(-1);
  if (resource) {
    bootTimings.scriptDownloadMs = Math.round(resource.duration);
    bootTimings.scriptBytes = resource.encodedBodySize;
  }
  window.__hubAppReady = true;
  window.hubBoot?.finish();
  document.getElementById("bootStatus")?.remove();
  syncVisualViewport();
  state.clientId = getOrCreateClientId();
  try {
    if (!(await claimBrowser())) return;
    await restoreClaimedSession({ refresh: true });
    if (state.mode === "overview") showOverview({ refresh: false });
  } catch (error) {
    showToast(error.message, "error");
    showTakeover({ occupied: false, phase: "stale" });
  }
}

start();
