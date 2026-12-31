---
"@neontechspace/fluxerly": minor
---

### Join Fluxer's new voice system

Fluxer now lets bots join channels on its new voice system. Its servers need a media client that speaks QUIC and DAVE version 2, which the SDK does not have

- **Join:** `client.voice.join`, `joinAndWait` and `updateState` accept `fluxerVoice: true` when the bot has such a client. A connection that moves keeps what it was opened with, so pass it on the first join. Without it, a join there still fails with `VOICE_E2EE_REQUIRED`
- **Grants:** `VoiceServerUpdate` has `fluxerVoice`, `regionId` and `mediaTransport`. Check `fluxerVoice` before connecting, since a LiveKit client cannot use such a grant
- **Lost voice servers:** When a server of the new system goes away, `voiceServerUpdate` delivers a grant with `fluxerVoice: true` and `endpoint: null`. `joinAndWait` never returns it
- **Hints:** `VOICE_ENGINE_UNAVAILABLE` has its own next step
