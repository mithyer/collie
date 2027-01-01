// The release hooks of the computer's clipboard, on a stamped copy of the real bridge: the blocks themselves, the capability, the way over a
// crew link, and the gate. The copy's clipboard is a temporary folder; the real `~/.dogr` is never opened.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityLedger } from "../bridge/activity.ts";
import { AuditLog } from "../bridge/audit.ts";
import { ClientTokenStore, EMPTY_CLIENT_TOKENS, fileClientTokensIo, mintClientToken, writeClientTokensFile } from "../bridge/client-tokens.ts";
import { loadConfig } from "../bridge/config.ts";
import { member } from "../bridge/crew/fixtures.ts";
import { parseMuxReport } from "../bridge/crew/peer-client.ts";
import { CrewRegistry } from "../bridge/crew/registry.ts";
import { CLIPBOARD_READ_BUDGET_MS, CLIPBOARD_UPLOAD_BUDGET_MS, CLIPBOARD_WRITE_BUDGET_MS } from "../bridge/dogr-clipboard-crew.ts";
import type { JsonObject, JsonValue } from "../bridge/json.ts";
import { declareCapabilities } from "../bridge/mux/capabilities.ts";
import { muxOk } from "../bridge/mux/types.ts";
import { NotifyPrefsStore } from "../bridge/notify-prefs.ts";
import { filePairingIo, PairingStore } from "../bridge/pairing.ts";
import { Push } from "../bridge/push.ts";
import { redactText } from "../bridge/redact.ts";
import { SessionRegistry, type SessionParts } from "../bridge/sessions.ts";
import { Snooze } from "../bridge/snooze.ts";
import type { UpdateMonitor } from "../bridge/update.ts";
import { DOGR_BACKEND_STAMPS } from "./dogr-backend-stamp.ts";
import { CLIPBOARD_FORWARD_CHANGES, CLIPBOARD_SERVER_CHANGES, DOGR_CLIPBOARD_STAMPS } from "./dogr-clipboard-stamp.ts";
import { DOGR_COMMANDER_STAMPS } from "./dogr-commander-stamp.ts";

const ROOT = join(import.meta.dir, "..");
const ID = "0a1b2c3d";
/** A made-up token in a shape that the mask knows. */
const SECRET = `ghp_${"a1B2".repeat(9)}`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
/** The one line that leads to the real clipboard; the copy gets another one. */
const REAL_ROOT = 'return join(homedir(), ".dogr", "clipboard");';

/** A stand-in with only what a test reads; `Partial` keeps each supplied member checked. */
function stub<T>(impl: Partial<T>): T {
  // SAFETY: no other member is reached by the tests below.
  return impl as T;
}

/** The files the clipboard changes, as a release has them before: with the stamps that run earlier. */
function before(file: string): string {
  return [...DOGR_BACKEND_STAMPS, ...DOGR_COMMANDER_STAMPS].filter(([name]) => name === file).reduce((text, [, stamp]) => stamp(text), readFileSync(join(ROOT, file), "utf8"));
}

let copy = "";
let clipboard = "";

beforeAll(() => {
  copy = realpathSync(mkdtempSync(join(tmpdir(), "dogr-clipboard-stamp-")));
  clipboard = join(copy, "home", ".dogr", "clipboard");
  for (const entry of readdirSync(ROOT)) if (entry !== "bridge" && !entry.startsWith(".")) symlinkSync(join(ROOT, entry), join(copy, entry));
  cpSync(join(ROOT, "bridge"), join(copy, "bridge"), { recursive: true, filter: (path) => !path.endsWith(".test.ts") && !/[\\/]bridge[\\/](?:.*[\\/])?fixtures$/u.test(path) });
  const files = new Map<string, string>();
  for (const [file, stamp] of [...DOGR_BACKEND_STAMPS, ...DOGR_COMMANDER_STAMPS, ...DOGR_CLIPBOARD_STAMPS]) {
    if (file.startsWith("bridge/")) files.set(file, stamp(files.get(file) ?? readFileSync(join(ROOT, file), "utf8")));
  }
  for (const [file, text] of files) writeFileSync(join(copy, file), text);
  const store = readFileSync(join(ROOT, "bridge/dogr-clipboard-store.ts"), "utf8");
  // Without this line the copy would open the clipboard of the person who runs the tests.
  if (store.split(REAL_ROOT).length !== 2) throw new Error("the clipboard's folder is named in another way now");
  writeFileSync(join(copy, "bridge/dogr-clipboard-store.ts"), store.replace(REAL_ROOT, () => `void homedir; return ${JSON.stringify(clipboard)};`));
});

