// The reader of the commander's box, on screens that dgrm's own window drew.
//
// How fixtures/dogr-commander/screens.json was made: a script opened `Screen` of dogr-pi-commander (src/ui/screen.ts, version 0.9.20) over a
// terminal in memory, with made-up talk, agents, questions and settings, pressed the keys a person would press, and wrote down the cells
// with their colours, as a styled read of the core gives them. No pi, no model and no session was involved. The names say what is shown;
// "-wide" is 140 columns, "-narrow" 40, "-tiny" 20, the others 60 or 80, but "card-small" 24, "settings-tiny" 16 and "resume-tiny" 15 in 60 rows, and 140 where the agents or a selection
// are shown. "selected" has text marked with the mouse while the agents have the keys.
import { describe, expect, test } from "bun:test";
import { readRows } from "../web/src/lib/surface/split.ts";
import { commanderBox, commanderBoxHolds, commanderHasText, commanderInput, commanderKeysTaken, commanderLines, commanderReady, commanderSendStatus, commanderShown, COMMANDER_WORDS, commanderTextRefusal, type CommanderBox } from "./dogr-commander-box.ts";
import { muxOk } from "./mux/types.ts";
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
      ["agents-focused", "taken"], ["agent-window", "taken"], ["typed-agents-focused", "taken"],
      ["card-small", "taken"], ["selected", "taken"], ["selected-draft", "draft"],
      // The box keeps its cursor while the search is open; the next test holds that one.
      ["search", "free"], ["search-found", "free"], ["search-wide", "free"],
      ["command-capitals", "draft"], ["typed-flag", "draft"], ["typed-signs", "draft"], ["typed-backslash", "draft"], ["typed-wide", "draft"],
      ["commands", "draft"], ["command-short", "draft"], ["command-whole", "draft"], ["draft", "draft"], ["draft-hint", "draft"],
      ["typed-cjk", "draft"], ["typed-cjk-wide", "draft"], ["typed-long", "draft"],
      ["typed-side", "draft"], ["typed-side-heart", "draft"], ["typed-side-narrow", "draft"], ["typed-side-wide", "draft"], ["typed-flags-wide", "draft"],
      ["settings-tiny", "taken"], ["resume-tiny", "taken"],
    ];
    expect(expected.map(([name]): string => name).toSorted()).toEqual(Object.keys(SCREENS).toSorted());
    for (const [name, box] of expected) {
      expect([name, commanderBox(readRows(SCREENS[name]))]).toEqual([name, box]);
      // Without colours the rest of the screen says who has the keys.
      const bare = plain(SCREENS[name]);
      const judged = commanderKeysTaken(bare) ? "taken" : commanderBox(readRows(bare));
      expect([name, "plain", judged]).toEqual([name, "plain", name.startsWith("search") ? "taken" : box]);
    }
  });

  test("what takes the keys is found in a whole screen", () => {
    for (const name of ["card", "card-wide", "card-small", "form", "settings", "settings-tiny", "resume", "resume-tiny", "search", "search-found", "search-wide", "agents-focused", "typed-agents-focused", "agent-window", "selected"] as const) {
      expect([name, commanderKeysTaken(plain(SCREENS[name]))]).toEqual([name, true]);
    }
    for (const name of ["resting", "resting-wide", "working-wide", "aside", "draft", "resting-tiny"] as const) expect([name, commanderKeysTaken(plain(SCREENS[name]))]).toEqual([name, false]);
  });

  test("a card with a foot that is cut off is still one", () => {
    // The feet dgrm 0.9.20 draws in terminals of 15 to 24 columns, and the one of a long card.
    for (const foot of ["Clic…", "Click,…", "Click, …", "Click, o…", "Click, or…", "Click, or ←→…", "↑↓ scr…", "↑↓ scroll · Cl…"]) expect([foot, commanderKeysTaken(`  ╰─ ${foot} ─╯`)]).toEqual([foot, true]);
  });

  test("only one inverse cell inside the box is its cursor", () => {
    const [on, off] = ["\u001B[7m", "\u001B[0m"];
    /** A coloured box with this row in it, and something behind it. */
    const box = (row: string, behind = ""): string => `\u001B[34m╭──────────╮${off}\n│${row}│${behind}\n╰──────────╯`;
    expect(commanderBox(readRows(box(`${on} ${off}         `)))).toBe("free");
    // Marked text, two marked places, and a mark behind the box.
    for (const text of [box(`${on}   ${off}       `), box(`${on} ${off}   ${on} ${off}     `), box(" ".repeat(10), ` ${on}x${off}`), box(" ".repeat(10))]) expect(commanderBox(readRows(text))).toBe("taken");
  });

  test("the side of the box is found behind signs that Collie counts differently, and nowhere else", () => {
    const box = (row: string): CommanderBox => commanderBox(readRows(`╭──────────╮\n${row}\n╰──────────╯`));
    // A flag takes two columns; the row is as wide as its edges.
    expect(box("│ 🇩🇪       │")).toBe("draft");
    // Two Hindi letters joined to one sign take two columns, with and without a joiner between them.
    for (const sign of ["\u0915\u094D\u0937", "\u0915\u094D\u200D\u0937"]) expect(box(`│ ${sign}       │`)).toBe("draft");
    // A side that stands one column off belongs to something else, unless a sign explains it.
    for (const row of ["│         │", "│           │", "│ ab      │", "│ 请      │", "│          │x"]) expect([row, box(row)]).toEqual([row, "taken"]);
    // The signs explain no more than their own columns.
    expect(box("│ 🇩🇪   │")).toBe("taken");
  });

  test("a line in the text is never taken for the side of the box", () => {
    const family = "👨‍👩‍👧‍👦";
    const [a47, a60, a61] = ["a".repeat(47), "a".repeat(60), "a".repeat(61)];
    // The screen, what stands in the box, and what somebody else's words behind a line in it would hide.
    const cases: readonly (readonly [Name, string, string])[] = [
      ["typed-side", `Check ${family} ${a61}│ YES nextline`, `Check ${family} ${a61} nextline`],
      ["typed-side-heart", `Check ❤️ 🇨🇳 ${a60}│ YES nextline`, `Check ❤️ 🇨🇳 ${a60} YES nextline`],
      ["typed-side-narrow", `${family.repeat(4)} │ check ┃ ${"❤️".repeat(10)} │ done`, `${family.repeat(4)} ${"❤️".repeat(10)}`],
      // A window that is split, and not cut because the signs move the line between its parts.
      ["typed-side-wide", `Check ${family} ${a47}│ │ YES 🇩🇪 │ ┃ nextline`, `Check ${family} ${a47} 🇩🇪 │ ┃ nextline`],
      ["typed-side-wide", `Check ${family} ${a47}│ │ YES 🇩🇪 │ ┃ nextline`, `Check ${family} ${a47}│ │ YES 🇩🇪`],
      ["typed-flags-wide", "🇩🇪 🇨🇳 │ ready", "🇩🇪 🇨🇳"],
    ];
    for (const [name, typed, less] of cases) {
      for (const text of [SCREENS[name], plain(SCREENS[name])]) {
        expect([name, commanderBoxHolds(readRows(text), typed), commanderBoxHolds(readRows(text), less)]).toEqual([name, true, false]);
      }
    }
  });

  test("a row whose side is not certain is no box", () => {
    /** What a box with these edges and this row holds, when it is the given text. */
    const holds = (row: string, typed: string, behind: string): boolean => commanderBoxHolds(readRows(`╭──────────╮${behind}\n${row}\n╰──────────╯${behind}`), typed);
    const split = " │ x";
    expect(holds("│ 🇩🇪 yes   │ │ x", "🇩🇪 yes", split)).toBe(true);
    expect(holds("│ 🇩🇪 yes   │ ┃ x", "🇩🇪 yes", split)).toBe(true);
    // Something floats over the side, or over the line between the parts of the window.
    expect(holds("│ 🇩🇪 y│ ╭───── │ x", "🇩🇪 y", split)).toBe(false);
    expect(holds("│ 🇩🇪 yes   │ ╭ x", "🇩🇪 yes", split)).toBe(false);
    // In a split window the side stands in its column, not near it.
    expect(holds("│ 🇩🇪 yes  │ │ x", "🇩🇪 yes", split)).toBe(false);
    // Two flags in front of an agent's frame: the cut went one line too far and left the line between the parts in this row only.
    expect(holds("│ 🇩🇪🇨🇳 yes │ │", "🇩🇪🇨🇳 yes", "")).toBe(true);
    expect(holds("│ 🇩🇪🇨🇳 yes │ x│", "🇩🇪🇨🇳 yes", "")).toBe(false);
    // Without a split, nothing follows the side but that line, and with one the line has to be there.
    expect(holds("│ 🇩🇪 yes   │ │ x", "🇩🇪 yes", "")).toBe(false);
    expect(holds("│ 🇩🇪 yes   │", "🇩🇪 yes", split)).toBe(false);
    expect(holds("│ 🇩🇪 yes   │ x", "🇩🇪 yes", "")).toBe(false);
  });

  test("a screen without the box is not free", () => {
    for (const text of ["", "shop % ", "╭────╮\n│ hi │\n╰────╯ x\n╰──╯", plain(SCREENS.resting).split("\n").slice(0, -2).join("\n")]) {
      expect(commanderBox(readRows(text))).toBe("taken");
    }
  });

  test("Enter follows only when the box holds exactly the text", () => {
    const holds = (name: Name, typed: string): readonly boolean[] => [SCREENS[name], plain(SCREENS[name])].map((text) => commanderBoxHolds(readRows(text), typed));
    const long = `${"word ".repeat(120)}end`;
    for (const [name, typed] of [["draft", "please also look at"], ["draft-hint", "/ for commands"], ["command-whole", "/new"], ["typed-cjk", CJK], ["typed-cjk-wide", CJK], ["typed-long", long], ["command-capitals", "/NEW"], ["typed-flag", "ship it 🇩🇪 today"], ["typed-signs", "น้ำ क्षि 1️⃣ 👩‍💻 ❤️ | │ é ok"], ["typed-backslash", "ends in \\"], ["typed-wide", "yes"]] as const) {
      expect([name, ...holds(name, typed)]).toEqual([name, true, true]);
      expect([name, ...holds(name, `${typed} more`)]).toEqual([name, false, false]);
    }
    // A terminal may leave out the marks that only choose how a sign is drawn.
    expect(commanderBoxHolds(readRows(SCREENS["typed-signs"].replace(/[\uFE0F\u200D]/gu, "")), "น้ำ क्षि 1️⃣ 👩‍💻 ❤️ | │ é ok")).toBe(true);
    // The user moved up in a long draft: the end of the text is hidden.
    const above = "╭──────────╮\n│ word     │\n╰─ ↓ 2 more ─╯".replace("╭──────────╮", "╭────────────╮").replace("│ word     │", "│ word       │");
    expect(commanderBoxHolds(readRows(above), "word")).toBe(false);
    expect(commanderBoxHolds(readRows(above.replace("─ ↓ 2 more ─", "─".repeat(12))), "word")).toBe(true);
    // Enter would run /setting here.
    expect(holds("command-short", "/s")).toEqual([false, false]);
    expect(holds("resting", "yes")).toEqual([false, false]);
    expect(holds("card", "yes")).toEqual([false, false]);
    // The agents took the keys, and with them the cursor.
    expect(holds("typed-agents-focused", "yes")[0]).toBe(false);
  });

  test("a state is known only when it was reported", () => {
    expect(commanderReady(undefined)).toBe(false);
    expect(commanderReady(() => { throw new Error("made up"); })).toBe(false);
    for (const status of ["unknown", "blocked"]) expect([status, commanderReady(() => status)]).toEqual([status, false]);
    for (const status of ["working", "idle", "done"]) expect([status, commanderReady(() => status)]).toEqual([status, true]);
    // An error comes without a status, and so does a pane that is gone; only the first one takes a text.
    const none = (): undefined => undefined;
    expect(commanderReady(() => commanderSendStatus({ status: "blocked", blockedBy: "error" }, none))).toBe(true);
    expect(commanderReady(() => commanderSendStatus(undefined, none))).toBe(false);
  });

  test("a pane that goes away while its screen is read takes no text", async () => {
    let read = false;
    const mux = {
      readGrid: () => {
        read = true;
        return Promise.resolve(muxOk({ paneId: "made-up", text: plain(SCREENS.resting), truncated: false, revision: 1 }));
      },
    };
    const refused = await commanderTextRefusal(() => (read ? undefined : { agent: "dgrm", status: "idle" }), mux, "made-up");
    expect(refused).toEqual({ reason: "not_free", detail: COMMANDER_WORDS.unknown });
    expect(await commanderTextRefusal(() => ({ agent: "dgrm", status: "idle" }), mux, "made-up")).toBeNull();
  });

  /** A box with these rows inside, and an edge that may say how many lines are hidden. */
  const boxOf = (rows: readonly string[], above = 0, below = 0): string => {
    const edge = (arrow: string, hidden: number): string => (hidden === 0 ? "─".repeat(40) : `─ ${arrow} ${String(hidden)} more `.padEnd(40, "─"));
    return [`╭${edge("↑", above)}╮`, ...rows.map((row) => `│ ${row.padEnd(39)}│`), `╰${edge("↓", below)}╯`].join("\n");
  };
  const many = (count: number): string[] => Array.from({ length: count }, (_, at) => `line ${String(at + 1)}`);

  test("of a pasted text only the label with its number of lines counts", () => {
    const holds = (rows: readonly string[], typed: readonly string[], above = 0, below = 0): boolean => commanderBoxHolds(readRows(boxOf(rows, above, below)), typed.join("\n"));
    for (const [count, label] of [[2, 11], [10, 11], [11, 11], [12, 12], [17, 17], [200, 200]] as const) {
      expect([count, holds([`[paste #1 +${String(label)} lines]`], many(count))]).toEqual([count, true]);
      // Somebody pasted at the computer before, and deleted it.
      expect([count, holds([`[paste #12 +${String(label)} lines]`], many(count))]).toEqual([count, true]);
      for (const other of [label - 1, label + 1, label * 10, Number(`1${String(label)}`)]) expect([count, other, holds([`[paste #1 +${String(other)} lines]`], many(count))]).toEqual([count, other, false]);
    }
    const label = "[paste #1 +17 lines]";
    for (const rows of [[`x${label}`], [`${label}x`], [`${label} ${label}`], [label, ""], ["", label], [label, "x"], ["[paste #1]"], ["[paste #1 1117 chars]"], ["[paste #1 + 17 lines]"], ["[paste #1", "+17 lines]"], [""]]) {
      expect([rows, holds(rows, many(17))]).toEqual([rows, false]);
    }
    expect([holds([label], many(17), 3), holds([label], many(17), 0, 3)]).toEqual([false, false]);
    // In full it was typed by somebody else, or dgrm does not fold any more: nobody can tell whether all of it is there.
    expect(holds(["one", "two"], ["one", "two"])).toBe(false);
    expect(holds(["three", "four"], ["one", "two", "three", "four"], 2)).toBe(false);
    // The label stands for a paste only, not for a line that was typed.
    expect([holds([label], ["yes"]), holds(["[paste #1 +11 lines]"], ["yes"])]).toEqual([false, false]);
    // A text that looks like a label is pasted too, and the box then shows the label of that paste.
    for (const typed of [[label], [`see ${label}`], [label, "two"]]) {
      expect([typed, holds(typed, typed), holds(["[paste #1 +11 lines]"], typed)]).toEqual([typed, false, true]);
    }
  });

  test("a box that scrolled is not empty", () => {
    expect([commanderBox(readRows(boxOf([""]))), commanderBox(readRows(boxOf([""], 3))), commanderBox(readRows(boxOf([""], 0, 3)))]).toEqual(["free", "draft", "draft"]);
  });

  test("several lines are one paste that always folds", () => {
    const texts: readonly (readonly string[])[] = [
      ["one", "two"], ["one", "", "two"], ["first\\", "second"], ["one", "two\\"], ["/tmp is full", "/etc too"], ["请看 🇩🇪", "👨‍👩‍👧‍👦 é"],
      many(10), many(11), many(64), many(200), ["", ...many(30).flatMap((line) => [line, ""]), "end"], ["x".repeat(3000), "y"], ["请".repeat(2500), "y"],
      ["[paste #1 +17 lines]"], ["see [paste #1 1505 chars]", "two"],
    ];
    for (const lines of texts) {
      const input = commanderInput(lines);
      // One escape sign at the very start and one for the end, which stands inside the paste.
      expect([input.startsWith("\u001B[200~"), input.endsWith("\u001B[201~"), input.split("\u001B").length]).toEqual([true, true, 3]);
      const text = input.slice(6, -6);
      expect(text.slice(0, lines.join("\n").length)).toBe(lines.join("\n"));
      expect(text.slice(lines.join("\n").length)).toBe("\n".repeat(Math.max(0, 11 - lines.length)));
      expect(commanderShown(input)).toBe("[paste #");
    }
    // A single line is typed, as before.
    for (const line of ["yes", "/new", "x".repeat(3000)]) expect([commanderInput([line]), commanderShown(line)]).toEqual([line, line]);
    expect(commanderInput(["ends in \\"])).toBe("ends in \\ ");
    expect([commanderInput([]), commanderInput([""])]).toEqual(["", ""]);
  });

  test("no sign in a text can be a key or end its paste", () => {
    const wild = "a\u001B[201~\u001Bb\rc\u0003d\u007Fe\u009Bf\tg";
    const tame = "a[201~bcdef g";
    expect(commanderInput([wild])).toBe(tame);
    expect(commanderInput([wild, wild])).toBe(`\u001B[200~${tame}\n${tame}${"\n".repeat(9)}\u001B[201~`);
    // A line that holds a line break counts as two, here and where the box is judged.
    expect(commanderInput(["one\ntwo"])).toBe(commanderInput(["one", "two"]));
    expect(commanderBoxHolds(readRows(boxOf(["[paste #1 +11 lines]"])), `${wild}\n${wild}`)).toBe(true);
  });

  test("what is typed for a text", () => {
    for (const lines of [["yes"], ["a\\b"], ["a\\ "], []]) expect(commanderLines(lines)).toEqual(lines);
    expect(commanderLines(["one\\", "two\\"])).toEqual(["one\\", "two\\ "]);
    expect([["yes"], ["", " a"], ["  "], [], ["\u200D"]].map(commanderHasText)).toEqual([true, true, false, false, false]);
  });
});
