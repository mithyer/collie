// The commander's release hooks, tested on a stamped copy of the real bridge in a scratch folder: the checkout is never changed. The
// server listens on a spare loopback port with scripted sessions and a scripted crew member; no core and no agent is involved.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityLedger } from "../bridge/activity.ts";
import { depsOf, keyOf, MACHINE, world } from "../bridge/api/fixtures/reads-world.ts";
import { idOf } from "../bridge/api/ids.ts";
import { AuditLog } from "../bridge/audit.ts";
import { ClientTokenStore, EMPTY_CLIENT_TOKENS, fileClientTokensIo, mintClientToken, writeClientTokensFile } from "../bridge/client-tokens.ts";
import { loadConfig } from "../bridge/config.ts";
import { member } from "../bridge/crew/fixtures.ts";
import { CREATE_WRITE_BUDGET_MS, parseMuxReport, WRITE_BUDGET_MS } from "../bridge/crew/peer-client.ts";
import { CrewLead as UpstreamLead } from "../bridge/crew/lead.ts";
import { CrewRegistry } from "../bridge/crew/registry.ts";
import { CLAIMS_SCHEMA } from "../bridge/dogr-commander.ts";
import { CONVERSATION_SCHEMA } from "../bridge/dogr-commander-chat.ts";
import { parseCommanderTranscript } from "../bridge/dogr-commander-journal.ts";
import { COMMANDER_WORDS, commanderSendStatus } from "../bridge/dogr-commander-box.ts";
import type { DirectedBy } from "../bridge/dogr-commander-quiet.ts";
import SCREENS from "../bridge/fixtures/dogr-commander/screens.json";
import { piJournal } from "../bridge/journal/pi.ts";
import type { JsonObject, JsonValue } from "../bridge/json.ts";
import { parseTerminal } from "../bridge/mux/herdr-core/client.ts";
import { declareCapabilities } from "../bridge/mux/capabilities.ts";
import { muxAck, muxOk, type MuxAck } from "../bridge/mux/types.ts";
import { NotifyPrefsStore } from "../bridge/notify-prefs.ts";
import type { PeerSnapshotBody } from "../bridge/crew/merge.ts";
import { defaultPhoneRules, type PhoneRules, RulesGate, RulesStore, type RulesUpload } from "../bridge/notify-rules.ts";
import { filePairingIo, PairingStore } from "../bridge/pairing.ts";
import { Push, type PushMessage } from "../bridge/push.ts";
import { startServer as startUpstream } from "../bridge/server.ts";
import { SessionRegistry, type SessionParts } from "../bridge/sessions.ts";
import { Snooze } from "../bridge/snooze.ts";
import type { AgentView, PaneWire } from "../bridge/types.ts";
import type { UpdateMonitor } from "../bridge/update.ts";
import { DOGR_COMMANDER_STAMPS } from "./dogr-commander-stamp.ts";

const ROOT = join(import.meta.dir, "..");
/** The upstream text of a file of this checkout. */
const upstream = (file: string): string => readFileSync(join(ROOT, file), "utf8");

describe("the stamps", () => {
  for (const [file, stamp] of DOGR_COMMANDER_STAMPS) {
    test(`${file}: applied once, and refused when upstream changed or a block is incomplete`, () => {
      const source = upstream(file);
      const stamped = stamp(source);
      expect(stamped).not.toBe(source);
      // A second run changes nothing.
      expect(stamp(stamped)).toBe(stamped);
      expect(() => stamp("// upstream changed\n")).toThrow(`${file}: the Dogr commander stamp expected this upstream text once, found 0`);
      expect(() => stamp(`${source}\n${source}`)).toThrow("found 2");
      // Every line a stamp adds belongs to a block: without it the file is half stamped.
      const before = new Set(source.split("\n"));
      const added = stamped.split("\n").filter((line) => !before.has(line) && line.trim() !== "" && !line.includes("// Dogr commander:"));
      expect(added.length).toBeGreaterThan(0);
      for (const line of added) expect(() => stamp(stamped.replace(line, () => "// lost"))).toThrow("partial Dogr commander stamp");
    });
  }
});

/** A stand-in with only what a test reads; `Partial` keeps each supplied member checked. */
function stub<T>(impl: Partial<T>): T {
  // SAFETY: no other member is reached by the tests below.
  return impl as T;
}

/** The stamped copy of the bridge and the folder of the server's state. */
let copy = "";
let state = "";

beforeAll(() => {
  copy = mkdtempSync(join(tmpdir(), "dogr-commander-stamp-"));
  state = mkdtempSync(join(tmpdir(), "dogr-commander-state-"));
  // Everything the bridge imports from outside stays the checkout's own.
  for (const entry of readdirSync(ROOT)) if (entry !== "bridge" && !entry.startsWith(".")) symlinkSync(join(ROOT, entry), join(copy, entry));
  cpSync(join(ROOT, "bridge"), join(copy, "bridge"), { recursive: true, filter: (path) => !path.endsWith(".test.ts") && !/[\\/]bridge[\\/](?:.*[\\/])?fixtures$/u.test(path) });
  for (const [file, stamp] of DOGR_COMMANDER_STAMPS) writeFileSync(join(copy, file), stamp(upstream(file)));
});

