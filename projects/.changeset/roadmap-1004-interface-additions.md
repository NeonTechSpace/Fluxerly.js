---
"@neontechspace/fluxerly": major
---

Public interface additions and type refinements for callers implementing or faking SDK interfaces, each with the code it affects and how to migrate:

- `Client` (both default and Effect APIs) adds required `voice: Voice` and `onMany(events, handler, options?)`
  Affected: Code that implements or fakes the `Client` interface
  Migration: Implement `voice` and `onMany` on custom `Client` fakes, or use `createTestClient` from `@neontechspace/fluxerly/testing` or `@neontechspace/fluxerly/effect/testing`
- `CurrentBotApplication` adds required `fetchPublic(applicationId, options?)`, and `BotApplicationOperation` adds `"application.fetchPublic"`
  Affected: Code that implements or fakes `CurrentBotApplication`, or switches exhaustively over `BotApplicationOperation`
  Migration: Implement `fetchPublic` on custom `CurrentBotApplication` fakes and handle `"application.fetchPublic"` in `BotApplicationOperation` switches
- `GatewayCommands` adds required `fetchBot(options?)`
  Affected: Code that implements or fakes `GatewayCommands`
  Migration: Implement `fetchBot` on custom `GatewayCommands` fakes
- `Messages` adds required `confirm(channelId, input, options)`, and `PrefixCommandContext` and `NativePrefixCommandContext` add required `confirm(input, options?)`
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
- `Guards` adds required `requireBotPermissions`, `requireRoles`, `guildOwnerOnly` and `canManage`, and built-in community guards return `BuiltInCommandGuard<GuildMessageRefinement>` narrowing `context.message.guildId` to `string`
  Affected: Code that implements or fakes `Guards` or assigns a built-in guard to a custom invariant signature incompatible with `BuiltInCommandGuard`
  Migration: Implement the four new guard factories on custom `Guards` fakes and type custom guard variables with `PrefixCommandGuard` or `BuiltInCommandGuard`
- `EventMap`, `EventName` and `EventInvocation` add `"threadMemberUpdate"`, `"voiceServerUpdate"` and `"voiceSignal"`, and `NotFoundResource` adds `"ban"`
  Affected: Exhaustive `switch` statements or mapped records over `EventName`, `EventInvocation` or `NotFoundResource`
  Migration: Handle `"threadMemberUpdate"`, `"voiceServerUpdate"` and `"voiceSignal"` in exhaustive event switches and `"ban"` in exhaustive `NotFoundResource` switches
- The `text.escapeMarkdown` helper validates its input and throws `HelperError` when passed a non-string value
  Affected: Code that passed non-string values to `text.escapeMarkdown`
  Migration: Pass a string to `text.escapeMarkdown`
