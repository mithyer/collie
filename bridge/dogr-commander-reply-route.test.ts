// A scripted transport and a made-up commander in a temporary folder only.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "./audit.ts";
import { CLAIMS_SCHEMA } from "./dogr-commander.ts";
import { dogrCommanderReplyRoute } from "./dogr-commander-reply-route.ts";
import { REPLY_LARGEST } from "./dogr-commander-reply.ts";
import type { DogrWorkspaceRPC } from "./dogr-workspaces-rpc.ts";
import ASKS from "./fixtures/dogr-commander/asks.json";
import type { JsonObject, JsonValue } from "./json.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "dogr-reply-route-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const folder = join(root, "dogr-pi-commander", "0123456789abcdef");
mkdirSync(join(folder, "replies"), { recursive: true, mode: 0o700 });

const { form, permission } = ASKS.files;
const request = "00000000-0000-4000-9000-000000000001";
const TIMING = { find: 200, wait: 60, back: 60 };

/** A core with one commander, whose claim has these fields too. */
function core(claim: JsonObject = { folder }): DogrWorkspaceRPC {
  const claims = { schema: CLAIMS_SCHEMA, spaces: { "sp-1": { terminal: "t1", pid: 7, token: ASKS.token, since: 0, ...claim } } };
  const terminals: JsonValue = [{ address: "t1", state: "live", cwd: "/w", labels: { "herdr.space": "sp-1", "herdr.tab": "tb" }, foreground: { name: "node", argv: ["node", "/x/dgrm"] } }];
  return { dogrWorkspaceCall: (method) => Promise.resolve(method === "doc.get" ? { version: 1, value: claims } : { terminals }) };
}

/** Sends a body while the commander has this file; gives the answer and the lines of the audit. */
async function post(body: string | ReadableStream<Uint8Array>, file: JsonObject = form, rpc: Partial<DogrWorkspaceRPC> = core(), pane: string | null = "t1") {
  writeFileSync(join(folder, "ask.json"), JSON.stringify(file), { mode: 0o600 });
  const lines: string[] = [];
  const audit = new AuditLog((line) => void lines.push(line), { content: "none" });
  const req = new Request("http://made.up/", { method: "POST", body });
  const response = await dogrCommanderReplyRoute(rpc, req, pane, { audit, device: "phone", session: "main" }, TIMING);
  await Bun.sleep(0);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return { said: [response.status, await response.json()], lines };
}

const answers = [{ question: form.open.questions[0]?.id ?? "", chosen: [1], own: "private words" }];

test("the audit names the pane, the device, the kind and the outcome, and nothing of the answer", async () => {
  const cases = [
    [form, { ask: form.open.id, answers }, { outcome: "notTaken" }, { intent: "form", outcome: "notTaken" }],
    [form, { ask: form.open.id, touch: true }, { outcome: "notTaken" }, { intent: "touch", outcome: "notTaken" }],
    [permission, { ask: permission.open.id, button: 2 }, { outcome: "refused", why: "computer" }, { intent: "card", outcome: "refused", reason: "computer" }],
    [permission, { ask: form.open.id, button: 0 }, { outcome: "notTaken" }, { intent: "card", outcome: "notTaken" }],
    // A restart: nothing is offered, a question is in the way, and nobody takes the request.
    [ASKS.files.nothing, { renew: "0.9.64" }, { outcome: "refused", why: "none" }, { intent: "renew", outcome: "refused", reason: "none" }],
    [form, { renew: "0.9.64" }, { outcome: "refused", why: "open" }, { intent: "renew", outcome: "refused", reason: "open" }],
    [{ ...ASKS.files.nothing, version: "0.9.63", renewal: { version: "0.9.64", step: "offered" } }, { renew: "0.9.64" }, { outcome: "notTaken" }, { intent: "renew", outcome: "notTaken" }],
    // Sent before: it is only looked for.
    [form, { ask: form.open.id, answers, again: true }, { outcome: "unknown" }, { intent: "form", outcome: "unknown" }],
  ] as const;
  for (const [file, body, outcome, detail] of cases) {
    const { said, lines } = await post(JSON.stringify({ request, ...body }), file);
    expect(said).toEqual([200, outcome]);
    expect(lines).toHaveLength(1);
    const { ts: _ts, ...line } = JSON.parse(lines[0] ?? "");
    expect(line).toEqual({ action: "commander.answer", paneId: "t1", session: "main", device: "phone", detail });
    for (const kept of ["private", ASKS.token, root, request, "ask" in body ? body.ask : request, "Always"]) expect(lines[0]).not.toContain(kept);
  }
});

test("without a commander that takes answers nothing is written and nothing is noted", async () => {
  const good = JSON.stringify({ request, ask: form.open.id, answers });
  // It answers rightly, only too late.
  const fine = core();
  const slow: DogrWorkspaceRPC = {
    dogrWorkspaceCall: async (method, params) => {
      await Bun.sleep(TIMING.find);
      return fine.dogrWorkspaceCall(method, params);
    },
  };
  const broken = new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(new TextEncoder().encode(good.slice(0, 20))),
    pull: (controller) => controller.error(new Error("the phone left")),
  });
  const cases = [
    [await post("{"), [400, { code: "invalid" }]],
    [await post(JSON.stringify({ request, ask: form.open.id })), [400, { code: "invalid" }]],
    [await post("x".repeat(REPLY_LARGEST + 1)), [413, { code: "large" }]],
    // A body that breaks off is not a large one.
    [await post(broken), [400, { code: "invalid" }]],
    [await post(good, form, core(), null), [400, { code: "invalid" }]],
    [await post(good, form, core(), "t2"), [404, { code: "no_commander" }]],
    // An older dgrm, and a file of another start.
    [await post(good, form, core({})), [404, { code: "no_ask" }]],
    [await post(good, { ...form, token: "another" }), [404, { code: "no_ask" }]],
    [await post(good, form, {}), [501, { code: "unsupported" }]],
    // A core that takes too long: the lead would not wait for the rest.
    [await post(good, form, slow), [502, { code: "unavailable" }]],
  ] as const;
  for (const [{ said, lines }, expected] of cases) expect([said, lines]).toEqual([[...expected], []]);
  expect(readdirSync(join(folder, "replies"))).toEqual([]);
});
