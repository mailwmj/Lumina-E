use crate::managed::state::ManagedState;
use crate::managed::types::{ManagedErrorCode, UsageReportItem};
use chrono::Utc;
use rusqlite::{params, Connection};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tracing::{info, warn};

const MAX_BATCH_SIZE: usize = 50;
const BASE_BACKOFF_MS: i64 = 2_000;
const MAX_BACKOFF_MS: i64 = 300_000;

static RETRY_WAKEUP_SCHEDULED: AtomicBool = AtomicBool::new(false);

fn flush_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn truncate_chars(value: &str, max_chars: usize) -> String {
    value.trim().chars().take(max_chars).collect()
}

fn open_outbox_db(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open(db_path).map_err(|e| format!("open usage db failed: {e}"))?;
    let _ = conn.pragma_update(None, "journal_mode", "WAL");
    let _ = conn.pragma_update(None, "synchronous", "NORMAL");
    let _ = conn.pragma_update(None, "secure_delete", "ON");
    let _ = conn.busy_timeout(Duration::from_millis(3000));
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS managed_usage_outbox (
          event_id TEXT PRIMARY KEY,
          owner_user_id TEXT NOT NULL DEFAULT '',
          key_id INTEGER NOT NULL,
          public_model_id TEXT NOT NULL,
          route_revision TEXT NOT NULL,
          action TEXT NOT NULL,
          resolution TEXT NOT NULL,
          status TEXT NOT NULL,
          billable_units INTEGER NOT NULL DEFAULT 1,
          upstream_task_id TEXT,
          error_code TEXT,
          occurred_at TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_managed_usage_outbox_due
          ON managed_usage_outbox(next_attempt_at, created_at);
        "#,
    )
    .map_err(|e| format!("init managed_usage_outbox failed: {e}"))?;

    let columns = {
        let mut stmt = conn
            .prepare("PRAGMA table_info(managed_usage_outbox)")
            .map_err(|e| format!("inspect managed_usage_outbox schema failed: {e}"))?;
        let columns = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|e| format!("read managed_usage_outbox schema failed: {e}"))?
            .collect::<Result<HashSet<_>, _>>()
            .map_err(|e| format!("collect managed_usage_outbox schema failed: {e}"))?;
        columns
    };

    if !columns.contains("owner_user_id") {
        conn.execute_batch(
            "ALTER TABLE managed_usage_outbox ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT ''",
        )
        .map_err(|e| format!("migrate managed_usage_outbox.owner_user_id failed: {e}"))?;
    }

    Ok(conn)
}

/// Idempotently persist a usage event into the local SQLite outbox.
/// Allows upgrading a pending `uncertain` event to a final `succeeded` or `failed` outcome
/// (e.g. after manual requery), while keeping finalized outcomes immutable.
pub fn enqueue_usage_event(db_path: &Path, owner_user_id: Option<&str>, item: &UsageReportItem) {
    if item.event_id.trim().is_empty() || item.key_id <= 0 {
        return;
    }
    let Ok(conn) = open_outbox_db(db_path) else {
        warn!(event_id = item.event_id.as_str(), "failed to open usage outbox db");
        return;
    };
    let owner = owner_user_id.map(str::trim).unwrap_or("");
    let now = now_ms();
    if let Err(err) = conn.execute(
        r#"
        INSERT INTO managed_usage_outbox (
          event_id,
          owner_user_id,
          key_id,
          public_model_id,
          route_revision,
          action,
          resolution,
          status,
          billable_units,
          upstream_task_id,
          error_code,
          occurred_at,
          attempts,
          next_attempt_at,
          created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0, 0, ?13)
        ON CONFLICT(event_id) DO UPDATE SET
          owner_user_id = CASE
            WHEN managed_usage_outbox.owner_user_id = '' THEN excluded.owner_user_id
            ELSE managed_usage_outbox.owner_user_id
          END,
          status = excluded.status,
          upstream_task_id = COALESCE(excluded.upstream_task_id, managed_usage_outbox.upstream_task_id),
          error_code = excluded.error_code,
          occurred_at = excluded.occurred_at,
          attempts = 0,
          next_attempt_at = 0
        WHERE managed_usage_outbox.status = 'uncertain'
          AND excluded.status IN ('succeeded', 'failed')
        "#,
        params![
            item.event_id,
            owner,
            item.key_id,
            item.public_model_id,
            item.route_revision,
            item.action,
            item.resolution,
            item.status,
            i64::from(item.billable_units),
            item.upstream_task_id,
            item.error_code,
            item.occurred_at,
            now,
        ],
    ) {
        warn!(
            event_id = item.event_id.as_str(),
            error = %err,
            "failed to enqueue usage event"
        );
    }
}

