// The VS Code webview's side of the whole-file transfer: base64 chunks, each
// encoded on its own (so each can end in padding).
import { describe, expect, it } from 'vitest'
import { FileTransfer } from '../../apps/vscode-ext/src/webview/fileTransfer.js'

const bytes = Uint8Array.from({ length: 1000 }, (_, i) => i % 256)
const start = (transferId: number, totalBytes = bytes.length, fileName = 'a.geojson') => ({ type: 'initFileStart' as const, transferId, fileName, totalBytes, isPrimary: true })
const chunk = (transferId: number, from: number, to: number) => ({ type: 'initFileChunk' as const, transferId, fileName: 'a.geojson', bytesBase64: Buffer.from(bytes.subarray(from, to)).toString('base64') })
const done = (transferId: number) => ({ type: 'initFilesDone' as const, transferId })

describe('whole-file transfer', () => {
  it('puts back a file whose chunks are not a multiple of three bytes, and an empty one beside it', () => {
    const t = new FileTransfer(1)
    t.take(start(1))
    // 32 MiB, the host's chunk size, leaves a remainder of 2 as 512 does.
    for (let at = 0; at < bytes.length; at += 512) expect(t.take(chunk(1, at, Math.min(at + 512, bytes.length)))).toBeNull()
    t.take(start(1, 0, 'empty.prj'))
    const files = t.take(done(1))
    expect(files?.[0]).toEqual({ name: 'a.geojson', isPrimary: true, bytes })
    expect(files?.[1].bytes).toHaveLength(0)
  })

  it('ignores what an earlier transfer of the same file is still sending', () => {
    const t = new FileTransfer(2)
    t.take(start(2))
    t.take(chunk(2, 0, 512))
    for (const stale of [start(1), chunk(1, 512, 1000), done(1), { type: 'initFilesFailed' as const, transferId: 1, message: 'gone' }]) expect(t.take(stale)).toBeNull()
    t.take(chunk(2, 512, 1000))
    expect(t.take(done(2))?.[0].bytes).toEqual(bytes)
  })

  it('fails when the file arrives incomplete, too large or damaged, or the host could not read it', () => {
    const t = new FileTransfer(1)
    t.take(start(1))
    t.take(chunk(1, 0, 512))
    expect(() => t.take(done(1))).toThrow(/only 512 of 1000 bytes/)
    expect(() => t.take(chunk(1, 0, 512))).toThrow(/larger than announced/)
    expect(() => t.take({ ...chunk(1, 0, 3), bytesBase64: '=a=' })).toThrow()
    expect(() => t.take({ type: 'initFilesFailed', transferId: 1, message: 'Could not read it' })).toThrow('Could not read it')
  })
})
