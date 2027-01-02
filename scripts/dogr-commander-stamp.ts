// Release-time hooks of the commander support (bridge/dogr-commander*.ts); upstream files stay untouched in Git.
// TEST:scripts/dogr-commander-stamp.test.ts

/** Begins the first line of every block this file adds; the line says that the block is there. */
const MARKER_PREFIX = "// Dogr commander:";

/**
 * Puts a block in place of a piece of upstream text, exactly once.
 * @param source The current contents of the file.
 * @param target The upstream text; it must be there exactly once.
 * @param replacement The new text, with a marker line of its own ({@link MARKER_PREFIX}).
 * @param file The file, for the message.
 * @returns The stamped contents; contents that already hold the whole block are returned as they are.
 * @throws Error when upstream changed the text, or when only a part of the block is there.
 */
function replaceOnce(source: string, target: string, replacement: string, file: string): string {
  const marker = replacement.split("\n").find((line) => line.includes(MARKER_PREFIX));
  if (marker === undefined) throw new Error(`${file}: the Dogr commander block has no marker`);
  if (source.includes(marker)) {
    if (source.split(replacement).length !== 2) throw new Error(`${file}: partial Dogr commander stamp`);
    return source;
  }
  const found = source.split(target).length - 1;
  if (found !== 1) throw new Error(`${file}: the Dogr commander stamp expected this upstream text once, found ${found}:\n    ${target}`);
  return source.replace(target, () => replacement);
}

/**
 * Makes `dgrm` an agent name of the contract that no reader answers to.
 * @param source Upstream bridge/mux/agents.ts.
 * @returns The stamped source.
 */
export function stampCommanderAgentName(source: string): string {
  return replaceOnce(
    source,
    'export const MUX_SCREENLESS_AGENT_NAMES: readonly string[] = ["durable"];',
    `// Dogr commander: \`dgrm\` has a screen, but no reader of Collie's knows it (bridge/dogr-commander-agent.ts).
export const MUX_SCREENLESS_AGENT_NAMES: readonly string[] = ["durable", "dgrm"];`,
    "bridge/mux/agents.ts",
  );
}

/**
 * Names a commander's pane and keeps its report, for herdr-core and for dogr-backend, which uses the same mapping.
 * @param source Upstream bridge/mux/herdr-core/layout.ts.
 * @returns The stamped source.
 */
export function stampCommanderLayout(source: string): string {
  const file = "bridge/mux/herdr-core/layout.ts";
  const imported = replaceOnce(
    source,
    'import { cleanProgramStatus, type ProgramStatus } from "../program-status.ts";',
    `// Dogr commander: which pane runs it.
import { DOGR_COMMANDER_AGENT, isCommanderReport, isIdleShell, runsDogrCommander } from "../../dogr-commander-agent.ts";
import { cleanProgramStatus, type ProgramStatus } from "../program-status.ts";`,
    file,
  );
  const named = replaceOnce(
    imported,
    "  const mapped = AGENT_BY_APP.get(key);",
    `  // Dogr commander: a name of its own, never pi's.
  if (key === DOGR_COMMANDER_AGENT) return DOGR_COMMANDER_AGENT;
  const mapped = AGENT_BY_APP.get(key);`,
    file,
  );
  return replaceOnce(
    named,
    `  if (status !== null && status.app.trim() !== "") {
    // A program that names itself decides, even when Collie has no harness for the name.
    const reported = agentForApp(status.app);`,
    `  // Dogr commander: the command line names it as well, for one that is too old to report itself. What another program left on
  // the terminal is neither its state nor its words.
  if (runsDogrCommander(foreground) && !isCommanderReport(status)) return { agent: DOGR_COMMANDER_AGENT, status: "unknown" };
  // The other way round: a killed commander leaves its record behind, and the shell that is back in front is just a shell.
  if (isCommanderReport(status) && isIdleShell(foreground)) return { agent: MUX_SHELL_AGENT, status: "unknown" };
  if (status !== null && status.app.trim() !== "") {
    // A program that names itself decides, even when Collie has no harness for the name.
    const reported = agentForApp(status.app);`,
    file,
  );
}

/**
 * Keeps Walky talky, which types the messages of agents into agent panes, out of a commander's pane: it would take the message for
 * the user's, and its Enter would answer an open question. The pane is treated as before it had a name: like a shell.
 * @param source Upstream bridge/index.ts.
 * @returns The stamped source.
 */
export function stampCommanderWalky(source: string): string {
  const imported = replaceOnce(
    source,
    'import { MachineAlertStore } from "./machine-alerts.ts";',
    `// Dogr commander: its pane takes no messages of other agents.
import { DOGR_COMMANDER_AGENT } from "./dogr-commander-agent.ts";
import { MachineAlertStore } from "./machine-alerts.ts";`,
    "bridge/index.ts",
  );
  return replaceOnce(
    imported,
    "    const out = agents.map((view) => of(view, true));",
    `    // Dogr commander: no agent for Walky talky (scripts/dogr-commander-stamp.ts says why).
    const out = agents.map((view) => of(view, view.agent !== DOGR_COMMANDER_AGENT));`,
    "bridge/index.ts",
  );
}

/**
 * The same on a crew lead, for the commanders of its members: no target, and listed under the shells instead of as resting.
 * @param source Upstream bridge/walky/crew.ts.
 * @returns The stamped source.
 */
