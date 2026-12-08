---
"@neontechspace/fluxerly": minor
---

Align the SDK with Fluxer commit `303b2e973f`:

- Add `Permissions.ModerateStage` (`1n << 55n`), its `"Moderate stage"` label, and non-stage channel masking in `permissions.calculate`, and update stage and voice moderation permission hints
- Handle Fluxer's sequence-less pre-`READY` `RATE_LIMITED` gateway dispatch (opcode `2`) followed by close `4008` by waiting `retry_after` before re-identifying instead of counting it as a protocol failure
- Update channel webhook permission requirement hints to channel scope and refresh pinned Fluxer REST and gateway schemas (`GeolocationResponse.ageBlurGeos`, `UserPrivateResponse.date_of_birth_skippable`) to Fluxer commit `303b2e973f`
