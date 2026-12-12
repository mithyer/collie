// What the Dogr desktop showed, carried over to the phone's alerts. Upstream stays untouched: the one hook is stamped in at
// release time (scripts/dogr-seen-stamp.ts), everything else lives in this file.
//
// THE PROBLEM. A person who opens a finished pane in the Dogr desktop (on another computer, over the same herdr-core) did not
// move the pane's status, so Collie still believed "finished and unseen" and sent the phone a push 40 seconds later. The desktop
// records what it showed in the core's own document `dogr-seen` (dogr-desktop `seen_share.rs`): a map from a terminal's address
// to the `status_ms` of the status it had when a window showed it. `status_ms` is the core's clock, so there is nothing to compare
// across clocks: a pane whose CURRENT `status_ms` is not newer than its `seen` record has been looked at.
//
// WHAT THIS DOES. After a poll, the agent panes Collie itself calls unseen (a finished pane that has no seen stamp since its
// last status change, bridge/activity.ts) are looked up in that document. A match is the same fact as "you opened the pane
// through Collie" ({@link ActivityLedger.noteLooked}), so it takes the same road: the ledger is stamped and
// {@link NotificationCoordinator.retractSeen} cancels the alert that is still waiting, or retracts the one already delivered.
//
// COST. Nothing runs while no agent pane is unseen. While one is, one small document read every few seconds, and a terminal list
// only when the document names one of those panes. Failures are silent apart from one warning per streak: the push then goes out
// as it did before this file existed.
// TEST:bridge/dogr-seen.test.ts, scripts/dogr-seen-stamp.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module parses untrusted core JSON and verifies the adapter's opt-in method. */
import type { ActivityLedger, PaneActivity } from "./activity.ts";
import { dogrWorkspaceRPC, type DogrWorkspaceRPC, type WorkspaceHost } from "./dogr-workspaces-rpc.ts";
import type { JsonObject, JsonValue } from "./json.ts";
import type { NotificationCoordinator } from "./notifications.ts";
import type { AgentView } from "./types.ts";

/** The core document the desktop writes (`dogr_hc::feed::SEEN_DOCUMENT`); read only here, never written. */
export const SEEN_DOCUMENT = "dogr-seen";
/** The one format of that document this file understands; any other schema is left alone (never used, never overwritten). */
export const SEEN_SCHEMA = 1;
/**
 * The shortest time between two reads. An alert waits at least 30 seconds before it goes out and the desktop writes its
 * record within about a second of a click, so a read every 3 seconds cancels it in time without a busy loop.
 */
export const SEEN_GAP_MS = 3000;

