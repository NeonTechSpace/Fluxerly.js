---
"@neontechspace/fluxerly": major
---

### Recognize link previews in received messages

Both clients now expose `MessageFlags.EmbedsFromLinks` (512). Fluxer sets this bit when it generates previews from links in the message. Removing those links can also remove the previews

Exhaustive switches or records over `MessageFlag` must handle 512. Check the bit with `(message.flags & MessageFlags.EmbedsFromLinks) !== 0` on a full message. Leave this server-managed bit out of sends and edits
