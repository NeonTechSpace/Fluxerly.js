// Typed access to the SDK permissions catalogue extracted into content/reference/permissions.json by scripts/docs/extract.mjs.
// Uses import.meta.glob so older release snapshots built by build-public.mjs without permissions.json still compile cleanly

export interface PermissionEntry {
    readonly name: string
    readonly label: string
    readonly bit: number
    readonly value: string
    readonly group: string
}

export interface PermissionPreset {
    readonly id: string
    readonly label: string
    readonly permissions: readonly string[]
}

export interface PermissionsData {
    readonly groups: readonly string[]
    readonly presets: readonly PermissionPreset[]
    readonly permissions: readonly PermissionEntry[]
}

const sources = import.meta.glob<string>("@content/reference/permissions.json", {
    query: "?raw",
    import: "default",
    eager: true,
})

let cached: PermissionsData | null | undefined

export function loadPermissionsData(): PermissionsData | null {
    if (cached !== undefined) return cached
    const raw = Object.values(sources)[0]
    cached = raw ? (JSON.parse(raw) as PermissionsData) : null
    return cached
}
