import 'dotenv/config';
import { z } from 'zod';
import { DEFAULT_THRESHOLDS, LINE_THRESHOLDS, parseLinesCsv } from './db/goals-rules.js'; // zero-import module - no cycle
import { DEFAULT_TIP } from './db/tip-rules.js';
import { DEFAULT_SAFE, STRATEGIES } from './db/magic-rules.js'; // imports only perf-rules - no cycle
import { shouldMigrateOnBoot } from './db/migrate-rules.js'; // zero-import module - no cycle
import { DEFAULT_ODDS_TIERS } from './db/odds-refresh-rules.js'; // zero-import module - no cycle
import { DEFAULT_MAINTENANCE_MESSAGE } from './db/maintenance-rules.js'; // zero-import module - no cycle
import { DEFAULT_BLIND_FALLBACKS } from './db/ai-rules.js'; // zod-only module - no cycle

// A committed-but-blank .env line (`KEY=`, the .env.example shape) reaches zod
// as '' - treat that as unset for optional strings, else `.min(1).optional()`
// throws a ZodError at import and kills every CLI over a blank line unrelated
// to what's being run (M4).
const optionalStr = inner => z.preprocess(v => (v === '' ? undefined : v), inner);

// Boolean env flags parsed explicitly (z.coerce.boolean would treat "0"/"false"
// as true). One helper for every on/off knob (C1); default is '0' or '1'.
const boolStr = dflt => z.string().default(dflt).transform(v => ['1', 'true', 'yes'].includes(v.toLowerCase()));

