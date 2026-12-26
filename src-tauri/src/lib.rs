pub mod ai;
pub mod canvas_agent;
pub mod commands;
mod crash;
pub mod managed;
pub mod session;

use std::path::PathBuf;
use std::time::Duration;

use commands::agent_threads;
use commands::ai as ai_commands;
use commands::batch_image_crop;
use commands::batch_image_composition;
use commands::feedback;
use commands::image;
use commands::image_display_tiers;
use commands::image_metadata;
use commands::logging;
use commands::project_state;
use commands::relay;
use commands::system;
use commands::text as text_commands;
use commands::updater;
use tauri::{Emitter, Manager};
use tracing::{info, warn};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, Layer};

const MAIN_WINDOW_LABEL: &str = "main";
const FRONTEND_READY_TIMEOUT_MS: u64 = 3_500;
pub(crate) const LOG_FILE_NAME: &str = "lumina.log";
pub(crate) const DEFAULT_LOG_FILTER: &str = "info";

pub(crate) fn resolve_log_filter(rust_log_env: Option<&str>) -> String {
    rust_log_env
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| DEFAULT_LOG_FILTER.to_string())
}

pub(crate) fn resolve_log_dir_from_app_log_dir(app_log_dir: Option<PathBuf>) -> Option<PathBuf> {
    let directory = app_log_dir?;
    if std::fs::create_dir_all(&directory).is_ok() {
        Some(directory)
    } else {
        None
    }
}

pub(crate) fn resolve_log_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    resolve_log_dir_from_app_log_dir(app.path().app_log_dir().ok())
}

pub(crate) fn upstream_transport_log_filter() -> tracing_subscriber::filter::Targets {
    use tracing_subscriber::filter::LevelFilter;
    // Transport debug spans can include the signed URL or its upstream host.
    tracing_subscriber::filter::Targets::new()
        .with_default(LevelFilter::TRACE)
        .with_targets([
            ("reqwest", LevelFilter::OFF),
            ("hyper", LevelFilter::OFF),
            ("hyper_util", LevelFilter::OFF),
            ("h2", LevelFilter::OFF),
            ("rustls", LevelFilter::OFF),
            ("native_tls", LevelFilter::OFF),
            ("tokio_native_tls", LevelFilter::OFF),
            ("tauri_plugin_updater", LevelFilter::OFF),
        ])
}

struct LogWorker(std::sync::Mutex<Option<tracing_appender::non_blocking::WorkerGuard>>);

impl LogWorker {
    fn finish(&self) {
        // Tauri may terminate the process without dropping managed state.
        let guard = self.0.lock().unwrap().take();
        drop(guard);
    }
}

fn start_file_logging(
    directory: &std::path::Path,
    env_filter: tracing_subscriber::EnvFilter,
) -> LogWorker {
    let file_appender = tracing_appender::rolling::daily(directory, LOG_FILE_NAME);
    let (non_blocking, guard) = tracing_appender::non_blocking(file_appender);

    tracing_subscriber::registry()
        .with(env_filter)
        .with(
            tracing_subscriber::fmt::layer()
                .with_writer(non_blocking)
                .with_filter(upstream_transport_log_filter()),
        )
        .init();
    LogWorker(std::sync::Mutex::new(Some(guard)))
}

fn setup_logging(app: &tauri::AppHandle) {
    let rust_log_env = std::env::var("RUST_LOG").ok();
    let filter_spec = resolve_log_filter(rust_log_env.as_deref());
    let env_filter = tracing_subscriber::EnvFilter::try_new(&filter_spec)
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(DEFAULT_LOG_FILTER));

    let log_dir = resolve_log_dir(app);
    if let Some(ref directory) = log_dir {
        app.manage(start_file_logging(directory, env_filter));
    } else {
        tracing_subscriber::registry()
            .with(env_filter)
            .with(tracing_subscriber::fmt::layer().with_filter(upstream_transport_log_filter()))
            .init();
    }

    info!("Lumina starting...");

    if let Some(directory) = log_dir {
        commands::cleanup::cleanup_old_logs(&directory);
        match crash::RunLog::install(&directory) {
            Ok(run) => {
                app.manage(run);
            }
            Err(error) => warn!("failed to initialize crash diagnostics: {error}"),
        }
    }
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if let Err(err) = main_window.show() {
            warn!("failed to show main window: {err}");
        }
        if let Err(err) = main_window.set_focus() {
            warn!("failed to focus main window: {err}");
        }
    } else {
        warn!("main window not found while trying to reveal UI");
    }
}

