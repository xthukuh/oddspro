import { providerEnabled } from './provider-rules.js';
import { effective } from '../settings.js';
import { emptyPastDays } from './day-rules.js';
import { db } from './connection.js';
import { discoverMarketColumns, canonicalMarket, marketIdentity, isKnownMarketKey } from '../markets.js';
import { h2hSummary, formatGoals } from './prematch-calc.js';
import { parseFilterList } from './filter-csv.js';
import { redactRecordForRole, stripDetails, isCoarseKey, CONFIDENCE_STEP } from './access-rules.js';
import { getMeta } from '../meta.js';
import { coverageFor } from '../notices.js';
import { leanRecord, resolveMarketSelection } from './lean-rules.js';

// Read-side query layer over the warehouse for Phase 6 visualization.
// Serves both the `export` CSV action and the :3001 API. Only correlated
// records (matches with a canonical fixture) are considered.

// Hard ceiling on an unpaged (`per_page: 'all'`) selection. The web table is
// unpaginated BY DATE - a busy date is a few hundred rows - so this never binds
// in real use, but it bounds `?date=all&per_page=all`, which an unauthenticated
// caller could otherwise use to pull the entire warehouse through the Node heap.
const MAX_UNPAGED = 3000;

// Fixture statuses that carry a final result (usable for H2H history)
const RESULT_STATUSES = ['FT', 'AET', 'PEN', 'AWD', 'WO'];

// Terminal statuses (mirrors the results action): the game is over or dead,
// so its match is no longer a viable betting option.
const TERMINAL_STATUSES = [...RESULT_STATUSES, 'CANC', 'ABD'];

// Base row fields: SQL expression + type drive sorting, filtering and
// value coercion. `raw` marks computed expressions (vs plain columns).
const BASE_FIELDS = {
    api_id: { sql: 'f.id', type: 'number' },
    provider: { sql: 'm.provider', type: 'string' },
    start_time: { sql: 'm.start_time', type: 'datetime' },
    fixture: { sql: "CONCAT(m.home_team_name, ' - ', m.away_team_name)", raw: true, type: 'string' },
    home_team: { sql: 'm.home_team_name', type: 'string' },
    away_team: { sql: 'm.away_team_name', type: 'string' },
    goals: {
        sql: "(CASE WHEN f.status IN ('FT','AET','PEN','AWD','WO') THEN m.home_score_fulltime + m.away_score_fulltime END)",
        raw: true, type: 'number',
    },
    league: { sql: 'l.name', type: 'string' },
    status: { sql: 'f.status', type: 'string' },
    // Over 2.5 hot picks (fixture_predictions is 1:1 per fixture; LEFT JOIN
    // in queryRecords). `hot eq 1` filters to picks; rows without a ledger
    // entry are NULL, not 0.
    hot: { sql: 'fp.hot', type: 'number' },
    hot_score: { sql: 'fp.score', type: 'number' },
    // "Tip" column sorts/filters by its blended confidence (0..1); `like`
    // conditions match the tip market TEXT instead (what the cell displays)
    tip: { sql: 'fp.tip_confidence', like_sql: 'fp.tip_market', type: 'number' },
    // The Pick (key `banker`, shown as "Tip"; src/db/pick-rules.js): one
    // market per game at 1.50-2.20. Sorts/filters by OUR calibrated win chance
    // - the number the cell shows - and `like` matches the market TEXT,
    // mirroring the tip pair above. Rows from before 2026-10-16 carry no
    // calibrated chance (the retired Banker), so they sink on a sort.
    banker: { sql: 'fp.tip_banker_cal', like_sql: 'fp.tip_banker_market', type: 'number' },
    banker_price: { sql: 'fp.tip_banker_price', type: 'number' },
    // Odds refresh time / betting-closed time ("Locked At" = completed_at)
    updated_at: { sql: 'm.updated_at', type: 'datetime' },
    locked_at: { sql: 'm.completed_at', type: 'datetime' },
};

// Static pre-match STATS columns (dynamic post-match stat types are appended
// from fixture_statistics by `columnCatalog`). Display-only: not sortable.
const STAT_COLUMNS = [
    { key: 'league', label: 'League', default: true },
    { key: 'season', label: 'Season', default: true },
    { key: 'round', label: 'Round', default: true },
    { key: 'home_rank', label: 'Home Rank', default: true },
    { key: 'home_form', label: 'Home Form', default: true },
    { key: 'away_rank', label: 'Away Rank', default: true },
    { key: 'away_form', label: 'Away Form', default: true },
    { key: 'h2h', label: 'H2H (W-D-L)', default: true },
    // Rolling-goals aggregates - snapshot-only (null without a fixture_prematch
    // row): live-deriving them from pre-backfill local history would show
    // misleading lows. Rendered compact: "gf/ga (avg total per game)".
    { key: 'h2h_count', label: 'Meetings', default: true },
    { key: 'home_goals_h2h', label: 'H Goals vs Opp', default: true },
    { key: 'away_goals_h2h', label: 'A Goals vs Opp', default: true },
    { key: 'home_goals_oth', label: 'H Goals vs Others', default: true },
    { key: 'away_goals_oth', label: 'A Goals vs Others', default: true },
];

