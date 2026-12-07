# n8n-shopify-returns

n8n workflows for a Shopify store where carrier tracking drives returns: when a parcel is delivered, the customer gets a pay-on-scan return label with an exact deadline; stuck, late and failed parcels land on a morning list for staff, each with what to do.

<p align="center"><img src="docs/timeline.gif" width="900" alt="The order timeline for 41 Hearthwood Coffee packages over 21 simulated days. Shipments become green delivered dots, each followed by a shaded return window ending at its deadline; Christmas and New Year's Day are shaded; return requests, first return scans and arrivals appear as dots; red tags mark the packages the morning watch lists: no scan for 72 hours, late, return overdue, late return."></p>

**21 simulated days of Hearthwood Coffee orders** (41 packages, Dec 14, 2026 to Jan 4, 2027) through a real n8n:

- **40 of 40 return deadlines correct**, checked against a table computed by a separate Python script with its own USPS holiday rules. The cases include a deadline on Christmas Day, a Sunday delivery, a Saturday evening in Los Angeles that is already Sunday in UTC, and 10:30 pm on New Year's Eve in Honolulu.
- **68 webhooks delivered twice** (Shopify and EasyPost retries): all 68 blocked. Another 11 tracker updates arrived after newer ones and were ignored. 40 label emails for 40 delivered packages, none twice.
- **Every planted problem was on the next 7 am list:**

| Package | Problem | Started | Listed after |
|---|---|---|---|
| #1009 Miami | delivery exception (insufficient address) | Dec 18, 4:20 pm | 16.7 h |
| #1010 Boston | no carrier scan for 72 hours | Dec 19, 9:12 am | 23.8 h |
| #1012 Knoxville | return label failed (no house number) | Dec 19, 11:05 am | 21.9 h |
| #1011 Minneapolis | not delivered by the promised date | end of Dec 21 | 8 h |
| #1002 Chicago | return requested, no scan by its deadline | end of Dec 26 | 8 h |
| #1004 Denver | return scanned after its deadline | Jan 2, 10:20 am | 20.7 h |

