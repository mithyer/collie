// Scripted route tests only: no real core, shell, dgrm or pi is started.
import { describe, expect, test } from "bun:test";
import { CLAIMS_SCHEMA } from "./dogr-commander.ts";
import { dogrCommanderStartGet, dogrCommanderStartPost, type CommanderStartAdapter, type CommanderStartDeps } from "./dogr-commander-start-route.ts";
import type { CommanderToolchain } from "./dogr-commander-start.ts";
import type { JsonObject, JsonValue } from "./json.ts";
import { isUnsettled, type LaunchEntry, type LaunchAnswer, type LaunchReceiptSurface } from "./launch-receipts.ts";
import { declareCapabilities } from "./mux/capabilities.ts";
import { IMPLICIT_SPACE_ID } from "./mux/herdr-core/layout.ts";
import { muxAck, muxGone, muxOk, muxRefused, muxUnconfirmed, type MuxCreatedPane, type MuxOutcome, type MuxSnapshot } from "./mux/types.ts";
import type { ReplyOutcome } from "./server.ts";

const REQ_ID = "11111111-2222-4333-8444-555555555555";
const SECRET_PATH = "/Users/secret-owner/private-repo";

const READY_TOOLCHAIN: CommanderToolchain = {
  ok: true,
  missing: [],
  versions: { node: "22.19.0", pi: "1.11.0", dgrm: "0.9.39" },
  startCommand: 'env PATH="$PATH:$HOME/.local/bin" dgrm',
};

function caps(supports: readonly ("createTab" | "typeText" | "sendKeys")[] = ["createTab", "typeText", "sendKeys"]) {
  return declareCapabilities({ supports: [...supports], topologyLatency: { kind: "push" } });
}

function memoryReceipts(): LaunchReceiptSurface {
  const stored = new Map<string, LaunchEntry>();
  const running = new Map<string, Promise<LaunchAnswer>>();
  return {
    get: (id) => stored.get(id),
    record: (entry) => {
      stored.set(entry.requestId, entry);
      return Promise.resolve();
    },
    forget: (id) => {
      stored.delete(id);
      return Promise.resolve();
    },
    inflight: (id) => running.get(id),
    track: (id, answer) => {
      running.set(id, answer);
      void answer.finally(() => running.delete(id));
    },
  };
}

function makeSnapshot(): MuxSnapshot {
  return {
    spaces: [
      { spaceId: IMPLICIT_SPACE_ID, number: 1, label: IMPLICIT_SPACE_ID, focused: false, activeTabId: "tb0", tabCount: 1, paneCount: 1 },
      { spaceId: "sp-1", number: 2, label: "app", focused: false, activeTabId: "tb1", tabCount: 1, paneCount: 1 },
      { spaceId: "sp-wt", number: 3, label: "feat", focused: false, activeTabId: "tb2", tabCount: 1, paneCount: 1, isWorktree: true },
      { spaceId: "sp-1.w1", number: 4, label: "cmd-wt", focused: false, activeTabId: "tb3", tabCount: 1, paneCount: 1, isWorktree: true },
    ],
    tabs: [{ tabId: "tb1", spaceId: "sp-1", number: 1, label: "1", focused: false, paneCount: 1 }],
    panes: [{ paneId: "t1", spaceId: "sp-1", spaceLabel: "app", spaceNumber: 2, tabId: "tb1", cwd: SECRET_PATH, focused: false, alive: true, agent: "shell", status: "unknown" }],
  };
}

function makeAdapter(opts: {
  snapshot?: () => Promise<MuxSnapshot>;
  doc?: JsonValue;
  terminals?: JsonValue;
  createTab?: () => Promise<MuxOutcome<MuxCreatedPane>>;
  closePane?: (paneId: string) => Promise<ReturnType<typeof muxAck>>;
  withRpc?: boolean;
  supports?: readonly ("createTab" | "typeText" | "sendKeys")[];
} = {}) {
  const closed: string[] = [];
  let refreshed = 0;
  let createdCount = 0;
  const base = {
    capabilities: caps(opts.supports),
    snapshot: opts.snapshot ?? (() => Promise.resolve(makeSnapshot())),
    createTab: opts.createTab ?? (() => {
      createdCount++;
      return Promise.resolve(muxOk({ paneId: `t${createdCount + 1}`, spaceId: "sp-1", spaceLabel: "app", tabId: "tb-new", cwd: SECRET_PATH }));
    }),
    closePane: opts.closePane ?? ((paneId: string) => {
      closed.push(paneId);
      return Promise.resolve(muxAck());
    }),
    refresh: () => {
      refreshed++;
      return Promise.resolve();
    },
    readGrid: () => Promise.resolve(muxOk({ text: "$ ", lines: 1, partial: false })),
    typeText: () => Promise.resolve(muxAck()),
    writeKeys: () => Promise.resolve(muxAck()),
  };
  const rpc = opts.withRpc === false ? {} : {
    dogrWorkspaceCall: (method: "hello" | "doc.get" | "doc.set" | "terminal.list", _params: JsonObject): Promise<JsonValue> => {
      if (method === "doc.get") return Promise.resolve(opts.doc ?? { version: 0, value: null });
      return Promise.resolve({ terminals: opts.terminals ?? [] });
    },
  };
  const adapter = { ...base, ...rpc } as CommanderStartAdapter;
  return { adapter, closed, refreshed: () => refreshed, createdCount: () => createdCount };
}

