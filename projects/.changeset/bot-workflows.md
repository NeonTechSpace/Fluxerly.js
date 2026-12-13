---
"@neontechspace/fluxerly": major
---

### Bot workflows

- Ask a question with `messages.ask` or the command context’s `ask`. Only a direct reply from the intended person answers it, even when two questions overlap. Use `commands.parseList` to check several arguments at once
- Preview additions, changes and removals with `guilds.previewSelfAssignableRoles`. After review, `guilds.applySelfAssignableRoles` checks the current menu again before replacing it
- Read members in bounded batches with `fetchMembersBatchEffect`. Use `createPanelIndex` to route reactions without querying storage for every unrelated message
- The SDK rejects anonymous one-to-one polls before opening a conversation. Message previews can use the instance's poll limits
- Draining immediately stops readiness and keeps refused events out of the saved resume position. Final HTTP operation outcomes and recovery times are available to observers and metrics consumers

### Testing and development

- Simulate votes with `world.vote` and inspect public choices with `world.pollVotes`. Test role menu changes without a live community
- Simulate starter bots without setup IDs. Use `simulate --strict --json` to check scripted runs and distinguish rejected attempts from delivered messages
- Generate invites that account for polls and channel permission overrides. The Playground can share a recorded conversation for manual replay and export tests against the actual bot

### Breaking Changes
- Member batch results now include `observedAt` and only classify a user as missing after explicit REST confirmation
  Affected: Consumers of `fetchMembersBatch` and mocks of its result
  Migration: Handle omitted gateway IDs in `unknownIds`, enable `fallbackToRest` for confirmation and include an observation time map in fixtures
- Observers receive `restOperation` and `newSession` events. Client and testing interfaces add prompt, role preview and simulated poll methods
  Affected: Exhaustive observation handlers and hand-written SDK mocks
  Migration: Handle both new variants and update mocks or use the supplied testing clients
- Scripted simulations fail on invalid steps and show delivered replies separately from attempted sends
  Affected: Automation that reads simulator output or expects invalid commands to succeed
  Migration: Fix invalid script lines and read structured results with `--json`
