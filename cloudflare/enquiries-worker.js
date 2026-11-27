import { validateEnquiry, minFillTimeMs } from '../src/lib/enquiry.js';

const MAX_BYTES = 24000;
const json = (body, status, headers) => Response.json(body, { status, headers });
const encode = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const metadata = record => ({ contentType: 'application/json', cacheControl: 'no-store' });
// The acknowledgement goes first so the internal notification can say whether it was sent.
const jobs = ['acknowledgement', 'notification', 'notion'];
// A job is finished once sent, or given up: the acknowledgement after one send (with one quick retry), Notion after repeated failures.
const finished = state => !state || state.status === 'sent' || state.status === 'failed';
// Overall status lets the scheduled retry skip finished records. Records made before a job existed have no entry for it and never run it.
const overall = record => jobs.every(job => finished(record[job])) ? 'sent' : 'pending';
const emailReady = env => Boolean(env.RESEND_API_KEY && env.MAIL_FROM);
const notionReady = env => Boolean(env.NOTION_TOKEN && env.NOTION_DATA_SOURCE_ID);
const ready = { notification: emailReady, acknowledgement: emailReady, notion: notionReady };
// Notion is a convenience copy, so it stops retrying after about a day instead of retrying forever.
const MAX_NOTION_ATTEMPTS = 30;
const options = (record, onlyIf) => ({ httpMetadata: metadata(record), customMetadata: { notification: overall(record) }, ...(onlyIf ? { onlyIf } : {}) });

/*
 * Acknowledgement sent to the client 30 seconds after they submit. Edit the wording here.
 * One send goes to the client with a Bcc to the studio inbox, so both copies are the same message
 * (same Message-ID) and replying all from the studio inbox continues the client's thread.
 * It repeats only the client's first name and (in the subject) a shortened company name, never other
 * submitted text, so the form can't easily be abused to send someone else arbitrary content.
 */
export const STUDIO_INBOX = 'hello@offthewall.studio';
export const ACKNOWLEDGEMENT_FROM = `"Studio Off The Wall" <${STUDIO_INBOX}>`;
// TODO: offthewall.studio has no Eleos case study page yet, so this points to the live Eleos site
// (the link the homepage project wall uses). Swap in the case study URL once that page exists.
export const ELEOS_CASE_STUDY_URL = 'https://www.eleos.la';
const ACK_RETRY_DELAY_MS = 1000;
// Resend holds the acknowledgement until this long after the enquiry arrives.
export const ACKNOWLEDGEMENT_DELAY_MS = 30 * 1000;
// A send time closer than this is pointless to schedule, so the email just goes straight away.
const MIN_SCHEDULE_AHEAD_MS = 5 * 1000;

export const acknowledgementMessageId = id => `<enquiry-${id}@offthewall.studio>`;

