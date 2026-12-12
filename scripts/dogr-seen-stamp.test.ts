// The release hook is tested against the real upstream bridge/index.ts without modifying the checkout.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { stampDogrSeenSync } from "./dogr-seen-stamp.ts";

const source = readFileSync(new URL("../bridge/index.ts", import.meta.url), "utf8");

test("stamps the real bridge index once, and refuses drift or a half stamp", () => {
  const result = stampDogrSeenSync(source);
  expect(result).toContain('import { watchDogrSeen } from "./dogr-seen.ts";');
  expect(result).toContain("watchDogrSeen({ engine, activity, session: name, host: herdr, notifications });");
  // The call sits before the ask guard and after the coordinator's own seen retraction.
  expect(result.indexOf("watchDogrSeen({")).toBeGreaterThan(result.indexOf("notifications.retractSeen("));
  expect(result.indexOf("watchDogrSeen({")).toBeLessThan(result.indexOf("askPush.observe("));
  // A second stamp changes nothing.
  expect(stampDogrSeenSync(result)).toBe(result);
  // Upstream moved the anchors: fail closed.
  expect(() => stampDogrSeenSync("// upstream changed")).toThrow("anchor changed");
  // The import without the call, or the call without its import line, is a half stamp.
  expect(() => stampDogrSeenSync(result.replace("watchDogrSeen({ engine, activity, session: name, host: herdr, notifications });", "incomplete();"))).toThrow("partial");
  expect(() => stampDogrSeenSync(result.replace('import { watchDogrSeen } from "./dogr-seen.ts";', 'import { other } from "./other.ts";'))).toThrow("partial");
});
