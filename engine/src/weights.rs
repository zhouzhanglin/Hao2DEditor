//! Auto-weight solver and weight packing kernels matching
//! `autoWeights` in `src/editor/commands/authoringCommands.ts` and
//! `normalizeWeights`/`packVertex` in `src/core/codec/compile.ts`.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, Debug)]
pub struct BoneSegment {
    pub ax: f64,
    pub ay: f64,
    pub bx: f64,
    pub by: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WeightMethod {
    Heat,
    Geodesic,
    Distance,
}

pub struct WeightGroup {
    pub vertices: Vec<i32>,
    pub xs: Vec<f64>,
    pub ys: Vec<f64>,
    pub triangles: Vec<i32>,
}

pub struct WeightInput {
    pub method: WeightMethod,
    pub falloff: f64,
    pub max_bones: usize,
    pub heat_budget: f64,
    pub bones: Vec<BoneSegment>,
    pub groups: Vec<WeightGroup>,
}

#[derive(Clone, Debug)]
pub struct WeightEntry {
    pub vertex: i32,
    pub bones: [i32; 4],
    pub weights: [f64; 4],
    pub count: u8,
}

impl Default for WeightEntry {
    fn default() -> Self {
        Self {
            vertex: 0,
            bones: [0; 4],
            weights: [0.0; 4],
            count: 0,
        }
    }
}

pub struct WeightGroupResult {
    pub degraded: bool,
    pub vertex_count: u32,
    pub triangle_count: u32,
    pub entries: Vec<WeightEntry>,
}

pub struct WeightOutput {
    pub groups: Vec<WeightGroupResult>,
}

fn closest_on_segment(px: f64, py: f64, bone: &BoneSegment) -> (f64, f64, f64) {
    let dx = bone.bx - bone.ax;
    let dy = bone.by - bone.ay;
    let length_sq = dx * dx + dy * dy;
    let t = if length_sq > 1e-12 {
        (((px - bone.ax) * dx + (py - bone.ay) * dy) / length_sq)
            .max(0.0)
            .min(1.0)
    } else {
        0.0
    };
    let x = bone.ax + dx * t;
    let y = bone.ay + dy * t;
    (x, y, (px - x).hypot(py - y))
}

fn distance_to_segment(px: f64, py: f64, bone: &BoneSegment) -> f64 {
    let dx = bone.bx - bone.ax;
    let dy = bone.by - bone.ay;
    let length_sq = dx * dx + dy * dy;
    if length_sq < 1e-9 {
        return (px - bone.ax).hypot(py - bone.ay);
    }
    let t = (((px - bone.ax) * dx + (py - bone.ay) * dy) / length_sq)
        .max(0.0)
        .min(1.0);
    (px - (bone.ax + t * dx)).hypot(py - (bone.ay + t * dy))
}

fn bone_radius(bone: &BoneSegment, diagonal: f64) -> f64 {
    let length = (bone.bx - bone.ax).hypot(bone.by - bone.ay);
    (length * 0.12).max(diagonal * 0.004).max(1e-3)
}

fn segments_cross(
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
    cx: f64,
    cy: f64,
    dx: f64,
    dy: f64,
) -> bool {
    let o1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    let o2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
    let o3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
    let o4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
    ((o1 > 0.0 && o2 < 0.0) || (o1 < 0.0 && o2 > 0.0))
        && ((o3 > 0.0 && o4 < 0.0) || (o3 < 0.0 && o4 > 0.0))
}

struct EdgeIndex {
    cell: f64,
    buckets: HashMap<u64, Vec<u32>>,
    edges: Vec<[f64; 4]>,
}

fn cell_key(ix: i64, iy: i64) -> u64 {
    ((ix as u64) << 32) | ((iy as u64) & 0xffff_ffff)
}

impl EdgeIndex {
    fn blocked(&self, from_x: f64, from_y: f64, to_x: f64, to_y: f64) -> bool {
        let x0 = (from_x.min(to_x) / self.cell).floor() as i64;
        let x1 = (from_x.max(to_x) / self.cell).floor() as i64;
        let y0 = (from_y.min(to_y) / self.cell).floor() as i64;
        let y1 = (from_y.max(to_y) / self.cell).floor() as i64;
        for ix in x0..=x1 {
            for iy in y0..=y1 {
                if let Some(list) = self.buckets.get(&cell_key(ix, iy)) {
                    for &id in list {
                        let edge = self.edges[id as usize];
                        if segments_cross(
                            from_x, from_y, to_x, to_y, edge[0], edge[1], edge[2], edge[3],
                        ) {
                            return true;
                        }
                    }
                }
            }
        }
        false
    }
}

struct Surface<'a> {
    request_vertices: &'a [i32],
    request_xs: &'a [f64],
    request_ys: &'a [f64],
    sorted_vertices: Vec<i32>,
    local_of: HashMap<i32, usize>,
    local_xs: Vec<f64>,
    local_ys: Vec<f64>,
    triangles: &'a [i32],
}