// First word of the full name, or "there" when it's missing or doesn't look like a name (e.g. "J." or "123").
export function greetingName(name) {
  const first = String(name || '').trim().split(/\s+/)[0] || '';
  if (!/^\p{L}[\p{L}\p{M}'’-]{0,29}$/u.test(first) || (first.match(/\p{L}/gu) || []).length < 2) return 'there';
  // "jane" becomes "Jane"; anything with capitals is kept as typed (e.g. "McKenzie").
  return first === first.toLowerCase() ? first[0].toUpperCase() + first.slice(1) : first;
}

// "[Company]: your project with Studio Off The Wall", from the "Company or brand name" field.
// The company's first letter is always capitalised ("acme" → "Acme", "@acme" → "@Acme"). Very long names are shortened,
// and a company field that's really a link falls back to the name version, so the subject can't be used to send links.
const SUBJECT_COMPANY_MAX = 60;
export function acknowledgementSubject(data) {
  let company = String(data.company || '').trim();
  if (/https?:\/\/|www\./i.test(company)) company = '';
  if (company) {
    if (company.length > SUBJECT_COMPANY_MAX) company = company.slice(0, SUBJECT_COMPANY_MAX - 1).trimEnd() + '…';
    company = company.replace(/\p{L}/u, letter => letter.toUpperCase());
    return `${company}: your project with Studio Off The Wall`;
  }
  const name = greetingName(data.name);
  // No usable company or first name: drop both rather than write "there × Studio Off The Wall".
  return name === 'there' ? 'Your project with Studio Off The Wall' : `${name} × Studio Off The Wall`;
}

// One source for both versions, so the plain text and HTML always say the same thing.
export function acknowledgementEmail(record, env, now = Date.now()) {
  const { data } = record;
  const sendAt = Date.parse(record.createdAt) + ACKNOWLEDGEMENT_DELAY_MS;
  const scheduledAt = sendAt - now > MIN_SCHEDULE_AHEAD_MS ? new Date(sendAt).toISOString() : null;
  const name = greetingName(data.name);
  const link = ELEOS_CASE_STUDY_URL.replace(/^https?:\/\//, '').replace(/\/$/, '');
  const intro = 'Thank you so much for reaching out, it’s lovely to hear from you! Your enquiry has landed safely with us, and you’ll hear back personally from one of our founders, Adhiraj or Swarnima, within one business day (IST).';
  const steps = [
    'We’ll look into your project to see if we’re the right fit.',
    'If we are, we’ll set up a 30-minute intro call to get to know you better.',
    'After the call, we’ll put together a tailored proposal and walk you through it.',
  ];
  const showcase = 'While you wait, here’s a recent project of ours that won Best UI, Best UX and Best Innovation at the CSS Design Awards:';
  const signOff = ['Speak soon,', 'Adhiraj & Swarnima', 'Studio Off The Wall'];
  const text = [
    `Hi ${name},`,
    intro,
    'From there, here’s how it usually goes:',
    steps.map((step, i) => `${i + 1}. ${step}`).join('\n'),
    `${showcase} ${link}`,
    signOff.join('\n'),
  ].join('\n\n');
  const html = [
    `<p>Hi ${encode(name)},</p>`,
    `<p>${encode(intro)}</p>`,
    `<p>${encode('From there, here’s how it usually goes:')}</p>`,
    `<ol>${steps.map(step => `<li>${encode(step)}</li>`).join('')}</ol>`,
    `<p>${encode(showcase)} <a href="${encode(ELEOS_CASE_STUDY_URL)}">${encode(link)}</a></p>`,
    `<p>${signOff.map(encode).join('<br>')}</p>`,
  ].join('\n');
  return {
    from: ACKNOWLEDGEMENT_FROM,
    to: [data.email],
    bcc: [STUDIO_INBOX],
    reply_to: STUDIO_INBOX,
    subject: acknowledgementSubject(data),
    headers: { 'Message-ID': acknowledgementMessageId(record.id) },
    ...(scheduledAt ? { scheduled_at: scheduledAt } : {}),
    text,
    html,
  };
}

// Times in the notification are shown in India time, e.g. "27 Nov 2026, 4:21 pm IST".
const istTime = iso => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(iso)).replace(/\s?(am|pm)$/i, ' $1') + ' IST';

/*
 * The enquirer's time zone, for the internal notification only (never shown to them or put in the acknowledgement).
 * Uses the browser's zone from the form; if that's missing or not a real zone, Cloudflare's location-based guess, marked estimated.
 */
const isTimeZone = zone => {
  if (typeof zone !== 'string' || zone.length > 64 || !/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(zone)) return false;
  try { new Intl.DateTimeFormat('en-GB', { timeZone: zone }); return true; } catch { return false; }
};

export function resolveTimezone(submitted, request) {
  if (isTimeZone(submitted)) return { zone: submitted, estimated: false };
  const fallback = request.cf?.timezone;
  if (isTimeZone(fallback)) return { zone: fallback, estimated: true };
  return { zone: null, estimated: true };
}

// e.g. "Fri 5:12 pm"
const clock = (zone, date) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(date).replace(/,/g, '').replace(/\s?(am|pm)$/i, ' $1');

// The "Time zone" row of the notification, e.g. "Europe/London (currently Fri 11:42 am, Fri 5:12 pm IST)".
export function timezoneValue(record, now = new Date()) {
  const tz = record.timezone;
  if (!tz) return null; // enquiries from before time zones were captured
  if (!tz.zone) return 'Unknown (couldn’t be detected)';
  return `${tz.zone}${tz.estimated ? ' (estimated)' : ''} (currently ${clock(tz.zone, now)}, ${clock('Asia/Kolkata', now)} IST)`;
}

function acknowledgementLine(record) {
  const ack = record.acknowledgement;
  if (!ack) return null;
  if (ack.status === 'sent') return { ok: true };
  return { ok: false, text: `ACKNOWLEDGEMENT NOT SENT to ${record.data.email}${ack.failedAt ? ` (failed at ${istTime(ack.failedAt)})` : ''}. Please reply to them manually.` };
}

// Notification fields in form order. Fields marked `legacy` only come from older versions of the form and are left out when empty.
const notificationFields = [
  ['name', 'Full name'],
  ['company', 'Company or brand'],
  ['email', 'Email'],
  ['website', 'Website or Instagram'],
  ['projectInfo', 'About the business and goals'],
  ['prompting_now', 'What’s prompting this now'],
  ['services', 'Services'],
  ['budget', 'Estimated budget'],
  ['launch_timeline', 'Launch timeline'],
  ['heard_about', 'Heard about us via'],
  ['referrer', 'Referred by'],
  ['launchDate', 'Launch timing (older form)', 'legacy'],
  ['referral', 'How they heard about us (older form)', 'legacy'],
];

// Simple two-column table using the site palette. Inline styles only, since email clients ignore <style> blocks.
const cell = 'padding:10px 0;border-top:1px solid #e8e8e8;vertical-align:top;';
function notificationTable(rows) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;max-width:640px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#141414">`
    + `<tr><td colspan="2" style="padding:0 0 12px;font-size:18px;font-weight:bold">New project enquiry</td></tr>`
    + rows.map(([label, value]) => `<tr><td style="${cell}padding-right:16px;width:180px;color:#777">${encode(label)}</td><td style="${cell}">${encode(value).replace(/\n/g, '<br>')}</td></tr>`).join('')
    + `</table>`;
}

function notificationEmail(record, env) {
  const { data } = record;
  const rows = notificationFields
    .filter(([key, , legacy]) => !legacy || data[key])
    .filter(([key]) => key !== 'referrer' || data.heard_about === 'Referral')
    .map(([key, label]) => {
      const value = Array.isArray(data[key]) ? data[key].join(', ') : data[key];
      return [label, value || '—'];
    });
  // Time zone sits with the contact details, straight after Email.
  const timezone = timezoneValue(record);
  if (timezone) rows.splice(rows.findIndex(([label]) => label === 'Email') + 1, 0, ['Time zone', timezone]);
  // Only a failed acknowledgement is called out, above the table, so the studio knows to reply manually.
  const ack = acknowledgementLine(record);
  const warning = ack && !ack.ok ? ack.text : '';
  const reference = record.acknowledgement ? `Acknowledgement Message-ID: ${acknowledgementMessageId(record.id)}` : '';
  return {
    from: `Studio Off The Wall <${env.MAIL_FROM}>`,
    to: [STUDIO_INBOX],
    reply_to: record.data.email,
    subject: `${warning ? '[Reply manually] ' : ''}New project enquiry from ${record.data.name}`,
    text: [warning, ...rows.map(([key, value]) => `${key}: ${value}`), reference].filter(Boolean).join('\n\n'),
    html: [
      warning ? `<p style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#e5252a"><strong>${encode(warning)}</strong></p>` : '',
      notificationTable(rows),
      reference ? `<p style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#777;margin-top:16px">${encode(reference)}</p>` : '',
    ].filter(Boolean).join(''),
  };
}

const messages = { notification: notificationEmail, acknowledgement: acknowledgementEmail };

async function sendEmail(env, record, job) {
  const message = messages[job](record, env);
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
      // Resend drops a repeat of the same key for 24 hours, so a retried submission can't send a second copy.
      'Idempotency-Key': job === 'notification' ? `enquiry/${record.id}` : `enquiry-${job}/${record.id}`,
    },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify(message),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error('Resend request failed'), { code: `RESEND_HTTP_${response.status}` });
  }
  const result = await response.json();
  if (typeof result.id !== 'string' || !result.id) throw Object.assign(new Error('Missing Resend message ID'), { code: 'RESEND_INVALID_RESPONSE' });
  return { provider: 'resend', messageId: result.id, ...(message.scheduled_at ? { scheduledFor: message.scheduled_at } : {}) };
}

