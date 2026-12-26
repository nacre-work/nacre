# Releasing

What ships, from where, and the one part of it that a person has to do.

[upgrading.md](./upgrading.md) is the same event from the other side — what an
operator does when a release comes out. This is what happens inside the
repository to produce one.

## A release is a merge

A version is a string every publishable `packages/*/package.json` agrees on.
Merging that agreement to `main` **is** the release: no tag to push, no button.
`decide` reads the manifests and asks the registry; if the version names
something npm does not have, the pipeline runs every gate a pull request runs,
publishes, and writes the `v{version}` tag and the GitHub release **after** the
artifacts exist.

That means a release does not always need a version bump. Publishing is decided
by *what the registry is missing*, so a package added at the current version is
published on the next merge to `main` without one.

**The Helm chart moves with them.** `deploy/helm/nacre/Chart.yaml` carries the
same string as `version` and as `appVersion`, because `appVersion` is what every
image tag the chart does not pin resolves to — so a chart left behind installs a
release its templates were not written for. `lint:chart-version` fails a pull
request that moves the manifests and not the chart.

## What is published

| Package | Registry | |
|---|---|---|
| `@nacre.work/core` | npm, public | data model, resolver, shared types |
| `@nacre.work/api` | npm, public | REST API and authorization service |
| `@nacre.work/mcp` | npm, public | MCP server, and the `nacre-mcp` STDIO binary |
| `@nacre.work/sdk` | npm, public | the TypeScript client an application installs |
| `@nacre.work/cli` | npm, public | the `nacre` command a person runs |
| `@nacre.work/worker` | **not published** | reached through the image's entry point |
| `@nacre.work/admin` | **not published** | a static bundle the `web` front door serves |

`lint:publish` holds this table against the manifests: a package that is
publishable and absent here fails, and so does one listed here that has become
`private`. The table is not decoration — it is the thing that made somebody read
the section below.

Images are separate and are listed in [upgrading.md](./upgrading.md). Each is
pushed to `ghcr.io/nacre-work/<image>` and, by the same build, mirrored to
Docker Hub as `nacrecontextlayer/<image>`; `lint:images` holds the mirror tag
beside every canonical one, so a registry added to one push step and not the
next fails here. The two secrets the mirror signs in with, `DOCKER_USER` and
`DOCKER_PAT`, are organization secrets, which the private repositories cannot
read on this plan — the commercial image is not mirrored, and that is also a
decision: it is gated by a GitHub token on `ghcr.io`, and a second registry
would be a second credential for the same customer.

## Who can publish

The two jobs that publish name the `release` environment, and the workflow runs
from `main` only. The second line can be edited on a branch, so the control is
configuration outside this repository, done once by an administrator:

1. **Settings → Environments → `release`**: deployment branches limited to
   `main`. GitHub creates a missing environment with no restriction, so until
   this is set the environment holds nothing back.
2. **npmjs.com**, for every published package: set the trusted publisher's
   environment to `release`. A workflow run outside it is then refused by npm.
3. **Docker Hub**: put a push-capable `DOCKER_PAT` in the `release`
   environment's secrets, and make the organization-wide one read-only. Other
   workflows use it only to pull.

## Adding a publishable package

Five things, and **the last one is not automatic**.

1. **`publishConfig: { "access": "public" }`.** A scoped package defaults to
   `restricted` on npm. Without this the first publish either creates a private
   package — which anonymous `npx` cannot reach, and which returns `404` to
   anyone not logged in, so it looks like it was never published at all — or is
   refused outright depending on the account's plan.
2. **`files`, plus `LICENSE` and `NOTICE`.** Run `pnpm sync:legal`. Apache 2.0
   §4(a) and §4(d) travel with anything redistributed and npm collects them only
   from a package's own root, so a workspace with one copy at the repository
   root publishes neither. `lint:legal` fails without them.
3. **The same version as everything else.** They ship together and reference
   each other by exact version; one left behind publishes a tree that resolves
   to two different cores. `lint:publish` fails on a disagreement.
