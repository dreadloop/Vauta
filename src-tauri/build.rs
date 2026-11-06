fn main() {
    println!("cargo:rerun-if-changed=icons/icon.icns");
    println!("cargo:rerun-if-changed=icons/icon.png");
    println!("cargo:rerun-if-changed=capabilities");
    println!("cargo:rerun-if-changed=capabilities-e2e");

    // Production loads only the narrow capability in capabilities/. The desktop
    // suite emits its own events from the webview, so the build also loads the
    // test-only capability in capabilities-e2e/ when the e2e feature is enabled.
    let pattern = if std::env::var_os("CARGO_FEATURE_E2E").is_some() {
        "./capabilities*/**/*"
    } else {
        "./capabilities/**/*"
    };
    let attributes = tauri_build::Attributes::new().capabilities_path_pattern(pattern);
    if let Err(error) = tauri_build::try_build(attributes) {
        panic!("{error:#}");
    }
}
