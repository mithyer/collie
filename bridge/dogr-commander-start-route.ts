// `GET /api/dogr/commander/start?workspace=<id>` and `POST /api/dogr/commander/start`.
// The dispatcher (stamped into server.ts by scripts/dogr-commander-stamp.ts) runs the read/write gate and resolves the session (and crew
// member for `?host=`) before calling these handlers.
//
// Responses never include local paths (including `cwd`), stderr output or environment values.
// TEST:bridge/dogr-commander-start-route.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module parses untrusted HTTP bodies at the route boundary. */
import type { AuditLog } from "./audit.ts";
import {
  lookForCreated,
  MEMBER_DEADLINE_MS,
  snapshotBefore,
  withinTime,
  type LookClock,
} from "./create-confirm.ts";
import { readCommanders } from "./dogr-commander-route.ts";
import {
  adapterSupportsCommanderStart,
  checkCommanderWorkspace,
  defaultCommanderProbe,
  toolchainToWire,
  type CommanderProbe,
  type CommanderStartReadinessWire,
  type CommanderWorkspaceCheck,
} from "./dogr-commander-start.ts";
import { dogrWorkspaceRPC, type WorkspaceHost } from "./dogr-workspaces-rpc.ts";
import type { JsonValue } from "./json.ts";
import {
  isUnsettled,
  LAUNCH_NO_PROMPT_TEXT,
  LAUNCH_UNKNOWN_TEXT,
  launchReplay,
  type LaunchReceipt,
  type LaunchReceiptSurface,
} from "./launch-receipts.ts";
import type { MuxAdapter } from "./mux/types.ts";
import { endsInShellPrompt } from "./surface/shell-prompt.ts";
import type { PaneReadyOptions, ReplyOutcome } from "./server.ts";
import { isRequestId } from "./worktree-receipts.ts";

/** Audit action recorded on both the member and its crew lead when a commander start tab is launched. */
export const COMMANDER_START_ACTION = "commander.start";

/** Wire body of `POST /api/dogr/commander/start` (never contains `cwd`, paths, stderr or env values). */
export interface CommanderStartPane {
  readonly paneId: string;
  readonly workspaceId: string;
  readonly workspaceLabel: string;
  readonly tabId: string;
}

/** Possible responses from `POST /api/dogr/commander/start`. */
export type CommanderStartPostWire =
  | { readonly ok: true; readonly alreadyRunning: false; readonly replayed?: true; readonly pane: CommanderStartPane }
  | { readonly ok: true; readonly alreadyRunning: true; readonly paneId: string }
  | { readonly ok: false; readonly code: "write_outcome_unknown"; readonly error: string }
  | { readonly ok: false; readonly code: "bad_request" | "unsupported" | "unsupported_schema" | "unavailable" | "create_failed" | "start_failed" }
  | Exclude<CommanderStartReadinessWire, { readonly ok: true }>;

/** Session-scoped adapter surface required by the readiness and start handlers. */
export type CommanderStartAdapter = Pick<MuxAdapter, "capabilities" | "snapshot" | "createTab" | "closePane" | "refresh" | "readGrid" | "typeText" | "writeKeys"> & WorkspaceHost;

/** Minimal state-engine surface used to read workspace labels and schedule a fresh poll. */
export interface CommanderStartEngine {
  current(): { readonly workspaces: readonly { readonly workspaceId: string; readonly label: string }[] };
  pokeNow(): void;
}

/** Who triggered a start request, for the audit line. */
export interface CommanderStartCaller {
  readonly audit: Pick<AuditLog, "record">;
  readonly device: string | null;
  readonly session: string;
}

