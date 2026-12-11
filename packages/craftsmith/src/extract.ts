/**
 * The extractor: read a craft directory, statically analyze tools.ts with the
 * TypeScript type checker (no code execution), and produce the capability
 * manifest plus diagnostics.
 *
 * Source of truth is the code. Every field of every tool is derived from the
 * real signature; the JSDoc annotations only add intent (description, mutates,
 * confirm) that the types can't carry.
 */

import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import type {
    CraftManifest,
    ManifestTool,
    ManifestSkill,
    ManifestRole,
    ConfirmationPolicy,
    MutatesPolicy,
} from './manifest.js'
import type {Diagnostic} from './diagnostics.js'
import {SchemaError} from './diagnostics.js'
import {typeToSchema} from './schema.js'
import {lintPurity} from './purity.js'

/**
 * Absolute paths of a craft's conventional files. Optional ones are set only
 * when the file exists directly in `root` (no subdirectories searched).
 */
export interface CraftPaths {
    root: string
    toolsTs?: string
    runtimeTs?: string
    indexHtml?: string
    packageJson: string
}

/**
 * Output of {@link extract}. `manifest` is always returned — best-effort even
 * when `diagnostics` holds errors — so callers must check for an `'error'`
 * level before writing it anywhere.
 */
export interface ExtractResult {
    manifest: CraftManifest
    diagnostics: Diagnostic[]
}

/**
 * Discover a craft's parts by file convention: `package.json` (required),
 * `tools.ts`, `runtime.ts`, `index.html`. Throws if `root` has no
 * package.json; otherwise never fails.
 */
export function resolveCraft(root: string): CraftPaths {
    const abs = path.resolve(root)
    const pkg = path.join(abs, 'package.json')
    if (!fs.existsSync(pkg))
        throw new Error(`no package.json in ${abs} — not a craft directory`)
    const pick = (f: string) => {
        const p = path.join(abs, f)
        return fs.existsSync(p) ? p : undefined
    }
    return {
        root: abs,
        toolsTs: pick('tools.ts'),
        runtimeTs: pick('runtime.ts'),
        indexHtml: pick('index.html'),
        packageJson: pkg,
    }
}

interface Identity {
    craftId: string
    version: string
    label: string
    labels?: Record<string, string>
    description?: string
    publisher?: string
    hostApi: number
    requires: string[]
    unlisted: boolean
}

/** package.json `author` is a string or `{name, email, url}`. */
function authorName(author: unknown): string | undefined {
    if (typeof author === 'string') return author || undefined
    if (author && typeof author === 'object') {
        const name = (author as {name?: unknown}).name
        if (typeof name === 'string' && name) return name
    }
    return undefined
}

function readIdentity(paths: CraftPaths, diags: Diagnostic[]): Identity {
    const pkg = JSON.parse(fs.readFileSync(paths.packageJson, 'utf8'))
    const craftId: string = pkg.craftId ?? pkg.name
    if (!craftId)
        diags.push({
            level: 'error',
            message: 'package.json needs a "craftId" (or "name")',
            file: paths.packageJson,
        })
    if (pkg.craftId && !/^[a-z0-9][a-z0-9-]*$/.test(pkg.craftId))
        diags.push({
            level: 'error',
            message: `craftId "${pkg.craftId}" must be kebab-case (a-z, 0-9, "-")`,
            file: paths.packageJson,
        })
    const hostApi = pkg.craftHostApi ?? 1
    if (!Number.isInteger(hostApi) || hostApi < 1)
        diags.push({
            level: 'error',
            message: `craftHostApi must be a positive integer, got ${JSON.stringify(
                hostApi
            )}`,
            file: paths.packageJson,
        })
    const requires: string[] = []
    if (pkg.craftRequires !== undefined) {
        if (
            !Array.isArray(pkg.craftRequires) ||
            !pkg.craftRequires.every(
                (c: unknown) =>
                    typeof c === 'string' && /^[a-z][A-Za-z0-9]*$/.test(c)
            )
        )
            diags.push({
                level: 'error',
                message:
                    'craftRequires must be an array of capability names (camelCase, e.g. "dataConnections")',
                file: paths.packageJson,
            })
        else
            for (const c of pkg.craftRequires as string[]) {
                if (!KNOWN_CAPABILITIES.includes(c))
                    diags.push({
                        level: 'warn',
                        message: `craftRequires: "${c}" is not a capability any LogiSheets host provides yet (known: ${KNOWN_CAPABILITIES.join(
                            ', '
                        )}) — every host will refuse this craft`,
                        file: paths.packageJson,
                    })
                if (!requires.includes(c)) requires.push(c)
            }
    }
    // `label` is one name, or a name per language ({en, 'zh-CN'}) — the host
    // picks one at render. The manifest's `label` stays a plain string (English,
    // else the first) so a consumer that knows nothing of languages still works.
    let labels: Record<string, string> | undefined
    let label: string | undefined
    if (pkg.label && typeof pkg.label === 'object') {
        const entries = Object.entries(pkg.label).filter(
            ([, v]) => typeof v === 'string' && v
        ) as [string, string][]
        if (!entries.length)
            diags.push({
                level: 'error',
                message: 'package.json "label" object has no names',
                file: paths.packageJson,
            })
        labels = Object.fromEntries(entries)
        label = labels.en ?? entries[0]?.[1]
    } else if (typeof pkg.label === 'string' && pkg.label) {
        label = pkg.label
    }
    return {
        craftId: craftId ?? 'unknown',
        version: pkg.version ?? '0.0.0',
        label: label ?? pkg.name ?? craftId ?? 'unknown',
        labels,
        unlisted: pkg.craftUnlisted === true,
        description:
            typeof pkg.description === 'string' && pkg.description
                ? pkg.description
                : undefined,
        publisher:
            typeof pkg.publisher === 'string' && pkg.publisher
                ? pkg.publisher
                : authorName(pkg.author),
        hostApi,
        requires,
    }
}

