import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeOrigin,
  allowsNavigation,
  sameOrigin,
} from "../src/lib/connection.ts";

test("accepts only a desktop HTTPS origin", () => {
  assert.equal(
    normalizeOrigin(" https://desktop.example.ts.net/ "),
    "https://desktop.example.ts.net",
  );
  for (const value of [
    "http://desktop.test",
    "https://user:secret@desktop.test",
    "https://desktop.test/path",
    "https://desktop.test?code=secret",
    "https://desktop.test#agents",
    "javascript:alert(1)",
  ]) {
    assert.throws(() => normalizeOrigin(value));
  }
});

test("restricts navigation and native messages to the selected desktop", () => {
  const origin = "https://desktop.test";
  assert.equal(allowsNavigation(origin + "/#tasks", origin), true);
  assert.equal(allowsNavigation("about:blank", origin), true);
  assert.equal(sameOrigin("about:blank", origin), false);
  for (const target of [
    "https://desktop.test.evil.test",
    "https://desktop.test@evil.test",
    "http://desktop.test",
    "javascript:alert(1)",
  ]) {
    assert.equal(allowsNavigation(target, origin), false);
    assert.equal(sameOrigin(target, origin), false);
  }
});
