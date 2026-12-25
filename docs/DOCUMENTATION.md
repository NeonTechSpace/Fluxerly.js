# Documentation maintenance

This guide covers the website, SDK documentation authoring, local checks, published versions and deployment. The Astro site in `projects/web/` combines handwritten guides with a generated public API reference. Its design rules, checks and the fixed screens they cover are in [its AGENTS.md](/projects/web/AGENTS.md)

## Where to edit

Apply [documentation placement](/docs/DOCUMENTATION.md#documentation-placement) before adding prose

- Edit caller-visible member behavior in public SDK source comments
- Edit handwritten guides in `projects/web/content/guides/`. The [meta.json](/projects/web/content/guides/meta.json) file owns sidebar groups and order, while each guide's Markdown front matter owns `title` (page heading), short `navTitle` (sidebar label), `description` (for search results and link previews, the page doesn't show it) and optional `search` keywords. Docs search reads `navTitle` and `search` words alongside `title`, so `search` needs no copy of `navTitle`
- Edit the site under `projects/web/src/`, with shared values at the top of `src/styles/global.css`
- Author release fragments through Changesets, which owns the SDK changelog that the site renders at `/docs/changelog/`
- Edit the generated error and log codes page through its entries in `projects/sdk/src/internal/code-catalogue.ts`. Logging an uncatalogued code fails the SDK type check
- Keep setup, verification and release operations in repository Markdown

### Adding a guide

1. Create `projects/web/content/guides/<slug>.md` with front matter (`title`, short `navTitle`, `description` and optional `search` keywords). The description is for search results, link previews and file lists. The page doesn't show it, so its first paragraph starts with what the reader needs
2. Add `<slug>` to its group in [meta.json](/projects/web/content/guides/meta.json), and add it to `GuideSlug` in [links.ts](/projects/web/src/lib/links.ts) when Astro pages link to it through `guide()`
3. Run `pnpm --filter fluxerly-docs check:ui --changed` from [projects/](/projects/) to verify rendering, search and links

### Adding a feature page

