// Who reads a commander's conversation through a crew lead: a person's paired phone or browser, or a program.
//
// A read crosses the crew link without a word about who asked, so the member could not tell a client token or the local door of the lead
// from the phone. The lead therefore says so itself, and only for a person: `forwardToPeer` copies no header of this name from a caller,
// and a member believes it on the crew link alone, which only its own lead can use. A lead without this mark reads as a program, so
// through an older one the phone hears that there is no conversation, which is the safe side.
// TEST:scripts/dogr-commander-stamp.test.ts[through a lead only a person reads it]
import { clientNow } from "./client-mark.ts";
import { doorCallerNow } from "./door/mark.ts";

/** The lead's own mark on a forwarded Chat request. */
export const PERSON_HEADER = "X-Dogr-Person";
/** Its one value; any other is no mark. */
const PERSON_MARK = "1";

/**
 * Marks a forwarded Chat request when a person asked for it. Called on the lead, while the caller's request runs.
 * @param route The crew route, without the prefix.
 * @param headers The headers of the forward, which this changes.
 */
export function markPerson(route: string, headers: Headers): void {
  if (/^pane\/[^/]+\/chat$/u.test(route) && clientNow() === null && doorCallerNow() === null) headers.set(PERSON_HEADER, PERSON_MARK);
}

/**
 * Whether the lead says that a person asked. Only for a request that came over the crew link.
 * @param headers The headers of that request.
 * @returns True with the lead's mark alone.
 */
export function saysPerson(headers: Headers): boolean {
  return headers.get(PERSON_HEADER) === PERSON_MARK;
}
