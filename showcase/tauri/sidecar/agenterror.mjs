// agenterror.mjs — the typed error every agent-provider adapter throws. The console protocol and the
// LAN API render `code` (never the stack); a missing binary or a capability the provider does not
// have is this error with a hint, so a missing agent is an answer, never a hang or a crash.

/** An error carrying a machine-readable code for the console/LAN contracts. */
export class ProviderError extends Error {
  /**
   * @param {string} code One of: provider_missing, unsupported, bad_request, provider_failed.
   * @param {string} message Human-readable, safe to show in the UI.
   * @param {string} [hint] Install/setup guidance the UI shows under the message.
   */
  constructor(code, message, hint = '') {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.hint = hint;
  }
}

/** Whether `error` is a ProviderError (the protocol's typed-error contract). */
export const isProviderError = (error) =>
  error instanceof ProviderError ||
  (error?.name === 'ProviderError' && typeof error.code === 'string');
