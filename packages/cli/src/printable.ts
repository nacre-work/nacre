/**
 * Text that came from somewhere else, made safe to write to a terminal.
 *
 * A document title, a chunk, a layer name and an entry in the access log are
 * written by whoever may write them, and a terminal obeys what it is sent: an
 * escape sequence rewrites or hides lines already printed, and a newline inside
 * one value forges a line of its own. Each such character is shown as its code
 * instead. `--json` output is not passed through here.
 */

// C0, DEL, C1, the line separators and the controls that reorder text.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g

const escape = (char: string): string => {
  const code = char.charCodeAt(0)
  if (char === '\n') return '\\n'
  return code < 0x100
    ? `\\x${code.toString(16).padStart(2, '0')}`
    : `\\u${code.toString(16).padStart(4, '0')}`
}

export function printable(text: string): string {
  return text.replace(UNSAFE, escape)
}

/** The same for a message this program wrote over several lines. */
export function printableLines(text: string): string {
  return text.split('\n').map(printable).join('\n')
}

/** Every string in a response, keys included, for a renderer to read. */
export function clean<T>(value: T): T {
  if (typeof value === 'string') return printable(value) as T
  if (Array.isArray(value)) return value.map((item) => clean(item)) as T
  if (typeof value !== 'object' || value === null || value instanceof Date) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [printable(key), clean(item)]),
  ) as T
}
