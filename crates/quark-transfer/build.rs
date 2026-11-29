fn main() {
    println!("cargo:rerun-if-env-changed=QDL_REQUIRE_PROPRIETARY_ENGINE");
    println!("cargo:rerun-if-changed=src/engine_private/mod.rs");

    let require_proprietary = std::env::var("QDL_REQUIRE_PROPRIETARY_ENGINE")
        .map(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes"))
        .unwrap_or(false);
    let feature_enabled = std::env::var_os("CARGO_FEATURE_PROPRIETARY_ENGINE").is_some();

    if require_proprietary && !feature_enabled {
        panic!(
            "QDL_REQUIRE_PROPRIETARY_ENGINE=1 is set, but Cargo feature `proprietary-engine` is NOT enabled. \
             Official release builds must not silently fall back to the public stub."
        );
    }
    if feature_enabled && !std::path::Path::new("src/engine_private/mod.rs").is_file() {
        panic!(
            "Cargo feature `proprietary-engine` is enabled, but `crates/quark-transfer/src/engine_private/mod.rs` is missing. \
             Provide the private core engine source before building an official release."
        );
    }
}