afterAll(() => {
  rmSync(copy, { recursive: true, force: true });
});

describe("the blocks", () => {
  test("they go in once, and the commander's stamps still find their own", () => {
    for (const [file, stamp] of DOGR_CLIPBOARD_STAMPS) {
      const once = stamp(before(file));
      expect(once).not.toBe(before(file));
      expect(stamp(once)).toBe(once);
      for (const [name, earlier] of [...DOGR_BACKEND_STAMPS, ...DOGR_COMMANDER_STAMPS]) if (name === file) expect(earlier(once)).toBe(once);
      // They also fit the file without the other stamps.
      expect(stamp(readFileSync(join(ROOT, file), "utf8"))).toContain("// Dogr clipboard:");
    }
  });

  test("every anchor is refused when it is gone, twice there or half stamped", () => {
    const all = [["bridge/server.ts", CLIPBOARD_SERVER_CHANGES], ["bridge/crew/forward.ts", CLIPBOARD_FORWARD_CHANGES]] as const;
    for (const [file, changes] of all) {
      const source = before(file);
      const stamp = DOGR_CLIPBOARD_STAMPS.find(([name]) => name === file)?.[1];
      if (stamp === undefined) throw new Error(file);
      for (const [target, replacement] of changes) {
        expect(() => stamp(source.replace(target, () => "// reworded"))).toThrow("found 0");
        expect(() => stamp(source.replace(target, () => `${target}\n${target}`))).toThrow("found 2");
        const marker = replacement.split("\n").find((line) => line.includes("// Dogr clipboard:")) ?? "";
        expect(() => stamp(`${source}\n${marker}\n`)).toThrow("partial Dogr clipboard stamp");
      }
    }
  });
});

test("the bridge says that it has the route, and a crew lead hears it", async () => {
  // SAFETY: the copy is the same module with the stamps in it, which change no exported type.
  const { muxConfigBody } = (await import(join(copy, "bridge/server.ts"))) as typeof import("../bridge/server.ts");
  const body = muxConfigBody({ mux: "tmux", capabilities: declareCapabilities({ supports: ["typeText"], topologyLatency: { kind: "push" } }) });
  expect(body.capabilities).toMatchObject({ dogrClipboard: true, dogrCommander: false, typeText: true });
  // SAFETY: a round trip through JSON gives a JSON value.
  const mux = JSON.parse(JSON.stringify(body)) as JsonValue;
  expect(parseMuxReport({ protocol: 2, member: "mac", mux })?.capabilities).toMatchObject({ dogrClipboard: true });
});

