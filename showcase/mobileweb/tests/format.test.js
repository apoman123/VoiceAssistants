// Pure-logic tests for lib/format.js — table-driven, node --test.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  formatBytes,
  formatSchedule,
  formatTokens,
  relativeTime,
  truncate,
} from '../lib/format.js';

const NOW = Date.parse('2026-06-15T12:00:00Z');
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

test('relativeTime: null / empty / invalid inputs', () => {
  for (const input of [null, undefined, '', 'not a date', {}, NaN, []]) {
    assert.equal(relativeTime(input, NOW), '', `expected '' for ${JSON.stringify(input)}`);
  }
});

test('relativeTime: table of deltas', () => {
  const cases = [
    [0, 'just now'],
    [10 * 1000, 'just now'],
    [44 * 1000, 'just now'],
    [45 * 1000, '1m ago'],
    [59 * 1000, '1m ago'],
    [90 * 1000, '2m ago'],
    [59 * MIN, '59m ago'],
    [60 * MIN, '1h ago'],
    [90 * MIN, '1h 30m ago'],
    [23 * HOUR, '23h ago'],
    [DAY, 'yesterday'],
    [2 * DAY, '2d ago'],
    [6 * DAY, '6d ago'],
    [7 * DAY, '1w ago'],
    [14 * DAY, '2w ago'],
    [30 * DAY, '1mo ago'],
    [365 * DAY, '1y ago'],
    [800 * DAY, '2y ago'],
  ];
  for (const [msAgo, expected] of cases) {
    assert.equal(relativeTime(iso(msAgo), NOW), expected, `delta ${msAgo}ms`);
  }
});

test('relativeTime: yesterday boundary and clock skew', () => {
  // 25h ago floors to 1 day -> 'yesterday'
  assert.equal(relativeTime(iso(25 * HOUR), NOW), 'yesterday');
  // Future timestamps (clock skew) clamp to 'just now', never negative.
  assert.equal(relativeTime(new Date(NOW + 5 * MIN).toISOString(), NOW), 'just now');
});

test('relativeTime: accepts numbers and Date', () => {
  assert.equal(relativeTime(NOW - 2 * MIN, NOW), '2m ago');
  assert.equal(relativeTime(new Date(NOW - 3 * HOUR), NOW), '3h ago');
});

test('formatSchedule: human text for common cron shapes', () => {
  const cases = [
    ['* * * * *', 'every minute'],
    ['*/5 * * * *', 'every 5 minutes'],
    ['0 * * * *', 'hourly'],
    ['30 * * * *', 'at :30 past every hour'],
    ['0 9 * * *', 'every day at 09:00'],
    ['0 9 * * 1', 'Monday at 09:00'],
    ['0 9 * * 1-5', 'weekdays at 09:00'],
    ['0 0 1 * *', 'monthly on day 1 at 00:00'],
    ['@hourly', 'hourly'],
    ['@daily', 'daily at midnight'],
    ['@weekly', 'weekly (Sun at midnight)'],
    ['@monthly', 'monthly (1st at midnight)'],
    ['@yearly', 'yearly (Jan 1 at midnight)'],
    ['@annually', 'yearly (Jan 1 at midnight)'],
  ];
  for (const [cron, expected] of cases) {
    assert.equal(formatSchedule(cron), expected, `cron "${cron}"`);
  }
});

test('formatSchedule: unknown / null / empty fall back gracefully', () => {
  assert.equal(formatSchedule(null), '');
  assert.equal(formatSchedule(''), '');
  // Unparseable expressions are shown verbatim rather than dropped.
  assert.equal(formatSchedule('weird expr'), 'weird expr');
  assert.equal(formatSchedule('61 * * * *'), '61 * * * *');
});

test('formatBytes: table', () => {
  const cases = [
    [0, '0 B'],
    [1, '1 B'],
    [999, '999 B'],
    [1000, '1000 B'],
    [1024, '1.0 KB'],
    [1536, '1.5 KB'],
    [1048576, '1.0 MB'],
    [1536 * 1024, '1.5 MB'],
    [1073741824, '1.0 GB'],
  ];
  for (const [bytes, expected] of cases) {
    assert.equal(formatBytes(bytes), expected, `${bytes} bytes`);
  }
});

test('formatBytes: null / invalid / negative', () => {
  for (const input of [null, undefined, 'abc', NaN, -5, {}]) {
    assert.equal(formatBytes(input), '', `expected '' for ${JSON.stringify(input)}`);
  }
});

test('formatTokens: table', () => {
  const cases = [
    [0, '0'],
    [42, '42'],
    [999, '999'],
    [1000, '1k'],
    [1500, '1.5k'],
    [12345, '12.3k'],
    [1000000, '1M'],
    [2500000, '2.5M'],
  ];
  for (const [tokens, expected] of cases) {
    assert.equal(formatTokens(tokens), expected, `${tokens} tokens`);
  }
});

test('formatTokens: null / invalid', () => {
  for (const input of [null, undefined, 'abc', NaN, -1, {}]) {
    assert.equal(formatTokens(input), '', `expected '' for ${JSON.stringify(input)}`);
  }
});

test('truncate: short strings pass through', () => {
  assert.equal(truncate('hello', 10), 'hello');
  assert.equal(truncate('exactly', 7), 'exactly');
});

test('truncate: long strings get an ellipsis within max', () => {
  const out = truncate('the quick brown fox', 10);
  assert.ok(out.length <= 10, `got ${out.length} chars`);
  assert.ok(out.endsWith('…'), `expected ellipsis, got "${out}"`);
  assert.equal(out, 'the quick…');
});

test('truncate: edge cases', () => {
  assert.equal(truncate(null, 10), '');
  assert.equal(truncate('', 10), '');
  assert.equal(truncate('abc', 0), '');
  assert.equal(truncate('abc', 3), 'abc');
  assert.equal(truncate('abcd', 3), 'ab…');
  assert.equal(typeof truncate(12345, 3), 'string');
});
