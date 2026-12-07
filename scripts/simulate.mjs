// Plays 21 days of Hearthwood orders (Dec 14, 2026 to Jan 4, 2027) into the local n8n in about two
// minutes, then checks what came out.
//
//   node scripts/simulate.mjs             the recorded run; watch it at http://localhost:45710
//   node scripts/simulate.mjs --fast --assert   the CI end-to-end test (faster ticks, fails on a miss)
//
// What it sends, from data/orders.json and data/carrier-plan.json:
// - a Shopify fulfillments/create webhook per package (5 of them sent twice, as Shopify retries);
// - every USPS tracker update in EasyPost's tracker.updated shape when its scan happens, 20% of them
//   twice and 8% held back 8 to 20 hours so they arrive after newer ones;
// - for 7 customers, a Shopify returns/request webhook and the scans of their return parcel;
// - at 07:00 Phoenix time each day, the morning watch, with the simulated time;
// - on Dec 22, the Knoxville address fixed in Shopify and the failed label replayed.
// The clock is simulated: scans carry their own times, and the watch is told what time it is.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { connect, root, rows } from './lib-n8n.mjs';
import { localTimeToUtc, addDays, localDate } from '../lib/deadline.js';

const FAST = process.argv.includes('--fast');
const ASSERT = process.argv.includes('--assert');
const N8N = `http://localhost:${process.env.N8N_PORT || 45678}`;
const STANDINS = `http://localhost:${process.env.STANDINS_PORT || 45710}`;
const MAILPIT = `http://localhost:${process.env.MAILPIT_PORT || 45725}`;
const PHX = 'America/Phoenix';
const HOUR = 3600 * 1000;
const TICK = 2 * HOUR;
const REAL_TICK = FAST ? 90 : 330;

const readJson = (p) => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));
const orders = readJson('data/orders.json').orders;
const plan = readJson('data/carrier-plan.json');
const checked = fs
  .readFileSync(path.join(root, 'data/deadlines-checked.csv'), 'utf8')
  .trim()
  .split('\n')
  .slice(1)
  .map((l) => l.split(','))
  .map(([order, tracking, , , , deadline]) => ({ order, tracking, deadline }));
const ADMIN = { 'X-Kit-Key': process.env.KIT_ADMIN_KEY || fs.readFileSync(path.join(root, '.run', 'admin-key'), 'utf8').trim() };

function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(11);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const START = Date.parse(localTimeToUtc(plan.start, '00:00', PHX));
const END = START + plan.days * 24 * HOUR;

