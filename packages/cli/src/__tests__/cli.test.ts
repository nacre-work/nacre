import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { describe, expect, it } from 'vitest'

import { flag, integer, option, parse, UsageError } from '../args.js'
import { ask, collect, eligible, readInside } from '../commands.js'
import { configPath, loadSession, saveSession } from '../config.js'
import { COMMANDS, HELP, run } from '../run.js'

/**
 * The CLI exists to remove four `curl` invocations from the quickstart, so what
 * these cases are about is the argument surface and the session — the parts a
 * person gets wrong, and the parts that are this program's rather than the
 * SDK's. The requests themselves are the SDK's and are covered where it is.
 */

const scratch = () => mkdtempSync(join(tmpdir(), 'nacre-cli-'))

describe('parsing', () => {
  it('reads --key value and --key=value the same way', () => {
    expect(option(parse(['--layer', 'handbook']), 'layer')).toBe('handbook')
    expect(option(parse(['--layer=handbook']), 'layer')).toBe('handbook')
  })

  it('treats a bare --flag as true and does not eat the next command', () => {
    const parsed = parse(['search', 'query', '--json'])
    expect(flag(parsed, 'json')).toBe(true)
    expect(parsed.positional).toEqual(['search', 'query'])
  })

  it('keeps everything after -- positional, because a query can start with a dash', () => {
    const parsed = parse(['search', '--', '--layer', 'is a literal here'])
    expect(parsed.positional).toEqual(['search', '--layer', 'is a literal here'])
    expect(option(parsed, 'layer')).toBeUndefined()
  })

  it('refuses a --top-k that is not a positive whole number', () => {
    expect(() => integer(parse(['--top-k', 'ten']), 'top-k')).toThrow(UsageError)
    expect(() => integer(parse(['--top-k', '0']), 'top-k')).toThrow(UsageError)
    expect(() => integer(parse(['--top-k', '2.5']), 'top-k')).toThrow(UsageError)
    expect(integer(parse(['--top-k', '5']), 'top-k')).toBe(5)
  })
})

describe('exit codes', () => {
  // A script that cannot tell "I called this wrong" from "the server refused"
  // retries the first one forever.
  it('exits 2 with no command, and 0 when help was asked for', async () => {
    expect((await run([])).code).toBe(2)
    expect((await run(['help'])).code).toBe(0)
    expect((await run(['--help'])).code).toBe(0)
  })

  it('exits 2 on an unknown command, and says what it did not understand', async () => {
    const result = await run(['reticulate'])
    expect(result.code).toBe(2)
    expect(result.output).toContain('reticulate')
  })

  it('exits 2 when the invocation is incomplete, not 1', async () => {
    const env = { HOME: scratch(), NACRE_API_URL: 'https://x', NACRE_TOKEN: 't' }
    // No --layer.
    expect((await run(['ingest', 'somewhere'], { env })).code).toBe(2)
    // No query.
    expect((await run(['search'], { env })).code).toBe(2)
  })

  it('exits 1 with one message naming both ways in when there is no session', async () => {
    const result = await run(['whoami'], { env: { HOME: scratch() } })

    expect(result.code).toBe(1)
    expect(result.output).toContain('nacre login')
    // The CI half. Leaving it out is how somebody in a pipeline reads "run
    // nacre login" and has no terminal to run it from.
    expect(result.output).toContain('NACRE_TOKEN')
  })
})

