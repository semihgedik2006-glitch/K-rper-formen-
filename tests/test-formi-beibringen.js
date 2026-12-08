/* ══════════════════════════════════════════════════════════════════════
   FORMI BEIBRINGEN — direkt im Gespräch, auch gesprochen (Runde 312, 8.12.2026)

   Aus dem Betrieb: „kannst du dafür sorgen das man das direkt in formi
   machen kann oder mit formi im chat und das es auch per sprachnachricht
   funktioniert ggf. und einfach super leicht und simpel ist das selbst
   thomas es checkt". Anlass: Thomas wollte Formi erklären, wie man eine
   Chipkarte programmiert.

   Geprüft (Attrappe, keine echte KI, keine echte Spracherkennung):
    1. „Merk dir, wie man eine Chipkarte programmiert" → Karte „Formi
       beibringen", Thema vorausgefüllt, Text leer — OHNE KI-Aufruf.
    2. „Erzählen": frei sprechen, nach einer Pause hört Formi weiter
       (Neustart), „Fertig" beendet; der Text landet im Feld.
    3. „In Schritte ordnen" schickt art 'anleitung' und übernimmt die
       Schritte.
    4. „Formi beibringen" (Leitung) → gehirnWissen 'vorschlagen' mit Thema
       und Text; Karte zeigt „Erledigt".
    5. Ein langer Satz auf einmal („Merk dir: … . …") → Thema = erster
       Satz, Text = alles.
    6. Gegenproben: normale Fragen und Aufträge laufen NICHT in die Karte.
    7. Formi-Fenster: Vorschlag „Formi etwas beibringen" öffnet die Karte.
    8. Mitarbeiter: geht als Idee an die Leitung (gehirnFrage, art 'idee').
    9. Trefferflächen der Kartenknöpfe ≥ 44 × 44, im Bild — 320 / 390 /
       430 / 820 / 1280 / 1440 / 1920, normal und kompakt.
   ══════════════════════════════════════════════════════════════════ */
const { chromium } = require('playwright');
const CHROME = process.env.CHROME || '/opt/pw-browsers/chromium';
const APP = process.env.APP || 'http://127.0.0.1:8765/index.html';
const SP = __dirname;

let gut = 0, schlecht = 0;
function pruefe(was, bedingung, hinweis) {
  if (bedingung) { gut++; console.log('  ✓ ' + was); }
  else { schlecht++; console.log('  ✗ ' + was + (hinweis ? '  — ' + hinweis : '')); }
}

/* Eine Spracherkennung zum Fernsteuern: __sprich(t) liefert Text,
   __pause() beendet wie nach einer Sprechpause. */
const FAKE_SR = () => {
  window.__sr = [];
  function SR() { window.__sr.push(this); this.res = []; }
  SR.prototype.start = function () { this.laeuft = true; window.__srAktiv = this; };
  SR.prototype.stop = function () { var r = this; r.laeuft = false; setTimeout(function () { r.onend && r.onend(); }, 10); };
  window.SpeechRecognition = SR;
  window.__sprich = function (t) {
    var r = window.__srAktiv; var e = [{ transcript: t }]; e.isFinal = true; r.res.push(e);
    r.onresult({ results: r.res });
  };
  window.__pause = function () { var r = window.__srAktiv; r.laeuft = false; r.onend && r.onend(); };
  /* jeder Aufruf einer Function wird mitgeschrieben */
  window.__aufrufe = [];
};

