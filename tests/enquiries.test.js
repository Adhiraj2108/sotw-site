import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import worker, { greetingName, ELEOS_CASE_STUDY_URL } from '../cloudflare/enquiries-worker.js';
const ackOf = s => s.sent.find(m => m.bcc);
const noteOf = s => s.sent.find(m => !m.bcc && m.to[0] === 'hello@offthewall.studio');
import { validateEnquiry, suggestEmail } from '../src/lib/enquiry.js';
afterEach(() => mock.restoreAll());
const origin = 'https://offthewall.studio';
const valid = () => ({ formVersion: 2, submissionId: crypto.randomUUID(), name: 'Test Person', company: 'Test Studio', email: 'test@example.com', website: 'example.com', projectInfo: 'A website project for our studio.', prompting_now: '', services: ['Website design'], budget: 'Under $3000', launch_timeline: '1–3 months', heard_about: '' });
// What a page loaded before this form update sends.
const legacy = () => ({ submissionId: crypto.randomUUID(), name: 'Old Page', company: 'Old Studio', email: 'old@example.com', website: 'example.com', projectInfo: 'A website project for our studio.', services: ['Logo', 'Other', 'Web Design'], referral: 'A friend', budget: '$10,000+', launchDate: 'Next spring' });
function setup({ mail = true, failMail = false } = {}) {
  const records = new Map(), sent = [], pending = [];
  let version = 0;
  const env = {
    ALLOWED_ORIGINS: origin, MAIL_FROM: 'forms@notify.offthewall.studio', RESEND_API_KEY: mail ? 'test-secret' : '',
    RATE_LIMITER: { limit: async () => ({ success: true }) },
    ENQUIRIES: {
      async get(key) { const v = records.get(key); return v ? { ...v, json: async () => JSON.parse(v.text) } : null; },
      async put(key, text, opts) {
        const old = records.get(key);
        if (opts.onlyIf instanceof Headers && old) return null;
        if (opts.onlyIf?.etagMatches && old?.etag !== opts.onlyIf.etagMatches) return null;
        const value = { etag: String(++version), text, customMetadata: opts.customMetadata };
        records.set(key, value); return value;
      },
      async list() { return { objects: [...records].map(([key,v]) => ({ key, customMetadata: v.customMetadata })), truncated: false }; },
    },
  };
  mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.resend.com/emails');
    assert(records.size > 0, 'R2 must save before sending');
    assert.equal(options.headers.Authorization, 'Bearer test-secret');
    const message = JSON.parse(options.body);
    const id = JSON.parse([...records.values()][0].text).id;
    assert([`enquiry/${id}`, `enquiry-acknowledgement/${id}`].includes(options.headers['Idempotency-Key']));
    if (failMail) return Response.json({ message: 'Unavailable' }, { status: 503 });
    sent.push(message);
    return Response.json({ id: 'test-message' });
  });
  const ctx = { waitUntil: promise => pending.push(promise) };
  const request = (body, customOrigin = origin) => new Request('https://api.example/submit', { method: 'POST', headers: { Origin: customOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const submit = body => worker.fetch(request(body), env, ctx);
  const drain = async () => { await Promise.all(pending.splice(0)); };
  return { env, ctx, records, sent, request, submit, drain };
}
test('validation requires services and deliberate budget, rejects whitespace and bad URLs', () => {
  const result = validateEnquiry({ ...valid(), name: '   ', services: [], budget: '', website: 'javascript:alert(1)' });
  assert.deepEqual(Object.keys(result.errors).sort(), ['budget', 'name', 'services', 'website']);
  assert.equal(validateEnquiry(valid()).data.website, 'https://example.com/');
  assert.equal(validateEnquiry({ ...valid(), email: 'x\r\nBcc:attacker@example.com' }).valid, false);
});
test('invalid data never writes to storage or sends email', async () => {
  const s = setup(); const res = await s.submit({ ...valid(), email: 'invalid', services: [] });
  assert.equal(res.status, 422); assert.equal(s.records.size, 0); assert.equal(s.sent.length, 0);
});
test('successful receipt persists data and sends an escaped notification with reply-to', async () => {
  const s = setup(); const data = { ...valid(), projectInfo: '<img src=x onerror=alert(1)>' };
  const res = await s.submit(data); assert.equal(res.status, 201); await s.drain();
  assert.equal(s.records.size, 1); assert.equal(s.sent.length, 2);
  const note = noteOf(s), ack = ackOf(s);
  assert.equal(note.from, 'Studio Off The Wall <forms@notify.offthewall.studio>');
  assert.deepEqual(note.to, ['hello@offthewall.studio']); assert.equal(note.reply_to, data.email);
  assert(!note.html.includes('<img')); assert(note.html.includes('&lt;img'));
  assert.equal(JSON.parse([...s.records.values()][0].text).notification.status, 'sent');
  assert.deepEqual(ack.to, [data.email]); assert.equal(ack.reply_to, 'hello@offthewall.studio');
  assert(!ack.html.includes('img') && !ack.text.includes('img'), 'acknowledgement must not echo project details');
  assert.equal(JSON.parse([...s.records.values()][0].text).acknowledgement.status, 'sent');
  assert.equal([...s.records.values()][0].customMetadata.notification, 'sent');
});
test('retries do not create duplicate enquiries or notifications', async () => {
  const s = setup(); const data = valid();
  const responses = await Promise.all([s.submit(data), s.submit(data)]); await s.drain();
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 201]);
  assert.equal(s.records.size, 1); assert.equal(s.sent.length, 2);
  await s.submit(data); await s.drain(); await worker.scheduled({}, s.env);
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent.filter(m => m.bcc).length, 1, 'one acknowledgement per submission');
});
test('email failure leaves an acknowledged, durable receipt; the notification retries and flags the failed acknowledgement', async () => {
  const s = setup({ failMail: true }); const data = valid();
  assert.equal((await s.submit(data)).status, 201); await s.drain();
  const record = JSON.parse([...s.records.values()][0].text);
  assert.equal(record.acknowledgement.status, 'failed');
  assert.equal(record.notification.status, 'pending'); assert.equal(record.notification.attempts, 1);
  record.notification.nextAttemptAt = 0;
  s.records.get(`submissions/${data.submissionId}.json`).text = JSON.stringify(record);
  mock.method(globalThis, 'fetch', async (url, options) => { s.sent.push(JSON.parse(options.body)); return Response.json({ id: 'retried' }); });
  await worker.scheduled({}, s.env);
  assert.equal(s.sent.length, 1, 'only the notification; the failed acknowledgement is not retried');
  assert.match(s.sent[0].text, /^ACKNOWLEDGEMENT NOT SENT to test@example.com/);
  const retried = JSON.parse([...s.records.values()][0].text);
  assert.equal(retried.notification.status, 'sent'); assert.equal(retried.acknowledgement.status, 'failed');
});
test('missing email configuration preserves pending records', async () => {
  const s = setup({ mail: false }); assert.equal((await s.submit(valid())).status, 201); await s.drain();
  assert.equal(s.sent.length, 0); assert.equal(JSON.parse([...s.records.values()][0].text).notification.status, 'pending');
});
test('storage failure cannot return success', async () => {
  const s = setup(); s.env.ENQUIRIES.put = async () => { throw new Error('Unavailable'); };
  assert.equal((await s.submit(valid())).status, 503); assert.equal(s.sent.length, 0);
});
test('rejects disallowed origins, honeypots, malformed JSON, oversized bodies and rate limits', async () => {
  const s = setup();
  assert.equal((await worker.fetch(s.request(valid(), 'https://attacker.example'), s.env, s.ctx)).status, 403);
  assert.equal((await s.submit({ ...valid(), companyWebsite: 'bot' })).status, 422);
  assert.equal((await worker.fetch(new Request('https://api.example/submit', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{' }),s.env,s.ctx)).status, 400);
  assert.equal((await s.submit({ ...valid(), projectInfo: 'a'.repeat(25000) })).status, 413);
  s.env.RATE_LIMITER.limit = async () => ({ success: false });
  assert.equal((await s.submit(valid())).status, 429); assert.equal(s.records.size, 0);
});

test('provider success without a message ID stays pending for retry', async () => {
  const s = setup();
  mock.method(globalThis, 'fetch', async () => Response.json({}));
  assert.equal((await s.submit(valid())).status, 201); await s.drain();
  const record = JSON.parse([...s.records.values()][0].text);
  assert.equal(record.notification.status, 'pending');
  assert.equal(record.notification.attempts, 1);
});

test('validation normalizes input and enforces stricter formats', () => {
  const r = validateEnquiry({ ...valid(), name: '  Jane​   Smith ', email: 'Jane@ACME.COM', projectInfo: 'Line one is here.\r\n\r\n\r\n\r\nLine two.' });
  assert.equal(r.valid, true);
  assert.equal(r.data.name, 'Jane Smith');
  assert.equal(r.data.email, 'Jane@acme.com');
  assert.equal(r.data.projectInfo, 'Line one is here.\n\nLine two.');
  for (const email of ['a@b.c', 'jane..doe@acme.com', 'jane@-acme.com', 'jane@acme', '.jane@acme.com']) {
    assert.equal(validateEnquiry({ ...valid(), email }).errors.email !== undefined, true, email);
  }
  assert.ok(validateEnquiry({ ...valid(), projectInfo: 'Too short' }).errors.projectInfo);
  assert.ok(validateEnquiry({ ...valid(), name: '12345' }).errors.name);
  assert.ok(validateEnquiry({ ...valid(), name: 'Visit https://spam.example' }).errors.name);
  assert.ok(validateEnquiry({ ...valid(), website: 'http://192.168.0.1' }).errors.website);
  assert.deepEqual(Object.keys(validateEnquiry({ ...valid(), launch_timeline: '', services: [], name: '' }).errors), ['name', 'services', 'launch_timeline']);
});

test('suggests corrections for mistyped common email domains only', () => {
  assert.equal(suggestEmail('jane@gmial.com'), 'jane@gmail.com');
  assert.equal(suggestEmail('jane@hotmal.com'), 'jane@hotmail.com');
  assert.equal(suggestEmail('jane@gmail.com'), '');
  assert.equal(suggestEmail('jane@acme.studio'), '');
});

test('rejects submissions completed implausibly fast', async () => {
  const s = setup();
  assert.equal((await s.submit({ ...valid(), fillTimeMs: 400 })).status, 422);
  assert.equal((await s.submit({ ...valid(), fillTimeMs: 'x' })).status, 422);
  assert.equal(s.records.size, 0);
  assert.equal((await s.submit({ ...valid(), fillTimeMs: 45000 })).status, 201);
});

test('project information is limited to 300 words (500 on the older form)', () => {
  assert.equal(validateEnquiry({ ...valid(), projectInfo: 'word '.repeat(300) }).valid, true);
  assert.match(validateEnquiry({ ...valid(), projectInfo: 'word '.repeat(301) }).errors.projectInfo, /300 words/);
  assert.equal(validateEnquiry({ ...legacy(), projectInfo: 'word '.repeat(500) }).valid, true);
});

test('records made before acknowledgements existed are never acknowledged', async () => {
  const s = setup();
  const id = crypto.randomUUID(), key = `submissions/${id}.json`;
  await s.env.ENQUIRIES.put(key, JSON.stringify({ id, createdAt: new Date().toISOString(), data: validateEnquiry(valid()).data, notification: { status: 'sent' } }), { customMetadata: { notification: 'pending' } });
  await worker.scheduled({}, s.env);
  assert.equal(s.sent.length, 0);
});

test('acknowledgement: one send to the client, Bcc the studio, correct headers and first name', async () => {
  const s = setup(); const data = { ...valid(), name: 'Priya Sharma Rao' };
  await s.submit(data); await s.drain();
  const ack = ackOf(s);
  assert.equal(ack.from, '"Studio Off The Wall" <hello@offthewall.studio>');
  assert.deepEqual(ack.to, [data.email]);
  assert.deepEqual(ack.bcc, ['hello@offthewall.studio']);
  assert.equal(ack.reply_to, 'hello@offthewall.studio');
  assert.equal(ack.subject, 'Test Studio: your project with Studio Off The Wall');
  assert.equal(ack.headers['Message-ID'], `<enquiry-${data.submissionId}@offthewall.studio>`);
  const record = JSON.parse([...s.records.values()][0].text);
  assert.equal(Date.parse(ack.scheduled_at) - Date.parse(record.createdAt), 30 * 1000, 'goes out 30 seconds after the enquiry');
  assert.equal(record.acknowledgement.scheduledFor, ack.scheduled_at);
  assert.match(ack.text, /^Hi Priya,\n\nThank you so much for reaching out/);
  assert(!ack.text.includes('Sharma'));
  assert(ack.html.includes(`<a href="${ELEOS_CASE_STUDY_URL}">www.eleos.la</a>`));
  assert(!/<img|<style|style=/i.test(ack.html), 'plain personal-style HTML: no images, styles or tracking pixels');
});

test('acknowledgement plain-text and HTML versions say the same thing', async () => {
  const s = setup(); await s.submit({ ...valid(), name: 'Jane Smith' }); await s.drain();
  const ack = ackOf(s);
  const decode = t => t.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const fromHtml = decode(ack.html
    .replace(/<br>/g, '\n')
    .replace(/<ol>/g, '').replace(/<\/ol>/g, '')
    .replace(/<li>/g, () => '\u0000').replace(/<\/li>/g, '\n')
    .replace(/<\/p>\n?/g, '\n\n').replace(/<[^>]+>/g, ''));
  let n = 0;
  const numbered = fromHtml.replace(/\u0000/g, () => `${++n}. `).replace(/\n{3,}/g, '\n\n').trim();
  const words = t => t.replace(/\s+/g, ' ').trim();
  assert.equal(words(numbered), words(ack.text));
});

test('first name falls back to "there" when missing or odd', () => {
  assert.equal(greetingName('Jane Smith'), 'Jane');
  assert.equal(greetingName('jane smith'), 'Jane');
  assert.equal(greetingName('Jean-Luc Picard'), 'Jean-Luc');
  for (const odd of ['', '   ', 'J. Smith', '12345', '@@@', 'x'.repeat(40)]) assert.equal(greetingName(odd), 'there', JSON.stringify(odd));
});

test('fallback greeting is "there" in the body', async () => {
  const s = setup(); await s.submit({ ...valid(), name: 'J. Smith' }); await s.drain();
  assert.match(ackOf(s).text, /^Hi there,/);
});

test('subject uses the company, always with a capital first letter, or falls back to the first name', async () => {
  const { acknowledgementSubject: subject } = await import('../cloudflare/enquiries-worker.js');
  const t = (company, name = 'Jane Smith') => subject({ company, name });
  assert.equal(t('Acme'), 'Acme: your project with Studio Off The Wall');
  assert.equal(t('acme studio'), 'Acme studio: your project with Studio Off The Wall');
  assert.equal(t('  éclair & co  '), 'Éclair & co: your project with Studio Off The Wall');
  assert.equal(t('@acme'), '@Acme: your project with Studio Off The Wall');
  assert.equal(t('3m labs'), '3M labs: your project with Studio Off The Wall');
  assert.equal(t('iPhone Cases Ltd'), 'IPhone Cases Ltd: your project with Studio Off The Wall');
  assert.equal(t(''), 'Jane × Studio Off The Wall');
  assert.equal(t(undefined, 'jane smith'), 'Jane × Studio Off The Wall');
  assert.equal(t('', 'J.'), 'Your project with Studio Off The Wall');
  assert.equal(t('Visit https://spam.example now'), 'Jane × Studio Off The Wall');
  const long = t('a'.repeat(120));
  assert(long.startsWith('A' + 'a'.repeat(58) + '…: your project'), long);
});

test('the acknowledgement goes first; a successful one adds no status line, just its Message-ID at the bottom', async () => {
  const s = setup(); const data = valid();
  await s.submit(data); await s.drain();
  assert(s.sent[0].bcc, 'acknowledgement is sent before the notification');
  const note = noteOf(s);
  assert.match(note.text, /^Full name: /);
  assert(!/^Acknowledgement (sent|scheduled)/m.test(note.text) && !note.html.includes('Acknowledgement scheduled'));
  assert(note.text.endsWith(`Acknowledgement Message-ID: <enquiry-${data.submissionId}@offthewall.studio>`));
  assert(!note.subject.startsWith('[Reply manually]'));
});

test('a failed acknowledgement never fails the submission and is flagged in the notification', async () => {
  const s = setup();
  mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.bcc) return Response.json({ message: 'domain not verified' }, { status: 403 });
    s.sent.push(body); return Response.json({ id: 'note' });
  });
  const res = await s.submit(valid());
  assert.equal(res.status, 201); assert.equal((await res.json()).ok, true);
  await s.drain();
  const note = noteOf(s);
  assert.equal(note.subject, '[Reply manually] New project enquiry from Test Person');
  assert.match(note.text, /^ACKNOWLEDGEMENT NOT SENT to test@example\.com \(failed at .+ IST\)\. Please reply to them manually\./);
  assert(note.html.startsWith('<p style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#e5252a"><strong>ACKNOWLEDGEMENT NOT SENT'));
  assert(note.html.includes('<table role="presentation"'), 'the enquiry table still follows the warning');
  const record = JSON.parse([...s.records.values()][0].text);
  assert.equal(record.acknowledgement.status, 'failed'); assert.equal(record.notification.status, 'sent');
  assert.equal([...s.records.values()][0].customMetadata.notification, 'sent');
});

test('a brief acknowledgement hiccup is retried once, with the same idempotency key', async () => {
  const s = setup(); const keys = []; let calls = 0;
  mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.bcc) { keys.push(options.headers['Idempotency-Key']); if (++calls === 1) return Response.json({}, { status: 500 }); }
    s.sent.push(body); return Response.json({ id: 'ok' });
  });
  const data = valid(); await s.submit(data); await s.drain();
  assert.deepEqual(keys, [`enquiry-acknowledgement/${data.submissionId}`, `enquiry-acknowledgement/${data.submissionId}`]);
  assert.equal(JSON.parse([...s.records.values()][0].text).acknowledgement.status, 'sent');
  assert(!noteOf(s).subject.startsWith('[Reply manually]'));
});