describe('the session', () => {
  it('is written where nobody else can read it', () => {
    const env = { HOME: scratch() }
    const path = saveSession({ baseUrl: 'https://x', token: 'a', refreshToken: 'b' }, env)

    // A refresh token renews itself, so it outlives the access token beside it.
    // On a shared machine a default umask would leave this world readable.
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(join(env.HOME, '.config', 'nacre')).mode & 0o777).toBe(0o700)
  })

  it('stays 0600 on a second write, which is the one a umask would decide', () => {
    const env = { HOME: scratch() }
    saveSession({ baseUrl: 'https://x', token: 'a' }, env)
    const path = saveSession({ baseUrl: 'https://x', token: 'b' }, env)

    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('honours XDG_CONFIG_HOME', () => {
    const home = scratch()
    expect(configPath({ HOME: home, XDG_CONFIG_HOME: join(home, 'elsewhere') })).toBe(
      join(home, 'elsewhere', 'nacre', 'config.json'),
    )
  })

  it('lets the environment win, and does not pair it with a stored refresh token', () => {
    const env: NodeJS.ProcessEnv = { HOME: scratch() }
    saveSession({ baseUrl: 'https://stored', token: 'stored', refreshToken: 'stored-refresh' }, env)

    const session = loadSession({ ...env, NACRE_TOKEN: 'from-env' })

    expect(session?.token).toBe('from-env')
    // The environment cannot be renewed — nothing here would have anywhere to
    // write the new token — so carrying the file's refresh token alongside it
    // would be a second credential in play for no benefit.
    expect(session?.refreshToken).toBeUndefined()
  })

  it('reports no session rather than throwing when the file is corrupt', () => {
    const home = scratch()
    const path = configPath({ HOME: home })
    mkdirSync(join(home, '.config', 'nacre'), { recursive: true })
    writeFileSync(path, 'not json at all')

    expect(loadSession({ HOME: home })).toBeUndefined()
  })
})

describe('eval', () => {
  const env = { HOME: '/nonexistent', NACRE_API_URL: 'https://x', NACRE_TOKEN: 't' }

  /**
   * A client with two documents and a reference set, where search returns
   * `returns` for every query. Enough to pin the arithmetic, which is what this
   * command is: the requests themselves are the SDK's.
   */
  const clientWith = (queries: unknown[], returns: string[]) =>
    ({
      layers: {
        list: async () => [{ id: 'l1', slug: 'handbook', name: '', description: '', documentCount: 2, failedCount: 0 }],
        referenceQueries: async () => queries,
      },
      search: async () => returns.map((id) => ({ documentId: id, chunkId: 'c', score: 1, text: '', layer: 'handbook', title: null })),
      documents: { get: async (id: string) => ({ documentId: id, externalId: `ext-${id}`, layer: 'handbook', title: null, status: 'indexed', chunkCount: 1, updatedAt: '' }) },
    }) as never

  it('averages over queries, not over documents', async () => {
    // One query naming ten documents must not outvote five naming one each.
    // Same arithmetic as the core's gate, and the same reason.
    const result = await run(['eval', '--layer', 'handbook', '--json'], {
      env,
      clientFor: () =>
        clientWith(
          [
            { id: 'q1', query: 'a', expected: ['ext-d1'] },
            { id: 'q2', query: 'b', expected: ['ext-d1', 'ext-nope'] },
          ],
          ['d1'],
        ),
    })

    // 1.0 and 0.5 → 0.75. Over documents it would be 2/3.
    expect(JSON.parse(result.output).recall).toBeCloseTo(0.75)
    expect(result.code).toBe(0)
  })

  it('scores a query expecting nothing as zero, not as perfect', async () => {
    // An empty expectation is a reference set somebody did not finish. Calling
    // it 1.0 hides that behind a number that looks healthy.
    const result = await run(['eval', '--layer', 'handbook', '--json'], {
      env,
      clientFor: () => clientWith([{ id: 'q1', query: 'a', expected: [] }], ['d1']),
    })

    expect(JSON.parse(result.output).recall).toBe(0)
  })

  it('is a gate only when given a floor, and reports on stdout when it fails', async () => {
    const queries = [{ id: 'q1', query: 'a', expected: ['ext-d1', 'ext-missing'] }]

    const reporting = await run(['eval', '--layer', 'handbook'], {
      env,
      clientFor: () => clientWith(queries, ['d1']),
    })
    // Without a floor it only reports: a bare eval failing on a corpus somebody
    // is still building teaches them to stop running it.
    expect(reporting.code).toBe(0)

    const gating = await run(['eval', '--layer', 'handbook', '--floor', '0.9'], {
      env,
      clientFor: () => clientWith(queries, ['d1']),
    })
    expect(gating.code).toBe(1)
    expect(gating.stdout).toBe(true)
    // And names what was missing, because "0.50" tells nobody what to look at.
    expect(gating.output).toContain('ext-missing')
  })

  it('refuses a layer with no reference set rather than scoring it zero', async () => {
    // A layer without a set has no gate by design. Reporting 0.00 would read as
    // terrible retrieval rather than as no measurement.
    const result = await run(['eval', '--layer', 'handbook'], {
      env,
      clientFor: () => clientWith([], []),
    })

    expect(result.code).toBe(2)
    expect(result.output).toContain('no reference queries')
  })
})

describe('the password prompt', () => {
  const fake = () => {
    const input = new PassThrough()
    let written = ''
    const output = { write: (text: string) => ((written += text), true) } as unknown as NodeJS.WritableStream
    return { io: { input, output }, input, seen: () => written }
  }

  it('never writes the password to the output stream', async () => {
    // The defect this pins, found by running the CLI rather than by reading it:
    // the first version drove readline with `terminal: true` and printed the
    // password to the screen on the piped path, which is the path a script and
    // a demo both take.
    const { io, input, seen } = fake()
    const answer = ask('Password: ', true, io)
    input.write('correct-horse-battery-staple\n')

    expect(await answer).toBe('correct-horse-battery-staple')
    expect(seen()).toBe('Password: \n')
    expect(seen()).not.toContain('horse')
  })

  it('takes a password that arrives in pieces, as a slow pipe delivers one', async () => {
    const { io, input, seen } = fake()
    const answer = ask('Password: ', true, io)
    input.write('corr')
    input.write('ect-horse')
    input.write('\n')

    expect(await answer).toBe('correct-horse')
    expect(seen()).not.toContain('horse')
  })

  it('ends on end-of-input rather than hanging, which is an empty stdin', async () => {
    const { io, input } = fake()
    const answer = ask('Password: ', true, io)
    input.end()

    expect(await answer).toBe('')
  })
})

describe('collecting files to ingest', () => {
  const tree = () => {
    const root = scratch()
    writeFileSync(join(root, 'readme.md'), '# hi')
    mkdirSync(join(root, 'guides'))
    writeFileSync(join(root, 'guides', 'onboarding.md'), 'day one')
    writeFileSync(join(root, 'logo.png'), 'not text')
    mkdirSync(join(root, 'node_modules', 'left-pad'), { recursive: true })
    writeFileSync(join(root, 'node_modules', 'left-pad', 'readme.md'), 'no')
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, '.git', 'COMMIT_EDITMSG.md'), 'no')
    return root
  }

  it('walks a directory, skipping a checkout and an installed dependency tree', () => {
    const found = collect(tree()).map((file) => file.externalId)

    expect(found).toEqual(['guides/onboarding.md', 'readme.md'])
  })

  it('skips a symlink inside the tree rather than reading what it points at', () => {
    // A symlink reports isDirectory() false — the same thing a leaf file
    // reports — so it fell into the file branch solely because it is not a
    // directory, and ingest() reads it with readFileSync, which does follow
    // it: an SSH key, a cloud credential, anything the OS user running this
    // command can read, indexed under the symlink's own name.
    const root = scratch()
    writeFileSync(join(root, 'readme.md'), '# hi')
    const outsideDir = scratch()
    writeFileSync(join(outsideDir, 'secret.txt'), 'TOP-SECRET-CONTENT-12345')
    symlinkSync(join(outsideDir, 'secret.txt'), join(root, 'notes.md'))

    const found = collect(root).map((file) => file.externalId)
    expect(found).toEqual(['readme.md'])
  })

  it('does not recurse into a symlinked directory', () => {
    const root = scratch()
    writeFileSync(join(root, 'readme.md'), '# hi')
    const outsideDir = scratch()
    writeFileSync(join(outsideDir, 'leaked.md'), 'leaked')
    symlinkSync(outsideDir, join(root, 'linked'))

    const found = collect(root).map((file) => file.externalId)
    expect(found).toEqual(['readme.md'])
  })

  it('gives a file its own name as the external id', () => {
    const root = scratch()
    writeFileSync(join(root, 'handbook.md'), 'x')

    expect(collect(join(root, 'handbook.md'))).toEqual([
      { path: join(root, 'handbook.md'), externalId: 'handbook.md' },
    ])
  })

  it('answers the same question for one path as the walk does for a tree', () => {
    // The watcher sees single paths and `collect` sees a tree, and two
    // spellings of "is this a file we index" is how a watcher comes to index a
    // `.git` object nobody asked for.
    expect(eligible(join('docs', 'readme.md'))).toBe(true)
    expect(eligible(join('docs', 'logo.png'))).toBe(false)
    expect(eligible(join('.git', 'COMMIT_EDITMSG.md'))).toBe(false)
    expect(eligible(join('node_modules', 'left-pad', 'readme.md'))).toBe(false)
  })

  it('--watch needs a directory, since a single file has nothing to watch for', async () => {
    const root = scratch()
    writeFileSync(join(root, 'one.md'), 'x')

    const result = await run(['ingest', join(root, 'one.md'), '--layer', 'x', '--watch'], {
      env: { HOME: scratch(), NACRE_API_URL: 'https://x', NACRE_TOKEN: 't' },
      clientFor: () =>
        ({
          documents: { add: async () => ({ documentId: 'd', jobId: 'j', unchanged: true }) },
          jobs: { wait: async () => ({ jobId: 'j', documentId: 'd', status: 'indexed', error: null }) },
        }) as never,
    })

    expect(result.code).toBe(2)
    expect(result.output).toContain('directory')
  })

  it('refuses to guess at a binary rather than mangling it', async () => {
    const root = scratch()
    writeFileSync(join(root, 'contract.pdf'), '%PDF-1.4')

    const result = await run(['ingest', root, '--layer', 'x'], {
      env: { HOME: scratch(), NACRE_API_URL: 'https://x', NACRE_TOKEN: 't' },
    })

    expect(result.code).toBe(2)
    // Naming the route that does take one, because "nothing to ingest" on a
    // directory of PDFs reads as a bug in the walk.
    expect(result.output).toContain('multipart')
  })
})

