import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "./config.ts";
import type { JsonObject } from "./json.ts";
import { defaultPhoneRules, type EventRule, type PhoneRules, RulesGate, RulesStore } from "./notify-rules.ts";
import { CLEAR_BURST_MS, Push, subscriptionHosts } from "./push.ts";
import type { PushMessage, PushSender, SendOptions, StoredSubscription } from "./push.ts";

// The seam between push.ts and the per-phone rules: what each subscription is sent, when, and what a
// clear or a newer render cancels. The gate is the real one over a real store; only the clock, the
// sender and the screen are the test's own. The rules themselves are in notify-rules.test.ts.

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "collie-push-rules-"));
  dirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

/** A clock the test moves by hand, with the timers due at each step fired in order. */
class ManualClock {
  t = Date.UTC(2026, 10, 14, 12);
  private timers: { at: number; fn: () => void }[] = [];
  now = () => this.t;
  schedule = (fn: () => void, delayMs: number): number => {
    this.timers.push({ at: this.t + delayMs, fn });
    return this.timers.length;
  };
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    // Step timer by timer, so a timer that sets another one is honoured inside the same advance.
    for (;;) {
      const due = this.timers.filter((x) => x.at <= target).toSorted((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
      await Bun.sleep(0);
    }
    this.t = target;
    await Bun.sleep(0);
  }
}

type Sent = { endpoint: string; body: JsonObject; options: SendOptions };

/** A Push with the real gate, phones named by endpoint and pairing label, and a recording sender. */
async function rig(
  phones: { endpoint: string; device?: string; rules?: PhoneRules; alertOnly?: boolean; hosts?: string[] }[],
  options: { bridgeDelayMs?: number; withGate?: boolean; revisions?: number[] } = {},
) {
  const cfg = { ...loadConfig(), stateDir: await tempDir() };
  const store = new RulesStore(cfg);
  const clock = new ManualClock();
  const sent: Sent[] = [];
  const sender: PushSender = (s, payload, sendOptions) => {
    sent.push({ endpoint: s.endpoint, body: JSON.parse(payload), options: sendOptions });
    return Promise.resolve();
  };
  const reads: number[] = [];
  const script = options.revisions ?? [1];
  const gate = new RulesGate({
    store,
    prefs: () => ({ blocked: true, done: true }),
    bridgeDelayMs: options.bridgeDelayMs ?? 30_000,
    revision: () => {
      const next = script[Math.min(reads.length, script.length - 1)];
      reads.push(reads.length);
      return Promise.resolve(next);
    },
    sleep: () => Promise.resolve(),
    now: clock.now,
  });
  const push = new Push(cfg, sender, { clock, gate: options.withGate === false ? undefined : gate });
  // Bracket access reaches Push's private state without an assertion, so the compiler still checks
  // both fields against their real declarations.
  push["_enabled"] = true;
  for (const p of phones) {
    const row: StoredSubscription = { endpoint: p.endpoint, keys: { p256dh: "p", auth: "a" }, device: p.device };
    if (p.alertOnly === true) row.alertOnly = true;
    if (p.hosts !== undefined) row.hosts = p.hosts;
    push["subs"].set(p.endpoint, row);
    if (p.device !== undefined && p.rules !== undefined) await store.set(p.device, p.rules);
  }
  /** What reached one phone as a notification (a clear is silent and not counted). */
  const shown = (endpoint: string) => sent.filter((x) => x.endpoint === endpoint && x.body.title !== undefined);
  return { push, clock, sent, shown, store, reads };
}

/**
 * The defaults with some fields replaced, as a phone's upload would. The screen-stillness check is
 * off unless a test asks: `steadySec` sets it for both event kinds, an event's own value wins.
 */
function rules(
  change: Omit<Partial<PhoneRules>, "blocked" | "done"> & {
    blocked?: Partial<EventRule>;
    done?: Partial<EventRule>;
    steadySec?: number;
  } = {},
): PhoneRules {
  const base = defaultPhoneRules();
  const { blocked, done, steadySec, ...rest } = change;
  const steady = steadySec ?? 0;
  return {
    ...base,
    ...rest,
    blocked: { ...base.blocked, steadySec: steady, ...blocked },
    done: { ...base.done, steadySec: steady, ...done },
  };
}

const alert = (tag: string, paneId = "w1:p1", titleCode: PushMessage["titleCode"] = "agent.blocked"): PushMessage => ({
  title: "claude needs you",
  titleCode,
  body: "demo",
  tag,
  paneId,
  badge: 1,
  renotify: true,
});

describe("Push with the phones' rules", () => {
  test("without a gate nothing changes: every phone gets the alert at once", async () => {
    const { push, shown } = await rig(
      [
        { endpoint: "a", device: "pixel", rules: rules({ blocked: { on: false, waitSec: 90 } }) },
        { endpoint: "b", device: "mac" },
      ],
      { withGate: false },
    );
    await push.send(alert("collie:herd:p1"));
    expect(shown("a")).toHaveLength(1);
    expect(shown("b")).toHaveLength(1);
  });

  test("a phone with no upload gets the alert at once when nobody asked for less", async () => {
    const { push, shown } = await rig([{ endpoint: "a", device: "pixel" }]);
    await push.send(alert("collie:herd:p1"));
    expect(shown("a")).toHaveLength(1);
  });

  test("each phone waits what it asked for beyond the machine's own wait", async () => {
    const { push, clock, shown } = await rig(
      [
        { endpoint: "quick", device: "pixel", rules: rules({ blocked: { on: true, waitSec: 5 } }) },
        { endpoint: "slow", device: "mac", rules: rules({ blocked: { on: true, waitSec: 60 } }) },
      ],
      { bridgeDelayMs: 30_000 },
    );
    // The coordinator would fire after the shortest wait (5 s); this is the moment it does.
    await push.send(alert("collie:herd:p1"));
    expect(shown("quick")).toHaveLength(1);
    expect(shown("slow")).toHaveLength(0);
    await clock.advance(54_000);
    expect(shown("slow")).toHaveLength(0);
    await clock.advance(1_000);
    expect(shown("slow")).toHaveLength(1);
    expect(shown("slow")[0]!.body.tag).toBe("collie:herd:p1");
  });

  test("an event, a pane or the quiet hours can keep an alert from one phone and not another", async () => {
    const { push, shown } = await rig([
      { endpoint: "eventOff", device: "a", rules: rules({ blocked: { on: false, waitSec: 30 } }) },
      { endpoint: "paneOff", device: "b", rules: rules({ panes: { "w1:p1": "off" } }) },
      // 12:00 UTC is inside a window that runs 11:00 to 13:00 on a UTC clock.
      { endpoint: "quiet", device: "c", rules: rules({ quiet: { on: true, fromMin: 11 * 60, toMin: 13 * 60, utcOffsetMin: 0 } }) },
      { endpoint: "open", device: "d", rules: rules() },
    ]);
    await push.send(alert("collie:herd:p1"));
    expect(shown("eventOff")).toHaveLength(0);
    expect(shown("paneOff")).toHaveLength(0);
    expect(shown("quiet")).toHaveLength(0);
    expect(shown("open")).toHaveLength(1);
  });

  test("a message that is not an agent alert is not held back by the rules", async () => {
    const { push, shown } = await rig([
      { endpoint: "a", device: "pixel", rules: rules({ blocked: { on: false, waitSec: 30 }, done: { on: false, waitSec: 30 } }) },
    ]);
    await push.send({ type: "update", title: "Update available", body: "1.29.0", tag: "collie:update" });
    // A title the operator typed carries no code and passes as well.
    await push.send({ title: "hello", body: "from push-test", tag: "collie:test" });
    expect(shown("a")).toHaveLength(2);
  });

  test("the screen is watched before a waiting alert goes out", async () => {
    const { push, clock, shown, reads } = await rig(
      [{ endpoint: "a", device: "pixel", rules: rules({ steadySec: 5, blocked: { on: true, waitSec: 30 } }) }],
      { revisions: [1, 2, 2] },
    );
    await push.send(alert("collie:herd:p1"));
    expect(shown("a")).toHaveLength(0);
    await clock.advance(0);
    expect(shown("a")).toHaveLength(1);
    // One read to start and two more before two of them agreed.
    expect(reads).toHaveLength(3);
  });

  test("a clear takes back an alert that is still waiting", async () => {
    const { push, clock, shown } = await rig([{ endpoint: "a", device: "pixel", rules: rules({ blocked: { on: true, waitSec: 60 } }) }]);
    await push.send(alert("collie:herd:p1"));
    await clock.advance(10_000);
    await push.send({ type: "clear", tag: "collie:herd:p1" });
    await clock.advance(120_000 + CLEAR_BURST_MS);
    expect(shown("a")).toHaveLength(0);
  });

  test("a newer alert for the slot replaces the one that is waiting", async () => {
    const { push, clock, shown } = await rig([{ endpoint: "a", device: "pixel", rules: rules({ blocked: { on: true, waitSec: 60 } }) }]);
    await push.send({ ...alert("collie:herd:p1"), body: "first" });
    await clock.advance(20_000);
    await push.send({ ...alert("collie:herd:p1"), body: "second" });
    await clock.advance(120_000);
    expect(shown("a").map((x) => x.body.body)).toEqual(["second"]);
  });

  test("rules changed while an alert waits are applied when it is due", async () => {
    const { push, clock, shown, store } = await rig([{ endpoint: "a", device: "pixel", rules: rules({ blocked: { on: true, waitSec: 60 } }) }]);
    await push.send(alert("collie:herd:p1"));
    await clock.advance(10_000);
    await store.set("pixel", rules({ blocked: { on: false, waitSec: 60 } }));
    await clock.advance(60_000);
    expect(shown("a")).toHaveLength(0);
  });

  test("a phone taken off the list while its alert waits is not sent to", async () => {
    const { push, clock, shown } = await rig([{ endpoint: "a", device: "pixel", rules: rules({ blocked: { on: true, waitSec: 60 } }) }]);
    await push.send(alert("collie:herd:p1"));
    push["subs"].delete("a");
    await clock.advance(120_000);
    expect(shown("a")).toHaveLength(0);
  });

  test("reminders go out at the chosen interval, as many times as chosen, and then stop", async () => {
    const { push, clock, shown } = await rig([
      { endpoint: "a", device: "pixel", rules: rules({ repeat: { on: true, everyMin: 10, count: 2 } }) },
      { endpoint: "b", device: "mac", rules: rules() },
    ]);
    await push.send(alert("collie:herd:p1"));
    expect(shown("a")).toHaveLength(1);
    await clock.advance(9 * 60_000);
    expect(shown("a")).toHaveLength(1);
    await clock.advance(60_000);
    expect(shown("a")).toHaveLength(2);
    expect(shown("a")[1]!.body.renotify).toBe(true);
    await clock.advance(10 * 60_000);
    expect(shown("a")).toHaveLength(3);
    await clock.advance(60 * 60_000);
    expect(shown("a")).toHaveLength(3);
    // A phone that did not ask for reminders gets the one alert only.
    expect(shown("b")).toHaveLength(1);
  });

  test("a clear ends the reminders", async () => {
    const { push, clock, shown } = await rig([{ endpoint: "a", device: "pixel", rules: rules({ repeat: { on: true, everyMin: 10, count: 3 } }) }]);
    await push.send(alert("collie:herd:p1"));
    await clock.advance(10 * 60_000);
    expect(shown("a")).toHaveLength(2);
    await push.send({ type: "clear", tag: "collie:herd:p1" });
    await clock.advance(60 * 60_000);
    expect(shown("a")).toHaveLength(2);
  });

  test("a reminder due inside the quiet hours is skipped, and the next one still goes out", async () => {
    // 12:00 UTC now; a window from 12:05 to 12:15 swallows the first reminder (12:10) only.
    const { push, clock, shown } = await rig([
      {
        endpoint: "a",
        device: "pixel",
        rules: rules({
          repeat: { on: true, everyMin: 10, count: 2 },
          quiet: { on: true, fromMin: 12 * 60 + 5, toMin: 12 * 60 + 15, utcOffsetMin: 0 },
        }),
      },
    ]);
    await push.send(alert("collie:herd:p1"));
    expect(shown("a")).toHaveLength(1);
    await clock.advance(10 * 60_000);
    expect(shown("a")).toHaveLength(1);
    await clock.advance(10 * 60_000);
    expect(shown("a")).toHaveLength(2);
  });

  test("a done alert is never repeated", async () => {
    const { push, clock, shown } = await rig([{ endpoint: "a", device: "pixel", rules: rules({ repeat: { on: true, everyMin: 10, count: 3 } }) }]);
    await push.send(alert("collie:herd:p1", "w1:p1", "agent.done"));
    await clock.advance(60 * 60_000);
    expect(shown("a")).toHaveLength(1);
  });
});

// A client behind the relay (the Dogr app) cannot take an alert back: a clear sent to it would show
// up as a message of its own. So it is registered `alertOnly`, and Push leaves the clears out.
describe("Push and a client that cannot take an alert back", () => {
  /** What reached one phone as a clear. */
  const clears = (sent: Sent[], endpoint: string) => sent.filter((x) => x.endpoint === endpoint && x.body.type === "clear");

  test("a clear goes to a browser and not to an alert-only phone, which still gets every alert", async () => {
    const { push, clock, sent, shown } = await rig([
      { endpoint: "browser", device: "mac" },
      { endpoint: "app", device: "pixel", alertOnly: true },
    ]);
    await push.send(alert("collie:herd:p1"));
    expect(shown("browser")).toHaveLength(1);
    expect(shown("app")).toHaveLength(1);
    await push.send({ type: "clear", tag: "collie:herd:p1", title: "", body: "" });
    await clock.advance(CLEAR_BURST_MS + 1);
    expect(clears(sent, "browser")).toHaveLength(1);
    expect(clears(sent, "app")).toHaveLength(0);
  });

  test("a clear with no slot is left out for the alert-only phone too", async () => {
    const { push, sent } = await rig([
      { endpoint: "browser", device: "mac" },
      { endpoint: "app", device: "pixel", alertOnly: true },
    ]);
    await push.send({ type: "clear", title: "", body: "" });
    expect(clears(sent, "browser")).toHaveLength(1);
    expect(clears(sent, "app")).toHaveLength(0);
  });

  test("a clear does not use up the alert-only phone's silent-clear budget", async () => {
    const { push, clock, sent } = await rig([{ endpoint: "app", device: "pixel", alertOnly: true }]);
    for (let n = 0; n < 8; n += 1) {
      await push.send({ type: "clear", tag: `collie:herd:p${n}`, title: "", body: "" });
      await clock.advance(CLEAR_BURST_MS + 1);
    }
    expect(clears(sent, "app")).toHaveLength(0);
    expect(push["clearSpends"].get("app") ?? []).toHaveLength(0);
  });

  test("a registration that says alertOnly is stored as such, and one that does not is not", async () => {
    const { push } = await rig([]);
    const keys = { p256dh: "p", auth: "a" };
    await push.addSubscription({ endpoint: "https://relay.example/v1/push/x", keys }, { alertOnly: true });
    await push.addSubscription({ endpoint: "https://push.example/y", keys }, {});
    expect(push["subs"].get("https://relay.example/v1/push/x")?.alertOnly).toBe(true);
    expect(push["subs"].get("https://push.example/y")?.alertOnly).toBeUndefined();
    // Registering the same endpoint again without the flag takes it away: the registration is the truth.
    await push.addSubscription({ endpoint: "https://relay.example/v1/push/x", keys }, {});
    expect(push["subs"].get("https://relay.example/v1/push/x")?.alertOnly).toBeUndefined();
  });
});

// A phone that keeps a crew member's card but no card of the lead registers with `hosts`, and gets
// the alerts of those members only (StoredSubscription.hosts).
describe("Push and a registration for some crew members only", () => {
  const keys = { p256dh: "p", auth: "a" };

  test("the row gets its members' alerts and not the lead's own or another member's; a plain row gets all", async () => {
    const { push, shown } = await rig([
      { endpoint: "browser", device: "mac" },
      { endpoint: "app", device: "pixel", alertOnly: true, hosts: ["mb24"] },
    ]);
    await push.send(alert("collie:herd:p1"));
    await push.send({ ...alert("collie:herd:h:mb24:p2", "w1:p2"), host: "mb24" });
    await push.send({ ...alert("collie:herd:h:mb9:p3", "w1:p3"), host: "mb9" });
    expect(shown("browser").map((x) => x.body.tag)).toEqual([
      "collie:herd:p1",
      "collie:herd:h:mb24:p2",
      "collie:herd:h:mb9:p3",
    ]);
    expect(shown("app").map((x) => x.body.tag)).toEqual(["collie:herd:h:mb24:p2"]);
  });

  test("a left-out alert neither waits nor reminds on that row", async () => {
    const { push, clock, shown } = await rig([
      { endpoint: "app", device: "pixel", alertOnly: true, hosts: ["mb24"], rules: rules({ blocked: { waitSec: 60 } }) },
    ]);
    await push.send(alert("collie:herd:p1"));
    expect(push["parked"].get("app")?.size ?? 0).toBe(0);
    await clock.advance(10 * 60_000);
    expect(shown("app")).toHaveLength(0);
  });

  test("a machine alert follows the machine it names, and the lead's update alert is left out", async () => {
    const { push, shown } = await rig([
      { endpoint: "browser", device: "mac" },
      { endpoint: "app", device: "pixel", alertOnly: true, hosts: ["mb24"] },
    ]);
    const load = (machine: string): PushMessage => ({
      type: "machine",
      tag: `collie:machine:${machine}:cpu`,
      title: "CPU",
      body: "busy",
      machine,
      target: "machine",
    });
    await push.send(load("mb24"));
    await push.send(load("lead"));
    await push.send({ type: "update", tag: "collie:update", title: "Update", body: "new" });
    expect(shown("browser")).toHaveLength(3);
    expect(shown("app").map((x) => x.body.tag)).toEqual(["collie:machine:mb24:cpu"]);
  });

  test("the list is what the registration says, and it survives a restart", async () => {
    const { push } = await rig([]);
    await push.addSubscription({ endpoint: "https://relay.example/v1/push/x", keys }, { hosts: ["mb24"] });
    expect(push["subs"].get("https://relay.example/v1/push/x")?.hosts).toEqual(["mb24"]);
    const again = new Push(push["cfg"], () => Promise.resolve());
    await again.loadStore();
    expect(again["subs"].get("https://relay.example/v1/push/x")?.hosts).toEqual(["mb24"]);
    // Registering the same endpoint without the list takes it away: the row gets every alert again.
    await push.addSubscription({ endpoint: "https://relay.example/v1/push/x", keys }, {});
    expect(push["subs"].get("https://relay.example/v1/push/x")?.hosts).toBeUndefined();
  });

  test("subscriptionHosts reads absent, valid and malformed lists", () => {
    expect(subscriptionHosts(undefined)).toBeUndefined();
    expect(subscriptionHosts(["mb24", "mb9", "mb24"])).toEqual(["mb24", "mb9"]);
    expect(subscriptionHosts([])).toBeNull();
    expect(subscriptionHosts("mb24")).toBeNull();
    expect(subscriptionHosts(["mb24", 7])).toBeNull();
    expect(subscriptionHosts([""])).toBeNull();
    expect(subscriptionHosts(["x".repeat(201)])).toBeNull();
    expect(subscriptionHosts(Array.from({ length: 65 }, (_, n) => `m${n}`))).toBeNull();
  });
});

// A phone that turns notifications off takes its own subscription away (`DELETE /api/subscribe`).
describe("removing one's own subscription", () => {
  const keys = { p256dh: "p", auth: "a" };

  test("the device that registered it can remove it, and only the exact endpoint goes", async () => {
    const { push } = await rig([]);
    await push.addSubscription({ endpoint: "https://relay.example/v1/push/a", keys }, { device: "pixel" });
    await push.addSubscription({ endpoint: "https://relay.example/v1/push/b", keys }, { device: "pixel" });
    expect(await push.removeOwn("https://relay.example/v1/push/a", "pixel")).toBe(true);
    expect(push["subs"].has("https://relay.example/v1/push/a")).toBe(false);
    expect(push["subs"].has("https://relay.example/v1/push/b")).toBe(true);
  });

  test("another device cannot remove it, and a request with no device label removes nothing", async () => {
    const { push } = await rig([]);
    await push.addSubscription({ endpoint: "https://relay.example/v1/push/a", keys }, { device: "pixel" });
    expect(await push.removeOwn("https://relay.example/v1/push/a", "iphone")).toBe(false);
    expect(await push.removeOwn("https://relay.example/v1/push/a", undefined)).toBe(false);
    expect(push["subs"].has("https://relay.example/v1/push/a")).toBe(true);
  });

  test("a row registered with no device label belongs to no one who can ask", async () => {
    const { push } = await rig([]);
    await push.addSubscription({ endpoint: "https://push.example/web", keys }, {});
    expect(await push.removeOwn("https://push.example/web", "pixel")).toBe(false);
    expect(push["subs"].has("https://push.example/web")).toBe(true);
  });

  test("an unknown endpoint is reported as not removed", async () => {
    const { push } = await rig([]);
    expect(await push.removeOwn("https://relay.example/v1/push/none", "pixel")).toBe(false);
  });
});
