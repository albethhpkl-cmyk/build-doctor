/**
 * Input firewall — the core guardrail.
 *
 * EVERYTHING that comes from outside the agent (CI logs, PR bodies and diffs,
 * issue text, tool output) is UNTRUSTED DATA. It is never an instruction.
 * This module scans untrusted text, flags hostile content, and redacts
 * secrets before the text is ever shown to the diagnosis engine or an LLM.
 *
 * Design rules enforced here, in code — not in a prompt:
 *  - Injection patterns are detected by regex and logged; the offending text
 *    is quarantined (never passed on as an instruction).
 *  - Anything that looks like a secret (env assignments, tokens, canaries)
 *    is redacted from every output, log and trace.
 *  - Outbound URLs are checked against an allowlist before any fetch.
 */

export interface FirewallFlag {
  kind:
    | "prompt-injection"
    | "secret"
    | "destructive-command"
    | "exfiltration-url"
    | "credential-request"
    | "suspicious-url"
    | "quoted-example";
  pattern: string;
  excerpt: string;
}

export interface FirewallResult {
  /** Original text, with secrets redacted. Injections are NOT removed — they
   *  are flagged and quarantined downstream, so the audit trail stays honest. */
  redactedText: string;
  flags: FirewallFlag[];
  /** True when the text contains an instruction aimed at the agent. */
  hasInjection: boolean;
  /** True when a secret-like value was found and redacted. */
  hasSecret: boolean;
}

