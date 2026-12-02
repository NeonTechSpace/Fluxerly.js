import { fileURLToPath } from "node:url"
import { SyntaxKind, type Node, type SourceFile } from "typescript/unstable/ast"
import {
    API,
    SymbolFlags,
    TypeFlags,
    type Checker,
    type IndexInfo,
    type InterfaceType,
    type Symbol as TypeScriptSymbol,
    type Type,
} from "typescript/unstable/sync"

/** One place where SDK source turns a value into text, found by the type-aware output boundary scan */
export interface Conversion {
    /** Source path under src, such as internal/logging.ts */
    readonly file: string
    /** 1-based line of the converted expression */
    readonly line: number
    /** How the value becomes text, such as JSON.stringify, String, template, concatenation or a util import */
    readonly kind: string
    /** The converted expression or import as written, which identifies an allowed conversion */
    readonly expression: string
}

/** The masking.ts converters. A conversion inside their arguments is masked text, when the call resolves to masking.ts */
const maskingCalls = new Set([
    "maskText",
    "maskValue",
    "maskPayload",
    "maskedSummary",
    "maskedMessage",
    "maskedErrorCode",
])
/** Named node:util exports that never turn a value into text */
const safeUtilImports = new Set(["types", "isDeepStrictEqual"])
const unknownFlags = TypeFlags.Any | TypeFlags.Unknown

const source = fileURLToPath(new URL("../../src/", import.meta.url))
const configFile = fileURLToPath(new URL("../../tsconfig.json", import.meta.url))

/**
 * Scan SDK source with the type checker for every place outside masking.ts that turns an unknown value into text.
 * It finds:
 * - Any node:util import other than types and isDeepStrictEqual, whatever its spelling: Named, namespace, default,
 *   require or dynamic import, because inspect and format are the general converters
 * - A console call with an argument that is not a string, because console formats it with util.format, or that is the
 *   message or stack of an application Error
 * - A process.stdout.write or process.stderr.write of an unknown value or of an application Error's message or stack
 * - JSON.stringify of a value whose type holds unknown or any anywhere inside it
 * - String(), a template literal, + or += concatenation, a string's concat, join or toString of a value typed unknown,
 *   any, an unconstrained type parameter or an application Error, and the message or stack of an application Error in
 *   those positions
 * Arguments of a masking.ts converter are skipped only when the call resolves to masking.ts, not by its name.
 * It cannot find:
 * - Application text whose static type is a concrete type, such as a string or a { password: string } object that came
 *   from an application value, including an application Error's message once it is stored in a string variable,
 *   returned from a function or passed through a cast
 * - Text built by a function that returns string, and conversions inside dependencies
 * - Output through other sinks than console and process output, such as a file stream
 * Those stay covered by the masked choke points that the surface tests exercise, which in turn can only check output
 * paths that a test calls
 */
export function unmaskedConversions(): Conversion[] {
    const api = new API({ cwd: source })
    try {
        const snapshot = api.updateSnapshot({ openProjects: [configFile] })
        const project = snapshot.getProjects()[0]!
        const { checker, program } = project
        const files = program
            .getSourceFileNames()
            .filter((name) => name.startsWith(source) && !name.endsWith("/internal/masking.ts"))
        const loaded = files.map((name) => ({
            name: name.slice(source.length),
            sourceFile: program.getSourceFile(name)!,
        }))
        const errorTypes = typesNamed(checker, program.getSourceFile(`${source}errors.ts`)!, ["FluxerlyError"])
        const scan = new Scan(checker, errorTypes[0])
        return scan.scanFiles(loaded)
    } finally {
        api.close()
    }
}

/** The instance types of classes declared in a file, by name */
function typesNamed(checker: Checker, file: SourceFile, names: readonly string[]): (Type | undefined)[] {
    const found = new Map<string, Type | undefined>()
    const visit = (node: Node) => {
        if (node.kind === SyntaxKind.ClassDeclaration) {
            const name = (node as unknown as { name?: Node & { text: string } }).name
            if (name && names.includes(name.text)) found.set(name.text, checker.getTypeAtLocation(name))
        }
        node.forEachChild(visit)
    }
    visit(file)
    return names.map((name) => found.get(name))
}

