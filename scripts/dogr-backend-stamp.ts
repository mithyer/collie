// Release-time integration of dogr-backend (`dgrn`) into Collie; upstream files stay untouched in Git.
// TEST:scripts/dogr-backend-stamp.test.ts

/** Marker identifying dogr-backend stamped blocks across upstream files. */
const MARKER_PREFIX = "// Dogr backend:";

/**
 * Insert `addition` before `anchor` exactly once, refusing upstream drift or partial stamping.
 * @param source Current file source.
 * @param anchor Unique upstream substring.
 * @param addition Complete block starting with a unique marker line.
 * @param label File label for error messages.
 * @returns Stamped source.
 */
function insertBefore(source: string, anchor: string, addition: string, label: string): string {
  const marker = addition.split("\n")[0]!;
  if (source.includes(marker)) {
    if (!source.includes(addition)) throw new Error(`${label}: partial dogr-backend stamp`);
    return source;
  }
  if (source.split(anchor).length !== 2) throw new Error(`${label}: upstream anchor missing or ambiguous`);
  return source.replace(anchor, `${addition}${anchor}`);
}

/**
 * Replace `target` with `replacement` exactly once, idempotently, refusing upstream drift or partial stamping.
 * @param source Current file source.
 * @param target Exact upstream substring.
 * @param replacement Complete replacement containing a unique marker comment.
 * @param label File label for error messages.
 * @returns Stamped source.
 */
function replaceExact(source: string, target: string, replacement: string, label: string): string {
  const markerLine = replacement.split("\n").find((line) => line.includes(MARKER_PREFIX));
  if (markerLine === undefined) throw new Error(`${label}: replacement lacks ${MARKER_PREFIX} marker`);
  if (source.includes(markerLine)) {
    if (!source.includes(replacement)) throw new Error(`${label}: partial dogr-backend stamp`);
    return source;
  }
  if (source.split(target).length !== 2) throw new Error(`${label}: upstream target missing or ambiguous`);
  return source.replace(target, replacement);
}

/** Register `dogrBackendMuxFactory` in `bridge/mux/registry.ts`. */
export function stampDogrBackendRegistry(source: string): string {
  const imported = insertBefore(
    source,
    'import { herdrCoreMuxFactory } from "./herdr-core/adapter.ts";',
    `// Dogr backend: registry import.\nimport { dogrBackendMuxFactory } from "./dogr-backend/adapter.ts";\n`,
    "bridge/mux/registry.ts",
  );
  return replaceExact(
    imported,
    "export const MUX_ADAPTERS: readonly MuxAdapterFactory[] = [herdrMuxFactory, ternMuxFactory, tmuxMuxFactory, zellijMuxFactory, tuiosMuxFactory, durableMuxFactory, herdrCoreMuxFactory, rexMuxFactory];",
    `// Dogr backend: register mux factory.\nexport const MUX_ADAPTERS: readonly MuxAdapterFactory[] = [herdrMuxFactory, ternMuxFactory, tmuxMuxFactory, zellijMuxFactory, tuiosMuxFactory, durableMuxFactory, herdrCoreMuxFactory, dogrBackendMuxFactory, rexMuxFactory];`,
    "bridge/mux/registry.ts",
  );
}

/** Add `DGRN_TERMINAL_ID` / `DGRN_TERMINAL_SOCKET` to `bridge/beacon/env-markers.ts`. */
export function stampDogrBackendEnvMarkers(source: string): string {
  return insertBefore(
    source,
    "  {\n    // Rex exports",
    `  // Dogr backend: environment markers exported by dgrn.\n  {\n    namespace: "dogr-backend",\n    paneVar: "DGRN_TERMINAL_ID",\n    scopeVar: "DGRN_TERMINAL_SOCKET",\n    scopeOf: (raw) => raw,\n  },\n`,
    "bridge/beacon/env-markers.ts",
  );
}

