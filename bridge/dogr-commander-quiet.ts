// The quiet rule: while a commander (`dgrm`) runs and says what it does, the finishes and errors of the agents it directs push only
// to a phone that asked for them (PhoneRules.commanderAgents in notify-rules.ts). A question always pushes, because only the person
// can answer it in the agent's own terminal. The Dogr desktop has the same rule (`Commanders::speaks_for` in its commander.rs).
//
// Whatever is not known pushes: no commander, one that says nothing, a core that does not answer, an agent nobody paired yet.
//
// Such an alert never joins the summary of several panes, because one summary goes to every phone and each phone chooses for itself.
// It has the slot of its pane instead, as with "one notification per agent". Upstream's coordinator is not changed: this file runs a
// second one beside it, and the release stamp puts it in place (scripts/dogr-commander-stamp.ts).
// TEST:bridge/dogr-commander-quiet.test.ts, scripts/dogr-commander-stamp.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module parses a crew member's untrusted JSON. */
import { narrowedSessionOf, type PeerSnapshotBody } from "./crew/merge.ts";
import type { PeerOutcome } from "./crew/peer-client.ts";
import type { CommanderPane } from "./dogr-commander.ts";
import { DOGR_COMMANDER_AGENT } from "./dogr-commander-agent.ts";
import { readCommanders } from "./dogr-commander-route.ts";
import { dogrWorkspaceRPC, type WorkspaceHost } from "./dogr-workspaces-rpc.ts";
import type { JsonValue } from "./json.ts";
import { makeNotifySink, NotificationCoordinator, paneClears, type MuteGate, type NotifyIdentity, type PushSender, type SeenStamps } from "./notifications.ts";
import { commanderKey, type CommanderQuiet } from "./notify-rules.ts";
import type { PushMessage } from "./push.ts";
import { NARROW_VIEW } from "./sessions.ts";
import type { AgentStatus, AgentView, AskPushText, PaneWire } from "./types.ts";

/** The shortest time between the starts of two reads, however often the panes change. */
export const READ_GAP_MS = 5_000;
/** The same after a read that failed. */
export const FAILED_GAP_MS = 30_000;
/**
 * A pairing is read again after this long even when no pane came or went, because a claim can change by itself. Short, because a
 * `dgrm` that was killed can leave its record in the core, which mutes its agents until this read says that it no longer runs.
 */
export const REFRESH_MS = 30_000;
/** A pairing older than this counts for nothing: the core has stopped answering. */
export const STALE_MS = 300_000;

/** The agent name of the only program a commander directs. */
const DIRECTED_AGENT = "pi";

/** What is read of a commander. */
export type DirectedBy = Pick<CommanderPane, "paneId" | "workspaceId"> & { readonly agents: readonly { readonly paneId: string }[] };
/** What is read of a pane, in a snapshot of this machine or of a crew member. */
export type WatchedPane = Pick<AgentView, "paneId" | "workspaceId" | "agent" | "status">;
/** Reads who directs whom; `null` or a throw when that cannot be known. */
export type ReadDirected = () => Promise<readonly DirectedBy[] | null>;

/** An agent's commander. */
interface Pairing {
  /** The commander's own pane. */
  readonly paneId: string;
  /** The commander's own space. */
  readonly home: string;
}

/** Whether a pane is a commander that says what it does. */
function speaking(pane: WatchedPane): boolean {
  return pane.agent === DOGR_COMMANDER_AGENT && pane.status !== "unknown";
}

/**
 * Knows which agent a running commander speaks for. Whether the commander runs is taken from the polled panes, so that costs nothing;
 * the core is asked for the pairs alone, only while a commander speaks, and only when the panes changed or the pairs are old. Nobody
 * ever waits for a read.
 */
export class DirectedAgents {
  /** The panes of the last poll. */
  private panes: ReadonlyMap<string, WatchedPane> = new Map();
  /** Agent pane to its commander, from the last good read. */
  private pairs: ReadonlyMap<string, Pairing> = new Map();
  /** The panes of the first poll that had any: an earlier run of this bridge may have shown something for them. Null before it. */
  private first: ReadonlySet<string> | null = null;
  /** Every agent that was once paired and is still there, so that its finish is not muted for a parent that is gone. */
  private readonly known = new Set<string>();
  /** When the last read started, for the age of the pairs. */
  private readAt = Number.NEGATIVE_INFINITY;
  /** No read starts before this. */
  private nextRead = Number.NEGATIVE_INFINITY;
  /** The panes the last good read was for. */
  private readFor: string | null = null;
  /** A read is in flight: no other starts. */
  private running = false;