/**
 * The command list is written down three times — the dispatch table, the help
 * text, and the README that is this package's npm page — and nothing knew there
 * were three. A command missing from the help is invisible; one in the help and
 * not in the table is a lie that exits 2; one missing from the README is a
 * feature nobody browsing the registry can see.
 *
 * The same shape as the SDK's coverage test, and the reason the four commands
 * this file was extended with came with it rather than after it.
 */
describe('the command list', () => {
  const readme = readFileSync(join(import.meta.dirname, '..', '..', 'README.md'), 'utf8')

  for (const name of Object.keys(COMMANDS)) {
    it(`${name} is in the help and in the README`, () => {
      expect(HELP, `nacre ${name} dispatches and the help does not mention it`).toContain(`nacre ${name}`)
      expect(readme, `nacre ${name} dispatches and the README does not list it`).toContain(name)
    })
  }

  it('lists nothing in the help that does not dispatch', () => {
    // `nacre <word>` in the help, against the table. A line documenting a
    // command that was renamed exits 2 for whoever copied it.
    const promised = new Set(
      [...HELP.matchAll(/^\s+nacre ([a-z-]+)/gm)].map((match) => match[1] as string),
    )
    for (const name of promised) {
      expect(Object.keys(COMMANDS), `the help offers "nacre ${name}"`).toContain(name)
    }
    // And the extraction itself has to find something, or this case passes over
    // a help text it failed to read at all.
    expect(promised.size).toBeGreaterThanOrEqual(Object.keys(COMMANDS).length)
  })
})

