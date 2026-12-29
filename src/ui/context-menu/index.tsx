import Menu, {type MenuProps} from '@mui/material/Menu'
import MenuItem, {type MenuItemProps} from '@mui/material/MenuItem'
import ListItemIcon from '@mui/material/ListItemIcon'
import ListItemText from '@mui/material/ListItemText'
import Typography from '@mui/material/Typography'
import type {ReactNode} from 'react'
import type {SxProps, Theme} from '@mui/material/styles'
import {useHostDocument} from '@/ui/popout-window'
import {mergeSx, tokens} from '@/ui/theme'

/**
 * The app's right-click / context menus: one width, uniform item metrics and
 * a single icon convention (an icon from `@/ui/icons` in a fixed slot, red
 * for destructive actions). The paper, hover and type come from the theme,
 * so these and plain MUI menus (File, selects) match.
 *
 * Use `<ContextMenu>` in place of MUI `<Menu>` and `<ContextMenuItem>` for its
 * items. Both forward all MUI props and merge any caller `sx`, so per-menu
 * behaviour (positioning, hover submenus, transitions) is preserved.
 */

const paperSx: SxProps<Theme> = {
    minWidth: 212,
    '& .MuiDivider-root': {my: 0.75},
}

const itemSx: SxProps<Theme> = {
    gap: 1.25,
    '& .MuiListItemIcon-root': {
        minWidth: 0,
        color: 'text.secondary',
        '& > svg': {fontSize: 18},
    },
    '& .MuiListItemText-primary': {font: 'inherit'},
}

const dangerSx: SxProps<Theme> = {
    color: 'error.main',
    '& .MuiListItemIcon-root': {color: 'error.main'},
    '&:hover, &.Mui-focusVisible': {
        backgroundColor: tokens.color.warningTint,
    },
}

/** MUI `<Menu>` pre-styled for context menus. Pass menu props as usual. */
export function ContextMenu({
    slotProps,
    MenuListProps,
    container,
    ...props
}: MenuProps) {
    // See Dialog: open in the caller's window, not the global document.
    const hostDoc = useHostDocument()
    const paper = (slotProps?.paper ?? {}) as {sx?: SxProps<Theme>}
    return (
        <Menu
            disableScrollLock
            container={container ?? hostDoc.body}
            transformOrigin={{vertical: 'top', horizontal: 'left'}}
            {...props}
            slotProps={{
                ...slotProps,
                paper: {...paper, sx: mergeSx(paperSx, paper.sx)},
            }}
            MenuListProps={{
                autoFocusItem: false,
                ...MenuListProps,
            }}
        />
    )
}

export interface ContextMenuItemProps extends MenuItemProps {
    /**
     * Leading icon — an element from `@/ui/icons`. Provide one on every item
     * in a menu so their labels stay aligned; for a "no glyph" row (e.g. a
     * toggle's unselected state) pass a hidden icon rather than omitting it.
     */
    icon?: ReactNode
    /** Destructive action styling (red text + icon). */
    danger?: boolean
    /** The keys that do the same, shown at the right edge. */
    shortcut?: string
}

/** MUI `<MenuItem>` with a fixed icon slot + label, pre-styled to match. */
export function ContextMenuItem({
    icon,
    danger,
    shortcut,
    children,
    sx,
    ...props
}: ContextMenuItemProps) {
    return (
        <MenuItem
            {...props}
            sx={mergeSx(danger ? mergeSx(itemSx, dangerSx) : itemSx, sx)}
        >
            {icon !== undefined && <ListItemIcon>{icon}</ListItemIcon>}
            <ListItemText>{children}</ListItemText>
            {shortcut && (
                <Typography variant="body2" color="text.secondary">
                    {shortcut}
                </Typography>
            )}
        </MenuItem>
    )
}