impl<'a> Surface<'a> {
    fn new(group: &'a WeightGroup) -> Self {
        let mut sorted_vertices: Vec<i32> = group.vertices.clone();
        sorted_vertices.sort_unstable();
        let count = sorted_vertices.len();
        let mut local_of = HashMap::with_capacity(count);
        for (local, &vertex) in sorted_vertices.iter().enumerate() {
            local_of.insert(vertex, local);
        }
        let mut position_of = HashMap::with_capacity(count);
        for (position, &vertex) in group.vertices.iter().enumerate() {
            position_of.insert(vertex, position);
        }
        let mut local_xs = vec![0.0; count];
        let mut local_ys = vec![0.0; count];
        for (local, &vertex) in sorted_vertices.iter().enumerate() {
            let position = position_of[&vertex];
            local_xs[local] = group.xs[position];
            local_ys[local] = group.ys[position];
        }
        Self {
            request_vertices: &group.vertices,
            request_xs: &group.xs,
            request_ys: &group.ys,
            sorted_vertices,
            local_of,
            local_xs,
            local_ys,
            triangles: &group.triangles,
        }
    }

    fn count(&self) -> usize {
        self.sorted_vertices.len()
    }

    fn adjacency(&self) -> Vec<Vec<(usize, f64)>> {
        let mut graph: Vec<Vec<(usize, f64)>> = vec![Vec::new(); self.count()];
        let tris = self.triangles;
        let mut i = 0usize;
        while i + 2 < tris.len() {
            let a = tris[i];
            let b = tris[i + 1];
            let c = tris[i + 2];
            self.link(&mut graph, a, b);
            self.link(&mut graph, b, c);
            self.link(&mut graph, c, a);
            i += 3;
        }
        graph
    }

    fn link(&self, graph: &mut [Vec<(usize, f64)>], a: i32, b: i32) {
        let (Some(&la), Some(&lb)) = (self.local_of.get(&a), self.local_of.get(&b)) else {
            return;
        };
        let len = (self.local_xs[lb] - self.local_xs[la]).hypot(self.local_ys[lb] - self.local_ys[la]);
        graph[la].push((lb, len));
        graph[lb].push((la, len));
    }

    fn local_coords(&self, vertex: i32) -> Option<(f64, f64)> {
        self.local_of
            .get(&vertex)
            .map(|&local| (self.local_xs[local], self.local_ys[local]))
    }

    fn surface_metrics(&self) -> (f64, f64) {
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        for i in 0..self.request_vertices.len() {
            let x = self.request_xs[i];
            let y = self.request_ys[i];
            if x < min_x {
                min_x = x;
            }
            if y < min_y {
                min_y = y;
            }
            if x > max_x {
                max_x = x;
            }
            if y > max_y {
                max_y = y;
            }
        }
        let diagonal = (max_x - min_x).hypot(max_y - min_y);
        let mut lengths: Vec<f64> = Vec::new();
        let tris = self.triangles;
        let step = (tris.len() / 300).max(1);
        let mut i = 0usize;
        while i + 2 < tris.len() {
            if let (Some(a), Some(b)) = (self.local_coords(tris[i]), self.local_coords(tris[i + 1])) {
                lengths.push((b.0 - a.0).hypot(b.1 - a.1));
            }
            i += 3 * step;
        }
        lengths.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
        let median_edge = if lengths.is_empty() {
            diagonal * 0.02
        } else {
            lengths[lengths.len() / 2]
        };
        (diagonal, median_edge)
    }

