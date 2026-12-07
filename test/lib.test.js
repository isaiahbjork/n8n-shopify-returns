import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { returnDeadline, localDate, endOfDay, localTimeToUtc, USPS_CLOSED } from '../lib/deadline.js';
import { zoneFor } from '../lib/zones.js';
import { applyTrackerEvent, newestScan } from '../lib/tracking.js';
import { watchItems, watchSummary } from '../lib/watch.js';
import { labelEmail, returnReceivedEmail, returnAcceptedEmail, returnArrivedStaffEmail, staffDigest } from '../lib/emails.js';

const csv = fs
  .readFileSync(new URL('../data/deadlines-checked.csv', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .slice(1)
  .map((l) => {
    const [order, tracking, timezone, delivered_at_utc, delivered_local, deadline] = l.split(',');
    return { order, tracking, timezone, delivered_at_utc, delivered_local, deadline };
  });

test('deadline: every package in the checked table', () => {
  assert.equal(csv.length, 40);
  for (const r of csv) {
    const d = returnDeadline(r.delivered_at_utc, r.timezone);
    assert.equal(d.delivered_local, r.delivered_local, `${r.order} ${r.tracking}`);
    assert.equal(d.deadline, r.deadline, `${r.order} ${r.tracking}`);
  }
});

test('deadline: the local date decides, not UTC', () => {
  // 6:40 pm Saturday in Los Angeles is 2:40 am Sunday in UTC.
  const la = returnDeadline('2026-12-20T02:40:00Z', 'America/Los_Angeles');
  assert.equal(la.delivered_local, '2026-12-19');
  assert.equal(la.deadline, '2026-12-26');
  assert.deepEqual(la.moved, []);
  const utc = returnDeadline('2026-12-20T02:40:00Z', 'UTC');
  assert.equal(utc.deadline, '2026-12-28', 'the same instant read as UTC would land on a Sunday');
});

test('deadline: a Sunday or a USPS holiday moves it to the next postal business day', () => {
  const xmas = returnDeadline('2026-12-18T20:05:00Z', 'America/Chicago');
  assert.equal(xmas.deadline, '2026-12-26');
  assert.deepEqual(xmas.moved, [{ from: '2026-12-25', because: 'Christmas Day' }]);
  assert.equal(xmas.deadline_label, 'Saturday, December 26');
  const sunday = returnDeadline('2026-12-20T16:15:00Z', 'America/New_York');
  assert.equal(sunday.deadline, '2026-12-28');
  // New Year's Eve delivery -> day 7 is Thursday Jan 7; nothing moves.
  assert.equal(returnDeadline('2027-01-01T08:30:00Z', 'Pacific/Honolulu').deadline, '2027-01-07');
  // Christmas 2027 is a Saturday: Friday the 24th is the observed holiday, and the 25th is closed too.
  assert.equal(returnDeadline('2027-12-17T18:00:00Z', 'America/New_York').deadline, '2027-12-27');
  assert.ok(USPS_CLOSED['2027-12-24'] && USPS_CLOSED['2027-12-25']);
});

test('deadline: ends at local midnight, and refuses years the holiday table does not cover', () => {
  assert.equal(endOfDay('2026-12-26', 'America/Phoenix'), '2026-12-27T06:59:59.999Z');
  assert.equal(endOfDay('2026-07-04', 'America/New_York'), '2026-07-05T03:59:59.999Z', 'daylight time');
  assert.equal(localTimeToUtc('2026-12-19', '18:40', 'America/Los_Angeles'), '2026-12-20T02:40:00.000Z');
  assert.equal(localDate('2026-12-20T02:40:00Z', 'America/Los_Angeles'), '2026-12-19');
  assert.throws(() => returnDeadline('2029-03-01T12:00:00Z', 'America/Chicago'), /holiday table covers 2026 and 2027/);
  assert.throws(() => returnDeadline('2025-12-18T20:00:00Z', 'America/Chicago'), /add 2025/, 'Christmas 2025 is not in the table');
  assert.throws(() => returnDeadline('2027-12-24T18:00:00Z', 'America/New_York'), /add 2028/, 'Dec 31, 2027 is closed, so the deadline reaches 2028');
  assert.equal(returnDeadline('2027-12-23T18:00:00Z', 'America/New_York').deadline, '2027-12-30');
  assert.throws(() => returnDeadline('2026-03-01T12:00:00Z', ''), /timezone/);
});

test('zones: state, with the split states that matter', () => {
  assert.equal(zoneFor({ provinceCode: 'AZ', zip: '85004' }), 'America/Phoenix');
  assert.equal(zoneFor({ provinceCode: 'TX', zip: '79902' }), 'America/Denver');
  assert.equal(zoneFor({ provinceCode: 'TX', zip: '78704' }), 'America/Chicago');
  assert.equal(zoneFor({ provinceCode: 'FL', zip: '32501' }), 'America/Chicago');
  assert.equal(zoneFor({ provinceCode: 'TN', zip: '37902' }), 'America/New_York', 'Knoxville');
  assert.equal(zoneFor({ provinceCode: 'TN', zip: '37206' }), 'America/Chicago', 'Nashville');
  assert.equal(zoneFor({ provinceCode: 'TN', zip: '37402' }), 'America/New_York', 'Chattanooga');
  assert.equal(zoneFor({ provinceCode: 'KY', zip: '42701' }), 'America/New_York', 'Elizabethtown');
  assert.equal(zoneFor({ provinceCode: 'KY', zip: '42001' }), 'America/Chicago', 'Paducah');
  assert.equal(zoneFor({ province_code: 'HI', zip: '96814' }), 'Pacific/Honolulu');
  assert.throws(() => zoneFor({ provinceCode: 'ON', countryCode: 'CA' }), /country/);
});

const pkg = (over = {}) => ({
  package_id: 'gid://shopify/Fulfillment/1',
  order_name: '#1042',
  tracking_code: '9400',
  return_tracking: '9405',
  status: 'in_transit',
  last_event_at: '2026-12-17T12:00:00Z',
  ...over,
});
const ev = (code, status, datetime, history = []) => ({
  id: 'evt_' + datetime,
  description: 'tracker.updated',
  result: { tracking_code: code, status, tracking_details: [...history, { status, datetime, message: status }] },
});

test('tracking: the newest scan wins; an older or repeated event changes nothing', () => {
  const older = applyTrackerEvent(pkg(), ev('9400', 'pre_transit', '2026-12-16T12:00:00Z'));
  assert.equal(older.stale, true);
  const same = applyTrackerEvent(pkg(), ev('9400', 'in_transit', '2026-12-17T12:00:00Z'));
  assert.equal(same.stale, true);
  const newer = applyTrackerEvent(pkg(), ev('9400', 'out_for_delivery', '2026-12-18T07:25:00Z'));
  assert.equal(newer.stale, false);
  assert.equal(newer.update.status, 'out_for_delivery');
  assert.equal(newestScan({ tracking_details: [{ datetime: '2026-12-18T00:00:00Z' }, { datetime: '2026-12-17T00:00:00Z' }] }).datetime, '2026-12-18T00:00:00Z');
});

test('tracking: delivery sends the label once; a return scan after the deadline is late', () => {
  const d = applyTrackerEvent(pkg(), ev('9400', 'delivered', '2026-12-18T20:05:00Z'));
  assert.equal(d.action, 'send_return_label');
  assert.equal(d.update.delivered_at, '2026-12-18T20:05:00Z');
  const again = applyTrackerEvent(pkg({ delivered_at: '2026-12-18T20:05:00Z', last_event_at: '2026-12-18T20:05:00Z' }), ev('9400', 'delivered', '2026-12-18T20:06:00Z'));
  assert.equal(again.action, 'send_return_label', 'delivered with no label yet: the label is still owed');
  const done = applyTrackerEvent(pkg({ delivered_at: 'x', label_url: 'https://l', last_event_at: '2026-12-18T20:05:00Z' }), ev('9400', 'delivered', '2026-12-18T20:05:00Z'));
  assert.equal(done.action, null, 'label already sent: nothing to do');
  const replayed = applyTrackerEvent(pkg({ delivered_at: 'x', last_event_at: '2026-12-18T20:05:00Z' }), ev('9400', 'delivered', '2026-12-18T20:05:00Z'));
  assert.equal(replayed.stale, true);
  assert.equal(replayed.action, 'send_return_label', 'a replay after a failed label still sends it');
  const base = pkg({ delivered_at: 'x', return_status: 'requested', deadline_ends_at: '2026-12-27T05:59:59.999Z', return_last_event_at: null });
  const late = applyTrackerEvent(base, ev('9405', 'in_transit', '2026-12-28T15:00:00Z'));
  assert.equal(late.update.return_status, 'accepted_late');
  const onTime = applyTrackerEvent(base, ev('9405', 'in_transit', '2026-12-24T15:00:00Z'));
  assert.equal(onTime.update.return_status, 'accepted');
  assert.equal(onTime.action, 'return_accepted');
  const back = applyTrackerEvent({ ...base, return_status: 'accepted', return_accepted_at: '2026-12-24T15:00:00Z', return_last_event_at: '2026-12-24T15:00:00Z' }, ev('9405', 'delivered', '2026-12-27T18:00:00Z'));
  assert.equal(back.action, 'return_received');
  assert.equal(back.update.return_status, 'received');
  assert.throws(() => applyTrackerEvent(pkg(), ev('1Z999', 'in_transit', '2026-12-18T00:00:00Z')), /neither side/);
});

test('watch: stuck, exception, late, overdue return, late return, arrivals', () => {
  const now = '2026-12-22T14:00:00Z';
  const items = watchItems(
    [
      { order_name: '#1010', package_id: 'a', status: 'in_transit', shipped_at: '2026-12-14T17:00:00Z', last_scan_at: '2026-12-16T14:12:00Z', promised_by: '2026-12-21', promised_ends_at: '2026-12-22T04:59:59Z' },
      { order_name: '#1009', package_id: 'b', status: 'failure', shipped_at: '2026-12-14T17:00:00Z', last_scan_at: '2026-12-21T21:20:00Z', exception_at: '2026-12-21T21:20:00Z', last_message: 'insufficient address' },
      { order_name: '#1002', package_id: 'c', status: 'delivered', delivered_at: 'x', shipped_at: 'x', label_url: 'l', return_requested_at: '2026-12-19T15:00:00Z', deadline: '2026-12-21', deadline_ends_at: '2026-12-22T05:59:59Z' },
      { order_name: '#1004', package_id: 'd', status: 'delivered', delivered_at: 'x', shipped_at: 'x', return_status: 'label_sent', deadline: '2026-12-21', deadline_ends_at: '2026-12-22T05:59:59Z' },
      { order_name: '#1003', package_id: 'e', status: 'delivered', delivered_at: 'x', shipped_at: 'x', return_status: 'received', returned_at: '2026-12-22T10:00:00Z' },
      { order_name: '#1020', package_id: 'f', status: 'delivered', delivered_at: 'x', shipped_at: 'x', return_status: 'accepted_late', return_accepted_at: '2026-12-22T09:00:00Z', return_last_event_at: '2026-12-22T09:00:00Z', deadline: '2026-12-21' },
      { order_name: '#1026', package_id: 'g', status: 'delivered', delivered_at: 'x', shipped_at: 'x', return_status: 'accepted', return_accepted_at: '2026-12-18T09:00:00Z', return_last_event_at: '2026-12-18T20:00:00Z' },
    ],
    { now, since: '2026-12-21T14:00:00Z', deadLetters: [{ order: '#1012', node: 'Send return label', error: 'HTTP 422', createdAt: '2026-12-20T00:00:00Z' }, { order: '(unknown)', node: 'Look up the order', workflow: 'Returns · Fulfillment created', error: 'timeout' }] },
  );
  assert.deepEqual(
    items.map((i) => `${i.order} ${i.kind}`),
    ['#1009 exception', '#1010 stuck', '#1010 late', '#1012 label_failed', '(unknown) failed_run', '#1002 return_overdue', '#1026 return_stuck', '#1020 late_return', '#1003 returned'],
  );
  assert.equal(items.find((i) => i.kind === 'stuck').since, '2026-12-19T14:12:00.000Z');
  assert.ok(!items.some((i) => i.order === '#1004'), 'an unused label is not a to-do');
  assert.deepEqual(watchSummary([{ delivered_at: 'x', label_url: 'l', deadline_ends_at: '2026-12-26T00:00:00Z' }, {}], { now }), { packages: 2, in_transit: 1, delivered: 1, windows_open: 1, returns_in_progress: 0 });
});

test('emails: the label email states the exact deadline and the tracking number', () => {
  const p = { order_name: '#1002', customer_name: 'Maya Okafor', customer_email: 'maya@example.com', delivered_at: '2026-12-18T20:05:00Z', timezone: 'America/Chicago', package_count: 1 };
  const d = returnDeadline(p.delivered_at, p.timezone);
  const e = labelEmail({ pkg: p, deadline: d, label: { tracking_code: '9405500000000000000001', label_url: 'https://labels.example/1.pdf' }, items: [{ title: 'Kenya Nyeri Gatomboya AA', quantity: 2 }] });
  assert.equal(e.subject, 'Return label for order #1002: send it back by Saturday, December 26');
  assert.match(e.text, /arrived on Friday, December 18/);
  assert.match(e.html, /No need to contact us/);
  assert.match(returnReceivedEmail({ pkg: p }).subject, /#1002/);
  assert.equal(returnAcceptedEmail({ pkg: { ...p, return_accepted_at: '2026-12-21T22:10:00Z', return_tracking: '9202' } }).subject, 'Your return for order #1002 is on its way');
  assert.match(returnArrivedStaffEmail({ pkg: { ...p, items: '[]', return_status: 'received_late', deadline: '2026-12-26' } }).html, /after the 2026-12-26 deadline/);
  assert.match(staffDigest([], { now: '2026-12-22T14:00:00Z' }).subject, /nothing needs a person/);
});
