/**
 * Lector ligero y sin dependencias externas de metadatos binarios embebidos
 * en archivos de audio (leyendo solo los primeros ~64 KB del archivo):
 *  - MP3: ID3v2.2 / ID3v2.3 / ID3v2.4 y fallback ID3v1 (últimos 128 bytes)
 *  - FLAC: STREAMINFO (duración exacta, sampleRate, bitDepth) + VORBIS_COMMENT
 *  - M4A / MP4: átomos moov -> udta -> meta -> ilst (©nam, ©ART, ©alb, ©day, ©gen, trkn)
 *  - OGG / Opus: comentarios Vorbis/Opus
 */

const ID3V1_GENRES = [
  'Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge', 'Hip-Hop',
  'Jazz', 'Metal', 'New Age', 'Oldies', 'Other', 'Pop', 'R&B', 'Rap', 'Reggae', 'Rock',
  'Techno', 'Industrial', 'Alternative', 'Ska', 'Death Metal', 'Pranks', 'Soundtrack',
  'Euro-Techno', 'Ambient', 'Trip-Hop', 'Vocal', 'Jazz+Funk', 'Fusion', 'Trance',
  'Classical', 'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip', 'Gospel', 'Noise',
  'Alt. Rock', 'Bass', 'Soul', 'Punk', 'Space', 'Meditative', 'Instrumental Pop',
  'Instrumental Rock', 'Ethnic', 'Gothic', 'Darkwave', 'Techno-Industrial', 'Electronic',
  'Pop-Folk', 'Eurodance', 'Dream', 'Southern Rock', 'Comedy', 'Cult', 'Gangsta',
  'Top 40', 'Christian Rap', 'Pop/Funk', 'Jungle', 'Native American', 'Cabaret',
  'New Wave', 'Psychedelic', 'Rave', 'Showtunes', 'Trailer', 'Lo-Fi', 'Tribal',
  'Acid Punk', 'Acid Jazz', 'Polka', 'Retro', 'Musical', 'Rock & Roll', 'Hard Rock',
];

