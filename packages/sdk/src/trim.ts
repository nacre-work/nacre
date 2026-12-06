/**
 * `text` without any run of `char` at its end.
 *
 * A loop rather than `text.replace(/\/+$/, '')`, and the difference is not
 * style. That regular expression is not anchored at the start, so the engine
 * tries it from every position: on a long run of the character followed by
 * anything else, each attempt consumes the rest of the run and then fails at
 * `$`, which is quadratic in the run's length — 50,000 slashes and an `x` took
 * four seconds of the only thread a Node process has. Measured, not reasoned;
 * the idiom looks too simple to backtrack and is not.
 *
 * `lint:trailing-strip` refuses the regular expression wherever it is written.
 * The core carries the same function; this package may not import the core.
 */
export function trimTrailing(text: string, char: string): string {
  let end = text.length
  while (end > 0 && text[end - 1] === char) end -= 1
  return end === text.length ? text : text.slice(0, end)
}
