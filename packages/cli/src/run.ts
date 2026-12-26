import { NacreClient } from '@nacre.work/sdk'

import { audit, groups, serviceAccounts, users } from './admin.js'
import { parse, UsageError } from './args.js'
import { ask, evaluate, grant, ingest, layers, login, search, whoami, type Context } from './commands.js'
import { saveSession, type Session } from './config.js'
import { printableLines } from './printable.js'

export const HELP = `nacre — the command line client for a Nacre installation

  nacre login --url <https://api.example>   sign in, and remember the session
  nacre whoami                              which principal this session is
  nacre layers                              layers you can read
  nacre layers create <slug> [--name ...]   create one  [--workspace <slug>]
  nacre grant <permission> <scope> --to <principal>
  nacre ingest <file|dir>... --layer <slug> index text files, and wait for them
                              --watch     keep indexing a directory as it changes
  nacre search <query> [--layer <slug>] [--top-k <n>]
  nacre eval --layer <slug> [--top-k <n>] [--floor <0..1>]
                                            score the layer's reference queries

Administering an organization, all of it org_admin:

  nacre users                               everyone, with role and state
  nacre users create <email> [--admin] [--shared] [--external-id <subject>]
                                           the password is generated, shown once;
                                           --shared for a credential several
                                           people hold, which has no second
                                           factor and no password change
  nacre users password <id>                 issue a new one, shown once
  nacre users role <id> <member|org_admin>
  nacre users link <id> <subject>           the subject an identity provider
                                            signs this person in as
  nacre users unlink <id>
  nacre users disable <id>                  the row is kept; the log names it
  nacre groups                              teams a grant can name
  nacre groups create <name> [--external-id <id>]
  nacre groups link <id> <directory-id>     the id a directory sync addresses
                                            this group by
  nacre groups unlink <id>
  nacre groups members <id>
  nacre groups add|remove <id> <user:id|group:id>
  nacre groups delete <id>                  takes its grants with it
  nacre service-accounts                    keys, with prefix and last use
  nacre service-accounts create <name>      the key is shown once
  nacre service-accounts revoke <id>
  nacre audit [--action <a>] [--actor <id>] [--result allow|deny|error]
              [--from <ts>] [--to <ts>] [--limit <n>]
                                            the access log, newest first

  --json      print the response as JSON, for a script rather than a person
  --help      this

A scope is layer:<slug>, workspace:<slug> or document:<id>. A principal is
user:<id>, group:<id> or service_account:<id>.

NACRE_API_URL and NACRE_TOKEN override the stored session, which is what a
service account in CI uses — there is no terminal there to log in from.

Permissions are not a ladder: write does not imply read, and admin implies both.
An ingest-only service account holds write and cannot search back what it wrote.
`

export const COMMANDS: Record<string, (context: Context) => Promise<Outcome>> = {
  login,
  whoami,
  layers,
  grant,
  ingest,
  search,
  eval: evaluate,
  users,
  groups,
  'service-accounts': serviceAccounts,
  audit,
}

/**
 * What a command hands back: text when it worked, or text and a code when it
 * partly did. Ingest is the only one that needs the second form today.
 */
export type Outcome = string | { readonly output: string; readonly code: number }

export interface Result {
  readonly output: string
  readonly code: number
  /** Print on stdout despite a non-zero code — the output is still the answer. */
  readonly stdout?: boolean
}

/**
 * One command, returning what to print and the code to exit with.
 *
 * Split from the entry point so the whole surface is testable without spawning
 * a process: everything the program touches that is not the network arrives
 * through `Context`.
 */
export async function run(
  argv: readonly string[],
  overrides: Partial<Context> = {},
): Promise<Result> {
  const parsed = parse(argv)
  const name = parsed.positional[0]

  if (name === undefined || name === 'help' || parsed.options.has('help')) {
    // Help is a success when it was asked for and a usage error when it is the
    // answer to a command nobody named — a script piping `nacre` with no
    // arguments must not read exit 0 as "it worked".
    return { output: HELP, code: name === undefined && !parsed.options.has('help') ? 2 : 0 }
  }

  const command = COMMANDS[name]
  if (command === undefined) {
    return { output: `Unknown command ${JSON.stringify(name)}.\n\n${HELP}`, code: 2 }
  }

  const context: Context = {
    parsed,
    env: process.env,
    prompt: ask,
    clientFor: defaultClient,
    ...overrides,
  }

  try {
    const outcome = await command(context)
    return typeof outcome === 'string'
      ? { output: outcome, code: 0 }
      : // A command that partly worked reports on **stdout** and still exits
        // non-zero. Ingest is the one: a directory where every document failed
        // is not a success, and a script reading exit 0 there is the "reported
        // success having done nothing" failure this repository keeps finding —
        // but the per-document summary is the answer, so `--json | jq` has to
        // keep working while the code says not everything landed.
        { output: outcome.output, code: outcome.code, stdout: true }
  } catch (error) {
    // Two codes, and the difference is whose fault it is: `2` means this
    // invocation was wrong and repeating it will fail the same way, `1` means
    // the request was refused or the network was. A script that cannot tell
    // them apart retries the first one forever.
    const code = error instanceof UsageError ? 2 : 1
    // A refusal can quote the server, so it is escaped like any other answer.
    return { output: printableLines(error instanceof Error ? error.message : String(error)), code }
  }
}

function defaultClient(session: Session): NacreClient {
  return new NacreClient({
    baseUrl: session.baseUrl,
    token: session.token,
    ...(session.refreshToken === undefined ? {} : { refreshToken: session.refreshToken }),
    // The session renews itself and the renewal has to be written down, or the
    // next invocation is a fresh process holding the token that just expired.
    // This is the whole reason the CLI keeps a file rather than an env var.
    onTokens: (tokens) => {
      saveSession({
        baseUrl: session.baseUrl,
        token: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      })
    },
  })
}
