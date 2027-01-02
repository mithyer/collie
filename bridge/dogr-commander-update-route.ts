// `GET /api/dogr/commander/update`: which `dgrm` is installed on this computer, which is the newest, and how an installation goes.
// `POST /api/dogr/commander/update` with `{ target }`: installs the newest one.
// The dispatcher (stamped into server.ts by scripts/dogr-commander-stamp.ts) runs the read or write gate and resolves the session, and
// with it a crew member, before it calls these.
// TEST:bridge/dogr-commander-update-route.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module parses an untrusted request. */
import type { AuditLog } from "./audit.ts";
import { withinTime } from "./create-confirm.ts";
import { isVersion } from "./dogr-commander-ask.ts";
import { parsed, readWhole } from "./dogr-commander-reply-route.ts";
import { COMMANDER_START_READ_DEADLINE_MS } from "./dogr-commander-start.ts";
import { defaultCommanderUpdater, type CommanderUpdater, type CommanderUpdateWire } from "./dogr-commander-update.ts";
import { dogrWorkspaceRPC, type WorkspaceHost } from "./dogr-workspaces-rpc.ts";
import type { JsonValue } from "./json.ts";

/** The word for an update in the audit trail of this computer and of its lead. */
export const UPDATE_ACTION = "commander.update";
/** The most bytes of the body: `{ target }` needs far less. */
const BODY_LARGEST = 1024;

/** Who asks for the update, for the audit. */
export interface UpdateCaller {
  readonly audit: Pick<AuditLog, "record">;
  readonly device: string | null;
  readonly session: string;
}

/** An answer no browser or proxy keeps. */
function answer(body: CommanderUpdateWire | { readonly code: string }, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** Reads the version from the body; `null` unless it is exactly `{ target: "X.Y.Z" }`. */
function targetOf(body: JsonValue | undefined): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { target } = body;
  return Object.keys(body).length === 1 && isVersion(target) ? target : null;
}

/**
 * Answers how it stands with `dgrm` on this computer.
 * @param adapter The resolved session's adapter.
 * @param updater The updater; only tests give another.
 * @param deadlineMs How long to look, in milliseconds; after that the answer is what is known already.
 * @returns A {@link CommanderUpdateWire}; 501 `unsupported` for a multiplexer without the Dogr transport.
 */
// TEST:bridge/dogr-commander-update-route.test.ts
export async function dogrCommanderUpdateGet(
  adapter: WorkspaceHost,
  updater: CommanderUpdater = defaultCommanderUpdater,
  deadlineMs = COMMANDER_START_READ_DEADLINE_MS,
): Promise<Response> {
  if (dogrWorkspaceRPC(adapter) === null) return answer({ code: "unsupported" }, 501);
  const status = await withinTime(updater.status(), deadlineMs, {});
  return answer(status === "timeout" ? updater.known() : status);
}

/**
 * Begins an update and answers at once.
 * @param adapter The resolved session's adapter.
 * @param req The request; its body is `{ target }`, the version the client was offered.
 * @param caller Who asks for it.
 * @param updater The updater; only tests give another.
 * @returns 202 with a {@link CommanderUpdateWire}, also when an update is under way already, which then goes on alone: its `target` says
 *   for which version. Otherwise nothing was begun: 400 `invalid`, 413 `large`, 409 `not_updatable`, 501 `unsupported`.
 */
// TEST:bridge/dogr-commander-update-route.test.ts
export async function dogrCommanderUpdatePost(
  adapter: WorkspaceHost,
  req: Request,
  caller: UpdateCaller,
  updater: CommanderUpdater = defaultCommanderUpdater,
): Promise<Response> {
  if (dogrWorkspaceRPC(adapter) === null) return answer({ code: "unsupported" }, 501);
  const text = await readWhole(req, BODY_LARGEST);
  if (text instanceof Response) return text;
  const target = targetOf(parsed(text));
  if (target === null) return answer({ code: "invalid" }, 400);
  const started = await updater.start(target);
  const outcome = started === null ? "refused" : started.began ? "started" : "running";
  const detail = { target, outcome, ...(started === null ? { reason: "not_updatable" } : null) };
  caller.audit.record({ action: UPDATE_ACTION, session: caller.session, device: caller.device, detail });
  return started === null ? answer({ code: "not_updatable" }, 409) : answer(started.status, 202);
}
