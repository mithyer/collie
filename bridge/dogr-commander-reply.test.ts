// Temporary folders and a stand-in for dgrm only. `replies.json` is what dgrm's own code made of the requests of this build, see its
// field `made`.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LATEST_MS, parseReplyBody, REPLY_LARGEST, REPLY_TIMING, sendReply, type ReplyTiming } from "./dogr-commander-reply.ts";
import { FIND_MS } from "./dogr-commander-reply-route.ts";
import ASKS from "./fixtures/dogr-commander/asks.json";
import REPLIES from "./fixtures/dogr-commander/replies.json";
import { WRITE_BUDGET_MS } from "./crew/peer-client.ts";
import type { JsonObject, JsonValue } from "./json.ts";

const { token } = ASKS;
const root = realpathSync(mkdtempSync(join(tmpdir(), "dogr-reply-")));
const looking: Timer[] = [];
afterAll(() => {
  for (const timer of looking) clearInterval(timer);
  rmSync(root, { recursive: true, force: true });
});

/** Short waits; the stand-in looks far more often than dgrm. */
const SHORT: ReplyTiming = { wait: 250, back: 150 };

let made = 0;
/** The folder of a made-up commander with this file, as dgrm makes it. */
function commander(file: JsonObject) {
  const folder = join(root, String(made++), "dogr-pi-commander", "0123456789abcdef");
  const replies = join(folder, "replies");
  mkdirSync(replies, { recursive: true, mode: 0o700 });
  /** Replaces `ask.json` in one step. */
  const write = (next: JsonObject): void => {
    writeFileSync(join(folder, "ask.json.new"), JSON.stringify(next), { mode: 0o600 });
    renameSync(join(folder, "ask.json.new"), join(folder, "ask.json"));
  };
  write(file);
  /** Requests as they were found, and what the stand-in answers with: the next file, or nothing. */
  const found: JsonObject[] = [];
  /** Looks for requests and takes them in as dgrm does: the mark first, then the request goes, then the mark. */
  const look = (answer: (request: string, content: JsonObject) => JsonObject | undefined): void => {
    looking.push(setInterval(() => {
      for (const name of readdirSync(replies).filter((one) => one.endsWith(".json"))) {
        const request = name.slice(0, -".json".length);
        const mark = join(replies, `${request}.taken`);
        try {
          writeFileSync(mark, "", { flag: "wx" });
        } catch {
          continue;
        }
        const content: JsonObject = JSON.parse(readFileSync(join(replies, name), "utf8"));
        unlinkSync(join(replies, name));
        unlinkSync(mark);
        found.push(content);
        const next = answer(request, content);
        if (next !== undefined) write(next);
      }
    }, 5));
  };
  return { place: { folder, token }, replies, write, look, found };
}

const id = (n: number): string => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;
const { card, form, local, plugin, permission, nothing, closed } = ASKS.files;
/** The file after a request was taken. */
const taken = (file: JsonObject, request: string): JsonObject => ({ ...file, replies: [{ request, outcome: "taken" }] });
const refused = (file: JsonObject, request: string, why: string): JsonObject => ({ ...file, replies: [{ request, outcome: "refused", why }] });

test("dgrm takes in what is written here, and what it says is understood", async () => {
  let before: JsonObject = { ...REPLIES.steps[0]?.file, replies: undefined };
  for (const { name, request, wish, outcome, dgrm, file } of REPLIES.steps) {
    const { place, look, found, write } = commander(before);
    look(() => file);
    // What the user did at the computer before this step.
    if (name === "answered at the computer") write(file);
    const written = dgrm.flatMap((one) => ("written" in one && one.written !== undefined ? [one.written] : []));
    const ask = written[0]?.ask ?? (name === "answered at the computer" ? file.closed.at(-1)?.id : REPLIES.steps[0]?.file.open?.id) ?? "";
    // The body goes through the parser too, as it does on its way from a client.
    const reply = parseReplyBody({ request, ask, ...wish });
    if (reply === null) throw new Error(`${name} cannot be read`);
    expect([name, JSON.stringify(await sendReply(place, reply, SHORT))]).toEqual([name, JSON.stringify(outcome)]);
    // Only the time is another.
    const untimed = (value: JsonValue) => JSON.stringify(value).replaceAll(/"at":\d+/gu, '"at":0');
    expect([name, untimed(found)]).toEqual([name, untimed(written)]);
    before = file;
  }
  // Nothing about the answers was made up here: a button, a form and a touch were really carried out.
  const moves = REPLIES.steps.flatMap((step) => step.dgrm.flatMap((one) => ("move" in one && one.move !== undefined ? [one.move.kind] : [])));
  expect(moves).toEqual(["touch", "card", "form"]);
});

