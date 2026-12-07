import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const WORKFLOWS = resolve(import.meta.dir, '..', '..', '.github', 'workflows')
const ci = readFileSync(resolve(WORKFLOWS, 'ci.yml'), 'utf8')
const release = readFileSync(resolve(WORKFLOWS, 'release.yml'), 'utf8')

const EXACT_VERSION = /^\d+\.\d+\.\d+$/

function all(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map((match) => match[1]!.trim())
}

function toolchain(text: string) {
  return {
    actions: all(text, /^\s*-?\s*uses:\s*(\S+)/gm).sort(),
    bun: all(text, /^\s*bun-version:\s*(\S+)/gm),
    node: all(text, /^\s*node-version:\s*(\S+)/gm),
  }
}

test('CI rehearses the publish with the release toolchain', () => {
  const rehearsal = toolchain(ci)
  const publish = toolchain(release)

  expect(publish.actions.length).toBeGreaterThan(0)
  expect(rehearsal).toEqual(publish)
})

test('the release toolchain is pinned to exact versions', () => {
  for (const version of [...toolchain(release).bun, ...toolchain(ci).bun]) {
    expect(version).toMatch(EXACT_VERSION)
  }
  const npm = all(release, /npm install -g npm@(\S+)/g)
  expect(npm).toHaveLength(1)
  expect(npm[0]).toMatch(EXACT_VERSION)
  const [major, minor, patch] = npm[0]!.split('.').map(Number) as [number, number, number]
  expect(major * 1e6 + minor * 1e3 + patch).toBeGreaterThanOrEqual(11_005_001)
})

test('the release publishes with provenance', () => {
  const publishes = all(release, /^\s*(npm publish\b.*)$/gm)
  expect(publishes).toEqual(['npm publish --provenance --access public'])
})
