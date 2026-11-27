use base64::{engine::general_purpose::STANDARD, Engine};
use ab_glyph::{FontArc, PxScale};
use arboard::{Clipboard, ImageData};
use directories::UserDirs;
use fast_image_resize as fir;
use fast_image_resize::images::Image as FirImage;
use image::{DynamicImage, GenericImageView, ImageFormat, ImageReader, Rgba, RgbaImage};
use imageproc::drawing::{draw_text_mut, text_size};
use png::{BitDepth, ColorType, Decoder, Encoder};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tracing::{info, warn};
use url::Url;
use uuid::Uuid;
use crate::ai::{build_route_headers, resolve_route_path};
use crate::managed::{ManagedError, ManagedErrorCode, Route};
use crate::storage::{source::resolve_media_source, tos};

const STORYBOARD_METADATA_PNG_TEXT_KEY: &str = "StoryboardCopilotMetadata";
const DEFAULT_NODE_PREVIEW_MAX_DIMENSION: u32 = 1_024;
const PREVIEW_SOURCE_MAX_BYTES: usize = 4 * 1_024 * 1_024;
const PREVIEW_SOURCE_MAX_LONG_EDGE: u32 = 2_048;
const PREVIEW_SOURCE_MAX_PIXELS: u64 = 2_048 * 2_048;
const REFERENCE_SOURCE_MAX_BYTES: usize = 12 * 1_024 * 1_024;
const REFERENCE_SOURCE_MAX_LONG_EDGE: u32 = 4_096;
const REFERENCE_SOURCE_MAX_PIXELS: u64 = 16_000_000;
const REFERENCE_JPEG_QUALITY: u8 = 95;
const GENERATED_IMAGE_RANDOM_SUFFIX_LENGTH: usize = 8;

#[derive(Clone, Copy)]
struct ImageDerivativePolicy {
    source_max_bytes: usize,
    source_max_long_edge: u32,
    source_max_pixels: u64,
    target_max_long_edge: u32,
    target_max_pixels: u64,
}

impl ImageDerivativePolicy {
    fn should_transform(self, source_bytes: usize, width: u32, height: u32) -> bool {
        source_bytes > self.source_max_bytes
            || width.max(height) > self.source_max_long_edge
            || u64::from(width) * u64::from(height) > self.source_max_pixels
    }

    fn target_dimensions(self, width: u32, height: u32) -> (u32, u32) {
        bounded_image_dimensions(
            width,
            height,
            self.target_max_long_edge,
            self.target_max_pixels,
        )
    }
}

const MAX_IMAGE_DOWNLOAD_REDIRECTS: usize = 5;
const MAX_GENERATED_IMAGE_DOWNLOAD_BYTES: usize = 50 * 1024 * 1024;

pub(crate) fn is_https_to_http_downgrade(from: &Url, to: &Url) -> bool {
    from.scheme().eq_ignore_ascii_case("https") && !to.scheme().eq_ignore_ascii_case("https")
}

fn png_crc32(chunk_type: &[u8; 4], data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &byte in chunk_type.iter().chain(data.iter()) {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    crc ^ 0xFFFF_FFFF
}

fn normalize_generated_image_filename_segment(value: &str, fallback: &str) -> String {
    let mut normalized = String::new();
    let mut previous_character_was_separator = false;

    for character in value.trim().chars() {
        if character.is_ascii_alphanumeric() || matches!(character, '-' | '_') {
            normalized.push(character);
            previous_character_was_separator = false;
        } else if !normalized.is_empty() && !previous_character_was_separator {
            normalized.push('_');
            previous_character_was_separator = true;
        }
        if normalized.len() >= 64 {
            break;
        }
    }

    let normalized = normalized.trim_matches('_');
    if normalized.is_empty() {
        fallback.to_string()
    } else {
        normalized.to_string()
    }
}

pub(crate) fn build_generated_image_filename(
    public_model_id: &str,
    random_suffix: &str,
    extension: &str,
) -> String {
    let model_segment = normalize_generated_image_filename_segment(public_model_id, "image");
    let random_segment = normalize_generated_image_filename_segment(random_suffix, "output");

    format!(
        "luminae_{}_{}.{}",
        model_segment,
        random_segment,
        normalize_extension(extension)
    )
}

pub(crate) fn generate_image_filename(public_model_id: &str, extension: &str) -> String {
    let random_id = Uuid::new_v4().simple().to_string();
    let random_suffix = &random_id[..GENERATED_IMAGE_RANDOM_SUFFIX_LENGTH];
    build_generated_image_filename(public_model_id, random_suffix, extension)
}

pub(crate) fn detect_image_magic(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("jpg");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return Some("gif");
    }
    None
}

fn is_allowed_png_chunk(chunk_type: &[u8]) -> bool {
    matches!(
        chunk_type,
        b"IHDR"
            | b"PLTE"
            | b"tRNS"
            | b"IDAT"
            | b"IEND"
            | b"cHRM"
            | b"gAMA"
            | b"sBIT"
            | b"sRGB"
            | b"cICP"
            | b"mDCV"
            | b"cLLI"
    )
}

pub(crate) fn strip_png_metadata(bytes: &[u8]) -> Result<Vec<u8>, String> {
    const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    if bytes.len() < 8 || &bytes[..8] != PNG_SIG {
        return Err("Invalid PNG signature".to_string());
    }

    let mut out = Vec::with_capacity(bytes.len() + 13);
    out.extend_from_slice(PNG_SIG);

    let mut pos = 8usize;
    let mut seen_ihdr = false;
    let mut seen_idat = false;
    let mut seen_iend = false;
    let mut removed_iccp = false;
    let mut seen_srgb = false;
    let mut ihdr_end_out_pos: Option<usize> = None;

    while pos < bytes.len() {
        if pos + 12 > bytes.len() {
            return Err("Truncated PNG chunk header".to_string());
        }
        let len = u32::from_be_bytes([
            bytes[pos],
            bytes[pos + 1],
            bytes[pos + 2],
            bytes[pos + 3],
        ]) as usize;
        let chunk_type = &bytes[pos + 4..pos + 8];
        let chunk_end = pos
            .checked_add(12)
            .and_then(|v| v.checked_add(len))
            .ok_or_else(|| "PNG chunk length overflow".to_string())?;
        if chunk_end > bytes.len() {
            return Err("Truncated PNG chunk body".to_string());
        }

        if chunk_type == b"IHDR" {
            seen_ihdr = true;
        } else if chunk_type == b"IDAT" {
            seen_idat = true;
        } else if chunk_type == b"IEND" {
            seen_iend = true;
        } else if chunk_type == b"sRGB" {
            seen_srgb = true;
        }

        if chunk_type == b"iCCP" {
            // Strip ICC profiles entirely (internal ICC descriptions may embed vendor brands);
            // normalize to sRGB below if no sRGB chunk is already present.
            removed_iccp = true;
        } else if is_allowed_png_chunk(chunk_type) {
            out.extend_from_slice(&bytes[pos..chunk_end]);
            if chunk_type == b"IHDR" {
                ihdr_end_out_pos = Some(out.len());
            }
        }

        pos = chunk_end;
        if seen_iend {
            break;
        }
    }

    if !seen_ihdr || !seen_idat || !seen_iend {
        return Err("Incomplete PNG stream".to_string());
    }

    if removed_iccp && !seen_srgb {
        if let Some(insert_pos) = ihdr_end_out_pos {
            let srgb_data = [0u8];
            let crc = png_crc32(b"sRGB", &srgb_data);
            let mut srgb_chunk = Vec::with_capacity(13);
            srgb_chunk.extend_from_slice(&1u32.to_be_bytes());
            srgb_chunk.extend_from_slice(b"sRGB");
            srgb_chunk.extend_from_slice(&srgb_data);
            srgb_chunk.extend_from_slice(&crc.to_be_bytes());
            out.splice(insert_pos..insert_pos, srgb_chunk);
        }
    }

    Ok(out)
}

pub(crate) fn strip_jpeg_metadata(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return Err("Invalid JPEG signature".to_string());
    }

    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&[0xFF, 0xD8]);

    let mut pos = 2usize;
    let mut seen_sos = false;
    let mut seen_eoi = false;

    while pos < bytes.len() {
        if bytes[pos] != 0xFF {
            return Err("Malformed JPEG marker stream".to_string());
        }
        while pos < bytes.len() && bytes[pos] == 0xFF {
            pos += 1;
        }
        if pos >= bytes.len() {
            return Err("Truncated JPEG marker".to_string());
        }

        let marker = bytes[pos];
        pos += 1;

        if marker == 0xD9 {
            out.extend_from_slice(&[0xFF, 0xD9]);
            seen_eoi = true;
            break;
        }

        if marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            out.extend_from_slice(&[0xFF, marker]);
            continue;
        }

        if pos + 2 > bytes.len() {
            return Err("Truncated JPEG segment length".to_string());
        }
        let seg_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > bytes.len() {
            return Err("Invalid JPEG segment length".to_string());
        }
        let seg_end = pos + seg_len;

        if marker == 0xDA {
            seen_sos = true;
            out.extend_from_slice(&[0xFF, 0xDA]);
            out.extend_from_slice(&bytes[pos..seg_end]);
            pos = seg_end;

            while pos < bytes.len() {
                if bytes[pos] != 0xFF {
                    out.push(bytes[pos]);
                    pos += 1;
                    continue;
                }
                if pos + 1 >= bytes.len() {
                    return Err("Truncated JPEG entropy scan".to_string());
                }
                let next = bytes[pos + 1];
                if next == 0x00 || (0xD0..=0xD7).contains(&next) {
                    out.push(0xFF);
                    out.push(next);
                    pos += 2;
                    continue;
                }
                if next == 0xFF {
                    pos += 1;
                    continue;
                }
                break;
            }
        } else if (0xE1..=0xEF).contains(&marker) || marker == 0xFE {
            // Strip APP1-APP15 (including EXIF, XMP, APP2 ICC_PROFILE/MPF/JUMBF, IPTC, Adobe)
            // and COM segments; generated images are treated as sRGB.
            pos = seg_end;
        } else {
            out.extend_from_slice(&[0xFF, marker]);
            out.extend_from_slice(&bytes[pos..seg_end]);
            pos = seg_end;
        }
    }

    if !seen_sos || !seen_eoi {
        return Err("Incomplete JPEG stream".to_string());
    }

    Ok(out)
}

pub(crate) fn strip_webp_metadata(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return Err("Invalid WebP signature".to_string());
    }

    let riff_size = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    let limit = riff_size
        .checked_add(8)
        .ok_or_else(|| "WebP RIFF size overflow".to_string())?
        .min(bytes.len());
    if limit < 12 {
        return Err("Truncated WebP container".to_string());
    }

    let mut out = Vec::with_capacity(limit);
    out.extend_from_slice(b"RIFF\0\0\0\0WEBP");

    let mut pos = 12usize;
    let mut seen_image_chunk = false;

    while pos < limit {
        if pos + 8 > limit {
            return Err("Truncated WebP chunk header".to_string());
        }
        let fourcc = &bytes[pos..pos + 4];
        let chunk_size = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        let payload_start = pos + 8;
        let payload_end = payload_start
            .checked_add(chunk_size)
            .ok_or_else(|| "WebP chunk length overflow".to_string())?;
        if payload_end > limit {
            return Err("Truncated WebP chunk body".to_string());
        }
        let padded_end = (payload_end + (chunk_size & 1)).min(limit);

        if matches!(fourcc, b"EXIF" | b"XMP " | b"JUMB" | b"C2PA") {
            pos = padded_end;
            continue;
        }

        if matches!(fourcc, b"VP8 " | b"VP8L" | b"ANMF") {
            seen_image_chunk = true;
        }

        out.extend_from_slice(fourcc);
        out.extend_from_slice(&(chunk_size as u32).to_le_bytes());
        if fourcc == b"VP8X" && chunk_size >= 1 {
            // Clear XMP (bit 2 = 0x04) and EXIF (bit 3 = 0x08) flags in VP8X header.
            out.push(bytes[payload_start] & !(0x04 | 0x08));
            out.extend_from_slice(&bytes[payload_start + 1..payload_end]);
        } else {
            out.extend_from_slice(&bytes[payload_start..payload_end]);
        }
        if (chunk_size & 1) == 1 {
            out.push(0);
        }

        pos = padded_end;
    }

    if !seen_image_chunk {
        return Err("WebP stream missing image chunk".to_string());
    }

    let final_riff_size = u32::try_from(out.len().saturating_sub(8))
        .map_err(|_| "WebP output exceeds RIFF size limit".to_string())?;
    out[4..8].copy_from_slice(&final_riff_size.to_le_bytes());

    Ok(out)
}

fn skip_gif_sub_blocks(bytes: &[u8], start: usize) -> Result<usize, String> {
    let mut pos = start;
    loop {
        if pos >= bytes.len() {
            return Err("Truncated GIF sub-block".to_string());
        }
        let block_len = bytes[pos] as usize;
        pos += 1;
        if block_len == 0 {
            return Ok(pos);
        }
        pos = pos
            .checked_add(block_len)
            .ok_or_else(|| "GIF sub-block length overflow".to_string())?;
        if pos > bytes.len() {
            return Err("Truncated GIF sub-block payload".to_string());
        }
    }
}

fn is_gif_loop_application_extension(ext: &[u8]) -> bool {
    ext.len() == 19
        && ext[0] == 0x21
        && ext[1] == 0xFF
        && ext[2] == 0x0B
        && (&ext[3..14] == b"NETSCAPE2.0" || &ext[3..14] == b"ANIMEXTS1.0")
        && ext[14] == 0x03
        && ext[15] == 0x01
        && ext[18] == 0x00
}

pub(crate) fn strip_gif_metadata(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < 13 || (!bytes.starts_with(b"GIF87a") && !bytes.starts_with(b"GIF89a")) {
        return Err("Invalid GIF signature".to_string());
    }

    let mut pos = 13usize;
    let packed = bytes[10];
    if (packed & 0x80) != 0 {
        let gct_size = 3usize * (1usize << ((packed & 0x07) as usize + 1));
        pos = pos
            .checked_add(gct_size)
            .ok_or_else(|| "GIF global color table overflow".to_string())?;
        if pos > bytes.len() {
            return Err("Truncated GIF global color table".to_string());
        }
    }

    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&bytes[..pos]);

    let mut seen_image = false;
    let mut seen_trailer = false;

    while pos < bytes.len() {
        let introducer = bytes[pos];
        match introducer {
            0x3B => {
                out.push(0x3B);
                seen_trailer = true;
                break;
            }
            0x2C => {
                let block_start = pos;
                if pos + 10 > bytes.len() {
                    return Err("Truncated GIF image descriptor".to_string());
                }
                let local_packed = bytes[pos + 9];
                pos += 10;
                if (local_packed & 0x80) != 0 {
                    let lct_size = 3usize * (1usize << ((local_packed & 0x07) as usize + 1));
                    pos = pos
                        .checked_add(lct_size)
                        .ok_or_else(|| "GIF local color table overflow".to_string())?;
                    if pos > bytes.len() {
                        return Err("Truncated GIF local color table".to_string());
                    }
                }
                // LZW minimum code size
                if pos >= bytes.len() {
                    return Err("Truncated GIF LZW code size".to_string());
                }
                pos += 1;
                pos = skip_gif_sub_blocks(bytes, pos)?;
                out.extend_from_slice(&bytes[block_start..pos]);
                seen_image = true;
            }
            0x21 => {
                let ext_start = pos;
                if pos + 2 > bytes.len() {
                    return Err("Truncated GIF extension".to_string());
                }
                let label = bytes[pos + 1];
                pos = skip_gif_sub_blocks(bytes, pos + 2)?;
                // Preserve Graphic Control Extension (0xF9) and exact 19-byte NETSCAPE2.0/ANIMEXTS1.0
                // loop extensions; strip Comment (0xFE), XMP/other Application (0xFF), Plain Text (0x01), etc.
                if label == 0xF9
                    || (label == 0xFF
                        && is_gif_loop_application_extension(&bytes[ext_start..pos]))
                {
                    out.extend_from_slice(&bytes[ext_start..pos]);
                }
            }
            _ => return Err("Malformed GIF block introducer".to_string()),
        }
    }

    if !seen_image || !seen_trailer {
        return Err("Incomplete GIF stream".to_string());
    }

    Ok(out)
}

pub(crate) fn strip_image_metadata(bytes: &[u8]) -> Result<(Vec<u8>, &'static str), String> {
    let ext = detect_image_magic(bytes)
        .ok_or_else(|| "Downloaded payload is not a supported image format".to_string())?;
    let (stripped, format) = match ext {
        "png" => (strip_png_metadata(bytes)?, ImageFormat::Png),
        "jpg" => (strip_jpeg_metadata(bytes)?, ImageFormat::Jpeg),
        "webp" => (strip_webp_metadata(bytes)?, ImageFormat::WebP),
        "gif" => (strip_gif_metadata(bytes)?, ImageFormat::Gif),
        _ => return Err("Unsupported image format".to_string()),
    };
    image::load_from_memory_with_format(&stripped, format)
        .map_err(|_| "Downloaded image failed decode verification".to_string())?;
    Ok((stripped, ext))
}