test("the crew link takes GET and POST alone, each with its budget and its audit line", async () => {
  // SAFETY: as above.
  const { apiPathFor, crewRouteFor, forwardAuditAction, forwardKind, forwardToPeer } = (await import(join(copy, "bridge/crew/forward.ts"))) as typeof import("../bridge/crew/forward.ts");
  for (const method of ["GET", "POST"]) {
    expect([crewRouteFor("/api/dogr/clipboard", method), apiPathFor("dogr/clipboard", method)]).toEqual(["dogr/clipboard", "/api/dogr/clipboard"]);
    expect(forwardAuditAction("dogr/clipboard", method)).toBe("dogr.clipboard");
  }
  for (const method of ["PUT", "DELETE", "HEAD", undefined]) expect([crewRouteFor("/api/dogr/clipboard", method), apiPathFor("dogr/clipboard", method)]).toEqual([null, null]);
  expect([forwardKind("dogr/clipboard", "GET"), forwardKind("dogr/clipboard", "POST")]).toEqual(["read", "write"]);

  type Deps = Parameters<typeof forwardToPeer>[2];
  const dials: { budget: number | undefined; whole: boolean }[] = [];
  const deps = stub<Deps>({
    link: stub<Deps["link"]>({ memberId: "laptop", address: "laptop.example:8787" }),
    state: stub<Deps["state"]>({ memberId: "laptop", health: "reachable", lastSeenAt: 1 }),
    maxUploadBytes: 1_000,
    transport: (_link, _route, _params, init, budget) => {
      dials.push({ budget, whole: init.bodyDeadlineMs !== undefined });
      return Promise.resolve({ ok: false, state: "unreachable", timedOut: true, attempted: true, reason: "deadline", receivedAt: 1 });
    },
  });
  const url = new URL("http://made.up/api/dogr/clipboard?host=laptop");
  const form = new FormData();
  form.append("file", new File(["a"], "a.png"));
  await forwardToPeer(new Request(url), url, deps);
  const late = await forwardToPeer(new Request(url, { method: "POST", body: "{}" }), url, deps);
  await forwardToPeer(new Request(url, { method: "POST", body: form }), url, deps);
  expect(dials).toEqual([
    { budget: CLIPBOARD_READ_BUDGET_MS, whole: true },
    { budget: CLIPBOARD_WRITE_BUDGET_MS, whole: false },
    { budget: CLIPBOARD_UPLOAD_BUDGET_MS, whole: false },
  ]);
  expect([late.status, await late.json()]).toMatchObject([504, { code: "write_outcome_unknown" }]);
});

