# 02 - Data pipeline & warehouse invariants

## Sources

| Source | Role | Trust |
|---|---|---|
| API-Football (`src/apisports.js`) | **Canonical base record**: fixtures, results, statistics, lineups, events, standings, history, predictions. Quota-guarded, zod-validated, EAT timezone. | Authoritative for identity and scores |
| BetPawa (`src/betpawa.js`) | Odds markets via undocumented public API | Odds only - its pre-match scores are garbage (reports 0-0) |
| Betika (`src/betika.js`) | Odds markets via undocumented public API | Odds only - no team/region/competition ids at all, scores null |

**Canonical fixture:** every bookmaker match row correlates to an API-Football fixture via
`matches.fixture_id` (chapter 03). Only correlated records are visualized or tipped.

## Fixture lifecycle

```mermaid
stateDiagram-v2
    [*] --> Ingested: scraper / fixtures save
    Ingested --> Correlated: link accepts (03)
    Correlated --> Frozen: kickoff passes - snapshots, tips, hot picks stop updating
    Frozen --> Completed: terminal status (FT/AET/PEN/AWD/WO/CANC/ABD)
    Completed --> Settled: canonical score copied - outcomes hit/miss/void, exactly once
    Settled --> [*]
    note right of Frozen: No backward transitions. History is never rewritten.
```

## Invariants - and why each exists

- **Fetch-once** (`stats_fetched_at` / `lineups_fetched_at` / `events_fetched_at` /
  `history_fetched_at` / `predictions_fetched_at`): each final fixture costs a bounded,
  known number of detail requests *ever*. Immutable API data is never deleted or refetched - 
  re-fetching burns quota to learn nothing. Empty responses only set the flag 48h
  post-kickoff (the `STATS_GIVEUP_HOURS` threshold; minor leagues may never publish stats) - 
  see "API-Football client" below for how that threshold is computed safely.
- **Freeze at kickoff:** prematch snapshots, tips and hot picks are selected by
  `kickoff > NOW()` - past fixtures are simply never selected again, so the last
  pre-kickoff write stands forever. The freeze *is* the selection predicate, not a status
  column. Why: historical pre-match stats must stay exactly as they were at kickoff,
  unaffected by later matches - that is what makes backtests honest.
- **Settle exactly once:** the results pass is the only writer of `result_goals` /
  `outcome` / `tip_outcome`, and only where the outcome is still NULL. The hit-rate
  scoreboard is honest *by construction* - new rules are measured via the replay scripts,
  never by editing history.
- **Results are canonical:** scores copy from final API-Football fixtures into linked
  matches, never from bookmaker payloads. Terminal fixtures complete their matches; the
  fallback completes anything still open 4h past `COALESCE(f.kickoff, m.start_time)` - 
  canonicality applies to the *cutoff* too, so a linked match is judged on the fixture's
  kickoff, never on the bookmaker's `start_time` (which goes stale on a reschedule and,
  before the 2026-07-21 fix, permanently froze rescheduled games: `completed_at` is a
  one-way door). `completed_at` set ⇒ odds refreshes skip the match (the fetch-throttling
  half of the same invariant).
- **Stale odds are kept, not deleted** (`src/db/odds-diff.js`): markets present in the
  latest snapshot are replaced; vanished markets are flagged `is_stale` with their
  last-seen price (it *is* the historical price - the lab and UI need it); re-listed
  markets revive. Identity = `type_name` + name + normalized handicap - **never
  `type_id`** (Betika reuses ids across different markets). The handicap needs
  normalizing because mysql2 returns a DECIMAL column as a string (`'2.5'`) while a
  freshly scraped snapshot carries a number; the pure `oddsIdentity`/`diffOddsRows`
  helpers (zero imports, so their tests run without config/.env) normalize both sides
  before comparing.
