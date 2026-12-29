import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";

import { leadStore } from "../bridge/crew/fixtures.ts";
import { serializeTrustStore, TrustStore } from "../bridge/crew/trust-store.ts";
import type { HostProbe } from "../bridge/mux/host-candidates.ts";
import { hostFor } from "../bridge/host.ts";
import { crewDelta } from "./crew-delta.ts";
import { coreRunning, onlyRunningCores, socketAnswers } from "./dogr-running-cores.ts";
import { fakeOps } from "./fakes.ts";
import { realExec } from "./sys.ts";

// Real sockets and real child processes, but no real core: every tool is a script in a scratch folder
// that writes its name into a file, and every socket is in the same folder. Unix only, as the cores are.

const FAKES = ["hc", "dgrn", "herdr", "ssh"] as const;

let dir = "";
let servers: Server[] = [];

beforeEach(() => {
  // A short path: a socket's name may have about 100 characters.
  dir = mkdtempSync("/tmp/dogr-cores-");
  for (const tool of FAKES) {
    const file = join(dir, tool);
    writeFileSync(file, `#!/bin/sh\necho "${tool} $*" >> "${dir}/calls"\necho '{"machines":[{"target":"vps-${tool}"}]}'\n`);
    chmodSync(file, 0o755);
  }
});

afterEach(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  servers = [];
  rmSync(dir, { recursive: true, force: true });
});

/** The environment of a run: the fakes first, and both cores' sockets in the scratch folder. */
const env = () => ({ PATH: `${dir}:/usr/bin:/bin`, HOME: dir, HC_SOCKET: join(dir, "hc.sock"), DGRN_SOCKET: join(dir, "dgrn.sock") });

/** Something that accepts connections where a core would. */
async function listen(name: string): Promise<void> {
  const server = createServer((socket) => socket.destroy());
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(join(dir, name), resolve));
}

/** The commands the fakes were run with. */
const calls = (): string[] => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : []);

/** What `collie doctor`, `start` and `crew status` run, with real child processes. */
async function delta() {
  const exec = realExec(env(), dir);
  // The guard of this file: not one command may be the machine's own.
  for (const tool of FAKES) expect(exec.which(tool)).toBe(join(dir, tool));
  const store = new TrustStore("/state", { read: async () => serializeTrustStore(leadStore()), write: async () => {} });
  return crewDelta({ exec, store, ops: fakeOps(), host: hostFor("linux") });
}

describe.skipIf(process.platform === "win32")("socketAnswers", () => {
  test("only a listener counts: not a missing socket and not a file that was left over", async () => {
    expect(await socketAnswers(join(dir, "none.sock"))).toBe(false);
    writeFileSync(join(dir, "old.sock"), "");
    expect(await socketAnswers(join(dir, "old.sock"))).toBe(false);
    await listen("live.sock");
    expect(await socketAnswers(join(dir, "live.sock"))).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("coreRunning", () => {
  test("each tool is judged by its own socket", async () => {
    await listen("dgrn.sock");
    expect(await coreRunning(env(), "hc")).toBe(false);
    expect(await coreRunning(env(), "dgrn")).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("onlyRunningCores", () => {
  test("a stopped core's command never runs, and its machines are simply not there", async () => {
    const found = await delta();
    expect(calls().filter((c) => c.startsWith("hc") || c.startsWith("dgrn"))).toEqual([]);
    expect(found.missing.map((m) => m.source)).not.toContain("herdr-core");
  });

  test("a running core is still asked", async () => {
    await listen("hc.sock");
    const found = await delta();
    expect(calls()).toContain("hc machine ls --json");
    expect(calls().some((c) => c.startsWith("dgrn"))).toBe(false);
    expect(found.missing).toContainEqual({ source: "herdr-core", targets: ["vps-hc"] });
  });

  test("other commands and other tools pass, and an Exec that cannot tell changes nothing", async () => {
    const ran: string[] = [];
    const probe: HostProbe = {
      warn: () => {},
      run: (tool, args) => {
        ran.push([tool, ...args].join(" "));
        return { code: 0, stdout: "", stderr: "", found: true };
      },
    };
    const gated = await onlyRunningCores({ coreRunning: async () => false }, probe);
    expect(gated.run("hc", ["machine", "ls", "--json"], 1).found).toBe(false);
    gated.run("hc", ["--version"], 1);
    gated.run("herdr", ["machine", "list", "--json"], 1);
    expect(ran).toEqual(["hc --version", "herdr machine list --json"]);
    expect(await onlyRunningCores({}, probe)).toBe(probe);
  });
});