/**
 * Capabilities some LogiSheets host provides (or is about to). Mirrors
 * KNOWN_CAPABILITIES in the app's src/core/craft-packages/capabilities.ts —
 * an unknown name is only a warning, since a newer host may know it.
 */
const KNOWN_CAPABILITIES: readonly string[] = ['dataConnections']

// The craft's own tsconfig (searched from the craft root UPWARD, so a monorepo
// craft may pick up a parent's) REPLACES these defaults rather than merging.
// DOM is in the default lib only so ambient types like AbortSignal in SkillCtx
// resolve — using DOM globals is still rejected by the purity lint.
function createProgram(rootFile: string, craftRoot: string): ts.Program {
    let options: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2021,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
        noEmit: true,
        lib: ['lib.es2021.d.ts', 'lib.dom.d.ts'],
    }
    const configPath = ts.findConfigFile(
        craftRoot,
        ts.sys.fileExists,
        'tsconfig.json'
    )
    if (configPath) {
        const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
            ...ts.sys,
            onUnRecoverableConfigFileDiagnostic: () => {},
        } as ts.ParseConfigFileHost)
        if (parsed) options = {...parsed.options, noEmit: true}
    }
    return ts.createProgram({rootNames: [rootFile], options})
}

// ---- JSDoc helpers ---------------------------------------------------------

function tagsOf(node: ts.Node): readonly ts.JSDocTag[] {
    return ts.getJSDocTags(node)
}

function tagNamed(node: ts.Node, name: string): ts.JSDocTag | undefined {
    return tagsOf(node).find((t) => t.tagName.escapedText === name)
}

function tagText(tag: ts.JSDocTag | undefined): string {
    if (!tag) return ''
    // JSDoc wraps across lines; collapse to a single clean line for the manifest.
    return (ts.getTextOfJSDocComment(tag.comment) ?? '')
        .replace(/\s+/g, ' ')
        .trim()
}

function isExported(node: ts.Node): boolean {
    if (!ts.canHaveModifiers(node)) return false
    return !!ts
        .getModifiers(node)
        ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
}

function lineOf(node: ts.Node): number {
    const sf = node.getSourceFile()
    return sf.getLineAndCharacterOfPosition(node.getStart()).line + 1
}

// ---- Tool candidates -------------------------------------------------------

interface Candidate {
    /** Node carrying the JSDoc (fn decl or the variable statement). */
    jsdocNode: ts.Node
    name: string | undefined
    exported: boolean
    fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression
}

