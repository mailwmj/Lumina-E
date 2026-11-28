use chrono::{Duration as ChronoDuration, Utc};
use reqwest::{header, Client, Method, Response, Url};
use serde_json::{json, Value};
use std::time::Duration;
use uuid::Uuid;

use super::{check, Config, ProbeResult, IMAGE_MODEL, TEXT_MODEL, UNAVAILABLE_IMAGE_MODEL};

pub struct Admin<'a> {
    config: &'a Config,
    client: Client,
    cookie: header::HeaderValue,
}

pub struct Fixture {
    pub name: String,
    pub users: [String; 2],
    pub initial_passwords: [String; 2],
    pub password: String,
    pub bad_key: String,
    pub enterprise: Option<u64>,
    pub user_ids: [u64; 2],
    pub image_model: u64,
    pub image_key: u64,
}

impl Fixture {
    pub fn new() -> Self {
        let name = format!("e2e-{}", Uuid::new_v4().simple());
        Self {
            users: [format!("{name}-a"), format!("{name}-b")],
            name,
            initial_passwords: [Uuid::new_v4().to_string(), Uuid::new_v4().to_string()],
            password: Uuid::new_v4().to_string(),
            bad_key: Uuid::new_v4().to_string(),
            enterprise: None,
            user_ids: [0; 2],
            image_model: 0,
            image_key: 0,
        }
    }
}

