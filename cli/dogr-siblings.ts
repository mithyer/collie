import { compareSemver } from "../bridge/update.ts";
import { versionCore } from "../bridge/version.ts";
import { type CommandAudience, commandSeamsOf, type InstanceFolder, instanceFolders, parseEnvFile, restartCommandOf } from "./context.ts";
import {
  definitionFile,
  findSiblingBridges,
  type SiblingContext,
  type SiblingDeps,
  serviceRunsInstall,
  serviceStopped,
  staleSiblingLines,
} from "./sibling-bridges.ts";
import type { EnvOverride } from "./sys.ts";

// THE OTHER INSTANCES OF ONE INSTALL FOLLOW AN UPDATE (a Dogr addition, not upstream).
//
// WHY. Dogr's setup runs two instances out of ONE binary install on a Mac: the first one (`collie`,
// herdr-core) and a second one in its crew (`collie-dgrn`, dogr-backend). Upstream's update swaps the
// files, restarts only its own service and NAMES the other instances (`cli/sibling-bridges.ts`). On
// 2026-12-19 that left the second instance's launch agent pinned to `versions/<old>` while the sweep
// after the next update deleted that very folder: the second bridge kept running from a deleted folder,
// could not start its own update check (`posix_spawn ... ENOENT`), the first instance's crew check read
// it as `unknown` and refused every later update, and a reboot would have left it unable to start at all.
// A crew member also never follows its lead here: a `-dogr.N` build is a prerelease, which the lead
// never states (`bridge/crew/follow.ts`).
//
// WHAT. Two rules, both read from the other instances' service definitions on disk:
//   A. The sweep after an update keeps every version folder a sibling's definition still names
//      ({@link siblingPins}), so a sibling is never left pointing at a deleted folder.
//   B. After an update that passed its health check, every running sibling of this install that is on
//      an older build is restarted through the new binary ({@link restartBehindSiblings}), exactly as a
//      person would with the line upstream prints. A sibling that fails is named with that line; there
//      is no roll back for it, and the build it gets is the one this instance just checked.
// A rollback or a switch back moves no sibling: the caller only asks after a plain update.
//
// TEST:cli/dogr-siblings.test.ts

/** The settings a restart of ANOTHER instance must never inherit from this one: each names this instance's own service. */
export const OWN_SERVICE_VARS = [
  "COLLIE_PLUGIN_ROOT",
  "HERDR_PLUGIN_CONFIG_DIR",
  "COLLIE_STATE_DIR",
  "COLLIE_PORT",
  "COLLIE_MUX",
  "HERDR_SOCKET_PATH",
] as const;

/** What the caller hands {@link restartBehindSiblings}: where the update landed and who reads the lines. */
export interface FollowArgs {
  /** `<install-root>`, the folder that holds `versions/` and `current`. */
  readonly installRoot: string;
  /** `<install-root>/versions`, the folder whose entries a definition pins. */
  readonly versionsDir: string;
  /** This install's binary through `current`: the build the update just made live and checked. */
  readonly binary: string;
  /** The version folder the update made live (`1.1.0`, or `v1.1.0` for a staged checkout). */
  readonly targetDir: string;
  /** The version the update made live (`1.1.0`), the one an older sibling is compared with. */
  readonly version: string;
  /** Who reads the lines: the terminal, or the run's record the phone shows. */
  readonly audience: CommandAudience;
}

/** What {@link restartBehindSiblings} did. */
export interface FollowResult {
  /** One line per sibling it restarted or failed to restart, for the terminal and the run's record. */
  readonly lines: readonly string[];
  /** The full names of the siblings it tried, so the caller drops upstream's line for the same instance. */
  readonly tried: readonly string[];
}

/** The two reads `cli/update.ts` asks of this module, injected so the update tests can fake them. */
export interface DogrSiblingSeam {
  /** The version folders other instances' definitions name ({@link siblingPins}). */
  readonly pins: (versionsDir: string) => Promise<ReadonlySet<string>>;
  /** Restart the siblings an update left behind ({@link restartBehindSiblings}). */
  readonly follow: (a: FollowArgs) => Promise<FollowResult>;
}

/** No sibling restarted, no line. */
const NOTHING: FollowResult = { lines: [], tried: [] };

