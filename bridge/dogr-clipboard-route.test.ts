// `/api/dogr/clipboard` as a phone sees it, over a clipboard in a temporary folder.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditLog } from "./audit.ts";
import { dogrClipboardRoute, withClipboardCapability, type ClipboardDeps } from "./dogr-clipboard-route.ts";
import { ClipboardStore } from "./dogr-clipboard-store.ts";
import type { JsonObject } from "./json.ts";
import { declareCapabilities } from "./mux/capabilities.ts";
import { redactText } from "./redact.ts";

const ID = "0a1b2c3d";
const ADDRESS = "http://made.up/api/dogr/clipboard";
/** A made-up token in a shape that the mask knows. */
const SECRET = `ghp_${"a1B2".repeat(9)}`;
/** The first bytes of a PNG, which is all the route looks at. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

let home = "";
let root = "";
let audits: Parameters<AuditLog["record"]>[0][] = [];
let deps: ClipboardDeps;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "dogr-clipboard-route-")));
  root = join(home, ".dogr", "clipboard");
  audits = [];
  deps = { audit: { record: (entry) => void audits.push(entry) }, device: "phone", session: "main", redact: true, maxUploadBytes: 1_000, store: new ClipboardStore(root, () => 1_000) };
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const list = (more: Partial<ClipboardDeps> = {}): Promise<Response> => dogrClipboardRoute(new Request(ADDRESS), { ...deps, ...more });
const post = (body: JsonObject | string, more: Partial<ClipboardDeps> = {}): Promise<Response> =>
  dogrClipboardRoute(new Request(ADDRESS, { method: "POST", headers: { "content-type": "application/json" }, body: body instanceof Object ? JSON.stringify(body) : body }), { ...deps, ...more });
/** Sends a file as the app does: one part with the name `file`. */
const upload = (name: string, bytes: Uint8Array<ArrayBuffer>, item = ID): Promise<Response> => {
  const form = new FormData();
  form.append("file", new File([bytes], name));
  return dogrClipboardRoute(new Request(`${ADDRESS}?item=${item}`, { method: "POST", body: form }), deps);
};
const answerOf = async (res: Promise<Response>) => {
  const done = await res;
  expect(done.headers.get("cache-control")).toBe("no-store");
  return [done.status, await done.json()];
};
const save = (more: JsonObject = {}): JsonObject => ({ op: "save", id: ID, base: null, title: "T", text: "hello", mode: "normal", ...more });

test("an item is saved, listed, changed and removed", async () => {
  const limits = { items: 50, files: 8, fileBytes: 1_000, textBytes: 200_000 };
  expect(await answerOf(list())).toEqual([200, { v: 1, limits, items: [] }]);
  expect(await answerOf(post(save()))).toEqual([200, { v: 1, id: ID, updated: 1_000, files: [], unnamed: [] }]);
  expect(await answerOf(post({ op: "pin", id: ID, pinned: true }))).toEqual([200, { v: 1 }]);
  const item = { id: ID, title: "T", text: "hello", pinned: true, created: 1_000, updated: 1_000, files: [] };
  expect(await answerOf(list())).toEqual([200, { v: 1, limits, items: [item] }]);
  expect(await answerOf(post(save({ base: 5, text: "other" })))).toEqual([409, { code: "conflict" }]);
  expect(await answerOf(post({ op: "duplicate", id: ID, to: "0000000f" }))).toEqual([200, { v: 1, id: "0000000f", updated: 1_000, files: [], unnamed: [] }]);
  expect(await answerOf(post({ op: "delete", id: ID }))).toEqual([200, { v: 1 }]);
  expect(await answerOf(post({ op: "pin", id: ID, pinned: true }))).toEqual([404, { code: "gone" }]);
  expect(existsSync(join(root, ID))).toBe(false);
});

