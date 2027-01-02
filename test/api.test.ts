import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import {
  createApp,
  HEALTH_RATE_LIMIT,
  LINK_MUTATION_RATE_LIMIT,
  LOGIN_RATE_LIMIT,
  REGISTER_RATE_LIMIT,
  WEBHOOK_RATE_LIMIT,
  type LinkStoreLike,
} from "../src/app.ts";
import { hashToken } from "../src/auth.ts";
import { PgLinkStore } from "../src/pg-store.ts";
import { FixedWindowRateLimiter } from "../src/rate-limit.ts";
import { PgWebhookStore } from "../src/webhook-store.ts";
import type { WebhookUrlPolicy } from "../src/webhook-url.ts";
import {
  CachedHealthCheck,
  createDbHealthCheck,
  type HealthCheckLike,
} from "../src/health.ts";
import { PgSessionStore } from "../src/session-store.ts";
import { PgUserStore } from "../src/user-store.ts";
import { createTestPool, resetDb } from "./helpers.ts";

type StartOptions = {
  links?: LinkStoreLike;
  health?: HealthCheckLike;
  webhookUrlPolicy?: WebhookUrlPolicy;
};

async function startServer(options: StartOptions = {}) {
  const pool: Pool = createTestPool();
  const pgLinks = new PgLinkStore(pool);
  const users = new PgUserStore(pool);
  const sessions = new PgSessionStore(pool);
  const webhooks = new PgWebhookStore(pool);

  await pgLinks.load();
  await resetDb(pool);

  const links = options.links ?? pgLinks;
  const health =
    options.health ??
    new CachedHealthCheck(createDbHealthCheck((sql) => pool.query(sql)));
  const server = createServer(
    createApp({
      links,
      users,
      sessions,
      health,
      webhooks,
      webhookUrlPolicy: options.webhookUrlPolicy ?? {
        allowHttp: true,
        allowPrivate: true,
      },
    }),
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    pool,
    links,
    users,
    sessions,
    webhooks,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await pool.end();
    },
  };
}

function postJson(
  url: string,
  payload: unknown,
  token?: string,
  extraHeaders: Record<string, string> = {},
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...extraHeaders,
  };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }

  return fetch(url, {
    method: "POST",
    headers,
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}

function authHeaders(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerUser(
  ctx: Awaited<ReturnType<typeof startServer>>,
  email = "user@example.com",
  password = "password123",
) {
  const response = await postJson(`${ctx.baseUrl}/auth/register`, {
    email,
    password,
  });
  assert.equal(response.status, 201);
  return response.json();
}

async function loginUser(
  ctx: Awaited<ReturnType<typeof startServer>>,
  email = "user@example.com",
  password = "password123",
) {
  const response = await postJson(`${ctx.baseUrl}/auth/login`, {
    email,
    password,
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function authUser(
  ctx: Awaited<ReturnType<typeof startServer>>,
  email = "user@example.com",
  password = "password123",
) {
  const user = await registerUser(ctx, email, password);
  const { token } = await loginUser(ctx, email, password);
  return { user, token };
}

test("POST /auth/register создаёт пользователя с нормализованным email и хэшем пароля", async () => {
  const ctx = await startServer();
  try {
    const response = await postJson(`${ctx.baseUrl}/auth/register`, {
      email: "  User@Example.com  ",
      password: "password123",
    });

    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), {
      id: 1,
      email: "user@example.com",
    });

    const { rows } = await ctx.pool.query(
      "SELECT email, password_hash FROM users WHERE id = 1",
    );
    assert.equal(rows[0].email, "user@example.com");
    assert.notEqual(rows[0].password_hash, "password123");
    assert.match(rows[0].password_hash, /^[0-9a-f]{32}:[0-9a-f]{128}$/);
  } finally {
    await ctx.close();
  }
});

test("POST /auth/register возвращает 409 для дубликата email", async () => {
  const ctx = await startServer();
  try {
    await registerUser(ctx, "User@Example.com", "password123");

    const response = await postJson(`${ctx.baseUrl}/auth/register`, {
      email: " user@example.com ",
      password: "password123",
    });

    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {
      error: "email already registered",
    });
  } finally {
    await ctx.close();
  }
});

test("POST /auth/register валидирует тело, email и password", async () => {
  const ctx = await startServer();
  try {
    const cases = [
      { payload: "{broken", error: "invalid JSON body" },
      { payload: "[]", error: "request body must be a JSON object" },
      { payload: { password: "password123" }, error: "`email` must be a non-empty string" },
      { payload: { email: "   ", password: "password123" }, error: "`email` must be a non-empty string" },
      { payload: { email: "user@example.com", password: "short" }, error: "`password` must be a string with at least 8 characters" },
      { payload: { email: "user@example.com", password: 12345678 }, error: "`password` must be a string with at least 8 characters" },
    ];

    for (const [index, testCase] of cases.entries()) {
      const response = await postJson(
        `${ctx.baseUrl}/auth/register`,
        testCase.payload,
        undefined,
        { "x-forwarded-for": `203.0.113.${index + 1}` },
      );

      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: testCase.error });
    }
  } finally {
    await ctx.close();
  }
});