    fn edge_index(&self, cell: f64) -> Option<EdgeIndex> {
        let mut edges: Vec<[f64; 4]> = Vec::new();
        let mut buckets: HashMap<u64, Vec<u32>> = HashMap::new();
        let mut seen: HashSet<(i32, i32)> = HashSet::new();
        let tris = self.triangles;
        let mut i = 0usize;
        while i + 2 < tris.len() {
            self.push_edge(&mut edges, &mut buckets, &mut seen, tris[i], tris[i + 1], cell);
            self.push_edge(&mut edges, &mut buckets, &mut seen, tris[i + 1], tris[i + 2], cell);
            self.push_edge(&mut edges, &mut buckets, &mut seen, tris[i + 2], tris[i], cell);
            i += 3;
        }
        if edges.is_empty() {
            None
        } else {
            Some(EdgeIndex {
                cell,
                buckets,
                edges,
            })
        }
    }

    fn push_edge(
        &self,
        edges: &mut Vec<[f64; 4]>,
        buckets: &mut HashMap<u64, Vec<u32>>,
        seen: &mut HashSet<(i32, i32)>,
        a: i32,
        b: i32,
        cell: f64,
    ) {
        let (Some(pa), Some(pb)) = (self.local_coords(a), self.local_coords(b)) else {
            return;
        };
        let key = (a.min(b), a.max(b));
        if !seen.insert(key) {
            return;
        }
        let id = edges.len() as u32;
        edges.push([pa.0, pa.1, pb.0, pb.1]);
        let x0 = (pa.0.min(pb.0) / cell).floor() as i64;
        let x1 = (pa.0.max(pb.0) / cell).floor() as i64;
        let y0 = (pa.1.min(pb.1) / cell).floor() as i64;
        let y1 = (pa.1.max(pb.1) / cell).floor() as i64;
        for ix in x0..=x1 {
            for iy in y0..=y1 {
                buckets.entry(cell_key(ix, iy)).or_default().push(id);
            }
        }
    }

    fn bone_seeds(&self, bone: &BoneSegment, radius: f64, edges: Option<&EdgeIndex>) -> Vec<(i32, f64)> {
        let mut hits: Vec<(i32, f64, f64, f64)> = Vec::with_capacity(self.request_vertices.len());
        let mut nearest_index: isize = -1;
        let mut nearest_distance = f64::INFINITY;
        for i in 0..self.request_vertices.len() {
            let hit = closest_on_segment(self.request_xs[i], self.request_ys[i], bone);
            hits.push((self.request_vertices[i], hit.0, hit.1, hit.2));
            if hit.2 < nearest_distance {
                nearest_distance = hit.2;
                nearest_index = i as isize;
            }
        }
        let mut seeds: Vec<(i32, f64)> = Vec::new();
        for &(vertex, hit_x, hit_y, distance) in &hits {
            if distance > radius {
                continue;
            }
            let Some((px, py)) = self.local_coords(vertex) else {
                continue;
            };
            if let Some(index) = edges {
                if index.blocked(px, py, hit_x, hit_y) {
                    continue;
                }
            }
            seeds.push((vertex, distance));
        }
        if !seeds.is_empty() {
            return seeds;
        }
        let fallback_cut = nearest_distance * 1.5 + 1e-9;
        for &(vertex, hit_x, hit_y, distance) in &hits {
            if distance > fallback_cut {
                continue;
            }
            let Some((px, py)) = self.local_coords(vertex) else {
                continue;
            };
            if let Some(index) = edges {
                if index.blocked(px, py, hit_x, hit_y) {
                    continue;
                }
            }
            seeds.push((vertex, distance));
        }
        if seeds.is_empty() && nearest_index >= 0 {
            let source = nearest_index as usize;
            seeds.push((self.request_vertices[source], nearest_distance));
        }
        seeds
    }
}

