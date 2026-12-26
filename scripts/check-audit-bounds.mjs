#!/usr/bin/env node
// Every statement that writes the access log either bounds what it was handed
// or says why nothing it writes is a caller's text.
//
// `audit_events` is append-only and shared by every organization. A refused
// request recorded the layer name it was sent, whole, so one caller could grow
// that table by the body limit per request. The bound is in the writer
// (`boundAuditEvent`), and this asks every file holding an INSERT.

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = process.argv[2] ?? new URL('..', import.meta.url).pathname

/** Files whose values are the server's own, with how many statements that covers. */
const SERVER_VALUES = {
  'packages/api/src/oauth-store.ts': {
    statements: 2,
    reason: 'the two revocations: ids, a catalogued action and fixed sentences',
  },
  'packages/worker/src/adapters.ts': {
    statements: 1,
    reason: 'proposal expiry: written by SQL from columns of rows already stored',
  },
  'packages/worker/src/notify.ts': {
    statements: 2,
    reason: 'notification outcomes: ids, stored recipients and an error cut to 200',
  },
}

function sources(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '__tests__'].includes(entry.name)) continue
    const at = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sources(at))
    else if (entry.name.endsWith('.ts')) out.push(at)
  }
  return out
}

const problems = []
let total = 0
const seen = new Set()
for (const file of sources(join(root, 'packages'))) {
  const text = readFileSync(file, 'utf8')
  const count = (text.match(/INSERT INTO audit_events/g) ?? []).length
  if (count === 0) continue
  const name = relative(root, file)
  seen.add(name)
  total += count
  const exempt = SERVER_VALUES[name]
  if (exempt !== undefined) {
    if (count !== exempt.statements) {
      problems.push(`${name}: ${count} audit INSERTs, the exemption argues for ${exempt.statements}`)
    }
  } else if (count !== 1 || !/\bboundAuditEvent\(/.test(text)) {
    problems.push(`${name}: writes the access log without boundAuditEvent`)
  }
}
for (const name of Object.keys(SERVER_VALUES)) {
  if (!seen.has(name)) problems.push(`${name}: exempted and writes no audit event; remove the entry`)
}
if (total === 0) problems.push('found no INSERT INTO audit_events: nothing was checked')

if (problems.length > 0) {
  for (const problem of problems) console.error(`::error::${problem}`)
  process.exit(1)
}
console.log(`audit bounds: ${total} INSERTs in ${seen.size} files, each bounded or argued for`)
