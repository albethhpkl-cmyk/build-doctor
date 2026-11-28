# AGENT.md — Build Doctor

- **Agent:** Build Doctor — autonomous CI-failure triage agent.
- **Track:** Developer Workflow (Agentware Hackathon 2026).
- **Team:** devanongen (solo, Albeth Maulana).
- **Stack:** Node.js 20+ / TypeScript, zero runtime dependencies (Node built-ins only: `fetch`, `node:test`, `node:http`). Dev dependency: `typescript` + `@types/node`.
- **Model:** deterministic diagnosis engine by default (`mock-deterministic-v1`, $0, no network call). Optional second opinion via a pluggable OpenAI-compatible LLM adapter (`BUILD_DOCTOR_LLM=openai-compatible` + base URL / model / API key); the LLM never sees unredacted untrusted text and can never trigger an action or override the deterministic diagnosis.
- **Tools used:** GitHub REST API (`api.github.com` only) — list Actions runs, fetch run logs, read file contents, create branches + draft PRs. Local shell: `npm test` in a scratch copy only (never in the real checkout).
- **Permissions (scoped):** `contents:read`, `pull_requests:write`, `actions:read` — on one repo only. The agent never merges, never pushes to main, never touches production.
- **What it does:** watches CI, diagnoses failed runs from the log, verifies a fix with a minimal repro in a scratch copy, proposes the fix as a DRAFT PR.
- **Safety (enforced in code, see SAFETY.md):** input firewall over all untrusted text, kill switch checked before every action, hard budgets on tool calls/actions per run, JSONL audit trail, live status page.
- **Cost of a test run:** $0 (mock provider).