- **Odds history is append-only and pre-match only** (2026-10-10, section "Odds history and
  target snapshots" below): `odds_changes`/`odds_observations` rows are only ever inserted,
  in the same transaction as the `odds_markets` write, never at or after the CANONICAL
  kickoff and never for a completed match; a target snapshot is written once and is a
  cutoff into that log, so pruning or editing log rows would silently change frozen
  snapshots. There is deliberately no retention knob.
- **`matches.metadata` is insert-only:** the first-sight raw provider blob (~39 KB/row of
  provider JSON, with no code currently reading it back) is kept forever; refreshes never
  rewrite it (it alone was 556 MB of churn before the 2026-07-17 perf pass).
- **Migrations are forward-only:** never edit an applied migration; hosts without SSH
  migrate via `MIGRATE_ON_BOOT=1` (schema-then-listen, fail-fast).

## Pre-match snapshots

`src/prematch.js`'s `updatePrematchSnapshots()` upserts `fixture_prematch` (rank, form, H2H
summary, rolling-goals aggregates) for every upcoming correlated fixture on each pass; the read layer prefers the
frozen snapshot wholesale when one exists (a NULL snapshot rank means "no rank existed at
kickoff" and must not drift back to live standings). Writes are single-statement chunked
upserts, never delete+insert, so there is no deadlock exposure.

The math behind both the writer and the read-layer live fallback lives in the pure
`src/db/prematch-calc.js` (`h2hSummary`, `computePrematch`, `formatGoals`; zero imports, so
its tests skip config/.env entirely). Callers filter `status IN RESULT_STATUSES` in SQL;
the calc itself additionally enforces non-null FT scores plus a kickoff strictly before the
fixture's own kickoff, so a snapshot can never leak a future or unfinished result.

**Two different rolling windows - intentional, don't "fix":** snapshots compute with
`PREMATCH_TEAM_WINDOW`/`PREMATCH_H2H_WINDOW` = **5/5** (`src/db/prematch-calc.js`, display
layer), while hot-pick/tip *evaluation* rolls `HOTPICK_TEAM_WINDOW` = **7**
(`src/db/goals-rules.js`, decision layer). They are independent consumers of the same
history; only the H2H window is shared at 5.

**Team-id history lookup is already indexed (verified 2026-10-10):** both the history pull
above and `src/hotpicks.js`'s `loadTeamHistory()` query `fixtures` by team-id chunks -
`WHERE status IN (<FINAL_STATUSES>) AND (home_team_id IN (<chunk>) OR away_team_id IN (<chunk>))`.
Both team-id columns carry foreign keys to `teams`, and InnoDB backs every foreign key with an
index of its own, so this lookup was never a full scan. A proposed composite
`(home_team_id, status)` migration was dropped before release: adding it made InnoDB silently
retire the foreign-key index in its favour, its `down()` then failed with "needed in a foreign
key constraint", and `status` adds almost nothing on top of team_id. The 2026-09-04 loss of the
pre-match step came from the host killing ONE query over ~3,800 team ids, which the
`TEAM_ID_CHUNK` 500 chunking already fixed.

## Collectors and silent-truncation durability

`src/betpawa.js` and `src/betika.js` are browser-mimicking axios clients against each
bookmaker's undocumented public API; both emit the same standardized game record that
`store.saveMatches()` consumes (see "Odds persistence" below).

**The 2026-08-16 outage was a silent-truncation bug, not a crash.** BetPawa's list pager
(`fetchBetpawaGames`) used to swallow a failed page into an empty one via `.catch`, so a
transient fault (timeout/429/5xx/malformed body) computed `done = len < take` as TRUE and
persisted a truncated day as a complete one. The 2026-08-19 fix retries the page through
`withRetry`/`isRetryableApiError` (the same `tries:4, base:1500` policy as `apisports.js`)
and, on genuine exhaustion, THROWS instead of returning a success-shaped result.

**2026-08-20, two correction rounds.** Round one over-corrected: BetPawa signals a
genuinely empty page by OMITTING the inner `responses[0].responses` key rather than
returning `[]` (`{"responses":[{}]}` versus `{"responses":[{"responses":[...]}]}`, probed
live), and the new guard was reading that "nothing left to collect" shape - every night
past the last kickoff, or any day whose count is an exact multiple of the page size - as
malformed, firing a false alarm every 15 minutes and burning four retries per pass. Pure
`src/db/collector-rules.js` (`listPageOutcome`/`listPageDone`, zero imports,
offline-tested) now classifies a page `ok`/`empty`/`malformed` by the response ENVELOPE
shape rather than item count, so only a genuinely unreadable body retries and throws.

Separately, the audit's claim that "Betika's pager already threw by construction" was
WRONG: `fetchBetikaGames` read each page as `Array.isArray(data.data) ? data.data : []`, so
a degraded 200 with no `data` array silently collapsed to an empty page, and since the walk
ends on `len < limit`, a failure on page 3 of 10 returned the first two pages as the
complete day - the identical silent-truncation class that had just cost three days of
irreplaceable BetPawa odds, unfixed the whole time in the other provider. `dataPageOutcome`
(same module) classifies Betika pages the same way - a real `data: []` is a genuine
end-of-data (confirmed live, no ambiguity there unlike BetPawa), anything else is malformed
- and Betika's pager now gets the same bounded retry the other two clients have.

**Bookmaker registry (2026-12-24).** `src/db/provider-rules.js` lists the bookmakers in
priority order; `src/odds-providers.js` attaches their fetchers. Collection, linking, tips,
the rendered view and the site's provider options all read it. `ODDS_BETIKA_ENABLED`
(`.env`, default off, restart) removes Betika: no request, no step, no failure, and no
provider option. Rows it already has stay linked and served.

**Provider block (2026-12-24).** `src/db/block-rules.js`: when Betika answers with
Cloudflare's block page, `src/betika.js` sends nothing more for 24 h, then one request
checks again. The pause is `meta.betika_block` (`{ until }`), so restarts keep it; the
first success clears it. Skipped passes still report `betika odds` as failed, with the
next check time. An ordinary 403 without the block page keeps its bounded retry.

Both providers' per-match detail fetch (the `_batch` loop) is now individually try/caught:
a single match's failure is logged (`[betpawa]`/`[betika] detail fetch failed for match
<id>: <reason>`) and skipped rather than rejecting the whole `_batch` and discarding every
game already fetched that day. Both fetchers log a `<Provider> <date> - N games, M detail
failures` summary and return a compacted (no sparse/undefined) array.

## Enrichment concurrency (`ENRICH_CONCURRENCY`, measured 2026-08-29)

The four API-Football backfills - deep stats, standings, team history, API predictions -
run their `_batch` at `ENRICH_CONCURRENCY` fixtures at a time (admin-editable, live,
1..8, default 4). All four were hard-coded to 1 before this: two citing gap-lock deadlocks
on concurrent delete+insert, two citing the repo convention for DB-writing batches.

The profiling pass measured the constraint rather than inheriting it. Replaying the exact
write path over 300 fixtures from a restored production dump, at the server default
REPEATABLE READ:

| concurrency | ms/fixture (two runs) | speedup | deadlocks | unrecovered |
|---|---|---|---|---|
| 1 | 53.9 | 1.00x | 0 | 0 |
| 2 | 17.1 | 3.15x | 0 | 0 |
| 4 | 14.2 / 10.4 | 4.38x | 0 / 0 | 0 |
| 8 | 10.4 / 10.1 | 5.26x | 1 / 2 | 0 |
| 12 | 9.2 / 9.9 | 5.64x | 5 / 2 | 0 |

The deadlock warning is real but begins at 8, not at 2. Default 4 sits at the knee. The
tail is already covered: each of these transactions is wrapped in `withRetry`
(`src/db/retry-rules.js`), which treats `ER_LOCK_DEADLOCK` and `ER_LOCK_WAIT_TIMEOUT` as
transient and retries with jittered backoff over idempotent full-snapshot writes - across
every run above, zero deadlocks survived retry. Setting the knob to 1 restores the old
behaviour exactly.

READ COMMITTED eliminates the deadlocks entirely (0 at every level tested) but is
deliberately not used: MySQL requires the isolation level before `BEGIN`, so it would have
to live in the pool's `afterCreate` and would change read semantics for every query in the
app.

Why it matters: these four phases are 66% of the live sweep's wall clock (deep stats 36.5%,
team history 21.2%, predictions 8.3%, standings 7.7% of a 9,626s run on 2026-08-29), and
under 9% of that is network. Every guarded run now reports its own phase profile as
`slow=` on its summary line in `logs/auto-refresh.log`.

## API-Football client: quota, pacing, per-item isolation

`src/apisports.js` is the API-Football client plus all of its fetchers: quota-guarded (the
`x-ratelimit-requests-remaining` header, halting at the `APISPORTS_MIN_REMAINING` floor),
paginated, zod-validated. Fixtures are fetched with `timezone=Africa/Nairobi` so kickoffs
align with bookmaker wall-clock times.

**Pacing versus fatal quota.** The per-minute burst budget (`x-ratelimit-remaining`
header) is paced, not fatal: `_getPage` sleeps into the next minute window when it runs out
and retries an `errors.rateLimit` response, bounded to 2 retries - decision logic lives in
pure `src/db/rate-rules.js` (offline-tested; the daily-quota error deliberately does NOT
match this rule and stays fatal). **Check-and-reserve is atomic (2026-08-24, audit A7):**
`_getPage` decrements both counters in the same synchronous block as the floor checks,
before the awaited GET, so two `_batch` calls running at parallel 2 can no longer both
pass the check on the same remaining count and overshoot the floor; response headers
re-sync the true values afterwards, and `Infinity - 1 === Infinity` keeps an unseen header
meaning "unknown" rather than a fake budget.

**Results polling is bounded.** The results refresh only re-polls non-terminal
past-kickoff fixtures within `RESULTS_MAX_AGE_DAYS` (7) - stuck upstream `NS`/`PST`
zombies older than that are retired from the poll set (a reschedule moves kickoff forward
and the fixture re-enters naturally).

**Results are fetched by date, not by id (2026-12-04).** The paid plan lapsed and the
Free plan (100 requests/day) rejects `/fixtures?ids=` ("Free plans do not have access to
the Ids parameter."), which stopped every settlement from 2026-11-05. The refresh now
groups the pending fixtures by EAT kickoff date and fetches `/fixtures?date=` for the due
dates only; one request returns every fixture of that day with status and scores. The
pure planner `src/db/results-rules.js` decides what is due: a date must hold a fixture
that kicked off at least `RESULTS_RIPE_MINUTES` (120) ago, today/yesterday refetch at most
every `RESULTS_RECENT_MINUTES` (90), older dates every `RESULTS_OLD_MINUTES` (360), and a
pass fetches at most `RESULTS_MAX_DATES_PER_PASS` (3), newest first. The last successful
fetch per date lives in `meta.results_date_fetch`, written after each date so a quota
halt never re-bills a finished one. The Free plan also serves only yesterday..tomorrow,
so older dates are never planned (the window comes from the Admin -> Settings knob
`APISPORTS_DATE_WINDOW_DAYS`, default 1; set it to 0 on a paid plan): a fixture that is
not settled by the end of the next day stays unsettled while on Free, and its matches
complete through the 4h fallback. A failed date fetch stops further fetches but the settle
UPDATE still runs; the error is rethrown afterwards so the run is still recorded as partial.
Worst case is about 32 requests/day. `refetchFixtureIds`
(`scripts/refetch-fixtures.js`) still uses `ids=` and only works on a paid plan.

**Team history on the Free plan (2026-12-24).** Free refuses `/fixtures?team=&last=` and
any season after 2024, so `fetchApisportsHistory` makes no requests there and history is
the finished games stored by the daily `/fixtures?date=` fetches, which cover every team.
Two rules keep those days complete: `planResultDates` fetches yesterday once after 03:00
EAT (`RESULTS_CLOSE_HOUR_EAT`) whether or not it has stored fixtures, and `quotaFloor`
(`src/db/rate-rules.js`) stops every per-fixture endpoint `DATE_LIST_RESERVE` (40) requests
above the configured floor. Days already missed cannot be fetched again on Free.
`history_fetched_at` stays NULL, so a paid plan resumes the per-team backfill.

**Fixture lists respect the same window.** `fetchApisportsFixtures` skips a date outside
`APISPORTS_DATE_WINDOW_DAYS` without a request and returns `skipped: true`. The full sweep
covers today..+`AUTO_FULL_DAYS` for odds, but on Free only today and tomorrow get canonical
fixtures; the +2/+3 days used to fail every morning and still cost quota.

**Per-item isolation (2026-08-19 audit fix).** Fixture parsing/aggregation is delegated to
the pure `src/apisports-fixtures.js` (`FixtureItem`, `_fixtureRows`, `buildFixtureItemRows`,
offline-tested, mirroring `apisports-events.js`/`apisports-standings.js`): a malformed item
is skipped and reported instead of throwing before any write, which previously could
discard every other already-fetched item in the same call. `_saveFixtureItems` is reached
from the fixtures fetch, `refetchFixtureIds`, the history backfill, and the ~10-minute
`settleApisportsResults`, so one persistently malformed fixture could have jammed all score
settlement indefinitely. Statistics/lineups parsing and the history/predictions
per-fixture loops got the same per-item isolation, so one team's or one fixture's bad
record no longer discards its sibling's valid data.

Event parsing is delegated to the tolerant `src/apisports-events.js` (a v1.0.2 fix):
`EventItem` tolerates `type:null` from live `/fixtures/events`, and `buildEventRows` drops
the typeless events outright since `fixture_events.type` is a NOT NULL column - a
per-fixture ZodError is caught and skipped rather than aborting the whole deep-stats sweep
(quota/network faults stay fatal). The **2026-08-20 follow-up (audit A4/A5/A6)** extended
`buildEventRows` with the same per-item try/catch/skip/report treatment `buildStandingRows`
already had - the 2026-07 fix only made `type` nullable, tolerating the one observed shape,
so any other malformation still discarded every event for the fixture. The five write paths
that called `db.transaction` bare - statistics, lineups, events, predictions, standings -
now go through the same `withRetry` idiom `_saveFixtureItems` already had, so a transient
deadlock against a concurrent writer self-heals instead of failing the write outright.

**Transient 403s are retried, not fatal (2026-08-08).** API-Football's WAF answers 403 under
load, so `isRetryableApiError` treats it as transient and the client backs off
exponentially rather than failing the step.

**The settle UPDATE is guarded and narrowed (2026-08-19).** A live-host probe found the
warehouse frozen since 2026-08-16: the results-settle `UPDATE` threw `ER_DATA_OUT_OF_RANGE`
on an awarded fixture whose half-time score exceeded its full-time score, against the
UNSIGNED second-half columns. One bad fixture stopped every settle. The statement is now
guarded and narrowed so an impossible pair can no longer poison the pass.
`node scripts/refetch-fixtures.js --ids <a,b,c> | --inconsistent` force-refetches specific
API-Football fixture ids (or auto-selects every `FINAL_STATUSES` fixture with an ft<ht
inconsistency), re-runs the settle pass and prints the before/after ht/ft/goals with the ids
that changed.

**Give-up threshold, computed in the right clock.** The Invariants section above names the
48h stats give-up window (`STATS_GIVEUP_HOURS`); that threshold is now a
`TIMESTAMPDIFF(HOUR, f.kickoff, NOW())` computed inside the pinned +03:00 SQL session (the
`enrich.js` `KICKOFF_SQL_EXPR` idiom) rather than process-local `new Date(f.kickoff)` math
on a raw column, which used to skew the give-up window on any non-EAT host.

## Odds persistence

`src/db/connection.js` is the only knex instance in the codebase (never raw mysql2); its
session `time_zone` is pinned to +03:00 in `knexfile.js` so SQL `NOW()` compares correctly
against stored EAT wall-clock datetimes - the freeze predicates above rely on this.

`src/db/store.js` owns odds persistence. It upserts `matches` by `(provider,
provider_match_id)`, with an explicit `updated_at` bump because MySQL's ON UPDATE clause
skips a no-op update. It then refreshes `odds_markets` via `src/db/odds-diff.js` as
described in the Invariants section above; `store.js` never touches `completed_at` or
`fixture_id` - those columns are owned by the results and link passes.

**A degraded-but-200 response must not stale-bomb a frozen match (2026-08-19 durability
fix).** `parseBetpawaGame`/`parseBetikaGame` both default to `markets: []` when the
expected array is missing, which is structurally identical to a genuine "no markets right
now" snapshot - feeding it straight into `diffOddsRows` would stale-bomb every fresh
existing row of a match that is never revisited once frozen. `saveMatches` now checks
`emptySnapshotIsSuspect(existingOdds, rows)` (`src/db/odds-diff.js`, pure and total - true
only when the parsed snapshot is empty AND at least one existing row is still fresh) before
touching `odds_markets`: when suspect it skips the diff/stale/delete step entirely, leaves
the existing rows untouched, and logs once (`[store] <provider> <match_id>: empty market
snapshot ignored (kept N existing rows)`). A genuine first sighting with zero markets
(nothing existing yet) is unaffected.

`store.js` also writes `matches.is_virtual` on every upsert (migration
`20260820000002_matches_is_virtual`, indexed), via the pure `isVirtualCompetition` predicate
in `src/db/collector-rules.js` - scrape time is where the provider's own product-naming
taxonomy is known. Because `_matchRow` feeds both the insert and the update branch, a later
correction to the predicate re-classifies existing rows on their next odds refresh, with no
backfill script. Chapter 03 covers what that flag is used
for downstream (excluding simulated competitions from linking work).

**BetPawa handicap lines (fixed 2026-10-10).** A market's identity is (type_name, name,
handicap), so the handicap must be the line's number. BetPawa's 3-Way Handicap prices carry
it as text (`"Home -3"`, `"Away +3"`), and `Number()` of that is NaN, which reached the DB as
NULL: every line of the market collapsed onto one identity, measured at 6,729 of 153,135
rows on a live day. `betpawaHandicap` in `src/db/collector-rules.js` now falls back to the
row's `specifier.hcp`, the home-side line shared by all three outcomes of that row. Upgrade
effect: a match already holding the merged NULL rows gets the per-line rows on its next
refresh, and the old NULL rows are flagged stale by the normal retention rule (kept, not
deleted). Completed matches are never refetched, so their stored rows stay as they were.

## Odds history and target snapshots

Owner requirement 2026-10-10: keep an accurate chronological account of every odds price
and freeze snapshots at targets. `odds_markets` stays latest-only and untouched (no ALTER on
the 17 M row table); three append-only tables sit beside it (migration
`20261010000003_odds_history`, all `ON DELETE CASCADE` to `matches`; spec
`docs/dev/specs/2026-10-10-1600-odds-history-targets.md`).

| Table | One row per |
|---|---|
| `odds_observations` | logged look at a match (`kind` first / baseline / update, `source` light / full / manual / due / cli, the canonical `kickoff_at` the gate used, `markets`, `changes`) - written even when nothing moved |
| `odds_changes` | price event of one identity: `first_seen`, `changed` (`prev_odds` = old), `revived` (stale market back), `stale` (vanished; `odds` = last seen), `baseline` |
| `odds_target_snapshots` | target of a match, UNIQUE `(match_id, target)`, written once |

**Write path.** `saveMatches` (`src/db/store.js`) computes the events with the pure
`diffOddsChanges` (`src/db/odds-diff.js`; prices compared in integer cents, identity exactly
as `oddsIdentity`) against the `odds_markets` rows it read BEFORE writing, and writes the
observation plus changes through `src/odds-history.js#writeObservation` inside the same
transaction - a rollback or `withRetry` retry takes the log with it. Unchanged prices write
nothing. Gates: `ODDS_HISTORY_ENABLED`; not completed (already skipped); not a suspect empty
snapshot (the guard suppresses history rows too); and the DATABASE clock (one `NOW(3)` probe
kept as an offset for 5 minutes) strictly before the canonical kickoff - the fixture's when
linked, else the snapshot's own `start_time`; an unparseable kickoff fails closed
(`historyGateOpen`). Times are EAT wall-clock `DATETIME(3)`, read back through `DATE_FORMAT`
(the TZ-decode hazard).

**Baseline keeps replay exact.** The state at time X is, per identity, its last event at or
before X (`replayState`). If `odds_markets` ever moved without the log seeing it - a match
that pre-dates the feature, history switched off for a while, an odds write after the
canonical kickoff followed by a reschedule - diffing against `odds_markets` would miss
changes forever. `observationKind` detects all three the same way: odds on file and either
no logged look yet, or the newest `odds_markets` timestamp (`GREATEST(created_at,
updated_at)`) more than 60 s past the last logged look. That look is logged `baseline`:
every snapshot market as `baseline` plus a `stale` for every on-file identity absent from
it. A false baseline only costs rows, never correctness.

**Targets.** `opening` = the first logged look; `t24h`/`t3h`/`t1h`/`closing` = canonical
kickoff minus 24h / 3h / 1h / 0. `src/odds-history.js#materializeTargets` freezes, via the
pure `planTargetFreezes`: opening as soon as a look exists; a timed target once the database
clock is 2 minutes past `target_at` (so an in-flight look stamped just before has
committed). The row stores the last logged look at or before `target_at` (`observed_at`),
`lag_seconds = target_at - observed_at`, `quality` (`ok` within
`ODDS_TARGET_MAX_LAG_MINUTES`, `lagged` beyond, `missing` when no look exists at or before
the target - never filled from a later look, `baseline` for an opening captured by a
baseline look), the market count, and `as_of_change_id` - the highest change id at or before
`observed_at`. Markets are NOT copied: the read surface replays the log up to that id, which
cannot change because the log is append-only. One `INSERT IGNORE` per match is the only
write; an existing row is never touched. It runs after every `saveMatches` for the matches it
logged (cap 2000) and as the light pass's bounded `odds targets` sweep over kickoffs in
[now - 3d, now + 2d] (cap 500) for targets that passed with no later look (most closings).
A failure there never fails a save: the next call freezes the same rows with the same
deterministic result.

**Reschedules.** `target_at` follows the canonical kickoff at freeze time, so a kickoff that
moves before a target is due simply moves the target. Once frozen, a row keeps the
`kickoff_at` it was frozen under; the read surface flags `kickoff_moved` when the current
canonical kickoff differs by a minute or more. The change log keeps recording against the
current kickoff, so raw history for the new schedule stays complete.

**Sync.** `scripts/lib/sync-rules.js` windows the three tables by match like
`odds_markets`: a windowed pull's `matches` DELETE cascades to them locally and the dump
REPLACEs them from live.

**Storage** is the open owner decision: estimated 23-46 GB/year at about 1,400 matches/day
(first sightings ~248k rows/day plus the moved share of ~2.65 M re-observed prices/day, ~160
B/row). The true moved share is one query away:
`SELECT SUM(changes)/SUM(markets) FROM odds_observations WHERE kind='update'`.

## Pinnacle reference odds (2026-10-18)

API-Football relays Pinnacle (bookmaker 4), the sharpest book it carries. Research on
2026-10-18 found our walk-forward calibration converges on the Kenyan price, so the only
external information that predicts beyond it is Pinnacle's line (chapter 05 "Sharp-anchored
Pick shadow"). API-Football **purges odds about 7 days after a fixture**: a line that is not
captured here is gone, so the capture runs every day.

| Piece | What it does |
|---|---|
| `src/apisports.js#fetchBookmakerOdds` | `GET /odds?date=D&bookmaker=4` (paged, ~10 fixtures a page, ~75 pages on a busy Saturday) or `GET /odds?fixture=ID&bookmaker=4`; the normal `_getPage` quota floor (the tracked count expires at 00:00 UTC, `dailyRemaining`) and per-minute pacing (`src/db/rate-rules.js`) |
| `src/apisports-odds.js` (pure, zod) | `buildReferenceRows`: bet 1 Match Winner Home/Draw/Away to `1`/`X`/`2`, bet 5 Goals Over/Under at the 1.5 / 2.5 / 3.5 lines to `O 2.5`/`U 2.5` and so on; quarter and whole lines, halves and every other bet ignored; the API `update` stamp converted to EAT wall clock; one bad item skipped and counted, never thrown |
| `src/reference-odds.js` | persistence, the kickoff freeze, the due moments, the shadow build and settle |
| `reference_odds` (migration `20261018000001_reference_odds`) | one row per (fixture, bookmaker, market, upstream `update` stamp): `price`, `source_updated_at`, `captured_at`, `source` (full / due / cli); FK `ON DELETE CASCADE` to `fixtures` |

**Append-only, pre-kickoff only.** Rows are inserted with `INSERT IGNORE` on the unique
`(fixture_id, bookmaker_id, market, source_updated_at)`, so a re-capture of an unchanged line
writes nothing and a moved line adds rows; nothing is ever updated or deleted. Rows are kept
only for fixtures we hold whose **canonical** `fixtures.kickoff` is still ahead (checked
immediately before the insert), the same freeze rule as the odds history.

**When it runs.** The full sweep pages today..+2 after the daily multibet step, one guarded
unit per date (`reference odds <date> (Pinnacle)`), then builds the shadow per date
(`anchored picks <date> (shadow)`). The writer tick fetches one fixture at its **T-3h and
T-1h** moments (`planReferenceDue` in `src/db/anchor-rules.js`: due while now is within
`ODDS_DUE_LEAD_MINUTES` either side of the moment and nothing was captured since its window
opened; capped by `ODDS_DUE_MAX_PER_TICK`; correlated upcoming fixtures only) right after the
odds due lane, under the same yield rule, and rebuilds the shadow for the touched days. A
fixture without a line is remembered in memory for 4 hours so it is not refetched every tick.
Cost: about 75 requests on a busy day for the sweep plus about 2 per correlated fixture, well
inside the Ultra plan's 75k/day. Switch: `REFERENCE_ODDS_ENABLED` (Admin -> Settings, live).
CLI: `node src/index.js reference [date]`.

Parser check against the research capture (`tmp/pin/pin.ndjson`, 295 real pages,
2026-10-11..10-17): 2,890 items, 0 skipped, 2,734 complete 1X2 lines, every one devigging to
exactly 1.

**Sync.** `reference_odds` (canonical) and `anchored_picks` (derived) are in
`scripts/lib/sync-rules.js` `SYNC_TABLES`, windowed by fixture kickoff.

## Market taxonomy (M2) and the column catalog

`src/markets.js` is the canonical, fixed odds-market registry: 1, X, 2, 1X, X2, 12, and U/O
lines 0.5 through 6.5 (defaults 1.5-4.5). One registry drives both the JS odds pivot and the
SQL sort/filter conditions, and it matches markets by `type_name`, never `type_id`, because
Betika reuses ids across different markets.

**The M2 all-markets path (2026-07-15)** is a parallel, generic taxonomy that sits
ALONGSIDE that fixed registry, which stays untouched and remains the ONLY thing feeding
predictions - this whole path is display/filter/sort only (predictions are M3's
territory). `canonicalMarket(row)` maps ANY provider `(type_name, name, handicap)` to a
stable cross-provider `{key, group, label, columnizable}` via `MARKET_FAMILIES` plus
`_normType`, which strips Betika's `1ST/2ND HALF -`/`N MINUTES -` prefixes and BetPawa's `|
First/Second Half` suffixes into a `period` tag, folds team-embedded `<TEAM> TOTAL` /
`{home}/{away}` phrasing into `team_total`, and tags `A & B`/`A and B` combos - with a
deterministic `raw:` passthrough so nothing is silently dropped. `marketIdentity(qb, key)`
is the generic WHERE builder: canonical keys delegate to `whereMarket`; the simple families
`GG`/`NG`/`DNB1`/`DNB2`/`ODD`/`EVEN` match exact real FT spellings (Betika has NO DNB or
odd/even markets - BetPawa-only); `TT:`/`combo:`/`HTFT:`/`CS:`/`raw:`/period-tagged keys
fall back to best-effort LIKE matching against lossy slugs.

`discoverMarketColumns(rows, {minMatches=200})` builds the column catalog from data with a
per-canonical-key SUMMED coverage threshold, which caps Betika's roughly 16,000-`type_name`
dynamic tail (canonical keys are seeded coverage-exempt; `filter-only` keys are excluded;
BTTS and DNB are promoted to `default`). `isKnownMarketKey(key)` gates `_sqlTarget`
(mirroring `marketIdentity`'s branches and reusing its `_PERIOD_TAG`/`_SIMPLE_FT_TYPES`
tables): an unknown or garbage key returns `null`, which throws a `TypeError`, which the
server turns into a 400. `columnizable` is one of `column`/`grouped`/`filter-only`.

## Read layer (`src/db/records.js`)

`src/db/records.js` is the read layer behind the visualization API. `queryRecords()`
returns correlated records only, with multi-sort and filters: comparison ops
`eq/ne/gt/gte/lt/lte`, text ops `like`/`not-contains`, and CSV-list ops `in`/`not-in` (via
`filter-csv.js`, below); a text/set op against a base field with a `like_sql` target - for
example `tip` matching against `fp.tip_market` - works the same way. Pagination is
optional: `per_page: 'all'` disables it (what the web table uses), while the CSV export
still pages. A `providers` array filters bookmakers, and `completed: false` hides concluded
games.

`columnCatalog()` discovers market columns from `odds_markets` via `discoverMarketColumns`
(M2, above): `count(distinct match_id)` per `(type_name, name, handicap)`, keeping every
canonical key plus any `column`/`grouped` family with 200-match coverage or better, with
BTTS and DNB promoted `default`. STATS columns are discovered dynamically from
`fixture_statistics`, and `providers` are discovered from `matches`, so a new bookmaker or
stat type appears in the settings UI with no frontend change.

**The coverage aggregate is BATCHED, and must stay that way (2026-08-31).** It ran as one
statement over the whole 11.0M-row table and the shared live host killed it every single
time (`PROTOCOL_CONNECTION_LOST` at ~18.7s), which is how `meta.column_catalog` came to sit
nine days stale while every reader served the stored copy at 0.029s and nothing looked
wrong. `_marketCoverageRows()` now walks an explicit list of `type_name` values,
`CATALOG_TYPE_BATCH` (1000) at a time. Two cheaper-looking chunkings were measured on the
live host and REFUTED - do not re-propose either without new evidence:

| Approach | Result |
|---|---|
| `match_id` range window | 16.9s for 5,000 ids, no better than the full scan - `match_id` is the LAST column of `odds_markets_catalog_index`, so a range on it has no usable prefix |
| keyset cursor on `type_name` | silently LOSSY: 201,390 of 220,755 tuples. `type_name > ?` compares under `utf8mb4_unicode_ci` while the JS boundary check compares exactly, so collation-equal variants are skipped |
| explicit `type_name` batches | 220,755 tuples, exact, 37 queries, 16.3s, worst query 3.7s |

Exactness is by construction rather than luck: SQL's own `DISTINCT` collapses each
collation class to one representative, so every class lands in exactly one batch.
`count(distinct match_id)` is KEPT - `count(*)` survives the full scan at 6.31s but
overcounts by 0.087% (the catalog tuple is not unique per match), and 3s is not worth
trading exactness for.

`saveMatches`' per-provider prefetch is bounded the same way (`MATCH_LOOKUP_CHUNK`, 500).
Its width came from the bookmaker's slate - a measured 2,007 games on Betika's 2026-08-29
peak - and while an indexed lookup on that unique key has never been the step that failed,
an unbounded statement width is exactly the shape that killed the two scans above.

**Payload size is a standing tension.** The odds pivot (`_hydrate`) keys each price by
`canonicalMarket().key` and skips only `filter-only` rows, so `row.markets`/
`row.markets_stale` carry every canonical plus `column`/`grouped` key a match offers - on a
rich Betika date that is tens to 100+ keys per row. The extras enable no-refetch
sort/filter, but the default view only shows canonical+BTTS+DNB. Since the 2026-07-17 perf
pass the pivot is catalog-gated: only the keys `discoverMarketColumns` offers ride the
payload, `?markets=all` bypasses the gate per request, and before the first in-process
`columnCatalog()` call the pivot is ungated (the serve process arms it at boot via the A5
warm - see chapter 01). Deeper cuts are decision-gated: the catalog itself admits roughly
275 keys (`markets` is 64% of a guest payload), and the reasoning JSON
(`tip_breakdown`/`tip_ai_review`/`hot_review`/`hot_signals`) has been RENDERED for every
entitled tier since the 2026-08-19 feature registry, so it rides the wire again - a full
day measured 182 KB gzipped against about 106 KB before. `API_DETAILS=0` is the lever that
stops shipping that reasoning JSON, at the cost of blanking those surfaces for every tier
regardless of entitlement.

`_sqlTarget` builds a `MIN(price)` pivot via `marketIdentity` for any key `isKnownMarketKey`
accepts - the server does NOT validate keys against the catalog itself; that gate lives in
`_sqlTarget`. Pre-match stats prefer the frozen `fixture_prematch` snapshot wholesale when
one exists (see "Pre-match snapshots" above); fixtures predating that feature fall back to
live rank/form (standings) and H2H (fixtures history) derivation. The rolling-goals columns
(`h2h_count`, `home/away_goals_h2h`, `home/away_goals_oth`, and the compact `"gf/ga (avg)"`
strings) are snapshot-only. Score and goals are only surfaced once the fixture status is
final, since bookmaker pre-match scores are garbage.

**Orientation display swap (2026-08-20, audit F2).** The stored score columns are always
in the CANONICAL fixture's orientation; when `matches.sides_swapped` is set (maintained by
`src/link.js`'s `revalidateOrientation` - chapter 03's territory), the hydrate step swaps
the home/away score before rendering, so the displayed result always agrees with the
bookmaker team names shown beside it. The goals-sum sort and the settle SQL are untouched
either way - this is display-only.