pub(crate) fn write_file_atomic(target_path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target_path
        .parent()
        .ok_or_else(|| "Output path has no parent directory".to_string())?;
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create output directory: {}", e))?;

    let tmp_path = parent.join(format!(".luminae_tmp_{}", Uuid::new_v4().simple()));
    let write_result = (|| -> Result<(), std::io::Error> {
        use std::io::Write;
        let mut file = std::fs::File::create(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_result {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Failed to write temporary image file: {}", err));
    }

    if let Err(err) = std::fs::rename(&tmp_path, target_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Failed to rename image file: {}", err));
    }

    Ok(())
}

pub(crate) async fn download_generated_image_bytes(
    route: &Route,
    image_source: &str,
    job_id: &str,
    timeout: Duration,
) -> Result<Vec<u8>, ManagedError> {
    let trimmed = image_source.trim();
    if trimmed.is_empty() {
        return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
    }

    if trimmed
        .get(..5)
        .is_some_and(|head| head.eq_ignore_ascii_case("data:"))
    {
        let (bytes, _) = parse_data_url(trimmed)
            .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?;
        if bytes.len() > MAX_GENERATED_IMAGE_DOWNLOAD_BYTES {
            return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
        }
        return Ok(bytes);
    }

    let initial_url = if trimmed.starts_with("//") {
        route
            .base_url
            .join(trimmed)
            .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?
    } else if let Ok(parsed) = Url::parse(trimmed) {
        if matches!(parsed.scheme(), "http" | "https") {
            parsed
        } else {
            return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
        }
    } else if trimmed.starts_with('/') {
        resolve_route_path(&route.base_url, trimmed)
            .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?
    } else {
        // Accept raw base64 payloads if they decode to a valid image within size limits.
        let decoded = STANDARD
            .decode(trimmed)
            .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?;
        if decoded.len() > MAX_GENERATED_IMAGE_DOWNLOAD_BYTES {
            return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
        }
        return Ok(decoded);
    };

    if !matches!(initial_url.scheme(), "http" | "https") {
        return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
    }

    let initial_is_https = initial_url.scheme().eq_ignore_ascii_case("https");
    let api_origin = route.base_url.origin();
    let policy_origin = api_origin.clone();
    let same_origin_client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= MAX_IMAGE_DOWNLOAD_REDIRECTS {
                return attempt.error("too many redirects");
            }
            if !matches!(attempt.url().scheme(), "http" | "https") {
                return attempt.error("unsupported redirect scheme");
            }
            if (initial_is_https
                || attempt
                    .previous()
                    .iter()
                    .any(|prev| prev.scheme().eq_ignore_ascii_case("https")))
                && !attempt.url().scheme().eq_ignore_ascii_case("https")
            {
                return attempt.error("https to http downgrade refused");
            }
            if attempt.url().origin() == policy_origin {
                attempt.follow()
            } else {
                // Stop before reqwest forwards custom auth/extra headers to a foreign origin.
                attempt.stop()
            }
        }))
        .build()
        .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?;

    let cross_origin_client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= MAX_IMAGE_DOWNLOAD_REDIRECTS {
                return attempt.error("too many redirects");
            }
            if !matches!(attempt.url().scheme(), "http" | "https") {
                return attempt.error("unsupported redirect scheme");
            }
            if (initial_is_https
                || attempt
                    .previous()
                    .iter()
                    .any(|prev| prev.scheme().eq_ignore_ascii_case("https")))
                && !attempt.url().scheme().eq_ignore_ascii_case("https")
            {
                return attempt.error("https to http downgrade refused");
            }
            attempt.follow()
        }))
        .build()
        .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?;

    let mut response = if initial_url.origin() == api_origin {
        let headers = build_route_headers(route)
            .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?;
        let first_resp = same_origin_client
            .get(initial_url)
            .headers(headers)
            .send()
            .await
            .map_err(|_| {
                warn!(
                    job_id = job_id,
                    stage = "download",
                    code = ManagedErrorCode::DownloadFailed.as_str(),
                    "image download transport error"
                );
                ManagedError::retryable(ManagedErrorCode::DownloadFailed)
            })?;

        if first_resp.status().is_redirection() {
            let location = first_resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?;
            let next_url = first_resp
                .url()
                .join(location)
                .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?;
            if !matches!(next_url.scheme(), "http" | "https")
                || is_https_to_http_downgrade(first_resp.url(), &next_url)
                || (initial_is_https && !next_url.scheme().eq_ignore_ascii_case("https"))
            {
                warn!(
                    job_id = job_id,
                    stage = "download",
                    code = ManagedErrorCode::DownloadFailed.as_str(),
                    "image redirect refused due to unsupported scheme or https downgrade"
                );
                return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
            }
            // Cross-origin hop: issue clean request without any auth or extra headers.
            cross_origin_client
                .get(next_url)
                .send()
                .await
                .map_err(|_| {
                    warn!(
                        job_id = job_id,
                        stage = "download",
                        code = ManagedErrorCode::DownloadFailed.as_str(),
                        "image cross-origin redirect download failed"
                    );
                    ManagedError::retryable(ManagedErrorCode::DownloadFailed)
                })?
        } else {
            first_resp
        }
    } else {
        cross_origin_client
            .get(initial_url)
            .send()
            .await
            .map_err(|_| {
                warn!(
                    job_id = job_id,
                    stage = "download",
                    code = ManagedErrorCode::DownloadFailed.as_str(),
                    "image cross-origin download failed"
                );
                ManagedError::retryable(ManagedErrorCode::DownloadFailed)
            })?
    };

    let status = response.status();
    if !status.is_success() {
        warn!(
            job_id = job_id,
            stage = "download",
            http_status = status.as_u16(),
            code = ManagedErrorCode::DownloadFailed.as_str(),
            "image download returned non-2xx"
        );
        return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
    }

    if response
        .content_length()
        .is_some_and(|len| len > MAX_GENERATED_IMAGE_DOWNLOAD_BYTES as u64)
    {
        warn!(
            job_id = job_id,
            stage = "download",
            http_status = status.as_u16(),
            code = ManagedErrorCode::DownloadFailed.as_str(),
            "image download content-length exceeded 50 MiB limit"
        );
        return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
    }

    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| {
        warn!(
            job_id = job_id,
            stage = "download",
            http_status = status.as_u16(),
            code = ManagedErrorCode::DownloadFailed.as_str(),
            "image download body read failed"
        );
        ManagedError::retryable(ManagedErrorCode::DownloadFailed)
    })? {
        if bytes.len().saturating_add(chunk.len()) > MAX_GENERATED_IMAGE_DOWNLOAD_BYTES {
            warn!(
                job_id = job_id,
                stage = "download",
                http_status = status.as_u16(),
                code = ManagedErrorCode::DownloadFailed.as_str(),
                "image download stream exceeded 50 MiB limit"
            );
            return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
        }
        bytes.extend_from_slice(&chunk);
    }

    Ok(bytes)
}

pub(crate) struct PreparedGeneratedImage {
    pub(crate) clean_bytes: Vec<u8>,
    pub(crate) extension: &'static str,
}

pub(crate) async fn download_and_prepare_generated_image(
    route: &Route,
    image_source: &str,
    job_id: &str,
    timeout: Duration,
) -> Result<PreparedGeneratedImage, ManagedError> {
    let raw_bytes = download_generated_image_bytes(route, image_source, job_id, timeout).await?;
    let job_id_owned = job_id.to_string();

    tokio::task::spawn_blocking(move || {
        let (clean_bytes, extension) = strip_image_metadata(&raw_bytes).map_err(|_| {
            warn!(
                job_id = job_id_owned.as_str(),
                stage = "persist",
                code = ManagedErrorCode::DownloadFailed.as_str(),
                "downloaded payload failed image validation or metadata strip"
            );
            ManagedError::retryable(ManagedErrorCode::DownloadFailed)
        })?;
        Ok(PreparedGeneratedImage {
            clean_bytes,
            extension,
        })
    })
    .await
    .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?
}

