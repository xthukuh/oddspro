import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import axios from 'axios';

// BetPawa's December 2026 domain move took odds collection down twice over:
// the client base URL and a second hardcoded detail URL both named the dead
// host. Every BetPawa request must follow the one client base.
test('BetPawa detail requests and match links use the current site', async () => {
    const seen = [];
    const original = axios.create;
    axios.create = (cfg) => original.call(axios, {
        ...cfg,
        adapter: async (req) => {
            seen.push(axios.getUri(req));
            return {
                status: 200, statusText: 'OK', headers: {}, config: req,
                data: { id: '7', startTime: '2026-12-26T12:00:00Z', markets: [], participants: [{ id: '1', name: 'A' }, { id: '2', name: 'B' }] },
            };
        },
    });
    const prev = process.env.BETPAWA_BASE_URL;
    delete process.env.BETPAWA_BASE_URL;
    try {
        const { fetchBetpawaGame, BETPAWA_SITE } = await import('../src/betpawa.js');
        const game = await fetchBetpawaGame(7);
        assert.equal(BETPAWA_SITE, 'https://ke.betpawa.com');
        assert.deepEqual(seen, ['https://ke.betpawa.com/api/sportsbook/v4/events/7']);
        assert.equal(game.match_url, 'https://ke.betpawa.com/event/7?filter=all');
    } finally {
        axios.create = original;
        if (prev !== undefined) process.env.BETPAWA_BASE_URL = prev;
    }
});

test('no source file names the retired BetPawa host in a URL', () => {
    for (const f of ['src/betpawa.js', 'src/betpawa-bonus.js']) {
        assert.doesNotMatch(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /https?:\/\/[^\s'"`]*betpawa\.co\.ke/, f);
    }
});
