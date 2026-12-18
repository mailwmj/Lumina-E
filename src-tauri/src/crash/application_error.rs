// Only the local ZIP includes Windows Application Error records. Never export
// event XML, paths, command lines, user names, report IDs or unrelated programs.
use regex::Regex;
use std::sync::LazyLock;

pub(super) fn module_label(module: &str) -> String {
    let module = module.to_ascii_lowercase();
    match module.as_str() {
        "lumina.exe" | "ntdll.dll" | "kernelbase.dll" | "kernel32.dll" | "ucrtbase.dll"
        | "msedge.dll" | "webview2loader.dll" | "d3d11.dll" | "dxgi.dll" | "user32.dll" => module,
        _ => "other".to_owned(),
    }
}

fn summary(xml: &str) -> Option<String> {
    static TIMESTAMP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"<TimeCreated\s+SystemTime=['"]([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z)['"]"#).unwrap()
    });
    static FIELD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"<Data(?:\s+Name=['"][a-zA-Z0-9_]+['"])?>([^<]*)</Data>"#).unwrap()
    });
    static VERSION: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[0-9]{1,5}(?:\.[0-9]{1,5}){1,3}$").unwrap());

    let stamp = TIMESTAMP.captures(xml)?;
    let data = xml
        .split_once("<EventData>")?
        .1
        .split_once("</EventData>")?
        .0;
    // Application Error 1000 uses the same insertion order with or without field names.
    let fields: Vec<_> = FIELD
        .captures_iter(data)
        .take(8)
        .map(|f| f[1].to_owned())
        .collect();
    let [app, version, _, module, _, _, exception, offset] = fields.as_slice() else {
        return None;
    };
    if !app.eq_ignore_ascii_case("lumina.exe") || !VERSION.is_match(version) {
        return None;
    }
    let code = u32::from_str_radix(exception.trim_start_matches("0x"), 16).ok()?;
    let offset = u64::from_str_radix(offset.trim_start_matches("0x"), 16).ok()?;
    let label = module_label(module);
    Some(format!(
        "{} windows application-error version={version} module={label} exception=0x{code:08x} offset=0x{offset:x}",
        &stamp[1]
    ))
}

#[cfg(windows)]
pub(crate) fn recent() -> windows::core::Result<String> {
    use windows::{
        core::{w, Owned, HRESULT},
        Win32::{Foundation::ERROR_NO_MORE_ITEMS, System::EventLog::*},
    };

    // Restrict the OS query to the last seven days and the Lumina executable.
    let query = w!("*[System[Provider[@Name='Application Error'] and EventID=1000 and TimeCreated[timediff(@SystemTime) <= 604800000]] and EventData[Data='lumina.exe' or Data='Lumina.exe']]");
    let results = unsafe {
        Owned::new(EvtQuery(
            None,
            w!("Application"),
            query,
            EvtQueryChannelPath.0 | EvtQueryReverseDirection.0,
        )?)
    };
    let mut buffer = vec![0u16; 32 * 1024];
    let mut records = Vec::new();
    for _ in 0..16 {
        let mut events = [0];
        let mut count = 0;
        // Each successful call transfers one event handle to the caller.
        if let Err(error) = unsafe { EvtNext(*results, &mut events, 200, 0, &mut count) } {
            if error.code() == HRESULT::from_win32(ERROR_NO_MORE_ITEMS.0) {
                break;
            }
            return Err(error);
        }
        if count == 0 {
            break;
        }
        let event = unsafe { Owned::new(EVT_HANDLE(events[0])) };
        let mut used = 0;
        let mut properties = 0;
        // EvtRender reports buffer sizes in bytes, including the UTF-16 terminator.
        unsafe {
            EvtRender(
                None,
                *event,
                EvtRenderEventXml.0,
                std::mem::size_of_val(buffer.as_slice()) as u32,
                Some(buffer.as_mut_ptr().cast()),
                &mut used,
                &mut properties,
            )?;
        }
        let xml = String::from_utf16_lossy(&buffer[..used as usize / 2]);
        records
            .push(summary(&xml).unwrap_or_else(|| "windows application-error unrecognized".into()));
    }
    Ok(records.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_report_only_includes_lumina_fault_signatures() {
        let xml = r#"<Event><System><TimeCreated SystemTime='2026-12-18T08:19:22.3000000Z'/></System>
        <EventData><Data Name="AppName">Lumina.exe</Data><Data Name="AppVersion">0.2.76.0</Data>
        <Data>abc</Data><Data>ntdll.dll</Data><Data>10.0</Data><Data>abc</Data>
        <Data>c0000005</Data><Data>000001a9</Data><Data>private/path</Data></EventData></Event>"#;
        assert_eq!(summary(xml).unwrap(), "2026-12-18T08:19:22.3000000Z windows application-error version=0.2.76.0 module=ntdll.dll exception=0xc0000005 offset=0x1a9");
        assert!(summary(&xml.replace("Lumina.exe", "other.exe")).is_none());
        assert!(summary(&xml.replace("c0000005", "not-a-number")).is_none());
        assert!(summary(&xml.replace("0.2.76.0", "secret")).is_none());
        assert!(summary(&xml.replace("ntdll.dll", "private.dll"))
            .unwrap()
            .contains("module=other "));
    }
}
