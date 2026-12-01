---
"@neontechspace/fluxerly": major
---

Public interface additions and type refinements for callers implementing or faking SDK interfaces, each with the code it affects and how to migrate:

- `Client` (both default and Effect APIs) adds required `voice: Voice` and `onMany(events, handler, options?)`, aligns Effect `client.on` with Effect `client.onMany` and default `client.on` by placing `const K extends EventName` as the first type parameter, and adds independent `partitionReady` type parameters (`E3 = E2, R3 = R2`) alongside Effect `EventHandlerOptions<E = never, R = never, T = unknown, ReadyError = E, ReadyServices = R>`
  Affected: Code that implements or fakes the `Client` interface, or passes explicit type arguments to Effect `client.on` or `client.onMany` (such as `client.on<E, R>(...)`)
  Migration: Implement `voice` and `onMany` on custom `Client` fakes (or use `createTestClient` from `@neontechspace/fluxerly/testing` or `@neontechspace/fluxerly/effect/testing`), and pass the event name or event name union first when supplying explicit type arguments to Effect `client.on` or `client.onMany` (or omit explicit type arguments to rely on inference)
- `CurrentBotApplication` adds required `fetchPublic(applicationId, options?)`, and `BotApplicationOperation` adds `"application.fetchPublic"`
  Affected: Code that implements or fakes `CurrentBotApplication`, or switches exhaustively over `BotApplicationOperation`
  Migration: Implement `fetchPublic` on custom `CurrentBotApplication` fakes and handle `"application.fetchPublic"` in `BotApplicationOperation` switches
- `GatewayCommands` adds required `fetchBot(options?)`
  Affected: Code that implements or fakes `GatewayCommands`
  Migration: Implement `fetchBot` on custom `GatewayCommands` fakes
- `Messages` adds required `confirm(channelId, input, options)`, and `PrefixCommandContext` (shared name in both default and Effect entry points) adds required `confirm(input, options?)`
  Affected: Code that implements or fakes `Messages` or constructs command context objects directly
  Migration: Implement `confirm` on custom `Messages` fakes and command context fixtures
- `OAuthClient` adds required `request(accessToken, input, options?)`, `oauth` adds `createState()`, and `OAuthOperation` adds `"oauth.request"`
  Affected: Code that implements or fakes `OAuthClient` or switches exhaustively over `OAuthOperation`
  Migration: Implement `request` on custom `OAuthClient` fakes and handle `"oauth.request"` in `OAuthOperation` switches
- `Roles` adds required `fetchCanManage(role, options?)`, and `GuildOperation` adds `"roles.fetchCanManage"`
  Affected: Code that implements or fakes `Roles` or switches exhaustively over `GuildOperation`
  Migration: Implement `fetchCanManage` on custom `Roles` fakes and handle `"roles.fetchCanManage"` in `GuildOperation` switches
- `ScheduledTask` in the default API adds required `[Symbol.dispose]()` (`Disposable`)
  Affected: Code that implements or fakes `ScheduledTask`
  Migration: Add `[Symbol.dispose]()` delegating to `close()` on custom `ScheduledTask` fakes
- `Guards` adds required `requireBotPermissions`, `requireRoles`, `guildOwnerOnly` and `canManage`, adds optional `options?: GuardCacheOptions` to `requirePermissions(names, options?)`, removes the `<M>` type parameter from `guildOnly`, `dmOnly`, `ownerOnly` and `requirePermissions`, returns `BuiltInCommandGuard` from all pre-parse built-in factories (`BuiltInCommandGuard<Narrow>` in the default API and `BuiltInCommandGuard<E, R, Narrow>` in the Effect API, with community guards narrowing `context.message.guildId` to `string`), and returns `CanManageGuard<K>` from `canManage`
  Affected: Code that implements or fakes `Guards`, passes an explicit `<M>` type argument to `guards.guildOnly`, `guards.dmOnly`, `guards.ownerOnly` or `guards.requirePermissions`, assigns a built-in guard to a custom invariant signature incompatible with `BuiltInCommandGuard` or `CanManageGuard`, or passes `guards.requirePermissions` where a single-argument function signature is required
  Migration: Implement the four new guard factories and optional `GuardCacheOptions` parameter on custom `Guards` fakes, remove explicit `<M>` type arguments from built-in guard factory calls, type pre-parse guard variables with `PrefixCommandGuard` or `BuiltInCommandGuard` (`BuiltInCommandGuard<E, R, Narrow>` in `@neontechspace/fluxerly/effect`), and type post-parse hierarchy guard variables with `CanManageGuard` or `PrefixCommandAfterParseGuard`
- `CommandArgumentMetadata["default"]` widens from `number | undefined` to `unknown`
  Affected: Code that reads `metadata.default` as `number | undefined` without narrowing
  Migration: Narrow `metadata.default` by `metadata.type` or a runtime check before treating it as a specific type
