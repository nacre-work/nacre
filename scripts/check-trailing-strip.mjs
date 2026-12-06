#!/usr/bin/env node
/**
 * No regular expression strips a run of one character off the end of a string.
 *
 * ## The defect
 *
 * `url.replace(/\/+$/, '')` was the spelling of "drop the trailing slashes" in
 * nineteen places across five packages, and it is quadratic. The expression is
 * not anchored at the start, so the engine tries it from every position; on a
 * long run of the character followed by anything else, each attempt consumes
 * the rest of the run and fails at `$`. 50,000 slashes and an `x` held the only
 * thread a Node process has for four seconds — measured, because the idiom
 * looks far too simple to backtrack. One of the nineteen read the pathname of the
 * RFC 8707 resource indicator a consent carries, which any signed-in member can send.
 *
 * Code scanning named ten of them. The fix is `trimTrailing`, a loop, in
 * the core and in the SDK (which may not import the core), and this check is
 * what keeps the twentieth from being written the old way — a property in N
 * places, with nothing that knew N, is what this repository writes checks for.
 *
 * ## What it asks
 *
 * A regular expression literal whose whole body, or whose last alternative, is
 * one atom — a character, an escape or a class — quantified with `+` or `*` and
 * then `$`. A bounded quantifier (`/={1,2}$/`, base64 padding) is linear and is
 * not this shape.
 *
 * ## What it cannot see
 *
 * Every other way to write a polynomial expression. The two others code
 * scanning found here — an email rule with two groups that could each take a
 * dot, and a dotted quad matched from inside a run of digits — are pinned by
 * their own tests at a size where the quadratic version takes seconds.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const SKIP = new Set(['node_modules', 'dist', 'coverage', '.turbo'])

function sources(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) out.push(...sources(path))
    else if (/\.(?:ts|tsx|mjs|js)$/.test(entry) && !entry.endsWith('.d.ts')) out.push(path)
  }
  return out
}

const files = ['packages', 'scripts'].flatMap((dir) => sources(join(root, dir)))

const ATOM = String.raw`(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^\\/\[\n|()*+?{])`
const IDIOM = new RegExp(String.raw`(?:(?<=[(=,:!&|?;{}\[\s])\/|\|)${ATOM}[+*]\$\/[dgimsuvy]*`)

const DEFINITIONS = ['packages/core/text/trim.ts', 'packages/sdk/src/trim.ts']
const problems = []
const bodies = new Set()

for (const definition of DEFINITIONS) {
  let text
  try {
    text = readFileSync(join(root, definition), 'utf8')
  } catch {
    problems.push(`${definition} is gone. The replacement this check points at has to exist.`)
    continue
  }
  const body = /export function trimTrailing\b[\s\S]*?\n\}\n/.exec(text)
  if (body === null) {
    problems.push(`${definition} no longer exports \`trimTrailing\`, which every refusal here names.`)
  } else bodies.add(body[0])
}
// Two copies because the SDK may not import the core, and two copies are only
// safe while something compares them.
if (bodies.size > 1) {
  problems.push(`\`trimTrailing\` differs between ${DEFINITIONS.join(' and ')}. Keep the two the same.`)
}

let scanned = 0
for (const file of files) {
  const name = relative(root, file)
  if (name === 'scripts/check-trailing-strip.mjs') continue
  scanned += 1
  // Comments go first, keeping line numbers: the defect is quoted in several of
  // them, which is how this check would otherwise refuse its own documentation.
  const source = readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, (b) => b.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\'"`])\/\/[^\n]*/g, (b, lead) => lead + ' '.repeat(b.length - lead.length))
  source.split('\n').forEach((line, index) => {
    const found = IDIOM.exec(line)
    if (found === null) return
    problems.push(
      `${name}:${String(index + 1)} strips a trailing run with \`${found[0].replace(/^\|/, '/…|')}\`, ` +
        'which is quadratic in the length of that run: unanchored, it is tried from every position ' +
        'and each attempt fails at `$`. Use `trimTrailing` (from `@nacre.work/core`, or ' +
        '`@nacre.work/sdk` where the core cannot be imported), or bound the quantifier.',
    )
  })
}

if (scanned === 0) {
  console.error('::error::scanned no files. A check with nothing to hold must not report green.')
  process.exit(1)
}

if (problems.length > 0) {
  for (const problem of problems) process.stderr.write(`::error::${problem}\n`)
  process.stderr.write(`\n${String(problems.length)} problem(s).\n`)
  process.exit(1)
}

process.stdout.write(`no trailing-run regular expression in ${String(scanned)} file(s).\n`)
