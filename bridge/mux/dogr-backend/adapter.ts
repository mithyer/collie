import { homedir } from "node:os";
import { dogrWorkspaceRPC, type DogrWorkspaceRPC } from "../../dogr-workspaces-rpc.ts";
import type { ForegroundProcess } from "../../journal/types.ts";
import { declareCapabilities } from "../capabilities.ts";
import { HERDR_CORE_FOREGROUND_LAG_MS, HerdrCoreMux, type HerdrCoreOptions } from "../herdr-core/adapter.ts";
import { DEFAULT_HC_TIMEOUT_MS, HcClient, type HcRpc } from "../herdr-core/client.ts";
import { HC_UNSENDABLE_KEYS } from "../herdr-core/keys.ts";
import { EXTENDED_ONLY_CHORDS } from "../keys.ts";
import type { MuxAdapterFactory, MuxTarget } from "../registry.ts";
import type {
  MuxAck,
  MuxAdapter,
  MuxCreatedPane,
  MuxGrid,
  MuxGridRequest,
  MuxOutcome,
  MuxSession,
  MuxSnapshot,
  MuxSpaceRequest,
  MuxSplitRequest,
  MuxSubscription,
  MuxTabRequest,
  MuxWatchOptions,
} from "../types.ts";
import { DOGR_BACKEND_LOGO_SVG } from "./logo.ts";
import { dogrBackendMachineCandidates } from "./machine-list.ts";
import { dogrBackendBeaconMatcher } from "./markers.ts";
import { DOGR_BACKEND_MUX, dgrnSocketFor } from "./socket.ts";

export { DOGR_BACKEND_MUX, dgrnSocketFor };

/** Declared capabilities for dogr-backend; mirrors herdr-core's wire contract with dogr-backend wording. */
const DOGR_BACKEND_CAPABILITIES = declareCapabilities({
  supports: [
    "paneGrid",
    "gridScrollback",
    "agentDetection",
    "typeText",
    "sendKeys",
    "closePane",
    "createTab",
    "createSpace",
    "pushTopologyEvents",
    "pushPaneEvents",
  ],
  unsupportedKeys: [...HC_UNSENDABLE_KEYS, ...EXTENDED_ONLY_CHORDS],
  topologyLatency: { kind: "push" },
  notes: {
    paneGrid:
      "A styled read (the screen, and the scrollback of Load older) validates one temporary read-only observer against the plain read. Paint it cannot prove stays plain.",
    agentDetection:
      "dogr-backend names the agent in a terminal from the agent's own status report. A program that sends no report is named from the process in the foreground, through the same table, and then has no status. A shell, or a process Collie has no harness for, reads as a shell.",
    agentSessionRef:
      "dogr-backend keeps an agent's status but not its conversation id. The agent's own hook supplies it: install the hooks with `collie hooks install claude`, and for Codex `collie hooks install codex --native`. A `<harness>.session_file` terminal label is read as a discovery hint (ADR 0024), not reported as a ref.",
    sendKeys:
      "dogr-backend presses keys by name. A Super or Command chord, Ctrl+Enter, and a modified key it has no name for (such as Ctrl+$) are refused.",
    renamePane: "dogr-backend has no command that renames a terminal.",
    setFocus: "dogr-backend does not know which terminal a screen shows.",
    createTab:
      "A new tab is a new shell that appears as a new tab in that space. A tab name cannot be set from the phone yet.",
    renameTab: "Tab names belong to the desktop layout document, and Collie does not change them directly.",
    renameSpace: "Space names belong to the desktop layout document, and Collie does not change them directly.",
    closeTab: "Tabs belong to the desktop layout document, and Collie does not close tabs directly.",
    createSpace:
      "A new space is a new shell with fresh herdr.space and herdr.tab labels, named after its folder.",
    listSessions:
      "Each dogr-backend session has its own socket. One collie drives one session; point a second collie at another with DGRN_SESSION.",
  },
  spaces: "many",
});

/**
 * Mux adapter for `dogr-backend` (`dgrn`), delegating the shared JSON-RPC/frame protocol to {@link HerdrCoreMux}.
 *
 * Also implements {@link DogrWorkspaceRPC} so `dogr-workspaces` synchronization and `dogr-seen` push suppression
 * work on `dogr-backend` cores via the active session's RPC connection.
 * TEST:bridge/mux/dogr-backend/dogr-backend.test.ts, bridge/mux/conformance.test.ts
 */
export class DogrBackendMux implements MuxAdapter {
  /** Registry key (`"dogr-backend"`). */
  readonly mux: string = DOGR_BACKEND_MUX;
  /** Declared capabilities of dogr-backend. */
  readonly capabilities = DOGR_BACKEND_CAPABILITIES;
  /** SVG mark served by `/api/mux/logo.svg`. */
  readonly logo: string = DOGR_BACKEND_LOGO_SVG;
  /** Underlying protocol implementation shared with herdr-core. */
  private readonly inner: HerdrCoreMux;

