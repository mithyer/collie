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
import { DOGR_COMMANDER_AGENT, isCommanderReport, runsDogrCommander } from "../../dogr-commander-agent.ts";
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
 * Adds the route behind Collie's read gate and session resolver. The resolver also answers for a crew member (`?host=`).
 * @param source Upstream bridge/server.ts.
 * @returns The stamped source.
 */
export function stampCommanderRoute(source: string): string {
  const file = "bridge/server.ts";
  const importAnchor = 'import { parseWorktreeFolderBody, saveWorktreeFolder, worktreeFolderAnswer } from "./worktree-folder-route.ts";';
  const imported = replaceOnce(
    source,
    importAnchor,
    `// Dogr commander: the route's answer.
import { dogrCommandersRoute } from "./dogr-commander-route.ts";
${importAnchor}`,
    file,
  );
  const routeAnchor = "    // ── Structural creates: new tab / new space (each opens a fresh shell pane) ──";
  return replaceOnce(
    imported,
    routeAnchor,
    `    // Dogr commander: which spaces have one and which panes it directs; read only, also across a crew link.
    if (pathname === "/api/dogr/commanders" && req.method === "GET") {
      const denied = caller.gate("read");
      if (denied) return denied;
      const resolved = await caller.resolve();
      if (resolved instanceof Response) return resolved;
      return dogrCommandersRoute(resolved.herdr, cfg.redact);
    }

${routeAnchor}`,
    file,
  );
}

/**
 * Lets the route cross a crew link, for a GET alone, and as a read (so it is also tried against a member that was quiet for a while).
 * @param source Upstream bridge/crew/forward.ts.
 * @returns The stamped source.
 */
export function stampCommanderForward(source: string): string {
  const file = "bridge/crew/forward.ts";
  const listed = replaceOnce(
    source,
    "  /^accounts$/,\n];",
    `  /^accounts$/,
  // Dogr commander: the member's own commanders. A member without the route answers 404, which the app reads as "not supported".
  /^dogr\\/commanders$/,
];`,
    file,
  );
  return replaceOnce(
    listed,
    '  if (route === "accounts") return "read";',
    `  if (route === "accounts") return "read";
  // Dogr commander: the list changes nothing on the member.
  if (route === "dogr/commanders") return "read";`,
    file,
  );
}

/** Every upstream file the commander support changes, with its stamp. */
export const DOGR_COMMANDER_STAMPS: readonly (readonly [string, (source: string) => string])[] = [
  ["bridge/mux/agents.ts", stampCommanderAgentName],
  ["bridge/mux/herdr-core/layout.ts", stampCommanderLayout],
  ["bridge/index.ts", stampCommanderWalky],
  ["bridge/server.ts", stampCommanderRoute],
  ["bridge/crew/forward.ts", stampCommanderForward],
];