function cleanStr(value = '') {
  return String(value || '')
    .replace(/\0/g, '')
    .replace(/[\u0000-\u001F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseTrackNum(raw = '') {
  const match = /^\s*0*(\d{1,3})/.exec(String(raw || ''));
  if (!match) return null;
  const n = Number.parseInt(match[1], 10);
  return n > 0 && n < 500 ? n : null;
}

function parseYearNum(raw = '') {
  const match = /\b((?:19|20)\d{2})\b/.exec(String(raw || ''));
  return match ? Number.parseInt(match[1], 10) : null;
}

function normalizeId3Genre(raw = '') {
  const str = cleanStr(raw);
  if (!str) return '';
  const refMatch = /^\((\d{1,3})\)(.*)$/.exec(str);
  if (refMatch) {
    const idx = Number.parseInt(refMatch[1], 10);
    const trailing = cleanStr(refMatch[2]);
    return trailing || ID3V1_GENRES[idx] || '';
  }
  if (/^\d{1,3}$/.test(str)) {
    return ID3V1_GENRES[Number.parseInt(str, 10)] || '';
  }
  return str;
}

function decodeUtf16(buf, bigEndian = false) {
  if (buf.length < 2) return '';
  const evenLen = buf.length - (buf.length % 2);
  if (!bigEndian) {
    return buf.subarray(0, evenLen).toString('utf16le');
  }
  const swapped = Buffer.allocUnsafe(evenLen);
  for (let i = 0; i < evenLen; i += 2) {
    swapped[i] = buf[i + 1];
    swapped[i + 1] = buf[i];
  }
  return swapped.toString('utf16le');
}

function decodeId3Text(frameData) {
  if (!frameData || frameData.length < 2) return '';
  const encoding = frameData[0];
  const payload = frameData.subarray(1);

  if (encoding === 0) {
    return cleanStr(payload.toString('latin1'));
  }
  if (encoding === 1) {
    if (payload.length >= 2 && payload[0] === 0xfe && payload[1] === 0xff) {
      return cleanStr(decodeUtf16(payload.subarray(2), true));
    }
    if (payload.length >= 2 && payload[0] === 0xff && payload[1] === 0xfe) {
      return cleanStr(decodeUtf16(payload.subarray(2), false));
    }
    return cleanStr(decodeUtf16(payload, false));
  }
  if (encoding === 2) {
    return cleanStr(decodeUtf16(payload, true));
  }
  return cleanStr(payload.toString('utf8'));
}

function readSynchsafe32(buf, offset) {
  return (
    ((buf[offset] & 0x7f) << 21) |
    ((buf[offset + 1] & 0x7f) << 14) |
    ((buf[offset + 2] & 0x7f) << 7) |
    (buf[offset + 3] & 0x7f)
  );
}

export function parseId3v2(buf) {
  if (!buf || buf.length < 10) return null;
  if (buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) {
    return null; // No empieza por "ID3"
  }

  const version = buf[3]; // 2, 3 o 4
  const flags = buf[5];
  const tagSize = readSynchsafe32(buf, 6);
  const tagEnd = Math.min(buf.length, 10 + tagSize);

  let offset = 10;
  // Saltar Extended Header si existe (bit 6)
  if ((flags & 0x40) !== 0 && offset + 4 <= tagEnd) {
    const extSize =
      version === 4 ? readSynchsafe32(buf, offset) : buf.readUInt32BE(offset);
    offset += version === 4 ? extSize : extSize + 4;
  }

  const result = { format: `ID3v2.${version}` };
  let foundAny = false;

  while (offset < tagEnd) {
    if (buf[offset] === 0x00) break; // Padding

    let frameId = '';
    let frameSize = 0;
    let headerLen = 10;

    if (version === 2) {
      if (offset + 6 > tagEnd) break;
      frameId = buf.subarray(offset, offset + 3).toString('latin1');
      frameSize = (buf[offset + 3] << 16) | (buf[offset + 4] << 8) | buf[offset + 5];
      headerLen = 6;
    } else {
      if (offset + 10 > tagEnd) break;
      frameId = buf.subarray(offset, offset + 4).toString('latin1');
      frameSize =
        version === 4
          ? readSynchsafe32(buf, offset + 4)
          : buf.readUInt32BE(offset + 4);
      headerLen = 10;
    }

    if (!/^[A-Z0-9]{3,4}$/.test(frameId) || frameSize <= 0) {
      break;
    }

    const dataStart = offset + headerLen;
    const dataEnd = dataStart + frameSize;
    if (dataEnd > buf.length) {
      // Frame grande (ej. portada APIC) que excede los 64 KB descargados
      offset = dataEnd;
      continue;
    }

    const frameData = buf.subarray(dataStart, dataEnd);
    if (frameId === 'TIT2' || frameId === 'TT2') {
      const val = decodeId3Text(frameData);
      if (val) {
        result.title = val;
        foundAny = true;
      }
    } else if (frameId === 'TPE1' || frameId === 'TP1') {
      const val = decodeId3Text(frameData);
      if (val) {
        result.artist = val;
        foundAny = true;
      }
    } else if (frameId === 'TPE2' || frameId === 'TP2') {
      const val = decodeId3Text(frameData);
      if (val) {
        result.albumArtist = val;
        foundAny = true;
      }
    } else if (frameId === 'TALB' || frameId === 'TAL') {
      const val = decodeId3Text(frameData);
      if (val) {
        result.album = val;
        foundAny = true;
      }
    } else if (frameId === 'TDRC' || frameId === 'TYER' || frameId === 'TYE') {
      const yr = parseYearNum(decodeId3Text(frameData));
      if (yr) {
        result.year = yr;
        foundAny = true;
      }
    } else if (frameId === 'TRCK' || frameId === 'TRK') {
      const trk = parseTrackNum(decodeId3Text(frameData));
      if (trk) {
        result.trackNumber = trk;
        foundAny = true;
      }
    } else if (frameId === 'TCON' || frameId === 'TCO') {
      const gen = normalizeId3Genre(decodeId3Text(frameData));
      if (gen) {
        result.genre = gen;
        foundAny = true;
      }
    }

    offset = dataEnd;
  }

  return foundAny ? result : null;
}

export function parseId3v1(buf) {
  if (!buf || buf.length < 128) return null;
  const tail = buf.subarray(buf.length - 128);
  if (tail.subarray(0, 3).toString('latin1') !== 'TAG') return null;

  const title = cleanStr(tail.subarray(3, 33).toString('latin1'));
  const artist = cleanStr(tail.subarray(33, 63).toString('latin1'));
  const album = cleanStr(tail.subarray(63, 93).toString('latin1'));
  const year = parseYearNum(tail.subarray(93, 97).toString('latin1'));
  const trackNumber = tail[125] === 0 && tail[126] > 0 ? tail[126] : null;
  const genreByte = tail[127];
  const genre = genreByte < ID3V1_GENRES.length ? ID3V1_GENRES[genreByte] : '';

  if (!title && !artist && !album) return null;
  return {
    format: 'ID3v1',
    title,
    artist,
    album,
    year,
    trackNumber,
    genre,
  };
}

function parseVorbisCommentBlock(buf, startOffset, endOffset, target) {
  let offset = startOffset;
  if (offset + 4 > endOffset) return false;
  const vendorLen = buf.readUInt32LE(offset);
  offset += 4 + vendorLen;
  if (offset + 4 > endOffset) return false;

  const commentCount = buf.readUInt32LE(offset);
  offset += 4;
  let foundAny = false;

  for (let i = 0; i < commentCount && offset + 4 <= endOffset; i += 1) {
    const len = buf.readUInt32LE(offset);
    offset += 4;
    if (offset + len > endOffset) break;

    const entry = buf.subarray(offset, offset + len).toString('utf8');
    offset += len;

    const eqIdx = entry.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = entry.slice(0, eqIdx).trim().toUpperCase();
    const val = cleanStr(entry.slice(eqIdx + 1));
    if (!val) continue;

    if (key === 'TITLE' && !target.title) {
      target.title = val;
      foundAny = true;
    } else if (key === 'ARTIST' && !target.artist) {
      target.artist = val;
      foundAny = true;
    } else if (key === 'ALBUMARTIST' && !target.albumArtist) {
      target.albumArtist = val;
      foundAny = true;
    } else if (key === 'ALBUM' && !target.album) {
      target.album = val;
      foundAny = true;
    } else if ((key === 'DATE' || key === 'YEAR') && !target.year) {
      const yr = parseYearNum(val);
      if (yr) {
        target.year = yr;
        foundAny = true;
      }
    } else if (key === 'TRACKNUMBER' && !target.trackNumber) {
      const trk = parseTrackNum(val);
      if (trk) {
        target.trackNumber = trk;
        foundAny = true;
      }
    } else if (key === 'GENRE' && !target.genre) {
      target.genre = val;
      foundAny = true;
    }
  }

  return foundAny;
}

export function parseFlac(buf) {
  if (!buf || buf.length < 42) return null;
  if (buf.subarray(0, 4).toString('latin1') !== 'fLaC') return null;

  const result = { format: 'FLAC' };
  let foundAny = false;
  let offset = 4;

  while (offset + 4 <= buf.length) {
    const header = buf[offset];
    const isLast = (header & 0x80) !== 0;
    const blockType = header & 0x7f;
    const blockLen = (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3];
    const blockStart = offset + 4;
    const blockEnd = blockStart + blockLen;

    if (blockEnd > buf.length) {
      break;
    }

    // STREAMINFO (tipo 0): 34 bytes con sampleRate, bitDepth y totalSamples exactos
    if (blockType === 0 && blockLen >= 18) {
      const b10 = buf[blockStart + 10];
      const b11 = buf[blockStart + 11];
      const b12 = buf[blockStart + 12];
      const b13 = buf[blockStart + 13];
      const sampleRate = (b10 << 12) | (b11 << 4) | ((b12 & 0xf0) >> 4);
      const bitDepth = (((b12 & 0x01) << 4) | ((b13 & 0xf0) >> 4)) + 1;
      const totalSamplesHigh = b13 & 0x0f;
      const totalSamplesLow = buf.readUInt32BE(blockStart + 14);
      const totalSamples = totalSamplesHigh * 2 ** 32 + totalSamplesLow;

      if (sampleRate > 0) {
        result.sampleRate = sampleRate;
        result.bitDepth = bitDepth;
        if (totalSamples > 0) {
          result.durationSeconds = Math.round((totalSamples / sampleRate) * 10) / 10;
        }
        foundAny = true;
      }
    }

    // VORBIS_COMMENT (tipo 4)
    if (blockType === 4) {
      if (parseVorbisCommentBlock(buf, blockStart, blockEnd, result)) {
        foundAny = true;
      }
    }

    offset = blockEnd;
    if (isLast) break;
  }

  return foundAny ? result : null;
}

export function parseMp4(buf) {
  if (!buf || buf.length < 16) return null;
  const ftyp = buf.subarray(4, 8).toString('latin1');
  if (ftyp !== 'ftyp') return null;

  const result = { format: 'MP4' };
  let foundAny = false;

  const containerAtoms = new Set(['moov', 'udta', 'meta', 'ilst']);

  const readMp4DataText = (start, end) => {
    let cursor = start;
    while (cursor + 8 <= end) {
      const size = buf.readUInt32BE(cursor);
      const type = buf.subarray(cursor + 4, cursor + 8).toString('latin1');
      if (size < 8 || cursor + size > end) break;
      if (type === 'data' && size >= 16) {
        const valueBuf = buf.subarray(cursor + 16, cursor + size);
        return cleanStr(valueBuf.toString('utf8'));
      }
      cursor += size;
    }
    return '';
  };

  const readMp4TrackNum = (start, end) => {
    let cursor = start;
    while (cursor + 8 <= end) {
      const size = buf.readUInt32BE(cursor);
      const type = buf.subarray(cursor + 4, cursor + 8).toString('latin1');
      if (size < 8 || cursor + size > end) break;
      if (type === 'data' && size >= 20) {
        const trk = buf.readUInt16BE(cursor + 18);
        return trk > 0 && trk < 500 ? trk : null;
      }
      cursor += size;
    }
    return null;
  };

  const walk = (start, end, depth = 0) => {
    if (depth > 8) return;
    let cursor = start;
    while (cursor + 8 <= end) {
      let size = buf.readUInt32BE(cursor);
      const type = buf.subarray(cursor + 4, cursor + 8).toString('latin1');
      if (size === 0) size = end - cursor;
      if (size < 8) break;

      const atomEnd = Math.min(end, cursor + size);
      const payloadStart = type === 'meta' ? cursor + 12 : cursor + 8;

      if (containerAtoms.has(type)) {
        walk(payloadStart, atomEnd, depth + 1);
      } else if (type === '\xa9nam') {
        const val = readMp4DataText(payloadStart, atomEnd);
        if (val) {
          result.title = val;
          foundAny = true;
        }
      } else if (type === '\xa9ART') {
        const val = readMp4DataText(payloadStart, atomEnd);
        if (val) {
          result.artist = val;
          foundAny = true;
        }
      } else if (type === 'aART') {
        const val = readMp4DataText(payloadStart, atomEnd);
        if (val) {
          result.albumArtist = val;
          foundAny = true;
        }
      } else if (type === '\xa9alb') {
        const val = readMp4DataText(payloadStart, atomEnd);
        if (val) {
          result.album = val;
          foundAny = true;
        }
      } else if (type === '\xa9day') {
        const yr = parseYearNum(readMp4DataText(payloadStart, atomEnd));
        if (yr) {
          result.year = yr;
          foundAny = true;
        }
      } else if (type === '\xa9gen') {
        const val = readMp4DataText(payloadStart, atomEnd);
        if (val) {
          result.genre = val;
          foundAny = true;
        }
      } else if (type === 'trkn') {
        const trk = readMp4TrackNum(payloadStart, atomEnd);
        if (trk) {
          result.trackNumber = trk;
          foundAny = true;
        }
      }

      cursor += size;
    }
  };

  walk(0, buf.length);
  return foundAny ? result : null;
}

export function parseOgg(buf) {
  if (!buf || buf.length < 32) return null;
  if (buf.subarray(0, 4).toString('latin1') !== 'OggS') return null;

  const result = { format: 'OGG' };
  const vorbisIdx = buf.indexOf(Buffer.from([0x03, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73])); // \x03vorbis
  if (vorbisIdx !== -1) {
    if (parseVorbisCommentBlock(buf, vorbisIdx + 7, buf.length, result)) {
      return result;
    }
  }

  const opusIdx = buf.indexOf(Buffer.from('OpusTags', 'latin1'));
  if (opusIdx !== -1) {
    result.format = 'OPUS';
    if (parseVorbisCommentBlock(buf, opusIdx + 8, buf.length, result)) {
      return result;
    }
  }

  return null;
}

/**
 * Detecta y extrae metadatos binarios desde los primeros bytes de cualquier archivo de audio.
 */
export function parseEmbeddedAudioTags(headBuffer, tailBuffer = null) {
  if (!headBuffer || !Buffer.isBuffer(headBuffer) || headBuffer.length < 10) {
    return null;
  }

  return (
    parseId3v2(headBuffer) ||
    parseFlac(headBuffer) ||
    parseMp4(headBuffer) ||
    parseOgg(headBuffer) ||
    (tailBuffer ? parseId3v1(tailBuffer) : null) ||
    parseId3v1(headBuffer)
  );
}