struct MinHeap {
    data: Vec<(f64, usize)>,
}

impl MinHeap {
    fn new() -> Self {
        Self { data: Vec::new() }
    }

    fn len(&self) -> usize {
        self.data.len()
    }

    fn push(&mut self, d: f64, v: usize) {
        self.data.push((d, v));
        let mut index = self.data.len() - 1;
        while index > 0 {
            let parent = (index - 1) >> 1;
            if self.data[parent].0 <= self.data[index].0 {
                break;
            }
            self.data.swap(parent, index);
            index = parent;
        }
    }

    fn pop(&mut self) -> Option<(f64, usize)> {
        if self.data.is_empty() {
            return None;
        }
        let top = self.data[0];
        let last = self.data.pop().unwrap();
        if !self.data.is_empty() {
            self.data[0] = last;
            let mut index = 0usize;
            loop {
                let left = index * 2 + 1;
                let right = left + 1;
                let mut smallest = index;
                if left < self.data.len() && self.data[left].0 < self.data[smallest].0 {
                    smallest = left;
                }
                if right < self.data.len() && self.data[right].0 < self.data[smallest].0 {
                    smallest = right;
                }
                if smallest == index {
                    break;
                }
                self.data.swap(smallest, index);
                index = smallest;
            }
        }
        Some(top)
    }
}

fn geodesic_distances(graph: &[Vec<(usize, f64)>], surface: &Surface, seeds: &[(i32, f64)]) -> Vec<f64> {
    let count = surface.count();
    let mut dist = vec![f64::INFINITY; count];
    let mut heap = MinHeap::new();
    for &(vertex, distance) in seeds {
        if let Some(&local) = surface.local_of.get(&vertex) {
            dist[local] = distance;
            heap.push(distance, local);
        }
    }
    while heap.len() > 0 {
        let (d, v) = heap.pop().unwrap();
        if d > dist[v] + 1e-9 {
            continue;
        }
        for &(to, len) in &graph[v] {
            let next = d + len;
            if next + 1e-9 < dist[to] {
                dist[to] = next;
                heap.push(next, to);
            }
        }
    }
    dist
}

fn scores_to_entry(
    vertex: i32,
    scored: Vec<(usize, f64)>,
    max_bones: usize,
    threshold: f64,
    strict: bool,
) -> Option<WeightEntry> {
    let mut sorted = scored;
    sorted.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal));
    let top: Vec<(usize, f64)> = sorted
        .into_iter()
        .take(max_bones)
        .filter(|item| if strict { item.1 > threshold } else { item.1 > 0.0 })
        .collect();
    if top.is_empty() {
        return None;
    }
    let total: f64 = top.iter().map(|item| item.1).sum();
    if total <= threshold {
        return None;
    }
    let mut entry = WeightEntry {
        vertex,
        ..WeightEntry::default()
    };
    entry.count = top.len() as u8;
    for (k, &(bone, score)) in top.iter().enumerate() {
        entry.bones[k] = bone as i32;
        entry.weights[k] = score / total;
    }
    Some(entry)
}

