import { fetchBetpawaGames } from './betpawa.js';
import { fetchBetikaGames } from './betika.js';
import { effective } from './settings.js';

// The one list of bookmakers odds are collected from. Betika sits behind the
// ODDS_BETIKA_ENABLED setting (off since 2026-12-24: its firewall refuses the
// scraper). Off = no request, no step, no failure; stored odds stay served.
const PROVIDERS = [
    { provider: 'betpawa', fetcher: fetchBetpawaGames },
    { provider: 'betika', fetcher: fetchBetikaGames, setting: 'ODDS_BETIKA_ENABLED' },
];

export function oddsProviders(read = effective) {
    return PROVIDERS.filter(p => !p.setting || Boolean(read(p.setting)));
}

export function oddsProviderEnabled(provider, read = effective) {
    return oddsProviders(read).some(p => p.provider === provider);
}

// [provider, fetcher] pairs for the collection loops.
export function oddsFetchers(read = effective) {
    return oddsProviders(read).map(p => [p.provider, p.fetcher]);
}
