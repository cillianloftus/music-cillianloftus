import { describe, expect, it } from 'vitest';
import { afterFailure, batches, type Queued } from './download-queue';

const files = (...bytes: number[]) => bytes.map((b) => ({ bytes: b }));
const shape = (list: { bytes: number }[][]) => list.map((b) => b.map((f) => f.bytes));

describe('batches', () => {
  it('fills each in order, up to its size', () => {
    expect(shape(batches(files(4, 4, 4, 2, 9), 9, 10))).toEqual([[4, 4], [4, 2], [9]]);
  });
  it('sends one bigger than a batch alone', () => {
    expect(shape(batches(files(1, 50, 1), 9, 10))).toEqual([[1], [50], [1]]);
  });
  it('makes no more than there is room for, leaving the rest in line', () => {
    expect(shape(batches(files(6, 6, 6), 2, 10))).toEqual([[6], [6]]);
    expect(batches(files(6), 0, 10)).toEqual([]);
  });
});

it('puts a failed download back in line twice, then gives up', () => {
  let q = { id: 'a', state: 'sent', chunk: 'c', tries: 0 } as Queued;
  q = afterFailure(q);
  expect(q).toMatchObject({ state: 'waiting', chunk: null, tries: 1 });
  q = afterFailure(afterFailure(q));
  expect(q).toMatchObject({ state: 'failed', tries: 3 });
});
