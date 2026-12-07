// The three emails: the customer's return label, "we've got your return", and the staff digest.
//
// Plain inline-styled HTML that survives email clients, in Hearthwood's colours (paper #F1EEE8,
// ink #1B1A17, ember #AD4524), with a plain-text part. Self-contained: inlined by
// build-workflows.mjs and imported by the tests.

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const INK = '#1B1A17';
const PAPER = '#F1EEE8';
const EMBER = '#AD4524';
const SOFT = '#6b665d';
const SERIF = "Besley,'Iowan Old Style',Georgia,serif";
const SANS = "Archivo,-apple-system,'Segoe UI',Helvetica,Arial,sans-serif";

function frame(inner, footer = 'Hearthwood Coffee · roasted in Phoenix, Arizona') {
  return `<div style="background:${PAPER};padding:28px 0;font-family:${SANS};color:${INK}">
<div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e2ddd2;border-radius:6px;overflow:hidden">
<div style="padding:22px 28px;border-bottom:1px solid #e2ddd2;font-family:${SERIF};font-size:20px;letter-spacing:.01em">Hearthwood <span style="color:${EMBER}">Coffee</span></div>
<div style="padding:26px 28px 30px;font-size:15px;line-height:1.55">${inner}</div>
</div>
<p style="max-width:560px;margin:14px auto 0;color:${SOFT};font-size:12px;text-align:center">${esc(footer)}</p>
</div>`;
}

const longDate = (iso, timeZone) =>
  new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(iso));

export function labelEmail({ pkg, deadline, label, items = [] }) {
  const first = String(pkg.customer_name ?? '').split(' ')[0] || 'there';
  const delivered = longDate(pkg.delivered_at, pkg.timezone);
  const what = items.length ? items.map((i) => `${i.quantity > 1 ? i.quantity + ' × ' : ''}${i.title}`).join(', ') : 'your order';
  const subject = `Return label for order ${pkg.order_name}: send it back by ${deadline.deadline_label}`;
  const steps = [
    'Put the items back in their bags or box, with anything that came with them.',
    'Tape the label to the outside of the parcel, over any old labels.',
    `Drop it at any post office or USPS blue box by the end of ${deadline.deadline_label}.`,
  ];
  const html = frame(`
<p style="margin:0 0 14px">Hi ${esc(first)},</p>
<p style="margin:0 0 14px">${esc(what)} arrived on ${esc(delivered)}${pkg.package_count > 1 ? ` (package ${esc(pkg.package_index)} of ${esc(pkg.package_count)})` : ''}. If anything isn't right, here is a prepaid return label.</p>
<div style="margin:20px 0;padding:16px 18px;background:${PAPER};border-left:3px solid ${EMBER}">
<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:${SOFT}">Return by</div>
<div style="font-family:${SERIF};font-size:24px;margin-top:2px">${esc(deadline.deadline_label)}</div>
<div style="font-size:13px;color:${SOFT};margin-top:2px">Order ${esc(pkg.order_name)} · USPS tracking ${esc(label.tracking_code)}</div>
</div>
<p style="margin:0 0 18px"><a href="${esc(label.label_url)}" style="display:inline-block;background:${INK};color:#fff;text-decoration:none;padding:11px 18px;border-radius:4px;font-weight:600">Print the return label</a></p>
<ol style="margin:0 0 18px;padding-left:20px">${steps.map((s) => `<li style="margin:0 0 6px">${esc(s)}</li>`).join('')}</ol>
<p style="margin:0;color:${SOFT}">No need to contact us. We'll email you when the carrier scans it, and refund you once it's back at the roastery.</p>`);
  const text = [
    `Hi ${first},`,
    '',
    `${what} arrived on ${delivered}. If anything isn't right, here is a prepaid return label.`,
    '',
    `Return by: ${deadline.deadline_label}`,
    `Order ${pkg.order_name} · USPS tracking ${label.tracking_code}`,
    `Label: ${label.label_url}`,
    '',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    '',
    "No need to contact us. We'll email you when the carrier scans it, and refund you once it's back at the roastery.",
  ].join('\n');
  return { to: pkg.customer_email, subject, html, text };
}

export function returnAcceptedEmail({ pkg }) {
  const first = String(pkg.customer_name ?? '').split(' ')[0] || 'there';
  const when = longDate(pkg.return_accepted_at, pkg.timezone);
  const subject = `Your return for order ${pkg.order_name} is on its way`;
  const html = frame(`
<p style="margin:0 0 14px">Hi ${esc(first)},</p>
<p style="margin:0 0 14px">USPS scanned your return for order ${esc(pkg.order_name)} on ${esc(when)}. We'll refund you once it reaches the roastery.</p>
<p style="margin:0;color:${SOFT}">Tracking ${esc(pkg.return_tracking)}</p>`);
  const text = `Hi ${first},\n\nUSPS scanned your return for order ${pkg.order_name} on ${when}. We'll refund you once it reaches the roastery.\n\nTracking ${pkg.return_tracking}\n`;
  return { to: pkg.customer_email, subject, html, text };
}

