// Made-up conversations in temporary folders and a made-up core only.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAsClient } from "./client-mark.ts";
import { CLAIMS_SCHEMA } from "./dogr-commander.ts";
import { CONVERSATION_SCHEMA, conversationOf, type CommanderChat, dogrCommanderChat, GRACE_MS, PLACE_MS } from "./dogr-commander-chat.ts";
import { runAsDoor } from "./door/mark.ts";
import type { JsonValue } from "./json.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "dogr-chat-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const TALK = join(import.meta.dir, "fixtures/dogr-commander/conversation.jsonl");

let made = 0;
/** The folder of a made-up commander, as `dgrm` makes it, with one conversation. */
function commander() {
  const folder = join(root, String(made++), "dogr-pi-commander", "0123456789abcdef");
  const sessions = join(folder, "conversations");
  mkdirSync(sessions, { recursive: true, mode: 0o700 });
  const session = join(sessions, "2026-12-27T10-00-00-000Z_01a2b83b-71c5-7606-81ae-cb77dc726a04.jsonl");
  copyFileSync(TALK, session);
  /** Names a conversation, as dgrm does after /new and /resume. */
  const remember = (value: JsonValue) => writeFileSync(join(folder, "conversation.json"), JSON.stringify(value), { mode: 0o600 });
  remember({ schema: CONVERSATION_SCHEMA, session });
  return { folder, sessions, session, remember };
}

/** A core with one commander in t1; `at` can be changed while it runs. */
function core(folder: string | undefined) {
  const at = { folder, claimed: true, silent: false, calls: 0 };
  const terminal = {
    address: "t1", name: "shop", state: "live", cwd: "/work/shop", title: "", labels: { "herdr.space": "sp-1", "herdr.tab": "tb-1", where: "shop / 1" },
    status: { app: "dgrm", state: "idle" }, foreground: { name: "node", cwd: "/work/shop", argv: ["node", "/opt/bin/dgrm"] },
  };
  const dogrWorkspaceCall = (method: string): Promise<JsonValue> => {
    at.calls++;
    if (at.silent) return Promise.reject(new Error("no answer"));
    const claim = { terminal: "t1", ...(at.folder === undefined ? undefined : { folder: at.folder, token: "made-up" }) };
    const spaces = at.claimed ? { "sp-1": claim } : {};
    return Promise.resolve(method === "doc.get" ? { version: 1, value: { schema: CLAIMS_SCHEMA, spaces } } : { terminals: [terminal] });
  };
  return { at, adapter: { dogrWorkspaceCall } };
}
const PANE = { agent: "dgrm" };

/** What an answer is, in one word. */
const kind = (answer: CommanderChat | Response | null) => (answer === null ? "ordinary" : answer instanceof Response ? answer.status : "read");
/** The path the reader of an answer reads. */
async function pathOf(answer: CommanderChat | Response | null): Promise<string | null | undefined> {
  if (answer === null || answer instanceof Response) return undefined;
  const { source } = answer.journals.dgrm!;
  // Whatever the pane reports is not looked at.
  const other = { kind: "path", value: "/etc/hosts.jsonl" } as const;
  return (await source.resolve(other)) ?? (await source.pending?.(other));
}

test("only a session of the commander's own folder is read", async () => {
  const good = commander();
  expect(await conversationOf(good.folder)).toBe(good.session);
  // Somebody else's.
  expect(await conversationOf(good.folder, (process.getuid?.() ?? 0) + 1)).toBeNull();
  const outside = join(root, "outside.jsonl");
  copyFileSync(TALK, outside);
  const { schema, session } = { schema: CONVERSATION_SCHEMA, session: good.session };
  for (const wrong of [
    null, [], "x", {}, { session }, { schema: "dogr-pi-commander.conversation/2", session }, { schema, session: 7 }, { schema, session: outside },
    { schema, session: `${good.sessions}/../../outside.jsonl` }, { schema, session: `${good.sessions}/./a.jsonl` }, { schema, session: join(good.sessions, "deep/a.jsonl") },
    { schema, session: good.session.replace(".jsonl", ".txt") }, { schema, session: "conversations/a.jsonl" }, { schema, session, more: "x".repeat(5000) },
  ]) {
    good.remember(wrong);
    expect([wrong, await conversationOf(good.folder)]).toEqual([wrong, null]);
  }
  // A link in place of the session, of the file that names it, and of the folder.
  const linked = join(good.sessions, "linked.jsonl");
  symlinkSync(outside, linked);
  good.remember({ schema, session: linked });
  expect(await conversationOf(good.folder)).toBeNull();
  const named = commander();
  writeFileSync(join(root, "named.json"), JSON.stringify({ schema, session: named.session }), { mode: 0o600 });
  rmSync(join(named.folder, "conversation.json"));
  expect(await conversationOf(named.folder)).toBeNull();
  symlinkSync(join(root, "named.json"), join(named.folder, "conversation.json"));
  expect(await conversationOf(named.folder)).toBeNull();
  const moved = commander();
  rmSync(moved.sessions, { recursive: true });
  symlinkSync(good.sessions, moved.sessions);
  expect(await conversationOf(moved.folder)).toBeNull();
  // Open to others, and broken letters.
  const open = commander();
  chmodSync(join(open.folder, "conversation.json"), 0o644);
  expect(await conversationOf(open.folder)).toBeNull();
  const shared = commander();
  chmodSync(shared.sessions, 0o755);
  expect(await conversationOf(shared.folder)).toBeNull();
  const broken = commander();
  writeFileSync(join(broken.folder, "conversation.json"), "{", { mode: 0o600 });
  expect(await conversationOf(broken.folder)).toBeNull();
});

