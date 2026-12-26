import { NacreError, trimTrailing } from '@nacre.work/sdk'

import {
  client,
  explain,
  readBase,
  readToken,
  requestPasswordReset,
  signInMethods,
  signInSecondFactor,
  signInWithPassword,
  signInWithToken,
  signOut,
  whenSessionEnds,
  signInWithKey,
  enrolmentClient,
  keepEnrolmentSession,
  type EnrolmentPending,
  type SecondFactorPending,
} from './api.js'
import * as webauthn from './webauthn.js'
import { clear, h } from './dom.js'
import { loadExtensions, type ConsoleView, type ConsoleViewer } from './extensions.js'
import { accountsView } from './views/accounts.js'
import { auditView } from './views/audit.js'
import { connectionsView } from './views/connections.js'
import { proposalsView } from './views/proposals.js'
import { consentView } from './views/consent.js'
import { grantsView } from './views/grants.js'
import { layersView } from './views/layers.js'
import { peopleView } from './views/people.js'
import { resetView } from './views/reset.js'
import { modelsView } from './views/models.js'
import { searchView } from './views/search.js'
import { securityView } from './views/security.js'
import { skillsView } from './views/skills.js'

/**
 * The community admin UI.
 *
 * One organization, which is the whole of the open core's model — the global
 * admin, quotas, and cross-organization anything are commercial and do not
 * belong here (docs/licensing.md).
 *
 * Sign in with the address and password `init` printed, or paste a token. The
 * first is what a person has and it renews itself; the second is what `init`
 * and a service account key are, and it lasts exactly as long as the credential
 * does.
 *
 * Routed on the hash so it can be served as static files from any path without
 * the server needing a rewrite rule, which is what makes it a directory nginx
 * hands out rather than an application to deploy.
 */

/**
 * Who a screen is offered to, as a predicate over what the server said.
 *
 * Not a second permission model — the API decides. This is the UI declining to
 * *offer* what it knows will be refused, which is a different job: the refusal
 * is a `404` by invariant 4, and a `404` under a button reads as a broken
 * application rather than as a permission the person does not hold. That is
 * exactly what happened — a member saw "New user", pressed it, and got nothing
 * with no explanation.
 *
 * **A boolean was too coarse, and the access log is what showed it.** Every
 * screen here used to be behind one `adminOnly` flag meaning `administers`,
 * which was true of all of them until `/v1/audit` — that endpoint admits
 * `administers(auth) || administersTenants(auth)`, two roles seeing two
 * different logs. Under one flag the screen was either hidden from a platform
 * administrator the server would have answered, or offered to a member it would
 * not. Hiding what the server allows is the same defect as offering what it
 * refuses, arriving from the other side.
 *
 * So each route carries the server's own rule. `administers` is reported by
 * `GET /v1/me`; `platformAdmin` is the role, which is what
 * `administersTenants(auth)` is and has no ceiling question.
 *
 * Search and Layers stay for everybody: both answer with whatever the caller
 * has been granted, which for a member with no grants is an empty list and an
 * honest one.
 */
/**
 * The same shape a console extension is handed, and deliberately one type
 * rather than two: a screen from `nacre-enterprise-web` decides who it is for
 * by asking exactly what a screen in this file asks.
 */
type Viewer = ConsoleViewer & { readonly managesEmbedders: boolean; readonly pendingProposals: number }

/**
 * A core route, whose `shows`/`render` take the richer internal `Viewer`.
 *
 * An extension's `ConsoleView` takes the contract's `ConsoleViewer`, which is
 * *wider* than `Viewer`, so it is assignable here — a screen that reads fewer
 * viewer fields fits where more are offered. This is what lets the merged list
 * hold both without `managesEmbedders` leaking onto the extension contract.
 */
interface Route {
  readonly hash: string
  readonly label: string
  readonly shows: (viewer: Viewer) => boolean
  readonly render: (root: HTMLElement, viewer: Viewer) => void
  /**
   * Reachable, and never a nav item — not even while it is the screen open.
   * The proposals screen, whose way in is the line `route` draws above every
   * other screen while something waits.
   */
  readonly navless?: boolean
}

const anybody = (): boolean => true
const administers = (v: Viewer): boolean => v.administers

/**
 * The organization's screens, and the extension point sits at the end of them.
 *
 * Two arrays rather than one because the console already draws that line in
 * prose: everything above is about the organization and is gated on what the
 * server says this token administers, and everything below is about the person
 * signed in and cannot be gated at all. An extension's screens are the first
 * kind — they administer an installation or a tenant — so they belong between
 * the two rather than after everything, which is where an appended list would
 * put them and where they would read as an afterthought in the nav.
 */
