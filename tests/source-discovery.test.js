import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeAosProgramUrl,
  extractAosProgramLinksFromHtml,
  extractAosProgramLinksFromPagesApi
} from '../scripts/fetch-raw.js';
import { buildDiscoveredSources } from '../scripts/parse-events.js';
import { buildNewSourceAlert } from '../scripts/send-notifications.js';

test('normalizeAosProgramUrl: keeps program pages, strips fragments/query, rejects others', () => {
  assert.equal(normalizeAosProgramUrl('https://aos.gr/programma-exormiseon-2027'), 'https://aos.gr/programma-exormiseon-2027/');
  assert.equal(normalizeAosProgramUrl('https://aos.gr/programma-exormiseon-2027/#feb?x=1'), 'https://aos.gr/programma-exormiseon-2027/');
  assert.equal(normalizeAosProgramUrl('https://aos.gr/programma-x/?utm=1'), 'https://aos.gr/programma-x/');
  assert.equal(normalizeAosProgramUrl('https://aos.gr/tag/programma-x/'), null);
  assert.equal(normalizeAosProgramUrl('https://aos.gr/kyriaki-20-dekemvriou/'), null);
  assert.equal(normalizeAosProgramUrl(undefined), null);
});

test('extractAosProgramLinksFromHtml: finds unique program links on the current page', () => {
  const html = `
    <a href="https://aos.gr/programma-exormiseon-2027/">Πρόγραμμα 2027</a>
    <a href="https://aos.gr/programma-exormiseon-2027/#feb">Φεβρουάριος</a>
    <a href="https://aos.gr/kyriaki-20-dekemvriou-ymittos/">Λεπτομέρειες</a>`;
  assert.deepEqual(extractAosProgramLinksFromHtml(html), ['https://aos.gr/programma-exormiseon-2027/']);
});

test('extractAosProgramLinksFromPagesApi: keeps current/future program pages only', () => {
  const now = new Date('2026-12-17T08:00:00Z');
  const pages = [
    { slug: 'programma-exormiseon-2027', link: 'https://aos.gr/programma-exormiseon-2027/', modified: '2026-12-14T16:16:32' },
    { slug: 'programma-exormiseon-ianouarios-2026-septemvrios-2026', link: 'https://aos.gr/programma-exormiseon-ianouarios-2026-septemvrios-2026/', modified: '2026-11-20T17:28:10' },
    { slug: 'programma-exormiseon-2025-2026', link: 'https://aos.gr/programma-exormiseon-2025-2026/', modified: '2025-11-13T11:12:05' },
    { slug: 'programma-exormiseon-dekemvriou-2025', link: 'https://aos.gr/programma-exormiseon-dekemvriou-2025/', modified: '2025-11-16T10:57:20' },
    { slug: 'scholi-oreivasias-archarion-cheimonas-anoixi-2027', link: 'https://aos.gr/scholi-oreivasias-archarion-cheimonas-anoixi-2027/', modified: '2026-11-16T11:27:29' }
  ];
  assert.deepEqual(extractAosProgramLinksFromPagesApi(JSON.stringify(pages), 2026, now), [
    'https://aos.gr/programma-exormiseon-2027/',
    'https://aos.gr/programma-exormiseon-ianouarios-2026-septemvrios-2026/'
  ]);
  assert.deepEqual(extractAosProgramLinksFromPagesApi(pages, 2027, new Date('2027-01-05T00:00:00Z')), ['https://aos.gr/programma-exormiseon-2027/']);
  assert.deepEqual(extractAosProgramLinksFromPagesApi('<html>not json</html>', 2026), []);
  assert.deepEqual(extractAosProgramLinksFromPagesApi({ code: 'rest_error' }, 2026), []);
});

test('buildDiscoveredSources: lists only discovered URLs and preserves firstSeenAt', () => {
  const fetchReport = {
    'https://aos.gr/trechouses/': { success: true },
    'https://aos.gr/programma-exormiseon-2028/': { success: true, discovered: true, discoveredVia: 'aos-wp-pages-api' }
  };
  const clubUrls = { 'ΑΟΣ': ['https://aos.gr/trechouses/', 'https://aos.gr/programma-exormiseon-2028/'] };

  const first = buildDiscoveredSources(fetchReport, clubUrls, [], '2027-12-10T10:00:00.000Z');
  assert.deepEqual(first, [{
    url: 'https://aos.gr/programma-exormiseon-2028/',
    club: 'ΑΟΣ',
    via: 'aos-wp-pages-api',
    fetched: true,
    firstSeenAt: '2027-12-10T10:00:00.000Z'
  }]);

  const second = buildDiscoveredSources(fetchReport, clubUrls, first, '2027-12-10T22:00:00.000Z');
  assert.equal(second[0].firstSeenAt, '2027-12-10T10:00:00.000Z');
  assert.deepEqual(buildDiscoveredSources(null, clubUrls, [], 'x'), []);
});

test('buildNewSourceAlert: alerts once, on the run where the source first appears', () => {
  const source = { url: 'https://aos.gr/programma-exormiseon-2028/', club: 'ΑΟΣ', via: 'aos-wp-pages-api', fetched: true, firstSeenAt: '2027-12-10T10:00:00.000Z' };

  const fresh = buildNewSourceAlert({ statusData: { lastUpdated: '2027-12-10T10:00:00.000Z', discoveredSources: [source] }, runUrl: 'https://github.com/x/y/actions/runs/1' });
  assert.ok(Array.isArray(fresh) && fresh.length === 1);
  assert.ok(fresh[0].includes('programma-exormiseon-2028'));
  assert.ok(fresh[0].includes('LINKS.md'));

  assert.equal(buildNewSourceAlert({ statusData: { lastUpdated: '2027-12-10T22:00:00.000Z', discoveredSources: [source] } }), null);
  assert.equal(buildNewSourceAlert({ statusData: { lastUpdated: '2027-12-10T10:00:00.000Z' } }), null);
  assert.equal(buildNewSourceAlert({}), null);
});
