/**
 * The design tokens — the ONE place a colour, font, radius or shadow of the
 * app's chrome is written down. They come from the Figma file "LogiSheets —
 * Workspace UI & UX"; the names follow its variables (`color/ink/navy` is
 * `color.ink`, `color/green/sheet` is `color.greenSheet`, …).
 *
 * Two consumers, one source:
 *
 * - TypeScript (the MUI theme, `sx`, canvas painting) imports `tokens`;
 * - stylesheets use the same values as custom properties, `var(--ls-…)`,
 *   which `installTokens` puts on `:root`: `color.inkMuted` is
 *   `--ls-color-ink-muted`.
 *
 * Colours that are DATA rather than chrome — enum option colours, sheet tab
 * colours, conditional-format defaults — do not belong here.
 */
export const tokens = {
    color: {
        // Text and dark surfaces
        ink: '#00203e',
        inkMuted: '#475c6c',
        inkFaint: '#93a1ac',
        onInk: '#ffffff',
        onInkMuted: '#b8c5d0',
        inkLine: '#36516b',
        inkHover: '#16365a',

        // Surfaces
        paper: '#ffffff',
        subtle: '#f7f9f8',
        hover: '#eef2f1',
        selection: '#edf6ea',

        // Lines
        line: '#d9dee3',
        lineStrong: '#b9c4cc',
        lineSelection: '#bed5c9',

        // Green: `sheet` fills the primary action, `deep` draws lines and
        // indicators, `content` is text on light, `tint` is "active".
        greenSheet: '#94d288',
        greenSheetHover: '#83c676',
        greenDeep: '#01804c',
        greenContent: '#00603d',
        greenTint: '#e4f2de',

        // Blue marks what a system (Watson) made; never an action.
        blueSystem: '#193673',
        blueTint: '#e8ecf5',

        // Feedback
        warning: '#a33518',
        warningTint: '#fff0e7',
        warningLine: '#f0c9b6',

        // Changes waiting for review. One state, one colour, wherever it
        // shows up: the bar, the panel's pending section, the grid's marks.
        reviewInk: '#7a5200',
        reviewLine: '#e6c069',
        reviewMark: '#dfa93c',
        reviewTint: '#fdf6e3',
        reviewHover: '#f9ebc6',

        // Washes laid over cells
        selectionWash: 'rgba(1, 128, 76, 0.08)',
        warningWash: 'rgba(163, 53, 24, 0.1)',
        backdrop: 'rgba(0, 32, 62, 0.24)',
    },
    font: {
        // CJK families come after the Latin face, so digits and Latin text
        // keep the design's shapes inside Chinese sentences.
        interface:
            "'Instrument Sans Variable', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif",
        display:
            "'Instrument Serif', 'Songti SC', 'Noto Serif CJK SC', 'SimSun', Georgia, serif",
        data: "'JetBrains Mono Variable', ui-monospace, SFMono-Regular, Menlo, Consolas, 'PingFang SC', 'Microsoft YaHei', monospace",
    },
    radius: {
        control: '6px',
        field: '5px',
        card: '8px',
        dialog: '10px',
    },
    shadow: {
        raised: '0 2px 8px rgba(0, 32, 62, 0.1)',
        popover: '0 8px 24px rgba(0, 32, 62, 0.14)',
        dialog: '0 16px 48px rgba(0, 32, 62, 0.2)',
        focus: '0 0 0 2px rgba(1, 128, 76, 0.22)',
    },
    // The design's four curves: context shifts, in-place state, small
    // surfaces, dismissals.
    motion: {
        flow: '320ms cubic-bezier(0.16, 1, 0.3, 1)',
        state: '240ms cubic-bezier(0.2, 0.8, 0.2, 1)',
        quick: '200ms cubic-bezier(0.2, 0, 0, 1)',
        return: '200ms cubic-bezier(0.4, 0, 1, 1)',
    },
    size: {
        topRow: '48px',
        ribbon: '48px',
        editBar: '40px',
        sheetTabs: '44px',
        panelHeader: '56px',
        tool: '32px',
    },
} as const

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)

/** Every token as `[custom property, value]`. */
export function tokenVars(): [string, string][] {
    return Object.entries(tokens).flatMap(([group, values]) =>
        Object.entries(values).map(([name, value]): [string, string] => [
            `--ls-${group}-${kebab(name)}`,
            value,
        ])
    )
}

/**
 * The engine draws its own DOM (headers, selection, scrollbars) and is
 * themed from outside through `--logisheets-*` (see packages/engine/README).
 */
const engineVars: [string, string][] = [
    ['--logisheets-font', 'var(--ls-font-data)'],
    ['--logisheets-accent', 'var(--ls-color-green-deep)'],
    ['--logisheets-accent-wash', 'var(--ls-color-selection-wash)'],
    ['--logisheets-header-bg', 'var(--ls-color-subtle)'],
    ['--logisheets-header-text', 'var(--ls-color-ink-muted)'],
    ['--logisheets-header-hover', 'var(--ls-color-hover)'],
    ['--logisheets-header-selected-bg', 'var(--ls-color-green-tint)'],
    ['--logisheets-header-selected-text', 'var(--ls-color-green-content)'],
    ['--logisheets-line', 'var(--ls-color-line)'],
    ['--logisheets-freeze-line', 'var(--ls-color-ink-faint)'],
    ['--logisheets-surface', 'var(--ls-color-paper)'],
    ['--logisheets-text', 'var(--ls-color-ink)'],
    ['--logisheets-text-muted', 'var(--ls-color-ink-muted)'],
    ['--logisheets-tooltip-bg', 'var(--ls-color-ink)'],
    ['--logisheets-scroll-track', 'var(--ls-color-subtle)'],
    ['--logisheets-scroll-thumb', 'var(--ls-color-line-strong)'],
    ['--logisheets-scroll-thumb-hover', 'var(--ls-color-ink-faint)'],
]

/**
 * Put the tokens on `:root`. A plain <style> in <head>, so pop-out windows
 * pick it up with the other stylesheets they mirror.
 */
export function installTokens(doc: Document = document): void {
    const id = 'ls-tokens'
    const style = doc.getElementById(id) ?? doc.createElement('style')
    style.id = id
    style.textContent = `:root{${[...tokenVars(), ...engineVars]
        .map(([k, v]) => `${k}:${v}`)
        .join(';')}}`
    if (!style.isConnected) doc.head.prepend(style)
}
