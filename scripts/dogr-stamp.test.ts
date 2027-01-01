// Tests for scripts/dogr-stamp.ts, the twin of release-version.ts for the fork's `-dogr.N` tags.
//
// OURS, NOT UPSTREAM'S: the fork cuts its own releases, and a wrong stamp or a stray strict tag makes
// every installed machine look for an update that does not exist. The cases pin the tag shape, the
// reconcile rule, the strict-tag trap and the files the stamp touches.

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

import { describe, expect, test } from "bun:test";

import { CLIPBOARD_SERVER_CHANGES, DOGR_CLIPBOARD_STAMPS } from "./dogr-clipboard-stamp.ts";
import { DOGR_COMMANDER_STAMPS } from "./dogr-commander-stamp.ts";
import {
	REPO_SPOTS,
	UPSTREAM_REPO,
	dogrTagsAtOrAboveCounter,
	nextDogrCounter,
	readDogrTag,
	reconcileDogr,
	stampRepoSpot,
	strictTagsAtOrAbove,
} from "./dogr-stamp.ts";
import { tomlVersion } from "./release-tag.ts";

const SCRIPT = join(import.meta.dir, "dogr-stamp.ts");

/** The upstream text at which the commander stamp refuses a text for an open question on the reply route. */
const REPLY_ANCHORS = [
	'const TOPOLOGY_CREATES: ReadonlySet<string> = new Set(["/api/launch", "/api/workspace", "/api/tab", "/api/worktree"]);',
	"    capabilities: { ...decl.supports },",
	"interface MuxPublication {\n  readonly mux: string;\n  readonly capabilities: MuxCapabilityDeclaration;\n  readonly logo?: string;\n}",
	"  /** The state engine's hint for the binding read of this pane (paneReadHint). Absent: none. */",
	"        return afterPaneInput(rt.engine, await replyPane(herdr, cfg, paneId, req, audit_, device, session, { ...replySendOf(rt), readHint: paneReadHint(rt.engine, paneId) }));",
	"  const outcome = await sendReplySteps(herdr, paneId, txt, submit, cfg.submitKeys);",
	`      if (action === "chat" && req.method === "GET")
        return paneChat(cfg, journals, live, rt.engine, herdr, paneId, url, req, rt.send === undefined ? undefined : (pane) => rt.send!.queuedOf(rt.name, pane));`,
	"          return json({ rules, subscribeHosts: true }, encoding);",
] as const;

/** The upstream text of bridge/index.ts at which the commander stamp puts the quiet rule for notifications in place. */
const SESSION_ANCHORS = [
	'import { NotificationCoordinator, makeNotifySink, type NotifyClock, type NotifyDelayFor } from "./notifications.ts";',
	"  const notifications = new NotificationCoordinator(\n    clock,",
	"  engine.onRemove((paneId) => notifications.onRemove(paneId));",
	"          muxStatus: (paneId) => muxSendStatus(engine.current().agents.find((agent) => agent.paneId === paneId)),",
	"        asks: askPush,\n      })",
] as const;

