// Local stand-ins for the services the returns workflows call. No dependencies.
//
//   POST /shopify/admin/api/2026-10/graphql.json   the one order query the workflows send, answered
//                                                 from data/orders.json (Admin GraphQL shape)
//   POST /easypost/v2/trackers                     start tracking a package (EasyPost shape)
//   POST /easypost/v2/shipments                    create a return shipment (EasyPost shape)
//   POST /easypost/v2/shipments/:id/buy            buy its label: tracking code and label URL
//   GET  /labels/:id                               the printable label
//   POST /_fixed  { order }                        "the address was corrected in Shopify"
//   POST /_timeline, GET /timeline.json, GET /     the simulation's order timeline page
//   GET  /_stats, POST /_reset
//
// Labels fail with EasyPost's address error when the customer's street has no house number, the
// way a real label API rejects an address it can't verify. As EasyPost does for is_return, the label
// swaps the shipment's addresses: printed from the customer (to_address) to the store (from_address).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PORT = Number(process.env.STANDINS_PORT || 45710);
const orders = JSON.parse(fs.readFileSync(path.join(root, 'data/orders.json'), 'utf8')).orders;

let state;
function reset() {
  state = { fixed: new Set(), shipments: new Map(), labels: [], trackers: new Map(), lookups: 0, labelErrors: 0, timeline: null };
}
reset();

const FIXED_ADDRESS = { '#1012': '42 Market Square' };

// The order as Admin GraphQL returns it for the workflows' query (see ORDER_QUERY in
// scripts/build-workflows.mjs): fulfillment line items as a connection, the promised date as a
// metafield.
function orderFor(id) {
  const o = orders.find((x) => x.id === id || x.name === id);
  if (!o) return null;
  const address = { ...o.shippingAddress };
  if (state.fixed.has(o.name) && FIXED_ADDRESS[o.name]) address.address1 = FIXED_ADDRESS[o.name];
  return {
    id: o.id,
    name: o.name,
    email: o.email,
    customer: o.customer,
    shippingAddress: address,
    promisedBy: { value: o.promisedBy },
    fulfillments: o.fulfillments.map((f) => ({
      id: f.id,
      name: f.name,
      createdAt: f.createdAt,
      trackingInfo: f.trackingInfo.map(({ company, number }) => ({ company, number })),
      fulfillmentLineItems: { nodes: f.lineItems.map((l, i) => ({ id: `gid://shopify/FulfillmentLineItem/${f.id.split('/').pop()}${i + 1}`, quantity: l.quantity, lineItem: { title: l.title } })) },
    })),
  };
}

