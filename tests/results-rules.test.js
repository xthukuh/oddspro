// Date-based results refresh planning (src/db/results-rules.js). Pure module -
// no .env/DB/axios.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    shiftDay, planResultDates, nextResultsMemo, apisportsDateAllowed,
    RESULTS_RECENT_MINUTES, RESULTS_OLD_MINUTES, RESULTS_MAX_DATES_PER_PASS,
} from '../src/db/results-rules.js';

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const MIN = 60_000;

test('shiftDay walks calendar days across month and year edges', () => {
    assert.equal(shiftDay('2026-12-04', -1), '2026-12-03');
    assert.equal(shiftDay('2026-03-01', -1), '2026-02-28');
    assert.equal(shiftDay('2026-12-31', 1), '2027-01-01');
    assert.equal(shiftDay('2028-03-01', -1), '2028-02-29');
    assert.equal(shiftDay('bad', 1), null);
});

test('only dates with a ripe unfinished fixture are planned', () => {
    const rows = [
        { d: '2026-12-04', pending: 40, ripe: 0 },  // all still live or just started
        { d: '2026-12-03', pending: 12, ripe: 12 },
    ];
    assert.deepEqual(planResultDates({ rows, lastFetch: {}, nowMs: NOW, today: '2026-12-04' }), ['2026-12-03']);
});

test('recent dates refetch after RECENT minutes, older after OLD minutes', () => {
    const rows = [
        { d: '2026-12-04', pending: 5, ripe: 5 },
        { d: '2026-12-03', pending: 5, ripe: 5 },
        { d: '2026-11-30', pending: 2, ripe: 2 },
    ];
    const justUnderRecent = NOW - (RESULTS_RECENT_MINUTES - 1) * MIN;
    const atRecent = NOW - RESULTS_RECENT_MINUTES * MIN;
    const lastFetch = { '2026-12-04': justUnderRecent, '2026-12-03': atRecent, '2026-11-30': atRecent };
    // today too fresh, yesterday due, old date not due yet (needs OLD minutes)
    assert.deepEqual(planResultDates({ rows, lastFetch, nowMs: NOW, today: '2026-12-04', oldestOffset: null }), ['2026-12-03']);
    lastFetch['2026-11-30'] = NOW - RESULTS_OLD_MINUTES * MIN;
    assert.deepEqual(planResultDates({ rows, lastFetch, nowMs: NOW, today: '2026-12-04', oldestOffset: null }), ['2026-12-03', '2026-11-30']);
});

test('never-fetched dates are due, newest first, capped per pass', () => {
    const rows = ['2026-11-28', '2026-12-02', '2026-12-04', '2026-11-30', '2026-12-03']
        .map(d => ({ d, pending: 1, ripe: 1 }));
    const out = planResultDates({ rows, lastFetch: null, nowMs: NOW, today: '2026-12-04', oldestOffset: null });
    assert.equal(out.length, RESULTS_MAX_DATES_PER_PASS);
    assert.deepEqual(out, ['2026-12-04', '2026-12-03', '2026-12-02']);
});

test('default window is the Free plan one: nothing older than yesterday', () => {
    // live 2026-12-04: "try from 2026-12-03 to 2026-12-05"
    const rows = ['2026-11-28', '2026-11-29', '2026-12-01', '2026-12-02', '2026-12-03']
        .map(d => ({ d, pending: 9, ripe: 9 }));
    assert.deepEqual(planResultDates({ rows, lastFetch: {}, nowMs: NOW, today: '2026-12-04' }), ['2026-12-03']);
});

test('garbage rows and memo values are ignored, not thrown on', () => {
    const rows = [null, { d: 'x', ripe: 3 }, { d: '2026-12-03', ripe: '2' }, { d: '2026-12-02', ripe: null }];
    const out = planResultDates({ rows, lastFetch: { '2026-12-03': 'nope' }, nowMs: NOW, today: '2026-12-04' });
    assert.deepEqual(out, ['2026-12-03']);
    // no usable rows: only yesterday's closing fetch remains
    assert.deepEqual(planResultDates({ rows: undefined, lastFetch: undefined, nowMs: NOW, today: '2026-12-04' }), ['2026-12-03']);
});

test('nextResultsMemo stamps fetched dates and prunes past the keep window', () => {
    const prev = { '2026-11-20': 1, '2026-11-26': 2, '2026-12-03': 3, junk: 4 };
    const out = nextResultsMemo(prev, ['2026-12-04', '2026-12-03'], NOW, '2026-12-04');
    assert.deepEqual(out, { '2026-11-26': 2, '2026-12-03': NOW, '2026-12-04': NOW });
});

test('apisportsDateAllowed: Free window is yesterday..tomorrow, 0 means no limit', () => {
    const today = '2026-12-04';
    assert.equal(apisportsDateAllowed('2026-12-03', today, 1), true);
    assert.equal(apisportsDateAllowed('2026-12-05', today, 1), true);
    assert.equal(apisportsDateAllowed('2026-12-06', today, 1), false); // the +2 day the sweep kept failing on
    assert.equal(apisportsDateAllowed('2026-12-02', today, 1), false);
    assert.equal(apisportsDateAllowed('2026-12-31', today, 0), true);
    assert.equal(apisportsDateAllowed('2026-12-31', today, null), true);
    assert.equal(apisportsDateAllowed('2027-01-01', '2026-12-31', 1), true); // year edge
});

test('yesterday gets one closing fetch after 03:00 EAT, even with nothing stored', () => {
    const at = hhmm => Date.parse(`2026-12-04T${hhmm}:00+03:00`);
    const plan = (nowMs, lastFetch) => planResultDates({ rows: [], lastFetch, nowMs, today: '2026-12-04' });
    assert.deepEqual(plan(at('02:59'), {}), []);
    assert.deepEqual(plan(at('03:00'), {}), ['2026-12-03']);
    // fetched before the day was over: still due; fetched after: done
    assert.deepEqual(plan(at('03:10'), { '2026-12-03': at('01:30') }), ['2026-12-03']);
    assert.deepEqual(plan(at('09:00'), { '2026-12-03': at('03:10') }), []);
});
