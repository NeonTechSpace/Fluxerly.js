# Fluxerly.js website and docs

Read this before changing anything visual. Then run the check, it knows more than this page. [Documentation maintenance](/docs/DOCUMENTATION.md) covers generation, published versions and deployment

## Keep

The site's character is hand-made and not open for restyling without the owner asking. A page that could belong to any product is a step back, however polished it is

The homepage:

- The mascot, a conductor, with a living face and a black hole, the sky and water hero, and the far and near depth layers
- The signal line with its numbered stations, which runs beside the words and through the painted objects marked `data-halt`, and crosses the page only between two sections. More crossings draw several times the way of the scroll, and the line and its train rush
- The conductor's train on that line ([train.ts](/projects/web/src/acts/train.ts), and [crossings.ts](/projects/web/src/acts/crossings.ts) where the page is too narrow for the line). It picks up what each station shows and unloads it into the parcel at the last one
- Painted objects as toys: Each does one small thing made from its own parts ([toys.ts](/projects/web/src/lib/motion/toys.ts)), when pressed and once as the reader comes past. Every painted object that isn't a link is one, and nothing invisible lies over it
- Close, warm reading sizes (`--type-display`, `--type-title`, `--type-lead`). No poster type, no sideways scrolling and no pinned screens

Every page:

- No picture ever lies over words, at rest or on the way. The `scenes` check looks at every painted picture at every stop of the scroll, at the words inside the demos and at the whole way the closing coins rise. Every page keeps 84 px free under its last words, which those coins need
- A picture is never shown larger than its file, nor sent much larger than it is shown. [Icon.astro](/projects/web/src/components/Icon.astro) places an object and takes how wide it stands, and `partFile` in [art.ts](/projects/web/src/lib/art.ts) picks the parts of a moving one
- Something to touch that explains its subject
- The docs as the calm part, where reading comes first and motion only confirms what the reader did. Their sidebar lists the same pages in one style everywhere, marks the next page at the press and closes nothing by itself ([CourseState.astro](/projects/web/src/components/docs/CourseState.astro))
- A change of pages draws everything once. What both pages have shows the next page's picture alone ([transitions.css](/projects/web/src/styles/transitions.css))
- The Motion and Still modes with the wave switch in the header, and a first visit that learns about it
- The cyan, violet and gold palette, the Outfit typeface and self-hosted JetBrains Mono (`public/fonts/jetbrains-mono.woff2`)

The feature pages:

- Each opens in its own composition of one painted object and a title (`--type-poster`), and has a working model that explains itself without its text
- Sizes stay comfortable on a wide 4K screen, which also zooms the page (`--page-zoom`). A title there is never more than about 84 px, and an object never more than about 600 px
- Choices and examples are all in view. Nothing needs a sideways scroll with a mouse

## Use the shared values

They are named once, at the top of `src/styles/global.css`

- Sizes: `--type-*`
- Weights: `--weight-*`
- Corners: `--corner-*`, with `corner-shape: squircle` on all but the round one. An inner corner is the outer corner less the gap between them
- Speeds: `--speed-*`
- Colors: `--color-*`. Colors inside art stay in the art

The style rules test (`tests/style-rules.test.ts`) fails on a raw value. Add a new shared value only when none fits, not to make a test pass

## Other rules

- Titles, headings, nav and buttons are in Title Case, from `src/lib/title-case.ts`. Sentences are not
- No line that describes the page, the demo or the example itself, repeats the heading, button, code or picture beside it, or tells an internal detail. A line stays when a reader would get stuck, lose data or misread the result without it. The same goes for the guides
- No small label above a title, and no sentence under one that sums the page up. A choice, tab or filter is a word with a line under the chosen one, and a state is plain text with a dot. Fully round is for switches, avatars, dots, round icon buttons and the painted objects, and for the hero's glass buttons
- One main button per view
- Touch targets are 44 px. Use a clear layer around a control where it can't grow
- No glow or colored gradient behind an icon or a painted object, and no blurred light over one, which drowns its lines and its depth. An object with a lamp, flame or screen lights up only as a painting of its own with the lamp on, which lies in [art-source](/projects/web/art-source/) beside the resting one as `-lit.webp` and is named in `lampOf` of [art.ts](/projects/web/src/lib/art.ts). Only a fire burns all the time. Every other lamp is dark at rest and comes on by itself as an animation, or while it is pointed at ([lamps.ts](/projects/web/src/lib/motion/lamps.ts))
- One icon library, Phosphor. The painted icons are art with a meaning, placed where the meaning fits
- No tooltips unless asked for
- Avoid hard numbers that drift, such as test totals
- A failure tells the reader in plain words and logs the real reason. Nothing fails silently
- Every screen in `scripts/checks/lib.mjs` must work, portrait and landscape, phones to ultrawide

## Foldables

