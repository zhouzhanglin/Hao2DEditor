;(function () {
  const MAX_INSTANCES = 1000
  const canvas = document.getElementById('stage')
  const statusEl = document.getElementById('status')
  const errorEl = document.getElementById('error')
  const titleEl = document.getElementById('title')
  const fpsBadge = document.getElementById('fpsBadge')
  const skeletonSelect = document.getElementById('skeletonSelect')
  const animSelect = document.getElementById('animSelect')
  const countSelect = document.getElementById('countSelect')
  const speedRange = document.getElementById('speedRange')
  const speedValue = document.getElementById('speedValue')
  const randomPhaseEl = document.getElementById('randomPhase')
  const playBtn = document.getElementById('playBtn')
  const fitBtn = document.getElementById('fitBtn')
  const panelToggle = document.getElementById('panelToggle')
  const panel = document.getElementById('panel')
  const vatMetaEl = document.getElementById('vatMeta')

  const showError = (msg) => {
    statusEl.hidden = true
    errorEl.hidden = false
    errorEl.textContent = String(msg)
  }

  const runtime = window.Hao2dThreeRuntime
  if (!runtime || !runtime.createVatInstanced || !runtime.THREE) {
    showError('运行库未加载或不支持 GPU Instancing (createVatInstanced)')
    return
  }
  const THREE = runtime.THREE

  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  if (THREE.SRGBColorSpace) renderer.outputColorSpace = THREE.SRGBColorSpace
  const scene = new THREE.Scene()
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -1000, 1000)
  camera.position.set(0, 0, 10)

  let view = null
  let manifest = null
  let playing = true
  let speed = 1
  let zoom = 1
  let camX = 0
  let camY = 0
  let currentClip = ''

  const resize = () => {
    const w = Math.max(1, window.innerWidth)
    const h = Math.max(1, window.innerHeight)
    renderer.setSize(w, h, false)
    updateCamera()
  }

  const updateCamera = () => {
    const w = Math.max(1, window.innerWidth)
    const h = Math.max(1, window.innerHeight)
    const halfW = w / (2 * zoom)
    const halfH = h / (2 * zoom)
    camera.left = camX - halfW
    camera.right = camX + halfW
    camera.top = camY + halfH
    camera.bottom = camY - halfH
    camera.updateProjectionMatrix()
  }

  const layoutInstances = () => {
    if (!view) return
    const count = Math.max(1, Math.min(MAX_INSTANCES, parseInt(countSelect.value, 10) || 1))
    view.setCount(count)
    const b = view.metadata.bounds
    const cellW = Math.max(1.2, (b.maxX - b.minX) * 1.25)
    const cellH = Math.max(1.2, (b.maxY - b.minY) * 1.25)
    const cols = Math.ceil(Math.sqrt(count))
    const rows = Math.ceil(count / cols)
    const clipInfo = view.metadata.clips.find((c) => c.name === currentClip) || view.metadata.clips[0]
    const dur = clipInfo ? clipInfo.duration : 0
    const randomize = randomPhaseEl.checked

    for (let i = 0; i < count; i++) {
      const col = i % cols
      const row = Math.floor(i / cols)
      const x = (col - (cols - 1) / 2) * cellW
      const y = ((rows - 1) / 2 - row) * cellH
      view.setTransform(i, x, y, 0, 1, 1, 0)
      const startTime = randomize && dur > 0 ? ((i * 0.371) % 1) * dur : 0
      view.play(i, currentClip || undefined, true, startTime)
      view.setSpeed(i, speed)
    }
    view.update(0)
  }

  const fitView = () => {
    if (!view) return
    const count = view.count
    const b = view.metadata.bounds
    const ppu = view.metadata.ppu || 100
    const cellW = Math.max(1.2, (b.maxX - b.minX) * 1.25)
    const cellH = Math.max(1.2, (b.maxY - b.minY) * 1.25)
    const cols = Math.ceil(Math.sqrt(count))
    const rows = Math.ceil(count / cols)
    const totalW = (cols * cellW) * ppu
    const totalH = (rows * cellH) * ppu
    const w = Math.max(1, window.innerWidth)
    const h = Math.max(1, window.innerHeight)
    zoom = Math.min((w * 0.82) / Math.max(1, totalW), (h * 0.78) / Math.max(1, totalH))
    zoom = Math.max(0.02, Math.min(40, zoom))
    camX = ((b.minX + b.maxX) * 0.5) * ppu
    camY = ((b.minY + b.maxY) * 0.5) * ppu
    updateCamera()
  }

  const loadSkeleton = async (sk) => {
    statusEl.hidden = false
    statusEl.textContent = '正在加载烘焙贴图…'
    if (view) {
      view.destroy()
      view = null
    }
    const vatRes = await fetch(`s/${sk.id}.json`, { cache: 'no-store' })
    const vatJson = await vatRes.json()
    const pages = await Promise.all(
      (vatJson.textures || []).map(async (name) => {
        const res = await fetch(`pages/${encodeURIComponent(name)}`, { cache: 'no-store' })
        return { name, bytes: new Uint8Array(await res.arrayBuffer()) }
      })
    )
    const posRes = await fetch(`pages/${encodeURIComponent(vatJson.positionTexture)}`, { cache: 'no-store' })
    const positionTexture = new Uint8Array(await posRes.arrayBuffer())

    let colorTexture = null
    if (vatJson.colorTexture) {
      const colRes = await fetch(`pages/${encodeURIComponent(vatJson.colorTexture)}`, { cache: 'no-store' })
      if (colRes.ok) colorTexture = new Uint8Array(await colRes.arrayBuffer())
    }

    view = await runtime.createVatInstanced({
      vatJson,
      positionTexture,
      colorTexture,
      pages,
      parent: scene,
      maxInstances: MAX_INSTANCES,
      count: parseInt(countSelect.value, 10) || 16
    })

    animSelect.innerHTML = ''
    for (const clip of view.clips) {
      const opt = document.createElement('option')
      opt.value = clip
      opt.textContent = clip
      animSelect.appendChild(opt)
    }
    currentClip = sk.defaultAnimation || view.clips[0] || ''
    if (currentClip) animSelect.value = currentClip

    vatMetaEl.textContent =
      `VAT 贴图：${vatJson.vertexCount} × ${vatJson.totalFrames} px（${vatJson.sampleFps} fps） · ` +
      `DrawCall：${vatJson.mesh.submeshes.length}（GPU Instancing）` +
      (vatJson.colorTexture ? ' · 含颜色贴图' : '')

    layoutInstances()
    fitView()
    statusEl.hidden = true
  }

  // 交互：拖拽平移 + 滚轮缩放
  let dragging = false
  let lastX = 0
  let lastY = 0
  canvas.addEventListener('pointerdown', (e) => {
    dragging = true
    lastX = e.clientX
    lastY = e.clientY
    canvas.setPointerCapture(e.pointerId)
  })
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return
    camX -= (e.clientX - lastX) / zoom
    camY += (e.clientY - lastY) / zoom
    lastX = e.clientX
    lastY = e.clientY
    updateCamera()
  })
  const stopDrag = () => { dragging = false }
  canvas.addEventListener('pointerup', stopDrag)
  canvas.addEventListener('pointercancel', stopDrag)
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault()
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12
    zoom = Math.max(0.02, Math.min(40, zoom * factor))
    updateCamera()
  }, { passive: false })

  panelToggle.addEventListener('click', () => { panel.hidden = !panel.hidden })
  playBtn.addEventListener('click', () => {
    playing = !playing
    playBtn.textContent = playing ? '暂停' : '播放'
  })
  fitBtn.addEventListener('click', fitView)
  countSelect.addEventListener('change', () => {
    layoutInstances()
    fitView()
  })
  randomPhaseEl.addEventListener('change', layoutInstances)
  animSelect.addEventListener('change', () => {
    currentClip = animSelect.value
    layoutInstances()
  })
  speedRange.addEventListener('input', () => {
    speed = parseFloat(speedRange.value) || 1
    speedValue.textContent = `${speed.toFixed(1)}×`
    if (view) {
      for (let i = 0; i < view.maxInstances; i++) view.setSpeed(i, speed)
    }
  })
  skeletonSelect.addEventListener('change', () => {
    if (!manifest) return
    const sk = manifest.skeletons.find((item) => item.id === skeletonSelect.value)
    if (sk) loadSkeleton(sk).catch(showError)
  })

  window.addEventListener('resize', resize)
  resize()

  let lastTime = performance.now()
  let frames = 0
  let fpsTimer = lastTime
  const loop = (now) => {
    requestAnimationFrame(loop)
    const dt = Math.min(0.1, (now - lastTime) / 1000)
    lastTime = now
    if (view && playing) view.update(dt)
    renderer.render(scene, camera)
    frames++
    if (now - fpsTimer >= 500) {
      const fps = Math.round((frames * 1000) / (now - fpsTimer))
      fpsBadge.textContent = view ? `${fps} FPS · ${view.count} 实例` : `${fps} FPS`
      frames = 0
      fpsTimer = now
    }
  }
  requestAnimationFrame(loop)

  fetch('manifest.json', { cache: 'no-store' })
    .then((r) => r.json())
    .then(async (data) => {
      manifest = data
      titleEl.textContent = `${data.title || 'Hao2D'} · GPU Instancing`
      skeletonSelect.innerHTML = ''
      for (const sk of data.skeletons) {
        const opt = document.createElement('option')
        opt.value = sk.id
        opt.textContent = sk.name
        skeletonSelect.appendChild(opt)
      }
      skeletonSelect.hidden = data.skeletons.length <= 1
      if (data.skeletons[0]) await loadSkeleton(data.skeletons[0])
      else showError('没有可预览的骨架')
    })
    .catch(showError)
})()
