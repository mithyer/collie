// Reads the input box of the commander (`dgrm`, dogr-pi-commander) off its screen, for the Send Protocol. Upstream has no input profile
// for it, and a profile of ours would change how upstream judges every other pane without one. The hooks are stamped into
// surface/protocol.ts at release time (scripts/dogr-commander-stamp.ts).
//
// What the box looks like (`Box` in its src/ui/screen.ts, version 0.9.20): it begins in the first column, has round corners, and says
// "/ for commands" while it is empty. Beside it the agents may stand, and small windows float above everything without hiding the box:
// a visible, empty box can still be one that does not have the keys. Only the box with the keys shows a cursor, an inverse cell.
// TEST:bridge/dogr-commander-box.test.ts, scripts/dogr-commander-stamp.test.ts

import { rowText, type FrameRow } from "../web/src/lib/surface/frame.ts";
import { readRows } from "../web/src/lib/surface/split.ts";
import { displayWidth } from "../web/src/lib/text-width.ts";
import { commanderAsks, DOGR_COMMANDER_AGENT } from "./dogr-commander-agent.ts";
import type { MuxAdapter } from "./mux/types.ts";

/** The edges of the box. A long text scrolls in it, and the edge then says how many lines are hidden. */
const TOP = /^╭─+(?: ↑ \d+ more ─+)?╮/u;
const BOTTOM = /^╰─+(?: ↓ \d+ more ─+)?╯/u;

/** What an empty box holds. The three spaces tell it from the same words typed by somebody, which begin behind one. */
const EMPTY = /^ {3}\/ for commands *$|^ *$/u;

/**
 * What only something shows that has the keys instead of the box: the cross of a window that floats, the foot of a card with buttons
 * (a narrow card cuts it off with "…"), the foot of a window too narrow for its cross, the foot of the search in the conversation, and the head of the agents while the arrows choose
 * among them. The cursor does not tell all of it: the box keeps it while the search is open.
 */
const TAKES_KEYS = /✕ [─━][╮┓]|╰─ (?:↑↓ scroll · )?(?:Click, or|C[a-z, ]{0,8}…)|╰─ Esc[^╯]*…|╰─ ↑?↓?[a-z· ]*…|└─* ↑[^┘]* ↓[^┘]*┘|The arrows choose/u;

/** A line of the list of commands below the box. */
const LISTED = /^\s*(?:→\s*)?(\/[a-z]+)\s/u;

/** Splits a text into what a reader sees as one sign. */
const SIGNS = new Intl.Segmenter();

/** The box as it stands on a screen. */
interface Box {
  /** The rows between its edges, without its sides. */
  readonly inside: readonly string[];
  /** Whether lines are hidden above, or below, those that show. */
  readonly above: boolean;
  readonly below: boolean;
  /** False when no cursor stands in it. True without colours, where none could be seen; see {@link commanderKeysTaken}. */
  readonly hasKeys: boolean;
  /** The rows below it. */
  readonly under: readonly string[];
}

/** The marks that take a column of their own behind a letter, as the toolkit of dgrm counts them. */
const SPACING = /^[\p{Mc}\u065F\u0F7F\u102B\u102C\u1031\u1033-\u1035\u1038\u103A-\u103E]$/u;

/**
 * The width of a text as dgrm counts it (`clusterWidth` in utils.js of its toolkit, pi-tui). dgrm fills every row of the box up to its side
 * by this count, so the side stands exactly behind it. Collie counts a flag as one column and dgrm as two.
 * @param text The text.
 * @returns The columns.
 */
function widthInDgrm(text: string): number {
  let width = 0;
  for (const { segment } of SIGNS.segment(text)) {
    if (/^(?:\p{Regional_Indicator}|\p{Extended_Pictographic}.*(?:\uFE0F|\u200D|\p{Emoji_Modifier}))/u.test(segment)) {
      width += 2;
      continue;
    }
    width += displayWidth(segment);
    let behindMark = false;
    for (const sign of [...segment].slice(1)) {
      if (SPACING.test(sign)) width += 1;
      else if (behindMark && /\p{L}/u.test(sign)) width += displayWidth(sign);
      behindMark = /\p{Mn}/u.test(sign) || (behindMark && sign === "\u200D");
    }
  }
  return width;
}

/**
 * Finds the right side of the box in a row. The text in the box may hold the same line, and whatever stood behind a wrong side would not be
 * seen. So the side has to stand exactly in its column, by dgrm's own count. Behind it nothing may follow, or, where something stands beside
 * the box, the line between the two parts of the window.
 * @param row The text of the row; the agents may stand behind the box.
 * @param width The columns of the box.
 * @param split Whether something stands beside the box.
 * @returns Where the side stands in the text, or -1 when that is not certain.
 */