test("POST /auth/login возвращает токен и сохраняет его хэш", async () => {
  const ctx = await startServer();
  try {
    await registerUser(ctx);

    const response = await postJson(`${ctx.baseUrl}/auth/login`, {
      email: "user@example.com",
      password: "password123",
    });

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.match(body.token, /^[0-9a-f]{64}$/);

    const tokenHash = hashToken(body.token);
    assert.notEqual(tokenHash, body.token);

    const { rows } = await ctx.pool.query(
      "SELECT token_hash, expires_at > now() AS valid FROM sessions WHERE token_hash = $1",
      [tokenHash],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].token_hash, tokenHash);
    assert.equal(rows[0].valid, true);
  } finally {
    await ctx.close();
  }
});

test("POST /auth/login возвращает одинаковый 401 для неверного email и пароля", async () => {
  const ctx = await startServer();
  try {
    await registerUser(ctx);

    const wrongEmail = await postJson(`${ctx.baseUrl}/auth/login`, {
      email: "missing@example.com",
      password: "password123",
    });
    const wrongPassword = await postJson(`${ctx.baseUrl}/auth/login`, {
      email: "user@example.com",
      password: "wrong-password",
    });

    assert.equal(wrongEmail.status, 401);
    assert.equal(wrongPassword.status, 401);
    assert.deepEqual(await wrongEmail.json(), {
      error: "invalid email or password",
    });
    assert.deepEqual(await wrongPassword.json(), {
      error: "invalid email or password",
    });
  } finally {
    await ctx.close();
  }
});

test("POST /auth/logout удаляет сессию и требует валидный токен", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);

    const logout = await fetch(`${ctx.baseUrl}/auth/logout`, {
      method: "POST",
      headers: authHeaders(token),
    });
    assert.equal(logout.status, 204);
    assert.equal(await logout.text(), "");

    const afterLogout = await fetch(`${ctx.baseUrl}/links`, {
      headers: authHeaders(token),
    });
    assert.equal(afterLogout.status, 401);
    assert.deepEqual(await afterLogout.json(), { error: "unauthorized" });

    const noToken = await fetch(`${ctx.baseUrl}/auth/logout`, {
      method: "POST",
    });
    assert.equal(noToken.status, 401);
    assert.deepEqual(await noToken.json(), { error: "unauthorized" });

    const invalidToken = await fetch(`${ctx.baseUrl}/auth/logout`, {
      method: "POST",
      headers: { authorization: "Bearer invalid" },
    });
    assert.equal(invalidToken.status, 401);
    assert.deepEqual(await invalidToken.json(), { error: "unauthorized" });
  } finally {
    await ctx.close();
  }
});

test("/links требуют валидный токен, просроченная сессия возвращает 401", async () => {
  const ctx = await startServer();
  try {
    const noToken = await fetch(`${ctx.baseUrl}/links`);
    assert.equal(noToken.status, 401);
    assert.deepEqual(await noToken.json(), { error: "unauthorized" });

    const postNoToken = await postJson(`${ctx.baseUrl}/links`, {
      url: "https://example.com",
    });
    assert.equal(postNoToken.status, 401);
    assert.deepEqual(await postNoToken.json(), { error: "unauthorized" });

    const deleteNoToken = await fetch(`${ctx.baseUrl}/links/1`, {
      method: "DELETE",
    });
    assert.equal(deleteNoToken.status, 401);

    const invalidToken = await fetch(`${ctx.baseUrl}/links`, {
      headers: { authorization: "Bearer invalid" },
    });
    assert.equal(invalidToken.status, 401);
    assert.deepEqual(await invalidToken.json(), { error: "unauthorized" });

    const { user, token } = await authUser(ctx);
    await ctx.pool.query(
      "UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1",
      [user.id],
    );

    const expired = await fetch(`${ctx.baseUrl}/links`, {
      headers: authHeaders(token),
    });
    assert.equal(expired.status, 401);
    assert.deepEqual(await expired.json(), { error: "unauthorized" });

    const expiredLogout = await fetch(`${ctx.baseUrl}/auth/logout`, {
      method: "POST",
      headers: authHeaders(token),
    });
    assert.equal(expiredLogout.status, 401);
    assert.deepEqual(await expiredLogout.json(), { error: "unauthorized" });
  } finally {
    await ctx.close();
  }
});

