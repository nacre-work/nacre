# parser

A Python sidecar. One of two — `services/embedding_adapter` is the other.

The contract is deliberately narrow so the component stays replaceable:

```
POST /parse   bytes + content-type  →  { text, blocks[], metadata }
```

**Two dependencies, `pdf-inspector` and `anydoc`, pinned exactly.** This
process runs attacker-supplied bytes through whatever it depends on, so each
extractor is chosen for dependency surface before anything else;
`services/parser/requirements.txt` argues both choices at length, including
why the pure-Python parser the first replaced was given up and why PDF does
not go through the second. The formats it reads are the rows of `FORMATS` in
`app.py`, held against the core's `packages/core/formats.ts` by its own suite.
Nothing about either leaks outward, and if a good enough TypeScript
equivalent shows up this service gets swapped wholesale with no changes
anywhere else.

**What one request may hold, and for how long.** A fetch has a 60-second
deadline over all of it — connect, redirects, headers, chunk framing and body —
enforced by shutting its sockets down, because a server dripping one byte at a
time stays inside any per-read timeout forever. A redirect's body is never read,
and a request body has 60 seconds to arrive. A binary document is extracted in a
child process with 90 seconds and `NACRE_PARSER_EXTRACT_MEMORY_MB` of memory
(1024 by default), so a file that makes a native extractor allocate or spin
costs one refusal. At most
eight documents are parsed at once. A request past that waits up to thirty
seconds before reading its body, and is then answered `503`; the worker reads
that as `unavailable` and tries again later rather than failing the document.
