// Only the protobuf wire format is defined here. Product-specific field numbers belong to the store reader.
export class ProtobufError extends Error {}

type Value = bigint | Uint8Array | null

export class Proto {
  private readonly fields = new Map<number, Value[]>()

  constructor(bytes: Uint8Array) {
    let offset = 0
    const integer = (): bigint => {
      let value = 0n
      for (let shift = 0n; shift < 70n; shift += 7n) {
        const byte = bytes[offset++]
        if (byte === undefined || (shift === 63n && byte > 1)) throw new ProtobufError("invalid varint")
        value |= BigInt(byte & 127) << shift
        if (byte < 128) return value
      }
      throw new ProtobufError("unterminated varint")
    }
    while (offset < bytes.length) {
      const tag = integer()
      const field = Number(tag >> 3n)
      const wire = Number(tag & 7n)
      if (field < 1 || field > 536_870_911) throw new ProtobufError("invalid field number")
      let value: Value
      switch (wire) {
        case 0:
          value = integer()
          break
        case 1:
        case 2:
        case 5: {
          const length = wire === 2 ? Number(integer()) : wire === 1 ? 8 : 4
          if (!Number.isSafeInteger(length) || length < 0 || length > bytes.length - offset)
            throw new ProtobufError("field exceeds payload")
          value = wire === 2 ? bytes.subarray(offset, offset + length) : null
          offset += length
          // Retain fixed-width presence for duplicate/wire checks without treating it as text or a message.
          break
        }
        default:
          throw new ProtobufError("unsupported wire type")
      }
      const values = this.fields.get(field) ?? []
      values.push(value)
      this.fields.set(field, values)
    }
  }

  private values(field: number, repeated = false): readonly Value[] {
    const values = this.fields.get(field) ?? []
    if (!repeated && values.length > 1) throw new ProtobufError("repeated singular field")
    return values
  }

  int(field: number): number | undefined {
    const value = this.values(field)[0]
    if (value === undefined) return undefined
    if (typeof value !== "bigint" || value > BigInt(Number.MAX_SAFE_INTEGER))
      throw new ProtobufError("expected safe integer")
    return Number(value)
  }

  private bytes(field: number, repeated = false): readonly Uint8Array[] {
    return this.values(field, repeated).map((value) => {
      if (!(value instanceof Uint8Array)) throw new ProtobufError("expected length-delimited field")
      return value
    })
  }

  text(field: number): string | undefined {
    const bytes = this.bytes(field)[0]
    return bytes === undefined ? undefined : new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  }

  messages(field: number): readonly Proto[] {
    return this.bytes(field, true).map((bytes) => new Proto(bytes))
  }

  message(field: number): Proto | undefined {
    const bytes = this.bytes(field)[0]
    return bytes === undefined ? undefined : new Proto(bytes)
  }
}