describe('administering an organization', () => {
  const env = { HOME: scratch(), NACRE_API_URL: 'https://x', NACRE_TOKEN: 't' }

  const admin = (overrides: Record<string, unknown> = {}) =>
    ({
      users: {
        list: async () => [
          { id: 'u1', email: 'ada@example', role: 'org_admin', createdAt: '', disabledAt: null, hasPassword: true, externalId: null },
          { id: 'u2', email: 'bo@example', role: 'member', createdAt: '', disabledAt: null, hasPassword: false, externalId: 'okta|bo' },
        ],
        create: async (email: string, role: string) => ({
          id: 'u3', email, role, createdAt: '', disabledAt: null, hasPassword: true, password: 'six-word-secret-1',
        }),
        update: async () => true,
        disable: async (id: string) => id === 'u2',
        resetPassword: async (id: string) => (id === 'u2' ? 'a-new-one-2' : undefined),
      },
      groups: {
        list: async () => [{ id: 'g1', name: 'platform', createdAt: '', memberCount: 2, externalId: 'scim-platform' }],
        create: async (name: string) => ({ id: 'g2', name, createdAt: '', memberCount: 0, externalId: null }),
        link: async (id: string) => id === 'g1',
        remove: async () => true,
        members: async (id: string) =>
          id === 'g1' ? [{ type: 'user', id: 'u1', label: 'ada@example' }] : undefined,
        addMember: async () => true,
        removeMember: async () => true,
      },
      serviceAccounts: {
        list: async () => [
          { id: 's1', name: 'indexer', keyPrefix: 'nk_abc', createdAt: '', lastUsedAt: null, revokedAt: null },
        ],
        create: async (name: string) => ({
          id: 's2', name, keyPrefix: 'nk_def', createdAt: '', lastUsedAt: null, revokedAt: null, key: 'nk_def_the_rest',
        }),
        revoke: async () => true,
      },
      audit: { read: async () => ({ items: [] }) },
      ...overrides,
    }) as never

  it('prints a generated password once, and says it is not recoverable', async () => {
    const result = await run(['users', 'create', 'cy@example'], { env, clientFor: () => admin() })

    expect(result.code).toBe(0)
    expect(result.output).toContain('six-word-secret-1')
    expect(result.output).toContain('Not shown again')
  })

  it('refuses a password rather than sending one the endpoint would reject', async () => {
    // Generated and never accepted: an argument ends up in a shell history, and
    // a password an administrator chose is one they know.
    const result = await run(['users', 'create', 'cy@example', '--password', 'hunter2'], {
      env,
      clientFor: () => admin(),
    })

    expect(result.code).toBe(2)
    expect(result.output).toContain('generated')
  })

  it('refuses platform_admin by name, since it spans tenants', async () => {
    const result = await run(['users', 'role', 'u1', 'platform_admin'], { env, clientFor: () => admin() })

    expect(result.code).toBe(2)
    expect(result.output).toContain('platform_admin')
  })

  it('reports a refusal as a refusal, without guessing which of the two it was', async () => {
    const result = await run(['users', 'password', 'nobody'], { env, clientFor: () => admin() })

    expect(result.code).toBe(1)
    // Invariant 4 reaching the CLI: absent and invisible are one answer, and
    // this client must not invent a more helpful one than the server gave.
    expect(result.output).toContain('same answer')
  })

  it('sends --external-id with a new account, and refuses one given no value', async () => {
    const sent: unknown[] = []
    const client = admin({
      users: {
        create: async (email: string, role: string, options: unknown) => {
          sent.push(options)
          return { id: 'u3', email, role, createdAt: '', disabledAt: null, hasPassword: true, externalId: 'okta|cy', password: 'p' }
        },
      },
    })

    const linked = await run(['users', 'create', 'cy@example', '--external-id', 'okta|cy'], { env, clientFor: () => client })
    expect(linked.code).toBe(0)
    expect(sent).toEqual([{ shared: false, externalId: 'okta|cy' }])

    // Bare, the parser records a flag; creating the account unlinked would
    // leave somebody wondering why their identity provider cannot sign in.
    const bare = await run(['users', 'create', 'cy@example', '--external-id'], { env, clientFor: () => client })
    expect(bare.code).toBe(2)
    expect(sent).toHaveLength(1)
  })

  it('links a person to a subject and unlinks them with null, through the one update', async () => {
    const changes: unknown[] = []
    const client = admin({
      users: {
        update: async (id: string, change: unknown) => {
          changes.push([id, change])
          return id === 'u2'
        },
      },
    })

    expect((await run(['users', 'link', 'u2', 'okta|bo'], { env, clientFor: () => client })).code).toBe(0)
    expect((await run(['users', 'unlink', 'u2'], { env, clientFor: () => client })).code).toBe(0)
    expect(changes).toEqual([
      ['u2', { externalId: 'okta|bo' }],
      ['u2', { externalId: null }],
    ])

    expect((await run(['users', 'link', 'u2'], { env, clientFor: () => client })).code).toBe(2)
    expect((await run(['users', 'link', 'nobody', 'x'], { env, clientFor: () => client })).code).toBe(1)
  })

  it('links a group to a directory id, and says which accounts and groups are linked', async () => {
    expect((await run(['groups', 'link', 'g1', 'scim-platform'], { env, clientFor: () => admin() })).code).toBe(0)
    expect((await run(['groups', 'unlink', 'gone'], { env, clientFor: () => admin() })).code).toBe(1)

    const people = await run(['users'], { env, clientFor: () => admin() })
    expect(people.output).toContain('subject okta|bo')
    const teams = await run(['groups'], { env, clientFor: () => admin() })
    expect(teams.output).toContain('directory scim-platform')
  })

  it('tells an empty group from a group that is not there', async () => {
    const empty = await run(['groups', 'members', 'g1'], {
      env,
      clientFor: () => admin({ groups: { members: async () => [] } }),
    })
    expect(empty.code).toBe(0)

    const missing = await run(['groups', 'members', 'gone'], {
      env,
      clientFor: () => admin({ groups: { members: async () => undefined } }),
    })
    expect(missing.code).toBe(1)
  })

  it('takes a member as user:id or group:id and refuses anything else', async () => {
    const ok = await run(['groups', 'add', 'g1', 'user:u2'], { env, clientFor: () => admin() })
    expect(ok.code).toBe(0)

    const bare = await run(['groups', 'add', 'g1', 'u2'], { env, clientFor: () => admin() })
    expect(bare.code).toBe(2)
    expect(bare.output).toContain('user:<id>')
  })

  it('shows a service account key once and says what it can do so far, which is nothing', async () => {
    const result = await run(['service-accounts', 'create', 'indexer'], { env, clientFor: () => admin() })

    expect(result.output).toContain('nk_def_the_rest')
    expect(result.output).toContain('Not shown again')
    // A key that has been granted nothing reads as broken otherwise.
    expect(result.output).toContain('nacre grant')
  })
})

