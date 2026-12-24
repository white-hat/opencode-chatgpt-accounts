import { execFileSync } from 'node:child_process'

const [tag, archive] = process.argv.slice(2)
const versionPattern = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })

try {
  if (!tag?.startsWith('v') || !versionPattern.test(tag.slice(1)) || !archive) {
    throw new Error('Usage: node scripts/package-release.mjs vX.Y.Z <output.zip>')
  }

  const commit = git('rev-parse', 'HEAD').trim()
  const read = (path) => JSON.parse(git('show', `${commit}:${path}`))
  const lock = read('package-lock.json')
  for (const [path, version] of [
    ['orca-plugin.json', read('orca-plugin.json').version],
    ['package.json', read('package.json').version],
    ['package-lock.json', lock.version],
    ['package-lock.json (root package)', lock.packages?.['']?.version]
  ]) {
    if (`v${version}` !== tag) {
      throw new Error(`${path}: version ${version} does not match ${tag}`)
    }
  }

  git('archive', '--format=zip', `--output=${archive}`, commit)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