test("GET /links возвращает только ссылки текущего пользователя", async () => {
  const ctx = await startServer();
  try {
    const alice = await authUser(ctx, "alice@example.com", "password123");
    const bob = await authUser(ctx, "bob@example.com", "password123");

    const aliceLinkResponse = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://alice.example", title: "Alice" },
      alice.token,
    );
    assert.equal(aliceLinkResponse.status, 201);
    const aliceLink = await aliceLinkResponse.json();

    const bobLinkResponse = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://bob.example", title: "Bob" },
      bob.token,
    );
    assert.equal(bobLinkResponse.status, 201);
    const bobLink = await bobLinkResponse.json();

    const aliceList = await (
      await fetch(`${ctx.baseUrl}/links`, {
        headers: authHeaders(alice.token),
      })
    ).json();
    const bobList = await (
      await fetch(`${ctx.baseUrl}/links`, {
        headers: authHeaders(bob.token),
      })
    ).json();

    assert.deepEqual(aliceList, [aliceLink]);
    assert.deepEqual(bobList, [bobLink]);

    const bobDeletesAliceLink = await fetch(
      `${ctx.baseUrl}/links/${aliceLink.id}`,
      {
        method: "DELETE",
        headers: authHeaders(bob.token),
      },
    );
    assert.equal(bobDeletesAliceLink.status, 404);
    assert.deepEqual(await bobDeletesAliceLink.json(), {
      error: "link not found",
    });

    const aliceListAfterAttempt = await (
      await fetch(`${ctx.baseUrl}/links`, {
        headers: authHeaders(alice.token),
      })
    ).json();
    assert.deepEqual(aliceListAfterAttempt, [aliceLink]);
  } finally {
    await ctx.close();
  }
});

test("GET /links возвращает 200, JSON-тип и пустой список", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);
    const response = await fetch(`${ctx.baseUrl}/links`, {
      headers: authHeaders(token),
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.deepEqual(await response.json(), []);
  } finally {
    await ctx.close();
  }
});

test("GET /links возвращает созданные ссылки", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);

    const first = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://example.com", title: "Example" },
      token,
    );
    assert.equal(first.status, 201);
    await first.text();

    const second = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://example.org", title: "" },
      token,
    );
    assert.equal(second.status, 201);
    await second.text();

    const response = await fetch(`${ctx.baseUrl}/links`, {
      headers: authHeaders(token),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [
      { id: 1, url: "https://example.com", title: "Example" },
      { id: 2, url: "https://example.org", title: "" },
    ]);
  } finally {
    await ctx.close();
  }
});

test("GET /links возвращает ссылки в порядке возрастания id", async () => {
  const ctx = await startServer();
  try {
    const { user, token } = await authUser(ctx);

    await ctx.pool.query(
      `INSERT INTO links (id, user_id, url, title)
       VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)`,
      [10, user.id, "https://ten.example", "", 2, user.id, "https://two.example", ""],
    );

    const response = await fetch(`${ctx.baseUrl}/links`, {
      headers: authHeaders(token),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [
      { id: 2, url: "https://two.example", title: "" },
      { id: 10, url: "https://ten.example", title: "" },
    ]);
  } finally {
    await ctx.close();
  }
});

test("POST /links создаёт ссылку без title и возвращает 201", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);
    const response = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://example.com" },
      token,
    );

    assert.equal(response.status, 201);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.deepEqual(await response.json(), {
      id: 1,
      url: "https://example.com",
      title: "",
    });

    const list = await (
      await fetch(`${ctx.baseUrl}/links`, { headers: authHeaders(token) })
    ).json();
    assert.deepEqual(list, [
      { id: 1, url: "https://example.com", title: "" },
    ]);
  } finally {
    await ctx.close();
  }
});

