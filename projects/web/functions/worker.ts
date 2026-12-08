import { onRequest, type Kv } from "./api/npm-downloads.ts"

interface Assets {
    fetch(request: Request): Promise<Response>
}

interface WorkerEnv {
    ASSETS: Assets
    NPM_DOWNLOADS?: Kv
}

interface ExecutionContext {
    waitUntil(promise: Promise<unknown>): void
}

const downloadsPath = "/api/npm-downloads"

export function handleWorkerRequest(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (pathname === downloadsPath) {
        return onRequest({
            request,
            env,
            waitUntil: (promise) => ctx.waitUntil(promise),
        })
    }
    return env.ASSETS.fetch(request)
}

export default {
    fetch: handleWorkerRequest,
}
