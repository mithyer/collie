// The computer's clipboard on its disk: `~/.dogr/clipboard/<id>/` with `text.txt`, `item.json` and `files/`. The Dogr desktop app keeps
// the same folders (dogr-desktop/crates/dogr-app/src/clip_store.rs, and `write_item` and `forget` in clip_panel.rs); this is a port of its
// rules, so a change on one side needs the other.
//
// SAFETY OF THE DISK. Ids and names are checked again here, whoever calls. Inside the clipboard's folder no symbolic link is followed, to
// read or to write. `~/.dogr` and the clipboard's folder themselves may be links: a person may keep them elsewhere, and the desktop follows
// them too. The text is written before the details, each through a part file and a rename, so a reader never sees half an item. An
// attachment is never written over.
//
// The changes of this process run one after another. Against the desktop only the check of `updated` right before a write protects, as
// between two windows of the desktop.
// TEST:bridge/dogr-clipboard-store.test.ts
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  carriesMask,
  EMPTY_META,
  fileName,
  isFileName,
  isId,
  MAX_FILES,
  metaText,
  nextUpdated,
  ordered,
  originalName,
  parseMeta,
  pathText,
  rewrite,
  scan,
  toDrop,
  uniqueName,
  type ClipFile,
  type ClipMeta,
  type ClipRow,
} from "./dogr-clipboard-text.ts";

/** The longest title and text together that a phone reads whole and may save, in bytes. */
export const TEXT_LIMIT = 200_000;
/** How much of a longer text a listing reads, in bytes: enough for the start of it, and for the mask to see what stands there. */
const LONG_TEXT_READ = 65_536;
/** The longest text that is copied or compared, in bytes. */
const WHOLE_TEXT_LIMIT = 16_000_000;
/** The biggest `item.json` that is read, in bytes; a real one is a few hundred. */
const META_LIMIT = 262_144;
/** The biggest attachment that is read, in bytes: the biggest one the desktop keeps. */
export const FILE_LIMIT = 25_000_000;
/**
 * The most files in an item's folder. More than {@link MAX_FILES}, because a file whose path was deleted stays until the item is left;
 * the limit of the item itself is the phone's to keep, which alone knows the text being typed.
 */
const FOLDER_FILES = MAX_FILES * 2;

/** Why the clipboard did not do something. */
export type ClipCode =
  /** An id or a name that the clipboard would not make. */
  | "invalid"
  /** The item or the file is not there (any more). */
  | "gone"
  /** The item was changed or removed since the phone read it. */
  | "conflict"
  /** The text carries the dots of a masked secret. */
  | "masked"
  /** The text is too long for a phone. */
  | "too_long"
  /** The item has too many files. */
  | "too_many"
  /** The file is too big. */
  | "too_large"
  /** A symbolic link, or something that is no plain file or folder, stands where the item should be. */
  | "refused"
  /** The disk did not do it. */
  | "failed";

/** A refusal of the store. It never carries a path or a text. */
export class ClipError extends Error {
  /** Why. */
  readonly code: ClipCode;

  /** @param code Why. */
  constructor(code: ClipCode) {
    super(code);
    this.code = code;
  }
}

/** An item as the listing reads it. */
export interface ClipItem extends ClipRow {
  /** The whole text, or its start when `long` is true. */
  readonly text: string;
  /** Whether title and text together are over {@link TEXT_LIMIT}, which is when {@link ClipboardStore.save} refuses a change of the item. */
  readonly long: boolean;
}

/** A file that the phone added since the item was opened. */
export interface AddedFile {
  /** Its name in the item. */
  readonly name: string;
  /** Its name where it came from. */
  readonly original: string;
}

/** What a save writes. */
export interface SaveRequest {
  readonly id: string;
  /** The item's `updated` as the phone read it; `null` for an item that was never saved. */
  readonly base: number | null;
  readonly title: string;
  readonly text: string;
  /** `normal` refuses a change made elsewhere, `overwrite` writes over it, `new` makes another item of it. */
  readonly mode: "normal" | "overwrite" | "new";
  /** The id of the other item for `new`; without it one is made here. */
  readonly to: string | undefined;
  readonly files: readonly AddedFile[];
}

