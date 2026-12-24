import { fetchBetpawaGames } from './betpawa.js';
import { fetchBetikaGames } from './betika.js';
import { oddsProviderEnabled } from './odds-providers.js';
import { fetchApisportsFixtures, settleApisportsResults, fetchApisportsStats, fetchApisportsStandings, fetchApisportsHistory, fetchApisportsPredictions } from './apisports.js';
import { saveMatches, completedMatchIds } from './db/store.js';
import { linkMatches } from './link.js';
import { updatePrematchSnapshots } from './prematch.js';
import { updateHotPicks, performanceSummary } from './hotpicks.js';
import { drainAiReviews } from './ai-worker.js';
import { buildDailySlip, settleDailySlips } from './daily-slip.js';
import { enrichFixtures } from './enrich.js';
import { captureReferenceDate, buildAnchoredPicks, settleAnchoredPicks } from './reference-odds.js';
import { exportRecords } from './export.js';
import { backfillGeo } from './geo.js';
import { sendSms, smsBalance, smsDelivery } from './sms/index.js';
import { runStartPipeline } from './pipeline.js';
import { closeDb } from './db/connection.js';
import { loadOverrides } from './settings.js';
import { _date, _dtime } from './utils.js';
import { haltRequested, HALT_FILE } from './halt.js';

