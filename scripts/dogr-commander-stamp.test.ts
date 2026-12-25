// The commander's release hooks, tested on a stamped copy of the real bridge in a scratch folder: the checkout is never changed. The
// server listens on a spare loopback port with scripted sessions and a scripted crew member; no core and no agent is involved.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityLedger } from "../bridge/activity.ts";
import { AuditLog } from "../bridge/audit.ts";
import { loadConfig } from "../bridge/config.ts";
import { member } from "../bridge/crew/fixtures.ts";
import { CrewRegistry } from "../bridge/crew/registry.ts";
import type { JsonObject, JsonValue } from "../bridge/json.ts";
import { parseTerminal } from "../bridge/mux/herdr-core/client.ts";
import { muxOk } from "../bridge/mux/types.ts";
import { NotifyPrefsStore } from "../bridge/notify-prefs.ts";
import { filePairingIo, PairingStore } from "../bridge/pairing.ts";
import { Push } from "../bridge/push.ts";
import { SessionRegistry, type SessionParts } from "../bridge/sessions.ts";
import { Snooze } from "../bridge/snooze.ts";
import type { UpdateMonitor } from "../bridge/update.ts";
import { DOGR_COMMANDER_STAMPS } from "./dogr-commander-stamp.ts";

const ROOT = join(import.meta.dir, "..");
/** The upstream text of a file of this checkout. */
const upstream = (file: string): string => readFileSync(join(ROOT, file), "utf8");

describe("the stamps", () => {
  for (const [file, stamp] of DOGR_COMMANDER_STAMPS) {
    test(`${file}: applied once, and refused when upstream changed or a block is incomplete`, () => {
      const source = upstream(file);
      const stamped = stamp(source);
      expect(stamped).not.toBe(source);
      // A second run changes nothing.
      expect(stamp(stamped)).toBe(stamped);
      expect(() => stamp("// upstream changed\n")).toThrow(`${file}: the Dogr commander stamp expected this upstream text once, found 0`);
      expect(() => stamp(`${source}\n${source}`)).toThrow("found 2");
      // Every line a stamp adds belongs to a block: without it the file is half stamped.
      const before = new Set(source.split("\n"));
      const added = stamped.split("\n").filter((line) => !before.has(line) && line.trim() !== "" && !line.includes("// Dogr commander:"));
      expect(added.length).toBeGreaterThan(0);
      for (const line of added) expect(() => stamp(stamped.replace(line, () => "// lost"))).toThrow("partial Dogr commander stamp");
    });
  }
});

/** The stamped copy of the bridge and the folder of the server's state. */
let copy = "";
let state = "";

beforeAll(() => {
  copy = mkdtempSync(join(tmpdir(), "dogr-commander-stamp-"));
  state = mkdtempSync(join(tmpdir(), "dogr-commander-state-"));
  // Everything the bridge imports from outside stays the checkout's own.
  for (const entry of readdirSync(ROOT)) if (entry !== "bridge" && !entry.startsWith(".")) symlinkSync(join(ROOT, entry), join(copy, entry));
  cpSync(join(ROOT, "bridge"), join(copy, "bridge"), { recursive: true, filter: (path) => !path.endsWith(".test.ts") && !/[\\/]bridge[\\/](?:.*[\\/])?fixtures$/u.test(path) });
  for (const [file, stamp] of DOGR_COMMANDER_STAMPS) writeFileSync(join(copy, file), stamp(upstream(file)));
});

