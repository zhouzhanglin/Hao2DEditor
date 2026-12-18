//! Contour auto-mesh generation matching `src/core/mesh/autoMesh.ts`.

use crate::clip::{triangulate_polygon, Point};

pub struct AutoMeshParams {
    pub size_x: f64,
    pub size_y: f64,
    pub u0: f64,
    pub v0: f64,
    pub u1: f64,
    pub v1: f64,
    pub threshold: f64,
    pub limit: f64,
    pub divisions: f64,
    pub max_vertices: f64,
}

pub struct AutoMeshOutput {
    /// 2 f64 values per vertex.
    pub vertices: Vec<f64>,
    /// 2 f64 values per vertex.
    pub uvs: Vec<f64>,
    pub triangles: Vec<u32>,
    pub edges: Vec<u32>,
    pub hull: u32,
    pub mask_width: u32,
    pub mask_height: u32,
    pub coverage: f64,
}

struct Cropped {
    width: usize,
    height: usize,
    alpha: Vec<u8>,
}

struct BinaryMask {
    width: usize,
    height: usize,
    data: Vec<u8>,
}

#[derive(Clone, Copy)]
struct Point64 {
    x: f64,
    y: f64,
}

fn crop_to_uv_rect(alpha: &[u8], width: f64, height: f64, params: &AutoMeshParams) -> Option<Cropped> {
    let width = (width.floor().max(1.0)) as usize;
    let height = (height.floor().max(1.0)) as usize;
    let x0 = (params.u0 * width as f64)
        .floor()
        .max(0.0)
        .min((width - 1) as f64) as usize;
    let x1 = ((params.u1 * width as f64).ceil().min(width as f64)).max((x0 + 1) as f64) as usize;
    let y0 = ((1.0 - params.v1) * height as f64)
        .floor()
        .max(0.0)
        .min((height - 1) as f64) as usize;
    let y1 = (((1.0 - params.v0) * height as f64).ceil().min(height as f64)).max((y0 + 1) as f64) as usize;
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    let out_width = x1 - x0;
    let out_height = y1 - y0;
    let mut out_alpha = vec![0u8; out_width * out_height];
    for y in 0..out_height {
        let from = (y0 + y) * width + x0;
        let to = (y * out_width) as usize;
        for x in 0..out_width {
            let value = alpha.get(from + x).copied().unwrap_or(0);
            out_alpha[to + x] = value;
        }
    }
    Some(Cropped {
        width: out_width,
        height: out_height,
        alpha: out_alpha,
    })
}

fn build_binary_mask(cropped: &Cropped, threshold: f64, limit: f64) -> Option<BinaryMask> {
    let source_width = cropped.width.max(1);
    let source_height = cropped.height.max(1);
    let limit = limit.max(1.0);
    let longest = source_width.max(source_height) as f64;
    let scale = ((longest / limit).ceil().max(1.0)) as usize;
    let width = (source_width + scale - 1) / scale;
    let height = (source_height + scale - 1) / scale;
    let mut data = vec![0u8; width * height];
    let mut any = false;
    for y in 0..height {
        let y0 = y * scale;
        let y1 = source_height.min(y0 + scale);
        for x in 0..width {
            let x0 = x * scale;
            let x1 = source_width.min(x0 + scale);
            let mut opaque = false;
            for py in y0..y1 {
                if opaque {
                    break;
                }
                let row = py * source_width;
                for px in x0..x1 {
                    if cropped.alpha[row + px] as f64 >= threshold {
                        opaque = true;
                        break;
                    }
                }
            }
            if opaque {
                data[y * width + x] = 1;
                any = true;
            }
        }
    }
    if any {
        Some(BinaryMask {
            width,
            height,
            data,
        })
    } else {
        None
    }
}

