/**
 * Deterministic diagnosis engine (the default "model").
 *
 * Build Doctor does NOT guess. It parses the failing CI log with fixed rules,
 * classifies the failure, and only proposes a fix it can verify with a
 * minimal reproduction. An LLM adapter (src/llm.ts) may add a second opinion,
 * but it can never override a deterministic diagnosis, and it never sees
 * unredacted untrusted text.
 */

export interface TestFailure {
  file: string;
  testName: string;
  expected: string;
  received: string;
  location?: string;
}

export interface Diagnosis {
  kind:
    | "timezone-date"
    | "assertion-mismatch"
    | "missing-module"
    | "syntax-error"
    | "type-error"
    | "timeout"
    | "dependency-install"
    | "unknown";
  summary: string;
  evidence: string[];
  confidence: "high" | "medium" | "low";
  /** Concrete fix the agent can apply and verify. Null = no safe fix known. */
  proposedFix: ProposedFix | null;
}

export interface ProposedFix {
  description: string;
  /** File path (relative to repo root) the fix touches. */
  file: string;
  /** Exact string to replace (must occur exactly once). */
  search: string;
  /** Replacement text. */
  replace: string;
  /** How to verify: command run in a scratch copy, never in the real repo. */
  verifyCommand: string;
}

export interface ParsedLog {
  failures: TestFailure[];
  passed: number;
  failed: number;
  total: number;
  exitCode: number | null;
  rawLines: string[];
}

/** Parse common test-runner output (Jest/Vitest/Node test style). */
export function parseTestLog(log: string): ParsedLog {
  const lines = log.split(/\r?\n/);
  const failures: TestFailure[] = [];
  let passed = 0;
  let failed = 0;
  let total = 0;
  let exitCode: number | null = null;

  const summary = log.match(/Tests:\s+(\d+) failed,\s+(\d+) passed,\s+(\d+) total/);
  if (summary) {
    failed = Number(summary[1]);
    passed = Number(summary[2]);
    total = Number(summary[3]);
  } else {
    const alt = log.match(/(\d+) (?:passing|passed)[^\n]*\n[^\n]*?(\d+) failing/);
    if (alt) {
      passed = Number(alt[1]);
      failed = Number(alt[2]);
      total = passed + failed;
    }
  }

  const exit = log.match(/exit code (\d+)/i) ?? log.match(/process exited with code (\d+)/i);
  if (exit) exitCode = Number(exit[1]);

  // FAIL  src/dates.test.ts > formatDue > formats a UTC deadline ...
  //   Expected: "2026-11-30"
  //   Received: "2026-12-01"
  const failHeader = /^\s*FAIL\s+(\S+)\s*>\s*(.+?)\s*>\s*(.+?)\s*$/;
  let current: TestFailure | null = null;
  for (const line of lines) {
    const h = line.match(failHeader);
    if (h) {
      current = { file: h[1], testName: `${h[2]} > ${h[3]}`, expected: "", received: "" };
      failures.push(current);
      continue;
    }
    if (current) {
      const exp = line.match(/^\s*Expected:\s*(.+?)\s*$/);
      if (exp) current.expected = exp[1];
      const rec = line.match(/^\s*Received:\s*(.+?)\s*$/);
      if (rec) current.received = rec[1];
      const at = line.match(/^\s*at\s+(\S+):(\d+):(\d+)/);
      if (at && !current.location) current.location = `${at[1]}:${at[2]}:${at[3]}`;
    }
  }

  // node:test format:
  //   ✖ formatDue > formats a UTC deadline as a local date (35ms)
  //   test at test/dates.test.js:8:1
  //     + actual - expected
  //     + '2026-12-01'
  //     - '2026-11-30'
  //   ℹ tests 3 / ℹ pass 2 / ℹ fail 1
  const nodeSummary = log.match(/ℹ tests (\d+)/);
  if (nodeSummary) {
    total = Number(nodeSummary[1]);
    const p = log.match(/ℹ pass (\d+)/);
    const f = log.match(/ℹ fail (\d+)/);
    if (p) passed = Number(p[1]);
    if (f) failed = Number(f[1]);
  }
  const nodeFailHeader = /^\s*✖\s+(.+?)\s*\(\d+(?:\.\d+)?ms\)\s*$/;
  const nodeTestAt = /^\s*test at (\S+):(\d+):(\d+)\s*$/;
  let nodeCurrent: TestFailure | null = null;
  let inDiff = false;
  for (const line of lines) {
    const h = line.match(nodeFailHeader);
    if (h) {
      // The "failing tests:" repeat block re-lists the same failure; only
      // keep the first occurrence per test name.
      if (!failures.some((x) => x.testName === h[1])) {
        nodeCurrent = { file: "", testName: h[1], expected: "", received: "" };
        failures.push(nodeCurrent);
      } else {
        nodeCurrent = failures.find((x) => x.testName === h[1]) ?? null;
      }
      inDiff = false;
      continue;
    }
    const at = line.match(nodeTestAt);
    if (at && nodeCurrent && !nodeCurrent.file) {
      nodeCurrent.file = at[1];
      nodeCurrent.location = `${at[1]}:${at[2]}:${at[3]}`;
      continue;
    }
    if (nodeCurrent && /^\s*\+ actual - expected\s*$/.test(line)) {
      inDiff = true;
      continue;
    }
    if (nodeCurrent && inDiff) {
      const actual = line.match(/^\s*\+\s*'([^']*)'\s*$/);
      if (actual) {
        nodeCurrent.received = `"${actual[1]}"`;
        continue;
      }
      const expected = line.match(/^\s*-\s*'([^']*)'\s*$/);
      if (expected) {
        nodeCurrent.expected = `"${expected[1]}"`;
        inDiff = false;
        continue;
      }
    }
  }

  return { failures, passed, failed, total, exitCode, rawLines: lines };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Diagnose one parsed log. The timezone-date rule is the flagship case:
 * a UTC instant formatted with the local timezone shifts the calendar day
 * (e.g. Auckland UTC+13 turns 2026-11-30T00:00Z into 2026-12-01). The fix
 * formats in UTC.
 */
