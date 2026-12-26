import type { PoolClient } from 'pg'

/**
 * Every reset link of this account that has not been used stops working.
 *
 * A link is another way to set the password, so whatever sets one — or ends the
 * account's access — has to end it too: somebody changing a password they
 * believe is known is not expecting an hour-old link to overwrite it.
 */
export async function spendResetTokens(client: PoolClient, orgId: string, userId: string): Promise<void> {
  await client.query(
    `UPDATE password_reset_tokens SET used_at = now()
      WHERE org_id = $1 AND user_id = $2 AND used_at IS NULL`,
    [orgId, userId],
  )
}