// ---------------------------------------------------------------- the outgoing schedule
const queue = []; // { at, kind, ... }
const stats = { fulfillment_webhooks: 0, fulfillment_retries: 0, tracker_webhooks: 0, tracker_duplicates: 0, tracker_late: 0, return_requests: 0, watch_runs: 0, sent_twice_so_far: 0 };
let retriesLeft = 5;
for (const o of orders) {
  for (const f of o.fulfillments) {
    const code = f.trackingInfo[0].number;
    const body = {
      id: Number(f.id.split('/').pop()),
      order_id: Number(o.id.split('/').pop()),
      name: f.name,
      status: 'success',
      tracking_company: 'USPS',
      tracking_number: code,
      tracking_numbers: [code],
      created_at: f.createdAt,
      line_items: f.lineItems.map((l) => ({ title: l.title, variant_title: l.variantTitle, quantity: l.quantity })),
    };
    const webhookId = crypto.randomUUID();
    const at = Date.parse(f.createdAt);
    // #1033's fulfillment webhook is slow, so its first scans arrive before its package exists.
    queue.push({ at: o.name === '#1033' ? at + 10 * HOUR : at, kind: 'fulfillment', body, webhookId });
    if (retriesLeft > 0 && rand() < 0.2) {
      retriesLeft--;
      queue.push({ at: at + (1 + Math.floor(rand() * 3)) * HOUR, kind: 'fulfillment', body, webhookId, retry: true });
    }
    const t = plan.trackers[code];
    const history = [];
    t.events.forEach((e, i) => {
      history.push({ object: 'TrackingDetail', ...e });
      const event = {
        id: 'evt_' + crypto.createHash('sha1').update(code + i).digest('hex').slice(0, 24),
        object: 'Event',
        description: 'tracker.updated',
        created_at: e.datetime,
        result: { id: 'trk_' + code.slice(-12), object: 'Tracker', tracking_code: code, carrier: 'USPS', status: e.status, tracking_details: [...history] },
      };
      // The first scan lands a few hours after the fulfillment webhook, as EasyPost's first update does.
      let when = Math.max(Date.parse(e.datetime), at + 3 * HOUR);
      if (rand() < 0.08) {
        when += (8 + Math.floor(rand() * 12)) * HOUR;
        stats.tracker_late++;
      }
      queue.push({ at: when, kind: 'tracker', event, code });
      if (rand() < 0.2) {
        queue.push({ at: when + (1 + Math.floor(rand() * 3)) * HOUR, kind: 'tracker', event, code, duplicate: true });
        stats.tracker_duplicates++;
      }
    });
  }
}
for (let d = 0; d <= plan.days; d++) queue.push({ at: Date.parse(localTimeToUtc(addDays(plan.start, d), '07:00', PHX)), kind: 'watch' });
queue.push({ at: Date.parse(localTimeToUtc('2026-12-22', '08:00', PHX)), kind: 'fix_address', order: '#1012' });

// ---------------------------------------------------------------- helpers
const post = async (url, body, headers = {}) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text) };
  } catch {
    return { status: r.status, body: text };
  }
};
const n8n = await connect();
const watchRuns = [];
const scheduledReturns = new Set();

function returnEvents(pkgRow, t) {
  const rp = t.returnPlan;
  const delivered = Date.parse(pkgRow.delivered_at);
  const local = localDate(pkgRow.delivered_at, pkgRow.timezone);
  const out = [];
  const reqAt = Date.parse(localTimeToUtc(addDays(local, rp.requestDays), '09:30', pkgRow.timezone));
  out.push({
    at: Math.max(reqAt, delivered + HOUR),
    kind: 'return_request',
    webhookId: crypto.randomUUID(),
    body: {
      id: 9100000000 + Number(pkgRow.order_name.slice(1)),
      admin_graphql_api_id: `gid://shopify/Return/${9100000000 + Number(pkgRow.order_name.slice(1))}`,
      order_id: Number(pkgRow.order_id.split('/').pop()),
      status: 'requested',
      created_at: new Date(Math.max(reqAt, delivered + HOUR)).toISOString(),
      return_line_items: [{ id: 9200000000 + Number(pkgRow.order_name.slice(1)), quantity: 1, return_reason: 'OTHER', fulfillment_line_item: { id: Number(pkgRow.package_id.split('/').pop() + '1') } }],
    },
  });
  if (rp.ship === false) return out;
  const accept = rp.acceptAt ? Date.parse(localTimeToUtc(rp.acceptAt[0], rp.acceptAt[1], pkgRow.timezone)) : Date.parse(localTimeToUtc(addDays(local, rp.acceptDays), '16:10', pkgRow.timezone));
  const back = Date.parse(localTimeToUtc(addDays(localDate(new Date(accept).toISOString(), PHX), rp.backDays), '11:20', PHX));
  const code = pkgRow.return_tracking;
  const scans = [{ datetime: new Date(accept).toISOString(), status: 'in_transit', message: 'USPS in possession of item', tracking_location: { city: pkgRow.ship_city } }];
  for (let t = accept + 14 * HOUR; t < back - 6 * HOUR; t += 24 * HOUR) {
    scans.push({ datetime: new Date(t).toISOString(), status: 'in_transit', message: 'In transit to next facility', tracking_location: { city: 'en route' } });
  }
  scans.push({ datetime: new Date(back).toISOString(), status: 'delivered', message: 'Delivered to Hearthwood Coffee Returns', tracking_location: { city: 'Phoenix' } });
  const history = [];
  scans.forEach((s, i) => {
    history.push({ object: 'TrackingDetail', ...s });
    out.push({
      at: Date.parse(s.datetime),
      kind: 'tracker',
      code,
      event: { id: 'evt_' + crypto.createHash('sha1').update(code + 'r' + i).digest('hex').slice(0, 24), object: 'Event', description: 'tracker.updated', created_at: s.datetime, result: { id: 'trk_' + code.slice(-12), object: 'Tracker', tracking_code: code, carrier: 'USPS', status: s.status, tracking_details: [...history] } },
    });
  });
  return out;
}

