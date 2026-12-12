import assert from "node:assert/strict";
import test from "node:test";
import {
  allowLanHttpOrigin,
  allowsNavigation,
  buildConsoleUrl,
  resolveDesktopOrigin,
} from "../src/lib/connection.ts";

test("allowLanHttpOrigin accepts private LAN http origins", () => {
  assert.equal(
    allowLanHttpOrigin(" http://192.168.1.50:8765 "),
    "http://192.168.1.50:8765",
  );
  assert.equal(allowLanHttpOrigin("http://10.0.0.7"), "http://10.0.0.7");
  assert.equal(
    allowLanHttpOrigin("http://172.16.0.1:8080"),
    "http://172.16.0.1:8080",
  );
  assert.equal(
    allowLanHttpOrigin("http://172.31.255.9"),
    "http://172.31.255.9",
  );
  assert.equal(allowLanHttpOrigin("http://10.1.2.3/"), "http://10.1.2.3");
});

test("allowLanHttpOrigin keeps the pairing token out of the origin", () => {
  // The fragment never reaches server logs; the validator returns only the
  // origin, so a token pasted into the address field cannot leak into it.
  assert.equal(
    allowLanHttpOrigin("http://192.168.1.5:8765#token=abc123"),
    "http://192.168.1.5:8765",
  );
});

test("allowLanHttpOrigin rejects public, credentialed, and malformed http", () => {
  for (const value of [
    "http://8.8.8.8",
    "http://desktop.test",
    "http://127.0.0.1",
    "http://192.169.1.1",
    "http://172.15.0.1",
    "http://172.32.0.1",
    "https://192.168.1.1",
    "http://user:***@192.168.1.1",
    "http://192.168.1.1/path",
    "http://192.168.1.1?code=secret",
    "javascript:alert(1)",
    "192.168.1.1",
  ]) {
    assert.throws(() => allowLanHttpOrigin(value));
  }
});

test("resolveDesktopOrigin defaults to the archived HTTPS-only rule", () => {
  assert.equal(
    resolveDesktopOrigin(" https://desktop.example.ts.net/ "),
    "https://desktop.example.ts.net",
  );
  for (const value of [
    "http://192.168.1.5",
    "http://10.0.0.7",
    "http://8.8.8.8",
  ]) {
    assert.throws(() => resolveDesktopOrigin(value), /HTTPS/);
  }
  assert.throws(() => resolveDesktopOrigin("http://192.168.1.5", {}));
  assert.throws(() =>
    resolveDesktopOrigin("http://192.168.1.5", { allowLan: false }),
  );
});

test("resolveDesktopOrigin accepts LAN http only when explicitly opted in", () => {
  assert.equal(
    resolveDesktopOrigin("http://192.168.1.5:8765", { allowLan: true }),
    "http://192.168.1.5:8765",
  );
  assert.equal(
    resolveDesktopOrigin("http://10.2.3.4#token=abc123", { allowLan: true }),
    "http://10.2.3.4",
  );
  // HTTPS stays allowed with LAN mode on.
  assert.equal(
    resolveDesktopOrigin("https://desktop.test", { allowLan: true }),
    "https://desktop.test",
  );
  // LAN mode never relaxes the other origin rules.
  assert.throws(() =>
    resolveDesktopOrigin("http://192.168.1.5/path", { allowLan: true }),
  );
  assert.throws(() =>
    resolveDesktopOrigin("http://172.32.0.1", { allowLan: true }),
  );
  assert.throws(() =>
    resolveDesktopOrigin("http://user:***@192.168.1.5", { allowLan: true }),
  );
});

test("buildConsoleUrl targets /m and carries the token as a URL fragment", () => {
  assert.equal(buildConsoleUrl("https://desktop.test", null), "https://desktop.test/m");
  assert.equal(buildConsoleUrl("https://desktop.test", ""), "https://desktop.test/m");
  assert.equal(
    buildConsoleUrl("https://desktop.test", "abc123"),
    "https://desktop.test/m#token=abc123",
  );
  assert.equal(
    buildConsoleUrl("http://192.168.1.5:8765", "a b/c?x"),
    "http://192.168.1.5:8765/m#token=a%20b%2Fc%3Fx",
  );
});

test("the console URL stays inside the validated origin for navigation rules", () => {
  const origin = "https://desktop.test";
  assert.equal(allowsNavigation(buildConsoleUrl(origin, "abc123"), origin), true);
  assert.equal(
    allowsNavigation(
      buildConsoleUrl("http://192.168.1.5:8765", "token"),
      "http://192.168.1.5:8765",
    ),
    true,
  );
  assert.equal(
    allowsNavigation(
      buildConsoleUrl(origin, "abc123"),
      "http://192.168.1.5:8765",
    ),
    false,
  );
});

test("buildConsoleUrl rejects non-http origins", () => {
  assert.throws(() => buildConsoleUrl("not a url"));
  assert.throws(() => buildConsoleUrl("ftp://desktop.test"));
  assert.throws(() => buildConsoleUrl("javascript:alert(1)"));
});