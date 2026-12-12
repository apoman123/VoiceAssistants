/** Desktop status payload summarization shared by the Status screen and tests. */

/** Summarized desktop status rows rendered by the Status screen.
 * @property version Desktop version string, when the payload reports one.
 * @property lastError Most recent desktop-side error string, when reported.
 */
export type DesktopStatusSummary = {
  version: string | null;
  lastError: string | null;
};

/** Pick the first string field from an unknown record.
 * @param record Candidate payload object.
 * @param keys Field names to try in order.
 * @returns First present string value, otherwise null.
 */
function firstString(
  record: Record<string, unknown>,
  keys: string[],
): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return null;
}

/** Summarize a `/api/status` payload into the rows the Status screen renders.
 * @param payload Parsed JSON from the desktop, possibly null or malformed.
 * @returns Version and last-error strings. The payload shape is not frozen
 *   yet, so common field spellings are accepted and missing values stay null.
 */
export function summarizeStatus(payload: unknown): DesktopStatusSummary {
  if (typeof payload !== "object" || payload === null)
    return { version: null, lastError: null };
  const record = payload as Record<string, unknown>;
  const desktop =
    typeof record.desktop === "object" && record.desktop !== null
      ? (record.desktop as Record<string, unknown>)
      : {};
  return {
    version:
      firstString(record, ["version", "desktopVersion"]) ??
      firstString(desktop, ["version"]),
    lastError:
      firstString(record, ["lastError", "last_error", "error"]) ??
      firstString(desktop, ["lastError", "last_error"]),
  };
}