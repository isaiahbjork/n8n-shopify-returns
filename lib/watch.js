// The daily staff watch: every package that needs a person today, and what to do about it.
//
// Rules (hours are real hours since the event, compared with `now`):
//   - no carrier scan for 72 hours while in transit (or never handed over after 72 hours)
//   - a delivery exception (failure, returned to sender), until the parcel is delivered
//   - not delivered by the end of the promised date
//   - a return the customer requested, the deadline passed, and no carrier scan yet: staff review
//     (every delivered package gets a label; most are never used and need nothing)
//   - a return that got its first scan and then nothing for 72 hours
//   - a return accepted after its deadline
//   - a return that reached the roastery since the last watch: refund it
//   - a return label that couldn't be created (an open dead letter)
//
// Self-contained: inlined into Code nodes by build-workflows.mjs and imported by the tests.

const H = 3600 * 1000;

// "Wed, Dec 16, 7:12 AM" in the customer's timezone; a bare date stays a date ("Mon, Dec 21").
export function human(value, timeZone = 'America/Phoenix') {
  if (!value) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-').map(Number);
    return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(Date.UTC(y, m - 1, d)));
  }
  return new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(value));
}

export function watchItems(packages, { now, since = null, deadLetters = [] } = {}) {
  const t = typeof now === 'number' ? now : Date.parse(now);
  const items = [];
  const add = (p, kind, since_at, action, detail = '') =>
    items.push({ order: p.package_count > 1 ? `${p.order_name} box ${p.package_index}/${p.package_count}` : p.order_name, package_id: p.package_id, customer: p.customer_name, kind, since: since_at, action, detail });
  for (const p of packages) {
    const lastScan = p.last_scan_at ? Date.parse(p.last_scan_at) : null;
    const shipped = Date.parse(p.shipped_at);
    if (!p.delivered_at) {
      if (['in_transit', 'out_for_delivery'].includes(p.status) && lastScan && t - lastScan > 72 * H) {
        add(p, 'stuck', new Date(lastScan + 72 * H).toISOString(), 'Open a trace with the carrier and tell the customer; reship if it is still missing tomorrow.', `Last scan ${human(p.last_scan_at, p.timezone)}: ${p.last_message}`);
      } else if ((p.status === 'pre_transit' || !p.status) && t - shipped > 72 * H) {
        add(p, 'not_handed_over', new Date(shipped + 72 * H).toISOString(), 'The label was printed but the carrier never scanned it. Check the shelf.', '');
      }
      // An exception stays on the list until the parcel is delivered, even if the next scan already
      // says "in transit": someone should check it got sorted out.
      if (p.exception_at && !p.delivered_at) {
        add(p, 'exception', p.exception_at, 'Call the customer to confirm the address, then ask the carrier to redeliver.', p.last_message);
      }
      if (p.promised_by && t > Date.parse(p.promised_ends_at || p.promised_by)) {
        add(p, 'late', p.promised_ends_at || p.promised_by, `Promised by ${human(p.promised_by)}. Email the customer with the new estimate${p.est_delivery_date ? ` (${human(String(p.est_delivery_date).slice(0, 10))})` : ''}.`, p.last_message);
      }
    }
    if (p.return_requested_at && !p.return_accepted_at && p.deadline_ends_at && t > Date.parse(p.deadline_ends_at)) {
      add(p, 'return_overdue', p.deadline_ends_at, 'The customer asked to return it, but the window closed with no carrier scan. Ask if it was sent; close or extend the return.', `Deadline was ${human(p.deadline)}`);
    }
    if (p.return_accepted_at && !p.returned_at && p.return_last_event_at && t - Date.parse(p.return_last_event_at) > 72 * H) {
      add(p, 'return_stuck', new Date(Date.parse(p.return_last_event_at) + 72 * H).toISOString(), 'The return was scanned but has not moved for 3 days. Open a trace with USPS.', `Last return scan ${human(p.return_last_event_at, p.timezone)}`);
    }
    if (p.return_status === 'accepted_late' || p.return_status === 'received_late') {
      add(p, 'late_return', p.return_accepted_at, 'Accepted after the deadline. Decide: refund as a courtesy, or store credit per policy.', `Deadline ${human(p.deadline)}; first carrier scan ${human(p.return_accepted_at, p.timezone)}`);
    }
    if (p.returned_at && (!since || Date.parse(p.returned_at) > Date.parse(since))) {
      add(p, 'returned', p.returned_at, 'Back at the roastery: inspect it and refund in Shopify.', '');
    }
  }
  for (const d of deadLetters) {
    const label = d.node === 'Send return label';
    items.push({
      order: d.order ?? '',
      package_id: d.package_id ?? '',
      customer: '',
      kind: label ? 'label_failed' : 'failed_run',
      since: d.since ?? d.createdAt,
      action: label ? 'The return label could not be created. Fix the address in Shopify, then replay the dead letter.' : `${d.workflow} failed after its retries. Open the dead letter; replay it once the cause is fixed.`,
      detail: d.error,
    });
  }
  const order = ['exception', 'stuck', 'not_handed_over', 'late', 'label_failed', 'failed_run', 'return_overdue', 'return_stuck', 'late_return', 'returned'];
  return items.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || String(a.order).localeCompare(String(b.order)));
}

// Counts for the digest's first line.
export function watchSummary(packages, { now }) {
  const t = typeof now === 'number' ? now : Date.parse(now);
  const open = (p) => p.deadline_ends_at && t <= Date.parse(p.deadline_ends_at);
  return {
    packages: packages.length,
    in_transit: packages.filter((p) => !p.delivered_at).length,
    delivered: packages.filter((p) => p.delivered_at).length,
    windows_open: packages.filter((p) => p.label_url && open(p)).length,
    returns_in_progress: packages.filter((p) => (p.return_requested_at || p.return_accepted_at) && !p.returned_at).length,
  };
}