export function stampCommanderCrewWalky(source: string): string {
  const file = "bridge/walky/crew.ts";
  const imported = replaceOnce(
    source,
    'import { OLDER_MEMBER, type BorderAnswer } from "./border.ts";',
    `// Dogr commander: a member's takes no messages of other agents either.
import { DOGR_COMMANDER_AGENT } from "../dogr-commander-agent.ts";
import { OLDER_MEMBER, type BorderAnswer } from "./border.ts";`,
    file,
  );
  const targets = replaceOnce(
    imported,
    '      if (pane.kind === "shell" || seen.has(pane.paneId)) continue;',
    `      // Dogr commander: no target, like a shell.
      if (pane.kind === "shell" || pane.agent === DOGR_COMMANDER_AGENT || seen.has(pane.paneId)) continue;`,
    file,
  );
  return replaceOnce(
    targets,
    `    const shells = [...(member.body?.agents ?? []).filter((pane) => pane.kind === "shell"), ...(member.body?.shellPanes ?? [])];
    const resting = member.reachable ? (member.body?.agents ?? []).filter((pane) => pane.kind !== "shell" && rests(`,
    `    // Dogr commander: skipped as a shell, never as resting.
    const shells = [...(member.body?.agents ?? []).filter((pane) => pane.kind === "shell" || pane.agent === DOGR_COMMANDER_AGENT), ...(member.body?.shellPanes ?? [])];
    const resting = member.reachable ? (member.body?.agents ?? []).filter((pane) => pane.kind !== "shell" && pane.agent !== DOGR_COMMANDER_AGENT && rests(`,
    file,
  );
}

/**
 * Refuses a text for a commander that asks something, with upstream's own `agent_blocked` and before anything is written: Collie
 * types it blind there and presses Enter, which would answer the question. The data road is closed for it altogether, so that
 * every send is judged on the blind road.
 *
 * A text of several lines goes to a commander. Upstream refuses it for every pane without a profile, and still does for all others.
 *
 * A state that nobody knows is refused as well. In every other one its own box decides in place of upstream's signs, which take the box
 * for that of an agent without a profile and refuse. The screen is read again before Enter: once with its cursor, which shows that the box
 * took the text, and once plain, which is quick. A new question of the commander ignores keys for 500 ms, so one that opens after the quick
 * read is not answered. A form that was put aside takes keys at once when somebody opens it again at the computer: between the quick read
 * and Enter that cannot be seen, and Enter can answer it.
 * @param source Upstream bridge/surface/protocol.ts.
 * @returns The stamped source.
 */
