import { createServer } from "node:http";
import { Pool } from "pg";
import { PgLinkStore } from "./pg-store.ts";
import { PgSessionStore } from "./session-store.ts";
import { PgUserStore } from "./user-store.ts";
import { PgWebhookStore } from "./webhook-store.ts";
import { WebhookWorker } from "./webhook-worker.ts";
import { createApp } from "./app.ts";
import { CachedHealthCheck, createDbHealthCheck } from "./health.ts";

const port = Number(process.env.PORT ?? 3000);

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    "postgres://postgres:postgres@localhost:5432/linkbox",
});

const links = new PgLinkStore(pool);
const users = new PgUserStore(pool);
const sessions = new PgSessionStore(pool);
const webhooks = new PgWebhookStore(pool);
const health = new CachedHealthCheck(
  createDbHealthCheck((sql) => pool.query(sql)),
);

await links.load();

const app = createApp({ links, users, sessions, health, webhooks });
const server = createServer(app);
const webhookWorker = new WebhookWorker(pool);
webhookWorker.start();

server.listen(port, () => console.log(`http://localhost:${port}`));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    webhookWorker.stop();
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  });
}
