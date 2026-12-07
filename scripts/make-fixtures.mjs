// Writes the sample data: data/orders.json (40 Hearthwood orders as the Admin API returns them,
// with fulfillments and tracking numbers) and data/carrier-plan.json (what each tracker will report,
// and when, over 21 days from Dec 14, 2026). Products come from data/products.json, read from the
// Hearthwood dev store; customers and addresses are sample data.
//
//   node scripts/make-fixtures.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addDays, weekday, localTimeToUtc, USPS_CLOSED } from '../lib/deadline.js';
import { zoneFor } from '../lib/zones.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const products = JSON.parse(fs.readFileSync(path.join(root, 'data/products.json'), 'utf8')).products.filter((p) => Number(p.variants[0].price) > 0);

function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(42);
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const pad = (n, w = 2) => String(n).padStart(w, '0');

// [city, state, zip, street, USPS transit days from Phoenix]
const PLACES = [
  ['Los Angeles', 'CA', '90026', '1820 Echo Park Ave', 2], ['Chicago', 'IL', '60614', '2231 N Clark St', 4],
  ['Brooklyn', 'NY', '11211', '118 Grand St', 5], ['Denver', 'CO', '80205', '2930 Larimer St', 2],
  ['Seattle', 'WA', '98103', '3410 Fremont Ave N', 3], ['Honolulu', 'HI', '96814', '1450 Ala Moana Blvd', 5],
  ['Austin', 'TX', '78704', '1600 S Congress Ave', 3], ['Phoenix', 'AZ', '85004', '702 N 1st St', 1],
  ['Miami', 'FL', '33139', '1424 Alton Rd', 5], ['Boston', 'MA', '02130', '3710 Washington St', 5],
  ['Minneapolis', 'MN', '55408', '3001 Hennepin Ave', 4], ['Knoxville', 'TN', '37902', '24 Market Square', 4],
  ['San Diego', 'CA', '92104', '3015 University Ave', 2], ['Portland', 'OR', '97214', '1028 SE Water Ave', 3],
  ['Salt Lake City', 'UT', '84102', '1050 E 900 S', 2], ['Tucson', 'AZ', '85719', '2526 E 6th St', 1],
  ['Albuquerque', 'NM', '87102', '414 Central Ave SE', 2], ['Dallas', 'TX', '75201', '1920 McKinney Ave', 3],
  ['El Paso', 'TX', '79902', '1100 N Mesa St', 2], ['Nashville', 'TN', '37206', '1006 Fatherland St', 4],
  ['Atlanta', 'GA', '30307', '1170 Euclid Ave NE', 4], ['Pensacola', 'FL', '32501', '400 S Palafox St', 5],
  ['Philadelphia', 'PA', '19123', '1001 N 2nd St', 5], ['Washington', 'DC', '20009', '1817 Columbia Rd NW', 5],
  ['Raleigh', 'NC', '27601', '327 W Davie St', 5], ['Detroit', 'MI', '48201', '4120 Woodward Ave', 4],
  ['Columbus', 'OH', '43215', '493 N High St', 4], ['Anchorage', 'AK', '99501', '601 W 4th Ave', 5],
  ['Boise', 'ID', '83702', '1010 W Jefferson St', 3], ['Kansas City', 'MO', '64111', '3936 Main St', 3],
];
const FIRST = ['Maya', 'Elliot', 'Priya', 'Jonah', 'Lena', 'Marcus', 'Ines', 'Theo', 'Nadia', 'Owen', 'Rosa', 'Callum', 'Hana', 'Felix', 'Amara', 'Silas', 'Tessa', 'Ravi', 'June', 'Bram'];
const LAST = ['Okafor', 'Lindqvist', 'Moreau', 'Castellano', 'Brennan', 'Sato', 'Halvorsen', 'Adeyemi', 'Kowalski', 'Ferreira', 'Nakamura', 'Ashworth', 'Delacroix', 'Varga', 'Quinlan', 'Rasmussen', 'Patel', 'Whitfield'];

const START = '2026-12-14'; // Monday; the simulation runs 21 days to Jan 4, 2027
const PHX = 'America/Phoenix';

function businessDaysAfter(date, n) {
  let d = date;
  let left = n;
  while (left > 0) {
    d = addDays(d, 1);
    if (weekday(d) !== 0 && weekday(d) !== 6 && !USPS_CLOSED[d]) left--;
  }
  return d;
}
// USPS delivers Monday to Saturday, not on holidays.
function nextDeliveryDay(date) {
  let d = date;
  while (weekday(d) === 0 || USPS_CLOSED[d]) d = addDays(d, 1);
  return d;
}

