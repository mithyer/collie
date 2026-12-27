// A scripted transport only, never the owner's core.
import { expect, test } from "bun:test";
import { CLAIMS_SCHEMA } from "./dogr-commander.ts";
import { dogrCommandersRoute } from "./dogr-commander-route.ts";
import type { DogrWorkspaceRPC } from "./dogr-workspaces-rpc.ts";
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
