#!/usr/bin/env node
/**
 * Validate docker-compose.yml and pin what each profile contains.
 *
 * Compose accepts an unknown profile name silently and gives you the
 * unprofiled services, so `--profile minimial` starts a working stack and
 * nobody notices the typo. Asserting the exact service list per profile is what
 * turns that into a failure.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const COMPOSE = 'docker-compose.yml'
const REFERENCE = 'docs/config.md'

const EXPECTED = {
  minimal: ['api', 'mcp', 'migrate', 'parser', 'postgres', 'qdrant', 'redis', 'web', 'worker'],
  full: ['api', 'embedder', 'mcp', 'migrate', 'minio', 'minio-init', 'parser', 'postgres', 'qdrant', 'redis', 'reranker', 'web', 'worker'],
  airgapped: ['api', 'embedder', 'keycloak', 'mcp', 'migrate', 'parser', 'postgres', 'qdrant', 'redis', 'reranker', 'web', 'worker'],
  hosted: ['api', 'embedding-adapter', 'mcp', 'migrate', 'parser', 'postgres', 'qdrant', 'redis', 'web', 'worker'],
  demo: ['api', 'demo-embedder', 'demo-seed', 'mcp', 'migrate', 'parser', 'postgres', 'qdrant', 'redis', 'web', 'worker'],
}

/**
 * The one service that talks to somebody else's API, and the profile that
 * forbids talking to anyone.
 *
 * `airgapped`'s rule is no outbound connection at all — telemetry, update
 * checks and model downloads included. The embedding adapter's whole job is an
 * outbound connection, so the rule is kept by the service being **absent** from
 * that profile rather than switched off inside it. A service that is not there
 * cannot connect to anything; a runtime check on a URL is a check that has to
 * be right, and this repository has twice found one that was not.
 *
 * It is out of `minimal` and `full` too, and that is the same statement made
 * about consent rather than about airgapping: routing a model to a hosted
 * vendor means the text of an installation's documents leaves it, and nobody
 * should get that by typing the name of a profile that means "the typical
 * install".
 */
const ADAPTER = 'embedding-adapter'
const NO_ADAPTER = ['minimal', 'full', 'airgapped']

let failed = false

/**
 * ─── Every profile compose declares is one this check and the docs know ──────
 *
 * `EXPECTED` above is written by hand, and the loop below walks it — so a fifth
 * profile added to `docker-compose.yml` is pinned by nothing here and, since
 * the table in `docs/config.md` is also written by hand, described nowhere. It
 * would exist, work, and be invisible.
 *
 * That is not hypothetical in shape: an operator running `--profile full` was
 * silently not managing the embedding adapter, because the adapter is in
 * `hosted` and Compose says nothing about services outside the profiles it was
 * given — including ones that are currently running. The profiles being
 * discoverable is what makes them describable, and being described is the only
 * defence against that.
 */
{
  const declared = new Set()
  for (const found of readFileSync(COMPOSE, 'utf8').matchAll(/^\s{4}profiles:\s*\[(.*)\]/gm)) {
    for (const name of found[1].split(',')) declared.add(name.trim())
  }

  if (declared.size === 0) {
    console.error(
      `::error file=${COMPOSE}::no service declares a profile, so this check compared nothing.`,
    )
    failed = true
  }

  const documented = readFileSync(REFERENCE, 'utf8')
  for (const profile of [...declared].sort()) {
    if (!Object.hasOwn(EXPECTED, profile)) {
      console.error(
        `::error file=${COMPOSE}::\`${profile}\` is declared on a service and is not in this ` +
          "check's EXPECTED map, so nothing pins what it contains. Add it with its exact service " +
          'list.',
      )
      failed = true
    }
    if (!new RegExp(`^\\|\\s*\`${profile}\``, 'm').test(documented)) {
      console.error(
        `::error file=${REFERENCE}::\`${profile}\` is a Compose profile and has no row in the ` +
          'profile table. A profile nobody documented is one an operator meets by not naming it: ' +
          'the command succeeds and quietly manages a smaller stack than they think.',
      )
      failed = true
    }
  }

  // `minimal` is the other direction and is deliberately fine: no service
  // declares it, and naming it selects exactly the unprofiled set. It is a
  // label for "the default stack" rather than a profile, which is worth
  // knowing and is why this loop reads compose rather than EXPECTED.
}

