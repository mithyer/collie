// How a pane that runs the commander (`dgrm`, dogr-pi-commander) is told from every other pane. Upstream stays untouched: the hooks
// in mux/herdr-core/layout.ts, mux/agents.ts and index.ts are stamped in at release time (scripts/dogr-commander-stamp.ts).
//
// The commander is not pi, although pi runs inside it: whoever takes it for pi looks for its conversation in pi's folder and finds
// that of an agent. It has a name of its own that no screen reader, journal reader or input profile answers to, so nothing reads a
// history for it and nothing offers the buttons of another agent.
//
// This file imports nothing of the adapter, because the adapter imports it.
// TEST:bridge/dogr-commander-agent.test.ts, scripts/dogr-commander-stamp.test.ts

/** The agent name of a commander's pane, which is also the name it reports itself under (`APP` in its src/ui/status.ts). */
export const DOGR_COMMANDER_AGENT = "dgrm";

/**
 * Whether a status record is the commander's own. A terminal keeps the record of the program that ran there before, and a commander
 * older than 0.5.0 never replaces it.
 * @param status The record of the terminal, or null.
 * @returns True when the record names `dgrm`, whatever its case and the spaces around it.
 */
// TEST:scripts/dogr-commander-stamp.test.ts[is named without a report too, and never taken for the pi inside it]
export function isCommanderReport<T extends { readonly app: string }>(status: T | null): status is T {
  return status !== null && status.app.trim().toLowerCase() === DOGR_COMMANDER_AGENT;
}

/**
 * Whether a pane is a commander that waits for an answer. A text typed there ends with Enter, which presses the button that is
 * highlighted. A turn that stopped on an error is `blocked` too, but asks nothing.
 * @param pane The pane as the snapshot shows it; undefined when it is gone.
 * @returns True while no text may be typed into it.
 */
// TEST:scripts/dogr-commander-stamp.test.ts[the reply route, which a crew member serves for its lead as well, refuses a text, with or without Enter]
export function commanderAsks(pane: { readonly agent: string; readonly status: string; readonly blockedBy?: string | undefined } | undefined): boolean {
  return pane?.agent === DOGR_COMMANDER_AGENT && pane.status === "blocked" && pane.blockedBy !== "error";
}

/**
 * Whether a pane's status, read now, is `blocked`. A read that throws is no report, as `SendDeps.muxStatus` has it.
 * @param read Reads the status.
 * @returns True only for a status that was read and is `blocked`.
 */
// TEST:scripts/dogr-commander-stamp.test.ts[a status that cannot be read is no open question for the data road]
export function reportsBlocked(read: () => string | undefined): boolean {
  try {
    return read() === "blocked";
  } catch {
    return false;
  }
}

/** The name the desktop's setup script runs under; the script becomes `dgrm` (`SETUP_NAME` in the desktop's commander.rs). */
const SETUP_NAME = "dogr-commander-setup";

/** The file names the start command of the commander has. */
const START_COMMANDS: ReadonlySet<string> = new Set(["dgrm", "dgrm.js", "dgrm.ts"]);

/** The programs that run a script file, so that the script names the program and not they. */
const INTERPRETERS: ReadonlySet<string> = new Set(["node", "bun", "deno"]);

/** The shells the desktop starts a program with (`launch_argv` in its agents.rs). */
const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

/** The last part of a path, without the ending of a Windows program and the dash of a login shell. */
function baseName(word: string): string {
  return (word.split(/[\\/]/u).pop() ?? "").replace(/\.(?:exe|cmd|bat)$/iu, "").replace(/^-/u, "");
}

/**
 * Whether a word of a command line is the start command of the commander, whichever folder it lies in.
 * @param word One word of the command line.
 * @returns True for `dgrm` and its script files.
 */
function isStartCommand(word: string): boolean {
  return START_COMMANDS.has(baseName(word));
}

/**
 * The desktop's rule for a terminal that is already claimed (`names_dgrm` in its commander.rs): any word of the command line may be
 * the start command or the setup that ends in it. Too wide without a claim, because `vim dgrm.ts` passes as well.
 * @param argv The command line of the program in front.
 * @returns True when a commander can be what runs there.
 */
// TEST:bridge/dogr-commander-agent.test.ts[a claimed terminal is judged by any word, as on the desktop]
export function mentionsDogrCommander(argv: readonly string[]): boolean {
  return argv.some((word) => word === SETUP_NAME || isStartCommand(word));
}

/**
 * Whether the program in front IS the commander, judged without a claim: it is started directly, by an interpreter that runs its
 * script, or by the shell the desktop puts around it. A program that only has such a file among its arguments does not count, and
 * neither does the setup, which is not a commander yet.
 * @param foreground The program in front as the core names it, or null.
 * @returns True for a commander, also for one that is too old to report itself.
 */
// TEST:bridge/dogr-commander-agent.test.ts[the program in front is the commander only when it is what was started]
export function runsDogrCommander(foreground: { readonly argv?: readonly string[] } | null): boolean {
  const [program, ...rest] = foreground?.argv ?? [];
  if (program === undefined) return false;
  if (isStartCommand(program)) return true;
  const name = baseName(program);
  if (INTERPRETERS.has(name)) {
    const script = rest.find((word) => !word.startsWith("-"));
    return script !== undefined && isStartCommand(script);
  }
  // `sh -lc <script> sh dgrm`: the word after the shell's own name is the program.
  if (!SHELLS.has(name)) return false;
  const flag = rest.findIndex((word) => /^-[a-z]*c$/u.test(word));
  const started = flag === -1 ? undefined : rest[flag + 3];
  return started !== undefined && isStartCommand(started);
}

/** The shells that can wait for a person at a prompt: those above and the ones of Windows. */
const PROMPT_SHELLS: ReadonlySet<string> = new Set([...SHELLS, "cmd", "powershell", "pwsh"]);

/** The options that leave a shell at its prompt. Any other word may be a program or a script it runs. */
const PROMPT_OPTION = /^(?:-[il]+|--login|--interactive|-nologo|-noprofile)$/iu;

/**
 * Whether the program in front is plainly a shell at its prompt, so that a commander's record on the terminal was left behind. A
 * shell that runs something (`-c`, a script, a word this does not know) may be the wrapper of a commander, and without a command
 * line nobody can tell: both are no.
 * @param foreground The program in front as the core names it, or null.
 * @returns True only when no commander can be what runs there.
 */
// TEST:bridge/dogr-commander-agent.test.ts[only a shell at its prompt is one]
export function isIdleShell(foreground: { readonly argv?: readonly string[] } | null): boolean {
  const [program, ...rest] = foreground?.argv ?? [];
  return program !== undefined && PROMPT_SHELLS.has(baseName(program).toLowerCase()) && rest.every((word) => PROMPT_OPTION.test(word));
}
