// The rules for texts, names and details, with the cases of the desktop's own tests (dogr-desktop/crates/dogr-app/src/clipboard.rs).
import { describe, expect, test } from "bun:test";
import {
  carriesMask,
  EMPTY_META,
  fileName,
  isFileName,
  isId,
  MAX_ITEMS,
  metaText,
  nextUpdated,
  ordered,
  parseMeta,
  pathText,
  rewrite,
  scan,
  toDrop,
  uniqueName,
  type ClipRow,
} from "./dogr-clipboard-text.ts";
import { redactText } from "./redact.ts";

/** A made-up token in a shape that the mask knows. */
const SECRET = `ghp_${"a1B2".repeat(9)}`;

/** An item of the list. */
const row = (n: number, updated: number, pinned = false): ClipRow => ({ id: n.toString(16).padStart(8, "0"), meta: { ...EMPTY_META, updated, pinned } });

test("the details are read and written", () => {
  const raw = `{
  "version": 1,
  "title": "Notes",
  "pinned": true,
  "created": 5,
  "updated": 9,
  "files": [
    {
      "name": "a.png",
      "original": "A (1).png",
      "size": 3
    }
  ]
}`;
  expect(metaText(parseMeta(raw))).toBe(raw);
  expect(metaText(EMPTY_META)).toBe('{\n  "version": 1,\n  "title": "",\n  "pinned": false,\n  "created": 0,\n  "updated": 0,\n  "files": []\n}');
  expect(parseMeta('{"title":"x","other":1}')).toEqual({ ...EMPTY_META, title: "x" });
  for (const damaged of ["{nope", "", "[]", "null", '{"title":1}', '{"updated":-1}', '{"files":[{"size":1}]}', '{"pinned":"yes"}']) expect(parseMeta(damaged)).toEqual(EMPTY_META);
});

test("pinned items come first and the oldest unpinned go", () => {
  const rows = [row(1, 10), row(2, 30), row(3, 5, true), row(4, 30)];
  expect(ordered(rows).map((item) => item.id)).toEqual(["00000003", "00000002", "00000004", "00000001"]);
  // 52 items: the oldest is pinned, and the next one is the one just saved.
  const many = Array.from({ length: MAX_ITEMS + 2 }, (_, n) => row(n, n, n === 0));
  expect(toDrop(many, "00000001")).toEqual(["00000002", "00000003"]);
  expect(toDrop(many.slice(0, MAX_ITEMS), "00000001")).toEqual([]);
});

test("a save is always later", () => {
  expect([nextUpdated(5, 100), nextUpdated(100, 100), nextUpdated(200, 100)]).toEqual([100, 101, 201]);
});

test("ids and names of the clipboard are told from anything else", () => {
  expect(isId("0a1b2c3d")).toBe(true);
  for (const id of ["", "0A1B2C3D", "0a1b2c3", "0a1b2c3d\n", "../../..", "0a1b2c3d/"]) expect(isId(id)).toBe(false);
  expect(isFileName("图 1.png")).toBe(true);
  for (const name of ["", ".", "..", ".hidden", "a/b", "a\\b", "a\nb", "a\0b", "x".repeat(256)]) expect(isFileName(name)).toBe(false);
});

test("file names are safe for a shell", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["Screen Shot 2026.png", "Screen-Shot-2026.png"],
    ["报告 (final).pdf", "报告-final-.pdf"],
    ["a$(rm -rf).txt", "a-rm-rf-.txt"],
    [".hidden", "hidden"],
    ["  ", "file"],
    ["it's;ok", "it-s-ok"],
    ["../../etc/passwd", "etc-passwd"],
  ];
  for (const [original, name] of cases) expect(fileName(original)).toBe(name);
  const long = fileName(`${"x".repeat(200)}.png`);
  expect([long.length, long.endsWith(".png")]).toEqual([80, true]);

  expect(uniqueName("a.png", ["a.png", "a-2.png"])).toBe("a-3.png");
  expect(uniqueName("A.png", ["a.png"])).toBe("A-2.png");
  expect(uniqueName("Makefile", ["Makefile"])).toBe("Makefile-2");
});