(async () => {
    const args = 'undefined' !== typeof process && Array.isArray(process.argv) ? process.argv : [];
    const script = String(args[1] ?? '').split(/[\\\/]/g).pop();
    if (!script) throw new TypeError('Failed to get process script name!');
    const action = args[2], value = args[3];

    // The .HALT kill-switch must stop CRON writers too, not just serve.
    // Otherwise dropping the file - the documented emergency lever, used
    // precisely when cPanel's Stop button fails - takes the serve process down
    // while a configured pipeline or `aireview` cron keeps opening a SECOND
    // writer against the same database. That is exactly the concurrent-writer
    // configuration the single-slot job design exists to prevent, now with the
    // in-process guard gone. Refuse the same way the server boot does.
    if (haltRequested()) {
        console.error(`[halt] ${HALT_FILE} present - refusing to run. Delete it to resume.`);
        process.exitCode = 1;
        return;
    }

    // M6 (spec decision 5): CLI actions must run under the SAME effective
    // gates as the serve process - a cron sweep ignoring an admin override of
    // TIP_MIN_PRICE would silently split the tip ledger into two populations
    // (the policy-regime trap). Never rejects; pre-migration DBs get an empty
    // override set and env defaults apply.
    await loadOverrides();

    // Default (`npm run start`): full pipeline, today + 3 days ahead.
    // `start [days]` or a bare number (`npm run start -- 5`) overrides the sweep.
    if (!action || action === 'start' || /^\d+$/.test(action)) {
        await runStartPipeline(/^\d+$/.test(action) ? action : value);
        return;
    }

    if (action === 'betpawa' || action === 'betika') {
        if (!oddsProviderEnabled(action)) {
            console.warn(`[!] ${action} is switched off (Admin -> Settings, ODDS_BETIKA_ENABLED).`);
            return;
        }
        const exclude = await completedMatchIds(action, `${_dtime(_date(value)).substring(0, 10)} 00:00:00`);
        const res = action === 'betpawa' ? await fetchBetpawaGames(value, exclude) : await fetchBetikaGames(value, exclude);
        console.debug(`Found ${res.length} games.`);
        const c = await saveMatches(res, { source: 'cli' });
        console.debug(`[+] ${action}: ${c.inserted} inserted, ${c.updated} updated, ${c.skipped} skipped (completed), ${c.markets} odds market rows saved.`);
        await linkMatches(action); // auto-correlate new matches
        return;
    }

    if (action === 'fixtures') {
        const c = await fetchApisportsFixtures(value);
        console.debug(`[+] fixtures: ${c.fixtures} fixtures, ${c.leagues} leagues, ${c.teams} teams upserted (quota remaining: ${c.quota_remaining}).`);
        await linkMatches(); // auto-correlate against the new canonical fixtures
        return;
    }

    if (action === 'link') {
        await linkMatches(value === 'betpawa' || value === 'betika' ? value : null);
        return;
    }

    if (action === 'stats') {
        const c = await fetchApisportsStats();
        console.debug(`[+] stats: ${c.fixtures} fixtures processed - ${c.statistics} statistics, ${c.lineups} lineups (${c.players} players), ${c.events} events (quota remaining: ${c.quota_remaining}).`);
        return;
    }

    if (action === 'standings') {
        const c = await fetchApisportsStandings();
        console.debug(`[+] standings: ${c.leagues} league/seasons, ${c.rows} rows saved, ${c.empty} without tables (quota remaining: ${c.quota_remaining}).`);
        return;
    }

    if (action === 'history') {
        const c = await fetchApisportsHistory();
        console.debug(`[+] history: ${c.fixtures} fixtures processed, ${c.saved} historical fixtures saved (quota remaining: ${c.quota_remaining}).`);
        return;
    }

    if (action === 'prematch') {
        const c = await updatePrematchSnapshots();
        console.debug(`[+] prematch: ${c.written} snapshots upserted (${c.fixtures} upcoming correlated fixtures).`);
        return;
    }

    if (action === 'predictions') {
        const c = await fetchApisportsPredictions();
        console.debug(`[+] predictions: ${c.fixtures} fixtures processed, ${c.saved} predictions saved (quota remaining: ${c.quota_remaining}).`);
        return;
    }

    if (action === 'hotpicks') {
        const c = await updateHotPicks();
        console.debug(`[+] hotpicks: ${c.settled} settled (${c.tips_settled} tips), ${c.written} evaluated, ${c.hot} hot, `
            + `${c.tips} tips, ${c.tips_skipped} skipped ineligible `
            + `(AI reviews pending: ${c.pending_reviews.hot} hot, ${c.pending_reviews.tips} tips - `
            + `run \`node src/index.js aireview\` or let the serve worker drain them).`);
        return;
    }

    // Daily MultiBet: settle pending slips, then build/refresh the date's
    // card (default today EAT). The builder self-freezes once any leg has
    // kicked off, so re-runs are always safe.
    if (action === 'dailyslip') {
        const s = await settleDailySlips();
        const r = await buildDailySlip(value ? _dtime(_date(value)).substring(0, 10) : null);
        if (s.settled) console.debug(`[+] dailyslip: settled ${s.settled} pending slip(s).`);
        if (r.frozen) console.debug(`[+] dailyslip ${r.date}: frozen (started/settled), left as published.`);
        else if (r.noSlip) console.debug(`[+] dailyslip ${r.date}: NO SLIP (fewer than the minimum qualifying legs among ${r.fixtures} fixtures).`);
        else console.debug(`[+] dailyslip ${r.date}: ${r.slip.mood.toUpperCase()} card, ${r.slip.picks} picks`
            + `${r.slip.slip_odds != null ? ` + ${r.slip.slip_odds}x slip` : ', no slip'}.`);
        return;
    }

    // Pinnacle reference odds (API-Football bookmaker 4) for one date (default
    // today..+2), then settle + rebuild the Sharp-anchored Pick shadow for
    // those dates. Bills ~1 request per 10 fixtures; idempotent (an unchanged
    // line is a no-op, kicked-off fixtures are never written).
    if (action === 'reference') {
        const base = _date(value);
        const dates = (value ? [0] : [0, 1, 2]).map(i =>
            _dtime(new Date(base.getFullYear(), base.getMonth(), base.getDate() + i)).substring(0, 10));
        for (const dt of dates) {
            const c = await captureReferenceDate(dt, { source: 'cli' });
            console.debug(`[+] reference ${dt}: ${c.items} items, ${c.lines} lines for ${c.fixtures} upcoming fixtures (${c.skipped} skipped, ${c.skipped_closed} already kicked off).`);
        }
        const s = await settleAnchoredPicks();
        if (s.settled) console.debug(`[+] anchored: settled ${s.settled} shadow leg(s).`);
        for (const dt of dates) {
            const a = await buildAnchoredPicks(dt);
            console.debug(`[+] anchored ${dt}: ${a.eligible} eligible of ${a.with_line} with a line (${a.strong} strong), card ${a.card}.`);
        }
        return;
    }

    // Manual drain of the background AI-review queue - for cron-only
    // deployments (no long-running serve) or ad-hoc catch-up. Idempotent:
    // the derived pending predicate makes a re-run resume where it stopped.
    if (action === 'aireview') {
        const s = await drainAiReviews();
        if (s.skipped) console.debug(`[+] aireview: skipped (${s.skipped}).`);
        else console.debug(`[+] aireview: hot ${s.hot.billed} billed (${s.hot.vetoed} vetoed, ${s.hot.errors} errors), `
            + `tips ${s.tips.billed} billed (${s.tips.vetoed} vetoed, ${s.tips.errors} errors, ${s.tips.skipped} over budget), `
            + `day budget left ${s.budget_left}${s.aborted ? ` [ABORTED: ${s.aborted}]` : ''}.`);
        return;
    }

    if (action === 'enrich') {
        const r = await enrichFixtures();
        console.debug(`[+] enrich: ${r.fixtures} fixtures, ${r.written} insights written, ${r.errors} errors, ${r.skipped} over cap.`);
        return;
    }

    if (action === 'performance') {
        const p = await performanceSummary();
        // Flat tables: one row per window / bucket, per pick stream
        const _rows = (label, blocks) => Object.entries(blocks).map(([key, s]) => ({
            [label]: key, picks: s.picks, hits: s.hits, misses: s.misses, pending: s.pending,
            'hit-rate': s.rate == null ? '-' : `${(s.rate * 100).toFixed(1)}%`,
            'avg price': s.avg_price ?? '-',
            'break-even': s.break_even == null ? '-' : `${(s.break_even * 100).toFixed(1)}%`,
            profit: s.profit, roi: s.roi == null ? '-' : `${(s.roi * 100).toFixed(1)}%`,
        }));
        for (const [name, stream] of [['TIPS', p.tips], ['HOT PICKS (O 2.5)', p.hotpicks]]) {
            console.log(`\n=== ${name} - flat-stake performance (1 unit/pick) ===`);
            console.table(_rows('window', stream.windows));
            for (const [bucket, blocks] of Object.entries(stream.buckets)) {
                console.log(`--- by ${bucket} (all time) ---`);
                console.table(_rows(bucket, blocks));
            }
            const v = stream.ai_impact.vetoed;
            console.log(`--- AI-vetoed (excluded above): ${v.picks} picks, `
                + `${v.hits}/${v.misses} hit/miss, profit ${v.profit} -> veto saved ${stream.ai_impact.saved} units ---`);
        }
        return;
    }

    if (action === 'export') {
        const c = await exportRecords(value);
        console.debug(`[+] export: ${c.rows} correlated records (${c.date}) -> ${c.file}`);
        return;
    }

    if (action === 'results') {
        const c = await settleApisportsResults();
        console.debug(`[+] results: ${c.refreshed} fixtures refreshed, ${c.settled} matches settled, ${c.fallback_completed} fallback-completed (quota remaining: ${c.quota_remaining}).`);
        return;
    }

    if (action === 'geo') {
        const c = await backfillGeo();
        console.debug(`[+] geo: ${c.discovered} new IP(s) - ${c.resolved} resolved, ${c.unresolvable} unresolvable, ${c.private} private; ${c.applied ?? 0} visit rows updated.`);
        return;
    }

    if (action === 'sms') {
        // sms balance | sms delivery <unique_id> | sms send <phone> <text...>
        if (value === 'balance') {
            console.debug('[+] sms balance:', await smsBalance());
        } else if (value === 'delivery') {
            if (!args[4]) throw new TypeError('Usage: sms delivery <unique_id>');
            console.debug('[+] sms delivery:', await smsDelivery(args[4]));
        } else if (value === 'send') {
            if (!args[4]) throw new TypeError('Usage: sms send <+E164phone> <text...>');
            const text = args.slice(5).join(' ') || 'Odds Pro test message';
            console.debug('[+] sms send:', await sendSms({ to: args[4], text }));
        } else {
            console.warn('Usage: node src/index.js sms <balance | delivery <unique_id> | send <+phone> <text>>');
        }
        return;
    }

    console.warn(`[!] Unsupported action: ${action}`);
})()
.catch(e => {
    process.exitCode = 1;
    console.error(e);
})
.finally(() => closeDb());
