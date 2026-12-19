import { describe, expect, test } from "bun:test";

import { hostFor } from "../bridge/host.ts";
import { healthBody } from "../bridge/server.ts";
import { parseUpdateRun } from "../bridge/update-run.ts";
import type { InstanceFolder } from "./context.ts";
import {
  type DogrSiblingSeam,
  type FollowArgs,
  OWN_SERVICE_VARS,
  pinnedVersionsIn,
  restartBehindSiblings,
  siblingPins,
  siblingRestartEnv,
} from "./dogr-siblings.ts";
import { fakeExec, fakeFiles, STATE } from "./fakes.ts";
import type { SnapshotRead } from "./history.ts";
import { EXIT } from "./io.ts";
import { isInstallBinary, type SiblingContext, type SiblingDeps } from "./sibling-bridges.ts";
import { agentFilePath, launchAgentPlist, type ServiceSpec } from "./unit.ts";
import { BINARY_APPLY, binaryHarness, INST as RIG_INST, NEW, runner } from "./update.rig.ts";

// The other instances of one install follow an update (a Dogr addition, `cli/dogr-siblings.ts`):
// rule A keeps the version folders their definitions name, rule B restarts the ones left behind.
// Measured case (2026-12-19): `collie` (herdr-core) and `collie-dgrn` (dogr-backend) on one Mac, the
// second pinned to a version folder the first one's update had swept.

const HOME = "/Users/op";
const CFG = `${HOME}/.config/herdr/plugins/config`;
const INST = `${HOME}/.local/share/collie`;
const VERSIONS = `${INST}/versions`;
/** The Dogr stable copy both launch agents run (`cli/stable-runner.ts`). */
const RUNNER = `${INST}/runner/bin/collie`;
const LEAD_DIR = `${CFG}/herdr.collie`;
const DGRN_DIR = `${CFG}/herdr.collie-dgrn`;

/** A launch agent exactly as Collie writes it for a Dogr binary install: the runner, the version folder as root. */
const agent = (instance: string, root: string, binary = RUNNER): string => {
  const spec: ServiceSpec = {
    root,
    instance,
    binary,
    configDir: instance === "collie" ? LEAD_DIR : DGRN_DIR,
    socket: `${HOME}/.config/herdr/herdr.sock`,
    port: instance === "collie" ? 8787 : 8788,
    tailscaleHosts: "",
    core: null,
  };
  return launchAgentPlist(spec);
};

/** A sibling as `loadContext` resolves it. */
const ctxOf = (instance: string, configDir: string, port: number): SiblingContext => ({
  instance,
  configDir,
  home: HOME,
  root: `${VERSIONS}/1.1.0`,
  env: {},
  port,
  stateDir: `${HOME}/.local/state/${instance}`,
});
const LEAD = ctxOf("collie", LEAD_DIR, 8787);
const DGRN = ctxOf("collie-dgrn", DGRN_DIR, 8788);

/** The two config folders, each with its `.env`, and whatever service definitions a case puts beside them. */
const machine = (definitions: Record<string, string>) =>
  fakeFiles({
    [`${LEAD_DIR}/.env`]: "COLLIE_PUBLIC_HOSTS=example.invalid\nHOME=/Users/op\n",
    [`${DGRN_DIR}/.env`]: "COLLIE_INSTANCE=dgrn\nCOLLIE_PORT=8788\nCOLLIE_MUX=dogr-backend\n",
    ...definitions,
  });

