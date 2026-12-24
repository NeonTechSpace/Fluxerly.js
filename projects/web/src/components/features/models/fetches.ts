// How many requests reach Fluxer when several callers read one message at the same moment. getOrFetch answers from a copy that
// is still fresh and otherwise shares one request, fetch always asks. tests/feature-models.test.ts asks the SDK the same
import type data from "../demos/data.ts"

export type Method = (typeof data)["first"]["options"][number]

export const requestsFor = (method: Method, fresh: boolean, callers: number) => (method === "Always Fetch" ? callers : method === "Cache Only" || fresh ? 0 : 1)
