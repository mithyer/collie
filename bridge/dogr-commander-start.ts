// Readiness check, workspace eligibility and capability helper for starting a commander (`dgrm`) from a phone.
// Upstream files stay untouched: scripts/dogr-commander-stamp.ts wires this into bridge/server.ts and bridge/crew/forward.ts.
//
// Nothing this module returns for HTTP ever contains local paths, stderr output or environment values: only enum status/reason codes,
// missing prerequisite names and validated semver strings. The server-side `startCommand` stays inside the bridge process.
// TEST:bridge/dogr-commander-start.test.ts
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { DOGR_COMMANDER_AGENT } from "./dogr-commander-agent.ts";
import type { CommanderPane } from "./dogr-commander.ts";
import { dogrWorkspaceRPC, type WorkspaceHost } from "./dogr-workspaces-rpc.ts";
import { HOST, type Host } from "./host.ts";
import { boundedRun, createLoginPath, LOGIN_PATH_TIMEOUT_MS, type BoundedRun, type LoginPath } from "./login-path.ts";
import { IMPLICIT_SPACE_ID } from "./mux/herdr-core/layout.ts";
import type { MuxAdapter, MuxSnapshot } from "./mux/types.ts";
import { envGet, envKey, findIn, isExecutableFile, searchDirs, toolExts } from "./tools.ts";
import type { MuxConfig } from "./types.ts";

/** Oldest `dgrm` accepted when starting from the phone (matches Dogr Desktop's `DGRM_OLDEST`). */
export const OLDEST_DGRM = "0.9.9";
/** Oldest Node.js supported by `dgrm` (`package.json` `engines.node`). */
export const OLDEST_NODE = "22.19.0";
/** Oldest `pi` supported by `dgrm` (`src/launch.ts` `OLDEST_PI`). */
export const OLDEST_PI = "1.11.0";
/** How long a ready probe result is cached. */
export const PROBE_CACHE_MS = 60_000;
/** How long a failed probe result is cached, so a freshly installed tool shows up promptly without hammering checks. */
export const PROBE_FAIL_CACHE_MS = 10_000;
/**
 * Hard timeout for each prerequisite subprocess. Only `--version` is ever run: since dgrm 0.9.51 `dgrm --check` loads its extensions in
 * two real pi and may take 20 s, so a healthy computer could look broken. What it alone would notice (missing packages of dgrm) dgrm
 * says in its own pane once it is started.
 */
export const PROBE_TIMEOUT_MS = 4_000;
/**
 * Worst-case budget for one uncached probe: login shell PATH plus parallel node versions plus parallel pi/dgrm versions.
 * Total: 3 s + 4 s + 4 s = 11 s (8 s once the login shell PATH is cached).
 */
export const COMMANDER_PROBE_BUDGET_MS = LOGIN_PATH_TIMEOUT_MS + 2 * PROBE_TIMEOUT_MS;
/** Hard deadline for the member's `GET /api/dogr/commander/start` handler, strictly above {@link COMMANDER_PROBE_BUDGET_MS}. */
export const COMMANDER_START_READ_DEADLINE_MS = 12_000;
/**
 * Lead-side budget for forwarded `GET /api/dogr/commander/start`: strictly above {@link COMMANDER_START_READ_DEADLINE_MS}
 * (12 s) and strictly below the app's 15 s baseline GET timeout so the lead always answers first.
 */
export const COMMANDER_START_READ_BUDGET_MS = 14_000;
/** `Bun.serve` per-request idle timeout (seconds) for `GET /api/dogr/commander/start` (Bun defaults to 10 s). */
export const COMMANDER_START_READ_ROUTE_BUDGET_S = 20;
/**
 * `Bun.serve` per-request idle timeout (seconds) for `POST /api/dogr/commander/start` (Bun defaults to 10 s).
 * Strictly above the member's 15 s deadline, the lead's 18 s create budget and the app's 25 s start timeout.
 */
export const COMMANDER_START_POST_ROUTE_BUDGET_S = 30;

