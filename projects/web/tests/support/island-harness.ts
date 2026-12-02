// Shared Node test harness for React islands: cached esbuild CJS bundling, VM loading, fake React hooks and JSX tree walkers
import { createRequire } from "node:module"
import vm from "node:vm"
import { build } from "esbuild"

export interface IslandElement {
    readonly type?: unknown
    readonly props?: Record<string, unknown>
    readonly ref?: { current: unknown } | ((node: unknown) => void)
}

export interface BundleIslandOptions {
    readonly external?: readonly string[]
    readonly define?: Readonly<Record<string, string>>
}

export interface LoadIslandOptions {
    readonly resolveFrom?: string
    readonly mocks?: Readonly<Record<string, unknown>>
    readonly globals?: Readonly<Record<string, unknown>>
}

export interface ReactHooksHarnessOptions {
    readonly id?: string
    readonly runEffects?: boolean
    readonly transformInitialState?: (value: unknown, index: number) => unknown
}

export interface ReactHooksHarness {
    readonly react: Record<string, unknown>
    render<T>(component: () => T, afterRender?: (tree: T) => void): T
    settle<T>(component: () => T, afterRender?: (tree: T) => void, maxPasses?: number): Promise<T>
    unmount(): void
}

export const phosphorStub: Record<string, () => null> = new Proxy({}, { get: () => () => null })

const bundleCache = new Map<string, Promise<string>>()

export function bundleIslandCjs(entryPath: string, options: BundleIslandOptions = {}): Promise<string> {
    const external = options.external ? [...options.external] : undefined
    const define = options.define ? { ...options.define } : { "import.meta.env": "{}" }
    const cacheKey = JSON.stringify({ entryPath, external, define })
    let cached = bundleCache.get(cacheKey)
    if (!cached) {
        cached = build({
            entryPoints: [entryPath],
            bundle: true,
            format: "cjs",
            platform: "node",
            packages: "external",
            ...(external ? { external } : {}),
            jsx: "automatic",
            define,
            loader: { ".css": "empty" },
            write: false,
        }).then((result) => result.outputFiles[0]!.text)
        bundleCache.set(cacheKey, cached)
    }
    return cached
}

export function loadIslandModule<T = Record<string, unknown>>(cjsSource: string, options: LoadIslandOptions = {}): T {
    const localRequire = createRequire(options.resolveFrom ?? import.meta.url)
    const mocks = options.mocks ?? {}
    const moduleRequire = (id: string) => {
        if (Object.hasOwn(mocks, id)) return mocks[id]
        if (id === "@phosphor-icons/react" || id.startsWith("@phosphor-icons/react/")) return phosphorStub
        return localRequire(id)
    }
    const mod: { exports: Record<string, unknown> } = { exports: {} }
    vm.runInNewContext(cjsSource, {
        require: moduleRequire,
        exports: mod.exports,
        module: mod,
        URL,
        URLSearchParams,
        ...options.globals,
    })
    return mod.exports as unknown as T
}

function depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
    return !prev || !next || prev.length !== next.length || next.some((item, idx) => !Object.is(item, prev[idx]))
}

export function createReactHooksHarness(options: ReactHooksHarnessOptions = {}): ReactHooksHarness {
    const id = options.id ?? "island-test"
    const runEffects = options.runEffects ?? true
    const transformInitialState = options.transformInitialState

    const states: unknown[] = []
    const refs: { current: unknown }[] = []
    const memos: { value: unknown; deps?: readonly unknown[] }[] = []
    const effects: { deps?: readonly unknown[]; cleanup?: () => void }[] = []
    let pendingEffects: { index: number; fn: () => void | (() => void); deps?: readonly unknown[] }[] = []
    let stateCursor = 0
    let refCursor = 0
    let memoCursor = 0
    let effectCursor = 0
    let dirty = false

    const react: Record<string, unknown> = {
        Fragment: Symbol.for("react.fragment"),
        memo: <T>(component: T) => component,
        useId: () => id,
        useState: <T>(initial: T | (() => T)) => {
            const index = stateCursor++
            if (!(index in states)) {
                const raw = typeof initial === "function" ? (initial as () => T)() : initial
                states[index] = transformInitialState ? transformInitialState(raw, index) : raw
            }
            const setState = (next: T | ((prev: T) => T)) => {
                const value = typeof next === "function" ? (next as (prev: T) => T)(states[index] as T) : next
                if (!Object.is(states[index], value)) {
                    states[index] = value
                    dirty = true
                }
            }
            return [states[index] as T, setState] as const
        },
        useRef: <T>(initial: T) => {
            const index = refCursor++
            if (!(index in refs)) refs[index] = { current: initial }
            return refs[index]!
        },
        useMemo: <T>(factory: () => T, deps?: readonly unknown[]) => {
            const index = memoCursor++
            const prev = memos[index]
            if (!prev || depsChanged(prev.deps, deps)) {
                memos[index] = { value: factory(), deps }
            }
            return memos[index]!.value as T
        },
        useCallback: <T>(fn: T, deps?: readonly unknown[]) => {
            const index = memoCursor++
            const prev = memos[index]
            if (!prev || depsChanged(prev.deps, deps)) {
                memos[index] = { value: fn, deps }
            }
            return memos[index]!.value as T
        },
        useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
            if (!runEffects) return
            const index = effectCursor++
            const prev = effects[index]
            if (!prev || depsChanged(prev.deps, deps)) {
                pendingEffects.push({ index, fn, deps })
            }
        },
    }

    const render = <T>(component: () => T, afterRender?: (tree: T) => void): T => {
        stateCursor = 0
        refCursor = 0
        memoCursor = 0
        effectCursor = 0
        pendingEffects = []
        dirty = false
        const tree = component()
        afterRender?.(tree)
        const batch = pendingEffects
        pendingEffects = []
        for (const item of batch) {
            effects[item.index]?.cleanup?.()
            const cleanup = item.fn()
            effects[item.index] = {
                deps: item.deps,
                cleanup: typeof cleanup === "function" ? cleanup : undefined,
            }
        }
        return tree
    }

    const settle = async <T>(component: () => T, afterRender?: (tree: T) => void, maxPasses = 12): Promise<T> => {
        let tree!: T
        for (let pass = 0; pass < maxPasses; pass += 1) {
            tree = render(component, afterRender)
            await new Promise((resolve) => setTimeout(resolve, 0))
            if (!dirty) break
        }
        return tree
    }

    const unmount = () => {
        for (const effect of effects) effect?.cleanup?.()
    }

    return { react, render, settle, unmount }
}

export function findElement(node: unknown, predicate: (el: IslandElement) => boolean): IslandElement | undefined {
    if (!node || typeof node !== "object") return undefined
    if (Array.isArray(node)) {
        for (const item of node) {
            const found = findElement(item, predicate)
            if (found) return found
        }
        return undefined
    }
    const el = node as IslandElement
    if (predicate(el)) return el
    return findElement(el.props?.children, predicate)
}

export function findElements(
    node: unknown,
    predicate: (el: IslandElement) => boolean,
    out: IslandElement[] = [],
): IslandElement[] {
    if (!node || typeof node !== "object") return out
    if (Array.isArray(node)) {
        for (const item of node) findElements(item, predicate, out)
        return out
    }
    const el = node as IslandElement
    if (predicate(el)) out.push(el)
    return findElements(el.props?.children, predicate, out)
}
