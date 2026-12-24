import test from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { CodexRpc, CodexMcpRuntime, SessionStore, BRIDGE_NAME, settings, threadParams, readModelCatalog,
  modelChoices, changeModel, withSyncedSettings, readTranscript, transcriptItem, transcriptInline, transcriptBlocks,
  displayCommand, openedSession, SettingsDraft, apply } from "../plugin.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
class MemoryStorage {
  values = new Map();
  get length() { return this.values.size; }
  key(index) { return [...this.values.keys()][index] ?? null; }
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, value); }
  removeItem(key) { this.values.delete(key); }
}

// Exercise the registered view contract without adding a browser dependency.
function settingsView(f, ui) {
  let registered, instance, activityRoot, renderedActivity, activityUpdatePending = false;
  const mounted = new Map(), effects = [], cleanups = [];
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useId: () => "settings-view",
    useEffect: (effect, deps) => {
      const { hooks } = instance;
      const index = instance.cursor++;
      const previous = hooks[index];
      if (deps && previous?.deps?.length === deps.length && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      effects.push(() => {
        previous?.cleanup?.();
        hooks[index] = { deps, cleanup: effect() };
      });
    },
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useRef: (initial) => instance.hooks[instance.cursor++] ??= { current: initial },
    useState: (initial) => {
      const { hooks } = instance;
      const index = instance.cursor++;
      if (!(index in hooks)) hooks[index] = { value: typeof initial === "function" ? initial() : initial };
      const state = hooks[index];
      return [state.value, (next) => {
        const value = typeof next === "function" ? next(state.value) : next;
        if (Object.is(state.value, value)) return;
        state.value = value;
        if (!activityRoot || activityUpdatePending) return;
        // Let runtime notifications update the mounted Activity using its current props.
        activityUpdatePending = true;
        queueMicrotask(() => {
          activityUpdatePending = false;
          if (activityRoot) renderedActivity = renderTree(activityRoot);
        });
      }];
    },
  };
  const before = globalThis.localStorage;
  globalThis.localStorage = f.storage;
  try {
    apply({ react, host: f.host, agents: { ...f.agents, ui,
      register: (value) => { registered = value; } },
      effect: (effect) => { cleanups.push(effect()); } });
  } finally {
    if (before === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = before;
  }
  function unmount(path, component) {
    mounted.delete(path);
    for (const hook of component.hooks) hook?.cleanup?.();
  }
  function renderTree(root) {
    effects.length = 0;
    const seen = new Set();
    function expand(node, path) {
      if (!node || typeof node !== "object") return node;
      if (typeof node.type === "function") {
        const identity = `${path}/${JSON.stringify([node.type.name, node.props.key])}`;
        seen.add(identity);
        if (!mounted.has(identity)) mounted.set(identity, { hooks: [] });
        instance = mounted.get(identity);
        instance.cursor = 0;
        const props = node.children.length ? { ...node.props, children: node.children } : node.props;
        return expand(node.type(props), identity);
      }
      return { ...node, children: node.children.map((child, index) => expand(child, `${path}/${node.type}/${index}`)) };
    }
    const tree = expand(root, "");
    for (const [path, component] of mounted) if (!seen.has(path)) unmount(path, component);
    return tree;
  }
  const all = (node) => !node || typeof node !== "object" ? [] : [node, ...node.children.flatMap(all)];
  return {
    react,
    mcp: registered.mcpServers,
    tab: registered.tabs.find((tab) => tab.role === "settings"),
    render(props, create = false) {
      activityRoot = undefined;
      return renderTree(react.createElement(create ? registered.Create : this.tab.component, props));
    },
    activity(props) {
      activityRoot = react.createElement(registered.tabs.find((tab) => tab.role === "activity").component, props);
      renderedActivity = renderTree(activityRoot);
      return renderedActivity;
    },
    get renderedActivity() { return renderedActivity; },
    remount(props) {
      for (const [path, component] of mounted) unmount(path, component);
      return this.render(props);
    },
    retire(key) { return registered.retire(key); },
    control: (agent, place, action) => registered.sessionControls.run(agent, place, action),
    models: (agent) => registered.models(agent),
    run: (delivery) => registered.run(delivery),
    credentialsRenewed: (listener) => registered.credentialsRenewed(listener),
    runOnce: (turn) => registered.runOnce(turn),
    all,
    runEffects() { for (const effect of effects.splice(0)) effect(); },
    async dispose() {
      activityRoot = undefined;
      for (const [path, component] of mounted) unmount(path, component);
      for (const cleanup of cleanups.reverse()) await cleanup?.();
    },
  };
}

function withToolCatalog(invoke, catalog = []) {
  return async (message) => message.method === "tools/list"
    ? { jsonrpc: "2.0", id: message.id, result: { tools: catalog } } : invoke(message);
}

function fixture({ complete = true, fail, interceptTurnStart, holdThreadWrite, finalSend = false, normalized = {}, resolved = {},
  failure = { message: "Fixture failure" }, onProcessLimit,
  modelPages = [], turnPages = [], itemPages = {}, resumeTurns = [],
  account = { account: { type: "chatgpt" } }, version = "0.172.0" } = {}) {
  const storage = new MemoryStorage();
  const calls = [], processes = [], bridges = [], replies = [], prompts = [], turns = [];
  const starts = new Map();
  let restores = 0, acknowledged = 0;
  const host = {
    onProcessLimit,
    resolveDirectory: async (path) => path.replace(/^~\//, "/home/test/"),
    readFile: async () => new Uint8Array([1]),
    serveMcp: async (handler) => {
      const closed = deferred();
      const bridge = { url: `http://127.0.0.1:${1000 + bridges.length}/mcp`,
        headers: [{ name: "Authorization", value: "Bearer bridge-secret" }],
        closed: closed.promise, rawHandler: async (message) => handler(message), closeCount: 0,
        async handler(message) {
          if (message.method === "tools/call" && bridge.turn) return bridge.turn.callTool(message);
          return bridge.rawHandler(message);
        },
        async close() { bridge.closeCount++; closed.resolve(); } };
      bridges.push(bridge);
      return bridge;
    },
    spawn: async (_id, options) => {
      const exit = deferred();
      let bridge = bridges.at(-1);
      let buffer = "";
      let turnCount = 0;
      let threadId = "thread-1";
      let modelPage = 0;
      let turnPage = 0;
      const itemOffsets = new Map();
      const send = (message) => {
        const text = JSON.stringify(message) + "\n";
        // Exercise split UTF-8-decoded stdout chunks and multiple frames.
        options.onStdout(text.slice(0, 7)); options.onStdout(text.slice(7));
      };
      const process = {
        exited: exit.promise, options, ended: false, send,
        async write(data) {
          buffer += data;
          while (buffer.includes("\n")) {
            const at = buffer.indexOf("\n");
            const message = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1);
            calls.push(message);
            if (!message.method || message.id == null) continue;
            if (message.method === fail || (typeof fail === "function" && fail(message))) {
              send({ id: message.id, error: failure });
              continue;
            }
            if (message.method === "turn/start" && interceptTurnStart?.(message, send)) continue;
            let result = {};
            if (message.method === "initialize") result = { userAgent: `buzz_codex_mcp/${version} (fixture)` };
            if (message.method === "account/read") result = account;
            if (message.method === "config/read") result = { config: normalized };
            if (message.method === "model/list") result = modelPages[modelPage++] ?? { data: [], nextCursor: null };
            if (message.method === "thread/turns/list") result = turnPages[turnPage++] ?? { data: [], nextCursor: null };
            if (message.method === "thread/items/list") {
              const turn = message.params.turnId, offset = itemOffsets.get(turn) ?? 0;
              result = typeof itemPages[turn] === "function" ? itemPages[turn](message.params)
                : itemPages[turn]?.[offset] ?? { data: [], nextCursor: null };
              itemOffsets.set(turn, offset + 1);
            }
            if (["thread/start", "thread/resume"].includes(message.method)) {
              const url = message.params.config?.mcp_servers?.[BRIDGE_NAME]?.url;
              bridge = bridges.find((candidate) => candidate.url === url);
              threadId = message.params.threadId ?? "thread-1";
              result = {
                thread: { id: threadId, turns: message.method === "thread/resume" && !message.params.excludeTurns ? resumeTurns : [] },
                model: message.params.model || normalized.model || "server-default-model",
                reasoningEffort: message.params.config?.model_reasoning_effort ?? normalized.model_reasoning_effort ?? null,
                ...resolved,
              };
            }
            if (message.method === "thread/unsubscribe") result = { status: "unsubscribed" };
            if (message.method === "turn/start") result = { turn: { id: `turn-${++turnCount}` } };
            if (message.method === "thread/backgroundTerminals/list") result = { data: [], nextCursor: null };
            send({ id: message.id, result });
            if (holdThreadWrite && ["thread/start", "thread/resume"].includes(message.method)) await holdThreadWrite;
            if (message.method === "turn/start") {
              const turnId = result.turn.id;
              send({ method: "turn/started", params: { threadId, turn: result.turn } });
              let callCount = 0;
              const prepareTool = (request) => {
                const callId = `call-${++callCount}`;
                const { name, arguments: args } = request.params;
                const wire = { ...request, params: { ...request.params,
                  _meta: { callId, "x-codex-turn-metadata": { thread_id: threadId, turn_id: turnId } } } };
                const announce = () => send({ method: "item/started", params: { threadId, turnId,
                  item: { id: callId, type: "mcpToolCall", server: BRIDGE_NAME, tool: name, arguments: args } } });
                return { wire, announce };
              };
              const callTool = (request) => {
                const { wire, announce } = prepareTool(request);
                announce();
                return bridge.rawHandler(wire);
              };
              const finish = async (text = "Result from Codex") => {
                if (finalSend) await callTool({ id: 90, method: "tools/call",
                  params: { name: "send", arguments: { content: "Sent through Buzz", final: true } } });
                send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", text } } });
                send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
              };
              const reject = (error) => send({ method: "turn/completed", params: { threadId,
                turn: { id: turnId, status: "failed", error } } });
              const turn = { finish, reject, process, message, callTool, prepareTool };
              if (bridge) bridge.turn = turn;
              turns.push(turn);
              starts.get(turns.length)?.resolve();
              if (complete) queueMicrotask(() => void finish());
            }
          }
        },
        async end() { process.ended = true; exit.resolve(0); },
        async kill() { process.ended = true; exit.resolve(null); },
      };
      processes.push(process);
      return process;
    },
  };
  const kit = {
    conversation: async (delivery, scope) => delivery.ignore ? undefined : {
      key: delivery.conversation ?? "channel", channel: "channel", topLevel: true, scope, where: delivery.where,
    },
    systemPrompt: async (_delivery, options) => "Buzz prompt: " + options.instructions,
    standalonePrompt: (_agent, text) => "Standalone context\n" + text,
    turnPrompt: async (_delivery, _conversation, options) => {
      prompts.push(options);
      return { text: "User request", cursor: `cursor-${prompts.length}`, restore() { restores++; } };
    },
    tools: () => withToolCatalog(async () => ({ jsonrpc: "2.0", id: 90, result: { content: [], isError: false } })),
    reply: async (_agent, _conversation, text, options) => { replies.push({ text, options }); },
  };
  let snapshot = { status: "ready", running: [{ key: "agent" }] };
  const agentListeners = new Set();
  const agents = { harness: kit, snapshot: () => snapshot,
    subscribe(listener) { agentListeners.add(listener); return () => agentListeners.delete(listener); } };
  const updateAgents = (running, status = "ready") => {
    snapshot = { status, running };
    for (const listener of agentListeners) listener();
  };
  const runtime = new CodexMcpRuntime(host, kit, storage);
  const delivery = (overrides = {}) => ({
    trigger: { type: "mention" },
    agent: { key: "agent", name: "Tester", pubkey: "agent", owner: "owner", relay: "wss://example.org" },
    signal: new AbortController().signal, config: settings(),
    acknowledged() { acknowledged++; }, ...overrides,
  });
  const started = (count) => {
    if (turns.length >= count) return Promise.resolve();
    if (!starts.has(count)) starts.set(count, deferred());
    return starts.get(count).promise;
  };
  // Model the host's handover and working hold as separate promises. Most
  // tests wait for activity; handover/deadline tests call runtime.run directly.
  const run = async (delivery) => {
    let activity;
    await runtime.run({ ...delivery, workingUntil(pending) {
      activity = pending;
      delivery.workingUntil?.(pending);
    } });
    return activity;
  };
  return { runtime, host, kit, storage, calls, processes, bridges, replies, prompts, turns,
    delivery, started, run, agents, updateAgents, agentListeners, get restores() { return restores; }, get acknowledged() { return acknowledged; } };
}

const selected = (...enabledInherited) => ({ mcpServers: { servers: [], enabledInherited } });

test("native MCP card discovers only available names with scoped config access", async (t) => {
  const f = fixture({ normalized: { mcp_servers: {
    local: { command: "secret", env: { KEY: "secret" } }, disabled: { enabled: false },
  } } });
  const view = settingsView(f);
  t.after(() => view.dispose());
  assert.deepEqual(view.mcp.transports, []);
  assert.deepEqual(view.mcp.reserved, [BRIDGE_NAME]);
  const agent = { ...f.delivery().agent, place: "here", config: { workspace: "/local" } };
  assert.deepEqual(await view.mcp.inherited(agent), {
    servers: [{ name: "local", source: "From your Codex config" }], taken: ["local", "disabled"],
  });
  assert.equal(f.processes[0].options.envAgent, agent.pubkey);
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.calls.find(c => c.method === "config/read").params.cwd, "/local");
  for (const fields of [{ protection: {} }, { place: "away" }, { configProblem: true }])
    assert.deepEqual((await view.mcp.inherited({ ...agent, ...fields })).servers, []);
  assert.equal(f.processes.length, 1);
});

test("native MCP discovery handles Desktop 1.0.21 and sanitizes config errors", async (t) => {
  let failed = false;
  const f = fixture({ fail: message => failed && message.method === "config/read",
    failure: { message: "private config value" }, normalized: { mcp_servers: { remote: { url: "private" } } } });
  const spawn = f.host.spawn;
  f.host.spawn = async (id, options) => {
    if (options.secrets) throw "That secret is not available to this process";
    assert.equal(options.envAgent, undefined);
    return spawn(id, options);
  };
  const view = settingsView(f);
  t.after(() => view.dispose());
  const agent = f.delivery().agent;
  assert.deepEqual((await view.mcp.inherited(agent)).servers, [{ name: "remote", source: "From your Codex config" }]);
  failed = true;
  await assert.rejects(view.mcp.inherited(agent), { message: "Could not read MCP servers from your Codex config." });
  assert.ok(f.processes.every(process => process.ended));
});

test("native MCP choices survive a draft, sync and reconstruction and invalidate warm reuse", async (t) => {
  const normalized = { mcp_servers: { local: { command: "fixture", enabled: true }, other: { url: "https://example.org" } } };
  const f = fixture({ normalized });
  t.after(() => f.runtime.dispose());
  const draft = new SettingsDraft(selected("other"));
  draft.update({ draft: { ...settings(), model: "test" } });
  let saved;
  await draft.save(selected("local", "gone"), next => { saved = JSON.parse(JSON.stringify(withSyncedSettings(next, {}))); });
  assert.deepEqual(saved.mcpServers, selected("local", "gone").mcpServers);
  const run = async (config, on, count) => {
    await f.run(f.delivery({ config }));
    const calls = f.calls.filter(c => ["thread/start", "thread/resume"].includes(c.method));
    assert.equal(calls.length, count);
    const servers = calls.at(-1).params.config.mcp_servers;
    assert.equal(servers.local.enabled, on);
    assert.equal(servers.other.enabled, false);
    assert.equal(Object.hasOwn(servers, "gone"), false);
    assert.equal(servers[BRIDGE_NAME].required, true);
  };
  await run({}, false, 1);
  await run(saved, true, 2);
  await run(saved, true, 2);
  await run({ ...saved, mcpPaused: "owner changed" }, false, 3);
  await run(saved, true, 4);
  await run(selected(), false, 5);
  const second = new CodexMcpRuntime(f.host, f.kit, f.storage);
  t.after(() => second.dispose());
  for (const [key, config, enabled] of [["agent", saved, true], ["second", {}, false]]) {
    const delivery = f.delivery({ config, agent: { ...f.delivery().agent, key, pubkey: key } });
    assert.deepEqual(await second.runOnce({ delivery, key, signal: delivery.signal, prompt: async () => "check" }), { ok: true });
    assert.equal(f.calls.filter(c => c.method === "thread/start").at(-1).params.config.mcp_servers.local.enabled, enabled);
  }
});

test("native MCP custom entries fail safely before starting Codex", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  for (const entry of [{ command: "private", env: ["private"] }, { url: "private", headers: ["private"] }]) {
    const delivery = f.delivery({ config: { mcpServers: { servers: [{ ...entry, enabled: true }], enabledInherited: [] } } });
    const result = await f.runtime.runOnce({ delivery, key: "test", signal: delivery.signal, prompt: async () => "check" });
    assert.match(result.error, /Codex config/);
    assert.doesNotMatch(result.error, /private/);
  }
  assert.equal(f.processes.length, 0);
});

test("thread configuration preserves transports, credentials, disabled servers and tool restrictions", () => {
  const servers = {
    local: { command: "node", args: ["server.mjs"], env: { TOKEN: "secret" }, enabled_tools: ["read"] },
    remote: { url: "https://example.org/mcp", bearer_token_env_var: "TOKEN", disabled_tools: ["delete"],
      default_tools_approval_mode: "prompt", tools: { update: { approval_mode: "prompt" } } },
    disabled: { command: "do-not-run", enabled: false },
  };
  const before = JSON.stringify(servers);
  const result = threadParams({ ...settings(), ...selected("local", "remote", "disabled") }, "/workspace", "instructions", { mcp_servers: servers }, {
    url: "http://127.0.0.1/mcp", headers: [{ name: "Authorization", value: "Bearer local" }],
  });
  for (const [name, server] of Object.entries(servers)) assert.deepEqual(result.config.mcp_servers[name], server);
  assert.equal(JSON.stringify(servers), before);
  assert.equal(result.config.mcp_servers[BRIDGE_NAME].required, true);
  assert.equal(result.config.mcp_servers[BRIDGE_NAME].default_tools_approval_mode, "approve");
  assert.equal(result.config.mcp_servers[BRIDGE_NAME].tools, undefined);
  assert.equal(result.sandbox, "workspace-write");
  assert.equal(result.approvalPolicy, "never");
  assert.equal(result.config["features.plugins"], undefined);
  assert.throws(() => threadParams(settings(), "/", "", { mcp_servers: { [BRIDGE_NAME]: {} } }, { headers: [] }), /reserved/);
});

test("normalized unset fields are omitted while false, zero and empty tool allow lists survive", () => {
  const result = threadParams(settings(), "/", "", { mcp_servers: { fixture: {
    command: "node", tool_timeout_sec: null, enabled: false, startup_timeout_sec: 0,
    enabled_tools: [], env: { UNUSED: null, EMPTY: "" },
  } } }, { url: "http://127.0.0.1/mcp", headers: [] });
  assert.deepEqual(result.config.mcp_servers.fixture, {
    command: "node", enabled: false, startup_timeout_sec: 0, enabled_tools: [], env: { EMPTY: "" },
  });
});

test("model discovery paginates, returns only picker metadata and closes Codex without starting a turn", async () => {
  const f = fixture({ normalized: { model: "sol", model_reasoning_effort: "high",
    mcp_servers: { private: { env: { TOKEN: "catalog-secret" } } } }, modelPages: [
    { data: [{ model: "sol", displayName: "Sol", defaultReasoningEffort: "medium", isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }], nextCursor: "next" },
    { data: [{ model: "hidden", hidden: true }, { model: "fast", displayName: "Fast",
      defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }], nextCursor: null },
  ] });
  const resolve = f.host.resolveDirectory;
  f.host.resolveDirectory = (path, options) => { assert.deepEqual(options, { create: false }); return resolve(path); };
  const catalog = await readModelCatalog(f.host, "~/.buzz");
  assert.deepEqual(f.processes[0].options.secrets, ["agent-env"]);
  assert.equal(f.processes[0].options.envAgent, undefined);
  assert.deepEqual(catalog.models.map((model) => model.value), ["sol", "fast"]);
  assert.equal(catalog.defaultModel, "sol");
  assert.equal(catalog.defaultEffort, "high");
  assert.equal(catalog.configuredEffort, "high");
  assert.deepEqual(catalog.models[0].efforts, ["low", "high"]);
  assert.equal(JSON.stringify(catalog).includes("catalog-secret"), false);
  assert.equal(f.calls.filter((call) => call.method === "model/list")[1].params.cursor, "next");
  assert.equal(f.calls.some((call) => call.method.startsWith("thread/") || call.method === "turn/start"), false);
  assert.equal(f.bridges.length, 0);
  assert.equal(f.processes[0].ended, true);
});

test("model discovery releases its process on failure and does not start after cancellation", async () => {
  const f = fixture({ fail: "model/list" });
  await assert.rejects(readModelCatalog(f.host, "~/.buzz"), /Fixture failure/);
  assert.equal(f.processes[0].ended, true);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(readModelCatalog(f.host, "~/.buzz", controller.signal), /abort/i);
  assert.equal(f.processes.length, 1);
});

test("the registered composer slider offers the current model's efforts and preserves implicit defaults", async (t) => {
  const f = fixture({ normalized: { model: "sol", model_reasoning_effort: "high" }, modelPages: [{ data: [
    { model: "sol", displayName: "Sol", isDefault: true, defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }] },
    { model: "fast", displayName: "Fast", defaultReasoningEffort: "low",
      supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }] },
  ], nextCursor: null }] });
  const view = settingsView(f);
  t.after(() => view.dispose());
  const [inherited, configured] = await Promise.all([
    view.models({ config: {} }),
    view.models({ config: { workspace: " ~/.buzz ", model: "fast", effort: "medium" } }),
  ]);
  assert.deepEqual(inherited, { current: "sol", models: [{
    id: "sol", label: "Sol", effort: "high", efforts: [
      { id: "low", label: "Low" }, { id: "high", label: "High" }, { id: "xhigh", label: "Extra high" },
    ],
  }] });
  assert.deepEqual(configured, { current: "fast", models: [{
    id: "fast", label: "Fast", effort: "medium", efforts: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }],
  }] });
  assert.equal((await view.models({ config: { model: "fast" } })).models[0].effort, undefined);
  assert.deepEqual(await view.models({ config: { model: "custom" } }), {
    current: "custom", models: [{ id: "custom", label: "custom", efforts: [] }],
  });
  assert.equal(f.processes.length, 1, "agents in the same workspace share discovery and immediate revalidation");
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.bridges.length, 0);
  assert.ok(!f.calls.some((call) => call.method.startsWith("thread/") || call.method.startsWith("turn/")));
});

test("composer discovery retries a failed catalog and skips unavailable agents", async (t) => {
  const f = fixture({ modelPages: [{ data: [{ model: "sol", isDefault: true, defaultReasoningEffort: "low",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }], nextCursor: null }] });
  const resolve = f.host.resolveDirectory;
  let attempts = 0;
  f.host.resolveDirectory = async (...args) => {
    if (++attempts === 1) throw new Error("Workspace missing");
    return resolve(...args);
  };
  const view = settingsView(f);
  t.after(() => view.dispose());
  assert.deepEqual(await view.models({ configProblem: "unavailable" }), { current: "", models: [] });
  assert.deepEqual(await view.models({ protection: {} }), { current: "", models: [] });
  assert.equal(attempts, 0);
  await assert.rejects(view.models({ config: {} }), /Workspace missing/);
  assert.equal((await view.models({ config: {} })).models[0].effort, "low");
  assert.equal(attempts, 2);
});