function makeDeps(overrides: Partial<CommanderStartDeps> = {}) {
  const typed: { paneId: string; command: string }[] = [];
  let pokes = 0;
  const deps: CommanderStartDeps = {
    probe: () => Promise.resolve(READY_TOOLCHAIN),
    receipts: memoryReceipts(),
    typeIntoFreshShell: (_h, paneId, command) => {
      typed.push({ paneId, command });
      return Promise.resolve({ ok: true, textDelivered: true });
    },
    sendReplySteps: (_h, paneId, command) => {
      typed.push({ paneId, command });
      return Promise.resolve({ ok: true, textDelivered: true });
    },
    awaitPaneReady: () => Promise.resolve({ ready: true, ms: 1 }),
    settleTopology: async (herdr, engine) => {
      await herdr.refresh();
      engine.pokeNow();
    },
    ...overrides,
  };
  const engine = {
    current: () => ({ workspaces: [{ workspaceId: "sp-1", label: "App" }] }),
    pokeNow: () => void pokes++,
  };
  const audits: { action: string; paneId?: string; session?: string; device?: string | null; detail?: Record<string, unknown> }[] = [];
  const caller = {
    audit: { record: (entry: { action: string; paneId?: string; session?: string; device?: string | null; detail?: Record<string, unknown> }) => void audits.push(entry) },
    device: "phone",
    session: "primary",
  };
  return { deps, engine, caller, typed, audits, pokes: () => pokes };
}

function post(body: unknown): Request {
  return new Request("http://collie/api/dogr/commander/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("GET /api/dogr/commander/start", () => {
  test("returns 501 when transport or required capabilities are absent", async () => {
    const noRpc = makeAdapter({ withRpc: false });
    expect((await dogrCommanderStartGet(noRpc.adapter, "sp-1")).status).toBe(501);
    const noTab = makeAdapter({ supports: ["typeText", "sendKeys"] });
    expect((await dogrCommanderStartGet(noTab.adapter, "sp-1")).status).toBe(501);
  });

  test("validates workspace, reports eligibility, already running, missing and ready without paths", async () => {
    const claimed = {
      version: 1,
      value: { schema: CLAIMS_SCHEMA, spaces: { "sp-1": { terminal: "t1", pid: 10, token: "secret", since: 0 } } },
    };
    const terminals = [
      { address: "t1", state: "live", cwd: SECRET_PATH, labels: { "herdr.space": "sp-1", "herdr.tab": "tb1" }, foreground: { name: "node", argv: ["node", `${SECRET_PATH}/dgrm`] } },
    ];
    const running = makeAdapter({ doc: claimed, terminals });
    expect(await (await dogrCommanderStartGet(running.adapter, "sp-1", () => Promise.resolve(READY_TOOLCHAIN))).json()).toEqual({
      ok: true,
      status: "already_running",
      paneId: "t1",
    });

    const plain = makeAdapter();
    expect((await dogrCommanderStartGet(plain.adapter, "")).status).toBe(400);
    expect(await (await dogrCommanderStartGet(plain.adapter, IMPLICIT_SPACE_ID)).json()).toEqual({ ok: false, status: "ineligible", reason: "implicit_space" });
    expect(await (await dogrCommanderStartGet(plain.adapter, "sp-1.w1")).json()).toEqual({ ok: false, status: "ineligible", reason: "worktree_space" });
    expect(await (await dogrCommanderStartGet(plain.adapter, "sp-gone")).json()).toEqual({ ok: false, status: "ineligible", reason: "workspace_gone" });

    const readyRes = await dogrCommanderStartGet(plain.adapter, "sp-wt", () => Promise.resolve(READY_TOOLCHAIN));
    const readyText = await readyRes.text();
    expect(readyRes.status).toBe(200);
    expect(readyRes.headers.get("cache-control")).toBe("no-store");
    expect(JSON.parse(readyText)).toEqual({ ok: true, status: "ready", versions: { node: "22.19.0", pi: "1.11.0", dgrm: "0.9.39" } });
    expect(readyText).not.toContain(SECRET_PATH);
    expect(readyText).not.toContain("startCommand");

    const missing = await dogrCommanderStartGet(plain.adapter, "sp-1", () =>
      Promise.resolve({ ok: false, reason: "missing", missing: ["dgrm", "dgrs"], versions: {} }),
    );
    expect(await missing.json()).toEqual({ ok: false, status: "missing", missing: ["dgrm", "dgrs"], versions: {} });
  });

  test("fails closed on unknown claims schema or core error", async () => {
    const unknown = makeAdapter({ doc: { version: 1, value: { schema: "future/99" } } });
    expect((await dogrCommanderStartGet(unknown.adapter, "sp-1")).status).toBe(422);
    const broken = makeAdapter({ doc: { bad: true } });
    expect((await dogrCommanderStartGet(broken.adapter, "sp-1")).status).toBe(502);
  });
});