test("a request is written for dgrm alone, and nothing stays behind", async () => {
  const { place, replies } = commander(card);
  const from = Date.now();
  const sent = sendReply(place, { request: id(1), ask: card.open.id, wish: { button: 1 } }, SHORT);
  await Bun.sleep(60);
  expect(readdirSync(replies)).toEqual([`${id(1)}.json`]);
  expect(statSync(join(replies, `${id(1)}.json`)).mode & 0o777).toBe(0o600);
  const { at, ...rest } = JSON.parse(readFileSync(join(replies, `${id(1)}.json`), "utf8"));
  expect(rest).toEqual({ schema: "dogr-pi-commander.reply/1", token, ask: card.open.id, button: 1 });
  expect(at >= from && at <= Date.now()).toBe(true);
  // dgrm hangs: the request is taken back, and that is certain.
  expect(await sent).toEqual({ outcome: "notTaken" });
  expect(readdirSync(replies)).toEqual([]);
});

test("what cannot be right is refused before anything is written", async () => {
  const cases = [
    [local, local.open.id, { button: 0 }, { why: "computer" }],
    [local, local.open.id, { touch: true }, { why: "computer" }],
    // "Allow this session" and "Always allow", and "Yes" of a question that a plugin asks by itself.
    [permission, permission.open.id, { button: 1 }, { why: "computer" }],
    [permission, permission.open.id, { button: 2 }, { why: "computer" }],
    [plugin, plugin.open.id, { button: 0 }, { why: "computer" }],
    [card, card.open.id, { button: 2 }, { why: "unfit" }],
    [card, card.open.id, { answers: [] }, { why: "unfit" }],
    [form, form.open.id, { button: 0 }, { why: "unfit" }],
    [nothing, card.open.id, { button: 0 }, { why: "unknown" }],
    [closed, card.open.id, { button: 1 }, { why: "closed", how: "computer", button: 0 }],
    [closed, form.open.id, { touch: true }, { why: "closed", how: "replaced" }],
    [form, form.open.id, { answers: [{ question: "q", chosen: [], own: "x".repeat(REPLY_LARGEST) }] }, { why: "large" }],
  ] as const;
  for (const [at, [file, ask, wish, expected]] of cases.entries()) {
    const { place, look, found } = commander(file);
    look((request) => taken(file, request));
    expect([at, await sendReply(place, { request: id(at), ask, wish }, SHORT)]).toEqual([at, { outcome: "refused", ...expected }]);
    expect(found).toEqual([]);
  }
});

test("dgrm has the last word: also on a question that changed, was covered or was answered in between", async () => {
  for (const why of ["covered", "late", "token", "unfit"]) {
    const { place, look } = commander(card);
    look((request) => refused(card, request, why));
    expect(await sendReply(place, { request: id(2), ask: form.open.id, wish: { answers: [] } }, SHORT)).toEqual({ outcome: "refused", why });
  }
  // Another phone was first, or the time was over: how it ended goes along.
  for (const end of [{ how: "phone", button: 0, request: id(9) }, { how: "alone", button: 1 }, { how: "gone" }]) {
    const { place, look } = commander(card);
    look((request) => refused({ ...nothing, closed: [{ id: card.open.id, ...end }] }, request, "closed"));
    const { request: _request, ...told } = { request: "", ...end };
    expect(JSON.stringify(await sendReply(place, { request: id(3), ask: card.open.id, wish: { button: 0 } }, SHORT))).toBe(JSON.stringify({ outcome: "refused", why: "closed", ...told }));
  }
});

