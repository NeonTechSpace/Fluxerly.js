/**
 * The slower request pace of one client after a 429 that did not identify its limit, such as one from a proxy that counts
 * requests for each address.
 * Such a limit names neither its size nor its window, so going on at the speed that met it only meets it again.
 * Invariant: Only a client that sent more than minimumPerMinute requests in the minute before the limit is slowed, and
 * never below that pace. Requests go on at firstShare of the refused speed, get faster by sharePerMinute each minute and
 * are free again at lastShare. Another such 429 starts over from the speed that met it, and limits Fluxer identifies
 * never slow the client.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */

const minuteMs = 60_000
/** A client this slow did not cause the limit by its speed, so it is not slowed and no client gets slower than this */
const minimumPerMinute = 60
const firstShare = 0.75
const sharePerMinute = 0.02
const lastShare = 1.5
/** Requests saved up while the client was idle go out at once, up to what this time allows, so a short burst does not wait */
const burstMs = 2_000

export class SlowerPace {
    /** Requests sent in each of the last 60 seconds, by second modulo 60 */
    readonly #sent = new Uint32Array(60)
    #second = 0
    /** Requests a minute that met the limit, or 0 while the client is not slowed */
    #refusedPerMinute = 0
    /** When requests went on after the pause, or undefined until a request shows that the limit has passed */
    #resumedAt: number | undefined
    /** When the next request is due. It may go out up to burstMs earlier */
    #due = 0

    /** A request left for Fluxer */
    sent(now: number) {
        this.#forgetOldSeconds(now)
        this.#sent[this.#second % 60]!++
    }

    /** A request took a slot, which makes the next one due later while the client is slowed */
    charge(now: number) {
        const perMinute = this.#resumedAt === undefined ? undefined : this.perMinute(now)
        if (perMinute !== undefined) this.#due = Math.max(now, this.#due) + minuteMs / perMinute
    }

    /** A 429 without an identified limit arrived while requests were going out */
    refused(now: number) {
        this.#forgetOldSeconds(now)
        const perMinute = this.#sent.reduce((sum, count) => sum + count, 0)
        if (perMinute > minimumPerMinute) this.#refusedPerMinute = perMinute
        this.#resumedAt = undefined
    }

    /** The limit has passed, so requests go on, one by one at first */
    resumed(now: number) {
        this.#resumedAt = now
        this.#due = now + burstMs
    }

    /** Most requests a minute now, or undefined while the client is not slowed */
    perMinute(now: number): number | undefined {
        if (this.#refusedPerMinute === 0) return undefined
        const minutes = this.#resumedAt === undefined ? 0 : Math.max(0, now - this.#resumedAt) / minuteMs
        const share = firstShare + sharePerMinute * minutes
        if (share >= lastShare) {
            this.#refusedPerMinute = 0
            return undefined
        }
        return Math.max(minimumPerMinute, this.#refusedPerMinute * share)
    }

    /** Logical time from which the next request may go out. 0 when nothing holds it, also during the pause itself */
    until(now: number): number {
        return this.#resumedAt === undefined || this.perMinute(now) === undefined ? 0 : this.#due - burstMs
    }

    #forgetOldSeconds(now: number) {
        const second = Math.max(this.#second, Math.floor(now / 1_000))
        if (second - this.#second >= 60) this.#sent.fill(0)
        else for (let old = this.#second + 1; old <= second; old++) this.#sent[old % 60] = 0
        this.#second = second
    }
}