  /**
   * @param read Reads who directs whom.
   * @param now The clock, in milliseconds.
   */
  constructor(
    private readonly read: ReadDirected,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Takes the panes of a poll, and starts a read when one is due.
   * @param panes Every agent pane.
   */
  // TEST:bridge/dogr-commander-quiet.test.ts[asks the core only while a commander speaks, and only when something changed]
  observe(panes: readonly WatchedPane[]): void {
    this.panes = new Map(panes.map((pane) => [pane.paneId, pane]));
    // An empty poll may be a core that is still starting, so it does not count as the first.
    if (this.first === null && panes.length > 0) this.first = new Set(this.panes.keys());
    for (const paneId of this.known) if (!this.panes.has(paneId)) this.known.delete(paneId);
    const now = this.now();
    if (this.running || now < this.nextRead || !panes.some(speaking)) return;
    const paneSet = panes.map((pane) => (speaking(pane) ? `${pane.paneId}@${pane.workspaceId}` : pane.paneId)).toSorted().join("\n");
    if (paneSet === this.readFor && now - this.readAt < REFRESH_MS) return;
    this.running = true;
    this.nextRead = now + READ_GAP_MS;
    void this.pair(paneSet, now);
  }

  /** One read; the pairs of an earlier one do not outlive a failure. */
  private async pair(paneSet: string, startedAt: number): Promise<void> {
    let found: readonly DirectedBy[] | null = null;
    try {
      found = await this.read();
    } catch {
      // Unknown, like an answer nobody can read.
    }
    this.pairs = new Map((found ?? []).flatMap(({ paneId, workspaceId, agents }) => agents.map((agent) => [agent.paneId, { paneId, home: workspaceId }] as const)));
    for (const paneId of this.pairs.keys()) this.known.add(paneId);
    this.readFor = found === null ? null : paneSet;
    this.readAt = startedAt;
    if (found === null) this.nextRead = this.now() + FAILED_GAP_MS;
    this.running = false;
  }

  /**
   * The commander that speaks for a pane now. Only for one that runs `pi`: whatever else stands in a directed pane is not the agent
   * the commander waits for. The route's answer is not cut like this, so an app also lists an agent that is still starting.
   * @param paneId The agent's pane.
   * @returns The id of the commander's own space, which is another one than the agent's in a worktree; undefined when nobody does.
   */
  // TEST:bridge/dogr-commander-quiet.test.ts[a commander speaks only while it runs, says so and is still paired]
  speaker(paneId: string): string | undefined {
    const running = this.panes.get(paneId)?.agent === DIRECTED_AGENT;
    const pair = running && this.now() - this.readAt < STALE_MS ? this.pairs.get(paneId) : undefined;
    const commander = pair === undefined ? undefined : this.panes.get(pair.paneId);
    return pair !== undefined && commander !== undefined && speaking(commander) && commander.workspaceId === pair.home ? pair.home : undefined;
  }

  /**
   * Whether a commander directs a pane, or did, also when it no longer speaks.
   * @param paneId The agent's pane.
   * @returns False as well for one this bridge has not seen under a speaking commander.
   */
  directs(paneId: string): boolean {
    return this.known.has(paneId);
  }

  /**
   * Whether a pane came after the first poll, so that no phone can still show an alert of it from before this bridge started.
   * @param paneId The agent's pane.
   * @returns False as well while there was no poll with a pane in it.
   */
  // TEST:scripts/dogr-commander-stamp.test.ts[an agent of before the bridge started may still be on the phone, so its clear is sent]
  cameLater(paneId: string): boolean {
    return this.first !== null && !this.first.has(paneId);
  }
}

/** What the quiet rule needs beside the coordinator's own arguments. */
export interface CommanderWiring {
  /** Reads who directs whom; absent when this machine cannot say. */
  readonly read?: ReadDirected | undefined;
  /** Where the alerts go. */
  readonly push: PushSender;
  /** The snooze, as given to the coordinator's sink. */
  readonly mute: MuteGate;
  /** The herd slot the pane slots belong to, as given to the coordinator's sink. */
  readonly herdTag: string;
  /** Whose herd it is, as given to the coordinator's sink. */
  readonly ident: NotifyIdentity;
  /** The clock of the reads, for tests. */
  readonly now?: () => number;
}

/** Whether a transition is a finish or an error, by the coordinator's own reading of `working` to `idle`. */
function ends(agent: AgentView, from: AgentStatus, to: AgentStatus): boolean {
  return to === "done" || (from === "working" && to === "idle") || (to === "blocked" && agent.blockedBy === "error");
}

/** The pane without the mute that upstream gives a child whose parent is told of its finish. */
function unmuted(agent: AgentView): AgentView {
  const { quietWhenDone: _quiet, ...rest } = agent;
  return rest;
}

/** The coordinator of one herd with the quiet rule: a second one holds the alerts a commander tells of. */
export class CommanderNotifications<H = unknown> extends NotificationCoordinator<H> {
  /** Holds the alerts a commander tells of, each in the slot of its pane. */
  private readonly told: NotificationCoordinator<H>;
  /** Who directs whom. */
  private readonly directed: DirectedAgents;
  /** The panes whose error was left to a commander and that are `blocked` ever since. */
  private readonly failed = new Set<string>();
  /** On a crew lead: the member's first session, the only one its commanders are read of. Undefined when the panes name none. */
  private session: string | undefined;
  /** Whether the last poll found a snooze. */
  private wasMuted = false;

