// Self-contained Buzz 1.x plugin. No runtime imports or build step.
export const inject = ["react", "agents", "host"];
export const BRIDGE_NAME = "buzz_codex_mcp";
export const PLUGIN_VERSION = "0.1.8";
const SYNCED_SETTINGS_SCHEMA = { model: "string", effort: "string", scope: ["thread", "channel"] };
const STORAGE_PREFIX = "digital.panos.buzz-plugin-codex-with-mcp/session/";
const DEFAULT_WORKSPACE = "~/.buzz";
const MAX_FRAME = 128 * 1024 * 1024;
const frameEncoder = new TextEncoder();
const TRANSCRIPT_TURNS = 20;
const MODEL_CATALOG_TTL_MS = 15_000;
const IDLE_PROCESS_MS = 5 * 60_000;
const MAX_PROCESS_AGE_MS = 10 * 60_000;
// Each warm thread can also retain a Buzz bridge and Codex-managed MCP servers.
const MAX_IDLE_PROCESSES = 2;
const MCP_CALL_MATCH_MS = 5000;
const BUZZ_MESSAGE_TOOLS = new Set(["send", "reply_in_subthread"]);
const USAGE_READERS = 4;
const USAGE_SETTLE_MS = 2000;
const USAGE_LOOKBACK_MS = 30 * 60_000;
const USAGE_RESCAN_MS = 24 * 60 * 60_000;
const USAGE_PAGE_BYTES = 4 * 1024 * 1024;
const OVERSIZED_ROLLOUT = Symbol("oversized rollout");
const SUBAGENT_SOURCES = ["subAgent", "subAgentReview", "subAgentCompact", "subAgentThreadSpawn", "subAgentOther"];

class FrameTooLarge extends Error {
  constructor() { super("Codex output exceeded the frame limit."); }
}

class ModelUnavailable extends Error {
  constructor(message, model) {
    super(message);
    this.model = model;
  }
}

function asError(problem) {
  if (problem instanceof Error) return problem;
  return new Error(typeof problem === "string" ? problem
    : typeof problem?.message === "string" ? problem.message : "An unexpected host error occurred.");
}

function stableJson(value) {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
}

function codexProtocolAtLeast(userAgent, minor) {
  const version = /^buzz_codex_mcp\/(\d+)\.(\d+)\.(\d+) /.exec(userAgent);
  return !!version && (Number(version[1]) > 0 || Number(version[2]) >= minor);
}

function isFinalBuzzSend(message) {
  const call = message?.params;
  return message?.method === "tools/call" && BUZZ_MESSAGE_TOOLS.has(call?.name) &&
    call.arguments?.final === true;
}

async function readBuzzCatalog(tools) {
  try {
    const response = await tools({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    if (!response?.error && Array.isArray(response?.result?.tools)) return response.result;
  } catch { /* A missing catalog makes the thread ineligible for loaded reuse. */ }
}

class BuzzTurnTools {
  constructor(tools, signal, stopSignal, verify) {
    this.tools = tools;
    this.signal = signal;
    this.stopSignal = stopSignal;
    this.verify = verify;
    this.calls = new Map();
    this.waiters = new Set();
    this.inFlight = new Map();
  }

  check() {
    this.signal.throwIfAborted();
    if (this.finished) throw new Error("This Buzz tool bridge's Codex turn ended.");
  }

  started(turnId) {
    this.turnId = turnId;
    for (const wake of this.waiters) wake();
  }

  observe({ turnId, item }, completed) {
    if (this.finished || !this.verify || !this.turnId || this.turnId !== turnId ||
        item?.type !== "mcpToolCall" || item.server !== BRIDGE_NAME) return;
    if (completed) this.calls.set(item.id, { used: true });
    else if (!this.calls.has(item.id))
      this.calls.set(item.id, { name: item.tool, arguments: stableJson(item.arguments ?? {}) });
    for (const wake of this.waiters) wake();
  }

  finish() {
    this.finished = true;
    for (const wake of this.waiters) wake();
    this.calls.clear();
  }

  async drain({ finalOnly = false } = {}) {
    const pending = [...this.inFlight].filter(([, final]) => !finalOnly || final).map(([call]) => call);
    if (!pending.length || this.stopSignal.aborted) return;
    let stopWaiting;
    const stopped = new Promise((resolve) => {
      stopWaiting = resolve;
      this.stopSignal.addEventListener("abort", stopWaiting, { once: true });
    });
    try { await Promise.race([Promise.allSettled(pending), stopped]); }
    finally { this.stopSignal.removeEventListener("abort", stopWaiting); }
  }

  async handle(message) {
    this.check();
    if (message?.method !== "tools/call") return this.tools(message);
    if (!this.threadId) throw new Error("No active Codex turn for this Buzz tool call.");
    if (this.verify) await this.authorize(message.params);
    this.check();
    const pending = this.tools(message);
    this.inFlight.set(pending, isFinalBuzzSend(message));
    try { return await pending; }
    finally { this.inFlight.delete(pending); }
  }

  async authorize(params) {
    // The HTTP and stdout messages cross different host channels. Bind a
    // waiting call to this turn object even if its HTTP message arrives first.
    const { callId, "x-codex-turn-metadata": meta } = params?._meta ?? {};
    const mismatch = new Error("Buzz tool call does not match an active Codex call.");
    if (typeof callId !== "string" || typeof meta?.turn_id !== "string" || meta.thread_id !== this.threadId)
      throw mismatch;
    const find = () => {
      this.check();
      if (this.turnId && this.turnId !== meta.turn_id) throw mismatch;
      return this.calls.get(callId);
    };
    if (!find()) {
      await new Promise((resolve, reject) => {
        const settle = (callback, value) => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          callback(value);
        };
        const wake = () => {
          try { if (find()) settle(resolve); }
          catch (error) { settle(reject, error); }
        };
        const timer = setTimeout(() => settle(reject, mismatch), MCP_CALL_MATCH_MS);
        this.waiters.add(wake);
      });
    }
    const call = find();
    if (!call || call.used || call.name !== params.name || call.arguments !== stableJson(params.arguments ?? {}))
      throw mismatch;
    call.used = true;
  }
}

export function settings(raw = {}) {
  const text = (key, fallback = "") =>
    typeof raw?.[key] === "string" ? raw[key] : fallback;
  return {
    workspace: text("workspace", DEFAULT_WORKSPACE),
    instructions: text("instructions"),
    model: text("model").trim(),
    effort: text("effort").trim(),
    scope: raw?.scope === "channel" ? "channel" : "thread",
    sandbox: ["read-only", "workspace-write", "danger-full-access"].includes(raw?.sandbox)
      ? raw.sandbox : "workspace-write",
  };
}

export function withSyncedSettings(config, synced) {
  // Buzz validates the synced artifact against this schema. Instructions have
  // their own artifact; workspace and access settings stay on this device.
  const defaults = settings();
  return { ...config, ...Object.fromEntries(Object.keys(SYNCED_SETTINGS_SCHEMA).map((key) =>
    [key, Object.hasOwn(synced, key) ? synced[key] : defaults[key]])) };
}

export function validate(config) {
  if (!/^(\/|~\/|[A-Za-z]:[\\/])/.test(config.workspace.trim()))
    throw new Error("Workspace must be an absolute path or start with ~/.");
  if (/[\x00-\x1f]/.test(config.workspace))
    throw new Error("Workspace cannot contain control characters.");
}

// Buzz resolves ownership before delivery. Keep its reserved fields out of
// editable settings so an older draft can't overwrite a newer card save.
function inheritedNames(config) {
  const list = config?.mcpServers;
  if (config?.mcpPaused != null || list === undefined) return [];
  if (!Array.isArray(list?.servers) || !Array.isArray(list.enabledInherited) ||
      !list.enabledInherited.every(name => typeof name === "string"))
    throw new Error("Reset the unreadable MCP list in agent settings.");
  if (list.servers.some(server => server?.enabled !== false))
    throw new Error("Disable or remove custom MCP servers in Buzz. Use your Codex config instead. This plugin cannot read Buzz MCP secrets.");
  return [...new Set(list.enabledInherited)].sort();
}

export function threadParams(config, cwd, systemPrompt, normalized, bridge, inherited = inheritedNames(config)) {
  // config/read emits null for unset options. JSON overrides turn null into
  // empty TOML strings, which are invalid for fields such as tool_timeout_sec.
  const withoutUnset = (value) => {
    if (Array.isArray(value)) return value.map(withoutUnset);
    if (value && typeof value === "object") return Object.fromEntries(
      Object.entries(value).filter(([, item]) => item != null).map(([key, item]) => [key, withoutUnset(item)]),
    );
    return value;
  };
  const servers = withoutUnset(normalized?.mcp_servers ?? {});
  if (Object.hasOwn(servers, BRIDGE_NAME))
    throw new Error(`Rename the configured ${BRIDGE_NAME} MCP server; this name is reserved for Buzz.`);
  const selected = new Set(inherited);
  for (const [name, server] of Object.entries(servers))
    if (!selected.has(name)) server.enabled = false;
  return {
    cwd,
    ...(config.model || normalized?.model ? { model: config.model || normalized.model } : {}),
    developerInstructions: systemPrompt,
    // Unattended runs must not stall waiting for an invisible permission dialog.
    approvalPolicy: "never",
    sandbox: config.sandbox,
    config: {
      ...(config.effort ? { model_reasoning_effort: config.effort } : {}),
      mcp_servers: {
        ...servers,
        [BRIDGE_NAME]: {
          url: bridge.url,
          http_headers: Object.fromEntries(bridge.headers.map(({ name, value }) => [name, value])),
          enabled: true,
          required: true,
          // Buzz's host-bound catalog includes unannotated read and write tools.
          // Let the host enforce this agent's permissions; leave external MCP
          // approval policies exactly as configured above.
          default_tools_approval_mode: "approve",
        },
      },
    },
  };
}

async function digestSystem(system) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(system));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function currentContext(system) {
  const text = "This is the current Buzz context. It replaces earlier Buzz agent instructions, team guidance and core memory, " +
    "including values that are now empty or absent.\n\n" + system;
  const chunks = [];
  let value = "", size = 0;
  for (const character of text) {
    const point = character.codePointAt(0);
    const bytes = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (size + bytes > 4000) { chunks.push(value); value = ""; size = 0; }
    value += character; size += bytes;
  }
  chunks.push(value);
  // Codex truncates an individual application-context value over 4,000 bytes.
  return Object.fromEntries(chunks.map((value, index) =>
    [`buzz.context.${String(index).padStart(4, "0")}`, { kind: "application", value }]));
}

