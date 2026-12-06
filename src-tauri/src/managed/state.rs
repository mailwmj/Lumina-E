use crate::managed::control_plane::{
    resolve_control_plane_base_url, AuthedCallError, ControlPlaneClient, LogoutOutcome,
};
use crate::managed::secret::Secret;
use crate::managed::session_file::{LoadOutcome, PersistedSession, SessionFileStore};
use crate::managed::types::{
    parse_expires_at, ManagedError, ManagedErrorCode, ModelCapability, PublicAccount, PublicModel,
    PublicSession, Route, RouteSnapshot, RuntimeConfigModelError, RuntimeConfigResponse,
    SessionChangedEvent, SessionChangedReason, TokensResponse, UsageReportItem, UsageReportResponse,
};
use chrono::{DateTime, Utc};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tracing::{info, warn};

pub const DEFAULT_ROUTE_TTL: Duration = Duration::from_secs(900);

pub type SessionChangedSink = Arc<dyn Fn(SessionChangedEvent) + Send + Sync>;

struct Session {
    access: Secret,
    access_expires_at: Option<DateTime<Utc>>,
    refresh: Secret,
    #[allow(dead_code)]
    refresh_expires_at: Option<DateTime<Utc>>,
    account: PublicAccount,
    routes: HashMap<String, Route>,
    models: Vec<PublicModel>,
    routes_loaded: bool,
    routes_expire_at: Instant,
}

impl Session {
    fn from_tokens(tokens: TokensResponse) -> Self {
        Self {
            access: tokens.access_token,
            access_expires_at: parse_expires_at(tokens.access_expires_at.as_ref()),
            refresh: tokens.refresh_token,
            refresh_expires_at: parse_expires_at(tokens.refresh_expires_at.as_ref()),
            account: tokens.account,
            routes: HashMap::new(),
            models: Vec::new(),
            routes_loaded: false,
            routes_expire_at: Instant::now(),
        }
    }

    fn routes_are_fresh(&self, now: Instant) -> bool {
        self.routes_loaded && now < self.routes_expire_at
    }

    fn access_is_expired(&self) -> bool {
        self.access_expires_at
            .map(|expires_at| Utc::now() >= expires_at)
            .unwrap_or(false)
    }

    fn to_persisted(&self) -> PersistedSession {
        PersistedSession {
            refresh_token: self.refresh.clone(),
            refresh_expires_at: self.refresh_expires_at,
            account: self.account.clone(),
        }
    }
}

pub struct ManagedState {
    session: RwLock<Option<Session>>,
    epoch: Arc<AtomicU64>,
    refresh_gate: tokio::sync::Mutex<()>,
    client: ControlPlaneClient,
    session_changed_sink: RwLock<Option<SessionChangedSink>>,
    session_store: RwLock<Option<SessionFileStore>>,
    file_lock: std::sync::Mutex<()>,
}

fn relay_auth_expired() -> ManagedError {
    ManagedError::non_retryable(ManagedErrorCode::AuthExpired)
}

impl ManagedState {
    pub fn new() -> Self {
        Self::with_base_url(resolve_control_plane_base_url())
    }

    pub fn with_base_url(base_url: String) -> Self {
        Self {
            session: RwLock::new(None),
            epoch: Arc::new(AtomicU64::new(0)),
            refresh_gate: tokio::sync::Mutex::new(()),
            client: ControlPlaneClient::new(base_url),
            session_changed_sink: RwLock::new(None),
            session_store: RwLock::new(None),
            file_lock: std::sync::Mutex::new(()),
        }
    }

    pub fn set_session_store(&self, store: SessionFileStore) {
        let mut guard = self
            .session_store
            .write()
            .expect("session store lock poisoned");
        *guard = Some(store);
    }

    pub fn has_session_store(&self) -> bool {
        self.session_store
            .read()
            .expect("session store lock poisoned")
            .is_some()
    }

    fn session_store(&self) -> Option<SessionFileStore> {
        self.session_store
            .read()
            .expect("session store lock poisoned")
            .clone()
    }

    fn persist_session_if_epoch(&self, expected_epoch: u64, persisted: &PersistedSession) {
        let _file_guard = self.file_lock.lock().expect("session file lock poisoned");
        if self.epoch.load(Ordering::SeqCst) != expected_epoch {
            return;
        }
        if let Some(store) = self.session_store() {
            store.save(persisted);
        }
    }

    fn delete_session_file_if_epoch(&self, expected_epoch: u64) {
        let _file_guard = self.file_lock.lock().expect("session file lock poisoned");
        if self.epoch.load(Ordering::SeqCst) != expected_epoch {
            return;
        }
        if let Some(store) = self.session_store() {
            store.delete();
        }
    }

    fn load_session_file(&self) -> Option<LoadOutcome> {
        let _file_guard = self.file_lock.lock().expect("session file lock poisoned");
        self.session_store().map(|store| store.load())
    }

    pub fn set_session_changed_sink(&self, sink: SessionChangedSink) {
        let mut guard = self
            .session_changed_sink
            .write()
            .expect("session changed sink lock poisoned");
        *guard = Some(sink);
    }

    fn emit_session_changed(&self, reason: SessionChangedReason) {
        let sink = {
            let guard = self
                .session_changed_sink
                .read()
                .expect("session changed sink lock poisoned");
            guard.clone()
        };
        if let Some(sink) = sink {
            sink(SessionChangedEvent { reason });
        }
    }

    fn clear_session_if_epoch(&self, expected_epoch: u64, reason: SessionChangedReason) {
        let cleared_epoch = {
            let mut guard = self.session.write().expect("managed session lock poisoned");
            if self.epoch.load(Ordering::SeqCst) != expected_epoch {
                None
            } else {
                let next_epoch = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
                guard.take().map(|_| next_epoch)
            }
        };
        if let Some(new_epoch) = cleared_epoch {
            self.delete_session_file_if_epoch(new_epoch);
            self.emit_session_changed(reason);
        }
    }

    fn mark_password_change_required_if_epoch(&self, expected_epoch: u64) {
        let updated = {
            let mut guard = self.session.write().expect("managed session lock poisoned");
            if self.epoch.load(Ordering::SeqCst) != expected_epoch {
                false
            } else if let Some(session) = guard.as_mut() {
                session.account.must_change_password = true;
                true
            } else {
                false
            }
        };
        if updated {
            self.emit_session_changed(SessionChangedReason::PasswordChangeRequired);
        }
    }