/** Route `bridge/config.ts` mux resolution through `resolveMuxWithDogrBackend`. */
export function stampDogrBackendConfig(source: string): string {
  if (source.split("const resolved = resolveMux(").length !== 2) {
    throw new Error("bridge/config.ts: resolveMux call missing or ambiguous");
  }
  return replaceExact(
    source,
    'import { resolveMux } from "./mux/herdr-core/pick.ts";',
    `// Dogr backend: extend mux auto-selection.\nimport { resolveMuxWithDogrBackend as resolveMux } from "./mux/dogr-backend/pick.ts";`,
    "bridge/config.ts",
  );
}

/** Route `cli/context.ts` `drivesCore` through `drivesCoreFamily`. */
export function stampDogrBackendContext(source: string): string {
  if (source.split("return drivesHerdrCore(").length !== 2) {
    throw new Error("cli/context.ts: drivesHerdrCore call missing or ambiguous");
  }
  return replaceExact(
    source,
    'import { drivesHerdrCore } from "../bridge/mux/herdr-core/pick.ts";',
    `// Dogr backend: treat dogr-backend as core family.\nimport { drivesCoreFamily as drivesHerdrCore } from "../bridge/mux/dogr-backend/pick.ts";`,
    "cli/context.ts",
  );
}

/** Route `cli/update.ts` `drivesCore` through `drivesCoreFamily`. */
export function stampDogrBackendUpdate(source: string): string {
  if (source.split("return drivesHerdrCore(").length !== 2) {
    throw new Error("cli/update.ts: drivesHerdrCore call missing or ambiguous");
  }
  return replaceExact(
    source,
    'import { drivesHerdrCore } from "../bridge/mux/herdr-core/pick.ts";',
    `// Dogr backend: treat dogr-backend as core family.\nimport { drivesCoreFamily as drivesHerdrCore } from "../bridge/mux/dogr-backend/pick.ts";`,
    "cli/update.ts",
  );
}

/** Route `cli/lifecycle.ts` `statusMux` through `resolveMuxWithDogrBackend`. */
export function stampDogrBackendLifecycle(source: string): string {
  if (source.split("const resolved = resolveMux(").length !== 2) {
    throw new Error("cli/lifecycle.ts: resolveMux call missing or ambiguous");
  }
  return replaceExact(
    source,
    'import { resolveMux } from "../bridge/mux/herdr-core/pick.ts";',
    `// Dogr backend: extend status mux resolution.\nimport { resolveMuxWithDogrBackend as resolveMux } from "../bridge/mux/dogr-backend/pick.ts";`,
    "cli/lifecycle.ts",
  );
}

/** Add dogr-backend probing, refusal hints, and session notes to `cli/mux.ts`. */
export function stampDogrBackendCliMux(source: string): string {
  const imported = insertBefore(
    source,
    'import { herdrCoreInPlaceOfTui, lookForHerdrCore, type PickHost } from "../bridge/mux/herdr-core/pick.ts";',
    `// Dogr backend: cli/mux helpers.\nimport { dogrBackendSessionNote, probeDogrBackendForMux, refusalWithDogrBackend } from "./dogr-backend-findings.ts";\n`,
    "cli/mux.ts",
  );
  const probed = replaceExact(
    imported,
    "  return [probeHerdr(deps), probeHerdrCore(deps), probeTmux(deps), probeZellij(deps)].filter(",
    `  // Dogr backend: include dgrn socket probe.\n  return [probeHerdr(deps), probeHerdrCore(deps), probeDogrBackendForMux(deps), probeTmux(deps), probeZellij(deps)].filter(`,
    "cli/mux.ts",
  );
  const refused = replaceExact(
    probed,
    "  if (look.kind !== \"declined\" || deps.files.exists(deps.ctx.socket)) return { kind: \"refused\", ...refused };\n  const seen = `Also here: a herdr-core socket at ${look.socket}. It was not picked: ${look.reason}. To drive it:`;\n  return { kind: \"refused\", ...refused, lines: [...refused.lines, \"\", seen, `  ${fixCommand(HERDR_CORE_MUX)}`] };",
    `  // Dogr backend: append declined dgrn hint to refusal.\n  if (look.kind !== "declined" || deps.files.exists(deps.ctx.socket)) return refusalWithDogrBackend(deps, { kind: "refused", ...refused });\n  const seen = \`Also here: a herdr-core socket at \${look.socket}. It was not picked: \${look.reason}. To drive it:\`;\n  return refusalWithDogrBackend(deps, { kind: "refused", ...refused, lines: [...refused.lines, "", seen, \`  \${fixCommand(HERDR_CORE_MUX)}\`] });`,
    "cli/mux.ts",
  );
  return insertBefore(
    refused,
    "  if (mux !== HERDR_CORE_MUX) return null;",
    `  // Dogr backend: session note for dgrn.\n  const dgrnNote = dogrBackendSessionNote(mux, env);\n  if (dgrnNote !== null) return dgrnNote;\n`,
    "cli/mux.ts",
  );
}

