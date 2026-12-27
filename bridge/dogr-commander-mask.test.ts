// The mask itself. That a lead really puts it on is tested after the stamp, in scripts/dogr-commander-stamp.test.ts.
import { expect, test } from "bun:test";

import { maskCommanderAnswer } from "./dogr-commander-mask.ts";
import { redactText } from "./redact.ts";

/** Built at run time, so that nothing that looks like a key is in this file. */
const key = `sk-test-placeholder-${"0".repeat(40)}`;

test("masks every text but the ids, also in a field this build does not know", () => {
  const answer = (secret: string) => ({
    paneId: key,
    closed: [{ id: key, how: "phone", button: 0, request: key }],
    ask: { id: key, kind: "form", aside: false, secondsLeft: 9, questions: [{ id: key, topic: secret, several: true, options: [{ label: secret, pros: [secret] }], later: { said: secret, none: null } }] },
  });
  const said = maskCommanderAnswer(answer(key), "closed");
  expect(JSON.parse(said ?? "")).toEqual(answer(redactText(key)));
  // What a member masked already stays byte for byte.
  expect(maskCommanderAnswer(JSON.parse(said ?? ""), "closed")).toBe(said);
});

test("an answer that is not the one it should be is not passed on", () => {
  expect(maskCommanderAnswer({ said: key }, "closed")).toBeNull();
  expect(maskCommanderAnswer({ closed: [] }, "commanders")).toBeNull();
  expect(maskCommanderAnswer({ commanders: {} }, "commanders")).toBeNull();
});