test("POST /links не переиспользует id удалённой ссылки (SERIAL)", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);

    const first = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://one.example" },
      token,
    );
    assert.equal(first.status, 201);
    const firstLink = await first.json();
    assert.equal(firstLink.id, 1);

    const second = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://two.example" },
      token,
    );
    assert.equal(second.status, 201);
    const secondLink = await second.json();
    assert.equal(secondLink.id, 2);

    const deleted = await fetch(`${ctx.baseUrl}/links/2`, {
      method: "DELETE",
      headers: authHeaders(token),
    });
    assert.equal(deleted.status, 204);
    await deleted.text();

    const third = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://three.example" },
      token,
    );
    assert.equal(third.status, 201);
    const thirdLink = await third.json();
    assert.equal(thirdLink.id, 3);
  } finally {
    await ctx.close();
  }
});

test("POST /links сохраняет url и title", async () => {
  const ctx = await startServer();
  try {
    const { user, token } = await authUser(ctx);
    const response = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://example.com", title: "Example" },
      token,
    );

    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), {
      id: 1,
      url: "https://example.com",
      title: "Example",
    });
    assert.deepEqual(await ctx.links.all(user.id), [
      { id: 1, url: "https://example.com", title: "Example" },
    ]);
  } finally {
    await ctx.close();
  }
});

test("POST /links возвращает 400 при некорректном JSON", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);
    const response = await postJson(`${ctx.baseUrl}/links`, "{broken", token);

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid JSON body" });
  } finally {
    await ctx.close();
  }
});

test("POST /links возвращает 400, если тело не является JSON-объектом", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);
    for (const body of ["[]", "null", "42", '"text"']) {
      const response = await postJson(`${ctx.baseUrl}/links`, body, token);

      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), {
        error: "request body must be a JSON object",
      });
    }
  } finally {
    await ctx.close();
  }
});

test("POST /links возвращает 400 при отсутствующем или некорректном url", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);
    for (const payload of [
      {},
      { url: "" },
      { url: "   " },
      { url: 123 },
      { url: null },
    ]) {
      const response = await postJson(
        `${ctx.baseUrl}/links`,
        payload,
        token,
      );

      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), {
        error: "`url` must be a non-empty string",
      });
    }
  } finally {
    await ctx.close();
  }
});

test("POST /links возвращает 400 при title не строке", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);
    for (const title of [123, null, {}, []]) {
      const response = await postJson(
        `${ctx.baseUrl}/links`,
        { url: "https://example.com", title },
        token,
      );

      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), {
        error: "`title` must be a string",
      });
    }
  } finally {
    await ctx.close();
  }
});

test("DELETE /links/:id удаляет существующую ссылку и возвращает 204", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);

    const first = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://one.example", title: "" },
      token,
    );
    assert.equal(first.status, 201);
    await first.text();

    const second = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://two.example", title: "" },
      token,
    );
    assert.equal(second.status, 201);
    await second.text();

    const response = await fetch(`${ctx.baseUrl}/links/1`, {
      method: "DELETE",
      headers: authHeaders(token),
    });

    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");

    const list = await (
      await fetch(`${ctx.baseUrl}/links`, { headers: authHeaders(token) })
    ).json();
    assert.deepEqual(list, [
      { id: 2, url: "https://two.example", title: "" },
    ]);
  } finally {
    await ctx.close();
  }
});

test("DELETE /links/:id возвращает 404 для несуществующего id", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);
    const created = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://one.example", title: "" },
      token,
    );
    const link = await created.json();

    const response = await fetch(`${ctx.baseUrl}/links/999`, {
      method: "DELETE",
      headers: authHeaders(token),
    });

    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "link not found" });

    const list = await (
      await fetch(`${ctx.baseUrl}/links`, { headers: authHeaders(token) })
    ).json();
    assert.deepEqual(list, [link]);
  } finally {
    await ctx.close();
  }
});

test("неизвестные маршруты и методы возвращают 404 not found", async () => {
  const ctx = await startServer();
  try {
    const unknownRoute = await fetch(`${ctx.baseUrl}/unknown`);
    assert.equal(unknownRoute.status, 404);
    assert.deepEqual(await unknownRoute.json(), { error: "not found" });

    const { token } = await authUser(ctx);

    const nonNumericId = await fetch(`${ctx.baseUrl}/links/abc`, {
      method: "DELETE",
      headers: authHeaders(token),
    });
    assert.equal(nonNumericId.status, 404);
    assert.deepEqual(await nonNumericId.json(), { error: "not found" });

    const wrongMethod = await fetch(`${ctx.baseUrl}/links`, {
      method: "PUT",
      headers: authHeaders(token),
    });
    assert.equal(wrongMethod.status, 404);
    assert.deepEqual(await wrongMethod.json(), { error: "not found" });
  } finally {
    await ctx.close();
  }
});

