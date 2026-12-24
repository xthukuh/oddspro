import axios from 'axios';
import { _date, _dtime, _batch, _progress } from './utils.js';
import { withRetry } from './db/retry-rules.js';
import { isRetryableApiError } from './db/net-rules.js';
import { dataPageOutcome } from './db/collector-rules.js';
import { createBlockGate, isBlockPage } from './db/block-rules.js';
import { getMeta, setMeta } from './meta.js';

// Get axios client instance
const BetikaClient = axios.create({
    baseURL: process.env.BETIKA_BASE_URL ?? 'https://api.betika.com/v1/uo',
    headers: {
        'accept': 'application/json, text/plain, */*',
        'accept-encoding': 'gzip, deflate, br, zstd',
        'accept-language': 'en-GB,en-US;q=0.9,en;q=0.8',
        'cache-control': 'no-cache',
        'dnt': 1,
        'origin': 'https://www.betika.com',
        'pragma': 'no-cache',
        'priority': 'u=1, i',
        'referer': 'https://www.betika.com/',
        'sec-ch-ua': '"Google Chrome";v="149", "Chromium";v="149", "Not)A;Brand";v="24"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-site',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
    },
    timeout: 30_000,
});

// Betika's firewall has refused this client since 2026-12-11. On its block page
// every Betika request stops for 24h, then one request checks again; nothing is
// sent in between. The pause lives in `meta.betika_block`.
const blockGate = createBlockGate({
    provider: 'Betika',
    load: () => getMeta('betika_block'),
    save: v => setMeta('betika_block', v),
});
BetikaClient.interceptors.request.use(async cfg => {
    await blockGate.check();
    return cfg;
});
BetikaClient.interceptors.response.use(
    async res => {
        await blockGate.clear();
        return res;
    },
    async err => {
        throw isBlockPage(err?.response) ? await blockGate.record() : err;
    },
);


// Parse game details to standard structure
function parseBetikaGame(game) {
    const result = {
        provider: 'betika',
        match_id: null,
        match_url: null,
        start_time: null,
        home_team_id: null,
        home_team_name: null,
        home_score_first_half: null,
        home_score_second_half: null,
        home_score_fulltime: null,
        away_team_id: null,
        away_team_name: null,
        away_score_first_half: null,
        away_score_second_half: null,
        away_score_fulltime: null,
        region_id: null,
        region_name: null,
        category_id: null,
        category_name: null,
        competition_id: null,
        competition_name: null,
        markets: [], // {type_id:number, type_name:string, type_explainer:string|null, name:string, price:number, handicap:number|null, probability:number|null}[]
        metadata: null, // JSON raw game data
    };

    // parse markets
    let v;
    const markets = [];
    if (Array.isArray(game.odds)) {
        for (const a of game.odds) {
            if (!Array.isArray(a.odds)) continue;
            for (const b of a.odds) {
                markets.push({
                    type_id: Number(a.sub_type_id),
                    type_name: a.name,
                    type_explainer: null,
                    name: b.display,
                    price: Number(Number(b.odd_value).toFixed(2)),
                    handicap: /\d/.test(v = String(b.parsed_special_bet_value?.total ?? '')) ? Number(Number(v).toFixed(1)) : null,
                    probability: null,
                });
            }
        }
    }

    // NOTE: In betika standardized record object, the following fields will always be null (this data is not available): `home_team_id, away_team_id, region_id, region_name, category_id, competition_id`.
    // populate result
    result.match_id = (v = Number(game.parent_match_id));
    result.match_url = `https://www.betika.com/en-ke/m/${v}`;
    result.start_time = _dtime(game.start_time).substring(0, 16); // YYYY-MM-DD HH:mm
    result.home_team_id = null;
    result.home_team_name = game.home_team;
    result.home_score_first_half = null;
    result.home_score_second_half = null;
    result.home_score_fulltime = null;
    result.away_team_id = null;
    result.away_team_name = game.away_team;
    result.away_score_first_half = null;
    result.away_score_second_half = null;
    result.away_score_fulltime = null;
    result.region_id = null;
    result.region_name = null;
    result.category_id = null;
    result.category_name = game.category ?? null;
    result.competition_id = null;
    result.competition_name = game.competition_name ?? null;
    result.markets = markets;
    result.metadata = JSON.stringify(game);
    return result;
}

// One match's detail (the same request the day walk makes per game), merged
// over `base` - the list item on the day walk, or, on the due-queue path,
// the list-only fields rebuilt from our own matches row. Throws on failure;
// callers isolate it per match.
export async function fetchBetikaGame(base, { timeout } = {}) {
    const { data } = await BetikaClient.get('/match?parent_match_id=' + base.parent_match_id,
        timeout ? { timeout } : undefined);
    const {odds: _, ...rest} = base;
    return parseBetikaGame({...rest, ...Object(data.meta), odds: data.data});
}

