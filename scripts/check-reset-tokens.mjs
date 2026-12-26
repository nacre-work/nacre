#!/usr/bin/env node
// Whatever writes a password ends the account's outstanding reset links.
//
// A link is a second way to set the password, and each writer had to remember
// that on its own: a change, an administrator's reset and the redemption. The
// sign-in path's rehash stores the same password under new parameters and is
// the one exemption.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = join(process.argv[2] ?? new URL('..', import.meta.url).pathname, 'packages/api/src')
const WRITE = /UPDATE users SET password_hash[^']*/g
const REHASH = 'UPDATE users SET password_hash = $1 WHERE id = $2 AND password_hash = $3'
/** How far after the statement the call may sit: the same transaction's next lines. */
const NEAR = 500

const problems = []
let writes = 0
for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
  const text = readFileSync(join(dir, file), 'utf8')
  for (const match of text.matchAll(WRITE)) {
    if (match[0] === REHASH) continue
    writes += 1
    if (!text.slice(match.index, match.index + NEAR).includes('spendResetTokens(')) {
      const line = text.slice(0, match.index).split('\n').length
      problems.push(`${file}:${String(line)}: a password is written and its reset links are left live`)
    }
  }
}
if (writes === 0) problems.push('found no password write: nothing was checked')

if (problems.length > 0) {
  for (const problem of problems) console.error(`::error::${problem}`)
  process.exit(1)
}
console.log(`reset tokens: ${writes} password writes, each ends the outstanding links`)