fn largest_component(mask: &BinaryMask) -> Option<Vec<u8>> {
    let width = mask.width;
    let height = mask.height;
    let data = &mask.data;
    let mut seen = vec![0u8; width * height];
    let mut stack: Vec<usize> = Vec::new();
    let mut current: Vec<usize> = Vec::new();
    let mut best_cells: Vec<usize> = Vec::new();
    let mut best_size = 0usize;
    for start in 0..data.len() {
        if data[start] == 0 || seen[start] == 1 {
            continue;
        }
        stack.clear();
        current.clear();
        stack.push(start);
        seen[start] = 1;
        while let Some(index) = stack.pop() {
            current.push(index);
            let x = index % width;
            let y = (index - x) / width;
            if x > 0 && data[index - 1] == 1 && seen[index - 1] == 0 {
                seen[index - 1] = 1;
                stack.push(index - 1);
            }
            if x + 1 < width && data[index + 1] == 1 && seen[index + 1] == 0 {
                seen[index + 1] = 1;
                stack.push(index + 1);
            }
            if y > 0 && data[index - width] == 1 && seen[index - width] == 0 {
                seen[index - width] = 1;
                stack.push(index - width);
            }
            if y + 1 < height && data[index + width] == 1 && seen[index + width] == 0 {
                seen[index + width] = 1;
                stack.push(index + width);
            }
        }
        let count = current.len();
        if count > best_size {
            best_size = count;
            best_cells.clear();
            best_cells.extend_from_slice(&current);
        }
    }
    if best_size == 0 {
        return None;
    }
    let mut out = vec![0u8; width * height];
    for &cell in &best_cells {
        out[cell] = 1;
    }
    Some(out)
}

fn trace_outline(component: &[u8], width: usize, height: usize) -> Vec<Point64> {
    let at = |x: isize, y: isize| -> bool {
        if x < 0 || y < 0 || x >= width as isize || y >= height as isize {
            return false;
        }
        component[(y as usize) * width + x as usize] == 1
    };
    let key = |x: usize, y: usize| -> usize { y * (width + 2) + x };
    let mut next: std::collections::HashMap<usize, usize> = std::collections::HashMap::new();
    let mut order: Vec<usize> = Vec::new();
    let mut add_edge = |x0: usize, y0: usize, x1: usize, y1: usize| {
        let from = key(x0, y0);
        if !next.contains_key(&from) {
            next.insert(from, key(x1, y1));
            order.push(from);
        }
    };
    for y in 0..height {
        for x in 0..width {
            let xi = x as isize;
            let yi = y as isize;
            if !at(xi, yi) {
                continue;
            }
            if !at(xi, yi - 1) {
                add_edge(x, y, x + 1, y);
            }
            if !at(xi + 1, yi) {
                add_edge(x + 1, y, x + 1, y + 1);
            }
            if !at(xi, yi + 1) {
                add_edge(x + 1, y + 1, x, y + 1);
            }
            if !at(xi - 1, yi) {
                add_edge(x, y + 1, x, y);
            }
        }
    }
    if next.is_empty() {
        return Vec::new();
    }
    let decode = |value: usize| -> Point64 {
        Point64 {
            x: (value % (width + 2)) as f64,
            y: (value / (width + 2)) as f64,
        }
    };
    let mut best_loop: Vec<Point64> = Vec::new();
    let mut visited: std::collections::HashSet<usize> = std::collections::HashSet::new();
    for &start in &order {
        if visited.contains(&start) {
            continue;
        }
        let mut current_loop: Vec<Point64> = Vec::new();
        let mut cursor: Option<usize> = Some(start);
        let mut guard = next.len() + 4;
        while let Some(value) = cursor {
            if guard == 0 {
                break;
            }
            guard -= 1;
            if visited.contains(&value) {
                break;
            }
            visited.insert(value);
            current_loop.push(decode(value));
            cursor = next.get(&value).copied();
            if cursor == Some(start) {
                break;
            }
        }
        if current_loop.len() > best_loop.len() {
            best_loop = current_loop;
        }
    }
    best_loop
}

fn bounds_of(points: &[Point64]) -> Vec<Point64> {
    if points.is_empty() {
        return Vec::new();
    }
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for point in points {
        if point.x < min_x {
            min_x = point.x;
        }
        if point.y < min_y {
            min_y = point.y;
        }
        if point.x > max_x {
            max_x = point.x;
        }
        if point.y > max_y {
            max_y = point.y;
        }
    }
    vec![
        Point64 { x: min_x, y: min_y },
        Point64 { x: max_x, y: min_y },
        Point64 { x: max_x, y: max_y },
        Point64 { x: min_x, y: max_y },
    ]
}

