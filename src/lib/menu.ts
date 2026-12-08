import { isTauriEnv } from './fs-adapter'
import { useStore } from '../store/store'

/**
 * The native macOS app menu. Tauri ships a stock one (About / Services /
 * Hide / Quit); this rebuilds it from the default and slots "Reload from
 * Disk ⌘R" and "Settings… ⌘," where macOS convention puts them, right under
 * About. Web builds have no app menu — the in-app shortcuts are the only
 * door there, and both are mirrored in App.tsx's key handler.
 */

let installed = false

export async function installAppMenu(): Promise<void> {
  if (installed || !isTauriEnv()) return
  installed = true
  try {
    const { Menu, MenuItem, PredefinedMenuItem, Submenu } = await import('@tauri-apps/api/menu')
    const menu = await Menu.default()
    const items = await menu.items()
    const appMenu = items[0]
    if (!(appMenu instanceof Submenu)) return
    const settings = await MenuItem.new({
      id: 'arete-settings',
      text: 'Settings…',
      accelerator: 'CmdOrCtrl+,',
      action: () => useStore.getState().setSettingsOpen(true),
    })
    const reload = await MenuItem.new({
      id: 'arete-reload',
      text: 'Reload from Disk',
      accelerator: 'CmdOrCtrl+R',
      action: () => void import('./vault').then(v => v.syncVaultNow()),
    })
    const sep = await PredefinedMenuItem.new({ item: 'Separator' })
    await appMenu.insert([sep, reload, settings], 1)
    await menu.setAsAppMenu()
  } catch (err) {
    // The stock menu still works without the item; don't let menu plumbing
    // touch app startup.
    console.warn('arete: app menu setup failed', err)
  }
}
