---
"@neontechspace/fluxerly": minor
---

### Read the audit log without a filter

`auditLogs.fetchPage` and `auditLogs.iterate` no longer require `userId` or `actionType`, and `fetchPage(guildId)` returns the newest 50 records

During an unfiltered read, Fluxer merges neighboring message deletions by one person in one channel into a single `MessageBulkDelete` record with a new ID. Fluxer makes the same change itself about a minute after a deletion. Filter by `actionType` to read every deletion or to scan the log without gaps
