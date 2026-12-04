import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createUsageReader, turnParams } from "../plugin.js";

const agent = { key: `${"a".repeat(64)}@home`, pubkey: "a".repeat(64) };
const rootId = "b".repeat(64);
const start = Date.UTC(2026, 11, 4);
const context = (owner = agent.key, place = `Scope: thread\nSession scope: thread\nChannel: My Place (#channel)\nThread root: ${rootId}`) =>
  `<context>\n${place}\nAgent: ${owner}\n</context>`;
const wrap = (prompt) => turnParams({ thread: { id: "unused" } }, prompt).input[0].text;
const request = `<buzz-event>\n{"kind":9,"content":"Current event"}\nRequest: "First request\\nsecond line"\n</buzz-event>`;
const row = (type, payload, at = start) => JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload });
const message = (role, text) => row("response_item", { type: "message", role, content: [{ type: "input_text", text }] });
const developer = (pubkey = agent.pubkey) => message("developer", `<identity>\nYou are Fixture (pubkey ${pubkey}).\n</identity>`);
const used = (usage, options = {}, at = start + 500) => row("token_usage_record", {
  response_id: "r1", ...options, usage,
}, at);
const file = (...lines) => lines.join("\n") + "\n";
const root = (...lines) => file(developer(), message("user", wrap(`${context()}\n\n${request}`)), ...lines);
const thread = (id, fields = {}) => ({ id, path: `/${id}.jsonl`, updatedAt: start / 1000, ...fields });
const since = start - 60_000;
const signal = () => new AbortController().signal;
const missing = (path) => new Error(`${path}: No such file`);
const deferred = () => Promise.withResolvers();

function fixture(threads, rollouts, { list, read, open } = {}) {
  const calls = [], paths = [], processes = [];
  const host = {
    async spawn(id, { onStdout, onStderr }) {
      assert.equal(id, "codex");
      const { promise: exited, resolve } = deferred();
      const process = {
        exited, ended: false, killed: false,
        async end() { this.ended = true; resolve(0); },
        async kill() { this.killed = true; resolve(null); },
        async write(frame) {
          const { id, method, params } = JSON.parse(frame);
          calls.push({ method, params });
          if (method === "initialized") return;
          let result;
          if (method === "initialize") {
            assert.equal(params.capabilities.experimentalApi, true);
            result = { userAgent: "codex/0.174.0" };
          } else {
            assert.equal(method, "thread/list");
            assert.deepEqual(params.modelProviders, []);
            assert.equal(params.useStateDbOnly, true);
            const data = threads.filter((value) => value.parentThreadId === params.parentThreadId);
            result = list ? await list(params, data, onStderr) : { data, nextCursor: null };
          }
          onStdout(JSON.stringify({ id, result }) + "\n");
        },
      };
      processes.push(process);
      await open?.();
      return process;
    },
    async readFile(path) {
      paths.push(path);
      await read?.(path);
      if (!rollouts.has(path)) throw missing(path);
      return new TextEncoder().encode(rollouts.get(path));
    },
  };
  return { host, usage: createUsageReader(host), calls, paths, processes };
}

test("saved Buzz conversations report per-request models, known counts and a revision of the snapshot", async () => {
  const records = [
    row("turn_context", { model: "turn-model", turn_id: "turn" }),
    used({ input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 10, output_tokens: 9 },
      { turn_id: "turn", model: "request-model" }),
    used({ input_tokens: 80, cached_input_tokens: 20, output_tokens: 0 },
      { response_id: "r2", turn_id: "turn" }, start + 600),
    used({ input_tokens: 10, cached_input_tokens: null, cache_write_input_tokens: 0, output_tokens: -1 },
      { response_id: null }, start + 700),
    row("event_msg", { type: "token_count", info: { last_token_usage: { output_tokens: 600 } } }, start + 800),
  ];
  const archivedBinding = root(...records);
  const exact = file(developer(),
    message("user", wrap(`${context(agent.key, "Scope: dm\nSession scope: dm conversation\nChannel: dm")}\n` +
      `<buzz-event>\n{"kind":9,"content":"Exact event"}\n</buzz-event>`)),
    used({ output_tokens: 4 }, {}, start + 900));
  const f = fixture([thread("cleared"), thread("newer")], new Map([
    ["/cleared.jsonl", archivedBinding], ["/newer.jsonl", exact],
  ]));
  const sessions = await f.usage(agent, { since, signal: signal() });
  assert.deepEqual(sessions.map(({ id }) => id), ["newer", "cleared"]);
  assert.equal(sessions[0].title, "Exact event");
  assert.equal(sessions[0].channelId, "dm");
  assert.equal(Object.hasOwn(sessions[0], "root"), false);
  const { revision, ...session } = sessions[1];
  assert.deepEqual(session, {
    id: "cleared", channelId: "channel", root: rootId, title: "First request",
    startedAt: start, lastAt: start + 800, gaps: [],
    observations: [
      { requestId: "r1", at: start + 500, model: "request-model", tokens: { input: 50, output: 9, cacheRead: 40, cacheWrite: 10 } },
      { requestId: "r2", at: start + 600, model: "turn-model", tokens: { output: 0, cacheRead: 20 } },
      { at: start + 700, model: "turn-model", tokens: { cacheWrite: 0 } },
    ],
  });
  assert.equal(revision, createHash("sha256").update(JSON.stringify(session)).digest("hex"));
  assert.ok(f.processes.every(({ ended }) => ended));
});

