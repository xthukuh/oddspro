import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyPastDays } from '../src/db/day-rules.js';

test('lists only the past gaps, across a month end', () => {
    assert.deepEqual(
        emptyPastDays(['2026-12-02', '2026-11-28', '2026-11-30'], '2026-12-05'),
        ['2026-11-29', '2026-12-01', '2026-12-03', '2026-12-04'],
    );
});

test('today and later are never listed, and no data lists nothing', () => {
    assert.deepEqual(emptyPastDays(['2026-12-04'], '2026-12-05'), []);
    assert.deepEqual(emptyPastDays([], '2026-12-05'), []);
});
