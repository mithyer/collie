// `GET /api/dogr/commanders`: which spaces have a commander (`dgrm`) and which panes it directs. Read only.
// The dispatcher (stamped into server.ts by scripts/dogr-commander-stamp.ts) runs the read gate and resolves the session, and with it
// a crew member, before it calls this.
// TEST:bridge/dogr-commander-route.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module parses untrusted core JSON. */
import { commandersIn, CLAIMS_DOCUMENT, parseCommanderClaims, type CommanderPane, type DirectedPane } from "./dogr-commander.ts";
import { dogrWorkspaceRPC, type DogrWorkspaceRPC, type WorkspaceHost } from "./dogr-workspaces-rpc.ts";
import type { JsonValue } from "./json.ts";
import { parseTerminal, type WireTerminal } from "./mux/herdr-core/client.ts";
import { redactText } from "./redact.ts";

/**
 * What a client can do with a commander of this build, as words, so that no client ever compares versions. A client ignores a word it
 * does not know and hides what has no word. `agents`: the list of the panes it directs is complete.
 */
export const COMMANDER_FEATURES: readonly string[] = ["agents"];

/** One commander on the wire. Fields are only ever added. */
export interface CommanderWire extends CommanderPane {
  /** See {@link COMMANDER_FEATURES}. */
  readonly features: readonly string[];
}

/** An answer no browser or proxy keeps. */
function answer(body: { readonly commanders: readonly CommanderWire[] } | { readonly code: string }, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** Whether a `doc.get` answer has the version every document has; 0 stands for one that nobody wrote yet. */
function hasVersion(value: JsonValue): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Number.isSafeInteger(value.version) && Number(value.version) >= 0;
}

/** The terminals of a `terminal.list` answer. */
function terminalsOf(value: JsonValue): WireTerminal[] {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !Array.isArray(value.terminals)) throw new Error("invalid terminal list");
  return value.terminals.map(parseTerminal);
}

/** A directed pane while {@link masked} fills it. */
type MutableDirectedPane = { -readonly [K in keyof DirectedPane]: DirectedPane[K] };

/** A directed pane with the words of its labels masked (`COLLIE_REDACT`). The ids of panes are the core's and stay. */
function masked(pane: DirectedPane): DirectedPane {
  const shown: MutableDirectedPane = { paneId: pane.paneId };
  if (pane.role !== undefined) shown.role = redactText(pane.role);
  if (pane.taskId !== undefined) shown.taskId = redactText(pane.taskId);
  return shown;
}

/** One commander as it is sent. Every field is named here, so that nothing new gets out by itself. */
function wire(commander: CommanderPane, redact: boolean): CommanderWire {
  return {
    paneId: commander.paneId,
    workspaceId: commander.workspaceId,
    reportsState: commander.reportsState,
    features: COMMANDER_FEATURES,
    agents: redact ? commander.agents.map(masked) : commander.agents,
  };
}

/**
 * Reads which commanders run on one core.
 * @param rpc The session's own core.
 * @returns The commanders, or `null` for claims in a form this build does not know.
 * @throws When the core does not answer, or its answer is malformed.
 */
// TEST:bridge/dogr-commander-route.test.ts
export async function readCommanders(rpc: DogrWorkspaceRPC): Promise<CommanderPane[] | null> {
  const document = await rpc.dogrWorkspaceCall("doc.get", { name: CLAIMS_DOCUMENT });
  // An answer without a version is a fault of the core, not a machine without commanders and not another form of the claims.
  if (!hasVersion(document)) throw new Error("invalid version");
  const claims = parseCommanderClaims(document);
  if (claims === null) return null;
  // Most machines have no commander: the terminals are not worth a call then.
  return claims.size === 0 ? [] : commandersIn(claims, terminalsOf(await rpc.dogrWorkspaceCall("terminal.list", {})));
}

/**
 * Answers which commanders run in one session.
 * @param adapter The resolved session's adapter.
 * @param redact Whether this bridge masks secret shapes (`COLLIE_REDACT`).
 * @returns `{ commanders }`, empty when there is none; 501 `unsupported` for a multiplexer without the Dogr transport, 422
 *   `unsupported_schema` for claims in a form this build does not know, 502 `unavailable` when the core does not answer or its
 *   answer is malformed. No error carries the core's own words.
 */
// TEST:bridge/dogr-commander-route.test.ts
export async function dogrCommandersRoute(adapter: WorkspaceHost, redact: boolean): Promise<Response> {
  const rpc = dogrWorkspaceRPC(adapter);
  if (rpc === null) return answer({ code: "unsupported" }, 501);
  try {
    const found = await readCommanders(rpc);
    if (found === null) return answer({ code: "unsupported_schema" }, 422);
    return answer({ commanders: found.map((commander) => wire(commander, redact)) });
  } catch {
    return answer({ code: "unavailable" }, 502);
  }
}