// Only top-level function declarations and single-declarator
// `const f = () => …` / `function` expressions are candidates; a @tool on
// anything else (class method, `export {f}` re-export, object member) is
// silently not seen.
function collectCandidates(sf: ts.SourceFile): Candidate[] {
    const out: Candidate[] = []
    for (const stmt of sf.statements) {
        if (ts.isFunctionDeclaration(stmt)) {
            out.push({
                jsdocNode: stmt,
                name: stmt.name?.text,
                exported: isExported(stmt),
                fn: stmt,
            })
        } else if (ts.isVariableStatement(stmt)) {
            const decls = stmt.declarationList.declarations
            if (decls.length !== 1) continue
            const d = decls[0]
            const init = d.initializer
            if (
                init &&
                (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
            ) {
                out.push({
                    jsdocNode: stmt,
                    name: ts.isIdentifier(d.name) ? d.name.text : undefined,
                    exported: isExported(stmt),
                    fn: init,
                })
            }
        }
    }
    return out
}

// ---- Per-tool extraction ---------------------------------------------------

// Syntactic, not type-based: the name `ctx`, or a written type annotation
// whose text ends in `Ctx` / `Context`.
function looksLikeCtx(param: ts.ParameterDeclaration): boolean {
    if (ts.isIdentifier(param.name) && param.name.text === 'ctx') return true
    const typeText = param.type?.getText() ?? ''
    return /(?:Ctx|Context)$/.test(typeText)
}

function paramOptional(
    param: ts.ParameterDeclaration,
    checker: ts.TypeChecker
): boolean {
    if (param.questionToken || param.initializer) return true
    const t = checker.getTypeAtLocation(param)
    if (t.isUnion())
        return t.types.some((m) => m.flags & ts.TypeFlags.Undefined)
    return false
}

function unwrapPromise(type: ts.Type, checker: ts.TypeChecker): ts.Type {
    const sym = type.getSymbol()
    if (sym && sym.name === 'Promise') {
        const args = checker.getTypeArguments(type as ts.TypeReference)
        if (args.length) return args[0]
    }
    return type
}

// Lenient: anything other than temp / true / yes (typos included) becomes
// 'none' with no diagnostic.
function parseMutates(raw: string): MutatesPolicy {
    const v = raw.trim().toLowerCase()
    if (v === 'temp') return 'temp'
    if (v === 'true' || v === 'yes') return true
    return 'none'
}

function parseConfirm(raw: string): ConfirmationPolicy | undefined {
    const v = raw.trim().toLowerCase()
    if (v === 'never' || v === 'once' || v === 'always' || v === 'destructive')
        return v
    return undefined
}

/** Longest `@title` that still reads as a name rather than a sentence. */
const TITLE_MAX = 40

/**
 * The `@title` tags: a short name for people, not the model. One per
 * language — `@title Add item` is English, `@title [zh-CN] 添加商品` names
 * the language. Returns `title` (the English one, else the first) and, only
 * when some language was named, every one by language.
 */
export function parseTitles(
    texts: readonly string[],
    push: (level: 'error' | 'warn', message: string) => void
): {title?: string; titles?: Record<string, string>} {
    const byLang: Record<string, string> = {}
    let named = false
    for (const raw of texts) {
        const m = /^\[([^\]]*)\]\s*(.*)$/.exec(raw)
        const lang = m ? m[1].trim() : 'en'
        const text = (m ? m[2] : raw).trim()
        if (m) named = true
        if (!/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(lang)) {
            push(
                'error',
                `@title [${lang}]: not a language tag (e.g. en, zh-CN)`
            )
            continue
        }
        if (!text) {
            push('error', `@title${m ? ` [${lang}]` : ''}: add the title text`)
            continue
        }
        if (lang in byLang) {
            push('error', `@title: more than one for "${lang}"`)
            continue
        }
        if (text.length > TITLE_MAX)
            push(
                'warn',
                `@title "${text}": over ${TITLE_MAX} characters — it names a ` +
                    'step in the review list; the @tool text explains it'
            )
        byLang[lang] = text
    }
    const langs = Object.keys(byLang)
    if (langs.length === 0) return {}
    const title = byLang.en ?? byLang[langs[0]]
    return named ? {title, titles: byLang} : {title}
}

