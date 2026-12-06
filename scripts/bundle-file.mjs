/**
 * The file a request for `url` names inside `bundle`, or `undefined`.
 *
 * Four scripts here serve the console's built bundle to a browser on loopback,
 * and each joined the request's path onto the bundle directory and read
 * whatever that named. `join` resolves `..`, so `/../../etc/passwd` read
 * outside it; two of the four guarded with `file.startsWith(BUNDLE)`, which a
 * sibling directory named `dist-old` passes; and a directory passed
 * `existsSync` and then crashed the server on `readFileSync`. Loopback and a
 * test run bound what that was worth — it is still a file server that reads
 * any file, and four copies of it with nothing that knew there were four.
 *
 * Decoded before it is resolved, because `%2e%2e` is what a browser sends for
 * a `..` it did not normalise; a path that does not decode is not a file.
 */
import { statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

export function bundleFile(bundle, url) {
  let path
  try {
    path = decodeURIComponent((url ?? '/').split('?')[0].split('#')[0])
  } catch {
    return undefined
  }
  const root = resolve(bundle)
  const file = resolve(root, `.${sep}${path === '/' ? 'index.html' : path}`)
  const inside = relative(root, file)
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined
  try {
    return statSync(file).isFile() ? file : undefined
  } catch {
    return undefined
  }
}