// Due-queue path (src/odds-due.js): `rows` = [{ provider_match_id,
// home_team_name, away_team_name, start_local ('YYYY-MM-DD HH:mm:ss' EAT),
// competition_name, category_name }]. Betika's detail endpoint carries odds
// and meta, not the list fields, so those come from the row we already
// store - exactly what the day walk would have written. Returns
// { games, failures }.
export async function fetchBetikaGamesByIds(rows, { parallel = 5, timeout = 15_000 } = {}) {
    const games = [];
    let failures = 0;
    await _batch(Array.isArray(rows) ? rows : [], async (r, i) => {
        try {
            games[i] = await fetchBetikaGame({
                parent_match_id: r.provider_match_id,
                home_team: r.home_team_name,
                away_team: r.away_team_name,
                start_time: r.start_local,
                competition_name: r.competition_name,
                category: r.category_name,
            }, { timeout });
        } catch (e) {
            failures++;
            console.warn(`[betika] due detail fetch failed for match ${r?.provider_match_id}: ${e?.message ?? e}`);
        }
    }, parallel);
    return { games: games.filter(Boolean), failures };
}

// Fetch games with their available odds markets.
// `exclude_` (optional Set of provider match ids) skips already-completed
// matches before their per-game detail requests - fewer server hits.
export async function fetchBetikaGames(date_=null, exclude_=null) {
    // `limit` drives the list-page count: a 1694-game day is 34 pages at 50 vs 170 at 10,
    // each page separated by a 50ms sleep. Probed live 2026-07-21: the API honours 50 and
    // 100 exactly (identical response shape/keys, and a limit=100 walk returned the same
    // 116 unique parent_match_ids as a limit=10 walk, no overlap or gaps). Kept at 50
    // rather than 100 because the loop terminates on `len < limit` - if the server ever
    // silently caps page size below the requested value the day is truncated with no error,
    // and 50 captures most of the win while staying well inside the verified ceiling.
    const date = _date(date_), dt = _dtime(date).substring(0, 10), sub_type_id = 1, limit = 50;
    const dates = Object.fromEntries([...Array(8)].map((_, i) => [new Date(new Date().setDate(new Date().getDate() + i)).toISOString().substring(0, 10), i?i:-1]));
    const period = dates[dt];
    if (!period) {
        console.warn(`Unsupported date period: ${dt}`);
        return [];
    }
    console.debug(`Betika ${dt} (${period}) - Fetch games...`);
    const buffer = [];
    const _next = async (page = 1) => {
        const path = `/matches?page=${page}&limit=${limit}&tab=upcoming&sub_type_id=${sub_type_id}&sport_id=14,139&sort_id=2&period_id=${period}&esports=false`;
        // A page whose body carries no `data` array must NEVER be read as an
        // empty page. `Array.isArray(data.data) ? data.data : []` used to do
        // exactly that, and because the loop terminates on `len < limit`, a
        // degraded 200 on page 3 of 10 returned the first two pages as if they
        // were the whole day - the same silent truncation that cost three days
        // of BetPawa odds on 2026-08-16 (docs/research/2026-08-19-odds-
        // durability-and-outage-damage.md), still present here. Retried with
        // the same bounded backoff as BetPawa/apisports, then thrown, so
        // `done` can only ever be computed from a page we actually read.
        // Betika DOES report a genuinely empty day as `data: []` (probed live),
        // which stays usable and simply ends the walk.
        const arr = await withRetry(async () => {
            const { data } = await BetikaClient.get(path);
            const outcome = dataPageOutcome(data);
            if (outcome.status === 'malformed') {
                throw Object.assign(
                    new Error(`Betika list page malformed response body (page=${page})`),
                    { malformedBody: true },
                );
            }
            return outcome.items;
        }, { tries: 4, base: 1500, isRetryable: e => isRetryableApiError(e) || e?.malformedBody === true });
        const len = arr.length;
        buffer.push(...arr);
        if (len < limit) return buffer;
        await new Promise(r => setTimeout(r, 50));
        return _next(++page);
    };
    let items = await _next();
    console.debug(`Betika ${dt} - Found ${items.length} games...`);
    if (exclude_ instanceof Set && exclude_.size) {
        const before = items.length;
        items = items.filter(g => !exclude_.has(Number(g.parent_match_id)));
        if (items.length < before) console.debug(`Betika ${dt} - Skipped ${before - items.length} completed games (no detail requests).`);
    }

    // One bad match's detail fetch must not discard the whole already-fetched
    // day: `_batch` rejects entirely on the first uncaught error (src/utils.js),
    // which used to abort the rest of the day's detail fetches on a single
    // transient blip. Each match's fetch+parse is now its own guarded step: a
    // failure is logged and skipped, the rest of the day proceeds, and the
    // sparse `games` array (skipped indices left undefined) is compacted
    // before returning.
    const games = [];
    let detailFailures = 0;
    const tick = _progress(`Betika ${dt} - details`);
    await _batch(items, async (g, i, len) => {
        try {
            games[i] = await fetchBetikaGame(g);
        } catch (e) {
            detailFailures++;
            console.warn(`[betika] detail fetch failed for match ${g.parent_match_id}: ${e?.message ?? e}`);
        }
        tick(len);
    }, 10);
    const results = games.filter(Boolean);
    console.debug(`Betika ${dt} - ${results.length} games, ${detailFailures} detail failures`);
    return results;
}
