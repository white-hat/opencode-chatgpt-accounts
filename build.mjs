import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'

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
  legalComments: 'none',
  write: !check
})
const imports = Object.values(result.metafile.outputs).flatMap((output) => output.imports)
if (imports.some((entry) => !entry.path.startsWith('node:'))) {
  throw new Error('The packaged worker must only import Node built-ins.')
}

if (check) {
  const [worker] = result.outputFiles
  const committed = await readFile(worker.path).catch((error) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!committed?.equals(worker.contents)) {
    console.error('dist/worker.mjs is missing or out of date. Run npm run build and commit the bundle.')
    process.exitCode = 1
  }
}