fn heat_weights(
    surface: &Surface,
    bones: &[BoneSegment],
    falloff: f64,
    max_bones: usize,
) -> Vec<WeightEntry> {
    let count = surface.count();
    if count == 0 || bones.is_empty() {
        return Vec::new();
    }
    let iterations = 240usize;
    let tolerance = 1e-4;
    let lambda = 1.0f64;
    let graph = surface.adjacency();
    let offsets = {
        let mut offsets = Vec::with_capacity(count + 1);
        offsets.push(0usize);
        for neighbors in &graph {
            let last = *offsets.last().unwrap();
            offsets.push(last + neighbors.len());
        }
        offsets
    };
    let mut neighbors: Vec<usize> = Vec::with_capacity(offsets[count]);
    for list in &graph {
        for &(to, _) in list {
            neighbors.push(to);
        }
    }
    let (diagonal, median_edge) = surface.surface_metrics();
    let edge_index = surface.edge_index((median_edge * 2.0).max(1e-3));

    let mut fields: Vec<Vec<f32>> = Vec::with_capacity(bones.len());
    for bone in bones {
        let seeds = surface.bone_seeds(bone, bone_radius(bone, diagonal), edge_index.as_ref());
        let mut u = vec![0.0f32; count];
        let mut source = vec![0.0f32; count];
        for &(vertex, _) in &seeds {
            if let Some(&local) = surface.local_of.get(&vertex) {
                u[local] = 1.0;
                source[local] = 1.0;
            }
        }
        for _ in 0..iterations {
            let mut delta = 0.0f64;
            for i in 0..count {
                let start = offsets[i];
                let end = offsets[i + 1];
                let degree = (end - start) as f64;
                if degree == 0.0 {
                    continue;
                }
                let mut sum = 0.0f64;
                for k in start..end {
                    sum += u[neighbors[k]] as f64;
                }
                let next = (lambda * source[i] as f64 + sum) / (degree + lambda);
                let diff = (next - u[i] as f64).abs();
                if diff > delta {
                    delta = diff;
                }
                u[i] = next as f32;
            }
            if delta <= tolerance {
                break;
            }
        }
        fields.push(u);
    }

    let mut result = Vec::new();
    for i in 0..count {
        let mut best = 0.0f64;
        let mut scores: Vec<f64> = Vec::with_capacity(bones.len());
        for field in &fields {
            let value = (field[i] as f64).powf(falloff);
            scores.push(value);
            if value > best {
                best = value;
            }
        }
        let floor = best * 0.005;
        let top: Vec<(usize, f64)> = scores
            .into_iter()
            .enumerate()
            .filter(|item| item.1 > floor)
            .map(|(bone, score)| (bone, score))
            .collect();
        let mut sorted = top;
        sorted.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal));
        sorted.truncate(max_bones);
        let total: f64 = sorted.iter().map(|item| item.1).sum();
        if total <= 1e-9 {
            continue;
        }
        let mut entry = WeightEntry {
            vertex: surface.sorted_vertices[i],
            ..WeightEntry::default()
        };
        entry.count = sorted.len() as u8;
        for (k, &(bone, score)) in sorted.iter().enumerate() {
            entry.bones[k] = bone as i32;
            entry.weights[k] = score / total;
        }
        result.push(entry);
    }
    result
}

fn topology_weights(
    surface: &Surface,
    bones: &[BoneSegment],
    falloff: f64,
    max_bones: usize,
) -> Vec<WeightEntry> {
    let count = surface.count();
    if count == 0 || bones.is_empty() {
        return Vec::new();
    }
    let graph = surface.adjacency();
    let (diagonal, median_edge) = surface.surface_metrics();
    let edge_index = surface.edge_index((median_edge * 2.0).max(1e-3));
    let mut distances: Vec<Vec<f64>> = Vec::with_capacity(bones.len());
    for bone in bones {
        let seeds = surface.bone_seeds(bone, bone_radius(bone, diagonal), edge_index.as_ref());
        distances.push(geodesic_distances(&graph, surface, &seeds));
    }
    let mut result = Vec::new();
    for j in 0..surface.request_vertices.len() {
        let vertex = surface.request_vertices[j];
        let Some(&local) = surface.local_of.get(&vertex) else {
            continue;
        };
        let scored: Vec<(usize, f64)> = distances
            .iter()
            .enumerate()
            .map(|(bone, dist)| {
                let distance = dist[local];
                let score = if distance.is_finite() {
                    1.0 / distance.max(1e-4).powf(falloff)
                } else {
                    0.0
                };
                (bone, score)
            })
            .collect();
        let mut sorted = scored;
        sorted.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal));
        let top: Vec<(usize, f64)> = sorted
            .into_iter()
            .take(max_bones)
            .filter(|item| item.1 > 0.0)
            .collect();
        let total: f64 = top.iter().map(|item| item.1).sum();
        if total <= 0.0 {
            continue;
        }
        let mut entry = WeightEntry {
            vertex,
            ..WeightEntry::default()
        };
        entry.count = top.len() as u8;
        for (k, &(bone, score)) in top.iter().enumerate() {
            entry.bones[k] = bone as i32;
            entry.weights[k] = score / total;
        }
        result.push(entry);
    }
    result
}

