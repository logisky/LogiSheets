import MuiDialog, {type DialogProps} from '@mui/material/Dialog'
import MuiDialogActions, {
    type DialogActionsProps,
} from '@mui/material/DialogActions'
import MuiDialogContent, {
    type DialogContentProps,
} from '@mui/material/DialogContent'
import MuiDialogContentText, {
    type DialogContentTextProps,
} from '@mui/material/DialogContentText'
import MuiDialogTitle, {type DialogTitleProps} from '@mui/material/DialogTitle'
import type {SxProps, Theme} from '@mui/material/styles'
import {useHostDocument} from '@/ui/popout-window'
import {mergeSx, tokens} from '@/ui/theme'

/**
 * The app's one dialog look — use these instead of MUI's `Dialog*`
 * components (ESLint enforces it outside this file): white paper with a
 * hairline, a serif title, and a row of tall buttons where the primary one is
 * green (`variant="contained"`) and the rest are light.
 *
 * Buttons, inputs and tabs inside get their look from the theme
 * (`@/ui/theme`); only what is particular to a dialog is here.
 *
 * Drop-in: same names and props as MUI's. Caller `sx` (and `PaperProps.sx`)
 * is merged AFTER the shared styles, so a dialog can still set its own size
 * or padding.
 */

const {color, radius, shadow} = tokens

const paperSx: SxProps<Theme> = {
    borderRadius: radius.dialog,
    border: `1px solid ${color.line}`,
    boxShadow: shadow.dialog,
}

// Paper styles go through `PaperProps` (no caller here uses
// `slotProps.paper`): MUI 6 reads one or the other, not a merge of both.
export function Dialog({PaperProps, container, ...props}: DialogProps) {
    // Open on the screen of the window the caller renders in (a pop-out, or
    // the main window) — MUI defaults to the global document.
    const hostDoc = useHostDocument()
    return (
        <MuiDialog
            {...props}
            container={container ?? hostDoc.body}
            PaperProps={{
                ...PaperProps,
                sx: mergeSx(paperSx, PaperProps?.sx),
            }}
        />
    )
}

const titleSx: SxProps<Theme> = {
    fontFamily: tokens.font.display,
    fontSize: 28,
    fontWeight: 400,
    lineHeight: '36px',
    px: 3.5,
    pt: 3,
    pb: 1.5,
}

export function DialogTitle({sx, ...props}: DialogTitleProps) {
    return <MuiDialogTitle {...props} sx={mergeSx(titleSx, sx)} />
}

const contentSx: SxProps<Theme> = {px: 3.5}

export function DialogContent({sx, ...props}: DialogContentProps) {
    return <MuiDialogContent {...props} sx={mergeSx(contentSx, sx)} />
}

const contentTextSx: SxProps<Theme> = {
    fontSize: 14,
    lineHeight: '20px',
    color: color.inkMuted,
}

export function DialogContentText({sx, ...props}: DialogContentTextProps) {
    return <MuiDialogContentText {...props} sx={mergeSx(contentTextSx, sx)} />
}

const actionsSx: SxProps<Theme> = {
    px: 3.5,
    pt: 1.5,
    pb: 3.5,
    gap: 1.25,
    '& > :not(style) ~ :not(style)': {ml: 0},
    '& .MuiButton-root': {height: 40, px: 2.5, fontSize: 14},
    // Beside the green one every other choice is a light button; a caller
    // writes a plain <Button> for "Cancel" and gets it.
    '& .MuiButton-text': {
        border: `1px solid ${color.line}`,
        backgroundColor: color.paper,
        '&:hover': {
            borderColor: color.lineStrong,
            backgroundColor: color.subtle,
        },
    },
}

export function DialogActions({sx, ...props}: DialogActionsProps) {
    return <MuiDialogActions {...props} sx={mergeSx(actionsSx, sx)} />
}