pub(crate) async fn persist_prepared_generated_image(
    prepared: PreparedGeneratedImage,
    output_dir: PathBuf,
    public_model_id: String,
    job_id: String,
) -> Result<String, ManagedError> {
    tokio::task::spawn_blocking(move || {
        let filename = generate_image_filename(&public_model_id, prepared.extension);
        let output_path = output_dir.join(filename);
        write_file_atomic(&output_path, &prepared.clean_bytes).map_err(|_| {
            warn!(
                job_id = job_id.as_str(),
                stage = "persist",
                code = ManagedErrorCode::DownloadFailed.as_str(),
                "atomic write of generated image failed"
            );
            ManagedError::retryable(ManagedErrorCode::DownloadFailed)
        })?;

        info!(
            job_id = job_id.as_str(),
            stage = "persist",
            "generated image persisted"
        );
        Ok(output_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?
}

#[allow(dead_code)]
pub(crate) async fn download_and_persist_generated_image(
    route: &Route,
    image_source: &str,
    output_dir: PathBuf,
    public_model_id: &str,
    job_id: &str,
    timeout: Duration,
) -> Result<String, ManagedError> {
    let prepared = download_and_prepare_generated_image(route, image_source, job_id, timeout).await?;
    persist_prepared_generated_image(
        prepared,
        output_dir,
        public_model_id.to_string(),
        job_id.to_string(),
    )
    .await
}

fn save_generated_image_bytes(
    outputs_dir: &Path,
    bytes: &[u8],
    public_model_id: Option<&str>,
) -> Result<PathBuf, String> {
    let (clean_bytes, extension) = strip_image_metadata(bytes)?;
    let filename = generate_image_filename(public_model_id.unwrap_or("image"), extension);
    let output_path = outputs_dir.join(filename);
    write_file_atomic(&output_path, &clean_bytes)?;

    Ok(output_path)
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryboardImageMetadata {
    pub grid_rows: u32,
    pub grid_cols: u32,
    pub frame_notes: Vec<String>,
}

#[tauri::command]
pub async fn split_image(
    image_base64: String,
    rows: u32,
    cols: u32,
    line_thickness: Option<u32>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let safe_rows = rows.max(1);
        let safe_cols = cols.max(1);
        let requested_line = line_thickness.unwrap_or(0);

        info!(
            "Splitting image into {}x{}, line thickness={}",
            safe_rows, safe_cols, requested_line
        );

        let image_data = STANDARD
            .decode(&image_base64)
            .map_err(|e| format!("Failed to decode base64: {}", e))?;

        let img =
            image::load_from_memory(&image_data).map_err(|e| format!("Failed to load image: {}", e))?;

        let (width, height) = img.dimensions();
        let resolved_line = resolve_line_thickness(width, height, safe_rows, safe_cols, requested_line);
        let usable_width = width.saturating_sub((safe_cols.saturating_sub(1)).saturating_mul(resolved_line));
        let usable_height = height.saturating_sub((safe_rows.saturating_sub(1)).saturating_mul(resolved_line));

        if usable_width < safe_cols || usable_height < safe_rows {
            return Err("分割线过粗，无法完成切割".to_string());
        }

        let column_widths = split_sizes(usable_width, safe_cols);
        let row_heights = split_sizes(usable_height, safe_rows);

        let mut x_offsets = Vec::with_capacity(safe_cols as usize);
        let mut cursor_x = 0_u32;
        for col in 0..safe_cols {
            x_offsets.push(cursor_x);
            cursor_x = cursor_x.saturating_add(column_widths[col as usize]);
            if col < safe_cols - 1 {
                cursor_x = cursor_x.saturating_add(resolved_line);
            }
        }

        let mut y_offsets = Vec::with_capacity(safe_rows as usize);
        let mut cursor_y = 0_u32;
        for row in 0..safe_rows {
            y_offsets.push(cursor_y);
            cursor_y = cursor_y.saturating_add(row_heights[row as usize]);
            if row < safe_rows - 1 {
                cursor_y = cursor_y.saturating_add(resolved_line);
            }
        }

        let mut results = Vec::new();

        for row in 0..safe_rows {
            for col in 0..safe_cols {
                let x = x_offsets[col as usize];
                let y = y_offsets[row as usize];
                let width = column_widths[col as usize];
                let height = row_heights[row as usize];

                let cropped = img.crop_imm(x, y, width, height);

                let mut buffer = Cursor::new(Vec::new());
                let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buffer, 90);
                cropped
                    .write_with_encoder(encoder)
                    .map_err(|e| format!("Failed to encode cropped image: {}", e))?;

                let base64_data = STANDARD.encode(buffer.get_ref());
                results.push(format!("data:image/jpeg;base64,{}", base64_data));
            }
        }

        info!("Split into {} images", results.len());
        Ok(results)
    })
    .await
    .map_err(|error| format!("split_image task failed: {error}"))?
}

#[tauri::command]
pub async fn split_image_source(
    app: AppHandle,
    source: String,
    rows: u32,
    cols: u32,
    line_thickness: Option<u32>,
    project_id: Option<String>,
) -> Result<Vec<String>, String> {
    let started = Instant::now();
    let trimmed_source = source.trim();
    if trimmed_source.is_empty() {
        return Err("Image source is empty".to_string());
    }

    let safe_rows = rows.max(1);
    let safe_cols = cols.max(1);
    let requested_line = line_thickness.unwrap_or(0);

    info!(
        "Splitting source image into {}x{}, line thickness={}, project_id={:?}",
        safe_rows, safe_cols, requested_line, project_id
    );

    let (source_bytes, _source_ext) = resolve_source_bytes(trimmed_source).await?;
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let decode_done = Instant::now();
        let image = image::load_from_memory(&source_bytes)
            .map_err(|e| format!("Failed to decode source image: {}", e))?;

        let (width, height) = image.dimensions();
        let resolved_line = resolve_line_thickness(width, height, safe_rows, safe_cols, requested_line);
        let usable_width = width.saturating_sub((safe_cols.saturating_sub(1)).saturating_mul(resolved_line));
        let usable_height = height.saturating_sub((safe_rows.saturating_sub(1)).saturating_mul(resolved_line));

        if usable_width < safe_cols || usable_height < safe_rows {
            return Err("分割线过粗，无法完成切割".to_string());
        }

        let column_widths = split_sizes(usable_width, safe_cols);
        let row_heights = split_sizes(usable_height, safe_rows);

        let mut x_offsets = Vec::with_capacity(safe_cols as usize);
        let mut cursor_x = 0_u32;
        for col in 0..safe_cols {
            x_offsets.push(cursor_x);
            cursor_x = cursor_x.saturating_add(column_widths[col as usize]);
            if col < safe_cols - 1 {
                cursor_x = cursor_x.saturating_add(resolved_line);
            }
        }

        let mut y_offsets = Vec::with_capacity(safe_rows as usize);
        let mut cursor_y = 0_u32;
        for row in 0..safe_rows {
            y_offsets.push(cursor_y);
            cursor_y = cursor_y.saturating_add(row_heights[row as usize]);
            if row < safe_rows - 1 {
                cursor_y = cursor_y.saturating_add(resolved_line);
            }
        }

        let mut results = Vec::with_capacity((safe_rows * safe_cols) as usize);

        for row in 0..safe_rows {
            for col in 0..safe_cols {
                let x = x_offsets[col as usize];
                let y = y_offsets[row as usize];
                let width = column_widths[col as usize];
                let height = row_heights[row as usize];
                let cropped = image.crop_imm(x, y, width, height);

                let mut buffer = Cursor::new(Vec::new());
                let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buffer, 90);
                cropped
                    .write_with_encoder(encoder)
                    .map_err(|e| format!("Failed to encode split image: {}", e))?;

                let persisted = persist_image_bytes(&app, buffer.get_ref(), "jpg", project_id.as_deref())?;
                results.push(persisted);
            }
        }

        info!(
            "split_image_source done: {} frames, decode={}ms, total={}ms",
            results.len(),
            decode_done.duration_since(started).as_millis(),
            started.elapsed().as_millis()
        );

        Ok(results)
    })
    .await
    .map_err(|error| format!("split_image_source task failed: {error}"))?
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeStoryboardImagesPayload {
    pub frame_sources: Vec<String>,
    pub rows: u32,
    pub cols: u32,
    pub cell_gap: u32,
    pub outer_padding: u32,
    pub note_height: u32,
    pub font_size: u32,
    pub background_color: String,
    pub max_dimension: u32,
    pub show_frame_index: Option<bool>,
    pub show_frame_note: Option<bool>,
    pub note_placement: Option<String>,
    pub image_fit: Option<String>,
    pub frame_index_prefix: Option<String>,
    pub text_color: Option<String>,
    pub frame_notes: Option<Vec<String>>,
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeStoryboardImagesResult {
    pub image_path: String,
    pub canvas_width: u32,
    pub canvas_height: u32,
    pub cell_width: u32,
    pub cell_height: u32,
    pub gap: u32,
    pub padding: u32,
    pub note_height: u32,
    pub font_size: u32,
    pub text_overlay_applied: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareNodeImageResult {
    pub image_path: String,
    pub preview_image_path: String,
    pub reference_image_path: String,
    pub aspect_ratio: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateImagePreviewResult {
    pub preview_image_path: String,
    pub reference_image_path: String,
    pub aspect_ratio: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CropImageSourcePayload {
    pub source: String,
    pub aspect_ratio: Option<String>,
    pub crop_x: Option<f64>,
    pub crop_y: Option<f64>,
    pub crop_width: Option<f64>,
    pub crop_height: Option<f64>,
    pub project_id: Option<String>,
}

fn split_sizes(total: u32, segments: u32) -> Vec<u32> {
    let safe_segments = segments.max(1);
    let base = total / safe_segments;
    let remainder = total % safe_segments;

    (0..safe_segments)
        .map(|index| base + if index < remainder { 1 } else { 0 })
        .collect()
}

fn gcd_u32(a: u32, b: u32) -> u32 {
    let mut x = a.max(1);
    let mut y = b.max(1);

    while y != 0 {
        let temp = y;
        y = x % y;
        x = temp;
    }

    x.max(1)
}

fn reduce_aspect_ratio(width: u32, height: u32) -> String {
    let safe_width = width.max(1);
    let safe_height = height.max(1);
    let gcd = gcd_u32(safe_width, safe_height);
    format!("{}:{}", safe_width / gcd, safe_height / gcd)
}

fn parse_aspect_ratio(value: &str) -> Option<f64> {
    let trimmed = value.trim();
    if trimmed.eq_ignore_ascii_case("free") || trimmed.is_empty() {
        return None;
    }

    let (w, h) = trimmed.split_once(':')?;
    let width = w.trim().parse::<f64>().ok()?;
    let height = h.trim().parse::<f64>().ok()?;
    if width <= 0.0 || height <= 0.0 {
        return None;
    }

    Some(width / height)
}

fn resolve_line_thickness(
    image_width: u32,
    image_height: u32,
    rows: u32,
    cols: u32,
    line_thickness: u32,
) -> u32 {
    if line_thickness == 0 {
        return 0;
    }

    let max_by_width = if cols > 1 {
        image_width.saturating_sub(cols) / (cols - 1)
    } else {
        line_thickness
    };
    let max_by_height = if rows > 1 {
        image_height.saturating_sub(rows) / (rows - 1)
    } else {
        line_thickness
    };
    line_thickness.min(max_by_width.min(max_by_height))
}

fn parse_hex_color(color: &str) -> Rgba<u8> {
    let value = color.trim().trim_start_matches('#');
    let parse_pair = |start: usize| -> Option<u8> {
        u8::from_str_radix(value.get(start..start + 2)?, 16).ok()
    };

    match value.len() {
        6 => {
            let (Some(r), Some(g), Some(b)) = (parse_pair(0), parse_pair(2), parse_pair(4)) else {
                return Rgba([15, 17, 21, 255]);
            };
            Rgba([r, g, b, 255])
        }
        8 => {
            let (Some(r), Some(g), Some(b), Some(a)) = (
                parse_pair(0),
                parse_pair(2),
                parse_pair(4),
                parse_pair(6),
            ) else {
                return Rgba([15, 17, 21, 255]);
            };
            Rgba([r, g, b, a])
        }
        _ => Rgba([15, 17, 21, 255]),
    }
}

static OVERLAY_FONT: OnceLock<Option<FontArc>> = OnceLock::new();

fn load_overlay_font() -> Option<&'static FontArc> {
    OVERLAY_FONT
        .get_or_init(|| {
            #[cfg(target_os = "windows")]
            let candidate_paths = [
                // Prefer Microsoft YaHei for CJK readability.
                "C:\\Windows\\Fonts\\msyh.ttc",
                "C:\\Windows\\Fonts\\msyhbd.ttc",
                "C:\\Windows\\Fonts\\msyhl.ttc",
                "C:\\Windows\\Fonts\\simhei.ttf",
                // Fallback Latin fonts.
                "C:\\Windows\\Fonts\\segoeui.ttf",
                "C:\\Windows\\Fonts\\arial.ttf",
            ];

            #[cfg(target_os = "macos")]
            let candidate_paths = [
                // Prefer PingFang for CJK readability.
                "/System/Library/Fonts/PingFang.ttc",
                "/System/Library/Fonts/Hiragino Sans GB.ttc",
                "/System/Library/Fonts/STHeiti Medium.ttc",
                // Fallback.
                "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
                "/System/Library/Fonts/Supplemental/Arial.ttf",
            ];

            #[cfg(not(any(target_os = "windows", target_os = "macos")))]
            let candidate_paths = [
                "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
                "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
                "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
                "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            ];

            for path in candidate_paths {
                if let Ok(bytes) = std::fs::read(path) {
                    if let Ok(font) = FontArc::try_from_vec(bytes) {
                        info!("Loaded storyboard overlay font from {}", path);
                        return Some(font);
                    }
                }
            }

            info!("No suitable system font found for storyboard text overlay");
            None
        })
        .as_ref()
}

fn trim_text_to_width(font: &FontArc, scale: PxScale, text: &str, max_width: u32) -> String {
    let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let safe_text = normalized.trim();
    if safe_text.is_empty() {
        return String::new();
    }

    if text_size(scale, font, safe_text).0 <= max_width {
        return safe_text.to_string();
    }

    let mut content = safe_text.to_string();
    while content.chars().count() > 1 {
        content.pop();
        let with_ellipsis = format!("{}...", content);
        if text_size(scale, font, &with_ellipsis).0 <= max_width {
            return with_ellipsis;
        }
    }

    "...".to_string()
}

fn fill_rect(image: &mut RgbaImage, x: u32, y: u32, width: u32, height: u32, color: Rgba<u8>) {
    if width == 0 || height == 0 {
        return;
    }

    let max_x = (x.saturating_add(width)).min(image.width());
    let max_y = (y.saturating_add(height)).min(image.height());

    for yy in y..max_y {
        for xx in x..max_x {
            image.put_pixel(xx, yy, color);
        }
    }
}

fn blend_pixel(bottom: Rgba<u8>, top: Rgba<u8>) -> Rgba<u8> {
    let top_a = top[3] as u16;
    if top_a == 0 {
        return bottom;
    }
    if top_a == 255 {
        return top;
    }

    let bottom_a = bottom[3] as u16;
    let inv_top_a = 255_u16.saturating_sub(top_a);

    let out_a = top_a + (bottom_a * inv_top_a + 127) / 255;
    if out_a == 0 {
        return Rgba([0, 0, 0, 0]);
    }

    let blend_channel = |bottom_c: u8, top_c: u8| -> u8 {
        let bottom_premul = bottom_c as u32 * bottom_a as u32;
        let top_premul = top_c as u32 * top_a as u32;
        let out_premul = top_premul + ((bottom_premul * inv_top_a as u32 + 127) / 255);
        let out = (out_premul + (out_a as u32 / 2)) / out_a as u32;
        out.min(255) as u8
    };

    Rgba([
        blend_channel(bottom[0], top[0]),
        blend_channel(bottom[1], top[1]),
        blend_channel(bottom[2], top[2]),
        out_a as u8,
    ])
}

fn fill_rect_alpha_blend(
    image: &mut RgbaImage,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    color: Rgba<u8>,
) {
    if width == 0 || height == 0 {
        return;
    }

    let max_x = (x.saturating_add(width)).min(image.width());
    let max_y = (y.saturating_add(height)).min(image.height());

    for yy in y..max_y {
        for xx in x..max_x {
            let current = *image.get_pixel(xx, yy);
            image.put_pixel(xx, yy, blend_pixel(current, color));
        }
    }
}

fn stroke_right_edge(image: &mut RgbaImage, x: u32, y: u32, width: u32, height: u32, color: Rgba<u8>) {
    if width < 1 || height < 1 {
        return;
    }

    let x2 = x.saturating_add(width.saturating_sub(1));
    if x2 >= image.width() {
        return;
    }

    let max_y = y.saturating_add(height).min(image.height());
    for yy in y..max_y {
        if yy < image.height() {
            image.put_pixel(x2, yy, color);
        }
    }
}

fn stroke_bottom_edge(image: &mut RgbaImage, x: u32, y: u32, width: u32, height: u32, color: Rgba<u8>) {
    if width < 1 || height < 1 {
        return;
    }

    let y2 = y.saturating_add(height.saturating_sub(1));
    if y2 >= image.height() {
        return;
    }

    let max_x = x.saturating_add(width).min(image.width());
    for xx in x..max_x {
        if xx < image.width() {
            image.put_pixel(xx, y2, color);
        }
    }
}

fn resize_image_fast(source: &DynamicImage, target_width: u32, target_height: u32) -> Result<RgbaImage, String> {
    let source_rgba = source.to_rgba8();
    let source_width = source_rgba.width().max(1);
    let source_height = source_rgba.height().max(1);
    let source_pixels = source_rgba.into_raw();

    let source_image = FirImage::from_vec_u8(
        source_width,
        source_height,
        source_pixels,
        fir::PixelType::U8x4,
    )
    .map_err(|e| format!("Failed to create source image for fast resize: {}", e))?;
    let mut target_image =
        FirImage::new(target_width.max(1), target_height.max(1), fir::PixelType::U8x4);

    let mut resizer = fir::Resizer::new();
    let resize_options =
        fir::ResizeOptions::new().resize_alg(fir::ResizeAlg::Convolution(fir::FilterType::Bilinear));
    resizer
        .resize(&source_image, &mut target_image, Some(&resize_options))
        .map_err(|e| format!("Failed to run fast image resize: {}", e))?;

    RgbaImage::from_raw(target_width.max(1), target_height.max(1), target_image.into_vec())
        .ok_or_else(|| "Failed to build RGBA image from resized buffer".to_string())
}

async fn load_dynamic_image_from_source(source: &str) -> Result<DynamicImage, String> {
    let (bytes, _extension) = resolve_source_bytes(source).await?;
    tauri::async_runtime::spawn_blocking(move || {
        image::load_from_memory(&bytes).map_err(|e| format!("Failed to decode image source: {}", e))
    })
    .await
    .map_err(|error| format!("load_dynamic_image_from_source task failed: {error}"))?
}

fn clamp_f64(value: f64, min: f64, max: f64) -> f64 {
    value.max(min).min(max)
}

fn preview_derivative_policy(max_dimension: u32) -> ImageDerivativePolicy {
    let target_max_long_edge = max_dimension.max(1);
    ImageDerivativePolicy {
        source_max_bytes: PREVIEW_SOURCE_MAX_BYTES,
        source_max_long_edge: PREVIEW_SOURCE_MAX_LONG_EDGE,
        source_max_pixels: PREVIEW_SOURCE_MAX_PIXELS,
        target_max_long_edge,
        target_max_pixels: u64::from(target_max_long_edge) * u64::from(target_max_long_edge),
    }
}

fn reference_derivative_policy() -> ImageDerivativePolicy {
    ImageDerivativePolicy {
        source_max_bytes: REFERENCE_SOURCE_MAX_BYTES,
        source_max_long_edge: REFERENCE_SOURCE_MAX_LONG_EDGE,
        source_max_pixels: REFERENCE_SOURCE_MAX_PIXELS,
        target_max_long_edge: REFERENCE_SOURCE_MAX_LONG_EDGE,
        target_max_pixels: REFERENCE_SOURCE_MAX_PIXELS,
    }
}

fn bounded_image_dimensions(
    width: u32,
    height: u32,
    max_long_edge: u32,
    max_pixels: u64,
) -> (u32, u32) {
    let width = width.max(1);
    let height = height.max(1);
    let long_edge = width.max(height);
    let pixels = u64::from(width) * u64::from(height);
    if long_edge <= max_long_edge && pixels <= max_pixels {
        return (width, height);
    }

    let edge_scale = f64::from(max_long_edge.max(1)) / f64::from(long_edge);
    let pixel_scale = (max_pixels.max(1) as f64 / pixels as f64).sqrt();
    let scale = edge_scale.min(pixel_scale).min(1.0);
    let mut target_width = (f64::from(width) * scale).floor().max(1.0) as u32;
    let mut target_height = (f64::from(height) * scale).floor().max(1.0) as u32;
    if u64::from(target_width) * u64::from(target_height) > max_pixels {
        if target_width >= target_height {
            target_width = (max_pixels / u64::from(target_height)).max(1) as u32;
        } else {
            target_height = (max_pixels / u64::from(target_width)).max(1) as u32;
        }
    }
    (target_width, target_height)
}

fn encode_image_at_dimensions(
    source: &DynamicImage,
    dimensions: (u32, u32),
    format: ImageFormat,
    jpeg_quality: u8,
    fast_resize: bool,
) -> Result<Vec<u8>, String> {
    let resized = if source.dimensions() == dimensions {
        None
    } else if fast_resize {
        Some(DynamicImage::ImageRgba8(
            resize_image_fast(source, dimensions.0, dimensions.1).unwrap_or_else(|_| {
                source
                    .resize_exact(
                        dimensions.0,
                        dimensions.1,
                        image::imageops::FilterType::Triangle,
                    )
                    .to_rgba8()
            }),
        ))
    } else {
        Some(source.resize_exact(
            dimensions.0,
            dimensions.1,
            image::imageops::FilterType::Lanczos3,
        ))
    };
    let output_image = resized.as_ref().unwrap_or(source);
    let mut output = Cursor::new(Vec::new());
    if format == ImageFormat::Jpeg {
        let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(
            &mut output,
            jpeg_quality,
        );
        output_image
            .write_with_encoder(encoder)
            .map_err(|error| format!("Failed to encode JPEG derivative: {}", error))?;
    } else {
        output_image
            .write_to(&mut output, format)
            .map_err(|error| format!("Failed to encode image derivative: {}", error))?;
    }
    Ok(output.into_inner())
}

fn create_reference_derivative_bytes(
    source: &DynamicImage,
    source_bytes: usize,
) -> Result<Option<(Vec<u8>, &'static str)>, String> {
    create_reference_derivative_bytes_with_policy(
        source,
        source_bytes,
        reference_derivative_policy(),
    )
}

fn create_reference_derivative_bytes_with_policy(
    source: &DynamicImage,
    source_bytes: usize,
    policy: ImageDerivativePolicy,
) -> Result<Option<(Vec<u8>, &'static str)>, String> {
    let (width, height) = source.dimensions();
    if !policy.should_transform(source_bytes, width, height) {
        return Ok(None);
    }

    let format = if source.color().has_alpha() {
        ImageFormat::Png
    } else {
        ImageFormat::Jpeg
    };
    let extension = if format == ImageFormat::Png { "png" } else { "jpg" };
    let mut dimensions = policy.target_dimensions(width, height);
    let mut bytes = encode_image_at_dimensions(
        source,
        dimensions,
        format,
        REFERENCE_JPEG_QUALITY,
        false,
    )?;

    if format == ImageFormat::Jpeg && bytes.len() > policy.source_max_bytes {
        bytes = encode_image_at_dimensions(source, dimensions, format, 90, false)?;
    }

    for _ in 0..3 {
        if bytes.len() <= policy.source_max_bytes || dimensions == (1, 1) {
            break;
        }
        let scale = ((policy.source_max_bytes as f64 / bytes.len() as f64).sqrt() * 0.96)
            .clamp(0.1, 0.95);
        let next_dimensions = (
            (f64::from(dimensions.0) * scale).floor().max(1.0) as u32,
            (f64::from(dimensions.1) * scale).floor().max(1.0) as u32,
        );
        if next_dimensions == dimensions {
            break;
        }
        dimensions = next_dimensions;
        bytes = encode_image_at_dimensions(source, dimensions, format, 90, false)?;
    }

    if bytes.len() > policy.source_max_bytes {
        return Err(format!(
            "Failed to reduce reference derivative below {} bytes",
            policy.source_max_bytes
        ));
    }

    image::load_from_memory_with_format(&bytes, format)
        .map_err(|error| format!("Failed to validate reference derivative: {}", error))?;
    Ok(Some((bytes, extension)))
}

fn prepare_node_image_from_bytes(
    app: &AppHandle,
    bytes: &[u8],
    extension: &str,
    safe_max_dimension: u32,
    trace_tag: &str,
    project_id: Option<&str>,
) -> Result<PrepareNodeImageResult, String> {
    let started = Instant::now();
    let probe_started = Instant::now();
    let (raw_width, raw_height) = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("Failed to guess image format: {}", e))?
        .into_dimensions()
        .map_err(|e| format!("Failed to parse image dimensions: {}", e))?;
    let probe_elapsed = probe_started.elapsed().as_millis();
    let width = raw_width.max(1);
    let height = raw_height.max(1);

    let persist_started = Instant::now();
    // Decode and re-encode as JPEG for uniform format
    let image = image::load_from_memory(bytes)
        .map_err(|e| format!("Failed to decode image: {}", e))?;
    let mut jpeg_buffer = Cursor::new(Vec::new());
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg_buffer, 90);
    image
        .write_with_encoder(encoder)
        .map_err(|e| format!("Failed to encode JPEG: {}", e))?;
    let persisted_image_bytes = jpeg_buffer.into_inner();
    let image_path = persist_image_bytes(app, &persisted_image_bytes, "jpg", project_id)?;
    let persist_elapsed = persist_started.elapsed().as_millis();
    let resize_started = Instant::now();
    let preview_policy = preview_derivative_policy(safe_max_dimension);
    let preview_image_path = if preview_policy.should_transform(
        persisted_image_bytes.len(),
        width,
        height,
    ) {
        let preview_bytes = encode_image_at_dimensions(
            &image,
            preview_policy.target_dimensions(width, height),
            ImageFormat::Jpeg,
            90,
            true,
        )?;
        persist_image_bytes(app, &preview_bytes, "jpg", project_id)?
    } else {
        image_path.clone()
    };

    let reference_image_path = match create_reference_derivative_bytes(
        &image,
        persisted_image_bytes.len(),
    )? {
        Some((reference_bytes, reference_extension)) => {
            persist_image_bytes(app, &reference_bytes, reference_extension, project_id)?
        }
        None => image_path.clone(),
    };
    let resize_elapsed = resize_started.elapsed().as_millis();

    info!(
        "prepare_node_image done [{}]: bytes={}, ext={}, size={}x{}, max_preview={}, probe={}ms, persist_original={}ms, derivatives={}ms, preview_derived={}, reference_derived={}, total={}ms",
        trace_tag,
        bytes.len(),
        extension,
        width,
        height,
        safe_max_dimension,
        probe_elapsed,
        persist_elapsed,
        resize_elapsed,
        preview_image_path != image_path,
        reference_image_path != image_path,
        started.elapsed().as_millis()
    );

    Ok(PrepareNodeImageResult {
        image_path,
        preview_image_path,
        reference_image_path,
        aspect_ratio: reduce_aspect_ratio(width, height),
    })
}

#[tauri::command]
pub async fn prepare_node_image_source(
    app: AppHandle,
    source: String,
    max_preview_dimension: Option<u32>,
    project_id: Option<String>,
) -> Result<PrepareNodeImageResult, String> {
    let started = Instant::now();
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err("Image source is empty".to_string());
    }

    let safe_max_dimension = max_preview_dimension
        .unwrap_or(DEFAULT_NODE_PREVIEW_MAX_DIMENSION)
        .clamp(64, 4096);
    let resolve_started = Instant::now();
    let (bytes, extension) = resolve_source_bytes(trimmed).await?;
    let resolve_elapsed = resolve_started.elapsed().as_millis();
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = prepare_node_image_from_bytes(
            &app,
            &bytes,
            &extension,
            safe_max_dimension,
            "source",
            project_id.as_deref(),
        )?;
        info!(
            "prepare_node_image_source resolved: bytes={}, ext={}, resolve_source={}ms, total={}ms",
            bytes.len(),
            extension,
            resolve_elapsed,
            started.elapsed().as_millis()
        );
        Ok(result)
    })
    .await
    .map_err(|error| format!("prepare_node_image_source task failed: {error}"))?
}

