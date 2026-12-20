//! Session logs an MCP server writes for the app to follow (`--follow`).
//!
//! Layout, under the app-data directory (logisheets-mcp's follow.ts writes
//! it; `desktopAppDataDir` there must keep naming this directory):
//!
//! ```text
//! follow/<session>/session.json   who is working, with which engine
//! follow/<session>/steps.jsonl    one record per completed tool call
//! follow/<session>/base-<n>.xlsx  where the workbook started over
//! follow/<session>/snap-<n>.xlsx  periodic full copies
//! ```
//!
//! Read-only, and scoped: the session must be a UUID and the file one of the
//! names above, so nothing can be read outside `follow/`. The webview does the
//! rest (parsing, replay) — see logisheets-core's `follow` module.

use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

/// A read returns at most this much; the follower reads again from where it
/// stopped. Keeps one poll of a long log from crossing the bridge whole.
const MAX_READ: u64 = 8 * 1024 * 1024;

/// The base app's identifier (tauri.conf.json). Each distribution is its own
/// app with its own data directory (the Chinese build is `….zh`), but the MCP
/// server cannot know which one the user runs, so it always writes under the
/// base one, and every build reads from there.
const BASE_IDENTIFIER: &str = "com.logisheets.desktop";

fn follow_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let own = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(shared_follow_dir(&own))
}

/// `<app-data parent>/com.logisheets.desktop/follow`, whichever build `own`
/// belongs to: every platform keeps app data as `<root>/<identifier>`.
fn shared_follow_dir(own: &std::path::Path) -> PathBuf {
    own.parent()
        .unwrap_or(own)
        .join(BASE_IDENTIFIER)
        .join("follow")
}

/// `randomUUID()` in follow.ts: 8-4-4-4-12 lowercase hex.
fn valid_session(s: &str) -> bool {
    let parts: Vec<&str> = s.split('-').collect();
    parts.len() == 5
        && parts
            .iter()
            .zip([8, 4, 4, 4, 12])
            .all(|(p, n)| p.len() == n && p.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn valid_file(f: &str) -> bool {
    if f == "session.json" || f == "steps.jsonl" {
        return true;
    }
    let numbered = |prefix: &str| {
        f.strip_prefix(prefix)
            .and_then(|r| r.strip_suffix(".xlsx"))
            .is_some_and(|n| {
                !n.is_empty() && n.len() <= 12 && n.bytes().all(|b| b.is_ascii_digit())
            })
    };
    numbered("base-") || numbered("snap-")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowSessionEntry {
    /// The parsed session.json.
    info: Value,
    /// Milliseconds since the epoch the log last grew.
    updated_at: u64,
    /// Bytes in steps.jsonl.
    log_bytes: u64,
}

/// Every session with a readable header, newest activity first.
#[tauri::command]
pub fn follow_list(app: AppHandle) -> Result<Vec<FollowSessionEntry>, String> {
    let dir = follow_dir(&app)?;
    let Ok(entries) = fs::read_dir(&dir) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !valid_session(name) {
            continue;
        }
        let path = entry.path();
        let Ok(text) = fs::read_to_string(path.join("session.json")) else {
            continue;
        };
        let Ok(info) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let log = fs::metadata(path.join("steps.jsonl")).ok();
        let updated_at = log
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        out.push(FollowSessionEntry {
            info,
            updated_at,
            log_bytes: log.map(|m| m.len()).unwrap_or(0),
        });
    }
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(out)
}

/// A session file's bytes from `offset` on (at most 8 MiB), base64. Empty
/// when there are none yet, including a file not written yet.
#[tauri::command]
pub fn follow_read(
    app: AppHandle,
    session: String,
    file: String,
    offset: u64,
) -> Result<String, String> {
    if !valid_session(&session) {
        return Err(format!("not a follow session: {session}"));
    }
    if !valid_file(&file) {
        return Err(format!("not a follow session file: {file}"));
    }
    let path = follow_dir(&app)?.join(&session).join(&file);
    let mut f = match fs::File::open(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
        Err(e) => return Err(e.to_string()),
    };
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    if offset >= len {
        return Ok(String::new());
    }
    f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    f.take(MAX_READ.min(len - offset))
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    Ok(STANDARD.encode(buf))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_build_reads_the_base_apps_follow_folder() {
        let root = std::path::Path::new("/data");
        let expected = root.join("com.logisheets.desktop").join("follow");
        assert_eq!(
            shared_follow_dir(&root.join("com.logisheets.desktop")),
            expected
        );
        assert_eq!(
            shared_follow_dir(&root.join("com.logisheets.desktop.zh")),
            expected
        );
    }

    #[test]
    fn only_session_ids_and_session_files_pass() {
        assert!(valid_session("3f2a9c1e-0b4d-4e6f-8a7b-1c2d3e4f5a6b"));
        assert!(!valid_session(".."));
        assert!(!valid_session("3f2a9c1e-0b4d-4e6f-8a7b-1c2d3e4f5a6"));
        assert!(!valid_session("3f2a9c1e/0b4d-4e6f-8a7b-1c2d3e4f5a6b"));

        for ok in [
            "session.json",
            "steps.jsonl",
            "base-1.xlsx",
            "snap-150.xlsx",
        ] {
            assert!(valid_file(ok), "{ok}");
        }
        for bad in [
            "../x",
            "base-.xlsx",
            "base-1.xlsx/..",
            "snap-1a.xlsx",
            "record.json",
        ] {
            assert!(!valid_file(bad), "{bad}");
        }
    }
}
