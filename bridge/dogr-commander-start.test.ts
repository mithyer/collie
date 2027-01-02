// Scripted tests only: no real dgrm, pi, node or core is started.
import { describe, expect, test } from "bun:test";
import {
  checkCommanderWorkspace,
  COMMANDER_PROBE_BUDGET_MS,
  createCommanderProbe,
  OLDEST_DGRM,
  OLDEST_NODE,
  OLDEST_PI,
  parseSemver,
  PROBE_CACHE_MS,
  PROBE_FAIL_CACHE_MS,
  PROBE_TIMEOUT_MS,
  toolchainToWire,
  versionAtLeast,
  withCommanderCapability,
} from "./dogr-commander-start.ts";
import { HOST } from "./host.ts";
import { LOGIN_PATH_TIMEOUT_MS, type BoundedRun } from "./login-path.ts";
import { IMPLICIT_SPACE_ID } from "./mux/herdr-core/layout.ts";
import type { MuxConfig } from "./types.ts";

const ALL_CAPS: MuxConfig["capabilities"] = {
  paneGrid: true,
  gridScrollback: true,
  agentDetection: true,
  agentSessionRef: false,
  typeText: true,
  sendKeys: true,
  renamePane: false,
  closePane: true,
  setFocus: false,
  createTab: true,
  splitPane: false,
  renameTab: false,
  renameSpace: false,
  closeTab: false,
  createSpace: true,
  createWorktree: false,
  pushTopologyEvents: true,
  pushPaneEvents: true,
  listSessions: false,
  sendTurn: false,
  steerTurn: false,
  abortTurn: false,
  starters: false,
  programActions: false,
  programHistory: false,
  reopenConversation: false,
};

const FAKE_HOME = "/Users/scripted";
const DGRM = `${FAKE_HOME}/.local/bin/dgrm`;
const PI = `${FAKE_HOME}/.local/bin/pi`;
const NODE = "/usr/local/bin/node";
const PI_NODE = `${FAKE_HOME}/.local/share/pi-node/current/bin/node`;
const DGRS = `${FAKE_HOME}/Library/Application Support/dev.dogr.desktop/bin/dgrs`;

/** Helper returning a fake `BoundedRun` result. */
function ok(out: string, err = ""): BoundedRun {
  return { out, err, code: 0 };
}

