---
"@neontechspace/fluxerly": minor
---

A client warns with `lifecycle.eventLoopBlocked` when its process could do nothing else for two seconds or more, because events, replies and heartbeats wait meanwhile. The CPU time in `fields.cpuMs` tells a long loop from a call that waits. A connection lost within a minute after that names the length in `fields.blockedMs`
