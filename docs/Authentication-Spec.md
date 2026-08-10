# Authentication & Multi-Factor Specification

**Requirement:** multi-factor authentication on login, to close the weakness that
a single stolen password grants full account access.

This document specifies what to build, in what order of priority, and is
deliberate about **which factors are strong enough for which accounts** — because
on this platform one class of account can move money single-handedly.

---

## 1. Why operator accounts are the priority

The `SETTLX` and `DELUBAC` operator accounts are not ordinary admin logins. They
are the **two institutions of the 2-of-3 release quorum**. Holding both is
sufficient to propose *and* cosign any release or refund on any deal.

The on-chain contract enforces the threshold correctly — `verify_threshold`
counts distinct approvers and demands `require_auth` from each. But that
guarantee is only as strong as the login protecting each institution's account.
Today that login is: an email address, a bcrypt password, and nothing else, on an
endpoint with **no rate limit and no lockout** (`server.ts:167`; `rateLimit` is
registered `global: false` and login never opts in).

So: MFA on operators is the single highest-value authentication control on the
platform. It should not be deployed as a uniform feature across all account types
at equal strength — the account classes have very different blast radii.

**MFA does not replace the rate limit.** Both are required. Credential stuffing
against an MFA-protected account still enumerates valid passwords, still enables
MFA-fatigue push-bombing, and still costs you a bcrypt hash per attempt.

---

## 2. Factor strength — be deliberate, not permissive

You named Google Authenticator, SMS, and email. They are not equivalent, and for
a platform settling commodity trades the differences matter.

| Factor | Resists phishing | Resists SIM swap | Resists AiTM proxy | Verdict here |
|---|---|---|---|---|
| **WebAuthn / passkey (FIDO2)** | ✅ | ✅ | ✅ | **Required for operators** |
| **TOTP** (RFC 6238 — Google Authenticator, Authy) | ❌ | ✅ | ❌ | Good baseline for customers |
| **Email OTP** | ❌ | ✅ | ❌ | Weak — acceptable only as a customer fallback |
| **SMS OTP** | ❌ | ❌ | ❌ | **Do not offer to operators** |

Two points worth being blunt about:

**SMS is the weakest option and the one attackers plan around.** SIM-swap against
named individuals at financial institutions is routine, not exotic — the attacker
knows who your operators are, because the institutions are named in your product.
Offering SMS to an account that can release escrow funds adds a control that is
defeated by a phone-shop social engineering call. If SMS is offered at all, it
should be customer-only, and never as the sole second factor for anything that
moves money.

**TOTP is phishable.** A convincing login page harvests the password and the
6-digit code together and replays both within the 30-second window. Adversary-in-
the-middle phishing kits do this off the shelf. TOTP is a real improvement over
password-only and is the right baseline for customer accounts — but it is not
sufficient for the quorum.

**WebAuthn is the only factor here that resists the realistic attack.** The
credential is bound to the origin, so a phishing site cannot use it, and the
private key never leaves the authenticator.

---

## 3. Requirements

### A1. Tiered enforcement by account class

| Account class | Requirement |
|---|---|
| **Operator** (`SETTLX`, `DELUBAC`) | WebAuthn **mandatory**. TOTP allowed only as a registered backup. SMS and email OTP not offered. |
| **Customer** (buyer, seller) | MFA mandatory. WebAuthn preferred; TOTP acceptable; email OTP as fallback. |
| **Inspector / controller** | MFA mandatory — TOTP minimum. Inspectors submit the control reports that trigger releases; a compromised inspector account is a route to a fraudulent milestone validation. |
| **Admin / `requireSettlx`** | Same as operator. |

Enforcement must be server-side and **fail closed**: an operator account without a
registered WebAuthn credential cannot reach any `requireOperator` route. Do not
ship MFA as opt-in for these accounts — an optional control on the quorum is not
a control.

### A2. Step-up authentication for money movement

Login MFA proves who started the session. It says nothing about who is driving it
forty minutes later. Sessions last 12 hours (`SESSION_COOKIE_OPTS.maxAge`), and
the platform is exposed to session-riding via the CSRF gap (Security Assessment
§3.10).

Require a **fresh authentication ceremony**, at the moment of action, for:

- `POST /v1/deals/:id/release/propose` and `/release/cosign`
- `POST /v1/deals/:id/refund/cosign` and `/refund/timelock`
- `POST /v1/deals/:id/finalise/propose` and `/cosign`
- `POST /v1/wallets/:userId/withdraw`
- `POST /v1/wallets/:userId/destinations` — **especially this one**, because
  `withdrawalDestinations.verified` defaults to `true` (`schema.ts:86`), so
  adding a destination immediately makes it spendable
- `POST /v1/transfers/bank/:id/confirm` — the single-operator mint path
- Any change to MFA enrollment or registered authenticators

Step-up must be non-replayable: a server-issued challenge, bound to the specific
action, valid for a short window, single-use.

**Implemented.** `POST /v1/auth/mfa/step-up/begin` issues an assertion challenge
bound to a canonical action; `requireStepUp` in `server.ts` enforces it before
the money moves. Covered today: `finalise/cosign` (which mints for crypto-funded
deals), `release/cosign`, `milestones/:seq/release/cosign`, `refund/cosign`,
`wallets/:userId/withdraw`, `wallets/:userId/destinations` and
`transfers/bank/:id/confirm`.

Three decisions worth recording:

- **`STEP_UP_ENFORCEMENT` defaults to `grace`**, mirroring login MFA: the
  requirement applies to everyone who *can* satisfy it, so it goes live for an
  operator the moment they enroll rather than waiting on a flag someone has to
  remember to flip. Under `grace` a subject with no security key proceeds, and
  the skip is written to the audit log — otherwise `grace` and `on` would be
  indistinguishable after the fact. Under `on` they are refused.
- **Enforced on the signature that executes, not on every co-signature.** The
  first signature records an intent; the threshold-meeting one moves the money.
  Demanding a ceremony for both would train operators to tap their key
  reflexively, which is the habit the control exists to break.
- **The action is reconstructed from a closed union, not validated in place.**
  `actionId` sorts and includes every key it is handed, so an extra field riding
  along from the request body would bind the challenge to a longer string than
  the enforcement side computes. `parseStepUpOperation` rebuilds the object from
  known fields only.

Amounts are bound only where the *caller* chooses them. A milestone tranche is
determined by the deal and the milestone, so naming those pins the amount
already; a withdrawal amount and destination are caller-chosen and are bound
explicitly, so an assertion collected for a small withdrawal to a known address
cannot be replayed for a large one to another.

`refund/timelock` is deliberately excluded: the contract makes that path
permissionless past the deadline with the destination hardcoded to the buyer, so
authentication adds nothing an attacker could not already do — and requiring it
would weaken the buyer's guaranteed exit.

Enrollment changes remain outside step-up. Registering the *first* factor
cannot require a ceremony there is no credential for, and `DELETE` already
refuses to remove an operator's last key while `on` is set.

### A3. Bind the approval to what is being approved

This is the strongest control in this document, and it costs little on top of A2.

For quorum actions, do not merely verify that the operator re-authenticated.
Have their **WebAuthn credential sign the actual payload** — deal id, amount,
payee, nonce — and verify that signature server-side before constructing the
Soroban transaction.

The difference matters: a step-up OTP proves *someone was present*. A signature
over the payload proves *this specific release, of this amount, to this payee,
was approved by this institution*. Malware that hijacks a live session can
trigger an OTP prompt the operator approves out of habit; it cannot silently
change the amount without invalidating the signature.

This also gives a purpose to infrastructure you already have and are not using:
`apps/web/src/signing.ts`, the `signing_keys` table, and the signature columns on
presented documents are currently **dead code** — nothing imports the module, and
server-side verification is conditional on a signature being supplied at all
(Security Assessment §4.6). Rather than delete it, repoint it at WebAuthn-signed
approvals, where it does real work.

### A4. MFA is what protects document access

`docs/Confidentiality-Spec.md` §R2 records the decision that **SettlX holds the
document keys** — the platform can decrypt, because it needs to for arbitration
and compliance. An earlier draft of this document proposed deriving document keys
from the user's WebAuthn authenticator; that no longer applies under the chosen
model.

The consequence for authentication is that it matters *more*, not less. Under a
client-side-key model, stealing a session gets an attacker nothing readable.
Under the platform-key model, **a session is a decryption oracle**: anyone who
reaches an authorized session can ask the server to decrypt documents for them.

So authentication and access control are now the confidentiality boundary for
documents, not a secondary layer around it. Concretely:

- Operator sessions can read documents across deals under an arbitration or
  compliance basis. That capability makes operator MFA (A1) and step-up (A2)
  the controls standing between a phished operator password and bulk access to
  customer trade documents.