/** Add `dogr-backend` presence probe to `cli/mux-list.ts`. */
export function stampDogrBackendMuxList(source: string): string {
  const imported = insertBefore(
    source,
    'import { HERDR_CORE_MUX, herdrCoreSocketFor } from "../bridge/mux/herdr-core/adapter.ts";',
    `// Dogr backend: mux-list probe.\nimport { DOGR_BACKEND_MUX } from "../bridge/mux/dogr-backend/socket.ts";\nimport { probeDogrBackendList } from "./dogr-backend-findings.ts";\n`,
    "cli/mux-list.ts",
  );
  return insertBefore(
    imported,
    "  [TMUX_MUX, probeTmux],",
    `  // Dogr backend: register dgrn probe.\n  [DOGR_BACKEND_MUX, probeDogrBackendList],\n`,
    "cli/mux-list.ts",
  );
}

/** Add `dogr-backend` handling to `cli/setup-findings.ts`. */
export function stampDogrBackendSetupFindings(source: string): string {
  const imported = insertBefore(
    source,
    'import { HERDR_CORE_MUX } from "../bridge/mux/herdr-core/adapter.ts";',
    `// Dogr backend: setup-findings import.\nimport { DOGR_BACKEND_MUX } from "../bridge/mux/dogr-backend/socket.ts";\n`,
    "cli/setup-findings.ts",
  );
  return insertBefore(
    imported,
    "  if (settings.name === HERDR_CORE_MUX)",
    `  // Dogr backend: point mux row at dgrn-socket.\n  if (settings.name === DOGR_BACKEND_MUX) return ok("mux", \`\${DOGR_BACKEND_MUX}, see dgrn-socket\${originSuffix(settings.origin)}\`);\n`,
    "cli/setup-findings.ts",
  );
}

/** Add `dgrn-socket` and `dgrn-version` rows to `cli/doctor.ts`. */
export function stampDogrBackendDoctor(source: string): string {
  const imported = insertBefore(
    source,
    'import { HERDR_CORE_MUX } from "../bridge/mux/herdr-core/adapter.ts";',
    `// Dogr backend: doctor findings import.\nimport { DOGR_BACKEND_MUX } from "../bridge/mux/dogr-backend/socket.ts";\nimport { dogrBackendFindings } from "./dogr-backend-findings.ts";\n`,
    "cli/doctor.ts",
  );
  return insertBefore(
    imported,
    "    // The programs in `sources.json`",
    `    // Dogr backend: dgrn-socket and dgrn-version checks.\n    ...(chosen.name === DOGR_BACKEND_MUX ? await dogrBackendFindings({ env: deps.ctx.env, exec: deps.exec, files: deps.files, endpoint: chosen.endpoint, dial: deps.hcDial }) : []),\n`,
    "cli/doctor.ts",
  );
}