/** Space id shape of a commander's own linked worktree (`<home>.w<N>`, dogr-pi-commander's `src/world.ts`). */
const COMMANDER_WORKTREE_SPACE = /^.+\.w\d+$/u;
/** Canonical `X.Y.Z` semver token. */
const SEMVER = /(\d+)\.(\d+)\.(\d+)/u;
/** Output of `dgrm --version` (`bin/dgrm.js`). */
const DGRM_VERSION_LINE = /^dgrm\s+(\d+\.\d+\.\d+)/mu;
/** Fixed safe directories mapped to shell expressions without interpolating arbitrary paths. */
const SYSTEM_DIRS: ReadonlySet<string> = new Set([
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/local/sbin",
  "/usr/sbin",
  "/sbin",
]);

/** One program required on the computer before starting `dgrm`. */
export type CommanderPrerequisite = "dgrm" | "node" | "pi" | "dgrs";

/** Why a workspace cannot start a commander. */
export type CommanderIneligibleReason = "implicit_space" | "worktree_space" | "workspace_gone";

/** Why the toolchain cannot start a commander right now. */
export type CommanderToolchainReason = "missing" | "dgrm_too_old" | "pi_too_old" | "node_too_old" | "check_failed";

/** Validated semver strings from the prerequisite checks. */
export interface CommanderVersions {
  readonly dgrm?: string;
  readonly node?: string;
  readonly pi?: string;
}

/** Result of probing the local toolchain. `startCommand` is strictly server-side and never sent over HTTP. */
export interface CommanderToolchain {
  readonly ok: boolean;
  readonly reason?: CommanderToolchainReason;
  readonly missing: readonly CommanderPrerequisite[];
  readonly versions: CommanderVersions;
  readonly startCommand?: string;
}

/** Wire-safe readiness verdict without any local path, stderr or env value. */
export type CommanderStartReadinessWire =
  | { readonly ok: true; readonly status: "ready"; readonly versions: CommanderVersions }
  | { readonly ok: true; readonly status: "already_running"; readonly paneId: string }
  | { readonly ok: false; readonly status: "ineligible"; readonly reason: CommanderIneligibleReason }
  | {
      readonly ok: false;
      readonly status: CommanderToolchainReason;
      readonly missing: readonly CommanderPrerequisite[];
      readonly versions: CommanderVersions;
    };

/** Result of checking workspace eligibility and existing commanders. */
export type CommanderWorkspaceCheck =
  | { readonly ok: true; readonly status: "eligible" }
  | { readonly ok: true; readonly status: "already_running"; readonly paneId: string }
  | { readonly ok: false; readonly status: "ineligible"; readonly reason: CommanderIneligibleReason };

/** Injectable dependencies for probing the toolchain in tests without spawning real binaries. */
export interface CommanderProbeDeps {
  readonly env?: Record<string, string | undefined>;
  readonly home?: string;
  readonly host?: Host;
  readonly loginPath?: LoginPath;
  readonly isExecutable?: (path: string) => boolean;
  readonly run?: (argv: readonly string[], env: Record<string, string | undefined>, ms: number) => Promise<BoundedRun | null>;
  readonly now?: () => number;
  readonly cacheMs?: number;
  readonly failCacheMs?: number;
  readonly timeoutMs?: number;
}

/** Cached toolchain probe function. */
export interface CommanderProbe {
  (): Promise<CommanderToolchain>;
  /** Drops what is cached, also the result of a probe that is still running, because `dgrm` was replaced meanwhile. */
  readonly forget?: () => void;
}

/** What the search for the programs needs, all of it replaceable in tests. */
export type CommanderToolDeps = Required<Pick<CommanderProbeDeps, "env" | "home" | "host" | "loginPath" | "isExecutable" | "run">>;

/** Where the programs are looked for. Strictly server-side: these are local paths. */
export interface CommanderDirs {
  /** The PATH of the login shell. */
  readonly loginPath: string | undefined;
  readonly loginEntries: ReadonlySet<string>;
  readonly customXdgDataHome: boolean;
  /** The folder of the Node.js that pi's installer brings. */
  readonly piNodeDir: string;
  /** Without {@link piNodeDir}. */
  readonly baseDirs: string[];
  readonly allDirs: string[];
  readonly exts: string[];
  /** `dgrm` as it is found there, with no link resolved; `null` when there is none. */
  readonly dgrmPath: string | null;
}

