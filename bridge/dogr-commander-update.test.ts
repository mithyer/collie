// A temporary home with stand-ins only: no real dgrm, no network.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCommanderUpdater, INSTALL_WITHIN_MS, LOOK_CACHE_MS, newestTag, runInstaller, TAGS_EVERY_MS, type Installer } from "./dogr-commander-update.ts";
import { isExecutableFile } from "./tools.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "dogr-update-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ref = (name: string): string => `003f${"a".repeat(40)} refs/${name}\n`;

/** Writes a program of a shell. */
function program(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

let made = 0;
/** A computer with `dgrm` 0.9.62, installed as install.sh does it, and a list with the tag v0.9.63. */
function computer(options: { readonly clone?: boolean; readonly install?: Installer; readonly withinMs?: number } = {}) {
  const home = join(root, String(made++));
  const bin = join(home, "bin");
  const current = join(home, options.clone === true ? "clone" : "share/current", "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(current, { recursive: true });
  const at = (name: string): string => join(home, name);
  writeFileSync(at("version"), "0.9.62");
  writeFileSync(at("tags"), ref("heads/main") + ref("tags/v0.9.62") + ref("tags/v0.9.63"));
  writeFileSync(at("next"), "0.9.63");
  for (const name of ["calls", "asked"]) writeFileSync(at(name), "");
  // `update` prints what must not be passed on.
  program(join(current, "dgrm.js"), [
    `if [ "$1" = --version ]; then echo "dgrm $(cat "${at("version")}")"; exit 0; fi`,
    `echo "$*" >> "${at("calls")}"; echo "private output ${home}"; cp "${at("next")}" "${at("version")}"; exit "$(cat "${at("exit")}" 2>/dev/null || echo 0)"`,
  ].join("\n"));
  symlinkSync(join(current, "dgrm.js"), join(bin, "dgrm"));
  program(join(bin, "node"), "echo v24.0.0");
  program(join(bin, "curl"), `echo "$*" >> "${at("asked")}"; cat "${at("tags")}"`);
  let time = 1_000_000;
  let forgotten = 0;
  const logged: string[] = [];
  const updater = createCommanderUpdater({
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    home,
    loginPath: () => Promise.resolve(`${bin}:/usr/bin:/bin`),
    // Nothing of the real computer may be found.
    isExecutable: (path) => path.startsWith(`${home}/`) && isExecutableFile(path),
    now: () => time,
    log: (line) => void logged.push(line),
    probe: { forget: () => void (forgotten += 1) },
    ...(options.install === undefined ? null : { install: options.install }),
    ...(options.withinMs === undefined ? null : { withinMs: options.withinMs }),
  });
  const lines = (name: string): string[] => readFileSync(at(name), "utf8").split("\n").filter(Boolean);
  return { home, at, updater, logged, lines, forgotten: () => forgotten, pass: (ms: number) => void (time += ms) };
}

const IDLE = { installed: "0.9.62", newest: "0.9.63", updatable: true, state: "idle" } as const;

test("the newest tag is a whole version, by number and not by letter", () => {
  expect(newestTag(ref("tags/v0.9.9") + ref("tags/v0.9.10") + ref("tags/v0.9.10^{}") + ref("tags/v0.9.2"))).toBe("0.9.10");
  expect(newestTag(ref("tags/v1.0.0-beta.1") + ref("tags/1.0.0") + ref("heads/v2.0.0") + ref("tags/v3.0") + ref("tags/v0.1.0"))).toBe("0.1.0");
  for (const none of ["", "<html>v9.9.9</html>", ref("heads/main"), ref("tags/v99999999.0.0")]) expect(newestTag(none)).toBeUndefined();
});

test("says what is installed and what is published, and installs it", async () => {
  const { updater, lines, logged, forgotten, home } = computer();
  expect(updater.known()).toEqual({ updatable: false, state: "idle" });
  expect(await updater.status()).toEqual(IDLE);
  expect(lines("calls")).toEqual([]);
  expect(await updater.start("0.9.63")).toEqual({ began: true, status: { ...IDLE, state: "installing", target: "0.9.63" } });
  await updater.settled();
  expect(lines("calls")).toEqual(["update"]);
  expect(await updater.status()).toEqual({ ...IDLE, installed: "0.9.63" });
  expect(forgotten()).toBe(1);
  expect(logged).toEqual(["[commander] dgrm 0.9.63 was asked for, 0.9.63 is installed"]);
  expect(logged.join()).not.toContain(home);
});

test("the tags are asked for over https only, and not again within ten minutes", async () => {
  const { updater, lines, pass, at } = computer();
  await Promise.all([updater.status(), updater.status()]);
  pass(LOOK_CACHE_MS);
  await updater.status();
  expect(lines("asked")).toHaveLength(1);
  expect(lines("asked")[0]).toContain("--proto =https");
  expect(lines("asked")[0]).toEndWith(" https://github.com/mithyer/dogr-pi-commander/info/refs?service=git-upload-pack");
  // A list that cannot be read: what was known stays.
  writeFileSync(at("tags"), "nothing");
  pass(TAGS_EVERY_MS);
  expect(await updater.status()).toEqual(IDLE);
  expect(lines("asked")).toHaveLength(2);
});

test("one installation at a time, and a later request hears of the first", async () => {
  const begun = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<"ended">();
  let runs = 0;
  const { updater, at } = computer({
    install: () => {
      runs += 1;
      begun.resolve();
      return finish.promise;
    },
  });
  const both = await Promise.all([updater.start("0.9.63"), updater.start("0.9.64")]);
  expect(both.map((one) => one?.began)).toEqual([true, false]);
  expect(both[1]?.status).toMatchObject({ state: "installing", target: "0.9.63" });
  await begun.promise;
  expect((await updater.status()).state).toBe("installing");
  expect((await updater.start("0.9.63"))?.began).toBe(false);
  writeFileSync(at("version"), "0.9.63");
  finish.resolve("ended");
  await updater.settled();
  expect([runs, updater.known().state, updater.known().installed]).toEqual([1, "idle", "0.9.63"]);
});

test("only the version that is there afterwards counts", async () => {
  const { updater, at, lines, pass } = computer();
  // It says that all went well and changed nothing.
  writeFileSync(at("next"), "0.9.62");
  await updater.start("0.9.63");
  await updater.settled();
  const failed = { installed: "0.9.62", updatable: true, state: "failed", target: "0.9.63", failed: "install" } as const;
  expect(await updater.status()).toEqual({ ...failed, newest: "0.9.63" });
  // It failed at the end, but a newer one is there.
  writeFileSync(at("next"), "0.9.64");
  writeFileSync(at("exit"), "1");
  expect((await updater.start("0.9.63"))?.status.failed).toBeUndefined();
  await updater.settled();
  expect(await updater.status()).toMatchObject({ installed: "0.9.64", state: "idle" });
  // What is there already is not installed again.
  await updater.start("0.9.63");
  await updater.settled();
  expect([lines("calls").length, updater.known().state]).toEqual([2, "idle"]);
  // A failure is over when somebody installed it at the computer.
  writeFileSync(at("next"), "0.9.64");
  await updater.start("0.9.65");
  await updater.settled();
  expect(updater.known().state).toBe("failed");
  writeFileSync(at("version"), "0.9.65");
  pass(LOOK_CACHE_MS);
  expect(await updater.status()).toMatchObject({ installed: "0.9.65", state: "idle" });
});

test("a clone and a computer without dgrm are not updated from here", async () => {
  const clone = computer({ clone: true });
  expect(await clone.updater.status()).toEqual({ installed: "0.9.62", updatable: false, state: "idle" });
  expect(await clone.updater.start("0.9.63")).toBeNull();
  expect([clone.lines("calls"), clone.lines("asked")]).toEqual([[], []]);
  const none = computer();
  rmSync(join(none.home, "bin/dgrm"));
  expect(await none.updater.status()).toEqual({ updatable: false, state: "idle" });
  expect(await none.updater.start("0.9.63")).toBeNull();
});

test("an installation that takes too long is a failure of its own", async () => {
  const given: [readonly string[], string, number][] = [];
  const { updater, home } = computer({ install: (argv, _env, cwd, ms) => (given.push([argv, cwd, ms]), Promise.resolve("timeout")) });
  await updater.start("0.9.63");
  await updater.settled();
  expect(given).toEqual([[[join(home, "bin/dgrm"), "update"], home, INSTALL_WITHIN_MS]]);
  expect(updater.known()).toMatchObject({ state: "failed", target: "0.9.63", failed: "timeout" });
});

test("when it takes too long, all that the installation started ends", async () => {
  const late = join(root, "late");
  const begun = join(root, "begun");
  const slow = join(root, "slow");
  // A child that does not listen to the first signal, as npm below a shell may do.
  program(slow, `(trap "" TERM; touch "${begun}"; sleep 4; touch "${late}") &\nwait`);
  expect(await runInstaller([slow], { PATH: "/usr/bin:/bin" }, root, 1_500, 200)).toBe("timeout");
  expect(existsSync(begun)).toBe(true);
  await Bun.sleep(3_000);
  expect(existsSync(late)).toBe(false);
  expect(await runInstaller([join(root, "not there")], {}, root, 500, 50)).toBe("ended");
}, 10_000);

test("dgrm finds a node from fallback folders absent from the login PATH", async () => {
  const { updater } = envCase({ loginPath: "/usr/bin:/bin", nodeDir: ".bun/bin" });
  expect(await updater.status()).toMatchObject({ installed: "0.9.62", updatable: true, state: "idle" });
  expect((await updater.start("0.9.63"))?.began).toBe(true);
  await updater.settled();
  expect(await updater.status()).toMatchObject({ installed: "0.9.63", state: "idle" });
});

test("dgrm update keeps fallback node and system folders when login PATH is absent", async () => {
  const { updater } = envCase({ loginPath: undefined, nodeDir: ".bun/bin" });
  expect(await updater.status()).toMatchObject({ installed: "0.9.62", updatable: true, state: "idle" });
  expect((await updater.start("0.9.63"))?.began).toBe(true);
  await updater.settled();
  expect(await updater.status()).toMatchObject({ installed: "0.9.63", state: "idle" });
});

test("pi-node precedes an older system node even when pi-node is already later on login PATH", async () => {
  const { updater } = envCase({
    loginPath: "$HOME/old-bin:/usr/bin:/bin:$HOME/.local/share/pi-node/current/bin",
    oldNodeDir: "old-bin",
    nodeDir: ".local/share/pi-node/current/bin",
  });
  expect(await updater.status()).toMatchObject({ installed: "0.9.62", updatable: true, state: "idle" });
  expect((await updater.start("0.9.63"))?.began).toBe(true);
  await updater.settled();
  expect(await updater.status()).toMatchObject({ installed: "0.9.63", state: "idle" });
});

/** A temporary home whose `dgrm.js` uses `#!/usr/bin/env node` and runs `sh` on PATH during `update`. */
function envCase(opts: { readonly loginPath: string | undefined; readonly oldNodeDir?: string; readonly nodeDir: string }) {
  const home = join(root, String(made++));
  const localBin = join(home, ".local/bin");
  const current = join(home, "share/current/bin");
  const nodeDir = join(home, opts.nodeDir);
  const oldNodeDir = opts.oldNodeDir === undefined ? undefined : join(home, opts.oldNodeDir);
  for (const dir of [localBin, current, nodeDir, ...(oldNodeDir === undefined ? [] : [oldNodeDir])]) mkdirSync(dir, { recursive: true });
  const versionFile = join(home, "version");
  writeFileSync(versionFile, "0.9.62");
  // Real `bin/dgrm.js` starts with `#!/usr/bin/env node`, and `dgrm update` runs `sh`/`curl`/`tar` from PATH.
  writeFileSync(
    join(current, "dgrm.js"),
    `#!/usr/bin/env node\nif [ "$1" = --version ]; then echo "dgrm $(/bin/cat "${versionFile}")"; exit 0; fi\nsh -c 'printf 0.9.63 > "$1"' _ "${versionFile}"\n`,
  );
  chmodSync(join(current, "dgrm.js"), 0o755);
  symlinkSync(join(current, "dgrm.js"), join(localBin, "dgrm"));
  program(join(nodeDir, "node"), 'if [ "$1" = --version ]; then echo v24.0.0; exit 0; fi\nexec /bin/sh "$@"');
  if (oldNodeDir !== undefined) {
    // Matches `bin/dgrm.js`: `--version` runs on older Node.js, while `dgrm update` refuses it.
    program(join(oldNodeDir, "node"), 'if [ "$1" = --version ]; then echo v20.0.0; exit 0; fi\nif [ "$2" = --version ]; then exec /bin/sh "$@"; fi\nexit 1');
  }
  const loginPath = opts.loginPath?.replaceAll("$HOME", home);
  const updater = createCommanderUpdater({
    env: loginPath === undefined ? { HOME: home } : { HOME: home, PATH: loginPath },
    home,
    loginPath: () => Promise.resolve(loginPath),
    isExecutable: (path) => path.startsWith(`${home}/`) && isExecutableFile(path),
    log: () => undefined,
  });
  return { updater };
}
