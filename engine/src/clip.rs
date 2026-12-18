//! Polygon clipping and ear-clipping triangulation kernels matching
//! `src/core/mesh/triangulate.ts` and `src/core/skin/clipping.ts`.

const EPSILON: f64 = 1e-9;

pub type Point = [f64; 2];

#[derive(Clone, Debug)]
pub struct ClipPolygon {
    /// Original world vertices (x, y, ...), as f32 values stored by the JS reference.
    pub points: Vec<f32>,
    pub end_slot_index: i32,
    pub inverse: bool,
    pub convex: bool,
    /// Non-overlapping counter-clockwise convex pieces (x, y, ...) stored as f32.
    pub pieces: Vec<Vec<f32>>,
}

pub fn signed_area(points: &[Point]) -> f64 {
    let mut sum = 0.0;
    let count = points.len();
    for i in 0..count {
        let a = points[i];
        let b = points[(i + 1) % count];
        sum += a[0] * b[1] - b[0] * a[1];
    }
    sum * 0.5
}

fn cross(a: Point, b: Point, c: Point) -> f64 {
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

fn point_in_triangle(p: Point, a: Point, b: Point, c: Point) -> bool {
    let d1 = cross(a, b, p);
    let d2 = cross(b, c, p);
    let d3 = cross(c, a, p);
    let has_negative = d1 < 0.0 || d2 < 0.0 || d3 < 0.0;
    let has_positive = d1 > 0.0 || d2 > 0.0 || d3 > 0.0;
    !(has_negative && has_positive)
}

fn is_ear(points: &[Point], indices: &[usize], prev: usize, current: usize, next: usize) -> bool {
    let a = points[prev];
    let b = points[current];
    let c = points[next];
    if cross(a, b, c) <= 1e-12 {
        return false;
    }
    for &index in indices {
        if index == prev || index == current || index == next {
            continue;
        }
        if point_in_triangle(points[index], a, b, c) {
            return false;
        }
    }
    true
}

/// Ear-clipping triangulation. Returns vertex indices in the order of `points`.
pub fn triangulate_polygon(points: &[Point]) -> Vec<usize> {
    let count = points.len();
    if count < 3 {
        return Vec::new();
    }
    let mut indices: Vec<usize> = (0..count).collect();
    if signed_area(points) < 0.0 {
        indices.reverse();
    }

    let mut triangles = Vec::new();
    let mut guard = 0usize;
    let max_guard = count * count + 16;
    while indices.len() > 3 && guard < max_guard {
        guard += 1;
        let len = indices.len();
        let mut clipped = false;
        for i in 0..len {
            let prev = indices[(i + len - 1) % len];
            let current = indices[i];
            let next = indices[(i + 1) % len];
            if !is_ear(points, &indices, prev, current, next) {
                continue;
            }
            triangles.push(prev);
            triangles.push(current);
            triangles.push(next);
            indices.remove(i);
            clipped = true;
            break;
        }
        if !clipped {
            break;
        }
    }
    if indices.len() == 3 {
        triangles.push(indices[0]);
        triangles.push(indices[1]);
        triangles.push(indices[2]);
    } else if indices.len() > 3 {
        for i in 1..indices.len() - 1 {
            triangles.push(indices[0]);
            triangles.push(indices[i]);
            triangles.push(indices[i + 1]);
        }
    }
    triangles
}

/// Andrew monotone-chain convex hull; returns vertex indices into `points`.
pub fn convex_hull(points: &[Point]) -> Vec<usize> {
    if points.len() < 3 {
        return (0..points.len()).collect();
    }
    let mut sorted: Vec<(usize, Point)> = points.iter().copied().enumerate().collect();
    sorted.sort_by(|a, b| {
        a.1[0]
            .partial_cmp(&b.1[0])
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1[1].partial_cmp(&b.1[1]).unwrap_or(std::cmp::Ordering::Equal))
    });

    let mut lower: Vec<(usize, Point)> = Vec::new();
    for item in &sorted {
        while lower.len() >= 2 && cross(lower[lower.len() - 2].1, lower[lower.len() - 1].1, item.1) <= 0.0 {
            lower.pop();
        }
        lower.push(*item);
    }
    let mut upper: Vec<(usize, Point)> = Vec::new();
    for item in sorted.iter().rev() {
        while upper.len() >= 2 && cross(upper[upper.len() - 2].1, upper[upper.len() - 1].1, item.1) <= 0.0 {
            upper.pop();
        }
        upper.push(*item);
    }
    lower.pop();
    upper.pop();
    lower.into_iter().chain(upper.into_iter()).map(|item| item.0).collect()
}