/** The three entities `xmlEscape` (`cli/unit.ts`) writes into a plist (`&` first). */
const xmlEscape = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A character that may stand right before a path in a service definition: a value's start. */
const VALUE_START = /[\s"'>=:;,(]/;

/** The characters that end a version folder's name in a definition: a separator, a quote, markup. */
const NAME = /^[^/\\\s"'<>&;:,)]+/;

/**
 * Every entry of `versionsDir` that `text` (a launchd plist, a systemd unit, a task file) names as a
 * path: `<versionsDir>/<name>` or `<versionsDir>/<name>/...`, where the path starts a value (so
 * `/x/inst/versions/1.0.0` is not read as a pin of `/inst/versions`). A plist escapes `&`, `<`, `>`,
 * so the escaped spelling of the folder counts too. Pure.
 *
 * @param text The service definition's text.
 * @param versionsDir `<install-root>/versions` of this install.
 * @returns The folder names it pins (`1.33.1-dogr.36`), each once.
 */
export function pinnedVersionsIn(text: string, versionsDir: string): string[] {
  const dir = versionsDir.replace(/\/+$/, "");
  const found = new Set<string>();
  for (const spelled of new Set([dir, xmlEscape(dir)])) {
    const lead = `${spelled}/`;
    for (let at = text.indexOf(lead); at !== -1; at = text.indexOf(lead, at + lead.length)) {
      if (at > 0 && !VALUE_START.test(text[at - 1] ?? "")) continue;
      const name = NAME.exec(text.slice(at + lead.length))?.[0];
      if (name !== undefined && name !== "." && name !== "..") found.add(name);
    }
  }
  return [...found];
}

/** Every other instance of this machine, as a plain run for it resolves it; this instance and one that does not load are left out. */
function otherInstances(deps: SiblingDeps): { readonly folder: InstanceFolder; readonly sibling: SiblingContext }[] {
  const folders = instanceFolders(deps.ctx.home, {
    fileExists: (path) => deps.files.exists(path),
    listDir: (path) => deps.files.list(path),
    readFile: (path) => deps.files.read(path),
  });
  return folders.flatMap((folder) => {
    const sibling = deps.load(folder);
    return sibling === null || sibling.configDir === deps.ctx.configDir ? [] : [{ folder, sibling }];
  });
}

/** The text of `sibling`'s service definition, or "" when it has none on disk. */
function definitionText(deps: SiblingDeps, sibling: SiblingContext): string {
  const file = definitionFile(deps, sibling);
  return (file === null ? null : deps.files.read(file)) ?? "";
}

/**
 * Rule A: the version folders the service definitions of the OTHER instances still name. Whether that
 * service runs or not: a definition on disk is what the supervisor starts at the next login, so its
 * folder must still be there then.
 *
 * @param deps The sibling seams (`cli/deps.ts` wires the real ones).
 * @param versionsDir `<install-root>/versions` of this install.
 * @returns The folder names to keep.
 */
export function siblingPins(deps: SiblingDeps, versionsDir: string): Set<string> {
  const pins = new Set<string>();
  for (const { sibling } of otherInstances(deps)) {
    for (const name of pinnedVersionsIn(definitionText(deps, sibling), versionsDir)) pins.add(name);
  }
  return pins;
}

/**
 * The environment change a restart of the sibling in lane `lane` runs with: every Collie and Herdr
 * setting of THIS instance's own `.env` and every value its own service pins ({@link OWN_SERVICE_VARS})
 * removed, and the sibling's lane named, so the child resolves exactly what `COLLIE_INSTANCE=<lane>
 * collie restart` resolves in a person's shell: the sibling's own `.env` decides the rest. Pure.
 *
 * @param ownEnvFile The text of this instance's `.env`, or null when it has none.
 * @param lane The sibling's lane (`dgrn`), or null for the folder a plain run finds.
 * @returns The override for `Exec.runIn` (null removes a variable).
 */
export function siblingRestartEnv(ownEnvFile: string | null, lane: string | null): EnvOverride {
  const out: Record<string, string | null> = {};
  const own = ownEnvFile === null ? [] : Object.keys(parseEnvFile(ownEnvFile));
  for (const name of own) if (name.startsWith("COLLIE_") || name.startsWith("HERDR_")) out[name] = null;
  for (const name of OWN_SERVICE_VARS) out[name] = null;
  out.COLLIE_INSTANCE = lane;
  return out;
}

/** A version folder's name as a version (`v1.1.0` → `1.1.0`). */
const bare = (name: string): string => name.replace(/^v/, "");

/**
 * Rule B: restart every running sibling of this install that is on an older build than `a.version`,
 * through `a.binary`. A sibling is behind when its definition pins an older version folder (a binary
 * install), or when its own bridge says it runs an older build (the verdict upstream's line uses).
 * Only siblings whose definition runs THIS install, and never a stopped one: an update starts nothing.
 *
 * @param deps The sibling seams (`cli/deps.ts` wires the real ones).
 * @param a Where the update landed ({@link FollowArgs}).
 * @returns The lines to show and the names it tried.
 */
export async function restartBehindSiblings(deps: SiblingDeps, a: FollowArgs): Promise<FollowResult> {
  const target = versionCore(a.version);
  const verdicts = new Map(
    (await findSiblingBridges(deps, a.installRoot, { audience: a.audience, installed: a.version })).map((s) => [s.name, s]),
  );
  const ownEnvFile = deps.files.read(deps.host.path.join(deps.ctx.configDir, ".env"));
  const lines: string[] = [];
  const tried: string[] = [];
  for (const { folder, sibling } of otherInstances(deps)) {
    if (serviceRunsInstall(deps, sibling, a.installRoot) !== true) continue;
    if (serviceStopped(deps, sibling.instance)) continue;
    const pins = pinnedVersionsIn(definitionText(deps, sibling), a.versionsDir);
    const behindByPin = pins.some((name) => name !== a.targetDir && compareSemver(bare(name), bare(a.targetDir)) < 0);
    const verdict = verdicts.get(sibling.instance);
    const behindByRun = verdict !== undefined && staleSiblingLines([verdict], a.version).length > 0;
    if (!behindByPin && !behindByRun) continue;
    tried.push(sibling.instance);
    // The NEW binary restarts it, with its own root (no `COLLIE_PLUGIN_ROOT`): the unit is rewritten
    // onto the version just made live, as this instance's own restart through `current` does.
    const r = deps.exec.runIn(a.binary, ["restart"], a.installRoot, undefined, siblingRestartEnv(ownEnvFile, folder.lane));
    if (r.found && r.code === 0) {
      lines.push(`restarted the instance ${sibling.instance} of this install onto ${target}.`);
      continue;
    }
    const why = r.found ? `exit ${String(r.code)}` : "the new binary was not found";
    const command = restartCommandOf(sibling, deps.host, commandSeamsOf(deps), a.audience);
    lines.push(`note: the instance ${sibling.instance} of this install could not be restarted onto ${target} (${why}). Restart it: ${command}`);
  }
  return { lines, tried };
}

/**
 * {@link DogrSiblingSeam.pins}, never failing the update: no seam is no pin, and a read that throws
 * is `null`, which the caller reads as "sweep nothing this time" (a stale folder left is harmless; a
 * folder a sibling still needs, removed, is the outage this module exists to stop).
 *
 * @param seam The seam, or undefined where none is wired.
 * @param versionsDir `<install-root>/versions` of this install.
 * @returns The folder names to keep, or null to keep everything.
 */
export async function readSiblingPins(seam: DogrSiblingSeam | undefined, versionsDir: string): Promise<ReadonlySet<string> | null> {
  if (seam === undefined) return new Set();
  try {
    return await seam.pins(versionsDir);
  } catch {
    return null;
  }
}

/**
 * {@link DogrSiblingSeam.follow}, never failing the update: no seam is nothing done, and a run that
 * throws is one line that says the siblings were not checked.
 *
 * @param seam The seam, or undefined where none is wired.
 * @param a Where the update landed.
 * @returns The lines to show and the names it tried.
 */
export async function followSiblings(seam: DogrSiblingSeam | undefined, a: FollowArgs): Promise<FollowResult> {
  if (seam === undefined) return NOTHING;
  try {
    return await seam.follow(a);
  } catch (err) {
    return { lines: [`note: the other instances of this install were not checked (${String(err)}).`], tried: [] };
  }
}

/**
 * The real seam over `deps`.
 *
 * @param deps The sibling seams.
 * @returns {@link DogrSiblingSeam} over them.
 */
export function dogrSiblingSeam(deps: SiblingDeps): DogrSiblingSeam {
  return {
    pins: (versionsDir) => Promise.resolve(siblingPins(deps, versionsDir)),
    follow: (a) => restartBehindSiblings(deps, a),
  };
}
