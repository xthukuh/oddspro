// THE bookmaker registry (pure, zero imports). Order is priority order.
// Collection, linking, tips, the rendered view and the site's provider
// options all read it. To add a bookmaker: one entry here plus its fetchers in
// src/odds-providers.js.
//
// `setting` names an on/off config key (.env); no key = always on. A bookmaker
// that is off is neither fetched nor offered as an option. Rows it already has
// stay linked, tipped and served, so the settled history never changes.
export const PROVIDERS = Object.freeze([
    Object.freeze({ id: 'betpawa' }),
    Object.freeze({ id: 'betika', setting: 'ODDS_BETIKA_ENABLED' }),
]);

export const PROVIDER_IDS = Object.freeze(PROVIDERS.map(p => p.id));

// `read(key)` resolves a setting. An id not in the registry counts as on.
export function providerEnabled(id, read) {
    const p = PROVIDERS.find(x => x.id === id);
    return !p?.setting || Boolean(read(p.setting));
}
