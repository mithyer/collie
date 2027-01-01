// The secret mask over the answers of `/api/dogr/clipboard`. One function for both places that mask: this bridge's own route, and a crew lead
// that passes a member's answer on.
//
// Every string of an answer is masked, not a list of fields: a field added later cannot be forgotten, and the fixed words of an answer
// (ids, codes) are nothing the mask knows. An item in which something was masked says so, and the phone then only reads it: what it would
// save back are dots (`carriesMask` in bridge/dogr-clipboard-text.ts refuses that as well).
// TEST:bridge/dogr-clipboard-mask.test.ts
/* oxlint-disable anti-slop/no-runtime-typeof -- This module walks JSON of any shape, also that of another computer's answer. */
import { asJsonObject, parseJsonObject } from "../web/src/lib/json.ts";
import type { JsonObject, JsonValue } from "./json.ts";
import { redactText } from "./redact.ts";

/** A value with every string in it masked. */
function masked(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(masked);
  const fields = asJsonObject(value);
  if (fields !== undefined) return maskedFields(fields);
  return typeof value === "string" ? redactText(value) : value;
}

/** An object with every string in it masked. */
function maskedFields(fields: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [name, value] of Object.entries(fields)) if (value !== undefined) out[name] = masked(value);
  return out;
}

/**
 * Masks an answer of the route.
 * @param body The answer.
 * @returns The same answer without secrets; an item that changed carries `masked: true`. `null` when `items` is no list of objects.
 */
// TEST:bridge/dogr-clipboard-mask.test.ts[every string of an item is masked and the item says so]
export function maskClipboard(body: JsonObject): JsonObject | null {
  const { items, ...rest } = body;
  const out = maskedFields(rest);
  if (items === undefined) return out;
  if (!Array.isArray(items)) return null;
  const shown: JsonObject[] = [];
  for (const item of items) {
    const row = asJsonObject(item);
    if (row === undefined) return null;
    const clean = maskedFields(row);
    shown.push(JSON.stringify(clean) === JSON.stringify(row) ? clean : { ...clean, masked: true });
  }
  return { ...out, items: shown };
}

/**
 * The lead's mask over a member's answer, in the shape `bridge/crew/forward.ts` asks for.
 * @param _answer The kind of the answer, which is always this route's.
 * @param raw The member's answer.
 * @returns The masked answer; `null` when it cannot be read, so that it is not passed on.
 */
// TEST:bridge/dogr-clipboard-mask.test.ts[an answer that cannot be read is not passed on]
export function maskClipboardAnswer(_answer: string, raw: string): string | null {
  try {
    const body = parseJsonObject(raw);
    const clean = body === undefined ? null : maskClipboard(body);
    return clean === null ? null : JSON.stringify(clean);
  } catch {
    // An answer nested so deep that the walk ends is refused like any other that cannot be read.
    return null;
  }
}
