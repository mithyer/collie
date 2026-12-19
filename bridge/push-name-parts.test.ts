import { describe, expect, test } from "bun:test";

import { makeNotifySink, NotificationCoordinator, type NotifyClock } from "./notifications.ts";
import { folderTail, looksLikePathOrPrompt, maskNameParts, NAME_PART_MAX, pushNameParts, type NamePartsPane } from "./push-name-parts.ts";
import { PUSH_MASK } from "./push-words-mask.ts";
import { redactPushMessage, type PushMessage } from "./push.ts";
import { herdTagFor } from "./sessions.ts";
import type { AgentView } from "./types.ts";

// The parts a phone names a pane from (Dogr): what goes in, what is left out, and that only a single
// pane's push carries them, and only when the coordinator is given the builder.

/** A pane with the fields the parts read, and the rest a snapshot row needs. */
function pane(over: Partial<AgentView> = {}): AgentView {
  return {
    paneId: "w1:p1", workspaceId: "w1", workspaceLabel: "athena", workspaceNumber: 1, tabId: "w1:t1",
    agent: "pi", status: "working", cwd: "/home/you/athena", focused: false, kind: "agent", ...over,
  };
}

/** A clock that fires every scheduled call when told to. */
function clock(): NotifyClock<number> & { fire(): void } {
  const due = new Map<number, () => void>();
  let next = 0;
  return {
    schedule: (fn) => {
      next += 1;
      due.set(next, fn);
      return next;
    },
    cancel: (handle) => void due.delete(handle),
    fire: () => {
      const all = [...due.values()];
      due.clear();
      for (const fn of all) fn();
    },
  };
}

/** The pushes a coordinator sends for the given transitions, with or without the builder. */
function pushes(withParts: boolean, individual: boolean, panes: AgentView[]): PushMessage[] {
  const sent: PushMessage[] = [];
  const c = clock();
  const sink = makeNotifySink({ send: (m) => void sent.push(m) }, { isMuted: () => false }, herdTagFor(true, ""));
  const herd = new NotificationCoordinator<number>(
    c, sink, 5_000, () => true, () => individual, undefined, undefined, withParts ? pushNameParts : undefined,
  );
  for (const p of panes) herd.onTransition(p, "working", "done");
  c.fire();
  return sent;
}

describe("pushNameParts", () => {
  test("carries the label, the live title, the tab and the folder's last part", () => {
    const parts = pushNameParts(pane({ paneLabel: "review", terminalTitle: "π - fixing login", tabLabel: "2" }));
    expect(parts).toEqual({ agent: "pi", label: "review", title: "π - fixing login", tab: "2", folder: "athena" });
  });

  test("leaves out a stale title, and one that looks like a path or a prompt", () => {
    expect(pushNameParts(pane({ terminalTitle: "fixing login", terminalTitleStale: true }))).not.toHaveProperty("title");
    for (const title of ["~/code/athena", "/home/you/athena", "C:\\work", "you@desk: ~"]) {
      expect(pushNameParts(pane({ terminalTitle: title }))).not.toHaveProperty("title");
    }
  });

  test("a shell with a folder sends no title; one without a folder does", () => {
    expect(pushNameParts(pane({ kind: "shell", terminalTitle: "npm run build" }))).toEqual({ agent: "pi", kind: "shell", folder: "athena" });
    expect(pushNameParts(pane({ kind: "shell", cwd: "", terminalTitle: "npm run build" }))).toEqual({ agent: "pi", kind: "shell", title: "npm run build" });
  });

  test("masks a secret in the title, strips control and bidi characters, and cuts every part", () => {
    const parts = pushNameParts(pane({ terminalTitle: "deploy --token sk_live_abcdef123456", paneLabel: "a\u202Eb\u0007c", tabLabel: "x".repeat(300) }));
    expect(parts.title).toBe(`deploy --token ${PUSH_MASK}`);
    expect(parts.label).toBe("abc");
    expect(parts.tab).toBe("x".repeat(NAME_PART_MAX));
  });

  test("an empty or blank part is no part", () => {
    expect(pushNameParts(pane({ paneLabel: "  ", tabLabel: "", terminalTitle: "\u0007", cwd: "" }))).toEqual({ agent: "pi" });
  });

  test("the folder is cut like the phone cuts it", () => {
    expect(folderTail("/home/you/athena/")).toBe("athena");
    expect(folderTail("/")).toBe("/");
    expect(folderTail("athena")).toBe("athena");
    expect(folderTail("  ")).toBe("");
  });

  test("the path test is the phone's", () => {
    expect(looksLikePathOrPrompt("fixing login")).toBe(false);
    expect(looksLikePathOrPrompt(" ~/x")).toBe(true);
    expect(looksLikePathOrPrompt("D:\\x")).toBe(true);
    expect(looksLikePathOrPrompt("mail me@x")).toBe(true);
  });
});

describe("a push carries the parts", () => {
  const named: NamePartsPane = { agent: "pi", cwd: "/home/you/athena", terminalTitle: "fixing login" };

  test("a single pane's push, on its own slot or as the summary of one", () => {
    for (const individual of [true, false]) {
      const [msg] = pushes(true, individual, [pane(named)]);
      expect(msg?.nameParts).toEqual({ agent: "pi", title: "fixing login", folder: "athena" });
      expect(msg?.paneId).toBe("w1:p1");
    }
  });

  test("a digest names no pane and carries none", () => {
    const sent = pushes(true, false, [pane(named), pane({ ...named, paneId: "w1:p2" })]);
    expect(sent.at(-1)?.paneId).toBeUndefined();
    expect(sent.at(-1)).not.toHaveProperty("nameParts");
  });

  test("without the builder no push carries them, and the rest of the push is the same", () => {
    const off = pushes(false, true, [pane(named)]);
    const on = pushes(true, true, [pane(named)]);
    expect(off[0]).not.toHaveProperty("nameParts");
    const { nameParts: _parts, ...rest } = on[0]!;
    expect(rest).toEqual(off[0]!);
  });

  test("COLLIE_REDACT masks every part once more", () => {
    const msg: PushMessage = { title: "pi is done", body: "athena", nameParts: { agent: "pi", title: "x", tab: "y", folder: "z", label: "w" } };
    const masked = redactPushMessage(msg);
    expect(masked.nameParts).toEqual({ agent: "pi", title: "x", tab: "y", folder: "z", label: "w" });
    expect(maskNameParts({ agent: "pi", title: "drop", folder: "keep" }, (t) => (t === "drop" ? "" : t.toUpperCase()))).toEqual({ agent: "pi", folder: "KEEP" });
  });
});
