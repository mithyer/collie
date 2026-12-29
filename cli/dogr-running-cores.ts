import { existsSync } from "node:fs";
import { connect } from "node:net";

import { DOGR_BACKEND_BIN, defaultDgrnSocket } from "../bridge/mux/dogr-backend/socket.ts";
import { defaultHcSocket } from "../bridge/mux/herdr-core/client.ts";
import type { HostProbe, HostProbeResult } from "../bridge/mux/host-candidates.ts";

// A COMMAND THAT ONLY LOOKS NEVER STARTS A CORE (Dogr).
//
// Asking `hc` for its machine list starts herdr-core when none is listening (seen with hc 0.1.23), and
// `dgrn` is built from the same source. `collie doctor`, `start`, `crew status` and the picker of
// `crew add` all ask for that list, so each of them brought back a core its owner had stopped. No flag
// or variable of `hc` found in its source turns this off, and its status command may start one too, so
// the socket is dialled first and the command does not run when nobody answers. The socket file alone
// proves nothing: a core that stopped can leave it behind.
//
// A stopped core then reads as an absent `hc`: no candidates and no line, which machine-list.ts already
// promises for it. A socket set in the core's own config file is not followed, as in `defaultHcSocket`;
// such a core reads as stopped and offers no candidates. A core that stops between the dial and the
// command can still be started by it: that gap is milliseconds, and only the core could close it.

/** The cores whose command line starts them, by the name of the command. */
const CORE_TOOLS = ["hc", DOGR_BACKEND_BIN] as const;

/** One of {@link CORE_TOOLS}. */
export type CoreTool = (typeof CORE_TOOLS)[number];

/** How long the dial may take. A local socket answers at once, or refuses at once. */
const DIAL_MS = 500;

/** What a probe answers for a command that is not run: the tool is not there. */
const NOT_RUN: HostProbeResult = { code: 127, stdout: "", stderr: "", found: false };

/**
 * Whether anybody accepts a connection on a local socket. Sends nothing and starts nothing.
 * @param path The socket.
 * @returns True once connected; false when it is missing, left over, or silent for {@link DIAL_MS}.
 */
// TEST:dogr-running-cores.test.ts[socketAnswers]
export function socketAnswers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    let answered = false;
    const socket = connect({ path, timeout: DIAL_MS });
    socket.once("connect", () => {
      answered = true;
      socket.destroy();
    });
    // `error` and `timeout` leave `answered` false; every way out ends in one `close`.
    socket.once("error", () => socket.destroy());
    socket.once("timeout", () => socket.destroy());
    socket.once("close", () => resolve(answered));
  });
}

/**
 * Whether the core a command would talk to is running.
 *
 * The command looks for its socket under the `HOME` it is run with. That is not always this process's own
 * home: a second instance may set `HOME` in its `.env`, so `env.HOME` wins and `home` is only the fallback.
 * @param env The environment the command is run with: it names the session, the socket and the home.
 * @param tool The command.
 * @param home The home to use when `env` has no `HOME`, or an empty one.
 * @returns True when its core accepts a connection.
 */
// TEST:dogr-running-cores.test.ts[coreRunning]
export function coreRunning(env: Readonly<Record<string, string | undefined>>, tool: CoreTool, home: string): Promise<boolean> {
  const uid = process.getuid?.() ?? 0;
  const childHome = env.HOME || home;
  return socketAnswers(tool === "hc" ? defaultHcSocket(env, uid, existsSync, childHome) : defaultDgrnSocket(env, uid, existsSync, childHome));
}

/**
 * The same probe, except that it does not ask a stopped core for its machines.
 * @param exec Where the commands run. Without `coreRunning` (a test's fake) every core counts as running.
 * @param probe The probe that runs them.
 * @returns A probe that answers "not installed" for `machine ...` of a core that is not running.
 */
// TEST:dogr-running-cores.test.ts[onlyRunningCores]
export async function onlyRunningCores(
  exec: { coreRunning?(tool: CoreTool): Promise<boolean> },
  probe: HostProbe,
): Promise<HostProbe> {
  if (exec.coreRunning === undefined) return probe;
  const stopped = new Set<string>();
  for (const tool of CORE_TOOLS) if (!(await exec.coreRunning(tool))) stopped.add(tool);
  return {
    warn: probe.warn,
    run: (tool, args, timeoutMs) => (args[0] === "machine" && stopped.has(tool) ? NOT_RUN : probe.run(tool, args, timeoutMs)),
  };
}