test('budget accepts the current ranges and pre-change options, nothing else', () => {
  for (const budget of ['Under $3000', '$3000 to $6000', '$6000 to $10000', '$10000 to $15000', '$15000+', '$10,000+']) {
    assert.equal(validateEnquiry({ ...valid(), budget }).valid, true, budget);
  }
  assert.ok(validateEnquiry({ ...valid(), budget: '$1,000,000' }).errors.budget);
});

test('new questions: launch timeline is required, others optional', () => {
  const r = validateEnquiry({ ...valid(), launch_timeline: '' });
  assert.deepEqual(Object.keys(r.errors), ['launch_timeline']);
  assert.ok(validateEnquiry({ ...valid(), launch_timeline: 'Yesterday' }).errors.launch_timeline);
  assert.ok(validateEnquiry({ ...valid(), heard_about: 'Carrier pigeon' }).errors.heard_about);
  const ok = validateEnquiry({ ...valid(), prompting_now: 'A rebrand', heard_about: 'Google', website: '' });
  assert.equal(ok.valid, true);
  assert.equal(ok.data.prompting_now, 'A rebrand');
  assert.ok(validateEnquiry({ ...valid(), prompting_now: 'x'.repeat(301) }).errors.prompting_now);
});

test('referrer is kept only when Referral is chosen', () => {
  assert.equal(validateEnquiry({ ...valid(), heard_about: 'Referral', referrer: 'Sam Lee' }).data.referrer, 'Sam Lee');
  assert.equal(validateEnquiry({ ...valid(), heard_about: 'Google', referrer: 'Sam Lee' }).data.referrer, '');
  assert.equal(validateEnquiry({ ...valid(), heard_about: '', referrer: 'x'.repeat(500) }).valid, true);
});

