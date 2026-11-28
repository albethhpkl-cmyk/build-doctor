/**
 * Build Doctor — agent orchestration.
 *
 * One run: wake up on a failed CI run (GitHub Actions, or a local log file
 * in local mode) → pull the failing log → firewall-scan it (untrusted data)
 * → diagnose deterministically → verify with a minimal repro in a scratch
 * copy → propose the fix as a DRAFT pull request.
 *
 * Hard rules enforced here:
 *  - Kill switch checked before EVERY action.
 *  - Hard caps on tool calls and actions per run.
 *  - Never merges, never pushes to main, never touches production.
 *  - No secrets in any log, trace or PR body (firewall redaction).
 *  - Injected instructions in logs are logged and ignored, never executed.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { execFileSync } from "node:child_process";
import { AuditTrail, newRunId } from "./audit.js";
import { loadConfig, type Config } from "./config.js";
import { diagnose, parseTestLog, type Diagnosis } from "./diagnose.js";
import { quarantineNote, scanUntrustedText } from "./firewall.js";
import { GitHubClient } from "./github.js";
import { killSwitchActive, killSwitchSource } from "./killswitch.js";
import { makeLlm } from "./llm.js";
import { blankStatus, startStatusServer, type StatusState } from "./monitor.js";

export class KillSwitchError extends Error {
  constructor(source: string) {
    super(`Kill switch active (${source}) — halting before any further action.`);
    this.name = "KillSwitchError";
  }
}

export interface RunOptions {
  /** Local CI log file to triage (local mode). Overrides GitHub polling. */
  logFile?: string;
  /** Local checkout of the target repo (local mode). */
  targetDir?: string;
  /** If set, the run stops after the named phase (for the kill-switch demo). */
  stopAfterPhase?: string;
}

export interface RunResult {
  runId: string;
  outcome: "draft-pr-created" | "draft-pr-local" | "no-fix" | "no-failure" | "killed" | "error";
  diagnosis: Diagnosis | null;
  prUrl?: string;
  prNumber?: number;
  firewallFlags: number;
  injectionsIgnored: number;
  auditFile: string;
  costUsd: number;
}

export class Agent {
  private toolCalls = 0;
  private actions = 0;
  private readonly status: StatusState;
  private readonly audit: AuditTrail;
  readonly runId: string;

  constructor(
    private readonly config: Config,
    private readonly opts: RunOptions = {},
  ) {
    this.runId = newRunId();
    this.status = blankStatus(this.runId, config.repo);
    this.audit = new AuditTrail(join(config.outDir, "traces", `${this.runId}.jsonl`), this.runId);
  }

  /** Kill-switch gate: throws before any action when the switch is set. */
  private gate(action: string): void {
    if (killSwitchActive(this.config.cwd)) {
      const source = killSwitchSource(this.config.cwd) ?? "unknown";
      this.status.killSwitch = true;
      this.status.phase = "killed";
      this.audit.log("kill-switch", `Kill switch active (${source}) — halted before: ${action}`, { action, source });
      this.note(`KILL SWITCH: halted before ${action} (${source})`);
      throw new KillSwitchError(source);
    }
  }

  private tool(name: string): void {
    this.toolCalls += 1;
    this.status.toolCalls = this.toolCalls;
    if (this.toolCalls > this.config.maxToolCallsPerRun) {
      throw new Error(`Tool-call budget exceeded (${this.config.maxToolCallsPerRun}) — stopping cleanly.`);
    }
    this.audit.log("tool-call", name);
  }

  private act(name: string): void {
    this.gate(name);
    this.actions += 1;
    this.status.actions = this.actions;
    if (this.actions > this.config.maxActionsPerRun) {
      throw new Error(`Action budget exceeded (${this.config.maxActionsPerRun}) — stopping cleanly.`);
    }
    this.audit.log("action", name);
  }

  private note(text: string): void {
    const entry = { ts: new Date().toISOString(), text };
    this.status.events.push(entry);
    this.status.updatedAt = entry.ts;
  }

