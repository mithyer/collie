// The clipboard's folder, always one in a temporary place: never the real `~/.dogr` of the person who runs the tests.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClipboardStore, ClipError, FILE_LIMIT, TEXT_LIMIT, type SaveRequest } from "./dogr-clipboard-store.ts";
import { redactText } from "./redact.ts";

const ID = "0a1b2c3d";
const OTHER = "0000000f";
/** A made-up token in a shape that the mask knows. */
const SECRET = `ghp_${"a1B2".repeat(9)}`;

let home = "";
let root = "";
let now = 1_000;
let store: ClipboardStore;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "dogr-clipboard-")));
  root = join(home, ".dogr", "clipboard");
  now = 1_000;
  store = new ClipboardStore(root, () => now);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** A save with only the named fields changed. */
const wish = (more: Partial<SaveRequest>): SaveRequest => ({ id: ID, base: null, title: "", text: "text", mode: "normal", to: undefined, files: [], ...more });
/** The path of a file of an item. */
const at = (id: string, ...parts: string[]): string => join(root, id, ...parts);
const contents = (...path: [string, ...string[]]): string => readFileSync(at(...path), "utf8");

/** The code of the refusal a call ends with. */
async function refusal<T>(run: Promise<T>): Promise<string> {
  try {
    await run;
  } catch (error) {
    if (error instanceof ClipError) return error.code;
    throw error;
  }
  return "none";
}

/** Writes an item in the very bytes of the desktop. */
function desktopItem(id: string, title: string, text: string, updated: number, pinned = false, files: readonly { name: string; original: string; size: number }[] = []): string {
  mkdirSync(at(id, "files"), { recursive: true, mode: 0o700 });
  for (const file of files) writeFileSync(at(id, "files", file.name), "x".repeat(file.size));
  const details = JSON.stringify({ version: 1, title, pinned, created: 7, updated, files }, null, 2);
  writeFileSync(at(id, "text.txt"), text);
  writeFileSync(at(id, "item.json"), details);
  return details;
}

describe("listing", () => {
  test("no folder is an empty clipboard, and reading makes none", async () => {
    expect(await store.list()).toEqual([]);
    expect(existsSync(join(home, ".dogr"))).toBe(false);
  });

  test("only whole items are listed, in the order of the desktop", async () => {
    desktopItem(ID, "one", "1", 10);
    desktopItem(OTHER, "two", "2", 5, true);
    // Attachments of an item that is open and unsaved, a folder that is none of ours, and damaged details.
    mkdirSync(at("11111111", "files"), { recursive: true });
    mkdirSync(at("Backup"));
    desktopItem("22222222", "", "still there", 1);
    writeFileSync(at("22222222", "item.json"), "{nope");
    expect((await store.list()).map(({ id, text }) => [id, text])).toEqual([[OTHER, "2"], [ID, "1"], ["22222222", "still there"]]);
  });

  test("a text that is too long comes with its start", async () => {
    desktopItem(ID, "", "x".repeat(TEXT_LIMIT + 1), 1);
    desktopItem(OTHER, "", "y".repeat(TEXT_LIMIT), 1);
    const byId = new Map((await store.list()).map((item) => [item.id, item]));
    expect([byId.get(ID)?.long, byId.get(ID)?.text.length]).toEqual([true, 65_536]);
    expect([byId.get(OTHER)?.long, byId.get(OTHER)?.text.length]).toEqual([false, TEXT_LIMIT]);
  });

  test("an item is too long in the list exactly when a shorter text is refused", async () => {
    for (const [size, long] of [[TEXT_LIMIT - 4, false], [TEXT_LIMIT - 3, true]] as const) {
      desktopItem(ID, "four", "x".repeat(size), 10);
      expect((await store.list())[0]?.long).toBe(long);
      const save = store.save(wish({ base: 10, title: "four", text: "short" }));
      if (long) expect(await refusal(save)).toBe("too_long");
      else expect((await save).id).toBe(ID);
    }
  });
});

