import { createHash } from 'crypto';
import { Sha256 } from './sha256';

function jsHex(data: Uint8Array, splitAt?: number[]): string {
  const h = new Sha256();
  if (!splitAt) {
    h.update(data);
  } else {
    let prev = 0;
    for (const p of [...splitAt, data.length]) {
      h.update(data.subarray(prev, p));
      prev = p;
    }
  }
  return h.digestHex();
}

describe('Sha256', () => {
  it('matches node crypto for edge lengths', () => {
    for (const len of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 70000]) {
      const data = new Uint8Array(len).map((_, i) => (i * 31 + 7) & 0xff);
      expect(jsHex(data)).toBe(createHash('sha256').update(data).digest('hex'));
    }
  });

  it('is stable across incremental updates', () => {
    const data = new Uint8Array(5000).map((_, i) => (i * 13) & 0xff);
    const expected = createHash('sha256').update(data).digest('hex');
    expect(jsHex(data, [1, 63, 64, 200, 4097])).toBe(expected);
  });
});
