import { expect, test } from 'bun:test'
import { roomSnapshot, webAppUrl } from '../binding'
import { browserCommand, deviceApprovalInstructions } from '../session'

test('roomSnapshot summarizes documents and distinct folders', () => {
  expect(roomSnapshot([])).toBe('empty and ready')
  expect(roomSnapshot([{ folderPath: 'Corporate' }])).toBe('1 document in 1 folder')
  expect(
    roomSnapshot([
      { folderPath: 'Corporate' },
      { folderPath: 'Corporate/Charters' },
      { folderPath: null },
      { folderPath: 'Finance' },
    ]),
  ).toBe('4 documents in 4 folders')
})

test('webAppUrl pairs an API host with the web app beside it', () => {
  expect(webAppUrl('https://api.magelegal.com')).toBe('https://magelegal.com')
  expect(webAppUrl('https://api.example.com')).toBe('https://example.com')
  expect(webAppUrl('https://api-staging.example.com')).toBe('https://staging.example.com')
})

test('webAppUrl falls back to production for unrecognizable hosts', () => {
  expect(webAppUrl('http://localhost:8000')).toBe('https://magelegal.com')
  expect(webAppUrl('not a url')).toBe('https://magelegal.com')
})

test('browserCommand picks the right opener per platform', () => {
  const url = 'https://auth.example.com/device?user_code=BCDF-GHJK'
  expect(browserCommand(url, 'darwin')).toEqual({ cmd: 'open', args: [url] })
  expect(browserCommand(url, 'linux')).toEqual({ cmd: 'xdg-open', args: [url] })
  expect(browserCommand(url, 'win32')).toEqual({ cmd: 'cmd', args: ['/c', 'start', '', url] })
  expect(browserCommand(url, 'freebsd')).toBeNull()
})

test('device approval names the terminal and explains agent-run login', () => {
  const instructions = deviceApprovalInstructions(
    {
      user_code: 'BCDF-GHJK',
      verification_uri_complete: 'https://auth.example.com/device?user_code=BCDF-GHJK',
    },
    true,
  )

  expect(instructions).toContain('Code shown in this terminal: BCDF-GHJK')
  expect(instructions).toContain('If an AI agent ran this command, ask it to show you this code in chat.')
  expect(instructions).toContain('Only approve the browser prompt if both codes match.')
})