1. Create `projects/web/src/pages/<slug>.astro` and place any companion code snippets in `projects/web/src/components/features/snippets/`
2. Register the page in `featurePages` inside [links.ts](/projects/web/src/lib/links.ts) for the Discover menu, sitemap and newest-version `llms.txt`
3. Add a task visitors can try in `projects/web/src/components/features/demos/<slug>.ts` and register it in the [demo list](/projects/web/src/components/features/demos/index.ts). The [interactive example](/projects/web/src/components/features/FeatureDemo.astro) renders every outcome at build time. Test the decisions against the SDK or the linked example
4. Open the page with [Opening.astro](/projects/web/src/components/features/Opening.astro), teach with [Step.astro](/projects/web/src/components/features/Step.astro), whose code stays in view while its step is read, and give the page its light, its cue and its next chapter in [chapters.ts](/projects/web/src/components/features/chapters.ts). A model a visitor plays with is plain HTML in `stages/` that an act in `src/acts/` moves, see [Motion](/projects/web/AGENTS.md#motion)
5. Run `pnpm --filter fluxerly-docs check:ui --changed`. The browser checks exercise the choices at phone and desktop sizes

Introduce the SDK with a bot that responds to a message. Show client creation, one handler and connection before configuration, error handling and shutdown. Put advanced overview notes in JSDoc `@remarks`, not in place of precise member behavior

Lead with the reader's next task and explain unfamiliar concepts before use. Keep conditions beside consequences, and place necessary warnings before optional detail

## What is generated

Running `pnpm --filter fluxerly-docs generate` invokes [generate.mjs](/projects/web/scripts/docs/generate.mjs) after the SDK is built. It writes these ignored files under `projects/web/content/`:

| File | Source |
| --- | --- |
| `reference/model.json`, `codes.json`, `links.json` and `permissions.json` | TypeDoc and [extract.mjs](/projects/web/scripts/docs/extract.mjs) read the SDK's emitted declarations, code catalogue and permission bits. A gap in a member's comment, an unexported type or a `Permissions` key missing from `permissionGroupMap` fails extraction closed, so fix those in SDK source or `extract.mjs`. The only exception is private Fluxer schema types inside the generated REST route and gateway payload modules, whose entries link Fluxer's docs instead |
| `reference/endpoints.json` | The [endpoints.mjs](/projects/web/scripts/docs/endpoints.mjs) script matches SDK routes against Fluxer's OpenAPI document at the commit pinned in [manifest.json](/projects/release/upstream/manifest.json) and links each route to `docs.fluxer.com`. The docs sidebar and overview show the pinned Fluxer commit from this map |
| `examples/` | A copy of `projects/sdk/examples/`, shown by the `{{starter:file}}` and `{{example:folder/file}}` markers in guides |
| `changelog.md` | A copy of `projects/sdk/CHANGELOG.md`. A nightly's snapshot adds its pending notes at the top |

Upstream endpoint docs and generation caches avoid repeated downloads and redundant local rebuilds:

- **Upstream SHA-256 cache:** The [endpoints.mjs](/projects/web/scripts/docs/endpoints.mjs) script reads pinned OpenAPI and `endpointDocs` files from `raw.githubusercontent.com` (never from a Fluxer host) through [fluxer-source.mjs](/projects/web/scripts/docs/fluxer-source.mjs) and [upstream-cache.js](/projects/release/upstream-cache.js), keeping verified copies by SHA-256 in `projects/release/.cache/upstream/sha256/` (seeding from any verified legacy `projects/web/.cache/fluxer/` copy on read)
- **Upstream cache invalidation and CI:** Any cached file whose digest mismatches `manifest.json` is re-downloaded. CI's Check workflow saves `projects/release/.cache/upstream`, while the release, website and screen workflows only restore it
- **Generation stamp cache:** Outside CI, [generate.mjs](/projects/web/scripts/docs/generate.mjs) hashes all SDK, script and manifest inputs into `projects/web/node_modules/.cache/docs-generate/stamp.json` and skips regeneration when every expected output is already present and current. Set `FLUXERLY_CLEAN_CACHE=1` (or `FLUXERLY_CLEAN_BUILD=1`) to force a full regeneration

Guide Markdown markers and code fences are expanded by [remark-guides.mjs](/projects/web/scripts/docs/remark-guides.mjs):

- **Command chips and invite builder:** Use a fenced `command` block, `{{installation}}` or `{{init}}` for package-manager command chips (npm, pnpm and Bun), and `{{invite-builder}}` for the interactive permission-based invite builder (which renders plain link and `fluxerly invite` instructions in Markdown exports)
- **Playground links:** Add `playground`, `playground=default` or `playground=effect` metadata to a code fence to render an "Open in Playground" link encoded as a compressed `#s=z.<base64url>` share token for `/playground/`
- **Example languages:** Author default API examples in TypeScript. The build derives JavaScript, and Effect examples remain TypeScript-only

### Browser Playground

The [playgroundRuntime](/projects/web/scripts/playground-runtime.mjs) Astro integration runs during `astro build` and `astro dev` to bundle the real `@neontechspace/fluxerly` SDK, `createTestBot` and Sucrase with esbuild into one self-contained browser runtime for the isolated `/playground/` iframe, with no external CDNs or server functions. Alongside it, [playground-ts-assets.mjs](/projects/web/scripts/playground-ts-assets.mjs) builds the static TypeScript 6 Language Service Web Worker and two-tier virtual `.d.ts` bundles for the CodeMirror 6 editor

Each channel ships one content-hashed runtime script. Cloudflare negotiates compression with the browser. The browser allows 20 seconds for the request where timeout signals are supported, and Reset can retry a failed load. The guide remains readable if the runtime cannot start

The build checks decoded runtime bytes and the sitemap tests check HTML bytes against a 2 MB per-resource budget. For download comparisons, measure the same deployed route before and after with the same browser, accepted encodings and cache state. Record the response encoding, transferred body bytes and decoded size separately. Check a repeat visit for cache reuse

The site's art in `projects/web/public/art/` is cut by `pnpm --filter fluxerly-docs prepare:art` from the originals in [art-source](/projects/web/art-source/), which keeps only the files that [prepare-art.mjs](/projects/web/scripts/prepare-art.mjs) reads. The built site does not include them

### Machine-readable endpoints for AI tools

Each guide page provides a Copy as Markdown button, and AI tools read `/llms.txt`, `/SKILL.md` and plain Markdown routes directly without HTML `rel="alternate"` crawl links (all AI text endpoints serve `X-Robots-Tag: noindex, nofollow`). Every served version exposes these endpoints under its docs base (such as `/docs/` or `/docs/nightly/`), generated by [ai-docs.ts](/projects/web/src/lib/ai-docs.ts):

| Endpoint | Contents |
| --- | --- |
| `<guide>.md` | Plain Markdown rendering of one guide with markers expanded |
| `codes.md` | Every SDK error code, operation reason and log record code |
| `api/endpoints.md` | Every bot HTTP route mapped to its Fluxerly method or raw fallback |
| `api/tasks.md` | Every client method grouped by task for both APIs |
| `api/tasks-js.md` | Client methods grouped by task for JavaScript and TypeScript |
| `api/tasks-effect.md` | Client methods grouped by task for the Effect API |
| `llms.txt` | Versioned index of guides, reference endpoints and other versions |
| `llms-full.txt` | Every guide in one Markdown document |
| `llms-reference.txt` | Condensed API reference covering every export and member |

The site root also serves `/llms.txt`, `/llms-full.txt` and `/SKILL.md` for the newest version

## Documentation placement

Before adding or expanding documentation, choose its owner:

| Content | Owner |
| --- | --- |
| Member signatures, defaults and caller-visible behavior | Public source comments, preserved in declarations for the website reference |
| User guides, tutorials, examples and design explanations for SDK users | Documentation website |
| Introduction, contributor setup, navigation, testing procedures and release policy | Repository Markdown |
| Instructions for agents consuming the installed package | [Agent guide](/projects/sdk/agents/AGENTS.md), discovered through the package README, and canonical skill [SKILL.md](/projects/sdk/agents/SKILL.md), synced to [skills/fluxerly/SKILL.md](/skills/fluxerly/SKILL.md) with [sync-agent-docs.mjs](/projects/scripts/sync-agent-docs.mjs) and served at `/SKILL.md` through [ai-docs.ts](/projects/web/src/lib/ai-docs.ts) |
| Cross-component ownership, invariants and coordination that maintainers need beyond documented public members | Concise repository implementation contracts |

Keep member behavior in source comments and handwritten guides in website source.
Link to the relevant source comments, website pages or tests instead of repeating API reference, defaults, feature inventories or test assertions.
Update repository docs only when the milestone changes a maintainer-facing rule, boundary, navigation or procedure

Before completing a documentation change, inspect each added or expanded passage against this table.
Retain repository prose only when its maintainer purpose is clear and an existing source does not already serve that purpose.
For live checks, the [live check guide](/projects/sdk/tests/live/README.md) retains commands, prerequisites, outside effects and shared recovery instructions, while test implementations own detailed assertions.
During read-only review, report misplaced or duplicated content rather than moving or deleting it

## Public API documentation completion gate

Apply [documentation placement](/docs/DOCUMENTATION.md#documentation-placement) to accompanying prose

For implementation or review of SDK public API changes, complete these steps before reporting completion:

1. Inventory the affected public exports and members in every public entry point, the testing entry points included.
   Cover shared types and behavior changes with unchanged signatures
2. During implementation, write or update their source comments alongside the code.
   Explain applicable inputs, defaults, units, completion, readiness, ownership, cancellation, expected failures, defects and observable side effects.
   Describe caller-relevant behavior rather than restating the member name or type.
   During read-only review, report missing or inaccurate comments as findings rather than editing them
3. Compare those comments with the implementation and behavioral tests.
   Check the default and native execution differences explicitly.
   Include a concise review identifying the affected members, evidence and unresolved documentation gaps in the completion report
4. Run the [aggregate development check](/docs/REPOSITORY.md#development-checks).
   Verify that each affected member's authored comments survive in the emitted and packed declarations.
   Typecheck affected runnable examples against the public package exports, rather than a separately maintained copy
5. Report the documentation review and verification results with the implementation result.
   Unresolved gaps or skipped required checks mean the affected work is not complete

Apply this gate to both development and release reference generation.
Repository prose does not substitute for public source comments

Comment-presence checks, successful compilation and declaration preservation cannot establish documentation accuracy.
Review the described behavior against the code and tests even when automated checks pass

This gate grants no implementation authority during a read-only review, and no website, dependency, publication or VCS authority

## Local checks

Use Node.js from [the shared pin](/projects/.node-version), install the locked workspace, and run from [projects/](/projects/). Before starting a server, inspect occupied ports and existing processes, and stop only processes started for the current check

```sh
pnpm install --frozen-lockfile
pnpm docs:dev
```

The `docs:dev` script builds the SDK, generates the content and starts Astro. The `docs:dev:skip-build` script reuses the existing SDK build

For fast docs iteration from [projects/](/projects/), run `pnpm check:docs-gate` (SDK build, public-client contract, `web generate`, Markdown link checks, agent-docs sync and em-dash scans) or `pnpm check:web:fast` (`web generate`, Astro types and website tests). For full non-interactive validation, run `pnpm check`. The aggregate check includes contribution tooling, the SDK, release tooling and the website's lint, build, types, tests and search ranking, each step starting as soon as the steps it reads from pass

For rendered checks, install Chromium with `pnpm --filter fluxerly-docs exec playwright install chromium`, then build:

| Command | What it does |
| --- | --- |
| `pnpm --filter fluxerly-docs test:browser` | Sweeps the built site across every screen in `scripts/checks/lib.mjs`, in the way a reader uses it. Its parts run side by side across a browser pool. Passing `--changed` runs only the parts and pages the changed files can reach, as [changed.mjs](/projects/web/scripts/checks/changed.mjs) works them out |
| `pnpm --filter fluxerly-docs test:versions` | Builds the public site from fixture versions and checks each version's pages, links, search, redirects and search engine rules. Fixture versions are test data, not releases |
| `pnpm --filter fluxerly-docs check:ui` | Builds the site first, then runs the Astro type check, the website's TypeScript and JavaScript tests through `pnpm test` and the browser sweep side by side. Lint, search ranking (`test:search`) and version checks run separately. Accepts `--changed` (stops at once when nothing on the website changed and otherwise limits the sweep to affected parts and pages), `--skip-build` (reuses existing `dist/`), `--skip-tests` (omits `pnpm test`), `--only=<parts>` (comma-separated sweep checks) and `--quick` |

See [the public API documentation gate](/docs/DOCUMENTATION.md#public-api-documentation-completion-gate) when SDK behavior changes

## Published versions

A local build shows the working tree. The public site is built only from published versions, each from the snapshot made for it

Snapshot creation ([snapshot.js](/projects/web/scripts/snapshot.js)) requires a prepared release version and a clean reviewed source checkout. A nightly snapshot receives its planned version through `--nightly VERSION`. The snapshot holds the guides, reference, endpoint map, examples and changelog, with the exact version and source commit. Release preparation binds it to the immutable package candidate as `docs.json`, and publication requires the [registry contract and external setup](/docs/RELEASING.md#registry-publication-contract)

Release import ([fetch-releases.js](/projects/web/scripts/fetch-releases.js)) uses authenticated `gh` reads:

- **Selection and verification:** Selects every Stable release and the newest published nightly, checking each `docs.json` against its digest, size, tag and source commit. Snapshots written for an earlier version of the site are skipped (so that release has no pages here), and a public build needs at least one current snapshot
- **Output and digest cache:** Imports go to ignored `projects/web/released/` (which must start empty), while each asset is cached by digest in ignored `projects/web/.cache/releases/` and reused only when it matches the digest and size in fresh release metadata so each asset downloads once
- **CI cache warming and retention:** With `--cache-only`, it fills the cache without writing `released/`. CI's Check workflow runs this on each push to `main` and saves the cache, which the Website workflow only restores. Retain every immutable `docs.json` asset

The [build-public.mjs](/projects/web/scripts/docs/build-public.mjs) script builds the site:

| Address | Serves |
| --- | --- |
| `/docs/` | The newest version, Stable when available. The [index policy](/projects/web/src/lib/index-policy.mjs) selects the guides and API pages for search and the sitemap |
| `/docs/nightly/` | The newest published nightly when it is strictly newer than Stable. Its pages install that exact version, and they carry `noindex`. When Stable is newer than or equal to nightly, `/docs/nightly/` and `/docs/nightly/*` 302 redirect to `/docs/` |
| `/docs/<version>/` | Each older Stable release, with `noindex` |
| `/docs/latest/` and the newest version's own address | A 302 redirect to `/docs/`, keeping the rest of the path, from a static `_redirects` file |

- **Moved pages:** The [public build](/projects/web/scripts/docs/build-public.mjs) permanently redirects missing unversioned `channels-and-threads/` API pages to their built `channels/` equivalents. Archived versions keep their own pages. Numbered nightly addresses and retired release channels return 404
- **Version menu:** The sidebar's version menu lists Stable, Nightly and any older Stable releases, keeping the same page when the destination has it and otherwise opening that version's overview. When a live nightly is strictly newer than Stable, Stable shows a "Newer Nightly" pill and Nightly shows a "Newer" pill. When Stable already includes the latest changes, Nightly stays visible as a disabled row ("Matches Stable") rather than linking to a stale build
- **Deprecated versions:** A version npm marks as deprecated says so in the menu and atop its own pages with npm's message. The public build reads npm's registry on every run, so deprecating a version needs only a new deploy, and a build that can't read the registry fails

## Deployment

The [Website](/.github/workflows/website.yml) workflow deploys the public site from `main`:

- **Trigger and build:** Started on `main` by Release publish after the GitHub release is announced (in its own run), or run by hand. It always checks out `main`, imports the published versions' snapshots and runs `check:public`
- **Separate full screen sweep:** The full screen check (`test:browser` on every screen) runs in [Screens](/.github/workflows/screens.yml) after each push to `main` that changes what the website builds from, so a deploy never waits for it
- **Exact-source Check gate:** Before upload, [checked-source.js](/projects/web/scripts/checked-source.js) requires the `check` job of the main-push [Check workflow](/.github/workflows/ci.yml) run for that exact checkout, waiting up to twenty minutes and rejecting failed, cancelled, missing or mismatched evidence

<!-- cspell:words indexnow -->
The [deploy.js](/projects/web/scripts/deploy.js) script uploads and verifies the Cloudflare Workers Static Assets deployment:

- **Pre-upload checks and upload:** Validates the Workers subdomain, custom-domain ownership, source marker, sitemap, redirects and 404 page, then uploads `dist/` and [worker.ts](/projects/web/functions/worker.ts) with Wrangler from `projects/web` using [wrangler.jsonc](/projects/web/wrangler.jsonc)
- **Post-upload verification:** Confirms the uploaded Worker serves all traffic on the custom domain. Both the exact version preview and the public site must serve the source marker, the `/docs/latest/` redirect, the download counter and the docs landing page. Only the public site must allow indexing. A Cloudflare challenge on one public resource triggers a warning without skipping the other checks. A plain access denial fails verification
- **Public search checks:** [The public page checks](/projects/web/scripts/public-readback.js) compare the sitemap and search crawler rules with the checked build. Every sitemap page must return HTML directly, allow indexing and link to itself as canonical. Article modification dates must agree with the sitemap
- **Page dates:** [The sitemap](/projects/web/scripts/sitemap.mjs) uses the released snapshot for guides and generated reference pages. The docs overview, API overview, endpoints and tasks also track their own website copy. Features track each slug’s page, snippets, demo, title and search metadata separately. Update the source mapping when moving content. Missing history omits dates. A source commit cannot establish the date of first publication
- **After publication:** For a page still missing from search, compare its last crawl with the live release, check the selected canonical and inspect the live URL in Search Console. Check the sitemap report separately for fetch or parsing errors. A [request for a new crawl](https://developers.google.com/search/docs/crawling-indexing/ask-google-to-recrawl) does not guarantee inclusion. Compare the next crawl with the previous one before repeating a request
- **IndexNow and recovery:** After verification, the Website workflow runs `node scripts/indexnow.mjs` ([indexnow.mjs](/projects/web/scripts/indexnow.mjs)) to compare the published sitemap pages with the last acknowledged `indexnow-pages` artifact. The first run submits the full sitemap. Later runs report new, changed and removed URLs, including changes whose source dates predate the release. A failed notification preserves the previous snapshot and does not fail the site deployment. Never rerun an upload after an uncertain result, reconcile it in Cloudflare first, because a failed step doesn't prove that nothing was uploaded

Set these in GitHub Settings, Environments, `website`:

| Setting | Store as | Required value |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Environment variable | The account's 32-character lowercase hexadecimal ID |
| `CLOUDFLARE_WORKER` | Environment variable | The Cloudflare Worker name (for example `fluxerly`) |
| `CLOUDFLARE_KV_NPM_DOWNLOADS_ID` | Environment variable | The 32-character lowercase hexadecimal ID of the `NPM_DOWNLOADS` Workers KV namespace |
| `CLOUDFLARE_API_TOKEN` | Environment secret | A token with Account `Workers Scripts: Edit`, `Workers KV Storage: Edit`, `Account Settings: Read`, and Zone `Workers Routes: Edit` plus `Zone: Read` for `neontechspace.com` |

The homepage's download chart renders its first paint from the snapshot the Website workflow fetches with `pnpm --filter fluxerly-docs downloads:fetch` before each deploy, then reads live daily counts from the Worker handler [npm-downloads.ts](/projects/web/functions/api/npm-downloads.ts) routed through [worker.ts](/projects/web/functions/worker.ts) at `/api/npm-downloads`. That handler serves the newer of the build snapshot and the shared `NPM_DOWNLOADS` KV copy behind Cloudflare's edge cache, refreshing once a day after 02:00 Europe/Berlin in the background so visitors do not wait on npm. Without the `NPM_DOWNLOADS` binding, the handler still serves from the build snapshot and each Cloudflare location's edge cache, asking npm independently once a day
