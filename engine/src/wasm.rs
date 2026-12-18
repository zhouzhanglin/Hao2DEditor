use crate::{solve_fk, solve_fk_soa, Bone, LocalPose, WorldPose};
use std::cell::RefCell;

#[derive(Default)]
struct Scratch {
    bones: Vec<Bone>,
    local: Vec<LocalPose>,
    world: Vec<WorldPose>,
}

thread_local! {
    static SCRATCH: RefCell<Scratch> = RefCell::default();
}

/// One skeleton's authoritative pose buffers, shared with JS via wasm memory views.
#[derive(Default)]
struct PoseWorkspace {
    bones: Vec<Bone>,
    local_pos: Vec<f32>,
    local_rot: Vec<f32>,
    local_scale: Vec<f32>,
    local_shear: Vec<f32>,
    world: Vec<f32>,
    world_rot: Vec<f32>,
    world_scale: Vec<f32>,
}

impl PoseWorkspace {
    fn new(count: usize) -> Self {
        let mut ws = Self::default();
        ws.resize(count);
        ws
    }

    fn resize(&mut self, count: usize) {
        self.bones.resize(count, Bone::default());
        self.local_pos.resize(count * 2, 0.0);
        self.local_rot.resize(count, 0.0);
        self.local_scale.resize(count * 2, 1.0);
        self.local_shear.resize(count * 2, 0.0);
        self.world.resize(count * 16, 0.0);
        self.world_rot.resize(count, 0.0);
        self.world_scale.resize(count * 2, 1.0);
    }
}

thread_local! {
    static POSES: RefCell<Vec<Option<PoseWorkspace>>> = RefCell::new(Vec::new());
}

fn with_pose<R>(handle: u32, f: impl FnOnce(&mut PoseWorkspace) -> R) -> R {
    POSES.with_borrow_mut(|poses| {
        let index = handle.checked_sub(1).expect("invalid pose handle") as usize;
        let workspace = poses
            .get_mut(index)
            .and_then(|slot| slot.as_mut())
            .expect("pose workspace already destroyed");
        f(workspace)
    })
}

/// Borrow the world-matrix buffer of an active pose workspace.
/// Returns `None` when the handle is invalid or already destroyed.
pub(crate) fn with_pose_world<R>(handle: u32, f: impl FnOnce(&[f32]) -> R) -> Option<R> {
    POSES.with_borrow(|poses| {
        let index = handle.checked_sub(1)? as usize;
        let workspace = poses.get(index)?.as_ref()?;
        Some(f(&workspace.world))
    })
}

fn pose_ptr<T>(handle: u32, f: impl FnOnce(&mut PoseWorkspace) -> *mut T) -> *mut T {
    with_pose(handle, f)
}

/// Allocate a pose workspace. The returned handle is 1-based and must be
/// released with `pose_destroy` once the owning skeleton is disposed.
#[no_mangle]
pub extern "C" fn pose_create(count: usize) -> u32 {
    POSES.with_borrow_mut(|poses| {
        let workspace = PoseWorkspace::new(count);
        if let Some(index) = poses.iter().position(|slot| slot.is_none()) {
            poses[index] = Some(workspace);
            (index + 1) as u32
        } else {
            poses.push(Some(workspace));
            poses.len() as u32
        }
    })
}

#[no_mangle]
pub extern "C" fn pose_destroy(handle: u32) {
    if let Some(index) = handle.checked_sub(1) {
        POSES.with_borrow_mut(|poses| {
            if let Some(slot) = poses.get_mut(index as usize) {
                *slot = None;
            }
        });
    }
}