const FILTER_OPS = {
    eq: (q, col, v) => q.where(col, v),
    ne: (q, col, v) => q.whereNot(col, v),
    gt: (q, col, v) => q.where(col, '>', v),
    gte: (q, col, v) => q.where(col, '>=', v),
    lt: (q, col, v) => q.where(col, '<', v),
    lte: (q, col, v) => q.where(col, '<=', v),
    like: (q, col, v) => q.where(col, 'like', `%${v}%`),
    'not-contains': (q, col, v) => q.where(col, 'not like', `%${v}%`),
    // `v` is a coerced array (see _coerceList); NULL rows drop (NOT IN semantics)
    in: (q, col, v) => q.whereIn(col, v),
    'not-in': (q, col, v) => q.whereNotIn(col, v),
};

// Text/set ops resolve to a base field's `like_sql` text target (e.g. tip ->
// fp.tip_market) instead of its numeric sort target, and their values stay text.
const TEXT_TARGET_OPS = new Set(['like', 'not-contains', 'in', 'not-in']);

// Column-to-column comparison operators for `{key, op, col}` filters
// (RHS is another column, not a literal); text/set ops intentionally excluded.
const COL_OPS = { eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };

// Catalog-gated pivot allow-list (2026-07-17 perf pass): the market keys of
// the last catalog computed IN THIS PROCESS. Every web consumer of
// row.markets resolves keys through /api/columns' catalog, so pivoting
// anything beyond it (~84% of a busy date's payload: below-coverage
// period-tagged/team-total/combo keys) was pure waste - 698 KB raw and a
// 10.5K-element DOM per the 2026-07-16 audit. null (no catalog computed yet:
// CLI export, pre-warm boot window) = full pivot, the pre-trim behavior; the
// serve process computes it at boot + every 30s via the A5 catalog warm.
// `?markets=all` on /api/records bypasses the gate per request.
let _pivotAllowed = null;
// The catalog's default-enabled market keys (same lifecycle as _pivotAllowed):
// what a fresh browser shows, so the lean `markets=default` slot resolves to
// them and the warm keeper can warm exactly that slot.
let _pivotDefaults = null;
const _setCatalogGates = markets => {
    _pivotAllowed = new Set(markets.map(c => c.key));
    _pivotDefaults = new Set(markets.filter(c => c.default).map(c => c.key));
};

// Parse a request's `markets` parameter against the live catalog gates
// (pure rules in lean-rules.js). The route keys its memo on `canonical`.
// Loads the catalog first when no gate is set yet (the boot window before
// the warm keeper's first pass), or 'default' would resolve to no columns.
export async function marketSelection(param) {
    if (!_pivotAllowed) await columnCatalogFromMeta();
    return resolveMarketSelection(param, _pivotAllowed, _pivotDefaults);
}

// Catalog scan batch size: type_names per odds_markets aggregate query.
//
// The coverage aggregate used to run as ONE statement over the whole table
// (11.0M rows) and the shared live host killed it every single time
// (PROTOCOL_CONNECTION_LOST at ~18.7s; 17 `[auto] meta write failed` lines in
// the live stderr on 2026-08-30). That is why meta.column_catalog froze at
// 2026-08-22 and stayed frozen for nine days: the b4cf3ed warm fix moved every
// READER onto the stored copy, so the only remaining writer was a query that
// could never finish, and the staleness was invisible.
//
// Batching by an EXPLICIT list of type_names - rather than by a match_id range
// or a keyset cursor - is deliberate, both alternatives were measured and
// rejected on the live host:
//   - a match_id range cannot use odds_markets_catalog_index
//     (type_name,name,handicap,match_id): match_id is the LAST column, so
//     there is no usable prefix and a 5,000-id window still took 16.9s, no
//     better than the full scan it replaced;
//   - a keyset cursor on type_name is silently LOSSY: `type_name > ?` compares
//     under utf8mb4_unicode_ci while the JS boundary check compares exactly,
//     so collation-equal variants get skipped entirely - it returned 201,390
//     of the true 220,755 tuples.
// SQL's own DISTINCT collapses each collation class to a single
// representative, so every class lands in exactly one batch and the fold is
// exact by construction rather than by luck. Measured live 2026-08-31:
// 220,755 tuples, identical to the single-statement ground truth, in 37
// queries, 16.3s total, worst query 3.7s - a 5x margin under the kill.
const CATALOG_TYPE_BATCH = 1000;