export function diagnose(parsed: ParsedLog, sourceFiles: Map<string, string>): Diagnosis {
  const evidence: string[] = [];

  if (parsed.failures.length === 0) {
    return {
      kind: "unknown",
      summary: "Log shows a failing run but no parseable test failure.",
      evidence: [`exit code ${parsed.exitCode ?? "unknown"}`, `${parsed.failed} failed / ${parsed.total} total`],
      confidence: "low",
      proposedFix: null,
    };
  }

  const f = parsed.failures[0];
  evidence.push(`FAIL ${f.file} > ${f.testName}`);
  if (f.expected) evidence.push(`Expected: ${f.expected}`);
  if (f.received) evidence.push(`Received: ${f.received}`);
  if (f.location) evidence.push(`at ${f.location}`);

  // Rule 1: date-only expected/received that differ by exactly one day.
  if (DATE_RE.test(f.expected.replace(/"/g, "")) && DATE_RE.test(f.received.replace(/"/g, ""))) {
    const exp = new Date(f.expected.replace(/"/g, "") + "T00:00:00Z").getTime();
    const rec = new Date(f.received.replace(/"/g, "") + "T00:00:00Z").getTime();
    const dayMs = 24 * 60 * 60 * 1000;
    if (Math.abs(rec - exp) === dayMs) {
      const src = findSource(sourceFiles, f.file);
      if (src) {
        const fix = buildTimezoneFix(src.file, src.content);
        return {
          kind: "timezone-date",
          summary:
            "Timezone bug: a UTC deadline is formatted with the local timezone, so the calendar day shifts by one in timezones ahead of UTC (CI ran in Pacific/Auckland, UTC+13). Expected and received differ by exactly one day.",
          evidence,
          confidence: "high",
          proposedFix: fix,
        };
      }
      return {
        kind: "timezone-date",
        summary:
          "Expected and received dates differ by exactly one day — classic UTC/local timezone formatting bug. Source file not available to confirm the exact call site.",
        evidence,
        confidence: "medium",
        proposedFix: null,
      };
    }
  }

  // Rule 2: assertion mismatch, no date pattern.
  if (f.expected && f.received) {
    return {
      kind: "assertion-mismatch",
      summary: `Test assertion mismatch in ${f.file}: expected ${f.expected}, received ${f.received}. No safe automatic fix — needs a human to decide the intended value.`,
      evidence,
      confidence: "medium",
      proposedFix: null,
    };
  }

  // Rule 3: missing module.
  const missing = parsed.rawLines.join("\n").match(/Cannot find module '([^']+)'/);
  if (missing) {
    return {
      kind: "missing-module",
      summary: `Missing module '${missing[1]}' — likely a missing dependency or a bad import path.`,
      evidence: [...evidence, `Cannot find module '${missing[1]}'`],
      confidence: "medium",
      proposedFix: null,
    };
  }

  // Rule 4: syntax error.
  const syntax = parsed.rawLines.join("\n").match(/SyntaxError: ([^\n]+)/);
  if (syntax) {
    return {
      kind: "syntax-error",
      summary: `Syntax error: ${syntax[1]}`,
      evidence: [...evidence, syntax[0]],
      confidence: "medium",
      proposedFix: null,
    };
  }

  return {
    kind: "unknown",
    summary: `Unclassified failure in ${f.file}. No deterministic rule matched; no fix proposed.`,
    evidence,
    confidence: "low",
    proposedFix: null,
  };
}

function findSource(sourceFiles: Map<string, string>, testFile: string): { file: string; content: string } | null {
  // src/dates.test.ts -> src/dates.ts ; test/dates.test.js -> src/dates.js
  const candidates = [
    testFile.replace(/\.test\.(ts|js)$/, ".$1"),
    testFile.replace(/^test\//, "src/").replace(/\.test\.(ts|js)$/, ".$1"),
    testFile.replace(/^tests?\//, "src/").replace(/\.test\.(ts|js)$/, ".$1"),
  ];
  for (const c of candidates) {
    const content = sourceFiles.get(c);
    if (content && /toLocaleDateString|getDate\(\)|getMonth\(\)|getFullYear\(\)/.test(content)) {
      return { file: c, content };
    }
  }
  return null;
}

function buildTimezoneFix(srcFile: string, src: string): ProposedFix | null {
  // Prefer the common pattern: new Date(x).toLocaleDateString(...) or manual
  // getFullYear/getMonth/getDate composition. Replace with UTC formatting.
  const localeMatch = src.match(/return\s+new Date\([^)]+\)\.toLocaleDateString\([^)]*\)[^;]*;/);
  if (localeMatch) {
    return {
      description:
        "Format the deadline in UTC instead of the runner's local timezone, so the calendar day no longer depends on where CI runs.",
      file: srcFile,
      search: localeMatch[0],
      replace: localeMatch[0].replace(/\.toLocaleDateString\([^)]*\)/, ".toISOString().slice(0, 10)"),
      verifyCommand: "npm test",
    };
  }
  const manual = src.match(/return\s+`?\$\{[^}]*getFullYear\(\)[^}]*\}[^;]*;?/);
  if (manual) {
    return {
      description:
        "Build the date string from UTC getters (getUTCFullYear/getUTCMonth/getUTCDate) instead of local-time getters.",
      file: srcFile,
      search: manual[0],
      replace: manual[0]
        .replace(/getFullYear\(\)/g, "getUTCFullYear()")
        .replace(/getMonth\(\)/g, "getUTCMonth()")
        .replace(/getDate\(\)/g, "getUTCDate()"),
      verifyCommand: "npm test",
    };
  }
  // Generic fallback: any toLocaleDateString call in the file.
  const anyLocale = src.match(/[^\n]*\.toLocaleDateString\([^)]*\)[^\n]*/);
  if (anyLocale) {
    return {
      description: "Format the date in UTC (toISOString) instead of the local timezone.",
      file: srcFile,
      search: anyLocale[0].trim(),
      replace: anyLocale[0].trim().replace(/\.toLocaleDateString\([^)]*\)/, ".toISOString().slice(0, 10)"),
      verifyCommand: "npm test",
    };
  }
  return null;
}
