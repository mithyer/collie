// The quiet rule over made-up panes and scripted answers: no core, no crew member and no agent is asked. How each phone judges a
// marked alert is in notify-rules.test.ts, and the way through the stamped push layer in scripts/dogr-commander-stamp.test.ts.
import { describe, expect, test } from "bun:test";
import { CommanderNotifications, DirectedAgents, FAILED_GAP_MS, memberDirected, parseDirected, READ_GAP_MS, REFRESH_MS, STALE_MS, type DirectedBy, type WatchedPane } from "./dogr-commander-quiet.ts";
import { makeNotifySink, type NotifyClock, type NotifyIdentity } from "./notifications.ts";
import type { CommanderQuiet } from "./notify-rules.ts";
import type { PushMessage } from "./push.ts";
import type { AgentStatus, AgentView } from "./types.ts";

/** One pane of an agent, in the space `sp-1` unless a test says otherwise. */
function pane(paneId: string, status: AgentStatus, extra: Partial<AgentView> = {}): AgentView {
  return { paneId, workspaceId: "sp-1", workspaceLabel: "demo", workspaceNumber: 1, tabId: `tb-${paneId}`, agent: "pi", status, cwd: "/w", focused: false, kind: "agent", ...extra };
}
/** The commander's own pane. */
const dgrm = (status: AgentStatus = "working", extra: Partial<AgentView> = {}): AgentView => pane("t1", status, { agent: "dgrm", ...extra });
/** `t1` directs `t2` in its own space and `t3` in a worktree's. */
const PAIRS: readonly DirectedBy[] = [{ paneId: "t1", workspaceId: "sp-1", agents: [{ paneId: "t2" }, { paneId: "t3" }] }];

/** Lets a scripted answer arrive. */
const arrived = (): Promise<void> => Bun.sleep(0);