/** Which Node.js runs the programs. */
export interface CommanderNode {
  /** Whether there is none at all. */
  readonly missing: boolean;
  /** One that is new enough; `null` when there is none. */
  readonly path: string | null;
  /** Its version, or the one that was found instead. */
  readonly version?: string;
  /** Whether the one of pi's installer was chosen. It has to come first then, because any other that is found is not usable. */
  readonly needsPiNode: boolean;
  /** Whether one that is there did not tell its version. */
  readonly failed: boolean;
}

/**
 * Tells whether an adapter can host and start a commander from the phone, strictly from capabilities and the Dogr workspace transport.
 * @param host The adapter or publication object.
 * @param supports The adapter's declared capability flags.
 * @returns True only when the Dogr RPC transport is present and `createTab`, `typeText` and `sendKeys` are all declared true.
 */
// TEST:bridge/dogr-commander-start.test.ts[capability flag depends only on transport and capabilities]
export function supportsCommanderStart(host: WorkspaceHost, supports: MuxConfig["capabilities"]): boolean {
  return (
    dogrWorkspaceRPC(host) !== null &&
    supports.createTab === true &&
    supports.typeText === true &&
    supports.sendKeys === true
  );
}

/**
 * Adds the Dogr-only `dogrCommander` and `dogrCommanderUpdate` capability flags without branching on a multiplexer name.
 * @param capabilities The adapter's declared capability flags.
 * @param host The adapter or publication object (carrying `dogrWorkspaceCall` when supported).
 * @returns A copy of `capabilities` with `dogrCommander` set, and with `dogrCommanderUpdate`, which needs only the Dogr transport: looking
 *   for a newer `dgrm` and installing it opens no tab and types nothing.
 */
// TEST:bridge/dogr-commander-start.test.ts[capability flag depends only on transport and capabilities]
export function withCommanderCapability(capabilities: MuxConfig["capabilities"], host: WorkspaceHost): MuxConfig["capabilities"] {
  const supported = supportsCommanderStart(host, capabilities);
  // SAFETY: upstream's MuxCapability union omits Dogr-only keys; crew `parseMuxReport` and clients keep extra booleans.
  return { ...capabilities, dogrCommander: supported, dogrCommanderUpdate: dogrWorkspaceRPC(host) !== null } as MuxConfig["capabilities"];
}

/**
 * Checks whether an adapter supports the commander start route.
 * @param adapter The resolved session adapter.
 * @returns True when both the Dogr RPC transport and required capabilities are present.
 */
export function adapterSupportsCommanderStart(adapter: Pick<MuxAdapter, "capabilities"> & WorkspaceHost): boolean {
  return supportsCommanderStart(adapter, adapter.capabilities.supports);
}

/**
 * Extracts a canonical `X.Y.Z` version string from command output.
 * @param raw Output text to scan.
 * @returns The matched `X.Y.Z` string, or undefined when none is present.
 */
export function parseSemver(raw: string): string | undefined {
  return SEMVER.exec(raw)?.[0];
}

/**
 * Checks whether `have` is at least `need` using numeric major/minor/patch comparison.
 * @param have Installed version string.
 * @param need Minimum required version string.
 * @returns True when both parse and `have >= need`.
 */
// TEST:bridge/dogr-commander-start.test.ts[semver comparison]
export function versionAtLeast(have: string | undefined, need: string): boolean {
  const left = have === undefined ? undefined : parseSemver(have);
  const right = parseSemver(need);
  if (left === undefined || right === undefined) return false;
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return true;
}

/** Parses `pi --version` by taking the last non-empty line, matching `commander-setup.sh`. */
function parsePiVersion(out: string): string | undefined {
  const lines = out.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "");
  const last = lines.at(-1);
  return last === undefined ? undefined : parseSemver(last);
}

/** Parses `dgrm --version` (`dgrm X.Y.Z`). */
export function parseDgrmVersion(out: string): string | undefined {
  return DGRM_VERSION_LINE.exec(out)?.[1];
}

/** Removes duplicate strings while keeping first-seen order. */
function unique(items: readonly string[]): string[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item)) return false;
    seen.add(item);
    return true;
  });
}

