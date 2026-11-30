export interface WebSkillRenderOptions {
    readonly about: string
    readonly site: string
    readonly base: string
    readonly packageSpec: string
}

export interface SyncAgentDocsOptions {
    readonly check?: boolean
}

export interface SyncAgentDocsResult {
    readonly ok: boolean
    readonly status: "current" | "updated" | "drifted"
}

export const canonicalSkillPath: string
export const repoSkillPath: string

export function readCanonicalSkill(): string
export function renderRepoSkill(canonical: string): string
export function renderWebSkill(canonical: string, options: WebSkillRenderOptions): string
export function syncAgentDocs(options?: SyncAgentDocsOptions): SyncAgentDocsResult
