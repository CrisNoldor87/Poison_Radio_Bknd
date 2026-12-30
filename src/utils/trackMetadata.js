import path from 'node:path';

const SMALL_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'by', 'de', 'del', 'el', 'en', 'for', 'from',
  'in', 'la', 'las', 'los', 'of', 'on', 'or', 'para', 'por', 'the', 'to', 'un',
  'una', 'unos', 'unas', 'y', 'con', 'sin', 'al',
]);

// Patrones de basura de ripeo/descarga que no deben ensuciar el título o el álbum
const RIP_NOISE_PATTERNS = [
  /\[(?:flac|mp3|wav|m4a|aac|ogg|opus|alac|320\s*kbps|256\s*kbps|192\s*kbps|128\s*kbps|v0|v2|cbr|vbr|16[- ]?44|24[- ]?96|24[- ]?48|hd|hq|cd[- ]?rip|web[- ]?rip|vinyl|lossless)[^\]]*\]/gi,
  /\((?:128\s*kbit[_ -]?aac|192\s*kbit[^)]*|256\s*kbit[^)]*|320\s*kbps|128\s*kbps|official\s*(?:music\s*)?video|official\s*audio|lyric\s*video|audio\s*oficial|video\s*oficial|hd|hq|4k|flac[^)]*|mp3[^)]*)\)/gi,
  /\b(?:www\.[a-z0-9.-]+\.[a-z]{2,})\b/gi,
];