/** Returns the directory holding a file path. */
function dirOf(path: string): string {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return slash > 0 ? path.slice(0, slash) : slash === 0 ? "/" : "";
}

/** Maps a fallback directory to a safe shell expression, or null when it is not on the fixed allowlist. */
function safeDirExpr(dir: string, home: string): string | null {
  if (dir === join(home, ".local", "bin")) return "$HOME/.local/bin";
  if (dir === join(home, ".bun", "bin")) return "$HOME/.bun/bin";
  if (dir === join(home, ".cargo", "bin")) return "$HOME/.cargo/bin";
  if (dir === join(home, ".minimax-code", "bin")) return "$HOME/.minimax-code/bin";
  if (SYSTEM_DIRS.has(dir)) return dir;
  return null;
}

/** Builds a copy of `env` whose `PATH` is these folders in this order (case-preserving key on Windows). */
function envWithDirs(
  env: Record<string, string | undefined>,
  host: Host,
  prepend: readonly string[],
  base: readonly string[],
  append: readonly string[],
): Record<string, string | undefined> {
  const merged = unique([...prepend, ...base, ...append]).join(host.path.delimiter);
  const key = envKey(env, "PATH", host);
  return { ...env, [key]: merged };
}

/** Builds the safe shell command typed into a newly opened shell tab; never embeds arbitrary env or fs paths. */
function buildStartCommand(opts: {
  needsPiNode: boolean;
  customXdgDataHome: boolean;
  extraDirs: readonly string[];
  home: string;
  shell: string | undefined;
}): string {
  const isFish = opts.shell !== undefined && basename(opts.shell) === "fish";
  const prepend: string[] = [];
  if (opts.needsPiNode) {
    prepend.push(opts.customXdgDataHome ? "${XDG_DATA_HOME:-$HOME/.local/share}/pi-node/current/bin" : "$HOME/.local/share/pi-node/current/bin");
  }
  const append = unique(opts.extraDirs.flatMap((dir) => safeDirExpr(dir, opts.home) ?? []));
  if (prepend.length === 0 && append.length === 0) return DOGR_COMMANDER_AGENT;
  const pathValue = [...prepend, "$PATH", ...append].join(":");
  // In fish, `$PATH` is a list and `${VAR:-default}` is invalid syntax, so delegate to POSIX `sh`.
  if (isFish) return `sh -c 'PATH="${pathValue}" exec ${DOGR_COMMANDER_AGENT}'`;
  return `env PATH="${pathValue}" ${DOGR_COMMANDER_AGENT}`;
}

/** Resolves `DOGR_PI` or `pi` without leaking its path. */
function findPi(
  env: Record<string, string | undefined>,
  host: Host,
  dirs: string[],
  exts: string[],
  isExecutable: (path: string) => boolean,
): string | null {
  const override = envGet(env, "DOGR_PI", host)?.trim();
  if (override !== undefined && override !== "") {
    if (override.includes("/") || override.includes("\\")) return isExecutable(override) ? override : null;
    return findIn(override, dirs, isExecutable, exts);
  }
  return findIn("pi", dirs, isExecutable, exts);
}

/** Checks whether `dgrs` is available via `DOGR_DGRS`, search dirs or Dogr Desktop's macOS bundle folder. */
function hasDgrs(
  env: Record<string, string | undefined>,
  home: string,
  host: Host,
  dirs: string[],
  exts: string[],
  isExecutable: (path: string) => boolean,
): boolean {
  const override = envGet(env, "DOGR_DGRS", host)?.trim();
  if (override !== undefined && override !== "") return isExecutable(override);
  if (findIn("dgrs", dirs, isExecutable, exts) !== null) return true;
  return isExecutable(join(home, "Library", "Application Support", "dev.dogr.desktop", "bin", "dgrs"));
}

/**
 * Finds the folders with the programs, and `dgrm` in them. Shared with the update (bridge/dogr-commander-update.ts), so that both mean
 * the same `dgrm`.
 * @param deps Environment, login shell and file check.
 * @returns The folders, in the order they are searched.
 */
