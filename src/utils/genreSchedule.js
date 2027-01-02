export const TOTAL_DAILY_SLOTS = 24;
export const MAX_REGGAE_SLOTS = 2;
export const SCHEDULE_24H_MODE = 'SCHEDULE_24H';
export const DEFAULT_BROADCAST_TIMEZONE = 'America/Bogota';

function formatHourLabel(hour) {
  const normalized = ((hour % 24) + 24) % 24;
  return `${String(normalized).padStart(2, '0')}:00`;
}

export function isReggaeGenre(genreName = '') {
  const normalized = String(genreName || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return /regg(?:ae|uea?|ue)/i.test(normalized);
}

const REGGAE_ARTIST_OR_PATH_PATTERN =
  /\b(?:regg(?:ae|uea?|ue)|bob\s+marley|the\s+wailers|peter\s+tosh|bunny\s+wailer|damian\s+marley|ziggy\s+marley|stephen\s+marley|burning\s+spear|black\s+uhuru|steel\s+pulse|king\s+tubby|skanking)\b/i;

/**
 * Detecta pistas o subcarpetas de Reggae (incluso si una discografía como Bob Marley
 * fue alojada dentro de otra carpeta raíz como Hard Rock) para aislarlas en `Reggae`
 * y respetar estrictamente el límite de 2 franjas diarias de Reggae.
 */
export function resolveEffectiveTrackGenre({
  topGenre = '',
  folder = '',
  artist = '',
  tagGenre = '',
} = {}) {
  if (isReggaeGenre(topGenre)) {
    return topGenre.trim() || 'Reggae';
  }
  const probe = `${folder} | ${artist} | ${tagGenre}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (REGGAE_ARTIST_OR_PATH_PATTERN.test(probe)) {
    return 'Reggae';
  }
  return String(topGenre || '').trim() || 'General';
}

/**
 * Construye las 24 franjas horarias del día (00:00 a 23:59, 1 hora por franja).
 * Regla de programación Schizoid Radio:
 * - Reggae se limita estrictamente a un máximo de 2 franjas en las 24 horas (02:00 y 14:00).
 * - Las 22 franjas restantes (o las 24 si no existe carpeta Reggae) se reparten de manera
 *   matemáticamente uniforme entre todos los demás géneros (diferencia máxima <= 1 franja)
 *   y en rotación intercalada para evitar bloques monótonos consecutivos.
 */
export function buildDailyGenreSchedule(genres = []) {
  const seen = new Set();
  const cleanGenres = [];

  for (const raw of genres) {
    const trimmed = String(raw || '').trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      cleanGenres.push(trimmed);
    }
  }

  const assignedGenres = new Array(TOTAL_DAILY_SLOTS).fill('General');

  if (cleanGenres.length > 0) {
    const reggaeGenres = cleanGenres.filter(isReggaeGenre);
    const otherGenres = cleanGenres.filter((g) => !isReggaeGenre(g));

    if (otherGenres.length === 0) {
      // Caso extremo: la biblioteca solo tiene carpetas de Reggae
      for (let h = 0; h < TOTAL_DAILY_SLOTS; h += 1) {
        assignedGenres[h] = reggaeGenres[h % reggaeGenres.length];
      }
    } else if (reggaeGenres.length === 0) {
      // Sin carpeta Reggae: reparto 100% uniforme en las 24 franjas sobre los géneros disponibles
      const m = otherGenres.length;
      for (let h = 0; h < TOTAL_DAILY_SLOTS; h += 1) {
        assignedGenres[h] = otherGenres[h % m];
      }
      if (m >= 3 && assignedGenres[23] === assignedGenres[0]) {
        [assignedGenres[22], assignedGenres[23]] = [assignedGenres[23], assignedGenres[22]];
      }
    } else {
      // Caso estándar: máximo 2 franjas de Reggae separadas 12h (02:00 y 14:00)
      // y las 22 restantes repartidas uniformemente sobre los demás géneros.
      const maxReggaeAllowed =
        otherGenres.length <= TOTAL_DAILY_SLOTS - MAX_REGGAE_SLOTS ? MAX_REGGAE_SLOTS : 1;
      const reggaeHours = maxReggaeAllowed === 2 ? [2, 14] : [14];
      const reggaeHourSet = new Set(reggaeHours);

      reggaeHours.forEach((hour, idx) => {
        assignedGenres[hour] = reggaeGenres[idx % reggaeGenres.length];
      });

      const m = otherGenres.length;
      let otherCursor = 0;
      for (let h = 0; h < TOTAL_DAILY_SLOTS; h += 1) {
        if (reggaeHourSet.has(h)) {
          continue;
        }
        assignedGenres[h] = otherGenres[otherCursor % m];
        otherCursor += 1;
      }

      // Evitar repetición en el cruce de medianoche (23:00 -> 00:00) manteniendo conteo exacto
      if (
        m >= 3 &&
        !reggaeHourSet.has(22) &&
        !reggaeHourSet.has(23) &&
        assignedGenres[23] === assignedGenres[0]
      ) {
        [assignedGenres[22], assignedGenres[23]] = [assignedGenres[23], assignedGenres[22]];
      }
    }
  }

  return assignedGenres.map((genre, hour) => {
    const startLabel = formatHourLabel(hour);
    const endLabel = formatHourLabel((hour + 1) % TOTAL_DAILY_SLOTS);
    return {
      slotNumber: hour + 1,
      hour,
      startLabel,
      endLabel,
      rangeLabel: `${startLabel} – ${endLabel}`,
      genre,
      isReggae: isReggaeGenre(genre),
    };
  });
}

export function getClockInTimeZone(timestampMs, timeZone = DEFAULT_BROADCAST_TIMEZONE) {
  const safeMs = Number.isFinite(timestampMs) ? timestampMs : Date.now();
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || DEFAULT_BROADCAST_TIMEZONE,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const parts = formatter.formatToParts(new Date(safeMs));
    const findNum = (type) => {
      const val = Number.parseInt(parts.find((p) => p.type === type)?.value ?? '0', 10);
      return Number.isFinite(val) ? val : 0;
    };
    return {
      hour: findNum('hour') % 24,
      minute: Math.min(59, Math.max(0, findNum('minute'))),
      second: Math.min(59, Math.max(0, findNum('second'))),
    };
  } catch {
    // Respaldo UTC-5 (hora estándar de Colombia/Perú/EST) si el entorno tiene ICU reducido
    const shifted = new Date(safeMs - 5 * 3600 * 1000);
    return {
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
    };
  }
}

export function getSlotSnapshot({
  genres = [],
  timestampMs = Date.now(),
  timeZone = DEFAULT_BROADCAST_TIMEZONE,
  activeGenreSetting = SCHEDULE_24H_MODE,
} = {}) {
  const dailySchedule = buildDailyGenreSchedule(genres);
  const { hour, minute, second } = getClockInTimeZone(timestampMs, timeZone);

  const scheduledSlot = dailySchedule[hour] || dailySchedule[0];
  const nextSlot = dailySchedule[(hour + 1) % TOTAL_DAILY_SLOTS] || dailySchedule[0];

  const elapsedSecondsInSlot = minute * 60 + second;
  const remainingSecondsInSlot = 3600 - elapsedSecondsInSlot;
  const progressPct = Math.min(
    100,
    Math.max(0, Math.round((elapsedSecondsInSlot / 3600) * 100))
  );
  const remainingMinutes = Math.max(1, Math.ceil(remainingSecondsInSlot / 60));
  const subSecondRemainder = ((timestampMs % 1000) + 1000) % 1000;
  const msUntilNextSlot = Math.max(250, remainingSecondsInSlot * 1000 - subSecondRemainder);

  const normalizedSetting = String(activeGenreSetting || SCHEDULE_24H_MODE).trim();
  let mode = 'schedule_24h';
  let effectiveGenre = scheduledSlot.genre;

  if (normalizedSetting === 'ALL') {
    mode = 'all_genres';
    effectiveGenre = 'ALL';
  } else if (normalizedSetting && normalizedSetting !== SCHEDULE_24H_MODE) {
    mode = 'manual_genre';
    effectiveGenre = normalizedSetting;
  }

  const currentSlot = {
    ...scheduledSlot,
    scheduledGenre: scheduledSlot.genre,
    genre: mode === 'manual_genre' ? effectiveGenre : scheduledSlot.genre,
    activeGenre: mode === 'all_genres' ? 'Rotación Libre' : effectiveGenre,
    effectiveGenre,
    mode,
    timeZone: timeZone || DEFAULT_BROADCAST_TIMEZONE,
    progressPct,
    remainingMinutes,
  };

  return {
    dailySchedule,
    currentSlot,
    nextSlot,
    msUntilNextSlot,
  };
}