fn dedupe(flat: &[f32]) -> Vec<f32> {
    let mut out: Vec<f32> = Vec::new();
    let mut i = 0usize;
    while i + 1 < flat.len() {
        let x = flat[i];
        let y = flat[i + 1];
        let last = out.len();
        if last >= 2
            && (out[last - 2] as f64 - x as f64).abs() < EPSILON
            && (out[last - 1] as f64 - y as f64).abs() < EPSILON
        {
            i += 2;
            continue;
        }
        out.push(x);
        out.push(y);
        i += 2;
    }
    while out.len() >= 4
        && (out[0] as f64 - out[out.len() - 2] as f64).abs() < EPSILON
        && (out[1] as f64 - out[out.len() - 1] as f64).abs() < EPSILON
    {
        let new_len = out.len() - 2;
        out.truncate(new_len);
    }
    out
}

fn to_points(flat: &[f32]) -> Vec<Point> {
    let mut points = Vec::with_capacity(flat.len() / 2);
    let mut i = 0usize;
    while i + 1 < flat.len() {
        points.push([flat[i] as f64, flat[i + 1] as f64]);
        i += 2;
    }
    points
}

fn to_f32_array(points: &[Point]) -> Vec<f32> {
    let mut flat = Vec::with_capacity(points.len() * 2);
    for point in points {
        flat.push(point[0] as f32);
        flat.push(point[1] as f32);
    }
    flat
}

fn ensure_ccw(mut points: Vec<Point>) -> Vec<Point> {
    if signed_area(&points) < 0.0 {
        points.reverse();
    }
    points
}

fn hull_points(points: &[Point]) -> Vec<Point> {
    let indices = convex_hull(points);
    let result: Vec<Point> = indices.into_iter().map(|index| points[index]).collect();
    ensure_ccw(result)
}

/// Match `buildClipPolygon` in `src/core/skin/clipping.ts`.
pub fn build_clip_polygon(
    points: &[f32],
    end_slot_index: i32,
    inverse: bool,
    convex: bool,
) -> Option<ClipPolygon> {
    let world = dedupe(points);
    if world.len() < 6 {
        return None;
    }
    let source = to_points(&world);
    if signed_area(&source).abs() < EPSILON {
        return None;
    }

    let base = if inverse {
        let hull = hull_points(&source);
        if hull.len() < 3 {
            return None;
        }
        hull
    } else {
        source
    };

    let mut pieces: Vec<Vec<f32>> = Vec::new();
    if inverse || convex {
        pieces.push(to_f32_array(&ensure_ccw(base)));
    } else {
        let triangles = triangulate_polygon(&base);
        let mut t = 0usize;
        while t + 2 < triangles.len() {
            let triangle = [
                base[triangles[t]],
                base[triangles[t + 1]],
                base[triangles[t + 2]],
            ];
            t += 3;
            if signed_area(&triangle).abs() < EPSILON {
                continue;
            }
            pieces.push(to_f32_array(&ensure_ccw(triangle.to_vec())));
        }
    }
    if pieces.is_empty() {
        return None;
    }

    Some(ClipPolygon {
        points: world,
        end_slot_index,
        inverse,
        convex: if inverse { true } else { convex },
        pieces,
    })
}