test("the reader knows the claim's session alone, and /new and a conversation without a file yet", async () => {
  const one = commander();
  const { adapter, at } = core(one.folder);
  expect(await pathOf(await dogrCommanderChat(adapter, PANE, "t1", 0))).toBe(one.session);
  expect(at.calls).toBe(2);
  // Another conversation counts at once, although the claim is remembered for a while.
  const next = join(one.sessions, "2026-12-27T11-00-00-000Z_01a2b83b-71c5-7606-81ae-cb77dc726a05.jsonl");
  one.remember({ schema: CONVERSATION_SCHEMA, session: next });
  expect(await pathOf(await dogrCommanderChat(adapter, PANE, "t1", PLACE_MS - 1))).toBe(next);
  expect(at.calls).toBe(2);
  await dogrCommanderChat(adapter, PANE, "t1", PLACE_MS);
  expect(at.calls).toBe(4);
});

test("a commander without a folder, another pane and other programs go the ordinary way", async () => {
  const { adapter } = core(undefined);
  expect(await dogrCommanderChat(adapter, PANE, "t1", 0)).toBeNull();
  const one = commander();
  const { adapter: other, at } = core(one.folder);
  expect(await dogrCommanderChat(other, { agent: "pi" }, "t1", 0)).toBeNull();
  expect(await dogrCommanderChat(other, undefined, "t1", 0)).toBeNull();
  expect(await dogrCommanderChat({}, PANE, "t1", 0)).toBeNull();
  expect(await runAsClient({ name: "made up", id: "c1" }, () => dogrCommanderChat(other, PANE, "t1", 0))).toBeNull();
  expect(await runAsDoor({ label: "made up", pid: 1, uid: 1, startTime: 1, exe: null, argv0: null }, () => dogrCommanderChat(other, PANE, "t1", 0))).toBeNull();
  // None of them asked the core for anything.
  expect(at.calls).toBe(0);
  expect(kind(await dogrCommanderChat(other, PANE, "t1", 0))).toBe("read");
});

test("another commander in the same pane does not show the conversation of the one before", async () => {
  const [one, two] = [commander(), commander()];
  const { adapter, at } = core(one.folder);
  expect(await pathOf(await dogrCommanderChat(adapter, PANE, "t1", 0))).toBe(one.session);
  // The first ended, its pane was a shell for a moment, and another one began there.
  expect(kind(await dogrCommanderChat(adapter, { agent: "shell" }, "t1", 1000))).toBe(502);
  at.folder = two.folder;
  expect(await pathOf(await dogrCommanderChat(adapter, PANE, "t1", 2000))).toBe(two.session);
});

test("a restart is a failure that passes, for a while", async () => {
  const one = commander();
  const { adapter, at } = core(one.folder);
  const look = async (now: number, agent = "dgrm") => kind(await dogrCommanderChat(adapter, { agent }, "t1", now));
  at.claimed = false;
  // Never seen: nothing to wait for.
  expect(await look(0)).toBe("ordinary");
  at.claimed = true;
  expect(await look(10_000)).toBe("read");
  expect(await look(11_000, "shell")).toBe(502);
  at.claimed = false;
  expect(await look(16_000)).toBe(502);
  expect(await look(10_000 + GRACE_MS - 1)).toBe(502);
  expect(await look(10_000 + GRACE_MS)).toBe("ordinary");
  // It is back, and a core that does not answer is no reason either.
  at.claimed = true;
  expect(await look(40_000)).toBe("read");
  at.silent = true;
  expect(await look(46_000)).toBe(502);
  at.silent = false;
  // A session elsewhere is no restart.
  one.remember({ schema: CONVERSATION_SCHEMA, session: "/elsewhere/a.jsonl" });
  expect(await look(52_000)).toBe("ordinary");
  // Neither is another agent in the pane.
  one.remember({ schema: CONVERSATION_SCHEMA, session: one.session });
  expect(await look(60_000)).toBe("read");
  expect([await look(61_000, "pi"), await look(62_000, "shell")]).toEqual(["ordinary", "ordinary"]);
});
