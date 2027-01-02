import crypto from 'node:crypto';
import { CLIP_CATEGORY_LABELS, estimateAudioDurationSeconds } from './clipsService.js';
import { mergeEmbeddedTags } from '../utils/trackMetadata.js';
import {
  DEFAULT_BROADCAST_TIMEZONE,
  getSlotSnapshot,
  SCHEDULE_24H_MODE,
} from '../utils/genreSchedule.js';

const MAX_HISTORY_ITEMS = 15;
const SSE_HEARTBEAT_MS = 25_000;

function shuffleArray(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function createBroadcastService({
  driveService,
  clipsService,
  now = () => Date.now(),
  timeZone = DEFAULT_BROADCAST_TIMEZONE,
}) {
  let allTracks = [];
  let availableGenres = [];
  const genreDecks = new Map();

  let currentItem = null;
  let nextItem = null;
  let history = [];
  let forcedNextQueue = [];
  let songsSinceLastClip = 0;
  let clipRoundRobinIndex = 0;

  const knownDurations = new Map();
  const sseClients = new Set();

  let initPromise = null;
  let advanceTimer = null;
  let slotBoundaryTimer = null;
  let heartbeatTimer = null;

  function buildTrackItem(track) {
    const confirmedDuration = knownDurations.get(track.id);
    const durationSeconds =
      confirmedDuration || estimateAudioDurationSeconds(track.size, track.mimeType, false);

    return {
      queueKey: crypto.randomBytes(6).toString('hex'),
      type: 'track',
      id: track.id,
      title: track.title,
      artist: track.artist || 'Artista desconocido',
      album: track.album || '',
      year: track.year || null,
      trackNumber: track.trackNumber || null,
      format: track.format || '',
      quality: track.quality || '',
      metadataSource: track.metadataSource || 'filename',
      name: track.name,
      genre: track.genre || 'General',
      folder: track.folder || 'General',
      category: 'music',
      categoryLabel: 'Música',
      mimeType: track.mimeType,
      size: track.size,
      streamUrl: track.streamUrl,
      durationSeconds,
      durationConfirmed: Boolean(confirmedDuration),
    };
  }

  function buildClipItem(clip) {
    const confirmedDuration = knownDurations.get(clip.id) || clip.durationSeconds;
    const durationSeconds =
      confirmedDuration || estimateAudioDurationSeconds(clip.size, clip.mimeType, true);

    return {
      queueKey: crypto.randomBytes(6).toString('hex'),
      type: 'clip',
      id: clip.id,
      title: clip.title,
      artist: 'Schizoid Radio Studio',
      album: CLIP_CATEGORY_LABELS[clip.category] || 'Cabina en Vivo',
      year: null,
      trackNumber: null,
      format: '',
      quality: '',
      metadataSource: 'studio',
      name: clip.originalName || clip.fileName,
      genre: CLIP_CATEGORY_LABELS[clip.category] || 'Emisora',
      folder: 'Schizoid Studio',
      category: clip.category,
      categoryLabel: CLIP_CATEGORY_LABELS[clip.category] || clip.category,
      mimeType: clip.mimeType,
      size: clip.size,
      streamUrl: clip.streamUrl,
      durationSeconds,
      durationConfirmed: Boolean(clip.durationSeconds),
    };
  }

  async function enrichTrackItemMetadata(item, { broadcastOnUpdate = true } = {}) {
    if (!item || item.type !== 'track' || typeof driveService.readEmbeddedTags !== 'function') {
      return;
    }

    const embedded = await driveService.readEmbeddedTags(item.id, item.size);
    if (!embedded) {
      return;
    }

    const merged = mergeEmbeddedTags(item, embedded);
    const changed =
      merged.title !== item.title ||
      merged.artist !== item.artist ||
      merged.album !== item.album ||
      merged.year !== item.year ||
      merged.trackNumber !== item.trackNumber ||
      merged.quality !== item.quality ||
      merged.metadataSource !== item.metadataSource ||
      (merged.durationSeconds && merged.durationSeconds !== item.durationSeconds);

    if (!changed) {
      return;
    }

    Object.assign(item, {
      title: merged.title,
      artist: merged.artist,
      album: merged.album,
      year: merged.year,
      trackNumber: merged.trackNumber,
      quality: merged.quality,
      tagGenre: merged.tagGenre || '',
      metadataSource: merged.metadataSource,
    });

    if (merged.durationSeconds && merged.durationSeconds >= 5 && merged.durationSeconds <= 7200) {
      knownDurations.set(item.id, merged.durationSeconds);
      item.durationSeconds = merged.durationSeconds;
      item.durationConfirmed = true;
      if (currentItem && currentItem.queueKey === item.queueKey) {
        scheduleNextAdvance();
      }
    }

    // Actualizamos también el objeto en allTracks para futuras rotaciones
    const catalogTrack = allTracks.find((t) => t.id === item.id);
    if (catalogTrack) {
      Object.assign(catalogTrack, {
        title: item.title,
        artist: item.artist,
        album: item.album,
        year: item.year,
        trackNumber: item.trackNumber,
        quality: item.quality,
        metadataSource: item.metadataSource,
      });
    }

    if (
      broadcastOnUpdate &&
      ((currentItem && currentItem.queueKey === item.queueKey) ||
        (nextItem && nextItem.queueKey === item.queueKey))
    ) {
      broadcastEvent('broadcast_update', serializeState());
    }
  }

  function resolveScheduleAt(timestampMs = now()) {
    const settings = clipsService.getBroadcastSettings();
    return getSlotSnapshot({
      genres: availableGenres,
      timestampMs,
      timeZone,
      activeGenreSetting: settings.activeGenre || SCHEDULE_24H_MODE,
    });
  }

  function rebuildTrackQueue() {
    genreDecks.clear();
  }

  function hasTracksForGenre(genreName) {
    if (!genreName || genreName === 'ALL') {
      return allTracks.length > 0;
    }
    return allTracks.some((track) => track.genre === genreName);
  }

  function pickNextTrackItem({ targetTimestampMs = now(), excludeTrackId = null } = {}) {
    if (allTracks.length === 0) {
      return null;
    }

    const { currentSlot } = resolveScheduleAt(targetTimestampMs);
    const targetGenre = currentSlot.effectiveGenre;

    let pool = allTracks;
    let deckKey = '__ALL__';

    if (targetGenre && targetGenre !== 'ALL') {
      const matching = allTracks.filter((track) => track.genre === targetGenre);
      if (matching.length > 0) {
        pool = matching;
        deckKey = targetGenre;
      }
    }

    let deck = genreDecks.get(deckKey);
    if (!deck || deck.items.length === 0 || deck.cursor >= deck.items.length) {
      const shuffled = shuffleArray(pool);
      if (excludeTrackId && shuffled.length > 1 && shuffled[0].id === excludeTrackId) {
        [shuffled[0], shuffled[1]] = [shuffled[1], shuffled[0]];
      }
      deck = { items: shuffled, cursor: 0 };
      genreDecks.set(deckKey, deck);
    }

    const track = deck.items[deck.cursor];
    deck.cursor += 1;
    return track ? buildTrackItem(track) : null;
  }

  function pickRotatingClipItem() {
    const settings = clipsService.getBroadcastSettings();
    if (settings.insertClipEveryNSongs <= 0) {
      return null;
    }

    const enabledClips = clipsService
      .listClips()
      .filter((clip) => clip.enabled && settings.enabledCategories.includes(clip.category));

    if (enabledClips.length === 0) {
      return null;
    }

    const clip = enabledClips[clipRoundRobinIndex % enabledClips.length];
    clipRoundRobinIndex = (clipRoundRobinIndex + 1) % enabledClips.length;
    return buildClipItem(clip);
  }

  function pickNextScheduledItem({
    allowClip = true,
    targetTimestampMs = now(),
    excludeTrackId = null,
  } = {}) {
    if (forcedNextQueue.length > 0) {
      const forcedClipId = forcedNextQueue.shift();
      try {
        const { clip } = clipsService.getClipWithPath(forcedClipId);
        songsSinceLastClip = 0;
        return buildClipItem(clip);
      } catch {
        // Si el clip fue eliminado antes de sonar, continuamos con la rotación normal
      }
    }

    const settings = clipsService.getBroadcastSettings();
    if (
      allowClip &&
      settings.insertClipEveryNSongs > 0 &&
      songsSinceLastClip >= settings.insertClipEveryNSongs
    ) {
      const clipItem = pickRotatingClipItem();
      if (clipItem) {
        songsSinceLastClip = 0;
        return clipItem;
      }
    }

    const nextTrack = pickNextTrackItem({ targetTimestampMs, excludeTrackId });
    if (nextTrack) {
      songsSinceLastClip += 1;
      return nextTrack;
    }

    // Fallback: si aún no hay canciones en Drive pero sí grabaciones activas
    const anyClip = clipsService.listClips().find((clip) => clip.enabled);
    return anyClip ? buildClipItem(anyClip) : null;
  }

  function pushToHistory(item) {
    if (!item) {
      return;
    }
    history.unshift({
      queueKey: item.queueKey,
      id: item.id,
      type: item.type,
      title: item.title,
      artist: item.artist || '',
      album: item.album || '',
      year: item.year || null,
      genre: item.genre,
      folder: item.folder,
      category: item.category,
      categoryLabel: item.categoryLabel,
      playedAtMs: now(),
    });
    if (history.length > MAX_HISTORY_ITEMS) {
      history = history.slice(0, MAX_HISTORY_ITEMS);
    }
  }

  function scheduleSlotBoundaryCheck() {
    if (slotBoundaryTimer) {
      clearTimeout(slotBoundaryTimer);
      slotBoundaryTimer = null;
    }
    const { msUntilNextSlot } = resolveScheduleAt(now());
    slotBoundaryTimer = setTimeout(() => {
      scheduleSlotBoundaryCheck();
      if (currentItem) {
        const expectedNextStartMs = Math.max(
          now(),
          currentItem.startedAtMs + currentItem.durationSeconds * 1000
        );
        const { currentSlot: upcomingSlot } = resolveScheduleAt(expectedNextStartMs);
        if (
          nextItem &&
          nextItem.type === 'track' &&
          upcomingSlot.effectiveGenre !== 'ALL' &&
          hasTracksForGenre(upcomingSlot.effectiveGenre) &&
          nextItem.genre !== upcomingSlot.effectiveGenre
        ) {
          const replacement = pickNextTrackItem({
            targetTimestampMs: expectedNextStartMs,
            excludeTrackId: currentItem.id,
          });
          if (replacement) {
            nextItem = replacement;
            enrichTrackItemMetadata(nextItem);
          }
        }
      }
      broadcastEvent('broadcast_update', serializeState());
    }, msUntilNextSlot + 50);
    slotBoundaryTimer.unref?.();
  }

  function scheduleNextAdvance() {
    if (advanceTimer) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }
    scheduleSlotBoundaryCheck();
    if (!currentItem) {
      return;
    }

    const endsAtMs = currentItem.startedAtMs + currentItem.durationSeconds * 1000;
    const delayMs = Math.max(250, endsAtMs - now());
    advanceTimer = setTimeout(() => {
      advanceBroadcast();
    }, delayMs);
    advanceTimer.unref?.();
  }

  function toPublicBroadcastItem(item) {
    if (!item) {
      return null;
    }

    const isClip = item.type === 'clip';
    return {
      queueKey: item.queueKey,
      type: item.type,
      id: item.id,
      title: item.title,
      artist: isClip ? 'Schizoid Radio' : item.artist || 'Artista desconocido',
      album: isClip ? '' : item.album || '',
      year: isClip ? null : item.year || null,
      genre: isClip ? 'Schizoid Radio' : item.genre || 'General',
      streamUrl: item.streamUrl,
      durationSeconds: item.durationSeconds,
    };
  }

  function toPublicHistoryItem(entry) {
    const isClip = entry.type === 'clip';
    return {
      queueKey: entry.queueKey,
      id: entry.id,
      type: entry.type,
      title: entry.title,
      artist: isClip ? 'Schizoid Radio' : entry.artist || '',
      album: isClip ? '' : entry.album || '',
      year: isClip ? null : entry.year || null,
      genre: isClip ? 'Schizoid Radio' : entry.genre || 'General',
      playedAtMs: entry.playedAtMs,
    };
  }

  function serializeState({ includeAdminDetails = false } = {}) {
    const serverTimeMs = now();
    const settings = clipsService.getBroadcastSettings();
    const scheduleSnap = resolveScheduleAt(serverTimeMs);

    if (!currentItem) {
      const baseEmpty = {
        stationName: 'Schizoid Radio',
        live: false,
        serverTimeMs,
        offsetSeconds: 0,
        remainingSeconds: 0,
        currentItem: null,
        nextItem: null,
        history: includeAdminDetails ? history : history.map(toPublicHistoryItem),
        listenersCount: sseClients.size,
        currentSlot: scheduleSnap.currentSlot,
        nextSlot: scheduleSnap.nextSlot,
        dailySchedule: scheduleSnap.dailySchedule,
      };

      if (includeAdminDetails) {
        return {
          ...baseEmpty,
          totalTracks: allTracks.length,
          genres: availableGenres,
          broadcastSettings: settings,
        };
      }
      return baseEmpty;
    }

    const elapsedSeconds = Math.max(0, (serverTimeMs - currentItem.startedAtMs) / 1000);
    const offsetSeconds = Math.min(elapsedSeconds, Math.max(0, currentItem.durationSeconds - 0.5));
    const remainingSeconds = Math.max(0, currentItem.durationSeconds - elapsedSeconds);

    const baseLive = {
      stationName: 'Schizoid Radio',
      live: true,
      serverTimeMs,
      startedAtMs: currentItem.startedAtMs,
      endsAtMs: currentItem.startedAtMs + currentItem.durationSeconds * 1000,
      offsetSeconds: Math.round(offsetSeconds * 100) / 100,
      remainingSeconds: Math.round(remainingSeconds * 100) / 100,
      currentItem: includeAdminDetails ? currentItem : toPublicBroadcastItem(currentItem),
      nextItem: includeAdminDetails ? nextItem : toPublicBroadcastItem(nextItem),
      history: includeAdminDetails ? history : history.map(toPublicHistoryItem),
      listenersCount: sseClients.size,
      currentSlot: scheduleSnap.currentSlot,
      nextSlot: scheduleSnap.nextSlot,
      dailySchedule: scheduleSnap.dailySchedule,
    };

    if (includeAdminDetails) {
      return {
        ...baseLive,
        totalTracks: allTracks.length,
        genres: availableGenres,
        broadcastSettings: settings,
      };
    }

    return baseLive;
  }

  function broadcastEvent(eventName, payload) {
    if (sseClients.size === 0) {
      return;
    }
    const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(serialized);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function advanceBroadcast() {
    const previousTrackId = currentItem?.type === 'track' ? currentItem.id : null;
    if (currentItem) {
      pushToHistory(currentItem);
    }

    const currentTimeMs = now();
    const { currentSlot: activeSlot } = resolveScheduleAt(currentTimeMs);
    let candidate = nextItem;

    // Si cambió la franja horaria y el candidato preencolado pertenece a otro género,
    // reelegimos inmediatamente respetando el género de la franja actual.
    if (
      candidate &&
      candidate.type === 'track' &&
      activeSlot.effectiveGenre !== 'ALL' &&
      hasTracksForGenre(activeSlot.effectiveGenre) &&
      candidate.genre !== activeSlot.effectiveGenre
    ) {
      candidate = pickNextTrackItem({
        targetTimestampMs: currentTimeMs,
        excludeTrackId: previousTrackId,
      });
    }

    const upcoming =
      candidate ||
      pickNextScheduledItem({
        allowClip: true,
        targetTimestampMs: currentTimeMs,
        excludeTrackId: previousTrackId,
      });
    if (!upcoming) {
      currentItem = null;
      nextItem = null;
      scheduleNextAdvance();
      broadcastEvent('broadcast_update', serializeState());
      return;
    }

    currentItem = {
      ...upcoming,
      startedAtMs: currentTimeMs,
    };
    const nextExpectedStartMs = currentItem.startedAtMs + currentItem.durationSeconds * 1000;
    nextItem = pickNextScheduledItem({
      allowClip: currentItem.type === 'track',
      targetTimestampMs: nextExpectedStartMs,
      excludeTrackId: currentItem.type === 'track' ? currentItem.id : previousTrackId,
    });
    scheduleNextAdvance();
    broadcastEvent('broadcast_update', serializeState());

    // Enriquecemos en segundo plano con etiquetas reales ID3/FLAC/M4A/OGG
    enrichTrackItemMetadata(currentItem);
    enrichTrackItemMetadata(nextItem);
  }

  function catchUpIfNeeded() {
    let guard = 0;
    while (
      currentItem &&
      now() >= currentItem.startedAtMs + currentItem.durationSeconds * 1000 &&
      guard < 5
    ) {
      advanceBroadcast();
      guard += 1;
    }
  }

  async function loadTracksIntoEngine({ forceRefresh = false } = {}) {
    const result = await driveService.listTracks({ forceRefresh });
    allTracks = result.tracks || [];
    availableGenres = result.genres || [];
    rebuildTrackQueue();
  }

  async function ensureInitialized() {
    if (currentItem) {
      catchUpIfNeeded();
      return;
    }

    if (!initPromise) {
      initPromise = (async () => {
        try {
          await loadTracksIntoEngine({ forceRefresh: false });
        } catch (err) {
          // Si Drive no está configurado, permitimos emitir solo si existen grabaciones activas;
          // de lo contrario propagamos el error original para mostrar el diagnóstico correcto.
          const activeClips = clipsService.listClips().filter((c) => c.enabled);
          if (activeClips.length === 0) {
            throw err;
          }
        }

        const startMs = now();
        const first = pickNextScheduledItem({ allowClip: false, targetTimestampMs: startMs });
        if (first) {
          currentItem = {
            ...first,
            startedAtMs: startMs,
          };
          const nextExpectedStartMs = currentItem.startedAtMs + currentItem.durationSeconds * 1000;
          nextItem = pickNextScheduledItem({
            allowClip: currentItem.type === 'track',
            targetTimestampMs: nextExpectedStartMs,
            excludeTrackId: currentItem.type === 'track' ? currentItem.id : null,
          });
          // Esperamos brevemente (máx. 800 ms) para intentar entregar la primera pista ya con ID3/FLAC reales
          let raceTimer = null;
          await Promise.race([
            enrichTrackItemMetadata(currentItem, { broadcastOnUpdate: false }),
            new Promise((resolve) => {
              raceTimer = setTimeout(resolve, 800);
              raceTimer.unref?.();
            }),
          ]);
          if (raceTimer) clearTimeout(raceTimer);
          enrichTrackItemMetadata(nextItem);
          scheduleNextAdvance();
        }
      })().finally(() => {
        initPromise = null;
      });
    }

    await initPromise;
  }

  async function getNowState({ includeAdminDetails = false } = {}) {
    await ensureInitialized();
    catchUpIfNeeded();
    return serializeState({ includeAdminDetails });
  }

  function reportDuration({ itemId, durationSeconds }) {
    if (!itemId || !Number.isFinite(durationSeconds)) {
      return serializeState();
    }
    const clamped = Math.round(durationSeconds * 10) / 10;
    if (clamped < 1 || clamped > 7200) {
      return serializeState();
    }

    knownDurations.set(itemId, clamped);

    if (currentItem && currentItem.id === itemId) {
      const changed = Math.abs(currentItem.durationSeconds - clamped) >= 1 || !currentItem.durationConfirmed;
      currentItem.durationSeconds = clamped;
      currentItem.durationConfirmed = true;

      if (now() >= currentItem.startedAtMs + currentItem.durationSeconds * 1000) {
        advanceBroadcast();
      } else if (changed) {
        scheduleNextAdvance();
        broadcastEvent('broadcast_update', serializeState());
      }
    } else if (nextItem && nextItem.id === itemId) {
      nextItem.durationSeconds = clamped;
      nextItem.durationConfirmed = true;
    }

    return serializeState();
  }

  async function skipCurrent() {
    await ensureInitialized();
    advanceBroadcast();
    return serializeState({ includeAdminDetails: true });
  }

  async function triggerClip(clipId, mode = 'next') {
    await ensureInitialized();
    const { clip } = clipsService.getClipWithPath(clipId);
    const clipItem = buildClipItem(clip);

    if (mode === 'now') {
      if (currentItem) {
        pushToHistory(currentItem);
      }
      const upcomingTrack =
        nextItem && nextItem.type === 'track'
          ? nextItem
          : pickNextTrackItem({
              targetTimestampMs: now() + clipItem.durationSeconds * 1000,
              excludeTrackId: currentItem?.type === 'track' ? currentItem.id : null,
            });
      currentItem = {
        ...clipItem,
        startedAtMs: now(),
      };
      nextItem = upcomingTrack;
      songsSinceLastClip = 0;
      scheduleNextAdvance();
      broadcastEvent('broadcast_update', serializeState());
      return serializeState({ includeAdminDetails: true });
    }

    // Modo 'next': reemplaza o antepone la siguiente pieza con la cuña seleccionada
    if (nextItem && nextItem.type === 'clip' && nextItem.id !== clip.id) {
      forcedNextQueue.unshift(nextItem.id);
    }
    nextItem = clipItem;
    broadcastEvent('broadcast_update', serializeState());
    return serializeState({ includeAdminDetails: true });
  }

  async function updateConfig(patch) {
    const previous = clipsService.getBroadcastSettings();
    const updated = clipsService.updateBroadcastSettings(patch);

    if (previous.activeGenre !== updated.activeGenre && allTracks.length > 0) {
      rebuildTrackQueue();
      if (currentItem) {
        const nextExpectedStartMs = Math.max(
          now(),
          currentItem.startedAtMs + currentItem.durationSeconds * 1000
        );
        nextItem = pickNextScheduledItem({
          allowClip: currentItem.type === 'track',
          targetTimestampMs: nextExpectedStartMs,
          excludeTrackId: currentItem.type === 'track' ? currentItem.id : null,
        });
        enrichTrackItemMetadata(nextItem);
      }
    }

    broadcastEvent('broadcast_update', serializeState());
    return {
      broadcastSettings: updated,
      state: serializeState({ includeAdminDetails: true }),
    };
  }

  async function refreshLibrary() {
    await loadTracksIntoEngine({ forceRefresh: true });
    if (!currentItem) {
      const startMs = now();
      const first = pickNextScheduledItem({ allowClip: false, targetTimestampMs: startMs });
      if (first) {
        currentItem = { ...first, startedAtMs: startMs };
        nextItem = pickNextScheduledItem({
          allowClip: currentItem.type === 'track',
          targetTimestampMs: startMs + currentItem.durationSeconds * 1000,
          excludeTrackId: currentItem.type === 'track' ? currentItem.id : null,
        });
        scheduleNextAdvance();
      }
    } else {
      const nextExpectedStartMs = Math.max(
        now(),
        currentItem.startedAtMs + currentItem.durationSeconds * 1000
      );
      nextItem = pickNextScheduledItem({
        allowClip: currentItem.type === 'track',
        targetTimestampMs: nextExpectedStartMs,
        excludeTrackId: currentItem.type === 'track' ? currentItem.id : null,
      });
    }

    broadcastEvent('broadcast_update', serializeState());
    return serializeState({ includeAdminDetails: true });
  }

  function registerSseClient(req, res) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    sseClients.add(res);

    if (!heartbeatTimer) {
      heartbeatTimer = setInterval(() => {
        if (sseClients.size === 0) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
          return;
        }
        broadcastEvent('heartbeat', {
          serverTimeMs: now(),
          listenersCount: sseClients.size,
        });
      }, SSE_HEARTBEAT_MS);
      heartbeatTimer.unref?.();
    }

    // Enviamos estado inmediato al oyente recién conectado y actualizamos contador
    ensureInitialized()
      .then(() => {
        catchUpIfNeeded();
        broadcastEvent('broadcast_update', serializeState());
      })
      .catch(() => {
        try {
          res.write(`event: broadcast_update\ndata: ${JSON.stringify(serializeState())}\n\n`);
        } catch {
          sseClients.delete(res);
        }
      });

    req.on('close', () => {
      sseClients.delete(res);
      broadcastEvent('listeners', { listenersCount: sseClients.size });
    });
  }

  function getStatusSummary() {
    return {
      live: Boolean(currentItem),
      listenersCount: sseClients.size,
      totalTracks: allTracks.length,
    };
  }

  function stop() {
    if (advanceTimer) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }
    if (slotBoundaryTimer) {
      clearTimeout(slotBoundaryTimer);
      slotBoundaryTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // noop
      }
    }
    sseClients.clear();
  }

  return {
    getNowState,
    reportDuration,
    skipCurrent,
    triggerClip,
    updateConfig,
    refreshLibrary,
    registerSseClient,
    getStatusSummary,
    stop,
  };
}
