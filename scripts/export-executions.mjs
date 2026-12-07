// Pulls the saved executions of the returns workflows out of local n8n and writes
// executions/executions.json: per run, its status, simulated event, what it did, and the path through
// the nodes with n8n's own per-node milliseconds.
//
//   node scripts/export-executions.mjs
import fs from 'node:fs';
import path from 'node:path';
import { connect, root, unflatten } from './lib-n8n.mjs';

const n8n = await connect();
const prov = JSON.parse(fs.readFileSync(path.join(root, '.run/provisioned.json'), 'utf8'));

async function list(workflowId) {
  const out = [];
  let cursor;
  for (;;) {
    const filter = encodeURIComponent(JSON.stringify({ workflowId }));
    const page = await n8n.api('GET', `/executions?filter=${filter}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    out.push(...(page.results ?? page));
    cursor = page.nextCursor;
    if (!cursor || !(page.results ?? page).length) break;
  }
  return out.reverse();
}
const first = (rd, name) => rd[name]?.at(-1)?.data?.main?.flat()?.[0]?.json;

async function exportWorkflow(name, describe) {
  const runs = [];
  for (const e of await list(prov.workflows[name])) {
    const full = await n8n.api('GET', `/executions/${e.id}`);
    const d = unflatten(full.data);
    const rd = d.resultData.runData;
    const nodes = Object.entries(rd)
      .map(([node, rs]) => ({ node, start: rs[0].startTime, runs: rs.length, ms: rs.reduce((a, x) => a + (x.executionTime || 0), 0) }))
      .sort((a, b) => a.start - b.start);
    const body = rd.Webhook?.[0]?.data?.main?.[0]?.[0]?.json?.body ?? rd['POST /webhook/returns-watch']?.[0]?.data?.main?.[0]?.[0]?.json?.body;
    runs.push({
      execution_id: e.id,
      status: full.status,
      started: full.startedAt,
      ms: new Date(full.stoppedAt) - new Date(full.startedAt),
      ...describe(rd, body),
      error: d.resultData.error ? { node: d.resultData.lastNodeExecuted, message: d.resultData.error.message } : undefined,
      path: nodes.map((n) => `${n.node} (${n.ms} ms${n.runs > 1 ? `, ${n.runs} runs` : ''})`),
    });
  }
  return runs;
}

const seen = (rd) => first(rd, 'Idempotent intake');
const tracker = await exportWorkflow('Returns · Tracker update', (rd, body) => {
  const a = first(rd, 'Apply the event');
  const scan = body?.result?.tracking_details?.at(-1);
  return {
    event: body?.id,
    tracking: body?.result?.tracking_code,
    scan: scan ? `${scan.datetime} ${scan.status}: ${scan.message}` : null,
    outcome: seen(rd)?.duplicate ? 'duplicate delivery, blocked' : a ? (a.stale ? 'older than what was stored, ignored' : a.note) : 'failed',
    action: a?.action ?? null,
    rereads: (rd['Changed underneath: read again'] ?? []).length,
    waited_for_package: (rd['Not saved yet: wait 5 s'] ?? []).length,
  };
});
const fulfillment = await exportWorkflow('Returns · Fulfillment created', (rd, body) => ({
  fulfillment: body?.name,
  outcome: seen(rd)?.duplicate ? 'duplicate delivery, blocked' : first(rd, 'Look up the order, start tracking')?.row?.order_name ? 'package saved' : 'failed',
}));
const requests = await exportWorkflow('Returns · Return requested', (rd, body) => ({ order_id: body?.order_id, outcome: seen(rd)?.duplicate ? 'duplicate delivery, blocked' : first(rd, 'Mark it requested')?.return_requested_at ? 'return requested' : 'failed' }));
const watch = await exportWorkflow('Returns · Morning watch', (rd, body) => {
  const w = first(rd, 'Who needs a person');
  return { simulated_now: body?.now ?? null, subject: w?.subject, items: (w?.items ?? []).map((i) => `${i.order} ${i.kind}`) };
});
const deadLetter = await exportWorkflow('Kit · Dead letter', (rd) => {
  const dl = first(rd, 'Shape dead letter');
  return { failed_workflow: dl?.workflow, node: dl?.node, error: dl?.error, emailed: Boolean(rd['Alert email']) };
});
const replay = await exportWorkflow('Kit · Replay', (rd) => ({ result: first(rd, 'Summary') }));

const count = (rs, f) => rs.reduce((m, r) => ((m[f(r)] = (m[f(r)] ?? 0) + 1), m), {});
const summary = {
  exported_at: new Date().toISOString(),
  n8n: '3.4.4',
  note: 'Real executions from a local n8n run of scripts/simulate.mjs (simulated clock, Dec 14 2026 to Jan 4 2027). Per-node times are n8n\'s own executionTime; an Execute Workflow node\'s time includes its sub-workflow.',
  tracker_update: { runs: tracker.length, outcomes: count(tracker, (r) => (r.action ? 'action: ' + r.action : r.outcome.startsWith('duplicate') || r.outcome.startsWith('older') || r.outcome === 'failed' ? r.outcome : 'scan saved')), rereads_after_a_concurrent_write: tracker.reduce((n, r) => n + r.rereads, 0), waits_for_a_package_not_saved_yet: tracker.reduce((n, r) => n + r.waited_for_package, 0) },
  fulfillment_created: { runs: fulfillment.length, outcomes: count(fulfillment, (r) => r.outcome) },
  return_requested: { runs: requests.length },
  morning_watch: { runs: watch.length },
  dead_letters: { runs: deadLetter.length },
  replays: { runs: replay.length },
};
const out = { summary, tracker_update: tracker, fulfillment_created: fulfillment, return_requested: requests, morning_watch: watch, dead_letter: deadLetter, replay };
const text = JSON.stringify(out, null, 2) + '\n';
if (/sk-ant-/.test(text)) throw new Error('an execution contains something that looks like an API key; not writing it');
fs.writeFileSync(path.join(root, 'executions/executions.json'), text);
console.log(JSON.stringify(summary, null, 2));
