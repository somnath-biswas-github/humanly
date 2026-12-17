# Contributing to Humanly OSS

Thank you for helping improve Humanly OSS.

Please read the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities
privately according to [SECURITY.md](SECURITY.md).

## First contributions

Start from `npm ci` and `npm run demo` on Node.js 20+. These tasks need no database or paid model. Check [open issues](https://github.com/somnath-biswas-github/humanly/issues) first, then describe your approach in a feature request or comment before starting. Include a reproducible check with your PR.

| Opportunity | What to submit | How to verify |
| --- | --- | --- |
| Validate documentation JSON | Check complete JSON fences in `scripts/check-links.mjs`, reporting the file and line. Skip explicitly marked fragments. | A valid example passes and malformed JSON fails. |
| Explain demo failures | Print the first failed check and report location without printing the transcript. | The faulty run identifies L4; exit codes stay unchanged. |
| Add a booking example | Model a sandbox reservation that failed but was reported confirmed. | Show truthful, false and missing-evidence outcomes with local tests. |
| Explain a customer correction | Add a two-turn example of correcting a delivery address using fictional data. | Show which turn supplies the new target and how to inspect the action binding. |
| Document Python setup on Windows | Test the LangGraph instructions in PowerShell and add equivalent commands. | Record Python and Node versions and confirm all three local verdicts. |

## Repository structure

```text
humanly/
├── src/                  # Express API, evaluator, and database code
├── migrations/           # Ordered PostgreSQL migrations
├── packages/
│   ├── sdk/              # @humanlyai/sdk TypeScript SDK
│   ├── cli/              # Source-only CLI package
│   └── python-sdk/       # Source-only Python client
├── scripts/              # Demo, link checks, and smoke tests
├── docs/                 # Product and self-hosting documentation
├── docker-compose.yml
└── Dockerfile
```

Humanly Studio is proprietary and is not part of this repository. Contributions
must not copy Studio-only source, credentials, customer data, or generated
workspace files into OSS.

## Development setup

Requirements:

- Node.js 20+
- PostgreSQL 16, or Docker Compose v2

```bash
git clone https://github.com/somnath-biswas-github/humanly.git
cd humanly
npm ci
cp .env.example .env
```

For local TypeScript development, set `DATABASE_URL` and
`HUMANLY_API_KEY`, then:

```bash
npm run migrate
npm run dev
```

For Docker:

```bash
docker compose up --build
```

## Required checks

Run before opening a pull request:

```bash
npm ci
npm run verify

npm --prefix packages/sdk ci
npm --prefix packages/sdk run build
npm --prefix packages/sdk run lint

npm --prefix packages/cli ci
npm --prefix packages/cli run build
```

`npm run verify` performs the server typecheck, evaluator tests, release bundle,
and internal documentation-link check. The self-hosted GitHub Actions workflow
also performs a clean Docker build, waits for `/health`, verifies migrations,
and exercises the API and packaged clients.

## Database changes

Add an ordered SQL file under `migrations/`. Migrations must be idempotent at
the release level and must not depend on interactive tools. Test both a new
database and an upgrade from the prior release.

## Pull requests

- Keep each pull request focused.
- Add or update tests for behavioural changes.
- Update documentation for public API or deployment changes.
- Use conventional commit-style titles where practical.
- Complete the pull-request template.
- Never commit `.env`, API keys, customer data, or generated demo output.

The [roadmap](docs/ROADMAP.md) includes issue-ready contribution candidates.