// Batched replacement for the aggregate above. Same rows, same
// count(distinct match_id) semantics, bounded per-statement cost so no single
// query is long enough for the host to reset the connection.
async function _marketCoverageRows() {
    const names = (await db('odds_markets').distinct('type_name').orderBy('type_name'))
        .map(r => r.type_name);
    const out = [];
    for (let i = 0; i < names.length; i += CATALOG_TYPE_BATCH) {
        const rows = await db('odds_markets')
            .select('type_name', 'name', 'handicap')
            .countDistinct({ matches: 'match_id' })
            .whereIn('type_name', names.slice(i, i + CATALOG_TYPE_BATCH))
            .groupBy('type_name', 'name', 'handicap');
        for (const r of rows) out.push(r);
    }
    return out;
}

// Column catalog consumed by the settings modal (and the CSV default set).
// `providers` is discovered from the warehouse so newly-integrated bookmakers
// appear in the settings UI without frontend changes.
export async function columnCatalog() {
    const types = await db('fixture_statistics').distinct('type').orderBy('type');
    const providers = await db('matches').distinct('provider').orderBy('provider');
    // Per-distinct-tuple match coverage feeds discoverMarketColumns' coverage
    // threshold (see src/markets.js) - it aggregates this per canonical key,
    // not per raw (type_name,name,handicap) tuple.
    const marketRows = await _marketCoverageRows();
    const markets = discoverMarketColumns(marketRows); // already carries sortable/filterable
    _setCatalogGates(markets);
    return {
        providers: providers.map(p => p.provider),
        base: Object.keys(BASE_FIELDS).map(key => ({ key, sortable: true, filterable: true })),
        markets,
        stats: [
            ...STAT_COLUMNS.map(c => ({ ...c, sortable: false, filterable: false })),
            ...types.map(({ type }) => ({
                key: `fs:${type}`, label: `${type} (H/A)`, default: false,
                sortable: false, filterable: false,
            })),
        ],
    };
}

// Multi-instance variant: the live host runs three concurrent server
// processes, but only the writer (src/db/lease.js's isWriter()) ever needs to
// run the odds_markets/fixture_statistics scan above - it persists the result
// to shared meta on every ok refresh (src/auto-refresh.js's
// _storeColumnCatalog). Every instance can serve THAT stored catalog instead
// of repeating the scan, so /api/columns and the follower catalog warm both
// call this rather than columnCatalog() directly.
// A bookmaker that is switched off is dropped from `providers` here, at read
// time, so no provider option ever offers it.
export async function columnCatalogFromMeta() {
    const offered = c => ({ ...c, providers: (c.providers ?? []).filter(id => providerEnabled(id, effective)) });
    const stored = await getMeta('column_catalog');
    if (stored?.markets) { _setCatalogGates(stored.markets); return offered(stored); }
    return offered(await columnCatalog()); // first boot ever / meta empty: compute (writer will persist on its next ok)
}

// Past days on which the table shows nothing, for the calendar. Same rule as
// queryRecords: linked matches only, dated by m.start_time. CURDATE() runs in
// the +03:00-pinned session, so "past" means before today in EAT.
export async function emptyRecordDays() {
    const [[{ today }], rows] = await Promise.all([
        db.select(db.raw("DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today")),
        db('matches as m')
            .join('fixtures as f', 'f.id', 'm.fixture_id')
            .where('m.start_time', '<', db.raw('CURDATE()'))
            .groupBy('day')
            .select(db.raw("DATE_FORMAT(m.start_time, '%Y-%m-%d') AS day")),
    ]);
    return { empty: emptyPastDays(rows.map(r => r.day), today) };
}

// Resolve a sort/filter key to an orderable SQL target, adding a LEFT JOIN
// pivot subquery per referenced market column (one join per key, reused).
// `op` is the filter operator: a base field with a `like_sql` text target
// resolves there for `like` conditions (e.g. tip -> fp.tip_market).
// `coarse` (a redacted tier): the access-rules COARSE_FIELDS keys resolve to
// their bucket, ROUND(col / step) * step, so a filter or sort can never read
// finer than the payload the same caller receives.
function _sqlTarget(query, key, joined, op = null, coarse = false) {
    const base = BASE_FIELDS[key];
    if (base) {
        if (TEXT_TARGET_OPS.has(op) && base.like_sql) return base.like_sql;
        if (coarse && isCoarseKey(key)) return db.raw(`ROUND(${base.sql} / ?) * ?`, [CONFIDENCE_STEP, CONFIDENCE_STEP]);
        return base.raw ? db.raw(base.sql) : base.sql;
    }
    // Base fields handled above; stats (fs:) are display-only (never sort/
    // filterable). Any other key must be a market key marketIdentity() can
    // resolve to a REAL WHERE: isKnownMarketKey rejects the exact set that would
    // hit marketIdentity's non-throwing catch-all (branch 7), so an unknown key
    // still returns null -> queryRecords throws a TypeError -> server 400. This
    // intentionally also accepts below-threshold / filter-only raw: keys: they
    // build valid pivots, making filter-only markets API-filterable per the
    // design (the M2 UI just doesn't offer them as columns).
    if (!key || key.startsWith('fs:')) return null;
    if (!isKnownMarketKey(key)) return null;
    let alias = joined.get(key);
    if (!alias) {
        alias = `mk${joined.size}`;
        joined.set(key, alias);
        const sub = marketIdentity(db('odds_markets'), key)
            .where('is_stale', 0) // dead odds never drive sort/filter
            .groupBy('match_id')
            .select('match_id')
            .min('price as price')
            .as(alias);
        query.leftJoin(sub, `${alias}.match_id`, 'm.id');
    }
    return `${alias}.price`;
}

