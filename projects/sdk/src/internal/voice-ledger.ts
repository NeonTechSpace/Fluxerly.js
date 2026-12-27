/**
 * The voice joins of one shard and Fluxer's answers to them.
 * A grant (VOICE_SERVER_UPDATE) and a queued notice (VOICE_JOIN_QUEUED) name their channel. An opcode 12 refusal names
 * nothing, so it can belong to any join sent before it. The ledger therefore keeps joins and answers side by side and
 * concludes that a join was answered only when the answers do not fit the other joins without it.
 * Invariant: Every kept answer fits a join of its own. Joins and answers leave together once a stretch of them is
 * complete, a join leaves alone when Fluxer no longer answers it, and all leave with the gateway session. Each event is
 * counted once however many listeners report it.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { VoiceJoinQueued } from "#sdk/stages"
import type { VoiceServerUpdate } from "#sdk/voice"

/** How long a join can stay unanswered. Fluxer refuses some joins without a frame, such as one to an unknown channel
 * (reports_rejection in fluxer_gateway/src/fluxer_gateway/voice/engine.gleam at 6aa78b49), and keeps a pending join for
 * 30 seconds (connection_pending_ttl_ms in config/settings.gleam)
 */
export const openVoiceJoinMs = 30_000
/** Most joins one shard keeps, above what the gateway command budget lets it send within openVoiceJoinMs */
const maxJoins = 1_000

interface VoiceChannel {
    readonly guildId: string | null
    readonly channelId: string
}

/** One sent join */
export interface VoiceJoin extends VoiceChannel {
    readonly sentAt: number
    /** Position among the joins and answers of this shard */
    readonly order: number
    /**
     * Tells the joinVoiceAndWait call that waits for this join that Fluxer answered it: With its grant or queued notice,
     * or with the code of its refusal. Absent for voice.join and voice.updateState and once the call ended
     */
    settled: ((answer: VoiceServerUpdate | VoiceJoinQueued | string) => void) | undefined
    /** Whether the next grant for the channel belongs to this ended call rather than to a repeated join */
    owedGrant: boolean
}

interface NamedAnswer {
    readonly order: number
    readonly event: VoiceServerUpdate | VoiceJoinQueued
}

interface Refusal {
    readonly order: number
    readonly code: string
}

export class VoiceLedger {
    /** Joins in the order they were sent */
    #joins: VoiceJoin[] = []
    /** Grants and queued notices in the order they arrived */
    #named: NamedAnswer[] = []
    /** Refusals in the order they arrived */
    #refusals: Refusal[] = []
    #order = 0
    /** Whether each counted grant was owed to an ended call */
    readonly #counted = new WeakMap<object, boolean>()

    get empty(): boolean {
        return this.#joins.length === 0
    }

    clear(): void {
        this.#joins = []
        this.#named = []
        this.#refusals = []
    }