for (const [profile, expected] of Object.entries(EXPECTED)) {
  const run = spawnSync('docker', ['compose', '--profile', profile, 'config', '--services'], {
    encoding: 'utf8',
  })

  if (run.status !== 0) {
    console.error(`::error::profile ${profile} does not resolve:\n${run.stderr}`)
    failed = true
    continue
  }

  const actual = run.stdout.trim().split('\n').map((s) => s.trim()).filter(Boolean).sort()
  const want = [...expected].sort()

  if (JSON.stringify(actual) !== JSON.stringify(want)) {
    console.error(`::error::profile ${profile}\n  expected: ${want.join(' ')}\n  actual:   ${actual.join(' ')}`)
    failed = true
    continue
  }

  console.log(`${profile}: ${actual.join(' ')}`)
}

// minimal must stay runnable on a laptop: no GPU, and nothing that has to pull
// a model before it can answer.
const minimal = EXPECTED.minimal
for (const heavy of ['embedder', 'reranker']) {
  if (minimal.includes(heavy)) {
    console.error(`::error::${heavy} is in minimal; that profile must run without a GPU`)
    failed = true
  }
}

// MinIO is AGPLv3. Keeping it out of the default path is a licensing decision,
// not a packaging preference — see docs/licensing.md.
if (minimal.includes('minio')) {
  console.error('::error::minio is AGPLv3 and must not be on the default path')
  failed = true
}

// The structural half of "off unless configured". Asserted against EXPECTED
// rather than only against the rendered profiles, so moving the adapter into a
// profile fails here even if somebody updates the list to match.
for (const profile of NO_ADAPTER) {
  if (EXPECTED[profile].includes(ADAPTER)) {
    console.error(
      `::error::${ADAPTER} is in ${profile}. Routing a model to a hosted vendor means the text ` +
        'of an installation\'s documents leaves it, so it belongs to the `hosted` profile and to ' +
        'no other — and `airgapped` keeps its rule by the service being absent rather than ' +
        'switched off, because a service that is not there cannot connect to anything.',
    )
    failed = true
  }
}
if (!EXPECTED.hosted.includes(ADAPTER)) {
  console.error(`::error::${ADAPTER} is in no profile, so this check now asserts nothing`)
  failed = true
} else if (!failed) {
  console.log(`${ADAPTER}: only in hosted, so airgapped stays airgapped by construction`)
}

/**
 * The MCP transport must reach a client with **no** pinned canonical URL.
 *
 * Unset, it builds its RFC 9728 document from the `Host` each client used,
 * which is what the identifier is meant to match. Pinned to `localhost` it
 * refuses every client that is not on the server's own machine — and the
 * refusal happens before a token is sent, so it reads as a broken server.
 *
 * This is a check rather than a comment because a comment is what it was.
 * `docker-compose.yml` explains at length why the `mcp` service sets no
 * `NACRE_MCP_CANONICAL_URL`, and `.env.example` set one — which reaches the
 * container regardless, since `env_file: .env` is on the shared anchor. The
 * service block was right, the stack was not, and nothing compared them.
 *
 * Rendered with `.env.example` **as `.env`**, because that is the file a person
 * copies and `env_file:` names `.env` literally. Reading either file alone is
 * exactly the mistake being guarded.
 *
 * In a scratch project directory rather than this one, so a developer's own
 * `.env` is neither read nor overwritten. `COMPOSE_ENV_FILES` is the wrong
 * lever and was the first attempt: it redirects interpolation and leaves
 * `env_file:` pointing at `.env`, so the check passed against a file that
 * reintroduced the variable. Verified the other way round — this version
 * reports the failure when it is put back.
 */
const scratch = mkdtempSync(join(tmpdir(), 'nacre-compose-'))
copyFileSync('.env.example', join(scratch, '.env'))
const rendered = spawnSync(
  'docker',
  ['compose', '--project-directory', scratch, '-f', 'docker-compose.yml', '--profile', 'minimal', 'config'],
  { encoding: 'utf8' },
)
rmSync(scratch, { recursive: true, force: true })

