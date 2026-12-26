import type { PoolClient } from 'pg'

import { endDelegatedConnections } from './oauth-store.js'

/**
 * What ends when somebody's credential, or account, stops being theirs.
 *
 * Every statement here runs in the caller's transaction, after the write to
 * the `users` row that occasions it. That order matters: the row lock that
 * write takes is what a refresh in flight waits on, so the revocation's own
 * statement sees the token the refresh inserted.
 */

/** Every console and SDK session of one person. */
export async function revokeRefreshTokens(client: PoolClient, orgId: string, userId: string): Promise<void> {
  await client.query(
    `UPDATE refresh_tokens SET revoked_at = now()
      WHERE org_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
    [orgId, userId],
  )
}

/**
 * The password was changed, reset or recovered: every session ends, and every
 * application connected to act as this person is disconnected.
 *
 * One function for the three paths that write a password, because they had
 * already drifted once — a reset that revoked nothing beside two that did.
 */
export async function endAccessOnPasswordChange(
  client: PoolClient,
  orgId: string,
  userId: string,
  actor: { readonly type: string; readonly id: string },
): Promise<void> {
  await revokeRefreshTokens(client, orgId, userId)
  await endDelegatedConnections(client, orgId, userId, actor)
}