/** Upstream lines the commander stamp needs around the texts for a commander and its agents' notifications, by file. */
const COMMANDER_ANCHORS: readonly (readonly [string, string])[] = [
	["bridge/crew/forward.ts", "  /^accounts$/,\n];"],
	["bridge/crew/forward.ts", "  if (FORWARDABLE.some((re) => re.test(route))) return true;"],
	["bridge/crew/forward.ts", '  if (route === "accounts") return "read";'],
	["bridge/crew/forward.ts", 'const CREATE_ROUTES: ReadonlySet<string> = new Set(["launch", "tab", "workspace"]);'],
	["bridge/crew/forward.ts", "  return PANE_SCREEN_ROUTE.test(route) ? PANE_READ_BUDGET_MS : undefined;"],
	["bridge/crew/forward.ts", '  if (route === "accounts") return null;'],
	["bridge/crew/forward.ts", "/** The pane id a route addresses, for the lead's own audit line. `undefined` for tab/workspace. */"],
	["bridge/crew/forward.ts", "        const paneId = forwardPaneId(route) ?? (ASK_ROUTE.test(route) ? await askPaneOf(req) : undefined);"],
	["bridge/crew/forward.ts", "  const paneId = forwardPaneId(route) ?? askPane;"],
	["bridge/crew/forward.ts", 'export type TextAnswer = "pane" | "history" | "chat" | "changes" | "files" | "sent" | "pins" | "clipboard";'],
	["bridge/crew/forward.ts", '  if (/^pane\\/[^/]+\\/clipboard$/.test(route)) return "clipboard";'],
	["bridge/crew/forward.ts", "  const answer = deps.mask === undefined ? null : textAnswerOf(route);"],
	["bridge/crew/forward.ts", 'import { LEAD_ROW_HEADER, LEAD_ROW_MARK } from "./launcher-rows.ts";'],
	["bridge/crew/forward.ts", "  if (deps.leadRow === true) headers.set(LEAD_ROW_HEADER, LEAD_ROW_MARK);"],
	["bridge/crew/mask.ts", 'import { copyBody } from "../pane-clipboard.ts";'],
	["bridge/crew/mask.ts", '    case "clipboard": {'],
	...SESSION_ANCHORS.map((anchor) => ["bridge/index.ts", anchor] as const),
	["bridge/push.ts", 'import { renderKind, type GateRender, type RenderGate } from "./notify-rules.ts";'],
	["bridge/push.ts", "  nameParts?: PushNameParts;\n}"],
	["bridge/push.ts", "    const { topic, ...raw } = message;"],
	["bridge/push.ts", "        const verdict = this.gate.judge(sub.device, render, now);"],
	["bridge/push.ts", "        ? { kind: renderKind(msg.titleCode), paneId: msg.paneId, session: msg.session }"],
	["bridge/push.ts", "  private burstDone: Promise<void> = Promise.resolve();"],
	["bridge/push.ts", "    if (sub.device !== undefined && this.looking(sub.device, now)) {"],
	["bridge/push.ts", "    this.burst.delete(tag);"],
	["bridge/push.ts", "    const tags = [...burst.keys()];"],
	["bridge/push.ts", '    this.log("clear", tags.length === 1 ? tags[0] : `${tags.length} slots`, verdicts);'],
	[
		"bridge/push.ts",
		"    for (const sub of this.subs.values()) {\n      // A client that cannot take an alert back would show the clear as a message of its own. The",
	],
	["bridge/crew/notify.ts", "  NotificationCoordinator,\n  paneClears,"],
	["bridge/crew/notify.ts", 'import type { PushMessage } from "../push.ts";'],
	["bridge/crew/notify.ts", "  readonly asks?: AskPush;\n}"],
	["bridge/crew/notify.ts", "  readonly coordinator: NotificationCoordinator<H>;"],
	["bridge/crew/notify.ts", "    const diff = diffPeerAgents(entry.statuses, body.agents);"],
	["bridge/crew/notify.ts", "      coordinator: new NotificationCoordinator<H>("],
	...REPLY_ANCHORS.map((anchor) => ["bridge/server.ts", anchor] as const),
	["bridge/surface/protocol.ts", 'import { MUX_SHELL_AGENT } from "../mux/agents.ts";'],
	["bridge/surface/protocol.ts", '    if (data === undefined) return over ? this.overDraftMiss(state, "not-linked") : null;'],
	["bridge/surface/protocol.ts", "    // No profile, no sign-in field to read: a sign-in code is never typed blind (2026-11-17)."],
	["bridge/surface/protocol.ts", "    const road = blindRoadSign(snap.rows, snap.surface);\n    const sign = await this.blindMenuSign(state, snap, road !== null);"],
	["bridge/surface/protocol.ts", "    const wrote = await this.write(state, lines, snap);"],
	["bridge/surface/protocol.ts", "    await this.sleep(BLIND_SETTLE_MS);"],
	["bridge/surface/protocol.ts", "  /** What every S0 read is held to before the mode's own rule: a held request's answer box, the manual Send's turn rule, the pane's generation. */"],
	["bridge/walky/crew.ts", 'import { OLDER_MEMBER, type BorderAnswer } from "./border.ts";'],
	["bridge/walky/crew.ts", '      if (pane.kind === "shell" || seen.has(pane.paneId)) continue;'],
	[
		"bridge/walky/crew.ts",
		`    const shells = [...(member.body?.agents ?? []).filter((pane) => pane.kind === "shell"), ...(member.body?.shellPanes ?? [])];
    const resting = member.reachable ? (member.body?.agents ?? []).filter((pane) => pane.kind !== "shell" && rests(`,
	],
];