/** Injected bridge helpers (passed from server.ts to avoid any circular import). */
export interface CommanderStartDeps {
  readonly probe?: CommanderProbe;
  readonly receipts?: LaunchReceiptSurface;
  readonly wait?: PaneReadyOptions;
  readonly lookClock?: LookClock;
  readonly deadlineClock?: LookClock;
  readonly typeIntoFreshShell: (
    herdr: Pick<MuxAdapter, "readGrid" | "typeText" | "writeKeys">,
    paneId: string,
    command: string,
    wait?: PaneReadyOptions,
    tag?: string,
  ) => Promise<ReplyOutcome>;
  readonly sendReplySteps: (
    client: Pick<MuxAdapter, "typeText" | "writeKeys">,
    paneId: string,
    txt: string,
    submit: boolean,
    submitKeys: string[],
  ) => Promise<ReplyOutcome>;
  readonly awaitPaneReady: (
    herdr: Pick<MuxAdapter, "readGrid">,
    paneId: string,
    wait?: PaneReadyOptions,
  ) => Promise<{ readonly ready: boolean; readonly ms: number }>;
  readonly settleTopology: (herdr: Pick<MuxAdapter, "refresh">, engine: Pick<CommanderStartEngine, "pokeNow">) => Promise<void>;
}

/** Internal outcome carrying both HTTP status and wire JSON payload. */
interface StartResult {
  readonly status: number;
  readonly body: CommanderStartPostWire;
}

