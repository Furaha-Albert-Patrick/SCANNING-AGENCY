import { Router } from 'express';
import { withTransaction } from '../db.js';
import { publishStatus } from '../graphql/resolvers.js';

export const printerWebhookRouter = Router();

/**
 * POST /webhooks/printer-callback
 * Body: { jobId, attendeeId, status: 'COMPLETED' | 'FAILED', printedAt }
 *
 * Two properties make this safe under the async model:
 *
 * 1. IDEMPOTENT: `UPDATE print_jobs ... WHERE status = 'PENDING'` means a
 *    duplicate delivery of the same webhook (vendors commonly retry on
 *    timeout) only ever applies once. The second delivery updates zero
 *    rows and we return 200 without side effects.
 *
 * 2. OUT-OF-ORDER SAFE: the attendee only flips to CHECKED_IN if
 *    `active_print_job_id` still matches the job this callback is for.
 *    Since checkIn() never lets a second job be enqueued while one is
 *    already PRINT_PENDING for that attendee, there is at most one
 *    "active" job per attendee at a time - so this check is really
 *    guarding against a stale/duplicate callback arriving after the
 *    attendee has already moved on (e.g. re-issued badge), not against
 *    two live jobs racing each other.
 */
printerWebhookRouter.post('/printer-callback', async (req, res) => {
  const { jobId, status } = req.body ?? {};

  if (!jobId || !['COMPLETED', 'FAILED'].includes(status)) {
    return res.status(400).json({ error: 'jobId and a valid status are required' });
  }

  try {
    const outcome = await withTransaction(async (client) => {
      // Step 1: idempotently transition the job itself. Only a job still
      // in PENDING gets updated - a second callback for the same jobId
      // is a no-op here.
      const { rows: jobRows } = await client.query(
        `UPDATE print_jobs
           SET status = $1, completed_at = now()
         WHERE id = $2 AND status = 'PENDING'
         RETURNING attendee_id`,
        [status, jobId]
      );

      if (jobRows.length === 0) {
        return { applied: false, reason: 'job already resolved or unknown (duplicate webhook)' };
      }

      const attendeeId = jobRows[0].attendee_id;

      if (status === 'FAILED') {
        // Let the attendee retry: drop back to NOT_CHECKED_IN so the next
        // scan enqueues a fresh print job, but only if this failed job is
        // still the one the attendee is waiting on.
        const { rows } = await client.query(
          `UPDATE attendees
             SET status = 'NOT_CHECKED_IN', active_print_job_id = NULL, updated_at = now()
           WHERE id = $1 AND active_print_job_id = $2
           RETURNING *`,
          [attendeeId, jobId]
        );
        return { applied: rows.length > 0, attendee: rows[0] };
      }

      // status === 'COMPLETED': only flip to CHECKED_IN if this jobId is
      // still the attendee's active job. If it isn't (stale/out-of-order
      // callback for a superseded job), this WHERE clause matches zero
      // rows and nothing happens - exactly the guard the pivot requires.
      const { rows } = await client.query(
        `UPDATE attendees
           SET status = 'CHECKED_IN', updated_at = now()
         WHERE id = $1 AND active_print_job_id = $2 AND status = 'PRINT_PENDING'
         RETURNING *`,
        [attendeeId, jobId]
      );
      return { applied: rows.length > 0, attendee: rows[0] };
    });

    if (outcome.applied && outcome.attendee) {
      publishStatus(outcome.attendee);
    }

    return res.status(200).json({ received: true, applied: !!outcome.applied });
  } catch (err) {
    console.error('[printerWebhook] error handling callback:', err);
    return res.status(500).json({ error: 'internal error processing callback' });
  }
});


