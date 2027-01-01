// Made-up conversations only. `conversation.jsonl` was written by pi's own SessionManager (1.11.0) with the texts dgrm 0.9.27 makes
// itself (`answersText`); no model took part. The rows made here have the same form.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createCommanderReducer, type DogrContent, type DogrPart, parseAnswers, parseCommanderTranscript } from "./dogr-commander-journal.ts";
import { MAX_TEXT_CHARS, redactEntry } from "./journal/text.ts";
import type { TranscriptEntry } from "./journal/types.ts";
import type { JsonObject } from "./json.ts";

const TALK = readFileSync(join(import.meta.dir, "fixtures/dogr-commander/conversation.jsonl"), "utf8");

/** The commander's own field of a part. */
function dogrOf(part: DogrPart | undefined): DogrContent | undefined {
  return part?.dogr;
}

/** Every part of these turns with the role it is shown under. */
function partsOf(entries: readonly TranscriptEntry[]) {
  return entries.flatMap(({ role, parts }) => parts.map((part) => ({ role, part, dogr: dogrOf(part) })));
}

let rows = 0;
/** One line of a session file. */
function row(fields: JsonObject): string {
  rows++;
  return JSON.stringify({ id: `row${rows}`, parentId: rows === 1 ? null : `row${rows - 1}`, timestamp: "2026-12-27T10:00:00.000Z", ...fields });
}
/** A tool call with its result, as two lines. */
function called(name: string, args: JsonObject, result: string, isError = false): string[] {
  const id = `made${rows}`;
  return [
    row({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] } }),
    row({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: result }], isError } }),
  ];
}
/** A message with this role. */
const message = (role: string, text: string) => row({ type: "message", message: { role, content: [{ type: "text", text }] } });
/** What a few lines become. */
const read = (...lines: string[]) => partsOf(parseCommanderTranscript(lines.join("\n")));

test("every kind of a whole conversation, in its order", () => {
  const parts = partsOf(parseCommanderTranscript(TALK));
  expect(parts.map(({ role, dogr }) => `${role} ${dogr?.kind ?? "-"}`)).toEqual([
    "user -", "assistant -", "assistant dispatch", "note news", "assistant step", "assistant ask", "user answer", "assistant dispatch", "assistant dispatch",
    "note news", "note news", "note news", "note news", "assistant step", "assistant step", "assistant failed", "assistant failed", "assistant step",
    "assistant ask", "note answer", "note stopped", "note -", "assistant -", "assistant ask",
  ]);
  // The thinking and what dgrm hides do not get out in any form.
  expect(JSON.stringify(parts)).not.toMatch(/SECRET THOUGHT|HIDDEN NOTE|not a message of the user|without a decision/u);
});

test("work given to an agent, with its id from the result, and one that was not given", () => {
  const given = partsOf(parseCommanderTranscript(TALK)).filter(({ dogr }) => dogr?.kind === "dispatch");
  expect(given.map(({ dogr }) => dogr)).toEqual([
    {
      kind: "dispatch", how: "start", role: "planner", task: "p1", title: "Compare search", saw: "The shop has 4,000 products and no search",
      plan: "p1 compares two ways and changes nothing", instruction: { text: "Compare two ways to search 4,000 products.\nChange nothing." },
    },
    // The call names the id alone; the rest is known from before.
    { kind: "dispatch", how: "send", role: "planner", task: "p1", title: "Compare search", saw: "The user chose", plan: "p1 writes the plan", instruction: { text: "Write the plan." } },
    {
      kind: "dispatch", how: "start", role: "coder", title: "Build search", saw: "A plan", plan: "c1 builds it", instruction: { text: "Build it." },
      failed: "Not started: the user does not want a coder there now. Ask how to go on, or use a worktree.",
    },
  ]);
  expect(given.map(({ part }) => part.kind === "tool" && [part.summary, part.call])).toEqual([
    ["Started planner p1 (Compare search)", { kind: "task", agent: "planner", summary: "p1 · Compare search" }],
    ["Sending planner p1 (Compare search) a new instruction", { kind: "task", agent: "planner", summary: "p1 · Compare search" }],
    ["Starting a coder (Build search)", { kind: "task", agent: "coder", summary: "Build search" }],
  ]);
});

