// The conversation of a commander (`dgrm`, dogr-pi-commander) as turns of the Chat view. pi writes the log, so pi's own reader does the
// reading; this file says what a row means for the user: work given to agents, news of them, questions, answers, steps and failures.
//
// Every part keeps a plain sentence in the fields every client knows, and gets the same facts in a field `dogr` of its own. That field
// sits INSIDE the part, because the mask (`redactEntry`) walks the parts and nothing around them, here and on a crew lead.
// What is not recognised stays as pi's reader draws it. Read against dogr-pi-commander 0.9.27 and pi 1.11.0.
// TEST:bridge/dogr-commander-journal.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module parses untrusted log rows. */
import { createPiReducer } from "./journal/pi.ts";
import { type Reduction, type RowReducer, NO_CHANGE, parseWith, PENDING_MAX, rememberPending } from "./journal/reduce.ts";
import { clamp, type Clamped, MAX_RESULT_CHARS, MAX_TEXT_CHARS, stripAnsi } from "./journal/text.ts";
import type { TranscriptEntry, TranscriptPart } from "./journal/types.ts";
import type { JsonObject, JsonValue } from "./json.ts";

/** What news means for the user: the sorting of `senseOf` in dgrm's src/ui/talk.ts. */
export type NewsSense = "good" | "bad" | "attention" | "plain";

/** One option of a question. */
export interface DogrOption {
  readonly label: string;
  /** What happens then. */
  readonly what?: string;
  readonly pros?: readonly string[];
  readonly cons?: readonly string[];
  /** Why the commander recommends it; absent for the others. */
  readonly recommended?: string;
}

/** One question the commander asked. */
export interface DogrQuestion {
  readonly question: string;
  readonly topic?: string;
  readonly background?: string;
  /** Whether several options can be chosen together. */
  readonly several?: true;
  readonly options: readonly DogrOption[];
}

/** One answer; `said` is empty for a question that was left open. */
export interface DogrAnswer {
  readonly question: string;
  readonly said: readonly string[];
}

/** What `agent_answer` and `agent_stop` did. */
export type DogrDecision = "allowed" | "refused" | "interrupted" | "stopped";

/**
 * What a part is, for a client that draws cards. Kinds and fields are only ever added: a client draws the part's plain text for a kind
 * it does not know. A text cut here ends in `…`; the two long ones say it with `truncated`.
 */
export type DogrContent =
  /** Work given to an agent. It waits as long as the part has no `result`; `failed` says why nothing was given. */
  | {
      readonly kind: "dispatch";
      readonly how: "start" | "send" | "reopen";
      readonly role?: string;
      readonly task?: string;
      readonly title?: string;
      readonly saw?: string;
      readonly plan?: string;
      readonly instruction?: Clamped;
      readonly failed?: string;
    }
  /** Something happened to an agent. `question` is the number of a tool call that waits, `late` the minutes it is at work. */
  | {
      readonly kind: "news";
      readonly task: string;
      readonly sense: NewsSense;
      readonly role?: string;
      readonly title?: string;
      readonly state?: string;
      readonly outcome?: string;
      readonly late?: number;
      readonly question?: number;
    }
  /** Questions to the user; `over` says who answered. */
  | { readonly kind: "ask"; readonly questions: readonly DogrQuestion[]; readonly over?: "user" | "alone"; readonly failed?: string }
  /** The answers to them. `alone`: dgrm sent what was recommended, because nobody answered within `after`. */
  | { readonly kind: "answer"; readonly by: "user" | "alone"; readonly after?: string; readonly answers: readonly DogrAnswer[] }
  /**
   * Any other tool call. `branch` and `tag` are what it is about, `did` is what was decided about an agent: the same facts as in the part's
   * sentence, for a client that writes the sentence in another language.
   */
  | {
      readonly kind: "step";
      readonly task?: string;
      readonly why?: string;
      readonly outcome?: string;
      readonly branch?: string;
      readonly tag?: string;
      readonly did?: DogrDecision;
    }
  /**
   * A tool call that did not do what it was called for. `undone`: nothing broke, dgrm left it undone and says why, mostly because the user
   * refused it; without the mark it is an error.
   */
  | { readonly kind: "failed"; readonly line: string; readonly task?: string; readonly undone?: true }
  /** The model stopped with this error, or was interrupted. */
  | { readonly kind: "stopped"; readonly how: "error" | "aborted" };