test("a request id that comes again never makes a second answer", async () => {
  const { place, look, found } = commander(card);
  const reply = { request: id(4), ask: card.open.id, wish: { button: 0 } } as const;
  look((request) => ({ ...nothing, closed: [{ id: card.open.id, how: "phone", button: 0, request }], replies: [{ request, outcome: "taken" }] }));
  // Twice at the same time, and once more when it is over.
  expect(await Promise.all([sendReply(place, reply, SHORT), sendReply(place, reply, SHORT)])).toEqual([{ outcome: "taken" }, { outcome: "taken" }]);
  expect(await sendReply(place, reply, SHORT)).toEqual({ outcome: "taken" });
  expect(found).toHaveLength(1);
  // The results are forgotten before the end of the question is.
  const later = commander({ ...nothing, closed: [{ id: card.open.id, how: "phone", button: 0, request: id(4) }] });
  expect(await sendReply(later.place, reply, SHORT)).toEqual({ outcome: "taken" });
  // A refusal stays one.
  const no = commander(refused(card, id(4), "late"));
  no.look((request) => taken(card, request));
  expect(await sendReply(no.place, reply, SHORT)).toEqual({ outcome: "refused", why: "late" });
  expect(no.found).toEqual([]);
});

test("a request that still lies there is waited for and never replaced", async () => {
  const { place, look, found, replies } = commander(card);
  const old = { schema: "dogr-pi-commander.reply/1", at: Date.now(), token, ask: card.open.id, button: 1 };
  writeFileSync(join(replies, `${id(5)}.json`), JSON.stringify(old), { mode: 0o600 });
  setTimeout(() => look((request) => taken(card, request)), 60);
  expect(await sendReply(place, { request: id(5), ask: card.open.id, wish: { button: 0 } }, SHORT)).toEqual({ outcome: "taken" });
  expect(JSON.stringify(found)).toBe(JSON.stringify([old]));
});

test("taken by dgrm just while it is taken back: only its word counts, and without one nobody knows", async () => {
  /** dgrm makes its mark right before the wait is over; then `after` happens. */
  const caught = async (after: (one: ReturnType<typeof commander>, path: string, mark: string) => void) => {
    const one = commander(card);
    const path = join(one.replies, `${id(6)}.json`);
    const mark = join(one.replies, `${id(6)}.taken`);
    const sent = sendReply(one.place, { request: id(6), ask: card.open.id, wish: { button: 0 } }, { wait: 100, back: 400 });
    while (!existsSync(path)) await Bun.sleep(1);
    writeFileSync(mark, "", { flag: "wx" });
    setTimeout(() => after(one, path, mark), 200);
    return { outcome: await sent, left: readdirSync(one.replies) };
  };
  const finish = (path: string, mark: string): void => {
    unlinkSync(path);
    unlinkSync(mark);
  };
  // It carries the answer out and says so.
  expect(await caught(({ write }, path, mark) => { finish(path, mark); write(taken(card, id(6))); })).toEqual({ outcome: { outcome: "taken" }, left: [] });
  expect(await caught(({ write }, path, mark) => { finish(path, mark); write(refused(card, id(6), "late")); })).toEqual({ outcome: { outcome: "refused", why: "late" }, left: [] });
  // It has the request and ends before it says anything.
  expect(await caught((_one, path, mark) => finish(path, mark))).toEqual({ outcome: { outcome: "unknown" }, left: [] });
  // It cannot delete the request, so it gives the mark away again: now the request can be taken back.
  expect(await caught((_one, _path, mark) => unlinkSync(mark))).toEqual({ outcome: { outcome: "notTaken" }, left: [] });
  // It hangs with the mark in its hand.
  expect((await caught(() => undefined)).outcome).toEqual({ outcome: "unknown" });
});

test("a commander that starts again or leaves in between leaves it open what became of the request", async () => {
  const { place, replies, write } = commander(card);
  const sent = sendReply(place, { request: id(7), ask: card.open.id, wish: { button: 0 } }, SHORT);
  while (readdirSync(replies).length === 0) await Bun.sleep(1);
  // The new one empties the folder and has another token; a result in its file is none for this request.
  await Bun.sleep(30);
  for (const name of readdirSync(replies)) rmSync(join(replies, name));
  write({ ...taken(nothing, id(7)), token: "another" });
  expect(await sent).toEqual({ outcome: "unknown" });
});

