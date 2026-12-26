// Command lines only; nothing is started.
import { expect, test } from "bun:test";
import { isIdleShell, mentionsDogrCommander, runsDogrCommander } from "./dogr-commander-agent.ts";

/** Whether a program with this command line is the commander, judged without a claim. */
const runs = (...argv: string[]): boolean => runsDogrCommander({ argv });

test("the program in front is the commander only when it is what was started", () => {
  expect(runs("dgrm")).toBe(true);
  expect(runs("node", "/home/u/.local/bin/dgrm")).toBe(true);
  expect(runs("/opt/homebrew/bin/node", "--no-warnings", "/w/bin/dgrm.js")).toBe(true);
  expect(runs("node.exe", "C:\\tools\\dgrm.ts")).toBe(true);
  // The shell the desktop puts around a program keeps its own command line while the program runs.
  expect(runs("sh", "-c", '"$@"; exec sh -i', "sh", "dgrm")).toBe(true);
  expect(runs("-zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", "dgrm")).toBe(true);
  // A file of that name among the arguments does not make a program the commander.
  expect(runs("vim", "dgrm.ts")).toBe(false);
  expect(runs("node", "/usr/bin/pi", "dgrm")).toBe(false);
  expect(runs("node", "/w/dgrm/bin/pi")).toBe(false);
  expect(runs("sh", "-c", "ls", "sh", "ls", "dgrm")).toBe(false);
  expect(runs("zsh", "-li")).toBe(false);
  // The setup installs first and asks; it is no commander yet.
  expect(runs("sh", "-lc", '"$@"', "sh", "sh", "-c", "script", "dogr-commander-setup", "abc")).toBe(false);
  // A core that gives no command line, or no program at all.
  expect(runs()).toBe(false);
  expect(runsDogrCommander({})).toBe(false);
  expect(runsDogrCommander(null)).toBe(false);
});

test("a claimed terminal is judged by any word, as on the desktop", () => {
  // The cases of the desktop's own test (`another_program_in_the_commanders_terminal_is_no_commander`).
  expect(mentionsDogrCommander(["node", "/usr/bin/pi"])).toBe(false);
  expect(mentionsDogrCommander(["node", "/w/dgrm/bin/pi"])).toBe(false);
  expect(mentionsDogrCommander(["node", "/opt/homebrew/bin/dgrm"])).toBe(true);
  expect(mentionsDogrCommander(["sh", "-c", '"$@"; exec sh -i', "sh", "dgrm"])).toBe(true);
  expect(mentionsDogrCommander(["sh", "-lc", '"$@"', "sh", "sh", "-c", "script", "dogr-commander-setup", "abc"])).toBe(true);
  expect(mentionsDogrCommander(["zsh", "-li"])).toBe(false);
});

test("only a shell at its prompt is one", () => {
  for (const argv of [["zsh"], ["-zsh"], ["/bin/zsh", "-li"], ["bash", "--login"], ["C:\\Windows\\System32\\cmd.exe"], ["PowerShell.exe", "-NoLogo"]]) {
    expect(isIdleShell({ argv })).toBe(true);
  }
  // A wrapper, a script, node, a development folder, and a core that does not say.
  for (const argv of [["zsh", "-lic", "dgrm"], ["sh", "/usr/local/bin/dgrm"], ["sh", "./start"], ["node", "/w/bin/dgrm.js"], ["bun", "src/dgrm.ts"], ["cmd.exe", "/c", "dgrm.cmd"], []]) {
    expect(isIdleShell({ argv })).toBe(false);
  }
  expect(isIdleShell({})).toBe(false);
  expect(isIdleShell(null)).toBe(false);
});