export async function commanderDirs({ env, home, host, loginPath: ask, isExecutable }: CommanderToolDeps): Promise<CommanderDirs> {
  const loginPath = await ask();
  const baseDirs = searchDirs(loginPath, home, host);
  const loginEntries = new Set((loginPath ?? "").split(host.path.delimiter).filter((entry) => entry !== "" && host.path.isAbsolute(entry)));
  const xdgDataHome = envGet(env, "XDG_DATA_HOME", host)?.trim();
  const defaultDataHome = join(home, ".local", "share");
  const customXdgDataHome = xdgDataHome !== undefined && xdgDataHome !== "" && xdgDataHome !== defaultDataHome;
  const piNodeDir = join(customXdgDataHome ? xdgDataHome : defaultDataHome, "pi-node", "current", "bin");
  const allDirs = unique([...baseDirs, piNodeDir]);
  const exts = toolExts(env, host);

  return { loginPath, loginEntries, customXdgDataHome, piNodeDir, baseDirs, allDirs, exts, dgrmPath: findIn(DOGR_COMMANDER_AGENT, allDirs, isExecutable, exts) };
}

/**
 * Picks a usable Node.js, preferring pi-installer's copy when the system one is absent or too old (`commander-setup.sh`).
 * Both candidates are asked in parallel, so this takes at most one `capMs`.
 * @param deps Environment, file check and runner.
 * @param dirs The folders of {@link commanderDirs}.
 * @param capMs How long one may take, in milliseconds.
 * @returns What was found.
 */
export async function commanderNode({ env, isExecutable, run }: CommanderToolDeps, dirs: CommanderDirs, capMs: number): Promise<CommanderNode> {
  const { baseDirs, piNodeDir, exts } = dirs;
  const systemNode = findIn("node", baseDirs, isExecutable, exts);
  const piNode = findIn("node", [piNodeDir], isExecutable, exts);
  let path: string | null = null;
  let version: string | undefined;
  let needsPiNode = false;
  let failed = false;

  const checkNode = async (candidate: string): Promise<{ ok: boolean; version?: string }> => {
    const done = await run([candidate, "--version"], env, capMs);
    if (done === null || done.code !== 0) return { ok: false };
    const found = parseSemver(done.out);
    return { ok: found !== undefined, version: found };
  };

  const [sysRes, piNodeRes] = await Promise.all([
    systemNode !== null ? checkNode(systemNode) : Promise.resolve(null),
    piNode !== null ? checkNode(piNode) : Promise.resolve(null),
  ]);

  if (sysRes !== null) {
    version = sysRes.version;
    if (sysRes.ok && versionAtLeast(sysRes.version, OLDEST_NODE)) path = systemNode;
    else if (!sysRes.ok) failed = true;
  }
  if (path === null && piNodeRes !== null) {
    if (piNodeRes.version !== undefined && (version === undefined || versionAtLeast(piNodeRes.version, OLDEST_NODE))) version = piNodeRes.version;
    if (piNodeRes.ok && versionAtLeast(piNodeRes.version, OLDEST_NODE)) {
      path = piNode;
      needsPiNode = true;
      failed = false;
    } else if (systemNode === null && !piNodeRes.ok) {
      failed = true;
    }
  }
  return { missing: systemNode === null && piNode === null, path, version, needsPiNode, failed };
}

/**
 * The environment the programs run in. Its `PATH` has every folder that was searched, in the same order, so that `#!/usr/bin/env node`
 * finds the chosen Node.js and `dgrm update` finds npm, curl, tar and sh, also when a service has no `PATH` and no login shell answers.
 * @param deps The environment of this process.
 * @param dirs The folders of {@link commanderDirs}.
 * @param node The choice of {@link commanderNode}.
 * @param programs The paths of the programs.
 * @returns A copy of the environment with another `PATH`.
 */
export function commanderEnv(
  { env, host }: CommanderToolDeps,
  { baseDirs, piNodeDir }: CommanderDirs,
  { needsPiNode }: CommanderNode,
  programs: readonly string[],
): Record<string, string | undefined> {
  const append = programs.map(dirOf).filter((dir) => isAbsolute(dir) && dir !== piNodeDir);
  return envWithDirs(env, host, needsPiNode ? [piNodeDir] : [], baseDirs, append);
}

