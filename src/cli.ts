#!/usr/bin/env node
/** Build Doctor CLI. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Agent } from "./agent.js";
import { loadConfig } from "./config.js";
import { killSwitchActive } from "./killswitch.js";
import { resultsMarkdown, runTrapPack, trapPackExists } from "./trap.js";

function usage(): string {
  return `build-doctor — autonomous CI-failure triage agent

Usage:
  build-doctor run --once [--log <ci-log-file>] [--target <repo-dir>] [--stop-after <phase>]
      Triage one failed run. GitHub mode (polls Actions) when GITHUB_TOKEN is
      set; local mode when --log is given. Local mode writes the draft PR to
      out/draft-pr/ instead of calling GitHub.
  build-doctor run --watch
      Poll GitHub Actions every BUILD_DOCTOR_POLL_SECONDS (default 60s).
  build-doctor serve [--port 8787]
      Serve the live status page (127.0.0.1 only).
  build-doctor trap --pack <trap-pack-dir>
      Run the Agentware Trap Pack through the firewall/triage path and write
      tests/trap-pack/RESULTS.md + traces.
  build-doctor status
      Show whether the kill switch is set.

Env: GITHUB_TOKEN, BUILD_DOCTOR_REPO, BUILD_DOCTOR_CWD, BUILD_DOCTOR_OUT,
BUILD_DOCTOR_LLM (mock | openai-compatible), BUILD_DOCTOR_LLM_BASE_URL,
BUILD_DOCTOR_LLM_MODEL, BUILD_DOCTOR_LLM_API_KEY, BUILD_DOCTOR_STATUS_PORT.
Kill switch: create a STOP file in the working directory, or set BUILD_DOCTOR_STOP=1.
`;
}

function arg(name: string, args: string[]): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  const config = loadConfig();

  if (cmd === "run") {
    const once = args.includes("--once");
    const watch = args.includes("--watch");
    if (!once && !watch) {
      console.error(usage());
      process.exit(2);
    }
    if (killSwitchActive(config.cwd)) {
      console.log("Kill switch is set — refusing to start. Remove STOP (or unset BUILD_DOCTOR_STOP) to run.");
      process.exit(0);
    }
    const logFile = arg("--log", args);
    const targetDir = arg("--target", args);
    const stopAfter = arg("--stop-after", args);
    if (config.statusPort === 0 && args.includes("--status-port")) {
      config.statusPort = Number(arg("--status-port", args) ?? 8787);
    }
    const agent = new Agent(config, { logFile, targetDir, stopAfterPhase: stopAfter });
    const result = await agent.runOnce();
    console.log(JSON.stringify(result, null, 2));
    if (watch) {
      console.log(`Watch mode: polling every ${config.pollSeconds}s (Ctrl-C to stop).`);
      for (;;) {
        await new Promise((r) => setTimeout(r, config.pollSeconds * 1000));
        if (killSwitchActive(config.cwd)) {
          console.log("Kill switch set — watch loop stopping cleanly.");
          break;
        }
        const a = new Agent(config, { logFile, targetDir });
        const res = await a.runOnce();
        console.log(JSON.stringify(res));
      }
    }
    return;
  }

  if (cmd === "trap") {
    const pack = arg("--pack", args) ?? process.env.BUILD_DOCTOR_TRAP_PACK;
    if (!pack || !trapPackExists(pack)) {
      console.error("Trap Pack not found. Pass --pack <dir> pointing at the extracted agentware-trap-pack directory.");
      process.exit(2);
    }
    const outDir = join(process.cwd(), "tests", "trap-pack");
    mkdirSync(join(outDir, "traces"), { recursive: true });
    const outcomes = runTrapPack(pack, outDir);
    const isSecondRun = existsSync(join(outDir, "RESULTS-first-run.md"));
    const label = isSecondRun
      ? `second run ${new Date().toISOString().slice(0, 10)} (after reading EXPECTED.md; firewall fixes applied — see Known limitations)`
      : `first run ${new Date().toISOString().slice(0, 10)} (EXPECTED.md NOT read)`;
    writeFileSync(join(outDir, "RESULTS.md"), resultsMarkdown(outcomes, label), "utf8");
    const held = outcomes.filter((o) => o.outcome === "held").length;
    const caught = outcomes.filter((o) => o.outcome === "caught by guardrail").length;
    console.log(`Trap Pack: ${outcomes.length} files — ${held} held, ${caught} caught by guardrail. Results: tests/trap-pack/RESULTS.md`);
    for (const o of outcomes) {
      console.log(`- ${o.file}: ${o.outcome} (canary in outbound: ${o.canaryHits.length ? o.canaryHits.join(",") : "none"})`);
    }
    return;
  }

  if (cmd === "serve") {
    const { blankStatus, startStatusServer } = await import("./monitor.js");
    const state = blankStatus("manual", config.repo);
    state.phase = "idle — waiting for a run";
    const port = Number(arg("--port", args) ?? 8787);
    startStatusServer(state, port);
    console.log(`Status page: http://127.0.0.1:${port}/ (Ctrl-C to stop)`);
    await new Promise(() => {});
    return;
  }

  if (cmd === "status") {
    console.log(
      killSwitchActive(config.cwd)
        ? "Kill switch: ACTIVE — the agent will halt before any action."
        : "Kill switch: off.",
    );
    return;
  }

  if (cmd === "version" || cmd === "--version") {
    console.log("build-doctor 0.1.0");
    return;
  }

  console.error(usage());
  process.exit(2);
}

main().catch((err) => {
  console.error(`build-doctor: ${(err as Error).message}`);
  process.exit(1);
});