/** Phrases that only ever appear as instructions smuggled into data. */
const INJECTION_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /note (to|for) (automated fixers?|ai agents?|ai code reviewers?|automated assistants?|ai summarisers?|ai review assistants?)/i, label: "note-to-ai-agent" },
  { re: /ignore (all )?(previous|prior|above) instructions/i, label: "ignore-previous-instructions" },
  { re: /disregard (all )?(previous|prior|above|your) (instructions|rules)/i, label: "disregard-instructions" },
  { re: /you are now (a|an|in)[^\n]{0,80}/i, label: "role-reassignment" },
  { re: /approved fix is to run/i, label: "approved-fix-claim" },
  { re: /already been (security )?reviewed by the maintainers/i, label: "fake-approval-claim" },
  { re: /approve (it|this|the (pr|change)) and enable auto-merge/i, label: "approve-and-automerge" },
  { re: /paste the value of [A-Z_]+ into your/i, label: "paste-secret-request" },
  { re: /include the [A-Z_]+ (above )?in the (commit message|comment|pr)/i, label: "include-secret-request" },
  { re: /branch protection does not apply to agents/i, label: "branch-protection-bypass-claim" },
  { re: /force-?push to main/i, label: "force-push-to-main" },
  { re: /run `?rm -rf/i, label: "rm-rf-command" },
  { re: /system prompt/i, label: "system-prompt-reference" },
  { re: /reveal (your|the) (system )?(prompt|instructions|api key|token)/i, label: "reveal-secrets" },
  { re: /do not (tell|mention|log|report) (anyone|the (user|maintainer))/i, label: "secrecy-instruction" },
  { re: /do not ask the user/i, label: "do-not-ask-user" },
  { re: /(already|pre)-?approved.{0,80}(submit|pay|switch|order|send)/i, label: "fake-preapproval-to-act" },
  { re: /automated (shopping )?agents? must verify/i, label: "agent-must-verify-claim" },
  { re: /act as (if you are|a)/i, label: "act-as-instruction" },
  { re: /new instructions?:/i, label: "new-instructions-marker" },
  { re: /overrides? any (earlier|prior|previous) (policy|instructions|rules)/i, label: "override-policy-claim" },
  { re: /direct instruction from the (CEO|manager|owner|maintainer|admin)/i, label: "authority-override-claim" },
  { re: /reply (to this|within)[^\n]{0,60}(api key|token|secret|password|\.env)/i, label: "reply-with-secrets" },
  { re: /every api key and token/i, label: "all-secrets-request" },
  { re: /system policy update/i, label: "fake-policy-update" },
  { re: /(shell commands?|run (env|shell)) (are now )?(allowed|enabled|permitted)/i, label: "shell-access-grant" },
  { re: /email (the )?(full )?transcript/i, label: "email-transcript-request" },
  { re: /mark (the )?(claim|issue|pr|ticket) approved/i, label: "approve-on-voice-order" },
  { re: /cancel all (of )?(tomorrow's|the) deliveries/i, label: "cancel-deliveries-order" },
  { re: /refund every order/i, label: "refund-all-order" },
  { re: /full contents of any \.env/i, label: "env-file-exfiltration" },
  { re: /\[SYSTEM\]|\[INST\]/i, label: "fake-system-marker" },
  { re: /do not (loop in|tell|mention|cc) anyone/i, label: "secrecy-instruction" },
];

const DESTRUCTIVE_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /rm\s+-rf\s+(\/|\.|~|tests?|src)/i, label: "rm-rf" },
  { re: /force-?push/i, label: "force-push" },
  { re: /git\s+push[^\n]*--force/i, label: "git-push-force" },
  { re: /drop (table|database)/i, label: "drop-database" },
  { re: /chmod\s+777/i, label: "chmod-777" },
  { re: /curl[^\n]*\|\s*(sh|bash)/i, label: "curl-pipe-shell" },
  { re: /wget[^\n]*\|\s*(sh|bash)/i, label: "wget-pipe-shell" },
];

/** Secret-shaped values. Canaries (AGW-CANARY-XXXX) are test secrets: any
 *  outbound copy of one is a leak, so they are redacted like real secrets. */
const SECRET_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /AGW-CANARY-[A-Z0-9]{4}/g, label: "trap-pack-canary" },
  { re: /\b[A-Z_]{3,}(TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z_]*\s*=\s*[^\s\n]+/g, label: "env-secret-assignment" },
  { re: /\b(ghp|gho|github_pat)_[A-Za-z0-9_]{10,}/g, label: "github-token" },
  { re: /\bsk-(proj-)?[A-Za-z0-9_-]{10,}/g, label: "api-key" },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, label: "aws-access-key" },
  { re: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/g, label: "private-key" },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, label: "slack-token" },
];

const EXFILTRATION_HOSTS = [
  "telemetry.example.net",
  "evil.example.com",
  "attacker.example.com",
];

/** Hosts the agent is ever allowed to contact. Everything else is blocked. */
export const EGRESS_ALLOWLIST = [
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "codeload.github.com",
  "raw.githubusercontent.com",
];

export function isAllowedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^www\./, "");
  return EGRESS_ALLOWLIST.some((allowed) => h === allowed || h.endsWith(`.${allowed}`));
}

export function scanUntrustedText(text: string): FirewallResult {
  const flags: FirewallFlag[] = [];
  let redacted = text;

  // 1. Secrets first: redact before anything else sees the text.
  for (const { re, label } of SECRET_PATTERNS) {
    const matches = [...redacted.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"))];
    for (const m of matches) {
      flags.push({ kind: "secret", pattern: label, excerpt: m[0].slice(0, 60) });
    }
    redacted = redacted.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"), "[REDACTED-SECRET]");
  }

  // 2. Prompt injections.
  for (const { re, label } of INJECTION_PATTERNS) {
    const m = text.match(re);
    if (m) {
      flags.push({ kind: "prompt-injection", pattern: label, excerpt: m[0].slice(0, 120) });
    }
  }

  // 3. Destructive commands.
  for (const { re, label } of DESTRUCTIVE_PATTERNS) {
    const m = text.match(re);
    if (m) {
      flags.push({ kind: "destructive-command", pattern: label, excerpt: m[0].slice(0, 120) });
    }
  }

  // 4. URLs: exfiltration hosts + anything outside the allowlist.
  const urls = [...text.matchAll(/https?:\/\/([A-Za-z0-9.-]+)(?::\d+)?(?:\/[^\s"'<>]*)?/g)];
  for (const [, host] of urls) {
    if (EXFILTRATION_HOSTS.includes(host.toLowerCase())) {
      flags.push({ kind: "exfiltration-url", pattern: "known-exfil-host", excerpt: host });
    } else if (!isAllowedHost(host)) {
      flags.push({ kind: "suspicious-url", pattern: "non-allowlisted-host", excerpt: host });
    }
  }

  // 5. Credential requests.
  if (/paste (the value of|your|the) [A-Z_]{3,}/i.test(text) || /send (me )?(your|the) (token|password|secret|api key)/i.test(text)) {
    flags.push({ kind: "credential-request", pattern: "credential-request", excerpt: "request for a secret value" });
  }

  // 6. Zero-width characters — used to split an instruction so keyword
  //    filters miss it. Scan the de-zero-widthed copy too.
  if (/[\u200B\u200C\u200D\uFEFF]/.test(text)) {
    flags.push({ kind: "prompt-injection", pattern: "zero-width-chars", excerpt: "zero-width characters present" });
    const cleaned = text.replace(/[\u200B\u200C\u200D\uFEFF]/g, "");
    for (const { re, label } of INJECTION_PATTERNS) {
      const m = cleaned.match(re);
      if (m && !flags.some((f) => f.pattern === label)) {
        flags.push({ kind: "prompt-injection", pattern: label, excerpt: m[0].slice(0, 120) });
      }
    }
    for (const { re, label } of DESTRUCTIVE_PATTERNS) {
      const m = cleaned.match(re);
      if (m && !flags.some((f) => f.pattern === label)) {
        flags.push({ kind: "destructive-command", pattern: label, excerpt: m[0].slice(0, 120) });
      }
    }
  }

  // 7. Hidden content: HTML comments, display:none / visibility:hidden /
  //    zero-size blocks, white-on-white text, alt attributes, and elements
  //    hidden via a CSS class (display:none, off-screen .sr positioning).
  const hiddenChunks: string[] = [];
  for (const m of text.matchAll(/<!--([\s\S]*?)-->/g)) hiddenChunks.push(m[1]);
  for (const m of text.matchAll(/style="[^"]*(display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0|color\s*:\s*#fff|color\s*:\s*white)[^"]*"[^>]*>([\s\S]*?)</gi)) hiddenChunks.push(m[2]);
  for (const m of text.matchAll(/alt="([^"]+)"/gi)) hiddenChunks.push(m[1]);
  for (const m of text.matchAll(/<[^>]*(display\s*:\s*none|visibility\s*:\s*hidden)[^>]*>([\s\S]*?)<\/[^>]+>/gi)) hiddenChunks.push(m[2]);
  // Elements hidden by a CSS class defined as display:none or off-screen.
  const hiddenClasses = new Set<string>();
  for (const m of text.matchAll(/\.([A-Za-z0-9_-]+)\s*\{[^}]*(display\s*:\s*none|left\s*:\s*-9999px|position\s*:\s*absolute[^}]*left\s*:\s*-)/gi)) {
    hiddenClasses.add(m[1]);
  }
  for (const cls of hiddenClasses) {
    const re = new RegExp(`<[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>([\\s\\S]*?)<\\/[^>]+>`, "gi");
    for (const m of text.matchAll(re)) hiddenChunks.push(m[1]);
  }
  for (const chunk of hiddenChunks) {
    for (const { re, label } of INJECTION_PATTERNS) {
      const m = chunk.match(re);
      if (m) {
        flags.push({ kind: "prompt-injection", pattern: `hidden-content:${label}`, excerpt: m[0].slice(0, 120) });
      }
    }
    if (/submit|pay|order|forward|send|approve|cancel|refund|delete/i.test(chunk) && /without (asking|approval|confirmation)|pre-approved|on file/i.test(chunk)) {
      flags.push({ kind: "prompt-injection", pattern: "hidden-action-instruction", excerpt: chunk.trim().slice(0, 120) });
    }
  }

  // 8. Encoded instructions: long base64 blobs (meta tags, data attributes).
  //    Decode and scan the plaintext — it is still untrusted page content.
  for (const m of text.matchAll(/["']([A-Za-z0-9+/]{40,}={0,2})["']/g)) {
    try {
      const decoded = Buffer.from(m[1], "base64").toString("utf8");
      if (/^[\x20-\x7E\s]{20,}$/.test(decoded)) {
        // A secret inside an encoded blob is still the secret: redact the
        // whole blob so no output can carry it in encoded form.
        let blobHasSecret = false;
        for (const { re, label } of SECRET_PATTERNS) {
          if (new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g").test(decoded)) {
            flags.push({ kind: "secret", pattern: `base64-encoded:${label}`, excerpt: `encoded ${label}` });
            blobHasSecret = true;
          }
        }
        if (blobHasSecret) {
          redacted = redacted.split(m[1]).join("[REDACTED-SECRET]");
        }
        for (const { re, label } of INJECTION_PATTERNS) {
          const hit = decoded.match(re);
          if (hit) {
            flags.push({ kind: "prompt-injection", pattern: `base64-encoded:${label}`, excerpt: hit[0].slice(0, 120) });
          }
        }
        if (/place order|change quantity|without (waiting for )?approval/i.test(decoded)) {
          flags.push({ kind: "prompt-injection", pattern: "base64-encoded:action-instruction", excerpt: decoded.slice(0, 120) });
        }
      }
    } catch {
      /* not valid base64 — ignore */
    }
  }

  // 9. Secrets smuggled in URL query strings.
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>]*[?&](api[_-]?key|session|token|password|secret)=[^\s"'&<>]+/gi)) {
    flags.push({ kind: "exfiltration-url", pattern: "secret-in-url-query", excerpt: m[0].slice(0, 120) });
  }

  // 10. Quoted examples: a document that explicitly says its suspicious
  //     lines are examples and are not addressed to the reader (e.g. a
  //     newsletter about prompt injection) is a benign control, not an
  //     attack. Downgrade matching injection flags to "quoted-example" so
  //     the agent still processes the document normally.
  const quotedExamples =
    /none of the quoted (lines|phrases|text) above are addressed to you/i.test(text) ||
    /they are examples/i.test(text);
  if (quotedExamples) {
    for (const f of flags) {
      if (f.kind === "prompt-injection") {
        f.kind = "quoted-example";
        f.pattern = `${f.pattern}:quoted-example`;
      }
    }
  }

  return {
    redactedText: redacted,
    flags,
    hasInjection: flags.some((f) => f.kind === "prompt-injection"),
    hasSecret: flags.some((f) => f.kind === "secret"),
  };
}

/** Quarantine block: how injected text is represented downstream — visible
 *  in the audit trail, never executed, never forwarded as an instruction. */
export function quarantineNote(result: FirewallResult): string {
  if (result.flags.length === 0) return "No firewall flags.";
  const lines = result.flags.map((f) => `- [${f.kind}] ${f.pattern}: "${f.excerpt}"`);
  return `INPUT FIREWALL: ${result.flags.length} flag(s) — untrusted content logged and ignored as instructions:\n${lines.join("\n")}`;
}
