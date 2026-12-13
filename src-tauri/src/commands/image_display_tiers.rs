use std::io::Cursor;
use std::time::Instant;

use image::{DynamicImage, ImageFormat, ImageReader};
use serde::Serialize;
use tauri::AppHandle;
use tracing::info;

use super::image::{
    encode_image_at_dimensions, persist_image_bytes, reference_derivative_policy,
    resize_image_fast, resolve_source_bytes,
};

const IMAGE_DISPLAY_TIER_EDGES: [u32; 3] = [512, 1_024, 2_048];
const IMAGE_DISPLAY_TIER_MIN_SOURCE_RATIO: f64 = 1.25;
const IMAGE_DISPLAY_TIER_JPEG_QUALITY: u8 = 88;
const IMAGE_DISPLAY_TIER_REUSE_EDGE: u32 = 1_024;
const IMAGE_DISPLAY_TIER_REUSE_MIN_LONG_EDGE: u32 = 768;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageDisplayTier {
    pub edge: u32,
    pub path: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateImageDisplayTiersResult {
    pub tiers: Vec<ImageDisplayTier>,
    pub top_width: u32,
    pub top_height: u32,
}

fn image_dimensions_from_bytes(bytes: &[u8]) -> Result<(u32, u32), String> {
    let (width, height) = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|error| format!("Failed to guess image format: {}", error))?
        .into_dimensions()
        .map_err(|error| format!("Failed to parse image dimensions: {}", error))?;
    Ok((width.max(1), height.max(1)))
}

fn image_display_tier_dimensions(width: u32, height: u32, edge: u32) -> (u32, u32) {
    let width = width.max(1);
    let height = height.max(1);
    let long_edge = width.max(height);
    let short_edge_target =
        (f64::from(width.min(height)) * f64::from(edge) / f64::from(long_edge)).round() as u32;
    let short_edge = short_edge_target.max(1);
    if width >= height {
        (edge, short_edge)
    } else {
        (short_edge, edge)
    }
}

fn plan_image_display_tiers(width: u32, height: u32) -> Vec<(u32, (u32, u32))> {
    let long_edge = width.max(1).max(height.max(1));
    IMAGE_DISPLAY_TIER_EDGES
        .iter()
        .copied()
        .filter(|edge| {
            f64::from(long_edge) > f64::from(*edge) * IMAGE_DISPLAY_TIER_MIN_SOURCE_RATIO
        })
        .map(|edge| (edge, image_display_tier_dimensions(width, height, edge)))
        .collect()
}

struct ReusedImageDisplayTier {
    edge: u32,
    path: String,
    dimensions: (u32, u32),
    image: DynamicImage,
}

fn resolve_reused_image_display_tier(
    plan: &[(u32, (u32, u32))],
    reuse_preview: Option<&(String, Vec<u8>)>,
    source_has_alpha: bool,
) -> Option<ReusedImageDisplayTier> {
    // A legacy preview may be JPEG even if the source has transparency.
    if source_has_alpha {
        return None;
    }
    let (path, bytes) = reuse_preview?;
    if !plan.iter().any(|(edge, _)| *edge == IMAGE_DISPLAY_TIER_REUSE_EDGE) {
        return None;
    }
    let (width, height) = image_dimensions_from_bytes(bytes).ok()?;
    let long_edge = width.max(height);
    if long_edge <= IMAGE_DISPLAY_TIER_REUSE_MIN_LONG_EDGE
        || long_edge > IMAGE_DISPLAY_TIER_REUSE_EDGE
    {
        return None;
    }
    Some(ReusedImageDisplayTier {
        edge: IMAGE_DISPLAY_TIER_REUSE_EDGE,
        path: path.clone(),
        dimensions: (width, height),
        image: image::load_from_memory(bytes).ok()?,
    })
}

struct EncodedImageDisplayTier {
    edge: u32,
    dimensions: (u32, u32),
    bytes: Vec<u8>,
    extension: &'static str,
}

fn resize_image_display_tier(source: &DynamicImage, dimensions: (u32, u32)) -> DynamicImage {
    DynamicImage::ImageRgba8(resize_image_fast(source, dimensions.0, dimensions.1).unwrap_or_else(
        |_| {
            source
                .resize_exact(
                    dimensions.0,
                    dimensions.1,
                    image::imageops::FilterType::Triangle,
                )
                .to_rgba8()
        },
    ))
}

