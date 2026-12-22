import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { AnimationPlayer } from '@core/anim/player'
import { RUNTIME_PPU, serializeRuntimeSke, serializeRuntimeAtlas } from '@core/codec/runtimeSkeJson'
import { createIkConstraint, createPathConstraint, createPhysicsConstraint, createTransformConstraint } from '@core/model/constraints'
import { buildRuntimeMaps } from '@core/model/asset'
import { Skeleton } from '@core/model/skeleton'
import { MeshBuilder } from '@core/skin/meshBuilder'
import { loadRuntime } from '@core/runtime/loader'

const fixtureDir = 'runtime-cpp/tests'
const read = (name: string) => readFileSync(join(fixtureDir, name), 'utf8')
const scalar = (value: number, end: number) => [
  { time: 0, value, easing: 2, curve: [0.25, 0.2, 0.75, 0.8] },
  { time: 1.5, value: end, easing: 0, curve: null }
]

it('exports and samples the C++ constraint and skin comparison rig', () => {
  const { asset, atlas } = loadRuntime(read('sample_ske.json'), read('sample_atlas.json'))
  asset.runtimePhysics = true
  asset.runtimeIK = true
  const base = asset.skins[0]
  const slot = base.slots[0]
  const attachment = slot.attachments[0]
  asset.skins.push({ name: 'overlay', slots: [{
    slotName: slot.slotName,
    attachments: [{ ...attachment, size: { x: 1.3, y: .8 }, color: { r: .5, g: .8, b: .9, a: .7 } }]
  }] })
  asset.defaultSkin = 'overlay'
  asset.constraints = [
    createPhysicsConstraint({ boneIndices: [5], rotate: .8, scaleX: .6, x: .7, y: .5,
      shearX: .2, scaleYMode: 2, strength: 30, limit: 20, damping: .9, gravityGlobal: true }),
    createTransformConstraint({ boneIndices: [4], targetBoneIndex: 3, local: true, relative: true,
      mixScaleX: .8, mixScaleY: .7, offsetShearY: 16 }),
    createTransformConstraint({ boneIndices: [6], targetBoneIndex: 2, order: 2, mixY: .3, mixRotate: .3 }),
    createPathConstraint({ boneIndices: [3], targetBoneIndex: 2, order: 1, translateMix: .4, rotateMix: .3 }),
    createIkConstraint({ boneIndices: [2, 1], targetBoneIndex: 4, mix: .2, enabled: false }),
    createIkConstraint({ boneIndices: [2], targetBoneIndex: 4, mix: .2 })
  ]
  const clip = asset.animations[0]
  const constraintFields = Object.fromEntries('mix mixRotate mixX mixY mixScaleX mixScaleY mixShearY offsetRotate offsetX offsetY offsetScaleX offsetScaleY offsetShearY position spacing rotateMix translateMix inertia strength damping mass wind gravity reset'.split(' ').map(key => [key, []]))
  const physicsFields = { inertia: [], strength: [], damping: [], mass: [], wind: [], gravity: [], mix: [] }
  clip.constraints = [
    { constraintIndex: 1, mixScaleX: scalar(.2, .7), offsetShearY: scalar(8, 19) },
    { constraintIndex: 2, offsetScaleY: scalar(.1, .25), mixX: scalar(.3, .8) },
    { constraintIndex: 3, position: scalar(.05, .15) }
  ].map(track => ({ ...constraintFields, ...track })) as typeof clip.constraints
  clip.iks = [{ ikIndex: 1, mix: scalar(.1, .35) }]
  clip.physics = [{ ...physicsFields, physicsIndex: 0, reset: [.5, 1], wind: scalar(.1, .7),
    mix: scalar(.3, .9), damping: scalar(.95, .8) }] as typeof clip.physics
  clip.physicsGlobal = { ...physicsFields, gravity: scalar(.5, 2) } as typeof clip.physicsGlobal
  const meshSlot = base.slots.find(slot => slot.attachments.some(attachment => attachment.type === 1))!
  const meshName = meshSlot.attachments.find(attachment => attachment.type === 1)!.name
  clip.deforms.push({ slotIndex: asset.slots.findIndex(slot => slot.name === meshSlot.slotName),
    attachmentName: meshName, frames: [
      { time: 0, vertexOffset: 0, offsets: [], easing: 2, curve: null },
      { time: .5, vertexOffset: 1, offsets: [.12, -.03], easing: 0, curve: null },
      { time: 1.5, vertexOffset: 0, offsets: [.08, .04], easing: 0, curve: null }
    ] })

  const ske = serializeRuntimeSke(asset, { atlasFileName: 'parity_atlas.json' })
  const at = serializeRuntimeAtlas(atlas)
  const loaded = loadRuntime(ske, at).asset
  const reference = []
  for (const skin of ['overlay', '']) {
    const skeleton = new Skeleton(loaded)
    skeleton.applyRuntimeMaps(buildRuntimeMaps(loaded, skin))
    const builder = new MeshBuilder(loaded, skin)
    const player = new AnimationPlayer(loaded, skeleton)
    player.play('idle', false)
    for (const mode of ['advance', 'seek']) {
      player.play('idle', false)
      for (let index = 0; index <= 90; index++) {
        const time = mode === 'seek' ? ((index * 37) % 91) / 60 : index / 60
        if (mode === 'seek') player.seek(time)
        else if (index > 0) player.update(1 / 60)
        const mesh = builder.build(skeleton)
        reference.push({ skin, mode, time, positions: Array.from(mesh.positions.slice(0, mesh.vertexCount * 2), v => v * RUNTIME_PPU) })
      }
    }
  }
  const files = { 'parity_ske.json': ske, 'parity_atlas.json': at, 'parity_frames.json': JSON.stringify(reference) + '\n' }
  for (const [name, content] of Object.entries(files)) {
    if (process.env.HAO2D_UPDATE_PARITY === '1') writeFileSync(join(fixtureDir, name), content)
    else if (name === 'parity_frames.json') {
      const committed = JSON.parse(read(name)) as typeof reference
      expect(committed.length).toBe(reference.length)
      for (let i = 0; i < reference.length; i++) {
        expect(committed[i].positions.length).toBe(reference[i].positions.length)
        for (let j = 0; j < reference[i].positions.length; j++)
          expect(Math.abs(committed[i].positions[j] - reference[i].positions[j])).toBeLessThan(.002)
      }
    } else expect(read(name)).toBe(content)
  }
})
