// Reads the input box of the commander (`dgrm`, dogr-pi-commander) off its screen, for the Send Protocol. Upstream has no input profile
// for it, and a profile of ours would change how upstream judges every other pane without one. The hooks are stamped into
// surface/protocol.ts at release time (scripts/dogr-commander-stamp.ts).
//
// What the box looks like (`Box` in its src/ui/screen.ts, version 0.9.20): it begins in the first column, has round corners, and says
// "/ for commands" while it is empty. Beside it the agents may stand, and small windows float above everything without hiding the box:
// a visible, empty box can still be one that does not have the keys. Only the box with the keys shows a cursor, an inverse cell.
// TEST:bridge/dogr-commander-box.test.ts, scripts/dogr-commander-stamp.test.ts

import { rowText, type FrameRow } from "../web/src/lib/surface/frame.ts";
import { displayWidth } from "../web/src/lib/text-width.ts";

/** The edges of the box. A long text scrolls in it, and the edge then says how many lines are hidden. */
const TOP = /^╭─+(?: ↑ \d+ more ─+)?╮/u;
const BOTTOM = /^╰─+(?: ↓ \d+ more ─+)?╯/u;

/** What an empty box holds. The three spaces tell it from the same words typed by somebody, which begin behind one. */
const EMPTY = /^ {3}\/ for commands *$|^ *$/u;

/**
 * What only something shows that has the keys instead of the box: the cross of a window that floats, the foot of a card with buttons,
 * and the head of the agents while the arrows choose among them. It is asked only when a read has no colours and so no cursor.
 */
const TAKES_KEYS = /✕ [─━][╮┓]|╰─ (?:↑↓ scroll · )?Click, or |The arrows choose/u;

/** A line of the list of commands below the box. */
const LISTED = /^\s*(?:→\s*)?(\/[a-z]+)\s/u;

/** The box as it stands on a screen. */
interface Box {
  /** The rows between its edges, without its sides. */
  readonly inside: readonly string[];
  /** Whether lines are hidden above, or below, those that show. */
  readonly above: boolean;
  readonly below: boolean;
  /** Whether what is typed goes into it. */
  readonly hasKeys: boolean;
  /** The rows below it. */
  readonly under: readonly string[];
}

/**
 * Cuts what stands between the sides of the box out of a row.
 * @param row The text of the row; the agents may stand behind the box.
 * @param width The columns of the box.
 * @returns The text, or null when the row has no such sides.
 */
function insideOf(row: string, width: number): string | null {
  if (!row.startsWith("│")) return null;
  for (let at = row.indexOf("│", 1); at !== -1; at = row.indexOf("│", at + 1)) {
    if (displayWidth(row.slice(0, at)) === width - 1) return row.slice(1, at);
  }
  return null;
}

/**
 * Whether an inverse cell, the cursor, stands in the columns of the box.
 * @param row The row with its styles.
 * @param width The columns of the box.
 * @returns True for a cursor.
 */
function hasCursor(row: FrameRow, width: number): boolean {
  let column = 0;
  for (const run of row.segments) {
    if (run.inverse === true && column < width) return true;
    column += displayWidth(run.text);
  }
  return false;
}

/**
 * Whether a screen came with its colours. The box is drawn in one, so a screen without any style is one whose colours could not be read.
 * @param rows The rows of the screen.
 * @returns True when a cursor would show.
 */
export function hasStyles(rows: readonly FrameRow[]): boolean {
  return rows.some((row) => row.segments.some((run) => run.fg !== undefined || run.bg !== undefined || run.inverse === true));
}

/**
 * Whether a screen without colours shows something that takes the keys. The rows a reader gets are cut where a window is split, and the
 * agents stand behind that cut, so this asks the whole text.
 * @param text The screen as it was read.
 * @returns True when the box does not have the keys.
 */
