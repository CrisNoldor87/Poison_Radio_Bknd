import test from 'node:test';
import assert from 'node:assert/strict';
import { parseByteRange } from '../src/utils/rangeParser.js';

test('retorna null cuando no hay header Range', () => {
  assert.equal(parseByteRange(undefined, 1000), null);
  assert.equal(parseByteRange('', 1000), null);
});

test('parsea rango abierto bytes=0-', () => {
  assert.deepEqual(parseByteRange('bytes=0-', 1000), {
    valid: true,
    start: 0,
    end: 999,
  });
});

test('parsea rango acotado bytes=100-199', () => {
  assert.deepEqual(parseByteRange('bytes=100-199', 1000), {
    valid: true,
    start: 100,
    end: 199,
  });
});

test('ajusta end cuando excede el tamaño del archivo', () => {
  assert.deepEqual(parseByteRange('bytes=500-2000', 1000), {
    valid: true,
    start: 500,
    end: 999,
  });
});

test('parsea rango sufijo bytes=-100', () => {
  assert.deepEqual(parseByteRange('bytes=-100', 1000), {
    valid: true,
    start: 900,
    end: 999,
  });
});

test('ajusta rango sufijo mayor al archivo', () => {
  assert.deepEqual(parseByteRange('bytes=-5000', 1000), {
    valid: true,
    start: 0,
    end: 999,
  });
});

test('rechaza rangos fuera de límite o malformados', () => {
  assert.equal(parseByteRange('bytes=1000-', 1000).valid, false);
  assert.equal(parseByteRange('bytes=500-100', 1000).valid, false);
  assert.equal(parseByteRange('items=0-10', 1000).valid, false);
  assert.equal(parseByteRange('bytes=0-10, 20-30', 1000).valid, false);
  assert.equal(parseByteRange('bytes=-0', 1000).valid, false);
  assert.equal(parseByteRange('bytes=abc-def', 1000).valid, false);
});