/** Narrows a parsed value to a JSON object. */
function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A time the core wrote: a finite, non-negative number. */
function isTime(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Reads the `seen` map out of a `doc.get` answer for {@link SEEN_DOCUMENT}.
 * @param answer The core's answer to `doc.get`: `{ version, value }`.
 * @returns Terminal address to the `status_ms` that a window showed; an empty map for a document nobody wrote yet (version 0);
 *   `null` when the answer is not a document of schema {@link SEEN_SCHEMA}. Entries whose time is not a number are skipped.
 * TEST:bridge/dogr-seen.test.ts[reads the seen map and refuses what it cannot read]
 */
export function parseSeenDocument(answer: JsonValue): ReadonlyMap<string, number> | null {
  if (!isObject(answer)) return null;
  if (answer.version === 0 && answer.value === null) return new Map();
  const value = answer.value;
  if (!isObject(value) || value.schema !== SEEN_SCHEMA || !isObject(value.seen)) return null;
  const seen = new Map<string, number>();
  for (const [address, at] of Object.entries(value.seen)) if (isTime(at)) seen.set(address, at);
  return seen;
}

/**
 * Reads when each terminal's status last changed out of a `terminal.list` answer.
 * @param answer The core's answer to `terminal.list`: `{ terminals: [{ address, status_ms, ... }] }`.
 * @returns Terminal address to its `status_ms`; a terminal that reports nothing (no `status_ms`) is absent. An answer of
 *   another shape gives an empty map.
 * TEST:bridge/dogr-seen.test.ts[reads the status times of a terminal list]
 */
export function parseStatusTimes(answer: JsonValue): ReadonlyMap<string, number> {
  const times = new Map<string, number>();
  if (!isObject(answer) || !Array.isArray(answer.terminals)) return times;
  for (const terminal of answer.terminals) {
    if (isObject(terminal) && typeof terminal.address === "string" && isTime(terminal.status_ms)) times.set(terminal.address, terminal.status_ms);
  }
  return times;
}

/** Reads the desktop's seen document and decides which of Collie's unseen panes it has already shown. */
export class DogrSeenSync {
  /** When the last read started (ms since the epoch), to hold {@link SEEN_GAP_MS} between reads. */
  private lastStart = Number.NEGATIVE_INFINITY;
  /** A read is in flight: the next poll does not start another. */
  private running = false;
  /** The last read failed and said so already: a streak of failures warns once. */
  private failing = false;

  /**
   * @param rpc The restricted transport of the session's own core.
   * @param now The clock for the throttle (injected by tests).
   * @param gapMs The shortest time between two reads.
   * @param warn Where the one warning of a failure streak goes.
   */
  constructor(
    private readonly rpc: DogrWorkspaceRPC,
    private readonly now: () => number = Date.now,
    private readonly gapMs: number = SEEN_GAP_MS,
    private readonly warn: (message: string) => void = (message) => console.warn(message),
  ) {}

  /**
   * Asks the core which of the panes the desktop has shown in their current status.
   * @param unseen Pane ids (terminal addresses) that Collie counts as unseen.
   * @returns The ids whose `dogr-seen` record is not older than the pane's current `status_ms`. Empty when the document has
   *   nothing for any of them (then no terminal list is read at all).
   * @throws When the core cannot be reached; {@link observe} is the caller that swallows it.
   * TEST:bridge/dogr-seen.test.ts[a pane is shown when its record is not older than its status]
   */
  async shown(unseen: readonly string[]): Promise<string[]> {
    if (unseen.length === 0) return [];
    const seen = parseSeenDocument(await this.rpc.dogrWorkspaceCall("doc.get", { name: SEEN_DOCUMENT }));
    if (seen === null) return [];
    const named = unseen.filter((paneId) => seen.has(paneId));
    // No record for any of them: nothing can match, so the terminal list is not worth a call.
    if (named.length === 0) return [];
    const times = parseStatusTimes(await this.rpc.dogrWorkspaceCall("terminal.list", {}));
    // The status time is read AFTER the document: a status that changed in between is newer than the record, so the pane stays unseen.
    return named.filter((paneId) => {
      const statusAt = times.get(paneId);
      const shownAt = seen.get(paneId);
      return statusAt !== undefined && shownAt !== undefined && shownAt >= statusAt;
    });
  }

  /**
   * Called after every poll. Starts at most one read at a time and at most one per gap, never waits for it and never throws.
   * @param unseen Pane ids that Collie counts as unseen (empty: nothing is read).
   * @param onShown Called with each pane the desktop has shown; a throw of it is swallowed like a failed read.
   * TEST:bridge/dogr-seen.test.ts[reads once per gap, one at a time, and warns once per failure streak]
   */
  observe(unseen: readonly string[], onShown: (paneId: string) => void): void {
    if (unseen.length === 0 || this.running) return;
    const started = this.now();
    if (started - this.lastStart < this.gapMs) return;
    this.lastStart = started;
    this.running = true;
    void this.read(unseen, onShown);
  }

  /**
   * One read and its consequences; the body of {@link observe}'s fire-and-forget call, so it must end in this method.
   * @param unseen Pane ids that Collie counts as unseen.
   * @param onShown Called with each pane the desktop has shown.
   */
  private async read(unseen: readonly string[], onShown: (paneId: string) => void): Promise<void> {
    try {
      const ids = await this.shown(unseen);
      this.failing = false;
      for (const paneId of ids) onShown(paneId);
    } catch (error) {
      // A streak of failures (a core that is down for a minute) says so once; the next good read ends the streak.
      if (!this.failing) {
        this.failing = true;
        this.warn(`[dogr-seen] could not read the desktop's seen document: ${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      this.running = false;
    }
  }
}

/**
 * Whether a pane's settled state is one that "seen" ends: a finished pane, or one that stopped on an error. Any other blocked
 * pane waits on an answer, which only an answer clears (the same rule as `endsWhenSeen` in bridge/notifications.ts).
 */
function endsWhenSeen(agent: AgentView): boolean {
  return agent.status === "done" || agent.status === "idle" || (agent.status === "blocked" && agent.blockedBy === "error");
}

/**
 * Whether the ledger counts the pane as unseen by itself: its last status change is newer than the last look, and nobody marked
 * it unseen by hand (that mark is the person's, a desktop that showed the pane earlier must not undo it).
 */
function unseenByItself(entry: PaneActivity | undefined): boolean {
  return entry !== undefined && entry.activeAt > entry.seenAt && entry.unreadAt === undefined;
}

/** What {@link watchDogrSeen} needs from the bridge; each part is the real object, narrowed to what is used. */
export interface DogrSeenWiring {
  /** The session's state engine; its update listener runs after every successful poll. */
  engine: { onUpdate(listener: (snapshot: { agents: readonly AgentView[] }) => void): void };
  /** The seen ledger (bridge/activity.ts), read for unseen panes and stamped when the desktop showed one. */
  activity: Pick<ActivityLedger, "get" | "noteLooked">;
  /** The session's name in the ledger (`name` in bridge/index.ts). */
  session: string;
  /** The session's adapter; one without the Dogr transport (any multiplexer but herdr-core) switches the sync off. */
  host: WorkspaceHost;
  /** The session's push coordinator, told at once so a waiting alert does not outlive the poll. */
  notifications: Pick<NotificationCoordinator, "retractSeen">;
}

/**
 * Wires the sync to one session: after each poll the unseen agent panes are looked up in the desktop's seen document.
 * @param wiring The session's own engine, ledger, adapter and push coordinator.
 * @returns The sync, or `null` when the adapter has no Dogr transport (nothing is registered then).
 * TEST:bridge/dogr-seen.test.ts[a pane the desktop showed gets no push, and one already delivered is retracted]
 */
export function watchDogrSeen(wiring: DogrSeenWiring): DogrSeenSync | null {
  const rpc = dogrWorkspaceRPC(wiring.host);
  if (rpc === null) return null;
  const sync = new DogrSeenSync(rpc);
  wiring.engine.onUpdate(({ agents }) => {
    const unseen = agents.filter((agent) => endsWhenSeen(agent) && unseenByItself(wiring.activity.get(wiring.session, agent.paneId))).map((agent) => agent.paneId);
    sync.observe(unseen, (paneId) => {
      // The same two steps a read through Collie takes: stamp the ledger, then end the alert of a pane that was looked at.
      wiring.activity.noteLooked(wiring.session, paneId);
      const entry = wiring.activity.get(wiring.session, paneId);
      wiring.notifications.retractSeen([{ paneId, lastActiveAt: entry?.activeAt, lastSeenAt: entry?.seenAt }]);
    });
  });
  return sync;
}