test('website accepts a link or an Instagram handle without forcing a URL', () => {
  assert.equal(validateEnquiry({ ...valid(), website: '@acme.studio' }).data.website, '@acme.studio');
  assert.equal(validateEnquiry({ ...valid(), website: 'acme.com' }).data.website, 'https://acme.com/');
  assert.equal(validateEnquiry({ ...valid(), website: 'acmestudio' }).data.website, 'acmestudio');
  assert.ok(validateEnquiry({ ...valid(), website: '@has spaces' }).errors.website);
  assert.ok(validateEnquiry({ ...valid(), website: 'javascript:alert(1)' }).errors.website);
  assert.ok(validateEnquiry({ ...valid(), website: 'https://not a site' }).errors.website);
});

test('services accept the new options, and the old ones only for compatibility', () => {
  assert.equal(validateEnquiry({ ...valid(), services: ['Brand strategy & messaging', 'Brand/visual identity', 'Website design', 'Website development', 'Not sure yet'] }).valid, true);
  assert.equal(validateEnquiry({ ...valid(), services: ['Brand identity'] }).valid, true);
  assert.ok(validateEnquiry({ ...valid(), services: ['Interior design'] }).errors.services);
});

test('pages loaded before the update can still submit', async () => {
  const r = validateEnquiry(legacy());
  assert.equal(r.valid, true);
  assert.deepEqual(r.data.services, ['Logo', 'Other', 'Web Design']);
  assert.equal(r.data.launchDate, 'Next spring'); assert.equal(r.data.referral, 'A friend');
  assert.ok(validateEnquiry({ ...legacy(), launchDate: '' }).errors.launchDate);
  const s = setup();
  assert.equal((await s.submit(legacy())).status, 201); await s.drain();
  const note = s.sent.find(m => m.to[0] === 'hello@offthewall.studio');
  assert(note.text.includes('Launch timing (older form): Next spring'));
  assert(note.text.includes('How they heard about us (older form): A friend'));
});

