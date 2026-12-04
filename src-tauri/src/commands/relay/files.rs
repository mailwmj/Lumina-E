use super::{invalid_input, ExportDestination};
use crate::managed::{ManagedError, ManagedErrorCode};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, ImageFormat, ImageReader};
use serde::Serialize;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Cursor, Read, Seek, SeekFrom, Write},
    path::{Component, Path, PathBuf},
};
use uuid::Uuid;

const MAX_INPUT_BYTES: usize = 4_200_000;
const MAX_INPUT_EDGE: u32 = 4096;
const MIN_INPUT_EDGE: u32 = 128;

#[derive(Debug, Serialize)]
pub(super) struct RelayImage {
    pub mime: &'static str,
    pub data: String,
}

pub(super) fn prepare_image(path: &str, multi_view: bool) -> Result<RelayImage, ManagedError> {
    let original = fs::read(path).map_err(|_| invalid_input())?;
    let reader = ImageReader::new(Cursor::new(&original))
        .with_guessed_format().map_err(|_| invalid_input())?;
    let format = reader.format().ok_or_else(invalid_input)?;
    let mime = match format {
        ImageFormat::Png => "image/png",
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::WebP => "image/webp",
        _ => return Err(invalid_input()),
    };
    let mut image = reader.decode().map_err(|_| invalid_input())?;
    let force_png = multi_view && format == ImageFormat::WebP;
    let long = image.width().max(image.height());
    let short = image.width().min(image.height());
    if short < MIN_INPUT_EDGE {
        return Err(invalid_input());
    }
    if !force_png && long <= MAX_INPUT_EDGE && original.len() <= MAX_INPUT_BYTES {
        return Ok(RelayImage { mime, data: STANDARD.encode(original) });
    }
    drop(original);

    let as_png = force_png || image.color().has_alpha();
    let mut target = long.min(MAX_INPUT_EDGE);
    loop {
        if target < image.width().max(image.height()) {
            let scale = f64::from(target) / f64::from(image.width().max(image.height()));
            if (f64::from(image.width().min(image.height())) * scale).round() < f64::from(MIN_INPUT_EDGE) {
                return Err(invalid_input());
            }
            image = image.resize(target, target, FilterType::Triangle);
        }
        let mut bytes = Cursor::new(Vec::new());
        if as_png {
            image.write_to(&mut bytes, ImageFormat::Png)
        } else {
            JpegEncoder::new_with_quality(&mut bytes, 90).encode_image(&image)
        }.map_err(|_| invalid_input())?;
        let bytes = bytes.into_inner();
        if bytes.len() <= MAX_INPUT_BYTES {
            return Ok(RelayImage {
                mime: if as_png { "image/png" } else { "image/jpeg" },
                data: STANDARD.encode(bytes),
            });
        }
        target = target * 4 / 5;
    }
}