/** What was written. */
export interface SavedItem {
  readonly id: string;
  readonly updated: number;
  /** The files the text names, in their order. */
  readonly files: readonly ClipFile[];
  /** The files that are still in the folder and that the text no longer names; `leave` removes them. */
  readonly unnamed: readonly string[];
}

/** What a copy is made of. */
interface CopySource {
  readonly id: string;
  readonly to: string | undefined;
  readonly title: string;
  readonly text: string;
  readonly files: readonly ClipFile[];
}

/** What stands at a path. */
type Kind = "none" | "file" | "folder" | "other";

/** The system's code of an error, such as `ENOENT`. */
function codeOf<T>(error: T): string {
  return error instanceof Error && "code" in error ? String(error.code) : "";
}

/** Runs something and turns an error of the disk into `failed`, without its words: they name the path. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw error instanceof ClipError ? error : new ClipError("failed");
  }
}

/** What stands at a path, without following a link. */
async function kindOf(path: string): Promise<Kind> {
  try {
    const info = await lstat(path);
    if (info.isFile()) return "file";
    return info.isDirectory() ? "folder" : "other";
  } catch (error) {
    if (codeOf(error) === "ENOENT") return "none";
    throw error;
  }
}

/** Whether a folder is there; anything else in its place is refused. */
async function folderThere(path: string): Promise<boolean> {
  const kind = await kindOf(path);
  if (kind !== "none" && kind !== "folder") throw new ClipError("refused");
  return kind === "folder";
}

/**
 * Reads the start of a plain file.
 * @param path The file.
 * @param limit The most bytes to read.
 * @returns The bytes and the size of the whole file; `null` when it is not there.
 */
async function readStart(path: string, limit: number): Promise<{ readonly bytes: Buffer; readonly size: number } | null> {
  const kind = await kindOf(path);
  if (kind === "none") return null;
  if (kind !== "file") throw new ClipError("refused");
  // The flags close the gap after the look above: a link put there since then fails the open, and a pipe does not hold it.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new ClipError("refused");
    const bytes = Buffer.alloc(Math.min(info.size, limit));
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return { bytes: bytes.subarray(0, filled), size: info.size };
  } finally {
    await file.close();
  }
}