if (rendered.status !== 0) {
  console.error(`::error::compose config does not render against .env.example:\n${rendered.stderr}`)
  failed = true
} else if (/^\s+NACRE_MCP_CANONICAL_URL:/m.test(rendered.stdout)) {
  console.error(
    '::error::.env.example seeds NACRE_MCP_CANONICAL_URL, so it reaches the mcp container ' +
      'through env_file and pins the RFC 9728 identifier. Every client not on the server ' +
      'refuses it. Leave it commented out.',
  )
  failed = true
} else {
  console.log('mcp: no pinned canonical URL, so the discovery document follows the request')
}

/**
 * ─── The API trusts its one proxy, and is reachable only through it ─────────
 *
 * The sign-in limits count per client. `web` proxies the API, so at
 * `NACRE_TRUST_PROXY=0` every person is one client; and with the API's own port
 * published beside the proxy, a count of 1 lets a direct caller name itself.
 * Rendered against `.env.example`, which `quickstart.md` copies and which
 * overrides the default if it sets the variable.
 */
{
  const scratchApi = mkdtempSync(join(tmpdir(), 'nacre-compose-'))
  copyFileSync('.env.example', join(scratchApi, '.env'))
  const minimal = spawnSync(
    'docker',
    ['compose', '--project-directory', scratchApi, '-f', 'docker-compose.yml', '--profile', 'minimal', 'config', '--format', 'json'],
    { encoding: 'utf8' },
  )
  rmSync(scratchApi, { recursive: true, force: true })
  const api = minimal.status === 0 ? JSON.parse(minimal.stdout).services?.api : undefined
  const hops = api?.environment?.NACRE_TRUST_PROXY
  const open = (api?.ports ?? []).filter((port) => port.host_ip !== '127.0.0.1')
  if (api === undefined || (api.ports ?? []).length === 0) {
    console.error('::error::no api service with a published port to hold the trusted-proxy rule against')
    failed = true
  } else if (hops !== '1' || open.length > 0) {
    console.error(
      `::error::api gets NACRE_TRUST_PROXY=${String(hops)} and publishes ${String(open.length)} port(s) beyond loopback; ` +
        'it must trust the `web` proxy and not be reachable around it.',
    )
    failed = true
  } else {
    console.log('api: trusts the one proxy in front of it, and its own port is loopback only')
  }
}

/**
 * ─── Every compose file named as one to load exists ──────────────────────────
 *
 * Deleting `docker-compose.apple-silicon.yml` is what this is here for. The
 * overlay was named by `docker-compose.yml`, by three documents and by
 * `.env.example`, which carried a commented `COMPOSE_FILE=…` for a person to
 * uncomment on a Mac. Four of those five were updated. The fifth was a comment,
 * so nothing rendered it and nothing here could see it — and the operator who
 * followed it got `no such file` from Compose before anything started.
 *
 * Matched on the two places a filename is an *instruction* rather than prose:
 * a `COMPOSE_FILE=` value and a `-f` argument. Every document in this
 * repository is free to name the file in a sentence about what used to be
 * true — `docs/upgrading.md` is a changelog and has to.
 *
 * `docker-compose.override.yml` is the one name allowed to be absent. It is
 * Compose's own convention for a file the operator writes and this repository
 * deliberately does not ship, and `docs/config.md` names it in exactly that
 * sentence.
 */
const OPERATORS_OWN = 'docker-compose.override.yml'
const NAMED = /(?:COMPOSE_FILE=|-f[ =])([A-Za-z0-9._/:-]*docker-compose[A-Za-z0-9._-]*\.ya?ml[A-Za-z0-9._/:-]*)/g

const tracked = spawnSync('git', ['ls-files'], { encoding: 'utf8' })
if (tracked.status !== 0) {
  console.error(`::error::git ls-files failed, so this check cannot run:\n${tracked.stderr}`)
  failed = true
} else {
  let named = 0
  let missing = 0
  for (const file of tracked.stdout.split('\n').filter(Boolean)) {
    if (/\.(png|jpg|jpeg|gif|svg|ico|woff2?|pdf|zip)$/i.test(file)) continue
    let source
    try {
      source = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const [, value] of source.matchAll(NAMED)) {
      // `COMPOSE_FILE` is a path list, and its separator is what makes this
      // worth splitting rather than testing whole.
      for (const path of value.split(':')) {
        if (!path.includes('docker-compose')) continue
        named += 1
        if (existsSync(path) || path === OPERATORS_OWN) continue
        missing += 1
        console.error(
          `::error file=${file}::${file} names ${path} as a compose file to load, and this ` +
            'repository does not have it. Compose exits on a file it cannot open, before it ' +
            'starts anything — remove the reference or restore the file.',
        )
        failed = true
      }
    }
  }
  if (named === 0) {
    console.error('::error::no compose file is named anywhere; this check ran against nothing')
    failed = true
  } else if (missing === 0) {
    console.log(`compose files named as ones to load: ${String(named)}, all present`)
  }
}

