// Contract tests use a scripted RPC only, never the owner's core.
import { expect, test } from "bun:test";
import { dogrWorkspacesRoute, validDogrWorkspace, type DogrWorkspaceRPC } from "./dogr-workspaces-route.ts";
import { HcError } from "./mux/herdr-core/client.ts";
import type { JsonValue } from "./json.ts";
import { carryDogrWorkspaceRPC } from "./dogr-workspaces-rpc.ts";

/** A schema shared with desktop, including the empty parent and mixed child order. */
const value = { schema: 1, layout: { order: ["main"], cards: { main: { alias: "Project", hollow: "/made-up", tabs: ["tab:one", "worktree:child"] }, child: { parent: "main" } } } };
/** Builds one document request; all values here are made-up and contain no pairing material. */
function request(body?: JsonValue): Request {
  return new Request("http://local/api/dogr/workspaces", body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
}

test("optional transport survives multiple decorators with its original receiver", async () => {
  // A prototype method needs its receiver; copying the unbound method would lose the owning client.
  class Adapter implements DogrWorkspaceRPC {
    /** Made-up stable identity used to detect a lost receiver. */
    readonly identity = "core-a";
    /** Returns the original receiver's identity without using a real socket. */
    async dogrWorkspaceCall(): Promise<JsonValue> { return { core: { id: this.identity } }; }
  }
  const first = { ...carryDogrWorkspaceRPC(new Adapter()) };
  const second = { ...carryDogrWorkspaceRPC(first) };
  expect(await second.dogrWorkspaceCall?.("hello", {})).toEqual({ core: { id: "core-a" } });
  expect(carryDogrWorkspaceRPC({})).toEqual({});
});

test("reads desktop schema and refuses unknown fields or adapters", async () => {
  const rpc: DogrWorkspaceRPC = { async dogrWorkspaceCall(method) { return method === "hello" ? { core: { id: "core-a" } } : { version: 3, value }; } };
  expect(await (await dogrWorkspacesRoute(request(), rpc)).json()).toEqual({ coreID: "core-a", version: 3, value });
  expect((await dogrWorkspacesRoute(request(), {})).status).toBe(501);
  expect(validDogrWorkspace({ ...value, future: true })).toBe(false);
  expect(validDogrWorkspace({ schema: 1, layout: { order: [], cards: { bad: { future: true } } } })).toBe(false);
});

test("writes only the fixed document and preserves conflict and identity failures", async () => {
  let writes = 0;
  const rpc: DogrWorkspaceRPC = { async dogrWorkspaceCall(method, params) {
    if (method === "hello") return { core: { id: "core-a" } };
    expect(method).toBe("doc.set");
    expect(params).toEqual({ name: "dogr-workspaces", version: 3, value });
    writes++;
    throw new HcError("conflict", "private output must not be sent");
  } };
  expect((await dogrWorkspacesRoute(request({ coreID: "other", version: 3, value }), rpc)).status).toBe(409);
  expect(writes).toBe(0);
  const response = await dogrWorkspacesRoute(request({ coreID: "core-a", version: 3, value }), rpc);
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ code: "conflict" });
  expect(writes).toBe(1);
});

test("acknowledges accepted writes, null initialization and unknown schema safely", async () => {
  const rpc: DogrWorkspaceRPC = { async dogrWorkspaceCall(method) {
    return method === "hello" ? { core: { id: "core-a" } } : { version: 4 };
  } };
  expect(await (await dogrWorkspacesRoute(request({ coreID: "core-a", version: 3, value }), rpc)).json()).toEqual({ coreID: "core-a", version: 4, value });
  const blank: DogrWorkspaceRPC = { async dogrWorkspaceCall(method) { return method === "hello" ? { core: { id: "core-a" } } : { version: 0, value: null }; } };
  expect((await dogrWorkspacesRoute(request(), blank)).status).toBe(200);
  const future: DogrWorkspaceRPC = { async dogrWorkspaceCall(method) { return method === "hello" ? { core: { id: "core-a" } } : { version: 1, value: { schema: 2 } }; } };
  expect((await dogrWorkspacesRoute(request(), future)).status).toBe(422);
});