describe('the access log', () => {
  const env = { HOME: scratch(), NACRE_API_URL: 'https://x', NACRE_TOKEN: 't' }

  /**
   * Shaped like a real administrative event, which is not what a fixture
   * written beside the renderer looks like.
   *
   * A record carries two objects for one idea and which one is filled depends
   * on the handler: `audit.read` writes `target`, and `create_user`,
   * `disable_user`, `reset_password` and the rest write `detail` with `target`
   * left empty. The first version of this command rendered `target` only, so
   * every line an administrator opens the log to read named the actor and
   * nothing about the object — and the fixture here said `target`, so it
   * agreed with the bug. Found by running it against a real server.
   */
  const record = (id: number) => ({
    id: String(id),
    occurredAt: `2026-08-13T00:00:0${id}Z`,
    actor: { type: 'user', id: 'u1', label: 'ada@example' },
    surface: 'rest',
    client: null,
    action: 'create_user',
    target: {},
    result: 'allow' as const,
    detail: { user_id: `u${id}`, email: `person${id}@example` },
    requestId: null,
  })

  /** Pages of two, with a cursor, until `pages` of them have been handed out. */
  const paged = (pages: number) => {
    let served = 0
    return {
      audit: {
        read: async ({ limit }: { limit: number }) => {
          served += 1
          const items = Array.from({ length: Math.min(2, limit) }, (_, i) => record(served * 2 + i))
          return served >= pages ? { items } : { items, nextCursor: `c${served}` }
        },
      },
    } as never
  }

  it('follows the cursor to the limit rather than printing one page', async () => {
    // The whole reason this walks: a page is a page whatever the cursor does,
    // so asking for one cannot tell a working cursor from a stuck one — which
    // is how this API's pagination shipped broken twice.
    const result = await run(['audit', '--limit', '6', '--json'], { env, clientFor: () => paged(5) })

    expect(JSON.parse(result.output)).toHaveLength(6)
  })

  it('stops at the end of the log rather than at the limit', async () => {
    const result = await run(['audit', '--limit', '100', '--json'], { env, clientFor: () => paged(2) })

    expect(JSON.parse(result.output)).toHaveLength(4)
  })

  it('names what was acted on, whichever of the two fields carries it', async () => {
    const one = (fields: { target?: object; detail?: object }) =>
      ({ audit: { read: async () => ({ items: [{ ...record(1), ...fields }] }) } }) as never

    // The administrative shape: the object is in `detail`.
    expect((await run(['audit'], { env, clientFor: () => one({ detail: { user_id: 'u9' } }) })).output).toContain('u9')
    // And the other one, which is what `audit.read` writes.
    expect(
      (await run(['audit'], { env, clientFor: () => one({ target: { returned: 12 }, detail: {} }) })).output,
    ).toContain('returned=12')
  })

  it('marks a denial and leaves an allow unmarked', async () => {
    const one = (result: 'allow' | 'deny') =>
      ({ audit: { read: async () => ({ items: [{ ...record(1), result }] }) } }) as never

    expect((await run(['audit'], { env, clientFor: () => one('deny') })).output).toContain('DENY')
    // Marking `allow` too would bury the one line somebody came to find.
    expect((await run(['audit'], { env, clientFor: () => one('allow') })).output).not.toContain('ALLOW')
  })

  it('refuses a --result that is not one of the three', async () => {
    const result = await run(['audit', '--result', 'maybe'], { env, clientFor: () => paged(1) })

    expect(result.code).toBe(2)
  })
})

