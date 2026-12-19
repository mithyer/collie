import { maskPushWords } from "./push-words-mask.ts";
import { stripControlChars } from "./push-name.ts";
import type { AgentView } from "./types.ts";

// ── THE PARTS A PHONE NAMES A PANE FROM (Dogr) ───────────────────────────────────────────────────
//
// A push names its pane by `pushName` (push-name.ts) and never by the terminal title. The Dogr app does
// not show that name: it opens its notification with the name the pane's row has on the phone, which
// its own rule makes from the pane's label, its terminal title, its tab and its folder. Before this file
// the app had to look that name up in a list it wrote at its last poll, so a pane made while the app
// was closed (or a shell that became an agent since) was announced by the bare harness word ("pi is
// done") while its row said something else.
//
// So a single pane's push also carries `nameParts`: the few facts that rule reads, and nothing more.
// This knowingly relaxes upstream's rule for ONE field, decided by the owner on 2026-12-19: the
// terminal title may ride in the payload. It is held to the same care as the words of a push:
//
//   • it is left out when stale (the program that wrote it has exited), when it looks like a path or
//     a prompt (`~/…`, `/…`, `C:\…`, anything with `@`, the same test the app runs before it would
//     show one), and for a bare shell whose folder is known (its row shows the folder, never a title);
//   • control and bidi characters are stripped and the secret shapes of `maskPushWords` are masked,
//     always, as for an agent's own words (ADR 0186);
//   • every part is cut to {@link NAME_PART_MAX} characters, so the payload stays far below the 4 KB
//     a Web Push may carry;
//   • the folder is the last part of the working folder only, never the path;
//   • `COLLIE_REDACT` masks every part once more (`push.ts` § redactPushMessage).
//
// The service worker of the web app ignores the field, so a browser shows exactly what it did. A
// digest names no pane and carries none.

/** The longest any part may be, in characters. A row shows far less; the rest only costs payload. */
export const NAME_PART_MAX = 120;

/**
 * What the phone names a pane from: the fields its row's first line reads (`AgentRowText` in the app).
 * Each optional part is present only when it says something.
 */
export interface PushNameParts {
  /** The harness word ("claude", "pi"): the program the app looks the pane's icon and name up by. */
  agent: string;
  /** `"shell"` for a bare shell, whose row is named differently; absent for an agent. */
  kind?: "shell";
  /** The label given to the pane (`paneLabel`): a name a person chose. */
  label?: string;
  /** The pane's live terminal title, cleaned and masked; see the rules above. */
  title?: string;
  /** The label of the pane's tab, positional ("1") or a name a person gave it. */
  tab?: string;
  /** The last part of the pane's working folder. */
  folder?: string;
}

/** The fields of a pane the parts are made from; a crew member's swept pane has them all. */
export type NamePartsPane = Pick<AgentView, "agent" | "cwd"> &
  Partial<Pick<AgentView, "kind" | "paneLabel" | "terminalTitle" | "terminalTitleStale" | "tabLabel">>;

/** Strip, trim and cut one part; an empty result is no part at all. */
function part(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const clean = stripControlChars(value).trim();
  if (clean === "") return undefined;
  return Array.from(clean).slice(0, NAME_PART_MAX).join("").trim();
}

/**
 * Whether a terminal title reads like a folder or a prompt rather than a description of the work: the
 * phone's own test (`AgentTitle.looksLikePathOrPrompt`), run on the title as the terminal wrote it. The
 * phone would never show such a title, so it is not sent.
 */
export function looksLikePathOrPrompt(title: string): boolean {
  const text = title.trim();
  // A home or root path, "~/work" or "/srv". One character class, not `startsWith("/")`: this is a
  // test on display text, not path handling, and the host guard (`bridge/host-guard.test.ts`) keeps
  // that spelling for real paths.
  if (/^[~/]/.test(text)) return true;
  // A Windows path, "C:\work"
  if (/^\p{L}:\\/u.test(text)) return true;
  return text.includes("@");
}

/**
 * The last part of a working folder, the way the phone's `AgentRowText.folderTail` cuts it: `/` for
 * the root, an empty string for no folder.
 */
export function folderTail(cwd: string): string {
  const text = cwd.trim();
  if (text === "") return "";
  const trimmed = text.replace(/\/+$/, "");
  if (trimmed === "") return "/";
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

/**
 * The parts a phone names one pane from, for that pane's push. Pure, so the coordinator's caller can
 * pass it as is (`NotificationCoordinator`'s `namePartsOf`).
 * TEST:push-name-parts.test.ts
 *
 * @param pane The pane the push is about, as the snapshot (or a crew member's sweep) has it.
 * @returns The parts; `agent` always, every other part only when it says something.
 */
export function pushNameParts(pane: NamePartsPane): PushNameParts {
  const parts: PushNameParts = { agent: part(pane.agent) ?? "" };
  const shell = pane.kind === "shell";
  if (shell) parts.kind = "shell";
  const label = part(pane.paneLabel);
  if (label !== undefined) parts.label = label;
  const folder = part(folderTail(pane.cwd));
  if (folder !== undefined) parts.folder = folder;
  const tab = part(pane.tabLabel);
  if (tab !== undefined) parts.tab = tab;
  // A shell's row shows its folder, so its title (often a command line) is only needed when there is none.
  const titleShown = !(shell && folder !== undefined);
  const raw = pane.terminalTitle;
  if (titleShown && raw !== undefined && pane.terminalTitleStale !== true && !looksLikePathOrPrompt(raw)) {
    // Masked before it is cut, so a secret that straddles the cut is masked whole.
    const title = part(maskPushWords(stripControlChars(raw)));
    if (title !== undefined) parts.title = title;
  }
  return parts;
}

/**
 * The parts with every text masked once more by `mask` (`COLLIE_REDACT`). A part the mask empties is
 * dropped; `agent` is the harness word and is kept as it is.
 *
 * @param parts The parts a push carries.
 * @param mask The masker to run over each part.
 * @returns A new object; the input is not changed.
 */
export function maskNameParts(parts: PushNameParts, mask: (text: string) => string): PushNameParts {
  const out: PushNameParts = { agent: parts.agent };
  if (parts.kind !== undefined) out.kind = parts.kind;
  for (const key of ["label", "title", "tab", "folder"] as const) {
    const value = parts[key];
    if (value === undefined) continue;
    const masked = mask(value).trim();
    if (masked !== "") out[key] = masked;
  }
  return out;
}
