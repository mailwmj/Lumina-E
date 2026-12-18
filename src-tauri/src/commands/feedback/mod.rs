pub(crate) mod archive;
pub(crate) mod automatic;
mod diagnostics;
mod sentry;

use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::jpeg::JpegEncoder, DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use serde::{Deserialize, Serialize};
use std::io::Cursor;
use tauri::AppHandle;

const IMAGE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum FeedbackError {
    NotConfigured,
    LogsUnavailable,
    LogSaveFailed,
    InvalidDraft,
    InvalidImage,
    RateLimited,
    DeliveryFailed,
}

#[derive(Deserialize)]
pub(crate) struct FeedbackDraft {
    message: String,
    screenshots: Vec<String>,
}

#[tauri::command]
pub(crate) async fn feedback_diagnostics(app: AppHandle) -> Result<String, FeedbackError> {
    let dir = crate::resolve_log_dir(&app).ok_or(FeedbackError::LogsUnavailable)?;
    tauri::async_runtime::spawn_blocking(move || {
        let logs = diagnostics::recent_logs(&dir).map_err(|_| FeedbackError::LogsUnavailable)?;
        let system = super::system::get_runtime_system_info();
        Ok(format!(
            "Lumina {} / {} {} / {}\n{}",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            system.os_version,
            std::env::consts::ARCH,
            logs
        ))
    })
    .await
    .map_err(|_| FeedbackError::LogsUnavailable)?
}

fn screenshot(encoded: &str) -> Result<Vec<u8>, FeedbackError> {
    use FeedbackError::InvalidImage;
    if encoded.len() > IMAGE_BYTES.div_ceil(3) * 4 {
        return Err(InvalidImage);
    }
    let bytes = STANDARD.decode(encoded).map_err(|_| InvalidImage)?;
    if bytes.len() > IMAGE_BYTES {
        return Err(InvalidImage);
    }
    let format = image::guess_format(&bytes).map_err(|_| InvalidImage)?;
    if !matches!(
        format,
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP
    ) {
        return Err(InvalidImage);
    }
    let mut decoder = ImageReader::with_format(Cursor::new(bytes), format)
        .into_decoder()
        .map_err(|_| InvalidImage)?;
    let (w, h) = decoder.dimensions();
    if w.max(h) > 8192 || u64::from(w) * u64::from(h) > 20_000_000 {
        return Err(InvalidImage);
    }
    let orientation = decoder.orientation().map_err(|_| InvalidImage)?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|_| InvalidImage)?;
    image.apply_orientation(orientation);
    // Flatten before resizing so hidden RGB values never become visible in the JPEG.
    if image.color().has_alpha() {
        let mut rgba = image.into_rgba8();
        for pixel in rgba.pixels_mut() {
            let alpha = u16::from(pixel[3]);
            for channel in &mut pixel.0[..3] {
                *channel = (255 - (255 - u16::from(*channel)) * alpha / 255) as u8;
            }
            pixel[3] = 255;
        }
        image = DynamicImage::ImageRgba8(rgba);
    }
    let rgb = if w.max(h) > 2048 {
        image.thumbnail(2048, 2048).into_rgb8()
    } else {
        image.into_rgb8()
    };
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 85)
        .encode_image(&rgb)
        .map_err(|_| InvalidImage)?;
    Ok(jpeg)
}

impl FeedbackDraft {
    fn validate(&self) -> Result<(), FeedbackError> {
        if self.message.trim().is_empty()
            || self.message.chars().count() > 2000
            || self.screenshots.len() > 3
        {
            return Err(FeedbackError::InvalidDraft);
        }
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn submit_feedback(
    app: AppHandle,
    draft: FeedbackDraft,
) -> Result<String, FeedbackError> {
    draft.validate()?;
    let destination = sentry::destination(option_env!("LUMINA_SENTRY_DSN"))?;
    let diagnostics = feedback_diagnostics(app).await?;
    let report =
        tauri::async_runtime::spawn_blocking(move || sentry::envelope(draft, &diagnostics))
            .await
            .map_err(|_| FeedbackError::InvalidImage)??;
    sentry::deliver(destination, report).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn reads_two_real_log_files_without_raw_fields_or_old_sessions() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let line = "2026-12-13T12:00:00.000Z";
        let data = |day, message: &str| {
            fs::write(
                dir.join(format!("lumina.log.2026-12-{day}")),
                format!("{line} {message}\n"),
            )
            .unwrap();
        };
        assert!(diagnostics::recent_logs(&dir).is_err());
        data(11, "WARN frontend: old");
        data(12, "\x1b[32mINFO\x1b[0m lumina_lib: session_id = secret");
        data(13, "ERROR frontend: prompt /private/photo token=secret");
        fs::write(
            dir.join("lumina.log.other"),
            format!("{line} WARN frontend: other"),
        )
        .unwrap();
        let preview = diagnostics::recent_logs(&dir).unwrap();
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(
            preview,
            format!("{line} INFO desktop window-created\n{line} ERROR frontend")
        );
    }

    #[test]
    fn screenshot_does_not_reveal_transparent_pixels_or_metadata() {
        let mut png = Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(4, 4, image::Rgba([255, 0, 0, 0]))
            .write_to(&mut png, ImageFormat::Png)
            .unwrap();
        let mut bytes = png.into_inner();
        bytes.extend_from_slice(b"private metadata");
        let jpeg = screenshot(&STANDARD.encode(bytes)).unwrap();
        assert!(!jpeg.windows(7).any(|v| v == b"private"));
        let rgb = image::load_from_memory(&jpeg).unwrap().into_rgb8();
        assert!(rgb.pixels().all(|p| p.0.iter().all(|v| *v > 250)));
        assert_eq!(screenshot("ZmFrZQ=="), Err(FeedbackError::InvalidImage));
    }

    #[test]
    fn rejects_empty_or_oversized_drafts() {
        let mut draft = FeedbackDraft {
            message: "  ".into(),
            screenshots: vec![],
        };
        assert_eq!(draft.validate(), Err(FeedbackError::InvalidDraft));
        draft.message = "test".into();
        draft.screenshots = vec![String::new(); 4];
        assert_eq!(draft.validate(), Err(FeedbackError::InvalidDraft));
    }
}