describe('a file swapped for a link after it was listed', () => {
  const layout = () => {
    const root = realpathSync(scratch())
    const outside = scratch()
    writeFileSync(join(outside, 'config.json'), 'SECRET')
    mkdirSync(join(root, 'x'))
    writeFileSync(join(root, 'x', 'config.json'), '{}')
    return { root, outside }
  }

  it('is read while it is where it was', () => {
    const { root } = layout()
    expect(readInside(root, join(root, 'x', 'config.json'))).toBe('{}')
  })

  it('is refused when a parent directory now points outside', () => {
    const { root, outside } = layout()
    rmSync(join(root, 'x'), { recursive: true })
    symlinkSync(outside, join(root, 'x'))

    expect(() => readInside(root, join(root, 'x', 'config.json'))).toThrow(/inside/)
  })

  it('is refused when the file itself became a link', () => {
    const { root, outside } = layout()
    rmSync(join(root, 'x', 'config.json'))
    symlinkSync(join(outside, 'config.json'), join(root, 'x', 'config.json'))

    expect(() => readInside(root, join(root, 'x', 'config.json'))).toThrow()
  })

  it('is what ingest reads through, between the listing and the read', async () => {
    const { root, outside } = layout()
    writeFileSync(join(root, 'a.md'), 'first')
    writeFileSync(join(root, 'x', 'notes.md'), 'mine')
    writeFileSync(join(outside, 'notes.md'), 'SECRET')
    const sent: string[] = []

    const result = await run(['ingest', root, '--layer', 'x'], {
      env: { HOME: scratch(), NACRE_API_URL: 'https://x', NACRE_TOKEN: 't' },
      clientFor: () =>
        ({
          documents: {
            add: async ({ content }: { content: string }) => {
              sent.push(content)
              // The swap, while the first document is being sent.
              rmSync(join(root, 'x'), { recursive: true, force: true })
              symlinkSync(outside, join(root, 'x'))
              return { documentId: 'd', jobId: 'j', unchanged: true }
            },
          },
        }) as never,
    })

    expect(sent).toEqual(['first'])
    expect(result.code).toBe(1)
  })
})

