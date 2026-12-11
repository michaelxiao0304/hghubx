//! Account commands (100% plugin-driven, credentials owned by Rust SessionStore).

use super::Api;
use crate::net::base;
use serde_json::{json, Value};
use tauri::State;

use crate::source::account::{normalize_account, normalize_account_history};

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn api_login(
    state: State<'_, Api>,
    username: String,
    password: String,
    expected_user_id: Option<i64>,
    expected_origin: Option<String>,
    credential_origin: Option<String>,
    source_id: Option<String>,
    fields: crate::source::auth::AuthFieldMap,
    challenges: crate::source::auth::AuthFieldMap,
) -> Result<Value, String> {
    crate::net::refresh_client();
    let active_sid = crate::source::active_source_id();
    if source_id.as_deref().is_some_and(|s| !s.is_empty() && s != active_sid) {
        return Err("error.accountOrLineChanged".into());
    }
    if active_sid.is_empty() {
        return Err(crate::i18n_err::key("error.sourceNotImportedYet"));
    }
    let (origin, revision) = match (expected_user_id, expected_origin.as_deref(), credential_origin.as_deref()) {
        (None, None, None) => (base(), state.session.revision(&active_sid)),
        (Some(id), Some(expected), Some(saved)) => {
            let session = state.account_session(Some(id), Some(expected), Some(&active_sid))?;
            crate::session::verify_relogin_origins(saved, expected).await?;
            if crate::source::active_source_id() != active_sid || base() != session.origin {
                return Err("error.accountLoginLineChanged".into());
            }
            if state.session.revision(&active_sid) != session.revision {
                return Err(crate::i18n_err::key("error.sessionLoginStateChanged"));
            }
            (session.origin, session.revision)
        }
        _ => return Err("error.accountReloginMissingScope".into()),
    };
    state.verify_credential_origin(&origin).await?;
    if crate::source::active_source_id() != active_sid || state.session.revision(&active_sid) != revision { return Err("error.accountOrLineChanged".into()); }
    let payload = crate::source::auth::build_active_auth_payload("login", &username, &password, None, fields, challenges)?;
    let data = crate::source::commands::invoke_active_with_interaction(
        "login", payload, None, Some(origin.clone()), expected_user_id.is_none(),
    ).await?;
    if crate::source::active_source_id() != active_sid || base() != origin {
        return Err("error.accountLoginLineChanged".into());
    }
    let token = data.get("token").and_then(Value::as_str).ok_or_else(|| "error.accountLoginMissingToken".to_string())?.to_string();
    let account = normalize_account(data, &origin)?;
    state.session.commit_login(&active_sid, revision, &origin, expected_user_id, token, account["user"].clone())?;
    Ok(account)
}

#[tauri::command]
pub async fn api_register(
    state: State<'_, Api>,
    username: String,
    password: String,
    email: String,
    fields: crate::source::auth::AuthFieldMap,
    challenges: crate::source::auth::AuthFieldMap,
) -> Result<Value, String> {
    let active_sid = crate::source::active_source_id();
    if active_sid.is_empty() {
        return Err(crate::i18n_err::key("error.sourceNotImportedYet"));
    }
    let origin = base();
    let revision = state.session.revision(&active_sid);
    state.verify_credential_origin(&origin).await?;
    if crate::source::active_source_id() != active_sid || state.session.revision(&active_sid) != revision { return Err("error.accountOrLineChanged".into()); }
    let payload = crate::source::auth::build_active_auth_payload("register", &username, &password, Some(&email), fields, challenges)?;
    let data = crate::source::invoke_active("register", payload, None, Some(origin.clone())).await?;
    let token = data.get("token").and_then(Value::as_str).ok_or_else(|| "error.accountRegisterMissingToken".to_string())?.to_string();
    let account = normalize_account(data, &origin)?;
    let user = account["user"].clone();
    if crate::source::active_source_id() != active_sid || base() != origin {
        return Err("error.accountRegisterLineChanged".into());
    }
    state.session.commit_login(&active_sid, revision, &origin, None, token, user)?;
    Ok(account)
}

