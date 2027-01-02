// Release-hook tests for the update of dgrm (`GET`/`POST /api/dogr/commander/update`), beside scripts/dogr-commander-start-stamp.test.ts.
// Runs against a stamped copy of the real bridge in a scratch folder, with a scripted crew member and stand-ins for every program.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityLedger } from "../bridge/activity.ts";
import { AuditLog } from "../bridge/audit.ts";
import { ClientTokenStore, EMPTY_CLIENT_TOKENS, fileClientTokensIo, mintClientToken, writeClientTokensFile } from "../bridge/client-tokens.ts";
import { loadConfig } from "../bridge/config.ts";
import { member } from "../bridge/crew/fixtures.ts";
import { CrewRegistry } from "../bridge/crew/registry.ts";
import { COMMANDER_START_READ_BUDGET_MS } from "../bridge/dogr-commander-start.ts";
import { COMMANDER_UPDATE_LOOK_BUDGET_MS } from "../bridge/dogr-commander-update.ts";
import type { JsonValue } from "../bridge/json.ts";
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
const PATH = "/api/dogr/commander/update";

/** A stand-in with only what a test reads; `Partial` keeps each supplied member checked. */
function stub<T>(impl: Partial<T>): T {
  // SAFETY: no other member is reached by the tests below.
  return impl as T;
}

/** The stamped copy of the bridge. */
let copy = "";
/** The home of the made-up computer, with stand-ins for dgrm, Node.js and curl. */
let home = "";
const before = { HOME: process.env.HOME, PATH: process.env.PATH, SHELL: process.env.SHELL };

/** Writes a program of a shell. */
function program(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/** Sets these variables of this process; one without a value goes. */
function setEnv(values: typeof before): void {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "dogr-commander-update-home-"));
  const bin = join(home, "bin");
  const installed = join(home, "share/current/bin");
  for (const folder of [bin, installed]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(home, "version"), "0.9.62");
  program(join(installed, "dgrm.js"), [
    `if [ "$1" = --version ]; then echo "dgrm $(cat "${home}/version")"; exit 0; fi`,
    `echo "$*" >> "${home}/calls"; echo "private output"; printf 0.9.63 > "${home}/version"`,
  ].join("\n"));
  symlinkSync(join(installed, "dgrm.js"), join(bin, "dgrm"));
  program(join(bin, "node"), "echo v24.0.0");
  program(join(bin, "curl"), `echo "003f${"a".repeat(40)} refs/tags/v0.9.63"`);
  // The stamped server looks for programs as a real one does, so this has to be there before it is loaded.
  setEnv({ HOME: home, PATH: `${bin}:/usr/bin:/bin`, SHELL: undefined });

  copy = mkdtempSync(join(tmpdir(), "dogr-commander-update-stamp-"));
  for (const entry of readdirSync(ROOT)) if (entry !== "bridge" && !entry.startsWith(".")) symlinkSync(join(ROOT, entry), join(copy, entry));
  cpSync(join(ROOT, "bridge"), join(copy, "bridge"), {
    recursive: true,
    filter: (path) => !path.endsWith(".test.ts") && !/[\\/]bridge[\\/](?:.*[\\/])?fixtures$/u.test(path),
  });
  for (const [file, stamp] of DOGR_COMMANDER_STAMPS) writeFileSync(join(copy, file), stamp(readFileSync(join(ROOT, file), "utf8")));
});

afterAll(() => {
  setEnv(before);
  for (const folder of [copy, home]) rmSync(folder, { recursive: true, force: true });
});