test("disabling the plugin drains a composer catalog that is still opening", async () => {
  const f = fixture();
  const spawn = f.host.spawn;
  const spawned = deferred(), continueOpening = deferred();
  f.host.spawn = async (...args) => {
    const process = await spawn(...args);
    spawned.resolve(process);
    await continueOpening.promise;
    return process;
  };
  const view = settingsView(f);
  const rejected = assert.rejects(view.models({ config: {} }), /connection closed|abort/i);
  const process = await spawned.promise;
  const disposed = view.dispose();
  continueOpening.resolve();
  await Promise.all([rejected, disposed]);
  assert.equal(process.ended, true);
});

test("model dropdown defaults and supported efforts follow the selected model", () => {
  const catalog = { defaultModel: "sol", defaultEffort: "high", configuredEffort: "high", models: [
    { value: "sol", label: "Sol", defaultEffort: "medium", efforts: ["low", "medium", "high", "xhigh"] },
    { value: "fast", label: "Fast", defaultEffort: "low", efforts: ["low", "medium"] },
  ] };
  const inherited = modelChoices(catalog, settings());
  assert.equal(inherited.models[0].value, "");
  assert.equal(inherited.models[0].label, "Sol · Default");
  assert.equal(inherited.efforts[0].label, "High · Default");
  assert.deepEqual(modelChoices(catalog, settings({ model: "fast" })).efforts.map((effort) => effort.value), ["", "low", "medium"]);
  assert.equal(changeModel(settings({ model: "sol", effort: "xhigh" }), catalog, "fast").effort, "low");
  assert.equal(changeModel(settings({ model: "sol", effort: "low" }), catalog, "fast").effort, "low");
  assert.equal(modelChoices(catalog, settings({ model: "fast" })).efforts[0].label, "High · Default (unsupported)");
  assert.equal(modelChoices(catalog, settings({ model: "fast" })).efforts[0].disabled, true);
  const modelDefaults = { ...catalog, configuredEffort: "" };
  assert.equal(modelChoices(modelDefaults, settings({ model: "fast" })).efforts[0].label, "Low · Default");
  assert.equal(changeModel(settings({ effort: "xhigh" }), modelDefaults, "fast").effort, "");
});

test("saved custom model and effort values stay visible until the owner changes them", () => {
  const config = settings({ model: "custom-model", effort: "future-effort" });
  const choices = modelChoices({ models: [], defaultModel: "", defaultEffort: "" }, config);
  assert.deepEqual(choices.models.at(-1), { value: "custom-model", label: "custom-model · Saved" });
  assert.deepEqual(choices.efforts.at(-1), { value: "future-effort", label: "future-effort · Saved" });
  assert.equal(config.model, "custom-model");
  assert.equal(config.effort, "future-effort");
});

function guardedDelivery(f, overrides) {
  const events = [];
  let current = true;
  const delivery = f.delivery({
    trigger: { type: "plugin" },
    current: () => current,
    ignored() { events.push("ignored"); },
    accepted() { events.push("accepted"); },
    acknowledged() { events.push("acknowledged"); },
    ...overrides,
  });
  return { delivery, events, invalidate() { current = false; } };
}

test("process limit on an older host preserves refusal and permits a later mention", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  const spawn = f.host.spawn;
  f.host.spawn = async () => { throw "Too many processes are running"; };
  await assert.rejects(f.run(f.delivery()), /Too many processes are running/);
  assert.match(f.replies[0].text, /Too many processes are running/);
  assert.equal(f.bridges[0].closeCount, 1);
  f.host.spawn = spawn;
  await f.run(f.delivery());
  assert.equal(f.acknowledged, 1);
});

test("process limit lets a mention request room and preserves the refusal when no slot opens", async (t) => {
  const f = roomFixture();
  t.after(() => f.runtime.dispose());
  const spawn = f.host.spawn;
  let spare = true, requests = 0;
  f.host.spawn = async (id, options) => {
    if (options.makeRoom) {
      options.makeRoom.signal.throwIfAborted();
      requests++;
      if (spare) {
        spare = false;
        return spawn(id, options);
      }
    }
    throw "Too many processes are running";
  };
  await f.run(f.delivery());
  await assert.rejects(f.run(f.delivery({ conversation: "other" })), /Too many processes are running/);
  assert.equal(requests, 2);
  assert.equal(f.bridges[1].closeCount, 1);
  assert.equal(f.processes[0].ended, false);
});

for (const action of ["Stop", "retire", "dispose", "bridge loss"]) {
  test(`process limit wait ends on ${action}, independently of the mention admission deadline`, async (t) => {
    const f = roomFixture(), entered = deferred(), deadline = new AbortController();
    t.after(() => f.runtime.dispose());
    f.host.spawn = async (_id, options) => {
      const signal = options.makeRoom?.signal;
      entered.resolve(signal);
      if (!signal) throw "Too many processes are running";
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    let stop;
    const running = f.run(f.delivery({ signal: deadline.signal, interruptible: (fn) => { stop = fn; } }));
    const signal = await entered.promise;
    if (!signal) await running; // Surface the host refusal before testing cancellation.
    const result = action === "bridge loss" ? assert.rejects(running, /Buzz tool bridge closed/) : running;
    deadline.abort();
    assert.equal(signal?.aborted, false);
    if (action === "Stop") await stop();
    if (action === "retire") await f.runtime.retire("agent");
    if (action === "dispose") await f.runtime.dispose();
    if (action === "bridge loss") await f.bridges[0].close();
    assert.equal(signal.aborted, true);
    await result;
    assert.equal(f.bridges[0].closeCount, 1);
    assert.equal(f.replies.length, action === "bridge loss" ? 1 : 0);
    assert.equal(f.acknowledged, 0);
  });
}

test("process limit excludes catalog, transcript, conversation wakes and standalone work", async (t) => {
  const f = roomFixture({ modelPages: [{ data: [{ model: "test" }] }] });
  t.after(() => f.runtime.dispose());
  await f.runtime.models({ config: {} });
  await readTranscript(f.host, { threadId: "saved", cwd: "/workspace" });
  await f.run(guardedDelivery(f).delivery);
  await f.run(f.delivery({ conversation: "anchored", trigger: { type: "attention" } }));
  for (const type of ["timer", "watch"]) {
    const result = await f.runtime.runOnce({ delivery: f.delivery({ trigger: { type } }),
      key: type, signal: new AbortController().signal, prompt: async () => "check" });
    assert.deepEqual(result, { ok: true });
  }
  assert.equal(f.processes.length, 6);
  for (const { options } of f.processes) assert.equal(options.makeRoom, undefined);
  for (const { options } of f.processes.slice(-2)) {
    assert.deepEqual(options.secrets, ["agent-env"]);
    assert.equal(options.envAgent, "agent");
  }
});

test("a wake invalidated during conversation lookup never joins the lane", async () => {
  const f = fixture(), wake = guardedDelivery(f), lookup = deferred();
  f.kit.conversation = () => lookup.promise;
  let held = false;
  const running = f.runtime.run({ ...wake.delivery, workingUntil() { held = true; } });
  wake.invalidate();
  lookup.resolve({ key: "channel" });
  await running;
  assert.deepEqual(wake.events, ["ignored"]);
  assert.equal(held, false);
  assert.equal(f.processes.length, 0);
  assert.equal(f.replies.length, 0);
});

for (const mode of ["run", "runOnce"]) {
  const execute = async (f, delivery, prompt = async () => "Standalone") => {
    if (mode === "run") return f.run(delivery);
    const result = await f.runtime.runOnce({ delivery, key: "timer", signal: new AbortController().signal, prompt });
    assert.deepEqual(result, { ok: true });
  };

  for (const stage of ["resolveDirectory", "initialize", "account/read", "thread/start"]) {
    test(`${mode} drops a wake invalidated during ${stage} before the next setup step`, async () => {
      const f = fixture({ fail(message) { if (message.method === stage) wake.invalidate(); } });
      const wake = guardedDelivery(f);
      if (stage === "resolveDirectory") f.host.resolveDirectory = async () => { wake.invalidate(); return "/workspace"; };
      await execute(f, wake.delivery);
      assert.deepEqual(wake.events, mode === "run" ? ["ignored"] : []);
      if (stage === "resolveDirectory") assert.equal(f.bridges.length, 0);
      if (stage === "initialize") assert.equal(f.calls.some(({ method }) => method === "account/read"), false);
      if (stage === "account/read") assert.equal(f.calls.some(({ method }) => method === "config/read"), false);
      assert.equal(f.prompts.length, 0);
      assert.equal(f.calls.some(({ method }) => method === "turn/start"), false);
      assert.equal(f.storage.values.size, 0);
      assert.equal(f.replies.length, 0);
      assert.ok(f.processes.every((process) => process.ended));
      assert.ok(f.bridges.every((bridge) => bridge.closeCount === 1));
    });
  }

  test(`${mode} rechecks after building turn/start parameters before writing state or accepting`, async (t) => {
    const f = fixture();
    t.after(() => f.runtime.dispose());
    if (mode === "run") await f.run(f.delivery());
    const saved = new Map(f.storage.values);
    const wake = guardedDelivery(f, { config: settings({ instructions: "Changed context" }) });
    // Invalidate while turnParams reads the prepared prompt, after all awaits.
    const text = { toString() { wake.invalidate(); return "Late prompt"; } };
    const prepare = f.kit.turnPrompt;
    f.kit.turnPrompt = async (...args) => ({ ...await prepare(...args), text });
    f.kit.standalonePrompt = () => text;
    const before = f.calls.length;
    await execute(f, wake.delivery);
    assert.deepEqual(wake.events, mode === "run" ? ["ignored"] : []);
    assert.equal(f.calls.slice(before).some(({ method }) => method === "turn/start"), false);
    assert.equal(f.restores, mode === "run" ? 1 : 0);
    assert.deepEqual(f.storage.values, saved);
    assert.equal(f.replies.length, mode === "run" ? 1 : 0);
  });

  test(`${mode} drops a wake queued behind a native write after the thread response`, { timeout: 2000 }, async (t) => {
    const queued = deferred(), release = deferred();
    const f = fixture({ holdThreadWrite: release.promise });
    t.after(() => f.runtime.dispose());
    const wake = guardedDelivery(f);
    if (mode === "run") f.runtime.store.write(f.runtime.store.key("agent", "channel"),
      { threadId: "saved", cwd: "/home/test/.buzz", systemDigest: "previous" });
    const saved = new Map(f.storage.values);
    const send = CodexRpc.prototype.send;
    t.mock.method(CodexRpc.prototype, "send", function (message, ...args) {
      const written = send.call(this, message, ...args);
      if (message.method === "turn/start") queued.resolve();
      return written;
    });
    const running = execute(f, wake.delivery);
    await queued.promise;
    wake.invalidate();
    release.resolve();
    await running;
    assert.deepEqual(wake.events, mode === "run" ? ["ignored"] : []);
    assert.equal(f.calls.some(({ method }) => method === "turn/start"), false);
    assert.deepEqual(f.storage.values, saved);
    assert.equal(f.replies.length, 0);
    assert.equal(f.restores, mode === "run" ? 1 : 0);
  });

  test(`${mode} accepts at dispatch, acknowledges the response and keeps tools live after invalidation`, async (t) => {
    const f = fixture({ finalSend: true, interceptTurnStart() {
      wake.events.push("turn/start");
      wake.invalidate();
    } });
    t.after(() => f.runtime.dispose());
    const wake = guardedDelivery(f);
    let sent = 0;
    f.kit.tools = () => withToolCatalog(async () => { sent++; return { result: {} }; });
    await execute(f, wake.delivery);
    assert.deepEqual(wake.events, ["accepted", "turn/start", "acknowledged"]);
    assert.equal(sent, 1);
    assert.equal(f.restores, 0);
    assert.equal(f.replies.length, 0);
  });
}

test("a fresh process lost during prompt preparation cannot accept a wake", async () => {
  const f = fixture(), wake = guardedDelivery(f);
  const prepare = f.kit.turnPrompt;
  f.kit.turnPrompt = async (...args) => {
    const prompt = await prepare(...args);
    await f.processes[0].kill();
    return prompt;
  };
  await assert.rejects(f.run(wake.delivery), /Codex exited/);
  assert.deepEqual(wake.events, []);
  assert.equal(f.restores, 1);
  assert.equal(f.turns.length, 0);
  assert.equal(f.storage.values.size, 0);
});

test("a stale wake stays silent when terminal cleanup fails", async () => {
  const f = fixture({ fail: "thread/backgroundTerminals/clean" }), wake = guardedDelivery(f);
  const prepare = f.kit.turnPrompt;
  f.kit.turnPrompt = async (...args) => {
    const prompt = await prepare(...args);
    wake.invalidate();
    return prompt;
  };
  await f.run(wake.delivery);
  assert.deepEqual(wake.events, ["ignored"]);
  assert.equal(f.restores, 1);
  assert.equal(f.turns.length, 0);
  assert.equal(f.replies.length, 0);
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.bridges[0].closeCount, 1);
});

test("a guarded delivery deadline reached during prompt preparation prevents dispatch", async () => {
  const f = fixture(), deadline = new AbortController();
  const wake = guardedDelivery(f, { signal: deadline.signal });
  const prepare = f.kit.turnPrompt;
  f.kit.turnPrompt = async (...args) => {
    const prompt = await prepare(...args);
    deadline.abort(new DOMException("Delivery expired", "TimeoutError"));
    return prompt;
  };
  await f.run(wake.delivery);
  assert.deepEqual(wake.events, ["ignored"]);
  assert.equal(f.restores, 1);
  assert.equal(f.turns.length, 0);
  assert.equal(f.replies.length, 0);
});

test("a setup rejection after invalidation drops the wake without an error reply", async () => {
  const f = fixture(), wake = guardedDelivery(f);
  f.kit.systemPrompt = async () => { wake.invalidate(); throw new Error("Preparation failed"); };
  await f.run(wake.delivery);
  assert.deepEqual(wake.events, ["ignored"]);
  assert.equal(f.replies.length, 0);
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.bridges[0].closeCount, 1);
});

test("expiry before admission does not launch or track work", async () => {
  const f = fixture(), gate = deferred(), entered = deferred(), deadline = new AbortController();
  const conversation = f.kit.conversation;
  f.kit.conversation = async (...args) => { entered.resolve(); await gate.promise; return conversation(...args); };
  const handed = f.runtime.run(f.delivery({ signal: deadline.signal }));
  const rejected = assert.rejects(handed, { name: "TimeoutError" });
  await entered.promise;
  deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
  gate.resolve();
  await rejected;
  assert.equal(f.runtime.jobs.size, 0);
  assert.equal(f.processes.length, 0);
  assert.equal(f.bridges.length, 0);
});

test("accepted work and its working hold outlive the delivery deadline", async (t) => {
  const f = fixture({ complete: false }), deadline = new AbortController();
  t.after(() => f.runtime.dispose());
  let activity, finished = false;
  const handed = f.runtime.run(f.delivery({ signal: deadline.signal,
    workingUntil(pending) { activity = pending; void pending.then(() => { finished = true; }, () => {}); } }));
  const accepted = assert.doesNotReject(handed);
  await f.started(1);
  deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
  await accepted;
  assert.equal(finished, false);
  assert.equal(f.runtime.jobs.size, 1);
  assert.equal(f.processes[0].ended, false);
  assert.equal(f.bridges[0].closeCount, 0);
  await f.bridges[0].handler({ method: "tools/list" });
  await f.turns[0].finish();
  await activity;
  assert.equal(finished, true);
  assert.equal(f.replies[0].text, "Result from Codex");
  assert.equal(f.runtime.jobs.size, 0);
  assert.equal(f.bridges[0].closeCount, 0);
});

test("accepted queued deliveries return promptly and survive expiry without overlapping turns", { timeout: 2000 }, async (t) => {
  const f = fixture({ complete: false }), deadline = new AbortController(), activity = [];
  t.after(() => f.runtime.dispose());
  const delivery = (overrides) => f.delivery({ signal: deadline.signal,
    workingUntil: (pending) => { activity.push(pending); }, ...overrides });
  await f.runtime.run(delivery());
  await f.started(1);
  await f.runtime.run(delivery());
  assert.equal(f.runtime.jobs.size, 2);
  assert.equal(f.turns.length, 1);
  deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
  await f.runtime.run(delivery({ signal: new AbortController().signal, conversation: "other" }));
  await f.started(2);
  assert.equal(f.turns.length, 2, "a separate conversation can proceed while this queue waits");
  await f.turns[0].finish();
  await f.started(3);
  assert.equal(f.calls.filter((call) => call.method === "thread/resume").length, 0);
  await f.turns[1].finish();
  await f.turns[2].finish();
  await Promise.all(activity);
  assert.equal(f.runtime.jobs.size, 0);
  assert.equal(f.replies.length, 3);
});

for (const action of ["Stop", "retire", "dispose"]) {
  test(`${action} still stops accepted work after its delivery expires`, async () => {
    const f = fixture({ complete: false }), deadline = new AbortController();
    let stop, activity;
    await f.runtime.run(f.delivery({ signal: deadline.signal,
      interruptible: (callback) => { stop = callback; }, workingUntil: (pending) => { activity = pending; } }));
    await f.started(1);
    deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
    if (action === "Stop") await stop();
    else if (action === "retire") await f.runtime.retire("agent");
    else await f.runtime.dispose();
    await activity;
    assert.equal(f.calls.filter((call) => call.method === "turn/interrupt").length, 1);
    assert.equal(f.calls.filter((call) => call.method === "thread/backgroundTerminals/clean").length, 1);
    assert.equal(f.processes[0].ended, true);
    assert.equal(f.bridges[0].closeCount, 1);
    assert.equal(f.runtime.jobs.size, 0);
    assert.equal(f.replies.length, 0);
  });
}

test("agent lifecycle subscription cancels handed-off work after expiry and unsubscribes on disposal", async () => {
  const f = fixture({ complete: false }), deadline = new AbortController(), view = settingsView(f);
  let activity;
  try {
    await view.run(f.delivery({ signal: deadline.signal, workingUntil: (pending) => { activity = pending; } }));
    await f.started(1);
    deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
    f.updateAgents([], "loading");
    await f.bridges[0].handler({ method: "tools/list" });
    assert.equal(f.processes[0].ended, false, "a loading snapshot cannot retire an agent");
    f.updateAgents([{ key: "agent" }]);
    await f.bridges[0].handler({ method: "tools/list" });
    f.updateAgents([]);
    await activity;
    assert.equal(f.processes[0].ended, true);
    assert.equal(f.bridges[0].closeCount, 1);
    assert.equal(f.replies.length, 0);
  } finally { await view.dispose(); }
  assert.equal(f.agentListeners.size, 0);
});

test("a failure after handover fails the working hold and reports the error", async () => {
  const f = fixture({ complete: false });
  let activity;
  await f.runtime.run(f.delivery({ workingUntil: (pending) => { activity = pending; } }));
  const failed = assert.rejects(activity, /Provider failed/);
  await f.started(1);
  f.turns[0].process.send({ method: "turn/completed", params: { threadId: "thread-1",
    turn: { id: "turn-1", status: "failed", error: { message: "Provider failed" } } } });
  await failed;
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0].options.notifyOwner, true);
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.bridges[0].closeCount, 1);
});

test("a completed turn reuses the loaded Codex thread and Buzz bridge", async (t) => {
  const normalized = { mcp_servers: { local: { command: "fixture", enabled: true } } };
  const f = fixture({ normalized });
  t.after(() => f.runtime.dispose());
  await f.run(f.delivery());
  assert.equal(f.replies[0].text, "Result from Codex");
  assert.equal(f.acknowledged, 1);
  assert.equal(f.processes[0].ended, false);
  assert.equal(f.bridges[0].closeCount, 0);
  const saved = [...f.storage.values.values()][0];
  assert.equal(saved.includes("bridge-secret"), false);
  const { at, systemDigest, ...binding } = JSON.parse(saved);
  assert.ok(Number.isFinite(at));
  assert.match(systemDigest, /^[0-9a-f]{64}$/);
  assert.equal(saved.includes("Buzz prompt:"), false);
  assert.deepEqual(binding, { version: 1, threadId: "thread-1", cwd: "/home/test/.buzz", cursor: "cursor-1" });
  await f.run(f.delivery());
  assert.equal(f.processes.length, 1);
  assert.equal(f.bridges.length, 1);
  assert.equal(f.calls.filter((x) => x.method === "thread/resume").length, 0);
  assert.equal(f.calls.filter((x) => x.method === "thread/unsubscribe").length, 0);
  assert.equal(f.calls.filter((x) => x.method === "config/read").length, 2);
  assert.equal(f.prompts[1].cursor, "cursor-1");
  await assert.rejects(f.bridges[0].handler({ method: "tools/list" }), /no active Codex turn/);
  await f.runtime.dispose();
  assert.equal(f.bridges[0].closeCount, 1);
  assert.equal(f.calls.filter((x) => x.method === "thread/unsubscribe").length, 1);
});

test("run builds the system prompt with the admitted conversation and agent settings", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  const conversation = { key: "channel/root", channel: "channel", root: "root", scope: "thread" };
  f.kit.conversation = async () => conversation;
  let received;
  f.kit.systemPrompt = async (_delivery, options) => {
    received = options;
    return "Buzz prompt";
  };
  const config = settings({ scope: "thread", workspace: "~/project", instructions: "Review changes." });
  await f.run(f.delivery({ config }));
  assert.equal(received.conversation, conversation);
  assert.equal(received.scope, config.scope);
  assert.equal(received.cwd, "/home/test/project");
  assert.equal(received.instructions, config.instructions);
});

test("workspace tools use the current conversation across threads, channels and warm turns", async (t) => {
  const f = fixture({ complete: false });
  t.after(() => f.runtime.dispose());
  f.kit.conversation = async (delivery) => delivery.conversation;
  let toolContext;
  f.kit.tools = (_agent, conversation, options) => withToolCatalog(async () => {
    toolContext = { conversation, workspaceAccess: options.workspaceAccess };
    return { result: { content: [] } };
  }, [{ name: "workspace_list", inputSchema: { type: "object" } }]);

  for (const [channel, root] of [["a", "one"], ["a", "two"], ["a", "one"], ["b", "one"]]) {
    const conversation = { key: `${channel}/${root}`, channel, root, scope: "thread" };
    const running = f.run(f.delivery({ conversation }));
    await f.started(f.turns.length + 1);
    const turn = f.turns.at(-1);
    await turn.callTool({ id: 1, method: "tools/call", params: { name: "workspace_list", arguments: {} } });
    await turn.finish();
    await running;
    assert.equal(toolContext.conversation, conversation);
    assert.equal(toolContext.workspaceAccess, true);
  }
  assert.equal(f.bridges.length, 3);
});

test("warm Buzz calls require a matching current-turn Codex item and execute at most once", async (t) => {
  const f = fixture({ complete: false });
  t.after(() => f.runtime.dispose());
  const received = [];
  f.kit.tools = (agent) => withToolCatalog(async (message) => {
    received.push([agent.name, message.params.arguments]);
    return { result: { content: [] } };
  });
  const first = f.run(f.delivery());
  await f.started(1);
  const bridge = f.bridges[0];
  const request = { id: 90, method: "tools/call", params: { name: "send", arguments: { final: true, text: "first" } } };
  await assert.rejects(bridge.rawHandler(request), /does not match/);
  const firstTool = f.turns[0].prepareTool(request);
  const early = bridge.rawHandler(firstTool.wire);
  assert.deepEqual(received, []);
  firstTool.announce();
  await early;
  await first;
  await assert.rejects(bridge.rawHandler(firstTool.wire), /does not match/);
  await f.turns[0].finish();
  await assert.rejects(bridge.rawHandler(firstTool.wire), /no active Codex turn/);

  const second = f.run(f.delivery({ agent: { key: "agent", name: "Second delivery" } }));
  await f.started(2);
  await assert.rejects(bridge.rawHandler(firstTool.wire), /does not match/);
  const secondTool = f.turns[1].prepareTool({ ...request,
    params: { name: "send", arguments: { text: "second", final: false } } });
  secondTool.announce();
  const edited = { ...secondTool.wire, params: { ...secondTool.wire.params, arguments: { text: "edited" } } };
  await assert.rejects(bridge.rawHandler(edited), /does not match/);
  await bridge.rawHandler(secondTool.wire);
  const late = f.turns[1].prepareTool(request);
  const unmatched = assert.rejects(bridge.rawHandler(late.wire), /turn ended/);
  await f.turns[1].finish();
  await unmatched;
  await second;
  assert.deepEqual(received, [["Tester", { final: true, text: "first" }],
    ["Second delivery", { text: "second", final: false }]]);
  assert.deepEqual(f.replies.map(({ text }) => text), ["Result from Codex"]);
});

