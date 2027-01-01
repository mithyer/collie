// Release-only hooks of the computer's clipboard (`/api/dogr/clipboard`): the route and its capability in the server, and the way over a
// crew link. The logic is in bridge/dogr-clipboard-*.ts; here are only the calls.
//
// These stamps run after those of the commander (scripts/dogr-stamp.ts) and change none of their blocks: a second run of every stamp has to
// find each block as it left it.
// TEST:scripts/dogr-clipboard-stamp.test.ts

/** Begins the first line of every block this file adds; the line says that the block is there. */
const MARKER_PREFIX = "// Dogr clipboard:";

/**
 * Puts a block in place of a piece of upstream text, exactly once.
 * @param source The current contents of the file.
 * @param target The upstream text; it must be there exactly once.
 * @param replacement The new text, with a marker line of its own ({@link MARKER_PREFIX}).
 * @param file The file, for the message.
 * @returns The stamped contents; contents that already hold the whole block are returned as they are.
 * @throws Error when upstream changed the text, or when only a part of the block is there.
 */
// TEST:scripts/dogr-clipboard-stamp.test.ts[every anchor is refused when it is gone, twice there or half stamped]
function replaceOnce(source: string, target: string, replacement: string, file: string): string {
  const marker = replacement.split("\n").find((line) => line.includes(MARKER_PREFIX));
  if (marker === undefined) throw new Error(`${file}: the Dogr clipboard block has no marker`);
  if (source.includes(marker)) {
    if (source.split(replacement).length !== 2) throw new Error(`${file}: partial Dogr clipboard stamp`);
    return source;
  }
  const found = source.split(target).length - 1;
  if (found !== 1) throw new Error(`${file}: the Dogr clipboard stamp expected this upstream text once, found ${String(found)}:\n    ${target}`);
  return source.replace(target, () => replacement);
}

/** One change of a file: the upstream text and the block that takes its place. */
type Change = readonly [target: string, replacement: string];

/** The import the server's routes of other Dogr parts stand before; this one goes after it. */
const SERVER_IMPORT = 'import { parseWorktreeFolderBody, saveWorktreeFolder, worktreeFolderAnswer } from "./worktree-folder-route.ts";';
/** The last line of the server's description of its multiplexer, which a crew member also sends to its lead. */
const SERVER_CAPABILITIES = "  wire.paneSignals = [...decl.paneSignals];";
/** The route the clipboard's goes before, inside the routes that a crew lead can pass on. */
const SERVER_ROUTE = "    // ── Walky talky off for one session (M89 spec 04) ─────────────────────";

/** What changes in `bridge/server.ts`. */
export const CLIPBOARD_SERVER_CHANGES: readonly Change[] = [
  [
    SERVER_IMPORT,
    `${SERVER_IMPORT}
// Dogr clipboard: the route of the computer's clipboard.
import { CLIPBOARD_ROUTE_BUDGET_S, dogrClipboardRoute, withClipboardCapability } from "./dogr-clipboard-route.ts";
import { CLIPBOARD_REFUSAL } from "./pane-clipboard.ts";`,
  ],
  [
    SERVER_CAPABILITIES,
    `${SERVER_CAPABILITIES}
  // Dogr clipboard: says that the route is there, whatever the multiplexer is.
  wire.capabilities = withClipboardCapability(wire.capabilities);`,
  ],
  [
    SERVER_ROUTE,
    `    // Dogr clipboard: the clipboard of this computer, for a paired device that may write, also to read it; the lead passes it on.
    if (pathname === "/api/dogr/clipboard" && (req.method === "GET" || req.method === "POST")) {
      const denied = caller.gate(req.method === "GET" ? "device-read" : "write");
      if (denied) return denied;
      const device = caller.device();
      if (device === null) return text(CLIPBOARD_REFUSAL, 403);
      server.timeout(req, CLIPBOARD_ROUTE_BUDGET_S);
      const rt = await caller.resolve();
      if (rt instanceof Response) return rt;
      return dogrClipboardRoute(req, { audit: caller.audit, device, session: rt.name, redact: cfg.redact, maxUploadBytes: cfg.maxUploadBytes });
    }

${SERVER_ROUTE}`,
  ],
];

