// The VS Code webview's side of the whole-file transfer: base64 chunks, each
// encoded on its own (so each can end in padding).
import { describe, expect, it } from 'vitest'
import { completedBytes, incomingFile, receiveChunk } from '../../apps/vscode-ext/src/webview/fileTransfer.js'

const bytes = Uint8Array.from({ length: 1000 }, (_, i) => i % 256)
const chunk = (from: number, to: number): string => Buffer.from(bytes.subarray(from, to)).toString('base64')

describe('whole-file transfer', () => {
  it('puts back a file whose chunks are not a multiple of three bytes', () => {
    const file = incomingFile('a.geojson', true, bytes.length)
    // 32 MiB, the host's chunk size, leaves a remainder of 2 as 512 does.
    for (let at = 0; at < bytes.length; at += 512) receiveChunk(file, chunk(at, Math.min(at + 512, bytes.length)))
    expect(completedBytes(file)).toEqual(bytes)
  })
  it('takes an empty file', () => {
    const file = incomingFile('empty.prj', false, 0)
    receiveChunk(file, '')
    expect(completedBytes(file)).toHaveLength(0)
  })
  it('refuses a file that arrives incomplete or too large', () => {
    const file = incomingFile('a.geojson', true, bytes.length)
    receiveChunk(file, chunk(0, 512))
    expect(() => completedBytes(file)).toThrow(/only 512 of 1000 bytes/)
    expect(() => receiveChunk(file, chunk(0, 512))).toThrow(/larger than announced/)
  })
})