  /**
   * @param wiring What the rule needs.
   * @param base The arguments of {@link NotificationCoordinator}.
   */
  constructor(
    private readonly wiring: CommanderWiring,
    ...base: ConstructorParameters<typeof NotificationCoordinator<H>>
  ) {
    super(...base);
    const directed = new DirectedAgents(wiring.read ?? (() => Promise.resolve(null)), wiring.now);
    this.directed = directed;
    const push: PushSender = {
      send: (message) => {
        const paneId = message.type === undefined ? message.paneId : undefined;
        const home = paneId === undefined ? undefined : directed.speaker(paneId);
        if (paneId === undefined || home === undefined) return wiring.push.send(message);
        const commander: CommanderQuiet = { key: commanderKey(home, wiring.ident.session, wiring.ident.host), speaks: () => directed.speaker(paneId) === home, neverShown: directed.cameLater(paneId) };
        // The release stamp gives PushMessage this field and keeps it from the phone (bridge/push.ts).
        const marked: PushMessage & { commander: CommanderQuiet } = { ...message, commander };
        wiring.push.send(marked);
      },
    };
    const [clock, _sink, delayMs, isNotifiable, _individual, ...rest] = base;
    this.told = new NotificationCoordinator<H>(clock, makeNotifySink(push, wiring.mute, wiring.herdTag, wiring.ident), delayMs, isNotifiable, () => true, ...rest);
  }

  /**
   * Takes the agent panes of a poll. The snooze route closes the pane slots only with "one notification per agent" on, so a snooze
   * that began since the last poll closes these here.
   *
   * An error that turns into a question keeps the status `blocked`, so nobody reports a transition. The phones that were not told of
   * the error have to hear the question, so it is raised here as a new one.
   * @param panes Every agent pane.
   */
  // TEST:bridge/dogr-commander-quiet.test.ts[a snooze closes what a phone that asked for the agents still shows]
  // TEST:scripts/dogr-commander-stamp.test.ts[a question that follows an error without work in between arrives once, with its reminders]
  poll(panes: readonly AgentView[]): void {
    if (this.wiring.read === undefined) return;
    this.directed.observe(panes);
    // The transition takes the pane out of `failed`, so it is raised once.
    for (const pane of panes) if (this.failed.has(pane.paneId) && pane.status === "blocked" && pane.blockedBy === undefined) this.onTransition(pane, "blocked", "blocked");
    const muted = this.wiring.mute.isMuted();
    if (muted && !this.wasMuted) for (const clear of paneClears(this.wiring.herdTag, this.told.outstandingPaneIds())) this.wiring.push.send(clear);
    this.wasMuted = muted;
  }

  /**
   * {@link poll} for the panes of a crew member. A member says who directs whom in its first session alone, and another session can
   * have the same pane ids, so the rule sees no other panes.
   * @param body What the member answered.
   */
  // TEST:scripts/dogr-commander-stamp.test.ts[only the panes of a member's first session are left to its commander]
  pollMember(body: PeerSnapshotBody): void {
    this.session = narrowedSessionOf(body.sessions, NARROW_VIEW);
    this.poll(body.agents.filter((pane) => this.covers(pane)));
  }

  /** Whether the rule sees a pane. One without a session is of a member too old to name it, or of this machine. */
  private covers(pane: PaneWire): boolean {
    return pane.session === undefined || this.session === undefined || pane.session === this.session;
  }

