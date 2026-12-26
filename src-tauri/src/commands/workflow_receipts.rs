use std::collections::HashSet;

use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use super::project_state::{resolve_db_path, run_blocking};
use crate::managed::ManagedState;

const INVALID: &str = "workflow_receipt_invalid";
const STORAGE: &str = "workflow_receipt_storage_failed";
const SESSION: &str = "workflow_session_changed";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Step {
    node_id: String,
    kind: String,
    dependency: Option<String>,
    result_node_ids: Vec<String>,
    status: String,
}

impl Step {
    fn may_advance_to(&self, next: &Step) -> bool {
        if self.node_id != next.node_id
            || self.kind != next.kind
            || self.dependency != next.dependency
        {
            return false;
        }
        let previous = self.status.as_str();
        let current = next.status.as_str();
        if (previous, current) == ("submitting", "submitted") {
            return true;
        }
        self.result_node_ids == next.result_node_ids
            && (previous == current
                || matches!(
                    (previous, current),
                    ("waiting", "submitting" | "blocked")
                        | ("submitting" | "submitted", "failed" | "blocked")
                ))
    }
}

// CanvasNodeFactory assigns UUIDs. Exclude arbitrary prompt, path, and diagnostic text.
fn parse_steps(json: &str) -> Result<Vec<Step>, String> {
    if json.len() > 64 * 1024 {
        return Err(INVALID.into());
    }
    let steps: Vec<Step> = serde_json::from_str(json).map_err(|_| INVALID)?;
    let mut ids = HashSet::new();
    if !(1..=48).contains(&steps.len()) {
        return Err(INVALID.into());
    }
    for step in &steps {
        if !matches!(step.kind.as_str(), "image" | "video")
            || !matches!(
                step.status.as_str(),
                "waiting" | "submitting" | "submitted" | "blocked" | "failed"
            )
            || step.result_node_ids.len() > if step.kind == "video" { 1 } else { 4 }
            || (step.status == "submitted" && step.result_node_ids.is_empty())
            || (matches!(step.status.as_str(), "waiting" | "submitting")
                && !step.result_node_ids.is_empty())
            || step.dependency.as_ref().is_some_and(|id| {
                step.kind != "video" || !steps.iter().any(|s| &s.node_id == id && s.kind == "image")
            })
        {
            return Err(INVALID.into());
        }
        for id in std::iter::once(&step.node_id).chain(&step.result_node_ids) {
            let uuid = Uuid::try_parse(id).map_err(|_| INVALID)?;
            if id.len() != 36 || !ids.insert(uuid) {
                return Err(INVALID.into());
            }
        }
    }
    Ok(steps)
}

struct ReceiptKey {
    owner: String,
    project: String,
    request_hash: [u8; 32],
}

impl ReceiptKey {
    fn new(owner: &str, project: &str, request: &str) -> Result<Self, String> {
        super::ai::validate_project_id(project).map_err(|_| INVALID)?;
        if [owner, request].iter().any(|id| {
            id.trim().is_empty()
                || id.trim() != *id
                || id.chars().count() > 160
                || id.contains(char::is_control)
        }) {
            return Err(INVALID.into());
        }
        Ok(Self {
            owner: owner.to_owned(),
            project: project.to_owned(),
            request_hash: Sha256::digest(request.as_bytes()).into(),
        })
    }

    fn read(&self, conn: &Connection) -> Result<Option<String>, String> {
        // No project row is an error. A missing receipt for an existing project is NULL.
        let raw: Option<String> = conn
            .query_row(
                "SELECT r.steps FROM projects p LEFT JOIN workflow_receipts r
             ON r.owner_id = ?1 AND r.project_id = p.id AND r.request_hash = ?3
             WHERE p.id = ?2",
                params![self.owner, self.project, self.request_hash.as_slice()],
                |row| row.get(0),
            )
            .map_err(|_| STORAGE)?;
        if let Some(json) = &raw {
            parse_steps(json)?;
        }
        Ok(raw)
    }