fn side(ex: f64, ey: f64, dx: f64, dy: f64, x: f64, y: f64, keep_inside: bool) -> f64 {
    let value = dx * (y - ey) - dy * (x - ex);
    if keep_inside {
        value
    } else {
        -value
    }
}

fn push_intersection(px: f64, py: f64, qx: f64, qy: f64, ps: f64, qs: f64, out: &mut Vec<f64>) {
    let denominator = ps - qs;
    if denominator.abs() < EPSILON {
        out.push(qx);
        out.push(qy);
        return;
    }
    let t = ps / denominator;
    out.push(px + (qx - px) * t);
    out.push(py + (qy - py) * t);
}

/// Sutherland-Hodgman clip against one edge. Returns the number of floats in `out`.
fn clip_half_plane(
    input: &[f64],
    count: usize,
    ex: f64,
    ey: f64,
    nx: f64,
    ny: f64,
    keep_inside: bool,
    out: &mut Vec<f64>,
) -> usize {
    let dx = nx - ex;
    let dy = ny - ey;
    let mut px = input[count - 2];
    let mut py = input[count - 1];
    let mut ps = side(ex, ey, dx, dy, px, py, keep_inside);
    let mut i = 0usize;
    while i < count {
        let qx = input[i];
        let qy = input[i + 1];
        let qs = side(ex, ey, dx, dy, qx, qy, keep_inside);
        if ps >= 0.0 {
            if qs >= 0.0 {
                out.push(qx);
                out.push(qy);
            } else {
                push_intersection(px, py, qx, qy, ps, qs, out);
            }
        } else if qs >= 0.0 {
            push_intersection(px, py, qx, qy, ps, qs, out);
            out.push(qx);
            out.push(qy);
        }
        px = qx;
        py = qy;
        ps = qs;
        i += 2;
    }
    out.len()
}

/// Reusable triangle clipper equivalent to `TriangleClipper` in TS.
#[derive(Default)]
pub struct TriangleClipper {
    a: Vec<f64>,
    b: Vec<f64>,
    out: Vec<f64>,
}

impl TriangleClipper {
    pub fn new() -> Self {
        Self::default()
    }

    fn clip_convex(
        &mut self,
        ax: f64,
        ay: f64,
        bx: f64,
        by: f64,
        cx: f64,
        cy: f64,
        piece: &[f32],
    ) -> usize {
        self.a.clear();
        self.a.extend_from_slice(&[ax, ay, bx, by, cx, cy]);
        let mut use_a = true;
        let mut count = 6usize;
        let mut i = 0usize;
        while i + 1 < piece.len() {
            let ex = piece[i] as f64;
            let ey = piece[i + 1] as f64;
            let next = (i + 2) % piece.len();
            let nx = piece[next] as f64;
            let ny = piece[next + 1] as f64;
            let next_count = if use_a {
                self.b.clear();
                clip_half_plane(&self.a, count, ex, ey, nx, ny, true, &mut self.b)
            } else {
                self.a.clear();
                clip_half_plane(&self.b, count, ex, ey, nx, ny, true, &mut self.a)
            };
            count = next_count;
            if count < 6 {
                return 0;
            }
            use_a = !use_a;
            i += 2;
        }
        self.out.clear();
        if use_a {
            self.out.extend_from_slice(&self.a[..count]);
        } else {
            self.out.extend_from_slice(&self.b[..count]);
        }
        count
    }

