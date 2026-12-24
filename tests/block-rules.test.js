import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLOCK_HOLD_MS, blockedError, createBlockGate, isBlockPage } from '../src/db/block-rules.js';
import { isRetryableApiError } from '../src/db/net-rules.js';

const PAGE = '<title>Attention Required! | Cloudflare</title> Sorry, you have been blocked';

test('only the firewall block page counts as a block', () => {
    assert.equal(isBlockPage({ status: 403, data: PAGE }), true);
    assert.equal(isBlockPage({ status: 403, data: { error: 'forbidden' } }), false);
    assert.equal(isBlockPage({ status: 429, data: PAGE }), false);
    assert.equal(isBlockPage(undefined), false);
});

test('a blocked error is never retried', () => {
    assert.equal(isRetryableApiError(blockedError('Betika', 0)), false);
});

test('the pause holds for a day, survives a restart, then allows a check', async () => {
    let clock = 1_000, stored = null;
    const make = () => createBlockGate({
        provider: 'Betika', load: async () => stored, save: async v => { stored = v; }, now: () => clock,
    });
    const gate = make();
    await gate.check();
    assert.equal((await gate.record()).providerBlocked, true);
    assert.deepEqual(stored, { until: 1_000 + BLOCK_HOLD_MS });
    await assert.rejects(gate.check(), /next check after/);
    await assert.rejects(make().check(), /Betika is blocking/);
    clock += BLOCK_HOLD_MS;
    await make().check();
    await gate.clear();
    assert.equal(stored, null);
});

test('a failing store still pauses this process', async () => {
    const fail = async () => { throw new Error('db down'); };
    const gate = createBlockGate({ provider: 'Betika', load: fail, save: fail, now: () => 5 });
    await gate.check();
    await gate.record();
    await assert.rejects(gate.check(), /paused/);
});