afterAll(() => {
  rmSync(copy, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
});

describe("a pane that runs the commander, after the stamp", () => {
  /** The pane of one terminal in the stamped mapping. */
  async function paneOf(fields: JsonObject) {
    // SAFETY: the copy is the same module with the stamps in it, which change no exported type.
    const { toSnapshot } = (await import(join(copy, "bridge/mux/herdr-core/layout.ts"))) as typeof import("../bridge/mux/herdr-core/layout.ts");
    const pane = toSnapshot([parseTerminal({ address: "t1", state: "live", cwd: "/w", ...fields })], null, "").panes[0];
    if (pane === undefined) throw new Error("no pane");
    return pane;
  }
  const front = { name: "node", argv: ["node", "/home/u/.local/bin/dgrm"] };

  test("has its own name, its state and its own words", async () => {
    const pane = await paneOf({ foreground: front, status: { app: "dgrm", state: "blocked", kind: "question", msg: "Uncommitted changes" } });
    expect([pane.agent, pane.status]).toEqual(["dgrm", "blocked"]);
    expect(pane.programStatus).toEqual({ state: "blocked", kind: "question", app: "dgrm", msg: "Uncommitted changes" });
    const failed = await paneOf({ foreground: front, status: { app: "dgrm", state: "error", msg: "a reason" } });
    expect([failed.status, failed.blockedBy]).toEqual(["blocked", "error"]);
    // A core that gives no command line: its report names it.
    expect((await paneOf({ foreground: null, status: { app: "dgrm", state: "working" } })).agent).toBe("dgrm");
  });

  test("is named without a report too, and never taken for the pi inside it", async () => {
    const old = await paneOf({ foreground: front, status: null });
    expect([old.agent, old.status, old.programStatus]).toEqual(["dgrm", "unknown", undefined]);
    expect((await paneOf({ foreground: front, status: { app: "", state: "working" } })).status).toBe("unknown");
    // What another program left on the terminal is neither its state nor its words.
    for (const status of [{ app: "pi", state: "idle" }, { app: "claude-code", state: "blocked", kind: "question", msg: "old words" }, { app: "some-tool", state: "error", msg: "old words" }]) {
      const pane = await paneOf({ foreground: front, status });
      expect([pane.agent, pane.status, pane.blockedBy, pane.programStatus]).toEqual(["dgrm", "unknown", undefined, undefined]);
    }
    const own = await paneOf({ foreground: front, status: { app: " DGRM ", state: "working" } });
    expect([own.agent, own.status]).toEqual(["dgrm", "working"]);
  });

  test("a record left behind by a killed commander does not make a shell one", async () => {
    const asked = { app: "dgrm", state: "blocked", kind: "question", msg: "old words" };
    for (const argv of [["zsh", "-li"], ["-zsh"], ["cmd.exe"]]) {
      const pane = await paneOf({ foreground: { name: "shell", argv }, status: asked });
      expect([pane.agent, pane.status, pane.programStatus]).toEqual(["shell", "unknown", undefined]);
    }
    // In doubt it stays one: node, a development folder, a wrapper, a program nobody knows, and a core that names none.
    for (const argv of [front.argv, ["bun", "src/dgrm.ts"], ["zsh", "-lic", "dgrm"], ["sh", "./start"], ["some-wrapper"], undefined]) {
      const pane = await paneOf({ foreground: argv === undefined ? { name: "zsh" } : { name: "x", argv }, status: asked });
      expect([pane.agent, pane.status]).toEqual(["dgrm", "blocked"]);
    }
  });

  test("leaves every other pane as it was", async () => {
    expect((await paneOf({ foreground: { name: "node", argv: ["pi"] }, status: { app: "pi", state: "idle" } })).agent).toBe("pi");
    expect((await paneOf({ foreground: { name: "vim", argv: ["vim", "dgrm.ts"] } })).agent).toBe("shell");
    expect((await paneOf({ foreground: { name: "zsh", argv: ["zsh"] }, status: { app: "some-tool", state: "idle" } })).agent).toBe("shell");
  });

  test("has a name the contract accepts and that no journal answers to", async () => {
    // SAFETY: as above.
    const agents = (await import(join(copy, "bridge/mux/agents.ts"))) as typeof import("../bridge/mux/agents.ts");
    expect(agents.isMuxAgentName("dgrm")).toBe(true);
    // Not among the names a reader or a start button answers to.
    expect(agents.MUX_AGENT_NAMES).not.toContain("dgrm");
    const { KNOWN_HARNESS_NAMES, AGENT_ALIASES } = await import("../bridge/journal/registry.ts");
    expect([...KNOWN_HARNESS_NAMES, ...Object.keys(AGENT_ALIASES)]).not.toContain("dgrm");
  });
});

describe("text for a commander, after the stamp", () => {
  type Protocol = typeof import("../bridge/surface/protocol.ts");
  /** What the multiplexer says about the pane. */
  interface Said {
    readonly agent?: string;
    readonly status: "idle" | "working" | "blocked" | "done" | "unknown";
    readonly blockedBy?: "error";
  }
  /** An open question. */
  const ASKS: Said = { status: "blocked" };
  /** Every state in which a text goes in. */
  const OPEN: readonly Said[] = [{ status: "working" }, { status: "idle" }, { status: "done" }, { status: "blocked", blockedBy: "error" }];
  /** A commander that does not say what it does. */
  const SILENT: Said = { status: "unknown" };

  /** The resting screen with a short text in the box and the cursor behind it. */
  const holding = (text: string): string =>
    SCREENS.resting
      .split("\n")
      .map((row) => (row.includes("/ for commands") ? `│ ${text}\u001B[7m \u001B[0m${" ".repeat(76 - text.length)}│` : row))
      .join("\n");

  /** A screen without its colours, as a plain read gives it. */
  // eslint-disable-next-line no-control-regex -- the escape character is what is looked for
  const plain = (text: string): string => text.replace(/\u001B\[[\d;:]*m/gu, "");

  /** One read of the screen, as a test may change it. */
  interface Read {
    /** "preserve" with colours, "strip" without. */
    readonly styling: "preserve" | "strip";
    /** Counts from 1. */
    readonly n: number;
    readonly pane: { fixed: string | null; readonly calls: readonly string[] };
    readonly clock: { now: number };
  }

  /** What a test may script beside the screen. */
  interface Script {
    /** Changes one read: another text, `partial`, `fail` for one that did not work, `throw` for one that ends in an exception. */
    readonly reads?: (read: Read) => { readonly text?: string; readonly partial?: true; readonly fail?: true; readonly throws?: true } | undefined;
    /** The status as it is at the time of asking, in place of `said`. */
    readonly now?: () => Said | "gone";
  }

  /**
   * The stamped Send Protocol over a fake pane. The commander shows a screen of its own window and what is typed; others a shell's rows.
   * A plain read has no colours here, as in the core.
   */
  async function rigOf(said: Said, screen: string = SCREENS.resting, script: Script = {}) {
    const made = await paneOfRig(said, screen);
    // SAFETY: the copy is the same module with the stamp in it, which changes no exported type.
    const { SendProtocol, muxSendStatus } = (await import(join(copy, "bridge/surface/protocol.ts"))) as Protocol;
    const { pane, clock } = made;
    let n = 0;
    const readGrid: typeof made.deps.mux.readGrid = async (paneId, request) => {
      const change = script.reads?.({ styling: request.styling, n: ++n, pane, clock });
      if (change?.throws === true) throw new Error("made up");
      const grid = await pane.readGrid(paneId, request);
      if (!grid.ok) return grid;
      if (change?.fail === true) return { ok: false, reason: "unreachable", detail: "made up" };
      const text = change?.text ?? grid.value.text;
      const shown = { ...grid.value, text: request.styling === "strip" ? plain(text) : text };
      return muxOk(change?.partial === true ? { ...shown, partial: true as const } : shown);
    };
    const muxStatus = (): Said["status"] | undefined => {
      const now = script.now?.() ?? said;
      return now === "gone" ? commanderSendStatus(undefined, muxSendStatus) : commanderSendStatus(now, muxSendStatus);
    };
    const deps = { ...made.deps, mux: { ...made.deps.mux, readGrid }, muxStatus };
    const protocol = new SendProtocol(deps);
    const where = { session: "main", paneId: "%1", harness: said.agent ?? "dgrm" };
    let id = 0;
    const send = (text: string, over: Partial<Parameters<typeof protocol.handle>[0]> = {}) => protocol.handle({ id: `made-up-request-${String(++id)}`, text, mode: "send", fromPhone: true, ...over }, where);
    return { ...made, deps, protocol, send };
  }

  /** The fake pane of {@link rigOf} and what upstream's rig builds around it. */
  async function paneOfRig(said: Said, screen: string) {
    // SAFETY: the copies are the same modules with the stamps in them, which change no exported type.
    const { rig, shellText } = (await import(join(copy, "bridge/surface/protocol.rig.ts"))) as typeof import("../bridge/surface/protocol.rig.ts");
    // SAFETY: as above.
    const { muxSendStatus } = (await import(join(copy, "bridge/surface/protocol.ts"))) as Protocol;
    const made = rig({ mode: "generic", harness: said.agent ?? "dgrm", muxStatus: () => muxSendStatus(said), storeDir: mkdtempSync(join(state, "sends-")) });
    made.pane.fixed = said.agent === undefined ? screen : shellText();
    if (said.agent === undefined) {
      made.pane.afterInput = (pane, what) => {
        pane.fixed = what.startsWith("type:") ? holding(what.slice("type:".length)) : SCREENS.resting;
      };
    }
    return made;
  }

  test("a send or a command into an open question is refused agent_blocked, with nothing written", async () => {
    // The status is asked before the screen is judged: a form or a card would else be refused for another reason.
    for (const [mode, text, screen] of [["send", "yes", SCREENS.resting], ["command", "/yes", SCREENS.resting], ["send", "yes", SCREENS.form], ["send", "yes", SCREENS.card]] as const) {
      const { pane, send } = await rigOf(ASKS, screen);
      const answer = await send(text, { mode, fromPhone: true });
      expect(answer.receipt).toMatchObject({ outcome: "refused", reason: "agent_blocked", keys: [] });
      expect(answer.offers).toEqual(["keys"]);
      // The person's override does not go past it either.
      const over = await send(text, { mode, fromPhone: true, override: true, rowsHash: "offered" });
      expect(over.receipt?.reason).toBe("agent_blocked");
      expect([pane.calls, pane.keysSeen]).toEqual([[], []]);
    }
  });

  test("no other mode writes into an open question", async () => {
    for (const mode of ["append", "replace", "submit", "discard"] as const) {
      const { pane, send } = await rigOf(ASKS);
      const answer = await send("yes", { mode, fromPhone: true, override: true, rowsHash: "offered" });
      expect([mode, answer.receipt?.outcome]).toEqual([mode, "refused"]);
      expect([pane.calls, pane.keysSeen]).toEqual([[], []]);
    }
  });

  test("in every other state it reported, a text goes into its box once, and other panes are left alone", async () => {
    for (const said of [...OPEN, { agent: "some-tool", status: "blocked" } satisfies Said]) {
      const { pane, send } = await rigOf(said);
      const answer = await send("yes", { fromPhone: true });
      expect([said, answer.receipt?.outcome, pane.calls, pane.keysSeen]).toEqual([said, "sent", ["type:yes"], ["Enter"]]);
    }
    for (const name of ["working", "working-wide", "error", "aside", "resting-narrow", "resting-wide", "fresh"] as const) {
      const { pane, send } = await rigOf({ status: "working" }, SCREENS[name]);
      expect([name, (await send("yes", { fromPhone: true })).receipt?.outcome, pane.keysSeen]).toEqual([name, "sent", ["Enter"]]);
    }
  });

  test("nothing is typed when something else has the keys, or beside a draft", async () => {
    const screens = [
      ...(["card", "card-wide", "card-small", "form", "settings", "resume", "search", "search-wide", "agents-focused", "agent-window", "selected"] as const).map((name) => [name, "not_free"] as const),
      ...(["draft", "commands", "typed-long", "typed-flag"] as const).map((name) => [name, "draft_present"] as const),
    ];
    for (const [name, reason] of screens) {
      const { pane, send } = await rigOf({ status: "idle" }, SCREENS[name]);
      const answer = await send("yes", { fromPhone: true });
      expect([name, answer.receipt?.outcome, answer.receipt?.reason, answer.offers]).toEqual([name, "refused", reason, ["keys"]]);
      const over = await send("yes", { fromPhone: true, override: true, rowsHash: "offered" });
      expect([name, over.receipt?.outcome, pane.calls]).toEqual([name, "refused", []]);
    }
  });

  test("without colours, the agents that take the keys are still seen", async () => {
    for (const [name, outcome] of [["agents-focused", "refused"], ["resting-wide", "sent"]] as const) {
      const { pane, send } = await rigOf({ status: "idle" }, plain(SCREENS[name]));
      const answer = await send("yes", { fromPhone: true });
      expect([name, answer.receipt?.outcome, pane.calls]).toEqual([name, outcome, outcome === "sent" ? ["type:yes"] : []]);
    }
  });

  test("a commander that does not say what it does gets no text, and no override goes past that", async () => {
    for (const name of ["resting", "draft", "card", "form"] as const) {
      for (const now of [SILENT, "gone"] as const) {
        const { pane, protocol, send } = await rigOf(SILENT, SCREENS[name], { now: () => now });
        const answer = await send("yes");
        expect([name, answer.receipt?.outcome, answer.receipt?.reason, answer.offers, answer.detail]).toEqual([name, "refused", "not_free", ["keys"], COMMANDER_WORDS.unknown]);
        expect(answer.rowsHash ?? null).toBeNull();
        // The hash of the very rows, as a client could have it from somewhere else.
        const { rowsHash } = await protocol.handle({ id: "made-up-look", text: "", mode: "prepare" }, { session: "main", paneId: "%1", harness: "dgrm" });
        const over = await send("yes", { override: true, rowsHash });
        expect([name, over.receipt?.outcome, over.receipt?.reason, pane.calls, pane.keysSeen]).toEqual([name, "refused", "not_free", [], []]);
      }
    }
  });

  test("no Enter when the keys go elsewhere between the two reads, in the part of the window behind the split too", async () => {
    // The agents take the keys (Ctrl+T) after the box was seen with the text in it.
    for (const colours of [true, false]) {
      const { pane, send } = await rigOf({ status: "idle" }, SCREENS["resting-wide"], {
        reads: ({ styling, pane: at }) => {
          const text = at.calls.length === 0 ? SCREENS["resting-wide"] : SCREENS[styling === "strip" ? "typed-agents-focused" : "typed-wide"];
          return { text: colours ? text : plain(text) };
        },
      });
      const answer = await send("yes");
      expect([colours, answer.receipt?.outcome, answer.receipt?.reason, pane.calls, pane.keysSeen]).toEqual([colours, "typed_not_submitted", "changed", ["type:yes"], []]);
    }
  });

  test("the read right before Enter must be whole, quick and free of a new question", async () => {
    const after = (change: (read: Read) => ReturnType<NonNullable<Script["reads"]>>): Script => ({ reads: (read) => (read.pane.calls.length > 0 && read.styling === "strip" ? change(read) : undefined) });
    const cases: readonly (readonly [string, Script, string])[] = [
      ["as it should be", {}, "sent"],
      ["in time", after(({ clock }) => void (clock.now += 349)), "sent"],
      ["too slow", after(({ clock }) => void (clock.now += 350)), "typed_not_submitted"],
      ["not whole", after(() => ({ partial: true })), "typed_not_submitted"],
      ["failed", after(() => ({ fail: true })), "typed_not_submitted"],
      ["a card", after(() => ({ text: SCREENS.card })), "typed_not_submitted"],
      // Somebody typed on at the computer.
      ["another text", after(() => ({ text: holding("yes and more") })), "typed_not_submitted"],
      // Only the read with colours shows that the cursor is gone.
      ["no cursor", { reads: ({ styling, pane: at }) => (at.calls.length > 0 && styling === "preserve" ? { text: holding("yes").replace("\u001B[7m", "") } : undefined) }, "typed_not_submitted"],
    ];
    for (const [name, script, outcome] of cases) {
      const { pane, send } = await rigOf({ status: "idle" }, SCREENS.resting, script);
      expect([name, (await send("yes")).receipt?.outcome, pane.calls, pane.keysSeen]).toEqual([name, outcome, ["type:yes"], outcome === "sent" ? ["Enter"] : []]);
    }
  });

  test("the whole screen is read once more before the text, and only a good read counts", async () => {
    let said: Said = { status: "idle" };
    const cases = [
      ["good", {}, "sent", undefined, undefined],
      ["not whole", { partial: true }, "refused", "not_free", COMMANDER_WORDS.taken],
      ["failed", { fail: true }, "refused", "not_free", COMMANDER_WORDS.taken],
      ["somebody types", { text: plain(SCREENS.draft) }, "refused", "draft_present", COMMANDER_WORDS.draft],
      ["the box is gone", { text: "made up" }, "refused", "not_free", COMMANDER_WORDS.taken],
      ["no answer", { throws: true }, "refused", "bound", COMMANDER_WORDS.slow],
      ["a question opens", {}, "refused", "agent_blocked", undefined],
    ] as const;
    for (const [name, change, outcome, reason, detail] of cases) {
      said = { status: "idle" };
      const { pane, send } = await rigOf(said, SCREENS.resting, {
        now: () => said,
        reads: ({ styling, pane: at }) => {
          if (styling !== "strip" || at.calls.length > 0) return undefined;
          if (name === "a question opens") said = ASKS;
          return change;
        },
      });
      const answer = await send("yes");
      expect([name, answer.receipt?.outcome, pane.calls.length]).toEqual([name, outcome, outcome === "sent" ? 1 : 0]);
      if (reason !== undefined) expect([name, answer.receipt?.reason, answer.rowsHash ?? null]).toEqual([name, reason, null]);
      if (detail !== undefined) expect([name, answer.detail]).toEqual([name, detail]);
    }
  });

  test("a text goes in as it was written, or not at all", async () => {
    // dgrm makes a new line of a backslash and Enter; its editor drops the blank behind it again when it sends.
    const slash = await rigOf({ status: "idle" });
    expect([(await slash.send("ends in \\")).receipt?.outcome, slash.pane.calls, slash.pane.keysSeen]).toEqual(["sent", ["type:ends in \\ "], ["Enter"]]);
    const blank = await rigOf({ status: "idle" });
    const answer = await blank.send("   ");
    expect([answer.receipt?.outcome, answer.receipt?.reason, answer.detail, blank.pane.calls]).toEqual(["refused", "not_free", COMMANDER_WORDS.blank, []]);
    for (const [name, text, mode] of [["typed-flag", "ship it 🇩🇪 today", "send"], ["command-capitals", "/NEW", "command"]] as const) {
      const { pane, send } = await rigOf({ status: "idle" });
      pane.afterInput = (one, what) => {
        one.fixed = what.startsWith("type:") ? SCREENS[name] : SCREENS.resting;
      };
      expect([name, (await send(text, { mode })).receipt?.outcome, pane.calls, pane.keysSeen]).toEqual([name, "sent", [`type:${text}`], ["Enter"]]);
    }
  });

  test("no Enter when a question opens, or the box changes, after the text was typed", async () => {
    for (const [status, after] of [["blocked", holding("yes")], ["idle", SCREENS.card], ["idle", holding("yes and more")], ["idle", SCREENS.resting]] as const) {
      let now: Said = { status: "idle" };
      const { pane, deps } = await rigOf(now);
      // SAFETY: as above.
      const { SendProtocol, muxSendStatus } = (await import(join(copy, "bridge/surface/protocol.ts"))) as Protocol;
      pane.afterInput = (one) => {
        one.fixed = after;
        now = { status };
      };
      const protocol = new SendProtocol({ ...deps, muxStatus: () => muxSendStatus(now) });
      const answer = await protocol.handle({ id: "made-up-request-3", text: "yes", mode: "send" }, { session: "main", paneId: "%1", harness: "dgrm" });
      expect([answer.receipt?.outcome, answer.receipt?.reason, answer.offers, pane.calls]).toEqual(["typed_not_submitted", "changed", ["keys"], ["type:yes"]]);
    }
  });

  test("the data road is closed for a commander in every state, and open for others", async () => {
    for (const said of [ASKS, SILENT, ...OPEN, { agent: "some-tool", status: "idle" } satisfies Said]) {
      const { deps, pane } = await rigOf(said);
      // SAFETY: as above.
      const { SendProtocol } = (await import(join(copy, "bridge/surface/protocol.ts"))) as Protocol;
      let asked = 0;
      const door = stub<NonNullable<ConstructorParameters<typeof SendProtocol>[0]["data"]>["door"]>({
        partOf: () => {
          asked++;
          return null;
        },
      });
      const protocol = new SendProtocol({ ...deps, data: { enabled: () => true, door } });
      const answer = await protocol.handle({ id: "made-up-request-1", text: "yes", mode: "send" }, { session: "main", paneId: "%1", harness: said.agent ?? "dgrm" });
      const open = said !== ASKS && said !== SILENT;
      expect([said, answer.receipt?.outcome, asked, pane.keysSeen.length]).toEqual([said, open ? "sent" : "refused", said.agent === undefined ? 0 : 1, open ? 1 : 0]);
    }
  });

  /** One request to the stamped server, whose only pane is `t1`, and what was written into the terminal beside the protocol. */
  async function posted(said: Said, action: "reply" | "keys", body: JsonObject, screen: string = SCREENS.resting, script: Script = {}) {
    // SAFETY: as above.
    const { startServer } = (await import(join(copy, "bridge/server.ts"))) as typeof import("../bridge/server.ts");
    const { protocol, pane, deps } = await rigOf(said, screen, script);
    const wrote: string[] = [];
    const ack = (what: string): Promise<MuxAck> => {
      wrote.push(what);
      return Promise.resolve(muxAck());
    };
    const herdr = stub<SessionParts["herdr"]>({
      listSessions: () => Promise.resolve(muxOk([])),
      readGrid: deps.mux.readGrid,
      typeText: (_pane, text) => ack(`text:${text}`),
      writeKeys: (_pane, keys) => ack(`keys:${keys.join("+")}`),
      capabilities: declareCapabilities({ supports: ["typeText", "sendKeys"], topologyLatency: { kind: "push" } }),
    });
    const view = stub<AgentView>({ paneId: "t1", agent: "dgrm", kind: "agent", cwd: "/w", workspaceId: "sp-1", tabId: "tb-1", ...said });
    const parts = (): SessionParts => ({
      herdr,
      engine: stub<SessionParts["engine"]>({
        current: () => ({ agents: [view], shellPanes: [], workspaces: [], tabs: [], bridge: "connected" }),
        noteAttention: () => undefined,
        noteInput: () => undefined,
        pokeNow: () => undefined,
        stop: () => undefined,
      }),
      poker: stub<SessionParts["poker"]>({ stop: () => undefined }),
      notifications: stub<SessionParts["notifications"]>({ clearAll: () => undefined }),
      send: protocol,
    });
    const cfg = { ...loadConfig({ HOME: state, COLLIE_STATE_DIR: state }), host: "127.0.0.1", port: 0 };
    const pairing = new PairingStore(filePairingIo(mkdtempSync(join(state, "pair-"))));
    const { token } = await pairing.enrolApproved("phone");
    const server = startServer({
      cfg,
      registry: new SessionRegistry({ configRoot: state, primarySocketPath: join(state, "herdr.sock"), factory: parts, multiSession: false }),
      push: new Push(cfg),
      snooze: new Snooze(cfg),
      notifyPrefs: new NotifyPrefsStore(cfg),
      updateMonitor: stub<UpdateMonitor>({}),
      version: "1.0.0",
      audit: new AuditLog(() => undefined),
      activity: new ActivityLedger(cfg),
      crew: { mode: "solo", peerServesBrowser: false, conflict: null, trickReads: false },
      pairing,
    });
    try {
      const response = await fetch(`http://127.0.0.1:${String(server.port)}/api/pane/t1/${action}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.text(), wrote, pane };
    } finally {
      void server.stop(true);
    }
  }

  test("the reply route, which a crew member serves for its lead as well, refuses a text, with or without Enter", async () => {
    const sent = await posted(ASKS, "reply", { text: "yes", id: "made-up-request-2", mode: "send" });
    expect([sent.status, sent.wrote, sent.pane.calls, sent.pane.keysSeen]).toEqual([200, [], [], []]);
    expect(sent.body).toContain('"reason":"agent_blocked"');
    const typed = await posted(ASKS, "reply", { text: "yes", submit: false });
    expect([typed.status, typed.wrote]).toEqual([200, []]);
    expect(JSON.parse(typed.body)).toMatchObject({ ok: false, textDelivered: false, code: "reply.send_failed" });
    for (const said of OPEN) expect((await posted(said, "reply", { text: "yes", submit: false })).wrote).toEqual(["text:yes"]);
  });

  test("a text without Enter is not typed when something else has the keys or the state is unknown", async () => {
    const cases: readonly (readonly [Said, string, string | null])[] = [
      [{ status: "idle" }, SCREENS.settings, COMMANDER_WORDS.taken],
      [{ status: "idle" }, plain(SCREENS["agents-focused"]), COMMANDER_WORDS.taken],
      // No box at all.
      [{ status: "idle" }, "made up\n$ ", COMMANDER_WORDS.taken],
      [SILENT, SCREENS.resting, COMMANDER_WORDS.unknown],
      // It joins a draft, as it would when typed at the computer; nothing is sent.
      [{ status: "idle" }, SCREENS.draft, null],
      [{ agent: "some-tool", status: "unknown" }, SCREENS.settings, null],
    ];
    for (const [said, screen, words] of cases) {
      const typed = await posted(said, "reply", { text: "yes", submit: false }, screen);
      expect([typed.status, typed.wrote]).toEqual([200, words === null ? ["text:yes"] : []]);
      if (words !== null) expect(typed.body).toContain(words);
    }
    for (const change of [{ partial: true }, { fail: true }] as const) {
      const typed = await posted({ status: "idle" }, "reply", { text: "yes", submit: false }, SCREENS.resting, { reads: () => change });
      expect([change, typed.wrote]).toEqual([change, []]);
      expect(typed.body).toContain(COMMANDER_WORDS.taken);
    }
  });

  test("the engine's list tells the protocol that a pane is gone", () => {
    // The entry point of the bridge cannot be started in a test, so its text is asked.
    expect(readFileSync(join(copy, "bridge/index.ts"), "utf8")).toContain("muxStatus: (paneId) => commanderSendStatus(engine.current().agents.find((agent) => agent.paneId === paneId), muxSendStatus),");
  });

  test("the reply route puts a text into the box once, in every state the commander reported", async () => {
    for (const said of OPEN) {
      const sent = await posted(said, "reply", { text: "yes", id: "made-up-request-4", mode: "send" });
      expect([sent.status, sent.wrote, sent.pane.calls, sent.pane.keysSeen]).toEqual([200, [], ["type:yes"], ["Enter"]]);
      expect(sent.body).toContain('"outcome":"sent"');
    }
  });

  test("single keys always work", async () => {
    for (const said of [ASKS, ...OPEN]) {
      for (const key of ["Enter", "Up", "Escape"]) expect((await posted(said, "keys", { keys: [key] })).wrote).toEqual([`keys:${key}`]);
    }
  });
});

describe("Walky talky on a crew lead, after the stamp", () => {
  test("a member's commander is a shell: no target, and skipped as a shell, never as resting", async () => {
    // SAFETY: the copy is the same module with the stamps in it, which change no exported type.
    const { crewSkipped, crewTargets } = (await import(join(copy, "bridge/walky/crew.ts"))) as typeof import("../bridge/walky/crew.ts");
    const pane = (paneId: string, agent: string): PaneWire =>
      stub<PaneWire>({ paneId, agent, kind: "agent", status: "done", cwd: "/w", workspaceId: "sp-1", workspaceLabel: "sp-1", lastActiveAt: 1 });
    const members = [{ memberId: "laptop", name: "laptop", reachable: true, body: { sessions: [], agents: [pane("t1", "dgrm"), pane("t2", "pi")], shellPanes: [], workspaces: [], tabs: [] } }];
    expect(crewTargets(members, true).map((one) => one.address)).toEqual(["laptop/t2"]);
    expect(crewSkipped(members, true, () => true).map((one) => [one.address, one.reason])).toEqual([["laptop/t1", "shell"], ["laptop/t2", "resting"]]);
  });
});

describe("the quiet rule on a crew lead, after the stamp", () => {
  /** The stamped lead's notifier and push layer, with one phone that chose nothing and one that wants the agents of `box/sp-1`. */
  async function lead(answer: () => Promise<readonly DirectedBy[] | null>) {
    // SAFETY: the copies are the same modules with the stamps in them, which change no exported type but add the member below.
    const { Push: StampedPush } = (await import(join(copy, "bridge/push.ts"))) as typeof import("../bridge/push.ts");
    // SAFETY: as above.
    const { PeerNotifier } = (await import(join(copy, "bridge/crew/notify.ts"))) as typeof import("../bridge/crew/notify.ts");
    const cfg = { ...loadConfig(), stateDir: mkdtempSync(join(state, "quiet-")) };
    const store = new RulesStore(cfg);
    const atOnce = { on: true, waitSec: 0, steadySec: 0 };
    const chosen = { ...defaultPhoneRules(), blocked: atOnce, done: atOnce };
    await store.set("quiet", chosen);
    await store.set("loud", { ...chosen, commanderAgents: { "box/sp-1": "on" } });
    const gate = new RulesGate({ store, prefs: () => ({ blocked: true, done: true }), bridgeDelayMs: 0, revision: () => Promise.resolve(undefined), sleep: () => Promise.resolve(), now: Date.now });
    const sent: [string, JsonObject][] = [];
    const push = new StampedPush(cfg, (to, payload) => {
      sent.push([to.endpoint, JSON.parse(payload)]);
      return Promise.resolve();
    }, { gate });
    push["_enabled"] = true;
    for (const device of ["quiet", "loud"]) push["subs"].set(device, { endpoint: device, keys: { p256dh: "p", auth: "a" }, device });
    const due: (() => void)[] = [];
    const asked: string[] = [];
    const deps = {
      clock: { schedule: (fn: () => void) => due.push(fn), cancel: () => undefined },
      push,
      mute: { isMuted: () => false },
      delayMs: 0,
      isNotifiable: (status: string) => status === "blocked" || status === "done",
      commanders: (host: string) => {
        asked.push(host);
        return answer();
      },
    };
    const notifier = new PeerNotifier(deps);
    /** One sweep of the member, and what each phone got by it: the phone, the pane and the kind. */
    const sweep = async (...agents: PaneWire[]) => {
      notifier.observe("box", stub<Parameters<typeof notifier.observe>[1]>({ agents, shellPanes: [], sessions: [] }));
      await Bun.sleep(0);
      for (const fn of due.splice(0)) fn();
      await Bun.sleep(0);
      return sent.splice(0).map(([phone, body]) => {
        expect(JSON.stringify(body)).not.toContain("commander");
        return [phone, body.paneId, body.titleCode];
      });
    };
    return { sweep, asked };
  }
  const of = (paneId: string, status: AgentView["status"], extra: Partial<PaneWire> = {}): PaneWire =>
    stub<PaneWire>({ paneId, workspaceId: "sp-1", workspaceLabel: "demo", tabId: "tb", agent: "pi", status, cwd: "/w", kind: "agent", ...extra });
  const boss = of("t1", "working", { agent: "dgrm" });
  const PAIRS: readonly DirectedBy[] = [{ paneId: "t1", workspaceId: "sp-1", agents: [{ paneId: "t2" }] }];

  test("each phone gets what it chose, and the mark never leaves the computer", async () => {
    const { sweep, asked } = await lead(() => Promise.resolve(PAIRS));
    expect(await sweep(boss, of("t2", "working"))).toEqual([]);
    expect(await sweep(boss, of("t2", "done"))).toEqual([["loud", "t2", "agent.done"]]);
    await sweep(boss, of("t2", "working"));
    expect(await sweep(boss, of("t2", "blocked", { blockedBy: "error" }))).toEqual([["loud", "t2", "agent.blocked"]]);
    await sweep(boss, of("t2", "working"));
    // A question is for everybody.
    expect(await sweep(boss, of("t2", "blocked"))).toEqual([["quiet", "t2", "agent.blocked"], ["loud", "t2", "agent.blocked"]]);
    expect(asked).toEqual(["box"]);
  });

  test("a member that cannot say, or whose commander stopped, has its agents push as ever", async () => {
    const everybody = [["quiet", "t2", "agent.done"], ["loud", "t2", "agent.done"]];
    const older = await lead(() => Promise.resolve(null));
    await older.sweep(boss, of("t2", "working"));
    expect(await older.sweep(boss, of("t2", "done"))).toEqual(everybody);
    const stopped = await lead(() => Promise.resolve(PAIRS));
    await stopped.sweep(boss, of("t2", "working"));
    expect(await stopped.sweep(of("t2", "done"))).toEqual(everybody);
  });
});

/** A clock the test moves, for the coordinators and the push layer alike; every timer that is due runs in order. */
class ManualClock {
  private at = Date.UTC(2026, 10, 14, 12);
  private timers: { readonly at: number; readonly fn: () => void }[] = [];
  now = (): number => this.at;
  schedule = (fn: () => void, delayMs: number): (() => void) => {
    this.timers.push({ at: this.at + delayMs, fn });
    return fn;
  };
  cancel = (fn: () => void): void => {
    this.timers = this.timers.filter((timer) => timer.fn !== fn);
  };
  async advance(ms: number): Promise<void> {
    const target = this.at + ms;
    for (;;) {
      await Bun.sleep(0);
      const due = this.timers.filter((timer) => timer.at <= target).toSorted((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.at = Math.max(this.at, due.at);
      due.fn();
    }
    this.at = target;
  }
}

describe("what two phones show of a commander's agents, after the stamp", () => {
  interface Options {
    /** The pane belongs to a crew member, whose alerts the lead raises. */
    readonly crew?: boolean;
    /** "One notification per agent". */
    readonly individual?: boolean;
    /** What both phones ask for beside the choice per commander. */
    readonly rules?: Partial<PhoneRules>;
    /** The phones are iPhones, which cannot take an alert back. */
    readonly alertOnly?: boolean;
  }
  type Status = AgentView["status"];
  const HERD = { blocked: { on: true, waitSec: 0, steadySec: 0 }, done: { on: true, waitSec: 0, steadySec: 0 } };

  /** One pane; a member's carries its session's name, as in the wide view the lead asks for. */
  const paneIn = (crew: boolean) => (paneId: string, status: Status, extra: Partial<PaneWire> = {}): AgentView =>
    stub<PaneWire>({ paneId, workspaceId: "sp-1", workspaceLabel: "demo", tabId: "tb", agent: "pi", status, cwd: "/w", kind: "agent", ...(crew ? { session: "main" } : null), ...extra });

  /** The stamped coordinators, push layer and rules, with a phone that chose nothing and one that wants the agents of `sp-1`. */
  async function phones(options: Options = {}) {
    const crew = options.crew === true;
    const pane = paneIn(crew);
    // SAFETY: the copies are the same modules with the stamps in them; what a stamp adds to a type is optional.
    const { Push: StampedPush, CLEAR_BURST_MS } = (await import(join(copy, "bridge/push.ts"))) as typeof import("../bridge/push.ts");
    // SAFETY: as above.
    const { PeerNotifier } = (await import(join(copy, "bridge/crew/notify.ts"))) as typeof import("../bridge/crew/notify.ts");
    // SAFETY: as above.
    const { CommanderNotifications } = (await import(join(copy, "bridge/dogr-commander-quiet.ts"))) as typeof import("../bridge/dogr-commander-quiet.ts");
    // SAFETY: as above.
    const { makeNotifySink } = (await import(join(copy, "bridge/notifications.ts"))) as typeof import("../bridge/notifications.ts");
    const clock = new ManualClock();
    const cfg = { ...loadConfig(), stateDir: mkdtempSync(join(state, "phones-")) };
    const store = new RulesStore(cfg);
    const chosen = { ...defaultPhoneRules(), ...HERD, ...options.rules };
    await store.set("quiet", chosen);
    await store.set("loud", { ...chosen, commanderAgents: { [crew ? "box/sp-1" : "sp-1"]: "on" } });
    const gate = new RulesGate({ store, prefs: () => ({ blocked: true, done: true }), bridgeDelayMs: 0, revision: () => Promise.resolve(undefined), sleep: () => Promise.resolve(), now: clock.now });
    /** One phone: what reached it, in order, as `kind slot`; and what is on its screen, by slot. */
    const phone = () => ({ got: new Array<string>(), screen: new Map<string, string>() });
    const quiet = phone();
    const loud = phone();
    const push = new StampedPush(cfg, (to, payload) => {
      const body: PushMessage & { readonly tags?: readonly string[] } = JSON.parse(payload);
      const tag = body.tag ?? "";
      const said = body.type === "clear" ? "clear" : `${body.titleCode ?? ""}${body.renotify === true ? "" : " (silent)"}`;
      const { got, screen } = to.endpoint === "quiet" ? quiet : loud;
      got.push(`${said} ${tag}`);
      if (body.type === "clear") for (const gone of body.tags ?? [tag]) screen.delete(gone);
      else screen.set(tag, body.titleCode ?? "");
      return Promise.resolve();
    }, { clock, clearBurstMs: CLEAR_BURST_MS, gate });
    push["_enabled"] = true;
    for (const device of ["quiet", "loud"]) {
      push["subs"].set(device, { endpoint: device, keys: { p256dh: "p", auth: "a" }, device, ...(options.alertOnly === true ? { alertOnly: true } : null) });
    }
    const mute = { isMuted: () => false };
    const isNotifiable = (status: string) => status === "blocked" || status === "done";
    const individual = () => options.individual === true;
    const read = () => Promise.resolve([{ paneId: "t1", workspaceId: "sp-1", agents: ["t2", "t3"].map((paneId) => ({ paneId })) }]);
    let look: (agents: readonly AgentView[]) => void;
    if (crew) {
      const notifier = new PeerNotifier(Object.assign({ clock, push, mute, delayMs: 0, isNotifiable, individual }, { commanders: read }));
      const sessions = [stub<PeerSnapshotBody["sessions"][number]>({ name: "main", isPrimary: true }), stub<PeerSnapshotBody["sessions"][number]>({ name: "other", isPrimary: false })];
      look = (agents) => notifier.observe("box", stub<PeerSnapshotBody>({ agents: [...agents], shellPanes: [], sessions }));
    } else {
      const herd = new CommanderNotifications({ read, push, mute, herdTag: "collie:herd", ident: {}, now: clock.now }, clock, makeNotifySink(push, mute, "collie:herd"), 0, isNotifiable, individual);
      const before = new Map<string, Status>();
      // As the state engine does it: the changes first, the poll after them, and nothing for a pane seen for the first time.
      look = (agents) => {
        for (const one of agents) {
          const from = before.get(one.paneId);
          before.set(one.paneId, one.status);
          if (from !== undefined && from !== one.status) herd.onTransition(one, from, one.status);
        }
        herd.poll(agents);
      };
    }
    /** One poll with the commander and these panes, and `ms` after it. */
    const poll = async (ms: number, ...agents: AgentView[]) => {
      look([pane("t1", "working", { agent: "dgrm" }), ...agents]);
      await clock.advance(ms);
    };
    const herdSlot = crew ? "collie:herd@box" : "collie:herd";
    /** What reached the phones since the last look. */
    const news = () => ({ quiet: quiet.got.splice(0), loud: loud.got.splice(0) });
    const shown = () => ({ quiet: [...quiet.screen], loud: [...loud.screen] });
    // The commander and one agent of before the bridge started, then the agent the tests are about.
    await poll(1500, pane("t3", "working"));
    await poll(1500, pane("t3", "working"), pane("t2", "working"));
    await clock.advance(5_000);
    await poll(1500, pane("t3", "working"), pane("t2", "working"));
    return { pane, poll, clock, push, store, news, shown, slot: (paneId: string) => `${herdSlot}:${paneId}`, herdSlot };
  }

  const FAILED = { blockedBy: "error" } as const;
  const EVERYWHERE: readonly Options[] = [{}, { individual: true }, { crew: true }, { crew: true, individual: true }];

  test("a question right after a finish stays, although the finish is taken back on the same slot", async () => {
    for (const crew of [false, true]) {
      const { pane, poll, shown, slot } = await phones({ crew, individual: true });
      await poll(100, pane("t2", "done"));
      await poll(5_000, pane("t2", "blocked"));
      const question: [string, string][] = [[slot("t2"), "agent.blocked"]];
      expect(shown()).toEqual({ quiet: question, loud: question });
      // A clear that comes later counts.
      await poll(5_000, pane("t2", "working"));
      expect(shown()).toEqual({ quiet: [], loud: [] });
    }
  });

  test("a finish right after a question stays where it is wanted, and the question goes everywhere", async () => {
    const { pane, poll, shown, slot } = await phones({ individual: true });
    await poll(100, pane("t2", "blocked"));
    await poll(5_000, pane("t2", "done"));
    expect(shown()).toEqual({ quiet: [], loud: [[slot("t2"), "agent.done"]] });
  });

  test("a question held from a phone that looks at the app is not lost to the clear before it", async () => {
    for (const alertOnly of [false, true]) {
      const { pane, poll, clock, push, news, slot } = await phones({ individual: true, alertOnly });
      await poll(100, pane("t2", "done"));
      news();
      for (const device of ["quiet", "loud"]) push.notePoll(device);
      await poll(1_000, pane("t2", "blocked"));
      expect(news()).toEqual({ quiet: [], loud: [] });
      // The phones are put away without another look.
      await clock.advance(20_000);
      const late = [`agent.blocked ${slot("t2")}`];
      expect(news()).toEqual({ quiet: late, loud: late });
    }
  });

  test("a question that follows an error without work in between arrives once, with its reminders", async () => {
    for (const options of EVERYWHERE) {
      const { pane, poll, clock, news, slot, herdSlot } = await phones({ ...options, rules: { repeat: { on: true, everyMin: 1, count: 1 } } });
      const where = options.individual === true ? slot("t2") : herdSlot;
      await poll(1_500, pane("t2", "blocked", FAILED));
      expect(news()).toEqual({ quiet: [], loud: [`agent.blocked ${slot("t2")}`] });
      for (let i = 0; i < 4; i++) await poll(1_500, pane("t2", "blocked"));
      const asked = `agent.blocked ${where}`;
      const heard = news();
      expect([heard.quiet, heard.loud.filter((one) => !one.startsWith("clear"))]).toEqual([[asked], [asked]]);
      await clock.advance(120_000);
      expect(news()).toEqual({ quiet: [asked], loud: [asked] });
      // A program that wavers between the two is no new question.
      await poll(1_500, pane("t2", "blocked", FAILED));
      await poll(1_500, pane("t2", "blocked"));
      expect(news()).toEqual({ quiet: [], loud: [] });
      // The next spell is a new one.
      await poll(1_500, pane("t2", "working"));
      await poll(1_500, pane("t2", "blocked", FAILED));
      news();
      await poll(1_500, pane("t2", "blocked"));
      expect(news().quiet).toEqual([asked]);
    }
  });

  test("an error is forgotten when its pane works again or goes away", async () => {
    for (const crew of [false, true]) {
      const { pane, poll, news, herdSlot } = await phones({ crew });
      await poll(1_500, pane("t2", "blocked", FAILED));
      await poll(1_500, pane("t2", "working"));
      news();
      await poll(1_500, pane("t2", "blocked"));
      expect(news().quiet).toEqual([`agent.blocked ${herdSlot}`]);
    }
  });

  test("an agent that was never shown costs no silent clear", async () => {
    for (const options of EVERYWHERE) {
      const { pane, poll, news } = await phones(options);
      await poll(1_500, pane("t2", "done"));
      await poll(1_500, pane("t2", "working"));
      await poll(1_500, pane("t2", "blocked", FAILED));
      await poll(1_500, pane("t2", "working"));
      const heard = news();
      expect(heard.quiet).toEqual([]);
      expect(heard.loud.filter((one) => one.startsWith("clear"))).toHaveLength(2);
    }
  });

  test("a message that was still waiting when the agent went on costs none either", async () => {
    const { pane, poll, news } = await phones({ rules: { done: { on: true, waitSec: 60, steadySec: 0 } } });
    await poll(1_500, pane("t2", "done"));
    await poll(120_000, pane("t2", "working"));
    expect(news()).toEqual({ quiet: [], loud: [] });
  });

  test("an agent of before the bridge started may still be on the phone, so its clear is sent", async () => {
    for (const options of EVERYWHERE) {
      const { pane, poll, news, slot } = await phones(options);
      await poll(1_500, pane("t3", "done"));
      await poll(1_500, pane("t3", "working"));
      expect(news().quiet).toEqual([`clear ${slot("t3")}`]);
      // Now it is known.
      await poll(1_500, pane("t3", "done"));
      await poll(1_500, pane("t3", "working"));
      expect(news().quiet).toEqual([]);
    }
  });

  test("only the panes of a member's first session are left to its commander", async () => {
    const { pane, poll, news, herdSlot } = await phones({ crew: true });
    const other = { session: "other" };
    await poll(1_500, pane("t2", "working"), pane("t9", "working", other));
    // The same id as an agent of the commander, in another session.
    await poll(1_500, pane("t2", "working", other));
    await poll(1_500, pane("t2", "done", other));
    expect(news().quiet).toEqual([`agent.done ${herdSlot}`]);
  });
});

describe("the route, after the stamp", () => {
  let base = "";
  let token = "";
  let stop: () => void = () => undefined;
  /** What was sent on to the crew member. */
  const forwarded: string[] = [];
  /** How often the session's core was asked. */
  let asked = 0;
  /** The lines of the audit. */
  const audited: string[] = [];
  /** The address of the same server where only the device `phone` may write. */
  let strict = "";
  /** What that server does with a request of its lead. */
  let fromLead: (req: Request, url: URL) => Promise<Response> = () => Promise.reject(new Error("no crew surface"));

  beforeAll(async () => {
    // SAFETY: both copies are the same modules with the stamps in them, which change no exported type.
    const { startServer } = (await import(join(copy, "bridge/server.ts"))) as typeof import("../bridge/server.ts");
    // SAFETY: as above.
    const { CrewLead } = (await import(join(copy, "bridge/crew/lead.ts"))) as typeof import("../bridge/crew/lead.ts");
    const cfg = { ...loadConfig({ HOME: state, COLLIE_STATE_DIR: state }), host: "127.0.0.1", port: 0 };
    const herdr = {
      listSessions: () => Promise.resolve(muxOk([])),
      dogrWorkspaceCall: (): Promise<JsonValue> => {
        asked++;
        return Promise.resolve({ version: 0, value: null });
      },
    };
    const parts = (): SessionParts => ({
      herdr: stub<SessionParts["herdr"]>(herdr),
      engine: stub<SessionParts["engine"]>({ current: () => ({ agents: [], shellPanes: [], workspaces: [], tabs: [], bridge: "connected" }), noteAttention: () => undefined, stop: () => undefined }),
      poker: stub<SessionParts["poker"]>({ stop: () => undefined }),
      notifications: stub<SessionParts["notifications"]>({ clearAll: () => undefined, applyPrefs: () => undefined }),
    });
    const crewLead = new CrewLead({
      log: () => undefined,
      registry: new CrewRegistry({ sessions: { get: () => undefined }, self: "desk", members: () => [member({ memberId: "laptop" })] }),
      snapshot: () => Promise.resolve({ ok: true, value: { sessions: [], agents: [], shellPanes: [] }, status: 200, member: null, receivedAt: Date.now(), date: null }),
      proxy: (_link, route, _params, init) => {
        forwarded.push(`${init.method ?? "GET"} ${route}`);
        return Promise.resolve({ ok: true, value: Response.json(route === "dogr/commanders" ? { commanders: ["the member's own"] } : { closed: [] }), status: 200, member: "laptop", receivedAt: Date.now(), date: null });
      },
      self: { id: "desk", name: "desk" },
      maxUploadBytes: 1024,
    });
    await crewLead.sweep();
    const pairing = new PairingStore(filePairingIo(state));
    token = (await pairing.enrolApproved("phone")).token;
    const options: Parameters<typeof startServer>[0] = {
      cfg,
      registry: new SessionRegistry({ configRoot: state, primarySocketPath: join(state, "herdr.sock"), factory: parts, multiSession: false }),
      push: new Push(cfg),
      snooze: new Snooze(cfg),
      notifyPrefs: new NotifyPrefsStore(cfg),
      updateMonitor: stub<UpdateMonitor>({}),
      version: "1.0.0",
      audit: new AuditLog((line) => void audited.push(line)),
      activity: new ActivityLedger(cfg),
      crew: { mode: "lead", peerServesBrowser: false, conflict: null, trickReads: false },
      notifyRules: new RulesStore(cfg),
      // A crew surface that takes no request itself: with one the server reads `?host=`.
      crewRouter: () => () => Promise.resolve(null),
      crewLead,
      pairing,
    };
    const server = startServer(options);
    const guarded = startServer({
      ...options,
      cfg: { ...cfg, deviceHeader: "x-device", deviceAllowlist: ["phone"] },
      crewRouter: ({ dispatch }) => {
        if (dispatch !== undefined) fromLead = (req, url) => dispatch(req, url, "desk");
        return () => Promise.resolve(null);
      },
    });
    strict = `http://127.0.0.1:${String(guarded.port)}/api/dogr/commander/ask?pane=t1`;
    base = `http://127.0.0.1:${String(server.port)}/api/dogr/commanders`;
    stop = () => {
      void server.stop(true);
      void guarded.stop(true);
    };
  });

  afterAll(() => stop());

  /** One request; without `as` it carries no token. */
  const ask = (query: string, method = "GET", as: string | null = token): Promise<Response> =>
    fetch(`${base}${query}`, { method, headers: as === null ? {} : { authorization: `Bearer ${as}` } });

  test("answers a paired phone from the session's own core", async () => {
    const response = await ask("");
    expect([response.status, await response.json()]).toEqual([200, { commanders: [] }]);
    expect(asked).toBe(1);
  });

  test("an upload of rules is answered with what is stored", async () => {
    const url = base.replace("/dogr/commanders", "/notifications/rules");
    const { commanderAgents: _unsaid, ...older } = defaultPhoneRules();
    /** The choice per commander in the answer to an upload, and in the answer to a read after it. */
    const put = async (rules: RulesUpload) => {
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const uploaded = await fetch(url, { method: "PUT", headers, body: JSON.stringify(rules) });
      const read = await fetch(url, { headers });
      return [(await uploaded.json()).rules.commanderAgents, (await read.json()).rules.commanderAgents];
    };
    expect(await put(older)).toEqual([{}, {}]);
    expect(await put({ ...older, commanderAgents: { "sp-1": "on" } })).toEqual([{ "sp-1": "on" }, { "sp-1": "on" }]);
    // An app that does not know the field leaves the choice as it is, and hears it.
    expect(await put(older)).toEqual([{ "sp-1": "on" }, { "sp-1": "on" }]);
    expect(await put({ ...older, commanderAgents: {} })).toEqual([{}, {}]);
  });

  test("asks no core for a request that has no token or is no GET", async () => {
    const before = asked;
    expect((await ask("", "GET", null)).status).toBe(403);
    for (const method of ["POST", "PUT", "DELETE"]) expect((await ask("", method)).status).toBeGreaterThanOrEqual(400);
    expect(asked).toBe(before);
  });

  test("a GET crosses the crew link to the member, and nothing else does", async () => {
    const before = asked;
    const response = await ask("?host=laptop");
    expect([response.status, await response.json()]).toEqual([200, { commanders: ["the member's own"] }]);
    expect(forwarded).toEqual(["GET dogr/commanders"]);
    for (const method of ["POST", "PUT", "DELETE"]) expect((await ask("?host=laptop", method)).status).toBeGreaterThanOrEqual(400);
    expect(forwarded).toHaveLength(1);
    expect(asked).toBe(before);
  });

  test("a commander's question is read through the same gate and link", async () => {
    const question = (query: string, as: string | null = token) =>
      fetch(`${base.replace("/commanders", "/commander/ask")}${query}`, { headers: as === null ? {} : { authorization: `Bearer ${as}` } });
    const before = asked;
    expect((await question("?pane=t1", null)).status).toBe(403);
    expect(asked).toBe(before);
    // The scripted core has no commander.
    const response = await question("?pane=t1");
    expect([response.status, await response.json(), asked]).toEqual([404, { code: "no_commander" }, before + 1]);
    expect((await question("")).status).toBe(400);
    expect((await question("?pane=t1&host=laptop")).status).toBe(200);
    expect(forwarded.splice(1)).toEqual(["GET dogr/commander/ask"]);
    expect(asked).toBe(before + 1);
  });

  /** A body that is right; the scripted core has no commander, so nothing is written anywhere. */
  const REPLY = JSON.stringify({ request: "00000000-0000-4000-9000-000000000001", ask: "made-up", button: 0 });

  test("an answer needs the gate of a write, on this computer and for a member's lead", async () => {
    const url = `${base.replace("/commanders", "/commander/ask")}?pane=t1`;
    const post = (to: string, headers: Record<string, string>) => fetch(to, { method: "POST", headers, body: REPLY });
    const paired = { authorization: `Bearer ${token}` };
    const before = asked;
    expect((await post(url, {})).status).toBe(403);
    // A device that may only read gets the question, and no answer through.
    expect((await post(strict, { ...paired, "x-device": "tablet" })).status).toBe(403);
    expect(asked).toBe(before);
    expect((await fetch(strict, { headers: { ...paired, "x-device": "tablet" } })).status).toBe(404);
    for (const [to, headers] of [[url, paired], [strict, { ...paired, "x-device": "phone" }]] as const) {
      const response = await post(to, headers);
      expect([response.status, await response.json()]).toEqual([404, { code: "no_commander" }]);
    }
    expect(asked).toBe(before + 3);
    // The same on a member, which has its own list of devices.
    const asLead = (method: string, device: string) =>
      fromLead(new Request(strict, { method, headers: { "x-crew-device": device }, body: method === "POST" ? REPLY : null }), new URL(strict));
    expect([(await asLead("POST", "tablet")).status, asked]).toEqual([403, before + 3]);
    expect([(await asLead("GET", "tablet")).status, (await asLead("POST", "phone")).status, asked]).toEqual([404, 404, before + 5]);
  });

  test("an answer crosses the crew link as a write, and the lead notes it with its pane", async () => {
    const url = `${base.replace("/commanders", "/commander/ask")}?pane=t1&host=laptop`;
    const headers = { authorization: `Bearer ${token}` };
    const before = asked;
    audited.length = 0;
    const kept = forwarded.length;
    expect((await fetch(url, { method: "POST", headers, body: REPLY })).status).toBe(200);
    expect(forwarded.slice(kept)).toEqual(["POST dogr/commander/ask"]);
    expect(audited).toHaveLength(1);
    expect(JSON.parse(audited[0] ?? "")).toMatchObject({ action: "commander.answer", host: "laptop", paneId: "t1", device: "phone", detail: { forwarded: "http 200" } });
    expect(audited[0]).not.toContain("made-up");
    // A look at the question is not noted, and nothing else crosses.
    expect((await fetch(url, { headers })).status).toBe(200);
    for (const method of ["PUT", "DELETE", "PATCH"]) expect((await fetch(url, { method, headers })).status).toBeGreaterThanOrEqual(400);
    expect(forwarded.splice(kept)).toEqual(["POST dogr/commander/ask", "GET dogr/commander/ask"]);
    expect([audited.length, asked]).toEqual([1, before]);
  });

  test("an answer to a member that is out of reach is refused before the dial, with its pane in the lead's note", async () => {
    // SAFETY: as above.
    const { forwardToPeer } = (await import(join(copy, "bridge/crew/forward.ts"))) as typeof import("../bridge/crew/forward.ts");
    type Deps = Parameters<typeof forwardToPeer>[2];
    const entries: Parameters<NonNullable<Deps["audit"]>>[0][] = [];
    const url = new URL("http://made.up/api/dogr/commander/ask?pane=t1&host=laptop");
    const deps = stub<Deps>({ link: stub<Deps["link"]>({ memberId: "laptop" }), state: stub<Deps["state"]>({ memberId: "laptop", health: "unreachable", lastSeenAt: null }), audit: (entry) => void entries.push(entry) });
    const response = await forwardToPeer(new Request(url, { method: "POST", body: REPLY }), url, deps);
    expect([response.status, entries]).toEqual([503, [{ action: "commander.answer", host: "laptop", outcome: "refused", reason: "member_unreachable", by: "lead", paneId: "t1" }]]);
  });

  test("an empty pane is left out of the lead's note", async () => {
    const url = `${base.replace("/commanders", "/commander/ask")}?pane=&host=laptop`;
    audited.length = 0;
    const kept = forwarded.length;
    await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: REPLY });
    forwarded.splice(kept);
    expect(audited).toHaveLength(1);
    expect(JSON.parse(audited[0] ?? "")).not.toHaveProperty("paneId", "");
  });

  test("a lead that masks sends no secret of a member's commander on", async () => {
    // SAFETY: as above.
    const { forwardToPeer } = (await import(join(copy, "bridge/crew/forward.ts"))) as typeof import("../bridge/crew/forward.ts");
    // SAFETY: as above.
    const { maskForwardedAnswer } = (await import(join(copy, "bridge/crew/mask.ts"))) as typeof import("../bridge/crew/mask.ts");
    type Deps = Parameters<typeof forwardToPeer>[2];
    // Built at run time, so that nothing that looks like a key is in this file.
    const key = `sk-test-placeholder-${"0".repeat(40)}`;
    /** What a client gets through the lead when the member answers with this. */
    const through = async (route: string, method: string, body: JsonValue, mask: Deps["mask"]) => {
      const url = new URL(`http://made.up/api/dogr/${route}?pane=t1&host=laptop`);
      const deps = stub<Deps>({
        link: { memberId: "laptop", address: "laptop.example:8787" },
        state: stub<Deps["state"]>({ memberId: "laptop", health: "reachable", lastSeenAt: 1 }),
        maxUploadBytes: 1024,
        transport: () => Promise.resolve({ ok: true, value: Response.json(body), status: 200, member: "laptop", receivedAt: 1, date: null }),
        mask,
      });
      const response = await forwardToPeer(new Request(url, method === "POST" ? { method, body: REPLY } : { method }), url, deps);
      return [response.status, await response.text()] as const;
    };
    const list = { commanders: [{ paneId: "t1", workspaceId: "w1", reportsState: true, features: ["agents"], agents: [{ paneId: "t2", role: `coder ${key}`, taskId: key }] }] };
    const question = { paneId: "t1", closed: [], ask: { id: "a1", kind: "card", title: `Use ${key}?`, message: key, buttons: [{ label: key, phone: true }] } };
    for (const [route, body] of [["commanders", list], ["commander/ask", question]] as const) {
      const [status, text] = await through(route, "GET", body, maskForwardedAnswer);
      expect([status, text.includes(key), text.includes("t1")]).toEqual([200, false, true]);
      expect((await through(route, "GET", { other: key }, maskForwardedAnswer))[0]).toBe(502);
      // A lead that does not mask changes nothing.
      expect(await through(route, "GET", body, undefined)).toEqual([200, JSON.stringify(body)]);
    }
    // What became of an answer is not read.
    expect(await through("commander/ask", "POST", { outcome: "taken" }, maskForwardedAnswer)).toEqual([200, '{"outcome":"taken"}']);
  });

  test("the member takes the route for a GET alone, as a read", async () => {
    // SAFETY: as above.
    const { apiPathFor, budgetOf, crewRouteFor, forwardKind } = (await import(join(copy, "bridge/crew/forward.ts"))) as typeof import("../bridge/crew/forward.ts");
    expect(apiPathFor("dogr/commanders", "GET")).toBe("/api/dogr/commanders");
    for (const method of ["POST", "PUT", "DELETE", undefined]) {
      expect(apiPathFor("dogr/commanders", method)).toBeNull();
      expect(crewRouteFor("/api/dogr/commanders", method)).toBeNull();
    }
    expect(forwardKind("dogr/commanders", "GET")).toBe("read");
    expect(budgetOf("read", "dogr/commanders")).toBeUndefined();
    expect([apiPathFor("dogr/commander/ask", "GET"), forwardKind("dogr/commander/ask", "GET")]).toEqual(["/api/dogr/commander/ask", "read"]);
    // An answer has the time of a write; no other method crosses.
    expect([apiPathFor("dogr/commander/ask", "POST"), forwardKind("dogr/commander/ask", "POST")]).toEqual(["/api/dogr/commander/ask", "write"]);
    expect(budgetOf("write", "dogr/commander/ask")).toBe(WRITE_BUDGET_MS);
    for (const method of ["PUT", "DELETE", "HEAD", undefined]) expect(apiPathFor("dogr/commander/ask", method)).toBeNull();
    // The other Dogr routes stay on the machine that answers the phone.
    for (const route of ["dogr/workspaces", "dogr/worktrees", "dogr/commanders/x", "dogr/commander", "dogr/commander/ask/x"]) expect(apiPathFor(route, "GET")).toBeNull();
  });
});

describe("a commander's conversation, after the stamp", () => {
  const PANE = "w1:p1";
  /** Where the commander writes; its folder has the form dgrm gives it. */
  let place = "";
  let session = "";
  let phone = "";
  let program = "";
  /** The stamped server, and the one of this checkout without any stamp. */
  let base = "";
  let plain = "";
  let stop: () => void = () => undefined;
  /** The first server seen from two leads that have it as the member `laptop`: a stamped one, and one of before the mark. */
  let lead = "";
  let olderLead = "";
  /** The stamped lead by its local door. */
  let throughDoor: (path: string, init?: RequestInit) => Promise<Response> = () => Promise.reject(new Error("no door"));
  /** One client token of every kind, by its name. */
  const programs: Record<string, string> = {};
  /** What reached the member over the crew link. */
  const crossed: string[] = [];
  /** What the core says of the claims; a restart takes them away. */
  let claimed = true;
  const panes: AgentView[] = [];
  /** The common journals, with pi reading the very folder of the commander. */
  const journals = () => ({ pi: piJournal([join(place, "conversations")]) });
  const view = (paneId: string, agent: string, more: Partial<AgentView> = {}): AgentView => ({
    paneId, workspaceId: "sp-1", workspaceLabel: "shop", workspaceNumber: 1, tabId: "tb-1", tabLabel: "1", agent, status: "blocked", cwd: "/work/shop", focused: false, ...more,
  });
  /** Names the conversation, as dgrm does. */
  const remember = (path: string): void => {
    writeFileSync(join(place, "conversation.json"), JSON.stringify({ schema: CONVERSATION_SCHEMA, session: path }), { mode: 0o600 });
  };
  /** Writes a conversation of one line beside the first one. */
  const oneLine = (name: string, fields: JsonObject): string => {
    const path = join(place, "conversations", name);
    writeFileSync(path, `${JSON.stringify({ id: "m1", parentId: null, timestamp: "2026-12-27T10:00:00.000Z", ...fields })}\n`);
    return path;
  };

  beforeAll(async () => {
    // SAFETY: both copies are the same modules with the stamps in them, which change no exported type.
    const { startServer } = (await import(join(copy, "bridge/server.ts"))) as typeof import("../bridge/server.ts");
    const home = realpathSync(mkdtempSync(join(state, "talk-")));
    place = join(home, "dogr-pi-commander", "0123456789abcdef");
    mkdirSync(join(place, "conversations"), { recursive: true, mode: 0o700 });
    session = join(place, "conversations", "one.jsonl");
    cpSync(join(ROOT, "bridge/fixtures/dogr-commander/conversation.jsonl"), session);
    remember(session);
    // Both name the same file as their session. Only the first runs dgrm; the second is an ordinary pi.
    panes.push(view(PANE, "dgrm", { agentSession: { kind: "path", value: session } }), view("w1:p2", "pi", { agentSession: { kind: "path", value: session } }));
    const terminal = {
      address: PANE, name: "shop", state: "live", cwd: "/work/shop", title: "", labels: { "herdr.space": "sp-1", "herdr.tab": "tb-1", where: "shop / 1" },
      status: { app: "dgrm", state: "blocked" }, foreground: { name: "node", cwd: "/work/shop", argv: ["node", "/opt/bin/dgrm"] },
    };
    const herdr = {
      capabilities: declareCapabilities({ supports: ["typeText", "sendKeys"], topologyLatency: { kind: "push" } }),
      listSessions: () => Promise.resolve(muxOk([])),
      dogrWorkspaceCall: (method: string): Promise<JsonValue> => {
        const spaces = claimed ? { "sp-1": { terminal: PANE, folder: place, token: "made-up" } } : {};
        return Promise.resolve(method === "doc.get" ? { version: 1, value: { schema: CLAIMS_SCHEMA, spaces } } : { terminals: [terminal] });
      },
    };
    const parts = (): SessionParts => ({
      herdr: stub<SessionParts["herdr"]>(herdr),
      engine: stub<SessionParts["engine"]>({ current: () => ({ agents: panes, shellPanes: [], workspaces: [], tabs: [], bridge: "connected" }), noteAttention: () => undefined, stop: () => undefined }),
      poker: stub<SessionParts["poker"]>({ stop: () => undefined }),
      notifications: stub<SessionParts["notifications"]>({ clearAll: () => undefined, applyPrefs: () => undefined }),
    });
    const cfg = { ...loadConfig({ HOME: home, COLLIE_STATE_DIR: home }), host: "127.0.0.1", port: 0, redact: true };
    const pairing = new PairingStore(filePairingIo(home));
    phone = (await pairing.enrolApproved("phone")).token;
    let tokens = EMPTY_CLIENT_TOKENS;
    for (const kind of [{ name: "reader", level: "read" }, { name: "sender", level: "send" }, { name: "controller", level: "control" }, { name: "owner", level: "read", owner: true }] as const) {
      const minted = mintClientToken(tokens, { ...kind, now: Date.now(), lifetimeMs: 86_400_000 });
      if (!minted.ok) throw new Error(minted.reason);
      tokens = minted.file;
      programs[kind.name] = minted.token;
    }
    writeClientTokensFile(home, tokens);
    program = programs.reader ?? "";
    const registry = new SessionRegistry({ configRoot: home, primarySocketPath: join(home, "herdr.sock"), factory: parts, multiSession: false });
    const muxSession = registry.all()[0]?.name ?? "";
    const known = world();
    known.panes = panes.map((pane) => ({ muxSession, pane }));
    known.instances = new Map(panes.map(({ paneId }) => [keyOf(muxSession, paneId), "k3f9"]));
    const options: Parameters<typeof startServer>[0] = {
      cfg,
      registry,
      push: new Push(cfg),
      snooze: new Snooze(cfg),
      notifyPrefs: new NotifyPrefsStore(cfg),
      updateMonitor: stub<UpdateMonitor>({}),
      version: "1.0.0",
      audit: new AuditLog(() => undefined),
      activity: new ActivityLedger(cfg),
      crew: { mode: "solo", peerServesBrowser: false, conflict: null, trickReads: false },
      pairing,
      clients: new ClientTokenStore(fileClientTokensIo(home)),
      apiWorld: depsOf(known),
      journals: journals(),
    };
    let fromLead: (req: Request, url: URL) => Promise<Response> = () => Promise.reject(new Error("no crew surface"));
    const server = startServer({
      ...options,
      crewRouter: ({ dispatch }) => {
        if (dispatch !== undefined) fromLead = (req, url) => dispatch(req, url, "desk");
        return () => Promise.resolve(null);
      },
    });
    const unstamped = startUpstream({ ...options, journals: journals() });
    // The crew link is a real hop, so that nothing of the lead's own request is known behind it but what it sends.
    const link = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url);
        crossed.push(`${req.method} ${url.pathname}`);
        return fromLead(req, url);
      },
    });
    /** A lead with the member `laptop` behind that link. */
    const leadOf = async (Lead: typeof UpstreamLead): Promise<UpstreamLead> => {
      const made = new Lead({
        log: () => undefined,
        registry: new CrewRegistry({ sessions: { get: () => undefined }, self: "desk", members: () => [member({ memberId: "laptop" })] }),
        snapshot: () => Promise.resolve({ ok: true, value: { sessions: [], agents: [], shellPanes: [] }, status: 200, member: null, receivedAt: Date.now(), date: null }),
        proxy: async (_link, route, params, init) => {
          const url = new URL(`http://127.0.0.1:${String(link.port)}/api/${route}`);
          for (const [name, value] of Object.entries(params ?? {})) if (value !== undefined) url.searchParams.set(name, String(value));
          const value = await fetch(url, { method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body ?? null });
          return { ok: true, value, status: value.status, member: "laptop", receivedAt: Date.now(), date: null };
        },
        self: { id: "desk", name: "desk" },
        maxUploadBytes: 1024,
      });
      await made.sweep();
      return made;
    };
    // SAFETY: as above.
    const stampedLead = (await import(join(copy, "bridge/crew/lead.ts"))) as typeof import("../bridge/crew/lead.ts");
    // SAFETY: as above.
    const { markDoor, runAsDoor } = (await import(join(copy, "bridge/door/mark.ts"))) as typeof import("../bridge/door/mark.ts");
    const asLead = { ...options, crew: { ...options.crew, mode: "lead" as const }, crewRouter: () => () => Promise.resolve(null) };
    const leading = startServer({
      ...asLead,
      crewLead: await leadOf(stampedLead.CrewLead),
      door: {
        instance: "made-up",
        ready: (handler) => {
          throughDoor = async (path, init) => {
            const caller = { label: "made up", pid: 1, uid: 1, startTime: 1, exe: null, argv0: null };
            const req = new Request(`http://door${path}`, init);
            markDoor(req, caller);
            return runAsDoor(caller, () => handler(req));
          };
        },
      },
    });
    const older = startUpstream({ ...asLead, crewLead: await leadOf(UpstreamLead) });
    base = `http://127.0.0.1:${String(server.port)}`;
    plain = `http://127.0.0.1:${String(unstamped.port)}`;
    lead = `http://127.0.0.1:${String(leading.port)}`;
    olderLead = `http://127.0.0.1:${String(older.port)}`;
    stop = () => {
      for (const one of [server, unstamped, link, leading, older]) void one.stop(true);
    };
  });

  afterAll(() => stop());

  /** One Chat request. */
  const chat = (query = "", { to = base, pane = PANE, as = phone, tag = "none" } = {}): Promise<Response> =>
    fetch(`${to}/api/pane/${encodeURIComponent(pane)}/chat${query}`, { headers: { authorization: `Bearer ${as}`, "if-none-match": tag } });
  /** What `read_session` says to a program. */
  const readSession = async (pane: string): Promise<string> => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_session", arguments: { session: idOf(MACHINE, pane, "k3f9") } } });
    const headers = { authorization: `Bearer ${program}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
    return (await fetch(`${base}/api/mcp`, { method: "POST", headers, body })).text();
  };

  test("the phone gets it, once and then only when it changed", async () => {
    const response = await chat("?limit=100");
    const text = await response.text();
    expect([response.status, JSON.parse(text)]).toMatchObject([200, { paneId: PANE, available: true }]);
    for (const kind of ["dispatch", "news", "ask", "answer", "step", "failed", "stopped"]) expect(text).toContain(`"dogr":{"kind":"${kind}"`);
    const again = await chat("?limit=100", { tag: response.headers.get("etag") ?? "none" });
    expect([again.status, await again.text()]).toEqual([304, ""]);
  });

  test("older turns come page by page, without a gap", async () => {
    // The made-up conversation thirty times in a row, every round with ids of its own.
    const rows = readFileSync(session, "utf8").trim().split("\n");
    let parentId: JsonValue = null;
    const lines = Array.from({ length: 30 }, (_none, round) =>
      rows.map((line) => {
        const row: JsonObject = JSON.parse(line.replaceAll("call_", `call_${String(round)}_`));
        if (row.type === "session") return round === 0 ? line : "";
        const id = `${String(round)}-${String(row.id)}`;
        const next = JSON.stringify({ ...row, id, parentId });
        parentId = id;
        return next;
      }),
    ).flat().filter((line) => line !== "");
    const long = join(place, "conversations", "long.jsonl");
    writeFileSync(long, `${lines.join("\n")}\n`);
    remember(long);
    const whole = parseCommanderTranscript(lines.join("\n")).filter(({ abandoned }) => abandoned !== true);
    type Turn = { readonly uuid: string; readonly seq: number; readonly parts: JsonValue };
    let page = await (await chat("?limit=20")).json();
    const got: Turn[] = [...page.upserts];
    let older = 0;
    // A first page can begin above the oldest turn the window holds, as a client sees by `oldest`.
    let more = page.hasOlder === true || (got[0]?.seq ?? 0) > page.oldest;
    while (more && older < 100) {
      page = await (await chat(`?limit=20&before=${String(got[0]?.seq)}:${encodeURIComponent(got[0]?.uuid ?? "")}`)).json();
      expect(page.page).toBe("older");
      got.unshift(...page.upserts);
      older++;
      more = page.hasOlder;
    }
    remember(session);
    expect(older).toBeGreaterThan(3);
    expect(got.map(({ uuid }) => uuid)).toEqual(whole.map(({ uuid }) => uuid));
    // The cards of an older page are whole as well.
    expect(JSON.stringify(got.map(({ parts }) => parts))).toBe(JSON.stringify(whole.map(({ parts }) => parts)));
  });

  test("its text is masked, here and once more by a lead", async () => {
    // Built at run time, so that nothing that looks like a key is in this file.
    const key = `sk-test-placeholder-${"0".repeat(40)}`;
    remember(oneLine("masked.jsonl", { type: "custom_message", customType: "agent-news", display: true, content: "x", details: { task: "c1", role: "coder", title: key, state: "report", outcome: "done" } }));
    const text = await (await chat()).text();
    remember(session);
    expect([text.includes(key), text.includes('"dogr":{"kind":"news"')]).toEqual([false, true]);
    // A member that masks nothing: the lead's own mask reaches into the card, and the card stays whole.
    // SAFETY: as above.
    const { maskForwardedAnswer } = (await import(join(copy, "bridge/crew/mask.ts"))) as typeof import("../bridge/crew/mask.ts");
    const raw = JSON.stringify({ ...JSON.parse(text), upserts: [{ uuid: "n1", ts: null, role: "note", parts: [{ kind: "text", text: key, dogr: { kind: "news", task: "c1", sense: "good", title: key } }] }] });
    const sent = maskForwardedAnswer("chat", raw) ?? "";
    expect([sent.includes(key), sent.includes('"sense":"good"')]).toEqual([false, true]);
    // An answer behind a picture, by this computer and by the lead alone.
    const content = [{ type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: `My answer:\nWhich key?\n   → ${key}` }];
    const pictured = oneLine("pictured.jsonl", { type: "message", message: { role: "user", content } });
    remember(pictured);
    const own = await (await chat()).text();
    remember(session);
    const unmasked = JSON.stringify({ ...JSON.parse(own), upserts: parseCommanderTranscript(readFileSync(pictured, "utf8")) });
    expect(unmasked).toContain(key);
    for (const one of [own, maskForwardedAnswer("chat", unmasked) ?? ""]) {
      expect([one.includes(key), one.includes('"kind":"image"'), one.includes('"dogr":{"kind":"answer"')]).toEqual([false, true, true]);
    }
  });

  test("other programs do not get at it: not read_session, not a client token", async () => {
    // An ordinary pi with the same file shows that the way itself works.
    expect(await readSession("w1:p2")).toContain("The search is there.");
    const answer = await readSession(PANE);
    expect(answer).toContain("Collie has no chat to read for this session");
    expect(answer).not.toContain("search");
    expect(await (await chat("", { as: program })).json()).toEqual({ paneId: PANE, available: false, reason: "no-session" });
  });

  test("through a lead only a person reads it", async () => {
    const none = { paneId: PANE, available: false, reason: "no-session" };
    const path = `/api/pane/${encodeURIComponent(PANE)}/chat`;
    const kept = crossed.length;
    const response = await chat("?host=laptop&limit=100", { to: lead });
    const text = await response.text();
    expect([response.status, text.includes('"dogr":{"kind":"dispatch"')]).toEqual([200, true]);
    // What a caller writes itself changes nothing, on the lead and on the computer of the commander.
    const forged = { "x-dogr-person": "1", "x-collie-lead-row": "1" };
    for (const [name, token] of Object.entries(programs)) {
      for (const headers of [{}, forged]) {
        for (const to of [`${lead}${path}?host=laptop`, `${lead}${path}`, `${base}${path}`]) {
          expect([name, to, await (await fetch(to, { headers: { ...headers, authorization: `Bearer ${token}` } })).json()]).toEqual([name, to, none]);
        }
      }
    }
    for (const query of ["", "?host=laptop"]) for (const headers of [{}, forged]) expect(await (await throughDoor(`${path}${query}`, { headers })).json()).toEqual(none);
    // A lead that does not say who asks: the phone's own header does not help it either.
    expect(await (await chat("?host=laptop", { to: olderLead })).json()).toEqual(none);
    expect(await (await fetch(`${olderLead}${path}?host=laptop`, { headers: { ...forged, authorization: `Bearer ${phone}` } })).json()).toEqual(none);
    // All of these did reach the member, which is what refused them.
    expect(crossed.slice(kept)).toEqual(Array.from({ length: 1 + 8 + 2 + 2 }, () => `GET ${path}`));
  });

  test("no program reads a question or answers it, here or through a lead", async () => {
    const REPLY = JSON.stringify({ request: "00000000-0000-4000-9000-000000000001", ask: "made-up", button: 0 });
    const path = `/api/dogr/commander/ask?pane=${encodeURIComponent(PANE)}`;
    const kept = crossed.length;
    for (const method of ["GET", "POST"]) {
      const body = method === "POST" ? REPLY : null;
      for (const query of [path, `${path}&host=laptop`]) {
        for (const [name, token] of Object.entries(programs)) {
          expect([name, method, query, (await fetch(`${lead}${query}`, { method, body, headers: { authorization: `Bearer ${token}` } })).status]).toEqual([name, method, query, 403]);
        }
        const door = await throughDoor(query, { method, body });
        expect([door.status, await door.text()]).toEqual([404, "not found"]);
      }
    }
    expect(crossed.slice(kept)).toEqual([]);
    // The same requests of the phone get as far as the commander, which has nothing open.
    for (const method of ["GET", "POST"]) {
      const answer = await fetch(`${lead}${path}&host=laptop`, { method, body: method === "POST" ? REPLY : null, headers: { authorization: `Bearer ${phone}` } });
      expect([method, answer.status, await answer.json()]).toEqual([method, 404, { code: "no_ask" }]);
    }
    expect(crossed.slice(kept)).toEqual(["GET /api/dogr/commander/ask", "POST /api/dogr/commander/ask"]);
  });

  test("a push does not get at it", async () => {
    // SAFETY: as above.
    const { WaitingWords } = (await import(join(copy, "bridge/waiting-words.ts"))) as typeof import("../bridge/waiting-words.ts");
    // SAFETY: as above.
    const { buildJournalRegistry } = (await import(join(copy, "bridge/journal/registry.ts"))) as typeof import("../bridge/journal/registry.ts");
    const cfg = loadConfig({ HOME: state, COLLIE_STATE_DIR: state, COLLIE_PI_ROOT: join(place, "conversations") });
    const words = new WaitingWords(buildJournalRegistry(cfg.journalRoots, cfg.modelCatalogs));
    // A call that is still open is what a waiting pane is announced with; an ordinary pi has these words.
    const value = oneLine("open.jsonl", { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "git_push", arguments: { why: "made-up reason" } }] } });
    await words.refresh([view(PANE, "dgrm", { agentSession: { kind: "path", value } }), view("w1:p2", "pi", { agentSession: { kind: "path", value } })]);
    expect(words.get(PANE)).toBeUndefined();
    expect(words.get("w1:p2")?.title).toContain("git_push");
  });

  test("another agent gets exactly what it got before", async () => {
    for (const query of ["", "?limit=5", "?limit=100"]) {
      const [ours, theirs] = [await chat(query, { pane: "w1:p2" }), await chat(query, { pane: "w1:p2", to: plain })];
      expect([ours.status, theirs.status]).toEqual([200, 200]);
      // Each server numbers its windows from its own clock and names sessions by its own salt; every other byte is the same.
      const [text, other] = [await ours.text(), await theirs.text()].map((one) => one.replace(/"gen":\d+,"session":"[^"]+"/u, ""));
      expect(text).toBe(other);
      expect(text).not.toContain('"dogr"');
    }
  });

  test("/new, a file not written yet, a session elsewhere and a restart", async () => {
    // pi names the file at once and writes it with the first answer.
    remember(join(place, "conversations", "2026-12-27T11-00-00-000Z_01a2b83b-71c5-7606-81ae-cb77dc726a05.jsonl"));
    expect(await (await chat()).json()).toMatchObject({ available: true, upserts: [] });
    remember(oneLine("second.jsonl", { type: "message", message: { role: "user", content: "Something else" } }));
    expect(await (await chat()).json()).toMatchObject({ upserts: [{ role: "user", parts: [{ text: "Something else" }] }] });
    remember("/work/elsewhere.jsonl");
    expect(await (await chat()).json()).toEqual({ paneId: PANE, available: false, reason: "no-session" });
    remember(session);
    expect(await (await chat()).json()).toMatchObject({ available: true });
    // The claim is remembered for five seconds, then the restart shows.
    claimed = false;
    await Bun.sleep(5100);
    const gone = await chat();
    claimed = true;
    expect([gone.status, await gone.json()]).toEqual([502, { code: "unavailable" }]);
  }, 10_000);
});

describe("starting a commander, after the stamp", () => {
  test("muxConfigBody publishes dogrCommander only when transport and capabilities are present, and crew hello keeps it", async () => {
    // SAFETY: the stamped copy keeps the same exported types.
    const { muxConfigBody, isTopologyWrite } = (await import(join(copy, "bridge/server.ts"))) as typeof import("../bridge/server.ts");
    const supports = declareCapabilities({ supports: ["paneGrid", "typeText", "sendKeys", "createTab"], topologyLatency: { kind: "push" } });
    const rpc = { dogrWorkspaceCall: (): Promise<JsonValue> => Promise.resolve({ version: 0, value: null }) };
    const supported = muxConfigBody({ mux: "custom-a", capabilities: supports, ...rpc });
    const noRpc = muxConfigBody({ mux: "custom-b", capabilities: supports });
    const noTab = muxConfigBody({ mux: "custom-c", capabilities: declareCapabilities({ supports: ["paneGrid", "typeText", "sendKeys"], topologyLatency: { kind: "push" } }), ...rpc });
    expect(supported.capabilities).toMatchObject({ dogrCommander: true });
    expect(noRpc.capabilities).toMatchObject({ dogrCommander: false });
    expect(noTab.capabilities).toMatchObject({ dogrCommander: false });
    // `parseMuxReport` on the crew lead keeps extra boolean capability flags from the member's `/crew/v1/hello`.
    const toJson = (value: object): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;
    expect(parseMuxReport({ protocol: 2, member: "mac", mux: toJson(supported) })?.capabilities).toMatchObject({ dogrCommander: true });
    expect(parseMuxReport({ protocol: 2, member: "mac", mux: toJson(noRpc) })?.capabilities).toMatchObject({ dogrCommander: false });
    // A forwarded start is treated as a topology write so the lead refreshes its sweep immediately.
    expect(isTopologyWrite("/api/dogr/commander/start", "POST")).toBe(true);
    expect(isTopologyWrite("/api/dogr/commander/start", "GET")).toBe(false);
  });

  test("crew forwarding classifies GET as read, POST as create-budget write with audit commander.start, and rejects other methods", async () => {
    // SAFETY: as above.
    const { apiPathFor, budgetOf, crewRouteFor, forwardAuditAction, forwardKind, forwardToPeer } =
      (await import(join(copy, "bridge/crew/forward.ts"))) as typeof import("../bridge/crew/forward.ts");
    expect(crewRouteFor("/api/dogr/commander/start", "GET")).toBe("dogr/commander/start");
    expect(crewRouteFor("/api/dogr/commander/start", "POST")).toBe("dogr/commander/start");
    expect(apiPathFor("dogr/commander/start", "GET")).toBe("/api/dogr/commander/start");
    expect(apiPathFor("dogr/commander/start", "POST")).toBe("/api/dogr/commander/start");
    for (const method of ["PUT", "DELETE", "HEAD", undefined]) {
      expect(crewRouteFor("/api/dogr/commander/start", method)).toBeNull();
      expect(apiPathFor("dogr/commander/start", method)).toBeNull();
    }
    expect(forwardKind("dogr/commander/start", "GET")).toBe("read");
    expect(forwardKind("dogr/commander/start", "POST")).toBe("write");
    expect(budgetOf("read", "dogr/commander/start")).toBeUndefined();
    expect(budgetOf("write", "dogr/commander/start")).toBe(CREATE_WRITE_BUDGET_MS);
    expect(forwardAuditAction("dogr/commander/start", "GET")).toBeNull();
    expect(forwardAuditAction("dogr/commander/start", "POST")).toBe("commander.start");

    // Timeout on the forwarded POST surfaces write_outcome_unknown and audits commander.start on the lead.
    type Deps = Parameters<typeof forwardToPeer>[2];
    const entries: Parameters<NonNullable<Deps["audit"]>>[0][] = [];
    const seenBudgets: (number | undefined)[] = [];
    const url = new URL("http://made.up/api/dogr/commander/start?host=laptop");
    const deps = stub<Deps>({
      link: stub<Deps["link"]>({ memberId: "laptop", address: "laptop.example:8787" }),
      state: stub<Deps["state"]>({ memberId: "laptop", health: "reachable", lastSeenAt: 1 }),
      maxUploadBytes: 1024,
      audit: (entry) => void entries.push(entry),
      transport: (_link, _route, _params, _init, budgetMs) => {
        seenBudgets.push(budgetMs);
        return Promise.resolve({ ok: false, state: "unreachable", timedOut: true, attempted: true, reason: "deadline", receivedAt: 1 });
      },
    });
    const res = await forwardToPeer(new Request(url, { method: "POST", body: JSON.stringify({ workspaceId: "sp-1" }) }), url, deps);
    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ code: "write_outcome_unknown" });
    expect(seenBudgets).toEqual([CREATE_WRITE_BUDGET_MS]);
    expect(entries).toEqual([{ action: "commander.start", host: "laptop", outcome: "unknown", reason: "link_timeout", by: "lead" }]);
  });

  test("lead forwards GET and POST to member, enforces read-only 403 and blocks client tokens and door callers", async () => {
    // SAFETY: as above.
    const { startServer } = (await import(join(copy, "bridge/server.ts"))) as typeof import("../bridge/server.ts");
    // SAFETY: as above.
    const { CrewLead } = (await import(join(copy, "bridge/crew/lead.ts"))) as typeof import("../bridge/crew/lead.ts");
    // SAFETY: as above.
    const { markDoor, runAsDoor } = (await import(join(copy, "bridge/door/mark.ts"))) as typeof import("../bridge/door/mark.ts");
    const scratch = mkdtempSync(join(tmpdir(), "dogr-start-crew-"));
    const leadAudits: string[] = [];
    const memberAudits: string[] = [];
    const crossed: string[] = [];
    let memberDispatch: (req: Request, url: URL) => Promise<Response> = () => Promise.reject(new Error("no crew surface"));
    let throughDoor: (path: string, init?: RequestInit) => Promise<Response> = () => Promise.reject(new Error("no door"));
    const pairing = new PairingStore(filePairingIo(scratch));
    const phone = (await pairing.enrolApproved("phone")).token;
    const programs: Record<string, string> = {};
    let tokens = EMPTY_CLIENT_TOKENS;
    const minted = mintClientToken(tokens, { name: "reader", level: "read", now: Date.now(), lifetimeMs: 86_400_000 });
    if (!minted.ok) throw new Error(minted.reason);
    tokens = minted.file;
    programs.reader = minted.token;
    writeClientTokensFile(scratch, tokens);

    const cfg = { ...loadConfig({ HOME: scratch, COLLIE_STATE_DIR: scratch }), host: "127.0.0.1", port: 0 };
    const memberCfg = { ...cfg, deviceHeader: "x-device", deviceAllowlist: ["phone"] };
    const memberAdapter = {
      mux: "herdr-core",
      capabilities: declareCapabilities({ supports: ["paneGrid", "typeText", "sendKeys", "createTab"], topologyLatency: { kind: "push" } }),
      listSessions: () => Promise.resolve(muxOk([])),
      snapshot: () => Promise.resolve({ spaces: [], tabs: [], panes: [] }),
      dogrWorkspaceCall: (method: "hello" | "doc.get" | "doc.set" | "terminal.list"): Promise<JsonValue> =>
        Promise.resolve(method === "doc.get" ? { version: 0, value: null } : { terminals: [] }),
    };
    const parts = (): SessionParts => ({
      herdr: stub<SessionParts["herdr"]>(memberAdapter),
      engine: stub<SessionParts["engine"]>({
        current: () => ({ agents: [], shellPanes: [], workspaces: [], tabs: [], bridge: "connected" }),
        noteAttention: () => undefined,
        pokeNow: () => undefined,
        stop: () => undefined,
      }),
      poker: stub<SessionParts["poker"]>({ stop: () => undefined }),
      notifications: stub<SessionParts["notifications"]>({ clearAll: () => undefined, applyPrefs: () => undefined }),
    });
    const registry = new SessionRegistry({ configRoot: scratch, primarySocketPath: join(scratch, "herdr.sock"), factory: parts, multiSession: false });
    const memberServer = startServer({
      cfg: memberCfg,
      registry,
      push: new Push(memberCfg),
      snooze: new Snooze(memberCfg),
      notifyPrefs: new NotifyPrefsStore(memberCfg),
      updateMonitor: stub<UpdateMonitor>({}),
      version: "1.0.0",
      audit: new AuditLog((line) => void memberAudits.push(line)),
      activity: new ActivityLedger(memberCfg),
      crew: { mode: "peer", peerServesBrowser: false, conflict: null, trickReads: false },
      pairing,
      crewRouter: ({ dispatch }) => {
        if (dispatch !== undefined) memberDispatch = (req, url) => dispatch(req, url, "desk");
        return () => Promise.resolve(null);
      },
    });
    const hop = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url);
        crossed.push(`${req.method} ${url.pathname}`);
        return memberDispatch(req, url);
      },
    });
    const crewLead = new CrewLead({
      log: () => undefined,
      registry: new CrewRegistry({ sessions: { get: () => undefined }, self: "desk", members: () => [member({ memberId: "laptop" })] }),
      snapshot: () => Promise.resolve({ ok: true, value: { sessions: [], agents: [], shellPanes: [] }, status: 200, member: null, receivedAt: Date.now(), date: null }),
      proxy: async (_link, route, params, init) => {
        const url = new URL(`http://127.0.0.1:${String(hop.port)}/api/${route}`);
        for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
        const value = await fetch(url, { method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body ?? null });
        return { ok: true, value, status: value.status, member: "laptop", receivedAt: Date.now(), date: null };
      },
      self: { id: "desk", name: "desk" },
      maxUploadBytes: 1024,
    });
    await crewLead.sweep();
    const leadServer = startServer({
      cfg: memberCfg,
      registry,
      push: new Push(memberCfg),
      snooze: new Snooze(memberCfg),
      notifyPrefs: new NotifyPrefsStore(memberCfg),
      updateMonitor: stub<UpdateMonitor>({}),
      version: "1.0.0",
      audit: new AuditLog((line) => void leadAudits.push(line)),
      activity: new ActivityLedger(memberCfg),
      crew: { mode: "lead", peerServesBrowser: false, conflict: null, trickReads: false },
      crewRouter: () => () => Promise.resolve(null),
      crewLead,
      pairing,
      clients: new ClientTokenStore(fileClientTokensIo(scratch)),
      door: {
        instance: "made-up",
        ready: (handler) => {
          throughDoor = async (path, init) => {
            const caller = { label: "made up", pid: 1, uid: 1, startTime: 1, exe: null, argv0: null };
            const req = new Request(`http://door${path}`, init);
            markDoor(req, caller);
            return runAsDoor(caller, () => handler(req));
          };
        },
      },
    });
    const base = `http://127.0.0.1:${String(leadServer.port)}/api/dogr/commander/start`;
    try {
      // Read-only device gets GET through to the member, and is stopped with 403 before the hop on POST.
      const roGet = await fetch(`${base}?workspace=sp-missing&host=laptop`, { headers: { authorization: `Bearer ${phone}`, "x-device": "tablet" } });
      expect([roGet.status, await roGet.json()]).toEqual([200, { ok: false, status: "ineligible", reason: "workspace_gone" }]);
      expect(crossed).toEqual(["GET /api/dogr/commander/start"]);

      const roPost = await fetch(`${base}?host=laptop`, {
        method: "POST",
        headers: { authorization: `Bearer ${phone}`, "x-device": "tablet", "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "sp-missing" }),
      });
      expect(roPost.status).toBe(403);
      expect(crossed).toEqual(["GET /api/dogr/commander/start"]);

      // Authorized phone POST crosses the link and reaches the member handler (404 workspace_gone) with lead audit recorded.
      const rwPost = await fetch(`${base}?host=laptop`, {
        method: "POST",
        headers: { authorization: `Bearer ${phone}`, "x-device": "phone", "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "sp-missing" }),
      });
      expect([rwPost.status, await rwPost.json()]).toEqual([404, { ok: false, status: "ineligible", reason: "workspace_gone" }]);
      expect(crossed).toEqual(["GET /api/dogr/commander/start", "POST /api/dogr/commander/start"]);
      expect(leadAudits.some((line) => line.includes('"action":"commander.start"'))).toBe(true);

      // Client token and door caller are rejected before reaching the member.
      const clientRes = await fetch(`${base}?workspace=sp-missing&host=laptop`, { headers: { authorization: `Bearer ${programs.reader}` } });
      expect(clientRes.status).toBe(403);
      const doorRes = await throughDoor("/api/dogr/commander/start?workspace=sp-missing&host=laptop");
      expect(doorRes.status).toBe(404);
      expect(crossed).toHaveLength(2);
      expect(memberAudits).toHaveLength(0);
    } finally {
      void memberServer.stop(true);
      void leadServer.stop(true);
      void hop.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