function extractTool(
    cand: Candidate,
    toolTag: ts.JSDocTag,
    checker: ts.TypeChecker,
    entry: string,
    diags: Diagnostic[]
): ManifestTool | undefined {
    const file = cand.jsdocNode.getSourceFile().fileName
    const line = lineOf(cand.jsdocNode)
    const push = (level: 'error' | 'warn', message: string) =>
        diags.push({level, message, file, line})

    if (!cand.exported) {
        push('error', `@tool "${cand.name ?? '?'}" must be an exported binding`)
        return undefined
    }
    if (!cand.name) {
        push('error', '@tool must be a named export (no anonymous default)')
        return undefined
    }

    const description = tagText(toolTag)
    if (!description)
        push(
            'error',
            `@tool ${cand.name}: add a one-line description after the @tool tag`
        )

    const params = cand.fn.parameters
    if (params.length === 0 || !looksLikeCtx(params[0])) {
        push(
            'error',
            `@tool ${cand.name}: first parameter must be the host-injected \`ctx\` ` +
                `(name it \`ctx\` or type it \`*Ctx\`/\`*Context\`)`
        )
        return undefined
    }

    // Collect @param descriptions.
    const paramDocs = new Map<string, string>()
    for (const t of tagsOf(cand.jsdocNode)) {
        if (t.tagName.escapedText === 'param' && ts.isJSDocParameterTag(t)) {
            const n = ts.isIdentifier(t.name) ? t.name.text : undefined
            if (n) paramDocs.set(n, tagText(t))
        }
    }

    const properties: Record<string, ReturnType<typeof typeToSchema>> = {}
    const required: string[] = []
    const paramOrder: string[] = []
    const realParams = params.slice(1)

    for (const p of realParams) {
        if (!ts.isIdentifier(p.name)) {
            push(
                'error',
                `@tool ${cand.name}: destructured parameters are not supported — ` +
                    `use a plain named parameter`
            )
            return undefined
        }
        const pname = p.name.text
        paramOrder.push(pname)
        const ptype = checker.getTypeAtLocation(p)
        try {
            const schema = typeToSchema(ptype, checker, p)
            const doc = paramDocs.get(pname)
            if (doc) schema.description = doc
            properties[pname] = schema
        } catch (e) {
            if (e instanceof SchemaError) {
                push(
                    'error',
                    `@tool ${cand.name}, parameter "${pname}": ${e.message}`
                )
                return undefined
            }
            throw e
        }
        if (!paramOptional(p, checker)) required.push(pname)
    }

    // @param names that don't match any real parameter → typo.
    for (const documented of paramDocs.keys()) {
        if (!paramOrder.includes(documented))
            push(
                'error',
                `@tool ${cand.name}: @param "${documented}" does not match any parameter`
            )
    }
    // Real params missing a @param doc → warn only.
    for (const pname of paramOrder)
        if (!paramDocs.has(pname))
            push(
                'warn',
                `@tool ${cand.name}: parameter "${pname}" has no @param doc`
            )

    const inputSchema: ManifestTool['inputSchema'] = {
        type: 'object',
        properties,
    }
    if (required.length) inputSchema.required = required

    // Return type → outputSchema (best-effort, documentation only).
    let outputSchema: ManifestTool['outputSchema']
    try {
        const sig = checker.getSignatureFromDeclaration(cand.fn)
        if (sig) {
            const ret = unwrapPromise(sig.getReturnType(), checker)
            if (!(ret.flags & ts.TypeFlags.Void))
                outputSchema = typeToSchema(ret, checker, cand.fn)
        }
    } catch {
        // output schema is optional; ignore anything not serializable
    }

    const {title, titles} = parseTitles(
        tagsOf(cand.jsdocNode)
            .filter((t) => t.tagName.escapedText === 'title')
            .map(tagText),
        (level, message) => push(level, `@tool ${cand.name}: ${message}`)
    )

    const mutates = parseMutates(tagText(tagNamed(cand.jsdocNode, 'mutates')))
    const confirmTag = tagNamed(cand.jsdocNode, 'confirm')
    const confirmation: ConfirmationPolicy =
        parseConfirm(tagText(confirmTag)) ??
        (mutates === 'none' ? 'never' : 'always')

    return {
        name: toSnake(cand.name),
        description,
        ...(title ? {title} : {}),
        ...(titles ? {titles} : {}),
        inputSchema,
        outputSchema,
        paramOrder,
        entry,
        export: cand.name,
        mutates,
        confirmation,
    }
}

// writeCell → write_cell. A run of capitals is not split (parseURL →
// parse_url, URLParser → urlparser); no "__" check is made.
function toSnake(name: string): string {
    return name
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[-\s]+/g, '_')
        .toLowerCase()
}

// ---- Module-level skill ----------------------------------------------------

