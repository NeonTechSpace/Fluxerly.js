# Fluxerly.js website and docs

Read this before changing anything visual. Then run the check, it knows more than this page. [Documentation maintenance](/docs/DOCUMENTATION.md) covers generation, published versions and deployment

## Keep

The site tells one message's trip, from the surface to the bot and back, in scenes. These carry its character and stay unless the owner asks:

- The mascot, the sky and water hero, and the painted icon family, shown large: One painted object per scene at 280 to 560 px, never a small icon beside a paragraph
- Poster type for scene titles (`--type-scene`, `--type-poster`), one statement read in two seconds, then the detail at reading size
- Light and depth instead of boxes. Each homepage section names its light with `data-light`, and the sea in `Night.astro` follows it
- Something to touch in every scene that explains its subject, and two neighboring scenes that never share a layout
- The docs as the calm part, where reading comes first and motion only confirms what the reader did
- The Motion and Still modes, and a first visit that learns about the switch
- The cyan, violet and gold palette, the Outfit typeface and self-hosted JetBrains Mono (`public/fonts/jetbrains-mono.woff2`)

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
- One main button per view
- Touch targets are 44 px. Use a clear layer around a control where it can't grow
- One icon library, Phosphor. The painted icons are art with a meaning, placed where the meaning fits
- No tooltips unless asked for
- Avoid hard numbers that drift, such as test totals
- A failure tells the reader in plain words and logs the real reason. Nothing fails silently
- Every screen in `scripts/checks/lib.mjs` must work, portrait and landscape, phones to ultrawide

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
- The HTML of a scene is complete without script, for readers in Still, crawlers and slow connections. Stylesheets never hide what a script should show, and only an element still below the screen may start hidden, from script (`isBelow`)
- GSAP with ScrollTrigger runs scroll scenes, Motion (`motion/mini`) answers input, and p5.js draws working models a visitor plays with through [sketch.ts](/projects/web/src/lib/motion/sketch.ts). Only acts and islands import them, so no page waits for them. A sketch always has text and real buttons beside it that say and do the same
- Pin with `position: sticky`, never with ScrollTrigger's pin. The room for a pinned scene comes from the stylesheet, under `html:not([data-still])`, a size query and `(scripting: enabled)`, so nothing shifts when its act starts
- Animate only `transform` and `opacity` while scrolling
- Heights in `svh` are divided by `--page-zoom` and capped (`--screen`), because wide screens zoom the page and crawlers render it in a window many thousand pixels tall. Measured boxes are divided by `zoomOf(element)`
- Still mode: Respect `html[data-still]` instead of `@media (prefers-reduced-motion)`, because `html[data-still]` already accounts for reduced motion when no choice is saved and a media query would overrule a visitor's saved choice. Still stops everything that moves, while a fade that only changes opacity in place may stay
- Shared scene styles live in `src/styles/scenes.css` and shared effects in `src/styles/immersion.css`

## Visual changes

Have two independent reviewers score fixed screens out of 10 and add the round to `scripts/checks/design-scores.json`. A reviewer's fall of more than 0.2 from the immediately preceding round fails the test when that reviewer appears in both rounds, so fix it rather than editing the log

Inspect the rendered screens directly as well. Measurements passed while a section's rail was missing from one mode, and only the pictures showed it