fn distance_weights(group: &WeightGroup, bones: &[BoneSegment], falloff: f64, max_bones: usize) -> Vec<WeightEntry> {
    let mut result = Vec::new();
    if bones.is_empty() {
        return result;
    }
    for i in 0..group.vertices.len() {
        let x = group.xs[i];
        let y = group.ys[i];
        let scored: Vec<(usize, f64)> = bones
            .iter()
            .enumerate()
            .map(|(bone, segment)| {
                let distance = distance_to_segment(x, y, segment);
                let score = 1.0 / distance.max(1e-4).powf(falloff);
                (bone, score)
            })
            .collect();
        let entry = scores_to_entry(group.vertices[i], scored, max_bones, 0.0, false).unwrap_or(
            WeightEntry {
                vertex: group.vertices[i],
                ..WeightEntry::default()
            },
        );
        result.push(entry);
    }
    result
}

pub fn solve_weights(input: &WeightInput) -> WeightOutput {
    let max_bones = input.max_bones.max(1).min(4);
    let falloff = input.falloff.max(1.0);
    let mut groups = Vec::with_capacity(input.groups.len());
    for group in &input.groups {
        let triangle_count = (group.triangles.len() / 3) as u32;
        if input.method == WeightMethod::Distance {
            let entries = distance_weights(group, &input.bones, falloff, max_bones);
            groups.push(WeightGroupResult {
                degraded: false,
                vertex_count: group.vertices.len() as u32,
                triangle_count,
                entries,
            });
            continue;
        }
        let count = group.vertices.len();
        let too_heavy = count > 20000
            || (input.bones.len() as f64) * (triangle_count as f64) > input.heat_budget;
        let degraded = input.method == WeightMethod::Heat && too_heavy;
        let surface = Surface::new(group);
        let entries = if input.method == WeightMethod::Heat && !too_heavy {
            heat_weights(&surface, &input.bones, falloff, max_bones)
        } else {
            topology_weights(&surface, &input.bones, falloff, max_bones)
        };
        groups.push(WeightGroupResult {
            degraded,
            vertex_count: count as u32,
            triangle_count,
            entries,
        });
    }
    WeightOutput { groups }
}

// ---------------- Weight packing (compile.ts normalizeWeights + packVertex) ----------------

pub struct WeightPackInput<'a> {
    /// 2 f64 values per vertex: original authoring-space x/y.
    pub vertices: &'a [f64],
    pub counts: &'a [u32],
    pub bone_indices: &'a [i32],
    pub entry_weights: &'a [f64],
    pub local_matrix: &'a [f32],
    pub bindposes: &'a [f32],
    pub slot_bone: i32,
}

pub struct WeightPackOutput {
    pub bones: Vec<i32>,
    pub values: Vec<f64>,
}

