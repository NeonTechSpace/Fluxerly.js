---
"@neontechspace/fluxerly": minor
---

Harden `/edge`, `/core` tree-shaking, markdown parsing, non-throwing asset helpers, error inspection, audit-log diffs, panels, bulk reads and Effect testing after real-world dogfooding

### Edge and Discovery Hardening

- **Strict edge runtime redirects:** Switch `executeEdgeHttp` to `redirect: "manual"` with explicit 3xx and `opaqueredirect` blocking across `/edge` and `discoverEdgeInstance` so strict Cloudflare `workerd` runtimes never fail on `redirect: "error"`
- **Raw URL and redirect validation:** Reject backslashes, control characters, bare empty `?` or `#`, and raw or percent-encoded dot-segments before URL normalization across `/edge` and `InstanceResolver`, and restrict `allowedRedirectOrigins` to clean HTTP or HTTPS origins
- **OAuth and REST flexibility:** Allow refresh and revoke tokens up to 4,096 characters, accept case-insensitive `"Bearer"` and empty or omitted `scope`, add optional `clientAuthMethod: "basic" | "body"` on `createEdgeOAuthClient`, add optional `responseType: "auto" | "json" | "text"` on `createEdgeRestClient`, cap decoded `EdgeGuildSummary.permissions` to unsigned 64-bit values and strictly validate present fields on OAuth identity and current-user decoders

### Core, Tree-Shaking and Markdown

- **Non-throwing asset helpers and hash cap:** Cap asset hashes at 128 characters and add non-throwing `tryAssets` (returning `CoreResult` on `/core` and `/edge`, `Result` on the default entry point and `Effect` on `/effect`) plus `createInstanceTryAssets`
- **Tree-shaking and zero Node polyfills:** Remove `./dist/errors.js` from `sideEffects`, isolate pure `Permissions` and `TimestampStyles` modules, annotate pure `Object.freeze` exports and switch `masking.ts` to `globalThis.Buffer` so Workers bundlers inject no `node:buffer` polyfill and shrink constant imports by up to 99%
- **Markdown parser upgrades:** Parse masked HTTPS links (`[label](https://...)`) into `FluxerMarkdownLinkNode` with optional formatted `children` in linear time, and fix `**bold *nested***` delimiter nesting

### Errors, Reactions, Audit Logs, Panels, Bulk and Testing

- **Accurate error inspection:** Narrow `errors.isMissingPermissions` so non-permission HTTP 403 codes (such as `communicationDisabled`, `cannotSendMessagesToUser`, `twoFactorRequired`, unknown provider codes, `AttachmentDownloadError` and `OAuthOperationError`) return false, and populate SDK tag, code, reason, status and `apiCode` in `errors.inspect(Cause.die(sdkError))`
- **Reaction and audit-log ergonomics:** Widen `ReactionEmojiInput` to accept nullable `MessageReactionEmoji` fields under `exactOptionalPropertyTypes`, handle `{ added?, removed? }` on both `permissions` and `permissions_diff` plus separate `denied` deltas in `auditLogChanges.permissionDiff`, normalize case-insensitive overwrite types with optional `defaultType` fallback in `auditLogChanges.overwriteTarget` and avoid coercing blank overwrite types to role `0`
- **Resilient panel and bulk helpers:** Add opt-in `continueOnError` (returning `failed` records) to `syncReactions` and `syncReactionsEffect`, and fall back to per-ID channel fetches on non-fatal `channels.fetchAll` failures in `fetchChannelsBatch` and `fetchChannelsBatchEffect` (configurable via `fallbackToIndividual`)
- **Effect testing ergonomics:** Register `waitForHandled` subscriptions eagerly in `@neontechspace/fluxerly/effect/testing` (with harness cleanup and run-time timeouts) and skip consuming `nextId()` when fixture `overrides.id` is provided
