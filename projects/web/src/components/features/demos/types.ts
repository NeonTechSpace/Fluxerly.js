// Each pair of inputs has one outcome, rendered at build time so the controls work offline.
type Options = readonly [string, string] | readonly [string, string, string]

export interface Outcome {
    readonly tone: "success" | "warning" | "info"
    readonly heading: string
    readonly output: string
    readonly explanation: string
}

export function defineDemo<const A extends Options, const B extends Options>(demo: {
    title: string
    // Only where the choices need a situation the picture can't tell
    intro?: string
    first: { label: string; options: A }
    second: { label: string; options: B }
    resolve: (a: A[number], b: B[number]) => Outcome
}) {
    return {
        ...demo,
        outcomes: demo.first.options.map((a) => demo.second.options.map((b) => demo.resolve(a, b))),
    }
}