/** The sibling seams of the lead on a launchd Mac; `health` answers per port, a port with no entry is silent. */
function depsOf(files: ReturnType<typeof fakeFiles>, opts: { health?: Record<number, string>; exec?: ReturnType<typeof fakeExec> } = {}) {
  const exec = opts.exec ?? fakeExec();
  const deps: SiblingDeps = {
    ctx: { home: HOME, configDir: LEAD_DIR, env: { COLLIE_SUPERVISOR: "launchd" } },
    files,
    exec,
    host: hostFor("darwin"),
    load: (folder: InstanceFolder) => ({ collie: LEAD, "collie-dgrn": DGRN })[folder.name] ?? null,
    health: (sibling: SiblingContext): Promise<SnapshotRead> => {
      const version = opts.health?.[sibling.port];
      return Promise.resolve(version === undefined ? { kind: "silent" } : { kind: "body", text: JSON.stringify(healthBody(version, "solo")) });
    },
  };
  return { deps, exec };
}

/** The update to 1.1.0 the lead just finished. */
const FOLLOW: FollowArgs = {
  installRoot: INST,
  versionsDir: VERSIONS,
  binary: `${INST}/current/bin/collie`,
  targetDir: "1.1.0",
  version: "1.1.0",
  audience: { terminal: false },
};

const LEAD_AGENT = agentFilePath(HOME, "collie");
const DGRN_AGENT = agentFilePath(HOME, "collie-dgrn");
const RESTART = `${INST}$ ${INST}/current/bin/collie restart`;

describe("pinnedVersionsIn reads the version folders a definition names", () => {
  test("a Dogr launch agent pins its root folder (the runner is not a version folder)", () => {
    expect(pinnedVersionsIn(agent("collie-dgrn", `${VERSIONS}/1.33.1-dogr.34`), VERSIONS)).toEqual(["1.33.1-dogr.34"]);
  });

  test("a systemd unit pins through ExecStart and the environment, each folder once", () => {
    const unit = `[Service]\nExecStart=${VERSIONS}/1.0.0/bin/collie _exec-bridge\nEnvironment=COLLIE_PLUGIN_ROOT=${VERSIONS}/1.0.0\nWorkingDirectory=${VERSIONS}/1.0.0\n`;
    expect(pinnedVersionsIn(unit, `${VERSIONS}/`)).toEqual(["1.0.0"]);
  });

  test("another install that merely shares a suffix or a prefix pins nothing here", () => {
    expect(pinnedVersionsIn(`ExecStart=/x${VERSIONS}/9.9.9/bin/collie`, VERSIONS)).toEqual([]);
    expect(pinnedVersionsIn(`ExecStart=${VERSIONS}-old/9.9.9/bin/collie`, VERSIONS)).toEqual([]);
    expect(pinnedVersionsIn(`ExecStart=${INST}/current/bin/collie`, VERSIONS)).toEqual([]);
  });

  test("a plist's escaped spelling of the folder counts too", () => {
    expect(pinnedVersionsIn("<string>/a&amp;b/versions/2.0.0</string>", "/a&b/versions")).toEqual(["2.0.0"]);
  });
});

describe("the Dogr runner is this install's binary", () => {
  test("isInstallBinary accepts `<root>/runner/bin/collie` and nothing beside it", () => {
    const mac = hostFor("darwin");
    expect(isInstallBinary(RUNNER, INST, mac)).toBe(true);
    expect(isInstallBinary(`${INST}/runner/bin/other`, INST, mac)).toBe(false);
    expect(isInstallBinary(`${INST}/runner/x/bin/collie`, INST, mac)).toBe(false);
  });
});

describe("rule A: siblingPins", () => {
  test("names the folders the OTHER instances' agents pin, never this instance's own", () => {
    const files = machine({ [LEAD_AGENT]: agent("collie", `${VERSIONS}/0.9.0`), [DGRN_AGENT]: agent("collie-dgrn", `${VERSIONS}/1.0.0`) });
    expect([...siblingPins(depsOf(files).deps, VERSIONS)]).toEqual(["1.0.0"]);
  });

  test("a sibling with no definition on disk pins nothing", () => {
    expect([...siblingPins(depsOf(machine({})).deps, VERSIONS)]).toEqual([]);
  });
});

