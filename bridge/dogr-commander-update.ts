// Looks for a newer `dgrm` and installs it with its own command, `dgrm update`, for the phone.
//
// This downloads and runs a program, so little of it can be chosen from outside: which `dgrm` runs is found here, its arguments are fixed,
// and the version a client names is only compared with what is installed afterwards. Nothing that is returned holds a path or a word that
// a program printed: only versions of the form X.Y.Z and words of this file.
// TEST:bridge/dogr-commander-update.test.ts
import { spawn } from "node:child_process";
import { readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { withinTime } from "./create-confirm.ts";
import { isVersion } from "./dogr-commander-ask.ts";
import {
  commanderDirs,
  commanderEnv,
  commanderNode,
  COMMANDER_PROBE_BUDGET_MS,
  defaultCommanderProbe,
  parseDgrmVersion,
  PROBE_TIMEOUT_MS,
  versionAtLeast,
  type CommanderDirs,
  type CommanderProbe,
  type CommanderToolDeps,
} from "./dogr-commander-start.ts";
import { HOST } from "./host.ts";
import { boundedRun, createLoginPath } from "./login-path.ts";
import { envGet, findIn, isExecutableFile } from "./tools.ts";

/** The list of all branches and tags, as git itself asks for it. `dgrm update` reads the same one (`REFS` in its src/update.ts). */
const REFS = "https://github.com/mithyer/dogr-pi-commander/info/refs?service=git-upload-pack";
/** curl reads it, as in `dgrm update`, so that both follow the same proxy settings. It stays on https and ends by itself. */
const CURL: readonly string[] = ["-fsSL", "--proto", "=https", "--max-time", "10", "--max-filesize", "4194304"];
/** When curl is killed if it does not end by itself, in milliseconds. */
const TAGS_TIMEOUT_MS = 12_000;
/** The tags are asked for at most this often, in milliseconds, also when they could not be read. */
export const TAGS_EVERY_MS = 10 * 60_000;
/** How long what was found on this computer counts, in milliseconds. */
export const LOOK_CACHE_MS = 10_000;
/** How long an installation may take, in milliseconds. It downloads packages. */
export const INSTALL_WITHIN_MS = 10 * 60_000;
/** How long an installation that took too long may tidy up before it is killed, in milliseconds. */
const GRACE_MS = 5_000;
/** How long the new `dgrm` may take to say its version, in milliseconds. */
const VERIFY_TIMEOUT_MS = 15_000;
/** What the link `dgrm` of install.sh leads to. `dgrm update` uses the same test: a clone is not updated from here. */
const INSTALLED_END = "/current/bin/dgrm.js";

/** What went wrong: `dgrm` is not at the version that was asked for afterwards, or the installation took too long. */
export type CommanderUpdateFailure = "install" | "timeout";

/** How it stands with `dgrm` on this computer, as a client gets it. */
export interface CommanderUpdateWire {
  /** The installed version; absent when there is none, or when it does not say its version. */
  readonly installed?: string;
  /** The newest published version; absent as long as it is not known. */
  readonly newest?: string;
  /** Whether it can be updated from here. */
  readonly updatable: boolean;
  readonly state: "idle" | "installing" | "failed";
  /** The version that was asked for; absent while `idle`. */
  readonly target?: string;
  /** Only with `failed`. */
  readonly failed?: CommanderUpdateFailure;
}

/** Runs the installation. It tells only whether it ended by itself. */
export type Installer = (argv: readonly string[], env: Record<string, string | undefined>, cwd: string, ms: number) => Promise<"ended" | "timeout">;

/** What tests put in place of this computer. */
export interface CommanderUpdateDeps extends Partial<CommanderToolDeps> {
  /** The probe for a start, whose cached result is over after an update. */
  readonly probe?: Pick<CommanderProbe, "forget">;
  readonly install?: Installer;
  readonly now?: () => number;
  readonly withinMs?: number;
  readonly log?: (line: string) => void;
}

/** The update of the one `dgrm` of this computer. */
export interface CommanderUpdater {
  /** Looks at what is installed and published. It never throws. */
  status(): Promise<CommanderUpdateWire>;
  /** What is known without looking. */
  known(): CommanderUpdateWire;
  /**
   * Begins an installation and does not wait for it. While one is under way nothing else begins.
   * @param target The version that has to be there afterwards.
   * @returns Whether this call began it, and how it stands; `null` when this `dgrm` is not updated from here.
   */
  start(target: string): Promise<{ readonly began: boolean; readonly status: CommanderUpdateWire } | null>;
  /** Ends when no installation is under way. */
  settled(): Promise<void>;
}

/**
 * Finds the newest version among the tags. Only `v1.2.3` counts, as for `dgrm update`, so a tag for a trial is never offered.
 * @param refs The list of branches and tags.
 * @returns The version without the `v`; `undefined` when there is none.
 */
// TEST:bridge/dogr-commander-update.test.ts[the newest tag]
export function newestTag(refs: string): string | undefined {
  let newest: string | undefined;
  for (const [, version] of refs.matchAll(/ refs\/tags\/v(\d+\.\d+\.\d+)(?:\^\{\})?$/gmu)) {
    if (isVersion(version) && (newest === undefined || !versionAtLeast(newest, version))) newest = version;
  }
  return newest;
}

/** Sends a signal to a program and everything it started. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // All of them are gone.
  }
}

/**
 * Runs the installation in a process group of its own: `dgrm` starts a shell and that one npm, and all of them have to end when it takes
 * too long. What they print goes nowhere. Nothing of it dies with this process, so a Collie that restarts cuts no installation in half.
 * @param argv The program and its arguments.
 * @param env Its environment.
 * @param cwd The folder it runs in.
 * @param ms How long it may take, in milliseconds.
 * @param grace How long it may tidy up after that, in milliseconds; only tests give another.
 * @returns Whether it ended by itself; also when it could not be started.
 */
// TEST:bridge/dogr-commander-update.test.ts[takes too long]
export async function runInstaller(argv: readonly string[], env: Record<string, string | undefined>, cwd: string, ms: number, grace = GRACE_MS): Promise<"ended" | "timeout"> {
  const [program = "", ...args] = argv;
  const child = spawn(program, args, { env, cwd, stdio: "ignore", detached: true });
  const ended = new Promise<"ended">((done) => {
    child.once("exit", () => done("ended"));
    child.once("error", () => done("ended"));
  });
  if ((await withinTime(ended, ms, {})) === "ended") return "ended";
  const { pid } = child;
  if (pid !== undefined) {
    signalGroup(pid, "SIGTERM");
    // The whole time, because the end of `dgrm` alone says nothing: its shell may still be busy.
    await Bun.sleep(grace);
    signalGroup(pid, "SIGKILL");
  }
  return "timeout";
}

/** Whether `dgrm` is the link that install.sh made. */
function isInstalledCopy(path: string): boolean {
  try {
    return resolve(dirname(path), readlinkSync(path)).endsWith(INSTALLED_END);
  } catch {
    return false;
  }
}

/**
 * Makes the updater of this computer.
 * @param deps Overrides for tests.
 * @returns The updater. Nothing runs before it is asked.
 */
// TEST:bridge/dogr-commander-update.test.ts
export function createCommanderUpdater(deps: CommanderUpdateDeps = {}): CommanderUpdater {
  const env = deps.env ?? process.env;
  const host = deps.host ?? HOST;
  const home = deps.home ?? envGet(env, "HOME", host) ?? homedir();
  const { run = boundedRun, isExecutable = isExecutableFile, loginPath = createLoginPath({ env, host }) } = deps;
  const tools: CommanderToolDeps = { env, host, home, loginPath, isExecutable, run };
  const { install = runInstaller, now = Date.now, withinMs = INSTALL_WITHIN_MS, log = (line: string) => console.log(line), probe } = deps;

  let installed: string | undefined;
  let newest: string | undefined;
  let updatable = false;
  /** What is under way, or went wrong the last time. */
  let job: { readonly target: string; readonly failed?: CommanderUpdateFailure } | null = null;
  let running: Promise<void> | null = null;
  let looking: Promise<void> | null = null;
  let lookedAt = -Infinity;
  /** Counts the begins and ends of installations. What was seen before one is no news after it. */
  let era = 0;
  let asking: Promise<void> | null = null;
  let askedAt = -Infinity;

  const known = (): CommanderUpdateWire => {
    const versions = { ...(installed === undefined ? null : { installed }), ...(newest === undefined ? null : { newest }), updatable };
    if (job === null) return { ...versions, state: "idle" };
    const { target, failed } = job;
    return failed === undefined ? { ...versions, state: "installing", target } : { ...versions, state: "failed", target, failed };
  };

  const versionOf = async (dgrm: string, runEnv: Record<string, string | undefined>, ms: number): Promise<string | undefined> => {
    const done = await run([dgrm, "--version"], runEnv, ms);
    const version = done?.code === 0 ? parseDgrmVersion(done.out) : undefined;
    return isVersion(version) ? version : undefined;
  };

  const readTags = async (curl: string, runEnv: Record<string, string | undefined>): Promise<void> => {
    try {
      const done = await run([curl, ...CURL, REFS], runEnv, TAGS_TIMEOUT_MS);
      if (done?.code === 0) newest = newestTag(done.out) ?? newest;
    } finally {
      asking = null;
    }
  };

  /** Asks for the tags unless that was done a short time ago. What was known stays when they cannot be read. */
  const askTags = (dirs: CommanderDirs, runEnv: Record<string, string | undefined>): void => {
    if (asking !== null || now() - askedAt < TAGS_EVERY_MS) return;
    const curl = findIn("curl", dirs.allDirs, isExecutable, dirs.exts);
    if (curl === null) return;
    askedAt = now();
    asking = readTags(curl, runEnv).catch(() => undefined);
  };

  const look = async (): Promise<void> => {
    const begun = era;
    const dirs = await commanderDirs(tools);
    const { dgrmPath } = dirs;
    if (dgrmPath === null) {
      if (begun !== era) return;
      installed = undefined;
      updatable = false;
      lookedAt = now();
      return;
    }
    updatable = isInstalledCopy(dgrmPath);
    const runEnv = commanderEnv(tools, dirs, await commanderNode(tools, dirs, PROBE_TIMEOUT_MS), [dgrmPath]);
    // Beside the version, so that both together fit into the time of one probe. A `dgrm` that is not updated from here needs no tags.
    if (updatable) askTags(dirs, runEnv);
    const tags = asking === null ? undefined : withinTime(asking, PROBE_TIMEOUT_MS, {});
    const version = await versionOf(dgrmPath, runEnv, PROBE_TIMEOUT_MS);
    await tags;
    // An installation that began meanwhile says itself what is there in the end.
    if (begun !== era) return;
    lookedAt = now();
    installed = version;
    // Somebody may have installed it at the computer.
    if (job !== null && versionAtLeast(version, job.target)) job = null;
  };

  /** Installs and compares. Only the version that is there in the end counts, not what the program says of itself. */
  const carryOut = async (dirs: CommanderDirs, dgrm: string, target: string): Promise<void> => {
    const runEnv = commanderEnv(tools, dirs, await commanderNode(tools, dirs, PROBE_TIMEOUT_MS), [dgrm]);
    let version = await versionOf(dgrm, runEnv, PROBE_TIMEOUT_MS);
    let end: "ended" | "timeout" = "ended";
    if (!versionAtLeast(version, target)) {
      end = await install([dgrm, "update"], runEnv, home, withinMs);
      version = await versionOf(dgrm, runEnv, VERIFY_TIMEOUT_MS);
    }
    installed = version ?? installed;
    if (versionAtLeast(version, target)) {
      job = null;
      log(`[commander] dgrm ${target} was asked for, ${version} is installed`);
      return;
    }
    const failed = end === "timeout" ? "timeout" : "install";
    job = { target, failed };
    log(`[commander] dgrm ${target} was not installed (${failed})`);
  };

  return {
    known,
    async status() {
      if (running === null && now() - lookedAt >= LOOK_CACHE_MS) {
        looking ??= look()
          .catch(() => undefined)
          .finally(() => {
            looking = null;
          });
        await looking;
      }
      return known();
    },
    async start(target) {
      if (running !== null) return { began: false, status: known() };
      const dirs = await commanderDirs(tools);
      const { dgrmPath } = dirs;
      // Another request may have been faster.
      if (running !== null) return { began: false, status: known() };
      if (dgrmPath === null || !isInstalledCopy(dgrmPath)) return null;
      updatable = true;
      job = { target };
      era += 1;
      running = carryOut(dirs, dgrmPath, target)
        .catch(() => {
          job = { target, failed: "install" };
        })
        .finally(() => {
          running = null;
          era += 1;
          lookedAt = -Infinity;
          probe?.forget?.();
        });
      return { began: true, status: known() };
    },
    async settled() {
      await running;
    },
  };
}

/** The longest {@link CommanderUpdater.status} takes: as long as one probe for a start. */
export const COMMANDER_UPDATE_LOOK_BUDGET_MS = COMMANDER_PROBE_BUDGET_MS;

/** The updater of this process, used by the stamped route. */
export const defaultCommanderUpdater: CommanderUpdater = createCommanderUpdater({ probe: defaultCommanderProbe });
