import { registerAlivePart } from "./sweep/alive-motion.mjs"
import { registerChromeParts } from "./sweep/chrome.mjs"
import { registerDocsPart } from "./sweep/docs.mjs"
import { registerHomeParts } from "./sweep/home.mjs"
import { registerLayoutPart } from "./sweep/layout.mjs"
import { createSweepRuntime, parseSweepFlags } from "./sweep/runtime.mjs"

// The whole site at every screen in lib.mjs: layout on each kind of page, the first visit's spotlight, menus, titles on
// every page, and icons over text while scrolling. Fails with a list of what it found. Usage:
// node scripts/checks/sweep.mjs [--quick] [--changed [--base=<commit>]] [--only=alive,questions,scroll,install,layout,docs,choice,tour,menus,water,pages,titles,parts,sky,noscript]
// --quick covers a few screens of each kind. --changed runs only the parts and pages the changed files can reach, as
// changed.mjs works them out, and --base=<commit> makes those the files changed since that commit. Reads the built site,
// so run it after a build
//
// The parts run side by side in one browser. Together they keep at most WORKERS pages busy, the same as one part alone
// did when they ran in turn, and a part that works one page at a time holds one of those places while it runs
const parsed = parseSweepFlags(process.argv.slice(2))
const runtime = createSweepRuntime(parsed)

registerLayoutPart(runtime)
registerHomeParts(runtime)
registerAlivePart(runtime)
registerDocsPart(runtime)
registerChromeParts(runtime)

await runtime.run()