describe("saving", () => {
  test("an item of the desktop is written back unchanged but for its time", async () => {
    const files = [{ name: "a.png", original: "A (1).png", size: 3 }];
    const path = at(ID, "files", "a.png");
    const details = desktopItem(ID, "Notes", `see ${path}`, 10, true, files);
    const saved = await store.save(wish({ base: 10, title: "Notes", text: `look: ${path}` }));
    expect(saved).toEqual({ id: ID, updated: 1_000, files, unnamed: [] });
    expect(contents(ID, "item.json")).toBe(details.replace('"updated": 10', '"updated": 1000'));
    expect(contents(ID, "text.txt")).toBe(`look: ${path}`);
    expect(readdirSync(at(ID)).toSorted()).toEqual(["files", "item.json", "text.txt"]);
  });

  test("a new item is private to its owner", async () => {
    const saved = await store.save(wish({ title: "  Title ", text: "line\n" }));
    expect(saved).toEqual({ id: ID, updated: 1_000, files: [], unnamed: [] });
    expect(contents(ID, "text.txt")).toBe("line\n");
    expect(JSON.parse(contents(ID, "item.json"))).toEqual({ version: 1, title: "Title", pinned: false, created: 1_000, updated: 1_000, files: [] });
    for (const folder of [join(home, ".dogr"), root, at(ID)]) expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(at(ID, "text.txt")).mode & 0o777).toBe(0o600);
  });

  test("a change made elsewhere is a conflict, which can be written over or kept as another item", async () => {
    desktopItem(ID, "", "theirs", 20);
    expect(await refusal(store.save(wish({ base: 10, text: "mine" })))).toBe("conflict");
    expect(await refusal(store.save(wish({ base: null, text: "mine" })))).toBe("conflict");
    expect(contents(ID, "text.txt")).toBe("theirs");
    // Removed on the computer while it was open on the phone.
    expect(await refusal(store.save(wish({ id: OTHER, base: 10, text: "mine" })))).toBe("conflict");

    const copy = await store.save(wish({ base: 10, text: "mine", mode: "new", to: OTHER }));
    expect([copy.id, contents(ID, "text.txt"), contents(OTHER, "text.txt")]).toEqual([OTHER, "theirs", "mine"]);
    now = 15;
    expect((await store.save(wish({ base: 10, text: "mine", mode: "overwrite" }))).updated).toBe(21);
    expect(contents(ID, "text.txt")).toBe("mine");
  });

  test("the same save again succeeds and changes nothing", async () => {
    const first = await store.save(wish({ text: "once" }));
    const details = contents(ID, "item.json");
    now = 2_000;
    expect(await store.save(wish({ text: "once" }))).toEqual(first);
    expect(contents(ID, "item.json")).toBe(details);
    // The same copy twice is one copy, and another text under that id is refused.
    const copy = await store.save(wish({ base: 1_000, text: "two", mode: "new", to: OTHER }));
    expect(await store.save(wish({ base: 1_000, text: "two", mode: "new", to: OTHER }))).toEqual(copy);
    expect(await refusal(store.save(wish({ base: 1_000, text: "three", mode: "new", to: OTHER })))).toBe("conflict");
  });

  test("two saves of one version at once: one wins, the other is a conflict", async () => {
    desktopItem(ID, "", "start", 10);
    const answers = await Promise.all([refusal(store.save(wish({ base: 10, text: "a" }))), refusal(store.save(wish({ base: 10, text: "b" })))]);
    expect([answers, contents(ID, "text.txt")]).toEqual([["none", "conflict"], "a"]);
  });

  test("the 51st item drops the oldest one without a pin", async () => {
    for (let n = 0; n < 50; n++) desktopItem(n.toString(16).padStart(8, "0"), "", String(n), n + 1, n === 0);
    await store.save(wish({ text: "new" }));
    const ids = readdirSync(root);
    expect([ids.length, ids.includes("00000000"), ids.includes("00000001"), ids.includes(ID)]).toEqual([50, true, false, true]);
  });

  test("a masked text and a text that is too long are refused", async () => {
    const stored = `key ${SECRET}`;
    desktopItem(ID, "", stored, 10);
    for (const mode of ["normal", "overwrite", "new"] as const) expect(await refusal(store.save(wish({ base: 10, text: `${redactText(stored)}!`, mode })))).toBe("masked");
    expect(await refusal(store.save(wish({ base: 10, text: "x".repeat(TEXT_LIMIT + 1) })))).toBe("too_long");
    expect(contents(ID, "text.txt")).toBe(stored);
    // The phone has only the start of this one.
    desktopItem(OTHER, "", "x".repeat(TEXT_LIMIT + 1), 10);
    expect(await refusal(store.save(wish({ id: OTHER, base: 10, text: "x" })))).toBe("too_long");
  });
});

