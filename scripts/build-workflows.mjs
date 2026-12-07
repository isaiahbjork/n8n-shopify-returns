// Generates workflows/*.json from code. The logic that matters lives in lib/*.js; this script
// inlines those files into Code nodes, so n8n runs exactly the code the unit tests cover. The node
// helpers are the same as in n8n-reliability-kit's generator.
//
//   node scripts/build-workflows.mjs
//
// The JSON holds no credentials and no ids from any n8n instance. Execute Workflow nodes name the
// sub-workflow they call (cachedResultName), including the kit's in kit/; scripts/provision.mjs
// fills in the ids on import.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
// Stable ids, so a rebuild only changes what changed.
const stableId = (...parts) => {
  const h = crypto.createHash('sha1').update(parts.join('\u0000')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

// ------------------------------------------------------------------ inlining
function inline(...files) {
  return files
    .map((f) => {
      const src = fs.readFileSync(path.join(root, f), 'utf8');
      const body = src
        .split('\n')
        .filter((l) => !/^import\s/.test(l))
        .map((l) => l.replace(/^export (?=(async )?function|const|class)/, ''))
        .join('\n')
        .trim();
      return `// ---- ${f} (inlined by scripts/build-workflows.mjs; edit the file, not this node)\n${body}`;
    })
    .join('\n\n');
}
const script = (libs, body) => `${inline(...libs)}\n\n// ---- this node\n${body.trim()}\n`;

// ------------------------------------------------------------------ node helpers
const X = 280;
const Y = 200;
const at = (col, row) => [col * X, row * Y];

function node(name, type, typeVersion, parameters, pos, extra = {}) {
  return { id: uuid(), name, type, typeVersion, position: at(...pos), parameters, ...extra };
}
const code = (name, jsCode, pos, extra) => node(name, 'n8n-nodes-base.code', 2, { jsCode }, pos, extra);
const trigger = (pos) =>
  node('When called by another workflow', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' }, pos);

const TABLES = { ...JSON.parse(fs.readFileSync(path.join(root, 'kit/tables.json'), 'utf8')), ...JSON.parse(fs.readFileSync(path.join(root, 'workflows/tables.json'), 'utf8')) };
const tableRef = (table) => ({ __rl: true, mode: 'name', value: table });
function schemaFor(table, cols) {
  return cols.map((c) => {
    const def = TABLES[table].find((x) => x.name === c);
    if (!def) throw new Error(`table ${table} has no column ${c}`);
    return { id: c, displayName: c, required: false, defaultMatch: false, display: true, type: def.type, readOnly: false, removed: false };
  });
}
const columns = (table, value) => ({
  mappingMode: 'defineBelow',
  value,
  matchingColumns: [],
  schema: schemaFor(table, Object.keys(value)),
  attemptToConvertTypes: false,
  convertFieldsToString: false,
});
const filters = (conds) => ({
  conditions: conds.map(([keyName, condition, keyValue]) => ({ keyName, condition, keyValue })),
});

const dtInsert = (name, table, value, pos, extra) =>
  node(name, 'n8n-nodes-base.dataTable', 1.1, { resource: 'row', operation: 'insert', dataTableId: tableRef(table), columns: columns(table, value), options: {} }, pos, extra);
const dtGet = (name, table, conds, pos, extra = {}) =>
  node(
    name,
    'n8n-nodes-base.dataTable',
    1.1,
    {
      resource: 'row',
      operation: 'get',
      dataTableId: tableRef(table),
      matchType: 'allConditions',
      filters: filters(conds),
      returnAll: true,
      orderBy: true,
      orderByColumn: 'id',
      orderByDirection: 'ASC',
    },
    pos,
    { alwaysOutputData: true, ...extra },
  );
const dtUpdate = (name, table, conds, value, pos, extra = {}) =>
  node(
    name,
    'n8n-nodes-base.dataTable',
    1.1,
    { resource: 'row', operation: 'update', dataTableId: tableRef(table), matchType: 'allConditions', filters: filters(conds), columns: columns(table, value), options: {} },
    pos,
    extra,
  );
const dtUpsert = (name, table, conds, value, pos, extra = {}) =>
  node(
    name,
    'n8n-nodes-base.dataTable',
    1.1,
    { resource: 'row', operation: 'upsert', dataTableId: tableRef(table), matchType: 'allConditions', filters: filters(conds), columns: columns(table, value), options: {} },
    pos,
    extra,
  );

const ifTrue = (name, leftValue, pos) =>
  node(
    name,
    'n8n-nodes-base.if',
    2.2,
    {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
        conditions: [{ id: uuid(), leftValue, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
        combinator: 'and',
      },
      looseTypeValidation: true,
      options: {},
    },
    pos,
  );

// Set node in JSON mode: runs in n8n's main process, so it is cheaper than a Code node.
const setJson = (name, jsonOutput, pos) => node(name, 'n8n-nodes-base.set', 3.4, { mode: 'raw', jsonOutput, options: {} }, pos);

const callSub = (name, subName, pos) =>
  node(
    name,
    'n8n-nodes-base.executeWorkflow',
    1.2,
    {
      workflowId: { __rl: true, mode: 'list', value: '', cachedResultName: subName },
      workflowInputs: { mappingMode: 'defineBelow', value: {}, matchingColumns: [], schema: [], attemptToConvertTypes: false, convertFieldsToString: true },
      mode: 'once',
      options: { waitForSubWorkflow: true },
    },
    pos,
  );

const email = (name, { subject, html, text }, pos) =>
  node(
    name,
    'n8n-nodes-base.emailSend',
    2.1,
    {
      fromEmail: '={{ $env.KIT_ALERT_FROM }}',
      toEmail: '={{ $env.KIT_ALERT_TO }}',
      subject,
      emailFormat: 'both',
      text,
      html,
      options: { appendAttribution: false },
    },
    pos,
  );

const sticky = (content, pos, width, height, color = 7) =>
  node(`Note: ${content.split('\n')[0].replace(/^#+\s*/, '')}`, 'n8n-nodes-base.stickyNote', 1, { content, width, height, color }, pos);

function workflow(name, nodes, edges, settings = {}) {
  const connections = {};
  for (const [from, to, output = 0] of edges) {
    const src = (connections[from] ??= { main: [] });
    while (src.main.length <= output) src.main.push([]);
    src.main[output].push({ node: to, type: 'main', index: 0 });
  }
  for (const n of nodes) {
    n.id = stableId(name, n.name);
    if (n.webhookId) n.webhookId = stableId('webhook', name, n.name);
    for (const c of n.parameters?.conditions?.conditions ?? []) c.id = stableId('cond', name, n.name);
  }
  const names = new Set(nodes.map((n) => n.name));
  if (names.size !== nodes.length) throw new Error(`${name}: two nodes share a name`);
  for (const [from, to] of edges) {
    if (!names.has(from) || !names.has(to)) throw new Error(`${name}: edge ${from} -> ${to} names a missing node`);
  }
  return { name, nodes, connections, settings: { executionOrder: 'v1', saveManualExecutions: true, ...settings }, pinData: {}, meta: { templateCredsSetupCompleted: true } };
}

// Sub-workflows keep their failed runs but not their successful ones: the parent's execution
// already shows each call's time and output, and a busy webhook would otherwise write five
// execution records per delivery.
const SUB_SETTINGS = { saveDataSuccessExecution: 'none', saveDataErrorExecution: 'all', callerPolicy: 'workflowsFromSameOwner' };

// ------------------------------------------------------------------ names
export const WF = {
  intake: 'Kit · Idempotent intake',
  heartbeat: 'Kit · Heartbeat',
  fulfillment: 'Returns · Fulfillment created',
  tracker: 'Returns · Tracker update',
  label: 'Returns · Send return label',
  request: 'Returns · Return requested',
  watch: 'Returns · Morning watch',
};

const ORDER_QUERY = `query Order($id: ID!) {
  order(id: $id) {
    id name email
    customer { firstName lastName }
    shippingAddress { firstName lastName address1 city provinceCode zip countryCode }
    promisedBy: metafield(namespace: "hearthwood", key: "promised_by") { value }
    fulfillments(first: 10) { id name createdAt trackingInfo { company number } fulfillmentLineItems(first: 20) { nodes { id quantity lineItem { title } } } }
  }
}`;

// A webhook that claims its delivery through the kit, answers 200 either way, and goes on only for a
// new delivery. Returns [nodes, edges, name of the first node after the answer].
function claimedWebhook(pathName, keyConfig, scope) {
  const nodes = [
    node('Webhook', 'n8n-nodes-base.webhook', 2.1, { httpMethod: 'POST', path: pathName, responseMode: 'responseNode', options: {} }, [0, 0], { webhookId: uuid() }),
    setJson(
      'Intake input',
      `={{ JSON.stringify({ body: $json.body, headers: $json.headers, webhook: '${pathName}', execution_id: String($execution.id), scope: '${scope}', key: ${JSON.stringify(keyConfig)} }) }}`,
      [1, 0],
    ),
    callSub('Idempotent intake', WF.intake, [2, 0]),
    ifTrue('Seen before?', '={{ $json.duplicate }}', [3, 0]),
    node('Already handled', 'n8n-nodes-base.respondToWebhook', 1.1, { respondWith: 'json', responseBody: '={{ JSON.stringify({ duplicate: true, key: $json.key }) }}', options: { responseCode: 200 } }, [4, -0.8]),
    node('Accepted', 'n8n-nodes-base.respondToWebhook', 1.1, { respondWith: 'json', responseBody: '={{ JSON.stringify({ accepted: true, key: $json.key }) }}', options: { responseCode: 200 } }, [4, 0.6]),
  ];
  const edges = [
    ['Webhook', 'Intake input'],
    ['Intake input', 'Idempotent intake'],
    ['Idempotent intake', 'Seen before?'],
    ['Seen before?', 'Already handled', 0],
    ['Seen before?', 'Accepted', 1],
  ];
  return { nodes, edges, after: 'Accepted' };
}
const sendTo = (name, toEmail, pos) =>
  node(name, 'n8n-nodes-base.emailSend', 2.1, { fromEmail: '={{ $env.RETURNS_FROM }}', toEmail, subject: '={{ $json.subject }}', emailFormat: 'both', text: '={{ $json.text }}', html: '={{ $json.html }}', options: { appendAttribution: false } }, pos);
const markDone = (pos, result = "={{ JSON.stringify({ done: true }) }}") =>
  dtUpdate('Mark the delivery done', 'kit_keys', [['id', 'eq', "={{ $('Idempotent intake').first().json.claim_id }}"]], { status: 'done', result }, pos);

// ------------------------------------------------------------------ 1. fulfillment created
function fulfillment() {
  const w = claimedWebhook('shopify-fulfillment', { eventIdHeader: 'X-Shopify-Webhook-Id' }, 'fulfillment');
  const nodes = [
    ...w.nodes,
    code(
      'Look up the order, start tracking',
      script(
        ['lib/retry.js', 'lib/http.js', 'lib/zones.js', 'lib/deadline.js'],
        `
// Shopify's fulfillments/create webhook has the fulfillment, not the customer or the promise date:
// read the order once through the Admin API.
const f = $('Webhook').first().json.body;
const shopify = makeCaller(this.helpers, { base: $env.SHOPIFY_ADMIN_BASE, headers: { 'X-Shopify-Access-Token': $env.SHOPIFY_ADMIN_TOKEN || '' } });
const res = await shopify.call('POST', '/graphql.json', { query: ${JSON.stringify(ORDER_QUERY)}, variables: { id: 'gid://shopify/Order/' + f.order_id } }, 'look up order ' + f.order_id);
if (res.body.errors?.length) throw new Error('Shopify: ' + res.body.errors.map((e) => e.message).join('; '));
const o = res.body.data?.order;
if (!o) throw new Error('order ' + f.order_id + ' not found');
const fid = 'gid://shopify/Fulfillment/' + f.id;
const index = o.fulfillments.findIndex((x) => x.id === fid);
if (index === -1) throw new Error('fulfillment ' + fid + ' is not on order ' + o.name);
const ful = o.fulfillments[index];
const a = o.shippingAddress;
const timezone = zoneFor(a);
const promised = o.promisedBy?.value || '';
// EasyPost sends tracker.updated only for trackers in this account: start one per package. Creating
// it again for the same tracking number returns the existing tracker, so a retry is harmless.
const easypost = makeCaller(this.helpers, { base: $env.EASYPOST_BASE, headers: $env.EASYPOST_API_KEY ? { Authorization: 'Basic ' + Buffer.from($env.EASYPOST_API_KEY + ':').toString('base64') } : {} });
const trackingCode = ful.trackingInfo[0]?.number ?? f.tracking_number;
await easypost.call('POST', '/v2/trackers', { tracker: { tracking_code: trackingCode, carrier: ful.trackingInfo[0]?.company ?? 'USPS' } }, 'start tracker ' + trackingCode);
return [{ json: { row: {
  package_id: fid,
  order_id: o.id,
  order_name: o.name,
  package_index: index + 1,
  package_count: o.fulfillments.length,
  customer_name: [o.customer?.firstName, o.customer?.lastName].filter(Boolean).join(' '),
  customer_email: o.email,
  ship_city: a.city,
  ship_state: a.provinceCode,
  ship_zip: a.zip,
  timezone,
  items: JSON.stringify(ful.fulfillmentLineItems.nodes.map((n) => ({ title: n.lineItem.title, quantity: n.quantity }))),
  // Numeric fulfillment line item ids, as a returns/request webhook names them.
  line_item_ids: ',' + ful.fulfillmentLineItems.nodes.map((n) => String(n.id).split('/').pop()).join(',') + ',',
  tracking_code: trackingCode,
  carrier: ful.trackingInfo[0]?.company ?? f.tracking_company,
  shipped_at: ful.createdAt,
  promised_by: promised,
  promised_ends_at: promised ? endOfDay(promised, timezone) : '',
} } }];`,
      ),
      [5, 0.6],
    ),
    // Only the order's own fields: tracking state is written by the tracker workflow alone, so a
    // fulfillment webhook that arrives late can't roll a package back.
    dtUpsert(
      'Save the package',
      'ret_packages',
      [['package_id', 'eq', '={{ $json.row.package_id }}']],
      Object.fromEntries(
        ['package_id', 'order_id', 'order_name', 'package_index', 'package_count', 'customer_name', 'customer_email', 'ship_city', 'ship_state', 'ship_zip', 'timezone', 'items', 'line_item_ids', 'tracking_code', 'carrier', 'shipped_at', 'promised_by', 'promised_ends_at'].map((c) => [c, `={{ $json.row.${c} }}`]),
      ),
      [6, 0.6],
    ),
    markDone([7, 0.6]),
    sticky(
      `## Fulfillment created
Shopify \`fulfillments/create\` → claim the delivery (\`X-Shopify-Webhook-Id\`) → read the order once (customer, address, promised date) and start an EasyPost tracker → one row per package. A split shipment is two fulfillments, so two packages with their own deadlines.`,
      [5, -1.3],
      640,
      150,
    ),
  ];
  return workflow(WF.fulfillment, nodes, [...w.edges, ['Accepted', 'Look up the order, start tracking'], ['Look up the order, start tracking', 'Save the package'], ['Save the package', 'Mark the delivery done']]);
}

// ------------------------------------------------------------------ 2. tracker update
function tracker() {
  const w = claimedWebhook('carrier-tracker', { eventIdPath: 'id' }, 'tracker');
  const CODE = "$('Webhook').first().json.body.result.tracking_code";
  const nodes = [
    ...w.nodes,
    dtGet('Package by tracking number', 'ret_packages', [['tracking_code', 'eq', `={{ ${CODE} }}`]], [5, 0.6]),
    dtGet('Package by return tracking', 'ret_packages', [['return_tracking', 'eq', `={{ ${CODE} }}`]], [6, 0.6], { executeOnce: true }),
    code(
      'Apply the event',
      script(
        ['lib/tracking.js'],
        `
// Runs again when the package isn't saved yet (the fulfillment webhook can arrive after the first
// scan), or when another update changed it between our read and write. Gives up after 8 rounds.
if ($runIndex > 7) throw new Error('package ' + $('Webhook').first().json.body.result?.tracking_code + ' still missing or changing after 8 reads');
const event = $('Webhook').first().json.body;
const rows = [...$('Package by tracking number').all(), ...$('Package by return tracking').all()].map((i) => i.json).filter((r) => r.id !== undefined);
if (!rows.length) return [{ json: { unknown: true, tracking_code: event.result?.tracking_code } }];
const pkg = rows[0];
const r = applyTrackerEvent(pkg, event);
// Only the fields this event changes, plus rev: the write succeeds only if rev is still what we read.
return [{ json: { row_id: pkg.id, rev: pkg.rev || '', write: { ...r.update, rev: event.id }, row: { ...pkg, ...r.update }, stale: r.stale, side: r.side, action: r.action, note: r.note } }];`,
      ),
      [7, 0.6],
    ),
    ifTrue('Package known yet?', '={{ !$json.unknown }}', [8, 0.6]),
    node('Not saved yet: wait 5 s', 'n8n-nodes-base.wait', 1.1, { resume: 'timeInterval', amount: 5, unit: 'seconds' }, [9, 2], { webhookId: uuid() }),
    ifTrue('Newer than what we have?', '={{ !$json.stale }}', [8.6, 0.6]),
    setJson('Fields to write', '={{ JSON.stringify($json.write) }}', [9, -0.2]),
    ifTrue('First write?', "={{ $('Apply the event').first().json.rev === '' }}", [10, -0.2]),
    node(
      'Save if still unwritten',
      'n8n-nodes-base.dataTable',
      1.1,
      { resource: 'row', operation: 'update', dataTableId: tableRef('ret_packages'), matchType: 'allConditions', filters: filters([['id', 'eq', "={{ $('Apply the event').first().json.row_id }}"], ['rev', 'isEmpty', '']]), columns: { mappingMode: 'autoMapInputData', value: {}, matchingColumns: [], schema: [] }, options: {} },
      [11, -0.7],
      { alwaysOutputData: true },
    ),
    node(
      'Save if unchanged since read',
      'n8n-nodes-base.dataTable',
      1.1,
      { resource: 'row', operation: 'update', dataTableId: tableRef('ret_packages'), matchType: 'allConditions', filters: filters([['id', 'eq', "={{ $('Apply the event').first().json.row_id }}"], ['rev', 'eq', "={{ $('Apply the event').first().json.rev }}"]]), columns: { mappingMode: 'autoMapInputData', value: {}, matchingColumns: [], schema: [] }, options: {} },
      [11, 0.3],
      { alwaysOutputData: true },
    ),
    ifTrue('Written?', '={{ $json.id !== undefined }}', [12, -0.2]),
    node('Changed underneath: read again', 'n8n-nodes-base.wait', 1.1, { resume: 'timeInterval', amount: 0.3, unit: 'seconds' }, [13, -1.2], { webhookId: uuid() }),
    ifTrue('Return label owed?', "={{ $('Apply the event').first().json.action === 'send_return_label' }}", [14, 0.6]),
    setJson('Label input', "={{ JSON.stringify({ package: $('Apply the event').first().json.row, execution_id: String($execution.id) }) }}", [15, 0]),
    callSub('Send return label', WF.label, [16, 0]),
    ifTrue('Return scanned?', "={{ $('Apply the event').first().json.action === 'return_accepted' }}", [17, 0.6]),
    code('On its way email', script(['lib/emails.js'], `return [{ json: returnAcceptedEmail({ pkg: $('Apply the event').first().json.row }) }];`), [18, 0]),
    sendTo('Email: return on its way', '={{ $json.to }}', [19, 0]),
    ifTrue('Back at the roastery?', "={{ $('Apply the event').first().json.action === 'return_received' }}", [20, 0.6]),
    code('Received email', script(['lib/emails.js'], `return [{ json: returnReceivedEmail({ pkg: $('Apply the event').first().json.row }) }];`), [21, 0]),
    sendTo('Email: return received', '={{ $json.to }}', [22, 0]),
    code('Staff email', script(['lib/emails.js'], `return [{ json: returnArrivedStaffEmail({ pkg: $('Apply the event').first().json.row }) }];`), [23, 0]),
    sendTo('Email the staff', '={{ $env.RETURNS_STAFF_TO }}', [24, 0]),
    markDone([25, 0.6], "={{ JSON.stringify({ action: $('Apply the event').first().json.action, stale: $('Apply the event').first().json.stale, note: $('Apply the event').first().json.note }) }}"),
    sticky(
      `## Tracker update
EasyPost \`tracker.updated\` → claim the event id → find the package (outbound or return label) → apply it only if its newest scan is newer than what is stored (retries and late deliveries change nothing). The write is compare-and-set on \`rev\`: if another update got there first, read again.

Delivered → **Send return label**. First return scan → email the customer. Return back at the roastery → email the customer and the staff.`,
      [7, -1.4],
      760,
      190,
    ),
  ];
  const edges = [
    ...w.edges,
    ['Accepted', 'Package by tracking number'],
    ['Package by tracking number', 'Package by return tracking'],
    ['Package by return tracking', 'Apply the event'],
    ['Apply the event', 'Package known yet?'],
    ['Package known yet?', 'Newer than what we have?', 0],
    ['Package known yet?', 'Not saved yet: wait 5 s', 1],
    ['Not saved yet: wait 5 s', 'Package by tracking number'],
    ['Newer than what we have?', 'Fields to write', 0],
    ['Newer than what we have?', 'Return label owed?', 1],
    ['Fields to write', 'First write?'],
    ['First write?', 'Save if still unwritten', 0],
    ['First write?', 'Save if unchanged since read', 1],
    ['Save if still unwritten', 'Written?'],
    ['Save if unchanged since read', 'Written?'],
    ['Written?', 'Return label owed?', 0],
    ['Written?', 'Changed underneath: read again', 1],
    ['Changed underneath: read again', 'Package by tracking number'],
    ['Return label owed?', 'Label input', 0],
    ['Return label owed?', 'Return scanned?', 1],
    ['Label input', 'Send return label'],
    ['Send return label', 'Return scanned?'],
    ['Return scanned?', 'On its way email', 0],
    ['Return scanned?', 'Back at the roastery?', 1],
    ['On its way email', 'Email: return on its way'],
    ['Email: return on its way', 'Back at the roastery?'],
    ['Back at the roastery?', 'Received email', 0],
    ['Back at the roastery?', 'Mark the delivery done', 1],
    ['Received email', 'Email: return received'],
    ['Email: return received', 'Staff email'],
    ['Staff email', 'Email the staff'],
    ['Email the staff', 'Mark the delivery done'],
  ];
  return workflow(WF.tracker, nodes, edges);
}

// ------------------------------------------------------------------ 3. send return label (sub)
function label() {
  const nodes = [
    trigger([0, 0]),
    setJson(
      'Claim input',
      "={{ JSON.stringify({ body: { package_id: $json.package.package_id }, headers: {}, webhook: '', execution_id: $json.execution_id, scope: 'label', key: { eventIdPath: 'package_id' } }) }}",
      [1, 0],
    ),
    callSub('Claim the label', WF.intake, [2, 0]),
    ifTrue('Already sent?', '={{ $json.duplicate }}', [3, 0]),
    node('Nothing to do', 'n8n-nodes-base.noOp', 1, {}, [4, -0.8]),
    code(
      'Deadline and label',
      script(
        ['lib/retry.js', 'lib/http.js', 'lib/deadline.js', 'lib/store.js'],
        `
const pkg = $('When called by another workflow').first().json.package;
const deadline = returnDeadline(pkg.delivered_at, pkg.timezone, { days: STORE.returnWindowDays });
// Read the order again: if a label failed on a bad address and someone fixed it in Shopify, the
// replay uses the corrected address.
const shopify = makeCaller(this.helpers, { base: $env.SHOPIFY_ADMIN_BASE, headers: { 'X-Shopify-Access-Token': $env.SHOPIFY_ADMIN_TOKEN || '' } });
const o = (await shopify.call('POST', '/graphql.json', { query: ${JSON.stringify(ORDER_QUERY)}, variables: { id: pkg.order_id } }, 'look up order ' + pkg.order_name)).body.data?.order;
if (!o) throw new Error('order ' + pkg.order_name + ' not found');
const a = o.shippingAddress;
const labels = makeCaller(this.helpers, { base: $env.EASYPOST_BASE, headers: $env.EASYPOST_API_KEY ? { Authorization: 'Basic ' + Buffer.from($env.EASYPOST_API_KEY + ':').toString('base64') } : {} });
// Keep the label API's own reason ("Address not found ...") in the error the dead letter stores.
const call = async (...args) => {
  try {
    return await labels.call(...args);
  } catch (e) {
    const why = e.details?.body?.error?.message;
    throw new Error(why ? e.message + ' (' + why + ')' : e.message);
  }
};
const shipment = (await call('POST', '/v2/shipments', { shipment: {
  // EasyPost's return convention: give the outbound addresses (store to customer) with is_return,
  // and the label is printed the other way round, from the customer to the store.
  is_return: true,
  reference: pkg.order_name + '/' + pkg.package_index,
  from_address: STORE.returnsAddress,
  to_address: { name: [a.firstName, a.lastName].join(' '), street1: a.address1, city: a.city, state: a.provinceCode, zip: a.zip, country: a.countryCode, email: o.email },
  parcel: { weight: 24 },
  options: { label_format: 'PDF' },
} }, 'create return shipment')).body;
const rate = shipment.rates.find((r) => r.carrier === STORE.labelService.carrier && r.service === STORE.labelService.service) ?? shipment.rates[0];
const bought = (await call('POST', '/v2/shipments/' + shipment.id + '/buy', { rate: { id: rate.id } }, 'buy return label')).body;
return [{ json: {
  package_id: pkg.package_id,
  deadline,
  label: { shipment_id: bought.id, tracking_code: bought.tracking_code, label_url: bought.postage_label.label_url },
  retries: shopify.retries + labels.retries,
} }];`,
      ),
      [4, 0.6],
    ),
    dtUpdate(
      'Save deadline and label',
      'ret_packages',
      [['package_id', 'eq', '={{ $json.package_id }}']],
      {
        deadline: '={{ $json.deadline.deadline }}',
        deadline_ends_at: '={{ $json.deadline.ends_at }}',
        label_url: '={{ $json.label.label_url }}',
        label_shipment_id: '={{ $json.label.shipment_id }}',
        return_tracking: '={{ $json.label.tracking_code }}',
      },
      [5, 0.6],
    ),
    code(
      'Label email',
      script(
        ['lib/emails.js'],
        `
const pkg = $('When called by another workflow').first().json.package;
const d = $('Deadline and label').first().json;
return [{ json: labelEmail({ pkg, deadline: d.deadline, label: d.label, items: JSON.parse(pkg.items || '[]') }) }];`,
      ),
      [6, 0.6],
    ),
    node(
      'Email the customer',
      'n8n-nodes-base.emailSend',
      2.1,
      { fromEmail: '={{ $env.RETURNS_FROM }}', toEmail: '={{ $json.to }}', subject: '={{ $json.subject }}', emailFormat: 'both', text: '={{ $json.text }}', html: '={{ $json.html }}', options: { appendAttribution: false } },
      [7, 0.6],
    ),
    dtUpdate(
      'Mark the label sent',
      'kit_keys',
      [['id', 'eq', "={{ $('Claim the label').first().json.claim_id }}"]],
      { status: 'done', result: "={{ JSON.stringify({ deadline: $('Deadline and label').first().json.deadline.deadline, tracking: $('Deadline and label').first().json.label.tracking_code }) }}" },
      [8, 0.6],
    ),
    sticky(
      `## Send return label
Claims \`label:<package>\` first, so a replay or a late duplicate can never send a second label.

Deadline: 7 calendar days after delivery in the customer's timezone, moved past a Sunday or USPS holiday (\`lib/deadline.js\`). Label: an EasyPost return shipment; its id is kept for refunding an unused label (by hand).`,
      [1, -1.5],
      720,
      190,
    ),
  ];
  const edges = [
    ['When called by another workflow', 'Claim input'],
    ['Claim input', 'Claim the label'],
    ['Claim the label', 'Already sent?'],
    ['Already sent?', 'Nothing to do', 0],
    ['Already sent?', 'Deadline and label', 1],
    ['Deadline and label', 'Save deadline and label'],
    ['Save deadline and label', 'Label email'],
    ['Label email', 'Email the customer'],
    ['Email the customer', 'Mark the label sent'],
  ];
  return workflow(WF.label, nodes, edges, SUB_SETTINGS);
}

// ------------------------------------------------------------------ 4. return requested
function request() {
  const w = claimedWebhook('shopify-return-request', { eventIdHeader: 'X-Shopify-Webhook-Id' }, 'return-request');
  const nodes = [
    ...w.nodes,
    code(
      'Which packages',
      `
// One item per returned line: Shopify's returns/request names fulfillment line items, and each
// package row keeps the ids of its own line items.
const r = $('Webhook').first().json.body;
const lines = [...new Set((r.return_line_items ?? []).map((l) => l.fulfillment_line_item?.id).filter(Boolean))];
if (!lines.length) throw new Error('return request ' + r.id + ' names no fulfillment line item');
return lines.map((id) => ({ json: { line_item_id: String(id), requested_at: r.created_at } }));`,
      [5, 0.6],
    ),
    dtGet('The package', 'ret_packages', [['line_item_ids', 'like', "={{ '%,' + $json.line_item_id + ',%' }}"]], [6, 0.6]),
    code(
      'Mark it requested',
      `
// Only return_requested_at: the return status itself is written by the tracker workflow alone.
const out = [];
$input.all().forEach((item, n) => {
  const p = item.json;
  if (p.id === undefined) throw new Error('no package holds fulfillment line item ' + $('Which packages').all()[n]?.json.line_item_id);
  out.push({ json: { id: p.id, return_requested_at: p.return_requested_at || $('Which packages').all()[n].json.requested_at } });
});
return out;`,
      [7, 0.6],
    ),
    dtUpdate('Save', 'ret_packages', [['id', 'eq', '={{ $json.id }}']], { return_requested_at: '={{ $json.return_requested_at }}' }, [8, 0.6]),
    markDone([9, 0.6]),
  ];
  return workflow(WF.request, nodes, [...w.edges, ['Accepted', 'Which packages'], ['Which packages', 'The package'], ['The package', 'Mark it requested'], ['Mark it requested', 'Save'], ['Save', 'Mark the delivery done']]);
}

// ------------------------------------------------------------------ 5. morning watch
function watch() {
  const nodes = [
    node('Every day at 07:00', 'n8n-nodes-base.scheduleTrigger', 1.2, { rule: { interval: [{ field: 'cronExpression', expression: '0 7 * * *' }] } }, [0, -0.5]),
    node(
      'POST /webhook/returns-watch',
      'n8n-nodes-base.webhook',
      2.1,
      { httpMethod: 'POST', path: 'returns-watch', authentication: 'headerAuth', responseMode: 'lastNode', options: {} },
      [0, 0.5],
      { webhookId: uuid() },
    ),
    dtGet('All packages', 'ret_packages', [], [1, 0], { executeOnce: true }),
    dtGet('Open dead letters', 'kit_dead_letters', [['status', 'eq', 'open']], [2, 0], { executeOnce: true }),
    code(
      'Who needs a person',
      script(
        ['lib/watch.js', 'lib/emails.js', 'lib/store.js'],
        `
// "now" is the real time, or the simulated time when the simulation calls the webhook.
let now = Date.now();
try {
  const b = $('POST /webhook/returns-watch').first().json.body;
  if (b?.now) now = Date.parse(b.now);
} catch {}
const rows = (name) => $(name).all().map((i) => i.json).filter((r) => r.id !== undefined);
const packages = rows('All packages');
// A failed label's dead letter holds the tracker event; its tracking number names the package.
const deadLetters = rows('Open dead letters').map((d) => {
  let code = '';
  let since = d.createdAt;
  try {
    const result = JSON.parse(d.payload || '{}').result ?? {};
    code = result.tracking_code ?? '';
    since = result.tracking_details?.at(-1)?.datetime ?? since;
  } catch {}
  const p = packages.find((x) => x.tracking_code === code);
  return { ...d, since, order: p?.order_name ?? '(unknown)', package_id: p?.package_id ?? '' };
});
const items = watchItems(packages, { now, since: new Date(now - 24 * 3600 * 1000).toISOString(), deadLetters });
const summary = watchSummary(packages, { now });
return [{ json: { now: new Date(now).toISOString(), items, summary, ...staffDigest(items, { now, timeZone: STORE.timezone, summary }) } }];`,
      ),
      [3, 0],
    ),
    node(
      'Email the staff',
      'n8n-nodes-base.emailSend',
      2.1,
      { fromEmail: '={{ $env.RETURNS_FROM }}', toEmail: '={{ $env.RETURNS_STAFF_TO }}', subject: '={{ $json.subject }}', emailFormat: 'both', text: '={{ $json.text }}', html: '={{ $json.html }}', options: { appendAttribution: false } },
      [4, 0],
    ),
    setJson('Heartbeat input', '={{ JSON.stringify({ workflow: $workflow.name }) }}', [5, 0]),
    callSub('Heartbeat', WF.heartbeat, [6, 0]),
    code('Done', `const w = $('Who needs a person').first().json;\nreturn [{ json: { now: w.now, subject: w.subject, summary: w.summary, items: w.items } }];`, [7, 0]),
    sticky(
      `## Morning watch
Every package that needs a person today, with what to do: no scan for 72 h, an exception, late against the promise, a requested return with no scan by its deadline, a return that stopped moving, a late return, a return that arrived, a label that failed.`,
      [1, -1.5],
      700,
      170,
    ),
  ];
  const edges = [
    ['Every day at 07:00', 'All packages'],
    ['POST /webhook/returns-watch', 'All packages'],
    ['All packages', 'Open dead letters'],
    ['Open dead letters', 'Who needs a person'],
    ['Who needs a person', 'Email the staff'],
    ['Email the staff', 'Heartbeat input'],
    ['Heartbeat input', 'Heartbeat'],
    ['Heartbeat', 'Done'],
  ];
  return workflow(WF.watch, nodes, edges);
}

// ------------------------------------------------------------------ write
const files = {
  'returns-fulfillment-created.json': fulfillment(),
  'returns-tracker-update.json': tracker(),
  'returns-send-return-label.json': label(),
  'returns-return-requested.json': request(),
  'returns-morning-watch.json': watch(),
};
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [f, wf] of Object.entries(files)) {
    const text = JSON.stringify(wf, null, 2) + '\n';
    if (/sk-ant-/.test(text)) throw new Error(`${f} contains something that looks like an API key`);
    fs.writeFileSync(path.join(root, 'workflows', f), text);
  }
  console.log(Object.entries(files).map(([f, w]) => `${f.padEnd(36)} ${w.nodes.filter((n) => !n.type.endsWith('stickyNote')).length} nodes`).join('\n'));
}
