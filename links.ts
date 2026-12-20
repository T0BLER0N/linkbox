import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";

type Link = { id: number; url: string; title: string };

class LinkStore {
  #file: string;
  #links: Link[] = [];

  constructor(file: string) {
    this.#file = file;
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.#file, "utf8");
      this.#links = JSON.parse(raw);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  #nextId(): number {
    const maxId = this.#links.reduce((max, link) => Math.max(max, link.id), 0);
    return maxId + 1;
  }

  all(): Link[] {
    return this.#links.map((link) => ({ ...link }));
  }

  async add(url: string, title = ""): Promise<Link> {
    const link = { id: this.#nextId(), url, title };
    this.#links.push(link);
    await writeFile(this.#file, JSON.stringify(this.#links, null, 2));
    return link;
  }

  async remove(id: number): Promise<boolean> {
    const index = this.#links.findIndex((link) => link.id === id);
    if (index === -1) return false;
    this.#links.splice(index, 1);
    await writeFile(this.#file, JSON.stringify(this.#links, null, 2));
    return true;
  }
}

const store = new LinkStore("links.json");

const server = createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/links") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(store.all()));
      return;
    }

    if (req.method === "POST" && req.url === "/links") {
      let body = "";
      for await (const chunk of req) body += chunk;

      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.statusCode = 400;
        res.end("invalid JSON body");
        return;
      }

      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        res.statusCode = 400;
        res.end("request body must be a JSON object");
        return;
      }

      const { url, title } = parsed as { url?: unknown; title?: unknown };
      if (typeof url !== "string" || url.trim() === "") {
        res.statusCode = 400;
        res.end("`url` must be a non-empty string");
        return;
      }

      if (title !== undefined && typeof title !== "string") {
        res.statusCode = 400;
        res.end("`title` must be a string");
        return;
      }

      const link = await store.add(url, title);
      res.statusCode = 201;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(link));
      return;
    }

    if (req.method === "DELETE") {
      const match = /^\/links\/(\d+)$/.exec(req.url ?? "");
      if (match) {
        const id = Number(match[1]);
        const removed = await store.remove(id);
        if (removed) {
          res.statusCode = 204;
          res.end();
        } else {
          res.statusCode = 404;
          res.end("link not found");
        }
        return;
      }
    }

    res.statusCode = 404;
    res.end("not found");
  } catch (err) {
    console.error(err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end("internal server error");
    } else {
      res.end();
    }
  }
});

await store.load();
server.listen(3000, () => console.log("http://localhost:3000"));
