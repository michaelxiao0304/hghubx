fn main() {
    let out_dir = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    println!("cargo:rerun-if-env-changed=HGHUBX_DEFAULT_SOURCE_FILE");
    let package = match std::env::var_os("HGHUBX_DEFAULT_SOURCE_FILE") {
        Some(file) => {
            let path = std::fs::canonicalize(file).expect("default source file is missing");
            println!("cargo:rerun-if-changed={}", path.display());
            std::fs::read_to_string(path).expect("default source must be UTF-8")
        }
        None => String::new(),
    };
    std::fs::write(out_dir.join("default-source.json"), package).unwrap();
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref().ok() == Some("ios") {
        println!("cargo:rerun-if-changed=src/ios_duo_fold.m");
        println!("cargo:rerun-if-changed=src/ios_file_open.m");
        cc::Build::new()
            .file("src/ios_duo_fold.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_duo_fold");
        cc::Build::new()
            .file("src/ios_file_open.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_file_open");
    }
    tauri_build::build()
}
