import type { Pool } from "pg";
import type { PublicUser, UserRecord } from "./types.ts";

export class PgUserStore {
  #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async create(email: string, passwordHash: string): Promise<PublicUser> {
    const { rows } = await this.#pool.query<PublicUser>(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email",
      [email, passwordHash],
    );
    return rows[0];
  }

  async findByEmail(email: string): Promise<UserRecord | null> {
    const { rows } = await this.#pool.query<UserRecord>(
      `SELECT id, email, password_hash AS "passwordHash"
       FROM users
       WHERE email = $1`,
      [email],
    );
    return rows[0] ?? null;
  }
}