fn point_segment_distance_sq(point: Point64, a: Point64, b: Point64) -> f64 {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let length_sq = dx * dx + dy * dy;
    if length_sq <= 1e-12 {
        let px = point.x - a.x;
        let py = point.y - a.y;
        return px * px + py * py;
    }
    let mut t = ((point.x - a.x) * dx + (point.y - a.y) * dy) / length_sq;
    if t < 0.0 {
        t = 0.0;
    } else if t > 1.0 {
        t = 1.0;
    }
    let cx = a.x + t * dx;
    let cy = a.y + t * dy;
    let px = point.x - cx;
    let py = point.y - cy;
    px * px + py * py
}

fn douglas_peucker(points: &[Point64], tolerance: f64) -> Vec<Point64> {
    if points.len() <= 2 {
        return points.to_vec();
    }
    let tolerance_sq = tolerance * tolerance;
    let mut keep = vec![0u8; points.len()];
    keep[0] = 1;
    keep[points.len() - 1] = 1;
    let mut stack: Vec<(usize, usize)> = vec![(0, points.len() - 1)];
    while let Some((start, end)) = stack.pop() {
        let mut max_distance = -1.0f64;
        let mut index: isize = -1;
        for i in (start + 1)..end {
            let distance = point_segment_distance_sq(points[i], points[start], points[end]);
            if distance > max_distance {
                max_distance = distance;
                index = i as isize;
            }
        }
        if index > 0 && max_distance > tolerance_sq {
            let idx = index as usize;
            keep[idx] = 1;
            stack.push((start, idx));
            stack.push((idx, end));
        }
    }
    let mut out = Vec::new();
    for (i, &kept) in keep.iter().enumerate() {
        if kept == 1 {
            out.push(points[i]);
        }
    }
    out
}

fn simplify_closed(points: &[Point64], tolerance: f64) -> Vec<Point64> {
    let count = points.len();
    if count <= 4 {
        return points.to_vec();
    }
    let mut far_index = 0usize;
    let mut far_distance = -1.0f64;
    for i in 1..count {
        let dx = points[i].x - points[0].x;
        let dy = points[i].y - points[0].y;
        let distance = dx * dx + dy * dy;
        if distance > far_distance {
            far_distance = distance;
            far_index = i;
        }
    }
    let first = points[0..=far_index].to_vec();
    let mut second = points[far_index..count].to_vec();
    second.push(points[0]);
    let simplified_first = douglas_peucker(&first, tolerance);
    let simplified_second = douglas_peucker(&second, tolerance);
    let mut out = Vec::with_capacity(simplified_first.len() + simplified_second.len());
    out.extend_from_slice(&simplified_first[..simplified_first.len().saturating_sub(1)]);
    out.extend_from_slice(&simplified_second[..simplified_second.len().saturating_sub(1)]);
    out
}

fn simplify_to_target(points: &[Point64], target: usize) -> Vec<Point64> {
    if points.len() <= target {
        return points.to_vec();
    }
    let mut max_abs = 1.0f64;
    for point in points {
        max_abs = max_abs.max(point.x.abs()).max(point.y.abs());
    }
    let mut low = 0.0f64;
    let mut high = max_abs * 2.0;
    let mut best: Option<Vec<Point64>> = None;
    for _ in 0..28 {
        let mid = (low + high) / 2.0;
        let candidate = simplify_closed(points, mid);
        if candidate.len() > target {
            low = mid;
        } else if candidate.len() < 3 {
            high = mid;
        } else {
            best = Some(candidate);
            high = mid;
        }
        if high - low < 1e-3 {
            break;
        }
    }
    best.unwrap_or_else(|| points.to_vec())
}

