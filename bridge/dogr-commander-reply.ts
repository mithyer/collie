// Brings an answer from the phone to a commander (`dgrm`): a file in `replies/`, next to its `ask.json` (dogr-pi-commander's src/reply.ts,
// and "Answers from the phone" in its docs/design.md). Only `dgrm` decides whether the answer fits what is open at that moment. This file
// waits for its word, and takes the answer back when none comes, so that nothing is carried out after the phone was told that it failed.
// TEST:bridge/dogr-commander-reply.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module parses an untrusted request. */
import { randomUUID } from "node:crypto";
import { link, lstat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AskPlace } from "./dogr-commander.ts";
import { isAskFolder, isPrivate, isVersion, readAsk, type AskDocument, type AskHow, type ClosedAsk, type OpenAsk } from "./dogr-commander-ask.ts";
import type { JsonObject, JsonValue } from "./json.ts";

/** The one form of a request `dgrm` understands. */
const REPLY_SCHEMA = "dogr-pi-commander.reply/1";
/** The folder with the requests. While it is there, answers are taken in. */
const REPLIES = "replies";
/** What the name of the mark ends with that a request belongs to one side: to `dgrm`, which takes it in, or to this file, which takes it back. */
const MARK = ".taken";
/** The most bytes of a request, for `dgrm` and for the body that brings one. */
export const REPLY_LARGEST = 64 * 1024;

/** The id of a request, which is the name of its file: a UUID in small letters. */
const REQUEST = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

/** The answer to one question of a form; the options are named by their places. */
export interface FilledQuestion {
  readonly question: string;
  readonly chosen: readonly number[];
  readonly own?: string;
}

/** What a request does to a question: presses a button, answers a form, or only starts the time anew. */
export type Wish = { readonly button: number } | { readonly answers: readonly FilledQuestion[] } | { readonly touch: true };

/** The wish that the commander restarts as the installed version. It is about no question. */
export interface RenewWish {
  /** The version that was offered. `dgrm` starts whichever is installed by then. */
  readonly renew: string;
}

/** A request of a client. */
export type AskReply = ReplyBase & ({ /** The id of the question it was made for. */ readonly ask: string; readonly wish: Wish } | { readonly ask?: undefined; readonly wish: RenewWish });

/** What every request has. */
interface ReplyBase {
  /** Its id. The same id is never carried out twice. */
  readonly request: string;
  /**
   * The client sent this request before and did not hear what became of it, so it is only looked for. Only the client can know that:
   * the first try may have come to an earlier process, or never have arrived. One that hides it deceives nobody but itself: it may hear
   * `notTaken` about a request that was carried out. No question is answered twice by that, because `dgrm` closes it with the first answer.
   */
  readonly again?: true;
}

/**
 * What became of a request.
 *
 * - `taken`: `dgrm` carried it out.
 * - `refused`: nothing happened. `why` is `dgrm`'s own word (`Why` in its src/reply.ts); with `closed`, `how` says how the question
 *   ended, and `button` which one was pressed, as long as `dgrm` remembers it.
 * - `notTaken`: nothing happened and nothing will, because the request was not written, or was taken back. Never said to a repeat.
 * - `unknown`: `dgrm` may have it. For {@link LATEST_MS} after the first try it can still be carried out. While the question is open, a
 *   new request with a new id is safe: the first one that `dgrm` takes closes the question, and the other is refused with `closed`.
 */
export type ReplyOutcome =
  | { readonly outcome: "taken" }
  | { readonly outcome: "refused"; readonly why: string; readonly how?: AskHow; readonly button?: number }
  | { readonly outcome: "notTaken" }
  | { readonly outcome: "unknown" };

/** How long after it was written `dgrm` still takes a request, in milliseconds (`OLDEST` in its src/reply.ts). */
export const LATEST_MS = 15_000;

/** How long to wait, in milliseconds. */
export interface ReplyTiming {
  /** For the word of `dgrm`, which looks four times a second while something is open. */
  readonly wait: number;
  /** For taking the request back, and for a last word when `dgrm` was faster. */
  readonly back: number;
}