export function stampCommanderSend(source: string): string {
  const file = "bridge/surface/protocol.ts";
  const imported = replaceOnce(
    source,
    'import { MUX_SHELL_AGENT } from "../mux/agents.ts";',
    `// Dogr commander: no text into its open question, and its own box decides otherwise.
import { DOGR_COMMANDER_AGENT } from "../dogr-commander-agent.ts";
import { COMMANDER_LOOK_MS, COMMANDER_WORDS, commanderBox, commanderBoxHolds, commanderHasText, commanderInput, commanderKeysTaken, commanderReady, commanderShown } from "../dogr-commander-box.ts";
import { MUX_SHELL_AGENT } from "../mux/agents.ts";`,
    file,
  );
  const several = replaceOnce(
    imported,
    `      const refusal = textRefusal(request, match);
      if (refusal !== null) throw refusal;`,
    `      const refusal = textRefusal(request, match);
      // Dogr commander: its box takes several lines. This refusal is the last of the rules, so a text that breaks another one never gets here.
      const taken = refusal?.reason === "multiline" && state.target.harness === DOGR_COMMANDER_AGENT && (request.mode === "send" || request.mode === "command");
      if (refusal !== null && !taken) throw refusal;`,
    file,
  );
  const data = replaceOnce(
    several,
    '    if (data === undefined) return over ? this.overDraftMiss(state, "not-linked") : null;',
    `    // Dogr commander: it has no data road; the blind road below looks at its state and its box.
    if (data === undefined || target.harness === DOGR_COMMANDER_AGENT) return over ? this.overDraftMiss(state, "not-linked") : null;`,
    file,
  );
  const anchor = "    // No profile, no sign-in field to read: a sign-in code is never typed blind (2026-11-17).";
  const asked = replaceOnce(
    data,
    anchor,
    `    // Dogr commander: Enter would press the highlighted button of its question.
    if (state.target.harness === DOGR_COMMANDER_AGENT) this.gateBlocked(state, snap);
${anchor}`,
    file,
  );
  const judged = replaceOnce(
    asked,
    `    const road = blindRoadSign(snap.rows, snap.surface);
    const sign = await this.blindMenuSign(state, snap, road !== null);`,
    `    // Dogr commander: its own state and its own box decide, and no override goes past them. Every other program is judged below.
    const commander = state.target.harness === DOGR_COMMANDER_AGENT;
    if (commander) await this.commanderFree(state, snap, lines);
    const road = commander ? null : blindRoadSign(snap.rows, snap.surface);
    const sign = commander ? null : await this.blindMenuSign(state, snap, road !== null);`,
    file,
  );
  const typed = replaceOnce(
    judged,
    "    const wrote = await this.write(state, lines, snap);",
    `    // Dogr commander: several lines go in as one paste, and a backslash at the end needs a blank behind it.
    const wrote = await this.write(state, commander ? [commanderInput(lines)] : lines, snap);`,
    file,
  );
  const unconfirmed = replaceOnce(
    typed,
    "      if (i === 0) await this.unconfirmedWrite(state, base, line, unconfirmed);",
    `      // Dogr commander: of a paste its box shows a label.
      if (i === 0) await this.unconfirmedWrite(state, base, commanderShown(line), unconfirmed);`,
    file,
  );
  const looked = replaceOnce(
    unconfirmed,
    "    await this.sleep(BLIND_SETTLE_MS);",
    `    await this.sleep(BLIND_SETTLE_MS);
    // Dogr commander: Enter only while its box holds exactly this text.
    if (commander) await this.commanderTyped(state, lines);`,
    file,
  );
  const methods = "  /** What every S0 read is held to before the mode's own rule: a held request's answer box, the manual Send's turn rule, the pane's generation. */";
  return replaceOnce(
    looked,
    methods,
    `  // Dogr commander: the two looks at its box, before the text and before Enter.
  /** Ends the send with nothing typed unless the commander reported a state without a question and its empty box has the keys. */
  private async commanderFree(state: RunState, snap: Snap, lines: readonly string[]): Promise<void> {
    const { mux, muxStatus } = this.deps;
    const refusal = (reason: SendReason, detail: string): Ended => new Ended("refused", reason, { surface: snap.surface, framed: false, offers: ["keys"], detail });
    if (!commanderHasText(lines)) throw refusal("not_free", COMMANDER_WORDS.blank);
    let box = commanderBox(snap.rows);
    if (box === "free") {
      // The whole screen is asked as well: the rows are cut where the window is split. Nothing is typed yet, so a read that does not end
      // is a refusal and never an unknown outcome.
      const look = mux.readGrid(state.target.paneId, { scope: "viewport", lines: SEND_READ_LINES, styling: "strip" });
      const whole = await this.within(state, look, this.now() + BOUNDS.s0.ms).catch(() => null);
      this.gateBlocked(state, snap);
      if (whole === null) throw refusal("bound", COMMANDER_WORDS.slow);
      // Somebody may have begun to type at the computer since the first read.
      box = !whole.ok || whole.value.partial === true || commanderKeysTaken(whole.value.text) ? "taken" : commanderBox(readRows(whole.value.text));
    }
    if (!commanderReady(muxStatus === undefined ? undefined : () => muxStatus(state.target.paneId))) throw refusal("not_free", COMMANDER_WORDS.unknown);
    if (box !== "free") throw refusal(box === "draft" ? "draft_present" : "not_free", COMMANDER_WORDS[box]);
  }

  /** Ends the send without Enter unless the box holds the text, still has the keys and nothing asks. The second read is the quick one. */
  private async commanderTyped(state: RunState, lines: readonly string[]): Promise<void> {
    const { mux, muxStatus } = this.deps;
    const { paneId } = state.target;
    const text = lines.join("\\n");
    const shown = await this.read(state, "s1");
    let ready = shown !== null && commanderBoxHolds(shown.rows, text);
    if (ready) {
      const from = this.now();
      const grid = await this.within(state, mux.readGrid(paneId, { scope: "viewport", lines: SEND_READ_LINES, styling: "strip" }));
      // The keys may have gone to the agents, which stand behind the split where the rows are cut.
      ready = grid.ok && grid.value.partial !== true && !commanderKeysTaken(grid.value.text) && commanderBoxHolds(readRows(grid.value.text), text) && this.now() - from < COMMANDER_LOOK_MS;
    }
    if (ready && commanderReady(muxStatus === undefined ? undefined : () => muxStatus(paneId))) return;
    throw new Ended("typed_not_submitted", "changed", { framed: false, offers: ["keys"], detail: COMMANDER_WORDS.changed });
  }

${methods}`,
    file,
  );
}

/**
 * Adds the routes behind Collie's gates and session resolver. The resolver also answers for a crew member (`?host=`).
 * @param source Upstream bridge/server.ts.
 * @returns The stamped source.
 */
