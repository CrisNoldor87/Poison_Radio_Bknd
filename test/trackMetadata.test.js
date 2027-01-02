import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { buildBaselineTrackMetadata, mergeEmbeddedTags } from '../src/utils/trackMetadata.js';
import { parseEmbeddedAudioTags } from '../src/utils/audioTagReader.js';
import { createDriveService } from '../src/services/driveService.js';
import { createClipsService } from '../src/services/clipsService.js';
import { createBroadcastService } from '../src/services/broadcastService.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function makeId3v23(frames) {
  const frameBuffers = frames.map(([id, text]) => {
    const payload = Buffer.concat([Buffer.from([0x03]), Buffer.from(text, 'utf8')]);
    const header = Buffer.alloc(10);
    header.write(id, 0, 4, 'latin1');
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  });
  const body = Buffer.concat(frameBuffers);
  const tagSize = body.length;
  const header = Buffer.from([
    0x49, 0x44, 0x33, // "ID3"
    0x03, 0x00, 0x00, // v2.3.0
    (tagSize >> 21) & 0x7f,
    (tagSize >> 14) & 0x7f,
    (tagSize >> 7) & 0x7f,
    tagSize & 0x7f,
  ]);
  return Buffer.concat([header, body, Buffer.alloc(64)]);
}

function makeFlacWithTags({ sampleRate = 44100, bitDepth = 16, totalSamples = 44100 * 215, comments = [] }) {
  const streamInfo = Buffer.alloc(34);
  const bpsMinus1 = bitDepth - 1;
  const channelsMinus1 = 1; // stereo
  streamInfo[10] = (sampleRate >> 12) & 0xff;
  streamInfo[11] = (sampleRate >> 4) & 0xff;
  streamInfo[12] = ((sampleRate & 0x0f) << 4) | ((channelsMinus1 & 0x07) << 1) | ((bpsMinus1 >> 4) & 0x01);
  streamInfo[13] = ((bpsMinus1 & 0x0f) << 4) | 0;
  streamInfo.writeUInt32BE(totalSamples, 14);

  const b0Header = Buffer.from([0x00, 0x00, 0x00, 34]);

  const vendor = Buffer.from('schizoid-test', 'utf8');
  const vLen = Buffer.alloc(4);
  vLen.writeUInt32LE(vendor.length, 0);
  const cCount = Buffer.alloc(4);
  cCount.writeUInt32LE(comments.length, 0);
  const commentBufs = comments.map((c) => {
    const raw = Buffer.from(c, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32LE(raw.length, 0);
    return Buffer.concat([len, raw]);
  });
  const vorbisPayload = Buffer.concat([vLen, vendor, cCount, ...commentBufs]);
  const b4Header = Buffer.from([
    0x80 | 4, // isLast + VORBIS_COMMENT
    (vorbisPayload.length >> 16) & 0xff,
    (vorbisPayload.length >> 8) & 0xff,
    vorbisPayload.length & 0xff,
  ]);

  return Buffer.concat([Buffer.from('fLaC', 'latin1'), b0Header, streamInfo, b4Header, vorbisPayload]);
}

function makeMp4Atom(type, payload) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  header.write(type, 4, 4, 'latin1');
  return Buffer.concat([header, payload]);
}

function makeMp4TextTag(atomType, text) {
  const dataPayload = Buffer.concat([Buffer.alloc(8), Buffer.from(text, 'utf8')]);
  return makeMp4Atom(atomType, makeMp4Atom('data', dataPayload));
}