test('the new form ignores the old free-text launch and referral fields', () => {
  const r = validateEnquiry({ ...valid(), launchDate: 'Injected', referral: 'Injected' });
  assert.equal(r.data.launchDate, ''); assert.equal(r.data.referral, '');
});

test('notification lists every field with a clear label, in form order', async () => {
  const s = setup();
  await s.submit({ ...valid(), website: '@acme', prompting_now: 'New funding', heard_about: 'Referral', referrer: 'Sam Lee' }); await s.drain();
  const note = s.sent.find(m => m.to[0] === 'hello@offthewall.studio');
  const labels = ['Full name', 'Company or brand', 'Email', 'Website or Instagram', 'About the business and goals', 'What’s prompting this now', 'Services', 'Estimated budget', 'Launch timeline', 'Heard about us via', 'Referred by'];
  const positions = labels.map(label => note.text.indexOf(`${label}: `));
  assert(positions.every(p => p >= 0), JSON.stringify(positions));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  assert(!note.text.includes('Enquiring for'));
  assert(note.text.includes('Referred by: Sam Lee'));
  assert(!note.text.includes('older form'));
  assert.match(note.text, /^Full name: [^\n]+\n\nCompany or brand: [^\n]+\n\nEmail: [^\n]+\n\nTime zone: [^\n]+\n\nWebsite or Instagram: /); assert(!note.text.includes('Reference')); assert(!note.html.includes('Received'));
  const plain = setup();
  await plain.submit(valid()); await plain.drain();
  const plainNote = plain.sent.find(m => m.to[0] === 'hello@offthewall.studio');
  assert(plainNote.text.includes('Heard about us via: —')); assert(!plainNote.text.includes('Referred by'));
});