// Palabras que indican un nombre de archivo genérico sin título real (ej. "01", "Pista 2", "Track 05", "Track-03", "Pista_01")
const GENERIC_PLACEHOLDER_PATTERN =
  /^(?:(?:track|pista|audio|song|cancion|canción|tema|cd|disc|disco)[-_.\s]*#?[-_.\s]*\d{1,3}|\d{1,3}|[a-d]\d{1,2})$/i;

export function toSmartTitleCase(text = '') {
  const clean = String(text || '').trim();
  if (!clean) return '';

  // Si ya contiene mezcla de mayúsculas y minúsculas (ej. "iPhone", "McCartney", "AC/DC"), lo respetamos
  const hasLower = /[a-záéíóúüñ]/.test(clean);
  const hasUpper = /[A-ZÁÉÍÓÚÜÑ]/.test(clean);
  if (hasLower && hasUpper) {
    return clean;
  }

  // Si es todo minúsculas o todo MAYÚSCULAS (y largo > 4), aplicamos capitalización elegante
  if (clean.length <= 4 && hasUpper && !hasLower) {
    return clean; // Ej: "ACDC", "KISS", "RUSH", "NIN"
  }

  const words = clean.toLowerCase().split(/(\s+)/);
  let wordIndex = 0;
  return words
    .map((token) => {
      if (/^\s+$/.test(token) || !token) return token;
      const isFirst = wordIndex === 0;
      wordIndex += 1;

      if (!isFirst && SMALL_WORDS.has(token)) {
        return token;
      }
      return token.replace(/^([("'¡¿\[]*)([a-záéíóúüñ])/, (_, prefix, ch) => prefix + ch.toUpperCase());
    })
    .join('');
}

export function extractYear(text = '') {
  const matches = [...String(text || '').matchAll(/(?:^|[\s([\-_])((?:19|20)\d{2})(?:$|[\s)\]\-_])/g)];
  if (matches.length === 0) return null;
  const year = Number.parseInt(matches[0][1], 10);
  const maxYear = new Date().getFullYear() + 1;
  return year >= 1920 && year <= maxYear ? year : null;
}

export function extractQualityHint(text = '') {
  const str = String(text || '');
  const flacMatch = /\[?\bflac[\s_-]*(16|24)[\s/_-]*(44(?:\.1)?|48|88\.2|96|192)\b\]?/i.exec(str);
  if (flacMatch) {
    const rate = flacMatch[2] === '44' ? '44.1' : flacMatch[2];
    return `FLAC ${flacMatch[1]}-bit / ${rate} kHz`;
  }
  const kbpsMatch = /\b(320|256|192|160|128)\s*k(?:bps|bit)(?![a-z0-9])/i.exec(str);
  if (kbpsMatch) {
    return `${kbpsMatch[1]} kbps`;
  }
  return null;
}

export function stripRipNoise(text = '') {
  let out = String(text || '');
  for (const pattern of RIP_NOISE_PATTERNS) {
    out = out.replace(pattern, ' ');
  }
  // Limpiar paréntesis o corchetes vacíos tras quitar ruido
  out = out.replace(/\[\s*\]|\(\s*\)/g, ' ');
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Limpia prefijos de número de pista ("01 - ", "02.", "1-04 ", "Pista 3 - ", "Track 05_", "A1 - ")
 * y devuelve tanto el número extraído como el título limpio.
 */
export function stripLeadingTrackPrefix(rawTitle = '') {
  let text = String(rawTitle || '').trim();
  let trackNumber = null;

  // Quitar prefijos de disco opcionales: "CD1 - ", "Disc 2 - ", "D1-"
  text = text.replace(/^(?:cd|disc|disco)\s*\d{1,2}\s*[-._:\s]+\s*/i, '');

  // Patrones tipo "Track 01 - Nombre", "Pista 02. Nombre", "Tema 3: Nombre"
  const labeledMatch = /^(?:track|pista|tema|n[°ºo]\.?)\s*0*(\d{1,3})\s*(?:[-–—._:|]+\s*|\s+)(.+)$/i.exec(text);
  if (labeledMatch) {
    trackNumber = Number.parseInt(labeledMatch[1], 10);
    text = labeledMatch[2].trim();
  } else {
    // Patrones tipo "1-02 - Nombre", "01 - Nombre", "01. Nombre", "01_Nombre", "01 Nombre", "A1 - Nombre"
    const numericMatch =
      /^(?:(?:\d{1,2}\s*[-.]\s*)?0*(\d{1,3})|[a-d]0*(\d{1,2}))(?:\s*[-–—._:)]+\s*|\s+)(.+)$/i.exec(text);
    if (numericMatch) {
      const numStr = numericMatch[1] || numericMatch[2];
      const candidateRest = numericMatch[3].trim();
      // Evitar quitar años que forman parte del título (ej. "1984 - Van Halen" o "2000 Light Years")
      const numVal = Number.parseInt(numStr, 10);
      if (numVal <= 199 && candidateRest.length >= 2) {
        trackNumber = numVal;
        text = candidateRest;
      }
    }
  }

  return {
    trackNumber,
    cleaned: text.replace(/^[-–—._:\s]+/, '').trim(),
  };
}

function cleanFolderAlbumName(rawFolder = '') {
  const year = extractYear(rawFolder);
  let text = stripRipNoise(rawFolder);

  // Quitar prefijo de año al inicio: "[1980] Iron Maiden" o "(1986) Brotherhood" o "1980 - Iron Maiden"
  text = text.replace(/^\s*[\[(]?(?:19|20)\d{2}[\])]?\s*[-–—._:\s]*/i, '');
  // Quitar sufijo de año + etiquetas de género redundantes entre paréntesis: "(1986 Alternative and indie)"
  text = text.replace(/\(\s*(?:19|20)\d{2}(?:\s+[^)]{1,40})?\s*\)/g, '');
  text = text.replace(/\[\s*(?:19|20)\d{2}\s*\]/g, '');
  // Quitar corchetes de edición para dejar paréntesis elegantes: "[1998 Remastered]" -> "(1998 Remastered)"
  text = text.replace(/\[([^\]]+)\]/g, '($1)');
  text = text.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').replace(/^[-–—\s]+|[-–—\s]+$/g, '').trim();

  return {
    name: toSmartTitleCase(text),
    year,
  };
}

/**
 * Extrae artista, álbum y año desde las subcarpetas debajo de la carpeta raíz de Drive.
 * Ejemplos reales:
 *   ["Metal", "Maiden", "[1980] Iron Maiden [1998 Remastered]"]
 *   ["Post punk", "New Order - Brotherhood (Collector's Edition) (1986 Alternative and indie) [Flac 16-44]"]
 *   ["Rock esp", "Luis Alberto Spinetta"]
 */
function parseFolderHierarchy(pathParts = []) {
  const parts = Array.isArray(pathParts) ? pathParts.filter(Boolean) : [];
  const genre = parts[0] ? toSmartTitleCase(parts[0]) : 'General';
  const subParts = parts.slice(1);

  let artist = '';
  let album = '';
  let year = null;
  let qualityHint = null;

  for (const part of subParts) {
    if (!qualityHint) {
      qualityHint = extractQualityHint(part);
    }
    if (!year) {
      year = extractYear(part);
    }
  }

  if (subParts.length === 1) {
    const single = subParts[0];
    // Caso "Artista - Álbum (Año) [Flac]"
    const splitMatch = /^(.+?)\s+[-–—]\s+(.+)$/.exec(single);
    if (splitMatch) {
      artist = toSmartTitleCase(stripRipNoise(splitMatch[1].replace(/[_]+/g, ' ')));
      const parsedAlbum = cleanFolderAlbumName(splitMatch[2]);
      album = parsedAlbum.name;
      year = year || parsedAlbum.year;
    } else {
      artist = toSmartTitleCase(stripRipNoise(single.replace(/[_]+/g, ' ')));
    }
  } else if (subParts.length >= 2) {
    artist = toSmartTitleCase(stripRipNoise(subParts[0].replace(/[_]+/g, ' ')));
    // El nivel más específico suele ser el álbum (o CD/Disco dentro del álbum)
    const lastPart = subParts[subParts.length - 1];
    const isDiscFolder = /^(?:cd|disc|disco)\s*\d+/i.test(lastPart.trim());
    const albumSource = isDiscFolder && subParts.length >= 3 ? subParts[subParts.length - 2] : lastPart;
    const parsedAlbum = cleanFolderAlbumName(albumSource);
    album = parsedAlbum.name;
    year = year || parsedAlbum.year;
  }

  return { genre, artist, album, year, qualityHint };
}

/**
 * Refina los metadatos de una pista usando el nombre de archivo y su jerarquía de carpetas.
 */
export function buildBaselineTrackMetadata({ fileName = '', pathParts = [], mimeType = '' }) {
  const ext = path.extname(fileName);
  const rawBase = (ext ? fileName.slice(0, -ext.length) : fileName).trim();

  const folderMeta = parseFolderHierarchy(pathParts);
  const fileQualityHint = extractQualityHint(rawBase);
  const fileYear = extractYear(rawBase);

  // Reemplazar guiones bajos cuando no hay espacios en el nombre
  const normalizedBase =
    rawBase.includes('_') && !rawBase.includes(' ')
      ? rawBase.replace(/_+/g, ' ')
      : rawBase.replace(/_+/g, ' ');

  const cleanedBase = stripRipNoise(normalizedBase);
  const { trackNumber, cleaned } = stripLeadingTrackPrefix(cleanedBase);

  let title = cleaned;
  let artist = folderMeta.artist;
  let album = folderMeta.album;
  const year = folderMeta.year || fileYear || null;

  // Si el archivo tiene formato "Artista - Título" (con espacios rodeando el guion)
  const artistTitleMatch = /^(.+?)\s+[-–—]\s+(.+)$/.exec(cleaned);
  if (artistTitleMatch) {
    const left = artistTitleMatch[1].trim();
    const right = artistTitleMatch[2].trim();

    // Evitar confundir prefijos numéricos o etiquetas de pista
    if (!GENERIC_PLACEHOLDER_PATTERN.test(left) && right.length >= 2) {
      // Si la carpeta ya tenía artista parecido o diferente, el del archivo suele ser más específico
      if (!artist || left.toLowerCase().includes(artist.toLowerCase()) || !album) {
        artist = toSmartTitleCase(left);
      }
      title = right;
    }
  }

  // Detectar si el nombre de archivo es genérico sin título real ("01", "Pista 02", "Track 3")
  const isGenericFileName =
    !title || GENERIC_PLACEHOLDER_PATTERN.test(title) || GENERIC_PLACEHOLDER_PATTERN.test(cleanedBase);

  if (isGenericFileName) {
    const inferredNum = trackNumber || Number.parseInt((/\d+/.exec(rawBase) || [])[0] || '', 10) || null;
    if (album) {
      title = inferredNum ? `${album} — Pista ${inferredNum}` : album;
    } else if (artist) {
      title = inferredNum ? `${artist} — Pista ${inferredNum}` : artist;
    } else {
      title = inferredNum ? `Pista ${inferredNum}` : rawBase || 'Pista sin título';
    }
  } else {
    title = toSmartTitleCase(title);
  }

  const format = (ext ? ext.slice(1) : (mimeType.split('/')[1] || 'audio'))
    .replace('mpeg', 'mp3')
    .toUpperCase();

  return {
    title,
    artist: artist || 'Artista desconocido',
    album: album || '',
    year,
    trackNumber,
    genre: folderMeta.genre,
    format,
    quality: folderMeta.qualityHint || fileQualityHint || '',
    hasGenericName: isGenericFileName,
    metadataSource: 'filename',
  };
}

/**
 * Combina los metadatos base (carpetas/archivo) con las etiquetas reales embebidas
 * leídas desde el audio (ID3v2, ID3v1, FLAC Vorbis Comment, MP4/M4A, OGG).
 */
export function mergeEmbeddedTags(baseline, embedded) {
  if (!embedded || typeof embedded !== 'object') {
    return baseline;
  }

  const cleanTagText = (value) => {
    if (typeof value !== 'string') return '';
    return value.replace(/\0/g, '').replace(/\s+/g, ' ').trim();
  };

  let realTitle = cleanTagText(embedded.title);
  let tagTrackNumber = embedded.trackNumber || null;

  if (realTitle) {
    // Incluso si alguien grabó "01 - Prowler" dentro del tag ID3 TIT2, lo refinamos
    const stripped = stripLeadingTrackPrefix(stripRipNoise(realTitle));
    if (stripped.cleaned && !GENERIC_PLACEHOLDER_PATTERN.test(stripped.cleaned)) {
      realTitle = stripped.cleaned;
      tagTrackNumber = tagTrackNumber || stripped.trackNumber;
    } else if (GENERIC_PLACEHOLDER_PATTERN.test(realTitle)) {
      // Si el tag embebido también decía solo "Track 01" o "Pista 1", preferimos el título base si es real
      realTitle = '';
    }
  }

  const rawArtist = cleanTagText(embedded.artist) || cleanTagText(embedded.albumArtist);
  const realArtist = rawArtist && !GENERIC_PLACEHOLDER_PATTERN.test(rawArtist) ? rawArtist : '';
  const rawAlbum = cleanTagText(embedded.album);
  const realAlbum = rawAlbum && !GENERIC_PLACEHOLDER_PATTERN.test(rawAlbum) ? rawAlbum : '';
  const realGenre = cleanTagText(embedded.genre);
  const realYear =
    Number.isInteger(embedded.year) && embedded.year >= 1920 && embedded.year <= new Date().getFullYear() + 1
      ? embedded.year
      : null;

  let quality = baseline.quality || '';
  if (embedded.bitDepth && embedded.sampleRate) {
    const khz = (embedded.sampleRate / 1000).toFixed(embedded.sampleRate % 1000 === 0 ? 0 : 1);
    quality = `${baseline.format || 'AUDIO'} ${embedded.bitDepth}-bit / ${khz} kHz`;
  } else if (embedded.sampleRate && !quality) {
    const khz = (embedded.sampleRate / 1000).toFixed(embedded.sampleRate % 1000 === 0 ? 0 : 1);
    quality = `${khz} kHz`;
  }

  const usedEmbedded = Boolean(realTitle || realArtist || realAlbum || realYear || embedded.durationSeconds);

  return {
    ...baseline,
    title: realTitle ? toSmartTitleCase(realTitle) : baseline.title,
    artist: realArtist || baseline.artist,
    album: realAlbum || baseline.album,
    year: realYear || baseline.year,
    trackNumber: tagTrackNumber || baseline.trackNumber,
    genre: baseline.genre && baseline.genre !== 'General' ? baseline.genre : realGenre || baseline.genre,
    tagGenre: realGenre || '',
    quality,
    durationSeconds: embedded.durationSeconds || baseline.durationSeconds || null,
    metadataSource: usedEmbedded ? embedded.format || 'embedded' : baseline.metadataSource,
  };
}
