import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * The CLA gate. A commit's address is whatever was typed, so what it must not
 * do is pass somebody who borrowed one that is published on the list.
 */

const SCRIPT = fileURLToPath(new URL('../../../.github/scripts/check-cla.mjs', import.meta.url))

function contribution(email: string) {
  const repo = mkdtempSync(join(tmpdir(), 'nacre-cla-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: repo,
      env: {
        PATH: process.env.PATH,
        GIT_AUTHOR_NAME: 'n',
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: 'n',
        GIT_COMMITTER_EMAIL: email,
      },
    })
  git('init', '-q', '-b', 'main')
  mkdirSync(join(repo, '.github', 'cla'), { recursive: true })
  writeFileSync(
    join(repo, '.github', 'cla', 'signatures.json'),
    JSON.stringify({ claVersion: '1.0', owners: [{ github: 'owner', name: 'O', emails: ['owner@example.com'] }] }),
  )
  git('add', '-A')
  git('commit', '-qm', 'base')
  git('checkout', '-qb', 'change')
  writeFileSync(join(repo, 'code.ts'), 'x')
  git('add', '-A')
  git('commit', '-qm', 'change')
  return (author: string) =>
    spawnSync(process.execPath, [SCRIPT, 'main', 'change'], {
      cwd: repo,
      env: { PATH: process.env.PATH, PR_AUTHOR: author },
    }).status
}

describe('the CLA check', () => {
  it('passes a signer opening their own commits', () => {
    expect(contribution('owner@example.com')('Owner')).toBe(0)
  })

  it('refuses a listed address on a pull request from somebody else', () => {
    expect(contribution('owner@example.com')('stranger')).toBe(1)
  })

  it('refuses an empty address', () => {
    expect(contribution('')('owner')).toBe(1)
  })
})