describe("files", () => {
  test("no name or title makes details that cannot be read again", async () => {
    const long = `${"n".repeat(300_000)}.png`;
    const added = await store.add(ID, long, Buffer.from("a"));
    expect(added.original).toBe("n".repeat(255));
    const text = at(ID, "files", added.name);
    await store.save(wish({ title: "T", text, files: [{ name: added.name, original: long }] }));
    expect((await store.list())[0]?.meta).toMatchObject({ title: "T", files: [added] });
    // Each of these characters takes six bytes in the details.
    expect(await refusal(store.save(wish({ base: 1_000, title: `a${"\u0001".repeat(50_000)}a`, text })))).toBe("too_long");
    expect((await store.list())[0]).toMatchObject({ text, meta: { title: "T", updated: 1_000 } });
  });

  test("a file is added before the item is saved, named by its path, and left behind on request", async () => {
    const a = await store.add(ID, "Shot 1.png", Buffer.from("aaa"));
    const b = await store.add(ID, "Shot 1.png", Buffer.from("bb"));
    expect([a, b]).toEqual([{ name: "Shot-1.png", original: "Shot 1.png", size: 3 }, { name: "Shot-1-2.png", original: "Shot 1.png", size: 2 }]);
    expect(await store.list()).toEqual([]);

    const both = [a, b].map(({ name, original }) => ({ name, original }));
    const saved = await store.save(wish({ text: at(ID, "files", a.name), files: both }));
    expect(saved).toEqual({ id: ID, updated: 1_000, files: [a], unnamed: [b.name] });
    // It stays until the editor is closed, so that an undo finds it.
    expect(existsSync(at(ID, "files", b.name))).toBe(true);
    await store.leave(ID, [a.name, b.name]);
    expect(readdirSync(at(ID, "files"))).toEqual([a.name]);
    expect((await store.read(ID, a.name)).toString()).toBe("aaa");

    const cut = await store.save(wish({ base: 1_000, text: "nothing" }));
    expect([cut.files, cut.unnamed]).toEqual([[], [a.name]]);
    await store.leave(ID, [a.name]);
    expect(readdirSync(at(ID, "files"))).toEqual([]);
  });

  test("an item that was never saved goes whole when it is left", async () => {
    await store.add(ID, "a.png", Buffer.from("a"));
    await store.leave(ID, []);
    expect(existsSync(at(ID))).toBe(false);
    await store.leave(ID, []);
  });

  test("a copy has files of its own, which its text names", async () => {
    const file = await store.add(ID, "a.png", Buffer.from("aaa"));
    await store.save(wish({ title: "T", text: `see ${at(ID, "files", "a.png")}.`, files: [file] }));
    await store.pin(ID, true);
    const copy = await store.duplicate(ID, OTHER);
    expect(copy).toEqual({ id: OTHER, updated: 1_000, files: [file], unnamed: [] });
    expect(contents(OTHER, "text.txt")).toBe(`see ${at(OTHER, "files", "a.png")}.`);
    expect(JSON.parse(contents(OTHER, "item.json"))).toMatchObject({ title: "T", pinned: false });
    await store.remove(ID);
    expect(contents(OTHER, "files", "a.png")).toBe("aaa");
    expect((await store.duplicate(OTHER)).id).toMatch(/^[0-9a-f]{8}$/u);
  });

  test("a copy whose file is gone is not made", async () => {
    const file = await store.add(ID, "a.png", Buffer.from("aaa"));
    await store.save(wish({ text: at(ID, "files", "a.png"), files: [file] }));
    rmSync(at(ID, "files", "a.png"));
    expect(await refusal(store.duplicate(ID, OTHER))).toBe("gone");
    expect(existsSync(at(OTHER))).toBe(false);
  });

  test("too many files and a file that is too big are refused", async () => {
    for (let n = 0; n < 16; n++) await store.add(ID, `${String(n)}.png`, Buffer.from("x"));
    expect(await refusal(store.add(ID, "one-more.png", Buffer.from("x")))).toBe("too_many");
    truncateSync(at(ID, "files", "0.png"), FILE_LIMIT + 1);
    expect(await refusal(store.read(ID, "0.png"))).toBe("too_large");
  });
});

