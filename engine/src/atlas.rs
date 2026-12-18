#[derive(Clone, Copy)]
struct Rect {
    x: i64,
    y: i64,
    width: i64,
    height: i64,
}

impl Rect {
    fn right(self) -> i64 {
        self.x + self.width
    }

    fn bottom(self) -> i64 {
        self.y + self.height
    }

    fn intersects(self, other: Rect) -> bool {
        self.x < other.right()
            && other.x < self.right()
            && self.y < other.bottom()
            && other.y < self.bottom()
    }

    fn contains(self, other: Rect) -> bool {
        self.x <= other.x
            && self.y <= other.y
            && self.right() >= other.right()
            && self.bottom() >= other.bottom()
    }
}

struct Bin {
    free: Vec<Rect>,
}

impl Bin {
    fn new(size: u32, border: u32) -> Self {
        let border = i64::from(border);
        let usable = i64::from(size) - 2 * border;
        Self {
            free: vec![Rect {
                x: border,
                y: border,
                width: usable,
                height: usable,
            }],
        }
    }

    fn place(&mut self, width: i64, height: i64) -> Option<Rect> {
        let spot = self
            .free
            .iter()
            .filter(|free| free.width >= width && free.height >= height)
            .min_by_key(|free| {
                let x = free.width - width;
                let y = free.height - height;
                (x.min(y), x.max(y))
            })?;
        let used = Rect {
            x: spot.x,
            y: spot.y,
            width,
            height,
        };
        let mut next = Vec::with_capacity(self.free.len());
        for free in self.free.drain(..) {
            if !free.intersects(used) {
                next.push(free);
                continue;
            }
            if used.y > free.y {
                next.push(Rect {
                    height: used.y - free.y,
                    ..free
                });
            }
            if used.bottom() < free.bottom() {
                next.push(Rect {
                    y: used.bottom(),
                    height: free.bottom() - used.bottom(),
                    ..free
                });
            }
            if used.x > free.x {
                next.push(Rect {
                    width: used.x - free.x,
                    ..free
                });
            }
            if used.right() < free.right() {
                next.push(Rect {
                    x: used.right(),
                    width: free.right() - used.right(),
                    ..free
                });
            }
        }
        let mut i = 0;
        while i < next.len() {
            let mut j = i + 1;
            let mut removed = false;
            while j < next.len() {
                if next[j].contains(next[i]) {
                    next.remove(i);
                    removed = true;
                    break;
                }
                if next[i].contains(next[j]) {
                    next.remove(j);
                } else {
                    j += 1;
                }
            }
            if !removed {
                i += 1;
            }
        }
        self.free = next;
        Some(used)
    }
}

#[derive(Clone, Copy)]
pub struct PackOptions {
    pub max_size: u32,
    pub initial_size: u32,
    pub padding: u32,
    pub border: u32,
    pub trim: bool,
}

#[derive(Default)]
pub struct Atlas {
    /// Each page stores width, height, used width, used height.
    pub pages: Vec<[u32; 4]>,
    /// Each placement stores the original index, page, x and y.
    pub placements: Vec<[u32; 4]>,
    pub failed: Vec<u32>,
}

#[derive(Default)]
struct Attempt {
    used_width: u32,
    used_height: u32,
    placed: Vec<[u32; 3]>,
    remaining: Vec<u32>,
}

fn fill(size: u32, items: &[[u32; 2]], queue: &[u32], options: PackOptions) -> Attempt {
    let mut bin = Bin::new(size, options.border);
    let mut attempt = Attempt::default();
    let inset = options.padding / 2;
    for &index in queue {
        let [width, height] = items[index as usize];
        let padding = i64::from(options.padding);
        let Some(spot) = bin.place(i64::from(width) + padding, i64::from(height) + padding) else {
            attempt.remaining.push(index);
            continue;
        };
        attempt
            .placed
            .push([index, spot.x as u32 + inset, spot.y as u32 + inset]);
        attempt.used_width = attempt.used_width.max(spot.right() as u32);
        attempt.used_height = attempt.used_height.max(spot.bottom() as u32);
    }
    attempt
}

fn power_of_two_capped(value: u32, cap: u32) -> u32 {
    value.checked_next_power_of_two().unwrap_or(cap).min(cap)
}

/// Items arrive in descending area order with the editor's locale-aware name tie break.
pub fn pack(items: &[[u32; 2]], options: PackOptions) -> Atlas {
    let mut atlas = Atlas::default();
    let mut queue = Vec::new();
    for (index, &[width, height]) in items.iter().enumerate() {
        if width == 0 || height == 0 {
            continue;
        }
        if u64::from(width.max(height)) + u64::from(options.padding) > u64::from(options.max_size) {
            atlas.failed.push(index as u32);
        } else {
            queue.push(index as u32);
        }
    }
    while !queue.is_empty() {
        let mut size = options.initial_size;
        let mut attempt = fill(size, items, &queue, options);
        while !attempt.remaining.is_empty() && size < options.max_size {
            size = power_of_two_capped(size + 1, options.max_size);
            attempt = fill(size, items, &queue, options);
        }
        if attempt.placed.is_empty() {
            atlas.failed.extend(queue);
            break;
        }
        let page = atlas.pages.len() as u32;
        for [index, x, y] in attempt.placed {
            atlas.placements.push([index, page, x, y]);
        }
        let page_size = |used| {
            if options.trim {
                power_of_two_capped(used, size)
            } else {
                size
            }
        };
        atlas.pages.push([
            page_size(attempt.used_width),
            page_size(attempt.used_height),
            attempt.used_width,
            attempt.used_height,
        ]);
        queue = attempt.remaining;
    }
    atlas
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packing_grows_before_allocating_more_pages_and_reports_oversize() {
        let items = [[3000, 1], [500, 500], [500, 500], [500, 500]];
        let atlas = pack(
            &items,
            PackOptions {
                max_size: 2048,
                initial_size: 512,
                padding: 2,
                border: 2,
                trim: true,
            },
        );
        assert_eq!(atlas.failed, [0]);
        assert_eq!(
            atlas.placements,
            [[1, 0, 3, 3], [2, 0, 3, 505], [3, 0, 505, 3]]
        );
        assert_eq!(atlas.pages, [[1024, 1024, 1006, 1006]]);
    }
}
