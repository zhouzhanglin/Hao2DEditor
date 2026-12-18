#[derive(Clone, Copy, Default)]
#[repr(C)]
pub struct Bone {
    pub parent: i32,
    pub inherit_rotation: u32,
    pub inherit_scale: u32,
}

#[derive(Clone, Copy, Default)]
#[repr(C)]
pub struct LocalPose {
    pub x: f32,
    pub y: f32,
    pub rotation: f32,
    pub scale_x: f32,
    pub scale_y: f32,
    pub shear_x: f32,
    pub shear_y: f32,
}

#[derive(Clone, Copy, Default)]
#[repr(C)]
pub struct WorldPose {
    pub matrix: [f32; 16],
    pub rotation: f32,
    pub scale_x: f32,
    pub scale_y: f32,
}

pub fn solve_fk(bones: &[Bone], local: &[LocalPose], world: &mut [WorldPose], start: usize) {
    assert_eq!(bones.len(), local.len());
    assert_eq!(bones.len(), world.len());
    for (index, (bone, local)) in bones.iter().zip(local).enumerate().skip(start) {
        // The editor stores float32 poses and evaluates the intermediate arithmetic
        // as JavaScript numbers. Convert only when writing the output buffers.
        let rotation = f64::from(local.rotation);
        let x_angle = (rotation + f64::from(local.shear_x)).to_radians();
        let y_angle = (rotation + 90.0 + f64::from(local.shear_y)).to_radians();
        let (sin_x, cos_x) = x_angle.sin_cos();
        let (sin_y, cos_y) = y_angle.sin_cos();
        let scale_x = f64::from(local.scale_x);
        let scale_y = f64::from(local.scale_y);
        let (la, lc) = (cos_x * scale_x, sin_x * scale_x);
        let (lb, ld) = (cos_y * scale_y, sin_y * scale_y);
        let (x, y) = (f64::from(local.x), f64::from(local.y));
        let (a, c, b, d, wx, wy) = if bone.parent < 0 {
            (la, lc, lb, ld, x, y)
        } else {
            let parent = world[bone.parent as usize].matrix;
            let [pa, pc, _, _, pb, pd, _, _, _, _, _, _, px, py, _, _] = parent.map(f64::from);
            let wx = pa * x + pb * y + px;
            let wy = pc * x + pd * y + py;
            let (a, c, b, d) = if bone.inherit_rotation == 0 {
                let (sx, sy) = if bone.inherit_scale != 0 {
                    (pa.hypot(pc), pb.hypot(pd))
                } else {
                    (1.0, 1.0)
                };
                (la * sx, lc * sx, lb * sy, ld * sy)
            } else if bone.inherit_scale == 0 {
                let (sin, cos) = pc.atan2(pa).sin_cos();
                (
                    cos * la - sin * lc,
                    sin * la + cos * lc,
                    cos * lb - sin * ld,
                    sin * lb + cos * ld,
                )
            } else {
                (
                    pa * la + pb * lc,
                    pc * la + pd * lc,
                    pa * lb + pb * ld,
                    pc * lb + pd * ld,
                )
            };
            (a, c, b, d, wx, wy)
        };
        let scale_x = if a * d - b * c < 0.0 {
            -a.hypot(c)
        } else {
            a.hypot(c)
        };
        world[index] = WorldPose {
            matrix: [
                a as f32, c as f32, 0.0, 0.0, b as f32, d as f32, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0,
                wx as f32, wy as f32, 0.0, 1.0,
            ],
            rotation: c.atan2(a).to_degrees() as f32,
            scale_x: scale_x as f32,
            scale_y: b.hypot(d) as f32,
        };
    }
}

