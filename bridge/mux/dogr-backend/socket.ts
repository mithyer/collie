import { existsSync } from "node:fs";
import { homedir } from "node:os";

// Socket resolution for dogr-backend (`dgrn`), the Dogr fork of herdr-core.
// Keeps its own folder (`dogr-backend`) and variables (`DGRN_SOCKET`, `DGRN_SESSION`) so both cores
// run side-by-side without sharing a socket or directory (dogr-backend/docs/security.md § State and endpoints).

/** Registry key and `COLLIE_MUX` name for dogr-backend. */
export const DOGR_BACKEND_MUX = "dogr-backend";

/** CLI binary name for dogr-backend. */
export const DOGR_BACKEND_BIN = "dgrn";

/** Fallback binary name installed alongside `dgrn`. */
export const DOGR_BACKEND_FULL_BIN = "dogr-backend";

/**
 * Resolve the client socket a `dgrn` in this environment dials when no endpoint is configured.
 *
 * Mirrors `defaultHcSocket` in `../herdr-core/client.ts` with `dogr-backend` names:
 * `DGRN_SOCKET`, else `$XDG_RUNTIME_DIR/dogr-backend/<session>.sock`, else `/run/user/<uid>/dogr-backend/<session>.sock`
 * when `/run/user/<uid>` exists, else `${XDG_STATE_HOME:-~/.local/state}/dogr-backend/<session>/<session>.sock`,
 * where `<session>` comes from `DGRN_SESSION` or `"default"`.
 * @param env Environment variables to read.
 * @param uid User numeric id for `/run/user/<uid>`.
 * @param dirExists Directory-existence predicate (for tests).
 * @param home Home directory fallback for state home.
 * @returns Client socket path.
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts[defaultDgrnSocket]
 */
export function defaultDgrnSocket(
  env: Readonly<Record<string, string | undefined>>,
  uid: number,
  dirExists: (path: string) => boolean = existsSync,
  home: string = homedir(),
): string {
  const named = (env.DGRN_SOCKET ?? "").trim();
  if (named.length > 0) return named;
  const session = (env.DGRN_SESSION ?? "").trim() || "default";
  const runtime = (env.XDG_RUNTIME_DIR ?? "").trim();
  if (runtime.length > 0) return `${runtime}/dogr-backend/${session}.sock`;
  const userRun = `/run/user/${String(uid)}`;
  if (dirExists(userRun)) return `${userRun}/dogr-backend/${session}.sock`;
  const stateHome = (env.XDG_STATE_HOME ?? "").trim() || `${home}/.local/state`;
  return `${stateHome}/dogr-backend/${session}/${session}.sock`;
}

/**
 * Resolve the dogr-backend socket for an explicit endpoint or the default environment rule.
 * @param endpoint Value of `COLLIE_MUX_ENDPOINT_<MUX>` for `dogr-backend`, or empty string for default.
 * @param env Process environment.
 * @returns Socket path to dial.
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts[dgrnSocketFor]
 */
export function dgrnSocketFor(
  endpoint: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const named = endpoint.trim();
  return named.length > 0 ? named : defaultDgrnSocket(env, process.getuid?.() ?? 0);
}
