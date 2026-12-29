//! Прослойка csrc/av.c и статические libav* (их собирает rust/libav/build.sh).
//! LIBAV_DIR — папка с исходниками FFmpeg, собранными под нужную цель.
use std::{env, path::Path, path::PathBuf};

fn main() {
    for f in ["csrc/av.c", "csrc/vod.c"] { println!("cargo:rerun-if-changed={f}"); }
    println!("cargo:rerun-if-env-changed=LIBAV_DIR");
    let dir = PathBuf::from(env::var("LIBAV_DIR").expect("LIBAV_DIR: папка с libav под эту цель, см. rust/libav/build.sh"));
    let mut cc = cc::Build::new();
    cc.file("csrc/av.c").include(&dir).std("c11").warnings(false);
    if env::var("CARGO_CFG_TARGET_ENV").unwrap() == "msvc" { cc.flag("/utf-8"); }
    cc.compile("tsav");
    for l in ["avformat", "avcodec", "swresample", "avutil"] {
        let lib = dir.join(format!("lib{l}"));
        assert!(Path::new(&lib.join(format!("lib{l}.a"))).exists(), "нет {}", lib.display());
        println!("cargo:rustc-link-search=native={}", lib.display());
        println!("cargo:rustc-link-lib=static:-bundle={l}");
    }
    if env::var("CARGO_CFG_TARGET_OS").unwrap() == "android" { println!("cargo:rustc-link-lib=m"); }
    if env::var("CARGO_CFG_TARGET_OS").unwrap() == "windows" { for l in ["bcrypt", "user32", "ole32"] { println!("cargo:rustc-link-lib={l}"); } }
}
