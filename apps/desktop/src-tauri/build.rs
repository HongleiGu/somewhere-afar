fn main() {
    println!("cargo:rerun-if-env-changed=AFAR_APP_URL");
    tauri_build::build()
}