test("news of agents are notes with a plain sentence", () => {
  const news = partsOf(parseCommanderTranscript(TALK)).filter(({ dogr }) => dogr?.kind === "news");
  expect(news.map(({ part, dogr }) => [part.kind === "text" && part.text, dogr?.kind === "news" && dogr.sense])).toEqual([
    ["planner p1 (Compare search) handed in a report: done.", "good"],
    ["coder c1 (Build search) has been working for more than 45 minutes and still works.", "attention"],
    ["coder c1 (Build search) waits for the commander to allow a tool call.", "attention"],
    ["debugger d1 (Check search) handed in a report: found problems.", "attention"],
    ["debugger d1 (Check search) is gone: its pi was closed.", "bad"],
  ]);
  expect(news[1]?.dogr).toEqual({ kind: "news", task: "c1", sense: "attention", role: "coder", title: "Build search", state: "working", late: 45 });
  // A state of a later version, and a failure.
  const custom = (details: JsonObject) => row({ type: "custom_message", customType: "agent-news", display: true, content: "[agent news] x", details });
  expect(read(custom({ task: "c2", state: "resting" }), custom({ task: "c2", role: "coder", state: "report", outcome: "failed" })).map(({ part, dogr }) => [part, dogr?.kind === "news" && dogr.sense])).toMatchObject([
    [{ text: "c2 resting." }, "plain"],
    [{ text: "coder c2 handed in a report: failed." }, "bad"],
  ]);
  // Closed after its work was over is no failure. Only the sense tells it; the words stay.
  const gone = { task: "c2", role: "coder", state: "gone" };
  const text = "coder c2 is gone: its pi was closed.";
  expect(read(custom(gone), custom({ ...gone, finished: false }), custom({ ...gone, finished: true })).map(({ part, dogr }) => [part, dogr?.kind === "news" && dogr.sense])).toMatchObject([
    [{ text }, "bad"], [{ text }, "bad"], [{ text }, "plain"],
  ]);
});

test("what the program writes is never the user's", () => {
  // The one form every version of dgrm has written.
  for (const [mark, text] of [
    ["[agent news, not a message of the user]", "Something new."],
    ["[note of dgrm, not a message of the user]", "The user did not answer this form at all."],
  ] as const) {
    const note = [{ role: "note", part: { kind: "text", text } }];
    expect(read(message("user", `${mark} ${text}`))).toMatchObject(note);
    expect(read(row({ type: "message", message: { role: "user", content: `${mark} ${text}` } }))).toMatchObject(note);
    // Nothing after it: the mark is all there is to show.
    expect(read(message("user", mark))).toMatchObject([{ role: "note", part: { kind: "text", text: mark } }]);
  }
  // A role pi's reader does not know, news in an unknown form, and a message of another extension.
  for (const line of [
    message("custom", "Some words"),
    row({ type: "custom_message", customType: "agent-news", display: true, content: "Some words", details: { other: 1 } }),
    row({ type: "custom_message", customType: "some-plugin", display: true, content: "Some words" }),
  ]) expect(read(line)).toMatchObject([{ role: "note", part: { kind: "text", text: "Some words" } }]);
});

test("the user's own words stay the user's and whole, also when they begin like a mark", () => {
  for (const text of [
    "[note of dgrm] why did this fire?",
    "[note of dgrm]",
    "[agent news] what does that mean?",
    "[note of dgrm: another version] Go on.",
    "[agent news without an end",
    "What is [agent news, not a message of the user]?",
  ]) {
    const own = [{ role: "user", part: { kind: "text", text } }];
    expect(read(message("user", text))).toMatchObject(own);
    expect(read(row({ type: "message", message: { role: "user", content: text } }))).toMatchObject(own);
  }
});

test("a hidden message of an unknown role is not shown at all", () => {
  for (const role of ["custom", "made-up"]) {
    expect(read(row({ type: "message", message: { role, display: false, content: "HIDDEN" } }))).toEqual([]);
  }
});

test("an answer after a picture is a card on its text, where the mask reaches it", () => {
  const key = `sk-test-placeholder-${"0".repeat(40)}`;
  const entries = parseCommanderTranscript(
    row({ type: "message", message: { role: "user", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: `My answer:\nWhich key?\n   → ${key}` }] } }),
  );
  expect(partsOf(entries).map(({ part, dogr }) => [part.kind, dogr?.kind])).toEqual([["image", undefined], ["text", "answer"]]);
  expect(JSON.stringify(entries.map(redactEntry))).not.toContain(key);
});

