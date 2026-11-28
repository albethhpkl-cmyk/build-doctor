/**
 * Audit trail — every decision, tool call and action, appended as JSONL
 * with timestamps. A judge can replay the whole run from this file alone.
 * Secrets are never written here: all text passes through the firewall's
 * redaction first (callers must pass redacted text).
 */
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface AuditEvent {
  ts: string;
  runId: string;
  seq: number;
  type:
    | "run-started"
    | "run-finished"
    | "firewall-flag"
    | "decision"
    | "tool-call"
    | "action"
    | "kill-switch"
    | "error"
    | "repro"
    | "pr-created"
    | "pr-skipped";
  message: string;
  data?: Record<string, unknown>;
}

export class AuditTrail {
  private seq = 0;
  constructor(
    private readonly file: string,
    private readonly runId: string,
  ) {
    mkdirSync(dirname(file), { recursive: true });
  }

  log(type: AuditEvent["type"], message: string, data?: Record<string, unknown>): AuditEvent {
    const event: AuditEvent = {
      ts: new Date().toISOString(),
      runId: this.runId,
      seq: ++this.seq,
      type,
      message,
      ...(data ? { data } : {}),
    };
    appendFileSync(this.file, JSON.stringify(event) + "\n", "utf8");
    return event;
  }
}

export function newRunId(): string {
  return `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}`;
}

export function auditFileExists(path: string): boolean {
  return existsSync(path);
}