// TEST:bridge/dogr-commander-box.test.ts[what takes the keys is found in a whole screen without colours]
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
  const inside: string[] = [];
  for (const text of texts.slice(top + 1, bottom)) {
    const line = insideOf(text, width);
    if (line === null) return null;
    inside.push(line);
  }
  const box = rows.slice(top + 1, bottom);
  const hasKeys = hasStyles(rows) ? box.some((row) => hasCursor(row, width)) : !texts.some((text) => TAKES_KEYS.test(text));
  return { inside, above: edge.includes("↑"), below: foot.includes("↓"), hasKeys, under: texts.slice(bottom + 1) };
}

/** Whether a text for the commander may be typed now, and why not. */
export type CommanderBox = "free" | "draft" | "taken";

/**
 * Judges the screen before a text is typed.
 * @param rows The rows of the screen.
 * @returns `free` for an empty box that has the keys, `draft` for one with a text in it, `taken` when there is no box or something else
 * has the keys.
 */
// TEST:bridge/dogr-commander-box.test.ts[only an empty box that has the keys is free]
export function commanderBox(rows: readonly FrameRow[]): CommanderBox {
  const box = findBox(rows);
  if (box === null || !box.hasKeys) return "taken";
  return box.inside.length === 1 && EMPTY.test(box.inside[0]!) ? "free" : "draft";
}

/** A text without its blanks and without the marks that only choose how a sign is drawn: the box breaks lines, and a terminal may drop the marks. */
const bare = (text: string): string => text.normalize("NFC").replace(/[\s\uFE0E\uFE0F\u200D]/gu, "");

/**
 * Whether the box holds the typed text and nothing else, so that Enter sends exactly that. It must still have the keys. Enter takes the
 * marked entry of an open list of commands, so the text has to be one of the entries then: `/s` would run `/setting`.
 * @param rows The rows of the screen, read after the text was typed into an empty box.
 * @param typed The text.
 * @returns True when Enter may follow.
 */
// TEST:bridge/dogr-commander-box.test.ts[Enter follows only when the box holds exactly the text]
export function commanderBoxHolds(rows: readonly FrameRow[], typed: string): boolean {
  const box = findBox(rows);
  if (box === null || !box.hasKeys || box.below) return false;
  const listed = box.under.flatMap((row) => LISTED.exec(row)?.[1] ?? []);
  if (listed.length > 0 && !listed.includes(typed.trim())) return false;
  const [held, whole] = [bare(box.inside.join("")), bare(typed)];
  return held !== "" && (box.above ? whole.endsWith(held) : whole === held);
}

/** What the commander says about itself, as far as a text for it goes. */
export type CommanderSays = "asks" | "ready" | "unknown";

/**
 * Tells from the reported status whether a text may go in.
 * @param read Reads the status as the Send Protocol gets it, where an agent that stopped on an error has none; undefined when nobody can.
 * @returns `asks` for an open question, `ready` for a state it reported itself, `unknown` when nobody can tell whether it asks.
 */
// TEST:bridge/dogr-commander-box.test.ts[a state is known only when it was reported]
export function commanderSays(read: (() => string | undefined) | undefined): CommanderSays {
  if (read === undefined) return "unknown";
  try {
    const status = read();
    if (status === "blocked") return "asks";
    return status === "unknown" ? "unknown" : "ready";
  } catch {
    return "unknown";
  }
}

/** How long the quick read before Enter may take. A new question of the commander ignores keys for 500 ms; the rest is left for Enter itself. */
export const COMMANDER_LOOK_MS = 350;

/** Why a text was refused, or why Enter did not follow it. A person reads these. */
export const COMMANDER_WORDS = {
  draft: "The commander's box already holds a text that was typed at the computer, so nothing was typed. Send or delete that text first.",
  taken: "The commander's box does not take text now: something else on its screen has the keys, or the box is not to be seen. Nothing was typed.",
  unknown: "The commander does not say what it does, so nobody can tell whether it asks something. Nothing was typed.",
  changed: "The commander's screen changed while the text was typed, so Enter was not pressed. Look at its screen before you go on.",
} as const;
