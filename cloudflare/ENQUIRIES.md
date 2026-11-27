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

## Client acknowledgement

Each new enquiry also sends the visitor an acknowledgement through Resend, scheduled with `scheduled_at` for 3 minutes after receipt (`ACKNOWLEDGEMENT_DELAY_MS`; a retry after that time sends immediately), from `MAIL_FROM` with Reply-To `hello@offthewall.studio`. Edit its wording in `acknowledgementEmail()` in `cloudflare/enquiries-worker.js`. It repeats only the visitor's first name, never other submitted text, so the form cannot be used to send arbitrary content to third parties. It is tracked as a separate `acknowledgement` job in the record, with the same lease, idempotency (`enquiry-acknowledgement/<UUID>`) and retry behaviour as the studio notification, which is always attempted first. Records created before this feature have no acknowledgement job and are never acknowledged retroactively. Each enquiry uses two Resend emails, within the free plan's 3,000 per month and 100 per day.

## Deployment and development

Deploy via multipart Cloudflare Workers API upload with `cloudflare/enquiries-worker-metadata.json` and these modules, retaining their paths:

- `cloudflare/enquiries-worker.js`
- `src/lib/enquiry.js`

Enable workers.dev for `sotw-enquiries` and configure the cron `*/5 * * * *`. Add any additional actual deployment origin to `ALLOWED_ORIGINS` before using it; do not use wildcard origins. The defaults allow both production domain variants and localhost/127.0.0.1 on port 4321. `PUBLIC_ENQUIRY_ENDPOINT` can override the endpoint at Astro build time.

Run `node --test tests/enquiries.test.js` and `npm run build`. The Astro website was deployed on 10 November 2026 and the updated contact page is now live at https://offthewall.studio/contact.