/** Runs one toolchain probe with no caching, parallelizing independent subprocess stages to stay within {@link COMMANDER_PROBE_BUDGET_MS}. */
async function probeOnce(deps: CommanderToolDeps & Required<Pick<CommanderProbeDeps, "timeoutMs">>): Promise<CommanderToolchain> {
  const { env, home, host, isExecutable, run, timeoutMs } = deps;
  const startedAt = Date.now();
  const overallBudgetMs = timeoutMs === PROBE_TIMEOUT_MS ? COMMANDER_PROBE_BUDGET_MS : LOGIN_PATH_TIMEOUT_MS + 2 * timeoutMs;
  const stageTimeout = (): number => Math.max(1, Math.min(timeoutMs, overallBudgetMs - (Date.now() - startedAt)));
  const dirs = await commanderDirs(deps);
  const { allDirs, exts, piNodeDir, loginEntries, customXdgDataHome, dgrmPath } = dirs;
  const piPath = findPi(env, host, allDirs, exts, isExecutable);
  const dgrsFound = hasDgrs(env, home, host, allDirs, exts, isExecutable);
  const node = await commanderNode(deps, dirs, stageTimeout());
  const versions: { dgrm?: string; node?: string; pi?: string } = {};
  if (node.version !== undefined) versions.node = node.version;

  const missing: CommanderPrerequisite[] = [];
  if (dgrmPath === null) missing.push("dgrm");
  if (node.missing) missing.push("node");
  if (piPath === null) missing.push("pi");
  if (!dgrsFound) missing.push("dgrs");
  if (missing.length > 0) return { ok: false, reason: "missing", missing, versions };

  if (node.path === null) {
    return { ok: false, reason: node.failed ? "check_failed" : "node_too_old", missing: [], versions };
  }

  // Probe `pi` and `dgrm` in parallel using the chosen Node.js and tool directories so `#!/usr/bin/env node` resolves properly.
  // Results are still evaluated in strict priority order so reported versions match sequential probing.
  const dgrmDir = dirOf(dgrmPath!);
  const piDir = dirOf(piPath!);
  const runEnv = commanderEnv(deps, dirs, node, [dgrmPath!, piPath!]);

  const toolCap = stageTimeout();
  const [piDone, dgrmVerDone] = await Promise.all([
    run([piPath!, "--version"], runEnv, toolCap),
    run([dgrmPath!, "--version"], runEnv, toolCap),
  ]);

  if (piDone === null || piDone.code !== 0) return { ok: false, reason: "check_failed", missing: [], versions };
  const piVersion = parsePiVersion(`${piDone.out}\n${piDone.err}`);
  if (piVersion !== undefined) versions.pi = piVersion;
  if (!versionAtLeast(piVersion, OLDEST_PI)) {
    return { ok: false, reason: "pi_too_old", missing: [], versions };
  }

  if (dgrmVerDone === null || dgrmVerDone.code !== 0) return { ok: false, reason: "check_failed", missing: [], versions };
  const dgrmVersion = parseDgrmVersion(dgrmVerDone.out);
  if (dgrmVersion !== undefined) versions.dgrm = dgrmVersion;
  if (!versionAtLeast(dgrmVersion, OLDEST_DGRM)) {
    return { ok: false, reason: "dgrm_too_old", missing: [], versions };
  }

  // The new tab has the PATH of the login shell, so it also needs the folder of a Node.js that was found elsewhere. In the order of the
  // search, so that the tab runs the programs that were checked and not others of the same name.
  const needed = new Set([dirOf(node.path), dgrmDir, piDir]);
  const extraDirs = allDirs.filter((dir) => needed.has(dir) && dir !== piNodeDir && !loginEntries.has(dir));
  const startCommand = buildStartCommand({
    needsPiNode: node.needsPiNode,
    customXdgDataHome,
    extraDirs,
    home,
    shell: envGet(env, "SHELL", host),
  });
  return { ok: true, missing: [], versions, startCommand };
}

/**
 * Creates a cached, coalesced commander toolchain probe.
 * @param deps Optional overrides for tests.
 * @returns An async probe returning {@link CommanderToolchain} without paths, stderr or env values.
 */
