// `GET /api/dogr/commanders`: which spaces have a commander (`dgrm`) and which panes it directs, and whether it asks something.
// `GET /api/dogr/commander/ask?pane=<id>`: the whole question that is open in one of them. Both are read only.
// The dispatcher (stamped into server.ts by scripts/dogr-commander-stamp.ts) runs the read gate and resolves the session, and with it
// a crew member, before it calls this.
// TEST:bridge/dogr-commander-route.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module parses untrusted core JSON. */
import { commandersIn, CLAIMS_DOCUMENT, parseCommanderClaims, type CommanderPane, type DirectedPane } from "./dogr-commander.ts";
import { askSummary, askWire, readAsk, type AskSummary, type AskWire, type ClosedAsk, type Renewal } from "./dogr-commander-ask.ts";
import { dogrWorkspaceRPC, type DogrWorkspaceRPC, type WorkspaceHost } from "./dogr-workspaces-rpc.ts";
import type { JsonValue } from "./json.ts";
import { parseTerminal, type WireTerminal } from "./mux/herdr-core/client.ts";
import { redactText } from "./redact.ts";

/**
 * What a client can do with a commander of this build, as words, so that no client ever compares versions. A client ignores a word it
 * does not know and hides what has no word. `agents`: the list of the panes it directs is complete. A single commander can have
 * more of them ({@link ASK_FEATURE}, {@link RENEW_FEATURE}).
 */
export const COMMANDER_FEATURES: readonly string[] = ["agents"];
/** The word of a commander whose questions can be read here now, also while it asks nothing. */
export const ASK_FEATURE = "ask";
/** The word of a commander that says its version and takes the request to restart as the installed one. `renewal` says whether it can now. */
export const RENEW_FEATURE = "renew";

/** One commander on the wire. Fields are only ever added. */
export interface CommanderWire extends Omit<CommanderPane, "place"> {
  /** See {@link COMMANDER_FEATURES}. */
  readonly features: readonly string[];
  /** What waits for the user; absent when nothing does. */
  readonly ask?: AskSummary;
  /** The version of `dgrm` that runs; absent for one that does not say it. */
  readonly version?: string;
  /** A newer version that is installed, or the change to one that is under way; absent when there is none. */
  readonly renewal?: Renewal;
}

/** The answer about one commander's question. */
export interface CommanderAskWire {
  /** The commander's pane, as it was asked for. */
  readonly paneId: string;
  /** What waits for the user; absent when nothing does. */
  readonly ask?: AskWire;
  /** The last questions that are over, the newest last. */
  readonly closed: readonly ClosedAsk[];
}

/** An answer no browser or proxy keeps. */
function answer(body: { readonly commanders: readonly CommanderWire[] } | CommanderAskWire | { readonly code: string }, status = 200): Response {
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

/** One commander as it is sent, with whether it asks. Every field is named here, so that nothing new gets out by itself. */
async function wire(commander: CommanderPane, redact: boolean): Promise<CommanderWire> {
  const asks = commander.place === undefined ? null : await readAsk(commander.place);
  const { version, renewal, open } = asks ?? {};
  return {
    paneId: commander.paneId,
    workspaceId: commander.workspaceId,
    reportsState: commander.reportsState,
    features: [...COMMANDER_FEATURES, ...(asks === null ? [] : [ASK_FEATURE]), ...(version === undefined ? [] : [RENEW_FEATURE])],
    agents: redact ? commander.agents.map(masked) : commander.agents,
    ...(version === undefined ? null : { version }),
    ...(renewal === undefined ? null : { renewal }),
    ...(open === undefined ? null : { ask: askSummary(open) }),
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
    return answer({ commanders: await Promise.all(found.map((commander) => wire(commander, redact))) });
  } catch {
    return answer({ code: "unavailable" }, 502);
  }
}

/**
 * Finds the commander of a pane.
 * @param adapter The resolved session's adapter.
 * @param paneId The pane; `null` when the request names none.
 * @returns The commander, or the refusal: those of {@link dogrCommandersRoute}, 400 `invalid` without a pane, and 404 `no_commander`
 *   when no commander runs in the pane now.
 */
export async function commanderAt(adapter: WorkspaceHost, paneId: string | null): Promise<CommanderPane | Response> {
  if (paneId === null || paneId === "") return answer({ code: "invalid" }, 400);
  const rpc = dogrWorkspaceRPC(adapter);
  if (rpc === null) return answer({ code: "unsupported" }, 501);
  try {
    const found = await readCommanders(rpc);
    if (found === null) return answer({ code: "unsupported_schema" }, 422);
    return found.find((commander) => commander.paneId === paneId) ?? answer({ code: "no_commander" }, 404);
  } catch {
    return answer({ code: "unavailable" }, 502);
  }
}

/**
 * Answers what a commander asks.
 * @param adapter The resolved session's adapter.
 * @param paneId The commander's pane; `null` when the request names none.
 * @param redact Whether this bridge masks secret shapes (`COLLIE_REDACT`).
 * @param now This computer's clock; only tests give another.
 * @returns A {@link CommanderAskWire}; the refusals of {@link commanderAt}, or 404 `no_ask` for a commander without the word
 *   {@link ASK_FEATURE}.
 */
// TEST:bridge/dogr-commander-route.test.ts[the whole question, with the time that is left]
export async function dogrCommanderAskRoute(adapter: WorkspaceHost, paneId: string | null, redact: boolean, now = Date.now): Promise<Response> {
  const commander = await commanderAt(adapter, paneId);
  if (commander instanceof Response) return commander;
  const asks = commander.place === undefined ? null : await readAsk(commander.place);
  if (asks === null) return answer({ code: "no_ask" }, 404);
  const shown = { paneId: commander.paneId, closed: asks.closed };
  return answer(asks.open === undefined ? shown : { ...shown, ask: askWire(asks.open, redact, now()) });
}
