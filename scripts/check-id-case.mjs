#!/usr/bin/env node
// An id is compared with a deny list by `includesId`, and every id that arrives
// from outside is put in one spelling first.
//
// Postgres matches a `uuid` column in either case, so a capitalised id found
// its row while `plan.deniedDocs.includes(...)` did not find it on the list —
// and a document somebody was explicitly denied was served. Six comparisons,
// each of which had to remember. The resolver (packages/core/authz) compares
// the database's ids with the database's ids and is not asked.

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = process.argv[2] ?? new URL('..', import.meta.url).pathname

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
let comparisons = 0
for (const file of sources(join(root, 'packages'))) {
  const name = relative(root, file)
  if (name.startsWith('packages/core/authz/')) continue
  const text = readFileSync(file, 'utf8')
  comparisons += (text.match(/includesId\([^)]*\b(deniedDocs|extraDocs|denied)\b/g) ?? []).length
  for (const match of text.matchAll(/\b(deniedDocs|extraDocs)\s*\??\.\s*(includes|indexOf|some|find)\(/g)) {
    problems.push(`${name}: ${match[1]}.${match[2]}() compares ids as typed; use includesId`)
  }
}

// The two doors an id comes through as text somebody typed.
for (const [name, shape] of [
  ['packages/api/src/server.ts', /canonicalId\(decodeURIComponent\(/],
  ['packages/mcp/src/services.ts', /canonicalId\(args\.document_id\)/],
]) {
  if (!shape.test(readFileSync(join(root, name), 'utf8'))) {
    problems.push(`${name}: the id a caller typed is no longer put in its one spelling`)
  }
}
if (comparisons === 0) problems.push('found no includesId comparison: nothing was checked')

if (problems.length > 0) {
  for (const problem of problems) console.error(`::error::${problem}`)
  process.exit(1)
}
console.log(`id case: ${comparisons} deny-list comparisons, none by spelling`)
