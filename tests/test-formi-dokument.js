/* ══════════════════════════════════════════════════════════════════════
   FORMI LIEST DOKUMENTE (Runde 313, 8.12.2026)

   Aus dem Betrieb: „kann thomas auch dokumente hochladen dass formi das
   direkt einlesen kann und daraus lernen kann".

   Geprüft (Attrappe, keine echte KI):
    1. „Lies ein Dokument ein" → Karte „Dokument einlesen" — ohne KI.
    2. Word (.docx, hier im Test gebaut): das GERÄT liest den Text aus und
       schickt { name, text } an gehirnDokument — keine Datei.
    3. Liste: alle Einträge vorausgewählt, abwählen ändert den Knopf
       („2 Einträge Formi beibringen"), Thema änderbar.
    4. Abschicken → gehirnWissen 'vorschlagen' mit eintraege (nur die
       gewählten, mit Änderung) und quelle = Dateiname; Karte „Erledigt".
    5. PDF über „Formi lernt" → { name, datei: data:application/pdf… }.
    6. Nichts gefunden / Fehler werden gesagt, nicht verschluckt.
    7. Gegenproben: Fragen nach einem PDF und „Merk dir …" laufen NICHT
       in die Dokumentkarte.
    8. Mitarbeiter: kein Einlesen (weder Satz noch Knopf).
    9. Trefferflächen ≥ 44 × 44, im Bild — 320 / 390 / 430 / 820 / 1280 /
       1440 / 1920, normal und kompakt.
   ══════════════════════════════════════════════════════════════════ */
const { chromium } = require('playwright');
const zlib = require('zlib');
const CHROME = process.env.CHROME || '/opt/pw-browsers/chromium';
const APP = process.env.APP || 'http://127.0.0.1:8765/index.html';
const SP = __dirname;

let gut = 0, schlecht = 0;
function pruefe(was, bedingung, hinweis) {
  if (bedingung) { gut++; console.log('  ✓ ' + was); }
  else { schlecht++; console.log('  ✗ ' + was + (hinweis ? '  — ' + hinweis : '')); }
}

/* Eine kleine, echte .docx: ZIP mit [Content_Types].xml (gespeichert) und
   word/document.xml (deflate) — so wie Word sie schreibt. */
