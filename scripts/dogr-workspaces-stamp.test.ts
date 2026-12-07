// Release hooks are tested against real upstream sources without modifying the checkout.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { stampDogrWorkspaceAdapter, stampDogrWorkspaceClient, stampDogrWorkspaceDecorators, stampDogrWorkspacesRoute } from "./dogr-workspaces-stamp.ts";

test("all workspace additions are idempotent and reject drift or partial insertion", () => {
  for (const [path, stamp] of [
    ["../bridge/server.ts", stampDogrWorkspacesRoute],
    ["../bridge/mux/herdr-core/client.ts", stampDogrWorkspaceClient],
    ["../bridge/mux/herdr-core/adapter.ts", stampDogrWorkspaceAdapter],
    ["../bridge/mux/types.ts", stampDogrWorkspaceDecorators],
  ] as const) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    const result = stamp(source);
    expect(stamp(result)).toBe(result);
    expect(() => stamp("// upstream changed")).toThrow();
    expect(() => stamp(result.replace("dogrWorkspaceCall(...args)", "incomplete(...args)").replace("return this.call(method, params)", "return missing").replace("await dogrWorkspacesRoute(req, resolved.herdr)", "await missing").replace("carryDogrWorkspaceRPC(adapter)", "missing(adapter)"))).toThrow();
  }
});