- `EmbedInput`, `EmbedAuthorInput`, `EmbedFooterInput` and `EmbedMediaInput` forbid server-only read fields at compile time (such as `type`, `provider`, `proxyIconUrl`, `proxyUrl` and `flags`) so received `Embed`, `EmbedAuthor`, `EmbedFooter` and `EmbedMedia` objects cannot be passed directly to message sends or edits
  Affected: Code that passed a received `Embed` or nested received author, footer or media object directly in `embeds` or spread it into an `EmbedInput` object
  Migration: Copy and edit received embeds with `EmbedBuilder.from(embed)`, or pass received nested objects to `EmbedBuilder.author`, `footer`, `image` and `thumbnail`
- `AttachmentReference` forbids `explicitMedia`, `duration` and `waveform` at compile time (`?: never`) alongside the other upload-only attachment fields, matching runtime message-edit validation
  Affected: Code that passed or spread upload-only or received `Attachment` properties (`explicitMedia`, `duration` or `waveform`) inside `EditMessageInput.attachments` references
  Migration: Pass only `{ id, title?, description? }` in `AttachmentReference` entries when keeping existing attachments during `messages.edit`
- `CustomStatusEmoji` enforces mutual exclusion between `id` and `name` (`readonly name?: never` on the `id` variant and `readonly id?: never` on the `name` variant)
  Affected: Code that passed `{ id, name }` or a received `GuildEmoji` object directly as `CustomStatusInput.emoji`
  Migration: Pass either `{ id: emoji.id }` for a custom emoji or `{ name }` for a Unicode emoji
- `InstanceBadgeQuery` enforces mutual exclusion between `InstanceBadgeLookup` (`after?: never`, `limit?: never`) and `InstanceBadgePageQuery` (`ids?: never`)
  Affected: Code that combined `ids` with `after` or `limit` in `client.instance.fetchBadges(query)`
  Migration: Pass either `{ ids }` to look up specific badges or `{ after?, limit? }` to page through all instance badges
- `WebhookMessageInput` forbids `threadName` and `appliedTagIds` (`?: never`) on its forward variant, matching runtime webhook validation
  Affected: Code that passed `threadName` or `appliedTagIds` alongside a `WebhookForwardReference`
  Migration: Omit `threadName` and `appliedTagIds` when forwarding a message through a webhook, or send a new forum post without `messageReference`
- `WebhookClientOptions` enforces mutual exclusion between plain `{ id, token }` (`revealToken?: never`) and `WebhookCredentials` (`token?: never`), matching runtime webhook client validation
  Affected: Code that passed both `token` and `revealToken` (such as spreading `WebhookCredentials` alongside `token`) to `createWebhookClient`
  Migration: Pass either `{ id, token }` or `WebhookCredentials` to `createWebhookClient`, never both
- `ReplyInput` forbids `messageReference` (`messageReference?: never`), `Messages.iterateSearch` forbids `limit` and `page` (`limit?: never`, `page?: never`) on its `filters` parameter, and `Members.iterateSearch` forbids `limit` (`limit?: never`) on its `filters` parameter, matching runtime validation
  Affected: Code that passed a `MessageInput` variable directly to `messages.reply`, a `MessageSearchQuery` variable directly to `messages.iterateSearch`, or a `MemberSearchQuery` variable directly to `members.iterateSearch`
  Migration: Type reply payloads with `ReplyInput` without `messageReference`, and omit `limit` and `page` from search traversal filters (passing paging limits through `limits.pageSize` instead)
- `ErrorTools["match"]` changes its generic signature from `<E, R>` to `<E, H extends ErrorMatchHandlers<E, unknown>>`, inferring the union of handler return types directly from `H`, returning a non-undefined result when `_` is supplied and rejecting excess handler keys outside `E`'s `_tag` values
  Affected: Code that implements or fakes `ErrorTools`, passes explicit type arguments to `errors.match<E, R>(...)`, or passes handler keys that do not match any `_tag` in `E`
  Migration: Update custom `ErrorTools` fakes to the `<E, H>` overloads, remove explicit `<E, R>` type arguments from `errors.match` calls to rely on return-type inference, and remove unrecognized handler keys