#[allow(clippy::too_many_arguments)]
pub fn build_image_usage_event(
    job_id: &str,
    key_id: i64,
    public_model_id: &str,
    route_revision: &str,
    action: &str,
    resolution: &str,
    status: &str,
    upstream_task_id: Option<&str>,
    error_code: Option<&str>,
) -> UsageReportItem {
    UsageReportItem {
        event_id: truncate_chars(job_id, 128),
        key_id,
        public_model_id: truncate_chars(public_model_id, 128),
        route_revision: truncate_chars(route_revision, 64),
        action: match action {
            "edit" => "edit".to_string(),
            "chat" => "chat".to_string(),
            _ => "generate".to_string(),
        },
        resolution: truncate_chars(resolution, 32),
        status: match status {
            "succeeded" => "succeeded".to_string(),
            "uncertain" => "uncertain".to_string(),
            _ => "failed".to_string(),
        },
        billable_units: 1,
        upstream_task_id: upstream_task_id
            .map(|s| truncate_chars(s, 128))
            .filter(|s| !s.is_empty()),
        error_code: error_code
            .map(|s| truncate_chars(s, 64))
            .filter(|s| !s.is_empty()),
        occurred_at: Utc::now().to_rfc3339(),
    }
}

fn load_due_batch(
    db_path: &Path,
    owner_user_id: &str,
    limit: usize,
) -> Result<Vec<(UsageReportItem, i64)>, String> {
    let conn = open_outbox_db(db_path)?;
    let now = now_ms();
    let mut stmt = conn
        .prepare(
            r#"
            SELECT
              event_id,
              key_id,
              public_model_id,
              route_revision,
              action,
              resolution,
              status,
              billable_units,
              upstream_task_id,
              error_code,
              occurred_at,
              attempts
            FROM managed_usage_outbox
            WHERE (owner_user_id = ?1 OR owner_user_id = '')
              AND next_attempt_at <= ?2
            ORDER BY created_at ASC
            LIMIT ?3
            "#,
        )
        .map_err(|e| format!("prepare usage outbox query failed: {e}"))?;

    let rows = stmt
        .query_map(params![owner_user_id, now, limit as i64], |row| {
            Ok((
                UsageReportItem {
                    event_id: row.get(0)?,
                    key_id: row.get(1)?,
                    public_model_id: row.get(2)?,
                    route_revision: row.get(3)?,
                    action: row.get(4)?,
                    resolution: row.get(5)?,
                    status: row.get(6)?,
                    billable_units: row.get::<_, i64>(7)?.clamp(0, i64::from(u32::MAX)) as u32,
                    upstream_task_id: row.get(8)?,
                    error_code: row.get(9)?,
                    occurred_at: row.get(10)?,
                },
                row.get::<_, i64>(11)?,
            ))
        })
        .map_err(|e| format!("query usage outbox failed: {e}"))?;

    let mut out = Vec::new();
    for row in rows {
        if let Ok(item) = row {
            out.push(item);
        }
    }
    Ok(out)
}

fn checkpoint_outbox_wal(conn: &Connection) {
    if let Ok((busy, log, checkpointed)) = conn.query_row(
        "PRAGMA wal_checkpoint(PASSIVE)",
        [],
        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?)),
    ) {
        if busy == 0 && log > 0 && checkpointed == log {
            let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
        }
    }
}

