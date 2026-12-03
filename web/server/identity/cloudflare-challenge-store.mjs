// The schema is provisioned separately before this store is used.
export function createCloudflareChallengeStore(db) {
  return {
    async insert({ id, address, message, expiresAt }) {
      await db
        .prepare(
          "INSERT INTO owner_challenges (id, address, message, expires_at) VALUES (?, ?, ?, ?)"
        )
        .bind(id, address, message, expiresAt)
        .run()
    },
    async find(id) {
      return db
        .prepare("SELECT * FROM owner_challenges WHERE id = ?")
        .bind(id)
        .first()
    },
    async consume(id, now) {
      const result = await db
        .prepare(
          "UPDATE owner_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND expires_at > ?"
        )
        .bind(now, id, now)
        .run()
      return result.meta.changes === 1
    },
  }
}