    /// Current session epoch. Incremented on every login, logout, forced clear, or password change.
    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    pub fn epoch_handle(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.epoch)
    }

    pub fn session(&self) -> Option<PublicSession> {
        let guard = self.session.read().expect("managed session lock poisoned");
        guard.as_ref().map(|s| PublicSession {
            account: s.account.clone(),
        })
    }

    /// Restore a previously persisted session from `session.bin` by exchanging its refresh token.
    /// - Corrupted / wrong-machine file -> deletes file and returns `Ok(None)`.
    /// - Control plane 200 -> establishes in-memory session, writes rotated refresh, returns `Ok(Some)`.
    /// - Control plane 401/403 -> deletes file and returns `Ok(None)`.
    /// - Control plane 5xx / offline -> preserves file and returns `Ok(None)`.
    pub async fn restore(&self) -> Result<Option<PublicSession>, ManagedError> {
        let _gate = self.refresh_gate.lock().await;
        let start_epoch = {
            let guard = self.session.read().expect("managed session lock poisoned");
            if let Some(existing) = guard.as_ref() {
                return Ok(Some(PublicSession {
                    account: existing.account.clone(),
                }));
            }
            self.epoch()
        };

        let persisted = match self.load_session_file() {
            None | Some(LoadOutcome::NotFound) | Some(LoadOutcome::MachineUidUnavailable) => {
                return Ok(None);
            }
            Some(LoadOutcome::CorruptedOrUnreadable) => {
                self.delete_session_file_if_epoch(start_epoch);
                return Ok(None);
            }
            Some(LoadOutcome::Loaded(session)) => session,
        };

        if self.epoch.load(Ordering::SeqCst) != start_epoch {
            return Ok(None);
        }

        match self.client.refresh(&persisted.refresh_token).await {
            Ok(tokens) => {
                let public = PublicSession {
                    account: tokens.account.clone(),
                };
                let session = Session::from_tokens(tokens);
                let rotated = session.to_persisted();
                let committed_epoch = {
                    let mut guard = self.session.write().expect("managed session lock poisoned");
                    if self.epoch.load(Ordering::SeqCst) != start_epoch {
                        None
                    } else {
                        let new_epoch = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
                        *guard = Some(session);
                        Some(new_epoch)
                    }
                };
                let Some(new_epoch) = committed_epoch else {
                    info!(event = "managed.restore", result = "discarded_stale_epoch");
                    return Ok(None);
                };
                self.persist_session_if_epoch(new_epoch, &rotated);
                info!(event = "managed.restore", result = "ok");
                Ok(Some(public))
            }
            Err(err) => {
                if matches!(
                    err.code,
                    ManagedErrorCode::AuthExpired
                        | ManagedErrorCode::AccountDisabled
                        | ManagedErrorCode::EnterpriseSuspended
                        | ManagedErrorCode::EnterpriseExpired
                ) {
                    self.delete_session_file_if_epoch(start_epoch);
                    warn!(
                        event = "managed.restore",
                        code = err.code.as_str(),
                        result = "file_deleted"
                    );
                } else {
                    warn!(
                        event = "managed.restore",
                        code = err.code.as_str(),
                        result = "file_preserved"
                    );
                }
                Ok(None)
            }
        }
    }

    pub async fn login(&self, username: &str, password: &str) -> Result<PublicSession, ManagedError> {
        let tokens = self.client.login(username, password).await?;
        let public = PublicSession {
            account: tokens.account.clone(),
        };
        let session = Session::from_tokens(tokens);
        let persisted = session.to_persisted();
        let new_epoch = {
            let mut guard = self.session.write().expect("managed session lock poisoned");
            let next_epoch = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
            *guard = Some(session);
            next_epoch
        };
        self.persist_session_if_epoch(new_epoch, &persisted);
        Ok(public)
    }

    pub async fn report_usage(
        &self,
        events: &[UsageReportItem],
    ) -> Result<UsageReportResponse, ManagedError> {
        if events.is_empty() {
            return Ok(UsageReportResponse {
                accepted: 0,
                duplicates: 0,
                rejected: Vec::new(),
            });
        }

        let (start_epoch, mut access, access_expired) = {
            let guard = self.session.read().expect("managed session lock poisoned");
            let Some(session) = guard.as_ref() else {
                return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
            };
            (
                self.epoch(),
                session.access.clone(),
                session.access_is_expired(),
            )
        };

        let mut already_refreshed = false;
        if access_expired {
            access = self
                .single_flight_refresh_tokens(start_epoch, &access)
                .await?;
            already_refreshed = true;
        }

        let response = match self.client.report_usage(&access, events).await {
            Ok(resp) => Ok(resp),
            Err(AuthedCallError::AccessUnauthorized) if !already_refreshed => {
                if self.epoch.load(Ordering::SeqCst) != start_epoch {
                    return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
                }
                let refreshed_access = self
                    .single_flight_refresh_tokens(start_epoch, &access)
                    .await?;
                if self.epoch.load(Ordering::SeqCst) != start_epoch {
                    return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
                }
                match self.client.report_usage(&refreshed_access, events).await {
                    Ok(resp) => Ok(resp),
                    Err(AuthedCallError::AccessUnauthorized) => {
                        self.clear_session_if_epoch(start_epoch, SessionChangedReason::Expired);
                        Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired))
                    }
                    Err(AuthedCallError::Managed(err)) => Err(err),
                }
            }
            Err(AuthedCallError::AccessUnauthorized) => {
                self.clear_session_if_epoch(start_epoch, SessionChangedReason::Expired);
                Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired))
            }
            Err(AuthedCallError::Managed(err)) => Err(err),
        };

        if let Err(ref err) = response {
            if matches!(
                err.code,
                ManagedErrorCode::AccountDisabled
                    | ManagedErrorCode::EnterpriseSuspended
                    | ManagedErrorCode::EnterpriseExpired
            ) {
                self.clear_session_if_epoch(start_epoch, SessionChangedReason::Disabled);
            }
        }

        response
    }

    pub(crate) fn relay_owner(&self) -> Result<(u64, String), ManagedError> {
        let guard = self.session.read().expect("managed session lock poisoned");
        let session = guard.as_ref().ok_or_else(relay_auth_expired)?;
        Ok((self.epoch(), session.account.user_id.clone()))
    }

    pub(crate) fn with_relay_session<T>(
        &self,
        epoch: u64,
        owner: &str,
        commit: impl FnOnce() -> Result<T, ManagedError>,
    ) -> Result<T, ManagedError> {
        // Keep login/logout from advancing the epoch during result publication.
        let guard = self.session.read().expect("managed session lock poisoned");
        if self.epoch() != epoch || !guard.as_ref().is_some_and(|s| s.account.user_id == owner) {
            return Err(relay_auth_expired());
        }
        commit()
    }

    pub(crate) async fn relay_call(
        &self,
        epoch: u64,
        owner: &str,
        method: reqwest::Method,
        job_path: Option<&str>,
        body: Option<&serde_json::Value>,
    ) -> Result<reqwest::Response, ManagedError> {
        let (mut access, expired) = {
            let guard = self.session.read().expect("managed session lock poisoned");
            let session = guard.as_ref().filter(|s| s.account.user_id == owner)
                .ok_or_else(relay_auth_expired)?;
            if self.epoch() != epoch {
                return Err(relay_auth_expired());
            }
            (session.access.clone(), session.access_is_expired())
        };
        if expired {
            access = self.single_flight_refresh_tokens(epoch, &access).await?;
        }
        self.with_relay_session(epoch, owner, || Ok(()))?;
        let mut response = self.client.relay(method.clone(), job_path, &access, body).await;
        if matches!(response, Err(AuthedCallError::AccessUnauthorized)) && !expired {
            access = self.single_flight_refresh_tokens(epoch, &access).await?;
            self.with_relay_session(epoch, owner, || Ok(()))?;
            response = self.client.relay(method, job_path, &access, body).await;
        }
        match response {
            Ok(response) => self.with_relay_session(epoch, owner, || Ok(response)),
            Err(AuthedCallError::AccessUnauthorized) => {
                self.clear_session_if_epoch(epoch, SessionChangedReason::Expired);
                Err(relay_auth_expired())
            }
            Err(AuthedCallError::Managed(error)) => {
                let reason = match error.code {
                    ManagedErrorCode::PasswordChangeRequired => Some(SessionChangedReason::PasswordChangeRequired),
                    ManagedErrorCode::AccountDisabled | ManagedErrorCode::EnterpriseExpired
                    | ManagedErrorCode::EnterpriseSuspended => Some(SessionChangedReason::Disabled),
                    _ => None,
                };
                if let Some(reason) = reason {
                    self.clear_session_if_epoch(epoch, reason);
                }
                Err(error)
            }
        }
    }

    pub async fn logout(&self) -> Result<(), ManagedError> {
        let (previous, new_epoch) = {
            let mut guard = self.session.write().expect("managed session lock poisoned");
            let next_epoch = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
            (guard.take(), next_epoch)
        };
        self.delete_session_file_if_epoch(new_epoch);
        if let Some(prev) = previous {
            self.emit_session_changed(SessionChangedReason::Logout);
            if self.client.logout(&prev.access).await == LogoutOutcome::AccessUnauthorized {
                if let Ok(tokens) = self.client.refresh(&prev.refresh).await {
                    let _ = self.client.logout(&tokens.access_token).await;
                }
            }
        }
        Ok(())
    }

    pub async fn change_password(
        &self,
        current_password: &str,
        new_password: &str,
    ) -> Result<PublicSession, ManagedError> {
        let (start_epoch, mut access, access_expired) = {
            let guard = self.session.read().expect("managed session lock poisoned");
            let Some(session) = guard.as_ref() else {
                return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
            };
            (
                self.epoch(),
                session.access.clone(),
                session.access_is_expired(),
            )
        };

        let mut already_refreshed = false;
        if access_expired {
            access = self.single_flight_refresh_tokens(start_epoch, &access).await?;
            already_refreshed = true;
        }

        let response = match self
            .client
            .change_password(&access, current_password, new_password)
            .await
        {
            Ok(tokens) => Ok(tokens),
            Err(AuthedCallError::AccessUnauthorized) if !already_refreshed => {
                if self.epoch.load(Ordering::SeqCst) != start_epoch {
                    return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
                }
                let refreshed_access = self.single_flight_refresh_tokens(start_epoch, &access).await?;
                if self.epoch.load(Ordering::SeqCst) != start_epoch {
                    return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
                }
                match self
                    .client
                    .change_password(&refreshed_access, current_password, new_password)
                    .await
                {
                    Ok(tokens) => Ok(tokens),
                    Err(AuthedCallError::AccessUnauthorized) => {
                        self.clear_session_if_epoch(start_epoch, SessionChangedReason::Expired);
                        Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired))
                    }
                    Err(AuthedCallError::Managed(err)) => Err(err),
                }
            }
            Err(AuthedCallError::AccessUnauthorized) => {
                self.clear_session_if_epoch(start_epoch, SessionChangedReason::Expired);
                Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired))
            }
            Err(AuthedCallError::Managed(err)) => Err(err),
        };

        match response {
            Ok(tokens) => {
                let public = PublicSession {
                    account: tokens.account.clone(),
                };
                let session = Session::from_tokens(tokens);
                let persisted = session.to_persisted();
                let new_epoch = {
                    let mut guard = self.session.write().expect("managed session lock poisoned");
                    if self.epoch.load(Ordering::SeqCst) != start_epoch {
                        return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
                    }
                    let next_epoch = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
                    *guard = Some(session);
                    next_epoch
                };
                self.persist_session_if_epoch(new_epoch, &persisted);
                self.emit_session_changed(SessionChangedReason::PasswordChanged);
                Ok(public)
            }
            Err(err) => {
                if matches!(
                    err.code,
                    ManagedErrorCode::AccountDisabled
                        | ManagedErrorCode::EnterpriseSuspended
                        | ManagedErrorCode::EnterpriseExpired
                ) {
                    self.clear_session_if_epoch(start_epoch, SessionChangedReason::Disabled);
                }
                Err(err)
            }
        }
    }

    pub async fn catalog(&self) -> Result<Vec<PublicModel>, ManagedError> {
        let start_epoch = {
            let guard = self.session.read().expect("managed session lock poisoned");
            let Some(session) = guard.as_ref() else {
                return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
            };
            let epoch = self.epoch();
            if session.routes_are_fresh(Instant::now()) {
                return Ok(session.models.clone());
            }
            epoch
        };

        self.ensure_fresh_routes(start_epoch).await?;
        let guard = self.session.read().expect("managed session lock poisoned");
        if self.epoch.load(Ordering::SeqCst) != start_epoch {
            return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
        }
        let Some(session) = guard.as_ref() else {
            return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
        };
        Ok(session.models.clone())
    }

    /// Resolve the active route for `public_model_id`.
    /// Refreshes runtime-config single-flight when the 15-minute route TTL has expired.
    /// Returns `model_unavailable` if the model is absent from the active catalog.
    pub async fn route(&self, public_model_id: &str) -> Result<RouteSnapshot, ManagedError> {
        let start_epoch = {
            let guard = self.session.read().expect("managed session lock poisoned");
            let Some(session) = guard.as_ref() else {
                return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
            };
            let epoch = self.epoch();
            if session.routes_are_fresh(Instant::now()) {
                return session
                    .routes
                    .get(public_model_id)
                    .cloned()
                    .map(|route| RouteSnapshot {
                        route,
                        public_model_id: public_model_id.to_string(),
                        epoch,
                    })
                    .ok_or_else(|| ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable));
            }
            epoch
        };

        self.ensure_fresh_routes(start_epoch).await?;
        let guard = self.session.read().expect("managed session lock poisoned");
        if self.epoch.load(Ordering::SeqCst) != start_epoch {
            return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
        }
        let Some(session) = guard.as_ref() else {
            return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
        };
        session
            .routes
            .get(public_model_id)
            .cloned()
            .map(|route| RouteSnapshot {
                route,
                public_model_id: public_model_id.to_string(),
                epoch: start_epoch,
            })
            .ok_or_else(|| ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable))
    }

    /// Resolve the route for an in-flight polling job that was submitted under `expected_revision`.
    /// - If refresh succeeds and the model is missing or revision differs -> `route_changed`.
    /// - If control plane is unreachable (non-401/403):
    ///   - returns the stale in-session route snapshot when one exists and matches `expected_revision`;
    ///   - returns `control_plane_unavailable` (`retryable: true`) on cold start when no snapshot exists yet.
    pub async fn route_for_poll(
        &self,
        public_model_id: &str,
        expected_revision: &str,
    ) -> Result<RouteSnapshot, ManagedError> {
        let start_epoch = {
            let guard = self.session.read().expect("managed session lock poisoned");
            let Some(session) = guard.as_ref() else {
                return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
            };
            let epoch = self.epoch();
            if session.routes_are_fresh(Instant::now()) {
                return match session.routes.get(public_model_id) {
                    Some(route) if route.revision == expected_revision => Ok(RouteSnapshot {
                        route: route.clone(),
                        public_model_id: public_model_id.to_string(),
                        epoch,
                    }),
                    _ => Err(ManagedError::non_retryable(ManagedErrorCode::RouteChanged)),
                };
            }
            epoch
        };

        match self.ensure_fresh_routes(start_epoch).await {
            Ok(()) => {
                let guard = self.session.read().expect("managed session lock poisoned");
                if self.epoch.load(Ordering::SeqCst) != start_epoch {
                    return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
                }
                let Some(session) = guard.as_ref() else {
                    return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
                };
                match session.routes.get(public_model_id) {
                    Some(route) if route.revision == expected_revision => Ok(RouteSnapshot {
                        route: route.clone(),
                        public_model_id: public_model_id.to_string(),
                        epoch: start_epoch,
                    }),
                    _ => Err(ManagedError::non_retryable(ManagedErrorCode::RouteChanged)),
                }
            }
            Err(err)
                if matches!(
                    err.code,
                    ManagedErrorCode::ControlPlaneUnavailable
                        | ManagedErrorCode::RateLimited
                        | ManagedErrorCode::UpstreamTimeout
                ) =>
            {
                let guard = self.session.read().expect("managed session lock poisoned");
                if self.epoch.load(Ordering::SeqCst) != start_epoch {
                    return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
                }
                let Some(session) = guard.as_ref() else {
                    return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
                };
                if !session.routes_loaded {
                    return Err(ManagedError::retryable(
                        ManagedErrorCode::ControlPlaneUnavailable,
                    ));
                }
                match session.routes.get(public_model_id) {
                    Some(route) if route.revision == expected_revision => Ok(RouteSnapshot {
                        route: route.clone(),
                        public_model_id: public_model_id.to_string(),
                        epoch: start_epoch,
                    }),
                    Some(_) => Err(ManagedError::non_retryable(ManagedErrorCode::RouteChanged)),
                    None => Err(ManagedError::retryable(
                        ManagedErrorCode::ControlPlaneUnavailable,
                    )),
                }
            }
            Err(err) => Err(err),
        }
    }

    async fn single_flight_refresh_tokens(
        &self,
        start_epoch: u64,
        stale_access: &Secret,
    ) -> Result<Secret, ManagedError> {
        if self.epoch.load(Ordering::SeqCst) != start_epoch {
            return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
        }
        let _gate = self.refresh_gate.lock().await;
        let refresh_token = {
            let guard = self.session.read().expect("managed session lock poisoned");
            if self.epoch.load(Ordering::SeqCst) != start_epoch {
                return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
            }
            let Some(session) = guard.as_ref() else {
                return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
            };
            if session.access != *stale_access && !session.access_is_expired() {
                return Ok(session.access.clone());
            }
            session.refresh.clone()
        };

        self.perform_refresh_locked(start_epoch, &refresh_token).await
    }

    async fn perform_refresh_locked(
        &self,
        start_epoch: u64,
        refresh_token: &Secret,
    ) -> Result<Secret, ManagedError> {
        if self.epoch.load(Ordering::SeqCst) != start_epoch {
            return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
        }
        match self.client.refresh(refresh_token).await {
            Ok(tokens) => {
                let new_access = tokens.access_token.clone();
                let persisted = {
                    let mut guard = self.session.write().expect("managed session lock poisoned");
                    if self.epoch.load(Ordering::SeqCst) != start_epoch {
                        return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
                    }
                    let Some(session) = guard.as_mut() else {
                        return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
                    };
                    session.access = tokens.access_token;
                    session.access_expires_at = parse_expires_at(tokens.access_expires_at.as_ref());
                    session.refresh = tokens.refresh_token;
                    session.refresh_expires_at = parse_expires_at(tokens.refresh_expires_at.as_ref());
                    session.account = tokens.account;
                    session.to_persisted()
                };
                self.persist_session_if_epoch(start_epoch, &persisted);
                Ok(new_access)
            }
            Err(err) => {
                match err.code {
                    ManagedErrorCode::AuthExpired => {
                        self.clear_session_if_epoch(start_epoch, SessionChangedReason::Expired);
                    }
                    ManagedErrorCode::AccountDisabled
                    | ManagedErrorCode::EnterpriseSuspended
                    | ManagedErrorCode::EnterpriseExpired => {
                        self.clear_session_if_epoch(start_epoch, SessionChangedReason::Disabled);
                    }
                    _ => {}
                }
                Err(err)
            }
        }
    }

    async fn ensure_fresh_routes(&self, start_epoch: u64) -> Result<(), ManagedError> {
        let _gate = self.refresh_gate.lock().await;
        let (mut access, refresh_token, access_expired) = {
            let guard = self.session.read().expect("managed session lock poisoned");
            if self.epoch.load(Ordering::SeqCst) != start_epoch {
                return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
            }
            let Some(session) = guard.as_ref() else {
                return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
            };
            if session.routes_are_fresh(Instant::now()) {
                return Ok(());
            }
            (
                session.access.clone(),
                session.refresh.clone(),
                session.access_is_expired(),
            )
        };

        let mut already_refreshed = false;
        if access_expired {
            access = self.perform_refresh_locked(start_epoch, &refresh_token).await?;
            already_refreshed = true;
        }

        if self.epoch.load(Ordering::SeqCst) != start_epoch {
            return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
        }

        let config = match self.client.runtime_config(&access).await {
            Ok(cfg) => Ok(cfg),
            Err(AuthedCallError::AccessUnauthorized) if !already_refreshed => {
                if self.epoch.load(Ordering::SeqCst) != start_epoch {
                    return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
                }
                let new_access = self.perform_refresh_locked(start_epoch, &refresh_token).await?;
                if self.epoch.load(Ordering::SeqCst) != start_epoch {
                    return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
                }
                match self.client.runtime_config(&new_access).await {
                    Ok(cfg) => Ok(cfg),
                    Err(AuthedCallError::AccessUnauthorized) => {
                        self.clear_session_if_epoch(start_epoch, SessionChangedReason::Expired);
                        Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired))
                    }
                    Err(AuthedCallError::Managed(err)) => Err(err),
                }
            }
            Err(AuthedCallError::AccessUnauthorized) => {
                self.clear_session_if_epoch(start_epoch, SessionChangedReason::Expired);
                Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired))
            }
            Err(AuthedCallError::Managed(err)) => Err(err),
        };

        match config {
            Ok(cfg) => self.commit_runtime_config(start_epoch, cfg),
            Err(err) => {
                match err.code {
                    ManagedErrorCode::PasswordChangeRequired => {
                        self.mark_password_change_required_if_epoch(start_epoch);
                    }
                    ManagedErrorCode::AccountDisabled
                    | ManagedErrorCode::EnterpriseSuspended
                    | ManagedErrorCode::EnterpriseExpired => {
                        self.clear_session_if_epoch(start_epoch, SessionChangedReason::Disabled);
                    }
                    _ => {}
                }
                Err(err)
            }
        }
    }

    fn commit_runtime_config(
        &self,
        start_epoch: u64,
        config: RuntimeConfigResponse,
    ) -> Result<(), ManagedError> {
        let ttl = Duration::from_secs(
            config
                .ttl_seconds
                .unwrap_or(DEFAULT_ROUTE_TTL.as_secs()),
        );
        let mut models = Vec::with_capacity(config.models.len());
        let mut routes = HashMap::with_capacity(config.models.len());
        for wire in config.models {
            let (public_model, route) = match wire.into_public_and_route() {
                Ok(model_and_route) => model_and_route,
                Err(RuntimeConfigModelError::InvalidOptions(
                    ModelCapability::Model3d
                    | ModelCapability::Model3dSplit
                    | ModelCapability::ImageMatting,
                )) => continue,
                Err(
                    RuntimeConfigModelError::InvalidOptions(_) | RuntimeConfigModelError::InvalidRoute,
                ) => {
                    return Err(ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable));
                }
            };
            if let Some(route) = route {
                routes.insert(public_model.public_model_id.clone(), route);
            }
            models.push(public_model);
        }
        models.sort_by_key(|m| m.sort_order);

        let mut guard = self.session.write().expect("managed session lock poisoned");
        if self.epoch.load(Ordering::SeqCst) != start_epoch {
            return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
        }
        let Some(session) = guard.as_mut() else {
            return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
        };
        session.routes = routes;
        session.models = models;
        session.routes_loaded = true;
        session.routes_expire_at = Instant::now() + ttl;
        Ok(())
    }
}

