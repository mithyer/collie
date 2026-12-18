/* oxlint-disable anti-slop/no-runtime-typeof -- Parses the JSON error object printed by `dgrn machine ls --json` at the subprocess boundary. */
import type { JsonValue } from "../../json.ts";
import type { HostCandidate, HostProbe, HostProbeResult } from "../host-candidates.ts";
import { CANDIDATE_TIMEOUT_MS } from "../host-candidates.ts";
import { HC_MACHINE_LIST_ARGS, parseHcMachines } from "../herdr-core/machine-list.ts";
import { DOGR_BACKEND_BIN } from "./socket.ts";

/** Formatted `dgrn machine ls --json` invocation for warnings. */
const SPOKEN = `\`${DOGR_BACKEND_BIN} ${HC_MACHINE_LIST_ARGS.join(" ")}\``;

/** Exit status returned by `HostProbe.run` on timeout. */
const TIMED_OUT = 124;

/** Structured JSON error object printed by `dgrn` on failure. */
interface DgrnFailure {
  readonly kind: string | null;
  readonly message: string | null;
}

/** Extract `error.kind` and `error.message` from `dgrn` stdout when present. */
function failureOf(stdout: string): DgrnFailure | null {
  let value: JsonValue;
  try {
    // SAFETY: `JSON.parse` produces a JsonValue by construction.
    value = JSON.parse(stdout) as JsonValue;
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const error = value.error;
  if (error === null || typeof error !== "object" || Array.isArray(error)) return null;
  const kind = typeof error.kind === "string" && error.kind.trim() !== "" ? error.kind.trim() : null;
  const message = typeof error.message === "string" && error.message.trim() !== "" ? error.message.trim() : null;
  return { kind, message };
}

/** True when `dgrn` is an older or unrelated binary lacking the `machine` subcommand. */
function subcommandMissing(r: HostProbeResult): boolean {
  const said = `${r.stderr}\n${r.stdout}`;
  return /unknown (?:sub)?command|unrecognized subcommand|no such (?:sub)?command|is not a .{0,20}command|invalid (?:sub)?command/iu.test(
    said,
  );
}

/** True when the `dgrn` binary on PATH actually identifies itself as `dgrn <version>` (not another tool sharing the name). */
function isDogrBackendBinary(probe: HostProbe): boolean {
  const ver = probe.run(DOGR_BACKEND_BIN, ["--version"], CANDIDATE_TIMEOUT_MS);
  return ver.found && ver.code === 0 && ver.stdout.trimStart().startsWith(`${DOGR_BACKEND_BIN} `);
}

/**
 * List SSH machines known to `dgrn` as candidates for `collie crew add`.
 *
 * Follows the exact three-outcome contract of `herdrCoreMachineCandidates`:
 * - absent (`dgrn` missing, unrelated `dgrn` tool, stopped core, or missing subcommand): `[]`, silent;
 * - healthy: parsed candidates via `parseHcMachines`;
 * - unhealthy: `[]` with one `probe.warn` line.
 * @param probe Subprocess seam for running `dgrn`.
 * @returns Host candidates.
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts[dogrBackendMachineCandidates]
 */
export function dogrBackendMachineCandidates(probe: HostProbe): readonly HostCandidate[] {
  const asked = probe.run(DOGR_BACKEND_BIN, HC_MACHINE_LIST_ARGS, CANDIDATE_TIMEOUT_MS);
  if (!asked.found) return [];
  if (asked.code !== 0) {
    const failure = failureOf(asked.stdout);
    if (failure?.kind === "unavailable") return [];
    if (subcommandMissing(asked)) return [];
    // Another unrelated tool (such as the dragon window tool) can share the `dgrn` name on PATH.
    if (failure === null && asked.code !== TIMED_OUT && !isDogrBackendBinary(probe)) return [];
    const cause = failure?.message ?? null;
    probe.warn(
      asked.code === TIMED_OUT
        ? `warn: ${SPOKEN} did not answer within ${CANDIDATE_TIMEOUT_MS} ms — offering no ${DOGR_BACKEND_BIN} candidates.`
        : cause === null
          ? `warn: ${SPOKEN} exited ${asked.code} — offering no ${DOGR_BACKEND_BIN} candidates.`
          : `warn: ${SPOKEN} exited ${asked.code} (${cause}) — offering no ${DOGR_BACKEND_BIN} candidates.`,
    );
    return [];
  }
  const machines = parseHcMachines(asked.stdout);
  if (machines === null) {
    if (!isDogrBackendBinary(probe)) return [];
    probe.warn(`warn: ${SPOKEN} answered with something this build cannot read — offering no ${DOGR_BACKEND_BIN} candidates.`);
    return [];
  }
  return machines;
}
