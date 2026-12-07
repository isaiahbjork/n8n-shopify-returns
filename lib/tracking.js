// Carrier tracker events (EasyPost's `tracker.updated` shape) applied to one package row.
//
// Every event carries the tracker's full history, so the newest scan in it is what counts. Events
// arrive twice and out of order; one whose newest scan is not newer than what the package already
// has is stale and changes nothing. A return label's tracker drives the return side of the same row.
//
// Self-contained: inlined into Code nodes by build-workflows.mjs and imported by the tests.

const OUTBOUND = ['pre_transit', 'in_transit', 'out_for_delivery', 'delivered', 'available_for_pickup', 'return_to_sender', 'failure', 'error', 'cancelled', 'unknown'];

export function newestScan(tracker) {
  const details = [...(tracker?.tracking_details ?? [])].filter((d) => d?.datetime);
  if (!details.length) return null;
  return details.sort((a, b) => Date.parse(a.datetime) - Date.parse(b.datetime)).at(-1);
}

// pkg: the ret_packages row. event: { id, description, result: tracker }.
// Returns { stale, side, update, action, note }. action is one of:
//   'send_return_label'  the outbound parcel was just delivered
//   'return_accepted'    the customer's return got its first carrier scan
//   'return_received'    the return reached the roastery
//   null                 nothing beyond recording the scan
export function applyTrackerEvent(pkg, event) {
  const tracker = event?.result;
  if (!tracker?.tracking_code) throw new Error('tracker event without result.tracking_code');
  const side = tracker.tracking_code === pkg.return_tracking ? 'return' : tracker.tracking_code === pkg.tracking_code ? 'outbound' : null;
  if (!side) throw new Error(`tracking code ${tracker.tracking_code} belongs to neither side of package ${pkg.package_id}`);
  const scan = newestScan(tracker);
  if (!scan) return { stale: true, side, update: {}, action: null, note: 'no scans yet' };
  const lastField = side === 'outbound' ? 'last_event_at' : 'return_last_event_at';
  const last = pkg[lastField] ? Date.parse(pkg[lastField]) : -Infinity;
  // Delivered but no label yet (the label step failed and this is its replay): try the label again.
  // The label step claims its own key, so this can never send a second label.
  const labelOwed = side === 'outbound' && pkg.delivered_at && !pkg.label_url;
  if (Date.parse(scan.datetime) <= last) {
    return { stale: true, side, update: {}, action: labelOwed ? 'send_return_label' : null, note: `older than ${pkg[lastField]}` };
  }
  const status = OUTBOUND.includes(tracker.status) ? tracker.status : 'unknown';
  if (side === 'outbound') {
    const update = { status, [lastField]: scan.datetime, last_scan_at: scan.datetime, last_message: scan.message ?? '' };
    if (tracker.est_delivery_date) update.est_delivery_date = tracker.est_delivery_date;
    let action = labelOwed ? 'send_return_label' : null;
    if (status === 'delivered' && !pkg.delivered_at) update.delivered_at = scan.datetime;
    if (status === 'delivered' && !pkg.label_url) action = 'send_return_label';
    if (status === 'failure' || status === 'return_to_sender' || status === 'error') update.exception_at = pkg.exception_at || scan.datetime;
    return { stale: false, side, update, action, note: `${status}: ${scan.message ?? ''}`.trim() };
  }
  // Return side. return_status is written only when it changes, so this can't undo another writer.
  const update = { [lastField]: scan.datetime };
  let action = null;
  const firstScan = !pkg.return_accepted_at && ['in_transit', 'out_for_delivery', 'delivered'].includes(status);
  if (firstScan) {
    update.return_accepted_at = scan.datetime;
    const late = pkg.deadline_ends_at && Date.parse(scan.datetime) > Date.parse(pkg.deadline_ends_at);
    update.return_status = late ? 'accepted_late' : 'accepted';
    action = 'return_accepted';
  }
  if (status === 'delivered' && !pkg.returned_at) {
    update.returned_at = scan.datetime;
    update.return_status = (update.return_status || pkg.return_status) === 'accepted_late' ? 'received_late' : 'received';
    if (update.return_status === pkg.return_status) delete update.return_status;
    action = 'return_received';
  }
  return { stale: false, side, update, action, note: `return ${status}: ${scan.message ?? ''}`.trim() };
}