function crc32(buf) {
  let c, crc = 0xFFFFFFFF;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xFF;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function zip(dateien) {
  const lokal = [], zentral = [];
  let pos = 0;
  for (const d of dateien) {
    const name = Buffer.from(d.name), roh = Buffer.from(d.inhalt, 'utf8');
    const daten = d.deflate ? zlib.deflateRawSync(roh) : roh;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(d.deflate ? 8 : 0, 8);
    h.writeUInt32LE(crc32(roh), 14); h.writeUInt32LE(daten.length, 18); h.writeUInt32LE(roh.length, 22); h.writeUInt16LE(name.length, 26);
    const z = Buffer.alloc(46);
    z.writeUInt32LE(0x02014b50, 0); z.writeUInt16LE(20, 4); z.writeUInt16LE(20, 6); z.writeUInt16LE(d.deflate ? 8 : 0, 10);
    z.writeUInt32LE(crc32(roh), 16); z.writeUInt32LE(daten.length, 20); z.writeUInt32LE(roh.length, 24); z.writeUInt16LE(name.length, 28); z.writeUInt32LE(pos, 42);
    lokal.push(h, name, daten); zentral.push(z, name);
    pos += 30 + name.length + daten.length;
  }
  const zb = Buffer.concat(zentral), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(dateien.length, 8); e.writeUInt16LE(dateien.length, 10);
  e.writeUInt32LE(zb.length, 12); e.writeUInt32LE(pos, 16);
  return Buffer.concat([...lokal, zb, e]);
}
const DOCX = zip([
  { name: '[Content_Types].xml', inhalt: '<?xml version="1.0"?><Types/>' },
  { name: 'word/document.xml', deflate: true, inhalt: '<?xml version="1.0"?><w:document><w:body>' +
    '<w:p><w:r><w:t>Chipkarte programmieren</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>1. Karte auf das Lesegerät legen &amp; warten</w:t></w:r><w:r><w:br/><w:t>2. Programm wählen</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>Westen nach jedem Training mit Schonprogramm waschen.</w:t></w:r></w:p>' +
    '</w:body></w:document>' }
]);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

const EINTRAEGE = [
  { thema: 'Chipkarte programmieren', inhalt: '1. Karte auf das Lesegerät legen\n2. Programm wählen', kategorie: 'Training & EMS' },
  { thema: 'Westen waschen', inhalt: 'Nach jedem Training mit Schonprogramm waschen.', kategorie: 'Geräte & Hygiene' },
  { thema: 'Lesegerät laden', inhalt: 'Das Lesegerät über Nacht an die Steckdose.', kategorie: 'Geräte & Hygiene' }
];

async function oeffne(b, w, h, stub) {
  const ctx = await b.newContext({ viewport: { width: w, height: h }, serviceWorkers: 'block' });
  const p = await ctx.newPage();
  p._fehler = [];
  p.on('pageerror', e => p._fehler.push(e.message.slice(0, 160)));
  await p.route('**://www.gstatic.com/**', r => r.abort());
  await p.route('**script.google.com/**', r => r.fulfill({ status: 200, body: 'ok' }));
  await p.addInitScript(() => { window.__aufrufe = []; });
  await p.addInitScript({ path: SP + '/' + (stub || 'stub-chef.js') });
  await p.goto(APP, { waitUntil: 'domcontentloaded' });
  await p.waitForFunction(() => !!document.querySelector('#app.show'), null, { timeout: 15000 });
  await p.waitForTimeout(800);
  await p.evaluate((eintraege) => {
    const mit = (name, fn) => { window.__antwort = window.__antwort || {}; window.__antwort[name] = (d) => { window.__aufrufe.push({ name, data: d }); return fn(d); }; };
    window.__dokAntwort = () => Promise.resolve({ data: { titel: 'Handbuch', eintraege } });
    mit('gehirnAktion', () => Promise.resolve({ data: { art: 'frage', antwort: 'Antwort der KI.', abgedeckt: true } }));
    mit('gehirnFrage', () => Promise.resolve({ data: { ok: true, antwort: 'ok' } }));
    mit('gehirnDokument', (d) => window.__dokAntwort(d));
    mit('gehirnWissen', (d) => Promise.resolve({ data: d.art === 'liste' ? { liste: [], anzahl: 0 } : { ok: true, neu: (d.eintraege || [1]).length } }));
  }, EINTRAEGE);
  p._ctx = ctx;
  return p;
}
async function formiSeite(p) {
  await p.evaluate(async () => {
    const lade = document.getElementById('allesLade');
    if (lade.hidden) document.getElementById('bereichKopf').click();
    for (let i = 0; i < 50 && !document.querySelector('#allesLadeInhalt .al-zeile'); i++) await new Promise(r => setTimeout(r, 100));
    const z = document.querySelector('#allesLadeInhalt [data-alles="gehirn"]');
    if (z) z.click();
  });
  await p.waitForSelector('#view-gehirn.show', { timeout: 5000 });
  await p.waitForTimeout(400);
}
async function sage(p, text) {
  await p.fill('#gehirnFeld', text);
  await p.click('#gehirnFragen');
  await p.waitForTimeout(400);
}
async function waehle(p, sel, datei) {
  const [fc] = await Promise.all([p.waitForEvent('filechooser', { timeout: 4000 }), p.evaluate((s) => document.querySelector(s).click(), sel)]);
  await fc.setFiles(datei);
  await p.waitForTimeout(600);
}
const KARTE = '#gehirnVerlauf .gd-karte';
const letzteKarte = (p) => p.evaluate(() => {
  const l = document.querySelectorAll('#gehirnVerlauf .gd-karte'), c = l[l.length - 1];
  if (!c) return null;
  return { text: c.parentElement ? c.previousElementSibling && c.previousElementSibling.textContent : '', inhalt: c.textContent,
    zeilen: c.querySelectorAll('.gd-zeile').length, an: c.querySelectorAll('[data-gdhaken]:checked').length,
    knopf: (c.querySelector('[data-ganlegen]') || {}).textContent || '', datei: !!c.querySelector('[data-gddatei]'), fertig: c.classList.contains('gv-fertig') };
});
const TREFFER = (sel) => {
  const el = document.querySelector(sel);
  if (!el || !el.getClientRects().length) return { w: 0, h: 0, imBild: false, fehlt: true };
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const trifft = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === el || el.contains(t)); };
  if (!trifft(cx, cy)) return { w: 0, h: 0, imBild: false, verdeckt: true };
  let o = cy, u = cy, l = cx, re = cx;
  while (o > 0 && trifft(cx, o - 1)) o--;
  while (u < innerHeight - 1 && trifft(cx, u + 1)) u++;
  while (l > 0 && trifft(l - 1, cy)) l--;
  while (re < innerWidth - 1 && trifft(re + 1, cy)) re++;
  return { w: Math.round(re - l + 1), h: Math.round(u - o + 1), imBild: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight };
};

