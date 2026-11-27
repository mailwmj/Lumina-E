use serde::Deserialize;
use std::fmt;

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(transparent)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl From<String> for Secret {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("***")
    }
}

#[cfg(test)]
mod tests {
    use super::Secret;

    #[test]
    fn secret_debug_redacts_value_and_expose_returns_raw() {
        let sentinel = "test-key-SENTINEL-8f3a9c21";
        let secret = Secret::new(sentinel);
        assert_eq!(format!("{:?}", secret), "***");
        assert!(!format!("{:?}", secret).contains(sentinel));
        assert_eq!(secret.expose(), sentinel);
    }
}