test('trackMetadata limpia números de pista, etiquetas de ripeo y extrae artista/álbum/año de carpetas', () => {
  const maiden = buildBaselineTrackMetadata({
    fileName: '08 - Charlotte The Harlot.mp3',
    pathParts: ['Metal', 'Maiden', '[1980] Iron Maiden [1998 Remastered]'],
    mimeType: 'audio/mpeg',
  });
  assert.equal(maiden.title, 'Charlotte The Harlot');
  assert.equal(maiden.artist, 'Maiden');
  assert.equal(maiden.album, 'Iron Maiden (1998 Remastered)');
  assert.equal(maiden.year, 1980);
  assert.equal(maiden.trackNumber, 8);
  assert.equal(maiden.genre, 'Metal');

  const newOrder = buildBaselineTrackMetadata({
    fileName: 'Pista 02 - Bizarre Love Triangle [Flac 16-44].flac',
    pathParts: [
      'Post punk',
      "New Order - Brotherhood (Collector's Edition) (1986 Alternative and indie) [Flac 16-44]",
    ],
    mimeType: 'audio/flac',
  });
  assert.equal(newOrder.title, 'Bizarre Love Triangle');
  assert.equal(newOrder.artist, 'New Order');
  assert.equal(newOrder.album, "Brotherhood (Collector's Edition)");
  assert.equal(newOrder.year, 1986);
  assert.equal(newOrder.trackNumber, 2);
  assert.equal(newOrder.quality, 'FLAC 16-bit / 44.1 kHz');

  const m4a = buildBaselineTrackMetadata({
    fileName: 'Goodvibes Sound - The Institute (Full Album) (128kbit_AAC).m4a',
    pathParts: ['Indie', 'goodvibes institute'],
    mimeType: 'audio/mp4',
  });
  assert.equal(m4a.artist, 'Goodvibes Sound');
  assert.equal(m4a.title, 'The Institute (Full Album)');
  assert.equal(m4a.quality, '128 kbps');

  const generic = buildBaselineTrackMetadata({
    fileName: '01.mp3',
    pathParts: ['Rock esp', 'Luis Alberto Spinetta', 'Artaud (1973)'],
    mimeType: 'audio/mpeg',
  });
  assert.equal(generic.hasGenericName, true);
  assert.equal(generic.artist, 'Luis Alberto Spinetta');
  assert.equal(generic.album, 'Artaud');
  assert.equal(generic.year, 1973);
});

test('audioTagReader extrae metadatos binarios reales ID3v2, FLAC, MP4/M4A e ID3v1', () => {
  // ID3v2.3 incluso si el título dentro del tag trae prefijo "05 - "
  const id3Buf = makeId3v23([
    ['TIT2', '05 - Phantom Of The Opera'],
    ['TPE1', 'Iron Maiden'],
    ['TALB', 'Iron Maiden'],
    ['TYER', '1980'],
    ['TRCK', '5/9'],
    ['TCON', '(9)'],
  ]);
  const id3Tags = parseEmbeddedAudioTags(id3Buf);
  assert.equal(id3Tags.artist, 'Iron Maiden');
  assert.equal(id3Tags.year, 1980);
  assert.equal(id3Tags.trackNumber, 5);
  assert.equal(id3Tags.genre, 'Metal');

  const merged = mergeEmbeddedTags(
    buildBaselineTrackMetadata({ fileName: '01.mp3', pathParts: ['Metal', 'Maiden'], mimeType: 'audio/mpeg' }),
    id3Tags
  );
  assert.equal(merged.title, 'Phantom Of The Opera');
  assert.equal(merged.artist, 'Iron Maiden');
  assert.equal(merged.album, 'Iron Maiden');
  assert.equal(merged.year, 1980);
  assert.equal(merged.trackNumber, 5);
  assert.equal(merged.metadataSource, 'ID3v2.3');

  // FLAC STREAMINFO + VORBIS_COMMENT
  const flacBuf = makeFlacWithTags({
    sampleRate: 44100,
    bitDepth: 16,
    totalSamples: 44100 * 215,
    comments: [
      'TITLE=Paradise',
      'ARTIST=New Order',
      'ALBUM=Brotherhood',
      'DATE=1986-09-29',
      'TRACKNUMBER=01',
    ],
  });
  const flacTags = parseEmbeddedAudioTags(flacBuf);
  assert.equal(flacTags.title, 'Paradise');
  assert.equal(flacTags.artist, 'New Order');
  assert.equal(flacTags.album, 'Brotherhood');
  assert.equal(flacTags.year, 1986);
  assert.equal(flacTags.sampleRate, 44100);
  assert.equal(flacTags.bitDepth, 16);
  assert.equal(flacTags.durationSeconds, 215);

  // MP4/M4A atoms
  const ilst = makeMp4Atom(
    'ilst',
    Buffer.concat([
      makeMp4TextTag('\xa9nam', 'Cementerio Club'),
      makeMp4TextTag('\xa9ART', 'Pescado Rabioso'),
      makeMp4TextTag('\xa9alb', 'Artaud'),
      makeMp4TextTag('\xa9day', '1973'),
    ])
  );
  const meta = makeMp4Atom('meta', Buffer.concat([Buffer.alloc(4), ilst]));
  const mp4Buf = Buffer.concat([
    makeMp4Atom('ftyp', Buffer.from('M4A \0\0\0\0', 'latin1')),
    makeMp4Atom('moov', makeMp4Atom('udta', meta)),
  ]);
  const mp4Tags = parseEmbeddedAudioTags(mp4Buf);
  assert.equal(mp4Tags.title, 'Cementerio Club');
  assert.equal(mp4Tags.artist, 'Pescado Rabioso');
  assert.equal(mp4Tags.album, 'Artaud');
  assert.equal(mp4Tags.year, 1973);

  // ID3v1 tail
  const v1 = Buffer.alloc(128);
  v1.write('TAG', 0, 3, 'latin1');
  v1.write('Jijiji', 3, 30, 'latin1');
  v1.write('Patricio Rey', 33, 30, 'latin1');
  v1.write('Oktubre', 63, 30, 'latin1');
  v1.write('1986', 93, 4, 'latin1');
  v1[125] = 0;
  v1[126] = 7;
  v1[127] = 17; // Rock
  const v1Tags = parseEmbeddedAudioTags(Buffer.alloc(64), v1);
  assert.equal(v1Tags.title, 'Jijiji');
  assert.equal(v1Tags.artist, 'Patricio Rey');
  assert.equal(v1Tags.album, 'Oktubre');
  assert.equal(v1Tags.year, 1986);
  assert.equal(v1Tags.trackNumber, 7);
});