// mysql2 may return JSON columns as objects or strings depending on flags
function _json(value) {
    if (value == null || typeof value === 'object') return value ?? null;
    try {
        return JSON.parse(value);
    } catch {
        return null;
    }
}

// Coerce a filter value by field type (market columns are numeric prices).
// `like`/`not-contains` values stay text (string-contains works on any column);
// numeric comparisons reject unparsable input - mysql2 would otherwise serialize
// NaN as a bare SQL token ("Unknown column 'NaN'").
function _coerce(key, value, op) {
    const type = BASE_FIELDS[key]?.type ?? 'number';
    if (op === 'like' || op === 'not-contains' || type !== 'number') return String(value);
    const n = Number(value);
    if (Number.isNaN(n)) {
        throw new TypeError(`Invalid numeric filter value for ${key}: ${JSON.stringify(value)}`);
    }
    return n;
}

// Coerce an `in` / `not-in` CSV value into an array of typed items. Items are
// text when the field routes to a text target (tip's like_sql) or is a string
// column; numeric otherwise (markets, numeric base fields) - same NaN guard as
// _coerce. An empty list is rejected (would match nothing / everything).
function _coerceList(key, value, op) {
    const items = parseFilterList(value);
    if (!items.length) {
        throw new TypeError(`Empty ${op} list for ${key}: ${JSON.stringify(value)}`);
    }
    const base = BASE_FIELDS[key];
    const text = base ? (base.like_sql != null || base.type !== 'number') : false;
    if (text) return items.map(String);
    return items.map(it => {
        const n = Number(it);
        if (Number.isNaN(n)) {
            throw new TypeError(`Invalid numeric filter item for ${key}: ${JSON.stringify(it)}`);
        }
        return n;
    });
}

