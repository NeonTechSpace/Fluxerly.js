---
"@neontechspace/fluxerly": minor
---

### Understand joins and moves that Fluxer's new voice system refuses

Fluxer is testing its own voice system, which bots cannot join yet. A join there fails with `VOICE_E2EE_REQUIRED`, and the error used to suggest checking permissions and limits

- **Clear next step:** The hint of a refused `joinAndWait` now says that the channel runs on the new voice system and that retrying does not help. Peer-to-peer channels and missing voice servers have their own hints as well
- **Check before joining:** `VoiceState.isFluxerVoice` tells whether a connection is on the new system, and `GuildFeatures.FluxerVoice` marks communities whose empty channels start there. The resolved instance and `instance.fetchExperiments` report whether the new system is on as `fluxerVoice`, and the raw `gatewayError` data has `fluxer_voice`
- **Refused moves:** `members.move` reports `voiceMovePeerToPeer`, `voiceMoveTargetUnsupported` and `voiceMoveAgeRestricted` as `apiError.code`. **Code that checks for `userNotInVoice` to detect a peer-to-peer channel** has to check for `voiceMovePeerToPeer`, because Fluxer changed its answer
- **Stage voice states:** `gateway: { flags: { stageVoiceStates: true } }` asks for the voice state of every stage listener, where the instance has the new system on. `shardReady` reports in `stageVoiceStates` whether Fluxer honors it. A stage join can then wait up to 60 seconds in line, so give `joinAndWait` a longer `timeoutMs`
- **Quiet acceptance:** `voice.updateSelfState` accepts `silent`, which leaves out the stage's notice when it accepts an invite to speak. It acts only on the new system
