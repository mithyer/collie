// The reader of the commander's box, on screens that dgrm's own window drew.
//
// How fixtures/dogr-commander/screens.json was made: a script opened `Screen` of dogr-pi-commander (src/ui/screen.ts, version 0.9.20) over a
// terminal in memory, with made-up talk, agents, questions and settings, pressed the keys a person would press, and wrote down the cells
// with their colours, as a styled read of the core gives them. No pi, no model and no session was involved. The names say what is shown;
// "-wide" is 140 columns, "-narrow" 40, "-tiny" 20, the others 60 or 80.
import { describe, expect, test } from "bun:test";
import { readRows } from "../web/src/lib/surface/split.ts";
import { commanderBox, commanderBoxHolds, commanderKeysTaken, commanderSays, hasStyles, type CommanderBox } from "./dogr-commander-box.ts";
import SCREENS from "./fixtures/dogr-commander/screens.json";

type Name = keyof typeof SCREENS;
/** A screen without its colours, as a plain read gives it. */
// eslint-disable-next-line no-control-regex -- the escape character is what is looked for
const plain = (text: string): string => text.replace(/\u001B\[[\d;:]*m/gu, "");
const CJK = "请先看看商店的搜索功能，然后告诉我 c1 做到哪一步了，谢谢 🙂 再检查一次列表的速度";

describe("the commander's box", () => {
  test("only an empty box that has the keys is free", () => {
    const expected: readonly (readonly [Name, CommanderBox])[] = [
      ["fresh", "free"], ["resting", "free"], ["resting-wide", "free"], ["resting-narrow", "free"], ["resting-tiny", "free"],
      ["working", "free"], ["working-wide", "free"], ["error", "free"], ["aside", "free"],
      ["form", "taken"], ["card", "taken"], ["card-wide", "taken"], ["settings", "taken"], ["resume", "taken"],
      ["agents-focused", "taken"], ["agent-window", "taken"],
      ["commands", "draft"], ["command-short", "draft"], ["command-whole", "draft"], ["draft", "draft"], ["draft-hint", "draft"],
      ["typed-cjk", "draft"], ["typed-cjk-wide", "draft"], ["typed-long", "draft"],
    ];
    expect(expected.map(([name]): string => name).toSorted()).toEqual(Object.keys(SCREENS).toSorted());
    for (const [name, box] of expected) {
      expect([name, commanderBox(readRows(SCREENS[name]))]).toEqual([name, box]);
      // The same without colours, when a busy terminal gave no styled read. The rows are cut before the agents, so the next test holds that one.
      if (name !== "agents-focused") expect([name, "plain", commanderBox(readRows(plain(SCREENS[name])))]).toEqual([name, "plain", box]);
    }
  });

  test("what takes the keys is found in a whole screen without colours", () => {
    for (const name of ["card", "card-wide", "form", "settings", "resume", "agents-focused", "agent-window"] as const) {
      expect([name, commanderKeysTaken(plain(SCREENS[name]))]).toEqual([name, true]);
    }
    for (const name of ["resting", "resting-wide", "working-wide", "aside", "draft"] as const) expect([name, commanderKeysTaken(plain(SCREENS[name]))]).toEqual([name, false]);
    expect([hasStyles(readRows(SCREENS.resting)), hasStyles(readRows(plain(SCREENS.resting)))]).toEqual([true, false]);
  });

  test("a screen without the box is not free", () => {
    for (const text of ["", "shop % ", "╭────╮\n│ hi │\n╰────╯ x\n╰──╯", plain(SCREENS.resting).split("\n").slice(0, -2).join("\n")]) {
      expect(commanderBox(readRows(text))).toBe("taken");
    }
  });

  test("Enter follows only when the box holds exactly the text", () => {
    const holds = (name: Name, typed: string): readonly boolean[] => [SCREENS[name], plain(SCREENS[name])].map((text) => commanderBoxHolds(readRows(text), typed));
    const long = `${"word ".repeat(120)}end`;
    for (const [name, typed] of [["draft", "please also look at"], ["draft-hint", "/ for commands"], ["command-whole", "/new"], ["typed-cjk", CJK], ["typed-cjk-wide", CJK], ["typed-long", long]] as const) {
      expect([name, ...holds(name, typed)]).toEqual([name, true, true]);
      expect([name, ...holds(name, `${typed} more`)]).toEqual([name, false, false]);
    }
    // Enter would run /setting here.
    expect(holds("command-short", "/s")).toEqual([false, false]);
    expect(holds("resting", "yes")).toEqual([false, false]);
    expect(holds("card", "yes")).toEqual([false, false]);
  });

  test("a state is known only when it was reported", () => {
    expect(commanderSays(undefined)).toBe("unknown");
    expect(commanderSays(() => "unknown")).toBe("unknown");
    expect(commanderSays(() => { throw new Error("made up"); })).toBe("unknown");
    expect(commanderSays(() => "blocked")).toBe("asks");
    // An error comes without a status.
    for (const status of ["working", "idle", "done", undefined]) expect(commanderSays(() => status)).toBe("ready");
  });
});
