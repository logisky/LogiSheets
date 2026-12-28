import {Font, CtFontName, CtUnderlineProperty} from 'logisheets-engine'
import {shallowCopy} from 'logisheets-core'
import {StandardColor} from './color'
const DEFAULT_FONT_SIZE = 10

export class StandardFont implements Font {
    static from(font: Font): StandardFont {
        const f = new StandardFont()
        if (font.color === null) f.standardColor = StandardColor.from(0, 0, 0)
        else f.standardColor = StandardColor.fromCtColor(font.color)
        shallowCopy(font, f)
        if (font.sz === 0) f.sz = DEFAULT_FONT_SIZE
        return f
    }

    name: CtFontName = {val: 'Arial'}
    underline?: CtUnderlineProperty
    standardColor = StandardColor.from(0, 0, 0, 1)
    bold = false
    sz = 10
    condense = false
    italic = false
    outline = false
    shadow = false
    strike = false
    extend = false
}
