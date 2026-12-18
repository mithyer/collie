import { describe, expect, test } from "bun:test";
import type { DogrWorkspaceRPC } from "../../dogr-workspaces-rpc.ts";
import type { JsonObject, JsonValue } from "../../json.ts";
import { MUX_READ_ONLY_CHECKS, MUX_WORLD_CHECKS } from "../conformance.ts";
import type { HostProbe, HostProbeResult } from "../host-candidates.ts";
import { HERDR_CORE_MUX } from "../herdr-core/adapter.ts";
import { HC_GENERATION, type HcCoreReading, type HcRpc } from "../herdr-core/client.ts";
import { FakeHcCore } from "../herdr-core/fake-core.ts";
import { DEFAULT_MUX, muxEndpointVar } from "../registry.ts";
import { capture, context, fakeExec, fakeFiles, HOME } from "../../../cli/fakes.ts";
import {
  coreUnitSpec,
  dogrBackendFindings,
  dogrBackendSessionNote,
  probeDogrBackendForMux,
  probeDogrBackendList,
  refusalWithDogrBackend,
  writeCoreUnitEnv,
} from "../../../cli/dogr-backend-findings.ts";
import { DogrBackendMux, DOGR_BACKEND_MUX, dogrBackendMuxFactory } from "./adapter.ts";
import { dogrBackendConformanceFixture } from "./fixture.ts";
import { dogrBackendMachineCandidates } from "./machine-list.ts";
import { dogrBackendBeaconMatcher } from "./markers.ts";
import {
  declinedDogrBackendLine,
  dogrBackendInPlaceOfTui,
  drivesCoreFamily,
  lookForDogrBackend,
  resolveMuxWithDogrBackend,
} from "./pick.ts";
import { DOGR_BACKEND_BIN, defaultDgrnSocket, dgrnSocketFor } from "./socket.ts";

/** Named return contract for scripted host-probe fakes. */
interface ScriptedHostProbe {
  readonly probe: HostProbe;
  readonly warnings: string[];
}

/** Fake HostProbe builder backed by scripted responses per command string. */
function makeProbe(answers: Readonly<Record<string, HostProbeResult>>): ScriptedHostProbe {
  const warnings: string[] = [];
  return {
    warnings,
    probe: {
      run(tool, args) {
        const key = [tool, ...args].join(" ");
        return answers[key] ?? { found: false, code: 127, stdout: "", stderr: "" };
      },
      warn(line) {
        warnings.push(line);
      },
    },
  };
}

/** Expect zero conformance problems from a check helper. */
function expectClean(name: string, problems: readonly string[]): void {
  expect(problems, `${name}\n  · ${problems.join("\n  · ")}`).toEqual([]);
}

describe("dogr-backend socket resolution", () => {
  test("defaultDgrnSocket honors DGRN_SOCKET, XDG_RUNTIME_DIR, /run/user, and XDG_STATE_HOME", () => {
    expect(defaultDgrnSocket({ DGRN_SOCKET: " /custom/dgrn.sock " }, 1000, () => true, "/home/pat")).toBe("/custom/dgrn.sock");
    expect(
      defaultDgrnSocket({ XDG_RUNTIME_DIR: "/run/xdg", DGRN_SESSION: "work" }, 1000, () => true, "/home/pat"),
    ).toBe("/run/xdg/dogr-backend/work.sock");
    expect(defaultDgrnSocket({}, 1000, (p) => p === "/run/user/1000", "/home/pat")).toBe(
      "/run/user/1000/dogr-backend/default.sock",
    );
    expect(
      defaultDgrnSocket({ XDG_STATE_HOME: "/var/state", DGRN_SESSION: "dev" }, 1000, () => false, "/home/pat"),
    ).toBe("/var/state/dogr-backend/dev/dev.sock");
    expect(defaultDgrnSocket({}, 1000, () => false, "/home/pat")).toBe(
      "/home/pat/.local/state/dogr-backend/default/default.sock",
    );
  });

  test("dgrnSocketFor prefers explicit endpoint over defaultDgrnSocket", () => {
    expect(dgrnSocketFor(" /tmp/explicit.sock ", { DGRN_SOCKET: "/tmp/env.sock" })).toBe("/tmp/explicit.sock");
    expect(dgrnSocketFor("", { DGRN_SOCKET: "/tmp/env.sock" })).toBe("/tmp/env.sock");
  });
});

