'use strict';

/**
 * Minimal RFC 8949 deterministic CBOR encoder/decoder for WebAuthn COSE keys
 * and attestationObject structures.
 */

function encodeHead(majorType, value) {
  const mt = majorType << 5;
  if (value < 24) return Buffer.from([mt | value]);
  if (value <= 0xff) return Buffer.from([mt | 24, value]);
  if (value <= 0xffff) {
    const b = Buffer.alloc(3);
    b[0] = mt | 25;
    b.writeUInt16BE(value, 1);
    return b;
  }
  if (value <= 0xffffffff) {
    const b = Buffer.alloc(5);
    b[0] = mt | 26;
    b.writeUInt32BE(value, 1);
    return b;
  }
  const b = Buffer.alloc(9);
  b[0] = mt | 27;
  b.writeBigUInt64BE(BigInt(value), 1);
  return b;
}

function encodeCbor(value) {
  if (value === null) return Buffer.from([0xf6]);
  if (value === false) return Buffer.from([0xf4]);
  if (value === true) return Buffer.from([0xf5]);
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new Error('cbor_float_unsupported');
    if (value >= 0) return encodeHead(0, value);
    return encodeHead(1, -1 - value);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const buf = Buffer.from(value);
    return Buffer.concat([encodeHead(2, buf.length), buf]);
  }
  if (typeof value === 'string') {
    const buf = Buffer.from(value, 'utf8');
    return Buffer.concat([encodeHead(3, buf.length), buf]);
  }
  if (Array.isArray(value)) {
    const parts = [encodeHead(4, value.length)];
    for (const item of value) parts.push(encodeCbor(item));
    return Buffer.concat(parts);
  }
  if (value instanceof Map) {
    const encodedEntries = [];
    for (const [k, v] of value.entries()) {
      encodedEntries.push([encodeCbor(k), encodeCbor(v)]);
    }
    // RFC 8949 canonical / CTAP2 deterministic map ordering: shorter key bytes first, then lexicographical.
    encodedEntries.sort((a, b) => {
      if (a[0].length !== b[0].length) return a[0].length - b[0].length;
      return Buffer.compare(a[0], b[0]);
    });
    const parts = [encodeHead(5, encodedEntries.length)];
    for (const [ek, ev] of encodedEntries) {
      parts.push(ek, ev);
    }
    return Buffer.concat(parts);
  }
  if (typeof value === 'object') {
    const map = new Map(Object.entries(value));
    return encodeCbor(map);
  }
  throw new Error('cbor_unsupported_type');
}

function decodeCbor(input) {
  const buf = Buffer.from(input);
  let offset = 0;

  function readLength(ai) {
    if (ai < 24) return ai;
    if (ai === 24) {
      if (offset + 1 > buf.length) throw new Error('cbor_truncated');
      return buf[offset++];
    }
    if (ai === 25) {
      if (offset + 2 > buf.length) throw new Error('cbor_truncated');
      const v = buf.readUInt16BE(offset);
      offset += 2;
      return v;
    }
    if (ai === 26) {
      if (offset + 4 > buf.length) throw new Error('cbor_truncated');
      const v = buf.readUInt32BE(offset);
      offset += 4;
      return v;
    }
    throw new Error('cbor_unsupported_length');
  }

  function readItem() {
    if (offset >= buf.length) throw new Error('cbor_truncated');
    const initial = buf[offset++];
    const major = initial >> 5;
    const ai = initial & 0x1f;
    if (major === 0) return readLength(ai);
    if (major === 1) return -1 - readLength(ai);
    if (major === 2) {
      const len = readLength(ai);
      if (offset + len > buf.length) throw new Error('cbor_truncated');
      const out = buf.subarray(offset, offset + len);
      offset += len;
      return Buffer.from(out);
    }
    if (major === 3) {
      const len = readLength(ai);
      if (offset + len > buf.length) throw new Error('cbor_truncated');
      const out = buf.subarray(offset, offset + len).toString('utf8');
      offset += len;
      return out;
    }
    if (major === 4) {
      const len = readLength(ai);
      const arr = [];
      for (let i = 0; i < len; i++) arr.push(readItem());
      return arr;
    }
    if (major === 5) {
      const len = readLength(ai);
      const map = new Map();
      for (let i = 0; i < len; i++) {
        const k = readItem();
        const v = readItem();
        map.set(k, v);
      }
      return map;
    }
    if (major === 7) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22) return null;
    }
    throw new Error('cbor_unsupported_token');
  }

  const value = readItem();
  if (offset !== buf.length) throw new Error('cbor_trailing_bytes');
  return value;
}

module.exports = { encodeCbor, decodeCbor };