#[tauri::command]
pub async fn prepare_node_image_binary(
    app: AppHandle,
    bytes: Vec<u8>,
    extension: Option<String>,
    max_preview_dimension: Option<u32>,
    project_id: Option<String>,
) -> Result<PrepareNodeImageResult, String> {
    let started = Instant::now();
    if bytes.is_empty() {
        return Err("Image bytes are empty".to_string());
    }

    let safe_max_dimension = max_preview_dimension
        .unwrap_or(DEFAULT_NODE_PREVIEW_MAX_DIMENSION)
        .clamp(64, 4096);
    let resolved_extension = extension
        .as_deref()
        .map(normalize_extension)
        .unwrap_or_else(|| "jpg".to_string());

    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = prepare_node_image_from_bytes(
            &app,
            &bytes,
            &resolved_extension,
            safe_max_dimension,
            "binary",
            project_id.as_deref(),
        )?;
        info!(
            "prepare_node_image_binary resolved: bytes={}, ext={}, total={}ms",
            bytes.len(),
            resolved_extension,
            started.elapsed().as_millis()
        );
        Ok(result)
    })
    .await
    .map_err(|error| format!("prepare_node_image_binary task failed: {error}"))?
}

#[tauri::command]
pub async fn create_image_preview(
    app: AppHandle,
    source: String,
    max_preview_dimension: Option<u32>,
    project_id: Option<String>,
) -> Result<CreateImagePreviewResult, String> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err("Image source is empty".to_string());
    }

    let safe_max_dimension = max_preview_dimension
        .unwrap_or(DEFAULT_NODE_PREVIEW_MAX_DIMENSION)
        .clamp(64, 4096);
    let (bytes, _extension) = resolve_source_bytes(trimmed).await?;
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = source.trim();
        let reader = ImageReader::new(Cursor::new(&bytes))
            .with_guessed_format()
            .map_err(|e| format!("Failed to guess image format: {}", e))?;
        let (raw_width, raw_height) = reader
            .into_dimensions()
            .map_err(|e| format!("Failed to parse image dimensions: {}", e))?;
        let width = raw_width.max(1);
        let height = raw_height.max(1);
        let aspect_ratio = reduce_aspect_ratio(width, height);
        let preview_policy = preview_derivative_policy(safe_max_dimension);
        let reference_policy = reference_derivative_policy();
        let needs_preview = preview_policy.should_transform(bytes.len(), width, height);
        let needs_reference = reference_policy.should_transform(bytes.len(), width, height);

        if !needs_preview && !needs_reference {
            return Ok(CreateImagePreviewResult {
                preview_image_path: trimmed.to_string(),
                reference_image_path: trimmed.to_string(),
                aspect_ratio,
            });
        }

        let image = image::load_from_memory(&bytes)
            .map_err(|e| format!("Failed to decode image: {}", e))?;
        let preview_image_path = if needs_preview {
            let preview_bytes = encode_image_at_dimensions(
                &image,
                preview_policy.target_dimensions(width, height),
                ImageFormat::Jpeg,
                90,
                true,
            )?;
            persist_image_bytes(&app, &preview_bytes, "jpg", project_id.as_deref())?
        } else {
            trimmed.to_string()
        };
        let reference_image_path = if needs_reference {
            let (reference_bytes, reference_extension) = create_reference_derivative_bytes(
                &image,
                bytes.len(),
            )?
            .ok_or_else(|| "Reference derivative was required but not created".to_string())?;
            persist_image_bytes(
                &app,
                &reference_bytes,
                reference_extension,
                project_id.as_deref(),
            )?
        } else {
            trimmed.to_string()
        };

        Ok(CreateImagePreviewResult {
            preview_image_path,
            reference_image_path,
            aspect_ratio,
        })
    })
    .await
    .map_err(|error| format!("create_image_preview task failed: {error}"))?
}

#[tauri::command]
pub async fn crop_image_source(
    app: AppHandle,
    payload: CropImageSourcePayload,
) -> Result<String, String> {
    let trimmed = payload.source.trim();
    if trimmed.is_empty() {
        return Err("Image source is empty".to_string());
    }

    let source_image = load_dynamic_image_from_source(trimmed).await?;
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let source_width = source_image.width() as f64;
        let source_height = source_image.height() as f64;

        let crop_x = payload.crop_x.unwrap_or(f64::NAN);
        let crop_y = payload.crop_y.unwrap_or(f64::NAN);
        let crop_width_option = payload.crop_width.unwrap_or(f64::NAN);
        let crop_height_option = payload.crop_height.unwrap_or(f64::NAN);
        let has_manual_crop = crop_x.is_finite()
            && crop_y.is_finite()
            && crop_width_option.is_finite()
            && crop_height_option.is_finite()
            && crop_width_option > 0.0
            && crop_height_option > 0.0;

        let aspect_ratio = payload
            .aspect_ratio
            .as_deref()
            .unwrap_or("1:1")
            .trim()
            .to_string();
        let target_ratio = parse_aspect_ratio(&aspect_ratio);

        let (offset_x, offset_y, crop_width, crop_height) = if has_manual_crop {
            let safe_x = clamp_f64(crop_x.floor(), 0.0, (source_width - 1.0).max(0.0));
            let safe_y = clamp_f64(crop_y.floor(), 0.0, (source_height - 1.0).max(0.0));
            let safe_width = clamp_f64(crop_width_option.floor(), 1.0, source_width - safe_x);
            let safe_height = clamp_f64(crop_height_option.floor(), 1.0, source_height - safe_y);
            (safe_x, safe_y, safe_width, safe_height)
        } else if aspect_ratio.eq_ignore_ascii_case("free") {
            (0.0, 0.0, source_width, source_height)
        } else if let Some(ratio) = target_ratio {
            let source_ratio = source_width / source_height;
            if source_ratio > ratio {
                let width = source_height * ratio;
                ((source_width - width) / 2.0, 0.0, width, source_height)
            } else {
                let height = source_width / ratio;
                (0.0, (source_height - height) / 2.0, source_width, height)
            }
        } else {
            (0.0, 0.0, source_width, source_height)
        };

        let final_x = offset_x.floor().max(0.0) as u32;
        let final_y = offset_y.floor().max(0.0) as u32;
        let max_crop_width = source_image.width().saturating_sub(final_x).max(1);
        let max_crop_height = source_image.height().saturating_sub(final_y).max(1);
        let final_width = (crop_width.floor().max(1.0) as u32).min(max_crop_width);
        let final_height = (crop_height.floor().max(1.0) as u32).min(max_crop_height);

        let cropped = source_image.crop_imm(final_x, final_y, final_width, final_height);
        let mut buffer = Cursor::new(Vec::new());
        let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buffer, 90);
        cropped
            .write_with_encoder(encoder)
            .map_err(|e| format!("Failed to encode cropped image: {}", e))?;

        persist_image_bytes(&app, buffer.get_ref(), "jpg", payload.project_id.as_deref())
    })
    .await
    .map_err(|error| format!("crop_image_source task failed: {error}"))?
}

#[tauri::command]
pub async fn merge_storyboard_images(
    app: AppHandle,
    payload: MergeStoryboardImagesPayload,
) -> Result<MergeStoryboardImagesResult, String> {
    let started = Instant::now();
    let rows = payload.rows.max(1);
    let cols = payload.cols.max(1);
    let total_cells = rows.saturating_mul(cols) as usize;

    let mut frames: Vec<Option<DynamicImage>> = Vec::with_capacity(total_cells);
    let mut reference_size: Option<(u32, u32)> = None;

    for index in 0..total_cells {
        let source = payload
            .frame_sources
            .get(index)
            .map(|value| value.trim())
            .unwrap_or("");

        if source.is_empty() {
            frames.push(None);
            continue;
        }

        match load_dynamic_image_from_source(source).await {
            Ok(image) => {
                if reference_size.is_none() {
                    reference_size = Some((image.width().max(1), image.height().max(1)));
                }
                frames.push(Some(image));
            }
            Err(_) => {
                frames.push(None);
            }
        }
    }
    let load_done = Instant::now();

    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (source_cell_width, source_cell_height) =
            reference_size.ok_or_else(|| "没有可导出的图片".to_string())?;

        let raw_gap = payload.cell_gap.min(240);
        let raw_padding = payload.outer_padding.min(360);
        let raw_note_height = payload.note_height.min(360);
        let raw_font_size = payload.font_size.clamp(10, 240);
        let max_dimension = payload.max_dimension.clamp(1024, 8192);
        let show_frame_index = payload.show_frame_index.unwrap_or(false);
        let show_frame_note = payload.show_frame_note.unwrap_or(false);
        let note_placement = payload
            .note_placement
            .as_deref()
            .unwrap_or("overlay")
            .to_ascii_lowercase();
        let image_fit = payload
            .image_fit
            .as_deref()
            .unwrap_or("cover")
            .to_ascii_lowercase();
        let use_cover_fit = image_fit != "contain";
        let frame_index_prefix = payload
            .frame_index_prefix
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or("S")
            .to_string();
        let text_color = parse_hex_color(payload.text_color.as_deref().unwrap_or("#f8fafc"));
        let frame_notes = payload.frame_notes.unwrap_or_default();
        let overlay_requested = show_frame_index || show_frame_note;

        let raw_output_width = raw_padding as u64 * 2
            + cols as u64 * source_cell_width as u64
            + cols.saturating_sub(1) as u64 * raw_gap as u64;
        let raw_output_height = raw_padding as u64 * 2
            + rows as u64 * (source_cell_height as u64 + raw_note_height as u64)
            + rows.saturating_sub(1) as u64 * raw_gap as u64;

        let longest_side = raw_output_width.max(raw_output_height).max(1) as f64;
        let scale = (max_dimension as f64 / longest_side).min(1.0);

        let cell_width = ((source_cell_width as f64) * scale).round().max(8.0) as u32;
        let cell_height = ((source_cell_height as f64) * scale).round().max(8.0) as u32;
        let gap = ((raw_gap as f64) * scale).round().max(0.0) as u32;
        let padding = ((raw_padding as f64) * scale).round().max(0.0) as u32;
        let note_height = ((raw_note_height as f64) * scale).round().max(0.0) as u32;
        let font_size = ((raw_font_size as f64) * scale).round().max(9.0) as u32;

        let output_width = padding.saturating_mul(2)
            + cols.saturating_mul(cell_width)
            + cols.saturating_sub(1).saturating_mul(gap);
        let output_height = padding.saturating_mul(2)
            + rows.saturating_mul(cell_height.saturating_add(note_height))
            + rows.saturating_sub(1).saturating_mul(gap);

        let mut canvas = RgbaImage::from_pixel(
            output_width.max(1),
            output_height.max(1),
            parse_hex_color(&payload.background_color),
        );
        let placeholder = Rgba([0, 0, 0, 90]);
        let border = Rgba([255, 255, 255, 56]);
        let overlay_font = if overlay_requested { load_overlay_font() } else { None };
        let overlay_scale = PxScale::from(font_size.max(9) as f32);
        let text_overlay_applied = !overlay_requested || overlay_font.is_some();

        for index in 0..total_cells {
            let row = (index as u32) / cols;
            let col = (index as u32) % cols;
            let x = padding + col.saturating_mul(cell_width.saturating_add(gap));
            let y = padding + row.saturating_mul(cell_height.saturating_add(note_height).saturating_add(gap));

            fill_rect(&mut canvas, x, y, cell_width, cell_height, placeholder);

            if let Some(frame) = frames.get(index).and_then(|item| item.as_ref()) {
                let src_w = frame.width().max(1) as f64;
                let src_h = frame.height().max(1) as f64;
                let ratio = if use_cover_fit {
                    ((cell_width as f64) / src_w).max((cell_height as f64) / src_h)
                } else {
                    ((cell_width as f64) / src_w).min((cell_height as f64) / src_h)
                };
                let draw_w = (src_w * ratio).round().max(1.0) as u32;
                let draw_h = (src_h * ratio).round().max(1.0) as u32;

                let mut cell_canvas = RgbaImage::from_pixel(cell_width.max(1), cell_height.max(1), placeholder);
                let draw_x = (cell_width as i64 - draw_w as i64) / 2;
                let draw_y = (cell_height as i64 - draw_h as i64) / 2;

                if draw_w == frame.width() && draw_h == frame.height() {
                    image::imageops::overlay(&mut cell_canvas, &frame.to_rgba8(), draw_x, draw_y);
                } else if let Ok(resized_rgba) = resize_image_fast(frame, draw_w, draw_h) {
                    image::imageops::overlay(&mut cell_canvas, &resized_rgba, draw_x, draw_y);
                } else {
                    // Fallback path keeps behavior correct if SIMD resize fails for unexpected input.
                    let resized = frame.resize(draw_w, draw_h, image::imageops::FilterType::Triangle);
                    image::imageops::overlay(&mut cell_canvas, &resized.to_rgba8(), draw_x, draw_y);
                }

                image::imageops::overlay(&mut canvas, &cell_canvas, x as i64, y as i64);
            }

            // Keep only internal split lines; do not draw an outer frame around the whole storyboard.
            if col < cols.saturating_sub(1) {
                stroke_right_edge(&mut canvas, x, y, cell_width, cell_height, border);
            }
            if row < rows.saturating_sub(1) {
                stroke_bottom_edge(&mut canvas, x, y, cell_width, cell_height, border);
            }

            if let Some(font) = overlay_font {
                if show_frame_index {
                    let label = format!("{}{}", frame_index_prefix, index + 1);
                    let (label_w, label_h) = text_size(overlay_scale, font, &label);
                    let badge_padding_x = (font_size as f32 * 0.35).round().max(6.0) as u32;
                    let badge_height = (font_size as f32 * 1.15).round().max(18.0) as u32;
                    let badge_width = label_w.saturating_add(badge_padding_x.saturating_mul(2));
                    let badge_x = x.saturating_add(6);
                    let badge_y = y.saturating_add(6);

                    fill_rect_alpha_blend(
                        &mut canvas,
                        badge_x,
                        badge_y,
                        badge_width,
                        badge_height,
                        Rgba([0, 0, 0, 166]),
                    );

                    let text_x = badge_x.saturating_add(badge_padding_x) as i32;
                    let text_y = badge_y
                        .saturating_add(badge_height.saturating_sub(label_h) / 2)
                        .max(0) as i32;
                    draw_text_mut(&mut canvas, text_color, text_x, text_y, overlay_scale, font, &label);
                }

                if show_frame_note {
                    let note_raw = frame_notes
                        .get(index)
                        .map(|value| value.trim())
                        .unwrap_or("");
                    if !note_raw.is_empty() {
                        let note = trim_text_to_width(font, overlay_scale, note_raw, cell_width.saturating_sub(14));
                        if !note.is_empty() {
                            let (note_w, note_h) = text_size(overlay_scale, font, &note);
                            if note_placement == "bottom" && note_height > 0 {
                                let note_x = x.saturating_add(4) as i32;
                                let note_y = y
                                    .saturating_add(cell_height)
                                    .saturating_add(note_height.saturating_sub(note_h) / 2)
                                    .max(0) as i32;
                                let _ = note_w;
                                draw_text_mut(&mut canvas, text_color, note_x, note_y, overlay_scale, font, &note);
                            } else {
                                let overlay_height = (font_size as f32 * 1.35).round().max(18.0) as u32;
                                let overlay_y = y
                                    .saturating_add(cell_height)
                                    .saturating_sub(overlay_height);
                                fill_rect_alpha_blend(
                                    &mut canvas,
                                    x,
                                    overlay_y,
                                    cell_width,
                                    overlay_height,
                                    Rgba([0, 0, 0, 153]),
                                );
                                let note_x = x.saturating_add(7) as i32;
                                let note_y = overlay_y
                                    .saturating_add(overlay_height.saturating_sub(note_h) / 2)
                                    .max(0) as i32;
                                draw_text_mut(&mut canvas, text_color, note_x, note_y, overlay_scale, font, &note);
                            }
                        }
                    }
                }
            }
        }

        let mut buffer = Cursor::new(Vec::new());
        let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buffer, 90);
        DynamicImage::ImageRgba8(canvas)
            .write_with_encoder(encoder)
            .map_err(|e| format!("Failed to encode merged storyboard image: {}", e))?;

        let image_path = persist_image_bytes(&app, buffer.get_ref(), "jpg", payload.project_id.as_deref())?;
        info!(
            "merge_storyboard_images done: {} cells, load={}ms, total={}ms, text_overlay_applied={}",
            total_cells,
            load_done.duration_since(started).as_millis(),
            started.elapsed().as_millis(),
            text_overlay_applied
        );

        Ok(MergeStoryboardImagesResult {
            image_path,
            canvas_width: output_width.max(1),
            canvas_height: output_height.max(1),
            cell_width,
            cell_height,
            gap,
            padding,
            note_height,
            font_size,
            text_overlay_applied,
        })
    })
    .await
    .map_err(|error| format!("merge_storyboard_images task failed: {error}"))?
}

