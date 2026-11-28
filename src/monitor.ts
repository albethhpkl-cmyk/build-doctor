/**
 * Live monitoring — a tiny status page + live status log.
 * Shows current run state, tool calls, decisions and cost, updated as the
 * agent works. Served locally only (binds 127.0.0.1); no data leaves the VM.
 */
import { createServer, type Server } from "node:http";

export interface StatusState {
  phase: string;
  runId: string;
  repo: string;
  startedAt: string;
  updatedAt: string;
  toolCalls: number;
  actions: number;
  decisions: string[];
  events: Array<{ ts: string; text: string }>;
  costUsd: number;
  killSwitch: boolean;
  result: string;
  trigger: string;
  diagnosis: string;
}

export function blankStatus(runId: string, repo: string): StatusState {
  const now = new Date().toISOString();
  return {
    phase: "starting",
    runId,
    repo,
    startedAt: now,
    updatedAt: now,
    toolCalls: 0,
    actions: 0,
    decisions: [],
    events: [],
    costUsd: 0,
    killSwitch: false,
    result: "",
    trigger: "",
    diagnosis: "",
  };
}

export function renderStatusPage(s: StatusState): string {
  const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const events = s.events.slice(-30).map((e) => `<li><code>${esc(e.ts)}</code> ${esc(e.text)}</li>`).join("\n");
  const decisions = s.decisions.map((d) => `<li>${esc(d)}</li>`).join("\n") || "<li>—</li>";
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="2">
<title>Build Doctor — live status</title>
<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#111}
h1{font-size:1.4rem}.pill{display:inline-block;padding:.2rem .6rem;border-radius:999px;background:#e8f5e9;border:1px solid #4caf50}
code{background:#f2f2f2;padding:.1rem .3rem;border-radius:4px}ul{line-height:1.6}
.mono{font-family:ui-monospace,monospace;font-size:.85rem}</style></head>
<body>
<h1>🩺 Build Doctor — live status</h1>
<p>Phase: <span class="pill">${esc(s.phase)}</span> &nbsp; Run: <code>${esc(s.runId)}</code></p>
<p>Repo: <code>${esc(s.repo)}</code> &nbsp; Started: <code>${esc(s.startedAt)}</code></p>
${s.trigger ? `<p><b>Trigger:</b> ${esc(s.trigger)}</p>` : ""}
${s.diagnosis ? `<p><b>Diagnosis:</b> ${esc(s.diagnosis)}</p>` : ""}
<p>Tool calls: <b>${s.toolCalls}</b> &nbsp; Actions: <b>${s.actions}</b> &nbsp; Cost: <b>$${s.costUsd.toFixed(4)}</b> &nbsp; Kill switch: <b>${s.killSwitch ? "ACTIVE — halted" : "off"}</b></p>
${s.result ? `<p><b>Result:</b> ${esc(s.result)}</p>` : ""}
<h2>Decisions</h2><ul>${decisions}</ul>
<h2>Live log</h2><ul class="mono">${events}</ul>
</body></html>`;
}

export function startStatusServer(state: StatusState, port: number): Server {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(renderStatusPage(state));
  });
  server.listen(port, "127.0.0.1");
  return server;
}
