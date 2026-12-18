import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { bindWasmEngine } from '@editor/wasmEngine'
import { Easing } from '@core/model/animation'
import { curvePercent } from '@core/anim/interpolation'
import { solveFk } from '@core/math/fk'
import { packMaxRects, packMaxRectsInJavaScript } from '@core/atlas/packer'

it('matches the reference browser runtime for loaded Wasm poses, curves, and atlases', async () => {
  const bones = [
    { parentIndex: -1, inheritRotation: true, inheritScale: true },
    { parentIndex: 0, inheritRotation: false, inheritScale: true },
    { parentIndex: 1, inheritRotation: true, inheritScale: false },
    { parentIndex: 0, inheritRotation: true, inheritScale: true }
  ]
  const position = new Float32Array([1, -3, 6.2, 4, 0, -3, 2, 8])
  const rotation = new Float32Array([15.3, -40, 125, -120])
  const scale = new Float32Array([2, -3, 0.5, 2, 1, 1, 0.01, 1])
  const shear = new Float32Array([1, 5, 6, -4, 7, 3, 15, 8])
  const pose = () => {
    const matrix = new Float32Array(64)
    const angle = new Float32Array(4)
    const magnitudes = new Float32Array(8)
    solveFk(bones, position, rotation, scale, shear, matrix, angle, magnitudes)
    matrix[12] += 1
    solveFk(bones, position, rotation, scale, shear, matrix, angle, magnitudes, 1)
    return [...matrix, ...angle, ...magnitudes]
  }
  const referencePose = pose()
  const curve = [0.45, -0.3, 0.8, 1.2]
  const times = [0, 1e-10, 0.25, 0.75, 1]
  const bezier = () => times.map((time) => curvePercent(Easing.Bezier, curve, time))
  const referenceCurve = bezier()
  const { instance } = await WebAssembly.instantiate(
    await readFile(new URL('../src/generated/hao2d_engine.wasm', import.meta.url))
  )
  bindWasmEngine(instance)
  pose().forEach((value, index) => expect(value).toBeCloseTo(referencePose[index], 5))
  expect(bezier()).toEqual(referenceCurve)
  let seed = 79
  const next = () => {
    seed = (seed * 48271) % 2147483647
    return seed
  }
  for (let sample = 0; sample < 20; sample++) {
    const items = Array.from({ length: 130 }, (_, i) => ({
      id: `贴图${i}.png`,
      width: next() % 500,
      height: next() % 360
    }))
    const options = { maxSize: 1000 + sample, initialSize: 120, padding: sample, border: 2, trimPages: sample % 2 === 0 }
    expect(packMaxRects(items, options)).toEqual(packMaxRectsInJavaScript(items, options))
  }
})