/** Makes a folder that only its owner can open, as the desktop does. */
async function privateFolder(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

/** Writes a file through a part file beside it, which is moved over it at the end. */
async function replaceFile(path: string, text: string): Promise<void> {
  const kind = await kindOf(path);
  if (kind !== "none" && kind !== "file") throw new ClipError("refused");
  const part = `${path}.dogr-part.${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(part, text, { flag: "wx", mode: 0o600 });
    await rename(part, path);
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
}

/** The size of a title and a text, in bytes. */
function sizeOf(title: string, text: string): number {
  return Buffer.byteLength(title) + Buffer.byteLength(text);
}

/** The clipboard's folder of the person this bridge runs as. */
export function clipboardRoot(): string {
  return join(homedir(), ".dogr", "clipboard");
}

/** The clipboard of this computer. */
// TEST:bridge/dogr-clipboard-store.test.ts
export class ClipboardStore {
  /** The last change; the next one waits for it. */
  private last: Promise<void> = Promise.resolve();

  /**
   * @param root The clipboard's folder.
   * @param now The clock, in milliseconds since 1970; only tests give another.
   */
  constructor(
    readonly root: string,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Lists every item.
   * @returns The items in the order of the list. A folder without details is no item, and one that cannot be read is left out.
   * @throws ClipError `failed` when the folder itself cannot be read.
   */
  async list(): Promise<ClipItem[]> {
    const rows = await guarded(() => this.rows());
    const items = await Promise.all(
      rows.map(async ({ id, meta }): Promise<ClipItem | null> => {
        try {
          const read = await readStart(join(this.root, id, "text.txt"), TEXT_LIMIT);
          const text = read?.bytes.toString("utf8") ?? "";
          const long = (read?.size ?? 0) > TEXT_LIMIT || sizeOf(meta.title, text) > TEXT_LIMIT;
          return { id, meta, text: long ? (read?.bytes.subarray(0, LONG_TEXT_READ).toString("utf8") ?? "") : text, long };
        } catch {
          return null;
        }
      }),
    );
    return ordered(items.filter((item) => item !== null));
  }

  /**
   * Saves an item, and drops the oldest unpinned ones over the limit.
   *
   * A save whose title and text already stand there succeeds whatever `base` says: on a mobile network the answer to the save that wrote
   * them may have been lost, and the next try must not look like a change made elsewhere.
   * @param wish What to save.
   * @returns What stands there now.
   * @throws ClipError `conflict`, `masked`, `too_long`, or one of the disk.
   */
  save(wish: SaveRequest): Promise<SavedItem> {
    return this.change(async () => {
      const { id, base, text, mode } = wish;
      const title = wish.title.trim();
      if (sizeOf(title, text) > TEXT_LIMIT) throw new ClipError("too_long");
      const meta = await this.meta(id);
      const stored = meta === null ? "" : await this.text(id);
      if (meta !== null && (carriesMask(stored, text) || carriesMask(meta.title, title))) throw new ClipError("masked");
      const known = await this.known(id, meta ?? EMPTY_META, wish.files);
      const named = this.named(id, text, known);
      if (mode === "new") return this.copy({ id, to: wish.to, title, text, files: named });

      const same = meta !== null && meta.title === title && stored === text;
      if (mode === "normal" && !same) {
        if (base !== (meta?.updated ?? null)) throw new ClipError("conflict");
        // The phone only has the start of such an item, so what it sends cannot be a change of the whole.
        if (meta !== null && sizeOf(meta.title, stored) > TEXT_LIMIT) throw new ClipError("too_long");
      }
      const kept = new Set(named.map((file) => file.name));
      const unnamed = await this.unnamed(id, [...(meta?.files ?? []), ...wish.files].map((file) => file.name).filter((name) => !kept.has(name)));
      if (same && meta.files.length === named.length && meta.files.every((file) => kept.has(file.name))) return { id, updated: meta.updated, files: meta.files, unnamed };

      const now = this.now();
      const created = meta !== null && meta.created > 0 ? meta.created : now;
      const updated = nextUpdated(meta?.updated ?? base ?? 0, now);
      await this.write(id, text, { version: EMPTY_META.version, title, pinned: meta?.pinned ?? false, created, updated, files: named });
      await this.prune(id);
      return { id, updated, files: named, unnamed };
    });
  }

  /**
   * Pins an item or takes its pin away. Only the details are written, and `updated` stays, so an editor that is open elsewhere sees no
   * change.
   * @param id The item.
   * @param pinned Whether it is pinned from now on.
   */
  pin(id: string, pinned: boolean): Promise<void> {
    return this.change(async () => {
      const meta = await this.meta(id);
      if (meta === null) throw new ClipError("gone");
      if (meta.pinned !== pinned) await replaceFile(join(this.root, id, "item.json"), metaText({ ...meta, pinned }));
    });
  }

  /**
   * Makes a copy of an item with files of its own, which the copy's text names.
   * @param id The item.
   * @param to The id of the copy; without it one is made here.
   * @returns The copy.
   */
  duplicate(id: string, to?: string): Promise<SavedItem> {
    return this.change(async () => {
      const meta = await this.meta(id);
      if (meta === null) throw new ClipError("gone");
      return this.copy({ id, to, title: meta.title, text: await this.text(id), files: meta.files.filter((file) => isFileName(file.name)) });
    });
  }

  /**
   * Removes an item with its files. An item that is not there counts as removed.
   * @param id The item.
   */
  remove(id: string): Promise<void> {
    return this.change(() => this.drop(id));
  }

  /**
   * Cleans up after an editor is closed.
   * @param id The item. One that was never saved goes with its whole folder.
   * @param names The files that the editor added or whose paths it deleted. One that the saved item names stays.
   */
  leave(id: string, names: readonly string[]): Promise<void> {
    return this.change(async () => {
      if (!names.every(isFileName)) throw new ClipError("invalid");
      const meta = await this.meta(id);
      if (meta === null) return this.drop(id);
      if (!(await folderThere(join(this.root, id, "files")))) return;
      const kept = new Set(meta.files.map((file) => file.name));
      // The text is the truth: it also counts where the details are damaged.
      const known = names.map((name) => ({ name, original: "", size: 0 }));
      for (const { name } of this.named(id, await this.text(id), known)) kept.add(name);
      for (const name of names) if (!kept.has(name)) await rm(join(this.root, id, "files", name), { force: true });
    });
  }

  /**
   * Adds a file to an item, which may not be saved yet.
   * @param id The item.
   * @param original The file's name where it came from.
   * @param bytes Its content.
   * @returns Its name in the item and its size.
   */
  add(id: string, original: string, bytes: Uint8Array): Promise<ClipFile> {
    return this.change(async () => {
      const folder = join(this.root, this.checked(id), "files");
      const taken = await this.onDisk(id);
      if (taken.length >= FOLDER_FILES) throw new ClipError("too_many");
      taken.push(...((await this.meta(id))?.files ?? []).map((file) => file.name));
      const name = uniqueName(fileName(original), taken);
      if (!isFileName(name)) throw new ClipError("invalid");
      await this.itemFolder(id);
      await privateFolder(folder);
      const path = join(folder, name);
      const file = await open(path, "wx", 0o600);
      try {
        await file.writeFile(bytes);
      } catch (error) {
        await rm(path, { force: true });
        throw error;
      } finally {
        await file.close();
      }
      return { name, original: originalName(original), size: bytes.byteLength };
    });
  }

  /**
   * Reads a file of an item.
   * @param id The item.
   * @param name The file.
   * @returns Its bytes.
   */
  read(id: string, name: string): Promise<Buffer<ArrayBufferLike>> {
    return guarded(async () => {
      if (!isFileName(name)) throw new ClipError("invalid");
      const item = join(this.root, this.checked(id));
      if (!(await folderThere(item)) || !(await folderThere(join(item, "files")))) throw new ClipError("gone");
      const read = await readStart(join(item, "files", name), FILE_LIMIT);
      if (read === null) throw new ClipError("gone");
      if (read.size > FILE_LIMIT) throw new ClipError("too_large");
      return read.bytes;
    });
  }

  /** Runs a change after the ones before it. */
  private change<T>(run: () => Promise<T>): Promise<T> {
    const done = this.last.then(() => guarded(run));
    this.last = done.then(
      () => undefined,
      () => undefined,
    );
    return done;
  }

  /** The id, or a refusal of what is none. */
  private checked(id: string): string {
    if (!isId(id)) throw new ClipError("invalid");
    return id;
  }

  /** The details of an item; `null` when it is not there or was never saved. */
  private async meta(id: string): Promise<ClipMeta | null> {
    const folder = join(this.root, this.checked(id));
    if (!(await folderThere(folder))) return null;
    const read = await readStart(join(folder, "item.json"), META_LIMIT);
    if (read === null) return null;
    return read.size > META_LIMIT ? EMPTY_META : parseMeta(read.bytes.toString("utf8"));
  }

  /** The whole text of an item; empty when it has none. */
  private async text(id: string): Promise<string> {
    const read = await readStart(join(this.root, id, "text.txt"), WHOLE_TEXT_LIMIT);
    if (read !== null && read.size > WHOLE_TEXT_LIMIT) throw new ClipError("too_long");
    return read?.bytes.toString("utf8") ?? "";
  }

  /** Every item without its text. One that cannot be read is left out. */
  private async rows(): Promise<ClipRow[]> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch (error) {
      // No folder yet is an empty clipboard.
      if (codeOf(error) === "ENOENT") return [];
      throw error;
    }
    const rows = await Promise.all(
      names.filter(isId).map(async (id): Promise<ClipRow | null> => {
        const meta = await this.meta(id).catch(() => null);
        return meta === null ? null : { id, meta };
      }),
    );
    return rows.filter((row) => row !== null);
  }

  /** The names of the plain files in an item's folder. */
  private async onDisk(id: string): Promise<string[]> {
    const item = join(this.root, this.checked(id));
    if (!(await folderThere(item)) || !(await folderThere(join(item, "files")))) return [];
    const entries = await readdir(join(item, "files"), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && isFileName(entry.name))
      .map((entry) => entry.name)
      .toSorted();
  }

  /** Every file a text may name: those of the details, then those the phone added, then whatever else is in the folder. */
  private async known(id: string, meta: ClipMeta, added: readonly AddedFile[]): Promise<ClipFile[]> {
    const known = new Map(meta.files.filter((file) => isFileName(file.name)).map((file) => [file.name, file]));
    const there = await this.onDisk(id);
    const originals = new Map(added.map((file) => [file.name, file.original]));
    for (const name of [...added.map((file) => file.name).filter((one) => there.includes(one)), ...there]) {
      if (known.has(name)) continue;
      const { size } = await lstat(join(this.root, id, "files", name));
      known.set(name, { name, original: originalName(originals.get(name) ?? name), size });
    }
    return [...known.values()];
  }

  /** The files whose paths stand in a text. */
  private named(id: string, text: string, known: readonly ClipFile[]): ClipFile[] {
    const paths = new Map(known.map((file) => [file.name, pathText(this.root, id, file.name)]));
    const found = new Set(scan(text, paths).map((hit) => hit.name));
    return known.filter((file) => found.has(file.name));
  }

  /** Those of some names that are in the item's folder, each once. */
  private async unnamed(id: string, names: readonly string[]): Promise<string[]> {
    const there = names.length === 0 ? [] : await this.onDisk(id);
    return [...new Set(names)].filter((name) => there.includes(name));
  }

  /** Makes an item's folder, and everything above it private. */
  private async itemFolder(id: string): Promise<string> {
    const folder = join(this.root, this.checked(id));
    await privateFolder(dirname(this.root));
    await privateFolder(this.root);
    await folderThere(folder);
    await privateFolder(folder);
    return folder;
  }

  /** Writes an item: the details last, because only they make the folder an item. */
  private async write(id: string, text: string, meta: ClipMeta): Promise<void> {
    const details = metaText(meta);
    // Such details would be read as damaged ones: a title may grow sixfold when it is escaped.
    if (Buffer.byteLength(details) > META_LIMIT) throw new ClipError("too_long");
    const folder = await this.itemFolder(id);
    await replaceFile(join(folder, "text.txt"), text);
    await replaceFile(join(folder, "item.json"), details);
  }

  /** Removes an item's folder. */
  private async drop(id: string): Promise<void> {
    const folder = join(this.root, this.checked(id));
    if (await folderThere(folder)) await rm(folder, { recursive: true, force: true });
  }

  /** Drops the oldest unpinned items over the limit. What cannot be removed stays until the next save. */
  private async prune(keep: string): Promise<void> {
    for (const id of toDrop(await this.rows(), keep)) await this.drop(id).catch(() => undefined);
  }

  /** An id that no folder has. */
  private async freeId(): Promise<string> {
    for (;;) {
      const id = randomBytes(4).toString("hex");
      if ((await kindOf(join(this.root, id))) === "none") return id;
    }
  }

  /** Writes another item with files of its own. The same copy made twice under one id is one copy. */
  private async copy(source: CopySource): Promise<SavedItem> {
    const { id, title, files } = source;
    const to = source.to ?? (await this.freeId());
    if (this.checked(to) === id) throw new ClipError("invalid");
    const paths = new Map(files.map((file) => [file.name, pathText(this.root, id, file.name)]));
    const text = rewrite(source.text, scan(source.text, paths), (name) => pathText(this.root, to, name));
    const there = await this.meta(to);
    if (there !== null) {
      if (there.title !== title || (await this.text(to)) !== text) throw new ClipError("conflict");
      return { id: to, updated: there.updated, files: there.files, unnamed: [] };
    }
    // What a broken try before this one left.
    await this.drop(to);
    try {
      const folder = await this.itemFolder(to);
      if (files.length > 0) {
        if (!(await folderThere(join(this.root, id))) || !(await folderThere(join(this.root, id, "files")))) throw new ClipError("gone");
        await privateFolder(join(folder, "files"));
      }
      for (const { name } of files) {
        const from = join(this.root, id, "files", name);
        const kind = await kindOf(from);
        if (kind !== "file") throw new ClipError(kind === "none" ? "gone" : "refused");
        await copyFile(from, join(folder, "files", name), constants.COPYFILE_EXCL);
      }
      const now = this.now();
      await this.write(to, text, { version: EMPTY_META.version, title, pinned: false, created: now, updated: now, files });
      await this.prune(to);
      return { id: to, updated: now, files, unnamed: [] };
    } catch (error) {
      await this.drop(to).catch(() => undefined);
      throw error;
    }
  }
}