pub fn solve_fk_soa(
    bones: &[Bone],
    local_pos: &[f32],
    local_rot: &[f32],
    local_scale: &[f32],
    local_shear: &[f32],
    world: &mut [f32],
    world_rot: &mut [f32],
    world_scale: &mut [f32],
    start: usize,
) {
    let count = bones.len();
    assert_eq!(local_pos.len(), count * 2);
    assert_eq!(local_rot.len(), count);
    assert_eq!(local_scale.len(), count * 2);
    assert_eq!(local_shear.len(), count * 2);
    assert_eq!(world.len(), count * 16);
    assert_eq!(world_rot.len(), count);
    assert_eq!(world_scale.len(), count * 2);
    for index in start..count {
        let bone = &bones[index];
        let r = f64::from(local_rot[index]);
        let sx = f64::from(local_scale[index * 2]);
        let sy = f64::from(local_scale[index * 2 + 1]);
        let shx = f64::from(local_shear[index * 2]);
        let shy = f64::from(local_shear[index * 2 + 1]);
        let ax = (r + shx).to_radians();
        let ay = (r + 90.0 + shy).to_radians();
        let (sin_x, cos_x) = ax.sin_cos();
        let (sin_y, cos_y) = ay.sin_cos();
        let (la, lc) = (cos_x * sx, sin_x * sx);
        let (lb, ld) = (cos_y * sy, sin_y * sy);
        let px = f64::from(local_pos[index * 2]);
        let py = f64::from(local_pos[index * 2 + 1]);
        let (a, c, b, d, wx, wy) = if bone.parent < 0 {
            (la, lc, lb, ld, px, py)
        } else {
            let p = bone.parent as usize;
            let po = p * 16;
            let pa = f64::from(world[po]);
            let pc = f64::from(world[po + 1]);
            let pb = f64::from(world[po + 4]);
            let pd = f64::from(world[po + 5]);
            let ptx = f64::from(world[po + 12]);
            let pty = f64::from(world[po + 13]);
            let wx = pa * px + pb * py + ptx;
            let wy = pc * px + pd * py + pty;
            if bone.inherit_rotation == 0 {
                let (kx, ky) = if bone.inherit_scale != 0 {
                    (pa.hypot(pc), pb.hypot(pd))
                } else {
                    (1.0, 1.0)
                };
                (la * kx, lc * kx, lb * ky, ld * ky, wx, wy)
            } else if bone.inherit_scale == 0 {
                let (sin, cos) = pc.atan2(pa).sin_cos();
                (
                    cos * la - sin * lc,
                    sin * la + cos * lc,
                    cos * lb - sin * ld,
                    sin * lb + cos * ld,
                    wx,
                    wy,
                )
            } else {
                (
                    pa * la + pb * lc,
                    pc * la + pd * lc,
                    pa * lb + pb * ld,
                    pc * lb + pd * ld,
                    wx,
                    wy,
                )
            }
        };
        let wo = index * 16;
        world[wo] = a as f32;
        world[wo + 1] = c as f32;
        world[wo + 2] = 0.0;
        world[wo + 3] = 0.0;
        world[wo + 4] = b as f32;
        world[wo + 5] = d as f32;
        world[wo + 6] = 0.0;
        world[wo + 7] = 0.0;
        world[wo + 8] = 0.0;
        world[wo + 9] = 0.0;
        world[wo + 10] = 1.0;
        world[wo + 11] = 0.0;
        world[wo + 12] = wx as f32;
        world[wo + 13] = wy as f32;
        world[wo + 14] = 0.0;
        world[wo + 15] = 1.0;
        world_rot[index] = c.atan2(a).to_degrees() as f32;
        let scale_x = if a * d - b * c < 0.0 {
            -a.hypot(c)
        } else {
            a.hypot(c)
        };
        world_scale[index * 2] = scale_x as f32;
        world_scale[index * 2 + 1] = b.hypot(d) as f32;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn soa_matches_world_pose_buffer() {
        let bones = [
            Bone { parent: -1, inherit_rotation: 1, inherit_scale: 1 },
            Bone { parent: 0, inherit_rotation: 0, inherit_scale: 1 },
            Bone { parent: 1, inherit_rotation: 1, inherit_scale: 0 },
        ];
        let local = [
            LocalPose { x: 1.0, y: -2.0, rotation: 15.3, scale_x: 2.0, scale_y: -3.0, shear_x: 1.0, shear_y: 5.0 },
            LocalPose { x: 4.0, y: 3.0, rotation: -40.0, scale_x: 0.5, scale_y: 2.0, shear_x: 6.0, shear_y: -4.0 },
            LocalPose { x: -1.0, y: 0.5, rotation: 125.0, scale_x: 1.0, scale_y: 0.01, shear_x: 7.0, shear_y: 3.0 },
        ];
        let mut world = [WorldPose::default(); 3];
        solve_fk(&bones, &local, &mut world, 0);
        let mut pos = Vec::new();
        let mut rot = Vec::new();
        let mut scale = Vec::new();
        let mut shear = Vec::new();
        for l in local {
            pos.extend_from_slice(&[l.x, l.y]);
            rot.push(l.rotation);
            scale.extend_from_slice(&[l.scale_x, l.scale_y]);
            shear.extend_from_slice(&[l.shear_x, l.shear_y]);
        }
        let mut out = vec![0.0; 3 * 16];
        let mut out_rot = vec![0.0; 3];
        let mut out_scale = vec![0.0; 6];
        solve_fk_soa(&bones, &pos, &rot, &scale, &shear, &mut out, &mut out_rot, &mut out_scale, 0);
        for (i, pose) in world.iter().enumerate() {
            assert_eq!(&out[i * 16..i * 16 + 16], &pose.matrix);
            assert_eq!(out_rot[i], pose.rotation);
            assert_eq!(out_scale[i * 2], pose.scale_x);
            assert_eq!(out_scale[i * 2 + 1], pose.scale_y);
        }
    }

    #[test]
    fn partial_solve_preserves_parent_and_applies_scale_without_rotation() {
        let bones = [
            Bone {
                parent: -1,
                inherit_rotation: 1,
                inherit_scale: 1,
            },
            Bone {
                parent: 0,
                inherit_rotation: 0,
                inherit_scale: 1,
            },
        ];
        let mut local = [
            LocalPose {
                rotation: 90.0,
                scale_x: 2.0,
                scale_y: -3.0,
                ..LocalPose::default()
            },
            LocalPose {
                x: 4.0,
                scale_x: 1.0,
                scale_y: 1.0,
                ..LocalPose::default()
            },
        ];
        let mut world = [WorldPose::default(); 2];
        solve_fk(&bones, &local, &mut world, 0);
        assert_eq!(world[0].scale_x, -2.0);
        assert_eq!(world[1].rotation, 0.0);
        assert_eq!(world[1].matrix[13], 8.0);
        local[0].rotation = 0.0;
        local[1].x = 3.0;
        solve_fk(&bones, &local, &mut world, 1);
        assert_eq!(world[0].rotation, 90.0);
        assert_eq!(world[1].matrix[13], 6.0);
        assert_eq!(world[1].scale_x, 2.0);
        assert_eq!(world[1].scale_y, 3.0);
    }
}
