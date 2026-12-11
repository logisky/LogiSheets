/**
 * Authoring types for craft `tools.ts` files — the
 * `logisheets-craftsmith/authoring` subpath. Types only (no runtime code);
 * craft sources import it with `import type`.
 *
 * Covers the three craft faces: tools (`SkillCtx`), the headless runtime
 * (`CraftRuntime`, below) and asking the AI (`CraftAi`, below). The generated
 * `craft-roles.d.ts` imports `CraftAi` from here.
 *
 * A tool is a plain exported function whose first parameter is the host-injected
 * `SkillCtx`. `craftsmith` reads the rest of the signature to build the tool's
 * JSON-Schema input; the `ctx` parameter is never exposed to the LLM.
 *
 * This mirrors `logician`'s `ToolContext` (packages/logician/src/tool.ts) but is
 * declared here so a craft can depend on `craftsmith` alone, without pulling in
 * the whole agent engine. The two are kept structurally compatible on purpose.
 *
 * Annotations (JSDoc, read statically by `craftsmith` — no runtime decorators):
 *
 *   // module-level, once per craft — becomes manifest.skill
 *   /** @logicianSkill <when to use this craft>
 *    *  @guidance <optional prompt fragment injected on use> *␟/
 *
 *   // per exported function — becomes one manifest tool
 *   /** @tool <one-line description>
 *    *  @title <short name people see>      (optional; one per language,
 *    *  @title [zh-CN] <...>                 `[lang]` naming all but English)
 *    *  @param name <description>
 *    *  @mutates none|temp|true      (default: none)
 *    *  @confirm never|once|always|destructive
 *    *    (default: never if @mutates none, else always) *␟/
 *   export async function doThing(ctx: SkillCtx, a: string, b: number) { … }
 *
 *   // on an exported interface / type alias — becomes one manifest role
 *   /** @aiRole <kebab-name>
 *    *  @system <system prompt> *␟/
 *
 * Rules `craftsmith check` enforces on tools.ts: `ctx` first (named `ctx` or
 * typed `*Ctx` / `*Context`); remaining params are plain named (not
 * destructured) and of JSON-mappable types (primitives, literal-union enums,
 * arrays, object shapes); no top-level expression statements (code that runs
 * at import) and no `window` / `document` / `globalThis` / `localStorage` / `sessionStorage` /
 * `navigator`. Tag values are whitespace-collapsed to one line. An unknown
 * `@mutates` value silently means `none`; an unknown `@confirm` value falls
 * back to the default.
 */

/** Minimal workbook surface a tool may call. The host injects the real client;
 *  it is structurally the LogiSheets `Client` (logisheets-web). Sheet, row
 *  and column indices are 0-based. Engine failures come back as an
 *  error-message value, not a rejection — check results. */
export interface SkillWorkbook {
    handleTransaction(req: {
        transaction: {
            payloads: readonly unknown[]
            undoable: boolean
            temp: boolean
        }
    }): Promise<unknown>
    getCell(req: {sheetIdx: number; row: number; col: number}): Promise<unknown>
    getAllSheetInfo(): Promise<unknown>
    [method: string]: unknown
}

/** Scoped read/write of THIS craft's persisted state (opaque JSON, same blob as
 *  `window.getCraftState()`/`setCraftState()`). Present only when the host wired
 *  a craftState provider; a tool that uses it should degrade gracefully if absent. */
export interface CraftStateAccess {
    get(): string | undefined
    set(json: string): void
}

/** Context passed to every tool as its first argument. Host-injected; excluded
 *  from the tool's LLM-facing input schema. */
export interface SkillCtx {
    /** The active, permission-scoped workbook client. */
    workbook: SkillWorkbook
    /** Fires if the user cancels the in-flight turn. */
    signal: AbortSignal
    /** Ask the user to confirm; resolves true if approved. */
    confirm: (message: string, detail?: unknown) => Promise<boolean>
    /** Emit a progress / log line into the chat transcript. */
    log: (msg: string) => void
    /** This craft's persisted state, scoped to this craft. Optional. */
    craftState?: CraftStateAccess
}

/* ===========================================================================
 * Runtime authoring (runtime.ts) — the headless "runtime" face of a craft.
 * ===========================================================================
 * A craft's runtime.ts runs WITHOUT a UI. A host (the Node runtime, the
 * collaboration server) reconstructs it from the workbook's saved craft state
 * and calls lifecycle hooks around each JSON-RPC exchange. Author it as a
 * default export:
 *
 *   import type {CraftRuntime} from 'logisheets-craftsmith/authoring'
 *   export default { onLoad, onRequest, onResponse } satisfies CraftRuntime<MyState>
 *
 * These mirror logisheets-core's CraftRuntime (packages/core/src/craft/*) so a
 * craft can depend on craftsmith alone.
 */

/** logisheets-web's error envelope. A hook returns this to signal failure. */
export interface ErrorMessage {
    msg: string
    ty: number
}