/**
 * ─── The release-image overlay covers every service the base builds ──────────
 *
 * `docker-compose.images.yml` exists so somebody can run Nacre without building
 * it: the base file builds every service from this checkout, a release
 * publishes four images that pull anonymously, and until the overlay the only
 * consumer of those images was the Helm chart.
 *
 * An overlay is a second list, and a second list of services drifts. Compose
 * merges rather than replaces, so a service the base builds and the overlay
 * omits keeps its `build:` and is **built** — on a command whose whole promise
 * is that nothing is built. It does not fail; it takes four minutes and works,
 * which is how nobody notices for a release or two.
 *
 * Seven services and four images, with nothing that knows either number. So the
 * overlay is held against the base rather than reviewed: every service carrying
 * `build:`, directly or through the shared anchor, has to be named here.
 */

{
  const BASE = 'docker-compose.yml'
  const OVERLAY = 'docker-compose.images.yml'

  if (!existsSync(OVERLAY)) {
    console.error(
      `::error::${OVERLAY} is gone. It is what lets the published images be run without a ` +
        'build, and the quickstart names it. Restore it, or remove this section in the same ' +
        'commit and say where the no-build path went.',
    )
    failed = true
  } else {
    const base = readFileSync(BASE, 'utf8')
    const overlay = readFileSync(OVERLAY, 'utf8')

    // Services under `services:`, and whether each is built — either by its own
    // `build:` or by taking the shared anchor that carries one.
    const built = []
    let inServices = false
    let service
    for (const line of base.split('\n')) {
      if (/^services:\s*$/.test(line)) { inServices = true; continue }
      if (inServices && /^\S/.test(line)) inServices = false
      if (!inServices) continue
      const named = /^ {2}([a-z0-9-]+):\s*$/.exec(line)
      if (named !== null) service = named[1]
      if (service === undefined) continue
      if (/^ {4}build:/.test(line) || /<<:\s*\*app\b/.test(line)) {
        if (!built.includes(service)) built.push(service)
      }
    }

    if (built.length === 0) {
      console.error(
        `::error file=${BASE}::no service in ${BASE} is built from source, so this check ` +
          'compared nothing. If that is now true, the overlay has no reason to exist.',
      )
      failed = true
    }

    for (const name of built) {
      const declared = new RegExp(`^ {2}${name}:\\s*\\n(?: {4}.*\\n)*? {4}image:`, 'm').test(overlay)
      if (declared) continue
      console.error(
        `::error file=${OVERLAY}::${BASE} builds \`${name}\` and ${OVERLAY} names no image for ` +
          'it. Compose merges, so that service keeps its `build:` and gets built by the command ' +
          'that exists not to build anything — slowly, successfully, and silently.',
      )
      failed = true
    }

    if (!failed) {
      console.log(`${OVERLAY}: an image for all ${String(built.length)} service(s) ${BASE} builds`)
    }
  }
}

