import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { oddsFetchers, oddsProviders } from '../src/odds-providers.js';
import { PROVIDER_IDS, providerEnabled } from '../src/db/provider-rules.js';
import { DATA_BEARING_STEP_RE } from '../src/db/auto-rules.js';
import { SETTINGS_CATALOG } from '../src/db/settings-rules.js';

const names = on => oddsFetchers(() => on).map(([p]) => p);

test('Betika follows its switch, BetPawa is always collected', () => {
    assert.deepEqual(names(false), ['betpawa']);
    assert.deepEqual(names(true), ['betpawa', 'betika']);
    assert.equal(providerEnabled('betika', () => false), false);
    assert.equal(providerEnabled('betpawa', () => false), true);
});

test('every registered bookmaker has both fetchers and counts as odds data', () => {
    const all = oddsProviders(() => true);
    assert.deepEqual(all.map(p => p.id), [...PROVIDER_IDS]);
    for (const p of all) {
        assert.equal(typeof p.day, 'function', p.id);
        assert.equal(typeof p.due, 'function', p.id);
        assert.match(`${p.id} odds 2026-12-25`, DATA_BEARING_STEP_RE);
    }
    assert.doesNotMatch('fixtures 2026-12-25', DATA_BEARING_STEP_RE);
});

test('no bookmaker is offered in Admin -> Settings', () => {
    for (const e of SETTINGS_CATALOG) assert.doesNotMatch(`${e.key} ${e.label}`, /betika|betpawa/i, e.key);
});

test('no other module keeps its own bookmaker list', () => {
    const list = /\[\s*\[?'betpawa'[^\]]*\]?\s*,\s*\[?'betika'/;
    for (const dir of ['../src/', '../src/db/']) {
        for (const f of readdirSync(new URL(dir, import.meta.url)).filter(n => n.endsWith('.js'))) {
            assert.doesNotMatch(readFileSync(new URL(dir + f, import.meta.url), 'utf8'), list, f);
        }
    }
});
