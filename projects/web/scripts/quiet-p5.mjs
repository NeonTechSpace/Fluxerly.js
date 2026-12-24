// p5 fetches translations of its error messages as soon as it is imported, from the page's own folder and then from
// cdn.jsdelivr.net, which would tell a third party about every visitor. The messages stay English, and nothing is fetched or
// stored. A p5 that asks in another way fails the build, so an update can't bring the request back unseen

const request = /let translationPromise = new Promise\([\s\S]*?\n\}\);\n(?=var FES\b)/

export function withoutTranslationRequest(code) {
    if (!request.test(code)) throw new Error("p5 loads its translations in a way scripts/quiet-p5.mjs doesn't know")
    const quiet = code.replace(request, "const translationPromise = Promise.resolve();\n")
    if (/\bfetch\(|cdn\.jsdelivr\.net/.test(quiet)) throw new Error("p5 still asks another site for something")
    return quiet
}

export const quietP5 = {
    name: "fluxerly-quiet-p5",
    transform(code, id) {
        if (!/[\\/]p5[\\/]dist[\\/]fes-[^\\/]+\.js$/.test(id.split("?")[0])) return
        return { code: withoutTranslationRequest(code), map: null }
    },
}