const ORGANIZATION_ROUTES: readonly Route[] = [
  { hash: '#/search', label: 'Search', render: (root) => searchView(root), shows: anybody },
  { hash: '#/layers', label: 'Layers', render: (root) => void layersView(root), shows: anybody },
  // Everybody: a member reads what their agents are told, and the panel asks
  // the server whether this caller may write each level rather than guessing
  // from the role. A platform administrator gets the installation's level here
  // and no organization's — rule 2 — which is why the viewer is passed in.
  {
    hash: '#/skills',
    label: 'Skills',
    render: (root, viewer) => void skillsView(root, viewer.platformAdmin),
    shows: anybody,
  },
  { hash: '#/grants', label: 'Grants', render: (root) => void grantsView(root), shows: administers },
  { hash: '#/people', label: 'People', render: (root) => void peopleView(root), shows: administers },
  {
    hash: '#/accounts',
    label: 'Service accounts',
    render: (root) => void accountsView(root),
    shows: administers,
  },
  // Only where the server would answer the write — org_admin and the
  // tenant-providers switch on. `managesEmbedders` is not on the extension
  // contract; it is a fact this console reads off `/v1/me`, so the route's
  // `shows` takes the richer internal Viewer.
  {
    hash: '#/models',
    label: 'Models',
    render: (root) => void modelsView(root),
    shows: (v: Viewer) => v.managesEmbedders,
  },
  // Both roles, and the two see different logs. `/v1/audit` is the one endpoint
  // here that admits a `platform_admin`, and the screen says which log is on
  // the page rather than leaving somebody to wonder why there are no document
  // reads in it.
  {
    hash: '#/audit',
    label: 'Access log',
    render: (root, viewer) => void auditView(root, viewer.platformAdmin),
    shows: (v) => v.administers || v.platformAdmin,
  },
]

/**
 * The person's own screens.
 *
 * Approving a connection is not an administrative act — it is the same
 * permission as issuing the grant that makes the agent worth anything — so
 * ending one must not be either. The listing shows a member their own and an
 * administrator the organization's; the API decides that, not this table.
 *
 * Security is everybody's and cannot be otherwise: everyone who signs in has
 * one of these, and an administrator has no more business in that screen than
 * anybody else — the API answers only for the caller.
 */
const PERSONAL_ROUTES: readonly Route[] = [
  { hash: '#/security', label: 'Security', render: (root) => void securityView(root), shows: anybody },
  {
    hash: '#/connections',
    label: 'Connections',
    render: (root) => void connectionsView(root),
    shows: anybody,
  },
  // Personal rather than administrative, although only an administrator has
  // any: a proposal waits for the one person whose connection made it, and no
  // other administrator sees it. The administrative MCP's own result names
  // this hash, so a client that renders no panel has somewhere to send them.
  //
  // Not in the nav at all. It was there permanently first — an empty screen
  // nearly always, since a proposal lives ten minutes — and then only while
  // something waited, and either way it was the tenth item and wrapped the nav
  // onto a second line at 1280. A link in the masthead wrapped it too, by
  // taking the room the nav had left. So what is waiting is a line above the
  // screen, on every screen but this one — see `route`.
  {
    hash: '#/proposals',
    label: 'Proposals',
    render: (root) => void proposalsView(root),
    shows: administers,
    navless: true,
  },
]

/**
 * What an extension registered, once it has been asked.
 *
 * Empty until then and empty on the open image, whose `extensions.js` registers
 * nothing. A `hash` an extension shares with a core route is dropped rather than
 * shadowing it: a module must not be able to replace Grants with a screen of
 * its own, and the nav would show the label twice besides.
 */
let extraRoutes: readonly ConsoleView[] = []
let extensionProblem: string | null = null

const routes = (): readonly Route[] => {
  const taken = new Set([...ORGANIZATION_ROUTES, ...PERSONAL_ROUTES].map((r) => r.hash))
  return [
    ...ORGANIZATION_ROUTES,
    ...extraRoutes.filter((r) => !taken.has(r.hash)),
    ...PERSONAL_ROUTES,
  ]
}

