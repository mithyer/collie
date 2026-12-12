// Tests for bridge/dogr-seen.ts: a pane the Dogr desktop showed must stop counting as news for the phone.
// OURS, NOT UPSTREAM'S: the desktop writes the core document `dogr-seen`; Collie reads it and ends the alert.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ActivityLedger } from "./activity.ts";
import { DogrSeenSync, SEEN_DOCUMENT, parseSeenDocument, parseStatusTimes, watchDogrSeen } from "./dogr-seen.ts";
import type { DogrWorkspaceRPC } from "./dogr-workspaces-rpc.ts";
import type { JsonObject, JsonValue } from "./json.ts";
import { NotificationCoordinator, type HerdSummary, type NotifyClock, type NotifySink } from "./notifications.ts";
import type { AgentStatus, AgentView } from "./types.ts";

/** Lets every already-resolved promise of the fire-and-forget read finish (a timer runs after the whole microtask queue). */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A core that answers `doc.get` and `terminal.list` from plain data and counts every call it gets. */
class FakeCore implements DogrWorkspaceRPC {
  readonly calls: string[] = [];
  /** What `doc.get` answers for `dogr-seen`; a function so a test may change it between polls. */
  doc: JsonValue = { version: 0, value: null };
  terminals: JsonValue = { terminals: [] };
  /** Makes every call fail, as an unreachable core does. */
  broken = false;

  async dogrWorkspaceCall(method: "hello" | "doc.get" | "doc.set" | "terminal.list", params: JsonObject): Promise<JsonValue> {
    this.calls.push(method);
    if (this.broken) throw new Error("core unreachable");
    if (method === "doc.get") {
      expect(params).toEqual({ name: SEEN_DOCUMENT });
      return this.doc;
    }
    if (method === "terminal.list") return this.terminals;
    throw new Error(`unexpected ${method}`);
  }

  /** The document as the desktop writes it: schema 1 and a `seen` map. */
  setSeen(seen: Record<string, number>): void {
    this.doc = { version: 7, value: { schema: 1, seen, base: {} } };
  }

  /** The terminal list with these `status_ms` values. */
  setStatusTimes(times: Record<string, number>): void {
    this.terminals = { terminals: Object.entries(times).map(([address, status_ms]) => ({ address, status_ms, state: "live" })) };
  }
}

describe("parseSeenDocument", () => {
  test("reads the seen map and refuses what it cannot read", () => {
    expect([...(parseSeenDocument({ version: 3, value: { schema: 1, seen: { t1: 100, t2: 250 }, base: { t1: 90 } } }) ?? [])]).toEqual([
      ["t1", 100],
      ["t2", 250],
    ]);
    // A document nobody wrote yet is empty, not unreadable.
    expect(parseSeenDocument({ version: 0, value: null })?.size).toBe(0);
    // A later Dogr may change the format: such a document is not used.
    expect(parseSeenDocument({ version: 3, value: { schema: 2, seen: { t1: 1 } } })).toBeNull();
    expect(parseSeenDocument({ version: 3, value: { seen: { t1: 1 } } })).toBeNull();
    expect(parseSeenDocument({ version: 3, value: { schema: 1 } })).toBeNull();
    expect(parseSeenDocument(null)).toBeNull();
    expect(parseSeenDocument("seen")).toBeNull();
    // An entry that is not a time is skipped; the others stay.
    expect([...(parseSeenDocument({ version: 3, value: { schema: 1, seen: { t1: "soon", t2: -5, t3: 9 } } }) ?? [])]).toEqual([["t3", 9]]);
  });
});

describe("parseStatusTimes", () => {
  test("reads the status times of a terminal list", () => {
    const times = parseStatusTimes({
      terminals: [{ address: "t1", status_ms: 100 }, { address: "t2" }, { address: "mb/t3", status_ms: 5 }, { status_ms: 7 }, "junk"],
    });
    expect([...times]).toEqual([
      ["t1", 100],
      ["mb/t3", 5],
    ]);
    expect(parseStatusTimes({ nothing: true }).size).toBe(0);
    expect(parseStatusTimes(null).size).toBe(0);
  });
});