/*
 * Notion: each enquiry becomes a row in the "Leads" database (NOTION_DATA_SOURCE_ID).
 * Form answers are mapped onto the database's own option names.
 */
const NOTION_VERSION = '2025-09-03';
const notionServices = {
  'Brand strategy & messaging': 'Brand strategy', 'Brand/visual identity': 'Brand identity', 'Brand identity': 'Brand identity',
  'Website design': 'Website design', 'Website development': 'Website development', 'Not sure yet': 'Not sure yet',
  // Older form options
  'Positioning & Messaging': 'Brand strategy', 'Visual Identity': 'Brand identity', 'Logo': 'Brand identity',
  'Web Design': 'Website design', 'Web Development': 'Website development',
};
const notionBudgets = ['Under $3000', '$3000-$6000', '$6000-$10000', '$10000-$15000', '$15000+'];
// "$3000 to $6000" and the older "$3,000 - $6,000" both become "$3000-$6000". Unmatched values (e.g. the old "$10,000+") are left blank.
const notionBudget = budget => {
  const value = budget.replace(/,/g, '').replace(/\s*(?:to|-)\s*/g, '-');
  return notionBudgets.includes(value) ? value : null;
};
const text = value => {
  const chunks = [];
  for (let i = 0; i < value.length && chunks.length < 100; i += 2000) chunks.push({ type: 'text', text: { content: value.slice(i, i + 2000) } });
  return { rich_text: chunks };
};

