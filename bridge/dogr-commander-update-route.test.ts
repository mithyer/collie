// A made-up updater only: nothing is looked for or installed.
import { expect, test } from "bun:test";
import { AuditLog } from "./audit.ts";
import { dogrCommanderUpdateGet, dogrCommanderUpdatePost } from "./dogr-commander-update-route.ts";
import type { CommanderUpdater, CommanderUpdateWire } from "./dogr-commander-update.ts";
import type { DogrWorkspaceRPC } from "./dogr-workspaces-rpc.ts";

const rpc: DogrWorkspaceRPC = { dogrWorkspaceCall: () => Promise.reject(new Error("no call is needed")) };
const IDLE: CommanderUpdateWire = { installed: "0.9.62", newest: "0.9.63", updatable: true, state: "idle" };
const installing = (target: string): CommanderUpdateWire => ({ ...IDLE, state: "installing", target });

/** An updater that answers this and notes what it was asked for. */
function updaterWith(started: Awaited<ReturnType<CommanderUpdater["start"]>>) {
  const targets: string[] = [];
  const updater: CommanderUpdater = {
    status: () => Promise.resolve(IDLE),
    known: () => IDLE,
    start: (target) => (targets.push(target), Promise.resolve(started)),
    settled: () => Promise.resolve(),
  };
  return { updater, targets };
}

/** Sends a body; gives the answer, the lines of the audit and what the updater was asked for. */
async function post(body: string, started: Awaited<ReturnType<CommanderUpdater["start"]>> = { began: true, status: installing("0.9.63") }, host: Partial<DogrWorkspaceRPC> = rpc) {
  const { updater, targets } = updaterWith(started);
  const lines: string[] = [];
  const audit = new AuditLog((line) => void lines.push(line), { content: "none" });
  const response = await dogrCommanderUpdatePost(host, new Request("http://made.up/", { method: "POST", body }), { audit, device: "phone", session: "main" }, updater);
  await Bun.sleep(0);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return { said: [response.status, await response.json()], lines, targets };
}

test("answers how it stands, and what is known when looking takes too long", async () => {
  const { updater } = updaterWith(null);
  const response = await dogrCommanderUpdateGet(rpc, updater);
  expect([response.status, response.headers.get("cache-control"), await response.json()]).toEqual([200, "no-store", IDLE]);
  const slow: CommanderUpdater = { ...updater, status: () => new Promise(() => undefined), known: () => installing("0.9.63") };
  expect(await (await dogrCommanderUpdateGet(rpc, slow, 20)).json()).toEqual(installing("0.9.63"));
  const other = await dogrCommanderUpdateGet({}, updater);
  expect([other.status, await other.json()]).toEqual([501, { code: "unsupported" }]);
});

test("each request that reached the updater is in the audit", async () => {
  const cases = [
    [{ began: true, status: installing("0.9.63") }, [202, installing("0.9.63")], { outcome: "started" }],
    [{ began: false, status: installing("0.9.62") }, [202, installing("0.9.62")], { outcome: "running" }],
    [null, [409, { code: "not_updatable" }], { outcome: "refused", reason: "not_updatable" }],
  ] as const;
  for (const [started, expected, outcome] of cases) {
    const { said, lines, targets } = await post('{"target":"0.9.63"}', started);
    expect([said, targets, lines.length]).toEqual([[...expected], ["0.9.63"], 1]);
    const { ts: _ts, ...line } = JSON.parse(lines[0] ?? "");
    expect(line).toMatchObject({ action: "commander.update", session: "main", device: "phone", detail: outcome });
  }
});

test("only a whole version and nothing beside it begins anything", async () => {
  const wrong = [
    "", "{", "null", "[]", '"0.9.63"', "{}", '{"target":1}', '{"target":"v0.9.63"}', '{"target":"0.9"}', '{"target":"0.9.63-beta.1"}', '{"target":"0.9.63\\n"}',
    '{"target":"--help"}', '{"target":"0.9.63; true"}', '{"target":"../1.2.3"}', '{"target":"0.9.63","url":"https://made.up"}', '{"target":"0.9.63","path":"/tmp/x"}', '{"target":["0.9.63"]}',
  ];
  for (const body of wrong) expect([body, await post(body)]).toEqual([body, { said: [400, { code: "invalid" }], lines: [], targets: [] }]);
  expect(await post(`{"target":"0.9.63"}${" ".repeat(1024)}`)).toEqual({ said: [413, { code: "large" }], lines: [], targets: [] });
  expect(await post('{"target":"0.9.63"}', null, {})).toEqual({ said: [501, { code: "unsupported" }], lines: [], targets: [] });
});
