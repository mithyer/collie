// The text rules of the computer's clipboard (`~/.dogr/clipboard`), ported from the Dogr desktop app
// (dogr-desktop/crates/dogr-app/src/clipboard.rs). Both programs write the same folders, so a change on one side needs the other.
//
// An item's text is the only truth about its attachments: it names each by its full path, written as the computer's shell reads it, and
// a file belongs to the item while that path stands in the text ({@link scan}). Nothing here touches the disk.
// TEST:bridge/dogr-clipboard-text.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module parses an untrusted file. */
import type { JsonValue } from "./json.ts";
import { MASK, redactText } from "./redact.ts";

/** The most items one computer keeps; a save over it drops the oldest unpinned ones. */
export const MAX_ITEMS = 50;
/** The most attachments one item holds. */
export const MAX_FILES = 8;
/** The longest name given to an attachment, in characters, the extension included. */
const NAME_LIMIT = 80;
/** The longest extension that a cut name keeps, in characters, the dot included. */
const EXTENSION_LIMIT = 10;
/** The longest original name that is kept, in characters; no disk here has a longer one. */
const ORIGINAL_LIMIT = 255;
/** The version written into `item.json`. */
const META_VERSION = 1;
/** The shortest run of mask characters that counts as a masked secret; a person seldom types this many dots. */
const MASK_RUN = new RegExp(`${MASK}{8,}`, "gu");
/** The shortest masked secret that is looked for by its place: a short key keeps four characters and hides at least as many. */
const PLACED_RUN = 4;
/** How many characters before a run tell its place. */
const PLACE_CHARS = 8;

/** One attachment as `item.json` records it. */
export interface ClipFile {
  /** The file's name in the item's `files/` folder ({@link fileName} made it). */
  readonly name: string;
  /** The name it had where it came from. */
  readonly original: string;
  /** Its size in bytes. */
  readonly size: number;
}

/** What `item.json` holds, in the order the desktop writes it. */
export interface ClipMeta {
  readonly version: number;
  /** The name the person gave the item; may be empty. */
  readonly title: string;
  /** Pinned items come first and are never dropped. */
  readonly pinned: boolean;
  /** When the item was made, in milliseconds since 1970. */
  readonly created: number;
  /** When it was last saved. A save checks that it did not change since the editor read it. */
  readonly updated: number;
  /** The attachments, in the order they were added. */
  readonly files: readonly ClipFile[];
}

/** What the order and the limit of the list look at. */
export interface ClipRow {
  readonly id: string;
  readonly meta: ClipMeta;
}

/** Where one attachment's path stands in a text. */
export interface PathHit {
  readonly start: number;
  readonly end: number;
  /** The attachment's name. */
  readonly name: string;
}

/** The details of an item whose `item.json` is damaged: the text is still shown, and a save writes good details again. */
export const EMPTY_META: ClipMeta = { version: META_VERSION, title: "", pinned: false, created: 0, updated: 0, files: [] };

/** Whether a value is a whole number from 0 on, or is left out. */
function isCount(value: JsonValue | undefined): value is number | undefined {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

/** One entry of `files`, or `null` when it is damaged. */
function parseFile(value: JsonValue): ClipFile | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { name, original, size } = value;
  if (typeof name !== "string" || (original !== undefined && typeof original !== "string") || !isCount(size)) return null;
  return { name, original: original ?? "", size: size ?? 0 };
}

/**
 * Reads an `item.json`.
 * @param raw The file's text.
 * @returns The details. A field that is missing gets its default; a damaged file gives {@link EMPTY_META}, as on the desktop.
 */
