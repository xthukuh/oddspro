import { fetchBetpawaGames, fetchBetpawaGamesByIds } from './betpawa.js';
import { fetchBetikaGames, fetchBetikaGamesByIds } from './betika.js';
import { PROVIDER_IDS, providerEnabled } from './db/provider-rules.js';
import { effective } from './settings.js';

// Each registered bookmaker's fetchers (src/db/provider-rules.js owns the list):
//   day(date, excludeIds) -> games
//   due(rows)             -> { games, failures } for just these stored matches
const FETCHERS = {
    betpawa: { day: fetchBetpawaGames, due: rows => fetchBetpawaGamesByIds(rows.map(r => r.provider_match_id)) },
    betika: { day: fetchBetikaGames, due: fetchBetikaGamesByIds },
};

export function oddsProviderEnabled(id, read = effective) {
    return providerEnabled(id, read);
}

// The enabled bookmakers, in priority order: [{ id, day, due }].
export function oddsProviders(read = effective) {
    return PROVIDER_IDS.filter(id => providerEnabled(id, read)).map(id => ({ id, ...FETCHERS[id] }));
}

// [provider, fetcher] pairs for the per-day collection loops.
export function oddsFetchers(read = effective) {
    return oddsProviders(read).map(p => [p.id, p.day]);
}
