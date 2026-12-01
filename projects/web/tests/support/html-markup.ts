// Shared HTML opening-tag attribute readers for static markup and built-output checks

export function hasClass(tag: string, className: string): boolean {
    const match = /\bclass="([^"]*)"/.exec(tag)
    return match ? match[1]!.split(/\s+/).includes(className) : false
}

export function attrValue(tag: string, name: string): string | undefined {
    return new RegExp(`\\b${name}="([^"]*)"`, "i").exec(tag)?.[1]
}

export function hasBoolAttr(tag: string, name: string): boolean {
    return new RegExp(`\\b${name}(?:="[^"]*")?(?=[\\s/>])`, "i").test(tag)
}