    fn write(&self, conn: &mut Connection, json: &str, create: bool) -> Result<bool, String> {
        let steps = parse_steps(json)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| STORAGE)?;
        let sql = if create {
            if steps.iter().any(|step| step.status != "waiting") {
                return Err(INVALID.into());
            }
            tx.query_row(
                "SELECT 1 FROM projects WHERE id = ?1",
                [&self.project],
                |_| Ok(()),
            )
            .map_err(|_| STORAGE)?;
            "INSERT INTO workflow_receipts (owner_id, project_id, request_hash, steps)
             VALUES (?1, ?2, ?3, ?4) ON CONFLICT(owner_id, project_id, request_hash) DO NOTHING"
        } else {
            let previous = self.read(&tx)?.ok_or(STORAGE)?;
            let original = parse_steps(&previous)?;
            if original.len() != steps.len()
                || original
                    .iter()
                    .zip(&steps)
                    .any(|(a, b)| !a.may_advance_to(b))
            {
                return Err(INVALID.into());
            }
            "UPDATE workflow_receipts SET steps = ?4
             WHERE owner_id = ?1 AND project_id = ?2 AND request_hash = ?3"
        };
        let changed = tx
            .execute(
                sql,
                params![self.owner, self.project, self.request_hash.as_slice(), json],
            )
            .map_err(|_| STORAGE)?;
        if changed != 1 && !create {
            return Err(STORAGE.into());
        }
        tx.commit().map_err(|_| STORAGE)?;
        Ok(changed == 1)
    }
}

fn owner_epoch(state: &ManagedState, owner: &str) -> Result<u64, String> {
    let (epoch, current) = state.relay_owner().map_err(|_| SESSION)?;
    if current != owner {
        return Err(SESSION.into());
    }
    Ok(epoch)
}

async fn with_receipt<T: Send + 'static>(
    app: AppHandle,
    key: ReceiptKey,
    work: impl FnOnce(&ReceiptKey, &mut Connection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let epoch = owner_epoch(&app.state::<ManagedState>(), &key.owner)?;
    run_blocking("Workflow receipt", move || {
        // A lost database must never look like an unused idempotency key.
        let path = resolve_db_path(&app).map_err(|_| STORAGE)?;
        let mut conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(|_| STORAGE)?;
        app.state::<ManagedState>()
            .with_relay_session(epoch, &key.owner, || Ok(work(&key, &mut conn)))
            .map_err(|_| SESSION)?
    })
    .await
}

#[tauri::command]
pub async fn workflow_read_receipt(
    app: AppHandle,
    user_id: String,
    project_id: String,
    request_id: String,
) -> Result<Option<String>, String> {
    let key = ReceiptKey::new(&user_id, &project_id, &request_id)?;
    with_receipt(app, key, |key, conn| key.read(conn)).await
}