- Bulk document access must be rate-limited and alerted
  (`Confidentiality-Spec.md` §R3), because no cryptographic limit applies.
- Every decryption is attributed to an authenticated actor, which only means
  something if that actor cannot be impersonated with a stolen password.

### A5. Recovery is the new attack surface

Every MFA deployment fails at recovery. Specify it up front:

- **Recovery codes:** 10 single-use codes, generated once at enrollment, shown
  once, stored only as bcrypt hashes. Using one forces re-enrollment.
- **No self-service SMS or email reset for operators.** Operator authenticator
  reset requires an out-of-band request approved by **the other institution** —
  the same two-party principle the release quorum already uses. A recovery path
  that one person can walk alone reintroduces exactly the single point of failure
  MFA was added to remove.
- **Customer recovery** may use email verification plus a mandatory cooling-off
  period, during which withdrawals and new withdrawal destinations are blocked.
- **Multiple authenticators encouraged** — registering two (e.g. a platform
  passkey and a hardware key) is the real answer to lockout.

Because document keys are platform-held (A4), losing an authenticator costs
access to the account, not to the documents — recovery is an account problem
only. That is one genuine operational simplification the Tier A decision buys.

### A6. Session and enrollment hygiene

- **Shorter operator sessions.** 12 hours is too long for an account that can
  move money; 1 hour idle timeout, 8 hours absolute, for operators.
- **Rate limiting and lockout on login**, independent of MFA: per-IP and
  per-account, with exponential backoff. Also rate-limit MFA verification
  attempts specifically — an unthrottled 6-digit TOTP check is brute-forceable.
- **Bind the session to the authentication event**, so a session issued
  pre-enrollment does not survive an MFA change.
- **Notify on security events** — new authenticator registered, recovery code
  used, new withdrawal destination added, password changed. To the registered
  address, not one supplied in the same request.
- **Enrollment must be authenticated.** Registering a first factor for an
  existing account is itself a step-up action; otherwise the enrollment endpoint
  becomes the bypass.
- **Audit every authentication event** into the existing hash-chained audit log,
  with the real actor — noting that money-movement events currently record a
  literal `'settlx+delubac'` string instead of the operator identity (Security
  Assessment §4.3). Fixing that is a prerequisite for MFA to be forensically
  useful.

---

## 4. What MFA does not fix

Stated explicitly so it is not treated as a general remedy:

- **It does not fix the authorization findings.** The IDOR issues, the
  unauthenticated timelock refund, and the LC document decryption hole are all
  *post-authentication*. A fully MFA-verified user still reads other parties'
  deals today. MFA and the authorization sweep are independent work.
- **It does not fix CSRF.** The session is already established; a cross-site
  request rides it regardless of how strongly it was obtained. Only step-up (A2)
  and origin checks address that.
- **It is irrelevant to a forged session.** MFA only helps if a session cannot be
  minted without passing through login. The `JWT_SECRET` fallback made sessions
  forgeable outright, bypassing login entirely — now fixed, and it must stay
  fixed for MFA to mean anything.
- **It does not protect the keys that actually move funds.** The Stellar signing
  keys sit in a plaintext `.env`, and `release.orchestrator.ts` signs both
  required quorum auth entries in-process from the same file. An attacker on that
  host does not need to log in at all. Key custody (Tranche 1.3) is the control
  for that, not MFA.

---

## 5. Acceptance criteria

1. An operator account with no registered WebAuthn credential cannot reach any
   `requireOperator` or `requireSettlx` route — verified by direct API call, not
   just UI absence.
2. A valid password alone yields no session for any account class.
3. A captured step-up challenge cannot be replayed, in the same session or another.
4. Altering the amount or payee between approval and submission invalidates the
   operator's signature and the request is rejected (A3).
5. Operator authenticator reset cannot be completed by one institution acting
   alone.
6. Login and MFA verification are both rate-limited; brute-forcing a 6-digit TOTP
   is not feasible within its validity window.
7. Every authentication and authorization event appears in the audit chain with
   the real actor identity.
8. SMS is not offered as a factor on any account able to authorize a release,
   refund, mint, or withdrawal.

---

## 5b. Rollout — and how not to lock out the quorum

`MFA_ENFORCEMENT` controls the cutover. It defaults to **`grace`**, and the
default matters: setting `on` before anyone has enrolled locks out **both**
SETTLX and DELUBAC simultaneously. They are the two institutions of the release
quorum, so nothing could be approved afterwards — including the change that
would undo it.

