---
"@neontechspace/fluxerly": patch
---

### Keep retry delays and report failed operations accurately

Both clients honor a compressed gateway rate limit even when the socket fails before the notice finishes decoding. A missing heartbeat acknowledgement triggers recovery at the next deadline. Invalid compressed JSON follows the same bounded recovery path as text. A connection lost before the first ready event no longer counts as an outage

If the client shuts down during a shared cache lookup, all waiting callers receive the same closed-client failure as a direct read

A coordinator pause survives the requesting caller's timeout. Unrelated invite codes remain independent until Fluxer identifies a shared bucket. Health and rate-limit coordinator servers reject malformed hostnames containing a NUL character before listening

Channel batches reject responses for the wrong channel or community

Edge webhook sends and edits reject unsupported attachments, message references and server-managed flags before dispatch. Edge REST requests reject version prefixes and webhook token paths. OAuth reads reject malformed access tokens and unsupported HTTP header characters before sending a request

### Finish test cleanup reliably

Closing a test bot stops pending setup, and early release or rejection of a held REST response no longer leaves a test waiting on shutdown. Reusing a test world releases closed gateway listeners. Long conversations avoid copying the full request history on each turn
