use super::*;
use std::{cell::RefCell, future::{pending, ready}, io, sync::atomic::{AtomicUsize, Ordering}};
use tokio::sync::Notify;

fn describe(version: &&str) -> AppUpdateInfo {
    AppUpdateInfo { version: (*version).into(), notes: None }
}

#[tokio::test]
async fn missing_candidate_cannot_download_or_install() {
    let state = UpdateState::<&str>::default();
    assert_eq!(state.download(|_| pending()).await, Err(AppUpdateError::UpdateNotAvailable));
    assert_eq!(state.install(|| panic!("stopped sidecar"), |_, _| panic!("installed")), Err(AppUpdateError::UpdateNotReady));
}

#[tokio::test]
async fn concurrent_download_and_same_version_recheck_do_not_download_again() {
    let state = UpdateState::default();
    state.check(ready(Ok(Some("1.0.0"))), describe).await.unwrap();
    let started = Notify::new();
    let release = Notify::new();
    let calls = AtomicUsize::new(0);
    let (first, ()) = tokio::join!(
        state.download(|_| async {
            calls.fetch_add(1, Ordering::Relaxed);
            started.notify_one();
            release.notified().await;
            Ok(vec![42])
        }),
        async {
            started.notified().await;
            state.download(|_| async {
                calls.fetch_add(1, Ordering::Relaxed);
                Ok(vec![99])
            }).await.unwrap();
            let active = state.check(ready(Ok(Some("2.0.0"))), describe).await.unwrap().unwrap();
            assert_eq!(active.version, "1.0.0");
            release.notify_one();
        }
    );
    first.unwrap();
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    state.check(ready(Ok(Some("1.0.0"))), describe).await.unwrap();
    state.download(|_| -> std::future::Ready<PluginResult<Vec<u8>>> { panic!("downloaded again") }).await.unwrap();
    state.install(|| {}, |version, bytes| {
        assert_eq!(*version, "1.0.0");
        assert_eq!(bytes, [42]);
        Ok(())
    }).unwrap();
}

#[tokio::test]
async fn download_failure_can_retry_and_install_stops_sidecar_before_applying() {
    let state = UpdateState::default();
    state.check(ready(Ok(Some("1.0.0"))), describe).await.unwrap();
    assert_eq!(state.download(|_| ready(Err(UpdaterError::Network("offline".into())))).await, Err(AppUpdateError::UpdateNetwork));
    state.download(|_| ready(Ok(vec![42]))).await.unwrap();
    let calls = RefCell::new(Vec::new());
    let stop = || calls.borrow_mut().push("stop");
    assert_eq!(state.install(stop, |_, bytes| {
        calls.borrow_mut().push("install");
        assert_eq!(bytes, [42]);
        Err(io::Error::from(io::ErrorKind::PermissionDenied).into())
    }), Err(AppUpdateError::UpdateInstallFailed));
    state.install(stop, |_, bytes| {
        calls.borrow_mut().push("install");
        assert_eq!(bytes, [42]);
        Ok(())
    }).unwrap();
    assert_eq!(*calls.borrow(), ["stop", "install", "stop", "install"]);
}

#[test]
fn ipc_errors_and_warnings_omit_original_urls_and_paths() {
    #[derive(Clone, Default)]
    struct Capture(Arc<Mutex<Vec<u8>>>);
    impl io::Write for Capture {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> { self.0.lock().unwrap().write(bytes) }
        fn flush(&mut self) -> io::Result<()> { Ok(()) }
    }
    let capture = Capture::default();
    let writer = capture.clone();
    let subscriber = tracing_subscriber::fmt().with_ansi(false).without_time()
        .with_writer(move || writer.clone()).finish();
    let url = format!("https://{}/x", "upstream.invalid");
    let path = "/private/update-sentinel/package";
    let cases = [
        ("check", AppUpdateError::UpdateNetwork, UpdaterError::Network(url.clone()), "update_network"),
        ("download", AppUpdateError::UpdateNetwork, UpdaterError::SignatureUtf8(url.clone()), "update_signature"),
        ("install", AppUpdateError::UpdateInstallFailed, UpdaterError::PreviousAppNotRestored(path.into()), "update_install_failed"),
    ];
    tracing::subscriber::with_default(subscriber, || {
        for (operation, code, source, expected) in cases {
            let serialized = serde_json::to_string(&plugin_failure(operation, code, source)).unwrap();
            assert_eq!(serialized, format!("\"{expected}\""));
        }
    });
    let log = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
    assert_eq!(log.lines().count(), 3);
    assert!(!log.contains(&url) && !log.contains(path));
}

#[test]
fn tauri_configuration_loads_in_the_updater_plugin() {
    let config: tauri::Config = serde_json::from_str(include_str!("../../../tauri.conf.json")).unwrap();
    let plugin: tauri_plugin_updater::Config = serde_json::from_value(config.plugins.0["updater"].clone()).unwrap();
    assert_eq!(plugin.endpoints, ["https://luminae.wmj.lol/updates/latest.json".parse::<url::Url>().unwrap()]);
    assert_eq!(plugin.windows.unwrap().install_mode.to_string(), "passive");
    assert!(plugin.pubkey.starts_with("dW50cnVzdGVkIGNvbW1lbnQ6"));
}