  /**
   * Create a dogr-backend adapter over an RPC transport.
   * @param rpc JSON-RPC and framed-attach transport to the dgrn socket.
   * @param home Home directory used to shorten folder labels to `~`.
   * @param options Optional history budget, log sink, and test clock overrides.
   */
  constructor(
    private readonly rpc: HcRpc,
    home: string = homedir(),
    options: HerdrCoreOptions = {},
  ) {
    this.inner = new HerdrCoreMux(rpc, home, options);
  }

  /** Forward restricted Dogr workspace/seen RPC calls through the owning session's client. */
  dogrWorkspaceCall(
    ...args: Parameters<DogrWorkspaceRPC["dogrWorkspaceCall"]>
  ): ReturnType<DogrWorkspaceRPC["dogrWorkspaceCall"]> {
    const host = dogrWorkspaceRPC(this.rpc);
    if (host === null) return Promise.reject(new Error("Dogr workspace RPC unavailable"));
    return host.dogrWorkspaceCall(...args);
  }

  /** Check whether the dgrn core answers at protocol generation 1. */
  reachable(): Promise<boolean> {
    return this.inner.reachable();
  }

  /** Read the current local live terminals and spaces snapshot. */
  snapshot(): Promise<MuxSnapshot> {
    return this.inner.snapshot();
  }

  /** Read foreground argv for a pane's leader process. */
  foregroundProcesses(paneId: string): Promise<MuxOutcome<readonly ForegroundProcess[]>> {
    return this.inner.foregroundProcesses(paneId);
  }

  /** Return terminal labels seen in the latest snapshot. */
  paneLabels(paneId: string): Record<string, string> | undefined {
    return this.inner.paneLabels(paneId);
  }

  /** Refresh topology state (every snapshot is already live). */
  refresh(): Promise<void> {
    return this.inner.refresh();
  }

  /** Read one pane's screen and optionally older scrollback rows. */
  readGrid(paneId: string, request: MuxGridRequest): Promise<MuxOutcome<MuxGrid>> {
    return this.inner.readGrid(paneId, request);
  }

  /** Type literal text through a non-resizing framed attach. */
  typeText(paneId: string, text: string): Promise<MuxAck> {
    return this.inner.typeText(paneId, text);
  }

  /** Send neutral-spelled keys to the pane. */
  writeKeys(paneId: string, keys: readonly string[]): Promise<MuxAck> {
    return this.inner.writeKeys(paneId, keys);
  }

  /** Terminate the terminal behind `paneId`. */
  closePane(paneId: string): Promise<MuxAck> {
    return this.inner.closePane(paneId);
  }

  /** Unsupported: splits belong to the client layout document. */
  splitPane(request: MuxSplitRequest): Promise<MuxOutcome<MuxCreatedPane>> {
    return this.inner.splitPane(request);
  }

  /** Start a new shell tab in an existing space. */
  createTab(request: MuxTabRequest): Promise<MuxOutcome<MuxCreatedPane>> {
    return this.inner.createTab(request);
  }

  /** Start a new shell in a fresh space. */
  createSpace(request: MuxSpaceRequest): Promise<MuxOutcome<MuxCreatedPane>> {
    return this.inner.createSpace(request);
  }

  /** Unsupported: dogr-backend does not rename terminals directly. */
  renamePane(paneId: string, label: string | null): Promise<MuxAck> {
    return this.inner.renamePane(paneId, label);
  }

  /** Unsupported: dogr-backend does not track a single focused terminal. */
  setFocus(paneId: string): Promise<MuxAck> {
    return this.inner.setFocus(paneId);
  }

  /** Unsupported: tab names live in the layout document. */
  renameTab(tabId: string, label: string): Promise<MuxAck> {
    return this.inner.renameTab(tabId, label);
  }

  /** Unsupported: tab lifecycle lives in the layout document. */
  closeTab(tabId: string): Promise<MuxAck> {
    return this.inner.closeTab(tabId);
  }

  /** Unsupported: one Collie drives one dogr-backend session. */
  listSessions(): Promise<MuxOutcome<readonly MuxSession[]>> {
    return this.inner.listSessions();
  }

  /** Subscribe to live terminal and document events. */
  watch(options: MuxWatchOptions): MuxSubscription {
    return this.inner.watch(options);
  }
}

/**
 * dogr-backend's entry in the mux registry (`MUX_ADAPTERS`).
 *
 * `endpoint` uses the multiplexer endpoint override (`COLLIE_MUX_ENDPOINT_<MUX>`); blank falls back to `defaultDgrnSocket`
 * (`DGRN_SOCKET` / `DGRN_SESSION`).
 */
export const dogrBackendMuxFactory: MuxAdapterFactory = {
  mux: DOGR_BACKEND_MUX,
  create(target: MuxTarget): MuxAdapter {
    return new DogrBackendMux(new HcClient(dgrnSocketFor(target.endpoint), target.timeoutMs || DEFAULT_HC_TIMEOUT_MS));
  },
  beaconMatcher(target: MuxTarget) {
    return dogrBackendBeaconMatcher(dgrnSocketFor(target.endpoint));
  },
  foregroundLagMs: HERDR_CORE_FOREGROUND_LAG_MS,
  describeTarget(endpoint: string) {
    return `socket ${dgrnSocketFor(endpoint)}`;
  },
  hostCandidates: dogrBackendMachineCandidates,
};