// Query correlated records: paginated + multi-sort + filtered.
//   date: 'YYYY-MM-DD' | Date | null (null = all dates)
//   sort: [{key, dir:'asc'|'desc'}] over base fields + market columns
//   filters: [{key, op, value}] with ops eq/ne/gt/gte/lt/lte/like/not-contains
//   /in/not-in (in/not-in take a CSV-list value via parseFilterList)
//   completed: false hides concluded games (terminal fixture status or a
//   completed match) - the web "Show completed games" settings toggle
//   providers: array limiting rows to those bookmakers (default: all)
//   per_page: 'all' disables pagination (the web table shows a whole date)
//   markets: 'all' pivots every stored non-filter-only market key (the
//   pre-trim behavior); default gates the pivot on the catalog allow-list; a
//   Set pivots only those keys (the lean web path, see marketSelection) and
//   the body then lists every catalog key the day carries as `market_keys`,
//   so the Settings picker still offers columns that were not shipped
//   lean: drop the popover-only fields and compact tip_breakdown per row
//   (src/db/lean-rules.js); the full row is GET /api/records/detail/:id
export async function queryRecords({ date = null, page = 1, per_page = 50, sort = [], filters = [], completed = true, providers = null, access = null, markets = null, slimDetails = false, lean = false } = {}) {
    const unpaged = per_page === 'all';
    page = unpaged ? 1 : Math.max(1, Number(page) || 1);
    per_page = unpaged ? 0 : Math.min(500, Math.max(1, Number(per_page) || 50));

    // ONE derivation of "which day is this query about", used by both the SQL
    // filter and the coverage block. They used to compute it separately and
    // disagreed between 00:00 and 03:00 EAT, so a dateless call could return
    // yesterday's rows under today's coverage verdict. This does NOT change
    // the SQL filter's existing UTC-versus-EAT semantics (a `Date` still
    // reports its UTC day) - that behaviour predates this branch and altering
    // it would change which rows every existing caller gets. The defect fixed
    // here is the two derivations DISAGREEING, not the choice of derivation.
    const dayKey = date == null
        ? null
        : (date instanceof Date ? date.toISOString().slice(0, 10) : String(date).slice(0, 10));

    const query = db('matches as m')
        .join('fixtures as f', 'f.id', 'm.fixture_id') // inner join = correlated only
        .join('leagues as l', 'l.id', 'f.league_id')
        // Canonical API-Football team names (fixtures stores only ids);
        // LEFT JOIN so a missing team row can never drop a match.
        .leftJoin('teams as th', 'th.id', 'f.home_team_id')
        .leftJoin('teams as ta', 'ta.id', 'f.away_team_id')
        // 1:1 (fp PK = fixture_id): never multiplies the m.id count/pagination
        .leftJoin('fixture_predictions as fp', 'fp.fixture_id', 'f.id');
    if (date) {
        query.whereBetween('m.start_time', [`${dayKey} 00:00:00`, `${dayKey} 23:59:59`]);
    } else if (access && !access.canFuture) {
        // Guest all-dates ceiling (Phase 8): whole days up to and including
        // today, consistent with the per-date rule (dates beyond today 403 in
        // the route via guestDateAllowed). CURDATE() runs in the +03:00-pinned
        // session, so it names the same EAT day the stored kickoffs use; a
        // plain start_time range keeps the query index-friendly.
        query.where('m.start_time', '<', db.raw('DATE_ADD(CURDATE(), INTERVAL 1 DAY)'));
    }
    if (!completed) {
        // Same "game is over" definition as the availability flag: terminal
        // fixture status, or the match completed (incl. the 4h fallback)
        query.whereNotIn('f.status', TERMINAL_STATUSES).whereNull('m.completed_at');
    }
    if (Array.isArray(providers) && providers.length) {
        query.whereIn('m.provider', providers);
    }

    const joined = new Map();
    const coarse = !!access && !access.fullDetail;
    for (const f of Array.isArray(filters) ? filters : []) {
        const target = _sqlTarget(query, f?.key, joined, f?.op, coarse);
        if (!target) throw new TypeError(`Invalid filter: ${JSON.stringify(f)}`);
        if (f?.col != null) {
            // Column-to-column comparison: the RHS resolves like the LHS
            // (sharing market joins) and binds as an identifier (??), never
            // a value. SQL NULL semantics drop rows missing either side.
            const op = COL_OPS[f?.op];
            const rhs = _sqlTarget(query, f.col, joined, null, coarse);
            if (!op || !rhs) throw new TypeError(`Invalid filter: ${JSON.stringify(f)}`);
            query.where(target, op, typeof rhs === 'string' ? db.raw('??', [rhs]) : rhs);
        } else {
            const apply = FILTER_OPS[f?.op];
            if (!apply) throw new TypeError(`Invalid filter: ${JSON.stringify(f)}`);
            const value = (f.op === 'in' || f.op === 'not-in')
                ? _coerceList(f.key, f.value, f.op)
                : _coerce(f.key, f.value, f.op);
            apply(query, target, value);
        }
    }

    const [{ total }] = await query.clone().count('m.id as total');

    for (const s of Array.isArray(sort) ? sort : []) {
        const target = _sqlTarget(query, s?.key, joined, null, coarse);
        if (!target) throw new TypeError(`Invalid sort key: ${JSON.stringify(s?.key)}`);
        query.orderBy(target, s.dir === 'desc' ? 'desc' : 'asc');
    }
    query.orderBy('m.start_time').orderBy('f.id').orderBy('m.provider');

    // `per_page: 'all'` exists for the web table, which loads ONE date at a
    // time (a busy date is a few hundred rows). Without a ceiling the same
    // parameter combined with `date=all` is a one-request denial of service: an
    // unauthenticated GET makes _hydrate materialize the whole warehouse's
    // odds_markets rows as JS objects, then JSON-stringify and gzip them into
    // the response cache. The cap keeps the escape hatch for real use and
    // bounds the hostile case; `truncated` tells the caller it was applied.
    if (!unpaged) query.offset((page - 1) * per_page).limit(per_page);
    else query.limit(MAX_UNPAGED);
    const rows = await query.select(RECORD_COLUMNS);

    const subset = markets instanceof Set;
    const marketKeys = subset ? new Set() : null;
    const hydrated = await _hydrate(rows, markets === 'all' ? null : (subset ? markets : _pivotAllowed), marketKeys);
    // Redacted tiers (guests) lose the internal reasoning per row - pure
    // redactRecordForRole; full tiers (and access:null callers - the CLI/CSV
    // export and AUTH_ENABLED=0 installs) get the rows untouched.
    // Redacted tiers first; then the API_DETAILS=off slim (stripDetails, no
    // confidence quantizing) for the remaining full-detail web tiers. CLI/CSV
    // and machine-bearer callers pass access:null AND slimDetails:false, so
    // data consumers always get complete rows.
    const tiered = access && !access.fullDetail
        ? hydrated.map(r => redactRecordForRole(r, access.role))
        : (slimDetails && access ? hydrated.map(stripDetails) : hydrated);
    // Lean runs after the tier's redaction, so it can only remove data.
    const data = lean ? tiered.map(leanRecord) : tiered;
    return {
        data,
        ...(marketKeys ? { market_keys: [...marketKeys].sort() } : {}),
        ...(lean ? { lean: true } : {}),
        total: Number(total),
        page,
        per_page: unpaged ? data.length : per_page,
        pages: unpaged ? 1 : Math.max(1, Math.ceil(Number(total) / per_page)),
        // Data-quality tag for humans and machines alike. Synchronous memo
        // read (src/notices.js), so this costs no query. `date: null` is the
        // all-dates view, which has no single day to judge. Uses the SAME
        // `dayKey` the SQL filter above used, so the two can never disagree
        // about which day this response is about (see the dayKey comment).
        coverage: date ? coverageFor(dayKey) : { status: 'ok', confirmed: true, notices: [] },
        ...(unpaged && Number(total) > MAX_UNPAGED ? { truncated: true, limit: MAX_UNPAGED } : {}),
    };
}