describe("DogrSeenSync.shown", () => {
  test("a pane is shown when its record is not older than its status", async () => {
    const core = new FakeCore();
    core.setSeen({ t1: 500, t2: 400, t3: 900 });
    core.setStatusTimes({ t1: 500, t2: 450, t3: 100, t4: 10 });
    const sync = new DogrSeenSync(core);
    // t1: shown at exactly its status time; t2: the status changed after the record; t3: shown after; t4: no record; t5: no terminal.
    expect(await sync.shown(["t1", "t2", "t3", "t4", "t5"])).toEqual(["t1", "t3"]);
  });

  test("reads nothing when no pane is unseen, and no terminal list when the document names none of them", async () => {
    const core = new FakeCore();
    const sync = new DogrSeenSync(core);
    expect(await sync.shown([])).toEqual([]);
    expect(core.calls).toEqual([]);
    core.setSeen({ t9: 1 });
    expect(await sync.shown(["t1"])).toEqual([]);
    expect(core.calls).toEqual(["doc.get"]);
  });

  test("a document of another format shows nothing", async () => {
    const core = new FakeCore();
    core.doc = { version: 2, value: { schema: 2, seen: { t1: 1 } } };
    core.setStatusTimes({ t1: 1 });
    expect(await new DogrSeenSync(core).shown(["t1"])).toEqual([]);
    expect(core.calls).toEqual(["doc.get"]);
  });
});

describe("DogrSeenSync.observe", () => {
  test("reads once per gap, one at a time, and warns once per failure streak", async () => {
    const core = new FakeCore();
    core.setSeen({ t1: 10 });
    core.setStatusTimes({ t1: 10 });
    let clock = 1_000;
    const warnings: string[] = [];
    const sync = new DogrSeenSync(core, () => clock, 3_000, (message) => warnings.push(message));
    const shown: string[] = [];

    sync.observe(["t1"], (id) => shown.push(id));
    sync.observe(["t1"], (id) => shown.push(id)); // the first read is still in flight
    await settle();
    expect(shown).toEqual(["t1"]);
    expect(core.calls.filter((call) => call === "doc.get")).toHaveLength(1);

    clock += 2_999; // inside the gap
    sync.observe(["t1"], (id) => shown.push(id));
    await settle();
    expect(core.calls.filter((call) => call === "doc.get")).toHaveLength(1);

    clock += 1; // the gap is over
    sync.observe(["t1"], (id) => shown.push(id));
    await settle();
    expect(core.calls.filter((call) => call === "doc.get")).toHaveLength(2);

    // An unreachable core: two failed reads, one warning; the next good read ends the streak.
    core.broken = true;
    clock += 3_000;
    sync.observe(["t1"], () => {});
    await settle();
    clock += 3_000;
    sync.observe(["t1"], () => {});
    await settle();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("core unreachable");
    core.broken = false;
    clock += 3_000;
    sync.observe(["t1"], () => {});
    await settle();
    core.broken = true;
    clock += 3_000;
    sync.observe(["t1"], () => {});
    await settle();
    expect(warnings).toHaveLength(2);
  });

  test("a listener that throws does not break the next read", async () => {
    const core = new FakeCore();
    core.setSeen({ t1: 10 });
    core.setStatusTimes({ t1: 10 });
    let clock = 0;
    const warnings: string[] = [];
    const sync = new DogrSeenSync(core, () => clock, 1, (message) => warnings.push(message));
    sync.observe(["t1"], () => {
      throw new Error("listener broke");
    });
    await settle();
    clock += 10;
    const shown: string[] = [];
    sync.observe(["t1"], (id) => shown.push(id));
    await settle();
    expect(shown).toEqual(["t1"]);
    expect(warnings).toHaveLength(1);
  });
});

// ── the whole road: ledger, coordinator and the desktop's record ─────────────────────────────

class FakeClock implements NotifyClock<number> {
  private readonly timers = new Map<number, () => void>();
  private next = 1;
  schedule(fn: () => void): number {
    const id = this.next++;
    this.timers.set(id, fn);
    return id;
  }
  cancel(handle: number): void {
    this.timers.delete(handle);
  }
  fireAll(): void {
    const fns = [...this.timers.values()];
    this.timers.clear();
    for (const fn of fns) fn();
  }
}

class RecordingSink implements NotifySink {
  readonly events: string[] = [];
  render(summary: HerdSummary): void {
    this.events.push(`render ${summary.paneId ?? "herd"}`);
  }
  clear(): void {
    this.events.push("clear");
  }
  renderPane(paneId: string): void {
    this.events.push(`render ${paneId}`);
  }
  clearPane(paneId: string): void {
    this.events.push(`clear ${paneId}`);
  }
}

function agent(paneId: string, status: AgentStatus, extra: Partial<AgentView> = {}): AgentView {
  return { paneId, workspaceId: "w1", workspaceLabel: "demo", workspaceNumber: 1, tabId: "w1:t1", agent: "pi", status, cwd: "/tmp/demo", focused: false, kind: "agent", ...extra };
}