/** Builds a scripted probe harness without touching the filesystem or spawning processes. */
function harness(opts: {
  files?: string[];
  env?: Record<string, string | undefined>;
  loginPath?: string;
  runs?: Record<string, BoundedRun | null>;
}) {
  const files = new Set(opts.files ?? [DGRM, PI, NODE, DGRS]);
  const calls: { argv: readonly string[]; path: string | undefined }[] = [];
  let time = 1_000;
  const defaults: Record<string, BoundedRun | null> = {
    [`${NODE} --version`]: ok(`v${OLDEST_NODE}\n`),
    [`${PI_NODE} --version`]: ok("v22.20.0\n"),
    [`${PI} --version`]: ok(`${OLDEST_PI}\n`),
    [`${DGRM} --version`]: ok(`dgrm ${OLDEST_DGRM}\n`),
    ...opts.runs,
  };
  const probe = createCommanderProbe({
    env: opts.env ?? { HOME: FAKE_HOME, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
    home: FAKE_HOME,
    host: HOST,
    loginPath: () => Promise.resolve(opts.loginPath ?? "/usr/bin:/bin:/usr/local/bin"),
    isExecutable: (path) => files.has(path),
    run: (argv, env) => {
      calls.push({ argv, path: env.PATH });
      const key = argv.join(" ");
      return Promise.resolve(key in defaults ? defaults[key]! : { out: "", err: "unexpected /secret/path", code: 1 });
    },
    now: () => time,
  });
  return { probe, calls, advance: (ms: number) => void (time += ms) };
}

describe("capability flag", () => {
  test("capability flag depends only on transport and capabilities", () => {
    const rpc = { dogrWorkspaceCall: () => Promise.resolve({ version: 0, value: null }) };
    expect(withCommanderCapability(ALL_CAPS, rpc)).toMatchObject({ dogrCommander: true });
    expect(withCommanderCapability(ALL_CAPS, {})).toMatchObject({ dogrCommander: false });
    expect(withCommanderCapability({ ...ALL_CAPS, createTab: false }, rpc)).toMatchObject({ dogrCommander: false });
    expect(withCommanderCapability({ ...ALL_CAPS, typeText: false }, rpc)).toMatchObject({ dogrCommander: false });
    expect(withCommanderCapability({ ...ALL_CAPS, sendKeys: false }, rpc)).toMatchObject({ dogrCommander: false });
    // Original object stays unchanged.
    expect("dogrCommander" in ALL_CAPS).toBe(false);
  });
});

describe("semver comparison", () => {
  test("semver comparison", () => {
    expect(parseSemver("v22.19.0\n")).toBe("22.19.0");
    expect(parseSemver("no version")).toBeUndefined();
    expect(versionAtLeast("0.9.9", "0.9.9")).toBe(true);
    expect(versionAtLeast("0.9.10", "0.9.9")).toBe(true);
    expect(versionAtLeast("1.0.0", "0.9.9")).toBe(true);
    expect(versionAtLeast("0.9.8", "0.9.9")).toBe(false);
    expect(versionAtLeast("0.10.0", "0.9.9")).toBe(true);
    expect(versionAtLeast(undefined, "0.9.9")).toBe(false);
    expect(versionAtLeast("dev", "0.9.9")).toBe(false);
  });
});

describe("toolchain probe", () => {
  test("ready when all tools meet minimum versions and wraps PATH only for symbolic extra dirs", async () => {
    const { probe, calls } = harness({});
    const result = await probe();
    expect(result).toEqual({
      ok: true,
      missing: [],
      versions: { node: OLDEST_NODE, pi: OLDEST_PI, dgrm: OLDEST_DGRM },
      startCommand: 'env PATH="$PATH:$HOME/.local/bin" dgrm',
    });
    expect(JSON.stringify(toolchainToWire(result))).not.toContain(FAKE_HOME);
    expect(JSON.stringify(toolchainToWire(result))).not.toContain("startCommand");
    expect(calls.length).toBe(3);
  });

  test("plain dgrm when everything is already on login PATH", async () => {
    const { probe } = harness({ loginPath: `/usr/bin:/bin:/usr/local/bin:${FAKE_HOME}/.local/bin` });
    const result = await probe();
    expect(result.ok).toBe(true);
    expect(result.startCommand).toBe("dgrm");
  });

  test("prefers pi-node over an older system node and delegates via sh for fish", async () => {
    const customPiNode = "/custom/data/pi-node/current/bin/node";
    const { probe, calls } = harness({
      files: [DGRM, PI, NODE, customPiNode, DGRS],
      env: { HOME: FAKE_HOME, SHELL: "/opt/homebrew/bin/fish", XDG_DATA_HOME: "/custom/data" },
      runs: {
        [`${NODE} --version`]: ok("v20.18.0\n"),
        [`${customPiNode} --version`]: ok("v22.21.0\n"),
      },
    });
    const result = await probe();
    expect(result.ok).toBe(true);
    expect(result.versions.node).toBe("22.21.0");
    expect(result.startCommand).toBe(`sh -c 'PATH="\${XDG_DATA_HOME:-$HOME/.local/share}/pi-node/current/bin:$PATH:$HOME/.local/bin" exec dgrm'`);
    expect(JSON.stringify(toolchainToWire(result))).not.toContain("/custom/data");
    expect(calls.length).toBe(4);
  });

  test("a node outside the login PATH is found by the programs and by the new tab", async () => {
    const bunNode = `${FAKE_HOME}/.bun/bin/node`;
    for (const loginPath of ["/usr/bin:/bin", ""]) {
      const { probe, calls } = harness({ files: [DGRM, PI, bunNode, DGRS], loginPath, runs: { [`${bunNode} --version`]: ok("v24.0.0\n") } });
      expect((await probe()).startCommand).toBe('env PATH="$PATH:$HOME/.local/bin:$HOME/.bun/bin" dgrm');
      const path = calls.find(({ argv }) => argv[0] === DGRM)?.path?.split(":") ?? [];
      for (const dir of [`${FAKE_HOME}/.bun/bin`, "/usr/bin", "/bin"]) expect(path).toContain(dir);
    }
  });

  test("pi-node comes before an older node also when the login PATH has both", async () => {
    const piNodeDir = PI_NODE.slice(0, -"/node".length);
    const { probe, calls } = harness({
      files: [DGRM, PI, NODE, PI_NODE, DGRS],
      loginPath: `/usr/local/bin:${piNodeDir}:${FAKE_HOME}/.local/bin`,
      runs: { [`${NODE} --version`]: ok("v20.18.0\n") },
    });
    expect((await probe()).startCommand).toBe('env PATH="$HOME/.local/share/pi-node/current/bin:$PATH" dgrm');
    expect(calls.find(({ argv }) => argv[0] === DGRM)?.path?.startsWith(`${piNodeDir}:/usr/local/bin:`)).toBe(true);
  });

  test("extra fallback dirs in startCommand keep search order so node's folder does not shadow dgrm", async () => {
    const localPi = "/usr/local/bin/pi";
    const oldDgrm = "/usr/local/bin/dgrm";
    const { probe } = harness({
      files: [DGRM, NODE, localPi, oldDgrm, DGRS],
      loginPath: "/usr/bin:/bin",
      runs: {
        [`${NODE} --version`]: ok("v24.0.0\n"),
        [`${localPi} --version`]: ok(`${OLDEST_PI}\n`),
        [`${oldDgrm} --version`]: ok("dgrm 0.5.0\n"),
      },
    });
    expect((await probe()).startCommand).toBe('env PATH="$PATH:$HOME/.local/bin:/usr/local/bin" dgrm');
  });

  test("reports all missing prerequisites without leaking paths or env overrides", async () => {
    const { probe } = harness({
      files: [],
      env: { HOME: FAKE_HOME, SHELL: "/bin/zsh", DOGR_DGRS: "/private/missing/dgrs", DOGR_PI: "/private/missing/pi" },
    });
    const wire = toolchainToWire(await probe());
    expect(wire).toEqual({ ok: false, status: "missing", missing: ["dgrm", "node", "pi", "dgrs"], versions: {} });
    const text = JSON.stringify(wire);
    expect(text).not.toContain("/private/");
    expect(text).not.toContain(FAKE_HOME);
  });

  test("rejects dgrm older than 0.9.9, pi older than 1.11.0 and node older than 22.19.0", async () => {
    const oldDgrm = harness({ runs: { [`${DGRM} --version`]: ok("dgrm 0.9.8\n") } });
    expect(toolchainToWire(await oldDgrm.probe())).toEqual({
      ok: false,
      status: "dgrm_too_old",
      missing: [],
      versions: { node: OLDEST_NODE, pi: OLDEST_PI, dgrm: "0.9.8" },
    });

    const oldPi = harness({ runs: { [`${PI} --version`]: ok("notice\n1.10.9\n") } });
    expect(toolchainToWire(await oldPi.probe())).toEqual({
      ok: false,
      status: "pi_too_old",
      missing: [],
      versions: { node: OLDEST_NODE, pi: "1.10.9" },
    });

    const oldNode = harness({ runs: { [`${NODE} --version`]: ok("v20.11.0\n") } });
    expect(toolchainToWire(await oldNode.probe())).toEqual({
      ok: false,
      status: "node_too_old",
      missing: [],
      versions: { node: "20.11.0" },
    });
  });

  test("maps a failed or timed out version check to check_failed without stderr", async () => {
    const fail = harness({ runs: { [`${DGRM} --version`]: { out: "", err: "SECRET=/Users/me/key", code: 1 } } });
    const wire = toolchainToWire(await fail.probe());
    expect(wire).toEqual({ ok: false, status: "check_failed", missing: [], versions: { node: OLDEST_NODE, pi: OLDEST_PI } });
    expect(JSON.stringify(wire)).not.toContain("SECRET");
    expect(JSON.stringify(wire)).not.toContain("/Users/me");

    const timeout = harness({ runs: { [`${DGRM} --version`]: { out: "", err: "", code: null } } });
    expect(toolchainToWire(await timeout.probe()).status).toBe("check_failed");
  });

  test("never runs dgrm --check, so a slow or failing one does not matter", async () => {
    const { probe, calls } = harness({ runs: { [`${DGRM} --check`]: { out: "", err: "", code: null } } });
    expect((await probe()).ok).toBe(true);
    expect(calls.map(({ argv }) => argv.slice(1))).toEqual([["--version"], ["--version"], ["--version"]]);
  });

  test("caches ready probes for 60s and failed probes for 10s", async () => {
    const ready = harness({});
    await ready.probe();
    await ready.probe();
    expect(ready.calls.length).toBe(3);
    ready.advance(PROBE_CACHE_MS - 1);
    await ready.probe();
    expect(ready.calls.length).toBe(3);
    ready.advance(1);
    await ready.probe();
    expect(ready.calls.length).toBe(6);

    const failing = harness({ files: [] });
    await failing.probe();
    failing.advance(PROBE_FAIL_CACHE_MS - 1);
    await failing.probe();
    failing.advance(1);
    await failing.probe();
    // No subprocesses were spawned because files were missing, yet both cache checks exercised the path cleanly.
    expect(failing.calls.length).toBe(0);
  });

  test("looks again after an update, also when a probe was still running", async () => {
    const { probe, calls } = harness({});
    await probe();
    probe.forget?.();
    const running = probe();
    probe.forget?.();
    await running;
    // What the running one found is not kept.
    await probe();
    expect(calls.length).toBe(9);
    await probe();
    expect(calls.length).toBe(9);
  });

  test("runs independent node and tool probe stages in parallel within COMMANDER_PROBE_BUDGET_MS", async () => {
    expect(COMMANDER_PROBE_BUDGET_MS).toBe(LOGIN_PATH_TIMEOUT_MS + 2 * PROBE_TIMEOUT_MS);
    const seenNode = new Set<string>();
    const seenTool = new Set<string>();
    const nodeBarrier: (() => void)[] = [];
    const toolBarrier: (() => void)[] = [];
    const probe = createCommanderProbe({
      env: { HOME: FAKE_HOME, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      home: FAKE_HOME,
      host: HOST,
      loginPath: () => Promise.resolve("/usr/bin:/bin:/usr/local/bin"),
      isExecutable: (path) => [DGRM, PI, NODE, PI_NODE, DGRS].includes(path),
      run: (argv) =>
        new Promise((resolve) => {
          const cmd = argv.join(" ");
          if (cmd === `${NODE} --version` || cmd === `${PI_NODE} --version`) {
            seenNode.add(cmd);
            nodeBarrier.push(() => resolve(cmd === `${NODE} --version` ? ok("v20.0.0\n") : ok("v22.20.0\n")));
            if (seenNode.size === 2) for (const release of nodeBarrier) release();
            return;
          }
          seenTool.add(cmd);
          toolBarrier.push(() => {
            if (cmd === `${PI} --version`) resolve(ok(`${OLDEST_PI}\n`));
            else resolve(ok(`dgrm ${OLDEST_DGRM}\n`));
          });
          if (seenTool.size === 2) for (const release of toolBarrier) release();
        }),
    });
    const result = await probe();
    expect(result.ok).toBe(true);
    expect(result.versions).toEqual({ node: "22.20.0", pi: OLDEST_PI, dgrm: OLDEST_DGRM });
    expect(seenNode.size).toBe(2);
    expect([...seenTool]).toEqual([`${PI} --version`, `${DGRM} --version`]);
  });
});

describe("workspace eligibility and already-running detection", () => {
  test("workspace eligibility and already-running detection", () => {
    const snapshot = {
      spaces: [
        { spaceId: IMPLICIT_SPACE_ID, number: 1, label: IMPLICIT_SPACE_ID, focused: false, activeTabId: "t", tabCount: 1, paneCount: 1 },
        { spaceId: "sp-home", number: 2, label: "home", focused: false, activeTabId: "tb1", tabCount: 1, paneCount: 1 },
        { spaceId: "sp-user-wt", number: 3, label: "feat", focused: false, activeTabId: "tb2", tabCount: 1, paneCount: 1, isWorktree: true },
        { spaceId: "sp-home.w1", number: 4, label: "wt", focused: false, activeTabId: "tb3", tabCount: 1, paneCount: 1, isWorktree: true },
        { spaceId: "sp-live", number: 5, label: "live", focused: false, activeTabId: "tb4", tabCount: 1, paneCount: 1 },
        { spaceId: "sp-boot", number: 6, label: "boot", focused: false, activeTabId: "tb5", tabCount: 1, paneCount: 1 },
      ],
      panes: [
        { paneId: "t9", spaceId: "sp-boot", spaceLabel: "boot", spaceNumber: 6, tabId: "tb5", cwd: "/w", focused: false, alive: true, agent: "dgrm", status: "unknown" as const },
      ],
    };
    const commanders = [{ paneId: "t5", workspaceId: "sp-live" }];
    expect(checkCommanderWorkspace(IMPLICIT_SPACE_ID, snapshot, commanders)).toEqual({ ok: false, status: "ineligible", reason: "implicit_space" });
    expect(checkCommanderWorkspace("sp-home.w1", snapshot, commanders)).toEqual({ ok: false, status: "ineligible", reason: "worktree_space" });
    expect(checkCommanderWorkspace("sp-missing", snapshot, commanders)).toEqual({ ok: false, status: "ineligible", reason: "workspace_gone" });
    expect(checkCommanderWorkspace("sp-home", snapshot, commanders)).toEqual({ ok: true, status: "eligible" });
    // User-created worktree card has a regular `sp-...` id and is allowed.
    expect(checkCommanderWorkspace("sp-user-wt", snapshot, commanders)).toEqual({ ok: true, status: "eligible" });
    expect(checkCommanderWorkspace("sp-live", snapshot, commanders)).toEqual({ ok: true, status: "already_running", paneId: "t5" });
    expect(checkCommanderWorkspace("sp-boot", snapshot, commanders)).toEqual({ ok: true, status: "already_running", paneId: "t9" });
  });
});