function mark(): SVGElement {
  // The six strata, in order, as the mark draws them. Not reordered and not
  // recoloured — the progression mirrors how the layer grows, and it is the one
  // thing in the brand that is not a stylistic call.
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 32 32')
  svg.setAttribute('class', 'mark')
  svg.setAttribute('aria-hidden', 'true')

  const defs = document.createElementNS(ns, 'defs')
  const g = document.createElementNS(ns, 'g')
  g.setAttribute('fill', 'none')
  g.setAttribute('stroke-width', '3.4')
  g.setAttribute('stroke-linecap', 'round')
  g.setAttribute('stroke-linejoin', 'round')

  for (let i = 0; i < 6; i++) {
    const clip = document.createElementNS(ns, 'clipPath')
    clip.setAttribute('id', `adm-s${i}`)
    const rect = document.createElementNS(ns, 'rect')
    rect.setAttribute('x', '0')
    rect.setAttribute('y', String(4 + i * 4.115))
    rect.setAttribute('width', '32')
    rect.setAttribute('height', '3.42')
    clip.append(rect)
    defs.append(clip)

    const path = document.createElementNS(ns, 'path')
    path.setAttribute('d', 'M5.7 26.3 V5.7 L26.3 26.3 V5.7')
    path.setAttribute('stroke', `var(--n-s${i + 1})`)
    path.setAttribute('clip-path', `url(#adm-s${i})`)
    g.append(path)
  }

  svg.append(defs, g)
  return svg
}