test("POST /links возвращает 500 при ошибке хранилища и сервер продолжает работать", async () => {
  const failingStore: LinkStoreLike = {
    all: async () => [],
    add: async () => {
      throw new Error("simulated database error");
    },
    remove: async () => false,
  };
  const ctx = await startServer({ links: failingStore });
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    const { token } = await authUser(ctx);
    const response = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://example.com" },
      token,
    );

    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      error: "internal server error",
    });

    const next = await fetch(`${ctx.baseUrl}/links`, {
      headers: authHeaders(token),
    });
    assert.equal(next.status, 200);
    assert.deepEqual(await next.json(), []);
  } finally {
    console.error = originalConsoleError;
    await ctx.close();
  }
});

test("FixedWindowRateLimiter начинает новое окно после истечения", () => {
  const limiter = new FixedWindowRateLimiter(2, 1000);

  assert.deepEqual(limiter.consume("203.0.113.1", 0), { allowed: true });
  assert.deepEqual(limiter.consume("203.0.113.1", 100), { allowed: true });
  assert.deepEqual(limiter.consume("203.0.113.1", 200), {
    allowed: false,
    retryAfterSeconds: 1,
  });
  assert.deepEqual(limiter.consume("203.0.113.1", 1000), { allowed: true });
});

test("POST /auth/login ограничивает попытки с одного IP", async () => {
  const ctx = await startServer();
  const headers = { "x-forwarded-for": "203.0.113.10" };
  try {
    for (let i = 0; i < LOGIN_RATE_LIMIT; i += 1) {
      const response = await postJson(
        `${ctx.baseUrl}/auth/login`,
        { email: "nobody@example.com", password: "password123" },
        undefined,
        headers,
      );
      assert.equal(response.status, 401);
      await response.text();
    }

    const blocked = await postJson(
      `${ctx.baseUrl}/auth/login`,
      { email: "nobody@example.com", password: "password123" },
      undefined,
      headers,
    );

    assert.equal(blocked.status, 429);
    assert.deepEqual(await blocked.json(), { error: "too many requests" });
    const retryAfter = Number(blocked.headers.get("retry-after"));
    assert.ok(Number.isInteger(retryAfter));
    assert.ok(retryAfter > 0);
  } finally {
    await ctx.close();
  }
});

test("POST /auth/login считает лимит отдельно для каждого IP", async () => {
  const ctx = await startServer();
  try {
    for (let i = 0; i < LOGIN_RATE_LIMIT; i += 1) {
      const response = await postJson(
        `${ctx.baseUrl}/auth/login`,
        { email: "nobody@example.com", password: "password123" },
        undefined,
        { "x-forwarded-for": "203.0.113.20" },
      );
      assert.equal(response.status, 401);
      await response.text();
    }

    const blocked = await postJson(
      `${ctx.baseUrl}/auth/login`,
      { email: "nobody@example.com", password: "password123" },
      undefined,
      { "x-forwarded-for": "203.0.113.20" },
    );
    assert.equal(blocked.status, 429);
    await blocked.text();

    const otherIp = await postJson(
      `${ctx.baseUrl}/auth/login`,
      { email: "nobody@example.com", password: "password123" },
      undefined,
      { "x-forwarded-for": "203.0.113.21" },
    );
    assert.equal(otherIp.status, 401);
    await otherIp.text();
  } finally {
    await ctx.close();
  }
});

test("POST /auth/login игнорирует поддельный первый IP в X-Forwarded-For", async () => {
  const ctx = await startServer();
  try {
    for (let i = 0; i < LOGIN_RATE_LIMIT; i += 1) {
      const response = await postJson(
        `${ctx.baseUrl}/auth/login`,
        { email: "nobody@example.com", password: "password123" },
        undefined,
        { "x-forwarded-for": `198.51.100.${i + 1}, 203.0.113.50` },
      );
      assert.equal(response.status, 401);
      await response.text();
    }

    const blocked = await postJson(
      `${ctx.baseUrl}/auth/login`,
      { email: "nobody@example.com", password: "password123" },
      undefined,
      { "x-forwarded-for": "198.51.100.99, 203.0.113.50" },
    );
    assert.equal(blocked.status, 429);
    await blocked.text();

    const otherIp = await postJson(
      `${ctx.baseUrl}/auth/login`,
      { email: "nobody@example.com", password: "password123" },
      undefined,
      { "x-forwarded-for": "198.51.100.99, 203.0.113.51" },
    );
    assert.equal(otherIp.status, 401);
    await otherIp.text();
  } finally {
    await ctx.close();
  }
});