pub(super) fn export(
    destination: ExportDestination,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> Result<String, ManagedError> {
    let (path, unique) = match destination {
        ExportDestination::Path { path } => (PathBuf::from(path), false),
        ExportDestination::Directory { path, file_name } => {
            let mut components = Path::new(&file_name).components();
            if !matches!(components.next(), Some(Component::Normal(name)) if name == file_name.as_str())
                || components.next().is_some()
                || file_name.contains(['/', '\\', ':'])
            {
                return Err(invalid_input());
            }
            (PathBuf::from(path).join(file_name), true)
        }
    };
    if !path.is_absolute() || path.file_name().is_none() {
        return Err(invalid_input());
    }
    let error = |_| ManagedError::non_retryable(ManagedErrorCode::DownloadFailed);
    let parent = path.parent().ok_or_else(invalid_input)?;
    let tmp_path = parent.join(format!(".lumina-export-{}", Uuid::new_v4().simple()));
    let mut file = File::create_new(&tmp_path).map_err(error)?;
    let result = (|| {
        write(&mut file)?;
        file.sync_all()?;
        drop(file);
        if !unique {
            fs::rename(&tmp_path, &path)?;
            return Ok(path);
        }

        let stem = path.file_stem().expect("validated export filename").to_string_lossy();
        for suffix in 0.. {
            let mut candidate = path.clone();
            if suffix != 0 {
                candidate.set_file_name(format!("{stem}-{suffix}"));
                if let Some(ext) = path.extension() {
                    let mut name = candidate.into_os_string();
                    name.push(".");
                    name.push(ext);
                    candidate = PathBuf::from(name);
                }
            }
            match OpenOptions::new().write(true).create_new(true).open(&candidate) {
                Ok(reservation) => {
                    drop(reservation);
                    if let Err(error) = fs::rename(&tmp_path, &candidate) {
                        fs::remove_file(&candidate)?;
                        return Err(error);
                    }
                    return Ok(candidate);
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
        unreachable!()
    })();
    if result.is_err() {
        fs::remove_file(&tmp_path).map_err(error)?;
    }
    result.map(|path| path.to_string_lossy().into_owned()).map_err(error)
}

// ZIP32 STORE. Stream the payload, then fill the local header with the actual CRC and size.
pub(super) fn write_parts_zip(file: &mut File, paths: Vec<String>) -> io::Result<()> {
    fn zip_limit() -> io::Error {
        io::Error::new(io::ErrorKind::InvalidData, "parts exceed ZIP32 size limits")
    }
    let count = u16::try_from(paths.len()).map_err(|_| zip_limit())?;
    let mut central = Vec::new();
    let mut buffer = [0; 64 * 1024];
    for (index, path) in paths.into_iter().enumerate() {
        let mut part = File::open(path)?;
        let name = format!("part-{}.glb", index + 1);
        let name_len = (name.len() as u16).to_le_bytes();
        let offset = file.stream_position()?;
        let mut local = [0; 30];
        local[..4].copy_from_slice(b"PK\x03\x04");
        local[4..6].copy_from_slice(&20u16.to_le_bytes());
        local[12..14].copy_from_slice(&33u16.to_le_bytes()); // DOS date 1980-01-01.
        local[26..28].copy_from_slice(&name_len);
        file.write_all(&local)?;
        file.write_all(name.as_bytes())?;

        let mut crc = crc32fast::Hasher::new();
        let mut size = 0u32;
        loop {
            let read = part.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            size = size.checked_add(read as u32).ok_or_else(zip_limit)?;
            crc.update(&buffer[..read]);
            file.write_all(&buffer[..read])?;
        }
        let end = file.stream_position()?;
        let offset32 = u32::try_from(offset).map_err(|_| zip_limit())?;
        local[14..18].copy_from_slice(&crc.finalize().to_le_bytes());
        local[18..22].copy_from_slice(&size.to_le_bytes());
        local[22..26].copy_from_slice(&size.to_le_bytes());
        file.seek(SeekFrom::Start(offset))?;
        file.write_all(&local)?;
        file.seek(SeekFrom::Start(end))?;

        let mut entry = [0; 46];
        entry[..4].copy_from_slice(b"PK\x01\x02");
        entry[4..6].copy_from_slice(&20u16.to_le_bytes());
        entry[6..32].copy_from_slice(&local[4..30]);
        entry[42..46].copy_from_slice(&offset32.to_le_bytes());
        central.extend_from_slice(&entry);
        central.extend_from_slice(name.as_bytes());
    }

    let central_offset = u32::try_from(file.stream_position()?).map_err(|_| zip_limit())?;
    let central_size = u32::try_from(central.len()).map_err(|_| zip_limit())?;
    central_offset.checked_add(central_size).and_then(|size| size.checked_add(22)).ok_or_else(zip_limit)?;
    file.write_all(&central)?;
    let mut end = [0; 22];
    end[..4].copy_from_slice(b"PK\x05\x06");
    end[8..10].copy_from_slice(&count.to_le_bytes());
    end[10..12].copy_from_slice(&count.to_le_bytes());
    end[12..16].copy_from_slice(&central_size.to_le_bytes());
    end[16..20].copy_from_slice(&central_offset.to_le_bytes());
    file.write_all(&end)
}
