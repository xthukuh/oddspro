// A provider firewall refusing us is not a transient fault: retrying it only
// sends more unwanted traffic. Pure module (zero imports, offline-tested);
// src/betika.js wires the gate to axios and to the shared `meta` table.

export const BLOCK_HOLD_MS = 24 * 60 * 60 * 1000;

// Cloudflare's block page: a 403 whose HTML body says so. A 403 without that
// text (an edge throttle, an API error) stays with isRetryableApiError.
export function isBlockPage(response) {
    if (Number(response?.status) !== 403) return false;
    return /you have been blocked|Attention Required! \| Cloudflare/i.test(String(response?.data ?? ''));
}

// No `response`, no `isAxiosError`, no `code`: every retry predicate treats
// this as permanent.
export function blockedError(provider, untilMs) {
    const err = new Error(`${provider} is blocking automated requests - paused, next check after ${new Date(untilMs).toISOString()}`);
    err.providerBlocked = true;
    return err;
}

// One gate per provider. `load`/`save` persist { until } so a restart does not
// restart the attempts; a failing store degrades to this process's memory.
//   check()  - throws blockedError while a pause is running
//   record() - starts a pause, returns the error to throw
//   clear()  - a request got through: forget the pause
export function createBlockGate({ provider, load, save, now = Date.now, holdMs = BLOCK_HOLD_MS }) {
    let until = null;
    let loading = null;
    const ready = () => (loading ??= Promise.resolve().then(load).then(
        v => { until ??= Number.isFinite(v?.until) ? v.until : null; },
        () => {},
    ));
    const persist = value => Promise.resolve().then(() => save(value)).catch(() => {});
    return {
        async check() {
            await ready();
            if (until != null && now() < until) throw blockedError(provider, until);
        },
        async record() {
            await ready();
            until = now() + holdMs;
            await persist({ until });
            return blockedError(provider, until);
        },
        async clear() {
            if (until == null) return;
            until = null;
            await persist(null);
        },
    };
}
