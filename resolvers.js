import { v4 as uuidv4 } from 'uuid';
import { pool, withTransaction } from '../db.js';
import { printerQueue } from '../queue/printerQueue.js';
import { pubsub, ATTENDEE_STATUS_CHANGED } from '../pubsub.js';
import { withFilter } from 'graphql-subscriptions';

function toGraphAttendee(row) {
  return {
    id: row.id,
    name: row.name,
    qrCode: row.qr_code,
    status: row.status,
    activePrintJobId: row.active_print_job_id,
    updatedAt: row.updated_at,
  };
}

export const resolvers = {
  Query: {
    async attendee(_parent, { qrCode }) {
      const { rows } = await pool.query('SELECT * FROM attendees WHERE qr_code = $1', [qrCode]);
      return rows[0] ? toGraphAttendee(rows[0]) : null;
    },
    async attendees() {
      const { rows } = await pool.query('SELECT * FROM attendees ORDER BY created_at');
      return rows.map(toGraphAttendee);
    },
  },

  Mutation: {
    /**
     * The whole "handle duplicate scans" requirement lives here. We take a
     * row-level lock (SELECT ... FOR UPDATE) on the attendee before making
     * any decision, so two near-simultaneous scans of the same badge can't
     * both observe NOT_CHECKED_IN and both enqueue a print job - the
     * second request blocks on the lock until the first transaction
     * commits, then sees the updated status and short-circuits.
     */
    async checkIn(_parent, { qrCode }) {
      const result = await withTransaction(async (client) => {
        const { rows } = await client.query(
          'SELECT * FROM attendees WHERE qr_code = $1 FOR UPDATE',
          [qrCode]
        );
        if (rows.length === 0) {
          throw new Error(`No attendee found for QR code ${qrCode}`);
        }
        const attendee = rows[0];

        // Already pending or already checked in -> this is a duplicate
        // scan. Do NOT enqueue a second print job. Just report current
        // status back to the kiosk UI.
        if (attendee.status === 'PRINT_PENDING' || attendee.status === 'CHECKED_IN') {
          return { attendee, alreadyProcessed: true, newJob: null };
        }

        // First scan for this attendee: create the print job and flip the
        // attendee to PRINT_PENDING, all inside this same transaction so
        // the state change and the job creation are atomic.
        const jobId = uuidv4();
        await client.query(
          'INSERT INTO print_jobs (id, attendee_id, status) VALUES ($1, $2, $3)',
          [jobId, attendee.id, 'PENDING']
        );
        const { rows: updatedRows } = await client.query(
          `UPDATE attendees
             SET status = 'PRINT_PENDING', active_print_job_id = $1, updated_at = now()
           WHERE id = $2
           RETURNING *`,
          [jobId, attendee.id]
        );

        return { attendee: updatedRows[0], alreadyProcessed: false, newJob: { jobId, attendeeId: attendee.id, attendeeName: attendee.name, qrCode: attendee.qr_code } };
      });

      // Publish to the vendor's queue only AFTER the transaction has
      // committed - never publish work you might have to roll back.
      if (result.newJob) {
        await printerQueue.publish(result.newJob);
        publishStatus(result.attendee);
      }

      return {
        attendee: toGraphAttendee(result.attendee),
        alreadyProcessed: result.alreadyProcessed,
      };
    },
  },

  Subscription: {
    attendeeStatusChanged: {
      subscribe: withFilter(
        () => pubsub.asyncIterableIterator(ATTENDEE_STATUS_CHANGED),
        (payload, variables) => {
          if (!variables.qrCode) return true;
          return payload.attendeeStatusChanged.qrCode === variables.qrCode;
        }
      ),
    },
  },
};

export function publishStatus(attendeeRow) {
  pubsub.publish(ATTENDEE_STATUS_CHANGED, {
    attendeeStatusChanged: toGraphAttendee(attendeeRow),
  });
}
