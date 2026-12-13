// Phone notifications: a wrapped Notification with the enable flag persisted in storage. The
// wrapper never requests permission by itself — the caller decides when (the header toggle does).
// Everything is best effort: a browser without the Notification API simply reports unsupported.

/**
 * Whether this browser can show notifications.
 *
 * Args:
 *   win: the global object to probe (window in the app, a fake in tests).
 *
 * Returns: true when a Notification constructor exists.
 */
export function hasNotifications(win) {
  return typeof win?.Notification === 'function';
}

/**
 * The notifier: enabled() reads the persisted flag, setEnabled(v) writes it (best effort),
 * requestPermission() asks the browser once, and notify(title, body) shows a notification only
 * when the flag is on and permission is granted.
 *
 * Args:
 *   Notification: the browser's Notification constructor (injected; may be undefined).
 *   storage: the persistence object (sessionStorage in the app; a fake map in tests).
 *   key: the storage key for the flag (default 'hermes.notify.enabled').
 *
 * Returns: { supported, enabled(), setEnabled(on), permission(), requestPermission(), notify() }.
 */
export function createNotifier({ Notification, storage, key = 'hermes.notify.enabled' }) {
  const supported = typeof Notification === 'function';
  const read = () => {
    try {
      return storage?.getItem(key) === 'on';
    } catch {
      return false;
    }
  };
  return {
    supported,
    /** Whether notifications will fire: supported, flag on. Permission is checked at notify(). */
    enabled: () => supported && read(),
    /** Persists the flag; a storage failure leaves the in-memory state untouched. */
    setEnabled(on) {
      try {
        storage?.setItem(key, on ? 'on' : 'off');
      } catch {
        // Storage unavailable: the flag simply won't persist.
      }
    },
    /** The current permission state ('granted' | 'denied' | 'default'), or 'denied' if unsupported. */
    permission: () => (supported ? Notification.permission : 'denied'),
    /** Asks the browser for permission once; resolves to the resulting permission state. */
    async requestPermission() {
      if (!supported) return 'denied';
      try {
        return await Notification.requestPermission();
      } catch {
        return Notification.permission;
      }
    },
    /**
     * Shows one notification when enabled and permitted.
     *
     * Args:
     *   title: the notification title.
     *   body: the notification body (already excerpted by the caller).
     *   opts: extra Notification options (tag, etc.).
     *
     * Returns: true when a Notification was constructed.
     */
    notify(title, body, opts) {
      if (!this.enabled()) return false;
      if (Notification.permission !== 'granted') return false;
      try {
        new Notification(title, { body, ...opts });
        return true;
      } catch {
        return false;
      }
    },
  };
}