fn delete_events(db_path: &Path, event_ids: &[String]) -> bool {
    if event_ids.is_empty() {
        return true;
    }
    let Ok(mut conn) = open_outbox_db(db_path) else {
        return false;
    };
    let Ok(tx) = conn.transaction() else {
        return false;
    };
    for id in event_ids {
        if tx
            .execute(
                "DELETE FROM managed_usage_outbox WHERE event_id = ?1",
                params![id],
            )
            .is_err()
        {
            return false;
        }
    }
    if tx.commit().is_err() {
        return false;
    }
    checkpoint_outbox_wal(&conn);
    true
}

fn mark_retry_backoff(db_path: &Path, items: &[(UsageReportItem, i64)]) -> Option<u64> {
    if items.is_empty() {
        return None;
    }
    let Ok(mut conn) = open_outbox_db(db_path) else {
        return None;
    };
    let Ok(tx) = conn.transaction() else {
        return None;
    };
    let now = now_ms();
    let mut min_delay: Option<i64> = None;
    for (item, prev_attempts) in items {
        let next_attempts = (*prev_attempts).saturating_add(1);
        let shift = (next_attempts.min(10)) as u32;
        let delay = (BASE_BACKOFF_MS.saturating_mul(1_i64 << shift)).min(MAX_BACKOFF_MS);
        min_delay = Some(min_delay.map_or(delay, |prev| prev.min(delay)));
        let _ = tx.execute(
            "UPDATE managed_usage_outbox SET attempts = ?1, next_attempt_at = ?2 WHERE event_id = ?3",
            params![next_attempts, now.saturating_add(delay), item.event_id],
        );
    }
    if tx.commit().is_err() {
        return None;
    }
    min_delay.map(|d| d.max(BASE_BACKOFF_MS) as u64)
}

#[cfg(test)]
pub fn pending_usage_count(db_path: &Path) -> i64 {
    let Ok(conn) = open_outbox_db(db_path) else {
        return 0;
    };
    conn.query_row("SELECT COUNT(*) FROM managed_usage_outbox", [], |row| row.get(0))
        .unwrap_or(0)
}

/// Flush due usage outbox events belonging to the currently authenticated user.
/// Returns `(cleared_count, optional_next_retry_delay_ms)`.
pub async fn flush_usage_outbox_with_retry_delay(
    db_path: &Path,
    state: &ManagedState,
) -> (usize, Option<u64>) {
    let Some(session) = state.session() else {
        return (0, None);
    };
    let active_user_id = session.account.user_id;

    let _guard = flush_lock().lock().await;
    let mut cleared = 0usize;
    let mut next_retry_delay: Option<u64> = None;

    loop {
        let batch_with_attempts = match load_due_batch(db_path, active_user_id.as_str(), MAX_BATCH_SIZE) {
            Ok(items) if !items.is_empty() => items,
            _ => break,
        };

        let items: Vec<UsageReportItem> = batch_with_attempts
            .iter()
            .map(|(item, _)| item.clone())
            .collect();
        let ids: Vec<String> = items.iter().map(|i| i.event_id.clone()).collect();

        match state.report_usage(&items).await {
            Ok(resp) => {
                if !delete_events(db_path, &ids) {
                    warn!(count = ids.len(), "failed to delete flushed usage events; stopping loop");
                    break;
                }
                cleared += ids.len();
                info!(
                    accepted = resp.accepted,
                    duplicates = resp.duplicates,
                    rejected = resp.rejected.len(),
                    "flushed managed usage outbox batch"
                );
                if ids.len() < MAX_BATCH_SIZE {
                    break;
                }
            }
            Err(err) if err.retryable => {
                next_retry_delay = mark_retry_backoff(db_path, &batch_with_attempts);
                warn!(
                    code = err.code.as_str(),
                    count = ids.len(),
                    "usage outbox flush deferred after transient error"
                );
                break;
            }
            Err(err) if err.code == ManagedErrorCode::InvalidInput => {
                if batch_with_attempts.len() == 1 {
                    let _ = delete_events(db_path, &ids);
                    warn!(
                        code = err.code.as_str(),
                        event_id = ids[0].as_str(),
                        "dropped single malformed usage outbox item"
                    );
                    break;
                }
                // Isolate poison-pill items by retrying one-by-one so valid siblings are preserved.
                let mut hit_pause = false;
                for (single_item, attempts) in &batch_with_attempts {
                    let single_id = vec![single_item.event_id.clone()];
                    match state.report_usage(std::slice::from_ref(single_item)).await {
                        Ok(_) => {
                            if !delete_events(db_path, &single_id) {
                                hit_pause = true;
                                break;
                            }
                            cleared += 1;
                        }
                        Err(e) if e.code == ManagedErrorCode::InvalidInput => {
                            let _ = delete_events(db_path, &single_id);
                            warn!(
                                code = e.code.as_str(),
                                event_id = single_item.event_id.as_str(),
                                "dropped malformed usage outbox item during single-item fallback"
                            );
                        }
                        Err(e) if e.retryable => {
                            next_retry_delay = mark_retry_backoff(
                                db_path,
                                &[(single_item.clone(), *attempts)],
                            );
                            hit_pause = true;
                            break;
                        }
                        Err(_) => {
                            hit_pause = true;
                            break;
                        }
                    }
                }
                if hit_pause || batch_with_attempts.len() < MAX_BATCH_SIZE {
                    break;
                }
            }
            Err(err) => {
                // Auth expired / disabled: preserve rows for next authenticated session.
                warn!(
                    code = err.code.as_str(),
                    count = ids.len(),
                    "usage outbox flush paused until re-authenticated"
                );
                break;
            }
        }
    }

    (cleared, next_retry_delay)
}

