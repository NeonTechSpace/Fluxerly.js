import { expect, test } from "vitest"
import { createSessionStarts, sessionStartLimit, sessionStartWindowMs } from "./support/session-starts.js"

const starting = '{"code":"lifecycle.starting"}'

function setup() {
    const clock = { time: 1_000_000, waits: [] }
    const budget = createSessionStarts({
        now: () => clock.time,
        wait: async (ms) => {
            clock.waits.push(ms)
            clock.time += ms
        },
    })
    return { clock, budget }
}

test("quick commands on two lanes never start more sessions in a minute than Fluxer allows", async () => {
    // Each command may open a second client, and the lanes take turns as fast as the budget lets them
    for (const perCommand of [1, 2, 3]) {
        const { clock, budget } = setup()
        const arrivals = []
        let open
        for (let index = 0; index < 40; index++) {
            const command = await budget.reserve()
            for (let start = 0; start < perCommand; start++) {
                clock.time += 700
                command.onLine(starting)
                arrivals.push(clock.time)
            }
            open?.end()
            open = command
            const window = arrivals.filter((time) => clock.time - time < sessionStartWindowMs)
            expect(window.length).toBeLessThanOrEqual(sessionStartLimit)
        }
        expect(clock.waits.length).toBeGreaterThan(0)
        expect(Math.max(...clock.waits)).toBeLessThanOrEqual(sessionStartWindowMs + 1_000)
    }
})

test("commands that open no session, and starts older than a minute, hold nobody back", async () => {
    const { clock, budget } = setup()
    for (let index = 0; index < 20; index++) {
        const command = await budget.reserve()
        command.onLine("another line")
        command.end()
    }
    for (let index = 0; index < 20; index++) {
        ;(await budget.reserve()).onLine(starting)
        clock.time += 21_000
    }
    expect(clock.waits).toEqual([])
})

test("a lane sees the reservation of a command that has not connected yet", async () => {
    const { clock, budget } = setup()
    for (let index = 0; index < 3; index++) await budget.reserve()
    expect(clock.waits).toEqual([])
    await budget.reserve()
    expect(clock.waits).toHaveLength(0)
    await budget.reserve()
    expect(clock.waits).toHaveLength(1)
})
