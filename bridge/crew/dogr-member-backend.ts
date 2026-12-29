import type { BridgeStatus, MuxFault, ServerSummary } from "../types.ts";

// EVERY MEMBER'S OWN BACKEND STATUS, ON ITS ROW OF `servers` (Dogr).
//
// `SnapshotResponse.bridge` says whether the collie the phone talks to reaches its multiplexer. In a
// merged snapshot that is the LEAD's multiplexer only, so a member read as offline when the lead's core
// was stopped, and as fine when its own was. A member has always sent its own `bridge` (and `muxFault`)
// in its `/crew/v1/snapshot` body; this file reads them and puts them on the member's row.
//
// Additive and optional (CREW_PROTOCOL.md §7.1): a member that sends no `bridge` gets no field, an older
// lead sends none, and an older phone ignores it. The hooks in merge.ts and types.ts are marked `Dogr`.

/** What one collie says about the multiplexer it drives. */
export interface BackendStatus {
  readonly bridge: BridgeStatus;
  /** Why the multiplexer is down; only beside `disconnected`. */
  readonly muxFault?: MuxFault;
}

/**
 * Read the backend status off a snapshot body, the lead's own or one that arrived from a member.
 * @param body The body; from a member neither field has been checked yet.
 * @returns The status, or undefined when the body names none this build knows.
 */
// TEST:dogr-member-backend.test.ts[backendStatusOf]
export function backendStatusOf(body: { readonly bridge?: unknown; readonly muxFault?: unknown }): BackendStatus | undefined {
  if (body.bridge === "connected") return { bridge: "connected" };
  if (body.bridge !== "disconnected") return undefined;
  return body.muxFault === "token-refused" ? { bridge: "disconnected", muxFault: "token-refused" } : { bridge: "disconnected" };
}

/**
 * Put a backend status on a row of `servers`.
 *
 * A row that is not reachable gets none: the lead then holds only the member's last good body, and what
 * that said about the multiplexer is no longer known to be true.
 * @param summary The row, changed in place.
 * @param backend The status, or undefined when the member sent none.
 */
// TEST:dogr-member-backend.test.ts[mergeSnapshot]
export function stampBackend(summary: ServerSummary, backend: BackendStatus | undefined): void {
  if (backend === undefined || !summary.reachable) return;
  summary.bridge = backend.bridge;
  if (backend.muxFault !== undefined) summary.muxFault = backend.muxFault;
}
