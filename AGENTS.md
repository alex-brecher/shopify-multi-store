# AGENTS.md

Sessions and agents never push or merge to main. Open a pull request and leave merging to a person (or the repo's release owner).

Notes for coding agents working in this repository.

## Layout

- `src/` is the TypeScript source. `dist/` is the compiled output and is committed; rebuild it with `npm run build` whenever `src/` changes.
- `src/hosted/` is the hosted (multi-user) mode: OAuth server (`oauth.ts`), Shopify sign-in and store connections (`shopify-connect.ts`), HTML pages and security headers (`html.ts`), known client redirect URIs (`known-clients.ts`).
- `src/workers/` is the Cloudflare Workers entry point and Durable Object store.
- `tests/` holds `node:test` suites that import from `dist/`.
- `.mcp.json` is local and git-ignored (AgentsRoom and MCP clients rewrite it). Run the local server with `npm ci && npm run build && node ./dist/index.js`; register it with `claude mcp add shopify-multi-store -- node ./dist/index.js`. The Codex plugin's server definition is `plugin.mcp.json`, listed in `.codex-plugin/plugin.json` and `package.json` `files`.

## Checks

- `npm ci` then `npm test` (builds, then runs every suite). All tests must pass before a pull request.
- Add a regression test for each behavior change (see CONTRIBUTING.md).
- Record user-visible changes under `## [Unreleased]` in CHANGELOG.md.

## Rules

- Work on a branch and open a pull request; do not commit to `main` directly.
- Never commit credentials, store tokens, customer data or production responses.
- Keep `package.json`'s version, `server.json`, `.codex-plugin/plugin.json` and any deployment config's `__SMS_PACKAGE_VERSION__` in step when releasing.
- Hosted pages send a strict CSP. Chromium applies `form-action` to every redirect hop after a form post, so any form that ends in a redirect must allow every origin in that chain.
- Publishing to npm happens only from a GitHub release (`.github/workflows/publish.yml`); merging does not publish.