/** A hook's outcome: the value on success, or an {@link ErrorMessage}. */
export type Result<T> = T | ErrorMessage

/** A hook may run async engine ops, so it may return a value or a promise. */
export type MaybePromise<T> = T | Promise<T>

/** A craft's persisted state — always a JSON object. Narrow it with your own type. */
export type CraftState = Record<string, unknown>

/** JSON-RPC 2.0 request envelope a runtime sees in `onRequest`. */
export interface JsonRpcRequest {
    jsonrpc: '2.0'
    id?: string | number | null
    method: string
    params?: unknown
}

/** JSON-RPC 2.0 error object. */
export interface JsonRpcError {
    code: number
    message: string
    data?: unknown
}

/** JSON-RPC 2.0 response envelope a runtime sees in `onResponse`. */
export interface JsonRpcResponse {
    jsonrpc: '2.0'
    id: string | number | null
    result?: unknown
    error?: JsonRpcError
}

/** Why a cell failed validation (returned from `onValidate`). */
export type ViolationKind =
    'failed' | 'error' | 'required' | 'duplicate' | 'membership'

/** One cell that failed its validation rule. */
export interface Violation {
    sheetIdx: number
    row: number
    col: number
    formula?: string
    kind: ViolationKind
    message: string
}

/**
 * The headless logic of a craft. The host reconstructs it from saved state and
 * fires these hooks around a single JSON-RPC exchange, in order:
 *
 *   onLoad      once, when the workbook is opened — rehydrate from state
 *   onRequest   a request's inputs are about to be applied
 *   onValidate  inputs are now in place; check them BEFORE the response is read
 *   onResponse  the response has been produced and is about to be returned
 *
 * `S` is your state shape; `W` is the workbook handle (defaults to the same
 * {@link SkillWorkbook} surface your tools use). Every hook returns a
 * {@link Result}: a plain value / `undefined` on success, or an
 * {@link ErrorMessage} to reject. `onValidate` is optional (omit it if the craft
 * has no validation); a non-empty violation list tells the host to reject the
 * request and roll the inputs back.
 */
export interface CraftRuntime<
    S extends CraftState = CraftState,
    W = SkillWorkbook,
> {
    onLoad: (s: S, wb: W) => MaybePromise<Result<void>>
    onRequest: (req: JsonRpcRequest, s: S, wb: W) => MaybePromise<Result<void>>
    onValidate?: (s: S, wb: W) => MaybePromise<Result<readonly Violation[]>>
    onResponse: (
        resp: JsonRpcResponse,
        s: S,
        wb: W
    ) => MaybePromise<Result<void>>
}

// ---- Asking the AI (the craft→AI direction) --------------------------------

/**
 * A question this craft can put to a model, declared on the interface that
 * describes the reply:
 *
 *   /** @aiRole opponent
 *    *  @system You play chess as Black. Read the position with the tools
 *    *    available to you, then answer by calling `reply` with one legal
 *    *    move in UCI. *␟/
 *   export interface OpponentMove { uci: string; comment?: string }
 *
 * `craftsmith build` turns that into a manifest role and emits
 * `craft-roles.d.ts`, which types `window.craftAi` with your role names.
 *
 * While answering, the model may call this craft's own `@mutates none` tools
 * to read whatever it needs — it is not handed a serialized state blob. It
 * gets no mutating tool and no workbook surface: it gathers, the craft acts.
 */
export type AiUnavailable = 'no-key' | 'denied' | 'offline' | 'unsupported'

export type AiAvailability = {ok: true} | {ok: false; reason: AiUnavailable}

export interface AskOpts {
    /** Which tier the host should spend on. Default `'default'`. */
    tier?: 'fast' | 'default'
    signal?: AbortSignal
}

/**
 * Injected on `window` as `craftAi`, for a craft whose manifest declares at
 * least one role. `Roles` is the generated map from `craft-roles.d.ts`.
 */
export interface CraftAi<Roles = Record<string, unknown>> {
    /** Whether a model is reachable. Check before offering the feature. */
    available(): Promise<AiAvailability>
    /**
     * Ask one declared role a question. `input` is the question, not the
     * state — the model reads state through this craft's tools.
     *
     * Rejects rather than resolving a partial answer: on an undeclared role,
     * an unavailable model, an aborted `signal`, or a reply that never fits
     * the role's schema. Check `available()` first.
     */
    ask<K extends keyof Roles & string>(
        role: K,
        input: string,
        opts?: AskOpts
    ): Promise<Roles[K]>
    /**
     * Ask the host to open its LLM setup, when `available()` came back
     * `{ok: false, reason: 'no-key'}` and you want to offer a way out.
     *
     * Takes nothing, returns nothing, and tells you nothing: a craft never
     * sees a key. Re-check `available()` afterwards — the user may have
     * closed the dialog without doing anything.
     */
    configure(): void
}
