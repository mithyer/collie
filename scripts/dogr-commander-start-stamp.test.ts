// Release-hook tests for starting a commander (`GET`/`POST /api/dogr/commander/start`), split from
// scripts/dogr-commander-stamp.test.ts to stay under the 100 KB test-file cap (scripts/test-file-size.test.ts).
// Runs against a stamped copy of the real bridge in a scratch folder with scripted sessions and a scripted crew member.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityLedger } from "../bridge/activity.ts";
import { AuditLog } from "../bridge/audit.ts";
import { ClientTokenStore, EMPTY_CLIENT_TOKENS, fileClientTokensIo, mintClientToken, writeClientTokensFile } from "../bridge/client-tokens.ts";
import { loadConfig } from "../bridge/config.ts";
import { MEMBER_HEADER, PROTOCOL_HEADER } from "../bridge/crew/admission.ts";
import { CREW_PROTOCOL_VERSION } from "../bridge/crew/enrollment.ts";
import { member } from "../bridge/crew/fixtures.ts";
import { CREATE_WRITE_BUDGET_MS, crewTimeoutBudget, parseMuxReport, PeerClient } from "../bridge/crew/peer-client.ts";
import { CrewRegistry } from "../bridge/crew/registry.ts";
import { MEMBER_DEADLINE_MS } from "../bridge/create-confirm.ts";
import {
  COMMANDER_PROBE_BUDGET_MS,
  COMMANDER_START_POST_ROUTE_BUDGET_S,
  COMMANDER_START_READ_BUDGET_MS,
  COMMANDER_START_READ_DEADLINE_MS,
  COMMANDER_START_READ_ROUTE_BUDGET_S,
} from "../bridge/dogr-commander-start.ts";
import type { JsonObject, JsonValue } from "../bridge/json.ts";
import { declareCapabilities } from "../bridge/mux/capabilities.ts";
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

/** A stand-in with only what a test reads; `Partial` keeps each supplied member checked. */
function stub<T>(impl: Partial<T>): T {
  // SAFETY: no other member is reached by the tests below.
  return impl as T;
}

/** The stamped copy of the bridge. */
let copy = "";

beforeAll(() => {
  copy = mkdtempSync(join(tmpdir(), "dogr-commander-start-stamp-"));
  for (const entry of readdirSync(ROOT)) if (entry !== "bridge" && !entry.startsWith(".")) symlinkSync(join(ROOT, entry), join(copy, entry));
  cpSync(join(ROOT, "bridge"), join(copy, "bridge"), {
    recursive: true,
    filter: (path) => !path.endsWith(".test.ts") && !/[\\/]bridge[\\/](?:.*[\\/])?fixtures$/u.test(path),
  });
  for (const [file, stamp] of DOGR_COMMANDER_STAMPS) writeFileSync(join(copy, file), stamp(upstream(file)));
});

afterAll(() => {
  rmSync(copy, { recursive: true, force: true });
});

