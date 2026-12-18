import {
  declinedLine,
  herdrCoreInPlaceOfTui,
  herdrTuiMarker,
  lookForHerdrCore,
  resolveMux,
  type HerdrCoreLook,
  type HerdrCorePick,
  type MuxResolution,
  type PickHost,
} from "../herdr-core/pick.ts";
import { HERDR_CORE_MUX } from "../herdr-core/adapter.ts";
import { DEFAULT_MUX, muxEndpointVar } from "../registry.ts";
import { DOGR_BACKEND_MUX, dgrnSocketFor } from "./socket.ts";

/**
 * Look for a dogr-backend socket in place of the Herdr TUI when `COLLIE_MUX` is unset.
 *
 * Mirrors `lookForHerdrCore`: refuses when a Herdr TUI socket or install marker exists so a TUI host
 * never switches behind the operator's back.
 * @param tuiSocket Expected Herdr TUI socket path.
 * @param env Merged process/config environment.
 * @param host Read-only filesystem probe seam.
 * @returns Picked, declined (with reason), or absent.
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts[lookForDogrBackend]
 */
export function lookForDogrBackend(
  tuiSocket: string,
  env: Readonly<Record<string, string | undefined>>,
  host: PickHost,
): HerdrCoreLook {
  const socket = dgrnSocketFor(env[muxEndpointVar(DOGR_BACKEND_MUX)] ?? "", env);
  if (!host.exists(socket)) return { kind: "absent" };
  if (host.exists(tuiSocket)) {
    return { kind: "declined", socket, reason: `a Herdr socket at ${tuiSocket}` };
  }
  const marker = herdrTuiMarker(host);
  if (marker !== null) {
    return { kind: "declined", socket, reason: `this host has a Herdr TUI install (${marker})` };
  }
  return {
    kind: "picked",
    pick: {
      mux: DOGR_BACKEND_MUX,
      socket,
      evidence: `a dogr-backend socket at ${socket}, and no Herdr socket at ${tuiSocket}`,
    },
  };
}

/**
 * Return the auto-picked dogr-backend target when `lookForDogrBackend` picks it, else null.
 * @param tuiSocket Expected Herdr TUI socket path.
 * @param env Merged process/config environment.
 * @param host Read-only filesystem probe seam.
 * @returns Pick details or null.
 */
export function dogrBackendInPlaceOfTui(
  tuiSocket: string,
  env: Readonly<Record<string, string | undefined>>,
  host: PickHost,
): HerdrCorePick | null {
  const look = lookForDogrBackend(tuiSocket, env, host);
  return look.kind === "picked" ? look.pick : null;
}

/**
 * Format the log line when a dogr-backend socket was seen but not auto-picked.
 * @param look Verdict from `lookForDogrBackend`.
 * @returns Explanation line or null.
 */
export function declinedDogrBackendLine(look: HerdrCoreLook): string | null {
  if (look.kind !== "declined") return null;
  return `a dogr-backend socket at ${look.socket}, not picked: ${look.reason}; set COLLIE_MUX=${DOGR_BACKEND_MUX} to drive it`;
}

/**
 * Whether this environment drives either core family (`herdr-core` or `dogr-backend`) instead of the Herdr TUI.
 *
 * Used by `cli/context.ts` and `cli/update.ts` to skip `herdr plugin` registry commands when no Herdr TUI
 * is in charge.
 * @param tuiSocket Expected Herdr TUI socket path.
 * @param env Merged or ambient environment.
 * @param host Read-only filesystem probe seam.
 * @returns True when driving `herdr-core` or `dogr-backend`.
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts[drivesCoreFamily]
 */
export function drivesCoreFamily(
  tuiSocket: string,
  env: Readonly<Record<string, string | undefined>>,
  host: PickHost,
): boolean {
  const named = (env.COLLIE_MUX ?? "").trim();
  if (named !== "") return named === HERDR_CORE_MUX || named === DOGR_BACKEND_MUX;
  return herdrCoreInPlaceOfTui(tuiSocket, env, host) !== null || dogrBackendInPlaceOfTui(tuiSocket, env, host) !== null;
}

/**
 * Resolve which multiplexer this environment drives, extending upstream `resolveMux` with `dogr-backend`.
 *
 * When `COLLIE_MUX` is unset on Unix and both `herdr-core` and `dogr-backend` sockets exist without a TUI
 * install, refuses to guess and explains both in `notPickedBecause`.
 * @param tuiSocket Expected Herdr TUI socket path.
 * @param env Merged environment.
 * @param host Read-only filesystem probe seam.
 * @param platform Runtime platform (`process.platform`).
 * @returns Mux resolution matching `resolveMux` shape.
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts[resolveMuxWithDogrBackend]
 */
export function resolveMuxWithDogrBackend(
  tuiSocket: string,
  env: Readonly<Record<string, string | undefined>>,
  host: PickHost,
  platform: string,
): MuxResolution {
  const named = (env.COLLIE_MUX ?? "").trim();
  if (named !== "" || platform === "win32") return resolveMux(tuiSocket, env, host, platform);

  const hcLook = lookForHerdrCore(tuiSocket, env, host);
  const dgrnLook = lookForDogrBackend(tuiSocket, env, host);
  if (hcLook.kind === "picked" && dgrnLook.kind === "picked") {
    return {
      mux: DEFAULT_MUX,
      pickedBecause: "",
      pickedSocket: "",
      notPickedBecause: `both ${HERDR_CORE_MUX} (${hcLook.pick.socket}) and ${DOGR_BACKEND_MUX} (${dgrnLook.pick.socket}) sockets are present; set COLLIE_MUX=${HERDR_CORE_MUX} or COLLIE_MUX=${DOGR_BACKEND_MUX}`,
    };
  }
  if (hcLook.kind === "picked") {
    return { mux: hcLook.pick.mux, pickedBecause: hcLook.pick.evidence, pickedSocket: hcLook.pick.socket, notPickedBecause: "" };
  }
  if (dgrnLook.kind === "picked") {
    return { mux: dgrnLook.pick.mux, pickedBecause: dgrnLook.pick.evidence, pickedSocket: dgrnLook.pick.socket, notPickedBecause: "" };
  }
  const notes = [declinedLine(hcLook), declinedDogrBackendLine(dgrnLook)].filter((line): line is string => line !== null);
  return { mux: DEFAULT_MUX, pickedBecause: "", pickedSocket: "", notPickedBecause: notes.join("; ") };
}