describe("dogr-backend beacon matcher", () => {
  test("dogrBackendBeaconMatcher scopes and matches terminal markers cleanly", async () => {
    const matcher = dogrBackendBeaconMatcher("/tmp/dgrn.sock");
    expect(matcher.namespace).toBe("dogr-backend");
    const scope = await matcher.scope();
    expect(scope).not.toBeNull();
    expect(matcher.matches({ paneId: "t1" }, { namespace: "dogr-backend", pane: "t1", scope: "/tmp/dgrn.sock" }, scope!)).toBe(
      true,
    );
    expect(matcher.matches({ paneId: "t2" }, { namespace: "dogr-backend", pane: "t1", scope: "/tmp/dgrn.sock" }, scope!)).toBe(
      false,
    );
    expect(matcher.matches({ paneId: "t1" }, { namespace: "dogr-backend", pane: "t1", scope: "/tmp/other.sock" }, scope!)).toBe(
      false,
    );
    expect(await dogrBackendBeaconMatcher("   ").scope()).toBeNull();
  });
});

describe("dogr-backend machine candidates", () => {
  test("dogrBackendMachineCandidates parses valid output and handles absent/unrelated/broken binaries", () => {
    const absent = makeProbe({});
    expect(dogrBackendMachineCandidates(absent.probe)).toEqual([]);
    expect(absent.warnings).toEqual([]);

    const unrelated = makeProbe({
      "dgrn machine ls --json": { found: true, code: 1, stdout: "", stderr: "unknown flag" },
      "dgrn --version": { found: true, code: 0, stdout: "dragon 2.0", stderr: "" },
    });
    expect(dogrBackendMachineCandidates(unrelated.probe)).toEqual([]);
    expect(unrelated.warnings).toEqual([]);

    const stopped = makeProbe({
      "dgrn machine ls --json": {
        found: true,
        code: 1,
        stdout: JSON.stringify({ error: { kind: "unavailable", message: "not running" } }),
        stderr: "",
      },
    });
    expect(dogrBackendMachineCandidates(stopped.probe)).toEqual([]);
    expect(stopped.warnings).toEqual([]);

    const missingSub = makeProbe({
      "dgrn machine ls --json": { found: true, code: 2, stdout: "", stderr: "unknown subcommand 'machine'" },
    });
    expect(dogrBackendMachineCandidates(missingSub.probe)).toEqual([]);
    expect(missingSub.warnings).toEqual([]);

    const valid = makeProbe({
      "dgrn machine ls --json": {
        found: true,
        code: 0,
        stdout: JSON.stringify({ machines: [{ id: "m1", name: "studio", target: "ray@studio.local" }] }),
        stderr: "",
      },
    });
    expect(dogrBackendMachineCandidates(valid.probe)).toEqual([
      { id: "m1", label: "studio", target: "ray@studio.local", blocked: null },
    ]);
    expect(valid.warnings).toEqual([]);

    const broken = makeProbe({
      "dgrn machine ls --json": {
        found: true,
        code: 1,
        stdout: JSON.stringify({ error: { kind: "internal", message: "bad state" } }),
        stderr: "",
      },
      "dgrn --version": { found: true, code: 0, stdout: "dgrn 0.1.23-d2", stderr: "" },
    });
    expect(dogrBackendMachineCandidates(broken.probe)).toEqual([]);
    expect(broken.warnings).toHaveLength(1);
  });
});