#[tauri::command]
fn frontend_ready(app: tauri::AppHandle) {
    info!("frontend_ready received, revealing main window");
    show_main_window(&app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .on_page_load(|window, _payload| {
            if window.label() != MAIN_WINDOW_LABEL {
                return;
            }

            info!("main page loaded, revealing main window");
            show_main_window(&window.app_handle());
        })
        .setup(|app| {
            setup_logging(app.handle());
            crash::trail::monitor(app.handle());
            feedback::automatic::on_start(app.handle());

            let window_config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == MAIN_WINDOW_LABEL)
                .cloned()
                .ok_or_else(|| "missing main window config".to_string())?;

            #[cfg(not(target_os = "macos"))]
            let main_window = tauri::WebviewWindowBuilder::from_config(app, &window_config)?.build()?;

            #[cfg(windows)]
            crash::watch(&main_window);

            #[cfg(not(target_os = "macos"))]
            {
                if let Err(err) = main_window.hide() {
                    warn!("failed to hide main window on startup: {err}");
                }
            }

            #[cfg(target_os = "macos")]
            {
                let mut mac_window_config = window_config;
                // Window effects radius only works for transparent windows on macOS.
                mac_window_config.transparent = true;

                let window = tauri::WebviewWindowBuilder::from_config(app, &mac_window_config)?.build()?;

                if let Err(err) = window.hide() {
                    warn!("failed to hide main window on startup: {err}");
                }

                if let Err(err) = window.set_effects(Some(
                    tauri::window::EffectsBuilder::new()
                        .effect(tauri::window::Effect::Titlebar)
                        .radius(10.0)
                        .build(),
                )) {
                    warn!("failed to apply macOS window effects: {err}");
                }
            }

            let app_handle = app.handle().clone();
            let session_id = session::SessionId::new();
            info!("session_id = {}", session_id.0);
            app.manage(session_id);
            let managed_state = managed::ManagedState::new();
            if let Ok(app_data_dir) = app.path().app_data_dir() {
                managed_state.set_session_store(managed::SessionFileStore::new(
                    app_data_dir.join(managed::SESSION_FILE_NAME),
                ));
            }
            let managed_event_handle = app.handle().clone();
            managed_state.set_session_changed_sink(std::sync::Arc::new(move |event| {
                if let Err(err) = managed_event_handle.emit(managed::SESSION_CHANGED_EVENT, event) {
                    warn!("failed to emit managed session changed event: {err}");
                }
            }));
            app.manage(managed_state);
            let canvas_agent_manager = canvas_agent::CanvasAgentManager::new(app.handle());
            if let Some(error) = canvas_agent_manager.startup_error() {
                warn!("Canvas Agent unavailable: {error}");
            }
            app.manage(canvas_agent_manager);
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(FRONTEND_READY_TIMEOUT_MS)).await;

                let is_main_visible = app_handle
                    .get_webview_window(MAIN_WINDOW_LABEL)
                    .and_then(|window| window.is_visible().ok())
                    .unwrap_or(false);

                if !is_main_visible {
                    warn!(
                        "frontend_ready timeout after {}ms, forcing main window reveal",
                        FRONTEND_READY_TIMEOUT_MS
                    );
                    show_main_window(&app_handle);
                }
            });

            Ok(())
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updater::AppUpdateState::default())
        .manage(image::CanvasImageQueue::new())
        .invoke_handler(tauri::generate_handler![
            frontend_ready,
            updater::check_app_update,
            updater::download_app_update,
            updater::install_app_update_and_restart,
            canvas_agent::get_canvas_agent_runtime,
            image::split_image,
            image::split_image_source,
            image::prepare_node_image_source,
            image::prepare_node_image_binary,
            image::create_image_preview,
            image_display_tiers::create_image_display_tiers,
            image::crop_image_source,
            image::merge_storyboard_images,
            image::read_storyboard_image_metadata,
            image::embed_storyboard_image_metadata,
            image::load_image,
            image_metadata::read_image_dimensions,
            image::persist_image_source,
            image::persist_image_binary,
            image::save_image_source_to_downloads,
            image::save_image_source_to_path,
            image::save_video_source_to_path,
            image::save_image_source_to_directory,
            image::copy_image_source_to_clipboard,
            commands::media::persist_media_bytes_to_project,
            commands::media::convert_video_to_mp4,
            commands::media::convert_audio_to_mp3,
            image::convert_image_to_data_url,
            image::auto_save_video_to_project,
            image::auto_save_image_to_project,
            image::delete_project_upload_file,
            batch_image_crop::prepare_batch_crop_image,
            batch_image_crop::suggest_batch_crop,
            batch_image_crop::export_batch_crop_image,
            batch_image_crop::cleanup_batch_crop_cache,
            batch_image_composition::render_batch_fixed_canvas,
            batch_image_composition::export_batch_fixed_canvas,
            ai_commands::submit_generate_image_job,
            ai_commands::get_generate_image_job,
            ai_commands::retry_generate_image_job,
            ai_commands::cancel_generate_image_job,
            relay::submit_model3d_job,
            relay::submit_model3d_split_job,
            relay::submit_image_matting_job,
            relay::video::submit_video_job,
            relay::video::recover_video_job,
            relay::video::import_video_reference,
            relay::video::import_video_reference_bytes,
            relay::get_relay_job,
            relay::cancel_relay_job,
            relay::export_model_file,
            relay::export_model_parts_zip,
            text_commands::polish_text,
            text_commands::generate_text,
            commands::workflow_receipts::workflow_read_receipt,
            commands::workflow_receipts::workflow_write_receipt,
            project_state::list_project_summaries,
            project_state::get_project_record,
            project_state::upsert_project_record,
            project_state::update_project_viewport_record,
            project_state::rename_project_record,
            project_state::delete_project_record,
            project_state::create_project_dirs,
            agent_threads::list_agent_threads,
            agent_threads::get_agent_thread_messages,
            agent_threads::upsert_agent_thread,
            agent_threads::upsert_agent_messages,
            agent_threads::delete_agent_thread,
            agent_threads::upsert_agent_node_origins,
            agent_threads::list_agent_node_origins,
            system::get_runtime_system_info,
            feedback::feedback_diagnostics,
            feedback::archive::download_feedback_logs,
            feedback::submit_feedback,
            feedback::automatic::crash_reporting,
            feedback::automatic::set_crash_reporting,
            crash::trail::record_runtime_event,
            logging::append_frontend_log,
            logging::open_log_dir,
            managed::commands::managed_login,
            managed::commands::managed_restore,
            managed::commands::managed_session,
            managed::commands::managed_logout,
            managed::commands::managed_change_password,
            managed::commands::managed_catalog,
            managed::commands::agent_chat_stream,
            managed::commands::agent_chat_cancel,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(run) = app.try_state::<crash::RunLog>() {
                    run.finish();
                }
                if let Some(worker) = app.try_state::<LogWorker>() {
                    worker.finish();
                }
            }
        });
}

