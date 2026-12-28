// Which space has a commander (`dgrm`, dogr-pi-commander) and which panes it directs. Pure: the core's answers in, pairs out.
//
// `dgrm` writes what it claims into one core document per machine, and labels every terminal it starts. A claim can stay behind when
// the commander was killed, and something else can be started in the same terminal, so a claim counts only while its terminal is
// live, sits in the claimed space and has `dgrm` in front: the rule of the Dogr desktop (`Commanders::pane_of` and `runs_commander`
// in its commander.rs). Where a terminal sits comes from the snapshot's own mapping, so this file and the panes never disagree.
// TEST:bridge/dogr-commander.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module parses untrusted core JSON. */
import { DOGR_COMMANDER_AGENT, isCommanderReport, mentionsDogrCommander } from "./dogr-commander-agent.ts";
import type { JsonObject, JsonValue } from "./json.ts";
import type { WireTerminal } from "./mux/herdr-core/client.ts";
import { agentStatus, toSnapshot } from "./mux/herdr-core/layout.ts";

/** The core document `dgrm` writes its claims into (`COMMANDER_DOCUMENT` of the desktop); read only here, never written. */
export const CLAIMS_DOCUMENT = "dogr-pi-commander";
/** The one form of that document this file understands (`SCHEMA` in dogr-pi-commander's src/claim.ts). */
export const CLAIMS_SCHEMA = "dogr-pi-commander.claims/1";
/** The label on every terminal a commander starts; its value is the id of the commander's own space, also in a worktree's space. */
export const DIRECTED_LABEL = "dogr.commander";
/** The label with the role of an agent a commander started. */
export const ROLE_LABEL = "dogr.role";
/** The label with the id of the task of an agent a commander started. */
export const TASK_LABEL = "dogr.task";

/** A role or a task id: one short word. A label with anything else in it (a path, a sentence) is not passed on. */
const LABEL_WORD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/** The names a commander can have where the core gives no command line: its own, or the pi it is made of. */
const CLAIMED_AGENTS: ReadonlySet<string> = new Set([DOGR_COMMANDER_AGENT, "pi"]);

/** One pane a commander directs. */
export interface DirectedPane {
  /** The pane's id, as in the snapshot. */
  readonly paneId: string;
  /** What the agent is for (`planner`, `coder`, `debugger`); absent when the label is missing or no plain word. */
  readonly role?: string;
  /** The id of its task (`c1`); absent when the label is missing or no plain word. */
  readonly taskId?: string;
}

/**
 * Where a commander writes its open question for the phone (bridge/dogr-commander-ask.ts), as its claim says it. For this process alone:
 * neither may get into an answer, a log line or the audit.
 */
export interface AskPlace {
  /** The folder with `ask.json`, not checked yet. */
  readonly folder: string;
  /** The random text that tells this start of the commander from every other. */
  readonly token: string;
}

/** One claim, as far as it is read here. */
export interface CommanderClaim {
  /** The address of the commander's terminal. */
  readonly terminal: string;
  /** Absent for a `dgrm` that writes no question down: an older one, or one without a window. */
  readonly place?: AskPlace;
}

/** One commander that runs now. */
export interface CommanderPane {
  /** The commander's own pane, as in the snapshot. */
  readonly paneId: string;
  /** The space it has claimed, as in the snapshot. */
  readonly workspaceId: string;
  /** Whether it says what it does. A `dgrm` older than 0.5.0 does not, and its pane then has the status `unknown`. */
  readonly reportsState: boolean;
  /** The panes it directs, in its own space and in its worktrees' spaces. */
  readonly agents: readonly DirectedPane[];
  /** See {@link AskPlace}; never part of an answer. */
  readonly place?: AskPlace;
}

/** Narrows a parsed value to a JSON object. */
function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A terminal address as its own machine writes it: a core that sees other machines puts their name in front (`box/t2`).
 * @param address The address in a claim.
 * @returns What follows the first `/`, or the whole address when it has none.
 */
function localAddress(address: string): string {
  return address.slice(address.indexOf("/") + 1);
}

/**
 * Reads the claims out of a `doc.get` answer for {@link CLAIMS_DOCUMENT}.
 * @param answer The core's answer: `{ version, value }`.
 * @returns The id of each claimed space to its claim; an empty map for a document nobody wrote yet; `null` when it has a form this
 *   file does not know. A claim without a terminal is left out.
 */
