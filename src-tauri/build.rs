fn main() {
    let mpv_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../mpv-dev");
    let dll = mpv_dir.join("libmpv-2.dll");
    let yt_dlp = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join("yt-dlp.exe");
    let out_dir = std::path::PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR missing"));
    let profile_dir = out_dir
        .ancestors()
        .nth(3)
        .expect("could not locate Cargo profile directory");

    println!("cargo:rerun-if-changed={}", dll.display());
    println!("cargo:rerun-if-changed={}", yt_dlp.display());
    println!("cargo:rustc-link-search=native={}", mpv_dir.display());
    std::fs::copy(&dll, profile_dir.join("libmpv-2.dll"))
        .expect("failed to copy libmpv-2.dll next to the executable");
    std::fs::copy(&yt_dlp, profile_dir.join("yt-dlp.exe"))
        .expect("failed to copy yt-dlp.exe next to the executable");
    tauri_build::build()
}
