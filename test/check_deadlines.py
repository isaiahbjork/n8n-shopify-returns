"""An independent check of the return deadlines, in Python, sharing no code with lib/deadline.js.

1. Derives the USPS closing days for 2026-2027 from the federal holiday rules (fixed dates, nth
   weekdays, Saturday holidays observed on Friday, Sunday holidays on Monday) and compares them with
   the table in lib/deadline.js.
2. Computes every delivered package's deadline from data/carrier-plan.json with zoneinfo and compares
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


def deadline(delivered_utc, tz, closed):
    local = dt.datetime.fromisoformat(delivered_utc.replace('Z', '+00:00')).astimezone(ZoneInfo(tz)).date()
    d = local + dt.timedelta(days=7)
    while d.weekday() == 6 or d in closed:
        d += dt.timedelta(days=1)
    return local, d


def main():
    closed = closed_days(2026) | closed_days(2027)
    js = set(dt.date.fromisoformat(k) for k in re.findall(r"'(\d{4}-\d\d-\d\d)':", (ROOT / 'lib/deadline.js').read_text()))
    problems = []
    if js != closed:
        problems.append(f'holiday table differs: only in JS {sorted(map(str, js - closed))}, only in the rules {sorted(map(str, closed - js))}')
    plan = json.loads((ROOT / 'data/carrier-plan.json').read_text())['trackers']
    rows = []
    for code, t in plan.items():
        if not t['delivered_at']:
            continue
        local, d = deadline(t['delivered_at'], t['timezone'], closed)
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
    print(f'deadlines: {len(rows)} packages match the checked table; USPS holiday table matches the federal rules for 2026-2027')


main()