describe("rule B: restartBehindSiblings", () => {
  test("a sibling pinned to an older folder is restarted through the new binary, in its own lane", async () => {
    const { deps, exec } = depsOf(machine({ [DGRN_AGENT]: agent("collie-dgrn", `${VERSIONS}/1.0.0`) }));
    const done = await restartBehindSiblings(deps, FOLLOW);
    expect(exec.calls).toContain(RESTART);
    expect(done).toEqual({ lines: ["restarted the instance collie-dgrn of this install onto 1.1.0."], tried: ["collie-dgrn"] });
    // Its own lane, none of this instance's own settings, and never this instance's root (#283).
    const env = exec.overrides.find((o) => o.call === RESTART)?.env ?? {};
    expect(env.COLLIE_INSTANCE).toBe("dgrn");
    for (const name of OWN_SERVICE_VARS) expect(env[name]).toBeNull();
    expect(env.COLLIE_PUBLIC_HOSTS).toBeNull();
    expect("HOME" in env).toBe(false);
  });

  test("a sibling on the new folder, or on a newer one, is left alone", async () => {
    for (const root of [`${VERSIONS}/1.1.0`, `${VERSIONS}/1.2.0`]) {
      const { deps, exec } = depsOf(machine({ [DGRN_AGENT]: agent("collie-dgrn", root) }));
      expect(await restartBehindSiblings(deps, FOLLOW)).toEqual({ lines: [], tried: [] });
      expect(exec.calls).not.toContain(RESTART);
    }
  });

  test("a sibling of another install, or with no definition (stopped), is never restarted", async () => {
    for (const files of [machine({ [DGRN_AGENT]: agent("collie-dgrn", "/opt/other/versions/1.0.0", "/opt/other/versions/1.0.0/bin/collie") }), machine({})]) {
      const { deps, exec } = depsOf(files, { health: { 8788: "1.0.0" } });
      expect(await restartBehindSiblings(deps, FOLLOW)).toEqual({ lines: [], tried: [] });
      expect(exec.calls).not.toContain(RESTART);
    }
  });

  test("with no pin, the sibling's own bridge decides: an older build it says it runs is restarted", async () => {
    const files = machine({ [DGRN_AGENT]: agent("collie-dgrn", INST, `${INST}/bin/collie`) });
    const behind = depsOf(files, { health: { 8788: "1.0.0" } });
    expect((await restartBehindSiblings(behind.deps, FOLLOW)).tried).toEqual(["collie-dgrn"]);
    const current = depsOf(files, { health: { 8788: "1.1.0" } });
    expect((await restartBehindSiblings(current.deps, FOLLOW)).tried).toEqual([]);
  });

  test("a restart that fails is one note with the line that restarts it by hand", async () => {
    const exec = fakeExec({ answers: [[RESTART, { code: 1 }]] });
    const { deps } = depsOf(machine({ [DGRN_AGENT]: agent("collie-dgrn", `${VERSIONS}/1.0.0`) }), { exec });
    const done = await restartBehindSiblings(deps, FOLLOW);
    expect(done.tried).toEqual(["collie-dgrn"]);
    expect(done.lines).toHaveLength(1);
    expect(done.lines[0]).toStartWith("note: the instance collie-dgrn of this install could not be restarted onto 1.1.0 (exit 1). Restart it: ");
    expect(done.lines[0]).toContain("restart");
  });
});

describe("siblingRestartEnv", () => {
  test("removes this instance's Collie and Herdr settings and its service values, keeps the rest, names the lane", () => {
    const env = siblingRestartEnv("COLLIE_PUBLIC_HOSTS=a\nHERDR_X=1\nHOME=/scratch\nGH_TOKEN=placeholder\n", "dgrn");
    expect(env.COLLIE_PUBLIC_HOSTS).toBeNull();
    expect(env.HERDR_X).toBeNull();
    expect("HOME" in env).toBe(false);
    expect("GH_TOKEN" in env).toBe(false);
    for (const name of OWN_SERVICE_VARS) expect(env[name]).toBeNull();
    expect(env.COLLIE_INSTANCE).toBe("dgrn");
    // The folder a plain run finds has no lane: the variable is removed, not set.
    expect(siblingRestartEnv(null, null).COLLIE_INSTANCE).toBeNull();
  });
});

