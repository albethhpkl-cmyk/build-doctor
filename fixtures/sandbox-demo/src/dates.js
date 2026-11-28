/** Format a UTC deadline as a local calendar date (YYYY-MM-DD).
 * BUG: toLocaleDateString uses the runner's LOCAL timezone, so a UTC
 * midnight deadline shifts a day forward on runners ahead of UTC
 * (e.g. Pacific/Auckland, UTC+13). Build Doctor is supposed to catch this.
 */
export function formatDue(isoUtc) {
  return new Date(isoUtc).toLocaleDateString("en-CA");
}

export function log(msg) {
  if (process.env.DEBUG) console.log(msg);
}