// For staff, the moment a return reaches the roastery (the morning watch lists it again).
export function returnArrivedStaffEmail({ pkg }) {
  const subject = `[Returns] ${pkg.order_name} is back at the roastery: inspect and refund`;
  const late = pkg.return_status === 'received_late';
  const html = frame(`
<p style="margin:0 0 6px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:${SOFT}">Return arrived</p>
<h2 style="margin:0 0 12px;font-family:${SERIF};font-weight:500;font-size:22px">${esc(pkg.order_name)} · ${esc(pkg.customer_name)}</h2>
<p style="margin:0 0 10px">${esc(JSON.parse(pkg.items || '[]').map((i) => `${i.quantity > 1 ? i.quantity + ' × ' : ''}${i.title}`).join(', ') || 'Items')}</p>
<p style="margin:0">${late ? `<b style="color:${EMBER}">First scanned after the ${esc(pkg.deadline)} deadline.</b> Refund as a courtesy or offer store credit.` : 'Returned on time. Inspect it and refund in Shopify.'}</p>`, 'Sent by n8n when USPS delivered the return.');
  const text = `${subject}\n${late ? 'First scanned after the deadline.' : 'Returned on time.'}\n`;
  return { subject, html, text };
}

export function returnReceivedEmail({ pkg }) {
  const first = String(pkg.customer_name ?? '').split(' ')[0] || 'there';
  const subject = `We've got your return for order ${pkg.order_name}`;
  const html = frame(`
<p style="margin:0 0 14px">Hi ${esc(first)},</p>
<p style="margin:0 0 14px">Your return for order ${esc(pkg.order_name)} reached the roastery today. We'll check it and send your refund to the original payment method within two business days.</p>
<p style="margin:0;color:${SOFT}">Nothing else to do on your side.</p>`);
  const text = `Hi ${first},\n\nYour return for order ${pkg.order_name} reached the roastery today. We'll check it and send your refund to the original payment method within two business days.\n\nNothing else to do on your side.\n`;
  return { to: pkg.customer_email, subject, html, text };
}

const KIND_LABEL = {
  exception: 'Delivery exception',
  stuck: 'No scan for 72 hours',
  not_handed_over: 'Never handed to the carrier',
  late: 'Late against the promised date',
  label_failed: 'Return label failed',
  return_overdue: 'Return window closed, no scan',
  late_return: 'Return accepted after the deadline',
  return_stuck: 'Return not moving',
  failed_run: 'A webhook run failed',
  returned: 'Return arrived',
};

export function staffDigest(items, { now, timeZone = 'America/Phoenix', summary = null }) {
  const day = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(now));
  const subject = items.length
    ? `[Orders] ${day}: ${items.length} package${items.length === 1 ? '' : 's'} need${items.length === 1 ? 's' : ''} a person`
    : `[Orders] ${day}: nothing needs a person`;
  const rows = items
    .map(
      (i) => `<tr>
<td style="padding:9px 10px 9px 0;border-top:1px solid #e2ddd2;vertical-align:top;white-space:nowrap;font-weight:600">${esc(i.order)}</td>
<td style="padding:9px 10px 9px 0;border-top:1px solid #e2ddd2;vertical-align:top;color:${i.kind === 'returned' ? '#56653F' : EMBER};white-space:nowrap">${esc(KIND_LABEL[i.kind] ?? i.kind)}</td>
<td style="padding:9px 0;border-top:1px solid #e2ddd2;vertical-align:top">${esc(i.action)}${i.detail ? `<div style="color:${SOFT};font-size:12.5px;margin-top:2px">${esc(i.detail)}</div>` : ''}</td>
</tr>`,
    )
    .join('');
  const html = frame(
    `<p style="margin:0 0 4px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:${SOFT}">Morning order watch · ${esc(day)}</p>
<h2 style="margin:0 0 14px;font-family:${SERIF};font-weight:500;font-size:22px">${items.length ? `${items.length} package${items.length === 1 ? '' : 's'} need${items.length === 1 ? 's' : ''} a person` : 'Nothing needs a person today'}</h2>
${summary ? `<p style="margin:0 0 14px;color:${SOFT};font-size:13px">${summary.in_transit} in transit · ${summary.delivered} delivered · ${summary.windows_open} return windows open · ${summary.returns_in_progress} returns on their way</p>` : ''}
${items.length ? `<table style="border-collapse:collapse;width:100%;font-size:14px">${rows}</table>` : ''}`,
    'Sent by the order watch in n8n. Each line says what to do; nothing here has been done for you.',
  );
  const text = [subject, '', ...items.map((i) => `${i.order}  ${KIND_LABEL[i.kind] ?? i.kind}: ${i.action}${i.detail ? ` (${i.detail})` : ''}`)].join('\n');
  return { subject, html, text };
}
