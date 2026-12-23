//! Shell-independent transfer queue, persistence, and engine adapter boundary (AGPL-3.0-only).
//!
//! Public repository builds use `engine_public.rs` (a clean AGPL-3.0-only adapter stub).
//! Official full releases compile with `--features proprietary-engine` against the author's
//! proprietary core transfer engine (`engine_private/`).

mod manager;
mod protocol;

#[cfg(feature = "proprietary-engine")]
#[path = "engine_private/mod.rs"]
mod engine;

#[cfg(not(feature = "proprietary-engine"))]
#[path = "engine_public.rs"]
mod engine;

pub use manager::TransferManager;

/// Rust's bundled musl libc archive omits the `renameat2` wrapper symbol even though
/// Linux exposes `SYS_renameat2` on supported architectures (x86_64/aarch64).
/// Provide a minimal syscall shim solely for `linux-musl` builds so `RENAME_NOREPLACE`
/// keeps its exact atomic non-overwriting kernel semantics.
///
/// # Safety
/// Caller must pass valid NUL-terminated C string pointers for `oldpath` and `newpath`,
/// matching the POSIX/Linux `renameat2(2)` contract.
#[cfg(all(target_os = "linux", target_env = "musl"))]
#[no_mangle]
pub unsafe extern "C" fn renameat2(
    olddirfd: libc::c_int,
    oldpath: *const libc::c_char,
    newdirfd: libc::c_int,
    newpath: *const libc::c_char,
    flags: libc::c_uint,
) -> libc::c_int {
    libc::syscall(
        libc::SYS_renameat2,
        olddirfd,
        oldpath,
        newdirfd,
        newpath,
        flags,
    ) as libc::c_int
}

#[cfg(all(test, target_os = "linux", target_env = "musl"))]
mod musl_compat_tests {
    use super::renameat2;
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    #[test]
    fn musl_renameat2_noreplace_prevents_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src.bin");
        let dst = dir.path().join("dst.bin");
        std::fs::write(&src, b"new").unwrap();
        std::fs::write(&dst, b"existing").unwrap();

        let src_c = CString::new(src.as_os_str().as_bytes()).unwrap();
        let dst_c = CString::new(dst.as_os_str().as_bytes()).unwrap();
        let rc = unsafe {
            renameat2(
                libc::AT_FDCWD,
                src_c.as_ptr(),
                libc::AT_FDCWD,
                dst_c.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        assert_eq!(rc, -1);
        assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::EEXIST));
        assert_eq!(std::fs::read(&dst).unwrap(), b"existing");
        assert_eq!(std::fs::read(&src).unwrap(), b"new");

        let target = dir.path().join("moved.bin");
        let target_c = CString::new(target.as_os_str().as_bytes()).unwrap();
        let ok = unsafe {
            renameat2(
                libc::AT_FDCWD,
                src_c.as_ptr(),
                libc::AT_FDCWD,
                target_c.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        assert_eq!(ok, 0);
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        assert!(!src.exists());
    }
}
