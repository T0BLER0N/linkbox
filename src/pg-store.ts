import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import type { Link } from "./store.ts";

export class PgLinkStore {
  #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async load(): Promise<void> {
    const schema = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
    await this.#pool.query(schema);
  }

  async all(): Promise<Link[]> {
    const { rows } = await this.#pool.query<Link>(
      "SELECT id, url, title FROM links ORDER BY id",
    );
    return rows;
  }

  async add(url: string, title = ""): Promise<Link> {
    const { rows } = await this.#pool.query<Link>(
      "INSERT INTO links (url, title) VALUES ($1, $2) RETURNING id, url, title",
      [url, title],
    );
    return rows[0];
  }

  async remove(id: number): Promise<boolean> {
    const result = await this.#pool.query("DELETE FROM links WHERE id = $1", [id]);
    return (result.rowCount ?? 0) > 0;
  }
}
