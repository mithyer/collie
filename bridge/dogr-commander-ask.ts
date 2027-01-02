// The open question of a commander (`dgrm`), as it writes it into `ask.json` for the phone (dogr-pi-commander's src/phone.ts, and "The
// open question for the phone" in its docs/design.md). The claim names the folder; nothing of it is believed before it was checked. When
// a check fails, the commander counts as one that writes no question down, which is also what an older `dgrm` is.
// TEST:bridge/dogr-commander-ask.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module parses an untrusted file. */
import { constants } from "node:fs";
import { lstat, open as openFile, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { AskPlace } from "./dogr-commander.ts";
import type { JsonObject, JsonValue } from "./json.ts";
import { redactText } from "./redact.ts";

/** The one form of the file this build understands. */
export const ASK_SCHEMA = "dogr-pi-commander.ask/1";
/** The name of the file. */
export const ASK_FILE = "ask.json";
/** The most bytes of the file. `dgrm` does not look at the size; a question that is longer can only be answered at the computer. */
export const ASK_LARGEST = 256 * 1024;

/** What the path of a commander's folder ends with: its own folder of the state folder, then the key of the space. */
const FOLDER_END = /\/dogr-pi-commander\/[0-9a-f]{16}$/u;
/** The permission bits of everybody but the owner. */
const OTHERS = 0o077;

/** One option of a question. The client names it by its place in the list, because its label may be masked. */
export interface AskOption {
  readonly label: string;
  /** What happens when it is chosen. */
  readonly what: string;
  readonly pros: readonly string[];
  readonly cons: readonly string[];
  /** Why the commander recommends it; only the recommended one has it. */
  readonly recommended?: string;
}

/** One question of a form. */
export interface AskQuestion {
  /** Stays the same while other questions come and go. */
  readonly id: string;
  readonly topic: string;
  readonly question: string;
  readonly background?: string;
  /** Whether several options can be chosen together. */
  readonly several: boolean;
  readonly options: readonly AskOption[];
}

/** One button of a card, named by its place like an option. The last one is the harmless one. */
export interface AskButton {
  readonly label: string;
  /** False when it can only be pressed at the computer. */
  readonly phone: boolean;
}

/** A confirmation of the window itself; nothing more is said about it. */
export interface LocalAsk {
  readonly id: string;
  readonly kind: "local";
}

/** A question with buttons, of plain code or of a plugin. */
export interface CardAsk {
  readonly id: string;
  readonly kind: "card";
  /** When it is answered without the user, in milliseconds since 1970 by this computer's clock; absent when nothing is counted. */
  readonly answersAt?: number;
  /** The button that is pressed then. */
  readonly answersWith?: number;
  readonly title: string;
  readonly message: string;
  readonly buttons: readonly AskButton[];
}

/** The questions of the commander itself. */
export interface FormAsk {
  readonly id: string;
  readonly kind: "form";
  /** Whether it was put aside at the computer. It can be answered all the same. */
  readonly aside: boolean;
  /** As in {@link CardAsk}. */
  readonly answersAt?: number;
  readonly questions: readonly AskQuestion[];
}

/** What waits for the user. */
export type OpenAsk = LocalAsk | CardAsk | FormAsk;

/** How a question ended: at the computer, from a phone, by itself after a time, because others took its place, or with what it was about. */
const HOWS = ["computer", "phone", "alone", "replaced", "gone"] as const;
export type AskHow = (typeof HOWS)[number];

/** One question that is over. */
export interface ClosedAsk {
  readonly id: string;
  readonly how: AskHow;
  /** The button that was pressed, for a card. */
  readonly button?: number;
  /** The id of the request that brought the answer, when it came from a phone. */
  readonly request?: string;
}

/** What became of a request from a phone. */
export type AskResult = { readonly request: string; readonly outcome: "taken" } | { readonly request: string; readonly outcome: "refused"; readonly why: string };

/** How far the change to a newer `dgrm` is: it can be asked for, or it is installed, tried out, or waits until the commander may stop. */
const STEPS = ["offered", "installing", "trying", "waiting"] as const;
/** What went wrong with it the last time: the new version does not start, or the change to it failed. */
const FAILURES = ["check", "restart"] as const;

/** A newer version that is installed, or the change to one that is under way. */
export interface Renewal {
  readonly version: string;
  readonly step: (typeof STEPS)[number];
  readonly failed?: (typeof FAILURES)[number];
}

/** The file, without its token. */
export interface AskDocument {
  /** The version that runs. One that does not say it takes no request for a restart. */
  readonly version?: string;
  /** Absent when no newer version is installed and no change to one is under way. */
  readonly renewal?: Renewal;
  /** Absent when nothing waits. */
  readonly open?: OpenAsk;
  /** The last ones that were open, the newest last. */
  readonly closed: readonly ClosedAsk[];
  readonly replies: readonly AskResult[];
}

/** Said for a file that is not as `dgrm` writes it; no text of the file goes with it. */
class Malformed extends Error {}

/** Narrows a parsed value to a JSON object. */
function objectOf(value: JsonValue | undefined): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Malformed();
  return value;
}