- `PrefixCommandRouter` declares contravariant `in M` with a type-only `__message` variance marker in both default and Effect entry points, and in `@neontechspace/fluxerly/effect` also declares covariant `out R` with a type-only `__services` variance marker so routers requiring services cannot silently assign to `PrefixCommandRouter<never>`, adds `AP` on `register` for heterogeneous `afterParse` arrays, and `BotCommandsOptions` rejects malformed function values on `commands.commands` through `{ readonly [Symbol.hasInstance]?: never }`
  Affected: Code that widened a narrowed-message `PrefixCommandRouter<M>` to a broader message type, reassigned a service-requiring Effect `PrefixCommandRouter` into a variable inferred as `PrefixCommandRouter<never>`, passed explicit type arguments to `PrefixCommandRouter.register` or `BotCommandsOptions`, or passed a void or non-router function as `commands.commands`
  Migration: Keep narrowed-message routers typed to their compatible message shape, chain `.register(...)` calls or annotate Effect router variables with the required service union (or `PrefixCommandRouter<unknown>` for service-agnostic helpers like `help`), and return the registered router from `commands.commands` callbacks
- `PrefixCommandRouter.attach` passes the router's message type `M` to `EventHandlerOptions` in both entry points (`EventHandlerOptions<M>` in default and `EventHandlerOptions<E, R2, M, E2, R3>` in Effect) so `options.partition` receives typed messages and Effect `attach` supports distinct `onError` and `partitionReady` error and service types
  Affected: Code that implements or fakes `PrefixCommandRouter` with an untyped `EventHandlerOptions` signature on `attach`
  Migration: Type `attach`'s `options` parameter with `EventHandlerOptions<M>` (default) or `EventHandlerOptions<E, R2, M, E2, R3>` (Effect) on custom `PrefixCommandRouter` fakes
- `SupervisorChildContext<M>` and `SupervisorChildOptions` parameterize `supervisor.child.run` over `clientOptions.messageFields` in both entry points, while the Effect entry point separates `clientOptions.onError` failures (`OptionsError`) and services (`OptionsServices`) from `configure` failures (`E`) and services (`R`) and widens `configure` to `Effect.Effect<unknown, E, R | Scope.Scope>`
  Affected: Code that implements or fakes `SupervisorTools`, relies on Effect `clientOptions.onError` failures appearing in `supervisor.child.run`'s error channel, or passes a custom `SupervisorChildOptions` type signature with incompatible generic parameters
  Migration: Update custom `SupervisorTools` fakes to match the generic `child.run` signature, pass `clientOptions.messageFields` directly without casting, handle `onError` failures inside the hook rather than expecting them from `child.run`, and return subscription Effects such as `client.on(...)` directly from Effect `configure`
- `EventMap`, `EventName` and `EventInvocation` add `"threadMemberUpdate"`, `"voiceServerUpdate"` and `"voiceSignal"`, `Operation` adds `GatewayOperation`, `VoiceOperation`, `"onMany"` and `"confirm"`, `Extract<DefectReason, { kind: "Failure" }>["failure"]` adds `ApplicationError`, `GatewayOperationError`, `GatewaySendError`, `RestRequestError` and `VoiceError`, `ConfigurationError["field"]` adds `"confirmOptions"`, `"approveEmoji"`, `"cancelEmoji"`, `"includeRemovals"`, `"embed"` and `"tts"`, and `NotFoundResource` adds `"ban"`
  Affected: Exhaustive `switch` statements or mapped records over `EventName`, `EventInvocation`, `Operation`, `DefectReason`, `ConfigurationError["field"]` or `NotFoundResource`
  Migration: Handle `"threadMemberUpdate"`, `"voiceServerUpdate"` and `"voiceSignal"` in exhaustive event switches, `GatewayOperation`, `VoiceOperation`, `"onMany"` and `"confirm"` in exhaustive operation switches, `ApplicationError`, `GatewayOperationError`, `GatewaySendError`, `RestRequestError` and `VoiceError` in exhaustive defect switches, the new `ConfigurationError["field"]` literals in exhaustive field switches, and `"ban"` in exhaustive `NotFoundResource` switches
- `PermissionBitHelpers` adds required `overwrite(input)`, and `HelperError["operation"]` adds `"permissionBits.overwrite"` and `"format.escapeMarkdown"`
  Affected: Code that implements or fakes `PermissionBitHelpers` or switches exhaustively over `HelperError["operation"]`
  Migration: Implement `overwrite` on custom `PermissionBitHelpers` fakes and handle `"permissionBits.overwrite"` and `"format.escapeMarkdown"` in exhaustive `HelperError` switches
- `Fixtures` (both `@neontechspace/fluxerly/testing` and `@neontechspace/fluxerly/effect/testing`) adds required `voiceServerUpdate(overrides?)` and `voiceSignal(overrides?)`
  Affected: Code that implements or fakes the `Fixtures` interface
  Migration: Implement `voiceServerUpdate` and `voiceSignal` on custom `Fixtures` fakes, or use the fixtures returned by `createTestClient` or `createTestBot`
- The `format.escapeMarkdown` helper validates its input and throws `HelperError` when passed a non-string value
  Affected: Code that passed non-string values to `format.escapeMarkdown`
  Migration: Pass a string to `format.escapeMarkdown`
