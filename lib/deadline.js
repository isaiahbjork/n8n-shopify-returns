// The return deadline for one delivered package.
//
// The rule (from the store's policy): 7 calendar days after delivery, counting the day after
// delivery as day 1, in the customer's own timezone. If day 7 is a Sunday or a day post offices are
// closed, the deadline moves to the next postal business day (Saturday counts: post offices open).
// Holidays inside the window don't extend it; only where the last day lands matters.
//
// Self-contained: inlined into Code nodes by build-workflows.mjs and imported by the tests.

// Days USPS post offices are closed, 2026-2027. When a holiday falls on a weekend, both the day and
// the federal "observed" weekday are listed. Update this table once a year (usps.com/holidays).
export const USPS_CLOSED = {
  '2026-01-01': "New Year's Day",
  '2026-01-19': 'Martin Luther King Jr. Day',
  '2026-02-16': "Washington's Birthday",
  '2026-05-25': 'Memorial Day',
  '2026-06-19': 'Juneteenth',
  '2026-07-03': 'Independence Day (observed)',
  '2026-07-04': 'Independence Day',
  '2026-09-07': 'Labor Day',
  '2026-10-12': 'Columbus Day',
  '2026-11-11': 'Veterans Day',
  '2026-11-26': 'Thanksgiving Day',
  '2026-12-25': 'Christmas Day',
  '2027-01-01': "New Year's Day",
  '2027-01-18': 'Martin Luther King Jr. Day',
  '2027-02-15': "Washington's Birthday",
  '2027-05-31': 'Memorial Day',
  '2027-06-18': 'Juneteenth (observed)',
  '2027-06-19': 'Juneteenth',
  '2027-07-04': 'Independence Day',
  '2027-07-05': 'Independence Day (observed)',
  '2027-09-06': 'Labor Day',
  '2027-10-11': 'Columbus Day',
  '2027-11-11': 'Veterans Day',
  '2027-11-25': 'Thanksgiving Day',
  '2027-12-24': 'Christmas Day (observed)',
  '2027-12-25': 'Christmas Day',
  '2027-12-31': "New Year's Day (observed)", // Jan 1, 2028 is a Saturday
};
export const HOLIDAY_TABLE_YEARS = [2026, 2027];

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// The calendar date ('YYYY-MM-DD') of an instant in a timezone.
export function localDate(instant, timeZone) {
  const t = new Date(instant);
  if (Number.isNaN(t.getTime())) throw new Error(`not a date: ${JSON.stringify(instant)}`);
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
}

export function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function weekday(date) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

// Minutes the timezone is ahead of UTC at an instant (Phoenix: -420).
function offsetMinutes(ms, timeZone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value]),
  );
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - ms) / 60000);
}

// The last instant of a local calendar day, as UTC ISO.
export function endOfDay(date, timeZone) {
  const [y, m, d] = date.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, 23, 59, 59, 999);
  let t = wall - offsetMinutes(wall, timeZone) * 60000;
  t = wall - offsetMinutes(t, timeZone) * 60000; // settle across a DST change
  return new Date(t).toISOString();
}

export function formatDate(date, { year = false } = {}) {
  const [y, m, d] = date.split('-').map(Number);
  const s = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: year ? 'numeric' : undefined }).format(new Date(Date.UTC(y, m - 1, d)));
  return s;
}

export function returnDeadline(deliveredAt, timeZone, { days = 7 } = {}) {
  if (!timeZone) throw new Error('the return deadline needs the customer timezone');
  const delivered = localDate(deliveredAt, timeZone);
  // Every date the rule looks at must be inside the table, or a missing holiday would pass silently.
  const covered = (date) => {
    const year = Number(date.slice(0, 4));
    if (!HOLIDAY_TABLE_YEARS.includes(year)) {
      throw new Error(`the USPS holiday table covers ${HOLIDAY_TABLE_YEARS.join(' and ')}; add ${year} before computing a deadline that reaches it`);
    }
    return date;
  };
  covered(delivered);
  let deadline = covered(addDays(delivered, days));
  const moved = [];
  while (weekday(deadline) === 0 || USPS_CLOSED[deadline]) {
    moved.push({ from: deadline, because: weekday(deadline) === 0 ? 'Sunday' : USPS_CLOSED[deadline] });
    deadline = covered(addDays(deadline, 1));
  }
  return {
    delivered_local: delivered,
    deadline,
    deadline_weekday: DAY_NAMES[weekday(deadline)],
    deadline_label: formatDate(deadline),
    ends_at: endOfDay(deadline, timeZone),
    moved,
  };
}

// A local wall-clock time on a date, as a UTC ISO instant ('2026-12-19', '18:40', 'America/Los_Angeles').
export function localTimeToUtc(date, time, timeZone) {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  let t = wall - offsetMinutes(wall, timeZone) * 60000;
  t = wall - offsetMinutes(t, timeZone) * 60000;
  return new Date(t).toISOString();
}