function textOf(value: JsonValue | undefined): string {
  if (typeof value !== "string") throw new Malformed();
  return value;
}

/** An id: a text that is not empty. */
function idOf(value: JsonValue | undefined): string {
  const id = textOf(value);
  if (id === "") throw new Malformed();
  return id;
}

function flagOf(value: JsonValue | undefined): boolean {
  if (typeof value !== "boolean") throw new Malformed();
  return value;
}

/** A place in a list, or a time. */
function numberOf(value: JsonValue | undefined): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Malformed();
  return value;
}

function listOf<T>(value: JsonValue | undefined, read: (one: JsonValue | undefined) => T): T[] {
  if (!Array.isArray(value)) throw new Malformed();
  return value.map(read);
}

/** Reads a field that may be missing. */
function maybe<T>(value: JsonValue | undefined, read: (one: JsonValue) => T): T | undefined {
  return value === undefined ? undefined : read(value);
}

function optionOf(value: JsonValue | undefined): AskOption {
  const one = objectOf(value);
  const option = { label: textOf(one.label), what: textOf(one.what), pros: listOf(one.pros, textOf), cons: listOf(one.cons, textOf) };
  const recommended = maybe(one.recommended, textOf);
  return recommended === undefined ? option : { ...option, recommended };
}

function questionOf(value: JsonValue | undefined): AskQuestion {
  const one = objectOf(value);
  const question = { id: idOf(one.id), topic: textOf(one.topic), question: textOf(one.question), several: flagOf(one.several), options: listOf(one.options, optionOf) };
  const background = maybe(one.background, textOf);
  return background === undefined ? question : { ...question, background };
}

function buttonOf(value: JsonValue | undefined): AskButton {
  const one = objectOf(value);
  return { label: textOf(one.label), phone: flagOf(one.phone) };
}

/** These are filled one field after the other, so that a field that is missing in the file stays missing. */
type MutableCard = { -readonly [K in keyof CardAsk]: CardAsk[K] };
type MutableForm = { -readonly [K in keyof FormAsk]: FormAsk[K] };
type MutableClosed = { -readonly [K in keyof ClosedAsk]: ClosedAsk[K] };

function openOf(value: JsonValue): OpenAsk {
  const one = objectOf(value);
  const id = idOf(one.id);
  if (one.kind === "local") return { id, kind: "local" };
  const answersAt = maybe(one.answersAt, numberOf);
  if (one.kind === "card") {
    const card: MutableCard = { id, kind: "card", title: textOf(one.title), message: textOf(one.message), buttons: listOf(one.buttons, buttonOf) };
    if (answersAt !== undefined) card.answersAt = answersAt;
    const answersWith = maybe(one.answersWith, numberOf);
    if (answersWith !== undefined) card.answersWith = answersWith;
    return card;
  }
  if (one.kind !== "form") throw new Malformed();
  const form: MutableForm = { id, kind: "form", aside: flagOf(one.aside), questions: listOf(one.questions, questionOf) };
  if (answersAt !== undefined) form.answersAt = answersAt;
  return form;
}

/** Reads the end of a question; `undefined` for a way to end that this build does not know, which leaves the others readable. */
function closedOf(value: JsonValue | undefined): ClosedAsk | undefined {
  const one = objectOf(value);
  const said = idOf(one.how);
  const how = HOWS.find((known) => known === said);
  if (how === undefined) return undefined;
  const closed: MutableClosed = { id: idOf(one.id), how };
  const button = maybe(one.button, numberOf);
  if (button !== undefined) closed.button = button;
  const request = maybe(one.request, idOf);
  if (request !== undefined) closed.request = request;
  return closed;
}

