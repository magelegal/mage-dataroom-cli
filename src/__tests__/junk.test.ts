import { expect, test } from 'bun:test'
import { isJunkSegment } from '../junk'

const EXPECTED_SEGMENTS = [
  '__MACOSX',
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '.Spotlight-V100',
  '.Trashes',
  '@eaDir',
]

const EXPECTED_PREFIXES = ['._', '~$', '~WRL']

test('the exact segment names are junk', () => {
  for (const segment of EXPECTED_SEGMENTS) {
    expect(isJunkSegment(segment)).toBe(true)
  }
})

test('the prefix rules are junk', () => {
  for (const prefix of EXPECTED_PREFIXES) {
    expect(isJunkSegment(`${prefix}anything`)).toBe(true)
  }
})

test('case does not matter', () => {
  for (const name of [
    'thumbs.db',
    'THUMBS.DB',
    'Thumbs.DB',
    'Desktop.ini',
    '__macosx',
    '@EADIR',
    '.trashes',
    '~wrl0001.tmp',
    '~WRL0001.tmp',
  ]) {
    expect(isJunkSegment(name)).toBe(true)
  }
})

test('nothing outside the snapshot is junk', () => {
  for (const name of [
    'Contract.pdf',
    'Thumbs.db.pdf',
    '.Trashes-inventory.pdf',
    'WRL0001.tmp',
    'MACOSX',
    'desktop.initiative.docx',
    'report._final.pdf',
    'budget~$1.xlsx',
  ]) {
    expect(isJunkSegment(name)).toBe(false)
  }
})

test('a dotfile you made on purpose is NOT junk', () => {
  for (const name of ['.env', '.gitignore', '.htaccess', '.git', 'README.md', 'a.pdf']) {
    expect(isJunkSegment(name)).toBe(false)
  }
})

test('an empty segment is not junk', () => {
  expect(isJunkSegment('')).toBe(false)
})