/// Mirrors `normalizeWeights` + `packVertex` from `compile.ts`.
pub fn pack_vertex_weights(input: &WeightPackInput) -> WeightPackOutput {
    let vertex_count = input.counts.len();
    let mut bones = vec![0i32; vertex_count * 4];
    let mut values = vec![0.0f64; vertex_count * 12];
    let bone_count = ((input.bindposes.len() / 16) as i64).max(1) as i64;
    let local = input.local_matrix;
    let bp = input.bindposes;
    let mut cursor = 0usize;
    for i in 0..vertex_count {
        let count = input.counts[i] as usize;
        let start = cursor;
        cursor += count;
        let mut merged: Vec<(usize, f64)> = Vec::new();
        for e in 0..count {
            let index = input.bone_indices.get(start + e).copied().unwrap_or(0);
            let weight = input.entry_weights.get(start + e).copied().unwrap_or(0.0);
            if index < 0 {
                continue;
            }
            let key = index as usize;
            if let Some(item) = merged.iter_mut().find(|item| item.0 == key) {
                item.1 += weight;
            } else {
                merged.push((key, weight));
            }
        }
        let mut packed: Vec<(usize, f64)> = merged.into_iter().filter(|item| item.1 > 1e-6).collect();
        packed.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal));
        packed.truncate(4);
        let total: f64 = packed.iter().map(|item| item.1).sum();
        if total > 1e-8 {
            for item in &mut packed {
                item.1 /= total;
            }
        } else {
            packed.clear();
        }
        if packed.is_empty() {
            let fallback = if input.slot_bone >= 0 { input.slot_bone } else { 0 };
            packed.push((fallback as usize, 1.0));
        }
        let vx = input.vertices.get(i * 2).copied().unwrap_or(0.0);
        let vy = input.vertices.get(i * 2 + 1).copied().unwrap_or(0.0);
        let m0 = local.get(0).copied().unwrap_or(0.0) as f64;
        let m1 = local.get(1).copied().unwrap_or(0.0) as f64;
        let m4 = local.get(4).copied().unwrap_or(0.0) as f64;
        let m5 = local.get(5).copied().unwrap_or(0.0) as f64;
        let m12 = local.get(12).copied().unwrap_or(0.0) as f64;
        let m13 = local.get(13).copied().unwrap_or(0.0) as f64;
        let bind_x = m0 * vx + m4 * vy + m12;
        let bind_y = m1 * vx + m5 * vy + m13;
        for (k, &(raw_bone, weight)) in packed.iter().enumerate().take(4) {
            let bone = if (raw_bone as i64) < 0 {
                0i64
            } else if (raw_bone as i64) >= bone_count {
                bone_count - 1
            } else {
                raw_bone as i64
            };
            let o = (bone * 16) as usize;
            let b0 = bp.get(o).copied().unwrap_or(0.0) as f64;
            let b1 = bp.get(o + 1).copied().unwrap_or(0.0) as f64;
            let b4 = bp.get(o + 4).copied().unwrap_or(0.0) as f64;
            let b5 = bp.get(o + 5).copied().unwrap_or(0.0) as f64;
            let b12 = bp.get(o + 12).copied().unwrap_or(0.0) as f64;
            let b13 = bp.get(o + 13).copied().unwrap_or(0.0) as f64;
            bones[i * 4 + k] = bone as i32;
            values[i * 12 + k * 2] = b0 * bind_x + b4 * bind_y + b12;
            values[i * 12 + k * 2 + 1] = b1 * bind_x + b5 * bind_y + b13;
            values[i * 12 + 8 + k] = weight;
        }
    }
    WeightPackOutput { bones, values }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bone(ax: f64, ay: f64, bx: f64, by: f64) -> BoneSegment {
        BoneSegment { ax, ay, bx, by }
    }

    #[test]
    fn distance_weights_respect_max_and_normalize() {
        let input = WeightInput {
            method: WeightMethod::Distance,
            falloff: 2.0,
            max_bones: 4,
            heat_budget: 3_300_000.0,
            bones: vec![bone(0.0, 0.0, 1.0, 0.0), bone(10.0, 0.0, 11.0, 0.0)],
            groups: vec![WeightGroup {
                vertices: vec![0, 1],
                xs: vec![0.0, 10.0],
                ys: vec![0.0, 0.0],
                triangles: vec![],
            }],
        };
        let output = solve_weights(&input);
        assert_eq!(output.groups.len(), 1);
        let entries = &output.groups[0].entries;
        assert_eq!(entries.len(), 2);
        for entry in entries {
            assert!(entry.count >= 1 && entry.count <= 4);
            let sum: f64 = (0..entry.count as usize).map(|k| entry.weights[k]).sum();
            assert!((sum - 1.0).abs() < 1e-9);
        }
        assert_eq!(entries[0].bones[0], 0);
        assert!(entries[0].weights[0] > 0.999999);
        assert_eq!(entries[1].bones[0], 1);
        assert!(entries[1].weights[0] > 0.999999);
    }

    #[test]
    fn heat_weights_degrade_flag_and_entries() {
        let group = WeightGroup {
            vertices: vec![0, 1, 2, 3],
            xs: vec![0.0, 1.0, 1.0, 0.0],
            ys: vec![0.0, 0.0, 1.0, 1.0],
            triangles: vec![0, 1, 2, 0, 2, 3],
        };
        let input = WeightInput {
            method: WeightMethod::Heat,
            falloff: 2.0,
            max_bones: 4,
            heat_budget: 0.0,
            bones: vec![bone(0.2, 0.0, 0.2, 1.0)],
            groups: vec![WeightGroup {
                vertices: group.vertices.clone(),
                xs: group.xs.clone(),
                ys: group.ys.clone(),
                triangles: group.triangles.clone(),
            }],
        };
        let output = solve_weights(&input);
        assert!(output.groups[0].degraded);
        assert_eq!(output.groups[0].triangle_count, 2);
        let entries = &output.groups[0].entries;
        assert!(!entries.is_empty());
        for entry in entries {
            let sum: f64 = (0..entry.count as usize).map(|k| entry.weights[k]).sum();
            assert!((sum - 1.0).abs() < 1e-6);
        }

        let mut ok = input;
        ok.heat_budget = 1_000_000.0;
        let output = solve_weights(&ok);
        assert!(!output.groups[0].degraded);
        assert!(!output.groups[0].entries.is_empty());
    }

    #[test]
    fn geodesic_prefers_surface_connected_bone() {
        // Two disconnected triangles, one near each bone.
        let input = WeightInput {
            method: WeightMethod::Geodesic,
            falloff: 2.0,
            max_bones: 4,
            heat_budget: 1_000_000.0,
            bones: vec![bone(0.2, -0.2, 0.2, 0.2), bone(2.2, -0.2, 2.2, 0.2)],
            groups: vec![WeightGroup {
                vertices: vec![0, 1, 2, 3, 4, 5],
                xs: vec![0.0, 0.4, 0.4, 2.0, 2.4, 2.4],
                ys: vec![0.0, 0.0, 0.4, 0.0, 0.0, 0.4],
                triangles: vec![0, 1, 2, 3, 4, 5],
            }],
        };
        let output = solve_weights(&input);
        let entries = &output.groups[0].entries;
        let bone_of = |vertex: i32| {
            entries
                .iter()
                .find(|entry| entry.vertex == vertex)
                .and_then(|entry| entry.bones.first().copied())
        };
        assert_eq!(bone_of(0), Some(0));
        assert_eq!(bone_of(3), Some(1));
    }

    #[test]
    fn pack_vertex_weights_merges_and_normalizes_top4() {
        let mut bindposes: Vec<f32> = Vec::with_capacity(64);
        for _ in 0..4 {
            bindposes.extend_from_slice(&[
                1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
            ]);
        }
        let local = [1.0f32, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 5.0, 6.0, 0.0, 1.0];
        let counts = [5u32, 0u32];
        let bone_indices = [0i32, 1, 2, 0, 3];
        let entry_weights = [0.2f64, 0.3, 0.1, 0.3, 0.1];
        let vertices = [1.0f64, 2.0, 3.0, 4.0];
        let output = pack_vertex_weights(&WeightPackInput {
            vertices: &vertices,
            counts: &counts,
            bone_indices: &bone_indices,
            entry_weights: &entry_weights,
            local_matrix: &local,
            bindposes: &bindposes,
            slot_bone: 0,
        });
        assert_eq!(output.bones[0], 0);
        assert_eq!(output.bones[1], 1);
        assert_eq!(output.bones[2], 2);
        assert_eq!(output.bones[3], 3);
        // merged: bone0 = 0.5, bone1 = 0.3, bone2 = 0.1, bone3 = 0.1 -> total 1.0
        let sum: f64 = output.values[8] + output.values[9] + output.values[10] + output.values[11];
        assert!((sum - 1.0).abs() < 1e-9);
        assert!((output.values[8] - 0.5).abs() < 1e-9);
        assert!((output.values[0] - 6.0).abs() < 1e-9);
        assert!((output.values[1] - 8.0).abs() < 1e-9);
        // second vertex has no weights -> default slot bone 0 with weight 1
        assert_eq!(output.bones[4], 0);
        assert!((output.values[20] - 1.0).abs() < 1e-9);
        assert!((output.values[12] - 8.0).abs() < 1e-9);
    }
}
