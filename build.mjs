import { build } from 'esbuild'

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
  legalComments: 'none'
})
const imports = Object.values(result.metafile.outputs).flatMap((output) => output.imports)
if (imports.some((entry) => !entry.path.startsWith('node:'))) {
  throw new Error('The packaged worker must only import Node built-ins.')
}
