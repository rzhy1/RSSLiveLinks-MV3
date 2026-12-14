use wasm_bindgen::prelude::*;

/// Returns the legacy-compatible source hash used by existing Feed records.
#[wasm_bindgen]
pub fn source_hash(text: &str) -> String {
    rssll_core::source_hash(text)
}

/// Exposes a stable adapter version for startup diagnostics and parity checks.
#[wasm_bindgen]
pub fn core_version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

#[cfg(test)]
mod tests {
    use super::{core_version, source_hash};

    #[test]
    fn adapter_delegates_to_the_shared_core() {
        assert_eq!(source_hash("abc"), "sync_17862_3");
        assert_eq!(core_version(), "0.1.0");
    }
}