/// Resolve a directory path under {appDataDir}/projects/{project_id}/{subdir}.
/// subdir examples: "uploads", "outputs/images", "outputs/videos"
fn resolve_project_dir(app: &AppHandle, project_id: &str, subdir: &str) -> Result<PathBuf, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {}", e))?;

    let dir = app_data_dir
        .join("projects")
        .join(project_id)
        .join(subdir);
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create directory {}: {}", dir.display(), e))?;

    Ok(dir)
}

fn persist_image_bytes(app: &AppHandle, bytes: &[u8], extension: &str, project_id: Option<&str>) -> Result<String, String> {
    let dir = if let Some(pid) = project_id {
        resolve_project_dir(app, pid, "uploads")?
    } else {
        let app_data_dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("Failed to resolve app data dir: {}", e))?;
        let dir = app_data_dir.join("images");
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("Failed to create images dir: {}", e))?;
        dir
    };
    // 使用时间戳+进程ID+原子计数器确保唯一性，避免哈希碰撞导致文件被覆盖
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos() as u64;
    let process_id = std::process::id() as u64;
    let counter = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let filename = format!("img_{}_{}_{}.{}", timestamp, process_id, counter, normalize_extension(extension));
    let output_path = dir.join(&filename);

    std::fs::write(&output_path, bytes)
        .map_err(|e| format!("Failed to persist generated image: {}", e))?;

    Ok(output_path.to_string_lossy().to_string())
}

fn normalize_extension(raw_ext: &str) -> String {
    let ext = raw_ext.trim().trim_start_matches('.').to_ascii_lowercase();
    if ext.is_empty() {
        return "jpg".to_string();
    }

    if ext == "jpeg" {
        return "jpg".to_string();
    }

    ext
}

fn extension_from_mime(mime: &str) -> String {
    let normalized = mime.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "image/png" => "png".to_string(),
        "image/jpeg" => "jpg".to_string(),
        "image/jpg" => "jpg".to_string(),
        "image/webp" => "webp".to_string(),
        "image/gif" => "gif".to_string(),
        "image/bmp" => "bmp".to_string(),
        "image/avif" => "avif".to_string(),
        _ => "png".to_string(),
    }
}

fn extension_from_path_like(value: &str) -> Option<String> {
    let cleaned = value
        .split('#')
        .next()
        .unwrap_or(value)
        .split('?')
        .next()
        .unwrap_or(value);
    let ext = Path::new(cleaned)
        .extension()
        .and_then(|item| item.to_str())
        .map(normalize_extension)?;

    Some(ext)
}

pub(crate) fn decode_file_url_path(value: &str) -> String {
    let raw = value.trim_start_matches("file://");
    let decoded = urlencoding::decode(raw)
        .map(|result| result.into_owned())
        .unwrap_or_else(|_| raw.to_string());

    if cfg!(target_os = "windows")
        && decoded.starts_with('/')
        && decoded.len() > 2
        && decoded.as_bytes().get(2) == Some(&b':')
    {
        decoded[1..].to_string()
    } else {
        decoded
    }
}

pub(crate) fn decode_asset_url_path(value: &str) -> Result<PathBuf, String> {
    let path_part = value
        .strip_prefix("asset://localhost/")
        .or_else(|| value.strip_prefix("asset:///"))
        .ok_or_else(|| format!("Invalid asset URL format: {}", value))?;
    let decoded = urlencoding::decode(path_part)
        .map_err(|e| format!("URL decode failed: {}", e))?;
    let path = if cfg!(target_os = "windows") {
        decoded.trim_start_matches('/').to_string()
    } else if decoded.starts_with('/') {
        decoded.into_owned()
    } else {
        format!("/{}", decoded)
    };

    Ok(PathBuf::from(path))
}

fn parse_data_url(source: &str) -> Result<(Vec<u8>, String), String> {
    let (meta, payload) = source
        .split_once(',')
        .ok_or_else(|| "Invalid data URL format".to_string())?;

    if !meta.starts_with("data:") || !meta.ends_with(";base64") {
        return Err("Only base64 data URL is supported".to_string());
    }

    let mime = meta
        .strip_prefix("data:")
        .and_then(|v| v.strip_suffix(";base64"))
        .unwrap_or("image/png");

    let bytes = STANDARD
        .decode(payload)
        .map_err(|e| format!("Failed to decode data URL: {}", e))?;

    Ok((bytes, extension_from_mime(mime)))
}

fn read_storyboard_metadata_from_png_bytes(bytes: &[u8]) -> Result<Option<StoryboardImageMetadata>, String> {
    let decoder = Decoder::new(Cursor::new(bytes));
    let reader = decoder
        .read_info()
        .map_err(|e| format!("Failed to decode PNG metadata: {}", e))?;
    let info = reader.info();

    for text_chunk in &info.uncompressed_latin1_text {
        if text_chunk.keyword == STORYBOARD_METADATA_PNG_TEXT_KEY {
            let parsed = serde_json::from_str::<StoryboardImageMetadata>(&text_chunk.text)
                .map_err(|e| format!("Invalid storyboard metadata JSON: {}", e))?;
            return Ok(Some(parsed));
        }
    }

    for text_chunk in &info.utf8_text {
        if text_chunk.keyword == STORYBOARD_METADATA_PNG_TEXT_KEY {
            let text = text_chunk
                .get_text()
                .map_err(|e| format!("Failed to decode iTXt metadata text: {}", e))?;
            let parsed = serde_json::from_str::<StoryboardImageMetadata>(&text)
                .map_err(|e| format!("Invalid storyboard metadata JSON: {}", e))?;
            return Ok(Some(parsed));
        }
    }

    for text_chunk in &info.compressed_latin1_text {
        if text_chunk.keyword == STORYBOARD_METADATA_PNG_TEXT_KEY {
            let text = text_chunk
                .get_text()
                .map_err(|e| format!("Failed to decode zTXt metadata text: {}", e))?;
            let parsed = serde_json::from_str::<StoryboardImageMetadata>(&text)
                .map_err(|e| format!("Invalid storyboard metadata JSON: {}", e))?;
            return Ok(Some(parsed));
        }
    }

    Ok(None)
}

fn encode_png_with_storyboard_metadata(
    image: &DynamicImage,
    metadata: &StoryboardImageMetadata,
) -> Result<Vec<u8>, String> {
    let metadata_json = serde_json::to_string(metadata)
        .map_err(|e| format!("Failed to serialize storyboard metadata: {}", e))?;
    let rgba = image.to_rgba8();
    let width = rgba.width().max(1);
    let height = rgba.height().max(1);
    let mut output = Vec::new();

    {
        let mut encoder = Encoder::new(&mut output, width, height);
        encoder.set_color(ColorType::Rgba);
        encoder.set_depth(BitDepth::Eight);
        encoder
            .add_itxt_chunk(
                STORYBOARD_METADATA_PNG_TEXT_KEY.to_string(),
                metadata_json,
            )
            .map_err(|e| format!("Failed to attach storyboard metadata into PNG: {}", e))?;
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("Failed to write PNG header: {}", e))?;
        writer
            .write_image_data(rgba.as_raw())
            .map_err(|e| format!("Failed to encode PNG pixels: {}", e))?;
    }

    Ok(output)
}

async fn resolve_source_bytes(source: &str) -> Result<(Vec<u8>, String), String> {
    if source.starts_with("http://") || source.starts_with("https://") {
        let response = reqwest::get(source)
            .await
            .map_err(|e| format!("Failed to download remote image: {}", e))?;

        if !response.status().is_success() {
            return Err(format!(
                "Remote image request failed with status {}",
                response.status()
            ));
        }

        let mime_ext = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(extension_from_mime);

        let bytes = response
            .bytes()
            .await
            .map_err(|e| format!("Failed to read remote image body: {}", e))?
            .to_vec();

        let ext = mime_ext
            .or_else(|| extension_from_path_like(source))
            .unwrap_or_else(|| "png".to_string());

        return Ok((bytes, ext));
    }

    let source = source.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        if source.starts_with("data:") {
            return parse_data_url(&source);
        }

        if source.starts_with("file://") {
            let file_path = decode_file_url_path(&source);
            let local_path = PathBuf::from(file_path);
            let bytes = std::fs::read(&local_path)
                .map_err(|e| format!("Failed to read file:// image source: {}", e))?;
            let ext = local_path
                .extension()
                .and_then(|item| item.to_str())
                .map(normalize_extension)
                .unwrap_or_else(|| "png".to_string());
            return Ok((bytes, ext));
        }

        // Handle asset:// protocol (used by Tauri for app resources)
        if source.starts_with("asset://") {
            let path_part = source
                .strip_prefix("asset://localhost/")
                .or_else(|| source.strip_prefix("asset:///"))
                .ok_or_else(|| format!("Invalid asset URL format: {}", source))?;
            let decoded = urlencoding::decode(path_part)
                .map_err(|e| format!("URL decode failed: {}", e))?;
            let file_path = decoded.trim_start_matches('/');
            let local_path = PathBuf::from(&file_path);
            let bytes = std::fs::read(&local_path)
                .or_else(|_| {
                    std::fs::canonicalize(&file_path).and_then(|c| {
                        let canonical_str = c.to_string_lossy();
                        let clean = canonical_str.strip_prefix("\\\\?\\").unwrap_or(&canonical_str);
                        std::fs::read(clean)
                    })
                })
                .map_err(|e| format!("Failed to read asset source {}: {}", file_path, e))?;
            let ext = local_path
                .extension()
                .and_then(|item| item.to_str())
                .map(normalize_extension)
                .unwrap_or_else(|| "png".to_string());
            return Ok((bytes, ext));
        }

        let local_path = PathBuf::from(source);
        let bytes = std::fs::read(&local_path)
            .map_err(|e| format!("Failed to read local image source: {}", e))?;
        let ext = local_path
            .extension()
            .and_then(|item| item.to_str())
            .map(normalize_extension)
            .unwrap_or_else(|| "png".to_string());

        Ok((bytes, ext))
    })
    .await
    .map_err(|error| format!("Image source task failed: {error}"))?
}

#[tauri::command]
pub async fn read_storyboard_image_metadata(
    source: String,
) -> Result<Option<StoryboardImageMetadata>, String> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err("Image source is empty".to_string());
    }

    let (bytes, extension) = resolve_source_bytes(trimmed).await?;
    if extension != "png" {
        return Ok(None);
    }

    tauri::async_runtime::spawn_blocking(move || {
        read_storyboard_metadata_from_png_bytes(&bytes)
    })
    .await
    .map_err(|error| format!("read_storyboard_image_metadata task failed: {error}"))?
}

#[tauri::command]
pub async fn embed_storyboard_image_metadata(
    app: AppHandle,
    source: String,
    metadata: StoryboardImageMetadata,
    project_id: Option<String>,
) -> Result<String, String> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err("Image source is empty".to_string());
    }

    let (bytes, _extension) = resolve_source_bytes(trimmed).await?;
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let image = image::load_from_memory(&bytes)
            .map_err(|e| format!("Failed to decode image for metadata embedding: {}", e))?;
        let encoded = encode_png_with_storyboard_metadata(&image, &metadata)?;

        persist_image_bytes(&app, &encoded, "png", project_id.as_deref())
    })
    .await
    .map_err(|error| format!("embed_storyboard_image_metadata task failed: {error}"))?
}

#[tauri::command]
pub async fn persist_image_source(
    app: AppHandle,
    source: String,
    project_id: Option<String>,
) -> Result<String, String> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err("Image source is empty".to_string());
    }

    let (bytes, _extension) = resolve_source_bytes(trimmed).await?;

    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Decode and re-encode as JPEG for uniform format
        let image = image::load_from_memory(&bytes)
            .map_err(|e| format!("Failed to decode image for JPEG conversion: {}", e))?;
        let mut jpeg_buffer = Cursor::new(Vec::new());
        let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg_buffer, 90);
        image
            .write_with_encoder(encoder)
            .map_err(|e| format!("Failed to encode JPEG: {}", e))?;

        persist_image_bytes(&app, jpeg_buffer.get_ref(), "jpg", project_id.as_deref())
    })
    .await
    .map_err(|error| format!("persist_image_source task failed: {error}"))?
}

#[tauri::command]
pub async fn persist_image_binary(
    app: AppHandle,
    bytes: Vec<u8>,
    extension: Option<String>,
    project_id: Option<String>,
) -> Result<String, String> {
    let started = Instant::now();
    if bytes.is_empty() {
        return Err("Image bytes are empty".to_string());
    }

    let resolved_extension = extension
        .as_deref()
        .map(normalize_extension)
        .unwrap_or_else(|| "jpg".to_string());

    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let output = persist_image_bytes(&app, &bytes, &resolved_extension, project_id.as_deref())?;
        info!(
            "persist_image_binary done: bytes={}, ext={}, elapsed={}ms",
            bytes.len(),
            resolved_extension,
            started.elapsed().as_millis()
        );
        Ok(output)
    })
    .await
    .map_err(|error| format!("persist_image_binary task failed: {error}"))?
}

fn sanitize_file_stem(raw: &str) -> String {
    let trimmed = raw.trim();
    let fallback = "storyboard-image";
    if trimmed.is_empty() {
        return fallback.to_string();
    }

    let mut sanitized = String::with_capacity(trimmed.len());
    for ch in trimmed.chars() {
        let blocked = matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*');
        if blocked || ch.is_control() {
            continue;
        }
        sanitized.push(ch);
    }

    let compact = sanitized.trim().trim_matches('.').to_string();
    if compact.is_empty() {
        fallback.to_string()
    } else {
        compact
    }
}

fn ensure_unique_path(path: PathBuf) -> PathBuf {
    if !path.exists() {
        return path;
    }

    let parent = path.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("storyboard-image");
    let ext = path.extension().and_then(|value| value.to_str()).unwrap_or("png");

    for index in 1..10_000_u32 {
        let candidate = parent.join(format!("{}-{}.{}", stem, index, ext));
        if !candidate.exists() {
            return candidate;
        }
    }

    path
}

fn ensure_output_path_with_extension(path: &Path, extension: &str) -> PathBuf {
    if path.extension().is_some() {
        return path.to_path_buf();
    }

    let mut with_extension = path.to_path_buf();
    with_extension.set_extension(normalize_extension(extension));
    with_extension
}

