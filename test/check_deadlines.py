"""An independent check of the return deadlines, in Python, sharing no code with lib/deadline.js.

1. Derives the USPS closing days for 2026-2027 from the federal holiday rules (fixed dates, nth
   weekdays, Saturday holidays observed on Friday, Sunday holidays on Monday) and compares them with
   the table in lib/deadline.js.
2. Works out each customer's timezone from the shipping address in data/orders.json with its own
   state and ZIP table, and checks it against the zone lib/zones.js chose.
3. Computes every delivered package's deadline from data/carrier-plan.json with zoneinfo and compares
   the result with data/deadlines-checked.csv, the table the README number is measured against.

python3 test/check_deadlines.py            verify (exit 1 on any difference)
python3 test/check_deadlines.py --write    rewrite data/deadlines-checked.csv
"""
import csv, datetime as dt, json, pathlib, re, sys
from zoneinfo import ZoneInfo

ROOT = pathlib.Path(__file__).resolve().parent.parent


def nth_weekday(year, month, weekday, n):
    d = dt.date(year, month, 1)
    d += dt.timedelta(days=(weekday - d.weekday()) % 7)
    return d + dt.timedelta(weeks=n - 1)


def last_weekday(year, month, weekday):
    d = dt.date(year, month + 1, 1) - dt.timedelta(days=1)
    return d - dt.timedelta(days=(d.weekday() - weekday) % 7)


def closed_days(year):
    mon, thu = 0, 3
    fixed = [dt.date(year, 1, 1), dt.date(year, 6, 19), dt.date(year, 7, 4), dt.date(year, 11, 11), dt.date(year, 12, 25)]
    floating = [nth_weekday(year, 1, mon, 3), nth_weekday(year, 2, mon, 3), last_weekday(year, 5, mon), nth_weekday(year, 9, mon, 1), nth_weekday(year, 10, mon, 2), nth_weekday(year, 11, thu, 4)]
    days = set(floating)
    for d in fixed:
        days.add(d)
        if d.weekday() == 5:
            days.add(d - dt.timedelta(days=1))
        if d.weekday() == 6:
            days.add(d + dt.timedelta(days=1))
    return days


# Its own table, written from the time zone maps, not copied from lib/zones.js.
ZONE = {'CA': 'America/Los_Angeles', 'WA': 'America/Los_Angeles', 'OR': 'America/Los_Angeles', 'NV': 'America/Los_Angeles',
        'AZ': 'America/Phoenix', 'CO': 'America/Denver', 'UT': 'America/Denver', 'NM': 'America/Denver', 'ID': 'America/Boise',
        'TX': 'America/Chicago', 'IL': 'America/Chicago', 'MN': 'America/Chicago', 'MO': 'America/Chicago', 'TN': 'America/Chicago',
        'FL': 'America/New_York', 'GA': 'America/New_York', 'NY': 'America/New_York', 'MA': 'America/New_York', 'PA': 'America/New_York',
        'DC': 'America/New_York', 'NC': 'America/New_York', 'OH': 'America/New_York', 'MI': 'America/Detroit',
        'HI': 'Pacific/Honolulu', 'AK': 'America/Anchorage'}
SPLIT = {('TX', '799'): 'America/Denver', ('FL', '325'): 'America/Chicago', ('TN', '379'): 'America/New_York'}


def zone(addr):
    return SPLIT.get((addr['provinceCode'], addr['zip'][:3]), ZONE[addr['provinceCode']])


def deadline(delivered_utc, tz, closed):
    local = dt.datetime.fromisoformat(delivered_utc.replace('Z', '+00:00')).astimezone(ZoneInfo(tz)).date()
    d = local + dt.timedelta(days=7)
    while d.weekday() == 6 or d in closed:
        d += dt.timedelta(days=1)
    return local, d


def main():
    # Jan 1, 2028 is a Saturday, so its observed day is Dec 31, 2027.
    closed = closed_days(2026) | closed_days(2027) | {d for d in closed_days(2028) if d.year == 2027}
    js = set(dt.date.fromisoformat(k) for k in re.findall(r"'(\d{4}-\d\d-\d\d)':", (ROOT / 'lib/deadline.js').read_text()))
    problems = []
    if js != closed:
        problems.append(f'holiday table differs: only in JS {sorted(map(str, js - closed))}, only in the rules {sorted(map(str, closed - js))}')
    plan = json.loads((ROOT / 'data/carrier-plan.json').read_text())['trackers']
    orders = {o['name']: o for o in json.loads((ROOT / 'data/orders.json').read_text())['orders']}
    for code, t in plan.items():
        mine = zone(orders[t['order']]['shippingAddress'])
        if mine != t['timezone']:
            problems.append(f"{t['order']}: timezone {t['timezone']} from lib/zones.js, {mine} from this check")
    rows = []
    for code, t in plan.items():
        if not t['delivered_at']:
            continue
        local, d = deadline(t['delivered_at'], zone(orders[t['order']]['shippingAddress']), closed)
        rows.append({'order': t['order'], 'tracking': code, 'timezone': t['timezone'], 'delivered_at_utc': t['delivered_at'], 'delivered_local': local.isoformat(), 'deadline': d.isoformat(), 'weekday': d.strftime('%A'), 'note': t['note']})
    out = ROOT / 'data/deadlines-checked.csv'
    if '--write' in sys.argv:
        with out.open('w', newline='') as f:
            w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
            w.writeheader()
            w.writerows(rows)
        print(f'wrote {len(rows)} rows to {out.relative_to(ROOT)}')
    else:
        with out.open() as f:
            saved = {r['tracking']: r for r in csv.DictReader(f)}
        for r in rows:
            s = saved.get(r['tracking'])
            if not s or s['deadline'] != r['deadline'] or s['delivered_local'] != r['delivered_local']:
                problems.append(f"{r['order']} {r['tracking']}: computed {r['deadline']}, table says {s and s['deadline']}")
    if problems:
        print('FAIL\n' + '\n'.join(problems))
        sys.exit(1)
    print(f'deadlines: {len(rows)} packages match the checked table; timezones agree; USPS holiday table matches the federal rules for 2026-2027')


main()
