import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import { createApp, type LinkStoreLike } from "../src/app.ts";
import { PgLinkStore } from "../src/pg-store.ts";
import { createTestPool, resetDb } from "./helpers.ts";

type StartOptions = {
  store?: LinkStoreLike;
};

async function startServer(options: StartOptions = {}) {
  let pool: Pool | undefined;
  let store: LinkStoreLike;

  if (options.store) {
    store = options.store;
  } else {
    pool = createTestPool();
    const pgStore = new PgLinkStore(pool);
    await pgStore.load();
    await resetDb(pool);
    store = pgStore;
  }

  const server = createServer(createApp(store));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    store,
    pool,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      if (pool) {
        await pool.end();
      }
    },
  };
}

function postJson(baseUrl: string, payload: unknown) {
  return fetch(`${baseUrl}/links`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}

test("GET /links возвращает 200, JSON-тип и пустой список", async () => {
  const ctx = await startServer();
  try {
    const response = await fetch(`${ctx.baseUrl}/links`);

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
    const first = await postJson(ctx.baseUrl, {
      url: "https://example.com",
      title: "Example",
    });
    assert.equal(first.status, 201);
    await first.text();

    const second = await postJson(ctx.baseUrl, {
      url: "https://example.org",
      title: "",
    });
    assert.equal(second.status, 201);
    await second.text();

    const response = await fetch(`${ctx.baseUrl}/links`);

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
    const pool = ctx.pool;
    if (!pool) {
      throw new Error("test pool is not initialized");
    }

    await pool.query(
      `INSERT INTO links (id, url, title)
       VALUES ($1, $2, $3), ($4, $5, $6)`,
      [10, "https://ten.example", "", 2, "https://two.example", ""],
    );

    const response = await fetch(`${ctx.baseUrl}/links`);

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
    const response = await postJson(ctx.baseUrl, {
      url: "https://example.com",
    });

    assert.equal(response.status, 201);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.deepEqual(await response.json(), {
      id: 1,
      url: "https://example.com",
      title: "",
    });

    const list = await (await fetch(`${ctx.baseUrl}/links`)).json();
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
    const first = await postJson(ctx.baseUrl, {
      url: "https://one.example",
    });
    assert.equal(first.status, 201);
    const firstLink = await first.json();
    assert.equal(firstLink.id, 1);

    const second = await postJson(ctx.baseUrl, {
      url: "https://two.example",
    });
    assert.equal(second.status, 201);
    const secondLink = await second.json();
    assert.equal(secondLink.id, 2);

    const deleted = await fetch(`${ctx.baseUrl}/links/2`, {
      method: "DELETE",
    });
    assert.equal(deleted.status, 204);
    await deleted.text();

    const third = await postJson(ctx.baseUrl, {
      url: "https://three.example",
    });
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
    const response = await postJson(ctx.baseUrl, {
      url: "https://example.com",
      title: "Example",
    });

    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), {
      id: 1,
      url: "https://example.com",
      title: "Example",
    });
    assert.deepEqual(await ctx.store.all(), [
      { id: 1, url: "https://example.com", title: "Example" },
    ]);
  } finally {
    await ctx.close();
  }
});

test("POST /links возвращает 400 при некорректном JSON", async () => {
  const ctx = await startServer();
  try {
    const response = await postJson(ctx.baseUrl, "{broken");

    assert.equal(response.status, 400);
    assert.equal(await response.text(), "invalid JSON body");
  } finally {
    await ctx.close();
  }
});

test("POST /links возвращает 400, если тело не является JSON-объектом", async () => {
  const ctx = await startServer();
  try {
    for (const body of ["[]", "null", "42", '"text"']) {
      const response = await postJson(ctx.baseUrl, body);

      assert.equal(response.status, 400);
      assert.equal(await response.text(), "request body must be a JSON object");
    }
  } finally {
    await ctx.close();
  }
});

test("POST /links возвращает 400 при отсутствующем или некорректном url", async () => {
  const ctx = await startServer();
  try {
    for (const payload of [
      {},
      { url: "" },
      { url: "   " },
      { url: 123 },
      { url: null },
    ]) {
      const response = await postJson(ctx.baseUrl, payload);

      assert.equal(response.status, 400);
      assert.equal(await response.text(), "`url` must be a non-empty string");
    }
  } finally {
    await ctx.close();
  }
});

test("POST /links возвращает 400 при title не строке", async () => {
  const ctx = await startServer();
  try {
    for (const title of [123, null, {}, []]) {
      const response = await postJson(ctx.baseUrl, {
        url: "https://example.com",
        title,
      });

      assert.equal(response.status, 400);
      assert.equal(await response.text(), "`title` must be a string");
    }
  } finally {
    await ctx.close();
  }
});

test("DELETE /links/:id удаляет существующую ссылку и возвращает 204", async () => {
  const ctx = await startServer();
  try {
    const first = await postJson(ctx.baseUrl, {
      url: "https://one.example",
      title: "",
    });
    assert.equal(first.status, 201);
    await first.text();

    const second = await postJson(ctx.baseUrl, {
      url: "https://two.example",
      title: "",
    });
    assert.equal(second.status, 201);
    await second.text();

    const response = await fetch(`${ctx.baseUrl}/links/1`, {
      method: "DELETE",
    });

    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");

    const list = await (await fetch(`${ctx.baseUrl}/links`)).json();
    assert.deepEqual(list, [
      { id: 2, url: "https://two.example", title: "" },
    ]);
    assert.deepEqual(await ctx.store.all(), list);
  } finally {
    await ctx.close();
  }
});

test("DELETE /links/:id возвращает 404 для несуществующего id", async () => {
  const ctx = await startServer();
  try {
    const created = await postJson(ctx.baseUrl, {
      url: "https://one.example",
      title: "",
    });
    const link = await created.json();

    const response = await fetch(`${ctx.baseUrl}/links/999`, {
      method: "DELETE",
    });

    assert.equal(response.status, 404);
    assert.equal(await response.text(), "link not found");
    assert.deepEqual(await ctx.store.all(), [link]);
  } finally {
    await ctx.close();
  }
});

test("неизвестные маршруты и методы возвращают 404 not found", async () => {
  const ctx = await startServer();
  try {
    const unknownRoute = await fetch(`${ctx.baseUrl}/unknown`);
    assert.equal(unknownRoute.status, 404);
    assert.equal(await unknownRoute.text(), "not found");

    const nonNumericId = await fetch(`${ctx.baseUrl}/links/abc`, {
      method: "DELETE",
    });
    assert.equal(nonNumericId.status, 404);
    assert.equal(await nonNumericId.text(), "not found");

    const wrongMethod = await fetch(`${ctx.baseUrl}/links`, {
      method: "PUT",
    });
    assert.equal(wrongMethod.status, 404);
    assert.equal(await wrongMethod.text(), "not found");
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
  const ctx = await startServer({ store: failingStore });
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    const response = await postJson(ctx.baseUrl, {
      url: "https://example.com",
    });

    assert.equal(response.status, 500);
    assert.equal(await response.text(), "internal server error");

    const next = await fetch(`${ctx.baseUrl}/links`);
    assert.equal(next.status, 200);
    assert.deepEqual(await next.json(), []);
  } finally {
    console.error = originalConsoleError;
    await ctx.close();
  }
});