function shell(): { main: HTMLElement; nav: HTMLElement } {
  const main = h('main', { class: 'main', id: 'main' })
  const nav = h('nav', { class: 'nav', 'aria-label': 'Sections' })

  const status = h('span', { class: 'status', title: 'Liveness only; it touches no dependency' }, 'checking…')
  void client()
    .health()
    .then((ok) => {
      status.className = `status ${ok ? 'up' : 'down'}`
      status.textContent = ok ? 'API reachable' : 'API unreachable'
    })

  document.body.replaceChildren(
    h('a', { class: 'skip', href: '#main' }, 'Skip to content'),
    h('header', { class: 'masthead' },
      h('div', { class: 'brand' }, mark(), h('span', {}, 'Nacre'), h('span', { class: 'brand-sub' }, 'admin')),
      nav,
      h('div', { class: 'masthead-right' },
        status,
        h('code', { class: 'base', title: 'Where this UI is sending requests' }, readBase().replace(/^https?:\/\//, '')),
        h('button', { class: 'btn btn-quiet', onclick: () => {
          // The screen changes first. Revoking the refresh token is a request
          // that can fail, and someone who clicked "sign out" should not be
          // left looking at an administration console while it retries.
          void signOut()
          start()
        } }, 'Sign out'),
      ),
    ),
    main,
  )

  return { main, nav }
}

function route(main: HTMLElement, nav: HTMLElement, viewer: Viewer): void {
  // Not a section and deliberately not in the nav: an application sends a
  // browser here, and it carries the request in the fragment. Available to
  // everybody who can sign in, because choosing an agent is not an
  // administrative act — it is the same permission as issuing the grant that
  // makes the agent worth anything.
  /*
   * Setting a password from a recovery link.
   *
   * Before the sign-in check and outside the nav, like the consent screen and
   * for the same reason: whoever arrives here has no session — that is the
   * whole point of the link — and a router that asked them to sign in first
   * would be asking for the thing they came to replace.
   */
  if (location.hash.startsWith('#/reset')) {
    clear(nav)
    clear(main)
    resetView(main)
    return
  }

  if (location.hash.startsWith('#/consent')) {
    clear(nav)
    clear(main)
    void consentView(main)
    return
  }

  const allowed = routes().filter((r) => r.shows(viewer))
  const hash = location.hash === '' ? allowed[0]!.hash : location.hash
  // A member who follows a bookmark to #/people lands on the first screen they
  // can use rather than on an empty one that keeps 404ing in the background.
  const current = allowed.find((r) => r.hash === hash) ?? allowed[0]!

  clear(nav)
  for (const r of allowed) {
    if (r.navless === true) continue
    nav.append(
      h('a', {
        href: r.hash,
        class: r === current ? 'active' : '',
        ...(r === current ? { 'aria-current': 'page' } : {}),
      }, r.label),
    )
  }

  clear(main)
  current.render(main, viewer)

  // Said once, and **outside `main`**, because every view opens with
  // `clear(root)` — the first version appended it here and the screen wiped it
  // on the same turn, which rendered a nav that was simply shorter than a
  // platform administrator expected with nothing explaining why. Found by
  // looking at the picture rather than by the type checker, which is the fourth
  // defect this console has surfaced that way.
  //
  // It is a statement about the *account* rather than about the installation,
  // which is the distinction the Security screen's message had to learn too:
  // "not available on this installation" would blame a deployment for a
  // property of the person signed in.
  //
  // It also has to stay true on an image that adds screens. An extension's
  // views are the *installation's* — organizations, tenancy, the default model
  // — so "this organization's administrative screens are not here" holds either
  // way; what did not was the sentence after it, which called the access log
  // "the one exception" and therefore made a claim about the whole nav. Seen on
  // `nacre-enterprise-web`, where two more items sit beside it and the count
  // reads as wrong. So it names what this role reaches *in this organization*,
  // which is a statement nothing outside this file can falsify.
  const banner = document.getElementById('elsewhere')
  banner?.remove()
  if (viewer.platformAdmin && !viewer.administers) {
    main.before(
      h('p', { class: 'banner', id: 'elsewhere' },
        'You are signed in as a platform administrator. That role administers the ' +
        'installation rather than this organization, so this organization\u2019s administrative ' +
        'screens — grants, people, service accounts — are not here; an org_admin of it reaches ' +
        'them. Of this organization you see the access log, which shows administrative actions ' +
        'and never which documents were read.'),
    )
  }

  /*
   * And the other banner, for the failure that has nothing on the screen to be
   * wrong about.
   *
   * An extension that could not be loaded, was built for a contract this
   * console does not speak, or registered something that is not a view, leaves
   * a nav that is simply shorter than the person paid for. That is the "hiding
   * what the server allows" defect with no server involved, and the only way to
   * notice it is to be told — so this says which of those happened, in the one
   * place somebody looking for the missing screens will be.
   *
   * `.warn` rather than `.banner`: the platform administrator's message
   * describes a correct arrangement, and this one describes an image that needs
   * changing.
   */
  /*
   * What an agent proposed and nobody has decided yet, said above every screen
   * but the one that lists it. A proposal expires in ten minutes, so a person
   * who does not see this in time loses it — which is the argument for a line
   * on every screen over an item in a nav that is already full.
   */
  document.getElementById('waiting')?.remove()
  const n = viewer.pendingProposals
  if (n > 0 && current.hash !== '#/proposals') {
    main.before(
      h('p', { class: 'banner', id: 'waiting' },
        n === 1 ? 'A change an agent proposed is waiting for you. ' : `${String(n)} changes an agent proposed are waiting for you. `,
        h('a', { href: '#/proposals' }, n === 1 ? 'Review it' : 'Review them'),
        ' — nothing happens until you apply.'),
    )
  }

  const broken = document.getElementById('extensions')
  broken?.remove()
  if (extensionProblem !== null) {
    main.before(h('p', { class: 'warn', id: 'extensions' }, extensionProblem))
  }
}

/**
 * The sign-in screen.
 *
 * Two tabs, and the order is the recommendation. A password gets a session that
 * renews itself; a pasted token expires when it expires — an hour for the one
 * `init` prints, and never for a service account key, which is why both are
 * still here.
 *
 * The token tab says where each kind comes from, because a field labelled just
 * "Token" leaves a first-time operator with nowhere to look.
 */
function signInView(): void {
  const message = h('p', { class: 'form-message' })
  const forms = h('div', {})

  const say = (text: string, bad = false): void => {
    message.className = bad ? 'form-message error' : 'form-message'
    message.textContent = text
  }

  const passwordForm = (): HTMLElement => {
    const email = h('input', { class: 'input', type: 'email', autocomplete: 'username', required: true })
    const password = h('input', {
      class: 'input',
      type: 'password',
      autocomplete: 'current-password',
      required: true,
    })
    const organization = h('input', { class: 'input', placeholder: 'only if you have accounts in several' })
    const base = h('input', { class: 'input mono', value: readBase() })

  /**
     * The recovery link, if this installation can send one.
     *
     * Re-asked whenever the API field changes, because the answer belongs to the
     * deployment being signed in to and somebody pointing the console at a
     * different one is asking a different question.
     */
    const recoveryLink = h('p', { class: 'hint under-action' })
    const askWhetherRecoveryExists = (): void => {
      clear(recoveryLink)
      void signInMethods(trimTrailing(base.value.trim(), '/')).then((methods) => {
        if (!methods.passwordReset) return
        clear(recoveryLink)
        recoveryLink.append(
          h('a', {
            href: '#',
            onclick: (event: Event) => {
              event.preventDefault()
              forgotten(email.value.trim(), trimTrailing(base.value.trim(), '/'), say)
            },
          }, 'Forgotten your password?'),
        )
      })
    }

    /**
     * Ask for a link, and say the same thing either way.
     *
     * The message is deliberately about what *this screen* did rather than about
     * what exists: the server answers 204 for an address with no account, and a
     * console that said "sent" only sometimes would hand back the information the
     * API refuses to give.
     */
    const forgotten = (address: string, baseUrl: string, say: (text: string, bad?: boolean) => void): void => {
      if (address === '') return say('Type your email address first.', true)
      say('Asking…')
      void requestPasswordReset(baseUrl, address)
        .then(() => say(`If ${address} has an account here, a link is on its way. It works once and expires in an hour.`))
        .catch((error: unknown) => say(explain(error), true))
    }

    /**
     * Enrolment, on the sign-in screen, because a policy will not let this
     * person in until they have a factor.
     *
     * It replaces the form for the same reason `askForCode` does: the password
     * is spent, and a screen still showing it invites a retype that starts a
     * second sign-in and invalidates the challenge in hand.
     *
     * **The recovery codes are shown before the console opens.** They are
     * printed once, and signing somebody straight in would be this screen
     * throwing away the only thing that gets them back after a lost phone —
     * which an administrator deliberately cannot undo.
     */
    const askToEnrol = (
      pending: EnrolmentPending,
      say: (text: string, bad?: boolean) => void,
      start: () => void,
    ): void => {
      const api = enrolmentClient({ challenge: pending.challenge, baseUrl: pending.baseUrl })
      const offersKey = pending.kinds.includes('webauthn') && webauthn.usable()
      const offersCode = pending.kinds.includes('totp')

      /** The last screen before the console, and the only sight of the codes. */
      const showCodes = (codes: readonly string[]): void => {
        clear(forms)
        forms.append(
          h('div', {},
            h('h2', {}, 'Save these recovery codes'),
            h('p', {},
              'Each one works instead of your authenticator, once. They are shown now and ' +
              'never again — this installation keeps only their hashes.'),
            h('pre', { class: 'secret' }, codes.join('\n')),
            h('p', { class: 'hint' },
              'If you lose both, an administrator cannot get you back in: they can reset a ' +
              'password and deliberately cannot touch a second factor.'),
            h('button', {
              type: 'button',
              class: 'btn btn-primary btn-block',
              onclick: () => start(),
            }, 'Continue'),
          ),
        )
      }

      /** Adopt the session the confirm handed back, or say why there is none. */
      const finish = (confirmed: { recoveryCodes: readonly string[]; tokens: { accessToken: string; refreshToken: string } | undefined }): void => {
        if (!keepEnrolmentSession(confirmed, pending.baseUrl)) {
          // The factor was added and the server still did not issue a session —
          // another gate refused, or this one wanted the other kind. Saying so
          // beats a console that opens with no token.
          return say('That factor was added, but this organization still will not sign you in. Ask an administrator.', true)
        }
        if (confirmed.recoveryCodes.length > 0) showCodes(confirmed.recoveryCodes)
        else start()
      }

      /*
       * An account that already has a factor proves it before adding another.
       * This screen only learns that from the server's refusal — a policy that
       * wants a different kind than the one held — so the field appears then.
       */
      const current = h('input', {
        class: 'input',
        autocomplete: 'one-time-code',
        placeholder: '000000',
        'aria-label': 'Current code',
      }) as HTMLInputElement
      const currentBox = h('div', {})
      let asked = false
      // A code only: the enrolment challenge cannot ask for an assertion, since
      // that would list the account's keys, and every account with a factor
      // has recovery codes.
      const proof = (): string | undefined => {
        const typed = current.value.trim()
        return asked && typed !== '' ? typed : undefined
      }
      /** True where the refusal was "prove what you have" and the field is now up. */
      const askForProof = (error: unknown): boolean => {
        if (asked || !(error instanceof NacreError) || error.status !== 400) return false
        asked = true
        currentBox.append(
          h('label', { class: 'field' }, h('span', {}, 'Current code'), current),
          h('p', { class: 'hint' },
            'This account already has a second factor. Type a code from your authenticator, or a ' +
            'recovery code, then choose again.'),
        )
        say('')
        return true
      }

      const withKey = async (): Promise<void> => {
        say('Waiting for the authenticator…')
        try {
          const made = await webauthn.create(await api.secondFactor.beginWebAuthn(proof()))
          finish(await api.secondFactor.finishWebAuthn({ ...made, label: 'Security key' }))
        } catch (error) {
          if (!askForProof(error)) say(webauthn.describe(error), true)
        }
      }

      const withCode = async (): Promise<void> => {
        say('Setting up…')
        try {
          const held = proof()
          const begun = await api.secondFactor.begin({
            label: 'Authenticator',
            ...(held === undefined ? {} : { proof: held }),
          })
          const code = h('input', {
            class: 'input',
            inputmode: 'numeric',
            autocomplete: 'one-time-code',
            placeholder: '000000',
            'aria-label': 'Code',
          }) as HTMLInputElement
          clear(forms)
          forms.append(
            h('form', { onsubmit: async (event: Event) => {
              event.preventDefault()
              say('Checking…')
              try {
                finish(await api.secondFactor.confirm(begun.id, code.value.trim()))
              } catch (error) {
                say(explain(error), true)
              }
            } },
              h('h2', {}, 'Set up an authenticator'),
              h('p', {}, 'Add this secret to your authenticator app, then type what it shows.'),
              // The secret as text and not only as a link: this console is on a
              // private network more often than not, and somebody with a
              // desktop authenticator has nothing to scan.
              h('pre', { class: 'secret' }, begun.secret),
              h('label', { class: 'field' }, h('span', {}, 'Code'), code),
              message,
              h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'Confirm'),
            ),
          )
          code.focus()
        } catch (error) {
          if (!askForProof(error)) say(explain(error), true)
        }
      }

      clear(forms)
      forms.append(
        h('div', {},
          h('h2', {}, 'Add a second factor'),
          // The gate's own words. A demand somebody cannot read is
          // indistinguishable from the product being broken.
          h('p', {}, pending.reason),
          h('p', { class: 'hint' },
            'Your password was correct. This organization requires a second factor, and this ' +
            'is the only thing you can do until you have one.'),
          currentBox,
          message,
          ...(offersKey
            ? [h('button', {
                type: 'button',
                class: 'btn btn-primary btn-block',
                onclick: () => void withKey(),
              }, 'Use a security key')]
            : []),
          ...(offersCode
            ? [h('button', {
                type: 'button',
                class: offersKey ? 'btn btn-block' : 'btn btn-primary btn-block',
                onclick: () => void withCode(),
              }, 'Use an authenticator app')]
            : []),
          // Neither offered is a deployment that cannot satisfy its own policy,
          // and saying so beats a screen with no controls on it.
          ...(offersKey || offersCode
            ? []
            : [h('p', { class: 'hint' },
                'This installation offers no second factor this browser can enrol. ' +
                'Ask an administrator.')]),
        ),
      )
    }

    /**
     * The second field, once the password has been accepted.
     *
     * It replaces the form rather than appearing under it: the password is
     * already spent, and a screen still showing it invites somebody to retype and
     * resubmit, which starts a second sign-in and invalidates the challenge they
     * are holding.
     */
    const askForCode = (
      pending: SecondFactorPending,
      say: (text: string, bad?: boolean) => void,
      start: () => void,
    ): void => {
      const code = h('input', {
        class: 'input',
        inputmode: 'numeric',
        autocomplete: 'one-time-code',
        placeholder: '000000',
        'aria-label': 'Code',
      }) as HTMLInputElement

      /*
       * Whether to offer a key is `pending.kinds`, which came off
       * `/v1/auth/methods` before anybody typed anything — and never off what
       * this account holds, which the server deliberately will not say to
       * somebody who has produced only a password. So the control is offered
       * where the installation can challenge with one, and pressing it on an
       * account with no key enrolled is the same refusal a wrong code is.
       *
       * `usable()` beside it because a browser outside a secure context has no
       * `navigator.credentials` at all, and a button that throws that reads as
       * a broken sign-in rather than as a deployment served over http.
       */
      const offersKey = pending.kinds.includes('webauthn') && webauthn.usable()
      const offersCode = pending.kinds.includes('totp') || !offersKey

      const withKey = async (): Promise<void> => {
        say('Waiting for the authenticator…')
        try {
          const ok = await signInWithKey({ challenge: pending.challenge, baseUrl: pending.baseUrl })
          if (ok === false) return say('That key is not one this account holds.', true)
          if (ok !== true) return askToEnrol(ok, say, start)
          start()
        } catch (error) {
          say(webauthn.describe(error), true)
        }
      }

      clear(forms)
      forms.append(
        h('form', { onsubmit: async (event: Event) => {
          event.preventDefault()
          say('Checking…')
          try {
            const ok = await signInSecondFactor({
              challenge: pending.challenge,
              code: code.value.trim(),
              baseUrl: pending.baseUrl,
            })
            // One refusal again: a wrong code, an expired challenge and an
            // account disabled in the last five minutes are one answer.
            if (ok === false) return say('That code is not valid.', true)
            // A gate can still answer after the proof: one that wants a
            // particular kind refuses the other one here.
            if (ok !== true) return askToEnrol(ok, say, start)
            start()
          } catch (error) {
            say(explain(error), true)
          }
        } },
          h('h2', {}, 'Two-factor'),
          ...(offersCode
            ? [
                h('label', { class: 'field' }, h('span', {}, 'Code'), code),
                h('p', { class: 'hint' },
                  'From your authenticator, or one of the recovery codes you saved when you enrolled.'),
              ]
            : []),
          // The same element `say` writes into. It lives inside the form that is
          // being replaced, so leaving it out here would detach it and every
          // message after this point would go to nothing.
          message,
          ...(offersCode
            ? [h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'Continue')]
            : []),
          ...(offersKey
            ? [h('button', {
                type: 'button',
                class: offersCode ? 'btn btn-block' : 'btn btn-primary btn-block',
                onclick: () => void withKey(),
              }, 'Use a security key')]
            : []),
        ),
      )
      if (offersCode) code.focus()
    }
    askWhetherRecoveryExists()
    base.addEventListener('change', askWhetherRecoveryExists)

    return h('form', { onsubmit: async (e: Event) => {
      e.preventDefault()
      say('Signing in…')
      try {
        const ok = await signInWithPassword({
          email: email.value.trim(),
          password: password.value,
          organization: organization.value.trim(),
          baseUrl: trimTrailing(base.value.trim(), '/'),
        })
        // One refusal with one message, deliberately. The server does not say
        // which of five things was wrong and neither does this.
        if (ok === false) return say('Those credentials are not valid.', true)
        // A gate wants a factor this account does not have. Checked before the
        // second-factor case because both are objects and only one of them has
        // a code to ask for.
        if (ok !== true && 'enrolmentRequired' in ok) return askToEnrol(ok, say, start)
        /*
         * A correct password and a second factor still to produce.
         *
         * Compared against `false` rather than tested for truthiness, because
         * the pending case is an object: `if (!ok)` would take it for a success
         * and start a console with no token, which is a working sign-in
         * reported as a broken application.
         */
        if (ok !== true) return askForCode(ok, say, start)
        start()
      } catch (error) {
        say(explain(error), true)
      }
    } },
      h('label', { class: 'field' }, h('span', {}, 'Email'), email),
      h('label', { class: 'field' }, h('span', {}, 'Password'), password),
      h('label', { class: 'field' }, h('span', {}, 'Organization'), organization),
      h('label', { class: 'field' }, h('span', {}, 'API'), base),
      h('p', { class: 'hint' },
        'The address and password ',
        h('code', {}, 'init'),
        ' printed. The session renews itself and ends when you sign out or close the tab.'),
      message,
      h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'Sign in'),
      /*
       * Placed empty and filled in only if the server says it can send.
       *
       * Asked rather than assumed: a link that answers 404 reads as a broken
       * application, and this console has already shipped a screen offering
       * what the API refuses. It is added asynchronously because the answer
       * needs the API address that is on this very form.
       */
      recoveryLink,
    )
  }

  const tokenForm = (): HTMLElement => {
    const token = h('input', {
      class: 'input mono',
      type: 'password',
      placeholder: 'eyJ… or nacre_sk_…',
      required: true,
    })
    const base = h('input', { class: 'input mono', value: readBase() })

    return h('form', { onsubmit: async (e: Event) => {
      e.preventDefault()
      say('Checking…')
      signInWithToken(token.value.trim(), trimTrailing(base.value.trim(), '/'))
      try {
        // A real call, not a health check. Health needs no token, so it would
        // accept a wrong one and fail on the first screen instead.
        await client().layers.list()
        start()
      } catch (error) {
        void signOut()
        say(explain(error), true)
      }
    } },
      h('label', { class: 'field' }, h('span', {}, 'Token'), token),
      h('label', { class: 'field' }, h('span', {}, 'API'), base),
      h('p', { class: 'hint' },
        'The token ',
        h('code', {}, 'init'),
        ' printed, which lasts an hour, or a service account key, which lasts until it is revoked. ',
        'Neither can be renewed, so this session ends when the credential does.'),
      message,
      h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'Sign in'),
    )
  }

  const TABS = [
    { label: 'Password', build: passwordForm },
    { label: 'Token', build: tokenForm },
  ]
  const tabs = h('div', { class: 'tabs', role: 'tablist' })

  const show = (index: number): void => {
    clear(tabs)
    for (const [i, tab] of TABS.entries()) {
      tabs.append(
        h('button', {
          type: 'button',
          role: 'tab',
          class: i === index ? 'tab active' : 'tab',
          'aria-selected': i === index ? 'true' : 'false',
          onclick: () => show(i),
        }, tab.label),
      )
    }
    say('')
    clear(forms)
    forms.append(TABS[index]!.build())
  }

  document.body.replaceChildren(
    h('main', { class: 'signin' },
      h('div', { class: 'card' },
        h('div', { class: 'brand brand-lg' }, mark(), h('span', {}, 'Nacre'), h('span', { class: 'brand-sub' }, 'admin')),
        h('h1', {}, 'Sign in'),
        tabs,
        forms,
      ),
    ),
  )
  show(0)
}

