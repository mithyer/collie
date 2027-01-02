// A scripted transport only, never the owner's core.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAIMS_SCHEMA } from "./dogr-commander.ts";
import { dogrCommanderAskRoute, dogrCommandersRoute } from "./dogr-commander-route.ts";
import type { DogrWorkspaceRPC } from "./dogr-workspaces-rpc.ts";
import ASKS from "./fixtures/dogr-commander/asks.json";
import type { JsonObject, JsonValue } from "./json.ts";

/** A made-up text in the shape of an access token. */
const SECRET = `ghp_${"a1B2".repeat(9)}`;

/** Terminals with everything a core tells about them, so that a leak would show. */
const terminals: JsonValue = [
  {
    address: "t1", name: "private name", state: "live", cwd: "/private/folder", title: "private title",
    labels: { "herdr.space": "sp-1", "herdr.tab": "tb-1", where: "private / 1" },
    status: { app: "dgrm", state: "blocked", msg: "private question" },
    foreground: { name: "node", cwd: "/private/folder", argv: ["node", "/private/dgrm", "--private"] },
  },
  {
    address: "t2", name: "", state: "live", cwd: "/private/folder", title: "private title",
    labels: { "herdr.space": "sp-1.w1", "herdr.tab": "tb-2", "dogr.commander": "sp-1", "dogr.role": "coder", "dogr.task": SECRET, other: "private label" },
    status: { app: "pi", state: "working" }, foreground: { name: "node", argv: ["pi", "private prompt"] },
  },
];

/** A core with this claims document, which counts its calls. */
function core(value: JsonValue, listed: JsonValue = { terminals }) {
  const calls: [string, JsonObject][] = [];
  const rpc: DogrWorkspaceRPC = {
    async dogrWorkspaceCall(method, params) {
      calls.push([method, params]);
      return method === "doc.get" ? { version: value === null ? 0 : 1, value } : listed;
    },
  };
  return { rpc, calls };
}

/** The document with one claim. */
const claimed: JsonObject = { schema: CLAIMS_SCHEMA, spaces: { "sp-1": { terminal: "t1", pid: 7, token: "private token", since: 0 } } };