describe("POST /api/dogr/commander/start", () => {
  test("creates a tab, types dgrm, audits metadata only, replays by requestId and omits cwd", async () => {
    const rig = makeAdapter();
    const h = makeDeps();
    const first = await dogrCommanderStartPost(rig.adapter, h.engine, post({ workspaceId: "sp-1", requestId: REQ_ID }), h.caller, h.deps);
    const text = await first.text();
    expect(first.status).toBe(200);
    expect(JSON.parse(text)).toEqual({
      ok: true,
      alreadyRunning: false,
      pane: { paneId: "t2", workspaceId: "sp-1", workspaceLabel: "App", tabId: "tb-new" },
    });
    expect(text).not.toContain(SECRET_PATH);
    expect(text).not.toContain("cwd");
    expect(h.typed).toEqual([{ paneId: "t2", command: READY_TOOLCHAIN.startCommand! }]);
    expect(h.audits).toEqual([
      { action: "commander.start", paneId: "t2", session: "primary", device: "phone", detail: { workspaceId: "sp-1", tabId: "tb-new", requestId: REQ_ID } },
    ]);
    expect([rig.refreshed(), h.pokes()]).toEqual([1, 1]);

    // Replay returns the stored pane without creating a second tab or exposing cwd.
    const replay = await dogrCommanderStartPost(rig.adapter, h.engine, post({ workspaceId: "sp-1", requestId: REQ_ID }), h.caller, h.deps);
    const replayText = await replay.text();
    expect(JSON.parse(replayText)).toEqual({
      ok: true,
      alreadyRunning: false,
      replayed: true,
      pane: { paneId: "t2", workspaceId: "sp-1", workspaceLabel: "App", tabId: "tb-new" },
    });
    expect(replayText).not.toContain("cwd");
    expect(rig.createdCount()).toBe(1);
    expect(h.deps.receipts?.get(REQ_ID)).toMatchObject({ cwd: "" });
  });

  test("returns alreadyRunning idempotently without creating or auditing", async () => {
    const claimed = {
      version: 1,
      value: { schema: CLAIMS_SCHEMA, spaces: { "sp-1": { terminal: "t1", pid: 10, token: "secret", since: 0 } } },
    };
    const terminals = [
      { address: "t1", state: "live", cwd: SECRET_PATH, labels: { "herdr.space": "sp-1", "herdr.tab": "tb1" }, foreground: { name: "node", argv: ["node", "dgrm"] } },
    ];
    const rig = makeAdapter({ doc: claimed, terminals });
    const h = makeDeps();
    const res = await dogrCommanderStartPost(rig.adapter, h.engine, post({ workspaceId: "sp-1", requestId: REQ_ID }), h.caller, h.deps);
    expect([res.status, await res.json()]).toEqual([200, { ok: true, alreadyRunning: true, paneId: "t1" }]);
    expect([rig.createdCount(), h.audits.length]).toEqual([0, 0]);
  });

  test("concurrent duplicates with the same requestId preserve non-create results like 409 missing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rig = makeAdapter();
    const h = makeDeps({
      probe: async () => {
        await gate;
        return { ok: false, reason: "missing", missing: ["dgrm"], versions: {} };
      },
    });
    const p1 = dogrCommanderStartPost(rig.adapter, h.engine, post({ workspaceId: "sp-1", requestId: REQ_ID }), h.caller, h.deps);
    const p2 = dogrCommanderStartPost(rig.adapter, h.engine, post({ workspaceId: "sp-1", requestId: REQ_ID }), h.caller, h.deps);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1.status, r2.status]).toEqual([409, 409]);
    expect(await r1.json()).toEqual({ ok: false, status: "missing", missing: ["dgrm"], versions: {} });
    expect(await r2.json()).toEqual({ ok: false, status: "missing", missing: ["dgrm"], versions: {} });
  });

  test("rolls back pane when typing fails cleanly and omits stderr/paths", async () => {
    const rig = makeAdapter();
    const h = makeDeps({
      typeIntoFreshShell: () => Promise.resolve({ ok: false, textDelivered: false, code: "reply.send_failed", error: `boom ${SECRET_PATH}` } as ReplyOutcome),
    });
    const res = await dogrCommanderStartPost(rig.adapter, h.engine, post({ workspaceId: "sp-1", requestId: REQ_ID }), h.caller, h.deps);
    const text = await res.text();
    expect([res.status, JSON.parse(text)]).toEqual([502, { ok: false, code: "start_failed" }]);
    expect(text).not.toContain(SECRET_PATH);
    expect(rig.closed).toEqual(["t2"]);
    expect(h.deps.receipts?.get(REQ_ID)).toBeUndefined();
  });

  test("keeps pane and marks receipt unknown when command may already have landed", async () => {
    const rig = makeAdapter();
    const h = makeDeps({
      typeIntoFreshShell: () => Promise.resolve({ ok: false, textDelivered: true, code: "keys.unconfirmed", error: SECRET_PATH } as ReplyOutcome),
    });
    const res = await dogrCommanderStartPost(rig.adapter, h.engine, post({ workspaceId: "sp-1", requestId: REQ_ID }), h.caller, h.deps);
    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ ok: false, code: "write_outcome_unknown" });
    expect(rig.closed).toEqual([]);
    const stored = h.deps.receipts?.get(REQ_ID);
    expect(stored !== undefined && isUnsettled(stored) && stored.state === "unknown").toBe(true);
  });

  test("returns unknown when createTab is unconfirmed and the pane cannot be found", async () => {
    const rig = makeAdapter({ createTab: () => Promise.resolve(muxUnconfirmed(`timeout ${SECRET_PATH}`)) });
    const h = makeDeps({
      lookClock: {
        now: (() => {
          let t = 0;
          return () => (t += 5_000);
        })(),
        sleep: () => Promise.resolve(),
      },
    });
    const res = await dogrCommanderStartPost(rig.adapter, h.engine, post({ workspaceId: "sp-1", requestId: REQ_ID }), h.caller, h.deps);
    expect(res.status).toBe(504);
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, code: "write_outcome_unknown" });
    expect(JSON.stringify(body)).not.toContain(SECRET_PATH);
  });

  test("refuses invalid bodies, bad requestId, gone spaces and plain create refusals", async () => {
    const rig = makeAdapter();
    const h = makeDeps();
    expect((await dogrCommanderStartPost(rig.adapter, h.engine, post("not json"), h.caller, h.deps)).status).toBe(400);
    expect((await dogrCommanderStartPost(rig.adapter, h.engine, post({ workspaceId: "" }), h.caller, h.deps)).status).toBe(400);
    expect((await dogrCommanderStartPost(rig.adapter, h.engine, post({ workspaceId: "sp-1", requestId: "bad" }), h.caller, h.deps)).status).toBe(400);
    expect((await dogrCommanderStartPost(rig.adapter, h.engine, post({ workspaceId: "sp-1.w1" }), h.caller, h.deps)).status).toBe(409);

    const gone = makeAdapter({ createTab: () => Promise.resolve(muxGone("gone")) });
    expect((await dogrCommanderStartPost(gone.adapter, h.engine, post({ workspaceId: "sp-1", requestId: REQ_ID }), h.caller, h.deps)).status).toBe(404);
    const refused = makeAdapter({ createTab: () => Promise.resolve(muxRefused(`no ${SECRET_PATH}`)) });
    const res = await dogrCommanderStartPost(refused.adapter, h.engine, post({ workspaceId: "sp-1", requestId: REQ_ID }), h.caller, h.deps);
    const text = await res.text();
    expect([res.status, JSON.parse(text)]).toEqual([502, { ok: false, code: "create_failed" }]);
    expect(text).not.toContain(SECRET_PATH);
  });
});