test('an enquiring_for answer from a page that still shows the question is accepted and ignored', () => {
  const r = validateEnquiry({ ...valid(), enquiring_for: 'My own business' });
  assert.equal(r.valid, true); assert.equal('enquiring_for' in r.data, false);
});

// Notion: a fake API that records what the Worker sends.
function withNotion(s, { failWith, throws, existing } = {}) {
  s.env.NOTION_TOKEN = 'notion-secret'; s.env.NOTION_DATA_SOURCE_ID = 'ds-123';
  const notion = { pages: [], queries: 0 };
  mock.method(globalThis, 'fetch', async (url, options) => {
    url = String(url);
    if (url === 'https://api.resend.com/emails') { s.sent.push(JSON.parse(options.body)); return Response.json({ id: 'email-id' }); }
    assert.equal(options.headers.Authorization, 'Bearer notion-secret');
    if (throws) throw new TypeError('network down');
    if (failWith) return Response.json({ message: 'nope' }, { status: failWith });
    if (url.endsWith('/data_sources/ds-123/query')) { notion.queries++; return Response.json({ results: existing ? [{ id: 'existing-page' }] : [] }); }
    if (url.endsWith('/pages')) { notion.pages.push(JSON.parse(options.body)); return Response.json({ id: 'page-1' }); }
    throw new Error('unexpected ' + url);
  });
  return notion;
}
const recordOf = s => JSON.parse([...s.records.values()][0].text);

