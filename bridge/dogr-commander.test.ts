// Made-up claims and terminals only; no core is asked.
import { expect, test } from "bun:test";
import { CLAIMS_SCHEMA, commandersIn, parseCommanderClaims } from "./dogr-commander.ts";
import type { JsonObject } from "./json.ts";
import { parseTerminal, type WireTerminal } from "./mux/herdr-core/client.ts";

/** The command line of a running commander. */
const DGRM = { name: "node", cwd: "/w", argv: ["node", "/home/u/.local/bin/dgrm"] };
/** What a commander reports. */
const WORKING = { app: "dgrm", state: "working" };

/** One terminal of a space, as the core lists it; `fields` replaces or adds what a test is about. */
function terminal(address: string, space: string, fields: JsonObject = {}, labels: JsonObject = {}): WireTerminal {
  return parseTerminal({
    address,
    state: "live",
    cwd: "/w",
    foreground: { name: "zsh", cwd: "/w", argv: ["zsh", "-li"] },
    labels: { "herdr.space": space, "herdr.tab": `tb-${address}`, ...labels },
    ...fields,
  });
}

/** An agent that the commander of `home` started for a task. */
const agent = (address: string, space: string, home: string, role: string, task: string): WireTerminal =>
  terminal(address, space, { foreground: { name: "node", cwd: "/w", argv: ["pi"] }, status: { app: "pi", state: "idle" } }, { "dogr.commander": home, "dogr.role": role, "dogr.task": task });

/** The claims document as `dgrm` writes it. */
const document = (spaces: JsonObject): JsonObject => ({ version: 3, value: { schema: CLAIMS_SCHEMA, spaces } });
/** One claim as `dgrm` writes it. */
const claim = (address: string): JsonObject => ({ terminal: address, pid: 7, token: "made-up", since: 0 });
/** The claim of `sp-1` by the terminal `t1`. */
const CLAIMED = new Map([["sp-1", { terminal: "t1" }]]);

test("reads the claims and refuses a form it does not know", () => {
  expect(parseCommanderClaims(document({ "sp-1": claim("t1"), "sp-2": claim("box/t2") }))).toEqual(new Map([["sp-1", { terminal: "t1" }], ["sp-2", { terminal: "t2" }]]));
  // Nobody wrote it yet, or every commander has left.
  expect(parseCommanderClaims({ version: 0, value: null })).toEqual(new Map());
  expect(parseCommanderClaims(document({}))).toEqual(new Map());
  // One claim that cannot be read does not hide the others.
  expect(parseCommanderClaims(document({ "sp-1": claim("t1"), "sp-2": { pid: 1 }, "sp-3": null, "sp-4": { terminal: "" } }))).toEqual(CLAIMED);
  // Another version of the commander, or no such document at all.
  expect(parseCommanderClaims({ version: 1, value: { schema: "dogr-pi-commander.claims/2", spaces: { "sp-1": claim("t1") } } })).toBeNull();
  expect(parseCommanderClaims({ version: 1, value: { schema: CLAIMS_SCHEMA, spaces: [] } })).toBeNull();
  expect(parseCommanderClaims({ version: 1, value: "text" })).toBeNull();
  expect(parseCommanderClaims([])).toBeNull();
});

test("carries where the commander writes its question, when the claim says it", () => {
  const place = { folder: "/made/up", token: "made-up" };
  const read = parseCommanderClaims(document({ "sp-1": { ...claim("t1"), folder: "/made/up" }, "sp-2": { ...claim("t2"), folder: "" }, "sp-3": { terminal: "t3", folder: "/made/up" } }));
  expect(read).toEqual(new Map([["sp-1", { terminal: "t1", place }], ["sp-2", { terminal: "t2" }], ["sp-3", { terminal: "t3" }]]));
  const [commander] = commandersIn(read ?? new Map(), [terminal("t1", "sp-1", { foreground: DGRM, status: WORKING })]);
  expect(commander?.place).toEqual(place);
});

test("pairs a commander with its agents, also in a worktree", () => {
  const terminals = [
    terminal("t1", "sp-1", { foreground: DGRM, status: WORKING }),
    agent("t2", "sp-1", "sp-1", "planner", "p1"),
    agent("t3", "sp-1.w1", "sp-1", "coder", "c1"),
    // A pane of the user, one of another commander, and an agent that has ended.
    terminal("t4", "sp-1"),
    agent("t5", "sp-9", "sp-9", "coder", "c7"),
    { ...agent("t6", "sp-1", "sp-1", "debugger", "d1"), state: "finished" },
  ];
  expect(commandersIn(CLAIMED, terminals)).toEqual([
    {
      paneId: "t1",
      workspaceId: "sp-1",
      reportsState: true,
      agents: [
        { paneId: "t2", role: "planner", taskId: "p1" },
        { paneId: "t3", role: "coder", taskId: "c1" },
      ],
    },
  ]);
});

