import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  buildDailyGenreSchedule,
  getSlotSnapshot,
  isReggaeGenre,
  resolveEffectiveTrackGenre,
  TOTAL_DAILY_SLOTS,
} from '../src/utils/genreSchedule.js';
import { createDriveService } from '../src/services/driveService.js';
import { createClipsService } from '../src/services/clipsService.js';
import { createBroadcastService } from '../src/services/broadcastService.js';

test('buildDailyGenreSchedule crea 24 franjas, limita Reggae a solo 2 y reparte uniforme el resto', () => {
  assert.equal(isReggaeGenre('Reggae'), true);
  assert.equal(isReggaeGenre('regguea'), true);
  assert.equal(isReggaeGenre('Roots Reggae'), true);
  assert.equal(isReggaeGenre('Post punk'), false);

  // Reclasifica subcarpetas de Bob Marley alojadas dentro de otra carpeta hacia Reggae
  assert.equal(
    resolveEffectiveTrackGenre({
      topGenre: 'Hard Rock',
      folder: 'Hard Rock / Bob Marley - Complete Discography / Bob Marley - 1967 - Keep On Skanking',
      artist: 'Bob Marley',
    }),
    'Reggae'
  );
  assert.equal(
    resolveEffectiveTrackGenre({
      topGenre: 'Hard Rock',
      folder: 'Hard Rock / Alice Cooper',
      artist: 'Alice Cooper',
    }),
    'Hard Rock'
  );

  const genres = ['Indie', 'Metal', 'Post punk', 'Reggae', 'Rock', 'Rock esp'];
  const schedule = buildDailyGenreSchedule(genres);

  assert.equal(schedule.length, TOTAL_DAILY_SLOTS);
  assert.equal(schedule[0].slotNumber, 1);
  assert.equal(schedule[0].rangeLabel, '00:00 – 01:00');
  assert.equal(schedule[23].slotNumber, 24);
  assert.equal(schedule[23].rangeLabel, '23:00 – 00:00');

  const counts = new Map();
  for (const slot of schedule) {
    counts.set(slot.genre, (counts.get(slot.genre) || 0) + 1);
  }

  // Reggae estrictamente limitado a 2 franjas en las 24h
  assert.equal(counts.get('Reggae'), 2);

  // Los otros 5 géneros se reparten las 22 franjas restantes de forma uniforme (5, 5, 4, 4, 4)
  const otherCounts = genres
    .filter((g) => g !== 'Reggae')
    .map((g) => counts.get(g) || 0);
  const sumOthers = otherCounts.reduce((acc, n) => acc + n, 0);
  assert.equal(sumOthers, 22);
  assert.ok(Math.max(...otherCounts) - Math.min(...otherCounts) <= 1);

  // Sin franjas adyacentes repetidas (incluyendo el cierre 23:00 -> 00:00)
  for (let h = 0; h < 24; h += 1) {
    const nextH = (h + 1) % 24;
    assert.notEqual(
      schedule[h].genre,
      schedule[nextH].genre,
      `Franja ${h} y ${nextH} no deben repetir género consecutivo`
    );
  }
});

test('broadcastService respeta estrictamente el género de cada franja horaria y expone currentSlot', async (t) => {
  const clipsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schizoid-slots-test-'));
  const ROOT_ID = 'root_slots';
  const AUDIO = Buffer.from('0123456789ABCDEF', 'utf8');

  const items = [
    { id: 'f_metal', name: 'Metal', mimeType: 'application/vnd.google-apps.folder', parents: [ROOT_ID], trashed: false },
    { id: 'f_postpunk', name: 'Post punk', mimeType: 'application/vnd.google-apps.folder', parents: [ROOT_ID], trashed: false },
    { id: 'f_reggae', name: 'Reggae', mimeType: 'application/vnd.google-apps.folder', parents: [ROOT_ID], trashed: false },
    { id: 't_metal_1', name: 'Iron Maiden - Aces High.mp3', mimeType: 'audio/mpeg', size: '5000000', parents: ['f_metal'], trashed: false },
    { id: 't_post_1', name: 'Joy Division - Disorder.mp3', mimeType: 'audio/mpeg', size: '5000000', parents: ['f_postpunk'], trashed: false },
    { id: 't_reggae_1', name: 'Bob Marley - Exodus.mp3', mimeType: 'audio/mpeg', size: '5000000', parents: ['f_reggae'], trashed: false },
  ];

  const mockDrive = {
    files: {
      async list(params) {
        const matchedParents = [...params.q.matchAll(/'([^']+)' in parents/g)].map((m) => m[1]);
        const set = new Set(matchedParents);
        return {
          data: {
            files: items.filter((item) => item.parents.some((p) => set.has(p))),
          },
        };
      },
      async get() {
        return { status: 206, headers: {}, data: Readable.from([AUDIO]) };
      },
    },
  };

  // Reloj simulado en UTC-5 (America/Bogota):
  // 2027-01-02T19:10:00Z === 14:10:00 en America/Bogota (Hora 14 = Franja 15 -> Reggae)
  let fakeNowMs = Date.parse('2027-01-02T19:10:00.000Z');

  const config = {
    googleDriveFolderId: ROOT_ID,
    tracksCacheTtlMs: 60_000,
    metadataCacheTtlMs: 60_000,
    clipsStorageDir: clipsDir,
    broadcastTimezone: 'America/Bogota',
  };

  const driveService = createDriveService(config, { driveClient: mockDrive, now: () => fakeNowMs });
  const clipsService = createClipsService(config);
  const broadcastService = createBroadcastService({
    driveService,
    clipsService,
    now: () => fakeNowMs,
    timeZone: 'America/Bogota',
  });

  t.after(() => {
    broadcastService.stop();
    fs.rmSync(clipsDir, { recursive: true, force: true });
  });

  const stateAt14 = await broadcastService.getNowState();
  assert.equal(stateAt14.currentSlot.hour, 14);
  assert.equal(stateAt14.currentSlot.slotNumber, 15);
  assert.equal(stateAt14.currentSlot.genre, 'Reggae');
  assert.equal(stateAt14.currentItem.genre, 'Reggae');
  assert.equal(stateAt14.dailySchedule.length, 24);
  assert.equal(
    stateAt14.dailySchedule.filter((s) => s.genre === 'Reggae').length,
    2
  );

  // Avanzamos el reloj a las 15:05 America/Bogota (20:05Z) -> Nueva franja (NO Reggae)
  fakeNowMs = Date.parse('2027-01-02T20:05:00.000Z');
  const expectedSnap15 = getSlotSnapshot({
    genres: ['Metal', 'Post punk', 'Reggae'],
    timestampMs: fakeNowMs,
    timeZone: 'America/Bogota',
  });
  assert.notEqual(expectedSnap15.currentSlot.genre, 'Reggae');

  const stateAt15 = await broadcastService.getNowState();
  assert.equal(stateAt15.currentSlot.hour, 15);
  assert.equal(stateAt15.currentSlot.genre, expectedSnap15.currentSlot.genre);
  assert.equal(stateAt15.currentItem.genre, expectedSnap15.currentSlot.genre);
});