impl Default for ManagedState {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::managed::session_file::decrypt_session_with_ikm;
    use crate::managed::types::Adapter;
    use std::future::{poll_fn, Future};
    use std::sync::{mpsc, Mutex};
    use std::task::Poll;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::{oneshot, Barrier};
    use tokio::task::JoinSet;

    const SENTINEL_KEY: &str = "test-key-SENTINEL-8f3a9c21";

    fn tokens_json(
        access_token: &str,
        access_expires_at: &str,
        refresh_token: &str,
        must_change_password: bool,
    ) -> String {
        serde_json::json!({
            "access_token": access_token,
            "access_expires_at": access_expires_at,
            "refresh_token": refresh_token,
            "refresh_expires_at": "2099-01-01T00:00:00Z",
            "account": {
                "user_id": "u-1",
                "username": "alice",
                "display_name": "Alice",
                "enterprise_name": "Acme",
                "must_change_password": must_change_password
            }
        })
        .to_string()
    }

    fn runtime_config_json(ttl_seconds: u64, models: serde_json::Value) -> String {
        serde_json::json!({
            "config_version": 1,
            "ttl_seconds": ttl_seconds,
            "models": models
        })
        .to_string()
    }

    fn sample_model_json(public_model_id: &str, revision: &str) -> serde_json::Value {
        serde_json::json!({
            "public_model_id": public_model_id,
            "display_name": "Studio Image",
            "capability": "image",
            "sort_order": 1,
            "supports_edit": true,
            "max_reference_images": 4,
            "options": {
                "aspect_ratios": ["1:1", "16:9"],
                "resolutions": ["2K"],
                "default_aspect_ratio": "1:1",
                "default_resolution": "2K"
            },
            "route": {
                "revision": revision,
                "adapter_type": "openai_image",
                "base_url": "https://upstream.invalid/v1",
                "auth_type": "bearer",
                "api_key": SENTINEL_KEY,
                "upstream_model_id": "upstream-model-SENTINEL-1",
                "extra_headers": {},
                "request_profile": {}
            }
        })
    }

