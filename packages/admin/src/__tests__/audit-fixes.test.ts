import { afterEach, describe, expect, it, vi } from 'vitest'

import { client, signInWithToken } from '../api.js'
import { exampleSlug } from '../connect.js'
import { parseInline, parseMarkdown, renderedParts } from '../markdown.js'
import { applicationName } from '../names.js'
import { revealHidden, zipPaths } from '../skillfiles.js'
import { userChanges } from '../views/people.js'

afterEach(() => vi.unstubAllGlobals())

describe('a slug in a command somebody pastes', () => {
  it('is used only when it is a plain slug', () => {
    expect(exampleSlug('on-call_2')).toBe('on-call_2')
    for (const slug of ['a; rm -rf ~', "a' $(id) '", '-rf', 'a b', undefined]) expect(exampleSlug(slug)).toBe('handbook')
  })
})

describe('parsing a hostile skill', () => {
  it('takes linear time', () => {
    const lines = [
      `# a${' '.repeat(100_000)}b`,
      `#${' '.repeat(100_000)}\u2028`,
      `- ${' '.repeat(100_000)}\u2028`,
      `\`\`\`${' '.repeat(100_000)}!`,
      `a | b\n${' '.repeat(100_000)}x`,
      '['.repeat(100_000),
      '**a '.repeat(25_000),
      '[a]('.repeat(25_000),
    ]
    const started = Date.now()
    for (const line of lines) parseMarkdown(line)
    expect(Date.now() - started).toBeLessThan(5000)
  }, 60_000)

  it('still reads what it read', () => {
    expect(parseMarkdown('## C# ##\n')[0]).toMatchObject({ level: 2, inline: [{ text: 'C# ' .trim() }] })
    expect(parseMarkdown('``` ts\nx\n```')[0]).toMatchObject({ kind: 'code', lang: 'ts', text: 'x' })
    expect(parseMarkdown('| a | b |\n|:---|---:|\n| 1 | 2 |')[0]).toMatchObject({ kind: 'table' })
    expect(parseInline('[x](y) **z**')).toHaveLength(3)
  })
})

describe('what the rendered view draws', () => {
  it('keeps a reference file whole and shows SKILL.md’s frontmatter', () => {
    const text = '---\ndo: this\n---\nbody'
    expect(renderedParts('reference.md', text)).toEqual({ front: undefined, body: text })
    expect(renderedParts('SKILL.md', text)).toEqual({ front: '---\ndo: this\n---', body: 'body' })
  })
})

describe('a zip before it is written', () => {
  it('lists its paths from the directory', () => {
    const entry = (name: string) => {
      const head = new Uint8Array(46 + name.length)
      const view = new DataView(head.buffer)
      view.setUint32(0, 0x02014b50, true)
      view.setUint16(28, name.length, true)
      head.set(new TextEncoder().encode(name), 46)
      return head
    }
    const entries = ['s/SKILL.md', 's/scripts/run.sh', '__MACOSX/s/x'].map(entry)
    const length = entries.reduce((sum, e) => sum + e.length, 0)
    const zip = new Uint8Array(length + 22)
    entries.reduce((at, e) => (zip.set(e, at), at + e.length), 0)
    const end = new DataView(zip.buffer, length)
    end.setUint32(0, 0x06054b50, true)
    end.setUint16(10, entries.length, true)
    expect(zipPaths(zip)).toEqual(['SKILL.md', 'scripts/run.sh'])
    expect(zipPaths(new Uint8Array(40))).toBeUndefined()
  })
})

describe('a change under review', () => {
  it('writes out what a screen would not draw', () => {
    expect(revealHidden('a\u202Eb\u{E0041}c')).toBe('a<U+202E>b<U+E0041>c')
  })
})

describe('naming an application', () => {
  it('adds the host a metadata document came from', () => {
    expect(applicationName({ clientId: 'https://evil.example/c.json', clientName: 'Claude' })).toBe('Claude (evil.example)')
    expect(applicationName({ clientId: 'abc123', clientName: 'Claude' })).toBe('Claude')
  })
})

describe('saving a person', () => {
  const user = { role: 'member', disabledAt: null, externalId: null } as const

  it('sends only what was changed', () => {
    expect(userChanges(user, { role: 'member', enabled: true, subject: '' })).toEqual({})
    expect(userChanges(user, { role: 'org_admin', enabled: true, subject: '' })).toEqual({ role: 'org_admin' })
  })
})

describe('a renewal that outlives the session', () => {
  it('is not stored after signing out', async () => {
    const store = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    })
    signInWithToken('old', 'https://api.test')
    store.set('nacre.admin.refresh', 'r1')
    vi.stubGlobal('fetch', (url: string) => {
      if (!String(url).includes('/auth/refresh')) return Promise.resolve(new Response('{}', { status: 401 }))
      // The person presses Sign out while the server is answering.
      store.clear()
      return Promise.resolve(Response.json({ access_token: 'new', refresh_token: 'r2', token_type: 'Bearer', expires_in: 900 }))
    })

    await client().me().catch(() => undefined)

    expect([...store.values()]).not.toContain('r2')
  })
})