/**
 * Scan every `/** ... *␟/` block in the file, not just those attached to a
 * declaration. A module-level skill annotation typically floats near the top,
 * separated by a blank line, so TS attaches it to no node — a raw-comment scan
 * finds it regardless of placement.
 */
// `parseIsolatedJSDocComment` is exported at runtime but marked @internal, so
// it is missing from the public typings — declared here rather than cast at
// the call. If a TypeScript upgrade drops it, `check`/`build` fail loudly.
const parseIsolatedJSDocComment = (
    ts as unknown as {
        parseIsolatedJSDocComment(
            content: string,
            start: number,
            length: number
        ): {jsDoc: ts.JSDoc} | undefined
    }
).parseIsolatedJSDocComment

function scanJsDocBlocks(sf: ts.SourceFile): ts.JSDoc[] {
    const text = sf.getFullText()
    const blocks: ts.JSDoc[] = []
    const re = /\/\*\*[\s\S]*?\*\//g
    let m: RegExpExecArray | null
    while ((m = re.exec(text))) {
        const parsed = parseIsolatedJSDocComment(m[0], 0, m[0].length)
        if (parsed?.jsDoc) blocks.push(parsed.jsDoc)
    }
    return blocks
}

function jsDocTag(doc: ts.JSDoc, name: string): ts.JSDocTag | undefined {
    return doc.tags?.find((t) => t.tagName.escapedText === name)
}

function extractSkill(sf: ts.SourceFile): ManifestSkill | undefined {
    for (const doc of scanJsDocBlocks(sf)) {
        const skillTag = jsDocTag(doc, 'logicianSkill')
        if (skillTag) {
            const skill: ManifestSkill = {description: tagText(skillTag)}
            const g = tagText(jsDocTag(doc, 'guidance'))
            if (g) skill.guidance = g
            return skill
        }
    }
    return undefined
}

// ---- AI roles --------------------------------------------------------------

/**
 * A role hangs off the declaration of its REPLY type, because that is the only
 * part of it with a code form. `collectCandidates` above walks functions; roles
 * need interfaces and type aliases, which it does not visit.
 */
interface RoleCandidate {
    decl: ts.InterfaceDeclaration | ts.TypeAliasDeclaration
    name: string
    exported: boolean
}

function collectRoleCandidates(sf: ts.SourceFile): RoleCandidate[] {
    const out: RoleCandidate[] = []
    for (const stmt of sf.statements) {
        if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt))
            out.push({
                decl: stmt,
                name: stmt.name.text,
                exported: isExported(stmt),
            })
    }
    return out
}

function extractRole(
    cand: RoleCandidate,
    roleTag: ts.JSDocTag,
    checker: ts.TypeChecker,
    diags: Diagnostic[]
): ManifestRole | undefined {
    const file = cand.decl.getSourceFile().fileName
    const line = lineOf(cand.decl)
    const err = (message: string) =>
        diags.push({level: 'error', message, file, line})

    const name = tagText(roleTag)
    if (!name) {
        err(`@aiRole on "${cand.name}" needs a name, e.g. "@aiRole opponent"`)
        return undefined
    }
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
        err(`role name "${name}" must be kebab-case (a-z, 0-9, "-")`)
        return undefined
    }
    if (!cand.exported) {
        err(
            `"${cand.name}" carries @aiRole ${name} but is not exported — the ` +
                `generated role map has to reference it by name`
        )
        return undefined
    }

    const system = tagText(tagNamed(cand.decl, 'system'))
    if (!system) {
        err(
            `@aiRole ${name} needs an @system telling the model who it is; ` +
                `nothing else in the manifest says what this craft will send`
        )
        return undefined
    }

    const replySchema = typeToSchema(
        checker.getTypeAtLocation(cand.decl.name),
        checker,
        cand.decl
    )
    if (replySchema.type !== 'object' || !replySchema.properties) {
        err(
            `@aiRole ${name}: "${cand.name}" must be an object shape the model ` +
                `can fill in — a bare ${String(
                    replySchema.type
                )} gives it nothing to answer with`
        )
        return undefined
    }

    return {name, system, replySchema, replyType: cand.name}
}

// ---- Entry -----------------------------------------------------------------