export function stampCommanderRoute(source: string): string {
  const file = "bridge/server.ts";
  const importAnchor = 'import { parseWorktreeFolderBody, saveWorktreeFolder, worktreeFolderAnswer } from "./worktree-folder-route.ts";';
  const imported = replaceOnce(
    source,
    importAnchor,
    `// Dogr commander: the routes' answers.
import { commanderTextRefusal } from "./dogr-commander-box.ts";
import { dogrCommanderChat } from "./dogr-commander-chat.ts";
import { saysPerson } from "./dogr-commander-reader.ts";
import { dogrCommanderReplyRoute } from "./dogr-commander-reply-route.ts";
import { dogrCommanderAskRoute, dogrCommandersRoute } from "./dogr-commander-route.ts";
import { COMMANDER_START_POST_ROUTE_BUDGET_S, COMMANDER_START_READ_ROUTE_BUDGET_S, withCommanderCapability } from "./dogr-commander-start.ts";
import { dogrCommanderStartGet, dogrCommanderStartPost } from "./dogr-commander-start-route.ts";
import { dogrCommanderUpdateGet, dogrCommanderUpdatePost } from "./dogr-commander-update-route.ts";
import type { DogrWorkspaceRPC } from "./dogr-workspaces-rpc.ts";
${importAnchor}`,
    file,
  );
  const topology = replaceOnce(
    imported,
    'const TOPOLOGY_CREATES: ReadonlySet<string> = new Set(["/api/launch", "/api/workspace", "/api/tab", "/api/worktree"]);',
    `// Dogr commander: starting one creates a tab on a member, so the lead sweeps right after.
const TOPOLOGY_CREATES: ReadonlySet<string> = new Set(["/api/launch", "/api/workspace", "/api/tab", "/api/worktree", "/api/dogr/commander/start"]);`,
    file,
  );
  const capability = replaceOnce(
    topology,
    "    capabilities: { ...decl.supports },",
    `    // Dogr commander: declare start support from transport and capabilities, never from the multiplexer name.
    capabilities: withCommanderCapability(decl.supports, mux),`,
    file,
  );
  const publication = replaceOnce(
    capability,
    `interface MuxPublication {
  readonly mux: string;
  readonly capabilities: MuxCapabilityDeclaration;
  readonly logo?: string;
}`,
    `interface MuxPublication {
  readonly mux: string;
  readonly capabilities: MuxCapabilityDeclaration;
  readonly logo?: string;
  // Dogr commander: optional transport carried by adapters for the capability flag.
  readonly dogrWorkspaceCall?: DogrWorkspaceRPC["dogrWorkspaceCall"];
}`,
    file,
  );
  const routeAnchor = "    // ── Structural creates: new tab / new space (each opens a fresh shell pane) ──";
  return replaceOnce(
    stampCommanderChat(stampCommanderRules(stampCommanderReply(publication, file), file), file),
    routeAnchor,
    `    // Dogr commander: which spaces have one and which panes it directs; read only, also across a crew link.
    if (pathname === "/api/dogr/commanders" && req.method === "GET") {
      const denied = caller.gate("read");
      if (denied) return denied;
      const resolved = await caller.resolve();
      if (resolved instanceof Response) return resolved;
      return dogrCommandersRoute(resolved.herdr, cfg.redact);
    }
    // Dogr commander: whether a workspace can start one and what prerequisites are missing; read only, also across a crew link.
    if (pathname === "/api/dogr/commander/start" && req.method === "GET") {
      const denied = caller.gate("read");
      if (denied) return denied;
      server.timeout(req, COMMANDER_START_READ_ROUTE_BUDGET_S);
      const resolved = await caller.resolve();
      if (resolved instanceof Response) return resolved;
      return dogrCommanderStartGet(resolved.herdr, url.searchParams.get("workspace"));
    }
    // Dogr commander: opens a shell tab in the workspace and runs dgrm; requires write access, also across a crew link.
    if (pathname === "/api/dogr/commander/start" && req.method === "POST") {
      const denied = caller.gate("write");
      if (denied) return denied;
      server.timeout(req, COMMANDER_START_POST_ROUTE_BUDGET_S);
      const resolved = await caller.resolve();
      if (resolved instanceof Response) return resolved;
      return dogrCommanderStartPost(
        resolved.herdr,
        resolved.engine,
        req,
        { audit: caller.audit, device: caller.device(), session: resolved.name },
        { receipts: launchReceipts, typeIntoFreshShell, sendReplySteps, awaitPaneReady, settleTopology },
      );
    }
    // Dogr commander: which dgrm is installed on this computer and which is the newest; read only, also across a crew link.
    if (pathname === "/api/dogr/commander/update" && req.method === "GET") {
      const unseen = caller.gate("read");
      if (unseen) return unseen;
      server.timeout(req, COMMANDER_START_READ_ROUTE_BUDGET_S);
      const looking = await caller.resolve();
      if (looking instanceof Response) return looking;
      return dogrCommanderUpdateGet(looking.herdr);
    }
    // Dogr commander: downloads and installs the newest dgrm, which needs a device that may write.
    if (pathname === "/api/dogr/commander/update" && req.method === "POST") {
      const barred = caller.gate("write");
      if (barred) return barred;
      const updating = await caller.resolve();
      if (updating instanceof Response) return updating;
      return dogrCommanderUpdatePost(updating.herdr, req, { audit: caller.audit, device: caller.device(), session: updating.name });
    }
    // Dogr commander: the question that is open in one of them, by its pane.
    if (pathname === "/api/dogr/commander/ask" && req.method === "GET") {
      const unread = caller.gate("read");
      if (unread) return unread;
      const asking = await caller.resolve();
      if (asking instanceof Response) return asking;
      return dogrCommanderAskRoute(asking.herdr, url.searchParams.get("pane"), cfg.redact);
    }
    // Dogr commander: an answer to it, which needs a device that may write.
    if (pathname === "/api/dogr/commander/ask" && req.method === "POST") {
      const unwritten = caller.gate("write");
      if (unwritten) return unwritten;
      const answering = await caller.resolve();
      if (answering instanceof Response) return answering;
      return dogrCommanderReplyRoute(answering.herdr, req, url.searchParams.get("pane"), { audit: caller.audit, device: caller.device(), session: answering.name });
    }

${routeAnchor}`,
    file,
  );
}

/**
 * Lets the upload of a phone's rules answer with what is stored now. An upload that does not name `commanderAgents` keeps the stored
 * choice (`RulesStore.set`), and the answer has to say so.
 * @param source Upstream bridge/server.ts.
 * @param file The file, for the message.
 * @returns The stamped source.
 */
// TEST:scripts/dogr-commander-stamp.test.ts[an upload of rules is answered with what is stored]
function stampCommanderRules(source: string, file: string): string {
  return replaceOnce(
    source,
    "          return json({ rules, subscribeHosts: true }, encoding);",
    `          // Dogr commander: with the choice per commander, which an upload may leave out.
          return json({ rules: notifyRules.get(label) ?? rules, subscribeHosts: true }, encoding);`,
    file,
  );
}

/**
 * Refuses the reply route's text without Enter for a commander that asks something, does not say what it does, or gives the keys to
 * something other than its box. That text never passes the Send Protocol, where {@link stampCommanderSend} refuses all others. A crew member serves the texts of its lead through the same route.
 * @param source Upstream bridge/server.ts, with the import of `commanderTextRefusal`.
 * @param file The file, for the message.
 * @returns The stamped source.
 */
