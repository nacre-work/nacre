import { describe, expect, it } from 'vitest'

import { isGlobalAddress } from '../egress.js'
import { notificationText, plainName } from '../notifications.js'
import { checkSkill } from '../skill.js'

describe('what a notification refuses as a link', () => {
  it('refuses a port, a query, a trailing dot and another script', () => {
    for (const link of [
      'evil.example:443/login',
      'evil.example:8080',
      'go to evil.example?x=1',
      'evil.example#a',
      'evil.example./login',
      'пример.рф/вход',
      'münchen.example/x',
    ]) {
      expect(notificationText('s', link)).toHaveProperty('refused')
      expect(plainName(link)).not.toBe(link)
    }
  })

  it('keeps ordinary prose', () => {
    for (const prose of ['Did you read report.pdf?', 'See example.com.', 'e.g. the handbook # 3', 'At 10:30 today']) {
      expect(notificationText('s', prose)).not.toHaveProperty('refused')
    }
  })
})

describe('skill paths on a case-insensitive filesystem', () => {
  const main = '---\nname: notes\ndescription: Notes.\n---\nBody\n'

  it('refuses two names that differ only in case, and marks Scripts/', () => {
    expect(checkSkill({ 'SKILL.md': main, 'skill.md': 'x' }).kind).not.toBe('skill')
    expect(checkSkill({ 'SKILL.md': main, 'a.md': 'x', 'A.md': 'y' }).kind).not.toBe('skill')
    const checked = checkSkill({ 'SKILL.md': main, 'Scripts/run.sh': 'x' })
    expect(checked.kind === 'skill' && checked.skill.hasScripts).toBe(true)
  })
})

describe('IPv4-translated addresses', () => {
  it('are not public', () => {
    expect(isGlobalAddress('::ffff:0:a9fe:a9fe')).toBe(false)
  })
})
