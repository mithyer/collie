import { describe, expect, test } from "bun:test";

import type { SnapshotResponse } from "../types.ts";
import { backendStatusOf } from "./dogr-member-backend.ts";
import { mergeSnapshot, parsePeerSnapshot } from "./merge.ts";
import type { PeerState } from "./registry.ts";

const NOW = 1_754_000_000_000;

/** A collie's own snapshot with a backend status, as it answers a phone or its lead. */
function snapshot(over: Partial<SnapshotResponse>): SnapshotResponse {
  return {
    bridge: "connected",
    agents: [],
    shellPanes: [],
    workspaces: [],
    tabs: [],
    sessions: [],
    notifications: { snoozedUntil: null },
    ts: NOW,
    ...over,
  };
}

/** What the lead sends for one member whose answer crossed the wire as `member`. */
function merged(lead: SnapshotResponse, member: Partial<SnapshotResponse>, health: PeerState["health"] = "reachable") {
  const state: PeerState = { memberId: "nas", health, lastSeenAt: NOW, reason: null, version: null, conflict: null, preflight: null };
  // SAFETY: the member's answer as the lead reads it off the wire, JSON of any shape.
  const body = parsePeerSnapshot(JSON.parse(JSON.stringify(member)) as never);
  const out = mergeSnapshot(lead, { self: { id: "desk", name: "desk" }, peers: [{ state, name: "nas", body }], now: NOW });
  const [own, row] = out.servers ?? [];
  if (own === undefined || row === undefined) throw new Error("the merge lost a row");
  return { out, row, own };
}

describe("backendStatusOf", () => {
  test("reads the two fields and drops what this build does not know", () => {
    expect(backendStatusOf({ bridge: "connected" })).toEqual({ bridge: "connected" });
    expect(backendStatusOf({ bridge: "disconnected", muxFault: "token-refused" })).toEqual({ bridge: "disconnected", muxFault: "token-refused" });
    expect(backendStatusOf({ bridge: "disconnected", muxFault: "a-newer-reason" })).toEqual({ bridge: "disconnected" });
    expect(backendStatusOf({ bridge: "connected", muxFault: "token-refused" })).toEqual({ bridge: "connected" });
    for (const bad of [undefined, null, 1, "a-newer-state"]) expect(backendStatusOf({ bridge: bad })).toBeUndefined();
  });
});

describe("mergeSnapshot: every row says its own backend status", () => {
  test("the lead's core is stopped and the member's runs", () => {
    const { out, row, own } = merged(snapshot({ bridge: "disconnected" }), snapshot({}));
    expect(out.bridge).toBe("disconnected");
    expect(own.bridge).toBe("disconnected");
    expect(row.bridge).toBe("connected");
  });

  test("the member's core refuses its token and the lead's runs", () => {
    const { out, row, own } = merged(snapshot({}), snapshot({ bridge: "disconnected", muxFault: "token-refused" }));
    expect(out.bridge).toBe("connected");
    expect("muxFault" in out).toBe(false);
    expect("muxFault" in own).toBe(false);
    expect(row).toMatchObject({ bridge: "disconnected", muxFault: "token-refused" });
  });

  test("a member that sends no status gets no field", () => {
    const { bridge: _bridge, ...older } = snapshot({});
    expect("bridge" in merged(snapshot({}), older).row).toBe(false);
  });

  test("a member out of reach gets no field: its last answer is no longer known to be true", () => {
    for (const health of ["unreachable", "incompatible"] as const) {
      const { row } = merged(snapshot({}), snapshot({ bridge: "disconnected", muxFault: "token-refused" }), health);
      expect(row.reachable).toBe(false);
      expect("bridge" in row).toBe(false);
      expect("muxFault" in row).toBe(false);
    }
  });
});
