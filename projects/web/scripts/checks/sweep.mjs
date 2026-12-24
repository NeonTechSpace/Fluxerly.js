import { registerAlivePart } from "./sweep/alive-motion.mjs"
import { registerChromeParts } from "./sweep/chrome.mjs"
import { registerDocsPart } from "./sweep/docs.mjs"
import { registerFeaturesPart } from "./sweep/features.mjs"
import { registerHomeParts } from "./sweep/home.mjs"
import { registerLayoutPart } from "./sweep/layout.mjs"
import { createSweepRuntime, parseSweepFlags } from "./sweep/runtime.mjs"
import { registerScenesPart } from "./sweep/scenes.mjs"

// The whole site at every screen in lib.mjs: layout on each kind of page, the first visit's spotlight, menus, titles on
// every page, and icons over text while scrolling. Fails with a list of what it found. Usage:
// node scripts/checks/sweep.mjs [--quick] [--changed [--base=<commit>]] [--only=alive,questions,scroll,install,layout,docs,choice,tour,menus,water,pages,titles,parts,models,sky,noscript,scenes]
// --quick covers a few screens of each kind. --changed runs only the parts and pages the changed files can reach, as
// changed.mjs works them out, and --base=<commit> makes those the files changed since that commit. Reads the built site,
// so run it after a build. SCREENS=phone-390,laptop-1440 checks only the screens it names
//
// The parts run side by side across a browser pool with a priority lane scheduler. Together they keep at most WORKERS pages
// busy, handing slots to the heaviest checks first so long checks never wait behind pools of short ones
const parsed = parseSweepFlags(process.argv.slice(2))
const runtime = createSweepRuntime(parsed)

registerLayoutPart(runtime)
registerHomeParts(runtime)
registerAlivePart(runtime)
registerDocsPart(runtime)
registerFeaturesPart(runtime)
registerChromeParts(runtime)
registerScenesPart(runtime)

await runtime.run()