test("Stop revokes a warm bridge while an admitted tool settles", async (t) => {
  const f = fixture({ complete: false });
  t.after(() => f.runtime.dispose());
  const first = f.run(f.delivery());
  await f.started(1);
  await f.turns[0].finish();
  await first;
  const inFlight = deferred(), entered = deferred();
  f.kit.tools = () => withToolCatalog(async () => { entered.resolve(); return inFlight.promise; });
  const second = f.run(f.delivery());
  await f.started(2);
  const bridge = f.bridges[0];
  const { wire, announce } = f.turns[1].prepareTool({ id: 90, method: "tools/call",
    params: { name: "send", arguments: { final: true } } });
  announce();
  const calling = bridge.rawHandler(wire);
  await entered.promise;
  const stop = f.runtime.control({ key: "agent" }, { channelId: "channel" }, "interrupt");
  await assert.rejects(bridge.rawHandler(wire), /no active Codex turn/);
  await Promise.all([stop, second]);
  assert.equal(f.processes[0].ended, true);
  assert.equal(bridge.closeCount, 1);
  assert.equal(f.runtime.idle.size, 0);
  inFlight.resolve({ result: { content: [] } });
  await calling;
  assert.equal(f.replies.length, 1);
});

test("MCP edits invalidate the loaded thread, while a reorder preserves it", async (t) => {
  const normalized = { mcp_servers: { local: { command: "fixture", enabled: true } } };
  const f = fixture({ normalized });
  t.after(() => f.runtime.dispose());
  await f.run(f.delivery());
  normalized.mcp_servers.local = { enabled: true, command: "fixture" };
  await f.run(f.delivery());
  assert.equal(f.processes.length, 1);
  for (const servers of [
    { local: { command: "fixture", enabled: false } },
    { local: { command: "replacement", enabled: true, enabled_tools: ["echo"] } },
    { remote: { url: "http://127.0.0.1/mcp", required: true } },
    {},
  ]) {
    const old = f.processes.at(-1), bridge = f.bridges.at(-1);
    normalized.mcp_servers = servers;
    await f.run(f.delivery());
    assert.equal(old.ended, true);
    assert.equal(bridge.closeCount, 1);
    const resume = f.calls.filter(({ method }) => method === "thread/resume").at(-1);
    const { [BRIDGE_NAME]: buzz, ...external } = resume.params.config.mcp_servers;
    assert.deepEqual(external, Object.fromEntries(Object.entries(servers).map(([name, server]) =>
      [name, { ...server, enabled: false }])));
    assert.equal(buzz.url, f.bridges.at(-1).url);
  }
  assert.equal(f.processes.length, 5);
});

test("a changed account or failed warm config read reopens the saved thread", async (t) => {
  const account = { account: { type: "chatgpt", email: "first@example.test" } };
  let failRead = false;
  const f = fixture({ account, fail: ({ method }) => {
    if (!failRead || method !== "config/read") return false;
    failRead = false;
    return true;
  } });
  t.after(() => f.runtime.dispose());
  await f.run(f.delivery());
  account.account.email = "second@example.test";
  await f.run(f.delivery());
  failRead = true;
  await f.run(f.delivery());
  assert.equal(f.processes.length, 3);
  assert.equal(f.calls.filter(({ method }) => method === "thread/resume").length, 2);
  assert.ok(f.processes.slice(0, 2).every(({ ended }) => ended));
  assert.deepEqual(f.bridges.map(({ closeCount }) => closeCount), [1, 1, 0]);
  assert.equal(f.restores, 0);
  assert.equal(f.prompts.length, 3);
});

test("an idle bridge closure or changed saved binding drops the warm thread", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  await f.run(f.delivery());
  await f.bridges[0].close();
  await f.run(f.delivery());
  const key = f.runtime.store.key("agent", "channel");
  f.runtime.store.write(key, { ...f.runtime.store.read(key), threadId: "changed-thread-id" });
  await f.run(f.delivery());
  assert.deepEqual(f.calls.filter(({ method }) => method === "thread/resume").map(({ params }) => params.threadId),
    ["thread-1", "changed-thread-id"]);
  assert.ok(f.processes.slice(0, 2).every(({ ended }) => ended));
  assert.deepEqual(f.bridges.map(({ closeCount }) => closeCount), [1, 1, 0]);
});

test("a warm bridge lost during prompt preparation resumes fresh with the same prompt", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  await f.run(f.delivery());
  const entered = deferred(), release = deferred();
  const prepare = f.kit.turnPrompt;
  f.kit.turnPrompt = async (...args) => {
    const prompt = await prepare(...args);
    entered.resolve();
    await release.promise;
    return prompt;
  };
  const followUp = f.run(f.delivery());
  await entered.promise;
  await f.bridges[0].close();
  release.resolve();
  await followUp;
  assert.equal(f.processes.length, 2);
  assert.equal(f.prompts.length, 2);
  assert.equal(f.restores, 0);
  assert.equal(f.turns.length, 2);
  assert.equal(f.calls.filter(({ method }) => method === "thread/resume").length, 1);
  const [first, replacement] = f.processes.map((p) => p.options.makeRoom.signal);
  assert.notEqual(replacement, first);
  assert.equal(replacement.aborted, false);
  assert.equal(f.bridges[1].closeCount, 0);
});

test("a wake invalidated while replacing a lost warm bridge restores notes and skips resume", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  await f.run(f.delivery());
  const saved = new Map(f.storage.values);
  const wake = guardedDelivery(f);
  const prepare = f.kit.turnPrompt, serve = f.host.serveMcp;
  f.kit.turnPrompt = async (...args) => {
    const prompt = await prepare(...args);
    await f.bridges[0].close();
    return prompt;
  };
  f.host.serveMcp = async (...args) => {
    const bridge = await serve(...args);
    wake.invalidate();
    return bridge;
  };
  await f.run(wake.delivery);
  assert.deepEqual(wake.events, ["ignored"]);
  assert.equal(f.restores, 1);
  assert.equal(f.processes.length, 1);
  assert.equal(f.bridges[1].closeCount, 1);
  assert.equal(f.turns.length, 1);
  assert.equal(f.replies.length, 1);
  assert.deepEqual(f.storage.values, saved);
});

test("sync closes an idle bridge and process for a removed agent", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  await f.run(f.delivery());
  f.runtime.sync([]);
  await f.processes[0].exited;
  assert.equal(f.bridges[0].closeCount, 1);
});

test("older Codex keeps a fresh bridge per turn", async (t) => {
  const f = fixture({ version: "0.171.0", finalSend: true });
  t.after(() => f.runtime.dispose());
  await f.run(f.delivery());
  await f.run(f.delivery());
  await Promise.all([...f.runtime.jobs].map(({ done }) => done));
  assert.equal(f.processes.length, 1);
  assert.equal(f.bridges.length, 2);
  assert.ok(f.bridges.every((bridge) => bridge.closeCount === 1));
  assert.equal(f.calls.filter((call) => call.method === "thread/resume").length, 1);
  assert.deepEqual(f.replies, []);
});

test("a retired bridge stays revoked when older Codex reuses its process", async (t) => {
  const f = fixture({ complete: false, version: "0.171.0" });
  t.after(() => f.runtime.dispose());
  const handled = [];
  f.kit.tools = (agent) => withToolCatalog(async (message) => { handled.push([agent.name, message.method]); });
  const first = f.run(f.delivery());
  await f.started(1);
  await f.turns[0].finish();
  await first;
  const second = f.run(f.delivery({ agent: { key: "agent", name: "Second delivery" } }));
  await f.started(2);
  assert.equal(f.processes.length, 1);
  await assert.rejects(f.bridges[0].rawHandler({ method: "ping", id: 1 }), /no active Codex turn/);
  await f.bridges[1].rawHandler({ method: "ping", id: 2 });
  assert.deepEqual(handled, [["Second delivery", "ping"]]);
  await f.turns[1].finish();
  await second;
});

test("Buzz tool additions, schema changes and removals invalidate the loaded thread", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  const existing = { name: "read", inputSchema: { type: "object" } };
  const added = { name: "read_fixture", inputSchema: { type: "object" } };
  let catalog = [existing];
  f.kit.tools = () => withToolCatalog(async () => {}, catalog);
  await f.run(f.delivery());
  for (const next of [[existing, added], [existing, { ...added, inputSchema: { type: "object", required: ["path"] } }], [existing]]) {
    catalog = next;
    await f.run(f.delivery());
    assert.equal(f.processes.at(-2).ended, true);
    assert.equal(f.bridges.at(-2).closeCount, 1);
    const before = f.processes.length;
    catalog = [...next].reverse();
    await f.run(f.delivery());
    assert.equal(f.processes.length, before);
  }
  assert.equal(f.processes.length, 4);
  assert.equal(f.calls.filter(({ method }) => method === "thread/resume").length, 3);
});

test("an older Codex without thread release falls back to a fresh process", async () => {
  const f = fixture({ version: "0.171.0", fail: "thread/unsubscribe" });
  await f.run(f.delivery());
  await f.run(f.delivery());
  assert.equal(f.processes.length, 2);
  assert.ok(f.processes.every((process) => process.ended));
  assert.ok(f.bridges.every((bridge) => bridge.closeCount === 1));
  assert.equal(f.replies.length, 2);
  assert.equal(f.calls.find((call) => call.method === "thread/resume").params.threadId, "thread-1");
});

test("a full idle pool retains the two most recently used conversations", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  for (const conversation of ["first", "second", "first", "third"])
    await f.run(f.delivery({ conversation }));

  assert.deepEqual(f.processes.map((process) => process.ended), [false, true, false]);
  assert.deepEqual(f.bridges.map((bridge) => bridge.closeCount), [0, 1, 0]);
  assert.equal(f.runtime.idle.size, 2);
  assert.equal(f.storage.values.size, 3);
  await f.run(f.delivery({ conversation: "second" }));
  assert.equal(f.processes.length, 4);
  assert.equal(f.calls.find((call) => call.method === "thread/resume").params.threadId, "thread-1");
});

test("an idle process stays warm for five minutes and expiry preserves its saved thread", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const f = fixture();
  t.after(() => f.runtime.dispose());
  await f.run(f.delivery());
  t.mock.timers.tick(5 * 60_000 - 1);
  await f.run(f.delivery());
  assert.equal(f.processes.length, 1);
  t.mock.timers.tick(5 * 60_000 - 1);
  assert.equal(f.processes[0].ended, false);
  t.mock.timers.tick(1);
  await f.processes[0].exited;
  assert.equal(f.bridges[0].closeCount, 1);
  assert.equal(f.storage.values.size, 1);
  await f.run(f.delivery());
  assert.equal(f.processes.length, 2);
  assert.equal(f.calls.find((call) => call.method === "thread/resume").params.threadId, "thread-1");
});

test("frequent turns still rotate a process after ten minutes", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const f = fixture();
  t.after(() => f.runtime.dispose());
  for (let minute = 0; minute < 10; minute++) {
    await f.run(f.delivery());
    assert.equal(f.processes.length, 1);
    t.mock.timers.tick(60_000);
  }
  await f.run(f.delivery());
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.bridges[0].closeCount, 1);
  assert.equal(f.processes.length, 2);
});

function delayIdleClose(f, index = 0) {
  const process = f.processes[index], bridge = f.bridges[index];
  const processClosing = deferred(), bridgeClosing = deferred(), exited = deferred(), closed = deferred();
  const end = process.end, close = bridge.close;
  process.end = async () => { processClosing.resolve(); await exited.promise; await end(); };
  bridge.close = async () => {
    bridgeClosing.resolve();
    void closed.promise.then(() => close());
  };
  return {
    processClosing: processClosing.promise,
    bridgeClosing: bridgeClosing.promise,
    releaseProcess: exited.resolve,
    releaseBridge: closed.resolve,
    release() { exited.resolve(); closed.resolve(); },
  };
}

test("agent environment grant applies only to codex", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.host.processes, [{ id: "codex", program: "codex", args: ["app-server"], agentEnv: true }]);
});

test("agent environments isolate warm turns and catalogs until an individual restart", async (t) => {
  const f = fixture({ modelPages: [{ data: [{ model: "test" }] }] });
  t.after(() => f.runtime.dispose());
  const a = { key: "a@home", pubkey: "a", place: "here", type: "digital.panos.buzz-plugin-codex-with-mcp/codex-mcp" };
  const b = { ...a, key: "b@home", pubkey: "b" };
  const run = (agent) => f.run(f.delivery({ agent }));
  for (const agent of [a, b, a, b]) await run(agent);
  await Promise.all([a, b, a].map((agent) => f.runtime.models(agent)));
  assert.deepEqual(f.processes.map((p) => p.options.envAgent), ["a", "b", "a", "b"]);
  await f.runtime.retire(a.key);
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.processes[1].ended, false);
  for (const agent of [b, a]) {
    await f.runtime.models(agent);
    await run(agent);
  }
  assert.deepEqual(f.processes.map((p) => p.options.envAgent), ["a", "b", "a", "b", "a", "a"]);
  for (const { options } of f.processes) assert.deepEqual(options.secrets, ["agent-env"]);
});

test("older Buzz refuses agent-env before launch and retries preserve mention admission", async (t) => {
  const f = roomFixture({ modelPages: [{ data: [{ model: "test" }] }] });
  t.after(() => f.runtime.dispose());
  const spawn = f.host.spawn, attempts = [];
  f.host.spawn = async (id, options) => {
    attempts.push(options);
    if (options.secrets) throw "That secret is not available to this process";
    return spawn(id, options);
  };
  await f.run(f.delivery());
  await f.runtime.models(f.delivery().agent);
  await readModelCatalog(f.host, "~/.buzz");
  const off = f.runtime.credentialsRenewed(() => {});
  await new Promise(setImmediate);
  off();
  assert.equal(attempts.length, 8);
  assert.ok(attempts[0].makeRoom.signal);
  for (let i = 0; i < attempts.length; i += 2) {
    const { secrets, envAgent, ...rest } = attempts[i];
    assert.deepEqual(secrets, ["agent-env"]);
    assert.equal(envAgent, i >= 4 ? undefined : "agent");
    assert.deepEqual(attempts[i + 1], rest);
  }
});

test("agent environment fallback stops on cancellation and surfaces ownership refusals", async () => {
  const f = fixture(), controller = new AbortController();
  let calls = 0;
  f.host.spawn = async () => {
    calls++;
    controller.abort();
    throw "That secret is not available to this process";
  };
  await assert.rejects(readModelCatalog(f.host, "~/.buzz", controller.signal));
  assert.equal(calls, 1);
  const refusal = "That agent can't have environment variables of its own";
  f.host.spawn = async () => { calls++; throw refusal; };
  await assert.rejects(f.runtime.models(f.delivery().agent), (error) => error === refusal);
  assert.equal(calls, 2);
  await f.runtime.dispose();
});

function roomFixture(options) {
  const callbacks = [];
  let removed = 0;
  const f = fixture({ ...options, onProcessLimit(callback) {
    callbacks.push(callback);
    return () => { removed++; };
  } });
  return Object.assign(f, { callbacks, removed: () => removed, requestRoom: () => callbacks[0]() });
}

test("process limit skips active turns and follows the idle pool's return order", async (t) => {
  const f = roomFixture({ complete: false });
  t.after(() => f.runtime.dispose());
  assert.equal(f.callbacks.length, 1);
  assert.equal(await f.requestRoom(), false);
  for (const [i, conversation] of ["first", "second", "first", "active"].entries()) {
    const running = f.run(f.delivery({ conversation }));
    await f.started(i + 1);
    if (conversation === "active") {
      assert.equal(await f.requestRoom(), true);
      assert.deepEqual(f.processes.map((p) => p.ended), [false, true, false]);
      assert.equal(await f.requestRoom(), true);
      assert.equal(await f.requestRoom(), false);
      assert.deepEqual(f.processes.map((p) => p.ended), [true, true, false]);
    }
    await f.turns[i].finish();
    await running;
  }
  assert.equal(f.callbacks.length, 1);
});

test("process limit skips a follow-up admitted before it takes its warm process", async (t) => {
  const f = roomFixture(), entered = deferred(), release = deferred();
  t.after(async () => { release.resolve(); await f.runtime.dispose(); });
  await f.run(f.delivery());
  const resolve = f.host.resolveDirectory;
  f.host.resolveDirectory = async (path) => { entered.resolve(); await release.promise; return resolve(path); };
  const followUp = f.run(f.delivery());
  await entered.promise;
  assert.equal(await f.requestRoom(), false);
  release.resolve();
  await followUp;
  assert.equal(f.processes.length, 1);
  assert.equal(f.turns.length, 2);
});

test("process limit reserves the conversation through bridge closure then resumes with a new signal", async (t) => {
  const f = roomFixture();
  await f.run(f.delivery());
  const gate = delayIdleClose(f);
  t.after(async () => { gate.release(); await f.runtime.dispose(); });
  let released = false;
  const yielding = f.requestRoom().then((result) => { released = true; return result; });
  await Promise.all([gate.processClosing, gate.bridgeClosing]);
  assert.equal(await f.requestRoom(), false);
  const followUp = f.run(f.delivery({ trigger: { type: "mention", resumed: true } }));
  gate.releaseProcess();
  await f.processes[0].exited;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(released, false);
  assert.equal(f.processes.length, 1);
  gate.releaseBridge();
  assert.equal(await yielding, true);
  await followUp;
  assert.equal(f.calls.find((call) => call.method === "thread/resume").params.threadId, "thread-1");
  assert.equal(f.processes.length, 2);
  const [first, next] = f.processes.map((p) => p.options.makeRoom.signal);
  assert.notEqual(first, next);
  assert.equal(next.aborted, false);
});

test("simultaneous process limit requests reserve distinct slots and wake a pending admission on exit", async (t) => {
  const f = roomFixture();
  for (const conversation of ["first", "second"]) await f.run(f.delivery({ conversation }));
  const first = delayIdleClose(f), second = delayIdleClose(f, 1);
  t.after(async () => { first.release(); second.release(); await f.runtime.dispose(); });
  const one = f.requestRoom(), two = f.requestRoom();
  assert.equal(await f.requestRoom(), false);
  await Promise.all([first.processClosing, second.processClosing]);
  const third = f.run(f.delivery({ conversation: "third" }));
  await f.started(3);
  second.releaseBridge();
  await f.bridges[1].closed;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.runtime.idleWaiters.size, 1);
  assert.equal(f.runtime.idle.size, 2);
  second.releaseProcess();
  assert.equal(await two, true);
  await third;
  assert.equal(f.runtime.idleWaiters.size, 0);
  assert.equal(f.runtime.idle.size, 2);
  first.release();
  assert.equal(await one, true);
  assert.deepEqual(f.bridges.map((b) => b.closeCount), [1, 1, 0]);
});

test("a failed process limit eviction rejects without taking another idle process", async (t) => {
  const f = roomFixture();
  t.after(() => f.runtime.dispose());
  for (const conversation of ["first", "second"]) await f.run(f.delivery({ conversation }));
  const close = f.bridges[0].close;
  f.bridges[0].close = async () => { await close(); throw new Error("Bridge failed"); };
  await assert.rejects(f.requestRoom(), /Bridge failed/);
  assert.deepEqual(f.processes.map((p) => p.ended), [true, false]);
  assert.equal(f.runtime.idle.size, 1);
});

test("retire and dispose join process limit eviction and unregister once", async (t) => {
  const f = roomFixture();
  await f.run(f.delivery());
  const gate = delayIdleClose(f);
  t.after(async () => { gate.release(); await f.runtime.dispose(); });
  const yielding = f.requestRoom();
  await gate.bridgeClosing;
  const retired = f.runtime.retire("agent"), disposed = f.runtime.dispose();
  assert.equal(f.removed(), 1);
  assert.equal(await f.requestRoom(), false);
  gate.release();
  assert.equal(await yielding, true);
  await Promise.all([retired, disposed, f.runtime.dispose()]);
  assert.equal(f.removed(), 1);
  assert.equal(f.bridges[0].closeCount, 1);
});

test("concurrent completions wait for both eviction handles and recheck capacity", async (t) => {
  const f = fixture();
  for (const conversation of ["first", "second"]) await f.run(f.delivery({ conversation }));
  const gate = delayIdleClose(f);
  t.after(async () => { gate.release(); await f.runtime.dispose(); });

  const third = f.run(f.delivery({ conversation: "third" }));
  await Promise.all([gate.processClosing, gate.bridgeClosing]);
  const fourth = f.run(f.delivery({ conversation: "fourth" }));
  await f.started(4);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.runtime.idle.size, 2);
  assert.equal(f.bridges[1].closeCount, 0, "both completions should wait for the same eviction");

  gate.releaseProcess();
  await f.processes[0].exited;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.runtime.idle.get(f.runtime.store.key("agent", "first"))?.rpc.process, f.processes[0],
    "a bridge close acknowledgement alone does not release the slot");
  assert.equal(f.bridges[1].closeCount, 0);

  gate.releaseBridge();
  await Promise.all([third, fourth]);
  assert.equal(f.runtime.idle.size, 2);
  assert.deepEqual(f.processes.map((process) => process.ended), [true, true, false, false]);
  assert.deepEqual(f.bridges.map((bridge) => bridge.closeCount), [1, 1, 0, 0]);
});

test("taking a different idle process frees capacity while eviction continues", { timeout: 2000 }, async (t) => {
  const f = fixture({ complete: false });
  for (const [index, conversation] of ["first", "second"].entries()) {
    const done = f.run(f.delivery({ conversation }));
    await f.started(index + 1);
    await f.turns[index].finish();
    await done;
  }
  const gate = delayIdleClose(f);
  t.after(async () => { gate.release(); await f.runtime.dispose(); });
  let admitted = false;
  const third = f.run(f.delivery({ conversation: "third" })).then(() => { admitted = true; });
  await f.started(3);
  await f.turns[2].finish();
  await gate.bridgeClosing;
  gate.releaseProcess();

  const secondFollowUp = f.run(f.delivery({ conversation: "second" }));
  await f.started(4);
  const thirdFollowUp = f.run(f.delivery({ conversation: "third" }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(admitted, true, "the third turn should release its lane when the second conversation takes its process");
  await f.started(5);
  assert.equal(f.bridges[0].closeCount, 0);
  assert.equal(f.turns[4].process, f.processes[2]);
  assert.equal(f.processes.length, 3);
  gate.releaseBridge();
  await f.turns[3].finish();
  await f.turns[4].finish();
  await Promise.all([third, secondFollowUp, thirdFollowUp]);
});

for (const [deadline, ageAtCompletion, wait] of [
  ["idle timeout", 0, 5 * 60_000],
  ["maximum process age", 9 * 60_000, 60_000],
]) {
  test(`a pending admission honors its ${deadline} while every slot is reserved`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const f = fixture({ complete: false });
    const waiting = f.run(f.delivery({ conversation: "waiting" }));
    await f.started(1);
    t.mock.timers.tick(ageAtCompletion);
    for (const [index, conversation] of ["first", "second"].entries()) {
      const done = f.run(f.delivery({ conversation }));
      await f.started(index + 2);
      await f.turns[index + 1].finish();
      await done;
    }
    const evictions = [delayIdleClose(f, 1), delayIdleClose(f, 2)];
    t.after(async () => {
      for (const eviction of evictions) eviction.release();
      await f.runtime.dispose();
    });
    for (const eviction of evictions) eviction.releaseProcess();
    await f.turns[0].finish();
    await evictions[0].bridgeClosing;
    t.mock.timers.tick(wait - 1);
    assert.equal(f.processes[0].ended, false);
    t.mock.timers.tick(1);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(f.runtime.idle.size, 2, "neither existing slot was released");
    assert.equal(f.processes[0].ended, true);
    assert.equal(f.bridges[0].closeCount, 1);
    assert.ok(f.runtime.store.read(f.runtime.store.key("agent", "waiting")));
    await waiting;
  });
}

test("an eviction failure reaches the turn waiting for that slot", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  for (const conversation of ["first", "second"]) await f.run(f.delivery({ conversation }));
  const close = f.bridges[0].close;
  f.bridges[0].close = async () => {
    await close();
    throw new Error("Fixture eviction failed");
  };

  await assert.rejects(f.run(f.delivery({ conversation: "third" })), {
    message: "Fixture eviction failed", cleanupFailure: true,
  });
  assert.equal(f.processes[2].ended, true);
  assert.equal(f.bridges[2].closeCount, 1);
});