function notionProperties(record) {
  const { data } = record;
  const budget = notionBudget(data.budget);
  const services = [...new Set(data.services.map(service => notionServices[service]).filter(Boolean))];
  const notes = [
    data.launchDate && `Launch timing (older form): ${data.launchDate}`,
    data.referral && `How they heard about us (older form): ${data.referral}`,
    !budget && data.budget && `Budget: ${data.budget}`,
  ].filter(Boolean).join('\n');
  return {
    Lead: { title: [{ type: 'text', text: { content: (data.company || data.name).slice(0, 2000) } }] },
    Contact: text(data.name),
    Email: { email: data.email },
    Website: text(data.website),
    'Project details': text(data.projectInfo),
    'Prompting now': text(data.prompting_now || ''),
    Services: { multi_select: services.map(name => ({ name })) },
    ...(budget ? { Budget: { select: { name: budget } } } : {}),
    ...(data.launch_timeline ? { 'Launch timeline': { select: { name: data.launch_timeline } } } : {}),
    Source: { select: { name: data.heard_about || 'Website form' } },
    'Referred by': text(data.referrer || ''),
    Stage: { status: { name: 'New enquiry' } },
    'Enquiry date': { date: { start: record.createdAt } },
    'Enquiry ref': text(record.id),
    ...(notes ? { Notes: text(notes) } : {}),
  };
}

