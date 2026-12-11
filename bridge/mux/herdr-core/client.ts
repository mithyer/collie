import { existsSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import type { JsonObject, JsonValue } from "../../json.ts";
import { firstPaintEnd, styledRead, type SnapshotSize } from "./snapshot.ts";

// ─────────────────────────────────────────────────────────────────────────────
// The herdr-core socket, the TRANSPORT. This is the only file that knows the core's method names
// and wire shapes; `adapter.ts` next to it is the only file that knows these typed methods, and
// everything above that talks the mux port (bridge/mux/types.ts). Every fact here is in
// HC_API.md, probed on hc 0.1.14 on 2026-10-29 and 0.1.15 on 2026-10-31 (generation 1).
//
// Five wire facts shape this file:
//
//  • **Plain mode is JSON-RPC 2.0, one message per line, and needs no `hello`.** So a call opens
//    one connection, writes one line and reads one answer, as the Herdr and tuios clients do. The
//    snapshot's two reads run side by side on two connections, and a Unix connect costs nothing.
//  • **There is no "type this text" method.** `terminal.send` presses Enter, `terminal.keys` takes
//    key names only (it refuses `$`, `"`, a space), `terminal.put` writes a file. Raw input goes
//    through a FRAMED `terminal.attach`, and that is {@link HcClient.typeRaw}.
//  • **The last active attached viewer sets the terminal's size**, and typing makes a viewer
//    active. So the attach names the terminal's OWN `cols` and `rows`, read on the same connection
//    a moment before, and nothing herdr-app shows is resized.
//  • **Named keys are paced 30 ms apart.** Keep one native batch, but allow its known work within
//    the caller's existing deadline. A timed-out batch remains unconfirmed, never safe to retry.
//  • **The event stream has a heartbeat every 15 s.** A stream that goes quiet for longer than
//    {@link HC_STREAM_SILENCE_MS} is a dead stream, whatever the socket says.
//
// `node:net`, not `bridge/dial.ts`: a framed connection writes binary frame headers, and the
// dialer's handle writes strings only.
// ─────────────────────────────────────────────────────────────────────────────

/** Base per-call wait, when the target names none. A key batch also allows for native pacing. */
export const DEFAULT_HC_TIMEOUT_MS = 5000;

// hc 0.1.15 input.rs pauses 30 ms after every named key (HC_API.md § Long key batches).
const HC_KEY_GAP_MS = 30;
// A bound cursor-key request has one guard read, then one key RPC. Keep their combined allowance
// below the phone's unchanged 20 s mutation deadline, leaving 1 s for the HTTP round trip.
const HC_KEY_REQUEST_BUDGET_MS = 19_000;

/** The protocol generation this client speaks, sent in `hello`. */
export const HC_GENERATION = 1;

/**
 * How long an event stream may stay silent before it counts as down. The core sends a heartbeat
 * every 15 s when it has nothing else to say (HC_API.md § events.subscribe), so two missed beats
 * and a margin.
 */
export const HC_STREAM_SILENCE_MS = 40_000;

/** How long a styled-read observer waits for more of the first paint, after the attach answer, before it closes with what it has. */
const SNAPSHOT_QUIET_MS = 250;

/**
 * How many times one styled read tries before it keeps the plain rows. The plain read and the paint are two separate reads,
 * so on a pane that is drawing (a working agent redraws every few hundred milliseconds) the screen can move between them and
 * the text no longer matches: measured on a real busy pane, 3 to 7 of 30 polls came back plain. The next try reads both again
 * and nearly always agrees, so a busy pane keeps its colours. A core whose paint form is not understood has never produced a
 * styled read, so it only gets one extra try (see `HcClient.styledSeen`) and stays cheap.
 */
const STYLED_ATTEMPTS = 3;

/** The largest DATA payload one frame carries here. The core takes up to 16 MiB. */
const MAX_FRAME_PAYLOAD = 1024 * 1024;

/**
 * The most first-paint bytes a styled read that carries scrollback queues. Colour roughly doubles the size of the
 * plain rows (about 130 bytes a row against 60), and 5000 coloured history rows measured 642 KB, so 4 MiB covers the
 * longest Load older the bridge allows without holding an unbounded buffer. A bigger paint is not an error: that
 * read simply stays plain.
 */
const MAX_HISTORY_PAINT = 4 * 1024 * 1024;

/** Frame kinds (HC_API.md § Transport, framed mode). */
const FRAME_DATA = 0;
const FRAME_CREDIT = 1;
const FRAME_CLOSE = 2;

/** What `hello` says about the core. */
export interface WireHello {
  readonly generation: number;
  readonly version: string;
  readonly coreId: string;
  readonly coreName: string;
}

/** What `server.status` says about the core: its version and how many terminals it keeps. */
export interface WireServerStatus {
  readonly version: string;
  readonly live: number;
  readonly finished: number;
}

/** A program's own OSC 7501 report. Words are the program's; nothing is translated. */
export interface WireStatus {
  /** `idle`, `working`, `done`, `blocked` or `error`. */
  readonly state: string;
  /** The program's own name for itself (`claude-code`). Empty when it named none. */
  readonly app: string;
  /** `permission`, `question` or `auth`, on `blocked` only. Empty otherwise. */
  readonly kind: string;
  /** The program's free text: for `error` the reason, for `blocked` the question. Absent when it sent none. */
  readonly msg?: string;
  /** The program's own title for what it does. Absent when it sent none. */
  readonly title?: string;
  /** How far, 0 to 100, as the program said. Absent when it said nothing. */
  readonly progress?: number;
}

/** What runs in a terminal right now, as the OS has it. A process name, never an agent identity. */
export interface WireForeground {
  readonly name: string;
  readonly cwd: string;
  /** The leader's process id. Optional: an older core may omit it. */
  readonly pid?: number;
  /** The leader's command line. Optional: an older core may omit it. */
  readonly argv?: readonly string[];
}

/** One terminal record, read for the fields the adapter maps and no others. */
export interface WireTerminal {
  /** `t7` here, `machine/t7` for a terminal on an added machine. */
  readonly address: string;
  /** The name it was started with, or `""`. */
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  /** `live` or `finished`. */
  readonly state: string;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly title: string;
  readonly status: WireStatus | null;
  readonly foreground: WireForeground | null;
  /** The starter terminal's address (`t1` or `machine/t1`), or `""` when the core recorded none. */
  readonly parent?: string;
}

/** What a read hands back: plain text, or a validated SGR-only observer snapshot when requested. */
export interface WireRead {
  readonly text: string;
  /** A whole observer snapshot supplied the styles, including an all-plain style. Absent on fallback. */
  readonly styled?: true;
  /** `false` when part of what was asked for may be missing. */
  readonly complete: boolean;
  /** How the core read it: `screen`, `history` or `stitched` (HC_API.md § terminal.read). Absent when the core said none. */
  readonly how?: string;
  /** Why a read is incomplete, for example `working`. Absent when the core said none. */
  readonly why?: string;
}

type MutableRead = { -readonly [K in keyof WireRead]: WireRead[K] };

/** One tab of herdr-app's layout document. `name` is empty when herdr-app derives one. */
export interface WireLayoutTab {
  readonly id: string;
  readonly name: string;
}

/** One space of herdr-app's layout document. */
export interface WireLayoutSpace {
  readonly id: string;
  readonly name: string;
  /** The folder the space was made in. */
  readonly folder: string;
  readonly tabs: readonly WireLayoutTab[];
}

/** herdr-app's `herdr-app` document, read for its spaces and tabs. */
export interface WireLayout {
  readonly spaces: readonly WireLayoutSpace[];
}

/** One line of the event stream, read for the fields the watch dispatches on. */
export interface WireEvent {
  /** An event's `type`, or `missed` for the core's "you fell behind" notification. */
  readonly type: string;
  /** The terminal's address, or `""` for a `doc` event and for `missed`. */
  readonly terminal: string;
  readonly seq: number;
}

/** What {@link HcClient.runShell} is asked for. */
export interface RunShellRequest {
  readonly cwd?: string;
  readonly labels: Readonly<Record<string, string>>;
}

/** What {@link HcClient.subscribe} is asked for. */
export interface SubscribeOptions {
  onUp(): void;
  onEvent(event: WireEvent): void;
  onDown(reason: string): void;
}

/** The handle {@link HcClient.subscribe} hands back. `close()` is idempotent. */
export interface EventStream {
  close(): void;
}

/**
 * The core said no, with one of its stable error kinds (`data.kind`, HC_API.md § Transport).
 *
 * A transport failure is a plain `Error`; this subclass is the core's own answer, so the adapter can
 * tell "the core understood and refused" from "the core did not answer" without parsing prose.
 */
export class HcError extends Error {
  constructor(
    readonly kind: string,
    message: string,
  ) {
    super(message);
    this.name = "HcError";
  }
}

/**
 * A call the core did not answer within the client's limit. The request had left: the core may still
 * be running it, and a write may still land (hc 0.1.14 holds a terminal's keys behind its slow
 * history reads, then delivers them). A plain `Error` subclass, so a caller that does not care reads it
 * as the transport failure it always was; the adapter's key path tells it apart.
 */
export class HcTimeout extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`herdr-core ${method}: timed out after ${String(timeoutMs)}ms`);
    this.name = "HcTimeout";
  }
}

