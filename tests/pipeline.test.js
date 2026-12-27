import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

import {
  isDedicatedEventUrl,
  normalizeUrl,
  getEventAnchor,
  chunkTelegramBlocks,
  chunkHtmlText,
  isValidCalendarDate
} from '../scripts/lib/event-utils.js';
import { cleanInputDir, mergeContentHashes, fetchPage, fetchViaRelay } from '../scripts/fetch-raw.js';
import { findFetchBlockedClubs, shouldRunLocalCatchupHeal } from '../scripts/local-catchup-heal.js';
import { probeFailedFetches } from '../scripts/debug-fetch.js';
import {
  deduplicateEvents,
  sortEventsDeterministically,
  isValidUpcomingEvent,
  resolveClubEventsWithFallback
} from '../scripts/parse-events.js';
import { detectAnomalies } from '../scripts/detect-anomalies.js';
import {
  classifyEventChange,
  diffEventsWithLedger,
  buildSubscriberMessages,
  buildAdminHealthAlert,
  createLedgerEntry,
  formatFetchError,
  runNotifications
} from '../scripts/send-notifications.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'mount-athens-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('event-utils: isDedicatedEventUrl distinguishes dedicated URLs from fragment and index URLs', () => {
  assert.equal(isDedicatedEventUrl('https://eposfilis.gr/event/10-1-2027-notios-ymittos/'), true);
  assert.equal(isDedicatedEventUrl('https://eosh.gr/expeditions/hymettus-ilioupoli'), true);
  assert.equal(isDedicatedEventUrl('https://eosacharnon.xmiddleware.com/el/booking/abc123'), true);
  assert.equal(isDedicatedEventUrl('https://www.foni.org.gr/06-dekemvriou-2026-kamari/'), true);
  assert.equal(isDedicatedEventUrl('https://aos.gr/29-noemvriou-2026-dryodasos/'), true);

  // Fragment & generic club index URLs must be false
  assert.equal(isDedicatedEventUrl('https://fop.gr/#:~:text=%CE%93%CE%9A%CE%99%CE%A9%CE%9D%CE%91'), false);
  assert.equal(isDedicatedEventUrl('https://www.eosathinon.gr/anavaseis/programma/#12-26:~:text=TEST'), false);
  assert.equal(isDedicatedEventUrl('https://poa.gr/index.php/programma/#:~:text=TEST'), false);
  assert.equal(isDedicatedEventUrl('https://aos.gr/trechouses-kai-eperchomenes-anavaseis-kai-ekdiloseis/'), false);
  assert.equal(isDedicatedEventUrl('https://aos.gr/programma-exormiseon-ianouarios-2026-septemvrios-2026/'), false);
  assert.equal(isDedicatedEventUrl('https://fop.gr/'), false);
  assert.equal(isDedicatedEventUrl(''), false);
});

test('event-utils: getEventAnchor matches Astro frontend SHA-256 format', () => {
  const anchor = getEventAnchor({
    club: 'ΕΠΟΣ Φυλής',
    startDate: '2027-01-10',
    title: 'Νότιος Υμηττός : Τρύπια Σπηλιά – Διάσελο Σταυρού – Ρέμα Πρινάρι – βάραθρο Θρακιάς Σταυρού'
  });
  assert.equal(anchor, 'ev-2027-01-10-9f1d1eaa');
});

test('event-utils: chunkTelegramBlocks & chunkHtmlText stay strictly under 3900 chars for 60+ events', () => {
  const blocks = Array.from({ length: 65 }, (_, i) =>
    `• <b>${(i % 28) + 1}/1/2027</b>: <a href="https://kostis-kounadis.github.io/Mount-Athens/#ev-2027-01-01-12345678">Εξόρμηση σε κορυφή ${i + 1} με αρκετά μεγάλη περιγραφή διαδρομής και λεπτομέρειες</a> (Β.Δ. 2+)`
  );
  const chunks = chunkTelegramBlocks('<b>Ενημερώσεις εξορμήσεων:</b>', blocks, 'Footer', 3900);
  assert.ok(chunks.length >= 3, `Expected >=3 chunks, got ${chunks.length}`);
  for (const ch of chunks) {
    assert.ok(ch.length <= 3900, `Chunk exceeded 3900 chars: ${ch.length}`);
  }
  assert.ok(chunks[chunks.length - 1].includes('Footer'));

  const longAdmin = Array.from({ length: 80 }, (_, i) => `• <b>Club ${i}</b>: Detailed error message number ${i} with description text`).join('\n');
  const adminChunks = chunkHtmlText(longAdmin, 3900);
  assert.ok(adminChunks.length >= 2);
  for (const ch of adminChunks) {
    assert.ok(ch.length <= 3900);
  }
});

