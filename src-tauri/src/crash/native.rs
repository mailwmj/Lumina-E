//! Read only the exception and module metadata from existing WER LocalDumps.
//! No memory, context, exception parameters, module paths or absolute addresses
//! are included in the report. This runs only during a local ZIP download.
use super::application_error::module_label;
use chrono::DateTime;
use std::fs::{self, File, Metadata};
use std::io::{self, ErrorKind::InvalidData, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{Duration, SystemTime};

const WEEK: Duration = Duration::from_secs(7 * 86400);
const MODULE_LEN: usize = 108; // MINIDUMP_MODULE is packed to 4-byte alignment.
const MAX_MODULES: usize = 1024;

fn read_at(file: &mut File, offset: u64, size: usize) -> io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = vec![0; size];
    file.read_exact(&mut bytes)?;
    Ok(bytes)
}

// Callers pass fixed offsets into complete, size-checked MINIDUMP records.
fn word(record: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(record[offset..offset + 4].try_into().unwrap())
}

fn address(record: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(record[offset..offset + 8].try_into().unwrap())
}

fn module_path(file: &mut File, module: &[u8]) -> io::Result<String> {
    let rva = u64::from(word(module, 20));
    let size = word(&read_at(file, rva, 4)?, 0) as usize;
    if !(2..=4096).contains(&size) || !size.is_multiple_of(2) {
        return Err(InvalidData.into());
    }
    let bytes = read_at(file, rva + 4, size)?;
    let units: Vec<_> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .copied()
        .map(u16::from_le_bytes)
        .collect();
    String::from_utf16(&units).map_err(|_| InvalidData.into())
}

fn module_version(module: &[u8]) -> String {
    if word(module, 24) != 0xfeef04bd {
        return "unknown".into();
    }
    let ms = word(module, 32);
    let ls = word(module, 36);
    format!("{}.{}.{}.{}", ms >> 16, ms & 0xffff, ls >> 16, ls & 0xffff)
}

