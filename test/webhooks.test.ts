import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createTestPool, resetDb } from "./helpers.ts";
import { PgLinkStore } from "../src/pg-store.ts";
import { PgUserStore } from "../src/user-store.ts";
import { PgWebhookStore } from "../src/webhook-store.ts";
import { WebhookWorker } from "../src/webhook-worker.ts";
import {
  validateWebhookUrl,
  WebhookUrlError,
} from "../src/webhook-url.ts";

type ReceivedRequest = {
  method: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  hmacValid: boolean;
};

async function createReceiver(secret: string, initialStatus = 200) {
  const requests: ReceivedRequest[] = [];
  let responseStatus = initialStatus;

  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
    }

    const timestamp = String(req.headers["x-linkbox-timestamp"] ?? "");
    const expected = createHmac("sha256", secret)
      .update(`${timestamp}.${body}`)
      .digest("hex");
    const hmacValid =
      req.headers["x-linkbox-signature"] === `t=${timestamp},v1=${expected}`;
    requests.push({
      method: req.method,
      headers: req.headers,
      body,
      hmacValid,
    });

    res.statusCode = responseStatus;
    res.end("ok");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}/hook`,
    requests,
    setStatus(status: number) {
      responseStatus = status;
    },
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

async function setup() {
  const pool = createTestPool();
  const links = new PgLinkStore(pool);
  const users = new PgUserStore(pool);
  const webhooks = new PgWebhookStore(pool);
  await links.load();
  await resetDb(pool);
  const user = await users.create("webhook-worker@example.com", "hash");
  return { pool, links, users, webhooks, userId: user.id };
}

test("validateWebhookUrl пропускает публичный HTTPS и блокирует локальные адреса", async () => {
  const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

  assert.equal(
    (await validateWebhookUrl("https://example.com/hook", {
      lookup: publicLookup,
    })).toString(),
    "https://example.com/hook",
  );

  await assert.rejects(
    () =>
      validateWebhookUrl("http://example.com/hook", {
        lookup: publicLookup,
      }),
    WebhookUrlError,
  );
  await assert.rejects(
    () =>
      validateWebhookUrl("https://example.com/hook", {
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      }),
    /not public/,
  );
  await assert.rejects(
    () =>
      validateWebhookUrl("https://localhost/hook", {
        lookup: publicLookup,
      }),
    /not public/,
  );
  await assert.rejects(
    () =>
      validateWebhookUrl("https://user:password@example.com/hook", {
        lookup: publicLookup,
      }),
    /credentials/,
  );
  await assert.rejects(
    () =>
      validateWebhookUrl("https://[::1]/hook", {
        lookup: publicLookup,
      }),
    /not public/,
  );
});

test("WebhookWorker доставляет событие и подписывает его HMAC", async () => {
  const secret = "test-webhook-secret";
  const receiver = await createReceiver(secret);
  const ctx = await setup();
  try {
    const webhook = await ctx.webhooks.create(
      ctx.userId,
      receiver.url,
      secret,
    );
    await ctx.links.add(ctx.userId, "https://example.org", "Example");
    const before = await ctx.webhooks.listDeliveries(ctx.userId, webhook.id);
    assert.equal(before?.length, 1);
    assert.equal(before?.[0].eventType, "link.created");
    assert.equal(before?.[0].status, "pending");

    const worker = new WebhookWorker(ctx.pool, {
      allowHttp: true,
      allowPrivate: true,
      retryDelaysMs: [0],
      maxAttempts: 3,
      timeoutMs: 1000,
    });
    await worker.tick();

    assert.equal(receiver.requests.length, 1);
    const request = receiver.requests[0];
    assert.equal(request.method, "POST");
    assert.equal(request.hmacValid, true);
    assert.equal(request.headers["x-linkbox-event"], "link.created");
    assert.equal(
      request.headers["x-linkbox-delivery"],
      before?.[0].id,
    );
    const payload = JSON.parse(request.body);
    assert.equal(payload.type, "link.created");
    assert.equal(payload.data.link.url, "https://example.org");

    const after = await ctx.webhooks.listDeliveries(ctx.userId, webhook.id);
    assert.equal(after?.[0].status, "delivered");
    assert.equal(after?.[0].attempts, 1);
    assert.equal(after?.[0].lastStatusCode, 200);
    assert.ok(after?.[0].deliveredAt);
  } finally {
    await receiver.close();
    await ctx.pool.end();
  }
});

test("WebhookWorker повторяет доставку после ошибки", async () => {
  const secret = "retry-webhook-secret";
  const receiver = await createReceiver(secret, 500);
  const ctx = await setup();
  try {
    const webhook = await ctx.webhooks.create(
      ctx.userId,
      receiver.url,
      secret,
    );
    await ctx.links.add(ctx.userId, "https://example.org", "Example");

    const worker = new WebhookWorker(ctx.pool, {
      allowHttp: true,
      allowPrivate: true,
      retryDelaysMs: [0],
      maxAttempts: 3,
      timeoutMs: 1000,
    });
    await worker.tick();

    let deliveries = await ctx.webhooks.listDeliveries(ctx.userId, webhook.id);
    assert.equal(deliveries?.[0].status, "retrying");
    assert.equal(deliveries?.[0].attempts, 1);
    assert.equal(deliveries?.[0].lastStatusCode, 500);
    assert.equal(receiver.requests.length, 1);

    receiver.setStatus(200);
    await worker.tick();

    deliveries = await ctx.webhooks.listDeliveries(ctx.userId, webhook.id);
    assert.equal(deliveries?.[0].status, "delivered");
    assert.equal(deliveries?.[0].attempts, 2);
    assert.equal(receiver.requests.length, 2);
    assert.equal(receiver.requests[1].hmacValid, true);
    assert.equal(
      receiver.requests[1].headers["x-linkbox-delivery"],
      receiver.requests[0].headers["x-linkbox-delivery"],
    );
  } finally {
    await receiver.close();
    await ctx.pool.end();
  }
});

test("WebhookWorker помечает доставку failed после исчерпания попыток", async () => {
  const secret = "failed-webhook-secret";
  const receiver = await createReceiver(secret, 500);
  const ctx = await setup();
  try {
    const webhook = await ctx.webhooks.create(
      ctx.userId,
      receiver.url,
      secret,
    );
    await ctx.links.add(ctx.userId, "https://example.org", "Example");

    const worker = new WebhookWorker(ctx.pool, {
      allowHttp: true,
      allowPrivate: true,
      retryDelaysMs: [0],
      maxAttempts: 2,
      timeoutMs: 1000,
    });
    await worker.tick();
    await worker.tick();

    const deliveries = await ctx.webhooks.listDeliveries(
      ctx.userId,
      webhook.id,
    );
    assert.equal(deliveries?.[0].status, "failed");
    assert.equal(deliveries?.[0].attempts, 2);
    assert.equal(deliveries?.[0].lastStatusCode, 500);
    assert.equal(receiver.requests.length, 2);
  } finally {
    await receiver.close();
    await ctx.pool.end();
  }
});