/** Returns a JSON response that no browser or proxy may cache. */
function reply(body: CommanderStartReadinessWire | CommanderStartPostWire | { readonly ok: false; readonly code: string }, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** Reads workspace eligibility and live commanders from the core, mapping core faults to status codes without leaking details. */
async function inspectWorkspace(
  adapter: CommanderStartAdapter,
  workspaceId: string,
): Promise<CommanderWorkspaceCheck | StartResult> {
  const rpc = dogrWorkspaceRPC(adapter);
  if (rpc === null) return { status: 501, body: { ok: false, code: "unsupported" } };
  try {
    const [snapshot, commanders] = await Promise.all([adapter.snapshot(), readCommanders(rpc)]);
    if (commanders === null) return { status: 422, body: { ok: false, code: "unsupported_schema" } };
    return checkCommanderWorkspace(workspaceId, snapshot, commanders);
  } catch {
    return { status: 502, body: { ok: false, code: "unavailable" } };
  }
}

/** Strips `cwd` from a stored receipt replay so no local path leaves the route. */
function replayWire(receipt: LaunchReceipt): StartResult {
  const replayed = launchReplay(receipt);
  if (!replayed.ok || replayed.pane === undefined) {
    return { status: 504, body: { ok: false, code: "write_outcome_unknown", error: LAUNCH_UNKNOWN_TEXT } };
  }
  const { paneId, workspaceId, workspaceLabel, tabId } = replayed.pane;
  return { status: 200, body: { ok: true, alreadyRunning: false, replayed: true, pane: { paneId, workspaceId, workspaceLabel, tabId } } };
}

/** In-flight start runs per receipt store, so concurrent duplicates receive the exact `StartResult`. */
const inflightStarts = new WeakMap<LaunchReceiptSurface, Map<string, Promise<StartResult>>>();

/** Returns the per-store in-flight map for commander starts. */
function inflightMap(receipts: LaunchReceiptSurface): Map<string, Promise<StartResult>> {
  let map = inflightStarts.get(receipts);
  if (map === undefined) {
    map = new Map();
    inflightStarts.set(receipts, map);
  }
  return map;
}

/** Checks an existing in-flight or persisted receipt synchronously before any await. */
function earlierStart(receipts: LaunchReceiptSurface | undefined, requestId: string | undefined): Promise<StartResult> | null {
  if (receipts === undefined || requestId === undefined) return null;
  const own = inflightMap(receipts).get(requestId);
  if (own !== undefined) {
    return own.then((result) =>
      result.body.ok && !result.body.alreadyRunning ? { ...result, body: { ...result.body, replayed: true } } : result,
    );
  }
  const inflight = receipts.inflight(requestId);
  if (inflight !== undefined) {
    return inflight.then((answer) => {
      if (!answer.ok) {
        if ("code" in answer && answer.code === "write_outcome_unknown") {
          return { status: 504, body: { ok: false, code: "write_outcome_unknown", error: answer.error } };
        }
        return { status: 502, body: { ok: false, code: "start_failed" } };
      }
      if (answer.pane === undefined) {
        return { status: 504, body: { ok: false, code: "write_outcome_unknown", error: LAUNCH_UNKNOWN_TEXT } };
      }
      const { paneId, workspaceId, workspaceLabel, tabId } = answer.pane;
      return { status: 200, body: { ok: true, alreadyRunning: false, replayed: true, pane: { paneId, workspaceId, workspaceLabel, tabId } } };
    });
  }
  const stored = receipts.get(requestId);
  if (stored === undefined) return null;
  if (isUnsettled(stored)) {
    return Promise.resolve({ status: 504, body: { ok: false, code: "write_outcome_unknown", error: stored.text ?? LAUNCH_UNKNOWN_TEXT } });
  }
  return Promise.resolve(replayWire(stored));
}

/** Maps a `StartResult` into the `LaunchAnswer` shape stored inside the shared `LaunchReceiptSurface`. */
function toReceiptAnswer(result: StartResult) {
  if (result.body.ok && !result.body.alreadyRunning && result.body.pane !== undefined) {
    const { paneId, workspaceId, workspaceLabel, tabId } = result.body.pane;
    return { ok: true as const, pane: { paneId, workspaceId, workspaceLabel, tabId, cwd: "" } };
  }
  if (!result.body.ok && "code" in result.body && result.body.code === "write_outcome_unknown") {
    return { ok: false as const, code: "write_outcome_unknown" as const, error: result.body.error };
  }
  return { ok: false as const, error: "commander start failed", code: "tab.create_failed" as const };
}

/**
 * Checks whether a workspace is eligible and the computer has everything needed to start `dgrm`.
 * @param adapter Resolved session adapter.
 * @param workspaceId Requested workspace id from `?workspace=`.
 * @param probe Optional probe override for tests.
 * @returns JSON readiness verdict with no paths, stderr or env values.
 */
// TEST:bridge/dogr-commander-start-route.test.ts
export async function dogrCommanderStartGet(
  adapter: CommanderStartAdapter,
  workspaceId: string | null,
  probe: CommanderProbe = defaultCommanderProbe,
): Promise<Response> {
  if (!adapterSupportsCommanderStart(adapter)) return reply({ ok: false, code: "unsupported" }, 501);
  const trimmed = workspaceId?.trim() ?? "";
  if (trimmed === "") return reply({ ok: false, code: "bad_request" }, 400);
  const checked = await inspectWorkspace(adapter, trimmed);
  if ("status" in checked && typeof checked.status === "number") return reply(checked.body, checked.status);
  if (!checked.ok) return reply(checked, 200);
  if (checked.status === "already_running") return reply({ ok: true, status: "already_running", paneId: checked.paneId }, 200);
  const toolchain = await probe();
  return reply(toolchainToWire(toolchain), 200);
}

/**
 * Opens a new shell tab in `workspaceId` and starts `dgrm` in it, reusing Collie's create receipts, unconfirmed lookup and rollback.
 * @param adapter Resolved session adapter.
 * @param engine Session state engine for workspace label lookup and topology refresh.
 * @param req Gated POST request carrying `{ workspaceId, requestId? }`.
 * @param caller Audit attribution from the dispatcher.
 * @param deps Shared server helpers and optional test overrides.
 * @returns JSON response with no `cwd`, paths, stderr or env values.
 */
// TEST:bridge/dogr-commander-start-route.test.ts
export async function dogrCommanderStartPost(
  adapter: CommanderStartAdapter,
  engine: CommanderStartEngine,
  req: Request,
  caller: CommanderStartCaller,
  deps: CommanderStartDeps,
): Promise<Response> {
  if (!adapterSupportsCommanderStart(adapter)) return reply({ ok: false, code: "unsupported" }, 501);
  let rawBody: JsonValue;
  try {
    // SAFETY: `Request.json()` yields a JSON value; every field is checked below.
    rawBody = (await req.json()) as JsonValue;
  } catch {
    return reply({ ok: false, code: "bad_request" }, 400);
  }
  if (rawBody === null || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return reply({ ok: false, code: "bad_request" }, 400);
  }
  const workspaceId = typeof rawBody.workspaceId === "string" ? rawBody.workspaceId.trim() : "";
  if (workspaceId === "") return reply({ ok: false, code: "bad_request" }, 400);
  const rawId = rawBody.requestId;
  if (rawId !== undefined && !isRequestId(rawId)) return reply({ ok: false, code: "bad_request" }, 400);
  const requestId = rawId;
  const receipts = deps.receipts;
  const lookClock = deps.lookClock ?? {};
  const deadlineClock = deps.deadlineClock ?? {};
  const probe = deps.probe ?? defaultCommanderProbe;

  // Synchronous check before any `await`, so two concurrent calls with the same id cannot start two tabs.
  const earlier = earlierStart(receipts, requestId);
  if (earlier !== null) {
    const timed = await withinTime(earlier, MEMBER_DEADLINE_MS, deadlineClock);
    if (timed === "timeout") return reply({ ok: false, code: "write_outcome_unknown", error: LAUNCH_UNKNOWN_TEXT }, 504);
    return reply(timed.body, timed.status);
  }

  let trackDone: ((answer: ReturnType<typeof toReceiptAnswer>) => void) | undefined;
  const tracked =
    receipts !== undefined && requestId !== undefined
      ? new Promise<ReturnType<typeof toReceiptAnswer>>((resolve) => {
          trackDone = resolve;
        })
      : undefined;
  if (tracked !== undefined && requestId !== undefined) receipts!.track(requestId, tracked);

  const run = async (): Promise<StartResult> => {
    const checked = await inspectWorkspace(adapter, workspaceId);
    if ("status" in checked && typeof checked.status === "number") return checked;
    if (!checked.ok) {
      return { status: checked.reason === "workspace_gone" ? 404 : 409, body: checked };
    }
    if (checked.status === "already_running") {
      return { status: 200, body: { ok: true, alreadyRunning: true, paneId: checked.paneId } };
    }
    const toolchain = await probe();
    if (!toolchain.ok || toolchain.startCommand === undefined) {
      return { status: 409, body: toolchainToWire(toolchain) as Exclude<CommanderStartReadinessWire, { readonly ok: true }> };
    }

    let pendingWritten = false;
    let createAsked = false;
    let settled = false;
    try {
      if (receipts !== undefined && requestId !== undefined) {
        await receipts.record({ requestId, at: Date.now(), state: "pending" });
        pendingWritten = true;
      }
      const before = await snapshotBefore(adapter, lookClock);
      createAsked = true;
      const made = await adapter.createTab({ spaceId: workspaceId });
      let created;
      let looked = false;
      if (made.ok) {
        created = made.value;
      } else if (made.reason === "unconfirmed") {
        const found = before === null ? { kind: "unread" as const } : await lookForCreated(adapter, before, { kind: "tab", spaceId: workspaceId }, lookClock);
        if (found.kind !== "found") {
          if (receipts !== undefined && requestId !== undefined) await receipts.record({ requestId, at: Date.now(), state: "unknown" });
          settled = true;
          return { status: 504, body: { ok: false, code: "write_outcome_unknown", error: LAUNCH_UNKNOWN_TEXT } };
        }
        created = found.pane;
        looked = true;
        const shell =
          found.agent === "shell" &&
          (await deps.awaitPaneReady(adapter, created.paneId, { ...deps.wait, accepts: endsInShellPrompt })).ready;
        if (!shell) {
          if (receipts !== undefined && requestId !== undefined) {
            await receipts.record({ requestId, at: Date.now(), state: "unknown", text: LAUNCH_NO_PROMPT_TEXT });
          }
          settled = true;
          return { status: 504, body: { ok: false, code: "write_outcome_unknown", error: LAUNCH_NO_PROMPT_TEXT } };
        }
      } else {
        if (receipts !== undefined && requestId !== undefined) await receipts.forget(requestId);
        settled = true;
        if (made.reason === "gone") return { status: 404, body: { ok: false, status: "ineligible", reason: "workspace_gone" } };
        if (made.reason === "unsupported") return { status: 501, body: { ok: false, code: "unsupported" } };
        return { status: 502, body: { ok: false, code: "create_failed" } };
      }

      const sent = looked
        ? await deps.sendReplySteps(adapter, created.paneId, toolchain.startCommand, true, ["Enter"])
        : await deps.typeIntoFreshShell(adapter, created.paneId, toolchain.startCommand, deps.wait, "commander");
      if (!sent.ok) {
        // When text or Enter may already have reached the shell, keep the pane and receipt as unknown instead of killing a booting commander.
        const mayHaveLanded = sent.textDelivered === true || sent.code === "keys.unconfirmed";
        if (mayHaveLanded) {
          if (receipts !== undefined && requestId !== undefined) await receipts.record({ requestId, at: Date.now(), state: "unknown" });
          settled = true;
          return { status: 504, body: { ok: false, code: "write_outcome_unknown", error: LAUNCH_UNKNOWN_TEXT } };
        }
        let closed = false;
        try {
          closed = (await adapter.closePane(created.paneId)).ok;
        } catch {
          // Swallowed: return a plain failure or unknown based on whether rollback succeeded.
        }
        if (receipts !== undefined && requestId !== undefined) {
          if (closed) await receipts.forget(requestId);
          else await receipts.record({ requestId, at: Date.now(), state: "unknown" });
        }
        settled = true;
        return closed
          ? { status: 502, body: { ok: false, code: "start_failed" } }
          : { status: 504, body: { ok: false, code: "write_outcome_unknown", error: LAUNCH_UNKNOWN_TEXT } };
      }

      const workspaceLabel =
        engine.current().workspaces.find((workspace) => workspace.workspaceId === created.spaceId)?.label ?? created.spaceLabel;
      // Only metadata keys are recorded (workspaceId, tabId, requestId); never the command line or any path.
      caller.audit.record({
        action: COMMANDER_START_ACTION,
        paneId: created.paneId,
        session: caller.session,
        device: caller.device,
        detail: { workspaceId: created.spaceId, tabId: created.tabId, requestId },
      });
      await deps.settleTopology(adapter, engine);
      if (receipts !== undefined && requestId !== undefined) {
        await receipts.record({
          requestId,
          at: Date.now(),
          workspaceId: created.spaceId,
          workspaceLabel,
          paneId: created.paneId,
          tabId: created.tabId,
          // Stored empty so neither disk receipts nor replays ever hold or expose a local path.
          cwd: "",
        });
      }
      settled = true;
      return {
        status: 200,
        body: { ok: true, alreadyRunning: false, pane: { paneId: created.paneId, workspaceId: created.spaceId, workspaceLabel, tabId: created.tabId } },
      };
    } catch {
      if (pendingWritten && !settled && receipts !== undefined && requestId !== undefined) {
        if (createAsked) await receipts.record({ requestId, at: Date.now(), state: "unknown" });
        else await receipts.forget(requestId);
      }
      return createAsked
        ? { status: 504, body: { ok: false, code: "write_outcome_unknown", error: LAUNCH_UNKNOWN_TEXT } }
        : { status: 502, body: { ok: false, code: "create_failed" } };
    }
  };

  const work = run().then((result) => {
    trackDone?.(toReceiptAnswer(result));
    return result;
  }).finally(() => {
    if (receipts !== undefined && requestId !== undefined) inflightMap(receipts).delete(requestId);
  });
  if (receipts !== undefined && requestId !== undefined) inflightMap(receipts).set(requestId, work);
  const timed = await withinTime(work, MEMBER_DEADLINE_MS, deadlineClock);
  if (timed === "timeout") return reply({ ok: false, code: "write_outcome_unknown", error: LAUNCH_UNKNOWN_TEXT }, 504);
  return reply(timed.body, timed.status);
}