    fn clip_outside<F: FnMut(&[f64])>(
        &mut self,
        ax: f64,
        ay: f64,
        bx: f64,
        by: f64,
        cx: f64,
        cy: f64,
        hull: &[f32],
        emit: &mut F,
    ) {
        let edges = hull.len() / 2;
        for i in 0..edges {
            self.a.clear();
            self.a.extend_from_slice(&[ax, ay, bx, by, cx, cy]);
            let mut use_a = true;
            let mut count = 6usize;
            let mut empty = false;
            for j in 0..i {
                let ex = hull[j * 2] as f64;
                let ey = hull[j * 2 + 1] as f64;
                let next = ((j + 1) % edges) * 2;
                let nx = hull[next] as f64;
                let ny = hull[next + 1] as f64;
                let next_count = if use_a {
                    self.b.clear();
                    clip_half_plane(&self.a, count, ex, ey, nx, ny, true, &mut self.b)
                } else {
                    self.a.clear();
                    clip_half_plane(&self.b, count, ex, ey, nx, ny, true, &mut self.a)
                };
                count = next_count;
                if count < 6 {
                    empty = true;
                    break;
                }
                use_a = !use_a;
            }
            if empty {
                continue;
            }

            let ex = hull[i * 2] as f64;
            let ey = hull[i * 2 + 1] as f64;
            let next = ((i + 1) % edges) * 2;
            let nx = hull[next] as f64;
            let ny = hull[next + 1] as f64;
            let next_count = if use_a {
                self.b.clear();
                clip_half_plane(&self.a, count, ex, ey, nx, ny, false, &mut self.b)
            } else {
                self.a.clear();
                clip_half_plane(&self.b, count, ex, ey, nx, ny, false, &mut self.a)
            };
            count = next_count;
            if count < 6 {
                continue;
            }
            if use_a {
                emit(&self.b[..count]);
            } else {
                emit(&self.a[..count]);
            }
        }
    }

    /// Clip a triangle against `clip`; callbacks receive flat x,y f64 world points.
    pub fn clip_triangle<F: FnMut(&[f64])>(
        &mut self,
        ax: f64,
        ay: f64,
        bx: f64,
        by: f64,
        cx: f64,
        cy: f64,
        clip: &ClipPolygon,
        mut emit: F,
    ) {
        if clip.inverse {
            if let Some(piece) = clip.pieces.first() {
                self.clip_outside(ax, ay, bx, by, cx, cy, piece, &mut emit);
            }
            return;
        }
        for piece in &clip.pieces {
            let count = self.clip_convex(ax, ay, bx, by, cx, cy, piece);
            if count >= 6 {
                emit(&self.out[..count]);
            }
        }
    }
}

/// Barycentric coordinates matching `barycentric` in TS.
pub fn barycentric(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64, cx: f64, cy: f64) -> [f64; 3] {
    let denominator = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if denominator.abs() < EPSILON {
        return [1.0, 0.0, 0.0];
    }
    let a = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / denominator;
    let b = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / denominator;
    [a, b, 1.0 - a - b]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clips_convex_polygon() {
        let polygon = [0.0f32, 0.0, 10.0, 0.0, 10.0, 10.0, 0.0, 10.0];
        let clip = build_clip_polygon(&polygon, -1, false, true).expect("clip");
        assert_eq!(clip.pieces.len(), 1);
        let mut clipper = TriangleClipper::new();
        let mut area = 0.0;
        clipper.clip_triangle(-5.0, 5.0, 15.0, 5.0, 5.0, 20.0, &clip, |points| {
            let mut i = 2usize;
            while i + 3 < points.len() {
                let ax = points[0];
                let ay = points[1];
                let bx = points[i];
                let by = points[i + 1];
                let cx = points[i + 2];
                let cy = points[i + 3];
                area += ((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)).abs() / 2.0;
                i += 2;
            }
        });
        assert!((area - 50.0).abs() < 1e-4, "area = {area}");
    }

    #[test]
    fn triangulates_concave_polygon() {
        let points = vec![[0.0, 0.0], [10.0, 0.0], [10.0, 4.0], [4.0, 4.0], [4.0, 10.0], [0.0, 10.0]];
        let tris = triangulate_polygon(&points);
        assert!(tris.len() >= 12);
    }
}