test("a path is quoted only when it must", () => {
  expect(pathText("/home/x/.dogr/clipboard", "0a1b2c3d", "a.png")).toBe("/home/x/.dogr/clipboard/0a1b2c3d/files/a.png");
  expect(pathText("/home/用户/.dogr/clipboard", "0a1b2c3d", "图.png")).toBe("/home/用户/.dogr/clipboard/0a1b2c3d/files/图.png");
  expect(pathText("/Users/J Doe/.dogr/clipboard/", "0a1b2c3d", "a.png")).toBe("'/Users/J Doe/.dogr/clipboard/0a1b2c3d/files/a.png'");
  expect(pathText("/home/o'neil", "0a1b2c3d", "a.png")).toBe(String.raw`'/home/o'\''neil/0a1b2c3d/files/a.png'`);
});

describe("paths in a text", () => {
  const a = "/r/0a1b2c3d/files/a.png";
  const long = `${a}.txt`;
  const quoted = "'/J Doe/0a1b2c3d/files/b.png'";
  const paths = new Map([["a.png", a], ["a.png.txt", long], ["b.png", quoted]]);

  test("the paths in a text are found whole", () => {
    const text = `see ${a} and ${long}, ${a}x and x${a} then ${quoted}.\n${a}`;
    const found = scan(text, paths);
    expect(found.map((hit) => hit.name)).toEqual(["a.png", "a.png.txt", "b.png", "a.png"]);
    expect(rewrite(text, found, (name) => `<${name}>`)).toBe(`see <a.png> and <a.png.txt>, ${a}x and x${a} then <b.png>.\n<a.png>`);
    expect(scan(`look at ${a}. Then ${a}.bak`, paths)).toHaveLength(1);
  });
});

test("dots are never taken for the secret they hide", () => {
  const stored = `token ${SECRET}\nsecond line`;
  const masked = redactText(stored);
  expect(masked).not.toBe(stored);
  expect(carriesMask(stored, masked)).toBe(true);
  expect(carriesMask(stored, `${masked} and more`)).toBe(true);
  expect(carriesMask(stored, stored)).toBe(false);
  expect(carriesMask(stored, "something else")).toBe(false);
  // Dots that a person wrote are no mask.
  expect(carriesMask("a •••••••••••• b", "c •••••••••••• d")).toBe(false);
});

test("dots in the place of a secret are found when they are few, changed by one, or there twice", () => {
  const short = "list\ntoken=sk-abcde\nend";
  expect(redactText(short)).toBe("list\ntoken=sk-a••••\nend");
  for (const dots of [3, 4, 5]) expect(carriesMask(short, `new list\ntoken=sk-a${"•".repeat(dots)}\nend`)).toBe(true);

  const stored = `token ${SECRET}\nsecond line`;
  const masked = redactText(stored);
  expect(carriesMask(stored, `${masked.replace("•", "")}!`)).toBe(true);
  expect(carriesMask(stored, `${masked.replace("•", "••")}!`)).toBe(true);

  // The item has a run of the same length of its own.
  const own = "•".repeat(masked.split("•").length - 1);
  expect(carriesMask(`${own}\n${stored}`, `${own}\n${masked}!`)).toBe(true);
  expect(carriesMask(`${own}\n${stored}`, `${own}\n${stored}!`)).toBe(false);
});

test("ordinary dots beside a secret are saved", () => {
  const stored = "• one\n•••• two\ntoken=sk-abcde";
  expect(redactText(stored)).not.toBe(stored);
  for (const text of [`${stored}\n• three\n•••• four`, "•••• one\n• two", "token=sk-abcde ••••", "token=•", "token: ••••", "sk-a•"]) expect(carriesMask(stored, text)).toBe(false);
});
