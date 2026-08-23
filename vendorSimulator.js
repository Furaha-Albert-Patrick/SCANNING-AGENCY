import dotenv from 'dotenv';
import fetch from 'node-fetch';

dotenv.config();

const MIN_DELAY = Number(process.env.VENDOR_MIN_DELAY_MS ?? 800);
const MAX_DELAY = Number(process.env.VENDOR_MAX_DELAY_MS ?? 4000);
const FAILURE_RATE = Number(process.env.VENDOR_FAILURE_RATE ?? 0.05);
const WEBHOOK_URL = process.env.SELF_WEBHOOK_URL ?? 'http://localhost:4000/webhooks/printer-callback';

function randomDelay() {
  return MIN_DELAY + Math.random() * (MAX_DELAY - MIN_DELAY);
}

/**
 * Stands in for: "the vendor's printer picks the job off the queue,
 * physically prints the badge, then POSTs a completion callback to our
 * webhook URL." The randomized delay is intentional - it means two jobs
 * queued in order A, B can legitimately complete B-then-A, which is
 * exactly the out-of-order scenario the webhook handler has to tolerate.
 */
export async function simulateVendorPrint(message) {
  const delay = randomDelay();
  await new Promise((resolve) => setTimeout(resolve, delay));

  const succeeded = Math.random() > FAILURE_RATE;

  const payload = {
    jobId: message.jobId,
    attendeeId: message.attendeeId,
    status: succeeded ? 'COMPLETED' : 'FAILED',
    printedAt: new Date().toISOString(),
  };

  console.log(
    `[vendorSimulator] job ${message.jobId} for ${message.attendeeName} -> ${payload.status} (after ${Math.round(delay)}ms)`
  );

  const res = await fetch(WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    console.error(`[vendorSimulator] webhook call failed with status ${res.status}`);
  }
}

