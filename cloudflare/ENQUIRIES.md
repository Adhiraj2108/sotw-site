# Enquiry backend

## Current status

The submission Worker, private R2 storage, and Resend email notifications are deployed. The Worker uses the existing `RESEND_API_KEY` Cloudflare secret; the key is never sent to the browser or committed to the repository. `MAIL_FROM` is `forms@notify.offthewall.studio`, the recipient is fixed to `hello@offthewall.studio`, and Reply-To is the validated visitor email.

A labelled enquiry submitted through the live contact form on 10 November 2026 was saved as `submissions/54ec788f-5752-4cc3-a5c8-d296a0f20b2e.json`. Its notification status is `sent`, and the matching notification was confirmed in the Gmail inbox with the correct From, To, Reply-To and signing domain. The test record and email are retained as verification evidence.

## Submission and storage

Endpoint: `https://forms.offthewall.studio/submit`

Records are private JSON objects under `submissions/<UUID>.json` in the **sotw-enquiries** R2 bucket, Cloudflare account `c59e71abfb131f5a984a17c911fcf794`. View/download them through Cloudflare Dashboard → R2 → sotw-enquiries → submissions. The Worker exposes no reading or listing API and is separate from the public media Worker. Objects remain until removed by the account owner.

Each record contains the normalized form fields, receipt UUID, UTC creation time, and notification status. IP addresses are used by the rate limiter but are not stored in enquiry records. Status is pending, sending (with a five-minute lease), or sent with provider message ID. Successful notification indicates acceptance by the email provider, rather than confirmed inbox delivery.

Both browser and server use `src/lib/enquiry.js` for required fields, maximum lengths, email/website format and service/budget allowlists. Website URLs without a scheme are normalized to HTTPS. At least one service and an explicit budget selection are required. Submission UUIDs and conditional R2 writes prevent duplicate records on retries. Text is Unicode-normalized with control, zero-width and bidi characters stripped; emails need a real domain and TLD, project details need at least 20 characters, and names must contain letters and no links. Origin restrictions, a honeypot, a time trap (`fillTimeMs` under 3 seconds is rejected; pages that omit it are still accepted), request size limits and a rate limiter (five requests per minute per IP per Cloudflare location) provide basic abuse controls.

## Email notifications

The Worker calls `POST https://api.resend.com/emails` only after saving the enquiry to R2. It sends both plain text and escaped HTML, sets Reply-To to the visitor, and records Resend's message ID after an accepted response. HTTP errors, timeouts, or missing message IDs keep the enquiry pending for retry. Provider error bodies and API keys are not logged.

Resend must have `notify.offthewall.studio` verified for sending. Keep its sending DNS records alongside the existing Google Workspace mail configuration. No Cloudflare Email Sending binding or paid upgrade is needed.

Configure `RESEND_API_KEY` as a Cloudflare Worker secret on **sotw-enquiries**, not on the website Worker. Deployment metadata retains existing `secret_text` bindings with `keep_bindings`. Never add the actual key to metadata or frontend environment variables.

Email failures retain the enquiry and retry with exponential backoff (up to one hour); a cron runs every five minutes. Concurrent notification attempts use conditional R2 writes to acquire a lease. Requests include the stable `Idempotency-Key: enquiry/<UUID>` header, which Resend deduplicates for 24 hours. Delivery remains at least once beyond that provider window if saving the sent status fails after an accepted send. Existing pending enquiries are processed once configuration is available.

## Client acknowledgement (one thread per enquiry)

Right after an enquiry is stored, the Worker sends the visitor an acknowledgement through Resend: From `"Studio Off The Wall" <hello@offthewall.studio>`, Reply-To hello@, To the visitor and **Bcc hello@offthewall.studio in the same send**. The studio copy is therefore the same message as the visitor's (Message-ID `<enquiry-{id}@offthewall.studio>`, set as a custom header), so "Reply all" from the studio inbox continues the visitor's thread. Edit the wording in `acknowledgementEmail()` in `cloudflare/enquiries-worker.js`; the Eleos link is `ELEOS_CASE_STUDY_URL`. Plain-text and HTML versions are built from one source. The greeting uses the first word of the name, or "there" when that's missing or odd.

The acknowledgement goes first, then the internal notification, whose first line says when it was sent (or, prominently, that it was **not** sent and to reply manually; the subject then starts with "[Reply manually]"). The notification ends with the acknowledgement's Message-ID. The acknowledgement gets one quick retry with the same Resend idempotency key (`enquiry-acknowledgement/<UUID>`) and is then marked failed rather than retried later, so it can never cross with a manual reply or arrive twice. Records created before this feature have no acknowledgement job and are never acknowledged retroactively.

Sending from hello@offthewall.studio uses the root domain `offthewall.studio`, verified in Resend on 27 November 2026 (DKIM `resend._domainkey.offthewall.studio` and the `send.offthewall.studio` return-path records are in DNS; the Google Workspace SPF and MX records are unchanged).

### Enquirer's time zone

The form fills a hidden `timezone` field on submit with the browser's IANA zone (e.g. `America/New_York`). The Worker stores it on the record as `timezone: { zone, estimated }`. If it's missing or not a real zone, it falls back to Cloudflare's location-based `request.cf.timezone`, marked estimated; with neither, it's recorded as unknown. The internal notification shows it on its second line as "Time zone: <zone> [(estimated)] (currently <their time>, <IST time>)", computed when the notification is sent. It is never shown to the visitor, and it isn't included in the acknowledgement or the Notion row.

## Notion "Leads" sync

Each new enquiry also becomes a row in the Notion "🎯 Leads" database (data source `425438a3-ad96-8102-8822-000b90613fb1`, set as the `NOTION_DATA_SOURCE_ID` plain-text binding). It runs as a third job after both emails, using the same lease and retry schedule, and is entirely separate from the visitor's response: a Notion outage, bad key or schema mismatch can never fail a submission or block an email. Rows are matched on the hidden "Enquiry ref" property, so retries never duplicate a row. After 30 failed attempts (about a day), the job is marked `failed` and stops retrying.

It needs a `NOTION_TOKEN` Worker secret: the Internal Integration Secret of a Notion integration with Read and Insert content, connected to the Leads database. Without that secret, the step stays off and new enquiries get no Notion job (they are not backfilled later). Form answers are mapped onto the database's own options (e.g. "Brand/visual identity" → "Brand identity", "$6000 to $10000" → "$6000-$10000"; an empty "How did you hear" → Source "Website form"). If you rename those Notion options, update `notionServices` and `notionBudgets` in `cloudflare/enquiries-worker.js` too.

## Deployment and development

Deploy via multipart Cloudflare Workers API upload with `cloudflare/enquiries-worker-metadata.json` and these modules, retaining their paths:

- `cloudflare/enquiries-worker.js`
- `src/lib/enquiry.js`

Enable workers.dev for `sotw-enquiries` and configure the cron `*/5 * * * *`. Add any additional actual deployment origin to `ALLOWED_ORIGINS` before using it; do not use wildcard origins. The defaults allow both production domain variants and localhost/127.0.0.1 on port 4321. `PUBLIC_ENQUIRY_ENDPOINT` can override the endpoint at Astro build time.

Run `node --test tests/enquiries.test.js` and `npm run build`. The Astro website was deployed on 10 November 2026 and the updated contact page is now live at https://offthewall.studio/contact.