test("Успешный вход сбрасывает счётчик неудачных попыток для IP", async () => {
  const ctx = await startServer();
  const headers = { "x-forwarded-for": "203.0.113.30" };
  try {
    await registerUser(ctx, "rate-reset@example.com", "password123");

    for (let i = 0; i < 3; i += 1) {
      const failed = await postJson(
        `${ctx.baseUrl}/auth/login`,
        { email: "nobody@example.com", password: "password123" },
        undefined,
        headers,
      );
      assert.equal(failed.status, 401);
      await failed.text();
    }

    const success = await postJson(
      `${ctx.baseUrl}/auth/login`,
      { email: "rate-reset@example.com", password: "password123" },
      undefined,
      headers,
    );
    assert.equal(success.status, 200);
    await success.text();

    for (let i = 0; i < LOGIN_RATE_LIMIT; i += 1) {
      const failed = await postJson(
        `${ctx.baseUrl}/auth/login`,
        { email: "nobody@example.com", password: "password123" },
        undefined,
        headers,
      );
      assert.equal(failed.status, 401);
      await failed.text();
    }

    const blocked = await postJson(
      `${ctx.baseUrl}/auth/login`,
      { email: "nobody@example.com", password: "password123" },
      undefined,
      headers,
    );
    assert.equal(blocked.status, 429);
    await blocked.text();
  } finally {
    await ctx.close();
  }
});

test("POST /auth/register ограничивает попытки с одного IP", async () => {
  const ctx = await startServer();
  const headers = { "x-forwarded-for": "203.0.113.40" };
  try {
    for (let i = 0; i < REGISTER_RATE_LIMIT; i += 1) {
      const response = await postJson(
        `${ctx.baseUrl}/auth/register`,
        { email: "", password: "" },
        undefined,
        headers,
      );
      assert.equal(response.status, 400);
      await response.text();
    }

    const blocked = await postJson(
      `${ctx.baseUrl}/auth/register`,
      { email: "new@example.com", password: "password123" },
      undefined,
      headers,
    );

    assert.equal(blocked.status, 429);
    assert.deepEqual(await blocked.json(), { error: "too many requests" });
    const retryAfter = Number(blocked.headers.get("retry-after"));
    assert.ok(Number.isInteger(retryAfter));
    assert.ok(retryAfter > 0);
  } finally {
    await ctx.close();
  }
});

test("GET /health возвращает 200, когда приложение и БД доступны", async () => {
  const ctx = await startServer();
  try {
    const response = await fetch(`${ctx.baseUrl}/health`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
    assert.equal(response.headers.get("cache-control"), "no-store");
  } finally {
    await ctx.close();
  }
});

test("GET /health возвращает 503, когда проверка БД не проходит", async () => {
  const ctx = await startServer({
    health: {
      check: async () => false,
    },
  });
  try {
    const response = await fetch(`${ctx.baseUrl}/health`);

    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      status: "error",
      error: "database unavailable",
    });
  } finally {
    await ctx.close();
  }
});

test("CachedHealthCheck кэширует успешный результат", async () => {
  let calls = 0;
  const health = new CachedHealthCheck(async () => {
    calls += 1;
  }, 60_000);

  assert.equal(await health.check(), true);
  assert.equal(await health.check(), true);
  assert.equal(calls, 1);
});

test("CachedHealthCheck кэширует ошибку проверки", async () => {
  let calls = 0;
  const health = new CachedHealthCheck(async () => {
    calls += 1;
    throw new Error("database unavailable");
  }, 60_000);

  assert.equal(await health.check(), false);
  assert.equal(await health.check(), false);
  assert.equal(calls, 1);
});

test("createDbHealthCheck завершается ошибкой при таймауте", async () => {
  const health = new CachedHealthCheck(
    createDbHealthCheck(() => new Promise(() => {}), 10),
    60_000,
  );

  assert.equal(await health.check(), false);
});

