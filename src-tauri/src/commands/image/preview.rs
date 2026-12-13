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

pub(super) fn preview_source_decoder(bytes: &[u8]) -> Result<impl ImageDecoder + '_, String> {
    ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|error| format!("Failed to guess image format: {error}"))?
        .into_decoder()
        .map_err(|error| format!("Failed to read image header: {error}"))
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
    fn preview_derivatives_preserve_rgba_and_trns_but_keep_opaque_jpeg() {
        use image::{DynamicImage, ImageDecoder, ImageFormat};

        let cases = [
            (png::ColorType::Rgb, vec![10, 20, 30], false, None),
            (png::ColorType::Rgba, vec![10, 20, 30, 128], false, Some(128)),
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
            let (preview, extension) = super::encode_preview_derivative(&source, (4, 2), has_alpha).unwrap();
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