#[cfg(test)]
mod logging_tests {
    use super::*;
    use tracing_subscriber::filter::LevelFilter;
    use uuid::Uuid;

    #[test]
    fn normal_exit_flushes_the_last_record_without_logging_transport_details() {
        const CHILD_DIR: &str = "LUMINA_LOG_SHUTDOWN_TEST_DIR";
        if let Some(directory) = std::env::var_os(CHILD_DIR) {
            let worker = start_file_logging(
                std::path::Path::new(&directory),
                tracing_subscriber::EnvFilter::new("trace"),
            );
            tracing::warn!(target: "reqwest", "hidden-transport-detail");
            // Leave the background writer busy when the last record is queued.
            tracing::info!("{}", "x".repeat(4 * 1024 * 1024));
            tracing::warn!("final-record-before-exit");
            worker.finish();
            std::process::exit(0);
        }

        let directory = tempfile::tempdir().unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "logging_tests::normal_exit_flushes_the_last_record_without_logging_transport_details",
            ])
            .env(CHILD_DIR, directory.path())
            .status()
            .unwrap();
        assert!(status.success());
        let mut logs = String::new();
        for file in std::fs::read_dir(directory.path()).unwrap() {
            logs.push_str(&std::fs::read_to_string(file.unwrap().path()).unwrap());
        }
        assert!(
            logs.contains("final-record-before-exit"),
            "last record missing"
        );
        assert!(!logs.contains("hidden-transport-detail"));
    }

    #[test]
    fn resolves_log_dir_exclusively_from_app_log_dir() {
        let base = std::env::temp_dir().join(format!("lumina-log-dir-test-{}", Uuid::new_v4()));
        let expected = base.join("lol.wmj.luminae").join("logs");
        assert!(!expected.exists());

        let resolved = resolve_log_dir_from_app_log_dir(Some(expected.clone()))
            .expect("should create and return app_log_dir");
        assert_eq!(resolved, expected);
        assert!(resolved.is_dir());

        // When app_log_dir is unavailable, must not fall back to legacy hardcoded paths.
        assert_eq!(resolve_log_dir_from_app_log_dir(None), None);
        assert_eq!(LOG_FILE_NAME, "lumina.log");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn suppresses_updater_warning_logs() {
        assert!(!upstream_transport_log_filter()
            .would_enable("tauri_plugin_updater::updater", &tracing::Level::WARN));
    }

    #[test]
    fn default_log_level_is_info_without_debug_override() {
        assert_eq!(resolve_log_filter(None), "info");
        assert_eq!(resolve_log_filter(Some("   ")), "info");
        assert_eq!(resolve_log_filter(Some("warn,lumina_lib=info")), "warn,lumina_lib=info");

        let filter = tracing_subscriber::EnvFilter::try_new(resolve_log_filter(None))
            .expect("default filter should parse");
        assert_eq!(filter.max_level_hint(), Some(LevelFilter::INFO));
    }
}
