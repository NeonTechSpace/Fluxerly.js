---
"@neontechspace/fluxerly": patch
---

### Match Fluxer's community list in offline tests

TestWorld now returns the lowest matching community IDs when a `before` query has more matches than its limit. Both bounds work even after leaving the community used as the cursor. If both are supplied, Fluxer uses `after`