describe("readDogrTag", () => {
	test("reads a Dogr tag into its upstream base and counter", () => {
		expect(readDogrTag("v1.28.1-dogr.1")).toEqual({ tag: "v1.28.1-dogr.1", base: "1.28.1", n: 1, version: "1.28.1-dogr.1" });
		expect(readDogrTag("v1.28.1-dogr.12")?.n).toBe(12);
	});

	test("refuses every other shape", () => {
		for (const tag of [
			"v1.28.1", // strict: Collie's own kind of tag
			"v1.28.1-edge.1",
			"v1.28.1-dogr", // no counter
			"v1.28.1-dogr.0", // counters start at 1
			"v1.28.1-dogr.01", // no leading zero
			"v1.28.1-dogr.1+x", // build metadata is not understood by the update logic
			"v1.28.1.1-dogr.1", // four numbers
			"v1.28-dogr.1",
			"1.28.1-dogr.1", // no leading v
			"v1.28.1_dogr.1",
		]) {
			expect(readDogrTag(tag)).toBeNull();
		}
	});
});

describe("reconcileDogr", () => {
	test("plain files ask for the stamp", () => {
		const verdict = reconcileDogr("v1.28.1-dogr.2", "1.28.1");
		expect(verdict.ok && verdict.stamp).toBe("1.28.1-dogr.2");
	});

	test("files that already carry the full version need no stamp (a re-run)", () => {
		const verdict = reconcileDogr("v1.28.1-dogr.2", "1.28.1-dogr.2");
		expect(verdict.ok && verdict.stamp).toBeNull();
	});

	test("a tag on a commit of another version is refused with both versions named", () => {
		const verdict = reconcileDogr("v1.28.2-dogr.1", "1.28.1");
		expect(verdict.ok).toBe(false);
		if (!verdict.ok) {
			expect(verdict.reason).toContain("1.28.2");
			expect(verdict.reason).toContain("1.28.1");
		}
	});

	test("an older counter does not match files stamped with another counter", () => {
		expect(reconcileDogr("v1.28.1-dogr.1", "1.28.1-dogr.2").ok).toBe(false);
	});

	test("a non-Dogr tag is refused", () => {
		expect(reconcileDogr("v1.28.1", "1.28.1").ok).toBe(false);
	});
});

describe("strictTagsAtOrAbove", () => {
	const tags = ["v1.26.3", "v1.27.4", "v1.28.0", "v1.28.1", "v1.28.2", "v1.29.0", "v2.0.0", "v1.28.1-dogr.1", "v1.28.1-edge.1"];

	test("finds the strict tags that sort above a Dogr build of that base", () => {
		expect(strictTagsAtOrAbove(tags, "1.28.1")).toEqual(["v1.28.1", "v1.28.2", "v1.29.0", "v2.0.0"]);
	});

	test("older strict tags are harmless", () => {
		expect(strictTagsAtOrAbove(["v1.26.3", "v1.28.0"], "1.28.1")).toEqual([]);
	});

	test("suffixed tags are not strict tags", () => {
		expect(strictTagsAtOrAbove(["v9.9.9-dogr.1", "v9.9.9-edge.2"], "1.28.1")).toEqual([]);
	});

	test("compares numbers, not text", () => {
		expect(strictTagsAtOrAbove(["v1.100.0"], "1.28.1")).toEqual(["v1.100.0"]);
		expect(strictTagsAtOrAbove(["v1.9.0"], "1.28.1")).toEqual([]);
	});
});