test("a follow-up waits for its evicted bridge before resuming the saved thread", async (t) => {
  const f = fixture();
  for (const conversation of ["first", "second"]) await f.run(f.delivery({ conversation }));
  const gate = delayIdleClose(f);
  t.after(async () => { gate.release(); await f.runtime.dispose(); });
  const third = f.run(f.delivery({ conversation: "third" }));
  await gate.bridgeClosing;
  gate.releaseProcess();
  const followUp = f.run(f.delivery({ conversation: "first" }));
  await f.processes[0].exited;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.processes.length, 3);
  assert.ok(!f.calls.some((call) => call.method === "thread/resume"));

  gate.releaseBridge();
  await Promise.all([third, followUp]);
  assert.equal(f.processes.length, 4);
  assert.equal(f.calls.find((call) => call.method === "thread/resume").params.threadId, "thread-1");
});

for (const action of ["new", "retire", "dispose"]) {
  test(`${action} waits for eviction of the affected conversation`, async (t) => {
    const f = fixture();
    const evicted = { key: "evicted" };
    await f.run(f.delivery({ agent: evicted }));
    await f.run(f.delivery({ conversation: "second" }));
    const gate = delayIdleClose(f);
    t.after(async () => { gate.release(); await f.runtime.dispose(); });
    const third = f.run(f.delivery({ conversation: "third" }));
    await gate.bridgeClosing;
    gate.releaseProcess();
    const cleanup = action === "new" ? f.runtime.control(evicted, { channelId: "channel" }, "new")
      : action === "retire" ? f.runtime.retire(evicted.key) : f.runtime.dispose();
    let finished = false;
    const tracked = cleanup.then(() => { finished = true; });
    await f.processes[0].exited;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    if (action === "dispose") assert.equal(f.processes[2].ended, true, "dispose also closes the waiting process");

    gate.releaseBridge();
    await Promise.all([third, tracked]);
    assert.deepEqual(f.bridges.map((bridge) => bridge.closeCount), action === "dispose" ? [1, 1, 1] : [1, 0, 0]);
    assert.equal(f.runtime.idle.size, action === "dispose" ? 0 : 2);
    assert.equal(f.storage.values.size, action === "new" ? 2 : 3);
  });
}

test("Stop closes a process waiting for an idle slot while eviction continues", async (t) => {
  const f = fixture();
  for (const conversation of ["first", "second"]) await f.run(f.delivery({ conversation }));
  const gate = delayIdleClose(f);
  t.after(async () => { gate.release(); await f.runtime.dispose(); });
  const third = f.run(f.delivery({ conversation: "third" }));
  await gate.bridgeClosing;
  await f.runtime.control({ key: "agent" }, { channelId: "third" }, "interrupt");
  await third;
  assert.equal(f.processes[2].ended, true);
  assert.equal(f.bridges[2].closeCount, 1);
  assert.equal(f.runtime.idle.size, 2, "the evicted entry still owns its slot during teardown");

  gate.releaseProcess();
  gate.releaseBridge();
  await f.runtime.dispose();
  assert.equal(f.runtime.idle.size, 0);
});

test("an idle process exit is recovered by resuming the saved conversation in a fresh process", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  await f.run(f.delivery());
  await f.processes[0].kill();
  await f.run(f.delivery());
  assert.equal(f.processes.length, 2);
  assert.equal(f.calls.find((call) => call.method === "thread/resume").params.threadId, "thread-1");
  assert.equal(f.replies.length, 2);
});

test("retirement closes only that agent's idle process and disposal closes the rest", async () => {
  const f = fixture();
  await f.run(f.delivery());
  await f.run(f.delivery({ agent: { key: "other-agent" } }));
  await f.runtime.retire("agent");
  assert.deepEqual(f.processes.map((process) => process.ended), [true, false]);
  assert.deepEqual(f.bridges.map((bridge) => bridge.closeCount), [1, 0]);
  await f.runtime.dispose();
  assert.deepEqual(f.processes.map((process) => process.ended), [true, true]);
  assert.deepEqual(f.bridges.map((bridge) => bridge.closeCount), [1, 1]);
});

test("a pre-upgrade binding resumes and receives current context once", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  const key = "digital.panos.buzz-plugin-codex-with-mcp/session/agent/channel";
  f.storage.setItem(key, JSON.stringify({ version: 1, threadId: "thread-1", cwd: "/home/test/.buzz", cursor: "saved-cursor" }));
  await f.run(f.delivery());
  assert.equal(f.calls.some((call) => call.method === "thread/start"), false);
  assert.equal(f.calls.find((call) => call.method === "thread/resume").params.threadId, "thread-1");
  assert.equal(f.prompts[0].cursor, "saved-cursor");
  assert.equal(f.storage.values.size, 1);
  assert.equal(f.runtime.store.read(key).threadId, "thread-1");
  assert.ok(Object.hasOwn(f.turns[0].message.params, "additionalContext"));
  assert.match(f.runtime.store.read(key).systemDigest, /^[0-9a-f]{64}$/);
  await f.run(f.delivery());
  assert.equal(Object.hasOwn(f.turns[1].message.params, "additionalContext"), false);
});

test("a saved thread receives the conversation-specific Session Model once on resume", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  const key = f.runtime.store.key("agent", "channel");
  const scopeOnly = "Each thread gets its own independent session.";
  f.kit.systemPrompt = async () => scopeOnly;
  await f.run(f.delivery());
  const saved = f.runtime.store.read(key);
  assert.match(saved.systemDigest, /^[0-9a-f]{64}$/);
  await f.runtime.retire("agent");

  f.kit.systemPrompt = async (_delivery, { conversation }) =>
    conversation ? "This session is one thread." : scopeOnly;
  await f.run(f.delivery());
  assert.equal(f.calls.find((call) => call.method === "thread/resume").params.threadId, saved.threadId);
  assert.match(f.turns[1].message.params.additionalContext["buzz.context.0000"].value, /This session is one thread\.$/);
  const updated = f.runtime.store.read(key).systemDigest;
  assert.match(updated, /^[0-9a-f]{64}$/);
  assert.notEqual(updated, saved.systemDigest);

  await f.run(f.delivery());
  assert.equal(Object.hasOwn(f.turns[2].message.params, "additionalContext"), false);
  assert.equal(f.runtime.store.read(key).systemDigest, updated);
});

function smallHistoryFrames(t) {
  const read = CodexRpc.prototype.read;
  t.mock.method(CodexRpc.prototype, "read", function (chunk) {
    read.call(this, chunk, 64 * 1024);
  });
}

test("a saved conversation with history over the frame limit resumes without returning its turns", async (t) => {
  smallHistoryFrames(t);
  const f = fixture({ resumeTurns: [{ id: "old-turn", status: "completed", items: [
    { type: "userMessage", content: [{ type: "text", text: "x".repeat(64 * 1024) }] },
  ] }] });
  const key = f.runtime.store.key("agent", "channel");
  f.runtime.store.write(key, { threadId: "thread-1", cwd: "/home/test/.buzz", cursor: "saved-cursor" });
  try {
    await f.run(f.delivery());
    assert.equal(f.calls.some((call) => call.method === "thread/start"), false);
    assert.equal(f.calls.find((call) => call.method === "thread/resume").params.excludeTurns, true);
    assert.equal(f.prompts[0].cursor, "saved-cursor");
    assert.equal(f.runtime.store.read(key).threadId, "thread-1");
    assert.equal(f.replies[0].text, "Result from Codex");
    assert.equal(f.bridges[0].closeCount, 0);
  } finally { await f.runtime.dispose(); }
});

test("standalone Attention executes through the registered handler without a saved session or default destination", async () => {
  const f = fixture(), view = settingsView(f);
  const existing = f.runtime.store.key("agent", "channel");
  f.runtime.store.write(existing, { threadId: "existing", cwd: "/workspace" });
  const before = f.storage.getItem(existing);
  let promptCalls = 0, toolContext, systemOptions;
  f.kit.systemPrompt = async (_delivery, options) => {
    systemOptions = options;
    return "Buzz prompt";
  };
  const tools = f.kit.tools;
  f.kit.tools = (agent, conversation, options) => {
    toolContext = { conversation, workspaceAccess: options.workspaceAccess };
    return tools(agent, conversation, options);
  };
  const result = await view.runOnce({ delivery: f.delivery(), key: "timer", signal: new AbortController().signal,
    prompt: async () => { promptCalls++; return "Inspect the fixture; use an explicit destination if reporting."; } });
  assert.deepEqual(result, { ok: true });
  assert.equal(promptCalls, 1);
  assert.equal(Object.hasOwn(systemOptions, "conversation"), false);
  assert.deepEqual(toolContext, { conversation: undefined, workspaceAccess: true });
  assert.equal(f.calls.find((call) => call.method === "thread/start").params.ephemeral, true);
  assert.match(f.calls.find((call) => call.method === "thread/start").params.developerInstructions, /no default Buzz destination/);
  assert.equal(f.calls.some((call) => call.method === "thread/resume"), false);
  assert.equal(Object.hasOwn(f.turns[0].message.params, "additionalContext"), false);
  assert.ok(f.turns[0].message.params.input[0].text.includes("Standalone context\nInspect the fixture"));
  assert.equal(f.storage.values.size, 1);
  assert.equal(f.storage.getItem(existing), before);
  assert.equal(f.replies.length, 0);
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.bridges[0].closeCount, 1);
  await view.dispose();
});

test("a standalone turn waits for actual completion after a final send and ignores the delivery deadline", async () => {
  const f = fixture({ complete: false }), deadline = new AbortController();
  deadline.abort(new DOMException("Delivery expired", "TimeoutError"));
  let settled = false;
  const running = f.runtime.runOnce({ delivery: f.delivery({ signal: deadline.signal }), key: "watch",
    signal: new AbortController().signal, prompt: async () => "Standalone fixture" });
  void running.then(() => { settled = true; });
  await f.started(1);
  await f.bridges[0].handler({ method: "tools/call", params: { name: "send", arguments: { final: true, channel: "explicit" } } });
  assert.equal(settled, false);
  assert.equal(f.runtime.jobs.size, 1);
  await f.turns[0].finish();
  assert.deepEqual(await running, { ok: true });
  assert.equal(f.runtime.jobs.size, 0);
  assert.equal(f.storage.values.size, 0);
  assert.equal(f.replies.length, 0);
});

for (const action of ["signal", "retire", "dispose"]) {
  test(`standalone execution is cancelled by ${action} and drains process and bridge cleanup`, async () => {
    const f = fixture({ complete: false }), signal = new AbortController();
    const running = f.runtime.runOnce({ delivery: f.delivery(), key: "watch", signal: signal.signal, prompt: async () => "Standalone fixture" });
    await f.started(1);
    if (action === "signal") signal.abort(new DOMException("Standalone expired", "TimeoutError"));
    else if (action === "retire") await f.runtime.retire("agent");
    else await f.runtime.dispose();
    assert.equal((await running).ok, false);
    assert.ok(f.calls.some((call) => call.method === "turn/interrupt"));
    assert.equal(f.runtime.jobs.size, 0);
    assert.equal(f.processes[0].ended, true);
    assert.equal(f.bridges[0].closeCount, 1);
    assert.equal(f.replies.length, 0);
  });
}

test("an unwanted standalone prompt starts no thread or model, and standalone errors have no implicit publication", async () => {
  for (const account of [undefined, { account: null, requiresOpenaiAuth: true }]) {
    const f = fixture({ account });
    let prompts = 0;
    assert.deepEqual(await f.runtime.runOnce({ delivery: f.delivery(), key: "timer", signal: new AbortController().signal,
      prompt: async () => { prompts++; return undefined; } }), { ok: true });
    assert.equal(prompts, 1);
    assert.equal(f.calls.some((call) => ["thread/start", "turn/start"].includes(call.method)), false);
    assert.equal(f.processes[0].ended, true);
  }
  const failed = fixture({ fail: "turn/start" });
  assert.deepEqual(await failed.runtime.runOnce({ delivery: failed.delivery(), key: "timer", signal: new AbortController().signal,
    prompt: async () => "Fixture" }), { ok: false, error: "Fixture failure" });
  assert.equal(failed.replies.length, 0);
  assert.equal(failed.storage.values.size, 0);
  assert.equal(failed.processes[0].ended, true);
});

test("standalone execution refuses protected, disposed and pre-aborted work without launching processes", async () => {
  const f = fixture(), aborted = new AbortController();
  aborted.abort();
  const turn = { delivery: f.delivery(), key: "timer", signal: new AbortController().signal, prompt: async () => "Fixture" };
  const wake = guardedDelivery(f);
  wake.invalidate();
  assert.deepEqual(await f.runtime.runOnce({ ...turn, delivery: wake.delivery }), { ok: true });
  assert.deepEqual(wake.events, []);
  assert.equal((await f.runtime.runOnce({ ...turn, delivery: f.delivery({ agent: { key: "agent", protection: {} } }) })).ok, false);
  assert.equal((await f.runtime.runOnce({ ...turn, signal: aborted.signal })).ok, false);
  await f.runtime.dispose();
  assert.equal((await f.runtime.runOnce(turn)).ok, false);
  assert.equal(f.processes.length, 0);
});

test("standalone eligibility is rechecked after prompt readiness and cleanup failures fail the result", async () => {
  const f = fixture(), gate = deferred(), entered = deferred();
  const wake = guardedDelivery(f);
  const running = f.runtime.runOnce({ delivery: wake.delivery, key: "timer", signal: new AbortController().signal,
    prompt: async () => { entered.resolve(); await gate.promise; return "Fixture"; } });
  await entered.promise;
  wake.invalidate(); gate.resolve();
  assert.deepEqual(await running, { ok: true });
  assert.deepEqual(wake.events, []);
  assert.equal(f.calls.some((call) => call.method === "thread/start"), false);
  const failed = fixture({ fail: "thread/backgroundTerminals/clean" });
  assert.deepEqual(await failed.runtime.runOnce({ delivery: failed.delivery(), key: "timer", signal: new AbortController().signal,
    prompt: async () => "Fixture" }), { ok: false, error: "Fixture failure" });
  assert.equal(failed.processes[0].ended, true);
  assert.equal(failed.bridges[0].closeCount, 1);
  assert.equal(failed.replies.length, 0);
});

test("each turn receives the model and effort resolved by Codex instead of a configured alias", async () => {
  const f = fixture({ normalized: { model: "configured-alias" },
    resolved: { model: "resolved-model", reasoningEffort: "high" } });
  await f.run(f.delivery());
  const turn = f.turns[0].message.params;
  assert.equal(turn.model, "resolved-model");
  assert.equal(turn.effort, "high");
  assert.ok(turn.input[0].text.includes(JSON.stringify({ model: "resolved-model", reasoning_effort: "high" })));
  assert.ok(turn.input[0].text.endsWith("User request"));
});

test("a loaded thread gets only changed Buzz context, including updates and removals", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  const first = "Original instruction and team memory.";
  const updated = "Updated instructions without team memory. " + "🐝".repeat(2500);
  await f.run(f.delivery({ config: settings({ instructions: first }) }));
  await f.run(f.delivery({ config: settings({ instructions: first }) }));
  await f.run(f.delivery({ config: settings({ instructions: updated }) }));
  await f.run(f.delivery({ config: settings({ instructions: updated }) }));
  await f.run(f.delivery());
  await f.run(f.delivery());
  const start = f.calls.find((call) => call.method === "thread/start");
  assert.ok(start.params.developerInstructions.includes(first));
  assert.deepEqual(f.turns.map(({ message }) => Object.hasOwn(message.params, "additionalContext")),
    [false, false, true, false, true, false]);
  assert.ok(Object.keys(f.turns[2].message.params.additionalContext).length > 1);
  const context = (index) => Object.values(f.turns[index].message.params.additionalContext ?? {}).map((entry) => {
    assert.equal(entry.kind, "application");
    assert.ok(Buffer.byteLength(entry.value) <= 4000, "Codex truncates larger context values");
    return entry.value;
  }).join("");
  assert.ok(context(2).endsWith("Buzz prompt: " + updated));
  assert.equal(context(2).includes(first), false);
  assert.ok(context(4).includes("including values that are now empty or absent"));
  assert.ok(context(4).endsWith("Buzz prompt: "));
  assert.equal(context(4).includes("Updated instructions"), false);
  assert.equal(f.calls.filter((call) => call.method === "thread/start").length, 1);
  assert.equal(f.calls.filter((call) => call.method === "thread/resume").length, 0);
  assert.equal(f.bridges.length, 1);
});

for (const outcome of ["rejected", "stopped before acceptance"]) {
  test(`a context update ${outcome} is resent on retry`, async (t) => {
    const attempted = deferred();
    let intercept = false, stop;
    const f = fixture({ interceptTurnStart(message, send) {
      if (!intercept) return false;
      intercept = false;
      attempted.resolve(message);
      if (outcome === "rejected") send({ id: message.id, error: { message: "Fixture rejection" } });
      return true;
    } });
    t.after(() => f.runtime.dispose());
    const key = f.runtime.store.key("agent", "channel");
    await f.run(f.delivery());
    const previous = f.runtime.store.read(key);
    const config = settings({ instructions: "New instructions" });
    intercept = true;
    const running = f.run(f.delivery({ config, interruptible: (callback) => { stop = callback; } }));
    const settled = outcome === "rejected" ? assert.rejects(running, /Fixture rejection/) : running;
    const { params } = await attempted.promise;
    assert.ok(Object.hasOwn(params, "additionalContext"));
    if (outcome !== "rejected") await stop();
    await settled;
    assert.equal(f.runtime.store.read(key).cursor, previous.cursor);
    assert.equal(f.runtime.store.read(key).systemDigest, undefined);

    await f.run(f.delivery({ config }));
    assert.deepEqual(f.turns[1].message.params.additionalContext, params.additionalContext);
    await f.run(f.delivery({ config }));
    assert.equal(Object.hasOwn(f.turns[2].message.params, "additionalContext"), false);
  });
}

test("reverting instructions after an accepted interruption resends the previous context", async (t) => {
  const f = fixture({ complete: false });
  t.after(() => f.runtime.dispose());
  const key = f.runtime.store.key("agent", "channel");
  const first = f.run(f.delivery());
  await f.started(1);
  await f.turns[0].finish();
  await first;
  const previousDigest = f.runtime.store.read(key).systemDigest;

  let stop;
  const updated = f.run(f.delivery({ config: settings({ instructions: "Interrupted update" }),
    interruptible: (callback) => { stop = callback; } }));
  await f.started(2);
  assert.ok(Object.hasOwn(f.turns[1].message.params, "additionalContext"));
  await stop();
  await updated;
  assert.equal(f.runtime.store.read(key).systemDigest, undefined);

  const reverted = f.run(f.delivery());
  await f.started(3);
  assert.match(f.turns[2].message.params.additionalContext["buzz.context.0000"].value, /Buzz prompt: $/);
  await f.turns[2].finish();
  await reverted;
  assert.equal(f.runtime.store.read(key).systemDigest, previousDigest);
});

for (const stage of ["systemPrompt", "turnPrompt"]) {
  test(`a wake invalidated during ${stage} restores only consumed notes`, async () => {
    const f = fixture(), gate = deferred(), entered = deferred();
    const wake = guardedDelivery(f);
    const prepare = f.kit[stage];
    f.kit[stage] = async (...args) => { entered.resolve(); await gate.promise; return prepare(...args); };
    const running = f.run(wake.delivery);
    await entered.promise;
    wake.invalidate(); gate.resolve();
    await running;
    assert.equal(f.turns.length, 0);
    assert.deepEqual(wake.events, ["ignored"]);
    assert.equal(f.replies.length, 0);
    assert.equal(f.prompts.length, stage === "turnPrompt" ? 1 : 0);
    assert.equal(f.restores, f.prompts.length);
    assert.equal(f.storage.values.size, 0);
    assert.equal(f.processes[0].ended, true);
    assert.equal(f.bridges[0].closeCount, 1);
  });
}

for (const phase of ["commentary", "final_answer"]) {
  test(`${phase} text is ${phase === "commentary" ? "not " : ""}used as the final fallback`, async () => {
    const f = fixture({ complete: false });
    const running = f.run(f.delivery());
    await f.started(1);
    f.processes[0].send({ method: "item/completed", params: { threadId: "thread-1",
      item: { type: "agentMessage", phase, text: "Phase-specific message" } } });
    f.processes[0].send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
    await running;
    assert.deepEqual(f.replies.map((reply) => reply.text), phase === "commentary" ? [] : ["Phase-specific message"]);
  });
}

test("later commentary does not replace a final answer or hide a failed final send", async () => {
  for (const failedSend of [false, true]) {
    const f = fixture({ complete: false });
    if (failedSend) f.kit.tools = () => withToolCatalog(async () => ({ result: { isError: true, content: [] } }));
    const running = f.run(f.delivery());
    const result = failedSend ? assert.rejects(running, /could not deliver/) : running;
    await f.started(1);
    if (failedSend) await f.bridges[0].handler({ method: "tools/call", params: { name: "send", arguments: { final: true } } });
    else f.processes[0].send({ method: "item/completed", params: { threadId: "thread-1",
      item: { type: "agentMessage", phase: "final_answer", text: "Final answer" } } });
    f.processes[0].send({ method: "item/completed", params: { threadId: "thread-1",
      item: { type: "agentMessage", phase: "commentary", text: "Progress text" } } });
    f.processes[0].send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
    await result;
    assert.equal(f.replies.some((reply) => reply.text === "Progress text"), false);
    if (!failedSend) assert.equal(f.replies[0].text, "Final answer");
  }
});

test("an execution access change closes the idle process before resuming", async (t) => {
  const f = fixture();
  t.after(() => f.runtime.dispose());
  await f.run(f.delivery());
  await f.run(f.delivery({ config: settings({ sandbox: "danger-full-access" }) }));
  assert.equal(f.processes.length, 2);
  assert.equal(f.processes[0].ended, true);
  const start = f.calls.find((call) => call.method === "thread/start");
  const resume = f.calls.find((call) => call.method === "thread/resume");
  assert.equal(start.params.sandbox, "workspace-write");
  assert.equal(resume.params.sandbox, "danger-full-access");
  assert.equal(resume.params.threadId, "thread-1");
  assert.equal(resume.params.approvalPolicy, "never");
  assert.equal(settings().sandbox, "workspace-write");
});

