// Minimal, zero-dependency Protobuf wire-format decoder.
const decoder = new TextDecoder('utf-8', { fatal: false });

export function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  while (offset < buf.length) {
    const b = buf[offset++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result, offset };
    shift += 7n;
    if (shift > 64n) return null;
  }
  return null;
}

export function parseProtoFields(buf) {
  const fields = [];
  if (!buf || buf.length === 0) return fields;
  let offset = 0;
  while (offset < buf.length) {
    const tagRes = readVarint(buf, offset);
    if (!tagRes) break;
    const tag = tagRes.value;
    offset = tagRes.offset;
    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (fieldNumber <= 0) break;

    if (wireType === 0) {
      const valRes = readVarint(buf, offset);
      if (!valRes) break;
      fields.push({ number: fieldNumber, wireType, value: valRes.value });
      offset = valRes.offset;
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) break;
      fields.push({ number: fieldNumber, wireType, bytes: buf.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, offset);
      if (!lenRes) break;
      const len = Number(lenRes.value);
      offset = lenRes.offset;
      if (len < 0 || offset + len > buf.length) break;
      fields.push({ number: fieldNumber, wireType, bytes: buf.subarray(offset, offset + len) });
      offset += len;
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) break;
      fields.push({ number: fieldNumber, wireType, bytes: buf.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      break;
    }
  }
  return fields;
}

export function firstField(fields, num) {
  return fields.find((f) => f.number === num);
}

export function fieldText(field) {
  if (!field?.bytes || field.bytes.length === 0) return undefined;
  const text = decoder.decode(field.bytes);
  if (!text || /[\u0000-\u0008\u000E-\u001F\u007F\uFFFD]/.test(text)) return undefined;
  return text;
}

export function fieldPositiveInt(field) {
  if (field?.value === undefined) return 0;
  const v = Number(field.value);
  return Number.isSafeInteger(v) && v > 0 ? v : 0;
}

export function protoTimestampMs(field) {
  if (!field) return 0;
  const text = fieldText(field);
  if (text) {
    const ms = Date.parse(text);
    if (Number.isFinite(ms) && ms > 1_000_000_000_000) return ms;
  }
  if (field.bytes) {
    const sub = parseProtoFields(field.bytes);
    const sec = firstField(sub, 1)?.value;
    if (sec !== undefined) {
      const nanos = firstField(sub, 2)?.value ?? 0n;
      const ms = Number(sec) * 1000 + Math.floor(Number(nanos) / 1e6);
      if (Number.isSafeInteger(ms) && ms > 1_000_000_000_000) return ms;
    }
  }
  if (field.value !== undefined) {
    const raw = Number(field.value);
    const ms = raw < 1e12 ? raw * 1000 : raw;
    if (Number.isSafeInteger(ms) && ms > 1_000_000_000_000) return ms;
  }
  return 0;
}