describe("dogrTagsAtOrAboveCounter", () => {
	// Real history of the fork: the counter went 1-3 on 1.28.1, then 1-3 and 6-10 on 1.28.5 (4 and 5 were never published).
	const tags = ["v1.28.1-dogr.1", "v1.28.1-dogr.3", "v1.28.5-dogr.1", "v1.28.5-dogr.10", "v1.28.5", "v1.28.5-edge.12"];
	const reading = (tag: string) => {
		const read = readDogrTag(tag);
		if (read === null) throw new Error(`not a Dogr tag: ${tag}`);
		return read;
	};

	test("a counter above every other Dogr tag passes, even for a new upstream base", () => {
		expect(dogrTagsAtOrAboveCounter(tags, reading("v1.29.1-dogr.11"))).toEqual([]);
		expect(dogrTagsAtOrAboveCounter(tags, reading("v1.28.5-dogr.11"))).toEqual([]);
	});

	test("a counter that restarts for a new base is refused and names the tags it does not rise above", () => {
		expect(dogrTagsAtOrAboveCounter(tags, reading("v1.29.1-dogr.1"))).toEqual(["v1.28.1-dogr.1", "v1.28.1-dogr.3", "v1.28.5-dogr.1", "v1.28.5-dogr.10"]);
	});

	test("the same counter on another base is refused", () => {
		expect(dogrTagsAtOrAboveCounter(tags, reading("v1.29.1-dogr.10"))).toEqual(["v1.28.5-dogr.10"]);
	});

	test("the tag being cut is not compared with itself", () => {
		expect(dogrTagsAtOrAboveCounter([...tags, "v1.29.1-dogr.11"], reading("v1.29.1-dogr.11"))).toEqual([]);
	});

	test("strict and Edge tags are not Dogr tags", () => {
		expect(dogrTagsAtOrAboveCounter(["v1.28.5", "v1.28.5-edge.99"], reading("v1.28.5-dogr.1"))).toEqual([]);
	});
});

describe("nextDogrCounter", () => {
	test("is one more than the highest counter on any base", () => {
		expect(nextDogrCounter(["v1.28.1-dogr.3", "v1.28.5-dogr.10", "v1.28.5-dogr.2"])).toBe(11);
	});

	test("compares numbers, not text", () => {
		expect(nextDogrCounter(["v1.28.5-dogr.9", "v1.28.5-dogr.10"])).toBe(11);
	});

	test("starts at 1 when there is no Dogr tag", () => {
		expect(nextDogrCounter(["v1.28.5", "v1.28.5-edge.3"])).toBe(1);
		expect(nextDogrCounter([])).toBe(1);
	});
});

describe("the update repository stamp", () => {
	const ROOT = join(import.meta.dir, "..");

	test("every spot still exists exactly once in the real files (an upstream merge turns this red first)", () => {
		for (const spot of REPO_SPOTS) {
			const text = readFileSync(join(ROOT, spot.file), "utf8");
			expect({ file: spot.file, found: text.split(spot.text).length - 1 }).toEqual({ file: spot.file, found: 1 });
		}
	});

	test("no other built-in default of Collie's own repository hides in the source", () => {
		// Every source file that names the repository in a default position must be a spot. A new one
		// upstream (a second default somewhere) would otherwise ship a build that updates from upstream.
		const named = spawnSync("grep", ["-rlE", `(\\|\\||:-|= ) ?"?\\$?\\{?${UPSTREAM_REPO}`, "bridge", "cli", "scripts", "web/src", "--include=*.ts", "--include=*.tsx", "--include=*.sh", "--exclude=*.test.ts", "--exclude=*.test.tsx", "--exclude=dogr-stamp.ts", "--exclude-dir=node_modules", "--exclude-dir=testdata"], { cwd: ROOT, encoding: "utf8" });
		const files = new Set(REPO_SPOTS.map((spot) => spot.file));
		const extra = named.stdout.split("\n").filter((line) => line !== "" && !files.has(line));
		expect(extra).toEqual([]);
	});

	test("one spot is pointed at the fork, once, and the rest of the file is untouched", () => {
		const spot = REPO_SPOTS[0]!;
		const before = `// header\n${spot.text}\nexport const OTHER = 1;\n`;
		const done = stampRepoSpot(before, spot, "mithyer/collie");
		expect(done).toEqual({ ok: true, text: `// header\nexport const DEFAULT_UPDATE_REPO = "mithyer/collie";\nexport const OTHER = 1;\n` });
	});

	test("a second run on stamped text changes nothing", () => {
		const spot = REPO_SPOTS[0]!;
		const first = stampRepoSpot(spot.text, spot, "mithyer/collie");
		expect(first.ok).toBe(true);
		if (first.ok) expect(stampRepoSpot(first.text, spot, "mithyer/collie")).toEqual({ ok: true, text: first.text });
	});

	test("text that is missing or doubled is refused, and so is a repository that is not owner/name", () => {
		const spot = REPO_SPOTS[0]!;
		expect(stampRepoSpot("nothing here\n", spot, "mithyer/collie").ok).toBe(false);
		expect(stampRepoSpot(`${spot.text}\n${spot.text}\n`, spot, "mithyer/collie").ok).toBe(false);
		expect(stampRepoSpot(spot.text, spot, "mithyer").ok).toBe(false);
		expect(stampRepoSpot(spot.text, spot, "a b/c").ok).toBe(false);
	});

	test("a replacement with a dollar sign in it is written as it is", () => {
		const spot = REPO_SPOTS.find((s) => s.file === "scripts/install.sh")!;
		const done = stampRepoSpot(spot.text, spot, "mithyer/collie");
		expect(done).toEqual({ ok: true, text: 'REPO="${COLLIE_UPDATE_REPO:-mithyer/collie}"' });
	});
});