afterAll(() => {
  rmSync(copy, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
});

describe("a pane that runs the commander, after the stamp", () => {
  /** The pane of one terminal in the stamped mapping. */
  async function paneOf(fields: JsonObject) {
    // SAFETY: the copy is the same module with the stamps in it, which change no exported type.
    const { toSnapshot } = (await import(join(copy, "bridge/mux/herdr-core/layout.ts"))) as typeof import("../bridge/mux/herdr-core/layout.ts");
    const pane = toSnapshot([parseTerminal({ address: "t1", state: "live", cwd: "/w", ...fields })], null, "").panes[0];
    if (pane === undefined) throw new Error("no pane");
    return pane;
  }
  const front = { name: "node", argv: ["node", "/home/u/.local/bin/dgrm"] };

  test("has its own name, its state and its own words", async () => {
    const pane = await paneOf({ foreground: front, status: { app: "dgrm", state: "blocked", kind: "question", msg: "Uncommitted changes" } });
    expect([pane.agent, pane.status]).toEqual(["dgrm", "blocked"]);
    expect(pane.programStatus).toEqual({ state: "blocked", kind: "question", app: "dgrm", msg: "Uncommitted changes" });
    const failed = await paneOf({ foreground: front, status: { app: "dgrm", state: "error", msg: "a reason" } });
    expect([failed.status, failed.blockedBy]).toEqual(["blocked", "error"]);
    // A core that gives no command line: its report names it.
    expect((await paneOf({ foreground: null, status: { app: "dgrm", state: "working" } })).agent).toBe("dgrm");
  });

  test("is named without a report too, and never taken for the pi inside it", async () => {
    const old = await paneOf({ foreground: front, status: null });
    expect([old.agent, old.status, old.programStatus]).toEqual(["dgrm", "unknown", undefined]);
    expect((await paneOf({ foreground: front, status: { app: "", state: "working" } })).status).toBe("unknown");
    // What another program left on the terminal is neither its state nor its words.
    for (const status of [{ app: "pi", state: "idle" }, { app: "claude-code", state: "blocked", kind: "question", msg: "old words" }, { app: "some-tool", state: "error", msg: "old words" }]) {
      const pane = await paneOf({ foreground: front, status });
      expect([pane.agent, pane.status, pane.blockedBy, pane.programStatus]).toEqual(["dgrm", "unknown", undefined, undefined]);
    }
    const own = await paneOf({ foreground: front, status: { app: " DGRM ", state: "working" } });
    expect([own.agent, own.status]).toEqual(["dgrm", "working"]);
  });

  test("leaves every other pane as it was", async () => {
    expect((await paneOf({ foreground: { name: "node", argv: ["pi"] }, status: { app: "pi", state: "idle" } })).agent).toBe("pi");
    expect((await paneOf({ foreground: { name: "vim", argv: ["vim", "dgrm.ts"] } })).agent).toBe("shell");
    expect((await paneOf({ foreground: { name: "zsh", argv: ["zsh"] }, status: { app: "some-tool", state: "idle" } })).agent).toBe("shell");
  });

  test("has a name the contract accepts and that no journal answers to", async () => {
    // SAFETY: as above.
    const agents = (await import(join(copy, "bridge/mux/agents.ts"))) as typeof import("../bridge/mux/agents.ts");
    expect(agents.isMuxAgentName("dgrm")).toBe(true);
    // Not among the names a reader or a start button answers to.
    expect(agents.MUX_AGENT_NAMES).not.toContain("dgrm");
    const { KNOWN_HARNESS_NAMES, AGENT_ALIASES } = await import("../bridge/journal/registry.ts");
    expect([...KNOWN_HARNESS_NAMES, ...Object.keys(AGENT_ALIASES)]).not.toContain("dgrm");
  });
});

describe("the route, after the stamp", () => {
  let base = "";
  let token = "";
  let stop: () => void = () => undefined;
  /** What was sent on to the crew member. */
  const forwarded: string[] = [];
  /** How often the session's core was asked. */
  let asked = 0;

  /** A session part with only what these routes read; `Partial` keeps each supplied method checked. */
  function stub<T>(impl: Partial<T>): T {
    // SAFETY: no other member is reached by the requests below.
    return impl as T;
  }

  beforeAll(async () => {
    // SAFETY: both copies are the same modules with the stamps in them, which change no exported type.
    const { startServer } = (await import(join(copy, "bridge/server.ts"))) as typeof import("../bridge/server.ts");
    // SAFETY: as above.
    const { CrewLead } = (await import(join(copy, "bridge/crew/lead.ts"))) as typeof import("../bridge/crew/lead.ts");
    const cfg = { ...loadConfig({ HOME: state, COLLIE_STATE_DIR: state }), host: "127.0.0.1", port: 0 };
    const herdr = {
      listSessions: () => Promise.resolve(muxOk([])),
      dogrWorkspaceCall: (): Promise<JsonValue> => {
        asked++;
        return Promise.resolve({ version: 0, value: null });
      },
    };
    const parts = (): SessionParts => ({
      herdr: stub<SessionParts["herdr"]>(herdr),
      engine: stub<SessionParts["engine"]>({ current: () => ({ agents: [], shellPanes: [], workspaces: [], tabs: [], bridge: "connected" }), noteAttention: () => undefined, stop: () => undefined }),
      poker: stub<SessionParts["poker"]>({ stop: () => undefined }),
      notifications: stub<SessionParts["notifications"]>({ clearAll: () => undefined }),
    });
    const crewLead = new CrewLead({
      log: () => undefined,
      registry: new CrewRegistry({ sessions: { get: () => undefined }, self: "desk", members: () => [member({ memberId: "laptop" })] }),
      snapshot: () => Promise.resolve({ ok: true, value: { sessions: [], agents: [], shellPanes: [] }, status: 200, member: null, receivedAt: Date.now(), date: null }),
      proxy: (_link, route, _params, init) => {
        forwarded.push(`${init.method ?? "GET"} ${route}`);
        return Promise.resolve({ ok: true, value: Response.json({ commanders: ["the member's own"] }), status: 200, member: "laptop", receivedAt: Date.now(), date: null });
      },
      self: { id: "desk", name: "desk" },
      maxUploadBytes: 1024,
    });
    await crewLead.sweep();
    const pairing = new PairingStore(filePairingIo(state));
    token = (await pairing.enrolApproved("phone")).token;
    const server = startServer({
      cfg,
      registry: new SessionRegistry({ configRoot: state, primarySocketPath: join(state, "herdr.sock"), factory: parts, multiSession: false }),
      push: new Push(cfg),
      snooze: new Snooze(cfg),
      notifyPrefs: new NotifyPrefsStore(cfg),
      updateMonitor: stub<UpdateMonitor>({}),
      version: "1.0.0",
      audit: new AuditLog(() => undefined),
      activity: new ActivityLedger(cfg),
      crew: { mode: "lead", peerServesBrowser: false, conflict: null, trickReads: false },
      // A crew surface that takes no request itself: with one the server reads `?host=`.
      crewRouter: () => () => Promise.resolve(null),
      crewLead,
      pairing,
    });
    base = `http://127.0.0.1:${String(server.port)}/api/dogr/commanders`;
    stop = () => void server.stop(true);
  });

  afterAll(() => stop());

  /** One request; without `as` it carries no token. */
  const ask = (query: string, method = "GET", as: string | null = token): Promise<Response> =>
    fetch(`${base}${query}`, { method, headers: as === null ? {} : { authorization: `Bearer ${as}` } });

  test("answers a paired phone from the session's own core", async () => {
    const response = await ask("");
    expect([response.status, await response.json()]).toEqual([200, { commanders: [] }]);
    expect(asked).toBe(1);
  });

  test("asks no core for a request that has no token or is no GET", async () => {
    const before = asked;
    expect((await ask("", "GET", null)).status).toBe(403);
    for (const method of ["POST", "PUT", "DELETE"]) expect((await ask("", method)).status).toBeGreaterThanOrEqual(400);
    expect(asked).toBe(before);
  });

  test("a GET crosses the crew link to the member, and nothing else does", async () => {
    const before = asked;
    const response = await ask("?host=laptop");
    expect([response.status, await response.json()]).toEqual([200, { commanders: ["the member's own"] }]);
    expect(forwarded).toEqual(["GET dogr/commanders"]);
    for (const method of ["POST", "PUT", "DELETE"]) expect((await ask("?host=laptop", method)).status).toBeGreaterThanOrEqual(400);
    expect(forwarded).toHaveLength(1);
    expect(asked).toBe(before);
  });

  test("the member takes the route for a GET alone, as a read", async () => {
    // SAFETY: as above.
    const { apiPathFor, budgetOf, crewRouteFor, forwardKind } = (await import(join(copy, "bridge/crew/forward.ts"))) as typeof import("../bridge/crew/forward.ts");
    expect(apiPathFor("dogr/commanders", "GET")).toBe("/api/dogr/commanders");
    for (const method of ["POST", "PUT", "DELETE", undefined]) {
      expect(apiPathFor("dogr/commanders", method)).toBeNull();
      expect(crewRouteFor("/api/dogr/commanders", method)).toBeNull();
    }
    expect(forwardKind("dogr/commanders", "GET")).toBe("read");
    expect(budgetOf("read", "dogr/commanders")).toBeUndefined();
    // The other Dogr routes stay on the machine that answers the phone.
    for (const route of ["dogr/workspaces", "dogr/worktrees", "dogr/commanders/x"]) expect(apiPathFor(route, "GET")).toBeNull();
  });
});
