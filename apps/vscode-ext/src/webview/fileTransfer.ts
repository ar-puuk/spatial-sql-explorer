// The receiving end of a whole-file transfer (spec 001's chunk protocol): the
// extension host sends each file as base64 chunks, in order, each one encoded
// on its own. They are decoded as they arrive: joined first, the padding that
// ends each chunk would make the text invalid (and very long).

/** Every message names the request it answers: a transfer nobody waits for any more may still be sending. */
export type TransferMessage =
  | { type: 'initFileStart'; transferId: number; fileName: string; totalBytes: number; isPrimary: boolean }
  | { type: 'initFileChunk'; transferId: number; fileName: string; bytesBase64: string }
  | { type: 'initFilesDone'; transferId: number }
  | { type: 'initFilesFailed'; transferId: number; message: string }

export const isTransferMessage = (msg: { type: string }): msg is TransferMessage => /^initFile(Start|Chunk|sDone|sFailed)$/.test(msg.type)

export interface ReceivedFile {
  name: string
  isPrimary: boolean
  bytes: Uint8Array
}

export class FileTransfer {
  private readonly files = new Map<string, ReceivedFile & { received: number }>()

  constructor(readonly id: number) {}

  /**
   * Takes one message; returns the files once all have arrived, else null. Messages of another transfer are ignored.
   * Throws when this one can't be completed: the host failed, a chunk is damaged, or bytes are missing or too many.
   */
  take(msg: TransferMessage): ReceivedFile[] | null {
    if (msg.transferId !== this.id) return null
    if (msg.type === 'initFilesFailed') throw new Error(msg.message)
    if (msg.type === 'initFileStart') {
      this.files.set(msg.fileName, { name: msg.fileName, isPrimary: msg.isPrimary, bytes: new Uint8Array(msg.totalBytes), received: 0 })
      return null
    }
    if (msg.type === 'initFileChunk') {
      const file = this.files.get(msg.fileName)
      if (!file) throw new Error(`${msg.fileName} was not announced`)
      const binary = atob(msg.bytesBase64)
      if (file.received + binary.length > file.bytes.length) throw new Error(`${file.name} arrived larger than announced`)
      for (let i = 0; i < binary.length; i++) file.bytes[file.received + i] = binary.charCodeAt(i)
      file.received += binary.length
      return null
    }
    return [...this.files.values()].map(({ received, ...file }) => {
      if (received !== file.bytes.length) throw new Error(`only ${received} of ${file.bytes.length} bytes of ${file.name} arrived`)
      return file
    })
  }
}
