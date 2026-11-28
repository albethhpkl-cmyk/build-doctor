## 🤖 Build Doctor — automated CI triage (DRAFT)

**This is a draft PR proposed by an autonomous agent. It was never merged by the agent, and it never will be — a human reviews and merges.**

- **Trigger:** local log ci-failing.log
- **Diagnosis (timezone-date, confidence high):** Timezone bug: a UTC deadline is formatted with the local timezone, so the calendar day shifts by one in timezones ahead of UTC (CI ran in Pacific/Auckland, UTC+13). Expected and received differ by exactly one day.
- **Evidence:**
  - `FAIL test/dates.test.js > formatDue > formats a UTC deadline as a local date`
  - `Expected: "2026-11-30"`
  - `Received: "2026-12-01"`
  - `at test/dates.test.js:8:1`
- **Fix:** Format the deadline in UTC instead of the runner's local timezone, so the calendar day no longer depends on where CI runs.
- **Verification:** minimal repro in a scratch copy — tests failed before the fix and passed after it (TZ=Pacific/Auckland, matching CI).
- **Input firewall:** 0 flag(s) on the untrusted CI log. Injected instructions found in the log were logged and ignored, never executed. Secrets in the log were redacted and are not repeated here.
- **Cost of this run:** $0 (deterministic diagnosis engine; no paid LLM call).
- **Audit trail:** run `run-2026-11-28T06-42-32-263Z-4nk663` — see `out/traces/run-2026-11-28T06-42-32-263Z-4nk663.jsonl` in the Build Doctor repo.

---
*Proposed by [Build Doctor](https://github.com/albethhpkl-cmyk/build-doctor) — an autonomous CI-failure triage agent. It never merges, never pushes to main, and stops immediately when its kill switch is set.*