The Knoxville label was replayed after the address was fixed in Shopify, and went out once. Everything above is in the recorded run: [`executions/simulation-report.json`](executions/simulation-report.json) and 441 n8n executions with per-node timings in [`executions/executions.json`](executions/executions.json). **[Watch the run (50 s video)](https://isaiahbjork.github.io/n8n-shopify-returns/)** · [Make and Zapier equivalents](make-zapier.md)

## Quickstart

Docker, Node 20 or later and Python 3. No accounts or keys.

```sh
git clone https://github.com/isaiahbjork/n8n-shopify-returns && cd n8n-shopify-returns
npm run up          # n8n 3.4.4 and Mailpit in Docker, the stand-ins, then loads the workflows
npm run simulate    # 21 days in about 2.5 minutes; watch http://localhost:45710
```

Then open the emails at http://localhost:45725 and n8n at http://localhost:45678 (owner login in `.env.example`). `npm test` runs the unit tests and the independent deadline check; `npm run export` writes your own `executions/executions.json`; `npm run down` stops everything.

## The deadline rule

From the brief this was built against: the return deadline is 7 calendar days after delivery, the day after delivery being day 1. If day 7 is a Sunday or a day USPS post offices are closed, it moves to the next postal business day (Saturday counts). It is computed per package, in the customer's timezone.

| Order | Delivered (local) | Timezone | Day 7 | Deadline | Why |
|---|---|---|---|---|---|
| #1001 | Sat, Dec 19, 6:40 pm | Los Angeles | Sat, Dec 26 | **Sat, Dec 26** | already Sunday in UTC; the local date decides |
| #1002 | Fri, Dec 18 | Chicago | Fri, Dec 25 | **Sat, Dec 26** | Christmas Day |
| #1003 | Sun, Dec 20 | New York | Sun, Dec 27 | **Mon, Dec 28** | a Sunday |
| #1004 | Thu, Dec 24 | Denver | Thu, Dec 31 | **Thu, Dec 31** | holidays inside the window change nothing |
| #1006 | Thu, Dec 31, 10:30 pm | Honolulu | Thu, Jan 7 | **Thu, Jan 7** | already Jan 1 in UTC |
| #1007 | Dec 17 and Dec 22 | Chicago | Dec 24, Dec 29 | **Dec 24, Dec 29** | split shipment: two packages, two deadlines |

All 40 are in [`data/deadlines-checked.csv`](data/deadlines-checked.csv). The timezone comes from the shipping address: the state, plus ZIP prefixes for the parts of split states that differ (El Paso, the Florida panhandle, East Tennessee and others).

## How it works

```mermaid
flowchart LR
  S1["Shopify<br/>fulfillments/create"] --> F["Returns · Fulfillment created<br/>one row per package"]
  E["EasyPost<br/>tracker.updated"] --> T["Returns · Tracker update<br/>newest scan wins"]
  T -->|"delivered"| L["Returns · Send return label<br/>deadline + EasyPost label"]
  L --> M1["email: return by Sat, Dec 26"]
  T -->|"return back"| M2["email: we've got your return"]
  S2["Shopify<br/>returns/request"] --> R["Returns · Return requested"]
  W["Returns · Morning watch<br/>07:00 Phoenix"] --> M3["staff digest: who needs a person"]
  F & T & R & W -.-> K["reliability kit: claimed keys,<br/>dead letters, replay, heartbeat"]
```

Five workflows in `workflows/`, generated by [`scripts/build-workflows.mjs`](scripts/build-workflows.mjs) from the code in [`lib/`](lib): `deadline.js`, `zones.js`, `tracking.js`, `watch.js`, `emails.js`. The unit tests import the same files the Code nodes run; CI rebuilds the JSON and fails if it differs. Five sub-workflows come unchanged from [n8n-reliability-kit](https://github.com/isaiahbjork/n8n-reliability-kit) ([`kit/`](kit)).

## Why it's built this way

- **The deadline is a tested function, not a chain of date nodes.** `lib/deadline.js` has the USPS closing days for 2026 and 2027; `test/check_deadlines.py` derives them again from the federal holiday rules (Saturday holidays observed on Friday, Sunday ones on Monday) and recomputes every deadline with Python's `zoneinfo`. The function refuses a year its table doesn't cover instead of guessing.
- **Every webhook claims its key** (Shopify's `X-Shopify-Webhook-Id`, EasyPost's event id) through the kit's intake, so a provider retry does nothing. The label step claims `label:<package>` the same way, so a replay or a late duplicate can never email a second label.
- **The newest scan wins.** EasyPost sends the tracker's whole history every time; an update whose newest scan isn't newer than what is stored is ignored, so a late retry can't move a delivered parcel back to "in transit".
- **Writes are partial and compare-and-set.** Two scans for one package can be processed at once. Each write changes only its own fields and succeeds only if the row's `rev` is still what was read; otherwise the workflow reads again (5 times in the recorded run). An earlier version wrote whole rows and lost a delivery in testing.
- **The order is read again when the label is bought.** The fulfillment webhook doesn't carry the customer or the promised date, and a label that failed on a bad address should use the corrected one when it is replayed.
- **Labels go to everyone; only requested returns become work.** Pay-on-scan labels cost nothing unless used. An unused window closes quietly; a return the customer requested in Shopify with no scan by the deadline goes to staff.
- **The watch says what to do and does nothing itself.** Refunds, reshipping and exceptions stay with a person.
- **The clock is an input.** The morning watch runs at 07:00 store time in production; the simulation calls the same workflow with the simulated time, so 21 days run in minutes with the real rules.

## What runs for real, and what is a stand-in

Real: n8n 3.4.4 and every node in `workflows/` and `kit/`, the Data Tables, retries, dead letters and replay, the emails (SMTP to a local catcher), and Hearthwood's product catalog, read from its Shopify dev store with the Admin API (read-only; [`data/products.json`](data/products.json)).

| Service | Stand-in | To go live |
|---|---|---|
| Shopify Admin API (order lookup) | `standins/server.mjs` answers the workflows' one GraphQL query from [`data/orders.json`](data/orders.json): 40 sample orders on the real catalog, with sample customers. The dev store's token can't read orders or customers. | `SHOPIFY_ADMIN_BASE`, `SHOPIFY_ADMIN_TOKEN` |
| Shopify webhooks | `scripts/simulate.mjs` sends `fulfillments/create` and `returns/request` payloads shaped after Shopify's docs | Subscribe both topics to the n8n webhook URLs |
| USPS tracking (EasyPost) | `tracker.updated` events from [`data/carrier-plan.json`](data/carrier-plan.json), built from EasyPost's docs | Point an EasyPost webhook at `/webhook/carrier-tracker` |
| Return labels (EasyPost) | create shipment and buy, with an address check | `LABELS_BASE=https://api.easypost.com`, `LABELS_API_KEY` |
| Email | Mailpit | Point the SMTP credential at your provider |

Nothing here writes to Shopify: the Returns API isn't called, and refunds stay manual.

## Go live

Self-hosted n8n (the workflows read settings from `$env`, which n8n Cloud doesn't allow). Container settings: `GENERIC_TIMEZONE` (the store's, for "07:00"), `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, `NODE_FUNCTION_ALLOW_BUILTIN=crypto`, `N8N_RUNNERS_MAX_CONCURRENCY=32`, the four API settings above, `RETURNS_FROM`, `RETURNS_STAFF_TO`, and the kit's `KIT_ALERT_TO`, `KIT_ALERT_FROM`, `KIT_SELF_BASE`, `KIT_PUBLIC_BASE`. The return address, window length and label service are in [`lib/store.js`](lib/store.js). The promised date is read from an order metafield (`hearthwood.promised_by`); change `ORDER_QUERY` if yours lives elsewhere. Replay and the watch webhook need the `X-Kit-Key` header.

## Limits

- **The USPS holiday table covers 2026 and 2027.** Add next year's in December; the code refuses dates outside the table.
- **Timezones come from state and ZIP prefix.** Unusual ZIPs in split states fall back to the state's main zone, and non-US addresses are refused.
- **No carrier or label account was used.** Payloads are shaped after Shopify's and EasyPost's docs; check the field names against one real delivery of each before relying on them.
- **The watch lists an open problem every morning** until it is resolved; there is no "acknowledged" state.
- **SQLite, like the kit.** On Postgres, see the kit's note on claims.

## Layout

```
lib/          deadline, zones, tracking, watch, emails, store, retry, http
workflows/    the five generated workflows and the packages table schema
kit/          five sub-workflows from n8n-reliability-kit, unchanged
data/         products (read from the dev store), sample orders, the carrier plan, the checked deadlines
standins/     Shopify order lookup, EasyPost labels, the timeline page
scripts/      build-workflows, provision, up/down, simulate, export-executions, make-fixtures
executions/   the recorded run
test/         unit tests (node:test) and the Python deadline check; CI also runs the 21 days on n8n in Docker
```

MIT. Built by Isaiah Bjorklund.