function resultOf(value: JsonValue | undefined): AskResult {
  const one = objectOf(value);
  const request = idOf(one.request);
  if (one.outcome === "taken") return { request, outcome: "taken" };
  const why = textOf(one.why);
  // One plain word goes on to the client, never a sentence.
  if (one.outcome !== "refused" || !/^[a-z]{1,32}$/u.test(why)) throw new Malformed();
  return { request, outcome: "refused", why };
}

/** A version as `dgrm` names it. Nothing else goes on to a client. */
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/u;

/**
 * Whether a value is a version, `X.Y.Z` and nothing else.
 * @param value The value.
 */
export function isVersion(value: JsonValue | undefined): value is string {
  return typeof value === "string" && VERSION.test(value);
}

/** Reads how it stands with a newer version. What this build does not know counts as none: the question beside it has to stay readable. */
// TEST:bridge/dogr-commander-ask.test.ts[a renewal this build does not know]
function renewalOf(value: JsonValue | undefined): Renewal | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { version } = value;
  const step = STEPS.find((known) => known === value.step);
  if (step === undefined || !isVersion(version)) return undefined;
  const failed = FAILURES.find((known) => known === value.failed);
  return failed === undefined ? { version, step } : { version, step, failed };
}

/** Reads which version runs and whether a newer one waits; only what is there and known. */
function versionsOf({ version, renewal }: JsonObject): Pick<AskDocument, "version" | "renewal"> {
  // One that does not say its own version is older than this request, whatever else it writes.
  if (!isVersion(version)) return {};
  const next = renewalOf(renewal);
  return next === undefined ? { version } : { version, renewal: next };
}

/**
 * Reads the content of the file.
 * @param text The content.
 * @param token The token of the claim.
 * @returns What is open and what is over; `null` when another start of the commander wrote it, or when it is not as `dgrm` writes it.
 */
// TEST:bridge/dogr-commander-ask.test.ts[a file that is not exactly right is no file]
export function parseAsk(text: string, token: string): AskDocument | null {
  try {
    const value: JsonValue = JSON.parse(text);
    const file = objectOf(value);
    if (file.schema !== ASK_SCHEMA || file.token !== token) return null;
    const closed = listOf(file.closed, closedOf).filter((one) => one !== undefined);
    const over = { ...versionsOf(file), closed, replies: maybe(file.replies, (replies) => listOf(replies, resultOf)) ?? [] };
    const waiting = maybe(file.open, openOf);
    return waiting === undefined ? over : { ...over, open: waiting };
  } catch {
    return null;
  }
}

/**
 * Whether something belongs to the user of this process and nobody else can reach it. Never true where there are no such numbers.
 * @param about What the system says about it.
 * @param user The number of the user.
 */
export function isPrivate(about: { readonly uid: number; readonly mode: number }, user: number | undefined): boolean {
  return user !== undefined && about.uid === user && (about.mode & OTHERS) === 0;
}

/**
 * Checks the folder of a claim: a whole path that ends as `dgrm` names it, without a link in it, and for this user alone.
 * @param folder The path.
 * @param user The number of the user; only tests give another.
 */
// TEST:bridge/dogr-commander-ask.test.ts[a folder that is not the commander's own is not read]
export async function isAskFolder(folder: string, user = process.getuid?.()): Promise<boolean> {
  if (!isAbsolute(folder) || !FOLDER_END.test(folder)) return false;
  try {
    if ((await realpath(folder)) !== folder) return false;
    const about = await lstat(folder);
    return about.isDirectory() && isPrivate(about, user);
  } catch {
    return false;
  }
}

/**
 * Reads a file up to a limit, whatever its size was said to be: it can grow while it is read.
 * @param file The open file.
 * @param most The most bytes it may have.
 * @returns Its bytes; `null` when there are more. No more than one byte past the limit is ever read.
 */
