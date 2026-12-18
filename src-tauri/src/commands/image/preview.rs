use super::encode_image_at_dimensions;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use serde::Serialize;
use std::io::Cursor;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateImagePreviewResult {
    pub preview_image_path: String,
    pub reference_image_path: String,
    pub aspect_ratio: String,
    pub source_has_alpha: bool,
}

const MAX_EDGE: u32 = 16_384;
const MAX_PIXELS: u64 = 8192 * 8192;
const MAX_DECODED_BYTES: u64 = MAX_PIXELS * 4;

pub(crate) fn decode_error(error: image::ImageError) -> String {
    match error {
        image::ImageError::Limits(error) => {
            let reason = if matches!(error.kind(), image::error::LimitErrorKind::DimensionError) {
                "dimensions"
            } else {
                "decoded-bytes"
            };
            super::source::resource_limit(reason)
        }
        _ => format!("image_decode_failed: {error}"),
    }
}

pub(crate) fn preview_source_decoder(bytes: &[u8]) -> Result<impl ImageDecoder + '_, String> {
    super::source::check_input_size(bytes.len())?;
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|error| format!("image_decode_failed: {error}"))?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_EDGE);
    limits.max_image_height = Some(MAX_EDGE);
    limits.max_alloc = Some(MAX_DECODED_BYTES);
    reader.limits(limits);
    let decoder = reader.into_decoder().map_err(decode_error)?;
    let (width, height) = decoder.dimensions();
    tracing::info!(
        target: "lumina_lib::commands::image",
        "canvas check size={}x{} bytes={} {}",
        width,
        height,
        bytes.len(),
        crate::crash::memory_snapshot()
    );
    // into_decoder() does not charge the output buffer against max_alloc.
    if u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(super::source::resource_limit("dimensions"));
    }
    if decoder.total_bytes() > MAX_DECODED_BYTES {
        return Err(super::source::resource_limit("decoded-bytes"));
    }
    Ok(decoder)
}

pub(super) fn encode_preview_derivative(
    image: &DynamicImage,
    dimensions: (u32, u32),
    source_has_alpha: bool,
) -> Result<(Vec<u8>, &'static str), String> {
    let (format, extension) = if source_has_alpha {
        (ImageFormat::Png, "png")
    } else {
        (ImageFormat::Jpeg, "jpg")
    };
    let bytes = encode_image_at_dimensions(image, dimensions, format, 90, true)?;
    Ok((bytes, extension))
}

#[cfg(test)]
mod tests {
    #[test]
    fn oversized_png_is_rejected_before_preview_decoding() {
        let mut bytes = Vec::new();
        // Use 1-bit PNGs so even an 8K source is cheap to create for a header check.
        for (width, height) in [(16_385u32, 1u32), (8193, 8192), (8192, 8192)] {
            bytes.clear();
            let mut encoder = png::Encoder::new(&mut bytes, width, height);
            encoder.set_depth(png::BitDepth::One);
            let mut writer = encoder.write_header().unwrap();
            let pixels = vec![0; (width.div_ceil(8) * height) as usize];
            writer.write_image_data(&pixels).unwrap();
            writer.finish().unwrap();
            if (width, height) == (8192, 8192) {
                assert!(super::preview_source_decoder(&bytes).is_ok());
                continue;
            }
            assert!(
                matches!(
                    super::preview_source_decoder(&bytes),
                    Err(ref reason) if reason == "image_resource_limit"
                ),
                "{width}x{height} was not rejected as an image resource limit"
            );
        }
    }

    #[test]
    fn preview_derivatives_preserve_rgba_and_trns_but_keep_opaque_jpeg() {
        use image::{DynamicImage, ImageDecoder, ImageFormat};

        let cases = [
            (png::ColorType::Rgb, vec![10, 20, 30], false, None),
            (
                png::ColorType::Rgba,
                vec![10, 20, 30, 128],
                false,
                Some(128),
            ),
            (png::ColorType::Rgb, vec![10, 20, 30], true, Some(0)),
        ];
        for (color, pixel, trns, expected_alpha) in cases {
            let mut source = Vec::new();
            let mut encoder = png::Encoder::new(&mut source, 8, 4);
            encoder.set_color(color);
            if trns {
                encoder.set_trns(vec![0, 10, 0, 20, 0, 30]);
            }
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(&pixel.repeat(32)).unwrap();
            writer.finish().unwrap();
            let (source, extension) = super::super::strip_image_metadata(&source).unwrap();
            assert_eq!(extension, "png");
            let decoder = super::preview_source_decoder(&source).unwrap();
            assert_eq!(decoder.dimensions(), (8, 4));
            let has_alpha = decoder.color_type().has_alpha();
            assert_eq!(has_alpha, expected_alpha.is_some());
            let source = DynamicImage::from_decoder(decoder).unwrap();
            let (preview, extension) =
                super::encode_preview_derivative(&source, (4, 2), has_alpha).unwrap();
            if let Some(alpha) = expected_alpha {
                assert_eq!(extension, "png");
                assert_eq!(image::guess_format(&preview).unwrap(), ImageFormat::Png);
                let preview = image::load_from_memory(&preview).unwrap().to_rgba8();
                assert_eq!(preview.dimensions(), (4, 2));
                assert!(preview.pixels().all(|pixel| pixel[3] == alpha));
            } else {
                assert_eq!(extension, "jpg");
                assert_eq!(image::guess_format(&preview).unwrap(), ImageFormat::Jpeg);
            }
        }
    }
}
