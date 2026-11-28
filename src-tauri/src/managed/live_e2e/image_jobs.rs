use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use image::{Rgb, RgbImage};
use rusqlite::Connection;

use crate::commands::ai::{
    get_generate_image_job_with_env, submit_generate_image_job_with_env, ImageJobInput,
    JobRuntimeEnv, OutputScope, PublicJob,
};
use crate::managed::{ManagedError, ManagedState};

use super::{check, evidence, Config, ProbeResult};

pub struct ImageJobs {
    env: JobRuntimeEnv,
    pub scope: OutputScope,
}

impl ImageJobs {
    pub fn new(directory: &Path) -> Self {
        Self {
            env: JobRuntimeEnv {
                db_path: directory.join("projects.db"),
                app_data_dir: directory.into(),
                temp_dir: directory.join("tmp"),
                sync_timeout: Duration::from_secs(90),
                async_timeout: Duration::from_secs(90),
            },
            scope: OutputScope::Project { project_id: "e2e-scope".into() },
        }
    }

    pub fn keep_wal_open(&self) -> ProbeResult<Connection> {
        let connection = Connection::open(&self.env.db_path).map_err(|_| "could not open isolated SQLite")?;
        connection.pragma_update(None, "journal_mode", "WAL").map_err(|_| "could not enable SQLite WAL")?;
        // Keep a read snapshot open so job updates remain present in the WAL during the scan.
        connection.execute_batch("BEGIN; SELECT count(*) FROM sqlite_schema;")
            .map_err(|_| "could not retain a SQLite read snapshot")?;
        Ok(connection)
    }

    pub async fn submit(
        &self, state: &ManagedState, model: &str, prompt: &str, reference_images: Vec<String>,
    ) -> Result<String, ManagedError> {
        submit_generate_image_job_with_env(self.env.clone(), None, state, ImageJobInput {
            public_model_id: model.into(), prompt: prompt.into(), aspect_ratio: "1:1".into(),
            resolution: "1K".into(), reference_images, output_scope: self.scope.clone(),
            extra_params: None,
        }).await
    }

    pub async fn poll(&self, state: &ManagedState, id: &str) -> ProbeResult<PublicJob> {
        get_generate_image_job_with_env(self.env.clone(), None, state, id.into(), false)
            .await.map_err(super::managed_error)
    }

    pub async fn wait(&self, state: &ManagedState, id: &str) -> ProbeResult<PublicJob> {
        let deadline = Instant::now() + Duration::from_secs(240);
        loop {
            let job = self.poll(state, id).await?;
            if job.status != "running" {
                return Ok(job);
            }
            if job.recovery.is_some_and(|status| status.requires_manual_requery) {
                return Err("job reached manual requery state".into());
            }
            check(Instant::now() < deadline, "image polling deadline elapsed")?;
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
    }

    pub fn verify_result(&self, config: &Config, job: PublicJob) -> ProbeResult<String> {
        if let Some(error) = job.error { return Err(super::managed_error(error)); }
        check(job.status == "succeeded", "image job did not succeed")?;
        let value = job.local_path.ok_or("image job has no local path")?;
        let path = PathBuf::from(&value);
        let output = self.env.resolve_output_dir(&self.scope).map_err(super::managed_error)?;
        check(path.parent() == Some(output.as_path()), "image landed outside the original output scope")?;
        let filename = path.file_name().and_then(|name| name.to_str()).ok_or("image filename missing")?;
        check(!evidence::label_leak(config, filename), "image filename exposes an upstream term")?;
        let image = image::open(&path).map_err(|_| "local file could not be decoded")?;
        println!("image result decoded dimensions={}x{} output_scope=project white_label_filename=true",
            image.width(), image.height());
        Ok(value)
    }

    pub fn fixture_reference(&self) -> ProbeResult<String> {
        let path = self.env.app_data_dir.join("reference.png");
        RgbImage::from_pixel(192, 192, Rgb([18, 65, 212]))
            .save(&path).map_err(|_| "could not save second reference image")?;
        path.into_os_string().into_string().map_err(|_| "invalid reference path".into())
    }

    pub fn persisted_handle(&self, id: &str) -> ProbeResult<(String, String)> {
        let conn = Connection::open(&self.env.db_path).map_err(|_| "could not open job table")?;
        conn.query_row(
            "SELECT external_task_id, output_scope FROM ai_generation_jobs
             WHERE job_id = ?1 AND resumable = 1 AND external_task_id IS NOT NULL",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).map_err(|_| "resumable task handle absent".into())
    }

    pub fn verify_terminal_record(&self, id: &str, scope: &str, status: &str) -> ProbeResult<()> {
        let conn = Connection::open(&self.env.db_path).map_err(|_| "could not open job table")?;
        let valid: bool = conn.query_row(
            "SELECT output_scope = ?2 AND status = ?3 AND external_task_id IS NULL
                AND external_task_meta_json IS NULL FROM ai_generation_jobs WHERE job_id = ?1",
            [id, scope, status],
            |row| row.get(0),
        ).map_err(|_| "terminal job record absent")?;
        check(valid, "terminal job did not retain its scope and retire its upstream handle")
    }
}
