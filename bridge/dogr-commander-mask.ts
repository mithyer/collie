// The lead's mask over what a crew member says about its commanders (CREW_PROTOCOL.md 9.1): the member may not mask, or be older. Reached
// from bridge/crew/mask.ts, where scripts/dogr-commander-stamp.ts puts it in place.
// TEST:bridge/dogr-commander-mask.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module walks the untrusted answer of another machine. */
import type { JsonObject, JsonValue } from "./json.ts";
import { redactText } from "./redact.ts";

/** The fields a client sends back or compares. They are made by programs and stay as they are. */
const IDS: ReadonlySet<string> = new Set(["id", "request", "paneId", "workspaceId"]);

/** Masks every text in a value but the ids, so that a field only a newer member knows is masked too. */
function masked(value: JsonValue): JsonValue {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(masked);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, IDS.has(name) && typeof one === "string" ? one : masked(one ?? null)]));
}

/**
 * Masks a member's answer.
 * @param body The parsed answer to `GET /api/dogr/commanders` or `GET /api/dogr/commander/ask`.
 * @param list The field that holds the list each of the two always has.
 * @returns The answer to send on; `null` when it is not that answer.
 */
// TEST:bridge/dogr-commander-mask.test.ts
export function maskCommanderAnswer(body: JsonObject, list: "commanders" | "closed"): string | null {
  return Array.isArray(body[list]) ? JSON.stringify(masked(body)) : null;
}
