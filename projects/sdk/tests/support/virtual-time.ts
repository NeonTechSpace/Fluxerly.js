/** Repeatable random numbers and a clock of its own for model tests, so a slow machine cannot change what they do */

/** Repeatable random numbers from 0 up to 1 */
export function seededRandom(seed: number): () => number {
    let state = seed | 0
    return () => {
        state = (state + 0x6d2b79f5) | 0
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
    }
}

/** Runs scheduled steps in time order and lets every promise settle between two of them */
export class VirtualTime {
    now = 0
    #order = 0
    #steps: { readonly at: number; readonly order: number; readonly run: () => void }[] = []

    at(time: number, run: () => void) {
        this.#steps.push({ at: Math.max(time, this.now), order: this.#order++, run })
    }
    sleep(duration: number) {
        return new Promise<void>((resolve) => this.at(this.now + duration, resolve))
    }
    async finish() {
        // Work that already started may not have scheduled its first step yet
        await new Promise((resolve) => setImmediate(resolve))
        while (this.#steps.length > 0) {
            this.#steps.sort((a, b) => a.at - b.at || a.order - b.order)
            const step = this.#steps.shift()!
            this.now = step.at
            step.run()
            await new Promise((resolve) => setImmediate(resolve))
        }
    }
}