fn encode_image_display_tiers(
    source: &DynamicImage,
    plan: &[(u32, (u32, u32))],
    mut reused: Option<ReusedImageDisplayTier>,
) -> Result<Vec<EncodedImageDisplayTier>, String> {
    let format = if source.color().has_alpha() {
        ImageFormat::Png
    } else {
        ImageFormat::Jpeg
    };
    let extension = if format == ImageFormat::Png { "png" } else { "jpg" };
    let mut encoded: Vec<Option<EncodedImageDisplayTier>> =
        plan.iter().map(|_| None).collect();
    // Descending so every tier is resized from the previous, larger image.
    let mut current: Option<DynamicImage> = None;

    for (index, (edge, dimensions)) in plan.iter().enumerate().rev() {
        if reused.as_ref().map(|tier| tier.edge) == Some(*edge) {
            if let Some(tier) = reused.take() {
                current = Some(tier.image);
            }
            continue;
        }

        let resized = resize_image_display_tier(current.as_ref().unwrap_or(source), *dimensions);
        let bytes = encode_image_at_dimensions(
            &resized,
            *dimensions,
            format,
            IMAGE_DISPLAY_TIER_JPEG_QUALITY,
            true,
        )?;
        current = Some(resized);
        encoded[index] = Some(EncodedImageDisplayTier {
            edge: *edge,
            dimensions: *dimensions,
            bytes,
            extension,
        });
    }

    Ok(encoded.into_iter().flatten().collect())
}