- The nearly square inner screen of a foldable, from 620 px wide and 600 px tall, stands wide like a desktop: the lake, two columns, the docs' course at the side and the Playground's two views. One query names it, `(min-width: 620px) and (max-width: 899px) and (min-height: 600px) and (min-aspect-ratio: 7/10)`, and `stackedQuery` in [layout.ts](/projects/web/src/scene/layout.ts), the queries in [playground-layout.ts](/projects/web/src/lib/playground-layout.ts) and [docs-sheet.js](/projects/web/src/lib/docs-sheet.js) follow it
- Where the browser reports a fold, nothing a reader needs lies on it. A section puts `data-halves` on its grid and `data-half="left"` or `data-half="right"` on its parts, and [folds.css](/projects/web/src/styles/folds.css) does the rest. A phone that stands like a laptop has the fold as the lake's surface and everything to press below it
- Opening or closing the phone keeps the reader's place ([keep-place.ts](/projects/web/src/lib/keep-place.ts)) and whatever was typed
- A fold is emulated with `foldPage` in [lib.mjs](/projects/web/scripts/checks/lib.mjs), and a resize or screenshot through Playwright flattens it again. The `layout` check reads every page on the screens in `foldedScreens`

## Before finishing

Run these commands from `projects/web/` (or with `pnpm --filter fluxerly-docs` from [projects/](/projects/)). Rebuild the SDK first with `pnpm --filter @neontechspace/fluxerly build` whenever SDK files changed

| Command | When |
| --- | --- |
| `node scripts/checks/look.mjs <path> <out.png> <width>x<height> <selectors>` | After each change, a few seconds, with a site already running at `LOOK_URL` or `http://localhost:4321` |
| `pnpm check:ui --changed` | During work, after a round of changes. Checks only the parts and pages the changed files can reach |
| `pnpm check:ui` | Once a round of changes is done. Must pass |
| `pnpm check:ui --quick` | A shorter run on a few screens of each kind, on demand. Nothing runs by itself |

Running `pnpm check:ui` clears Astro's content cache, builds the site, then runs the type check, the tests and every screen side by side, including the browser `/playground/` and the feature pages (including `/cli/`)

## Motion

- An act is an element with `data-act="<name>"` and a module `src/acts/<name>.ts` that exports `mount(element)` and returns what undoes it. [acts.ts](/projects/web/src/lib/motion/acts.ts) loads it one screen before it is seen, only in the Motion mode and only at the sizes `data-act-media` names
- The HTML of a scene is complete without script, for readers in Still, crawlers and slow connections. Stylesheets never hide what a script should show, and only an element still below the screen may start hidden, from script (`isBelow` in [places.ts](/projects/web/src/lib/motion/places.ts))
- The homepage's acts use the browser's own animations, so they stay small. On the feature pages GSAP runs scenes with several steps, Motion (`motion/mini`) answers input, and p5.js draws working models a visitor plays with through [sketch.ts](/projects/web/src/lib/motion/sketch.ts). Only acts and islands import them, so no page waits for them. A sketch always has text and real buttons beside it that say and do the same
- A scene runs frames only while something on it moves. One that follows the scroll listens for it and stops with it, as [rack.ts](/projects/web/src/acts/rack.ts) does. Don't bring in GSAP's ScrollTrigger, which keeps a frame loop running for as long as the page is open. The docs' water also stands still while the reader is away ([page-rest.ts](/projects/web/src/lib/page-rest.ts))
- Measure everything before writing anything. One measurement after a write lays the whole page out again
- Whatever a visitor did not ask to move keeps its place, while a page loads and after every press. A label that changes shares one cell with its longest text, which only takes up its room, lists and results scroll inside one height, and what arrives later has its size from the first paint. What opens may push what is below it, and nothing above or beside it. The browser's own score leaves out what follows a press, so the layout group of the sweep presses and compares the neighbors
- Pin with `position: sticky`. The room for a pinned scene comes from the stylesheet, under `html:not([data-still])`, a size query and `(scripting: enabled)`, so nothing shifts when its act starts
- Animate only `transform` and `opacity` while scrolling
- Heights in `svh` are divided by `--page-zoom` and capped (`--screen`), because wide screens zoom the page and crawlers render it in a window many thousand pixels tall. Measured boxes are divided by `zoomOf(element)`
- Still mode: Respect `html[data-still]` instead of `@media (prefers-reduced-motion)`, because `html[data-still]` already accounts for reduced motion when no choice is saved and a media query would overrule a visitor's saved choice. Still stops everything that moves, while a fade that only changes opacity in place may stay
- Shared scene styles live in `src/styles/scenes.css` and shared effects in `src/styles/immersion.css`

## Visual changes

Have two independent reviewers score fixed screens out of 10 and add the round to `scripts/checks/design-scores.json`. A reviewer's fall of more than 0.2 from the immediately preceding round fails the test when that reviewer appears in both rounds, so fix it rather than editing the log

Inspect the rendered screens directly as well. Measurements passed while a section's rail was missing from one mode, and only the pictures showed it
