// What a crew lead needs to pass `/api/dogr/clipboard` on to the member that has the clipboard: its time budgets, the early size check and
// which answers it masks. scripts/dogr-clipboard-stamp.ts puts the calls into bridge/crew/forward.ts.
// TEST:bridge/dogr-clipboard-crew.test.ts
import { uploadTooLarge } from "./uploads.ts";

/** The route as the crew names it. */
export const CLIPBOARD_CREW_ROUTE = "dogr/clipboard";
/** How long a member may take to list its clipboard: up to 50 items from its disk, more than a poll gets. */
export const CLIPBOARD_READ_BUDGET_MS = 8_000;
/** How long a member may take for a change: it may copy the files of an item. */
export const CLIPBOARD_WRITE_BUDGET_MS = 15_000;
/** How long a file may take to the member; it passes through the lead at the speed of the phone's network. */
export const CLIPBOARD_UPLOAD_BUDGET_MS = 120_000;

/** The types of the pictures that a bridge sends from a clipboard. They hold pixels; an SVG is text, and text may hold a secret. */
const PICTURE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/tiff", "image/bmp"] as const;
/** One of them. */
export type PictureType = (typeof PICTURE_TYPES)[number];

/** Whether a request brings a file. */
export function isMultipart(headers: Headers): boolean {
  return (headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data");
}

/** Whether a route is the clipboard's and its method is one it has. */
// TEST:bridge/dogr-clipboard-crew.test.ts[only GET and POST cross]
export function crossesClipboard(route: string, method: string | undefined): boolean {
  return route === CLIPBOARD_CREW_ROUTE && (method === "GET" || method === "POST");
}

/**
 * The budget of a forwarded request.
 * @param route The route as the crew names it.
 * @param req The phone's request.
 * @returns The budget in milliseconds; `undefined` for every other route.
 */
// TEST:bridge/dogr-clipboard-crew.test.ts[each kind of request has its budget]
export function clipboardBudget(route: string, req: Request): number | undefined {
  if (route !== CLIPBOARD_CREW_ROUTE) return undefined;
  if (req.method === "GET") return CLIPBOARD_READ_BUDGET_MS;
  return isMultipart(req.headers) ? CLIPBOARD_UPLOAD_BUDGET_MS : CLIPBOARD_WRITE_BUDGET_MS;
}

/** Whether an answer goes on to the phone as it comes: a picture of an item may take longer than an answer that is read whole. */
// TEST:bridge/dogr-clipboard-crew.test.ts[each kind of request has its budget]
export function streamsClipboard(route: string, method: string): boolean {
  return route === CLIPBOARD_CREW_ROUTE && method === "POST";
}

/** Whether a request is too big to be worth sending on; the member checks again with its own limit. */
// TEST:bridge/dogr-clipboard-crew.test.ts[a big file is refused before the crew link]
export function clipboardTooLarge(route: string, headers: Headers, maxBytes: number): boolean {
  return route === CLIPBOARD_CREW_ROUTE && uploadTooLarge(headers.get("content-length"), maxBytes);
}

/**
 * Whether the lead masks an answer: the list always, and of the other answers whatever is not a picture.
 * @param route The route as the crew names it.
 * @param method The method of the request.
 * @param headers The headers of the member's answer.
 */
// TEST:bridge/dogr-clipboard-crew.test.ts[everything but a picture is masked]
export function masksClipboard(route: string, method: string, headers: Headers): boolean {
  if (route !== CLIPBOARD_CREW_ROUTE) return false;
  const type = (headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  return method === "GET" || !PICTURE_TYPES.some((picture) => picture === type);
}
