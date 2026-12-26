import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./src/app.ts";
import { LinkStore } from "./src/store.ts";

type StartOptions = {
  seed?: unknown;
  unwritableFile?: boolean;
};

async function startServer(options: StartOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), "linkbox-api-"));
  const file = options.unwritableFile
    ? join(dir, "missing", "links.json")
    : join(dir, "links.json");

  if (options.seed !== undefined) {
    await writeFile(file, JSON.stringify(options.seed), "utf8");
  }

  const store = new LinkStore(file);
  await store.load();

  const server = createServer(createApp(store));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    file,
    store,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await rm(dir, { recursive: true, force: true });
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

test("GET /links возвращает загруженные ссылки", async () => {
  const seed = [
    { id: 1, url: "https://example.com", title: "Example" },
    { id: 4, url: "https://example.org", title: "" },
  ];
  const ctx = await startServer({ seed });
  try {
    const response = await fetch(`${ctx.baseUrl}/links`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), seed);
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
  const seed = [
    { id: 1, url: "https://one.example", title: "" },
    { id: 2, url: "https://two.example", title: "" },
  ];
  const ctx = await startServer({ seed });
  try {
    const response = await fetch(`${ctx.baseUrl}/links/1`, {
      method: "DELETE",
    });

    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");

    const list = await (await fetch(`${ctx.baseUrl}/links`)).json();
    assert.deepEqual(list, [
      { id: 2, url: "https://two.example", title: "" },
    ]);
    assert.deepEqual(JSON.parse(await readFile(ctx.file, "utf8")), list);
  } finally {
    await ctx.close();
  }
});

test("DELETE /links/:id возвращает 404 для несуществующего id", async () => {
  const seed = [{ id: 1, url: "https://one.example", title: "" }];
  const ctx = await startServer({ seed });
  try {
    const response = await fetch(`${ctx.baseUrl}/links/999`, {
      method: "DELETE",
    });

    assert.equal(response.status, 404);
    assert.equal(await response.text(), "link not found");
    assert.deepEqual(await ctx.store.all(), seed);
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

test("POST /links возвращает 500 при ошибке записи и сервер продолжает работать", async () => {
  const ctx = await startServer({ unwritableFile: true });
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
  } finally {
    console.error = originalConsoleError;
    await ctx.close();
  }
});