/** A part with the commander's own field. */
export type DogrPart = TranscriptPart & { dogr?: DogrContent };
type ToolPart = Extract<TranscriptPart, { kind: "tool" }>;

/**
 * How the program begins what it says in a message, which means nothing to a person. Every version of dgrm has written exactly this. A looser
 * form would take words of the user for the program's: they may well write `[note of dgrm] why did this fire?`.
 */
const MARK = /^\[(?:agent news|note of dgrm), not a message of the user\]\s*/u;
/** The first line above answers that were sent without the user (`aloneText` in src/unattended.ts). */
const ALONE = /^\[note of dgrm, not a message of the user\] The user did not answer this form within (\d+ (?:s|min))\./u;
/** What stands for an answer to a question that was left open (`OPEN` in src/questions.ts). */
const OPEN_ANSWER = "(no answer: decide yourself";
/** Before every answer (`answersText` in src/questions.ts). */
const ARROW = "   → ";
/** How a tool of dgrm begins its result when it did nothing. A tool of somebody else means an error with the same words ("Not found: ..."). */
const NOT_DONE = /^Not [a-z]+(?: yet)?:/u;
/** What such a result says when the user agreed and git did not (`settle` in extensions/commander.ts): that is an error. */
const GIT_REFUSED = /^[^\n]*, and git refused\./u;
/** The whole result of a plugin's call that the user or dgrm refused (`tool_call` in extensions/commander.ts); the plugin never ran. */
const CALL_REFUSED = /^(?:The user did not allow this call\. |Refused: (?:[\s\S]* Do not work around this\.$|the call is too long to be judged ))/u;
/** The start of the result of `agent_start`, the only place of a new task's id. */
const STARTED = /^Started ([a-z]+) ([A-Za-z0-9._-]{1,64}) in terminal /u;
/** Letters that draw nothing or turn the direction of a text. */
const UNSAFE = /[^\P{Cc}\n\t]|[\u202A-\u202E\u2066-\u2069]/gu;
/** The tools that give work to an agent. */
const DISPATCHES: ReadonlyMap<string, "start" | "send" | "reopen"> = new Map([
  ["agent_start", "start"],
  ["agent_send", "send"],
  ["agent_reopen", "reopen"],
]);
/** The message roles pi's reader knows; it would take any other for the user. */
const KNOWN_ROLES: ReadonlySet<JsonValue | undefined> = new Set(["user", "assistant", "toolResult", "bashExecution", "system"]);

/** Narrows a parsed value to a JSON object. */
function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A text without escapes and without letters nobody sees. */
function clean(value: JsonValue | undefined): string {
  return typeof value === "string" ? stripAnsi(value).replace(UNSAFE, "").trim() : "";
}

/** A short text for a card; one that is cut says so with its last letter. */
function short(value: JsonValue | undefined): string | undefined {
  const { text, truncated } = clamp(clean(value), MAX_RESULT_CHARS);
  if (text === "") return undefined;
  return truncated === true ? `${text}…` : text;
}

/** The same on one line. */
function line(value: JsonValue | undefined): string | undefined {
  return short(value)?.replace(/\s+/gu, " ");
}

/** The first line of a text. */
function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? "";
}

/** The fields that are there. */
function present<T extends object>(fields: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  // SAFETY: what is left out is what `Exclude` takes away; a caller's type marks such a field as optional.
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}