    fn record_events(state: &ManagedState) -> Arc<Mutex<Vec<SessionChangedEvent>>> {
        let events = Arc::new(Mutex::new(Vec::new()));
        let events_clone = Arc::clone(&events);
        state.set_session_changed_sink(Arc::new(move |evt| {
            events_clone.lock().unwrap().push(evt);
        }));
        events
    }

    fn state_with_session() -> ManagedState {
        let state = ManagedState::with_base_url("https://upstream.invalid".to_string());
        let tokens = serde_json::from_str(&tokens_json(
            "access",
            "2099-01-01T00:00:00Z",
            "refresh",
            false,
        ))
        .unwrap();
        *state.session.write().unwrap() = Some(Session::from_tokens(tokens));
        state
    }

    fn relay_model_json(capability: &str, options: serde_json::Value) -> serde_json::Value {
        serde_json::json!({
            "public_model_id": capability,
            "display_name": capability,
            "capability": capability,
            "delivery": "relay",
            "options": options
        })
    }

    fn model3d_options_json() -> serde_json::Value {
        serde_json::json!({
            "inputs": ["text"],
            "generate_types": ["geometry"],
            "face_count": { "min": 1000, "max": 2000000, "default": 500000 },
            "styles": [],
            "tex_resolutions": ["2k"],
            "tex_formats": ["png"],
            "model_formats": ["glb"],
            "max_outputs": 3
        })
    }

