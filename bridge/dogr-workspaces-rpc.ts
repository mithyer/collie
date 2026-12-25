// Optional Dogr transport carried through Collie's adapter decorators without changing upstream files.
// TEST:bridge/dogr-workspaces-route.test.ts, bridge/dogr-seen.test.ts, scripts/dogr-workspaces-stamp.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module verifies one explicitly installed method at the adapter boundary. */
import type { JsonObject, JsonValue } from "./json.ts";
import type { HcRpc } from "./mux/herdr-core/client.ts";
import type { MuxAdapter } from "./mux/types.ts";

/** Only these calls are exposed internally; an HTTP caller cannot select an RPC or document. */
export interface DogrWorkspaceRPC {
  /**
   * Calls the owning session through the adapter's existing connection.
   * @param method One of the workspace transport operations. `terminal.list` is a read for the seen sync
   *   (bridge/dogr-seen.ts), which learns from it when each terminal's status last changed, and for `GET /api/dogr/commanders`
   *   (bridge/dogr-commander-route.ts), which passes on chosen labels only and never a terminal record.
   * @param params Fixed document parameters, never arbitrary HTTP input.
   * @returns The owning core's answer.
   */
  dogrWorkspaceCall(method: "hello" | "doc.get" | "doc.set" | "terminal.list", params: JsonObject): Promise<JsonValue>;
}

/** Adapters/clients explicitly opt in; unsupported test doubles may omit the method. */
export type WorkspaceHost = MuxAdapter | HcRpc | Partial<DogrWorkspaceRPC>;

/** Checks the callable opt-in method instead of inferring support from a multiplexer name. */
function supportsWorkspaceRPC(value: WorkspaceHost): value is DogrWorkspaceRPC {
  return "dogrWorkspaceCall" in value && typeof value.dogrWorkspaceCall === "function";
}

/**
 * Resolves an installed transport, never a guessed default socket.
 * @param value The resolved adapter or its existing client.
 * @returns The restricted transport or null when unsupported.
 */
export function dogrWorkspaceRPC(value: WorkspaceHost): DogrWorkspaceRPC | null {
  return supportsWorkspaceRPC(value) ? value : null;
}

/**
 * Carries the optional method through every decorator while preserving its original receiver.
 * @param adapter The adapter about to be wrapped by beacons, hints, or another standard decorator.
 * @returns Only the installed optional method, or an empty set for unsupported adapters.
 */
export function carryDogrWorkspaceRPC(adapter: WorkspaceHost): Partial<DogrWorkspaceRPC> {
  const rpc = dogrWorkspaceRPC(adapter);
  return rpc === null ? {} : { dogrWorkspaceCall: rpc.dogrWorkspaceCall.bind(rpc) };
}