test('each new enquiry becomes a Notion lead mapped to the database options', async () => {
  const s = setup(); const notion = withNotion(s);
  const data = { ...valid(), name: 'Jane Smith', company: 'Acme', website: '@acme', prompting_now: 'New funding', services: ['Brand strategy & messaging', 'Brand/visual identity'], budget: '$6000 to $10000', launch_timeline: '3–6 months', heard_about: 'Referral', referrer: 'Sam Lee' };
  assert.equal((await s.submit(data)).status, 201); await s.drain();
  assert.equal(notion.pages.length, 1);
  const { parent, properties: p } = notion.pages[0];
  assert.deepEqual(parent, { type: 'data_source_id', data_source_id: 'ds-123' });
  assert.equal(p.Lead.title[0].text.content, 'Acme');
  assert.equal(p.Contact.rich_text[0].text.content, 'Jane Smith');
  assert.equal(p.Email.email, data.email);
  assert.equal(p.Website.rich_text[0].text.content, '@acme');
  assert.deepEqual(p.Services.multi_select, [{ name: 'Brand strategy' }, { name: 'Brand identity' }]);
  assert.equal(p.Budget.select.name, '$6000-$10000');
  assert.equal(p['Launch timeline'].select.name, '3–6 months');
  assert.equal(p.Source.select.name, 'Referral');
  assert.equal(p['Referred by'].rich_text[0].text.content, 'Sam Lee');
  assert.equal(p.Stage.status.name, 'New enquiry');
  assert.equal(p['Enquiry ref'].rich_text[0].text.content, data.submissionId);
  assert.equal(recordOf(s).notion.status, 'sent'); assert.equal(recordOf(s).notion.pageId, 'page-1');
  assert.equal([...s.records.values()][0].customMetadata.notification, 'sent');
});