test("a repeat is never written, and never called not taken", async () => {
  const { place, look, found, replies, write } = commander(card);
  // dgrm takes the first one and hangs before it says anything; after that it takes nothing.
  look(() => {
    for (const timer of looking.splice(-1)) clearInterval(timer);
    return undefined;
  });
  const reply = { request: id(10), ask: card.open.id, wish: { button: 0 } } as const;
  const repeat = { ...reply, again: true } as const;
  expect(await sendReply(place, reply, SHORT)).toEqual({ outcome: "unknown" });
  const again = sendReply(place, repeat, SHORT);
  await Bun.sleep(60);
  expect(readdirSync(replies)).toEqual([]);
  expect(await again).toEqual({ outcome: "unknown" });
  expect(found).toHaveLength(1);
  // It goes on after all: the same id hears it.
  setTimeout(() => write(taken(card, id(10))), 60);
  expect(await sendReply(place, repeat, SHORT)).toEqual({ outcome: "taken" });
  // A new id is a first try.
  expect(await sendReply(place, { ...reply, request: id(11) }, SHORT)).toEqual({ outcome: "notTaken" });
});

test("a repeat needs no memory of its first try: not after a new start of this process, and not after many others", async () => {
  // An earlier process wrote the first try, and dgrm took it and hangs.
  const { place, replies } = commander(card);
  const repeat = { request: id(12), ask: card.open.id, wish: { button: 0 }, again: true } as const;
  expect(await sendReply(place, repeat, SHORT)).toEqual({ outcome: "unknown" });
  // Hundreds of others come in between.
  const others = Array.from({ length: 300 }, (_none, at) => sendReply(place, { request: id(1000 + at), ask: card.open.id, wish: { button: 0 } }, SHORT));
  await Promise.all(others);
  expect(await sendReply(place, repeat, SHORT)).toEqual({ outcome: "unknown" });
  expect(readdirSync(replies)).toEqual([]);
  // Whatever the earlier process left there is not taken back either.
  writeFileSync(join(replies, `${id(12)}.json`), "{}", { mode: 0o600 });
  expect(await sendReply(place, repeat, SHORT)).toEqual({ outcome: "unknown" });
  expect(readdirSync(replies)).toEqual([`${id(12)}.json`]);
  // Nothing is said about a question that is gone without a trace: it may have been carried out.
  expect(await sendReply(commander(nothing).place, repeat, SHORT)).toEqual({ outcome: "unknown" });
});

test("a repeat hears that the question ended in another way", async () => {
  const repeat = { request: id(19), ask: card.open.id, wish: { button: 0 }, again: true } as const;
  // At the computer, by the time, and from another phone.
  for (const end of [{ how: "computer", button: 1 }, { how: "alone", button: 1 }, { how: "phone", button: 1, request: id(9) }]) {
    const over = { ...nothing, closed: [{ id: card.open.id, ...end }] };
    const expected = { outcome: "refused", why: "closed", how: end.how, button: 1 };
    const from = performance.now();
    expect(JSON.stringify(await sendReply(commander(over).place, repeat, SHORT))).toBe(JSON.stringify(expected));
    expect(performance.now() - from).toBeLessThan(SHORT.wait);
    // Also when it ends while the repeat waits.
    const { place, write } = commander(card);
    setTimeout(() => write(over), 60);
    expect(JSON.stringify(await sendReply(place, repeat, SHORT))).toBe(JSON.stringify(expected));
  }
  // A touch closes no question. That dgrm no longer knows its result says nothing, so the end of the question does not either.
  const { button: _button, ...touch } = { ...repeat, wish: { touch: true } as const, button: 0 };
  const later = { ...nothing, closed: [{ id: card.open.id, how: "computer", button: 1 }], replies: Array.from({ length: 32 }, (_none, at) => ({ request: id(2000 + at), outcome: "taken" })) };
  expect(await sendReply(commander(later).place, touch, SHORT)).toEqual({ outcome: "unknown" });
  // When it ended by this very request, that was taken.
  const mine = commander({ ...nothing, closed: [{ id: card.open.id, how: "phone", button: 0, request: id(19) }] });
  expect(await sendReply(mine.place, repeat, SHORT)).toEqual({ outcome: "taken" });
});

