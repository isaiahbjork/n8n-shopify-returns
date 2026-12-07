// The customer's timezone, from the shipping address.
//
// By state, with the exceptions that matter for a US store: Arizona doesn't observe DST, and a few
// states span two zones. For those, the ZIP prefix decides the common cases; anything else falls back
// to the state's main zone (a limit stated in the README).
//
// Self-contained: inlined into Code nodes by build-workflows.mjs and imported by the tests.

const BY_STATE = {
  AL: 'America/Chicago', AK: 'America/Anchorage', AZ: 'America/Phoenix', AR: 'America/Chicago', CA: 'America/Los_Angeles',
  CO: 'America/Denver', CT: 'America/New_York', DE: 'America/New_York', DC: 'America/New_York', FL: 'America/New_York',
  GA: 'America/New_York', HI: 'Pacific/Honolulu', ID: 'America/Boise', IL: 'America/Chicago', IN: 'America/Indiana/Indianapolis',
  IA: 'America/Chicago', KS: 'America/Chicago', KY: 'America/New_York', LA: 'America/Chicago', ME: 'America/New_York',
  MD: 'America/New_York', MA: 'America/New_York', MI: 'America/Detroit', MN: 'America/Chicago', MS: 'America/Chicago',
  MO: 'America/Chicago', MT: 'America/Denver', NE: 'America/Chicago', NV: 'America/Los_Angeles', NH: 'America/New_York',
  NJ: 'America/New_York', NM: 'America/Denver', NY: 'America/New_York', NC: 'America/New_York', ND: 'America/Chicago',
  OH: 'America/New_York', OK: 'America/Chicago', OR: 'America/Los_Angeles', PA: 'America/New_York', RI: 'America/New_York',
  SC: 'America/New_York', SD: 'America/Chicago', TN: 'America/Chicago', TX: 'America/Chicago', UT: 'America/Denver',
  VT: 'America/New_York', VA: 'America/New_York', WA: 'America/Los_Angeles', WV: 'America/New_York', WI: 'America/Chicago',
  WY: 'America/Denver', PR: 'America/Puerto_Rico',
};

// [state, ZIP prefixes, zone] for the parts of split states that differ from BY_STATE.
const ZIP_EXCEPTIONS = [
  ['FL', ['324', '325'], 'America/Chicago'], // the western panhandle
  ['TX', ['798', '799', '885'], 'America/Denver'], // El Paso
  ['TN', ['373', '374', '376', '377', '378', '379'], 'America/New_York'], // East Tennessee: Chattanooga, Knoxville, Tri-Cities
  ['KY', ['420', '421', '422', '423', '424'], 'America/Chicago'], // Western Kentucky: Paducah, Bowling Green, Owensboro
  ['OR', ['979'], 'America/Boise'], // Malheur County
  ['ID', ['835', '838'], 'America/Los_Angeles'], // the panhandle
];

export function zoneFor(address) {
  const state = String(address?.provinceCode ?? address?.province_code ?? '').toUpperCase();
  const zip = String(address?.zip ?? '').trim();
  if (String(address?.countryCode ?? address?.country_code ?? 'US').toUpperCase() !== 'US') {
    throw new Error(`no timezone rule for country ${address?.countryCode ?? address?.country_code}`);
  }
  for (const [st, prefixes, zone] of ZIP_EXCEPTIONS) if (st === state && prefixes.some((p) => zip.startsWith(p))) return zone;
  const zone = BY_STATE[state];
  if (!zone) throw new Error(`no timezone for state ${JSON.stringify(state)}`);
  return zone;
}
