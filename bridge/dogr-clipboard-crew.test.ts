// What a crew lead decides about a request for a member's clipboard.
import { expect, test } from "bun:test";
import {
  CLIPBOARD_CREW_ROUTE,
  CLIPBOARD_READ_BUDGET_MS,
  CLIPBOARD_UPLOAD_BUDGET_MS,
  CLIPBOARD_WRITE_BUDGET_MS,
  clipboardBudget,
  clipboardTooLarge,
  crossesClipboard,
  masksClipboard,
  streamsClipboard,
} from "./dogr-clipboard-crew.ts";
import { CLIPBOARD_ROUTE_BUDGET_S } from "./dogr-clipboard-route.ts";

const ADDRESS = "http://made.up/api/dogr/clipboard";

test("only GET and POST cross", () => {
  for (const method of ["GET", "POST"]) expect(crossesClipboard(CLIPBOARD_CREW_ROUTE, method)).toBe(true);
  for (const method of ["PUT", "DELETE", "HEAD", undefined]) expect(crossesClipboard(CLIPBOARD_CREW_ROUTE, method)).toBe(false);
  expect(crossesClipboard("dogr/clipboard/x", "GET")).toBe(false);
});

test("each kind of request has its budget", () => {
  const form = new FormData();
  form.append("file", new File(["a"], "a.png"));
  expect(clipboardBudget(CLIPBOARD_CREW_ROUTE, new Request(ADDRESS))).toBe(CLIPBOARD_READ_BUDGET_MS);
  expect(clipboardBudget(CLIPBOARD_CREW_ROUTE, new Request(ADDRESS, { method: "POST", body: "{}" }))).toBe(CLIPBOARD_WRITE_BUDGET_MS);
  expect(clipboardBudget(CLIPBOARD_CREW_ROUTE, new Request(ADDRESS, { method: "POST", body: form }))).toBe(CLIPBOARD_UPLOAD_BUDGET_MS);
  expect(clipboardBudget("launchers", new Request(ADDRESS))).toBeUndefined();
  // The phone's connection has to outlast the longest of them.
  expect(CLIPBOARD_ROUTE_BUDGET_S * 1000).toBeGreaterThan(CLIPBOARD_UPLOAD_BUDGET_MS);
  expect([streamsClipboard(CLIPBOARD_CREW_ROUTE, "GET"), streamsClipboard(CLIPBOARD_CREW_ROUTE, "POST"), streamsClipboard("launch", "POST")]).toEqual([false, true, false]);
});

test("a big file is refused before the crew link", () => {
  const big = new Headers({ "content-length": "200000" });
  expect(clipboardTooLarge(CLIPBOARD_CREW_ROUTE, big, 1_000)).toBe(true);
  expect(clipboardTooLarge(CLIPBOARD_CREW_ROUTE, big, 200_000)).toBe(false);
  expect(clipboardTooLarge("launch", big, 1_000)).toBe(false);
});

test("everything but a picture is masked", () => {
  const picture = new Headers({ "content-type": "image/png" });
  const json = new Headers({ "content-type": "application/json" });
  expect(masksClipboard(CLIPBOARD_CREW_ROUTE, "POST", picture)).toBe(false);
  for (const type of ["image/jpeg", "image/gif", "image/webp", "image/tiff", "image/bmp", "IMAGE/PNG", "image/png; a=b"]) {
    expect(masksClipboard(CLIPBOARD_CREW_ROUTE, "POST", new Headers({ "content-type": type }))).toBe(false);
  }
  // Text that calls itself a picture is masked.
  for (const type of ["image/svg+xml", "Image/SVG+xml", "image/", "image/pngx", "text/plain; image/png"]) {
    expect(masksClipboard(CLIPBOARD_CREW_ROUTE, "POST", new Headers({ "content-type": type }))).toBe(true);
  }
  expect(masksClipboard(CLIPBOARD_CREW_ROUTE, "POST", json)).toBe(true);
  expect(masksClipboard(CLIPBOARD_CREW_ROUTE, "POST", new Headers())).toBe(true);
  // A list is a list, whatever a member calls it.
  expect(masksClipboard(CLIPBOARD_CREW_ROUTE, "GET", picture)).toBe(true);
  expect(masksClipboard("launchers", "GET", json)).toBe(false);
});