/** With the time to find the commander (bridge/dogr-commander-reply-route.ts) below the 5 seconds of a forwarded write. */
export const REPLY_TIMING: ReplyTiming = { wait: 2_000, back: 750 };

/** How often the file is looked at while waiting, in milliseconds. */
const LOOK_MS = 100;

/** Whether a value is an object with no other fields than these. */
function has(value: JsonValue | undefined, fields: readonly string[]): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).every((key) => fields.includes(key));
}

/** Whether a value can be the place of an option or a button. */
function isPlace(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Reads the answer to one question; `null` for anything else. */
function filledOf(value: JsonValue): FilledQuestion | null {
  if (!has(value, ["question", "chosen", "own"])) return null;
  const { question, chosen, own } = value;
  if (typeof question !== "string" || !Array.isArray(chosen) || !chosen.every(isPlace)) return null;
  if (own === undefined) return { question, chosen };
  return typeof own === "string" ? { question, chosen, own } : null;
}

/** Reads what a request does; `null` unless it is exactly one thing. */
function wishOf({ button, answers, touch }: JsonObject): Wish | null {
  if ([button, answers, touch].filter((one) => one !== undefined).length !== 1) return null;
  if (touch === true) return { touch };
  if (isPlace(button)) return { button };
  if (!Array.isArray(answers)) return null;
  const filled = answers.map(filledOf).filter((one) => one !== null);
  return filled.length === answers.length ? { answers: filled } : null;
}

/**
 * Reads the body of a request.
 * @param body The parsed body: `{ request, ask }` and one of `button`, `answers` and `touch: true`, or `{ request, renew }` with the version
 *   that was offered; for a repeat also `again: true`.
 * @returns The request; `null` when it is not exactly that.
 */
// TEST:bridge/dogr-commander-reply.test.ts[a body that is not exactly right is no request]
export function parseReplyBody(body: JsonValue | undefined): AskReply | null {
  const isRenewal = has(body, ["request", "renew", "again"]);
  if (!isRenewal && !has(body, ["request", "ask", "button", "answers", "touch", "again"])) return null;
  const { request, ask, renew, again } = body;
  if (typeof request !== "string" || !REQUEST.test(request) || (again !== undefined && again !== true)) return null;
  const base = again === undefined ? { request } : { request, again };
  if (isRenewal) return isVersion(renew) ? { ...base, wish: { renew } } : null;
  const wish = wishOf(body);
  return wish === null || typeof ask !== "string" || ask === "" ? null : { ...base, ask, wish };
}

/** The refusal of an answer to a question that is over. */
function refusedClosed(closed: ClosedAsk | undefined): ReplyOutcome {
  const refused = { outcome: "refused", why: "closed" } as const;
  if (closed === undefined) return refused;
  return closed.button === undefined ? { ...refused, how: closed.how } : { ...refused, how: closed.how, button: closed.button };
}

/** What `dgrm` says became of a request; `undefined` as long as it says nothing. */
function resultOf(document: AskDocument, { request, ask }: AskReply): ReplyOutcome | undefined {
  // The question it ended is remembered on its own. When that is another one, the id was used before, and `dgrm` passes over it.
  const ended = document.closed.find((one) => one.request === request);
  if (ended !== undefined) return ended.id === ask ? { outcome: "taken" } : { outcome: "refused", why: "unfit" };
  const result = document.replies.find((one) => one.request === request);
  if (result === undefined) return undefined;
  if (result.outcome === "taken") return { outcome: "taken" };
  return result.why === "closed" ? refusedClosed(document.closed.find((one) => one.id === ask)) : { outcome: "refused", why: result.why };
}

/** Why an answer does not fit the question it was made for; `undefined` when `dgrm` has to look at it. */
function misfit(open: OpenAsk, wish: Wish): string | undefined {
  if (open.kind === "local") return "computer";
  if ("touch" in wish) return undefined;
  if (open.kind === "form") return "answers" in wish ? undefined : "unfit";
  const button = "button" in wish ? open.buttons[wish.button] : undefined;
  if (button === undefined) return "unfit";
  return button.phone ? undefined : "computer";
}

/** Refuses what cannot be right by what the file says already, so that it is not even written. */
function refusedHere({ open, closed, renewal }: AskDocument, { ask, wish }: AskReply): ReplyOutcome | undefined {
  // Without an offer `dgrm` may look for requests only every few seconds, and an older one does not know this request. Else it decides.
  if (ask === undefined) return renewal === undefined ? { outcome: "refused", why: open === undefined ? "none" : "open" } : undefined;
  // An id never comes back, so this is certain also when the file is a moment behind.
  const over = closed.find((one) => one.id === ask);
  if (over !== undefined) return refusedClosed(over);
  if (open === undefined) return { outcome: "refused", why: "unknown" };
  // Another id can be a form below a card. Only `dgrm` knows that.
  const why = open.id === ask ? misfit(open, wish) : undefined;
  return why === undefined ? undefined : { outcome: "refused", why };
}

/** Deletes a file of ours. `dgrm` tidies up what stays. */
async function remove(path: string): Promise<void> {
  await unlink(path).catch(() => undefined);
}

/** Whether the folder of the claim and the one with the requests are still the commander's own, and no links. Asked right before each change. */
// TEST:bridge/dogr-commander-reply.test.ts[a folder that is swapped for a link is neither written to nor deleted from]
async function isOwn(folder: string): Promise<boolean> {
  if (!(await isAskFolder(folder))) return false;
  try {
    const about = await lstat(join(folder, REPLIES));
    return about.isDirectory() && isPrivate(about, process.getuid?.());
  } catch {
    return false;
  }
}

/**
 * Puts a request where `dgrm` looks, whole or not at all, and never in place of one with the same id.
 * @param home The folder of the claim.
 * @returns False when it is certain that no request lies there.
 */
async function put(home: string, request: string, text: string): Promise<boolean> {
  if (!(await isOwn(home))) return false;
  const folder = join(home, REPLIES);
  // No name that ends as a request does: `dgrm` deletes those at once when they are none.
  const draft = join(folder, `${randomUUID()}.new`);
  try {
    await writeFile(draft, text, { flag: "wx", mode: 0o600 });
    await link(draft, join(folder, `${request}.json`));
    return true;
  } catch (error) {
    // The same request lies there already, from a try before: it is waited for, and not written once more.
    return error instanceof Error && "code" in error && error.code === "EEXIST";
  } finally {
    await remove(draft);
  }
}

/**
 * Takes a request back, in the way `dgrm` takes one in: whoever makes the mark has it.
 * @param home The folder of the claim.
 * @returns `back` when it is certain that `dgrm` never gets it; `gone` when it may have it; `busy` when the mark is there or cannot be
 *   made, or when the folder is not the commander's own any more.
 */
// TEST:bridge/dogr-commander-reply.test.ts[taken by dgrm just while it is taken back]
async function takeBack(home: string, request: string): Promise<"back" | "gone" | "busy"> {
  if (!(await isOwn(home))) return "busy";
  const folder = join(home, REPLIES);
  const mark = join(folder, `${request}${MARK}`);
  try {
    await writeFile(mark, "", { flag: "wx", mode: 0o600 });
  } catch {
    return "busy";
  }
  try {
    await unlink(join(folder, `${request}.json`));
    return "back";
  } catch {
    return "gone";
  } finally {
    await remove(mark);
  }
}

/**
 * Looks for the word of `dgrm` until a time, by a clock that nobody can set, and tries something else in between.
 * @param between Hears whether the same start of `dgrm` still writes the file; true ends the wait, because the request is back.
 */
async function lookUntil(place: AskPlace, reply: AskReply, end: number, between: (there: boolean) => Promise<boolean>): Promise<ReplyOutcome | undefined> {
  for (;;) {
    const document = await readAsk(place);
    const result = document === null ? undefined : resultOf(document, reply);
    if (result !== undefined) return result;
    if (await between(document !== null)) return { outcome: "notTaken" };
    const left = end - performance.now();
    if (left <= 0) return undefined;
    await Bun.sleep(Math.min(LOOK_MS, left));
  }
}

/**
 * Looks for what became of a request that was sent before. Nothing is written and nothing is taken back, so nothing is certain unless
 * `dgrm` says it, or the question ended without this request.
 */
// TEST:bridge/dogr-commander-reply.test.ts[a repeat is never written, a repeat needs no memory, a repeat hears]
async function lookAgain(place: AskPlace, reply: AskReply, timing: ReplyTiming): Promise<ReplyOutcome | null> {
  let document = await readAsk(place);
  if (document === null) return null;
  const end = performance.now() + timing.wait + timing.back;
  for (;;) {
    // A touch closes no question, so the end of the question says nothing about it. A restart is about none.
    const over = reply.ask === undefined || "touch" in reply.wish ? undefined : document?.closed.find((one) => one.id === reply.ask);
    const word = document === null ? undefined : (resultOf(document, reply) ?? (over && refusedClosed(over)));
    if (word !== undefined) return word;
    const left = end - performance.now();
    if (left <= 0) return { outcome: "unknown" };
    await Bun.sleep(Math.min(LOOK_MS, left));
    document = await readAsk(place);
  }
}

/** Sends one request; see {@link sendReply}. */
async function send(place: AskPlace, reply: AskReply, timing: ReplyTiming): Promise<ReplyOutcome | null> {
  const before = await readAsk(place);
  if (before === null) return null;
  const known = resultOf(before, reply) ?? refusedHere(before, reply);
  if (known !== undefined) return known;
  const text = JSON.stringify({ schema: REPLY_SCHEMA, at: Date.now(), token: place.token, ask: reply.ask, ...reply.wish });
  if (Buffer.byteLength(text) > REPLY_LARGEST) return { outcome: "refused", why: "large" };
  if (!(await put(place.folder, reply.request, text))) return { outcome: "notTaken" };
  const answered = await lookUntil(place, reply, performance.now() + timing.wait, () => Promise.resolve(false));
  if (answered !== undefined) return answered;
  let state = "busy";
  const last = await lookUntil(place, reply, performance.now() + timing.back, async (there) => {
    // Once the request is gone, only a last word of `dgrm` can come. While the mark is there, `dgrm` may still give the request back.
    // Another start of `dgrm` emptied the folder, so what lies there now is not this request.
    if (there && state === "busy") state = await takeBack(place.folder, reply.request);
    return state === "back";
  });
  return last ?? { outcome: "unknown" };
}

/** The first tries that are on their way, by folder, token and id, so that the same one never runs twice at the same time. */
const running = new Map<string, Promise<ReplyOutcome | null>>();

/**
 * Sends a request to a commander and waits for what becomes of it. It never throws.
 * @param place Where the claim says the commander reads.
 * @param reply The request. When a first try with the same id is on its way, another one waits for that. A repeat (`again`) stands alone:
 *   it only looks, so it can neither hold up a first try that comes later nor pass on its `notTaken`.
 * @param timing How long to wait; only tests give another.
 * @returns What became of it; `null` when the commander takes no answers, because its question cannot be read.
 */
// TEST:bridge/dogr-commander-reply.test.ts
export async function sendReply(place: AskPlace, reply: AskReply, timing: ReplyTiming = REPLY_TIMING): Promise<ReplyOutcome | null> {
  if (reply.again) return lookAgain(place, reply, timing);
  const key = JSON.stringify([place.folder, place.token, reply.request]);
  const other = running.get(key);
  if (other !== undefined) return other;
  const mine = send(place, reply, timing).finally(() => running.delete(key));
  running.set(key, mine);
  return mine;
}