  /** As the base has it, but a finish or an error goes to the second coordinator while a commander speaks for the agent. */
  // TEST:bridge/dogr-commander-quiet.test.ts[an agent's finish and error are left to its commander, its question is not]
  override onTransition(agent: AgentView, from: AgentStatus, to: AgentStatus, cause?: "ask", askText?: AskPushText): void {
    if (!this.covers(agent)) {
      super.onTransition(agent, from, to, cause, askText);
      return;
    }
    this.failed.delete(agent.paneId);
    const pane = this.directed.directs(agent.paneId) ? unmuted(agent) : agent;
    // A pane has one alert: the coordinator that does not take the new state gives up the old one.
    if (cause === undefined && ends(agent, from, to) && this.directed.speaker(agent.paneId) !== undefined) {
      super.onRemove(agent.paneId);
      if (to === "blocked") this.failed.add(agent.paneId);
      this.told.onTransition(pane, from, to);
      return;
    }
    this.told.onRemove(agent.paneId);
    super.onTransition(pane, from, to, cause, askText);
  }

  /** The base's, for both coordinators. */
  override onRemove(paneId: string): void {
    super.onRemove(paneId);
    this.told.onRemove(paneId);
    this.failed.delete(paneId);
  }

  /** The base's, for both coordinators. */
  override applyPrefs(): void {
    super.applyPrefs();
    this.told.applyPrefs();
  }

  /** The base's, for both coordinators. */
  override retractSeen(panes: Iterable<SeenStamps>): void {
    const seen = [...panes];
    super.retractSeen(seen);
    this.told.retractSeen(seen);
  }

  /** The base's, for both coordinators. */
  override clearAll(): void {
    super.clearAll();
    this.told.clearAll();
    this.failed.clear();
  }

  /** The base's, for both coordinators. */
  override retractFinished(): void {
    super.retractFinished();
    this.told.retractFinished();
  }

  /** The base's, for both coordinators. */
  override outstandingPaneIds(): string[] {
    return [...super.outstandingPaneIds(), ...this.told.outstandingPaneIds()];
  }
}

/**
 * How a session of this machine is asked who directs whom.
 * @param host The session's adapter.
 * @returns The read, or undefined for a multiplexer without the Dogr transport.
 */
export function sessionDirected(host: WorkspaceHost): ReadDirected | undefined {
  const rpc = dogrWorkspaceRPC(host);
  return rpc === null ? undefined : () => readCommanders(rpc);
}

/**
 * Asks a crew member who directs whom there.
 * @param asked The member's answer to `GET /api/dogr/commanders`.
 * @returns The pairs; null when the member did not answer, or runs a build without the route (404).
 */
// TEST:bridge/dogr-commander-quiet.test.ts[a member's answer is read for its pairs, and anything else is unknown]
export async function memberDirected(asked: Promise<PeerOutcome<Response>>): Promise<DirectedBy[] | null> {
  const outcome = await asked;
  if (!outcome.ok) return null;
  // Read in any case, so that the connection is free again.
  const text = await outcome.value.text();
  // SAFETY: `JSON.parse` output IS a JsonValue by construction; `parseDirected` checks every field.
  return outcome.value.ok ? parseDirected(JSON.parse(text) as JsonValue) : null;
}

/** The ids of a list of panes, or null when one has none. */
function paneIds(list: readonly JsonValue[]): { paneId: string }[] | null {
  const found: { paneId: string }[] = [];
  for (const pane of list) {
    if (typeof pane !== "object" || pane === null || Array.isArray(pane) || typeof pane.paneId !== "string") return null;
    found.push({ paneId: pane.paneId });
  }
  return found;
}

/**
 * Reads the pairs out of a crew member's answer to `GET /api/dogr/commanders`.
 * @param body The parsed body.
 * @returns The commanders with the panes they direct; null for any other body.
 */
// TEST:bridge/dogr-commander-quiet.test.ts[a member's answer is read for its pairs, and anything else is unknown]
export function parseDirected(body: JsonValue): DirectedBy[] | null {
  if (typeof body !== "object" || body === null || Array.isArray(body) || !Array.isArray(body.commanders)) return null;
  const found: DirectedBy[] = [];
  for (const one of body.commanders) {
    if (typeof one !== "object" || one === null || Array.isArray(one) || !Array.isArray(one.agents)) return null;
    const agents = paneIds(one.agents);
    if (agents === null || typeof one.paneId !== "string" || typeof one.workspaceId !== "string") return null;
    found.push({ paneId: one.paneId, workspaceId: one.workspaceId, agents });
  }
  return found;
}
