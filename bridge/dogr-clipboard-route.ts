// `GET` and `POST /api/dogr/clipboard`: a phone reads and changes the clipboard that the Dogr desktop app keeps on this computer.
//
//   GET                                       every item with its text
//   POST application/json  { op, id, ... }    save, pin, duplicate, delete, leave, read
//   POST multipart/form-data ?item=<id>       one file, in the field `file`
//
// The dispatcher (stamped into server.ts by scripts/dogr-clipboard-stamp.ts) asks for a paired device that may write, for reading too: the
// texts are whatever a person copied. A member's clipboard is reached with `?host=`, and its own bridge answers.
//
// A refusal is `{ code }`. Neither a log nor an audit line ever gets a title, a text, a file name or an id.
// TEST:bridge/dogr-clipboard-route.test.ts
import { asJsonBoolean, asJsonNumber, asJsonObject, asJsonString, parseJsonObject } from "../web/src/lib/json.ts";
import type { AuditDetail, AuditLog } from "./audit.ts";
import { isMultipart, type PictureType } from "./dogr-clipboard-crew.ts";
import { maskClipboard } from "./dogr-clipboard-mask.ts";
import { ClipboardStore, clipboardRoot, ClipError, FILE_LIMIT, TEXT_LIMIT, type AddedFile, type ClipCode, type ClipItem, type SavedItem } from "./dogr-clipboard-store.ts";
import { isId, MAX_FILES, MAX_ITEMS, pathText, type ClipFile } from "./dogr-clipboard-text.ts";
import { gzipJsonResponse } from "./http-cache.ts";
import type { JsonObject, JsonValue } from "./json.ts";
import { CLIPBOARD_REFUSAL } from "./pane-clipboard.ts";
import { redactText } from "./redact.ts";
import type { MuxConfig } from "./types.ts";
import { imageExtFromBytes, MAX_UPLOAD_OVERHEAD } from "./uploads.ts";

/** The version of the answers. */
const WIRE_VERSION = 1;
/** The name of every audit line of this route, on the lead and on the member. */
export const CLIPBOARD_ACTION = "dogr.clipboard";
/** How long the bridge keeps a quiet connection of this route open, in seconds: longer than the lead's budget for a file. */
export const CLIPBOARD_ROUTE_BUDGET_S = 130;
/** The most text a listing carries, in bytes; the items after that come with their start only. */
const LIST_TEXT_LIMIT = 4_000_000;
/** How much of a text that is too long a listing carries, in characters. */
const HEAD_CHARS = 4_096;
/** The biggest JSON body, in bytes: a text of the limit grows when it is escaped. */
const JSON_BODY_LIMIT = 2_000_000;

/** Why the route did not do something. */
export type ClipRouteCode = ClipCode | "not_picture";

/** The status of each refusal. */
const STATUS = {
  invalid: 400,
  gone: 404,
  conflict: 409,
  too_long: 413,
  too_large: 413,
  not_picture: 415,
  masked: 422,
  too_many: 422,
  refused: 422,
  failed: 500,
} as const satisfies Record<ClipRouteCode, number>;

/** The pictures the phone shows that `imageExtFromBytes` knows, by their extension. */
const PICTURES: ReadonlyMap<string | null, PictureType> = new Map<string | null, PictureType>([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
]);

/** What the dispatcher gives the route. */
export interface ClipboardDeps {
  /** The audit log of the caller. */
  readonly audit: Pick<AuditLog, "record">;
  /** The paired device; `null` for a caller that is none, which is refused. */
  readonly device: string | null;
  /** The session the phone named. */
  readonly session: string;
  /** Whether this bridge masks secrets. */
  readonly redact: boolean;
  /** The biggest upload of this bridge, in bytes. */
  readonly maxUploadBytes: number;
  /** The clipboard; only tests give another than this computer's. */
  readonly store?: ClipboardStore;
}

/** One request, decided: the answer and what its audit line may say. */
interface Done {
  readonly answer: Response;
  readonly detail: AuditDetail;
}

/** This computer's clipboard. One for the whole bridge, because its changes wait for each other. */
let computer: ClipboardStore | undefined;

/** Adds the route to the capabilities of this bridge, so that the phone knows that it is there. */
// TEST:bridge/dogr-clipboard-route.test.ts[the capability is added to the others]
export function withClipboardCapability(capabilities: MuxConfig["capabilities"]): MuxConfig["capabilities"] {
  // SAFETY: upstream's MuxCapability union omits Dogr-only keys; crew `parseMuxReport` and clients keep extra booleans.
  return { ...capabilities, dogrClipboard: true } as MuxConfig["capabilities"];
}