/** A scratch checkout holding only the three version files and a CHANGELOG, at `version`. */
function scratch(version: string): string {
	const root = mkdtempSync(join(tmpdir(), "dogr-stamp-"));
	mkdirSync(join(root, "web"));
	writeFileSync(join(root, "herdr-plugin.toml"), `id = "herdr.collie"\nversion = "${version}"\nmin_herdr_version = "0.7.0"\n`);
	writeFileSync(join(root, "package.json"), `{\n  "name": "collie",\n  "version": "${version}"\n}\n`);
	writeFileSync(join(root, "web", "package.json"), `{\n  "name": "web",\n  "version": "${version}"\n}\n`);
	// The files the repository stamp rewrites, as small stand-ins that hold only the spot's own line.
	for (const spot of REPO_SPOTS) {
		const path = join(root, spot.file);
		mkdirSync(dirname(path), { recursive: true });
		// The server is also the worktree-route stamp's target, so its stand-in needs both anchors.
		const worktreeAnchors = spot.file === "bridge/server.ts"
			? 'import { parseWorktreeFolderBody, saveWorktreeFolder, worktreeFolderAnswer } from "./worktree-folder-route.ts";\n    // ── Structural creates: new tab / new space (each opens a fresh shell pane) ──\n' +
				REPLY_ANCHORS.join("\n") +
				// The first of the clipboard's anchors is the import line that stands above already.
				`\n${CLIPBOARD_SERVER_CHANGES.slice(1).map(([anchor]) => anchor).join("\n")}\n`
			: "";
		// The bridge index is also the seen sync stamp's target: its stand-in needs the import anchor and the ask guard anchor.
		const seenAnchors = spot.file === "bridge/index.ts"
			? 'import { MachineAlertStore } from "./machine-alerts.ts";\n  if (guarded) {\n    engine.onUpdate((s) =>\n      askPush.observe(\n'
			: "";
		// The index also builds the panes of Walky talky and the notification coordinators, which the commander stamp changes.
		const walkyAnchor = spot.file === "bridge/index.ts" ? `    const out = agents.map((view) => of(view, true));\n${SESSION_ANCHORS.join("\n")}\n` : "";
		// Config schema is also stamped by dogr-backend-stamp with the mux endpoint row.
		const schemaAnchors = spot.file === "bridge/config-schema.ts" ? "\n  // ── access ──\n" : "";
		writeFileSync(path, `// stand-in\n${spot.text}\n${worktreeAnchors}${seenAnchors}${walkyAnchor}${schemaAnchors}`);
	}
	// Workspace release stamping also checks the existing core client and adapter before writing.
	const core = join(root, "bridge/mux/herdr-core");
	mkdirSync(core, { recursive: true });
	writeFileSync(join(core, "client.ts"), "  private call(method: string, params: JsonObject = {}, timeoutMs = this.timeoutMs): Promise<JsonValue> {\n");
	writeFileSync(join(core, "adapter.ts"), 'import { randomUUID } from "node:crypto";\n  async snapshot(): Promise<MuxSnapshot> {\n');
	writeFileSync(join(root, "bridge/mux/types.ts"), "// THE MUX PORT — everything Collie needs from a multiplexer, in Collie's words.\n  return methods;\n");
	// The other files of the commander stamp are the real ones: its anchors there are several lines long.
	for (const file of ["bridge/mux/agents.ts", "bridge/mux/herdr-core/layout.ts", "bridge/crew/forward.ts", "bridge/crew/mask.ts", "bridge/surface/protocol.ts", "bridge/walky/crew.ts", "bridge/push.ts", "bridge/crew/notify.ts"]) {
		cpSync(join(import.meta.dir, "..", file), join(root, file));
	}
	// dogr-backend release stamping also transforms these 11 upstream files via DOGR_BACKEND_STAMPS.
	const backendStandIns: readonly [string, string][] = [
		[
			"bridge/mux/registry.ts",
			'import { herdrCoreMuxFactory } from "./herdr-core/adapter.ts";\nexport const MUX_ADAPTERS: readonly MuxAdapterFactory[] = [herdrMuxFactory, ternMuxFactory, tmuxMuxFactory, zellijMuxFactory, tuiosMuxFactory, durableMuxFactory, herdrCoreMuxFactory, rexMuxFactory];\n',
		],
		["bridge/beacon/env-markers.ts", "  {\n    // Rex exports\n"],
		["bridge/config.ts", 'import { resolveMux } from "./mux/herdr-core/pick.ts";\nconst resolved = resolveMux(\n'],
		["cli/context.ts", 'import { drivesHerdrCore } from "../bridge/mux/herdr-core/pick.ts";\nreturn drivesHerdrCore(\n'],
		["cli/update.ts", 'import { drivesHerdrCore } from "../bridge/mux/herdr-core/pick.ts";\nreturn drivesHerdrCore(\n'],
		["cli/lifecycle.ts", 'import { resolveMux } from "../bridge/mux/herdr-core/pick.ts";\nconst resolved = resolveMux(\n'],
		[
			"cli/mux.ts",
			[
				'import { herdrCoreInPlaceOfTui, lookForHerdrCore, type PickHost } from "../bridge/mux/herdr-core/pick.ts";',
				"  return [probeHerdr(deps), probeHerdrCore(deps), probeTmux(deps), probeZellij(deps)].filter(",
				'  if (look.kind !== "declined" || deps.files.exists(deps.ctx.socket)) return { kind: "refused", ...refused };',
				"  const seen = `Also here: a herdr-core socket at ${look.socket}. It was not picked: ${look.reason}. To drive it:`;",
				'  return { kind: "refused", ...refused, lines: [...refused.lines, "", seen, `  ${fixCommand(HERDR_CORE_MUX)}`] };',
				"  if (mux !== HERDR_CORE_MUX) return null;",
				"",
			].join("\n"),
		],
		[
			"cli/mux-list.ts",
			'import { HERDR_CORE_MUX, herdrCoreSocketFor } from "../bridge/mux/herdr-core/adapter.ts";\n  [TMUX_MUX, probeTmux],\n',
		],
		[
			"cli/setup-findings.ts",
			'import { HERDR_CORE_MUX } from "../bridge/mux/herdr-core/adapter.ts";\n  if (settings.name === HERDR_CORE_MUX)\n',
		],
		[
			"cli/doctor.ts",
			'import { HERDR_CORE_MUX } from "../bridge/mux/herdr-core/adapter.ts";\n    // The programs in `sources.json`\n',
		],
		[
			"cli/unit.ts",
			[
				'import { HERDR_CORE_MUX } from "../bridge/mux/herdr-core/adapter.ts";',
				"  core: { session: string; socket: string } | null;",
				"    core: coreOf(ctx),",
				'function coreOf(ctx: CliContext): ServiceSpec["core"] {',
				'  if ((ctx.env.COLLIE_MUX ?? "").trim() !== HERDR_CORE_MUX) return null;',
				'  return { session: (ctx.env.HC_SESSION ?? "").trim(), socket: (ctx.env.HC_SOCKET ?? "").trim() };',
				"}",
				"  if (spec.core !== null) {",
				"    env.COLLIE_MUX = HERDR_CORE_MUX;",
				'    if (spec.core.session !== "") env.HC_SESSION = spec.core.session;',
				'    if (spec.core.socket !== "") env.HC_SOCKET = spec.core.socket;',
				"  }",
				"",
			].join("\n"),
		],
	];
	for (const [rel, text] of backendStandIns) {
		const path = join(root, rel);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	}
	return root;
}

