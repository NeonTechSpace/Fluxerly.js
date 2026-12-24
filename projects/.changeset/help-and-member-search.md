---
"@neontechspace/fluxerly": patch
---

### Name the problem when help finds nothing and accept repeated search filters

- `sendHelp` for a mistyped command, a group name or a hidden command now fails with a `ConfigurationError` about help, with `field` set to `help` instead of `pages`
- `client.members.search` and `client.members.iterateSearch` accept repeated role IDs, join sources and invite codes, and times before 1970, as Fluxer does
