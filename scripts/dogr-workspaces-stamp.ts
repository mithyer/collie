// Release-time integration of Dogr's shared workspace document; upstream stays untouched.
// TEST:scripts/dogr-workspaces-stamp.test.ts

/**
 * Inserts a complete integration exactly once, refusing upstream drift or partial stamping.
 * @param source Current upstream file contents.
 * @param anchor Unique insertion point.
 * @param addition Complete Dogr addition, including its marker.
 * @returns The fully stamped source.
 */
function insert(source: string, anchor: string, addition: string): string {
  const marker = addition.split("\n")[0]!;
  if (source.includes(marker)) {
    if (!source.includes(addition)) throw new Error("partial Dogr workspace integration");
    return source;
  }
  if (source.split(anchor).length !== 2) throw new Error("Dogr workspace anchor changed");
  return source.replace(anchor, `${addition}${anchor}`);
}

/**
 * Adds the restricted transport to the existing client; no new socket configuration is introduced.
 * @param source Upstream client source.
 * @returns Stamped source.
 */
export function stampDogrWorkspaceClient(source: string): string {
  return insert(source, "  private call(method: string, params: JsonObject = {}, timeoutMs = this.timeoutMs): Promise<JsonValue> {", `  // Dogr workspace RPC: the route fixes the document and validates all HTTP input.
  /**
   * Calls hello or the versioned Dogr document on this client's own session.
   * @param method The restricted workspace operation; terminal.list serves the seen sync (bridge/dogr-seen.ts) only.
   * @param params Fixed, validated document parameters.
   * @returns The owning core's answer.
   */
  dogrWorkspaceCall(method: "hello" | "doc.get" | "doc.set" | "terminal.list", params: JsonObject): Promise<JsonValue> {
    return this.call(method, params);
  }

`);
}

/**
 * Publishes an opt-in adapter method, rather than inferring support from a mux name.
 * @param source Upstream adapter source.
 * @returns Stamped source.
 */
export function stampDogrWorkspaceAdapter(source: string): string {
  const imported = insert(source, 'import { randomUUID } from "node:crypto";', `// Dogr workspace adapter transport types.
import { dogrWorkspaceRPC, type DogrWorkspaceRPC } from "../../dogr-workspaces-rpc.ts";
`);
  return insert(imported, "  async snapshot(): Promise<MuxSnapshot> {", `  // Dogr workspace bridge: reuse the actual resolved session's client.
  /**
   * Forwards a fixed workspace call; older clients fail closed.
   * @param args The restricted method and validated document parameters.
   * @returns The owning core's answer.
   */
  dogrWorkspaceCall(...args: Parameters<DogrWorkspaceRPC["dogrWorkspaceCall"]>): ReturnType<DogrWorkspaceRPC["dogrWorkspaceCall"]> {
    const rpc = dogrWorkspaceRPC(this.rpc);
    if (!rpc) return Promise.reject(new Error("Dogr workspace RPC unavailable"));
    return rpc.dogrWorkspaceCall(...args);
  }

`);
}

/**
 * Preserves the extension across the standard decorator chain, binding calls to the original adapter.
 * @param source Upstream mux port source.
 * @returns Stamped source.
 */
export function stampDogrWorkspaceDecorators(source: string): string {
  const imported = insert(source, "// THE MUX PORT — everything Collie needs from a multiplexer, in Collie's words.", `// Dogr workspace optional-method forwarding.
import { carryDogrWorkspaceRPC } from "../dogr-workspaces-rpc.ts";
`);
  return insert(imported, "  return methods;", `  // Keep the optional Dogr method through beacons/hints without widening the upstream mux contract.
  Object.assign(methods, carryDogrWorkspaceRPC(adapter));
`);
}

/**
 * Wires the route behind Collie's device permission gate and session resolution.
 * @param source Upstream server source.
 * @returns Stamped source.
 */
export function stampDogrWorkspacesRoute(source: string): string {
  const imported = insert(source, 'import { parseWorktreeFolderBody, saveWorktreeFolder, worktreeFolderAnswer } from "./worktree-folder-route.ts";', `// Dogr shared workspace document route.
import { dogrWorkspacesRoute } from "./dogr-workspaces-route.ts";
`);
  return insert(imported, "    // ── Structural creates: new tab / new space (each opens a fresh shell pane) ──", `    // Dogr workspace metadata: permissions precede all core reads and writes.
    if (pathname === "/api/dogr/workspaces") {
      const denied = caller.gate(req.method === "GET" ? "read" : "write");
      if (denied) return denied;
      if (new URL(req.url).searchParams.has("host")) return Response.json({ code: "unsupported" }, { status: 501 });
      const resolved = await caller.resolve();
      if (resolved instanceof Response) return resolved;
      const answer = await dogrWorkspacesRoute(req, resolved.herdr);
      answer.headers.set("cache-control", "no-store");
      return answer;
    }

`);
}