/** The import of the forwarding code that this one goes after. */
const FORWARD_IMPORT = 'import { MAX_UPLOAD_OVERHEAD, uploadTooLarge } from "../uploads.ts";';
/** Where the forwarding code decides which routes cross for a GET only. */
const FORWARD_CROSSES = '  return method === "GET" && FORWARDABLE_GET_ONLY.some((re) => re.test(route));';
/** Where it decides what is a read. */
const FORWARD_KIND = '  if (route === "launchers") return "read";';
/** Where it names the audit lines of the lead. */
const FORWARD_AUDIT = '  if (route === "launchers" || route === "launch/check") return null;';
/** Where it refuses a big upload before the crew link. */
const FORWARD_SIZE = '  if (route.endsWith("/upload") && uploadTooLarge(req.headers.get("content-length"), deps.maxUploadBytes)) {';
/** Where it takes the time budget. */
const FORWARD_BUDGET = "  const budget = budgetOf(kind, route);";
/** Where it limits the time of an answer that is read whole. */
const FORWARD_DEADLINE = "  if (!streamsToPhone(route)) init.bodyDeadlineMs = wholeDeadlineMs(budget);";
/** Where it decides whether an answer is masked. */
const FORWARD_ANSWER = "  const answered =\n    answer === null || deps.mask === undefined";

/** What changes in `bridge/crew/forward.ts`. */
export const CLIPBOARD_FORWARD_CHANGES: readonly Change[] = [
  [
    FORWARD_IMPORT,
    `${FORWARD_IMPORT}
// Dogr clipboard: how the clipboard of a member is passed on.
import { CLIPBOARD_CREW_ROUTE, clipboardBudget, clipboardTooLarge, crossesClipboard, masksClipboard, streamsClipboard } from "../dogr-clipboard-crew.ts";
import { maskClipboardAnswer } from "../dogr-clipboard-mask.ts";
import { CLIPBOARD_ACTION, clipboardRefusal } from "../dogr-clipboard-route.ts";`,
  ],
  [
    FORWARD_CROSSES,
    `  // Dogr clipboard: reading and changing it, no other method.
  if (crossesClipboard(route, method)) return true;
${FORWARD_CROSSES}`,
  ],
  [
    FORWARD_KIND,
    `${FORWARD_KIND}
  // Dogr clipboard: the list changes nothing on the member; everything else may.
  if (route === CLIPBOARD_CREW_ROUTE) return method === "GET" ? "read" : "write";`,
  ],
  [
    FORWARD_AUDIT,
    `${FORWARD_AUDIT}
  // Dogr clipboard: the member writes the same name; reading it is audited too, because it takes a person's texts off the computer.
  if (route === CLIPBOARD_CREW_ROUTE) return CLIPBOARD_ACTION;`,
  ],
  [
    FORWARD_SIZE,
    `  // Dogr clipboard: a file that is too big does not cross the link either.
  if (clipboardTooLarge(route, req.headers, deps.maxUploadBytes)) return clipboardRefusal("too_large");
${FORWARD_SIZE}`,
  ],
  [
    FORWARD_BUDGET,
    `  // Dogr clipboard: a list, a change and a file each have a budget of their own.
  const budget = clipboardBudget(route, req) ?? budgetOf(kind, route);`,
  ],
  [
    FORWARD_DEADLINE,
    `  // Dogr clipboard: a picture goes on to the phone as it comes.
  if (!streamsToPhone(route) && !streamsClipboard(route, req.method)) init.bodyDeadlineMs = wholeDeadlineMs(budget);`,
  ],
  [
    FORWARD_ANSWER,
    `  // Dogr clipboard: this lead's mask over every answer but a picture, whatever the member masked.
  const answered =
    deps.mask !== undefined && masksClipboard(route, req.method, outcome.value.headers)
      ? await maskedAnswer(outcome.value, "clipboard", maskClipboardAnswer, deps.link.memberId, AbortSignal.any([req.signal, AbortSignal.timeout(Math.max(0, maskWaitEnds - performance.now()))]))
      : answer === null || deps.mask === undefined`,
  ],
];

/** Makes every change of one file. */
function stamped(source: string, changes: readonly Change[], file: string): string {
  return changes.reduce((text, [target, replacement]) => replaceOnce(text, target, replacement, file), source);
}

/** Every upstream file the clipboard changes, with its stamp. */
export const DOGR_CLIPBOARD_STAMPS: readonly (readonly [string, (source: string) => string])[] = [
  ["bridge/server.ts", (source) => stamped(source, CLIPBOARD_SERVER_CHANGES, "bridge/server.ts")],
  ["bridge/crew/forward.ts", (source) => stamped(source, CLIPBOARD_FORWARD_CHANGES, "bridge/crew/forward.ts")],
];