(async () => {
  const b = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    console.log('\n── 1–4 Leitung: Word-Datei einlesen, prüfen, beibringen ──');
    {
      const p = await oeffne(b, 1440, 900);
      await formiSeite(p);
      await sage(p, 'Lies ein Dokument ein');
      let k = await letzteKarte(p);
      const ki = await p.evaluate(() => window.__aufrufe.filter(a => a.name === 'gehirnAktion').length);
      pruefe('„Lies ein Dokument ein" → Karte mit „Dokument auswählen"', k && k.datei && /Dokument auswählen/.test(k.inhalt), JSON.stringify(k));
      pruefe('… ohne KI-Aufruf', ki === 0, 'gehirnAktion ' + ki);
      await waehle(p, KARTE + ' [data-gddatei]', { name: 'Chipkarten-Handbuch.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: DOCX });
      const auf = await p.evaluate(() => window.__aufrufe.filter(a => a.name === 'gehirnDokument').map(a => a.data));
      pruefe('Word: genau ein Aufruf gehirnDokument mit Name', auf.length === 1 && auf[0].name === 'Chipkarten-Handbuch.docx', JSON.stringify(auf).slice(0, 200));
      const t = (auf[0] && auf[0].text) || '';
      pruefe('Word: das Gerät liest den Text (Absätze, Zeilenumbruch, &amp;)', /Chipkarte programmieren\n1\. Karte auf das Lesegerät legen & warten\n2\. Programm wählen\nWesten nach jedem/.test(t), JSON.stringify(t));
      pruefe('Word: keine Datei hochgeschickt', auf[0] && !('datei' in auf[0]));
      k = await letzteKarte(p);
      pruefe('Liste: 3 Einträge, alle ausgewählt', k && k.zeilen === 3 && k.an === 3, JSON.stringify(k));
      pruefe('Knopf „3 Einträge Formi beibringen"', k && k.knopf.trim() === '3 Einträge Formi beibringen', k && k.knopf);
      pruefe('Text sagt, wie viel drinsteht', k && /„Chipkarten-Handbuch\.docx" stehen 3 Dinge/.test(k.text), k && k.text);
      await p.click(KARTE + ' label[for$="_2"]');
      k = await letzteKarte(p);
      pruefe('Abwählen → „2 Einträge Formi beibringen"', k.an === 2 && k.knopf.trim() === '2 Einträge Formi beibringen', JSON.stringify(k));
      await p.click(KARTE + ' .gd-eintrag:first-child summary');
      await p.fill(KARTE + ' [data-gdfeld$="|0|thema"]', 'Chipkarte neu programmieren');
      const titel = await p.textContent(KARTE + ' [data-gdtitel$="|0"]');
      pruefe('Thema ändern → Zeile zeigt es sofort', titel === 'Chipkarte neu programmieren', titel);
      await p.click(KARTE + ' [data-ganlegen]');
      await p.waitForTimeout(500);
      const w = await p.evaluate(() => window.__aufrufe.filter(a => a.name === 'gehirnWissen' && a.data.art === 'vorschlagen').map(a => a.data));
      pruefe('gehirnWissen „vorschlagen" mit 2 Einträgen', w.length === 1 && w[0].eintraege.length === 2, JSON.stringify(w).slice(0, 300));
      pruefe('… Quelle = Dateiname (für „Alle aus … übernehmen")', w[0] && w[0].quelle === 'Chipkarten-Handbuch.docx', w[0] && w[0].quelle);
      pruefe('… mit der Änderung und ohne den abgewählten', w[0] && w[0].eintraege[0].thema === 'Chipkarte neu programmieren' && !w[0].eintraege.some(e => e.thema === 'Lesegerät laden') && w[0].eintraege[1].kategorie === 'Geräte & Hygiene');
      k = await letzteKarte(p);
      pruefe('Karte „Erledigt": 2 Einträge liegen in „Formi lernt"', k.fertig && /2 Einträge liegen jetzt in „Formi lernt"/.test(k.inhalt), k.inhalt);
      pruefe('Wissenskarte der Leitung hat „Einlesen"', await (async () => { await sage(p, 'Formi etwas beibringen'); return p.evaluate(() => { const l = document.querySelectorAll('#gehirnVerlauf .gw-karte'); return !!l[l.length - 1].querySelector('[data-gddatei="-1"]'); }); })());
      pruefe('keine Seitenfehler', !p._fehler.length, p._fehler.join(' | '));
      await p._ctx.close();
    }

    console.log('\n── 5–6 PDF über „Formi lernt", leer, Fehler ──');
    {
      const p = await oeffne(b, 1280, 800);
      await formiSeite(p);
      await p.waitForSelector('#gehirnLernt [data-gldok]', { timeout: 4000 });
      await waehle(p, '#gehirnLernt [data-gldok]', { name: 'Hygieneplan.pdf', mimeType: 'application/pdf', buffer: PDF });
      const auf = await p.evaluate(() => window.__aufrufe.filter(a => a.name === 'gehirnDokument').map(a => ({ name: a.data.name, datei: String(a.data.datei || '').slice(0, 40), text: a.data.text })));
      pruefe('PDF: { name, datei } als data:application/pdf;base64', auf.length === 1 && auf[0].name === 'Hygieneplan.pdf' && auf[0].datei.startsWith('data:application/pdf;base64,') && auf[0].text === undefined, JSON.stringify(auf));
      let k = await letzteKarte(p);
      pruefe('PDF: Karte erscheint im Gespräch mit der Liste', k && k.zeilen === 3, JSON.stringify(k));
      await p.evaluate(() => { window.__dokAntwort = () => Promise.resolve({ data: { titel: '', eintraege: [] } }); });
      await waehle(p, KARTE + ' [data-gddatei]', { name: 'Leer.txt', mimeType: 'text/plain', buffer: Buffer.from('Nur ein kurzer Text ohne Nutzen für das Team, aber lang genug.') });
      k = await letzteKarte(p);
      pruefe('Nichts gefunden → wird gesagt, „Anderes Dokument" bleibt', k && /nichts gefunden/.test(k.text) && k.datei, JSON.stringify(k));
      await p.evaluate(() => { window.__dokAntwort = () => Promise.reject(Object.assign(new Error('PDFs und Fotos kann Formi gerade nicht lesen. Als Word-Datei (.docx) oder Text geht es.'), { code: 'functions/unavailable' })); });
      await waehle(p, KARTE + ' [data-gddatei]', { name: 'Plan.pdf', mimeType: 'application/pdf', buffer: PDF });
      k = await letzteKarte(p);
      pruefe('Fehler → Meldung steht in der Karte', k && /Als Word-Datei/.test(k.text), JSON.stringify(k));
      await waehle(p, KARTE + ' [data-gddatei]', { name: 'Kurz.txt', mimeType: 'text/plain', buffer: Buffer.from('Hallo') });
      k = await letzteKarte(p);
      const n = await p.evaluate(() => window.__aufrufe.filter(a => a.name === 'gehirnDokument').length);
      pruefe('Fast leerer Text → gar nicht erst geschickt, gesagt', /fast nichts/.test(k.text) && n === 3, k.text + ' / ' + n);
      pruefe('keine Seitenfehler', !p._fehler.length, p._fehler.join(' | '));
      await p._ctx.close();
    }

    console.log('\n── 7 Gegenproben ──');
    {
      const p = await oeffne(b, 1440, 900);
      await formiSeite(p);
      for (const satz of ['Wo finde ich das PDF mit den Preisen?', 'Merk dir: Das Handbuch liegt im Schrank links.', 'Welche Datei soll ich hochladen?', 'Wie lese ich den Kontoauszug?']) {
        await sage(p, satz);
        const n = await p.evaluate(() => document.querySelectorAll('#gehirnVerlauf .gd-karte').length);
        pruefe('„' + satz + '" → keine Dokumentkarte', n === 0);
      }
      for (const satz of ['Dokument einlesen', 'Formi, lies bitte mein Handbuch ein', 'Kannst du ein PDF einlesen?']) {
        await sage(p, satz);
        const n = await p.evaluate(() => document.querySelectorAll('#gehirnVerlauf .gd-karte').length);
        pruefe('„' + satz + '" → Dokumentkarte', n >= 1);
        await p.evaluate(() => document.querySelectorAll('#gehirnVerlauf .gd-karte').forEach(x => x.classList.remove('gd-karte')));
      }
      await p._ctx.close();
    }

    console.log('\n── 8 Mitarbeiter ──');
    {
      const p = await oeffne(b, 390, 844, 'stub-mitarbeiter.js');
      await formiSeite(p);
      await sage(p, 'Lies ein Dokument ein');
      const n = await p.evaluate(() => document.querySelectorAll('#gehirnVerlauf .gd-karte').length);
      pruefe('Mitarbeiter: „Lies ein Dokument ein" → keine Dokumentkarte', n === 0);
      await sage(p, 'Formi etwas beibringen');
      const knopf = await p.evaluate(() => !!document.querySelector('#gehirnVerlauf [data-gddatei]'));
      pruefe('Mitarbeiter: kein „Einlesen" in der Wissenskarte', !knopf);
      await p._ctx.close();
    }

    console.log('\n── 9 Trefferflächen ──');
    for (const [w, h] of [[320, 568], [390, 844], [430, 932], [820, 1180], [1280, 800], [1440, 900], [1920, 1080]]) {
      for (const dichte of ['normal', 'kompakt']) {
        const p = await oeffne(b, w, h);
        if (dichte === 'kompakt') await p.evaluate(() => document.body.setAttribute('data-dichte', 'kompakt'));
        await formiSeite(p);
        await sage(p, 'Dokument einlesen');
        const funde = [];
        const miss = async (voll, name) => {
          await p.evaluate((s) => { const e = document.querySelector(s); if (e) e.scrollIntoView({ block: 'center' }); }, voll);
          await p.waitForTimeout(60);
          const t = await p.evaluate(TREFFER, voll);
          if (!(t.w >= 44 && t.h >= 44 && t.imBild)) funde.push(name + ' ' + t.w + '×' + t.h + (t.imBild ? '' : ' nicht im Bild') + (t.verdeckt ? ' verdeckt' : '') + (t.fehlt ? ' fehlt' : ''));
        };
        await miss(KARTE + ' [data-gddatei]', 'Auswählen');
        await waehle(p, KARTE + ' [data-gddatei]', { name: 'Handbuch.docx', buffer: DOCX, mimeType: 'application/octet-stream' });
        await miss(KARTE + ' .gd-eintrag:first-child .gd-zeile', 'Zeile');
        await miss(KARTE + ' .gd-eintrag:first-child summary', 'Ansehen');
        await miss(KARTE + ' [data-ganlegen]', 'Beibringen');
        await miss(KARTE + ' [data-gddatei]', 'Anderes');
        await p.click(KARTE + ' .gd-eintrag:first-child summary');
        await miss(KARTE + ' [data-gdfeld$="|0|thema"]', 'Thema');
        await miss(KARTE + ' [data-gdfeld$="|0|inhalt"]', 'Inhalt');
        await miss('#gehirnLernt [data-gldok]', 'Formi lernt: Einlesen');
        const quer = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
        if (quer) funde.push('Querlauf');
        pruefe(`${w}×${h} ${dichte}: Zeilen, Felder und Knöpfe ≥ 44 × 44, im Bild`, !funde.length, funde.join(' | '));
        await p._ctx.close();
      }
    }
  } finally {
    await b.close();
  }
  console.log(schlecht ? `\n✗ Formi liest Dokumente: ${schlecht} von ${gut + schlecht} falsch` : `\n✓ Formi liest Dokumente: ${gut} Zusicherungen`);
  process.exit(schlecht ? 1 : 0);
})();