test("a repeat that overtakes its first try does not keep it from being written", async () => {
  const { place, look, found } = commander(card);
  const reply = { request: id(20), ask: card.open.id, wish: { button: 0 } } as const;
  const repeat = sendReply(place, { ...reply, again: true }, SHORT);
  await Bun.sleep(30);
  look((request) => taken(card, request));
  expect(await Promise.all([sendReply(place, reply, SHORT), repeat])).toEqual([{ outcome: "taken" }, { outcome: "taken" }]);
  expect(found).toHaveLength(1);
  // While the first try is taken back, the repeat does not repeat its word.
  const slow = commander(card);
  expect(await Promise.all([sendReply(slow.place, reply, SHORT), sendReply(slow.place, { ...reply, again: true }, SHORT)])).toEqual([{ outcome: "notTaken" }, { outcome: "unknown" }]);
});

test("after unknown a new id is safe: the first of the two is carried out, and the other hears how the question ended", async () => {
  const { place, look, found } = commander(card);
  // An earlier try still lies there when dgrm goes on.
  writeFileSync(join(place.folder, "replies", `${id(21)}.json`), JSON.stringify({ button: 0 }), { mode: 0o600 });
  let file: JsonObject = card;
  setTimeout(() => look((request) => {
    file = file === card ? { ...nothing, closed: [{ id: card.open.id, how: "phone", button: 0, request }], replies: [{ request, outcome: "taken" }] }
      : { ...file, replies: [{ request: id(21), outcome: "taken" }, { request, outcome: "refused", why: "closed" }] };
    return file;
  }), 60);
  expect(await sendReply(place, { request: id(22), ask: card.open.id, wish: { button: 1 } }, SHORT)).toEqual({ outcome: "refused", why: "closed", how: "phone", button: 0 });
  expect(found).toHaveLength(2);
  expect(await sendReply(place, { request: id(21), ask: card.open.id, wish: { button: 0 }, again: true }, SHORT)).toEqual({ outcome: "taken" });
});

test("a folder that is swapped for a link is neither written to nor deleted from", async () => {
  for (const which of ["folder", "replies"] as const) {
    /** Puts a link to a folder outside in its place; that one holds a file with the name of the request. */
    const swap = (one: ReturnType<typeof commander>): string => {
      const at = which === "folder" ? one.place.folder : one.replies;
      const outside = `${at}-outside`;
      renameSync(at, outside);
      symlinkSync(outside, at);
      return which === "folder" ? join(outside, "replies") : outside;
    };
    // Between the look at the question and the writing: the wish is read there.
    const early = commander(card);
    let outside = "";
    const wish = {
      get button() {
        if (outside === "") outside = swap(early);
        return 0;
      },
    };
    const seen: string[] = [];
    const watch = setInterval(() => void (outside === "" || seen.push(...readdirSync(outside))), 1);
    expect([which, await sendReply(early.place, { request: id(13), ask: card.open.id, wish }, SHORT)]).toEqual([which, { outcome: "notTaken" }]);
    clearInterval(watch);
    expect([outside === "", seen]).toEqual([false, []]);
    // Between the writing and the taking back.
    const late = commander(card);
    const sent = sendReply(late.place, { request: id(14), ask: card.open.id, wish: { button: 0 } }, SHORT);
    while (!existsSync(join(late.replies, `${id(14)}.json`))) await Bun.sleep(1);
    const kept = swap(late);
    expect([which, await sent]).toEqual([which, { outcome: "unknown" }]);
    expect(readdirSync(kept)).toEqual([`${id(14)}.json`]);
  }
});

test("a repeat after a new start of dgrm does not get the word of the old one", async () => {
  const one = commander(card);
  const reply = { request: id(15), ask: card.open.id, wish: { button: 0 } } as const;
  const old = sendReply(one.place, reply, SHORT);
  while (!existsSync(join(one.replies, `${id(15)}.json`))) await Bun.sleep(1);
  // The new one empties the folder, as dgrm does, and knows nothing of the question.
  for (const name of readdirSync(one.replies)) rmSync(join(one.replies, name));
  one.write({ ...nothing, token: "another" });
  expect(await sendReply({ ...one.place, token: "another" }, reply, SHORT)).toEqual({ outcome: "refused", why: "unknown" });
  expect(await old).toEqual({ outcome: "unknown" });
});