async function fire(item, now) {
  if (item.duplicate || item.retry) stats.sent_twice_so_far++;
  if (item.kind === 'fulfillment') {
    stats.fulfillment_webhooks++;
    if (item.retry) stats.fulfillment_retries++;
    return post(`${N8N}/webhook/shopify-fulfillment`, item.body, { 'X-Shopify-Webhook-Id': item.webhookId, 'X-Shopify-Topic': 'fulfillments/create' });
  }
  if (item.kind === 'tracker') {
    stats.tracker_webhooks++;
    return post(`${N8N}/webhook/carrier-tracker`, item.event);
  }
  if (item.kind === 'return_request') {
    stats.return_requests++;
    return post(`${N8N}/webhook/shopify-return-request`, item.body, { 'X-Shopify-Webhook-Id': item.webhookId, 'X-Shopify-Topic': 'returns/request' });
  }
  if (item.kind === 'watch') {
    stats.watch_runs++;
    const r = await post(`${N8N}/webhook/returns-watch`, { now: new Date(item.at).toISOString() }, ADMIN);
    const body = Array.isArray(r.body) ? r.body[0] : r.body;
    watchRuns.push({ at: new Date(item.at).toISOString(), items: body?.items ?? [], summary: body?.summary ?? null, status: r.status });
    return r;
  }
  if (item.kind === 'fix_address') {
    await post(`${STANDINS}/_fixed`, { order: item.order });
    const r = await post(`${N8N}/webhook/kit-replay`, {}, ADMIN);
    replay = Array.isArray(r.body) ? r.body[0] : r.body;
    return r;
  }
}
let replay = null;

async function snapshot(now, phase) {
  const pk = await rows(n8n, 'ret_packages');
  const last = watchRuns.at(-1);
  await post(`${STANDINS}/_timeline`, {
    now: new Date(now).toISOString(),
    start: new Date(START).toISOString(),
    end: new Date(END).toISOString(),
    phase,
    packages: pk.map((p) => ({ ...p, items: undefined })),
    watch: last ?? null,
    sent: { ...stats },
  });
  return pk;
}

// ---------------------------------------------------------------- run
await post(`${STANDINS}/_reset`, {});
await fetch(`${MAILPIT}/api/v1/messages`, { method: 'DELETE' });
const realStart = Date.now();
console.log(`${orders.length} orders, ${Object.keys(plan.trackers).length} packages; ${queue.length} scheduled sends before returns`);
let pk = [];
for (let now = START; now <= END; now += TICK) {
  const due = queue.filter((q) => !q.done && q.at <= now).sort((a, b) => a.at - b.at);
  for (const q of due) q.done = true;
  // Watch and the address fix run after the webhooks of the same tick.
  const hooks = due.filter((q) => !['watch', 'fix_address'].includes(q.kind));
  await Promise.all(hooks.map((q) => fire(q, now)));
  if (due.some((q) => q.kind === 'watch' || q.kind === 'fix_address')) await sleep(FAST ? 400 : 900);
  for (const q of due.filter((x) => x.kind === 'fix_address')) await fire(q, now);
  for (const q of due.filter((x) => x.kind === 'watch')) await fire(q, now);
  pk = await snapshot(now, 'running');
  // Returns can only be scheduled once n8n has bought their labels.
  for (const row of pk) {
    const t = plan.trackers[row.tracking_code];
    if (t?.returnPlan && row.return_tracking && row.delivered_at && !scheduledReturns.has(row.package_id)) {
      scheduledReturns.add(row.package_id);
      for (const e of returnEvents(row, t)) queue.push(e);
    }
  }
  await sleep(REAL_TICK);
}