test("message picks override agent defaults and fresh agent settings are used on resume", async () => {
  const f = fixture({ normalized: { model: "global-model", model_reasoning_effort: "low" } });
  const config = settings({ model: "agent-model", effort: "medium" });
  await f.run(f.delivery({ config, model: "message-model", effort: "xhigh" }));
  await f.run(f.delivery({ config }));
  const starts = f.calls.filter((call) => ["thread/start", "thread/resume"].includes(call.method));
  for (const [index, model, effort] of [[0, "message-model", "xhigh"], [1, "agent-model", "medium"]]) {
    assert.equal(starts[index].params.model, model);
    assert.equal(starts[index].params.config.model_reasoning_effort, effort);
    assert.equal(f.turns[index].message.params.model, model);
    assert.equal(f.turns[index].message.params.effort, effort);
    assert.ok(f.turns[index].message.params.input[0].text.includes(JSON.stringify({ model, reasoning_effort: effort })));
  }
});

test("a model-only change reopens the loaded thread with resolved runtime metadata", async (t) => {
  const f = fixture({ normalized: { model_reasoning_effort: "low" } });
  t.after(() => f.runtime.dispose());
  await f.run(f.delivery({ model: "original" }));
  await f.run(f.delivery({ model: "replacement" }));
  assert.equal(f.processes.length, 2);
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.calls.find(({ method }) => method === "thread/resume").params.model, "replacement");
  assert.ok(f.turns[1].message.params.input[0].text.includes(
    JSON.stringify({ model: "replacement", reasoning_effort: "low" })));
});

test("an unreported effort is represented explicitly rather than guessed", async () => {
  const f = fixture({ resolved: { model: "default-model", reasoningEffort: null } });
  await f.run(f.delivery());
  const turn = f.turns[0].message.params;
  assert.equal(turn.effort, undefined);
  assert.ok(turn.input[0].text.includes(JSON.stringify({ model: "default-model", reasoning_effort: null })));
  assert.match(turn.input[0].text, /did not report an explicit/);
});

test("Codex discovery connections share the turn's bridge without a native shell bootstrap", async () => {
  const f = fixture();
  const serve = f.host.serveMcp;
  let initializations = 0;
  f.host.serveMcp = (handler, options) => {
    assert.deepEqual(options, { sharedSession: true });
    return serve(async (message) => {
      if (message.method === "initialize" && ++initializations > 1 && !options.sharedSession) {
        // Match host_mcp.rs: repeated initialization needs explicit shared mode.
        await f.bridges[0].close();
        throw new Error("A second client claimed the Buzz bridge.");
      }
      return handler(message);
    });
  };
  const spawn = f.host.spawn;
  f.host.spawn = async (id, options) => {
    const initialize = () => f.bridges[0].handler({ id: 1, method: "initialize" });
    if (options.mcp) await initialize(); // Native command helper's bootstrap.
    const process = await spawn(id, options);
    const write = process.write;
    process.write = async (data) => {
      if (data.includes('"method":"thread/start"')) {
        await initialize();
        await initialize(); // Codex discovery also initializes a client.
      }
      return write(data);
    };
    return process;
  };
  await f.run(f.delivery());
  assert.equal(initializations, 2);
  assert.equal(f.processes[0].options.mcp, undefined);
  assert.equal(f.calls.find((call) => call.method === "thread/start").params.config.mcp_servers[BRIDGE_NAME].url,
    f.bridges[0].url);
  assert.equal(f.acknowledged, 1);
  assert.equal(f.replies[0].text, "Result from Codex");
});

test("native string rejections produce a readable error and release the bridge", async () => {
  const f = fixture();
  f.host.spawn = async () => { throw "Native process launch rejected."; };
  await assert.rejects(f.run(f.delivery()), (error) =>
    error instanceof Error && error.message === "Native process launch rejected.");
  assert.equal(f.replies[0].text, "Codex with MCP could not finish: Native process launch rejected.");
  assert.equal(f.replies[0].options.notifyOwner, true);
  assert.equal(f.bridges[0].closeCount, 1);
  assert.equal(f.storage.values.size, 0);
});

test("a successful final Buzz send suppresses the fallback message", async () => {
  const f = fixture({ finalSend: true });
  await f.run(f.delivery());
  assert.equal(f.replies.length, 0);
});

for (const message of [undefined, "   "]) {
  test(`a completed silent turn succeeds with ${message === undefined ? "no assistant message" : "blank text"} and keeps its saved session`, async (t) => {
    const f = fixture({ complete: false });
    t.after(() => f.runtime.dispose());
    const running = f.run(f.delivery());
    const outcome = assert.doesNotReject(running);
    await f.started(1);
    if (message === undefined) f.turns[0].process.send({ method: "turn/completed",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
    else await f.turns[0].finish(message);
    await outcome;
    assert.equal(f.replies.length, 0);
    assert.equal(f.storage.values.size, 1);
    assert.equal(f.bridges[0].closeCount, 0);
    assert.equal(f.runtime.jobs.size, 0);
  });
}

test("a successful non-final send followed by silence does not create a false failure", async () => {
  const f = fixture({ complete: false });
  const running = f.run(f.delivery());
  const outcome = assert.doesNotReject(running);
  await f.started(1);
  await f.bridges[0].handler({ id: 90, method: "tools/call",
    params: { name: "send", arguments: { text: "Posted result", final: false } } });
  await f.turns[0].finish("");
  await outcome;
  assert.equal(f.replies.length, 0);
});

for (const throwing of [false, true]) {
  test(`a ${throwing ? "throwing" : "rejected"} final send followed by silence still reports delivery failure`, async () => {
    const f = fixture({ complete: false });
    f.kit.tools = () => withToolCatalog(async () => {
      if (throwing) throw new Error("Delivery refused");
      return { result: { isError: true } };
    });
    const running = f.run(f.delivery());
    const outcome = assert.rejects(running, /Buzz could not deliver the final reply/);
    await f.started(1);
    const sent = f.bridges[0].handler({ id: 90, method: "tools/call",
      params: { name: "send", arguments: { text: "Rejected", final: true } } });
    if (throwing) await assert.rejects(sent, /Delivery refused/);
    else await sent;
    await f.turns[0].finish("");
    await outcome;
    assert.equal(f.replies.length, 1);
    assert.equal(f.replies[0].options.notifyOwner, true);
  });
}

const refusedKey = { message: JSON.stringify({ error: { code: "invalid_api_key",
  type: "invalid_request_error", message: "Incorrect API key provided: private-fixture" } }), codexErrorInfo: "other" };
const expiredLogin = { message: "Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again." };

test("auth setup reports only Codex sign-out and redacts provider errors", async () => {
  for (const options of [
    { account: { account: null, requiresOpenaiAuth: true } },
    { fail: "account/read", failure: expiredLogin },
    { fail: "thread/start", failure: refusedKey },
    { fail: "turn/start", failure: { message: "Missing bearer or basic authentication in header" } },
  ]) {
    const f = fixture(options);
    const result = await f.run(f.delivery());
    assert.deepEqual(result, { ok: false, error: result.error, signedOut: true });
    assert.match(result.error, /codex login/);
    assert.match(f.replies[0].text, /resume/);
    assert.doesNotMatch(JSON.stringify([result, f.replies]), /private-fixture/);
    assert.ok(f.processes[0].ended);
  }
});

test("auth completion invalidates warm conversations and returns explicit success after retry", async (t) => {
  const f = fixture({ complete: false });
  t.after(() => f.runtime.dispose());
  for (const [i, conversation] of ["first", "second", "first", "second"].entries()) {
    const work = f.run(f.delivery({ conversation }));
    await f.started(i + 1);
    if (i === 2) {
      f.turns[i].reject({ message: "unexpected status 401 Unauthorized: Unknown error, url: private-fixture",
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } });
      const outcome = await work;
      assert.equal(outcome.signedOut, true);
      assert.doesNotMatch(outcome.error, /private-fixture/);
      assert.ok(f.processes.every((process) => process.ended));
    } else {
      await f.turns[i].finish();
      assert.deepEqual(await work, { ok: true });
    }
  }
  assert.equal(f.processes.length, 3);
});

test("auth ignores conflicting limits, model, transport, tool and custom provider failures", async () => {
  for (const failure of [
    { ...refusedKey, code: 429 }, { ...refusedKey, data: { code: "insufficient_quota" } },
    { ...refusedKey, codexErrorInfo: "modelNotFound" }, { ...expiredLogin, codexErrorInfo: "rateLimitExceeded" },
    { message: "MCP tool failed: Incorrect API key provided" }, { message: "HTTP 400" },
    { message: "HTTP 500" }, { message: "connection lost", additionalDetails: expiredLogin.message },
  ]) {
    const f = fixture({ fail: "thread/start", failure });
    await assert.rejects(f.run(f.delivery()));
  }
  const f = fixture({ account: { account: null, requiresOpenaiAuth: false }, fail: "turn/start", failure: refusedKey });
  await assert.rejects(f.run(f.delivery()));
});

test("auth redacts custom provider failures without offering Codex resume", async () => {
  const account = { account: null, requiresOpenaiAuth: false };
  const safe = "Check your model provider credentials and try again.";
  for (const failure of [
    { message: "unexpected status 401 Unauthorized: Invalid API key, url: https://example.invalid/model?key=private-fixture",
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } },
    { message: JSON.stringify({ error: { code: "invalid_api_key", message: "private-fixture" } }), codexErrorInfo: "other" },
  ]) {
    for (const fail of ["turn/start", undefined]) {
      const f = fixture({ account, fail, failure, complete: false });
      const rejected = assert.rejects(f.run(f.delivery()), { message: safe });
      if (!fail) {
        await f.started(1);
        f.turns[0].reject(failure);
      }
      await rejected;
      assert.deepEqual(f.replies, [{ text: `Codex with MCP could not finish: ${safe}`, options: { notifyOwner: true } }]);
    }
  }
});

test("auth respects Stop, stale wakes, published final replies and standalone turns", async () => {
  for (const stop of [true, false]) {
    const f = fixture({ complete: false });
    let interrupt;
    const running = f.run(f.delivery({ interruptible(callback) { interrupt = callback; } }));
    await f.started(1);
    if (!stop) await f.turns[0].callTool({ id: 90, method: "tools/call",
      params: { name: "send", arguments: { text: "Done", final: true } } });
    f.turns[0].reject(refusedKey);
    if (stop) await interrupt();
    assert.deepEqual(await running, stop ? { ok: true, stopped: true } : { ok: true });
    await f.processes[0].exited;
    assert.deepEqual(f.replies, []);
  }
  const f = fixture({ failure: expiredLogin, fail({ method }) {
    if (method !== "thread/start") return false;
    wake.invalidate();
    return true;
  } });
  const wake = guardedDelivery(f);
  assert.deepEqual(await f.run(wake.delivery), { ok: true, undelivered: true });
  const once = fixture({ fail: "turn/start", failure: refusedKey });
  const result = await once.runtime.runOnce({ delivery: once.delivery(), key: "timer",
    signal: new AbortController().signal, prompt: async () => "Standalone" });
  assert.deepEqual(result, { ok: false, error: result.error });
  assert.deepEqual(once.replies, []);
});

test("auth renewal probes only while subscribed, dedupes focus and polling, and retires warm sessions", async (t) => {
  const account = { account: { type: "apiKey" }, requiresOpenaiAuth: true };
  let fail = false, focus, tick, count = 0;
  const f = fixture({ account, fail: ({ method }) => fail && method === "account/read" });
  const view = settingsView(f);
  const saved = { addEventListener: globalThis.addEventListener, removeEventListener: globalThis.removeEventListener,
    setInterval, clearInterval };
  t.after(() => Object.assign(globalThis, saved));
  globalThis.addEventListener = (name, fn) => { if (name === "focus") focus = fn; };
  globalThis.removeEventListener = (name, fn) => { if (name === "focus" && focus === fn) focus = undefined; };
  globalThis.setInterval = (fn) => tick = fn;
  globalThis.clearInterval = (fn) => { if (tick === fn) tick = undefined; };
  assert.equal(f.processes.length, 0);
  let activity;
  await view.run(f.delivery({ workingUntil(p) { activity = p; } }));
  await activity;
  assert.equal(f.processes.length, 1);
  assert.equal(tick, undefined);
  const off = view.credentialsRenewed(() => count++);
  await new Promise(setImmediate);
  account.account.planType = "plus";
  await focus();
  account.account = null;
  await tick();
  fail = true;
  account.account = { type: "apiKey" };
  await focus();
  assert.equal(count, 0);
  fail = false;
  await tick();
  await focus();
  assert.equal(count, 1);
  assert.equal(f.processes[0].ended, true);
  assert.ok(f.processes.slice(1).every((p) => p.ended && !("makeRoom" in p.options)));
  for (const { options } of f.processes.slice(1)) {
    assert.deepEqual(options.secrets, ["agent-env"]);
    assert.equal(options.envAgent, undefined);
  }
  off();
  assert.equal(focus, undefined);
  assert.equal(tick, undefined);
  view.credentialsRenewed(() => count++);
  await view.dispose();
  assert.equal(focus, undefined);
  assert.equal(tick, undefined);
  assert.equal(count, 1);
});

test("auth expired completion survives a failed notice and an older host without renewal hooks", async () => {
  const f = fixture({ complete: false });
  f.kit.reply = async () => { throw new Error("offline"); };
  const work = f.run(f.delivery());
  await f.started(1);
  f.turns[0].reject({ ...expiredLogin, codexErrorInfo: "unauthorized" });
  assert.equal((await work).signedOut, true);
  assert.equal(f.processes.length, 1);
  assert.equal(f.processes[0].ended, true);
});

test("auth restoration between missing account and subscription is observed once", async () => {
  const account = { account: null, requiresOpenaiAuth: true };
  const f = fixture({ account });
  assert.equal((await f.run(f.delivery())).signedOut, true);
  account.account = { type: "chatgpt", email: "restored@example.test" };
  let count = 0;
  const off = f.runtime.credentialsRenewed(() => count++);
  await new Promise(setImmediate);
  off();
  assert.equal(count, 1);
  await f.runtime.dispose();
});

test("model picker uses the override rejected by thread/start and keeps private RPC data out of replies", async () => {
  const f = fixture({ fail: "thread/start", failure: { code: -32602, message: "Invalid selection",
    data: { codexErrorInfo: "modelNotFound", additionalDetails: "private details" } } });
  await assert.rejects(f.run(f.delivery({ config: settings({ model: "agent-default" }), model: "override" })), /Invalid selection/);
  assert.equal(f.replies.length, 1);
  assert.deepEqual(f.replies[0].options, { notifyOwner: true, modelUnavailable: "override" });
  assert.doesNotMatch(f.replies[0].text, /private details|bridge-secret/);
  assert.equal(f.storage.values.size, 0);
});

test("model picker on resume uses the inherited model and lets a replacement resume the saved thread", async (t) => {
  const f = fixture({ normalized: { model: "legacy" },
    fail: ({ method, params }) => method === "thread/resume" && params.model === "legacy",
    failure: { code: -32602, message: "Model legacy has been retired." } });
  t.after(() => f.runtime.dispose());
  await f.run(f.delivery({ model: "working" }));
  await assert.rejects(f.run(f.delivery()), /has been retired/);
  assert.deepEqual(f.replies[1].options, { notifyOwner: true, modelUnavailable: "legacy" });
  await f.run(f.delivery({ model: "replacement" }));
  assert.deepEqual(f.calls.filter(({ method }) => method === "thread/resume").map(({ params }) => params.threadId),
    ["thread-1", "thread-1"]);
  assert.equal(f.turns[1].message.params.model, "replacement");
});

test("model picker on turn/start uses the resolved model and restores the unacknowledged prompt", async () => {
  const f = fixture({ fail: "turn/start", resolved: { model: "resolved" },
    failure: { code: -32000, message: "Provider rejection", data: { code: "model_not_found" } } });
  await assert.rejects(f.run(f.delivery({ model: "alias" })), /Provider rejection/);
  assert.deepEqual(f.replies[0].options, { notifyOwner: true, modelUnavailable: "resolved" });
  assert.equal(f.restores, 1);
  assert.equal(f.acknowledged, 0);
});

const missingModel = { message: "Provider rejection", codexErrorInfo: "modelNotFound", additionalDetails: "private details" };
const unsupported = { codexErrorInfo: "other", message: JSON.stringify({
  detail: "The 'old-model' model is not supported when using Codex with a ChatGPT account.",
}) };

for (const failure of [missingModel, unsupported,
  { message: JSON.stringify({ error: { code: "model_not_available", message: "Model old-model is not available for your account." } }) },
  { message: "The model \`old-model\` does not exist or you do not have access to it." }]) {
  test(`model picker on failed turn uses the attempted model for ${failure.codexErrorInfo ?? failure.message}`, async () => {
    const config = settings({ model: "old-model" });
    const f = fixture({ complete: false });
    const running = assert.rejects(f.run(f.delivery({ config })));
    await f.started(1);
    config.model = "replacement";
    f.turns[0].reject(failure);
    await running;
    assert.equal(f.replies.length, 1);
    assert.deepEqual(f.replies[0].options, { notifyOwner: true, modelUnavailable: "old-model" });
    assert.doesNotMatch(f.replies[0].text, /private details|bridge-secret|replacement/);
    assert.equal(f.processes[0].ended, true);
  });
}

test("model picker gives actionable text to hosts that ignore the new option", async () => {
  const f = fixture({ fail: "thread/start", failure: missingModel });
  f.kit.reply = async (_agent, _conversation, text, { notifyOwner }) => f.replies.push({ text, notifyOwner });
  await assert.rejects(f.run(f.delivery({ model: "old-model" })));
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0].notifyOwner, true);
  assert.match(f.replies[0].text, /model.*unavailable/i);
  assert.match(f.replies[0].text, /settings/i);
});

test("model picker respects the host ID limit without truncating or guessing a model", async () => {
  for (const model of ["", "  ", "a".repeat(201), "a".repeat(200)]) {
    const f = fixture({ fail: "thread/start", failure: missingModel });
    await assert.rejects(f.run(f.delivery({ model })));
    assert.deepEqual(f.replies[0].options, model.length === 200
      ? { notifyOwner: true, modelUnavailable: model } : { notifyOwner: true });
  }
});

for (const [label, failure] of [
  ["outer 401", { code: 401, message: "Authentication required.", data: { codexErrorInfo: "modelNotFound" } }],
  ["outer 429", { code: 429, message: "Too many requests.", data: { codexErrorInfo: "modelNotFound" } }],
  ["nested quota code", { code: -32602, message: "Quota exceeded.",
    data: { code: "model_not_found", error: { code: "insufficient_quota" } } }],
  ["nested rate limit", { ...missingModel, data: { codexErrorInfo: "rateLimitExceeded" } }],
  ["nested auth type", { ...unsupported, data: { error: { type: "authentication_error" } } }],
  ["nested auth status", { ...missingModel, data: { error: { httpStatusCode: 401 } } }],
]) {
  test(`model picker preserves the ordinary RPC failure for ${label}`, async () => {
    const f = fixture({ fail: "thread/start", failure });
    await assert.rejects(f.run(f.delivery({ model: "old-model" })), { message: failure.message });
    assert.deepEqual(f.replies, [{ text: `Codex with MCP could not finish: ${failure.message}`, options: { notifyOwner: true } }]);
  });
}

for (const [label, error, codexErrorInfo = "other"] of [
  ["auth type", { type: "authentication_error" }],
  ["rate limit type", { type: "rate_limit_error", code: "model_not_found" }],
  ["quota type", { type: "insufficient_quota", code: "model_not_found" }],
  ["auth code", { type: "invalid_request_error", code: "invalid_api_key" }, "modelNotFound"],
  ["rate limit status", { status: 429 }, "modelNotFound"],
]) {
  test(`model picker preserves the ordinary failed turn for provider ${label}`, async () => {
    // Codex 0.179.0 forwards an HTTP 400 authentication_error as "other" with the raw JSON body.
    const message = JSON.stringify({ error: { ...error, message: JSON.parse(unsupported.message).detail } });
    const f = fixture({ complete: false });
    const running = assert.rejects(f.run(f.delivery({ model: "old-model" })), { message });
    await f.started(1);
    f.turns[0].reject({ message, codexErrorInfo });
    await running;
    assert.deepEqual(f.replies, [{ text: `Codex with MCP could not finish: ${message}`, options: { notifyOwner: true } }]);
  });
}

test("model picker ignores unrelated errors and incompatible structured causes", async () => {
  for (const failure of [
    { message: "Model old-model does not support reasoning effort high", codexErrorInfo: "badRequest" },
    { message: "Unsupported parameter: model", codexErrorInfo: "badRequest" },
    { message: "The model other-model has been retired." },
    { message: "MCP tool failed: Model old-model is unavailable" },
    { message: "Quota exceeded for model old-model", code: "insufficient_quota" },
    { ...unsupported, code: 429 },
    { ...unsupported, code: "invalid_api_key" },
    ...["unauthorized", "rateLimitExceeded", "usageLimitExceeded", { httpConnectionFailed: { httpStatusCode: 404 } }]
      .map((codexErrorInfo) => ({ ...unsupported, codexErrorInfo })),
  ]) {
    const f = fixture({ complete: false });
    const running = assert.rejects(f.run(f.delivery({ model: "old-model" })));
    await f.started(1);
    f.turns[0].reject(failure);
    await running;
    assert.deepEqual(f.replies[0].options, { notifyOwner: true }, failure.message);
  }
  const f = fixture({ fail: "account/read", failure: missingModel });
  await assert.rejects(f.run(f.delivery({ model: "old-model" })));
  assert.deepEqual(f.replies[0].options, { notifyOwner: true });
});

test("model picker stays silent after Stop, a published final reply, or a stale setup", async () => {
  for (const stop of [true, false]) {
    const f = fixture({ complete: false });
    let interrupt;
    const running = f.run(f.delivery({ model: "old-model", interruptible(callback) { interrupt = callback; } }));
    await f.started(1);
    if (!stop) await f.turns[0].callTool({ id: 90, method: "tools/call",
      params: { name: "send", arguments: { text: "Done", final: true } } });
    f.turns[0].reject(missingModel);
    if (stop) await interrupt();
    await running;
    await f.processes[0].exited;
    assert.deepEqual(f.replies, []);
  }
  const f = fixture({ failure: missingModel, fail({ method }) {
    if (method !== "thread/start") return false;
    wake.invalidate();
    return true;
  } });
  const wake = guardedDelivery(f, { model: "old-model" });
  await f.run(wake.delivery);
  assert.deepEqual(wake.events, ["ignored"]);
  assert.deepEqual(f.replies, []);
});

test("model picker never posts from standalone runOnce", async () => {
  const f = fixture({ complete: false });
  const result = f.runtime.runOnce({ delivery: f.delivery({ model: "old-model" }), key: "timer",
    signal: new AbortController().signal, prompt: async () => "Standalone" });
  await f.started(1);
  f.turns[0].reject(missingModel);
  assert.deepEqual(await result, { ok: false, error: missingModel.message });
  assert.deepEqual(f.replies, []);
});

test("a failed Codex turn with no reply remains an error", async () => {
  const f = fixture({ complete: false });
  const running = f.run(f.delivery());
  const outcome = assert.rejects(running, /Provider failed/);
  await f.started(1);
  f.turns[0].process.send({ method: "turn/completed", params: { threadId: "thread-1",
    turn: { id: "turn-1", status: "failed", error: { message: "Provider failed" } } } });
  await outcome;
  assert.match(f.replies[0].text, /Provider failed/);
});

test("a published final reply releases the request while Codex completion and its queue remain tracked", { timeout: 2000 }, async (t) => {
  const f = fixture({ complete: false });
  const first = f.run(f.delivery());
  await f.started(1);
  t.after(async () => { await f.turns[0].finish(); await f.runtime.retire(); });
  await f.bridges[0].handler({ id: 90, method: "tools/call",
    params: { name: "send", arguments: { text: "Final reply", final: true } } });
  await first;
  assert.equal(f.processes[0].ended, false, "the tool response must reach Codex before cleanup");
  assert.equal(f.runtime.jobs.size, 1, "the remaining turn must stay interruptible and retireable");
  assert.equal(f.bridges[0].closeCount, 0);
  const second = f.run(f.delivery());
  assert.equal(f.turns.length, 1);
  await f.turns[0].finish();
  await f.started(2);
  await f.turns[1].finish();
  await second;
  assert.equal(f.calls.filter((call) => call.method === "thread/resume").length, 0);
  assert.equal(f.replies.length, 1, "only the second turn needs a fallback reply");
  assert.equal(f.runtime.jobs.size, 0);
});

