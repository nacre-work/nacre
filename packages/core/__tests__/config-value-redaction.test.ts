import { describe, expect, it } from 'vitest'

import { ConfigError, loadConfig } from '../config.js'

describe('a refused URL in a startup error', () => {
  it('is not printed with its credentials', () => {
    for (const env of [
      { NACRE_PARSER_ENDPOINT: 'ftp://user:hunter2@parser' },
      { NACRE_PARSER_ENDPOINT: 'http://user:hunter2@[parser' },
    ]) {
      let message = ''
      try {
        loadConfig(env)
      } catch (error) {
        message = error instanceof ConfigError ? error.message : String(error)
      }
      expect(message).toContain('NACRE_PARSER_ENDPOINT')
      expect(message).not.toContain('hunter2')
    }
  })
})