    /** Note a join whose opcode 4 just left */
    add(join: VoiceChannel & Pick<VoiceJoin, "sentAt" | "settled">): VoiceJoin {
        if (this.#joins.length >= maxJoins) this.#keep(this.#joins.slice(1))
        const added = { ...join, order: ++this.#order, owedGrant: false }
        this.#joins.push(added)
        return added
    }

    /**
     * End the wait of one call. An unanswered call is owed the next grant for its channel. A call that ended with an
     * answer that was probably its own is not, and neither are its earlier calls to the channel
     */
    end(join: VoiceJoin, owedGrant: boolean): void {
        join.settled = undefined
        join.owedGrant = owedGrant
        if (owedGrant) return
        for (const earlier of this.#joins) if (sameChannel(earlier, join)) earlier.owedGrant = false
    }

    /** Forget joins that Fluxer no longer answers, which can settle a waiting call */
    expire(now: number): void {
        const fresh = this.#joins.filter((join) => now - join.sentAt < openVoiceJoinMs)
        if (fresh.length === this.#joins.length) return
        // A waiting call can outlast that time in a stage line. It stays while a refusal may be its own, or alone
        const joins = this.#joins.filter(
            (join) =>
                now - join.sentAt < openVoiceJoinMs ||
                (join.settled !== undefined &&
                    (fresh.length === 0 || this.#refusals.some((refusal) => refusal.order > join.order))),
        )
        if (joins.length !== this.#joins.length) this.#keep(joins)
    }

    /** When the next join expires */
    nextExpiry(now: number): number | undefined {
        const times = this.#joins.map((join) => join.sentAt + openVoiceJoinMs).filter((time) => time > now)
        return times.length === 0 ? undefined : Math.min(...times)
    }

    /** Count a grant or queued notice. Returns whether a grant was owed to an ended call to the same channel */
    answer(event: VoiceServerUpdate | VoiceJoinQueued): boolean {
        const counted = this.#counted.get(event)
        if (counted !== undefined) return counted
        this.#named.push({ order: ++this.#order, event })
        // A move by a moderator sends a grant that answers no join
        if (this.#match(this.#joins).unfit.size > 0) this.#named.pop()
        const ended = isGrant(event)
            ? this.#joins.find((join) => join.owedGrant && sameChannel(join, event))
            : undefined
        if (ended !== undefined) ended.owedGrant = false
        this.#counted.set(event, ended !== undefined)
        this.#settle()
        return ended !== undefined
    }

    /** Count an opcode 12 refusal */
    refuse(event: object, code: string): void {
        if (this.#counted.has(event)) return
        this.#counted.set(event, false)
        this.#refusals.push({ order: ++this.#order, code })
        if (this.#match(this.#joins).unfit.size > 0) this.#refusals.pop()
        this.#settle()
    }

    /** The code of the refusal that this join may have got, preferring the one that Fluxer sent if it answered in order */
    possibleRefusal(join: VoiceJoin): string | undefined {
        return (
            this.#match(this.#joins).refused.get(join) ??
            this.#refusals.findLast((refusal) => refusal.order > join.order)?.code
        )
    }

    /** Whether a waiting call reports the next refusal, whichever join it belongs to */
    everyRefusalReported(now: number): boolean {
        const open = this.#joins.filter((join) => join.settled !== undefined || now - join.sentAt < openVoiceJoinMs)
        return open.length > 0 && open.every((join) => join.settled !== undefined)
    }

    /**
     * Give every answer a join of its own that was sent before it, if there is one. A named answer needs a join to its
     * channel and takes the latest, which leaves the most to the refusals, and refusals take the earliest joins left. So
     * an answer is unfit only when no other choice fits it either
     */
    #match(joins: readonly VoiceJoin[]): {
        readonly refused: ReadonlyMap<VoiceJoin, string>
        readonly unfit: ReadonlySet<number>
    } {
        const left = [...joins]
        const refused = new Map<VoiceJoin, string>()
        const unfit = new Set<number>()
        for (const { order, event } of this.#named) {
            const index = left.findLastIndex((join) => join.order < order && sameChannel(join, event))
            if (index === -1) unfit.add(order)
            else left.splice(index, 1)
        }
        for (const { order, code } of this.#refusals) {
            const [join] = left[0] !== undefined && left[0].order < order ? left.splice(0, 1) : []
            if (join === undefined) unfit.add(order)
            else refused.set(join, code)
        }
        return { refused, unfit }
    }

    /** Continue with these joins and the answers that still fit them */
    #keep(joins: VoiceJoin[]): void {
        this.#joins = joins
        const { unfit } = this.#match(joins)
        this.#named = this.#named.filter(({ order }) => !unfit.has(order))
        this.#refusals = this.#refusals.filter(({ order }) => !unfit.has(order))
        this.#settle()
    }

    /** Tell each waiting call whose join was surely answered, then drop the joins and answers that are complete */
    #settle(): void {
        for (const join of this.#joins) {
            const { settled } = join
            if (settled === undefined) continue
            if (this.#match(this.#joins.filter((other) => other !== join)).unfit.size === 0) continue
            const named = this.#named.filter(({ order, event }) => order > join.order && sameChannel(join, event))
            const answer = (named.findLast(({ event }) => isGrant(event)) ?? named.at(-1))?.event
            join.settled = undefined
            settled(answer ?? this.possibleRefusal(join)!)
        }
        const orders = [...this.#named, ...this.#refusals].map(({ order }) => order).toSorted((a, b) => a - b)
        const complete = orders.findLast(
            (order, index) => this.#joins.filter((join) => join.order < order).length === index + 1,
        )
        if (complete === undefined) return
        this.#joins = this.#joins.filter((join) => join.order > complete)
        this.#named = this.#named.filter(({ order }) => order > complete)
        this.#refusals = this.#refusals.filter(({ order }) => order > complete)
    }
}

const isGrant = (event: VoiceServerUpdate | VoiceJoinQueued): event is VoiceServerUpdate => "connectionId" in event

const sameChannel = (join: VoiceChannel, other: VoiceChannel): boolean =>
    join.guildId === other.guildId && join.channelId === other.channelId
