import type { Pool } from "pg";

export class PgSessionStore {
  #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async create(tokenHash: string, userId: number, ttlDays: number): Promise<void> {
    await this.#pool.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at)
       VALUES ($1, $2, now() + ($3 * interval '1 day'))`,
      [tokenHash, userId, ttlDays],
    );
  }

  async findUserId(tokenHash: string): Promise<number | null> {
    const { rows } = await this.#pool.query<{ user_id: number }>(
      `SELECT user_id
       FROM sessions
       WHERE token_hash = $1 AND expires_at > now()`,
      [tokenHash],
    );
    return rows[0]?.user_id ?? null;
  }

  async remove(tokenHash: string): Promise<boolean> {
    const result = await this.#pool.query(
      "DELETE FROM sessions WHERE token_hash = $1",
      [tokenHash],
    );
    return (result.rowCount ?? 0) > 0;
  }
}