/** The answer of a refusal. */
export function clipboardRefusal(code: ClipRouteCode): Response {
  return Response.json({ code }, { status: STATUS[code], headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}

/**
 * The content type of a picture the phone can show, from its first bytes; its name says nothing.
 * @param bytes The file.
 * @returns The type; `undefined` for everything else, which may hold a secret that nobody masked.
 */
// TEST:bridge/dogr-clipboard-route.test.ts[only pictures are sent]
function pictureType(bytes: Uint8Array): PictureType | undefined {
  const known = PICTURES.get(imageExtFromBytes(bytes));
  if (known !== undefined) return known;
  const head = Buffer.from(bytes.subarray(0, 10));
  const start = head.toString("latin1", 0, 4);
  if (start === "II*\0" || start === "MM\0*") return "image/tiff";
  // A bitmap has four zero bytes after its size; the two letters alone could begin a text.
  return head.length === 10 && start.startsWith("BM") && head.readUInt32LE(6) === 0 ? "image/bmp" : undefined;
}

/** Reads a body up to a limit, whatever its headers say about its size. */
async function bodyOf(req: Request, limit: number, over: ClipCode): Promise<Buffer<ArrayBuffer>> {
  if (Number(req.headers.get("content-length") ?? 0) > limit) throw new ClipError(over);
  const parts: Uint8Array[] = [];
  let size = 0;
  if (req.body !== null) {
    for await (const part of req.body) {
      size += part.byteLength;
      if (size > limit) throw new ClipError(over);
      parts.push(part);
    }
  }
  return Buffer.concat(parts);
}

/** A value that must be there. */
function needed<T>(value: T | undefined): T {
  if (value === undefined) throw new ClipError("invalid");
  return value;
}

/** A list that must be there. */
function listOf(value: JsonValue | undefined): JsonValue[] {
  if (!Array.isArray(value)) throw new ClipError("invalid");
  return value;
}

/** The JSON object of a request. */
async function fieldsOf(req: Request): Promise<JsonObject> {
  return needed(parseJsonObject((await bodyOf(req, JSON_BODY_LIMIT, "too_long")).toString("utf8")));
}

/** The files a phone says it added. The store only believes those that are in the item's folder. */
function addedOf(value: JsonValue | undefined): AddedFile[] {
  if (value === undefined) return [];
  return listOf(value).map((one) => {
    const fields = needed(asJsonObject(one));
    return { name: needed(asJsonString(fields.name)), original: needed(asJsonString(fields.original)) };
  });
}

/** How a save treats a change made elsewhere. */
function modeOf(value: JsonValue | undefined): "normal" | "overwrite" | "new" {
  if (value === "normal" || value === "overwrite" || value === "new") return value;
  throw new ClipError("invalid");
}

/** The version a phone read: a time, or `null` for an item that was never saved. */
function baseOf(value: JsonValue | undefined): number | null {
  if (value === null) return null;
  const base = needed(asJsonNumber(value));
  if (!Number.isSafeInteger(base) || base < 0) throw new ClipError("invalid");
  return base;
}

/** The files of an item for the phone, each with the exact words that stand for it in the item's text. */
function wireFiles(root: string, id: string, files: readonly ClipFile[]): JsonObject[] {
  return files.map(({ name, original, size }) => ({ name, original, size, path: pathText(root, id, name) }));
}

/** The start of a text, never half a character. */
function headOf(text: string): string {
  const head = text.slice(0, HEAD_CHARS);
  const last = head.charCodeAt(head.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head;
}

/** The items for the phone. A text that does not fit comes with its start, which is always masked: a lead cannot see a secret in half of one. */
function wireItems(root: string, items: readonly ClipItem[]): JsonObject[] {
  let left = LIST_TEXT_LIMIT;
  return items.map(({ id, meta, text, long }) => {
    const size = Buffer.byteLength(text);
    const whole = !long && size <= left;
    if (whole) left -= size;
    const clean = whole ? text : redactText(text);
    const wire: JsonObject = {
      id,
      title: meta.title,
      text: whole ? text : headOf(clean),
      pinned: meta.pinned,
      created: meta.created,
      updated: meta.updated,
      files: wireFiles(root, id, meta.files),
    };
    if (!whole) wire.tooLong = true;
    if (clean !== text) wire.masked = true;
    return wire;
  });
}

/** A written item for the phone. It never carries the text. */
function wireSaved(root: string, { id, updated, files, unnamed }: SavedItem): JsonObject {
  return { id, updated, files: wireFiles(root, id, files), unnamed: [...unnamed] };
}

/** A good answer, masked when this bridge masks. */
function answerOf(req: Request, deps: ClipboardDeps, body: JsonObject): Response {
  const whole: JsonObject = { v: WIRE_VERSION, ...body };
  const shown = deps.redact ? maskClipboard(whole) : whole;
  if (shown === null) throw new ClipError("failed");
  return gzipJsonResponse(shown, req.headers.get("accept-encoding"), { "x-content-type-options": "nosniff" });
}

/** Lists the clipboard. */
async function list(req: Request, deps: ClipboardDeps, store: ClipboardStore): Promise<Done> {
  const items = wireItems(store.root, await store.list());
  const limits = { items: MAX_ITEMS, files: MAX_FILES, fileBytes: Math.min(deps.maxUploadBytes, FILE_LIMIT), textBytes: TEXT_LIMIT };
  const bytes = items.reduce((sum, item) => sum + Buffer.byteLength(asJsonString(item.text) ?? ""), 0);
  return { answer: answerOf(req, deps, { limits, items }), detail: { op: "list", items: items.length, bytes } };
}

/** Takes one file for an item. */
async function add(req: Request, deps: ClipboardDeps, store: ClipboardStore): Promise<Done> {
  const limit = Math.min(deps.maxUploadBytes, FILE_LIMIT);
  const id = new URL(req.url).searchParams.get("item") ?? "";
  if (!isId(id)) throw new ClipError("invalid");
  const raw = await bodyOf(req, limit + MAX_UPLOAD_OVERHEAD, "too_large");
  let form: FormData;
  try {
    form = await new Response(raw, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch {
    throw new ClipError("invalid");
  }
  const file = form.get("file");
  if (!(file instanceof File)) throw new ClipError("invalid");
  if (file.size > limit) throw new ClipError("too_large");
  const added = await store.add(id, file.name, new Uint8Array(await file.arrayBuffer()));
  return { answer: answerOf(req, deps, { files: wireFiles(store.root, id, [added]) }), detail: { op: "add", bytes: added.size } };
}

/** Sends a picture of an item. */
async function read(store: ClipboardStore, id: string, name: string): Promise<Done> {
  const bytes = await store.read(id, name);
  const type = pictureType(bytes);
  if (type === undefined) return { answer: clipboardRefusal("not_picture"), detail: { op: "read", bytes: 0, refused: "not_picture" } };
  const headers = { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-disposition": "attachment" };
  return { answer: new Response(new Uint8Array(bytes), { headers }), detail: { op: "read", bytes: bytes.byteLength } };
}

/** Does what a JSON request asks. */
async function change(req: Request, deps: ClipboardDeps, store: ClipboardStore): Promise<Done> {
  const fields = await fieldsOf(req);
  const op = needed(asJsonString(fields.op));
  const id = needed(asJsonString(fields.id));
  const to = fields.to === undefined ? undefined : needed(asJsonString(fields.to));
  /** An answer with its audit line. */
  const done = (body: JsonObject, bytes = 0): Done => ({ answer: answerOf(req, deps, body), detail: { op, bytes } });
  switch (op) {
    case "save": {
      const title = needed(asJsonString(fields.title));
      const text = needed(asJsonString(fields.text));
      const saved = await store.save({ id, base: baseOf(fields.base), title, text, mode: modeOf(fields.mode), to, files: addedOf(fields.files) });
      return done(wireSaved(store.root, saved), Buffer.byteLength(text));
    }
    case "pin":
      await store.pin(id, needed(asJsonBoolean(fields.pinned)));
      return done({});
    case "duplicate":
      return done(wireSaved(store.root, await store.duplicate(id, to)));
    case "delete":
      await store.remove(id);
      return done({});
    case "leave":
      await store.leave(id, listOf(fields.names).map((name) => needed(asJsonString(name))));
      return done({});
    case "read":
      return read(store, id, needed(asJsonString(fields.name)));
    default:
      throw new ClipError("invalid");
  }
}

/**
 * Answers a request of the route, and writes one audit line for it.
 * @param req The request, which passed the gate of a paired device that may write.
 * @param deps What the dispatcher knows.
 * @returns The answer. It is never cached.
 */
// TEST:bridge/dogr-clipboard-route.test.ts
export async function dogrClipboardRoute(req: Request, deps: ClipboardDeps): Promise<Response> {
  if (deps.device === null) return new Response(CLIPBOARD_REFUSAL, { status: 403, headers: { "cache-control": "no-store" } });
  const store = deps.store ?? (computer ??= new ClipboardStore(clipboardRoot()));
  const [kind, run] = req.method === "GET" ? (["list", list] as const) : isMultipart(req.headers) ? (["add", add] as const) : (["change", change] as const);
  let done: Done;
  try {
    done = await run(req, deps, store);
  } catch (error) {
    const code = error instanceof ClipError ? error.code : "failed";
    done = { answer: clipboardRefusal(code), detail: { op: kind, bytes: 0, refused: code } };
  }
  deps.audit.record({ action: CLIPBOARD_ACTION, session: deps.session, device: deps.device, detail: done.detail });
  return done.answer;
}