/**
 * ─── The header describes the file it sits on ────────────────────────────────
 *
 * `docker-compose.yml` opens with a profile list and a count of the unprofiled
 * services, and both are prose — they rendered exactly as well after `web`
 * joined the unprofiled nine and after `demo` became a fifth profile, which is
 * how the first thing an operator reads came to omit the service behind the
 * URL the quickstart tells them to open. A count in a comment is a claim about
 * the file, so it is held against the file.
 */
{
  const text = readFileSync(COMPOSE, 'utf8')
  const header = text.split('\n').filter((line) => line.startsWith('#'))

  // Every profile has a `#   name` line of its own in the header list.
  for (const profile of Object.keys(EXPECTED)) {
    if (profile === 'minimal') {
      // `minimal` is the unprofiled set and its line carries the service list,
      // checked below.
    }
    if (!header.some((line) => new RegExp(`^#\\s{3}${profile}\\b`).test(line))) {
      console.error(
        `::error file=${COMPOSE}::the header lists the profiles and \`${profile}\` is not among ` +
          'them. It is the first thing an operator reads, and a profile it omits is one they ' +
          'meet by accident.',
      )
      failed = true
    }
  }

  // The `minimal` entry names the unprofiled services — all of them. `web` is
  // the one it lost once, and it is the service behind the quickstart's URL.
  // The entry is the `#   minimal` line plus its continuation lines, because
  // prose wraps and a check that reads one line is defeated by a line break.
  const start = header.findIndex((line) => /^#\s{3}minimal\s/.test(line))
  let minimalLine = start === -1 ? '' : header[start]
  for (let i = start + 1; i > 0 && i < header.length && /^#\s{14}\S/.test(header[i]); i += 1) {
    minimalLine += ` ${header[i]}`
  }
  for (const service of EXPECTED.minimal) {
    const spelled = service === 'migrate' ? 'the migrate job' : service
    if (!minimalLine.includes(spelled)) {
      console.error(
        `::error file=${COMPOSE}::the header's minimal line does not name \`${service}\`, which ` +
          'is in the unprofiled set. The list is prose and this is what keeps it honest.',
      )
      failed = true
    }
  }

  // The written count of unprofiled services matches the parsed file.
  const WORDS = { six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 }
  const services = /^services:\n([\s\S]*?)^(?:volumes|networks):/m.exec(text)?.[1] ?? ''
  const names = [...services.matchAll(/^ {2}([a-z][a-z0-9-]*):\s*$/gm)].map((m) => m[1])
  const profiled = new Set(
    [...services.matchAll(/^ {2}([a-z][a-z0-9-]*):\s*\n(?: {4}.*\n)*? {4}profiles:/gm)].map((m) => m[1]),
  )
  const unprofiled = names.filter((n) => !profiled.has(n))
  const claim = /the (\w+) unprofiled services/.exec(text)
  if (claim === null) {
    console.error(
      `::error file=${COMPOSE}::the header no longer states how many services are unprofiled; ` +
        'this check holds that count and must not pass with nothing to hold.',
    )
    failed = true
  } else if (WORDS[claim[1]] !== unprofiled.length) {
    console.error(
      `::error file=${COMPOSE}::the header says "the ${claim[1]} unprofiled services" and the ` +
        `file has ${String(unprofiled.length)}: ${unprofiled.join(', ')}.`,
    )
    failed = true
  }
}

/**
 * ─── Every amd64-pinned service is named where arm64 is explained ────────────
 *
 * `platform: linux/amd64` is what turns "no matching manifest" into an
 * emulated container, and `docs/config.md`'s arm64 paragraph is where an
 * operator learns which containers those are. It said "the embedder and the
 * reranker … and only those two" while `demo-embedder` was a third — so the
 * profile a first-time Mac reader runs was the one the sentence did not cover.
 * The paragraph's own count word is held too, because "only those two" is
 * exactly the claim that went stale.
 */
{
  const text = readFileSync(COMPOSE, 'utf8')
  const pinned = []
  let current = ''
  for (const line of text.split('\n')) {
    const service = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line)
    if (service !== null) current = service[1]
    if (/^ {4}platform: linux\/amd64\s*$/.test(line)) pinned.push(current)
  }
  if (pinned.length === 0) {
    console.error(
      `::error file=${COMPOSE}::no service pins linux/amd64 any more; this check compares that ` +
        'set against docs/config.md and must not pass with nothing to compare.',
    )
    failed = true
  } else {
    const reference = readFileSync(REFERENCE, 'utf8')
    const paragraph = /\*\*On arm64[\s\S]*?\n\n/.exec(reference)?.[0] ?? ''
    if (paragraph === '') {
      console.error(
        `::error file=${REFERENCE}::the "On arm64" paragraph is gone; the amd64-pinned services ` +
          `(${pinned.join(', ')}) are documented nowhere.`,
      )
      failed = true
    } else {
      for (const name of pinned) {
        if (!paragraph.includes(`\`${name}\``)) {
          console.error(
            `::error file=${REFERENCE}::\`${name}\` carries platform: linux/amd64 and the arm64 ` +
              'paragraph does not name it — the container a reader runs emulated is the one the ' +
              'sentence does not cover.',
          )
          failed = true
        }
      }
      const NUMBERS = { two: 2, three: 3, four: 4, five: 5 }
      const count = /only (?:those|these) (\w+)/.exec(paragraph)
      if (count !== null && NUMBERS[count[1]] !== pinned.length) {
        console.error(
          `::error file=${REFERENCE}::the arm64 paragraph says "only ${count[1]}" and the compose ` +
            `file pins ${String(pinned.length)}: ${pinned.join(', ')}.`,
        )
        failed = true
      }
    }
  }
}

