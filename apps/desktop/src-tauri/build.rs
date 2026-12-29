fn main() {
    println!("cargo:rerun-if-env-changed=AFAR_APP_URL");
    // App commands get permissions of their own (allow-pet-hits), granted in capabilities/.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&["pet_hits"])))
        .expect("tauri build");
}
