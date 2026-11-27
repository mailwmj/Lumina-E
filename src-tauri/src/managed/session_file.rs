use crate::managed::secret::Secret;
use crate::managed::types::PublicAccount;
use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use chrono::{DateTime, Utc};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tracing::{info, warn};
use uuid::Uuid;

pub const SESSION_FILE_NAME: &str = "session.bin";

const FORMAT_VERSION: u8 = 1;
const NONCE_LEN: usize = 12;
const GCM_TAG_LEN: usize = 16;
const HKDF_SALT: &[u8] = b"lumina-e.managed.session.salt.v1";
const HKDF_INFO: &[u8] = b"lumina-e/session/v1";

pub type MachineUidProvider = Arc<dyn Fn() -> Option<String> + Send + Sync>;

#[derive(Clone)]
pub struct PersistedSession {
    pub refresh_token: Secret,
    pub refresh_expires_at: Option<DateTime<Utc>>,
    pub account: PublicAccount,
}

impl fmt::Debug for PersistedSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PersistedSession")
            .field("refresh_token", &self.refresh_token)
            .field("refresh_expires_at", &self.refresh_expires_at)
            .field("account", &self.account)
            .finish()
    }
}

#[derive(Serialize, Deserialize)]
struct PersistedSessionWire {
    refresh_token: String,
    #[serde(default)]
    refresh_expires_at: Option<String>,
    account: PublicAccount,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionFileError {
    UnsupportedVersion,
    Corrupted,
    DecryptFailed,
    EncryptFailed,
}

#[derive(Debug)]
pub enum LoadOutcome {
    Loaded(PersistedSession),
    NotFound,
    MachineUidUnavailable,
    CorruptedOrUnreadable,
}

/// Derive a 32-byte AES-256 key from machine identity bytes using HKDF-SHA256.
pub fn derive_key(ikm: &[u8]) -> [u8; 32] {
    let hk = Hkdf::<Sha256>::new(Some(HKDF_SALT), ikm);
    let mut key = [0u8; 32];
    hk.expand(HKDF_INFO, &mut key)
        .expect("32-byte HKDF-SHA256 expand output is always valid");
    key
}

/// Encrypt a persisted session payload into `[version: 1B][nonce: 12B][ciphertext + tag]`.
pub fn encrypt_session_with_ikm(
    session: &PersistedSession,
    ikm: &[u8],
) -> Result<Vec<u8>, SessionFileError> {
    let wire = PersistedSessionWire {
        refresh_token: session.refresh_token.expose().to_string(),
        refresh_expires_at: session.refresh_expires_at.map(|dt| dt.to_rfc3339()),
        account: session.account.clone(),
    };
    let plaintext = serde_json::to_vec(&wire).map_err(|_| SessionFileError::EncryptFailed)?;

    let key = derive_key(ikm);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| SessionFileError::EncryptFailed)?;
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: &plaintext,
                aad: &[FORMAT_VERSION],
            },
        )
        .map_err(|_| SessionFileError::EncryptFailed)?;

    let mut out = Vec::with_capacity(1 + NONCE_LEN + ciphertext.len());
    out.push(FORMAT_VERSION);
    out.extend_from_slice(nonce.as_slice());
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

/// Decrypt a session blob previously produced by [`encrypt_session_with_ikm`].
pub fn decrypt_session_with_ikm(
    blob: &[u8],
    ikm: &[u8],
) -> Result<PersistedSession, SessionFileError> {
    if blob.len() < 1 + NONCE_LEN + GCM_TAG_LEN {
        return Err(SessionFileError::Corrupted);
    }
    if blob[0] != FORMAT_VERSION {
        return Err(SessionFileError::UnsupportedVersion);
    }

    let key = derive_key(ikm);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| SessionFileError::DecryptFailed)?;
    let nonce = Nonce::from_slice(&blob[1..1 + NONCE_LEN]);
    let ciphertext = &blob[1 + NONCE_LEN..];

    let plaintext = cipher
        .decrypt(
            nonce,
            Payload {
                msg: ciphertext,
                aad: &[FORMAT_VERSION],
            },
        )
        .map_err(|_| SessionFileError::DecryptFailed)?;

    let wire: PersistedSessionWire =
        serde_json::from_slice(&plaintext).map_err(|_| SessionFileError::Corrupted)?;
    if wire.refresh_token.trim().is_empty() {
        return Err(SessionFileError::Corrupted);
    }

    let refresh_expires_at = match wire.refresh_expires_at.as_deref() {
        Some(raw) => Some(
            DateTime::parse_from_rfc3339(raw)
                .map_err(|_| SessionFileError::Corrupted)?
                .with_timezone(&Utc),
        ),
        None => None,
    };

    Ok(PersistedSession {
        refresh_token: Secret::new(wire.refresh_token),
        refresh_expires_at,
        account: wire.account,
    })
}

#[derive(Clone)]
pub struct SessionFileStore {
    path: PathBuf,
    ikm_provider: MachineUidProvider,
}