// TEST:bridge/dogr-commander.test.ts[reads the claims and refuses a form it does not know]
export function parseCommanderClaims(answer: JsonValue): ReadonlyMap<string, CommanderClaim> | null {
  if (!isObject(answer)) return null;
  const value = answer.value;
  if (value === null || value === undefined) return new Map();
  if (!isObject(value) || value.schema !== CLAIMS_SCHEMA) return null;
  const claims = new Map<string, CommanderClaim>();
  // `dgrm` itself reads a document without spaces as one without claims.
  if (value.spaces === undefined || value.spaces === null) return claims;
  if (!isObject(value.spaces)) return null;
  for (const [space, claim] of Object.entries(value.spaces)) {
    if (!isObject(claim) || typeof claim.terminal !== "string" || claim.terminal === "") continue;
    const { folder, token } = claim;
    const terminal = localAddress(claim.terminal);
    const hasPlace = typeof folder === "string" && folder !== "" && typeof token === "string" && token !== "";
    claims.set(space, hasPlace ? { terminal, place: { folder, token } } : { terminal });
  }
  return claims;
}

/** The name the program in a terminal has: its own report's, else that of the process. */
function programName(terminal: WireTerminal): string {
  const reported = terminal.status?.app.trim() ?? "";
  return (reported === "" ? (terminal.foreground?.name ?? "").replace(/\.(?:exe|cmd|bat)$/iu, "") : reported).trim().toLowerCase();
}

/**
 * Whether a commander can be what runs in a claimed terminal: with a command line it has to be `dgrm`; without one (an older core)
 * the terminal has to hold a commander that reports itself, or a pi.
 * @param terminal The claimed terminal.
 * @returns False when the claim was left behind.
 */
// TEST:bridge/dogr-commander.test.ts[a terminal that runs something else has no commander]
function runsCommander(terminal: WireTerminal): boolean {
  const argv = terminal.foreground?.argv ?? [];
  return argv.length > 0 ? mentionsDogrCommander(argv) : CLAIMED_AGENTS.has(programName(terminal));
}

/** Whether the commander reports a state this build knows. Only its own record counts, as in the snapshot. */
function reportsState(terminal: WireTerminal): boolean {
  const status = terminal.status;
  return isCommanderReport(status) && agentStatus(status.state) !== "unknown";
}

/** A directed pane while it is put together. */
type MutableDirectedPane = { -readonly [K in keyof DirectedPane]: DirectedPane[K] };

/** The entry of a labelled terminal, with the labels that are plain words. */
function directedPane(terminal: WireTerminal): DirectedPane {
  const pane: MutableDirectedPane = { paneId: terminal.address };
  const role = terminal.labels[ROLE_LABEL] ?? "";
  if (LABEL_WORD.test(role)) pane.role = role;
  const task = terminal.labels[TASK_LABEL] ?? "";
  if (LABEL_WORD.test(task)) pane.taskId = task;
  return pane;
}

/**
 * Pairs the claims with the terminals.
 * @param claims The claimed spaces ({@link parseCommanderClaims}).
 * @param terminals Every terminal of the core, as `terminal.list` gave them.
 * @returns The commanders that run now, each with the live panes that carry its label, whichever space those are in.
 */
// TEST:bridge/dogr-commander.test.ts[pairs a commander with its agents, also in a worktree]
export function commandersIn(claims: ReadonlyMap<string, CommanderClaim>, terminals: readonly WireTerminal[]): CommanderPane[] {
  if (claims.size === 0) return [];
  const byAddress = new Map(terminals.map((terminal) => [terminal.address, terminal]));
  // Only the place of a pane is read from this snapshot, so neither the layout document nor the home folder is needed.
  const panes = toSnapshot(terminals, null, "").panes;
  const live = panes.flatMap((pane) => byAddress.get(pane.paneId) ?? []);
  return panes.flatMap((pane): CommanderPane[] => {
    const terminal = byAddress.get(pane.paneId);
    const claim = claims.get(pane.spaceId);
    if (terminal === undefined || claim?.terminal !== pane.paneId || !runsCommander(terminal)) return [];
    const agents = live.filter((one) => one.address !== pane.paneId && one.labels[DIRECTED_LABEL] === pane.spaceId).map(directedPane);
    const commander = { paneId: pane.paneId, workspaceId: pane.spaceId, reportsState: reportsState(terminal), agents };
    return [claim.place === undefined ? commander : { ...commander, place: claim.place }];
  });
}
