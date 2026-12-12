// Pure formatting helpers. No DOM, no globals — safe to unit-test in node.

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function parseTime(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

/**
 * "3m ago" / "2h ago" / "yesterday" style relative time.
 * Returns '' for null/invalid input, 'just now' for < 45s (and for slightly
 * future timestamps, which clock skew produces).
 */
export function relativeTime(value, now = Date.now()) {
  const t = parseTime(value);
  if (t == null) return '';
  let delta = now - t;
  if (delta < 0) delta = 0; // clock skew: treat the future as "just now"
  if (delta < 45 * 1000) return 'just now';
  if (delta < HOUR) return `${Math.round(delta / MINUTE)}m ago`;
  if (delta < DAY) {
    const h = Math.floor(delta / HOUR);
    const m = Math.round((delta % HOUR) / MINUTE);
    return m > 0 && m < 60 ? `${h}h ${m}m ago` : `${h}h ago`;
  }
  if (delta < 7 * DAY) {
    const d = Math.floor(delta / DAY);
    return d === 1 ? 'yesterday' : `${d}d ago`;
  }
  if (delta < 30 * DAY) return `${Math.floor(delta / (7 * DAY))}w ago`;
  if (delta < 365 * DAY) return `${Math.floor(delta / (30 * DAY))}mo ago`;
  return `${Math.floor(delta / (365 * DAY))}y ago`;
}

const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function pad2(n) {
  return String(n).padStart(2, '0');
}

function parseCronField(field) {
  // Returns { values: number[] | null, all: boolean } — null when unparseable.
  if (field === '*') return { values: null, all: true };
  const values = [];
  for (const part of String(field).split(',')) {
    const p = part.trim();
    const stepOnly = /^\*\/(\d+)$/.exec(p);
    if (stepOnly) {
      const step = parseInt(stepOnly[1], 10);
      if (step > 0) for (let i = 0; i < 60; i += step) values.push(i);
      continue;
    }
    const m = /^(\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(p);
    if (!m) return { values: null, all: false };
    const start = parseInt(m[1], 10);
    const end = m[2] != null ? parseInt(m[2], 10) : m[3] != null ? 59 : start;
    const step = m[3] != null ? parseInt(m[3], 10) : 1;
    if (step <= 0 || start < 0 || start > end || end > 59) return { values: null, all: false };
    for (let i = start; i <= end; i += step) values.push(i);
  }
  return { values: [...new Set(values)].sort((a, b) => a - b), all: false };
}

function joinList(items, max = 3) {
  if (items.length <= max) return items.join(', ');
  return `${items.slice(0, max).join(', ')} +${items.length - max} more`;
}

/**
 * Human text for a cron-ish schedule string.
 * Handles 5-field cron, ranges/steps/lists, @hourly-style aliases, and falls
 * back to the raw string when it can't parse (never throws, never empty for
 * non-empty input).
 */
export function formatSchedule(schedule) {
  if (schedule == null) return '';
  const raw = String(schedule).trim();
  if (!raw) return '';

  const alias = {
    '@hourly': 'hourly',
    '@daily': 'daily at midnight',
    '@midnight': 'daily at midnight',
    '@weekly': 'weekly (Sun at midnight)',
    '@monthly': 'monthly (1st at midnight)',
    '@yearly': 'yearly (Jan 1 at midnight)',
    '@annually': 'yearly (Jan 1 at midnight)',
    '@reboot': 'at startup',
  };
  if (alias[raw.toLowerCase()]) return alias[raw.toLowerCase()];

  const fields = raw.split(/\s+/);
  if (fields.length !== 5) return raw; // not 5-field cron: show as-is
  const [minF, hourF, domF, monF, dowF] = fields;
  const min = parseCronField(minF);
  const hour = parseCronField(hourF);
  if (!min.values && !min.all) return raw;
  if (!hour.values && !hour.all) return raw;

  const fmtTime = (h, m) => `${pad2(h)}:${pad2(m)}`;
  const everyMinute = min.all && hour.all;
  if (everyMinute) return 'every minute';

  // Simple every-N-minutes: */N * * * *
  if (/^\*\/\d+$/.test(minF) && hour.all && domF === '*' && monF === '*' && dowF === '*') {
    const n = parseInt(minF.slice(2), 10);
    return n === 1 ? 'every minute' : `every ${n} minutes`;
  }
  // Single minute, every hour: 30 * * * * (and 0 * * * * -> 'hourly')
  if (
    !min.all &&
    min.values &&
    min.values.length === 1 &&
    hour.all &&
    domF === '*' &&
    monF === '*' &&
    dowF === '*'
  ) {
    if (min.values[0] === 0) return 'hourly';
    return `at :${pad2(min.values[0])} past every hour`;
  }
  // Single minute + single hour, every day: 30 9 * * *
  if (
    !min.all &&
    min.values &&
    min.values.length === 1 &&
    !hour.all &&
    hour.values &&
    hour.values.length === 1 &&
    domF === '*' &&
    monF === '*' &&
    dowF === '*'
  ) {
    return `every day at ${fmtTime(hour.values[0], min.values[0])}`;
  }
  // Single minute + single hour + weekday list: 0 9 * * 1-5
  if (
    !min.all &&
    min.values &&
    min.values.length === 1 &&
    !hour.all &&
    hour.values &&
    hour.values.length === 1 &&
    domF === '*' &&
    monF === '*' &&
    dowF !== '*'
  ) {
    const dow = parseCronField(dowF === '7' ? '0' : dowF);
    if (dow.values) {
      const names = dow.values.map((d) => DOW[d % 7]);
      const time = fmtTime(hour.values[0], min.values[0]);
      if (dow.values.length === 5 && dow.values.every((d, i) => d === i + 1)) {
        return `weekdays at ${time}`;
      }
      if (dow.values.length === 2 && dow.values[0] === 0 && dow.values[1] === 6) {
        return `weekends at ${time}`;
      }
      return `${joinList(names)} at ${time}`;
    }
    return raw;
  }
  // Minute lists with a fixed hour: 0,30 9 * * *
  if (
    !min.all &&
    min.values &&
    !hour.all &&
    hour.values &&
    hour.values.length === 1 &&
    domF === '*' &&
    monF === '*' &&
    dowF === '*'
  ) {
    const times = min.values.map((m) => fmtTime(hour.values[0], m));
    return `every day at ${joinList(times)}`;
  }
  // Monthly: single minute + single hour + single day-of-month: 0 0 1 * *
  if (
    !min.all &&
    min.values &&
    min.values.length === 1 &&
    !hour.all &&
    hour.values &&
    hour.values.length === 1 &&
    /^\d+$/.test(domF) &&
    monF === '*' &&
    dowF === '*'
  ) {
    return `monthly on day ${parseInt(domF, 10)} at ${fmtTime(hour.values[0], min.values[0])}`;
  }
  // Hourly range: * 9-17 * * *
  if (min.all && !hour.all && hour.values && domF === '*' && monF === '*' && dowF === '*') {
    return `every hour, ${pad2(hour.values[0])}:00–${pad2(hour.values[hour.values.length - 1])}:59`;
  }
  return raw; // too complex to summarize honestly: show the raw expression
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** Numeric coercion that rejects null/undefined/'' (Number(null) === 0 is a trap). */
function toNum(value) {
  if (value == null || value === '') return NaN;
  const n = typeof value === 'number' ? value : Number(value);
  return n;
}

/** "1.5 KB" style. Null/invalid/negative -> ''. */
export function formatBytes(value) {
  const n = toNum(value);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${Math.round(n)} B`;
  let i = 0;
  let v = n;
  while (v >= 1024 && i < BYTE_UNITS.length - 1) {
    v /= 1024;
    i += 1;
  }
  const digits = v >= 100 ? 0 : 1;
  return `${v.toFixed(digits)} ${BYTE_UNITS[i]}`;
}

/** Compact token counts: "850", "1.2k", "12.4k", "1.2M". Null/invalid -> ''. */
export function formatTokens(value) {
  const n = toNum(value);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) {
    const k = n / 1000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  const m = n / 1_000_000;
  return `${m >= 100 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, '')}M`;
}

/** Ellipsize to at most `max` characters (including the ellipsis). */
export function truncate(text, max = 80) {
  if (text == null) return '';
  const s = String(text);
  if (max < 1) return '';
  if (s.length <= max) return s;
  if (max === 1) return '…';
  return `${s.slice(0, max - 1).trimEnd()}…`;
}