impl SessionFileStore {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            ikm_provider: Arc::new(system_machine_uid),
        }
    }

    pub fn with_ikm_provider(path: PathBuf, ikm_provider: MachineUidProvider) -> Self {
        Self { path, ikm_provider }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn save(&self, session: &PersistedSession) {
        let Some(ikm) = (self.ikm_provider)() else {
            warn!(
                event = "managed.session_file.save",
                result = "machine_uid_unavailable"
            );
            return;
        };

        let encrypted = match encrypt_session_with_ikm(session, ikm.as_bytes()) {
            Ok(bytes) => bytes,
            Err(_) => {
                warn!(
                    event = "managed.session_file.save",
                    result = "encrypt_failed"
                );
                return;
            }
        };

        if let Err(code) = atomic_write_restricted(&self.path, &encrypted) {
            warn!(event = "managed.session_file.save", result = code);
            return;
        }
        info!(event = "managed.session_file.save", result = "ok");
    }

    pub fn load(&self) -> LoadOutcome {
        let blob = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return LoadOutcome::NotFound;
            }
            Err(_) => {
                warn!(event = "managed.session_file.load", result = "read_error");
                return LoadOutcome::CorruptedOrUnreadable;
            }
        };

        let Some(ikm) = (self.ikm_provider)() else {
            warn!(
                event = "managed.session_file.load",
                result = "machine_uid_unavailable"
            );
            return LoadOutcome::MachineUidUnavailable;
        };

        match decrypt_session_with_ikm(&blob, ikm.as_bytes()) {
            Ok(session) => {
                info!(event = "managed.session_file.load", result = "ok");
                LoadOutcome::Loaded(session)
            }
            Err(err) => {
                let code = match err {
                    SessionFileError::UnsupportedVersion => "unsupported_version",
                    SessionFileError::Corrupted => "corrupted",
                    SessionFileError::DecryptFailed => "decrypt_failed",
                    SessionFileError::EncryptFailed => "encrypt_failed",
                };
                warn!(event = "managed.session_file.load", result = code);
                LoadOutcome::CorruptedOrUnreadable
            }
        }
    }

    pub fn delete(&self) {
        match fs::remove_file(&self.path) {
            Ok(()) => {
                info!(event = "managed.session_file.delete", result = "ok");
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => {
                warn!(event = "managed.session_file.delete", result = "io_error");
            }
        }
    }
}

fn atomic_write_restricted(path: &Path, bytes: &[u8]) -> Result<(), &'static str> {
    let parent = path.parent().ok_or("missing_parent")?;
    fs::create_dir_all(parent).map_err(|_| "mkdir_failed")?;

    let tmp_path = parent.join(format!(".session.bin.{}.tmp", Uuid::new_v4()));
    let write_result = (|| -> Result<(), &'static str> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }

        let mut file = options.open(&tmp_path).map_err(|_| "open_failed")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))
                .map_err(|_| "chmod_failed")?;
        }
        file.write_all(bytes).map_err(|_| "write_failed")?;
        file.sync_all().map_err(|_| "sync_failed")?;
        drop(file);

        fs::rename(&tmp_path, path).map_err(|_| "rename_failed")?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_result
}

fn system_machine_uid() -> Option<String> {
    machine_uid::get()
        .ok()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn temp_session_path() -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("lumina-l1b-unit-{}", Uuid::new_v4()));
        let file = dir.join(SESSION_FILE_NAME);
        (dir, file)
    }

    fn sample_persisted(refresh: &str) -> PersistedSession {
        PersistedSession {
            refresh_token: Secret::new(refresh),
            refresh_expires_at: Some(
                DateTime::parse_from_rfc3339("2099-01-01T00:00:00Z")
                    .unwrap()
                    .with_timezone(&Utc),
            ),
            account: PublicAccount {
                user_id: "u-42".to_string(),
                username: "alice".to_string(),
                display_name: "Alice".to_string(),
                enterprise_name: "Acme".to_string(),
                must_change_password: false,
            },
        }
    }

    #[test]
    fn encrypted_file_contains_no_plaintext_refresh_and_sets_unix_0600() {
        let sentinel = "test-refresh-SENTINEL-7a4b9c12";
        let (dir, path) = temp_session_path();
        let store = SessionFileStore::with_ikm_provider(
            path.clone(),
            Arc::new(|| Some("machine-uid-alpha".to_string())),
        );

        store.save(&sample_persisted(sentinel));
        assert!(path.exists());

        let raw_bytes = fs::read(&path).expect("read session.bin");
        assert!(
            !raw_bytes.windows(sentinel.len()).any(|w| w == sentinel.as_bytes()),
            "session.bin must not contain plaintext refresh token"
        );
        assert!(
            !raw_bytes.windows(b"SENTINEL".len()).any(|w| w == b"SENTINEL"),
            "session.bin must not contain sentinel substring"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "session.bin permissions must be 0600");
        }

        let loaded = match store.load() {
            LoadOutcome::Loaded(s) => s,
            other => panic!("expected Loaded, got {other:?}"),
        };
        assert_eq!(loaded.refresh_token.expose(), sentinel);
        assert_eq!(loaded.account.username, "alice");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn decrypt_with_different_machine_uid_fails_without_panic() {
        let session = sample_persisted("test-refresh-SENTINEL-wrong-machine");
        let blob = encrypt_session_with_ikm(&session, b"machine-uid-one").expect("encrypt ok");

        assert_eq!(
            decrypt_session_with_ikm(&blob, b"machine-uid-two").unwrap_err(),
            SessionFileError::DecryptFailed
        );

        let mut wrong_version = blob.clone();
        wrong_version[0] = 99;
        assert_eq!(
            decrypt_session_with_ikm(&wrong_version, b"machine-uid-one").unwrap_err(),
            SessionFileError::UnsupportedVersion
        );

        assert_eq!(
            decrypt_session_with_ikm(b"short", b"machine-uid-one").unwrap_err(),
            SessionFileError::Corrupted
        );
    }

    #[test]
    fn unavailable_machine_uid_skips_writing_file_without_error() {
        let (dir, path) = temp_session_path();
        let store = SessionFileStore::with_ikm_provider(path.clone(), Arc::new(|| None));
        store.save(&sample_persisted("test-refresh-SENTINEL-no-uid"));
        assert!(!path.exists());
        assert!(matches!(store.load(), LoadOutcome::NotFound));
        let _ = fs::remove_dir_all(&dir);
    }
}