/** The text of a message's content. */
function textOf(content: JsonValue | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => (isObject(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("\n\n");
}

/** A list, or nothing for an empty one. */
function some(list: string[]): string[] | undefined {
  return list.length > 0 ? list : undefined;
}

/** The lines of a list of texts; what is no text is left out. */
function linesOf(list: JsonValue | undefined): string[] {
  return Array.isArray(list) ? list.flatMap((one) => line(one) ?? []) : [];
}

/** A list under its name, or nothing for an empty one. */
function listed(name: string, items: readonly string[]): string {
  return items.length > 0 ? `${name}:\n${items.map((one) => `- ${one}`).join("\n")}` : "";
}

/** The row as a note with this text, in the same place of the branch. */
function noteRow(row: JsonObject, text: string): JsonObject {
  return { type: "custom_message", id: row.id ?? null, parentId: row.parentId ?? null, timestamp: row.timestamp ?? null, display: true, content: text };
}

/** Reads the questions of `ask_user`; `null` when there is none in the known form. */
function questionsOf(value: JsonValue | undefined): DogrQuestion[] | null {
  if (!Array.isArray(value)) return null;
  const questions = value.flatMap((one): DogrQuestion[] => {
    const question = isObject(one) ? line(one.question) : undefined;
    if (!isObject(one) || question === undefined) return [];
    const options = (Array.isArray(one.options) ? one.options : []).flatMap((each): DogrOption[] => {
      const label = isObject(each) ? line(each.label) : undefined;
      if (!isObject(each) || label === undefined) return [];
      return [present({ label, what: line(each.what), pros: some(linesOf(each.pros)), cons: some(linesOf(each.cons)), recommended: line(each.recommended) })];
    });
    const several = one.several === true ? (true as const) : undefined;
    return [present({ question, topic: line(one.topic), background: short(one.background), several, options })];
  });
  return questions.length > 0 ? questions : null;
}

/**
 * Reads the answers out of the message dgrm makes of a form.
 * @param text The message.
 * @returns The answers and who gave them; `null` for every other message, also one that only begins like it.
 */
// TEST:bridge/dogr-commander-journal.test.ts[answers of the user and those sent without them]
export function parseAnswers(text: string): Extract<DogrContent, { kind: "answer" }> | null {
  const [head = "", ...lines] = text.split("\n");
  const after = ALONE.exec(head)?.[1];
  if (after === undefined && head !== "My answer:" && head !== "My answers:") return null;
  const found: { question: string; said: string[] }[] = [];
  // Several questions have numbers. An answer in the user's own words can have further lines, and those can begin with a number too:
  // only the next number counts, and only when an answer to it follows at all.
  const numbered = lines[0]?.startsWith("1. ") === true && (head === "My answers:" || lines.some((one) => one.startsWith("2. ")));
  for (const [at, one] of lines.entries()) {
    const now = found.at(-1);
    const number = `${found.length + 1}. `;
    const begins = now === undefined || (numbered && now.said.length > 0 && one.startsWith(number) && lines.slice(at + 1).some((next) => next.startsWith(ARROW)));
    if (begins) found.push({ question: numbered ? one.slice(number.length) : one, said: [] });
    else if (one.startsWith(ARROW)) now.said.push(one.slice(ARROW.length));
    else if (now.said.length > 0) now.said.push(`${now.said.pop() ?? ""}\n${one}`);
    else now.question += `\n${one}`;
  }
  if (found.length === 0 || found.some(({ said }) => said.length === 0)) return null;
  const answers = found.map(({ question, said }) => ({
    question: line(question) ?? "",
    said: said.filter((one) => !one.startsWith(OPEN_ANSWER)).flatMap((one) => short(one) ?? []),
  }));
  return after === undefined ? { kind: "answer", by: "user", answers } : { kind: "answer", by: "alone", after, answers };
}

/** The answers as a person reads them. */
function answersText(answers: readonly DogrAnswer[]): string {
  return answers.map(({ question, said }) => [question, ...(said.length > 0 ? said : ["(no answer)"]).map((one) => `→ ${one}`)].join("\n")).join("\n");
}

/** What news means for the user (`senseOf` in dgrm's src/ui/talk.ts). */
function senseOf({ question, late, state, outcome, finished }: JsonObject): NewsSense {
  // Closed after its work was over: nothing is lost, although its state is "gone" as well.
  if (finished === true) return "plain";
  // A debugger that found something did its work well; what it found has to be mended.
  if (typeof question === "number" || typeof late === "number") return "attention";
  if (outcome === "question" || outcome === "rejected" || state === "silent" || state === "unreported") return "attention";
  if (outcome === "failed" || state === "error" || state === "gone") return "bad";
  return outcome === "done" ? "good" : "plain";
}

/** What an agent did, by its state (`newsLine` in dgrm's src/ui/talk.ts). */
const STATES: ReadonlyMap<string, string> = new Map([
  ["report", "handed in a report"],
  ["silent", "stopped without a report"],
  ["stopped", "was interrupted"],
  ["error", "stopped because its model failed"],
  ["user", "finished what you asked it"],
  ["unreported", "stopped after you typed there; its instruction has no report yet"],
  ["working", "is working"],
  ["gone", "is gone: its pi was closed"],
]);

/** An agent as a sentence names it. */
function agentName(role: string | undefined, task: string | undefined, title: string | undefined): string {
  return [role, task, title === undefined ? undefined : `(${title})`].filter((word) => word !== undefined).join(" ");
}

/** Reads news of an agent; `null` when it names none. */
function newsOf(details: JsonObject): { readonly text: string; readonly dogr: Extract<DogrContent, { kind: "news" }> } | null {
  const task = line(details.task);
  if (task === undefined) return null;
  const [role, title, state, outcome] = [line(details.role), line(details.title), line(details.state), line(details.outcome)];
  const late = typeof details.late === "number" ? details.late : undefined;
  const question = typeof details.question === "number" ? details.question : undefined;
  const who = agentName(role, task, title);
  const ended = outcome === undefined ? "" : `: ${outcome === "rejected" ? "found problems" : outcome}`;
  let text = `${who} ${STATES.get(state ?? "") ?? state ?? "has news"}${ended}.`;
  if (late !== undefined) text = `${who} has been working for more than ${late} minutes and still works.`;
  if (question !== undefined) text = `${who} waits for the commander to allow a tool call.`;
  return { text, dogr: present({ kind: "news" as const, task, sense: senseOf(details), role, title, state, outcome, late, question }) };
}

/** What a tool call of the commander does, as a sentence (`step` in dgrm's src/ui/talk.ts); undefined for a tool of somebody else. */
function stepText(name: string, args: JsonObject): string | undefined {
  const task = line(args.task) ?? "an agent";
  const branch = line(args.branch) ?? "a branch";
  const tag = line(args.tag);
  switch (name) {
    case "space_status": return "Looked at the space";
    case "project_facts": return "Looked at the project";
    case "agent_answer": return `${args.allow === true ? "Allowed" : "Refused"} a tool call of ${task}`;
    case "agent_stop": return `${args.how === "interrupt" ? "Interrupted" : "Stopped"} ${task}`;
    case "agent_read": return `Looked at the screen of ${task}`;
    case "task_report": return `Read the report of ${task}`;
    case "pane_read": return "Asked to read one of your panes";
    case "review_skip": return `Left out the check of ${task}`;
    case "worktree_add": return `Made a worktree for ${branch}`;
    case "worktree_remove": return `Removed the worktree of ${branch}`;
    case "branch_add": return `Made the branch ${branch}`;
    case "branch_switch": return `Switched to the branch ${branch}`;
    case "git_commit": return "Prepared a commit";
    case "git_push": return tag === undefined ? "Prepared a push" : `Prepared the push of the tag ${tag}`;
    case "git_pull": return "Got the news of the remote";
    case "tag_add": return `Made the tag ${line(args.name) ?? ""}`.trimEnd();
    default: return undefined;
  }
}

/** Whether a tool is one of the commander's own. */
function isOwnTool(name: string): boolean {
  return DISPATCHES.has(name) || name === "ask_user" || stepText(name, {}) !== undefined;
}

/**
 * Whether the result of a call that did nothing says that it was refused or left out, in contrast to an error.
 * @param name The tool.
 * @param text Its result.
 * @param isError Whether pi marked the result as an error; a refused call of a plugin always is.
 */
function isUndone(name: string, text: string, isError: boolean): boolean {
  if (!isOwnTool(name)) return isError && CALL_REFUSED.test(text);
  return NOT_DONE.test(text) && !GIT_REFUSED.test(text);
}

/** What a step's sentence is about. */
type StepFacts = Pick<Extract<DogrContent, { kind: "step" }>, "branch" | "tag" | "did">;

/** The facts in the sentence of {@link stepText}, as fields; empty for a tool of somebody else, whose arguments can mean anything. */
function stepFacts(name: string, args: JsonObject): StepFacts {
  switch (name) {
    case "agent_answer": return { did: args.allow === true ? "allowed" : "refused" };
    case "agent_stop": return { did: args.how === "interrupt" ? "interrupted" : "stopped" };
    case "worktree_add":
    case "worktree_remove":
    case "branch_add":
    case "branch_switch": return present({ branch: line(args.branch) });
    case "git_push": return present({ tag: line(args.tag) });
    case "tag_add": return present({ tag: line(args.name) });
    default: return {};
  }
}

/** Parses a text that should be JSON. */
function jsonOf(text: string): JsonValue | undefined {
  try {
    // SAFETY: what JSON.parse returns is a JsonValue by construction.
    return JSON.parse(text) as JsonValue;
  } catch {
    return undefined;
  }
}

/** The report in a result of `task_report`, as a person reads it; `null` when it holds none in the known form. */
function reportOf(text: string): { readonly text: string; readonly outcome?: string } | null {
  const found = jsonOf(text);
  if (!isObject(found) || !isObject(found.report)) return null;
  // What the program adds (refused calls, unchecked changes and the like) has many forms and stays as it is; the agent is on the card.
  const { agent: _agent, report, plan, ...rest } = found;
  const outcome = line(report.outcome);
  const checks = (Array.isArray(report.checks) ? report.checks : []).flatMap((one) => {
    const command = isObject(one) ? line(one.command) : undefined;
    return isObject(one) && command !== undefined ? [`${one.passed === true ? "✓" : "✕"} ${command}`] : [];
  });
  const facts = Object.entries(rest).filter(([, value]) => !(Array.isArray(value) && value.length === 0));
  const blocks = [
    clean(report.summary),
    clean(report.question),
    listed("Checks", checks),
    listed("Commits", linesOf(report.commits)),
    listed("Files", linesOf(report.files)),
    listed("Also", facts.map(([name, value]) => `${name}: ${clean(JSON.stringify(value))}`)),
    clean(plan),
  ].filter((block) => block !== "");
  return blocks.length === 0 ? null : present({ text: blocks.join("\n\n"), outcome });
}

/** The screen in a result of `agent_read`; `null` in any other form. */
function screenOf(text: string): string | null {
  const at = text.indexOf("\n");
  const screen = text.startsWith("Screen of ") && at !== -1 ? jsonOf(text.slice(at + 1)) : undefined;
  return typeof screen === "string" ? screen : null;
}

/** One tool call that is drawn, with the name it was called by. */
interface Call {
  readonly name: string;
  readonly part: ToolPart & { dogr?: DogrContent };
}

/**
 * Makes the reader of one conversation of a commander.
 * @returns A reducer for one window, as every journal adapter gives one.
 */
// TEST:bridge/dogr-commander-journal.test.ts
export function createCommanderReducer(): RowReducer {
  const pi = createPiReducer();
  /** The calls whose result has not come. */
  const calls = new Map<string, Call>();
  /** What is known of each task, because a later instruction names its id alone. */
  const tasks = new Map<string, { role?: string; title?: string }>();
  /** The questions nobody has answered yet, with the turn they stand in. */
  let asked: { readonly part: Call["part"]; readonly uuid: string }[] = [];

  /** Remembers what is known of a task; what is not known now stays as it was. */
  function learn(task: string, role: string | undefined, title: string | undefined): void {
    rememberPending(tasks, task, { ...tasks.get(task), ...present({ role, title }) });
  }

  /** Draws a new tool call. */
  function drawCall(part: Call["part"], args: JsonObject, uuid: string): void {
    const { name } = part;
    const how = DISPATCHES.get(name);
    const task = line(args.task);
    if (how !== undefined) {
      const known = task === undefined ? undefined : tasks.get(task);
      const role = line(args.role) ?? known?.role;
      const title = line(args.title) ?? known?.title;
      const text = clean(args.instruction);
      const instruction = text === "" ? undefined : clamp(text, MAX_TEXT_CHARS);
      part.dogr = present({ kind: "dispatch" as const, how, role, task, title, saw: short(args.saw), plan: short(args.plan), instruction });
      const who = agentName(role, task, title);
      part.summary = { start: `Starting a ${who}`, send: `Sending ${who} a new instruction`, reopen: `Opening ${who} again` }[how];
      part.call = present({ kind: "task" as const, agent: role, summary: [task, title].filter((word) => word !== undefined).join(" · ") || part.summary });
      return;
    }
    if (name === "ask_user") {
      const questions = questionsOf(args.questions);
      if (questions !== null) {
        part.dogr = { kind: "ask", questions };
        part.summary = questions.map(({ question }) => question).join(" · ");
        // A question can be asked again; its answer then ends the older turn as well.
        asked.push({ part, uuid });
        return;
      }
    }
    const summary = stepText(name, args);
    if (summary !== undefined) {
      part.summary = summary;
      part.call = { kind: "other", name, summary };
    }
    part.dogr = present({ kind: "step" as const, task, why: short(args.why) ?? short(args.reason), ...stepFacts(name, args) });
  }

  /** Adds what the result of a call says. */
  function drawResult({ name, part }: Call, text: string, isError: boolean): void {
    const dogr = part.dogr;
    const undone = isUndone(name, text, isError);
    const failed = isError || undone || (isOwnTool(name) && NOT_DONE.test(text)) ? (line(firstLine(text)) ?? "The tool failed.") : undefined;
    if (failed !== undefined) {
      if (dogr?.kind === "dispatch" || dogr?.kind === "ask") part.dogr = { ...dogr, failed };
      else part.dogr = present({ kind: "failed" as const, line: failed, task: dogr?.kind === "step" ? dogr.task : undefined, undone: undone ? (true as const) : undefined });
      asked = asked.filter((one) => one.part !== part);
      return;
    }
    if (dogr?.kind === "dispatch") {
      const [, role, task] = STARTED.exec(text) ?? [];
      const id = task ?? dogr.task;
      if (id === undefined) return;
      learn(id, dogr.role ?? role, dogr.title);
      if (dogr.task !== undefined) return;
      part.dogr = { ...dogr, task: id };
      part.summary = `Started ${agentName(dogr.role, id, dogr.title)}`;
      if (part.call?.kind === "task") part.call.summary = [id, dogr.title].filter((word) => word !== undefined).join(" · ");
      return;
    }
    if (part.result === undefined) return;
    const report = name === "task_report" ? reportOf(text) : null;
    const screen = name === "agent_read" ? screenOf(text) : null;
    if (report !== null) {
      part.result = { ...part.result, truncated: undefined, ...clamp(report.text, MAX_TEXT_CHARS) };
      if (report.outcome !== undefined && dogr?.kind === "step") part.dogr = { ...dogr, outcome: report.outcome };
    } else if (screen !== null) {
      part.result = { ...part.result, truncated: undefined, ...clamp(clean(screen), MAX_RESULT_CHARS) };
    }
    if (part.result.truncated === undefined) delete part.result.truncated;
  }

  /** Marks the questions these answers belong to as over. */
  function settleAsked(answer: Extract<DogrContent, { kind: "answer" }>, changed: Set<string>): void {
    const answered = new Set(answer.answers.map(({ question }) => question));
    asked = asked.filter(({ part, uuid }) => {
      if (part.dogr?.kind !== "ask" || !part.dogr.questions.some(({ question }) => answered.has(question))) return true;
      part.dogr = { ...part.dogr, over: answer.by };
      changed.add(uuid);
      return false;
    });
  }

  /** Reads a row as pi's reader does and puts this content on its first part that is no picture: the mask reads only the address of one. */
  function drawAs(row: JsonObject, dogr: DogrContent | undefined): Reduction {
    const drawn = pi.push(JSON.stringify(row));
    const part: DogrPart | undefined = drawn.added[0]?.parts.find(({ kind }) => kind !== "image");
    if (part !== undefined && dogr !== undefined) part.dogr = dogr;
    return drawn;
  }

  /** A message of the extension. */
  function custom(row: JsonObject, from: JsonObject): Reduction {
    // A note, so that pi's reader hides it whatever its role was.
    if (from.display !== true) return drawAs({ ...noteRow(row, ""), display: false }, undefined);
    const text = textOf(from.content);
    if (from.customType === "agent-news") {
      const news = isObject(from.details) ? newsOf(from.details) : null;
      if (news !== null) {
        learn(news.dogr.task, news.dogr.role, news.dogr.title);
        return drawAs(noteRow(row, news.text), news.dogr);
      }
      // Without details it reminds the model of a decision. The window of dgrm does not show it either.
      if (from.details === undefined && MARK.test(text)) return drawAs({ ...noteRow(row, ""), display: false }, undefined);
    }
    return drawAs(noteRow(row, text.replace(MARK, "")), undefined);
  }

  /** A message with the role of the user, whoever wrote it. */
  function said(row: JsonObject, message: JsonObject): Reduction {
    const text = textOf(message.content);
    const answer = parseAnswers(text);
    // A mark with nothing behind it is shown as it is: no text with the role of the user is ever dropped.
    if (answer === null) return MARK.test(text) ? drawAs(noteRow(row, text.replace(MARK, "") || text), undefined) : drawAs(row, undefined);
    const plain = `No answer came within ${answer.after ?? ""}, so what was recommended was sent:\n${answersText(answer.answers)}`;
    const drawn = answer.by === "user" ? drawAs(row, answer) : drawAs(noteRow(row, plain), answer);
    const changed = new Set(drawn.changed);
    settleAsked(answer, changed);
    return { ...drawn, changed: [...changed] };
  }

  /** A message of the model, without its thinking, which dgrm does not show either. */
  function spoken(row: JsonObject, message: JsonObject): Reduction {
    const blocks = Array.isArray(message.content) ? message.content.filter((block) => !isObject(block) || block.type !== "thinking") : message.content;
    const drawn = pi.push(JSON.stringify({ ...row, message: { ...message, content: blocks ?? null } }));
    const args = new Map<string, JsonObject>();
    for (const block of Array.isArray(blocks) ? blocks : []) {
      if (isObject(block) && block.type === "toolCall" && typeof block.id === "string") args.set(block.id, isObject(block.arguments) ? block.arguments : {});
    }
    for (const entry of drawn.added) {
      for (const one of entry.parts) {
        const part: DogrPart = one;
        if (part.kind === "tool") {
          drawCall(part, args.get(part.id ?? "") ?? {}, entry.uuid);
          if (part.id !== undefined) rememberPending(calls, part.id, { name: part.name, part });
        } else if (entry.role === "note") {
          part.dogr = { kind: "stopped", how: message.stopReason === "aborted" ? "aborted" : "error" };
        }
      }
    }
    if (asked.length > PENDING_MAX) asked = asked.slice(-PENDING_MAX);
    return drawn;
  }

  /** The result of a tool, which lands on its call. */
  function result(row: JsonObject, message: JsonObject): Reduction {
    const drawn = pi.push(JSON.stringify(row));
    const id = typeof message.toolCallId === "string" ? message.toolCallId : "";
    let call = calls.get(id);
    calls.delete(id);
    if (call === undefined) {
      // The call is older than what was read, so pi's reader drew the result alone.
      const part: DogrPart | undefined = drawn.added[0]?.parts[0];
      if (part?.kind !== "tool") return drawn;
      if (part.summary === "") part.summary = part.name.replaceAll("_", " ");
      part.dogr = { kind: "step" };
      call = { name: part.name, part };
    }
    drawResult(call, clean(textOf(message.content)), message.isError === true);
    return drawn;
  }

  function push(text: string): Reduction {
    const row = jsonOf(text);
    if (!isObject(row)) return NO_CHANGE;
    if (row.type === "custom_message") return custom(row, row);
    if (row.type !== "message" || !isObject(row.message)) return drawAs(row, undefined);
    const { message } = row;
    if (message.role === "assistant") return spoken(row, message);
    if (message.role === "toolResult") return result(row, message);
    if (message.role === "user") return said(row, message);
    // pi's reader would take a role it does not know for the user.
    return KNOWN_ROLES.has(message.role) ? drawAs(row, undefined) : custom(row, { display: true, ...message });
  }

  return { push, unknowns: pi.unknowns, queued: pi.queued };
}

/**
 * Reads a whole conversation at once.
 * @param text The session file, or the end of it.
 * @returns Its turns.
 */
export function parseCommanderTranscript(text: string): TranscriptEntry[] {
  return parseWith(createCommanderReducer(), text);
}