impl<'a> Admin<'a> {
    pub async fn login(config: &'a Config) -> ProbeResult<Self> {
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|_| "could not build control-plane probe client")?;
        let response = client
            .post(config.control.join("/api/v1/admin/auth/login").unwrap())
            .header("X-Requested-With", "tranapi-admin")
            .json(&json!({
                "username": config.admin_username,
                "password": config.admin_password,
            }))
            .send()
            .await
            .map_err(|_| "admin login transport error")?;
        println!("control POST /api/v1/admin/auth/login HTTP {}", response.status().as_u16());
        check(response.status().as_u16() == 200, "admin credentials rejected")?;
        let cookie = response
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok()?.split(';').next())
            .find(|value| value.starts_with("tranapi_admin_session="))
            .ok_or("admin session cookie absent")?;
        let mut cookie = header::HeaderValue::from_str(cookie).map_err(|_| "invalid admin cookie")?;
        cookie.set_sensitive(true);
        Ok(Self { config, client, cookie })
    }

    async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        access: Option<&str>,
    ) -> ProbeResult<Response> {
        let url: Url = self.config.control.join(path).map_err(|_| "invalid control-plane path")?;
        let mut request = self.client.request(method.clone(), url);
        if path.starts_with("/api/v1/admin/") {
            request = request
                .header("X-Requested-With", "tranapi-admin")
                .header(header::COOKIE, self.cookie.clone());
        }
        if let Some(access) = access {
            request = request.bearer_auth(access);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.map_err(|_| format!("{method} {} transport error", path.split('?').next().unwrap()))?;
        println!("control {method} {} HTTP {}", path.split('?').next().unwrap(), response.status().as_u16());
        Ok(response)
    }

    pub async fn admin(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        expected: u16,
    ) -> ProbeResult<Value> {
        let response = self.request(method, &format!("/api/v1/admin{path}"), body, None).await?;
        let actual = response.status().as_u16();
        if actual != expected {
            return Err(format!("admin HTTP {actual}, expected {expected}"));
        }
        if expected == 204 {
            return Ok(Value::Null);
        }
        response.json().await.map_err(|_| "invalid admin JSON".into())
    }

    pub async fn setup(&self, fixture: &mut Fixture) -> ProbeResult<()> {
        let enterprise = self.admin(Method::POST, "/enterprises", Some(json!({
            "name": fixture.name, "code": fixture.name,
            "expires_at": (Utc::now() + ChronoDuration::days(1)).to_rfc3339(),
        })), 201).await?;
        let enterprise_id = id(&enterprise["enterprise"])?;
        fixture.enterprise = Some(enterprise_id);
        let users: Vec<Value> = fixture.users.iter().enumerate().map(|(index, username)| json!({
            "enterprise_id": enterprise_id, "username": username, "display_name": username,
            "password": fixture.initial_passwords[index], "must_change_password": index == 0,
        })).collect();
        let created = self.admin(Method::POST, "/users/batch", Some(json!(users)), 201).await?;
        for (index, username) in fixture.users.iter().enumerate() {
            let users = rows(&created, "users")?;
            let user = users.iter().find(|user| user["username"] == *username).ok_or("created user absent")?;
            fixture.user_ids[index] = id(user)?;
        }

        let image = self.provider(fixture, "image", "openai_image_async", &self.config.image_base).await?;
        let text = self.provider(fixture, "text", "openai_chat", &self.config.text_base).await?;

        for (public_id, provider, model, profile) in [
            (IMAGE_MODEL, image, super::UPSTREAM_IMAGE, image_profile(false)),
            (UNAVAILABLE_IMAGE_MODEL, image, super::UPSTREAM_502, image_profile(true)),
            (TEXT_MODEL, text, self.config.text_model.as_str(), json!({"reasoning_param": "thinking"})),
        ] {
            let is_image = provider == image;
            let model = self.admin(Method::POST, "/models", Some(json!({
                "public_model_id": public_id, "display_name": public_id,
                "provider_id": provider, "upstream_model_id": model, "group_code": fixture.name,
                "capability": if is_image { "image" } else { "text" },
                "supports_edit": is_image, "max_reference_images": if is_image { 2 } else { 0 },
                "supports_tools": !is_image, "request_profile": profile,
                "options": if is_image { json!({
                    "aspect_ratios": ["1:1"], "resolutions": ["1K"],
                    "default_aspect_ratio": "1:1", "default_resolution": "1K",
                }) } else { Value::Null },
                "reasoning_efforts": if is_image { Value::Null } else { json!(["low", "high"]) },
                "enabled": true,
            })), 201).await?;
            if public_id == IMAGE_MODEL {
                fixture.image_model = id(&model["model"])?;
            }
        }

        for (provider, key) in [(image, &self.config.image_key), (text, &self.config.text_key)] {
            let assigned = self.admin(Method::POST, "/keys", Some(json!({
                "enterprise_id": enterprise_id, "user_id": fixture.user_ids[0],
                "provider_id": provider, "group_code": fixture.name, "api_key": key,
            })), 201).await?;
            if provider == image {
                fixture.image_key = id(&assigned["key"])?;
            }
        }
        Ok(())
    }

    async fn provider(&self, fixture: &Fixture, suffix: &str, adapter: &str, url: &Url) -> ProbeResult<u64> {
        let code = format!("{}-{suffix}", fixture.name);
        let body = self.admin(Method::POST, "/providers", Some(json!({
            "code": code, "name": code, "adapter_type": adapter,
            "base_url": url, "auth_type": "bearer", "status": "active",
        })), 201).await?;
        id(&body["provider"])
    }

    pub async fn set_user_status(&self, id: u64, status: &str) -> ProbeResult<()> {
        let result = self.admin(Method::PATCH, &format!("/users/{id}"), Some(json!({"status": status})), 200).await?;
        check(result["user"]["status"] == status, "user status not confirmed")
    }

    pub async fn set_image_key(&self, id: u64, key: &str) -> ProbeResult<()> {
        self.admin(Method::PATCH, &format!("/keys/{id}"), Some(json!({"api_key": key})), 200).await?;
        Ok(())
    }

    pub async fn set_image_model(&self, id: u64, model: &str) -> ProbeResult<()> {
        self.admin(Method::PATCH, &format!("/models/{id}"), Some(json!({"upstream_model_id": model})), 200).await?;
        Ok(())
    }

    pub async fn cleanup(&self, fixture: &Fixture, access: Option<&str>) -> ProbeResult<()> {
        let mut failures = Vec::new();
        let mut enterprise = fixture.enterprise;
        if enterprise.is_none() {
            match self.admin(Method::GET, "/enterprises", None, 200).await.and_then(|value| {
                rows(&value, "enterprises")?.iter().find(|row| row["code"] == fixture.name).map(id).transpose()
            }) {
                Ok(found) => enterprise = found,
                Err(error) => failures.push(error),
            }
        }
        if let Some(enterprise_id) = enterprise {
            record(&mut failures, self.admin(Method::PATCH, &format!("/enterprises/{enterprise_id}"),
                Some(json!({"status": "suspended"})), 200).await.and_then(|value|
                    check(value["enterprise"]["status"] == "suspended", "enterprise suspension not confirmed")));
            if let Some(access) = access {
                let response = self.request(Method::GET, "/api/v1/client/runtime-config", None, Some(access)).await;
                record(&mut failures, response.and_then(|response|
                    check(response.status().as_u16() == 403, "cleanup runtime-config did not return 403")));
            } else {
                failures.push("cleanup runtime-config could not be authenticated before suspension".into());
            }

            for (collection, operation) in [("keys", "revoke"), ("users", "disable")] {
                match self.admin(Method::GET, &format!("/{collection}?enterprise_id={enterprise_id}"), None, 200).await {
                    Ok(body) => match rows(&body, collection) {
                        Ok(items) => for item in items {
                            // The enterprise is unique to this invocation.
                            if item["enterprise_id"].as_u64() != Some(enterprise_id) { continue; }
                            let result = match id(item) {
                                Ok(id) if operation == "revoke" => self.admin(Method::POST,
                                    &format!("/keys/{id}/revoke"), None, 200).await.and_then(|value|
                                        check(value["key"]["status"] == "revoked", "key revocation not confirmed")),
                                Ok(id) => self.set_user_status(id, "disabled").await,
                                Err(error) => Err(error),
                            };
                            record(&mut failures, result);
                        },
                        Err(error) => failures.push(error),
                    },
                    Err(error) => failures.push(error),
                }
            }
        }

        match self.admin(Method::GET, "/providers", None, 200).await {
            Ok(body) => match rows(&body, "providers") {
                Ok(items) => for item in items.iter().filter(|item|
                    ["image", "text"].iter().any(|suffix| item["code"] == format!("{}-{suffix}", fixture.name))) {
                    let provider = match id(item) {
                        Ok(id) => id,
                        Err(error) => { failures.push(error); continue; }
                    };
                    match self.admin(Method::GET, &format!("/models?provider_id={provider}"), None, 200).await {
                        Ok(models) => match rows(&models, "models") {
                            Ok(models) => for model in models.iter().filter(|model| model["provider_id"].as_u64() == Some(provider)) {
                                match id(model) {
                                    Ok(id) => record(&mut failures, self.admin(Method::DELETE,
                                        &format!("/models/{id}"), None, 204).await.map(|_| ())),
                                    Err(error) => failures.push(error),
                                }
                            },
                            Err(error) => failures.push(error),
                        },
                        Err(error) => failures.push(error),
                    }
                    record(&mut failures, self.admin(Method::PATCH, &format!("/providers/{provider}"),
                        Some(json!({"status": "disabled"})), 200).await.and_then(|value|
                            check(value["provider"]["status"] == "disabled", "provider disablement not confirmed")));
                },
                Err(error) => failures.push(error),
            },
            Err(error) => failures.push(error),
        }

        record(&mut failures, self.admin(Method::POST, "/auth/logout", None, 204).await.map(|_| ()));
        check(failures.is_empty(), &failures.join(" | "))
    }
}

fn image_profile(high_quality: bool) -> Value {
    json!({
        "quality": if high_quality { "high" } else { "omit" },
        "size_mode": "tier",
        "allowed_size_tiers": if high_quality { vec!["1K", "2K", "4K"] } else { vec!["512", "1K", "2K", "4K"] },
        "send_ratio": true, "response_format": "url", "async_mode": true,
        "supports_reference_images": true,
    })
}

fn id(value: &Value) -> ProbeResult<u64> {
    value["id"].as_u64().ok_or_else(|| "numeric resource ID missing".into())
}

fn rows<'a>(value: &'a Value, name: &str) -> ProbeResult<&'a [Value]> {
    value[name].as_array().map(Vec::as_slice).ok_or_else(|| "resource list missing".into())
}

fn record(failures: &mut Vec<String>, result: ProbeResult<()>) {
    if let Err(error) = result { failures.push(error); }
}