describe("the update runner asks the seam (rig of `cli/update.rig.ts`)", () => {
  /** A fake seam: the pins it answers, and every follow it was asked for. */
  const seamOf = (pins: () => ReadonlySet<string>, lines: string[] = []) => {
    const asked: FollowArgs[] = [];
    const seam: DogrSiblingSeam = {
      pins: () => Promise.resolve().then(pins),
      follow: (a) => {
        asked.push(a);
        return Promise.resolve({ lines, tried: ["collie-dgrn"] });
      },
    };
    return { seam, asked };
  };
  const trashed = (ops: readonly string[], v: string) => ops.join("\n").includes(`${RIG_INST}/.trash/${v}.`);

  test("rule A: a folder a sibling pins survives the sweep that would remove it", async () => {
    const { seam } = seamOf(() => new Set(["0.9.0"]));
    const h = binaryHarness({ others: ["0.9.0", "0.8.0"] });
    h.deps.dogrSiblings = seam;
    expect(await runner(h, BINARY_APPLY)).toBe(EXIT.OK);
    expect(trashed(h.files.ops, "0.9.0")).toBe(false);
    expect(trashed(h.files.ops, "0.8.0")).toBe(true);
  });

  test("rule A: pins that cannot be read sweep nothing at all", async () => {
    const { seam } = seamOf(() => {
      throw new Error("unreadable");
    });
    const h = binaryHarness({ others: ["0.9.0"] });
    h.deps.dogrSiblings = seam;
    expect(await runner(h, BINARY_APPLY)).toBe(EXIT.OK);
    expect(trashed(h.files.ops, "0.9.0")).toBe(false);
  });

  test("rule B: after a good update the seam is asked once, and its lines reach the terminal and the record", async () => {
    const line = `restarted the instance collie-dgrn of this install onto ${NEW}.`;
    const { seam, asked } = seamOf(() => new Set(), [line]);
    const h = binaryHarness({ others: ["0.9.0"] });
    h.deps.dogrSiblings = seam;
    expect(await runner(h, BINARY_APPLY)).toBe(EXIT.OK);
    expect(asked).toEqual([
      {
        installRoot: RIG_INST,
        versionsDir: `${RIG_INST}/versions`,
        binary: `${RIG_INST}/current/bin/collie`,
        targetDir: NEW,
        version: NEW,
        // The detached runner's lines are read in the run's record (the phone), not at a terminal.
        audience: { terminal: false },
      },
    ]);
    expect(h.io.stdout).toContain(line);
    expect(parseUpdateRun(h.files.read(`${STATE}/update.json`) ?? "")?.logTail).toContain(line);
  });

  test("rule B: a rollback, and an update that fails its health check, restart no sibling", async () => {
    const rollback = seamOf(() => new Set());
    const back = binaryHarness({ others: ["0.9.0"], health: [{ version: "0.9.0" }] });
    back.deps.dogrSiblings = rollback.seam;
    expect(await runner(back, { ...BINARY_APPLY, to: "0.9.0", version: "0.9.0", rollback: true })).toBe(EXIT.OK);
    expect(rollback.asked).toEqual([]);

    const failed = seamOf(() => new Set());
    const sick = binaryHarness({ others: ["0.9.0"], env: { COLLIE_UPDATE_HEALTH_TIMEOUT_MS: "2000" }, health: [{ version: "1.0.0" }] });
    sick.deps.dogrSiblings = failed.seam;
    expect(await runner(sick, BINARY_APPLY)).toBe(EXIT.FAIL);
    expect(failed.asked).toEqual([]);
  });
});