// TEST:bridge/dogr-commander-box.test.ts[a line in the text is never taken for the side of the box]
function sideOf(row: string, width: number, split: boolean): number {
  if (!row.startsWith("│")) return -1;
  // In a window that was cut, two flags can move the cut of their row behind the line between the parts, which then ends the row.
  const behind = split ? /^ [│┃](?: |$)/u : /^(?: [│┃])? *$/u;
  for (let at = row.indexOf("│", 1); at !== -1; at = row.indexOf("│", at + 1)) {
    if (behind.test(row.slice(at + 1)) && widthInDgrm(row.slice(0, at)) === width - 1) return at;
  }
  return -1;
}

/**
 * The inverse stretches of a row of the box.
 * @param row The row with its styles.
 * @param side Where the right side of the box stands in its text; what lies behind it is not the box.
 * @returns Their texts.
 */
function inverseIn(row: FrameRow, side: number): readonly string[] {
  const found: string[] = [];
  let at = 0;
  for (const run of row.segments) {
    if (run.inverse === true && at < side) found.push(run.text);
    at += run.text.length;
  }
  return found;
}

/**
 * Whether a screen came with its colours. The box is drawn in one, so a screen without any style is one whose colours could not be read.
 * @param rows The rows of the screen.
 * @returns True when a cursor would show.
 */
function hasStyles(rows: readonly FrameRow[]): boolean {
  return rows.some((row) => row.segments.some((run) => run.fg !== undefined || run.bg !== undefined || run.inverse === true));
}

/**
 * Whether a screen shows something that takes the keys. The rows a reader gets are cut where a window is split, and the agents stand
 * behind that cut, so this asks the whole text.
 * @param text The screen as a plain read gives it; colours would stand between the signs.
 * @returns True when the box does not have the keys.
 */
// TEST:bridge/dogr-commander-box.test.ts[what takes the keys is found in a whole screen]
export function commanderKeysTaken(text: string): boolean {
  return TAKES_KEYS.test(text);
}

/**
 * Finds the box on a screen: the lowest one, for nothing but its buttons or its list of commands stands below it.
 * @param rows The rows of the screen.
 * @returns The box, or null when none is to be seen whole.
 */
function findBox(rows: readonly FrameRow[]): Box | null {
  const texts = rows.map(rowText);
  const bottom = texts.findLastIndex((text) => BOTTOM.test(text));
  if (bottom === -1) return null;
  const top = texts.findLastIndex((text, at) => at < bottom && TOP.test(text));
  if (top === -1 || bottom - top < 2) return null;
  const edge = TOP.exec(texts[top]!)![0];
  const foot = BOTTOM.exec(texts[bottom]!)![0];
  const width = displayWidth(edge);
  if (displayWidth(foot) !== width) return null;
  const split = texts[top]!.slice(edge.length).trim() !== "";
  const inside: string[] = [];
  const inverse: string[] = [];
  for (const row of rows.slice(top + 1, bottom)) {
    const text = rowText(row);
    const side = sideOf(text, width, split);
    if (side === -1) return null;
    inside.push(text.slice(1, side));
    inverse.push(...inverseIn(row, side));
  }
  // The cursor is one cell. Text that is selected with the mouse is inverse too, and says nothing about the keys.
  const cursor = inverse.length === 1 && [...SIGNS.segment(inverse[0]!)].length === 1;
  const hasKeys = !hasStyles(rows) || cursor;
  return { inside, above: edge.includes("↑"), below: foot.includes("↓"), hasKeys, under: texts.slice(bottom + 1) };
}

/** Whether a text for the commander may be typed now, and why not. */
export type CommanderBox = "free" | "draft" | "taken";

/**
 * Judges the box before a text is typed. The whole screen has to be asked as well, see {@link commanderKeysTaken}.
 * @param rows The rows of the screen.
 * @returns `free` for an empty box, `draft` for one with a text in it, `taken` when there is no box or its cursor is missing.
 */
// TEST:bridge/dogr-commander-box.test.ts[only an empty box that has the keys is free]
export function commanderBox(rows: readonly FrameRow[]): CommanderBox {
  const box = findBox(rows);
  if (box === null || !box.hasKeys) return "taken";
  return box.inside.length === 1 && !box.above && !box.below && EMPTY.test(box.inside[0]!) ? "free" : "draft";
}

/**
 * A text without its blanks and without the marks that only choose how a sign is drawn: the box breaks lines, and a terminal may drop the
 * marks. dgrm draws some letters in their parts, such as the Thai "ำ", so both sides of a comparison are taken apart alike.
 */
const bare = (text: string): string => text.normalize("NFKC").replace(/[\s\uFE0E\uFE0F\u200D]/gu, "");

