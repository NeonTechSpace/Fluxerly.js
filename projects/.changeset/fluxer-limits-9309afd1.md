---
"@neontechspace/fluxerly": patch
---

### Match Fluxer's newest limits

- Embed timestamps end with the year 9999, and later ones fail locally with reason `input`
- The test world refuses an edit that would leave a message without text, embeds, files and stickers, as Fluxer does with `CANNOT_SEND_EMPTY_MESSAGE`
- The resolved instance reports what its status page serves for programs as `appPublic.branding.statusPageFormat`
- `errors` hints and guides say when the soundboard is off for one community, and when an edit would leave a message empty
