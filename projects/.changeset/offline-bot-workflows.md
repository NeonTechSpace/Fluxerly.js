---
"@neontechspace/fluxerly": major
---

### Test confirmed replies and permissions

The testing APIs now count confirmed deliveries in `say()`, `react()` and `turn()`. A rejected send contributes no reply, a successful retry contributes one and an undecodable response stays unconfirmed. Tests that inspect attempts should use `requests()` and the recorded outcome. Check failures separately, including errors received by an application error handler

Test worlds enforce permissions by default with a non-administrator bot. Set `botPermissions` to the permissions the bot actually needs. Use `world.permissionsFor(persona, channelId)` to check who has access. The `recordedEffects` helper captures results for replay

Custom implementations of `TestWorld` must provide `enforcePermissions` and `permissionsFor`. Worlds created with `createTestWorld()` already include both

Member timeouts use the client clock for both setting and checking expiry. Advancing a simulated clock also restores voting when a timeout ends

### Check a bot before connecting

Use `fluxerly doctor --offline --strict` to check a test project without credentials and `fluxerly doctor --launch` to check required settings before connecting. The new `fluxerly audit --json` combines offline setup and permission checks. Adding `--script <file>` runs trusted bot code against the simulator

The invite checker follows local imports and reports gaps with `--check` and `--json`. Simulation and local preview support working across channels, checking the result of bot actions and exporting regression tests. Projects created with `fluxerly init` include offline simulation and playground scripts

The starter, small bot, moderation, reaction role, ticket and welcome examples now declare their simulated permissions in `simulateWorld`. Run the example tests with `npm test` and open the local Playground with `npm run playground` in a generated project