// Packages with a story. Anything not listed is an ordinary delivery.
// delivered: [local date, local time]; returnPlan: what the customer does with the return label.
const SPECIAL = {
  1001: { place: 'Los Angeles', ship: '2026-12-17', delivered: ['2026-12-19', '18:40'], note: 'Saturday evening in Los Angeles is already Sunday in UTC; the deadline must come from the local date' },
  1002: { place: 'Chicago', ship: '2026-12-14', delivered: ['2026-12-18', '14:05'], note: 'day 7 is Christmas Day; moves to Saturday, Dec 26', returnPlan: { requestDays: 2, ship: false } },
  1003: { place: 'Brooklyn', ship: '2026-12-15', delivered: ['2026-12-20', '11:15'], note: 'Sunday delivery; day 7 is a Sunday, moves to Monday', returnPlan: { requestDays: 1, acceptDays: 3, backDays: 4 } },
  1004: { place: 'Denver', ship: '2026-12-21', delivered: ['2026-12-24', '13:30'], note: 'the window spans Christmas; holidays inside it change nothing', returnPlan: { requestDays: 3, acceptAt: ['2027-01-02', '10:20'], backDays: 2 } },
  1005: { place: 'Seattle', ship: '2026-12-22', delivered: ['2026-12-26', '12:10'], note: 'the window spans New Year’s Day' },
  1006: { place: 'Honolulu', ship: '2026-12-23', delivered: ['2026-12-31', '22:30'], note: '10:30 pm on New Year’s Eve in Honolulu is Jan 1 in UTC' },
  1007: { place: 'Austin', ship: '2026-12-14', split: { secondShip: '2026-12-18', secondDelivered: ['2026-12-22', '15:40'] }, delivered: ['2026-12-17', '12:20'], note: 'split shipment: two packages, two deadlines', returnPlan: { requestDays: 2, acceptDays: 3, backDays: 3 } },
  1008: { place: 'Phoenix', ship: '2026-12-17', delivered: ['2026-12-18', '15:00'], note: 'Arizona keeps standard time; day 7 is Christmas Day' },
  1009: { place: 'Miami', ship: '2026-12-14', exception: ['2026-12-18', '16:20', 'Delivery attempted: insufficient address'], delivered: ['2026-12-21', '13:45'], note: 'delivery exception, then delivered after the address was confirmed' },
  1010: { place: 'Boston', ship: '2026-12-14', lostAfter: ['2026-12-16', '09:12'], note: 'lost: no scan after Dec 16' },
  1011: { place: 'Minneapolis', ship: '2026-12-14', delivered: ['2026-12-24', '16:50'], slow: true, note: 'promised by Dec 21, delivered Dec 24' },
  1012: { place: 'Knoxville', ship: '2026-12-15', delivered: ['2026-12-19', '11:05'], labelFails: true, note: 'the return label fails until the address is fixed; Knoxville is Eastern time, unlike most of Tennessee' },
  1015: { place: 'Pensacola', returnPlan: { requestDays: 1, acceptDays: 2, backDays: 4 }, note: 'Pensacola is Central time, unlike most of Florida' },
  1020: { place: 'El Paso', returnPlan: { requestDays: 2, acceptDays: 4, backDays: 2 }, note: 'El Paso is Mountain time, unlike the rest of Texas' },
  1026: { returnPlan: { requestDays: 1, acceptDays: 1, backDays: 3 } },
};

