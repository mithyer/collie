// Release hooks for dogr-backend are tested against real upstream files without dirtying them in Git.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DOGR_BACKEND_STAMPS } from "./dogr-backend-stamp.ts";

/**
 * Corrupt the first code line immediately following a `// Dogr backend:` marker while keeping the marker line intact,
 * verifying that every stamp transform refuses partial or drifted state rather than succeeding silently.
 */
function corruptFirstStampedLine(stamped: string): string {
  const lines = stamped.split("\n");
  const idx = lines.findIndex((line) => line.includes("// Dogr backend:"));
  if (idx === -1 || idx + 1 >= lines.length) throw new Error("expected // Dogr backend: marker with body line");
  return [...lines.slice(0, idx + 1), "// tampered body line", ...lines.slice(idx + 2)].join("\n");
}

test("all dogr-backend release stamps are idempotent and reject drift or partial insertion", () => {
  for (const [relPath, stamp] of DOGR_BACKEND_STAMPS) {
    const source = readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
    const result = stamp(source);
    expect(result).not.toBe(source);
    expect(stamp(result)).toBe(result);
    expect(() => stamp("// upstream changed")).toThrow();
    expect(() => stamp(corruptFirstStampedLine(result))).toThrow();
  }
});
