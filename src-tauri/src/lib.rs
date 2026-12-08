use std::fs;
use std::path::{Path, PathBuf};

use tauri::scope::fs::Event as ScopeEvent;
use tauri::{AppHandle, Manager};
use tauri_plugin_fs::FsExt;

/// Folders the user has picked, restored into the fs scope on launch. The
/// capability file grants only the default vault; anything else has to come
/// through the native folder dialog, which is a choice the webview cannot make
/// for the user. So a script running in the webview reaches the vault it is
/// in, not the rest of the disk. The dialog's grant lasts one run, hence this
/// file. It lives in the app data dir, which the webview can read but not write.
const STORE_FILE: &str = "vault-scope.json";
/// Enough for anyone's real vaults, without growing forever.
const MAX_ROOTS: usize = 32;
/// Cards, logs and history inside a vault.
const HIDDEN_DIR: &str = ".arete";

fn store_path(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_data_dir().ok()?.join(STORE_FILE))
}

fn load_roots(store: &Path) -> Vec<PathBuf> {
    fs::read(store)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// Write-then-rename: a crash mid-write must not cost the list, because a lost
/// list means every vault needs re-confirming.
fn save_roots(store: &Path, roots: &[PathBuf]) -> std::io::Result<()> {
    if let Some(dir) = store.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = store.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(roots)?)?;
    fs::rename(tmp, store)
}

fn remember_root(store: &Path, root: PathBuf) {
    let mut roots = load_roots(store);
    if roots.contains(&root) {
        return;
    }
    roots.push(root);
    if roots.len() > MAX_ROOTS {
        roots.drain(..roots.len() - MAX_ROOTS);
    }
    if let Err(err) = save_roots(store, &roots) {
        eprintln!("arete: could not save vault scope: {err}");
    }
}

/// Builds older than the narrow scope kept their vault path in localStorage
/// only, so the first launch after updating has to carry it across, or the
/// vault would be refused and the app would land in the default folder. The
/// store file existing is what closes this: the frontend calls it before any
/// vault content has rendered (with `None` on a clean install), so by the time
/// anything untrusted could run, it is a no-op.
#[tauri::command]
fn adopt_legacy_vault(app: AppHandle, path: Option<String>) -> Result<bool, String> {
    let store = store_path(&app).ok_or("no app data directory")?;
    if store.exists() {
        return Ok(false);
    }
    let root = path
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_dir() && p.parent().is_some());
    let Some(root) = root else {
        save_roots(&store, &[]).map_err(|e| e.to_string())?;
        return Ok(false);
    };
    save_roots(&store, std::slice::from_ref(&root)).map_err(|e| e.to_string())?;
    app.fs_scope()
        .allow_directory(&root, true)
        .map_err(|e| e.to_string())?;
    Ok(true)
}

fn restore_scope(app: &AppHandle) {
    let Some(store) = store_path(app) else { return };
    let roots = load_roots(&store);
    let scope = app.fs_scope();
    let listener_scope = scope.clone();
    // Every grant passes through here: the dialog's, the restore below, and
    // the migration. Only folders are kept. A save dialog grants its single
    // file too, and that grant should end with the run.
    scope.listen(move |event| {
        let ScopeEvent::PathAllowed(path) = event else { return };
        if path.file_name().is_some_and(|name| name == HIDDEN_DIR) || !path.is_dir() {
            return;
        }
        // A runtime grant does not reach dot-folders: `requireLiteralLeadingDot`
        // only applies to the capability file's entries, and `**` here skips
        // them on Unix. This has to happen in the listener, which runs inside
        // the grant, so the folder is reachable before the dialog returns and
        // the load cannot read `.arete/` as empty. Re-entering is safe: the
        // scope queues events raised while it is emitting.
        if let Err(err) = listener_scope.allow_directory(path.join(HIDDEN_DIR), true) {
            eprintln!("arete: could not allow {}: {err}", path.display());
        }
        remember_root(&store, path.clone());
    });
    for root in roots {
        if let Err(err) = scope.allow_directory(&root, true) {
            eprintln!("arete: could not restore {}: {err}", root.display());
        }
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            restore_scope(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![adopt_legacy_vault])
        .run(tauri::generate_context!())
        .expect("error while running Arete");
}
