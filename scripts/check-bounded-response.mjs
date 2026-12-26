#!/usr/bin/env node
// Every file that calls a model server, or fetches an address somebody else
// chose, reads the reply through a byte limit.
//
// `response.json()` buffers whatever arrives. Four call sites did it — the
// search embedder, the worker's, the reranker and the refusal reader — and a
// fifth, the client metadata fetch, had its own bounded reader nothing else
// used. The subject is discovered: any source file that calls `egressFetch` or
// builds a route under a configured endpoint with `endpointUrl`.

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = process.argv[2] ?? new URL('..', import.meta.url).pathname

function sources(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '__tests__'].includes(entry.name)) continue
    const at = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sources(at))
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(at)
  }
  return out
}

const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\n]*/g, '')

// Any use counts, not only a call: `options.fetch ?? egressFetch` is one. The
// files that declare or re-export the two are not callers.
const subjects = sources(join(root, 'packages')).filter((file) => {
  const code = stripComments(readFileSync(file, 'utf8')).replace(/^(import|export)\b[\s\S]*?from '[^']+'/gm, '')
  return /(?<!function )\b(egressFetch|endpointUrl)\b/.test(code)
})

const problems = []
for (const file of subjects) {
  stripComments(readFileSync(file, 'utf8'))
    .split('\n')
    .forEach((line) => {
      if (/\b\w*[rR]es(ponse)?\b\s*\.\s*(json|text|arrayBuffer|blob|bytes)\(\)/.test(line)) {
        problems.push(`${relative(root, file)}: unbounded read: ${line.trim()}`)
      }
    })
}

if (subjects.length === 0) problems.push('found no file calling egressFetch or endpointUrl: nothing was checked')

if (problems.length > 0) {
  for (const problem of problems) console.error(`::error::${problem}`)
  console.error("::error::Read it with boundedJson or readBounded from '@nacre.work/core' (packages/core/bounded.ts).")
  process.exit(1)
}
console.log(`bounded responses: ${subjects.length} files call out, none reads a reply unbounded`)
