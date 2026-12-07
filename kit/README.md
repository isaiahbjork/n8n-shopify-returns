# Vendored: n8n-reliability-kit

These are unchanged copies of five sub-workflows from [n8n-reliability-kit](https://github.com/isaiahbjork/n8n-reliability-kit) at commit `2e7de92`, plus its table schemas:

- `kit-idempotent-intake.json`: every webhook here claims its key first (Shopify's `X-Shopify-Webhook-Id`, EasyPost's event id), and the label step claims `label:<package>` the same way.
- `kit-dead-letter.json`: the error workflow of every returns workflow.
- `kit-replay.json`: re-posts a failed delivery with its original key (needs `X-Kit-Key`).
- `kit-heartbeat.json` and `kit-heartbeat-monitor.json`: the morning watch records a heartbeat; the monitor alerts if it stops running.

To update: copy the same files from a newer kit and write its commit in `VERSION`.
