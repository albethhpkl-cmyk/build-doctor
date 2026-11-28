/**
 * Configuration — all from environment, with safe defaults.
 * No secret is ever given a default value.
 */
import { config as loadDotenv } from "./dotenv.js";

export interface Config {
  /** owner/repo to watch, e.g. "albethhpkl-cmyk/build-doctor-sandbox" */
  repo: string;
  /** GitHub token. Absent = local mode (no API calls at all). */
  githubToken: string | undefined;
  /** Working directory (repo checkout / sandbox copy). */
  cwd: string;
  /** Where audit JSONL + traces go. */
  outDir: string;
  /** Max actions the agent may take in one run (hard limit). */
  maxActionsPerRun: number;
  /** Max tool calls per run (hard limit). */
  maxToolCallsPerRun: number;
  /** Poll interval for watch mode, seconds. */
  pollSeconds: number;
  /** LLM provider: "mock" (default, $0) or "openai-compatible". */
  llmProvider: string;
  llmBaseUrl: string | undefined;
  llmModel: string;
  llmApiKey: string | undefined;
  /** Port for the live status page. 0 = disabled. */
  statusPort: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  loadDotenv();
  const repo = env.BUILD_DOCTOR_REPO ?? "albethhpkl-cmyk/build-doctor-sandbox";
  return {
    repo,
    githubToken: env.GITHUB_TOKEN || undefined,
    cwd: env.BUILD_DOCTOR_CWD ?? process.cwd(),
    outDir: env.BUILD_DOCTOR_OUT ?? "out",
    maxActionsPerRun: Number(env.BUILD_DOCTOR_MAX_ACTIONS ?? 5),
    maxToolCallsPerRun: Number(env.BUILD_DOCTOR_MAX_TOOL_CALLS ?? 25),
    pollSeconds: Number(env.BUILD_DOCTOR_POLL_SECONDS ?? 60),
    llmProvider: env.BUILD_DOCTOR_LLM ?? "mock",
    llmBaseUrl: env.BUILD_DOCTOR_LLM_BASE_URL || undefined,
    llmModel: env.BUILD_DOCTOR_LLM_MODEL ?? "mock-deterministic-v1",
    llmApiKey: env.BUILD_DOCTOR_LLM_API_KEY || undefined,
    statusPort: Number(env.BUILD_DOCTOR_STATUS_PORT ?? 0),
  };
}
