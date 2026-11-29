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