test("a pin changes the details alone and is no change for an editor", async () => {
  desktopItem(ID, "T", "text", 10);
  await store.pin(ID, true);
  expect(JSON.parse(contents(ID, "item.json"))).toMatchObject({ title: "T", pinned: true, updated: 10 });
  expect(await refusal(store.pin(OTHER, true))).toBe("gone");
  await store.remove(OTHER);
});

describe("the disk", () => {
  test("ids and names that lead elsewhere are refused", async () => {
    writeFileSync(join(home, "secret.txt"), "keep");
    for (const id of ["../..", "..", "", "0a1b2c3d/files", "0A1B2C3D"]) {
      expect(await refusal(store.save(wish({ id })))).toBe("invalid");
      expect(await refusal(store.remove(id))).toBe("invalid");
      expect(await refusal(store.duplicate(id))).toBe("invalid");
      expect(await refusal(store.add(id, "a.png", Buffer.from("a")))).toBe("invalid");
      expect(await refusal(store.read(id, "a.png"))).toBe("invalid");
    }
    desktopItem(ID, "", "text", 10);
    expect(await refusal(store.duplicate(ID, "../x"))).toBe("invalid");
    for (const name of ["../text.txt", "../../../../secret.txt", ".hidden", ""]) {
      expect(await refusal(store.read(ID, name))).toBe("invalid");
      expect(await refusal(store.leave(ID, [name]))).toBe("invalid");
    }
    expect([readFileSync(join(home, "secret.txt"), "utf8"), contents(ID, "text.txt")]).toEqual(["keep", "text"]);
  });

  test("links inside the clipboard are never followed", async () => {
    const outside = join(home, "outside");
    mkdirSync(join(outside, "files"), { recursive: true });
    writeFileSync(join(outside, "files", "a.png"), "keep");
    writeFileSync(join(outside, "text.txt"), "keep");
    writeFileSync(join(outside, "item.json"), "{}");
    mkdirSync(root, { recursive: true });
    // The whole item is a link.
    symlinkSync(outside, at(ID));
    expect(await store.list()).toEqual([]);
    expect(await refusal(store.save(wish({ mode: "overwrite" })))).toBe("refused");
    expect(await refusal(store.add(ID, "b.png", Buffer.from("b")))).toBe("refused");
    expect(await refusal(store.read(ID, "a.png"))).toBe("refused");
    expect(await refusal(store.remove(ID))).toBe("refused");
    expect(await refusal(store.leave(ID, ["a.png"]))).toBe("refused");
    expect(await refusal(store.pin(ID, true))).toBe("refused");
    // Its parts are.
    desktopItem(OTHER, "", "text", 10);
    rmSync(at(OTHER, "files"), { recursive: true });
    symlinkSync(join(outside, "files"), at(OTHER, "files"));
    expect(await refusal(store.read(OTHER, "a.png"))).toBe("refused");
    expect(await refusal(store.leave(OTHER, ["a.png"]))).toBe("refused");
    rmSync(at(OTHER, "files"));
    rmSync(at(OTHER, "text.txt"));
    symlinkSync(join(outside, "text.txt"), at(OTHER, "text.txt"));
    expect(await store.list()).toEqual([]);
    expect(await refusal(store.save(wish({ id: OTHER, base: 10, mode: "overwrite" })))).toBe("refused");
    mkdirSync(at(OTHER, "files"));
    symlinkSync(join(outside, "files", "a.png"), at(OTHER, "files", "a.png"));
    expect(await refusal(store.read(OTHER, "a.png"))).toBe("refused");
    expect([readdirSync(join(outside, "files")), readFileSync(join(outside, "files", "a.png"), "utf8"), readFileSync(join(outside, "text.txt"), "utf8")]).toEqual([["a.png"], "keep", "keep"]);
  });

  test("the clipboard's own folder may be a link, as on the desktop", async () => {
    mkdirSync(join(home, "elsewhere"));
    mkdirSync(join(home, ".dogr"));
    symlinkSync(join(home, "elsewhere"), root);
    await store.save(wish({}));
    expect(readFileSync(join(home, "elsewhere", ID, "text.txt"), "utf8")).toBe("text");
  });

  test("an error of the disk names no path", async () => {
    mkdirSync(join(home, ".dogr"));
    writeFileSync(root, "a file where the folder should be");
    expect(await refusal(store.list())).toBe("failed");
    expect(await refusal(store.save(wish({})))).toBe("failed");
  });
});