| Mode | Behaviour |
|---|---|
| `off` | No second factor demanded. Development only. |
| `grace` | **Default.** A registered factor is verified at login; an account without one can still sign in. `mfaEnrolled: false` is returned so the UI can prompt. |
| `on` | Operators must hold a WebAuthn credential, and the *session* must have been established with it. |

Order of operations:

1. Deploy with the default (`grace`). Nothing changes for existing users.
2. Each operator enrolls: `POST /v1/auth/mfa/totp/begin` → scan → `…/totp/complete`.
   **Store the recovery codes returned there** — they are shown once and kept
   only as keyed hashes.
3. Confirm with `GET /v1/auth/mfa/status` that every operator reports
   `meetsPolicy: true`.
4. Only then set `MFA_ENFORCEMENT=on` and restart.

Two properties worth knowing before step 4:

- **Enforcement reads the session, not enrollment.** The `amr` claim records
  which factors established the session, so registering a key mid-session does
  not retroactively upgrade a password-only session — the operator must log in
  again. This is deliberate: otherwise an attacker on a stolen password-only
  session could enroll their own key and immediately gain operator authority.
- **A recovery code does not grant operator access under `on`.** It issues a
  session marked `recovery`, which is enough to re-enroll a factor but not to
  reach `requireOperator`. A break-glass credential should restore access to
  the account, not to the money.

**WebAuthn registration and assertion routes are implemented**, so `on` is
usable once both institutions have enrolled a key:

| Route | Purpose |
|---|---|
| `POST /v1/auth/mfa/webauthn/register/begin` | Registration options. Session-authenticated, so an operator with a password-only session can still enroll under `on` — that is the escape hatch out of a lockout. |
| `POST /v1/auth/mfa/webauthn/register/complete` | Verifies attestation, stores the credential; issues recovery codes on the FIRST factor only, so codes already written down are not silently invalidated. |
| `POST /v1/auth/mfa/webauthn/login/begin` | Assertion options against a pending-MFA token. |
| `POST /v1/auth/mfa/webauthn/login/complete` | Verifies the assertion and issues the session with `webauthn` in `amr`. Nothing else sets that marker. |
| `DELETE /v1/auth/mfa/factors/:factorId` | Removes a factor; refuses to remove an operator's last security key while `on` is set. |

Three details carry the security weight:

- **Challenges come from `auth_challenges`, not from the library's generator.**
  A challenge the server does not remember issuing cannot be checked for reuse.
  Consumption is a conditional `UPDATE`, so two submissions of the same
  challenge cannot both succeed.
- **`userVerification: 'required'` on both ceremonies.** A factor that proves
  only "a key was touched" is a possession check, not authentication; user
  verification is what makes a stolen key useless.
- **The counter advance is conditional on the counter that was verified.** The
  library compares the response against the value handed to it, so two
  assertions read from the same stored counter would both pass its check. The
  `WHERE counter = <old>` clause makes the database the arbiter.

The relying-party ID has **no fallback**. A credential is bound to the RP ID it
was registered against and the browser will not release it to any other, so a
default of `localhost` would mint credentials that stop working the moment the
service is reached by its real hostname — surfacing as an unexplained "no
credential available" at login rather than as a configuration error. Set
`WEBAUTHN_RP_ID`, or `APP_ORIGIN` to derive it from; `pnpm checkup` verifies the
RP ID actually covers every entry in `ALLOWED_ORIGINS`, since a mismatch is
silent at registration and fatal at login.

TOTP, recovery codes, step-up challenge issue/consume, login rate limiting and
the pending-token split were already in place.

## 6. Delivery phasing

Split so that login MFA lands early and payload-bound approval follows alongside
the custody work, which it depends on:

- **Phase 1 — authentication.** WebAuthn and TOTP enrollment and verification,
  tiered enforcement by account class (A1), recovery codes and two-party
  operator reset (A5), rate limiting and lockout on both login and MFA
  verification, session policy, security-event notifications (A6).
- **Phase 2 — authorization at the moment of action.** Step-up authentication on
  every money-moving endpoint (A2), and WebAuthn-signed approval payloads bound
  to deal, amount and payee (A3). Sequenced after phase 1 because it reuses the
  credentials registered there.
- **Phase 3 — verification.** Checked against the acceptance criteria in §5,
  together with the confidentiality review.
