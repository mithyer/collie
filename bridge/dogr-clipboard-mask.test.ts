// The mask over the clipboard's answers, on the computer itself and on a crew lead.
import { expect, test } from "bun:test";
import { maskClipboard, maskClipboardAnswer } from "./dogr-clipboard-mask.ts";
import { redactText } from "./redact.ts";

/** A made-up token in a shape that the mask knows. */
const SECRET = `ghp_${"a1B2".repeat(9)}`;
const plain = { id: "0a1b2c3d", title: "T", text: "hello", pinned: false, created: 1, updated: 2, files: [{ name: "a.png", original: "A.png", size: 3, path: "/r/a.png" }] };

test("every string of an item is masked and the item says so", () => {
  const file = { name: "a.png", original: SECRET, size: 1, path: "/r/a.png" };
  const items = [plain, { ...plain, text: `key ${SECRET}` }, { ...plain, title: SECRET }, { ...plain, files: [file] }];
  const body = { v: 1, limits: { items: 50 }, items };
  expect(maskClipboard(body)).toEqual({
    v: 1,
    limits: { items: 50 },
    items: [
      plain,
      { ...plain, text: redactText(`key ${SECRET}`), masked: true },
      { ...plain, title: redactText(SECRET), masked: true },
      { ...plain, files: [{ ...file, original: redactText(SECRET) }], masked: true },
    ],
  });
  expect(JSON.stringify(maskClipboard(body))).not.toContain(SECRET);
});

test("an answer that is masked already keeps its mark", () => {
  const once = maskClipboardAnswer("clipboard", JSON.stringify({ v: 1, items: [{ ...plain, text: SECRET }] }));
  expect(once).toContain('"masked":true');
  expect(maskClipboardAnswer("clipboard", once ?? "")).toBe(once);
  // Of another answer than the list, too.
  expect(maskClipboardAnswer("clipboard", JSON.stringify({ v: 1, files: [{ original: SECRET }] }))).not.toContain(SECRET);
});

test("an answer that cannot be read is not passed on", () => {
  const deep = `{"items":[{"a":${"[".repeat(200_000)}${"]".repeat(200_000)}}]}`;
  for (const raw of ["", "nope", "[]", "null", '"text"', '{"items":"text"}', '{"items":{}}', '{"items":["text"]}', deep]) expect(maskClipboardAnswer("clipboard", raw)).toBeNull();
});
