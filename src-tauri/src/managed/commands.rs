use crate::managed::session_file::{SessionFileStore, SESSION_FILE_NAME};
use crate::managed::state::ManagedState;
use crate::managed::types::{AgentStreamEvent, ManagedError, PublicModel, PublicSession};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

fn usage_db_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("projects.db"))
}

fn spawn_usage_outbox_flush(app: &AppHandle) {
    if let Some(db_path) = usage_db_path(app) {
        crate::managed::usage::spawn_usage_outbox_flush(app, db_path);
    }
}

#[tauri::command]
pub async fn managed_login(
    app: AppHandle,
    state: State<'_, ManagedState>,
    username: String,
    password: String,
) -> Result<PublicSession, ManagedError> {
    let session = state.login(&username, &password).await?;
    spawn_usage_outbox_flush(&app);
    Ok(session)
}

#[tauri::command]
pub async fn managed_restore(
    app: AppHandle,
    state: State<'_, ManagedState>,
) -> Result<Option<PublicSession>, ManagedError> {
    if !state.has_session_store() {
        if let Ok(app_data_dir) = app.path().app_data_dir() {
            state.set_session_store(SessionFileStore::new(app_data_dir.join(SESSION_FILE_NAME)));
        }
    }
    let session = state.restore().await?;
    if session.is_some() {
        spawn_usage_outbox_flush(&app);
    }
    Ok(session)
}

#[tauri::command]
pub async fn managed_session(
    state: State<'_, ManagedState>,
) -> Result<Option<PublicSession>, ManagedError> {
    Ok(state.session())
}

#[tauri::command]
pub async fn managed_logout(
    app: AppHandle,
    state: State<'_, ManagedState>,
) -> Result<(), ManagedError> {
    if let Some(db_path) = usage_db_path(&app) {
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            crate::managed::usage::flush_usage_outbox(&db_path, &state),
        )
        .await;
    }
    state.logout().await
}

#[tauri::command]
pub async fn managed_change_password(
    app: AppHandle,
    state: State<'_, ManagedState>,
    current_password: String,
    new_password: String,
) -> Result<PublicSession, ManagedError> {
    let session = state
        .change_password(&current_password, &new_password)
        .await?;
    spawn_usage_outbox_flush(&app);
    Ok(session)
}

#[tauri::command]
pub async fn managed_catalog(
    state: State<'_, ManagedState>,
    force_refresh: Option<bool>,
) -> Result<Vec<PublicModel>, ManagedError> {
    if force_refresh == Some(true) {
        state.refresh_catalog().await
    } else {
        state.catalog().await
    }
}

#[tauri::command]
pub async fn agent_chat_stream(
    state: State<'_, ManagedState>,
    request_id: String,
    public_model_id: String,
    body_json: String,
    on_event: Channel<AgentStreamEvent>,
) -> Result<(), ManagedError> {
    crate::managed::agent_stream::start_agent_chat_stream(
        &state,
        request_id,
        public_model_id,
        body_json,
        move |event| on_event.send(event).is_ok(),
    )
    .await
}

#[tauri::command]
pub async fn agent_chat_cancel(request_id: String) -> Result<(), ManagedError> {
    crate::managed::agent_stream::cancel_agent_chat_stream(&request_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::managed::types::{Adapter, ManagedErrorCode};

    #[tokio::test]
    async fn restore_returns_none_and_missing_or_withdrawn_models_return_expected_errors() {
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "access_token": "access-1",
                    "access_expires_at": "2099-01-01T00:00:00Z",
                    "refresh_token": "refresh-1",
                    "refresh_expires_at": "2099-01-01T00:00:00Z",
                    "account": {
                        "user_id": "u-1",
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
        let _cfg_with_model = server
            .mock("GET", config_path.as_str())
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "config_version": 1,
                    "ttl_seconds": 0,
                    "models": [{
                        "public_model_id": "studio-image-1",
                        "display_name": "Studio Image",
                        "capability": "image",
                        "sort_order": 1,
                        "route": {
                            "revision": "rev-1",
                            "adapter_type": "openai_image",
                            "base_url": "https://upstream.invalid/v1",
                            "auth_type": "bearer",
                            "api_key": "test-key-SENTINEL-c3d4",
                            "upstream_model_id": "upstream-model-SENTINEL-2",
                            "extra_headers": {},
                            "request_profile": {}
                        }
                    }]
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let _cfg_empty = server
            .mock("GET", config_path.as_str())
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "config_version": 2,
                    "ttl_seconds": 900,
                    "models": []
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let state = ManagedState::with_base_url(server.url());
        assert!(state.restore().await.expect("restore ok").is_none());

        state.login("alice", "pass").await.expect("login ok");
        let missing = state.route("nonexistent-model").await.unwrap_err();
        assert_eq!(missing.code, ManagedErrorCode::ModelUnavailable);

        // Next call refreshes config to empty models -> model withdrawn -> route_changed
        let withdrawn = state
            .route_for_poll("studio-image-1", "rev-1")
            .await
            .unwrap_err();
        assert_eq!(withdrawn.code, ManagedErrorCode::RouteChanged);
    }
}
