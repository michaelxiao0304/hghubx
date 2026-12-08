//! Plugin-driven line list and mirror discovery (zero hardcoded site origins).

use crate::source::manifest::SourcePackage;
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock};

pub(super) const MIRROR_MAX: usize = 20;
const RECOMMENDED_MAX: usize = 20;

/// Only the package that discovered these origins can trust them.
type PublishedMirrors = HashMap<String, (Arc<SourcePackage>, Vec<String>)>;
static TRUSTED_MIRRORS: Lazy<RwLock<PublishedMirrors>> =
    Lazy::new(|| RwLock::new(HashMap::new()));

fn remember_published(pkg: Arc<SourcePackage>, items: &[Value]) {
    let mut all = TRUSTED_MIRRORS.write().unwrap_or_else(|error| error.into_inner());
    let entry = all.entry(pkg.manifest.id.clone()).or_insert_with(|| (pkg.clone(), Vec::new()));
    if entry.0 != pkg {
        *entry = (pkg, Vec::new());
    }
    let known = &mut entry.1;
    for origin in items
        .iter()
        .filter_map(|item| item.get("url").and_then(Value::as_str))
    {
        if !known.iter().any(|value| value == origin) {
            if known.len() >= 256 {
                known.remove(0);
            }
            known.push(origin.to_owned());
        }
    }
}

pub fn is_trusted_mirror(origin: &str) -> bool {
    crate::source::store_arc().active_package().is_some_and(|pkg| {
        trusted_mirrors_snapshot(&pkg).iter().any(|known| known == origin)
    })
}

pub fn trusted_mirrors_snapshot(pkg: &SourcePackage) -> Vec<String> {
    TRUSTED_MIRRORS.read().ok().and_then(|entry| {
        entry.get(&pkg.manifest.id).filter(|(owner, _)| owner.as_ref() == pkg).map(|(_, origins)| origins.clone())
    }).unwrap_or_default()
}

pub fn fixed() -> Value {
    let list: Vec<Value> = crate::source::active_origins()
        .into_iter()
        .enumerate()
        .map(|(i, url)| json!({ "name": crate::i18n_err::fmt1("network.primaryLine", i + 1), "url": url }))
        .collect();
    json!(list)
}

pub fn is_fixed(url: &str) -> bool {
    crate::source::active_origins()
        .iter()
        .any(|known| known.eq_ignore_ascii_case(url))
}

/// Ask the active QuickJS source plugin to discover mirrors (if implemented).
pub async fn mirrors() -> Result<Value, String> {
    let store = crate::source::store_arc();
    let pkg = store.active_package().ok_or("尚未导入视频源")?;
    let raw = crate::source::runtime::invoke_source(store.clone(), pkg.clone(), "discoverMirrors", json!({}), None).await?;
    if store.active_package().as_ref() != Some(&pkg) { return Err("视频源已变化，请重试".into()); }
    let mut items = Vec::new();
    let mut seen = HashSet::new();
    if let Some(arr) = raw.get("items").and_then(Value::as_array) {
        for entry in arr {
            let Some(url_str) = entry.get("url").and_then(Value::as_str) else {
                continue;
            };
            let Some(origin) = crate::net::normalize_base(url_str) else {
                continue;
            };
            if items.len() < MIRROR_MAX && seen.insert(origin.clone()) {
                let host = url::Url::parse(&origin)
                    .ok()
                    .and_then(|u| u.host_str().map(str::to_owned))
                    .unwrap_or_default();
                let name = entry
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| host.clone());
                items.push(json!({ "name": name, "host": host, "url": origin }));
            }
        }
    }
    if !items.is_empty() {
        remember_published(pkg, &items);
    }
    let mut recommended = Vec::new();
    let mut rec_seen = HashSet::new();
    if let Some(cur) = crate::net::normalize_base(&crate::net::base()) {
        if let Some(host) = url::Url::parse(&cur)
            .ok()
            .and_then(|u| u.host_str().map(str::to_owned))
        {
            rec_seen.insert(cur.clone());
            recommended.push(json!({ "url": cur, "host": host }));
        }
    }
    for item in &items {
        if recommended.len() >= RECOMMENDED_MAX {
            break;
        }
        if let Some(origin) = item.get("url").and_then(Value::as_str) {
            if rec_seen.insert(origin.to_owned()) {
                recommended.push(item.clone());
            }
        }
    }
    let source_label = raw
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("plugin")
        .to_string();
    Ok(json!({
        "source": source_label,
        "script": raw.get("script").and_then(Value::as_str).unwrap_or(""),
        "items": items,
        "recommended_source": source_label,
        "recommended": recommended,
        "errors": raw.get("errors").cloned().unwrap_or_else(|| json!([])),
    }))
}

pub async fn verify_published_origin(origin: &str) -> Result<bool, String> {
    if is_fixed(origin) || is_trusted_mirror(origin) {
        return Ok(true);
    }
    let _ = mirrors().await?;
    Ok(is_trusted_mirror(origin))
}