test("answers of the user and those sent without them", () => {
  const parts = partsOf(parseCommanderTranscript(TALK));
  const [own, alone] = parts.filter(({ dogr }) => dogr?.kind === "answer");
  expect([own?.role, own?.dogr]).toEqual(["user", {
    kind: "answer", by: "user", answers: [
      { question: "Which search should the shop use?", said: ["Database search"] },
      { question: "Where should the box be?", said: ["Header", "List", "and on\n2. the start page"] },
    ],
  }]);
  expect([alone?.role, alone?.dogr]).toEqual(["note", { kind: "answer", by: "alone", after: "2 min", answers: [{ question: "Push it now?", said: ["Yes"] }] }]);
  expect(alone?.part).toMatchObject({ text: "No answer came within 2 min, so what was recommended was sent:\nPush it now?\n→ Yes" });
  // The questions they belong to are over, the last one is not.
  expect(parts.flatMap(({ dogr }) => (dogr?.kind === "ask" ? [dogr.over ?? null] : []))).toEqual(["user", "alone", null]);
  // An open one has no words, and what only begins like answers is an ordinary message.
  expect(parseAnswers("My answers:\n1. A?\n   → yes\n2. B?\n   → (no answer: decide yourself, but take this for no permission)")?.answers).toEqual([
    { question: "A?", said: ["yes"] },
    { question: "B?", said: [] },
  ]);
  for (const text of ["My answer:", "My answer: yes", "My answer:\nyes, do it", "Hello\n   → there"]) expect(parseAnswers(text)).toBeNull();
  expect(read(message("user", "My answer:\nyes, do it"))).toEqual([{ role: "user", part: { kind: "text", text: "My answer:\nyes, do it" }, dogr: undefined }]);
});

test("questions keep everything a card shows", () => {
  const first = partsOf(parseCommanderTranscript(TALK)).find(({ dogr }) => dogr?.kind === "ask");
  expect(first?.dogr).toEqual({
    kind: "ask", over: "user", questions: [
      {
        question: "Which search should the shop use?", topic: "Search", background: "It has 4,000 products.", options: [
          { label: "Database search", what: "No new service", pros: ["Small"], cons: ["Simple ranking"], recommended: "It is enough" },
          { label: "Search service", what: "A second program runs", pros: ["Better ranking"], cons: ["More work"] },
        ],
      },
      { question: "Where should the box be?", topic: "Where", several: true, options: [{ label: "Header", what: "On every page" }, { label: "List", what: "Above the products" }] },
    ],
  });
  // One that was refused asks nothing, and an unknown form is a plain step.
  expect(read(...called("ask_user", { questions: [{ question: "A?", options: [] }] }, "Two options have the same label.", true))[0]?.dogr).toEqual({
    kind: "ask", questions: [{ question: "A?", options: [] }], failed: "Two options have the same label.",
  });
  expect(read(...called("ask_user", { form: 1 }, "ok"))[0]?.dogr).toEqual({ kind: "step" });
});

test("steps, reports, screens and failures", () => {
  const parts = partsOf(parseCommanderTranscript(TALK));
  const report = parts.find(({ part }) => part.kind === "tool" && part.name === "task_report");
  expect(report?.dogr).toEqual({ kind: "step", task: "p1", outcome: "done" });
  const text = report?.part.kind === "tool" ? (report.part.result?.text ?? "") : "";
  expect(text).toStartWith("Two ways fit.\n\nChecks:\n- ✓ npm test\n\nCommits:\n- abc1234\n\nFiles:\n- plan.md\n\nAlso:\n- refused: ");
  // Longer than the ordinary limit of a result: it is there to be read.
  expect(text.length).toBeGreaterThan(3000);
  expect(parts.filter(({ dogr }) => dogr?.kind === "failed").map(({ dogr }) => dogr)).toEqual([
    { kind: "failed", line: "Not committed: the user does not want this commit. Ask how to go on.", undone: true },
    { kind: "failed", line: "fatal: no remote" },
  ]);
  expect(parts.find(({ part }) => part.kind === "tool" && part.name === "agent_read")?.part).toMatchObject({ result: { text: "$ npm test\n12 passed" } });
  // A tool nobody knows is a step with its name and its input, and a report in another form stays as it came.
  expect(parts.find(({ part }) => part.kind === "tool" && part.name === "some_plugin")).toMatchObject({ dogr: { kind: "step" }, part: { summary: "weather", result: { text: "sunny" } } });
  expect(read(...called("task_report", { task: "c1" }, "no JSON"))[0]).toMatchObject({ dogr: { kind: "step", task: "c1" }, part: { result: { text: "no JSON" } } });
});

