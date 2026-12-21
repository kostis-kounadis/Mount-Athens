import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cleanHtml } from '../scripts/extract-text.js';
import {
  extractAosDifficulty,
  parseAos,
  deduplicateEvents
} from '../scripts/parse-events.js';

function makeTempDir(prefix = 'mount-athens-aos-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('extractAosDifficulty: handles inline, multi-team, parenthetical grades, and avoids numeric distances', () => {
  assert.equal(extractAosDifficulty('Ω.Π.: 5-6, Β.Δ.: 1, Υ.Δ.: +600, Απόσταση: 9χιλ'), '1');
  assert.equal(extractAosDifficulty('Ω.Π.: 5, Β.Δ.: 5 ή 6, Υ.Δ.: 500'), '5, 6');
  assert.equal(extractAosDifficulty('Ω.Π.: 8-11, Β.Δ.: 2+ (χωρίς χιόνι) ή 6 (με χιόνι) , Υ.Δ.: +-1000'), '2+, 6');
  assert.equal(extractAosDifficulty('Α ομάδα ... Β.Δ.: 1\nΒ ομάδα ... Β.Δ.: 5'), '1, 5');
  assert.equal(extractAosDifficulty('Β.Δ.: 1, 8,5χλμ'), '1');
  assert.equal(extractAosDifficulty('Β.Δ.: 1 / Υ.Δ.: 408μ.'), '1');
  assert.equal(extractAosDifficulty('Αρχηγοί: Κώστας Λαφογιάννης'), '');
});

