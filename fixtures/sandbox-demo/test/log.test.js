import { test } from "node:test";
import assert from "node:assert/strict";
import { log } from "../src/dates.js";

test("log > does not throw without DEBUG", () => {
  assert.doesNotThrow(() => log("hello"));
});

test("log > does not throw with DEBUG", () => {
  process.env.DEBUG = "1";
  assert.doesNotThrow(() => log("hello"));
  delete process.env.DEBUG;
});
