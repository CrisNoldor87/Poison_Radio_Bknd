/**
 * Parsea el header HTTP `Range` para bytes según RFC 9110.
 * Soporta:
 *   - bytes=start-end
 *   - bytes=start-
 *   - bytes=-suffixLength
 *
 * @param {string | undefined} rangeHeader
 * @param {number} totalSize Tamaño total del archivo en bytes
 * @returns {{ valid: true, start: number, end: number } | { valid: false, reason: string } | null}
 */
export function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) {
    return null;
  }

  if (!Number.isInteger(totalSize) || totalSize <= 0) {
    return { valid: false, reason: 'El archivo no tiene un tamaño válido para streaming parcial.' };
  }

  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return { valid: false, reason: 'Solo se admiten rangos en unidad bytes.' };
  }

  const rangeSpec = trimmed.slice(6).trim();
  // Si se envían múltiples rangos separados por coma, no soportamos multipart/byteranges
  if (!rangeSpec || rangeSpec.includes(',')) {
    return { valid: false, reason: 'Formato de rango no soportado.' };
  }

  const dashIndex = rangeSpec.indexOf('-');
  if (dashIndex === -1) {
    return { valid: false, reason: 'Separador de rango ausente.' };
  }

  const startStr = rangeSpec.slice(0, dashIndex).trim();
  const endStr = rangeSpec.slice(dashIndex + 1).trim();

  if (startStr === '' && endStr === '') {
    return { valid: false, reason: 'Rango vacío.' };
  }

  // Caso suffix range: bytes=-500 (últimos 500 bytes)
  if (startStr === '') {
    if (!/^\d+$/.test(endStr)) {
      return { valid: false, reason: 'Longitud de sufijo inválida.' };
    }
    const suffixLength = Number.parseInt(endStr, 10);
    if (suffixLength <= 0) {
      return { valid: false, reason: 'La longitud de sufijo debe ser mayor que 0.' };
    }
    const start = Math.max(totalSize - suffixLength, 0);
    const end = totalSize - 1;
    return { valid: true, start, end };
  }

  if (!/^\d+$/.test(startStr)) {
    return { valid: false, reason: 'Byte inicial inválido.' };
  }

  const start = Number.parseInt(startStr, 10);
  if (start >= totalSize) {
    return { valid: false, reason: 'El byte inicial excede el tamaño del archivo.' };
  }

  // Caso rango abierto: bytes=start-
  if (endStr === '') {
    return { valid: true, start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(endStr)) {
    return { valid: false, reason: 'Byte final inválido.' };
  }

  const requestedEnd = Number.parseInt(endStr, 10);
  if (requestedEnd < start) {
    return { valid: false, reason: 'El byte final es menor que el byte inicial.' };
  }

  // RFC 9110: si end supera el último byte disponible, se ajusta a totalSize - 1
  const end = Math.min(requestedEnd, totalSize - 1);

  return { valid: true, start, end };
}