describe("DogrBackendMux adapter and conformance", () => {
  test("adapter delegates to HerdrCoreMux, forwards dogrWorkspaceCall, and factory exposes metadata", async () => {
    const fake = new FakeHcCore();
    const adapter = new DogrBackendMux(fake, "/home/dev");
    expect(adapter.mux).toBe(DOGR_BACKEND_MUX);
    expect(adapter.capabilities.supports.paneGrid).toBe(true);
    expect(adapter.capabilities.supports.createSpace).toBe(true);
    expect(await adapter.reachable()).toBe(true);
    const snap = await adapter.snapshot();
    expect(snap.panes.length).toBeGreaterThanOrEqual(3);

    await expect(adapter.dogrWorkspaceCall("doc.get", { name: "dogr-workspaces" })).rejects.toThrow(
      "Dogr workspace RPC unavailable",
    );

    const calls: { method: string; params: string }[] = [];
    const rpcWithWorkspace: HcRpc & DogrWorkspaceRPC = {
      hello: () => fake.hello(),
      listTerminals: () => fake.listTerminals(),
      getTerminal: (a) => fake.getTerminal(a),
      readTerminal: (a, l, styling) => fake.readTerminal(a, l, styling),
      pressKeys: (a, k) => fake.pressKeys(a, k),
      typeRaw: (a, t) => fake.typeRaw(a, t),
      killTerminal: (a) => fake.killTerminal(a),
      runShell: (req) => fake.runShell(req),
      readLayout: () => fake.readLayout(),
      subscribe: (opts) => fake.subscribe(opts),
      dogrWorkspaceCall(method: "hello" | "doc.get" | "doc.set" | "terminal.list", params: JsonObject): Promise<JsonValue> {
        calls.push({ method, params: JSON.stringify(params) });
        return Promise.resolve({ name: "dogr-workspaces", body: "{}" });
      },
    };
    const workspaceAdapter = new DogrBackendMux(rpcWithWorkspace, "/home/dev");
    await expect(workspaceAdapter.dogrWorkspaceCall("doc.get", { name: "dogr-workspaces" })).resolves.toEqual({
      name: "dogr-workspaces",
      body: "{}",
    });
    expect(calls).toEqual([{ method: "doc.get", params: JSON.stringify({ name: "dogr-workspaces" }) }]);

    expect(dogrBackendMuxFactory.mux).toBe(DOGR_BACKEND_MUX);
    expect(dogrBackendMuxFactory.describeTarget?.("/tmp/d.sock")).toBe("socket /tmp/d.sock");
    expect(dogrBackendMuxFactory.beaconMatcher?.({ endpoint: "/tmp/d.sock", timeoutMs: 1000, options: {} }).namespace).toBe(
      "dogr-backend",
    );
    expect(dogrBackendMuxFactory.hostCandidates).toBe(dogrBackendMachineCandidates);
  });

  describe("MuxAdapter conformance — dogr-backend", () => {
    for (const check of MUX_READ_ONLY_CHECKS) {
      test(`read-only: ${check.name}`, async () => {
        const world = await dogrBackendConformanceFixture.create();
        try {
          expectClean(check.name, await check.run(world.adapter));
        } finally {
          await world.close();
        }
      });
    }
    for (const check of MUX_WORLD_CHECKS) {
      test(`world: ${check.name}`, async () => {
        expectClean(check.name, await check.run(dogrBackendConformanceFixture));
      });
    }
  });
});