describe("DirectedAgents", () => {
  /** The watch over a scripted core, whose clock and answer the test moves. */
  function watch(first: readonly DirectedBy[] | null | Error = PAIRS) {
    const at = { now: 1_000_000, reads: 0, answer: first };
    const agents = new DirectedAgents(() => {
      at.reads++;
      return at.answer instanceof Error ? Promise.reject(at.answer) : Promise.resolve(at.answer);
    }, () => at.now);
    /** One poll, and whatever it asked for. */
    const poll = async (...panes: WatchedPane[]) => {
      agents.observe(panes);
      await arrived();
    };
    return { at, agents, poll };
  }

  test("asks the core only while a commander speaks, and only when something changed", async () => {
    const { at, poll } = watch();
    await poll(pane("t2", "working"));
    await poll(dgrm("unknown"), pane("t2", "working"));
    expect(at.reads).toBe(0);
    await poll(dgrm(), pane("t2", "working"));
    expect(at.reads).toBe(1);
    // A change of status is no reason, nor is a poll.
    for (const status of ["done", "blocked", "idle"] as const) {
      at.now += READ_GAP_MS;
      await poll(dgrm(status), pane("t2", status));
    }
    expect(at.reads).toBe(1);
    // A new agent is, and a second one right after it waits for the gap.
    await poll(dgrm(), pane("t2", "working"), pane("t3", "working"));
    await poll(dgrm(), pane("t2", "working"), pane("t3", "working"), pane("t4", "working"));
    expect(at.reads).toBe(2);
    at.now += READ_GAP_MS;
    await poll(dgrm(), pane("t2", "working"), pane("t3", "working"), pane("t4", "working"));
    expect(at.reads).toBe(3);
    at.now += REFRESH_MS;
    await poll(dgrm(), pane("t2", "working"), pane("t3", "working"), pane("t4", "working"));
    expect(at.reads).toBe(4);
  });

  test("a commander speaks only while it runs, says so and is still paired", async () => {
    const { at, agents, poll } = watch();
    const agent = pane("t2", "working");
    const inWorktree = pane("t3", "working", { workspaceId: "sp-1.w1" });
    await poll(dgrm(), agent, inWorktree, pane("t9", "working"));
    expect(["t2", "t3", "t9", "t1"].map((id) => agents.speaker(id))).toEqual(["sp-1", "sp-1", undefined, undefined]);
    // Too old to report, moved to another space, a shell again, gone.
    for (const others of [[dgrm("unknown")], [dgrm("working", { workspaceId: "sp-2" })], [pane("t1", "unknown", { agent: "shell" })], []]) {
      await poll(...others, agent);
      expect(agents.speaker("t2")).toBeUndefined();
      expect(agents.directs("t2")).toBe(true);
    }
    await poll(dgrm(), agent);
    expect(agents.speaker("t2")).toBe("sp-1");
    // Pairs nobody confirmed for long count for nothing.
    at.now += STALE_MS;
    expect(agents.speaker("t2")).toBeUndefined();
  });

  test("a commander speaks only for a pane that runs pi", async () => {
    const { agents, poll } = watch();
    for (const agent of ["claude", "shell", ""]) {
      await poll(dgrm(), pane("t2", "working", { agent }));
      expect(agents.speaker("t2")).toBeUndefined();
    }
    await poll(dgrm(), pane("t2", "working"));
    expect(agents.speaker("t2")).toBe("sp-1");
    // Gone from the poll.
    await poll(dgrm());
    expect(agents.speaker("t2")).toBeUndefined();
  });

  test("a record that a killed commander left does not mute for long", async () => {
    const { at, agents, poll } = watch();
    await poll(dgrm(), pane("t2", "working"));
    expect(agents.speaker("t2")).toBe("sp-1");
    // The pane still says dgrm, but the core's read knows better.
    at.answer = [];
    at.now += 30_000;
    await poll(dgrm(), pane("t2", "working"));
    expect(agents.speaker("t2")).toBeUndefined();
  });

  test("a pane counts as new only after a poll that had panes", async () => {
    const { agents, poll } = watch();
    expect(agents.cameLater("t2")).toBe(false);
    await poll();
    expect(agents.cameLater("t2")).toBe(false);
    await poll(dgrm(), pane("t2", "working"));
    await poll(dgrm(), pane("t2", "working"), pane("t3", "working"));
    expect(["t2", "t3"].map((id) => agents.cameLater(id))).toEqual([false, true]);
    // One of before stays one, also when it was away for a poll.
    await poll(dgrm());
    await poll(dgrm(), pane("t2", "working"));
    expect(agents.cameLater("t2")).toBe(false);
  });

  test("a core that fails or is slow leaves everybody unpaired, and is not asked at every poll", async () => {
    for (const answer of [new Error("made up"), null]) {
      const { at, agents, poll } = watch(answer);
      const poll2 = () => poll(dgrm(), pane("t2", "working"));
      await poll2();
      at.now += READ_GAP_MS;
      await poll2();
      expect([at.reads, agents.speaker("t2")]).toEqual([1, undefined]);
      at.answer = PAIRS;
      at.now += FAILED_GAP_MS;
      await poll2();
      expect([at.reads, agents.speaker("t2")]).toEqual([2, "sp-1"]);
      // What was known does not outlive the next failure.
      at.answer = answer;
      at.now += REFRESH_MS;
      await poll2();
      expect(agents.speaker("t2")).toBeUndefined();
    }
    let reads = 0;
    const slow = new DirectedAgents(() => {
      reads++;
      return new Promise(() => {});
    }, () => reads * STALE_MS);
    for (let i = 0; i < 3; i++) slow.observe([dgrm(), pane("t2", "working")]);
    expect([reads, slow.speaker("t2")]).toEqual([1, undefined]);
  });
});

/** Timers the test fires by hand. */
class FakeClock implements NotifyClock<number> {
  private readonly timers = new Map<number, () => void>();
  private next = 1;
  schedule(fn: () => void): number {
    this.timers.set(this.next, fn);
    return this.next++;
  }
  cancel(handle: number): void {
    this.timers.delete(handle);
  }
  /** Ends every wait. */
  fire(): void {
    const due = [...this.timers.values()];
    this.timers.clear();
    for (const fn of due) fn();
  }
}

type Marked = PushMessage & { commander?: CommanderQuiet };

/** The coordinator with the rule, over a push that records. `t1` directs `t2` and `t3`. */
async function herd(options: { ident?: NotifyIdentity; read?: () => Promise<readonly DirectedBy[]> } = {}) {
  const clock = new FakeClock();
  const sent: Marked[] = [];
  const push = { send: (message: PushMessage) => void sent.push(message) };
  const snooze = { on: false, isMuted: () => snooze.on };
  const ident = options.ident ?? {};
  const wiring = { read: options.read ?? (() => Promise.resolve(PAIRS)), push, mute: snooze, herdTag: "herd", ident };
  const notifications = new CommanderNotifications(wiring, clock, makeNotifySink(push, snooze, "herd", ident), 30_000, (status) => status === "blocked" || status === "done");
  const poll = async (...panes: AgentView[]) => {
    notifications.poll(panes);
    await arrived();
  };
  await poll(dgrm(), pane("t2", "working"), pane("t3", "working"), pane("t9", "working"));
  /** The alerts since the last look: slot, title code, pane, and the commander that tells of it. */
  const alerts = () =>
    sent
      .splice(0)
      .filter((message) => message.type === undefined)
      .map((message) => [message.tag, message.titleCode, message.paneId, message.commander?.key]);
  return { clock, sent, snooze, notifications, poll, alerts };
}