function shopifyGraphql(body) {
  const id = body?.variables?.id;
  if (!/order\s*\(\s*id:/.test(String(body?.query ?? '')) || !id) {
    return { status: 200, body: { errors: [{ message: 'this stand-in answers only the order lookup query' }] } };
  }
  state.lookups++;
  const o = orderFor(id);
  return { status: 200, body: { data: { order: o } } };
}

function easypostError(status, code, message) {
  state.labelErrors++;
  return { status, body: { error: { code, message, errors: [] } } };
}

function createShipment(body) {
  const s = body?.shipment;
  if (!s?.to_address || !s?.from_address || !s?.parcel) return easypostError(422, 'PARAMETER.REQUIRED', 'to_address, from_address and parcel are required');
  const customer = s.is_return ? s.to_address : s.from_address;
  if (!/\d/.test(String(customer.street1 ?? ''))) {
    return easypostError(422, 'ADDRESS.VERIFY.FAILURE', `Address not found: "${customer.street1}" has no house number`);
  }
  const id = 'shp_' + crypto.randomBytes(8).toString('hex');
  const shipment = {
    id,
    object: 'Shipment',
    is_return: Boolean(s.is_return),
    reference: s.reference ?? null,
    to_address: s.to_address,
    from_address: s.from_address,
    rates: [{ id: 'rate_' + crypto.randomBytes(6).toString('hex'), carrier: 'USPS', service: 'GroundAdvantage', rate: '0.00', billing: 'pay_on_scan' }],
    created_at: new Date().toISOString(),
  };
  state.shipments.set(id, shipment);
  return { status: 201, body: shipment };
}

function buyShipment(id, body) {
  const s = state.shipments.get(id);
  if (!s) return easypostError(404, 'NOT_FOUND', `shipment ${id} not found`);
  if (s.postage_label) return { status: 200, body: s }; // buying twice returns the same label
  const rate = s.rates.find((r) => r.id === body?.rate?.id) ?? s.rates[0];
  const tracking = '9202' + String(Date.now()).slice(-10) + String(state.labels.length).padStart(4, '0') + '62';
  s.selected_rate = rate;
  s.tracking_code = tracking;
  s.postage_label = { label_url: `http://localhost:${PORT}/labels/${id}`, label_file_type: 'text/html' };
  const printedTo = s.is_return ? s.from_address : s.to_address;
  state.labels.push({ shipment: id, reference: s.reference, tracking_code: tracking, printed_from: (s.is_return ? s.to_address : s.from_address).name, printed_to: printedTo.name, created_at: new Date().toISOString() });
  return { status: 200, body: s };
}

function labelPage(id) {
  const s = state.shipments.get(id);
  if (!s?.postage_label) return null;
  // A return label is printed the other way round from the shipment's addresses.
  const a = s.is_return ? s.to_address : s.from_address;
  const b = s.is_return ? s.from_address : s.to_address;
  const digits = Array.from(s.tracking_code + s.tracking_code.split('').reverse().join('') + s.tracking_code);
  const bars = digits.map((c, i) => `<i style="width:${(Number(c) % 3) + 1}px;margin-right:${((Number(c) + i) % 3) + 1}px"></i>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Return label ${s.tracking_code}</title><style>
body{margin:0;background:#e8e6e1;font:14px/1.35 Helvetica,Arial,sans-serif;display:flex;justify-content:center;padding:32px}
.l{width:400px;background:#fff;border:2px solid #111;padding:16px}.big{font-size:44px;font-weight:800;line-height:1}
.row{border-top:2px solid #111;margin-top:12px;padding-top:10px}.bars{display:flex;height:70px;align-items:stretch;margin:8px 0}.bars i{background:#111;display:block}
.small{font-size:11px;color:#333}</style></head><body><div class="l">
<div style="display:flex;justify-content:space-between;align-items:flex-start"><div class="big">G</div><div style="text-align:right"><b>USPS GROUND ADVANTAGE</b><br><span class="small">RETURN · POSTAGE PREPAID</span></div></div>
<div class="row small">FROM</div><div>${a.name}<br>${a.street1}<br>${a.city}, ${a.state} ${a.zip}</div>
<div class="row small">TO</div><div style="font-size:16px"><b>${b.name}</b><br>${b.street1}<br>${b.city}, ${b.state} ${b.zip}</div>
<div class="row small">USPS TRACKING #</div><div class="bars">${bars}</div><div style="text-align:center;letter-spacing:2px">${s.tracking_code.replace(/(\d{4})/g, '$1 ').trim()}</div>
<div class="row small">Reference ${s.reference ?? ''}. Return label for Hearthwood Coffee.</div>
</div></body></html>`;
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { __invalid: text.slice(0, 200) };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  const send = (status, body, type = 'application/json') => {
    res.writeHead(status, { 'content-type': type, 'access-control-allow-origin': '*' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  try {
    const p = url.pathname;
    if (req.method === 'GET' && (p === '/' || p === '/timeline')) return send(200, fs.readFileSync(path.join(here, 'timeline.html')), 'text/html; charset=utf-8');
    if (p === '/timeline.json') return send(200, state.timeline ?? {});
    if (p === '/_stats') return send(200, { lookups: state.lookups, trackers: state.trackers.size, labels: state.labels, label_errors: state.labelErrors, fixed: [...state.fixed] });
    if (p === '/easypost/v2/trackers' && req.method === 'POST') {
      const b = (await readBody(req)) ?? {};
      const code = b.tracker?.tracking_code;
      if (!code) return send(422, { error: { code: 'PARAMETER.REQUIRED', message: 'tracker.tracking_code is required' } });
      const existing = state.trackers.get(code);
      const t = existing ?? { id: 'trk_' + crypto.randomBytes(8).toString('hex'), object: 'Tracker', tracking_code: code, carrier: b.tracker.carrier ?? 'USPS', status: 'pre_transit', created_at: new Date().toISOString() };
      state.trackers.set(code, t);
      return send(existing ? 200 : 201, t);
    }
    if (p === '/_reset' && req.method === 'POST') return reset(), send(200, { ok: true });
    if (p === '/_fixed' && req.method === 'POST') {
      const b = (await readBody(req)) ?? {};
      state.fixed.add(b.order);
      return send(200, { fixed: [...state.fixed] });
    }
    if (p === '/_timeline' && req.method === 'POST') {
      state.timeline = await readBody(req);
      return send(200, { ok: true });
    }
    if (/^\/shopify\/admin\/api\/[\d-]+\/graphql\.json$/.test(p) && req.method === 'POST') {
      const r = shopifyGraphql(await readBody(req));
      return send(r.status, r.body);
    }
    if (p === '/easypost/v2/shipments' && req.method === 'POST') {
      const r = createShipment(await readBody(req));
      return send(r.status, r.body);
    }
    const buy = p.match(/^\/easypost\/v2\/shipments\/([\w]+)\/buy$/);
    if (buy && req.method === 'POST') {
      const r = buyShipment(buy[1], await readBody(req));
      return send(r.status, r.body);
    }
    const label = p.match(/^\/labels\/([\w]+)$/);
    if (label) {
      const html = labelPage(label[1]);
      return html ? send(200, html, 'text/html; charset=utf-8') : send(404, { error: 'no such label' });
    }
    send(404, { error: `no stand-in at ${p}` });
  } catch (e) {
    send(500, { error: e.message });
  }
});

server.listen(PORT, () => console.log(`stand-ins on http://localhost:${PORT}`));