test("a file is added, named by its path, shown and left", async () => {
  const path = join(root, ID, "files", "Shot-1.png");
  const file = { name: "Shot-1.png", original: "Shot 1.png", size: PNG.length, path };
  expect(await answerOf(upload("Shot 1.png", PNG))).toEqual([200, { v: 1, files: [file] }]);
  expect(await answerOf(post(save({ text: `see ${path}`, files: [{ name: file.name, original: file.original }] })))).toEqual([200, { v: 1, id: ID, updated: 1_000, files: [file], unnamed: [] }]);

  const shown = await post({ op: "read", id: ID, name: file.name });
  expect([shown.status, shown.headers.get("content-type"), shown.headers.get("cache-control")]).toEqual([200, "image/png", "no-store"]);
  expect(Buffer.from(await shown.arrayBuffer()).equals(PNG)).toBe(true);

  expect(await answerOf(post(save({ base: 1_000, text: "cut" })))).toEqual([200, { v: 1, id: ID, updated: 1_001, files: [], unnamed: [file.name] }]);
  expect(await answerOf(post({ op: "leave", id: ID, names: [file.name] }))).toEqual([200, { v: 1 }]);
  expect(existsSync(path)).toBe(false);
});

test("only pictures are sent", async () => {
  const pictures: readonly (readonly [Buffer<ArrayBuffer>, string])[] = [
    [Buffer.from("II*\0aaaaaaaa", "latin1"), "image/tiff"],
    [Buffer.from("BM\x10\0\0\0\0\0\0\0aa", "latin1"), "image/bmp"],
  ];
  for (const [bytes, type] of pictures) {
    await upload("a", bytes);
    expect((await post({ op: "read", id: ID, name: "a" })).headers.get("content-type")).toBe(type);
    await post({ op: "delete", id: ID });
  }
  for (const text of [SECRET, "BM is how this note begins", ""]) {
    await upload("a.png", Buffer.from(text));
    expect(await answerOf(post({ op: "read", id: ID, name: "a.png" }))).toEqual([415, { code: "not_picture" }]);
    await post({ op: "delete", id: ID });
  }
});

describe("secrets", () => {
  test("a masked item says so, and its dots are not saved", async () => {
    const text = `key ${SECRET}`;
    await post(save({ text }), { redact: false });
    const body = await (await list()).json();
    expect(body.items).toMatchObject([{ text: redactText(text), masked: true }]);
    expect(await answerOf(post(save({ base: 1_000, text: body.items[0].text })))).toEqual([422, { code: "masked" }]);
    expect(readFileSync(join(root, ID, "text.txt"), "utf8")).toBe(text);
    // A bridge that does not mask sends the text, and still refuses the dots that a lead put there.
    expect((await (await list({ redact: false })).json()).items).toMatchObject([{ text }]);
    expect(await answerOf(post(save({ base: 1_000, text: redactText(text) }), { redact: false }))).toEqual([422, { code: "masked" }]);
  });

  test("the start of a long text is masked whatever the switch says", async () => {
    mkdirSync(join(root, ID), { recursive: true });
    writeFileSync(join(root, ID, "item.json"), "{}");
    // The token lies across the place where the start ends.
    writeFileSync(join(root, ID, "text.txt"), `${"x ".repeat(2_040)}${SECRET} ${"y".repeat(200_000)}`);
    const { items } = await (await list({ redact: false })).json();
    expect(items).toMatchObject([{ tooLong: true, masked: true }]);
    expect(items[0].text).toHaveLength(4_096);
    expect(items[0].text).not.toContain("ghp_a");
  });
});

test("a list that is too much text carries only the start of the rest", async () => {
  for (let n = 0; n < 25; n++) await post(save({ id: n.toString(16).padStart(8, "0"), text: "z".repeat(199_000) }));
  const { items } = await (await list()).json();
  // SAFETY: the route just made these items; only the one field is read.
  const long = (items as { tooLong?: boolean }[]).filter((item) => item.tooLong === true);
  expect([items.length, long.length]).toEqual([25, 5]);
});