test("several commanders each have their own agents", () => {
  const terminals = [
    terminal("t1", "sp-1", { foreground: DGRM, status: WORKING }),
    terminal("t2", "sp-2", { foreground: DGRM, status: WORKING }),
    agent("t3", "sp-2", "sp-2", "coder", "c1"),
    agent("t4", "sp-1", "sp-1", "coder", "c1"),
  ];
  const found = commandersIn(new Map([["sp-2", { terminal: "t2" }], ["sp-1", { terminal: "t1" }]]), terminals);
  expect(found.map((one) => [one.workspaceId, one.paneId, one.agents.map((pane) => pane.paneId)])).toEqual([
    ["sp-1", "t1", ["t4"]],
    ["sp-2", "t2", ["t3"]],
  ]);
});

test("a claim that was left behind does not count", () => {
  const running = { foreground: DGRM, status: WORKING };
  // The terminal is gone, has ended, belongs to another machine, or sits in another space.
  expect(commandersIn(CLAIMED, [terminal("t2", "sp-1", running)])).toEqual([]);
  expect(commandersIn(CLAIMED, [terminal("t1", "sp-1", { ...running, state: "finished" })])).toEqual([]);
  expect(commandersIn(CLAIMED, [terminal("box/t1", "sp-1", running)])).toEqual([]);
  expect(commandersIn(CLAIMED, [terminal("t1", "sp-2", running)])).toEqual([]);
  expect(commandersIn(new Map(), [terminal("t1", "sp-1", running)])).toEqual([]);
});

test("a terminal that runs something else has no commander", () => {
  const found = (fields: JsonObject): number => commandersIn(CLAIMED, [terminal("t1", "sp-1", fields)]).length;
  expect(found({})).toBe(0);
  // A pi the person started there: the command line tells it from the pi inside `dgrm`.
  expect(found({ foreground: { name: "node", argv: ["node", "/usr/bin/pi"] }, status: { app: "pi", state: "idle" } })).toBe(0);
  // The status record of the commander that was there may outlive it.
  expect(found({ foreground: { name: "vim", argv: ["vim"] }, status: WORKING })).toBe(0);
  // A core that gives no command line: a commander that reports itself, or a pi.
  expect(found({ foreground: null, status: WORKING })).toBe(1);
  expect(found({ foreground: { name: "node", argv: [] }, status: { app: "pi", state: "idle" } })).toBe(1);
  expect(found({ foreground: { name: "pi" } })).toBe(1);
  expect(found({ foreground: null, status: { app: "claude-code", state: "idle" } })).toBe(0);
  expect(found({ foreground: null })).toBe(0);
});

test("a commander that is too old to report a state is still one", () => {
  const reports = (status: JsonObject | null): boolean | undefined => commandersIn(CLAIMED, [terminal("t1", "sp-1", { foreground: DGRM, status })])[0]?.reportsState;
  expect(reports(null)).toBe(false);
  expect(reports({ app: "dgrm", state: "something new" })).toBe(false);
  expect(reports({ app: "", state: "working" })).toBe(false);
  // The record of a program that ran there before is not the commander's word.
  expect(reports({ app: "claude-code", state: "blocked" })).toBe(false);
  expect(reports({ app: "pi", state: "working" })).toBe(false);
  expect(reports({ app: " DGRM ", state: "working" })).toBe(true);
  for (const state of ["idle", "working", "blocked", "done", "error"]) expect(reports({ app: "dgrm", state })).toBe(true);
});

test("only plain words are taken from the labels", () => {
  const [found] = commandersIn(CLAIMED, [
    terminal("t1", "sp-1", { foreground: DGRM }, { "dogr.commander": "sp-1" }),
    agent("t2", "sp-1", "sp-1", "/Users/somebody/secret", "do this, then that"),
    agent("t3", "sp-1", "sp-1", "", "x".repeat(65)),
  ]);
  // The commander itself is not among the agents, whatever label its terminal has.
  expect(found?.agents).toEqual([{ paneId: "t2" }, { paneId: "t3" }]);
});
