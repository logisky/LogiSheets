import {createTheme} from '@mui/material/styles'
import {ChevronDownIcon} from '@/ui/icons'
import {tokens} from './tokens'

const {color, font, radius, shadow, motion} = tokens

// The design's button set, as MUI variants:
//   contained → primary (green)   outlined → light (white, hairline)
//   tonal     → active / soft     text     → ghost
declare module '@mui/material/Button' {
    interface ButtonPropsVariantOverrides {
        tonal: true
    }
}

const control = {
    textTransform: 'none',
    letterSpacing: 0,
} as const

/**
 * The app's MUI theme. How a stock MUI component looks is decided HERE, so a
 * call site picks a variant and a size and writes no colours of its own.
 */
export const appTheme = createTheme({
    palette: {
        primary: {
            main: color.greenContent,
            light: color.lineSelection,
            dark: color.greenContent,
            contrastText: color.onInk,
        },
        secondary: {main: color.inkMuted, contrastText: color.onInk},
        error: {main: color.warning, contrastText: color.onInk},
        warning: {main: color.warning, contrastText: color.onInk},
        success: {
            main: color.greenDeep,
            dark: color.greenContent,
            contrastText: color.onInk,
        },
        info: {main: color.blueSystem, contrastText: color.onInk},
        text: {
            primary: color.ink,
            secondary: color.inkMuted,
            disabled: color.inkFaint,
        },
        grey: {
            50: color.subtle,
            100: color.hover,
            200: color.line,
            300: color.lineStrong,
        },
        divider: color.line,
        background: {default: color.subtle, paper: color.paper},
        action: {
            hover: color.hover,
            selected: color.selection,
            disabled: color.inkFaint,
            disabledBackground: color.hover,
            focus: color.selection,
        },
    },
    shape: {borderRadius: 4},
    typography: {
        fontFamily: font.interface,
        button: {...control, fontWeight: 600},
        h5: {fontFamily: font.display, fontWeight: 400},
        h6: {fontFamily: font.display, fontWeight: 400, fontSize: '1.5rem'},
        subtitle1: {fontWeight: 600},
        subtitle2: {fontWeight: 600},
    },
    components: {
        MuiButtonBase: {defaultProps: {disableRipple: true}},
        MuiButton: {
            defaultProps: {disableElevation: true},
            styleOverrides: {
                root: {
                    ...control,
                    height: 36,
                    minWidth: 0,
                    padding: '0 16px',
                    borderRadius: radius.control,
                    fontSize: 13,
                    fontWeight: 600,
                    lineHeight: '20px',
                    whiteSpace: 'nowrap',
                    transition: `background ${motion.quick}, border-color ${motion.quick}, color ${motion.quick}`,
                    '&.Mui-focusVisible': {boxShadow: shadow.focus},
                },
                sizeSmall: {height: 28, padding: '0 10px', fontSize: 12.5},
                sizeLarge: {height: 44, padding: '0 20px', fontSize: 15},
                startIcon: {marginLeft: 0, marginRight: 6},
                endIcon: {marginRight: 0, marginLeft: 4},
            },
            variants: [
                {
                    props: {variant: 'contained'},
                    style: {
                        backgroundColor: color.greenSheet,
                        color: color.ink,
                        '&:hover': {backgroundColor: color.greenSheetHover},
                    },
                },
                {
                    props: {variant: 'contained', color: 'error'},
                    style: {
                        backgroundColor: color.warning,
                        color: color.onInk,
                        '&:hover': {
                            backgroundColor: color.warning,
                            opacity: 0.9,
                        },
                    },
                },
                {
                    props: {variant: 'outlined'},
                    style: {
                        borderColor: color.line,
                        backgroundColor: color.paper,
                        color: color.ink,
                        '&:hover': {
                            borderColor: color.lineStrong,
                            backgroundColor: color.subtle,
                        },
                    },
                },
                {
                    props: {variant: 'text'},
                    style: {
                        color: color.ink,
                        '&:hover': {backgroundColor: color.hover},
                    },
                },
                {
                    props: {variant: 'tonal'},
                    style: {
                        backgroundColor: color.greenTint,
                        color: color.greenContent,
                        '&:hover': {backgroundColor: color.lineSelection},
                    },
                },
                {
                    props: {variant: 'text', color: 'error'},
                    style: {
                        color: color.warning,
                        '&:hover': {backgroundColor: color.warningTint},
                    },
                },
                {
                    props: {variant: 'outlined', color: 'error'},
                    style: {
                        color: color.warning,
                        '&:hover': {
                            borderColor: color.warningLine,
                            backgroundColor: color.warningTint,
                        },
                    },
                },
            ],
        },
        MuiIconButton: {
            styleOverrides: {
                root: {
                    borderRadius: radius.control,
                    color: color.inkMuted,
                    transition: `background ${motion.quick}, color ${motion.quick}`,
                    '&:hover': {
                        backgroundColor: color.hover,
                        color: color.ink,
                    },
                    '&.Mui-disabled': {color: color.inkFaint},
                    '&.Mui-focusVisible': {boxShadow: shadow.focus},
                },
                sizeSmall: {width: 28, height: 28, padding: 0},
                // MUI marks an active toggle with color="primary": a filled
                // tint, so it is visible at a glance and not only by hue.
                colorPrimary: {
                    backgroundColor: color.greenTint,
                    color: color.greenContent,
                    '&:hover': {
                        backgroundColor: color.lineSelection,
                        color: color.greenContent,
                    },
                    '&.Mui-disabled': {backgroundColor: 'transparent'},
                },
                colorError: {
                    color: color.warning,
                    '&:hover': {
                        backgroundColor: color.warningTint,
                        color: color.warning,
                    },
                },
            },
        },
        MuiSvgIcon: {
            styleOverrides: {
                fontSizeSmall: {fontSize: 18},
                fontSizeMedium: {fontSize: 20},
            },
        },
        MuiPaper: {
            styleOverrides: {rounded: {borderRadius: radius.card}},
        },
        // Menus and the lists of selects: one popover look.
        MuiMenu: {
            styleOverrides: {
                paper: {
                    marginTop: 2,
                    border: `1px solid ${color.line}`,
                    borderRadius: radius.card,
                    boxShadow: shadow.popover,
                },
                list: {padding: 6},
            },
        },
        MuiPopover: {
            styleOverrides: {
                paper: {
                    border: `1px solid ${color.line}`,
                    boxShadow: shadow.popover,
                },
            },
        },
        MuiMenuItem: {
            styleOverrides: {
                root: {
                    minHeight: 34,
                    padding: '6px 10px',
                    borderRadius: radius.field,
                    fontSize: 13,
                    fontWeight: 500,
                    color: color.ink,
                    '&:hover, &.Mui-focusVisible': {
                        backgroundColor: color.selection,
                    },
                    '&.Mui-selected, &.Mui-selected:hover, &.Mui-selected.Mui-focusVisible':
                        {
                            backgroundColor: color.greenTint,
                            color: color.greenContent,
                        },
                    '& > .MuiSvgIcon-root': {color: color.inkMuted},
                },
            },
        },
        MuiTooltip: {
            styleOverrides: {
                tooltip: {
                    padding: '6px 10px',
                    borderRadius: radius.control,
                    backgroundColor: color.ink,
                    color: color.onInk,
                    fontSize: 12,
                    fontWeight: 500,
                    lineHeight: '16px',
                },
                arrow: {color: color.ink},
            },
        },
        MuiTabs: {
            styleOverrides: {
                root: {minHeight: 40},
                indicator: {
                    height: 3,
                    borderRadius: 1,
                    backgroundColor: color.greenDeep,
                },
            },
        },
        MuiTab: {
            styleOverrides: {
                root: {
                    ...control,
                    minHeight: 40,
                    minWidth: 0,
                    padding: '0 14px',
                    fontSize: 14,
                    fontWeight: 500,
                    color: color.inkMuted,
                    '&:hover': {color: color.ink},
                    '&.Mui-selected': {
                        color: color.greenContent,
                        fontWeight: 600,
                    },
                },
            },
        },
        MuiSelect: {
            // `displayEmpty`: with the label above, an unset select would look
            // blank instead of showing its "none" option.
            defaultProps: {IconComponent: ChevronDownIcon, displayEmpty: true},
            styleOverrides: {icon: {fontSize: 16, top: 'calc(50% - 8px)'}},
        },
        // Field labels stand above the field, always — not inside it until it
        // has a value. `shrink` is what keeps a placeholder visible beside a
        // label; the rest undoes MUI's floating position.
        MuiInputLabel: {
            defaultProps: {shrink: true},
            styleOverrides: {
                root: {
                    position: 'static',
                    transform: 'none',
                    maxWidth: '100%',
                    marginBottom: 6,
                    fontSize: 13,
                    fontWeight: 500,
                    lineHeight: '18px',
                    color: color.inkMuted,
                    '&.Mui-focused': {color: color.inkMuted},
                    '&.Mui-error': {color: color.warning},
                },
            },
        },
        MuiOutlinedInput: {
            styleOverrides: {
                root: {
                    borderRadius: radius.field,
                    backgroundColor: color.paper,
                    '&:hover .MuiOutlinedInput-notchedOutline': {
                        borderColor: color.lineStrong,
                    },
                    '&.Mui-focused .MuiOutlinedInput-notchedOutline': {
                        borderWidth: 1,
                        borderColor: color.greenDeep,
                    },
                    '&.Mui-focused': {boxShadow: shadow.focus},
                    '&.Mui-error .MuiOutlinedInput-notchedOutline': {
                        borderColor: color.warning,
                    },
                    '&.Mui-disabled .MuiOutlinedInput-notchedOutline': {
                        borderColor: color.line,
                    },
                },
                // No notch: the label sits above the field, not in its border.
                notchedOutline: {
                    top: 0,
                    borderColor: color.line,
                    '& legend': {display: 'none'},
                },
            },
        },
        MuiInputBase: {styleOverrides: {root: {fontSize: 14}}},
        MuiFormControlLabel: {
            styleOverrides: {label: {fontSize: 14, fontWeight: 500}},
        },
        MuiCheckbox: {
            styleOverrides: {
                root: {
                    color: color.lineStrong,
                    '&.Mui-checked, &.MuiCheckbox-indeterminate': {
                        color: color.greenContent,
                    },
                },
            },
        },
        MuiRadio: {styleOverrides: {root: {color: color.lineStrong}}},
        // A pill with the thumb inside it, at MUI's own outer sizes.
        MuiSwitch: {
            styleOverrides: {
                root: {padding: 8, '&.MuiSwitch-sizeSmall': {padding: 4}},
                track: {
                    borderRadius: 11,
                    backgroundColor: color.lineStrong,
                    opacity: 1,
                },
                thumb: {
                    width: 16,
                    height: 16,
                    boxShadow: 'none',
                    '.MuiSwitch-sizeSmall &': {width: 12, height: 12},
                },
                switchBase: {
                    padding: 11,
                    color: color.paper,
                    '.MuiSwitch-sizeSmall &': {padding: 6},
                    '&.Mui-checked': {color: color.paper},
                    '&.Mui-checked + .MuiSwitch-track': {
                        backgroundColor: color.greenDeep,
                        opacity: 1,
                    },
                },
            },
        },
        MuiToggleButton: {
            styleOverrides: {
                root: {
                    ...control,
                    borderColor: color.line,
                    color: color.inkMuted,
                    '&.Mui-selected, &.Mui-selected:hover': {
                        backgroundColor: color.greenTint,
                        color: color.greenContent,
                    },
                },
            },
        },
        MuiChip: {
            styleOverrides: {root: {borderRadius: radius.field}},
        },
        MuiBackdrop: {
            styleOverrides: {
                root: {
                    '&:not(.MuiBackdrop-invisible)': {
                        backgroundColor: color.backdrop,
                    },
                },
            },
        },
    },
})
