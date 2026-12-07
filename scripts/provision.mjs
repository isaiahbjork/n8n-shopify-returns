// Loads the returns workflows, and the reliability kit's sub-workflows they use (kit/), into a
// running n8n: owner account (first run), the four Data Tables, the SMTP credential, the X-Kit-Key
// credential for the replay and watch webhooks, sub-workflow ids, the error workflow, publishing.
//
//   node scripts/provision.mjs              local: empty tables, SMTP to the Mailpit container
//   node scripts/provision.mjs --keep-data  keep table rows (add missing columns)
//
// N8N_URL, N8N_OWNER_EMAIL and N8N_OWNER_PASSWORD say where and as whom. KIT_ADMIN_KEY, if set, is
// the X-Kit-Key value; otherwise a random key is kept in .run/admin-key (git-ignored).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { connect, root, tables } from './lib-n8n.mjs';

const KEEP_DATA = process.argv.includes('--keep-data');
const n8n = await connect();
const { api, project } = n8n;
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));
fs.mkdirSync(path.join(root, '.run'), { recursive: true });

// ---- tables: the kit's three and ret_packages
const schema = { ...readJson('kit/tables.json'), ...readJson('workflows/tables.json') };
const existing = await tables(n8n);
const tableIds = {};
for (const [name, cols] of Object.entries(schema)) {
  const found = existing.find((t) => t.name === name);
  if (found && KEEP_DATA) {
    const have = new Set((await api('GET', `/projects/${project.id}/data-tables/${found.id}/columns`)).map((c) => c.name));
    for (const col of cols.filter((c) => !have.has(c.name))) await api('POST', `/projects/${project.id}/data-tables/${found.id}/columns`, col);
    tableIds[name] = found.id;
    continue;
  }
  if (found) await api('DELETE', `/projects/${project.id}/data-tables/${found.id}`);
  tableIds[name] = (await api('POST', `/projects/${project.id}/data-tables`, { name, columns: cols })).id;
}

// ---- credentials
const creds = await api('GET', '/credentials');
const smtp =
  creds.find((c) => c.name === 'Mailpit SMTP (local)') ??
  (await api('POST', '/credentials', {
    name: 'Mailpit SMTP (local)',
    type: 'smtp',
    data: { user: '', password: '', host: process.env.SMTP_HOST || 'returns-mailpit', port: 1025, secure: false, disableStartTls: true },
  }));
const keyFile = path.join(root, '.run', 'admin-key');
const adminKey = process.env.KIT_ADMIN_KEY || (fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : crypto.randomBytes(24).toString('hex'));
if (!process.env.KIT_ADMIN_KEY) fs.writeFileSync(keyFile, adminKey + '\n', { mode: 0o600 });
let adminCred = creds.find((c) => c.name === 'Kit admin key (X-Kit-Key)');
const adminData = { name: 'X-Kit-Key', value: adminKey };
if (adminCred) await api('PATCH', `/credentials/${adminCred.id}`, { name: adminCred.name, type: 'httpHeaderAuth', data: adminData });
else adminCred = await api('POST', '/credentials', { name: 'Kit admin key (X-Kit-Key)', type: 'httpHeaderAuth', data: adminData });

// ---- workflows, sub-workflows first
for (const w of await api('GET', '/workflows')) {
  if (!/^(Kit|Returns) · /.test(w.name)) continue;
  if (w.active) await api('POST', `/workflows/${w.id}/deactivate`, {}).catch(() => {});
  await api('POST', `/workflows/${w.id}/archive`, {}).catch(() => {});
  await api('DELETE', `/workflows/${w.id}`).catch(() => {});
}
const order = [
  'kit/kit-idempotent-intake.json',
  'kit/kit-heartbeat.json',
  'kit/kit-dead-letter.json',
  'kit/kit-replay.json',
  'kit/kit-heartbeat-monitor.json',
  'workflows/returns-send-return-label.json',
  'workflows/returns-fulfillment-created.json',
  'workflows/returns-tracker-update.json',
  'workflows/returns-return-requested.json',
  'workflows/returns-morning-watch.json',
];
const ids = {};
const saved = {};
for (const f of order) {
  const wf = readJson(f);
  for (const n of wf.nodes) {
    if (n.type === 'n8n-nodes-base.emailSend') n.credentials = { smtp: { id: smtp.id, name: smtp.name } };
    if (n.type === 'n8n-nodes-base.webhook' && n.parameters.authentication === 'headerAuth') n.credentials = { httpHeaderAuth: { id: adminCred.id, name: adminCred.name } };
    if (n.type === 'n8n-nodes-base.executeWorkflow') {
      const target = n.parameters.workflowId.cachedResultName;
      if (!ids[target]) throw new Error(`${wf.name}: sub-workflow "${target}" must be imported before it`);
      n.parameters.workflowId.value = ids[target];
      n.parameters.workflowId.cachedResultUrl = `/workflow/${ids[target]}`;
    }
  }
  const isTop = !wf.nodes.some((n) => n.type === 'n8n-nodes-base.executeWorkflowTrigger' || n.type === 'n8n-nodes-base.errorTrigger');
  if (isTop && ids['Kit · Dead letter']) wf.settings.errorWorkflow = ids['Kit · Dead letter'];
  saved[wf.name] = await api('POST', '/workflows', wf);
  ids[wf.name] = saved[wf.name].id;
}

// ---- the morning watch is expected once a day; the kit's monitor alerts if it stops
const rows = await api('GET', `/projects/${project.id}/data-tables/${tableIds.kit_schedules}/rows?take=10`);
if (!rows.data.some((r) => r.workflow === 'Returns · Morning watch')) {
  await api('POST', `/projects/${project.id}/data-tables/${tableIds.kit_schedules}/insert`, {
    data: [{ workflow: 'Returns · Morning watch', cadence_seconds: 86400, grace_seconds: 3600, watch_since: new Date().toISOString(), enabled: true }],
    returnType: 'count',
  });
}
for (const name of Object.keys(saved)) await api('POST', `/workflows/${saved[name].id}/activate`, { versionId: saved[name].versionId });

fs.writeFileSync(path.join(root, '.run', 'provisioned.json'), JSON.stringify({ base: n8n.base, workflows: ids, tables: tableIds, project: project.id }, null, 2));
console.log(`provisioned ${Object.keys(ids).length} workflows and ${Object.keys(tableIds).length} tables`);
console.log(`editor: ${n8n.base}/workflow/${ids['Returns · Tracker update']}`);
