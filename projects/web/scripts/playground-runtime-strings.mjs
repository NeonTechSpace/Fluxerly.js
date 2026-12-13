import ts from "typescript"

// Only replace values in delimited positions. Keys, directives, comparisons,
// template text and the names that sandbox code sees stay exactly as emitted
function isValue(node) {
    const parent = node.parent
    return (
        ts.isArrayLiteralExpression(parent) ||
        (ts.isPropertyAssignment(parent) && parent.initializer === node) ||
        ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression !== node)
    )
}

/** Share repeated literals in the minified, self-contained browser script */
export function shareRuntimeStrings(code) {
    const script = ts.createSourceFile("runtime.js", code, ts.ScriptTarget.ES2022, true)
    const identifiers = new Set()
    const counts = new Map()
    const values = []
    function collect(node) {
        if (ts.isIdentifier(node)) identifiers.add(node.text)
        if (ts.isStringLiteral(node) && isValue(node)) {
            const literal = node.getText(script)
            counts.set(literal, (counts.get(literal) ?? 0) + 1)
            values.push(node)
        }
        ts.forEachChild(node, collect)
    }
    collect(script)

    // Tiny savings add bindings and can increase the compressed download
    const minimumSavings = 32
    const names = new Map()
    const declarations = []
    let index = 0
    for (const [literal, count] of counts) {
        if (count < 2) continue
        let name = "$" + index.toString(36)
        while (identifiers.has(name)) name = "$" + (++index).toString(36)
        const declaration = name + "=" + literal
        const saved = count * (literal.length - name.length) - declaration.length - 1
        if (saved < minimumSavings) continue
        names.set(literal, name)
        declarations.push(declaration)
        index++
    }
    if (!declarations.length) return code

    // Keep strict mode at the start of the script and the constants off the global object
    const body = script.statements.find(
        (statement) => !ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression),
    )
    let cursor = body.getStart(script)
    const parts = [code.slice(0, cursor), "{const ", declarations.join(","), ";"]
    for (const node of values) {
        const name = names.get(node.getText(script))
        if (!name) continue
        parts.push(code.slice(cursor, node.getStart(script)), name)
        cursor = node.end
    }
    parts.push(code.slice(cursor), "\n}")
    return parts.join("")
}
