// The reader of the commander's box, on screens that dgrm's own window drew.
//
// How fixtures/dogr-commander/screens.json was made: a script opened `Screen` of dogr-pi-commander (src/ui/screen.ts, version 0.9.20) over a
// terminal in memory, with made-up talk, agents, questions and settings, pressed the keys a person would press, and wrote down the cells
// with their colours, as a styled read of the core gives them. No pi, no model and no session was involved. The names say what is shown;
// "-wide" is 140 columns, "-narrow" 40, "-tiny" 20, the others 60 or 80, but "card-small" 24, "settings-tiny" 16 and "resume-tiny" 15 in 60 rows, and 140 where the agents or a selection
// are shown. "selected" has text marked with the mouse while the agents have the keys.
import { describe, expect, test } from "bun:test";
import { readRows } from "../web/src/lib/surface/split.ts";
import { commanderBox, commanderBoxHolds, commanderHasText, commanderInput, commanderKeysTaken, commanderLines, commanderReady, commanderSendStatus, COMMANDER_WORDS, commanderTextRefusal, type CommanderBox } from "./dogr-commander-box.ts";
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

  test("a line break that is missing in the box is seen", () => {
    /** A box of ten columns inside with these rows, and how many lines are hidden above them. */
    const holds = (rows: readonly string[], typed: readonly string[], above = 0): boolean => {
      const edge = above === 0 ? "─".repeat(18) : `${"─".repeat(7)} ↑ ${String(above)} more ${"─".repeat(2)}`;
      const inside = rows.map((row) => `│ ${row.padEnd(edge.length - 1)}│`);
      return commanderBoxHolds(readRows([`╭${edge}╮`, ...inside, `╰${"─".repeat(edge.length)}╯`].join("\n")), typed.join("\n"));
    };
    expect(holds(["one", "two"], ["one", "two"])).toBe(true);
    expect(holds(["onetwo"], ["one", "two"])).toBe(false);
    expect(holds(["one two"], ["one", "two"])).toBe(false);
    // The box broke the first line by itself; that row does not stand for the line break.
    expect(holds(["a long line", "that goes on", "two"], ["a long line that goes on", "two"])).toBe(true);
    expect(holds(["a long line", "that goes ontwo"], ["a long line that goes on", "two"])).toBe(false);
    // A blank line between two others.
    expect(holds(["one", "", "two"], ["one", "", "two"])).toBe(true);
    expect(holds(["one", "two"], ["one", "", "two"])).toBe(false);
    // Of a text that scrolled, the lines that show are judged.
    expect(holds(["three", "four"], ["one", "two", "three", "four"], 2)).toBe(true);
    expect(holds(["threefour"], ["one", "two", "three", "four"], 2)).toBe(false);
    expect(holds(["three", "fou"], ["one", "two", "three", "four"], 2)).toBe(false);
  });

  test("several lines are pasted in pieces that stay readable", () => {
    /** What the editor of dgrm (pi-tui) makes of pastes: it folds a large one, and puts a blank between a letter and a path. */
    const edited = (input: string): string => {
      // eslint-disable-next-line no-control-regex -- the marks of a paste are what is looked for
      const pieces = [...input.matchAll(/\u001B\[200~([^\u001B]*)\u001B\[201~/gu)];
      expect(pieces.map(([whole]) => whole).join("")).toBe(input);
      let text = "";
      for (const [, piece] of pieces) {
        if (piece!.split("\n").length > 10 || piece!.length > 1000) text += "[paste]";
        else text += /^[/~.]/u.test(piece!) && /\w$/u.test(text) ? ` ${piece!}` : piece!;
      }
      return text;
    };
    const many = (count: number): string[] => Array.from({ length: count }, (_, at) => `line ${String(at + 1)}`);
    const texts: readonly (readonly string[])[] = [
      ["one", "two"], ["one", "", "two"], ["first\\", "second"], ["/tmp is full", "/etc too"], ["请看 🇩🇪", "👨‍👩‍👧‍👦 é"],
      many(10), many(11), many(64), ["", ...many(30).flatMap((line) => [line, ""]), "end"],
      ["x".repeat(3000), "y"], [`${"x".repeat(1000)}/path`, "y"], [`${"x".repeat(999)}🙂🙂`, "y"], ["/".repeat(2500), "y"], ["请".repeat(2500), "y"],
    ];
    for (const lines of texts) expect(edited(commanderInput(lines))).toBe(lines.join("\n"));
    // Only the last line needs the blank behind its backslash: no Enter follows the others.
    expect(edited(commanderInput(["one\\", "two\\"]))).toBe("one\\\ntwo\\ ");
    // A single line is typed, as before.
    for (const line of ["yes", "/new", "x".repeat(3000)]) expect(commanderInput([line])).toBe(line);
    expect(commanderInput(["ends in \\"])).toBe("ends in \\ ");
  });

  test("what is typed for a text", () => {
    for (const lines of [["yes"], ["a\\b"], ["a\\ "], []]) expect(commanderLines(lines)).toEqual(lines);
    expect(commanderLines(["one\\", "two\\"])).toEqual(["one\\", "two\\ "]);
    expect([["yes"], ["", " a"], ["  "], [], ["\u200D"]].map(commanderHasText)).toEqual([true, true, false, false, false]);
  });
});