test("failed Buzz sends do not suppress the fallback", async () => {
  const f = fixture({ finalSend: true });
  f.kit.tools = () => withToolCatalog(async () => ({ result: { isError: true } }));
  await f.run(f.delivery());
  assert.equal(f.replies.length, 1);
});

test("a failed final send keeps activity pending until Codex finishes and fallback publishes", async () => {
  const f = fixture({ complete: false });
  f.kit.tools = () => withToolCatalog(async () => ({ result: { isError: true } }));
  let finished = false;
  const running = f.run(f.delivery({ workingUntil: (activity) => { void activity.then(() => { finished = true; }); } }));
  await f.started(1);
  await f.bridges[0].handler({ id: 90, method: "tools/call",
    params: { name: "send", arguments: { text: "Rejected", final: true } } });
  // Another conversation completing is a lifecycle barrier; this one is held.
  const other = f.run(f.delivery({ conversation: "other" }));
  await f.started(2);
  await f.turns[1].finish();
  await other;
  assert.equal(finished, false);
  await f.turns[0].finish();
  await running;
  assert.equal(finished, true);
  assert.equal(f.replies.length, 2);
});

for (const action of ["interrupt", "retire"]) {
  for (const fail of [undefined, "thread/backgroundTerminals/clean"]) {
    test(`${action} after a final reply still drains cleanup${fail ? " and reports failure" : ""}`, async () => {
      const f = fixture({ complete: false, fail });
      const deadline = new AbortController();
      const running = f.run(f.delivery({ signal: deadline.signal }));
      await f.started(1);
      await f.bridges[0].handler({ id: 90, method: "tools/call",
        params: { name: "reply_in_subthread", arguments: { text: "Final reply", final: true } } });
      await running;
      deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
      assert.equal(f.processes[0].ended, false, "the delivery deadline cannot stop post-reply cleanup");
      const stopped = action === "retire" ? f.runtime.retire("agent")
        : f.runtime.control({ key: "agent" }, { channelId: "channel" }, "interrupt");
      if (fail) await assert.rejects(stopped, /Fixture failure/);
      else await stopped;
      assert.equal(f.processes[0].ended, true);
      assert.equal(f.bridges[0].closeCount, 1);
      assert.equal(f.runtime.jobs.size, 0);
      assert.equal(f.replies.length, fail ? 1 : 0);
      if (fail) assert.match(f.replies[0].text, /cleanup needs attention/);
    });
  }
}

test("turn failure restores unsent prompt notes, reports a blocker and releases resources", async () => {
  const f = fixture({ fail(message) {
    if (message.method !== "turn/start") return false;
    wake.invalidate();
    return true;
  } });
  const wake = guardedDelivery(f);
  await assert.rejects(f.run(wake.delivery), /Fixture failure/);
  assert.deepEqual(wake.events, ["accepted"]);
  assert.equal(f.restores, 1);
  assert.equal(f.storage.values.size, 0, "a rejected first turn must not save an unpersisted empty thread");
  assert.equal(f.replies[0].options.notifyOwner, true);
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.bridges[0].closeCount, 1);
});

test("same-conversation requests serialize while another conversation can run", async () => {
  const f = fixture({ complete: false });
  const first = f.run(f.delivery());
  await f.started(1);
  const second = f.run(f.delivery());
  const other = f.run(f.delivery({ conversation: "other" }));
  await f.started(2);
  assert.equal(f.turns.length, 2);
  await f.turns[0].finish(); await first;
  await f.started(3);
  await f.turns[1].finish(); await other;
  await f.turns[2].finish(); await second;
  assert.equal(f.calls.filter((x) => x.method === "thread/resume").length, 0);
});

test("owner interruption stops the process, finishes the run, and does not post an error", async () => {
  const f = fixture({ complete: false });
  let stop;
  const running = f.run(f.delivery({ interruptible: (callback) => { stop = callback; } }));
  await f.started(1);
  assert.equal(f.runtime.state({ key: "agent" }, { channelId: "channel" }), "active");
  await stop(); await running;
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.replies.length, 0);
  assert.equal(f.calls.filter((x) => x.method === "turn/interrupt").length, 1);
  assert.equal(f.calls.filter((x) => x.method === "thread/backgroundTerminals/clean").length, 1);
  assert.equal(f.runtime.state({ key: "agent" }, { channelId: "channel" }), "idle");
});

test("interruption reports cleanup failure rather than claiming all commands stopped", async () => {
  const f = fixture({ complete: false, fail: "thread/backgroundTerminals/clean" });
  let stop;
  const running = f.run(f.delivery({ interruptible: (callback) => { stop = callback; } }));
  const rejected = assert.rejects(running, /Fixture failure/);
  await f.started(1);
  await assert.rejects(stop(), /Fixture failure/);
  await rejected;
  assert.equal(f.processes[0].ended, true);
  assert.match(f.replies[0].text, /cleanup needs attention/);
});

test("queued work is rechecked for eligibility before starting", async (t) => {
  const f = fixture({ complete: false });
  t.after(() => f.runtime.dispose());
  const first = f.run(f.delivery());
  await f.started(1);
  const wake = guardedDelivery(f);
  let second;
  await f.runtime.run({ ...wake.delivery, workingUntil(pending) { second = pending; } });
  assert.equal(f.runtime.jobs.size, 2);
  wake.invalidate();
  await f.turns[0].finish(); await first; await second;
  assert.equal(f.processes.length, 1);
  assert.equal(f.turns.length, 1);
  assert.deepEqual(wake.events, ["ignored"]);
});

test("retiring an agent cancels active and queued work and revokes the bridge", async () => {
  const f = fixture({ complete: false });
  const first = f.run(f.delivery());
  await f.started(1);
  const second = f.run(f.delivery());
  // Admission is asynchronous; let it register the queued job before retiring.
  await Promise.resolve(); await Promise.resolve();
  await f.runtime.retire("agent");
  await Promise.all([first, second]);
  assert.equal(f.turns.length, 1);
  await assert.rejects(f.bridges[0].handler({ method: "tools/list" }), /no active Codex turn/);
});

test("New session clears a saved binding; a workspace change cannot silently reuse it", async () => {
  const f = fixture();
  await f.run(f.delivery());
  await assert.rejects(f.run(f.delivery({ config: settings({ workspace: "/other" }) })), /workspace changed/);
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.bridges[0].closeCount, 1);
  await f.runtime.control({ key: "agent" }, { channelId: "channel" }, "new");
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.runtime.store.read(f.runtime.store.key("agent", "channel")), undefined);
  await f.run(f.delivery({ config: settings({ workspace: "/other" }) }));
  assert.equal(f.calls.filter((x) => x.method === "thread/start").length, 2);
  assert.equal(Object.hasOwn(f.turns[1].message.params, "additionalContext"), false);
});

test("unadmitted requests and protected agents cannot launch Codex", async () => {
  const f = fixture(); let ignored = false;
  await f.run(f.delivery({ ignore: true, ignored() { ignored = true; } }));
  assert.equal(ignored, true);
  await assert.rejects(f.run(f.delivery({ agent: { key: "protected", protection: {} } })), /protected agents/);
  assert.equal(f.processes.length, 0);
});

test("bridge loss fails the run instead of silently reporting success", async () => {
  const f = fixture({ complete: false });
  const running = f.run(f.delivery());
  await f.started(1);
  await f.bridges[0].close();
  await assert.rejects(running, /The Buzz tool bridge closed/);
  assert.match(f.replies[0].text, /The Buzz tool bridge closed/);
  assert.equal(f.replies[0].options.notifyOwner, true);
});

test("bridge loss releases the conversation even with an admitted read outstanding", { timeout: 2000 }, async () => {
  const f = fixture({ complete: false });
  const result = deferred(), entered = deferred();
  f.kit.tools = () => withToolCatalog(async () => { entered.resolve(); return result.promise; });
  const running = assert.rejects(f.run(f.delivery()), /The Buzz tool bridge closed/);
  await f.started(1);
  const call = f.bridges[0].handler({ method: "tools/call", params: { name: "read", arguments: {} } });
  await entered.promise;
  try {
    await f.bridges[0].close();
    await running;
    await f.runtime.control({ key: "agent" }, { channelId: "channel" }, "interrupt");
    assert.equal(f.processes[0].ended, true);
    assert.equal(f.runtime.jobs.size, 0);
  } finally { result.resolve({ result: { content: [] } }); }
  await call;
});

for (const action of ["Stop", "host Stop", "retire", "dispose"]) {
  test(`${action} releases a failed turn while Buzz is still publishing its final send`, { timeout: 2000 }, async () => {
    const f = fixture({ complete: false });
    const result = deferred(), entered = deferred();
    f.kit.tools = () => withToolCatalog(async () => { entered.resolve(); return result.promise; });
    let stop;
    const running = f.run(f.delivery({ interruptible: (callback) => { stop = callback; } }));
    await f.started(1);
    const call = f.bridges[0].handler({ method: "tools/call", params: { name: "send", arguments: { final: true } } });
    await entered.promise;
    try {
      await f.bridges[0].close();
      await f.processes[0].exited;
      if (action === "Stop") await f.runtime.control({ key: "agent" }, { channelId: "channel" }, "interrupt");
      if (action === "host Stop") await stop();
      if (action === "retire") await f.runtime.retire("agent");
      if (action === "dispose") await f.runtime.dispose();
      await running;
      assert.equal(f.runtime.jobs.size, 0);
      assert.deepEqual(f.replies, []);
    } finally { result.resolve({ result: { content: [] } }); }
    await call;
    assert.deepEqual(f.replies, []);
  });
}

for (const published of [true, false]) {
  test(`bridge loss waits for the admitted final send when it ${published ? "publishes" : "fails"}`, async () => {
    const f = fixture({ complete: false });
    const result = deferred(), entered = deferred();
    f.kit.tools = () => withToolCatalog(async () => { entered.resolve(); return result.promise; });
    const running = assert.rejects(f.run(f.delivery()), /The Buzz tool bridge closed/);
    await f.started(1);
    const call = f.bridges[0].handler({ method: "tools/call",
      params: { name: "send", arguments: { final: true } } });
    await entered.promise;
    await f.bridges[0].close();
    await f.processes[0].exited;
    assert.deepEqual(f.replies, []);
    result.resolve({ result: { isError: !published } });
    await Promise.all([running, call]);
    assert.equal(f.replies.length, published ? 0 : 1);
    assert.equal(f.runtime.idle.size, 0);
  });
}

test("a process crash fails the active turn, reports it and closes the bridge", async () => {
  const f = fixture({ complete: false });
  const running = f.run(f.delivery());
  const rejected = assert.rejects(running, /Codex exited/);
  await f.started(1);
  await f.processes[0].end();
  await rejected;
  assert.equal(f.replies[0].options.notifyOwner, true);
  assert.match(f.replies[0].text, /Codex exited/);
  assert.equal(f.bridges[0].closeCount, 1);
  assert.equal(f.runtime.state({ key: "agent" }, { channelId: "channel" }), "idle");
});

test("Stop while the native process is starting kills it before starting a thread", async () => {
  const f = fixture();
  const entered = deferred(), release = deferred();
  const spawn = f.host.spawn;
  f.host.spawn = async (...args) => {
    const process = await spawn(...args);
    entered.resolve();
    await release.promise;
    return process;
  };
  let stop;
  const running = f.run(f.delivery({ interruptible: (callback) => { stop = callback; } }));
  await entered.promise;
  const stopped = stop();
  release.resolve();
  await stopped;
  await running;
  assert.equal(f.processes[0].ended, true);
  assert.equal(f.calls.some((call) => call.method === "thread/start"), false);
  assert.equal(f.replies.length, 0);
  assert.equal(f.bridges[0].closeCount, 1);
});

test("corrupt session data requires explicit recovery rather than losing conversation state", () => {
  const storage = new MemoryStorage();
  const store = new SessionStore(storage);
  const key = store.key("agent/a", "channel/b");
  assert.notEqual(key, store.key("agent", "a/channel/b"));
  storage.setItem(key, "invalid");
  assert.throws(() => store.read(key), /New session/);
});

test("synced settings replace only shared preferences and preserve local instructions and access", () => {
  const local = { ...settings({ instructions: "Saved instructions", workspace: "/local/workspace",
    sandbox: "read-only", model: "old-model", effort: "high", scope: "channel" }), localExtension: true };
  const merged = withSyncedSettings(local, { model: "synced-model", scope: "thread",
    instructions: "Do not import this", workspace: "/another-device", sandbox: "danger-full-access" });
  assert.deepEqual(merged, { ...local, model: "synced-model", effort: "", scope: "thread" });
  assert.deepEqual(withSyncedSettings(local, {}), { ...local, model: "", effort: "", scope: "thread" });
  assert.equal(local.model, "old-model");
});

test("transcript reads page turns and items in order without resuming a session or launching MCP", async () => {
  const f = fixture({ turnPages: [
    { data: [{ id: "new", status: "inProgress" }], nextCursor: "older" },
    { data: [{ id: "old", status: "completed" }], nextCursor: null },
  ], itemPages: {
    old: [{ data: [{ item: { id: "request", type: "userMessage", content: [{ type: "text", text: 'Framing\nRequest: "Show the result"' }] } }], nextCursor: null }],
    new: [
      { data: [{ item: { id: "command", type: "commandExecution", command: "pwd", status: "inProgress", aggregatedOutput: "/workspace" } }], nextCursor: "items2" },
      { data: [{ item: { id: "reply", type: "agentMessage", text: "Done" } }], nextCursor: null },
    ],
  } });
  const result = await readTranscript(f.host, { threadId: "saved-thread", cwd: "/workspace" });
  assert.deepEqual(result.turns.map((turn) => turn.id), ["old", "new"]);
  assert.deepEqual(result.turns[1].items.map((item) => item.id), ["command", "reply"]);
  assert.equal(result.turns[0].items[0].text, "Show the result");
  assert.match(result.turns[0].items[0].detail, /Framing/);
  assert.equal(result.turns[1].status, "inProgress");
  assert.equal(result.more, false);
  assert.equal(f.calls.find((call) => call.params?.cursor === "older").params.threadId, "saved-thread");
  assert.equal(f.calls.find((call) => call.params?.cursor === "items2").params.turnId, "new");
  assert.ok(f.calls.every((call) => ["initialize", "initialized", "thread/turns/list", "thread/items/list"].includes(call.method)));
  assert.equal(f.bridges.length, 0);
  assert.equal(f.processes[0].options.cwd, "/workspace");
  assert.equal(f.processes[0].ended, true);
});

test("transcript reads close on errors and cancellation and reject a repeated page", async () => {
  const failed = fixture({ fail: "thread/items/list", turnPages: [{ data: [{ id: "turn" }], nextCursor: null }] });
  await assert.rejects(readTranscript(failed.host, { threadId: "saved", cwd: "/workspace" }), /Fixture failure/);
  assert.equal(failed.processes[0].ended, true);
  const repeat = fixture({ turnPages: [
    { data: [{ id: "one" }], nextCursor: "same" }, { data: [{ id: "two" }], nextCursor: "same" },
  ] });
  await assert.rejects(readTranscript(repeat.host, { threadId: "saved", cwd: "/workspace" }), /repeated/);
  assert.equal(repeat.processes[0].ended, true);
  const controller = new AbortController(); controller.abort();
  const cancelled = fixture();
  await assert.rejects(readTranscript(cancelled.host, { threadId: "saved", cwd: "/workspace" }, controller.signal), /abort/i);
  assert.equal(cancelled.processes.length, 0);
});

test("transcript discovery stays within one agent and prefers the opened thread over channel fallback", () => {
  const storage = new MemoryStorage(), store = new SessionStore(storage);
  store.write(store.key("agent", "channel"), { threadId: "channel-session", cwd: "/workspace" });
  store.write(store.key("agent", "channel/root"), { threadId: "thread-session", cwd: "/workspace", label: "#channel", at: 10 });
  store.write(store.key("agent-other", "channel/root"), { threadId: "private-other", cwd: "/other" });
  storage.setItem(store.key("agent", "broken"), "invalid");
  const rows = store.list("agent");
  assert.equal(rows.length, 3);
  assert.equal(rows.some((row) => row.threadId === "private-other"), false);
  assert.equal(openedSession(rows, { channelId: "channel", rootId: "root" }).threadId, "thread-session");
  assert.equal(openedSession(rows, { channelId: "channel", rootId: "another" }).threadId, "channel-session");
  assert.equal(openedSession(rows, { channelId: "unrelated" }), undefined);
  assert.match(rows.find((row) => row.channelId === "broken").problem, /New session/);
});

const transcriptPanel = (props) => ({ type: "host-transcript", props, children: [] });

function pickerView(f, overrides = {}) {
  const backCalls = [];
  const view = settingsView(f, {
    Transcript: transcriptPanel,
    Subview: ({ children, ...props }) => view.react.createElement("host-subview", props, ...children),
    useOpenTranscript(conversation, _title, request, close) {
      const place = JSON.stringify([conversation?.channelId, conversation?.rootId]);
      const [shown, setShown] = view.react.useState();
      const offered = view.react.useRef();
      let active = shown?.place === place ? shown : undefined;
      const fresh = request && offered.current !== request.opening;
      if (fresh) {
        offered.current = request.opening;
        if (request.initial) {
          active = { place, row: request.initial, initial: true };
          setShown(active);
        }
      }
      view.react.useEffect(() => { if (fresh) request.done(); });
      return {
        open: active?.row,
        show: (row) => setShown({ place, row }),
        back: (options) => {
          backCalls.push(options);
          if (active?.initial && close && !options?.keepOwner) close();
          else setShown(undefined);
        },
      };
    },
    ...overrides,
  });
  const elements = () => view.all(view.renderedActivity);
  return {
    ...view, backCalls,
    render(props = {}) {
      view.activity({ agent: f.delivery().agent, ...props });
      return elements();
    },
    elements,
    subview: () => elements().find(({ type }) => type === "host-subview")?.props,
    panel: () => elements().find(({ type }) => type === "host-transcript")?.props,
    open(title) {
      const button = elements().find(({ props }) => props["aria-label"] === `View transcript: ${title}`);
      assert.ok(button, `Missing View transcript button for ${title}`);
      button.props.onClick();
    },
  };
}

const pickerTitles = (view, section) => view.all(section).filter(({ type }) => type === "button")
  .map(({ props }) => props["aria-label"]);
const pickerNames = (elements) => elements.filter(({ props }) => props.className === "text-label-sm" && props.title)
  .map(({ children }) => children[0]);

test("native Activity groups the current thread and recent conversations and opens a transcript with Back", async (t) => {
  const f = fixture({ turnPages: [{ data: [{ id: "turn", status: "completed" }] }] });
  const view = pickerView(f);
  t.after(() => view.dispose());
  const { store } = f.runtime;
  const now = new Date();
  const at = now.getTime();
  const clock = now.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  store.write(store.key("agent", "release/abcdefghijk"), { threadId: "thread-session", cwd: "/workspace", label: "#Release", at });
  store.write(store.key("agent", "release/otherroot"), { threadId: "other-thread", cwd: "/workspace", label: "#Release", at: at - 1 });
  store.write(store.key("agent", "11223344-channel"), { threadId: "recent-session", cwd: "/workspace" });
  store.write(store.key("other-agent", "private"), { threadId: "private-session", cwd: "/workspace" });
  const openConversation = () => {};
  let offers = 0;
  const props = { conversation: { channelId: "release", rootId: "abcdefghijk" }, openConversation };
  const elements = view.render(props);
  assert.equal(elements.some(({ type }) => type === "select"), false);
  assert.deepEqual(elements.filter(({ type }) => type === "h3").map(({ children }) => children[0]),
    ["This thread", "Recent conversations"]);
  const [current, recent] = elements.filter(({ type }) => type === "section");
  assert.deepEqual(pickerTitles(view, current), ["View transcript: #Release · Thread abcdefgh"]);
  assert.deepEqual(pickerTitles(view, recent), ["View transcript: #Release · Thread otherroo", "View transcript: 11223344 · Channel"]);
  assert.ok(view.all(current).some(({ children }) => children.includes(`Last active ${clock}`)));
  assert.ok(view.all(recent).some(({ children }) => children.includes("Channel · Idle")));
  assert.equal(view.subview(), undefined);

  view.open("11223344 · Channel");
  view.render(props);
  assert.equal(view.subview().title, "11223344 · Channel");
  assert.equal(view.subview().backLabel, "Back to profile");
  assert.equal(view.panel().openConversation, openConversation);
  assert.match(view.panel().readKey, /recent-session$/);
  assert.equal((await view.panel().read(new AbortController().signal)).turns[0].sessionId, "recent-session");
  assert.match(view.panel().notes({ more: true }).children[0], /Earlier turns remain in Codex’s session history/);
  view.subview().onBack();
  view.render(props);
  assert.equal(view.subview(), undefined);

  let closed = 0;
  view.render({ ...props, initialTranscript: { opening: 1, done: () => { offers++; } }, close: () => { closed++; } });
  view.runEffects();
  assert.equal(offers, 1);
  assert.equal(view.subview().title, "#Release · Thread abcdefgh");
  view.subview().onBack();
  assert.equal(closed, 1);
});

test("native Activity shows both matching scopes on an ambiguous opening and steps back while retaining the profile", (t) => {
  const f = fixture(), view = pickerView(f);
  t.after(() => view.dispose());
  const { store } = f.runtime;
  const saved = { threadId: "channel-session", cwd: "/workspace", label: "#Release" };
  const threadKey = store.key("agent", "release/abcdefghijk");
  const thread = { ...saved, threadId: "thread-session" };
  store.write(store.key("agent", "release"), saved);
  store.write(threadKey, thread);
  let offers = 0, closed = 0;
  const props = { conversation: { channelId: "release", rootId: "abcdefghijk" }, close: () => { closed++; } };
  const request = (opening) => ({ ...props, initialTranscript: { opening, done: () => { offers++; } } });
  const elements = view.render(request(1));
  view.runEffects();
  assert.equal(offers, 1);
  assert.equal(view.subview(), undefined);
  const current = elements.find(({ type }) => type === "section");
  assert.deepEqual(pickerTitles(view, current), ["View transcript: #Release · Channel", "View transcript: #Release · Thread abcdefgh"]);
  assert.ok(view.all(current).some(({ children }) => children.includes("Thread abcdefgh · Idle")));

  store.remove(threadKey);
  view.render(request(2));
  view.runEffects();
  assert.match(view.panel().readKey, /channel-session$/);
  store.write(threadKey, thread);
  view.render(request(3));
  assert.equal(view.subview(), undefined);
  view.runEffects();
  assert.equal(offers, 3);
  assert.deepEqual(view.backCalls, [{ keepOwner: true }]);
  view.render(props);
  assert.equal(view.subview(), undefined);
  assert.equal(closed, 0);
  view.open("#Release · Thread abcdefgh");
  view.render(props);
  assert.match(view.panel().readKey, /thread-session$/);
});

