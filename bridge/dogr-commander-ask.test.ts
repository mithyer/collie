// Made-up questions in temporary folders only. `asks.json` is what dgrm's own code wrote, see its field `made`.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASK_LARGEST, askWire, isAskFolder, isPrivate, parseAsk, readAsk, readAtMost } from "./dogr-commander-ask.ts";
import ASKS from "./fixtures/dogr-commander/asks.json";
import type { JsonObject, JsonValue } from "./json.ts";

const { token } = ASKS;
const root = realpathSync(mkdtempSync(join(tmpdir(), "dogr-ask-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
/** The folder of a made-up commander, as `dgrm` makes it, with this file in it. */
function folderWith(content: JsonObject): string {
  return folderWithText(JSON.stringify(content));
}

/** The same with a file that holds this text. */
function folderWithText(content: string): string {
  const folder = join(root, String(made++), "dogr-pi-commander", "0123456789abcdef");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "ask.json"), content, { mode: 0o600 });
  return folder;
}

test("reads what dgrm writes", async () => {
  const kinds: Record<string, string | undefined> = {};
  for (const [name, content] of Object.entries(ASKS.files)) {
    const read = await readAsk({ folder: folderWith(content), token });
    const { schema: _schema, token: _token, ...rest } = content;
    expect(JSON.parse(JSON.stringify(read))).toEqual({ ...rest, replies: [] });
    kinds[name] = read?.open?.kind;
  }
  expect(kinds).toEqual({ nothing: undefined, form: "form", card: "card", local: "local", permission: "card", plugin: "card", aside: "form", closed: undefined });
});

test("a renewal this build does not know is none, and the question beside it stays readable", async () => {
  const read = async (more: JsonObject) => {
    const { version, renewal, open } = (await readAsk({ folder: folderWith({ ...ASKS.files.form, ...more }), token })) ?? {};
    expect(open?.kind).toBe("form");
    return JSON.parse(JSON.stringify({ version, renewal }));
  };
  const version = "0.9.63";
  for (const step of ["offered", "installing", "trying", "waiting"]) {
    expect(await read({ version, renewal: { version: "0.9.64", step } })).toEqual({ version, renewal: { version: "0.9.64", step } });
  }
  for (const failed of ["check", "restart"]) {
    const renewal = { version: "0.9.64", step: "offered", failed };
    expect(await read({ version, renewal })).toEqual({ version, renewal });
  }
  // Words of a later dgrm, and whatever else it adds.
  expect(await read({ version, renewal: { version: "0.9.64", step: "offered", failed: "later", log: "/private" } })).toEqual({ version, renewal: { version: "0.9.64", step: "offered" } });
  const unknown: JsonValue[] = [{ version: "0.9.64", step: "later" }, { version: "/private", step: "offered" }, { step: "offered" }, {}, [], null, "offered"];
  for (const renewal of unknown) expect([renewal, await read({ version, renewal })]).toEqual([renewal, { version }]);
  for (const wrong of ["0.9", "private words", "0.9.63\n", 1, null]) expect([wrong, await read({ version: wrong, renewal: { version: "0.9.64", step: "offered" } })]).toEqual([wrong, {}]);
});

test("a folder that is not the commander's own is not read", async () => {
  const good = folderWith(ASKS.files.form);
  expect(await isAskFolder(good)).toBe(true);
  // Not whole, not the name dgrm gives it, a detour, and not there at all.
  const parent = join(good, "..");
  for (const name of ["ABCDEF0123456789", "0123456789abcde", "tasks"]) mkdirSync(join(parent, name), { mode: 0o700 });
  mkdirSync(join(parent, "../other/0123456789abcdef"), { recursive: true, mode: 0o700 });
  const wrong = [
    "", "dogr-pi-commander/0123456789abcdef", `${good}/`, `${parent}/../dogr-pi-commander/0123456789abcdef`, join(parent, "ABCDEF0123456789"),
    join(parent, "0123456789abcde"), join(parent, "tasks"), join(parent, "../other/0123456789abcdef"), join(parent, "fedcba9876543210"),
  ];
  for (const folder of wrong) expect([folder, await isAskFolder(folder)]).toEqual([folder, false]);
  // A link in its place, and one above it.
  symlinkSync(good, join(parent, "aaaaaaaaaaaaaaaa"));
  expect(await isAskFolder(join(parent, "aaaaaaaaaaaaaaaa"))).toBe(false);
  mkdirSync(join(root, "linked"));
  symlinkSync(parent, join(root, "linked/dogr-pi-commander"));
  expect(await isAskFolder(join(root, "linked/dogr-pi-commander/0123456789abcdef"))).toBe(false);
  // A file in its place.
  writeFileSync(join(parent, "bbbbbbbbbbbbbbbb"), "", { mode: 0o600 });
  expect(await isAskFolder(join(parent, "bbbbbbbbbbbbbbbb"))).toBe(false);
  // Somebody else's, also where a system has no such numbers.
  const me = process.getuid?.() ?? 0;
  expect([await isAskFolder(good, me + 1), isPrivate({ uid: 0, mode: 0o700 }, undefined)]).toEqual([false, false]);
  expect(await readAsk({ folder: good, token }, me + 1)).toBeNull();
  // Open to others, in any way.
  for (const mode of [0o750, 0o705, 0o710, 0o701, 0o770]) {
    chmodSync(good, mode);
    expect([mode, await isAskFolder(good), await readAsk({ folder: good, token })]).toEqual([mode, false, null]);
  }
});

test("a file that is not dgrm's own is not read", async () => {
  const place = (folder: string) => ({ folder, token });
  const text = JSON.stringify(ASKS.files.form);
  for (const mode of [0o640, 0o604, 0o620, 0o602]) {
    const open = folderWithText(text);
    chmodSync(join(open, "ask.json"), mode);
    expect([mode, await readAsk(place(open))]).toEqual([mode, null]);
  }
  // A link, a folder, a pipe that nobody writes to, and nothing.
  const linked = folderWithText(text);
  renameSync(join(linked, "ask.json"), join(linked, "real.json"));
  symlinkSync(join(linked, "real.json"), join(linked, "ask.json"));
  expect(await readAsk(place(linked))).toBeNull();
  const none = folderWithText(text);
  rmSync(join(none, "ask.json"));
  expect(await readAsk(place(none))).toBeNull();
  mkdirSync(join(none, "ask.json"), { mode: 0o700 });
  expect(await readAsk(place(none))).toBeNull();
  rmSync(join(none, "ask.json"), { recursive: true });
  expect(Bun.spawnSync(["mkfifo", "-m", "600", join(none, "ask.json")]).exitCode).toBe(0);
  expect(await readAsk(place(none))).toBeNull();
  // As large as it may be, and one byte more.
  const whole = `${text}${" ".repeat(ASK_LARGEST - text.length)}`;
  expect((await readAsk(place(folderWithText(whole))))?.open?.kind).toBe("form");
  expect(await readAsk(place(folderWithText(`${whole} `)))).toBeNull();
  // Left behind by an earlier start.
  expect(await readAsk({ folder: folderWithText(text), token: "another" })).toBeNull();
});

test("no more than the limit and one byte is read, however much a file grows", async () => {
  let given = 0;
  /** A file that never ends and gives little at a time. */
  const endless = {
    read: (_into: Uint8Array, _at: number, length: number) => {
      const bytesRead = Math.min(length, 40_000);
      given += bytesRead;
      return Promise.resolve({ bytesRead });
    },
  };
  expect(await readAtMost(endless, ASK_LARGEST)).toBeNull();
  expect(given).toBe(ASK_LARGEST + 1);
  // A whole file that comes in pieces.
  const pieces = ["ab", "c", ""];
  const small = { read: (into: Uint8Array, at: number) => Promise.resolve({ bytesRead: new TextEncoder().encodeInto(pieces.shift() ?? "", into.subarray(at)).written }) };
  expect(Buffer.from((await readAtMost(small, 3)) ?? []).toString()).toBe("abc");
  // Far larger than any memory; the system keeps no block for it.
  const huge = folderWith(ASKS.files.form);
  truncateSync(join(huge, "ask.json"), 2 ** 40);
  expect(await readAsk({ folder: huge, token })).toBeNull();
});

test("a file with broken letters is no file", async () => {
  const folder = folderWith(ASKS.files.form);
  const bytes = Buffer.from(JSON.stringify(ASKS.files.form));
  const at = bytes.indexOf("Which search");
  bytes[at] = 0xff;
  writeFileSync(join(folder, "ask.json"), bytes);
  expect(await readAsk({ folder, token })).toBeNull();
});

test("a file that is not exactly right is no file", () => {
  const read = (value: JsonObject) => parseAsk(JSON.stringify(value), token);
  const { form, card, closed } = ASKS.files;
  for (const text of ["", "{", "null", "[]", "7"]) expect([text, parseAsk(text, token)]).toEqual([text, null]);
  const wrong: JsonObject[] = [
    { ...form, schema: "dogr-pi-commander.ask/2" }, { schema: form.schema, token }, { ...form, closed: {} },
    { ...form, open: null }, { ...form, open: { ...form.open, kind: "later" } }, { ...form, open: { ...form.open, id: "" } },
    { ...form, open: { ...form.open, aside: undefined } }, { ...form, open: { ...form.open, answersAt: "soon" } },
    { ...form, open: { ...form.open, questions: [{ id: "a", topic: "t", question: "q", several: false, options: [{ label: "l" }] }] } },
    { ...card, open: { ...card.open, message: 7 } }, { ...card, open: { ...card.open, buttons: [{ label: "Yes" }] } },
    { ...card, open: { ...card.open, answersWith: -1 } },
    { ...closed, closed: [{ id: "a" }] }, { ...closed, closed: [{ id: "a", how: "phone", button: 0.5 }] },
    { ...closed, replies: [{ request: "r", outcome: "refused" }] }, { ...closed, replies: [{ request: "r", outcome: "refused", why: "a private sentence" }] },
    { ...closed, replies: [{ request: "r", outcome: "later" }] },
  ];
  for (const value of wrong) expect([value, read(value)]).toEqual([value, null]);
  // What is only added disturbs nobody, and is not passed on; so is a new way to end.
  expect(read({ ...closed, more: 1, closed: [{ id: "a", how: "later" }, { id: "b", how: "gone", more: 1 }] })).toEqual({ closed: [{ id: "b", how: "gone" }], replies: [] });
  const results = [{ request: "r1", outcome: "taken" }, { request: "r2", outcome: "refused", why: "late" }];
  expect(JSON.stringify(read({ ...closed, closed: [], replies: results })?.replies)).toBe(JSON.stringify(results));
});

test("masks every text of a question, and no id", () => {
  const secret = `ghp_${"a1B2".repeat(9)}`;
  const option = { label: secret, what: secret, pros: [secret], cons: [secret], recommended: secret };
  const form = { id: "f", kind: "form", aside: false, questions: [{ id: "q", topic: secret, question: secret, background: secret, several: false, options: [option, option] }] } as const;
  const card = { id: "c", kind: "card", title: secret, message: `push ${secret}`, buttons: [{ label: secret, phone: true }] } as const;
  for (const ask of [form, card]) {
    expect(JSON.stringify(askWire(ask, true, 0))).not.toContain(secret);
    expect(askWire(ask, false, 0)).toEqual(ask);
  }
  const shown = askWire(form, true, 0);
  // Two options with the same mask are still two, in their order.
  expect(shown.kind === "form" && [shown.id, shown.questions[0]?.id, shown.questions[0]?.options.length]).toEqual(["f", "q", 2]);
});