/**
 * Statically extract a craft's manifest. Reads files only — nothing is
 * executed or written. `tools.ts`, when present, is type-checked with the
 * craft's tsconfig (type errors themselves are not reported; only what blocks
 * the contract is).
 *
 * Errors reported as diagnostics include: missing craftId / non-kebab
 * craftId; neither tools.ts nor index.html; purity violations (see
 * ./purity.ts); a `@tool` that is not an exported named binding, lacks a
 * description, lacks a leading `ctx`, uses a destructured parameter or a type
 * `typeToSchema` rejects, or documents a `@param` that does not exist; tools
 * without a `@logicianSkill`; an `@aiRole` that is unnamed, non-kebab,
 * unexported, lacks `@system` or is not an object shape; roles without a
 * read-only tool; duplicate tool or role names. Missing `@param` docs are
 * warnings.
 *
 * Throws when `root` has no package.json or it is not valid JSON. Also
 * throws when an `@aiRole` reply type contains something `typeToSchema`
 * rejects: unlike tool parameters, that SchemaError is not turned into a
 * diagnostic.
 */
export function extract(root: string): ExtractResult {
    const paths = resolveCraft(root)
    const diags: Diagnostic[] = []
    const id = readIdentity(paths, diags)

    if (!paths.toolsTs && !paths.indexHtml)
        diags.push({
            level: 'error',
            message: 'a craft needs at least one of tools.ts or index.html',
            file: paths.root,
        })

    const manifest: CraftManifest = {
        schemaVersion: 1,
        craftId: id.craftId,
        version: id.version,
        label: id.label,
        hostApi: id.hostApi,
    }
    if (id.labels) manifest.labels = id.labels
    if (id.unlisted) manifest.unlisted = true
    if (id.requires.length) manifest.requires = id.requires
    if (id.description) manifest.description = id.description
    if (id.publisher) manifest.publisher = id.publisher
    if (paths.indexHtml) manifest.url = 'index.html'
    if (paths.runtimeTs) manifest.rtJs = 'runtime.js'

    if (paths.toolsTs) {
        const program = createProgram(paths.toolsTs, paths.root)
        const checker = program.getTypeChecker()
        const sf = program.getSourceFile(paths.toolsTs)
        if (!sf) {
            diags.push({
                level: 'error',
                message: `could not load ${paths.toolsTs}`,
                file: paths.toolsTs,
            })
            return {manifest, diagnostics: diags}
        }

        diags.push(...lintPurity(sf))

        const tools: ManifestTool[] = []
        for (const cand of collectCandidates(sf)) {
            const toolTag = tagNamed(cand.jsdocNode, 'tool')
            if (!toolTag) continue
            const tool = extractTool(cand, toolTag, checker, 'tools.js', diags)
            if (tool) tools.push(tool)
        }

        const skill = extractSkill(sf)
        if (tools.length && !skill)
            diags.push({
                level: 'error',
                message:
                    'tools.ts exposes @tool functions but has no module-level ' +
                    '@logicianSkill describing when to use this craft',
                file: paths.toolsTs,
            })

        const roles: ManifestRole[] = []
        for (const cand of collectRoleCandidates(sf)) {
            const roleTag = tagNamed(cand.decl, 'aiRole')
            if (!roleTag) continue
            const role = extractRole(cand, roleTag, checker, diags)
            if (role) roles.push(role)
        }

        // A role's whole point is that the model reads the craft's state for
        // itself; with no read tool to reach for, it can only guess.
        if (roles.length && !tools.some((t) => t.mutates === 'none'))
            diags.push({
                level: 'error',
                message:
                    'this craft declares an @aiRole but exports no read-only ' +
                    '@tool, so the model would have nothing to read',
                file: paths.toolsTs,
            })

        if (skill) manifest.skill = skill
        if (tools.length) manifest.tools = tools
        if (roles.length) manifest.roles = roles

        // Duplicate tool names collide in the LLM namespace.
        const seen = new Set<string>()
        for (const t of tools) {
            if (seen.has(t.name))
                diags.push({
                    level: 'error',
                    message: `duplicate tool name "${t.name}"`,
                    file: paths.toolsTs,
                })
            seen.add(t.name)
        }

        // Duplicate role names make `ask(name)` ambiguous.
        const seenRoles = new Set<string>()
        for (const r of roles) {
            if (seenRoles.has(r.name))
                diags.push({
                    level: 'error',
                    message: `duplicate role name "${r.name}"`,
                    file: paths.toolsTs,
                })
            seenRoles.add(r.name)
        }
    }

    return {manifest, diagnostics: diags}
}
