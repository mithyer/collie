// Release-time hook of the Dogr desktop's seen sync (bridge/dogr-seen.ts); upstream stays untouched in Git.
// TEST:scripts/dogr-seen-stamp.test.ts

/**
 * Inserts a complete addition exactly once, refusing upstream drift or a half-stamped file.
 * @param source Current upstream file contents.
 * @param anchor Unique text the addition goes before.
 * @param addition Complete Dogr addition; its first line is the marker that says it is already there.
 * @returns The stamped source.
 */
function insert(source: string, anchor: string, addition: string): string {
  const marker = addition.split("\n")[0]!;
  if (source.includes(marker)) {
    if (!source.includes(addition)) throw new Error("partial Dogr seen integration");
    return source;
  }
  if (source.split(anchor).length !== 2) throw new Error("Dogr seen anchor changed");
  return source.replace(anchor, `${addition}${anchor}`);
}

/**
 * Wires the seen sync into the session setup of bridge/index.ts, right before the ask guard that follows the push coordinator.
 * By then the state engine, the seen ledger, the session's name and adapter, and the coordinator all exist, and the coordinator
 * has already been given its own seen retraction.
 * @param source Upstream bridge/index.ts.
 * @returns The stamped source; stamping it again changes nothing.
 * TEST:scripts/dogr-seen-stamp.test.ts[stamps the real bridge index once, and refuses drift or a half stamp]
 */
export function stampDogrSeenSync(source: string): string {
  const imported = insert(source, 'import { MachineAlertStore } from "./machine-alerts.ts";', `// Dogr seen sync: what the Dogr desktop showed ends the phone's alert (bridge/dogr-seen.ts).
import { watchDogrSeen } from "./dogr-seen.ts";
`);
  return insert(imported, "  if (guarded) {\n    engine.onUpdate((s) =>\n      askPush.observe(", `  // Dogr seen sync: a pane the Dogr desktop showed counts as looked at, so its alert is cancelled or retracted.
  watchDogrSeen({ engine, activity, session: name, host: herdr, notifications });
`);
}
