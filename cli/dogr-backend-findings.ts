import { DOGR_BACKEND_BIN, DOGR_BACKEND_FULL_BIN, DOGR_BACKEND_MUX, dgrnSocketFor } from "../bridge/mux/dogr-backend/socket.ts";
import { dogrBackendInPlaceOfTui, lookForDogrBackend } from "../bridge/mux/dogr-backend/pick.ts";
import { HERDR_CORE_MUX } from "../bridge/mux/herdr-core/adapter.ts";
import { HC_GENERATION, readHcCore, type HcCoreReading } from "../bridge/mux/herdr-core/client.ts";
import { muxEndpointVar } from "../bridge/mux/registry.ts";
import type { CliContext, EnvVars } from "./context.ts";
import { bad, ok, warn, type Finding } from "./finding.ts";
import { HC_DIAL_MS, type HerdrCoreDoctorDeps } from "./herdr-core-findings.ts";
import { pickHostOf, type MuxChoiceDeps, type MuxDecision, type MuxProbeDeps, type MuxSighting } from "./mux.ts";
import { PROBE_MS, type MuxListDeps, type Presence } from "./mux-list.ts";

/** Remedy printed when the dogr-backend socket is missing or silent. */
const START_DGRN_CORE =
  "start the core with `dgrn server start`, or name the session with DGRN_SESSION, then `collie restart`";

/** Session and socket overrides passed through into a supervised unit. */
export interface CoreEndpointSpec {
  /** Session name (`HC_SESSION` or `DGRN_SESSION`), or empty for default. */
  readonly session: string;
  /** Explicit socket override (`HC_SOCKET` or `DGRN_SOCKET`), or empty for default. */
  readonly socket: string;
}

/**
 * Doctor checks for an install driving `dogr-backend`: `dgrn-socket` and `dgrn-version`.
 *
 * Mirrors `herdrCoreFindings` in `./herdr-core-findings.ts`.
 * @param deps Doctor environment, subprocess, filesystem, endpoint, and optional dial seam.
 * @returns The two findings.
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts[dogrBackendFindings]
 */
export async function dogrBackendFindings(deps: HerdrCoreDoctorDeps): Promise<Finding[]> {
  return [await dgrnSocket(deps), dgrnVersion(deps)];
}

/** Probe the dogr-backend socket with `hello` and `server.status`. */
async function dgrnSocket(deps: HerdrCoreDoctorDeps): Promise<Finding> {
  const socket = dgrnSocketFor(deps.endpoint, deps.env);
  if (!deps.files.exists(socket)) {
    return bad(
      "dgrn-socket",
      `no dogr-backend socket at ${socket}, and everything the bridge shows comes through it`,
      START_DGRN_CORE,
    );
  }
  try {
    const core = await (deps.dial ?? readHcCore)(socket, HC_DIAL_MS);
    const terminals = `${String(core.live)} live terminal${core.live === 1 ? "" : "s"}`;
    if (core.generation !== HC_GENERATION) {
      return bad(
        "dgrn-socket",
        `${socket}: dogr-backend ${core.version} speaks protocol generation ${String(core.generation)}, and this Collie speaks ${String(HC_GENERATION)}`,
        "update Collie or dogr-backend so the two match",
      );
    }
    return ok("dgrn-socket", `${socket}: dogr-backend ${core.version}, ${terminals}`);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return bad(
      "dgrn-socket",
      `the socket file ${socket} exists, but no core answers on it (${why}). It may be left over from a core that stopped`,
      START_DGRN_CORE,
    );
  }
}

/** Check `dgrn --version` (or `dogr-backend --version` if `dgrn` is absent or another tool). */
function dgrnVersion(deps: HerdrCoreDoctorDeps): Finding {
  for (const bin of [DOGR_BACKEND_BIN, DOGR_BACKEND_FULL_BIN]) {
    const asked = deps.exec.capture(bin, ["--version"], 5000);
    const line = asked.stdout.split("\n")[0]?.trim() ?? "";
    if (asked.found && asked.code === 0 && line.startsWith(`${DOGR_BACKEND_BIN} `)) {
      return ok("dgrn-version", line);
    }
  }
  const direct = deps.exec.capture(DOGR_BACKEND_BIN, ["--version"], 5000);
  return warn(
    "dgrn-version",
    direct.found ? `\`${DOGR_BACKEND_BIN} --version\` did not report dogr-backend (exit ${String(direct.code)})` : "`dgrn` is not on PATH",
    "install dogr-backend so `dgrn` is on PATH; the bridge itself needs only the socket",
  );
}

/**
 * Sighting probe for `cli/mux.ts` `probeMuxes`: reports `dogr-backend` when its socket is present
 * and no Herdr TUI install or socket blocks auto-selection.
 * @param deps Multiplexer probe dependencies.
 * @returns Sighting or null.
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts[probeDogrBackendForMux]
 */
