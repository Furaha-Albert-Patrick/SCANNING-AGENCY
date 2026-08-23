Meridian Pivot — Solstice Events Co. Check-In Kiosk (Async Rebuild)
The pivot, in one paragraph
The badge-printer vendor killed its synchronous "call and wait" API. The kiosk
can no longer call the printer and block until it's done — it now publishes
a print request onto the vendor's queue and gets notified later via a
webhook when the badge is actually printed. The UI has to show a
pending state in between, and duplicate-scan protection has to survive
confirmations arriving out of order.
Stack
Node.js (ESM) · Express · Apollo Server (GraphQL, HTTP) · `graphql-ws`
(GraphQL subscriptions over WebSocket) · PostgreSQL · an in-process
"vendor simulator" standing in for the real MQ + printer, so the whole loop
is demoable without a live vendor connection.
Architecture
```
Staff scans QR
      │
      ▼
GraphQL mutation: checkIn(qrCode)
      │  (row-locked transaction)
      │
      ├─ already PRINT_PENDING or CHECKED_IN? → return current status,
      │                                          publish NOTHING (dup scan)
      │
      └─ NOT_CHECKED_IN → create print_job(PENDING),
                           attendee → PRINT_PENDING,
                           COMMIT,
                           then publish message to printer queue
                                     │
                                     ▼
                     [vendor's queue] → [vendor prints badge]
                                     │
                                     ▼
                     POST /webhooks/printer-callback
                     { jobId, status: COMPLETED | FAILED }
                                     │
                                     ▼
              Idempotent, order-safe update:
              - only applies if print_jobs.status was still PENDING
              - only flips attendee → CHECKED_IN if this jobId is still
                the attendee's active_print_job_id
                                     │
                                     ▼
              GraphQL subscription pushes new status to the kiosk UI
```
Why duplicate scans are safe
`checkIn` opens a transaction and does `SELECT ... FOR UPDATE` on the
attendee row before deciding anything. A second, near-simultaneous scan of
the same badge blocks on that lock until the first transaction commits, then
sees `PRINT_PENDING`/`CHECKED_IN` and returns `alreadyProcessed: true`
without creating a second print job. There's also a DB-level backstop: a
partial unique index (`one_pending_job_per_attendee`) makes it impossible to
insert two `PENDING` print jobs for the same attendee even if the app-level
lock were bypassed.
Why out-of-order webhook confirmations are safe
Two properties, both in `src/webhooks/printerWebhook.js`:
Idempotent job transition — `UPDATE print_jobs SET status=$1 WHERE id=$2 AND status='PENDING'`.
A retried/duplicate webhook call for the same job updates zero rows the
second time and is a no-op.
Active-job guard — the attendee only flips to `CHECKED_IN` if
`active_print_job_id` still equals the job the callback is for
(`WHERE active_print_job_id = $2`). Since `checkIn` never lets a second
job start while one is already pending for that attendee, a callback for
a job that's no longer "the" job (e.g. it was superseded some other way)
simply matches zero rows instead of corrupting state.
Because the vendor simulator (`src/queue/vendorSimulator.js`) uses a
randomized delay per job, running the demo script will show jobs queued
in order A→B→C sometimes complete out of order (e.g. B, then A, then C) —
and the state machine handles it correctly regardless.
Running it
```bash
cp .env.example .env
docker compose up -d          # starts Postgres on :5432
npm install
npm run db:init                # creates schema + seeds 3 attendees
npm start                      # starts the kiosk API on :4000
```
In a second terminal, run the scripted demo (3 attendees + 1 duplicate scan,
watched live via subscription):
```bash
npm run demo
```
Expected output shape:
All 3 attendees scan successfully → `PRINT_PENDING`, `alreadyProcessed: false`.
Immediate re-scan of attendee 1 → same `PRINT_PENDING`, but
`alreadyProcessed: true` (no second print job queued).
Subscription log lines show each attendee flipping to `CHECKED_IN` as the
simulated vendor calls back — not necessarily in scan order.
Re-scanning attendee 1 after their badge has printed → `CHECKED_IN`,
`alreadyProcessed: true`.
Manual GraphQL calls (e.g. via Apollo Sandbox at http://localhost:4000/graphql)
```graphql
mutation {
  checkIn(qrCode: "QR-ATT-001") {
    alreadyProcessed
    attendee { name status activePrintJobId }
  }
}
```
```graphql
subscription {
  attendeeStatusChanged { name qrCode status }
}
```
Swapping in the real vendor later
Only two files touch the vendor boundary:
`src/queue/printerQueue.js` — replace the call to `simulateVendorPrint`
with the vendor's actual MQ publish call (SQS, RabbitMQ, etc.).
`src/webhooks/printerWebhook.js` — adjust the payload shape to match
whatever the vendor's real callback body looks like; the idempotency and
active-job-guard logic underneath doesn't need to change.
Notes / things a production hardening pass would add
Signature verification on the incoming webhook (the vendor should sign
callbacks; right now the endpoint trusts any POST to that path).
A dead-letter/retry path for jobs that never get a callback (a timeout
sweep that requeues or flags them).
Swap the in-memory `PubSub` for a Redis-backed one if the kiosk service is
ever run as more than one instance, so subscriptions fan out correctly.