// TEST:bridge/dogr-commander-start.test.ts
export function createCommanderProbe(deps: CommanderProbeDeps = {}): CommanderProbe {
  const env = deps.env ?? process.env;
  const host = deps.host ?? HOST;
  const home = deps.home ?? envGet(env, "HOME", host) ?? homedir();
  const loginPath = deps.loginPath ?? createLoginPath({ env, host });
  const isExecutable = deps.isExecutable ?? isExecutableFile;
  const run = deps.run ?? boundedRun;
  const now = deps.now ?? Date.now;
  const cacheMs = deps.cacheMs ?? PROBE_CACHE_MS;
  const failCacheMs = deps.failCacheMs ?? PROBE_FAIL_CACHE_MS;
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;

  let cached: { readonly result: CommanderToolchain; readonly expiresAt: number } | null = null;
  let inflight: Promise<CommanderToolchain> | null = null;

  const probe = (): Promise<CommanderToolchain> => {
    const at = now();
    if (cached !== null && at < cached.expiresAt) return Promise.resolve(cached.result);
    if (inflight !== null) return inflight;
    const mine: Promise<CommanderToolchain> = probeOnce({ env, home, host, loginPath, isExecutable, run, timeoutMs })
      .then((result) => {
        // One that was forgotten while it ran may have seen the programs as they were before.
        if (inflight === mine) cached = { result, expiresAt: now() + (result.ok ? cacheMs : failCacheMs) };
        return result;
      })
      .finally(() => {
        if (inflight === mine) inflight = null;
      });
    inflight = mine;
    return mine;
  };
  const forget = (): void => {
    cached = null;
    inflight = null;
  };
  return Object.assign(probe, { forget });
}

/** Default process-wide cached probe used by the stamped route. */
export const defaultCommanderProbe: CommanderProbe = createCommanderProbe();

/**
 * Checks whether a workspace may start a commander, and whether one is already running or booting there.
 * First-level spaces and user-created worktree spaces (`sp...`) are allowed; the implicit space and a commander's own `<home>.w<N>`
 * worktrees are refused.
 * @param workspaceId Requested workspace id.
 * @param snapshot Fresh multiplexer snapshot.
 * @param commanders Live claimed commanders read from the core document.
 * @returns Eligibility or the running commander's pane id.
 */
// TEST:bridge/dogr-commander-start.test.ts[workspace eligibility and already-running detection]
export function checkCommanderWorkspace(
  workspaceId: string,
  snapshot: Pick<MuxSnapshot, "spaces" | "panes">,
  commanders: readonly Pick<CommanderPane, "paneId" | "workspaceId">[],
): CommanderWorkspaceCheck {
  if (workspaceId === IMPLICIT_SPACE_ID) return { ok: false, status: "ineligible", reason: "implicit_space" };
  if (COMMANDER_WORKTREE_SPACE.test(workspaceId)) return { ok: false, status: "ineligible", reason: "worktree_space" };
  if (!snapshot.spaces.some((space) => space.spaceId === workspaceId)) {
    return { ok: false, status: "ineligible", reason: "workspace_gone" };
  }
  const claimed = commanders.find((commander) => commander.workspaceId === workspaceId);
  if (claimed !== undefined) return { ok: true, status: "already_running", paneId: claimed.paneId };
  // Also catch a `dgrm` process that is already starting before its claim lands in the document.
  const booting = snapshot.panes.find((pane) => pane.spaceId === workspaceId && pane.agent === DOGR_COMMANDER_AGENT);
  if (booting !== undefined) return { ok: true, status: "already_running", paneId: booting.paneId };
  return { ok: true, status: "eligible" };
}

/**
 * Converts an internal {@link CommanderToolchain} to the wire-safe readiness response, dropping `startCommand`.
 * @param toolchain Internal probe outcome.
 * @returns Public readiness JSON object.
 */
export function toolchainToWire(toolchain: CommanderToolchain): CommanderStartReadinessWire {
  if (toolchain.ok) return { ok: true, status: "ready", versions: { ...toolchain.versions } };
  return {
    ok: false,
    status: toolchain.reason ?? "check_failed",
    missing: [...toolchain.missing],
    versions: { ...toolchain.versions },
  };
}