test("native Activity disambiguates multiple DMs in the picker and includes their IDs in transcript titles", (t) => {
  const f = fixture(), view = pickerView(f);
  t.after(() => view.dispose());
  const { store } = f.runtime;
  const saved = { threadId: "first-dm", cwd: "/workspace", label: "DM" };
  const key = store.key("agent", "aabbccdd-dm");
  store.write(key, saved);
  const profile = view.render();
  assert.deepEqual(profile.filter(({ type }) => type === "h3").map(({ children }) => children[0]), ["Recent conversations"]);
  assert.deepEqual(pickerNames(profile), ["DM"]);
  const props = { conversation: { channelId: "aabbccdd-dm", rootId: "unmatched-thread" } };
  assert.ok(view.render(props).some(({ type, children }) => type === "h3" && children.includes("This channel")));
  view.open("DM · Channel · aabbccdd");
  view.render(props);
  assert.equal(view.subview().title, "DM · Channel · aabbccdd");
  store.write(store.key("agent", "eeff0011-dm"), { ...saved, threadId: "second-dm" });
  assert.deepEqual(pickerNames(view.render(props)), ["DM · aabbccdd", "DM · eeff0011"]);
});

test("native Activity updates the mounted transcript title when a turn saves a new conversation label", async (t) => {
  const f = fixture(), view = pickerView(f);
  t.after(() => view.dispose());
  const { store } = f.runtime;
  const key = store.key("agent", "channel");
  store.write(key, { threadId: "saved-session", cwd: "/workspace", label: "#Old name" });
  view.render({ conversation: { channelId: "channel" } });
  view.runEffects();
  view.open("#Old name · Channel");
  await Promise.resolve();
  assert.equal(view.subview().title, "#Old name · Channel");
  const { readKey } = view.panel();

  let finished;
  await view.run(f.delivery({ where: "#New name", config: settings({ workspace: "/workspace" }),
    workingUntil: (pending) => { finished = pending; } }));
  await finished;
  assert.equal(store.read(key).label, "#New name");
  assert.deepEqual(pickerNames(view.elements()), ["#New name"]);
  assert.equal(view.subview().title, "#New name · Channel");
  assert.equal(view.panel().readKey, readKey);
});

test("native Activity starts at the second agent’s picker when switching agents in the same conversation", async (t) => {
  const f = fixture(), view = pickerView(f);
  t.after(() => view.dispose());
  const { store } = f.runtime;
  store.write(store.key("agent", "channel"), { threadId: "first-session", cwd: "/workspace", label: "#First" });
  store.write(store.key("other-agent", "channel"), { threadId: "second-session", cwd: "/workspace", label: "#Second" });
  const props = { conversation: { channelId: "channel" } };
  view.render(props);
  view.open("#First · Channel");
  await Promise.resolve();
  assert.equal(view.subview().title, "#First · Channel");

  const second = view.render({ ...props, agent: { ...f.delivery().agent, key: "other-agent" } });
  assert.deepEqual(pickerNames(second), ["#Second"]);
  assert.equal(view.subview(), undefined);
  assert.equal(view.panel(), undefined);
  view.open("#Second · Channel");
  await Promise.resolve();
  assert.match(view.panel().readKey, /second-session$/);
});

test("native Activity reports corrupt and cleared sessions and hides protected-agent transcripts", async (t) => {
  const f = fixture(), view = pickerView(f);
  t.after(() => view.dispose());
  const agent = f.delivery().agent;
  const { store } = f.runtime;
  const key = store.key(agent.key, "broken-session");
  f.storage.setItem(key, "invalid JSON");
  const conversation = { channelId: "broken-session" };
  const props = { agent, conversation };
  view.render(props);
  view.runEffects();
  view.open("broken-s · Channel");
  await Promise.resolve();
  assert.match(view.panel().readKey, /invalid$/);
  await assert.rejects(view.panel().read(new AbortController().signal), /Saved session is invalid\. Use New session to reset it\./);

  await view.control(agent, conversation, "new");
  const cleared = view.elements();
  assert.equal(f.storage.getItem(key), null);
  assert.equal(view.subview().title, "broken-s · Channel");
  assert.equal(view.panel(), undefined);
  assert.ok(cleared.some(({ props, children }) => props.role === "status" && children.includes("This Codex session is no longer saved.")));
  assert.ok(cleared.some(({ children }) => typeof children[0] === "string" &&
    children[0].startsWith("No Codex session is saved for this conversation yet.")));

  store.write(key, { threadId: "private-session", cwd: "/workspace" });
  const protectedElements = view.render({ ...props, agent: { ...agent, protection: {} } });
  assert.ok(protectedElements.some(({ children }) => children.includes("This plugin cannot read protected-agent transcripts.")));
  assert.equal(view.subview(), undefined);
  assert.equal(view.panel(), undefined);
  assert.equal(protectedElements.some(({ type }) => type === "button"), false);
  assert.equal(f.processes.length, 0);
});

for (const missing of ["Subview", "useOpenTranscript", "Transcript"]) {
  test(`Activity keeps the conversation dropdown when the host omits ${missing}`, (t) => {
    const f = fixture(), view = pickerView(f, { [missing]: undefined });
    t.after(() => view.dispose());
    const { store } = f.runtime;
    store.write(store.key("agent", "channel"), { threadId: "saved-session", cwd: "/workspace" });
    const openConversation = () => {};
    const elements = view.render({ openConversation });
    assert.ok(elements.some(({ type, props }) => type === "select" && props["aria-label"] === "Transcript conversation"));
    assert.equal(view.subview(), undefined);
    if (missing === "Transcript") {
      assert.equal(view.panel(), undefined);
      assert.ok(elements.some(({ props }) => props["aria-label"] === "Refresh transcript"));
    } else {
      assert.match(view.panel().readKey, /saved-session$/);
      assert.equal(view.panel().openConversation, openConversation);
    }
  });
}

function editDetail(...changes) {
  return transcriptItem({ type: "fileChange", changes }).detail;
}

test("fileChange treats added patch text as literal file contents", () => {
  const header = "diff --git a/x.patch b/x.patch\nnew file mode 100644";
  const files = header + "\n--- /dev/null\n+++ b/x.patch";
  assert.equal(editDetail({ path: "x.patch", kind: "add", diff: "" }), header);
  assert.equal(editDetail({ path: "x.patch", kind: "add", diff: "\n" }), files + "\n@@ -0,0 +1,1 @@\n+");
  assert.equal(editDetail({ path: "x.patch", kind: { type: "add" }, diff: "--- a/x\n+++ b/x\n@@ -1 +1 @@\n\n" }),
    files + "\n@@ -0,0 +1,4 @@\n+--- a/x\n++++ b/x\n+@@ -1 +1 @@\n+");
});

test("fileChange distinguishes empty deletions from removed lines", () => {
  const header = "diff --git a/x b/x\ndeleted file mode 100644";
  assert.equal(editDetail({ path: "x", kind: { type: "delete" }, diff: "" }), header);
  assert.equal(editDetail({ path: "x", kind: "delete", diff: "old\n\n" }),
    header + "\n--- a/x\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-old\n-");
});

test("fileChange preserves update headers and header-like changes inside hunks", () => {
  const body = "@@ -1 +1 @@\n--- old\n+++ new";
  const pair = "--- a/x\n+++ b/x\n" + body;
  const patch = "diff --git a/x b/x\n" + pair;
  for (const diff of [body, pair, patch]) {
    assert.equal(editDetail({ path: "x", kind: "update", diff: diff + "\n" }), patch);
  }
  assert.equal(editDetail({ path: "x", diff: body }), patch);
});

test("fileChange fallback joins mixed edits and replaces trailing move notices", () => {
  const kind = { type: "update", move_path: "new" };
  assert.equal(editDetail(
    { path: "a", kind: "add", diff: "one" },
    { path: "b", kind: { type: "delete" }, diff: "two\n" },
    { path: "old", kind, diff: "Moved to: new\n" },
    { path: "c", kind: { ...kind, move_path: "d" }, diff: "@@ -1 +1 @@\n-before\n+after\n\nMoved to: d" },
  ), [
    "diff --git a/a b/a", "new file mode 100644", "--- /dev/null", "+++ b/a", "@@ -0,0 +1,1 @@", "+one",
    "diff --git a/b b/b", "deleted file mode 100644", "--- a/b", "+++ /dev/null", "@@ -1,1 +0,0 @@", "-two",
    "diff --git a/old b/new", "rename from old", "rename to new",
    "diff --git a/c b/d", "--- a/c", "+++ b/d", "@@ -1 +1 @@", "-before", "+after",
  ].join("\n"));
});

test("fileChange ignores invalid entries and preserves unrecognized diff text", () => {
  for (const changes of [undefined, null, {}, []]) {
    assert.equal(transcriptItem({ type: "fileChange", changes }).detail, "");
  }
  assert.equal(editDetail(null, false, {}, { kind: "add", diff: "x" }, { path: "", kind: "delete", diff: "y" },
    { path: "x", diff: "plain\n" }, { diff: "unknown" }), "plain\nunknown");
});

test("Activity uses the host viewer for saved sessions and maps focus, timing and posted replies", async (t) => {
  const eventId = "a".repeat(64), author = "b".repeat(64), root = "c".repeat(64);
  const sent = "d".repeat(64), steer = "e".repeat(64), earlier = "f".repeat(64);
  const prompt = (id, body) => ({ item: { id, type: "userMessage", content: [{ type: "text", text: body }] } });
  const request = `<thread-context>\n${JSON.stringify({ messages: [{ id: earlier }] })}\n</thread-context>
<context>
Thread root: ${root}
</context>
<buzz-event>
${JSON.stringify({ id: eventId, pubkey: author, display_name: "Owner", content: "Exact content" })}
Request: "Show the result"
</buzz-event>`;
  const buzzCall = (id, tool, fields) => ({ item: { id, server: BRIDGE_NAME, type: "mcpToolCall", tool,
    arguments: { text: "Published" }, status: "completed", result: { content: [{ type: "text", text: `sent ${sent}\nwarning` }] }, ...fields } });
  const f = fixture({ turnPages: [{ data: [
    { id: "new-turn", startedAt: 5, completedAt: 7, status: "completed" },
    { id: "old-turn", completedAt: 3, status: "interrupted" },
  ] }], itemPages: {
    "new-turn": [{ data: [
      prompt("request", request),
      prompt("follow-up", `<new-message-arrived-while-you-were-working>\n${JSON.stringify({ id: steer, content: "Follow-up" })}\n</new-message-arrived-while-you-were-working>`),
      { item: { id: "thought", type: "reasoning", summary: ["Summary"], content: ["Raw reasoning"] } },
      { item: { id: "command", type: "commandExecution", command: "/bin/zsh -lc 'pwd'", durationMs: 70 },
        startedAtMs: 5100, completedAtMs: 5180 },
      { item: { id: "edit", type: "fileChange", changes: [
        { path: "/workspace/file", kind: { type: "add" }, diff: "first\n" },
        null, 42, { path: "", kind: "delete", diff: "ignored" },
        { path: "/workspace/another file", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+second" },
      ] } },
      buzzCall("posted", "reply_in_subthread"),
      buzzCall("failed", "send", { error: { message: "Failed to post" } }),
      buzzCall("external", "send", { server: "external" }),
      { item: { id: "read", type: "mcpToolCall", server: BRIDGE_NAME, tool: "channel_get", durationMs: 10 },
        completedAtMs: 6900 },
      { item: { id: "answer", type: "agentMessage", text: "Local response" } },
    ] }],
  } });
  const view = settingsView(f, { Transcript: transcriptPanel });
  t.after(() => view.dispose());
  const { store } = f.runtime;
  store.write(store.key("agent", "channel"), { threadId: "channel-session", cwd: "/workspace" });
  store.write(store.key("agent", `channel/${root}`), { threadId: "thread-session", cwd: "/workspace" });
  const agent = f.delivery().agent;
  const activity = (props) => view.all(view.activity({ agent, conversation: { channelId: "channel", rootId: root }, ...props }));
  let elements = activity();
  const panel = elements.find(({ type }) => type === "host-transcript").props;
  assert.match(panel.readKey, /thread-session$/);
  assert.equal(panel.working, false);
  assert.equal(elements.some(({ props }) => props["aria-label"] === "Refresh transcript"), false);
  view.runEffects();
  assert.equal(f.processes.length, 0, "the host owns transcript scheduling when its viewer is available");
  const signal = new AbortController().signal;
  const { turns, more } = await panel.read(signal);
  assert.deepEqual(f.processes[0].options.secrets, ["agent-env"]);
  assert.equal(f.processes[0].options.envAgent, agent.pubkey);
  assert.equal(more, false);
  const [old, latest] = turns;
  assert.equal(old.newSession, true);
  assert.equal(old.outcome, "stopped");
  assert.equal(old.startedAt, 0);
  assert.equal(old.endedAt, undefined);
  assert.equal(latest.turnId, "new-turn");
  assert.equal(latest.sessionId, "thread-session");
  assert.equal(latest.threadRootId, root);
  assert.equal(latest.startedAt, 5000);
  assert.equal(latest.endedAt, 7000);
  assert.equal(latest.outcome, "ended");
  assert.deepEqual(latest.triggeringEventIds, [eventId, steer]);
  const [first, follow, thought, command, edit, posted, failed, external, read, answer] = latest.items;
  assert.deepEqual({ ...first, sections: first.sections.map(({ tag }) => tag) }, {
    id: "request", at: 0, type: "prompt", text: "Show the result", author: "Owner", authorPubkey: author,
    sections: ["thread-context", "context", "buzz-event"], steer: false,
  });
  assert.equal(follow.steer, true);
  assert.equal(follow.text, "Follow-up");
  assert.deepEqual(thought, { id: "thought", at: 0, type: "thought", text: "Summary" });
  assert.equal(command.title, "pwd");
  assert.equal(command.kind, "execute");
  assert.equal(command.at, 5100);
  assert.equal(command.completedAt, 5180);
  assert.deepEqual(edit.paths, ["/workspace/file", "/workspace/another file"]);
  assert.equal(edit.kind, "edit");
  assert.equal(edit.output, [
    "diff --git a//workspace/file b//workspace/file", "new file mode 100644",
    "--- /dev/null", "+++ b//workspace/file", "@@ -0,0 +1,1 @@", "+first",
    "diff --git a//workspace/another file b//workspace/another file",
    "--- a//workspace/another file", "+++ b//workspace/another file", "@@ -1 +1 @@", "-old", "+second",
  ].join("\n"));
  assert.deepEqual(posted, { id: "posted", at: 0, type: "message", text: "Published", posted: true, messageId: sent });
  assert.equal(failed.type, "tool");
  assert.equal(failed.status, "failed");
  assert.equal(external.type, "tool");
  assert.equal(read.title, "Buzz · channel get");
  assert.equal(read.at, 0);
  assert.equal(read.completedAt, undefined);
  assert.equal(answer.posted, undefined);
  const repeated = await panel.read(signal);
  assert.equal(repeated.turns[0], old);
  assert.equal(repeated.turns[1], latest);
  const select = elements.find(({ type }) => type === "select");
  select.props.onChange({ target: { value: store.key("agent", "channel") } });
  assert.match(activity().find(({ type }) => type === "host-transcript").props.readKey, /channel-session$/);
  let opened = false;
  elements = activity({ initialTranscript: { opening: 1, done() { opened = true; } } });
  assert.match(elements.find(({ type }) => type === "host-transcript").props.readKey, /thread-session$/);
  view.runEffects();
  assert.equal(opened, true);
  assert.equal(activity({ agent: { ...agent, protection: {} } }).some(({ type }) => type === "host-transcript"), false);
  assert.equal(f.processes.length, 2);
});

test("Activity refreshes the host transcript during work by reading only the held tail and newer turns", async (t) => {
  const past = [
    { id: "with-end", status: "interrupted", completedAt: 6, durationMs: 250 },
    { id: "with-start", status: "interrupted", startedAt: 3, durationMs: 1500 },
    { id: "untimed", status: "interrupted", startedAt: 1 },
  ];
  const page = { data: [{ id: "turn-1", status: "interrupted" }, ...past] };
  let completed = false;
  const f = fixture({ complete: false, turnPages: [page], itemPages: {
    "turn-1": () => ({ data: [{ item: { id: "command", type: "commandExecution",
      status: completed ? "completed" : "inProgress", aggregatedOutput: completed ? "/workspace" : "",
      durationMs: completed ? 50 : null }, startedAtMs: 100 }] }),
  } });
  const view = pickerView(f);
  t.after(() => view.dispose());
  const accepted = deferred();
  let activity;
  const delivery = f.delivery({ acknowledged: accepted.resolve, workingUntil: (promise) => { activity = promise; } });
  await view.run(delivery);
  await accepted.promise;
  const panel = () => {
    view.render({ agent: delivery.agent, conversation: { channelId: "channel" } });
    return view.panel();
  };
  const elements = view.render({ agent: delivery.agent, conversation: { channelId: "channel" } });
  assert.ok(elements.some(({ children }) => typeof children[0] === "string" && children[0].startsWith("Working · Last active ")));
  view.open("channel · Channel");
  const signal = new AbortController().signal;
  const live = panel(), { turns } = await live.read(signal);
  const [untimed, withStart, withEnd, current] = turns;
  assert.equal(live.working, true);
  assert.equal(untimed.outcome, "stopped");
  assert.equal(untimed.endedAt, undefined);
  assert.equal(withStart.outcome, "stopped");
  assert.equal(withStart.endedAt, 4500);
  assert.equal(withEnd.outcome, "stopped");
  assert.equal(withEnd.startedAt, 5750);
  assert.equal(withEnd.endedAt, 6000);
  assert.equal(current.outcome, undefined, "the persisted interruption is overlaid while the turn is owned");
  assert.equal(current.items[0].status, "in_progress");
  assert.equal(current.items[0].completedAt, undefined);
  assert.equal(await live.readLatest(signal, []), undefined);
  let callIndex = f.calls.length;
  const same = await live.readLatest(signal, turns);
  assert.equal(same[0], current);
  assert.deepEqual(f.calls.slice(callIndex).filter(({ method }) => method === "thread/items/list")
    .map(({ params }) => params.turnId), ["turn-1"]);
  const before = JSON.stringify(turns);
  completed = true;
  const changed = await live.readLatest(signal, turns);
  assert.equal(changed[0].turnId, current.turnId);
  assert.equal(changed[0].items[0].output, "/workspace");
  assert.equal(changed[0].items[0].completedAt, 150);
  assert.equal(JSON.stringify(turns), before);
  assert.equal(f.processes[0].ended, false);
  await f.turns[0].finish();
  await activity;
  assert.equal(panel().working, false);
  page.data = [{ id: "newer", status: "completed" }, { id: "turn-1", status: "completed" }, ...past];
  callIndex = f.calls.length;
  const appended = await panel().readLatest(signal, turns);
  assert.deepEqual(appended.map(({ turnId }) => turnId), ["turn-1", "newer"]);
  assert.equal(appended[0].outcome, "ended");
  assert.deepEqual(f.calls.slice(callIndex).filter(({ method }) => method === "thread/items/list")
    .map(({ params }) => params.turnId), ["newer", "turn-1"]);
  const full = [...Array.from({ length: 19 }, (_, index) => ({ turnId: `older-${index}` })), current];
  assert.equal(await panel().readLatest(signal, full), undefined, "a new turn at the cap requires a full refresh");
  page.data = [{ id: "replaced", status: "completed" }];
  callIndex = f.calls.length;
  assert.equal(await panel().readLatest(signal, turns), undefined);
  assert.equal(f.calls.slice(callIndex).some(({ method }) => method === "thread/items/list"), false);
});

test("Activity renders saved turns and Refresh through the Desktop 1.0.6 fallback", async (t) => {
  const f = fixture({ turnPages: [{ data: [{ id: "saved-turn", status: "completed" }] }], itemPages: {
    "saved-turn": [{ data: [{ item: { id: "answer", type: "agentMessage", text: "Saved reply" } }] }],
  } });
  const { store } = f.runtime;
  store.write(store.key("agent", "channel"), { threadId: "saved-session", cwd: "/workspace" });
  const view = settingsView(f);
  t.after(() => view.dispose());
  const agent = f.delivery().agent;
  const render = (props = {}) => view.all(view.activity({ agent, ...props }));
  assert.ok(render().find(({ props }) => props["aria-label"] === "Refresh transcript"));
  view.runEffects();
  await new Promise((resolve) => setImmediate(resolve));
  const elements = render();
  assert.ok(elements.some(({ props }) => props["aria-label"] === "Turn Completed"));
  assert.ok(elements.some(({ children }) => children.includes("Saved reply")));
  const refresh = elements.find(({ props }) => props["aria-label"] === "Refresh transcript");
  refresh.props.onClick();
  render();
  view.runEffects();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.processes.length, 2);
  assert.ok(f.processes.every(({ ended }) => ended));
  assert.equal(render({ agent: { ...agent, protection: {} } }).some(({ type }) => type === "section"), false);
});

test("an accepted live session notifies the transcript before its turn finishes", async () => {
  const f = fixture({ complete: false }), accepted = deferred();
  const snapshots = [];
  const unsubscribe = f.runtime.subscribe(() => snapshots.push(f.runtime.store.list("agent")));
  const running = f.run(f.delivery({ acknowledged: () => accepted.resolve() }));
  await accepted.promise;
  assert.ok(snapshots.some((rows) => rows.some((row) => row.threadId === "thread-1")));
  assert.equal(f.runtime.state({ key: "agent" }, { channelId: "channel" }), "active");
  await f.turns[0].finish(); await running; unsubscribe();
  assert.equal(f.runtime.state({ key: "agent" }, { channelId: "channel" }), "idle");
});

test("live and completed transcript reads are disposable and closing one does not stop its agent", async () => {
  const page = { data: [{ id: "turn-1", status: "interrupted" }], nextCursor: null };
  const f = fixture({ complete: false, turnPages: [page, page] }), accepted = deferred();
  const running = f.run(f.delivery({ acknowledged: () => accepted.resolve() }));
  await accepted.promise;
  const saved = f.runtime.store.list("agent")[0], controller = new AbortController();
  const cancelled = f.runtime.transcript(saved, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, /abort/i);
  const live = await f.runtime.transcript(saved);
  assert.equal(live.turns[0].status, "inProgress");
  assert.equal(f.processes.length, 3);
  assert.equal(f.processes[0].ended, false);
  assert.ok(f.processes.slice(1).every((process) => process.ended));
  await f.turns[0].finish(); await running;
  await f.runtime.transcript(saved);
  assert.equal(f.processes.length, 4);
  assert.equal(f.processes[3].ended, true);
  assert.equal(f.bridges.length, 1);
});

test("oversized Activity pages retry from their cursor without closing the execution connection", async (t) => {
  smallHistoryFrames(t);
  const entries = Array.from({ length: 12 }, (_,index) => ({ item: {
    id: `item-${index}`, type: "agentMessage", text: "x".repeat(8192),
  } }));
  const f = fixture({ complete: false,
    turnPages: [{ data: [{ id: "turn-1", status: "interrupted", error: { message: "Persisted state" }, completedAt: 123 }], nextCursor: null }],
    itemPages: { "turn-1": ({ cursor, limit }) => {
      const offset = Number(cursor ?? 0), end = Math.min(offset + limit, entries.length);
      return { data: entries.slice(offset, end), nextCursor: end < entries.length ? String(end) : null };
    } },
  });
  const running = f.run(f.delivery());
  await f.started(1);
  const saved = f.runtime.store.list("agent")[0];
  const result = await f.runtime.transcript(saved);
  assert.deepEqual(result.turns[0].items.map((item) => item.id), entries.map(({ item }) => item.id));
  assert.equal(result.turns[0].status, "inProgress");
  assert.equal(result.turns[0].error, null);
  assert.equal(result.turns[0].completedAt, null);
  assert.deepEqual(f.calls.filter((call) => call.method === "thread/items/list").map((call) => call.params.limit), [10, 5, 5, 5]);
  assert.equal(f.processes[0].ended, false);
  assert.ok(f.processes.slice(1).every((process) => process.ended));
  assert.equal(f.replies.length, 0);
  await f.turns[0].finish(); await running;
});