function stampCommanderReply(source: string, file: string): string {
  const context = replaceOnce(
    source,
    "  /** The state engine's hint for the binding read of this pane (paneReadHint). Absent: none. */",
    `  // Dogr commander: the pane as the engine has it now, to tell whether a text may go in. Absent: no commander.
  readonly commanderPane?: () => AgentView | undefined;
  /** The state engine's hint for the binding read of this pane (paneReadHint). Absent: none. */`,
    file,
  );
  const told = replaceOnce(
    context,
    "        return afterPaneInput(rt.engine, await replyPane(herdr, cfg, paneId, req, audit_, device, session, { ...replySendOf(rt), readHint: paneReadHint(rt.engine, paneId) }));",
    `        // Dogr commander: its pane, for the texts that do not pass the Send Protocol.
        return afterPaneInput(rt.engine, await replyPane(herdr, cfg, paneId, req, audit_, device, session, { ...replySendOf(rt), commanderPane: () => rt.engine.current().agents.find((pane) => pane.paneId === paneId), readHint: paneReadHint(rt.engine, paneId) }));`,
    file,
  );
  const anchor = "  const outcome = await sendReplySteps(herdr, paneId, txt, submit, cfg.submitKeys);";
  return replaceOnce(
    told,
    anchor,
    `  // Dogr commander: a text typed without Enter would wait in its question for the next key, or go into whatever has the keys.
  const unfit = txt === "" || send.commanderPane === undefined ? null : await commanderTextRefusal(send.commanderPane, herdr, paneId);
  if (unfit !== null) {
    audit.record({ action: "reply", paneId, session, device, detail: { submit, submitted: false, textDelivered: false, reason: unfit.reason } });
    const waiting: ActionResponse = { ok: false, textDelivered: false, ...apiError("reply.send_failed", { reason: unfit.detail }) };
    return json(waiting, ae);
  }
${anchor}`,
    file,
  );
}

/**
 * Lets the two reads and the answer cross a crew link. The reads cross for a GET alone, and as reads, so they are also tried against a
 * member that was quiet for a while. The answer is a write, with a line of its own in the lead's audit.
 * @param source Upstream bridge/crew/forward.ts.
 * @returns The stamped source.
 */
export function stampCommanderForward(source: string): string {
  const file = "bridge/crew/forward.ts";
  const listed = replaceOnce(
    source,
    "  /^accounts$/,\n];",
    `  /^accounts$/,
  // Dogr commander: the member's own commanders, what one asks, whether/how to start one, and its dgrm. A member without the route answers 404.
  /^dogr\\/(?:commanders|commander\\/(?:ask|start|update))$/,
];`,
    file,
  );
  const crossing = replaceOnce(
    listed,
    "  if (FORWARDABLE.some((re) => re.test(route))) return true;",
    `  if (FORWARDABLE.some((re) => re.test(route))) return true;
  // Dogr commander: an answer to a commander's question, starting one, and updating dgrm. No other method crosses on those routes.
  if (method === "POST" && route === "dogr/commander/ask") return true;
  if (method === "POST" && route === "dogr/commander/start") return true;
  if (method === "POST" && route === "dogr/commander/update") return true;`,
    file,
  );
  const judged = replaceOnce(
    crossing,
    '  if (route === "accounts") return "read";',
    `  if (route === "accounts") return "read";
  // Dogr commander: reads change nothing on the member; answers, starts and updates do.
  if (route === "dogr/commanders" || (/^dogr\\/commander\\/(?:ask|start|update)$/.test(route) && method === "GET")) return "read";`,
    file,
  );
  const budgeted = replaceOnce(
    judged,
    'const CREATE_ROUTES: ReadonlySet<string> = new Set(["launch", "tab", "workspace"]);',
    `// Dogr commander: starting one opens a tab and waits for a shell prompt, so it gets the create write budget.
const CREATE_ROUTES: ReadonlySet<string> = new Set(["launch", "tab", "workspace", "dogr/commander/start"]);`,
    file,
  );
  const readBudgeted = replaceOnce(
    budgeted,
    "  return PANE_SCREEN_ROUTE.test(route) ? PANE_READ_BUDGET_MS : undefined;",
    `  // Dogr commander: both ask the login shell, node and dgrm, so give the GET its own budget above the member deadline.
  if (route === "dogr/commander/start" || route === "dogr/commander/update") return COMMANDER_START_READ_BUDGET_MS;
  return PANE_SCREEN_ROUTE.test(route) ? PANE_READ_BUDGET_MS : undefined;`,
    file,
  );
  const audited = replaceOnce(
    readBudgeted,
    '  if (route === "accounts") return null;',
    `  if (route === "accounts") return null;
  // Dogr commander: the member writes the same names for an answer, a start and an update; the GET reads are not audited.
  if (route === "dogr/commander/ask") return method === "GET" ? null : "commander.answer";
  if (route === "dogr/commander/start") return method === "GET" ? null : "commander.start";
  if (route === "dogr/commander/update") return method === "GET" ? null : "commander.update";`,
    file,
  );
  const named = replaceOnce(
    audited,
    "/** The pane id a route addresses, for the lead's own audit line. `undefined` for tab/workspace. */",
    `// Dogr commander: an answer names its pane in the query, not in the route.
function answeredPane(route: string, method: string, url: URL): string | undefined {
  const pane = route === "dogr/commander/ask" && method === "POST" ? url.searchParams.get("pane") : null;
  return pane === null || pane === "" ? undefined : pane;
}

/** The pane id a route addresses, for the lead's own audit line. \`undefined\` for tab/workspace. */`,
    file,
  );
  const refused = replaceOnce(
    named,
    "        const paneId = forwardPaneId(route) ?? (ASK_ROUTE.test(route) ? await askPaneOf(req) : undefined);",
    `        // Dogr commander: the pane of an answer that is refused before the dial.
        const paneId = forwardPaneId(route) ?? answeredPane(route, req.method, url) ?? (ASK_ROUTE.test(route) ? await askPaneOf(req) : undefined);`,
    file,
  );
  const noted = replaceOnce(
    refused,
    "  const paneId = forwardPaneId(route) ?? askPane;",
    `  // Dogr commander: the pane of an answer.
  const paneId = forwardPaneId(route) ?? answeredPane(route, req.method, url) ?? askPane;`,
    file,
  );
  const kinds = replaceOnce(
    noted,
    'export type TextAnswer = "pane" | "history" | "chat" | "changes" | "files" | "sent" | "pins" | "clipboard";',
    `// Dogr commander: the last two are the list of commanders and what one of them asks.
export type TextAnswer = "pane" | "history" | "chat" | "changes" | "files" | "sent" | "pins" | "clipboard" | "commanders" | "commanderAsk";`,
    file,
  );
  const clipboard = '  if (/^pane\\/[^/]+\\/clipboard$/.test(route)) return "clipboard";';
  const texts = replaceOnce(
    kinds,
    clipboard,
    `${clipboard}
  // Dogr commander: the labels of the panes it directs, and the words of its question.
  if (route === "dogr/commanders") return "commanders";
  if (route === "dogr/commander/ask") return "commanderAsk";`,
    file,
  );
  const rowImport = 'import { LEAD_ROW_HEADER, LEAD_ROW_MARK } from "./launcher-rows.ts";';
  const imported = replaceOnce(
    texts,
    rowImport,
    `${rowImport}
// Dogr commander: says to the member that a person asked for a conversation, and gives the readiness GET its own budget.
import { markPerson } from "../dogr-commander-reader.ts";
import { COMMANDER_START_READ_BUDGET_MS } from "../dogr-commander-start.ts";`,
    file,
  );
  const row = "  if (deps.leadRow === true) headers.set(LEAD_ROW_HEADER, LEAD_ROW_MARK);";
  const marked = replaceOnce(
    imported,
    row,
    `${row}
  // Dogr commander: a read names nobody, and only a person may read a commander's conversation.
  markPerson(route, headers);`,
    file,
  );
  return replaceOnce(
    marked,
    "  const answer = deps.mask === undefined ? null : textAnswerOf(route);",
    `  // Dogr commander: what became of an answer is no text, and goes on as it came.
  const outcomeOnly = route === "dogr/commander/ask" && req.method !== "GET";
  const answer = deps.mask === undefined || outcomeOnly ? null : textAnswerOf(route);`,
    file,
  );
}

