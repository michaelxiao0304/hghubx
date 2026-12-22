use crate::api::{push_non_empty, Api};
use serde_json::{json, Value};
use tauri::State;

/// Author directory via active source plugin (`popularAuthors`).
#[tauri::command]
pub async fn api_popular_authors(
    state: State<'_, Api>,
    page: u32,
    size: u32,
    sort: Option<String>,
) -> Result<Value, String> {
    let page = page.max(1);
    let size = size.clamp(1, 100);
    let mut args = json!({ "page": page, "size": size });
    if let Some(sort) = sort.filter(|sort| !sort.trim().is_empty()) {
        args["sort"] = json!(sort);
    }
    match state.source_call("popularAuthors", args).await {
        Ok(v) => Ok(v),
        Err(e) if e == "SRC_UNSUPPORTED:popularAuthors" => Ok(json!({
            "items": [],
            "pagination": { "page": page, "pages": 0, "size": size, "total": 0 },
            "supported": false
        })),
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub async fn api_user(state: State<'_, Api>, id: i64) -> Result<Value, String> {
    state.source_call("user", json!({ "id": id })).await
}

#[tauri::command]
pub async fn api_user_stats(state: State<'_, Api>, id: i64) -> Result<Value, String> {
    state.source_call("userStats", json!({ "id": id })).await
}

#[tauri::command]
pub async fn api_user_videos(
    state: State<'_, Api>,
    id: i64,
    page: u32,
    size: u32,
    sort: Option<String>,
) -> Result<Value, String> {
    let mut payload = json!({ "id": id, "page": page, "size": size });
    push_non_empty(&mut payload, "sort", sort);
    state.source_call("userVideos", payload).await
}