function run(root: string, ...args: string[]) {
	return spawnSync("bun", [SCRIPT, "--root", root, ...args], { encoding: "utf8" });
}

describe("the command", () => {
	test("stamps the three files and prints the version, base and counter", () => {
		const root = scratch("1.28.1");
		try {
			const done = run(root, "--tag", "v1.28.1-dogr.3", "--stamp");
			expect(done.status).toBe(0);
			expect(done.stdout).toBe("version=1.28.1-dogr.3\nbase=1.28.1\nn=3\n");
			expect(readFileSync(join(root, "herdr-plugin.toml"), "utf8")).toContain('version = "1.28.1-dogr.3"');
			expect(readFileSync(join(root, "package.json"), "utf8")).toContain('"version": "1.28.1-dogr.3"');
			expect(readFileSync(join(root, "web", "package.json"), "utf8")).toContain('"version": "1.28.1-dogr.3"');
			// The seen sync's hook went into the bridge index with the rest of the Dogr integration.
			expect(readFileSync(join(root, "bridge/index.ts"), "utf8")).toContain("watchDogrSeen({ engine, activity, session: name, host: herdr, notifications });");
			// And so did every hook of the commander support.
			for (const [file] of DOGR_COMMANDER_STAMPS) expect(readFileSync(join(root, file), "utf8")).toContain("// Dogr commander:");
			for (const [file] of DOGR_CLIPBOARD_STAMPS) expect(readFileSync(join(root, file), "utf8")).toContain("// Dogr clipboard:");
			// A second run on the stamped copy is a no-op, not a failure.
			expect(run(root, "--tag", "v1.28.1-dogr.3", "--stamp").status).toBe(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("--repo points every spot at the fork, and --stamp without --repo leaves them alone", () => {
		const root = scratch("1.28.1");
		try {
			const plain = run(root, "--tag", "v1.28.1-dogr.1", "--stamp");
			expect(plain.status).toBe(0);
			for (const spot of REPO_SPOTS) expect(readFileSync(join(root, spot.file), "utf8")).toContain(UPSTREAM_REPO);
			const done = run(root, "--tag", "v1.28.1-dogr.1", "--stamp", "--repo", "mithyer/collie");
			expect(done.status).toBe(0);
			for (const spot of REPO_SPOTS) {
				const text = readFileSync(join(root, spot.file), "utf8");
				expect(text).toContain("mithyer/collie");
				expect(text).not.toContain(UPSTREAM_REPO);
			}
			expect(run(root, "--tag", "v1.28.1-dogr.1", "--stamp", "--repo", "mithyer/collie").status).toBe(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a spot upstream moved refuses the whole stamp and writes nothing", () => {
		const root = scratch("1.28.1");
		try {
			writeFileSync(join(root, "bridge", "server.ts"), "// the line was reworded upstream\n");
			const done = run(root, "--tag", "v1.28.1-dogr.1", "--stamp", "--repo", "mithyer/collie");
			expect(done.status).toBe(1);
			expect(done.stderr).toContain("bridge/server.ts");
			expect(readFileSync(join(root, "cli", "install-kind.ts"), "utf8")).toContain(UPSTREAM_REPO);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("upstream text the commander stamp does not find refuses the whole stamp and writes nothing", () => {
		const root = scratch("1.28.1");
		try {
			writeFileSync(join(root, "bridge/crew/forward.ts"), "// upstream moved the list\n");
			const done = run(root, "--tag", "v1.28.1-dogr.1", "--stamp", "--repo", "mithyer/collie");
			expect(done.status).toBe(1);
			expect(done.stderr).toContain("bridge/crew/forward.ts: the Dogr commander stamp expected this upstream text once, found 0");
			expect(readFileSync(join(root, "bridge/server.ts"), "utf8")).not.toContain("Dogr");
			expect(readFileSync(join(root, "package.json"), "utf8")).toContain('"version": "1.28.1"');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("every anchor around the texts for a commander and its agents' notifications, missing or doubled, refuses the whole stamp and writes nothing", () => {
		const root = scratch("1.28.1");
		try {
			const files = [...DOGR_COMMANDER_STAMPS.map(([file]) => file), "package.json", "web/package.json", "herdr-plugin.toml", "cli/install-kind.ts", "bridge/mux/registry.ts"];
			const contents = () => files.map((file) => readFileSync(join(root, file), "utf8"));
			for (const [file, anchor] of COMMANDER_ANCHORS) {
				const path = join(root, file);
				const before = readFileSync(path, "utf8");
				for (const [found, text] of [[0, "// moved upstream"], [2, `${anchor}\n${anchor}`]] as const) {
					writeFileSync(path, before.replace(anchor, () => text));
					const given = contents();
					const done = run(root, "--tag", "v1.28.1-dogr.1", "--stamp", "--repo", "mithyer/collie");
					expect(done.status).toBe(1);
					expect(done.stderr).toContain(`${file}: the Dogr commander stamp expected this upstream text once, found ${String(found)}:\n    ${anchor}`);
					expect(contents()).toEqual(given);
				}
				writeFileSync(path, before);
			}
			// With every anchor back, the same folder takes the stamp.
			expect(run(root, "--tag", "v1.28.1-dogr.1", "--stamp", "--repo", "mithyer/collie").status).toBe(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 60_000);

	test("checks without writing when --stamp is not given", () => {
		const root = scratch("1.28.1");
		try {
			expect(run(root, "--tag", "v1.28.1-dogr.1").status).toBe(0);
			expect(readFileSync(join(root, "herdr-plugin.toml"), "utf8")).toContain('version = "1.28.1"');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("refuses a tag on the wrong commit and leaves the files alone", () => {
		const root = scratch("1.28.1");
		try {
			const done = run(root, "--tag", "v1.29.0-dogr.1", "--stamp");
			expect(done.status).toBe(1);
			expect(readFileSync(join(root, "package.json"), "utf8")).toContain('"version": "1.28.1"');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("refuses files that disagree", () => {
		const root = scratch("1.28.1");
		try {
			writeFileSync(join(root, "web", "package.json"), '{ "version": "1.27.0" }\n');
			expect(run(root, "--tag", "v1.28.1-dogr.1").status).toBe(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("refuses a tag list that holds a strict tag above the build", () => {
		const root = scratch("1.28.1");
		try {
			const list = join(root, "tags.txt");
			writeFileSync(list, "v1.26.3\nv1.28.1\n");
			const done = run(root, "--tag", "v1.28.1-dogr.1", "--tags-file", list);
			expect(done.status).toBe(1);
			expect(done.stderr).toContain("v1.28.1");
			writeFileSync(list, "v1.26.3\nv1.28.1-dogr.1\n");
			expect(run(root, "--tag", "v1.28.1-dogr.2", "--tags-file", list).status).toBe(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("refuses a counter that does not rise above every other Dogr tag, whatever the base", () => {
		const root = scratch("1.29.1");
		try {
			const list = join(root, "tags.txt");
			writeFileSync(list, "v1.28.5-dogr.9\nv1.28.5-dogr.10\nv1.29.1-dogr.1\n");
			const restart = run(root, "--tag", "v1.29.1-dogr.1", "--tags-file", list);
			expect(restart.status).toBe(1);
			expect(restart.stderr).toContain("up to v1.28.5-dogr.10");
			expect(restart.stderr).toContain("next free counter is 11");
			writeFileSync(list, "v1.28.5-dogr.9\nv1.28.5-dogr.10\nv1.29.1-dogr.11\n");
			expect(run(root, "--tag", "v1.29.1-dogr.11", "--tags-file", list).status).toBe(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("prints a release reading that names the Dogr version and reads the base CHANGELOG section", () => {
		// The base is whatever version this checkout carries, so the test survives every upstream merge.
		const repoToml = readFileSync(join(import.meta.dir, "..", "herdr-plugin.toml"), "utf8");
		const base = tomlVersion(repoToml);
		expect(base).not.toBeNull();
		const root = scratch(base ?? "0.0.0");
		try {
			cpSync(join(import.meta.dir, "..", "CHANGELOG.md"), join(root, "CHANGELOG.md"));
			const done = run(root, "--tag", `v${base}-dogr.1`, "--reading");
			expect(done.status).toBe(0);
			// SAFETY: the document is the one this script just printed; the three fields below are the ones asserted next.
			const doc = JSON.parse(done.stdout) as { version: string; crewProtocol: number; line?: string };
			expect(doc.version).toBe(`${base}-dogr.1`);
			expect(Number.isInteger(doc.crewProtocol)).toBe(true);
			expect(doc.line).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