/**
 * Lets a lead that masks mask what a member says about its commanders, whatever the member did.
 * @param source Upstream bridge/crew/mask.ts.
 * @returns The stamped source.
 */
// TEST:scripts/dogr-commander-stamp.test.ts[a lead that masks sends no secret of a member's commander on]
export function stampCommanderMask(source: string): string {
  const file = "bridge/crew/mask.ts";
  const imported = replaceOnce(
    source,
    'import { copyBody } from "../pane-clipboard.ts";',
    `// Dogr commander: the mask of its two answers.
import { maskCommanderAnswer } from "../dogr-commander-mask.ts";
import { copyBody } from "../pane-clipboard.ts";`,
    file,
  );
  return replaceOnce(
    imported,
    '    case "clipboard": {',
    `    // Dogr commander: every text but the ids.
    case "commanders":
      return maskCommanderAnswer(body, "commanders");
    case "commanderAsk":
      return maskCommanderAnswer(body, "closed");
    case "clipboard": {`,
    file,
  );
}

/**
 * Lets the push layer hand the mark of the quiet rule to the phones' rules, and keeps it from the phone.
 * @param source Upstream bridge/push.ts.
 * @returns The stamped source.
 */
export function stampCommanderPush(source: string): string {
  const file = "bridge/push.ts";
  const imported = replaceOnce(
    source,
    'import { renderKind, type GateRender, type RenderGate } from "./notify-rules.ts";',
    `// Dogr commander: the mark of an alert that a commander tells of.
import type { CommanderQuiet } from "./notify-rules.ts";
import { renderKind, type GateRender, type RenderGate } from "./notify-rules.ts";`,
    file,
  );
  const field = replaceOnce(
    imported,
    "  nameParts?: PushNameParts;\n}",
    `  nameParts?: PushNameParts;
  // Dogr commander: set by bridge/dogr-commander-quiet.ts for the phones' rules. Never sent to the device.
  commander?: CommanderQuiet;
}`,
    file,
  );
  const kept = replaceOnce(
    field,
    "    const { topic, ...raw } = message;",
    `    // Dogr commander: its mark is for the gate below, not for the payload.
    const { topic, commander, ...raw } = message;`,
    file,
  );
  const judged = "        const verdict = this.gate.judge(sub.device, render, now);";
  const unshown = replaceOnce(
    kept,
    judged,
    `${judged}
        // Dogr commander: nothing was ever shown in this slot, so a later clear has nothing to close there and is not sent.
        if (verdict.act !== "send" && render.commander?.neverShown === true && this.slotOf(sub.endpoint, tag) === undefined) this.setSlot(sub.endpoint, tag, "closed");`,
    file,
  );
  return replaceOnce(
    unshown,
    "        ? { kind: renderKind(msg.titleCode), paneId: msg.paneId, session: msg.session }",
    `        ? // Dogr commander: each phone chooses whether it wants an alert that a commander tells of.
          { kind: renderKind(msg.titleCode), paneId: msg.paneId, session: msg.session, commander }`,
    file,
  );
}