describe("updating dgrm, after the stamp", () => {
  test("the routes cross a crew link by name, with the budget of a start check and an audit name of their own", async () => {
    // SAFETY: the stamped copy keeps the same exported types.
    const { apiPathFor, budgetOf, crewRouteFor, forwardAuditAction, forwardKind } =
      (await import(join(copy, "bridge/crew/forward.ts"))) as typeof import("../bridge/crew/forward.ts");
    const route = "dogr/commander/update";
    for (const method of ["GET", "POST"]) expect([crewRouteFor(PATH, method), apiPathFor(route, method)]).toEqual([route, PATH]);
    for (const method of ["PUT", "DELETE", "HEAD", undefined]) expect([crewRouteFor(PATH, method), apiPathFor(route, method)]).toEqual([null, null]);
    for (const other of [`${PATH}s`, `${PATH}/x`]) expect([crewRouteFor(other, "GET"), crewRouteFor(other, "POST")]).toEqual([null, null]);
    expect([forwardKind(route, "GET"), forwardKind(route, "POST")]).toEqual(["read", "write"]);
    expect([forwardAuditAction(route, "GET"), forwardAuditAction(route, "POST")]).toEqual([null, "commander.update"]);
    expect(budgetOf("read", route)).toBe(COMMANDER_START_READ_BUDGET_MS);
    expect(COMMANDER_UPDATE_LOOK_BUDGET_MS).toBeLessThan(COMMANDER_START_READ_BUDGET_MS);
  });

  test("the capability needs the Dogr transport only", async () => {
    // SAFETY: as above.
    const { muxConfigBody } = (await import(join(copy, "bridge/server.ts"))) as typeof import("../bridge/server.ts");
    const capabilities = declareCapabilities({ supports: ["paneGrid", "typeText", "sendKeys"], topologyLatency: { kind: "push" } });
    const rpc = { dogrWorkspaceCall: (): Promise<JsonValue> => Promise.resolve({ version: 0, value: null }) };
    expect(muxConfigBody({ mux: "custom-a", capabilities, ...rpc }).capabilities).toMatchObject({ dogrCommander: false, dogrCommanderUpdate: true });
    expect(muxConfigBody({ mux: "custom-b", capabilities }).capabilities).toMatchObject({ dogrCommanderUpdate: false });
  });

  test("only a device that may write installs, here and on a crew member", async () => {
    // SAFETY: as above.
    const { startServer } = (await import(join(copy, "bridge/server.ts"))) as typeof import("../bridge/server.ts");
    // SAFETY: as above.
    const { CrewLead } = (await import(join(copy, "bridge/crew/lead.ts"))) as typeof import("../bridge/crew/lead.ts");
    // SAFETY: as above.
    const { markDoor, runAsDoor } = (await import(join(copy, "bridge/door/mark.ts"))) as typeof import("../bridge/door/mark.ts");
    const scratch = mkdtempSync(join(tmpdir(), "dogr-update-crew-"));
    const leadAudits: string[] = [];
    const memberAudits: string[] = [];
    const crossed: string[] = [];
    let memberDispatch: (req: Request, url: URL) => Promise<Response> = () => Promise.reject(new Error("no crew surface"));
    let throughDoor: (path: string, init?: RequestInit) => Promise<Response> = () => Promise.reject(new Error("no door"));
    const pairing = new PairingStore(filePairingIo(scratch));
    const phone = (await pairing.enrolApproved("phone")).token;
    const minted = mintClientToken(EMPTY_CLIENT_TOKENS, { name: "reader", level: "read", now: Date.now(), lifetimeMs: 86_400_000 });
    if (!minted.ok) throw new Error(minted.reason);
    writeClientTokensFile(scratch, minted.file);

    const cfg = { ...loadConfig({ HOME: scratch, COLLIE_STATE_DIR: scratch }), host: "127.0.0.1", port: 0, deviceHeader: "x-device", deviceAllowlist: ["phone"] };
    const adapter = {
      mux: "herdr-core",
      capabilities: declareCapabilities({ supports: ["paneGrid", "typeText", "sendKeys", "createTab"], topologyLatency: { kind: "push" } }),
      listSessions: () => Promise.resolve(muxOk([])),
      snapshot: () => Promise.resolve({ spaces: [], tabs: [], panes: [] }),
      dogrWorkspaceCall: (): Promise<JsonValue> => Promise.reject(new Error("no call is needed")),
    };
    const parts = (): SessionParts => ({
      herdr: stub<SessionParts["herdr"]>(adapter),
      engine: stub<SessionParts["engine"]>({
        current: () => ({ agents: [], shellPanes: [], workspaces: [], tabs: [], bridge: "connected" }),
        noteAttention: () => undefined,
        pokeNow: () => undefined,
        stop: () => undefined,
      }),
      poker: stub<SessionParts["poker"]>({ stop: () => undefined }),
      notifications: stub<SessionParts["notifications"]>({ clearAll: () => undefined, applyPrefs: () => undefined }),
    });
    const shared = {
      cfg,
      registry: new SessionRegistry({ configRoot: scratch, primarySocketPath: join(scratch, "herdr.sock"), factory: parts, multiSession: false }),
      push: new Push(cfg),
      snooze: new Snooze(cfg),
      notifyPrefs: new NotifyPrefsStore(cfg),
      updateMonitor: stub<UpdateMonitor>({}),
      version: "1.0.0",
      activity: new ActivityLedger(cfg),
      pairing,
    };
    const memberServer = startServer({
      ...shared,
      audit: new AuditLog((line) => void memberAudits.push(line)),
      crew: { mode: "peer", peerServesBrowser: false, conflict: null, trickReads: false },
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
      proxy: async (_link, route, _params, init) => {
        const url = `http://127.0.0.1:${String(hop.port)}/api/${route}`;
        const value = await fetch(url, { method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body ?? null });
        return { ok: true, value, status: value.status, member: "laptop", receivedAt: Date.now(), date: null };
      },
      self: { id: "desk", name: "desk" },
      maxUploadBytes: 1024,
    });
    await crewLead.sweep();
    const leadServer = startServer({
      ...shared,
      audit: new AuditLog((line) => void leadAudits.push(line)),
      crew: { mode: "lead", peerServesBrowser: false, conflict: null, trickReads: false },
      crewRouter: () => () => Promise.resolve(null),
      crewLead,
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

    const base = `http://127.0.0.1:${String(leadServer.port)}${PATH}`;
    const calls = (): string => (existsSync(join(home, "calls")) ? readFileSync(join(home, "calls"), "utf8") : "");
    const send = (device: string, query = "", body?: string): Promise<Response> =>
      fetch(`${base}${query}`, {
        headers: { authorization: `Bearer ${phone}`, "x-device": device, "content-type": "application/json" },
        ...(body === undefined ? null : { method: "POST", body }),
      });
    const target = '{"target":"0.9.63"}';
    const idle = { installed: "0.9.62", newest: "0.9.63", updatable: true, state: "idle" };
    try {
      // A device that only reads sees the versions and installs nothing, here or there.
      for (const query of ["", "?host=laptop"]) {
        const seen = await send("tablet", query);
        expect([seen.status, await seen.json()]).toEqual([200, idle]);
        expect((await send("tablet", query, target)).status).toBe(403);
      }
      expect(crossed).toEqual([`GET ${PATH}`]);
      // Nobody at all, a program with a token, and one at the door.
      expect([401, 403]).toContain((await fetch(base, { method: "POST", body: target })).status);
      for (const init of [{ method: "GET" }, { method: "POST", body: target }]) {
        expect((await fetch(base, { ...init, headers: { authorization: `Bearer ${minted.token}` } })).status).toBe(403);
        expect((await throughDoor(PATH, init)).status).toBe(404);
      }
      expect((await send("phone", "", '{"target":"0.9.63","url":"https://made.up"}')).status).toBe(400);
      expect([calls(), leadAudits.filter((line) => line.includes('"action":"commander.update"'))]).toEqual(["", []]);

      // The phone, through the lead. Both computers note it.
      const begun = await send("phone", "?host=laptop", target);
      expect([begun.status, await begun.json()]).toEqual([202, { ...idle, state: "installing", target: "0.9.63" }]);
      let text = "";
      for (let tries = 0; tries < 200 && !text.includes('"state":"idle"'); tries += 1) {
        await Bun.sleep(25);
        text = await (await send("phone", "?host=laptop")).text();
      }
      expect(JSON.parse(text)).toEqual({ ...idle, installed: "0.9.63" });
      expect(calls()).toBe("update\n");
      expect(crossed.filter((line) => line.startsWith("POST"))).toEqual([`POST ${PATH}`]);
      for (const audits of [leadAudits, memberAudits]) expect(audits.filter((line) => line.includes('"action":"commander.update"'))).toHaveLength(1);
      for (const kept of [home, "private"]) expect([text, ...leadAudits, ...memberAudits].join("\n")).not.toContain(kept);
    } finally {
      void memberServer.stop(true);
      void leadServer.stop(true);
      void hop.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 20_000);
});
