// The receiving end of a whole-file transfer (spec 001's chunk protocol): the
// extension host sends a file as base64 chunks, in order, each one encoded on
// its own. They are decoded as they arrive: joined first, the padding that
// ends each chunk would make the text invalid (and very long).

export interface IncomingFile {
  readonly name: string
  readonly isPrimary: boolean
  readonly bytes: Uint8Array
  received: number
}

export function incomingFile(name: string, isPrimary: boolean, totalBytes: number): IncomingFile {
  return { name, isPrimary, bytes: new Uint8Array(totalBytes), received: 0 }
}

/** Decodes the next chunk into the file. Throws on invalid base64, or more bytes than announced. */
export function receiveChunk(file: IncomingFile, base64: string): void {
  const binary = atob(base64)
  if (file.received + binary.length > file.bytes.length) throw new Error(`${file.name} arrived larger than announced`)
  for (let i = 0; i < binary.length; i++) file.bytes[file.received + i] = binary.charCodeAt(i)
  file.received += binary.length
}

/** The whole file, or an error when part of it never arrived. */
export function completedBytes(file: IncomingFile): Uint8Array {
  if (file.received !== file.bytes.length) throw new Error(`only ${file.received} of ${file.bytes.length} bytes of ${file.name} arrived`)
  return file.bytes
}