/**
 * Keeps a clear from closing a notification that is newer than the clear. Clears wait {@link CLEAR_BURST_MS} for company, renders do
 * not, so a render for the same slot in that time would be closed, or dropped while it is held. Such a slot is left out of the clear
 * for the device that got the render; a clear that comes after the render counts again.
 *
 * The quiet rule makes this common, because its two coordinators share the slot of a pane, but nothing here is about commanders:
 * upstream has the same race when an agent works for less than the wait. So it stands alone and can be offered there as it is.
 * @param source Upstream bridge/push.ts.
 * @returns The stamped source.
 */
// TEST:scripts/dogr-commander-stamp.test.ts[a question right after a finish stays, although the finish is taken back on the same slot]
export function stampClearOrder(source: string): string {
  const file = "bridge/push.ts";
  const field = replaceOnce(
    source,
    "  private burstDone: Promise<void> = Promise.resolve();",
    `  private burstDone: Promise<void> = Promise.resolve();
  // Dogr commander: slot tag → the endpoints that got a newer render while the clear of that slot waits in the burst.
  private rendered = new Map<string, Set<string>>();`,
    file,
  );
  const noted = replaceOnce(
    field,
    "    if (sub.device !== undefined && this.looking(sub.device, now)) {",
    `    // Dogr commander: a clear that waits is older than this render, so it must not close it, sent or held.
    if (this.burst?.has(tag) === true) this.rendered.set(tag, (this.rendered.get(tag) ?? new Set<string>()).add(sub.endpoint));
    if (sub.device !== undefined && this.looking(sub.device, now)) {`,
    file,
  );
  const again = replaceOnce(
    noted,
    "    this.burst.delete(tag);",
    `    this.burst.delete(tag);
    // Dogr commander: this clear is newer than every render so far.
    this.rendered.delete(tag);`,
    file,
  );
  const taken = replaceOnce(
    again,
    "    const tags = [...burst.keys()];",
    `    const slots = [...burst.keys()];
    // Dogr commander: taken at once, because the next burst starts its own.
    const { rendered } = this;
    this.rendered = new Map();`,
    file,
  );
  const logged = replaceOnce(
    taken,
    '    this.log("clear", tags.length === 1 ? tags[0] : `${tags.length} slots`, verdicts);',
    `    // Dogr commander: the whole burst; each device's verdict says what it got.
    this.log("clear", slots.length === 1 ? slots[0] : \`\${slots.length} slots\`, verdicts);`,
    file,
  );
  const anchor = "      // A client that cannot take an alert back would show the clear as a message of its own. The";
  const start = "    for (const sub of this.subs.values()) {\n";
  return replaceOnce(
    logged,
    `${start}${anchor}`,
    `    // Dogr commander: each device has its own list, without the slots that hold something newer there.
${start}      const tags = slots.filter((tag) => rendered.get(tag)?.has(sub.endpoint) !== true);
      if (tags.length === 0) {
        verdicts.push(\`\${deviceName(sub)} skipped (a newer alert took the slot)\`);
        continue;
      }
${anchor}`,
    file,
  );
}

/**
 * Gives each session the coordinator with the quiet rule (bridge/dogr-commander-quiet.ts), and a crew lead a way to ask a member. A
 * crew member pushes nothing itself, so it asks its core nothing for this.
 * @param source Upstream bridge/index.ts.
 * @returns The stamped source.
 */
function stampCommanderSessions(source: string): string {
  const file = "bridge/index.ts";
  const imported = replaceOnce(
    source,
    'import { NotificationCoordinator, makeNotifySink, type NotifyClock, type NotifyDelayFor } from "./notifications.ts";',
    `// Dogr commander: the quiet rule for the agents it directs.
import { CommanderNotifications, memberDirected, sessionDirected } from "./dogr-commander-quiet.ts";
import { commanderSendStatus } from "./dogr-commander-box.ts";
import { makeNotifySink, type NotifyClock, type NotifyDelayFor } from "./notifications.ts";`,
    file,
  );
  const made = replaceOnce(
    imported,
    "  const notifications = new NotificationCoordinator(\n    clock,",
    `  // Dogr commander: what it tells of itself is quiet on each phone that did not ask for it.
  const commanderWiring = { read: crew.mode === "peer" ? undefined : sessionDirected(herdr), push, mute: herdPushGate(crew.mode, snooze), herdTag: herdTagFor(isPrimary, name), ident: { session: isPrimary ? undefined : name } };
  const notifications = new CommanderNotifications(
    commanderWiring,
    clock,`,
    file,
  );
  const removed = "  engine.onRemove((paneId) => notifications.onRemove(paneId));";
  const polled = replaceOnce(
    made,
    removed,
    `  // Dogr commander: whether one runs is read off the poll; the core is asked only when one does.
  engine.onUpdate((s) => notifications.poll(s.agents));
${removed}`,
    file,
  );
  const status = replaceOnce(
    polled,
    "          muxStatus: (paneId) => muxSendStatus(engine.current().agents.find((agent) => agent.paneId === paneId)),",
    `          // Dogr commander: a pane that is gone must not look like an error stop, which has no status here.
          muxStatus: (paneId) => commanderSendStatus(engine.current().agents.find((agent) => agent.paneId === paneId), muxSendStatus),`,
    file,
  );
  const asks = "        asks: askPush,\n      })";
  return replaceOnce(
    status,
    asks,
    `        // Dogr commander: a member says who directs whom there; one that cannot has its agents push as ever.
        commanders: (memberId) => {
          const found = crewLead?.resolve({ kind: "member", id: memberId });
          return crewLeadClient === null || found?.kind !== "peer" ? Promise.resolve(null) : memberDirected(crewLeadClient.proxy(found.link, "dogr/commanders"));
        },
${asks}`,
    file,
  );
}