test("a file of the same name for a new start of dgrm is not taken back by the old request", async () => {
  const one = commander(card);
  const reply = { request: id(16), ask: card.open.id, wish: { button: 0 } } as const;
  const old = sendReply(one.place, reply, SHORT);
  const path = join(one.replies, `${id(16)}.json`);
  while (!existsSync(path)) await Bun.sleep(1);
  one.write({ ...card, token: "another" });
  writeFileSync(path, "{}", { mode: 0o600 });
  expect(await old).toEqual({ outcome: "unknown" });
  expect(existsSync(path)).toBe(true);
});

test("two calls with one id get the same word when dgrm hangs", async () => {
  const { place, replies } = commander(card);
  const reply = { request: id(17), ask: card.open.id, wish: { button: 0 } } as const;
  const first = sendReply(place, reply, SHORT);
  await Bun.sleep(100);
  expect(await Promise.all([first, sendReply(place, reply, SHORT)])).toEqual([{ outcome: "notTaken" }, { outcome: "notTaken" }]);
  expect(readdirSync(replies)).toEqual([]);
});

test("the end of a question counts only for that question", async () => {
  // The id was used for the card; now it comes with another question.
  const other = { ...form, closed: [{ id: card.open.id, how: "phone", button: 0, request: id(18) }], replies: [{ request: id(18), outcome: "taken" }] };
  const { place, look, found } = commander(other);
  look((request) => taken(other, request));
  expect(await sendReply(place, { request: id(18), ask: form.open.id, wish: { answers: [] } }, SHORT)).toEqual({ outcome: "refused", why: "unfit" });
  expect(found).toEqual([]);
  // For its own question it was taken, also when the question ended by something else later.
  expect(await sendReply(place, { request: id(18), ask: card.open.id, wish: { button: 0 } }, SHORT)).toEqual({ outcome: "taken" });
  const touched = commander({ ...nothing, closed: [{ id: card.open.id, how: "computer", button: 1 }], replies: [{ request: id(18), outcome: "taken" }] });
  expect(await sendReply(touched.place, { request: id(18), ask: card.open.id, wish: { touch: true } }, SHORT)).toEqual({ outcome: "taken" });
});

test("a folder that takes no answers gets none", async () => {
  const wish = { button: 0 } as const;
  const gone = commander(card);
  rmSync(gone.replies, { recursive: true });
  expect(await sendReply(gone.place, { request: id(8), ask: card.open.id, wish }, SHORT)).toEqual({ outcome: "notTaken" });
  // Open to others, or a link: dgrm would read there, so a request that was written would be found.
  const open = commander(card);
  open.look((request) => taken(card, request));
  for (const mode of [0o755, 0o710, 0o702]) {
    chmodSync(open.replies, mode);
    expect([mode, await sendReply(open.place, { request: id(8), ask: card.open.id, wish }, SHORT)]).toEqual([mode, { outcome: "notTaken" }]);
  }
  const linked = commander(card);
  renameSync(linked.replies, `${linked.replies}-real`);
  symlinkSync(`${linked.replies}-real`, linked.replies);
  linked.look((request) => taken(card, request));
  expect(await sendReply(linked.place, { request: id(8), ask: card.open.id, wish }, SHORT)).toEqual({ outcome: "notTaken" });
  // A link that has private rights itself, as one made under this umask has on macOS: only its kind tells it apart.
  const quiet = commander(card);
  renameSync(quiet.replies, `${quiet.replies}-real`);
  const umask = process.umask(0o077);
  symlinkSync(`${quiet.replies}-real`, quiet.replies);
  process.umask(umask);
  if (process.platform === "darwin") expect(lstatSync(quiet.replies).mode & 0o777).toBe(0o700);
  quiet.look((request) => taken(card, request));
  expect(await sendReply(quiet.place, { request: id(8), ask: card.open.id, wish }, SHORT)).toEqual({ outcome: "notTaken" });
  expect([open.found, linked.found, quiet.found]).toEqual([[], [], []]);
  // The question itself cannot be read: no such feature.
  expect(await sendReply({ ...open.place, token: "another" }, { request: id(8), ask: card.open.id, wish }, SHORT)).toBeNull();
  expect(await sendReply({ ...open.place, token: "another" }, { request: id(8), ask: card.open.id, wish, again: true }, SHORT)).toBeNull();
});

