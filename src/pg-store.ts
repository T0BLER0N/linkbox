import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import type { Link } from "./types.ts";

export class PgLinkStore {
  #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async load(): Promise<void> {
    const schema = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
    await this.#pool.query(schema);
  }

  async all(userId: number): Promise<Link[]> {
    const { rows } = await this.#pool.query<Link>(
      `SELECT id, url, title
       FROM links
       WHERE user_id = $1
       ORDER BY id`,
      [userId],
    );
    return rows;
  }

  async add(userId: number, url: string, title = ""): Promise<Link> {
    const { rows } = await this.#pool.query<Link>(
      `INSERT INTO links (user_id, url, title)
       VALUES ($1, $2, $3)
       RETURNING id, url, title`,
      [userId, url, title],
    );
    return rows[0];
  }

  async remove(userId: number, id: number): Promise<boolean> {
    const result = await this.#pool.query(
      "DELETE FROM links WHERE id = $1 AND user_id = $2",
      [id, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }
}
