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

function fixture(threads, rollouts, { list, read, open, admit, exit, afterKill, ownerReadable = () => true, savedSessions,
  userAgent = "buzz_codex_mcp/0.179.0 (fixture)" } = {}) {
  const calls = [], paths = [], processes = [];
  const host = {
    async spawn(id, { onStdout, onStderr, makeRoom, secrets, envAgent }) {
      assert.equal(secrets, undefined);
      assert.equal(envAgent, undefined);
      assert.equal(id, "codex");
      if (admit) await admit(makeRoom);
      else assert.equal(makeRoom, undefined, "Usage refreshes cannot evict other harnesses");
      const { promise: exited, resolve } = deferred();
      const process = {
        exited, ended: false, killed: false,
        async end() { this.ended = true; if (exit) await exit(); resolve(0); },
        async kill() {
          this.killed = true;
          if (afterKill) afterKill.then(() => resolve(null));
          else resolve(null);
        },
        async write(frame) {
          const { id, method, params } = JSON.parse(frame);
          calls.push({ method, params });
          if (method === "initialized") return;
          let result;
          if (method === "initialize") {
            assert.equal(params.capabilities.experimentalApi, true);
            result = { userAgent };
          } else {
            assert.equal(method, "thread/list");
            assert.deepEqual(params.modelProviders, []);
            assert.equal(params.useStateDbOnly, true);
            const global = params.sourceKinds && !params.parentThreadId;
            const data = threads.filter((value) => Boolean(value.archived) === params.archived &&
              (global ? value.parentThreadId : value.parentThreadId === params.parentThreadId))
              .map((value) => {
                if (!global) return value;
                const { parentThreadId, ...child } = value;
                return { ...child, source: { subAgent: { thread_spawn: { parent_thread_id: parentThreadId } } } };
              });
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
  return { host, usage: createUsageReader(host, { ownerReadable, savedSessions }), calls, paths, processes };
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
  const f = fixture([thread("cleared", { archived: true }), thread("newer")], new Map([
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
      { requestId: "r2", at: start + 600, model: "turn-model", tokens: { prompt: 80, output: 0, cacheRead: 20 } },
      { at: start + 700, model: "turn-model", tokens: { prompt: 10, cacheWrite: 0 } },
    ],
  });
  assert.equal(revision, createHash("sha256").update(JSON.stringify(session)).digest("hex"));
  assert.ok(f.processes.every(({ ended }) => ended));
});

test("usage preserves prompt totals when cache counts are incomplete and omits unknown totals", async () => {
  const main = thread("root");
  const records = [
    { input_tokens: 40, cache_write_input_tokens: 8 },
    { input_tokens: 20 },
    { input_tokens: 0, cached_input_tokens: 0 },
    { input_tokens: 12, cached_input_tokens: 3, cache_write_input_tokens: -1 },
    { cached_input_tokens: 5, cache_write_input_tokens: 2 },
    { input_tokens: -1, output_tokens: 4 },
    { input_tokens: 5, cached_input_tokens: 4, cache_write_input_tokens: 2 },
  ].map((usage, i) => used(usage, { response_id: `r${i}` }));
  const f = fixture([main], new Map([[main.path, root(...records)]]));
  const [session] = await refresh(f);
  assert.deepEqual(session.observations.map(({ tokens }) => tokens), [
    { prompt: 40, cacheWrite: 8 },
    { prompt: 20 },
    { prompt: 0, cacheRead: 0 },
    { prompt: 12, cacheRead: 3 },
    { cacheRead: 5, cacheWrite: 2 },
    { output: 4 },
    { input: 0, cacheRead: 4, cacheWrite: 2 },
  ]);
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
  const memberships = [agent, { ...agent, key: `${agent.pubkey}@other` }, { ...agent, pubkey: "d".repeat(64) }];
  const sessions = await Promise.all(memberships.map((member) => f.usage(member, { since, signal: signal() })));
  assert.deepEqual(sessions.map((list) => list.map(({ id }) => id)), [["thread-0"], ["thread-1"], []]);
  assert.deepEqual(f.calls.filter(({ params }) => params?.parentThreadId).map(({ params }) => params.parentThreadId),
    ["thread-0", "thread-0", "thread-1", "thread-1"]);
  assert.equal(f.paths.length, rows.length);
  assert.equal(f.processes.length, 1);
});

test("owner visibility is checked per read and hosts without the check receive counts only", async () => {
  const main = thread("root");
  let canRead = true;
  const f = fixture([main], new Map([[main.path, root(used({ output_tokens: 5 }))]]), {
    ownerReadable(key, channelId) {
      assert.equal(key, agent.key);
      assert.equal(channelId, "channel");
      return canRead;
    },
  });
  const [visible] = await f.usage(agent, { since, signal: signal() });
  assert.equal(visible.title, "First request");
  assert.equal(visible.root, rootId);
  canRead = false;
  const [hidden] = await f.usage(agent, { since, signal: signal() });
  const { channelId, root: _, title, revision, ...counts } = visible;
  assert.deepEqual(hidden, { ...counts, revision: createHash("sha256").update(JSON.stringify(counts)).digest("hex") });
  const oldUsage = createUsageReader(f.host);
  assert.deepEqual(await oldUsage(agent, { since, signal: signal() }), [hidden]);
});

test("legacy file limits preserve readable sessions and mark only verified oversized roots", async () => {
  const growing = thread("growing");
  const bound = thread("bound", { cwd: "/workspace" });
  const foreign = thread("foreign", { cwd: "/other-workspace" });
  const unknown = thread("unknown");
  const readable = thread("readable");
  const files = new Map([
    [growing.path, root(used({ output_tokens: 25 }))],
    [readable.path, root(used({ output_tokens: 5 }))],
  ]);
  let grown = false;
  const f = fixture([growing, bound, foreign, unknown, readable], files, {
    read(path) {
      if (!files.has(path) || (grown && path === growing.path)) throw new Error(`${path} is larger than 50 MB`);
    },
    savedSessions(key) {
      assert.equal(key, agent.key);
      return [
        { threadId: bound.id, cwd: bound.cwd, channelId: "bound-channel" },
        { threadId: foreign.id, cwd: "/unmatched-workspace", channelId: "foreign-channel" },
      ];
    },
  });
  const options = () => ({ since, signal: signal() });
  const before = await f.usage(agent, options());
  assert.deepEqual(before.map(({ id }) => id), ["growing", "readable", "bound"]);
  assert.match(before[2].gaps[0], /50 MB/);
  assert.deepEqual(before[2].observations, []);
  grown = true;
  growing.updatedAt++;
  const after = await f.usage(agent, options());
  assert.deepEqual(after.map(({ id }) => id), ["growing", "readable", "bound"]);
  assert.match(after[0].gaps[0], /50 MB/);
  assert.deepEqual(after[0].observations, before[0].observations);
  assert.deepEqual(after[1], before[1]);
});

for (const mode of ["whole-file", "paged"]) {
  test(`${mode} rollout failures stay scoped to their verified sessions`, async () => {
    const first = thread("first");
    const child = thread("child", { parentThreadId: first.id });
    const second = thread("second");
    const missingRoot = thread("unreadable-root", { cwd: "/workspace" });
    const other = { ...agent, key: `${agent.pubkey}@other` };
    const files = new Map([
      [first.path, root(used({ output_tokens: 11 }))],
      [child.path, file(used({ output_tokens: 12 }, { response_id: "child-response" }))],
      [second.path, file(developer(), message("user", wrap(context(other.key))), used({ output_tokens: 22 }))],
    ]);
    let childReadable = false;
    const f = fixture([first, child, second, missingRoot], files, {
      read(path) {
        if (path === missingRoot.path || (path === child.path && !childReadable))
          throw new Error(`Could not read ${path}: Permission denied`);
      },
      savedSessions: (key) => key === agent.key
        ? [{ threadId: missingRoot.id, cwd: missingRoot.cwd, channelId: "saved" }] : [],
    });
    if (mode === "paged") f.host.readFilePage = async (path, start, end) => {
      const bytes = await f.host.readFile(path);
      return { bytes: bytes.subarray(start, end), size: bytes.length };
    };
    const options = () => ({ since, signal: signal() });
    const [affected, unaffected] = await Promise.all([f.usage(agent, options()), f.usage(other, options())]);
    assert.equal(f.processes.length, 1);
    assert.deepEqual(affected.map(({ id }) => id), [first.id, missingRoot.id]);
    assert.deepEqual(affected[0].observations.map(({ tokens }) => tokens.output), [11]);
    assert.deepEqual(affected[0].gaps, ["A subagent’s rollout is unavailable"]);
    assert.deepEqual(affected[1].observations, []);
    assert.deepEqual(affected[1].gaps, ["The rollout is unavailable"]);
    assert.deepEqual(unaffected.map(({ id }) => id), [second.id]);
    assert.deepEqual(unaffected[0].observations.map(({ tokens }) => tokens.output), [22]);
    assert.deepEqual(unaffected[0].gaps, []);
    childReadable = true;
    const [recovered] = await f.usage(agent, options());
    assert.deepEqual(recovered.observations.map(({ tokens }) => tokens.output), [11, 12]);
    assert.deepEqual(recovered.gaps, []);
  });
}

test("a later page failure preserves verified root and subagent records without claiming unknown roots", async () => {
  const updatedAt = start / 1000 + 1;
  const main = thread("root", { updatedAt });
  const child = thread("child", { parentThreadId: main.id, updatedAt });
  const unknown = thread("unknown", { updatedAt });
  const second = thread("second", { updatedAt });
  const other = { ...agent, key: `${agent.pubkey}@other` };
  const earlyRoot = used({ output_tokens: 11 }, {}, start + 100);
  const earlyChild = used({ output_tokens: 12 }, { response_id: "r2" }, start + 200);
  const laterRoot = used({ output_tokens: 13 }, { response_id: "r3" }, start + 600);
  const pages = new Map([
    [main.path, [root(earlyRoot) + laterRoot.slice(0, -4), laterRoot.slice(-4) + "\n"]],
    [child.path, [file(earlyChild), file(used({ output_tokens: 14 }, { response_id: "r4" }, start + 700))]],
    [unknown.path, [file(developer()), file(earlyRoot)]],
    [second.path, [file(developer(), message("user", wrap(context(other.key))), used({ output_tokens: 22 })), ""]],
  ]);
  const f = fixture([main, child, unknown, second], new Map());
  let canReadLaterPages = false;
  f.host.readFilePage = async (path, offset) => {
    const [first, later] = pages.get(path).map((page) => new TextEncoder().encode(page));
    if (offset === 0) return { bytes: first, size: first.length + later.length };
    assert.equal(offset, first.length);
    if (!canReadLaterPages) throw new Error(`Could not read ${path}: Permission denied`);
    return { bytes: later, size: first.length + later.length };
  };
  const options = () => ({ since: start + 400, signal: signal() });
  const [affected, unaffected] = await Promise.all([f.usage(agent, options()), f.usage(other, options())]);
  assert.deepEqual(affected.map(({ id }) => id), [main.id]);
  assert.equal(affected[0].lastAt, updatedAt * 1000);
  assert.deepEqual(affected[0].observations.map(({ tokens }) => tokens.output), [11, 12]);
  assert.deepEqual(affected[0].gaps, [
    "Part of the rollout could not be read", "Part of a subagent’s rollout could not be read",
  ]);
  assert.deepEqual(unaffected.map(({ id }) => id), [second.id]);
  assert.deepEqual(unaffected[0].observations.map(({ tokens }) => tokens.output), [22]);
  assert.deepEqual(unaffected[0].gaps, []);
  canReadLaterPages = true;
  const [recovered] = await f.usage(agent, options());
  assert.deepEqual(recovered.observations.map(({ tokens }) => tokens.output), [11, 12, 13, 14]);
  assert.deepEqual(recovered.gaps, []);
});

test("paged rollout reads accept UTF-8 and JSONL records split between chunks", async () => {
  const main = thread("root");
  const bytes = new TextEncoder().encode(file(developer(), message("user", wrap(
    `${context()}\n<buzz-event>\n{"kind":9,"content":"Sleep 💤"}\n</buzz-event>`)),
  used({ output_tokens: 5 })));
  const f = fixture([main], new Map());
  let readBytes = 0;
  f.host.readFilePage = async (path, start, end) => {
    assert.equal(path, main.path);
    assert.equal(start, readBytes);
    assert.ok(end - start <= 4 * 1024 * 1024);
    const chunk = bytes.subarray(start, Math.min(end, start + 1));
    readBytes += chunk.length;
    return { bytes: chunk, size: bytes.length };
  };
  const [session] = await f.usage(agent, { since, signal: signal() });
  assert.equal(session.title, "Sleep 💤");
  assert.deepEqual(session.observations[0].tokens, { output: 5 });
  assert.deepEqual(session.gaps, []);
  assert.deepEqual(f.paths, []);
});

test("paged hosts count records beyond the legacy 50 MB limit", async () => {
  const main = thread("large");
  const f = fixture([main], new Map());
  const pageSize = 4 * 1024 * 1024;
  const prefix = new TextEncoder().encode(root());
  const suffix = new TextEncoder().encode(file(used({ output_tokens: 17 })));
  const padding = new Uint8Array(pageSize).fill(32);
  padding[padding.length - 1] = 10;
  const first = padding.slice();
  first.set(prefix);
  const endOfPadding = pageSize * 13;
  let offset = 0;
  f.host.readFilePage = async (path, start, end) => {
    assert.equal(path, main.path);
    assert.equal(start, offset);
    assert.ok(end - start <= pageSize);
    const bytes = start === 0 ? first : start < endOfPadding ? padding : suffix;
    offset += bytes.length;
    return { bytes, size: endOfPadding + suffix.length };
  };
  const [session] = await f.usage(agent, { since, signal: signal() });
  assert.ok(offset > 50 * 1024 * 1024);
  assert.deepEqual(session.observations[0].tokens, { output: 17 });
  assert.deepEqual(session.gaps, []);
  assert.deepEqual(f.paths, []);
});

test("a truncated tail cannot replace an earlier complete session", async () => {
  const main = thread("root");
  const first = used({ output_tokens: 5 });
  const last = used({ output_tokens: 20 }, { response_id: "r2" });
  const files = new Map([[main.path, root(first, last)]]);
  const f = fixture([main], files);
  const options = () => ({ since, signal: signal() });
  const [before] = await f.usage(agent, options());
  files.set(main.path, root(first) + last.slice(0, -3));
  main.updatedAt++;
  const [after] = await f.usage(agent, options());
  assert.equal(before.observations.length, 2);
  assert.equal(after.observations.length, 1);
  assert.deepEqual(before.gaps, []);
  assert.deepEqual(after.gaps, ["A rollout ended with an incomplete record"]);
});

test("subagent trees are paginated, never double-counted, and report missing files and finished bad lines", async () => {
  const child = thread("child", { parentThreadId: "root" });
  const grandchild = thread("grandchild", { parentThreadId: "child", archived: true });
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
    if (params.archived) return { data: params.parentThreadId === "child" ? [grandchild] : [], nextCursor: null };
    if (params.parentThreadId === "root" && !params.cursor) return { data: [child], nextCursor: "child-page" };
    if (params.parentThreadId === "root") return { data: [vanished, unrelated], nextCursor: null };
    if (params.parentThreadId) return { data: [], nextCursor: null };
    return { data: [main, child, old], nextCursor: "old-page" };
  } });
  const [session] = await f.usage(agent, { since, signal: signal() });
  assert.equal(session.id, "root");
  assert.equal(session.lastAt, start + 900);
  assert.deepEqual(session.observations.map(({ tokens }) => tokens.output), [1, 2, 3]);
  assert.deepEqual(session.gaps, [
    "A subagent’s parent could not be verified", "A subagent’s rollout is unavailable", "1 rollout line unreadable",
    "A rollout ended with an incomplete record",
  ]);
  assert.deepEqual(f.paths, [main.path, child.path, grandchild.path, vanished.path]);
  assert.ok(f.calls.find(({ params }) => params?.parentThreadId === "root").params.sourceKinds.includes("subAgentThreadSpawn"));
});

test("the settle window rereads same-second activity and descendant changes invalidate a settled revision", async (t) => {
  let now = start + 1000;
  t.mock.method(Date, "now", () => now);
  const child = thread("child", { parentThreadId: "root" });
  const main = thread("root");
  const rollouts = new Map([[main.path, root(used({ input_tokens: 1, output_tokens: 2 }))], [child.path, file()]]);
  const f = fixture([main, child], rollouts);
  const read = async () => (await f.usage(agent, { since, signal: signal() }))[0];
  const first = await read();
  rollouts.set(main.path, root(used({ input_tokens: 2, output_tokens: 2 })));
  const recent = await read();
  assert.notEqual(recent.revision, first.revision);
  now += 2000;
  assert.equal((await read()).revision, recent.revision);
  assert.equal(f.paths.length, 6);
  const warm = await read();
  assert.equal(warm.revision, recent.revision);
  assert.deepEqual(warm.observations[0].tokens, { prompt: 2, output: 2 });
  assert.equal(f.paths.length, 6);
  child.updatedAt++;
  rollouts.set(child.path, file(used({ output_tokens: 3 }, { response_id: "r2" })));
  const updated = await read();
  assert.notEqual(updated.revision, recent.revision);
  assert.deepEqual(updated.observations.map(({ tokens }) => tokens.output), [2, 3]);
  assert.deepEqual(f.paths.slice(6), [child.path]);
});

const hour = 3600_000;
const refresh = (f, from = since) => f.usage(agent, { since: from, signal: signal() });
const lists = (f) => f.calls.filter(({ method }) => method === "thread/list").map(({ params }) => params);
const walks = (f) => lists(f).map(({ parentThreadId }) => parentThreadId).filter(Boolean);
function paged({ cursor }, data) {
  const index = Number(cursor ?? 0);
  const sorted = data.toSorted((a, b) => b.updatedAt - a.updatedAt);
  return { data: sorted.slice(index, index + 1), nextCursor: index + 1 < data.length ? String(index + 1) : null };
}

test("warm reads stop at the boundary page and only walk roots with new or changed descendants", async (t) => {
  const now = start + 5 * hour;
  t.mock.method(Date, "now", () => now);
  const roots = Array.from({ length: 10 }, (_, i) => thread("root-" + i, { updatedAt: start / 1000 + i }));
  const child = thread("child", { parentThreadId: roots[0].id });
  const nested = thread("nested", { parentThreadId: child.id, archived: true });
  const rows = [...roots, child, nested];
  const files = new Map(roots.map(({ path }) => [path, root(used({ output_tokens: 1 }))]));
  files.set(child.path, file());
  files.set(nested.path, file());
  const f = fixture(rows, files, { list: paged });
  const first = await refresh(f);
  assert.equal(first.length, roots.length);
  f.calls.length = f.paths.length = 0;
  assert.deepEqual(await refresh(f), first);
  assert.equal(lists(f).length, 4);
  assert.deepEqual(walks(f), []);
  assert.deepEqual(f.paths, []);

  nested.updatedAt = now / 1000 - 5;
  files.set(nested.path, file(used({ output_tokens: 3 }, { response_id: "nested" }, now - 5000)));
  const [updated] = await refresh(f);
  assert.deepEqual(updated.observations.map(({ tokens }) => tokens.output), [1, 3]);
  assert.deepEqual(new Set(walks(f)), new Set([roots[0].id, child.id, nested.id]));
  f.calls.length = f.paths.length = 0;
  const added = thread("added", { parentThreadId: roots[1].id, updatedAt: now / 1000 - 3 });
  rows.push(added);
  files.set(added.path, file(used({ output_tokens: 7 }, { response_id: "added" }, now - 3000)));
  const [next] = await refresh(f);
  assert.equal(next.id, roots[1].id);
  assert.deepEqual(next.observations.map(({ tokens }) => tokens.output), [1, 7]);
  assert.deepEqual(f.paths, [added.path]);
  assert.deepEqual(new Set(walks(f)), new Set([roots[1].id, added.id]));
});

test("global pagination detects a one-second update on an older page without walking unchanged trees", async (t) => {
  t.mock.method(Date, "now", () => start + 4 * hour);
  const main = thread("root");
  const children = Array.from({ length: 51 }, (_, i) =>
    thread("child-" + i, { parentThreadId: main.id, updatedAt: start / 1000 + i * 2 }));
  const files = new Map(children.map(({ path }) => [path, file()]));
  files.set(main.path, root());
  const f = fixture([main, ...children], files, { list({ cursor, limit }, data) {
    const offset = Number(cursor ?? 0);
    const sorted = data.toSorted((a, b) => b.updatedAt - a.updatedAt);
    return { data: sorted.slice(offset, offset + limit), nextCursor: offset + limit < data.length ? String(offset + limit) : null };
  } });
  await refresh(f);
  f.calls.length = f.paths.length = 0;
  await refresh(f);
  assert.ok(lists(f).some(({ sourceKinds, cursor }) => sourceKinds && cursor));
  assert.deepEqual(walks(f), []);
  assert.deepEqual(f.paths, []);
  children[0].updatedAt++;
  files.set(children[0].path, file(used({ output_tokens: 21 })));
  const [updated] = await refresh(f);
  assert.equal(updated.observations[0].tokens.output, 21);
});

for (const daily of [false, true]) {
  test(`${daily ? "daily" : "warm"} refresh detects a missing rollout despite unchanged scoped metadata`, async (t) => {
    let now = start + 4 * hour;
    t.mock.method(Date, "now", () => now);
    const main = thread("root"), child = thread("child", { parentThreadId: main.id });
    const files = new Map([[main.path, root()], [child.path, file(used({ output_tokens: 22 }))]]);
    const f = fixture([main, child], files, { list(params, data) {
      return { data: params.sourceKinds && !params.parentThreadId ? data.filter(({ path }) => files.has(path)) : data };
    } });
    assert.equal((await refresh(f))[0].observations[0].tokens.output, 22);
    files.delete(child.path);
    if (daily) now += 24 * hour;
    const [missing] = await refresh(f);
    assert.deepEqual(missing.observations, []);
    assert.deepEqual(missing.gaps, ["A subagent’s rollout is unavailable"]);
    files.set(child.path, file(used({ output_tokens: 23 })));
    assert.equal((await refresh(f))[0].observations[0].tokens.output, 23);
  });
}

test("an unverified server returning empty global lists cannot hide a first child", async (t) => {
  const now = start + 4 * hour;
  t.mock.method(Date, "now", () => now);
  const main = thread("root"), rows = [main], files = new Map([[main.path, root()]]);
  const f = fixture(rows, files, {
    userAgent: "codex/0.174.0",
    list: (params, data) => ({ data: params.sourceKinds && !params.parentThreadId ? [] : data }),
  });
  await refresh(f);
  const child = thread("child", { parentThreadId: main.id, updatedAt: now / 1000 - 5 });
  rows.push(child);
  files.set(child.path, file(used({ output_tokens: 12 })));
  const [session] = await refresh(f);
  assert.equal(session.observations[0].tokens.output, 12);
});

for (const [version, trustEmpty] of [["0.178.9", false], ["0.179.0", true], ["0.180.0", true], ["1.0.0", true]]) {
  test(`Codex ${version} ${trustEmpty ? "trusts" : "verifies"} empty global lists after overlapping reads`, async (t) => {
    t.mock.method(Date, "now", () => start + 4 * hour);
    const main = thread("root"), rows = [main], files = new Map([[main.path, root()]]);
    const listing = deferred(), release = deferred();
    let pause = false;
    const f = fixture(rows, files, {
      userAgent: `buzz_codex_mcp/${version} (fixture)`,
      async list(params, data) {
        if (pause && !params.archived && !params.sourceKinds) {
          pause = false;
          listing.resolve();
          await release.promise;
        }
        return { data };
      },
    });
    await refresh(f);
    pause = true;
    const slow = refresh(f, since + 1);
    await listing.promise;
    const added = thread("added");
    rows.push(added);
    files.set(added.path, root());
    try {
      assert.equal((await refresh(f, since + 2)).length, 2);
    } finally { release.resolve(); }
    assert.equal((await slow).length, 1);
    f.calls.length = f.paths.length = 0;
    assert.equal((await refresh(f)).length, 2);
    assert.deepEqual(f.paths, []);
    assert.equal(walks(f).length, trustEmpty ? 0 : 4);
  });
}

for (const mode of ["rejected", "ignored", "empty"]) {
  test(`scoped verification handles a global subagent query that was ${mode}`, async (t) => {
    t.mock.method(Date, "now", () => start + hour);
    const main = thread("root"), child = thread("child", { parentThreadId: main.id });
    const files = new Map([[main.path, root()], [child.path, file()]]);
    const f = fixture([main, child], files, { list(params, data) {
      if (params.sourceKinds && !params.parentThreadId) {
        if (mode === "rejected") throw new Error("unsupported filter");
        return { data: mode === "empty" ? [] : [main] };
      }
      return { data };
    } });
    await refresh(f);
    f.calls.length = 0;
    child.updatedAt++;
    files.set(child.path, file(used({ output_tokens: 4 })));
    const [session] = await refresh(f);
    assert.equal(session.observations[0].tokens.output, 4);
    assert.ok(walks(f).includes(main.id));
  });
}

test("narrow reads keep wider coverage, earlier windows and daily expiry force full walks", async (t) => {
  let now = start + 48 * hour;
  t.mock.method(Date, "now", () => now);
  const old = thread("old"), recent = thread("recent", { updatedAt: (now - hour) / 1000 });
  const files = new Map([[old.path, root()], [recent.path, root(used({}, {}, now - hour))]]);
  const f = fixture([recent, old], files, { list: paged });
  const wide = await refresh(f);
  assert.equal(wide.length, 2);
  f.paths.length = f.calls.length = 0;
  assert.deepEqual(await refresh(f, now - 24 * hour), [wide[0]]);
  now += 23 * hour;
  assert.deepEqual(await refresh(f), wide);
  assert.deepEqual(walks(f), []);
  assert.deepEqual(f.paths, []);
  now += hour;
  assert.deepEqual(await refresh(f, start + 24 * hour), [wide[0]]);
  assert.ok(walks(f).includes(old.id));
  f.calls.length = 0;
  assert.deepEqual(await refresh(f), wide);
  assert.deepEqual(walks(f), []);
  assert.deepEqual(f.paths, []);
  assert.deepEqual(await refresh(f, since - hour), wide);
  assert.ok(walks(f).includes(old.id));
  assert.deepEqual(f.paths, []);
});

test("a delayed index update within the lookback and an old incomplete tree are both retried", async (t) => {
  let now = start + 4 * hour;
  t.mock.method(Date, "now", () => now);
  const main = thread("root"), child = thread("child", { parentThreadId: main.id });
  const recent = thread("recent", { updatedAt: now / 1000 - 5 });
  const rows = [recent, main, child];
  const files = new Map([[main.path, root()], [recent.path, root()]]);
  const f = fixture(rows, files, { list: paged });
  assert.ok((await refresh(f)).find(({ id }) => id === main.id).gaps.length);
  files.set(child.path, file(used({ output_tokens: 6 })));
  f.calls.length = 0;
  assert.equal((await refresh(f))[0].observations[0].tokens.output, 6);
  assert.ok(lists(f).some(({ cursor }) => cursor));
  const delayed = thread("delayed", { updatedAt: now / 1000 - 60 });
  rows.push(delayed);
  files.set(delayed.path, root());
  now += hour;
  f.calls.length = 0;
  assert.equal((await refresh(f)).length, 3);
  assert.deepEqual(new Set(walks(f)), new Set([delayed.id]));
});

for (const mode of ["aborted", "failed"]) {
  test(`${mode} scans leave the last successful watermark intact`, async (t) => {
    let now = start + hour, interrupt = false;
    t.mock.method(Date, "now", () => now);
    const controller = new AbortController();
    const older = thread("older");
    const rows = [older], files = new Map([[older.path, root()]]);
    const f = fixture(rows, files, { list(params, data) {
      if (interrupt && params.cursor) {
        if (mode === "aborted") controller.abort();
        throw new Error("private diagnostic");
      }
      return paged(params, data);
    } });
    await refresh(f);
    for (const [i, id] of ["first", "second"].entries()) {
      const row = thread(id, { updatedAt: now / 1000 + i });
      rows.push(row);
      files.set(row.path, root());
    }
    now += 2 * hour;
    interrupt = true;
    await assert.rejects(f.usage(agent, { since, signal: controller.signal }),
      mode === "aborted" ? { name: "AbortError" } : { message: "Could not read Codex with MCP usage." });
    interrupt = false;
    f.calls.length = 0;
    assert.equal((await refresh(f)).length, 3);
    assert.ok(!walks(f).includes(older.id));
  });
}

test("an unverified parent and same-second child hold back the listing until the tree settles", async (t) => {
  let now = start + 5 * hour;
  t.mock.method(Date, "now", () => now);
  const main = thread("root"), child = thread("child", { parentThreadId: main.id, updatedAt: now / 1000 });
  const files = new Map([[main.path, root()], [child.path, file()]]);
  const newer = thread("newer", { updatedAt: start / 1000 + 1 });
  files.set(newer.path, root());
  let verified = false;
  const f = fixture([newer, main, child], files, { list(params, data) {
    if (!verified && params.parentThreadId === main.id) return { data: [{ ...child, parentThreadId: null }] };
    return paged(params, data);
  } });
  const first = await refresh(f);
  assert.deepEqual(first.find(({ id }) => id === main.id).gaps, ["A subagent’s parent could not be verified"]);
  verified = true;
  f.calls.length = 0;
  assert.deepEqual((await refresh(f)).find(({ id }) => id === main.id).gaps, []);
  assert.ok(lists(f).some(({ cursor }) => cursor));
  files.set(child.path, file(used({ output_tokens: 9 })));
  now += 3000;
  f.calls.length = 0;
  assert.equal((await refresh(f))[0].observations[0].tokens.output, 9);
  assert.ok(lists(f).some(({ cursor }) => cursor));
  f.calls.length = 0;
  await refresh(f);
  assert.deepEqual(walks(f), []);
  assert.ok(!lists(f).some(({ cursor }) => cursor));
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
  assert.equal(f.paths.length, 10);
  assert.equal(f.processes.length, 1);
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

test("listing keeps the app-server until every waiting reader aborts", { timeout: 2000 }, async () => {
  const listing = deferred(), release = deferred();
  const first = new AbortController(), second = new AbortController();
  const f = fixture([], new Map(), { list: () => { listing.resolve(); return release.promise; } });
  const pending = f.usage(agent, { since, signal: first.signal });
  const other = f.usage({ ...agent, key: "another-membership" }, { since, signal: second.signal });
  await listing.promise;
  first.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(f.processes[0].ended, false);
  second.abort();
  await assert.rejects(other, { name: "AbortError" });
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

const limit = "Too many processes are running";
const waited = (f, offset = 0, stop = signal()) => f.usage(agent, { since: since + offset, signal: stop, waiting: true });
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("usage limits survive native and wrapped refusals, other failures stay private", async () => {
  for (const waiting of [undefined, false, true]) {
    for (const error of [limit, new Error(limit), new Error(limit + " private")]) {
      const attempts = [];
      const f = fixture([], new Map(), { admit(room) { attempts.push(room); throw error; } });
      const limited = error === limit || error.message === limit;
      await assert.rejects(f.usage(agent, { since, waiting, signal: signal() }),
        { message: limited ? limit : "Could not read Codex with MCP usage." });
      assert.equal(attempts[0], undefined);
      assert.equal(attempts.length, waiting && limited ? 2 : 1);
      if (attempts.length === 2) assert.ok(attempts[1].signal instanceof AbortSignal);
    }
  }
});

test("waited usage opens in parallel with free slots", async () => {
  const gate = deferred();
  const f = fixture([], new Map(), { open: () => gate.promise });
  const reads = Promise.all([waited(f), waited(f, 1)]);
  await flush();
  assert.equal(f.processes.length, 2);
  gate.resolve();
  await reads;
});

test("waited usage releases a room turn only after exit and skips cancelled turns", async () => {
  const gate = deferred(), cancel = new AbortController();
  let initial = 0, retries = 0, exits = 0;
  const f = fixture([], new Map(), {
    admit(room) {
      if (!room) { initial++; throw limit; }
      assert.equal(retries++, exits);
    },
    async exit() { await gate.promise; exits++; },
  });
  const reads = Promise.allSettled(Array.from({ length: 6 }, (_, i) => waited(f, i, i === 2 ? cancel.signal : signal())));
  await flush();
  assert.equal(initial, 6);
  assert.equal(retries, 1);
  assert.equal(f.processes[0].ended, true);
  cancel.abort();
  gate.resolve();
  assert.deepEqual((await reads).map((r) => r.reason?.name ?? r.value), [[], [], "AbortError", [], [], []]);
  assert.equal(exits, 5);
  assert.equal(retries, 5);
});

test("a queued room turn cancels immediately when only a background reader remains", async () => {
  const gate = deferred(), cancel = new AbortController();
  let retries = 0;
  const f = fixture([], new Map(), {
    admit(room) {
      if (!room) throw limit;
      retries++;
    },
    exit: () => gate.promise,
  });
  const active = waited(f);
  const background = assert.rejects(f.usage(agent, { since: since + 1, signal: signal() }), { message: limit });
  const queued = waited(f, 1, cancel.signal);
  await flush();
  cancel.abort();
  await assert.rejects(queued, { name: "AbortError" });
  await background;
  assert.equal(retries, 1);
  gate.resolve();
  await active;
});

test("waiters join a background scan and only the last departure cancels room", async () => {
  const first = new AbortController(), second = new AbortController(), attempts = [];
  const f = fixture([], new Map(), { admit(room) {
    attempts.push(room);
    if (!room) throw new Error(limit);
    return new Promise((_, reject) => room.signal.addEventListener("abort", () => reject(room.signal.reason)));
  } });
  const background = assert.rejects(f.usage(agent, { since, signal: signal() }), { message: limit });
  const a = waited(f, 0, first.signal).catch(e => e), b = waited(f, 0, second.signal).catch(e => e);
  await flush();
  assert.equal(attempts.length, 2);
  first.abort();
  assert.equal((await a).name, "AbortError");
  assert.equal(attempts[1].signal.aborted, false);
  second.abort();
  assert.equal(attempts[1].signal.aborted, true);
  assert.equal((await b).name, "AbortError");
  await background;
  assert.equal(f.processes.length, 0);
});

test("a waited read joining around background refusal always gets a room attempt", async () => {
  for (let delay = 0; delay < 10; delay++) {
    const attempts = [];
    const f = fixture([], new Map(), { admit(room) {
      attempts.push(room);
      if (!room) throw limit;
    } });
    const background = f.usage(agent, { since, signal: signal() }).catch(e => e.message);
    for (let i = 0; i < delay; i++) await Promise.resolve();
    const other = { key: "c".repeat(64), pubkey: "c".repeat(64) };
    const results = await Promise.all([waited(f), f.usage(other, { since, waiting: true, signal: signal() })]);
    assert.deepEqual(results, [[], []]);
    assert.equal(attempts.filter(Boolean).length, 1);
    assert.equal(f.processes.length, 1);
    assert.deepEqual(await background, attempts.length === 2 ? [] : limit);
  }
});

test("last waiter leaving after a room spawn keeps a background reader running", async () => {
  const gate = deferred(), cancel = new AbortController();
  const f = fixture([], new Map(), {
    admit(room) { if (!room) throw limit; },
    list: () => gate.promise,
  });
  const background = f.usage(agent, { since, signal: signal() });
  const pending = waited(f, 0, cancel.signal);
  await flush();
  cancel.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(f.processes[0].ended, false);
  gate.resolve({ data: [], nextCursor: null });
  assert.deepEqual(await background, []);
  assert.equal(f.processes.length, 1);
});

test("a late room spawn keeps its turn between kill acknowledgement and process exit", { timeout: 2000 }, async () => {
  const spawn = deferred(), exit = deferred(), cancel = new AbortController();
  let retries = 0;
  const f = fixture([], new Map(), {
    admit(room) {
      if (!room) throw limit;
      retries++;
    },
    open: () => spawn.promise,
    afterKill: exit.promise,
  });
  const first = waited(f, 0, cancel.signal);
  const second = waited(f, 1);
  await flush();
  assert.equal(retries, 1);
  cancel.abort();
  await assert.rejects(first, { name: "AbortError" });
  spawn.resolve();
  await flush();
  assert.ok(f.processes[0].killed);
  assert.equal(retries, 1);
  exit.resolve();
  await f.processes[0].exited;
  assert.deepEqual(await second, []);
  assert.equal(retries, 2);
});

test("aborting room acquisition reaps a late process", async () => {
  const gate = deferred(), cancel = new AbortController();
  let roomSignal;
  const f = fixture([], new Map(), { admit(room) {
    if (!room) throw limit;
    roomSignal = room.signal;
  }, open: () => gate.promise });
  const result = waited(f, 0, cancel.signal).catch(e => e);
  await flush();
  cancel.abort();
  assert.equal((await result).name, "AbortError");
  assert.ok(roomSignal.aborted);
  gate.resolve();
  await f.processes[0].exited;
  assert.ok(f.processes[0].killed);
});

test("usage ignores overlapping ticks and abort during a pending revision", async (t) => {
  const gate = deferred(), hashing = deferred(), cancel = new AbortController();
  const callbacks = [];
  let tick;
  t.mock.method(globalThis, "setInterval", fn => tick = fn);
  const clear = t.mock.method(globalThis, "clearInterval", () => {});
  const digest = t.mock.method(crypto.subtle, "digest", () => hashing.promise);
  const f = fixture([thread("slow"), thread("fast")], new Map([["/fast.jsonl", root(used({ output_tokens: 4 }))]]),
    { read: path => path === "/slow.jsonl" ? gate.promise : undefined });
  const pending = f.usage(agent, { since, signal: cancel.signal, partial: rows => callbacks.push(rows) });
  await flush();
  const first = tick();
  await tick();
  assert.equal(digest.mock.callCount(), 1);
  cancel.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(clear.mock.callCount(), 1);
  gate.resolve();
  hashing.resolve(new ArrayBuffer(32));
  await first;
  await tick();
  assert.deepEqual(callbacks, []);
});

test("usage streams changed owner projections and clears timers on abort and completion", async (t) => {
  const digest = t.mock.method(crypto.subtle, "digest");
  const timers = new Set(), gate = deferred(), cancel = new AbortController();
  t.mock.method(globalThis, "setInterval", (tick, ms) => {
    assert.equal(ms, 1000);
    timers.add(tick);
    return tick;
  });
  t.mock.method(globalThis, "clearInterval", tick => timers.delete(tick));
  const tick = () => Promise.all([...timers].map(fn => fn()));
  let readable = true;
  const missingGate = deferred();
  const f = fixture([thread("slow"), thread("fast"), thread("missing", { cwd: "/dir" })],
    new Map(["fast", "slow"].map(id => ["/" + id + ".jsonl", root(used({ output_tokens: 4 }))])), {
      read(path) {
        if (path === "/slow.jsonl") return gate.promise;
        if (path === "/missing.jsonl") return missingGate.promise;
      },
      savedSessions: () => [{ threadId: "missing", cwd: "/dir", channelId: "channel" }],
      ownerReadable: () => readable,
    });
  const seen = [], other = [];
  const result = f.usage(agent, { since, signal: signal(), partial(rows) { seen.push(rows); throw Error("consumer"); } });
  const unowned = f.usage({ ...agent, pubkey: "c".repeat(64) },
    { since, signal: cancel.signal, partial: rows => other.push(rows) });
  await tick();
  assert.deepEqual(seen, []);
  await flush();
  await tick();
  await tick();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].map(s => s.id), ["fast"]);
  missingGate.resolve();
  await flush();
  await tick();
  assert.equal(digest.mock.callCount(), 2);
  assert.deepEqual(seen[1].map(s => s.id), ["fast", "missing"]);
  assert.equal(seen[0][0].channelId, "channel");
  cancel.abort();
  await assert.rejects(unowned, { name: "AbortError" });
  assert.equal(timers.size, 1);
  readable = false;
  await tick();
  assert.equal(seen.length, 3);
  assert.deepEqual(other, []);
  gate.resolve();
  const final = await result;
  assert.equal(digest.mock.callCount(), 5);
  assert.equal(final.length, 3);
  assert.deepEqual(seen[2], final.filter(s => s.id !== "slow"));
  for (const { revision, ...row } of seen[2]) {
    assert.equal(row.channelId, undefined);
    assert.equal(revision, createHash("sha256").update(JSON.stringify(row)).digest("hex"));
  }
  assert.equal(timers.size, 0);
  assert.equal(f.processes.length, 1);
});
