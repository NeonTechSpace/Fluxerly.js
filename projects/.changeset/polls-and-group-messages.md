---
"@neontechspace/fluxerly": major
---

Fluxer no longer returns `POLLS_UNAVAILABLE`. Remove branches for that provider code and the SDK's `pollsUnavailable` error code. The deprecated `GuildFeatures.Polls` flag has no effect. Creating a poll in a community still requires `SendPolls`

Group direct messages accept zero to 99 other recipients, subject to the instance limit. Both offline transports now create group channels. The `dmChannels` collections on test worlds and their snapshots now contain `WireDmChannel` values. Check the channel type before using fields specific to one-to-one messages

The simulator's `--export` and `:export` commands now refuse to overwrite existing files. Choose a new output path on each run