test('an enquiry with no "how did you hear" answer is sourced as Website form', async () => {
  const s = setup(); const notion = withNotion(s);
  await s.submit(valid()); await s.drain();
  assert.equal(notion.pages[0].properties.Source.select.name, 'Website form');
});

for (const [label, options] of [['an error response', { failWith: 500 }], ['a network failure', { throws: true }], ['a rejected token', { failWith: 401 }]]) {
  test(`Notion ${label} never fails the submission or the emails`, async () => {
    const s = setup(); withNotion(s, options);
    const res = await s.submit(valid());
    assert.equal(res.status, 201); assert.equal((await res.json()).ok, true);
    await s.drain();
    assert.equal(s.sent.length, 2, 'both emails still go out');
    const record = recordOf(s);
    assert.equal(record.notification.status, 'sent'); assert.equal(record.acknowledgement.status, 'sent');
    assert.equal(record.notion.status, 'pending'); assert.equal(record.notion.attempts, 1);
  });
}

test('a Notion retry finds the existing row instead of adding a duplicate', async () => {
  const s = setup(); const notion = withNotion(s, { existing: true });
  await s.submit(valid()); await s.drain();
  assert.equal(notion.pages.length, 0); assert.equal(recordOf(s).notion.pageId, 'existing-page');
});

test('failed Notion rows retry on the schedule, then give up without blocking the record', async () => {
  const s = setup(); withNotion(s, { failWith: 503 });
  const data = valid(); await s.submit(data); await s.drain();
  const key = `submissions/${data.submissionId}.json`;
  const record = recordOf(s); record.notion = { status: 'pending', attempts: 29, nextAttemptAt: 0 };
  s.records.get(key).text = JSON.stringify(record);
  await worker.scheduled({}, s.env);
  assert.equal(recordOf(s).notion.status, 'failed');
  assert.equal(s.records.get(key).customMetadata.notification, 'sent');
});

test('without Notion configured, enquiries work exactly as before', async () => {
  const s = setup();
  assert.equal((await s.submit(valid())).status, 201); await s.drain();
  assert.equal('notion' in recordOf(s), false);
  assert.equal([...s.records.values()][0].customMetadata.notification, 'sent');
});

