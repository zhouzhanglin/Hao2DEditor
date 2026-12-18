//! Runtime mesh building, skinning, FFD, grouping and clipping.
//! Mirrors `src/core/skin/meshBuilder.ts` so JS and WASM paths stay interchangeable.

use crate::clip::{barycentric, build_clip_polygon, ClipPolygon, TriangleClipper};
use std::f64::consts::PI;

const MAGIC: u32 = 0x4853_454d; // "MESH" little-endian
const VERSION: u32 = 1;
const DEG2RAD: f64 = PI / 180.0;
const META_LEN: usize = 27;

// AttachmentType values from src/core/model/types.ts
const TYPE_REGION: u32 = 0;
const TYPE_MESH: u32 = 1;
const TYPE_CLIPPING: u32 = 4;
const TYPE_ARMATURE: u32 = 5;

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn take(&mut self, len: usize) -> Result<&'a [u8], String> {
        if self.pos + len > self.data.len() {
            return Err("mesh scene upload truncated".to_string());
        }
        let out = &self.data[self.pos..self.pos + len];
        self.pos += len;
        Ok(out)
    }

    fn u32(&mut self) -> Result<u32, String> {
        let bytes = self.take(4)?;
        Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    fn i32(&mut self) -> Result<i32, String> {
        Ok(self.u32()? as i32)
    }

    fn f64(&mut self) -> Result<f64, String> {
        let bytes = self.take(8)?;
        Ok(f64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]))
    }

    fn f32_vec(&mut self, len: usize) -> Result<Vec<f32>, String> {
        let bytes = self.take(len.checked_mul(4).ok_or("length overflow")?)?;
        let mut out = Vec::with_capacity(len);
        for chunk in bytes.chunks_exact(4) {
            out.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Ok(out)
    }

    fn u32_vec(&mut self, len: usize) -> Result<Vec<u32>, String> {
        let bytes = self.take(len.checked_mul(4).ok_or("length overflow")?)?;
        let mut out = Vec::with_capacity(len);
        for chunk in bytes.chunks_exact(4) {
            out.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Ok(out)
    }

    fn i32_vec(&mut self, len: usize) -> Result<Vec<i32>, String> {
        let bytes = self.take(len.checked_mul(4).ok_or("length overflow")?)?;
        let mut out = Vec::with_capacity(len);
        for chunk in bytes.chunks_exact(4) {
            out.push(i32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Ok(out)
    }

    fn f64_vec(&mut self, len: usize) -> Result<Vec<f64>, String> {
        let bytes = self.take(len.checked_mul(8).ok_or("length overflow")?)?;
        let mut out = Vec::with_capacity(len);
        for chunk in bytes.chunks_exact(8) {
            out.push(f64::from_le_bytes([
                chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
            ]));
        }
        Ok(out)
    }
}

#[derive(Clone, Copy, Default)]
struct Slot {
    bone_index: i32,
    blend_mode: i32,
    att_start: u32,
    att_count: u32,
}

struct Attachment {
    kind: u32,
    material: i32,
    pos: [f64; 2],
    rot: f64,
    scale: [f64; 2],
    size: [f64; 2],
    content_offset: [f64; 2],
    color: [f64; 4],
    ffd_in_bone_space: bool,
    weighted: bool,
    vertices: Vec<f32>,
    uvs: Vec<f32>,
    triangles: Vec<u32>,
    /// Four bone indices per weighted vertex.
    weight_bones: Vec<i32>,
    /// Twelve f64 per weighted vertex: lx0,ly0,lx1,ly1,lx2,ly2,lx3,ly3,w0,w1,w2,w3.
    weights: Vec<f64>,
    clip_end_slot: i32,
    clip_inverse: bool,
    clip_convex: bool,
}

impl Attachment {
    fn point_count(&self) -> usize {
        self.vertices.len() / 2
    }
}

struct SceneData {
    slots: Vec<Slot>,
    attachments: Vec<Attachment>,
    bindposes: Vec<f32>,
    bone_count: usize,
}

struct FrameInputs {
    draw_order: Vec<i32>,
    slot_visible: Vec<u8>,
    slot_display: Vec<i32>,
    slot_colors: Vec<f64>,
    /// Per slot: [deformBase, deformStart, deformLen] (start = -1 when absent).
    deform_meta: Vec<i32>,
    deform_data: Vec<f64>,
    world_upload: Vec<f32>,
}

#[derive(Clone)]
struct GroupTemp {
    material: i32,
    blend: i32,
    color_key: u32,
    color: [f64; 4],
}

#[derive(Clone, Copy)]
struct Rigid {
    m0: f32,
    m1: f32,
    m4: f32,
    m5: f32,
    m12: f32,
    m13: f32,
}

struct BuildOutput {
    capacity: usize,
    vertex_count: usize,
    had_weighted: bool,
    positions: Vec<f32>,
    uvs: Vec<f32>,
    colors: Vec<f32>,
    source_slot: Vec<i32>,
    source_vertex: Vec<i32>,
    vertex_clip: Vec<i32>,
    groups: Vec<GroupTemp>,
    group_buffers: Vec<Vec<u32>>,
    staging_indices: Vec<u32>,
    indices: Vec<u32>,
    index_revision: u32,
    indices_changed: bool,
    groups_meta: Vec<u32>,
    groups_color: Vec<f64>,
    anchors_meta: Vec<u32>,
    clips: Vec<ClipPolygon>,
    clip_meta: Vec<u32>,
    clip_piece_meta: Vec<u32>,
    clip_points: Vec<f32>,
    clip_pieces: Vec<f32>,
    bounds: Vec<f32>,
    clipper: TriangleClipper,
    break_group: bool,
}

fn pack_color_key(color: &[f64; 4]) -> u32 {
    let quantize = |value: f64| -> u32 {
        let clamped = value.max(0.0).min(1.0);
        (clamped * 255.0 + 0.5).floor() as u32 & 0xff
    };
    let r = quantize(color[0]);
    let g = quantize(color[1]);
    let b = quantize(color[2]);
    let a = quantize(color[3]);
    (r << 24) | (g << 16) | (b << 8) | a
}

fn attach_world(data: &SceneData, world: &[f32], slot_index: usize, att: &Attachment) -> Rigid {
    let rad = att.rot * DEG2RAD;
    let cos = rad.cos();
    let sin = rad.sin();
    let l0 = (cos * att.scale[0]) as f32;
    let l1 = (sin * att.scale[0]) as f32;
    let l4 = (-sin * att.scale[1]) as f32;
    let l5 = (cos * att.scale[1]) as f32;
    let l12 = att.pos[0] as f32;
    let l13 = att.pos[1] as f32;
    let bone_index = data.slots.get(slot_index).map(|slot| slot.bone_index).unwrap_or(-1);
    if bone_index < 0 {
        return Rigid {
            m0: l0,
            m1: l1,
            m4: l4,
            m5: l5,
            m12: l12,
            m13: l13,
        };
    }
    let offset = bone_index as usize * 16;
    let world_at = |index: usize| -> f64 { world.get(index).copied().unwrap_or(0.0) as f64 };
    let a0 = world_at(offset);
    let a1 = world_at(offset + 1);
    let a4 = world_at(offset + 4);
    let a5 = world_at(offset + 5);
    let a12 = world_at(offset + 12);
    let a13 = world_at(offset + 13);
    let b0 = l0 as f64;
    let b1 = l1 as f64;
    let b4 = l4 as f64;
    let b5 = l5 as f64;
    let b12 = l12 as f64;
    let b13 = l13 as f64;
    Rigid {
        m0: (a0 * b0 + a4 * b1) as f32,
        m1: (a1 * b0 + a5 * b1) as f32,
        m4: (a0 * b4 + a4 * b5) as f32,
        m5: (a1 * b4 + a5 * b5) as f32,
        m12: (a0 * b12 + a4 * b13 + a12) as f32,
        m13: (a1 * b12 + a5 * b13 + a13) as f32,
    }
}

fn transform_rigid(rigid: &Rigid, x: f64, y: f64) -> (f64, f64) {
    (
        rigid.m0 as f64 * x + rigid.m4 as f64 * y + rigid.m12 as f64,
        rigid.m1 as f64 * x + rigid.m5 as f64 * y + rigid.m13 as f64,
    )
}

fn deform_at(inputs: &FrameInputs, slot_index: usize, vertex_index: usize) -> (f64, f64) {
    let meta_offset = slot_index * 3;
    if meta_offset + 2 >= inputs.deform_meta.len() {
        return (0.0, 0.0);
    }
    let base = inputs.deform_meta[meta_offset];
    let start = inputs.deform_meta[meta_offset + 1];
    let len = inputs.deform_meta[meta_offset + 2];
    if base < 0 || start < 0 {
        return (0.0, 0.0);
    }
    let li = vertex_index as i64 - base as i64;
    let idx = li * 2;
    if li < 0 || idx < 0 || idx + 1 >= len as i64 {
        return (0.0, 0.0);
    }
    let start = start as usize;
    let idx = idx as usize;
    if start + idx + 1 >= inputs.deform_data.len() {
        return (0.0, 0.0);
    }
    (inputs.deform_data[start + idx], inputs.deform_data[start + idx + 1])
}

fn clip_world_points(
    data: &SceneData,
    inputs: &FrameInputs,
    world: &[f32],
    slot_index: usize,
    att: &Attachment,
) -> Option<Vec<f32>> {
    let count = att.point_count();
    if count < 3 {
        return None;
    }
    let has_bind = !data.bindposes.is_empty();
    let rigid = attach_world(data, world, slot_index, att);
    let mut out = Vec::with_capacity(count * 2);
    for i in 0..count {
        let vx = att.vertices[i * 2] as f64;
        let vy = att.vertices[i * 2 + 1] as f64;
        let (ffd_x, ffd_y) = deform_at(inputs, slot_index, i);
        let (x, y) = if att.weighted {
            let w = &att.weights[i * 12..i * 12 + 12];
            let bones = &att.weight_bones[i * 4..i * 4 + 4];
            let mut acc_x = 0.0f64;
            let mut acc_y = 0.0f64;
            for k in 0..4 {
                accumulate_weighted(
                    data,
                    world,
                    has_bind,
                    att.ffd_in_bone_space,
                    ffd_x,
                    ffd_y,
                    w[8 + k],
                    bones[k],
                    w[k * 2],
                    w[k * 2 + 1],
                    &mut acc_x,
                    &mut acc_y,
                );
            }
            let total = w[8] + w[9] + w[10] + w[11];
            if total <= 1e-6 {
                transform_rigid(&rigid, vx + ffd_x, vy + ffd_y)
            } else if (total - 1.0).abs() > 1e-6 {
                (acc_x / total, acc_y / total)
            } else {
                (acc_x, acc_y)
            }
        } else {
            transform_rigid(&rigid, vx + ffd_x, vy + ffd_y)
        };
        out.push(x as f32);
        out.push(y as f32);
    }
    Some(out)
}

#[allow(clippy::too_many_arguments)]
fn accumulate_weighted(
    data: &SceneData,
    world: &[f32],
    has_bind: bool,
    ffd_in_bone_space: bool,
    ffd_x: f64,
    ffd_y: f64,
    weight: f64,
    bone: i32,
    lx: f64,
    ly: f64,
    acc_x: &mut f64,
    acc_y: &mut f64,
) {
    if weight == 0.0 {
        return;
    }
    let max = data.bone_count as i32 - 1;
    let b = if bone < 0 { 0 } else if bone > max { max } else { bone };
    if b < 0 {
        return;
    }
    let mut local_x = lx;
    let mut local_y = ly;
    if ffd_x != 0.0 || ffd_y != 0.0 {
        if ffd_in_bone_space {
            local_x += ffd_x;
            local_y += ffd_y;
        } else if has_bind {
            let o = b as usize * 16;
            let at = |index: usize| -> f64 { data.bindposes.get(index).copied().unwrap_or(0.0) as f64 };
            local_x += at(o) * ffd_x + at(o + 4) * ffd_y;
            local_y += at(o + 1) * ffd_x + at(o + 5) * ffd_y;
        }
    }
    let o = b as usize * 16;
    let at = |index: usize| -> f64 { world.get(index).copied().unwrap_or(0.0) as f64 };
    *acc_x += weight * (at(o) * local_x + at(o + 4) * local_y + at(o + 12));
    *acc_y += weight * (at(o + 1) * local_x + at(o + 5) * local_y + at(o + 13));
}

impl BuildOutput {
    fn new() -> Self {
        let mut out = Self {
            capacity: 0,
            vertex_count: 0,
            had_weighted: false,
            positions: Vec::new(),
            uvs: Vec::new(),
            colors: Vec::new(),
            source_slot: Vec::new(),
            source_vertex: Vec::new(),
            vertex_clip: Vec::new(),
            groups: Vec::new(),
            group_buffers: Vec::new(),
            staging_indices: Vec::new(),
            indices: Vec::new(),
            index_revision: 0,
            indices_changed: false,
            groups_meta: Vec::new(),
            groups_color: Vec::new(),
            anchors_meta: Vec::new(),
            clips: Vec::new(),
            clip_meta: Vec::new(),
            clip_piece_meta: Vec::new(),
            clip_points: Vec::new(),
            clip_pieces: Vec::new(),
            bounds: vec![0.0; 4],
            clipper: TriangleClipper::new(),
            break_group: false,
        };
        out.grow(256);
        out
    }

    fn grow(&mut self, capacity: usize) {
        if capacity <= self.capacity {
            return;
        }
        let old_len = self.capacity;
        self.positions.resize(capacity * 2, 0.0);
        self.uvs.resize(capacity * 2, 0.0);
        self.colors.resize(capacity * 4, 0.0);
        self.source_slot.resize(capacity, 0);
        self.source_vertex.resize(capacity, 0);
        self.vertex_clip.resize(capacity, -1);
        for i in old_len..capacity {
            self.vertex_clip[i] = -1;
        }
        self.capacity = capacity;
    }

    fn ensure(&mut self, extra: usize) {
        let need = self.vertex_count + extra;
        if need <= self.capacity {
            return;
        }
        let mut next = if self.capacity > 0 { self.capacity } else { 256 };
        while next < need {
            next *= 2;
        }
        self.grow(next);
    }

    #[allow(clippy::too_many_arguments)]
    fn write_vertex(
        &mut self,
        x: f64,
        y: f64,
        u: f64,
        v: f64,
        color: &[f64; 4],
        slot_index: i32,
        source_vertex: i32,
        clip_id: i32,
    ) {
        let i = self.vertex_count;
        self.vertex_count += 1;
        self.source_slot[i] = slot_index;
        self.source_vertex[i] = source_vertex;
        self.vertex_clip[i] = clip_id;
        self.positions[i * 2] = x as f32;
        self.positions[i * 2 + 1] = y as f32;
        self.uvs[i * 2] = u as f32;
        self.uvs[i * 2 + 1] = (1.0 - v) as f32;
        self.colors[i * 4] = color[0] as f32;
        self.colors[i * 4 + 1] = color[1] as f32;
        self.colors[i * 4 + 2] = color[2] as f32;
        self.colors[i * 4 + 3] = color[3] as f32;
    }

    fn append_vertex(&mut self, x: f64, y: f64, u: f64, v: f64, color: &[f64; 4], slot_index: i32) -> u32 {
        self.ensure(1);
        let i = self.vertex_count;
        self.vertex_count += 1;
        self.positions[i * 2] = x as f32;
        self.positions[i * 2 + 1] = y as f32;
        self.uvs[i * 2] = u as f32;
        self.uvs[i * 2 + 1] = v as f32;
        self.colors[i * 4] = color[0] as f32;
        self.colors[i * 4 + 1] = color[1] as f32;
        self.colors[i * 4 + 2] = color[2] as f32;
        self.colors[i * 4 + 3] = color[3] as f32;
        self.source_slot[i] = slot_index;
        self.source_vertex[i] = -1;
        self.vertex_clip[i] = -1;
        i as u32
    }

    fn group_for(&mut self, material: i32, blend: i32, color: &[f64; 4]) -> usize {
        let color_key = pack_color_key(color);
        let allow_merge = !self.break_group;
        self.break_group = false;
        if allow_merge {
            if let Some(last) = self.groups.last() {
                if last.material == material && last.blend == blend && last.color_key == color_key {
                    return self.groups.len() - 1;
                }
            }
        }
        let index = self.groups.len();
        if index < self.group_buffers.len() {
            self.group_buffers[index].clear();
        } else {
            self.group_buffers.push(Vec::with_capacity(96));
        }
        self.groups.push(GroupTemp {
            material,
            blend,
            color_key,
            color: *color,
        });
        index
    }

    fn emit_clip_points(&mut self, points: &[f32], slot_index: i32) {
        let count = points.len() / 2;
        self.ensure(count);
        let white = [1.0, 1.0, 1.0, 1.0];
        for i in 0..count {
            self.write_vertex(points[i * 2] as f64, points[i * 2 + 1] as f64, 0.0, 0.0, &white, slot_index, i as i32, -1);
        }
    }

    fn emit_region(
        &mut self,
        data: &SceneData,
        world: &[f32],
        slot_index: usize,
        att: &Attachment,
        color: &[f64; 4],
        clip_id: i32,
    ) {
        let rigid = attach_world(data, world, slot_index, att);
        let hw = att.size[0] * 0.5;
        let hh = att.size[1] * 0.5;
        let ox = att.content_offset[0];
        let oy = att.content_offset[1];
        for i in 0..4 {
            let sx = (if i == 1 || i == 2 { hw } else { -hw }) + ox;
            let sy = (if i >= 2 { hh } else { -hh }) + oy;
            let u = if att.uvs.len() > i * 2 {
                att.uvs[i * 2] as f64
            } else {
                0.0
            };
            let v = if att.uvs.len() > i * 2 + 1 {
                att.uvs[i * 2 + 1] as f64
            } else {
                0.0
            };
            let x = rigid.m0 as f64 * sx + rigid.m4 as f64 * sy + rigid.m12 as f64;
            let y = rigid.m1 as f64 * sx + rigid.m5 as f64 * sy + rigid.m13 as f64;
            self.write_vertex(x, y, u, v, color, slot_index as i32, i as i32, clip_id);
        }
    }

    fn emit_mesh(
        &mut self,
        data: &SceneData,
        inputs: &FrameInputs,
        world: &[f32],
        slot_index: usize,
        att: &Attachment,
        color: &[f64; 4],
        clip_id: i32,
    ) {
        let count = att.point_count();
        if att.weighted {
            self.had_weighted = true;
        }
        let has_bind = !data.bindposes.is_empty();
        let rigid = attach_world(data, world, slot_index, att);
        for i in 0..count {
            let vx = att.vertices[i * 2] as f64;
            let vy = att.vertices[i * 2 + 1] as f64;
            let (ffd_x, ffd_y) = deform_at(inputs, slot_index, i);
            let (x, y) = if att.weighted {
                let w = &att.weights[i * 12..i * 12 + 12];
                let bones = &att.weight_bones[i * 4..i * 4 + 4];
                let mut acc_x = 0.0f64;
                let mut acc_y = 0.0f64;
                for k in 0..4 {
                    accumulate_weighted(
                        data,
                        world,
                        has_bind,
                        att.ffd_in_bone_space,
                        ffd_x,
                        ffd_y,
                        w[8 + k],
                        bones[k],
                        w[k * 2],
                        w[k * 2 + 1],
                        &mut acc_x,
                        &mut acc_y,
                    );
                }
                let total = w[8] + w[9] + w[10] + w[11];
                if total <= 1e-6 {
                    transform_rigid(&rigid, vx + ffd_x, vy + ffd_y)
                } else if (total - 1.0).abs() > 1e-6 {
                    (acc_x / total, acc_y / total)
                } else {
                    (acc_x, acc_y)
                }
            } else {
                transform_rigid(&rigid, vx + ffd_x, vy + ffd_y)
            };
            let u = if att.uvs.len() > i * 2 {
                att.uvs[i * 2] as f64
            } else {
                0.0
            };
            let v = if att.uvs.len() > i * 2 + 1 {
                att.uvs[i * 2 + 1] as f64
            } else {
                0.0
            };
            self.write_vertex(x, y, u, v, color, slot_index as i32, i as i32, clip_id);
        }
    }

    fn build(
        &mut self,
        data: &SceneData,
        inputs: &FrameInputs,
        world: &[f32],
        tint: &[f64; 4],
        isolate_slot: i32,
        isolate_display: i32,
    ) {
        self.vertex_count = 0;
        self.had_weighted = false;
        self.break_group = false;
        self.groups.clear();
        for buffer in &mut self.group_buffers {
            buffer.clear();
        }
        self.anchors_meta.clear();
        self.clips.clear();
        self.staging_indices.clear();

        let clipping_enabled = isolate_slot < 0;
        let mut active_clip: i32 = -1;
        let order_len = inputs.draw_order.len();
        for oi in 0..order_len {
            let si = inputs.draw_order[oi];
            if si < 0 || si as usize >= data.slots.len() {
                continue;
            }
            let slot_index = si as usize;
            if clipping_enabled && active_clip >= 0 {
                if self.clips[active_clip as usize].end_slot_index == si {
                    active_clip = -1;
                }
            }
            if inputs.slot_visible.get(slot_index).copied().unwrap_or(0) == 0 {
                continue;
            }
            if isolate_slot >= 0 && si != isolate_slot {
                continue;
            }
            let slot = data.slots[slot_index];
            if slot.att_count == 0 {
                continue;
            }
            let di = if si == isolate_slot && isolate_display >= 0 {
                isolate_display
            } else {
                inputs.slot_display.get(slot_index).copied().unwrap_or(-1)
            };
            if di < 0 || di as u32 >= slot.att_count {
                continue;
            }
            let att_index = slot.att_start as usize + di as usize;
            let att = match data.attachments.get(att_index) {
                Some(item) => item,
                None => continue,
            };

            if att.kind == TYPE_ARMATURE {
                let layer = self.groups.len() as u32;
                let order = (self.anchors_meta.len() / 4) as u32;
                self.anchors_meta.push(si as u32);
                self.anchors_meta.push(att_index as u32);
                self.anchors_meta.push(layer);
                self.anchors_meta.push(order);
                self.break_group = true;
                continue;
            }

            if att.kind == TYPE_CLIPPING {
                if let Some(points) = clip_world_points(data, inputs, world, slot_index, att) {
                    self.emit_clip_points(&points, si);
                    if clipping_enabled && active_clip < 0 {
                        if let Some(clip) = build_clip_polygon(
                            &points,
                            att.clip_end_slot,
                            att.clip_inverse,
                            att.clip_convex,
                        ) {
                            self.clips.push(clip);
                            active_clip = self.clips.len() as i32 - 1;
                        }
                    }
                }
                continue;
            }

            let colors_offset = slot_index * 4;
            let sc = |index: usize| -> f64 {
                inputs.slot_colors.get(colors_offset + index).copied().unwrap_or(0.0)
            };
            let color = [
                sc(0) * att.color[0] * tint[0],
                sc(1) * att.color[1] * tint[1],
                sc(2) * att.color[2] * tint[2],
                sc(3) * att.color[3] * tint[3],
            ];
            let blend = slot.blend_mode;
            let group = self.group_for(att.material, blend, &color);
            let clip_id = active_clip;

            if att.kind == TYPE_MESH && !att.vertices.is_empty() {
                let count = att.point_count();
                self.ensure(count);
                let base = self.vertex_count as u32;
                self.emit_mesh(data, inputs, world, slot_index, att, &color, clip_id);
                for &index in &att.triangles {
                    self.group_buffers[group].push(base.wrapping_add(index));
                }
            } else if att.kind == TYPE_REGION || att.kind == TYPE_MESH {
                self.ensure(4);
                let base = self.vertex_count as u32;
                self.emit_region(data, world, slot_index, att, &color, clip_id);
                let buffer = &mut self.group_buffers[group];
                buffer.push(base);
                buffer.push(base + 1);
                buffer.push(base + 2);
                buffer.push(base);
                buffer.push(base + 2);
                buffer.push(base + 3);
            }
        }

        self.finish();
    }

    fn finish(&mut self) {
        self.apply_clipping();

        // Serialize clipping polygons to flat output arrays.
        self.clip_meta.clear();
        self.clip_piece_meta.clear();
        self.clip_points.clear();
        self.clip_pieces.clear();
        for clip in &self.clips {
            let points_start = self.clip_points.len() as u32;
            self.clip_points.extend_from_slice(&clip.points);
            let pieces_start = (self.clip_piece_meta.len() / 2) as u32;
            for piece in &clip.pieces {
                let offset = self.clip_pieces.len() as u32;
                self.clip_pieces.extend_from_slice(piece);
                self.clip_piece_meta.push(offset);
                self.clip_piece_meta.push(piece.len() as u32);
            }
            let flags = (if clip.inverse { 1u32 } else { 0 }) | (if clip.convex { 2u32 } else { 0 });
            self.clip_meta.push(clip.end_slot_index as u32);
            self.clip_meta.push(flags);
            self.clip_meta.push(points_start);
            self.clip_meta.push(clip.points.len() as u32);
            self.clip_meta.push(pieces_start);
            self.clip_meta.push(clip.pieces.len() as u32);
        }

        let group_count = self.groups.len();
        let mut layout_changed = self.groups_meta.len() / 4 != group_count;
        if !layout_changed {
            let mut offset = 0u32;
            for g in 0..group_count {
                let count = self.group_buffers[g].len() as u32;
                if self.groups_meta[g * 4 + 2] != offset || self.groups_meta[g * 4 + 3] != count {
                    layout_changed = true;
                    break;
                }
                offset = offset.wrapping_add(count);
            }
        }

        self.staging_indices.clear();
        self.groups_meta.clear();
        self.groups_color.clear();
        let mut offset = 0u32;
        for g in 0..group_count {
            let group = &self.groups[g];
            let buffer = &self.group_buffers[g];
            let count = buffer.len() as u32;
            self.groups_meta.push(group.material as u32);
            self.groups_meta.push(group.blend as u32);
            self.groups_meta.push(offset);
            self.groups_meta.push(count);
            self.groups_color.extend_from_slice(&group.color);
            self.staging_indices.extend_from_slice(buffer);
            offset = offset.wrapping_add(count);
        }

        let content_changed = layout_changed || self.staging_indices != self.indices;
        if content_changed {
            std::mem::swap(&mut self.indices, &mut self.staging_indices);
            self.index_revision = self.index_revision.wrapping_add(1);
            self.indices_changed = true;
        } else {
            self.indices_changed = false;
        }

        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        for g in 0..group_count {
            for &v in &self.group_buffers[g] {
                let index = v as usize * 2;
                if index + 1 >= self.positions.len() {
                    continue;
                }
                let x = self.positions[index] as f64;
                let y = self.positions[index + 1] as f64;
                if x < min_x {
                    min_x = x;
                }
                if x > max_x {
                    max_x = x;
                }
                if y < min_y {
                    min_y = y;
                }
                if y > max_y {
                    max_y = y;
                }
            }
        }
        let empty = min_x > max_x;
        self.bounds[0] = if empty { 0.0 } else { min_x as f32 };
        self.bounds[1] = if empty { 0.0 } else { min_y as f32 };
        self.bounds[2] = if empty { 0.0 } else { max_x as f32 };
        self.bounds[3] = if empty { 0.0 } else { max_y as f32 };
    }

    fn apply_clipping(&mut self) {
        if self.clips.is_empty() || self.vertex_count == 0 {
            return;
        }
        let mut has_clipped = false;
        for i in 0..self.vertex_count {
            if self.vertex_clip[i] >= 0 {
                has_clipped = true;
                break;
            }
        }
        if !has_clipped {
            return;
        }
        let group_count = self.groups.len();
        for g in 0..group_count {
            if self.group_buffers[g].len() < 3 {
                continue;
            }
            let mut buffer = std::mem::take(&mut self.group_buffers[g]);
            let mut scratch = std::mem::take(&mut self.staging_indices);
            scratch.clear();
            scratch.extend_from_slice(&buffer);
            buffer.clear();
            let mut i = 0usize;
            while i + 2 < scratch.len() {
                let ia = scratch[i];
                let ib = scratch[i + 1];
                let ic = scratch[i + 2];
                i += 3;
                let clip_id = self.vertex_clip.get(ia as usize).copied().unwrap_or(-1);
                if clip_id < 0 {
                    buffer.push(ia);
                    buffer.push(ib);
                    buffer.push(ic);
                    continue;
                }
                let clip_id = clip_id as usize;
                let ax = self.positions[ia as usize * 2] as f64;
                let ay = self.positions[ia as usize * 2 + 1] as f64;
                let bx = self.positions[ib as usize * 2] as f64;
                let by = self.positions[ib as usize * 2 + 1] as f64;
                let cx = self.positions[ic as usize * 2] as f64;
                let cy = self.positions[ic as usize * 2 + 1] as f64;
                let ua = self.uvs[ia as usize * 2] as f64;
                let va = self.uvs[ia as usize * 2 + 1] as f64;
                let ub = self.uvs[ib as usize * 2] as f64;
                let vb = self.uvs[ib as usize * 2 + 1] as f64;
                let uc = self.uvs[ic as usize * 2] as f64;
                let vc = self.uvs[ic as usize * 2 + 1] as f64;
                let ca = [
                    self.colors[ia as usize * 4] as f64,
                    self.colors[ia as usize * 4 + 1] as f64,
                    self.colors[ia as usize * 4 + 2] as f64,
                    self.colors[ia as usize * 4 + 3] as f64,
                ];
                let cb = [
                    self.colors[ib as usize * 4] as f64,
                    self.colors[ib as usize * 4 + 1] as f64,
                    self.colors[ib as usize * 4 + 2] as f64,
                    self.colors[ib as usize * 4 + 3] as f64,
                ];
                let cc = [
                    self.colors[ic as usize * 4] as f64,
                    self.colors[ic as usize * 4 + 1] as f64,
                    self.colors[ic as usize * 4 + 2] as f64,
                    self.colors[ic as usize * 4 + 3] as f64,
                ];
                let slot_index = self.source_slot[ia as usize];
                let mut clipper = std::mem::take(&mut self.clipper);
                let clips = std::mem::take(&mut self.clips);
                let mut appended: Vec<u32> = Vec::with_capacity(8);
                if let Some(clip) = clips.get(clip_id) {
                    clipper.clip_triangle(ax, ay, bx, by, cx, cy, clip, |points| {
                        appended.clear();
                        let mut p = 0usize;
                        while p + 1 < points.len() {
                            let x = points[p];
                            let y = points[p + 1];
                            p += 2;
                            let [wa, wb, wc] =
                                barycentric(x, y, ax, ay, bx, by, cx, cy);
                            let u = ua * wa + ub * wb + uc * wc;
                            let v = va * wa + vb * wb + vc * wc;
                            let color = [
                                ca[0] * wa + cb[0] * wb + cc[0] * wc,
                                ca[1] * wa + cb[1] * wb + cc[1] * wc,
                                ca[2] * wa + cb[2] * wb + cc[2] * wc,
                                ca[3] * wa + cb[3] * wb + cc[3] * wc,
                            ];
                            let index = self.append_vertex(x, y, u, v, &color, slot_index);
                            appended.push(index);
                        }
                        let mut t = 1usize;
                        while t + 1 < appended.len() {
                            buffer.push(appended[0]);
                            buffer.push(appended[t]);
                            buffer.push(appended[t + 1]);
                            t += 1;
                        }
                    });
                }
                self.clips = clips;
                self.clipper = clipper;
            }
            self.group_buffers[g] = buffer;
            self.staging_indices = scratch;
        }
    }

    fn write_meta(&mut self, meta: &mut Vec<u32>) {
        meta.resize(META_LEN, 0);
        meta[0] = self.vertex_count as u32;
        meta[1] = self.groups.len() as u32;
        meta[2] = (self.anchors_meta.len() / 4) as u32;
        meta[3] = (self.clip_meta.len() / 6) as u32;
        meta[4] = if self.had_weighted { 1 } else { 0 };
        meta[5] = self.capacity as u32;
        meta[6] = self.index_revision;
        meta[7] = if self.indices_changed { 1 } else { 0 };
        meta[8] = self.indices.len() as u32;
        meta[9] = self.clip_points.len() as u32;
        meta[10] = self.clip_pieces.len() as u32;
        meta[11] = (self.clip_piece_meta.len() / 2) as u32;
        meta[12] = self.positions.as_ptr() as usize as u32;
        meta[13] = self.uvs.as_ptr() as usize as u32;
        meta[14] = self.colors.as_ptr() as usize as u32;
        meta[15] = self.source_slot.as_ptr() as usize as u32;
        meta[16] = self.source_vertex.as_ptr() as usize as u32;
        meta[17] = self.vertex_clip.as_ptr() as usize as u32;
        meta[18] = self.indices.as_ptr() as usize as u32;
        meta[19] = self.groups_meta.as_ptr() as usize as u32;
        meta[20] = self.groups_color.as_ptr() as usize as u32;
        meta[21] = self.anchors_meta.as_ptr() as usize as u32;
        meta[22] = self.clip_meta.as_ptr() as usize as u32;
        meta[23] = self.clip_piece_meta.as_ptr() as usize as u32;
        meta[24] = self.clip_points.as_ptr() as usize as u32;
        meta[25] = self.clip_pieces.as_ptr() as usize as u32;
        meta[26] = self.bounds.as_ptr() as usize as u32;
    }
}

pub struct MeshScene {
    data: SceneData,
    inputs: FrameInputs,
    out: BuildOutput,
    meta: Vec<u32>,
}

impl MeshScene {
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, String> {
        let mut reader = Reader::new(bytes);
        if reader.u32()? != MAGIC {
            return Err("invalid mesh scene magic".to_string());
        }
        if reader.u32()? != VERSION {
            return Err("unsupported mesh scene version".to_string());
        }
        let slot_count = reader.u32()? as usize;
        let attachment_count = reader.u32()? as usize;
        let bone_count = reader.u32()? as usize;
        let bind_len = reader.u32()? as usize;

        let mut slots = Vec::with_capacity(slot_count);
        for _ in 0..slot_count {
            slots.push(Slot {
                bone_index: reader.i32()?,
                blend_mode: reader.i32()?,
                att_start: reader.u32()?,
                att_count: reader.u32()?,
            });
        }
        let bindposes = reader.f32_vec(bind_len)?;

        let mut attachments = Vec::with_capacity(attachment_count);
        for _ in 0..attachment_count {
            let kind = reader.u32()?;
            let material = reader.i32()?;
            let pos = [reader.f64()?, reader.f64()?];
            let rot = reader.f64()?;
            let scale = [reader.f64()?, reader.f64()?];
            let size = [reader.f64()?, reader.f64()?];
            let content_offset = [reader.f64()?, reader.f64()?];
            let color = [reader.f64()?, reader.f64()?, reader.f64()?, reader.f64()?];
            let flags = reader.u32()?;
            let vertices_len = reader.u32()? as usize;
            let uvs_len = reader.u32()? as usize;
            let triangles_len = reader.u32()? as usize;
            let clip_end_slot = reader.i32()?;
            let clip_flags = reader.u32()?;

            let vertices = reader.f32_vec(vertices_len)?;
            let uvs = reader.f32_vec(uvs_len)?;
            let triangles = reader.u32_vec(triangles_len)?;
            let weighted = flags & 2 != 0;
            let point_count = vertices.len() / 2;
            let (weight_bones, weights) = if weighted {
                let bones = reader.i32_vec(point_count * 4)?;
                let weights = reader.f64_vec(point_count * 12)?;
                (bones, weights)
            } else {
                (Vec::new(), Vec::new())
            };
            attachments.push(Attachment {
                kind,
                material,
                pos,
                rot,
                scale,
                size,
                content_offset,
                color,
                ffd_in_bone_space: flags & 1 != 0,
                weighted,
                vertices,
                uvs,
                triangles,
                weight_bones,
                weights,
                clip_end_slot,
                clip_inverse: clip_flags & 1 != 0,
                clip_convex: clip_flags & 2 != 0,
            });
        }

        let mut deform_meta = vec![0i32; slot_count * 3];
        for i in 0..slot_count {
            deform_meta[i * 3] = -1;
            deform_meta[i * 3 + 1] = -1;
            deform_meta[i * 3 + 2] = 0;
        }
        let draw_order: Vec<i32> = (0..slot_count as i32).collect();
        let inputs = FrameInputs {
            draw_order,
            slot_visible: vec![1u8; slot_count],
            slot_display: vec![0i32; slot_count],
            slot_colors: vec![1.0f64; slot_count * 4],
            deform_meta,
            deform_data: Vec::new(),
            world_upload: vec![0.0f32; bone_count * 16],
        };
        let out = BuildOutput::new();
        let meta = vec![0u32; META_LEN];
        let mut scene = Self {
            data: SceneData {
                slots,
                attachments,
                bindposes,
                bone_count,
            },
            inputs,
            out,
            meta,
        };
        scene.out.write_meta(&mut scene.meta);
        Ok(scene)
    }

    pub fn build(
        &mut self,
        world: Option<&[f32]>,
        tint: &[f64; 4],
        isolate_slot: i32,
        isolate_display: i32,
    ) {
        let Self {
            data,
            inputs,
            out,
            meta,
        } = self;
        let world = world.unwrap_or(&inputs.world_upload);
        out.build(data, inputs, world, tint, isolate_slot, isolate_display);
        out.write_meta(meta);
    }

    pub fn meta_ptr(&self) -> *const u32 {
        self.meta.as_ptr()
    }

    pub fn draw_order_ptr(&mut self) -> *mut i32 {
        self.inputs.draw_order.as_mut_ptr()
    }

    pub fn slot_visible_ptr(&mut self) -> *mut u8 {
        self.inputs.slot_visible.as_mut_ptr()
    }

    pub fn slot_display_ptr(&mut self) -> *mut i32 {
        self.inputs.slot_display.as_mut_ptr()
    }

    pub fn slot_colors_ptr(&mut self) -> *mut f64 {
        self.inputs.slot_colors.as_mut_ptr()
    }

    pub fn deform_meta_ptr(&mut self) -> *mut i32 {
        self.inputs.deform_meta.as_mut_ptr()
    }

    pub fn world_ptr(&mut self) -> *mut f32 {
        self.inputs.world_upload.as_mut_ptr()
    }

    pub fn deform_prepare(&mut self, total: usize) -> *mut f64 {
        self.inputs.deform_data.resize(total, 0.0);
        self.inputs.deform_data.as_mut_ptr()
    }

    pub fn slot_count(&self) -> usize {
        self.data.slots.len()
    }

    pub fn bone_count(&self) -> usize {
        self.data.bone_count
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pack_color_key_matches_js_rounding() {
        let key = pack_color_key(&[1.0, 0.5, 0.5, 1.0]);
        assert_eq!(key, 0xff8080ff);
    }
}