// Let everything in flight finish.
for (let quiet = 0, i = 0; i < 90 && quiet < 3; i++) {
  const k = await rows(n8n, 'kit_keys');
  quiet = k.some((r) => r.status === 'received' || r.status === 'processing') ? 0 : quiet + 1;
  await sleep(1000);
}
pk = await snapshot(END, 'done');

// ---------------------------------------------------------------- score
const keys = await rows(n8n, 'kit_keys');
const dead = await rows(n8n, 'kit_dead_letters');
const mail = [];
for (let start = 0; ; start += 200) {
  const page = (await (await fetch(`${MAILPIT}/api/v1/messages?limit=200&start=${start}`)).json()).messages ?? [];
  mail.push(...page);
  if (page.length < 200) break;
}
const byPackage = new Map(pk.map((p) => [p.tracking_code, p]));
const deadlineRows = checked.map((c) => ({ ...c, stored: byPackage.get(c.tracking)?.deadline ?? null }));
const wrongDeadlines = deadlineRows.filter((r) => r.stored !== r.deadline);
const labelMails = mail.filter((m) => m.Subject.startsWith('Return label for order'));
const deliveredPkgs = pk.filter((p) => p.delivered_at);
const expectedLabels = new Map();
for (const p of deliveredPkgs) expectedLabels.set(p.order_name, (expectedLabels.get(p.order_name) ?? 0) + 1);
const gotLabels = new Map();
for (const m of labelMails) {
  const order = m.Subject.match(/#\d+/)[0];
  gotLabels.set(order, (gotLabels.get(order) ?? 0) + 1);
}
const duplicateLabelEmails = [...gotLabels].reduce((n, [o, c]) => n + Math.max(0, c - (expectedLabels.get(o) ?? 0)), 0);
const missingLabelEmails = [...expectedLabels].reduce((n, [o, c]) => n + Math.max(0, c - (gotLabels.get(o) ?? 0)), 0);
const receivedMails = mail.filter((m) => m.Subject.startsWith("We've got your return"));
const onItsWayMails = mail.filter((m) => /is on its way$/.test(m.Subject));
const staffArrivalMails = mail.filter((m) => m.Subject.startsWith('[Returns] '));
const standins = await (await fetch(`${STANDINS}/_stats`)).json();
const labelsToStore = standins.labels.filter((l) => l.printed_to === 'Hearthwood Coffee Returns').length;
const returnedPkgs = pk.filter((p) => p.returned_at);

// Hours from each problem starting to the first morning watch that listed it.
const firstSeen = new Map();
for (const run of watchRuns) {
  for (const i of run.items) {
    const k = `${i.order} ${i.kind}`;
    if (!firstSeen.has(k)) firstSeen.set(k, { order: i.order, kind: i.kind, since: i.since, listed_at: run.at, hours: i.since ? Math.round(((Date.parse(run.at) - Date.parse(i.since)) / HOUR) * 10) / 10 : null, action: i.action });
  }
}
const alerts = [...firstSeen.values()].filter((a) => a.kind !== 'returned');
const report = {
  simulated: { from: new Date(START).toISOString(), to: new Date(END).toISOString(), days: plan.days, real_seconds: Math.round((Date.now() - realStart) / 1000) },
  sent: stats,
  packages: { total: pk.length, delivered: deliveredPkgs.length, labels: pk.filter((p) => p.label_url).length, returns_requested: pk.filter((p) => p.return_requested_at).length, returned: returnedPkgs.length },
  deadlines: { checked: deadlineRows.length, correct: deadlineRows.length - wrongDeadlines.length, wrong: wrongDeadlines },
  duplicates: {
    webhooks_sent_twice: stats.sent_twice_so_far,
    blocked_by_the_key: keys.filter((k) => k.status === 'duplicate' && k.scope !== 'label').length,
    label_emails: labelMails.length,
    duplicate_label_emails: duplicateLabelEmails,
    missing_label_emails: missingLabelEmails,
    return_received_emails: receivedMails.length,
    return_on_its_way_emails: onItsWayMails.length,
    staff_arrival_emails: staffArrivalMails.length,
  },
  labels: { bought: standins.labels.length, printed_to_the_store: labelsToStore, trackers_started: standins.trackers },
  stale_tracker_updates_ignored: keys.filter((k) => k.scope === 'tracker' && /"stale":true/.test(k.result ?? '') && /"action":null/.test(k.result ?? '')).length,
  alerts,
  label_failure: {
    dead_letters: dead.filter((d) => /Send return label/.test(d.node) || /return shipment|label/.test(d.error)).map((d) => ({ id: d.id, node: d.node, error: d.error, status: d.status })),
    replay,
  },
  watch_runs: watchRuns.length,
};
fs.mkdirSync(path.join(root, 'executions'), { recursive: true });
const out = path.join(root, 'executions', ASSERT ? 'e2e-report.json' : 'simulation-report.json');
fs.writeFileSync(out, JSON.stringify({ ...report, watch: watchRuns }, null, 2) + '\n');

console.log(`\n${report.simulated.days} simulated days in ${report.simulated.real_seconds} s`);
console.log(`deadlines: ${report.deadlines.correct} of ${report.deadlines.checked} match data/deadlines-checked.csv`);
console.log(`webhooks sent twice: ${report.duplicates.webhooks_sent_twice}; blocked by the key: ${report.duplicates.blocked_by_the_key}; late tracker updates ignored as stale: ${report.stale_tracker_updates_ignored}`);
console.log(`labels: ${standins.labels.length} bought, ${labelsToStore} printed to the store; trackers started: ${standins.trackers}`);
console.log(`label emails: ${report.duplicates.label_emails} for ${deliveredPkgs.length} delivered packages (duplicates ${duplicateLabelEmails}, missing ${missingLabelEmails}); return-received emails: ${receivedMails.length} for ${returnedPkgs.length} returns`);
for (const a of alerts) console.log(`  ${a.order.padEnd(6)} ${a.kind.padEnd(16)} started ${a.since}  listed ${a.listed_at}  (${a.hours} h)`);
console.log(`report: ${path.relative(root, out)}`);

if (ASSERT) {
  const fails = [];
  if (wrongDeadlines.length) fails.push(`${wrongDeadlines.length} wrong deadlines`);
  if (duplicateLabelEmails) fails.push(`${duplicateLabelEmails} duplicate label emails`);
  if (missingLabelEmails) fails.push(`${missingLabelEmails} missing label emails`);
  if (receivedMails.length !== returnedPkgs.length) fails.push(`${receivedMails.length} return emails for ${returnedPkgs.length} returns`);
  if (staffArrivalMails.length !== returnedPkgs.length) fails.push(`${staffArrivalMails.length} staff arrival emails for ${returnedPkgs.length} returns`);
  const accepted = pk.filter((p) => p.return_accepted_at).length;
  if (onItsWayMails.length !== accepted) fails.push(`${onItsWayMails.length} on-its-way emails for ${accepted} scanned returns`);
  if (labelsToStore !== standins.labels.length) fails.push(`${standins.labels.length - labelsToStore} labels not addressed to the store`);
  if (standins.trackers !== pk.length) fails.push(`${standins.trackers} trackers started for ${pk.length} packages`);
  for (const k of ['#1010 stuck', '#1011 late', '#1009 exception', '#1002 return_overdue', '#1004 late_return']) if (!firstSeen.has(k)) fails.push(`never flagged: ${k}`);
  if (fails.length) {
    console.error('FAIL: ' + fails.join(', '));
    process.exit(1);
  }
  console.log('PASS');
}