/** Add `mux_endpoint_dogr_backend` to `bridge/config-schema.ts`. */
export function stampDogrBackendConfigSchema(source: string): string {
  return insertBefore(
    source,
    "\n  // ── access ──",
    `  // Dogr backend: mux endpoint setting.\n  {\n    key: "mux_endpoint_dogr_backend",\n    env: "COLLIE_MUX_ENDPOINT_DOGR_BACKEND",\n    section: "mux",\n    kind: "string",\n    default: "",\n    doc: "The dogr-backend socket to drive. Empty takes the socket dgrn itself dials: DGRN_SOCKET, else the DGRN_SESSION socket under XDG_RUNTIME_DIR or an existing /run/user/<uid>, else in the session state directory.",\n    configField: "muxEndpoint",\n  },\n`,
    "bridge/config-schema.ts",
  );
}

/** Pass through `DGRN_SESSION` / `DGRN_SOCKET` in `cli/unit.ts`. */
export function stampDogrBackendUnit(source: string): string {
  const imported = replaceExact(
    source,
    'import { HERDR_CORE_MUX } from "../bridge/mux/herdr-core/adapter.ts";',
    `// Dogr backend: unit core pass-through.\nimport { coreUnitSpec, writeCoreUnitEnv } from "./dogr-backend-findings.ts";`,
    "cli/unit.ts",
  );
  const specField = insertBefore(
    imported,
    "  core: { session: string; socket: string } | null;",
    `  // Dogr backend: identifies which core family owns \`core\`.\n  readonly coreMux?: string | undefined;\n`,
    "cli/unit.ts",
  );
  const specInit = insertBefore(
    specField,
    "    core: coreOf(ctx),",
    `    // Dogr backend: carry active core mux name.\n    coreMux: (ctx.env.COLLIE_MUX ?? "").trim(),\n`,
    "cli/unit.ts",
  );
  const coreFn = replaceExact(
    specInit,
    `function coreOf(ctx: CliContext): ServiceSpec["core"] {\n  if ((ctx.env.COLLIE_MUX ?? "").trim() !== HERDR_CORE_MUX) return null;\n  return { session: (ctx.env.HC_SESSION ?? "").trim(), socket: (ctx.env.HC_SOCKET ?? "").trim() };\n}`,
    `// Dogr backend: resolve core pass-through for both core families.\nfunction coreOf(ctx: CliContext): ServiceSpec["core"] {\n  return coreUnitSpec(ctx);\n}`,
    "cli/unit.ts",
  );
  return replaceExact(
    coreFn,
    `  if (spec.core !== null) {\n    env.COLLIE_MUX = HERDR_CORE_MUX;\n    if (spec.core.session !== "") env.HC_SESSION = spec.core.session;\n    if (spec.core.socket !== "") env.HC_SOCKET = spec.core.socket;\n  }`,
    `  // Dogr backend: emit core-specific session and socket variables.\n  if (spec.core !== null) writeCoreUnitEnv(env, spec.core, spec.coreMux);`,
    "cli/unit.ts",
  );
}

/** Every upstream file and its corresponding dogr-backend stamp transform. */
export const DOGR_BACKEND_STAMPS: readonly (readonly [string, (source: string) => string])[] = [
  ["bridge/mux/registry.ts", stampDogrBackendRegistry],
  ["bridge/beacon/env-markers.ts", stampDogrBackendEnvMarkers],
  ["bridge/config.ts", stampDogrBackendConfig],
  ["bridge/config-schema.ts", stampDogrBackendConfigSchema],
  ["cli/context.ts", stampDogrBackendContext],
  ["cli/update.ts", stampDogrBackendUpdate],
  ["cli/lifecycle.ts", stampDogrBackendLifecycle],
  ["cli/mux.ts", stampDogrBackendCliMux],
  ["cli/mux-list.ts", stampDogrBackendMuxList],
  ["cli/setup-findings.ts", stampDogrBackendSetupFindings],
  ["cli/doctor.ts", stampDogrBackendDoctor],
  ["cli/unit.ts", stampDogrBackendUnit],
];