/** What the Proposals screen's `nacre:proposals` event calls: the current session's refresh. */
let onProposalsChanged: () => void = () => undefined
window.addEventListener('nacre:proposals', () => onProposalsChanged())

function start(): void {
  // Re-registered on every start so a session that ends mid-use puts the
  // sign-in screen back rather than leaving a console nothing can load into.
  whenSessionEnds(() => start())

  if (readToken() === null) {
    signInView()
    return
  }
  const { main, nav } = shell()

  // Drawn as a member until the answer arrives, never the other way round: a
  // nav that shows administrative screens and then removes them is a flicker
  // that invites a click in between, and the failure mode of guessing low is a
  // menu that grows. `platformAdmin` is a separate fact from `administers` and
  // not derivable from it: `false` there covers a member and a platform
  // administrator alike, and only one of them is owed an explanation for the
  // screens that are missing.
  let viewer: Viewer = { administers: false, platformAdmin: false, managesEmbedders: false, pendingProposals: 0 }
  const draw = (): void => route(main, nav, viewer)
  draw()

  // What is waiting, for an administrator — nobody else can have any. Asked
  // again on every navigation and whenever the Proposals screen decides one,
  // because a proposal arrives from a conversation in another window and the
  // nav that said "(2)" before Apply must not go on saying it after. Redrawn
  // only when the count moved. A failure is "nothing waiting": the screen is
  // still reachable by its link, and an older API answers 404 here.
  //
  // Asked only while signed in: signing out leaves this closure's listeners
  // behind until the next `start`, and `client()` throws synchronously with no
  // token — outside the promise, where `.catch` cannot see it, which surfaced
  // as a page error on the sign-in screen.
  const refreshPending = (): void => {
    if (!viewer.administers || readToken() === null) return
    let asking: Promise<readonly unknown[]>
    try {
      asking = client().proposals.list()
    } catch {
      return
    }
    void asking
      .then((pending) => {
        if (pending.length === viewer.pendingProposals) return
        viewer = { ...viewer, pendingProposals: pending.length }
        draw()
      })
      .catch(() => undefined)
  }
  window.onhashchange = () => {
    draw()
    refreshPending()
  }
  // A property rather than `addEventListener`, so a second `start` replaces
  // the first one's listener instead of adding to it — the same reason the
  // hash handler is `onhashchange`.
  onProposalsChanged = refreshPending

  void client()
    .me()
    .then((me) => {
      // **The server's answer, not a guess from the role.** This read
      // `role === 'org_admin' || role === 'platform_admin'`, which is the
      // obvious derivation and is wrong: `administers(auth)` in the API is
      // `org_admin` and nothing else, because a `platform_admin` administers
      // the *installation* rather than this organization and every endpoint
      // scoped to one refuses that role in both directions. So the console
      // offered Grants, People and Service accounts to exactly the person most
      // likely to sign in to check something, and all three answered 404.
      //
      // The same rule as `GET /v1/auth/methods` and `holds_own_credentials`:
      // ask what the server will do rather than re-deriving it here.
      //
      // The role is still read, for the one endpoint that admits it — the
      // access log — and to choose which sentence to show. That is
      // `administersTenants(auth)` in the API, which is the role and has no
      // ceiling question, so there is nothing else to ask for.
      viewer = { administers: me.administers, platformAdmin: me.role === 'platform_admin', managesEmbedders: me.managesEmbedders, pendingProposals: 0 }
      draw()
      refreshPending()
    })
    .catch(() => {
      // Left as a member. An older API with no /v1/me answers 404, and a
      // console that shows less than it could is a better failure than one
      // offering controls that cannot work.
    })

  /*
   * And the screens a commercial image adds, asked for the same way and drawn
   * the same way — after the first paint, with a redraw when the answer lands.
   *
   * Not awaited before the first draw. The file is same-origin and tiny, but
   * blocking the console on it would mean an image whose extension file cannot
   * be served shows nothing at all, which is a worse failure than one that
   * shows the community screens and says why the rest are missing.
   */
  void loadExtensions().then((loaded) => {
    if (loaded.ok) extraRoutes = loaded.views
    else extensionProblem = loaded.reason
    draw()
  })
}

start()
