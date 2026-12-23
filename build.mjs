import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'

const check = process.argv.includes('--check')
const result = await build({
  absWorkingDir: import.meta.dirname,
  entryPoints: ['src/worker.ts'],
  outfile: 'dist/worker.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: { js: '// Includes MIT-licensed code from Orca. See LICENSE.' },
  metafile: true,
  write: !check,
  legalComments: 'none'
})
const imports = Object.values(result.metafile.outputs).flatMap((output) => output.imports)
if (imports.some((entry) => !entry.path.startsWith('node:'))) {
  throw new Error('The packaged worker must only import Node built-ins.')
}
if (check) {
  const [output] = result.outputFiles
  const existing = await readFile(output.path).catch(() => null)
  if (!existing?.equals(output.contents)) {
    throw new Error('dist/worker.mjs is missing or stale; run npm run build.')
  }
}
