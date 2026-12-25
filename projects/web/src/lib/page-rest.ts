// A page left open beside an editor comes to rest. After a while without the reader, everything that moves forever stands still, and
// the graphics card with it. The first sign of the reader sets it going again from where it stood

const signs = ["pointermove", "pointerdown", "wheel", "scroll", "keydown", "touchstart", "focus"] as const

export interface Rest {
    /** How long the reader has to be away, in milliseconds */
    after: number
    pause: () => void
    resume: (restedFor: number) => void
    now?: () => number
}

/** Watches for signs of a reader on the target. Gives back what ends the watch, and a page at rest goes on with it */
export function restWithoutReader(target: EventTarget, { after, pause, resume, now = () => performance.now() }: Rest): () => void {
    const ended = new AbortController()
    let lastSign = now()
    let restingSince = -1
    let timer: ReturnType<typeof setTimeout> | undefined
    // One timer that looks again when the reader could have been away long enough, so a moving pointer only notes the time
    const look = () => {
        const away = now() - lastSign
        if (away < after) {
            timer = setTimeout(look, after - away)
            return
        }
        timer = undefined
        restingSince = now()
        pause()
    }
    const wake = () => {
        lastSign = now()
        if (restingSince < 0) return
        const restedFor = lastSign - restingSince
        restingSince = -1
        resume(restedFor)
        if (!ended.signal.aborted) timer = setTimeout(look, after)
    }
    for (const sign of signs) target.addEventListener(sign, wake, { passive: true, capture: true, signal: ended.signal })
    timer = setTimeout(look, after)
    return () => {
        ended.abort()
        clearTimeout(timer)
        wake()
    }
}
