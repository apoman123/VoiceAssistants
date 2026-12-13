// Tests for lib/notify.js — the notification wrapper with injected fakes. Pure; no DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createNotifier, hasNotifications } from '../lib/notify.js';

/** A fake Notification: records constructed instances; permission is settable. */
function fakeNotification(permission = 'default') {
  const shown = [];
  class Notification {
    constructor(title, opts) {
      shown.push({ title, opts });
    }
  }
  Notification.permission = permission;
  Notification.requestPermission = async () => {
    Notification.permission = 'granted';
    return 'granted';
  };
  return { Notification, shown };
}

/** A fake storage: a Map with the StorageItem API. */
function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
  };
}

test('hasNotifications probes the browser surface', () => {
  assert.equal(hasNotifications({ Notification: function N() {} }), true);
  assert.equal(hasNotifications({}), false);
  assert.equal(hasNotifications(null), false);
});

test('the flag persists and gates notify()', () => {
  const { Notification, shown } = fakeNotification('granted');
  const storage = fakeStorage();
  const n = createNotifier({ Notification, storage });
  assert.equal(n.supported, true);
  assert.equal(n.enabled(), false, 'off until the user turns it on');
  assert.equal(n.notify('Hermes', 'hi'), false, 'a disabled notifier stays quiet');

  n.setEnabled(true);
  assert.equal(n.enabled(), true);
  assert.equal(storage.getItem('hermes.notify.enabled'), 'on');
  assert.equal(n.notify('Hermes', 'hello'), true);
  assert.deepEqual(shown, [{ title: 'Hermes', opts: { body: 'hello' } }]);

  n.setEnabled(false);
  assert.equal(n.enabled(), false);
  assert.equal(n.notify('Hermes', 'hi'), false);
});

test('notify respects the permission state', async () => {
  const { Notification, shown } = fakeNotification('default');
  const n = createNotifier({
    Notification,
    storage: fakeStorage({ 'hermes.notify.enabled': 'on' }),
  });
  assert.equal(n.enabled(), true, 'the flag is on');
  assert.equal(n.notify('Hermes', 'hi'), false, 'but permission is not granted yet');
  assert.equal(shown.length, 0);

  const perm = await n.requestPermission();
  assert.equal(perm, 'granted');
  assert.equal(n.notify('Hermes', 'hi'), true);
  assert.equal(shown.length, 1);
});

test('an unsupported browser degrades quietly', async () => {
  const n = createNotifier({ Notification: undefined, storage: fakeStorage() });
  assert.equal(n.supported, false);
  assert.equal(n.enabled(), false);
  assert.equal(n.permission(), 'denied');
  assert.equal(await n.requestPermission(), 'denied');
  assert.equal(n.notify('Hermes', 'hi'), false);
  n.setEnabled(true); // setting the flag on an unsupported browser is harmless
  assert.equal(n.enabled(), false);
});

test('a throwing storage never breaks the wrapper', () => {
  const { Notification } = fakeNotification('granted');
  const bad = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('blocked');
    },
  };
  const n = createNotifier({ Notification, storage: bad });
  assert.equal(n.enabled(), false, 'an unreadable flag reads as off');
  n.setEnabled(true);
  assert.equal(n.notify('Hermes', 'hi'), false, 'and an unwritable flag stays off');
});
