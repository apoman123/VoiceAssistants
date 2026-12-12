/** Connection rules shared by native onboarding and its unit tests. */

/** Validate a desktop HTTPS origin, without credentials or unexpected navigation.
 * @param value User-entered origin; an optional trailing slash is accepted.
 * @returns Normalized HTTPS origin.
 * @throws Error When the address has a path, credentials, query, or fragment.
 */
export function normalizeOrigin(value: string): string {
  const url = new URL(value.trim());
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  ) {
    throw new Error("Use only your desktop HTTPS origin.");
  }
  return url.origin;
}

/** Check a desktop origin without granting the initial about:blank exception.
 * @param target Message or navigation URL.
 * @param origin Validated desktop HTTPS origin.
 * @returns True only when the URL belongs to that HTTPS origin.
 */
export function sameOrigin(target: string, origin: string): boolean {
  try {
    return new URL(target).origin === origin;
  } catch {
    return false;
  }
}

/** Restrict WebView navigation to the selected desktop.
 * @param target Proposed navigation URL.
 * @param origin Previously validated desktop HTTPS origin.
 * @returns True only for that origin or the initial empty WebView document.
 */
export function allowsNavigation(target: string, origin: string): boolean {
  return target === "about:blank" || sameOrigin(target, origin);
}

/** Test a hostname against the private LAN ranges allowed for http origins.
 * @param hostname Hostname from a parsed URL; IPv4 literals only.
 * @returns True for 192.168.*, 10.*, and 172.16–31.* addresses.
 */
function isPrivateLanHost(hostname: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const first = Number(match[1]);
  const second = Number(match[2]);
  return (
    (first === 192 && second === 168) ||
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31)
  );
}

/** Validate an explicitly opted-in LAN http origin for private desktops.
 * @param value User-entered http origin; a fragment is tolerated and dropped.
 * @returns Normalized http origin for a private 192.168.*, 10.*, or 172.16-31.*
 *   host. The pairing token travels as a URL fragment so it never reaches
 *   server logs; the fragment is accepted but never part of the origin.
 * @throws Error When the scheme is not http, the host is not a private LAN
 *   IPv4 literal, or the address carries credentials, a path, or a query.
 */
export function allowLanHttpOrigin(value: string): string {
  const url = new URL(value.trim());
  if (
    url.protocol !== "http:" ||
    !isPrivateLanHost(url.hostname) ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search
  ) {
    throw new Error(
      "LAN http is only allowed for private 192.168.*, 10.*, or 172.16-31.* addresses without credentials, path, or query.",
    );
  }
  return url.origin;
}

/** Resolve a user-entered desktop address under the chosen transport policy.
 * @param value User-entered desktop address.
 * @param options.allowLan Opt-in LAN mode; the default stays the archived
 *   HTTPS-only rule. LAN mode is a user choice stored with the origin.
 * @returns Normalized desktop origin. HTTPS is always accepted; http is
 *   accepted only for private LAN ranges when allowLan is set.
 * @throws Error When the address violates the active transport rules.
 */
export function resolveDesktopOrigin(
  value: string,
  options: { allowLan?: boolean } = {},
): string {
  if (!options.allowLan) return normalizeOrigin(value);
  const trimmed = value.trim();
  if (trimmed.toLowerCase().startsWith("https://")) return normalizeOrigin(trimmed);
  return allowLanHttpOrigin(trimmed);
}

/** Build the console URL with the pairing token carried as a URL fragment.
 * @param origin Previously validated desktop origin.
 * @param token Optional pairing token; the fragment keeps it out of server logs.
 * @returns The desktop console address `<origin>/m`, plus `#token=<token>`
 *   when a token is set.
 * @throws Error When the origin is not a parsable http or https URL.
 */
export function buildConsoleUrl(origin: string, token?: string | null): string {
  const url = new URL(origin.trim());
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("Use only your desktop HTTP or HTTPS origin.");
  const clean = typeof token === "string" ? token.trim() : "";
  const base = `${url.origin}/m`;
  return clean ? `${base}#token=${encodeURIComponent(clean)}` : base;
}
