// Pure calendar-day rules (zero imports). Days are 'YYYY-MM-DD' EAT strings.

const DAY_MS = 86_400_000;

// The past days that have no games: every day after the first day with data and
// before `today` that is missing from `daysWithData`. Today and later are never
// listed - their games may still arrive.
export function emptyPastDays(daysWithData, today) {
    const have = new Set(daysWithData);
    const first = [...have].sort()[0];
    if (!first) return [];
    const out = [];
    for (let t = Date.parse(first); t < Date.parse(today); t += DAY_MS) {
        const day = new Date(t).toISOString().slice(0, 10);
        if (!have.has(day)) out.push(day);
    }
    return out;
}
