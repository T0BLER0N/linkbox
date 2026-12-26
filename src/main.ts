import { createServer } from "node:http";
import { Pool } from "pg";
import { PgLinkStore } from "./pg-store.ts";
import { createApp } from "./app.ts";

const port = Number(process.env.PORT ?? 3000);

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    "postgres://postgres:postgres@localhost:5432/linkbox",
});

const store = new PgLinkStore(pool);
await store.load();

const app = createApp(store);
const server = createServer(app);

server.listen(port, () => console.log(`http://localhost:${port}`));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  });
}
