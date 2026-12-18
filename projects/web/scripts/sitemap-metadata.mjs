import ts from "typescript"

export const featureFile = "projects/web/src/lib/links.ts"
export const seoFile = "projects/web/src/lib/seo.ts"

function addFeatures(values, pages) {
    while (ts.isAsExpression(pages) || ts.isSatisfiesExpression(pages) || ts.isParenthesizedExpression(pages))
        pages = pages.expression
    if (!ts.isArrayLiteralExpression(pages)) return
    for (const page of pages.elements) {
        if (!ts.isObjectLiteralExpression(page)) continue
        const fields = new Map()
        for (const property of page.properties) {
            if (ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.initializer))
                fields.set(property.name.text, property.initializer.text)
        }
        const slug = fields.get("slug")
        if (slug) values.set(slug, JSON.stringify(["title", "summary", "seoTitle", "seoDescription"].map((key) => fields.get(key))))
    }
}

// Compare authored values, never execute a historical module. These files supply independent
// pages, so the file's own commit date would mark unrelated features as updated.
function metadata(file, source) {
    const script = ts.createSourceFile(file, source, ts.ScriptTarget.Latest)
    const values = new Map()
    const printer = ts.createPrinter({ removeComments: true })
    const print = (node) => printer.printNode(ts.EmitHint.Unspecified, node, script)
    for (const statement of script.statements) {
        if (file === seoFile && ts.isFunctionDeclaration(statement) && statement.name && statement.body)
            values.set(statement.name.text, print(statement.body))
        if (!ts.isVariableStatement(statement)) continue
        for (const { name, initializer } of statement.declarationList.declarations) {
            if (!initializer) continue
            if (file === seoFile) values.set(name.text, print(initializer))
            if (file === featureFile && name.text === "featurePages") addFeatures(values, initializer)
        }
    }
    return values
}

// Replay only the two shared files, oldest first. A removal also changes the affected page.
export function metadataDates(revisions) {
    const dates = new Map()
    const previous = new Map()
    for (const { file, date, source } of revisions) {
        const before = previous.get(file) ?? new Map()
        const after = metadata(file, source)
        for (const key of new Set([...before.keys(), ...after.keys()])) {
            if (before.get(key) !== after.get(key)) dates.set(`${file}#${key}`, date)
        }
        previous.set(file, after)
    }
    return dates
}