async function notionRequest(env, path, body) {
  const response = await fetch(`https://api.notion.com/v1${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, 'Notion-Version': NOTION_VERSION, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error('Notion request failed'), { code: `NOTION_HTTP_${response.status}` });
  }
  return response.json();
}

async function sendToNotion(env, record) {
  // A retry after a lost status write must not add a second row, so look for this enquiry first.
  try {
    const existing = await notionRequest(env, `/data_sources/${env.NOTION_DATA_SOURCE_ID}/query`, {
      filter: { property: 'Enquiry ref', rich_text: { equals: record.id } }, page_size: 1,
    });
    if (existing.results?.length) return { provider: 'notion', pageId: existing.results[0].id };
  } catch (error) {
    console.error(JSON.stringify({ message: 'Notion duplicate check failed; creating row anyway', id: record.id, code: error.code || 'NOTION_QUERY_FAILED' }));
  }
  const page = await notionRequest(env, '/pages', {
    parent: { type: 'data_source_id', data_source_id: env.NOTION_DATA_SOURCE_ID },
    properties: notionProperties(record),
  });
  if (typeof page.id !== 'string' || !page.id) throw Object.assign(new Error('Missing Notion page ID'), { code: 'NOTION_INVALID_RESPONSE' });
  return { provider: 'notion', pageId: page.id };
}

// The acknowledgement gets one quick retry; if that also fails it's marked failed and the notification
// tells the studio to reply manually (retrying later could cross with a manual reply).
async function sendAcknowledgement(env, record, job) {
  try {
    return await sendEmail(env, record, job);
  } catch {
    await new Promise(resolve => setTimeout(resolve, ACK_RETRY_DELAY_MS));
    return sendEmail(env, record, job);
  }
}

const senders = { notification: sendEmail, acknowledgement: sendAcknowledgement, notion: sendToNotion };

async function deliver(env, key, job) {
  if (!ready[job](env)) return;
  const object = await env.ENQUIRIES.get(key);
  if (!object) return;
  const record = await object.json();
  const state = record[job];
  const now = Date.now();
  if (!state || finished(state) || (state.nextAttemptAt || 0) > now) return;
  // The notification reports the acknowledgement's outcome, so it waits until that's settled.
  if (job === 'notification' && !finished(record.acknowledgement)) return;
  if (state.status === 'sending' && state.leaseUntil > now) return;
  record[job] = { ...state, status: 'sending', leaseUntil: now + 300000 };
  const lease = await env.ENQUIRIES.put(key, JSON.stringify(record), options(record, { etagMatches: object.etag }));
  if (!lease) return;
  try {
    const result = await senders[job](env, record, job, now);
    record[job] = { status: 'sent', sentAt: new Date().toISOString(), ...result };
  } catch (error) {
    const attempts = (state.attempts || 0) + 1;
    const gaveUp = job === 'acknowledgement' || (job === 'notion' && attempts >= MAX_NOTION_ATTEMPTS);
    record[job] = gaveUp
      ? { status: 'failed', attempts, failedAt: new Date().toISOString(), code: error.code || 'SEND_FAILED' }
      : { status: 'pending', attempts, nextAttemptAt: now + Math.min(3600000, 60000 * 2 ** Math.min(attempts, 6)) };
    console.error(JSON.stringify({ message: gaveUp ? `Enquiry ${job} failed; giving up` : `Enquiry ${job} failed; queued for retry`, id: record.id, code: error.code || 'SEND_FAILED' }));
  }
  await env.ENQUIRIES.put(key, JSON.stringify(record), options(record, { etagMatches: lease.etag }));
}

// Sends the client acknowledgement, then the studio notification, then the Notion row, each with its own lease.
// A failure in one never blocks the others, and none of them can affect the visitor's submission response.
async function notify(env, key) {
  for (const job of jobs) await deliver(env, key, job);
}

async function readBody(request) {
  if (Number(request.headers.get('Content-Length')) > MAX_BYTES) throw new Error('TOO_LARGE');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('BAD_JSON');
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) { await reader.cancel(); throw new Error('TOO_LARGE'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder().decode(bytes));
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim());
    const headers = new Headers({ 'Cache-Control': 'no-store', 'Vary': 'Origin', 'X-Content-Type-Options': 'nosniff' });
    if (!origin || !allowed.includes(origin)) return json({ error: 'This website is not allowed to submit this form.' }, 403, headers);
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type');
    if (new URL(request.url).pathname !== '/submit') return json({ error: 'Not found.' }, 404, headers);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, headers);
    if (!request.headers.get('Content-Type')?.startsWith('application/json')) return json({ error: 'Please submit JSON.' }, 415, headers);
    try {
      const rate = await env.RATE_LIMITER.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' });
      if (!rate.success) { headers.set('Retry-After', '60'); return json({ error: 'Too many attempts. Please wait a minute and try again.' }, 429, headers); }
      let input;
      try { input = await readBody(request); }
      catch (error) { return json({ error: error.message === 'TOO_LARGE' ? 'Please shorten your project details.' : 'Invalid form data.' }, error.message === 'TOO_LARGE' ? 413 : 400, headers); }
      if (!input || typeof input !== 'object' || Array.isArray(input)) return json({ error: 'Invalid form data.' }, 400, headers);
      if (input.companyWebsite) return json({ error: 'Unable to submit. Please email hello@offthewall.studio.' }, 422, headers);
      // Time trap: humans cannot complete this form in a few seconds. Older pages that omit the field are still accepted.
      if (input.fillTimeMs !== undefined && !(Number.isFinite(input.fillTimeMs) && input.fillTimeMs >= minFillTimeMs)) return json({ error: 'That was quick! Please check your details and try again.' }, 422, headers);
      const validated = validateEnquiry(input);
      if (!validated.valid) return json({ error: 'Please check the highlighted fields.', errors: validated.errors }, 422, headers);
      if (!/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(input.submissionId || '')) return json({ error: 'Please refresh the page and try again.' }, 422, headers);
      const id = input.submissionId;
      const key = `submissions/${id}.json`;
      const record = { id, createdAt: new Date().toISOString(), data: validated.data, timezone: resolveTimezone(input.timezone, request), notification: { status: 'pending' }, acknowledgement: { status: 'pending' }, ...(notionReady(env) ? { notion: { status: 'pending' } } : {}) };
      const saved = await env.ENQUIRIES.put(key, JSON.stringify(record), options(record, new Headers({ 'If-None-Match': '*' })));
      // A repeated request acknowledges the original receipt without changing its contents.
      ctx.waitUntil(notify(env, key).catch(() => console.error(JSON.stringify({ message: 'Notification retry required', id }))));
      return json({ ok: true, id }, saved ? 201 : 200, headers);
    } catch {
      console.error(JSON.stringify({ message: 'Enquiry storage request failed' }));
      return json({ error: 'We could not save your enquiry. Please try again or email hello@offthewall.studio.' }, 503, headers);
    }
  },
  async scheduled(event, env) {
    if (!emailReady(env) && !notionReady(env)) return;
    let cursor;
    do {
      const page = await env.ENQUIRIES.list({ prefix: 'submissions/', limit: 100, cursor, include: ['customMetadata'] });
      for (const object of page.objects) {
        if (object.customMetadata?.notification !== 'sent') await notify(env, object.key);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  },
};