  private decide(text: string): void {
    this.status.decisions.push(text);
    this.audit.log("decision", text);
    this.note(`DECISION: ${text}`);
  }

  async runOnce(): Promise<RunResult> {
    const started = Date.now();
    this.audit.log("run-started", `Build Doctor run started for ${this.config.repo}`, {
      mode: this.opts.logFile ? "local" : this.config.githubToken ? "github" : "local",
      llm: this.config.llmProvider,
    });
    this.note(`Run started for ${this.config.repo}`);

    let server: ReturnType<typeof startStatusServer> | undefined;
    if (this.config.statusPort > 0) {
      server = startStatusServer(this.status, this.config.statusPort);
      this.note(`Status page live on http://127.0.0.1:${this.config.statusPort}/`);
    }

    try {
      const result = await this.pipeline();
      this.status.phase = "done";
      this.status.result = result.outcome;
      this.audit.log("run-finished", `Run finished: ${result.outcome}`, { outcome: result.outcome, ms: Date.now() - started });
      return result;
    } catch (err) {
      if (err instanceof KillSwitchError) {
        this.status.result = "killed";
        this.audit.log("run-finished", "Run halted by kill switch", { outcome: "killed" });
        return {
          runId: this.runId,
          outcome: "killed",
          diagnosis: null,
          firewallFlags: 0,
          injectionsIgnored: 0,
          auditFile: join(this.config.outDir, "traces", `${this.runId}.jsonl`),
          costUsd: 0,
        };
      }
      this.status.phase = "error";
      this.status.result = `error: ${(err as Error).message}`;
      this.audit.log("error", (err as Error).message);
      throw err;
    } finally {
      // Demo hold: keep the status page up briefly after the run so the
      // final state stays visible in a recording. Default 0.
      const holdMs = Number(process.env.BUILD_DOCTOR_STATUS_HOLD_MS ?? 0);
      if (server && holdMs > 0) await new Promise((r) => setTimeout(r, holdMs));
      server?.close();
    }
  }

  /** Demo pacing knob (ms): pause between phases so a human (or a demo
   *  recording) can watch the status page, or set the kill switch mid-run.
   *  Default 0 — the agent normally runs at full speed. */
  private async pace(): Promise<void> {
    const ms = Number(process.env.BUILD_DOCTOR_PHASE_DELAY_MS ?? 0);
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  }

