# Dependency and AI model updates

Two weekly checks flag what is going out of date. Neither changes production: merging to `main` deploys, so every update is a pull request or an issue that a person acts on.

| Watches | How | Result |
| --- | --- | --- |
| npm packages in `/` and `/frontend`, GitHub Actions | [`dependabot.yml`](../../.github/dependabot.yml) | Pull requests |
| AI models shipped in `MODEL_SLOTS` | [`model-retirements.yml`](../../.github/workflows/model-retirements.yml) | One GitHub issue |

## Packages

Each directory gets one pull request a week for all minor and patch updates. Major updates get their own, except packages that only work at matching majors (Prisma, Jest, React, Next and typescript-eslint), which come together. Security updates are batched the same way once they are enabled in the repository settings. Releases less than a week old are skipped, except for security updates. Express is held below 5.3 for the reason given in `dependabot.yml`.

GitHub Actions secrets are not available to Dependabot pull requests. The integration and security suites stop when `OPENAI_API_KEY` is empty, so a **Dependabot** secret of that name has to exist for CI to pass. A placeholder is enough for that check; it does not need to be a real key.

## Node.js

`.node-version` in the repository root names the Node.js major version for the backend, the nightly refresh job and every GitHub Actions workflow. Render resolves it to the newest release of that major on each build, so a deploy picks up security patches. A quiet month without deploys does not. A `NODE_VERSION` variable set in Render would override the file.

Dependabot does not watch this file. Node 22 is supported until 2027-04-30; move to a newer major before then.

## AI models

`scripts/check-model-retirements.ts` checks every `shippedDefault` in two ways:

1. **Published dates.** It reads the Markdown copy of each provider's retirement page (`src/openai/model-retirements.ts`). This is the advance warning.
2. **Live model list.** It asks each provider what it serves (`src/openai/model-catalog.ts`). This catches a model that is already gone. A provider with no API key in the workflow skips this step.

| Status | Meaning | Opens the issue |
| --- | --- | --- |
| `retired` | Past its published date, or missing from the live list | Yes |
| `retiring` | Shuts down within 90 days, or deprecated with no date yet | Yes |
| `unknown` | The page was read but gives no usable answer for this model | Yes |
| `watch` | An early sign: a later date, a named replacement, a preview model, or a "not sooner than" date that is near or past | No, but listed when the issue is open |
| `ok` | Nothing announced | No |

A page that cannot be read, or whose table columns have changed, also opens the issue. Otherwise a broken check would look the same as good news.

The 90-day window is there to give at least 60 days' notice, but no check can warn before the provider does. Anthropic can give exactly 60 days, which a weekly run may see up to a week late. Preview models can go with about two weeks' notice.

The issue is updated in place. It gets a comment when something new is found or a date comes within 30 days, and closes when nothing is left. Closing it as "not planned" keeps it closed until the findings change.

To run it locally, which only prints:

```bash
npx ts-node scripts/check-model-retirements.ts
npx ts-node scripts/check-model-retirements.ts --model openai:gpt-4o
```

### Not covered

- **Models chosen in the admin panel or by environment variable in production.** See the proposal below.
- **Models named in scripts**, such as the defaults in `generate-social-posts.ts` and `sync-soro-to-ghost.ts`. They are not slots.

### Proposal: cover production overrides from inside the app

Not built yet. The workflow must not read the production database, but the backend already knows which model each slot resolves to, override and environment variable included. It can run the same functions:

1. **Show it.** `GET /admin/ai/models` already returns `verification` for each slot. Add a `retirement` field from `getRetirementSchedule`, `findRetirement` and `assessRetirement`, cached for a day, and show it beside the existing "not served" warning under **Models in use**.
2. **Push it.** Nobody opens a panel to check on something that is usually fine. Add a weekly job beside the existing `node-cron` jobs that emails `ADMIN_EMAILS` when a resolved model needs action. The model names stay in a private email, out of this public repository.

## CI audit step

`npm audit --audit-level none` in `ci-cd.yml` prints advisories and never fails. Keep it that way until the open ones are cleared, then tighten in two steps:

1. **`--omit=dev --audit-level=critical`** once no critical advisory remains in the production dependencies of either directory.
2. **`--omit=dev --audit-level=high`** once the high ones are fixed or replaced. `xlsx` has no fixed release on npm, so this needs it replaced or explicitly accepted.

Two conditions for either step:

- **Fail pull requests only.** On `main` this job comes before the migration and both deploys, so an advisory published overnight would block an unrelated fix.
- **Tell an advisory from an outage.** `npm audit` exits non-zero for both. Use `--json` and fail only when the report has advisory counts, keeping today's warning when the registry does not answer.

Development-only packages stay out of the gate because they do not ship. Dependabot still updates them.

## GitHub settings

Under **Settings → Advanced Security**:

1. Enable **Dependabot alerts**.
2. Enable **Dependabot security updates**.

Under **Settings → Secrets and variables**:

3. **Dependabot:** add `OPENAI_API_KEY` with a placeholder value.
4. **Actions:** add `GOOGLE_AI_API_KEY` so the live list covers Gemini. It is optional; retirement dates are checked without it.

Do not turn on auto-merge for Dependabot pull requests.
