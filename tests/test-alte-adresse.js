/* ALTE ADRESSE github.io → formenchat.web.app — 2.12.2026
 *
 * Anlass: Bildschirmfoto aus dem Betrieb. Angemeldet wurde über
 * semihgedik2006-glitch.github.io; Firebase lehnte ab mit
 * „auth/requests-from-referer-https://semihgedik2006-glitch.github.io-are-blocked“.
 * GitHub Pages baut den Hauptzweig weiter mit aus, der Schlüssel ist aber
 * nur für die eigene Adresse freigegeben. Und ein dort erzeugter
 * Video-Link (location.origin + '/v/…') zeigte ins Leere.
 *
 * Geprüft (Seite echt geladen, Adressen per route umgebogen, kein Netz):
 *   1. github.io/K-rper-formen-/?f=xyz#chat → formenchat.web.app/?f=xyz#chat
 *   2. die Weiterleitung passiert, bevor Firebase geladen wird
 *   3. Gegenprobe: auf der eigenen Adresse (127.0.0.1) wird NICHT umgeleitet
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const WURZEL = path.join(__dirname, '..');
const APP = process.env.APP || 'http://127.0.0.1:8765/index.html';
let fehler = 0;
function pruefe(name, ok, detail) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (ok || !detail ? '' : '  — ' + detail));
  if (!ok) fehler++;
}
function datei(rel) {
  const p = path.join(WURZEL, rel);
  return fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p) : null;
}

(async () => {
  const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
  try {
    console.log('\n── github.io leitet weiter ──');
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    let gstatic = 0, ziel = null;
    await page.route('https://www.gstatic.com/**', r => { gstatic++; r.abort(); });
    await page.route('https://formenchat.web.app/**', r => {
      ziel = r.request().url();
      r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>ziel</title>' });
    });
    await page.route('https://semihgedik2006-glitch.github.io/**', r => {
      const u = new URL(r.request().url());
      let rel = u.pathname.replace(/^\/K-rper-formen-\/?/, '') || 'index.html';
      const inhalt = datei(rel);
      if (!inhalt) return r.fulfill({ status: 404, body: '' });
      const typ = rel.endsWith('.js') ? 'application/javascript' : rel.endsWith('.css') ? 'text/css' : 'text/html';
      r.fulfill({ status: 200, contentType: typ, body: inhalt });
    });
    await page.goto('https://semihgedik2006-glitch.github.io/K-rper-formen-/?f=xyz#chat', { waitUntil: 'commit' });
    await page.waitForURL(/formenchat\.web\.app/, { timeout: 15000 }).catch(() => {});
    pruefe('Messung nicht leer: die Zielseite wurde angefragt', !!ziel, String(ziel));
    pruefe('Ziel ist formenchat.web.app mit ?f=xyz und #chat',
      page.url() === 'https://formenchat.web.app/?f=xyz#chat', page.url());
    pruefe('Firebase wurde auf github.io nicht geladen (Weiterleitung vorher)', gstatic === 0, gstatic + ' Abrufe');
    await ctx.close();

    console.log('\n── Gegenprobe: eigene Adresse bleibt ──');
    const ctx2 = await browser.newContext();
    const p2 = await ctx2.newPage();
    let umgeleitet = false;
    await p2.route('https://formenchat.web.app/**', r => { umgeleitet = true; r.abort(); });
    await p2.goto(APP, { waitUntil: 'domcontentloaded' });
    await p2.waitForTimeout(1500);
    pruefe('GEGENPROBE 127.0.0.1 wird nicht umgeleitet', !umgeleitet && p2.url().startsWith(APP.split('/index')[0]), p2.url());
    await ctx2.close();
  } finally {
    await browser.close();
  }
  console.log(fehler ? '\n✗ Alte Adresse: ' + fehler + ' falsch' : '\n✓ Alte Adresse: github.io leitet weiter, eigene Adresse bleibt');
  process.exit(fehler ? 1 : 0);
})();
