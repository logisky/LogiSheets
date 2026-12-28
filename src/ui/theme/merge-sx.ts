import type {SxProps, Theme} from '@mui/material/styles'

/**
 * Lay a caller's `sx` over a wrapper's own. Object, array and function forms
 * are all normalised to the array MUI accepts; the caller wins.
 */
export const mergeSx = (
    base: SxProps<Theme>,
    extra: SxProps<Theme> | undefined
): SxProps<Theme> => [
    ...(Array.isArray(base) ? base : [base]),
    ...(Array.isArray(extra) ? extra : extra != null ? [extra] : []),
]