test("a request to restart is dgrm's to decide, and not written when nothing is offered", async () => {
  const renew = "0.9.64";
  const offered: JsonObject = { ...nothing, version: "0.9.63", renewal: { version: renew, step: "offered" } };
  const { place, look, found, replies } = commander(offered);
  look((request) => taken(offered, request));
  expect(await sendReply(place, { request: id(1), wish: { renew } }, SHORT)).toEqual({ outcome: "taken" });
  expect(found).toHaveLength(1);
  const { at: _at, ...written } = found[0] ?? {};
  expect(written).toEqual({ schema: "dogr-pi-commander.reply/1", token, renew });
  expect(readdirSync(replies)).toEqual([]);
  // A question came up in between: dgrm says so.
  const covered = commander(offered);
  covered.look((request) => refused({ ...offered, open: card.open }, request, "open"));
  expect(await sendReply(covered.place, { request: id(2), wish: { renew } }, SHORT)).toEqual({ outcome: "refused", why: "open" });
  // Nothing is offered: it is not even written.
  for (const [file, why] of [[{ ...nothing, version: "0.9.63" }, "none"], [{ ...card, version: "0.9.63" }, "open"], [nothing, "none"]] as const) {
    const quiet = commander(file);
    quiet.look((request) => taken(file, request));
    expect(await sendReply(quiet.place, { request: id(3), wish: { renew } }, SHORT)).toEqual({ outcome: "refused", why });
    expect(quiet.found).toEqual([]);
  }
});

test("a body that asks for a restart is exactly that", () => {
  const good = { request: id(1), renew: "0.9.64" };
  expect(parseReplyBody(good)).toEqual({ request: id(1), wish: { renew: "0.9.64" } });
  expect(parseReplyBody({ ...good, again: true })).toEqual({ request: id(1), wish: { renew: "0.9.64" }, again: true });
  const wrong: JsonValue[] = [
    { renew: "0.9.64" }, { ...good, renew: true }, { ...good, renew: "v0.9.64" }, { ...good, renew: "0.9.64\n" }, { ...good, renew: "0.9.64-x" }, { ...good, renew: "../x" },
    { ...good, ask: "a" }, { ...good, ask: "a", button: 0 }, { ...good, touch: true }, { ...good, path: "/x" }, { ...good, again: false },
  ];
  for (const body of wrong) expect([body, parseReplyBody(body)]).toEqual([body, null]);
});

test("a body that is not exactly right is no request", () => {
  const good = { request: id(1), ask: "a", button: 0 };
  expect(parseReplyBody(good)).toEqual({ request: id(1), ask: "a", wish: { button: 0 } });
  expect(parseReplyBody({ ...good, again: true })).toEqual({ request: id(1), ask: "a", wish: { button: 0 }, again: true });
  const wrong: (JsonValue | undefined)[] = [
    undefined, null, [], "text", {}, { ...good, more: 1 }, { ...good, again: false }, { ...good, again: 1 }, { request: id(1), ask: "a", again: true }, { ...good, touch: true }, { request: id(1), ask: "a" }, { ...good, ask: "" }, { ...good, ask: 1 },
    { ...good, request: "../../ask" }, { ...good, request: "00000000-0000-4000-9000-00000000000A" }, { ...good, request: `${id(1)}\n` },
    { ...good, button: -1 }, { ...good, button: 0.5 }, { ...good, button: "0" }, { request: id(1), ask: "a", touch: false },
    ...[{}, [1], [{ question: "q" }], [{ question: 1, chosen: [] }], [{ question: "q", chosen: ["0"] }], [{ question: "q", chosen: [], own: 1 }], [{ question: "q", chosen: [], label: "x" }]]
      .map((answers) => ({ request: id(1), ask: "a", answers })),
  ];
  for (const body of wrong) expect([body, parseReplyBody(body)]).toEqual([body, null]);
});

test("the whole wait fits into a forwarded write", () => {
  expect(FIND_MS + REPLY_TIMING.wait + REPLY_TIMING.back).toBeLessThanOrEqual(WRITE_BUDGET_MS - 500);
  expect(LATEST_MS).toBe(15_000);
});