**The served `start_time` is the canonical kickoff (2026-08-24).** Whenever the match is
linked the payload carries `f.kickoff`, falling back to the bookmaker `m.start_time` only
for uncorrelated rows. Filtering, day selection and ordering all stay on the indexed
`m.start_time`, so query plans are untouched - only the displayed value moves. The reason
is that `store.js` rewrites `start_time` from the provider feed on every odds refresh, so
it goes stale for good on a reschedule the bookmaker never relists: 92 links measured 60+
minutes adrift, showing games under never-played dates. Overwriting the stored column once
linked would be undone within one light pass, so this is a read-time reconciliation of a
display problem, mirroring the `sides_swapped` precedent above - the stored bookmaker data
stays exactly as the provider sent it.

Rows also carry `updated_at` (odds refresh time, and only that - since 2026-08-24 the
link pass pins the column rather than bumping it; chapter 03), `markets_stale` (last-seen prices of
vanished markets), `available` (false once the fixture is terminal, the match completed,
or the latest update had no markets), and `elapsed` (live match minute, display-only - the
Status tooltip appends it for in-play statuses; refreshed by the results settle pass, so at
most one light cadence stale).

**Multi-instance reads (2026-08-19).** `columnCatalogFromMeta()` is the follower-safe
read: it serves the writer-persisted `meta.column_catalog` (`src/meta.js`) instead of
repeating the `odds_markets`/`fixture_statistics` scan, falling back to a live
`columnCatalog()` compute only when meta is still empty (the very first boot ever, before
the writer's first OK refresh). `/api/columns` and a follower's catalog warm call it in
place of `columnCatalog()` directly.

## Shared pure helpers

A handful of small, zero-import modules back the pipeline and are shared verbatim (or
close to it) between server and tooling:

- **`src/db/filter-csv.js`** - the pure CSV-list parser `parseFilterList` (offline-tested)
  behind the `in`/`not-in` filter operators, shared VERBATIM by the server (`records.js`)
  and the web app (`filterValues.js`, an out-of-root import). Values are comma-separated;
  double-quote an item to include commas or spaces (`""` inside becomes a literal quote);
  empty items are dropped.
- **`src/utils.js`** - shared helpers `_date`, `_dtime`, `_batch`. `_batch` runs promises
  at a bounded concurrency; DB-writing batches must stay at concurrency 1, because
  parallel delete+insert transactions deadlock on InnoDB index gap locks.

---
*Update this chapter when: a data source or table class is added, a fetch-once/freeze/
settle invariant changes, market identity rules change, the snapshot windows move, a
collector's page-classification or retry policy changes, API-Football quota/pacing/give-up
knobs change, the M2 market taxonomy or column catalog changes, or `records.js`'s payload
shape / orientation-swap / multi-instance catalog read changes (`src/apisports.js`,
`src/apisports-fixtures.js`, `src/apisports-events.js`, `src/betpawa.js`, `src/betika.js`,
`src/db/collector-rules.js`, `src/db/store.js`, `src/db/odds-diff.js`,
`src/db/connection.js`, `src/prematch.js`, `src/db/prematch-calc.js`, `src/markets.js`,
`src/db/records.js`, `src/db/filter-csv.js`, `src/utils.js`).*
