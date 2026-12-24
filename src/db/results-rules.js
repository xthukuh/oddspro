// Pure planning rules for the date-based results refresh (zero imports).
//
// Why this exists: the results step used to re-poll unfinished fixtures with
// `/fixtures?ids=a-b-c` in batches of 20. API-Football's Free plan rejects the
// `ids` parameter outright ("Free plans do not have access to the Ids
// parameter."), which stopped every settlement from 2026-11-05 once the paid
// subscription lapsed. `/fixtures?date=YYYY-MM-DD` is allowed on Free and
// returns EVERY fixture of that day with its status and scores in one request,
// so the refresh is now keyed on kickoff dates instead of fixture ids.
//
// Free is capped at 100 requests a day and the light pass runs every 15 min,
// so a date is only fetched when it is worth it:
//   - it holds at least one unfinished fixture that kicked off long enough ago
//     to plausibly be over (`ripe`), and
//   - it was not fetched recently: RECENT_MINUTES for today/yesterday,
//     OLD_MINUTES for older dates (stragglers that rarely change), and
//   - at most MAX_DATES_PER_PASS dates per pass, newest first.
// Plus one unconditional fetch: yesterday, once, after RESULTS_CLOSE_HOUR_EAT.
// That closing fetch is what completes the day for EVERY team, so it also
// covers a day that has no stored fixtures because it was never fetched.
// Worst case is roughly 16 + 16 fetches a day for today/yesterday plus a few
// for older stragglers, comfortably inside the cap next to the full sweep's
// 4 fixture-list requests.

export const RESULTS_RIPE_MINUTES = 120;
export const RESULTS_RECENT_MINUTES = 90;
export const RESULTS_OLD_MINUTES = 360;
export const RESULTS_MAX_DATES_PER_PASS = 3;
// The Free plan also only serves dates from yesterday to tomorrow ("Free plans
// do not have access to this date, try from 2026-12-03 to 2026-12-05.", live
// 2026-12-04). Older dates are never planned: their requests can only fail, and
// one failure used to abort the pass before the settle UPDATE ran.
export const RESULTS_OLDEST_DAY_OFFSET = -1;
// By 03:00 EAT every game that kicked off the day before is over, and the daily
// quota has just reset (00:00 UTC).
export const RESULTS_CLOSE_HOUR_EAT = 3;
// Memo entries older than this are dropped (the refresh window is 7 days).
export const RESULTS_MEMO_KEEP_DAYS = 8;

const DAY_MS = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

// 'YYYY-MM-DD' shifted by `days`, computed on the calendar date alone (UTC
// arithmetic on a date with no time part cannot drift across a DST edge).
export function shiftDay(day, days) {
    if (!ISO_DAY.test(String(day))) return null;
    const [y, m, d] = day.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d) + days * DAY_MS).toISOString().slice(0, 10);
}

// Whether API-Football's plan serves `day` by date. windowDays = days either
// side of today (1 = Free plan: yesterday..tomorrow); 0/null = no limit.
export function apisportsDateAllowed(day, today, windowDays) {
    const w = Number(windowDays);
    if (!Number.isFinite(w) || w <= 0) return true;
    const lo = shiftDay(today, -w);
    const hi = shiftDay(today, w);
    if (lo == null || hi == null || !ISO_DAY.test(String(day))) return true;
    return day >= lo && day <= hi;
}

// Decide which kickoff dates to fetch this pass.
//
// Input:
//   rows       [{ d: 'YYYY-MM-DD', pending: n, ripe: n }] - unfinished
//              past-kickoff fixtures grouped by EAT kickoff date; `ripe` counts
//              those that kicked off at least RESULTS_RIPE_MINUTES ago.
//   lastFetch  { 'YYYY-MM-DD': epochMs } - when each date was last fetched OK.
//   nowMs      current epoch ms.
//   today      'YYYY-MM-DD' in EAT (read from the DB clock, not the host's).
// Output: array of dates, newest first, length <= maxDates.
export function planResultDates({
    rows, lastFetch, nowMs, today,
    recentMinutes = RESULTS_RECENT_MINUTES,
    oldMinutes = RESULTS_OLD_MINUTES,
    maxDates = RESULTS_MAX_DATES_PER_PASS,
    oldestOffset = RESULTS_OLDEST_DAY_OFFSET,
}) {
    const yesterday = shiftDay(today, -1);
    // null offset = no window (a paid plan); otherwise skip anything older
    const oldest = oldestOffset == null ? null : shiftDay(today, oldestOffset);
    const memo = lastFetch && typeof lastFetch === 'object' ? lastFetch : {};
    const due = [];
    const closeMs = Date.parse(`${today}T00:00:00+03:00`) + RESULTS_CLOSE_HOUR_EAT * 3_600_000;
    if (yesterday != null && nowMs >= closeMs && !(Number(memo[yesterday]) >= closeMs)) due.push(yesterday);
    for (const row of rows || []) {
        const d = String(row?.d ?? '');
        if (!ISO_DAY.test(d) || !(Number(row.ripe) > 0)) continue;
        if (oldest != null && d < oldest) continue;
        const recent = yesterday != null && d >= yesterday;
        const intervalMs = (recent ? recentMinutes : oldMinutes) * 60_000;
        const last = Number(memo[d]);
        if (Number.isFinite(last) && nowMs - last < intervalMs) continue;
        due.push(d);
    }
    due.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    return [...new Set(due)].slice(0, Math.max(0, maxDates));
}

// Record successful fetches and drop entries past the keep window.
export function nextResultsMemo(lastFetch, fetched, nowMs, today, keepDays = RESULTS_MEMO_KEEP_DAYS) {
    const floor = shiftDay(today, -keepDays);
    const out = {};
    const src = lastFetch && typeof lastFetch === 'object' ? lastFetch : {};
    for (const [d, ms] of Object.entries(src)) {
        if (ISO_DAY.test(d) && Number.isFinite(Number(ms)) && (floor == null || d >= floor)) out[d] = Number(ms);
    }
    for (const d of fetched || []) {
        if (ISO_DAY.test(String(d))) out[d] = nowMs;
    }
    return out;
}