/**
 * ─── What the two most exposed containers can reach ──────────────────────────
 *
 * Rendered as JSON from the `hosted` profile, because it is the one profile
 * holding both, with `.env.example` as `.env` for the reason given above.
 *
 * **The embedding adapter is handed the variables it reads and no others.** It
 * had `env_file: .env` of its own, under a comment saying it was given only the
 * credentials it needs, and `.env` carries the JWT signing secret, the database
 * URL and every other key the installation has. Its environment is compared
 * against the `NACRE_*` literals in its own source, in both directions: one it
 * reads and is not given is a vendor that cannot be configured here, and one it
 * is given and does not read is a secret in a process that has no use for it.
 *
 * **The parser shares no network with Postgres, Qdrant or Redis.** It reads
 * every uploaded file and every page an ingest names, and two of those three
 * take no credential at all.
 */
{
  const scratchHosted = mkdtempSync(join(tmpdir(), 'nacre-compose-'))
  copyFileSync('.env.example', join(scratchHosted, '.env'))
  const hosted = spawnSync(
    'docker',
    ['compose', '--project-directory', scratchHosted, '-f', 'docker-compose.yml', '--profile', 'hosted', 'config', '--format', 'json'],
    { encoding: 'utf8' },
  )
  rmSync(scratchHosted, { recursive: true, force: true })
  if (hosted.status !== 0) {
    console.error(`::error::the hosted profile does not render:\n${hosted.stderr}`)
    failed = true
  } else {
    const config = JSON.parse(hosted.stdout)
    const services = config.services ?? {}

    const adapter = services[ADAPTER]
    const source = readFileSync('services/embedding_adapter/app.py', 'utf8')
    const reads = new Set([...source.matchAll(/["'](NACRE_[A-Z0-9_]+)["']/g)].map((m) => m[1]))
    const given = new Set(Object.keys(adapter?.environment ?? {}))
    if (adapter === undefined || reads.size === 0) {
      console.error(`::error::${ADAPTER} or the variables it reads were not found; this rule has nothing to hold`)
      failed = true
    } else {
      for (const name of given) {
        if (!reads.has(name)) {
          console.error(
            `::error::${ADAPTER} is given ${name}, which it never reads. A credential in a container ` +
              'that parses somebody else\'s answers is one somebody else can take; hand it what it reads.',
          )
          failed = true
        }
      }
      for (const name of reads) {
        if (!given.has(name)) {
          console.error(`::error::${ADAPTER} reads ${name} and docker-compose.yml does not pass it, so it cannot be configured.`)
          failed = true
        }
      }
      if ([...given].every((n) => reads.has(n)) && [...reads].every((n) => given.has(n))) {
        console.log(`${ADAPTER}: given exactly the ${String(reads.size)} variables it reads`)
      }
    }

    const networksOf = (name) => new Set(Object.keys(services[name]?.networks ?? { default: {} }))
    const parser = networksOf('parser')
    let shared = false
    for (const store of ['postgres', 'qdrant', 'redis']) {
      const common = [...networksOf(store)].filter((n) => parser.has(n))
      if (common.length > 0) {
        console.error(
          `::error::the parser shares ${common.join(', ')} with ${store}. It reads hostile input, and ` +
            'a parser a crafted document took over would reach it by name.',
        )
        failed = true
        shared = true
      }
    }
    const worker = networksOf('worker')
    if (![...parser].some((n) => worker.has(n))) {
      console.error('::error::the worker shares no network with the parser, and it is the parser\'s only caller.')
      failed = true
    } else if (!shared) {
      console.log('parser: on a network with the worker and none of the stores')
    }
  }
}

process.exit(failed ? 1 : 0)
