import { validateEnquiry, minFillTimeMs } from '../src/lib/enquiry.js';

const MAX_BYTES = 24000;
const json = (body, status, headers) => Response.json(body, { status, headers });
const encode = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const metadata = record => ({ contentType: 'application/json', cacheControl: 'no-store' });
const jobs = ['notification', 'acknowledgement'];
// Overall status lets the scheduled retry skip finished records. Records without an acknowledgement job (made before it existed) are never acknowledged.
const overall = record => jobs.every(job => !record[job] || record[job].status === 'sent') ? 'sent' : 'pending';
const options = (record, onlyIf) => ({ httpMetadata: metadata(record), customMetadata: { notification: overall(record) }, ...(onlyIf ? { onlyIf } : {}) });

/*
 * Acknowledgement sent to the client, 3 minutes after the enquiry arrives. Edit the wording here.
 * It repeats only the client's first name, never other submitted text,
 * so the form can't be abused to send someone else arbitrary content.
 */
export const ACKNOWLEDGEMENT_DELAY_MS = 3 * 60 * 1000;
const caseStudyUrl = 'https://www.eleos.la';

function acknowledgementEmail(data) {
  const firstName = data.name.split(' ')[0];
  const steps = [
    'We’ll look into your project to see if we’re the right fit.',
    'If we are, we’ll set up a 30-minute intro call to get to know you better.',
    'After the call, we’ll put together a tailored proposal and walk you through it.',
  ];
  const intro = 'Thanks for getting in touch with Studio Off The Wall. Your enquiry has landed safely with us, and you’ll hear back personally from one of our founders, Adhiraj or Swarnima, within one business day (IST).';
  const showcase = 'While you wait, here’s a recent project of ours that won Best UI, Best UX and Best Innovation at the CSS Design Awards:';
  const text = `Hi ${firstName},

${intro}

From there, here’s how it usually goes:

${steps.map((step, i) => `${i + 1}. ${step}`).join('\n')}

${showcase} www.eleos.la

Speak soon,
Adhiraj & Swarnima
Studio Off The Wall`;
  const html = `<p>Hi ${encode(firstName)},</p>
<p>${intro}</p>
<p>From there, here’s how it usually goes:</p>
<ol>${steps.map(step => `<li>${step}</li>`).join('')}</ol>
<p>${showcase} <a href="${caseStudyUrl}">www.eleos.la</a></p>
<p>Speak soon,<br>Adhiraj &amp; Swarnima<br>Studio Off The Wall</p>`;
  return { to: [data.email], reply_to: 'hello@offthewall.studio', subject: 'We’ve received your enquiry', text, html };
}

// Notification fields in form order. Fields marked `legacy` only come from older versions of the form and are left out when empty.
const notificationFields = [
  ['name', 'Full name'],
  ['company', 'Company or brand'],
  ['email', 'Email'],
  ['enquiring_for', 'Enquiring for'],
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

function notificationEmail(record) {
  const { data } = record;
  const fields = notificationFields
    .filter(([key, , legacy]) => !legacy || data[key])
    .filter(([key]) => key !== 'referrer' || data.heard_about === 'Referral')
    .map(([key, label]) => {
      const value = Array.isArray(data[key]) ? data[key].join(', ') : data[key];
      return [label, value || '—'];
    });
  const rows = [ ['Reference', record.id], ['Received (UTC)', record.createdAt], ...fields ];
  return {
    to: ['hello@offthewall.studio'],
    reply_to: record.data.email,
    subject: `New project enquiry from ${record.data.name}`,
    text: rows.map(([key, value]) => `${key}: ${value}`).join('\n\n'),
    html: `<h1>New project enquiry</h1>${rows.map(([key, value]) => `<p><strong>${encode(key)}</strong><br>${encode(value).replace(/\n/g, '<br>')}</p>`).join('')}`,
  };
}

// Resend holds the acknowledgement until 3 minutes after receipt. A retry after that time sends it straight away.
function scheduledAcknowledgement(record, now) {
  const sendAt = Date.parse(record.createdAt) + ACKNOWLEDGEMENT_DELAY_MS;
  return { ...acknowledgementEmail(record.data), ...(sendAt - now > 30000 ? { scheduled_at: new Date(sendAt).toISOString() } : {}) };
}

const messages = { notification: notificationEmail, acknowledgement: scheduledAcknowledgement };

async function deliver(env, key, job) {
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) return;
  const object = await env.ENQUIRIES.get(key);
  if (!object) return;
  const record = await object.json();
  const state = record[job];
  const now = Date.now();
  if (!state || state.status === 'sent' || (state.nextAttemptAt || 0) > now) return;
  if (state.status === 'sending' && state.leaseUntil > now) return;
  record[job] = { ...state, status: 'sending', leaseUntil: now + 300000 };
  const lease = await env.ENQUIRIES.put(key, JSON.stringify(record), options(record, { etagMatches: object.etag }));
  if (!lease) return;
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': job === 'notification' ? `enquiry/${record.id}` : `enquiry-${job}/${record.id}`,
      },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({ from: `Studio Off The Wall <${env.MAIL_FROM}>`, ...messages[job](record, now) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error('Resend request failed'), { code: `RESEND_HTTP_${response.status}` });
    }
    const result = await response.json();
    if (typeof result.id !== 'string' || !result.id) throw Object.assign(new Error('Missing Resend message ID'), { code: 'RESEND_INVALID_RESPONSE' });
    record[job] = { status: 'sent', provider: 'resend', sentAt: new Date().toISOString(), messageId: result.id };
  } catch (error) {
    const attempts = (state.attempts || 0) + 1;
    record[job] = { status: 'pending', attempts, nextAttemptAt: now + Math.min(3600000, 60000 * 2 ** Math.min(attempts, 6)) };
    console.error(JSON.stringify({ message: `Enquiry ${job} failed; queued for retry`, id: record.id, code: error.code || 'SEND_FAILED' }));
  }
  await env.ENQUIRIES.put(key, JSON.stringify(record), options(record, { etagMatches: lease.etag }));
}

// Sends the studio notification first, then the client acknowledgement, each with its own lease and retries.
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
      const record = { id, createdAt: new Date().toISOString(), data: validated.data, notification: { status: 'pending' }, acknowledgement: { status: 'pending' } };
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
    if (!env.RESEND_API_KEY || !env.MAIL_FROM) return;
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
