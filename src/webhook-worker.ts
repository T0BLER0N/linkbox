import { createHmac } from "node:crypto";
import type { Pool } from "pg";
import {
  validateWebhookUrl,
  type WebhookUrlPolicy,
} from "./webhook-url.ts";

export type WebhookWorkerOptions = {
  intervalMs?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelaysMs?: number[];
  allowHttp?: boolean;
  allowPrivate?: boolean;
  lookup?: WebhookUrlPolicy["lookup"];
  fetchImpl?: typeof fetch;
};

type DueDelivery = {
  id: string;
  eventId: string;
  eventType: string;
  payload: unknown;
  attempts: number;
  url: string;
  secret: string;
};

export class WebhookWorker {
  #pool: Pool;
  #intervalMs: number;
  #timeoutMs: number;
  #maxAttempts: number;
  #retryDelaysMs: number[];
  #allowHttp: boolean;
  #allowPrivate: boolean;
  #lookup: WebhookUrlPolicy["lookup"];
  #fetch: typeof fetch;
  #timer: NodeJS.Timeout | null = null;
  #running = false;

  constructor(pool: Pool, options: WebhookWorkerOptions = {}) {
    this.#pool = pool;
    this.#intervalMs = options.intervalMs ?? 1000;
    this.#timeoutMs = options.timeoutMs ?? 5000;
    this.#maxAttempts = Math.max(1, options.maxAttempts ?? 6);
    this.#retryDelaysMs =
      options.retryDelaysMs ?? [1000, 5000, 30000, 120000, 600000];
    this.#allowHttp = options.allowHttp === true;
    this.#allowPrivate = options.allowPrivate === true;
    this.#lookup = options.lookup;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  start(): void {
    if (this.#timer !== null) {
      return;
    }
    void this.tick();
    this.#timer = setInterval(() => {
      void this.tick();
    }, this.#intervalMs);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  async tick(): Promise<void> {
    if (this.#running) {
      return;
    }
    this.#running = true;
    try {
      await this.#processDue();
    } catch (error) {
      console.error("webhook worker failed", error);
    } finally {
      this.#running = false;
    }
  }

  async #processDue(): Promise<void> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<DueDelivery>(
        `SELECT d.id::text AS id,
                d.event_id::text AS "eventId",
                d.event_type AS "eventType",
                d.payload,
                d.attempts,
                w.url,
                w.secret
         FROM webhook_deliveries d
         JOIN webhooks w ON w.id = d.webhook_id
         WHERE d.status IN ('pending', 'retrying')
           AND d.next_attempt_at <= now()
         ORDER BY d.next_attempt_at, d.id
         LIMIT 10
         FOR UPDATE OF d SKIP LOCKED`,
      );

      for (const row of rows) {
        await this.#deliver(client, row);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async #deliver(
    client: { query: (text: string, values?: unknown[]) => Promise<unknown> },
    row: DueDelivery,
  ): Promise<void> {
    const body = JSON.stringify(row.payload);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    let statusCode: number | null = null;
    let errorMessage: string | null = null;
    let delivered = false;

    try {
      const url = await validateWebhookUrl(row.url, {
        allowHttp: this.#allowHttp,
        allowPrivate: this.#allowPrivate,
        lookup: this.#lookup,
      });
      const signature = createHmac("sha256", row.secret)
        .update(`${timestamp}.${body}`)
        .digest("hex");

      const response = await this.#fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Linkbox-Webhook/1.0",
          "x-linkbox-event": row.eventType,
          "x-linkbox-delivery": row.id,
          "x-linkbox-timestamp": timestamp,
          "x-linkbox-signature": `t=${timestamp},v1=${signature}`,
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });

      statusCode = response.status;
      if (response.body !== null) {
        await response.body.cancel().catch(() => undefined);
      }
      if (response.status >= 200 && response.status < 300) {
        delivered = true;
      } else {
        errorMessage = `HTTP ${response.status}`;
      }
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    const attempts = row.attempts + 1;
    if (delivered) {
      await client.query(
        `UPDATE webhook_deliveries
         SET status = 'delivered',
             attempts = $1,
             last_status_code = $2,
             last_error = NULL,
             delivered_at = now(),
             updated_at = now()
         WHERE id = $3`,
        [attempts, statusCode, row.id],
      );
      return;
    }

    if (attempts >= this.#maxAttempts) {
      await client.query(
        `UPDATE webhook_deliveries
         SET status = 'failed',
             attempts = $1,
             last_status_code = $2,
             last_error = $3,
             updated_at = now()
         WHERE id = $4`,
        [attempts, statusCode, errorMessage, row.id],
      );
      return;
    }

    const delayMs =
      this.#retryDelaysMs[
        Math.min(attempts - 1, this.#retryDelaysMs.length - 1)
      ] ?? 0;
    await client.query(
      `UPDATE webhook_deliveries
       SET status = 'retrying',
           attempts = $1,
           last_status_code = $2,
           last_error = $3,
           next_attempt_at = now() + ($4 * interval '1 millisecond'),
           updated_at = now()
       WHERE id = $5`,
      [attempts, statusCode, errorMessage, delayMs, row.id],
    );
  }
}