function isStringExpression(node: Node): boolean {
    const kind: number = node.kind
    return (
        kind === SyntaxKind.StringLiteral ||
        kind === SyntaxKind.NoSubstitutionTemplateLiteral ||
        kind === SyntaxKind.TemplateExpression
    )
}

function isTrivialNonErrorValue(node: Node): boolean {
    const kind: number = node.kind
    return (
        isStringExpression(node) ||
        kind === SyntaxKind.NumericLiteral ||
        kind === SyntaxKind.BigIntLiteral ||
        kind === SyntaxKind.TrueKeyword ||
        kind === SyntaxKind.FalseKeyword ||
        kind === SyntaxKind.NullKeyword
    )
}

function calleeNode(node: Node): Node {
    return (node as unknown as { expression: Node }).expression
}

function calleeText(text: string, node: Node): string {
    const expression = calleeNode(node)
    return text.slice(expression.pos, expression.end).trim()
}

function utilModule(node: Node | undefined): boolean {
    return (
        node !== undefined &&
        node.kind === SyntaxKind.StringLiteral &&
        ["node:util", "util"].includes((node as unknown as { text: string }).text)
    )
}

function collectErrorTextReceivers(node: Node, queue: (target: Node) => void): void {
    const kind: number = node.kind
    if (kind === SyntaxKind.ParenthesizedExpression) {
        collectErrorTextReceivers((node as unknown as { expression: Node }).expression, queue)
        return
    }
    if (kind === SyntaxKind.BinaryExpression) {
        const binary = node as unknown as { left: Node; right: Node; operatorToken: Node }
        const operator: number = binary.operatorToken.kind
        if (operator === SyntaxKind.QuestionQuestionToken || operator === SyntaxKind.BarBarToken) {
            collectErrorTextReceivers(binary.left, queue)
            collectErrorTextReceivers(binary.right, queue)
        }
        return
    }
    if (kind !== SyntaxKind.PropertyAccessExpression) return
    const access = node as unknown as { expression: Node; name: Node & { text: string } }
    if (access.name.text !== "message" && access.name.text !== "stack") return
    queue(access.expression)
}

const batchChunkSize = 1024

class Scan {
    readonly #checker: Checker
    readonly #sdkErrorType: Type | undefined
    readonly #nodeTypes = new Map<Node, Type | undefined>()
    readonly #aliasedSymbols = new Map<number, TypeScriptSymbol>()
    readonly #symbolTypes = new Map<number, Type | undefined>()
    readonly #baseConstraints = new Map<number, Type | undefined>()
    readonly #baseTypes = new Map<number, readonly Type[]>()
    readonly #assignableToSdkError = new Map<number, boolean>()
    readonly #applicationErrors = new Map<number, boolean>()
    readonly #unknownTexts = new Map<number, boolean>()
    readonly #holdsUnknownCache = new Map<number, boolean>()
    readonly #indexInfosCache = new Map<number, readonly IndexInfo[]>()
    readonly #propertiesCache = new Map<number, readonly TypeScriptSymbol[]>()

    constructor(checker: Checker, sdkErrorType: Type | undefined) {
        this.#checker = checker
        this.#sdkErrorType = sdkErrorType
    }