// TEST:bridge/dogr-commander-ask.test.ts[no more than the limit and one byte is read, however much a file grows]
export async function readAtMost(
  file: { read(into: Uint8Array, at: number, length: number): Promise<{ readonly bytesRead: number }> },
  most: number,
): Promise<Uint8Array | null> {
  const bytes = new Uint8Array(most + 1);
  let size = 0;
  while (size < bytes.length) {
    const { bytesRead } = await file.read(bytes, size, bytes.length - size);
    if (bytesRead === 0) return bytes.subarray(0, size);
    size += bytesRead;
  }
  return null;
}

/**
 * Reads the open question of a commander.
 * @param place Where its claim says it is.
 * @param user The number of the user; only tests give another.
 * @returns The question; `null` when the commander writes none down, or a check fails. Which one is told to nobody.
 */
// TEST:bridge/dogr-commander-ask.test.ts
export async function readAsk(place: AskPlace, user = process.getuid?.()): Promise<AskDocument | null> {
  if (!(await isAskFolder(place.folder, user))) return null;
  try {
    // Neither follows a link nor waits for the other end of a pipe.
    const file = await openFile(join(place.folder, ASK_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const about = await file.stat();
      if (!about.isFile() || !isPrivate(about, user) || about.size > ASK_LARGEST) return null;
      const bytes = await readAtMost(file, ASK_LARGEST);
      // Broken letters throw, and the file counts as absent.
      return bytes === null ? null : parseAsk(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), place.token);
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** The open question in the list of commanders: enough to know that there is one, and no word of it. */
export interface AskSummary {
  readonly id: string;
  readonly kind: OpenAsk["kind"];
  /** How many questions it has; 1 for a card and for a confirmation of the window. */
  readonly count: number;
  /** Whether the form was put aside at the computer. */
  readonly aside: boolean;
}

/**
 * Sums up what is open.
 * @param ask The question.
 * @returns Its summary, without any text.
 */
// TEST:bridge/dogr-commander-route.test.ts[the list says that there is a question and no word of it]
export function askSummary(ask: OpenAsk): AskSummary {
  return { id: ask.id, kind: ask.kind, count: ask.kind === "form" ? ask.questions.length : 1, aside: ask.kind === "form" && ask.aside };
}

/** The open question on the wire: `answersAt` as the seconds that are left, because the clock of a phone can be wrong. */
export type AskWire =
  | LocalAsk
  | (Omit<CardAsk, "answersAt"> & { readonly secondsLeft?: number })
  | (Omit<FormAsk, "answersAt"> & { readonly secondsLeft?: number });

/** Masks an option; its place in the list names it. */
function maskedOption(option: AskOption, mask: (text: string) => string): AskOption {
  const shown = { label: mask(option.label), what: mask(option.what), pros: option.pros.map(mask), cons: option.cons.map(mask) };
  return option.recommended === undefined ? shown : { ...shown, recommended: mask(option.recommended) };
}

function maskedQuestion(question: AskQuestion, mask: (text: string) => string): AskQuestion {
  const { id, several } = question;
  const shown = { id, topic: mask(question.topic), question: mask(question.question), several, options: question.options.map((option) => maskedOption(option, mask)) };
  return question.background === undefined ? shown : { ...shown, background: mask(question.background) };
}

/**
 * The open question as a client gets it. Every field is named here, so that nothing new gets out by itself.
 * @param ask The question.
 * @param redact Whether this bridge masks secret shapes (`COLLIE_REDACT`).
 * @param now This computer's clock, in milliseconds since 1970.
 * @returns The question with its texts masked and the time that is left, never below 0.
 */
// TEST:bridge/dogr-commander-route.test.ts[the whole question, with the time that is left]
export function askWire(ask: OpenAsk, redact: boolean, now: number): AskWire {
  if (ask.kind === "local") return { id: ask.id, kind: "local" };
  const mask = redact ? redactText : (text: string) => text;
  const left = ask.answersAt === undefined ? null : { secondsLeft: Math.max(0, Math.ceil((ask.answersAt - now) / 1000)) };
  if (ask.kind === "form") return { id: ask.id, kind: "form", aside: ask.aside, ...left, questions: ask.questions.map((question) => maskedQuestion(question, mask)) };
  const presses = ask.answersWith === undefined ? null : { answersWith: ask.answersWith };
  const buttons = ask.buttons.map(({ label, phone }) => ({ label: mask(label), phone }));
  return { id: ask.id, kind: "card", ...left, ...presses, title: mask(ask.title), message: mask(ask.message), buttons };
}