const root = realpathSync(mkdtempSync(join(tmpdir(), "dogr-asks-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A core whose commander wrote this file; the texts and the ids in it are dgrm's own, see `made` in the fixture. */
function asking(file: JsonObject): DogrWorkspaceRPC {
  const folder = join(root, "dogr-pi-commander", "0123456789abcdef");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "ask.json"), JSON.stringify(file), { mode: 0o600 });
  return core({ schema: CLAIMS_SCHEMA, spaces: { "sp-1": { terminal: "t1", pid: 7, token: ASKS.token, since: 0, folder } } }).rpc;
}

/** Every text of the open question in a file, without its ids and its kind. */
function wordsOf(file: JsonObject): string[] {
  const words: string[] = [];
  JSON.stringify(file.open ?? null, (name, value) => {
    if (name === "id" || name === "kind") return undefined;
    if (Object(value) !== value) words.push(String(value));
    return value;
  });
  return words.filter((word) => /[a-z]{3}/iu.test(word) && !["true", "false", "null"].includes(word));
}

test("the list says that there is a question and no word of it", async () => {
  const asks: Record<string, JsonValue> = {};
  for (const [name, file] of Object.entries(ASKS.files)) {
    const text = await (await dogrCommandersRoute(asking(file), false)).text();
    const [commander] = JSON.parse(text).commanders;
    expect([name, commander.features]).toEqual([name, ["agents", "ask"]]);
    asks[name] = commander.ask ?? null;
    for (const said of [...wordsOf(file), ASKS.token, root, "folder", "place"]) expect(text.includes(JSON.stringify(said).slice(1, -1))).toBe(false);
  }
  expect(wordsOf(ASKS.files.card)).toEqual(["Push", "origin main\n\n2 commits", "Yes"]);
  const { form, card, local, plugin, permission } = ASKS.files;
  const single = (open: { readonly id: string }, kind: string) => ({ id: open.id, kind, count: 1, aside: false });
  expect(asks).toEqual({
    nothing: null,
    closed: null,
    form: { id: form.open.id, kind: "form", count: 2, aside: false },
    aside: { id: form.open.id, kind: "form", count: 2, aside: true },
    card: single(card.open, "card"),
    permission: single(permission.open, "card"),
    plugin: single(plugin.open, "card"),
    local: single(local.open, "local"),
  });
});

test("the list says which version runs and whether it can restart as a newer one", async () => {
  const renewal = { version: "0.9.64", step: "offered", failed: "check" };
  const first = async (more: JsonObject) => {
    const { commanders } = await (await dogrCommandersRoute(asking({ ...ASKS.files.nothing, ...more }), true)).json();
    const { features, version, renewal: offered } = commanders[0];
    return { features, version, renewal: offered };
  };
  expect(await first({ version: "0.9.63", renewal })).toEqual({ features: ["agents", "ask", "renew"], version: "0.9.63", renewal });
  expect(await first({ version: "0.9.63" })).toEqual({ features: ["agents", "ask", "renew"], version: "0.9.63", renewal: undefined });
  // An older dgrm does not say its version.
  expect(await first({})).toEqual({ features: ["agents", "ask"], version: undefined, renewal: undefined });
});

test("the whole question, with the time that is left", async () => {
  const read = async (file: JsonObject, now = 0) => {
    const response = await dogrCommanderAskRoute(asking(file), "t1", true, () => now);
    expect([response.status, response.headers.get("cache-control")]).toEqual([200, "no-store"]);
    return response.json();
  };
  const { form, card, local, nothing, closed } = ASKS.files;
  const { answersAt, ...asked } = form.open;
  expect(await read(form, answersAt - 59_100)).toEqual({ paneId: "t1", closed: [], ask: { ...asked, secondsLeft: 60 } });
  // The time is over, and dgrm is about to answer.
  expect((await read(form, answersAt + 5_000)).ask.secondsLeft).toBe(0);
  const { answersAt: _at, ...shown } = card.open;
  expect((await read(card, answersAt)).ask).toEqual({ ...shown, secondsLeft: 0 });
  expect(await read(local)).toEqual({ paneId: "t1", closed: local.closed, ask: local.open });
  expect(await read(nothing)).toEqual({ paneId: "t1", closed: [] });
  expect(await read(closed)).toEqual({ paneId: "t1", closed: closed.closed });
});

test("a commander whose question cannot be read has no such word, and says so when it is asked", async () => {
  const code = async (rpc: Partial<DogrWorkspaceRPC>, pane: string | null = "t1") => {
    const response = await dogrCommanderAskRoute(rpc, pane, true);
    return [response.status, await response.text()];
  };
  // An older dgrm without a folder in its claim, and a file of another start.
  for (const rpc of [core(claimed).rpc, asking({ ...ASKS.files.form, token: "another" })]) {
    const { commanders } = await (await dogrCommandersRoute(rpc, true)).json();
    expect([commanders[0].features, "ask" in commanders[0]]).toEqual([["agents"], false]);
    expect(await code(rpc)).toEqual([404, '{"code":"no_ask"}']);
  }
  const fine = asking(ASKS.files.form);
  // The pane of one of its agents, and a pane that is not there.
  for (const pane of ["t2", "t9"]) expect(await code(fine, pane)).toEqual([404, '{"code":"no_commander"}']);
  for (const pane of [null, ""]) expect(await code(fine, pane)).toEqual([400, '{"code":"invalid"}']);
  expect(await code({})).toEqual([501, '{"code":"unsupported"}']);
  expect(await code(core({ schema: "dogr-pi-commander.claims/2" }).rpc)).toEqual([422, '{"code":"unsupported_schema"}']);
  expect(await code(core(claimed, { wrong: true }).rpc)).toEqual([502, '{"code":"unavailable"}']);
});

test("answers the chosen fields and nothing else of the terminals", async () => {
  const { rpc, calls } = core(claimed);
  const response = await dogrCommandersRoute(rpc, false);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  expect(JSON.parse(text)).toEqual({
    commanders: [{ paneId: "t1", workspaceId: "sp-1", reportsState: true, features: ["agents"], agents: [{ paneId: "t2", role: "coder", taskId: SECRET }] }],
  });
  expect(text).not.toContain("private");
  expect(calls).toEqual([["doc.get", { name: "dogr-pi-commander" }], ["terminal.list", {}]]);
});

test("masks the words of the labels when the bridge redacts", async () => {
  const text = await (await dogrCommandersRoute(core(claimed).rpc, true)).text();
  expect(text).not.toContain(SECRET);
  expect(text).toContain('"role":"coder"');
  expect(text).toContain('"paneId":"t2"');
});

test("a machine without a commander answers an empty list and lists no terminals", async () => {
  for (const value of [null, { schema: CLAIMS_SCHEMA, spaces: {} }]) {
    const { rpc, calls } = core(value);
    const response = await dogrCommandersRoute(rpc, true);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ commanders: [] });
    expect(calls).toHaveLength(1);
  }
});

test("a malformed answer of the core is no answer: never an empty list, never an unknown form", async () => {
  const listed: JsonValue = { schema: CLAIMS_SCHEMA, spaces: {} };
  const malformed: JsonValue[] = [
    null, "text", 7, [], {}, { value: null }, { value: listed },
    { version: null, value: null }, { version: "1", value: listed }, { version: -1, value: null }, { version: 1.5, value: listed },
  ];
  for (const bad of malformed) {
    const rpc: DogrWorkspaceRPC = { dogrWorkspaceCall: () => Promise.resolve(bad) };
    const response = await dogrCommandersRoute(rpc, false);
    expect([bad, response.status, await response.text()]).toEqual([bad, 502, '{"code":"unavailable"}']);
  }
});

test("says what it cannot do, never with the core's own words", async () => {
  const code = async (response: Response): Promise<[number, string]> => [response.status, await response.text()];
  // A multiplexer without the Dogr transport.
  expect(await code(await dogrCommandersRoute({}, true))).toEqual([501, '{"code":"unsupported"}']);
  expect(await code(await dogrCommandersRoute(core({ schema: "dogr-pi-commander.claims/2" }).rpc, true))).toEqual([422, '{"code":"unsupported_schema"}']);
  expect(await code(await dogrCommandersRoute(core(claimed, { wrong: true }).rpc, true))).toEqual([502, '{"code":"unavailable"}']);
  const down: DogrWorkspaceRPC = { dogrWorkspaceCall: () => Promise.reject(new Error("private output")) };
  expect(await code(await dogrCommandersRoute(down, true))).toEqual([502, '{"code":"unavailable"}']);
});