describe('what the server says, on a terminal', () => {
  const env = { HOME: scratch(), NACRE_API_URL: 'https://x', NACRE_TOKEN: 't' }
  const hostile = 'ok\u001b[2K\rforged\u009b1m\u202e'
  // eslint-disable-next-line no-control-regex
  const raw = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/

  it('escapes a title and a chunk in search results', async () => {
    const result = await run(['search', 'q'], {
      env,
      clientFor: () =>
        ({
          search: async () => [{ score: 1, layer: 'l', title: `t\n${hostile}`, documentId: 'd', text: hostile }],
        }) as never,
    })

    expect(result.output).not.toMatch(raw)
    expect(result.output.split('\n')).toHaveLength(2)
    expect(result.output).toContain('\\x1b')
  })

  it('escapes the access log, keys and values alike', async () => {
    const result = await run(['audit'], {
      env,
      clientFor: () =>
        ({
          audit: {
            read: async () => ({
              items: [
                {
                  id: '1',
                  occurredAt: 'now',
                  actor: { type: 'user', id: 'u', label: hostile },
                  surface: 'rest',
                  client: null,
                  action: 'search',
                  target: { [hostile]: `x\nforged line` },
                  detail: { layers: [hostile] },
                  result: 'deny',
                  requestId: null,
                },
              ],
            }),
          },
        }) as never,
    })

    expect(result.output).not.toMatch(raw)
    expect(result.output.split('\n')).toHaveLength(1)
  })

  it('escapes a refusal that quotes the server, and leaves --json as it was', async () => {
    const failing = { layers: { list: async () => Promise.reject(new Error(`no: ${hostile}`)) } }
    expect((await run(['layers'], { env, clientFor: () => failing as never })).output).not.toMatch(raw)

    const json = await run(['layers', '--json'], {
      env,
      clientFor: () => ({ layers: { list: async () => [{ slug: 'a\nb' }] } }) as never,
    })
    expect(JSON.parse(json.output)).toEqual([{ slug: 'a\nb' }])
  })
})

describe('a stored session and another installation', () => {
  const env: NodeJS.ProcessEnv = { HOME: scratch() }
  saveSession({ baseUrl: 'https://mine.example/', token: 'stored', refreshToken: 'r' }, env)

  it('is not sent to the host the environment names', () => {
    expect(loadSession({ ...env, NACRE_API_URL: 'https://other.example' })).toBeUndefined()
  })

  it('still works where the environment names the same one, or brings its own token', () => {
    expect(loadSession({ ...env, NACRE_API_URL: 'https://mine.example' })?.token).toBe('stored')
    expect(loadSession({ ...env, NACRE_API_URL: 'https://other.example', NACRE_TOKEN: 'k' })).toEqual({
      baseUrl: 'https://other.example',
      token: 'k',
    })
  })
})
