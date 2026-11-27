import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../cloudflare/enquiries-worker.js';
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
  assert.equal(s.sent[0].from, 'Studio Off The Wall <forms@notify.offthewall.studio>');
  assert.deepEqual(s.sent[0].to, ['hello@offthewall.studio']); assert.equal(s.sent[0].reply_to, data.email);
  assert(!s.sent[0].html.includes('<img')); assert(s.sent[0].html.includes('&lt;img'));
  assert.equal(JSON.parse([...s.records.values()][0].text).notification.status, 'sent');
  assert.deepEqual(s.sent[1].to, [data.email]); assert.equal(s.sent[1].reply_to, 'hello@offthewall.studio');
  assert(!s.sent[1].html.includes('img') && !s.sent[1].text.includes('img'), 'acknowledgement must not echo project details');
  assert.equal(JSON.parse([...s.records.values()][0].text).acknowledgement.status, 'sent');
  assert.equal([...s.records.values()][0].customMetadata.notification, 'sent');
});
test('retries do not create duplicate enquiries or notifications', async () => {
  const s = setup(); const data = valid();
  const responses = await Promise.all([s.submit(data), s.submit(data)]); await s.drain();
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 201]);
  assert.equal(s.records.size, 1); assert.equal(s.sent.length, 2);
  await s.submit(data); await s.drain(); assert.equal(s.sent.length, 2);
});
test('email failure leaves an acknowledged, durable receipt and retry state', async () => {
  const s = setup({ failMail: true }); const data = valid();
  assert.equal((await s.submit(data)).status, 201); await s.drain();
  const record = JSON.parse([...s.records.values()][0].text);
  assert.equal(record.notification.status, 'pending'); assert.equal(record.notification.attempts, 1);
  record.notification.nextAttemptAt = 0; record.acknowledgement.nextAttemptAt = 0;
  s.records.get(`submissions/${data.submissionId}.json`).text = JSON.stringify(record);
  mock.method(globalThis, 'fetch', async (url, options) => { s.sent.push(JSON.parse(options.body)); return Response.json({ id: 'retried' }); });
  await worker.scheduled({}, s.env);
  assert.equal(s.sent.length, 2);
  const retried = JSON.parse([...s.records.values()][0].text);
  assert.equal(retried.notification.status, 'sent'); assert.equal(retried.acknowledgement.status, 'sent');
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

test('acknowledgement greets by first name, links Eleos and is scheduled 3 minutes after receipt', async () => {
  const s = setup(); const data = { ...valid(), name: 'Priya Sharma Rao' };
  await s.submit(data); await s.drain();
  const ack = s.sent.find(m => m.to[0] === data.email);
  const record = JSON.parse([...s.records.values()][0].text);
  assert.match(ack.text, /^Hi Priya,/); assert.match(ack.html, /^<p>Hi Priya,<\/p>/);
  assert(ack.html.includes('<a href="https://www.eleos.la">www.eleos.la</a>')); assert(ack.text.includes('www.eleos.la'));
  assert(!ack.text.includes('Sharma'));
  assert.equal(Date.parse(ack.scheduled_at) - Date.parse(record.createdAt), 3 * 60 * 1000);
  assert.equal(s.sent.find(m => m.to[0] === 'hello@offthewall.studio').scheduled_at, undefined);
});

test('a late acknowledgement retry sends immediately instead of scheduling in the past', async () => {
  const s = setup({ failMail: true }); const data = valid();
  await s.submit(data); await s.drain();
  const key = `submissions/${data.submissionId}.json`;
  const record = JSON.parse(s.records.get(key).text);
  record.createdAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  record.notification.nextAttemptAt = 0; record.acknowledgement.nextAttemptAt = 0;
  s.records.get(key).text = JSON.stringify(record);
  mock.method(globalThis, 'fetch', async (url, options) => { s.sent.push(JSON.parse(options.body)); return Response.json({ id: 'retried' }); });
  await worker.scheduled({}, s.env);
  assert.equal(s.sent.find(m => m.to[0] === data.email).scheduled_at, undefined);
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
  assert(note.text.startsWith('Full name: ')); assert(!note.text.includes('Reference')); assert(!note.html.includes('Received'));
  const plain = setup();
  await plain.submit(valid()); await plain.drain();
  const plainNote = plain.sent.find(m => m.to[0] === 'hello@offthewall.studio');
  assert(plainNote.text.includes('Heard about us via: —')); assert(!plainNote.text.includes('Referred by'));
});

test('an enquiring_for answer from a page that still shows the question is accepted and ignored', () => {
  const r = validateEnquiry({ ...valid(), enquiring_for: 'My own business' });
  assert.equal(r.valid, true); assert.equal('enquiring_for' in r.data, false);
});