test("an oversized single history item reports an Activity error and leaves the running turn alive", async (t) => {
  smallHistoryFrames(t);
  const f = fixture({ complete: false, turnPages: [{ data: [{ id: "turn-1" }], nextCursor: null }],
    itemPages: { "turn-1": () => ({ data: [{ item: { type: "agentMessage", text: "x".repeat(64 * 1024) } }], nextCursor: null }) },
  });
  const running = f.run(f.delivery());
  await f.started(1);
  await assert.rejects(f.runtime.transcript(f.runtime.store.list("agent")[0]), /frame limit/);
  assert.equal(f.processes[0].ended, false);
  assert.equal(f.replies.length, 0);
  assert.deepEqual(f.calls.filter((call) => call.method === "thread/items/list").map((call) => call.params.limit), [10, 5, 3, 2, 1]);
  assert.ok(f.processes.slice(1).every((process) => process.ended));
  await f.turns[0].finish(); await running;
});

test("history retries retain a noninitial cursor and cancellation during recovery opens no replacement", async (t) => {
  smallHistoryFrames(t);
  const entries = Array.from({ length: 10 }, (_, index) => ({ item: { id: `bulk-${index}`, type: "agentMessage", text: "x".repeat(8192) } }));
  const pages = { "turn-1": ({ cursor, limit }) => !cursor
    ? { data: [{ item: { id: "first", type: "agentMessage", text: "First page" } }], nextCursor: "0" }
    : { data: entries.slice(Number(cursor), Number(cursor) + limit), nextCursor: Number(cursor) + limit < entries.length ? String(Number(cursor) + limit) : null } };
  const options = { turnPages: [{ data: [{ id: "turn-1" }], nextCursor: null }], itemPages: pages };
  const f = fixture(options);
  const result = await readTranscript(f.host, { threadId: "saved", cwd: "/workspace" });
  assert.deepEqual(result.turns[0].items.map((item) => item.id), ["first", ...entries.map(({ item }) => item.id)]);
  assert.deepEqual(f.calls.filter((call) => call.method === "thread/items/list").map((call) => call.params.cursor), [undefined, "0", "0", "5"]);

  const cancelled = fixture(options), controller = new AbortController(), closing = deferred(), release = deferred();
  const spawn = cancelled.host.spawn;
  cancelled.host.spawn = async (...args) => {
    const process = await spawn(...args), end = process.end;
    process.end = async () => { closing.resolve(); await release.promise; await end(); };
    return process;
  };
  const reading = readTranscript(cancelled.host, { threadId: "saved", cwd: "/workspace" }, controller.signal);
  const rejected = assert.rejects(reading, /abort/i);
  await closing.promise;
  controller.abort(); release.resolve();
  await rejected;
  assert.equal(cancelled.processes.length, 1);
});

test("transcript formatting keeps tool outcomes and only explicit thinking summaries", () => {
  const thinking = transcriptItem({ type: "reasoning", summary: ["A short summary"], content: ["Raw reasoning must stay out"] });
  assert.equal(thinking.detail, "A short summary");
  assert.equal(JSON.stringify(thinking).includes("Raw reasoning"), false);
  assert.equal(transcriptItem({ type: "reasoning", summary: [], content: ["Raw reasoning"] }), undefined);
  assert.equal(transcriptItem({ type: "agentMessage", text: "  " }), undefined);
  const tool = transcriptItem({ type: "mcpToolCall", server: "fixture", tool: "read", status: "failed", arguments: { path: "/file" }, error: "Unavailable" });
  assert.equal(tool.title, "fixture · read");
  assert.equal(tool.status, "failed");
  assert.match(tool.detail, /Unavailable/);
  assert.equal(transcriptItem({ type: "newEvent" }).text, "Details for this activity are unavailable in this viewer.");
});

test("command presentation removes shell framing without changing the displayed command's quoting", () => {
  assert.equal(displayCommand("/bin/zsh -lc 'cat /workspace/file.txt'"), "cat /workspace/file.txt");
  assert.equal(displayCommand('/bin/zsh -lc "printf \\"hello\\" \\$VALUE"'), 'printf "hello" $VALUE');
  assert.equal(displayCommand("cat '/workspace/My File.txt'"), "cat '/workspace/My File.txt'");
  assert.equal(transcriptItem({ type: "commandExecution", command: "/bin/zsh -lc 'pwd'" }).format, "code");
});

test("transcript block formatting preserves fenced code and leaves HTML literal", () => {
  const source = '# Result\n\n- Open `/workspace/file.js`\n- **Check** the result\n\n```html\n<script>alert("literal")</script>\n```';
  const blocks = transcriptBlocks(source);
  assert.deepEqual(blocks.map((block) => block.type), ["heading", "list", "code"]);
  assert.equal(blocks[1].items.length, 2);
  assert.equal(blocks[2].language, "html");
  assert.equal(blocks[2].text, '<script>alert("literal")</script>');
  assert.equal(transcriptBlocks("<img src=x onerror=alert(1)>")[0].text, "<img src=x onerror=alert(1)>");
  assert.equal(transcriptBlocks('~~~js\nconst live = "unfinished";')[0].text, 'const live = "unfinished";');
});

test("inline formatting distinguishes code and paths from URLs and bounds unusually large markup", () => {
  const parts = transcriptInline('Use `x < y` in /workspace/file.js, then **check** ~/notes. See https://example.org/docs.');
  assert.deepEqual(parts.filter((part) => part.type === "code").map((part) => part.text), ["x < y", "/workspace/file.js", "~/notes"]);
  assert.equal(parts.find((part) => part.type === "strong").text, "check");
  assert.ok(parts.some((part) => part.type === "text" && part.text.includes("https://example.org/docs.")));
  const hostile = '[link](javascript:alert(1)) <img src="https://example.org/image" onerror="alert(1)">';
  assert.deepEqual(transcriptInline(hostile), [{ type: "text", text: hostile }]);
  const long = "`".repeat(100_001);
  assert.deepEqual(transcriptInline(long), [{ type: "text", text: long }]);
  assert.deepEqual(transcriptBlocks(long), [{ type: "plain", text: long }]);
});

test("the registered Settings tab exposes runtime fields and host management without identity fields", async () => {
  const f = fixture(), view = settingsView(f);
  try {
    assert.equal(view.tab.splitSettings, true, "Buzz otherwise puts the plugin form only in Identity");
    const tree = view.render({ agent: { config: settings() }, save: async () => {}, settingsSection: "runtime",
      settingsContent: { type: "aside", props: { id: "host-management" }, children: [] } });
    const controls = view.all(tree).filter((node) => ["input", "select", "textarea"].includes(node.type));
    assert.deepEqual(controls.map((node) => node.props.id), ["settings-view-workspace", "settings-view-scope", "settings-view-sandbox"]);
    const sessions = controls.find((node) => node.props["aria-label"] === "Sessions");
    assert.deepEqual(sessions.children.map((node) => node.props.value), ["thread", "channel"]);
    assert.ok(view.all(tree).some((node) => node.props.id === "host-management"));
    view.runEffects();
    assert.equal(f.processes.length, 0, "opening runtime settings must not query the model catalog");
  } finally { await view.dispose(); }
});

test("settings discovery scopes saved agents and excludes protected previews", async (t) => {
  const f = fixture({ modelPages: [{ data: [{ model: "test" }] }] });
  const view = settingsView(f);
  t.after(() => view.dispose());
  const agent = { ...f.delivery().agent, config: settings() };
  const settingsHost = { pendingSave: async () => {} };
  for (const props of [{ agent }, { agent, settingsHost }, { agent: { ...agent, protection: {} }, settingsHost }]) {
    view.remount({ ...props, settingsSection: "identity" });
    view.runEffects();
    await new Promise(setImmediate);
  }
  assert.deepEqual(f.processes.map((p) => p.options.envAgent), ["agent", undefined]);
  for (const { options } of f.processes) assert.deepEqual(options.secrets, ["agent-env"]);
});

test("Identity and creation retain their fields, and saving runtime scope preserves hidden settings", async () => {
  const f = fixture();
  const config = { ...settings({ instructions: "Saved instructions", model: "saved-model", effort: "high", sandbox: "read-only" }), extension: true };
  let saved;
  const identity = settingsView(f);
  try {
    const tree = identity.render({ agent: { config }, save: async () => {}, settingsSection: "identity" });
    assert.deepEqual(identity.all(tree).filter((node) => ["input", "select", "textarea"].includes(node.type)).map((node) => node.props.id),
      ["settings-view-model", "settings-view-effort", "settings-view-instructions"]);
  } finally { await identity.dispose(); }
  const creation = settingsView(f);
  try {
    const tree = creation.render({ config, onChange() {}, disabled: false }, true);
    assert.equal(creation.all(tree).filter((node) => ["input", "select", "textarea"].includes(node.type)).length, 6);
  } finally { await creation.dispose(); }
  const runtime = settingsView(f);
  try {
    const props = { agent: { config }, save: async (value) => { saved = value; }, settingsSection: "runtime" };
    let tree = runtime.render(props);
    runtime.all(tree).find((node) => node.props["aria-label"] === "Sessions").props.onChange({ target: { value: "channel" } });
    tree = runtime.render(props);
    await runtime.all(tree).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
    assert.deepEqual(saved, { ...config, scope: "channel" });
  } finally { await runtime.dispose(); }
});

test("an unsaved Sessions choice survives Identity/Settings remounts and stays isolated until discarded", async () => {
  const f = fixture(), view = settingsView(f);
  const config = settings();
  const props = { agent: { key: "first", config }, save: async () => {}, settingsSection: "runtime" };
  const sessions = (tree) => view.all(tree).find((node) => node.props["aria-label"] === "Sessions");
  try {
    sessions(view.render(props)).props.onChange({ target: { value: "channel" } });
    view.remount({ ...props, settingsSection: "identity" });
    assert.equal(sessions(view.remount(props)).props.value, "channel");
    assert.equal(sessions(view.remount({ ...props, agent: { key: "other", config } })).props.value, "thread");
    let tree = view.remount(props);
    assert.equal(sessions(tree).props.value, "channel");
    view.all(tree).find((node) => node.type === "button" && node.children[0]?.children?.[0] === "Discard changes").props.onClick();
    tree = view.render(props);
    assert.equal(sessions(tree).props.value, "thread");
  } finally { await view.dispose(); }
});

test("harness retirement forgets only that agent's draft before re-entry and Save", async () => {
  const f = fixture(), view = settingsView(f);
  const config = settings({ instructions: "Original" });
  let saved;
  const props = { agent: { key: "first", config }, save: async (value) => { saved = value; }, settingsSection: "identity" };
  try {
    let tree = view.render(props);
    view.all(tree).find((node) => node.type === "textarea").props.onChange({ target: { value: "Discarded edit" } });
    const other = { ...props, agent: { key: "other", config }, settingsSection: "runtime" };
    tree = view.remount(other);
    view.all(tree).find((node) => node.props["aria-label"] === "Sessions").props.onChange({ target: { value: "channel" } });
    await view.retire("first");
    tree = view.remount(other);
    assert.equal(view.all(tree).find((node) => node.props["aria-label"] === "Sessions").props.value, "channel");
    const adopted = { ...config, instructions: "Current adopted instructions", model: "new-model" };
    tree = view.remount({ ...props, agent: { key: "first", config: adopted } });
    assert.equal(view.all(tree).find((node) => node.type === "textarea").props.value, adopted.instructions);
    await view.all(tree).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
    assert.deepEqual(saved, adopted);
  } finally { await view.dispose(); }
});

test("saving state, duplicate-save protection and errors survive a section remount", async () => {
  const f = fixture(), view = settingsView(f), gate = deferred();
  let calls = 0;
  const config = settings();
  const props = { agent: { key: "first", config }, settingsSection: "runtime",
    save: async () => { calls++; if (calls === 1) await gate.promise; } };
  const form = (tree) => view.all(tree).find((node) => node.type === "form");
  try {
    let tree = view.render(props);
    view.all(tree).find((node) => node.props["aria-label"] === "Sessions").props.onChange({ target: { value: "channel" } });
    const pending = form(view.render(props)).props.onSubmit({ preventDefault() {} });
    tree = view.remount({ ...props, settingsSection: "identity" });
    assert.equal(view.all(tree).find((node) => node.type === "textarea").props.disabled, true);
    tree = view.remount(props);
    await form(tree).props.onSubmit({ preventDefault() {} });
    assert.equal(calls, 1);
    gate.reject(new Error("Write refused"));
    await pending;
    tree = view.remount(props);
    assert.equal(view.all(tree).find((node) => node.props.role === "alert").children[0], "Write refused");
    assert.equal(view.all(tree).find((node) => node.props["aria-label"] === "Sessions").props.value, "channel");
    await form(tree).props.onSubmit({ preventDefault() {} });
    assert.equal(calls, 2);
    assert.equal(view.all(view.render(props)).some((node) => node.props.role === "alert"), false);
  } finally { gate.resolve(); await view.dispose(); }
});

test("incoming settings update untouched fields without overwriting local edits", () => {
  const initial = settings({ instructions: "Before" });
  const editor = new SettingsDraft(initial);
  editor.update({ draft: { ...initial, scope: "channel" } });
  editor.reconcile({ ...initial, instructions: "Updated remotely", sandbox: "read-only" });
  assert.deepEqual(editor.snapshot().draft, { ...initial, scope: "channel", instructions: "Updated remotely", sandbox: "read-only" });
});

test("a successful save is not reverted when a remounted editor still receives the previous config", async () => {
  const initial = settings();
  const editor = new SettingsDraft(initial);
  editor.update({ draft: { ...initial, scope: "channel" } });
  let saved;
  await editor.save({ ...initial, extension: true }, async (value) => { saved = value; });
  editor.reconcile(initial);
  assert.equal(editor.snapshot().draft.scope, "channel");
  assert.equal(saved.extension, true);
  editor.reconcile(saved);
  assert.deepEqual(editor.snapshot().draft, settings(saved));
});

test("plugin activation registers a 1.x harness without launching a process", async () => {
  const f = fixture(); const registrations = [], cleanups = [];
  const before = globalThis.localStorage;
  globalThis.localStorage = f.storage;
  try {
    apply({ react: { createElement: (type, props, ...children) => ({ type, props, children }),
      useState: () => { throw new Error("Unavailable settings must not initialize a blank draft"); } },
      host: f.host, agents: { ...f.agents, register: (value) => registrations.push(value) },
      effect: (effect) => { cleanups.push(effect()); } });
    assert.equal(registrations[0].id, "codex-mcp");
    assert.equal(registrations[0].supportsGuardedWake, true);
    assert.equal(typeof registrations[0].usage, "function");
    assert.equal(registrations[0].protection, undefined);
    assert.deepEqual(registrations[0].syncedSettings?.schema, {
      model: "string", effort: "string", scope: ["thread", "channel"],
    });
    // Buzz matches these IDs with native harness settings to distinguish a
    // reset from an unsupported setting, and recognize unchanged session scope.
    assert.deepEqual(registrations[0].describeMigration(registrations[0].defaults().config), [
      { id: "model", label: "Model", isOverride: false },
      { id: "thinking", label: "Thinking", isOverride: false },
      { id: "sessions", label: "Sessions", isOverride: false, unchangedKey: "thread" },
    ]);
    assert.deepEqual(registrations[0].describeMigration({ model: "sol", effort: "high", scope: "channel" }), [
      { id: "model", label: "Model", isOverride: true },
      { id: "thinking", label: "Thinking", isOverride: true },
      { id: "sessions", label: "Sessions", isOverride: true, unchangedKey: "channel" },
    ]);
    assert.deepEqual(registrations[0].describeMigration({ model: "  ", effort: "  ", scope: "invalid" }),
      registrations[0].describeMigration(registrations[0].defaults().config));
    assert.deepEqual(registrations[0].carry(registrations[0].defaults().config), {});
    assert.deepEqual(registrations[0].carry({ instructions: "Keep these instructions" }), {
      instructions: "Keep these instructions",
    });
    assert.deepEqual(registrations[0].carry(settings({ instructions: "  ", workspace: "/existing-workspace" })), {
      workspace: "/existing-workspace",
    });
    const adopted = registrations[0].adopt({ instructions: undefined, workspace: undefined },
      settings({ instructions: "Keep these instructions", workspace: "/existing-workspace" }));
    assert.equal(adopted.instructions, "Keep these instructions");
    assert.equal(adopted.workspace, "/existing-workspace");
    const carried = registrations[0].adopt({ instructions: "Imported instructions", workspace: "/imported-workspace" }, adopted);
    assert.equal(carried.instructions, "Imported instructions");
    assert.equal(carried.workspace, "/imported-workspace");
    assert.equal(registrations[0].adopt({ instructions: "" }, adopted).instructions, "");
    assert.equal(registrations[0].syncedSettings.withSynced, withSyncedSettings);
    const settingsTab = registrations[0].tabs.find((tab) => tab.role === "settings");
    // Buzz's Agents view otherwise puts the whole provider form in Identity
    // and renders only management content under Settings.
    assert.equal(settingsTab.splitSettings, true);
    const management = { type: "host-management" };
    const editor = settingsTab.component({ agent: { config: settings() },
      settingsSection: "runtime", settingsContent: management });
    assert.equal(editor.props.settingsSection, "runtime");
    assert.equal(editor.props.settingsContent, management);
    assert.equal(registrations[0].tabs.find((tab) => tab.role === "activity").title, "Activity");
    assert.deepEqual(registrations[0].sessions.list("agent"), []);
    const blocked = registrations[0].tabs[0].component({ agent: { config: {}, configProblem: "unavailable" } });
    assert.equal(blocked.type, "div");
    assert.equal(blocked.children[1].props.role, "status");
    assert.match(blocked.children[1].children[0], /before editing instructions/);
    assert.equal(f.processes.length, 0);
    await cleanups[0]();
    assert.throws(() => apply({ agents: {}, host: {} }), /Buzz 0.5 is unsupported/);
  } finally {
    if (before === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = before;
  }
});

test("RPC stdout scans each preview chunk once and dispatches the next line", (t) => {
  const rpc = new CodexRpc(), received = [];
  rpc.subscribe(({ method, params }) => received.push([method, params?.length]));
  const chunk = "A".repeat(4096);
  const indexOf = String.prototype.indexOf;
  let scanned = 0;
  const search = t.mock.method(String.prototype, "indexOf", function (needle, start = 0) {
    if (needle === "\n") scanned += this.length - start;
    return indexOf.call(this, needle, start);
  });
  rpc.read('{"method":"preview","params":"');
  for (let i = 0; i < 1280 && !rpc.failure; i++) rpc.read(chunk);
  rpc.read('"}\n{"method":"next"}\n');
  search.mock.restore();
  assert.deepEqual(received, [["preview", 5 * 1024 * 1024], ["next", undefined]]);
  assert.ok(scanned < 6 * 1024 * 1024, "partial lines must not be rescanned");
});

const mib = 1024 * 1024;
function fillFrame(rpc, tail) {
  // Reuse the same padding so rejected frames need no large allocation.
  const padding = " ".repeat(mib);
  for (let i = 0; i < 127 && !rpc.failure; i++) rpc.read(padding);
  rpc.read(padding.slice(Buffer.byteLength(tail)));
}

test("RPC stdout accepts exactly 128 MiB excluding the newline", () => {
  const rpc = new CodexRpc(), methods = [];
  rpc.subscribe(({ method }) => methods.push(method));
  const tail = '{"method":"exact"}';
  fillFrame(rpc, tail);
  rpc.read(tail + '\n{"method":"next"}\n');
  assert.deepEqual(methods, ["exact", "next"]);
});

for (const suffix of ["", '\n{"method":"trailing"}\n']) {
  test("RPC stdout rejects 128 MiB plus one UTF-8 byte " + (suffix ? "with newline" : "without newline"), (t) => {
    const rpc = new CodexRpc(), methods = [];
    rpc.subscribe(({ method }) => methods.push(method));
    const tail = '{"method":"€"}';
    fillFrame(rpc, tail);
    assert.equal(rpc.failure, undefined);
    const join = t.mock.fn(() => "");
    rpc.fragments.join = join;
    const parse = t.mock.method(JSON, "parse", () => ({}));
    rpc.read(tail + " " + suffix);
    rpc.read('{"method":"later"}\n');
    assert.equal(join.mock.callCount(), 0);
    assert.equal(parse.mock.callCount(), 0);
    assert.equal(rpc.failure?.constructor.name, "FrameTooLarge");
    assert.equal(rpc.failure.message, "Codex output exceeded the frame limit.");
    assert.deepEqual(methods, ["connection/closed"]);
    assert.equal(rpc.fragments.length, 0);
    assert.equal(rpc.frameBytes, 0);
  });
}

test("RPC stdout releases partial lines before reporting failure", () => {
  for (const stop of [rpc => rpc.read("bad\nmore"), rpc => rpc.fail(new Error("exit")), rpc => rpc.close()]) {
    const rpc = new CodexRpc();
    let atClose;
    rpc.subscribe(() => { atClose = [rpc.fragments?.length, rpc.frameBytes]; });
    rpc.read('{"a":"é');
    stop(rpc);
    assert.deepEqual(atClose, [0, 0]);
  }
});

test("RPC rejects malformed output and fails pending requests when the process exits", async () => {
  const f = fixture();
  const rpc = await new CodexRpc(f.host.spawn).open();
  f.processes[0].options.onStdout("not-json\n");
  await assert.rejects(rpc.request("anything"), /invalid JSON/);
  await rpc.close();
});

test("RPC declines interactive approvals and rejects unsupported elicitation", async () => {
  const f = fixture();
  const rpc = await new CodexRpc(f.host.spawn).open();
  f.processes[0].send({ id: "approve", method: "item/commandExecution/requestApproval", params: {} });
  f.processes[0].send({ id: "elicit", method: "mcpServer/elicitation/request", params: {} });
  await rpc.writes;
  assert.equal(f.calls.find((x) => x.id === "approve").result.decision, "decline");
  assert.equal(f.calls.find((x) => x.id === "elicit").error.code, -32601);
  await rpc.close();
});

test("a request that times out in the writer queue cannot hand off later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rpc = new CodexRpc(), release = deferred(), events = [];
  rpc.process = { async write() { events.push("write"); } };
  rpc.writes = release.promise;
  const timedOut = assert.rejects(rpc.request("turn/start", {}, 100, () => events.push("accepted")), /timed out/);
  t.mock.timers.tick(100);
  await timedOut;
  release.resolve();
  await rpc.writes;
  assert.deepEqual(events, []);
});

test("a long prompt hands off exactly once before the first native chunk", async () => {
  const rpc = new CodexRpc(), events = [];
  rpc.process = { async write(chunk) {
    events.push("write");
    if (chunk.endsWith("\n")) rpc.read('{"id":1,"result":{}}\n');
  } };
  await rpc.request("turn/start", { text: "a".repeat(90_000) }, undefined, () => events.push("accepted"));
  assert.deepEqual(events, ["accepted", "write", "write"]);
});

test("RPC preserves emoji across native UTF-8 write boundaries and serializes long frames", async () => {
  const writes = [];
  const rpc = new CodexRpc();
  rpc.process = {
    async write(data) {
      // The native host receives a separately UTF-8-encoded string per call.
      writes.push(Buffer.from(data, "utf8").toString("utf8"));
      await Promise.resolve();
    },
  };
  const prefix = JSON.stringify({ method: "long", params: { text: "" } }).indexOf('"text":"') + 8;
  const text = "a".repeat(64 * 1024 - prefix - 1) + "🐝" + "b".repeat(70_000);
  const messages = [{ method: "long", params: { text } }, { method: "next", params: { text: "Follow-up 🐝" } }];
  await Promise.all(messages.map((message) => rpc.send(message)));
  assert.ok(writes.length > messages.length, "the prompt must cross a native write boundary");
  assert.ok(writes.every((data) => Buffer.byteLength(data) < 1024 * 1024));
  assert.deepEqual(writes.join("").trimEnd().split("\n").map((line) => JSON.parse(line)), messages);
});