/**
 * The quiet rule for the agents on a crew member, whose alerts the lead raises.
 * @param source Upstream bridge/crew/notify.ts.
 * @returns The stamped source.
 */
export function stampCommanderCrewNotify(source: string): string {
  const file = "bridge/crew/notify.ts";
  // Its place below is taken by the coordinator with the rule.
  const freed = replaceOnce(source, "  NotificationCoordinator,\n  paneClears,", "  // Dogr commander: the coordinator comes from bridge/dogr-commander-quiet.ts.\n  paneClears,", file);
  const imported = replaceOnce(
    freed,
    'import type { PushMessage } from "../push.ts";',
    `// Dogr commander: the quiet rule for the agents a member's commander directs.
import { CommanderNotifications, type DirectedBy } from "../dogr-commander-quiet.ts";
import type { PushMessage } from "../push.ts";`,
    file,
  );
  const asked = replaceOnce(
    imported,
    "  readonly asks?: AskPush;\n}",
    `  readonly asks?: AskPush;
  // Dogr commander: asks a member who directs whom there. Absent: every agent there pushes.
  readonly commanders?: (host: string) => Promise<readonly DirectedBy[] | null>;
}`,
    file,
  );
  const typed = replaceOnce(
    asked,
    "  readonly coordinator: NotificationCoordinator<H>;",
    `  // Dogr commander: the one with the quiet rule.
  readonly coordinator: CommanderNotifications<H>;`,
    file,
  );
  const polled = replaceOnce(
    typed,
    "    const diff = diffPeerAgents(entry.statuses, body.agents);",
    `    // Dogr commander: before the transitions, so that they are judged by this very body.
    entry.coordinator.pollMember(body);
    const diff = diffPeerAgents(entry.statuses, body.agents);`,
    file,
  );
  return replaceOnce(
    polled,
    "      coordinator: new NotificationCoordinator<H>(",
    `      // Dogr commander: the arguments after the first are upstream's own.
      coordinator: new CommanderNotifications<H>(
        {
          read: this.deps.commanders === undefined ? undefined : () => this.deps.commanders?.(host) ?? Promise.resolve(null),
          push: this.deps.push,
          mute: this.deps.mute,
          herdTag: crewHerdTagFor(host, true, ""),
          ident: { host },
        },`,
    file,
  );
}

/**
 * Lets the phone's Chat request read a commander's conversation. Only this one call gets the reader: neither the common registry nor
 * `paneChat` itself knows it, because notifications and other programs read through those.
 * @param source bridge/server.ts.
 * @param file The file, for the message.
 * @returns The stamped source.
 */
function stampCommanderChat(source: string, file: string): string {
  const anchor = `      if (action === "chat" && req.method === "GET")
        return paneChat(cfg, journals, live, rt.engine, herdr, paneId, url, req, rt.send === undefined ? undefined : (pane) => rt.send!.queuedOf(rt.name, pane));`;
  return replaceOnce(
    source,
    anchor,
    `      // Dogr commander: its conversation is read for this request alone, never through the common journals, and for a lead only when a person asked it.
      if (action === "chat" && req.method === "GET" && cfg.transcript && (caller.via !== "crew" || saysPerson(req.headers))) {
        const { agents: nowAgents, shellPanes: nowShells } = rt.engine.current();
        const talk = await dogrCommanderChat(herdr, [...nowAgents, ...nowShells].find((one) => one.paneId === paneId), paneId);
        if (talk instanceof Response) return secure(talk);
        if (talk !== null) return paneChat(cfg, talk.journals, talk.live, rt.engine, herdr, paneId, url, req, rt.send === undefined ? undefined : (at) => rt.send!.queuedOf(rt.name, at));
      }
${anchor}`,
    file,
  );
}

/** Every upstream file the commander support changes, with its stamp. */
export const DOGR_COMMANDER_STAMPS: readonly (readonly [string, (source: string) => string])[] = [
  ["bridge/mux/agents.ts", stampCommanderAgentName],
  ["bridge/mux/herdr-core/layout.ts", stampCommanderLayout],
  ["bridge/index.ts", (source) => stampCommanderSessions(stampCommanderWalky(source))],
  ["bridge/push.ts", (source) => stampCommanderPush(stampClearOrder(source))],
  ["bridge/crew/notify.ts", stampCommanderCrewNotify],
  ["bridge/walky/crew.ts", stampCommanderCrewWalky],
  ["bridge/surface/protocol.ts", stampCommanderSend],
  ["bridge/server.ts", stampCommanderRoute],
  ["bridge/crew/forward.ts", stampCommanderForward],
  ["bridge/crew/mask.ts", stampCommanderMask],
];