// The one select list behind a record row (queryRecords and recordDetail),
// so a detail read can never disagree with the row it extends.
const RECORD_COLUMNS = [
    'm.id as match_id', 'f.id as api_id', 'm.provider', 'm.start_time', 'm.match_url',
    'm.updated_at', 'm.completed_at',
    'm.home_team_name', 'm.away_team_name',
    'm.home_score_fulltime', 'm.away_score_fulltime', 'm.sides_swapped',
    'l.name as league_name', 'l.country as league_country',
    'f.status', 'f.elapsed', 'f.season', 'f.round', 'f.league_id', 'f.kickoff',
    'f.home_team_id', 'f.away_team_id',
    'th.name as api_home', 'ta.name as api_away',
    'fp.hot', 'fp.score as hot_score', 'fp.outcome as hot_outcome',
    'fp.ai_reason as hot_ai_reason', 'fp.signals as hot_signals',
    'fp.ai_review as hot_ai_review',
    'fp.tip_market', 'fp.tip_price', 'fp.tip_confidence', 'fp.tip_outcome',
    'fp.tip_breakdown', 'fp.tip_skip_reason', 'fp.tip_ai_verdict', 'fp.tip_ai_reason',
    'fp.tip_ai_review',
    'fp.tip_banker_market', 'fp.tip_banker_price', 'fp.tip_banker_prob',
    'fp.tip_banker_cal', 'fp.tip_banker_outcome',
];

// The fields a lean row leaves out, for ONE match: what TipPopover and the
// H2H tooltip read when they open (GET /api/records/detail/:matchId). Same
// select, same hydrate, same tier redaction as queryRecords, so a tier sees
// exactly what its full /api/records row would carry, never more. `day` (the
// row's EAT day) lets the route apply the guest date gate. Null when the
// match does not exist or is not correlated.
export async function recordDetail(matchId, { access = null, slimDetails = false } = {}) {
    const row = await db('matches as m')
        .join('fixtures as f', 'f.id', 'm.fixture_id')
        .join('leagues as l', 'l.id', 'f.league_id')
        .leftJoin('teams as th', 'th.id', 'f.home_team_id')
        .leftJoin('teams as ta', 'ta.id', 'f.away_team_id')
        .leftJoin('fixture_predictions as fp', 'fp.fixture_id', 'f.id')
        .where('m.id', matchId)
        .first([...RECORD_COLUMNS, db.raw("DATE_FORMAT(m.start_time, '%Y-%m-%d') as day")]);
    if (!row) return null;
    const [hydrated] = await _hydrate([row], _pivotAllowed);
    const r = access && !access.fullDetail
        ? redactRecordForRole(hydrated, access.role)
        : (slimDetails && access ? stripDetails(hydrated) : hydrated);
    return {
        match_id: r.match_id,
        api_id: r.api_id,
        day: row.day,
        tip_breakdown: r.tip_breakdown ?? null,
        hot_signals: r.hot_signals ?? null,
        hot_review: r.hot_review ?? null,
        tip_ai_review: r.tip_ai_review ?? null,
        h2h_meetings: r.h2h_meetings ?? [],
        h2h_count: r.h2h_count ?? null,
    };
}

// Raw head-to-head meeting list for the web tooltip. Same row rules as
// h2hSummary (either venue, scored, kickoff strictly before this fixture's),
// newest first, capped: whole-date responses carry one list per row. Note
// the frozen snapshot's h2h_count can exceed this live-derived list after
// later history backfills - the tooltip's "+N more" line covers the gap.
const H2H_MEETINGS_MAX = 10;
function _h2hMeetings(h2h, r, homeName, awayName) {
    const p = n => String(n).padStart(2, '0');
    return h2h
        .filter(f => ((f.home_team_id === r.home_team_id && f.away_team_id === r.away_team_id)
            || (f.home_team_id === r.away_team_id && f.away_team_id === r.home_team_id))
            && f.ft_home != null && f.ft_away != null
            && new Date(f.kickoff).getTime() < new Date(r.kickoff).getTime())
        .sort((a, b) => new Date(b.kickoff).getTime() - new Date(a.kickoff).getTime())
        .slice(0, H2H_MEETINGS_MAX)
        .map(f => {
            const d = new Date(f.kickoff);
            return {
                date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
                home: f.home_team_id === r.home_team_id ? homeName : awayName,
                away: f.away_team_id === r.away_team_id ? awayName : homeName,
                score: `${f.ft_home}-${f.ft_away}`,
            };
        });
}