/** One session wired the way bridge/index.ts wires it, with a core that the test controls. */
function session() {
  const dir = mkdtempSync(join(tmpdir(), "dogr-seen-"));
  let now = 1_000;
  const activity = new ActivityLedger({ stateDir: dir }, () => now, 3_600_000);
  const clock = new FakeClock();
  const sink = new RecordingSink();
  const notifications = new NotificationCoordinator(clock, sink, 30_000, (status) => status === "done" || status === "blocked");
  const core = new FakeCore();
  let listener: ((snapshot: { agents: readonly AgentView[] }) => void) | null = null;
  const sync = watchDogrSeen({
    engine: {
      onUpdate: (fn) => {
        listener = fn;
      },
    },
    activity,
    session: "default",
    host: core,
    notifications,
  });
  return {
    activity,
    clock,
    sink,
    core,
    notifications,
    sync,
    /** The pane is first seen (seen, nothing to say), then finishes at `at`: the ledger says unseen and the alert is armed. */
    finish(paneId: string, at: number): AgentView {
      now = at - 1;
      activity.ensure("default", paneId);
      now = at;
      activity.noteActive("default", paneId);
      const done = agent(paneId, "done");
      notifications.onTransition(done, "working", "done");
      return done;
    },
    poll(agents: AgentView[]): void {
      listener?.({ agents });
    },
    cleanup: () => {
      activity.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("watchDogrSeen", () => {
  test("a pane the desktop showed gets no push, and the ledger counts it seen", async () => {
    const s = session();
    try {
      const done = s.finish("t1", 5_000);
      s.core.setSeen({ t1: 4_800 });
      s.core.setStatusTimes({ t1: 4_800 });
      s.poll([done]);
      await settle();
      s.clock.fireAll(); // the debounce runs out: the alert was cancelled, so nothing is sent
      expect(s.sink.events).toEqual([]);
      const entry = s.activity.get("default", "t1");
      expect(entry !== undefined && entry.seenAt >= entry.activeAt).toBe(true);
    } finally {
      s.cleanup();
    }
  });

  test("an alert that was already delivered is retracted", async () => {
    const s = session();
    try {
      const done = s.finish("t1", 5_000);
      s.clock.fireAll();
      expect(s.sink.events).toEqual(["render t1"]);
      s.core.setSeen({ t1: 4_800 });
      s.core.setStatusTimes({ t1: 4_800 });
      s.poll([done]);
      await settle();
      expect(s.sink.events.at(-1)).toBe("clear");
    } finally {
      s.cleanup();
    }
  });

  test("a status that changed after the desktop's record still pushes", async () => {
    const s = session();
    try {
      const done = s.finish("t1", 5_000);
      s.core.setSeen({ t1: 4_000 });
      s.core.setStatusTimes({ t1: 4_800 });
      s.poll([done]);
      await settle();
      s.clock.fireAll();
      expect(s.sink.events).toEqual(["render t1"]);
      const entry = s.activity.get("default", "t1");
      expect(entry !== undefined && entry.activeAt > entry.seenAt).toBe(true);
    } finally {
      s.cleanup();
    }
  });

  test("a pane marked unseen by hand is left alone, and nothing is read for a pane that waits on an answer", async () => {
    const s = session();
    try {
      s.core.setSeen({ t1: 9_999, t2: 9_999 });
      s.core.setStatusTimes({ t1: 1, t2: 1 });
      // t1 was seen, then the person marked it unseen by hand.
      s.activity.ensure("default", "t1");
      expect(s.activity.noteUnread("default", "t1")).toBe(true);
      s.poll([agent("t1", "done"), agent("t2", "blocked")]);
      await settle();
      expect(s.core.calls).toEqual([]);
      const entry = s.activity.get("default", "t1");
      expect(entry !== undefined && entry.activeAt > entry.seenAt).toBe(true);
    } finally {
      s.cleanup();
    }
  });

  test("an adapter without the Dogr transport switches the sync off", () => {
    let registered = false;
    const dir = mkdtempSync(join(tmpdir(), "dogr-seen-"));
    try {
      const activity = new ActivityLedger({ stateDir: dir });
      const sync = watchDogrSeen({
        engine: {
          onUpdate: () => {
            registered = true;
          },
        },
        activity,
        session: "default",
        host: {},
        notifications: new NotificationCoordinator(new FakeClock(), new RecordingSink(), 1, () => true),
      });
      expect(sync).toBeNull();
      expect(registered).toBe(false);
      activity.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
