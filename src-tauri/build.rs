use std::fs;
use std::path::Path;

fn copy_dir_if_changed(source: &Path, destination: &Path) -> std::io::Result<()> {
    fs::create_dir_all(destination)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let src_path = entry.path();
        let dst_path = destination.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_if_changed(&src_path, &dst_path)?;
        } else {
            let needs_copy = match (fs::metadata(&src_path), fs::metadata(&dst_path)) {
                (Ok(src_meta), Ok(dst_meta)) => {
                    src_meta.len() != dst_meta.len()
                        || src_meta.modified().ok() != dst_meta.modified().ok()
                }
                _ => true,
            };
            if needs_copy {
                fs::copy(&src_path, &dst_path)?;
            }
        }
    }
    Ok(())
}

fn main() {
    let mpv_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../mpv-dev");
    let dll = mpv_dir.join("libmpv-2.dll");
    let yt_dlp_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join("yt-dlp");
    let yt_dlp_exe = yt_dlp_dir.join("yt-dlp.exe");
    let out_dir = std::path::PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR missing"));
    let profile_dir = out_dir
        .ancestors()
        .nth(3)
        .expect("could not locate Cargo profile directory");

    println!("cargo:rerun-if-changed={}", dll.display());
    println!("cargo:rerun-if-changed={}", yt_dlp_exe.display());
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
    copy_dir_if_changed(&yt_dlp_dir, &profile_dir.join("yt-dlp"))
        .expect("failed to copy bundled yt-dlp directory next to the executable");
    tauri_build::build()
}