/**
 * A connection that closed, or failed with a socket error, after the request (or, for typing, the text)
 * was handed to the socket and before the answer came. A close keeps the message a plain Error carried
 * before; an error carries its own message after the method. Like {@link HcTimeout} it means "not
 * confirmed": the core may have acted on it. A close or an error before the request went out (a failed
 * dial) stays the plain error. node:net queues a write whole, so nothing here can prove that no byte
 * left once the request was handed over.
 */
export class HcNoReply extends Error {
  constructor(message: string, cause?: Error) {
    super(message, { cause });
    this.name = "HcNoReply";
  }
}

/**
 * The client socket an `hc` in this environment would dial, when the operator named none.
 *
 * The core's own rule (herdr-core docs/security.md § State and endpoints): `HC_SOCKET`, else
 * `$XDG_RUNTIME_DIR/herdr-core/<session>.sock`, else `/run/user/<uid>/herdr-core/<session>.sock`
 * when `/run/user/<uid>` exists, else the session's state directory,
 * `${XDG_STATE_HOME:-~/.local/state}/herdr-core/<session>/<session>.sock`, with the session from
 * `HC_SESSION` or `default`. macOS has neither `XDG_RUNTIME_DIR` nor `/run`, so its core sits in the
 * state directory. A `socket` setting in the core's config file is not followed: a bridge that
 * cannot find the socket here says where it looked, and `COLLIE_MUX_ENDPOINT_HERDR_CORE` names any
 * other path.
 */
