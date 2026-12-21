---
"@neontechspace/fluxerly": major
---

### Run bots on any maintained Node.js LTS line

The SDK, CLI, starters and downloaded tests support Node.js 22 from 22.22.2, 24 from 24.15.0 and 26 from 26.13.0. Use the latest Node.js 26 patch for new bots. Each LTS line stays supported until end of life. The runtime checks exclude Node.js prereleases, matching the package engine range

JavaScript and TypeScript starter tests use test cleanup hooks that run on all three lines. Effect starters load only the Effect modules they use