/** How the editor of dgrm shows a large paste, as the only thing in a row of the box. */
const FOLDED = /^ *\[paste #\d+ \+(\d+) lines\] *$/u;

/** The editor folds a paste of more than 10 lines. */
const FOLDS_FROM = 11;

/** What begins such a label. */
const LABEL = "[paste #";

/**
 * A text without signs that could be read as a key or end a paste. `sendLines` of the Send Protocol took them out already; nothing here
 * relies on that.
 * @param lines The lines of the text.
 * @returns The lines without control signs.
 */
const cleaned = (lines: readonly string[]): readonly string[] =>
  lines
    .join("\n")
    .replaceAll("\t", " ")
    .replace(/[^\P{Cc}\n]/gu, "")
    .split("\n");

/**
 * Whether a text is pasted and not typed: one of several lines, and one that holds something like the label of a paste. The editor puts
 * an older paste in the place of such a label when it still knows one, but it looks for none inside a paste.
 * @param lines The lines of the text.
 * @returns True for a paste, which always folds.
 */
const isPasted = (lines: readonly string[]): boolean => lines.length > 1 || lines.some((line) => line.includes(LABEL));

/**
 * Whether the box holds the typed text and nothing else, so that Enter sends exactly that. It must still have the keys. Enter takes the
 * marked entry of an open list of commands, so the text has to be one of the entries then, in
 * small letters or capitals: `/s` would run `/setting`.
 *
 * Of a pasted text the box shows only a label with the number of lines. The label has to be all that stands in the box, with exactly the
 * number that was sent. Pasted text that stands there in full was not pasted by {@link commanderInput}, so Enter does not follow.
 * @param rows The rows of the screen, read after the text was typed into an empty box.
 * @param typed The text.
 * @returns True when Enter may follow.
 */
// TEST:bridge/dogr-commander-box.test.ts[Enter follows only when the box holds exactly the text], [of a pasted text only the label with its number of lines counts]
export function commanderBoxHolds(rows: readonly FrameRow[], typed: string): boolean {
  const box = findBox(rows);
  if (box === null || !box.hasKeys || box.below) return false;
  const listed = box.under.flatMap((row) => LISTED.exec(row)?.[1] ?? []);
  if (listed.length > 0 && !listed.includes(typed.trim().toLowerCase())) return false;
  const lines = cleaned(typed.split("\n"));
  if (isPasted(lines)) {
    const count = box.above || box.inside.length !== 1 ? undefined : FOLDED.exec(box.inside[0]!)?.[1];
    return count !== undefined && Number(count) === Math.max(lines.length, FOLDS_FROM);
  }
  const [held, whole] = [bare(box.inside.join("")), bare(lines.join(""))];
  return held !== "" && (box.above ? whole.endsWith(held) : whole === held);
}

/**
 * Whether there is anything in a text to send.
 * @param lines The lines of the text.
 * @returns False for one of blanks only, which would stay in the box.
 */
// TEST:bridge/dogr-commander-box.test.ts[what is typed for a text]
export const commanderHasText = (lines: readonly string[]): boolean => bare(lines.join("")) !== "";

/**
 * What to type for a text. The editor of dgrm turns a backslash and Enter into a new line. A blank behind the backslash prevents that, and
 * the editor drops blanks at the end when it sends (tried with the editor of version 0.9.20).
 * @param lines The lines of the text.
 * @returns The lines to type.
 */
// TEST:bridge/dogr-commander-box.test.ts[what is typed for a text]
export const commanderLines = (lines: readonly string[]): readonly string[] => (lines.at(-1)?.endsWith("\\") === true ? [...lines.slice(0, -1), `${lines.at(-1)!} `] : lines);

/** The marks around a bracketed paste. */
const PASTE_FROM = "\u001B[200~";
const PASTE_TO = "\u001B[201~";

/**
 * What to write into the box for a text. One line is typed. Several are one single bracketed paste in one write.
 *
 * Never two pastes, and no keys between lines: a terminal hands a long write over in parts. When a part ends behind the escape sign that
 * begins a paste, dgrm waits 10 ms for the rest and then takes the sign as Escape, which stops a working commander, and what follows as
 * typed text. Inside a paste nothing is waited for and nothing is read as a key, so only the sign at the very start of the write counts,
 * and a key for a new line, which can count as Enter in a window that opens meanwhile, is not needed.
 *
 * Empty lines at the end fill a short text up, so that every paste folds into a label in one row. In full it could scroll in the box, and
 * nobody could see whether it is all there. The editor drops blanks at the end when it sends, after it put the text in place of the label.
 * Commanders are only known on herdr-core and dogr-backend, whose text call writes the bytes as they are.
 * @param lines The lines of the text.
 * @returns The one text to write; empty when there is nothing to write.
 */
// TEST:bridge/dogr-commander-box.test.ts[several lines are one paste that always folds]
export function commanderInput(lines: readonly string[]): string {
  const clean = cleaned(lines);
  if (!isPasted(clean)) return commanderLines(clean).join("");
  return `${PASTE_FROM}${clean.join("\n")}${"\n".repeat(Math.max(0, FOLDS_FROM - clean.length))}${PASTE_TO}`;
}

/**
 * What the screen shows first of something that {@link commanderInput} gave, to find a write that the core did not confirm.
 * @param input What was written. Nothing for another program begins with the mark of a paste, so it comes back as it is.
 * @returns The beginning of the label for a paste.
 */
// TEST:bridge/dogr-commander-box.test.ts[several lines are one paste that always folds]
export const commanderShown = (input: string): string => (input.startsWith(PASTE_FROM) ? LABEL : input);

/**
 * The status of a pane for the Send Protocol. Upstream has none for an agent that stopped on an error, and none for a pane that is gone.
 * A text may go to the first and not to the second.
 * @param pane The pane as the engine has it; undefined when it is gone.
 * @param status Upstream's own reading, `muxSendStatus`.
 * @returns The status, and `unknown` for a pane that is gone.
 */
// TEST:bridge/dogr-commander-box.test.ts[a state is known only when it was reported]
export function commanderSendStatus<Pane, Status>(pane: Pane | undefined, status: (pane: Pane) => Status): Status | "unknown" {
  return pane === undefined ? "unknown" : status(pane);
}

/**
 * Whether the commander reported a state in which it takes a text: no open question, and not a state that nobody knows.
 * @param read Reads the status as the Send Protocol gets it, where an agent that stopped on an error has none; undefined when nobody can.
 * @returns True when a text may go in.
 */
// TEST:bridge/dogr-commander-box.test.ts[a state is known only when it was reported]
export function commanderReady(read: (() => string | undefined) | undefined): boolean {
  if (read === undefined) return false;
  try {
    const status = read();
    return status !== "blocked" && status !== "unknown";
  } catch {
    return false;
  }
}

/** As many rows as the Send Protocol reads of a screen. */
const READ_LINES = 120;

/**
 * Judges a text that the reply route types without Enter. It never passes the Send Protocol. A draft in the box is no reason against it:
 * the text joins it, as it would when typed at the computer, and nothing is sent.
 * @param pane Gives the pane as the engine has it now.
 * @param mux Reads the screen.
 * @param paneId The pane.
 * @returns Why the text must not be typed, or null when it may; null for every other program.
 */
// TEST:scripts/dogr-commander-stamp.test.ts[a text without Enter is not typed when something else has the keys or the state is unknown]
export async function commanderTextRefusal(
  pane: () => { readonly agent: string; readonly status: string; readonly blockedBy?: string | undefined } | undefined,
  mux: Pick<MuxAdapter, "readGrid">,
  paneId: string,
): Promise<{ readonly reason: "agent_blocked" | "not_free"; readonly detail: string } | null> {
  if (pane()?.agent !== DOGR_COMMANDER_AGENT) return null;
  const grid = await mux.readGrid(paneId, { scope: "viewport", lines: READ_LINES, styling: "strip" });
  // The state is asked after the read, which takes a while.
  const now = pane();
  if (commanderAsks(now)) return { reason: "agent_blocked", detail: COMMANDER_WORDS.asks };
  if (now === undefined || now.status === "unknown") return { reason: "not_free", detail: COMMANDER_WORDS.unknown };
  const taken = { reason: "not_free", detail: COMMANDER_WORDS.taken } as const;
  if (!grid.ok || grid.value.partial === true) return taken;
  return commanderKeysTaken(grid.value.text) || commanderBox(readRows(grid.value.text)) === "taken" ? taken : null;
}

/**
 * How long the quick read before Enter may take. A new question of the commander ignores keys for 500 ms; the rest is left for Enter itself.
 * A form that was put aside and is opened again at the computer takes keys at once. When that happens between this read and Enter, Enter can
 * answer it. Nothing here can prevent that.
 */
export const COMMANDER_LOOK_MS = 350;

/** Why a text was refused, or why Enter did not follow it. A person reads these. */
export const COMMANDER_WORDS = {
  asks: "The commander is waiting on you. Answer it on the screen, then send again.",
  draft: "The commander's box already holds a text that was typed at the computer, so nothing was typed. Send or delete that text first.",
  taken: "The commander's box does not take text now: something else on its screen has the keys, or the box is not to be seen. Nothing was typed.",
  unknown: "The commander does not say what it does, so nobody can tell whether it asks something. Nothing was typed.",
  blank: "There is nothing in this text to send. Nothing was typed.",
  slow: "The commander's screen could not be read in time. Nothing was typed.",
  changed: "The commander's screen changed while the text was typed, so Enter was not pressed. Look at its screen before you go on.",
} as const;