export function probeDogrBackendForMux(deps: MuxProbeDeps): MuxSighting | null {
  const core = dogrBackendInPlaceOfTui(deps.ctx.socket, deps.ctx.env, pickHostOf(deps));
  if (core === null) return null;
  return { mux: core.mux, endpoint: (deps.ctx.env[muxEndpointVar(core.mux)] ?? "").trim(), evidence: core.evidence };
}

/**
 * Append a declined dogr-backend socket hint to `cli/mux.ts`'s refusal lines when a Herdr TUI
 * install caused `lookForDogrBackend` to stand down.
 * @param deps Mux choice dependencies.
 * @param decision Existing refusal decision from `cli/mux.ts`.
 * @returns Updated refusal decision.
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts[refusalWithDogrBackend]
 */
export function refusalWithDogrBackend(deps: MuxChoiceDeps, decision: MuxDecision): MuxDecision {
  if (decision.kind !== "refused" || deps.files.exists(deps.ctx.socket)) return decision;
  const look = lookForDogrBackend(deps.ctx.socket, deps.ctx.env, pickHostOf(deps));
  if (look.kind !== "declined") return decision;
  const seen = `Also here: a dogr-backend socket at ${look.socket}. It was not picked: ${look.reason}. To drive it:`;
  return { ...decision, lines: [...decision.lines, "", seen, `  COLLIE_MUX=${DOGR_BACKEND_MUX} collie start`] };
}

/**
 * First-run note naming which dogr-backend session and socket Collie drives.
 * @param mux Selected multiplexer name.
 * @param env Merged environment.
 * @returns Human-readable session note, or null for any other mux.
 */
export function dogrBackendSessionNote(mux: string, env: CliContext["env"]): string | null {
  if (mux !== DOGR_BACKEND_MUX) return null;
  const socket = dgrnSocketFor((env[muxEndpointVar(DOGR_BACKEND_MUX)] ?? "").trim(), env);
  const session = (env.DGRN_SESSION ?? "").trim() || "default";
  return `driving the dogr-backend session "${session}" on ${socket}; name another with DGRN_SESSION, then \`collie restart\``;
}

/**
 * Presence probe for `collie mux list`: checks whether the dogr-backend socket exists and answers `hello`.
 * @param deps Mux-list dependencies.
 * @returns Presence entry for the `dogr-backend` row.
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts[probeDogrBackendList]
 */
export async function probeDogrBackendList(deps: MuxListDeps): Promise<Presence> {
  const socket = dgrnSocketFor((deps.ctx.env[muxEndpointVar(DOGR_BACKEND_MUX)] ?? "").trim(), deps.ctx.env);
  if (!deps.files.exists(socket)) return { present: false, answering: null, where: "", version: null };
  const silent: Presence = { present: true, answering: false, where: socket, version: null };
  const dial = deps.dial ?? readHcCore;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<HcCoreReading | null>((resolve) => {
    timer = setTimeout(() => resolve(null), PROBE_MS);
  });
  let reading: HcCoreReading | null;
  try {
    reading = await Promise.race([dial(socket, PROBE_MS).catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
  if (reading === null) return silent;
  const version =
    reading.generation === HC_GENERATION
      ? reading.version
      : `${reading.version} (generation ${String(reading.generation)})`;
  return { present: true, answering: true, where: socket, version };
}

/**
 * Extract core pass-through variables for `cli/unit.ts` when driving either `herdr-core` or `dogr-backend`.
 * @param ctx Resolved CLI context.
 * @returns Session and socket overrides, or null for non-core multiplexers.
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts[coreUnitSpec]
 */
export function coreUnitSpec(ctx: CliContext): CoreEndpointSpec | null {
  const mux = (ctx.env.COLLIE_MUX ?? "").trim();
  if (mux === HERDR_CORE_MUX) {
    return { session: (ctx.env.HC_SESSION ?? "").trim(), socket: (ctx.env.HC_SOCKET ?? "").trim() };
  }
  if (mux === DOGR_BACKEND_MUX) {
    return { session: (ctx.env.DGRN_SESSION ?? "").trim(), socket: (ctx.env.DGRN_SOCKET ?? "").trim() };
  }
  return null;
}

/**
 * Populate unit environment variables for either `herdr-core` or `dogr-backend`.
 * @param env Mutable environment dictionary emitted into the systemd/launchd/Windows definition.
 * @param core Session and socket overrides.
 * @param coreMux Which core family owns `core` (`herdr-core` when absent for backwards compatibility).
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts[coreUnitSpec]
 */
export function writeCoreUnitEnv(env: EnvVars, core: CoreEndpointSpec, coreMux?: string): void {
  if (coreMux === DOGR_BACKEND_MUX) {
    env.COLLIE_MUX = DOGR_BACKEND_MUX;
    if (core.session !== "") env.DGRN_SESSION = core.session;
    if (core.socket !== "") env.DGRN_SOCKET = core.socket;
    return;
  }
  env.COLLIE_MUX = HERDR_CORE_MUX;
  if (core.session !== "") env.HC_SESSION = core.session;
  if (core.socket !== "") env.HC_SOCKET = core.socket;
}