export function defaultHcSocket(
  env: Readonly<Record<string, string | undefined>>,
  uid: number,
  dirExists: (path: string) => boolean = existsSync,
  home: string = homedir(),
): string {
  const named = (env.HC_SOCKET ?? "").trim();
  if (named.length > 0) return named;
  const session = (env.HC_SESSION ?? "").trim() || "default";
  const runtime = (env.XDG_RUNTIME_DIR ?? "").trim();
  if (runtime.length > 0) return `${runtime}/herdr-core/${session}.sock`;
  const userRun = `/run/user/${String(uid)}`;
  if (dirExists(userRun)) return `${userRun}/herdr-core/${session}.sock`;
  const stateHome = (env.XDG_STATE_HOME ?? "").trim() || `${home}/.local/state`;
  return `${stateHome}/herdr-core/${session}/${session}.sock`;
}

// ── Field readers, the parse. Every `typeof` in this file sits in one of these. ──

function asObject(value: JsonValue | undefined): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function asArray(value: JsonValue | undefined): JsonValue[] {
  return Array.isArray(value) ? value : [];
}

function str(record: JsonObject, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function num(record: JsonObject, key: string): number {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** A terminal's labels: every string value of the record, anything else dropped. */
export type HcLabels = Record<string, string>;

function labelsOf(value: JsonValue | undefined) {
  const labels: HcLabels = {};
  for (const [key, raw] of Object.entries(asObject(value))) {
    if (typeof raw === "string") labels[key] = raw;
  }
  return labels;
}

/** A status while {@link parseStatus} reads it. */
type MutableWireStatus = { -readonly [K in keyof WireStatus]: WireStatus[K] };

function parseStatus(value: JsonValue | undefined): WireStatus | null {
  if (value === null || value === undefined) return null;
  const record = asObject(value);
  const state = str(record, "state");
  if (state === "") return null;
  // The free text and the number ride as the core sent them; the one rule for them is
  // mux/program-status.ts, applied where the pane is made (layout.ts).
  const status: MutableWireStatus = { state, app: str(record, "app"), kind: str(record, "kind") };
  const msg = str(record, "msg");
  if (msg !== "") status.msg = msg;
  const title = str(record, "title");
  if (title !== "") status.title = title;
  const progress = record.progress;
  if (typeof progress === "number" && Number.isFinite(progress)) status.progress = progress;
  return status;
}

function parseForeground(value: JsonValue | undefined): WireForeground | null {
  if (value === null || value === undefined) return null;
  const record = asObject(value);
  const pid = record.pid;
  const argv = record.argv;
  const goodPid = typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? { pid } : {};
  const goodArgv = Array.isArray(argv) && argv.every((word): word is string => typeof word === "string") ? { argv } : {};
  return { name: str(record, "name"), cwd: str(record, "cwd"), ...goodPid, ...goodArgv };
}

function statusReportCount(record: JsonObject): number {
  return Object.keys(asObject(record.records)).length + (record.status === null || record.status === undefined ? 0 : 1);
}

/** One terminal record. Exported for the fake core, which builds its answers from the same shape. */
export function parseTerminal(value: JsonValue | undefined): WireTerminal {
  const record = asObject(value);
  return {
    address: str(record, "address"),
    name: str(record, "name"),
    labels: labelsOf(record.labels),
    state: str(record, "state"),
    cwd: str(record, "cwd"),
    cols: num(record, "cols"),
    rows: num(record, "rows"),
    title: str(record, "title"),
    status: parseStatus(record.status),
    foreground: parseForeground(record.foreground),
    parent: str(record, "parent"),
  };
}

/** herdr-app's document, or `null` when it was never written or is not the shape herdr-app writes. */
export function parseLayout(value: JsonValue | undefined): WireLayout | null {
  const record = asObject(value);
  if (!Array.isArray(record.spaces)) return null;
  const spaces = asArray(record.spaces).map((raw) => {
    const space = asObject(raw);
    return {
      id: str(space, "id"),
      name: str(space, "name"),
      folder: str(space, "folder"),
      tabs: asArray(space.tabs)
        .map((tab) => ({ id: str(asObject(tab), "id"), name: str(asObject(tab), "name") }))
        .filter((tab) => tab.id !== ""),
    };
  });
  return { spaces: spaces.filter((space) => space.id !== "") };
}

/** One JSON-RPC answer, decoded: its `result`, or an {@link HcError} for its `error`. */
function decodeAnswer(message: JsonObject, method: string): JsonValue {
  if (message.error !== undefined) {
    const error = asObject(message.error);
    const kind = str(asObject(error.data), "kind") || "unknown";
    throw new HcError(kind, `herdr-core ${method}: ${kind}: ${str(error, "message")}`);
  }
  if (message.result === undefined) throw new Error(`herdr-core ${method}: the answer carried no result`);
  return message.result;
}

function parseLine(line: string): JsonObject | null {
  try {
    return asObject(JSON.parse(line));
  } catch {
    return null;
  }
}

/** One frame: `[channel u32 LE][kind u8][len u32 LE][payload]`. */
function frame(channel: number, kind: number, payload: Uint8Array): Buffer {
  const header = Buffer.alloc(9);
  header.writeUInt32LE(channel, 0);
  header.writeUInt8(kind, 4);
  header.writeUInt32LE(payload.length, 5);
  return Buffer.concat([header, payload]);
}

/** One frame off the wire. */
interface Frame {
  readonly channel: number;
  readonly kind: number;
  readonly payload: Buffer;
}

/** The whole frames at the front of a buffer, and the bytes after them. */
interface FrameTake {
  readonly frames: Frame[];
  readonly rest: Buffer;
}

/** Whole frames off the front of `buf`, and what is left over. */
function takeFrames(buf: Buffer, maxPayload = Infinity): FrameTake {
  const frames: Frame[] = [];
  let offset = 0;
  while (buf.length - offset >= 9) {
    const length = buf.readUInt32LE(offset + 5);
    if (length > maxPayload) throw new Error("herdr-core terminal.attach: frame exceeds the snapshot limit");
    if (buf.length - offset < 9 + length) break;
    frames.push({
      channel: buf.readUInt32LE(offset),
      kind: buf.readUInt8(offset + 4),
      payload: buf.subarray(offset + 9, offset + 9 + length),
    });
    offset += 9 + length;
  }
  return { frames, rest: buf.subarray(offset) };
}

let idCounter = 0;

function nextId(): number {
  idCounter += 1;
  return idCounter;
}

/**
 * The methods the adapter next door actually calls: the shape it depends on, rather than this
 * class. A `Pick` of {@link HcClient}, so it cannot drift from the real transport, and the shape
 * the fake core implements (MUX_CONTRIBUTING.md § Your deliverable).
 */
export type HcRpc = Pick<
  HcClient,
  | "hello"
  | "listTerminals"
  | "getTerminal"
  | "readTerminal"
  | "pressKeys"
  | "typeRaw"
  | "killTerminal"
  | "runShell"
  | "readLayout"
  | "subscribe"
>;

/**
 * Whether a plain read can be given its colours: a complete one, or a history read the core calls incomplete because the pane holds
 * fewer rows of scrollback than were asked for (`how: history`, measured 2026-11-24: asking for 3000 rows of a pane that holds
 * about 1900 answers all of them with `complete: false`). The paint is proved against the rows either way, so a read that really
 * lacks rows (a full-screen program answering with its screen alone, `how: screen`) still fails the proof and stays plain.
 * @param read The plain read.
 * @param asked How many rows of scrollback were asked for (0 for the screen alone, which must be complete).
 * @returns True when the paint may be tried against this read.
 * TEST:client.test.ts[a read of more rows than the pane holds keeps its colours]
 */
function styleable(read: WireRead, asked: number): boolean {
  return read.complete || (asked > 0 && read.how === "history");
}

export class HcClient {
  constructor(
    private readonly socketPath: string,
    private readonly timeoutMs = DEFAULT_HC_TIMEOUT_MS,
    private readonly silenceMs = HC_STREAM_SILENCE_MS,
  ) {}

  /** Whether this client has ever proved a styled read. Until then a failed one is retried once, afterwards twice (STYLED_ATTEMPTS). */
  private styledSeen = false;

  /** One plain-mode call on its own connection. Rejects on an error answer, a timeout or a close. */
  private call(method: string, params: JsonObject = {}, timeoutMs = this.timeoutMs): Promise<JsonValue> {
    const id = nextId();
    return new Promise<JsonValue>((resolve, reject) => {
      let buf = "";
      let settled = false;
      const socket: Socket = createConnection(this.socketPath);
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        fn();
      };
      const timer = setTimeout(
        () => finish(() => reject(new HcTimeout(method, timeoutMs))),
        timeoutMs,
      );
      // True once the request was handed to the socket; only a close or an error after that is
      // {@link HcNoReply}.
      let sent = false;
      socket.setEncoding("utf8");
      socket.on("connect", () => {
        sent = true;
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
      socket.on("data", (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const message = parseLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (message === null) {
            finish(() => reject(new Error(`herdr-core ${method}: the answer was not JSON`)));
            return;
          }
          if (message.id === id) {
            finish(() => {
              try {
                resolve(decodeAnswer(message, method));
              } catch (err) {
                reject(err);
              }
            });
            return;
          }
          nl = buf.indexOf("\n");
        }
      });
      socket.on("error", (err) => finish(() => reject(sent ? new HcNoReply(`herdr-core ${method}: ${err.message}`, err) : err)));
      socket.on("close", () => {
        const closed = `herdr-core ${method}: connection closed before the answer`;
        finish(() => reject(sent ? new HcNoReply(closed) : new Error(closed)));
      });
    });
  }

  /** The handshake at {@link HC_GENERATION}. A core outside it answers `unsupported_generation`. */
  async hello(): Promise<WireHello> {
    const result = asObject(await this.call("hello", { generation: HC_GENERATION }));
    const core = asObject(result.core);
    return {
      generation: num(result, "generation"),
      version: str(result, "version"),
      coreId: str(core, "id"),
      coreName: str(core, "name"),
    };
  }

  /** `server.status`: how many terminals the core keeps right now (M74 spec 04, `collie doctor`). */
  async serverStatus(): Promise<WireServerStatus> {
    const result = asObject(await this.call("server.status", {}));
    return { version: str(result, "version"), live: num(result, "live"), finished: num(result, "finished") };
  }

  /** Every LIVE terminal: this machine's, then each added machine's (`machine/t7`). */
  async listTerminals(): Promise<WireTerminal[]> {
    const result = asObject(await this.call("terminal.list", {}));
    return asArray(result.terminals).map(parseTerminal);
  }

  /** One terminal, live or finished. An unknown address rejects with `not_found`. */
  async getTerminal(address: string): Promise<WireTerminal> {
    return parseTerminal(await this.call("terminal.get", { terminal: address }));
  }

  /** The plain read, and for a `preserve` read of a complete answer one validated first paint beside it: the screen
   * alone for `lines` 0, the screen with `lines` rows of scrollback above it for `lines` above 0 (the phone's Load
   * older). Old callers stay plain. Unsupported repaint forms retain that plain read. A paint that is whole but no longer
   * agrees with the plain read (the screen moved between them) is tried again, up to {@link STYLED_ATTEMPTS} times. A transport error of the
   * screen read is thrown; styling the scrollback never fails a read that already succeeded in plain text.
   *
   * @param address The terminal.
   * @param lines How many rows of scrollback to read above the screen; 0 reads the screen alone.
   * @param styling `preserve` asks for colour and text attributes when the paint can be proved; `strip` is plain.
   * @returns The plain read, with `styled: true` and SGR in its text when the styled form was proved.
   * TEST:client.test.ts[a read with scrollback keeps its colours, and never fails because of them]
   */
  async readTerminal(address: string, lines: number, styling: "preserve" | "strip" = "strip"): Promise<WireRead> {
    const started = Date.now();
    const asked = Math.max(0, Math.floor(lines));
    let read = await this.plainRead(address, asked);
    if (styling !== "preserve") return read;
    // A try that fails because the screen moved between the two reads is made again with a fresh plain read, so the text
    // the paint is proved against is as new as the paint (see STYLED_ATTEMPTS). Errors and a read without time are not retried.
    const attempts = this.styledSeen ? STYLED_ATTEMPTS : 2;
    for (let attempt = 0; attempt < attempts && styleable(read, asked); attempt++) {
      if (attempt > 0) {
        // The earlier plain read is still a good answer for a scrollback read, so a failure of this one does not fail it.
        try {
          read = await this.plainRead(address, asked);
        } catch (err) {
          if (asked > 0) return read;
          throw err;
        }
      }
      if (!styleable(read, asked)) break;
      const remaining = this.timeoutMs - (Date.now() - started);
      // Colour on scrollback is a nicety on top of an answer already in hand: out of time or any failure of the
      // observer returns the plain rows. The screen read keeps its rule (a transport error is not hidden).
      if (remaining <= 0) {
        if (asked > 0) return read;
        throw new HcTimeout("terminal.attach", this.timeoutMs);
      }
      let pass: { styled: string | null; retry: boolean };
      try {
        pass = await this.styledPass(address, asked, read, remaining);
      } catch (err) {
        if (asked > 0) return read;
        throw err;
      }
      if (pass.styled !== null) {
        read.text = pass.styled;
        read.styled = true;
        this.styledSeen = true;
        break;
      }
      if (!pass.retry) break;
    }
    return read;
  }

  /** One plain `terminal.read`, shaped as a {@link WireRead}.
   * @param address The terminal.
   * @param asked How many rows of scrollback to read above the screen (0 reads the screen alone).
   * @returns The core's text and completeness, with `how` and `why` when it gave them.
   */
  private async plainRead(address: string, asked: number): Promise<MutableRead> {
    const result = asObject(await this.call("terminal.read", { terminal: address, lines: asked }));
    const read: MutableRead = { text: str(result, "text"), complete: result.complete !== false };
    const how = str(result, "how");
    const why = str(result, "why");
    if (how !== "") read.how = how;
    if (why !== "") read.why = why;
    return read;
  }

  /** One styled try: an observer's first paint, proved against the plain read it is handed.
   * @param address The terminal.
   * @param asked The scrollback rows the plain read and the paint both carry.
   * @param read The plain read the paint must agree with, row by row.
   * @param remaining What is left of the read's time.
   * @returns The styled text, or `null` when the paint could not be proved; `retry` says whether another try can help: it
   *   can when the paint was whole but the screen had moved (or the size changed), it cannot when the paint form is not
   *   known (no end marker, split UTF-8), which a second try would meet again and only make slower.
   * TEST:client.test.ts[a screen that moved between the two reads is read again]
   */
  private async styledPass(address: string, asked: number, read: WireRead, remaining: number): Promise<{ styled: string | null; retry: boolean }> {
    const snapshot = await this.observeSnapshot(address, remaining, asked);
    if (snapshot.size === null) return { styled: null, retry: true };
    // Frame boundaries do not delimit first_paint: the outbox can split it or merge live bytes.
    // Find the known metadata end in bytes, so invalid/split UTF-8 in later live output is ignored.
    const end = firstPaintEnd(snapshot.paint.toString("latin1"), snapshot.size.reports);
    if (end === null) return { styled: null, retry: false };
    let paint: string;
    try {
      paint = new TextDecoder("utf-8", { fatal: true }).decode(snapshot.paint.subarray(0, end));
    } catch {
      return { styled: null, retry: false }; // a split/invalid UTF-8 paint is not a complete styled snapshot
    }
    // An incomplete history read is the whole scrollback (the pane holds fewer rows than were asked for): the paint is proved
    // against it row by row like any other, so it is offered to the proof as a whole read.
    return { styled: styledRead(paint, { text: read.text, complete: styleable(read, asked) }, snapshot.size), retry: true };
  }

  /** One short-lived observer. CLOSE detaches it once the first paint is whole. Drain the
   * bounded queued bytes through CLOSE acknowledgement, with read credits only: never input,
   * resize, focus or display facts. The remaining budget includes the preceding plain read.
   *
   * @param address The terminal.
   * @param budgetMs What is left of the read's time, the preceding plain read included.
   * @param history How many rows of scrollback the core puts in front of the screen in the paint (0: none).
   * @returns The queued paint bytes and the terminal's size, or `size: null` (and no bytes) when the dimensions
   *   moved during the read, or when a paint with scrollback outgrew {@link MAX_HISTORY_PAINT}: the caller stays plain.
   */
  private observeSnapshot(address: string, budgetMs: number, history = 0): Promise<{ paint: Buffer; size: SnapshotSize | null }> {
    return new Promise((resolve, reject) => {
      const socket: Socket = createConnection(this.socketPath);
      let settled = false;
      let framed = false;
      let lineBuf = "";
      let frameBuf: Buffer = Buffer.alloc(0);
      let before: WireTerminal | null = null;
      let beforeReports = 0;
      let size: SnapshotSize | null = null;
      let channel = -1;
      let paintChannel = -1;
      const paint: Buffer[] = [];
      let paintBytes = 0;
      // Whether the win32-mode marker that starts the end of the paint has been seen, and the last bytes before
      // the newest frame so a marker split across two frames is still found. The full end check (which joins the
      // whole paint) only runs once the marker is in: with scrollback the paint is hundreds of frames long and
      // joining it on every frame would be quadratic.
      let sawMarker = false;
      let carry = "";
      let closing = false;
      // Armed while the attach answer is in and the first paint is not whole yet; see closeWhenPainted.
      let quiet: ReturnType<typeof setTimeout> | undefined;
      const getId = nextId(), attachId = nextId();
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(quiet);
        socket.destroy();
        fn();
      };
      const timer = setTimeout(() => finish(() => reject(new HcTimeout("terminal.attach", this.timeoutMs))), budgetMs);
      const sendRpc = (id: number, method: string, params: JsonObject) =>
        socket.write(frame(0, FRAME_DATA, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }))));
      const closeObserver = () => {
        if (channel < 0 || closing) return;
        if (paintChannel >= 0 && channel !== paintChannel) throw new Error("herdr-core terminal.attach: unexpected snapshot channel");
        closing = true;
        clearTimeout(quiet);
        socket.write(frame(channel, FRAME_CLOSE, Buffer.alloc(0)));
      };
      // The core sends the first paint in DATA frames of at most 16 KiB and gives the next one only after our
      // read credit, and a CLOSE ends whatever is still queued. A screen as big as a real window (279x76 with
      // colours is well over 16 KiB) therefore arrives cut short if CLOSE goes out with the attach answer, and
      // the cut paint has no end marker, so every such read fell back to plain text. Close only when the marker
      // (win32 mode plus the status reports) is in, when the dimensions already changed (the read stays plain
      // anyway), or when nothing new came for SNAPSHOT_QUIET_MS (a core with another paint form).
      // TEST:client.test.ts[a first paint larger than one DATA frame is read whole before CLOSE]
      const closeWhenPainted = () => {
        if (channel < 0 || closing) return;
        if (size === null || (paintBytes > 0 && sawMarker && firstPaintEnd(Buffer.concat(paint, paintBytes).toString("latin1"), size.reports) !== null)) {
          closeObserver();
          return;
        }
        clearTimeout(quiet);
        quiet = setTimeout(() => {
          try { closeObserver(); } catch (err) { finish(() => reject(err)); }
        }, SNAPSHOT_QUIET_MS);
      };
      const onRpc = (message: JsonObject) => {
        if (message.id === getId) {
          const record = asObject(decodeAnswer(message, "terminal.get"));
          before = parseTerminal(record);
          beforeReports = statusReportCount(record);
          if (before.address !== address) throw new Error("herdr-core terminal.get: snapshot names another terminal");
          // The paint is asked for one screen more scrollback than the plain read has: the two reads are not cut at the same row (the
          // plain read counts back from the last non-empty row, so it can reach into what the paint calls scrollback), and the proof
          // (styledRead) needs the paint to start no later than the plain read does. The surplus rows are cut away there.
          sendRpc(attachId, "terminal.attach", {
            terminal: address,
            cols: before.cols,
            rows: before.rows,
            observe: true,
            history: history > 0 ? history + before.rows : 0,
          });
        } else if (message.id === attachId) {
          const result = asObject(decodeAnswer(message, "terminal.attach"));
          channel = num(result, "channel");
          if (!Number.isInteger(channel) || channel <= 0) throw new Error("herdr-core terminal.attach: invalid snapshot channel");
          const record = asObject(result.terminal);
          const after = parseTerminal(record), reports = statusReportCount(record);
          if (before !== null && after.address === address && after.cols === before.cols && after.rows === before.rows && reports === beforeReports) {
            size = { cols: after.cols, rows: after.rows, reports };
          }
          closeWhenPainted();
        }
      };
      const onFrames = (chunk: Buffer) => {
        frameBuf = Buffer.concat([frameBuf, chunk]);
        const taken = takeFrames(frameBuf, MAX_FRAME_PAYLOAD);
        frameBuf = taken.rest;
        for (const incoming of taken.frames) {
          if (incoming.channel === 0 && incoming.kind === FRAME_DATA) {
            const message = parseLine(incoming.payload.toString("utf8"));
            if (message === null) throw new Error("herdr-core terminal.attach: invalid snapshot reply");
            onRpc(message);
          } else if (incoming.channel !== 0 && incoming.kind === FRAME_DATA) {
            if (paintChannel < 0) paintChannel = incoming.channel;
            if (incoming.channel !== paintChannel || (channel >= 0 && incoming.channel !== channel)) {
              throw new Error("herdr-core terminal.attach: unexpected snapshot stream");
            }
            paintBytes += incoming.payload.length;
            if (paintBytes > (history > 0 ? MAX_HISTORY_PAINT : MAX_FRAME_PAYLOAD)) {
              if (history === 0) throw new Error("herdr-core terminal.attach: queued snapshot exceeds its limit");
              // Too much scrollback to style: not a failure, the read stays plain. Dropping the connection ends the observer.
              finish(() => resolve({ paint: Buffer.alloc(0), size: null }));
              return;
            }
            paint.push(incoming.payload);
            const frameText = incoming.payload.toString("latin1");
            if (!sawMarker && `${carry}${frameText}`.includes("\x1b[?9001")) sawMarker = true;
            carry = frameText.slice(-8);
            // Credits consume output only. They let a multi-frame paint drain before CLOSE without
            // holding an observer open or granting input, resize, focus or display facts.
            const credit = Buffer.alloc(4);
            credit.writeUInt32LE(incoming.payload.length, 0);
            socket.write(frame(incoming.channel, FRAME_CREDIT, credit));
            closeWhenPainted();
          } else if (incoming.channel === channel && incoming.kind === FRAME_CLOSE) {
            if (!closing || paintBytes === 0) throw new Error("herdr-core terminal.attach: closed before a snapshot");
            finish(() => resolve({ paint: Buffer.concat(paint, paintBytes), size }));
          }
          if (settled) return;
        }
      };
      socket.on("connect", () => {
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: nextId(), method: "hello", params: { generation: HC_GENERATION, framed: true } })}\n`);
      });
      socket.on("data", (chunk: Buffer) => {
        try {
          if (framed) { onFrames(chunk); return; }
          lineBuf += chunk.toString("latin1");
          if (lineBuf.length > MAX_FRAME_PAYLOAD) throw new Error("herdr-core terminal.attach: snapshot handshake exceeds its limit");
          const nl = lineBuf.indexOf("\n");
          if (nl < 0) return;
          const hello = parseLine(Buffer.from(lineBuf.slice(0, nl), "latin1").toString("utf8"));
          const rest = Buffer.from(lineBuf.slice(nl + 1), "latin1");
          decodeAnswer(hello ?? {}, "hello");
          framed = true;
          sendRpc(getId, "terminal.get", { terminal: address });
          if (rest.length > 0) onFrames(rest);
        } catch (err) {
          finish(() => reject(err));
        }
      });
      socket.on("error", (err) => finish(() => reject(err)));
      socket.on("close", () => finish(() => reject(new Error("herdr-core terminal.attach: snapshot stream closed before acknowledgement"))));
    });
  }

  /** Named keys, in order, encoded by the core for the program's keyboard mode.
   * The existing wait covers one key; each extra key adds the core's measured pacing time.
   * Reserve the base allowance for the binding read. Never extend a longer configured wait.
   * A timeout still leaves the core's queue running: it is unconfirmed, never safe to resend.
   */
  async pressKeys(address: string, keys: readonly string[]): Promise<void> {
    const cap = Math.max(this.timeoutMs, HC_KEY_REQUEST_BUDGET_MS - this.timeoutMs);
    const paced = this.timeoutMs + Math.max(0, keys.length - 1) * HC_KEY_GAP_MS;
    await this.call("terminal.keys", { terminal: address, keys: [...keys] }, Math.min(cap, paced));
  }

  /** End the program: hangup, then terminate, then kill. */
  async killTerminal(address: string): Promise<void> {
    await this.call("terminal.kill", { terminal: address });
  }

  /**
   * A new terminal running this machine's shell. `no_parent` and `no_notify`, so a bridge that
   * itself runs inside an hc terminal never gets notes typed into that terminal.
   */
  async runShell(request: RunShellRequest): Promise<WireTerminal> {
    const params: JsonObject = { labels: { ...request.labels }, no_parent: true, no_notify: true };
    if (request.cwd !== undefined) params.cwd = request.cwd;
    return parseTerminal(await this.call("terminal.run", params));
  }

  /** herdr-app's layout document, or `null` when herdr-app never wrote one. */
  async readLayout(): Promise<WireLayout | null> {
    const result = asObject(await this.call("doc.get", { name: "herdr-app" }));
    return parseLayout(result.value);
  }

  /**
   * Type `text` into the terminal as raw input, pressing nothing after it.
   *
   * One framed connection: `hello {framed}`, `terminal.get` for the size, `terminal.attach` at that
   * same size, the text as DATA on the attach channel, then CLOSE and the core's CLOSE back. The
   * paint the core streams on the channel meanwhile is read and dropped. HC_API.md § Typing.
   */
  typeRaw(address: string, text: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket: Socket = createConnection(this.socketPath);
      let settled = false;
      let framed = false;
      let lineBuf = "";
      let frameBuf: Buffer = Buffer.alloc(0);
      let channel = -1;
      // True once the text went to the socket. A close before it typed nothing; a close after it may
      // follow text the core already took ({@link HcNoReply}).
      let textSent = false;
      const getId = nextId();
      const attachId = nextId();
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        fn();
      };
      const timer = setTimeout(
        () => finish(() => reject(new HcTimeout("terminal.attach", this.timeoutMs))),
        this.timeoutMs,
      );
      const sendRpc = (id: number, method: string, params: JsonObject) => {
        socket.write(frame(0, FRAME_DATA, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }))));
      };
      const onRpc = (message: JsonObject) => {
        if (message.id === getId) {
          let terminal: WireTerminal;
          try {
            terminal = parseTerminal(decodeAnswer(message, "terminal.get"));
          } catch (err) {
            finish(() => reject(err));
            return;
          }
          sendRpc(attachId, "terminal.attach", { terminal: address, cols: terminal.cols, rows: terminal.rows });
          return;
        }
        if (message.id !== attachId) return;
        try {
          channel = num(asObject(decodeAnswer(message, "terminal.attach")), "channel");
        } catch (err) {
          finish(() => reject(err));
          return;
        }
        const bytes = Buffer.from(text, "utf8");
        textSent = true;
        for (let offset = 0; offset < bytes.length; offset += MAX_FRAME_PAYLOAD) {
          socket.write(frame(channel, FRAME_DATA, bytes.subarray(offset, offset + MAX_FRAME_PAYLOAD)));
        }
        socket.write(frame(channel, FRAME_CLOSE, Buffer.alloc(0)));
      };
      const onFrames = (chunk: Buffer) => {
        frameBuf = Buffer.concat([frameBuf, chunk]);
        const taken = takeFrames(frameBuf);
        frameBuf = taken.rest;
        for (const { channel: on, kind, payload } of taken.frames) {
          if (on === 0 && kind === FRAME_DATA) {
            const message = parseLine(payload.toString("utf8"));
            if (message !== null) onRpc(message);
          } else if (on === channel && kind === FRAME_CLOSE) {
            // The core's CLOSE answers ours: everything before it was taken.
            finish(() => resolve());
            return;
          }
          if (settled) return;
        }
      };
      socket.on("connect", () => {
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: nextId(), method: "hello", params: { generation: HC_GENERATION, framed: true } })}\n`);
      });
      socket.on("data", (chunk: Buffer) => {
        if (framed) {
          onFrames(chunk);
          return;
        }
        // Until the hello answer, the connection is plain: one line, and frames may follow it in
        // the same chunk.
        lineBuf += chunk.toString("latin1");
        const nl = lineBuf.indexOf("\n");
        if (nl < 0) return;
        const hello = parseLine(Buffer.from(lineBuf.slice(0, nl), "latin1").toString("utf8"));
        const rest = Buffer.from(lineBuf.slice(nl + 1), "latin1");
        try {
          decodeAnswer(hello ?? {}, "hello");
        } catch (err) {
          finish(() => reject(err));
          return;
        }
        framed = true;
        sendRpc(getId, "terminal.get", { terminal: address });
        if (rest.length > 0) onFrames(rest);
      });
      socket.on("error", (err) => finish(() => reject(textSent ? new HcNoReply(`herdr-core terminal.attach: ${err.message}`, err) : err)));
      socket.on("close", () => {
        const closed = "herdr-core terminal.attach: connection closed before the core closed the stream";
        finish(() => reject(textSent ? new HcNoReply(closed) : new Error(closed)));
      });
    });
  }

  /**
   * Open a LONG-LIVED `events.subscribe` stream over every terminal and document.
   *
   * The answer (a snapshot) brings the stream up. After it each line is a notification: `event`,
   * `heartbeat` or `missed`. A heartbeat only keeps the stream alive; `missed` reaches the caller
   * as an event of that type, because it means "read everything again". Events at or below the seq
   * of the last `missed` are dropped, as the core's docs ask. `onDown` fires exactly once, for any
   * reason, including {@link HC_STREAM_SILENCE_MS} without a line; `close()` is idempotent.
   */
  subscribe(opts: SubscribeOptions): EventStream {
    const id = nextId();
    const socket: Socket = createConnection(this.socketPath);
    let buf = "";
    let down = false;
    let up = false;
    let floor = -1;
    let silence: ReturnType<typeof setTimeout> | null = null;

    const fireDown = (reason: string) => {
      if (down) return;
      down = true;
      if (silence !== null) clearTimeout(silence);
      socket.destroy();
      opts.onDown(reason);
    };
    const arm = (ms: number, reason: string) => {
      if (silence !== null) clearTimeout(silence);
      silence = setTimeout(() => fireDown(reason), ms);
    };
    // A core that takes the connection and never answers counts as down, not healthy.
    arm(this.timeoutMs, "no answer to events.subscribe");

    const handle = (message: JsonObject) => {
      if (!up) {
        if (message.id !== id) return;
        if (message.error !== undefined) {
          const error = asObject(message.error);
          fireDown(`${str(asObject(error.data), "kind")}: ${str(error, "message")}`);
          return;
        }
        up = true;
        arm(this.silenceMs, "no heartbeat from herdr-core");
        opts.onUp();
        return;
      }
      arm(this.silenceMs, "no heartbeat from herdr-core");
      const params = asObject(message.params);
      if (message.method === "missed") {
        floor = num(params, "seq");
        opts.onEvent({ type: "missed", terminal: "", seq: floor });
        return;
      }
      if (message.method !== "event") return;
      const seq = num(params, "seq");
      if (seq <= floor) return;
      opts.onEvent({ type: str(params, "type"), terminal: str(params, "terminal"), seq });
    };

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "events.subscribe", params: {} })}\n`);
    });
    socket.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        // `down` turns true inside fireDown, called from handle() below.
        if (down) return;
        const message = parseLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (message === null) {
          fireDown("protocol error: an event line was not JSON");
          return;
        }
        handle(message);
        nl = buf.indexOf("\n");
      }
    });
    socket.on("error", (err) => fireDown(err.message || "socket error"));
    socket.on("close", () => fireDown("connection closed"));
    return { close: () => fireDown("closed") };
  }
}

/** What `collie doctor` learns by dialling the core: `hello` then `server.status`. */
export interface HcCoreReading {
  readonly version: string;
  readonly generation: number;
  readonly live: number;
}

/** The two calls the `hc-socket` doctor row makes, each under `timeoutMs`. Rejects on any failure. */
export async function readHcCore(socketPath: string, timeoutMs: number): Promise<HcCoreReading> {
  const client = new HcClient(socketPath, timeoutMs);
  const hello = await client.hello();
  const status = await client.serverStatus();
  return { version: hello.version || status.version, generation: hello.generation, live: status.live };
}