test('fetch-raw: cleanInputDir removes stale files and mergeContentHashes preserves failed URL hashes', () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, 'stale_old.html'), 'old html');
    fs.writeFileSync(path.join(dir, 'stale_old.txt'), 'old txt');
    fs.writeFileSync(path.join(dir, 'fetch-status.json'), '{}');
    fs.writeFileSync(path.join(dir, 'keep-note.md'), 'keep');

    const removed = cleanInputDir(dir);
    assert.equal(removed, 3);
    assert.equal(fs.existsSync(path.join(dir, 'stale_old.html')), false);
    assert.equal(fs.existsSync(path.join(dir, 'stale_old.txt')), false);
    assert.equal(fs.existsSync(path.join(dir, 'keep-note.md')), true);

    const prevHashes = {
      'https://poa.gr/index.php/programma/': 'hash-poa-old',
      'https://eposfilis.gr/wp-json/tribe/events/v1/events?per_page=50': 'hash-epos-p1-old',
      'https://eposfilis.gr/wp-json/tribe/events/v1/events?per_page=50&page=2': 'hash-epos-p2-old',
      'https://fop.gr/': 'hash-fop-old'
    };
    const newHashes = {
      'https://fop.gr/': 'hash-fop-new'
    };
    const fetchLogs = {
      'https://poa.gr/index.php/programma/': { success: false, code: 403 },
      'https://eposfilis.gr/wp-json/tribe/events/v1/events?per_page=50': { success: false, code: 403 },
      'https://fop.gr/': { success: true, code: 200 }
    };

    const merged = mergeContentHashes(prevHashes, newHashes, fetchLogs);
    assert.equal(merged['https://poa.gr/index.php/programma/'], 'hash-poa-old');
    assert.equal(merged['https://eposfilis.gr/wp-json/tribe/events/v1/events?per_page=50'], 'hash-epos-p1-old');
    assert.equal(merged['https://eposfilis.gr/wp-json/tribe/events/v1/events?per_page=50&page=2'], 'hash-epos-p2-old');
    assert.equal(merged['https://fop.gr/'], 'hash-fop-new');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('debug-fetch: probes dynamically ONLY failed URLs and skips probing when all succeeded', async () => {
  const dir = makeTempDir();
  try {
    const outFile = path.join(dir, 'debug-output.txt');

    // Case 1: all succeeded -> 0 fetch calls
    fs.writeFileSync(path.join(dir, 'fetch-status.json'), JSON.stringify({
      'https://fop.gr/': { success: true, code: 200, status: 'OK', slug: 'fop_gr' }
    }));
    let calls = 0;
    const res1 = await probeFailedFetches({
      inputDir: dir,
      outputFile: outFile,
      fetchImpl: async () => { calls++; throw new Error('Should not be called'); }
    });
    assert.equal(res1.probedCount, 0);
    assert.equal(calls, 0);
    assert.ok(fs.readFileSync(outFile, 'utf-8').includes('All fetched URLs succeeded'));

    // Case 2: 1 failed URL -> probes exactly that URL
    fs.writeFileSync(path.join(dir, 'fetch-status.json'), JSON.stringify({
      'https://fop.gr/': { success: true, code: 200, status: 'OK', slug: 'fop_gr' },
      'https://poa.gr/index.php/programma/': { success: false, code: 403, status: 'Cloudflare', slug: 'poa_gr' }
    }));
    const probedUrls = [];
    const res2 = await probeFailedFetches({
      inputDir: dir,
      outputFile: outFile,
      fetchImpl: async (url) => {
        probedUrls.push(url);
        return {
          status: 403,
          statusText: 'Forbidden',
          headers: new Map([['server', 'cloudflare'], ['cf-ray', '12345']]),
          text: async () => '<html>Just a moment...</html>'
        };
      }
    });
    assert.equal(res2.probedCount, 1);
    assert.deepEqual(probedUrls, ['https://poa.gr/index.php/programma/']);
    const debugText = fs.readFileSync(outFile, 'utf-8');
    assert.ok(debugText.includes('poa.gr/index.php/programma/'));
    assert.ok(debugText.includes('cf-ray: 12345'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parse-events: deduplicateEvents removes cross-date duplicate on same dedicated URL without touching distinct fragment URLs', () => {
  const input = [
    {
      startDate: '2026-12-12',
      endDate: '2026-12-13',
      displayDate: '12-13/12',
      title: 'Αχαϊα: Χελμός, «Χτένια» Ψηλή Κορφή',
      club: 'ΕΠΟΣ Φυλής',
      url: 'https://eposfilis.gr/event/11-13-12-chelmos/',
      difficulty: '3, 4'
    },
    {
      startDate: '2026-12-11',
      endDate: '2026-12-13',
      displayDate: '11-13/12',
      title: 'Αχαϊα: Χελμός, «Χτένια» παλιά ημερομηνία',
      club: 'ΕΠΟΣ Φυλής',
      url: 'https://eposfilis.gr/event/11-13-12-chelmos',
      difficulty: '4'
    },
    // Two distinct EOS Athinon events on different dates using #MM-YY:~:text= must NOT collide
    {
      startDate: '2026-12-06',
      endDate: '2026-12-06',
      displayDate: '6/12',
      title: 'ΟΙΤΗ – Πυρά Ηρακλέους',
      club: 'ΕΟΣ Αθηνών',
      url: 'https://www.eosathinon.gr/anavaseis/programma/#12-26:~:text=OITH',
      difficulty: '1-2'
    },
    {
      startDate: '2026-12-13',
      endDate: '2026-12-13',
      displayDate: '13/12',
      title: 'ΣΤΕΜΝΙΤΣΑ – ΚΛΙΝΙΤΣΑ',
      club: 'ΕΟΣ Αθηνών',
      url: 'https://www.eosathinon.gr/anavaseis/programma/#12-26:~:text=STEMNITSA',
      difficulty: '2'
    }
  ];

  const deduped = deduplicateEvents(input);
  assert.equal(deduped.length, 3);
  const chelmos = deduped.find(e => e.club === 'ΕΠΟΣ Φυλής');
  assert.equal(chelmos.startDate, '2026-12-12');
  assert.equal(chelmos.difficulty, '3, 4');

  // Deterministic tie-break sort
  const tieA = [
    { startDate: '2027-01-31', endDate: '2027-01-31', club: 'ΕΟΣ Αχαρνών', title: 'Παρνασσός', url: 'https://a/1' },
    { startDate: '2027-01-31', endDate: '2027-01-31', club: 'ΕΟΣ Αχαρνών', title: 'Διάσχιση', url: 'https://a/2' }
  ];
  const tieB = [...tieA].reverse();
  assert.deepEqual(sortEventsDeterministically(tieA), sortEventsDeterministically(tieB));
});

test('detect-anomalies: escalates fetch fallback only on 2nd consecutive run, is idempotent on same status timestamp, and escalates HTTP 200 parser errors immediately', () => {
  const dir = makeTempDir();
  try {
    const paths = {
      eventsFile: path.join(dir, 'events.json'),
      baselineFile: path.join(dir, 'health-baseline.json'),
      statusFile: path.join(dir, 'status.json'),
      clubHealthFile: path.join(dir, 'club-health.json'),
      linkConfigFile: path.join(dir, 'link-config.json'),
      linksMdFile: path.join(dir, 'LINKS.md'),
      currentHashesFile: path.join(dir, 'content-hashes.json'),
      oldHashesFile: path.join(dir, 'content-hashes-old.json'),
      reportFile: path.join(dir, 'anomaly_report.md')
    };

    const poaEvents = [
      { startDate: '2027-01-10', endDate: '2027-01-10', displayDate: '10/1', title: 'Πάρνηθα', club: 'ΠΟΑ', url: 'https://poa.gr/index.php/programma/#:~:text=1', difficulty: '1' },
      { startDate: '2027-01-17', endDate: '2027-01-17', displayDate: '17/1', title: 'Υμηττός', club: 'ΠΟΑ', url: 'https://poa.gr/index.php/programma/#:~:text=2', difficulty: '1' },
      { startDate: '2027-01-24', endDate: '2027-01-24', displayDate: '24/1', title: 'Πεντέλη', club: 'ΠΟΑ', url: 'https://poa.gr/index.php/programma/#:~:text=3', difficulty: '2' }
    ];
    const fopEvents = [
      { startDate: '2027-01-10', endDate: '2027-01-10', displayDate: '10/1', title: 'Γκιώνα', club: 'ΦΟΠ', url: 'https://fop.gr/#:~:text=1', difficulty: '3' },
      { startDate: '2027-01-17', endDate: '2027-01-17', displayDate: '17/1', title: 'Βαρδούσια', club: 'ΦΟΠ', url: 'https://fop.gr/#:~:text=2', difficulty: '2' }
    ];

    fs.writeFileSync(paths.linkConfigFile, JSON.stringify({
      'ΠΟΑ': ['https://poa.gr/index.php/programma/'],
      'ΦΟΠ': ['https://fop.gr/']
    }));
    fs.writeFileSync(paths.baselineFile, JSON.stringify({ 'ΠΟΑ': poaEvents, 'ΦΟΠ': fopEvents }));
    fs.writeFileSync(paths.eventsFile, JSON.stringify([...poaEvents, ...fopEvents]));
    fs.writeFileSync(paths.currentHashesFile, '{}');
    fs.writeFileSync(paths.oldHashesFile, '{}');

    // Run 1: ΠΟΑ gets Cloudflare 403 fallback -> transient_fallback, NO anomaly_report.md
    fs.writeFileSync(paths.statusFile, JSON.stringify({
      lastUpdated: '2026-11-27T11:17:00.000Z',
      logs: [
        { club: 'ΠΟΑ', status: 'warning', details: 'Error: 0 parsed - preserved 3 healthy events', parsedCount: 0, preservedCount: 3, fallback: 'full', fetchFailed: true, fetchErrorSummary: 'HTTP 403 (Cloudflare / anti-bot)' },
        { club: 'ΦΟΠ', status: 'success', details: 'Parsed 2 events', parsedCount: 2, preservedCount: 0, fallback: 'none', fetchFailed: false }
      ]
    }));

    const r1 = detectAnomalies({ paths, todayStr: '2026-11-27', nowIso: '2026-11-27T11:17:05.000Z' });
    assert.equal(r1.hasCriticalAnomalies, false);
    assert.equal(fs.existsSync(paths.reportFile), false);
    assert.equal(r1.clubHealth.clubs['ΠΟΑ'].status, 'transient_fallback');
    assert.equal(r1.clubHealth.clubs['ΠΟΑ'].consecutiveFetchFallbacks, 1);

    // Re-run on SAME status timestamp (like `npm run test:anomalies`) -> must NOT double-increment!
    const r1Repeat = detectAnomalies({ paths, todayStr: '2026-11-27', nowIso: '2026-11-27T11:18:00.000Z' });
    assert.equal(r1Repeat.hasCriticalAnomalies, false);
    assert.equal(r1Repeat.clubHealth.clubs['ΠΟΑ'].consecutiveFetchFallbacks, 1);
    assert.equal(fs.existsSync(paths.reportFile), false);

    // Run 2 (new timestamp): ΠΟΑ STILL blocked -> escalates to critical_fallback and writes anomaly_report.md!
    fs.writeFileSync(paths.statusFile, JSON.stringify({
      lastUpdated: '2026-11-27T21:23:00.000Z',
      logs: [
        { club: 'ΠΟΑ', status: 'warning', details: 'Error: 0 parsed - preserved 3 healthy events', parsedCount: 0, preservedCount: 3, fallback: 'full', fetchFailed: true, fetchErrorSummary: 'HTTP 403 (Cloudflare / anti-bot)' },
        { club: 'ΦΟΠ', status: 'success', details: 'Parsed 2 events', parsedCount: 2, preservedCount: 0, fallback: 'none', fetchFailed: false }
      ]
    }));

    const r2 = detectAnomalies({ paths, todayStr: '2026-11-27', nowIso: '2026-11-27T21:23:05.000Z' });
    assert.equal(r2.hasCriticalAnomalies, true);
    assert.equal(r2.clubHealth.clubs['ΠΟΑ'].status, 'critical_fallback');
    assert.equal(r2.clubHealth.clubs['ΠΟΑ'].consecutiveFetchFallbacks, 2);
    assert.equal(fs.existsSync(paths.reportFile), true);
    assert.ok(fs.readFileSync(paths.reportFile, 'utf-8').includes('Mount Athens Self-Heal'));

    // Run 3: ΠΟΑ recovers -> counters reset to 0 and anomaly_report.md is removed!
    fs.writeFileSync(paths.statusFile, JSON.stringify({
      lastUpdated: '2026-11-28T11:17:00.000Z',
      logs: [
        { club: 'ΠΟΑ', status: 'success', details: 'Parsed 3 events', parsedCount: 3, preservedCount: 0, fallback: 'none', fetchFailed: false },
        { club: 'ΦΟΠ', status: 'success', details: 'Parsed 2 events', parsedCount: 2, preservedCount: 0, fallback: 'none', fetchFailed: false }
      ]
    }));

    const r3 = detectAnomalies({ paths, todayStr: '2026-11-28', nowIso: '2026-11-28T11:17:05.000Z' });
    assert.equal(r3.hasCriticalAnomalies, false);
    assert.equal(r3.clubHealth.clubs['ΠΟΑ'].status, 'healthy');
    assert.equal(r3.clubHealth.clubs['ΠΟΑ'].consecutiveFetchFallbacks, 0);
    assert.equal(r3.clubHealth.degradedClubs.length, 0);
    assert.equal(fs.existsSync(paths.reportFile), false);

    // Run 4: HTTP 200 succeeded for ΦΟΠ, yet parser returned 0 events (fetchFailed: false) -> IMMEDIATE Critical Anomaly!
    fs.writeFileSync(paths.statusFile, JSON.stringify({
      lastUpdated: '2026-11-28T21:23:00.000Z',
      logs: [
        { club: 'ΠΟΑ', status: 'success', details: 'Parsed 3 events', parsedCount: 3, preservedCount: 0, fallback: 'none', fetchFailed: false },
        { club: 'ΦΟΠ', status: 'warning', details: 'Error: 0 parsed (0 events parsed on HTTP 200) - preserved 2 healthy events', parsedCount: 0, preservedCount: 2, fallback: 'full', fetchFailed: false }
      ]
    }));

    const r4 = detectAnomalies({ paths, todayStr: '2026-11-28', nowIso: '2026-11-28T21:23:05.000Z' });
    assert.equal(r4.hasCriticalAnomalies, true);
    assert.equal(r4.clubHealth.clubs['ΦΟΠ'].status, 'parser_error');
    assert.equal(fs.existsSync(paths.reportFile), true);

    // Run 5: HTTP 200 drop of -2 events on ΠΟΑ (3 -> 1) -> IMMEDIATE event_drop Critical Anomaly; --accept-baseline clears it
    fs.writeFileSync(paths.eventsFile, JSON.stringify([poaEvents[0], ...fopEvents]));
    fs.writeFileSync(paths.statusFile, JSON.stringify({
      lastUpdated: '2026-11-29T11:17:00.000Z',
      logs: [
        { club: 'ΠΟΑ', status: 'success', details: 'Parsed 1 events', parsedCount: 1, preservedCount: 0, fallback: 'none', fetchFailed: false },
        { club: 'ΦΟΠ', status: 'success', details: 'Parsed 2 events', parsedCount: 2, preservedCount: 0, fallback: 'none', fetchFailed: false }
      ]
    }));

    const r5 = detectAnomalies({ paths, todayStr: '2026-11-29', nowIso: '2026-11-29T11:17:05.000Z' });
    assert.equal(r5.hasCriticalAnomalies, true);
    assert.equal(r5.clubHealth.clubs['ΠΟΑ'].status, 'event_drop');

    const r5Accept = detectAnomalies({ paths, todayStr: '2026-11-29', nowIso: '2026-11-29T11:20:00.000Z', acceptBaseline: true });
    assert.equal(r5Accept.hasCriticalAnomalies, false);
    assert.equal(r5Accept.clubHealth.clubs['ΠΟΑ'].status, 'healthy');
    assert.equal(fs.existsSync(paths.reportFile), false);

    // --test-alert writes report without corrupting club-health.json
    const healthBeforeTest = fs.readFileSync(paths.clubHealthFile, 'utf-8');
    const rTest = detectAnomalies({ paths, todayStr: '2026-11-29', testAlert: true });
    assert.equal(rTest.hasCriticalAnomalies, true);
    assert.equal(fs.existsSync(paths.reportFile), true);
    assert.equal(fs.readFileSync(paths.clubHealthFile, 'utf-8'), healthBeforeTest);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('send-notifications: notifies healthy club added & changed events during another club fallback, handles same-date replacement, cancellations, noise suppression, and recovery', () => {
  const todayStr = '2026-11-27';
  const nowIso = '2026-11-27T12:00:00.000Z';

  const initialLedger = {
    version: 1,
    updatedAt: '2026-11-26T03:00:00.000Z',
    events: [
      // EPOS Filis: Chelmos (will reschedule + change difficulty + route)
      createLedgerEntry({
        startDate: '2026-12-11',
        endDate: '2026-12-13',
        displayDate: '11-13/12',
        title: 'Αχαϊα: Α) Χελμός, «Χτένια» Ψηλή Κορφή Β) Πεζοπορίες: Λίμνη Δόξας',
        club: 'ΕΠΟΣ Φυλής',
        url: 'https://eposfilis.gr/event/11-13-12-chelmos/',
        difficulty: '1, 1+, 3, 4'
      }, '2026-11-20T00:00:00.000Z'),
      // EPOS Filis: Ortari (will expand route + change difficulty 2 -> 1, 2)
      createLedgerEntry({
        startDate: '2027-01-24',
        endDate: '2027-01-24',
        displayDate: '24/1',
        title: 'Εύβοια: κορυφή Ορτάρι (869 μ.), Κύμη',
        club: 'ΕΠΟΣ Φυλής',
        url: 'https://eposfilis.gr/event/24-1-27-ortari/',
        difficulty: '2'
      }, '2026-11-20T00:00:00.000Z'),
      // EOS Ilioupolis: will be cancelled (future event startDate > todayStr)
      createLedgerEntry({
        startDate: '2026-11-29',
        endDate: '2026-11-29',
        displayDate: '29/11',
        title: 'Βόρειος Ταύγετος (Καστόρι-Φαράγγι Μύλων)',
        club: 'ΕΟΣ Ηλιούπολης',
        url: 'https://eosh.gr/expeditions/voreios-taygetos',
        difficulty: '2'
      }, '2026-11-20T00:00:00.000Z'),
      // EOS Ilioupolis: already started/today -> should silently expire, NOT cancel
      createLedgerEntry({
        startDate: '2026-11-27',
        endDate: '2026-11-28',
        displayDate: '27-28/11',
        title: 'Παναιτωλικό Όρος (εν εξελίξει)',
        club: 'ΕΟΣ Ηλιούπολης',
        url: 'https://eosh.gr/expeditions/panaitoliko',
        difficulty: '2'
      }, '2026-11-20T00:00:00.000Z'),
      // EOS Ilioupolis: URL slug tweak only -> SILENT
      createLedgerEntry({
        startDate: '2027-06-19',
        endDate: '2027-06-21',
        displayDate: '19-21/6',
        title: 'Γράμμος (Τριήμερο Αγ. Πνεύματος)',
        club: 'ΕΟΣ Ηλιούπολης',
        url: 'https://eosh.gr/expeditions/gramms-old-slug',
        difficulty: '2+'
      }, '2026-11-20T00:00:00.000Z'),
      // EOS Ilioupolis: minor typo tweak -> SILENT
      createLedgerEntry({
        startDate: '2027-03-21',
        endDate: '2027-03-21',
        displayDate: '21/3',
        title: 'Μαραθώνας (πύργος Οινόης-Οινόη)',
        club: 'ΕΟΣ Ηλιούπολης',
        url: 'https://eosh.gr/expeditions/marathon-oinoe',
        difficulty: '1'
      }, '2026-11-20T00:00:00.000Z'),
      // AOS: blank -> filled difficulty + fallback URL -> dedicated URL -> SILENT
      createLedgerEntry({
        startDate: '2026-12-26',
        endDate: '2026-12-26',
        displayDate: '26 Δεκε',
        title: 'Πάρνηθα – Κόψη Φλαμπουρίου',
        club: 'ΑΟΣ',
        url: 'https://aos.gr/trechouses-kai-eperchomenes-anavaseis-kai-ekdiloseis/#:~:text=Parnitha',
        difficulty: ''
      }, '2026-11-20T00:00:00.000Z'),
      // FOP: Same-date replacement (Parnitha cancelled, Olympus added on SAME date!)
      createLedgerEntry({
        startDate: '2027-02-14',
        endDate: '2027-02-14',
        displayDate: '14/2',
        title: 'ΠΑΡΝΗΘΑ - ΚΑΤΑΦΥΓΙΟ ΜΠΑΦΙ',
        club: 'ΦΟΠ',
        url: 'https://fop.gr/#:~:text=PARNITHA',
        difficulty: '1'
      }, '2026-11-20T00:00:00.000Z'),
      // FOP: Rescheduled WITHOUT dedicated URL (moves 1 week later with same title)
      createLedgerEntry({
        startDate: '2027-03-07',
        endDate: '2027-03-07',
        displayDate: '7/3',
        title: 'Νότια Πίνδος: ΛΟΥΠΑΤΑ & ΑΥΓΟ',
        club: 'ΦΟΠ',
        url: 'https://fop.gr/#:~:text=LOUPATA',
        difficulty: '3'
      }, '2026-11-20T00:00:00.000Z'),
      // POA: currently in Cloudflare fallback -> must stay frozen (NO cancellations!)
      createLedgerEntry({
        startDate: '2027-01-17',
        endDate: '2027-01-17',
        displayDate: '17/1',
        title: 'Μαίναλο Βυτίνα',
        club: 'ΠΟΑ',
        url: 'https://poa.gr/index.php/programma/#:~:text=Mainalo',
        difficulty: '1'
      }, '2026-11-20T00:00:00.000Z')
    ]
  };

  const currentEvents = [
    // EPOS Filis: Chelmos changed
    {
      startDate: '2026-12-12',
      endDate: '2026-12-13',
      displayDate: '12-13/12',
      title: 'Αχαϊα: Χελμός, «Χτένια» Ψηλή Κορφή (Λίμνη Δόξας – Καλάβρυτα)',
      club: 'ΕΠΟΣ Φυλής',
      url: 'https://eposfilis.gr/event/11-13-12-chelmos/',
      difficulty: '3, 4'
    },
    // EPOS Filis: Notios Ymittos ADDED
    {
      startDate: '2027-01-10',
      endDate: '2027-01-10',
      displayDate: '10/1',
      title: 'Νότιος Υμηττός : Τρύπια Σπηλιά – Διάσελο Σταυρού',
      club: 'ΕΠΟΣ Φυλής',
      url: 'https://eposfilis.gr/event/10-1-2027-ymittos/',
      difficulty: '1+'
    },
    // EPOS Filis: Ortari changed
    {
      startDate: '2027-01-24',
      endDate: '2027-01-24',
      displayDate: '24/1',
      title: 'Εύβοια: Α) κορυφή Ορτάρι (869 μ.), Β) Κοτυλαία όρη (1.005μ.), διάσχιση, Κύμη.',
      club: 'ΕΠΟΣ Φυλής',
      url: 'https://eposfilis.gr/event/24-1-27-ortari/',
      difficulty: '1, 2'
    },
    // EOS Ilioupolis: Grammos slug changed only -> SILENT
    {
      startDate: '2027-06-19',
      endDate: '2027-06-21',
      displayDate: '19-21/6',
      title: 'Γράμμος (Τριήμερο Αγ. Πνεύματος)',
      club: 'ΕΟΣ Ηλιούπολης',
      url: 'https://eosh.gr/expeditions/grammos-new-slug',
      difficulty: '2+'
    },
    // EOS Ilioupolis: Marathon minor typo tweak -> SILENT
    {
      startDate: '2027-03-21',
      endDate: '2027-03-21',
      displayDate: '21/3',
      title: 'Μαραθώνας (Φαράγγι Οινόης-Πυργος Οινόης)',
      club: 'ΕΟΣ Ηλιούπολης',
      url: 'https://eosh.gr/expeditions/marathon-oinoe',
      difficulty: '1'
    },
    // AOS: difficulty enriched + dedicated URL -> SILENT
    {
      startDate: '2026-12-26',
      endDate: '2026-12-26',
      displayDate: '26 Δεκε',
      title: 'Πάρνηθα – Κόψη Φλαμπουρίου',
      club: 'ΑΟΣ',
      url: 'https://aos.gr/26-12-parnitha-kopsi-flabouriou/',
      difficulty: '2'
    },
    // FOP: Same-date replacement (Olympus replaces Parnitha on 2027-02-14)
    {
      startDate: '2027-02-14',
      endDate: '2027-02-14',
      displayDate: '14/2',
      title: 'ΟΛΥΜΠΟΣ - ΠΕΤΡΟΣΤΡΟΥΓΚΑ',
      club: 'ΦΟΠ',
      url: 'https://fop.gr/#:~:text=OLYMPOS',
      difficulty: '3'
    },
    // FOP: Loupata moved 1 week later (2027-03-07 -> 2027-03-14)
    {
      startDate: '2027-03-14',
      endDate: '2027-03-14',
      displayDate: '14/3',
      title: 'Νότια Πίνδος: ΛΟΥΠΑΤΑ & ΑΥΓΟ',
      club: 'ΦΟΠ',
      url: 'https://fop.gr/#:~:text=LOUPATA',
      difficulty: '3'
    }
    // Note: POA events intentionally empty here while POA is in fallback to verify POA ledger stays untouched
  ];

  const statusData = {
    lastUpdated: nowIso,
    logs: [
      { club: 'ΕΠΟΣ Φυλής', status: 'success', details: 'Parsed 3 events' },
      { club: 'ΕΟΣ Ηλιούπολης', status: 'success', details: 'Parsed 2 events' },
      { club: 'ΑΟΣ', status: 'success', details: 'Parsed 1 events' },
      { club: 'ΦΟΠ', status: 'success', details: 'Parsed 2 events' },
      { club: 'ΠΟΑ', status: 'warning', details: 'Error: 0 parsed - preserved 1 healthy events' }
    ]
  };

  const diff1 = diffEventsWithLedger({ currentEvents, ledger: initialLedger, statusData, todayStr, nowIso });

  // Added: Ymittos (EPOS Filis) + Olympos (FOP same-date replacement!)
  assert.deepEqual(diff1.addedEvents.map(e => e.title), [
    'Νότιος Υμηττός : Τρύπια Σπηλιά – Διάσελο Σταυρού',
    'ΟΛΥΜΠΟΣ - ΠΕΤΡΟΣΤΡΟΥΓΚΑ'
  ]);

  // Changed: Chelmos + Ortari (EPOS Filis) + Loupata (FOP rescheduled without dedicated URL)
  assert.equal(diff1.changedEvents.length, 3);
  assert.equal(diff1.changedEvents[0].changes.dateChanged, true);
  assert.equal(diff1.changedEvents[0].changes.difficultyChanged, true);
  assert.equal(diff1.changedEvents[1].changes.difficultyChanged, true);
  assert.equal(diff1.changedEvents[2].changes.dateChanged, true);
  assert.equal(diff1.changedEvents[2].current.club, 'ΦΟΠ');

  // Cancelled: Taygetos (Ilioupolis) + Parnitha (FOP same-date replacement!).
  // Must NOT include Panaitoliko (startDate === todayStr) or Mainalo (POA in fallback)!
  assert.deepEqual(diff1.cancelledEvents.map(e => e.title), [
    'Βόρειος Ταύγετος (Καστόρι-Φαράγγι Μύλων)',
    'ΠΑΡΝΗΘΑ - ΚΑΤΑΦΥΓΙΟ ΜΠΑΦΙ'
  ]);

  // Idempotency: re-running with nextLedger produces ZERO alerts
  const diff2 = diffEventsWithLedger({ currentEvents, ledger: diff1.nextLedger, statusData, todayStr, nowIso });
  assert.equal(diff2.addedEvents.length, 0);
  assert.equal(diff2.changedEvents.length, 0);
  assert.equal(diff2.cancelledEvents.length, 0);

  // Recovery: POA comes back healthy with 1 brand new event (plus existing Mainalo) -> detected!
  const recoveredEvents = [
    ...currentEvents,
    { startDate: '2027-01-17', endDate: '2027-01-17', displayDate: '17/1', title: 'Μαίναλο Βυτίνα', club: 'ΠΟΑ', url: 'https://poa.gr/index.php/programma/#:~:text=Mainalo', difficulty: '1' },
    { startDate: '2027-02-21', endDate: '2027-02-21', displayDate: '21/2', title: 'Δίρφυς – Καταφύγιο', club: 'ΠΟΑ', url: 'https://poa.gr/index.php/programma/#:~:text=Dirfys', difficulty: '2' }
  ];
  const recoveredStatus = {
    lastUpdated: '2026-11-27T21:23:00.000Z',
    logs: statusData.logs.map(l => l.club === 'ΠΟΑ' ? { club: 'ΠΟΑ', status: 'success', details: 'Parsed 2 events' } : l)
  };
  const diff3 = diffEventsWithLedger({
    currentEvents: recoveredEvents,
    ledger: diff1.nextLedger,
    statusData: recoveredStatus,
    todayStr,
    nowIso: '2026-11-27T21:23:00.000Z'
  });
  assert.deepEqual(diff3.addedEvents.map(e => e.title), ['Δίρφυς – Καταφύγιο']);
  assert.equal(diff3.changedEvents.length, 0);
  assert.equal(diff3.cancelledEvents.length, 0);
});

test('send-notifications: mass-cancellation guard protects subscribers from parser wipeouts and reactivates un-cancelled events', () => {
  const todayStr = '2026-11-27';
  const nowIso = '2026-11-27T12:00:00.000Z';

  const ledger = {
    version: 1,
    updatedAt: nowIso,
    events: [1, 2, 3, 4].map(n => createLedgerEntry({
      startDate: `2027-02-0${n}`,
      endDate: `2027-02-0${n}`,
      displayDate: `${n}/2`,
      title: `Εξόρμηση ${n}`,
      club: 'ΦΟΠ',
      url: `https://fop.gr/#:~:text=${n}`,
      difficulty: '1'
    }, nowIso))
  };

  // 3 of 4 (75%) vanish -> mass cancellation guard suppresses broadcast and flags admin!
  const diff = diffEventsWithLedger({
    currentEvents: [{
      startDate: '2027-02-01',
      endDate: '2027-02-01',
      displayDate: '1/2',
      title: 'Εξόρμηση 1',
      club: 'ΦΟΠ',
      url: 'https://fop.gr/#:~:text=1',
      difficulty: '1'
    }],
    ledger,
    statusData: { lastUpdated: nowIso, logs: [{ club: 'ΦΟΠ', status: 'success', details: 'Parsed 1 events' }] },
    todayStr,
    nowIso
  });

  assert.equal(diff.cancelledEvents.length, 0);
  assert.equal(diff.suppressedMassCancellations.length, 1);
  assert.equal(diff.suppressedMassCancellations[0].count, 3);

  // Reactivating a previously cancelled event notifies as ADDED
  const ledgerWithCancelled = {
    version: 1,
    updatedAt: nowIso,
    events: [
      createLedgerEntry({
        startDate: '2027-02-10',
        endDate: '2027-02-10',
        displayDate: '10/2',
        title: 'Κιθαιρώνας',
        club: 'ΕΠΟΣ Φυλής',
        url: 'https://eposfilis.gr/event/kithaironas/',
        difficulty: '1'
      }, nowIso, 'cancelled')
    ]
  };
  const reactivated = diffEventsWithLedger({
    currentEvents: [{
      startDate: '2027-02-10',
      endDate: '2027-02-10',
      displayDate: '10/2',
      title: 'Κιθαιρώνας',
      club: 'ΕΠΟΣ Φυλής',
      url: 'https://eposfilis.gr/event/kithaironas/',
      difficulty: '1'
    }],
    ledger: ledgerWithCancelled,
    statusData: { lastUpdated: nowIso, logs: [{ club: 'ΕΠΟΣ Φυλής', status: 'success', details: 'Parsed 1 events' }] },
    todayStr,
    nowIso
  });
  assert.equal(reactivated.addedEvents.length, 1);
  assert.equal(reactivated.nextLedger.events.filter(e => e.status === 'active').length, 1);
  assert.equal(reactivated.nextLedger.events.filter(e => e.status === 'cancelled').length, 0);
});

test('send-notifications: subscriber messages & plain-language admin alerts contain valid HTML without raw Markdown', () => {
  const prev = {
    startDate: '2026-12-11',
    endDate: '2026-12-13',
    displayDate: '11-13/12',
    title: 'Χελμός <Α & Β>',
    club: 'ΕΠΟΣ Φυλής',
    url: 'https://eposfilis.gr/event/chelmos/',
    difficulty: '1, 4'
  };
  const curr = { ...prev, startDate: '2026-12-12', displayDate: '12-13/12', difficulty: '3, 4' };

  const msgs = buildSubscriberMessages({
    clubs: ['ΕΠΟΣ Φυλής'],
    addedEvents: [{
      startDate: '2027-01-10',
      endDate: '2027-01-10',
      displayDate: '10/1',
      title: 'Νότιος Υμηττός',
      club: 'ΕΠΟΣ Φυλής',
      url: 'https://eposfilis.gr/event/ymittos/',
      difficulty: '1+'
    }],
    changedEvents: [{ previous: prev, current: curr, changes: classifyEventChange(prev, curr, '2026') }],
    cancelledEvents: [{
      startDate: '2027-01-17',
      endDate: '2027-01-17',
      displayDate: '17/1',
      title: 'Ακυρωμένη Πάρνηθα',
      club: 'ΕΠΟΣ Φυλής',
      url: 'https://eposfilis.gr/event/parnitha/',
      difficulty: '2'
    }],
    currentYear: '2026'
  });

  const tg = msgs.telegramMessages.join('\n');
  assert.ok(tg.includes('10/1/2027'));
  assert.ok(tg.includes('&lt;Α &amp; Β&gt;'), 'HTML special chars must be escaped');
  assert.ok(!tg.includes('**'), 'Telegram HTML must not contain raw Markdown **');
  assert.ok(tg.includes('➕ Νέες εξορμήσεις'));
  assert.ok(tg.includes('🔄 Αλλαγές σε εξορμήσεις'));
  assert.ok(tg.includes('❌ Ακυρώσεις εξορμήσεων'));
  // Cancelled event must NOT link to a broken #ev-2027-01-17 anchor
  assert.ok(!tg.includes('#ev-2027-01-17'));

  // Admin alert: Run-1 transient block stays silent on Telegram (logged only in club-health.json)
  const transientAlert = buildAdminHealthAlert({
    clubHealth: {
      clubs: {
        'ΠΟΑ': { status: 'transient_fallback', consecutiveFetchFallbacks: 1, lastError: 'HTTP 403 (Cloudflare)', preservedCount: 16 }
      }
    },
    subscriberSummary: 'Στάλθηκαν: +1 νέες (ΕΠΟΣ Φυλής)',
    runUrl: 'https://github.com/kostis-kounadis/Mount-Athens/actions/runs/123',
    healthyClubsCount: 7,
    totalClubsCount: 8
  });
  assert.equal(transientAlert, null);

  // Admin alert: Run-2 critical block (with concurrent Run-1 club included as context)
  const criticalAlert = buildAdminHealthAlert({
    clubHealth: {
      clubs: {
        'ΠΟΑ': { status: 'critical_fallback', consecutiveFetchFallbacks: 2, lastError: 'HTTP 403', preservedCount: 16 },
        'ΦΟΝΙ': { status: 'transient_fallback', consecutiveFetchFallbacks: 1, lastError: 'HTTP 403', preservedCount: 2 }
      }
    },
    subscriberSummary: 'Στάλθηκαν: +1 νέες (ΕΠΟΣ Φυλής)',
    runUrl: 'https://github.com/kostis-kounadis/Mount-Athens/actions/runs/124',
    issueUrl: 'https://github.com/kostis-kounadis/Mount-Athens/issues/19',
    issueAction: 'created',
    healthyClubsCount: 6,
    totalClubsCount: 8
  });
  assert.ok(criticalAlert && criticalAlert.length === 1);
  assert.ok(criticalAlert[0].includes('Επίμονο Μπλοκάρισμα IP'));
  assert.ok(criticalAlert[0].includes('local self-heal'));
  assert.ok(criticalAlert[0].includes('GitHub Issue #19'));
  assert.ok(criticalAlert[0].includes('ΦΟΝΙ'));
  assert.ok(criticalAlert[0].includes('Στάλθηκαν: +1 νέες (ΕΠΟΣ Φυλής)'));
  assert.ok(!criticalAlert[0].includes('**'));

  // Admin alert: Recovery
  const recoveryAlert = buildAdminHealthAlert({
    clubHealth: { clubs: { 'ΠΟΑ': { status: 'healthy' } } },
    issueUrl: 'https://github.com/kostis-kounadis/Mount-Athens/issues/19',
    issueAction: 'closed',
    healthyClubsCount: 8,
    totalClubsCount: 8
  });
  assert.ok(recoveryAlert[0].includes('Αυτόματη Επαναφορά'));

  // Healthy run with no issue closed -> null (no spam)
  const quiet = buildAdminHealthAlert({
    clubHealth: { clubs: { 'ΠΟΑ': { status: 'healthy' } } },
    issueAction: 'none'
  });
  assert.equal(quiet, null);
});

test('workflow and sidecar static invariants hold', () => {
  const workflow = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/deploy.yml'), 'utf-8');
  const parsedWorkflow = parseYaml(workflow);
  assert.ok(parsedWorkflow && parsedWorkflow.jobs && parsedWorkflow.jobs.scrape && parsedWorkflow.jobs['build-and-deploy'], 'deploy.yml must be valid YAML with scrape and build-and-deploy jobs');
  assert.ok(!workflow.includes(' -jq '), 'Workflow must not have broken single-dash -jq flag');
  assert.ok(workflow.includes('--jq '), 'Workflow must use --jq');
  assert.ok(workflow.includes('concurrency:'), 'Workflow must define concurrency');
  assert.ok(!workflow.includes('src/data/debug-output.txt'), 'Workflow must not commit src/data/debug-output.txt');
  assert.ok(workflow.includes('src/data/notified-events.json'), 'Workflow must commit notified-events.json');
  assert.ok(workflow.includes("cron: '17 11 * * *'"), 'Workflow cron must be off :00');
  assert.ok(workflow.includes("if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'"));

  // Verify Fetch & Parse step has no continue-on-error
  const fetchStepBlock = workflow.split('- name: Fetch & Parse Latest Excursions')[1].split('- name: Report or Auto-Close')[0];
  assert.ok(!fetchStepBlock.includes('continue-on-error: true'), 'Fetch & Parse must not use continue-on-error: true');

  // Verify Report or Auto-Close only runs on success (never auto-closes on crash) and isolates test_alert
  const reportStepBlock = workflow.split('- name: Report or Auto-Close Anomalies via GitHub Issues')[1].split('- name: Upload Scraper')[0];
  assert.ok(reportStepBlock.includes('if: success()'), 'Report or Auto-Close must use if: success(), not if: always()');
  assert.ok(!reportStepBlock.includes('if: always()'));
  assert.ok(reportStepBlock.includes('set -o pipefail'), 'Report step must use pipefail so failed gh issue create is never masked');
  assert.ok(reportStepBlock.includes('test-alert'), 'Test alerts must use separate label from real anomaly issues');
  assert.ok(workflow.includes('IS_TEST_ALERT:'), 'Workflow must pass IS_TEST_ALERT to send-notifications.js');
  assert.ok(workflow.includes('IS_SELF_HEAL_PUSH:'), 'Workflow must pass IS_SELF_HEAL_PUSH to send-notifications.js');
  assert.ok(
    workflow.includes("startsWith(github.event.head_commit.message, 'chore(data): self-heal')"),
    'IS_SELF_HEAL_PUSH must match chore(data): self-heal commits'
  );
  assert.ok(!workflow.includes('git diff-index'), 'Workflow commit steps must not use git diff-index (unstaged files could break git commit)');
  const cachedDiffMatches = workflow.match(/git diff --cached --quiet/g) || [];
  assert.equal(cachedDiffMatches.length, 2, 'Both commit steps in deploy.yml must guard commits with git diff --cached --quiet');
  const commitScrapeStep = parsedWorkflow.jobs.scrape.steps.find(s => s.name === 'Commit Updated Scrape Data');
  assert.ok(commitScrapeStep && String(commitScrapeStep.if || '').includes('inputs.test_alert != true'), 'Commit Updated Scrape Data must skip on test_alert runs so status.json never desyncs from club-health.json');

  // Verify .gitignore anchors /data/
  const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf-8');
  assert.ok(gitignore.includes('\n/data/\n'), '.gitignore must anchor /data/');
  assert.ok(!gitignore.split('\n').includes('data/'), '.gitignore must not contain unanchored data/');

  // Verify Fetch & Parse passes additive Cloudflare Worker relay secrets and auto-closes issues on self-heal push
  assert.ok(workflow.includes('CF_FETCH_RELAY_URL:'), 'Workflow must pass CF_FETCH_RELAY_URL to fetch-raw.js');
  assert.ok(workflow.includes('CF_FETCH_RELAY_TOKEN:'), 'Workflow must pass CF_FETCH_RELAY_TOKEN to fetch-raw.js');
  assert.ok(workflow.includes('Auto-Close Open Anomaly Issue After Healthy Self-Heal Push'), 'build-and-deploy must auto-close open anomaly issues on healthy self-heal push');

  // Verify sidecar JSON if present on this machine
  const sidecarPath = '/Users/kkounadi/.gemini/config/sidecars/mount-athens-self-heal/sidecar.json';
  if (fs.existsSync(sidecarPath)) {
    const raw = fs.readFileSync(sidecarPath, 'utf-8');
    const parsed = JSON.parse(raw);
    const scheduleArg = parsed.args[0];
    const prompt = parsed.args[parsed.args.length - 1];
    assert.ok(!raw.includes('update_issue'), 'Sidecar must not reference nonexistent update_issue tool');
    assert.ok(!raw.includes('github-mcp-server'), 'Sidecar must use gh CLI instead of disabled github-mcp-server');
    assert.ok(parsed.agent_permissions.access_grants.includes('command(/Users/kkounadi/.gemini/config/plugins/github/skills/github/scripts/gh issue close)'));
    assert.ok(parsed.agent_permissions.access_grants.includes('command(gh issue close)'));
    assert.ok(parsed.agent_permissions.access_grants.includes('command(git restore)'), 'Sidecar must have git restore grant to clean failed local scrapes');
    assert.equal(scheduleArg, 'CRON_TZ=Europe/Athens 45 9,14,20 * * *', 'Sidecar must run after morning, afternoon, and delayed evening CI scrapes');
    assert.ok(prompt.includes('gh issue close'));
    assert.ok(prompt.includes('app/github-actions'), 'Sidecar must match gh CLI bot author login');
    assert.ok(prompt.includes('github-actions'));
    assert.ok(prompt.includes('club-health.json'));
    assert.ok(prompt.includes('local_self_heal'), 'Sidecar must only run local scrape for local_self_heal anomalies');
    assert.ok(prompt.includes('git restore src/data/'), 'Sidecar must restore dirty data files if local scrape still fails');
    assert.ok(!prompt.includes('Do NOT send any alert or notification'), 'Sidecar must report what it did');
  }
});

test('regression: baseline:accept unlocks mass-cancellation guard cleanly without deadlock', () => {
  const dir = makeTempDir();
  try {
    const paths = {
      eventsFile: path.join(dir, 'events.json'),
      baselineFile: path.join(dir, 'health-baseline.json'),
      statusFile: path.join(dir, 'status.json'),
      clubHealthFile: path.join(dir, 'club-health.json'),
      linkConfigFile: path.join(dir, 'link-config.json'),
      linksMdFile: path.join(dir, 'LINKS.md'),
      currentHashesFile: path.join(dir, 'content-hashes.json'),
      oldHashesFile: path.join(dir, 'content-hashes-old.json'),
      reportFile: path.join(dir, 'anomaly_report.md')
    };

    const all10 = Array.from({ length: 10 }, (_, i) => ({
      startDate: `2027-02-${String(i + 1).padStart(2, '0')}`,
      endDate: `2027-02-${String(i + 1).padStart(2, '0')}`,
      displayDate: `${i + 1}/2`,
      title: `Εξόρμηση ΦΟΠ ${i + 1}`,
      club: 'ΦΟΠ',
      url: `https://fop.gr/#:~:text=FOP${i + 1}`,
      difficulty: '2'
    }));
    const remaining7 = all10.slice(0, 7);

    fs.writeFileSync(paths.linkConfigFile, JSON.stringify({ 'ΦΟΠ': ['https://fop.gr/'] }));
    fs.writeFileSync(paths.baselineFile, JSON.stringify({ 'ΦΟΠ': all10 }));
    fs.writeFileSync(paths.eventsFile, JSON.stringify(remaining7));
    fs.writeFileSync(paths.statusFile, JSON.stringify({
      lastUpdated: '2026-11-27T11:17:00.000Z',
      logs: [{ club: 'ΦΟΠ', status: 'success', details: 'Parsed 7 events', parsedCount: 7, preservedCount: 0, fallback: 'none', fetchFailed: false }]
    }));

    const ledger = {
      version: 1,
      updatedAt: '2026-11-26T00:00:00.000Z',
      events: all10.map(e => createLedgerEntry(e, '2026-11-26T00:00:00.000Z'))
    };

    // Before baseline:accept -> event_drop suppresses cancellations
    const r1 = detectAnomalies({ paths, todayStr: '2026-11-27' });
    assert.equal(r1.clubHealth.clubs['ΦΟΠ'].status, 'event_drop');
    const statusData = JSON.parse(fs.readFileSync(paths.statusFile, 'utf-8'));
    const diffBefore = diffEventsWithLedger({
      currentEvents: remaining7,
      ledger,
      statusData,
      clubHealth: r1.clubHealth,
      todayStr: '2026-11-27'
    });
    assert.equal(diffBefore.cancelledEvents.length, 0);

    // Admin runs npm run baseline:accept -> unlocks mass cancellations for this scrape timestamp
    const r2 = detectAnomalies({ paths, todayStr: '2026-11-27', acceptBaseline: true });
    assert.equal(r2.clubHealth.baselineAcceptedForTimestamp, '2026-11-27T11:17:00.000Z');

    // Re-running test:anomalies on the same timestamp preserves baselineAcceptedForTimestamp
    const r2Repeat = detectAnomalies({ paths, todayStr: '2026-11-27' });
    assert.equal(r2Repeat.clubHealth.baselineAcceptedForTimestamp, '2026-11-27T11:17:00.000Z');

    const diffAfter = diffEventsWithLedger({
      currentEvents: remaining7,
      ledger,
      statusData,
      clubHealth: r2Repeat.clubHealth,
      todayStr: '2026-11-27'
    });
    assert.equal(diffAfter.cancelledEvents.length, 3);
    assert.equal(diffAfter.suppressedMassCancellations.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: multi-chunk subscriber messages never orphan section headers, split oversized blocks, and escape Markdown brackets', () => {
  for (let n = 15; n <= 35; n++) {
    const added = Array.from({ length: n }, (_, i) => ({
      startDate: `2027-01-${String((i % 28) + 1).padStart(2, '0')}`,
      endDate: `2027-01-${String((i % 28) + 1).padStart(2, '0')}`,
      displayDate: `${(i % 28) + 1}/1`,
      title: `Διάσχιση κορυφογραμμής Ολύμπου [Ομάδα ${i + 1}] από Λιτόχωρο μέχρι Πριόνια`,
      club: 'ΕΠΟΣ Φυλής',
      url: `https://eposfilis.gr/event/test-${i}/`,
      difficulty: '2+'
    }));
    const prev = { startDate: '2027-02-01', endDate: '2027-02-01', displayDate: '1/2', title: 'Χελμός παλιά', club: 'ΕΠΟΣ Φυλής', url: 'https://eposfilis.gr/event/c1/', difficulty: '2' };
    const curr = { ...prev, startDate: '2027-02-02', displayDate: '2/2', difficulty: '3' };
    const changed = [{ previous: prev, current: curr, changes: classifyEventChange(prev, curr, '2026') }];
    const cancelled = [{ startDate: '2027-02-10', endDate: '2027-02-10', displayDate: '10/2', title: 'Ακυρωμένη Πάρνηθα', club: 'ΕΠΟΣ Φυλής', url: 'https://eposfilis.gr/event/x1/', difficulty: '1' }];

    const res = buildSubscriberMessages({
      clubs: ['ΕΠΟΣ Φυλής'],
      addedEvents: added,
      changedEvents: changed,
      cancelledEvents: cancelled,
      currentYear: '2026'
    });
    for (const chunk of res.telegramMessages) {
      assert.ok(chunk.length <= 3900, `Chunk exceeded 3900 chars at n=${n}: ${chunk.length}`);
      const lastLine = chunk.trim().split('\n').pop();
      assert.ok(!/<b>[➕🔄❌]/.test(lastLine), `Orphaned section heading at n=${n}: ${lastLine}`);
    }
    assert.ok(res.emailBody.includes('\\[Ομάδα 1\\]'), 'Markdown brackets in link title must be escaped');
  }

  // Oversized single block > 3900 must still split cleanly <= 3900
  const huge = chunkTelegramBlocks('Header', ['<b>' + 'word '.repeat(900) + '</b>'], 'Footer', 3900);
  assert.ok(huge.length >= 2);
  for (const ch of huge) {
    assert.ok(ch.length <= 3900, `Huge block chunk exceeded 3900: ${ch.length}`);
  }
});

test('regression: parse-events triggers full resilience fallback when parser returns only past archive events', () => {
  const today = new Date('2026-11-27');
  const pastArchiveOnly = Array.from({ length: 15 }, (_, i) => ({
    startDate: `2026-05-${String(i + 1).padStart(2, '0')}`,
    endDate: `2026-05-${String(i + 1).padStart(2, '0')}`,
    displayDate: `${i + 1}/5`,
    title: `Παλιά εκδρομή ${i + 1}`,
    club: 'ΦΟΝΙ',
    url: `https://www.foni.org.gr/old-${i + 1}/`,
    difficulty: '1'
  }));
  const baselineUpcoming = [
    { startDate: '2026-12-06', endDate: '2026-12-06', displayDate: '6/12', title: 'Καμάρι', club: 'ΦΟΝΙ', url: 'https://www.foni.org.gr/kamari/', difficulty: '1' },
    { startDate: '2026-12-13', endDate: '2026-12-13', displayDate: '13/12', title: 'Λόφοι Αθήνας', club: 'ΦΟΝΙ', url: 'https://www.foni.org.gr/lofoi/', difficulty: '1, 2' }
  ];

  const resolved = resolveClubEventsWithFallback({
    club: 'ΦΟΝΙ',
    parsedList: pastArchiveOnly,
    baselineEvents: baselineUpcoming,
    anyUrlFailed: false,
    today
  });

  assert.equal(resolved.status, 'warning');
  assert.equal(resolved.meta.fallback, 'full');
  assert.equal(resolved.meta.parsedCount, 0);
  assert.equal(resolved.meta.preservedCount, 2);
  assert.equal(resolved.events.length, 2);
});

test('regression: Greek spelling/inflection noise is suppressed, destination swaps are detected, and duplicate-URL ledger recovery is clean', () => {
  // Real historical false-positive c622dc5: spelling + genitive inflection -> SILENT
  const ziriaChange = classifyEventChange(
    { startDate: '2026-12-13', endDate: '2026-12-13', displayDate: '13/12', title: 'Μικρή Ζήρια – Φλαμπουρίτσα', difficulty: '2' },
    { startDate: '2026-12-13', endDate: '2026-12-13', displayDate: '13/12', title: 'Μικρή Ζήρεια – Χαράδρα Φλαμπουρίτσας', difficulty: '2' },
    '2026'
  );
  assert.equal(ziriaChange.titleChanged, false);
  assert.equal(ziriaChange.isSignificant, false);

  // Real historical abbreviation 2f8ad06 -> SILENT
  const armaChange = classifyEventChange(
    { startDate: '2026-12-06', endDate: '2026-12-06', displayDate: '6/12', title: 'Επετειακή ανάβαση για τα 40 χρόνια του ΑΟΣ στο ΑΡΜΑ Πάρνηθας', difficulty: '1' },
    { startDate: '2026-12-06', endDate: '2026-12-06', displayDate: '6/12', title: 'Άρμα Πάρνηθας', difficulty: '1' },
    '2026'
  );
  assert.equal(armaChange.titleChanged, false);

  // Real refuge swap -> CHANGED!
  const refugeSwap = classifyEventChange(
    { startDate: '2027-02-14', endDate: '2027-02-14', displayDate: '14/2', title: 'Όλυμπος – Καταφύγιο Αγαπητός', difficulty: '2' },
    { startDate: '2027-02-14', endDate: '2027-02-14', displayDate: '14/2', title: 'Όλυμπος – Καταφύγιο Πετρόστρουγκα', difficulty: '2' },
    '2026'
  );
  assert.equal(refugeSwap.titleChanged, true);
  assert.equal(refugeSwap.isSignificant, true);

  // Real historical peak swap c38660b -> CHANGED!
  const peakSwap = classifyEventChange(
    { startDate: '2027-01-23', endDate: '2027-01-23', displayDate: '23/1', title: 'Κίσσαβος χειμερινή (κτφ Κισσάβου-κορυφή Παλαμιώτης)', difficulty: '5+' },
    { startDate: '2027-01-23', endDate: '2027-01-23', displayDate: '23/1', title: 'Κίσσαβος χειμερινή (κτφ Κισσάβου-κορυφή Προφ Ηλίας)', difficulty: '5+' },
    '2026'
  );
  assert.equal(peakSwap.titleChanged, true);

  // Duplicate-URL ledger recovery (ec11723 -> a1f3d42): must NOT emit bogus change + cancel!
  const dupLedger = {
    version: 1,
    updatedAt: '2026-11-26T10:00:00.000Z',
    events: [
      createLedgerEntry({
        startDate: '2026-12-11', endDate: '2026-12-13', displayDate: '11-13/12',
        title: 'Αχαϊα: Χελμός, «Χτένια» παλιά', club: 'ΕΠΟΣ Φυλής',
        url: 'https://eposfilis.gr/event/11-13-12-chelmos/', difficulty: '4'
      }, '2026-11-26T10:00:00.000Z'),
      createLedgerEntry({
        startDate: '2026-12-12', endDate: '2026-12-13', displayDate: '12-13/12',
        title: 'Αχαϊα: Χελμός, «Χτένια» νέα', club: 'ΕΠΟΣ Φυλής',
        url: 'https://eposfilis.gr/event/11-13-12-chelmos/', difficulty: '3, 4'
      }, '2026-11-26T10:00:00.000Z')
    ]
  };
  const cleanCurrent = [{
    startDate: '2026-12-12', endDate: '2026-12-13', displayDate: '12-13/12',
    title: 'Αχαϊα: Χελμός, «Χτένια» νέα', club: 'ΕΠΟΣ Φυλής',
    url: 'https://eposfilis.gr/event/11-13-12-chelmos/', difficulty: '3, 4'
  }];
  const recovered = diffEventsWithLedger({
    currentEvents: cleanCurrent,
    ledger: dupLedger,
    statusData: { lastUpdated: '2026-11-26T21:00:00.000Z', logs: [{ club: 'ΕΠΟΣ Φυλής', status: 'success', details: 'Parsed 1 events' }] },
    todayStr: '2026-11-27',
    nowIso: '2026-11-27T00:00:00.000Z'
  });
  assert.equal(recovered.addedEvents.length, 0);
  assert.equal(recovered.changedEvents.length, 0);
  assert.equal(recovered.cancelledEvents.length, 0);
  assert.equal(recovered.nextLedger.events.length, 1);
  assert.equal(recovered.hasSilentLedgerChanges, true);
});

test('regression: buildAdminHealthAlert guards stale clubHealth, push scoping, no-cache data_loss impact, and multi-club invalid dates', () => {
  assert.equal(isValidCalendarDate('2026-02-31'), false);
  assert.equal(isValidCalendarDate('2026-02-28'), true);

  // Stale clubHealth (mismatched timestamp) must NOT override healthy statusData
  const staleAlert = buildAdminHealthAlert({
    clubHealth: {
      lastProcessedStatusTimestamp: '2026-11-25T11:17:00.000Z',
      clubs: { 'ΠΟΑ': { status: 'transient_fallback', consecutiveFetchFallbacks: 1, lastError: 'HTTP 403', preservedCount: 10 } }
    },
    statusData: {
      lastUpdated: '2026-11-27T11:17:00.000Z',
      logs: [{ club: 'ΠΟΑ', status: 'success', details: 'Parsed 10 events' }]
    },
    isScrapeRun: true
  });
  assert.equal(staleAlert, null);

  // Push run with broadcast error must NOT inherit old transient_fallback title from clubHealth
  const pushBroadcastAlert = buildAdminHealthAlert({
    clubHealth: {
      lastProcessedStatusTimestamp: '2026-11-27T11:17:00.000Z',
      clubs: { 'ΠΟΑ': { status: 'transient_fallback', consecutiveFetchFallbacks: 1, lastError: 'HTTP 403', preservedCount: 10 } }
    },
    statusData: { lastUpdated: '2026-11-27T11:17:00.000Z', logs: [] },
    broadcastErrors: [{ channel: 'Buttondown Email', message: 'HTTP 429' }],
    isScrapeRun: false
  });
  assert.ok(pushBroadcastAlert && pushBroadcastAlert[0].includes('Σφάλμα Αποστολής Ειδοποιήσεων'));
  assert.ok(!pushBroadcastAlert[0].includes('Προσωρινό Μπλοκάρισμα'));

  // data_loss with preservedCount: 0 must truthfully warn no cache was available
  const noCacheAlert = buildAdminHealthAlert({
    clubHealth: {
      clubs: { 'ΦΟΝΙ': { status: 'data_loss', lastError: 'HTTP 500', preservedCount: 0 } }
    },
    isScrapeRun: true
  });
  assert.ok(noCacheAlert[0].includes('δεν υπήρχε διαθέσιμο cache'));

  // detectAnomalies must flag invalid dates across ALL clubs (not break after first)
  const dir = makeTempDir();
  try {
    const paths = {
      eventsFile: path.join(dir, 'events.json'),
      baselineFile: path.join(dir, 'health-baseline.json'),
      statusFile: path.join(dir, 'status.json'),
      clubHealthFile: path.join(dir, 'club-health.json'),
      linkConfigFile: path.join(dir, 'link-config.json'),
      linksMdFile: path.join(dir, 'LINKS.md'),
      currentHashesFile: path.join(dir, 'content-hashes.json'),
      oldHashesFile: path.join(dir, 'content-hashes-old.json'),
      reportFile: path.join(dir, 'anomaly_report.md')
    };
    fs.writeFileSync(paths.linkConfigFile, JSON.stringify({ 'ΠΟΑ': ['https://poa.gr/'], 'ΦΟΠ': ['https://fop.gr/'] }));
    fs.writeFileSync(paths.baselineFile, JSON.stringify({}));
    fs.writeFileSync(paths.statusFile, JSON.stringify({
      lastUpdated: '2026-11-27T11:17:00.000Z',
      logs: [
        { club: 'ΠΟΑ', status: 'success', parsedCount: 1, preservedCount: 0, fetchFailed: false },
        { club: 'ΦΟΠ', status: 'success', parsedCount: 1, preservedCount: 0, fetchFailed: false }
      ]
    }));
    fs.writeFileSync(paths.eventsFile, JSON.stringify([
      { startDate: '2026-02-31', title: 'Bad POA', club: 'ΠΟΑ', url: 'https://poa.gr/' },
      { startDate: 'bad-date', title: 'Bad FOP', club: 'ΦΟΠ', url: 'https://fop.gr/' }
    ]));
    const r = detectAnomalies({ paths, todayStr: '2026-11-27' });
    assert.equal(r.clubHealth.clubs['ΠΟΑ'].status, 'parser_error');
    assert.equal(r.clubHealth.clubs['ΦΟΠ'].status, 'parser_error');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('end-to-end runNotifications: --dry-run has zero disk side effects; total failure preserves ledger; partial failure advances ledger and alerts admin', async () => {
  const dir = makeTempDir();
  try {
    const paths = {
      eventsFile: path.join(dir, 'events.json'),
      ledgerFile: path.join(dir, 'notified-events.json'),
      statusFile: path.join(dir, 'status.json'),
      clubHealthFile: path.join(dir, 'club-health.json'),
      anomalyReportFile: path.join(dir, 'anomaly_report.md'),
      localSummaryFile: path.join(dir, 'last_sync_summary.md')
    };

    const existingEv = {
      startDate: '2027-01-10', endDate: '2027-01-10', displayDate: '10/1',
      title: 'Πάρνηθα', club: 'ΕΠΟΣ Φυλής', url: 'https://eposfilis.gr/event/1/', difficulty: '1'
    };
    const newEv = {
      startDate: '2027-01-17', endDate: '2027-01-17', displayDate: '17/1',
      title: 'Νότιος Υμηττός', club: 'ΕΠΟΣ Φυλής', url: 'https://eposfilis.gr/event/2/', difficulty: '1+'
    };

    const initialLedgerObj = {
      version: 1,
      updatedAt: '2026-11-26T00:00:00.000Z',
      events: [createLedgerEntry(existingEv, '2026-11-26T00:00:00.000Z')]
    };
    fs.writeFileSync(paths.eventsFile, JSON.stringify([existingEv, newEv]));
    fs.writeFileSync(paths.ledgerFile, JSON.stringify(initialLedgerObj));
    fs.writeFileSync(paths.statusFile, JSON.stringify({
      lastUpdated: '2026-11-27T11:17:00.000Z',
      logs: [{ club: 'ΕΠΟΣ Φυλής', status: 'success', parsedCount: 2, preservedCount: 0, fetchFailed: false }]
    }));
    fs.writeFileSync(paths.clubHealthFile, JSON.stringify({
      version: 1,
      lastProcessedStatusTimestamp: '2026-11-27T11:17:00.000Z',
      clubs: { 'ΕΠΟΣ Φυλής': { status: 'healthy' } }
    }));

    const baseEnv = {
      TELEGRAM_BOT_TOKEN: 'test-token',
      TELEGRAM_ADMIN_CHAT_ID: 'admin-123',
      TELEGRAM_CHANNEL_ID: '@test_channel',
      BUTTONDOWN_API_KEY: 'bd-key',
      IS_SCRAPE_RUN: 'true',
      GITHUB_RUN_URL: 'https://github.com/kostis-kounadis/Mount-Athens/actions/runs/999'
    };

    // 1. --dry-run writes ZERO files and makes ZERO network calls
    let calls = 0;
    const dryRes = await runNotifications({
      paths,
      env: baseEnv,
      argv: ['--dry-run'],
      todayStr: '2026-11-27',
      fetchImpl: async () => { calls++; throw new Error('Network should not be called in dry-run'); }
    });
    assert.equal(calls, 0);
    assert.equal(dryRes.ledgerPersisted, false);
    assert.equal(fs.existsSync(paths.localSummaryFile), false, '--dry-run must not write last_sync_summary.md');
    assert.equal(JSON.parse(fs.readFileSync(paths.ledgerFile, 'utf-8')).events.length, 1);

    // 2. Both public channels fail (Telegram channel 500 + Buttondown 500) -> ledger MUST NOT advance, admin alert sent!
    const requestsFail = [];
    const failRes = await runNotifications({
      paths,
      env: baseEnv,
      argv: [],
      todayStr: '2026-11-27',
      retryDelaysMs: [0, 0],
      fetchImpl: async (url, opts) => {
        const body = JSON.parse(opts.body);
        requestsFail.push({ url, chatId: body.chat_id, text: body.text });
        if (url.includes('buttondown.com') || body.chat_id === '@test_channel') {
          return { ok: false, status: 500, text: async () => 'Upstream Error' };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      }
    });
    assert.equal(failRes.broadcastErrors.length, 2);
    assert.equal(failRes.ledgerPersisted, false, 'Ledger must NOT advance when all public channels fail');
    assert.equal(failRes.adminHealthAlertSent, true);
    assert.equal(JSON.parse(fs.readFileSync(paths.ledgerFile, 'utf-8')).events.length, 1);
    assert.ok(requestsFail.some(r => r.chatId === 'admin-123' && r.text.includes('Σφάλμα Αποστολής Ειδοποιήσεων')));

    // 3. Partial failure (Telegram channel succeeds, Buttondown returns 429) -> ledger DOES advance (avoid double Telegram send) + admin alerted!
    const partialRes = await runNotifications({
      paths,
      env: baseEnv,
      argv: [],
      todayStr: '2026-11-27',
      retryDelaysMs: [0, 0],
      fetchImpl: async (url) => {
        if (url.includes('buttondown.com')) {
          return { ok: false, status: 429, text: async () => 'Rate limited' };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      }
    });
    assert.equal(partialRes.broadcastErrors.length, 1);
    assert.equal(partialRes.ledgerPersisted, true, 'Ledger must advance once a public channel succeeded to prevent duplicates');
    assert.equal(partialRes.adminHealthAlertSent, true);
    assert.equal(JSON.parse(fs.readFileSync(paths.ledgerFile, 'utf-8')).events.length, 2);

    // 4. Immediate re-run -> 0 updates, 0 channel broadcasts (idempotent!)
    const rerunReqs = [];
    const rerunRes = await runNotifications({
      paths,
      env: baseEnv,
      argv: [],
      todayStr: '2026-11-27',
      fetchImpl: async (url) => {
        rerunReqs.push(url);
        return { ok: true, status: 200, text: async () => '{}' };
      }
    });
    assert.equal(rerunRes.hasUserUpdates, false);
    assert.equal(rerunReqs.length, 0);

    // 5. Regular non-scrape push with 0 updates -> 0 Telegram/Email requests (no spam)
    const normalPushReqs = [];
    const normalPushRes = await runNotifications({
      paths,
      env: { ...baseEnv, IS_SCRAPE_RUN: 'false', IS_SELF_HEAL_PUSH: 'false' },
      argv: [],
      todayStr: '2026-11-27',
      fetchImpl: async (url) => {
        normalPushReqs.push(url);
        return { ok: true, status: 200, text: async () => '{}' };
      }
    });
    assert.equal(normalPushRes.hasUserUpdates, false);
    assert.equal(normalPushRes.adminHealthAlertSent, false);
    assert.equal(normalPushReqs.length, 0);

    // 6. Local self-heal push with 0 updates -> 0 public broadcasts, 1 Admin Telegram confirmation!
    const selfHealReqs = [];
    const selfHealRes = await runNotifications({
      paths,
      env: { ...baseEnv, IS_SCRAPE_RUN: 'false', IS_SELF_HEAL_PUSH: 'true' },
      argv: [],
      todayStr: '2026-11-27',
      fetchImpl: async (url, opts) => {
        const body = JSON.parse(opts.body);
        selfHealReqs.push({ url, chatId: body.chat_id, text: body.text });
        return { ok: true, status: 200, text: async () => '{}' };
      }
    });
    assert.equal(selfHealRes.hasUserUpdates, false);
    assert.equal(selfHealRes.adminHealthAlertSent, true);
    assert.equal(selfHealReqs.length, 1);
    assert.equal(selfHealReqs[0].chatId, 'admin-123');
    assert.ok(selfHealReqs[0].text.includes('Τοπική Επιδιόρθωση (Self-Heal) Ολοκληρώθηκε'));
    assert.ok(selfHealReqs[0].text.includes('deploy κανονικά'));
    assert.ok(selfHealReqs[0].text.includes('Δεν υπήρχαν νέες αλλαγές προς αποστολή'));
    assert.ok(selfHealReqs[0].text.includes('actions/runs/999'));
    assert.ok(!selfHealReqs[0].text.includes('**'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: buildAdminHealthAlert handles isSelfHealPush confirmations/errors and isolates test-alert issueUrl from real alerts', () => {
  // 1. Self-heal push with 0 updates -> concise Admin confirmation
  const selfHealQuiet = buildAdminHealthAlert({
    clubHealth: {
      lastProcessedStatusTimestamp: '2026-11-27T14:45:00.000Z',
      clubs: { 'ΠΟΑ': { status: 'healthy' }, 'ΦΟΠ': { status: 'healthy' } }
    },
    statusData: { lastUpdated: '2026-11-27T14:45:00.000Z', logs: [] },
    subscriberSummary: null,
    runUrl: 'https://github.com/kostis-kounadis/Mount-Athens/actions/runs/501',
    healthyClubsCount: 8,
    totalClubsCount: 8,
    isScrapeRun: false,
    isSelfHealPush: true
  });
  assert.ok(selfHealQuiet && selfHealQuiet.length === 1);
  assert.ok(selfHealQuiet[0].includes('Τοπική Επιδιόρθωση (Self-Heal) Ολοκληρώθηκε'));
  assert.ok(selfHealQuiet[0].includes('8/8'));
  assert.ok(selfHealQuiet[0].includes('deploy κανονικά'));
  assert.ok(selfHealQuiet[0].includes('Δεν υπήρχαν νέες αλλαγές προς αποστολή'));
  assert.ok(selfHealQuiet[0].includes('GitHub Actions Run'));
  assert.ok(!selfHealQuiet[0].includes('**'));

  // 2. Self-heal push with subscriber updates -> includes subscriber summary
  const selfHealWithUpdates = buildAdminHealthAlert({
    clubHealth: {
      lastProcessedStatusTimestamp: '2026-11-27T14:45:00.000Z',
      clubs: { 'ΠΟΑ': { status: 'healthy' } }
    },
    statusData: { lastUpdated: '2026-11-27T14:45:00.000Z', logs: [] },
    subscriberSummary: 'Στάλθηκαν: +2 νέες (ΠΟΑ)',
    runUrl: 'https://github.com/kostis-kounadis/Mount-Athens/actions/runs/502',
    healthyClubsCount: 8,
    totalClubsCount: 8,
    isScrapeRun: false,
    isSelfHealPush: true
  });
  assert.ok(selfHealWithUpdates && selfHealWithUpdates[0].includes('Στάλθηκαν: +2 νέες (ΠΟΑ)'));

  // 3. Self-heal push with broadcast error -> emits delivery error alert, NOT green confirmation
  const selfHealBroadcastErr = buildAdminHealthAlert({
    clubHealth: {
      lastProcessedStatusTimestamp: '2026-11-27T14:45:00.000Z',
      clubs: { 'ΠΟΑ': { status: 'healthy' } }
    },
    statusData: { lastUpdated: '2026-11-27T14:45:00.000Z', logs: [] },
    broadcastErrors: [{ channel: 'Buttondown Email', message: 'HTTP 500' }],
    runUrl: 'https://github.com/kostis-kounadis/Mount-Athens/actions/runs/503',
    isScrapeRun: false,
    isSelfHealPush: true
  });
  assert.ok(selfHealBroadcastErr[0].includes('Σφάλμα Αποστολής Ειδοποιήσεων'));
  assert.ok(!selfHealBroadcastErr[0].includes('Ολοκληρώθηκε'));

  // 4. Self-heal push with a still-degraded club in clubHealth -> emits real issue alert, NOT false green confirmation
  const selfHealStillDegraded = buildAdminHealthAlert({
    clubHealth: {
      lastProcessedStatusTimestamp: '2026-11-27T14:45:00.000Z',
      clubs: { 'ΠΟΑ': { status: 'critical_fallback', consecutiveFetchFallbacks: 2, lastError: 'HTTP 403', preservedCount: 16 } }
    },
    statusData: { lastUpdated: '2026-11-27T14:45:00.000Z', logs: [] },
    isScrapeRun: false,
    isSelfHealPush: true
  });
  assert.ok(selfHealStillDegraded[0].includes('Επίμονο Μπλοκάρισμα IP'));
  assert.ok(!selfHealStillDegraded[0].includes('Ολοκληρώθηκε'));

  // 5. Simultaneous isTestAlert=true AND hasIssues=true -> real club-health alert MUST NOT link to test-alert issueUrl!
  const testAlertWithRealIssue = buildAdminHealthAlert({
    clubHealth: {
      lastProcessedStatusTimestamp: '2026-11-27T11:17:00.000Z',
      clubs: { 'ΠΟΑ': { status: 'critical_fallback', consecutiveFetchFallbacks: 2, lastError: 'HTTP 403', preservedCount: 16 } }
    },
    statusData: { lastUpdated: '2026-11-27T11:17:00.000Z', logs: [] },
    runUrl: 'https://github.com/kostis-kounadis/Mount-Athens/actions/runs/600',
    issueUrl: 'https://github.com/kostis-kounadis/Mount-Athens/issues/99',
    issueAction: 'created',
    isScrapeRun: true,
    isTestAlert: true
  });
  assert.ok(testAlertWithRealIssue[0].includes('Επίμονο Μπλοκάρισμα IP (2+ runs)'));
  assert.ok(!testAlertWithRealIssue[0].includes('issues/99'), 'Test-alert issue URL must NOT be attached to a real club-health alert');
  assert.ok(!testAlertWithRealIssue[0].includes('GitHub Issue #99'));
  assert.ok(testAlertWithRealIssue[0].includes('actions/runs/600'), 'Run URL must still be attached');

  // 5b. isTestAlert=true with only a silent Run-1 transient_fallback still delivers the Test Alert notification
  const testAlertWithTransient = buildAdminHealthAlert({
    clubHealth: {
      lastProcessedStatusTimestamp: '2026-11-27T11:17:00.000Z',
      clubs: { 'ΠΟΑ': { status: 'transient_fallback', consecutiveFetchFallbacks: 1, lastError: 'HTTP 403', preservedCount: 16 } }
    },
    statusData: { lastUpdated: '2026-11-27T11:17:00.000Z', logs: [] },
    runUrl: 'https://github.com/kostis-kounadis/Mount-Athens/actions/runs/602',
    issueUrl: 'https://github.com/kostis-kounadis/Mount-Athens/issues/101',
    issueAction: 'created',
    healthyClubsCount: 7,
    totalClubsCount: 8,
    isScrapeRun: true,
    isTestAlert: true
  });
  assert.ok(testAlertWithTransient[0].includes('Δοκιμαστική Ειδοποίηση (Test Alert)'));
  assert.ok(testAlertWithTransient[0].includes('7/8'));
  assert.ok(testAlertWithTransient[0].includes('GitHub Issue #101'));

  // 6. Pure test alert (isTestAlert=true, hasIssues=false) -> DOES attach the test-alert issueUrl
  const pureTestAlert = buildAdminHealthAlert({
    clubHealth: {
      lastProcessedStatusTimestamp: '2026-11-27T11:17:00.000Z',
      clubs: { 'ΠΟΑ': { status: 'healthy' } }
    },
    statusData: { lastUpdated: '2026-11-27T11:17:00.000Z', logs: [] },
    runUrl: 'https://github.com/kostis-kounadis/Mount-Athens/actions/runs/601',
    issueUrl: 'https://github.com/kostis-kounadis/Mount-Athens/issues/100',
    issueAction: 'created',
    isScrapeRun: true,
    isTestAlert: true
  });
  assert.ok(pureTestAlert[0].includes('Δοκιμαστική Ειδοποίηση (Test Alert)'));
  assert.ok(pureTestAlert[0].includes('issues/100'));
  assert.ok(pureTestAlert[0].includes('GitHub Issue #100'));
  assert.ok(pureTestAlert[0].includes('actions/runs/601'));
});

test('regression: global critical anomalies are never misclassified as test alerts, fetch data_loss gives self-heal guidance, Pass 3 handles Greek inflection, expired re-appearance stays silent, and endDate is validated', () => {
  // 1. Real unattributed critical anomaly (e.g. Massive Overall Data Loss) must NOT be misclassified as Test Alert
  const globalAnomalyAlert = buildAdminHealthAlert({
    clubHealth: {
      lastProcessedStatusTimestamp: '2026-11-27T11:17:00.000Z',
      hasCriticalAnomalies: true,
      clubs: { 'ΦΟΠ': { status: 'healthy' } }
    },
    statusData: { lastUpdated: '2026-11-27T11:17:00.000Z', logs: [{ club: 'ΦΟΠ', status: 'success' }] },
    issueUrl: 'https://github.com/kostis-kounadis/Mount-Athens/issues/42',
    issueAction: 'created',
    runUrl: 'https://github.com/kostis-kounadis/Mount-Athens/actions/runs/700',
    isScrapeRun: true,
    isTestAlert: false
  });
  assert.ok(globalAnomalyAlert && globalAnomalyAlert[0].includes('Κρίσιμη Ανωμαλία Δεδομένων'));
  assert.ok(!globalAnomalyAlert[0].includes('Δοκιμαστική Ειδοποίηση'));
  assert.ok(globalAnomalyAlert[0].includes('GitHub Issue #42'));

  // 2. Fetch data_loss (fetchFailed with 0 cache) must be reported as fetch data loss with self-heal guidance, NOT parser error
  const fetchLossAlert = buildAdminHealthAlert({
    clubHealth: {
      lastProcessedStatusTimestamp: '2026-11-27T11:17:00.000Z',
      clubs: { 'ΦΟΝΙ': { status: 'data_loss', lastError: 'HTTP 500', preservedCount: 0, parsedCount: 0, recommendedAction: 'local_self_heal' } }
    },
    statusData: { lastUpdated: '2026-11-27T11:17:00.000Z', logs: [] },
    isScrapeRun: true
  });
  assert.ok(fetchLossAlert && fetchLossAlert[0].includes('Αποτυχία Ανάκτησης Χωρίς Cache'));
  assert.ok(fetchLossAlert[0].includes('local self-heal'));
  assert.ok(fetchLossAlert[0].includes('δεν υπήρχε διαθέσιμο cache'));
  assert.ok(!fetchLossAlert[0].includes('Parser/Site'));

  // 2b. parser_error with parsedCount > 0 (e.g. invalid date on 1 event) must NOT claim zero events shown on site
  const invalidDateParserAlert = buildAdminHealthAlert({
    clubHealth: {
      lastProcessedStatusTimestamp: '2026-11-27T11:17:00.000Z',
      clubs: { 'ΦΟΠ': { status: 'parser_error', lastError: 'Invalid endDate', preservedCount: 0, parsedCount: 15, recommendedAction: 'fix_parser_or_url' } }
    },
    statusData: { lastUpdated: '2026-11-27T11:17:00.000Z', logs: [] },
    isScrapeRun: true
  });
  assert.ok(invalidDateParserAlert && invalidDateParserAlert[0].includes('Πρόβλημα Ανάγνωσης Σελίδας'));
  assert.ok(invalidDateParserAlert[0].includes('παραμένουν 15 εξορμήσεις'));
  assert.ok(!invalidDateParserAlert[0].includes('δεν υπήρχε διαθέσιμο cache'));

  // 3. Pass 3 fuzzy Greek matching prevents false cancel + add on non-dedicated URL clubs (real commit c622dc5 title edit)
  const fuzzyNonDedicated = diffEventsWithLedger({
    currentEvents: [{
      startDate: '2026-12-13',
      endDate: '2026-12-13',
      displayDate: '13 Δεκε',
      title: 'Μικρή Ζήρεια – Χαράδρα Φλαμπουρίτσας',
      club: 'ΑΟΣ',
      url: 'https://aos.gr/trechouses-kai-eperchomenes-anavaseis-kai-ekdiloseis/#:~:text=Zireia',
      difficulty: '1'
    }],
    ledger: {
      version: 1,
      updatedAt: '2026-11-26T00:00:00.000Z',
      events: [createLedgerEntry({
        startDate: '2026-12-13',
        endDate: '2026-12-13',
        displayDate: '13 Δεκε',
        title: 'Μικρή Ζήρια – Φλαμπουρίτσα',
        club: 'ΑΟΣ',
        url: 'https://aos.gr/trechouses-kai-eperchomenes-anavaseis-kai-ekdiloseis/#:~:text=Ziria',
        difficulty: '1'
      }, '2026-11-26T00:00:00.000Z')]
    },
    statusData: { lastUpdated: '2026-11-27T11:17:00.000Z', logs: [{ club: 'ΑΟΣ', status: 'success' }] },
    todayStr: '2026-11-27',
    nowIso: '2026-11-27T11:17:00.000Z'
  });
  assert.equal(fuzzyNonDedicated.addedEvents.length, 0);
  assert.equal(fuzzyNonDedicated.changedEvents.length, 0);
  assert.equal(fuzzyNonDedicated.cancelledEvents.length, 0);
  assert.equal(fuzzyNonDedicated.hasSilentLedgerChanges, true);

  // 4. Already-started multi-day event flickering from expired back to active must NOT re-broadcast or duplicate ledger entry
  const expiredFlicker = diffEventsWithLedger({
    currentEvents: [{
      startDate: '2026-11-27',
      endDate: '2026-11-29',
      displayDate: '27-29/11',
      title: 'Παρνασσός',
      club: 'ΕΟΣ Ηλιούπολης',
      url: 'https://eosh.gr/expeditions/parnassos',
      difficulty: '2'
    }],
    ledger: {
      version: 1,
      updatedAt: '2026-11-27T11:17:00.000Z',
      events: [createLedgerEntry({
        startDate: '2026-11-27',
        endDate: '2026-11-29',
        displayDate: '27-29/11',
        title: 'Παρνασσός',
        club: 'ΕΟΣ Ηλιούπολης',
        url: 'https://eosh.gr/expeditions/parnassos',
        difficulty: '2'
      }, '2026-11-20T00:00:00.000Z', 'expired')]
    },
    statusData: { lastUpdated: '2026-11-27T21:23:00.000Z', logs: [{ club: 'ΕΟΣ Ηλιούπολης', status: 'success' }] },
    todayStr: '2026-11-27',
    nowIso: '2026-11-27T21:23:00.000Z'
  });
  assert.equal(expiredFlicker.addedEvents.length, 0);
  assert.equal(expiredFlicker.nextLedger.events.length, 1);
  assert.equal(expiredFlicker.nextLedger.events[0].status, 'active');
  assert.equal(expiredFlicker.nextLedger.events[0].firstNotifiedAt, '2026-11-20T00:00:00.000Z');

  // 5. Invalid endDate and endDate < startDate rejected by isValidUpcomingEvent & flagged by detectAnomalies
  const todayDate = new Date('2026-11-27');
  assert.equal(isValidUpcomingEvent({ startDate: '2026-12-10', endDate: '2026-12-32', title: 'Bad End', club: 'ΦΟΠ', url: 'https://fop.gr/' }, todayDate), false);
  assert.equal(isValidUpcomingEvent({ startDate: '2026-12-10', endDate: '2026-12-09', title: 'Inverted Range', club: 'ΦΟΠ', url: 'https://fop.gr/' }, todayDate), false);
  assert.equal(isValidUpcomingEvent({ startDate: '2026-12-10', endDate: '2026-12-12', title: 'Valid Range', club: 'ΦΟΠ', url: 'https://fop.gr/' }, todayDate), true);

  const dir = makeTempDir();
  try {
    const paths = {
      eventsFile: path.join(dir, 'events.json'),
      baselineFile: path.join(dir, 'health-baseline.json'),
      statusFile: path.join(dir, 'status.json'),
      clubHealthFile: path.join(dir, 'club-health.json'),
      linkConfigFile: path.join(dir, 'link-config.json'),
      linksMdFile: path.join(dir, 'LINKS.md'),
      currentHashesFile: path.join(dir, 'content-hashes.json'),
      oldHashesFile: path.join(dir, 'content-hashes-old.json'),
      reportFile: path.join(dir, 'anomaly_report.md')
    };
    fs.writeFileSync(paths.linkConfigFile, JSON.stringify({ 'ΠΟΑ': ['https://poa.gr/'], 'ΦΟΠ': ['https://fop.gr/'], 'ΦΟΝΙ': ['https://foni.org.gr/'] }));
    fs.writeFileSync(paths.baselineFile, JSON.stringify({}));
    fs.writeFileSync(paths.statusFile, JSON.stringify({
      lastUpdated: '2026-11-27T11:17:00.000Z',
      logs: [
        { club: 'ΠΟΑ', status: 'success', parsedCount: 1, preservedCount: 0, fetchFailed: false },
        { club: 'ΦΟΠ', status: 'success', parsedCount: 1, preservedCount: 0, fetchFailed: false },
        { club: 'ΦΟΝΙ', status: 'error', parsedCount: 0, preservedCount: 0, fetchFailed: true, fetchErrorSummary: 'HTTP 500' }
      ]
    }));
    fs.writeFileSync(paths.eventsFile, JSON.stringify([
      { startDate: '2026-12-10', endDate: '2026-12-32', title: 'Bad End POA', club: 'ΠΟΑ', url: 'https://poa.gr/' },
      { startDate: '2026-12-10', endDate: '2026-12-09', title: 'Inverted FOP', club: 'ΦΟΠ', url: 'https://fop.gr/' }
    ]));
    const r = detectAnomalies({ paths, todayStr: '2026-11-27' });
    assert.equal(r.clubHealth.clubs['ΠΟΑ'].status, 'parser_error');
    assert.ok(r.clubHealth.clubs['ΠΟΑ'].lastError.includes('Invalid endDate'));
    assert.equal(r.clubHealth.clubs['ΦΟΠ'].status, 'parser_error');
    assert.ok(r.clubHealth.clubs['ΦΟΠ'].lastError.includes('precedes startDate'));
    assert.equal(r.clubHealth.clubs['ΦΟΝΙ'].status, 'data_loss');
    assert.equal(r.clubHealth.clubs['ΦΟΝΙ'].recommendedAction, 'local_self_heal');

    // When ONLY fetch data_loss fails (no parser errors), anomaly report must recommend Mount Athens Self-Heal
    fs.writeFileSync(paths.eventsFile, JSON.stringify([
      { startDate: '2026-12-10', endDate: '2026-12-10', title: 'OK POA', club: 'ΠΟΑ', url: 'https://poa.gr/' },
      { startDate: '2026-12-10', endDate: '2026-12-10', title: 'OK FOP', club: 'ΦΟΠ', url: 'https://fop.gr/' }
    ]));
    const rDataLossOnly = detectAnomalies({ paths, todayStr: '2026-11-27' });
    assert.equal(rDataLossOnly.hasCriticalAnomalies, true);
    assert.ok(fs.readFileSync(paths.reportFile, 'utf-8').includes('Mount Athens Self-Heal'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: natural end-of-season schedule gap (0 upcoming + 0 active baseline + valid past events on HTTP 200) stays healthy without masking broken parsers', () => {
  const today = new Date('2026-12-14');
  const pastFoniEvents = [
    { startDate: '2026-12-06', endDate: '2026-12-06', displayDate: '6 Δεκε', title: 'Καμάρι – Παναγία η Κορφιώτισσα', club: 'ΦΟΝΙ', url: 'https://www.foni.org.gr/06-dekemvriou-2026/', difficulty: '1' },
    { startDate: '2026-12-13', endDate: '2026-12-13', displayDate: '13 Δεκε', title: 'Οι Λόφοι της Αθήνας', club: 'ΦΟΝΙ', url: 'https://www.foni.org.gr/13-dekemvriou-2026/', difficulty: '1, 2' }
  ];

  // 1. HTTP 200 + 2 valid past events + 0 upcoming in baseline -> healthy off-season (seasonEnded: true)
  const offSeason = resolveClubEventsWithFallback({
    club: 'ΦΟΝΙ',
    parsedList: pastFoniEvents,
    baselineEvents: pastFoniEvents,
    anyUrlFailed: false,
    today
  });
  assert.equal(offSeason.status, 'success');
  assert.equal(offSeason.events.length, 0);
  assert.equal(offSeason.meta.seasonEnded, true);
  assert.equal(offSeason.meta.pastParsedCount, 2);
  assert.equal(offSeason.meta.latestPastDate, '2026-12-13');

  // 2. Broken parser returning 0 total events (even with 0 active baseline) -> MUST STILL be error
  const brokenParser = resolveClubEventsWithFallback({
    club: 'ΦΟΝΙ',
    parsedList: [],
    baselineEvents: pastFoniEvents,
    anyUrlFailed: false,
    today
  });
  assert.equal(brokenParser.status, 'error');

  // 3. Fetch failure with only past events and 0 active baseline -> MUST STILL be error
  const fetchFailed = resolveClubEventsWithFallback({
    club: 'ΦΟΝΙ',
    parsedList: pastFoniEvents,
    baselineEvents: pastFoniEvents,
    anyUrlFailed: true,
    today
  });
  assert.equal(fetchFailed.status, 'error');

  // 4. detectAnomalies: seasonEnded with 0 upcoming baseline -> healthy + informational warning, 0 critical alerts
  const dir = makeTempDir();
  try {
    const paths = {
      eventsFile: path.join(dir, 'events.json'),
      baselineFile: path.join(dir, 'health-baseline.json'),
      statusFile: path.join(dir, 'status.json'),
      clubHealthFile: path.join(dir, 'club-health.json'),
      linkConfigFile: path.join(dir, 'link-config.json'),
      linksMdFile: path.join(dir, 'LINKS.md'),
      currentHashesFile: path.join(dir, 'content-hashes.json'),
      oldHashesFile: path.join(dir, 'content-hashes-old.json'),
      reportFile: path.join(dir, 'anomaly_report.md')
    };
    const fopUpcoming = [
      { startDate: '2026-12-20', endDate: '2026-12-20', displayDate: '20/12', title: 'Πάρνηθα', club: 'ΦΟΠ', url: 'https://fop.gr/', difficulty: '1' }
    ];
    fs.writeFileSync(paths.linkConfigFile, JSON.stringify({
      'ΦΟΝΙ': ['https://www.foni.org.gr/wp-json/wp/v2/posts?categories=59&per_page=25'],
      'ΦΟΠ': ['https://fop.gr/']
    }));
    fs.writeFileSync(paths.baselineFile, JSON.stringify({ 'ΦΟΝΙ': pastFoniEvents, 'ΦΟΠ': fopUpcoming }));
    fs.writeFileSync(paths.eventsFile, JSON.stringify(fopUpcoming));
    fs.writeFileSync(paths.statusFile, JSON.stringify({
      lastUpdated: '2026-12-14T06:31:38.075Z',
      logs: [
        { club: 'ΦΟΝΙ', status: 'success', parsedCount: 0, preservedCount: 0, totalCount: 0, fallback: 'none', fetchFailed: false, seasonEnded: true, pastParsedCount: 2, latestPastDate: '2026-12-13' },
        { club: 'ΦΟΠ', status: 'success', parsedCount: 1, preservedCount: 0, totalCount: 1, fallback: 'none', fetchFailed: false }
      ]
    }));

    const rOk = detectAnomalies({ paths, todayStr: '2026-12-14', nowIso: '2026-12-14T06:31:40.000Z' });
    assert.equal(rOk.hasCriticalAnomalies, false);
    assert.equal(rOk.clubHealth.overallStatus, 'healthy');
    assert.equal(rOk.clubHealth.degradedClubs.length, 0);
    assert.equal(rOk.clubHealth.clubs['ΦΟΝΙ'].status, 'healthy');
    assert.equal(rOk.clubHealth.clubs['ΦΟΝΙ'].pastParsedCount, 2);
    assert.equal(rOk.clubHealth.clubs['ΦΟΝΙ'].latestPastDate, '2026-12-13');
    assert.ok(rOk.warnings.some(w => w.includes('No Upcoming Events for ΦΟΝΙ')));
    assert.equal(fs.existsSync(paths.reportFile), false);

    // 5. If baseline STILL had upcoming events for ΦΟΝΙ, seasonEnded must NOT suppress critical alert
    fs.writeFileSync(paths.baselineFile, JSON.stringify({
      'ΦΟΝΙ': [{ startDate: '2027-01-10', endDate: '2027-01-10', displayDate: '10/1', title: 'Νέα Εξόρμηση', club: 'ΦΟΝΙ', url: 'https://www.foni.org.gr/new/', difficulty: '1' }],
      'ΦΟΠ': fopUpcoming
    }));
    const rDropped = detectAnomalies({ paths, todayStr: '2026-12-14', nowIso: '2026-12-14T06:35:00.000Z' });
    assert.equal(rDropped.hasCriticalAnomalies, true);
    assert.equal(rDropped.clubHealth.clubs['ΦΟΝΙ'].status, 'parser_error');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('send-notifications: retries transient fetch failed errors, surfaces err.cause, skips retry on 401, and tailors admin guidance', async () => {
  // 1. formatFetchError surfaces nested err.cause code and message
  const netErr = new TypeError('fetch failed', {
    cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
  });
  assert.equal(formatFetchError(netErr), 'fetch failed (ECONNRESET: read ECONNRESET)');
  assert.equal(formatFetchError(new Error('plain error')), 'plain error');

  // 2. Admin guidance distinguishes transient network/5xx errors from 401/403 auth errors
  const transientAlert = buildAdminHealthAlert({
    broadcastErrors: [{ channel: 'Telegram Channel', message: 'fetch failed (ECONNRESET: read ECONNRESET)' }],
    isScrapeRun: true
  });
  assert.ok(transientAlert[0].includes('προσωρινό σφάλμα δικτύου'));
  assert.ok(!transientAlert[0].includes('Έλεγξε το API token'));

  const authAlert = buildAdminHealthAlert({
    broadcastErrors: [{ channel: 'Telegram Channel', message: 'Telegram API error (401) for chat @c: Unauthorized' }],
    isScrapeRun: true
  });
  assert.ok(authAlert[0].includes('Έλεγξε το API token'));

  // 3. End-to-end: transient Telegram Channel failure on attempt 1 recovers on attempt 2; 401 fails fast without retry
  const dir = makeTempDir();
  try {
    const paths = {
      eventsFile: path.join(dir, 'events.json'),
      ledgerFile: path.join(dir, 'notified-events.json'),
      statusFile: path.join(dir, 'status.json'),
      clubHealthFile: path.join(dir, 'club-health.json'),
      anomalyReportFile: path.join(dir, 'anomaly_report.md'),
      localSummaryFile: path.join(dir, 'last_sync_summary.md')
    };
    const ev1 = {
      startDate: '2027-03-08', endDate: '2027-03-08', displayDate: '8/3',
      title: 'Μαυρηνόρα', club: 'ΕΠΟΣ Φυλής', url: 'https://eposfilis.gr/event/1/', difficulty: '1+'
    };
    const ev2 = {
      startDate: '2027-03-15', endDate: '2027-03-15', displayDate: '15/3',
      title: 'Πάρνηθα', club: 'ΕΠΟΣ Φυλής', url: 'https://eposfilis.gr/event/2/', difficulty: '1'
    };
    fs.writeFileSync(paths.eventsFile, JSON.stringify([ev1, ev2]));
    fs.writeFileSync(paths.ledgerFile, JSON.stringify({
      version: 1,
      updatedAt: '2026-12-17T00:00:00.000Z',
      events: [createLedgerEntry(ev1, '2026-12-17T00:00:00.000Z')]
    }));
    fs.writeFileSync(paths.statusFile, JSON.stringify({
      lastUpdated: '2026-12-17T17:16:00.000Z',
      logs: [{ club: 'ΕΠΟΣ Φυλής', status: 'success', parsedCount: 2, preservedCount: 0, fetchFailed: false }]
    }));
    fs.writeFileSync(paths.clubHealthFile, JSON.stringify({
      version: 1,
      lastProcessedStatusTimestamp: '2026-12-17T17:16:00.000Z',
      clubs: { 'ΕΠΟΣ Φυλής': { status: 'healthy' } }
    }));

    const baseEnv = {
      TELEGRAM_BOT_TOKEN: 'test-token',
      TELEGRAM_ADMIN_CHAT_ID: 'admin-123',
      TELEGRAM_CHANNEL_ID: '@test_channel',
      BUTTONDOWN_API_KEY: 'bd-key',
      IS_SCRAPE_RUN: 'true'
    };

    let channelAttempts = 0;
    const recoveredRes = await runNotifications({
      paths,
      env: baseEnv,
      argv: [],
      todayStr: '2026-12-17',
      retryDelaysMs: [0, 0],
      fetchImpl: async (url, opts) => {
        const body = JSON.parse(opts.body);
        if (body.chat_id === '@test_channel') {
          channelAttempts++;
          if (channelAttempts === 1) throw netErr;
        }
        return { ok: true, status: 200, text: async () => '{}' };
      }
    });
    assert.equal(channelAttempts, 2);
    assert.equal(recoveredRes.broadcastErrors.length, 0);
    assert.equal(recoveredRes.ledgerPersisted, true);

    // Reset ledger so ev2 is pending again, and verify 401 does NOT retry
    fs.writeFileSync(paths.ledgerFile, JSON.stringify({
      version: 1,
      updatedAt: '2026-12-17T00:00:00.000Z',
      events: [createLedgerEntry(ev1, '2026-12-17T00:00:00.000Z')]
    }));
    let authFailAttempts = 0;
    const authFailRes = await runNotifications({
      paths,
      env: baseEnv,
      argv: [],
      todayStr: '2026-12-17',
      retryDelaysMs: [0, 0],
      fetchImpl: async (url, opts) => {
        const body = JSON.parse(opts.body);
        if (body.chat_id === '@test_channel') {
          authFailAttempts++;
          return { ok: false, status: 401, text: async () => 'Unauthorized' };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      }
    });
    assert.equal(authFailAttempts, 1, '401 Unauthorized must fail fast without retrying');
    assert.equal(authFailRes.broadcastErrors.length, 1);
    assert.ok(authFailRes.broadcastErrors[0].message.includes('(401)'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fetch-raw relay fallback (3C): keeps direct fetch primary, recovers anti-bot 403 via relay, skips relay on 404, and preserves fallback on relay failure', async () => {
  // 1. Direct success -> relay never called
  let relayCalls = 0;
  const directOk = await fetchPage('https://poa.gr/index.php/programma/', 2, {
    retryDelayScaleMs: 0,
    relayUrl: 'https://relay.example.workers.dev',
    relayToken: 'secret-123',
    fetchImpl: async (url) => {
      if (String(url).includes('relay.example.workers.dev')) {
        relayCalls++;
      }
      return { ok: true, status: 200, text: async () => '<html><body>Κανονικό πρόγραμμα ΠΟΑ</body></html>' };
    }
  });
  assert.equal(directOk.success, true);
  assert.equal(directOk.viaRelay, undefined);
  assert.equal(relayCalls, 0);

  // 2. Direct Imunify360 splash page (HTTP 200 challenge -> 403) -> recovers via relay!
  let directCalls = 0;
  const recovered = await fetchPage('https://poa.gr/index.php/programma/', 2, {
    retryDelayScaleMs: 0,
    relayUrl: 'https://relay.example.workers.dev/',
    relayToken: 'secret-123',
    fetchImpl: async (url, opts) => {
      if (String(url).startsWith('https://relay.example.workers.dev/fetch?url=')) {
        assert.equal(opts.headers.Authorization, 'Bearer secret-123');
        return { ok: true, status: 200, text: async () => '<html><body>Πρόγραμμα Εξορμήσεων ΠΟΑ 2027</body></html>' };
      }
      directCalls++;
      return { ok: true, status: 200, text: async () => '<html><body>Περιμένετε μια στιγμή...</body></html>' };
    }
  });
  assert.equal(directCalls, 2, 'Must attempt normal direct retries before falling back to relay');
  assert.equal(recovered.success, true);
  assert.equal(recovered.viaRelay, true);
  assert.ok(recovered.html.includes('Πρόγραμμα Εξορμήσεων ΠΟΑ 2027'));

  // 3. Direct HTTP 404 -> must NOT call relay (real missing URL, not IP block)
  let relay404Calls = 0;
  const notFound = await fetchPage('https://aos.gr/retired-page/', 2, {
    retryDelayScaleMs: 0,
    relayUrl: 'https://relay.example.workers.dev',
    relayToken: 'secret-123',
    fetchImpl: async (url) => {
      if (String(url).includes('relay.example.workers.dev')) relay404Calls++;
      return { ok: false, status: 404, text: async () => 'Not found' };
    }
  });
  assert.equal(notFound.success, false);
  assert.equal(notFound.code, 404);
  assert.equal(relay404Calls, 0);

  // 4. Both direct and relay hit challenge -> preserves original direct failure status/code for detect-anomalies.js
  const bothBlocked = await fetchPage('https://www.foni.org.gr/wp-json/wp/v2/posts', 1, {
    retryDelayScaleMs: 0,
    relayUrl: 'https://relay.example.workers.dev',
    relayToken: 'secret-123',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => '<html><body>Περιμένε μια στιγμή</body></html>'
    })
  });
  assert.equal(bothBlocked.success, false);
  assert.equal(bothBlocked.code, 403);
  assert.equal(bothBlocked.status, 'Cloudflare / Anti-bot Challenge Detected');

  // 5. Missing relay credentials -> fetchViaRelay returns null safely
  const noConfig = await fetchViaRelay('https://poa.gr/', { relayUrl: '', relayToken: '' });
  assert.equal(noConfig, null);
});

test('local-catchup-heal (3A): heals Run 1/2 and Run 2/2 fetch blocks while protecting dirty worktrees and skipping parser errors', () => {
  // 1. Healthy remote -> skip
  const healthy = shouldRunLocalCatchupHeal({
    branch: 'main',
    trackedPorcelain: '',
    localHead: 'abc',
    mergeBase: 'abc',
    remoteClubHealth: {
      degradedClubs: [],
      clubs: {
        'ΠΟΑ': { status: 'healthy' },
        'ΦΟΝΙ': { status: 'healthy' }
      }
    }
  });
  assert.equal(healthy.shouldHeal, false);
  assert.ok(healthy.reason.includes('All 8 clubs healthy'));

  // 2. Run 1/2 transient_fallback -> heal proactively before escalation!
  const run1 = shouldRunLocalCatchupHeal({
    branch: 'main',
    trackedPorcelain: '',
    localHead: 'abc',
    mergeBase: 'abc',
    remoteClubHealth: {
      degradedClubs: ['ΠΟΑ', 'ΕΟΣ Αθηνών', 'ΦΟΝΙ'],
      clubs: {
        'ΠΟΑ': { status: 'transient_fallback', consecutiveFetchFallbacks: 1 },
        'ΕΟΣ Αθηνών': { status: 'transient_fallback', consecutiveFetchFallbacks: 1 },
        'ΦΟΝΙ': { status: 'transient_fallback', consecutiveFetchFallbacks: 1 },
        'ΑΟΣ': { status: 'healthy' }
      }
    }
  });
  assert.equal(run1.shouldHeal, true);
  assert.deepEqual(run1.blockedClubs, ['ΠΟΑ', 'ΕΟΣ Αθηνών', 'ΦΟΝΙ']);

  // 3. Run 2/2 critical_fallback + fetch data_loss -> heal
  assert.deepEqual(
    findFetchBlockedClubs({
      clubs: {
        'ΠΟΑ': { status: 'critical_fallback', recommendedAction: 'local_self_heal' },
        'ΦΟΝΙ': { status: 'data_loss', recommendedAction: 'local_self_heal' },
        'ΑΟΣ': { status: 'parser_error', recommendedAction: 'fix_parser_or_url' }
      }
    }),
    ['ΠΟΑ', 'ΦΟΝΙ']
  );

  // 4. Pure HTTP 200 parser_error or event_drop -> skip residential scrape
  const parserOnly = shouldRunLocalCatchupHeal({
    branch: 'main',
    trackedPorcelain: '',
    localHead: 'abc',
    mergeBase: 'abc',
    remoteClubHealth: {
      degradedClubs: ['ΑΟΣ'],
      clubs: {
        'ΑΟΣ': { status: 'parser_error', recommendedAction: 'fix_parser_or_url' }
      }
    }
  });
  assert.equal(parserOnly.shouldHeal, false);
  assert.ok(parserOnly.reason.includes('parser/baseline review'));

  // 5. Dirty tracked files, feature branch, or unpushed commits -> skip safely
  assert.equal(
    shouldRunLocalCatchupHeal({
      branch: 'feature/test',
      trackedPorcelain: '',
      localHead: 'abc',
      mergeBase: 'abc',
      remoteClubHealth: { clubs: { 'ΠΟΑ': { status: 'transient_fallback' } } }
    }).shouldHeal,
    false
  );
  assert.equal(
    shouldRunLocalCatchupHeal({
      branch: 'main',
      trackedPorcelain: ' M scripts/parse-events.js\n',
      localHead: 'abc',
      mergeBase: 'abc',
      remoteClubHealth: { clubs: { 'ΠΟΑ': { status: 'transient_fallback' } } }
    }).shouldHeal,
    false
  );
  assert.equal(
    shouldRunLocalCatchupHeal({
      branch: 'main',
      trackedPorcelain: '',
      localHead: 'ahead123',
      mergeBase: 'base000',
      remoteClubHealth: { clubs: { 'ΠΟΑ': { status: 'transient_fallback' } } }
    }).shouldHeal,
    false
  );
});