test('broadcastService enriquece un archivo mal nombrado ("Pista 1.mp3") con sus etiquetas reales ID3v2', async (t) => {
  const clipsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schizoid-meta-test-'));
  const FOLDER_ID = 'root_music';
  const id3Audio = makeId3v23([
    ['TIT2', 'War Pigs'],
    ['TPE1', 'Black Sabbath'],
    ['TALB', 'Paranoid'],
    ['TYER', '1970'],
    ['TRCK', '1'],
  ]);

  const mockDrive = {
    files: {
      async list() {
        return {
          data: {
            files: [
              {
                id: 'badly_named_01',
                name: 'Pista 1.mp3',
                mimeType: 'audio/mpeg',
                size: String(id3Audio.length),
                parents: [FOLDER_ID],
                trashed: false,
              },
            ],
          },
        };
      },
      async get(params, options = {}) {
        if (params.alt === 'media') {
          const range = options?.headers?.Range;
          let slice = id3Audio;
          if (range) {
            const m = /^bytes=(\d+)-(\d+)$/.exec(range);
            slice = id3Audio.subarray(Number(m[1]), Number(m[2]) + 1);
          }
          return { status: 206, headers: {}, data: Readable.from([slice]) };
        }
        return { data: { id: 'badly_named_01', parents: [FOLDER_ID], trashed: false } };
      },
    },
  };

  const config = {
    googleDriveFolderId: FOLDER_ID,
    tracksCacheTtlMs: 60_000,
    metadataCacheTtlMs: 60_000,
    clipsStorageDir: clipsDir,
  };

  const driveService = createDriveService(config, { driveClient: mockDrive });
  const clipsService = createClipsService(config);
  const broadcastService = createBroadcastService({ driveService, clipsService });

  t.after(() => {
    broadcastService.stop();
    fs.rmSync(clipsDir, { recursive: true, force: true });
  });

  // Vista pública: solo información editorial de radio online (omite datos técnicos de archivo)
  const publicState = await broadcastService.getNowState();
  assert.equal(publicState.currentItem.title, 'War Pigs');
  assert.equal(publicState.currentItem.artist, 'Black Sabbath');
  assert.equal(publicState.currentItem.album, 'Paranoid');
  assert.equal(publicState.currentItem.year, 1970);
  assert.equal(publicState.currentItem.name, undefined);
  assert.equal(publicState.currentItem.folder, undefined);
  assert.equal(publicState.currentItem.size, undefined);
  assert.equal(publicState.currentItem.trackNumber, undefined);
  assert.equal(publicState.currentItem.metadataSource, undefined);
  assert.equal(publicState.totalTracks, undefined);

  // Vista Admin: incluye toda la ficha técnica e interna
  const adminState = await broadcastService.getNowState({ includeAdminDetails: true });
  assert.equal(adminState.currentItem.title, 'War Pigs');
  assert.equal(adminState.currentItem.trackNumber, 1);
  assert.equal(adminState.currentItem.metadataSource, 'ID3v2.3');
  assert.equal(adminState.currentItem.name, 'Pista 1.mp3');
  assert.equal(adminState.totalTracks, 1);
});
