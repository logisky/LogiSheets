import {ThemeProvider} from '@mui/material/styles'
import type {ReactNode} from 'react'
import './fonts'
import {appTheme} from './mui-theme'

export {appTheme} from './mui-theme'
export {mergeSx} from './merge-sx'
export {installTokens, tokens} from './tokens'

/** Everything that renders UI goes inside this. */
export const AppTheme = ({children}: {children: ReactNode}) => (
    <ThemeProvider theme={appTheme}>{children}</ThemeProvider>
)