#[tauri::command]
pub async fn save_image_source_to_downloads(
    source: String,
    suggested_file_name: Option<String>,
) -> Result<String, String> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err("Image source is empty".to_string());
    }

    let (bytes, extension) = resolve_source_bytes(trimmed).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let user_dirs = UserDirs::new().ok_or_else(|| "Failed to resolve user dirs".to_string())?;
        let downloads_dir = user_dirs
            .download_dir()
            .or_else(|| user_dirs.desktop_dir())
            .or_else(|| Some(user_dirs.home_dir()))
            .ok_or_else(|| "Failed to resolve downloads dir".to_string())?;
        std::fs::create_dir_all(downloads_dir)
            .map_err(|e| format!("Failed to create downloads dir: {}", e))?;

        let now_millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| format!("Failed to resolve current time: {}", e))?
            .as_millis();
        let stem = sanitize_file_stem(suggested_file_name.as_deref().unwrap_or(""));
        let default_stem = if stem == "storyboard-image" {
            format!("storyboard-{}", now_millis)
        } else {
            stem
        };

        let output_path = ensure_unique_path(downloads_dir.join(format!(
            "{}.{}",
            default_stem,
            normalize_extension(&extension)
        )));
        std::fs::write(&output_path, bytes)
            .map_err(|e| format!("Failed to save image into downloads: {}", e))?;

        Ok(output_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|error| format!("save_image_source_to_downloads task failed: {error}"))?
}

#[tauri::command]
pub async fn save_image_source_to_path(source: String, target_path: String) -> Result<String, String> {
    let trimmed_source = source.trim();
    if trimmed_source.is_empty() {
        return Err("Image source is empty".to_string());
    }

    let trimmed_target = target_path.trim();
    if trimmed_target.is_empty() {
        return Err("Target path is empty".to_string());
    }

    let (bytes, extension) = resolve_source_bytes(trimmed_source).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed_target = target_path.trim();
        let raw_path = PathBuf::from(trimmed_target);
        let output_path = ensure_output_path_with_extension(&raw_path, &extension);

        if let Some(parent) = output_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create output dir: {}", e))?;
        }

        std::fs::write(&output_path, bytes)
            .map_err(|e| format!("Failed to save image to target path: {}", e))?;

        Ok(output_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|error| format!("save_image_source_to_path task failed: {error}"))?
}

#[tauri::command]
pub async fn save_image_source_to_directory(
    source: String,
    target_dir: String,
    suggested_file_name: Option<String>,
) -> Result<String, String> {
    let trimmed_source = source.trim();
    if trimmed_source.is_empty() {
        return Err("Image source is empty".to_string());
    }

    let trimmed_dir = target_dir.trim();
    if trimmed_dir.is_empty() {
        return Err("Target directory is empty".to_string());
    }

    let (bytes, extension) = resolve_source_bytes(trimmed_source).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed_dir = target_dir.trim();
        let dir_path = PathBuf::from(trimmed_dir);
        std::fs::create_dir_all(&dir_path)
            .map_err(|e| format!("Failed to create target dir: {}", e))?;

        let now_millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| format!("Failed to resolve current time: {}", e))?
            .as_millis();
        let stem = sanitize_file_stem(suggested_file_name.as_deref().unwrap_or(""));
        let default_stem = if stem == "storyboard-image" {
            format!("storyboard-{}", now_millis)
        } else {
            stem
        };

        let output_path = ensure_unique_path(dir_path.join(format!(
            "{}.{}",
            default_stem,
            normalize_extension(&extension)
        )));
        std::fs::write(&output_path, bytes)
            .map_err(|e| format!("Failed to save image to target directory: {}", e))?;

        Ok(output_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|error| format!("save_image_source_to_directory task failed: {error}"))?
}

#[tauri::command]
pub async fn save_image_source_to_app_debug_dir(
    app: AppHandle,
    source: String,
    category: Option<String>,
    suggested_file_name: Option<String>,
) -> Result<String, String> {
    let trimmed_source = source.trim();
    if trimmed_source.is_empty() {
        return Err("Image source is empty".to_string());
    }

    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {}", e))?;
    let normalized_category = sanitize_file_stem(category.as_deref().unwrap_or("grid"));
    let target_dir = app_data_dir.join("debug").join(normalized_category);
    let target_dir = tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(&target_dir)
            .map_err(|e| format!("Failed to create app debug dir: {}", e))?;
        Ok::<_, String>(target_dir)
    })
    .await
    .map_err(|error| format!("Image debug directory task failed: {error}"))??;

    let (bytes, extension) = resolve_source_bytes(trimmed_source).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let now_millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| format!("Failed to resolve current time: {}", e))?
            .as_millis();
        let stem = sanitize_file_stem(suggested_file_name.as_deref().unwrap_or(""));
        let default_stem = if stem == "storyboard-image" {
            format!("debug-{}", now_millis)
        } else {
            stem
        };
        let output_path = ensure_unique_path(target_dir.join(format!(
            "{}.{}",
            default_stem,
            normalize_extension(&extension)
        )));

        std::fs::write(&output_path, bytes)
            .map_err(|e| format!("Failed to save image to app debug dir: {}", e))?;

        Ok(output_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|error| format!("save_image_source_to_app_debug_dir task failed: {error}"))?
}

#[tauri::command]
pub async fn copy_image_source_to_clipboard(source: String) -> Result<(), String> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err("Image source is empty".to_string());
    }

    let (bytes, _extension) = resolve_source_bytes(trimmed).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let image = image::load_from_memory(&bytes)
            .map_err(|e| format!("Failed to decode image source: {}", e))?
            .to_rgba8();
        let width = image.width() as usize;
        let height = image.height() as usize;
        let pixels = image.into_raw();

        let mut clipboard = Clipboard::new()
            .map_err(|e| format!("Failed to access clipboard: {}", e))?;
        clipboard
            .set_image(ImageData {
                width,
                height,
                bytes: Cow::Owned(pixels),
            })
            .map_err(|e| format!("Failed to write image into clipboard: {}", e))?;

        Ok(())
    })
    .await
    .map_err(|error| format!("copy_image_source_to_clipboard task failed: {error}"))?
}

#[tauri::command]
pub async fn load_image(file_path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        info!("Loading image from: {}", file_path);

        let image_data =
            std::fs::read(&file_path).map_err(|e| format!("Failed to read file: {}", e))?;

        let base64_data = STANDARD.encode(&image_data);

        let mime = if file_path.ends_with(".png") {
            "image/png"
        } else if file_path.ends_with(".jpg") || file_path.ends_with(".jpeg") {
            "image/jpeg"
        } else if file_path.ends_with(".gif") {
            "image/gif"
        } else if file_path.ends_with(".webp") {
            "image/webp"
        } else {
            "image/png"
        };

        Ok(format!("data:{};base64,{}", mime, base64_data))
    })
    .await
    .map_err(|error| format!("load_image task failed: {error}"))?
}

#[tauri::command]
pub async fn save_video_source_to_path(
    video_url: String,
    target_path: String,
) -> Result<String, String> {
    info!(
        "Downloading video from {} to {}",
        video_url, target_path
    );

    let bytes = if video_url.starts_with("data:") {
        tauri::async_runtime::spawn_blocking(move || {
            let parts: Vec<&str> = video_url.splitn(2, ',').collect();
            if parts.len() != 2 {
                return Err("Invalid data URL".to_string());
            }
            STANDARD
                .decode(parts[1])
                .map_err(|e| format!("Base64 decode: {}", e))
        })
        .await
        .map_err(|error| format!("Video data URL task failed: {error}"))??
    } else if video_url.starts_with("asset://") {
        tauri::async_runtime::spawn_blocking(move || {
            // Handle asset:// protocol - read local file directly
            let path_part = video_url
                .strip_prefix("asset://localhost/")
                .or_else(|| video_url.strip_prefix("asset:///"))
                .ok_or_else(|| format!("Invalid asset URL format: {}", video_url))?;
            let decoded = urlencoding::decode(path_part)
                .map_err(|e| format!("URL decode failed: {}", e))?;
            let file_path = decoded.trim_start_matches('/');
            // Try reading directly first, then canonicalize
            std::fs::read(&file_path)
                .or_else(|_| {
                    std::fs::canonicalize(&file_path).and_then(|c| {
                        let canonical_str = c.to_string_lossy();
                        let clean = canonical_str.strip_prefix("\\\\?\\").unwrap_or(&canonical_str);
                        std::fs::read(clean)
                    })
                })
                .map_err(|e| format!("Failed to read asset file {}: {}", file_path, e))
        })
        .await
        .map_err(|error| format!("Video asset read task failed: {error}"))??
    } else if video_url.starts_with("file://") {
        tauri::async_runtime::spawn_blocking(move || {
            // Handle file:// protocol
            let path_part = video_url.strip_prefix("file://").unwrap_or(&video_url);
            let decoded = urlencoding::decode(path_part)
                .map_err(|e| format!("file URL decode failed: {}", e))?;
            let file_path = decoded.trim_start_matches('/');
            std::fs::read(&file_path)
                .map_err(|e| format!("Failed to read file:// {}: {}", file_path, e))
        })
        .await
        .map_err(|error| format!("Video file read task failed: {error}"))??
    } else {
        // Check if it's a local file path (not HTTP/HTTPS URL)
        let trimmed = video_url.trim();
        if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
            tauri::async_runtime::spawn_blocking(move || {
                let trimmed = video_url.trim();
                // Local file path - read directly
                let local_path = PathBuf::from(trimmed);
                if local_path.exists() {
                    std::fs::read(&local_path)
                        .map_err(|e| format!("Failed to read local file {}: {}", trimmed, e))
                } else {
                    // Try as relative path from project data dir
                    let app_data_dir = std::env::current_dir()
                        .map_err(|e| format!("Failed to get current dir: {}", e))?;
                    let full_path = app_data_dir.join(&local_path);
                    std::fs::read(&full_path)
                        .map_err(|e| format!("Failed to read local file {} (tried {}): {}", trimmed, full_path.display(), e))
                }
            })
            .await
            .map_err(|error| format!("Video local read task failed: {error}"))??
        } else {
            // HTTP/HTTPS URL - fetch via network
            let response = reqwest::get(&video_url)
                .await
                .map_err(|e| format!("HTTP GET {}: {}", video_url, e))?;
            if !response.status().is_success() {
                return Err(format!("HTTP {}: {}", response.status(), video_url));
            }
            response
                .bytes()
                .await
                .map_err(|e| format!("Read response body: {}", e))?
                .to_vec()
        }
    };

    tauri::async_runtime::spawn_blocking(move || {
        let target = PathBuf::from(&target_path);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Create directory {}: {}", parent.display(), e))?;
        }
        std::fs::write(&target, &bytes)
            .map_err(|e| format!("Write file {}: {}", target_path, e))?;

        info!("Video saved to: {}", target_path);
        Ok(target_path)
    })
    .await
    .map_err(|error| format!("save_video_source_to_path task failed: {error}"))?
}

#[tauri::command]
pub async fn auto_save_video_to_project(
    app: AppHandle,
    video_url: String,
    project_id: String,
) -> Result<String, String> {
    let bytes = if video_url.starts_with("data:") {
        tauri::async_runtime::spawn_blocking(move || {
            let parts: Vec<&str> = video_url.splitn(2, ',').collect();
            if parts.len() != 2 {
                return Err("Invalid data URL".to_string());
            }
            STANDARD
                .decode(parts[1])
                .map_err(|e| format!("Base64 decode: {}", e))
        })
        .await
        .map_err(|error| format!("Video data URL task failed: {error}"))??
    } else {
        let response = reqwest::get(&video_url)
            .await
            .map_err(|e| format!("HTTP GET {}: {}", video_url, e))?;
        if !response.status().is_success() {
            return Err(format!("HTTP {}: {}", response.status(), video_url));
        }
        response
            .bytes()
            .await
            .map_err(|e| format!("Read response body: {}", e))?
            .to_vec()
    };

    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let outputs_dir = resolve_project_dir(&app, &project_id, "outputs/videos")?;
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos() as u64;
        let process_id = std::process::id() as u64;
        let counter = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let filename = format!("video_{}_{}_{}.mp4", timestamp, process_id, counter);
        let output_path = outputs_dir.join(&filename);

        std::fs::write(&output_path, &bytes)
            .map_err(|e| format!("Failed to save video: {}", e))?;

        info!("Video auto-saved to project {}: {}", project_id, output_path.display());
        Ok(output_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|error| format!("auto_save_video_to_project task failed: {error}"))?
}

#[tauri::command]
pub async fn auto_save_image_to_project(
    app: AppHandle,
    image_url: String,
    project_id: String,
    _provider_name: Option<String>,
    model_name: Option<String>,
) -> Result<String, String> {
    let bytes = if image_url.starts_with("data:") {
        tauri::async_runtime::spawn_blocking(move || {
            let parts: Vec<&str> = image_url.splitn(2, ',').collect();
            if parts.len() != 2 {
                return Err("Invalid data URL".to_string());
            }
            STANDARD
                .decode(parts[1])
                .map_err(|e| format!("Base64 decode: {}", e))
        })
        .await
        .map_err(|error| format!("Image data URL task failed: {error}"))??
    } else if image_url.starts_with("http://") || image_url.starts_with("https://") {
        let response = reqwest::get(&image_url)
            .await
            .map_err(|_| "Failed to download generated image".to_string())?;
        if !response.status().is_success() {
            return Err(format!("Image download failed with HTTP {}", response.status()));
        }
        response
            .bytes()
            .await
            .map_err(|_| "Failed to read image response body".to_string())?
            .to_vec()
    } else {
        tauri::async_runtime::spawn_blocking(move || {
            // Local file path - read directly
            let local_path = if image_url.starts_with("file://") {
                PathBuf::from(decode_file_url_path(&image_url))
            } else {
                PathBuf::from(&image_url)
            };
            std::fs::read(&local_path)
                .map_err(|_| "Failed to read local image file".to_string())
        })
        .await
        .map_err(|error| format!("Image local read task failed: {error}"))??
    };

    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let outputs_dir = resolve_project_dir(&app, &project_id, "outputs/images")?;
        let output_path = save_generated_image_bytes(
            &outputs_dir,
            &bytes,
            model_name.as_deref(),
        )?;

        Ok(output_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|error| format!("auto_save_image_to_project task failed: {error}"))?
}

/// Convert local image to data URL for text polishing APIs
/// Text APIs accept inline base64 images, so we don't need external hosting
#[tauri::command]
pub async fn convert_image_to_data_url(source: String) -> Result<String, String> {
    info!("[convert_data_url] starting, source length: {}", source.len());

    // Use resolve_source_bytes to get image bytes from any source type
    let (image_bytes, extension) = resolve_source_bytes(&source).await
        .map_err(|e| format!("[convert_data_url] Failed to read image: {}", e))?;

    tauri::async_runtime::spawn_blocking(move || {
        if image_bytes.is_empty() {
            return Err("[convert_data_url] Image data is empty".to_string());
        }

        info!("[convert_data_url] image bytes: {} KB", image_bytes.len() / 1024);

        // Encode to base64
        let base64_data = STANDARD.encode(&image_bytes);

        // Determine MIME type from extension
        let mime_type = match extension.to_lowercase().as_str() {
            "jpg" | "jpeg" => "image/jpeg",
            "png" => "image/png",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "bmp" => "image/bmp",
            _ => "image/png",
        };

        let data_url = format!("data:{};base64,{}", mime_type, base64_data);
        info!("[convert_data_url] converted to data URL, length: {}", data_url.len());

        Ok(data_url)
    })
    .await
    .map_err(|error| format!("convert_image_to_data_url task failed: {error}"))?
}

#[tauri::command]
pub async fn upload_image_to_volc_vod(source: String) -> Result<String, String> {
    let media = resolve_media_source(&source).await?;
    Ok(tos::upload_media(media, None).await?.url)
}

#[tauri::command]
pub async fn upload_media_to_public_url(source: String) -> Result<String, String> {
    let media = resolve_media_source(&source).await?;
    Ok(tos::upload_media(media, None).await?.url)
}