pub async fn flush_usage_outbox(db_path: &Path, state: &ManagedState) -> usize {
    flush_usage_outbox_with_retry_delay(db_path, state).await.0
}

pub fn spawn_usage_outbox_flush(app: &AppHandle, db_path: PathBuf) {
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app_handle.state::<ManagedState>();
        let (_, retry_delay) = flush_usage_outbox_with_retry_delay(&db_path, &state).await;
        if let Some(delay_ms) = retry_delay {
            if RETRY_WAKEUP_SCHEDULED
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                let retry_app = app_handle.clone();
                let retry_db = db_path.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    RETRY_WAKEUP_SCHEDULED.store(false, Ordering::SeqCst);
                    spawn_usage_outbox_flush(&retry_app, retry_db);
                });
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::managed::types::Adapter;

    #[tokio::test]
    async fn outbox_isolates_users_upgrades_uncertain_and_flushes_to_control_plane() {
        let dir = std::env::temp_dir().join(format!("lumina-usage-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("projects.db");

        let mut server = mockito::Server::new_async().await;
        let _login_a = server
            .mock("POST", "/api/v1/client/auth/login")
            .match_body(mockito::Matcher::PartialJson(serde_json::json!({
                "username": "alice"
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "access_token": "access-usage-alice",
                    "access_expires_at": "2099-01-01T00:00:00Z",
                    "refresh_token": "refresh-usage-alice",
                    "refresh_expires_at": "2099-01-01T00:00:00Z",
                    "account": {
                        "user_id": "7",
                        "username": "alice",
                        "display_name": "Alice",
                        "enterprise_name": "Acme",
                        "must_change_password": false
                    }
                })
                .to_string(),
            )
            .create_async()
            .await;

        let _login_b = server
            .mock("POST", "/api/v1/client/auth/login")
            .match_body(mockito::Matcher::PartialJson(serde_json::json!({
                "username": "bob"
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "access_token": "access-usage-bob",
                    "access_expires_at": "2099-01-01T00:00:00Z",
                    "refresh_token": "refresh-usage-bob",
                    "refresh_expires_at": "2099-01-01T00:00:00Z",
                    "account": {
                        "user_id": "8",
                        "username": "bob",
                        "display_name": "Bob",
                        "enterprise_name": "Beta",
                        "must_change_password": false
                    }
                })
                .to_string(),
            )
            .create_async()
            .await;

        let report_mock = server
            .mock("POST", "/api/v1/client/usage/report")
            .match_header("authorization", "Bearer access-usage-alice")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(r#"{"accepted":1,"duplicates":0,"rejected":[]}"#)
            .expect(1)
            .create_async()
            .await;

        // Enqueue uncertain for Alice (user_id=7), then upgrade to succeeded, then try downgrading to failed.
        let uncertain = build_image_usage_event(
            "job-usage-1",
            6,
            "studio-image-pro",
            "rev-abc",
            "generate",
            "2K",
            "uncertain",
            Some("imgtask_123"),
            Some("upstream_timeout"),
        );
        enqueue_usage_event(&db_path, Some("7"), &uncertain);

        let succeeded = build_image_usage_event(
            "job-usage-1",
            6,
            "studio-image-pro",
            "rev-abc",
            "generate",
            "2K",
            "succeeded",
            Some("imgtask_123"),
            None,
        );
        enqueue_usage_event(&db_path, Some("7"), &succeeded);

        let downgrade = build_image_usage_event(
            "job-usage-1",
            6,
            "studio-image-pro",
            "rev-abc",
            "generate",
            "2K",
            "failed",
            Some("imgtask_123"),
            Some("download_failed"),
        );
        enqueue_usage_event(&db_path, Some("7"), &downgrade);
        assert_eq!(pending_usage_count(&db_path), 1);

        // Bob (user_id=8) logs in and flushes: MUST NOT touch or delete Alice's pending event!
        let state = ManagedState::with_base_url(server.url());
        state.login("bob", "Password123!").await.unwrap();
        assert_eq!(flush_usage_outbox(&db_path, &state).await, 0);
        assert_eq!(pending_usage_count(&db_path), 1);

        // Alice logs in and flushes: her upgraded succeeded event is delivered and removed.
        state.login("alice", "Password123!").await.unwrap();
        let cleared = flush_usage_outbox(&db_path, &state).await;
        assert_eq!(cleared, 1);
        assert_eq!(pending_usage_count(&db_path), 0);
        report_mock.assert_async().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn runtime_config_parses_key_id_without_leaking_in_debug() {
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "access_token": "access-usage-2",
                    "access_expires_at": "2099-01-01T00:00:00Z",
                    "refresh_token": "refresh-usage-2",
                    "refresh_expires_at": "2099-01-01T00:00:00Z",
                    "account": {
                        "user_id": "7",
                        "username": "alice",
                        "display_name": "Alice",
                        "enterprise_name": "Acme",
                        "must_change_password": false
                    }
                })
                .to_string(),
            )
            .create_async()
            .await;

        let config_path = format!(
            "/api/v1/client/runtime-config?adapters={}",
            Adapter::query_value()
        );
        let _cfg = server
            .mock("GET", config_path.as_str())
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "config_version": "v1",
                    "ttl_seconds": 60,
                    "models": [{
                        "public_model_id": "studio-img",
                        "display_name": "Studio Img",
                        "capability": "image",
                        "sort_order": 10,
                        "route": {
                            "revision": "rev-99",
                            "key_id": 42,
                            "adapter_type": "openai_image_async",
                            "base_url": "https://upstream.invalid/v1",
                            "auth_type": "bearer",
                            "api_key": "test-key-SENTINEL-42",
                            "upstream_model_id": "upstream-img",
                            "extra_headers": {},
                            "request_profile": {}
                        }
                    }]
                })
                .to_string(),
            )
            .create_async()
            .await;

        let state = ManagedState::with_base_url(server.url());
        state.login("alice", "Password123!").await.unwrap();
        let snap = state.route("studio-img").await.unwrap();
        assert_eq!(snap.route.key_id, Some(42));
        let dbg = format!("{:?}", snap.route);
        assert!(!dbg.contains("test-key-SENTINEL-42"));
    }
}
