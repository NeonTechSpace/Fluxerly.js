/**
 * Processor time this thread has used so far, in milliseconds. A limit on synchronous work measures with it, so the test
 * pays for its own work and not for the time the runner gives other workers
 */
export function threadCpuMs(): number {
    const { user, system } = process.threadCpuUsage()
    return (user + system) / 1_000
}
