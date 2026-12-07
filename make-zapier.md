# The same automation in Make and Zapier

Built and run in n8n only. This maps each step to what Make and Zapier offer, and says where you would need code or a second scenario.

| Step | n8n (this repo) | Make | Zapier |
|---|---|---|---|
| Fulfillment created | Webhook, claimed by `X-Shopify-Webhook-Id`, then one Admin API order lookup | Shopify "Watch Fulfillments" (or a webhook) and "Get an Order" | Shopify "New Fulfillment" trigger, "Find Order" |
| Tracker updates | EasyPost webhook, claimed by event id; ignored if its newest scan is older than what is stored | EasyPost has no Make app: a custom webhook, a data store keyed by tracking number, and a filter on the scan time | Webhooks by Zapier and Storage by Zapier; the scan-time comparison needs a Filter or Code by Zapier |
| Two updates for one package at once | Compare-and-set on the row's `rev`; the loser reads again | Scenarios run one at a time unless parallel processing is on, which avoids the race | Not handled; Zaps run in parallel |
| Return deadline (7 days in the customer's timezone, past Sundays and USPS holidays) | `lib/deadline.js`, with a holiday table | A custom function (Enterprise) or a long chain of date functions; the holiday table becomes a data store | Code by Zapier (JavaScript); Formatter can add days but not skip holidays |
| Return label | EasyPost create shipment + buy, with retries; one label per package, claimed by its id | HTTP module, twice; a data store record keyed by package to avoid a second label | Webhooks by Zapier (POST) twice; Storage by Zapier to remember the label |
| Customer emails | Send Email (SMTP) with the deadline in the subject | Email or Gmail module | Email by Zapier or Gmail |
| Failed label | The kit's dead letter, an alert, replay after the address is fixed | An incomplete execution, resumed after the fix | Zap History replay |
| Return requested | Shopify `returns/request` webhook | Shopify webhook module | Shopify "New Return Request" is not a built-in trigger: a webhook |
| Morning watch (stuck 72 h, exception, late, return overdue, late return) | One scheduled workflow over the packages table, one digest email | A scheduled scenario with a data store search, an iterator, a router per rule and an aggregator | Schedule by Zapier, Tables "Find records" per rule (no OR across fields), Digest by Zapier |
| "It stopped running" alert | The kit's heartbeat monitor | No native equivalent; a second scenario | No native equivalent; a second Zap |

Shopify Flow can start the chain (fulfillment created, return requested) and send simple emails, but it can't compute the holiday rule, compare scan times or buy a label without an app.