describe("CommanderNotifications", () => {
  test("an agent's finish and error are left to its commander, its question is not", async () => {
    const { clock, notifications, alerts } = await herd();
    notifications.onTransition(pane("t2", "done"), "working", "done");
    notifications.onTransition(pane("t3", "idle", { workspaceId: "sp-1.w1" }), "working", "idle");
    clock.fire();
    expect(alerts()).toEqual([
      ["herd:t2", "agent.done", "t2", "sp-1"],
      ["herd:t3", "agent.done", "t3", "sp-1"],
    ]);
    notifications.onTransition(pane("t2", "blocked", { blockedBy: "error" }), "working", "blocked");
    clock.fire();
    expect(alerts()).toEqual([["herd:t2", "agent.blocked", "t2", "sp-1"]]);
    // The questions, read off the screen and as data, and the commander's own finish.
    notifications.onTransition(pane("t2", "blocked"), "working", "blocked");
    clock.fire();
    expect(alerts()).toEqual([["herd", "agent.blocked", "t2", undefined]]);
    notifications.onTransition(pane("t2", "working"), "blocked", "working");
    notifications.onTransition(pane("t3", "blocked"), "blocked", "blocked", "ask");
    clock.fire();
    expect(alerts()).toEqual([["herd", "ask.permission", "t3", undefined]]);
    notifications.onTransition(pane("t3", "working"), "blocked", "working");
    notifications.onTransition(dgrm("done"), "working", "done");
    clock.fire();
    expect(alerts()).toEqual([["herd", "agent.done", "t1", undefined]]);
  });

  test("a combined message neither counts nor names such an agent", async () => {
    const { clock, sent, notifications } = await herd();
    notifications.onTransition(pane("t2", "done", { paneLabel: "quiet one" }), "working", "done");
    notifications.onTransition(pane("t9", "done", { paneLabel: "mine" }), "working", "done");
    notifications.onTransition(dgrm("done", { paneLabel: "boss" }), "working", "done");
    clock.fire();
    const summary = sent.findLast((message) => message.tag === "herd");
    expect([summary?.titleDetail, summary?.badge, summary?.body]).toEqual([{ count: 2 }, 2, "mine, boss"]);
    expect(notifications.outstandingPaneIds().toSorted()).toEqual(["t1", "t2", "t9"]);
  });

  test("an agent that asked and then finished leaves the combined message", async () => {
    const { clock, sent, notifications } = await herd();
    notifications.onTransition(pane("t2", "blocked"), "working", "blocked");
    notifications.onTransition(pane("t9", "blocked"), "working", "blocked");
    clock.fire();
    sent.length = 0;
    notifications.onTransition(pane("t2", "done"), "blocked", "done");
    // Silently, and at once.
    expect(sent.map((message) => [message.tag, message.paneId, message.renotify])).toEqual([["herd", "t9", false]]);
    clock.fire();
    // And back: a question ends the finish.
    sent.length = 0;
    notifications.onTransition(pane("t2", "blocked"), "done", "blocked");
    expect(sent.map((message) => [message.type, message.tag])).toEqual([["clear", "herd:t2"]]);
  });

  test("everybody pushes when nobody speaks for them", async () => {
    const usual = [["herd", "agent.done", "t2", undefined]];
    // The commander has stopped, or is too old to report.
    for (const others of [[], [dgrm("unknown")]]) {
      const { clock, notifications, poll, alerts } = await herd();
      await poll(...others, pane("t2", "working"));
      notifications.onTransition(pane("t2", "done"), "working", "done");
      clock.fire();
      expect(alerts()).toEqual(usual);
    }
    // The core failed, says that nobody directs anybody, or does not answer at all: the alert waits for none of it.
    for (const read of [() => Promise.reject(new Error("made up")), () => Promise.resolve([]), () => new Promise<never>(() => {})]) {
      const { clock, notifications, alerts } = await herd({ read });
      notifications.onTransition(pane("t2", "done"), "working", "done");
      clock.fire();
      expect(alerts()).toEqual(usual);
    }
  });

  test("a commander that stops before the alert goes out no longer tells of it, and one that starts too late does not take it", async () => {
    const { clock, sent, notifications, poll, alerts } = await herd();
    notifications.onTransition(pane("t2", "done"), "working", "done");
    clock.fire();
    // Marked, but a phone that still waits asks again.
    expect(sent[0]?.commander?.speaks()).toBe(true);
    await poll(pane("t2", "done"), pane("t3", "working"));
    expect(sent[0]?.commander?.speaks()).toBe(false);
    sent.length = 0;
    // Stopped during the bridge's own wait.
    await poll(dgrm(), pane("t2", "done"), pane("t3", "working"));
    notifications.onTransition(pane("t3", "done"), "working", "done");
    await poll(pane("t2", "done"), pane("t3", "done"));
    clock.fire();
    expect(alerts()).toEqual([["herd:t3", "agent.done", "t3", undefined]]);
    // Started during it.
    notifications.onTransition(pane("t2", "working"), "done", "working");
    notifications.onTransition(pane("t2", "done"), "working", "done");
    await poll(dgrm(), pane("t2", "done"), pane("t3", "done"));
    clock.fire();
    expect(alerts()).toEqual([["herd", "agent.done", "t2", undefined]]);
  });

  test("a recorded parent mutes a finish for nobody once a commander directed the agent", async () => {
    const child = (paneId: string) => pane(paneId, "done", { quietWhenDone: true });
    const { clock, notifications, poll, alerts } = await herd();
    // While the commander speaks, each phone decides.
    notifications.onTransition(child("t2"), "working", "done");
    clock.fire();
    expect(alerts()).toEqual([["herd:t2", "agent.done", "t2", "sp-1"]]);
    // After it stopped, everybody is told. A child of any other pane stays as upstream has it.
    await poll(pane("t2", "done"), pane("t3", "working"), pane("t9", "working"));
    notifications.onTransition(child("t3"), "working", "done");
    notifications.onTransition(child("t9"), "working", "done");
    clock.fire();
    expect(alerts()).toEqual([["herd", "agent.done", "t3", undefined]]);
  });

  test("the session and the crew member are part of the commander's name", async () => {
    for (const [ident, key] of [[{ session: "work" }, "work:sp-1"], [{ host: "box" }, "box/sp-1"]] as const) {
      const { clock, sent, notifications } = await herd({ ident });
      notifications.onTransition(pane("t2", "done"), "working", "done");
      clock.fire();
      expect(sent[0]).toMatchObject({ ...ident, commander: { key } });
    }
  });

  test("seeing, closing, clearing and leaving end such an alert like any other", async () => {
    const ways: ((all: Awaited<ReturnType<typeof herd>>["notifications"]) => void)[] = [
      (all) => all.retractSeen([{ paneId: "t2", lastActiveAt: 1, lastSeenAt: 2 }]),
      (all) => all.onRemove("t2"),
      (all) => all.retractFinished(),
      (all) => all.clearAll(),
      (all) => all.onTransition(pane("t2", "working"), "done", "working"),
    ];
    for (const end of ways) {
      const { clock, sent, notifications } = await herd();
      notifications.onTransition(pane("t2", "done"), "working", "done");
      clock.fire();
      sent.length = 0;
      end(notifications);
      expect(sent.map((message) => [message.type, message.tag])).toEqual([["clear", "herd:t2"]]);
      expect(notifications.outstandingPaneIds()).toEqual([]);
    }
  });

  test("a snooze closes what a phone that asked for the agents still shows", async () => {
    const { clock, sent, snooze, notifications, poll } = await herd();
    notifications.onTransition(pane("t2", "done"), "working", "done");
    clock.fire();
    sent.length = 0;
    snooze.on = true;
    for (let i = 0; i < 2; i++) await poll(dgrm(), pane("t2", "done"));
    expect(sent.map((message) => [message.type, message.tag])).toEqual([["clear", "herd:t2"]]);
  });
});

test("a member's answer is read for its pairs, and anything else is unknown", async () => {
  const wire = { commanders: [{ paneId: "t1", workspaceId: "sp-1", reportsState: true, features: ["agents"], agents: [{ paneId: "t2", role: "coder" }] }] };
  const pairs = [{ paneId: "t1", workspaceId: "sp-1", agents: [{ paneId: "t2" }] }];
  expect(parseDirected(wire)).toEqual(pairs);
  expect(parseDirected({ commanders: [] })).toEqual([]);
  for (const body of [null, [], {}, { commanders: {} }, { commanders: [null] }, { commanders: [{ paneId: "t1", workspaceId: "sp-1" }] }, { commanders: [{ paneId: "t1", agents: [] }] }, { commanders: [{ paneId: "t1", workspaceId: "sp-1", agents: [{}] }] }]) {
    expect(parseDirected(body)).toBeNull();
  }
  const answered = (value: Response) => memberDirected(Promise.resolve({ ok: true, value, status: value.status, member: "box", receivedAt: 0, date: null }));
  expect(await answered(Response.json(wire))).toEqual(pairs);
  // A member of an older build has no such route.
  expect(await answered(new Response("not found", { status: 404 }))).toBeNull();
});
