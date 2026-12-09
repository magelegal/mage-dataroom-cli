import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const CLI_ROOT = resolve(import.meta.dir, '..', '..')
const TSUP = resolve(CLI_ROOT, 'node_modules', '.bin', 'tsup')
const RUNTIME_DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']
const BUNDLED_PACKAGES = ['commander', 'picocolors']
const REQUIRE_CALL = /\b[\w$]*require\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g

const pkg = JSON.parse(readFileSync(resolve(CLI_ROOT, 'package.json'), 'utf8')) as Record<string, unknown>

let outDir: string
let bundle: string

beforeAll(() => {
  outDir = mkdtempSync(join(tmpdir(), 'mage-cli-bundle-'))
  const build = Bun.spawnSync([process.execPath, TSUP, '--out-dir', outDir], { cwd: CLI_ROOT })
  if (build.exitCode !== 0) throw new Error(`tsup failed:\n${build.stderr.toString()}`)
  bundle = readFileSync(join(outDir, 'index.js'), 'utf8')
})

afterAll(() => {
  rmSync(outDir, { recursive: true, force: true })
})

function bundleSpecifiers(code: string): string[] {
  const body = code.replace(/^#!.*\n/, '')
  const found = new Set(new Bun.Transpiler({ loader: 'js' }).scanImports(body).map((entry) => entry.path))
  for (const match of body.matchAll(REQUIRE_CALL)) found.add(match[2]!)
  return [...found].sort()
}

test('package.json declares no runtime dependencies', () => {
  const declared = RUNTIME_DEPENDENCY_FIELDS.filter((field) => field in pkg)
  expect(
    declared,
    'The CLI installs with nothing but itself. Bundle a library into dist/index.js (tsup `noExternal`) and list it in devDependencies.',
  ).toEqual([])
})

test('every devDependency is pinned to an exact version', () => {
  const dev = pkg.devDependencies as Record<string, string>
  const loose = Object.entries(dev).filter(([, version]) => !/^\d+\.\d+\.\d+$/.test(version))
  expect(loose).toEqual([])
  for (const name of BUNDLED_PACKAGES) expect(dev[name]).toBeDefined()
})

test('the bundle imports only node: builtins', () => {
  const specifiers = bundleSpecifiers(bundle)
  expect(specifiers).toContain('node:fs')
  expect(specifiers).toContain('node:events')
  const outside = specifiers.filter((specifier) => !specifier.startsWith('node:'))
  expect(outside, `dist/index.js loads something other than a node: builtin: ${outside.join(', ')}`).toEqual([])
})

test('the published files carry the license of every bundled package', () => {
  expect(pkg.files).toContain('THIRD_PARTY_NOTICES')
  const notices = readFileSync(resolve(CLI_ROOT, 'THIRD_PARTY_NOTICES'), 'utf8')
  for (const name of BUNDLED_PACKAGES) {
    const dir = resolve(CLI_ROOT, 'node_modules', name)
    const { version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version: string }
    expect(notices).toContain(`${name}@${version}`)
    expect(notices).toContain(readFileSync(join(dir, 'LICENSE'), 'utf8').trim())
  }
})
