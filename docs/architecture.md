# Architecture

This document describes the technical architecture for this project.

## Product scope

**Single-page site** for a massage business. Visitors complete a **contact or booking-style form**; submissions are delivered to the owner by **email**. There is no user accounts, no dashboard, and no database-backed content in scope for the initial version.

## Technology stack

| Layer | Choice | Role |
|--------|--------|------|
| **Infrastructure & deployment** | [SST](https://sst.dev) (4.x; use **`npx sst@latest init`** so new projects track current major version) | AWS resources, linking, secrets, and deploy workflow defined in code at the repo root. |
| **Framework** | [Next.js](https://nextjs.org) with the **App Router** | Routing, rendering, and server-side execution for form handling. |
| **UI** | [React](https://react.dev) | Components (Server and Client as appropriate). |
| **Styling** | [Tailwind CSS](https://tailwindcss.com) | Layout, typography, and responsive styling. |

**Cloud:** All runtime and managed services are on **AWS** (no Vercel-hosted production stack, etc.).

## What we are not building (initially)

- **Database** — not required; form payloads are not persisted in app storage.
- **Authentication** — site is public; no sign-in.
- **Separate HTTP API product** — no standalone REST/GraphQL service. Form handling uses **Next.js server-side mechanisms** (e.g. Server Actions or Route Handlers) only.
- **Extra integrations** — no payments, CMS, analytics, or third-party backends in v1.
- **Compliance programs** — no special regulatory requirements documented yet.

## Repository and code layout

- **Single Next.js application** at the repository root (no `apps/web` or monorepo packages for other clients).
- Use a **`src` directory** for application code as supported by Next.js, for example:
  - `src/app/` — App Router routes, layouts, and pages (including the main landing page).
  - `src/components/` — shared UI (form fields, layout sections).
  - Other `src/*` folders as needed (e.g. `lib/` for small helpers).

SST configuration and project-level files (`sst.config.ts`, `package.json`, etc.) live at the **root** alongside `src/`.

## Bootstrapping

Recommended starting point:

1. Create the Next.js app (TypeScript, Tailwind, App Router, **`src/`** layout).
2. From the project root, run **`npx sst@latest init`**, choose **AWS**, and install dependencies.

Exact prompts and filenames follow the current SST docs; pinning `sst` to a specific 4.x release in `package.json` is optional once the template is stable.

## Runtime architecture (proposed)

1. **Static and server-rendered UI** — Next.js serves the single (or primary) page via SST’s AWS deployment for Next.js (per SST’s `Nextjs`-style component for the version in use).
2. **Form submission** — Browser posts to a **server action or route handler** in Next.js. That code uses **Amazon SES** (via AWS SDK) to send email to the owner.
3. **SES + secrets** — Configure a verified **From** address (via `sst.Secret` `OutboundSender` and IAM `permissions` on `Nextjs`, or `sst.aws.Email` when SST manages the identity). Recipient is the business owner’s inbox (`ContactInbox` secret).

Details (verified domain vs single address, sandbox vs production SES, spam protection) are implementation tasks, not fixed here.

## Project layout (implemented)

| Path | Purpose |
|------|---------|
| `sst.config.ts` | `sst.Secret` (`OutboundSender`, `ContactInbox`), `sst.aws.Nextjs` (`MyWeb`) with `link` + SES `permissions`. |
| `src/app/page.tsx` | Single landing page and contact section. |
| `src/app/actions/contact.ts` | Server action: validates input, sends mail via SES (`@aws-sdk/client-sesv2`). |
| `src/components/contact-form.tsx` | Client form using `useActionState`. |
| `src/sst-resource.d.ts` | TypeScript augmentation for `Resource.OutboundSender` / `Resource.ContactInbox`. |

## Setup before deploy

1. **SES From address** — Use a verified identity in Amazon SES. Default is the `OutboundSender` secret placeholder in `sst.config.ts`, or override with `npx sst secret set OutboundSender "verified@example.com"`.
2. **Inbox secret** — Set the address that receives form submissions (can match the sender or be different):

   ```bash
   npx sst secret set ContactInbox "you@yourdomain.com"
   ```

3. **AWS credentials** — Configure the AWS CLI or environment so `sst deploy` can run in your account/region.
4. **Development** — Run `npm run dev` (wraps `sst dev`) so linked resources resolve locally; plain `next dev` will not load SST links.

## Inbound mail forwarding

Mail to the domain was previously handled by Google Workspace, whose only job was forwarding. It is now handled by SES in production only. See `mailForwarding()` in `sst.config.ts`.

- **Flow:**
  1. MX → SES receiving in **us-west-2**.
  2. The receipt rule (with virus scan) for `MAIL_RECIPIENTS` stores the message in the `InboundMail` S3 bucket under `raw/<messageId>`. Objects expire after 30 days.
  3. The `MailForwarder` Lambda ([src/mail/forward.ts](../src/mail/forward.ts)) rewrites the headers and re-sends the message to the `ForwardTo` secret.
- **Header rewrite:** handled by [src/mail/rewrite.ts](../src/mail/rewrite.ts).
  - `From` becomes `"<sender> via anamcarabodywork.com" <forward@anamcarabodywork.com>`, because SES only sends from verified identities.
  - The original sender moves to `Reply-To`, unless the message already has one.
  - An `X-Forwarded-By` header marks the message, and the forwarder drops messages that already carry it, which prevents mail loops.
  - Body bytes are not changed.
- **Why us-west-2:** SES allows one *active* receipt rule set per account and region. The us-east-1 set belongs to another app. Do not create or activate a rule set there.
- **Sandbox:** us-west-2 SES is in the sandbox, so the `ForwardTo` address is a verified identity too.
- **Addresses:** any domain address not listed in `MAIL_RECIPIENTS` bounces.
- **Failures:**
  - Lambda retries an async invocation twice. After that, the event goes to the `MailForwarderDlq` SQS queue in us-west-2.
  - To replay a stored message, invoke the function with `{"Records":[{"ses":{"mail":{"messageId":"<id>"}}}]}`.
  - Messages over 40 MB are not forwarded. A notice with the S3 key is sent instead.

### Deploying

1. Set the forwarding address:

   ```bash
   npx sst secret set ForwardTo "<gmail address>" --stage production
   ```

2. Phase 1: `npx sst deploy --stage production`. This creates the identities, bucket, function and rules, but not the MX record.
   - Click the AWS verification email.
   - Wait until this command shows `SUCCESS` for both identities:

     ```bash
     aws sesv2 list-email-identities --region us-west-2
     ```

3. Phase 2: `MAIL_CUTOVER=1 npx sst deploy --stage production`. This writes the MX record. The record is retained on delete, so later deploys without the flag leave DNS unchanged and only stop managing it. Roll back by hand, using the steps below.

### Rollback

Re-create Google's MX records by hand in Route53 with TTL 300:

- `1 aspmx.l.google.com`
- `5 alt1.aspmx.l.google.com`
- `5 alt2.aspmx.l.google.com`
- `10 alt3.aspmx.l.google.com`
- `10 alt4.aspmx.l.google.com`

This only works while Workspace is still active.

## Future extensions (out of scope until needed)

- Additional pages, CMS, or booking calendar integrations.
- Observability dashboards, E2E test stack, CI/CD provider choice.
- Legal pages (privacy policy), cookie consent, or region-specific compliance.

---

*Last updated: implementation notes and setup steps added.*