// Environment schema - external data validated with zod (names match .env)
const EnvSchema = z.object({
    DB_HOST: z.string().default('127.0.0.1'),
    DB_PORT: z.coerce.number().int().positive().default(3306),
    DB_DATABASE: z.string().default('oddspro'),
    DB_USERNAME: z.string().default('root'),
    DB_PASSWORD: z.string().default(''),
    DB_CHARSET: z.string().default('utf8mb4'),
    DB_COLLATION: z.string().default('utf8mb4_unicode_ci'),
    X_APISPORTS_URL: z.string().url().default('https://v3.football.api-sports.io'),
    X_APISPORTS_KEY: z.string().min(1, 'X_APISPORTS_KEY is required (see .env.example)'),
    BETPAWA_BASE_URL: optionalStr(z.string().url().optional()),
    BETIKA_BASE_URL: optionalStr(z.string().url().optional()),
    // Collect Betika odds. Off by default (owner, 2026-12-24): its firewall
    // refuses the scraper. .env only, not an admin setting: while off, Betika
    // is not offered anywhere. See src/db/provider-rules.js.
    ODDS_BETIKA_ENABLED: boolStr('0'),
    APISPORTS_MIN_REMAINING: z.coerce.number().int().min(0).default(5),
    // Days either side of today API-Football will serve by date. 1 = the Free
    // plan (yesterday..tomorrow, live since 2026-11-05); 0 = no limit (paid).
    APISPORTS_DATE_WINDOW_DAYS: z.coerce.number().int().min(0).default(1),
    ENRICH_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(4),
    LINK_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.85),
    // Rolling windows for the pre-match goals aggregates (fixture_prematch)
    PREMATCH_TEAM_WINDOW: z.coerce.number().int().min(1).default(5),
    PREMATCH_H2H_WINDOW: z.coerce.number().int().min(1).default(5),
    // Over 2.5 hot picks: gate thresholds (defaults tuned by the backtest,
    // scripts/backtest-hotpicks.js) + optional Google Gemini AI adjudicator
    HOTPICK_TEAM_WINDOW: z.coerce.number().int().min(1).default(DEFAULT_THRESHOLDS.teamWindow),
    HOTPICK_MIN_GAMES: z.coerce.number().int().min(1).default(DEFAULT_THRESHOLDS.minGames),
    HOTPICK_MIN_OVER_RATE: z.coerce.number().min(0).max(1).default(DEFAULT_THRESHOLDS.minOverRate),
    HOTPICK_MIN_AVG_TOTAL: z.coerce.number().min(0).default(DEFAULT_THRESHOLDS.minAvgTotal),
    HOTPICK_MIN_IMPLIED_OVER: z.coerce.number().min(0).max(1).default(DEFAULT_THRESHOLDS.minImpliedOver),
    HOTPICK_H2H_MIN_OVER_RATE: z.coerce.number().min(0).max(1).default(DEFAULT_THRESHOLDS.h2hMinOverRate),
    // O/U lines the hot-pick evaluator scores per fixture (M3, scoreOverLine).
    // A line only actually fires hot when it ALSO has a LINE_THRESHOLDS entry
    // (src/db/goals-rules.js - today only 2.5) - non-2.5 lines here are inert
    // until Task 10's backtest tunes and adds their thresholds. The CSV parse
    // is the shared pure parseLinesCsv (M6) - the admin-override path in
    // src/hotpicks.js parses through the SAME helper, so the two layers can
    // never disagree on what a lines list means.
    HOTPICK_LINES: z.string().default('2.5').transform(parseLinesCsv)
        .refine(a => a.length > 0, 'HOTPICK_LINES must list at least one O/U line')
        .refine(a => a.some(l => l in LINE_THRESHOLDS), 'HOTPICK_LINES must include at least one line with a LINE_THRESHOLDS entry'),
    // "Tip" column: safest bettable outcome floors (see src/db/tip-rules.js)
    TIP_MIN_PRICE: z.coerce.number().min(1).default(DEFAULT_TIP.minPrice),
    TIP_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(DEFAULT_TIP.minConfidence),
    TIP_MIN_UNDER_LINE: z.coerce.number().min(0).default(DEFAULT_TIP.minUnderLine),
    // Book-integrity guards (M3): family-book overround band + cross-provider
    // devigged-probability divergence veto (see src/db/tip-rules.js)
    TIP_MIN_OVERROUND: z.coerce.number().default(DEFAULT_TIP.minOverround),
    TIP_MAX_OVERROUND: z.coerce.number().default(DEFAULT_TIP.maxOverround),
    TIP_MAX_BOOK_DIVERGENCE: z.coerce.number().default(DEFAULT_TIP.maxBookDivergence),
    // AI adjudication is optional: no key = rules-only verdicts (fail-open).
    // 2026-08-04: Google Gemini RETIRED PERMANENTLY (user decision) - every AI
    // task now routes through OpenRouter (src/db/ai-rules.js resolveTask).
    // GEMINI_* env lines left in a .env are simply ignored (schema strips
    // unknown keys). Model defaults follow the 2026-08-04 OpenRouter research
    // (verified live /api/v1/models): vendor spread OpenAI (adjudicate) /
    // DeepSeek (facts, anchored) / NVIDIA (blind) keeps the blind reasoner
    // independent of the anchored one.
    HOTPICK_AI_MODEL: z.string().default('openai/gpt-5.6-luna'),
    // Web-grounded AI: attach OpenRouter's web plugin (AI_WEB_ENGINE) to the
    // grounded tasks. Opt-in - grounded requests bill the per-search fee.
    HOTPICK_AI_WEB: boolStr('0'),
    // OpenRouter web plugin engine: 'parallel' ($0.001/req, up to 10 results)
    // is 5x cheaper than 'exa'; 'native' uses the model vendor's own search at
    // the model's pass-through price (e.g. gpt-5.6-luna $0.005/search).
    AI_WEB_ENGINE: z.enum(['parallel', 'exa', 'native']).default('parallel'),
    AI_WEB_MAX_RESULTS: z.coerce.number().int().min(1).max(10).default(5),
    // Tip AI review: only tips at/above this confidence, best-first, at most
    // this many fresh (billed) verdicts per EAT day - enforced by the
    // background AI-review worker (src/ai-worker.js); cached verdicts and
    // tolerance-reused ones never consume budget.
    TIP_AI_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.75),
    TIP_AI_DAILY_CAP: z.coerce.number().int().min(0).default(20),
    // AI-review worker concurrency (network calls only - the DB-writers
    // concurrency-1 rule does not apply; mirrors AI_ENRICH_CONCURRENCY).
    HOTPICK_AI_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
    // Reuse a stored tip verdict while the price drifted no more than this
    // relative fraction from the price it judged (0 = exact match only).
    TIP_AI_REUSE_PRICE_TOL: z.coerce.number().min(0).max(0.5).default(0),
    // --- M4.1 AI enrichment (collection only - nothing feeds ranking) ---
    // Keys are secrets: .env ONLY, never the settings catalog.
    OPENROUTER_API_KEY: optionalStr(z.string().min(1).optional()),
    OPENROUTER_URL: z.string().default('https://openrouter.ai/api/v1'),
    // Pinned, non-Google by REQUIREMENT: reasoner independence is what the
    // consensus signal is built on - two Google models agreeing is Gemini
    // agreeing with itself. openrouter/auto and openrouter/free are auto-routers
    // that silently vary the model per fixture; they are disqualified.
    // Verified present in the live /api/v1/models list 2026-07-16.
    // 2026-07-21 AI-economy pass: default moved off the PAID gpt-5.6-terra to a
    // FREE Nemotron slug (verified live on OpenRouter). The model id is baked into
    // enrichModelTag()'s reuse key, so old rows never conflate with new ones - but
    // this DOES fork the in-flight blind-measurement population (policy regime,
    // dated in docs/memory-bank.md). Free tier is ~50 req/day: keep AI_ENRICH_CAP
    // under it or blind coverage silently truncates (enrich.js fails open on 429).
    OPENROUTER_MODEL: z.string().default('nvidia/nemotron-3-super-120b-a12b:free'),
    AI_ENRICH_ENABLED: boolStr('0'),
    AI_ENRICH_CAP: z.coerce.number().int().min(0).default(40),         // FIXTURES per run, not calls
    AI_ENRICH_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
    AI_BLIND_MODEL: z.string().default(''),      // '' = provider default
    // 2026-08-04 Gemini retirement: anchored moved to DeepSeek (strong cheap
    // reasoner, and a different VENDOR from the NVIDIA blind slot - resolveTask
    // enforces that independence). Facts gets its own key for the first time
    // (it used to ride HOTPICK_AI_MODEL).
    AI_ANCHORED_MODEL: z.string().default('deepseek/deepseek-v4-flash-0731'),
    AI_FACTS_MODEL: z.string().default('deepseek/deepseek-v4-flash-0731'),
    // --- 2026-08-23 AI transport resilience ---
    // Ordered CSV of blind-task fallbacks, tried when the primary slug answers
    // 404 ("no endpoint can serve this right now"). The default blind model is
    // a SINGLE-endpoint free model, so it has no internal failover at all.
    // Every entry re-passes the reasoner-independence check
    // (ai-rules#blindCandidates); one that fails is dropped and reported, never
    // used. Blank = no fallback (pre-2026-08-23 behaviour).
    AI_BLIND_MODEL_FALLBACKS: z.string().default(DEFAULT_BLIND_FALLBACKS.join(',')),
    // Completion ceiling per AI call. Sending NONE was the truncation bug: the
    // whole roster is reasoning models, so the reasoning stream could consume
    // the provider's default budget and emit zero content tokens (30 live
    // "carried no message content" + 4 "truncated ... (0 chars)"). The facts
    // payload is the largest schema and fits inside ~1k tokens, so 3000 is
    // roomy for the answer; the reasoning cap below is what keeps it reachable.
    AI_MAX_TOKENS: z.coerce.number().int().min(256).default(3000),
    // The ONE bounded retry's raised ceiling, used only after an incomplete
    // reply (ai-parse#chatReplyOutcome retryable). A second failure fails open.
    AI_MAX_TOKENS_RETRY: z.coerce.number().int().min(256).default(8000),
    // Caps the reasoning stream so content is actually reached. 'low' is the
    // shipped default because these prompts ask for a small typed JSON object,
    // not a proof. 'off' omits the parameter entirely (models that reject it).
    AI_REASONING_EFFORT: z.enum(['off', 'low', 'medium', 'high']).default('low'),
    // Strict JSON reply mode. Documented in src/ai/index.js since 2026-08-19 as
    // the `AI_JSON_MODE=0` escape hatch but never actually declared here, so
    // zod stripped it and the hatch silently did nothing - declared now.
    AI_JSON_MODE: boolStr('1'),
    // --- Detour B: AI safety-harness run guards (src/ai/harness.js) ---
    // Per-run wall-clock budget in minutes (0 = off; TIP_AI_DAILY_CAP /
    // AI_ENRICH_CAP already bound call COUNTS) and the circuit breaker:
    // N consecutive transport/parse failures refuse the rest of the run
    // instantly instead of burning a 60s timeout per remaining call.
    AI_RUN_MAX_MINUTES: z.coerce.number().min(0).default(0),
    AI_BREAKER_AFTER: z.coerce.number().int().min(0).default(5),
    // T10 DARK switches. Flipping either is a POLICY-REGIME change (prompt/
    // tag bump = one bounded re-adjudication wave + a dataset split). Since
    // M6 (admin-program spec decision 3) they ARE settings-catalog entries
    // (group ai-dark, regime:true): the editor's regime warning + the dated
    // admin_audit old->new trail replaced the manual memory-bank-note
    // discipline. These env lines remain the fallback default layer.
    // Preamble: prepend the injection guard to GROUNDED prompts (adjudicator
    // protocol + enrichment facts); bumps #p3->#p4 and #e2->#e3 while on.
    AI_INJECTION_PREAMBLE: boolStr('0'),
    // Consensus: CSV of resolveTask keys (only 'adjudicate' is wired; blind/
    // anchored need their own tag work first - see src/ai/harness.js), a
    // cross-vendor 'provider:model' CSV panel, and the per-field agreement
    // floor. '' = off (single-model calls, byte-identical to pre-T10).
    AI_CONSENSUS_TASKS: z.string().default(''),
    AI_CONSENSUS_MODELS: z.string().default(''),
    AI_CONSENSUS_MIN_AGREE: z.coerce.number().int().min(2).max(9).default(2),
    API_PORT: z.coerce.number().int().positive().default(3001),
    // Loopback by default - set 0.0.0.0 to expose the dashboard on the LAN
    // (the refresh endpoint triggers scrapes; don't expose it unknowingly)
    API_HOST: z.string().default('127.0.0.1'),
    // How many reverse-proxy hops to trust for req.ip / X-Forwarded-For.
    // MUST NOT be `true`: trusting ALL proxies makes req.ip the LEFTMOST XFF
    // entry, which the client writes, so every IP-keyed rate limit becomes
    // decorative - including the one in front of the unauthenticated signup
    // route that spends real SMS credit. `1` reads the entry the nearest proxy
    // appended (cPanel/Passenger). Raise to 2 behind Cloudflare, 0 for a
    // directly-exposed server. Numeric hop counts only.
    TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(1),
    // Optional: require `Authorization: Bearer <token>` on /api/* (server.js).
    // Unset = today's behavior (same-origin X-Requested-With check only).
    API_TOKEN: optionalStr(z.string().min(1).optional()),
    // Optional: admin secret guarding the traffic dashboard (GET /admin +
    // GET /api/visits/summary). Kept SEPARATE from API_TOKEN so a public SPA
    // (API_TOKEN unset, /api open) can still lock the admin views. Falls back to
    // API_TOKEN when unset; admin is disabled (404) if neither is set.
    ADMIN_TOKEN: optionalStr(z.string().min(1).optional()),
    // knex pool sizing (knexfile.js). Defaults preserve the existing hardcoded
    // 0/10. The cron pipeline and the always-on server are separate processes
    // with separate pools - shared hosting connection caps may need this lower.
    DB_POOL_MIN: z.coerce.number().int().min(0).default(0),
    DB_POOL_MAX: z.coerce.number().int().min(1).default(10),
    // Per-statement ceiling (seconds, 0 = no limit) applied as MariaDB/MySQL
    // `max_execution_time` on every pooled connection, and how long a caller
    // waits for a free connection before failing. Both exist because the
    // warehouse shares a heavily loaded host: without them a single runaway
    // SELECT holds one of very few pool slots indefinitely and starves odds
    // collection, which is the one thing here that cannot be re-fetched.
    // NB the underlying variable bounds SELECTs only (MariaDB
    // max_statement_time / MySQL max_execution_time), so it can never interrupt
    // an in-flight upsert. Applied best-effort: a server supporting neither
    // warns once and carries on. Default 60s is far above any app query (a cold
    // /api/records is under a second) and far below "hung forever"; the
    // whole-warehouse replay scripts in scripts/ should set 0.
    //
    // 120s is chosen from measurement, not taste: the slowest real endpoint is
    // `/api/magic-sort?refresh=1`, timed at 39s on the live host (it replays
    // every settled tip and is memoized per day, so only the first hit pays).
    // A cap only has to sit well below "hangs forever" to free the pool slot;
    // sitting close to a known-good query would turn a slow response into a
    // failed one.
    DB_STATEMENT_TIMEOUT: z.coerce.number().int().min(0).default(120),
    DB_ACQUIRE_TIMEOUT: z.coerce.number().int().min(1000).default(30_000),
    // Self-apply pending knex migrations when the server (src/server.js) boots.
    // OFF by default (local/dev restarts never migrate); a shell-less shared
    // host (cPanel) sets this so restarting the Node app runs migrate:latest.
    // Coercion shared with the offline-tested guard (src/db/migrate-rules.js).
    MIGRATE_ON_BOOT: z.string().default('0').transform(shouldMigrateOnBoot),
    // Ship the per-row reasoning JSON (tip_breakdown/AI reviews/hot signals)
    // to signed-in web tiers. Off = slim payloads for VITE_SHOW_DETAILS=0
    // deployments; CLI/CSV/machine-bearer reads are never slimmed.
    API_DETAILS: boolStr('1'),
    BOT_UA_FILTER_ENABLED: boolStr('0'),
    BOT_UA_EXTRA: z.string().default(''),   // comma-separated extra UA substrings to block
    BOT_UA_ALLOW: z.string().default(''),   // comma-separated UA substrings to exempt
    // Verbose per-step timing logs (src/pipeline.js) via src/utils.js#debugLog.
    DEBUG: boolStr('0'),
    // POST /api/refresh per-date cooldown (server.js): blocks re-triggering
    // the SAME date again until this many minutes after its last run finished
    // (success or failure). 0 = disabled (today's behavior).
    REFRESH_COOLDOWN_MINUTES: z.coerce.number().min(0).default(60),
    // In-process auto-refresh scheduler (src/auto-refresh.js, runs inside
    // `npm run serve`): light pass (scores/outcomes + today's odds + link)
    // every AUTO_LIGHT_MINUTES, full pipeline (runStartPipeline) once daily
    // at AUTO_FULL_AT (EAT wall-clock, matching the warehouse convention).
    AUTO_REFRESH_ENABLED: boolStr('1'),
    AUTO_LIGHT_MINUTES: z.coerce.number().int().min(0).default(10), // 0 = light mode off
    AUTO_FULL_AT: z.string().default('06:00'),                      // ''/off = full mode off
    AUTO_FULL_DAYS: z.coerce.number().int().min(0).default(5),      // days ahead for the daily sweep
    // A full sweep that errors or partially fails (per-step isolation, Task 2,
    // 2026-08-19 durability round 2) may retry this many times the SAME EAT
    // day before the scheduler gives up until the next day; the attempt count
    // resets at the EAT day boundary. A sweep that succeeds (or partially
    // succeeds with a data-bearing step) always stops retries immediately.
    AUTO_FULL_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(3),
    // Kickoff-proximity decaying backoff for per-game odds DETAIL fetches
    // (light pass only; full sweep + manual refresh bypass). CSV
    // `upToMin:maxAgeMin` tiers, `*` catch-all; 'off'/invalid = never skip.
    ODDS_REFRESH_TIERS: z.string().default(DEFAULT_ODDS_TIERS),
    // Idle-aware light pass: skip the odds+link scrape when nothing is
    // in-play and the next kickoff is further out than the lookahead
    // (0 = feature off); during idle still run every EVERY minutes so newly
    // published games are discovered (0 = don't force-run while idle).
    AUTO_IDLE_LOOKAHEAD_MINUTES: z.coerce.number().int().min(0).default(120),
    AUTO_IDLE_EVERY_MINUTES: z.coerce.number().int().min(0).default(60),
    // Odds history (spec docs/dev/specs/2026-10-10-1600-odds-history-targets.md):
    // the append-only price-change log + observation ledger + frozen target
    // snapshots (src/odds-history.js), and the due-queue lane that fetches
    // just the matches whose target is about to pass (src/odds-due.js).
    ODDS_HISTORY_ENABLED: boolStr('1'),
    ODDS_TARGET_MAX_LAG_MINUTES: z.coerce.number().min(0).default(15),
    ODDS_DUE_ENABLED: boolStr('1'),
    ODDS_DUE_LEAD_MINUTES: z.coerce.number().min(1).max(60).default(5),
    ODDS_DUE_MAX_PER_TICK: z.coerce.number().int().min(1).max(200).default(40),
    ODDS_DUE_DURING_SWEEP: boolStr('1'),
    // Pinnacle reference odds (src/reference-odds.js, 2026-10-18): the daily
    // /odds capture in the sweep, the T-3h / T-1h fetches on the writer tick
    // and the Sharp-anchored Pick shadow built from them.
    REFERENCE_ODDS_ENABLED: boolStr('1'),
    // A stretch with no finished refresh run longer than this is proposed as
    // an odds outage. Counts MISSING RUNS, not missing odds: an idle-skip pass
    // still records an `ok` run, so a quiet night is never a gap. Nine missed
    // light cadences at the default AUTO_LIGHT_MINUTES of 10.
    COLLECTION_GAP_MINUTES: z.coerce.number().int().min(5).default(90),
    // Rows older than this are pruned from collection_runs. 0 = keep forever.
    COLLECTION_RUNS_RETENTION_DAYS: z.coerce.number().int().min(0).default(90),
    // A `degraded` notice is proposed only for a SUSTAINED failure spell, never
    // a single blip: at least this many partial/failed light passes with a
    // data-bearing step failure, chained within NOTICE_DEGRADED_WINDOW_MINUTES
    // of each other. One isolated miss (roughly 1-in-85 light passes, for all
    // kinds of transient reasons) proposes nothing - the gap-based
    // COLLECTION_GAP_MINUTES outage rule above still catches a collector that
    // has actually stopped.
    NOTICE_DEGRADED_MIN_FAILS: z.coerce.number().int().min(1).default(3),
    NOTICE_DEGRADED_WINDOW_MINUTES: z.coerce.number().int().min(1).default(60),
    // Warm keeper (src/warm.js, runs inside `npm run serve` on every
    // instance): precomputes the heavy read payloads (records for
    // yesterday..today+ahead per reachable tier, columns, hotpicks,
    // performance, the magic-sort day memo) the moment warehouse_version
    // moves, plus an age-based re-warm so the response memo can never expire
    // cold. Visitors always land on a warm, current cache slot.
    WARM_ENABLED: boolStr('1'),
    WARM_DATES_BACK: z.coerce.number().int().min(0).default(1),   // days behind today to keep hot
    WARM_DATES_AHEAD: z.coerce.number().int().min(0).default(2),  // days ahead of today to keep hot
    WARM_MAX_AGE_MINUTES: z.coerce.number().min(1).default(5),    // forced re-warm cadence; keep under the 10-min memo TTL
    // Per-job log lines in logs/auto-refresh.log (self-truncating - the host
    // has no log rotation and tight disk quotas).
    AUTO_LOG: boolStr('1'),
    AUTO_LOG_MAX_KB: z.coerce.number().int().min(16).default(256),
    // Manual POST /api/refresh answered `200 {fresh:true}` (no re-run) when the
    // date was successfully refreshed - any mode - within this window. 0 = off.
    REFRESH_CACHE_MINUTES: z.coerce.number().min(0).default(5),
    // Stalled-collection watchdog (scripts/collection-watchdog.js, Task B of the
    // 2026-08-19 durability pass - see docs/research/2026-08-19-odds-durability-
    // and-outage-damage.md). Cron-run every ~15 min on the live host; reads
    // MAX(matches.updated_at) and classifies it via src/db/watchdog-rules.js
    // #collectionVerdict. WATCHDOG_STALE_MINUTES gates a busy slate (fixtures
    // kicking off nearby); WATCHDOG_QUIET_STALE_MINUTES is the much longer leash
    // for a genuinely empty slate with nothing to scrape.
    WATCHDOG_STALE_MINUTES: z.coerce.number().min(1).default(45),
    WATCHDOG_QUIET_STALE_MINUTES: z.coerce.number().min(1).default(240),
    // How long a full sweep's `job_state` beacon (src/auto-refresh.js) keeps
    // the watchdog in 'busy' (no restart, no SMS) before it is ignored again.
    // Live sweeps run 2.5-7h; 8h leaves headroom without hiding a writer that
    // died mid-sweep for a whole day (FIX 2026-09-05).
    WATCHDOG_FULL_SWEEP_GRACE_MINUTES: z.coerce.number().min(1).default(480),
    WATCHDOG_ALERT_AFTER: z.coerce.number().int().min(1).default(3),
    // Restart-attempt cooldown (fix round 1, 2026-08-19): a repeat 'stale'
    // reading must not bounce the app every cron tick - at most one restart
    // per this many minutes, and the script gives up on restarting entirely
    // (keeps alerting) past MAX_RESTART_ATTEMPTS (5, src/db/watchdog-rules.js)
    // consecutive stale runs.
    WATCHDOG_RESTART_COOLDOWN_MINUTES: z.coerce.number().min(0).default(30),
    // SMS on a sustained stale streak. Off by default (owner, 2026-12-24):
    // restarts and logs/watchdog.log are unaffected.
    WATCHDOG_ALERT_SMS: boolStr('0'),
    // Daily production health snapshot (src/health.js, writer instance only):
    // one row per EAT day in health_snapshots at or after this EAT time,
    // readable via GET /api/admin/health/ledger|latest. ''/off disables. The
    // default matches the host cron line (20 13 * * *): the early full sweep
    // is normally done by then.
    HEALTH_SNAPSHOT_AT: z.string().default('13:20'),
    // One SMS on a RED snapshot (to OPS_ALERT_PHONE, else the active admin).
    // Off by default (owner, 2026-12-24); the RED verdict is still recorded.
    // The host cron script reads the .env/default value, not the admin override.
    HEALTH_SNAPSHOT_SMS: boolStr('0'),
    // Optional RED-alert recipient for the health snapshot (in-app and the
    // host cron script alike); blank = the active admin user's phone. Read
    // for the send only, never stored in a snapshot.
    OPS_ALERT_PHONE: z.string().default(''),
    // Visitor geo backfill (src/geo.js): a background sweep resolves each newly
    // seen visitor IP to country/region and caches the result per-IP (ip_geo),
    // marking unresolvable/private IPs so they're never re-queried. Default
    // provider is ip-api.com's free batch endpoint (no key; HTTP-only free tier
    // = visitor IPs go to a third party - point GEO_API_BATCH_URL at a keyed
    // HTTPS or self-hosted resolver to change that). Runs only when there are
    // public IPs to resolve, so a localhost-only dev box makes no external calls.
    GEO_RESOLVE_ENABLED: boolStr('1'),
    GEO_INTERVAL_MINUTES: z.coerce.number().int().min(1).default(10),  // sweep cadence
    GEO_BATCH_LIMIT: z.coerce.number().int().min(1).max(100).default(100), // IPs resolved per sweep (ip-api batch cap = 100)
    GEO_API_BATCH_URL: z.string().default('http://ip-api.com/batch'),
    // Safe-only slip-leg selection (the web's 🛡 Safe-only toggle). Defaults =
    // DEFAULT_SAFE in src/db/magic-rules.js; the browser can't read .env, so
    // these are shipped to the client via /api/magic-sort (server and client
    // agree - no divergence). SAFE_MAX_PER_DAY is the "how many per day" knob;
    // the gate thresholds are best tuned from scripts/analyze-safe-tips.js.
    SAFE_STRATEGY: z.string().default(DEFAULT_SAFE.strategy)
        .refine(v => STRATEGIES.some(s => s.id === v), 'SAFE_STRATEGY must be a known magic strategy id'),
    SAFE_MIN_PARTS: z.coerce.number().int().min(1).max(3).default(DEFAULT_SAFE.minParts),
    SAFE_MIN_AGREEMENT: z.coerce.number().min(0).max(1).default(DEFAULT_SAFE.minAgreement),
    SAFE_MAX_PRICE: z.coerce.number().min(1).default(DEFAULT_SAFE.maxPrice),
    SAFE_MAX_PER_DAY: z.coerce.number().int().min(1).default(DEFAULT_SAFE.maxPerDay),
    // Stats-sufficiency ("exclude risky bets") gate - min rolling sample per
    // side and min head-to-head meetings. Shipped to the client so the magic/
    // Safe risk filter uses identical thresholds. 0 = that gate off.
    SAFE_MIN_SAMPLES: z.coerce.number().int().min(0).default(DEFAULT_SAFE.minSamples),
    SAFE_MIN_H2H: z.coerce.number().int().min(0).default(DEFAULT_SAFE.minH2H),
    // Per-market maturity floor (spec §5): a market needs at least this many
    // settled live tips (magic-sort calibration cal.markets[market].n) before
    // it can win the Safe-only per-day cap. 0 disables the gate.
    SAFE_MIN_MARKET_SETTLED: z.coerce.number().int().min(0).default(DEFAULT_SAFE.minMarketSettled),
    // --- User accounts / auth (v1.1.0; src/auth-rules.js + src/auth.js) -------
    // Server-wide pepper mixed into every scrypt PIN hash. Optional but STRONGLY
    // recommended in production. WARNING: changing it invalidates every existing
    // PIN hash (a deliberate global reset lever) - Phase 3's auth service warns
    // loudly at boot when it's unset. Read directly from process.env by the users
    // migration too, so set it BEFORE `npm run migrate` seeds the admin.
    PIN_PEPPER: optionalStr(z.string().min(1).optional()), // '' = unset, so the boot warning stays honest
    // First-login bootstrap PIN for the seeded default admin (users migration).
    // Hashed at migrate time; the admin is flagged must_change_pin, so it can
    // only be used once to log in and immediately set a real PIN.
    // Constrained to the loginSchema PIN shape (^\d{4}$): a 6-digit seed would
    // hash fine but could never pass login validation, bricking the seeded
    // admin behind a forward-only migration (M5). knexfile imports this config,
    // so `npm run migrate` fail-fasts here BEFORE the seed hashes a bad PIN.
    ADMIN_SEED_PIN: z.string().regex(/^\d{4}$/, 'ADMIN_SEED_PIN must be exactly 4 digits (login requires a 4-digit PIN)').default('0000'),
    // Master switch for the whole user-accounts feature (routes/middleware).
    AUTH_ENABLED: boolStr('1'),
    // Guest premium (Phase 8 extension): when on, a signed-out visitor gets
    // the same tip detail/reasoning, future dates, Daily MultiBet timeline and
    // Sure Bets a signed-in user gets - see src/db/access-rules.js. Account-
    // bound features (saved/shareable slips, prefs sync, admin) stay gated on
    // an actual session regardless of this flag. Default ON since 2026-10-16
    // (owner: open premium to guests now, re-lock later); turn it off in
    // Admin -> Settings to re-lock, or name single features in
    // GUEST_PREMIUM_EXCEPT.
    GUEST_PREMIUM: boolStr('1'),
    // Per-feature clawback on top of GUEST_PREMIUM: a CSV of src/db/feature-
    // rules.js keys that stay signed-in-only even while guest premium is on
    // (e.g. 'methodology'). Empty = the master switch opens everything it
    // governs. Account-bound features ignore both knobs by construction.
    GUEST_PREMIUM_EXCEPT: z.string().default(''),
    // Opaque DB session lifetime; PIN lockout policy (src/auth-rules.js).
    SESSION_TTL_DAYS: z.coerce.number().min(0.01).default(30),
    PIN_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(5),   // wrong PINs before lockout
    PIN_LOCKOUT_MINUTES: z.coerce.number().int().min(1).default(15),
    // --- SMS provider + OTP (v1.1.0; src/sms/*, src/db/sms-rules.js) ----------
    // SMS is used only for phone-verification OTPs. OFF by default: with
    // SMS_ENABLED off no network call is made and the OTP is logged to the
    // server console, so signup/verify works in dev without a provider account.
    SMS_ENABLED: boolStr('0'),
    SMS_DEFAULT_REGION: z.string().default('KE'),   // ISO region for phone parsing (web input)
    // Hard per-EAT-day ceiling on billed sends, enforced at the ONE spend seam
    // (sendSms) so it covers signup / resend / forgot-PIN / campaigns together.
    // Signup is unauthenticated and picks the recipient number, and the per-user
    // OTP flood gate cannot engage there (each signup is a new user) - without a
    // global ceiling that route is an SMS-bombing amplifier billed to us. 0 =
    // unlimited (never silently disable an operator who set no ceiling).
    SMS_DAILY_CAP: z.coerce.number().int().min(0).default(500),
    // M9 campaign pacing (spec decision 13): broadcasts walk the recipient
    // ledger in batches with a delay BETWEEN them, so a large audience never
    // becomes one provider-throttling burst. Admin-editable (settings catalog).
    SMS_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(20),
    SMS_BATCH_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(2000),
    SMS_BREAKER_AFTER: z.coerce.number().int().min(1).max(100).default(5),
    // Bonga SMS (https://app.bongasms.co.ke). The send host is plain HTTP, so
    // its URL is z.string() (NOT .url() https). Creds are optional at parse time
    // and checked at send time (fail-closed with a clear message when SMS_ENABLED
    // is on but creds are missing).
    BONGA_API_URL_SEND: z.string().default('http://167.172.14.50:4002/v1/send-sms'),
    BONGA_API_URL_BALANCE: z.string().default('https://app.bongasms.co.ke/api/check-credits'),
    BONGA_API_URL_DELIVERY: z.string().default('https://app.bongasms.co.ke/api/fetch-delivery'),
    BONGA_API_CLIENT_ID: optionalStr(z.string().min(1).optional()),
    BONGA_API_KEY: optionalStr(z.string().min(1).optional()),
    BONGA_API_SECRET: optionalStr(z.string().min(1).optional()),
    BONGA_SERVICE_ID: z.coerce.number().int().default(1),
    // OTP policy (src/db/sms-rules.js): 6-digit codes, 10-min TTL, 5 verify
    // attempts, resend backoff 60·n up to 5 resends.
    OTP_TTL_MINUTES: z.coerce.number().int().min(1).default(10),
    OTP_LENGTH: z.coerce.number().int().min(4).max(10).default(6),
    OTP_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(5),
    OTP_RESEND_BASE_SECONDS: z.coerce.number().int().min(1).default(60),
    OTP_MAX_RESENDS: z.coerce.number().int().min(1).default(5),
    // --- Email (M13; src/mail/*) ---------------------------------------------
    // Laravel-style MAIL_* names (the DB_* precedent). MAIL_MAILER 'log' is the
    // dev default: the email is logged to the server console, zero network -
    // mirroring SMS_ENABLED=0. 'smtp' sends for real; creds stay .env-only
    // (checked at send time, fail-closed when the host is missing).
    MAIL_MAILER: z.enum(['smtp', 'log']).default('log'),
    MAIL_SCHEME: optionalStr(z.enum(['smtp', 'smtps']).optional()), // smtps = implicit TLS
    MAIL_HOST: optionalStr(z.string().min(1).optional()),
    MAIL_PORT: z.coerce.number().int().min(1).default(587),
    MAIL_USERNAME: optionalStr(z.string().min(1).optional()),
    MAIL_PASSWORD: optionalStr(z.string().min(1).optional()),
    // tls = STARTTLS, ssl = implicit, none = explicit opt-out of the STARTTLS
    // requirement (smtp.js requires it by default - see the requireTLS note).
    MAIL_ENCRYPTION: optionalStr(z.enum(['tls', 'ssl', 'none']).optional()),
    MAIL_FROM_ADDRESS: optionalStr(z.string().min(1).optional()),
    MAIL_FROM_NAME: z.string().default('Odds Pro'),
    // --- Tracking v2 (M2/M6; src/track.js) -----------------------------------
    // Prune visit_events older than this during the light pass; 0 = keep
    // forever (the default - behavior data accumulates, spec decision 13).
    TRACK_EVENTS_RETENTION_DAYS: z.coerce.number().int().min(0).default(0),
    // --- M14 scheduled maintenance (settings-catalog group `maintenance`) ----
    // These env lines are only the fallback default layer (decision 4) - the
    // admin edits the live window via Admin -> Settings / the Dashboard card.
    // Window bounds are EAT 'YYYY-MM-DD HH:mm'; junk parses to "no window"
    // (fail-safe off) in src/db/maintenance-rules.js, so no pattern here.
    MAINTENANCE_SCHEDULED: boolStr('0'),
    MAINTENANCE_START: z.string().default(''),
    MAINTENANCE_END: z.string().default(''),
    MAINTENANCE_MESSAGE: z.string().default(DEFAULT_MAINTENANCE_MESSAGE),
});

// PORT is the convention Passenger/most Node PaaS hosts use to hand the app
// its assigned port; API_PORT wins if the user also sets it explicitly.
const rawEnv = { ...process.env };
if (!rawEnv.API_PORT && rawEnv.PORT) rawEnv.API_PORT = rawEnv.PORT;

export const config = EnvSchema.parse(rawEnv);

// The schema itself is exported for scripts/env-audit.js, which compares the
// live .env against schema defaults to find redundant lines. Nothing else
// should import it - consumers read `config`.
export { EnvSchema };