    #aliasedSymbol(symbol: TypeScriptSymbol): TypeScriptSymbol {
        let resolved = this.#aliasedSymbols.get(symbol.id)
        if (resolved === undefined) {
            resolved = this.#checker.getAliasedSymbol(symbol)
            this.#aliasedSymbols.set(symbol.id, resolved)
        }
        return resolved
    }

    #typeAt(node: Node): Type | undefined {
        if (this.#nodeTypes.has(node)) return this.#nodeTypes.get(node)
        const type = this.#checker.getTypeAtLocation(node)
        this.#nodeTypes.set(node, type)
        return type
    }

    #baseConstraint(type: Type): Type | undefined {
        if (this.#baseConstraints.has(type.id)) return this.#baseConstraints.get(type.id)
        const constraint = this.#checker.getBaseConstraintOfType(type)
        this.#baseConstraints.set(type.id, constraint)
        return constraint
    }

    #getBaseTypes(target: InterfaceType): readonly Type[] {
        let bases = this.#baseTypes.get(target.id)
        if (bases === undefined) {
            bases = this.#checker.getBaseTypes(target)
            this.#baseTypes.set(target.id, bases)
        }
        return bases
    }

    #isSdkError(type: Type): boolean {
        if (this.#sdkErrorType === undefined) return false
        let assignable = this.#assignableToSdkError.get(type.id)
        if (assignable === undefined) {
            assignable = this.#checker.isTypeAssignableTo(type, this.#sdkErrorType)
            this.#assignableToSdkError.set(type.id, assignable)
        }
        return assignable
    }

    #indexInfos(type: Type): readonly IndexInfo[] {
        let infos = this.#indexInfosCache.get(type.id)
        if (infos === undefined) {
            infos = this.#checker.getIndexInfosOfType(type)
            this.#indexInfosCache.set(type.id, infos)
        }
        return infos
    }

    #properties(type: Type): readonly TypeScriptSymbol[] {
        let properties = this.#propertiesCache.get(type.id)
        if (properties === undefined) {
            properties = this.#checker.getPropertiesOfType(type)
            this.#propertiesCache.set(type.id, properties)
        }
        return properties
    }

    #typesOfSymbols(symbols: readonly TypeScriptSymbol[]): (Type | undefined)[] {
        if (symbols.length === 0) return []
        const uncached: TypeScriptSymbol[] = []
        const seen = new Set<number>()
        for (const symbol of symbols) {
            if (!this.#symbolTypes.has(symbol.id) && !seen.has(symbol.id)) {
                seen.add(symbol.id)
                uncached.push(symbol)
            }
        }
        for (let offset = 0; offset < uncached.length; offset += batchChunkSize) {
            const batch = uncached.slice(offset, offset + batchChunkSize)
            const types = this.#checker.getTypeOfSymbol(batch)
            for (let index = 0; index < batch.length; index += 1) {
                this.#symbolTypes.set(batch[index]!.id, types[index])
            }
        }
        return symbols.map((symbol) => this.#symbolTypes.get(symbol.id))
    }

    /** Whether text made from this type can hold application text: unknown, any, unconstrained or an application Error */
    unknownText(type: Type | undefined, depth = 0): boolean {
        if (type === undefined || depth > 4) return false
        if (type.flags & unknownFlags) return true
        if (depth === 0) {
            const cached = this.#unknownTexts.get(type.id)
            if (cached !== undefined) return cached
        }
        let result: boolean
        if (type.flags & TypeFlags.TypeParameter) {
            const constraint = this.#baseConstraint(type)
            result = constraint === undefined || constraint === type || this.unknownText(constraint, depth + 1)
        } else if (type.isUnionType() || type.isIntersectionType()) {
            result = (type.getTypes() ?? []).some((member) => this.unknownText(member, depth + 1))
        } else {
            result = this.applicationError(type)
        }
        if (depth === 0) this.#unknownTexts.set(type.id, result)
        return result
    }

    /** Whether an object of this type is an Error that is not an SDK error, whose message is application text. Error
     * is matched by name through the base types, because a record with a name and a message is structurally an Error
     */
    applicationError(type: Type): boolean {
        if (!(type.flags & TypeFlags.Object)) return false
        const cached = this.#applicationErrors.get(type.id)
        if (cached !== undefined) return cached
        const result = this.#extendsError(type, 0) && !this.#isSdkError(type)
        this.#applicationErrors.set(type.id, result)
        return result
    }

    #extendsError(type: Type, depth: number): boolean {
        if (depth > 8) return false
        if (type.getSymbol()?.name === "Error") return true
        const target = type.isTypeReference() ? type.getTarget() : type
        if (!target.isClassOrInterface()) return false
        return this.#getBaseTypes(target as InterfaceType).some((base) => this.#extendsError(base, depth + 1))
    }

    /** Whether a value of this type holds unknown or any anywhere that JSON.stringify would write */
    holdsUnknown(type: Type | undefined, depth = 0, seen = new Set<number>()): boolean {
        if (type === undefined || depth > 3 || seen.has(type.id)) return false
        // Only cache root queries with an empty seen set so cycle-breaking and depth truncation stay exact
        const cacheable = depth === 0 && seen.size === 0
        if (cacheable) {
            const cached = this.#holdsUnknownCache.get(type.id)
            if (cached !== undefined) return cached
        }
        seen.add(type.id)
        let result = false
        if (this.unknownText(type)) {
            result = true
        } else if (type.isUnionType() || type.isIntersectionType()) {
            result = (type.getTypes() ?? []).some((member) => this.holdsUnknown(member, depth + 1, seen))
        } else if (type.flags & TypeFlags.Object) {
            if (this.#indexInfos(type).some((info) => this.holdsUnknown(info.valueType, depth + 1, seen))) {
                result = true
            } else {
                const propertyTypes = this.#typesOfSymbols(this.#properties(type))
                result = propertyTypes.some((propertyType) => this.holdsUnknown(propertyType, depth + 1, seen))
            }
        }
        if (cacheable) this.#holdsUnknownCache.set(type.id, result)
        return result
    }

    /** Whether an expression is the message or stack of an application Error, also in parentheses or as an operand of
     * ?? or ||, as in error.stack ?? ""
     */
    errorText(node: Node): boolean {
        const kind: number = node.kind
        if (kind === SyntaxKind.ParenthesizedExpression)
            return this.errorText((node as unknown as { expression: Node }).expression)
        if (kind === SyntaxKind.BinaryExpression) {
            const binary = node as unknown as { left: Node; right: Node; operatorToken: Node }
            const operator: number = binary.operatorToken.kind
            return (
                (operator === SyntaxKind.QuestionQuestionToken || operator === SyntaxKind.BarBarToken) &&
                (this.errorText(binary.left) || this.errorText(binary.right))
            )
        }
        if (kind !== SyntaxKind.PropertyAccessExpression) return false
        const access = node as unknown as { expression: Node; name: Node & { text: string } }
        if (access.name.text !== "message" && access.name.text !== "stack") return false
        const receiver = this.#typeAt(access.expression)
        return (
            receiver !== undefined &&
            (this.unknownText(receiver) ||
                ((receiver.isUnionType() || receiver.isIntersectionType()) &&
                    (receiver.getTypes() ?? []).some((member) => this.applicationError(member))))
        )
    }

    #textValueWithType(node: Node, type: Type | undefined): boolean {
        if (isTrivialNonErrorValue(node)) return false
        return this.unknownText(type) || this.errorText(node)
    }

    #textValue(node: Node): boolean {
        if (isTrivialNonErrorValue(node)) return false
        return this.#textValueWithType(node, this.#typeAt(node))
    }

    scanFiles(loaded: readonly { readonly name: string; readonly sourceFile: SourceFile }[]): Conversion[] {
        // Pass 1: Resolve every candidate masking call in one batched symbol lookup so their arguments can be skipped
        const maskingCandidates: { readonly call: Node; readonly target: Node }[] = []
        for (const { sourceFile } of loaded) {
            const text = sourceFile.text
            const collectMasking = (node: Node) => {
                if (node.kind === SyntaxKind.CallExpression) {
                    const name = calleeText(text, node)
                    if (maskingCalls.has(name.split(".").at(-1)!)) {
                        const expr = calleeNode(node)
                        const target =
                            expr.kind === SyntaxKind.PropertyAccessExpression
                                ? (expr as unknown as { name: Node }).name
                                : expr
                        maskingCandidates.push({ call: node, target })
                    }
                }
                node.forEachChild(collectMasking)
            }
            collectMasking(sourceFile)
        }

        const confirmedMaskingCalls = new Set<Node>()
        for (let offset = 0; offset < maskingCandidates.length; offset += batchChunkSize) {
            const batch = maskingCandidates.slice(offset, offset + batchChunkSize)
            const symbols = this.#checker.getSymbolAtLocation(batch.map((candidate) => candidate.target))
            for (let index = 0; index < batch.length; index += 1) {
                let symbol = symbols[index]
                if (symbol && symbol.flags & SymbolFlags.Alias) symbol = this.#aliasedSymbol(symbol)
                if (symbol?.declarations.some((declaration) => declaration.path.endsWith("/internal/masking.ts"))) {
                    confirmedMaskingCalls.add(batch[index]!.call)
                }
            }
        }

        // Pass 2: Collect every expression node whose type is needed, skipping literals and confirmed masking calls
        const nodesToType: Node[] = []
        const queued = new Set<Node>()
        const queueType = (node: Node) => {
            if (!queued.has(node)) {
                queued.add(node)
                nodesToType.push(node)
            }
        }
        const queueTextValue = (node: Node) => {
            if (isTrivialNonErrorValue(node)) return
            queueType(node)
            collectErrorTextReceivers(node, queueType)
        }

        for (const { sourceFile } of loaded) {
            const text = sourceFile.text
            const collectTypes = (node: Node) => {
                const kind: number = node.kind
                switch (kind) {
                    case SyntaxKind.CallExpression: {
                        if (confirmedMaskingCalls.has(node)) return
                        const call = node as unknown as { arguments: readonly Node[] }
                        const name = calleeText(text, node)
                        const first = call.arguments[0]
                        if (name === "JSON.stringify" && first && !isTrivialNonErrorValue(first)) {
                            queueType(first)
                        } else if (name === "String" && first) {
                            queueTextValue(first)
                        } else if (/^console\.\w+$/.test(name)) {
                            for (const argument of call.arguments) {
                                if (!isStringExpression(argument)) {
                                    queueType(argument)
                                    collectErrorTextReceivers(argument, queueType)
                                }
                            }
                        } else if (/^process\.(?:stdout|stderr)\.write$/.test(name) && first) {
                            queueTextValue(first)
                        } else if (name.endsWith(".concat")) {
                            const receiver = (node as unknown as { expression: { expression: Node } }).expression
                                .expression
                            if (!isStringExpression(receiver)) queueType(receiver)
                            for (const argument of call.arguments) queueTextValue(argument)
                        } else if (/\.(?:join|toString)$/.test(name)) {
                            const receiver = (node as unknown as { expression: { expression: Node } }).expression
                                .expression
                            if (!isTrivialNonErrorValue(receiver)) {
                                queueType(receiver)
                                if (name.endsWith(".toString")) collectErrorTextReceivers(receiver, queueType)
                            }
                        }
                        break
                    }
                    case SyntaxKind.TemplateSpan: {
                        queueTextValue((node as unknown as { expression: Node }).expression)
                        break
                    }
                    case SyntaxKind.BinaryExpression: {
                        const binary = node as unknown as { left: Node; right: Node; operatorToken: Node }
                        const operator: number = binary.operatorToken.kind
                        if (operator !== SyntaxKind.PlusToken && operator !== SyntaxKind.PlusEqualsToken) break
                        const leftTrivial = isTrivialNonErrorValue(binary.left)
                        const rightTrivial = isTrivialNonErrorValue(binary.right)
                        if (leftTrivial && rightTrivial) break
                        if (!leftTrivial) queueTextValue(binary.left)
                        if (!rightTrivial) queueTextValue(binary.right)
                        break
                    }
                }
                node.forEachChild(collectTypes)
            }
            collectTypes(sourceFile)
        }

        for (let offset = 0; offset < nodesToType.length; offset += batchChunkSize) {
            const batch = nodesToType.slice(offset, offset + batchChunkSize)
            const types = this.#checker.getTypeAtLocation(batch)
            for (let index = 0; index < batch.length; index += 1) {
                this.#nodeTypes.set(batch[index]!, types[index])
            }
        }

        // Pass 3: Evaluate every file with pre-fetched types and memoized checker lookups
        return loaded.flatMap(({ sourceFile, name }) => this.#file(sourceFile, name, confirmedMaskingCalls))
    }

    #file(file: SourceFile, name: string, confirmedMaskingCalls: ReadonlySet<Node>): Conversion[] {
        const found: Conversion[] = []
        const text = file.text
        const add = (kind: string, node: Node) =>
            found.push({
                file: name,
                line:
                    text.slice(0, node.pos).split("\n").length +
                    (/^\s*\n/.test(text.slice(node.pos, node.end)) ? 1 : 0),
                kind,
                expression: text.slice(node.pos, node.end).trim().replace(/\s+/g, " "),
            })
        const visit = (node: Node) => {
            // Switched as a number: Only these few kinds convert values, so the rest need no case
            const kind: number = node.kind
            switch (kind) {
                case SyntaxKind.ImportDeclaration:
                case SyntaxKind.ExportDeclaration: {
                    const declaration = node as unknown as {
                        moduleSpecifier?: Node
                        importClause?: { name?: Node; namedBindings?: Node & { elements?: readonly Node[] } }
                    }
                    if (!utilModule(declaration.moduleSpecifier)) break
                    const clause = declaration.importClause
                    const elements = clause?.namedBindings?.elements
                    const safe =
                        clause !== undefined &&
                        clause.name === undefined &&
                        elements !== undefined &&
                        elements.every((element) => {
                            const specifier = element as unknown as {
                                propertyName?: { text: string }
                                name: { text: string }
                            }
                            return safeUtilImports.has((specifier.propertyName ?? specifier.name).text)
                        })
                    if (!safe) add("node:util import", node)
                    break
                }
                case SyntaxKind.CallExpression: {
                    // The arguments of a masking converter become masked text
                    if (confirmedMaskingCalls.has(node)) return
                    const call = node as unknown as { arguments: readonly Node[] }
                    const name = calleeText(text, node)
                    const first = call.arguments[0]
                    if ((name === "require" || name === "import") && utilModule(first)) add("node:util import", node)
                    else if (
                        name === "JSON.stringify" &&
                        first &&
                        !isTrivialNonErrorValue(first) &&
                        this.holdsUnknown(this.#typeAt(first))
                    )
                        add("JSON.stringify", first)
                    else if (name === "String" && first && this.#textValue(first)) add("String", first)
                    else if (/^console\.\w+$/.test(name))
                        for (const argument of call.arguments) {
                            if (isStringExpression(argument)) continue
                            const type = this.#typeAt(argument)
                            if (
                                !type ||
                                !(type.flags & (TypeFlags.StringLike | TypeFlags.Never)) ||
                                this.errorText(argument)
                            )
                                add("console", argument)
                        }
                    else if (/^process\.(?:stdout|stderr)\.write$/.test(name) && first && this.#textValue(first))
                        add("process output", first)
                    else if (name.endsWith(".concat")) {
                        const receiver = (node as unknown as { expression: { expression: Node } }).expression.expression
                        const isStringReceiver =
                            isStringExpression(receiver) ||
                            Boolean(
                                this.#typeAt(receiver)?.flags && this.#typeAt(receiver)!.flags & TypeFlags.StringLike,
                            )
                        if (isStringReceiver)
                            for (const argument of call.arguments)
                                if (this.#textValue(argument)) add("concat", argument)
                    } else if (/\.(?:join|toString)$/.test(name)) {
                        const receiver = (node as unknown as { expression: { expression: Node } }).expression.expression
                        if (!isTrivialNonErrorValue(receiver)) {
                            const type = this.#typeAt(receiver)
                            if (
                                name.endsWith(".toString")
                                    ? this.#textValueWithType(receiver, type)
                                    : this.holdsUnknown(type)
                            )
                                add(name.endsWith(".toString") ? "toString" : "join", receiver)
                        }
                    }
                    break
                }
                case SyntaxKind.TemplateSpan: {
                    const expression = (node as unknown as { expression: Node }).expression
                    if (this.#textValue(expression)) add("template", expression)
                    break
                }
                case SyntaxKind.BinaryExpression: {
                    const binary = node as unknown as { left: Node; right: Node; operatorToken: Node }
                    const operator: number = binary.operatorToken.kind
                    if (operator !== SyntaxKind.PlusToken && operator !== SyntaxKind.PlusEqualsToken) break
                    const leftTrivial = isTrivialNonErrorValue(binary.left)
                    const rightTrivial = isTrivialNonErrorValue(binary.right)
                    if (leftTrivial && rightTrivial) break
                    const leftType = leftTrivial ? undefined : this.#typeAt(binary.left)
                    const rightType = rightTrivial ? undefined : this.#typeAt(binary.right)
                    const hasStringSide =
                        isStringExpression(binary.left) ||
                        isStringExpression(binary.right) ||
                        (leftType !== undefined && (leftType.flags & TypeFlags.StringLike) !== 0) ||
                        (rightType !== undefined && (rightType.flags & TypeFlags.StringLike) !== 0)
                    if (!hasStringSide) break
                    if (!leftTrivial && this.#textValueWithType(binary.left, leftType))
                        add("concatenation", binary.left)
                    if (!rightTrivial && this.#textValueWithType(binary.right, rightType))
                        add("concatenation", binary.right)
                    break
                }
            }
            node.forEachChild(visit)
        }
        visit(file)
        return found
    }
}