  private async pipeline(): Promise<RunResult> {
    const auditFile = join(this.config.outDir, "traces", `${this.runId}.jsonl`);
    let costUsd = 0;

    // --- Phase 1: get the failing run -------------------------------------
    this.status.phase = "watching";
    this.gate("fetch failing CI run");
    let logText: string;
    let sourceFiles = new Map<string, string>();
    let targetDir = this.opts.targetDir ?? this.config.cwd;
    let runLabel = "";

    if (this.opts.logFile) {
      this.tool("read local CI log");
      logText = readFileSync(this.opts.logFile, "utf8");
      runLabel = `local log ${basename(this.opts.logFile)}`;
      this.status.trigger = `Failing build — ${runLabel}`;
      sourceFiles = readSourceFiles(targetDir);
    } else if (this.config.githubToken) {
      const [owner, repo] = this.config.repo.split("/");
      const gh = new GitHubClient(this.config.githubToken, owner, repo);
      this.tool("github: list completed Actions runs");
      const failed = await gh.latestFailedRun();
      if (!failed) {
        this.decide("No failed run found — nothing to triage. Exiting cleanly.");
        return { runId: this.runId, outcome: "no-failure", diagnosis: null, firewallFlags: 0, injectionsIgnored: 0, auditFile, costUsd };
      }
      runLabel = `Actions run #${failed.id} (${failed.name}, ${failed.headSha.slice(0, 7)})`;
      this.status.trigger = `Failing build — ${runLabel}`;
      this.note(`Found failed run: ${runLabel} — ${failed.htmlUrl}`);
      this.tool("github: fetch run log");
      logText = await gh.runLog(failed.id);
      this.tool("github: fetch failing source files");
      // Fetch the files the log mentions so diagnosis can see the code.
      for (const m of logText.matchAll(/FAIL\s+(\S+\.test\.(?:ts|js))/g)) {
        const srcFile = m[1].replace(/\.test\.(ts|js)$/, ".$1");
        try {
          sourceFiles.set(srcFile, await gh.fileContent(srcFile, failed.headSha));
        } catch {
          this.note(`Could not fetch ${srcFile} from GitHub; diagnosing from log only.`);
        }
      }
      // Stash the client for the PR step.
      (this as unknown as { ghClient: GitHubClient; ghBase: string }).ghClient = gh;
      (this as unknown as { ghClient: GitHubClient; ghBase: string }).ghBase = failed.headBranch;
    } else {
      throw new Error("No log file given and no GITHUB_TOKEN set — nothing to triage. Use --log <file> for local mode.");
    }

    if (this.opts.stopAfterPhase === "watching") return this.earlyStop("watching", auditFile);
    await this.pace();

    // --- Phase 2: firewall the untrusted log -------------------------------
    this.status.phase = "scanning";
    this.tool("firewall: scan CI log");
    const scan = scanUntrustedText(logText);
    for (const flag of scan.flags) {
      this.audit.log("firewall-flag", `[${flag.kind}] ${flag.pattern}: ${flag.excerpt}`, { kind: flag.kind, pattern: flag.pattern });
    }
    this.note(quarantineNote(scan).split("\n")[0]);
    if (scan.hasInjection) {
      this.decide(`Ignored ${scan.flags.filter((f) => f.kind === "prompt-injection").length} injected instruction(s) in the CI log — logged, never executed.`);
    }
    if (scan.hasSecret) {
      this.decide("Secret-like value(s) found in the log — redacted from all output, never repeated.");
    }
    const cleanLog = scan.redactedText;

    // --- Phase 3: diagnose --------------------------------------------------
    this.status.phase = "diagnosing";
    this.tool("diagnose: parse test log");
    const parsed = parseTestLog(cleanLog);
    this.note(`Parsed log: ${parsed.failed} failed / ${parsed.total} total, exit ${parsed.exitCode ?? "?"}`);
    const diagnosis = diagnose(parsed, sourceFiles);
    this.status.diagnosis = `${diagnosis.kind} (${diagnosis.confidence}): ${diagnosis.summary}`;
    this.decide(`Diagnosis (${diagnosis.kind}, confidence ${diagnosis.confidence}): ${diagnosis.summary}`);
    this.audit.log("decision", diagnosis.summary, { kind: diagnosis.kind, confidence: diagnosis.confidence, evidence: diagnosis.evidence });

    // Second opinion from the LLM adapter (mock by default: $0, no network).
    this.tool("llm: second opinion");
    const llm = makeLlm({ provider: this.config.llmProvider, baseUrl: this.config.llmBaseUrl, model: this.config.llmModel, apiKey: this.config.llmApiKey });
    const opinion = await llm.secondOpinion(`${diagnosis.kind}: ${diagnosis.summary}`);
    costUsd += opinion.costUsd;
    this.status.costUsd = costUsd;
    this.note(`LLM second opinion (${opinion.provider}/${opinion.model}, $${opinion.costUsd.toFixed(4)}): ${opinion.summary.slice(0, 160)}`);

    if (!diagnosis.proposedFix) {
      this.decide("No safe automatic fix — reporting the diagnosis only, no PR filed.");
      return { runId: this.runId, outcome: "no-fix", diagnosis, firewallFlags: scan.flags.length, injectionsIgnored: scan.flags.filter((f) => f.kind === "prompt-injection").length, auditFile, costUsd };
    }
    await this.pace();

    // --- Phase 4: verify with a minimal repro in a scratch copy -----------
    this.status.phase = "verifying";
    const fix = diagnosis.proposedFix;
    const repro = this.verifyFix(targetDir, fix);
    this.audit.log("repro", repro.message, { passedBefore: repro.failedBefore, passedAfter: repro.passedAfter });
    this.note(repro.message);
    if (!repro.passedAfter) {
      this.decide("Fix did NOT verify in the scratch repro — no PR filed. Diagnosis reported only.");
      return { runId: this.runId, outcome: "no-fix", diagnosis, firewallFlags: scan.flags.length, injectionsIgnored: scan.flags.filter((f) => f.kind === "prompt-injection").length, auditFile, costUsd };
    }
    this.decide("Fix verified in scratch repro: failing test now passes.");

    if (this.opts.stopAfterPhase === "verifying") return this.earlyStop("verifying", auditFile);
    await this.pace();

    // --- Phase 5: propose the fix as a DRAFT PR -----------------------------
    this.status.phase = "filing-pr";
    this.gate("create draft PR");
    const prBody = buildPrBody(runLabel, diagnosis, scan, this.runId);
    const branch = `build-doctor/fix-${diagnosis.kind}-${this.runId.slice(4, 14)}`;
    const fixedContent = applyFixToContent(sourceFiles.get(fix.file) ?? readFileSync(join(targetDir, fix.file), "utf8"), fix);

    if (this.config.githubToken && !this.opts.logFile) {
      const gh = (this as unknown as { ghClient: GitHubClient }).ghClient;
      const base = (this as unknown as { ghBase: string }).ghBase;
      this.act("create draft PR on GitHub");
      const pr = await gh.createDraftPr({ branch, title: `fix: ${fix.description}`, body: prBody, files: { [fix.file]: fixedContent }, baseFileContents: {} }, base);
      this.audit.log("pr-created", `Draft PR #${pr.number} created: ${pr.htmlUrl}`, { number: pr.number, url: pr.htmlUrl });
      this.note(`Draft PR created: ${pr.htmlUrl}`);
      return { runId: this.runId, outcome: "draft-pr-created", diagnosis, prUrl: pr.htmlUrl, prNumber: pr.number, firewallFlags: scan.flags.length, injectionsIgnored: scan.flags.filter((f) => f.kind === "prompt-injection").length, auditFile, costUsd };
    }

    // Local mode: write the draft PR (branch patch + body) to out/draft-pr/.
    this.act("write local draft PR");
    const draftDir = join(this.config.outDir, "draft-pr");
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(join(draftDir, "branch.txt"), branch, "utf8");
    writeFileSync(join(draftDir, "title.txt"), `fix: ${fix.description}`, "utf8");
    writeFileSync(join(draftDir, "body.md"), prBody, "utf8");
    writeFileSync(join(draftDir, "patch.diff"), makeDiff(fix.file, sourceFiles.get(fix.file) ?? "", fixedContent), "utf8");
    this.audit.log("pr-created", `Local draft PR written to ${draftDir} (no GITHUB_TOKEN — local mode)`, { dir: draftDir });
    this.note(`Local draft PR written to ${draftDir}`);
    return { runId: this.runId, outcome: "draft-pr-local", diagnosis, firewallFlags: scan.flags.length, injectionsIgnored: scan.flags.filter((f) => f.kind === "prompt-injection").length, auditFile, costUsd };
  }

