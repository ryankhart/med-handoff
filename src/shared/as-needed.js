// As-needed (PRN) dose rules: minimum gap between doses and rolling 24-hour limits.
// Pure functions shared by server and browser.
//
// Rules on a medicine (all optional except minIntervalMinutes for PRN):
//   minIntervalMinutes  minimum time between two doses
//   maxDoses24h         most doses in any rolling 24 hours
//   maxAmount24h        most total amount (in the medicine's unit) in any rolling 24 hours
//   doseMin / doseMax   usual single dose range (e.g. 0.25–0.5 mL)
//
// A dose is { at: ms, amount: number|null, status: 'given' | 'skipped' | 'refused' }.

const DAY = 86400000;

/**
 * Status of an as-needed medicine at `now`.
 * nextAllowedAt is the earliest instant a dose of `plannedAmount` (default: doseMin, else 0)
 * satisfies every rule, or null if no rule blocks it.
 */
export function prnStatus(rules, doses, now, plannedAmount) {
  const given = doses.filter((d) => d.status === 'given' && d.at <= now).sort((a, b) => a.at - b.at);
  const last = given.length ? given[given.length - 1] : null;
  // The smallest usual dose (or the one fixed dose): "can give" means that much still fits.
  const amount = plannedAmount ?? rules.doseMin ?? rules.doseAmount ?? 0;
  const windowDoses = given.filter((d) => d.at > now - DAY);
  const count24 = windowDoses.length;
  const amount24 = round(windowDoses.reduce((s, d) => s + (d.amount ?? 0), 0));

  const blocks = [];
  if (last && rules.minIntervalMinutes) {
    const t = last.at + rules.minIntervalMinutes * 60000;
    if (t > now) blocks.push({ until: t, reason: 'interval' });
  }
  if (rules.maxDoses24h) {
    if (count24 >= rules.maxDoses24h) {
      // Allowed again once enough doses age out of the window.
      const idx = count24 - rules.maxDoses24h; // oldest dose that must drop out
      blocks.push({ until: windowDoses[idx].at + DAY, reason: 'maxDoses' });
    }
  }
  if (rules.maxAmount24h) {
    if (amount24 + amount > rules.maxAmount24h + 1e-9) {
      // Drop doses oldest-first until the planned amount fits.
      let total = amount24;
      let until = null;
      for (const d of windowDoses) {
        total = round(total - (d.amount ?? 0));
        until = d.at + DAY;
        if (total + amount <= rules.maxAmount24h + 1e-9) break;
      }
      // A single dose bigger than the whole daily limit never fits: say so instead of a time.
      if (amount > rules.maxAmount24h + 1e-9) blocks.push({ until: null, reason: 'noFit' });
      else blocks.push({ until, reason: 'maxAmount' });
    }
  }
  // Moving forward to one block's end can't violate another's, because each rule's block
  // end only depends on doses already given; the latest end satisfies all of them.
  const noFit = blocks.find((b) => b.reason === 'noFit');
  const worst = noFit || blocks.reduce((a, b) => (a && a.until >= b.until ? a : b), null);
  return {
    allowedNow: !worst,
    nextAllowedAt: worst ? worst.until : null,
    reason: worst ? worst.reason : null,
    reasons: blocks.map((b) => b.reason),
    lastDose: last,
    count24h: count24,
    amount24h: amount24,
    remainingDoses24h: rules.maxDoses24h ? Math.max(0, rules.maxDoses24h - count24) : null,
    remainingAmount24h: rules.maxAmount24h ? round(Math.max(0, rules.maxAmount24h - amount24)) : null,
  };
}

/** Warnings for a single planned dose amount against the usual range. */
export function amountWarnings(rules, amount) {
  const w = [];
  if (amount == null || Number.isNaN(amount)) return w;
  if (amount <= 0) w.push({ code: 'nonPositive', text: 'Amount must be more than zero' });
  if (rules.doseMin != null && amount < rules.doseMin - 1e-9) w.push({ code: 'belowRange', text: `Less than the usual dose (${rules.doseMin})` });
  if (rules.doseMax != null && amount > rules.doseMax + 1e-9) w.push({ code: 'aboveRange', text: `More than the usual dose (${rules.doseMax})` });
  return w;
}

export function round(n) {
  return Math.round(n * 1000) / 1000;
}