test("a step has the facts of its sentence as fields", () => {
  const factsOf = (name: string, args: Parameters<typeof called>[1]) => read(...called(name, args, "ok"))[0]?.dogr;
  expect(factsOf("agent_answer", { task: "c1", allow: true })).toEqual({ kind: "step", task: "c1", did: "allowed" });
  expect(factsOf("agent_answer", { task: "c1" })).toEqual({ kind: "step", task: "c1", did: "refused" });
  expect(factsOf("agent_stop", { task: "c1", how: "interrupt" })).toEqual({ kind: "step", task: "c1", did: "interrupted" });
  expect(factsOf("agent_stop", { task: "c1" })).toEqual({ kind: "step", task: "c1", did: "stopped" });
  for (const name of ["worktree_add", "worktree_remove", "branch_add", "branch_switch"]) expect(factsOf(name, { branch: "a/b" })).toEqual({ kind: "step", branch: "a/b" });
  expect(factsOf("git_push", { tag: "v1" })).toEqual({ kind: "step", tag: "v1" });
  expect(factsOf("git_push", {})).toEqual({ kind: "step" });
  expect(factsOf("tag_add", { name: "v1" })).toEqual({ kind: "step", tag: "v1" });
  // The arguments of somebody else's tool can mean anything, and an odd one is left out.
  expect(factsOf("some_plugin", { branch: "a/b", tag: "v1", allow: true })).toEqual({ kind: "step" });
  expect(factsOf("branch_add", { branch: 7 })).toEqual({ kind: "step" });
  // Cut and masked like every other text.
  const long = factsOf("branch_add", { branch: "x".repeat(MAX_TEXT_CHARS) });
  expect(long?.kind === "step" && long.branch?.endsWith("x…") && long.branch.length < MAX_TEXT_CHARS).toBe(true);
  const key = `sk-test-placeholder-${"0".repeat(40)}`;
  const entries = parseCommanderTranscript(called("branch_add", { branch: key }, "ok").join("\n"));
  expect(JSON.stringify(entries)).toContain(key);
  expect(JSON.stringify(entries.map(redactEntry))).not.toContain(key);
});

test("what was not done is told from an error", () => {
  const failed = (text: string, isError: boolean) => read(...called("worktree_remove", { branch: "a/b" }, text, isError))[0]?.dogr;
  // dgrm throws some of its refusals, so the flag of pi alone does not tell them apart.
  for (const isError of [true, false]) expect(failed("Not removed: d1 is still open there.", isError)).toEqual({ kind: "failed", line: "Not removed: d1 is still open there.", undone: true });
  expect(failed("Not allowed yet: read the call first.", false)).toMatchObject({ undone: true });
  expect(failed("fatal: Not a repository", true)).toEqual({ kind: "failed", line: "fatal: Not a repository" });
  // The user agreed and git did not.
  const git = "the user wanted the uncommitted changes committed first, and git refused. The user sees why. Ask how to go on.";
  expect(failed(`Not made: ${git}`, false)).toEqual({ kind: "failed", line: `Not made: ${git}` });
  expect(read(...called("agent_start", { role: "coder" }, `Not started: ${git}`))[0]?.dogr).toEqual({ kind: "dispatch", how: "start", role: "coder", failed: `Not started: ${git}` });
});

test("a plugin's call is undone when it was refused, and its own words decide nothing", () => {
  const plugin = (text: string, isError = true) => read(...called("some_plugin", { id: 7 }, text, isError))[0]?.dogr;
  const refused = [
    "The user did not allow this call. Do not try it another way.",
    "Refused: it writes outside of the folder. Do not work around this.",
    "Refused: the call is too long to be judged by the user. Make it shorter.",
  ];
  for (const text of refused) expect(plugin(text)).toEqual({ kind: "failed", line: text, undone: true });
  for (const text of ["Not found: page 7", "Refused: connection to port 80"]) expect(plugin(text)).toEqual({ kind: "failed", line: text });
  // What a plugin gives back without an error is a result, whatever it begins with.
  expect(plugin("Not found: page 7", false)).toEqual({ kind: "step" });
});