test("ownership needs the exact developer pubkey and first Codex with MCP routing envelope", async () => {
  const native = `<context>\n${JSON.stringify({ channel_id: "channel", agent: agent.key })}\n</context>`;
  const wrongMember = context(`${agent.pubkey}@other`);
  const good = wrap(context());
  const inputs = [
    root(used({ output_tokens: 1 })),
    file(developer(), message("user", wrap(wrongMember)), message("user", good)),
    file(developer("c".repeat(64)), message("user", good), developer()),
    file(message("user", `You are Fixture (pubkey ${agent.pubkey})`), message("user", good)),
    file(developer(), message("user", native), message("user", good)),
    file(developer(), message("user", wrap(native))),
    file(developer(), message("user", context())),
    file(developer(), message("user", `Prefix\n${good}`)),
    file(developer(), message("user", wrap(context(agent.key, "Scope: standalone")))),
    file(developer(), message("user", wrap(context(`${agent.key}\nAgent: ${agent.key}`)))),
  ];
  const rows = inputs.map((_, index) => thread(`thread-${index}`));
  const rollouts = new Map(rows.map(({ path }, index) => [path, inputs[index]]));
  const f = fixture(rows, rollouts);
  const sessions = await f.usage(agent, { since, signal: signal() });
  assert.deepEqual(sessions.map(({ id }) => id), ["thread-0"]);
  assert.deepEqual(await f.usage({ ...agent, key: `${agent.pubkey}@other` }, { since, signal: signal() })
    .then((result) => result.map(({ id }) => id)), ["thread-1"]);
  assert.deepEqual(await f.usage({ ...agent, pubkey: "d".repeat(64) }, { since, signal: signal() }), []);
  assert.deepEqual(f.calls.filter(({ params }) => params?.parentThreadId).map(({ params }) => params.parentThreadId),
    ["thread-0", "thread-1"]);
});

test("subagent trees are paginated, never double-counted, and report missing files and finished bad lines", async () => {
  const child = thread("child", { parentThreadId: "root" });
  const grandchild = thread("grandchild", { parentThreadId: "child" });
  const vanished = thread("vanished", { parentThreadId: "root" });
  const unrelated = thread("unrelated", { parentThreadId: "foreign-thread" });
  const main = thread("root");
  const old = thread("old", { updatedAt: since / 1000 - 1 });
  const f = fixture([main, old, child, grandchild, vanished], new Map([
    [main.path, root(used({ output_tokens: 1 })) + "part of an unfinished append"],
    [child.path, file("bad record", used({ output_tokens: 20 }, { thread_id: "root" }),
      used({ output_tokens: 2 }, { response_id: "child-response", thread_id: "child" }))],
    [grandchild.path, file(used({ output_tokens: 3 }, { response_id: "grandchild-response" }, start + 900))],
  ]), { list(params) {
    if (params.parentThreadId === "root" && !params.cursor) return { data: [child], nextCursor: "child-page" };
    if (params.parentThreadId === "root") return { data: [vanished, unrelated], nextCursor: null };
    if (params.parentThreadId === "child") return { data: [grandchild], nextCursor: null };
    if (params.parentThreadId) return { data: [], nextCursor: null };
    return { data: [main, child, old], nextCursor: "old-page" };
  } });
  const [session] = await f.usage(agent, { since, signal: signal() });
  assert.equal(session.id, "root");
  assert.equal(session.lastAt, start + 900);
  assert.deepEqual(session.observations.map(({ tokens }) => tokens.output), [1, 2, 3]);
  assert.deepEqual(session.gaps, [
    "A subagent’s parent could not be verified", "A subagent’s rollout is unavailable", "1 rollout line unreadable",
  ]);
  assert.deepEqual(f.paths, [main.path, child.path, grandchild.path, vanished.path]);
  assert.ok(f.calls.find(({ params }) => params?.parentThreadId === "root").params.sourceKinds.includes("subAgentThreadSpawn"));
});

