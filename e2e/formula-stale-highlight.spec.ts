import {test, expect} from '@playwright/test'

/**
 * Token highlights come back from the engine asynchronously. When the text has
 * changed meanwhile (a commit empties the formula bar), they describe text
 * that is gone: applied anyway, they pointed past the end of the document and
 * the next edit threw a RangeError that took the whole app down.
 *
 * The editor is mounted by itself, off the dev server's own module, so the
 * test decides when the answer arrives.
 */
test('highlights that arrive after the text changed are dropped', async ({
    page,
}) => {
    await page.goto('/?lang=en')
    const result = await page.evaluate(async () => {
        const url = '/packages/formula-editor/src/lib/index.ts'
        const {createFormulaEditor} = await import(/* @vite-ignore */ url)
        const host = document.createElement('div')
        document.body.append(host)

        let answer: (info: unknown) => void = () => {}
        const editor = createFormulaEditor(host, {
            value: '=A1+A2',
            // Held back until the text has been cleared.
            getDisplayUnits: () => new Promise((r) => (answer = r)),
        })
        editor.setValue('')
        answer({
            cellRefs: [],
            tokenUnits: [{tokenType: 'funcName', start: 0, end: 2}],
        })
        await new Promise((r) => setTimeout(r, 0))
        try {
            editor.setValue('hello')
            return editor.getView().state.doc.toString()
        } catch (e) {
            return String(e)
        } finally {
            editor.destroy()
            host.remove()
        }
    })
    expect(result).toBe('hello')
})