test("a text that is cut says so", () => {
  const long = "x".repeat(MAX_TEXT_CHARS + 5);
  const [given] = read(...called("agent_start", { role: "coder", title: "T", saw: long, instruction: long }, "Started coder c1 in terminal t3."));
  if (given?.dogr?.kind !== "dispatch") throw new Error("no work");
  expect([given.dogr.instruction?.truncated, given.dogr.instruction?.text.length, given.dogr.saw?.endsWith("x…")]).toEqual([true, MAX_TEXT_CHARS, true]);
  const [report] = read(...called("task_report", { task: "c1" }, JSON.stringify({ report: { outcome: "done", summary: long } })));
  expect(report?.part).toMatchObject({ result: { truncated: true } });
  const [whole] = read(...called("task_report", { task: "c1" }, JSON.stringify({ report: { outcome: "done", summary: "y".repeat(5000) } })));
  expect(whole?.part.kind === "tool" && [whole.part.result?.text.length, whole.part.result?.truncated]).toEqual([5000, undefined]);
});

test("a later row names the turn it changes", () => {
  const reducer = createCommanderReducer();
  const added = new Set<string>();
  const changes: string[] = [];
  for (const line of TALK.split("\n")) {
    const { added: fresh, changed } = reducer.push(line);
    for (const uuid of changed) {
      expect(added.has(uuid)).toBe(true);
      changes.push(uuid);
    }
    for (const { uuid } of fresh) added.add(uuid);
  }
  // Each of the twelve results lands on its call, and each of the two answers on its question.
  expect(changes).toHaveLength(14);
});

test("rubbish and the clipped start of a file break nothing", () => {
  const lines = ["", "{", "null", "7", "[]", '{"type":"message"}', '{"type":"message","message":7}', '{"type":"custom_message","display":true,"customType":"agent-news","details":7}', '{"type":"later"}'];
  expect(parseCommanderTranscript(lines.join("\n"))).toEqual([]);
  // The result of a call that was not read.
  const [, result = ""] = called("task_report", { task: "c1" }, JSON.stringify({ report: { outcome: "done", summary: "Fine." } }));
  expect(read(result)).toMatchObject([{ role: "assistant", part: { summary: "task report", result: { text: "Fine." } }, dogr: { kind: "step", outcome: "done" } }]);
  // Any single row can be missing.
  const all = TALK.split("\n");
  for (const at of all.keys()) expect(() => parseCommanderTranscript(all.filter((_line, other) => other !== at).join("\n"))).not.toThrow();
});

test("a turn the user went back over is marked as gone", () => {
  const [one = "", two = ""] = [message("user", "first"), message("user", "second")];
  const again: JsonObject = JSON.parse(two);
  const back = JSON.stringify({ ...again, id: "other", message: { role: "user", content: "[agent news, not a message of the user] x" } });
  expect(parseCommanderTranscript([one, two, back].join("\n")).map(({ abandoned }) => abandoned)).toEqual([undefined, true, undefined]);
});

test("the mask covers every text of a card", () => {
  // Built at run time, so that nothing that looks like a key is in this file.
  const key = `sk-test-placeholder-${"0".repeat(40)}`;
  const option = { label: key, what: key, pros: [key], cons: [key], recommended: key };
  const lines = [
    ...called("agent_start", { role: key, title: key, saw: key, plan: key, instruction: key }, `Not started: ${key}`),
    row({ type: "custom_message", customType: "agent-news", display: true, content: "", details: { task: key, role: key, title: key, state: key, outcome: key } }),
    ...called("ask_user", { questions: [{ question: key, topic: key, background: key, options: [option] }] }, "ok"),
    message("user", `My answer:\n${key}\n   → ${key}`),
    ...called("task_report", { task: key, why: key }, JSON.stringify({ report: { outcome: key, summary: key, files: [key] }, plan: key, other: key })),
    ...called("git_commit", { why: key }, `Not committed: ${key}`),
  ];
  const entries = parseCommanderTranscript(lines.join("\n"));
  expect(JSON.stringify(entries).split(key).length).toBeGreaterThan(25);
  const masked = entries.map(redactEntry);
  expect(JSON.stringify(masked)).not.toContain(key);
  expect(partsOf(masked).map(({ dogr }) => dogr?.kind)).toEqual(["dispatch", "news", "ask", "answer", "step", "failed"]);
});