#[tauri::command]
pub async fn workflow_write_receipt(
    app: AppHandle,
    user_id: String,
    project_id: String,
    request_id: String,
    json: String,
    create: bool,
) -> Result<bool, String> {
    let key = ReceiptKey::new(&user_id, &project_id, &request_id)?;
    with_receipt(app, key, move |key, conn| key.write(conn, &json, create)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    const INITIAL: &str = r#"[{"nodeId":"01234567-0123-4123-8123-0123456789ab","kind":"image","resultNodeIds":[],"status":"waiting"}]"#;

    fn setup(conn: &Connection) {
        super::super::project_state::ensure_projects_table(conn).unwrap();
        conn.execute_batch("INSERT INTO projects (id,name,created_at,updated_at,nodes_json,edges_json,viewport_json,history_json)
            VALUES ('p','Project',0,0,'[]','[]','{}','{}'), ('q','Other',0,0,'[]','[]','{}','{}');").unwrap();
    }

    #[test]
    fn one_reservation_across_concurrent_connections_and_restarts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("projects.db");
        setup(&Connection::open(&path).unwrap());
        let barrier = Arc::new(Barrier::new(4));
        let jobs: Vec<_> = (0..4)
            .map(|_| {
                let path = path.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    let mut conn = Connection::open(path).unwrap();
                    let key = ReceiptKey::new("alice", "p", "private-request").unwrap();
                    barrier.wait();
                    key.write(&mut conn, INITIAL, true).unwrap()
                })
            })
            .collect();
        let winners = jobs
            .into_iter()
            .map(|j| j.join().unwrap())
            .filter(|won| *won)
            .count();
        assert_eq!(winners, 1);
        let mut conn = Connection::open(&path).unwrap();
        let key = ReceiptKey::new("alice", "p", "private-request").unwrap();
        let next = INITIAL.replace("waiting", "submitting");
        assert!(key.write(&mut conn, &next, false).unwrap());
        drop(conn);
        let mut conn = Connection::open(&path).unwrap();
        assert_eq!(key.read(&conn).unwrap(), Some(next));
        assert!(!key.write(&mut conn, INITIAL, true).unwrap());
        for (user, project) in [("bob", "p"), ("alice", "q")] {
            let other = ReceiptKey::new(user, project, "private-request").unwrap();
            assert_eq!(other.read(&conn).unwrap(), None);
            assert!(other.write(&mut conn, INITIAL, false).is_err());
        }
        conn.execute("DELETE FROM projects WHERE id = 'p'", [])
            .unwrap();
        assert!(key.read(&conn).is_err());
        assert!(key.write(&mut conn, INITIAL, true).is_err());
        assert_eq!(
            conn.query_row(
                "SELECT length(request_hash) FROM workflow_receipts",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            32
        );
    }

    #[test]
    fn only_advances_reserved_steps_and_keeps_their_result_ids() {
        let mut conn = Connection::open_in_memory().unwrap();
        setup(&conn);
        assert!(ReceiptKey::new("alice", "../p", "job").is_err());
        let key = ReceiptKey::new("alice", "p", "job").unwrap();
        let submitting = INITIAL.replace("waiting", "submitting");
        let submitted = INITIAL
            .replace("waiting", "submitted")
            .replace("[]", r#"["abc12345-0123-4123-8123-0123456789ab"]"#);
        assert!(key.write(&mut conn, &submitting, true).is_err());
        assert!(key.write(&mut conn, INITIAL, true).unwrap());
        assert!(key.write(&mut conn, &submitted, false).is_err());
        assert!(key.write(&mut conn, &submitting, false).unwrap());
        assert!(key.write(&mut conn, INITIAL, false).is_err());
        assert!(key.write(&mut conn, &submitted, false).unwrap());
        assert!(key.write(&mut conn, &submitted, false).unwrap());
        assert!(key
            .write(&mut conn, &submitted.replace("abc12345", "abcd1234"), false)
            .is_err());
        assert!(key
            .write(&mut conn, &submitted.replace("submitted", "failed"), false)
            .unwrap());
        assert!(key.write(&mut conn, &submitted, false).is_err());
    }

    #[test]
    fn rejects_untrusted_payloads_and_never_replaces_a_corrupted_receipt() {
        let mut conn = Connection::open_in_memory().unwrap();
        setup(&conn);
        let key = ReceiptKey::new("alice", "p", "job").unwrap();
        for invalid in [
            "[]".to_string(),
            "invalid".to_string(),
            INITIAL.replace("waiting", "unknown"),
            INITIAL.replace("01234567-0123-4123-8123-0123456789ab", "/private/path"),
            INITIAL.replace("{", r#"{"prompt":"sensitive","#),
        ] {
            assert!(key.write(&mut conn, &invalid, true).is_err());
        }
        assert!(key.write(&mut conn, INITIAL, true).unwrap());
        conn.execute("UPDATE workflow_receipts SET steps = 'broken'", [])
            .unwrap();
        assert!(key.read(&conn).is_err());
        assert!(!key.write(&mut conn, INITIAL, true).unwrap());
        assert!(key.read(&conn).is_err());
        let state = ManagedState::with_base_url("http://127.0.0.1:0".into());
        assert!(owner_epoch(&state, "alice").is_err());
    }
}