// Attach odds pivot, pre-match stats (frozen fixture_prematch snapshot when
// present, live standings/H2H derivation otherwise) and fixture statistics.
// `allowed` (Set|null): catalog market-key allow-list gating the pivot -
// null pivots everything non-filter-only (CLI / pre-catalog / markets=all).
// `seen` (Set|null): collects every catalog-allowed key present on the day,
// including keys outside `allowed` - the lean body's market_keys.
async function _hydrate(rows, allowed = null, seen = null) {
    if (!rows.length) return [];
    const matchIds = rows.map(r => r.match_id);
    const fixtureIds = [...new Set(rows.map(r => r.api_id))];
    const teamIds = [...new Set(rows.flatMap(r => [r.home_team_id, r.away_team_id]))];

    // Odds -> canonical market columns. Fresh and stale rows pivot into
    // separate maps (stale = vanished from the latest bookmaker update;
    // last-seen price kept for display). Fresh row count (ALL markets, not
    // just canonical) feeds the per-match availability flag. Keyed by
    // canonicalMarket() (M2 Task 4): pivots 'column' + 'grouped' families
    // (canonical + BTTS/DNB/odd-even/team-totals/combos/HT-FT/...), skipping
    // 'filter-only' markets (correct_score, raw: passthrough) plus - since the
    // 2026-07-17 perf pass - anything outside the catalog allow-list (below-
    // coverage keys the UI can't offer). Skipped markets stay stored +
    // SQL-filterable via marketIdentity; they are just never pivoted.
    const odds = await db('odds_markets').whereIn('match_id', matchIds)
        .select('match_id', 'type_name', 'name', 'price', 'handicap', 'is_stale');
    const marketsByMatch = new Map(), staleByMatch = new Map(), freshCounts = new Map();
    for (const o of odds) {
        if (!o.is_stale) freshCounts.set(o.match_id, (freshCounts.get(o.match_id) ?? 0) + 1);
        const m = canonicalMarket(o);
        if (m.columnizable === 'filter-only') continue;
        if (seen && (!_pivotAllowed || _pivotAllowed.has(m.key))) seen.add(m.key);
        // Catalog gate (perf): keys the UI can never offer stay out of the
        // payload; SQL sort/filter on them still works via marketIdentity.
        if (allowed && !allowed.has(m.key)) continue;
        const map = o.is_stale ? staleByMatch : marketsByMatch;
        let obj = map.get(o.match_id);
        if (!obj) map.set(o.match_id, obj = {});
        obj[m.key] = Number(o.price);
    }

    // Frozen pre-match snapshots (preferred over live derivation when present)
    const snapshots = await db('fixture_prematch').whereIn('fixture_id', fixtureIds);
    const snapshot = new Map(snapshots.map(p => [p.fixture_id, p]));

    // Standings (rank/form) per league+season+team - live fallback for
    // fixtures that predate the snapshot feature
    const standings = await db('standings').whereIn('team_id', teamIds)
        .select('league_id', 'season', 'team_id', 'rank', 'form');
    const standing = new Map(standings.map(s => [`${s.league_id}:${s.season}:${s.team_id}`, s]));

    // H2H: finished fixtures between each row's team pair (either venue)
    const h2h = await db('fixtures')
        .whereIn('home_team_id', teamIds).whereIn('away_team_id', teamIds)
        .whereIn('status', RESULT_STATUSES)
        .select('home_team_id', 'away_team_id', 'ft_home', 'ft_away', 'kickoff');

    // Post-match statistics pivoted per fixture+team
    const fstats = await db('fixture_statistics').whereIn('fixture_id', fixtureIds)
        .select('fixture_id', 'team_id', 'type', 'value');
    const statByFixture = new Map();
    for (const s of fstats) {
        let obj = statByFixture.get(s.fixture_id);
        if (!obj) statByFixture.set(s.fixture_id, obj = new Map());
        let pair = obj.get(s.type);
        if (!pair) obj.set(s.type, pair = {});
        pair[s.team_id] = s.value;
    }

    return rows.map(r => {
        // Results are canonical: bookmaker scores are unreliable pre-match
        // (BetPawa reports 0-0), so only surface them once the fixture is final.
        const settled = RESULT_STATUSES.includes(r.status);
        // The stored score columns are in the CANONICAL fixture's orientation,
        // but `fixture`/`home_team`/`away_team` below are the BOOKMAKER's names.
        // When API-Football has since swapped the fixture's sides
        // (matches.sides_swapped, maintained by link.js's orientation
        // re-validation) those two disagree, and the row would render the result
        // backwards - "FC Annecy - FC Sion 4-0" for a game Sion won 4-0. Swap
        // here so names and score always tell the same story; `goals` is their
        // sum and so is unaffected either way.
        const swap = Boolean(r.sides_swapped);
        const rawH = settled ? r.home_score_fulltime : null, rawA = settled ? r.away_score_fulltime : null;
        const hs = swap ? rawA : rawH, as = swap ? rawH : rawA;
        // Snapshot rows win wholesale (presence of the row, not per-field ??):
        // a null snapshot rank means "no rank at kickoff" and must not drift
        // back to today's live standings.
        const p = snapshot.get(r.api_id);
        const sh = standing.get(`${r.league_id}:${r.season}:${r.home_team_id}`);
        const sa = standing.get(`${r.league_id}:${r.season}:${r.away_team_id}`);
        const stats = {};
        for (const [type, pair] of statByFixture.get(r.api_id) ?? []) {
            stats[`fs:${type}`] = `${pair[r.home_team_id] ?? '-'} / ${pair[r.away_team_id] ?? '-'}`;
        }
        // A stale price only shows where no fresh price shadows it
        const markets = marketsByMatch.get(r.match_id) ?? {};
        const markets_stale = { ...staleByMatch.get(r.match_id) };
        for (const key of Object.keys(markets_stale)) {
            if (key in markets) delete markets_stale[key];
        }
        // No longer a viable betting option: game over/dead or the latest
        // update carried no markets at all (completed matches keep their
        // last snapshot fresh, so status/completed_at decide for them).
        const available = !TERMINAL_STATUSES.includes(r.status)
            && !r.completed_at
            && (freshCounts.get(r.match_id) ?? 0) > 0;
        // Canonical team names for tooltips; fall back to bookmaker names
        const homeName = r.api_home ?? r.home_team_name;
        const awayName = r.api_away ?? r.away_team_name;
        return {
            match_id: r.match_id,
            api_id: r.api_id,
            provider: r.provider,
            // The CANONICAL kickoff wins whenever the match is linked (the same
            // rule the completion fallback follows): m.start_time is bookmaker
            // -provided and rewritten from the feed on every odds refresh, so a
            // reschedule the bookmaker never relists leaves it stale - 92 links
            // measured 60+ min adrift, displaying under a never-played date.
            // Day filtering stays on the indexed m.start_time; only the value
            // shown moves.
            start_time: r.kickoff ?? r.start_time,
            fixture: `${r.home_team_name} - ${r.away_team_name}`,
            fixture_api: r.api_home && r.api_away ? `${r.api_home} - ${r.api_away}` : null,
            home_team: r.home_team_name,
            away_team: r.away_team_name,
            match_url: r.match_url,
            score: hs != null && as != null ? `${hs}-${as}` : null,
            goals: hs != null && as != null ? hs + as : null,
            league: r.league_country ? `${r.league_country} - ${r.league_name}` : r.league_name,
            season: r.season ?? null,
            round: r.round ?? null,
            status: r.status,
            elapsed: r.elapsed ?? null,
            home_rank: p ? p.home_rank : sh?.rank ?? null,
            home_form: p ? p.home_form : sh?.form ?? null,
            away_rank: p ? p.away_rank : sa?.rank ?? null,
            away_form: p ? p.away_form : sa?.form ?? null,
            h2h: p ? p.h2h : h2hSummary(h2h, r),
            h2h_count: p?.h2h_count ?? null,
            h2h_meetings: _h2hMeetings(h2h, r, homeName, awayName),
            home_goals_h2h: p ? formatGoals(p.h2h_home_goals, p.h2h_away_goals, p.h2h_n) : null,
            away_goals_h2h: p ? formatGoals(p.h2h_away_goals, p.h2h_home_goals, p.h2h_n) : null,
            home_goals_oth: p ? formatGoals(p.home_oth_gf, p.home_oth_ga, p.home_oth_n) : null,
            away_goals_oth: p ? formatGoals(p.away_oth_gf, p.away_oth_ga, p.away_oth_n) : null,
            updated_at: r.updated_at,
            locked_at: r.completed_at ?? null,
            available,
            // Over 2.5 hot pick ledger (fixture_predictions LEFT JOIN)
            hot: !!r.hot,
            hot_score: r.hot_score == null ? null : Number(r.hot_score),
            hot_outcome: r.hot_outcome ?? null,
            hot_reason: r.hot_ai_reason ?? null,
            hot_review: _json(r.hot_ai_review),
            hot_signals: _json(r.hot_signals),
            tip_market: r.tip_market ?? null,
            tip_price: r.tip_price == null ? null : Number(r.tip_price),
            tip_confidence: r.tip_confidence == null ? null : Number(r.tip_confidence),
            tip_outcome: r.tip_outcome ?? null,
            tip_breakdown: _json(r.tip_breakdown),
            tip_skip_reason: r.tip_skip_reason ?? null,
            tip_ai_verdict: r.tip_ai_verdict ?? null,
            tip_ai_reason: r.tip_ai_reason ?? null,
            tip_ai_review: _json(r.tip_ai_review),
            tip_banker_market: r.tip_banker_market ?? null,
            tip_banker_price: r.tip_banker_price == null ? null : Number(r.tip_banker_price),
            tip_banker_prob: r.tip_banker_prob == null ? null : Number(r.tip_banker_prob),
            tip_banker_cal: r.tip_banker_cal == null ? null : Number(r.tip_banker_cal),
            tip_banker_outcome: r.tip_banker_outcome ?? null,
            markets,
            markets_stale,
            stats,
        };
    });
}