test("GET /health ограничивает частоту запросов с одного IP", async () => {
  const ctx = await startServer();
  try {
    for (let i = 0; i < HEALTH_RATE_LIMIT; i += 1) {
      const response = await fetch(`${ctx.baseUrl}/health`, {
        headers: { "x-forwarded-for": "203.0.113.60" },
      });
      assert.equal(response.status, 200);
      await response.text();
    }

    const blocked = await fetch(`${ctx.baseUrl}/health`, {
      headers: { "x-forwarded-for": "203.0.113.60" },
    });
    assert.equal(blocked.status, 429);
    assert.deepEqual(await blocked.json(), { error: "too many requests" });
    const retryAfter = Number(blocked.headers.get("retry-after"));
    assert.ok(Number.isInteger(retryAfter));
    assert.ok(retryAfter > 0);

    const otherIp = await fetch(`${ctx.baseUrl}/health`, {
      headers: { "x-forwarded-for": "203.0.113.61" },
    });
    assert.equal(otherIp.status, 200);
    await otherIp.text();
  } finally {
    await ctx.close();
  }
});

test("POST/GET/DELETE /webhooks управляет webhook-URL пользователя", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);

    const created = await postJson(
      `${ctx.baseUrl}/webhooks`,
      { url: "https://webhook.example/hook" },
      token,
    );
    assert.equal(created.status, 201);
    const webhook = await created.json();
    assert.equal(webhook.url, "https://webhook.example/hook");
    assert.match(webhook.secret, /^[0-9a-f]{64}$/);
    assert.ok(Number.isInteger(webhook.id));
    assert.ok(Number.isFinite(Date.parse(webhook.createdAt)));

    const listed = await fetch(`${ctx.baseUrl}/webhooks`, {
      headers: authHeaders(token),
    });
    assert.equal(listed.status, 200);
    const items = await listed.json();
    assert.equal(items.length, 1);
    assert.equal(items[0].url, "https://webhook.example/hook");
    assert.equal("secret" in items[0], false);

    const removed = await fetch(`${ctx.baseUrl}/webhooks/${webhook.id}`, {
      method: "DELETE",
      headers: authHeaders(token),
    });
    assert.equal(removed.status, 204);
    await removed.text();

    const after = await fetch(`${ctx.baseUrl}/webhooks`, {
      headers: authHeaders(token),
    });
    assert.deepEqual(await after.json(), []);

    const missing = await fetch(`${ctx.baseUrl}/webhooks/${webhook.id}`, {
      method: "DELETE",
      headers: authHeaders(token),
    });
    assert.equal(missing.status, 404);
    await missing.text();
  } finally {
    await ctx.close();
  }
});

test("POST /webhooks проверяет URL, дубликаты и лимит", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);

    const invalid = await postJson(
      `${ctx.baseUrl}/webhooks`,
      { url: "not-a-url" },
      token,
    );
    assert.equal(invalid.status, 400);
    await invalid.text();

    const credentials = await postJson(
      `${ctx.baseUrl}/webhooks`,
      { url: "https://user:password@webhook.example/hook" },
      token,
    );
    assert.equal(credentials.status, 400);
    assert.deepEqual(await credentials.json(), {
      error: "webhook URL must not contain credentials",
    });

    const first = await postJson(
      `${ctx.baseUrl}/webhooks`,
      { url: "https://webhook.example/0" },
      token,
    );
    assert.equal(first.status, 201);
    await first.text();

    const duplicate = await postJson(
      `${ctx.baseUrl}/webhooks`,
      { url: "https://webhook.example/0" },
      token,
    );
    assert.equal(duplicate.status, 409);
    assert.deepEqual(await duplicate.json(), {
      error: "webhook already exists",
    });

    for (let i = 1; i < 5; i += 1) {
      const created = await postJson(
        `${ctx.baseUrl}/webhooks`,
        { url: `https://webhook.example/${i}` },
        token,
      );
      assert.equal(created.status, 201);
      await created.text();
    }

    const sixth = await postJson(
      `${ctx.baseUrl}/webhooks`,
      { url: "https://webhook.example/5" },
      token,
    );
    assert.equal(sixth.status, 409);
    assert.deepEqual(await sixth.json(), {
      error: "webhook limit reached",
    });
  } finally {
    await ctx.close();
  }
});

