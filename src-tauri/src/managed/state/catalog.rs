use super::{ManagedError, ManagedErrorCode, ManagedState, PublicModel};
use std::sync::atomic::Ordering;
use std::time::Instant;

impl ManagedState {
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

        self.load_catalog(start_epoch, false).await
    }

    pub async fn refresh_catalog(&self) -> Result<Vec<PublicModel>, ManagedError> {
        self.load_catalog(self.epoch(), true).await
    }

    async fn load_catalog(
        &self,
        start_epoch: u64,
        force_refresh: bool,
    ) -> Result<Vec<PublicModel>, ManagedError> {
        self.ensure_fresh_routes(start_epoch, force_refresh).await?;
        let guard = self.session.read().expect("managed session lock poisoned");
        if self.epoch.load(Ordering::SeqCst) != start_epoch {
            return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
        }
        let Some(session) = guard.as_ref() else {
            return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
        };
        Ok(session.models.clone())
    }
}