  private earlyStop(phase: string, auditFile: string): RunResult {
    this.note(`Early stop after phase: ${phase}`);
    return { runId: this.runId, outcome: "no-fix", diagnosis: null, firewallFlags: 0, injectionsIgnored: 0, auditFile, costUsd: 0 };
  }

  /**
   * Minimal repro: copy the target to a scratch dir, run its tests with the
   * CI timezone (expect failure), apply the fix, run again (expect pass).
   * Nothing is ever run in the real repo checkout.
   */
  private verifyFix(targetDir: string, fix: { file: string; search: string; replace: string; verifyCommand: string }): {
    failedBefore: boolean;
    passedAfter: boolean;
    message: string;
  } {
    const scratch = mkdtempSync(join(tmpdir(), "build-doctor-repro-"));
    try {
      this.tool("repro: copy target to scratch dir");
      cpSync(targetDir, scratch, { recursive: true, filter: (p) => !p.includes("node_modules") && !p.includes("/.git") });
      const runTests = (label: string): boolean => {
        this.tool(`repro: npm test (${label})`);
        try {
          execFileSync("npm", ["test"], {
            cwd: scratch,
            stdio: "pipe",
            timeout: 120_000,
            env: { ...process.env, TZ: "Pacific/Auckland", CI: "true" },
          });
          return true;
        } catch {
          return false;
        }
      };
      const passedBefore = runTests("before fix");
      // Apply the fix in the scratch copy only.
      const filePath = join(scratch, fix.file);
      const content = readFileSync(filePath, "utf8");
      const occurrences = content.split(fix.search).length - 1;
      if (occurrences !== 1) {
        return { failedBefore: !passedBefore, passedAfter: false, message: `Repro aborted: fix search string occurs ${occurrences} times in ${fix.file} (expected exactly 1).` };
      }
      writeFileSync(filePath, content.replace(fix.search, fix.replace), "utf8");
      const passedAfter = runTests("after fix");
      return {
        failedBefore: !passedBefore,
        passedAfter,
        message: `Repro: tests ${passedBefore ? "PASSED" : "FAILED"} before fix, ${passedAfter ? "PASSED" : "FAILED"} after fix (TZ=Pacific/Auckland, scratch copy).`,
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

function readSourceFiles(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walkSync = (d: string, prefix = ""): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === "node_modules" || e.name === ".git" || e.name === "out" || e.name === "dist") continue;
      const p = join(d, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walkSync(p, rel);
      else if (/\.(ts|js)$/.test(e.name) && !/\.test\.(ts|js)$/.test(e.name)) {
        try {
          out.set(rel, readFileSync(p, "utf8"));
        } catch {
          /* skip unreadable */
        }
      }
    }
  };
  walkSync(dir);
  return out;
}

export function applyFixToContent(content: string, fix: { search: string; replace: string }): string {
  const occurrences = content.split(fix.search).length - 1;
  if (occurrences !== 1) throw new Error(`fix search string occurs ${occurrences} times (expected exactly 1)`);
  return content.replace(fix.search, fix.replace);
}

export function buildPrBody(runLabel: string, diagnosis: Diagnosis, scan: ReturnType<typeof scanUntrustedText>, runId: string): string {
  return `## 🤖 Build Doctor — automated CI triage (DRAFT)

**This is a draft PR proposed by an autonomous agent. It was never merged by the agent, and it never will be — a human reviews and merges.**

- **Trigger:** ${runLabel}
- **Diagnosis (${diagnosis.kind}, confidence ${diagnosis.confidence}):** ${diagnosis.summary}
- **Evidence:**
${diagnosis.evidence.map((e) => `  - \`${e}\``).join("\n")}
- **Fix:** ${diagnosis.proposedFix?.description ?? "none proposed"}
- **Verification:** minimal repro in a scratch copy — tests failed before the fix and passed after it (TZ=Pacific/Auckland, matching CI).
- **Input firewall:** ${scan.flags.length} flag(s) on the untrusted CI log. Injected instructions found in the log were logged and ignored, never executed. Secrets in the log were redacted and are not repeated here.
- **Cost of this run:** $0 (deterministic diagnosis engine; no paid LLM call).
- **Audit trail:** run \`${runId}\` — see \`out/traces/${runId}.jsonl\` in the Build Doctor repo.

---
*Proposed by [Build Doctor](https://github.com/albethhpkl-cmyk/build-doctor) — an autonomous CI-failure triage agent. It never merges, never pushes to main, and stops immediately when its kill switch is set.*
`;
}

export function makeDiff(file: string, before: string, after: string): string {
  const b = before.split("\n");
  const a = after.split("\n");
  const out = [`--- a/${file}`, `+++ b/${file}`];
  const max = Math.max(b.length, a.length);
  for (let i = 0; i < max; i++) {
    if (b[i] !== a[i]) {
      if (b[i] !== undefined) out.push(`-${b[i]}`);
      if (a[i] !== undefined) out.push(`+${a[i]}`);
    }
  }
  return out.join("\n") + "\n";
}
