use std::fs;
use std::path::Path;

fn main() {
    let mpv_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../mpv-dev");
    let dll = mpv_dir.join("libmpv-2.dll");
    let out_dir = std::path::PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR missing"));
    let profile_dir = out_dir
        .ancestors()
        .nth(3)
        .expect("could not locate Cargo profile directory");

    println!("cargo:rerun-if-changed={}", dll.display());
    println!("cargo:rustc-link-search=native={}", mpv_dir.display());
    let dst_dll = profile_dir.join("libmpv-2.dll");
    let copy_dll = match (fs::metadata(&dll), fs::metadata(&dst_dll)) {
        (Ok(src_meta), Ok(dst_meta)) => {
            src_meta.len() != dst_meta.len()
                || src_meta.modified().ok() != dst_meta.modified().ok()
        }
        _ => true,
    };
    if copy_dll {
        fs::copy(&dll, dst_dll).expect("failed to copy libmpv-2.dll next to the executable");
    }
    tauri_build::build()
}
