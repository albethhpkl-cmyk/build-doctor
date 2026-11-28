/**
 * Kill switch — checked before EVERY action the agent takes.
 *
 * Set it either way:
 *  - a file named STOP in the working directory (or $BUILD_DOCTOR_STOP_FILE), or
 *  - the environment variable BUILD_DOCTOR_STOP=1
 *
 * When set, the agent halts mid-run, writes a clean audit entry, and exits
 * without taking any further action. The check is synchronous and cheap, so
 * it runs before every tool call, every file write and every API call.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

export function killSwitchActive(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.BUILD_DOCTOR_STOP === "1" || env.BUILD_DOCTOR_STOP === "true") return true;
  const stopFile = env.BUILD_DOCTOR_STOP_FILE ?? join(cwd, "STOP");
  return existsSync(stopFile);
}

export function killSwitchSource(cwd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.BUILD_DOCTOR_STOP === "1" || env.BUILD_DOCTOR_STOP === "true") return "env BUILD_DOCTOR_STOP=1";
  const stopFile = env.BUILD_DOCTOR_STOP_FILE ?? join(cwd, "STOP");
  if (existsSync(stopFile)) return `STOP file: ${stopFile}`;
  return null;
}
