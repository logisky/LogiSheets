const PPI = 96

export function pxToPt(px: number): number {
    return Math.round(((px * 72) / PPI) * 100) / 100
}

export function pxToWidth(px: number): number {
    return px / 7
}