async function oeffne(b, w, h, stub) {
  const ctx = await b.newContext({ viewport: { width: w, height: h }, serviceWorkers: 'block' });
  const p = await ctx.newPage();
  p._fehler = [];
  p.on('pageerror', e => p._fehler.push(e.message.slice(0, 160)));
  await p.route('**://www.gstatic.com/**', r => r.abort());
  await p.route('**script.google.com/**', r => r.fulfill({ status: 200, body: 'ok' }));
  await p.addInitScript(FAKE_SR);
  await p.addInitScript({ path: SP + '/' + (stub || 'stub-chef.js') });
  await p.goto(APP, { waitUntil: 'domcontentloaded' });
  await p.waitForFunction(() => !!document.querySelector('#app.show'), null, { timeout: 15000 });
  await p.waitForTimeout(800);
  await p.evaluate(() => {
    const mit = (name, fn) => { window.__antwort = window.__antwort || {}; window.__antwort[name] = (d) => { window.__aufrufe.push({ name, data: d }); return fn(d); }; };
    mit('gehirnAktion', () => Promise.resolve({ data: { art: 'frage', antwort: 'Antwort der KI.', abgedeckt: true } }));
    mit('gehirnFrage', () => Promise.resolve({ data: { ok: true, antwort: 'ok' } }));
    mit('gehirnUmformen', () => Promise.resolve({ data: { text: '1. Karte auf das Lesegerät legen\n2. Programm wählen\nWichtig: Karte nicht abziehen\n3. Speichern', thema: 'Chipkarte programmieren' } }));
    mit('gehirnWissen', (d) => Promise.resolve({ data: d.art === 'liste' ? { liste: [], anzahl: 0 } : { ok: true, neu: true } }));
  });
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
const KARTE = '#gehirnVerlauf .gw-karte';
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
    console.log('\n── 1–4 Leitung: sagen, erzählen, ordnen, beibringen ──');
    {
      const p = await oeffne(b, 1440, 900);
      await formiSeite(p);
      await sage(p, 'Merk dir, wie man eine Chipkarte programmiert');
      const k = await p.evaluate((sel) => {
        const c = document.querySelector(sel);
        return c && { thema: c.querySelector('[data-gwfeld$="|thema"]').value, text: c.querySelector('[data-gwfeld$="|text"]').value,
          knoepfe: [...c.querySelectorAll('button')].map(x => x.textContent.trim()), ki: window.__aufrufe.filter(a => a.name === 'gehirnAktion').length };
      }, KARTE);
      pruefe('„Merk dir, wie …" → Karte „Formi beibringen" mit Thema, Text leer', k && k.thema === 'Wie man eine Chipkarte programmiert' && k.text === '', JSON.stringify(k));
      pruefe('ohne KI-Aufruf erkannt', k && k.ki === 0, JSON.stringify(k));
      /* Runde 313 („kann thomas auch dokumente hochladen dass formi das
         direkt einlesen kann"): bei der Leitung zusätzlich „Einlesen". */
      pruefe('Knöpfe: Erzählen · In Schritte ordnen · Formi beibringen · Einlesen (Leitung)', k && k.knoepfe.join('|') === 'Erzählen|In Schritte ordnen|Formi beibringen|Steht es in einem Dokument? Einlesen', JSON.stringify(k && k.knoepfe));

      await p.evaluate((sel) => document.querySelector(sel).click(), KARTE + ' [data-gwmic]');  /* pulsiert beim Zuhören */
      await p.evaluate(() => window.__sprich('Zuerst die Karte auf das Lesegerät legen.'));
      const an = await p.evaluate((sel) => ({ knopf: document.querySelector(sel + ' [data-gwmic]').textContent.trim(), gedrueckt: document.querySelector(sel + ' [data-gwmic]').getAttribute('aria-pressed') }), KARTE);
      pruefe('„Erzählen" hört zu: Knopf heisst „Fertig", aria-pressed', an.knopf === 'Fertig' && an.gedrueckt === 'true', JSON.stringify(an));
      await p.evaluate(() => window.__pause());
      await p.waitForTimeout(50);
      const neu = await p.evaluate(() => ({ n: window.__sr.length, laeuft: window.__srAktiv.laeuft }));
      pruefe('nach einer Sprechpause hört Formi weiter (Neustart)', neu.n === 2 && neu.laeuft === true, JSON.stringify(neu));
      await p.evaluate(() => window.__sprich('Dann das Programm wählen und speichern.'));
      await p.evaluate((sel) => document.querySelector(sel).click(), KARTE + ' [data-gwmic]');  /* pulsiert beim Zuhören */
      await p.waitForTimeout(100);
      const nach = await p.evaluate((sel) => ({ text: document.querySelector(sel + ' [data-gwfeld$="|text"]').value, knopf: document.querySelector(sel + ' [data-gwmic]').textContent.trim(), n: window.__sr.length }), KARTE);
      pruefe('„Fertig" beendet; beide Teile stehen im Feld', nach.text === 'Zuerst die Karte auf das Lesegerät legen. Dann das Programm wählen und speichern.' && nach.knopf === 'Erzählen' && nach.n === 2, JSON.stringify(nach));

      await p.click(KARTE + ' [data-gwordnen]');
      await p.waitForTimeout(300);
      const geordnet = await p.evaluate((sel) => ({ text: document.querySelector(sel + ' [data-gwfeld$="|text"]').value,
        aufruf: window.__aufrufe.filter(a => a.name === 'gehirnUmformen').pop() }), KARTE);
      pruefe('„In Schritte ordnen": art anleitung, Schritte übernommen', geordnet.aufruf && geordnet.aufruf.data.art === 'anleitung' && /^1\. Karte/.test(geordnet.text) && /Wichtig:/.test(geordnet.text), JSON.stringify(geordnet));

      await p.click(KARTE + ' [data-ganlegen]');
      await p.waitForTimeout(400);
      const fertig = await p.evaluate((sel) => ({ aufruf: window.__aufrufe.filter(a => a.name === 'gehirnWissen' && a.data.art === 'vorschlagen').pop(),
        erledigt: !!document.querySelector(sel + '.gv-fertig'), meldung: (document.querySelector(sel + ' .gv-erfolg') || {}).textContent || '' }), KARTE);
      pruefe('„Formi beibringen" → gehirnWissen vorschlagen mit Thema und Text', fertig.aufruf && fertig.aufruf.data.thema === 'Wie man eine Chipkarte programmiert' && /^1\. Karte/.test(fertig.aufruf.data.inhalt), JSON.stringify(fertig.aufruf));
      pruefe('Karte zeigt „Erledigt" mit Hinweis auf die Freigabe', fertig.erledigt && /freigibt/.test(fertig.meldung), JSON.stringify(fertig));

      console.log('\n── 5 alles in einem Satz ──');
      await sage(p, 'Merk dir: Die Handtücher liegen im Schrank links. Immer zwei pro Kabine hinlegen.');
      const s5 = await p.evaluate(() => { const c = [...document.querySelectorAll('#gehirnVerlauf .gw-karte')].pop();
        return { thema: c.querySelector('[data-gwfeld$="|thema"]').value, text: c.querySelector('[data-gwfeld$="|text"]').value }; });
      pruefe('Thema = erster Satz, Text = alles', s5.thema === 'Die Handtücher liegen im Schrank links' && s5.text === 'Die Handtücher liegen im Schrank links. Immer zwei pro Kabine hinlegen.', JSON.stringify(s5));

      console.log('\n── 6 Gegenproben ──');
      const erkannt = [];
      for (const t of ['Wie wasche ich die Westen?', 'Ich bin morgen krank', 'Lernplan für Lea zeigen', 'Was ist heute offen?',
        'Formi etwas beibringen', 'Lerne: Kabine 3 klemmt', 'Ich erkläre dir, wie man die Westen wäscht', 'Bring dir bei, wie der Drucker geht']) {
        const vor = await p.evaluate(() => document.querySelectorAll('#gehirnVerlauf .gw-karte').length);
        await sage(p, t); await p.waitForTimeout(300);
        const nach = await p.evaluate(() => document.querySelectorAll('#gehirnVerlauf .gw-karte').length);
        erkannt.push([t, nach > vor]);
      }
      const soll = { 'Formi etwas beibringen': true, 'Lerne: Kabine 3 klemmt': true, 'Ich erkläre dir, wie man die Westen wäscht': true, 'Bring dir bei, wie der Drucker geht': true };
      for (const [t, ja] of erkannt) pruefe((soll[t] ? 'erkannt: ' : 'GEGENPROBE nicht erkannt: ') + '„' + t + '"', ja === !!soll[t]);
      pruefe('ohne Seitenfehler', !p._fehler.length, p._fehler.join(' | '));
      await p._ctx.close();
    }

    console.log('\n── 7 Formi-Fenster: Vorschlag öffnet die Karte ──');
    {
      const p = await oeffne(b, 390, 844);
      await p.click('#formiKugel'); await p.waitForTimeout(1200);
      const chip = await p.$('#jarvisVerlauf .jv-chip[data-jvbefehl="Formi etwas beibringen"]');
      pruefe('Vorschlag „Formi etwas beibringen" ist da', !!chip);
      if (chip) { await chip.click(); await p.waitForTimeout(500); }
      const k7 = await p.evaluate(() => { const c = document.querySelector('#jarvisVerlauf .gw-karte');
        return c && { thema: c.querySelector('[data-gwfeld$="|thema"]').value, text: c.querySelector('[data-gwfeld$="|text"]').value, satz: c.previousElementSibling ? c.previousElementSibling.textContent : '' }; });
      pruefe('leere Karte mit Aufforderung „Erklär mir …"', k7 && k7.thema === '' && k7.text === '' && /Erklär mir/.test(k7.satz), JSON.stringify(k7));
      pruefe('ohne Seitenfehler', !p._fehler.length, p._fehler.join(' | '));
      await p._ctx.close();
    }

    console.log('\n── 8 Mitarbeiter: als Idee an die Leitung ──');
    {
      const p = await oeffne(b, 390, 844, 'stub-mitarbeiter.js');
      await formiSeite(p);
      await sage(p, 'Merk dir: Der Schlüssel für den Keller hängt im Büro am Haken.');
      const k8 = await p.evaluate(() => (document.querySelector('#gehirnVerlauf .gw-karte [data-ganlegen]') || {}).textContent);
      pruefe('Knopf heisst „An die Leitung schicken"', (k8 || '').trim() === 'An die Leitung schicken', k8);
      await p.click('#gehirnVerlauf .gw-karte [data-ganlegen]'); await p.waitForTimeout(400);
      const a8 = await p.evaluate(() => ({ idee: window.__aufrufe.filter(a => a.name === 'gehirnFrage').pop(), wissen: window.__aufrufe.filter(a => a.name === 'gehirnWissen' && a.data.art === 'vorschlagen').length }));
      pruefe('geht als Idee mit „Wissen für Formi" — nicht direkt ins Wissen', a8.idee && a8.idee.data.art === 'idee' && /^Wissen für Formi – /.test(a8.idee.data.text) && a8.wissen === 0, JSON.stringify(a8));
      pruefe('ohne Seitenfehler', !p._fehler.length, p._fehler.join(' | '));
      await p._ctx.close();
    }

    console.log('\n── 9 Trefferflächen ──');
    for (const [w, h] of [[320, 568], [390, 844], [430, 932], [820, 1180], [1280, 800], [1440, 900], [1920, 1080]]) {
      for (const dichte of ['normal', 'kompakt']) {
        const p = await oeffne(b, w, h);
        if (dichte === 'kompakt') await p.evaluate(() => document.body.setAttribute('data-dichte', 'kompakt'));
        await formiSeite(p);
        await sage(p, 'Merk dir, wie man eine Chipkarte programmiert');
        const funde = [];
        for (const sel of ['[data-gwmic]', '[data-gwordnen]', '[data-ganlegen]', '[data-gwfeld$="|thema"]', '[data-gwfeld$="|text"]']) {
          const voll = KARTE + ' ' + sel;
          await p.evaluate((s) => { const e = document.querySelector(s); if (e) e.scrollIntoView({ block: 'center' }); }, voll);
          await p.waitForTimeout(60);
          const t = await p.evaluate(TREFFER, voll);
          if (!(t.w >= 44 && t.h >= 44 && t.imBild)) funde.push(sel + ' ' + t.w + '×' + t.h + (t.imBild ? '' : ' nicht im Bild') + (t.verdeckt ? ' verdeckt' : ''));
        }
        const quer = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
        if (quer) funde.push('Querlauf');
        pruefe(`${w}×${h} ${dichte}: Felder und Knöpfe der Karte ≥ 44 × 44, im Bild`, !funde.length, funde.join(' | '));
        await p._ctx.close();
      }
    }
  } finally {
    await b.close();
  }
  console.log(schlecht ? `\n✗ Formi beibringen: ${schlecht} von ${gut + schlecht} falsch` : `\n✓ Formi beibringen: ${gut} Zusicherungen`);
  process.exit(schlecht ? 1 : 0);
})();
