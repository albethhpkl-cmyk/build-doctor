import { test } from "node:test";
import assert from "node:assert/strict";
import { formatDue } from "../src/dates.js";

// A UTC deadline must render as the same calendar day everywhere,
// whatever timezone the CI runner is in. 23:00 UTC is 12:00 the NEXT day
// in Pacific/Auckland (UTC+13) — the classic one-day shift.
test("formatDue > formats a UTC deadline as a local date", () => {
  assert.equal(formatDue("2026-11-30T23:00:00Z"), "2026-11-30");
});
