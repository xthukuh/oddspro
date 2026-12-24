import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { oddsFetchers, oddsProviderEnabled } from '../src/odds-providers.js';
import { SETTINGS_CATALOG } from '../src/db/settings-rules.js';

const names = on => oddsFetchers(() => on).map(([p]) => p);

test('Betika follows its switch, BetPawa is always collected', () => {
    assert.deepEqual(names(false), ['betpawa']);
    assert.deepEqual(names(true), ['betpawa', 'betika']);
    assert.equal(oddsProviderEnabled('betika', () => false), false);
    assert.equal(oddsProviderEnabled('betpawa', () => false), true);
});

test('the switch is a live admin setting', () => {
    const entry = SETTINGS_CATALOG.find(e => e.key === 'ODDS_BETIKA_ENABLED');
    assert.equal(entry?.type, 'boolean');
    assert.equal(entry?.live, true);
});

test('the scheduled paths take their bookmakers from the shared list', () => {
    for (const f of ['src/pipeline.js', 'src/auto-refresh.js']) {
        const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
        assert.match(src, /oddsFetchers\(\)/, f);
        assert.doesNotMatch(src, /fetchBetikaGames/, f);
    }
});