test("the settle window rereads same-second activity and descendant changes invalidate a settled revision", async (t) => {
  let now = start + 1000;
  t.mock.method(Date, "now", () => now);
  const child = thread("child", { parentThreadId: "root" });
  const main = thread("root");
  const rollouts = new Map([[main.path, root(used({ output_tokens: 1 }))], [child.path, file()]]);
  const f = fixture([main, child], rollouts);
  const read = async () => (await f.usage(agent, { since, signal: signal() }))[0];
  const first = await read();
  rollouts.set(main.path, root(used({ output_tokens: 2 })));
  const recent = await read();
  assert.notEqual(recent.revision, first.revision);
  now += 2000;
  assert.equal((await read()).revision, recent.revision);
  assert.equal(f.paths.length, 6);
  assert.equal((await read()).revision, recent.revision);
  assert.equal(f.paths.length, 6);
  child.updatedAt++;
  rollouts.set(child.path, file(used({ output_tokens: 3 }, { response_id: "r2" })));
  const updated = await read();
  assert.notEqual(updated.revision, recent.revision);
  assert.deepEqual(updated.observations.map(({ tokens }) => tokens.output), [2, 3]);
  assert.deepEqual(f.paths.slice(6), [child.path]);
});

test("all agents share the four-file limit and abort keeps outstanding reads in their slots", { timeout: 2000 }, async () => {
  const rows = Array.from({ length: 10 }, (_, index) => thread(`thread-${index}`));
  const f = fixture(rows, new Map(rows.map(({ path }) => [path, root()])), {
    read: async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      if (inFlight === 4) saturated.resolve();
      await release.promise;
      inFlight--;
    },
  });
  const saturated = deferred(), release = deferred(), controller = new AbortController();
  let inFlight = 0, peak = 0;
  const canceled = f.usage(agent, { since, signal: controller.signal });
  const pending = f.usage({ ...agent, key: "another-membership" }, { since, signal: signal() });
  try {
    await saturated.promise;
    controller.abort();
    await assert.rejects(canceled, { name: "AbortError" });
    assert.equal(f.paths.length, 4);
  } finally { release.resolve(); }
  assert.deepEqual(await pending, []);
  assert.equal(peak, 4);
  assert.equal(f.paths.length, 14);
});

test("abort during process acquisition reaps the late process", { timeout: 2000 }, async () => {
  const spawned = deferred(), release = deferred(), controller = new AbortController();
  const f = fixture([], new Map(), { open: () => { spawned.resolve(); return release.promise; } });
  const pending = f.usage(agent, { since, signal: controller.signal });
  await spawned.promise;
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  release.resolve();
  await f.processes[0].exited;
  assert.equal(f.processes[0].killed, true);
  assert.deepEqual(f.calls, []);
});

test("abort during listing closes the app-server without reading files", { timeout: 2000 }, async () => {
  const listing = deferred(), release = deferred(), controller = new AbortController();
  const f = fixture([], new Map(), { list: () => { listing.resolve(); return release.promise; } });
  const pending = f.usage(agent, { since, signal: controller.signal });
  await listing.promise;
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await f.processes[0].exited;
  release.resolve({ data: [], nextCursor: null });
  assert.equal(f.processes[0].ended, true);
  assert.deepEqual(f.paths, []);
});

test("protected and already canceled reads make no host calls and host errors stay private", async () => {
  const f = fixture([], new Map(), { list(_params, _data, stderr) {
    stderr("sensitive fixture stderr");
    throw new Error("sensitive fixture error");
  } });
  await assert.rejects(f.usage({ ...agent, protection: {} }, { since, signal: signal() }), /protected agents/);
  await assert.rejects(f.usage(agent, { since, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual(f.processes, []);
  await assert.rejects(f.usage(agent, { since, signal: signal() }), { message: "Could not read Codex with MCP usage." });
  assert.ok(f.processes[0].ended);
});
