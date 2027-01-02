import { Pool } from "pg";

export function createTestPool(): Pool {
  const connectionString =
    process.env.DATABASE_URL_TEST ??
    "postgres://postgres:linkbox@localhost:5432/linkbox_test";

  const dbName = new URL(connectionString).pathname.slice(1);
  if (!dbName.endsWith("_test")) {
    throw new Error(`Refusing to run tests against non-test database: ${dbName}`);
  }

  return new Pool({ connectionString });
}

export async function resetDb(pool: Pool): Promise<void> {
  await pool.query(
    `TRUNCATE webhook_deliveries, webhooks, sessions, users, links
     RESTART IDENTITY CASCADE`,
  );
}
