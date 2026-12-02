# SDK imports

- Prefer native package-private `#` imports for cross-area SDK imports and deep parent traversal (such as `#sdk/errors`), and keep short sibling imports relative with `.js` extensions (such as `./sibling.js`)
- Use the `#sdk/*` mapping in this package's `package.json` `imports`
- Keep default resolution on compiled output and enable `fluxerly-source` only for source-based tooling, not consumer or built-process checks
- Keep alias specifiers unchanged in emitted JavaScript and let Node resolve them through the shipped manifest. TypeScript-only `paths` are not a runtime solution
- Preserve the compiler-only build without adding an alias loader, post-build rewriter or bundler solely for aliases
- When changing the alias mapping, verify source resolution in the build, the test typecheck, Vitest and the documentation generator, then run the [aggregate development check](/docs/REPOSITORY.md#development-checks), including emitted declarations and packed default and native JavaScript and TypeScript consumers. Source tests must exercise current source rather than stale build output

# Everyday SDK rules and commands

Cross-cutting implementation rules live in [SDK contracts](/docs/SDK-CONTRACTS.md). Local lint enforces these hard invariants:

- Transport seam: Keep all network I/O inside `src/internal/transport/` (`http.ts`, `socket.ts` and `coordinator-server.ts`), enforced by `lint:network`
- Failure mapping: Use `mapFailureCause` or `mapCause` from `#sdk/internal/effect-failures` instead of `Effect.mapError` or `Cause.map`, enforced by `lint:mapping`
- Silent discards and codes: Annotate every intentional empty catch or discard with `allow-silent: <reason>` (`lint:discards`), and register every error or log record code in [code-catalogue.ts](/projects/sdk/src/internal/code-catalogue.ts)
- Test loopback isolation: Bind fixture servers with `fixtureHost()` from `tests/support/loopback.ts` instead of hardcoded loopback hosts, enforced by `lint:test-invariants`
- Single test file: Run one Vitest suite from [projects/](/projects/) with `pnpm --filter @neontechspace/fluxerly exec vitest run <test-file>`

# Feature review

Before adding or expanding a feature, review realistic caller workflows in both APIs, including repeated use, failures, recovery and cleanup

When a change adds or expands a resource API, assess optional caching and record why it's included or deferred in the pull request