pub fn build_auto_mesh(
    alpha: &[u8],
    width: f64,
    height: f64,
    params: &AutoMeshParams,
) -> Option<AutoMeshOutput> {
    let cropped = crop_to_uv_rect(alpha, width, height, params)?;
    let work = build_binary_mask(&cropped, params.threshold, params.limit)?;
    let component = largest_component(&work)?;
    let outline = trace_outline(&component, work.width, work.height);
    if outline.len() < 3 {
        return None;
    }
    let divisions = params.divisions.max(1.0).min(64.0);
    let max_vertices = params.max_vertices.max(4.0);
    let target = (divisions * 6.0).min(max_vertices).max(4.0) as usize;
    let simplified = simplify_to_target(&outline, target);
    let contour = if simplified.len() >= 3 && (simplified.len() as f64) <= max_vertices {
        simplified
    } else {
        bounds_of(&outline)
    };
    if contour.len() < 3 {
        return None;
    }
    let points: Vec<Point> = contour.iter().map(|p| [p.x, p.y]).collect();
    let tri_indices = triangulate_polygon(&points);
    if tri_indices.len() < 3 {
        return None;
    }
    let span_u = params.u1 - params.u0;
    let span_v = params.v1 - params.v0;
    let mut vertices = Vec::with_capacity(contour.len() * 2);
    let mut uvs = Vec::with_capacity(contour.len() * 2);
    for point in &contour {
        let rx = point.x / work.width as f64;
        let ry = point.y / work.height as f64;
        vertices.push((rx - 0.5) * params.size_x);
        vertices.push((0.5 - ry) * params.size_y);
        uvs.push(params.u0 + rx * span_u);
        uvs.push(params.v0 + (1.0 - ry) * span_v);
    }
    let triangles: Vec<u32> = tri_indices.into_iter().map(|index| index as u32).collect();
    let count = contour.len();
    let edges: Vec<u32> = (0..count as u32).collect();
    let covered = component.iter().filter(|&&value| value == 1).count();
    let total = (work.width * work.height) as f64;
    let coverage = if total > 0.0 {
        covered as f64 / total
    } else {
        0.0
    };
    Some(AutoMeshOutput {
        vertices,
        uvs,
        triangles,
        edges,
        hull: count as u32,
        mask_width: work.width as u32,
        mask_height: work.height as u32,
        coverage,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mask_of(width: usize, height: usize, opaque: impl Fn(usize, usize) -> bool) -> Vec<u8> {
        let mut alpha = vec![0u8; width * height];
        for y in 0..height {
            for x in 0..width {
                if opaque(x, y) {
                    alpha[y * width + x] = 255;
                }
            }
        }
        alpha
    }

    fn params(divisions: f64) -> AutoMeshParams {
        AutoMeshParams {
            size_x: 10.0,
            size_y: 10.0,
            u0: 0.0,
            v0: 0.0,
            u1: 1.0,
            v1: 1.0,
            threshold: 128.0,
            limit: 512.0,
            divisions,
            max_vertices: 256.0,
        }
    }

    #[test]
    fn builds_mesh_from_solid_square() {
        let alpha = mask_of(100, 100, |x, y| x >= 20 && x < 80 && y >= 20 && y < 80);
        let output = build_auto_mesh(&alpha, 100.0, 100.0, &params(8.0)).expect("mesh");
        let vertex_count = output.vertices.len() / 2;
        assert!(vertex_count >= 4 && vertex_count <= 48);
        assert_eq!(output.triangles.len() % 3, 0);
        assert!(!output.triangles.is_empty());
        assert_eq!(output.hull as usize, vertex_count);
        assert!((output.coverage - 0.36).abs() < 0.01);
        assert!(output.vertices.iter().all(|value| value.is_finite()));
        assert!(output.uvs.iter().all(|value| value.is_finite()));
    }

    #[test]
    fn empty_mask_returns_none() {
        let alpha = mask_of(32, 32, |_, _| false);
        assert!(build_auto_mesh(&alpha, 32.0, 32.0, &params(4.0)).is_none());
    }

    #[test]
    fn picks_largest_component_only() {
        let alpha = mask_of(100, 100, |x, y| {
            (x >= 10 && x < 70 && y >= 10 && y < 70) || (x > 80 && y > 80)
        });
        let output = build_auto_mesh(&alpha, 100.0, 100.0, &params(8.0)).expect("mesh");
        let vertex_count = output.vertices.len() / 2;
        for i in 0..vertex_count {
            assert!(output.vertices[i * 2] < 3.1);
        }
    }
}