test('older-form answers map onto Notion and keep anything unmatched in Notes', async () => {
  const s = setup(); const notion = withNotion(s);
  await s.submit(legacy()); await s.drain();
  const p = notion.pages[0].properties;
  assert.deepEqual(p.Services.multi_select, [{ name: 'Brand identity' }, { name: 'Website design' }]);
  assert.equal(p.Budget, undefined);
  assert.match(p.Notes.rich_text[0].text.content, /Launch timing \(older form\): Next spring/);
  assert.match(p.Notes.rich_text[0].text.content, /Budget: \$10,000\+/);
});

// Time zone: the form sends the browser's zone; Cloudflare's location-based guess (request.cf.timezone) is the fallback.
const submitFrom = (s, body, cf) => {
  const req = s.request(body);
  if (cf) Object.defineProperty(req, 'cf', { value: cf });
  return worker.fetch(req, s.env, s.ctx);
};

test('the browser time zone is used and shown as a row after Email in the notification only', async () => {
  const s = setup();
  await submitFrom(s, { ...valid(), timezone: 'America/New_York' }, { timezone: 'Europe/London' }); await s.drain();
  assert.deepEqual(JSON.parse([...s.records.values()][0].text).timezone, { zone: 'America/New_York', estimated: false });
  const lines = noteOf(s).text.split('\n\n');
  assert.equal(lines[2].split(':')[0], 'Email');
  assert.match(lines[3], /^Time zone: America\/New_York \(currently \w{3} \d{1,2}:\d{2} (am|pm), \w{3} \d{1,2}:\d{2} (am|pm) IST\)$/);
  assert.match(noteOf(s).html, /<td style="[^"]*color:#777">Time zone<\/td><td style="[^"]*">America\/New_York \(currently /);
  const ack = ackOf(s);
  assert(!/time zone|New_York|London/i.test(ack.text + ack.html), 'never shown to the visitor');
});

test('a missing or invalid time zone falls back to Cloudflare’s estimate, marked estimated', async () => {
  for (const timezone of [undefined, '', 'Not/AZone', '<script>alert(1)</script>', 42]) {
    const s = setup();
    await submitFrom(s, { ...valid(), timezone }, { timezone: 'Europe/London' }); await s.drain();
    assert.deepEqual(JSON.parse([...s.records.values()][0].text).timezone, { zone: 'Europe/London', estimated: true }, JSON.stringify(timezone));
    assert.match(noteOf(s).text, /\n\nTime zone: Europe\/London \(estimated\) \(currently /);
  }
});

test('with no usable time zone at all, the notification says unknown and the submission still succeeds', async () => {
  const s = setup();
  const res = await submitFrom(s, { ...valid(), timezone: 'nope' }, { timezone: 'also/not-real' });
  assert.equal(res.status, 201); await s.drain();
  assert.match(noteOf(s).text, /\n\nTime zone: Unknown \(couldn’t be detected\)\n\n/);
});

test('only the acknowledgement is delayed; a late send goes straight away instead of scheduling in the past', async () => {
  const s = setup(); await s.submit(valid()); await s.drain();
  assert.equal(noteOf(s).scheduled_at, undefined, 'the internal notification is never delayed');
  const record = { id: 'x', createdAt: new Date(Date.now() - 60 * 1000).toISOString(), data: { name: 'Jane Smith', email: 'jane@acme.com' } };
  const { acknowledgementEmail } = await import('../cloudflare/enquiries-worker.js');
  assert.equal(acknowledgementEmail(record).scheduled_at, undefined);
});

test('the notification HTML is a simple two-column table, every field escaped', async () => {
  const s = setup(); await s.submit({ ...valid(), projectInfo: 'Line one <b>bold</b>\nLine two of the project details.' }); await s.drain();
  const html = noteOf(s).html;
  assert(html.startsWith('<table role="presentation"'));
  for (const label of ['Full name', 'Company or brand', 'Email', 'Time zone', 'Website or Instagram', 'Services', 'Estimated budget']) assert(html.includes(`>${label}</td>`), label);
  assert(html.includes('Line one &lt;b&gt;bold&lt;/b&gt;<br>Line two'));
  assert(!/<style|<img|<script/i.test(html));
});
