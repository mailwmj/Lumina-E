use std::env;

fn main() {
    println!(
        "cargo:rustc-env=LUMINA_TARGET_TRIPLE={}",
        env::var("TARGET").expect("Cargo TARGET is unavailable")
    );
    println!("cargo:rerun-if-env-changed=LUMINA_CONTROL_PLANE_URL");
    tauri_build::build()
}
