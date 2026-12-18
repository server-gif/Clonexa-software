import { configDefaults, defineConfig } from 'vitest/config'

// Unit tests live in src/core/__tests__. The Python engines ship their own
// virtual-envs under python-engine/**/.venv which vendor unrelated *.spec.ts
// (Playwright templates); keep Vitest out of them.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, 'python-engine/**', 'out/**', 'dist/**', 'build/**']
  }
})
