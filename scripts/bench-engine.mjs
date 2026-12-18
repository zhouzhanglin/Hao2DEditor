import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
execFileSync('npx', ['vitest', 'run', 'tests/bench-engine.test.ts'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, BENCH: '1' }
})
