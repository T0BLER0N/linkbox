import type { Pool } from "pg";
import type {
  Webhook,
  WebhookDelivery,
  WebhookDeliveryStatus,
  WebhookSummary,
} from "./types.ts";

export const WEBHOOK_LIMIT = 5;

export class WebhookLimitError extends Error {
  constructor() {
    super("webhook limit reached");
    this.name = "WebhookLimitError";
  }
}

export class WebhookDuplicateError extends Error {
  constructor() {
    super("webhook already exists");
    this.name = "WebhookDuplicateError";
  }
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null): string | null {
  return value === null ? null : toIso(value);
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "23505"
  );
}

export class PgWebhookStore {
  #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async create(userId: number, url: string, secret: string): Promise<Webhook> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT id FROM users WHERE id = $1 FOR UPDATE",
        [userId],
      );
      const countResult = await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM webhooks WHERE user_id = $1",
        [userId],
      );
      if (countResult.rows[0].count >= WEBHOOK_LIMIT) {
        throw new WebhookLimitError();
      }
      const { rows } = await client.query<{
        id: number;
        url: string;
        secret: string;
        createdAt: Date;
      }>(
        `INSERT INTO webhooks (user_id, url, secret)
         VALUES ($1, $2, $3)
         RETURNING id, url, secret, created_at AS "createdAt"`,
        [userId, url, secret],
      );
      await client.query("COMMIT");
      return {
        id: rows[0].id,
        url: rows[0].url,
        secret: rows[0].secret,
        createdAt: toIso(rows[0].createdAt),
      };
    } catch (error) {
      await client.query("ROLLBACK");
      if (isUniqueViolation(error)) {
        throw new WebhookDuplicateError();
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async list(userId: number): Promise<WebhookSummary[]> {
    const { rows } = await this.#pool.query<{
      id: number;
      url: string;
      createdAt: Date;
    }>(
      `SELECT id, url, created_at AS "createdAt"
       FROM webhooks
       WHERE user_id = $1
       ORDER BY id`,
      [userId],
    );
    return rows.map((row) => ({
      id: row.id,
      url: row.url,
      createdAt: toIso(row.createdAt),
    }));
  }

  async remove(userId: number, id: number): Promise<boolean> {
    const result = await this.#pool.query(
      "DELETE FROM webhooks WHERE id = $1 AND user_id = $2",
      [id, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async listDeliveries(
    userId: number,
    webhookId: number,
    limit = 50,
  ): Promise<WebhookDelivery[] | null> {
    const owned = await this.#pool.query(
      "SELECT 1 FROM webhooks WHERE id = $1 AND user_id = $2",
      [webhookId, userId],
    );
    if ((owned.rowCount ?? 0) === 0) {
      return null;
    }

    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const { rows } = await this.#pool.query<{
      id: string;
      webhookId: number;
      eventId: string;
      eventType: string;
      payload: unknown;
      status: WebhookDeliveryStatus;
      attempts: number;
      nextAttemptAt: Date;
      lastStatusCode: number | null;
      lastError: string | null;
      createdAt: Date;
      deliveredAt: Date | null;
    }>(
      `SELECT id::text AS id,
              webhook_id AS "webhookId",
              event_id::text AS "eventId",
              event_type AS "eventType",
              payload,
              status,
              attempts,
              next_attempt_at AS "nextAttemptAt",
              last_status_code AS "lastStatusCode",
              last_error AS "lastError",
              created_at AS "createdAt",
              delivered_at AS "deliveredAt"
       FROM webhook_deliveries
       WHERE webhook_id = $1
       ORDER BY id DESC
       LIMIT $2`,
      [webhookId, safeLimit],
    );

    return rows.map((row) => ({
      id: row.id,
      webhookId: row.webhookId,
      eventId: row.eventId,
      eventType: row.eventType,
      payload: row.payload,
      status: row.status,
      attempts: row.attempts,
      nextAttemptAt: toIso(row.nextAttemptAt),
      lastStatusCode: row.lastStatusCode,
      lastError: row.lastError,
      createdAt: toIso(row.createdAt),
      deliveredAt: toIsoOrNull(row.deliveredAt),
    }));
  }
}
