const SEGMENT_SEEN_BY_NOBODY: ReadonlySet<string> = new Set([
  '__MACOSX',
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '.Spotlight-V100',
  '.Trashes',
  '@eaDir',
])

const PREFIX_SEEN_BY_NOBODY: readonly string[] = ['._', '~$', '~WRL']

const SEGMENTS_FOLDED: ReadonlySet<string> = new Set(
  [...SEGMENT_SEEN_BY_NOBODY].map((segment) => segment.toLowerCase()),
)
const PREFIXES_FOLDED: readonly string[] = PREFIX_SEEN_BY_NOBODY.map((prefix) =>
  prefix.toLowerCase(),
)

/**
 * True if this path segment names OS bookkeeping.
 *
 * Takes ONE segment — a file or directory name, never a whole path — so the
 * walk can test a directory before it descends.
 *
 * The service applies the same list to anything that reaches it by another
 * route, so a name walked past here and accepted there — or the reverse —
 * would mean the room does not match the folder you uploaded.
 * `src/__tests__/junk.test.ts` snapshots the vocabulary so a change to it is
 * deliberate.
 */
export function isJunkSegment(segment: string): boolean {
  if (!segment) return false
  const folded = segment.toLowerCase()
  if (SEGMENTS_FOLDED.has(folded)) return true
  return PREFIXES_FOLDED.some((prefix) => folded.startsWith(prefix))
}
