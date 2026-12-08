import { createHash } from 'node:crypto';

/**
 * Minimal immutable-ish tensor container. Data is a typed array in CHW or
 * BCHW order; the validator only needs deterministic values and checksums,
 * so no native image/ML dependency is required.
 */
export class Tensor {
  constructor({ data, shape, dtype = 'float32' } = {}) {
    if (!ArrayBuffer.isView(data)) {
      throw new TypeError('Tensor requires a typed-array `data`');
    }
    if (!Array.isArray(shape) || shape.length === 0 || shape.some((dim) => !Number.isInteger(dim) || dim <= 0)) {
      throw new TypeError(`Tensor requires a positive-integer shape array, received ${JSON.stringify(shape)}`);
    }
    const expectedLength = shape.reduce((total, dim) => total * dim, 1);
    if (data.length !== expectedLength) {
      throw new RangeError(
        `Tensor data length ${data.length} does not match shape [${shape.join(', ')}] (expected ${expectedLength})`,
      );
    }
    this.data = data;
    this.shape = Object.freeze([...shape]);
    this.dtype = dtype;
  }

  get rank() {
    return this.shape.length;
  }

  get length() {
    return this.data.length;
  }

  checksum() {
    return createHash('sha256')
      .update(Buffer.from(this.data.buffer, this.data.byteOffset, this.data.byteLength))
      .digest('hex');
  }

  stats() {
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (const value of this.data) {
      if (value < min) min = value;
      if (value > max) max = value;
      sum += value;
    }
    return { min, max, mean: sum / this.data.length };
  }

  equals(other) {
    return (
      other instanceof Tensor &&
      this.dtype === other.dtype &&
      this.shape.length === other.shape.length &&
      this.shape.every((dim, index) => dim === other.shape[index]) &&
      this.checksum() === other.checksum()
    );
  }

  toJSON() {
    return { dtype: this.dtype, shape: this.shape, checksum: this.checksum(), stats: this.stats() };
  }
}