describe("starting a commander, after the stamp", () => {
  test("muxConfigBody publishes dogrCommander only when transport and capabilities are present, and crew hello keeps it", async () => {
    // SAFETY: the stamped copy keeps the same exported types.
    const { muxConfigBody, isTopologyWrite } = (await import(join(copy, "bridge/server.ts"))) as typeof import("../bridge/server.ts");
    const supports = declareCapabilities({ supports: ["paneGrid", "typeText", "sendKeys", "createTab"], topologyLatency: { kind: "push" } });
    const rpc = { dogrWorkspaceCall: (): Promise<JsonValue> => Promise.resolve({ version: 0, value: null }) };
    const supported = muxConfigBody({ mux: "custom-a", capabilities: supports, ...rpc });
    const noRpc = muxConfigBody({ mux: "custom-b", capabilities: supports });
    const noTab = muxConfigBody({ mux: "custom-c", capabilities: declareCapabilities({ supports: ["paneGrid", "typeText", "sendKeys"], topologyLatency: { kind: "push" } }), ...rpc });
    expect(supported.capabilities).toMatchObject({ dogrCommander: true });
    expect(noRpc.capabilities).toMatchObject({ dogrCommander: false });
    expect(noTab.capabilities).toMatchObject({ dogrCommander: false });
    // `parseMuxReport` on the crew lead keeps extra boolean capability flags from the member's `/crew/v1/hello`.
    const toJson = (value: object): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;
    expect(parseMuxReport({ protocol: 2, member: "mac", mux: toJson(supported) })?.capabilities).toMatchObject({ dogrCommander: true });
    expect(parseMuxReport({ protocol: 2, member: "mac", mux: toJson(noRpc) })?.capabilities).toMatchObject({ dogrCommander: false });
    // A forwarded start is treated as a topology write so the lead refreshes its sweep immediately.
    expect(isTopologyWrite("/api/dogr/commander/start", "POST")).toBe(true);
    expect(isTopologyWrite("/api/dogr/commander/start", "GET")).toBe(false);
  });

  test("timeout budgets stay ordered from probe to member to lead to app to Bun.serve", () => {
    expect(COMMANDER_PROBE_BUDGET_MS).toBeLessThan(COMMANDER_START_READ_DEADLINE_MS);
    expect(COMMANDER_START_READ_DEADLINE_MS).toBeLessThan(COMMANDER_START_READ_BUDGET_MS);
    // Keep the lead strictly under the app's baseline 15 s GET timeout as well as Bun's per-request timeout.
    expect(COMMANDER_START_READ_BUDGET_MS).toBeLessThan(15_000);
    expect(COMMANDER_START_READ_BUDGET_MS).toBeLessThan(COMMANDER_START_READ_ROUTE_BUDGET_S * 1000);
    expect(MEMBER_DEADLINE_MS).toBeLessThan(CREATE_WRITE_BUDGET_MS);
    expect(CREATE_WRITE_BUDGET_MS).toBeLessThan(COMMANDER_START_POST_ROUTE_BUDGET_S * 1000);
    const stampedServer = readFileSync(join(copy, "bridge/server.ts"), "utf8");
    expect(stampedServer).toContain("server.timeout(req, COMMANDER_START_READ_ROUTE_BUDGET_S);");
    expect(stampedServer).toContain("server.timeout(req, COMMANDER_START_POST_ROUTE_BUDGET_S);");
  });

  test("crew forwarding classifies GET as budgeted read, POST as create-budget write with audit commander.start, and rejects other methods", async () => {
    // SAFETY: as above.
    const { apiPathFor, budgetOf, crewRouteFor, forwardAuditAction, forwardKind, forwardToPeer } =
      (await import(join(copy, "bridge/crew/forward.ts"))) as typeof import("../bridge/crew/forward.ts");
    expect(crewRouteFor("/api/dogr/commander/start", "GET")).toBe("dogr/commander/start");
    expect(crewRouteFor("/api/dogr/commander/start", "POST")).toBe("dogr/commander/start");
    expect(apiPathFor("dogr/commander/start", "GET")).toBe("/api/dogr/commander/start");
    expect(apiPathFor("dogr/commander/start", "POST")).toBe("/api/dogr/commander/start");
    for (const method of ["PUT", "DELETE", "HEAD", undefined]) {
      expect(crewRouteFor("/api/dogr/commander/start", method)).toBeNull();
      expect(apiPathFor("dogr/commander/start", method)).toBeNull();
    }
    expect(forwardKind("dogr/commander/start", "GET")).toBe("read");
    expect(forwardKind("dogr/commander/start", "POST")).toBe("write");
    expect(budgetOf("read", "dogr/commander/start")).toBe(COMMANDER_START_READ_BUDGET_MS);
    expect(budgetOf("write", "dogr/commander/start")).toBe(CREATE_WRITE_BUDGET_MS);
    expect(forwardAuditAction("dogr/commander/start", "GET")).toBeNull();
    expect(forwardAuditAction("dogr/commander/start", "POST")).toBe("commander.start");

    // Timeout on the forwarded POST surfaces write_outcome_unknown and audits commander.start on the lead.
    type Deps = Parameters<typeof forwardToPeer>[2];
    const entries: Parameters<NonNullable<Deps["audit"]>>[0][] = [];
    const seenBudgets: (number | undefined)[] = [];
    const url = new URL("http://made.up/api/dogr/commander/start?host=laptop");
    const deps = stub<Deps>({
      link: stub<Deps["link"]>({ memberId: "laptop", address: "laptop.example:8787" }),
      state: stub<Deps["state"]>({ memberId: "laptop", health: "reachable", lastSeenAt: 1 }),
      maxUploadBytes: 1024,
      audit: (entry) => void entries.push(entry),
      transport: (_link, _route, _params, _init, budgetMs) => {
        seenBudgets.push(budgetMs);
        return Promise.resolve({ ok: false, state: "unreachable", timedOut: true, attempted: true, reason: "deadline", receivedAt: 1 });
      },
    });
    const res = await forwardToPeer(new Request(url, { method: "POST", body: JSON.stringify({ workspaceId: "sp-1" }) }), url, deps);
    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ code: "write_outcome_unknown" });
    expect(seenBudgets).toEqual([CREATE_WRITE_BUDGET_MS]);
    expect(entries).toEqual([{ action: "commander.start", host: "laptop", outcome: "unknown", reason: "link_timeout", by: "lead" }]);
  });

  // The member asks a login shell, Node.js, pi and dgrm before it answers the readiness GET, so the lead must not
  // give it the budget of a poll (1.2 s). A phone that knows a computer only as a crew member has no other way to ask.
  test("a readiness check that takes the member 2.5 s still reaches the phone through the lead", async () => {
    // SAFETY: as above.
    const { forwardToPeer } = (await import(join(copy, "bridge/crew/forward.ts"))) as typeof import("../bridge/crew/forward.ts");
    let waitMs = 0;
    // The real client of the lead with the budgets of a release; only the network is made up.
    const client = new PeerClient({
      self: "desk",
      secret: () => "made-up",
      timeoutMs: crewTimeoutBudget(1500, {}),
      patientTimeoutMs: 5000,
      fetch: (_url, init) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            const headers = { "content-type": "application/json", [PROTOCOL_HEADER]: String(CREW_PROTOCOL_VERSION), [MEMBER_HEADER]: "laptop" };
            resolve(new Response(JSON.stringify({ ok: true, status: "ready" }), { headers }));
          }, waitMs);
          init.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("The operation was aborted."));
          });
        }),
    });
    type Deps = Parameters<typeof forwardToPeer>[2];
    const link = { memberId: "laptop", address: "laptop.example:8787" };
    // The lead polls its members all the time, so the link is warm and has no patient attempt left.
    expect((await client.proxy(link, "snapshot")).ok).toBe(true);
    waitMs = 2500;
    const url = new URL("http://made.up/api/dogr/commander/start?workspace=sp-1&host=laptop");
    const res = await forwardToPeer(new Request(url), url, stub<Deps>({
      link,
      state: stub<Deps["state"]>({ memberId: "laptop", health: "reachable", lastSeenAt: 1 }),
      maxUploadBytes: 1024,
      transport: (to, route, params, init, budgetMs) => client.proxy(to, route, params, init, budgetMs),
    }));
    expect([res.status, await res.json()]).toEqual([200, { ok: true, status: "ready" }]);
  }, 10_000);

  test("lead forwards GET and POST to member, enforces read-only 403 and blocks client tokens and door callers", async () => {
    // SAFETY: as above.
    const { startServer } = (await import(join(copy, "bridge/server.ts"))) as typeof import("../bridge/server.ts");
    // SAFETY: as above.
    const { CrewLead } = (await import(join(copy, "bridge/crew/lead.ts"))) as typeof import("../bridge/crew/lead.ts");
    // SAFETY: as above.
    const { markDoor, runAsDoor } = (await import(join(copy, "bridge/door/mark.ts"))) as typeof import("../bridge/door/mark.ts");
    const scratch = mkdtempSync(join(tmpdir(), "dogr-start-crew-"));
    const leadAudits: string[] = [];
    const memberAudits: string[] = [];
    const crossed: string[] = [];
    let memberDispatch: (req: Request, url: URL) => Promise<Response> = () => Promise.reject(new Error("no crew surface"));
    let throughDoor: (path: string, init?: RequestInit) => Promise<Response> = () => Promise.reject(new Error("no door"));
    const pairing = new PairingStore(filePairingIo(scratch));
    const phone = (await pairing.enrolApproved("phone")).token;
    const programs: Record<string, string> = {};
    let tokens = EMPTY_CLIENT_TOKENS;
    const minted = mintClientToken(tokens, { name: "reader", level: "read", now: Date.now(), lifetimeMs: 86_400_000 });
    if (!minted.ok) throw new Error(minted.reason);
    tokens = minted.file;
    programs.reader = minted.token;
    writeClientTokensFile(scratch, tokens);

    const cfg = { ...loadConfig({ HOME: scratch, COLLIE_STATE_DIR: scratch }), host: "127.0.0.1", port: 0 };
    const memberCfg = { ...cfg, deviceHeader: "x-device", deviceAllowlist: ["phone"] };
    const memberAdapter = {
      mux: "herdr-core",
      capabilities: declareCapabilities({ supports: ["paneGrid", "typeText", "sendKeys", "createTab"], topologyLatency: { kind: "push" } }),
      listSessions: () => Promise.resolve(muxOk([])),
      snapshot: () => Promise.resolve({ spaces: [], tabs: [], panes: [] }),
      dogrWorkspaceCall: (method: "hello" | "doc.get" | "doc.set" | "terminal.list"): Promise<JsonValue> =>
        Promise.resolve(method === "doc.get" ? { version: 0, value: null } : { terminals: [] }),
    };
    const parts = (): SessionParts => ({
      herdr: stub<SessionParts["herdr"]>(memberAdapter),
      engine: stub<SessionParts["engine"]>({
        current: () => ({ agents: [], shellPanes: [], workspaces: [], tabs: [], bridge: "connected" }),
        noteAttention: () => undefined,
        pokeNow: () => undefined,
        stop: () => undefined,
      }),
      poker: stub<SessionParts["poker"]>({ stop: () => undefined }),
      notifications: stub<SessionParts["notifications"]>({ clearAll: () => undefined, applyPrefs: () => undefined }),
    });
    const registry = new SessionRegistry({ configRoot: scratch, primarySocketPath: join(scratch, "herdr.sock"), factory: parts, multiSession: false });
    const memberServer = startServer({
      cfg: memberCfg,
      registry,
      push: new Push(memberCfg),
      snooze: new Snooze(memberCfg),
      notifyPrefs: new NotifyPrefsStore(memberCfg),
      updateMonitor: stub<UpdateMonitor>({}),
      version: "1.0.0",
      audit: new AuditLog((line) => void memberAudits.push(line)),
      activity: new ActivityLedger(memberCfg),
      crew: { mode: "peer", peerServesBrowser: false, conflict: null, trickReads: false },
      pairing,
      crewRouter: ({ dispatch }) => {
        if (dispatch !== undefined) memberDispatch = (req, url) => dispatch(req, url, "desk");
        return () => Promise.resolve(null);
      },
    });
    const hop = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url);
        crossed.push(`${req.method} ${url.pathname}`);
        return memberDispatch(req, url);
      },
    });
    const crewLead = new CrewLead({
      log: () => undefined,
      registry: new CrewRegistry({ sessions: { get: () => undefined }, self: "desk", members: () => [member({ memberId: "laptop" })] }),
      snapshot: () => Promise.resolve({ ok: true, value: { sessions: [], agents: [], shellPanes: [] }, status: 200, member: null, receivedAt: Date.now(), date: null }),
      proxy: async (_link, route, params, init) => {
        const url = new URL(`http://127.0.0.1:${String(hop.port)}/api/${route}`);
        for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
        const value = await fetch(url, { method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body ?? null });
        return { ok: true, value, status: value.status, member: "laptop", receivedAt: Date.now(), date: null };
      },
      self: { id: "desk", name: "desk" },
      maxUploadBytes: 1024,
    });
    await crewLead.sweep();
    const leadServer = startServer({
      cfg: memberCfg,
      registry,
      push: new Push(memberCfg),
      snooze: new Snooze(memberCfg),
      notifyPrefs: new NotifyPrefsStore(memberCfg),
      updateMonitor: stub<UpdateMonitor>({}),
      version: "1.0.0",
      audit: new AuditLog((line) => void leadAudits.push(line)),
      activity: new ActivityLedger(memberCfg),
      crew: { mode: "lead", peerServesBrowser: false, conflict: null, trickReads: false },
      crewRouter: () => () => Promise.resolve(null),
      crewLead,
      pairing,
      clients: new ClientTokenStore(fileClientTokensIo(scratch)),
      door: {
        instance: "made-up",
        ready: (handler) => {
          throughDoor = async (path, init) => {
            const caller = { label: "made up", pid: 1, uid: 1, startTime: 1, exe: null, argv0: null };
            const req = new Request(`http://door${path}`, init);
            markDoor(req, caller);
            return runAsDoor(caller, () => handler(req));
          };
        },
      },
    });
    const base = `http://127.0.0.1:${String(leadServer.port)}/api/dogr/commander/start`;
    try {
      // Read-only device gets GET through to the member, and is stopped with 403 before the hop on POST.
      const roGet = await fetch(`${base}?workspace=sp-missing&host=laptop`, { headers: { authorization: `Bearer ${phone}`, "x-device": "tablet" } });
      expect([roGet.status, await roGet.json()]).toEqual([200, { ok: false, status: "ineligible", reason: "workspace_gone" }]);
      expect(crossed).toEqual(["GET /api/dogr/commander/start"]);

      const roPost = await fetch(`${base}?host=laptop`, {
        method: "POST",
        headers: { authorization: `Bearer ${phone}`, "x-device": "tablet", "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "sp-missing" }),
      });
      expect(roPost.status).toBe(403);
      expect(crossed).toEqual(["GET /api/dogr/commander/start"]);

      // Authorized phone POST crosses the link and reaches the member handler (404 workspace_gone) with lead audit recorded.
      const rwPost = await fetch(`${base}?host=laptop`, {
        method: "POST",
        headers: { authorization: `Bearer ${phone}`, "x-device": "phone", "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "sp-missing" }),
      });
      expect([rwPost.status, await rwPost.json()]).toEqual([404, { ok: false, status: "ineligible", reason: "workspace_gone" }]);
      expect(crossed).toEqual(["GET /api/dogr/commander/start", "POST /api/dogr/commander/start"]);
      expect(leadAudits.some((line) => line.includes('"action":"commander.start"'))).toBe(true);

      // Client token and door caller are rejected before reaching the member.
      const clientRes = await fetch(`${base}?workspace=sp-missing&host=laptop`, { headers: { authorization: `Bearer ${programs.reader}` } });
      expect(clientRes.status).toBe(403);
      const doorRes = await throughDoor("/api/dogr/commander/start?workspace=sp-missing&host=laptop");
      expect(doorRes.status).toBe(404);
      expect(crossed).toHaveLength(2);
      expect(memberAudits).toHaveLength(0);
    } finally {
      void memberServer.stop(true);
      void leadServer.stop(true);
      void hop.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