fn signature(file: &mut File, exe: &str, now: SystemTime) -> io::Result<String> {
    let header = read_at(file, 0, 32)?;
    let streams = word(&header, 8) as usize;
    if &header[..4] != b"MDMP" || word(&header, 4) & 0xffff != 0xa793 || streams > 128 {
        return Err(InvalidData.into());
    }
    let stamp = DateTime::from_timestamp(i64::from(word(&header, 20)), 0).ok_or(InvalidData)?;
    if !now
        .duration_since(stamp.into())
        .is_ok_and(|age| age <= WEEK)
    {
        return Err(InvalidData.into());
    }
    let len = file.metadata()?.len();
    let table = read_at(file, u64::from(word(&header, 12)), streams * 12)?;
    let mut modules = None;
    let mut exception = None;
    for entry in table.as_chunks::<12>().0 {
        let size = word(entry, 4) as usize;
        let rva = u64::from(word(entry, 8));
        if rva + size as u64 > len {
            return Err(InvalidData.into());
        }
        match word(entry, 0) {
            4 if modules.is_none() && (4..=4 + MODULE_LEN * MAX_MODULES).contains(&size) => {
                modules = Some((rva, size));
            }
            6 if exception.is_none() && size >= 168 => exception = Some(rva),
            4 | 6 => return Err(InvalidData.into()),
            _ => {}
        }
    }
    let (rva, size) = modules.ok_or(InvalidData)?;
    let bytes = read_at(file, rva, size)?;
    let count = word(&bytes, 0) as usize;
    if !(1..=MAX_MODULES).contains(&count) || size != 4 + count * MODULE_LEN {
        return Err(InvalidData.into());
    }
    let main = &bytes[4..4 + MODULE_LEN];
    // WER lists the executable first. A matching filename alone isn't sufficient.
    let main_path = module_path(file, main)?;
    if !main_path
        .trim_start_matches(r"\\?\")
        .eq_ignore_ascii_case(exe.trim_start_matches(r"\\?\"))
    {
        return Err(InvalidData.into());
    }
    let fault = read_at(file, exception.ok_or(InvalidData)?, 32)?;
    let code = word(&fault, 8);
    let pc = address(&fault, 24);
    let mut module = String::from("unknown");
    let mut offset = String::new();
    for entry in bytes[4..].as_chunks::<MODULE_LEN>().0 {
        let base = address(entry, 0);
        let size = u64::from(word(entry, 8));
        if base != 0 && pc >= base && pc - base < size {
            let path = module_path(file, entry)?;
            module = module_label(path.rsplit(['\\', '/']).next().ok_or(InvalidData)?);
            offset = format!(" offset=0x{:x}", pc - base);
            break;
        }
    }
    Ok(format!(
        "{} windows native-dump version={} module={module} exception=0x{code:08x}{offset}",
        stamp.format("%Y-%m-%dT%H:%M:%SZ"),
        module_version(main)
    ))
}

fn is_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
    }
    #[cfg(not(windows))]
    metadata.is_symlink()
}

fn scan(folder: &Path, exe: &str, now: SystemTime) -> io::Result<String> {
    let root = match folder.symlink_metadata() {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return Ok("windows native-dump none".into())
        }
        Err(err) => return Err(err),
    };
    if is_link(&root)
        || !root.is_dir()
        || !exe
            .rsplit(['\\', '/'])
            .next()
            .is_some_and(|s| s.eq_ignore_ascii_case("lumina.exe"))
    {
        return Err(InvalidData.into());
    }

    let mut files = Vec::new();
    for (i, entry) in fs::read_dir(folder)?.enumerate() {
        if i >= 1024 {
            return Err(InvalidData.into());
        }
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let lower = name.to_ascii_lowercase();
        let Some(pid) = lower
            .strip_prefix("lumina.exe.")
            .and_then(|s| s.strip_suffix(".dmp"))
        else {
            continue;
        };
        if pid.is_empty() || pid.len() > 10 || !pid.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let metadata = entry.metadata()?;
        let modified = metadata.modified()?;
        if metadata.is_file()
            && !is_link(&metadata)
            && now.duration_since(modified).is_ok_and(|age| age <= WEEK)
        {
            files.push((modified, entry.path()));
        }
    }
    files.sort_unstable();
    let mut records = Vec::new();
    for (_, path) in files.into_iter().rev().take(4) {
        let mut options = File::options();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
        }
        let result = options.open(path).and_then(|mut file| {
            let metadata = file.metadata()?;
            if !metadata.is_file() || is_link(&metadata) {
                return Err(InvalidData.into());
            }
            signature(&mut file, exe, now)
        });
        records.push(match result {
            Ok(record) => record,
            Err(_) => "windows native-dump unreadable-or-unverified".into(),
        });
    }
    if records.is_empty() {
        return Ok("windows native-dump none".into());
    }
    Ok(records.join("\n"))
}

pub(crate) fn recent(folder: &Path, exe: &Path) -> String {
    match exe
        .to_str()
        .ok_or_else(|| io::Error::from(InvalidData))
        .and_then(|s| scan(folder, s, SystemTime::now()))
    {
        Ok(records) => records,
        Err(_) => "windows native-dump unavailable".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excludes_unrelated_and_expired_files_and_handles_invalid_tables() {
        let dir = tempfile::tempdir().unwrap();
        let exe = Path::new(r"C:\Apps\lumina.exe");
        for name in [
            "not-lumina.exe.42.dmp",
            "msedgewebview2.exe.42.dmp",
            "lumina.exe.test.dmp",
        ] {
            fs::write(dir.path().join(name), b"private").unwrap();
        }
        let old = dir.path().join("lumina.exe.99.dmp");
        File::create(old)
            .unwrap()
            .set_modified(SystemTime::now() - WEEK - Duration::from_secs(10))
            .unwrap();
        assert_eq!(recent(dir.path(), exe), "windows native-dump none");

        let path = dir.path().join("lumina.exe.98.dmp");
        for count in [u32::MAX, 2] {
            let mut invalid = [0u8; 32];
            invalid[..6].copy_from_slice(b"MDMP\x93\xa7");
            invalid[8..12].copy_from_slice(&count.to_le_bytes());
            invalid[12..16].copy_from_slice(&u32::MAX.to_le_bytes());
            fs::write(&path, invalid).unwrap();
            assert_eq!(
                recent(dir.path(), exe),
                "windows native-dump unreadable-or-unverified"
            );
        }
    }
}