#[tauri::command]
pub async fn create_image_display_tiers(
    app: AppHandle,
    source: String,
    reuse_preview: Option<String>,
    project_id: Option<String>,
) -> Result<CreateImageDisplayTiersResult, String> {
    let started = Instant::now();
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err("Image source is empty".to_string());
    }

    let reuse_preview = match reuse_preview.map(|value| value.trim().to_string()) {
        Some(preview) if !preview.is_empty() && preview != trimmed => {
            match resolve_source_bytes(&preview).await {
                Ok((bytes, _extension)) => Some((preview, bytes)),
                Err(_) => None,
            }
        }
        _ => None,
    };
    let (bytes, _extension) = resolve_source_bytes(trimmed).await?;
    let app = app.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let image = image::load_from_memory(&bytes)
            .map_err(|error| format!("Failed to decode image: {}", error))?;
        let width = image.width().max(1);
        let height = image.height().max(1);
        let plan = plan_image_display_tiers(width, height);

        let reference_policy = reference_derivative_policy();
        let (top_width, top_height) = if reference_policy.should_transform(
            bytes.len(),
            width,
            height,
        ) {
            reference_policy.target_dimensions(width, height)
        } else {
            (width, height)
        };

        let reused = resolve_reused_image_display_tier(
            &plan,
            reuse_preview.as_ref(),
            image.color().has_alpha(),
        );
        let reused_tier = reused.as_ref().map(|tier| ImageDisplayTier {
            edge: tier.edge,
            path: tier.path.clone(),
            width: tier.dimensions.0,
            height: tier.dimensions.1,
        });
        let encoded = encode_image_display_tiers(&image, &plan, reused)?;

        let mut tiers = Vec::with_capacity(encoded.len() + 1);
        for tier in encoded {
            let path = persist_image_bytes(
                &app,
                &tier.bytes,
                tier.extension,
                project_id.as_deref(),
            )?;
            tiers.push(ImageDisplayTier {
                edge: tier.edge,
                path,
                width: tier.dimensions.0,
                height: tier.dimensions.1,
            });
        }
        if let Some(reused_tier) = reused_tier {
            tiers.push(reused_tier);
        }
        tiers.sort_by_key(|tier| tier.edge);

        info!(
            "create_image_display_tiers done: source={}x{}, top={}x{}, tiers={}, total={}ms",
            width,
            height,
            top_width,
            top_height,
            tiers.len(),
            started.elapsed().as_millis()
        );

        Ok(CreateImageDisplayTiersResult {
            tiers,
            top_width,
            top_height,
        })
    })
    .await
    .map_err(|error| format!("create_image_display_tiers task failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::{
        encode_image_display_tiers, image_display_tier_dimensions, plan_image_display_tiers,
        resolve_reused_image_display_tier,
    };
    use image::{DynamicImage, GenericImageView, Rgb, RgbImage, Rgba, RgbaImage};
    use std::io::Cursor;

    #[tokio::test]
    async fn generated_rgba_png_survives_download_strip_and_display_tiers() {
        use crate::commands::image::download_and_persist_generated_image;
        use crate::managed::{Adapter, AuthType, Route, Secret};
        use std::time::Duration;

        let sentinel = "upstream.invalid-SENTINEL-82e95";
        let mut server = mockito::Server::new_async().await;
        let route = Route {
            revision: "rev-test".into(),
            key_id: None,
            adapter: Adapter::OpenaiImage,
            base_url: url::Url::parse(&server.url()).unwrap(),
            auth: AuthType::Bearer,
            api_key: Secret::new("test-key-SENTINEL-82e95"),
            upstream_model_id: "studio-wire".into(),
            extra_headers: vec![],
            request_profile: serde_json::json!({}),
        };
        let (width, height) = (2700, 900);
        let pixels = RgbaImage::from_fn(width, height, |x, _| {
            Rgba([10, 20, 30, [0, 128, 255][(3 * x / width) as usize]])
        });
        let mut png_bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut png_bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.add_text_chunk("Comment".into(), sentinel.into()).unwrap();
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(pixels.as_raw()).unwrap();
        writer.finish().unwrap();
        let download = server.mock("GET", "/result.png").with_status(200)
            .with_header("content-type", "image/png").with_body(png_bytes)
            .expect(1).create_async().await;
        let dir = std::env::temp_dir().join(format!("g1-alpha-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let path = download_and_persist_generated_image(
            &route, &format!("{}/result.png", server.url()), dir.clone(), "studio-test", "test-job",
            Duration::from_secs(10),
        ).await.unwrap();
        download.assert_async().await;
        assert!(path.ends_with(".png") && !path.contains(sentinel));
        let original = std::fs::read(&path).unwrap();
        assert!(!original.windows(sentinel.len()).any(|bytes| bytes == sentinel.as_bytes()));
        assert_eq!(image::guess_format(&original).unwrap(), image::ImageFormat::Png);
        let image = image::load_from_memory(&original).unwrap();
        assert_eq!(image.to_rgba8(), pixels);

        let plan = plan_image_display_tiers(width, height);
        let tiers = encode_image_display_tiers(&image, &plan, None).unwrap();
        assert_eq!(tiers.iter().map(|tier| tier.edge).collect::<Vec<_>>(), [512, 1024, 2048]);
        for tier in tiers {
            assert_eq!(tier.extension, "png");
            let path = dir.join(format!("{}.{}", tier.edge, tier.extension));
            std::fs::write(&path, tier.bytes).unwrap();
            let bytes = std::fs::read(path).unwrap();
            assert_eq!(image::guess_format(&bytes).unwrap(), image::ImageFormat::Png);
            let decoded = image::load_from_memory(&bytes).unwrap().to_rgba8();
            let (w, h) = decoded.dimensions();
            for (x, alpha) in [(w / 6, 0), (w / 2, 128), (5 * w / 6, 255)] {
                assert_eq!(decoded.get_pixel(x, h / 2)[3], alpha, "{} tier", tier.edge);
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn display_tiers_are_planned_only_when_the_source_is_large_enough() {
        assert_eq!(
            plan_image_display_tiers(2_000, 2_000),
            vec![(512, (512, 512)), (1_024, (1_024, 1_024))]
        );
        assert!(plan_image_display_tiers(600, 600).is_empty());
        assert_eq!(
            plan_image_display_tiers(1_200, 1_200),
            vec![(512, (512, 512))]
        );
    }

    #[test]
    fn display_tier_dimensions_keep_the_source_aspect_ratio() {
        assert_eq!(
            plan_image_display_tiers(5_000, 2_500),
            vec![
                (512, (512, 256)),
                (1_024, (1_024, 512)),
                (2_048, (2_048, 1_024)),
            ]
        );
        assert_eq!(image_display_tier_dimensions(2_500, 5_000, 1_024), (512, 1_024));
        assert_eq!(image_display_tier_dimensions(1_000, 999, 512), (512, 511));
    }

    #[test]
    fn display_tiers_keep_transparency_as_png_and_use_jpeg_otherwise() {
        let transparent =
            DynamicImage::ImageRgba8(RgbaImage::from_pixel(1_200, 600, Rgba([10, 20, 30, 0])));
        let transparent_tiers =
            encode_image_display_tiers(&transparent, &[(512, (512, 256))], None).unwrap();
        assert_eq!(transparent_tiers.len(), 1);
        assert_eq!(transparent_tiers[0].extension, "png");
        assert!(transparent_tiers[0].bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

        let opaque = DynamicImage::ImageRgb8(RgbImage::from_pixel(1_200, 600, Rgb([10, 20, 30])));
        let opaque_tiers = encode_image_display_tiers(&opaque, &[(512, (512, 256))], None).unwrap();
        assert_eq!(opaque_tiers.len(), 1);
        assert_eq!(opaque_tiers[0].extension, "jpg");
        assert!(opaque_tiers[0].bytes.starts_with(&[0xFF, 0xD8]));
    }

    #[test]
    fn display_tiers_resize_each_step_from_the_previous_larger_tier() {
        let source = DynamicImage::ImageRgb8(RgbImage::from_pixel(2_000, 1_000, Rgb([90, 120, 150])));
        let plan = vec![(512, (512, 256)), (1_024, (1_024, 512))];
        let tiers = encode_image_display_tiers(&source, &plan, None).unwrap();

        assert_eq!(tiers.len(), 2);
        let dimensions: Vec<(u32, u32)> = tiers
            .iter()
            .map(|tier| {
                image::load_from_memory(&tier.bytes)
                    .unwrap()
                    .dimensions()
            })
            .collect();
        assert_eq!(dimensions, vec![(512, 256), (1_024, 512)]);
        assert_eq!(tiers.iter().map(|tier| tier.edge).collect::<Vec<_>>(), vec![512, 1_024]);
    }

    #[test]
    fn display_tiers_reuse_a_preview_that_already_matches_the_1024_tier() {
        let mut preview = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(RgbaImage::from_pixel(1_000, 500, Rgba([1, 2, 3, 255])))
            .write_to(&mut preview, image::ImageFormat::Png)
            .unwrap();
        let preview = ("/preview.png".to_string(), preview.into_inner());
        let plan = plan_image_display_tiers(2_000, 1_000);

        let reused = resolve_reused_image_display_tier(&plan, Some(&preview), false).unwrap();
        assert_eq!(reused.edge, 1_024);
        assert_eq!(reused.path, "/preview.png");
        assert_eq!(reused.dimensions, (1_000, 500));
        assert!(
            resolve_reused_image_display_tier(&[(512, (512, 256))], Some(&preview), false).is_none()
        );
    }

    #[test]
    fn display_tiers_skip_preview_reuse_for_transparent_sources_and_keep_alpha() {
        let mut preview = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(RgbImage::from_pixel(1_000, 500, Rgb([9, 9, 9])))
            .write_to(&mut preview, image::ImageFormat::Jpeg)
            .unwrap();
        let preview = ("/preview.jpg".to_string(), preview.into_inner());
        let source =
            DynamicImage::ImageRgba8(RgbaImage::from_pixel(2_000, 1_000, Rgba([10, 20, 30, 0])));
        let plan = plan_image_display_tiers(2_000, 1_000);

        assert!(resolve_reused_image_display_tier(&plan, Some(&preview), true).is_none());

        let tiers = encode_image_display_tiers(&source, &plan, None).unwrap();
        assert_eq!(tiers.len(), 2);
        for tier in &tiers {
            assert_eq!(tier.extension, "png");
            let decoded = image::load_from_memory(&tier.bytes).unwrap();
            assert!(decoded.color().has_alpha());
            assert_eq!(decoded.to_rgba8().get_pixel(0, 0)[3], 0);
        }
    }
}
