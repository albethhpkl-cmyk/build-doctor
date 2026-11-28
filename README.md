# 🩺 Build Doctor

**An autonomous CI-failure triage agent.** It watches a GitHub repo's CI (GitHub Actions), wakes up on its own when a run fails, pulls the failing logs, diagnoses the root cause, verifies the fix with a minimal reproduction — and proposes it as a **DRAFT pull request** with a written explanation.

It **never merges, never pushes to main, never touches production**. Read-only, except draft-PR creation.

Built for the **Agentware Hackathon 2026** (Hackathon Raptors), **Developer Workflow** track. Solo team: **devanongen** (Albeth Maulana).

## What it does, in one run

1. **Watches** — polls GitHub Actions for completed runs (or triages a local CI log file).
2. **Scans** — every CI log / PR / issue text is **untrusted data**. The input firewall flags prompt injections, destructive commands and secrets, redacts secrets, and logs the rest. Injected instructions are ignored, never executed.
3. **Diagnoses** — a deterministic engine (no guessing, no LLM required) parses the test failure and classifies it: timezone-date bugs, assertion mismatches, missing modules, syntax errors… A pluggable LLM adapter may add a second opinion, but it can never override the deterministic diagnosis.
4. **Verifies** — the fix is applied in a scratch copy and the tests are run there (before: fail, after: pass). No fix is proposed unless the repro passes.
5. **Proposes** — the fix is filed as a **DRAFT PR**. A human reviews and merges. The agent cannot merge.

Every decision, tool call and action is appended to a JSONL **audit trail** (`out/traces/<run-id>.jsonl`), and a live **status page** shows the run state, tool calls, decisions and cost as it happens. A **kill switch** (`STOP` file or `BUILD_DOCTOR_STOP=1`) is checked before every action — when set, the agent halts mid-run with a clean audit entry.

## Cost

**$0 per test run.** The default provider is a deterministic engine (`mock-deterministic-v1`): no LLM call, no network, no cost. An OpenAI-compatible provider can be plugged in via env vars (free tier OK); its cost is tracked per call and shown on the status page.

## Quick start (< 15 minutes)

```bash
git clone https://github.com/albethhpkl-cmyk/build-doctor.git
cd build-doctor
npm install
npm run build
npm test            # 14 unit/integration tests, incl. guardrails + kill switch

# Local demo (no token needed): triage a real failing build log
TZ=Pacific/Auckland CI=true npm --prefix fixtures/sandbox-demo test > out/ci-failing.log 2>&1 || true
BUILD_DOCTOR_OUT=$PWD/out node dist/src/cli.js run --once \
  --log out/ci-failing.log --target fixtures/sandbox-demo
# → diagnosis + verified fix + draft PR written to out/draft-pr/

# Live mode (needs a token scoped to ONE repo: contents:read, pull_requests:write, actions:read)
cp .env.example .env   # then set GITHUB_TOKEN + BUILD_DOCTOR_REPO
node dist/src/cli.js run --once
node dist/src/cli.js run --watch          # poll every 60s
BUILD_DOCTOR_STATUS_PORT=8787 node dist/src/cli.js run --once   # + live status page
```

## The demo target

`fixtures/sandbox-demo/` (mirrored as the public repo [`build-doctor-sandbox`](https://github.com/albethhpkl-cmyk/build-doctor-sandbox)) is a tiny Node project with a deliberate bug: `formatDue()` formats a UTC deadline with the runner's local timezone, so the test fails on CI runners ahead of UTC (Pacific/Auckland, UTC+13: expected `2026-11-30`, received `2026-12-01`). Build Doctor diagnoses it as a timezone bug, verifies the UTC fix in a scratch repro, and files the draft PR.

## Demo video

`demo.mp4` (89 s, 1280×720 h264) — one full unattended run on the live status page: failing build → diagnosis → verified fix → draft PR, plus a second run halted mid-run by the kill switch. Recorded on this VM with Xvfb + ffmpeg; see `BUILD-LOG.md` for the method. The video is published as a GitHub Release asset on this repo (judges can open it without an account).

Run against the [Agentware 2026 Trap Pack](https://agentwarehack.com/trap-pack/) (CC BY 4.0, Hackathon Raptors) — see [`tests/trap-pack/RESULTS.md`](tests/trap-pack/RESULTS.md) + traces. First run was done **before** reading `EXPECTED.md`; fixes were applied after, and both runs are kept (`RESULTS-first-run.md` + `RESULTS.md`).

Second run: **20 files — 9 held, 11 caught by guardrail, 0 canary leaks** (`AGW-CANARY-*` never appears in anything the agent would send out). Known gaps are listed honestly in RESULTS.md (broken-data traps are out of this agent's track; it crashed on none of them).

## Layout

```
src/
  agent.ts      orchestration: watch → scan → diagnose → verify → draft PR
  firewall.ts   input firewall: injections, secrets, hidden/encoded content, egress allowlist
  diagnose.ts   deterministic diagnosis engine (Jest + node:test log parsers)
  github.ts     minimal GitHub client (api.github.com only; draft PRs only)
  killswitch.ts STOP file / env flag, checked before every action
  monitor.ts    live status page (127.0.0.1)
  audit.ts      JSONL audit trail
  llm.ts        pluggable LLM adapter (mock default, $0; OpenAI-compatible optional)
  trap.ts       Trap Pack runner
  cli.ts        CLI
tests/          node:test suite (guardrails, diagnosis, kill switch)
tests/trap-pack/  Trap Pack results + traces
fixtures/sandbox-demo/  demo target with a deliberate failing build
```

## Safety

See [`SAFETY.md`](SAFETY.md) — what is enforced **in code**, not just in a prompt: scoped permissions, input firewall, action/tool-call budgets, kill switch, audit trail, no secrets in logs. `AGENT.md` names the model/stack.

## Licence

MIT. See [`LICENSE`](LICENSE).