test("a request that makes no sense is refused", async () => {
  const bad: readonly (JsonObject | string)[] = [
    "", "nope", "[]", {}, { op: "save" }, { op: "empty", id: ID }, save({ id: "../../x" }), save({ base: "1" }), save({ base: -1 }), save({ base: undefined }), save({ mode: "force" }), save({ text: 5 }),
    save({ files: {} }), save({ files: [{ name: "a" }] }), save({ mode: "new", to: "../x" }), { op: "pin", id: ID, pinned: "yes" }, { op: "leave", id: ID }, { op: "leave", id: ID, names: [1] }, { op: "read", id: ID, name: "../item.json" },
  ];
  for (const body of bad) expect(await answerOf(post(body))).toEqual([400, { code: "invalid" }]);
  expect(await answerOf(upload("a.png", PNG, "../.."))).toEqual([400, { code: "invalid" }]);
  const broken = new Request(`${ADDRESS}?item=${ID}`, { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" }, body: "nope" });
  expect(await answerOf(dogrClipboardRoute(broken, deps))).toEqual([400, { code: "invalid" }]);
  expect(existsSync(root)).toBe(false);
});

test("a text or a file over the limit is refused, also without a declared size", async () => {
  expect(await answerOf(post(save({ text: "x".repeat(200_001) })))).toEqual([413, { code: "too_long" }]);
  expect(await answerOf(post(save({ text: "x".repeat(2_000_001) })))).toEqual([413, { code: "too_long" }]);
  expect(await answerOf(upload("a.png", Buffer.alloc(1_001)))).toEqual([413, { code: "too_large" }]);
  expect(await answerOf(upload("a.png", Buffer.alloc(200_000)))).toEqual([413, { code: "too_large" }]);
  // A crew lead streams the body on, so its size stands nowhere.
  const body = new ReadableStream<Uint8Array>({
    start: (to) => {
      for (let n = 0; n < 3; n++) to.enqueue(new Uint8Array(1_000_000));
      to.close();
    },
  });
  expect(await answerOf(dogrClipboardRoute(new Request(ADDRESS, { method: "POST", body }), deps))).toEqual([413, { code: "too_long" }]);
  expect(existsSync(root)).toBe(false);
});

test("a caller that is no paired device is refused before anything is read", async () => {
  await post(save());
  audits = [];
  expect((await list({ device: null })).status).toBe(403);
  expect((await post({ op: "delete", id: ID }, { device: null })).status).toBe(403);
  expect([audits, existsSync(join(root, ID))]).toEqual([[], true]);
});

test("the audit says what was done, never with which words", async () => {
  const words = ["Quarterly", "plain words", "Holiday.png"];
  await upload("Holiday.png", PNG);
  await post(save({ title: "Quarterly", text: `plain words ${join(root, ID, "files", "Holiday.png")}` }));
  await list();
  await post({ op: "read", id: ID, name: "Holiday.png" });
  await post(save({ base: 3, text: "plain words" }));
  await post({ op: "leave", id: ID, names: ["Holiday.png"] });
  await post({ op: "delete", id: ID });
  expect(audits.map((entry) => entry.detail?.refused ?? entry.detail?.op)).toEqual(["add", "save", "list", "read", "conflict", "leave", "delete"]);
  expect(audits[0]).toEqual({ action: "dogr.clipboard", session: "main", device: "phone", detail: { op: "add", bytes: PNG.length } });
  for (const word of [...words, ID, root]) expect(JSON.stringify(audits)).not.toContain(word);
});

test("the capability is added to the others", () => {
  const { supports } = declareCapabilities({ supports: ["typeText"], topologyLatency: { kind: "push" } });
  const stamped = withClipboardCapability(supports);
  expect(stamped).toMatchObject({ ...supports, dogrClipboard: true });
  expect(Object.keys(stamped)).toHaveLength(Object.keys(supports).length + 1);
});