#[tauri::command]
pub async fn api_logout(app: tauri::AppHandle, state: State<'_, Api>, expected_user_id: Option<i64>, expected_origin: Option<String>, expected_source_id: Option<String>) -> Result<Value, String> {
    let sid = crate::source::active_source_id();
    if expected_source_id.as_ref().is_some_and(|s| s != &sid) { return Err("error.accountOrLineChanged".into()); }
    let session = match (expected_user_id, expected_origin.as_deref()) {
        (Some(id), Some(origin)) => state.session.snapshot(&sid, origin)
            .filter(|s| s.user["id"].as_i64() == Some(id)).ok_or("error.accountStateChanged")?,
        _ => state.account_session(expected_user_id, expected_origin.as_deref(), Some(&sid))?,
    };
    if base() == session.origin && (!crate::network_policy::strict_security() || crate::net::trusted_auth_origin(&session.origin)) {
        let _ = crate::source::invoke_active("logout", json!({}), Some(session.token.clone()), Some(session.origin.clone())).await;
    }
    if !state.session.logout_if_current(&session)? {
        return Err("error.accountStateChanged".into());
    }
    crate::source::browser_fetch::clear_for_source(Some(&app), &session.source_id);
    crate::source::clearance::clear_transient_routing_for_source(&session.source_id);
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub async fn api_me(state: State<'_, Api>, expected_user_id: Option<i64>, expected_origin: Option<String>, expected_source_id: Option<String>) -> Result<Value, String> {
    let session = state.account_session(expected_user_id, expected_origin.as_deref(), expected_source_id.as_deref())?;
    state.verify_credential_origin(&session.origin).await?;
    state.ensure_current(&session)?;
    let me = crate::source::invoke_active("me", json!({}), Some(session.token.clone()), Some(session.origin.clone())).await;
    state.ensure_current(&session)?;
    let account = normalize_account(me?, &session.origin)?;
    if crate::source::active_source_id() != session.source_id || base() != session.origin {
        return Err("error.accountReadLineChanged".into());
    }
    if !state.session.update_user_if_current(&session, account["user"].clone()) {
        return Err("error.accountReadSessionChanged".into());
    }
    Ok(account)
}

#[tauri::command]
pub async fn api_account_history(state: State<'_, Api>, expected_user_id: i64, expected_origin: String, expected_source_id: Option<String>, page: u32, size: u32) -> Result<Value, String> {
    let value = state.account_source_call_scoped(
        "accountHistory", json!({ "page": page.max(1), "size": size.clamp(1, 100) }),
        Some(expected_user_id), Some(&expected_origin), expected_source_id.as_deref(),
    ).await?;
    normalize_account_history(value)
}

#[tauri::command]
pub async fn api_account_history_record(state: State<'_, Api>, expected_user_id: i64, expected_origin: String, expected_source_id: Option<String>, video_id: i64, ep: u32) -> Result<Value, String> {
    if video_id <= 0 || ep == 0 { return Err("error.accountHistoryParamsInvalid".into()); }
    state.account_source_call_scoped(
        "accountHistoryRecord", json!({ "videoId": video_id, "ep": ep }),
        Some(expected_user_id), Some(&expected_origin), expected_source_id.as_deref(),
    ).await
}

#[tauri::command]
pub async fn api_account_history_delete(state: State<'_, Api>, expected_user_id: i64, expected_origin: String, expected_source_id: Option<String>, ids: Vec<i64>) -> Result<Value, String> {
    if ids.is_empty() || ids.len() > 200 || ids.iter().any(|id| *id <= 0) { return Err("error.accountHistoryParamsInvalid".into()); }
    state.account_source_call_scoped(
        "accountHistoryDelete", json!({ "ids": ids }),
        Some(expected_user_id), Some(&expected_origin), expected_source_id.as_deref(),
    ).await
}

#[cfg(test)]
mod tests {
    use super::{normalize_account, normalize_account_history};
    use serde_json::json;

    #[test]
    fn account_snapshot_accepts_direct_and_wrapped_profiles_without_credentials() {
        for value in [json!({"id": 7, "nickname": "fixture", "token": "not-for-ipc", "interactions": {"favorite_video_ids": [9]}}),
            json!({"user": {"id": 7, "nickname": "fixture"}, "token": "not-for-ipc", "interactions": {"favorite_video_ids": [9]}})] {
            let result = normalize_account(value, "https://example.com").unwrap();
            assert_eq!(result["user"]["id"], 7);
            assert_eq!(result["interactions"]["favorite_video_ids"], json!([9]));
            assert_eq!(result["origin"], "https://example.com");
            assert!(result.get("token").is_none());
            assert!(result["user"].get("token").is_none());
        }
        assert!(normalize_account(json!({"user": {"nickname": "invalid"}}), "https://example.com").is_err());
        assert!(normalize_account(json!({"id": 0}), "https://example.com").is_err());
    }

    #[test]
    fn account_history_preserves_row_identity_and_pagination_without_media_metadata() {
        let value = normalize_account_history(json!({
            "items": [
                {"id": 11, "video_id": 42, "target_type": "video", "last_ep": 3, "updated_at": "2026-01-01T00:00:00Z"},
                {"id": 12, "video_id": 43, "target_type": "post", "last_ep": 1}
            ],
            "pagination": {"page": 1, "pages": 1, "size": 20, "total": 1}
        }))
        .unwrap();
        assert_eq!(value["items"].as_array().unwrap().len(), 1);
        assert_eq!(value["items"][0]["video_id"], 42);
    }
}
