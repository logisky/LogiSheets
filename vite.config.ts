import {defineConfig} from 'vite'
import react from '@vitejs/plugin-react'
import checker from 'vite-plugin-checker'
import * as path from 'path'
import * as fs from 'fs'

// Which crafts the panel offers is driven by crafts.config.json + the
// CRAFT_DIST env var (default: "default"). See crafts.config.json. (Mirrors
// what the old webpack config injected via DefinePlugin.)
//
// `dev` additionally admits the registry's `devOnly` crafts (the debugger).
// Gating here rather than in the app means a production bundle has no trace of
// them: they never reach `__CRAFT_TOOLS__`, so there is no entry to hide and
// no dead code to strip. scripts/craft-dist.mjs applies the same filter, which
// is what keeps their files out of dist/.
function resolveCraftTools(dev: boolean): {
    tools: {label: Record<string, string>; value: string}[]
    defaultCraft: string
    locale: string
    reservedIds: string[]
    autoInstall: string[]
    registryUrl: string
} {
    const cfg = JSON.parse(
        fs.readFileSync(path.resolve(__dirname, 'crafts.config.json'), 'utf8')
    )
    const name = process.env.CRAFT_DIST || 'default'
    const dist = cfg.distributions[name] ?? cfg.distributions.default
    const selected: string[] =
        dist.crafts === 'all' ? Object.keys(cfg.registry) : dist.crafts
    const dirs = selected.filter((d: string) => !cfg.registry[d]?.devOnly)
    if (dev) {
        // Appended, never inserted, so a dev build's craft order matches
        // production's and the debugger is simply the last entry.
        dirs.push(
            ...Object.keys(cfg.registry).filter(
                (d: string) => cfg.registry[d].devOnly
            )
        )
    }
    // A distribution's locale is the app's DEFAULT language. Every spelling of
    // a craft's panel label ships, though, because the user can switch language
    // at runtime — resolving the label here would freeze the craft list in the
    // language the build was made for while the rest of the UI moved.
    const locale: string = dist.locale ?? 'en'
    const labelsFor = (d: string): Record<string, string> => {
        const l = cfg.registry[d]?.label
        // A bare string is one name for every language.
        if (typeof l === 'string') return {en: l}
        return (l as Record<string, string>) ?? {en: d}
    }
    const tools = dirs.map((d: string) => ({
        label: labelsFor(d),
        value: `/${d}/index.html`,
    }))
    const defaultCraft = dist.defaultCraft
        ? `/${dist.defaultCraft}/index.html`
        : (tools[0]?.value ?? '/factory-simulator-en/index.html')
    // Every bundled id, in any distribution: an installed craft may not take
    // one (see reservedCraftIds in src/core/craft-packages).
    const reservedIds = Object.keys(cfg.registry)
    // Registry crafts the app installs on its first online start (see
    // src/core/craft-packages/auto-install.ts). The dev server adds the
    // dev-only ones, the way it adds devOnly bundled crafts above.
    const autoInstall: string[] = [
        ...(dist.install ?? []),
        ...(dev ? (cfg.devInstall ?? []) : []),
    ]
    const registryUrl: string = cfg.craftRegistry ?? ''
    return {tools, defaultCraft, locale, reservedIds, autoInstall, registryUrl}
}

export default defineConfig(({command}) => {
    const craft = resolveCraftTools(command === 'serve')
    return {
        plugins: [
            react(),
            // Type-check in dev + build (parity with the old
            // ForkTsCheckerWebpackPlugin).
            checker({typescript: {tsconfigPath: './tsconfig.json'}}),
        ],
        resolve: {
            alias: [
                {find: '@', replacement: path.resolve(__dirname, 'src')},
                // Exact matches (the `$` in the old webpack alias) so subpath
                // imports aren't swallowed.
                {
                    find: /^logisheets-formula-editor$/,
                    replacement: path.resolve(
                        __dirname,
                        'packages/formula-editor/src/lib/index.ts'
                    ),
                },
                {
                    find: /^logisheets-formula-editor\/inline$/,
                    replacement: path.resolve(
                        __dirname,
                        'packages/formula-editor/src/lib/inline.ts'
                    ),
                },
            ],
        },
        define: {
            __CRAFT_TOOLS__: JSON.stringify(craft.tools),
            __DEFAULT_CRAFT__: JSON.stringify(craft.defaultCraft),
            __RESERVED_CRAFT_IDS__: JSON.stringify(craft.reservedIds),
            __CRAFT_AUTO_INSTALL__: JSON.stringify(craft.autoInstall),
            __CRAFT_REGISTRY_URL__: JSON.stringify(craft.registryUrl),
            // The dev server lists `unlisted` registry crafts (the debugger)
            // in Browse, the way it offers devOnly bundled crafts.
            __SHOW_UNLISTED_CRAFTS__: JSON.stringify(command === 'serve'),
            __APP_LOCALE__: JSON.stringify(craft.locale),
            // The engine this build runs, to refuse following a session
            // whose transactions another engine version made.
            __ENGINE_VERSION__: JSON.stringify(
                JSON.parse(
                    fs.readFileSync(
                        path.resolve(__dirname, 'packages/web/package.json'),
                        'utf8'
                    )
                ).version
            ),
        },
        // PORT env keeps the contract the webpack dev server had (Playwright
        // e2e passes PORT=<n>).
        server: {port: Number(process.env.PORT) || 4200},
        build: {
            outDir: 'dist',
            // The prebuilt logisheets-engine bundle is ~19MB (it inlines its
            // worker + WASM as data URIs), so silence the chunk-size warning.
            chunkSizeWarningLimit: 30000,
            // Keep the engine's ~7MB WASM data-URI INLINED. If rollup extracts
            // it to a /assets/*.wasm file, the engine's inlined Web Worker (a
            // blob: URL) can't resolve the rewritten asset path against its
            // blob import.meta.url, so the worker's WASM never loads and the
            // grid renders in a broken/partial state. Inlining (like the old
            // webpack `parser:{url:false}`) keeps the data URI intact.
            assetsInlineLimit: 20_000_000,
            rolldownOptions: {
                output: {
                    // Keep function/class names through minification. The
                    // prebuilt engine's inlined Web Worker relies on names
                    // surviving; default identifier mangling breaks its
                    // rendering in the production build. This was
                    // `esbuild.keepNames` before Vite 8, which now ignores
                    // that option without a warning.
                    keepNames: true,
                },
            },
        },
        // Don't let esbuild's dep pre-bundler touch the giant engine bundle
        // (its inlined ~8MB data-URI WASM tripped webpack; skip pre-bundling it
        // and let the browser resolve the data: URL itself).
        optimizeDeps: {exclude: ['logisheets-engine']},
    }
})
