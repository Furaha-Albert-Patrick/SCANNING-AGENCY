import dotenv from 'dotenv';
import fetch from 'node-fetch';
import { createClient } from 'graphql-ws';
import WebSocket from 'ws';

dotenv.config();

const PORT = process.env.PORT ?? 4000;
const HTTP_URL = `http://localhost:${PORT}/graphql`;
const WS_URL = `ws://localhost:${PORT}/graphql`;

async function gql(query, variables = {}) {
  const res = await fetch(HTTP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

const CHECK_IN = `
  mutation CheckIn($qrCode: String!) {
    checkIn(qrCode: $qrCode) {
      alreadyProcessed
      attendee { id name qrCode status activePrintJobId }
    }
  }
`;

function watchAllStatuses() {
  const wsClient = createClient({ url: WS_URL, webSocketImpl: WebSocket });
  wsClient.subscribe(
    {
      query: `
        subscription {
          attendeeStatusChanged {
            name
            qrCode
            status
          }
        }
      `,
    },
    {
      next: (data) => {
        const a = data.data.attendeeStatusChanged;
        console.log(`  [subscription] ${a.name} (${a.qrCode}) -> ${a.status}`);
      },
      error: (err) => console.error('subscription error', err),
      complete: () => {},
    }
  );
  return wsClient;
}

async function main() {
  console.log('--- Meridian Pivot demo: 3 attendees + 1 duplicate scan ---\n');

  const ws = watchAllStatuses();
  await new Promise((r) => setTimeout(r, 300)); // let subscription connect

  const qrCodes = ['QR-ATT-001', 'QR-ATT-002', 'QR-ATT-003'];

  console.log('Step 1: staff scans all 3 attendees for the first time');
  for (const qr of qrCodes) {
    const { checkIn } = await gql(CHECK_IN, { qrCode: qr });
    console.log(
      `  scan ${qr} -> status=${checkIn.attendee.status}, alreadyProcessed=${checkIn.alreadyProcessed}`
    );
  }

  console.log('\nStep 2: staff accidentally re-scans attendee 1 immediately (duplicate scan)');
  {
    const { checkIn } = await gql(CHECK_IN, { qrCode: 'QR-ATT-001' });
    console.log(
      `  scan QR-ATT-001 (dup) -> status=${checkIn.attendee.status}, alreadyProcessed=${checkIn.alreadyProcessed}`
    );
    if (!checkIn.alreadyProcessed) {
      console.error('  FAIL: duplicate scan was not detected as already processed!');
    } else {
      console.log('  PASS: duplicate scan correctly did not enqueue a second print job.');
    }
  }

  console.log('\nWaiting for the (simulated) vendor to print and call back the webhook...');
  console.log('(confirmations may arrive out of order - watch the timestamps below)\n');

  await new Promise((r) => setTimeout(r, 6000));

  console.log('\nStep 3: staff re-scans attendee 1 again, now that printing has completed');
  {
    const { checkIn } = await gql(CHECK_IN, { qrCode: 'QR-ATT-001' });
    console.log(
      `  scan QR-ATT-001 (post-print dup) -> status=${checkIn.attendee.status}, alreadyProcessed=${checkIn.alreadyProcessed}`
    );
  }

  console.log('\nFinal state:');
  const { attendees } = await gql(`{ attendees { name qrCode status } }`);
  console.table(attendees);

  ws.dispose();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});