describe("a phone, a lead and its member", () => {
  /** Ends the servers. */
  let stop = (): void => undefined;
  let base = "";
  let phone = "";
  let program = "";
  const crossed: string[] = [];
  const leadAudits: string[] = [];
  const memberAudits: string[] = [];
  let throughDoor: (path: string) => Promise<Response> = () => Promise.reject(new Error("no door"));

  beforeAll(async () => {
    // SAFETY: as above.
    const { startServer } = (await import(join(copy, "bridge/server.ts"))) as typeof import("../bridge/server.ts");
    // SAFETY: as above.
    const { CrewLead } = (await import(join(copy, "bridge/crew/lead.ts"))) as typeof import("../bridge/crew/lead.ts");
    // SAFETY: as above.
    const { markDoor, runAsDoor } = (await import(join(copy, "bridge/door/mark.ts"))) as typeof import("../bridge/door/mark.ts");
    const state = join(copy, "home", "state");
    mkdirSync(state, { recursive: true });
    const pairing = new PairingStore(filePairingIo(state));
    phone = (await pairing.enrolApproved("phone")).token;
    const minted = mintClientToken(EMPTY_CLIENT_TOKENS, { name: "controller", level: "control", now: Date.now(), lifetimeMs: 86_400_000 });
    if (!minted.ok) throw new Error(minted.reason);
    program = minted.token;
    writeClientTokensFile(state, minted.file);

    // The member does not mask; the lead does.
    const cfg = { ...loadConfig({ HOME: state, COLLIE_STATE_DIR: state }), host: "127.0.0.1", port: 0, deviceHeader: "x-device", deviceAllowlist: ["phone"], maxUploadBytes: 1_000 };
    const memberCfg = { ...cfg, redact: false };
    const leadCfg = { ...cfg, redact: true };
    const parts = (): SessionParts => ({
      herdr: stub<SessionParts["herdr"]>({ capabilities: declareCapabilities({ supports: [], topologyLatency: { kind: "push" } }), listSessions: () => Promise.resolve(muxOk([])) }),
      engine: stub<SessionParts["engine"]>({ current: () => ({ agents: [], shellPanes: [], workspaces: [], tabs: [], bridge: "connected" }), noteAttention: () => undefined, stop: () => undefined }),
      poker: stub<SessionParts["poker"]>({ stop: () => undefined }),
      notifications: stub<SessionParts["notifications"]>({ clearAll: () => undefined, applyPrefs: () => undefined }),
    });
    const registry = new SessionRegistry({ configRoot: state, primarySocketPath: join(state, "herdr.sock"), factory: parts, multiSession: false });
    const common = { registry, updateMonitor: stub<UpdateMonitor>({}), version: "1.0.0", pairing };
    let fromLead: (req: Request, url: URL) => Promise<Response> = () => Promise.reject(new Error("no crew surface"));
    const memberServer = startServer({
      ...common,
      cfg: memberCfg,
      push: new Push(memberCfg),
      snooze: new Snooze(memberCfg),
      notifyPrefs: new NotifyPrefsStore(memberCfg),
      audit: new AuditLog((line) => void memberAudits.push(line)),
      activity: new ActivityLedger(memberCfg),
      crew: { mode: "peer", peerServesBrowser: false, conflict: null, trickReads: false },
      crewRouter: ({ dispatch }) => {
        if (dispatch !== undefined) fromLead = (req, url) => dispatch(req, url, "desk");
        return () => Promise.resolve(null);
      },
    });
    const hop = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url);
        crossed.push(`${req.method} ${url.pathname}`);
        return fromLead(req, url);
      },
    });
    const crewLead = new CrewLead({
      log: () => undefined,
      registry: new CrewRegistry({ sessions: { get: () => undefined }, self: "desk", members: () => [member({ memberId: "laptop" })] }),
      snapshot: () => Promise.resolve({ ok: true, value: { sessions: [], agents: [], shellPanes: [] }, status: 200, member: null, receivedAt: Date.now(), date: null }),
      proxy: async (_link, route, params, init) => {
        const url = new URL(`http://127.0.0.1:${String(hop.port)}/api/${route}`);
        for (const [name, value] of Object.entries(params ?? {})) if (value !== undefined) url.searchParams.set(name, String(value));
        const value = await fetch(url, { method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body ?? null });
        return { ok: true, value, status: value.status, member: "laptop", receivedAt: Date.now(), date: null };
      },
      self: { id: "desk", name: "desk" },
      maxUploadBytes: 1_000,
    });
    await crewLead.sweep();
    const leadServer = startServer({
      ...common,
      cfg: leadCfg,
      push: new Push(leadCfg),
      snooze: new Snooze(leadCfg),
      notifyPrefs: new NotifyPrefsStore(leadCfg),
      audit: new AuditLog((line) => void leadAudits.push(line)),
      activity: new ActivityLedger(leadCfg),
      crew: { mode: "lead", peerServesBrowser: false, conflict: null, trickReads: false },
      crewRouter: () => () => Promise.resolve(null),
      crewLead,
      clients: new ClientTokenStore(fileClientTokensIo(state)),
      door: {
        instance: "made-up",
        ready: (handler) => {
          throughDoor = async (path) => {
            const caller = { label: "made up", pid: 1, uid: 1, startTime: 1, exe: null, argv0: null };
            const req = new Request(`http://door${path}`);
            markDoor(req, caller);
            return runAsDoor(caller, () => handler(req));
          };
        },
      },
    });
    base = `http://127.0.0.1:${String(leadServer.port)}/api/dogr/clipboard`;
    stop = () => {
      for (const server of [memberServer, hop, leadServer]) void server.stop(true);
    };
  });

  afterAll(() => stop());

  /** Asks the lead, as the paired phone unless told otherwise. */
  const ask = (query: string, init: RequestInit = {}, device = "phone", token = phone): Promise<Response> =>
    fetch(`${base}${query}`, { ...init, headers: { authorization: `Bearer ${token}`, "x-device": device } });
  const change = (body: JsonObject, query = "?host=laptop"): Promise<Response> => ask(query, { method: "POST", body: JSON.stringify(body) });

  test("who may not write gets nothing, not even the list", async () => {
    for (const query of ["", "?host=laptop"]) {
      expect((await ask(query, {}, "tablet")).status).toBe(403);
      expect((await ask(query, { method: "POST", body: "{}" }, "tablet")).status).toBe(403);
      expect((await ask(query, {}, "phone", program)).status).toBe(403);
      expect((await ask(query, { method: "POST", body: "{}" }, "phone", program)).status).toBe(403);
      expect((await fetch(`${base}${query}`)).status).toBe(403);
      expect((await throughDoor(`/api/dogr/clipboard${query}`)).status).toBe(404);
    }
    expect([crossed, leadAudits.filter((line) => line.includes("dogr.clipboard")), existsSync(clipboard)]).toEqual([[], [], false]);
  });

  test("the computer itself answers without a crew", async () => {
    expect([(await change({ op: "save", id: "0000000f", base: null, title: "", text: "here", mode: "normal" }, "")).status, crossed]).toEqual([200, []]);
    const res = await ask("");
    expect([res.status, res.headers.get("cache-control"), (await res.json()).items]).toMatchObject([200, "no-store", [{ id: "0000000f", text: "here" }]]);
    expect(readFileSync(join(clipboard, "0000000f", "text.txt"), "utf8")).toBe("here");
    await change({ op: "delete", id: "0000000f" }, "");
  });

  test("a lead passes everything on, masks the texts and lets a picture through", async () => {
    const form = new FormData();
    form.append("file", new File([PNG], "Shot 1.png"));
    const added = await ask(`?host=laptop&item=${ID}`, { method: "POST", body: form });
    const path = join(clipboard, ID, "files", "Shot-1.png");
    expect([added.status, await added.json()]).toEqual([200, { v: 1, files: [{ name: "Shot-1.png", original: "Shot 1.png", size: PNG.length, path }] }]);

    const text = `key ${SECRET} ${path}`;
    const saved = await change({ op: "save", id: ID, base: null, title: "T", text, mode: "normal" });
    expect(saved.status).toBe(200);
    const { updated } = await saved.json();
    const { items } = await (await ask("?host=laptop")).json();
    expect(items).toMatchObject([{ id: ID, text: redactText(text), masked: true, files: [{ path }] }]);
    const back = await change({ op: "save", id: ID, base: updated, title: "T", text: items[0].text, mode: "overwrite" });
    expect([back.status, await back.json()]).toEqual([422, { code: "masked" }]);

    const picture = await change({ op: "read", id: ID, name: "Shot-1.png" });
    expect([picture.headers.get("content-type"), Buffer.from(await picture.arrayBuffer()).equals(PNG)]).toEqual(["image/png", true]);
    expect(new Set(crossed)).toEqual(new Set(["GET /api/dogr/clipboard", "POST /api/dogr/clipboard"]));
    for (const audits of [leadAudits, memberAudits]) {
      const lines = audits.join("\n");
      expect(lines).toContain('"action":"dogr.clipboard"');
      for (const word of [SECRET, "Shot", ID]) expect(lines).not.toContain(word);
    }
  });

  test("a file that is too big does not cross the link", async () => {
    const sofar = crossed.length;
    const form = new FormData();
    form.append("file", new File([new Uint8Array(200_000)], "big.png"));
    const res = await ask(`?host=laptop&item=${ID}`, { method: "POST", body: form });
    expect([res.status, await res.json(), crossed.length]).toEqual([413, { code: "too_large" }, sofar]);
  });
});
