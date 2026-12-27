# Contributing to `@sparkray/sdk`

Thank you for your interest in improving the official SparkRay TypeScript SDK.

## Getting Started

1. Fork the repository and clone your fork locally.
2. Ensure you are running Node.js 22.13 or later.
3. Install dependencies and run the test suite:

```bash
npm ci
npm run typecheck
npm test
```

## Making Changes

- Keep runtime dependencies at zero unless discussed in an issue first.
- Follow the existing TypeScript, ESM, and formatting conventions (`npx prettier --check .`).
- Add or update unit tests in `test/` for every behavioral change or bug fix. Tests must run offline without calling live APIs.
- Keep all monetary comparisons exact using integer nanodollars rather than floating-point math.
- Do not include real API keys, tokens, or personal credentials in tests, fixtures, or commits.

## Submitting a Pull Request

1. Create a focused branch from `main` with a clear commit message.
2. Run `npm run typecheck && npm test` and confirm all tests pass.
3. Open a pull request against `main` describing the motivation, behavior change, and verification steps.

## Reporting Bugs and Feature Requests

Open an issue on [GitHub Issues](https://github.com/sparkray-ai/sparkray-sdk/issues) with reproduction steps, Node.js version, and SDK version.

## Security

Do **not** open public issues for security vulnerabilities. Report them privately according to [SECURITY.md](SECURITY.md).

## Code of Conduct

Participation in this project is governed by the [SparkRay Code of Conduct](https://github.com/sparkray-ai/.github/blob/main/CODE_OF_CONDUCT.md).