/// Open a URL in Microsoft Edge browser on Windows
#[tauri::command]
pub async fn open_in_edge(url: String) -> Result<(), String> {
    info!("[open_in_edge] Opening URL: {}", url);

    // Validate URL
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("Invalid URL: must start with http:// or https://".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        // Try Edge installation paths
        let edge_paths = [
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        ];

        for edge_path in &edge_paths {
            let result = Command::new(edge_path)
                .arg(&url)
                .spawn();

            match result {
                Ok(_) => {
                    info!("[open_in_edge] Successfully opened URL in Edge: {}", edge_path);
                    return Ok(());
                }
                Err(_) => continue,
            }
        }

        // Fallback: try using cmd /c start with msedge protocol
        let result = Command::new("cmd")
            .args(["/c", "start", "msedge:", &url])
            .output();

        match result {
            Ok(output) => {
                if output.status.success() {
                    info!("[open_in_edge] Successfully opened URL via msedge protocol");
                    Ok(())
                } else {
                    let stderr = String::from_utf8_lossy(&output.stderr);
                    Err(format!("Failed to open URL: {}", stderr))
                }
            }
            Err(e) => Err(format!("Failed to execute command: {}", e)),
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        // On non-Windows, use default browser via open command
        use std::process::Command;
        let result = Command::new("open")
            .arg(&url)
            .output();

        match result {
            Ok(output) => {
                if output.status.success() {
                    Ok(())
                } else {
                    let stderr = String::from_utf8_lossy(&output.stderr);
                    Err(format!("Failed to open URL: {}", stderr))
                }
            }
            Err(e) => Err(format!("Failed to execute command: {}", e)),
        }
    }
}

/// Delete an image file from the project's uploads directory.
/// This is called when an upload node is deleted to clean up orphaned files.
/// Only deletes files within the project's uploads directory for safety.
#[tauri::command]
pub async fn delete_project_upload_file(
    app: AppHandle,
    project_id: String,
    filename: String,
) -> Result<(), String> {
    // Security check: filename should not contain path separators or special characters
    if filename.contains('/') || filename.contains('\\') || filename.contains("..") {
        return Err("Invalid filename: path separators and '..' are not allowed".to_string());
    }

    let uploads_dir = resolve_project_dir(&app, &project_id, "uploads")?;
    let file_path = uploads_dir.join(&filename);

    // Verify the file exists and is within the uploads directory
    // This prevents accidental deletion of system files
    let canonical_uploads = uploads_dir.canonicalize()
        .map_err(|e| format!("Failed to resolve uploads dir: {}", e))?;
    let canonical_file = file_path.canonicalize()
        .map_err(|e| format!("File does not exist or cannot be accessed: {}", e))?;

    // Ensure the file is within the uploads directory
    if !canonical_file.starts_with(&canonical_uploads) {
        return Err("Security violation: file is not within project uploads directory".to_string());
    }

    std::fs::remove_file(&canonical_file)
        .map_err(|e| format!("Failed to delete file {}: {}", filename, e))?;

    info!("Deleted project upload file: {}/{}", project_id, filename);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        bounded_image_dimensions, build_generated_image_filename,
        create_reference_derivative_bytes_with_policy, decode_asset_url_path, decode_file_url_path,
        preview_derivative_policy, reference_derivative_policy, save_generated_image_bytes,
        ImageDerivativePolicy, PREVIEW_SOURCE_MAX_BYTES, REFERENCE_SOURCE_MAX_BYTES,
        REFERENCE_SOURCE_MAX_LONG_EDGE, REFERENCE_SOURCE_MAX_PIXELS,
    };
    use image::{DynamicImage, Rgba, RgbaImage};
    use std::fs;
    use std::io::Cursor;
    use uuid::Uuid;

    #[test]
    fn image_derivatives_are_created_only_after_a_source_limit_is_exceeded() {
        let policy = ImageDerivativePolicy {
            source_max_bytes: 1_000,
            source_max_long_edge: 200,
            source_max_pixels: 30_000,
            target_max_long_edge: 100,
            target_max_pixels: 10_000,
        };

        assert!(!policy.should_transform(1_000, 150, 200));
        assert!(policy.should_transform(1_001, 150, 200));
        assert!(policy.should_transform(1_000, 201, 100));
        assert!(policy.should_transform(1_000, 175, 175));
    }

    #[test]
    fn default_preview_policy_keeps_small_files_at_the_threshold() {
        let policy = preview_derivative_policy(1_024);

        assert!(!policy.should_transform(PREVIEW_SOURCE_MAX_BYTES, 2_048, 2_048));
        assert!(policy.should_transform(PREVIEW_SOURCE_MAX_BYTES + 1, 1_024, 1_024));
        assert_eq!(policy.target_dimensions(3_840, 2_160), (1_024, 576));
    }

    #[test]
    fn reference_dimensions_apply_edge_and_pixel_limits_without_overcompressing() {
        let policy = reference_derivative_policy();
        assert!(!policy.should_transform(REFERENCE_SOURCE_MAX_BYTES, 4_000, 4_000));
        assert!(policy.should_transform(REFERENCE_SOURCE_MAX_BYTES + 1, 1_024, 1_024));
        assert!(policy.should_transform(
            REFERENCE_SOURCE_MAX_BYTES,
            REFERENCE_SOURCE_MAX_LONG_EDGE + 1,
            1
        ));
        assert!(policy.should_transform(REFERENCE_SOURCE_MAX_BYTES, 4_001, 4_000));
        assert_eq!(REFERENCE_SOURCE_MAX_PIXELS, 16_000_000);
        assert_eq!(
            bounded_image_dimensions(5_464, 8_192, 4_096, 16_000_000),
            (2_732, 4_096)
        );
        assert_eq!(
            bounded_image_dimensions(3_840, 2_160, 4_096, 16_000_000),
            (3_840, 2_160)
        );
    }

    #[test]
    fn reference_derivative_fails_when_the_byte_limit_cannot_be_met() {
        let source =
            DynamicImage::ImageRgba8(RgbaImage::from_pixel(4, 4, Rgba([12, 34, 56, 128])));
        let error = create_reference_derivative_bytes_with_policy(
            &source,
            2,
            ImageDerivativePolicy {
                source_max_bytes: 1,
                source_max_long_edge: 4,
                source_max_pixels: 16,
                target_max_long_edge: 1,
                target_max_pixels: 1,
            },
        )
        .unwrap_err();

        assert!(error.contains("below 1 bytes"));
    }

    #[test]
    fn generated_image_filename_uses_luminae_prefix_public_model_and_random_suffix() {
        assert_eq!(
            build_generated_image_filename("studio-image-pro", "a1b2c3d4", "png"),
            "luminae_studio-image-pro_a1b2c3d4.png"
        );
    }

    #[test]
    fn generated_image_filename_sanitizes_public_model_id() {
        assert_eq!(
            build_generated_image_filename("Studio / Preview 2", "a1b2c3d4", "webp"),
            "luminae_Studio_Preview_2_a1b2c3d4.webp"
        );
    }

    #[test]
    fn decodes_local_media_urls_without_losing_the_root_path() {
        if cfg!(target_os = "windows") {
            assert_eq!(decode_file_url_path("file:///C:/Users/mir/media.mp4"), "C:/Users/mir/media.mp4");
            assert_eq!(
                decode_asset_url_path("asset://localhost/C:/Users/mir/media.mp4").unwrap(),
                std::path::PathBuf::from("C:/Users/mir/media.mp4")
            );
        } else {
            assert_eq!(decode_file_url_path("file:///Users/mir/media.mp4"), "/Users/mir/media.mp4");
            assert_eq!(
                decode_asset_url_path("asset://localhost/Users/mir/media.mp4").unwrap(),
                std::path::PathBuf::from("/Users/mir/media.mp4")
            );
        }
    }

    fn png_chunk(chunk_type: &[u8; 4], data: &[u8]) -> Vec<u8> {
        // Compute standard IEEE 802.3 CRC-32 over chunk_type + data
        let mut crc: u32 = 0xFFFF_FFFF;
        for &byte in chunk_type.iter().chain(data.iter()) {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                if (crc & 1) != 0 {
                    crc = (crc >> 1) ^ 0xEDB8_8320;
                } else {
                    crc >>= 1;
                }
            }
        }
        crc ^= 0xFFFF_FFFF;

        let mut out = Vec::with_capacity(12 + data.len());
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(chunk_type);
        out.extend_from_slice(data);
        out.extend_from_slice(&crc.to_be_bytes());
        out
    }

    fn inject_png_metadata_chunks(png: &[u8], extra_chunks: &[(&[u8; 4], &[u8])]) -> Vec<u8> {
        // Insert before IEND (last 12 bytes)
        let iend_pos = png.len() - 12;
        assert_eq!(&png[iend_pos + 4..iend_pos + 8], b"IEND");
        let mut out = Vec::new();
        out.extend_from_slice(&png[..iend_pos]);
        for (ctype, data) in extra_chunks {
            out.extend_from_slice(&png_chunk(ctype, data));
        }
        out.extend_from_slice(&png[iend_pos..]);
        out
    }

    fn inject_jpeg_segments(jpeg: &[u8], segments: &[(u8, &[u8])]) -> Vec<u8> {
        assert_eq!(&jpeg[..2], &[0xFF, 0xD8]);
        let mut out = Vec::new();
        out.extend_from_slice(&jpeg[..2]);
        for (marker, payload) in segments {
            let len = (payload.len() + 2) as u16;
            out.push(0xFF);
            out.push(*marker);
            out.extend_from_slice(&len.to_be_bytes());
            out.extend_from_slice(payload);
        }
        out.extend_from_slice(&jpeg[2..]);
        out
    }

    #[test]
    fn strips_png_text_itxt_exif_and_jpeg_exif_xmp_com_while_preserving_pixels() {
        let temp_dir = std::env::temp_dir().join(format!(
            "lumina-generated-image-save-test-{}",
            Uuid::new_v4()
        ));
        fs::create_dir_all(&temp_dir).unwrap();

        // 1. PNG with tEXt, iTXt, and eXIf chunks carrying sentinel strings
        let source_rgba = RgbaImage::from_fn(4, 4, |x, y| {
            Rgba([(x * 40) as u8, (y * 50) as u8, 120, 255])
        });
        let source_image = DynamicImage::ImageRgba8(source_rgba.clone());
        let mut png_buf = Cursor::new(Vec::new());
        source_image
            .write_to(&mut png_buf, image::ImageFormat::Png)
            .unwrap();
        let dirty_png = inject_png_metadata_chunks(
            &png_buf.into_inner(),
            &[
                (b"tEXt", b"Software\0upstream.invalid-generator"),
                (b"iTXt", b"Comment\0\0\0\0\0upstream-model-SENTINEL-png"),
                (b"eXIf", b"Exif\0\0MM\0*\0\0\0\x08SENTINEL-EXIF"),
            ],
        );

        let png_output_path =
            save_generated_image_bytes(&temp_dir, &dirty_png, Some("studio-image-pro")).unwrap();
        let saved_png = fs::read(&png_output_path).unwrap();
        let png_name = png_output_path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap();
        assert!(png_name.starts_with("luminae_studio-image-pro_"));
        assert!(png_name.ends_with(".png"));
        assert!(!saved_png.windows(4).any(|w| w == b"tEXt" || w == b"iTXt" || w == b"eXIf"));
        assert!(!saved_png
            .windows(b"upstream.invalid".len())
            .any(|w| w == b"upstream.invalid"));
        assert!(!saved_png
            .windows(b"SENTINEL".len())
            .any(|w| w == b"SENTINEL"));
        let decoded_png = image::load_from_memory(&saved_png).unwrap().to_rgba8();
        assert_eq!(decoded_png, source_rgba);

        // 2. JPEG with APP1 EXIF, APP1 XMP, APP13 IPTC, and COM segments
        let mut jpeg_buf = Vec::new();
        DynamicImage::ImageRgb8(source_image.to_rgb8())
            .write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(
                &mut jpeg_buf,
                95,
            ))
            .unwrap();
        let expected_jpeg_pixels = image::load_from_memory(&jpeg_buf).unwrap().to_rgb8();
        let dirty_jpeg = inject_jpeg_segments(
            &jpeg_buf,
            &[
                (0xE1, b"Exif\0\0SENTINEL-JPEG-EXIF-upstream.invalid"),
                (
                    0xE1,
                    b"http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>SENTINEL-XMP</x:xmpmeta>",
                ),
                (0xED, b"Photoshop 3.0\0SENTINEL-IPTC"),
                (0xFE, b"SENTINEL-COMMENT-upstream-model"),
            ],
        );

        let jpeg_output_path =
            save_generated_image_bytes(&temp_dir, &dirty_jpeg, Some("studio-image-pro")).unwrap();
        let saved_jpeg = fs::read(&jpeg_output_path).unwrap();
        let jpeg_name = jpeg_output_path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap();
        assert!(jpeg_name.starts_with("luminae_studio-image-pro_"));
        assert!(jpeg_name.ends_with(".jpg"));
        assert!(!saved_jpeg
            .windows(b"SENTINEL".len())
            .any(|w| w == b"SENTINEL"));
        assert!(!saved_jpeg
            .windows(b"upstream.invalid".len())
            .any(|w| w == b"upstream.invalid"));
        assert!(!saved_jpeg
            .windows(b"Exif".len())
            .any(|w| w == b"Exif"));
        let decoded_jpeg = image::load_from_memory(&saved_jpeg).unwrap().to_rgb8();
        assert_eq!(decoded_jpeg, expected_jpeg_pixels);

        // Ensure atomic write left no temporary files behind
        for entry in fs::read_dir(&temp_dir).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().to_string();
            assert!(!name.starts_with(".luminae_tmp_"));
        }

        fs::remove_dir_all(&temp_dir).unwrap();
    }

    #[test]
    fn strips_webp_exif_and_xmp_and_clears_vp8x_flags() {
        // Construct a minimal valid RIFF/WEBP with VP8X (EXIF+XMP flags set), VP8L payload, EXIF, and XMP chunks.
        let mut clean_webp = Cursor::new(Vec::new());
        DynamicImage::new_rgba8(2, 2)
            .write_to(&mut clean_webp, image::ImageFormat::WebP)
            .unwrap();
        let clean_webp = clean_webp.into_inner();
        let vp8_chunk = &clean_webp[12..];

        let mut dirty = Vec::new();
        dirty.extend_from_slice(b"RIFF\0\0\0\0WEBP");
        // VP8X chunk (10 bytes): bit 2 (0x04) XMP + bit 3 (0x08) EXIF + bit 4 (0x10) Alpha
        let mut vp8x_payload = [0u8; 10];
        vp8x_payload[0] = 0x04 | 0x08 | 0x10;
        vp8x_payload[4] = 1; // width - 1 = 1
        vp8x_payload[7] = 1; // height - 1 = 1
        dirty.extend_from_slice(b"VP8X");
        dirty.extend_from_slice(&10u32.to_le_bytes());
        dirty.extend_from_slice(&vp8x_payload);
        dirty.extend_from_slice(vp8_chunk);
        if (vp8_chunk.len() & 1) == 1 {
            dirty.push(0);
        }
        // EXIF chunk (odd length to test padding handling)
        let exif = b"Exif-SENTINEL-1";
        dirty.extend_from_slice(b"EXIF");
        dirty.extend_from_slice(&(exif.len() as u32).to_le_bytes());
        dirty.extend_from_slice(exif);
        if (exif.len() & 1) == 1 {
            dirty.push(0);
        }
        // XMP chunk
        let xmp = b"<xmp>SENTINEL-XMP</xmp>";
        dirty.extend_from_slice(b"XMP ");
        dirty.extend_from_slice(&(xmp.len() as u32).to_le_bytes());
        dirty.extend_from_slice(xmp);
        if (xmp.len() & 1) == 1 {
            dirty.push(0);
        }
        let riff_len = (dirty.len() - 8) as u32;
        dirty[4..8].copy_from_slice(&riff_len.to_le_bytes());

        let (stripped, ext) = super::strip_image_metadata(&dirty).unwrap();
        assert_eq!(ext, "webp");
        assert!(!stripped.windows(4).any(|w| w == b"EXIF" || w == b"XMP "));
        assert!(!stripped
            .windows(b"SENTINEL".len())
            .any(|w| w == b"SENTINEL"));
        // Verify VP8X flags cleared EXIF (0x08) and XMP (0x04), keeping Alpha (0x10)
        assert_eq!(&stripped[12..16], b"VP8X");
        assert_eq!(stripped[20] & (0x04 | 0x08), 0);
        assert_eq!(stripped[20] & 0x10, 0x10);
        // Verify RIFF length matches actual file length - 8
        let stored_len = u32::from_le_bytes([stripped[4], stripped[5], stripped[6], stripped[7]]);
        assert_eq!(stored_len as usize, stripped.len() - 8);
    }

    #[test]
    fn rejects_non_image_magic_bytes() {
        assert!(super::strip_image_metadata(b"<html>error</html>").is_err());
        assert!(super::strip_image_metadata(b"").is_err());
    }

    fn zlib_store(data: &[u8]) -> Vec<u8> {
        let len = data.len() as u16;
        let nlen = !len;
        let mut s1: u32 = 1;
        let mut s2: u32 = 0;
        for &b in data {
            s1 = (s1 + u32::from(b)) % 65_521;
            s2 = (s2 + s1) % 65_521;
        }
        let adler32 = (s2 << 16) | s1;
        let mut out = Vec::with_capacity(2 + 5 + data.len() + 4);
        out.extend_from_slice(&[0x78, 0x01, 0x01]);
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&nlen.to_le_bytes());
        out.extend_from_slice(data);
        out.extend_from_slice(&adler32.to_be_bytes());
        out
    }

    #[test]
    fn s4_v3_v7_strips_png_iccp_adds_srgb_strips_jpeg_icc_and_gif_metadata_and_validates_decode()
    {
        // 1. PNG with iCCP containing brand sentinel in both name and UTF-16BE ICC description, and no sRGB
        let src_rgba =
            RgbaImage::from_fn(4, 4, |x, y| Rgba([x as u8 * 30, y as u8 * 40, 90, 255]));
        let mut png_buf = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(src_rgba.clone())
            .write_to(&mut png_buf, image::ImageFormat::Png)
            .unwrap();
        let clean_png = png_buf.into_inner();
        let brand_utf16be: Vec<u8> = "SENTINEL-ICC-BRAND"
            .encode_utf16()
            .flat_map(u16::to_be_bytes)
            .collect();
        let mut iccp_data = Vec::new();
        iccp_data.extend_from_slice(b"SENTINEL-VENDOR-PROFILE\0\x00");
        iccp_data.extend_from_slice(&zlib_store(&brand_utf16be));
        let mut dirty_png = Vec::new();
        dirty_png.extend_from_slice(&clean_png[..33]);
        dirty_png.extend_from_slice(&png_chunk(b"iCCP", &iccp_data));
        dirty_png.extend_from_slice(&clean_png[33..]);

        let (stripped_png, ext) = super::strip_image_metadata(&dirty_png).unwrap();
        assert_eq!(ext, "png");
        assert!(
            !stripped_png.windows(4).any(|w| w == b"iCCP"),
            "iCCP chunk must be removed from PNG"
        );
        // Must insert sRGB chunk with rendering intent 0 (1-byte data = [0]) before IDAT
        let expected_srgb = png_chunk(b"sRGB", &[0]);
        let srgb_pos = stripped_png
            .windows(expected_srgb.len())
            .position(|w| w == expected_srgb.as_slice())
            .expect("PNG with removed iCCP and no existing sRGB must receive sRGB(0) chunk");
        let idat_pos = stripped_png
            .windows(4)
            .position(|w| w == b"IDAT")
            .unwrap();
        assert!(srgb_pos < idat_pos, "sRGB chunk must appear before IDAT");
        assert!(!stripped_png
            .windows(brand_utf16be.len())
            .any(|w| w == brand_utf16be.as_slice()));
        assert!(!stripped_png
            .windows(b"SENTINEL".len())
            .any(|w| w == b"SENTINEL"));
        assert_eq!(
            image::load_from_memory(&stripped_png).unwrap().to_rgba8(),
            src_rgba
        );

        // 1b. PNG with both iCCP and existing sRGB -> removes iCCP and does not duplicate sRGB
        let mut dirty_png_with_srgb = Vec::new();
        dirty_png_with_srgb.extend_from_slice(&clean_png[..33]);
        dirty_png_with_srgb.extend_from_slice(&png_chunk(b"sRGB", &[0]));
        dirty_png_with_srgb.extend_from_slice(&png_chunk(b"iCCP", &iccp_data));
        dirty_png_with_srgb.extend_from_slice(&clean_png[33..]);
        let (stripped_both, _) = super::strip_image_metadata(&dirty_png_with_srgb).unwrap();
        assert!(!stripped_both.windows(4).any(|w| w == b"iCCP"));
        assert_eq!(
            stripped_both.windows(4).filter(|w| *w == b"sRGB").count(),
            1,
            "existing sRGB chunk must not be duplicated"
        );

        // 2. JPEG with APP2 ICC_PROFILE + non-ICC APP2 MPF + EXIF + COM -> ALL stripped (sRGB output)
        let mut jpeg_buf = Vec::new();
        DynamicImage::ImageRgb8(DynamicImage::ImageRgba8(src_rgba.clone()).to_rgb8())
            .write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(
                &mut jpeg_buf,
                95,
            ))
            .unwrap();
        let expected_rgb = image::load_from_memory(&jpeg_buf).unwrap().to_rgb8();
        let dirty_jpeg = inject_jpeg_segments(
            &jpeg_buf,
            &[
                (0xE1, b"Exif\0\0SENTINEL-EXIF"),
                (0xE2, b"ICC_PROFILE\0\x01\x01SENTINEL-ICC-DESC"),
                (0xE2, b"MPF\0SENTINEL-NON-ICC-APP2"),
                (0xFE, b"SENTINEL-COM"),
            ],
        );
        let (stripped_jpeg, jpeg_ext) = super::strip_image_metadata(&dirty_jpeg).unwrap();
        assert_eq!(jpeg_ext, "jpg");
        assert!(
            !stripped_jpeg
                .windows(b"ICC_PROFILE\0".len())
                .any(|w| w == b"ICC_PROFILE\0"),
            "JPEG APP2 ICC_PROFILE must be stripped"
        );
        assert!(!stripped_jpeg
            .windows(b"SENTINEL".len())
            .any(|w| w == b"SENTINEL"));
        assert_eq!(
            image::load_from_memory(&stripped_jpeg).unwrap().to_rgb8(),
            expected_rgb
        );

        // 3. GIF with Comment Extension (0x21 0xFE) and Application Extension (0x21 0xFF XMP/vendor)
        let mut gif_buf = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(src_rgba.clone())
            .write_to(&mut gif_buf, image::ImageFormat::Gif)
            .unwrap();
        let clean_gif = gif_buf.into_inner();
        let comment_ext = [
            b"\x21\xFE".as_slice(),
            &[18u8],
            b"SENTINEL-GIF-BRAND",
            b"\x00",
        ]
        .concat();
        let app_ext = [
            b"\x21\xFF\x0BXMP DataXMP".as_slice(),
            &[16u8],
            b"SENTINEL-GIF-XMP",
            b"\x00",
        ]
        .concat();
        let dirty_gif = [
            &clean_gif[..clean_gif.len() - 1],
            comment_ext.as_slice(),
            app_ext.as_slice(),
            &clean_gif[clean_gif.len() - 1..],
        ]
        .concat();
        let (stripped_gif, gif_ext) = super::strip_image_metadata(&dirty_gif).unwrap();
        assert_eq!(gif_ext, "gif");
        assert!(!stripped_gif
            .windows(b"SENTINEL".len())
            .any(|w| w == b"SENTINEL"));
        assert!(image::load_from_memory(&stripped_gif).is_ok());

        // 4. V7: structural fake PNG (valid signature + IHDR/IDAT/IEND framing, invalid image stream) must be rejected
        let structural_fake_png = [
            b"\x89PNG\r\n\x1a\n".as_slice(),
            &png_chunk(b"IHDR", &[0]),
            &png_chunk(b"IDAT", b"not-valid-zlib"),
            &png_chunk(b"IEND", b""),
        ]
        .concat();
        assert!(
            super::strip_image_metadata(&structural_fake_png).is_err(),
            "structural fake PNG must fail decode validation"
        );
    }

    #[test]
    fn gif_strip_preserves_netscape_and_animexts_loop_extensions_and_frames() {
        use image::{
            codecs::gif::{GifDecoder, GifEncoder, Repeat},
            AnimationDecoder, Delay, Frame,
        };

        let mut anim_bytes = Vec::new();
        {
            let mut encoder = GifEncoder::new(&mut anim_bytes);
            encoder.set_repeat(Repeat::Infinite).unwrap();
            for rgba in [[255, 0, 0, 255], [0, 255, 0, 255]] {
                encoder
                    .encode_frame(Frame::from_parts(
                        RgbaImage::from_pixel(2, 2, Rgba(rgba)),
                        0,
                        0,
                        Delay::from_numer_denom_ms(100, 1),
                    ))
                    .unwrap();
            }
        }
        let comment_ext = [
            b"\x21\xFE".as_slice(),
            &[16u8],
            b"SENTINEL-COMMENT",
            b"\x00",
        ]
        .concat();
        let xmp_ext = [
            b"\x21\xFF\x0BXMP DataXMP".as_slice(),
            &[12u8],
            b"SENTINEL-XMP",
            b"\x00",
        ]
        .concat();
        let dirty_netscape = [
            &anim_bytes[..anim_bytes.len() - 1],
            comment_ext.as_slice(),
            xmp_ext.as_slice(),
            &anim_bytes[anim_bytes.len() - 1..],
        ]
        .concat();

        let (stripped, ext) = super::strip_image_metadata(&dirty_netscape).unwrap();
        assert_eq!(ext, "gif");
        assert!(!stripped.windows(8).any(|w| w == b"SENTINEL"));
        let netscape_loop = b"\x21\xFF\x0BNETSCAPE2.0\x03\x01\x00\x00\x00";
        assert!(
            stripped
                .windows(netscape_loop.len())
                .any(|w| w == netscape_loop),
            "NETSCAPE2.0 infinite loop extension must be preserved"
        );
        let decode_frames = |raw: &[u8]| {
            GifDecoder::new(Cursor::new(raw))
                .unwrap()
                .into_frames()
                .collect_frames()
                .unwrap()
                .into_iter()
                .map(|f| (f.delay(), f.into_buffer()))
                .collect::<Vec<_>>()
        };
        assert_eq!(decode_frames(&anim_bytes), decode_frames(&stripped));

        // Also test ANIMEXTS1.0 finite repeat (count = 5)
        let animexts_pos = anim_bytes
            .windows(11)
            .position(|w| w == b"NETSCAPE2.0")
            .unwrap();
        let mut animexts_gif = anim_bytes.clone();
        animexts_gif[animexts_pos..animexts_pos + 11].copy_from_slice(b"ANIMEXTS1.0");
        animexts_gif[animexts_pos + 13] = 5; // repeat count = 5
        let dirty_animexts = [
            &animexts_gif[..animexts_gif.len() - 1],
            comment_ext.as_slice(),
            &animexts_gif[animexts_gif.len() - 1..],
        ]
        .concat();
        let (stripped_animexts, _) = super::strip_image_metadata(&dirty_animexts).unwrap();
        let animexts_loop = b"\x21\xFF\x0BANIMEXTS1.0\x03\x01\x05\x00\x00";
        assert!(
            stripped_animexts
                .windows(animexts_loop.len())
                .any(|w| w == animexts_loop),
            "ANIMEXTS1.0 loop extension must be preserved"
        );
        assert!(!stripped_animexts.windows(8).any(|w| w == b"SENTINEL"));
        assert_eq!(decode_frames(&animexts_gif), decode_frames(&stripped_animexts));
    }

    #[tokio::test]
    async fn v6_enforces_50mib_streaming_limit_and_refuses_https_to_http_downgrade() {
        use crate::managed::{Adapter, AuthType, ManagedErrorCode, Route, Secret};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::Duration;
        use url::Url;

        let mut server = mockito::Server::new_async().await;
        let chunks_sent = Arc::new(AtomicUsize::new(0));
        let chunks_sent_clone = chunks_sent.clone();
        let _oversize = server
            .mock("GET", "/oversize.png")
            .with_chunked_body(move |w| {
                let mb = vec![0xAAu8; 1024 * 1024];
                for _ in 0..64 {
                    if w.write_all(&mb).is_err() {
                        break;
                    }
                    chunks_sent_clone.fetch_add(1, Ordering::SeqCst);
                }
                Ok(())
            })
            .create_async()
            .await;

        let route = Route {
            revision: "rev-v6".to_string(),
            adapter: Adapter::OpenaiImageAsync,
            base_url: Url::parse(&format!("{}/v1", server.url())).unwrap(),
            auth: AuthType::Bearer,
            api_key: Secret::new("test-key-SENTINEL-v6"),
            upstream_model_id: "upstream-model-v6".to_string(),
            extra_headers: vec![],
            request_profile: serde_json::json!({}),
        };

        let result = super::download_generated_image_bytes(
            &route,
            "/oversize.png",
            "job-oversize",
            Duration::from_secs(10),
        )
        .await;
        let err = match result {
            Ok(bytes) => panic!("expected DownloadFailed for oversize stream, got {} bytes", bytes.len()),
            Err(err) => err,
        };
        assert_eq!(err.code, ManagedErrorCode::DownloadFailed);
        assert!(
            chunks_sent.load(Ordering::SeqCst) < 64,
            "download should abort streaming before reading full 64 MiB"
        );

        // Also test Content-Length > 50 MiB early rejection
        let _oversize_cl = server
            .mock("GET", "/oversize-cl.png")
            .with_status(200)
            .with_header("content-length", &(51 * 1024 * 1024).to_string())
            .with_body("tiny")
            .create_async()
            .await;
        let cl_result = super::download_generated_image_bytes(
            &route,
            "/oversize-cl.png",
            "job-oversize-cl",
            Duration::from_secs(5),
        )
        .await;
        let err_cl = match cl_result {
            Ok(bytes) => panic!("expected DownloadFailed for oversize Content-Length, got {} bytes", bytes.len()),
            Err(err) => err,
        };
        assert_eq!(err_cl.code, ManagedErrorCode::DownloadFailed);

        // HTTPS -> HTTP downgrade policy check
        assert!(super::is_https_to_http_downgrade(
            &Url::parse("https://upstream.invalid/a").unwrap(),
            &Url::parse("http://cdn.other.invalid/b").unwrap()
        ));
        assert!(!super::is_https_to_http_downgrade(
            &Url::parse("https://upstream.invalid/a").unwrap(),
            &Url::parse("https://cdn.other.invalid/b").unwrap()
        ));
        assert!(!super::is_https_to_http_downgrade(
            &Url::parse("http://127.0.0.1:8080/a").unwrap(),
            &Url::parse("http://127.0.0.1:8081/b").unwrap()
        ));
    }

    #[tokio::test]
    async fn cross_origin_redirect_strips_all_auth_and_extra_headers_while_same_origin_preserves_them() {
        use crate::managed::{Adapter, AuthType, Route, Secret};
        use std::time::Duration;
        use url::Url;

        let mut png_buf = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(2, 2)
            .write_to(&mut png_buf, image::ImageFormat::Png)
            .unwrap();
        let png_bytes = png_buf.into_inner();

        let sentinel_key = "test-key-SENTINEL-redir-99";
        let sentinel_extra = "test-hdr-SENTINEL-redir-88";

        for (auth, auth_header_name, auth_header_value) in [
            (
                AuthType::Bearer,
                "authorization",
                format!("Bearer {sentinel_key}"),
            ),
            (AuthType::XApiKey, "x-api-key", sentinel_key.to_string()),
            (
                AuthType::XGoogApiKey,
                "x-goog-api-key",
                sentinel_key.to_string(),
            ),
        ] {
            let mut origin_a = mockito::Server::new_async().await;
            let mut origin_b = mockito::Server::new_async().await;

            // Cross-origin 302: Origin A -> Origin B
            let hop1_cross = origin_a
                .mock("GET", "/asset/cross")
                .match_header(auth_header_name, auth_header_value.as_str())
                .match_header("x-extra-secret", sentinel_extra)
                .with_status(302)
                .with_header("location", &format!("{}/cdn/final.png", origin_b.url()))
                .expect(1)
                .create_async()
                .await;

            let hop2_cross = origin_b
                .mock("GET", "/cdn/final.png")
                .match_header("authorization", mockito::Matcher::Missing)
                .match_header("x-api-key", mockito::Matcher::Missing)
                .match_header("x-goog-api-key", mockito::Matcher::Missing)
                .match_header("x-extra-secret", mockito::Matcher::Missing)
                .with_status(200)
                .with_header("content-type", "image/png")
                .with_body(png_bytes.clone())
                .expect(1)
                .create_async()
                .await;

            // Same-origin 302: Origin A -> Origin A
            let hop1_same = origin_a
                .mock("GET", "/asset/same")
                .match_header(auth_header_name, auth_header_value.as_str())
                .match_header("x-extra-secret", sentinel_extra)
                .with_status(302)
                .with_header("location", "/asset/final.png")
                .expect(1)
                .create_async()
                .await;

            let hop2_same = origin_a
                .mock("GET", "/asset/final.png")
                .match_header(auth_header_name, auth_header_value.as_str())
                .match_header("x-extra-secret", sentinel_extra)
                .with_status(200)
                .with_header("content-type", "image/png")
                .with_body(png_bytes.clone())
                .expect(1)
                .create_async()
                .await;

            let route = Route {
                revision: "rev-r".to_string(),
                adapter: Adapter::OpenaiImageAsync,
                base_url: Url::parse(&format!("{}/v1", origin_a.url())).unwrap(),
                auth,
                api_key: Secret::new(sentinel_key),
                upstream_model_id: "upstream-model-a".to_string(),
                extra_headers: vec![("x-extra-secret".to_string(), Secret::new(sentinel_extra))],
                request_profile: serde_json::json!({}),
            };

            let cross_bytes = super::download_generated_image_bytes(
                &route,
                &format!("{}/asset/cross", origin_a.url()),
                "job-cross",
                Duration::from_secs(10),
            )
            .await
            .unwrap();
            assert_eq!(cross_bytes, png_bytes);

            let same_bytes = super::download_generated_image_bytes(
                &route,
                &format!("{}/asset/same", origin_a.url()),
                "job-same",
                Duration::from_secs(10),
            )
            .await
            .unwrap();
            assert_eq!(same_bytes, png_bytes);

            hop1_cross.assert_async().await;
            hop2_cross.assert_async().await;
            hop1_same.assert_async().await;
            hop2_same.assert_async().await;
        }
    }
}
