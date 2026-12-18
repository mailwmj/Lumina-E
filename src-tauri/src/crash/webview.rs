use super::{append, memory_snapshot, RunLog};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, ProcessFailedEventHandler};
use windows::{
    core::Interface,
    Win32::System::{
        ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
        Threading::GetCurrentProcess,
    },
};

pub(crate) fn host_rss_mib() -> Option<u64> {
    let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    let mut counters = PROCESS_MEMORY_COUNTERS {
        cb: size,
        ..Default::default()
    };
    // The pseudo-handle is borrowed. This measures the host, not all WebView2 processes.
    if unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, size) }.as_bool() {
        Some((counters.WorkingSetSize / (1024 * 1024)) as u64)
    } else {
        None
    }
}

fn record(app: &AppHandle, event: &str) {
    if let Some(run) = app.try_state::<RunLog>() {
        if let Err(error) = append(&run.events, event) {
            tracing::warn!("failed to save WebView2 diagnostics: {error}");
        }
    }
}

fn failure_details(args: &ICoreWebView2ProcessFailedEventArgs) -> String {
    let Ok(extended) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() else {
        return "unknown".to_owned();
    };
    let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
    let mut code = 0i32;
    let label = if unsafe { extended.Reason(&mut reason) }.is_ok() {
        match reason {
            COREWEBVIEW2_PROCESS_FAILED_REASON_UNEXPECTED => "unexpected",
            COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE => "unresponsive",
            COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED => "terminated",
            COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED => "crashed",
            COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED => "launch-failed",
            COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY => "out-of-memory",
            COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED => "profile-deleted",
            _ => "unknown",
        }
    } else {
        "unknown"
    };
    if unsafe { extended.ExitCode(&mut code) }.is_ok() {
        format!("{label} exit={code}")
    } else {
        label.to_owned()
    }
}

fn listener(app: AppHandle) -> ICoreWebView2ProcessFailedEventHandler {
    let mut notified = false;
    ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else { return Ok(()) };
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
        unsafe { args.ProcessFailedKind(&mut kind)? };
        let label = match kind {
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => "browser",
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => "renderer",
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => "renderer-hung",
            COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED => "subframe",
            COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED => "gpu",
            _ => "other",
        };
        record(
            &app,
            &format!(
                "webview-failed kind={label} reason={} {}",
                failure_details(&args),
                memory_snapshot()
            ),
        );
        if !notified && matches!(label, "browser" | "renderer") {
            notified = true;
            let handle = app.clone();
            app.dialog()
                .message(
                    "界面进程已退出，未保存的更改可能丢失。重启后可在项目菜单中选择「安全打开」。",
                )
                .title("Lumina 界面异常")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "重启 Lumina".into(),
                    "取消".into(),
                ))
                .show(move |confirmed| {
                    if confirmed {
                        handle.request_restart();
                    }
                });
        }
        Ok(())
    }))
}

pub(crate) fn watch(window: &WebviewWindow) {
    let app = window.app_handle().clone();
    // The sole main WebView owns the callback until disposal. Do not retain its controller.
    if let Err(error) = window.with_webview(move |webview| {
        let mut token = 0;
        let result = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|view| view.add_ProcessFailed(&listener(app.clone()), &mut token))
        };
        if let Err(error) = result {
            record(&app, "webview-watch-failed");
            tracing::warn!("failed to register WebView2 listener: {error}");
        }
    }) {
        record(window.app_handle(), "webview-watch-failed");
        tracing::warn!("failed to access WebView2: {error}");
    }
}