    #[tokio::test]
    async fn split_and_matting_models_accept_unknown_options() {
        let state = state_with_session();
        let config = runtime_config_json(
            900,
            serde_json::json!([
                relay_model_json("model3d_split", serde_json::json!({ "future_key": 1 })),
                relay_model_json("image_matting", serde_json::json!({ "future_key": 1 }))
            ]),
        );
        state
            .commit_runtime_config(state.epoch(), serde_json::from_str(&config).unwrap())
            .unwrap();

        let models = state.catalog().await.unwrap();
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].public_model_id, "model3d_split");
        assert_eq!(models[1].public_model_id, "image_matting");
        for model in models {
            assert_eq!(
                serde_json::to_value(model.options).unwrap(),
                serde_json::json!({})
            );
        }
    }

    #[tokio::test]
    async fn model3d_accepts_unknown_options_and_face_count_fields() {
        let state = state_with_session();
        let expected_options = model3d_options_json();
        let mut options = expected_options.clone();
        options["future_key"] = serde_json::json!(1);
        options["face_count"]["future_key"] = serde_json::json!(2);
        let config = runtime_config_json(
            900,
            serde_json::json!([relay_model_json("model3d", options)]),
        );
        state
            .commit_runtime_config(state.epoch(), serde_json::from_str(&config).unwrap())
            .unwrap();

        let models = state.catalog().await.unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].public_model_id, "model3d");
        assert_eq!(
            serde_json::to_value(&models[0].options).unwrap(),
            expected_options
        );
    }

    #[tokio::test]
    async fn model3d_catalog_round_trips_face_count_choices_and_extra_params() {
        let state = state_with_session();
        let mut options = model3d_options_json();
        options["face_count"]["choices"] = serde_json::json!([50000, 500000]);
        options["extra_params"] = serde_json::json!(["pbr"]);
        let config = runtime_config_json(
            900,
            serde_json::json!([relay_model_json("model3d", options.clone())]),
        );
        state
            .commit_runtime_config(state.epoch(), serde_json::from_str(&config).unwrap())
            .unwrap();

        let models = state.catalog().await.unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(
            serde_json::to_value(&models[0].options).unwrap(),
            options
        );
    }

    #[tokio::test]
    async fn model3d_catalog_omits_choice_fields_the_control_plane_did_not_send() {
        let state = state_with_session();
        let config = runtime_config_json(
            900,
            serde_json::json!([relay_model_json("model3d", model3d_options_json())]),
        );
        state
            .commit_runtime_config(state.epoch(), serde_json::from_str(&config).unwrap())
            .unwrap();

        let models = state.catalog().await.unwrap();
        let serialized = serde_json::to_value(&models[0].options).unwrap();
        assert!(
            serialized["face_count"].get("choices").is_none(),
            "{serialized}"
        );
        assert!(serialized.get("extra_params").is_none(), "{serialized}");
    }

    #[tokio::test]
    async fn invalid_relay_options_skip_only_the_affected_model() {
        let mut incomplete_model3d_options = model3d_options_json();
        incomplete_model3d_options
            .as_object_mut()
            .unwrap()
            .remove("max_outputs");

        for bad_model in [
            relay_model_json("model3d", incomplete_model3d_options),
            relay_model_json("model3d_split", serde_json::json!(1)),
            relay_model_json("image_matting", serde_json::json!(1)),
        ] {
            let state = state_with_session();
            let bad_model_id = bad_model["public_model_id"].as_str().unwrap();
            let config = runtime_config_json(
                900,
                serde_json::json!([sample_model_json("studio-image", "rev-1"), &bad_model]),
            );
            state
                .commit_runtime_config(state.epoch(), serde_json::from_str(&config).unwrap())
                .unwrap();

            let models = state.catalog().await.unwrap();
            assert_eq!(models.len(), 1);
            assert_eq!(models[0].public_model_id, "studio-image");
            let route = state.route("studio-image").await.unwrap();
            assert_eq!(route.route.revision, "rev-1");
            assert_eq!(
                state.route(bad_model_id).await.unwrap_err(),
                ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable)
            );
        }
    }

    #[test]
    fn invalid_image_route_rejects_runtime_config() {
        let state = state_with_session();
        let mut bad_image = sample_model_json("bad-image", "rev-2");
        bad_image["route"]["base_url"] = serde_json::json!("ftp://upstream.invalid");
        let config = runtime_config_json(
            900,
            serde_json::json!([sample_model_json("studio-image", "rev-1"), bad_image]),
        );

        assert_eq!(
            state
                .commit_runtime_config(state.epoch(), serde_json::from_str(&config).unwrap())
                .unwrap_err(),
            ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable)
        );
        let session = state.session.read().unwrap();
        let session = session.as_ref().unwrap();
        assert!(!session.routes_loaded);
        assert!(session.models.is_empty());
        assert!(session.routes.is_empty());
    }

    #[tokio::test]
    async fn concurrent_route_calls_after_access_expiry_single_flight_refresh_and_config() {
        let mut server = mockito::Server::new_async().await;
        let _login_mock = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "expired-access",
                "2020-01-01T00:00:00Z",
                "refresh-1",
                false,
            ))
            .expect(1)
            .create_async()
            .await;

        let refresh_mock = server
            .mock("POST", "/api/v1/client/auth/refresh")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "fresh-access",
                "2099-01-01T00:00:00Z",
                "refresh-2",
                false,
            ))
            .expect(1)
            .create_async()
            .await;

        let config_mock = server
            .mock(
                "GET",
                format!("/api/v1/client/runtime-config?adapters={}", Adapter::query_value()).as_str(),
            )
            .match_header("authorization", "Bearer fresh-access")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(runtime_config_json(
                900,
                serde_json::json!([sample_model_json("studio-image-1", "rev-1")]),
            ))
            .expect(1)
            .create_async()
            .await;

        let state = Arc::new(ManagedState::with_base_url(server.url()));
        state.login("alice", "pass1234").await.expect("login ok");

        let barrier = Arc::new(Barrier::new(10));
        let mut set = JoinSet::new();
        for _ in 0..10 {
            let state = Arc::clone(&state);
            let barrier = Arc::clone(&barrier);
            set.spawn(async move {
                barrier.wait().await;
                state.route("studio-image-1").await
            });
        }

        while let Some(res) = set.join_next().await {
            let snapshot = res.expect("task join").expect("route ok");
            assert_eq!(snapshot.public_model_id, "studio-image-1");
            assert_eq!(snapshot.route.revision, "rev-1");
            assert_eq!(snapshot.route.api_key.expose(), SENTINEL_KEY);
        }

        refresh_mock.assert_async().await;
        config_mock.assert_async().await;
    }

    #[tokio::test]
    async fn concurrent_route_calls_on_401_single_flight_refresh_and_replay_once() {
        let mut server = mockito::Server::new_async().await;
        let _login_mock = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "revoked-access",
                "2099-01-01T00:00:00Z",
                "refresh-1",
                false,
            ))
            .expect(1)
            .create_async()
            .await;

        let config_path = format!("/api/v1/client/runtime-config?adapters={}", Adapter::query_value());
        let config_401_mock = server
            .mock("GET", config_path.as_str())
            .match_header("authorization", "Bearer revoked-access")
            .with_status(401)
            .with_header("content-type", "application/json")
            .with_body(r#"{"error":{"code":"auth_expired","message":"expired"}}"#)
            .expect(1)
            .create_async()
            .await;

        let refresh_mock = server
            .mock("POST", "/api/v1/client/auth/refresh")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "replayed-access",
                "2099-01-01T00:00:00Z",
                "refresh-2",
                false,
            ))
            .expect(1)
            .create_async()
            .await;

        let config_ok_mock = server
            .mock("GET", config_path.as_str())
            .match_header("authorization", "Bearer replayed-access")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(runtime_config_json(
                900,
                serde_json::json!([sample_model_json("studio-image-1", "rev-1")]),
            ))
            .expect(1)
            .create_async()
            .await;

        let state = Arc::new(ManagedState::with_base_url(server.url()));
        state.login("alice", "pass1234").await.expect("login ok");

        let barrier = Arc::new(Barrier::new(10));
        let mut set = JoinSet::new();
        for _ in 0..10 {
            let state = Arc::clone(&state);
            let barrier = Arc::clone(&barrier);
            set.spawn(async move {
                barrier.wait().await;
                state.route("studio-image-1").await
            });
        }

        while let Some(res) = set.join_next().await {
            let snapshot = res.expect("task join").expect("route ok");
            assert_eq!(snapshot.public_model_id, "studio-image-1");
        }

        config_401_mock.assert_async().await;
        refresh_mock.assert_async().await;
        config_ok_mock.assert_async().await;
    }

    #[tokio::test]
    async fn logout_during_inflight_refresh_prevents_ghost_relogin() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let (entered_tx, entered_rx) = oneshot::channel::<()>();
        let (release_tx, release_rx) = oneshot::channel::<()>();

        let server_task = tokio::spawn(async move {
            let mut entered_tx = Some(entered_tx);
            let mut release_rx = Some(release_rx);

            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    continue;
                }
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");

                if first_line.starts_with("POST /api/v1/client/auth/login ") {
                    let body = tokens_json(
                        "expired-access",
                        "2020-01-01T00:00:00Z",
                        "refresh-1",
                        false,
                    );
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                } else if first_line.starts_with("POST /api/v1/client/auth/refresh ") {
                    if let Some(tx) = entered_tx.take() {
                        let _ = tx.send(());
                    }
                    let rx = release_rx.take();
                    tokio::spawn(async move {
                        if let Some(rx) = rx {
                            let _ = rx.await;
                        }
                        let body = tokens_json(
                            "fresh-access",
                            "2099-01-01T00:00:00Z",
                            "refresh-2",
                            false,
                        );
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = socket.write_all(resp.as_bytes()).await;
                    });
                } else if first_line.starts_with("POST /api/v1/client/auth/logout ") {
                    let resp = "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    let _ = socket.write_all(resp.as_bytes()).await;
                }
            }
        });

        let state = Arc::new(ManagedState::with_base_url(format!("http://{addr}")));
        let events = record_events(&state);
        state.login("alice", "pass1234").await.expect("login ok");
        let epoch_before = state.epoch();

        let state_for_route = Arc::clone(&state);
        let route_handle = tokio::spawn(async move { state_for_route.route("studio-image-1").await });

        entered_rx.await.expect("refresh request reached server");
        state.logout().await.expect("logout ok");
        let epoch_after = state.epoch();
        assert_ne!(epoch_after, epoch_before);
        assert!(state.session().is_none());

        release_tx.send(()).expect("release refresh response");
        let route_err = route_handle.await.expect("route join").unwrap_err();
        assert_eq!(route_err.code, ManagedErrorCode::AuthExpired);

        assert!(state.session().is_none());
        assert_eq!(state.epoch(), epoch_after);
        assert_eq!(
            *events.lock().unwrap(),
            vec![SessionChangedEvent {
                reason: SessionChangedReason::Logout
            }]
        );

        server_task.abort();
    }

    #[tokio::test]
    async fn runtime_config_account_disabled_clears_session_and_emits_disabled() {
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json("access-1", "2099-01-01T00:00:00Z", "refresh-1", false))
            .create_async()
            .await;

        let _config = server
            .mock(
                "GET",
                format!("/api/v1/client/runtime-config?adapters={}", Adapter::query_value()).as_str(),
            )
            .with_status(403)
            .with_header("content-type", "application/json")
            .with_body(r#"{"error":{"code":"account_disabled","message":"disabled by admin"}}"#)
            .create_async()
            .await;

        let state = ManagedState::with_base_url(server.url());
        let events = record_events(&state);
        state.login("alice", "pass1234").await.expect("login ok");

        let err = state.route("studio-image-1").await.unwrap_err();
        assert_eq!(err.code, ManagedErrorCode::AccountDisabled);
        assert!(!err.retryable);
        assert!(state.session().is_none());
        assert_eq!(
            *events.lock().unwrap(),
            vec![SessionChangedEvent {
                reason: SessionChangedReason::Disabled
            }]
        );
    }

    #[tokio::test]
    async fn runtime_config_password_change_required_keeps_session_and_sets_flag() {
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json("access-1", "2099-01-01T00:00:00Z", "refresh-1", false))
            .create_async()
            .await;

        let _config = server
            .mock(
                "GET",
                format!("/api/v1/client/runtime-config?adapters={}", Adapter::query_value()).as_str(),
            )
            .with_status(403)
            .with_header("content-type", "application/json")
            .with_body(r#"{"error":{"code":"password_change_required","message":"must change"}}"#)
            .create_async()
            .await;

        let state = ManagedState::with_base_url(server.url());
        let events = record_events(&state);
        state.login("alice", "pass1234").await.expect("login ok");

        let err = state.route("studio-image-1").await.unwrap_err();
        assert_eq!(err.code, ManagedErrorCode::PasswordChangeRequired);
        assert!(!err.retryable);

        let session = state.session().expect("session must be preserved");
        assert!(session.account.must_change_password);
        assert_eq!(
            *events.lock().unwrap(),
            vec![SessionChangedEvent {
                reason: SessionChangedReason::PasswordChangeRequired
            }]
        );
    }

    #[tokio::test]
    async fn refresh_401_clears_session_emits_expired_without_retry_loop() {
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "expired-access",
                "2020-01-01T00:00:00Z",
                "refresh-1",
                false,
            ))
            .create_async()
            .await;

        let refresh_mock = server
            .mock("POST", "/api/v1/client/auth/refresh")
            .with_status(401)
            .with_header("content-type", "application/json")
            .with_body(r#"{"error":{"code":"invalid_refresh","message":"expired"}}"#)
            .expect(1)
            .create_async()
            .await;

        let state = ManagedState::with_base_url(server.url());
        let events = record_events(&state);
        state.login("alice", "pass1234").await.expect("login ok");

        let err1 = state.route("studio-image-1").await.unwrap_err();
        assert_eq!(err1.code, ManagedErrorCode::AuthExpired);

        let err2 = state.route("studio-image-1").await.unwrap_err();
        assert_eq!(err2.code, ManagedErrorCode::AuthExpired);

        assert!(state.session().is_none());
        assert_eq!(
            *events.lock().unwrap(),
            vec![SessionChangedEvent {
                reason: SessionChangedReason::Expired
            }]
        );
        refresh_mock.assert_async().await;
    }

    #[tokio::test]
    async fn route_for_poll_handles_matching_revision_changed_revision_and_unreachable_server() {
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json("access-1", "2099-01-01T00:00:00Z", "refresh-1", false))
            .create_async()
            .await;

        let config_path = format!("/api/v1/client/runtime-config?adapters={}", Adapter::query_value());

        let _cfg_initial = server
            .mock("GET", config_path.as_str())
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(runtime_config_json(
                0,
                serde_json::json!([sample_model_json("studio-image-1", "rev-1")]),
            ))
            .expect(1)
            .create_async()
            .await;

        let _cfg_same_rev = server
            .mock("GET", config_path.as_str())
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(runtime_config_json(
                0,
                serde_json::json!([sample_model_json("studio-image-1", "rev-1")]),
            ))
            .expect(1)
            .create_async()
            .await;

        let _cfg_new_rev = server
            .mock("GET", config_path.as_str())
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(runtime_config_json(
                0,
                serde_json::json!([sample_model_json("studio-image-1", "rev-2")]),
            ))
            .expect(1)
            .create_async()
            .await;

        let state = ManagedState::with_base_url(server.url());
        state.login("alice", "pass1234").await.expect("login ok");

        // Initial load (ttl=0 so next call triggers refresh)
        let snap1 = state.route("studio-image-1").await.expect("initial route");
        assert_eq!(snap1.route.revision, "rev-1");

        // Refresh returns same revision -> Ok
        let poll_same = state
            .route_for_poll("studio-image-1", "rev-1")
            .await
            .expect("matching revision succeeds");
        assert_eq!(poll_same.route.revision, "rev-1");

        // Refresh returns different revision -> route_changed
        let poll_changed = state
            .route_for_poll("studio-image-1", "rev-1")
            .await
            .unwrap_err();
        assert_eq!(poll_changed.code, ManagedErrorCode::RouteChanged);
        assert!(!poll_changed.retryable);

        // Shut down control plane -> connection refused
        drop(server);

        // route_for_poll falls back to stale in-session snapshot (which is now rev-2)
        let poll_stale = state
            .route_for_poll("studio-image-1", "rev-2")
            .await
            .expect("stale snapshot returned when control plane unreachable");
        assert_eq!(poll_stale.route.revision, "rev-2");

        // route() fails with control_plane_unavailable under the exact same outage
        let route_err = state.route("studio-image-1").await.unwrap_err();
        assert_eq!(route_err.code, ManagedErrorCode::ControlPlaneUnavailable);
        assert!(route_err.retryable);
    }

    #[tokio::test]
    async fn route_for_poll_cold_start_control_plane_unreachable_returns_control_plane_unavailable() {
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json("access-1", "2099-01-01T00:00:00Z", "refresh-1", false))
            .create_async()
            .await;

        let state = ManagedState::with_base_url(server.url());
        state.login("alice", "pass1234").await.expect("login ok");

        // No runtime-config has ever been loaded yet; shut down control plane.
        drop(server);

        let err = state
            .route_for_poll("studio-image-1", "rev-1")
            .await
            .unwrap_err();
        assert_eq!(err.code, ManagedErrorCode::ControlPlaneUnavailable);
        assert!(err.retryable);
    }

    #[tokio::test]
    async fn change_password_replaces_tokens_and_wrong_password_preserves_session() {
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json("access-old", "2099-01-01T00:00:00Z", "refresh-old", true))
            .create_async()
            .await;

        let _wrong_pw = server
            .mock("POST", "/api/v1/client/auth/change-password")
            .match_header("authorization", "Bearer access-old")
            .with_status(401)
            .with_header("content-type", "application/json")
            .with_body(r#"{"error":{"code":"wrong_password","message":"wrong"}}"#)
            .expect(1)
            .create_async()
            .await;

        let _change_ok = server
            .mock("POST", "/api/v1/client/auth/change-password")
            .match_header("authorization", "Bearer access-old")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json("access-new", "2099-01-01T00:00:00Z", "refresh-new", false))
            .expect(1)
            .create_async()
            .await;

        let config_mock = server
            .mock(
                "GET",
                format!("/api/v1/client/runtime-config?adapters={}", Adapter::query_value()).as_str(),
            )
            .match_header("authorization", "Bearer access-new")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(runtime_config_json(
                900,
                serde_json::json!([sample_model_json("studio-image-1", "rev-1")]),
            ))
            .expect(1)
            .create_async()
            .await;

        let state = ManagedState::with_base_url(server.url());
        let events = record_events(&state);
        state.login("alice", "old-pass").await.expect("login ok");
        let epoch_before = state.epoch();

        let err = state.change_password("bad-pass", "NewPass123!").await.unwrap_err();
        assert_eq!(err.code, ManagedErrorCode::WrongPassword);
        assert!(state.session().expect("session preserved").account.must_change_password);
        assert!(events.lock().unwrap().is_empty());

        let updated = state
            .change_password("old-pass", "NewPass123!")
            .await
            .expect("change password ok");
        assert!(!updated.account.must_change_password);
        assert_ne!(state.epoch(), epoch_before);

        let catalog = state.catalog().await.expect("catalog uses new token");
        assert_eq!(catalog.len(), 1);
        assert_eq!(catalog[0].public_model_id, "studio-image-1");
        config_mock.assert_async().await;
    }

    struct BlockingMock {
        entered: mpsc::Receiver<()>,
        release: mpsc::Sender<()>,
    }

    impl BlockingMock {
        fn wrap(mock: mockito::Mock, status: usize, body: String) -> (mockito::Mock, Self) {
            let (entered_tx, entered) = mpsc::channel();
            let (release, release_rx) = mpsc::channel();
            let release_rx = Mutex::new(release_rx);
            let mock = mock
                .with_status(status)
                .with_header("content-type", "application/json")
                .with_chunked_body(move |writer| {
                    let _ = entered_tx.send(());
                    let _ = release_rx.lock().unwrap().recv_timeout(Duration::from_secs(5));
                    writer.write_all(body.as_bytes())
                });
            (mock, Self { entered, release })
        }

        async fn wait_entered(&self) {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    match self.entered.try_recv() {
                        Ok(()) => return,
                        Err(mpsc::TryRecvError::Empty) => tokio::task::yield_now().await,
                        Err(err) => panic!("blocking mock closed: {err}"),
                    }
                }
            })
            .await
            .expect("request did not reach blocking mock");
        }

        fn release(self) {
            self.release.send(()).expect("release blocking mock");
        }
    }

    #[tokio::test]
    async fn queued_route_fails_with_auth_expired_after_account_switch() {
        let mut server = mockito::Server::new_async().await;
        let _login_a = server
            .mock("POST", "/api/v1/client/auth/login")
            .match_body(mockito::Matcher::PartialJson(serde_json::json!({ "username": "alice" })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json("a-access", "2020-01-01T00:00:00Z", "a-refresh", false))
            .expect(1)
            .create_async()
            .await;

        let _login_b = server
            .mock("POST", "/api/v1/client/auth/login")
            .match_body(mockito::Matcher::PartialJson(serde_json::json!({ "username": "bob" })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "access_token": "b-access",
                    "access_expires_at": "2099-01-01T00:00:00Z",
                    "refresh_token": "b-refresh",
                    "refresh_expires_at": "2099-01-01T00:00:00Z",
                    "account": {
                        "user_id": "u-b",
                        "username": "bob",
                        "display_name": "Bob",
                        "enterprise_name": "Acme",
                        "must_change_password": false
                    }
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let (refresh_a_mock, pending) = BlockingMock::wrap(
            server.mock("POST", "/api/v1/client/auth/refresh"),
            200,
            tokens_json("a2-access", "2099-01-01T00:00:00Z", "a2-refresh", false),
        );
        let refresh_a_mock = refresh_a_mock.expect(1).create_async().await;

        let config_path = format!("/api/v1/client/runtime-config?adapters={}", Adapter::query_value());
        let config_b_mock = server
            .mock("GET", config_path.as_str())
            .match_header("authorization", "Bearer b-access")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(runtime_config_json(
                900,
                serde_json::json!([sample_model_json("studio-image-1", "B-only")]),
            ))
            .expect(1)
            .create_async()
            .await;

        let state = ManagedState::with_base_url(server.url());
        state.login("alice", "pass").await.expect("login A");

        let (first_a, queued_a) = tokio::join!(state.route("studio-image-1"), async {
            pending.wait_entered().await;
            let mut queued = std::pin::pin!(state.route("studio-image-1"));
            poll_fn(|cx| {
                assert!(queued.as_mut().poll(cx).is_pending());
                Poll::Ready(())
            })
            .await;
            state.login("bob", "pass").await.expect("login B");
            pending.release();
            queued.await
        });

        assert_eq!(first_a.unwrap_err().code, ManagedErrorCode::AuthExpired);
        assert_eq!(queued_a.unwrap_err().code, ManagedErrorCode::AuthExpired);
        assert_eq!(state.session().unwrap().account.username, "bob");
        assert_eq!(state.route("studio-image-1").await.unwrap().route.revision, "B-only");
        refresh_a_mock.assert_async().await;
        config_b_mock.assert_async().await;
    }

    #[tokio::test]
    async fn late_runtime_config_401_after_logout_does_not_trigger_refresh() {
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json("a-access", "2099-01-01T00:00:00Z", "a-refresh", false))
            .create_async()
            .await;

        let config_path = format!("/api/v1/client/runtime-config?adapters={}", Adapter::query_value());
        let (config_mock, pending) = BlockingMock::wrap(
            server.mock("GET", config_path.as_str()),
            401,
            r#"{"error":{"code":"access_expired","message":"expired"}}"#.to_string(),
        );
        let config_mock = config_mock.expect(1).create_async().await;
        let logout_mock = server
            .mock("POST", "/api/v1/client/auth/logout")
            .with_status(204)
            .expect(1)
            .create_async()
            .await;
        let refresh_mock = server
            .mock("POST", "/api/v1/client/auth/refresh")
            .with_status(401)
            .expect(0)
            .create_async()
            .await;

        let state = ManagedState::with_base_url(server.url());
        let events = record_events(&state);
        state.login("alice", "pass").await.expect("login ok");

        let (late_catalog, ()) = tokio::join!(state.catalog(), async {
            pending.wait_entered().await;
            state.logout().await.expect("logout ok");
            pending.release();
        });

        assert_eq!(late_catalog.unwrap_err().code, ManagedErrorCode::AuthExpired);
        assert!(state.session().is_none());
        assert_eq!(
            *events.lock().unwrap(),
            vec![SessionChangedEvent {
                reason: SessionChangedReason::Logout
            }]
        );
        config_mock.assert_async().await;
        logout_mock.assert_async().await;
        refresh_mock.assert_async().await;
    }

    #[tokio::test]
    async fn logout_replays_once_via_refresh_when_access_returns_401() {
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json("a-access", "2099-01-01T00:00:00Z", "a-refresh", false))
            .create_async()
            .await;

        let logout_old = server
            .mock("POST", "/api/v1/client/auth/logout")
            .match_header("authorization", "Bearer a-access")
            .with_status(401)
            .with_header("content-type", "application/json")
            .with_body(r#"{"error":{"code":"access_expired","message":"expired"}}"#)
            .expect(1)
            .create_async()
            .await;

        let refresh_mock = server
            .mock("POST", "/api/v1/client/auth/refresh")
            .match_body(mockito::Matcher::Json(serde_json::json!({ "refresh_token": "a-refresh" })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json("a2-access", "2099-01-01T00:00:00Z", "a2-refresh", false))
            .expect(1)
            .create_async()
            .await;

        let logout_new = server
            .mock("POST", "/api/v1/client/auth/logout")
            .match_header("authorization", "Bearer a2-access")
            .with_status(204)
            .expect(1)
            .create_async()
            .await;

        let state = ManagedState::with_base_url(server.url());
        let events = record_events(&state);
        state.login("alice", "pass").await.expect("login ok");
        state.logout().await.expect("logout ok");

        assert!(state.session().is_none());
        assert_eq!(
            *events.lock().unwrap(),
            vec![SessionChangedEvent {
                reason: SessionChangedReason::Logout
            }]
        );
        logout_old.assert_async().await;
        refresh_mock.assert_async().await;
        logout_new.assert_async().await;
    }

    #[tokio::test]
    async fn change_password_emits_password_changed_session_event() {
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json("access-old", "2099-01-01T00:00:00Z", "refresh-old", false))
            .create_async()
            .await;

        let change_mock = server
            .mock("POST", "/api/v1/client/auth/change-password")
            .match_header("authorization", "Bearer access-old")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json("access-new", "2099-01-01T00:00:00Z", "refresh-new", false))
            .expect(1)
            .create_async()
            .await;

        let state = ManagedState::with_base_url(server.url());
        let events = record_events(&state);
        state.login("alice", "old-pass").await.expect("login ok");
        state
            .change_password("old-pass", "NewPass123!")
            .await
            .expect("change password ok");

        change_mock.assert_async().await;
        assert_eq!(
            *events.lock().unwrap(),
            vec![SessionChangedEvent {
                reason: SessionChangedReason::PasswordChanged
            }]
        );
    }

    fn temp_store_dir() -> (std::path::PathBuf, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("lumina-l1b-state-{}", uuid::Uuid::new_v4()));
        let file = dir.join(crate::managed::session_file::SESSION_FILE_NAME);
        (dir, file)
    }

    fn state_with_store(base_url: String, path: std::path::PathBuf, uid: &'static str) -> ManagedState {
        let state = ManagedState::with_base_url(base_url);
        state.set_session_store(SessionFileStore::with_ikm_provider(
            path,
            Arc::new(move || Some(uid.to_string())),
        ));
        state
    }

    #[tokio::test]
    async fn login_persists_and_rebuilt_state_restores_with_rotated_refresh() {
        let (dir, path) = temp_store_dir();
        let mut server = mockito::Server::new_async().await;
        let sentinel_refresh_1 = "test-refresh-SENTINEL-login-1";
        let sentinel_refresh_2 = "test-refresh-SENTINEL-rotated-2";

        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "access-SENTINEL-1",
                "2099-01-01T00:00:00Z",
                sentinel_refresh_1,
                false,
            ))
            .expect(1)
            .create_async()
            .await;

        let refresh_mock = server
            .mock("POST", "/api/v1/client/auth/refresh")
            .match_body(mockito::Matcher::Json(
                serde_json::json!({ "refresh_token": sentinel_refresh_1 }),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "access-SENTINEL-2",
                "2099-01-01T00:00:00Z",
                sentinel_refresh_2,
                false,
            ))
            .expect(1)
            .create_async()
            .await;

        let state1 = state_with_store(server.url(), path.clone(), "machine-uid-restart");
        state1.login("alice", "pass").await.expect("login ok");
        assert!(path.exists(), "session.bin must exist after login");

        let raw_after_login = std::fs::read(&path).unwrap();
        assert!(!raw_after_login
            .windows(sentinel_refresh_1.len())
            .any(|w| w == sentinel_refresh_1.as_bytes()));
        assert!(!raw_after_login
            .windows(b"access-SENTINEL-1".len())
            .any(|w| w == b"access-SENTINEL-1"));

        // Simulate app restart with a fresh ManagedState pointing at the same session.bin
        drop(state1);
        let state2 = state_with_store(server.url(), path.clone(), "machine-uid-restart");
        let restored = state2
            .restore()
            .await
            .expect("restore ok")
            .expect("restored session");
        assert_eq!(restored.account.username, "alice");
        assert_eq!(state2.session().unwrap().account.username, "alice");
        refresh_mock.assert_async().await;

        let raw_after_restore = std::fs::read(&path).unwrap();
        let persisted = decrypt_session_with_ikm(&raw_after_restore, b"machine-uid-restart")
            .expect("decrypt rotated session.bin");
        assert_eq!(persisted.refresh_token.expose(), sentinel_refresh_2);
        assert!(!raw_after_restore
            .windows(sentinel_refresh_2.len())
            .any(|w| w == sentinel_refresh_2.as_bytes()));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_deletes_file_on_401_and_preserves_file_on_500_or_connection_refused() {
        let (dir, path) = temp_store_dir();
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "access-1",
                "2099-01-01T00:00:00Z",
                "test-refresh-SENTINEL-retry",
                false,
            ))
            .create_async()
            .await;

        let state_login = state_with_store(server.url(), path.clone(), "machine-uid-err");
        state_login.login("alice", "pass").await.expect("login ok");
        assert!(path.exists());

        // 500 -> returns None, keeps file
        let refresh_500 = server
            .mock("POST", "/api/v1/client/auth/refresh")
            .with_status(500)
            .with_body(r#"{"error":{"code":"internal","message":"boom"}}"#)
            .expect(1)
            .create_async()
            .await;
        let state_500 = state_with_store(server.url(), path.clone(), "machine-uid-err");
        assert!(state_500.restore().await.expect("restore ok").is_none());
        assert!(path.exists(), "session.bin must be preserved on 500");
        refresh_500.assert_async().await;

        // 401 -> returns None, deletes file
        let refresh_401 = server
            .mock("POST", "/api/v1/client/auth/refresh")
            .with_status(401)
            .with_header("content-type", "application/json")
            .with_body(r#"{"error":{"code":"invalid_refresh","message":"expired"}}"#)
            .expect(1)
            .create_async()
            .await;
        let state_401 = state_with_store(server.url(), path.clone(), "machine-uid-err");
        assert!(state_401.restore().await.expect("restore ok").is_none());
        assert!(!path.exists(), "session.bin must be deleted on 401");
        refresh_401.assert_async().await;

        // Re-login then drop server (connection refused) -> returns None, keeps file
        let state_relogin = state_with_store(server.url(), path.clone(), "machine-uid-err");
        state_relogin.login("alice", "pass").await.expect("relogin ok");
        assert!(path.exists());
        let dead_url = server.url();
        drop(server);

        let state_offline = state_with_store(dead_url, path.clone(), "machine-uid-err");
        assert!(state_offline.restore().await.expect("restore ok").is_none());
        assert!(path.exists(), "session.bin must be preserved on connection refused");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn logout_deletes_session_file_and_change_password_updates_refresh_in_file() {
        let (dir, path) = temp_store_dir();
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "access-1",
                "2099-01-01T00:00:00Z",
                "test-refresh-SENTINEL-initial",
                false,
            ))
            .create_async()
            .await;

        let _change = server
            .mock("POST", "/api/v1/client/auth/change-password")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "access-2",
                "2099-01-01T00:00:00Z",
                "test-refresh-SENTINEL-after-pw",
                false,
            ))
            .expect(1)
            .create_async()
            .await;

        let _logout = server
            .mock("POST", "/api/v1/client/auth/logout")
            .with_status(204)
            .create_async()
            .await;

        let state = state_with_store(server.url(), path.clone(), "machine-uid-pw");
        state.login("alice", "old-pass").await.expect("login ok");
        state
            .change_password("old-pass", "new-pass")
            .await
            .expect("change_password ok");

        let persisted =
            decrypt_session_with_ikm(&std::fs::read(&path).unwrap(), b"machine-uid-pw")
                .expect("decrypt after change_password");
        assert_eq!(
            persisted.refresh_token.expose(),
            "test-refresh-SENTINEL-after-pw"
        );

        state.logout().await.expect("logout ok");
        assert!(!path.exists(), "session.bin must be deleted after logout");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_with_different_machine_uid_deletes_file_and_returns_none() {
        let (dir, path) = temp_store_dir();
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "access-1",
                "2099-01-01T00:00:00Z",
                "test-refresh-SENTINEL-other-host",
                false,
            ))
            .create_async()
            .await;

        let state_a = state_with_store(server.url(), path.clone(), "machine-uid-host-A");
        state_a.login("alice", "pass").await.expect("login ok");
        assert!(path.exists());

        let state_b = state_with_store(server.url(), path.clone(), "machine-uid-host-B");
        assert!(state_b.restore().await.expect("restore ok").is_none());
        assert!(!path.exists(), "undecryptable session.bin must be deleted");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_discards_late_refresh_if_login_advanced_epoch() {
        let (dir, path) = temp_store_dir();
        let mut server = mockito::Server::new_async().await;
        let _login_a = server
            .mock("POST", "/api/v1/client/auth/login")
            .match_body(mockito::Matcher::PartialJson(
                serde_json::json!({ "username": "alice" }),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "a-access",
                "2099-01-01T00:00:00Z",
                "test-refresh-SENTINEL-A",
                false,
            ))
            .create_async()
            .await;

        let _login_b = server
            .mock("POST", "/api/v1/client/auth/login")
            .match_body(mockito::Matcher::PartialJson(
                serde_json::json!({ "username": "bob" }),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                serde_json::json!({
                    "access_token": "b-access",
                    "access_expires_at": "2099-01-01T00:00:00Z",
                    "refresh_token": "test-refresh-SENTINEL-B",
                    "refresh_expires_at": "2099-01-01T00:00:00Z",
                    "account": {
                        "user_id": "u-b",
                        "username": "bob",
                        "display_name": "Bob",
                        "enterprise_name": "Acme",
                        "must_change_password": false
                    }
                })
                .to_string(),
            )
            .create_async()
            .await;

        let state_seed = state_with_store(server.url(), path.clone(), "machine-uid-race");
        state_seed.login("alice", "pass").await.expect("seed login A");

        let (refresh_mock, pending) = BlockingMock::wrap(
            server.mock("POST", "/api/v1/client/auth/refresh"),
            200,
            tokens_json(
                "a2-access",
                "2099-01-01T00:00:00Z",
                "test-refresh-SENTINEL-A2",
                false,
            ),
        );
        let refresh_mock = refresh_mock.expect(1).create_async().await;

        let state_restarted = state_with_store(server.url(), path.clone(), "machine-uid-race");
        let (restored, ()) = tokio::join!(state_restarted.restore(), async {
            pending.wait_entered().await;
            state_restarted
                .login("bob", "pass")
                .await
                .expect("login B during restore");
            pending.release();
        });

        assert!(restored.expect("restore ok").is_none());
        assert_eq!(state_restarted.session().unwrap().account.username, "bob");
        let persisted =
            decrypt_session_with_ikm(&std::fs::read(&path).unwrap(), b"machine-uid-race")
                .expect("decrypt B session.bin");
        assert_eq!(persisted.refresh_token.expose(), "test-refresh-SENTINEL-B");
        refresh_mock.assert_async().await;

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn active_session_refresh_rotation_updates_file_and_401_or_disabled_deletes_file() {
        let (dir, path) = temp_store_dir();
        let mut server = mockito::Server::new_async().await;
        let _login = server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "expired-access",
                "2020-01-01T00:00:00Z",
                "test-refresh-SENTINEL-r1",
                false,
            ))
            .create_async()
            .await;

        let refresh_ok = server
            .mock("POST", "/api/v1/client/auth/refresh")
            .match_body(mockito::Matcher::Json(
                serde_json::json!({ "refresh_token": "test-refresh-SENTINEL-r1" }),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json(
                "fresh-access",
                "2099-01-01T00:00:00Z",
                "test-refresh-SENTINEL-r2",
                false,
            ))
            .expect(1)
            .create_async()
            .await;

        let config_path = format!(
            "/api/v1/client/runtime-config?adapters={}",
            Adapter::query_value()
        );
        let config_ok = server
            .mock("GET", config_path.as_str())
            .match_header("authorization", "Bearer fresh-access")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(runtime_config_json(
                0,
                serde_json::json!([sample_model_json("studio-image-1", "rev-1")]),
            ))
            .expect(1)
            .create_async()
            .await;

        let state = state_with_store(server.url(), path.clone(), "machine-uid-active");
        state.login("alice", "pass").await.expect("login ok");
        state.route("studio-image-1").await.expect("route ok");
        refresh_ok.assert_async().await;
        config_ok.assert_async().await;

        let rotated = decrypt_session_with_ikm(&std::fs::read(&path).unwrap(), b"machine-uid-active")
            .expect("decrypt rotated file");
        assert_eq!(rotated.refresh_token.expose(), "test-refresh-SENTINEL-r2");

        // Next route hits 403 account_disabled -> deletes session.bin
        let config_disabled = server
            .mock("GET", config_path.as_str())
            .with_status(403)
            .with_header("content-type", "application/json")
            .with_body(r#"{"error":{"code":"account_disabled","message":"disabled"}}"#)
            .expect(1)
            .create_async()
            .await;
        let err = state.route("studio-image-1").await.unwrap_err();
        assert_eq!(err.code, ManagedErrorCode::AccountDisabled);
        assert!(!path.exists(), "account_disabled must delete session.bin");
        config_disabled.assert_async().await;

        let _ = std::fs::remove_dir_all(&dir);
    }
}
