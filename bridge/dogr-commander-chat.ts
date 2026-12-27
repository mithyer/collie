// Where the conversation of a commander (`dgrm`) is, for the phone's Chat request alone.
//
// `dgrm` is in no common registry of journals on purpose: the words of a waiting push (`WaitingWords`) and the `read_session` tool of other
// programs (`mcpChat`) read through that registry, and neither may get at this text. The dispatcher (stamped into server.ts by
// scripts/dogr-commander-stamp.ts) asks here first, and hands what it gets to the ordinary `paneChat`, so the mask, paging and the ETag
// are those of every other agent.
//
// Only files below the claim's folder are read, by the checks of dogr-commander-ask.ts.
// TEST:bridge/dogr-commander-chat.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module parses an untrusted file. */
import { constants } from "node:fs";
import { lstat, open as openFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { clientNow } from "./client-mark.ts";
import { doorCallerNow } from "./door/mark.ts";
import type { AskPlace } from "./dogr-commander.ts";
import { DOGR_COMMANDER_AGENT } from "./dogr-commander-agent.ts";
import { isAskFolder, isPrivate, readAtMost } from "./dogr-commander-ask.ts";
import { createCommanderReducer, parseCommanderTranscript } from "./dogr-commander-journal.ts";
import { readCommanders } from "./dogr-commander-route.ts";
import { dogrWorkspaceRPC, type WorkspaceHost } from "./dogr-workspaces-rpc.ts";
import { LiveWindows } from "./journal/live.ts";
import { piJournal } from "./journal/pi.ts";
import { TranscriptStore } from "./journal/store.ts";
import type { AgentSessionRef, JournalAdapter } from "./journal/types.ts";
import type { JsonValue } from "./json.ts";
import { MUX_SHELL_AGENT } from "./mux/agents.ts";

/** The file that names the conversation (`conversationFile` in dgrm's src/resume.ts). */
export const CONVERSATION_FILE = "conversation.json";
/** The folder with the session files (`conversationsPlace` there). */
export const CONVERSATIONS_FOLDER = "conversations";
/** The one form of that file this build understands. */
export const CONVERSATION_SCHEMA = "dogr-pi-commander.conversation/1";
/** It holds one path. */
const CONVERSATION_LARGEST = 4096;
/** How long the claim of a pane is remembered: every poll would ask the core two things otherwise. */
export const PLACE_MS = 5000;
/** How long a commander that was there a moment ago may be gone before the phone hears that there is no conversation. */
export const GRACE_MS = 15_000;
/** Most panes one core is remembered for. */
const PANES_MAX = 64;

/**
 * Finds the session file of a commander's conversation.
 * @param folder The folder of its claim, not checked yet.
 * @param user The number of the user; only tests give another.
 * @returns The path, also for a file that is not written yet; `null` when a check fails. Which one is told to nobody.
 */
// TEST:bridge/dogr-commander-chat.test.ts[only a session of the commander's own folder is read]
export async function conversationOf(folder: string, user = process.getuid?.()): Promise<string | null> {
  if (!(await isAskFolder(folder, user))) return null;
  try {
    const file = await openFile(join(folder, CONVERSATION_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let said: JsonValue;
    try {
      const about = await file.stat();
      if (!about.isFile() || !isPrivate(about, user)) return null;
      const bytes = await readAtMost(file, CONVERSATION_LARGEST);
      if (bytes === null) return null;
      // SAFETY: what JSON.parse returns is a JsonValue by construction.
      said = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as JsonValue;
    } finally {
      await file.close();
    }
    if (typeof said !== "object" || said === null || Array.isArray(said) || said.schema !== CONVERSATION_SCHEMA) return null;
    const { session } = said;
    const sessions = join(folder, CONVERSATIONS_FOLDER);
    // Directly in the folder, by a path without any detour: that is how pi names what dgrm lets it write.
    if (typeof session !== "string" || !session.endsWith(".jsonl") || session !== join(sessions, basename(session)) || dirname(session) !== sessions) return null;
    const inside = await lstat(sessions);
    if (!inside.isDirectory() || !isPrivate(inside, user)) return null;
    return (await isOwnFile(session, user)) ? session : null;
  } catch {
    return null;
  }
}

/** Whether a session file is a plain file of this user, or not there yet. pi writes it readable for others; the folder protects it. */
async function isOwnFile(session: string, user: number | undefined): Promise<boolean> {
  try {
    const about = await lstat(session);
    return about.isFile() && about.uid === user;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
  }
}

/**
 * The reader of one conversation. Whatever session the pane itself reports is not looked at: the claim's folder decides.
 * @param session The checked session file.
 * @returns An adapter that knows this one session.
 */
function readerOf(session: string): JournalAdapter {
  const { source } = piJournal([dirname(session)]);
  const ref: AgentSessionRef = { kind: "path", value: session };
  return {
    agent: DOGR_COMMANDER_AGENT,
    source: {
      resolve: () => source.resolve(ref),
      pending: () => source.pending?.(ref) ?? Promise.resolve(null),
      stat: (path) => source.stat(path),
      load: (path) => source.load(path),
      readSince: (key, cursor) => source.readSince(key, cursor),
    },
    parse: parseCommanderTranscript,
    reducer: createCommanderReducer,
    discover: () => Promise.resolve(ref),
    reconcile: () => Promise.resolve(ref),
  };
}

/** What the core says of a pane: where its commander writes, `none` for one without a folder, `gone` when there is no commander or no answer. */
type Found = AskPlace | "none" | "gone";

/** What is remembered of one pane. */
interface Held {
  /** The last look at the claims, and when it began. */
  found?: Promise<Found>;
  foundAt: number;
  /** When the conversation could be read last. */
  goodAt?: number;
}

/** What `paneChat` needs to read a commander's conversation. */
export interface CommanderChat {
  readonly journals: Record<string, JournalAdapter>;
  /** Windows of their own, so that nothing that looks into the common ones finds this conversation. */
  readonly live: LiveWindows;
}

/** The windows of all commanders of this process. */
const WINDOWS = new LiveWindows(new TranscriptStore());
/** What is remembered, by the core and the pane. */
const HELD = new WeakMap<WorkspaceHost, Map<string, Held>>();

/** Asks the core for the commander of a pane. */
async function placeOf(adapter: WorkspaceHost, paneId: string): Promise<Found> {
  const rpc = dogrWorkspaceRPC(adapter);
  if (rpc === null) return "none";
  try {
    const commander = (await readCommanders(rpc))?.find((one) => one.paneId === paneId);
    return commander === undefined ? "gone" : (commander.place ?? "none");
  } catch {
    return "gone";
  }
}

/** A failure that passes: the app keeps what it shows and asks again. */
function later(): Response {
  return Response.json({ code: "unavailable" }, { status: 502, headers: { "cache-control": "no-store" } });
}

/**
 * Decides whether a Chat request reads a commander's conversation.
 * @param adapter The resolved session's adapter.
 * @param pane The pane as the engine has it now; undefined when it is gone.
 * @param paneId Its id.
 * @param now This computer's clock; only tests give another.
 * @returns What `paneChat` reads it with; a 502 while a commander that was there a moment ago is gone, as in a restart; `null` when the
 *   request goes the ordinary way, which for a commander ends in `no-session`. A program with a client token and the local door always
 *   go that way.
 */
// TEST:bridge/dogr-commander-chat.test.ts
export async function dogrCommanderChat(
  adapter: WorkspaceHost,
  pane: { readonly agent: string } | undefined,
  paneId: string,
  now = Date.now(),
): Promise<CommanderChat | Response | null> {
  if (pane === undefined || clientNow() !== null || doorCallerNow() !== null) return null;
  const panes = HELD.get(adapter) ?? new Map<string, Held>();
  HELD.set(adapter, panes);
  const held: Held = panes.get(paneId) ?? { foundAt: 0 };
  const missing = () => (held.goodAt !== undefined && now - held.goodAt < GRACE_MS ? later() : null);
  if (pane.agent !== DOGR_COMMANDER_AGENT) {
    // A shell is what a restart leaves for a moment; another agent has taken the pane over.
    if (pane.agent === MUX_SHELL_AGENT) {
      // Whoever comes next in this pane may be another commander, so the claim is asked for again.
      delete held.found;
      return missing();
    }
    panes.delete(paneId);
    return null;
  }
  panes.delete(paneId);
  panes.set(paneId, held);
  for (const oldest of panes.keys()) {
    if (panes.size <= PANES_MAX) break;
    panes.delete(oldest);
  }
  if (held.found === undefined || now - held.foundAt >= PLACE_MS) {
    held.foundAt = now;
    held.found = placeOf(adapter, paneId);
  }
  const found = await held.found;
  if (found === "gone") return missing();
  const session = found === "none" ? null : await conversationOf(found.folder);
  if (session === null) {
    delete held.goodAt;
    return null;
  }
  held.goodAt = now;
  return { journals: { [DOGR_COMMANDER_AGENT]: readerOf(session) }, live: WINDOWS };
}
