# Silo connector for Executor

An [Executor](https://executor.sh) app that puts a [Silo](https://github.com/Silo-Server/silo-server) media server in front of an AI agent, using Silo's v2 API.

Silo's OpenAPI document declares 1008 operations. Exposing one tool per operation floods a model's context, so this app exposes four:

| Tool | What it does |
|------|--------------|
| `silo_search_operations` | Find operations by keyword, tag or method, paged (25 by default, 100 max) |
| `silo_list_tags` | Every tag group with its operation count |
| `silo_describe_operation` | Full description and input schema (path, query, body, headers) for one operation |
| `silo_call_operation` | Run any operation by `operationId`; path and query parameters by name, JSON body in `body` |

The workflow is search, describe, call — 1008 operations reachable, four tools in context.

## Approval

Reads (`GET`, `HEAD`, `OPTIONS`) run directly. Every other method stops for human approval, decided per call from the `operation_id` the agent asked for, so a `DELETE` cannot slip through as a read.

## Where the operations come from

Nothing is generated or checked in. At runtime the app reads `https://silo.milopolis.org/api/v2/openapi.json` through Executor's app cache, so new Silo endpoints appear without redeploying. The document is about 8 MB, above the cache's 2 MB per-entry limit, so the small search index is cached (5 minutes fresh) and the full document is parsed once per isolate and memoised.

Errors keep Silo's `application/problem+json` detail: `type`, `detail`, per-field validation errors and the request URN reach the agent instead of a bare "403".

## Deploying

The app is deployed to Executor under the app id `app_cd0194f2-ebf0-4a5a-8471-acbf7baba8ad`. Executor keeps the running source in its own Git; this repository is the readable copy.

Through Executor's MCP tools: commit these files with `tools.executor.appManagement.commit` (`expected` is the current revision commit), then `tools.executor.appManagement.deploy` with the returned commit. There is no local CLI.

The app's account is app-scoped (`service`), holding a Silo API key. Redeploying keeps the linked account.

`package.json` must keep `apps` at the exact version the host runs — currently `0.0.1-beta.148`. Check it with Executor's `framework.release` before changing anything.

## Tests

```sh
bun install
bun run test
bun run typecheck
```

Bun runs the tests and resolves the authored `./x.js` imports onto the `.ts` sources, the same rule the app build uses. The tests fake `fetch` and a Silo-shaped document; no network, no Executor.

## Releasing

Every merge to `main` releases. The workflow runs the tests and typecheck, then `scripts/bump.ts` reads the commits since the last tag and picks the bump from Conventional Commits: `feat!:` or `BREAKING CHANGE:` is major, `feat:` is minor, anything else is a patch. It tags the merge, bundles the seven app files with the README and licence, and publishes the release with generated notes. Re-running the workflow on a commit that already has its tag releases nothing.

No manual tagging, no version in `package.json` to keep in sync.

## History

This repository held a standalone Python MCP server (`server.py`, `stdio` transport, the same four tools plus a `full` mode). It moved to an Executor app, which needs no sidecar container and no separate credentials. The Python version is at tag `pre-connector-rewrite`.

## License

GPL-2.0. See `LICENSE`.
