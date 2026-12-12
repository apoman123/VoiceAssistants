import assert from "node:assert/strict";
import test from "node:test";
import { summarizeStatus } from "../src/lib/status.ts";

test("summarizeStatus reads version and last error from common shapes", () => {
  assert.deepEqual(
    summarizeStatus({ version: "1.2.3", lastError: null }),
    { version: "1.2.3", lastError: null },
  );
  assert.deepEqual(
    summarizeStatus({ desktop: { version: "0.9.0" }, lastError: "stale session" }),
    { version: "0.9.0", lastError: "stale session" },
  );
  assert.deepEqual(
    summarizeStatus({ desktopVersion: "2.0.0", last_error: "disk full" }),
    { version: "2.0.0", lastError: "disk full" },
  );
  assert.deepEqual(
    summarizeStatus({ error: "hermes restart failed" }),
    { version: null, lastError: "hermes restart failed" },
  );
});

test("summarizeStatus tolerates missing or malformed payloads", () => {
  assert.deepEqual(summarizeStatus(null), { version: null, lastError: null });
  assert.deepEqual(summarizeStatus("nope"), { version: null, lastError: null });
  assert.deepEqual(summarizeStatus({}), { version: null, lastError: null });
  assert.deepEqual(
    summarizeStatus({ version: 7, lastError: [] }),
    { version: null, lastError: null },
  );
});