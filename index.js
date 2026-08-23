import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import bodyParser from 'body-parser';
import http from 'http';
import { ApolloServer } from '@apollo/server';
import { expressMiddleware } from '@apollo/server/express4';
import { ApolloServerPluginDrainHttpServer } from '@apollo/server/plugin/drainHttpServer';
import { makeExecutableSchema } from '@graphql-tools/schema';
import { WebSocketServer } from 'ws';
import { useServer } from 'graphql-ws/lib/use/ws';

import { typeDefs } from './graphql/typeDefs.js';
import { resolvers } from './graphql/resolvers.js';
import { printerWebhookRouter } from './webhooks/printerWebhook.js';

dotenv.config();

const PORT = process.env.PORT ?? 4000;
const schema = makeExecutableSchema({ typeDefs, resolvers });

async function main() {
  const app = express();
  const httpServer = http.createServer(app);

  // --- WebSocket transport for GraphQL subscriptions ---
  const wsServer = new WebSocketServer({ server: httpServer, path: '/graphql' });
  const serverCleanup = useServer({ schema }, wsServer);

  // --- Apollo Server (HTTP: queries + mutations) ---
  const apolloServer = new ApolloServer({
    schema,
    plugins: [
      ApolloServerPluginDrainHttpServer({ httpServer }),
      {
        async serverWillStart() {
          return {
            async drainServer() {
              await serverCleanup.dispose();
            },
          };
        },
      },
    ],
  });
  await apolloServer.start();

  app.use(cors());

  // Webhook route needs raw JSON body parsing, kept separate from the
  // GraphQL route's own body handling.
  app.use('/webhooks', bodyParser.json(), printerWebhookRouter);

  app.use('/graphql', bodyParser.json(), expressMiddleware(apolloServer));

  app.get('/health', (_req, res) => res.json({ ok: true }));

  httpServer.listen(PORT, () => {
    console.log(`Kiosk GraphQL API:      http://localhost:${PORT}/graphql`);
    console.log(`Kiosk GraphQL WS:       ws://localhost:${PORT}/graphql`);
    console.log(`Printer webhook:        http://localhost:${PORT}/webhooks/printer-callback`);
  });
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});