describe("dogr-backend auto-pick and CLI findings", () => {
  const tuiSocket = "/home/pat/.config/herdr/herdr.sock";

  test("lookForDogrBackend, drivesCoreFamily, and resolveMuxWithDogrBackend behave predictably", () => {
    const dgrnSocket = "/tmp/dgrn.sock";
    const hcSocket = "/tmp/hc.sock";
    const envOnlyDgrn = { DGRN_SOCKET: dgrnSocket };

    const picked = lookForDogrBackend(tuiSocket, envOnlyDgrn, {
      home: HOME,
      exists: (p) => p === dgrnSocket,
      list: () => [],
    });
    expect(picked.kind).toBe("picked");
    expect(dogrBackendInPlaceOfTui(tuiSocket, envOnlyDgrn, { home: HOME, exists: (p) => p === dgrnSocket, list: () => [] })?.mux).toBe(
      DOGR_BACKEND_MUX,
    );

    const declinedByTui = lookForDogrBackend(tuiSocket, envOnlyDgrn, {
      home: HOME,
      exists: (p) => p === dgrnSocket || p === tuiSocket,
      list: () => [],
    });
    expect(declinedByTui.kind).toBe("declined");
    expect(declinedDogrBackendLine(declinedByTui)).toContain("COLLIE_MUX=dogr-backend");

    const declinedByInstall = lookForDogrBackend(tuiSocket, envOnlyDgrn, {
      home: HOME,
      exists: (p) => p === dgrnSocket || p === `${HOME}/.config/herdr/config.toml`,
      list: () => [],
    });
    expect(declinedByInstall.kind).toBe("declined");

    expect(drivesCoreFamily(tuiSocket, { COLLIE_MUX: DOGR_BACKEND_MUX }, { home: HOME, exists: () => false, list: () => [] })).toBe(true);
    expect(drivesCoreFamily(tuiSocket, { COLLIE_MUX: HERDR_CORE_MUX }, { home: HOME, exists: () => false, list: () => [] })).toBe(true);
    expect(drivesCoreFamily(tuiSocket, { COLLIE_MUX: "tmux" }, { home: HOME, exists: () => false, list: () => [] })).toBe(false);
    expect(drivesCoreFamily(tuiSocket, envOnlyDgrn, { home: HOME, exists: (p) => p === dgrnSocket, list: () => [] })).toBe(true);

    const onlyDgrn = resolveMuxWithDogrBackend(tuiSocket, envOnlyDgrn, { home: HOME, exists: (p) => p === dgrnSocket, list: () => [] }, "darwin");
    expect(onlyDgrn.mux).toBe(DOGR_BACKEND_MUX);

    const bothSockets = resolveMuxWithDogrBackend(
      tuiSocket,
      { HC_SOCKET: hcSocket, DGRN_SOCKET: dgrnSocket },
      { home: HOME, exists: (p) => p === hcSocket || p === dgrnSocket, list: () => [] },
      "darwin",
    );
    expect(bothSockets.mux).toBe(DEFAULT_MUX);
    expect(bothSockets.notPickedBecause).toContain("COLLIE_MUX=herdr-core or COLLIE_MUX=dogr-backend");

    const explicit = resolveMuxWithDogrBackend(
      tuiSocket,
      { COLLIE_MUX: DOGR_BACKEND_MUX, HC_SOCKET: hcSocket, DGRN_SOCKET: dgrnSocket },
      { home: HOME, exists: (p) => p === hcSocket || p === dgrnSocket, list: () => [] },
      "darwin",
    );
    expect(explicit.mux).toBe(DOGR_BACKEND_MUX);
  });

  test("dogrBackendFindings reports ok, bad generation, missing socket, and fallback binary version", async () => {
    const socket = "/tmp/dgrn-find.sock";
    const okFiles = fakeFiles({ [socket]: "" });
    const okExec = fakeExec({ answers: [[`${DOGR_BACKEND_BIN} --version`, { code: 0, stdout: "dgrn 0.1.23-d2\n" }]] });
    const okDial = (): Promise<HcCoreReading> => Promise.resolve({ version: "0.1.23-d2", generation: HC_GENERATION, live: 2 });
    const healthy = await dogrBackendFindings({ env: {}, exec: okExec, files: okFiles, endpoint: socket, dial: okDial });
    expect(healthy.map((f) => [f.check, f.status])).toEqual([
      ["dgrn-socket", "ok"],
      ["dgrn-version", "ok"],
    ]);

    const badGen = await dogrBackendFindings({
      env: {},
      exec: fakeExec({ absent: [DOGR_BACKEND_BIN, "dogr-backend"] }),
      files: okFiles,
      endpoint: socket,
      dial: () => Promise.resolve({ version: "0.2.0", generation: HC_GENERATION + 1, live: 0 }),
    });
    expect(badGen.map((f) => [f.check, f.status])).toEqual([
      ["dgrn-socket", "error"],
      ["dgrn-version", "warn"],
    ]);

    const fallbackExec = fakeExec({
      absent: [DOGR_BACKEND_BIN],
      answers: [["dogr-backend --version", { code: 0, stdout: "dgrn 0.1.23-d2\n" }]],
    });
    const missingSocket = await dogrBackendFindings({
      env: {},
      exec: fallbackExec,
      files: fakeFiles(),
      endpoint: socket,
      dial: okDial,
    });
    expect(missingSocket.map((f) => [f.check, f.status])).toEqual([
      ["dgrn-socket", "error"],
      ["dgrn-version", "ok"],
    ]);
  });

  test("probeDogrBackendForMux, refusalWithDogrBackend, dogrBackendSessionNote, probeDogrBackendList, and unit env", async () => {
    const dgrnSocket = "/tmp/dgrn-cli.sock";
    const files = fakeFiles({ [dgrnSocket]: "" });
    const ctx = context({ DGRN_SOCKET: dgrnSocket, DGRN_SESSION: "work", [muxEndpointVar(DOGR_BACKEND_MUX)]: dgrnSocket });
    const deps = { ctx, exec: fakeExec(), files };

    const sighting = probeDogrBackendForMux(deps);
    expect(sighting).toEqual({
      mux: DOGR_BACKEND_MUX,
      endpoint: dgrnSocket,
      evidence: `a dogr-backend socket at ${dgrnSocket}, and no Herdr socket at ${ctx.socket}`,
    });

    const tuiFiles = fakeFiles({ [dgrnSocket]: "", [`${HOME}/.config/herdr/config.toml`]: "" });
    const refused = refusalWithDogrBackend(
      { ctx, exec: fakeExec(), files: tuiFiles, io: capture() },
      { kind: "refused", detail: "none", remedy: "fix", lines: ["none"] },
    );
    expect(refused.kind).toBe("refused");
    if (refused.kind === "refused") {
      expect(refused.lines.some((l) => l.includes(`COLLIE_MUX=${DOGR_BACKEND_MUX}`))).toBe(true);
    }

    expect(dogrBackendSessionNote(DOGR_BACKEND_MUX, { DGRN_SESSION: "dev", DGRN_SOCKET: dgrnSocket })).toContain(
      'session "dev"',
    );
    expect(dogrBackendSessionNote(HERDR_CORE_MUX, {})).toBeNull();

    const present = await probeDogrBackendList({
      ctx,
      files,
      exec: fakeExec(),
      io: capture(),
      dial: () => Promise.resolve({ version: "0.1.23-d2", generation: HC_GENERATION, live: 1 }),
    });
    expect(present).toEqual({ present: true, answering: true, where: dgrnSocket, version: "0.1.23-d2" });

    const silent = await probeDogrBackendList({
      ctx,
      files,
      exec: fakeExec(),
      io: capture(),
      dial: () => Promise.reject(new Error("ECONNREFUSED")),
    });
    expect(silent).toEqual({ present: true, answering: false, where: dgrnSocket, version: null });

    const dgrnSpec = coreUnitSpec(context({ COLLIE_MUX: DOGR_BACKEND_MUX, DGRN_SESSION: "s1", DGRN_SOCKET: "/s1.sock" }));
    expect(dgrnSpec).toEqual({ session: "s1", socket: "/s1.sock" });
    const dgrnEnv: Record<string, string> = {};
    writeCoreUnitEnv(dgrnEnv, dgrnSpec!, DOGR_BACKEND_MUX);
    expect(dgrnEnv).toEqual({ COLLIE_MUX: DOGR_BACKEND_MUX, DGRN_SESSION: "s1", DGRN_SOCKET: "/s1.sock" });

    const hcEnv: Record<string, string> = {};
    writeCoreUnitEnv(hcEnv, { session: "h1", socket: "/h1.sock" });
    expect(hcEnv).toEqual({ COLLIE_MUX: HERDR_CORE_MUX, HC_SESSION: "h1", HC_SOCKET: "/h1.sock" });
  });
});
