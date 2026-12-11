// Dogr's versioned workspace document, shared with the native desktop client.
// TEST:bridge/dogr-workspaces-route.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- Every runtime check in this module parses the untrusted HTTP/core JSON boundary or verifies the adapter's opt-in method. */
import type { JsonObject, JsonValue } from "./json.ts";
import { HcError } from "./mux/herdr-core/client.ts";
import { dogrWorkspaceRPC, type WorkspaceHost } from "./dogr-workspaces-rpc.ts";
export { dogrWorkspaceRPC, type DogrWorkspaceRPC } from "./dogr-workspaces-rpc.ts";

/** The desktop document name; never read or write herdr-app's own layout. */
const DOCUMENT = "dogr-workspaces";
/** Core's document size bound, also enforced before parsing a phone's write. */
const LIMIT = 1024 * 1024;

/** Parses a JSON object without widening its values to unknown. */
function object(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses a JSON string list, including the empty desktop default. */
function strings(value: JsonValue | undefined): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** A title or picture field of the machine: absent, null (cleared) or text. */
function optionalText(value: JsonValue | undefined): boolean {
  return value === undefined || value === null || typeof value === "string";
}

/**
 * Validates the titles of the machine's terminals (schema 2): a map from the core's terminal address to a title and the
 * Unix second it was given, exactly the shape the desktop's closed format accepts.
 * @param value The `panes` member of a schema-2 layout.
 * @returns Whether every entry has a text `alias` and, if present, a non-negative integer `at`, and nothing else.
 */
function validPanes(value: JsonValue | undefined): boolean {
  if (value === undefined) return true;
  if (!object(value)) return false;
  return Object.values(value).every((pane) => object(pane)
    && Object.keys(pane).every((key) => key === "alias" || key === "at")
    && typeof pane.alias === "string"
    && (pane.at === undefined || (typeof pane.at === "number" && Number.isSafeInteger(pane.at) && pane.at >= 0)));
}

/**
 * Validates the same closed schema that the desktop accepts, without dropping unknown fields.
 * Schema 1 holds the workspace cards and their order; schema 2 adds the machine's own title and picture and the titles
 * of its terminals. Cores that were set up before schema 2 still hold schema 1 documents, which stay readable.
 * @param value A possible schema-1 or schema-2 document.
 * @returns Whether a desktop client can decode the entire document safely.
 */
export function validDogrWorkspace(value: JsonValue | undefined): value is JsonObject {
  if (!object(value) || Object.keys(value).some((key) => !["schema", "layout"].includes(key)) || (value.schema !== 1 && value.schema !== 2) || !object(value.layout)) return false;
  const layout = value.layout;
  const allowed = value.schema === 1 ? ["order", "cards"] : ["order", "cards", "alias", "emoji", "panes"];
  if (Object.keys(layout).some((key) => !allowed.includes(key)) || !strings(layout.order) || !object(layout.cards)) return false;
  if (!optionalText(layout.alias) || !optionalText(layout.emoji) || !validPanes(layout.panes)) return false;
  return Object.values(layout.cards).every((card) => object(card) && Object.entries(card).every(([key, item]) => {
    if (key === "tabs") return strings(item);
    return ["alias", "parent", "hollow"].includes(key) && (item === null || typeof item === "string");
  }));
}

/**
 * Serves one gated session's document, with optimistic writes and permanent identity checks.
 * @param req A GET or POST after Collie's normal device access gate and session resolver.
 * @param adapter The resolved session adapter, never a newly guessed default core.
 * @returns A document, a safe refusal, or a transport error without private core output.
 */
export async function dogrWorkspacesRoute(req: Request, adapter: WorkspaceHost): Promise<Response> {
  const rpc = dogrWorkspaceRPC(adapter);
  if (rpc === null) return Response.json({ code: "unsupported" }, { status: 501 });
  try {
    const hello = await rpc.dogrWorkspaceCall("hello", { generation: 1 });
    if (typeof hello !== "object" || hello === null || Array.isArray(hello)) throw new Error("invalid hello");
    const core = hello.core;
    if (typeof core !== "object" || core === null || Array.isArray(core) || typeof core.id !== "string" || !core.id) throw new Error("invalid identity");
    const coreID = core.id;
    let value: JsonValue | undefined;
    let answer: JsonValue;
    if (req.method === "POST") {
      // Bound the streamed body too: Content-Length is optional and cannot be trusted.
      const reader = req.body?.getReader();
      if (!reader) return Response.json({ code: "invalid_body" }, { status: 400 });
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > LIMIT + 4096) {
          await reader.cancel();
          return Response.json({ code: "too_large" }, { status: 413 });
        }
        chunks.push(part.value);
      }
      const body: JsonValue = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!object(body) || body.coreID !== coreID) return Response.json({ code: "identity_changed" }, { status: 409 });
      if (!("version" in body) || !Number.isSafeInteger(body.version) || Number(body.version) < 0 || !("value" in body) || !validDogrWorkspace(body.value)) return Response.json({ code: "invalid_document" }, { status: 400 });
      value = body.value;
      if (Buffer.byteLength(JSON.stringify(value)) > LIMIT) return Response.json({ code: "too_large" }, { status: 413 });
      answer = await rpc.dogrWorkspaceCall("doc.set", { name: DOCUMENT, version: Number(body.version), value });
    } else if (req.method === "GET") {
      answer = await rpc.dogrWorkspaceCall("doc.get", { name: DOCUMENT });
    } else return new Response(null, { status: 405 });
    if (typeof answer !== "object" || answer === null || Array.isArray(answer) || !Number.isSafeInteger(answer.version) || Number(answer.version) < 0) throw new Error("invalid version");
    // doc.set acknowledges a version only; echo exactly the document accepted by that version.
    const document = req.method === "POST" ? value : answer.value;
    if (document === undefined || !(Number(answer.version) === 0 && document === null) && !validDogrWorkspace(document)) return Response.json({ code: "unsupported_schema" }, { status: 422 });
    return Response.json({ coreID, version: answer.version, value: document });
  } catch (error) {
    if (error instanceof HcError && error.kind === "conflict") return Response.json({ code: "conflict" }, { status: 409 });
    if (error instanceof SyntaxError) return Response.json({ code: "invalid_body" }, { status: 400 });
    return Response.json({ code: "unavailable" }, { status: 502 });
  }
}
