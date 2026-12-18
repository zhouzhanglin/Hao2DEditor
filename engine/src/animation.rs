fn bezier(t: f64, first: f64, second: f64) -> f64 {
    let inverse = 1.0 - t;
    3.0 * inverse * inverse * t * first + 3.0 * inverse * t * t * second + t * t * t
}

#[no_mangle]
pub extern "C" fn curve_percent(x1: f64, y1: f64, x2: f64, y2: f64, percent: f64) -> f64 {
    let (mut lo, mut hi) = (0.0, 1.0);
    for _ in 0..12 {
        let t = (lo + hi) * 0.5;
        if bezier(t, x1, x2) < percent {
            lo = t;
        } else {
            hi = t;
        }
    }
    bezier((lo + hi) * 0.5, y1, y2)
}
