import React from 'react'
import {createRoot} from 'react-dom/client'
import './index.scss'
// Permission patch must be imported BEFORE the engine is initialized
// so that WorkbookClient.prototype is wrapped before any instance is created.
import '@/core/permissions/patch'
import App from './App'
import {EngineProvider} from '@/core/engine/provider'
import {initEngine} from '@/core/engine'
import {isTauri} from '@/core/tauri'
import {installCraftStorageBackend} from '@/core/craft-storage'
import {initCraftRegistry} from '@/core/craft-packages'
import {autoInstallCrafts} from '@/core/craft-packages/auto-install'
import './core/i18n/i18n'
import 'logisheets-engine/style.css'
import {AppTheme, installTokens} from '@/ui/theme'

// Before anything renders: stylesheets and the engine read these.
installTokens()

// Pick the device-scoped craft-storage backend (localStorage / Tauri app-data)
// before any craft iframe can mount.
installCraftStorageBackend()

// The craft list (bundled + installed) is fixed before anything renders;
// installing or uninstalling a craft takes effect on the next reload. On the
// first online start, the distribution's registry crafts are installed first
// so they are already in that list.
//
// The desktop app has no browser around the grid to claim Ctrl+T, Ctrl+9 or
// Ctrl+=/-, so it takes Excel's bindings for them; the web build keeps the
// browser-safe set.
Promise.all([
    initEngine({keymap: isTauri() ? 'excel' : 'web'}),
    autoInstallCrafts().then(initCraftRegistry),
]).then(async ([engine]) => {
    const root = createRoot(document.getElementById('root') as HTMLElement)

    root.render(
        <React.StrictMode>
            <AppTheme>
                <EngineProvider engine={engine}>
                    <App />
                </EngineProvider>
            </AppTheme>
        </React.StrictMode>
    )
})