// TEST:bridge/dogr-clipboard-text.test.ts[the details are read and written]
export function parseMeta(raw: string): ClipMeta {
  let value: JsonValue;
  try {
    // SAFETY: `JSON.parse` returns a JSON value by definition.
    value = JSON.parse(raw) as JsonValue;
  } catch {
    return EMPTY_META;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return EMPTY_META;
  const { version, title, pinned, created, updated, files } = value;
  if (!isCount(version) || !isCount(created) || !isCount(updated)) return EMPTY_META;
  if (title !== undefined && typeof title !== "string") return EMPTY_META;
  if (pinned !== undefined && typeof pinned !== "boolean") return EMPTY_META;
  if (files !== undefined && !Array.isArray(files)) return EMPTY_META;
  const parsed = (files ?? []).map(parseFile);
  const good = parsed.filter((file) => file !== null);
  if (good.length !== parsed.length) return EMPTY_META;
  return { version: version ?? META_VERSION, title: title ?? "", pinned: pinned ?? false, created: created ?? 0, updated: updated ?? 0, files: good };
}

/**
 * Writes an `item.json`, byte for byte as the desktop does (two blanks, no line break at the end).
 * @param meta The details.
 * @returns The file's text.
 */
// TEST:bridge/dogr-clipboard-text.test.ts[the details are read and written]
export function metaText(meta: ClipMeta): string {
  const files = meta.files.map(({ name, original, size }) => ({ name, original, size }));
  return JSON.stringify({ version: meta.version, title: meta.title, pinned: meta.pinned, created: meta.created, updated: meta.updated, files }, null, 2);
}

/**
 * Whether a text is an item id, which is also the name of its folder.
 * @param text The text.
 * @returns True for eight lowercase hex digits.
 */
export function isId(text: string): boolean {
  return /^[0-9a-f]{8}$/u.test(text) && text.length === 8;
}

/**
 * Whether a text can be the name of an attachment.
 * @param name The name.
 * @returns True when it has no folder part, is not hidden, not empty, and holds no control character.
 */
export function isFileName(name: string): boolean {
  return name !== "" && !name.startsWith(".") && !/[/\\\p{Cc}]/u.test(name) && Buffer.byteLength(name) <= 255;
}

/** Compares two texts by their characters' numbers, never by a language's order. */
function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Puts items in the order of the list.
 * @param items The items.
 * @returns A new list: pinned first, then the most recently saved.
 */
// TEST:bridge/dogr-clipboard-text.test.ts[pinned items come first and the oldest unpinned go]
export function ordered<T extends ClipRow>(items: readonly T[]): T[] {
  return items.toSorted((a, b) => Number(b.meta.pinned) - Number(a.meta.pinned) || b.meta.updated - a.meta.updated || compare(a.id, b.id));
}

/**
 * The items to drop so that at most {@link MAX_ITEMS} are left.
 * @param items Every item of the computer.
 * @param keep The id of the item just saved, which never goes.
 * @returns The ids of the oldest unpinned items, the oldest first.
 */
// TEST:bridge/dogr-clipboard-text.test.ts[pinned items come first and the oldest unpinned go]
export function toDrop(items: readonly ClipRow[], keep: string): string[] {
  const extra = Math.max(0, items.length - MAX_ITEMS);
  const candidates = items.filter((item) => !item.meta.pinned && item.id !== keep);
  return candidates
    .toSorted((a, b) => a.meta.updated - b.meta.updated || compare(a.id, b.id))
    .slice(0, extra)
    .map((item) => item.id);
}

/**
 * The `updated` time of a save: the clock, but always later than the time before, because the check before a save compares them.
 * @param previous The item's `updated` before this save.
 * @param now The clock.
 * @returns The new time.
 */
// TEST:bridge/dogr-clipboard-text.test.ts[a save is always later]
export function nextUpdated(previous: number, now: number): number {
  return Math.max(now, previous + 1);
}

/** Splits a name into its stem and its extension (with the dot; empty when there is none). */
function splitExtension(name: string): readonly [string, string] {
  const at = name.lastIndexOf(".");
  return at > 0 ? [name.slice(0, at), name.slice(at)] : [name, ""];
}

/**
 * The name an attachment gets in the item's folder.
 * @param original The file's name where it came from.
 * @returns The name with every character that a shell would read as something else made a `-`, letters of any language kept, cut to
 *   {@link NAME_LIMIT} characters with a short extension kept. Never empty, never hidden.
 */
// TEST:bridge/dogr-clipboard-text.test.ts[file names are safe for a shell]
export function fileName(original: string): string {
  const safe = original.replace(/[^\p{Alphabetic}\p{N}._-]/gu, "-").replace(/-{2,}/gu, "-");
  const trimmed = safe.replace(/^[.-]+/u, "").replace(/-+$/u, "");
  const name = trimmed === "" ? "file" : trimmed;
  if (Array.from(name).length <= NAME_LIMIT) return name;
  const [stem, full] = splitExtension(name);
  const extension = Array.from(full).length <= EXTENSION_LIMIT ? full : "";
  const room = NAME_LIMIT - Array.from(extension).length;
  return `${Array.from(stem).slice(0, room).join("").replace(/[.-]+$/u, "")}${extension}`;
}

/** The name a file had where it came from, cut so that a few of them never make the details too big to be read again. */
// TEST:bridge/dogr-clipboard-text.test.ts[file names are safe for a shell]
export function originalName(original: string): string {
  return Array.from(original).slice(0, ORIGINAL_LIMIT).join("");
}

/**
 * A name that no other attachment of the item has.
 * @param name The wished name (from {@link fileName}).
 * @param taken The names in use.
 * @returns `name`, else `stem-2.ext`, `stem-3.ext`, and so on. Upper and lower case count as the same, as on a Mac's disk.
 */
// TEST:bridge/dogr-clipboard-text.test.ts[file names are safe for a shell]
export function uniqueName(name: string, taken: readonly string[]): string {
  const used = new Set(taken.map((one) => one.toLowerCase()));
  const [stem, extension] = splitExtension(name);
  let candidate = name;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${stem}-${String(n)}${extension}`;
  return candidate;
}

/**
 * The full path of an attachment as the text names it.
 * @param root The clipboard's folder.
 * @param id The item's id.
 * @param name The attachment's name.
 * @returns `<root>/<id>/files/<name>`, in single quotes when the shell needs them. Collie runs on macOS and Linux only, so the desktop's
 *   Windows form has no twin here.
 */
// TEST:bridge/dogr-clipboard-text.test.ts[a path is quoted only when it must]
export function pathText(root: string, id: string, name: string): string {
  const path = `${root.replace(/\/+$/u, "")}/${id}/files/${name}`;
  return /^[\p{Alphabetic}\p{N}/._\-+,:@%=]*$/u.test(path) ? path : `'${path.replaceAll("'", String.raw`'\''`)}'`;
}

/** Whether a character next to an unquoted path makes it part of a longer name. */
function isNameChar(char: string | undefined): boolean {
  return char !== undefined && /^[\p{Alphabetic}\p{N}_\-/\\]$/u.test(char);
}

/** Whether the unquoted path at `start..end` stands alone: `a.png` counts before a full stop, but not inside `a.png.txt`. */
function standsAlone(text: string, start: number, end: number): boolean {
  // By whole characters: one outside the basic plane takes two places.
  const before = Array.from(text.slice(Math.max(0, start - 2), start)).at(-1);
  if (before === "." || isNameChar(before)) return false;
  const [next, second] = Array.from(text.slice(end, end + 3));
  return next === "." ? !isNameChar(second) : !isNameChar(next);
}

/**
 * Finds the paths of the attachments in a text.
 * @param text The text.
 * @param paths Each attachment's name and the text of its path ({@link pathText}).
 * @returns Every path found, in the order of the text, never overlapping; at one place the longer path wins.
 */
// TEST:bridge/dogr-clipboard-text.test.ts[the paths in a text are found whole]
export function scan(text: string, paths: ReadonlyMap<string, string>): PathHit[] {
  const found: PathHit[] = [];
  for (const [name, path] of paths) {
    if (path === "") continue;
    const quoted = path.startsWith("'");
    for (let start = text.indexOf(path); start !== -1; start = text.indexOf(path, start + path.length)) {
      const end = start + path.length;
      if (quoted || standsAlone(text, start, end)) found.push({ start, end, name });
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: PathHit[] = [];
  for (const hit of found) if ((kept.at(-1)?.end ?? 0) <= hit.start) kept.push(hit);
  return kept;
}

/**
 * Writes other paths in place of the paths of a text, for a copy whose files are in another folder.
 * @param text The text.
 * @param found Where the old paths are ({@link scan}).
 * @param newPath The new text of an attachment's path, by its name.
 * @returns The text with the paths replaced.
 */
// TEST:bridge/dogr-clipboard-text.test.ts[the paths in a text are found whole]
export function rewrite(text: string, found: readonly PathHit[], newPath: (name: string) => string): string {
  let out = "";
  let from = 0;
  for (const { start, end, name } of found) {
    out += text.slice(from, start) + newPath(name);
    from = end;
  }
  return out + text.slice(from);
}

/** The name of a run of dots: its length and the characters before it. */
function placed(length: number, before: string): string {
  return `${String(length)} ${before}`;
}

/** Every run of dots in a text. */
function dotRuns(text: string): { readonly start: number; readonly length: number; readonly before: string }[] {
  return Array.from(text.matchAll(new RegExp(`${MASK}+`, "gu")), ({ 0: run, index }) => ({
    start: index,
    length: run.length,
    before: text.slice(Math.max(0, index - PLACE_CHARS), index),
  }));
}

/** How often each run of dots stands in a text, by {@link placed}. */
function countRuns(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { length, before } of dotRuns(text)) counts.set(placed(length, before), (counts.get(placed(length, before)) ?? 0) + 1);
  return counts;
}

/**
 * Whether a text that comes back from a phone carries the dots of a masked secret: saved, they would replace the real one.
 * @param stored The text on the disk.
 * @param incoming The text to save.
 * @returns True when `incoming` is the masked form of `stored`; when it holds a long run of dots that the mask puts into `stored` and that
 *   is not in `stored` itself; or when dots stand where the mask puts them, after the same characters and as many of them, one more or one
 *   less. Other dots are a person's own. This looks at the texts alone and not at this bridge's switch, because a crew lead may have
 *   masked the list.
 */
// TEST:bridge/dogr-clipboard-text.test.ts[dots are never taken for the secret they hide]
export function carriesMask(stored: string, incoming: string): boolean {
  const masked = redactText(stored);
  if (masked === stored || incoming === stored) return false;
  if (incoming === masked) return true;
  const own = new Set(stored.match(MASK_RUN));
  const runs = new Set(incoming.match(MASK_RUN));
  if ((masked.match(MASK_RUN) ?? []).some((run) => !own.has(run) && runs.has(run))) return true;

  const [was, is] = [countRuns(stored), countRuns(incoming)];
  return dotRuns(masked).some(({ start, length, before }) => {
    // The mask keeps every place, so dots that are in both texts are the person's.
    if (length < PLACED_RUN || stored.slice(start, start + length) === MASK.repeat(length)) return false;
    return [length - 1, length, length + 1].some((near) => (is.get(placed(near, before)) ?? 0) > (was.get(placed(near, before)) ?? 0));
  });
}