#[no_mangle]
pub extern "C" fn pose_bones_ptr(handle: u32) -> *mut Bone {
    pose_ptr(handle, |ws| ws.bones.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn pose_local_pos_ptr(handle: u32) -> *mut f32 {
    pose_ptr(handle, |ws| ws.local_pos.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn pose_local_rot_ptr(handle: u32) -> *mut f32 {
    pose_ptr(handle, |ws| ws.local_rot.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn pose_local_scale_ptr(handle: u32) -> *mut f32 {
    pose_ptr(handle, |ws| ws.local_scale.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn pose_local_shear_ptr(handle: u32) -> *mut f32 {
    pose_ptr(handle, |ws| ws.local_shear.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn pose_world_ptr(handle: u32) -> *mut f32 {
    pose_ptr(handle, |ws| ws.world.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn pose_world_rot_ptr(handle: u32) -> *mut f32 {
    pose_ptr(handle, |ws| ws.world_rot.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn pose_world_scale_ptr(handle: u32) -> *mut f32 {
    pose_ptr(handle, |ws| ws.world_scale.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn pose_update(handle: u32, start: usize) {
    with_pose(handle, |ws| {
        solve_fk_soa(
            &ws.bones,
            &ws.local_pos,
            &ws.local_rot,
            &ws.local_scale,
            &ws.local_shear,
            &mut ws.world,
            &mut ws.world_rot,
            &mut ws.world_scale,
            start,
        );
    });
}

#[no_mangle]
pub extern "C" fn reserve_pose(bones: usize) {
    SCRATCH.with_borrow_mut(|scratch| {
        scratch.bones.resize(bones, Bone::default());
        scratch.local.resize(bones, LocalPose::default());
        scratch.world.resize(bones, WorldPose::default());
    });
}

#[no_mangle]
pub extern "C" fn bones_ptr() -> *mut Bone {
    SCRATCH.with_borrow_mut(|scratch| scratch.bones.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn local_ptr() -> *mut LocalPose {
    SCRATCH.with_borrow_mut(|scratch| scratch.local.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn world_ptr() -> *mut WorldPose {
    SCRATCH.with_borrow_mut(|scratch| scratch.world.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn update_pose(start: usize) {
    SCRATCH.with_borrow_mut(|scratch| {
        solve_fk(&scratch.bones, &scratch.local, &mut scratch.world, start)
    });
}

#[derive(Default)]
struct AtlasScratch {
    items: Vec<[u32; 2]>,
    result: crate::atlas::Atlas,
}

thread_local! {
    static ATLAS: RefCell<AtlasScratch> = RefCell::default();
}

#[no_mangle]
pub extern "C" fn atlas_items(count: usize) -> *mut [u32; 2] {
    ATLAS.with_borrow_mut(|scratch| {
        scratch.items.resize(count, [0; 2]);
        scratch.items.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn pack_atlas(
    max_size: u32,
    initial_size: u32,
    padding: u32,
    border: u32,
    trim: u32,
) {
    use crate::atlas::{pack, PackOptions};
    ATLAS.with_borrow_mut(|scratch| {
        scratch.result = pack(
            &scratch.items,
            PackOptions {
                max_size,
                initial_size,
                padding,
                border,
                trim: trim != 0,
            },
        );
    });
}

#[no_mangle]
pub extern "C" fn atlas_pages_ptr() -> *const [u32; 4] {
    ATLAS.with_borrow(|scratch| scratch.result.pages.as_ptr())
}

#[no_mangle]
pub extern "C" fn atlas_pages_len() -> usize {
    ATLAS.with_borrow(|scratch| scratch.result.pages.len())
}

#[no_mangle]
pub extern "C" fn atlas_placements_ptr() -> *const [u32; 4] {
    ATLAS.with_borrow(|scratch| scratch.result.placements.as_ptr())
}

#[no_mangle]
pub extern "C" fn atlas_placements_len() -> usize {
    ATLAS.with_borrow(|scratch| scratch.result.placements.len())
}

#[no_mangle]
pub extern "C" fn atlas_failed_ptr() -> *const u32 {
    ATLAS.with_borrow(|scratch| scratch.result.failed.as_ptr())
}

#[no_mangle]
pub extern "C" fn atlas_failed_len() -> usize {
    ATLAS.with_borrow(|scratch| scratch.result.failed.len())
}

// ---------------- Mesh scene ----------------

thread_local! {
    static MESH_UPLOAD: RefCell<Vec<u8>> = RefCell::new(Vec::new());
    static MESH_SCENES: RefCell<Vec<Option<Box<crate::mesh::MeshScene>>>> = RefCell::new(Vec::new());
}

fn with_mesh_scene<R>(handle: u32, f: impl FnOnce(&mut crate::mesh::MeshScene) -> R) -> R {
    MESH_SCENES.with_borrow_mut(|scenes| {
        let index = handle.checked_sub(1).expect("invalid mesh scene handle") as usize;
        let scene = scenes
            .get_mut(index)
            .and_then(|slot| slot.as_mut())
            .expect("mesh scene already destroyed");
        f(scene)
    })
}

#[no_mangle]
pub extern "C" fn mesh_scene_upload(len: usize) -> *mut u8 {
    MESH_UPLOAD.with_borrow_mut(|buffer| {
        buffer.resize(len, 0);
        buffer.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn mesh_scene_create(len: usize) -> u32 {
    let parsed = MESH_UPLOAD.with_borrow(|buffer| {
        if len > buffer.len() {
            return Err("mesh scene upload length exceeds buffer".to_string());
        }
        crate::mesh::MeshScene::from_bytes(&buffer[..len])
    });
    let scene = match parsed {
        Ok(scene) => scene,
        Err(_) => return 0,
    };
    MESH_SCENES.with_borrow_mut(|scenes| {
        let boxed = Some(Box::new(scene));
        if let Some(index) = scenes.iter().position(|slot| slot.is_none()) {
            scenes[index] = boxed;
            (index + 1) as u32
        } else {
            scenes.push(boxed);
            scenes.len() as u32
        }
    })
}

#[no_mangle]
pub extern "C" fn mesh_scene_destroy(handle: u32) {
    if let Some(index) = handle.checked_sub(1) {
        MESH_SCENES.with_borrow_mut(|scenes| {
            if let Some(slot) = scenes.get_mut(index as usize) {
                *slot = None;
            }
        });
    }
}

#[no_mangle]
pub extern "C" fn mesh_scene_meta_ptr(handle: u32) -> *const u32 {
    with_mesh_scene(handle, |scene| scene.meta_ptr())
}

#[no_mangle]
pub extern "C" fn mesh_scene_draw_order_ptr(handle: u32) -> *mut i32 {
    with_mesh_scene(handle, |scene| scene.draw_order_ptr())
}

#[no_mangle]
pub extern "C" fn mesh_scene_slot_visible_ptr(handle: u32) -> *mut u8 {
    with_mesh_scene(handle, |scene| scene.slot_visible_ptr())
}

#[no_mangle]
pub extern "C" fn mesh_scene_slot_display_ptr(handle: u32) -> *mut i32 {
    with_mesh_scene(handle, |scene| scene.slot_display_ptr())
}

#[no_mangle]
pub extern "C" fn mesh_scene_slot_colors_ptr(handle: u32) -> *mut f64 {
    with_mesh_scene(handle, |scene| scene.slot_colors_ptr())
}

#[no_mangle]
pub extern "C" fn mesh_scene_deform_meta_ptr(handle: u32) -> *mut i32 {
    with_mesh_scene(handle, |scene| scene.deform_meta_ptr())
}

#[no_mangle]
pub extern "C" fn mesh_scene_world_ptr(handle: u32) -> *mut f32 {
    with_mesh_scene(handle, |scene| scene.world_ptr())
}

#[no_mangle]
pub extern "C" fn mesh_scene_deform_prepare(handle: u32, total: usize) -> *mut f64 {
    with_mesh_scene(handle, |scene| scene.deform_prepare(total))
}

#[no_mangle]
pub extern "C" fn mesh_scene_slot_count(handle: u32) -> u32 {
    with_mesh_scene(handle, |scene| scene.slot_count() as u32)
}

#[no_mangle]
pub extern "C" fn mesh_scene_bone_count(handle: u32) -> u32 {
    with_mesh_scene(handle, |scene| scene.bone_count() as u32)
}

// ---------------- Weight solver / auto mesh / weight pack ----------------

struct Reader<'a> {
    data: &'a [u8],
    offset: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, offset: 0 }
    }

    fn take(&mut self, len: usize) -> Option<&'a [u8]> {
        let end = self.offset.checked_add(len)?;
        if end > self.data.len() {
            return None;
        }
        let slice = &self.data[self.offset..end];
        self.offset = end;
        Some(slice)
    }

    fn u32(&mut self) -> Option<u32> {
        let bytes = self.take(4)?;
        Some(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    fn i32(&mut self) -> Option<i32> {
        Some(self.u32()? as i32)
    }

    fn f32(&mut self) -> Option<f32> {
        Some(f32::from_bits(self.u32()?))
    }

    fn f64(&mut self) -> Option<f64> {
        let bytes = self.take(8)?;
        Some(f64::from_bits(u64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ])))
    }
}

thread_local! {
    static WEIGHT_UPLOAD: RefCell<Vec<u8>> = RefCell::new(Vec::new());
    static WEIGHT_RESULT: RefCell<WeightBuffers> = RefCell::new(WeightBuffers::default());
}

#[derive(Default)]
struct WeightBuffers {
    meta: Vec<u32>,
    groups: Vec<u32>,
    vertices: Vec<i32>,
    counts: Vec<u32>,
    bones: Vec<i32>,
    weights: Vec<f64>,
}

fn parse_weight_input(bytes: &[u8]) -> Option<crate::weights::WeightInput> {
    use crate::weights::{BoneSegment, WeightGroup, WeightInput, WeightMethod};
    let mut reader = Reader::new(bytes);
    let method = match reader.u32()? {
        0 => WeightMethod::Heat,
        1 => WeightMethod::Geodesic,
        2 => WeightMethod::Distance,
        _ => return None,
    };
    let falloff = reader.f64()?;
    let max_bones = reader.u32()? as usize;
    let heat_budget = reader.f64()?;
    let bone_count = reader.u32()? as usize;
    let mut bones = Vec::with_capacity(bone_count);
    for _ in 0..bone_count {
        bones.push(BoneSegment {
            ax: reader.f64()?,
            ay: reader.f64()?,
            bx: reader.f64()?,
            by: reader.f64()?,
        });
    }
    let group_count = reader.u32()? as usize;
    let mut groups = Vec::with_capacity(group_count);
    for _ in 0..group_count {
        let vertex_count = reader.u32()? as usize;
        let mut vertices = Vec::with_capacity(vertex_count);
        for _ in 0..vertex_count {
            vertices.push(reader.i32()?);
        }
        let mut xs = Vec::with_capacity(vertex_count);
        for _ in 0..vertex_count {
            xs.push(reader.f64()?);
        }
        let mut ys = Vec::with_capacity(vertex_count);
        for _ in 0..vertex_count {
            ys.push(reader.f64()?);
        }
        let tri_len = reader.u32()? as usize;
        let mut triangles = Vec::with_capacity(tri_len);
        for _ in 0..tri_len {
            triangles.push(reader.i32()?);
        }
        groups.push(WeightGroup {
            vertices,
            xs,
            ys,
            triangles,
        });
    }
    Some(WeightInput {
        method,
        falloff,
        max_bones,
        heat_budget,
        bones,
        groups,
    })
}

#[no_mangle]
pub extern "C" fn auto_weights_upload(len: usize) -> *mut u8 {
    WEIGHT_UPLOAD.with_borrow_mut(|buffer| {
        buffer.resize(len, 0);
        buffer.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn auto_weights_run(len: usize) -> u32 {
    let parsed = WEIGHT_UPLOAD.with_borrow(|buffer| {
        if len > buffer.len() {
            return None;
        }
        let input = parse_weight_input(&buffer[..len])?;
        Some(crate::weights::solve_weights(&input))
    });
    let Some(output) = parsed else {
        return 0;
    };
    WEIGHT_RESULT.with_borrow_mut(|buffers| {
        buffers.groups.clear();
        buffers.vertices.clear();
        buffers.counts.clear();
        buffers.bones.clear();
        buffers.weights.clear();
        for group in &output.groups {
            let start = buffers.vertices.len() as u32;
            for entry in &group.entries {
                buffers.vertices.push(entry.vertex);
                buffers.counts.push(entry.count as u32);
                buffers.bones.extend_from_slice(&entry.bones);
                buffers.weights.extend_from_slice(&entry.weights);
            }
            let count = group.entries.len() as u32;
            buffers.groups.push(group.degraded as u32);
            buffers.groups.push(group.vertex_count);
            buffers.groups.push(group.triangle_count);
            buffers.groups.push(start);
            buffers.groups.push(count);
        }
        buffers.meta.clear();
        buffers.meta.push(output.groups.len() as u32);
        buffers.meta.push(buffers.vertices.len() as u32);
    });
    1
}

#[no_mangle]
pub extern "C" fn auto_weights_meta_ptr() -> *const u32 {
    WEIGHT_RESULT.with_borrow(|buffers| buffers.meta.as_ptr())
}

#[no_mangle]
pub extern "C" fn auto_weights_groups_ptr() -> *const u32 {
    WEIGHT_RESULT.with_borrow(|buffers| buffers.groups.as_ptr())
}

#[no_mangle]
pub extern "C" fn auto_weights_vertex_ptr() -> *const i32 {
    WEIGHT_RESULT.with_borrow(|buffers| buffers.vertices.as_ptr())
}

#[no_mangle]
pub extern "C" fn auto_weights_count_ptr() -> *const u32 {
    WEIGHT_RESULT.with_borrow(|buffers| buffers.counts.as_ptr())
}

#[no_mangle]
pub extern "C" fn auto_weights_bones_ptr() -> *const i32 {
    WEIGHT_RESULT.with_borrow(|buffers| buffers.bones.as_ptr())
}

#[no_mangle]
pub extern "C" fn auto_weights_weights_ptr() -> *const f64 {
    WEIGHT_RESULT.with_borrow(|buffers| buffers.weights.as_ptr())
}

#[derive(Default)]
struct AutoMeshBuffers {
    vertices: Vec<f64>,
    uvs: Vec<f64>,
    triangles: Vec<u32>,
    edges: Vec<u32>,
    meta: Vec<u32>,
    coverage: f64,
}

thread_local! {
    static AUTO_MESH_UPLOAD: RefCell<Vec<u8>> = RefCell::new(Vec::new());
    static AUTO_MESH_RESULT: RefCell<AutoMeshBuffers> = RefCell::new(AutoMeshBuffers::default());
}

#[no_mangle]
pub extern "C" fn auto_mesh_upload(len: usize) -> *mut u8 {
    AUTO_MESH_UPLOAD.with_borrow_mut(|buffer| {
        buffer.resize(len, 0);
        buffer.as_mut_ptr()
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn auto_mesh_run(
    width: f64,
    height: f64,
    threshold: f64,
    limit: f64,
    divisions: f64,
    max_vertices: f64,
    size_x: f64,
    size_y: f64,
    u0: f64,
    v0: f64,
    u1: f64,
    v1: f64,
) -> u32 {
    let params = crate::auto_mesh::AutoMeshParams {
        size_x,
        size_y,
        u0,
        v0,
        u1,
        v1,
        threshold,
        limit,
        divisions,
        max_vertices,
    };
    let output =
        AUTO_MESH_UPLOAD.with_borrow(|alpha| crate::auto_mesh::build_auto_mesh(alpha, width, height, &params));
    let Some(output) = output else {
        AUTO_MESH_RESULT.with_borrow_mut(|buffers| {
            buffers.vertices.clear();
            buffers.uvs.clear();
            buffers.triangles.clear();
            buffers.edges.clear();
            buffers.meta.clear();
            buffers.meta.resize(5, 0);
            buffers.coverage = 0.0;
        });
        return 0;
    };
    AUTO_MESH_RESULT.with_borrow_mut(|buffers| {
        buffers.vertices.clear();
        buffers.vertices.extend_from_slice(&output.vertices);
        buffers.uvs.clear();
        buffers.uvs.extend_from_slice(&output.uvs);
        buffers.triangles.clear();
        buffers.triangles.extend_from_slice(&output.triangles);
        buffers.edges.clear();
        buffers.edges.extend_from_slice(&output.edges);
        buffers.meta.clear();
        buffers.meta.push((output.vertices.len() / 2) as u32);
        buffers.meta.push(output.triangles.len() as u32);
        buffers.meta.push(output.hull);
        buffers.meta.push(output.mask_width);
        buffers.meta.push(output.mask_height);
        buffers.coverage = output.coverage;
    });
    1
}

#[no_mangle]
pub extern "C" fn auto_mesh_meta_ptr() -> *const u32 {
    AUTO_MESH_RESULT.with_borrow(|buffers| buffers.meta.as_ptr())
}

#[no_mangle]
pub extern "C" fn auto_mesh_vertices_ptr() -> *const f64 {
    AUTO_MESH_RESULT.with_borrow(|buffers| buffers.vertices.as_ptr())
}

#[no_mangle]
pub extern "C" fn auto_mesh_uvs_ptr() -> *const f64 {
    AUTO_MESH_RESULT.with_borrow(|buffers| buffers.uvs.as_ptr())
}

#[no_mangle]
pub extern "C" fn auto_mesh_triangles_ptr() -> *const u32 {
    AUTO_MESH_RESULT.with_borrow(|buffers| buffers.triangles.as_ptr())
}

#[no_mangle]
pub extern "C" fn auto_mesh_edges_ptr() -> *const u32 {
    AUTO_MESH_RESULT.with_borrow(|buffers| buffers.edges.as_ptr())
}

#[no_mangle]
pub extern "C" fn auto_mesh_coverage() -> f64 {
    AUTO_MESH_RESULT.with_borrow(|buffers| buffers.coverage)
}

#[derive(Default)]
struct WeightPackBuffers {
    bones: Vec<i32>,
    values: Vec<f64>,
}

thread_local! {
    static WEIGHT_PACK_UPLOAD: RefCell<Vec<u8>> = RefCell::new(Vec::new());
    static WEIGHT_PACK_RESULT: RefCell<WeightPackBuffers> = RefCell::new(WeightPackBuffers::default());
}

#[no_mangle]
pub extern "C" fn weight_pack_upload(len: usize) -> *mut u8 {
    WEIGHT_PACK_UPLOAD.with_borrow_mut(|buffer| {
        buffer.resize(len, 0);
        buffer.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn weight_pack_run(len: usize) -> u32 {
    let computed = WEIGHT_PACK_UPLOAD.with_borrow(|buffer| {
        if len > buffer.len() {
            return None;
        }
        let mut reader = Reader::new(&buffer[..len]);
        let vertex_count = reader.u32()? as usize;
        let slot_bone = reader.i32()?;
        let bindpose_len = reader.u32()? as usize;
        let mut bindposes = Vec::with_capacity(bindpose_len);
        for _ in 0..bindpose_len {
            bindposes.push(reader.f32()?);
        }
        let mut local_matrix = [0.0f32; 16];
        for slot in &mut local_matrix {
            *slot = reader.f32()?;
        }
        let mut vertices = Vec::with_capacity(vertex_count * 2);
        for _ in 0..vertex_count * 2 {
            vertices.push(reader.f64()?);
        }
        let total_entries = reader.u32()? as usize;
        let mut counts = Vec::with_capacity(vertex_count);
        let mut sum = 0usize;
        for _ in 0..vertex_count {
            let count = reader.u32()?;
            sum += count as usize;
            counts.push(count);
        }
        if sum != total_entries {
            return None;
        }
        let mut bone_indices = Vec::with_capacity(total_entries);
        for _ in 0..total_entries {
            bone_indices.push(reader.i32()?);
        }
        let mut entry_weights = Vec::with_capacity(total_entries);
        for _ in 0..total_entries {
            entry_weights.push(reader.f64()?);
        }
        let input = crate::weights::WeightPackInput {
            vertices: &vertices,
            counts: &counts,
            bone_indices: &bone_indices,
            entry_weights: &entry_weights,
            local_matrix: &local_matrix,
            bindposes: &bindposes,
            slot_bone,
        };
        Some(crate::weights::pack_vertex_weights(&input))
    });
    let Some(output) = computed else {
        return 0;
    };
    WEIGHT_PACK_RESULT.with_borrow_mut(|buffers| {
        buffers.bones = output.bones;
        buffers.values = output.values;
    });
    1
}

#[no_mangle]
pub extern "C" fn weight_pack_bones_ptr() -> *const i32 {
    WEIGHT_PACK_RESULT.with_borrow(|buffers| buffers.bones.as_ptr())
}

#[no_mangle]
pub extern "C" fn weight_pack_values_ptr() -> *const f64 {
    WEIGHT_PACK_RESULT.with_borrow(|buffers| buffers.values.as_ptr())
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mesh_scene_build(
    handle: u32,
    pose_handle: u32,
    tint_r: f64,
    tint_g: f64,
    tint_b: f64,
    tint_a: f64,
    isolate_slot: i32,
    isolate_display: i32,
) {
    let tint = [tint_r, tint_g, tint_b, tint_a];
    MESH_SCENES.with_borrow_mut(|scenes| {
        let index = handle.checked_sub(1).expect("invalid mesh scene handle") as usize;
        let scene = scenes
            .get_mut(index)
            .and_then(|slot| slot.as_mut())
            .expect("mesh scene already destroyed");
        if pose_handle != 0 {
            let built = with_pose_world(pose_handle, |world| {
                scene.build(Some(world), &tint, isolate_slot, isolate_display);
            });
            if built.is_none() {
                scene.build(None, &tint, isolate_slot, isolate_display);
            }
        } else {
            scene.build(None, &tint, isolate_slot, isolate_display);
        }
    });
}
