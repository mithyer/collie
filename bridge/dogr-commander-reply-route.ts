// `POST /api/dogr/commander/ask?pane=<id>`: an answer from the phone to what a commander asks, a touch that starts its time anew, or the
// request to restart as the installed version of `dgrm`.
// The dispatcher (stamped into server.ts by scripts/dogr-commander-stamp.ts) runs the write gate and resolves the session, and with it a
// crew member, before it calls this.
// TEST:bridge/dogr-commander-reply-route.test.ts
import type { AuditDetail, AuditLog } from "./audit.ts";
import type { CommanderPane } from "./dogr-commander.ts";
import { parseReplyBody, REPLY_LARGEST, REPLY_TIMING, sendReply, type AskReply, type ReplyOutcome, type ReplyTiming } from "./dogr-commander-reply.ts";
import { commanderAt } from "./dogr-commander-route.ts";
import type { WorkspaceHost } from "./dogr-workspaces-rpc.ts";
import type { JsonValue } from "./json.ts";

/**
 * How long the body and the core may take together, in milliseconds. Nothing is written after that. With {@link REPLY_TIMING} this stays
 * below the 5 seconds of a forwarded write (`WRITE_BUDGET_MS`), so a lead hears the outcome instead of guessing.
 */
export const FIND_MS = 1_500;

/** The word for an answer in the audit trail of this computer and of its lead. */
export const REPLY_ACTION = "commander.answer";

/** Who sends an answer, for the audit. */
export interface ReplyCaller {
  readonly audit: Pick<AuditLog, "record">;
  readonly device: string | null;
  readonly session: string;
}

/** An answer no browser or proxy keeps. */
function answer(body: ReplyOutcome | { readonly code: string }, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/**
 * Reads a body up to a size, or refuses one that is larger or breaks off.
 * @param req The request.
 * @param most The most bytes.
 * @returns The text, or the refusal: 413 `large` or 400 `invalid`.
 */
export async function readWhole(req: Request, most: number): Promise<string | Response> {
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const part of req.body ?? []) {
      size += part.byteLength;
      if (size > most) return answer({ code: "large" }, 413);
      parts.push(part);
    }
    return Buffer.concat(parts).toString("utf8");
  } catch {
    return answer({ code: "invalid" }, 400);
  }
}

/**
 * Parses a text.
 * @param text The text.
 * @returns The value; `undefined` when it is no JSON.
 */
export function parsed(text: string): JsonValue | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** What kind of request it is. The audit says no more about it: not the question, and not what was chosen. */
function kindOf(wish: AskReply["wish"]): "card" | "form" | "touch" | "renew" {
  if ("touch" in wish) return "touch";
  if ("renew" in wish) return "renew";
  return "button" in wish ? "card" : "form";
}

/** Reads the request and finds the commander, or says why not. */
async function find(adapter: WorkspaceHost, req: Request, paneId: string | null) {
  const text = await readWhole(req, REPLY_LARGEST);
  if (text instanceof Response) return text;
  const reply = parseReplyBody(parsed(text));
  if (reply === null) return answer({ code: "invalid" }, 400);
  const commander = await commanderAt(adapter, paneId);
  return commander instanceof Response ? commander : { reply, commander };
}

/** Notes what became of a request. */
function note(caller: ReplyCaller, { paneId }: CommanderPane, wish: AskReply["wish"], result: ReplyOutcome): void {
  // These two names stay readable when the audit keeps no contents (`METADATA_KEYS`).
  const detail: AuditDetail = { intent: kindOf(wish), outcome: result.outcome };
  if (result.outcome === "refused") detail.reason = result.why;
  caller.audit.record({ action: REPLY_ACTION, paneId, session: caller.session, device: caller.device, detail });
}

/**
 * Brings an answer, or the request to restart, to a commander.
 * @param adapter The resolved session's adapter.
 * @param req The request; its body is read here, see `parseReplyBody`.
 * @param paneId The commander's pane; `null` when the request names none.
 * @param caller Who sends it.
 * @param timing How long to wait; only tests give another.
 * @returns 200 with a {@link ReplyOutcome}. Otherwise nothing was written: 400 `invalid`, 413 `large`, 404 `no_commander` or `no_ask`,
 *   501, 422 and 502 as for the list of commanders.
 */
// TEST:bridge/dogr-commander-reply-route.test.ts
export async function dogrCommanderReplyRoute(
  adapter: WorkspaceHost,
  req: Request,
  paneId: string | null,
  caller: ReplyCaller,
  timing: ReplyTiming & { readonly find: number } = { ...REPLY_TIMING, find: FIND_MS },
): Promise<Response> {
  const late = Bun.sleep(timing.find).then(() => answer({ code: "unavailable" }, 502));
  const found = await Promise.race([find(adapter, req, paneId), late]);
  if (found instanceof Response) return found;
  const { reply, commander } = found;
  const result = commander.place === undefined ? null : await sendReply(commander.place, reply, timing);
  if (result === null) return answer({ code: "no_ask" }, 404);
  note(caller, commander, reply.wish, result);
  return answer(result);
}
