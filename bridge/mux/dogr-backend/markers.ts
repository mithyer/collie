import type { BeaconMatcher } from "../../beacon/decorate.ts";
import type { MuxPane } from "../types.ts";
import { socketKey } from "../herdr/markers.ts";
import { DOGR_BACKEND_MUX } from "./socket.ts";

/**
 * Beacon matcher for dogr-backend terminals.
 *
 * `dogr-backend` injects `DGRN_TERMINAL_ID` and `DGRN_TERMINAL_SOCKET` into every spawned terminal,
 * matching `HC_TERMINAL_ID` / `HC_TERMINAL_SOCKET` in `../herdr-core/markers.ts`.
 * @param endpoint Socket path this adapter dials.
 * @returns Beacon matcher scoped to that socket.
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts[dogrBackendBeaconMatcher]
 */
export function dogrBackendBeaconMatcher(endpoint: string): BeaconMatcher {
  const keys = new Map<string, string>();
  const keyOf = (path: string): string => {
    let key = keys.get(path);
    if (key === undefined) {
      // Bound memo size because marker scope strings can come from untrusted hook files.
      if (keys.size >= 64) keys.clear();
      key = socketKey(path);
      keys.set(path, key);
    }
    return key;
  };
  return {
    namespace: DOGR_BACKEND_MUX,
    scope(): Promise<string | null> {
      const trimmed = endpoint.trim();
      return Promise.resolve(trimmed === "" ? null : keyOf(trimmed));
    },
    matches(pane: Pick<MuxPane, "paneId">, marker, scope): boolean {
      return marker.pane === pane.paneId && keyOf(marker.scope) === scope;
    },
    notesWithoutHooks: {
      agentDetection: "dogr-backend names each terminal's agent on its own.",
      agentSessionRef:
        "dogr-backend keeps an agent's status but not its conversation id. Install the hooks with `collie hooks install claude` and a pane running Claude names its session, which gives it History. For Codex, run `collie hooks install codex --native`; on macOS, for two Codex windows in one folder, or beside a `codex resume` or `codex fork`, start Codex as `codex --no-daemon`.",
    },
  };
}