const orders = [];
const plan = {};
let placeIdx = 0;
for (let n = 1001; n <= 1040; n++) {
  const sp = SPECIAL[n] ?? {};
  const place = sp.place ? PLACES.find((p) => p[0] === sp.place) : PLACES[(placeIdx++ * 7) % PLACES.length];
  const [city, state, zip, street, transit] = place;
  const first = pick(FIRST);
  const last = pick(LAST);
  const address = { firstName: first, lastName: last, address1: n === 1012 ? 'Market Square' : street, city, provinceCode: state, zip, countryCode: 'US' };
  const tz = zoneFor(address);
  const ship = sp.ship ?? addDays(START, Math.floor(rand() * 8));
  const placed = addDays(ship, -1);
  const lines = Array.from({ length: 1 + Math.floor(rand() * 2) }, () => {
    const p = pick(products);
    const v = pick(p.variants);
    return { title: p.title, variantTitle: v.title, sku: v.sku, quantity: 1 + Math.floor(rand() * 2), price: v.price };
  });
  const promisedBy = businessDaysAfter(ship, 5);
  const shipments = [{ ship, delivered: sp.delivered, lines }];
  if (sp.split) {
    shipments[0].lines = lines.slice(0, 1);
    shipments.push({ ship: sp.split.secondShip, delivered: sp.split.secondDelivered, lines: [{ title: 'Hand Burr Grinder', variantTitle: 'Default Title', sku: '', quantity: 1, price: '65.00' }] });
  }
  const order = {
    id: `gid://shopify/Order/${7300000000 + n}`,
    name: `#${n}`,
    createdAt: localTimeToUtc(placed, '19:30', PHX),
    email: `${first}.${last}.${n}@example.com`.toLowerCase(),
    customer: { firstName: first, lastName: last },
    shippingAddress: address,
    promisedBy,
    lineItems: lines,
    fulfillments: [],
  };
  shipments.forEach((s, i) => {
    const code = `94001118992${String(n * 10 + i).padStart(6, '0')}${String(Math.floor(rand() * 1e5)).padStart(5, '0')}`;
    const fid = `gid://shopify/Fulfillment/${6100000000 + n * 10 + i}`;
    const shippedAt = localTimeToUtc(s.ship, pad(10 + Math.floor(rand() * 6)) + ':' + pad(Math.floor(rand() * 60)), PHX);
    order.fulfillments.push({ id: fid, name: `${order.name}.${i + 1}`, createdAt: shippedAt, trackingInfo: [{ company: 'USPS', number: code, url: `https://tools.usps.com/go/TrackConfirmAction?tLabels=${code}` }], lineItems: s.lines });
    // The tracker's scans.
    const ev = [];
    const at = (date, time, status, message, city2 = city) => ev.push({ datetime: localTimeToUtc(date, time, date === s.ship ? PHX : tz), status, message, tracking_location: { city: city2 } });
    ev.push({ datetime: shippedAt, status: 'pre_transit', message: 'Shipping label created, USPS awaiting item', tracking_location: { city: 'Phoenix' } });
    at(s.ship, '18:40', 'in_transit', 'Accepted at USPS origin facility', 'Phoenix');
    const delivered = s.delivered ?? [nextDeliveryDay(addDays(s.ship, transit + (rand() < 0.3 ? 1 : 0))), pad(10 + Math.floor(rand() * 8)) + ':' + pad(Math.floor(rand() * 60))];
    if (sp.lostAfter) {
      at(addDays(s.ship, 1), '06:10', 'in_transit', 'Departed USPS regional facility', 'Phoenix');
      at(sp.lostAfter[0], sp.lostAfter[1], 'in_transit', 'Arrived at USPS regional facility', 'Springfield');
    } else {
      for (let d = addDays(s.ship, 1); d < delivered[0]; d = addDays(d, sp.slow ? 2 : 1)) {
        at(d, '05:30', 'in_transit', sp.slow ? 'In transit, arriving late' : 'In transit to next facility', 'en route');
      }
      if (sp.exception) {
        at(sp.exception[0], sp.exception[1], 'failure', sp.exception[2]);
        at(addDays(sp.exception[0], 1), '09:00', 'in_transit', 'Address confirmed, redelivery scheduled');
      }
      at(delivered[0], '07:25', 'out_for_delivery', 'Out for delivery');
      at(delivered[0], delivered[1], 'delivered', 'Delivered, front door or porch');
    }
    plan[code] = {
      order: order.name,
      fulfillment_id: fid,
      timezone: tz,
      events: ev.sort((a, b) => Date.parse(a.datetime) - Date.parse(b.datetime)),
      delivered_at: sp.lostAfter ? null : localTimeToUtc(delivered[0], delivered[1], tz),
      returnPlan: i === 0 || sp.split ? sp.returnPlan ?? null : null,
      labelFails: Boolean(sp.labelFails),
      note: sp.note ?? '',
    };
    if (sp.split && i === 1) plan[code].returnPlan = null;
  });
  orders.push(order);
}

fs.writeFileSync(path.join(root, 'data/orders.json'), JSON.stringify({ note: 'Sample orders in the shape the Shopify Admin GraphQL API returns. Products are from the Hearthwood store; customers and addresses are sample data.', orders }, null, 2) + '\n');
fs.writeFileSync(path.join(root, 'data/carrier-plan.json'), JSON.stringify({ note: 'What each USPS tracker reports, and when, in the 21 simulated days. scripts/simulate.mjs plays it.', start: START, days: 21, trackers: plan }, null, 2) + '\n');
const pk = Object.keys(plan).length;
console.log(`${orders.length} orders, ${pk} packages, ${Object.values(plan).filter((p) => p.delivered_at).length} delivered, ${Object.values(plan).filter((p) => p.returnPlan).length} returns planned`);
