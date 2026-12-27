---
"@neontechspace/fluxerly": minor
---

### List, add and play soundboard sounds

The new `client.soundboard` manages a community's soundboard and plays its sounds:

```ts
const sounds = await client.soundboard.fetchAll(guildId)
if (sounds.isOk() && sounds.value[0]) await client.soundboard.play(voiceChannelId, sounds.value[0])
```

- **Methods:** `fetchDefaults`, `fetchAll`, `fetch`, `fetchSource`, `create`, `edit`, `delete` and `play`. New sounds are MP3 or OGG files of at most 512 KiB and 5.2 seconds. `assets.soundboardSound` builds the address of a sound's audio file
- **Events:** `voiceChannelEffectSend` arrives when someone plays a sound where the bot has a voice connection. `guildSoundboardSoundCreate`, `guildSoundboardSoundUpdate`, `guildSoundboardSoundDelete` and `guildSoundboardSoundsUpdate`, whose `changed` list holds only the changed sounds, report changes, and `guildCreate` lists a community's `soundboardSounds`
- **Is it on:** `soundboard` in the resolved instance, which `client.instance` and `discoverEdgeInstance` report
- **Permissions:** `UseSoundboard` and `UseExternalSounds`, with labels, audit log actions, community features, error codes and `errors.isNotFound(error, "soundboardSound")`

Fluxer switches the soundboard on for a whole instance and has it off on fluxer.app for now. Until then the methods fail with HTTP 404 and a hint that says so, and Fluxer accepts the two permissions in roles and overwrites without storing them. The methods follow Fluxer's server code and have not run against a live soundboard yet. To play a sound, the bot's own media client must be connected to the voice channel