export function turnParams(opened, text, system) {
  const model = typeof opened.model === "string" && opened.model ? opened.model : null;
  const effort = typeof opened.reasoningEffort === "string" && opened.reasoningEffort
    ? opened.reasoningEffort : null;
  const context = `<buzz-runtime>\n${JSON.stringify({ model, reasoning_effort: effort })}\n` +
    "These are this turn's Codex settings. A null value means Codex did not report an explicit value; do not guess it.\n" +
    `</buzz-runtime>\n\n${text}`;
  return {
    threadId: opened.thread.id,
    input: [{ type: "text", text: context }],
    ...(system === undefined ? {} : { additionalContext: currentContext(system) }),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

function modelUnavailable(failure, model) {
  // Codex 0.179 can return a provider's JSON body as the entire message
  // with "other", including the ChatGPT account restriction. Inspect only
  // the provider error fields, never logs, tool output or additionalDetails.
  let message = text(failure.message).trim();
  let body;
  if (message.startsWith("{")) {
    try { body = JSON.parse(message); } catch { /* Still check the RPC code. */ }
    message = text(body?.detail ?? body?.error?.message).trim();
  }

  // Check all layers before accepting model evidence. An outer 401/429 or
  // a provider authentication or quota error overrides a nested model code.
  for (const source of [failure, failure.data, failure.data?.error, body, body?.error]) {
    if (!source) continue;
    const { codexErrorInfo, code, type, status, statusCode, httpStatusCode } = source;
    if (codexErrorInfo != null && !["other", "badRequest", "modelNotFound"].includes(codexErrorInfo)) return false;
    if ([code, status, statusCode, httpStatusCode].some((value) => [401, 429, "401", "429"].includes(value))) return false;
    if ([code, type].some((value) => typeof value === "string" &&
        !["invalid_request_error", "unsupported_model", "model_not_available", "model_not_found"].includes(value))) return false;
  }
  if ([failure.codexErrorInfo, failure.data?.codexErrorInfo].includes("modelNotFound")) return true;
  if ([failure.code, failure.data?.code, failure.data?.error?.code, body?.error?.code].includes("model_not_found")) return true;

  // Match a denial of this model itself. Unsupported options, tools and
  // input types often mention the model too.
  const match = /^(?:the )?model ['"`]?([^\s'"`]+)['"`]? (.+)$/i.exec(message) ??
    /^(?:the )?['"`]?([^\s'"`]+)['"`]? model (.+)$/i.exec(message);
  if (!match || match[1] !== model) return false;
  const reason = match[2].toLowerCase().replace(/\.$/, "");
  return /^(?:does not exist(?: or you do not have access to it)?|was not found|has been retired|is retired)$/.test(reason) ||
    /^is (?:no longer available|unavailable|not available|not supported|unsupported)(?: for (?:your|this) account)?$/.test(reason) ||
    reason === "is not supported when using codex with a chatgpt account";
}

class SignedOut extends Error {
  constructor(missing = false) {
    super("Sign in again with `codex login` on this computer or update your Codex API key. " +
      "Buzz 1.0.21+ can offer to resume interrupted mentions after sign-in.");
    this.missing = missing;
  }
}

function authFailure(failure) {
  let message = text(failure.message).trim(), body;
  if (message.startsWith("{")) {
    try { body = JSON.parse(message); } catch { return false; }
    message = text(body?.detail ?? body?.error?.message).trim();
  }
  // Only inspect Codex RPC and model response fields. A tool can itself
  // report 401, and additionalDetails may contain unrelated service errors.
  let auth = false;
  for (const source of [failure, failure.data, failure.data?.error, body, body?.error]) {
    if (!source) continue;
    const { codexErrorInfo: info, code, type, status, statusCode, httpStatusCode } = source;
    if (info?.httpConnectionFailed?.httpStatusCode === 401 || info === "unauthorized") auth = true;
    else if (info != null && !["other", "badRequest"].includes(info)) return false;
    if ([code, status, statusCode, httpStatusCode].some((value) => Number(value) > 401)) return false;
    for (const value of [code, type]) {
      if (typeof value !== "string" || ["invalid_request_error", "401", "400"].includes(value)) continue;
      if (!/^(?:invalid_api_key|token_expired|refresh_token_(?:expired|reused|invalidated)|authentication_error)$/.test(value)) return false;
      auth = true;
    }
  }
  const reason = message.split(", url:")[0];
  if (/quota|rate[_ -]?limit|usage[_ -]?limit|too many requests|\bmodel\b|\bmcp\b|\btool\b|\b(?:429|5\d\d)\b/i.test(reason)) return false;
  return auth || /^(?:Missing bearer or basic authentication\b|Incorrect API key provided\b|Your access token could not be refreshed\b[^.\n]*\. Please (?:log out and )?sign in again\b)/i.test(message);
}

function codexFailure(failure, fallback, attemptedModel, checkAuth) {
  const auth = failure && authFailure(failure);
  if (checkAuth && auth) return new SignedOut();
  const message = failure?.message || fallback;
  // A custom provider cannot renew through Codex login. Its failure can
  // still contain credentials in a URL or in the provider response body.
  if (auth || failure?.codexErrorInfo?.httpConnectionFailed?.httpStatusCode === 401 ||
      /(?:Incorrect|Invalid) API key|Missing bearer or basic authentication|\b401 Unauthorized\b/i.test(message))
    return new Error("Check your model provider credentials and try again.");
  const model = text(attemptedModel).trim();
  return model && failure && modelUnavailable(failure, model)
    ? new ModelUnavailable(message, model) : new Error(message);
}

function environment(agent) {
  // Creation and login probes have no agent identity. Usage bypasses this
  // helper entirely because its scan is shared across agents.
  if (!agent) return { secrets: ["agent-env"] };
  if (agent.protection || (agent.place && agent.place !== "here") ||
      (agent.type && agent.type !== "digital.panos.buzz-plugin-codex-with-mcp/codex-mcp")) return {};
  return { secrets: ["agent-env"], ...(agent.pubkey && { envAgent: agent.pubkey }) };
}

export class CodexRpc {
  constructor(spawn, options = {}, requestTimeoutMs = 45_000) {
    this.spawn = spawn;
    this.options = options;
    this.requestTimeoutMs = requestTimeoutMs;
    this.next = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.fragments = [];
    this.frameBytes = 0;
    this.writes = Promise.resolve();
  }

  async open(makeRoom) {
    this.openedAt = Date.now();
    const options = {
      ...this.options,
      ...(makeRoom ? { makeRoom } : {}),
      onStdout: (chunk) => this.read(chunk),
      // stderr can contain server credentials. Do not retain it or publish it.
      onStderr: () => {},
    };
    try {
      this.process = await this.spawn("codex", options);
    } catch (error) {
      // Through Buzz 1.0.21 the native host refuses external agent-env
      // before launching. Surface ownership, process limit and other failures.
      if (error !== "That secret is not available to this process" ||
          options.secrets?.length !== 1 || options.secrets[0] !== "agent-env") throw error;
      if (this.closing) throw this.failure;
      makeRoom?.signal.throwIfAborted();
      const { secrets, envAgent, ...legacy } = options;
      this.process = await this.spawn("codex", legacy);
    }
    void this.process.exited.then(
      (code) => this.fail(new Error(`Codex exited (${code ?? "signal"}). Check local Codex and MCP configuration.`)),
      () => this.fail(new Error("The Codex process failed.")),
    );
    if (this.closing) {
      await this.process.kill();
      throw this.failure;
    }
    const initialized = await this.request("initialize", {
      clientInfo: { name: "buzz_codex_mcp", title: "Codex with MCP", version: PLUGIN_VERSION },
      capabilities: { experimentalApi: true },
    });
    // Older clients need a fresh bridge per turn without matching MCP call metadata.
    this.supportsTurnMetadata = codexProtocolAtLeast(initialized?.userAgent, 172);
    // Before the 0.179.0 protocol floor an empty list may mean the server
    // silently ignored an unsupported global subagent query.
    this.trustEmptySubagentList = codexProtocolAtLeast(initialized?.userAgent, 179);
    await this.send({ method: "initialized" });
    return this;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  read(chunk, limit = MAX_FRAME) {
    try {
      let start = 0;
      while (!this.failure && start < chunk.length) {
        const newline = chunk.indexOf("\n", start);
        const part = chunk.slice(start, newline < 0 ? chunk.length : newline);
        // Buzz delivers complete UTF-8 characters. Inline base64 needs no encoding.
        this.frameBytes += /[^\x00-\x7f]/.test(part) ? frameEncoder.encode(part).length : part.length;
        if (this.frameBytes > limit) throw new FrameTooLarge();
        if (part) this.fragments.push(part);
        if (newline < 0) return;
        const line = this.fragments.length === 1 ? this.fragments[0] : this.fragments.join("");
        this.fragments.length = 0;
        this.frameBytes = 0;
        start = newline + 1;
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        if (message.id != null && !message.method) {
          const waiter = this.pending.get(message.id);
          if (!waiter) continue;
          this.pending.delete(message.id);
          clearTimeout(waiter.timer);
          if (message.error) waiter.reject(codexFailure(message.error, "Codex request failed.", waiter.model, waiter.checkAuth));
          else waiter.resolve(message.result);
        } else if (message.id != null && message.method) {
          // Never approve an action on behalf of an absent human.
          const approval = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"];
          void this.send(approval.includes(message.method)
            ? { id: message.id, result: { decision: "decline" } }
            : { id: message.id, error: { code: -32601, message: "Interactive requests are unavailable in this Buzz plugin." } },
          ).catch((error) => this.fail(error));
        } else {
          for (const listener of this.listeners) listener(message);
        }
      }
    } catch (error) {
      this.fail(error instanceof SyntaxError ? new Error("Codex returned invalid JSON.") : error);
      void this.close();
    }
  }

  send(message, request) {
    if (this.failure) return Promise.reject(this.failure);
    const data = `${JSON.stringify(message)}\n`;
    const write = this.writes.then(async () => {
      if (this.failure) throw this.failure;
      if (!this.process) throw new Error("Codex is not connected.");
      // A response can arrive before the previous native write settles.
      // Hand off only when this request can write its first chunk.
      if (request) {
        if (!this.pending.has(message.id)) return; // Timed out while queued.
        request.beforeWrite?.();
      }
      // Keep each native host write below its 1 MiB limit and never interleave frames.
      for (let start = 0; start < data.length;) {
        let end = Math.min(start + 64 * 1024, data.length);
        // Each native write encodes its string separately. Keep a UTF-16
        // surrogate pair together so an emoji is not replaced during encoding.
        const last = data.charCodeAt(end - 1);
        if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
        await this.process.write(data.slice(start, end));
        start = end;
      }
    });
    this.writes = write.catch(() => {});
    return write;
  }

  request(method, params = {}, timeoutMs = this.requestTimeoutMs, beforeWrite) {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex ${method} timed out.`));
      }, timeoutMs);
      const model = ["thread/start", "thread/resume", "turn/start"].includes(method) ? params.model : undefined;
      const checkAuth = ["account/read", "thread/start", "thread/resume", "turn/start"].includes(method) &&
        this.requiresOpenaiAuth !== false;
      const request = { resolve, reject, timer, beforeWrite, model, checkAuth };
      this.pending.set(id, request);
      void this.send({ id, method, params }, request).catch((error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  fail(problem) {
    if (this.failure) return;
    this.fragments.length = 0;
    this.frameBytes = 0;
    const error = asError(problem);
    this.failure = error;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
    for (const listener of this.listeners)
      listener({ method: "connection/closed", params: { message: error.message } });
  }

  close() {
    if (this.closing) return this.closing;
    this.fail(new Error("Codex connection closed."));
    this.closing = (async () => {
      if (!this.process) return;
      const timer = setTimeout(() => void this.process.kill(), 1000);
      try {
        await this.process.end().catch(() => this.process.kill());
        await this.process.exited;
      } finally {
        clearTimeout(timer);
      }
    })();
    return this.closing;
  }
}

export async function readModelCatalog(host, workspace, signal = new AbortController().signal, agent) {
  let rpc;
  const stop = () => { void rpc?.close().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    validate(settings({ workspace }));
    signal.throwIfAborted();
    const cwd = await host.resolveDirectory(workspace.trim(), { create: false });
    signal.throwIfAborted();
    rpc = new CodexRpc(host.spawn.bind(host), { cwd, ...environment(agent) });
    await rpc.open();
    const { config } = await rpc.request("config/read", { cwd });
    const models = new Map(), cursors = new Set();
    let cursor;
    do {
      signal.throwIfAborted();
      const page = await rpc.request("model/list", { cursor, limit: 100, includeHidden: false });
      for (const model of page.data ?? []) {
        if (model.hidden || typeof model.model !== "string" || !model.model) continue;
        models.set(model.model, {
          value: model.model, label: model.displayName || model.model,
          isDefault: model.isDefault === true,
          defaultEffort: model.defaultReasoningEffort,
          efforts: (model.supportedReasoningEfforts ?? []).map((item) => item.reasoningEffort)
            .filter((effort) => typeof effort === "string"),
        });
      }
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error("Codex repeated a model catalog page.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    if (!models.size) throw new Error("Codex returned no available models.");
    signal.throwIfAborted();
    const choices = [...models.values()];
    const defaultModel = config.model || choices.find((model) => model.isDefault)?.value || "";
    return {
      models: choices, defaultModel,
      configuredEffort: config.model_reasoning_effort || "",
      defaultEffort: config.model_reasoning_effort || models.get(defaultModel)?.defaultEffort || "",
    };
  } finally {
    signal.removeEventListener("abort", stop);
    await rpc?.close();
  }
}

const effortLabel = (value) => ({ none: "None", minimal: "Minimal", low: "Low", medium: "Medium",
  high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra" })[value] || value;

export function modelChoices(catalog, config) {
  const current = catalog.models.find((model) => model.value === (config.model || catalog.defaultModel));
  const inherited = catalog.models.find((model) => model.value === catalog.defaultModel);
  const models = [{ value: "", label: inherited || catalog.defaultModel
    ? `${inherited?.label || catalog.defaultModel} · Default` : "Codex default" }, ...catalog.models];
  if (config.model && !models.some((model) => model.value === config.model))
    models.push({ value: config.model, label: `${config.model} · Saved` });
  const defaultEffort = catalog.configuredEffort || current?.defaultEffort || (!config.model ? catalog.defaultEffort : "");
  const unsupportedDefault = !!defaultEffort && !!current?.efforts.length && !current.efforts.includes(defaultEffort);
  const efforts = [{ value: "", label: defaultEffort
    ? `${effortLabel(defaultEffort)} · Default${unsupportedDefault ? " (unsupported)" : ""}` : "Model default",
    disabled: unsupportedDefault },
    ...(current?.efforts ?? []).map((value) => ({ value, label: effortLabel(value) }))];
  if (config.effort && !efforts.some((effort) => effort.value === config.effort))
    efforts.push({ value: config.effort, label: `${effortLabel(config.effort)} · Saved` });
  return { models, efforts };
}

export function changeModel(config, catalog, model) {
  const next = catalog.models.find((item) => item.value === (model || catalog.defaultModel));
  let effort = next?.efforts.includes(config.effort) ? config.effort : "";
  if (!effort && next && catalog.configuredEffort && !next.efforts.includes(catalog.configuredEffort))
    effort = next.defaultEffort || "";
  return { ...config, model, effort };
}

// Renamed and adapted from Buzz's shellCommand helper. Copyright 2026 Block, Inc.
// Apache-2.0. See README.md for the license and NOTICE.md for attribution. Display only.
export function displayCommand(command) {
  const quoted = command.match(/^\S*sh -lc (?:'([\s\S]*)'|"([\s\S]*)")$/);
  if (!quoted) return command;
  return quoted[1] !== undefined ? quoted[1].replaceAll(`'"'"'`, "'").replaceAll(`'\\''`, "'")
    : quoted[2].replace(/\\([\\"$`])/g, "$1");
}

// Small, bounded Markdown subset for the external plugin contract, which does
// not expose Buzz's internal Markdown component. All rendering uses text nodes.
export function transcriptInline(text) {
  if (text.length > 100_000 || /`{64}/.test(text)) return [{ type: "text", text }];
  const parts = [], pattern = /(`+)([^`\n]+)\1|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|(^|[\s(])((?:~\/|\.{1,2}\/|\/|[A-Za-z]:\\)[^\s<>`"'()]+)/g;
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > offset) parts.push({ type: "text", text: text.slice(offset, match.index) });
    if (match[2]) parts.push({ type: "code", text: match[2] });
    else if (match[3] || match[4]) parts.push({ type: "strong", text: match[3] || match[4] });
    else if (match[5]) parts.push({ type: "em", text: match[5] });
    else {
      if (match[6]) parts.push({ type: "text", text: match[6] });
      const path = match[7].replace(/[.,;:!?]+$/, "");
      parts.push({ type: "code", text: path });
      if (path.length < match[7].length) parts.push({ type: "text", text: match[7].slice(path.length) });
    }
    offset = match.index + match[0].length;
  }
  if (offset < text.length) parts.push({ type: "text", text: text.slice(offset) });
  return parts;
}

export function transcriptBlocks(text) {
  if (text.length > 100_000) return [{ type: "plain", text }];
  const lines = text.replace(/\r\n/g, "\n").split("\n"), blocks = [];
  const fence = (line) => line.match(/^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)\s*$/);
  const list = (line) => line.match(/^\s{0,3}([-+*]|\d+[.)])\s+(.+)$/);
  const heading = (line) => line.match(/^(#{1,6})\s+(.+)$/);
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].trim()) { i++; continue; }
    const opened = fence(lines[i]);
    if (opened) {
      const code = []; i++;
      while (i < lines.length) {
        const closed = lines[i].match(/^ {0,3}(`{3,}|~{3,})\s*$/);
        if (closed && closed[1][0] === opened[1][0] && closed[1].length >= opened[1].length) break;
        code.push(lines[i++]);
      }
      if (i < lines.length) i++;
      blocks.push({ type: "code", text: code.join("\n"), language: opened[2] });
      continue;
    }
    const title = heading(lines[i]);
    if (title) { blocks.push({ type: "heading", level: title[1].length, text: title[2] }); i++; continue; }
    const first = list(lines[i]);
    if (first) {
      const ordered = /^\d/.test(first[1]), items = [];
      while (i < lines.length) {
        const next = list(lines[i]);
        if (!next || /^\d/.test(next[1]) !== ordered) break;
        items.push(next[2]); i++;
      }
      blocks.push({ type: "list", ordered, start: ordered ? parseInt(first[1], 10) : undefined, items });
      continue;
    }
    const prose = [lines[i++]];
    while (i < lines.length && lines[i].trim() && !fence(lines[i]) && !heading(lines[i]) && !list(lines[i])) prose.push(lines[i++]);
    blocks.push({ type: "paragraph", text: prose.join("\n") });
  }
  return blocks;
}

const text = (value) => typeof value === "string" ? value : "";
const display = (value) => value == null ? "" : typeof value === "string" ? value : JSON.stringify(value, null, 2);
const itemTitle = (type) => text(type).replace(/([a-z])([A-Z])/g, "$1 $2") || "Activity";
const promptText = (item) => (item.content ?? []).map((part) =>
  text(part.text) || (part.type === "text" ? "" : `[${part.type}]`)).join("\n");

function filePatch({ path, kind, diff }) {
  const file = text(path);
  const type = typeof kind === "string" ? kind : kind?.type;
  const content = text(diff);
  if (type === "add" || type === "delete") {
    if (!file) return "";
    const added = type === "add";
    const header = `diff --git a/${file} b/${file}\n${added ? "new" : "deleted"} file mode 100644`;
    if (!content) return header;

    // Codex sends the entire file here, even when its contents look like a patch.
    const lines = content.replace(/\n$/, "").split("\n");
    const sign = added ? "+" : "-";
    return [
      header,
      added ? "--- /dev/null" : `--- a/${file}`,
      added ? `+++ b/${file}` : "+++ /dev/null",
      added ? `@@ -0,0 +1,${lines.length} @@` : `@@ -1,${lines.length} +0,0 @@`,
      lines.map((line) => sign + line).join("\n"),
    ].join("\n");
  }

  const patch = content.replace(/(?:\n\n|^)Moved to: [^\n]*\n?$/, "").replace(/\n$/, "");
  if (!file || patch.startsWith("diff --git ")) return patch;
  const move = text(kind?.move_path);
  const target = move || file;
  const header = `diff --git a/${file} b/${target}`;
  if (/^@@\s+-\d+/m.test(patch)) {
    const paths = /^--- [^\n]*\n\+\+\+ /.test(patch) ? "" : `--- a/${file}\n+++ b/${target}\n`;
    return `${header}\n${paths}${patch}`;
  }
  return move ? `${header}\nrename from ${file}\nrename to ${move}` : patch;
}

const fileChanges = (item) => Array.isArray(item.changes)
  ? item.changes.filter((change) => change && typeof change === "object") : [];
const fileChangeOutput = (changes) => changes.map(filePatch).filter(Boolean).join("\n");

function transcriptRequest(raw) {
  const quoted = [...raw.matchAll(/^Request: (".*")$/gm)].at(-1)?.[1];
  try { if (quoted) return JSON.parse(quoted); } catch { /* Keep the original prompt. */ }
  return raw;
}

export function transcriptItem(item) {
  const result = { id: item.id, status: text(item.status), title: "Activity", text: "", detail: "", format: "markdown", detailFormat: "code" };
  switch (item.type) {
    case "userMessage": {
      const raw = promptText(item);
      const request = transcriptRequest(raw);
      return { ...result, title: "Request", text: request, detail: request === raw ? "" : raw };
    }
    case "agentMessage": return text(item.text).trim() ? { ...result, title: "Response", text: text(item.text) } : undefined;
    case "reasoning": {
      const summary = (item.summary ?? []).map(text).filter((value) => value.trim()).join("\n\n");
      return summary ? { ...result, title: "Thinking", detail: summary, detailFormat: "markdown" } : undefined;
    }
    case "commandExecution": return { ...result, title: "Command", format: "code", text: displayCommand(text(item.command)), detail: text(item.aggregatedOutput) };
    case "fileChange": return { ...result, title: "File changes", detail: fileChangeOutput(fileChanges(item)) };
    case "mcpToolCall":
    case "dynamicToolCall": return { ...result, title: [item.server || item.namespace, item.tool].filter(Boolean).join(" · ") || "Tool call",
      detail: [display(item.arguments), display(item.error ?? item.result ?? item.contentItems)].filter(Boolean).join("\n\n") };
    case "plan": return { ...result, title: "Plan", text: text(item.text) };
    case "webSearch": return { ...result, title: "Web search", detail: display(item.action ?? item.query) };
    case "contextCompaction": return { ...result, title: "Context compacted" };
    default: return { ...result, title: itemTitle(item.type),
      text: "Details for this activity are unavailable in this viewer." };
  }
}

const isSourceSection = ({ tag }) => tag === "buzz-event" || tag === "new-message-arrived-while-you-were-working";

// The source section begins with the triggering event's JSON record.
function sourceEvent({ body }) {
  try { return JSON.parse(body.split("\n", 1)[0]); } catch { /* Older framing may be plain text. */ }
}

const buzzEventId = (value) => /^[0-9a-f]{64}$/.test(text(value)) ? value : undefined;
const timestamp = (value) => Number.isFinite(value) && value > 0 ? value : undefined;
const duration = (value) => Number.isFinite(value) && value >= 0 ? value : undefined;
const TURN_OUTCOMES = new Map([["completed", "ended"], ["interrupted", "stopped"], ["failed", "error"]]);

function splitPrompt(raw) {
  const sections = [], loose = [];
  let section;
  for (const line of raw.split(/\r?\n/)) {
    if (section) {
      if (line === `</${section.tag}>`) {
        sections.push({ tag: section.tag, body: section.lines.join("\n") });
        section = undefined;
      } else section.lines.push(line);
      continue;
    }
    const tag = /^<([a-z][a-z0-9-]*)(?:\s[^<>]*)?>$/.exec(line)?.[1];
    if (tag) section = { tag, lines: [], opening: line };
    else loose.push(line);
  }
  if (section) loose.push(section.opening, section.lines.join("\n"));
  const plain = loose.join("\n").trim();
  if (plain) sections.push({ tag: "text", body: plain });
  return sections;
}

function hostTranscriptItem({ item, startedAtMs, completedAtMs, outputDeferred }, steer) {
  const started = timestamp(startedAtMs);
  const base = { id: item.id, at: started ?? timestamp(completedAtMs) ?? 0 };
  const tool = (fields) => {
    const elapsed = duration(item.durationMs);
    const completedAt = started && (timestamp(completedAtMs) ?? (elapsed === undefined ? undefined : started + elapsed));
    const status = item.status === "inProgress" ? "in_progress" : item.status === "declined" ? "failed" : item.status;
    return { ...base, at: started ?? 0, type: "tool", toolCallId: item.id, kind: "other",
      status: status || "completed", input: "", output: "", diffs: [], paths: [],
      truncated: outputDeferred === true, ...(completedAt && { completedAt }), ...fields };
  };
  switch (item.type) {
    case "userMessage": {
      const raw = promptText(item);
      const sections = splitPrompt(raw);
      const source = sections.find(isSourceSection);
      const event = source && sourceEvent(source);
      const framed = source?.body ?? raw;
      const request = transcriptRequest(framed);
      const author = text(event?.display_name) || text(event?.username) || text(event?.author);
      const authorPubkey = buzzEventId(event?.pubkey);
      return { ...base, type: "prompt", text: request !== framed
        ? request : text(event?.content) || sections.find(({ tag }) => tag === "text")?.body || raw,
        ...(author && { author }), ...(authorPubkey && { authorPubkey }), sections, steer };
    }
    case "agentMessage":
      return text(item.text).trim() ? { ...base, type: "message", text: item.text } : undefined;
    case "reasoning": {
      const summary = (item.summary ?? []).map(text).filter((part) => part.trim()).join("\n\n");
      return summary ? { ...base, type: "thought", text: summary } : undefined;
    }
    case "commandExecution":
      return tool({ title: displayCommand(text(item.command)) || "Command", kind: "execute", output: text(item.aggregatedOutput) });
    case "fileChange": {
      const changes = fileChanges(item);
      return tool({ title: "Edit files", kind: "edit",
        paths: changes.map(({ path }) => text(path)).filter(Boolean),
        output: fileChangeOutput(changes) });
    }
    case "mcpToolCall":
    case "dynamicToolCall": {
      const server = item.server || item.namespace;
      const buzz = server === BRIDGE_NAME || (item.type === "dynamicToolCall" && server === "buzz");
      const failed = item.success === false || item.status === "failed" || item.status === "declined" ||
        item.result?.isError === true || !!item.error;
      if (buzz && BUZZ_MESSAGE_TOOLS.has(item.tool) && !failed && item.status !== "inProgress") {
        const content = item.result?.content ?? item.contentItems;
        const receipt = Array.isArray(content) && content.map((part) =>
          /^sent ([0-9a-f]{64})\b/.exec(text(part?.text))?.[1]).find(Boolean);
        if (receipt) return { ...base, type: "message",
          text: text(item.arguments?.text) || "Buzz reply", posted: true, messageId: receipt };
      }
      const title = buzz && item.tool ? `Buzz · ${text(item.tool).replaceAll("_", " ")}`
        : [server, item.tool].filter(Boolean).join(" · ") || "Tool call";
      return tool({ title, input: display(item.arguments),
        output: display(item.error ?? item.result ?? item.contentItems), ...(failed && { status: "failed" }) });
    }
    case "webSearch":
      return tool({ title: "Web search", kind: "fetch", input: text(item.query), output: display(item.action) });
    case "plan": return { ...base, type: "status", text: text(item.text) || "Plan" };
    case "contextCompaction": return { ...base, type: "status", text: "Context compacted" };
    default: return { ...base, type: "status", text: itemTitle(item.type) };
  }
}

function hostTranscriptTurns(history, saved, previous) {
  const prior = new Map(previous.map((turn) => [turn.turnId, turn]));
  return history.turns.map((turn, index) => {
    const { items } = turn;
    const sections = items.flatMap((item) => item.type === "prompt" ? item.sections : []);
    // Only source sections can focus this turn. History sections quote earlier events.
    const triggeringEventIds = [...new Set(sections.filter(isSourceSection)
      .map((section) => buzzEventId(sourceEvent(section)?.id)).filter(Boolean))];
    const context = sections.find(({ tag }) => tag === "context")?.body ?? "";
    const threadRootId = buzzEventId(/^Thread root: (\S+)$/m.exec(context)?.[1]) ?? saved.root ?? null;
    const elapsed = duration(turn.durationMs);
    const outcome = TURN_OUTCOMES.get(turn.status);
    const completedAt = (timestamp(turn.completedAt) ?? 0) * 1000;
    // Recover the start from a recorded completion and duration when possible.
    // The host needs both timestamps to display an elapsed time.
    const derivedStart = outcome && elapsed !== undefined && completedAt > elapsed ? completedAt - elapsed : 0;
    const startedAt = (timestamp(turn.startedAt) ?? 0) * 1000 || derivedStart;
    const endedAt = outcome && startedAt && (completedAt ||
      (elapsed === undefined ? undefined : startedAt + elapsed));
    const old = prior.get(turn.id);
    const next = { turnId: turn.id, sessionId: saved.threadId, channelId: saved.channelId, threadRootId,
      triggeringEventIds, config: [], startedAt, partial: false, items,
      newSession: index === 0 && !history.more,
      ...(endedAt && { endedAt }), ...(outcome && { outcome }),
      ...(turn.status === "interrupted" && { stopReason: "interrupted" }),
      ...(text(turn.error?.message) && { error: turn.error.message }) };
    return old && JSON.stringify(old) === JSON.stringify(next) ? old : next;
  });
}

async function readThreadHistory(host, saved, { signal = new AbortController().signal, native, held, agent } = {}) {
  const anchor = held?.at(-1);
  if (held && anchor?.sessionId !== saved.threadId) return;
  let rpc;
  const stop = () => { void rpc?.close().catch(() => {}); };
  const open = async () => {
    signal.throwIfAborted();
    rpc = new CodexRpc(host.spawn.bind(host), { cwd: saved.cwd, ...environment(agent) });
    await rpc.open();
    signal.throwIfAborted();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    await open();
    const turns = [], cursors = new Set();
    let cursor, anchorIndex = -1;
    do {
      signal.throwIfAborted();
      const page = await rpc.request("thread/turns/list", { threadId: saved.threadId,
        limit: TRANSCRIPT_TURNS - turns.length, sortDirection: "desc", itemsView: "notLoaded", ...(cursor ? { cursor } : {}) });
      turns.push(...page.data);
      cursor = page.nextCursor;
      if (anchor) {
        anchorIndex = turns.findIndex(({ id }) => id === anchor.turnId);
        if (anchorIndex !== -1) break;
      }
      if (cursor && cursors.has(cursor)) throw new Error("Codex repeated a transcript page.");
      if (cursor) cursors.add(cursor);
      if (!page.data.length) break;
    } while (cursor && turns.length < TRANSCRIPT_TURNS);
    let more = !!cursor;
    if (anchor) {
      // The host falls back to a full read when the tail cannot extend its
      // current view, or when it needs to trim the Activity tab's turn limit.
      if (anchorIndex === -1 || held.length + anchorIndex > TRANSCRIPT_TURNS) return;
      more ||= turns.length > anchorIndex + 1;
      turns.length = anchorIndex + 1;
    }
    let size = 10;
    const loaded = [];
    for (const turn of turns) {
      const items = [], seen = new Set();
      let next, prompts = 0;
      for (;;) {
        signal.throwIfAborted();
        let page;
        try {
          page = await rpc.request("thread/items/list", { threadId: saved.threadId, turnId: turn.id,
            limit: size, ...(next ? { cursor: next } : {}) });
        } catch (error) {
          if (!(error instanceof FrameTooLarge) || size === 1) throw error;
          size = Math.ceil(size / 2);
          await rpc.close();
          await open();
          continue;
        }
        for (const entry of page.data) {
          const item = native ? hostTranscriptItem(entry, entry.item.type === "userMessage" && prompts++ > 0)
            : transcriptItem(entry.item);
          if (item) items.push(item);
        }
        next = page.nextCursor;
        if (next && seen.has(next)) throw new Error("Codex repeated a transcript item page.");
        if (next) seen.add(next);
        if (!page.data.length || !next) break;
      }
      loaded.push({ ...turn, items });
    }
    signal.throwIfAborted();
    return { turns: loaded.reverse(), more };
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    await rpc?.close();
  }
}

export function readTranscript(host, saved, signal) {
  return readThreadHistory(host, saved, { signal });
}

const usageMembership = (key, pubkey) => key === pubkey || key.startsWith(`${pubkey}@`);

function usageStart(sections, pubkey) {
  const context = sections.find(({ tag }) => tag === "context");
  if (!context || sections[0].tag !== "buzz-runtime" || !pubkey) return;
  const lines = context.body.split("\n");
  const field = (name) => {
    const prefix = `${name}: `;
    const matches = lines.filter((line) => line.startsWith(prefix));
    if (matches.length === 1) return matches[0].slice(prefix.length).trim();
  };
  const key = field("Agent");
  if (!key || !usageMembership(key, pubkey) || field("Scope") === "standalone") return;
  const channel = /^(?:.* \(#([^)\s]+)\)|(\S+))$/.exec(field("Channel") ?? "");
  const channelId = channel?.[1] ?? channel?.[2];
  if (!channelId) return; // Standalone turns have no conversation rollout.
  const root = field("Session scope") === "thread" ? buzzEventId(field("Thread root")) : undefined;
  const source = sections.find(isSourceSection);
  const requestLine = source?.body.split("\n").find((line) => line.startsWith("Request: "));
  let request;
  try {
    const event = source && sourceEvent(source);
    request = requestLine ? JSON.parse(requestLine.slice("Request: ".length)) : event?.content;
  } catch { /* Leave the title absent when the request could not be decoded. */ }
  const title = text(request).split(/\r?\n/, 1)[0].trim();
  return { pubkey, key, place: { channelId, ...(root && { root }), ...(title && { title }) } };
}

function usageTokens(usage) {
  const total = duration(usage.input_tokens);
  const cacheRead = duration(usage.cached_input_tokens);
  const cacheWrite = duration(usage.cache_write_input_tokens);
  const output = duration(usage.output_tokens);
  // Codex includes both cache counts in input_tokens. Keep the prompt total
  // when either count is unknown and uncached input cannot be derived.
  const input = total !== undefined && cacheRead !== undefined && cacheWrite !== undefined
    ? Math.max(0, total - cacheRead - cacheWrite) : undefined;
  return {
    ...(input !== undefined && { input }),
    ...(input === undefined && total !== undefined && { prompt: total }),
    ...(output !== undefined && { output }),
    ...(cacheRead !== undefined && { cacheRead }),
    ...(cacheWrite !== undefined && { cacheWrite }),
  };
}

function usageDigest(id, root) {
  let owner, pubkey, first = Infinity, last = 0, unreadable = 0, unfinished = false;
  let model = "";
  const models = new Map(), observations = [];
  function read(line, terminated) {
    if (!line.trim()) return true;
    let entry;
    try { entry = JSON.parse(line); } catch {
      if (terminated) unreadable++;
      else unfinished = true;
      return true;
    }
    const at = Date.parse(entry?.timestamp);
    const payload = entry?.payload;
    if (!payload || !Number.isFinite(at)) return true;
    first = Math.min(first, at);
    last = Math.max(last, at);
    if (root && !owner && entry.type === "response_item" && payload.type === "message") {
      const message = (Array.isArray(payload.content) ? payload.content : []).map((part) => text(part?.text)).join("\n");
      if (payload.role === "developer" && !pubkey) {
        pubkey = message.split(/\r?\n/).map((line) => /^You are .* \(pubkey ([0-9a-f]{64})\)/.exec(line))
          .find(Boolean)?.[1];
      }
      if (payload.role === "user") {
        const sections = splitPrompt(message);
        // The first routing envelope establishes the session's provenance.
        // A later matching prompt cannot claim a different harness's thread.
        if (sections.some(({ tag }) => tag === "context" || tag === "buzz-runtime")) {
          if (/^<buzz-runtime>\r?\n/.test(message)) owner = usageStart(sections, pubkey);
          if (!owner) return false;
        }
      }
    }
    if (entry.type === "turn_context" && text(payload.model)) {
      model = payload.model;
      if (payload.turn_id) models.set(payload.turn_id, model);
    }
    if (entry.type !== "token_usage_record" || !payload.usage ||
        (payload.thread_id && payload.thread_id !== id)) return true;
    const requestId = text(payload.response_id);
    observations.push({
      ...(requestId && { requestId }),
      at,
      model: text(payload.model) || models.get(payload.turn_id) || model || "codex",
      tokens: usageTokens(payload.usage),
    });
    return true;
  }
  return {
    read,
    result: (cut = false) => ({
      owner, first, last, unreadable, unfinished: unfinished || cut,
      observations: root && !owner ? [] : observations,
    }),
  };
}

// Keep the limit across simultaneous dashboard reads of different agents.
let usageFilesInFlight = 0;
const usageFileWaiters = [];
async function usageFile(host, { id, path, updatedAt }, root, signal) {
  if (typeof path !== "string" || !path.endsWith(".jsonl")) return;
  if (usageFilesInFlight < USAGE_READERS) usageFilesInFlight++;
  else await new Promise((resolve) => usageFileWaiters.push(resolve));
  try {
    signal.throwIfAborted();
    const digest = usageDigest(id, root);
    const decoder = new TextDecoder();
    let tail = "";
    const read = (bytes, stream) => {
      const lines = (tail + decoder.decode(bytes, { stream })).split("\n");
      tail = lines.pop();
      return lines.every((line) => digest.read(line, true));
    };
    const readHost = async (load) => {
      try {
        const data = await load();
        signal.throwIfAborted();
        return data;
      } catch (error) {
        signal.throwIfAborted();
        // A filesystem failure belongs to this rollout. Keep native details
        // private and let the caller mark the session incomplete.
        if (error?.message === `${path} is larger than 50 MB`) return OVERSIZED_ROLLOUT;
      }
    };
    if (typeof host.readFilePage === "function") {
      let offset = 0, size;
      // Take the size from the first page so an active rollout cannot extend
      // this read indefinitely. A shorter file means the read is incomplete.
      do {
        signal.throwIfAborted();
        const end = Math.min(offset + USAGE_PAGE_BYTES, size ?? Infinity);
        const page = await readHost(() => host.readFilePage(path, offset, end));
        if (!page || page === OVERSIZED_ROLLOUT) {
          const partial = digest.result();
          // A failed page leaves its buffered line unverified. Keep only the
          // complete records already read, and only attribute a proven root.
          if (offset > 0 && (!root || partial.owner)) {
            return { ...partial, last: Math.max(partial.last, updatedAt * 1000), pageReadFailed: true };
          }
          return page;
        }
        size ??= page.size;
        const bytes = page.bytes.subarray(0, Math.max(0, size - offset));
        if (!read(bytes, true)) return digest.result();
        offset += bytes.length;
        if (offset < size && (!bytes.length || page.size < size)) return digest.result(true);
      } while (offset < size);
      tail += decoder.decode();
    } else {
      const bytes = await readHost(() => host.readFile(path));
      if (!bytes || bytes === OVERSIZED_ROLLOUT) return bytes;
      if (!read(bytes, false)) return digest.result();
    }
    digest.read(tail, false);
    return digest.result();
  } finally {
    const next = usageFileWaiters.shift();
    if (next) next();
    else usageFilesInFlight--;
  }
}

async function listUsageThreads(rpc, signal, options, since = -Infinity) {
  const threads = [], cursors = new Set();
  let cursor;
  do {
    signal.throwIfAborted();
    const page = await rpc.request("thread/list", {
      modelProviders: [], useStateDbOnly: true, limit: 50, sortKey: "updated_at",
      ...options, ...(cursor && { cursor }),
    });
    signal.throwIfAborted();
    // Keep the boundary page. Even an older row can tell us that a cached
    // stamp changed or that the server ignored a source filter.
    threads.push(...page.data);
    if (!page.data.length || page.data.some(({ updatedAt }) => updatedAt * 1000 < since)) break;
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor)) throw new Error("Codex repeated a usage page.");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return threads;
}

async function listUsageHistory(rpc, signal, options, since) {
  const pages = await Promise.all([false, true].map((archived) =>
    listUsageThreads(rpc, signal, { ...options, archived }, since)));
  return pages.flat();
}

async function usageDescendants(rpc, signal, rootId) {
  const seen = new Set([rootId]);
  const descendants = [];
  const pending = [rootId];
  let unverified = false;
  for (const parentThreadId of pending) {
    const children = await listUsageHistory(rpc, signal, { parentThreadId, sourceKinds: SUBAGENT_SOURCES });
    for (const child of children) {
      // Require the response to confirm the lineage, even on an app-server
      // that accepts but ignores a filter it does not support.
      if (child.parentThreadId !== parentThreadId) {
        unverified = true;
        continue;
      }
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      descendants.push(child);
      pending.push(child.id);
    }
  }
  descendants.sort((a, b) => a.id.localeCompare(b.id));
  return { descendants, unverified };
}

// Keep only listing metadata needed to recheck the rollout, never its preview.
const usageThread = ({ id, path, updatedAt, parentThreadId, cwd, createdAt }) =>
  ({ id, path, updatedAt, parentThreadId, cwd, createdAt });
const sameUsageThread = (a, b) => a.id === b.id && a.path === b.path && a.updatedAt === b.updatedAt;
const usageSettled = (thread, now) => thread.updatedAt * 1000 < now - USAGE_SETTLE_MS;

// Global lists are invalidation hints only. Attribute usage exclusively via
// the parent-scoped walk, which verifies every edge in the tree.
async function changedUsageTrees(rpc, signal, reads, from) {
  const known = new Map();
  let childFrom = from;
  for (const [rootId, read] of reads) {
    if (!read.session) continue;
    known.set(rootId, { rootId });
    for (const child of read.children) {
      known.set(child.id, { rootId, child });
      // Even a one-second increment of an old child must be visible. Page
      // the global index through the oldest cached child, independent of roots.
      childFrom = Math.min(childFrom, child.updatedAt * 1000);
    }
  }
  const changed = new Set();
  if (!known.size) return changed;
  let updates;
  try {
    updates = await listUsageHistory(rpc, signal, { sourceKinds: SUBAGENT_SOURCES }, childFrom);
  } catch (error) {
    signal.throwIfAborted();
    if (rpc.failure) throw error;
    return; // Older server rejected the global query. Walk all trees.
  }
  if (!updates.length && !rpc.trustEmptySubagentList) return;
  const seen = new Set();
  for (const row of updates) {
    // Codex 0.179 supplies parentThreadId only on scoped queries.
    const parent = row.parentThreadId ?? row.source?.subAgent?.thread_spawn?.parent_thread_id;
    if (!parent) return; // Ignored filter or unverifiable lineage.
    seen.add(row.id);
    const prior = known.get(row.id);
    const child = prior?.child;
    if (child && child.parentThreadId === parent && sameUsageThread(child, row)) continue;
    if (prior) changed.add(prior.rootId);
    const ancestor = known.get(parent);
    if (ancestor) changed.add(ancestor.rootId);
  }
  // Global lists omit missing rollouts even when scoped lists retain their
  // old path and timestamp. Force those trees through a fresh snapshot.
  for (const { child, rootId } of known.values()) {
    if (child && !seen.has(child.id)) changed.add(rootId);
  }
  return changed;
}

async function usageSnapshot(host, thread, root, { descendants, unverified }, signal) {
  let { first, last, unreadable, unfinished } = root;
  const gaps = [], observations = [...root.observations];
  if (root.pageReadFailed) gaps.push("Part of the rollout could not be read");
  if (unverified) gaps.push("A subagent’s parent could not be verified");
  for (const child of descendants) {
    const digest = await usageFile(host, child, false, signal);
    if (digest === OVERSIZED_ROLLOUT) {
      gaps.push("A subagent’s rollout exceeds the file read limit");
      continue;
    }
    if (digest === undefined) {
      gaps.push("A subagent’s rollout is unavailable");
      continue;
    }
    if (digest.pageReadFailed) gaps.push("Part of a subagent’s rollout could not be read");
    first = Math.min(first, digest.first);
    last = Math.max(last, digest.last);
    unreadable += digest.unreadable;
    unfinished ||= digest.unfinished;
    for (const observation of digest.observations) observations.push(observation);
  }
  if (unreadable) gaps.push(`${unreadable} rollout line${unreadable === 1 ? "" : "s"} unreadable`);
  if (unfinished) gaps.push("A rollout ended with an incomplete record");
  const requests = new Set();
  return {
    id: thread.id, ...root.owner.place, startedAt: first, lastAt: last, gaps,
    observations: observations.filter(({ requestId }) => {
      if (!requestId) return true;
      if (requests.has(requestId)) return false;
      requests.add(requestId);
      return true;
    }).sort((a, b) => a.at - b.at),
  };
}

const sortUsage = (a, b) => b.lastAt - a.lastAt || a.id.localeCompare(b.id);

function incompleteUsage(thread, gap, place, earlier) {
  const lastAt = thread.updatedAt * 1000;
  return {
    id: thread.id, ...place,
    startedAt: earlier?.startedAt ?? timestamp(thread.createdAt * 1000) ?? lastAt,
    lastAt: Math.max(earlier?.lastAt ?? 0, lastAt),
    gaps: [...(earlier?.gaps ?? []), gap],
    observations: earlier?.observations ?? [],
  };
}

const PROCESS_LIMIT = "Too many processes are running";
const atProcessLimit = error => error === PROCESS_LIMIT || error?.message === PROCESS_LIMIT;
const NOBODY_WAITING = new Error("Nobody is waiting for Usage.");
const USAGE_PARTIAL_MS = 1000;

export function createUsageReader(host, { ownerReadable, savedSessions } = {}) {
  let listing;
  const scans = new Map();
  const queue = new Set();
  let busy = false;
  function releaseRoom() {
    const next = queue.values().next().value;
    if (next) next();
    else busy = false;
  }
  function roomTurn(signal) {
    signal.throwIfAborted();
    if (!busy) {
      busy = true;
      return releaseRoom;
    }
    return new Promise((resolve, reject) => {
      const cancel = () => {
        queue.delete(start);
        reject(signal.reason);
      };
      const start = () => {
        queue.delete(start);
        signal.removeEventListener("abort", cancel);
        resolve(releaseRoom);
      };
      queue.add(start);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  function forget(since, scan) {
    if (scans.get(since) === scan) scans.delete(since);
  }

  async function collect(since, scan) {
    const { controller, sessions, unreadable } = scan;
    const { signal } = controller;
    const now = Date.now(), previous = listing;
    const warm = previous && previous.since <= since && now >= previous.started &&
      now - previous.full < USAGE_RESCAN_MS;
    // A narrower request must preserve the wider period even when it
    // triggers the daily full scan.
    const coverage = Math.min(previous?.since ?? since, since);
    const from = warm ? Math.max(coverage, previous.before - USAGE_LOOKBACK_MS) : coverage;
    const earlier = previous?.reads ?? new Map(), reads = new Map();
    let release;
    let before = now;
    const rpc = new CodexRpc(host.spawn.bind(host));
    const stop = () => { void rpc.close().catch(() => {}); };
    signal.addEventListener("abort", stop, { once: true });
    try {
      signal.throwIfAborted();
      try {
        await rpc.open();
      } catch (error) {
        if (rpc.process || !atProcessLimit(error) || !scan.waiters) throw error;
        // A new waiter can arrive while a cancelled host request unwinds.
        for (;;) {
          scan.room = new AbortController();
          const roomSignal = AbortSignal.any([signal, scan.room.signal]);
          try {
            release ??= await roomTurn(roomSignal);
            roomSignal.throwIfAborted();
            await rpc.open({ signal: roomSignal });
            break;
          } catch (failure) {
            if (rpc.process || roomSignal.reason !== NOBODY_WAITING) throw failure;
            if (!scan.waiters) throw new Error(PROCESS_LIMIT);
          } finally {
            scan.room = undefined;
          }
        }
      }
      const threads = await listUsageHistory(rpc, signal, {}, from);
      const changed = warm ? await changedUsageTrees(rpc, signal, earlier, from) : undefined;
      // Subagents contribute only through their parent, even if a Codex
      // version includes them in the top-level listing.
      const roots = threads.filter((thread) => thread.updatedAt * 1000 >= coverage && !thread.parentThreadId &&
        !thread.source?.subAgent && !thread.forkedFromId && !thread.attachedToThreadId);
      const pending = new Map(roots.map((thread) => [thread.id, usageThread(thread)]));
      if (warm) {
        for (const [id, cached] of earlier) {
          // A cached root older than the delta still needs a walk if a
          // descendant changed. Roots absent from the relisted range expire.
          if (cached.thread.updatedAt * 1000 < from && !pending.has(id)) pending.set(id, cached.thread);
        }
      }
      const queue = pending.values();
      const worker = async () => {
        for (const thread of queue) {
          signal.throwIfAborted();
          const cached = earlier.get(thread.id);
          const inWindow = thread.updatedAt * 1000 >= since;
          let root = cached && !cached.retry && sameUsageThread(cached.thread, thread) ? cached.root : undefined;
          if (!root) {
            root = await usageFile(host, thread, true, signal);
            if (root === undefined || root === OVERSIZED_ROLLOUT) {
              before = Math.min(before, thread.updatedAt * 1000);
              const gap = root === OVERSIZED_ROLLOUT
                ? "The rollout exceeds this Buzz build’s 50 MB file read limit" : "The rollout is unavailable";
              if (cached?.root.owner && cached.thread.path === thread.path) {
                reads.set(thread.id, { ...cached, thread, retry: true });
                if (!inWindow) continue;
                sessions.push({ owner: cached.root.owner, session: incompleteUsage(thread, gap, cached.root.owner.place,
                  cached.session ?? { startedAt: cached.root.first, lastAt: cached.root.last,
                    observations: cached.root.observations }) });
              } else if (inWindow) unreadable.push({ thread, gap });
              continue;
            }
          }
          const settled = usageSettled(thread, now) && !root.unfinished && !root.unreadable && !root.pageReadFailed;
          if (!root.owner || !root.last) {
            if (settled) reads.set(thread.id, { thread, root });
            else before = Math.min(before, thread.updatedAt * 1000);
            continue;
          }
          // A complete, unchanged tree needs neither a scoped list nor file reads.
          if (root === cached?.root && cached.session && changed && !changed.has(thread.id)) {
            reads.set(thread.id, cached);
            if (inWindow && cached.session.lastAt >= since) sessions.push({ owner: root.owner, session: cached.session });
            continue;
          }
          const tree = await usageDescendants(rpc, signal, thread.id);
          const session = await usageSnapshot(host, thread, root, tree, signal);
          if (settled && !session.gaps.length && tree.descendants.every((child) => usageSettled(child, now))) {
            reads.set(thread.id, { thread, root, children: tree.descendants.map(usageThread), session });
          } else {
            if (settled) reads.set(thread.id, { thread, root });
            before = Math.min(before, thread.updatedAt * 1000);
          }
          if (inWindow && session.lastAt >= since) sessions.push({ owner: root.owner, session });
        }
      };
      await Promise.all(Array.from({ length: USAGE_READERS }, worker));
    } catch (error) {
      // Remove refusals before yielding to close so a new waiter can retry.
      forget(since, scan);
      controller.abort();
      throw error;
    } finally {
      signal.removeEventListener("abort", stop);
      try {
        await rpc.close();
        // Abort can finish close() before spawn returns. Killing that late
        // process requests shutdown, but Desktop counts its slot until exit.
        if (release && rpc.process) await rpc.process.exited;
      } finally {
        release?.();
      }
    }
    signal.throwIfAborted();
    // A concurrent scan may have already replaced our base snapshot.
    if (listing === previous) listing = { since: coverage, before, started: now, full: warm ? previous.full : now, reads };
  }

  return async (agent, { since, signal, waiting = false, partial }) => {
    signal.throwIfAborted();
    if (agent.protection) throw new Error("Codex with MCP cannot read usage for protected agents.");
    let scan = scans.get(since);
    if (!scan) {
      scan = { controller: new AbortController(), readers: 0, waiters: 0, sessions: [], unreadable: [] };
      scans.set(since, scan);
    }
    scan.readers++;
    if (waiting === true) scan.waiters++;
    let timer, done = false, projecting = false, last = [];
    const revisions = new WeakMap(), gaps = new Map();
    async function project() {
      signal.throwIfAborted();
      const sessions = scan.sessions.filter(({ owner }) =>
        owner.key === agent.key && owner.pubkey === agent.pubkey).map(({ session }) => session);
      if (scan.unreadable.length && savedSessions && usageMembership(agent.key, agent.pubkey)) {
        const bindings = new Map(savedSessions(agent.key).filter((row) => row.threadId)
          .map((row) => [row.threadId, row]));
        for (const { thread, gap } of scan.unreadable) {
          const binding = bindings.get(thread.id);
          if (binding?.cwd && binding.cwd === thread.cwd) {
            const { channelId, root } = binding;
            let snapshot = gaps.get(thread);
            if (!snapshot || snapshot.channelId !== channelId || snapshot.root !== (root || undefined)) {
              snapshot = incompleteUsage(thread, gap, { channelId, ...(root && { root }) });
              gaps.set(thread, snapshot);
            }
            sessions.push(snapshot);
          }
        }
      }
      const projected = [];
      for (const snapshot of sessions.sort(sortUsage)) {
        const { channelId, root: _, title: __, ...counts } = snapshot;
        const readable = ownerReadable?.(agent.key, channelId) === true;
        const session = readable ? snapshot : counts;
        let cached = revisions.get(snapshot);
        if (!cached) revisions.set(snapshot, cached = {});
        const revision = await (cached[readable] ??= digestSystem(JSON.stringify(session)));
        signal.throwIfAborted();
        if (done) return;
        projected.push({ ...session, revision });
      }
      return projected;
    }

    function leave() {
      if (done) return;
      done = true;
      if (timer !== undefined) clearInterval(timer);
      if (waiting === true && --scan.waiters === 0 && scan.readers > 1) scan.room?.abort(NOBODY_WAITING);
      if (--scan.readers === 0) {
        forget(since, scan);
        scan.controller.abort();
      }
    }
    let abort;
    const stopped = new Promise((_, reject) => {
      abort = () => { leave(); reject(signal.reason); };
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      scan.result ??= collect(since, scan);
      if (typeof partial === "function" && !done) {
        timer = setInterval(async () => {
          if (done || projecting) return;
          projecting = true;
          try {
            const rows = await project();
            if (done || signal.aborted) return;
            if (rows.length === last.length && rows.every((row, i) => row.revision === last[i])) return;
            last = rows.map(row => row.revision);
            await partial(rows);
          } catch {
            // Progress is optional. A failed observer cannot fail the read.
          } finally {
            projecting = false;
          }
        }, USAGE_PARTIAL_MS);
      }
      return await Promise.race([scan.result.then(project), stopped]);
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(atProcessLimit(error) ? PROCESS_LIMIT : "Could not read Codex with MCP usage.");
    } finally {
      signal.removeEventListener("abort", abort);
      leave();
    }
  };
}

export async function cleanTerminals(rpc, threadId) {
  await rpc.request("thread/backgroundTerminals/clean", { threadId }, 5000);
  let cursor;
  do {
    const page = await rpc.request("thread/backgroundTerminals/list", { threadId, cursor, limit: 100 }, 5000);
    for (const terminal of page.data ?? [])
      await rpc.request("thread/backgroundTerminals/terminate", { threadId, processId: terminal.processId }, 5000);
    cursor = page.nextCursor;
  } while (cursor);
  const remaining = await rpc.request("thread/backgroundTerminals/list", { threadId, limit: 1 }, 5000);
  if (remaining.data?.length) throw new Error("Codex background commands could not be stopped.");
}

export class SessionStore {
  constructor(storage) { this.storage = storage; }
  key(agent, conversation) {
    return STORAGE_PREFIX + encodeURIComponent(agent) + "/" + encodeURIComponent(conversation);
  }
  read(key) {
    const raw = this.storage.getItem(key);
    if (raw == null) return undefined;
    let saved;
    try { saved = JSON.parse(raw); } catch { /* checked below */ }
    if (saved?.version !== 1 || typeof saved.threadId !== "string" || typeof saved.cwd !== "string" ||
        (saved.cursor !== undefined && typeof saved.cursor !== "string") ||
        (saved.label !== undefined && typeof saved.label !== "string") ||
        (saved.at !== undefined && !Number.isFinite(saved.at)))
      throw new Error("This conversation's saved Codex session is invalid. Use New session to reset it.");
    return saved;
  }
  write(key, saved) { this.storage.setItem(key, JSON.stringify({ version: 1, ...saved })); }
  remove(key) { this.storage.removeItem(key); }
  list(agent) {
    const prefix = this.key(agent, ""), rows = [];
    for (let i = 0; i < this.storage.length; i++) {
      const key = this.storage.key(i);
      if (!key?.startsWith(prefix)) continue;
      let place;
      try { place = decodeURIComponent(key.slice(prefix.length)); } catch { continue; }
      const [channelId, root] = place.split("/");
      if (!channelId) continue;
      try { rows.push({ key, channelId, ...(root ? { root } : {}), ...this.read(key) }); }
      catch { rows.push({ key, channelId, ...(root ? { root } : {}), problem: "Saved session is invalid. Use New session to reset it." }); }
    }
    return rows.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  }
}

export function openedSession(rows, conversation) {
  if (!conversation) return rows[0];
  return rows.find((row) => row.channelId === conversation.channelId && row.root === conversation.rootId) ??
    rows.find((row) => row.channelId === conversation.channelId && !row.root);
}

export class CodexMcpRuntime {
  constructor(host, kit, storage) {
    this.host = host;
    this.kit = kit;
    this.store = new SessionStore(storage);
    this.lanes = new Map();
    this.jobs = new Set();
    this.listeners = new Set();
    this.connections = new Map();
    this.idle = new Map();
    this.idleWaiters = new Set();
    this.authGeneration = 0;
    this.renewals = new Set();
    this.modelCatalogs = new Map();
    this.modelCatalogController = new AbortController();
    this.disposed = false;
    this.offProcessLimit = host.onProcessLimit?.(() => this.stopIdle());
  }

  invalidateCredentials() {
    this.authGeneration++;
    for (const key of this.idle.keys()) this.closeIdle(key);
  }

  credentialsRenewed(listener) {
    if (this.disposed) return () => {};
    const notify = () => listener();
    this.renewals.add(notify);
    if (this.renewals.size === 1) {
      // A refused key may still appear configured. Only a known missing
      // account or a change since the first successful read proves a transition.
      this.knownLogin = this.missingAccount ? null : undefined;
      let active;
      const poll = async () => {
        if (active || this.stopPolling !== stop) return;
        const rpc = active = new CodexRpc(this.host.spawn.bind(this.host), environment(), 10_000);
        const generation = this.authGeneration;
        try {
          await rpc.open();
          const result = await rpc.request("account/read", { refreshToken: false });
          if (this.stopPolling !== stop || generation !== this.authGeneration ||
              result?.requiresOpenaiAuth !== true) return;
          const { account } = result;
          if (account !== null && !["chatgpt", "apiKey"].includes(account?.type)) return;
          // Plan and workspace metadata can change without a new login.
          const now = account && stableJson([account.type, account.email]);
          const changed = now && this.knownLogin !== undefined && now !== this.knownLogin;
          this.knownLogin = now;
          this.missingAccount = !now;
          if (changed) {
            this.invalidateCredentials();
            for (const renew of [...this.renewals]) {
              if (this.renewals.has(renew)) renew();
            }
          }
        } catch { /* An unavailable probe says nothing about credentials. */ }
        finally {
          await rpc.close().catch(() => {});
          active = undefined;
        }
      };
      const timer = setInterval(poll, 60_000);
      timer.unref?.();
      const stop = this.stopPolling = () => {
        this.stopPolling = undefined;
        this.knownLogin = undefined;
        clearInterval(timer);
        globalThis.removeEventListener?.("focus", poll);
        return active?.close().catch(() => {});
      };
      globalThis.addEventListener?.("focus", poll);
      void poll();
    }
    return () => {
      if (this.renewals.delete(notify) && !this.renewals.size) this.stopPolling?.();
    };
  }

  async inheritedMcp(agent) {
    const scope = environment(agent);
    if (!scope.envAgent || agent.configProblem || this.disposed) return { servers: [], taken: [] };
    const signal = this.modelCatalogController.signal;
    let rpc;
    const stop = () => { void rpc?.close().catch(() => {}); };
    try {
      const config = settings(agent.config);
      validate(config);
      const cwd = await this.host.resolveDirectory(config.workspace.trim(), { create: false });
      signal.throwIfAborted();
      rpc = new CodexRpc(this.host.spawn.bind(this.host), { cwd, ...scope });
      signal.addEventListener("abort", stop, { once: true });
      await rpc.open();
      const { config: normalized } = await rpc.request("config/read", { cwd });
      const own = normalized.mcp_servers ?? {};
      return {
        servers: Object.entries(own).filter(([name, server]) => name !== BRIDGE_NAME && server?.enabled !== false)
          .map(([name]) => ({ name, source: "From your Codex config" })),
        taken: Object.keys(own),
      };
    } catch {
      throw new Error("Could not read MCP servers from your Codex config.");
    } finally {
      signal.removeEventListener("abort", stop);
      await rpc?.close().catch(() => {});
    }
  }

  async models(agent) {
    if (agent.protection || agent.configProblem) return { current: "", models: [] };
    const signal = this.modelCatalogController.signal;
    signal.throwIfAborted();
    const config = settings(agent.config);
    const workspace = config.workspace.trim();
    const now = Date.now();
    for (const [path, entry] of this.modelCatalogs) {
      if (entry.expiresAt <= now) this.modelCatalogs.delete(path);
    }
    const key = JSON.stringify([agent.key, agent.pubkey, workspace]);
    let entry = this.modelCatalogs.get(key);
    if (!entry) {
      // Composer discovery and delivery validation can ask for the same catalog.
      const controller = new AbortController();
      const ready = readModelCatalog(this.host, workspace, AbortSignal.any([signal, controller.signal]), agent);
      entry = { ready, agent: agent.key, controller, expiresAt: Infinity };
      this.modelCatalogs.set(key, entry);
      void ready.then(
        () => { entry.expiresAt = Date.now() + MODEL_CATALOG_TTL_MS; },
        () => { if (this.modelCatalogs.get(key) === entry) this.modelCatalogs.delete(key); },
      );
    }
    const catalog = await entry.ready;
    entry.controller.signal.throwIfAborted();
    signal.throwIfAborted();
    const current = config.model || catalog.defaultModel;
    const model = catalog.models.find((option) => option.value === current);
    if (!model) return { current, models: current ? [{ id: current, label: current, efforts: [] }] : [] };
    const resting = config.effort || catalog.configuredEffort || model.defaultEffort;
    return { current, models: [{
      id: current,
      label: model.label,
      efforts: model.efforts.map((id) => ({ id, label: effortLabel(id) })),
      ...(model.efforts.includes(resting) ? { effort: resting } : {}),
    }] };
  }

  subscribe = (listener) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  changed() { for (const listener of this.listeners) listener(); }
  sync(agents) {
    const present = new Set(agents.map((agent) => agent.key));
    for (const job of this.jobs)
      if (!present.has(job.agent)) job.controller.abort(new DOMException("Agent stopped.", "AbortError"));
    for (const [key, idle] of this.idle)
      if (!present.has(idle.agent)) void this.closeIdle(key).catch(() => {});
  }

  async stopIdle() {
    if (this.disposed) return false;
    for (const [key, idle] of this.idle) {
      // A follow-up can own the conversation while still resolving its workspace.
      if (idle.closing || this.lanes.has(key)) continue;
      // Claim it synchronously. A failed close rejects so the host can skip us.
      await this.closeIdle(key);
      return true;
    }
    return false;
  }

  closeIdle(key) {
    const idle = this.idle.get(key);
    if (!idle) return;
    if (idle.closing) return idle.closing;
    clearTimeout(idle.timer);
    idle.off();
    // Keep the slot and conversation reserved until both host handles close.
    idle.closing = this.closeEntry(idle).then(
      () => this.freeIdleSlot(key),
      (error) => {
        this.freeIdleSlot(key, asError(error));
        throw error;
      },
    );
    // Eviction can outlive the admission that started it.
    void idle.closing.catch(() => {});
    return idle.closing;
  }

  freeIdleSlot(key, error) {
    this.idle.delete(key);
    for (const wake of this.idleWaiters) wake(key, error);
  }

  async releaseThread(entry) {
    const { opened, rpc } = entry;
    entry.opened = undefined;
    const threadId = opened?.thread?.id;
    if (!threadId || rpc.failure) return false;
    const result = await rpc.request("thread/unsubscribe", { threadId }, 5000)
      .catch(() => undefined);
    return result?.status === "unsubscribed" || result?.status === "notLoaded";
  }

  async closeBridge(entry) {
    const bridge = entry.bridge;
    entry.bridge = undefined;
    if (!bridge || entry.bridgeClosed) return;
    await bridge.close();
    // The host acknowledges the close request before releasing the slot.
    await bridge.closed;
  }

  async closeEntry(entry) {
    if (entry.key) await this.releaseThread(entry);
    const results = await Promise.allSettled([entry.rpc.close(), this.closeBridge(entry)]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  async openBridge(entry) {
    let bridge;
    bridge = await this.host.serveMcp((message) => {
      if (!bridge || entry.bridge !== bridge || !entry.tools || entry.bridgeClosed)
        throw new Error("This Buzz tool bridge has no active Codex turn.");
      return entry.tools.handle(message);
    }, { sharedSession: true });
    entry.bridge = bridge;
    void bridge.closed.then(() => {
      if (entry.bridge !== bridge) return;
      entry.bridgeClosed = true;
      if (entry.onBridgeClosed) entry.onBridgeClosed();
      else if (this.idle.get(entry.key) === entry) void this.closeIdle(entry.key).catch(() => {});
    });
  }

  async takeIdle(key, cwd, sandbox, threadId) {
    const idle = this.idle.get(key);
    if (!idle) return;
    if (idle.closing || idle.rpc.failure || idle.bridgeClosed || idle.expiresAt <= Date.now() ||
        idle.cwd !== cwd || idle.sandbox !== sandbox || idle.threadId !== threadId) {
      await this.closeIdle(key);
      return;
    }
    this.freeIdleSlot(key);
    clearTimeout(idle.timer);
    idle.off();
    return idle;
  }

  async waitForIdleSlot(signal, remaining) {
    // Use any slot already closing. Otherwise evict the least recently returned entry.
    const victim = [...this.idle].find(([, idle]) => idle.closing)?.[0] ?? this.idle.keys().next().value;
    let resolve, reject;
    const ready = new Promise((yes, no) => { resolve = yes; reject = no; });
    const wake = (key, error) => {
      if (key === victim && error) reject(error);
      else resolve();
    };
    this.idleWaiters.add(wake);
    const timer = setTimeout(resolve, remaining);
    timer.unref?.();
    signal.addEventListener("abort", resolve, { once: true });
    try {
      this.closeIdle(victim);
      await ready;
    } finally {
      this.idleWaiters.delete(wake);
      clearTimeout(timer);
      signal.removeEventListener("abort", resolve);
    }
  }

  async keepIdle(key, entry, signal) {
    const { rpc } = entry;
    // Account reads can keep returning the old identity after an on-disk login.
    const expiresAt = Math.min(Date.now() + IDLE_PROCESS_MS, rpc.openedAt + MAX_PROCESS_AGE_MS);
    for (;;) {
      const remaining = expiresAt - Date.now();
      if (entry.generation !== this.authGeneration || this.disposed || signal.aborted || rpc.failure || entry.bridgeClosed || remaining <= 0)
        return false;
      if (this.idle.size < MAX_IDLE_PROCESSES) {
        const close = () => { void this.closeIdle(key)?.catch(() => {}); };
        const timer = setTimeout(close, remaining);
        timer.unref?.();
        const off = rpc.subscribe(({ method }) => { if (method === "connection/closed") close(); });
        Object.assign(entry, { timer, off, expiresAt });
        this.idle.set(key, entry);
        return true;
      }
      await this.waitForIdleSlot(signal, remaining);
    }
  }

  async executionConfig(rpc, cwd, config, tools, check) {
    const account = await rpc.request("account/read", { refreshToken: false });
    check();
    rpc.requiresOpenaiAuth = account.requiresOpenaiAuth;
    const { config: normalized } = await rpc.request("config/read", { cwd });
    check();
    const catalog = tools && rpc.supportsTurnMetadata ? await readBuzzCatalog(tools) : undefined;
    // Include the local Buzz catalog. Codex can keep its earlier list on an
    // unchanged loaded thread, even if Buzz registered new tools.
    const sortedCatalog = catalog && { ...catalog, tools: [...catalog.tools]
      .sort((left, right) => String(left?.name).localeCompare(String(right?.name))) };
    const signature = stableJson({ account, normalized, inherited: config.inherited, model: config.model || normalized.model,
      effort: config.effort || normalized.model_reasoning_effort, catalog: sortedCatalog });
    return { account, normalized, signature, catalog };
  }
  async readHistory(saved, options) {
    const result = await readThreadHistory(this.host, saved, options);
    if (!result) return;
    // A disposable reader sees persisted state, which can label a running turn
    // interrupted. Overlay only the turn this runtime still owns after reading.
    const active = this.connections.get(saved.key);
    if (active?.threadId === saved.threadId && active.turnId)
      return { ...result, turns: result.turns.map((turn) => turn.id === active.turnId
        ? { ...turn, status: "inProgress", error: null, completedAt: null } : turn) };
    return result;
  }

  transcript(saved, signal, agent) {
    return this.readHistory(saved, { signal, agent });
  }

  async run(delivery) {
    if (this.disposed) throw new Error("Codex with MCP is disabled.");
    if (delivery.agent.protection)
      throw new Error("Codex with MCP does not support protected agents. Use a compatible harness.");
    const config = settings(delivery.config);
    validate(config);
    let conversation;
    try {
      conversation = await this.kit.conversation(delivery, config.scope);
    } catch (error) {
      if (delivery.current?.() === false) { delivery.ignored?.(); return; }
      throw error;
    }
    if (!conversation || delivery.current?.() === false) { delivery.ignored?.(); return; }
    delivery.signal.throwIfAborted();
    if (this.disposed) throw new Error("Codex with MCP is disabled.");
    const key = this.store.key(delivery.agent.key, conversation.key);
    const lane = this.lanes.get(key) ?? { tail: Promise.resolve() };
    this.lanes.set(key, lane);
    const controller = new AbortController();
    // Ordinary work outlives the admission deadline. Guarded wakes also
    // check the host signal through prompt handoff inside turn().
    const signal = controller.signal;
    const job = { agent: delivery.agent.key, key, controller };
    this.jobs.add(job);
    let answered;
    const replyPublished = new Promise((resolve) => { answered = resolve; });
    const previous = lane.tail;
    const running = previous.catch(() => {}).then(() => {
      signal.throwIfAborted();
      return this.turn(delivery, conversation, config, key, signal, answered);
    });
    lane.tail = running;
    delivery.interruptible?.(async () => {
      controller.abort(new DOMException("Stopped by owner.", "AbortError"));
      await running.catch((error) => { if (error.cleanupFailure) throw error; });
    });
    this.changed();
    const settled = (async () => {
      try { return await running ?? { ok: true }; }
      catch (error) {
        if (error.cleanupFailure) {
          await this.kit.reply(delivery.agent, conversation,
            `Codex with MCP cleanup needs attention: ${error.message}`, { notifyOwner: true }).catch(() => {});
          throw error;
        }
        if (signal.aborted && signal.reason?.name === "AbortError") return { ok: true, stopped: true };
        if (error instanceof SignedOut) return { ok: false, error: error.message, signedOut: true };
        throw error;
      }
      finally {
        this.jobs.delete(job);
        if (lane.tail === running) this.lanes.delete(key);
        this.changed();
      }
    })();
    job.done = settled;
    // Codex may make another model call after its final tool result. Release
    // this request's activity, but keep its process and queue until turn end.
    const activity = Promise.race([settled, replyPublished]);
    delivery.workingUntil?.(activity);
    // Report asynchronous failures through the host's working hold. The
    // delivery returns after handover, independently of the Codex turn.
    void activity.catch(() => {});
  }

  async runOnce({ delivery, key, signal, prompt }) {
    try {
      if (this.disposed) throw new Error("Codex with MCP is disabled.");
      if (delivery.agent.protection) throw new Error("Codex with MCP does not support protected agents.");
      signal.throwIfAborted();
      if (delivery.current?.() === false) return { ok: true };
      const config = settings(delivery.config);
      validate(config);
      const controller = new AbortController();
      const job = { agent: delivery.agent.key, key: `once:${key}`, controller };
      this.jobs.add(job);
      // Standalone turns retain the host's execution signal, including its
      // deadline, and remain tracked through completion even after a final send.
      job.done = this.turn(delivery, undefined, config, undefined,
        AbortSignal.any([signal, controller.signal]), () => {}, prompt).finally(() => {
        this.jobs.delete(job);
        this.changed();
      });
      this.changed();
      await job.done;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: asError(error).message };
    }
  }

  async turn(delivery, conversation, config, key, stopSignal, answered, standalonePrompt) {
    const transport = new AbortController();
    const signal = AbortSignal.any([stopSignal, transport.signal]);
    let entry, gate, catalog, prompt, threadId, turnId, stopping;
    let handedOff = false, acknowledged = false, finalSent = false, finalSendFailed = false;
    // A standalone turn has its own execution deadline. For guarded
    // conversations the host deadline still applies until turn/start.
    const stale = () => delivery.current?.() === false ||
      (conversation && delivery.accepted && delivery.signal.aborted);
    const dropped = Symbol("stale delivery");
    const check = () => {
      if (stale()) throw dropped;
      signal.throwIfAborted();
    };
    let succeeded = false, droppedBeforeHandoff = false;
    let unsubscribe = () => {};
    const finishTools = () => {
      gate?.finish();
      if (entry) {
        entry.tools = undefined;
        entry.onBridgeClosed = undefined;
      }
    };
    const stop = () => {
      finishTools();
      const rpc = entry?.rpc;
      stopping ??= (async () => {
        try {
          if (threadId && !rpc.failure) {
            if (turnId) await rpc.request("turn/interrupt", { threadId, turnId }, 5000).catch(() => {});
            if (!rpc.failure) await cleanTerminals(rpc, threadId);
          }
        } finally { await rpc?.close(); }
      })();
      // Awaited again during final cleanup; observe an early rejection too.
      void stopping.catch(() => {});
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      check();
      const cwd = await this.host.resolveDirectory(config.workspace.trim());
      check();
      const saved = conversation ? this.store.read(key) : undefined;
      if (saved && saved.cwd !== cwd) {
        await this.closeIdle(key);
        check();
        throw new Error("The workspace changed. Use New session before running in another workspace.");
      }
      const runConfig = { ...config, model: delivery.model || config.model, effort: delivery.effort || config.effort,
        inherited: inheritedNames(delivery.config) };
      const tools = this.kit.tools(delivery.agent, conversation, {
        read: (path) => { signal.throwIfAborted(); return this.host.readFile(path, { cwd }); },
        workspaceAccess: true,
      });
      const readExecution = () => this.executionConfig(entry.rpc, cwd, runConfig, conversation ? tools : undefined, check);
      const discard = async () => {
        const previous = entry;
        entry = undefined;
        await this.closeEntry(previous);
      };
      const bridgeLost = () => transport.abort(new Error("The Buzz tool bridge closed."));
      const openFresh = async () => {
        check();
        entry = { generation: this.authGeneration, agent: delivery.agent.key, key, cwd, sandbox: config.sandbox, onBridgeClosed: bridgeLost,
          rpc: new CodexRpc(this.host.spawn.bind(this.host), { cwd, ...environment(delivery.agent) }) };
        await this.openBridge(entry);
        check();
        // Anchored wakes also have conversations. Only a mention waits for room,
        // under this turn's Stop/transport signal, beyond its admission deadline.
        const foreground = conversation && delivery.trigger?.type === "mention";
        await entry.rpc.open(foreground ? { signal } : undefined);
        check();
        return readExecution();
      };
      if (conversation) {
        entry = await this.takeIdle(key, cwd, config.sandbox, saved?.threadId);
        check();
      }
      let execution;
      if (entry) {
        // Failure or a changed configuration is recoverable until a turn is
        // sent. Close the old process before resuming its saved thread.
        execution = await readExecution().catch((error) => {
          if (error === dropped) throw error;
        });
        check();
        if (!execution || entry.rpc.failure || entry.bridgeClosed || entry.signature !== execution.signature) {
          await discard();
        }
      }
      if (!entry) {
        execution = await openFresh();
        check();
      }
      const invoke = async (message) => {
        if (catalog && message?.method === "tools/list" && message.id != null)
          return { jsonrpc: "2.0", id: message.id, result: catalog };
        const final = isFinalBuzzSend(message);
        const result = await tools(message).catch((error) => {
          if (final) finalSendFailed = true;
          throw error;
        });
        if (final) {
          if (result?.result && !result.result.isError && !result.error) {
            finalSent = true;
            if (!signal.aborted) answered({ ok: true });
          } else finalSendFailed = true;
        }
        return result;
      };
      const system = await this.kit.systemPrompt(delivery, {
        scope: config.scope, cwd, instructions: config.instructions,
        ...(conversation ? { conversation } : {}),
      });
      check();
      let systemDigest;
      if (conversation) {
        systemDigest = await digestSystem(system);
        check();
      }
      const updateContext = saved && saved.systemDigest !== systemDigest;
      const instructions = system + (conversation ?
        "\nUse the Buzz MCP send tool with final:true for your final reply. " +
        "Use Buzz MCP tools for messaging rather than shell commands. " +
        "If you do not send a final reply with a tool, your final assistant text is posted automatically."
        : "\nThis is a standalone turn with no default Buzz destination. " +
        "Use Buzz MCP tools with an explicit destination if reporting is required. Final assistant text is not posted automatically.");
      if (!conversation) {
        const text = await standalonePrompt();
        check();
        if (text === undefined) return;
        prompt = { text: this.kit.standalonePrompt(delivery.agent, text) };
        check();
      }
      const load = async ({ account, normalized, signature, catalog: toolsList }) => {
        // A standalone prompt may have no work and need no sign-in.
        if (account.account === null && account.requiresOpenaiAuth === true) throw new SignedOut(true);
        if (!account.account && account.requiresOpenaiAuth !== false)
          throw new Error("Sign into your local Codex CLI, then try this agent again.");
        if (!entry.bridge) {
          await this.openBridge(entry);
          check();
        }
        const { rpc, bridge } = entry;
        catalog = toolsList;
        entry.signature = signature;
        gate = new BuzzTurnTools(invoke, signal, stopSignal, !!conversation && rpc.supportsTurnMetadata);
        entry.tools = gate;
        if (!entry.opened) {
          entry.onBridgeClosed = bridgeLost;
          if (entry.bridgeClosed) bridgeLost();
          signal.throwIfAborted();
          const params = threadParams(runConfig, cwd, instructions, normalized, bridge, runConfig.inherited);
          // Returning history here can exceed the RPC frame limit. Activity
          // reads it separately through the paginated endpoints.
          entry.opened = saved
            ? await rpc.request("thread/resume", { ...params, threadId: saved.threadId, excludeTurns: true })
            : await rpc.request("thread/start", { ...params, ...(!conversation ? { ephemeral: true } : {}) });
          check();
        }
        threadId = entry.opened?.thread?.id;
        if (!threadId) throw new Error("Codex did not return a conversation ID.");
        entry.threadId = threadId;
      };
      const wasLoaded = !!entry.opened;
      await load(execution);
      check();
      if (conversation) {
        prompt = await this.kit.turnPrompt(delivery, conversation, { cursor: saved?.cursor });
        check();
      }
      if (wasLoaded && (entry.bridgeClosed || entry.rpc.failure)) {
        // The bridge or process can disappear while Buzz prepares the prompt.
        // Reuse the preparation, including its queued notes, on fresh setup.
        finishTools();
        threadId = undefined;
        await discard();
        execution = await openFresh();
        check();
        await load(execution);
        check();
      }
      const { rpc, opened } = entry;
      const live = { rpc, threadId };
      if (conversation) this.connections.set(key, live);
      entry.onBridgeClosed = bridgeLost;
      let finalText = "";
      let resolveTurn, rejectTurn;
      const completed = new Promise((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject; });
      // Observe failures even if turn/start itself fails before we await completion.
      void completed.catch(() => {});
      unsubscribe = rpc.subscribe(({ method, params: event }) => {
        if (method === "connection/closed") {
          finishTools();
          rejectTurn(new Error(event.message));
          return;
        }
        if (event?.threadId !== threadId || !gate.threadId || live.completed) return;
        if (method === "turn/started" && !turnId && event.turn?.id) {
          live.turnId = turnId = event.turn.id;
          gate.started(turnId);
        }
        if (event.turnId && event.turnId !== turnId) return;
        if (method === "item/started") gate.observe(event, false);
        if (method === "item/completed") {
          gate.observe(event, true);
          if (event.item?.type === "agentMessage") {
            if (event.item.phase == null || event.item.phase === "final_answer") finalText = event.item.text ?? "";
          }
          else if (event.item?.type) delivery.step?.(event.item.type);
        }
        if (method === "turn/completed") {
          if (turnId && event.turn?.id !== turnId) return;
          finishTools();
          live.completed = true;
          live.turnId = undefined;
          if (event.turn?.status === "completed") resolveTurn();
          else rejectTurn(codexFailure(event.turn?.error, `Codex turn ${event.turn?.status ?? "failed"}.`,
            event.turn?.status === "failed" ? params.model : undefined,
            event.turn?.status === "failed" && rpc.requiresOpenaiAuth !== false));
        }
      });
      const params = turnParams(opened, prompt.text, updateContext ? system : undefined);
      check();
      const started = await rpc.request("turn/start", params, undefined, () => {
        check();
        // Codex can persist an update even if the turn is interrupted or loses
        // its RPC reply. Invalidate the old digest so a retry can restore it.
        if (updateContext && saved.systemDigest !== undefined)
          this.store.write(key, { ...saved, systemDigest: undefined });
        gate.threadId = threadId;
        handedOff = true;
        delivery.accepted?.();
      });
      if (turnId && started.turn?.id && started.turn.id !== turnId)
        throw new Error("Codex returned a different active turn ID.");
      turnId = started.turn?.id ?? turnId;
      if (!live.completed) {
        live.turnId = turnId;
        gate.started(turnId);
      }
      acknowledged = true;
      const binding = { threadId, cwd, cursor: prompt.cursor, label: conversation?.where, at: Date.now(),
        systemDigest: updateContext ? undefined : saved?.systemDigest };
      if (conversation) this.store.write(key, binding);
      this.changed();
      delivery.acknowledged?.();
      await completed;
      if (conversation) await gate.drain();
      signal.throwIfAborted();
      if (conversation && binding.systemDigest !== systemDigest)
        this.store.write(key, { ...binding, systemDigest });
      if (!finalSent) {
        if (conversation && finalText.trim()) await this.kit.reply(delivery.agent, conversation, finalText);
        else if (finalSendFailed) throw new Error("Buzz could not deliver the final reply. Try again.");
        // Codex can complete silently when there is nothing new to add.
      }
      succeeded = true;
    } catch (problem) {
      finishTools();
      // A setup wait can also reject after the wake has gone stale.
      if (!handedOff && (problem === dropped || stale())) {
        droppedBeforeHandoff = true;
        if (conversation) delivery.ignored?.();
        return { ok: true, undelivered: true };
      }
      const error = asError(signal.aborted ? signal.reason : problem);
      if (error instanceof SignedOut) {
        this.missingAccount = error.missing;
        if (error.missing) this.knownLogin = null;
        this.invalidateCredentials();
      }
      if (conversation && !stopSignal.aborted) {
        // Buzz can still finish an admitted final send after the transport
        // exits. Reads cannot change whether a retry reply is needed.
        if (handedOff) await gate?.drain({ finalOnly: true });
        if (!finalSent && !stopSignal.aborted) {
          // Do not add process stderr, MCP configuration or authentication material.
          const options = { notifyOwner: true };
          let reason = error.message;
          if (error instanceof ModelUnavailable) {
            if (error.model.length <= 200) options.modelUnavailable = error.model;
            reason = "The selected model is unavailable. Choose another model in the agent’s settings and try again.";
          }
          try {
            await this.kit.reply(delivery.agent, conversation, `Codex with MCP could not finish: ${reason}`, options);
          } catch (replyError) {
            if (!(error instanceof SignedOut)) throw replyError;
          }
        }
      }
      throw error;
    } finally {
      finishTools();
      if (conversation && this.connections.get(key)?.rpc === entry?.rpc) this.connections.delete(key);
      if (!acknowledged) prompt?.restore?.();
      unsubscribe();
      signal.removeEventListener("abort", stop);
      let kept = false;
      try {
        try {
          if (stopping) await stopping;
          else if (threadId && !entry.rpc.failure) await cleanTerminals(entry.rpc, threadId);
          if (conversation && succeeded && !signal.aborted && !entry.bridgeClosed) {
            if (catalog) kept = await this.keepIdle(key, entry, signal);
            else {
              const released = await this.releaseThread(entry);
              await this.closeBridge(entry);
              if (released) kept = await this.keepIdle(key, entry, signal);
            }
          }
        } finally {
          if (!kept && entry) await this.closeEntry(entry);
        }
      } catch (problem) {
        // Keep stale drops silent after attempting all cleanup.
        if (!droppedBeforeHandoff) {
          const error = asError(problem);
          error.cleanupFailure = true;
          throw error;
        }
      }
    }
  }

  sessionKey(agent, place) {
    return this.store.key(agent.key, place.root ? `${place.channelId}/${place.root}` : place.channelId);
  }
  state(agent, place) {
    const key = this.sessionKey(agent, place);
    return [...this.jobs].some((job) => job.key === key) ? "active" : "idle";
  }
  async control(agent, place, action) {
    const key = this.sessionKey(agent, place);
    const jobs = [...this.jobs].filter((job) => job.key === key);
    if (action === "interrupt") {
      for (const job of jobs) job.controller.abort(new DOMException("Stopped by owner.", "AbortError"));
      const results = await Promise.allSettled([...jobs.map((job) => job.done), this.closeIdle(key)]);
      const failure = results.find((result, index) => result.status === "rejected" &&
        (index >= jobs.length || result.reason.cleanupFailure));
      if (failure) throw failure.reason;
    } else if (action === "new") {
      if (jobs.length) throw new Error("Stop this conversation before starting a new session.");
      this.store.remove(key);
      await this.closeIdle(key);
    } else throw new Error("This plugin supports Stop and New session; Compact is not available.");
    this.changed();
  }
  async retire(agent) {
    for (const [key, entry] of this.modelCatalogs) {
      if (agent !== undefined && entry.agent !== agent) continue;
      this.modelCatalogs.delete(key);
      entry.controller.abort();
    }
    const jobs = [...this.jobs].filter((job) => agent === undefined || job.agent === agent);
    for (const job of jobs) job.controller.abort(new DOMException("Agent stopped.", "AbortError"));
    const closing = [...this.idle].filter(([, idle]) => agent === undefined || idle.agent === agent)
      .map(([key]) => this.closeIdle(key));
    const results = await Promise.allSettled([...jobs.map((job) => job.done), ...closing]);
    const failure = results.find((result, index) => result.status === "rejected" &&
      (index >= jobs.length || result.reason.cleanupFailure));
    if (failure) throw failure.reason;
  }
  async dispose() {
    this.disposed = true;
    this.renewals.clear();
    const polling = this.stopPolling?.();
    this.offProcessLimit?.();
    this.offProcessLimit = undefined;
    const catalogs = Promise.allSettled([...this.modelCatalogs.values()].map((entry) => entry.ready));
    this.modelCatalogController.abort();
    this.modelCatalogs.clear();
    try { await this.retire(); }
    finally {
      await catalogs;
      await polling;
      this.listeners.clear();
    }
  }
}

export class SettingsDraft {
  constructor(config) {
    this.base = settings(config);
    this.source = JSON.stringify(this.base);
    this.value = { draft: this.base, busy: false, error: "" };
    this.listeners = new Set();
  }
  snapshot = () => this.value;
  subscribe = (listener) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  update(change) {
    this.value = { ...this.value, ...change };
    for (const listener of this.listeners) listener();
  }
  reconcile(config) {
    const base = settings(config), source = JSON.stringify(base);
    if (this.value.busy || source === this.source) return;
    const draft = { ...base };
    for (const key of Object.keys(base))
      if (this.value.draft[key] !== this.base[key]) draft[key] = this.value.draft[key];
    this.base = base;
    this.source = source;
    this.update({ draft });
  }
  reset(config) {
    if (this.value.busy) return;
    this.base = settings(config);
    this.source = JSON.stringify(this.base);
    this.update({ draft: this.base, error: "" });
  }
  async save(config, save) {
    if (this.value.busy) return;
    try {
      validate(this.value.draft);
      const next = { ...config, ...this.value.draft };
      this.update({ busy: true, error: "" });
      await save(next);
      this.base = settings(next);
      this.update({ draft: this.base });
    } catch (problem) { this.update({ error: asError(problem).message }); }
    finally { this.update({ busy: false }); }
  }
}

function components(React, host, runtime, ui) {
  const h = React.createElement;
  const { Transcript, Subview, useOpenTranscript } = ui ?? {};
  // The host remounts the editor between Identity and Settings. Keep drafts
  // and in-flight saves in memory for this plugin lifetime, isolated by agent.
  const drafts = new Map();
  const button = (text, props = {}) => h("button", {
    type: "button", "data-buzz-ui": "", className: "buzz-button",
    "data-variant": "subtle", "data-size": "sm", ...props,
  }, h("span", { className: "buzz-button-label" }, text));
  function useCatalog(workspace, enabled, agent) {
    const [path, setPath] = React.useState(workspace);
    const [revision, setRevision] = React.useState(0);
    const [catalog, setCatalog] = React.useState({ models: [], defaultModel: "", defaultEffort: "", loading: true, error: "" });
    React.useEffect(() => {
      if (!enabled) return;
      const controller = new AbortController();
      setCatalog((previous) => ({ ...previous, loading: true, error: "" }));
      void readModelCatalog(host, path, controller.signal, agent).then((result) => {
        if (!controller.signal.aborted) setCatalog({ ...result, loading: false, error: "" });
      }, () => {
        if (!controller.signal.aborted) setCatalog((previous) => ({ ...previous, loading: false,
          error: "Could not load models. Check the workspace path and local Codex connection, then retry." }));
      });
      return () => controller.abort();
    }, [path, revision, enabled, agent?.key, agent?.pubkey, agent?.type, agent?.place, !!agent?.protection]);
    return { ...catalog, workspaceChanged: () => setPath(workspace.trim()), refresh: () => {
      setPath(workspace.trim()); setRevision((previous) => previous + 1);
    } };
  }
  function Fields({ agent, config, onChange, disabled, harnessControl, section }) {
    const id = React.useId();
    const identity = section !== "runtime", execution = section !== "identity";
    const catalog = useCatalog(config.workspace, identity && !agent?.protection, agent);
    const choices = modelChoices(catalog, config);
    const update = (name) => (event) => onChange({ ...config, [name]: event.target.value });
    const select = (name, title, options, { disabled: unavailable = disabled, onChange: choose = update(name) } = {}) => {
      const matchHarness = name === "model" || name === "effort";
      return h("div", {
        className: "buzz-select", "data-variant": "compact", "data-appearance": "outlined",
        style: { minWidth: 0, maxWidth: "100%", position: matchHarness ? "relative" : undefined },
      }, h("select", {
        id: `${id}-${name}`, "aria-label": title, role: "combobox", "data-buzz-ui": "",
        className: "buzz-button", "data-variant": "outline", "data-size": "sm",
        "data-button-shape": matchHarness ? "control" : undefined,
        "data-disabled": matchHarness && unavailable ? "" : undefined,
        disabled: unavailable, value: config[name], onChange: choose,
        style: {
          appearance: matchHarness ? "none" : "auto", minWidth: 0, maxWidth: "100%",
          ...(matchHarness && {
            fieldSizing: "content", textOverflow: "ellipsis",
            paddingInlineEnd: "calc(2 * var(--space-4) + var(--space-row-gap))",
          }),
        },
      }, options.map(({ value, label, disabled }) => h("option", { key: value, value, disabled }, label))),
      matchHarness && h("svg", {
        "aria-hidden": true, focusable: "false", viewBox: "0 0 24 24",
        fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round",
        style: {
          position: "absolute", insetInlineEnd: "var(--space-4)", insetBlockStart: "50%", transform: "translateY(-50%)",
          width: "var(--space-4)", height: "var(--space-4)", pointerEvents: "none",
          color: unavailable ? "var(--text-unavailable)" : "var(--text-standard)",
        },
      }, h("path", { d: "m6 9 6 6 6-6" })));
    };
    const row = (name, title, control) => h("div", { key: name, "data-buzz-ui": "", className: "buzz-preference-row" },
      h("div", { className: "buzz-preference-row-content" },
        h("label", { htmlFor: `${id}-${name}`, className: "buzz-preference-row-label" }, title)),
      h("div", { className: "buzz-preference-row-trailing" }, control));
    const field = (name, title, control) => h("div", { className: "buzz-field" },
      h("label", { htmlFor: `${id}-${name}`, className: "buzz-field-label" }, title), control);
    const group = (...children) => h("div", { "data-buzz-ui": "", className: "buzz-settings-group", "data-layout": "rows" }, ...children);
    return h("div", { "data-buzz-ui": "", style: { display: "grid", minWidth: 0, gap: "var(--space-6)" } },
      identity && h("div", { style: { display: "grid", minWidth: 0, gap: "var(--space-2)" } },
        group(harnessControl,
          row("model", "Model", select("model", "Model", choices.models, {
            disabled: disabled || catalog.loading || !!catalog.error,
            onChange: (event) => onChange(changeModel(config, catalog, event.target.value)),
          })),
          row("effort", "Thinking", select("effort", "Thinking", choices.efforts, {
            disabled: disabled || catalog.loading || !!catalog.error,
          }))),
        h("div", { style: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "var(--space-2)" } },
          h("span", { role: catalog.error ? "alert" : "status", className: catalog.error ? "buzz-field-error" : "buzz-field-description",
            style: { flex: "1 1 12rem" } },
            catalog.error || (catalog.loading ? "Loading Codex models…" : "Defaults follow your local Codex settings.")),
          button(catalog.error ? "Retry" : "Refresh models", { disabled: disabled || catalog.loading, onClick: catalog.refresh,
            "aria-label": catalog.error ? "Retry loading Codex models" : "Refresh Codex models" }))),
      execution && field("workspace", "Workspace", h("input", {
        id: `${id}-workspace`, className: "buzz-input", "data-buzz-ui": "", type: "text",
        value: config.workspace, onChange: update("workspace"), onBlur: catalog.workspaceChanged,
        disabled, spellCheck: false, autoCapitalize: "none", autoCorrect: "off",
      })),
      execution && group(
        row("scope", "Sessions", select("scope", "Sessions", [
          { value: "thread", label: "One session per thread" }, { value: "channel", label: "One session per channel" },
        ]))),
      identity && field("instructions", "Instructions", h("textarea", {
        id: `${id}-instructions`, className: "buzz-textarea", "data-buzz-ui": "", "data-appearance": "outlined",
        value: config.instructions, onChange: update("instructions"), disabled, rows: 8,
      })),
      execution && group(
        row("sandbox", "Execution access", select("sandbox", "Execution access", [
          { value: "read-only", label: "Read only" }, { value: "workspace-write", label: "Workspace only" },
          { value: "danger-full-access", label: "Full host access" },
        ]))),
      execution && h("p", { className: "buzz-field-description", style: { margin: 0 } }, config.sandbox === "danger-full-access"
        ? "Commands can access files outside the workspace and use unrestricted networking, including local device services."
        : "Sandboxed commands may be blocked from starting local services. Full host access permits host commands and unrestricted networking."),
      execution && h("p", { className: "buzz-field-description", style: { margin: 0 } }, "MCP tools follow their configured permissions."));
  }
  function Create({ config, onChange, disabled }) {
    return h(Fields, { config: settings(config), onChange, disabled });
  }
  function Settings(props) {
    if (props.agent.configProblem) return h("div", {
      "data-buzz-ui": "", style: { display: "grid", gap: "var(--space-6)" },
    }, props.settingsSection !== "runtime" && props.settingsHost?.typeControl?.(false),
    h("p", { role: "status", className: "buzz-field-description" },
      "Buzz could not load this agent’s saved settings. Resolve the error above before editing instructions or other settings."),
    props.settingsSection !== "identity" && props.settingsContent);
    return h(SettingsEditor, props);
  }
  function SettingsEditor({ agent, save, settingsHost, settingsSection, settingsContent }) {
    let editor = drafts.get(agent.key);
    if (!editor) { editor = new SettingsDraft(agent.config); drafts.set(agent.key, editor); }
    const { draft, busy, error } = React.useSyncExternalStore(editor.subscribe, editor.snapshot);
    React.useEffect(() => { editor.reconcile(agent.config); }, [editor, agent.config, busy]);
    const dirty = JSON.stringify(draft) !== JSON.stringify(settings(agent.config));
    const submit = async (event) => {
      event.preventDefault();
      await editor.save(agent.config, (next) => settingsHost?.pendingSave ? settingsHost.pendingSave(next) : save(next));
    };
    return h("form", { "data-buzz-ui": "", onSubmit: submit, style: { display: "grid", minWidth: 0, gap: "var(--space-6)" } },
      h(Fields, { key: settingsHost?.pendingSave ? "pending" : agent.key,
        agent: settingsHost?.pendingSave && !agent.protection ? undefined : agent,
        config: draft, onChange: (draft) => editor.update({ draft }), disabled: busy, section: settingsSection,
        harnessControl: settingsSection !== "runtime" ? settingsHost?.typeControl?.(dirty) : undefined }),
      error && h("p", { role: "alert", className: "buzz-field-error" }, error),
      h("div", { style: { display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: "var(--space-2)" } },
      (dirty || error) && button("Discard changes", { disabled: busy, onClick: () => editor.reset(agent.config) }),
      button(busy ? "Saving…" : "Save", {
        type: "submit", "data-variant": "prominent", "data-size": "md",
        disabled: busy || (!dirty && !settingsHost?.pendingSave),
      })),
      settingsSection !== "identity" && settingsContent);
  }
  const mono = { fontFamily: "var(--font-mono)", fontSize: "var(--text-mono)",
    lineHeight: "var(--text-mono--line-height)", letterSpacing: "var(--text-mono--letter-spacing)",
    fontWeight: "var(--text-mono--font-weight)" };
  function CodeBlock({ text, language }) {
    return h("div", { style: { minWidth: 0 } },
      language && h("div", { className: "text-caption text-subtle", style: { marginBottom: "var(--space-1)" } }, language),
      h("pre", { tabIndex: 0, "aria-label": language ? `${language} code` : "Code or output",
        style: { ...mono, maxHeight: "24rem", maxWidth: "100%", overflow: "auto", margin: 0,
          padding: "var(--space-3)", border: "1px solid var(--border-standard)", borderRadius: "var(--radius-row)",
          background: "var(--surface-inset)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, h("code", { style: { font: "inherit" } }, text)));
  }
  const inline = (text) => transcriptInline(text).map((part, index) => part.type === "text" ? part.text
    : h(part.type === "code" ? "code" : part.type, { key: index, style: part.type === "code" ? {
      ...mono, borderRadius: "var(--radius-chip)", background: "var(--affordance-subtle)",
      padding: "var(--space-half) var(--space-1h)", whiteSpace: "pre-wrap", overflowWrap: "anywhere",
    } : undefined }, part.text));
  function TranscriptText({ text, format }) {
    if (format === "code") return h(CodeBlock, { text });
    return h("div", { className: "text-message", style: { display: "grid", gap: "var(--space-2)", minWidth: 0, overflowWrap: "anywhere" } },
      transcriptBlocks(text).map((block, index) => {
        if (block.type === "code") return h(CodeBlock, { key: index, text: block.text, language: block.language });
        if (block.type === "list") return h(block.ordered ? "ol" : "ul", { key: index, start: block.start,
          style: { margin: 0, paddingInlineStart: "var(--space-6)", listStyleType: block.ordered ? "decimal" : "disc" } },
        block.items.map((item, at) => h("li", { key: at, style: { marginBlock: "var(--space-1)" } }, inline(item))));
        const title = block.type === "heading";
        return h(title ? `h${block.level}` : "p", { key: index,
          className: title ? block.level === 1 ? "text-heading" : block.level === 2 ? "text-body-lg" : "text-label" : undefined,
          style: { margin: 0, whiteSpace: "pre-wrap", ...(title ? { fontWeight: "var(--type-weight-medium)" } : {}) } },
        block.type === "plain" ? block.text : inline(block.text));
      }));
  }
  const paragraph = (content, props = {}) => h("p", { className: "buzz-field-description", style: { margin: 0 }, ...props }, content);
  const moreTurns = () => paragraph(`Showing the latest ${TRANSCRIPT_TURNS} turns. Earlier turns remain in Codex’s session history.`);
  const noSession = "No Codex session is saved for this conversation yet. Send the agent a message to start one.";
  const protectedActivity = () => paragraph("This plugin cannot read protected-agent transcripts.");
  const transcriptReadKey = (session) => `${session.key}/${session.threadId ?? "invalid"}`;

  function HostTranscript({ agent, selected, readKey, working, openConversation }) {
    const previous = React.useRef([]);
    const read = async (signal, held) => {
      if (selected.problem) throw new Error(selected.problem);
      const history = await runtime.readHistory(selected, { signal, native: true, held, agent });
      signal.throwIfAborted();
      if (!history) return;
      const turns = hostTranscriptTurns(history, selected, held ?? previous.current);
      previous.current = held ? [...held.slice(0, -1), ...turns] : turns;
      return { turns, more: history.more };
    };
    return h(Transcript, { agent, working, readKey, read, openConversation,
      readLatest: async (signal, held) => (await read(signal, held))?.turns,
      reading: "Reading the Codex transcript…",
      failed: "Could not read the Codex transcript",
      missing: paragraph("The Codex transcript is unavailable on this computer."),
      notes: (data) => data.more ? moreTurns() : undefined });
  }

  function useSessionRows(agent) {
    const [, setRevision] = React.useState(0);
    React.useEffect(() => runtime.subscribe(() => setRevision((value) => value + 1)), []);
    return agent.protection ? [] : runtime.store.list(agent.key);
  }

  const stack = { display: "grid", minWidth: 0 };
  const conversationName = ({ channelId, label }) => label || channelId.slice(0, 8);
  const conversationScope = ({ root }) => root ? `Thread ${root.slice(0, 8)}` : "Channel";
  const dmId = ({ label, channelId }) => label === "DM" ? channelId.slice(0, 8) : undefined;
  const transcriptTitle = (session) => [
    conversationName(session), conversationScope(session), dmId(session),
  ].filter(Boolean).join(" · ");

  function lastActive(at) {
    if (!at) return;
    const time = new Date(at);
    if (!Number.isFinite(time.getTime())) return;
    const now = new Date();
    const clock = time.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    if (time.toDateString() === now.toDateString()) return clock;
    const date = time.toLocaleDateString(undefined, {
      weekday: "short", day: "numeric", month: "short",
      ...(time.getFullYear() !== now.getFullYear() && { year: "numeric" }),
    });
    return `${date} at ${clock}`;
  }

  function ConversationSection({ id, title, rows, current, identifyDms, onView }) {
    return h("section", { "aria-labelledby": id, style: { ...stack, gap: "var(--space-2)" } },
      h("div", { className: "buzz-content-header", "data-inline": true, style: { marginBlockEnd: 0 } },
        h("div", { className: "buzz-content-header-copy" },
          h("h3", { id, className: "buzz-content-header-title" }, title))),
      h("div", { className: "buzz-settings-group", "data-layout": "form" },
        rows.length ? h("ul", { style: {
          ...stack, gap: "var(--space-4)", margin: 0, padding: 0, listStyle: "none",
        } }, rows.map((session, index) => {
          const shortId = identifyDms ? dmId(session) : undefined;
          const name = [conversationName(session), shortId].filter(Boolean).join(" · ");
          const time = lastActive(session.at);
          const scope = !current || rows.length > 1 ? conversationScope(session) : undefined;
          const status = session.working ? "Working" : !current || !time ? "Idle" : undefined;
          const detail = [scope, status, time && (current ? `Last active ${time}` : time)].filter(Boolean).join(" · ");
          const title = transcriptTitle(session);
          return h("li", { key: session.key, style: {
            display: "flex", flexWrap: "wrap", alignItems: "center", gap: "var(--space-3)", minWidth: 0,
            ...(index > 0 && { borderBlockStart: "1px solid var(--border-standard)", paddingBlockStart: "var(--space-4)" }),
          } },
          h("div", { style: { flex: "1 1 12rem", minWidth: 0 } },
            h("div", { className: "text-label-sm", title,
              style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
            }, name),
            h("p", { className: "text-body-sm text-subtle", style: { margin: 0 } }, detail)),
          h("button", { type: "button", className: "buzz-button", "data-variant": "subtle", "data-size": "sm",
            "aria-label": `View transcript: ${title}`, onClick: () => onView(session),
          }, "View transcript"));
        })) : h("p", { className: "text-body-sm text-subtle", style: { margin: 0 } },
          current ? noSession : "No other conversations saved in this app yet.")));
  }

  function ConversationPicker({ agent, conversation, initialTranscript, openConversation, close }) {
    const id = React.useId();
    const sessions = useSessionRows(agent).map((session) => ({
      ...session, working: runtime.state(agent, session) === "active",
    }));
    const current = conversation ? sessions.filter((session) =>
      session.channelId === conversation.channelId && (!session.root || session.root === conversation.rootId)) : [];
    const recent = sessions.filter((session) => !current.includes(session));
    const identifyDms = sessions.filter(({ label }) => label === "DM").length > 1;
    const initial = current.length === 1 ? current[0] : undefined;
    const { open, show, back } = useOpenTranscript(conversation, transcriptTitle,
      initialTranscript && { ...initialTranscript, initial }, close);
    const choose = current.length > 1 && Boolean(initialTranscript);
    React.useEffect(() => {
      // A new ambiguous opening should show both choices and retain the profile.
      if (choose && open) back({ keepOwner: true });
    }, [choose, initialTranscript?.opening]);

    if (agent.protection) return protectedActivity();
    const selected = open && sessions.find(({ key }) => key === open.key);
    const thread = initial ? initial.root : conversation?.rootId;
    const readKey = selected && transcriptReadKey(selected);
    return h("div", { "data-buzz-ui": "", style: { ...stack, gap: "var(--space-6)" } },
      conversation && h(ConversationSection, {
        id: id + "-current", title: thread ? "This thread" : "This channel", rows: current, current: true, identifyDms, onView: show,
      }),
      h(ConversationSection, { id: id + "-recent", title: "Recent conversations", rows: recent, identifyDms, onView: show }),
      open && !choose && h(Subview, { title: transcriptTitle(selected ?? open), backLabel: "Back to profile", onBack: back },
        selected ? h(HostTranscript, { key: readKey, agent, selected, readKey, working: selected.working, openConversation })
          : paragraph("This Codex session is no longer saved.", { role: "status" })));
  }

  function Activity(props) {
    return Transcript && Subview && typeof useOpenTranscript === "function"
      ? h(ConversationPicker, { ...props, key: props.agent.key })
      : h(DropdownActivity, props);
  }

  function DropdownActivity({ agent, conversation, initialTranscript, openConversation }) {
    const conversationId = React.useId();
    const rows = useSessionRows(agent);
    const [choice, setChoice] = React.useState();
    const [refresh, setRefresh] = React.useState(0);
    const [read, setRead] = React.useState();
    const opening = React.useRef();
    if (initialTranscript) opening.current = initialTranscript.opening;
    React.useEffect(() => {
      if (Transcript || agent.protection) return;
      const visible = () => { if (!document.hidden) setRefresh((value) => value + 1); };
      globalThis.document?.addEventListener("visibilitychange", visible);
      return () => globalThis.document?.removeEventListener("visibilitychange", visible);
    }, [!!agent.protection]);
    const context = `${agent.key}/${conversation?.channelId ?? ""}/${conversation?.rootId ?? ""}`;
    const here = openedSession(rows, conversation);
    const selected = choice?.context === context && choice.opening === opening.current
      ? rows.find((row) => row.key === choice.key) : here;
    const readKey = selected ? transcriptReadKey(selected) : "";
    const working = !!selected && runtime.state(agent, selected) === "active";
    React.useEffect(() => { initialTranscript?.done(); }, [context, initialTranscript?.opening]);
    React.useEffect(() => {
      if (Transcript || !selected || agent.protection) return;
      const controller = new AbortController();
      let timer;
      const load = async () => {
        if (controller.signal.aborted) return;
        if (!globalThis.document?.hidden) {
          setRead((previous) => ({ key: readKey, busy: true, data: previous?.key === readKey ? previous.data : undefined }));
          try {
            if (selected.problem) throw new Error(selected.problem);
            const data = await runtime.transcript(selected, controller.signal, agent);
            if (!controller.signal.aborted) setRead({ key: readKey, data });
          } catch {
            if (!controller.signal.aborted) setRead((previous) => ({ ...previous, key: readKey, busy: false,
              error: selected.problem || "Could not read the Codex transcript. The local session may be unavailable; try refreshing." }));
          }
        }
        if (!controller.signal.aborted && working) timer = setTimeout(load, 2500);
      };
      void load();
      return () => { controller.abort(); clearTimeout(timer); };
    }, [readKey, working, refresh, !!agent.protection]);
    const shown = read?.key === readKey ? read : undefined;
    const status = (value) => ({ inProgress: "Working", completed: "Completed", interrupted: "Stopped", failed: "Failed" })[value] || value;
    if (agent.protection) return protectedActivity();
    return h("div", { "data-buzz-ui": "", style: { display: "grid", minWidth: 0, gap: "var(--space-6)" } },
      h("div", { className: "buzz-field" },
        h("label", { htmlFor: conversationId, className: "buzz-field-label" }, "Conversation"),
        h("div", { style: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "var(--space-2)" } },
        h("div", { "data-buzz-ui": "", className: "buzz-select", "data-variant": "compact", "data-appearance": "outlined",
          style: { position: "relative", flex: "1 1 12rem", minWidth: 0 } },
          h("select", { id: conversationId, "data-buzz-ui": "", className: "buzz-button buzz-select-trigger",
            "data-variant": "outline", "data-size": "sm", value: selected?.key ?? "", disabled: !rows.length, "aria-label": "Transcript conversation",
            style: { appearance: "none", display: "block", width: "100%", minWidth: 0, textOverflow: "ellipsis", paddingInlineEnd: "var(--space-8)" },
            onChange: (event) => setChoice({ context, opening: opening.current, key: event.target.value }) },
          !here && conversation && h("option", { value: "" }, "This conversation · No session yet"),
          rows.map((row) => h("option", { key: row.key, value: row.key }, row.key === here?.key && conversation
            ? "This conversation" : `${row.label || `Channel ${row.channelId.slice(0, 8)}`}${row.root ? ` · Thread ${row.root.slice(0, 8)}` : ""}`))),
          h("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2,
            "aria-hidden": true, focusable: false, style: { position: "absolute", insetInlineEnd: "var(--space-3)", top: "50%",
              transform: "translateY(-50%)", width: "var(--space-4)", height: "var(--space-4)", pointerEvents: "none", color: "var(--text-subtle)" } },
          h("path", { d: "m6 9 6 6 6-6", strokeLinecap: "round", strokeLinejoin: "round" }))),
        !Transcript && button("Refresh", { "aria-label": "Refresh transcript", "data-variant": "outline", disabled: !selected || shown?.busy,
          onClick: () => setRefresh((value) => value + 1) }))),
      !selected && paragraph(noSession, { role: "status" }),
      Transcript && selected && h(HostTranscript, { key: readKey, agent, selected, readKey, working, openConversation }),
      !Transcript && selected && !shown?.data && !shown?.error && paragraph("Reading the Codex transcript…", { role: "status" }),
      shown?.error && paragraph(shown.error, { role: "alert", className: "buzz-field-error" }),
      !Transcript && selected && paragraph(working ? "Working · Transcript updates automatically." : "Saved Codex transcript", { role: "status" }),
      shown?.data?.more && moreTurns(),
      shown?.data && !shown.data.turns.length && paragraph("This Codex session has no recorded turns yet."),
      shown?.data?.turns.map((turn) => h("section", { key: turn.id, "aria-label": `Turn ${status(turn.status)}`,
        style: { display: "grid", minWidth: 0, gap: "var(--space-3)", borderTop: "1px solid var(--border-standard)", paddingTop: "var(--space-4)" } },
        paragraph([turn.startedAt ? new Date(turn.startedAt * 1000).toLocaleString() : "Turn", status(turn.status)].filter(Boolean).join(" · ")),
        turn.error?.message && paragraph(turn.error.message, { role: "alert", className: "buzz-field-error" }),
        turn.items.map((item, index) => h("div", { key: item.id || index, style: { display: "grid", minWidth: 0, gap: "var(--space-2)" } },
          h("div", { className: "text-label-sm text-secondary" }, [item.title, status(item.status)].filter(Boolean).join(" · ")),
          item.text && h(TranscriptText, { text: item.text, format: item.format }),
          item.detail && h("details", null, h("summary", { className: "text-body-sm text-subtle", style: { cursor: "pointer" } },
            item.title === "Request" ? "Context" : item.title === "Command" ? "Output" : "Details"),
            h("div", { style: { marginTop: "var(--space-2)", minWidth: 0 } }, h(TranscriptText, { text: item.detail, format: item.detailFormat }))))))));
  }
  // Preserve the bundled icon.svg paths and let the
  // host choose the monochrome color for light, dark and selected states.
  function HarnessIcon({ size = "1em", "aria-hidden": hidden = true, ...props }) {
    const dimension = typeof size === "number" ? `${size / 16}rem` : size;
    return h("svg", {
      width: dimension, height: dimension, viewBox: "0 0 24 24",
      fill: "currentColor", "aria-hidden": hidden, focusable: "false", ...props,
    },
      h("path", { d: "M10.6815 1C8.11345 1 6.05273 3.0394 6.05273 5.52942V11.0577C6.05273 11.4124 6.24035 11.7405 6.54595 11.9205C7.21335 12.3134 8.05503 11.8321 8.05497 11.0577L8.05464 6.39572C8.05461 6.16264 8.17996 5.94757 8.38276 5.83269L14.0939 2.59738C14.1335 2.57502 14.1427 2.52176 14.1118 2.48842C13.2658 1.57505 12.0436 1 10.6815 1Z" }),
      h("path", { d: "M21.3275 9.069C21.3782 9.09769 21.4429 9.07421 21.461 9.01879C21.8419 7.8477 21.7372 6.53125 21.0619 5.38355C19.787 3.21695 16.9526 2.46555 14.7317 3.72367L9.82462 6.50345C9.53046 6.67008 9.34865 6.98205 9.34867 7.32014C9.34873 8.03227 10.1108 8.48491 10.7361 8.14428L14.9878 5.82846C15.1841 5.72151 15.4218 5.7235 15.6163 5.83369L21.3275 9.069Z" }),
      h("path", { d: "M10.0211 10.0093C9.60659 10.2351 9.34865 10.6693 9.34869 11.1413L9.34881 12.8363C9.34885 13.2929 9.59039 13.7153 9.98381 13.9469L11.3173 14.732C11.7076 14.9618 12.1899 14.9698 12.5877 14.7532L14.0579 13.9523C14.4654 13.7304 14.7222 13.3065 14.7301 12.8426L14.7574 11.2533C14.7654 10.7889 14.5228 10.3562 14.1226 10.1205L12.6825 9.27276C12.2922 9.04297 11.8099 9.03494 11.4121 9.2516L10.0211 10.0093Z" }),
      h("path", { d: "M14.8337 7.38608C14.1933 7.7349 14.1781 8.64894 14.8065 9.01892L18.9235 11.4426C19.121 11.5588 19.2423 11.7709 19.2423 12.0002V18.4708C19.2423 18.5187 19.2856 18.5553 19.3325 18.5455C20.5757 18.2868 21.7013 17.532 22.3822 16.3749C23.6528 14.2157 22.9039 11.449 20.6899 10.1948L15.7452 7.39368C15.4631 7.23387 15.1185 7.231 14.8337 7.38608Z" }),
      h("path", { d: "M17.4742 12.0909C16.8391 11.717 16.0368 12.1667 16.0242 12.9035L15.9433 17.6147C15.9395 17.8439 15.8147 18.0537 15.6154 18.1667L9.90417 21.402C9.86544 21.424 9.85637 21.4761 9.88659 21.5088C10.7326 22.4238 11.956 23 13.3195 23C15.8875 23 17.9482 20.9607 17.9482 18.4706V12.92C17.9482 12.5792 17.7679 12.2638 17.4742 12.0909Z" }),
      h("path", { d: "M14.6646 16.6883C14.6769 15.97 13.9099 15.5054 13.279 15.8491L9.01217 18.1732C8.81584 18.2802 8.5782 18.2781 8.38368 18.1679L2.67247 14.9327C2.62064 14.9033 2.55436 14.9273 2.53596 14.984C2.15577 16.1545 2.26079 17.4701 2.93571 18.617C4.2106 20.7836 7.04497 21.535 9.26591 20.2769L14.1894 17.4878C14.4782 17.3242 14.6589 17.0201 14.6646 16.6883Z" }),
      h("path", { d: "M9.16667 16.611C9.80728 16.2621 9.82252 15.3478 9.1939 14.9778L8.39596 14.508C8.38138 14.5001 8.36713 14.4918 8.35326 14.4829L5.07726 12.5542C4.87973 12.438 4.75846 12.2259 4.75846 11.9966V5.52604C4.75846 5.47828 4.71525 5.44181 4.66849 5.45153C3.42497 5.71006 2.29906 6.46491 1.61801 7.62233C0.347477 9.78151 1.09635 12.5482 3.31033 13.8024L8.25503 16.6034C8.5372 16.7633 8.88188 16.7661 9.16667 16.611Z" }));
  }
  const clearDraft = (key) => { if (key === undefined) drafts.clear(); else drafts.delete(key); };
  return { Create, Settings, Activity, HarnessIcon, clearDraft };
}

export function apply(ctx) {
  const kit = ctx.agents?.harness;
  if (!kit?.conversation || !kit?.systemPrompt || !kit?.turnPrompt || !kit?.tools || !kit?.reply ||
      !ctx.agents.snapshot || !ctx.agents.subscribe ||
      !ctx.host?.spawn || !ctx.host?.serveMcp || !ctx.host?.resolveDirectory || !ctx.host?.readFile)
    throw new Error("Codex with MCP requires the Buzz 1.x desktop plugin API and approved process, MCP and file access. Buzz 0.5 is unsupported.");
  const runtime = new CodexMcpRuntime(ctx.host, kit, globalThis.localStorage);
  const { Create, Settings, Activity, HarnessIcon, clearDraft } = components(ctx.react, ctx.host, runtime, ctx.agents.ui);
  ctx.agents.register({
    id: "codex-mcp",
    title: "Codex with MCP",
    icon: HarnessIcon,
    description: "Local Codex with your enabled MCP servers. Requires an installed, signed-in Codex CLI.",
    defaults: () => ({ config: settings() }),
    syncedSettings: { schema: SYNCED_SETTINGS_SCHEMA, withSynced: withSyncedSettings },
    carry: (config) => {
      const { instructions, workspace } = settings(config);
      return {
        ...(instructions.trim() && { instructions }),
        ...(workspace !== DEFAULT_WORKSPACE && { workspace }),
      };
    },
    adopt: (carry, config) => settings({ ...config,
      instructions: carry.instructions ?? config.instructions,
      workspace: carry.workspace ?? config.workspace,
    }),
    describeMigration: (config) => {
      const { model, effort, scope } = settings(config);
      return [
        { id: "model", label: "Model", isOverride: Boolean(model) },
        { id: "thinking", label: "Thinking", isOverride: Boolean(effort) },
        { id: "sessions", label: "Sessions", isOverride: scope !== settings().scope,
          unchangedKey: scope },
      ];
    },
    migrationWarning: "The new provider uses separate sessions. Review its model and permission settings.",
    summary: (agent) => settings(agent.config).model || "Codex default",
    mcpServers: {
      label: "Codex",
      transports: [],
      reserved: [BRIDGE_NAME],
      note: "Turn on servers from your Codex config here. Changes apply on the next turn. Add server is unsupported. Disable or remove custom entries before running this agent.",
      inherited: agent => runtime.inheritedMcp(agent),
    },
    Create,
    tabs: [{ id: "settings", role: "settings", splitSettings: true, title: "Settings", component: Settings },
      { id: "activity", role: "activity", title: "Activity", component: Activity }],
    sessions: {
      list: (agent) => runtime.store.list(agent).map((row) => ({ channelId: row.channelId,
        ...(row.root ? { root: row.root } : {}), ...(row.at ? { at: row.at } : {}),
        status: runtime.state({ key: agent }, row) === "active" ? "Working" : "Idle" })),
      subscribe: runtime.subscribe,
    },
    // This bounds admission/handover only; accepted turns have no wall-clock cap.
    timeoutMs: 30 * 60_000,
    supportsGuardedWake: true,
    resumes: true,
    credentialsRenewed: (listener) => runtime.credentialsRenewed(listener),
    protectionUnavailable: "This plugin does not implement protected-agent containment.",
    models: (agent) => runtime.models(agent),
    usage: createUsageReader(ctx.host, {
      ownerReadable: (key, channelId) => ctx.agents.conversationReads?.(key)?.ownerReadable?.(channelId),
      savedSessions: (key) => runtime.store.list(key),
    }),
    run: (delivery) => runtime.run(delivery),
    runOnce: (turn) => runtime.runOnce(turn),
    retire: async (key) => { await runtime.retire(key); clearDraft(key); },
    readFile: (agent, path, signal) => {
      signal.throwIfAborted();
      if (agent.protection) throw new Error("Protected agents are unsupported.");
      return ctx.host.readFile(path, { cwd: settings(agent.config).workspace });
    },
    sessionControls: {
      scope: (agent) => settings(agent.config).scope,
      state: (agent, place) => runtime.state(agent, place),
      run: (agent, place, action) => runtime.control(agent, place, action),
      subscribe: runtime.subscribe,
    },
  });
  const sync = () => {
    const snapshot = ctx.agents.snapshot();
    if (snapshot.status !== "loading") runtime.sync(snapshot.running);
  };
  ctx.effect(() => {
    const offAgents = ctx.agents.subscribe(sync);
    sync();
    return () => {
      offAgents();
      return runtime.dispose().finally(() => clearDraft());
    };
  });
}
