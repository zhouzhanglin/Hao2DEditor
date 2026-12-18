pub mod atlas;
pub mod auto_mesh;
pub mod clip;
pub mod mesh;
pub mod skeleton;
pub mod weights;

mod animation;

pub use animation::curve_percent;
pub use skeleton::{solve_fk, solve_fk_soa, Bone, LocalPose, WorldPose};

#[cfg(target_arch = "wasm32")]
mod wasm;