4. **A `README.md` that is the package's page**, because that is what it is.
   npm renders it as the whole body and shows only `description` when there is
   nothing else, so a stub publishes a storefront that says one sentence. It has
   to link [nacre.work](https://nacre.work) and the documentation **by absolute
   URL** — a relative link is correct in the repository, resolves against
   npmjs.com when read there, and 404s — and name the licence, which is the
   question somebody is on that page to answer. `lint:publish` holds all of it.
5. **Configure trusted publishing for the new name, by hand, on npmjs.com —
   before merging.**

### Why the fifth one cannot be automatic

The pipeline authenticates to npm with a short-lived token exchanged from a
GitHub OIDC token. Trusted publishing is configured **per package**, on the
package's own settings page — which does not exist until the package does. So
the very first publish of a new name is the one publish the pipeline cannot
perform.

The failure is worth recognising because it does not say what it is: npm falls
through to publishing unauthenticated and the registry answers **`404`, claiming
the package does not exist**. It reads as a typo in the name or a broken
registry. The publish step runs `npm publish --loglevel verbose` for exactly
this reason — the token exchange failing is logged at that level and nowhere
else.

And it fails **after** the merge, on `main`, on the commit that is already the
release. That is the shape this repository takes most seriously, which is why
this section exists rather than a comment somewhere.

The way through it, once — **through the pipeline, not from a laptop**. The
`release` workflow takes inputs for exactly this:

| Input | |
|---|---|
| `packages` | the names to publish, space separated. Empty means whatever the registry is missing, which is the normal path |
| `dry_run` | run every gate, pack, print the manifests that would be published, and stop |

Run it with `dry_run` first and read the printed manifest — a dependency showing
`workspace:*` is the defect below, and the job refuses to publish one either
way. Then run it again with `dry_run` off.

If the name is so new that trusted publishing cannot be configured for it yet,
the fallback is still not a bare `npm publish`:

```bash
pnpm --filter @nacre.work/<name> pack --pack-destination /tmp
npm publish --access public /tmp/<name>-<version>.tgz
```

Publish the **tarball**, never the directory.

Then open the package on npmjs.com and add the trusted publisher for this
repository and the `release` workflow. Every later version publishes itself.

### Why not a bare `npm publish` from the package directory

Because it produces a package nobody can install, and it does it silently.

A workspace dependency is written `"@nacre.work/sdk": "workspace:*"`, and
**`pnpm pack` is what rewrites that into a concrete version**. npm does not
understand the protocol and does not try: it publishes the manifest as written,
`workspace:*` and all, and then every `npm install` and every `npx` fails on
resolution. Nothing about the publish itself fails — the tarball uploads, the
page renders, the version appears.

This is not hypothetical and it is not a hypothetical this document invented.
`@nacre.work/cli@0.14.3` was published exactly this way, from a version of this
page that said `npm publish --access public` and nothing else. The registry
holds it with `{"@nacre.work/sdk":"workspace:*"}` while every package the
pipeline published carries `{"@nacre.work/core":"0.14.3"}`.

The knowledge already existed, in a comment in `.github/workflows/release.yml`
above the two commands the pipeline runs:

> `pnpm pack` still packs, because it is what rewrites `workspace:*` into a
> concrete version. npm publishes the manifest as written, protocol and all,
> and every install then fails on resolution.

A rule that lives only in a comment does not travel to the next file, which is
this repository's own stated lesson about `workflow_dispatch`. It travels now:
`lint:publish` holds this page's procedure against the workflow's, so a
divergence fails rather than being discovered on the registry.

### Fixing a manifest that reached the registry

Do not unpublish. Removing the only version of a package takes the name out of
circulation for 24 hours and the trusted publisher configured against it with
it, which turns a bad manifest into a bad manifest *and* no way to replace it.

Bump the version across every publishable manifest and merge — the pipeline
republishes all of them correctly, because it packs with pnpm. Then mark the
broken one so nobody installs it by pin:

```bash
npm deprecate @nacre.work/<name>@<version> "broken manifest, use <next>"
```

**Check it worked from outside**, not from the machine that published it:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://registry.npmjs.org/@nacre.work%2F<name>
```

`200` is published and public. **`404` is not "not yet propagated"** — it is
either not published or published `restricted`, and those are the two states
this whole section exists to keep apart. An authenticated `npm view` cannot tell
you which, because it can see a restricted package; an anonymous request is the
only thing that answers the question a user will be asking.
