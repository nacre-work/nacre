import { withOrg, type OrgRole } from '@nacre.work/core'
import type { Pool } from 'pg'

import type { Accounts } from './auth.js'

/**
 * Whether the account behind a user's token may still act, and as what.
 *
 * The counterpart of `PostgresDelegations` for a token that is the person's
 * own, and uncached for the same reason: the answer changes when an
 * administrator acts. One read by primary key, inside `withOrg` — the
 * organization comes from the token.
 */
export class PostgresAccounts implements Accounts {
  constructor(
    private readonly pool: Pool,
    private readonly role?: string,
  ) {}

  async standing(orgId: string, userId: string): Promise<{ readonly role: OrgRole } | undefined> {
    return withOrg(
      this.pool,
      orgId,
      async (client) => {
        const { rows } = await client.query<{ role: OrgRole }>(
          `SELECT u.role FROM users u
             JOIN organizations o ON o.id = u.org_id
            WHERE u.org_id = $1 AND u.id = $2 AND u.disabled_at IS NULL AND o.deleted_at IS NULL`,
          [orgId, userId],
        )
        return rows[0]
      },
      this.role === undefined ? {} : { role: this.role },
    )
  }
}