test('parseAos: extracts word-month grades, scopes per-file URLs, and stops before next event', () => {
  const dir = makeTempDir();
  try {
    const url2026 = 'https://aos.gr/programma-exormiseon-ianouarios-2026-septemvrios-2026/';
    const url2027 = 'https://aos.gr/programma-exormiseon-2027/';

    // 2026 archive HTML contains an Erymanthos link that must NOT leak onto the 2027 Erymanthos trip
    fs.writeFileSync(
      path.join(dir, 'aos_gr_programma-exormiseon-ianouarios-2026-septemvrios-2026.html'),
      `<p><strong>07-08/03/26 Ερύμανθος: Κορυφή Δόντι &amp; Τρεις Γυναίκες</strong></p>
       <p><a href="https://aos.gr/07-03-08-03-26-erymanthos-koryfi-donti-treis-gynaikes/">Λεπτομέρειες</a></p>`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'aos_gr_programma-exormiseon-ianouarios-2026-septemvrios-2026.txt'),
      '',
      'utf-8'
    );

    fs.writeFileSync(
      path.join(dir, 'aos_gr_programma-exormiseon-2027.html'),
      '<html><body><p>Πρόγραμμα αναβάσεων 2027</p></body></html>',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dir, 'aos_gr_programma-exormiseon-2027.txt'),
      [
        'Ιανουάριος',
        'Κυριακή 24 Ιανουαρίου 2027',
        'Δίρφυ Ευβοίας – 2 Ομάδες.',
        'Α ομάδα πεζοπορική.',
        'Ω.Π.: 5, Β.Δ.: 1, Υ.Δ.: +-640',
        'Β ομάδα ορειβατική.',
        'Ω.Π.: 7, Β.Δ.: 5, Υ.Δ.: +-850',
        'Σάββατο 30 & Κυριακή 31 Ιανουαρίου 2027',
        'Χειμερινός Ερύμανθος – Κορυφή Δόντι και Τρεις Γυναίκες',
        'Μετακίνηση με ΙΧ.',
        'Ω.Π.: 8-11, Β.Δ.: 2+ (χωρίς χιόνι) ή 6 (με χιόνι) , Υ.Δ.: +-1000',
        'Κυριακή 31 Ιανουαρίου 2027',
        'Climbing Bus',
        'Το πεδίο θα ανακοινωθεί.',
        'ΦΕΒΡΟΥΑΡΙΟΣ 2027',
        'Κυριακή 07 Φεβρουαρίου 2027',
        'Πεζοπορία από το καταφύγιο του Κιθαιρώνα προς τις κορυφές',
        'Ω.Π.: 4-5, Β.Δ.: 1, Υ.Δ.: +-400'
      ].join('\n'),
      'utf-8'
    );

    const events = parseAos([url2026, url2027], dir);
    const byTitle = new Map(events.map(e => [e.title, e]));

    assert.equal(byTitle.get('Δίρφυ Ευβοίας – 2 Ομάδες')?.difficulty, '1, 5');
    assert.equal(byTitle.get('Χειμερινός Ερύμανθος – Κορυφή Δόντι και Τρεις Γυναίκες')?.difficulty, '2+, 6');
    assert.ok(
      byTitle.get('Χειμερινός Ερύμανθος – Κορυφή Δόντι και Τρεις Γυναίκες')?.url.startsWith(`${url2027}#:~:text=`),
      '2027 trip must fall back to the 2027 program URL rather than inheriting a 2026 Erymanthos link'
    );
    assert.equal(byTitle.get('Climbing Bus')?.difficulty, '');
    assert.equal(byTitle.get('Πεζοπορία από το καταφύγιο του Κιθαιρώνα προς τις κορυφές')?.difficulty, '1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deduplicateEvents: keeps distinct same-day hikes sharing one word while merging inflection variants', () => {
  const input = [
    {
      startDate: '2027-02-14',
      endDate: '2027-02-14',
      displayDate: '14/2',
      title: 'Ξεροβούνι Ευβοίας',
      club: 'ΑΟΣ',
      url: 'https://aos.gr/programma-exormiseon-2027/#:~:text=1',
      difficulty: '5, 6'
    },
    {
      startDate: '2027-02-14',
      endDate: '2027-02-14',
      displayDate: '14/2',
      title: 'Συντήρηση μονοπατιού Λάκκα Τσαούση κορφή Ξεροβούνι Πάρνηθας',
      club: 'ΑΟΣ',
      url: 'https://aos.gr/programma-exormiseon-2027/#:~:text=2',
      difficulty: ''
    },
    {
      startDate: '2026-12-20',
      endDate: '2026-12-20',
      displayDate: '20/12',
      title: 'Υμηττός – Δρακόσπιτο',
      club: 'ΑΟΣ',
      url: 'https://aos.gr/kyriaki-20-dekemvriou-ymittos-drakospito/',
      difficulty: '1'
    },
    {
      startDate: '2026-12-20',
      endDate: '2026-12-20',
      displayDate: '20/12',
      title: 'Υμηττός – Δρακόσπιτα',
      club: 'ΑΟΣ',
      url: 'https://aos.gr/programma-exormiseon-ianouarios-2026-septemvrios-2026/#:~:text=x',
      difficulty: ''
    }
  ];

  const deduped = deduplicateEvents(input);
  assert.equal(deduped.length, 3);
  assert.ok(deduped.some(e => e.title === 'Ξεροβούνι Ευβοίας' && e.difficulty === '5, 6'));
  assert.ok(deduped.some(e => e.title === 'Συντήρηση μονοπατιού Λάκκα Τσαούση κορφή Ξεροβούνι Πάρνηθας'));
  assert.equal(deduped.filter(e => e.startDate === '2026-12-20').length, 1);
});

test('cleanHtml and parseAos: ignore AOS post header publish date and category pills', () => {
  const html = `
    <div id="loop-meta">
      <div class="entry-header">
        <h1 class="loop-title">Πρόγραμμα πεζοποριών και αναβάσεων</h1>
        <div class="entry-byline">
          <div class="entry-byline-block entry-byline-date">
            <time class="entry-published updated" datetime="2026-12-21T15:25:27+02:00">21 Δεκεμβρίου 2026</time>
          </div>
          <div class="entry-byline-block entry-byline-cats">
            <a href="https://aos.gr/category/oreivasia/" rel="category tag">Ορειβασία</a>
            <a href="https://aos.gr/category/pezoporia/" rel="category tag">Πεζοπορία</a>
          </div>
        </div>
      </div>
    </div>
    <article><div class="entry-content"><p>Κυριακή 17 Ιανουαρίου 2027</p><p>Πεντέλη – Διόνυσος</p></div></article>`;

  const cleaned = cleanHtml(html);
  assert.equal(cleaned.includes('21 Δεκεμβρίου 2026'), false);
  assert.equal(cleaned.includes('Ορειβασία Πεζοπορία'), false);
  assert.equal(cleaned.includes('Πεντέλη – Διόνυσος'), true);

  // Defense in depth: even if byline text appears directly in .txt, parseAos rejects category-only titles
  const dir = makeTempDir();
  try {
    const url = 'https://aos.gr/trechouses-kai-eperchomenes-anavaseis-kai-ekdiloseis/';
    fs.writeFileSync(path.join(dir, 'aos_gr_trechouses-kai-eperchomenes-anavaseis-kai-ekdiloseis.html'), html, 'utf-8');
    fs.writeFileSync(
      path.join(dir, 'aos_gr_trechouses-kai-eperchomenes-anavaseis-kai-ekdiloseis.txt'),
      [
        'Πρόγραμμα πεζοποριών και αναβάσεων',
        '21 Δεκεμβρίου 2026',
        'Ορειβασία Πεζοπορία',
        'Τρέχουσες και επερχόμενες πεζοπορίες και αναβάσεις. Δηλώσεις συμμετοχής.',
        'Κυριακή 17 Ιανουαρίου 2027',
        'Πεντέλη – Διόνυσος'
      ].join('\n'),
      'utf-8'
    );

    const events = parseAos([url], dir);
    assert.equal(events.some(e => e.title.includes('Ορειβασία')), false);
    assert.equal(events.some(e => e.startDate === '2026-12-21'), false);
    assert.equal(events.some(e => e.title === 'Πεντέλη – Διόνυσος' && e.startDate === '2027-01-17'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
