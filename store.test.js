import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinkStore } from "./src/store.ts";

async function makeStore(t) {
  const dir = await mkdtemp(join(tmpdir(), "linkbox-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "links.json");
  return { dir, file, store: new LinkStore(file) };
}

test("load() не падает при отсутствии файла и оставляет пустое хранилище", async (t) => {
  const { store } = await makeStore(t);

  await store.load();

  assert.deepEqual(await store.all(), []);
});

test("load() загружает ссылки из JSON-файла", async (t) => {
  const { file, store } = await makeStore(t);
  const seeded = [
    { id: 1, url: "https://example.com", title: "Example" },
    { id: 3, url: "https://example.org", title: "" },
  ];
  await writeFile(file, JSON.stringify(seeded), "utf8");

  await store.load();

  assert.deepEqual(await store.all(), seeded);
});

test("load() отклоняет промис при некорректном JSON", async (t) => {
  const { file, store } = await makeStore(t);
  await writeFile(file, "{broken", "utf8");

  await assert.rejects(store.load(), SyntaxError);
});

test("all() возвращает копии массива и ссылок", async (t) => {
  const { store } = await makeStore(t);
  await store.add("https://example.com");

  const links = await store.all();
  links.push({ id: 99, url: "https://changed.example", title: "Changed" });
  links[0].url = "https://changed.example";
  links[0].title = "Changed";

  assert.deepEqual(await store.all(), [
    { id: 1, url: "https://example.com", title: "" },
  ]);
});

test("add() назначает id 1, пустой title и записывает ссылку в файл", async (t) => {
  const { file, store } = await makeStore(t);

  const link = await store.add("https://example.com");

  assert.deepEqual(link, { id: 1, url: "https://example.com", title: "" });
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [link]);
});

test("add() сохраняет переданный title", async (t) => {
  const { file, store } = await makeStore(t);

  const link = await store.add("https://example.com", "Example");

  assert.deepEqual(link, {
    id: 1,
    url: "https://example.com",
    title: "Example",
  });
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [link]);
});

test("add() назначает id на 1 больше максимального существующего", async (t) => {
  const { file, store } = await makeStore(t);
  await writeFile(
    file,
    JSON.stringify([
      { id: 2, url: "https://two.example", title: "" },
      { id: 5, url: "https://five.example", title: "" },
    ]),
    "utf8",
  );
  await store.load();

  const link = await store.add("https://new.example");

  assert.equal(link.id, 6);
});

test("add() после удаления максимального id снова использует max + 1", async (t) => {
  const { file, store } = await makeStore(t);
  await writeFile(
    file,
    JSON.stringify([
      { id: 1, url: "https://one.example", title: "" },
      { id: 2, url: "https://two.example", title: "" },
    ]),
    "utf8",
  );
  await store.load();

  assert.equal(await store.remove(2), true);
  const link = await store.add("https://new.example");

  assert.equal(link.id, 2);
});

test("remove() удаляет ссылку из памяти и файла", async (t) => {
  const { file, store } = await makeStore(t);
  const first = await store.add("https://one.example");
  const second = await store.add("https://two.example");

  const removed = await store.remove(first.id);

  assert.equal(removed, true);
  assert.deepEqual(await store.all(), [second]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [second]);
});

test("remove() возвращает false для несуществующего id и не меняет файл", async (t) => {
  const { file, store } = await makeStore(t);
  const link = await store.add("https://one.example");
  const before = await readFile(file, "utf8");

  const removed = await store.remove(999);

  assert.equal(removed, false);
  assert.deepEqual(await store.all(), [link]);
  assert.equal(await readFile(file, "utf8"), before);
});

test("remove() последней ссылки оставляет пустой список и пустой JSON-массив", async (t) => {
  const { file, store } = await makeStore(t);
  const link = await store.add("https://one.example");

  assert.equal(await store.remove(link.id), true);
  assert.deepEqual(await store.all(), []);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), []);
});