test("Создание и удаление ссылки создают webhook-доставки", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);
    const created = await postJson(
      `${ctx.baseUrl}/webhooks`,
      { url: "https://webhook.example/hook" },
      token,
    );
    assert.equal(created.status, 201);
    const webhook = await created.json();

    const linkCreated = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://example.org", title: "Example" },
      token,
    );
    assert.equal(linkCreated.status, 201);
    const link = await linkCreated.json();

    let deliveries = await fetch(
      `${ctx.baseUrl}/webhooks/${webhook.id}/deliveries`,
      { headers: authHeaders(token) },
    );
    assert.equal(deliveries.status, 200);
    let items = await deliveries.json();
    assert.equal(items.length, 1);
    assert.equal(items[0].eventType, "link.created");
    assert.equal(items[0].status, "pending");
    assert.equal(items[0].payload.type, "link.created");
    assert.equal(items[0].payload.data.link.id, link.id);
    assert.equal(items[0].payload.data.link.url, "https://example.org");
    assert.equal(items[0].payload.data.link.title, "Example");

    const linkDeleted = await fetch(`${ctx.baseUrl}/links/${link.id}`, {
      method: "DELETE",
      headers: authHeaders(token),
    });
    assert.equal(linkDeleted.status, 204);
    await linkDeleted.text();

    deliveries = await fetch(
      `${ctx.baseUrl}/webhooks/${webhook.id}/deliveries`,
      { headers: authHeaders(token) },
    );
    assert.equal(deliveries.status, 200);
    items = await deliveries.json();
    assert.equal(items.length, 2);
    assert.equal(items[0].eventType, "link.deleted");
    assert.equal(items[0].payload.type, "link.deleted");
    assert.equal(items[0].payload.data.link.id, link.id);
    assert.notEqual(items[0].eventId, items[1].eventId);
  } finally {
    await ctx.close();
  }
});

test("GET /webhooks/:id/deliveries проверяет владельца webhook", async () => {
  const ctx = await startServer();
  try {
    const owner = await authUser(ctx, "owner@example.com");
    const other = await authUser(ctx, "other@example.com");
    const created = await postJson(
      `${ctx.baseUrl}/webhooks`,
      { url: "https://webhook.example/hook" },
      owner.token,
    );
    assert.equal(created.status, 201);
    const webhook = await created.json();

    const deliveries = await fetch(
      `${ctx.baseUrl}/webhooks/${webhook.id}/deliveries`,
      { headers: authHeaders(other.token) },
    );
    assert.equal(deliveries.status, 404);
    await deliveries.text();
  } finally {
    await ctx.close();
  }
});

test("Webhooks ограничивают частоту запросов с одного IP", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);
    const headers = {
      ...authHeaders(token),
      "x-forwarded-for": "203.0.113.70",
    };

    for (let i = 0; i < WEBHOOK_RATE_LIMIT; i += 1) {
      const response = await fetch(`${ctx.baseUrl}/webhooks`, { headers });
      assert.equal(response.status, 200);
      await response.text();
    }

    const blocked = await fetch(`${ctx.baseUrl}/webhooks`, { headers });
    assert.equal(blocked.status, 429);
    assert.deepEqual(await blocked.json(), { error: "too many requests" });
    const retryAfter = Number(blocked.headers.get("retry-after"));
    assert.ok(Number.isInteger(retryAfter));
    assert.ok(retryAfter > 0);

    const otherIp = await fetch(`${ctx.baseUrl}/webhooks`, {
      headers: {
        ...authHeaders(token),
        "x-forwarded-for": "203.0.113.71",
      },
    });
    assert.equal(otherIp.status, 200);
    await otherIp.text();
  } finally {
    await ctx.close();
  }
});

test("POST/DELETE /links ограничивают частоту запросов с одного IP", async () => {
  const ctx = await startServer();
  try {
    const { token } = await authUser(ctx);

    for (let i = 0; i < LINK_MUTATION_RATE_LIMIT; i += 1) {
      const response = await postJson(
        `${ctx.baseUrl}/links`,
        { url: `https://example.org/${i}` },
        token,
        { "x-forwarded-for": "203.0.113.80" },
      );
      assert.equal(response.status, 201);
      await response.text();
    }

    const blocked = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://example.org/blocked" },
      token,
      { "x-forwarded-for": "203.0.113.80" },
    );
    assert.equal(blocked.status, 429);
    assert.deepEqual(await blocked.json(), { error: "too many requests" });
    const retryAfter = Number(blocked.headers.get("retry-after"));
    assert.ok(Number.isInteger(retryAfter));
    assert.ok(retryAfter > 0);

    const otherIp = await postJson(
      `${ctx.baseUrl}/links`,
      { url: "https://example.org/other-ip" },
      token,
      { "x-forwarded-for": "203.0.113.81" },
    );
    assert.equal(otherIp.status, 201);
    await otherIp.text();
  } finally {
    await ctx.close();
  }
});
