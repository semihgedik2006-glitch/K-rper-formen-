/* ============================================================
   Körperformen – Push-Benachrichtigungen (Firebase Cloud Functions, 1. Gen)
   Sendet Push, wenn eine neue Chat-Nachricht, Aufgabe oder Ankündigung entsteht.
   Region: europe-west1 (passend zu Firestore).
   ============================================================ */

const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');

admin.initializeApp();
const db = admin.firestore();
const region = functions.region('europe-west1');

/* ══════════════════════════════════════════════════════════════════════
   MEHRERE FIRMEN — der Zugriffspunkt (Stufe 2E aus docs/MANDANT-PLAN.md)

   W(firma) ist die Wurzel jedes Datenzugriffs, das Gegenstueck zu S() in
   index.html: ohne Firma die Datenbank selbst (flache Pfade), mit Firma das
   Dokument firmen/<kennung> darunter. Derselbe Code laeuft damit vor und
   nach dem Umzug.

   Jeder neue Zugriff muss hier durch. Eine Function, die den flachen Pfad
   direkt benutzt, findet nach dem Umschalten nichts mehr — ohne
   Fehlermeldung, es kommt nur keine Push-Nachricht an.
   tests/test-funktionen-pfade.js prueft das.
   ══════════════════════════════════════════════════════════════════════ */
function W(firma) {
  return firma ? db.collection('firmen').doc(firma) : db;
}

/* Alle Firmen, ueber die eine geplante Funktion laufen muss.
   Gibt es noch keine Firmen-Sammlung, liefert sie [null] — dann laeuft
   genau ein Durchgang auf den flachen Pfaden. So braucht keine einzige
   Funktion eine Fallunterscheidung. */
async function alleFirmen() {
  try {
    const s = await db.collection('firmen').get();
    if (s.empty) return [null];
    return s.docs
      .filter(d => (d.data() || {}).aktiv !== false)
      .map(d => d.id);
  } catch (e) {
    console.warn('alleFirmen:', e.message);
    return [null];
  }
}

/* ── Abgeschaltete Funktionen ────────────────────────────────────────
   Der Chef kann Bereiche ausblenden (config/features). Die Zeitplaene
   muessen das mitpruefen, sonst brummt das Handy um 7:30 Uhr wegen einer
   Aufgabe, die es in der App nicht mehr gibt.

   Fehlt das Dokument oder ist es nicht lesbar, gilt "an" — dieselbe
   Richtung wie in der App: im Zweifel eine Meldung zu viel. */
async function featureAn(firma, id) {
  try {
    const d = await W(firma).collection('config').doc('features').get();
    if (!d.exists) return true;
    return (d.data() || {})[id] !== false;
  } catch (e) {
    console.warn('features (' + (firma || 'flach') + '):', e.message);
    return true;
  }
}

/* Konten einer Firma. users liegt weiterhin oben (die Firma steht IM
   Profil), deshalb wird hier gefiltert statt verschachtelt.
   Ein Profil ohne Feld 'firma' gehoert zur Voreinstellung — sonst
   bekaeme nach dem Umschalten niemand mehr eine Meldung. */
function gehoertZu(daten, firma) {
  if (!firma) return true;
  const f = (daten || {}).firma || 'koerperformen';
  return f === firma;
}


/* Tokens aus pushTokens holen, die zu den Kriterien passen.
   filterFn(data) → true = an dieses Gerät senden. excludeUid = Absender nicht benachrichtigen. */
async function collectTokens(filterFn, excludeUid, firma) {
  const snap = await db.collection('pushTokens').get();
  const tokens = [];
  snap.forEach(doc => {
    const d = doc.data() || {};
    if (excludeUid && d.uid === excludeUid) return;
    /* Ein Gerätezeichen gehört zu einer Person, und die zu einer Firma.
       Ohne diesen Filter bekäme nach dem Umschalten die halbe Kundschaft
       die Nachrichten der anderen — der lauteste denkbare Bruch der
       Trennung, die 21 Kreuztests absichern. */
    if (firma && !gehoertZu(d, firma)) return;
    if (filterFn(d)) tokens.push(doc.id);
  });
  return tokens;
}

/* Gehört dieses Gerät zum Studio? (Mehrfach-Studios; alte Tokens mit Einzel-Feld weiter unterstützt) */
function inStudio(d, key) {
  if (Array.isArray(d.studioKeys)) return d.studioKeys.indexOf(key) >= 0;
  return d.studioKey === key;
}

/* Will dieses Gerät diese Art von Meldung überhaupt?
   Die Einstellungen stehen am Gerät-Eintrag (pushTokens), damit hier nicht
   für jedes Gerät zusätzlich das Profil geladen werden muss.
   Fehlt die Angabe (ältere Geräte), gilt sie als eingeschaltet – sonst
   würden bestehende Installationen stillschweigend verstummen. */
function willHaben(d, art) {
  const n = d && d.notify;
  if (!n) return true;
  return n[art] !== false;
}

/* Push an eine Liste von Tokens senden + ungültige Tokens aufräumen */
/* ══ Warum hier KEIN notification-Feld steht ═══════════════════════════
   Aus dem Betrieb: „Push-Nachrichten kommen an, meistens sogar doppelt."

   Genau daran lag es. Traegt eine FCM-Nachricht ein `notification`-Feld,
   zeigt der Browser sie im Hintergrund SELBST an — und ruft zusaetzlich
   onBackgroundMessage() im Service Worker auf, wo sw.js sie ein zweites
   Mal anzeigt. Zwei Meldungen fuer eine Nachricht. Das ist kein Fehler
   im Service Worker, sondern das dokumentierte Verhalten von FCM im Web.

   Deshalb gehen die Texte als DATEN raus. Dann feuert nur
   onBackgroundMessage, und angezeigt wird genau einmal — von uns.

   Der Preis: zeigt der Service Worker nichts an, kommt gar nichts. Das
   ist die richtige Seite des Handels — eine Meldung zu viel merkt sich
   niemand als Fehler, sie nervt nur, und genau das war die Rueckmeldung.

   Datenfelder muessen Zeichenketten sein; alles andere weist FCM ab. */
/* Runde 242 (Idee 14): Meldungen, die die App SELBST schickt (Fristen,
   Erinnerungen, Nachweise, Formi meldet sich), tragen von:'formi' — der
   Service Worker zeigt sie dann als „Formi · …" mit Formis Bild. Was ein
   Mensch schreibt (Chat, Ankündigung, neue Aufgabe), bleibt unverändert:
   „das kommt von Formi" ist etwas anderes als „das kommt von der Chefin".
   `ziel` (Runde 243): eine Ansicht der App, die ein Tipp auf die Meldung
   öffnet (sw.js, notificationclick) — z. B. 'zeit'. Ohne Ziel öffnet sie
   die App wie bisher. Nur Kleinbuchstaben: es landet in einer Adresse. */
async function sendPush(tokens, title, body, von, ziel) {
  if (!tokens.length) return;
  const message = {
    data: { title: String(title || 'StudioChat'), body: String(body || ''),
      ziel: /^[a-z]{2,20}$/.test(String(ziel || '')) ? String(ziel) : '' },
    tokens: tokens.slice(0, 500)
  };
  if (von === 'formi') message.data.von = 'formi';
  const res = await admin.messaging().sendEachForMulticast(message);
  // Ungültige (abgemeldete) Tokens löschen
  const dead = [];
  res.responses.forEach((r, i) => {
    if (!r.success) {
      const code = r.error && r.error.code;
      if (code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token') {
        dead.push(tokens[i]);
      }
    }
  });
  await Promise.all(dead.map(t => db.collection('pushTokens').doc(t).delete().catch(() => {})));
}

/* ── Neue Chat-Nachricht ── */
/* ── Auslöser für beide Welten ──
   Ein Firestore-Auslöser braucht einen festen Pfad und kann nicht „flach
   ODER verschachtelt" hören. Jeder Handler wird deshalb zweimal
   registriert: auf dem alten Pfad und auf firmen/{firma}/….

   Der alte Auslöser fällt weg, sobald die flachen Daten aufgeräumt sind.
   Bis dahin deckt er die Lücke zwischen Datenumzug und App-Umschaltung ab —
   wer in dieser Zeit schreibt, bekäme sonst keine Meldung. */
function beideWelten(pfad, handler, art, opt) {
  art = art || 'onCreate';
  const r = opt ? region.runWith(opt) : region;
  return {
    flach: r.firestore.document(pfad)[art](handler),
    firma: r.firestore.document('firmen/{firma}/' + pfad)[art](handler),
  };
}

/* ── Die beiden Welten für einen Zeitplan ─────────────────────────────
   Ein Auslöser hängt an beiden Pfaden (beideWelten). Ein Zeitplan nicht:
   der läuft über alleFirmen() und sieht damit nur firmen/<kennung>/….

   Für Sammlungen, in die noch flach geschrieben wird, ist das ein
   stiller Ausfall. Genau das war bei den Terminen der Fall:
   wachstum.html schreibt nach appointments/, der Zeitplan suchte ab dem
   Umzug am 10.8. nur noch unter firmen/koerperformen/appointments — die
   Bestätigungsmail kam weiter (die hängt am Auslöser, und der hängt an
   beiden Pfaden), Erinnerung und Nachfassen nicht mehr. Ohne Fehler,
   ohne Eintrag, ohne dass in der App etwas anders aussieht.

   Kostet zwei leere Abfragen je Lauf, solange es flach nichts gibt.
   Fällt weg, wenn die flachen Daten aufgeräumt sind (docs/OFFEN.md). */
async function alleFirmenUndFlach() {
  const alle = await alleFirmen();
  if (alle.length === 1 && alle[0] === null) return alle;
  return alle.concat([null]);
}

/* Die Firma zu EINEM Profil — für Aufrufe aus der App, wo genau eine Person
   dahintersteht.

   null heisst: es gibt noch keine Firmen-Sammlung, also flache Pfade. Bei
   gesperrter oder unbekannter Firma wird abgebrochen statt auf flach
   zurueckzufallen — dort liegen die Daten der Voreinstellung, und still in
   fremde Daten zu schreiben ist schlimmer als eine Fehlermeldung. */
async function firmaVonProfil(profil) {
  const alle = await alleFirmen();
  if (alle.length === 1 && alle[0] === null) return null;
  const f = (profil || {}).firma || 'koerperformen';
  if (alle.indexOf(f) < 0) {
    throw new functions.https.HttpsError('permission-denied',
      'Diese Firma ist stillgelegt.');
  }
  return f;
}

const _neueNachricht = async (snap, ctx) => {
    const m = snap.data() || {};
    const channelId = ctx.params.channelId;
    const isGeneral = channelId === 'allgemein';
    const firma = ctx.params.firma || null;
    const tokens = await collectTokens(d => {
      if (!willHaben(d, 'chat')) return false;
      if (isGeneral) return true;                 // Allgemein → alle
      return inStudio(d, channelId) || d.role === 'chef'; // Studio-Kanal → Studio + Chefs
    }, m.uid, firma);
    const body = m.text ? m.text : (m.img ? '📷 Foto' : '');
    // Erwähnte Personen bekommen eine eigene, deutlichere Meldung ...
    const mentioned = Array.isArray(m.mentions) ? m.mentions : [];
    let mentionTokens = [];
    if (mentioned.length) {
      mentionTokens = await collectTokens(
        d => mentioned.indexOf(d.uid) >= 0 && willHaben(d, 'mentions'), m.uid, firma);
      await sendPush(mentionTokens, (m.name || 'Jemand') + ' hat dich erwähnt', body, null, 'chat');
    }
    // ... und werden aus der normalen Meldung herausgenommen, damit sie
    // nicht zweimal benachrichtigt werden
    const rest = tokens.filter(t => mentionTokens.indexOf(t) < 0);
    await sendPush(rest, 'Neue Nachricht von ' + (m.name || 'Team'), body, null, 'chat');
};
const _msg = beideWelten('channels/{channelId}/messages/{msgId}', _neueNachricht);
exports.onNewMessage = _msg.flach;
exports.onNewMessageF = _msg.firma;

/* ── Neue Aufgabe ── */
const _neueAufgabe = async (snap, ctx) => {
    const t = snap.data() || {};
    const studioKey = ctx.params.studioKey;
    const firma = ctx.params.firma || null;
    const tokens = await collectTokens(
      d => inStudio(d, studioKey) && willHaben(d, 'todos'),
      t.createdByUid, firma);
    await sendPush(tokens, 'Neue Aufgabe', t.title || '', null, 'todos');

    /* Zusaetzlich per Mail. Push erreicht nur, wer die App installiert
       und Meldungen erlaubt hat; die Mail erreicht alle.

       Wer sie bekommt: ist die Aufgabe jemandem zugewiesen, nur diese
       Person. Sonst alle im betroffenen Studio. Der Ersteller nicht — er
       weiss es. */
    const empfaenger = t.assignedTo
      ? [t.assignedTo]
      : await kontenImStudio(firma, studioKey);
    const ohneErsteller = empfaenger.filter(uid => uid !== t.createdByUid);
    if (!ohneErsteller.length) return;

    const wo = await studioName(firma, studioKey);
    const frist = t.due ? '\nFällig: ' + new Date(t.due).toLocaleDateString('de-DE',
      { weekday: 'long', day: '2-digit', month: '2-digit', timeZone: 'Europe/Berlin' }) : '';
    await teamMail(firma, ohneErsteller,
      'Neue Aufgabe: ' + (t.title || 'ohne Titel'),
      'Für ' + wo + ' gibt es eine neue Aufgabe.\n\n' +
      (t.title || '') + '\n' +
      (t.desc ? t.desc + '\n' : '') + frist + '\n\n' +
      'Angelegt von ' + (t.createdBy || 'der Leitung') + '.\n' +
      'Abhaken in der App.', 'aufgabe');
};
const _todo = beideWelten('studios/{studioKey}/todos/{todoId}', _neueAufgabe);
exports.onNewTodo = _todo.flach;
exports.onNewTodoF = _todo.firma;


/* ══ „Das Studio ist durch" ══════════════════════════════════════════
   Der Chef bekommt eine Mail, sobald in einem Studio nichts mehr offen
   ist — Aufgaben und Putzplan zusammen.

   GENAU EINMAL JE ÜBERGANG, nicht einmal am Tag: gemerkt wird der
   Zustand (fertig ja/nein) in config/fertig-<studio>. Kommt danach eine
   neue Aufgabe dazu, steht das Studio wieder auf „offen" — und wenn sie
   abgehakt ist, darf die Meldung erneut kommen. Ohne dieses Gedächtnis
   käme bei jedem einzelnen Haken eine Mail, weil jeder Haken den
   Auslöser feuert.

   Was als offen zählt, ist bewusst dieselbe Rechnung wie in der App:
   eine wiederkehrende Aufgabe gilt nur in ihrer Periode als erledigt
   (isDone in index.html). Wer das hier ändert, ohne es dort zu ändern,
   verschickt Mails über einen Zustand, den niemand auf dem Bildschirm
   sieht.
   ═══════════════════════════════════════════════════════════════════ */

/* Beginn der laufenden Periode — Gegenstück zu periodStart() in der App.
   Deutsche Zeitzone, weil der Tag dort umspringt, wo die Studios stehen. */
function periodenStart(rep) {
  const jetzt = new Date();
  const berlin = new Date(jetzt.toLocaleString('en-US', { timeZone: 'Europe/Berlin' }));
  const tag = new Date(berlin.getFullYear(), berlin.getMonth(), berlin.getDate());
  if (rep === 'weekly') {
    const wt = (tag.getDay() + 6) % 7;          // Montag = 0
    tag.setDate(tag.getDate() - wt);
  }
  /* Zurück in echte Millisekunden: der Umweg oben rechnet in Ortszeit,
     der Vergleich unten läuft gegen doneAt in UTC-Millisekunden. */
  return tag.getTime() - (berlin.getTime() - jetzt.getTime());
}

function erledigt(t) {
  if (t.recurring === 'daily' || t.recurring === 'weekly') {
    return !!t.done && (t.doneAt || 0) >= periodenStart(t.recurring);
  }
  if (t.recurring === 'custom' && t.intervalMs) {
    return !!t.done && !!t.doneAt && (Date.now() < (t.doneAt + t.intervalMs));
  }
  return !!t.done;
}

async function offenImStudio(firma, studioKey) {
  const ref = W(firma).collection('studios').doc(studioKey);
  let aufgaben = 0, putz = 0, nAufgaben = 0, nPutz = 0;
  if (await featureAn(firma, 'todos')) {
    const s1 = await ref.collection('todos').get();
    nAufgaben = s1.size;
    s1.forEach(d => { if (!erledigt(d.data() || {})) aufgaben++; });
  }
  if (await featureAn(firma, 'putzplan')) {
    const s2 = await ref.collection('cleaning').get();
    nPutz = s2.size;
    s2.forEach(d => { if (!erledigt(d.data() || {})) putz++; });
  }
  /* nAufgaben/nPutz getrennt, nicht nur die Summe: „Aufgaben erledigt"
     darf nicht in einem Studio gemeldet werden, das ueberhaupt keine
     Aufgaben hat. Null von null ist nicht fertig, sondern leer. */
  return { aufgaben, putz, gesamt: aufgaben + putz,
           nAufgaben, nPutz, dokumente: nAufgaben + nPutz };
}

/* Tagesstempel in Ortszeit. sv-SE liefert YYYY-MM-DD, das sortiert und
   vergleicht sich als Zeichenkette richtig. */
function tagBerlin(d) {
  return (d || new Date()).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
}

/* ── Push: EIN Punkt wurde abgehakt ──
   Die Mail meldet den Zustand eines Studios, dieser Push das einzelne
   Ereignis. Beides zusammen ist Absicht: das eine beantwortet „ist mein
   Studio durch?", das andere „was passiert gerade?".

   Nur an Leitung: ein Mitarbeiter braucht nicht zu wissen, wer was
   abgehakt hat. Dieselbe Grenze wie bei der Fertig-Mail und wie bei der
   Glocke in der App.

   Und nicht an den, der es getan hat — der weiss es. */
async function erledigtPush(firma, studioKey, t, ziel) {
  const wo = await studioName(firma, studioKey);
  const wer = t.doneBy || 'Jemand';
  const tokens = await collectTokens(
    d => (d.role === 'chef' || (d.role === 'leiter' && inStudio(d, studioKey))) &&
         willHaben(d, 'erledigt'),
    t.doneByUid || null, firma);
  if (!tokens.length) return;
  await sendPush(tokens, wo, wer + ' hat „' + (t.title || 'einen Punkt') + '" erledigt', null, ziel || 'todos');
}

/* ── Welche der drei Meldungen ist faellig? ──
   Reine Rechnung, ohne Datenbank: Zustand jetzt, Merker von vorhin,
   heutiges Datum — heraus kommt die Liste der Mails.

   Aus dem Betrieb gewuenscht: eine Mail, wenn ALLES durch ist, und je
   eine, wenn NUR die Aufgaben bzw. NUR der Putzplan durch sind.

   „Nur" ist woertlich gemeint: ist im selben Augenblick alles fertig,
   geht die Studio-Mail raus und die beiden Teil-Mails nicht. Sonst
   laegen bei einem Studio, dessen letzter Haken beides abschliesst, drei
   Mails im Postfach, die dasselbe sagen.

   Ein fehlender Merker verhaelt sich wie „war nicht fertig" — deshalb
   `!== true` und nicht `=== false`. Sonst bliebe die allererste Meldung
   stumm, weil der Merker erst beim zweiten Mal existiert. Genau das ist
   beim ersten Anlauf passiert.

   HOECHSTENS EINMAL JE TAG UND STUDIO, wie gewuenscht. Ohne diese Sperre
   reicht EINE neu angelegte und gleich wieder abgehakte Aufgabe, um
   dieselbe Meldung ein zweites Mal auszuloesen — der Zustand springt ja
   wirklich von offen auf fertig. Bei 13 Studios ist das der Unterschied
   zwischen ein paar Mails und einem vollen Postfach. Der Stempel steht
   je Sorte: „Aufgaben fertig" am Mittag und „Studio fertig" am Abend
   sind zwei verschiedene Nachrichten. */
const STEMPEL_TAG = { alles: 'tagAlles', aufgaben: 'tagAufgaben', putz: 'tagPutz' };
function fertigMeldungen(stand, alt, heute) {
  const a = alt || {};
  const faellig = [];
  if (stand.gesamt === 0) {
    /* Ein Studio ganz ohne Aufgaben und ohne Putzplan ist nicht
       „fertig", es ist leer. Dafuer bekommt niemand eine Mail. */
    if (a.fertig !== true && stand.dokumente) faellig.push('alles');
  } else {
    if (stand.aufgaben === 0 && a.aufgabenFertig !== true && stand.nAufgaben) faellig.push('aufgaben');
    if (stand.putz === 0 && a.putzFertig !== true && stand.nPutz) faellig.push('putz');
  }
  return faellig.filter(f => a[STEMPEL_TAG[f]] !== heute);
}

const _fertigPruefen = async (change, ctx) => {
  const firma = ctx.params.firma || null;
  const studioKey = ctx.params.studioKey;
  if (!studioKey) return;

  /* Zuerst das einzelne Ereignis. Gemessen wird an doneAt und nicht an
     done: eine taegliche Aufgabe steht am naechsten Morgen wieder offen
     und wird abends erneut abgehakt — ueber done allein waere derselbe
     Punkt nie ein zweites Mal ein Ereignis. Dieselbe Rechnung wie
     meldPruefen() in der App. */
  const vor = change.before.exists ? (change.before.data() || {}) : null;
  const nach = change.after.exists ? (change.after.data() || {}) : null;
  if (nach && nach.done && (nach.doneAt || 0) > ((vor && vor.doneAt) || 0)) {
    /* Runde 268: ein Tipp führt dorthin, wo abgehakt wurde. */
    const ziel = ctx.params.putzId ? 'putzplan' : 'todos';   // derselbe Auslöser hört auf beide Pfade
    try { await erledigtPush(firma, studioKey, nach, ziel); }
    catch (e) { console.error('erledigtPush:', e.message); }
  }

  const stand = await offenImStudio(firma, studioKey);
  const merker = W(firma).collection('config').doc('fertig-' + studioKey);
  const alt = await merker.get();
  const a = alt.exists ? (alt.data() || {}) : {};

  const neu = { fertig: stand.gesamt === 0,
                aufgabenFertig: stand.aufgaben === 0,
                putzFertig: stand.putz === 0, ts: Date.now() };

  const heute = tagBerlin();
  const senden = fertigMeldungen(stand, a, heute);
  /* Nichts zu melden UND nichts anders als vorhin: dann auch nicht
     schreiben. Der Ausloeser feuert bei JEDEM Haken, bei jeder neuen
     Aufgabe und bei jeder Aenderung an einem Text — das waeren mehrere
     hundert Schreibvorgaenge am Tag, nur um `ts` zu erneuern. */
  if (!senden.length && a.fertig === neu.fertig &&
      a.aufgabenFertig === neu.aufgabenFertig && a.putzFertig === neu.putzFertig) return;
  senden.forEach(f => { neu[STEMPEL_TAG[f]] = heute; });
  /* Was diesmal wirklich verschickt wurde, steht im Merker. Nicht als
     Beiwerk: ohne dieses Feld ist von aussen nicht zu unterscheiden, ob
     eine Meldung unterdrueckt wurde oder nie faellig war — weder im
     Durchlauf noch spaeter, wenn jemand fragt „warum kam da keine
     Mail?". Es kostet nichts, der Schreibvorgang findet ohnehin statt. */
  neu.gesendet = senden;
  await merker.set(neu, { merge: true });
  if (!senden.length) return;

  /* Chefs bekommen die Meldung fuer JEDES Studio, Studio-Leiter nur fuer
     IHRE. Vorher gingen die Mails ausschliesslich an Chefs — der
     Schalter „Studio fertig" in den Einstellungen war aber schon fuer
     jeden mit canManage() sichtbar, also auch fuer Leiter. Der hat
     ihnen etwas versprochen, das nie passiert ist.

     Fuer den Leiter ist es ausserdem die nuetzlichere Meldung: bei ihm
     sind es ein bis zwei Studios, nicht vierzehn. */
  const chefs = await kontenImStudio(firma, null, 'chef');
  const leiter = await kontenImStudio(firma, studioKey, 'leiter');
  /* Ein Konto, das beides ist, darf die Mail nicht doppelt bekommen.
     kontenImStudio filtert auf genau eine Rolle, aber die beiden Listen
     zusammenzuschuetten kann trotzdem Doppelte ergeben, sobald sich das
     Rollenmodell einmal aendert. Billiger als der Fehler. */
  const empfaenger = [...new Set(chefs.concat(leiter))];
  if (!empfaenger.length) return;
  const wo = await studioName(firma, studioKey);
  const zeit = new Date().toLocaleString('de-DE',
    { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const fuss = '\n\nStand: ' + zeit + ' Uhr. Diese Meldung kommt höchstens ' +
    'einmal am Tag je Studio.\n\nZu viele dieser Mails? Unter Einstellungen → ' +
    'Meldungen lässt sich jede Sorte einzeln abschalten.';

  for (const f of senden) {
    if (f === 'alles') {
      await teamMail(firma, empfaenger, wo + ': alles erledigt',
        'In ' + wo + ' ist gerade nichts mehr offen — weder Aufgaben noch Putzplan.' +
        fuss, 'fertig');
    } else if (f === 'aufgaben') {
      await teamMail(firma, empfaenger, wo + ': Aufgaben erledigt',
        'In ' + wo + ' sind alle Aufgaben abgehakt.\n\n' +
        'Im Putzplan ' + (stand.putz === 1 ? 'steht noch 1 Punkt' :
          'stehen noch ' + stand.putz + ' Punkte') + ' offen.' + fuss, 'fertigTodos');
    } else {
      await teamMail(firma, empfaenger, wo + ': Putzplan fertig',
        'In ' + wo + ' ist der Putzplan komplett abgehakt.\n\n' +
        'Bei den Aufgaben ' + (stand.aufgaben === 1 ? 'steht noch 1 Punkt' :
          'stehen noch ' + stand.aufgaben + ' Punkte') + ' offen.' + fuss, 'fertigPutz');
    }
  }
};

const _fertigTodo = beideWelten('studios/{studioKey}/todos/{todoId}',
  _fertigPruefen, 'onWrite', { timeoutSeconds: 60 });
const _fertigPutz = beideWelten('studios/{studioKey}/cleaning/{putzId}',
  _fertigPruefen, 'onWrite', { timeoutSeconds: 60 });
exports.onTodoFertig = _fertigTodo.flach;
exports.onTodoFertigF = _fertigTodo.firma;
exports.onPutzFertig = _fertigPutz.flach;
exports.onPutzFertigF = _fertigPutz.firma;

/* ══ Tagesübersicht am Abend ═════════════════════════════════════════
   Die drei Meldungen oben kommen im Augenblick des Fertigwerdens. Sie
   beantworten nicht die Frage, mit der man den Tag abschliesst: WAS IST
   LIEGENGEBLIEBEN? Ein Studio, in dem nie etwas fertig wurde, meldet
   sich naemlich gar nicht — und ausgerechnet das ist das Studio, von
   dem man hoeren wollte.

   Deshalb genau eine Mail am Abend, mit allen Studios darin: eine
   Nachricht statt dreizehn, und der Blick geht auf die Zeilen, in denen
   noch etwas steht.

   20:30 Berlin: die Studios schliessen gegen 21 Uhr. Frueher hiesse
   „noch offen" nur „noch nicht dran gewesen".
   ═══════════════════════════════════════════════════════════════════ */
function standSatz(s) {
  if (s.gesamt === 0) return 'fertig';
  const teile = [];
  if (s.aufgaben) teile.push(s.aufgaben + (s.aufgaben === 1 ? ' Aufgabe' : ' Aufgaben'));
  if (s.putz) teile.push(s.putz + (s.putz === 1 ? ' Punkt im Putzplan' : ' Punkte im Putzplan'));
  return teile.join(' und ') + ' offen';
}

exports.tagesUebersicht = region
  .runWith({ timeoutSeconds: 540, memory: '256MB' })
  .pubsub.schedule('30 20 * * *')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    for (const firma of await alleFirmen()) {
      const namen = await alleStudios(firma);
      const keys = Object.keys(namen).sort((a, b) =>
        String(namen[a]).localeCompare(String(namen[b]), 'de'));
      const stand = {};
      for (const k of keys) {
        const s = await offenImStudio(firma, k);
        /* Ein Studio ohne Aufgaben und ohne Putzplan hat nichts zu
           melden. Es als „fertig" aufzufuehren waere gelogen. */
        if (s.dokumente) stand[k] = s;
      }
      /* Ueber die sortierte Liste filtern, nicht Object.keys(stand):
         die Reihenfolge im Postfach soll die alphabetische sein und
         nicht davon abhaengen, wie ein Objekt seine Schluessel haelt. */
      const mitInhalt = keys.filter(k => stand[k]);
      if (!mitInhalt.length) continue;

      /* Wer bekommt welche Zeilen? Der Chef alle, der Leiter seine.
         Eine Uebersicht ueber Studios, fuer die man nicht zustaendig
         ist, ist keine Uebersicht, sondern Rauschen. */
      const empfaenger = {};                    // uid -> [studioKey]
      for (const uid of await kontenImStudio(firma, null, 'chef')) {
        empfaenger[uid] = mitInhalt.slice();   // eigene Liste je Konto
      }
      for (const k of mitInhalt) {
        for (const uid of await kontenImStudio(firma, k, 'leiter')) {
          if (empfaenger[uid]) continue;        // ist schon als Chef dabei
          (empfaenger[uid] = empfaenger[uid] || []).push(k);
        }
      }

      const datum = new Date().toLocaleDateString('de-DE',
        { timeZone: 'Europe/Berlin', weekday: 'long', day: '2-digit', month: '2-digit' });

      for (const uid of Object.keys(empfaenger)) {
        const meine = empfaenger[uid];
        if (!meine.length) continue;
        const fertig = meine.filter(k => stand[k].gesamt === 0).length;
        const zeilen = meine.map(k => namen[k] + ': ' + standSatz(stand[k]));
        const betreff = meine.length === 1
          ? 'Tagesübersicht ' + namen[meine[0]] + ': ' + standSatz(stand[meine[0]])
          : 'Tagesübersicht: ' + fertig + ' von ' + meine.length + ' Studios fertig';
        await teamMail(firma, [uid], betreff,
          'Stand ' + datum + ', 20:30 Uhr:\n\n' + zeilen.join('\n') +
          '\n\nDiese Übersicht kommt einmal am Abend. Unter Einstellungen → ' +
          'Meldungen lässt sie sich abschalten.', 'tagesbericht');
      }
    }
    return null;
  });
/* ── Neue Ankündigung ── */
const _neuerAushang = async (snap, ctx) => {
    const a = snap.data() || {};
    const target = a.target || 'all';
    const tokens = await collectTokens(d => {
      if (!willHaben(d, 'ann')) return false;
      if (target === 'all') return true;
      return inStudio(d, target) || d.role === 'chef';
    }, a.uid, (ctx && ctx.params && ctx.params.firma) || null);
    /* Runde 135/136: eine als wichtig markierte Ankündigung sagt das schon
       in der Push-Nachricht — und was zu tun ist. */
    await sendPush(tokens, wichtigTitel(a), wichtigText(a), null, 'ann');
};
const _ann = beideWelten('announcements/{annId}', _neuerAushang);
exports.onNewAnnouncement = _ann.flach;
exports.onNewAnnouncementF = _ann.firma;

function wichtigTitel(a) {
  return (a && a.wichtig ? '‼️ Wichtig · ' : '📣 ') + ((a && a.from) || 'Leitung');
}
function wichtigText(a) {
  const t = (a && a.text) || '';
  return a && a.wichtig ? t + '\n\nBitte in der App „Gelesen und verstanden" tippen.' : t;
}

/* ══ WICHTIG: EINMAL AM TAG ERINNERN (Runde 136) ═══════════════════════
   Eine wichtige Ankündigung bleibt in der App oben stehen, bis bestätigt
   ist (Runde 135). Wer die App aber nicht öffnet, sieht die Leiste nie.
   Deshalb um 10:05 eine Push-Nachricht an genau die, die noch fehlen.

   - Frühestens 20 Stunden nach dem Aushang (die erste Push-Nachricht kam
     beim Schreiben), höchstens 7 Tage lang. Danach weiss die Leitung aus
     der Liste ohnehin, wen sie ansprechen muss — eine Woche täglicher
     Erinnerungen ist genug.
   - Wer fehlt, rechnet `wichtigFehlende` — dieselbe Regel wie in der App:
     gemeint, aktiv, nicht die Geschäftsführung, nicht der Absender, noch
     nicht in `bestaetigtVon`.
   - Wer Ankündigungen am Gerät abgeschaltet hat, bekommt auch diese nicht
     (willHaben 'ann'): eine Einstellung, die bei „wichtig" nicht gilt,
     wäre keine.
   - Nur über alleFirmen() — wie jeder geplante Lauf ausser den Terminen. */
const WICHTIG_AB_MS = 20 * 3600 * 1000;
const WICHTIG_BIS_MS = 7 * 86400000;
function wichtigFehlende(a, nutzer) {
  const ziel = (a && a.target) || 'all';
  const ja = new Set(Array.isArray(a && a.bestaetigtVon) ? a.bestaetigtVon : []);
  return (nutzer || []).filter((u) => {
    if (!u || !u.uid || u.aktiv === false || u.role === 'chef') return false;
    if (u.uid === (a && a.uid)) return false;
    if (ja.has(u.uid)) return false;
    if (ziel === 'all') return true;
    return Array.isArray(u.studioKeys) && u.studioKeys.indexOf(ziel) >= 0;
  }).map((u) => u.uid);
}
function wichtigFaellig(a, jetzt) {
  const alter = jetzt - ((a && a.ts) || 0);
  return !!(a && a.wichtig) && alter >= WICHTIG_AB_MS && alter <= WICHTIG_BIS_MS;
}
async function wichtigErinnernFirma(firma, jetzt) {
  const snap = await W(firma).collection('announcements').where('wichtig', '==', true).get();
  const offen = snap.docs.map((d) => d.data() || {}).filter((a) => wichtigFaellig(a, jetzt));
  if (!offen.length) return 0;
  const us = await db.collection('users').get();
  const nutzer = [];
  us.forEach((doc) => {
    const d = doc.data() || {};
    if (gehoertZu(d, firma)) nutzer.push({ uid: doc.id, role: d.role, aktiv: d.aktiv, studioKeys: d.studioKeys });
  });
  let gesendet = 0;
  for (const a of offen) {
    const fehlen = new Set(wichtigFehlende(a, nutzer));
    if (!fehlen.size) continue;
    const tokens = await collectTokens((d) => fehlen.has(d.uid) && willHaben(d, 'ann'), null, firma);
    await sendPush(tokens, '‼️ Noch nicht bestätigt · ' + (a.from || 'Leitung'), wichtigText(a), null, 'ann');
    gesendet += tokens.length;
  }
  return gesendet;
}
exports.wichtigErinnern = region
  .runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('5 10 * * *')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    const jetzt = Date.now();
    for (const firma of await alleFirmen()) {
      const n = await wichtigErinnernFirma(firma, jetzt);
      if (n) console.log('Wichtig erinnert (' + (firma || 'flach') + '): ' + n + ' Geräte');
    }
    return null;
  });

/* ── Neue Direktnachricht → Push an den Empfänger ── */
const _neueDm = async (snap, ctx) => {
    const m = snap.data() || {};
    const parts = String(ctx.params.dmId).split('_'); // ['dm', uidA, uidB]
    const peers = parts.slice(1);
    const recipient = peers.find(u => u !== m.uid);
    if (!recipient) return;
    const tokens = await collectTokens(
      d => d.uid === recipient && willHaben(d, 'dm'), m.uid, ctx.params.firma || null);
    const body = m.type === 'checklist' ? '📋 Checkliste' : (m.text || '');
    await sendPush(tokens, m.name || 'Neue Nachricht', body, null, 'dm');
};
const _dm = beideWelten('dms/{dmId}/messages/{msgId}', _neueDm);
exports.onNewDm = _dm.flach;
exports.onNewDmF = _dm.firma;

/* ── Geburtstags-Logik (gemeinsam für den täglichen Lauf und den Test-Auslöser) ──
   Verschickt an alle, deren Geburtstag heute ist, einmal pro Jahr.
   Gibt die Anzahl der gesendeten Grüße zurück. */
async function processBirthdays() {
  const now = new Date();
  const mm = now.getMonth() + 1, dd = now.getDate(), year = now.getFullYear();
  // System-Account (Anzeige) sicherstellen. users bleibt oben — die
  // Firma steht IM Profil, nicht im Pfad.
  await db.collection('users').doc('system')
    .set({ name: 'Geburtstagsgruß 🎂', role: 'chef', system: true }, { merge: true });

  /* Der Glückwunsch landet im Chat DER Firma, zu der die Person gehört.
     Deshalb einmal die Firmenliste holen und je Profil zuordnen, statt
     über alle Firmen zu schleifen — das läse users sonst vierzehnmal. */
  const alle = await alleFirmen();
  const flach = alle.length === 1 && alle[0] === null;

  const snap = await db.collection('users').get();
  let sent = 0;
  for (const doc of snap.docs) {
    const u = doc.data() || {};
    if (!u.bday) continue;
    const p = String(u.bday).split('-');
    if (p.length < 3) continue;
    if (+p[1] !== mm || +p[2] !== dd || u.lastBdayDM === year) continue;

    const firma = flach ? null : (u.firma || 'koerperformen');
    /* Gesperrte oder unbekannte Firma: übergehen. Der flache Pfad wäre
       hier die falsche Rettung — dort liegen die Daten einer anderen. */
    if (!flach && alle.indexOf(firma) < 0) continue;
    const fName = await firmaAnzeigeName(firma);
    const gruss = fName + ' 🎂';

    const uid = doc.id;
    const dmId = 'dm_' + ['system', uid].sort().join('_');
    const ts = Date.now();
    await W(firma).collection('dms').doc(dmId).collection('messages').add({
      uid: 'system', name: gruss,
      /* Der Name der Firma statt eines festen: der Gruss kommt vom
         eigenen Betrieb, nicht von dem, fuer den die App gebaut wurde. */
      text: '🎉 Alles Gute zum Geburtstag, ' + (u.name || '') +
            '! Hab einen tollen Tag. – dein Team von ' + fName,
      ts: ts
    });
    const names = { system: gruss }; names[uid] = u.name || '';
    const readTs = { system: ts };
    await W(firma).collection('dms').doc(dmId).set({
      participants: ['system', uid], names: names,
      last: '🎉 Alles Gute zum Geburtstag!', lastTs: ts, lastSender: 'system', readTs: readTs
    }, { merge: true });
    // Push
    const tokens = await collectTokens(d => d.uid === uid, 'system', firma);
    await sendPush(tokens, gruss, 'Alles Gute zum Geburtstag! 🎉', null, 'home');
    await db.collection('users').doc(uid).update({ lastBdayDM: year });
    sent++;
  }
  return sent;
}

/* ── Täglicher Hinweis auf fällige Aufgaben (morgens um 7:30) ──
   Schaut in allen Studios nach offenen Aufgaben, die heute fällig sind oder
   schon überfällig, und schickt eine kurze Zusammenfassung an die Geräte
   des jeweiligen Studios. Zugewiesene Aufgaben gehen nur an die Person. */
exports.dueTaskReminder = region.pubsub
  .schedule('every day 07:30')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    const endOfDay = new Date();
    endOfDay.setHours(23, 59, 59, 999);
    const limit = endOfDay.getTime();

    for (const firma of await alleFirmen()) {
    // Aufgaben abgeschaltet: dann auch keine Erinnerung an Aufgaben.
    if (!(await featureAn(firma, 'todos'))) continue;
    const studios = await W(firma).collection('studios').listDocuments();
    for (const studioRef of studios) {
      const snap = await studioRef.collection('todos').get();
      const offen = [];
      snap.forEach(doc => {
        const t = doc.data() || {};
        if (t.done) return;                  // erledigt (auch wiederkehrend, grob genug)
        if (!t.due || t.due > limit) return; // noch nicht fällig
        offen.push(t);
      });
      if (!offen.length) continue;

      const studioKey = studioRef.id;
      // Aufgaben mit fester Zuweisung getrennt behandeln
      const zugewiesen = offen.filter(t => t.assignedTo);
      const offenFuerAlle = offen.filter(t => !t.assignedTo);

      for (const t of zugewiesen) {
        const tk = await collectTokens(
          d => d.uid === t.assignedTo && willHaben(d, 'todos'), null, firma);
        await sendPush(tk, 'Aufgabe fällig', t.title || '', 'formi', 'todos');
      }
      if (offenFuerAlle.length) {
        const tk = await collectTokens(
          d => inStudio(d, studioKey) && willHaben(d, 'todos'), null, firma);
        const titel = offenFuerAlle.length === 1
          ? offenFuerAlle[0].title
          : offenFuerAlle.length + ' Aufgaben sind heute fällig';
        await sendPush(tk, 'Erinnerung', titel, 'formi', 'todos');
      }
    }
    }
    return null;
  });

/* ── Ablaufende Nachweise ──
   Erste-Hilfe-Kurs, Trainerlizenz, EMS-Einweisung, jedes mit eigenem
   Ablaufdatum.

   Gemeldet wird an genau drei Tagen: 60 und 14 Tage vorher und am Tag des
   Ablaufs. Nicht taeglich ab Tag 60 — eine Meldung, die 46-mal kommt, liest
   nach der dritten niemand mehr.

   Die Person bekommt ihre eigene Meldung, der Chef eine Sammelmeldung. Die
   Studio-Leitung bekommt nichts: Qualifikationsdaten gehen sie nichts an,
   so steht es auch in firestore.rules. */
const CERT_WARN_TAGE = [60, 14, 0];

exports.certExpiry = region
  .runWith({ timeoutSeconds: 120, memory: '256MB' })
  .pubsub.schedule('every day 08:15')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    const heute = new Date();
    heute.setHours(0, 0, 0, 0);

    for (const firma of await alleFirmen()) {
    let snap;
    try { snap = await W(firma).collection('certificates').get(); }
    catch (e) { console.error('Nachweise lesen:', e); continue; }

    const faellig = [];
    snap.forEach(doc => {
      const c = doc.data() || {};
      if (!c.bis) return;
      const bis = new Date(c.bis + 'T00:00:00');
      if (isNaN(bis.getTime())) return;
      const tage = Math.round((bis.getTime() - heute.getTime()) / 86400000);
      if (CERT_WARN_TAGE.indexOf(tage) < 0) return;
      faellig.push({ uid: c.uid, name: c.name || '', art: c.art || '', bez: c.bez || '', tage: tage });
    });
    if (!faellig.length) continue;

    const NAMEN = {
      ersthelfer: 'Erste-Hilfe-Kurs', trainer: 'Trainerlizenz', ems: 'EMS-Einweisung',
      hygiene: 'Hygieneschulung', brandschutz: 'Brandschutzhelfer', sonstiges: 'Nachweis'
    };
    const bezeichnung = c => (c.art === 'sonstiges' && c.bez) ? c.bez : (NAMEN[c.art] || 'Nachweis');
    const frist = t => t === 0 ? 'laeuft heute ab' : ('laeuft in ' + t + ' Tagen ab');

    // 1. Jede betroffene Person einzeln
    for (const c of faellig) {
      if (!c.uid) continue;
      try {
        const tk = await collectTokens(d => d.uid === c.uid, null, firma);
        await sendPush(tk, 'Nachweis ' + frist(c.tage), bezeichnung(c), 'formi', 'ich');
      } catch (e) { console.error('Nachweis-Push:', e); }
    }

    // 2. Der Chef einmal gesammelt
    try {
      const chefs = [];
      const users = await db.collection('users').get();
      users.forEach(d => {
        const u = d.data() || {};
        if (u.role === 'chef' && gehoertZu(u, firma)) chefs.push(d.id);
      });
      if (chefs.length) {
        const tk = await collectTokens(d => chefs.indexOf(d.uid) >= 0, null, firma);
        const text = faellig.length === 1
          ? (faellig[0].name + ': ' + bezeichnung(faellig[0]) + ' ' + frist(faellig[0].tage))
          : (faellig.length + ' Nachweise laufen demnaechst ab');
        await sendPush(tk, 'Nachweise', text, 'formi', 'chef');
      }
    } catch (e) { console.error('Nachweis-Chefmeldung:', e); }

    console.log('Nachweise' + (firma ? ' (' + firma + ')' : '') + ': ' +
      faellig.length + ' Meldungen verschickt.');
    }
    return null;
  });

/* ── Täglicher Geburtstagsgruß vom System-Account ── */
exports.birthdayGreetings = region.pubsub
  .schedule('every day 08:00')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    await processBirthdays();
    return null;
  });

/* ── TEST-Auslöser: führt den Geburtstags-Check sofort aus ──
   Aufruf:  .../runBirthdayCheckNow?key=GEHEIM
   Der Schlüssel kommt aus der Umgebungsvariable BDAY_TEST_KEY (functions/.env,
   die im GitHub-Workflow aus dem Secret BDAY_TEST_KEY geschrieben wird).
   Ohne korrekten Schlüssel: 403. */
exports.runBirthdayCheckNow = region.https.onRequest(async (req, res) => {
  const expected = process.env.BDAY_TEST_KEY || '';
  const got = String((req.query && req.query.key) || '');
  if (!expected || got !== expected) {
    res.status(403).send('Falscher oder fehlender Schlüssel.');
    return;
  }
  try {
    const sent = await processBirthdays();
    res.status(200).send('OK – Geburtstags-Check ausgeführt. Gesendete Grüße: ' + sent);
  } catch (e) {
    res.status(500).send('Fehler: ' + (e && e.message));
  }
});

/* ============================================================
   MARKETING-APP (marketing.html)
   Zwei geschützte KI-Funktionen über die Gemini-API. Der API-Schlüssel liegt
   nur auf dem Server (functions/.env), nie im Browser.
     marketingChat   Text-Modell (Ideen, Texte, Foto-Analyse)
     marketingImage  Bild-Modell
   ============================================================ */

/* Der Auftrag an das Modell. {firma} wird beim Aufruf ersetzt — hier darf
   kein Firmenname fest stehen, sonst laesst sich ein Kunde Werbetexte fuer
   einen fremden Betrieb schreiben und merkt es nicht: niemand prueft einen
   Text, den er selbst angefordert hat.

   Keine Ortsangabe: welche Standorte ein Betrieb hat, steht in seiner
   Studioliste. */
const MARKETING_SYSTEM_PROMPT =
  'Du bist der Marketing-Assistent des EMS-Studios "{firma}" (Body-Shaping, ' +
  '20-Minuten-EMS-Training, persönliche Betreuung, mehrere Standorte). ' +
  'Du hilfst dem Team bei Marketing-Kampagnen: Ideen, Konzepte, Post-Texte (Instagram, ' +
  'Facebook, Google), Flyer- und Plakat-Texte, Hashtags, Zielgruppen-Ansprache und ' +
  'Verbesserung bestehender Entwürfe. ' +
  'Antworte auf Deutsch. Sei konkret und direkt umsetzbar: liefere fertige Texte statt ' +
  'nur Ratschläge, nenne bei Post-Ideen immer Bildidee + Text + Hashtags, und passe ' +
  'Tonalität und Länge an den genannten Kanal an (Print = kurz und plakativ, ' +
  'Social = nahbar und aktivierend). Wenn ein Foto mitgeschickt wird, analysiere es ' +
  'konkret: Bildwirkung, Ausschnitt, Farben, Text-Overlay-Vorschläge und wofür es ' +
  'sich eignet. Formatiere mit kurzen Überschriften und Listen.';

/* Prüft Login und liefert eine saubere Fehlermeldung für die App */
function requireAuth(context) {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Bitte zuerst einloggen.');
  }
}

/* ── Nur der Chef ──
   „Eingeloggt" ist bei dieser App KEINE Hürde: registrieren kann sich
   jeder selbst (Rolle Mitarbeiter). Für alles, was Geld kostet oder
   Betriebswissen preisgibt, reicht requireAuth deshalb nicht. */
async function requireChef(context) {
  requireAuth(context);
  const snap = await db.collection('users').doc(context.auth.uid).get();
  const rolle = snap.exists ? (snap.data() || {}).role : null;
  if (rolle !== 'chef') {
    throw new functions.https.HttpsError('permission-denied',
      'Dieser Bereich ist der Geschäftsführung vorbehalten.');
  }
  return snap.data() || {};
}

/* ══════════════════════════════════════════════════════════════════════
   BETREIBER-EBENE (Stufe D aus docs/MANDANT-PLAN.md)

   Nur fuer Konten mit admin:true. Das Feld ist bewusst kein Rollenwert: der
   Betreiber bleibt Chef seiner eigenen Firma und ist zusaetzlich Admin.
   Vergeben kann es nur ein Admin, erzwungen in firestore.rules.

   Diese Funktionen legen an, sperren und zaehlen. Sie lesen keinen Chat,
   keine Aufgaben und keine Personendaten fremder Firmen — dabei bleibt es.
   ══════════════════════════════════════════════════════════════════════ */
async function requireAdmin(context) {
  requireAuth(context);
  const snap = await db.collection('users').doc(context.auth.uid).get();
  if (!snap.exists || (snap.data() || {}).admin !== true) {
    throw new functions.https.HttpsError('permission-denied',
      'Dieser Bereich ist dem Betreiber vorbehalten.');
  }
  return snap.data();
}

/* Kennung aus einem Firmennamen. Mit Zufallsendung, damit man Kunden
   nicht durch Raten findet: die Kennung steht im Anmeldelink, und die
   Kundenliste gehoert niemandem ausser dem Betreiber. */
function firmaKennung(name) {
  const rein = String(name || '').toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
  const zufall = Math.random().toString(36).slice(2, 6);
  return (rein || 'firma') + '-' + zufall;
}

/* Startpasswort für den ersten Chef einer neuen Firma: 14 Zeichen aus
   einer Menge ohne l/I/0/O, jedes aus crypto.randomInt (gleichverteilt). */
const START_PW_ZEICHEN = 'abcdefghjkmnpqrstuvwxyzACDEFGHJKLMNPQRSTUVWXYZ23456789';
function startPasswort() {
  const crypto = require('crypto');
  let pw = '';
  for (let i = 0; i < 14; i++) pw += START_PW_ZEICHEN[crypto.randomInt(START_PW_ZEICHEN.length)];
  return pw;
}

/* ── Firma anlegen ──
   Firma, Anmeldekonto des ersten Chefs und dessen Profil in einem Zug:
   einzeln ist nichts davon brauchbar.

   Das Passwort wird hier erzeugt und einmal zurueckgegeben. Es wird nirgends
   gespeichert, weder in Firestore noch im Protokoll. */
exports.firmaAnlegen = region
  .https.onCall(async (data, context) => {
    await requireAdmin(context);
    const name = String((data && data.name) || '').trim();
    const email = String((data && data.email) || '').trim().toLowerCase();
    /* Wie viele Studios hat der Betrieb? Nicht jeder hat vierzehn.
       Voreinstellung 1: der haeufigste Fall ist ein einzelnes Studio,
       und anhaengen kann der Chef selbst jederzeit. */
    const anzahl = Math.min(50, Math.max(1, Math.floor(Number(
      (data && data.studios) || 1)) || 1));
    if (name.length < 2) {
      throw new functions.https.HttpsError('invalid-argument', 'Bitte einen Firmennamen angeben.');
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new functions.https.HttpsError('invalid-argument', 'Bitte eine gueltige E-Mail angeben.');
    }

    const kennung = firmaKennung(name);
    // Kennung schon vergeben? Bei vier Zufallszeichen unwahrscheinlich,
    // aber "unwahrscheinlich" ist kein Grund, es nicht zu pruefen.
    if ((await db.collection('firmen').doc(kennung).get()).exists) {
      throw new functions.https.HttpsError('already-exists',
        'Kennung bereits vergeben. Bitte noch einmal versuchen.');
    }

    /* Gibt es die Adresse schon? Dann NICHT stillschweigend
       weiterverwenden - das Konto gehoert bereits jemandem, womoeglich
       in einer anderen Firma. */
    let vorhanden = null;
    try { vorhanden = await admin.auth().getUserByEmail(email); } catch (e) { /* gut so */ }
    if (vorhanden) {
      throw new functions.https.HttpsError('already-exists',
        'Diese E-Mail hat bereits ein Konto. Bitte eine andere verwenden.');
    }

    // Passwort: lang genug, damit es nicht geraten wird, und aus einer
    // Zeichenmenge ohne Verwechslungsgefahr (kein l/I/0/O). Der Zufall
    // kommt aus crypto.randomInt, nicht aus Math.random (Runde 142):
    // Math.random ist nicht für Geheimnisse gemacht.
    const passwort = startPasswort();

    const konto = await admin.auth().createUser({
      email: email, password: passwort, displayName: 'Geschaeftsfuehrung',
    });

    await db.collection('firmen').doc(kennung).set({
      name: name,
      aktiv: true,
      angelegtAm: Date.now(),
      angelegtVon: context.auth.uid,
      zahlKonten: 1,
      zahlStudios: anzahl,
    });

    /* ── Die Studioliste MUSS hier entstehen ──
           Ohne dieses Dokument faellt die App auf KONFIG.studios zurueck, und
           das sind die vierzehn Standorte von Koerperformen. Ein neuer Kunde
           saehe beim ersten Anmelden die Standortliste eines fremden Betriebs.
    
           Die Namen sind neutral ("Studio 1"), umbenannt wird unter
           Verwaltung → Standorte. Die Kennungen (studio-0, studio-1, …) bleiben
           dabei stehen — daran haengen spaeter Aufgaben und Putzplaene. */
    const liste = [];
    for (let i = 0; i < anzahl; i++) {
      liste.push({ id: 'studio-' + i, name: 'Studio ' + (i + 1), aktiv: true });
    }
    await db.collection('firmen').doc(kennung)
      .collection('config').doc('studios')
      .set({ liste: liste, naechste: anzahl });

    await db.collection('users').doc(konto.uid).set({
      name: 'Geschaeftsfuehrung',
      email: email,
      role: 'chef',
      firma: kennung,
      studios: [],
      studioKeys: [],
      createdAt: Date.now(),
    });

    /* ── Die Testphase beginnt beim Anlegen, nicht beim ersten Klick ──
       JEDE NEUE FIRMA BEKOMMT HIER EINEN EINTRAG, und das ist der
       eigentliche Schalter der Paywall: "kein Eintrag" heisst ueberall
       sonst "voller Zugriff" — dabei bleibt es, denn darauf steht der
       Bestandsschutz. Neu ist nur, dass es ab jetzt keine Firma mehr
       OHNE Eintrag gibt. Wer heute schon da ist, bleibt offen; wer
       morgen dazukommt, hat eine Frist.

       Waere es andersherum geloest — "kein Eintrag" heisst "zu" —,
       ginge am Tag der Auslieferung jeder Bestandskunde zu, und der
       Fehler faellt erst auf, wenn das Telefon klingelt. */
    const tage = Math.max(1, Number(process.env.TEST_TAGE || 30));
    await db.collection('firmen').doc(kennung)
      .collection('abo').doc('aktuell').set({
        stufe: 'basic',
        status: 'test',
        netto: 0,
        bisAm: Date.now() + tage * 86400000,
        offenSeit: null,
        leiter: null,
        jeGezahlt: false,
        vonHand: false,
        firmaName: name,
        notiz: 'Testphase ' + tage + ' Tage, beim Anlegen gesetzt',
        gesetztVon: context.auth.uid,
        gesetztAm: Date.now(),
      });

    return {
      kennung: kennung, uid: konto.uid, passwort: passwort,
      studios: anzahl, testTage: tage,
    };
  });

/* ── Bestandsschutz ───────────────────────────────────────────────────
   Einmal laufen zu lassen, bevor die Paywall scharf wird: jede Firma,
   die es HEUTE schon gibt und die noch keinen Abo-Eintrag hat, bekommt
   fest 'gratis'.

   Warum ueberhaupt, wo "kein Eintrag" doch vollen Zugriff bedeutet?
   Weil diese Regel eines Tages jemandem zu lasch vorkommt. Steht bei
   jedem Bestandskunden ausdruecklich 'gratis', ueberlebt der
   Bestandsschutz auch die Aenderung, die ihn sonst still abraeumt —
   und man sieht in der Liste, dass es Absicht war und kein leeres Feld.

   ANSEHEN IST DIE VOREINSTELLUNG. Geschrieben wird nur mit
   wirklich:true — dieselbe Vorsichtsregel wie bei den Werkzeugen unter
   tools/, und aus demselben Grund: ein Lauf, der ueber alle Kunden
   geht, soll man erst sehen und dann ausfuehren. */
exports.bestandsschutz = region
  .https.onCall(async (data, context) => {
    await requireAdmin(context);
    const wirklich = !!(data && data.wirklich);
    const firmen = await db.collection('firmen').get();

    const betroffen = [];
    for (const f of firmen.docs) {
      const abo = await f.ref.collection('abo').doc('aktuell').get();
      if (abo.exists) continue;                 // hat schon einen Zustand
      betroffen.push({ kennung: f.id, name: (f.data() || {}).name || '' });
      if (!wirklich) continue;
      await f.ref.collection('abo').doc('aktuell').set({
        stufe: 'premium',
        status: 'gratis',
        netto: 0,
        bisAm: null,
        offenSeit: null,
        leiter: null,
        jeGezahlt: false,
        /* vonHand, damit die naechtliche Uhr diesen Eintrag nie
           anfasst. Bestandsschutz ist eine Entscheidung. */
        vonHand: true,
        firmaName: (f.data() || {}).name || '',
        notiz: 'Bestandsschutz — war vor der Paywall da',
        gesetztVon: context.auth.uid,
        gesetztAm: Date.now(),
      });
    }
    return {
      ok: true,
      wirklich: wirklich,
      anzahl: betroffen.length,
      firmen: betroffen,
    };
  });

/* ══════════════════════════════════════════════════════════════════════
   DAS ABO — ZUSTAENDE UND WAS SIE ERLAUBEN (Stufe C/D aus ABO-PLAN.md)

   'gratis' ist ein eigener Zustand, kein Preis von 0: eine Entscheidung,
   kein Zahlungsausfall — und darf nie in die Mahnstufen geraten. Genau
   darauf steht der Bestandsschutz fuer Koerperformen.

   DIE LEITER IST EINE EINBAHNSTRASSE NACH UNTEN, und sie wird nicht aus
   dem vorigen Zustand weitergestellt, sondern jedes Mal neu aus EINEM
   Datum gerechnet (offenSeit). Der Unterschied ist der zwischen einer
   Uhr, die man aufziehen muss, und einer, die man ablesen kann: laeuft
   der Zeitplan einen Tag nicht, steht eine weitergestellte Leiter still
   und ein Kunde behaelt Zugang, den er nicht mehr hat. Eine gerechnete
   holt den Tag beim naechsten Lauf von selbst auf.
   ══════════════════════════════════════════════════════════════════ */
const ABO_STUFEN = ['basic', 'premium'];

const ABO_STATUS = [
  'gratis',      // zahlt nie. Bestandsschutz, eigener Betrieb, Sonderfaelle
  'test',        // Testphase, laeuft bis bisAm
  'aktiv',       // bezahlt
  'gekuendigt',  // gekuendigt, laeuft aber noch bis bisAm
  'faellig',     // Zahlung offen — Tag 0
  'mahnung1',    // Tag 7
  'mahnung2',    // Tag 14
  'nurlesen',    // Tag 21 — sehen ja, aendern nein
  'zu',          // Tag 35 — kein Zugang mehr
];

/* Was ein Zustand erlaubt. DREI Stufen, und die Aufzaehlung steht
   ausdruecklich hier und nicht als Vergleich "ab Stufe X": wer eine
   Leiter mit > vergleicht, sperrt beim Einfuegen eines neuen Zustands
   versehentlich den halben Kundenstamm aus.

   KEIN EINTRAG HEISST VOLLER ZUGRIFF. Das ist der heutige Zustand fuer
   den eigenen Betrieb und fuer jeden Kunden, bei dem noch nichts
   eingetragen ist — ein Kunde, dem die App zugeht, weil jemand ein Feld
   nicht ausgefuellt hat, waere der schlechtere Fehler. Dieselbe
   Entscheidung wie bei aboStufe() in index.html. */
const ABO_NURLESEN = ['nurlesen'];
const ABO_ZU = ['zu'];

function aboZugriff(status) {
  const s = String(status || '');
  if (ABO_ZU.indexOf(s) >= 0) return 'zu';
  if (ABO_NURLESEN.indexOf(s) >= 0) return 'nurlesen';
  return 'voll';
}

/* ── Die Mahnleiter: zwei, nicht eine ──────────────────────────────────
   Wer schon einmal gezahlt hat, bekommt die lange Leiter aus Abschnitt 3
   des Plans: drei Wochen, in denen das Team GAR NICHTS merkt. Der Grund
   steht dort und gilt unveraendert — eine Aushilfe kann die Rechnung
   nicht bezahlen, und wer sie aussperrt, bestraft die Falsche und
   verliert den Kunden wegen der Sperre statt wegen des Preises.

   Wer noch nie gezahlt hat, dessen Testphase ist abgelaufen. Ihm
   dieselben fuenf Wochen zu geben hiesse, die Paywall abzuschaffen: die
   Testphase waere dann in Wahrheit zehn Wochen lang. Er kommt sofort
   auf nurlesen — sehen und herausholen ja, weiterarbeiten nein — und
   nach zwei Wochen ist zu.

   Beide Leitern lassen 'nurlesen' vor 'zu' stehen, und das ist kein
   Entgegenkommen: Putzplan, Dienstplan und Nachweise sind
   Betriebsunterlagen. Sie von einem Tag auf den anderen unerreichbar zu
   machen ist etwas anderes, als eine Software abzuschalten. */
const LEITERN = {
  lang: [
    { tag: 35, status: 'zu' },
    { tag: 21, status: 'nurlesen' },
    { tag: 14, status: 'mahnung2' },
    { tag: 7, status: 'mahnung1' },
    { tag: 0, status: 'faellig' },
  ],
  kurz: [
    { tag: 14, status: 'zu' },
    { tag: 0, status: 'nurlesen' },
  ],
};

/* WELCHE LEITER GILT, WIRD BEIM BETRETEN FESTGEHALTEN, nicht spaeter
   erraten. Die erste Fassung schloss sie aus "hat je gezahlt" — das
   war an genau einer Stelle falsch: wer regulaer KUENDIGT, hat gezahlt
   und bekaeme die lange Leiter, also fuenf Wochen Vollzugriff nach dem
   Vertragsende. Eine Kuendigung waere damit guenstiger als das Abo.

   Deshalb steht im Eintrag das Feld `leiter`. Gesetzt wird es dort, wo
   der Rueckstand entsteht, und dort ist immer klar, worum es sich
   handelt. `jeGezahlt` bleibt als Angabe fuer die Anzeige, ist aber
   keine Weiche mehr. */
function aboStufeNachTagen(offenSeit, leiterName, jetzt) {
  const leiter = LEITERN[leiterName] || LEITERN.kurz;
  const tage = Math.floor(((jetzt || Date.now()) - offenSeit) / 86400000);
  for (const stufe of leiter) {
    if (tage >= stufe.tag) return stufe.status;
  }
  return leiter[leiter.length - 1].status;
}

/* ── Abo-Zustand von Hand setzen (Stufe A) ────────────────────────────
   Der Betreiber kann jeden Zustand setzen — auch einen aus der
   Mahnleiter, etwa um eine Sperre zurueckzunehmen, waehrend eine
   Ueberweisung noch unterwegs ist.

   Als Function statt als Regel, weil hier gepruefte Werte (Stufennamen,
   Betraege, Datum) und ein Vermerk hingehoeren, wer es gesetzt hat. */

exports.aboSetzen = region
  .https.onCall(async (data, context) => {
    const ich = await requireAdmin(context);
    const kennung = String((data && data.kennung) || '');
    const stufe = String((data && data.stufe) || '');
    const status = String((data && data.status) || '');
    if (!kennung) {
      throw new functions.https.HttpsError('invalid-argument', 'Keine Firma angegeben.');
    }
    if (ABO_STUFEN.indexOf(stufe) < 0) {
      throw new functions.https.HttpsError('invalid-argument',
        'Unbekannte Stufe. Moeglich: ' + ABO_STUFEN.join(', '));
    }
    if (ABO_STATUS.indexOf(status) < 0) {
      throw new functions.https.HttpsError('invalid-argument',
        'Unbekannter Zustand. Moeglich: ' + ABO_STATUS.join(', '));
    }
    if (!(await db.collection('firmen').doc(kennung).get()).exists) {
      throw new functions.https.HttpsError('not-found', 'Diese Firma gibt es nicht (mehr).');
    }

    /* Preise werden NETTO gefuehrt, die Steuer separat — auch solange
       sie 0 % ist. Wer Bruttopreise festschreibt, baut den Umstieg von
       Kleinunternehmer auf Regelbesteuerung spaeter muehsam nach.
       Begruendung in docs/ABO-PLAN.md, Abschnitt 5. */
    let netto = Number((data && data.netto) || 0);
    if (!isFinite(netto) || netto < 0) netto = 0;
    netto = Math.round(netto * 100) / 100;
    /* Gratis heisst gratis. Ein Gratis-Abo mit hinterlegtem Betrag
       waere eine Zeitbombe: sobald spaeter etwas abrechnet, was den
       Betrag liest, bekommt der Chef eine Rechnung, die ihm nie jemand
       angekuendigt hat. */
    if (status === 'gratis') netto = 0;

    let bisAm = (data && data.bisAm) ? Number(data.bisAm) : null;
    if (!bisAm || !isFinite(bisAm) || bisAm <= 0) bisAm = null;

    /* Was vorher dastand, wird gebraucht: jeGezahlt darf eine Hand nicht
       versehentlich loeschen, sonst bekaeme ein langjaehriger Kunde beim
       naechsten Zahlungsausfall die kurze Testphasen-Leiter. */
    const ref = db.collection('firmen').doc(kennung).collection('abo').doc('aktuell');
    const alt = (await ref.get()).data() || {};

    /* Setzt der Betreiber von Hand einen Zustand OBERHALB der Mahnleiter,
       ist der Rueckstand erledigt — also muss die Uhr zurueckgestellt
       werden. Bliebe offenSeit stehen, faende der naechste naechtliche
       Lauf den alten Rueckstand wieder und sperrte sofort erneut. Genau
       so verliert man einen Kunden, dem man gerade geholfen hat. */
    const inLeiter = ['faellig', 'mahnung1', 'mahnung2', 'nurlesen', 'zu'];
    let offenSeit = alt.offenSeit || null;
    let leiter = alt.leiter || null;
    if (inLeiter.indexOf(status) < 0) {
      offenSeit = null;
      leiter = null;
    } else if (!offenSeit) {
      offenSeit = Date.now();
      /* Von Hand in die Leiter gesetzt: die lange, denn das tut der
         Betreiber bei einem zahlenden Kunden, der in Rueckstand ist.
         Steht schon eine drin, bleibt sie. */
      leiter = leiter || 'lang';
    }

    const eintrag = {
      stufe: stufe,
      status: status,
      netto: netto,
      bisAm: bisAm,                                  // null = unbefristet
      offenSeit: offenSeit,                          // null = nichts offen
      leiter: leiter,                                // 'lang' | 'kurz' | null
      /* Einmal wahr, immer wahr: es beschreibt die Vergangenheit.
         Nur noch Anzeige, keine Weiche — siehe aboStufeNachTagen(). */
      jeGezahlt: !!(alt.jeGezahlt || status === 'aktiv' || status === 'gekuendigt'),
      /* Von Hand gesetzt heisst: die Uhr laesst diesen Eintrag in Ruhe,
         bis wieder Bewegung von Stripe kommt. Sonst ueberschreibt der
         naechtliche Lauf eine Entscheidung, die jemand bewusst getroffen
         hat — etwa eine Kulanzfrist, waehrend eine Ueberweisung laeuft. */
      vonHand: true,
      notiz: String((data && data.notiz) || '').slice(0, 300),
      gesetztVon: context.auth.uid,
      gesetztVonName: ich.name || '',
      gesetztAm: Date.now(),
    };
    /* merge, damit die Stripe-Kennungen (kunde, abo) stehen bleiben —
       ein set() ohne merge wuerde die Verbindung zur Kasse kappen, und
       der naechste Webhook fuende die Firma nicht mehr. */
    await ref.set(eintrag, { merge: true });
    return Object.assign({ ok: true, kennung: kennung }, eintrag);
  });

/* ══════════════════════════════════════════════════════════════════════
   DIE KASSE — STRIPE (Stufe C aus docs/ABO-PLAN.md)

   KARTENDATEN FASST DIESE APP NIEMALS AN. Das ist keine Vorsicht,
   sondern der einzige gangbare Weg: wer Kartennummern selbst
   entgegennimmt, faellt unter PCI-DSS, und das ist fuer einen Betrieb
   dieser Groesse unbezahlbar. Der Kunde wird auf eine Seite von Stripe
   geschickt und kommt zurueck. Hier laeuft nur die Kennung des Abos
   durch, nie eine Nummer.

   ALLE SCHLUESSEL KOMMEN AUS process.env. Das Repository ist
   OEFFENTLICH — ein Stripe-Geheimschluessel darin waere nicht nur ein
   Fehler, sondern ein Schaden in echtem Geld, ab der Minute des
   Hochladens. Sie liegen in functions/.env, gefuellt aus
   GitHub-Secrets.

   OHNE SCHLUESSEL PASSIERT NICHTS, und das ist Absicht: fehlt
   STRIPE_SECRET, antworten die drei Endpunkte mit einer klaren Meldung,
   statt zu versuchen und auf halbem Weg liegenzubleiben. Die App kann
   dann alles ausser kassieren — genau der Zustand, in dem sie heute
   ausgeliefert wird.
   ══════════════════════════════════════════════════════════════════ */

let _stripe = null;
function stripeHolen() {
  if (_stripe) return _stripe;
  const key = process.env.STRIPE_SECRET || '';
  if (!key) return null;
  /* Ohne feste Angabe nimmt die Bibliothek die Version, fuer die sie
     gebaut ist. Das ist hier richtig und nicht Bequemlichkeit: eine
     Version festzunageln, die aelter ist als die Bibliothek, hiesse
     Objekte in einer Form zu bekommen, fuer die der eingebaute Code
     nicht geschrieben wurde.

     WICHTIG, UND DAS WAR EIN FEHLER IN DER ERSTEN FASSUNG: diese
     Angabe gilt nur fuer AUFRUFE, die von hier ausgehen. Die Form der
     ZUGESTELLTEN Ereignisse bestimmt der Webhook-Endpunkt im
     Stripe-Dashboard, nicht diese Zeile. Deshalb liest der Haken
     unten beide Formen — siehe aboIdAusRechnung(). */
  _stripe = require('stripe')(key);
  return _stripe;
}

/* ══════════════════════════════════════════════════════════════════════
   DREI FELDER, DIE STRIPE VERSCHOBEN HAT

   Mit der API-Version 2025-03-31 ("basil") sind Felder weggefallen, die
   die erste Fassung dieses Hakens gelesen hat:

   | frueher                          | heute                                        |
   |----------------------------------|----------------------------------------------|
   | invoice.subscription             | invoice.parent.subscription_details.subscription |
   | subscription.current_period_end  | subscription.items.data[0].current_period_end |

   Nachgeprueft im CHANGELOG der installierten Bibliothek, nicht aus dem
   Gedaechtnis: „Remove support for ... `subscription` ... on `Invoice`"
   und „Remove support for `current_period_end` ... on `Subscription`".

   WARUM DAS NICHT MIT EINER VERSIONSANGABE ZU LOESEN IST: die Form der
   zugestellten Ereignisse haengt am WEBHOOK-ENDPUNKT im Dashboard, nicht
   am Client. Wer den Endpunkt heute anlegt, bekommt die neue Form —
   egal, was hier steht. Und wer spaeter die Kontoversion hochzieht,
   aendert sie erneut.

   Der Fehler waere leise gewesen: die Firma wuerde ueber den Kunden
   trotzdem gefunden, aber `bisAm` bliebe leer und die Abo-Kennung
   fehlte. In der App staende dann „laeuft" ohne Datum, und die
   Kuendigung ueber das Portal fiele auf die Uhr zurueck. Nichts davon
   wirft einen Fehler — es stimmt nur nicht.

   Also beide Formen lesen. Die neue zuerst, weil sie die kuenftige ist.
   ══════════════════════════════════════════════════════════════════ */

/* Stripe liefert Verweise entweder als Kennung oder — bei erweiterten
   Objekten — als das ganze Objekt. Beides kommt vor, je nachdem wie der
   Endpunkt eingestellt ist. Wer das nicht abfaengt, schreibt ein Objekt
   in ein Feld, in dem eine Kennung stehen soll, und merkt es erst beim
   naechsten Aufruf. */
function kennungVon(wert) {
  if (!wert) return null;
  return typeof wert === 'string' ? wert : (wert.id || null);
}

/* Die Abo-Kennung aus einer Rechnung. */
function aboIdAusRechnung(rechnung) {
  if (!rechnung) return null;
  const neu = rechnung.parent
    && rechnung.parent.subscription_details
    && rechnung.parent.subscription_details.subscription;
  return kennungVon(neu || rechnung.subscription);
}

/* Bis wann ist bezahlt? Aus der Rechnung: der Zeitraum der ersten
   Position. Dieses Feld hat Stripe NICHT verschoben. */
function periodeAusRechnung(rechnung) {
  const p = rechnung && rechnung.lines && rechnung.lines.data
    && rechnung.lines.data[0] && rechnung.lines.data[0].period;
  return p && p.end ? p.end * 1000 : null;
}

/* Bis wann laeuft ein Abo? Alt am Abo selbst, neu an der ersten
   Position. */
function periodeAusAbo(abo) {
  if (!abo) return null;
  const alt = abo.current_period_end;
  const neu = abo.items && abo.items.data && abo.items.data[0]
    && abo.items.data[0].current_period_end;
  const s = neu || alt;
  return s ? s * 1000 : null;
}

/* Wohin Stripe den Kunden zurueckschickt. Aus der Umgebung, damit der
   Probelauf nicht in den Betrieb zurueckfaellt — ein Kunde, der nach
   dem Bezahlen in der falschen App landet, haelt sie fuer kaputt. */
function appAdresse() {
  return (process.env.APP_URL || 'https://formenchat.web.app').replace(/\/+$/, '');
}

/* Zwei Posten je Stufe: der Grundpreis und der Aufschlag JE WEITEREM
   Studio. Genau die Form aus Abschnitt 4 des Plans — "je Studio,
   Mitarbeiter unbegrenzt". Die Preis-Kennungen legt man in Stripe an;
   hier stehen nur ihre Namen. */
function preiseFuer(stufe) {
  if (stufe === 'premium') {
    return {
      grund: process.env.STRIPE_PREIS_PREMIUM || '',
      studio: process.env.STRIPE_PREIS_PREMIUM_STUDIO || '',
    };
  }
  return {
    grund: process.env.STRIPE_PREIS_BASIC || '',
    studio: process.env.STRIPE_PREIS_BASIC_STUDIO || '',
  };
}

/* Wie viele Studios hat dieser Betrieb gerade? Die Zahl geht als Menge
   in den zweiten Posten. Stillgelegte Studios zaehlen nicht mit —
   sonst zahlt jemand fuer einen Standort, den er geschlossen hat. */
async function studiozahl(firma) {
  try {
    const d = await db.collection('firmen').doc(firma)
      .collection('config').doc('studios').get();
    const liste = d.exists ? (d.data().liste || []) : [];
    const offen = liste.filter(x => x && x.aktiv !== false).length;
    return Math.max(1, offen);
  } catch (e) {
    console.warn('studiozahl (' + firma + '):', e.message);
    return 1;
  }
}

function keineKasse() {
  return new functions.https.HttpsError('failed-precondition',
    'Die Bezahlung ist noch nicht eingerichtet. Bitte an den Betreiber wenden.');
}

/* ── Die Firma fuer die KASSE ─────────────────────────────────────────
   Bewusst NICHT firmaVonProfil(): das weist eine stillgelegte Firma ab
   — mit gutem Grund, denn dort geht es darum, nicht in fremde Daten zu
   schreiben.

   HIER WAERE DIESELBE PRUEFUNG DIE FALLE: ein Betrieb, der wegen
   Nichtzahlung stillgelegt ist, ist genau der, der zahlen will. Wer
   ihm die Kasse verschliesst, hat eine Sperre gebaut, aus der es
   keinen Weg zurueck gibt — und einen Kunden verloren, der bezahlen
   wollte.

   Geprueft wird deshalb nur, dass es die Firma ueberhaupt gibt: eine
   archivierte (geloeschte) Firma hat kein Dokument mehr, und fuer die
   waere ein Abo sinnlos. */
async function firmaFuerKasse(profil) {
  const f = (profil || {}).firma || KONFIG_FIRMA_RUECKFALL;
  if (!f) {
    throw new functions.https.HttpsError('failed-precondition',
      'Für diesen Betrieb gibt es noch keine Firmenkennung.');
  }
  const d = await db.collection('firmen').doc(f).get();
  if (!d.exists) {
    throw new functions.https.HttpsError('not-found',
      'Diesen Betrieb gibt es nicht mehr.');
  }
  return f;
}
const KONFIG_FIRMA_RUECKFALL = 'koerperformen';

/* ── Zur Kasse ────────────────────────────────────────────────────────
   Nur der Chef. Ein Mitarbeiter, der ein Abo fuer seinen Betrieb
   abschliesst, waere ein Vertrag ohne Vertretungsmacht. */
/* Stand der AGB, dem an der Kasse zugestimmt wird. Derselbe Wert wie
   AGB_STAND in index.html — tests/test-rechtliches.js prüft, dass beide
   gleich sind. */
const AGB_STAND = '2026-09-25';

exports.stripeKasse = region
  .https.onCall(async (data, context) => {
    const ich = await requireChef(context);
    const stripe = stripeHolen();
    if (!stripe) throw keineKasse();

    const firma = await firmaFuerKasse(ich);
    const stufe = ABO_STUFEN.indexOf(String((data && data.stufe) || '')) >= 0
      ? String(data.stufe) : 'basic';
    const preise = preiseFuer(stufe);
    if (!preise.grund) throw keineKasse();

    /* Runde 114: ohne Bestätigung keine Kasse. Die App zeigt den Haken
       (Unternehmer § 14 BGB, AGB, AV-Vertrag) und schickt den Stand mit;
       hier wird er ein zweites Mal geprüft — eine Grenze nur in der
       Oberfläche ist keine. */
    if (!data || data.unternehmer !== true || data.zustimmung !== AGB_STAND) {
      throw new functions.https.HttpsError('failed-precondition',
        'Bitte bestätige zuerst, dass du für ein Unternehmen buchst und den AGB ' +
        'und dem Vertrag zur Auftragsverarbeitung zustimmst.');
    }
    const ref = db.collection('firmen').doc(firma).collection('abo').doc('aktuell');
    const abo = (await ref.get()).data() || {};
    const studios = await studiozahl(firma);

    const posten = [{ price: preise.grund, quantity: 1 }];
    if (studios > 1 && preise.studio) {
      posten.push({ price: preise.studio, quantity: studios - 1 });
    }

    const firmaDoc = (await db.collection('firmen').doc(firma).get()).data() || {};

    /* client_reference_id UND metadata, und das ist keine Doppelung:
       das erste kommt bei checkout.session.completed zurueck, das
       zweite haengt am Abo selbst und ist noch da, wenn Monate spaeter
       eine Rechnung fehlschlaegt und keine Sitzung mehr existiert. */
    const sitzung = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: posten,
      client_reference_id: firma,
      customer: abo.kunde || undefined,
      customer_email: abo.kunde ? undefined : (ich.email || undefined),
      subscription_data: { metadata: { firma: firma, stufe: stufe } },
      metadata: { firma: firma, stufe: stufe, agb: AGB_STAND },
      allow_promotion_codes: true,
      locale: 'de',
      /* Die Anschrift wird fuer die Rechnung gebraucht — und bei
         Geschaeftskunden in der EU fuer die Frage, ob Reverse Charge
         greift. Das entscheidet Stripe anhand der USt-IdNr., nicht
         diese Funktion. */
      billing_address_collection: 'required',
      tax_id_collection: { enabled: true },
      success_url: appAdresse() + '/?kasse=ok',
      cancel_url: appAdresse() + '/?kasse=ab',
    });

    await ref.set({
      stufeGewuenscht: stufe,
      letzteKasse: Date.now(),
      firmaName: firmaDoc.name || '',
      /* Wer wann welchem Stand zugestimmt hat — der Nachweis, falls es
         je darauf ankommt. */
      zustimmung: { agb: AGB_STAND, av: AGB_STAND, unternehmer: true,
                    am: Date.now(), uid: (context.auth && context.auth.uid) || '', name: ich.name || '' },
    }, { merge: true });

    return { ok: true, url: sitzung.url };
  });

/* ── Rechnungen, Zahlungsmittel, Kuendigung ───────────────────────────
   Alles drei kann Stripe besser als wir, und alles drei gehoert dem
   Kunden. Selbst zu bauen hiesse, Rechnungen selbst zu erzeugen — und
   an deren Pflichtangaben scheitert man leise. */
exports.stripeVerwaltung = region
  .https.onCall(async (data, context) => {
    const ich = await requireChef(context);
    const stripe = stripeHolen();
    if (!stripe) throw keineKasse();

    const firma = await firmaFuerKasse(ich);
    const abo = (await db.collection('firmen').doc(firma)
      .collection('abo').doc('aktuell').get()).data() || {};
    if (!abo.kunde) {
      throw new functions.https.HttpsError('failed-precondition',
        'Für diesen Betrieb liegt noch kein Abo bei der Kasse.');
    }
    const sitzung = await stripe.billingPortal.sessions.create({
      customer: abo.kunde,
      return_url: appAdresse() + '/',
      locale: 'de',
    });
    return { ok: true, url: sitzung.url };
  });

/* ── Der Rueckweg von Stripe ──────────────────────────────────────────
   DIESE ADRESSE IST OEFFENTLICH, und sie setzt den Zustand, der
   darueber entscheidet, ob ein Betrieb arbeiten kann. Wer sie ohne
   Pruefung laesst, hat einen Knopf ins Internet gehaengt, mit dem
   jeder jede Firma freischalten oder sperren kann.

   GEPRUEFT WIRD MIT DER SIGNATUR, NICHT MIT EINEM SCHLUESSEL IN DER
   ADRESSE. Stripe unterschreibt jede Zustellung; constructEvent prueft
   die Unterschrift gegen STRIPE_WEBHOOK_SECRET und wirft, wenn sie
   nicht stimmt.

   UND ZWAR UEBER req.rawBody. Das ist der Punkt, an dem diese Bauart
   still kaputtgeht: Express hat den Text laengst zu einem Objekt
   gemacht, und JSON.stringify(req.body) ergibt NICHT dieselben Bytes —
   andere Reihenfolge, andere Leerzeichen. Die Pruefung schluege dann
   immer fehl, und die Versuchung waere gross, sie "vorerst"
   auszubauen. Firebase legt den Rohtext unter req.rawBody ab; genau
   der gehoert hier hin. */
exports.stripeHaken = region.https.onRequest(async (req, res) => {
  const stripe = stripeHolen();
  const geheim = process.env.STRIPE_WEBHOOK_SECRET || '';
  if (!stripe || !geheim) { res.status(503).send('Kasse nicht eingerichtet'); return; }

  let ereignis;
  try {
    ereignis = stripe.webhooks.constructEvent(
      req.rawBody, req.headers['stripe-signature'], geheim);
  } catch (e) {
    console.error('Stripe-Haken: Unterschrift stimmt nicht —', e.message);
    res.status(400).send('Unterschrift stimmt nicht');
    return;
  }

  try {
    await stripeEreignis(stripe, ereignis);
  } catch (e) {
    /* 500 heisst fuer Stripe: noch einmal versuchen. Genau das wollen
       wir — eine Zustellung, die an einem Netzfehler scheitert, darf
       nicht dazu fuehren, dass ein zahlender Kunde gesperrt bleibt. */
    console.error('Stripe-Haken (' + ereignis.type + '):', e);
    res.status(500).send('später noch einmal');
    return;
  }
  res.status(200).send('ok');
});

/* Die Firma zu einem Stripe-Objekt. Drei Wege, absichtlich in dieser
   Reihenfolge: die Kennung am Abo haelt am laengsten, die an der
   Sitzung gibt es nur beim ersten Mal, und der Kunde ist der Rueckweg,
   wenn beides fehlt. Findet keiner etwas, wird NICHTS gesetzt — lieber
   ein Ereignis, das liegen bleibt und im Protokoll steht, als eines,
   das die falsche Firma trifft. */
async function firmaZuStripe(stripe, obj) {
  const m = (obj && obj.metadata) || {};
  if (m.firma) return m.firma;
  if (obj && obj.client_reference_id) return obj.client_reference_id;

  /* aboIdAusRechnung deckt beide Formen ab; obj.id greift, wenn das
     Ereignis das Abo selbst ist (customer.subscription.*). */
  const aboId = aboIdAusRechnung(obj) || (obj && obj.id);
  if (aboId && String(aboId).startsWith('sub_')) {
    try {
      const s = await stripe.subscriptions.retrieve(String(aboId));
      if (s && s.metadata && s.metadata.firma) return s.metadata.firma;
    } catch (e) { /* weiter unten */ }
  }
  const kunde = obj && obj.customer;
  if (kunde) {
    const t = await db.collectionGroup('abo').where('kunde', '==', kunde).limit(2).get();
    /* Genau EINE Firma darf es sein. Zwei Treffer heissen, dass ein
       Stripe-Kunde an zwei Betrieben haengt — dann ist jede Wahl
       geraten, und geraten wird hier nicht. */
    if (t.size === 1) return t.docs[0].ref.parent.parent.id;
    if (t.size > 1) console.error('Stripe-Kunde ' + kunde + ' haengt an mehreren Firmen.');
  }
  return null;
}

async function stripeEreignis(stripe, ereignis) {
  const obj = ereignis.data.object;
  const firma = await firmaZuStripe(stripe, obj);
  if (!firma) {
    console.error('Stripe: keine Firma zu ' + ereignis.type + ' (' + ereignis.id + ')');
    return;
  }
  const ref = db.collection('firmen').doc(firma).collection('abo').doc('aktuell');

  /* Jedes Ereignis nimmt vonHand zurueck: sobald die Kasse wieder
      spricht, gilt wieder die Kasse. */
  const grund = { vonHand: false, letztesEreignis: ereignis.type, letztesEreignisAm: Date.now() };

  switch (ereignis.type) {
    case 'checkout.session.completed': {
      await ref.set(Object.assign({
        kunde: obj.customer || null,
        /* Checkout.Session.subscription gibt es weiterhin — aber als
           `string | Subscription`. Erweitert liefert Stripe das ganze
           Abo; dann laege hier ein Objekt statt einer Kennung, und der
           naechste Portal-Aufruf suchte nach einem Kunden namens
           [object Object]. */
        abo: kennungVon(obj.subscription),
        stufe: (obj.metadata && obj.metadata.stufe) || 'basic',
      }, grund), { merge: true });
      break;
    }

    case 'invoice.paid': {
      /* Bezahlt ist der einzige Zustand, der die Leiter wirklich
         loescht. Alles andere waere ein Rueckstand, der spaeter
         unerklaerlich wieder auftaucht. */
      await ref.set(Object.assign({
        status: 'aktiv',
        jeGezahlt: true,
        offenSeit: null,
        leiter: null,
        netto: typeof obj.amount_paid === 'number' ? obj.amount_paid / 100 : undefined,
        bisAm: periodeAusRechnung(obj),
        kunde: obj.customer || undefined,
        abo: aboIdAusRechnung(obj) || undefined,
      }, grund), { merge: true });
      break;
    }

    case 'invoice.payment_failed': {
      const alt = (await ref.get()).data() || {};
      await ref.set(Object.assign({
        status: alt.offenSeit ? alt.status : 'faellig',
        /* Die Uhr laeuft ab dem ERSTEN Fehlschlag. Stripe versucht es
           mehrfach; wer bei jedem Versuch neu anfaengt, sperrt nie. */
        offenSeit: alt.offenSeit || Date.now(),
        leiter: alt.leiter || 'lang',
      }, grund), { merge: true });
      break;
    }

    case 'customer.subscription.updated': {
      if (obj.cancel_at_period_end) {
        await ref.set(Object.assign({
          status: 'gekuendigt',
          bisAm: periodeAusAbo(obj),
        }, grund), { merge: true });
      } else if (obj.status === 'active') {
        await ref.set(Object.assign({
          status: 'aktiv', offenSeit: null, leiter: null,
          bisAm: periodeAusAbo(obj),
        }, grund), { merge: true });
      }
      break;
    }

    case 'customer.subscription.deleted': {
      /* Vertragsende. NICHT sofort zu: der Putzplan, die Dienstplaene
         und die Nachweise sind Betriebsunterlagen, und zwei Wochen
         Nur-Lesen sind die Frist, in der jemand sie herausholen kann.

         Die KURZE Leiter, ausdruecklich. Wer gekuendigt hat, hat
         gezahlt — mit der langen Leiter waere eine Kuendigung fuenf
         Wochen Vollzugriff geschenkt und damit guenstiger als das Abo. */
      await ref.set(Object.assign({
        status: 'nurlesen',
        offenSeit: Date.now(),
        leiter: 'kurz',
        abo: null,
      }, grund), { merge: true });
      break;
    }

    default:
      /* Stripe schickt viel. Was hier nicht steht, geht niemanden an —
         aber es wird beantwortet, sonst versucht Stripe es tagelang. */
      break;
  }
}

/* ── Was das TEAM erfahren darf ───────────────────────────────────────
   Der Abo-Eintrag ist fuer den Chef und den Betreiber lesbar und fuer
   sonst niemanden — dort steht, was ein Betrieb zahlt, und das geht
   eine Aushilfe nichts an.

   Trotzdem muss die App jedem sagen koennen „gerade laesst sich nichts
   aendern". Ohne das laeuft ein Mitarbeiter beim Abhaken in einen
   Fehler, und die Oberflaeche behauptet das Gegenteil der Datenbank —
   genau der Zustand, der beim Sperren einer Firma zwei Tage lang
   unbemerkt blieb.

   Deshalb spiegelt dieser Ausloeser NUR DIE STUFE nach
   config/zugriff: voll, nurlesen oder zu. Kein Betrag, kein Datum,
   keine Mahnstufe. Dass ein Betrieb im Rueckstand ist, erfaehrt das
   Team hier nicht — und drei Wochen lang merkt es ohnehin nichts, das
   ist die Entscheidung aus Abschnitt 3 des Plans.

   ALS AUSLOESER UND NICHT ALS AUFRUF IN JEDER FUNKTION: den Zustand
   setzen inzwischen fuenf Stellen (von Hand, vier Stripe-Ereignisse,
   die Uhr, das Anlegen, der Bestandsschutz). Eine davon wuerde man
   irgendwann vergessen, und dann steht in der App etwas anderes als in
   der Datenbank. Hier haengt es an der Aenderung selbst. */
exports.aboZugriffSpiegeln = region
  .firestore.document('firmen/{firma}/abo/aktuell')
  .onWrite(async (change, ctx) => {
    const firma = ctx.params.firma;
    const nach = change.after.exists ? (change.after.data() || {}) : null;
    const vor = change.before.exists ? (change.before.data() || {}) : null;

    /* Zugang ganz entziehen oder zurueckgeben — siehe zuSchalten().
       Steht hier und nicht in der Uhr, weil der Zustand aus vier
       Richtungen kommen kann (Uhr, Stripe, von Hand, Anlegen) und eine
       davon man irgendwann vergisst. */
    await zuSchalten(firma, vor, nach ? nach.status : '');

    const stufeNeu = nach ? aboZugriff(nach.status) : 'voll';
    const stufeAlt = vor ? aboZugriff(vor.status) : 'voll';
    /* Nur bei echter Aenderung schreiben. Sonst loest jede Notiz am
       Abo einen Schreibvorgang aus, den alle Geraete als Aenderung
       zugestellt bekommen. */
    if (stufeNeu === stufeAlt && change.before.exists) return null;

    try {
      await db.collection('firmen').doc(firma)
        .collection('config').doc('zugriff')
        .set({ stufe: stufeNeu, stand: Date.now() });
      console.log('Zugriffsstufe ' + firma + ': ' + stufeAlt + ' → ' + stufeNeu);
    } catch (e) {
      console.error('Zugriffsstufe (' + firma + '):', e.message);
    }
    return null;
  });

/* ══════════════════════════════════════════════════════════════════════
   DIE UHR — die Mahnstufen weiterstellen (Stufe D aus ABO-PLAN.md)

   Laeuft jede Nacht und rechnet fuer jedes Abo den Zustand NEU aus dem
   Datum aus, statt ihn eine Stufe weiterzuschieben. Warum, steht oben
   bei LEITERN: eine Nacht ohne Lauf darf keinem Kunden Zugang
   schenken, den er nicht mehr hat.

   DREI DINGE FASST DIESE UHR NIE AN:
   · 'gratis' — das ist eine Entscheidung, kein Zahlungsausfall. Darauf
     steht der Bestandsschutz fuer Koerperformen und jeden, der die App
     heute benutzt.
   · Eintraege mit vonHand:true — der Betreiber hat bewusst etwas
     gesetzt, etwa eine Kulanzfrist waehrend eine Ueberweisung laeuft.
     Eine Uhr, die eine Entscheidung ueberschreibt, ist keine Hilfe.
   · Firmen ohne Abo-Eintrag — kein Eintrag heisst voller Zugriff, und
     eine Uhr, die daraus einen Rueckstand macht, sperrt den Betrieb
     wegen eines leeren Feldes aus.
   ══════════════════════════════════════════════════════════════════ */

const MAHN_TEXT = {
  faellig: {
    betreff: 'Zahlung offen',
    text: 'die letzte Abbuchung für StudioChat hat nicht geklappt.\n\n' +
      'Meist liegt es an einer abgelaufenen Karte. Unter Verwaltung → System → Abo ' +
      'lässt sich das Zahlungsmittel in einer Minute ändern.\n\n' +
      'Für das Team ändert sich vorerst nichts.',
  },
  mahnung1: {
    betreff: 'Zahlung weiterhin offen',
    text: 'die Zahlung für StudioChat ist seit einer Woche offen.\n\n' +
      'Unter Verwaltung → System → Abo lässt sich das Zahlungsmittel ändern.\n\n' +
      'Für das Team ändert sich weiterhin nichts.',
  },
  mahnung2: {
    betreff: 'Zahlung offen — in einer Woche nur noch lesen',
    text: 'die Zahlung für StudioChat ist seit zwei Wochen offen.\n\n' +
      'In einer Woche lässt sich in der App nichts mehr anlegen oder ändern. ' +
      'Sehen kann das Team dann weiterhin alles.\n\n' +
      'Unter Verwaltung → System → Abo lässt sich das Zahlungsmittel ändern.',
  },
  nurlesen: {
    betreff: 'StudioChat steht jetzt auf Nur-Lesen',
    text: 'in StudioChat lässt sich ab sofort nichts mehr anlegen oder ändern. ' +
      'Alles Vorhandene — Dienstpläne, Putzplan, Nachweise, Dokumente — bleibt ' +
      'sichtbar und lässt sich herausholen.\n\n' +
      'Sobald die Zahlung durch ist, ist alles sofort wieder da.',
  },
  zu: {
    betreff: 'StudioChat ist stillgelegt',
    text: 'der Zugang zu StudioChat ist stillgelegt.\n\n' +
      'Die Daten sind nicht gelöscht. Wer zahlt, ist einen Klick entfernt: ' +
      'die Anmeldung führt die Geschäftsführung weiterhin zur Kasse.',
  },
};

/* Die Chefs einer Firma. Eine Mahnung geht an die Geschaeftsfuehrung
   und an sonst niemanden — eine Aushilfe kann die Rechnung nicht
   bezahlen, und sie hat auch nichts damit zu tun. */
async function chefsVon(firma) {
  try {
    const s = await db.collection('users')
      .where('firma', '==', firma).where('role', '==', 'chef').get();
    return s.docs.filter(d => (d.data() || {}).aktiv !== false).map(d => d.id);
  } catch (e) {
    console.warn('chefsVon (' + firma + '):', e.message);
    return [];
  }
}

/* Absichtlich NICHT ueber teamMail(): das respektiert die
   Abschaltwuensche unter mailAus, und eine Zahlungserinnerung ist
   keine Benachrichtigungseinstellung. Wer sie abschalten koennte,
   erfuehre von der Sperre erst, wenn sie da ist. */
async function mahnMail(firma, status) {
  const vorlage = MAHN_TEXT[status];
  const mailer = getMailer();
  if (!vorlage || !mailer) return 0;
  const uids = await chefsVon(firma);
  if (!uids.length) return 0;
  const adressen = await adressenVon(uids);
  const von = process.env.MAIL_FROM || process.env.SMTP_USER;
  let raus = 0;
  for (const an of adressen) {
    try {
      await mailer.sendMail({
        from: '"StudioChat" <' + von + '>',
        to: an,
        subject: 'StudioChat: ' + vorlage.betreff,
        text: 'Guten Tag,\n\n' + vorlage.text + '\n\nViele Grüße\nStudioChat',
      });
      raus++;
    } catch (e) {
      console.error('Mahnmail an ' + an + ':', e.message);
    }
  }
  return raus;
}

/* ── 'zu' heisst wirklich zu ───────────────────────────────────────────
   Die Schreibsperre haengt an einem get() auf den Abo-Eintrag. Beim
   LESEN dasselbe zu tun, hiesse ein zusaetzlicher Lesevorgang bei
   JEDEM Zugriff der ganzen App — fuer eine Grenze, die hoffentlich nie
   jemanden trifft. Der Vermerk bei hatPremium() in firestore.rules
   sagt aus genau diesem Grund: nicht in inFirma() aufnehmen.

   Also anders herum: 'zu' setzt das Feld `aktiv` auf dem Firmen-
   Dokument, und dieses Feld prueft firmaLaeuft(f) laengst — in
   inFirma(f), also bei jedem Lesen und Schreiben. Kosten: null. Die
   Grenze ist dieselbe wie beim Sperren einer Firma von Hand, und die
   ist erprobt.

   `zuDurchAbo` merkt sich, WER gesperrt hat. Ohne diese Zeile wuerde
   eine eingehende Zahlung eine Firma wieder oeffnen, die der Betreiber
   von Hand stillgelegt hat — aus einem ganz anderen Grund. */
async function zuSchalten(firma, aboVorher, statusNachher) {
  const warZu = (aboVorher || {}).status === 'zu';
  const istZu = statusNachher === 'zu';
  if (warZu === istZu) return;
  const ref = db.collection('firmen').doc(firma);
  try {
    if (istZu) {
      await ref.set({ aktiv: false, zuDurchAbo: true }, { merge: true });
      console.log('Abo-Uhr: ' + firma + ' stillgelegt (Zahlung).');
    } else {
      const f = (await ref.get()).data() || {};
      if (f.zuDurchAbo !== true) {
        console.log('Abo-Uhr: ' + firma + ' bleibt gesperrt — nicht wegen der Zahlung.');
        return;
      }
      await ref.set({ aktiv: true, zuDurchAbo: false }, { merge: true });
      console.log('Abo-Uhr: ' + firma + ' wieder frei.');
    }
  } catch (e) {
    console.error('zuSchalten (' + firma + '):', e.message);
  }
}

/* Den Zustand EINES Abos neu bestimmen. Gibt zurueck, was sich aendern
   soll, oder null. Als eigene Funktion, damit ein Durchlauf sie ohne
   Datenbank und ohne Uhrzeit pruefen kann — die Leiter ist der Teil,
   bei dem ein Fehler Geld und Kunden kostet. */
function aboNeuRechnen(abo, jetzt) {
  if (!abo) return null;                          // kein Eintrag = voller Zugriff
  if (abo.status === 'gratis') return null;       // Entscheidung, kein Rueckstand
  if (abo.vonHand) return null;                   // der Betreiber hat entschieden

  let offenSeit = abo.offenSeit || null;
  let leiter = abo.leiter || null;

  /* Testphase oder gekuendigtes Abo abgelaufen: ab hier laeuft die
     kurze Leiter, und sie laeuft ab dem Ablaufdatum — nicht ab
     heute. Sonst verschenkt ein Lauf, der ein paar Tage aussetzt,
     genau diese Tage. */
  if (!offenSeit && abo.bisAm && jetzt > abo.bisAm &&
      (abo.status === 'test' || abo.status === 'gekuendigt')) {
    offenSeit = abo.bisAm;
    leiter = 'kurz';
  }
  if (!offenSeit) return null;

  const neu = aboStufeNachTagen(offenSeit, leiter || 'kurz', jetzt);
  if (neu === abo.status && offenSeit === abo.offenSeit) return null;
  return { status: neu, offenSeit: offenSeit, leiter: leiter || 'kurz' };
}

async function aboUhrLauf() {
  const jetzt = Date.now();
  let geprueft = 0, geaendert = 0, gemailt = 0;

  let snap;
  try {
    snap = await db.collectionGroup('abo').get();
  } catch (e) {
    console.error('Abo-Uhr: Abos nicht lesbar:', e.message);
    return { geprueft: 0, geaendert: 0, gemailt: 0, fehler: e.message };
  }

  for (const doc of snap.docs) {
    if (doc.id !== 'aktuell') continue;
    const firma = doc.ref.parent.parent ? doc.ref.parent.parent.id : null;
    if (!firma) continue;
    geprueft++;

    const abo = doc.data() || {};
    const aenderung = aboNeuRechnen(abo, jetzt);
    if (!aenderung) continue;

    try {
      await doc.ref.set(Object.assign({ uhrAm: jetzt }, aenderung), { merge: true });
      geaendert++;
      console.log('Abo-Uhr: ' + firma + ' → ' + aenderung.status);
      /* Das Stilllegen haengt am Ausloeser aboZugriffSpiegeln, nicht
         hier: es muss auch dann geschehen, wenn der Zustand von einer
         Stripe-Zustellung oder von Hand kommt. */
      /* Gemailt wird nur bei einem WECHSEL der Stufe, nicht jede
         Nacht. Fuenf gleiche Mahnungen liest niemand mehr. */
      gemailt += await mahnMail(firma, aenderung.status);
    } catch (e) {
      console.error('Abo-Uhr (' + firma + '):', e.message);
    }
  }
  console.log('Abo-Uhr: ' + geprueft + ' geprüft, ' + geaendert + ' geändert, ' +
    gemailt + ' Mails.');
  return { geprueft, geaendert, gemailt };
}

/* 03:45 — nach purgeTrash (03:30), damit sich die beiden Laeufe nicht
   um dieselben Dokumente streiten. */
exports.aboUhr = region
  .runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('45 3 * * *')
  .timeZone('Europe/Berlin')
  .onRun(async () => { await aboUhrLauf(); return null; });

/* Zum Nachsehen, ohne bis 3:45 Uhr zu warten. Nur der Betreiber. */
exports.aboUhrJetzt = region
  .https.onCall(async (data, context) => {
    await requireAdmin(context);
    return await aboUhrLauf();
  });

/* ── Eine Firma löschen ───────────────────────────────────────────────
   Die Daten werden nicht angefasst. Sie bleiben unter firmen/<kennung>/…
   liegen, nur das Elterndokument wandert nach firmenArchiv. Danach findet
   .get() die Firma nicht mehr: alleFirmen() übergeht sie, die Regeln lassen
   niemanden hinein, sie verschwindet aus der Liste. (.get() sieht Dokumente
   ohne Elterneintrag nicht, listDocuments() schon — im Emulator gemessen
   und im Betrieb bestätigt.)

   Kein echtes Löschen, weil ein gekündigter Kunde zwei Wochen später anruft
   und noch eine Auswertung braucht. Endgültig entfernt wird von Hand mit
   einem Werkzeug, nicht mit einem Knopf in einer Oberfläche. */
exports.firmaLoeschen = region
  .https.onCall(async (data, context) => {
    const ich = await requireAdmin(context);
    const kennung = String((data && data.kennung) || '');
    if (!kennung) {
      throw new functions.https.HttpsError('invalid-argument', 'Keine Firma angegeben.');
    }
    /* Dieselbe Sperre wie beim Sperren: die eigene Firma nicht. Sonst
       loescht sich der Betreiber selbst heraus, und es gibt niemanden
       mehr, der ihn zurueckholt. */
    if (kennung === ich.firma) {
      throw new functions.https.HttpsError('failed-precondition',
        'Die eigene Firma kann nicht geloescht werden.');
    }
    const ref = db.collection('firmen').doc(kennung);
    const snap = await ref.get();
    if (!snap.exists) {
      throw new functions.https.HttpsError('not-found', 'Diese Firma gibt es nicht (mehr).');
    }
    const daten = snap.data() || {};

    /* Zaehlen, BEVOR die Firma verschwindet — danach sieht man es nicht
       mehr, und im Archiv soll stehen, was da lag. */
    let konten = 0;
    try {
      const alle = await db.collection('users').get();
      konten = alle.docs.filter(d => (d.data() || {}).firma === kennung).length;
    } catch (e) { console.warn('Konten zaehlen:', e.message); }

    await db.collection('firmenArchiv').doc(kennung).set(Object.assign({}, daten, {
      geloeschtAm: Date.now(),
      geloeschtVon: context.auth.uid,
      zahlKontenBeimLoeschen: konten,
    }));
    await ref.delete();
    return { ok: true, kennung: kennung, konten: konten };
  });

/* ── … und zurückholen ──
   Der Gegenknopf. Ohne ihn waere der Papierkorb keiner. */
exports.firmaZurueckholen = region
  .https.onCall(async (data, context) => {
    await requireAdmin(context);
    const kennung = String((data && data.kennung) || '');
    if (!kennung) {
      throw new functions.https.HttpsError('invalid-argument', 'Keine Firma angegeben.');
    }
    const aRef = db.collection('firmenArchiv').doc(kennung);
    const snap = await aRef.get();
    if (!snap.exists) {
      throw new functions.https.HttpsError('not-found', 'Nichts im Archiv unter dieser Kennung.');
    }
    /* Nicht ueber eine laufende Firma druebersetzen. Kaeme es je dazu,
       waere die Kennung doppelt vergeben - und zwei Betriebe teilten
       sich einen Datenbestand. */
    if ((await db.collection('firmen').doc(kennung).get()).exists) {
      throw new functions.https.HttpsError('already-exists',
        'Unter dieser Kennung laeuft schon wieder eine Firma.');
    }
    const daten = snap.data() || {};
    delete daten.geloeschtAm;
    delete daten.geloeschtVon;
    delete daten.zahlKontenBeimLoeschen;
    daten.aktiv = true;
    daten.zurueckgeholtAm = Date.now();
    await db.collection('firmen').doc(kennung).set(daten);
    await aRef.delete();
    return { ok: true, kennung: kennung };
  });

/* ── Firma sperren oder wieder freigeben ──
   aktiv:false laesst niemanden mehr hinein. Die Daten bleiben
   unangetastet - fuer den Fall, dass eine Rechnung offen ist und
   danach doch bezahlt wird. */
exports.firmaSperren = region
  .https.onCall(async (data, context) => {
    const ich = await requireAdmin(context);
    const kennung = String((data && data.kennung) || '');
    const aktiv = (data && data.aktiv) === true;
    if (!kennung) {
      throw new functions.https.HttpsError('invalid-argument', 'Keine Firma angegeben.');
    }
    /* Die eigene Firma kann der Betreiber nicht sperren. Er saesse
       sonst selbst draussen, und niemand koennte ihn hereinlassen. */
    if (kennung === ich.firma) {
      throw new functions.https.HttpsError('failed-precondition',
        'Die eigene Firma kann nicht gesperrt werden.');
    }
    await db.collection('firmen').doc(kennung).set({ aktiv: aktiv }, { merge: true });
    return { ok: true, aktiv: aktiv };
  });

/* ── Zahlen fuer die Firmenliste ──
   Der Admin darf users nicht lesen - deshalb zaehlt diese Funktion fuer
   ihn. Sie gibt NUR Zahlen zurueck, keine Namen und keine Adressen. */
exports.firmenZahlen = region
  .https.onCall(async (data, context) => {
    await requireAdmin(context);
    const firmen = await db.collection('firmen').get();
    const nutzer = await db.collection('users').get();

    const zahlen = {};
    firmen.docs.forEach(f => { zahlen[f.id] = { konten: 0, letzte: 0 }; });
    nutzer.docs.forEach(u => {
      const d = u.data() || {};
      const f = d.firma || 'koerperformen';
      if (!zahlen[f]) return;
      zahlen[f].konten++;
      if ((d.lastSeen || 0) > zahlen[f].letzte) zahlen[f].letzte = d.lastSeen || 0;
    });

    // Studios je Firma
    await Promise.all(firmen.docs.map(async f => {
      try {
        const st = await db.collection('firmen').doc(f.id)
          .collection('config').doc('studios').get();
        const liste = st.exists ? (st.data().liste || []) : [];
        zahlen[f.id].studios = liste.filter(x => x && x.aktiv !== false).length;
      } catch (e) { zahlen[f.id].studios = 0; }
    }));
    return { zahlen: zahlen };
  });

/* ── Ist diese E-Mail-Adresse bestätigt? ──
   Der Chef soll vor der Freigabe sehen, ob eine Adresse echt ist. Die
   Information liegt in Firebase Auth, nicht in Firestore, und ein Client
   kann sie nur für sich selbst lesen — deshalb hier über das Admin-SDK.

   Der Client darf sich das Feld nicht selbst ins Profil schreiben: genau an
   der Stelle, an der die Angabe etwas wert sein soll, könnte er lügen.

   Zurück kommt nur ein Ja/Nein je Kennung. */
/* ══ Konten ohne Feld "firma" nachtragen ═══════════════════════════════
   users ist die einzige Sammlung ausserhalb von firmen/<kennung>/. Die
   Firmengrenze beim Lesen verlangt deshalb, dass Leser und Konto dieselbe
   Firma tragen — und dass die App gefiltert abfragt, weil Firestore Abfragen
   im Voraus prueft und nicht Dokument fuer Dokument.

   Konten aus der Zeit vor der Mandantenfaehigkeit haben das Feld nicht; fuer
   sie galt die stille Annahme "kein Feld = koerperformen". Diese Funktion
   schreibt sie hin.

   tools/firma-nachtragen.js tut dasselbe, braucht aber die Cloud Shell. Ein
   Wartungsschritt, der einen Rechner mit Google-Zugang voraussetzt, findet
   irgendwann nicht statt.

   Voreinstellung ist Ansehen; geschrieben wird nur mit wirklich:true. Konten
   einer anderen Firma werden nie angefasst — ein Werkzeug, das hier pauschal
   ueberschreibt, verschiebt Kunden in fremde Betriebe. */
exports.kontenNachtragen = region
  .runWith({ timeoutSeconds: 300 })
  .https.onCall(async (data, context) => {
    await requireAdmin(context);
    const firma = String((data && data.firma) || 'koerperformen').trim() || 'koerperformen';
    const wirklich = !!(data && data.wirklich);

    const snap = await db.collection('users').get();
    const ohne = [];
    const liste = [];
    let mit = 0, andere = 0;
    snap.forEach((d) => {
      const v = d.data() || {};
      const f = v.firma;
      if (f === undefined || f === null || String(f).trim() === '') {
        ohne.push(d.id);
        /* MIT NAMEN. Ein Werkzeug, das Konten einer Firma zuordnet, darf
           nicht nur "7 Stueck" melden: wer das druckt, ordnet blind zu.
           Unter den Konten ohne Feld koennen auch die eines Kunden
           sein. Hoechstens 50, damit die Antwort nicht ausufert. */
        if (liste.length < 50) {
          liste.push({
            name: String(v.name || '').slice(0, 60),
            email: String(v.email || '').slice(0, 80),
            rolle: String(v.role || '').slice(0, 20),
            angelegt: v.createdAt || null,
          });
        }
      } else if (f === firma) mit++;
      else andere++;
    });

    if (!wirklich || !ohne.length) {
      return { gesamt: snap.size, mit: mit, andere: andere,
               ohne: ohne.length, liste: liste, geschrieben: 0, firma: firma };
    }

    let geschrieben = 0;
    for (let i = 0; i < ohne.length; i += 400) {
      const stapel = db.batch();
      ohne.slice(i, i + 400).forEach((id) => {
        stapel.set(db.collection('users').doc(id), { firma: firma }, { merge: true });
      });
      await stapel.commit();
      geschrieben += Math.min(400, ohne.length - i);
    }

    /* Nachzaehlen statt behaupten. Bleibt etwas uebrig, sagt die Antwort
       das — und der naechste Schritt (strenge Regel) darf nicht kommen. */
    const nach = await db.collection('users').get();
    let restOhne = 0;
    nach.forEach((d) => {
      const f = (d.data() || {}).firma;
      if (f === undefined || f === null || String(f).trim() === '') restOhne++;
    });
    return { gesamt: nach.size, mit: mit + geschrieben, andere: andere,
             ohne: restOhne, geschrieben: geschrieben, firma: firma };
  });

exports.mailStatus = region
  .https.onCall(async (data, context) => {
    const ich = await requireChef(context);
    const uids = Array.isArray(data && data.uids) ? data.uids.slice(0, 50) : [];
    if (!uids.length) return { stand: {} };

    /* Firma pruefen, nicht nur die Rolle: mit requireChef allein konnte ein Chef
           beliebige Kennungen uebergeben und erfuhr, ob es das Konto gibt und ob
           dessen E-Mail bestaetigt ist — auch bei einem anderen Kunden. Jede
           Kennung wird deshalb erst gegen das eigene Team geprueft. */
    const meine = (ich || {}).firma || 'koerperformen';
    const profile = await db.getAll(
      ...uids.map((u) => db.collection('users').doc(String(u))));
    const erlaubt = {};
    profile.forEach((p) => {
      if (!p.exists) return;
      const f = (p.data() || {}).firma || 'koerperformen';
      if (f === meine) erlaubt[p.id] = true;
    });

    const stand = {};
    await Promise.all(uids.filter((u) => erlaubt[String(u)]).map(async (uid) => {
      try {
        const u = await admin.auth().getUser(String(uid));
        stand[uid] = !!u.emailVerified;
      } catch (e) {
        // Konto gibt es nicht mehr oder Kennung ist Unsinn: kein Grund,
        // den ganzen Aufruf scheitern zu lassen.
        stand[uid] = null;
      }
    }));
    return { stand: stand };
  });

/* ── Zugang wirklich entfernen ──
   Gemeldet aus dem Betrieb: „ich kann eine E-Mail, die ich schon benutzt
   und wieder geloescht habe, nicht noch einmal verwenden."

   Der Grund: „Zugang entfernen" loeschte nur das Profil in Firestore
   (users/<uid>). Das ANMELDEKONTO in Firebase Auth blieb stehen — und
   damit blieb die Adresse belegt. Beim naechsten Anlegen kam
   auth/email-already-in-use, und im Fenster stand eine Meldung, die man
   nicht deuten kann.

   Zweite, schlimmere Seite derselben Sache: der Bestaetigungstext sagte
   „Die Person kann sich danach nicht mehr anmelden." Das stimmte nicht.
   Anmelden ging weiter, es fehlte nur das Profil.

   Ein Profil zu loeschen kann der Chef selbst (firestore.rules). Ein
   Anmeldekonto zu loeschen kann nur der Server — deshalb diese Funktion.

   Drei Absicherungen, jede gegen einen konkreten Missbrauch:
     1. requireChef            kein Mitarbeiter loescht Zugaenge
     2. gleiche Firma          sonst loescht der Chef von A Konten bei B.
                               requireChef allein prueft nur die Rolle.
     3. nicht sich selbst      wer sich selbst entfernt, sperrt sich aus
                               und hinterlaesst eine Firma ohne Chef. */
/* Runde 243: wer geht, nimmt seine Lohn-Angaben mit — Soll je Wochentag
   und Urlaubsanspruch (lohnEinstellungen/zeitregeln, regeln.<uid>) und
   die DATEV-Personalnummer (lohnEinstellungen/datev, personalNr.<uid>).
   Vorher blieben sie stehen, bis jemand die Felder von Hand leerte
   (docs/av/LOESCHKONZEPT.md nannte das als offen). Stempelzeiten und
   Monatsabschlüsse bleiben: für sie gilt die Aufbewahrungsfrist.
   Ein fehlendes Dokument ist kein Fehler — dann gab es nichts. */
async function lohnEintraegeWeg(firma, uid) {
  const F = W(firma).collection('lohnEinstellungen');
  const weg = admin.firestore.FieldValue.delete();
  await Promise.all([
    F.doc('zeitregeln').update(new admin.firestore.FieldPath('regeln', uid), weg),
    F.doc('datev').update(new admin.firestore.FieldPath('personalNr', uid), weg)
  ].map((x) => x.catch((e) => {
    if (!/NOT_FOUND|No document/i.test(String(e.code) + ' ' + e.message)) console.warn('lohnEintraegeWeg:', e.message);
  })));
}

exports.zugangEntfernen = region
  .https.onCall(async (data, context) => {
    const ich = await requireChef(context);
    const uid = String((data && data.uid) || '').trim();
    if (!uid) {
      throw new functions.https.HttpsError('invalid-argument', 'Keine Kennung angegeben.');
    }
    if (uid === context.auth.uid) {
      throw new functions.https.HttpsError('failed-precondition',
        'Den eigenen Zugang kann man hier nicht entfernen.');
    }

    const snap = await db.collection('users').doc(uid).get();
    if (!snap.exists) {
      /* Kein Profil mehr, aber vielleicht noch ein Anmeldekonto — genau
         der Zustand, den die alte Fassung hinterlassen hat. Aufraeumen
         ist hier richtig, sonst bleibt die Adresse fuer immer belegt. */
      let weg = false;
      try { await admin.auth().deleteUser(uid); weg = true; } catch (e) { /* gab es nicht */ }
      return { profil: false, konto: weg };
    }

    const seine = (snap.data() || {}).firma || 'koerperformen';
    const meine = (ich || {}).firma || 'koerperformen';
    if (seine !== meine) {
      throw new functions.https.HttpsError('permission-denied',
        'Dieser Zugang gehört zu einem anderen Betrieb.');
    }

    /* Reihenfolge mit Absicht: erst das Anmeldekonto, dann das Profil.
       Andersherum bliebe bei einem Fehler in der Mitte genau der Zustand
       zurueck, den wir gerade abschaffen — Konto ohne Profil, Adresse
       belegt, niemand sieht es. */
    let konto = false;
    try { await admin.auth().deleteUser(uid); konto = true; }
    catch (e) {
      if (e && e.code !== 'auth/user-not-found') {
        console.error('zugangEntfernen, Auth:', e);
        throw new functions.https.HttpsError('internal',
          'Das Anmeldekonto liess sich nicht entfernen.');
      }
    }
    const altMail = ((await db.collection('users').doc(uid).get()).data() || {}).email;
    await authMailSpurenWeg(uid, altMail);
    await lohnEintraegeWeg((snap.data() || {}).firma || null, uid);
    await db.collection('users').doc(uid).delete();
    return { profil: true, konto: konto };
  });

/* ── Eine belegte Adresse wieder freigeben ──
   Die Funktion oben verhindert neue Fälle. Die ALTEN bleiben: wer schon
   vor dieser Änderung jemanden entfernt hat, hat ein Anmeldekonto ohne
   Profil zurückgelassen — und dessen Adresse ist bis heute belegt. Beim
   Anlegen kommt auth/email-already-in-use, und niemand kann etwas dagegen
   tun, weil die Person in keiner Liste mehr steht.

   Freigegeben wird nur, was wirklich verwaist ist. Gibt es die Person
   noch, ist „freigeben" der falsche Weg — sie steht in der Team-Liste
   und wird dort entfernt, mit Rückfrage. Hier waere es ein Loeschen ohne
   Warnung. Und ein Konto einer anderen Firma bleibt tabu, sonst koennte
   ein Chef fremde Leute aussperren. */
exports.adresseFreigeben = region
  .https.onCall(async (data, context) => {
    const ich = await requireChef(context);
    const email = String((data && data.email) || '').trim().toLowerCase();
    if (!email || email.indexOf('@') < 1) {
      throw new functions.https.HttpsError('invalid-argument', 'Keine E-Mail-Adresse angegeben.');
    }

    let konto = null;
    try { konto = await admin.auth().getUserByEmail(email); }
    catch (e) { return { frei: true, nichtsZuTun: true }; }

    if (konto.uid === context.auth.uid) {
      throw new functions.https.HttpsError('failed-precondition',
        'Das ist die eigene Adresse.');
    }

    const snap = await db.collection('users').doc(konto.uid).get();
    if (snap.exists) {
      const seine = (snap.data() || {}).firma || 'koerperformen';
      const meine = (ich || {}).firma || 'koerperformen';
      if (seine !== meine) {
        throw new functions.https.HttpsError('permission-denied',
          'Diese Adresse gehört zu einem anderen Betrieb.');
      }
      throw new functions.https.HttpsError('failed-precondition',
        'Zu dieser Adresse gibt es noch einen Zugang im Team. ' +
        'Dort entfernen, dann ist sie frei.');
    }

    await admin.auth().deleteUser(konto.uid);
    return { frei: true, entfernt: konto.uid };
  });

/* ── Tagesgrenze für kostenpflichtige Aufrufe ──
   Das Projekt läuft auf Blaze, und eine Budget-Warnung warnt nur, sie stoppt
   nichts. Gezählt wird je Tag und je Art in einem Dokument. Die Grenze soll
   Unfälle abfangen (Fehler in einer Schleife, ein Nachmittag am
   Bild-Generator), nicht normale Arbeit behindern.

   Gezählt wird je Firma. Ein gemeinsamer Zähler wäre einfacher, würde aber
   den einen Kunden für den Übermut des anderen sperren. Das Gesamtrisiko
   (Kundenzahl × Grenze) steuert der Betreiber über die Zahl der Firmen. */
async function tagesGrenze(art, maximum, firma) {
  const tag = new Date().toISOString().slice(0, 10);
  const ref = W(firma).collection('config').doc('nutzung-' + tag);
  const stand = await db.runTransaction(async (t) => {
    const d = await t.get(ref);
    const alt = (d.exists ? d.data() : {}) || {};
    const neu = (alt[art] || 0) + 1;
    t.set(ref, Object.assign({}, alt, { [art]: neu, tag: tag }), { merge: true });
    return neu;
  });
  if (stand > maximum) {
    throw new functions.https.HttpsError('resource-exhausted',
      'Für heute ist die Grenze von ' + maximum + ' Aufrufen erreicht (' + art + '). ' +
      'Das ist eine Kostenbremse, kein Fehler – morgen geht es weiter.');
  }
  return stand;
}

/* Nachrichten aus der App validieren/begrenzen (Text + optionale Bilder) */
function sanitizeMessages(raw) {
  const msgs = Array.isArray(raw) ? raw.slice(-24) : [];
  const out = [];
  for (const m of msgs) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content.slice(0, 20000) });
    } else if (Array.isArray(m.content)) {
      const blocks = [];
      for (const b of m.content.slice(0, 6)) {
        if (!b) continue;
        if (b.type === 'text' && typeof b.text === 'string') {
          blocks.push({ type: 'text', text: b.text.slice(0, 20000) });
        } else if (b.type === 'image' && b.source && b.source.type === 'base64'
          && typeof b.source.data === 'string'
          && ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].indexOf(b.source.media_type) >= 0) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: b.source.media_type, data: b.source.data }
          });
        }
      }
      if (blocks.length) out.push({ role: m.role, content: blocks });
    }
  }
  return out;
}

/* Unsere App-Nachrichtenform ({role, content}) in Geminis "contents"-Form
   übersetzen: role "assistant" → "model", Bild-Blöcke → inlineData. */
function toGeminiContents(messages) {
  return messages.map(m => {
    const role = m.role === 'assistant' ? 'model' : 'user';
    if (typeof m.content === 'string') {
      return { role, parts: [{ text: m.content }] };
    }
    const parts = m.content.map(b => {
      if (b.type === 'text') return { text: b.text };
      return { inlineData: { mimeType: b.source.media_type, data: b.source.data } };
    });
    return { role, parts };
  });
}

/* ── KI-Chat: Ideen, Texte, Foto-Analyse (Gemini) ── */
exports.marketingChat = region
  .runWith({ timeoutSeconds: 300, memory: '512MB' })
  .https.onCall(async (data, context) => {
    // requireChef, nicht requireAuth: sonst benutzt jeder selbst
    // registrierte Zugang den Gemini-Schluessel der Firma.
    const profil = await requireChef(context);
    /* Einmal ermitteln und wiederverwenden: die Firma wird gleich
       zweimal gebraucht (Tagesgrenze und Auftrag ans Modell), und
       firmaVonProfil() prueft dabei auch, ob die Firma stillgelegt
       ist. Zweimal aufrufen hiesse zweimal lesen fuer dieselbe
       Antwort. */
    const firma = await firmaVonProfil(profil);
    await tagesGrenze('marketingChat', 200, firma);
    const apiKey = process.env.GEMINI_API_KEY || '';
    if (!apiKey) {
      throw new functions.https.HttpsError('failed-precondition',
        'GEMINI_API_KEY fehlt. Bitte als GitHub-Secret hinterlegen und Functions neu deployen (siehe ANLEITUNG-MARKETING.txt).');
    }
    const messages = sanitizeMessages(data && data.messages);
    if (!messages.length) {
      throw new functions.https.HttpsError('invalid-argument', 'Keine Nachricht übergeben.');
    }
    const body = {
      systemInstruction: { parts: [{ text: MARKETING_SYSTEM_PROMPT.replace(/\{firma\}/g, await firmaAnzeigeName(firma)) }] },
      contents: toGeminiContents(messages)
    };
    try {
      const resp = await fetch(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(body)
        }
      );
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        console.error('marketingChat HTTP ' + resp.status + ':', JSON.stringify(json).slice(0, 500));
        const msg = resp.status === 429
          ? 'Zu viele Anfragen – bitte kurz warten und erneut versuchen.'
          : 'KI-Anfrage fehlgeschlagen (' + resp.status + '): ' + ((json.error && json.error.message) || 'Unbekannter Fehler');
        throw new functions.https.HttpsError('internal', msg);
      }
      if (json.promptFeedback && json.promptFeedback.blockReason) {
        throw new functions.https.HttpsError('failed-precondition',
          'Die KI hat diese Anfrage abgelehnt. Bitte anders formulieren.');
      }
      const parts = (json.candidates && json.candidates[0] && json.candidates[0].content
        && json.candidates[0].content.parts) || [];
      const text = parts.filter(p => typeof p.text === 'string').map(p => p.text).join('\n').trim();
      return { text: text || 'Keine Antwort erhalten – bitte erneut versuchen.' };
    } catch (e) {
      if (e instanceof functions.https.HttpsError) throw e;
      console.error('marketingChat:', e);
      throw new functions.https.HttpsError('internal',
        'KI-Anfrage fehlgeschlagen: ' + ((e && e.message) || 'Unbekannter Fehler'));
    }
  });

/* Ziel-Pixelmaße pro Seitenverhältnis (lange Kante ~1200-1440px, gut für Social + Web-Vorschau) */
const ASPECT_DIMENSIONS = {
  '1:1':  { w: 1024, h: 1024 },
  '3:4':  { w: 900,  h: 1200 },
  '4:3':  { w: 1200, h: 900  },
  '9:16': { w: 810,  h: 1440 },
  '16:9': { w: 1440, h: 810  }
};
/* Automatischer Qualitäts-Zusatz zum Prompt – deutlich bessere, plakativere
   Ergebnisse als ein reiner Nutzer-Prompt (Pollinations braucht diese Hinweise). */
const IMAGE_QUALITY_SUFFIX =
  ', professionelle Werbefotografie, hochwertig, gestochen scharf, natürliches Licht, ' +
  'ansprechende Bildkomposition, hohe Auflösung, realistisch, kein Text im Bild';

/* ── Bild-Generierung (Pollinations.ai) ──
   Komplett kostenlos, kein Billing/Kreditkarte nötig. Liefert { mime, data } (Base64).
   aspect ist optional: "1:1", "3:4", "4:3", "9:16", "16:9". */
exports.marketingImage = region
  .runWith({ timeoutSeconds: 300, memory: '512MB' })
  .https.onCall(async (data, context) => {
    // Bilder sind der teuerste Aufruf im Projekt - hier zuerst pruefen.
    const profil = await requireChef(context);
    await tagesGrenze('marketingImage', 50, await firmaVonProfil(profil));
    const prompt = String((data && data.prompt) || '').slice(0, 4000).trim();
    if (!prompt) {
      throw new functions.https.HttpsError('invalid-argument', 'Bitte eine Bildbeschreibung eingeben.');
    }
    const aspect = String((data && data.aspect) || '');
    const dims = ASPECT_DIMENSIONS[aspect] || ASPECT_DIMENSIONS['1:1'];
    const seed = Math.floor(Math.random() * 1e9); // verhindert, dass gleiche Prompts immer dasselbe Bild liefern
    const fullPrompt = (prompt + IMAGE_QUALITY_SUFFIX).slice(0, 4000);
    const url = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(fullPrompt) +
      '?width=' + dims.w + '&height=' + dims.h + '&seed=' + seed +
      '&nologo=true&enhance=true&model=flux-realism';
    try {
      const resp = await fetch(url);
      if (!resp.ok) {
        console.error('marketingImage HTTP ' + resp.status);
        throw new functions.https.HttpsError('internal',
          'Bild-Generierung fehlgeschlagen (' + resp.status + '). Bitte kurz warten und erneut versuchen.');
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (!buf.length) {
        throw new functions.https.HttpsError('internal', 'Es wurde kein Bild erzeugt. Bitte erneut versuchen.');
      }
      return {
        mime: resp.headers.get('content-type') || 'image/jpeg',
        data: buf.toString('base64')
      };
    } catch (e) {
      if (e instanceof functions.https.HttpsError) throw e;
      console.error('marketingImage:', e);
      throw new functions.https.HttpsError('internal',
        'Bild-Generierung fehlgeschlagen: ' + ((e && e.message) || 'Unbekannter Fehler'));
    }
  });

/* ============================================================
   GOOGLE-TABELLE (Material und Putzplan)

   Bis 13.8.2026 hat der Browser direkt an die Apps-Script-Web-App
   gesendet. Deren Adresse stand dafür in konfig.js, also im Quelltext,
   den jeder Besucher bekommt — und doPost hat nichts geprüft. Wer die
   Adresse las, konnte in die Tabelle schreiben.

   Ein Token im Browser hätte daran nichts geändert: es stünde neben der
   Adresse. Deshalb geht der Abgleich jetzt über diese Function. Sie
   prüft Anmeldung und Firma, baut die Nutzlast neu auf und legt das
   Token dazu, das nur hier liegt (functions/.env aus GitHub-Secrets).

   Die Adresse selbst ist kein Geheimnis und war nie eines; sie steht
   unten als Rückfall, damit der Abgleich nicht stehenbleibt, solange
   SHEETS_URL nicht gesetzt ist. Geschützt wird über das Token.
   ============================================================ */

const SHEETS_ADRESSE_RUECKFALL =
  'https://script.google.com/macros/s/AKfycbygK9l443-M3GBhVDYTZQ0tNkGRvSRWYMgeOn6ksNdBDLMb6uc21Vm_20XfyUeibXu_aw/exec';

/* SHEETS_FIRMA: welcher Kundschaft die Tabelle gehört. Ohne diese Grenze
   würde ein zweiter Kunde auf derselben Installation seine Studios in
   die Tabelle von Körperformen schreiben. */
function sheetsZiel() {
  return {
    url: (process.env.SHEETS_URL || SHEETS_ADRESSE_RUECKFALL).trim(),
    token: (process.env.SHEETS_TOKEN || '').trim(),
    firma: (process.env.SHEETS_FIRMA || 'koerperformen').trim(),
  };
}

/* Steuerzeichen raus und harte Obergrenze: was hier durchgeht, landet in
   einer Tabellenzelle. */
function sheetsText(wert, maxLaenge) {
  return String(wert === undefined || wert === null ? '' : wert)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .slice(0, maxLaenge);
}
function sheetsZahl(wert) {
  const n = Number(wert);
  return Number.isFinite(n) ? Math.max(0, Math.min(999999, Math.round(n))) : 0;
}

const SHEETS_MAX_STUDIOS = 60;
const SHEETS_MAX_ZEILEN = 500;

/* Die Nutzlast wird neu gebaut, nicht durchgereicht: nur diese Felder
   erreichen die Tabelle, in dieser Länge, mit diesen Typen. Ein
   zusätzliches Feld aus dem Browser fällt dabei weg. */
function sheetsMaterialStudio(roh, wer, wann) {
  return {
    studio: sheetsText(roh.studio, 80),
    studioKey: sheetsText(roh.studioKey, 80),
    items: (Array.isArray(roh.items) ? roh.items : [])
      .slice(0, SHEETS_MAX_ZEILEN)
      .map(it => ({
        name: sheetsText(it && it.name, 200),
        have: sheetsZahl(it && it.have),
        need: sheetsZahl(it && it.need),
      })),
    updatedBy: wer,
    ts: wann,
  };
}

function sheetsPutzStudio(roh, wer, wann) {
  return {
    studio: sheetsText(roh.studio, 80),
    studioKey: sheetsText(roh.studioKey, 80),
    tasks: (Array.isArray(roh.tasks) ? roh.tasks : [])
      .slice(0, SHEETS_MAX_ZEILEN)
      .map(t => ({
        title: sheetsText(t && t.title, 300),
        wiederholung: sheetsText(t && t.wiederholung, 60),
        status: sheetsText(t && t.status, 20),
        erledigtVon: sheetsText(t && t.erledigtVon, 80),
        kuerzel: sheetsText(t && t.kuerzel, 20),
        zeitpunkt: sheetsText(t && t.zeitpunkt, 40),
      })),
    notes: (Array.isArray(roh.notes) ? roh.notes : [])
      .slice(0, SHEETS_MAX_ZEILEN)
      .map(n => ({
        text: sheetsText(n && n.text, 1000),
        by: sheetsText(n && n.by, 80),
        kuerzel: sheetsText(n && n.kuerzel, 20),
        zeit: sheetsText(n && n.zeit, 40),
      })),
    updatedBy: wer,
    ts: wann,
  };
}

/* ── Abgleich anstoßen ──
   Die App schickt { art: 'material' | 'putzplan', studios: [...] } — ein
   Studio oder alle, dieselbe Form. Weitergegeben wird immer die
   Sammelform der Web-App; sie ersetzt die Zeilen der genannten Studios
   und lässt alle anderen stehen. */
exports.sheetsPush = region
  .runWith({ timeoutSeconds: 120 })
  .https.onCall(async (data, context) => {
    requireAuth(context);
    const snap = await db.collection('users').doc(context.auth.uid).get();
    const profil = snap.exists ? (snap.data() || {}) : null;
    /* aktiv:false heisst: wartet auf die Freigabe des Chefs. Ein solches
       Konto sieht in der App nichts und schreibt hier auch nichts. */
    if (!profil || profil.aktiv === false) {
      throw new functions.https.HttpsError('permission-denied',
        'Dieses Konto ist nicht freigeschaltet.');
    }
    const firma = await firmaVonProfil(profil);
    const ziel = sheetsZiel();
    if (!ziel.url) return { ok: false, grund: 'nicht-eingerichtet' };
    if ((firma || 'koerperformen') !== ziel.firma) {
      return { ok: false, grund: 'keine-tabelle' };
    }

    const art = String((data && data.art) || '');
    if (art !== 'material' && art !== 'putzplan') {
      throw new functions.https.HttpsError('invalid-argument',
        'Unbekannte Art: ' + art.slice(0, 40));
    }
    const roh = Array.isArray(data && data.studios) ? data.studios : [];
    if (!roh.length) return { ok: false, grund: 'nichts-zu-senden' };

    /* Kostenbremse wie bei den KI-Aufrufen, hier gegen das Tageskontingent
       von Apps Script (rund 90 Minuten). Ein Fehler in einer Schleife
       würde sonst den echten Abgleich für den Rest des Tages lahmlegen. */
    await tagesGrenze('sheetsPush', 3000, firma);

    const wer = sheetsText(profil.name, 80);
    const wann = Date.now();
    const studios = roh.slice(0, SHEETS_MAX_STUDIOS)
      .filter(s => s && typeof s === 'object')
      .map(s => art === 'material'
        ? sheetsMaterialStudio(s, wer, wann)
        : sheetsPutzStudio(s, wer, wann))
      .filter(s => s.studio || s.studioKey);
    if (!studios.length) return { ok: false, grund: 'nichts-zu-senden' };

    const nutzlast = {
      type: art === 'material' ? 'material-alle' : 'putzplan-alle',
      token: ziel.token,
      studios: studios,
    };

    try {
      const antwort = await fetch(ziel.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(nutzlast),
      });
      const text = (await antwort.text().catch(() => '')).slice(0, 300);
      if (!antwort.ok) {
        console.error('sheetsPush HTTP ' + antwort.status + ': ' + text);
        throw new functions.https.HttpsError('internal',
          'Die Tabelle hat abgelehnt (' + antwort.status + ').');
      }
      /* Apps Script antwortet auch bei eigenen Fehlern mit 200 — deshalb
         wird der Text angesehen. "Token" heisst: das Geheimnis in
         functions/.env passt nicht zu dem im Skript. */
      if (/^Fehler/i.test(text)) {
        console.error('sheetsPush: ' + text);
        throw new functions.https.HttpsError('internal', text);
      }
      return { ok: true, studios: studios.length, antwort: text };
    } catch (e) {
      if (e instanceof functions.https.HttpsError) throw e;
      console.error('sheetsPush:', e);
      throw new functions.https.HttpsError('internal',
        'Abgleich fehlgeschlagen: ' + ((e && e.message) || 'Unbekannter Fehler'));
    }
  });

/* ============================================================
   WACHSTUM & BETRIEB (wachstum.html) – Termin-E-Mails
   Bestätigung beim Anlegen und beim Verschieben, Storno-Nachricht,
   Erinnerung X Stunden vorher und Follow-up danach.

   Versand über SMTP (Nodemailer); Zugangsdaten nur in functions/.env aus
   den GitHub-Secrets, nie im Browser. Einrichtung: docs/MAIL-SETUP.md.
   ============================================================ */

const nodemailer = require('nodemailer');

/* Wie viele Stunden vor dem Termin erinnert bzw. danach nachgefasst wird.
   Über functions/.env änderbar (REMINDER_HOURS / FOLLOWUP_HOURS). */
function reminderHours() { return +(process.env.REMINDER_HOURS || 24) || 24; }
function followupHours() { return +(process.env.FOLLOWUP_HOURS || 3) || 3; }

/* ── Mail an Konten dieser App ────────────────────────────────────────
   Nicht an Endkunden (das macht sendApptMail), sondern an das eigene
   Team: neue Aufgabe, Studio fertig.

   Die Adresse kommt aus Firebase Auth, nicht aus dem Profil: im Profil
   steht sie nur, wenn sie beim Anlegen mitgegeben wurde, und sie kann
   veraltet sein. Auth ist die Stelle, an der man sich wirklich anmeldet.

   Ohne SMTP-Zugang passiert nichts und es wird auch nichts behauptet —
   die Funktion sagt, wie viele Mails wirklich rausgingen. */
async function adressenVon(uids) {
  const raus = [];
  for (const uid of [...new Set(uids)].slice(0, 60)) {
    try {
      const u = await admin.auth().getUser(String(uid));
      if (u && u.email) raus.push(u.email);
    } catch (e) { /* Konto geloescht: dann eben keine Mail */ }
  }
  return raus;
}

/* ── Wer will diese Sorte Mail ueberhaupt? ──
   Aus dem Betrieb: „nicht JEDER Chef soll jede Mail zu jedem Thema
   bekommen." Bei 14 Studios heisst „Studio fertig" bis zu 14 Mails am
   Tag — an jeden Chef.

   Umgesetzt als LISTE DER ABGESCHALTETEN Themen, nicht der
   eingeschalteten. Der Unterschied ist wichtig: ein fehlendes Feld
   bedeutet damit „alles an", und der Bestand verhaelt sich unveraendert.
   Waere es andersherum, bekaeme nach dem Ausrollen niemand mehr etwas,
   bis alle zwoelf Konten von Hand nachgepflegt sind — und gemerkt haette
   es erst, wer eine Mail vermisst.

   Die Sperre liegt am Profil, nicht am Geraet: eine Mail geht an eine
   Adresse, nicht an ein Handy. Der Push-Schalter unter „Meldungen"
   bleibt davon unberuehrt und gilt weiter je Geraet. */
async function mailWillHaben(uids, thema) {
  if (!thema) return uids;
  const raus = [];
  for (const uid of [...new Set(uids)]) {
    try {
      const d = await db.collection('users').doc(String(uid)).get();
      const aus = (d.exists && d.data() && d.data().mailAus) || [];
      if (!Array.isArray(aus) || aus.indexOf(thema) < 0) raus.push(uid);
    } catch (e) {
      /* Profil nicht lesbar: dann lieber senden als stillschweigend
         verschlucken. Eine Mail zu viel merkt man, eine zu wenig nicht. */
      raus.push(uid);
    }
  }
  return raus;
}

async function teamMail(firma, uids, betreff, text, thema) {
  const mailer = getMailer();
  if (!mailer) return 0;
  const gewollt = await mailWillHaben(uids, thema);
  if (!gewollt.length) return 0;
  const adressen = await adressenVon(gewollt);
  if (!adressen.length) return 0;
  const von = process.env.MAIL_FROM || process.env.SMTP_USER;
  const name = await firmaAnzeigeName(firma);
  let gesendet = 0;
  for (const an of adressen) {
    try {
      await mailer.sendMail({
        from: '"' + name + '" <' + von + '>',
        to: an,
        subject: betreff,
        text: text,
      });
      gesendet++;
    } catch (e) {
      console.error('teamMail an ' + an + ':', e.message);
    }
  }
  return gesendet;
}

/* Konten eines Studios: aktiv, gehoert zur Firma, ist dem Studio
   zugeteilt. Der Chef zaehlt nicht mit — er bekommt eigene Meldungen. */
async function kontenImStudio(firma, studioKey, nurRolle) {
  const snap = await db.collection('users').get();
  const raus = [];
  snap.forEach((doc) => {
    const d = doc.data() || {};
    if (d.aktiv === false) return;
    if (!gehoertZu(d, firma)) return;
    if (nurRolle && d.role !== nurRolle) return;
    if (studioKey) {
      const keys = Array.isArray(d.studioKeys) ? d.studioKeys : [];
      if (keys.indexOf(studioKey) < 0) return;
    }
    raus.push(doc.id);
  });
  return raus;
}

/* ══ Anzeigename einer Firma ══════════════════════════════════════════
   Nicht die Kennung (die steht in den Pfaden), sondern der Name, den ein
   Mensch liest. Gebraucht in allem, was das Haus verlaesst: Terminmails,
   Absender, Geburtstagsgruss, Auftrag an das KI-Modell.

   Nirgends davon darf ein Name fest stehen. Terminmails gehen automatisch
   an die Endkunden des Studios, ohne dass jemand sie vorher liest.

   Zwischengespeichert je Aufruf: ein Zeitplan verschickt Dutzende Mails,
   und der Name aendert sich einmal im Jahr. */
const _firmaNamen = {};
async function firmaAnzeigeName(firma) {
  const key = firma || '_flach';
  if (_firmaNamen[key] !== undefined) return _firmaNamen[key];
  let name = '';
  if (firma) {
    try {
      const d = await db.collection('firmen').doc(firma).get();
      if (d.exists) name = String((d.data() || {}).name || '');
    } catch (e) { console.warn('Firmenname (' + firma + '):', e.message); }
  }
  /* Ohne Firma (flacher Betrieb vor dem Umzug) oder ohne Namen im
     Dokument bleibt es beim bisherigen Wert — sonst stuenden ploetzlich
     namenlose Mails im Postfach von Kundinnen. */
  _firmaNamen[key] = name || 'Körperformen';
  return _firmaNamen[key];
}

/* Standard-Vorlagen. Der Chef kann sie in wachstum.html (Tab "E-Mails")
   überschreiben – die überschriebenen Fassungen liegen in Firestore unter
   emailTemplates/<id> und gewinnen gegen diese Standards.
   Platzhalter: {name} {firma} {studio} {datum} {uhrzeit} {notiz} */
const MAIL_DEFAULTS = {
  confirm: {
    subject: 'Terminbestätigung – {firma} {studio}',
    body: 'Hallo {name},\n\nhiermit bestätigen wir deinen Termin im Studio {studio} von {firma}:\n\nDatum: {datum}\nUhrzeit: {uhrzeit} Uhr\n{notiz}\nBitte komm ein paar Minuten früher und bring bequeme Kleidung mit.\nFalls du den Termin nicht wahrnehmen kannst, gib uns bitte rechtzeitig Bescheid.\n\nBis bald!\nDein Team von {firma} · {studio}'
  },
  reminder: {
    subject: 'Erinnerung: dein Termin morgen – {firma} {studio}',
    body: 'Hallo {name},\n\nkleine Erinnerung an deinen Termin im Studio {studio} von {firma}:\n\nDatum: {datum}\nUhrzeit: {uhrzeit} Uhr\n\nWir freuen uns auf dich!\nDein Team von {firma} · {studio}'
  },
  followup: {
    subject: 'Danke für deinen Besuch – {firma} {studio}',
    body: 'Hallo {name},\n\ndanke, dass du heute bei uns im Studio {studio} warst – stark gemacht!\nDenk daran, ausreichend zu trinken. Muskelkater in den nächsten Tagen ist völlig normal.\n\nWenn dir das Training gefallen hat, empfiehl uns gern weiter.\nBis zum nächsten Mal!\n\nDein Team von {firma} · {studio}'
  },
  cancel: {
    subject: 'Termin storniert – {firma} {studio}',
    body: 'Hallo {name},\n\ndein Termin am {datum} um {uhrzeit} Uhr im Studio {studio} wurde storniert.\nWenn das ein Versehen war oder du einen neuen Termin möchtest, melde dich gern bei uns.\n\nDein Team von {firma} · {studio}'
  }
};

/* SMTP-Verbindung aus der Umgebung. Fehlen die Zugangsdaten, wird nichts
   versendet (die Termin-Verwaltung funktioniert trotzdem). */
let _mailer = null;
function getMailer() {
  if (_mailer) return _mailer;
  const host = process.env.SMTP_HOST || '';
  const user = process.env.SMTP_USER || '';
  const pass = process.env.SMTP_PASS || '';
  if (!host || !user || !pass) return null;
  const port = +(process.env.SMTP_PORT || 587) || 587;
  _mailer = nodemailer.createTransport({
    host, port,
    secure: port === 465,
    auth: { user, pass }
  });
  return _mailer;
}

/* ══ ANMELDE-MAILS SELBST VERSCHICKEN (Runde 146) ══════════════════════
   Aus dem Betrieb, 6.10.2026: „die Mail Bestätigung geht auch oft nicht,
   und manche Mails kommen nie an auch nicht im Spam".

   NACHGESEHEN, NICHT VERMUTET (im Postfach des Betreibers): die Mails,
   die Firebase selbst verschickt — Adresse bestätigen, Passwort neu —,
   kommen auf ENGLISCH, von noreply@formenchat.firebaseapp.com, und sind
   unterschrieben mit „Your project-873830492257 team". Genau so sieht
   eine Phishing-Mail aus; web.de, GMX und Outlook sortieren so etwas
   still aus, ohne Rückläufer und ohne Spam-Ordner. Die Mails des
   Betriebs (Bericht, Aufgaben, Bestellung) gehen dagegen über das eigene
   Postfach (SMTP) und kommen an: sie stehen dort unter „Gesendet", und
   Rückläufer gab es nur für Adressen, die es nicht gibt.

   Also: dieselben Links, vom Admin-SDK erzeugt, über denselben Weg wie die
   anderen Mails, auf Deutsch, mit StudioChat als Absender. Der Link führt
   in die App (?mode=…&oobCode=…), und die löst ihn erst auf Knopfdruck
   ein: Virenscanner von Firmenpostfächern öffnen Links vorab — ein Link,
   der sich beim Öffnen selbst verbraucht, wäre dann für den Menschen
   „abgelaufen".

   Ohne SMTP oder wenn der Versand scheitert, antwortet die Funktion mit
   einem Fehler, und die App nimmt den alten Weg über Firebase — schlechter
   als vorher wird es nie.

   Bremse: eine Minute Abstand und höchstens 8 am Tag je Konto bzw. je
   Adresse, dazu höchstens 300 am Tag insgesamt. Gmail lässt rund 500
   Mails am Tag zu, und der Monatsbericht soll nicht an einem Spassvogel
   scheitern, der „Passwort vergessen" in Schleife drückt. */
const AUTH_MAIL_ABSTAND_MS = 60 * 1000;
const AUTH_MAIL_PRO_TAG = 8;
const AUTH_MAIL_GESAMT_TAG = 300;

function authMailLink(firebaseLink, modus) {
  let code = '';
  try { code = new URL(firebaseLink).searchParams.get('oobCode') || ''; } catch (e) { code = ''; }
  if (!code) throw new Error('Kein Code im Link');
  return appAdresse() + '/?mode=' + modus + '&oobCode=' + encodeURIComponent(code);
}

function authMailText(art, link, email, name) {
  const gruss = name ? 'Hallo ' + name + ',' : 'Hallo,';
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const knopf = (txt) => '<p style="margin:24px 0"><a href="' + esc(link) + '" style="display:inline-block;padding:12px 20px;' +
    'background:#1f2937;color:#ffffff;border-radius:999px;text-decoration:none;font-weight:700">' + esc(txt) + '</a></p>' +
    '<p style="color:#555;font-size:13px">Falls der Knopf nicht geht, diesen Link öffnen:<br>' + esc(link) + '</p>';
  if (art === 'bestaetigen') {
    const text = gruss + '\n\nbitte bestätige deine E-Mail-Adresse für StudioChat. Öffne dazu diesen Link ' +
      'und tippe dort auf „Adresse bestätigen":\n\n' + link + '\n\n' +
      'Der Link gilt nur begrenzte Zeit. Ist er abgelaufen, forderst du in der App einfach einen neuen an.\n' +
      'Hast du kein Konto bei StudioChat angelegt, kannst du diese Mail löschen.\n\nViele Grüße\nStudioChat';
    return {
      subject: 'Bitte bestätige deine E-Mail-Adresse für StudioChat',
      text,
      html: '<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#111">' +
        '<p>' + esc(gruss) + '</p><p>bitte bestätige deine E-Mail-Adresse für StudioChat.</p>' + knopf('Adresse bestätigen') +
        '<p>Der Link gilt nur begrenzte Zeit. Ist er abgelaufen, forderst du in der App einfach einen neuen an. ' +
        'Hast du kein Konto bei StudioChat angelegt, kannst du diese Mail löschen.</p><p>Viele Grüße<br>StudioChat</p></div>',
    };
  }
  const text = gruss + '\n\njemand — hoffentlich du — möchte das Passwort für ' + email + ' bei StudioChat neu setzen. ' +
    'Öffne diesen Link und wähle ein neues Passwort (mindestens 8 Zeichen):\n\n' + link + '\n\n' +
    'Warst du das nicht? Dann ignoriere diese Mail — dein Passwort bleibt, wie es ist.\n\nViele Grüße\nStudioChat';
  return {
    subject: 'Neues Passwort für StudioChat',
    text,
    html: '<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#111">' +
      '<p>' + esc(gruss) + '</p><p>jemand — hoffentlich du — möchte das Passwort für <b>' + esc(email) +
      '</b> bei StudioChat neu setzen.</p>' + knopf('Neues Passwort wählen') +
      '<p>Warst du das nicht? Dann ignoriere diese Mail — dein Passwort bleibt, wie es ist.</p><p>Viele Grüße<br>StudioChat</p></div>',
  };
}

/* Gibt '' zurück, wenn gesendet werden darf (und zählt dann mit),
   sonst den Grund. Eine Transaktion, damit zwei schnelle Klicks nicht
   beide durchgehen. */
async function authMailDrosseln(docId, jetzt) {
  const ref = db.collection('mailVersand').doc(docId);
  const gesamt = db.collection('mailVersand').doc('_gesamt');
  const tag = berlinDatum(jetzt);
  return db.runTransaction(async (tx) => {
    const d = (await tx.get(ref)).data() || {};
    const g = (await tx.get(gesamt)).data() || {};
    const heute = d.tag === tag ? (d.n || 0) : 0;
    const alle = g.tag === tag ? (g.n || 0) : 0;
    if (d.zuletzt && jetzt - d.zuletzt < AUTH_MAIL_ABSTAND_MS) return 'gerade';
    if (heute >= AUTH_MAIL_PRO_TAG) return 'genug';
    if (alle >= AUTH_MAIL_GESAMT_TAG) return 'voll';
    tx.set(ref, { zuletzt: jetzt, tag, n: heute + 1 });
    tx.set(gesamt, { tag, n: alle + 1 });
    return '';
  });
}
function authMailDocId(email) {
  return 'pw_' + require('crypto').createHash('sha256').update(String(email).toLowerCase()).digest('hex').slice(0, 40);
}
/* Beim Löschen eines Kontos die Zähler mit weg — Daten, die nur zum
   Bremsen da waren, überleben das Konto nicht. */
async function authMailSpurenWeg(uid, email) {
  const weg = [db.collection('mailVersand').doc(uid).delete()];
  if (email) weg.push(db.collection('mailVersand').doc(authMailDocId(email)).delete());
  await Promise.all(weg.map((x) => x.catch(() => {})));
}

exports.authMailSenden = region.https.onCall(async (data, context) => {
  const art = data && data.art;
  if (art !== 'bestaetigen' && art !== 'passwort') {
    throw new functions.https.HttpsError('invalid-argument', 'Unbekannte Art.');
  }
  const mailer = getMailer();
  if (!mailer) throw new functions.https.HttpsError('failed-precondition', 'kein-smtp');
  const jetzt = Date.now();
  let email, name = '', docId;
  if (art === 'bestaetigen') {
    requireAuth(context);
    const u = await admin.auth().getUser(context.auth.uid);
    if (!u.email) throw new functions.https.HttpsError('failed-precondition', 'Dieses Konto hat keine E-Mail-Adresse.');
    if (u.emailVerified) return { ok: true, schon: true };
    email = u.email;
    name = String(u.displayName || '').slice(0, 60);
    docId = context.auth.uid;
  } else {
    email = String((data && data.email) || '').trim().toLowerCase();
    if (!email || email.length > 200 || !MAIL_MUSTER.test(email)) {
      throw new functions.https.HttpsError('invalid-argument', 'Bitte eine gültige E-Mail-Adresse eingeben.');
    }
    docId = authMailDocId(email);
  }
  const bremse = await authMailDrosseln(docId, jetzt);
  if (bremse) {
    throw new functions.https.HttpsError('resource-exhausted',
      bremse === 'gerade' ? 'Gerade eben schon verschickt. Bitte eine Minute warten — und im Spam nachsehen.'
        : bremse === 'genug' ? 'Heute schon mehrmals verschickt. Bitte im Spam nachsehen oder morgen noch einmal.'
          : 'Gerade sind zu viele Mails unterwegs. Bitte später noch einmal.');
  }
  let link;
  try {
    link = art === 'bestaetigen'
      ? await admin.auth().generateEmailVerificationLink(email)
      : await admin.auth().generatePasswordResetLink(email);
  } catch (e) {
    /* Passwort für eine Adresse ohne Konto: nichts verraten — dieselbe
       Antwort wie bei Erfolg, sonst liesse sich abfragen, wer ein Konto hat. */
    if (art === 'passwort' && /(user|email)[-_]not[-_]found/i.test(String(e.code || '') + ' ' + String(e.message || ''))) {
      return { ok: true };
    }
    console.error('Anmelde-Link (' + art + '):', e.code || '', e.message);
    throw new functions.https.HttpsError('internal', 'Link konnte nicht erzeugt werden.');
  }
  const m = authMailText(art, authMailLink(link, art === 'bestaetigen' ? 'verifyEmail' : 'resetPassword'), email, name);
  const von = process.env.MAIL_FROM || process.env.SMTP_USER;
  try {
    await mailer.sendMail({ from: '"StudioChat" <' + von + '>', to: email, subject: m.subject, text: m.text, html: m.html });
  } catch (e) {
    console.error('Anmelde-Mail (' + art + ') nicht versandt:', e.message);
    throw new functions.https.HttpsError('unavailable', 'versand');
  }
  return { ok: true };
});

/* Vorlage laden (Firestore-Überschreibung → sonst Standard) und Platzhalter füllen */
async function buildMail(tplId, appt, firma) {
  let tpl = MAIL_DEFAULTS[tplId];
  try {
    const snap = await W(firma).collection('emailTemplates').doc(tplId).get();
    if (snap.exists) {
      const d = snap.data() || {};
      if (d.subject && d.body) tpl = { subject: String(d.subject), body: String(d.body) };
    }
  } catch (e) { console.error('emailTemplates/' + tplId + ':', e); }
  const when = new Date(+appt.startsAt || 0);
  const fmt = (opt) => when.toLocaleString('de-DE', Object.assign({ timeZone: 'Europe/Berlin' }, opt));
  const vals = {
    name: appt.customerName || '',
    firma: await firmaAnzeigeName(firma),
    studio: appt.studioName || '',
    datum: fmt({ weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' }),
    uhrzeit: fmt({ hour: '2-digit', minute: '2-digit' }),
    notiz: appt.note ? ('Hinweis: ' + appt.note + '\n') : ''
  };
  const fill = (s) => String(s).replace(/\{(name|firma|studio|datum|uhrzeit|notiz)\}/g, (m, k) => vals[k]);
  return { subject: fill(tpl.subject), text: fill(tpl.body) };
}

/* E-Mail an die Kundin/den Kunden senden und den Versand am Termin vermerken.
   markField z. B. 'mailConfirmedAt' – verhindert Doppel-Versand. */
async function sendApptMail(apptRef, appt, tplId, markField, firma) {
  if (!appt.customerEmail) return false;
  const mailer = getMailer();
  if (!mailer) {
    console.log('E-Mail übersprungen (SMTP nicht konfiguriert):', tplId, apptRef.id);
    return false;
  }
  const mail = await buildMail(tplId, appt, firma);
  const fromAddr = process.env.MAIL_FROM || process.env.SMTP_USER;
  await mailer.sendMail({
    /* Der Absendername steht im Postfach der Kundin — die auffaelligste
       Stelle ueberhaupt. */
    from: '"' + (await firmaAnzeigeName(firma)) + ' ' + (appt.studioName || '') + '" <' + fromAddr + '>',
    to: appt.customerEmail,
    subject: mail.subject,
    text: mail.text
  });
  const patch = {}; patch[markField] = Date.now();
  await apptRef.update(patch).catch(() => {});
  return true;
}

/* ── Termin angelegt → Bestätigung ── */
const _neuerTermin = async (snap, ctx) => {
    const a = snap.data() || {};
    if (a.status === 'storniert') return;
    try { await sendApptMail(snap.ref, a, 'confirm', 'mailConfirmedAt', ctx.params.firma || null); }
    catch (e) { console.error('Bestätigungs-Mail:', e); }
};
const _appt = beideWelten('appointments/{apptId}', _neuerTermin, 'onCreate', { timeoutSeconds: 60 });
exports.onAppointmentCreated = _appt.flach;
exports.onAppointmentCreatedF = _appt.firma;

/* ── Termin geändert → Storno-Mail bzw. neue Bestätigung bei Verschiebung ── */
const _terminGeaendert = async (change, ctx) => {
    const before = change.before.data() || {};
    const after = change.after.data() || {};
    const firma = ctx.params.firma || null;
    try {
      // Stornierung: einmalig Storno-Mail
      if (after.status === 'storniert' && before.status !== 'storniert' && !after.mailCancelledAt) {
        await sendApptMail(change.after.ref, after, 'cancel', 'mailCancelledAt', firma);
        return;
      }
      // Verschiebung eines aktiven Termins: Bestätigung mit neuer Zeit,
      // Erinnerung/Follow-up für die neue Zeit wieder freigeben
      if (after.status !== 'storniert' && +after.startsAt !== +before.startsAt) {
        await change.after.ref.update({
          mailRemindedAt: admin.firestore.FieldValue.delete(),
          mailFollowupAt: admin.firestore.FieldValue.delete()
        }).catch(() => {});
        await sendApptMail(change.after.ref, after, 'confirm', 'mailConfirmedAt', firma);
      }
    } catch (e) { console.error('Termin-Update-Mail:', e); }
};
const _apptUp = beideWelten('appointments/{apptId}', _terminGeaendert, 'onUpdate', { timeoutSeconds: 60 });
exports.onAppointmentUpdated = _apptUp.flach;
exports.onAppointmentUpdatedF = _apptUp.firma;

/* ── Zeitplan: Erinnerungen vorher + Follow-ups danach ──
   Läuft alle 30 Minuten und arbeitet ein Zeitfenster ab; Doppel-Versand
   wird über mailRemindedAt / mailFollowupAt verhindert. */
exports.appointmentMailScheduler = region
  .runWith({ timeoutSeconds: 300 })
  .pubsub.schedule('every 30 minutes')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    const now = Date.now();
    const H = 3600000;

    /* Beide Welten, nicht nur die Firmen-Pfade: wachstum.html schreibt
       Termine weiterhin flach. Siehe alleFirmenUndFlach(). */
    for (const firma of await alleFirmenUndFlach()) {
    // Erinnerungen: Termine innerhalb der nächsten REMINDER_HOURS Stunden
    const remSnap = await W(firma).collection('appointments')
      .where('startsAt', '>=', now)
      .where('startsAt', '<=', now + reminderHours() * H)
      .get();
    for (const doc of remSnap.docs) {
      const a = doc.data() || {};
      if (a.status === 'storniert' || a.mailRemindedAt || !a.customerEmail) continue;
      try { await sendApptMail(doc.ref, a, 'reminder', 'mailRemindedAt', firma); }
      catch (e) { console.error('Erinnerungs-Mail ' + doc.id + ':', e); }
    }

    // Follow-ups: Termine, die vor mind. FOLLOWUP_HOURS Stunden waren
    // (Fenster: letzte 48 Stunden, damit Alt-Daten nicht angeschrieben werden)
    const fuSnap = await W(firma).collection('appointments')
      .where('startsAt', '>=', now - 48 * H)
      .where('startsAt', '<=', now - followupHours() * H)
      .get();
    for (const doc of fuSnap.docs) {
      const a = doc.data() || {};
      if (a.status === 'storniert' || a.mailFollowupAt || !a.customerEmail) continue;
      try { await sendApptMail(doc.ref, a, 'followup', 'mailFollowupAt', firma); }
      catch (e) { console.error('Follow-up-Mail ' + doc.id + ':', e); }
    }
    }
    return null;
  });

/* ============================================================
   MONATSBERICHT PER E-MAIL
   Am ersten Werktag des Monats um 08:00 Uhr an den Chef.

   Nur an Rolle "chef" — der Bericht enthält alle Studios, Studio-Leiter
   bekommen ihn deshalb nicht. Fehlt die SMTP-Einrichtung, passiert nichts
   und es wird protokolliert, statt dass die Funktion abbricht. Die
   Studio-Namen kommen aus den Benutzerprofilen, damit die Liste nicht ein
   zweites Mal gepflegt werden muss.
   ============================================================ */

/* Der Name EINES Studios, für Meldungen. Die Studioliste steht seit dem
   Umzug in der Datenbank (firmen/<kennung>/studios); die Profile sind
   nur der Rückfall, falls dort noch nichts steht. */
async function studioName(firma, key) {
  try {
    const d = await W(firma).collection('studios').doc(String(key)).get();
    const n = d.exists ? (d.data() || {}).name : null;
    if (n) return n;
  } catch (e) { /* Rueckfall unten */ }
  try {
    const map = await studioNameMap(firma);
    if (map[key]) return map[key];
  } catch (e) { /* dann eben die Kennung */ }
  return String(key);
}

/* Kennung "studio-7" → lesbarer Name, soweit aus den Profilen bekannt.
   users liegt weiterhin oben, deshalb wird nach Firma GEFILTERT, nicht
   verschachtelt: sonst stünden im Bericht des einen Kunden die
   Studionamen des anderen. */
async function studioNameMap(firma) {
  const map = {};
  try {
    const snap = await db.collection('users').get();
    snap.forEach(doc => {
      const d = doc.data() || {};
      if (!gehoertZu(d, firma)) return;
      const keys = Array.isArray(d.studioKeys) ? d.studioKeys : [];
      const names = Array.isArray(d.studios) ? d.studios : [];
      keys.forEach((k, i) => { if (names[i] && !map[k]) map[k] = names[i]; });
    });
  } catch (e) { console.error('studioNameMap:', e); }
  return map;
}

/* ALLE Studios, nicht nur die mit Personal.

   Vorher kamen die Studios des Berichts aus studioNameMap(), und die
   liest die Nutzerprofile. Ein Studio, dem gerade niemand zugewiesen
   ist — neu eroeffnet, umgebaut, Leitung gewechselt — tauchte im
   Bericht ueberhaupt nicht auf. Nicht mit Null, sondern gar nicht.
   Genau dort waeren offene Aufgaben am ehesten liegengeblieben, und der
   Bericht haette sie stillschweigend verschwiegen.

   Die Studioliste steht seit dem Umzug in der Datenbank. Die Profile
   bleiben als Rueckfall dabei — flache Altbestaende haben die Sammlung
   noch nicht. */
async function alleStudios(firma) {
  const namen = {};
  try {
    const snap = await W(firma).collection('studios').get();
    snap.forEach(d => { namen[d.id] = ((d.data() || {}).name) || d.id; });
  } catch (e) { console.error('Studios:', e); }
  try {
    const ausProfilen = await studioNameMap(firma);
    Object.keys(ausProfilen).forEach(k => { if (!namen[k]) namen[k] = ausProfilen[k]; });
  } catch (e) { /* dann eben nur die Sammlung */ }
  return namen;
}

/* Zahlen für einen Zeitraum einsammeln */
async function collectMonthly(vonMs, bisMs, firma) {
  const namen = await alleStudios(firma);
  const keys = Object.keys(namen);
  const zeilen = [];
  /* Die Summen heissen NICHT wie die Felder, die sie fuellen. Hier stand
     „let erledigt = 0" — und verdeckte damit die Funktion erledigt(),
     die drei Zeilen weiter unten aufgerufen wird. Der Aufruf warf einen
     TypeError, das try/catch drumherum hat ihn in die Protokollzeile
     geschrieben, und die Funktion lief mit halben Zahlen weiter. Ein
     Bericht, der ploetzlich „0 offen" meldet, sieht aus wie eine gute
     Nachricht. */
  let summeErledigt = 0, offen = 0, ueberfaellig = 0, fehlt = 0;
  let putzErledigt = 0, putzOffen = 0;
  const proPerson = {};
  const jetzt = Date.now();
  /* Was konkret zu tun ist — über alle Studios gesammelt, nicht je
     Studio. Der Bericht soll die Frage „wo muss ich ran" beantworten,
     und die stellt sich über den ganzen Betrieb. */
  const sUeberListe = [];

  for (const key of keys) {
    let sErledigt = 0, sOffen = 0, sUeber = 0;
    try {
      const snap = await W(firma).collection('studios').doc(key).collection('todos').get();
      snap.forEach(doc => {
        const t = doc.data() || {};
        /* Im Zeitraum ERLEDIGT: die Arbeit hat stattgefunden, auch wenn
           eine taegliche Aufgabe inzwischen wieder offen ist. */
        if (t.doneAt && t.doneAt >= vonMs && t.doneAt <= bisMs) {
          sErledigt++; summeErledigt++;
          const wer = t.doneBy || 'Unbekannt';
          proPerson[wer] = (proPerson[wer] || 0) + 1;
        }
        /* AKTUELL offen: hier stand „!t.done", und das zaehlte falsch.
           Eine taegliche Aufgabe, die gestern abgehakt wurde, hat
           done:true und galt damit als erledigt — obwohl sie heute
           wieder ansteht. Die Fertig-Meldung rechnet seit jeher mit
           erledigt(), das die Wiederholung beruecksichtigt. Der Bericht
           hat den offenen Bestand also systematisch zu niedrig
           ausgewiesen, und zwar genau bei den Aufgaben, die jeden Tag
           anfallen. */
        if (!erledigt(t)) {
          sOffen++; offen++;
          if (t.due && jetzt > t.due) {
            sUeber++; ueberfaellig++;
            /* Nicht nur zaehlen, sondern benennen. „3 ueberfaellig" sagt
               niemandem, was zu tun ist; „Brandschutzbegehung, 12 Tage"
               schon. Bewusst gedeckelt — eine Mail mit 200 Zeilen liest
               niemand, und wo 200 offen sind, ist die Liste nicht das
               Problem. */
            if (sUeberListe.length < 25) {
              sUeberListe.push({
                studio: namen[key] || key,
                titel: String(t.title || t.text || 'Ohne Titel').slice(0, 70),
                tage: Math.floor((jetzt - t.due) / 86400000),
                wer: t.assignee || t.fuer || ''
              });
            }
          }
        }
      });
    } catch (e) { console.error('Aufgaben ' + key + ':', e); }

    /* Der Putzplan fehlte im Bericht komplett — gezaehlt wurden nur
       todos. In einem EMS-Studio ist der Putzplan der groessere Teil
       der taeglichen Arbeit; ein Bericht ohne ihn beantwortet die Frage
       „laeuft es rund" mit der Haelfte der Zahlen. */
    let pErledigt = 0, pOffen = 0;
    try {
      const snap = await W(firma).collection('studios').doc(key).collection('cleaning').get();
      snap.forEach(doc => {
        const c = doc.data() || {};
        if (c.doneAt && c.doneAt >= vonMs && c.doneAt <= bisMs) {
          pErledigt++; putzErledigt++;
          const wer = c.doneBy || c.by;
          if (wer) proPerson[wer] = (proPerson[wer] || 0) + 1;
        }
        /* Dieselbe Rechnung wie bei der Fertig-Meldung: erledigt()
           kennt taeglich und woechentlich. */
        if (!erledigt(c)) { pOffen++; putzOffen++; }
      });
    } catch (e) { console.error('Putzplan ' + key + ':', e); }

    let sFehlt = 0;
    const sFehltListe = [];
    try {
      const inv = await W(firma).collection('inventory').doc(key).get();
      const items = (inv.exists && inv.data().items) || [];
      items.forEach(it => {
        const n = (it.limit > 0) ? Math.max(0, it.limit - (it.have || 0)) : (it.need || 0);
        if (n > 0) {
          sFehlt += n; fehlt += n;
          /* WAS fehlt, nicht nur wie viel. „2 Artikel fehlen" laesst
             offen, ob es Handtuecher oder Desinfektionsmittel sind —
             und das eine kann man verschieben, das andere nicht. */
          sFehltListe.push({ name: String(it.name || 'Artikel').slice(0, 40), n: n });
        }
      });
    } catch (e) { console.error('Material ' + key + ':', e); }

    zeilen.push({
      name: namen[key] || key, erledigt: sErledigt, offen: sOffen, ueber: sUeber,
      putzErledigt: pErledigt, putzOffen: pOffen, fehlt: sFehlt,
      fehltListe: sFehltListe
    });
  }

  /* Sortiert nach dem, was Aufmerksamkeit braucht — nicht nach Fleiss.
     Vorher stand das Studio mit den meisten Erledigungen oben; wer den
     Bericht ueberfliegt, sah zuerst das, wo alles laeuft. Ueberfaellig
     zuerst, dann offen, dann fehlendes Material. Bei Gleichstand nach
     Namen, damit die Reihenfolge zwischen zwei Berichten nicht springt. */
  zeilen.sort((a, b) =>
    (b.ueber - a.ueber) ||
    ((b.offen + b.putzOffen) - (a.offen + a.putzOffen)) ||
    (b.fehlt - a.fehlt) ||
    a.name.localeCompare(b.name, 'de'));
  /* Ablaufende Nachweise. Gehoeren in den Bericht, weil sie die einzige
     Sorte offener Punkte sind, die von selbst schlimmer wird und nicht
     im Putzplan auftaucht — ein abgelaufener Erste-Hilfe-Schein faellt
     erst auf, wenn er gebraucht wird. */
  const nachweise = [];
  try {
    const snap = await W(firma).collection('certificates').get();
    const heute = new Date(); heute.setHours(0, 0, 0, 0);
    snap.forEach(doc => {
      const c = doc.data() || {};
      if (!c.bis) return;
      const tage = Math.round((new Date(c.bis + 'T00:00:00') - heute) / 86400000);
      if (tage > 60) return;
      nachweise.push({
        name: String(c.name || 'Unbekannt').slice(0, 40),
        art: String((c.art === 'sonstiges' && c.bez) ? c.bez : (c.art || 'Nachweis')).slice(0, 40),
        tage: tage
      });
    });
    nachweise.sort((a, b) => a.tage - b.tage);
  } catch (e) { console.error('Nachweise:', e); }

  return {
    zeilen, erledigt: summeErledigt, offen, ueberfaellig, fehlt,
    putzErledigt, putzOffen, proPerson, studios: keys.length,
    ueberListe: sUeberListe, nachweise
  };
}

/* Die Kennungen der Nachweis-Arten sind in der App hinterlegt, nicht in
   den Functions. Damit im Bericht nicht „ersthelfer" steht, hier
   dieselben Namen — bewusst mit Rueckfall auf die Kennung, damit eine
   neue Art nicht zu einer leeren Zeile wird. */
const CERT_NAMEN = {
  ersthelfer: 'Erste-Hilfe-Kurs', trainer: 'Trainerlizenz',
  ems: 'EMS-Einweisung', hygiene: 'Hygieneschulung',
  brandschutz: 'Brandschutzhelfer', sonstiges: 'Sonstiges'
};
function certName(art) { return CERT_NAMEN[art] || art; }

function monatsText(d, vonD, bisD) {
  const dat = (x) => x.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const tage = Math.max(1, Math.round((bisD - vonD) / 86400000));
  const L = [];

  /* KEINE Spaltentabelle mehr.

     Hier stand eine mit padEnd() ausgerichtete Tabelle. Die setzt eine
     Schreibmaschinenschrift voraus — Postfaecher zeigen Text aber
     proportional, und auf dem Handy brach die 52 Zeichen lange
     Trennlinie zusaetzlich um. Das Ergebnis waren verrutschte Spalten
     und zwei Striche verschiedener Laenge. Aus dem Betrieb kam dazu
     genau ein Wort: verwirrend.

     Wer die Mail als reinen Text liest, bekommt jetzt ganze Saetze je
     Studio. Die Tabelle steht in der HTML-Fassung, wo sie ausgerichtet
     bleibt, weil das Postfach die Spalten setzt und nicht ich. */
  L.push('STUDIOCHAT — BERICHT');
  L.push(dat(vonD) + ' bis ' + dat(bisD) + ' (' + tage +
    (tage === 1 ? ' Tag' : ' Tage') + ') · alle ' + d.studios + ' Studios');
  L.push('');

  // ── Was zu tun ist, ganz nach oben ──
  const tun = [];
  if (d.ueberListe.length) {
    tun.push('ÜBERFÄLLIG (' + d.ueberfaellig + ')');
    d.ueberListe.forEach(u => {
      tun.push('  · ' + u.studio + ': ' + u.titel + ' — seit ' + u.tage +
        (u.tage === 1 ? ' Tag' : ' Tagen') + (u.wer ? ' (' + u.wer + ')' : ''));
    });
    if (d.ueberfaellig > d.ueberListe.length) {
      tun.push('  · … und ' + (d.ueberfaellig - d.ueberListe.length) + ' weitere');
    }
    tun.push('');
  }
  const mitMaterial = d.zeilen.filter(z => z.fehltListe && z.fehltListe.length);
  if (mitMaterial.length) {
    tun.push('MATERIAL NACHBESTELLEN (' + d.fehlt + ' Stück)');
    mitMaterial.forEach(z => {
      tun.push('  · ' + z.name + ': ' +
        z.fehltListe.map(f => f.name + ' ' + f.n + '×').join(', '));
    });
    tun.push('');
  }
  if (d.nachweise && d.nachweise.length) {
    const ab = d.nachweise.filter(n => n.tage < 0);
    const bald = d.nachweise.filter(n => n.tage >= 0);
    tun.push('NACHWEISE');
    ab.forEach(n => tun.push('  · ABGELAUFEN: ' + n.name + ' — ' + certName(n.art) +
      ' (seit ' + Math.abs(n.tage) + ' Tagen)'));
    bald.forEach(n => tun.push('  · ' + n.name + ' — ' + certName(n.art) +
      ' läuft in ' + n.tage + (n.tage === 1 ? ' Tag' : ' Tagen') + ' ab'));
    tun.push('');
  }

  if (tun.length) {
    L.push('── WAS ZU TUN IST ──');
    L.push('');
    tun.forEach(z => L.push(z));
  } else {
    L.push('── WAS ZU TUN IST ──');
    L.push('');
    L.push('  Nichts. Nichts überfällig, kein Material fehlt, kein Nachweis');
    L.push('  läuft in den nächsten 60 Tagen ab.');
    L.push('');
  }

  L.push('── ZAHLEN ──');
  L.push('');
  L.push('  Erledigt im Zeitraum: ' + (d.erledigt + d.putzErledigt) +
    ' (' + d.erledigt + ' Aufgaben, ' + d.putzErledigt + ' Putzplan)');
  L.push('  Aktuell offen: ' + (d.offen + d.putzOffen) +
    ' (' + d.offen + ' Aufgaben, ' + d.putzOffen + ' Putzplan)');
  L.push('  Davon überfällig: ' + d.ueberfaellig);
  L.push('  Fehlende Artikel: ' + d.fehlt);
  L.push('');

  /* Ganze Saetze statt Spalten. Sortiert bleibt nach dem, was
     Aufmerksamkeit braucht — oben steht, wo etwas liegt. */
  L.push('── NACH STUDIO (oben liegt am meisten) ──');
  L.push('');
  d.zeilen.forEach(z => {
    const offenGes = z.offen + z.putzOffen;
    const erlGes = z.erledigt + z.putzErledigt;
    if (!offenGes && !erlGes && !z.fehlt) {
      L.push('  ' + z.name + ': nichts hinterlegt');
      return;
    }
    const teile = [];
    teile.push(offenGes + ' offen');
    if (z.ueber) teile.push(z.ueber + ' überfällig');
    if (z.fehlt) teile.push(z.fehlt + (z.fehlt === 1 ? ' Artikel fehlt' : ' Artikel fehlen'));
    teile.push(erlGes + ' erledigt');
    L.push('  ' + z.name + ': ' + teile.join(' · '));
  });

  const leute = Object.keys(d.proPerson).sort((a, b) =>
    (d.proPerson[b] - d.proPerson[a]) || a.localeCompare(b, 'de'));
  if (leute.length) {
    L.push('');
    /* Die Überschrift nennt jetzt beides. Vorher stand hier nur „wer hat
       wie viel erledigt", waehrend die Zahlen Aufgaben UND Putzplan
       zusammenzaehlten — die Summe passte dann zu keiner der beiden
       Zahlen weiter oben und sah nach einem Fehler aus. */
    L.push('── WER HAT WIE VIEL ERLEDIGT (Aufgaben + Putzplan) ──');
    L.push('');
    leute.forEach(n => L.push('  ' + n + ': ' + d.proPerson[n]));
  }
  L.push('');
  L.push('Alle Zahlen im Detail: StudioChat → Verwaltung → Auswertung.');
  L.push('Abschalten: Einstellungen → Meldungen.');
  return L.join('\n');
}

/* ══ Der Bericht als HTML ═════════════════════════════════════════════
   Warum ueberhaupt HTML: eine Tabelle aus Leerzeichen richtet sich nur
   in Schreibmaschinenschrift aus. Postfaecher setzen Text proportional,
   und auf dem Handy bricht eine lange Zeile zusaetzlich um. Hier setzt
   das Postfach die Spalten — dafuer sind Tabellen da.

   Regeln fuer Mail-HTML, alle drei hier eingehalten:
     - Stile INLINE. <style> im Kopf wird von einigen Postfaechern
       entfernt, und dann steht der Bericht nackt da.
     - <table> statt flex/grid. Aeltere Postfaecher koennen beides nicht.
     - Keine Bilder, keine Schriften von aussen. Ein Bericht, der auf
       eine Internetverbindung wartet, ist kein Bericht.

   Die Textfassung geht in derselben Mail mit. Wer HTML abgeschaltet hat
   — und wer es aus dem Postfach heraus weiterleitet — bekommt dann
   nicht eine leere Seite, sondern denselben Inhalt in Saetzen. */
function eh(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function berichtHtml(d, vonD, bisD) {
  const dat = (x) => x.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const tage = Math.max(1, Math.round((bisD - vonD) / 86400000));
  const TEXT = '#1a1c23', GRAU = '#6b7280', LINIE = '#e5e7eb';
  const ROT = '#b91c1c', ROTBG = '#fef2f2', GELB = '#92400e', GELBBG = '#fffbeb';
  const GRUEN = '#15803d', GRUENBG = '#f0fdf4', BLAU = '#1d4ed8';
  const F = 'font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Arial,sans-serif';
  const H = [];

  /* Eigener Grund, nicht der des Postfachs.

     Der erste ausgelieferte Bericht wurde auf einem Handy im
     DUNKELMODUS gelesen. Eine Mail ohne eigene Hintergrundfarbe erbt den
     des Postfachs — dann steht dunkler Text auf dunklem Grund, und die
     farbigen Kaesten unten (helles Rot, helles Gelb) haetten als einzige
     einen Hintergrund gehabt. Deshalb traegt die Mail ihre helle Flaeche
     selbst, ueber ein bgcolor am aeusseren <table>: das respektieren
     auch Postfaecher, die HTML sonst umfaerben. */
  H.push('<table cellpadding="0" cellspacing="0" border="0" width="100%" ' +
    'bgcolor="#ffffff" style="background:#ffffff;margin:0;padding:0"><tr>' +
    '<td align="center" bgcolor="#ffffff" style="background:#ffffff;padding:0">');
  H.push('<div style="' + F + ';max-width:640px;margin:0 auto;padding:20px;' +
    'background:#ffffff;color:' + TEXT + ';font-size:15px;line-height:1.5;text-align:left">');

  // ── Kopf ──
  H.push('<div style="border-bottom:2px solid ' + TEXT + ';padding-bottom:12px;margin-bottom:20px">');
  H.push('<div style="font-size:22px;font-weight:700;letter-spacing:-.3px">StudioChat — Bericht</div>');
  H.push('<div style="color:' + GRAU + ';font-size:14px;margin-top:4px">' +
    eh(dat(vonD)) + ' bis ' + eh(dat(bisD)) + ' &middot; ' + tage +
    (tage === 1 ? ' Tag' : ' Tage') + ' &middot; alle ' + d.studios + ' Studios</div>');
  H.push('</div>');

  /* ── Was zu tun ist — ganz oben ──
     Ein Bericht, der mit Summen anfaengt, beantwortet die Frage „lief es
     gut". Die Frage, mit der jemand die Mail oeffnet, ist aber „muss ich
     etwas tun". Also steht die zuerst. */
  const kasten = (farbe, bg, titel, zeilen) => {
    H.push('<div style="background:' + bg + ';border-left:4px solid ' + farbe +
      ';padding:12px 14px;margin-bottom:12px;border-radius:0 6px 6px 0">');
    H.push('<div style="font-weight:700;color:' + farbe + ';font-size:13px;' +
      'text-transform:uppercase;letter-spacing:.5px;margin-bottom:6px">' + eh(titel) + '</div>');
    zeilen.forEach(z => H.push('<div style="margin:3px 0">' + z + '</div>'));
    H.push('</div>');
  };

  H.push('<div style="font-size:13px;font-weight:700;color:' + GRAU +
    ';text-transform:uppercase;letter-spacing:.6px;margin-bottom:10px">Was zu tun ist</div>');

  let wasZuTun = false;

  if (d.ueberListe.length) {
    wasZuTun = true;
    const z = d.ueberListe.map(u =>
      '<b>' + eh(u.studio) + '</b> &middot; ' + eh(u.titel) +
      ' <span style="color:' + ROT + '">seit ' + u.tage +
      (u.tage === 1 ? ' Tag' : ' Tagen') + '</span>' +
      (u.wer ? ' <span style="color:' + GRAU + '">(' + eh(u.wer) + ')</span>' : ''));
    if (d.ueberfaellig > d.ueberListe.length) {
      z.push('<span style="color:' + GRAU + '">… und ' +
        (d.ueberfaellig - d.ueberListe.length) + ' weitere</span>');
    }
    kasten(ROT, ROTBG, 'Überfällig (' + d.ueberfaellig + ')', z);
  }

  const mitMaterial = d.zeilen.filter(x => x.fehltListe && x.fehltListe.length);
  if (mitMaterial.length) {
    wasZuTun = true;
    kasten(GELB, GELBBG, 'Material nachbestellen (' + d.fehlt + ' Stück)',
      mitMaterial.map(z => '<b>' + eh(z.name) + '</b> &middot; ' +
        z.fehltListe.map(f => eh(f.name) + ' <b>' + f.n + '&times;</b>').join(', ')));
  }

  if (d.nachweise && d.nachweise.length) {
    wasZuTun = true;
    kasten(GELB, GELBBG, 'Nachweise (' + d.nachweise.length + ')',
      d.nachweise.map(n => n.tage < 0
        ? '<b>' + eh(n.name) + '</b> &middot; ' + eh(certName(n.art)) +
          ' <span style="color:' + ROT + ';font-weight:700">abgelaufen seit ' +
          Math.abs(n.tage) + ' Tagen</span>'
        : '<b>' + eh(n.name) + '</b> &middot; ' + eh(certName(n.art)) +
          ' <span style="color:' + GELB + '">läuft in ' + n.tage +
          (n.tage === 1 ? ' Tag' : ' Tagen') + ' ab</span>'));
  }

  if (!wasZuTun) {
    kasten(GRUEN, GRUENBG, 'Nichts liegt an',
      ['Nichts überfällig, kein Material fehlt, und kein Nachweis läuft in ' +
       'den nächsten 60 Tagen ab.']);
  }

  // ── Zahlen ──
  H.push('<div style="font-size:13px;font-weight:700;color:' + GRAU +
    ';text-transform:uppercase;letter-spacing:.6px;margin:24px 0 10px">Auf einen Blick</div>');
  H.push('<table cellpadding="0" cellspacing="0" border="0" width="100%" style="' + F + '">');
  const zahl = (was, wert, zusatz, farbe) => {
    H.push('<tr>' +
      '<td style="padding:7px 0;border-bottom:1px solid ' + LINIE + ';font-size:15px">' + eh(was) + '</td>' +
      '<td style="padding:7px 0;border-bottom:1px solid ' + LINIE + ';text-align:right;' +
        'font-size:19px;font-weight:700;color:' + (farbe || TEXT) + ';white-space:nowrap">' + wert + '</td>' +
      '<td style="padding:7px 0 7px 10px;border-bottom:1px solid ' + LINIE + ';color:' + GRAU +
        ';font-size:13px;white-space:nowrap">' + (zusatz || '') + '</td></tr>');
  };
  zahl('Erledigt im Zeitraum', d.erledigt + d.putzErledigt,
    d.erledigt + ' Aufgaben &middot; ' + d.putzErledigt + ' Putzplan', GRUEN);
  zahl('Aktuell offen', d.offen + d.putzOffen,
    d.offen + ' Aufgaben &middot; ' + d.putzOffen + ' Putzplan');
  zahl('Davon überfällig', d.ueberfaellig, '', d.ueberfaellig ? ROT : TEXT);
  zahl('Fehlende Artikel', d.fehlt, '', d.fehlt ? GELB : TEXT);
  H.push('</table>');

  // ── Nach Studio ──
  H.push('<div style="font-size:13px;font-weight:700;color:' + GRAU +
    ';text-transform:uppercase;letter-spacing:.6px;margin:24px 0 4px">Nach Studio</div>');
  H.push('<div style="color:' + GRAU + ';font-size:13px;margin-bottom:10px">' +
    'Oben steht, wo am meisten liegt.</div>');
  H.push('<table cellpadding="0" cellspacing="0" border="0" width="100%" style="' + F + ';font-size:14px">');
  H.push('<tr>' +
    '<th align="left"  style="padding:6px 4px;border-bottom:2px solid ' + LINIE + ';color:' + GRAU + ';font-size:12px;font-weight:600">Studio</th>' +
    '<th align="right" style="padding:6px 4px;border-bottom:2px solid ' + LINIE + ';color:' + GRAU + ';font-size:12px;font-weight:600">offen</th>' +
    '<th align="right" style="padding:6px 4px;border-bottom:2px solid ' + LINIE + ';color:' + GRAU + ';font-size:12px;font-weight:600">überf.</th>' +
    '<th align="right" style="padding:6px 4px;border-bottom:2px solid ' + LINIE + ';color:' + GRAU + ';font-size:12px;font-weight:600">Material</th>' +
    '<th align="right" style="padding:6px 4px;border-bottom:2px solid ' + LINIE + ';color:' + GRAU + ';font-size:12px;font-weight:600">erledigt</th></tr>');
  d.zeilen.forEach(z => {
    const offenGes = z.offen + z.putzOffen, erlGes = z.erledigt + z.putzErledigt;
    const leer = !offenGes && !erlGes && !z.fehlt;
    const td = (inhalt, farbe, fett) =>
      '<td align="right" style="padding:7px 4px;border-bottom:1px solid ' + LINIE +
      ';color:' + (farbe || TEXT) + (fett ? ';font-weight:700' : '') + '">' + inhalt + '</td>';
    H.push('<tr>' +
      '<td style="padding:7px 4px;border-bottom:1px solid ' + LINIE + ';' +
        (leer ? 'color:' + GRAU : 'font-weight:600') + '">' + eh(z.name) +
        (leer ? ' <span style="font-size:12px">(nichts hinterlegt)</span>' : '') + '</td>' +
      td(leer ? '–' : offenGes, leer ? GRAU : null, !leer && offenGes > 0) +
      td(z.ueber || (leer ? '–' : '0'), z.ueber ? ROT : GRAU, !!z.ueber) +
      td(z.fehlt || (leer ? '–' : '0'), z.fehlt ? GELB : GRAU, !!z.fehlt) +
      /* Eine gruene Null ist eine falsche gute Nachricht: „0 erledigt"
         heisst, dass dort nichts passiert ist. */
      td(leer ? '–' : erlGes, (leer || !erlGes) ? GRAU : GRUEN) +
      '</tr>');
  });
  H.push('</table>');

  // ── Wer ──
  const leute = Object.keys(d.proPerson).sort((a, b) =>
    (d.proPerson[b] - d.proPerson[a]) || a.localeCompare(b, 'de'));
  if (leute.length) {
    const hoechste = d.proPerson[leute[0]] || 1;
    H.push('<div style="font-size:13px;font-weight:700;color:' + GRAU +
      ';text-transform:uppercase;letter-spacing:.6px;margin:24px 0 4px">Wer hat wie viel erledigt</div>');
    /* Aufgaben UND Putzplan. Ohne diesen Zusatz passte die Summe zu
       keiner der beiden Zahlen weiter oben und sah nach einem Fehler
       aus — im ersten ausgelieferten Bericht standen oben 3 erledigte
       Aufgaben und hier 26. */
    H.push('<div style="color:' + GRAU + ';font-size:13px;margin-bottom:10px">' +
      'Aufgaben und Putzplan zusammen.</div>');
    H.push('<table cellpadding="0" cellspacing="0" border="0" width="100%" style="' + F + ';font-size:14px">');
    leute.forEach(n => {
      const v = d.proPerson[n];
      const breite = Math.max(3, Math.round(v / hoechste * 100));
      H.push('<tr>' +
        '<td width="35%" style="padding:5px 4px">' + eh(n) + '</td>' +
        '<td style="padding:5px 4px">' +
          '<div style="background:' + BLAU + ';height:8px;border-radius:4px;width:' + breite + '%"></div>' +
        '</td>' +
        '<td width="42" align="right" style="padding:5px 4px;font-weight:700">' + v + '</td></tr>');
    });
    H.push('</table>');
  }

  H.push('<div style="margin-top:26px;padding-top:14px;border-top:1px solid ' + LINIE +
    ';color:' + GRAU + ';font-size:13px">' +
    'Alle Zahlen im Detail: StudioChat &rarr; Verwaltung &rarr; Auswertung.<br>' +
    'Diese Mail lässt sich abschalten: Einstellungen &rarr; Meldungen.</div>');
  H.push('</div>');
  H.push('</td></tr></table>');
  return H.join('');
}

/* Bericht bauen und verschicken.

   nurUid: wenn gesetzt, geht der Bericht NUR an dieses Konto. Das ist
   der Weg fuer den Knopf „Bericht jetzt anfordern". Wer sich die
   aktuellen Zahlen ansehen will, soll dafuer nicht vier Kolleginnen
   anschreiben — und beim Zeitplan am Monatsersten bleibt es beim
   Rundschreiben an alle. */
async function sendMonthlyReport(vonD, bisD, firma, nurUid) {
  const mailer = getMailer();
  if (!mailer) { console.log('Bericht übersprungen: SMTP nicht eingerichtet.'); return 0; }

  let empfaenger = [];
  let abgemeldet = 0;
  try {
    const snap = await db.collection('users').where('role', '==', 'chef').get();
    snap.forEach(doc => {
      const d = doc.data() || {};
      if (!gehoertZu(d, firma)) return;
      if (nurUid && doc.id !== nurUid) return;
      /* Wer den Bericht abbestellt hat, bekommt ihn nicht — ausser er
         fordert ihn gerade selbst an. Einen Knopf zu druecken und dann
         nichts zu bekommen, weil man vor Monaten den Zeitplan
         abbestellt hat, waere nicht zu erklaeren. */
      const aus = Array.isArray(d.mailAus) ? d.mailAus : [];
      if (!nurUid && aus.indexOf('bericht') >= 0) { abgemeldet++; return; }
      if (d.email) empfaenger.push(d.email);
    });
  } catch (e) { console.error('Chef-Konten:', e); }
  if (!empfaenger.length) {
    console.log('Bericht: kein Chef mit E-Mail' +
      (abgemeldet ? ' (' + abgemeldet + ' abbestellt)' : '') + '.');
    return 0;
  }

  const daten = await collectMonthly(vonD.getTime(), bisD.getTime(), firma);
  const text = monatsText(daten, vonD, bisD);
  const tage = Math.max(1, Math.round((bisD - vonD) / 86400000));
  /* Der Betreff nennt den Zeitraum, nicht den Monat. „Monatsbericht
     August" ueber sieben Tage war schlicht falsch — und im Postfach ist
     der Betreff das Einzige, was man vor dem Oeffnen sieht. */
  const dat = (x) => x.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' });
  const betreff = 'StudioChat-Bericht · ' + tage + (tage === 1 ? ' Tag' : ' Tage') +
    ' bis ' + dat(bisD);
  const fromAddr = process.env.MAIL_FROM || process.env.SMTP_USER;

  /* Beide Fassungen in einer Mail. Das Postfach nimmt HTML, wenn es
     kann, sonst den Text — und wer HTML abgeschaltet hat, bekommt keine
     leere Seite. */
  await mailer.sendMail({
    from: '"StudioChat" <' + fromAddr + '>',
    to: empfaenger.join(', '),
    subject: betreff,
    text,
    html: berichtHtml(daten, vonD, bisD)
  });
  console.log('Bericht an', empfaenger.length, 'Empfänger gesendet.');
  return empfaenger.length;
}

/* Zeitplan: täglich 08:00 – gesendet wird nur am Monatsersten.
   (Ein eigener Monats-Zeitplan ginge auch, aber so lässt sich der Lauf
   leichter nachvollziehen und im Fehlerfall am Folgetag nachholen.) */
exports.monthlyReport = region
  .runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('0 8 * * *')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    const jetzt = new Date();
    if (jetzt.getDate() !== 1) return null;      // nur am Monatsersten
    const von = new Date(jetzt.getFullYear(), jetzt.getMonth() - 1, 1, 0, 0, 0);
    const bis = new Date(jetzt.getFullYear(), jetzt.getMonth(), 0, 23, 59, 59);
    for (const firma of await alleFirmen()) {
      /* Je Firma ein eigener Lauf und eine eigene Mail. Ein Fehler bei
         einem Kunden darf die Berichte der anderen nicht verschlucken —
         deshalb liegt das try INNERHALB der Schleife. */
      try { await sendMonthlyReport(von, bis, firma); }
      catch (e) { console.error('Monatsbericht (' + (firma || 'flach') + '):', e); }
    }
    return null;
  });

/* Zum Ausprobieren, ohne bis zum Monatsersten zu warten.
   Aufruf: /monthlyReportNow?key=<BDAY_TEST_KEY>&tage=30 */
exports.monthlyReportNow = region
  .runWith({ timeoutSeconds: 300 })
  .https.onRequest(async (req, res) => {
    const key = process.env.BDAY_TEST_KEY || '';
    if (!key || req.query.key !== key) { res.status(403).send('Kein Zugriff.'); return; }
    const tage = Math.min(370, Math.max(1, +(req.query.tage || 30) || 30));
    const bis = new Date();
    const von = new Date(Date.now() - tage * 86400000);
    try {
      let n = 0;
      for (const firma of await alleFirmen()) n += await sendMonthlyReport(von, bis, firma);
      res.status(200).send(n
        ? ('Bericht über ' + tage + ' Tage an ' + n + ' Empfänger gesendet.')
        : 'Nichts gesendet – siehe Protokoll (SMTP oder Chef-E-Mail fehlt).');
    } catch (e) {
      console.error('monthlyReportNow:', e);
      res.status(500).send('Fehler: ' + e.message);
    }
  });

/* ── Testbericht auf Knopfdruck ──
   Der HTTPS-Auslöser oben braucht einen Geheim-Schlüssel, der als
   GitHub-Secret nicht mehr auslesbar ist. Diese Fassung prüft stattdessen
   die Anmeldung: nur ein angemeldeter Chef darf sie auslösen. Die Rolle wird
   hier auf dem Server geprüft, nicht in der App. */
exports.sendTestReport = region
  .runWith({ timeoutSeconds: 300, memory: '256MB' })
  .https.onCall(async (data, context) => {
    requireAuth(context);

    const uid = context.auth.uid;
    const snap = await db.collection('users').doc(uid).get();
    const profil = snap.exists ? (snap.data() || {}) : {};
    if (profil.role !== 'chef') {
      throw new functions.https.HttpsError('permission-denied',
        'Nur der Chef kann den Bericht anfordern.');
    }

    const tage = Math.min(370, Math.max(1, +((data && data.tage) || 30) || 30));
    const bis = new Date();
    const von = new Date(Date.now() - tage * 86400000);

    /* Nur an den, der drueckt. Vorher ging der Knopf an ALLE Chef-Konten
       — wer die aktuellen Zahlen sehen wollte, schrieb damit ungefragt
       seine Kolleginnen an. Das Rundschreiben bleibt dem Zeitplan am
       Monatsersten vorbehalten. */
    const empfaenger = await sendMonthlyReport(von, bis, await firmaVonProfil(profil), uid);
    if (!empfaenger) {
      // Ehrlich sagen, woran es liegt, statt "hat nicht geklappt"
      const mailer = getMailer();
      throw new functions.https.HttpsError('failed-precondition', mailer
        ? 'Für dein Konto ist keine E-Mail-Adresse hinterlegt.'
        : 'Der E-Mail-Versand ist noch nicht eingerichtet (SMTP-Zugangsdaten fehlen).');
    }
    return { ok: true, empfaenger: empfaenger, tage: tage };
  });

/* ── Tägliche Sicherung der Datenbank ──
   Firestore-Export in den Standard-Speicher des Projekts: konsistent über
   alle Sammlungen und serverseitig, belastet also weder App noch
   Lese-Kontingent. Wochen-Archiv, Excel-Export und Papierkorb sind kein
   Ersatz — keiner davon holt nach einem versehentlichen Löschen alles
   zurück.

   Aufbewahrt werden sieben Tage, Ordner nach Datum.

   Der Dienstaccount der Functions braucht dafür die Rolle "Cloud Datastore
   Import Export Admin". Fehlt sie, steht das im Protokoll. */
const BACKUP_TAGE = 7;

/* ── Wohin die Sicherung geht ──
   Kein fester Bucket-Name: Firebase vergibt je nach Alter des Projekts
   "<projekt>.appspot.com" oder "<projekt>.firebasestorage.app", ein fest
   eingetragener Name zeigt im falschen Projekt ins Leere.
   admin.storage().bucket() nimmt den, der wirklich eingerichtet ist. */
function sicherungsBucket() {
  try {
    const b = admin.storage().bucket();
    if (b && b.name) return b.name;
  } catch (e) { /* faellt unten auf den alten Namen zurueck */ }
  const projekt = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || '';
  return projekt + '.appspot.com';
}

/* Unter welchem Konto laeuft diese Funktion? Genau dieses Konto braucht die
   Export-Rolle - und genau danach sucht man in der Google-Konsole. */
function dienstkonto() {
  return process.env.FUNCTION_IDENTITY ||
    ((process.env.GCLOUD_PROJECT || '') + '@appspot.gserviceaccount.com');
}

/* Eine Fehlermeldung, mit der man etwas anfangen kann. „PERMISSION_DENIED"
   allein sagt nicht, WEM was fehlt. */
function sicherungsFehler(e) {
  const roh = (e && e.message) || String(e);
  const abgelehnt = /PERMISSION_DENIED|permission/i.test(roh);
  if (abgelehnt) {
    return 'Dem Dienstkonto ' + dienstkonto() + ' fehlt die Berechtigung. ' +
      'In der Google-Konsole unter IAM diesem Konto die Rolle ' +
      '„Cloud Datastore Import Export Admin" geben – und ' +
      '„Storage-Objekt-Administrator" für den Speicher ' + sicherungsBucket() + '. ' +
      'Nach dem Speichern ein bis zwei Minuten warten. (' + roh + ')';
  }
  if (/not found|does not exist|404/i.test(roh)) {
    return 'Der Speicher ' + sicherungsBucket() + ' wurde nicht gefunden. ' +
      'In der Firebase-Konsole unter „Storage" einmal einrichten. (' + roh + ')';
  }
  return roh;
}

/* Was bei der letzten Sicherung herauskam - in die Datenbank, damit die App
   es anzeigen kann.
   Grund: Eine Sicherung, die nachts still scheitert, merkt monatelang
   niemand. Genau das ist hier passiert: der Speicher war nie eingerichtet,
   und im Protokoll stand es zwar, aber ins Protokoll schaut keiner. */
async function sicherungStatus(ok, ziel, fehler) {
  /* Der Export umfasst die GANZE Datenbank, also alle Firmen auf einmal.
     Der Stand muss trotzdem bei jeder einzelnen landen: die App liest
     ihn unter der eigenen Firma, und ein Chef, dem dort nichts steht,
     sieht dauerhaft „Sicherung hakt" — die Warnung, die genau dann
     verstummen soll, wenn alles läuft. */
  const stand = {
    ts: Date.now(),
    ok: !!ok,
    ziel: ziel || '',
    fehler: fehler || ''
  };
  for (const firma of await alleFirmen()) {
    try {
      await W(firma).collection('config').doc('sicherung').set(stand, { merge: false });
    } catch (e) {
      console.error('Sicherungsstand (' + (firma || 'flach') + ') nicht geschrieben: ' + e.message);
    }
  }
}

async function exportieren(zielPfad) {
  const projekt = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT;
  if (!projekt) throw new Error('Projektkennung fehlt.');
  const ziel = 'gs://' + sicherungsBucket() + '/' + zielPfad;
  const { FirestoreAdminClient } = require('@google-cloud/firestore').v1;
  const client = new FirestoreAdminClient();
  const [op] = await client.exportDocuments({
    name: client.databasePath(projekt, '(default)'),
    outputUriPrefix: ziel,
    collectionIds: []            // leer = alles
  });
  return { ziel: ziel, op: op && op.name };
}

exports.dailyBackup = region
  .runWith({ timeoutSeconds: 540, memory: '256MB' })
  .pubsub.schedule('40 2 * * *')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    const heute = new Date().toISOString().slice(0, 10);      // 2026-08-07

    try {
      const r = await exportieren('sicherung/' + heute);
      console.log('Sicherung gestartet: ' + r.ziel + ' (' + r.op + ')');
      await sicherungStatus(true, r.ziel, '');
    } catch (e) {
      const text = sicherungsFehler(e);
      console.error('Sicherung fehlgeschlagen: ' + text);
      await sicherungStatus(false, '', text);
      return null;
    }

    // Alte Ordner wegraeumen, damit der Speicher nicht endlos waechst
    try {
      const grenze = new Date(Date.now() - BACKUP_TAGE * 86400000)
        .toISOString().slice(0, 10);
      const bucket = admin.storage().bucket(sicherungsBucket());
      const [dateien] = await bucket.getFiles({ prefix: 'sicherung/' });
      let weg = 0;
      for (const f of dateien) {
        // Zwei Formen: "sicherung/2026-08-09/..." aus dem naechtlichen Lauf
        // und "sicherung/manuell-2026-08-09-01-28-53/..." vom Knopf. Die
        // zweite fiel frueher durch das Raster und waere fuer immer liegen
        // geblieben - bei jedem Druck auf den Knopf eine mehr.
        const m = /^sicherung\/(?:manuell-)?(\d{4}-\d{2}-\d{2})/.exec(f.name);
        if (m && m[1] < grenze) { await f.delete().catch(() => {}); weg++; }
      }
      if (weg) console.log('Sicherung: ' + weg + ' alte Dateien entfernt.');
    } catch (e) {
      console.error('Sicherung aufraeumen: ' + e.message);
    }
    return null;
  });

/* Zum Ausprobieren, ohne bis 2:40 Uhr zu warten. Nur fuer den Chef -
   die Rolle wird hier auf dem Server geprueft. */
exports.backupNow = region
  .runWith({ timeoutSeconds: 540, memory: '256MB' })
  .https.onCall(async (data, context) => {
    /* Betreiber, nicht Chef: exportieren() zieht die komplette Datenbank
           (collectionIds: [] = alles). Als Chef-Funktion konnte ein Kunde einen
           Vollexport aller anderen Kunden ausloesen und ueber sicherungStatus()
           den Sicherungsstand jeder Firma ueberschreiben.
    
           Die Daten waren dabei nie erreichbar — der Speicher ist fuer jeden
           Client gesperrt (storage.rules). Es ging um Kosten, den fremden
           Anstoss und die falsche Anzeige.
    
           Die naechtliche Sicherung laeuft fuer alle weiter. */
    await requireAdmin(context);
    const stempel = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    try {
      const r = await exportieren('sicherung/manuell-' + stempel);
      await sicherungStatus(true, r.ziel, '');
      return { ok: true, ziel: r.ziel };
    } catch (e) {
      const text = sicherungsFehler(e);
      await sicherungStatus(false, '', text);
      throw new functions.https.HttpsError('internal', text);
    }
  });

/* ══ STEMPELZEITEN: LÖSCHFRIST (Runde 127, P-08) ══════════════════════
   Aus dem Betrieb, 27.9.2026: „3 Jahre". § 16 Abs. 2 ArbZG verlangt
   mindestens zwei; länger aufzuheben ist eine Abwägung gegen die
   Datenminimierung, und „eine Frist, die niemand gesetzt hat, ist keine
   Frist, sondern ein Versäumnis" (BEKANNTE-PROBLEME, P-08).

   Gelöscht wird ein Stempel, wenn sein TAG (Feld `tag`, JJJJ-MM-TT,
   Berliner Zeit) mehr als drei Jahre zurückliegt — jede Nacht, für jede
   Firma. Korrekturen stehen in derselben Sammlung
   und laufen mit ab.

   Was es trifft, zeigt vorher stempelFristStand (Verwaltung → System):
   ältester Eintrag, heute fällig, in den nächsten 30 Tagen fällig. So
   sieht die Geschäftsführung es kommen, bevor etwas verschwindet — die
   Hausregel für Änderungen, die echte Daten treffen.

   In der nächtlichen Sicherung liegt ein gelöschter Stempel danach noch
   BACKUP_TAGE Tage; das steht so im Löschkonzept. */
const STEMPEL_FRIST_JAHRE = 3;
function stempelGrenzTag(jetzt) {
  const d = new Date(berlinDatum(jetzt || Date.now()) + 'T12:00:00Z');
  d.setUTCFullYear(d.getUTCFullYear() - STEMPEL_FRIST_JAHRE);
  return d.toISOString().slice(0, 10);          // älter als dieser Tag → weg
}
async function stempelFaellig(firma, grenzTag) {
  return W(firma).collection('zeiten').where('tag', '<', grenzTag);
}
exports.stempelzeitenAblaufen = region
  .runWith({ timeoutSeconds: 540, memory: '256MB' })
  .pubsub.schedule('50 3 * * *')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    const grenz = stempelGrenzTag();
    /* Nur über die Firmen, nicht über die flachen Pfade: das dürfen nur
       die Termine (test-funktionen-pfade hält das fest — sonst weicht die
       Trennung der Firmen auf). Stempel entstehen seit ihrer Einführung
       im September ohnehin nur unter firmen/<k>/zeiten. */
    for (const firma of await alleFirmen()) {
      let weg = 0;
      for (;;) {
        const snap = await (await stempelFaellig(firma, grenz)).limit(400).get();
        if (snap.empty) break;
        const batch = db.batch();
        snap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        weg += snap.size;
        if (snap.size < 400) break;
      }
      /* Runde 208: Monatsabschlüsse auch — gelöscht, wenn der ganze Monat
         vor der Grenze liegt. */
      {
        const snap = await W(firma).collection('zeitAbschluesse').where('monat', '<', grenz.slice(0, 7)).limit(400).get();
        if (!snap.empty) {
          const batch = db.batch();
          snap.docs.forEach((d) => batch.delete(d.ref));
          await batch.commit();
          weg += snap.size;
        }
      }
      /* Runde 204: Korrekturanträge laufen mit derselben Frist ab. */
      for (;;) {
        const snap = await W(firma).collection('zeitAntraege').where('tag', '<', grenz).limit(400).get();
        if (snap.empty) break;
        const batch = db.batch();
        snap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        weg += snap.size;
        if (snap.size < 400) break;
      }
      if (weg) console.log('Stempelzeiten abgelaufen (' + (firma || 'flach') + '): ' + weg + ' vor ' + grenz);
    }
    return null;
  });
/* Für die Geschäftsführung: was die Frist trifft — nur Zahlen und ein
   Datum, keine Namen. */
exports.stempelFristStand = region.https.onCall(async (data, context) => {
  const ich = await requireChef(context);
  const firma = await firmaVonProfil(ich);
  const jetzt = Date.now();
  const heute = stempelGrenzTag(jetzt), in30 = stempelGrenzTag(jetzt + 30 * 86400000);
  const zaehl = async (grenz) => (await (await stempelFaellig(firma, grenz)).count().get()).data().count;
  const aeltester = await W(firma).collection('zeiten').orderBy('tag').limit(1).get();
  return {
    jahre: STEMPEL_FRIST_JAHRE,
    grenzTag: heute,
    faellig: await zaehl(heute),
    in30Tagen: await zaehl(in30),
    aeltester: aeltester.empty ? null : (aeltester.docs[0].get('tag') || null)
  };
});

/* ── Erledigte einmalige Putzaufgaben wegräumen ──
   Die App blendet sie schon einen Tag nach dem Abhaken aus. Hier
   verschwinden sie wirklich aus der Datenbank, sonst waechst der Putzplan
   jedes Studios endlos.

   Wiederkehrende bleiben unberuehrt, die setzen sich von selbst zurueck.
   Nicht erledigte bleiben ebenfalls stehen — offene Arbeit verschwinden zu
   lassen waere schlimmer als eine lange Liste. */
exports.purgeOneOffCleaning = region
  .runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('15 3 * * *')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    const grenze = Date.now() - 24 * 3600000;
    const refs = [];

    for (const firma of await alleFirmen()) {
    let studios;
    try { studios = await W(firma).collection('studios').listDocuments(); }
    catch (e) { console.error('Studios lesen (' + (firma || 'flach') + '):', e); continue; }

    for (const ref of studios) {
      try {
        // Nur ein where, damit kein zusaetzlicher Index noetig wird
        const snap = await ref.collection('cleaning').where('done', '==', true).get();
        snap.forEach(doc => {
          const t = doc.data() || {};
          if (t.recurring) return;                    // wiederkehrend: bleibt
          if (!t.doneAt || t.doneAt > grenze) return; // noch keine 24 Stunden
          refs.push(doc.ref);
        });
      } catch (e) { console.error('Putzplan ' + ref.id + ':', e); }
    }
    }
    if (!refs.length) return null;

    try {
      for (let i = 0; i < refs.length; i += 400) {
        const batch = db.batch();
        refs.slice(i, i + 400).forEach(r => batch.delete(r));
        await batch.commit();
      }
      console.log('Putzplan: ' + refs.length + ' erledigte Einmal-Aufgaben entfernt.');
    } catch (e) { console.error('Putzplan aufraeumen:', e); }
    return null;
  });

/* ── Tages-Sicherung ─────────────────────────────────────────────────
   Die Wochen-Sicherung wird innerhalb der Woche ueberschrieben; damit war
   der Montag am Dienstag weg. Putzplan und Aufgaben setzen sich taeglich
   zurueck, also braucht es einen Stand je Tag.

   Abends um 23:45, nicht morgens: eine Sicherung um 8 Uhr haelt fest, dass
   noch nichts getan wurde.

   Auf dem Server, nicht in der App: der Wochenlauf im Browser des Chefs las
   462 Dokumente auf dessen Geraet und Datenvolumen. */
exports.dailyArchive = region
  .runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('45 23 * * *')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    const jetzt = new Date();
    /* Der Tag in Berliner Zeit — nicht in UTC. Um 23:45 Ortszeit ist es
       in UTC schon der naechste Tag, und die Sicherung landete unter
       dem falschen Datum. */
    const tag = jetzt.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

    for (const firma of await alleFirmen()) {
      try {
        const studios = await W(firma).collection('studios').listDocuments();
        const material = {};
        const invSnap = await W(firma).collection('inventory').get();
        invSnap.forEach(d => {
          material[d.id] = ((d.data() || {}).items || []).map(it => ({
            name: it.name || '', have: it.have || 0, limit: it.limit || 0,
            need: (it.limit > 0) ? Math.max(0, it.limit - (it.have || 0)) : (it.need || 0),
          }));
        });

        const cleaning = {}, aufgaben = {};
        for (const ref of studios) {
          const [cSnap, nSnap, tSnap] = await Promise.all([
            ref.collection('cleaning').get(),
            ref.collection('cleaningNotes').orderBy('ts', 'desc').limit(50).get(),
            ref.collection('todos').get(),
          ]);
          cleaning[ref.id] = {
            tasks: cSnap.docs.map(d => {
              const t = d.data() || {};
              return {
                title: t.title || '',
                rep: t.recurring || 'einmalig',
                status: t.done ? 'erledigt' : 'offen',
                /* Das Kuerzel steht vorn: bei einem Zugang je Studio ist
                   der Kontoname immer derselbe und sagt nichts. */
                by: t.done ? (t.doneKuerzel || t.doneBy || '') : '',
                konto: t.done ? (t.doneBy || '') : '',
                at: t.doneAt || null,
              };
            }),
            notes: nSnap.docs.map(d => {
              const n = d.data() || {};
              /* Wie bei den Putzpunkten: Kuerzel vorn, Konto daneben. */
              return {
                text: n.text || '',
                by: n.kuerzel || n.by || '',
                konto: n.by || '',
                at: n.ts || null,
              };
            }),
          };
          /* Aufgaben gehoerten bisher gar nicht in die Sicherung. Genau
             sie sind aber der Grund fuer die taegliche: "man kann die
             taeglichen Aufgaben nicht verfolgen". */
          aufgaben[ref.id] = tSnap.docs.map(d => {
            const t = d.data() || {};
            return {
              title: t.title || '',
              status: t.done ? 'erledigt' : 'offen',
              by: t.done ? (t.doneBy || '') : '',
              at: t.doneAt || null,
              due: t.due || null,
              /* Der Grund, warum etwas NICHT erledigt wurde. Ohne ihn
                 sieht der Chef im Rueckblick nur eine offene Zeile. */
              grund: t.grund || '',
              grundVon: t.grundVon || '',
            };
          });
        }

        await W(firma).collection('archives').doc(tag).set({
          tag: tag,
          label: jetzt.toLocaleDateString('de-DE',
            { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric',
              timeZone: 'Europe/Berlin' }),
          updatedAt: Date.now(),
          updatedBy: 'Automatische Tages-Sicherung',
          material: material,
          cleaning: cleaning,
          aufgaben: aufgaben,
        }, { merge: true });
      } catch (e) {
        console.error('Tages-Sicherung (' + (firma || 'flach') + '):', e.message);
      }
    }
    return null;
  });

/* ── Papierkorb automatisch leeren ──
   Gelöschtes bleibt 30 Tage liegen. Ohne diesen Lauf wächst der Papierkorb
   ewig: bei Aufgaben mit Foto sind das schnell hunderte Kilobyte je Eintrag.

   Bei gelöschten Dokumenten liegt der Dateiinhalt weiterhin in
   documentData; der wird hier mit entfernt, sonst bleibt der Platz belegt,
   obwohl niemand mehr an die Datei herankommt. */
exports.purgeTrash = region
  .runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('30 3 * * *')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    const grenze = Date.now() - 30 * 86400000;

    // Alle zu loeschenden Verweise sammeln. Je Eintrag koennen es zwei sein
    // (der Papierkorb-Eintrag und der Dateiinhalt), darum kommen wir bei 400
    // Eintraegen auf bis zu 800 Loeschungen - ein Firestore-Stapel fasst aber
    // nur 500. Deshalb in Haeppchen von 400 abarbeiten.
    const refs = [];
    let n = 0;

    for (const firma of await alleFirmen()) {
      let snap;
      try {
        snap = await W(firma).collection('trash')
          .where('deletedAt', '<', grenze).limit(400).get();
      } catch (e) { console.error('Papierkorb lesen (' + (firma || 'flach') + '):', e); continue; }
      if (snap.empty) continue;

      snap.forEach(doc => {
        const t = doc.data() || {};
        refs.push(doc.ref);
        if (t.col === 'documents' && t.orig && t.data && t.data.kind !== 'link') {
          /* Der Dateiinhalt liegt bei DERSELBEN Firma. Ohne W(firma)
             wäre das ein Löschen im Nachbarhaus — und zwar an einem
             Ort, an dem eine gleichnamige Kennung durchaus vorkommt. */
          refs.push(W(firma).collection('documentData').doc(t.orig));
        }
        n++;
      });
    }
    if (!refs.length) return null;

    try {
      for (let i = 0; i < refs.length; i += 400) {
        const batch = db.batch();
        refs.slice(i, i + 400).forEach(r => batch.delete(r));
        await batch.commit();
      }
      console.log('Papierkorb: ' + n + ' Eintraege endgueltig entfernt.');
    } catch (e) { console.error('Papierkorb leeren:', e); }
    return null;
  });

/* ── Nur zum Pruefen ──────────────────────────────────────────────────
   mailWillHaben() entscheidet, wer eine Sorte Mail ueberhaupt bekommt.
   Ohne diesen Ausgang koennte ein Durchlauf nur pruefen, dass eine
   Funktion nicht abstuerzt — nicht, WER am Ende uebrig bleibt. Und
   genau das ist hier die Frage.

   kontenImStudio() entscheidet, WER ueberhaupt in Frage kommt. Seit die
   Fertig-Meldung auch an Studio-Leiter geht, haengt daran die Frage, ob
   ein Leiter die Mail nur fuer SEINE Studios bekommt — die teuerste
   Sorte Fehler, weil eine Mail zu viel niemandem auffaellt, der sie
   nicht bekommen sollte.

   Bewusst unter einem eigenen Namen und nicht als exports.<name>:
   alles, was oben mit exports. anfaengt, waere ein ausgerollter
   Endpunkt. Diese hier sind keiner. */

/* ══════════════════════════════════════════════════════════════════════
   KALENDER-ABO (.ics)

   Jede Person kann ihre Schichten im eigenen Kalender sehen — Google,
   Apple, Outlook, egal. Nicht als Kalender-Anbindung mit OAuth, sondern
   als ABO-LINK: eine Adresse, die der Kalender selbst regelmaessig neu
   liest.

   WARUM SO UND NICHT MIT OAUTH
   Ein Abo braucht keine Zustimmung bei Google, keine Token-Erneuerung,
   keinen Anbieter — und es funktioniert bei ALLEN Kalendern gleich.
   Der Preis: der Kalender entscheidet selbst, wie oft er neu liest
   (Google oft nur alle paar Stunden). Fuer "wann arbeite ich naechste
   Woche" ist das richtig, fuer kurzfristige Aenderungen nicht. Die App
   bleibt die Wahrheit, der Kalender ist die Bequemlichkeit.

   WO DER SCHLUESSEL LIEGT — und wo NICHT
   Der Link ist ein Dauerschluessel: wer ihn hat, sieht die Schichten,
   ohne sich anzumelden. Er darf deshalb NICHT ins users-Dokument. Das
   ist fuer jeden aktiven Kollegen lesbar (siehe firestore.rules) — ein
   Token dort koennte jeder mitlesen und weitergeben.
   Er liegt in privat/<uid>, und das liest und schreibt ausschliesslich
   der Besitzer selbst. Dafuer war keine neue Regel noetig.

   WARUM KEINE SUCHABFRAGE
   Der Link traegt die Kennung UND das Geheimnis: ?u=<uid>&t=<zufall>.
   Damit findet die Funktion die Person direkt, ohne Abfrage ueber alle
   Konten — kein zusaetzlicher Index, kein Aufzaehlen. Die Kennung ist
   ohnehin kein Geheimnis (sie steht in der App an jeder Schicht); das
   Geheimnis ist der Zufallsteil, und nur der wird verglichen.
   ══════════════════════════════════════════════════════════════════════ */

/* Berliner Wanduhrzeit in echte UTC-Zeit. Zwei Durchgaenge, weil der
   Versatz selbst vom Zeitpunkt abhaengt: im Sommer zwei Stunden, im
   Winter eine. Ein fester Wert waere ein halbes Jahr lang falsch.

   In der einen doppelten Stunde bei der Umstellung im Herbst ist die
   Wanduhrzeit mehrdeutig; dort trifft es die erste. Das ist bewusst
   hingenommen — eine Schicht, die genau in dieser Stunde beginnt, gibt
   es einmal im Jahr, und die Alternative waere eine Zeitzonenbibliothek
   im Auslieferungspfad. */
const _berlinFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Europe/Berlin', hour12: false,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});
function _versatzMs(d) {
  const p = {};
  for (const t of _berlinFmt.formatToParts(d)) p[t.type] = t.value;
  const alsWaere = Date.UTC(+p.year, +p.month - 1, +p.day,
    p.hour === '24' ? 0 : +p.hour, +p.minute, +p.second);
  return alsWaere - d.getTime();
}
function berlinZuUtc(datum, zeit) {
  const [J, M, T] = String(datum).split('-').map(Number);
  const [h, m] = String(zeit || '00:00').split(':').map(Number);
  const roh = Date.UTC(J, (M || 1) - 1, T || 1, h || 0, m || 0, 0);
  let d = new Date(roh - _versatzMs(new Date(roh)));
  d = new Date(roh - _versatzMs(d));      // zweiter Durchgang
  return d;
}
function icsZeit(d) {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}
function icsDatum(s) { return String(s).replace(/-/g, ''); }

/* Sonderzeichen in ICS-Text. Ohne das zerreisst ein Komma im Studionamen
   den Eintrag — der Standard trennt Werte damit. */
function icsText(s) {
  return String(s == null ? '' : s)
    .replace(/\\/g, '\\\\').replace(/;/g, '\\;')
    .replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

/* Zeilen laenger als 75 Zeichen muessen umgebrochen werden, sonst
   verwerfen manche Kalender den Eintrag. Gezaehlt wird in Bytes, nicht
   in Zeichen: "Hürth" ist fuenf Zeichen und sechs Bytes. */
function icsFalten(zeile) {
  const b = Buffer.from(zeile, 'utf8');
  if (b.length <= 75) return zeile;
  const teile = [];
  let start = 0, grenze = 75;
  while (start < b.length) {
    let ende = Math.min(start + grenze, b.length);
    // Nicht mitten in ein Mehrbyte-Zeichen schneiden
    while (ende > start && ende < b.length && (b[ende] & 0xc0) === 0x80) ende--;
    teile.push(b.slice(start, ende).toString('utf8'));
    start = ende; grenze = 74;             // Folgezeilen tragen ein Leerzeichen
  }
  return teile.join('\r\n ');
}

function icsBauen(zeilen) {
  return zeilen.map(icsFalten).join('\r\n') + '\r\n';
}

/* Der Zeitraum: vier Wochen zurueck, ein halbes Jahr voraus. Zurueck,
   damit die letzte Woche nachvollziehbar bleibt; nicht weiter, weil ein
   Abo, das jahrelange Historie mitschleppt, bei jedem Abruf waechst. */
const KAL_TAGE_ZURUECK = 28;
const KAL_TAGE_VORAUS = 182;

function kalTag(versatzTage) {
  const d = new Date(Date.now() + versatzTage * 86400000);
  return d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
}

/* Aus einem Zeitstempel den TAG machen — in Berliner Zeit, nicht in UTC.

   EHRLICH GESAGT: heute schriebe auch die naive Rechnung dasselbe.
   `due` wird immer auf 23:59:59 Ortszeit gesetzt (beim Anlegen wie beim
   Verschieben), und 23:59 Ortszeit ist 21:59 oder 22:59 UTC — noch
   derselbe Tag. Auseinander gehen die beiden erst zwischen Mitternacht
   und 01:00 bzw. 02:00 Ortszeit; dort waere `toISOString()` der Vortag.

   Das hier steht trotzdem so, weil die naive Rechnung nur richtig ist,
   SOLANGE niemand eine Frist anders setzt. Eine Frist, die einen Tag zu
   frueh im Kalender steht, faellt niemandem als Fehler auf — man glaubt
   sie einfach und ist einen Tag zu frueh fertig oder zu spaet dran.
   Eine Zeile, die diese Annahme gar nicht erst braucht, kostet nichts. */
function berlinDatum(ms) {
  return new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
}

/* Ganztaegig heisst im Standard: DTEND ist der Tag DANACH. Stand bisher
   zweimal ausgeschrieben in den Abwesenheiten; jetzt einmal hier, weil
   die Fristen dieselbe Rechnung brauchen. */
function tagDanach(tag) {
  const d = new Date(String(tag) + 'T12:00:00Z');
  return new Date(d.getTime() + 86400000).toISOString().slice(0, 10);
}

/* Vergleich ohne Zeitverrat. Bei 32 zufaelligen Bytes ist der Unterschied
   theoretisch, aber er kostet nichts. */
function tokenGleich(a, b) {
  const A = Buffer.from(String(a || ''), 'utf8');
  const B = Buffer.from(String(b || ''), 'utf8');
  if (A.length !== B.length || !A.length) return false;
  return require('crypto').timingSafeEqual(A, B);
}

async function kalenderDaten(uid, firma, profil) {
  const von = kalTag(-KAL_TAGE_ZURUECK), bis = kalTag(KAL_TAGE_VORAUS);
  const p = profil || {};
  const studioKeys = p.studioKeys || [];
  const schichten = [], abwesend = [], fristen = [];

  /* Was abgeschaltet ist, steht auch nicht im Kalender.
     Bis hierher fehlte das: eine Firma konnte den Schichtplan
     ausschalten und bekam ihn ueber den Abo-Link weiter geliefert. Kein
     Datenleck — es sind die eigenen Schichten —, aber der Schalter hiess
     "aus" und war es nicht. */
  const magSchicht = await featureAn(firma, 'schicht');
  const magAbwesend = await featureAn(firma, 'abwesend');
  const magTodos = await featureAn(firma, 'todos');
  /* Ueber ALLE Studios, nicht nur die eigenen: wer einmal aushilft,
     bekommt dort eine Schicht, ohne dem Studio zugeordnet zu sein.
     Nach uid gefiltert wird im Code — eine Abfrage mit Bereich UND
     Gleichheit braeuchte einen zusammengesetzten Index. */
  let keys = [];
  try {
    const docs = await W(firma).collection('studios').listDocuments();
    keys = docs.map(d => d.id);
  } catch (e) { keys = []; }
  for (const k of (keys.length ? keys : (studioKeys || []))) {
    /* Der NAME, nicht die Kennung. Ohne diese Zeile stand im Kalender
       "Schicht · studio-1" — technisch richtig und fuer einen Menschen
       wertlos. Aufgefallen erst im Durchlauf: das Feld studioName wurde
       gelesen, aber nirgends gefuellt. */
    let woName = k;
    try { woName = await studioName(firma, k); } catch (e) { /* dann die Kennung */ }
    if (magSchicht) try {
      const s = await W(firma).collection('studios').doc(k).collection('shifts')
        .where('date', '>=', von).where('date', '<=', bis).get();
      s.forEach(d => {
        const x = d.data() || {};
        if (x.uid === uid) schichten.push(Object.assign({ id: d.id, sk: k, studioName: woName }, x));
      });
    } catch (e) { /* ein Studio ohne Schichten ist kein Fehler */ }
    if (magAbwesend) try {
      const a = await W(firma).collection('studios').doc(k).collection('absences')
        .where('from', '<=', bis).get();
      a.forEach(d => {
        const x = d.data() || {};
        if (x.uid !== uid) return;
        if (String(x.to || x.from) < von) return;        // ganz in der Vergangenheit
        /* Ein offener Urlaubsantrag ist noch kein Urlaub. Ihn in den
           Kalender zu schreiben hiesse, eine Zusage zu behaupten, die
           es nicht gibt. Krankmeldungen gelten sofort. */
        const st = x.type === 'krank' ? 'genehmigt' : (x.status || 'genehmigt');
        if (st !== 'genehmigt') return;
        abwesend.push(Object.assign({ id: d.id, sk: k }, x));
      });
    } catch (e) { /* dito */ }
    /* ── Aufgaben mit Frist ──
       WELCHE AUFGABE IST MEINE? Die Frage ist in der App schon zweimal
       beantwortet, und beide Male gleich: `checkDueReminders()` sagt
       "nur eigene oder nicht zugewiesene", `dueTaskReminder` schickt
       Zugewiesenes an die Person und Nichtzugewiesenes ans Studio. Hier
       eine dritte Antwort zu erfinden hiesse, dass der Kalender etwas
       anderes fuer wichtig haelt als die Erinnerung daneben.

       Zugewiesenes zaehlt also UEBERALL — auch in einem Studio, in dem
       ich sonst nicht stehe. Nicht zugewiesenes nur in MEINEN Studios;
       sonst stuenden in einem Kalender die offenen Aufgaben aller
       dreizehn Studios, und der Kalender waere nach einer Woche
       ungelesen. */
    if (magTodos) try {
      const t = await W(firma).collection('studios').doc(k).collection('todos').get();
      t.forEach(d => {
        const x = d.data() || {};
        if (!x.due) return;
        if (x.assignedTo ? x.assignedTo !== uid : !inStudio(p, k)) return;
        /* erledigt() und nicht `x.done`: eine taegliche Aufgabe ist nur
           INNERHALB ihres Zeitraums erledigt. Ein blosses done haette
           sie nach dem ersten Haken fuer immer aus dem Kalender
           genommen. */
        if (erledigt(x)) return;
        const tag = berlinDatum(x.due);
        if (tag < von || tag > bis) return;
        fristen.push({ art: 'aufgabe', id: k + '-' + d.id, tag: tag,
          titel: x.title || 'Aufgabe', desc: x.desc || '', wo: woName });
      });
    } catch (e) { /* ein Studio ohne Aufgaben ist kein Fehler */ }
  }

  /* ── Die eigenen To-dos ──
     Stehen unter privat/<uid>/aufgaben und gehoeren niemandem sonst.
     Kein Merkmalsschalter: die Liste ist die persoenliche, nicht die
     des Studios. */
  try {
    const e = await W(firma).collection('privat').doc(uid)
      .collection('aufgaben').get();
    e.forEach(d => {
      const x = d.data() || {};
      if (x.erledigt || !x.frist) return;
      const tag = String(x.frist).slice(0, 10);
      if (tag < von || tag > bis) return;
      fristen.push({ art: 'todo', id: d.id, tag: tag,
        titel: x.text || 'To-do', desc: x.notiz || '' });
    });
  } catch (e) { /* wer keine eigenen To-dos hat, hat die Sammlung nicht */ }

  /* ── Nachweise, die ablaufen ──
     Ein Erste-Hilfe-Schein mit Ablaufdatum ist eine Frist wie jede
     andere, und certExpiry erinnert ohnehin schon daran. Nur die
     eigenen — die Nachweise der Kollegen gehen niemanden etwas an. */
  try {
    const c = await W(firma).collection('certificates')
      .where('uid', '==', uid).get();
    c.forEach(d => {
      const x = d.data() || {};
      if (!x.bis) return;
      const tag = String(x.bis).slice(0, 10);
      if (tag < von || tag > bis) return;
      fristen.push({ art: 'nachweis', id: d.id, tag: tag,
        titel: x.bez || x.art || 'Nachweis', desc: '' });
    });
  } catch (e) { /* dito */ }

  return { schichten, abwesend, fristen };
}

exports.kalender = region.https.onRequest(async (req, res) => {
  const uid = String((req.query && req.query.u) || '').slice(0, 128);
  const tok = String((req.query && req.query.t) || '').slice(0, 128);
  /* Eine einzige Antwort fuer "kein Token", "falsches Token" und
     "Konto gibt es nicht". Wer raten will, soll aus der Antwort nicht
     lernen, ob eine Kennung existiert. */
  const abweisen = () => res.status(403)
    .set('Cache-Control', 'no-store')
    .send('Dieser Kalender-Link gilt nicht (mehr).');
  if (!uid || !tok) return abweisen();

  try {
    const prof = await db.collection('users').doc(uid).get();
    if (!prof.exists) return abweisen();
    const p = prof.data() || {};
    if (p.aktiv === false) return abweisen();
    const firma = p.firma || null;

    const geheim = await W(firma).collection('privat').doc(uid).get();
    const gespeichert = ((geheim.exists ? geheim.data() : {}) || {}).kalenderToken;
    if (!tokenGleich(gespeichert, tok)) return abweisen();

    const { schichten, abwesend, fristen } = await kalenderDaten(uid, firma, p);
    const jetzt = icsZeit(new Date());
    const z = [
      'BEGIN:VCALENDAR', 'VERSION:2.0',
      'PRODID:-//StudioChat//Schichtplan//DE',
      'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
      'X-WR-CALNAME:' + icsText('StudioChat · ' + (p.name || 'Schichten')),
      'X-WR-TIMEZONE:Europe/Berlin',
    ];
    for (const s of schichten) {
      const start = berlinZuUtc(s.date, s.from || '09:00');
      let ende = berlinZuUtc(s.date, s.to || '17:00');
      /* Eine Schicht ueber Mitternacht (22:00–02:00) endet am naechsten
         Tag. Ohne das waere das Ende vor dem Anfang, und der Kalender
         zeigt gar nichts. */
      if (ende <= start) ende = new Date(ende.getTime() + 86400000);
      const wo = s.studioName || s.sk;
      z.push('BEGIN:VEVENT',
        'UID:schicht-' + icsText(s.id) + '@studiochat',
        'DTSTAMP:' + jetzt,
        'DTSTART:' + icsZeit(start),
        'DTEND:' + icsZeit(ende),
        'SUMMARY:' + icsText('Schicht · ' + wo),
        'LOCATION:' + icsText(wo));
      if (s.note) z.push('DESCRIPTION:' + icsText(s.note));
      z.push('END:VEVENT');
    }
    for (const a of abwesend) {
      /* Ganztaegig. DTEND ist bei VALUE=DATE der Tag DANACH — ohne das
         eine Tag Zuschlag fehlt der letzte Urlaubstag im Kalender. */
      z.push('BEGIN:VEVENT',
        'UID:abw-' + icsText(a.id) + '@studiochat',
        'DTSTAMP:' + jetzt,
        'DTSTART;VALUE=DATE:' + icsDatum(a.from),
        'DTEND;VALUE=DATE:' + icsDatum(tagDanach(a.to || a.from)),
        'SUMMARY:' + icsText(a.type === 'krank' ? 'Krank' : 'Urlaub'),
        'TRANSP:TRANSPARENT',
        'END:VEVENT');
    }
    /* ── Fristen ──
       GANZTAEGIG UND NICHT UM 23:59. Eine Aufgabe ist "bis Freitag"
       faellig, nicht "am Freitag um 23:59 Uhr" — ein Termin zu dieser
       Uhrzeit stuende im Kalender unter dem Tag statt darueber und
       traefe niemanden mehr, der ihn noch erledigen koennte.

       UND KEIN VTODO. Der Standard haette dafuer eine eigene Bauart,
       und sie waere die richtige — aber Google Kalender zeigt VTODO
       gar nicht an. Ein Eintrag, den der haeufigste Kalender
       stillschweigend verschluckt, ist schlechter als ein etwas
       unsauberer, den alle zeigen. */
    for (const f of fristen) {
      const wort = f.art === 'aufgabe' ? 'Aufgabe · '
        : f.art === 'todo' ? 'To-do · '
        : 'Nachweis läuft ab · ';
      z.push('BEGIN:VEVENT',
        'UID:' + f.art + '-' + icsText(f.id) + '@studiochat',
        'DTSTAMP:' + jetzt,
        'DTSTART;VALUE=DATE:' + icsDatum(f.tag),
        'DTEND;VALUE=DATE:' + icsDatum(tagDanach(f.tag)),
        'SUMMARY:' + icsText(wort + f.titel),
        /* Eine Frist belegt keine Zeit. Ohne TRANSPARENT sieht der
           ganze Tag fuer jeden, der die Verfuegbarkeit abfragt, belegt
           aus — und wer drei Fristen an einem Tag hat, waere dreimal
           den ganzen Tag "beschaeftigt". */
        'TRANSP:TRANSPARENT');
      const text = [f.desc, f.wo ? 'Studio: ' + f.wo : ''].filter(Boolean).join('\n');
      if (text) z.push('DESCRIPTION:' + icsText(text));
      z.push('END:VEVENT');
    }
    z.push('END:VCALENDAR');

    res.set('Content-Type', 'text/calendar; charset=utf-8')
      .set('Cache-Control', 'private, max-age=900')
      .status(200).send(icsBauen(z));
  } catch (e) {
    console.error('kalender:', e);
    res.status(500).set('Cache-Control', 'no-store').send('Fehler beim Erzeugen des Kalenders.');
  }
});

/* ══════════════════════════════════════════════════════════════════════
   ZEITERFASSUNG — SCHRITT 2: DIE PIN

   Gestempelt wird am Tablet im Studio (docs/ZEITERFASSUNG-PLAN.md). Damit
   das Tablet weiss, WER stempelt, braucht jede Person eine kurze PIN.

   AN DIESER STELLE STEHT ODER FAELLT DAS GANZE SYSTEM. Kann irgendjemand
   die PIN eines anderen lesen, kann er fuer ihn stempeln — und dann ist
   die Aufzeichnung als Nachweis nichts mehr wert.

   Deshalb vier Regeln, und keine davon ist verhandelbar:

   1. GESPEICHERT WIRD NIE DIE PIN, sondern scrypt(PIN, Salz). Ein Hash
      allein genuegt nicht: vier Ziffern sind zehntausend Moeglichkeiten,
      eine Regenbogentabelle dafuer passt auf einen USB-Stick. Das Salz
      ist je Person zufaellig, und scrypt ist absichtlich langsam.

   2. NIEMAND DARF IHN LESEN. Nicht der Kollege, nicht die Leitung, nicht
      der Chef, NICHT EINMAL DIE PERSON SELBST. Lesen muss ihn niemand;
      pruefen tut ihn der Server. In firestore.rules steht die Sammlung
      deshalb auf `if false` — wie appointments und emailTemplates.

   3. VERGLICHEN WIRD ZEITGLEICH (timingSafeEqual). Bei vier Ziffern ist
      der Zeitunterschied theoretisch — aber er kostet nichts, und die
      App macht es beim Kalender-Link schon so.

   4. SETZEN DARF NUR DIE PERSON SELBST. Kein Chef-Weg, keine
      Zuruecksetzung durch die Leitung mit anschliessendem "ich sag dir
      deine neue PIN". Wer seine PIN vergisst, setzt eine neue — mit
      seinem Passwort, also mit dem, was er ohnehin hat.

   WAS DAS NICHT LEISTET, und das steht auch im Plan: wer die PIN eines
   Kollegen KENNT, kann fuer ihn stempeln. Das ist bei jedem PIN-System
   so. Verhindert wird das Stempeln von zu Hause — dafuer sorgt das
   Terminal, nicht die PIN.
   ══════════════════════════════════════════════════════════════════════ */
const PIN_LAENGE_MIN = 4;
const PIN_LAENGE_MAX = 6;

/* Ziffernfolgen, die praktisch keine sind. Eine 1234 ist kein Schutz,
   sondern eine Einladung — und sie waere die haeufigste Wahl. */
function pinZuSchwach(pin) {
  if (/^(\d)\1*$/.test(pin)) return 'Alle Ziffern gleich';
  let auf = true, ab = true;
  for (let i = 1; i < pin.length; i++) {
    if (+pin[i] !== +pin[i - 1] + 1) auf = false;
    if (+pin[i] !== +pin[i - 1] - 1) ab = false;
  }
  if (auf || ab) return 'Ziffern der Reihe nach';
  return null;
}

function pinHashen(pin, salz) {
  /* scrypt mit den Vorgaben von Node. N=16384 ist der Standardwert und
     braucht auf der Function rund 50 ms — genug, um zehntausend
     Moeglichkeiten teuer zu machen, wenig genug fuer einen Stempel. */
  return require('crypto').scryptSync(String(pin), String(salz), 32).toString('hex');
}

/* Zu welcher Firma gehoert der Anrufer? Dieselbe Weiche wie ueberall:
   ohne Feld ist es der eigene Betrieb. */
async function anruferProfil(context) {
  requireAuth(context);
  const snap = await db.collection('users').doc(context.auth.uid).get();
  if (!snap.exists) {
    throw new functions.https.HttpsError('failed-precondition', 'Kein Profil gefunden.');
  }
  const p = snap.data() || {};
  if (p.aktiv === false) {
    throw new functions.https.HttpsError('permission-denied',
      'Dieser Zugang ist noch nicht freigegeben.');
  }
  return { uid: context.auth.uid, profil: p, firma: p.firma || null };
}

/* ── PIN setzen oder aendern ──
   Wer schon eine hat, muss die alte nennen. Sonst koennte ein fremdes
   Handy, das jemand kurz offen liegen laesst, die PIN ueberschreiben —
   und danach fuer diese Person stempeln. */
exports.pinSetzen = region.https.onCall(async (data, context) => {
  const { uid, firma } = await anruferProfil(context);
  const neu = String((data && data.pin) || '').trim();
  const alt = String((data && data.alt) || '').trim();

  if (!new RegExp('^\\d{' + PIN_LAENGE_MIN + ',' + PIN_LAENGE_MAX + '}$').test(neu)) {
    throw new functions.https.HttpsError('invalid-argument',
      'Die PIN muss aus ' + PIN_LAENGE_MIN + ' bis ' + PIN_LAENGE_MAX + ' Ziffern bestehen.');
  }
  const schwach = pinZuSchwach(neu);
  if (schwach) {
    throw new functions.https.HttpsError('invalid-argument',
      'Diese PIN ist zu einfach (' + schwach + '). Bitte eine andere wählen.');
  }

  const ref = W(firma).collection('zeitPins').doc(uid);
  const vorher = await ref.get();
  if (vorher.exists) {
    const d = vorher.data() || {};
    if (!alt) {
      throw new functions.https.HttpsError('failed-precondition',
        'Bitte zuerst die bisherige PIN eingeben.');
    }
    if (!tokenGleich(pinHashen(alt, d.salz), d.hash)) {
      throw new functions.https.HttpsError('permission-denied',
        'Die bisherige PIN stimmt nicht.');
    }
  }

  const salz = require('crypto').randomBytes(16).toString('hex');
  await ref.set({
    hash: pinHashen(neu, salz),
    salz: salz,
    gesetztAm: Date.now(),
    /* Der Name steht MIT DABEI, obwohl er auch im Profil liegt. Grund:
       das Terminal listet Personen, bevor jemand eine PIN eingetippt
       hat — und es darf dafuer nicht die ganze Nutzerliste lesen
       duerfen. Spaeter liest die Stempel-Funktion hier nach. */
    name: (await db.collection('users').doc(uid).get()).data().name || ''
  });
  return { ok: true, gesetzt: true };
});

/* ── Hat diese Person schon eine PIN? ──
   Gibt ausdruecklich NUR ja/nein und das Datum zurueck. Kein Hash, kein
   Salz, keine Laenge — eine Auskunft, die verraet, wie lang die PIN ist,
   nimmt dem Angreifer schon Arbeit ab. */
exports.pinStatus = region.https.onCall(async (data, context) => {
  const { uid, firma } = await anruferProfil(context);
  const snap = await W(firma).collection('zeitPins').doc(uid).get();
  return { gesetzt: snap.exists, seit: snap.exists ? (snap.data() || {}).gesetztAm || 0 : 0 };
});

/* ── Pruefen ──
   KEIN exports., also kein Endpunkt. Diese Funktion benutzt spaeter das
   Stempeln; von aussen aufrufbar waere sie ein Orakel, an dem man eine
   vierstellige PIN in Minuten durchprobiert.

   Die Bremse dagegen gehoert in den Stempel-Weg und nicht hierher —
   sie steht als Schritt 4 im Plan. */
async function pinPruefen(firma, uid, pin) {
  const snap = await W(firma).collection('zeitPins').doc(String(uid || '')).get();
  if (!snap.exists) return false;
  const d = snap.data() || {};
  if (!d.salz || !d.hash) return false;
  return tokenGleich(pinHashen(String(pin || ''), d.salz), d.hash);
}

/* ══════════════════════════════════════════════════════════════════════
   ZEITERFASSUNG — SCHRITT 3 UND 4: TERMINAL UND STEMPELN

   WIE WEIST SICH DAS TERMINAL AUS? Das war die Entscheidung mit den
   meisten Folgen, und es gab zwei Wege.

   Weg A, verworfen: ein offener Endpunkt (onRequest), den ein nicht
   angemeldetes Tablet mit einem Geraete-Geheimnis aufruft. Das haette
   eine Adresse im Internet ergeben, an der jeder klopfen kann — und
   jeder Klopfversuch waere ein Versuch auf eine vierstellige PIN.

   Weg B, gebaut: das Tablet ist ganz normal angemeldet, mit irgendeinem
   aktiven Konto des Betriebs. Der Chef meldet es einmal an und laesst es
   angemeldet. Darauf lauft die App im Terminal-Modus.

   Damit braucht ein Stempel DREI Dinge gleichzeitig:
     1. ein angemeldetes, freigegebenes Konto DIESES Betriebs,
     2. das Geheimnis GENAU DIESES Terminals,
     3. die PIN der Person, die stempelt.

   Keines davon allein genuegt. Wer das Tablet stiehlt, hat 1 und 2 und
   kann trotzdem fuer niemanden stempeln. Wer eine PIN kennt, hat 3 und
   braucht trotzdem das Geraet im Studio.

   WARUM EIN GEHEIMNIS JE TERMINAL und nicht eines fuer den Betrieb:
   sonst haengt der ganze Betrieb an einem Wert, und ein verlorenes
   Tablet zwingt dazu, alle anderen neu einzurichten. Dieselbe
   Begruendung wie beim Kalender-Abo.

   UND EIN UNTERSCHIED ZUR PIN, der erklaert gehoert: das
   Terminal-Geheimnis sind 32 zufaellige Bytes. Sein Hash laesst sich
   nicht durchprobieren, anders als der einer vierstelligen PIN. Deshalb
   darf die Leitung die Terminal-Liste lesen, waehrend zeitPins fuer alle
   gesperrt ist. Der Unterschied ist nicht Bequemlichkeit, sondern
   Rechnung: zehntausend Moeglichkeiten gegen 2^256.
   ══════════════════════════════════════════════════════════════════════ */
const PIN_MAX_FEHLER = 5;
const PIN_SPERRE_MS = 5 * 60000;

function geheimHashen(wert) {
  return require('crypto').createHash('sha256').update(String(wert)).digest('hex');
}

/* ── Terminal anlegen ──
   Gibt das Geheimnis GENAU EINMAL zurueck. Danach steht nur noch sein
   Hash in der Datenbank — wer es verliert, legt ein neues Terminal an.
   Dasselbe Vorgehen wie bei den Passwoertern aus firmaAnlegen. */
exports.terminalAnlegen = region.https.onCall(async (data, context) => {
  const ich = await requireChef(context);
  const firma = (ich || {}).firma || null;
  const studioKey = String((data && data.studioKey) || '').trim();
  const name = String((data && data.name) || '').trim().slice(0, 40);
  if (!/^studio-\d+$/.test(studioKey)) {
    throw new functions.https.HttpsError('invalid-argument', 'Kein gültiges Studio angegeben.');
  }
  if (!name) {
    throw new functions.https.HttpsError('invalid-argument',
      'Bitte dem Gerät einen Namen geben — „Empfang" oder „Tablet hinten".');
  }
  const geheim = require('crypto').randomBytes(32).toString('hex');
  const ref = W(firma).collection('terminals').doc();
  await ref.set({
    studioKey, name,
    hash: geheimHashen(geheim),
    angelegtAm: Date.now(),
    angelegtVon: (ich || {}).name || '',
    letzterStempel: 0
  });
  await codeSaatSetzen(firma, ref.id);
  return { id: ref.id, geheim: geheim, name: name };
});

/* ── Terminal entfernen ──
   Ein verlorenes Tablet muss sich sperren lassen, und zwar sofort. */
exports.terminalEntfernen = region.https.onCall(async (data, context) => {
  const ich = await requireChef(context);
  const firma = (ich || {}).firma || null;
  const id = String((data && data.id) || '').trim();
  if (!id) throw new functions.https.HttpsError('invalid-argument', 'Keine Kennung angegeben.');
  await W(firma).collection('terminals').doc(id).delete();
  /* Die Saat mit wegraeumen. Bliebe sie stehen, erzeugte ein spaeter
     gleichnamiges Geraet Codes aus der Saat des entfernten — und das
     alte Tablet, das der Chef gerade gesperrt hat, koennte sie weiter
     ausrechnen. */
  await W(firma).collection('terminalCodes').doc(id).delete().catch(() => {});
  return { ok: true };
});

/* ══ DER CODE AM BILDSCHIRM ═══════════════════════════════════════════
   Damit jemand mit dem EIGENEN Handy stempeln kann, ohne dass die App
   je einen Standort anfasst: auf dem Terminal steht eine sechsstellige
   Zahl, die alle 30 Sekunden wechselt. Wer sie abtippt, war im Studio.

   WARUM DIE SAAT NICHT AUS DEM HASH DES GERAETS KOMMT, obwohl das
   bequem waere und keine neue Sammlung braeuchte: `terminals` darf die
   Leitung LESEN (32 zufaellige Bytes, ihr Hash laesst sich nicht
   durchprobieren — das steht so in firestore.rules). Wuerden die Codes
   aus diesem Hash folgen, koennte die Leitung sie zu Hause ausrechnen
   und ihr Team von ueberall stempeln lassen. Genau die Person, die es
   am ehesten wollte.

   Die Saat liegt deshalb in einer eigenen Sammlung, die die Regeln FUER
   ALLE sperren — derselbe Ort und derselbe Grund wie bei zeitPins.
   Lesen muss sie niemand: das Terminal fragt sie nie ab, es bekommt
   fertige Codes.

   WARUM EIN VORRAT UND NICHT EIN AUFRUF JE FENSTER: bei 30 Sekunden
   waeren das 2880 Funktionsaufrufe je Tablet und Tag. Der Vorrat von
   zehn Fenstern deckt fuenf Minuten; nachgeholt wird bei drei uebrigen.
   Wird ein Tablet gestohlen, sind hoechstens diese fuenf Minuten an
   Codes im Geraet — nicht mehr, als das Geraet selbst ohnehin hergibt. */
const CODE_FENSTER_MS = 30000;
const CODE_VORRAT = 10;

function codeFenster(ms) { return Math.floor(ms / CODE_FENSTER_MS); }

function codeAus(saat, fenster) {
  const roh = require('crypto').createHmac('sha256', String(saat))
    .update(String(fenster)).digest();
  /* Die ersten vier Bytes reichen fuer sechs Ziffern. Kein modulo auf
     dem ganzen Digest: die Zahl soll gleichverteilt sein, und 2^31 % 1e6
     verzerrt so wenig, dass es hier nicht ins Gewicht faellt. */
  const zahl = roh.readUInt32BE(0) & 0x7fffffff;
  return String(zahl % 1000000).padStart(6, '0');
}

async function codeSaatSetzen(firma, terminalId) {
  const saat = require('crypto').randomBytes(32).toString('hex');
  await W(firma).collection('terminalCodes').doc(terminalId).set({
    saat, angelegtAm: Date.now()
  });
  return saat;
}

/* Terminals aus der Zeit vor dieser Funktion haben keine Saat. Sie beim
   ersten Abruf anzulegen ist der Unterschied zwischen „laeuft weiter"
   und „der Chef muss jedes Geraet neu einrichten". */
async function codeSaatHolen(firma, terminalId) {
  const snap = await W(firma).collection('terminalCodes').doc(terminalId).get();
  const s = (snap.exists && (snap.data() || {}).saat) || null;
  return s || codeSaatSetzen(firma, terminalId);
}

/* ── Das Terminal holt seinen Codevorrat ──
   Nur gegen das Geraetegeheimnis. Ohne diese Pruefung koennte jeder
   Angemeldete den Vorrat abrufen und danach von zu Hause stempeln — die
   Ortsbindung waere weg, und zwar lautlos. */
exports.stempelCodes = region.https.onCall(async (data, context) => {
  const { firma } = await anruferProfil(context);
  const terminalId = String((data && data.terminalId) || '').trim();
  const geheim = String((data && data.geheim) || '').trim();
  if (!terminalId || !geheim) {
    throw new functions.https.HttpsError('invalid-argument', 'Es fehlt eine Angabe.');
  }
  const tSnap = await W(firma).collection('terminals').doc(terminalId).get();
  if (!tSnap.exists) {
    throw new functions.https.HttpsError('permission-denied',
      'Dieses Gerät ist nicht (mehr) als Terminal eingerichtet.');
  }
  if (!tokenGleich(geheimHashen(geheim), (tSnap.data() || {}).hash)) {
    throw new functions.https.HttpsError('permission-denied', 'Das Gerät weist sich nicht aus.');
  }
  const saat = await codeSaatHolen(firma, terminalId);
  const jetzt = Date.now();
  const erstes = codeFenster(jetzt);
  const codes = [];
  for (let i = 0; i < CODE_VORRAT; i++) codes.push(codeAus(saat, erstes + i));
  return {
    codes,
    /* Die Serverzeit mitgeben. Die Uhr eines Tablets am Empfang geht
       gern falsch, und ein Code, den der Server schon nicht mehr kennt,
       waere ein Fehler, den niemand erklaeren kann. */
    serverZeit: jetzt,
    abFenster: erstes,
    fensterMs: CODE_FENSTER_MS
  };
});

/* ── Mit dem eigenen Handy stempeln ──
   Zwei Schloesser, die zusammenpassen muessen:

     1. Der Chef hat DIESES Konto freigeschaltet (handyStempeln).
     2. Der Code vom Bildschirm im Studio stimmt.

   Eine PIN gibt es hier nicht, und das ist kein Vergessen: am Tablet
   ist sie noetig, weil das Geraet allen gehoert. Das eigene Handy ist
   bereits angemeldet — die PIN wuerde dasselbe zweimal beweisen.

   WAS DAS NICHT VERHINDERT: wer den Code abfotografiert und
   weitergibt, kann innerhalb des Fensters von woanders stempeln. Steht
   so im Plan und gehoert ins Verkaufsgespraech — eine Absicherung, die
   man fuer lueckenlos haelt, ist gefaehrlicher als eine, deren Luecke
   man kennt. */
exports.handyStempeln = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  if (profil.handyStempeln !== true) {
    throw new functions.https.HttpsError('permission-denied',
      'Für dieses Konto ist das Stempeln mit dem Handy nicht freigeschaltet.');
  }
  const code = String((data && data.code) || '').replace(/\D/g, '');
  if (code.length !== 6) {
    throw new functions.https.HttpsError('invalid-argument',
      'Bitte die sechs Ziffern vom Bildschirm im Studio eingeben.');
  }

  /* Welches Geraet gehoert zu diesem Code? Das beantwortet zugleich die
     Frage, in welchem Studio gestempelt wird — der Code traegt den Ort. */
  const jetzt = Date.now();
  const f = codeFenster(jetzt);
  const terms = await W(firma).collection('terminals').get();
  let treffer = null;
  for (const d of terms.docs) {
    const saat = await codeSaatHolen(firma, d.id);
    /* Das laufende UND das vorige Fenster. Sonst scheitert jeder, der
       beim Tippen in den Wechsel geraet — und das waere die Haelfte
       der Leute, die langsam tippen. */
    if (tokenGleich(code, codeAus(saat, f)) || tokenGleich(code, codeAus(saat, f - 1))) {
      treffer = { id: d.id, daten: d.data() || {} };
      break;
    }
  }
  if (!treffer) {
    throw new functions.https.HttpsError('permission-denied',
      'Dieser Code stimmt nicht mehr. Er wechselt alle 30 Sekunden — bitte den aktuellen vom Bildschirm nehmen.');
  }

  const tag = berlinDatum(new Date());
  const heute = await W(firma).collection('zeiten')
    .where('uid', '==', uid).where('tag', '==', tag).get();
  let letzteArt = null, letzteZeit = -1;
  heute.forEach((d) => {
    const z = d.data() || {};
    if (!z.storno && (z.ts || 0) > letzteZeit) { letzteZeit = z.ts || 0; letzteArt = z.art || null; }
  });
  const art = schrittWaehlen(letzteArt, data && data.art);
  const studioKey = treffer.daten.studioKey || '';

  await W(firma).collection('zeiten').add({
    uid, name: profil.name || '', studioKey,
    art, ts: jetzt, tag, monat: tag.slice(0, 7),
    fremd: !(profil.studioKeys || []).includes(studioKey),
    /* Womit gestempelt wurde, steht im Datensatz. Nicht als Misstrauen,
       sondern damit eine Auswertung spaeter ueberhaupt unterscheiden
       kann — und damit niemand behaupten muss, es sei dasselbe. */
    quelle: 'handy',
    terminalId: treffer.id, terminalName: treffer.daten.name || ''
  });
  await W(firma).collection('terminals').doc(treffer.id).update({ letzterStempel: jetzt });

  return { ok: true, art, ts: jetzt, name: profil.name || '', studioKey };
});

/* ── Was ist als Naechstes dran? ──
   Aus dem letzten Eintrag DES TAGES. Ohne Eintrag: kommen.

   Bewusst kein Blick auf gestern: eine Schicht ueber Mitternacht gibt es
   in einem EMS-Studio nicht (siehe Oeffnungszeiten, wo dieselbe Annahme
   die Eingabe begrenzt). Wer sie doch einmal braucht, bekommt hier einen
   sichtbaren Fehler statt einer stillen Fehlrechnung. */
function naechsterSchritt(letzteArt) {
  if (!letzteArt || letzteArt === 'gehen') return 'kommen';
  if (letzteArt === 'kommen' || letzteArt === 'zurueck') return 'pause';
  if (letzteArt === 'pause') return 'zurueck';
  return 'kommen';
}

/* ── Stempeln ──
   Der einzige Weg, der einen Zeitdatensatz erzeugt. Aus dem Browser gibt
   es keinen: `zeiten` steht in firestore.rules auf write:false.

   Der Grund ist nicht Misstrauen, sondern Beweiswert. Eine Aufzeichnung,
   die sich nachtraeglich beliebig aendern laesst, ist als Nachweis
   nichts wert — auch dann, wenn sie nie geaendert wurde. */
/* ── Stempeln ohne Netz (Runde 139) ──
   Aus dem Betrieb, 4.10.2026: „eigentlich hat jedes Studio Netz, aber
   man weiss ja nie, wo und wann es ausfällt" — und auf die Frage, ob das
   Terminal dann trotzdem stempeln darf, mit Vermerk: „doch".

   Das Terminal merkt sich den Stempel mit der Uhrzeit des GERÄTS und
   schickt ihn nach, sobald wieder Netz da ist. Geprüft wird beim
   Nachschicken genau wie sonst — Gerät, Person, PIN. Dazu:
   · höchstens OFFLINE_MAX_MS alt und nicht in der Zukunft (die Uhr des
     Geräts lässt sich verstellen; ein Stempel von gestern Nacht ist ein
     Fall für die Leitung, nicht für die Warteschlange),
   · der Stempel trägt `ohneNetz: true` und `empfangen` (wann er wirklich
     ankam) — die Leitung sieht beides, die Person in „Meine Zeiten" auch,
   · `offlineId` macht das Nachschicken wiederholbar: kommt derselbe
     Stempel zweimal an (Antwort unterwegs verloren), gibt es ihn einmal. */
const OFFLINE_MAX_MS = 12 * 3600 * 1000;
function offlineZeitPruefen(roh, jetzt) {
  const o = Number(roh);
  if (!Number.isFinite(o) || o > jetzt + 2 * 60000) {
    throw new functions.https.HttpsError('invalid-argument',
      'Die Uhrzeit dieses Stempels stimmt nicht (liegt in der Zukunft). Bitte bei der Leitung nachtragen lassen.');
  }
  if (o < jetzt - OFFLINE_MAX_MS) {
    throw new functions.https.HttpsError('invalid-argument',
      'Dieser Stempel ohne Netz ist älter als 12 Stunden. Bitte bei der Leitung nachtragen lassen.');
  }
  return Math.round(o);
}

/* ── Gerät, Person, PIN (Runde 189) ──
   Dieselben drei Prüfungen für stempeln und stempelStand. Sie standen
   bis Runde 188 nur in stempeln; eine zweite Abschrift wäre die Stelle,
   an der eine künftige Verschärfung nur auf einer Seite ankommt. */
async function terminalUndPinPruefen(firma, data) {
  const terminalId = String((data && data.terminalId) || '').trim();
  const geheim = String((data && data.geheim) || '').trim();
  const uid = String((data && data.uid) || '').trim();
  const pin = String((data && data.pin) || '').trim();

  if (!terminalId || !geheim || !uid || !pin) {
    throw new functions.https.HttpsError('invalid-argument', 'Es fehlt eine Angabe.');
  }

  /* 1. Das Geraet. */
  const tSnap = await W(firma).collection('terminals').doc(terminalId).get();
  if (!tSnap.exists) {
    throw new functions.https.HttpsError('permission-denied',
      'Dieses Gerät ist nicht (mehr) als Terminal eingerichtet.');
  }
  const term = tSnap.data() || {};
  if (!tokenGleich(geheimHashen(geheim), term.hash)) {
    throw new functions.https.HttpsError('permission-denied', 'Das Gerät weist sich nicht aus.');
  }

  /* 2. Die Person — und zwar aus DIESEM Betrieb.
     NICHT mehr aus diesem Studio: hier stand bis zum 14.9. zusaetzlich
     eine Pruefung auf studioKeys. Sie ist weg, weil sie den haeufigsten
     ehrlichen Fall verbot — wer eine Schicht in einem anderen Studio
     uebernimmt, konnte dort nicht stempeln und stand mit einem Tag ohne
     Zeiten da.

     WAS DAS KOSTET, und das gehoert gesagt: mit Geraeteschluessel UND
     PIN einer Person laesst sich jetzt an jedem Terminal des Betriebs
     fuer sie stempeln. Vorher nur an denen ihres Studios. Beide
     Schluessel braucht es weiter, und die PIN kennt nur sie selbst —
     der Schutz sitzt dort, nicht in der Studio-Zuordnung.

     Wo jemand gestempelt hat, steht im Datensatz (`studioKey` ist das
     Studio des GERAETS). Ein Stempel ausserhalb des eigenen Studios ist
     damit sichtbar und nicht still. */
  const pSnap = await db.collection('users').doc(uid).get();
  if (!pSnap.exists) {
    throw new functions.https.HttpsError('not-found', 'Diese Person gibt es nicht.');
  }
  const person = pSnap.data() || {};
  const seine = person.firma || 'koerperformen';
  const meine = firma || 'koerperformen';
  if (seine !== meine || person.aktiv === false) {
    throw new functions.https.HttpsError('permission-denied', 'Dieser Zugang ist hier nicht gültig.');
  }
  const fremd = !(person.studioKeys || []).includes(term.studioKey);

  /* 3. Die PIN — mit Bremse.
     Ohne sie waere das Terminal ein Automat, an dem sich zehntausend
     Moeglichkeiten durchprobieren lassen. Gesperrt wird die PERSON und
     nicht das Geraet: sonst legt ein Scherzkeks mit fuenf Fehlversuchen
     das ganze Studio lahm. */
  const pinRef = W(firma).collection('zeitPins').doc(uid);
  const pinSnap = await pinRef.get();
  if (!pinSnap.exists) {
    throw new functions.https.HttpsError('failed-precondition',
      'Für diese Person ist noch keine PIN gesetzt.');
  }
  const p = pinSnap.data() || {};
  if (p.gesperrtBis && p.gesperrtBis > Date.now()) {
    const min = Math.ceil((p.gesperrtBis - Date.now()) / 60000);
    throw new functions.https.HttpsError('resource-exhausted',
      'Zu viele Fehlversuche. Bitte in ' + min + ' Minute' + (min === 1 ? '' : 'n') + ' erneut.');
  }
  if (!tokenGleich(pinHashen(pin, p.salz), p.hash)) {
    const fehler = (p.fehlversuche || 0) + 1;
    await pinRef.update(fehler >= PIN_MAX_FEHLER
      ? { fehlversuche: 0, gesperrtBis: Date.now() + PIN_SPERRE_MS }
      : { fehlversuche: fehler });
    throw new functions.https.HttpsError('permission-denied',
      fehler >= PIN_MAX_FEHLER
        ? 'Zu viele Fehlversuche. Fünf Minuten gesperrt.'
        : 'Falsche PIN. Noch ' + (PIN_MAX_FEHLER - fehler) + ' Versuche.');
  }
  if (p.fehlversuche || p.gesperrtBis) {
    await pinRef.update({ fehlversuche: 0, gesperrtBis: 0 });
  }

  return { tSnap, term, person, fremd, terminalId, uid };
}

/* ── Welcher Schritt darf jetzt kommen? (Runde 189) ──
   Aus dem Betrieb, 22.10.2026: „so wie crewmeister funktioniert am
   besten". Dort stehen nach dem Kommen ZWEI Knöpfe: Pause und
   Feierabend.

   Hier stand bis Runde 188 nur naechsterSchritt(), und der kennt den
   Feierabend nicht: kommen → pause → zurueck → pause → … Am Terminal und
   am Handy liess sich „gehen" gar nicht stempeln; jeder Tag endete mit
   „Feierabend fehlt", bis die Leitung ihn nachtrug.

   Jetzt sagt der Aufruf, was er will (`art`), und der Server prüft, ob
   das gerade passt. Ohne `art` bleibt es beim alten Verhalten — ein
   Tablet mit der alten Seite im Speicher stempelt weiter wie bisher. */
function erlaubteSchritte(letzteArt) {
  if (!letzteArt || letzteArt === 'gehen') return ['kommen'];
  if (letzteArt === 'kommen' || letzteArt === 'zurueck') return ['pause', 'gehen'];
  if (letzteArt === 'pause') return ['zurueck', 'gehen'];
  return ['kommen'];
}
const SCHRITT_WORT = { kommen: 'Kommen', pause: 'Pause', zurueck: 'Zurück', gehen: 'Feierabend' };
function schrittWaehlen(letzteArt, wunsch) {
  if (wunsch === undefined || wunsch === null || wunsch === '') return naechsterSchritt(letzteArt);
  const w = String(wunsch);
  const erlaubt = erlaubteSchritte(letzteArt);
  if (!erlaubt.includes(w)) {
    throw new functions.https.HttpsError('failed-precondition',
      (SCHRITT_WORT[w] ? '„' + SCHRITT_WORT[w] + '" passt gerade nicht' : 'Diesen Schritt gibt es nicht') +
      ' — dran ist: ' + erlaubt.map((a) => SCHRITT_WORT[a]).join(' oder ') + '.');
  }
  return w;
}

/* Der Stand eines Tages aus seinen Stempeln: letzter Schritt, seit wann,
   und die Arbeitszeit bis `bis`. Ungültig markierte zählen nicht. */
function tagesStand(stempel, bis) {
  const l = stempel.filter((z) => !z.storno && (z.ts || 0) <= bis)
    .sort((a, b) => (a.ts || 0) - (b.ts || 0));
  let arbeit = 0, seit = 0, vorher = null, beginn = 0;
  for (const z of l) {
    if (vorher === 'kommen' || vorher === 'zurueck') arbeit += (z.ts || 0) - seit;
    if (!beginn && z.art === 'kommen') beginn = z.ts || 0;
    seit = z.ts || 0; vorher = z.art || null;
  }
  if (vorher === 'kommen' || vorher === 'zurueck') arbeit += bis - seit;
  return { letzteArt: vorher, seit: vorher ? seit : 0, beginn, arbeitMs: Math.max(0, arbeit) };
}

exports.stempeln = region.https.onCall(async (data, context) => {
  const { firma } = await anruferProfil(context);
  const ohneNetz = !!(data && data.offlineTs !== undefined && data.offlineTs !== null);
  const wann = ohneNetz ? offlineZeitPruefen(data.offlineTs, Date.now()) : Date.now();
  const offlineId = ohneNetz ? String((data && data.offlineId) || '').trim().slice(0, 40) : '';
  const { tSnap, term, person, fremd, terminalId, uid } = await terminalUndPinPruefen(firma, data);

  /* 4. Schreiben.

     OHNE orderBy, und das ist keine Stilfrage. Hier stand
     `.orderBy('ts','desc').limit(1)` hinter zwei Gleichheitsfiltern.
     Firestore verlangt dafuer einen zusammengesetzten Index — und
     dieses Projekt verwaltet keinen einzigen: es gibt keine
     firestore.indexes.json, und firebase.json rollt nur Regeln aus.
     Der Emulator legt fehlende Indizes stillschweigend an, die
     Produktion nicht; der ALLERERSTE Stempel waere dort mit
     FAILED_PRECONDITION gescheitert.

     Ein Tag hat eine Handvoll Eintraege. Das Maximum ist in JS
     schneller gefunden, als ein Index angelegt waere — denselben Weg
     geht der Browser seit jeher (siehe papierkorbLaden in
     index.html). */
  const tag = berlinDatum(wann);
  const heute = await W(firma).collection('zeiten')
    .where('uid', '==', uid).where('tag', '==', tag).get();
  /* Schon angekommen? Dann nicht ein zweites Mal (siehe offlineId).
     Dazu der Fall, den offlineId nicht fängt (Runde 141): der Stempel kam
     beim Server an, nur die ANTWORT ging unterwegs verloren — das
     Terminal hielt ihn für „ohne Netz" und schickt ihn nach. Ein
     Stempel derselben Person an DIESEM Gerät, höchstens zwei Minuten vor
     der gemerkten Zeit und ohne offlineId, ist dann derselbe. */
  if (ohneNetz) {
    const doppelt = heute.docs.find((d) => {
      const z = d.data() || {};
      return !z.offlineId && z.terminalId === terminalId &&
        (z.ts || 0) <= wann && wann - (z.ts || 0) <= 2 * 60000;
    });
    if (doppelt) {
      const z = doppelt.data() || {};
      return { ok: true, art: z.art, ts: z.ts, name: person.name || '', fremd: !!z.fremd, ohneNetz: false, schonDa: true };
    }
  }
  if (offlineId) {
    const da = heute.docs.find((d) => d.get('offlineId') === offlineId);
    if (da) {
      const z = da.data() || {};
      return { ok: true, art: z.art, ts: z.ts, name: person.name || '', fremd: !!z.fremd, ohneNetz: true, schonDa: true };
    }
  }
  /* Der nächste Schritt richtet sich nach dem letzten Stempel VOR diesem
     Zeitpunkt — bei einem nachgeschickten also nicht nach einem, der
     inzwischen später dazukam. */
  let letzteArt = null, letzteZeit = -1;
  heute.forEach((d) => {
    const z = d.data() || {};
    if (!z.storno && (z.ts || 0) <= wann && (z.ts || 0) > letzteZeit) { letzteZeit = z.ts || 0; letzteArt = z.art || null; }
  });
  const art = schrittWaehlen(letzteArt, data && data.art);

  const jetzt = Date.now();
  await W(firma).collection('zeiten').add(Object.assign({
    uid, name: person.name || '', studioKey: term.studioKey,
    art, ts: wann, tag,
    /* `monat` ist Absicht und keine Bequemlichkeit: „Meine Zeiten"
       liest monatsweise ueber ZWEI GLEICHHEITSFILTER (uid, monat).
       Ein Bereich auf `tag` neben der Gleichheit auf `uid` braeuchte
       wieder einen zusammengesetzten Index — siehe oben. */
    monat: tag.slice(0, 7),
    /* Ausserhalb des eigenen Studios gestempelt. Nicht verboten (der
       Fall ist der Alltag beim Aushelfen), aber sichtbar. */
    fremd,
    quelle: 'terminal',
    terminalId, terminalName: term.name || ''
  }, ohneNetz ? { ohneNetz: true, empfangen: jetzt, offlineId } : {}));
  await tSnap.ref.update({ letzterStempel: jetzt });

  return { ok: true, art, ts: wann, name: person.name || '', fremd, ohneNetz };
});

/* ── Wo stehe ich gerade? (Runde 189) ──
   Am Terminal: Name antippen, PIN, und DANN erst sieht man den eigenen
   Stand und die passenden Knöpfe — so wie bei Crewmeister. Vorher stand
   „im Dienst / noch nicht da" an jeder Kachel, für jeden am Tresen
   lesbar. Aus dem Betrieb, 22.10.2026, auf die Frage, ob das weg soll:
   „ja".

   Dazu kam ein zweiter Grund, der beim Nachlesen auffiel: das Tablet
   ist ein ganz normales Mitarbeiter-Konto, und `zeiten` darf es nur für
   sich selbst lesen (firestore.rules). Die Kacheln zeigten in der
   Produktion deshalb vermutlich bei allen „noch nicht da". Nachweisen
   lässt sich das hier nicht; die Regel ist der Beleg.

   Dieselben drei Schlösser wie beim Stempeln: Gerät, Person, PIN — mit
   derselben Bremse. Ohne sie wäre das hier ein Weg, PINs durchzuprobieren,
   ohne je einen Stempel zu hinterlassen. */
exports.stempelStand = region.https.onCall(async (data, context) => {
  const { firma } = await anruferProfil(context);
  const { person, uid } = await terminalUndPinPruefen(firma, data);
  const jetzt = Date.now();
  const tag = berlinDatum(new Date(jetzt));
  const heute = await W(firma).collection('zeiten')
    .where('uid', '==', uid).where('tag', '==', tag).get();
  const st = tagesStand(heute.docs.map((d) => d.data() || {}), jetzt);
  return {
    ok: true, name: person.name || '',
    letzteArt: st.letzteArt, seit: st.seit, beginn: st.beginn, arbeitMs: st.arbeitMs,
    erlaubt: erlaubteSchritte(st.letzteArt), jetzt
  };
});

/* ══════════════════════════════════════════════════════════════════════
   STEMPEL KORRIGIEREN — MIT PROTOKOLL (P-09)

   Aus dem Betrieb, 24.9.2026:
     „füge hinzu das die leitung die zeiten ändern kann falls jemand sich
      nicht ausgestempelt hat oder so"

   `zeiten` bleibt fuer den Browser auf write:false, fuer JEDEN. Der Weg
   fuer eine Korrektur fuehrt hier durch, und er AENDERT NICHTS, was
   schon da ist:

     · zeitNachtragen legt einen NEUEN Stempel an (quelle 'korrektur'),
       mit Grund, wer ihn eingetragen hat und wann. Der typische Fall:
       der vergessene Feierabend.
     · zeitStornieren markiert einen vorhandenen Stempel als ungueltig
       (Feld `storno` mit wer/wann/Grund). Er bleibt stehen, mit allen
       seinen Feldern — die Auswertung rechnet nur nicht mehr mit ihm.

   Warum nicht einfach ueberschreiben: eine Arbeitszeitaufzeichnung, die
   der Arbeitgeber nachtraeglich unbemerkt aendern kann, ist als Nachweis
   nichts wert — auch dann, wenn nie jemand etwas geaendert hat. So
   bleibt jede Aenderung sichtbar: in „Meine Zeiten" sieht die Person
   selbst, was nachgetragen wurde, von wem und warum.

   Wer darf: der Chef ueberall im Betrieb, die Studioleitung in ihren
   Studios. Die EIGENEN Zeiten korrigiert eine Studioleitung nicht
   selbst, das macht die Geschaeftsfuehrung — sonst waere es genau die
   Aenderung ohne zweite Person, die der Beweiswert nicht vertraegt. */
const ZEIT_ARTEN = ['kommen', 'pause', 'zurueck', 'gehen'];
const KORREKTUR_TAGE_MAX = 62;

/* Ein Tag und eine Uhrzeit in Berliner Ortszeit als Zeitpunkt. Zweimal
   gerechnet, weil der Abstand zu UTC selbst vom Zeitpunkt abhaengt
   (Sommerzeit). */
function berlinZeitpunkt(tag, uhr) {
  const t = String(tag).split('-').map(Number);
  const u = String(uhr).split(':').map(Number);
  const wand = Date.UTC(t[0], t[1] - 1, t[2], u[0], u[1]);
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  function alsWand(ms) {
    const g = {};
    fmt.formatToParts(new Date(ms)).forEach((x) => { g[x.type] = x.value; });
    return Date.UTC(+g.year, +g.month - 1, +g.day, +g.hour, +g.minute);
  }
  let ts = wand - (alsWand(wand) - wand);
  ts = wand - (alsWand(ts) - ts);
  return ts;
}

/* Runde 215: NUR die Geschäftsführung. Aus dem Betrieb, 22.10.2026, auf
   die Frage, ob die Studioleitung fremde Stempel weiter direkt nachtragen
   darf: „nur führung". Bis Runde 210 durfte es die Leitung in ihren
   Studios (P-09). Der Name bleibt, damit die Aufrufer unverändert lesen;
   `studioKey` wird nicht mehr gebraucht. */
function leitungFuerStudio(profil, studioKey) { // eslint-disable-line no-unused-vars
  if (profil.role !== 'chef') {
    throw new functions.https.HttpsError('permission-denied',
      'Korrigieren darf nur die Geschäftsführung.');
  }
}

function korrekturGrund(data) {
  const grund = String((data && data.grund) || '').trim().slice(0, 200);
  if (grund.length < 5) {
    throw new functions.https.HttpsError('invalid-argument',
      'Bitte kurz den Grund angeben, z. B. „Ausstempeln vergessen, laut Schichtplan bis 18 Uhr".');
  }
  return grund;
}

/* ── Ist der Monat abgeschlossen? (Runde 208) ──
   Nach dem Monatsabschluss durch die Geschäftsführung ändert sich in
   diesem Monat nichts mehr — weder Nachtrag noch Storno noch Antrag. Das
   ist der Sinn des Abschlusses: die Zahl, die ans Lohnbüro ging, bleibt
   die Zahl. Wer doch etwas ändern muss, öffnet den Monat mit Grund. */
async function monatOffenPruefen(firma, monat) {
  const snap = await W(firma).collection('zeitAbschluesse').doc(String(monat)).get();
  if (snap.exists && (snap.data() || {}).abgeschlossen === true) {
    throw new functions.https.HttpsError('failed-precondition',
      'Der Monat ' + monat + ' ist abgeschlossen. Die Geschäftsführung kann ihn mit Grund wieder öffnen.');
  }
}

exports.zeitNachtragen = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  const personUid = String((data && data.uid) || '').trim();
  const tag = String((data && data.tag) || '').trim();
  const uhr = String((data && data.uhr) || '').trim();
  const art = String((data && data.art) || '').trim();
  const studioKey = String((data && data.studioKey) || '').trim();
  if (!personUid || !/^\d{4}-\d{2}-\d{2}$/.test(tag) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(uhr)) {
    throw new functions.https.HttpsError('invalid-argument', 'Tag oder Uhrzeit fehlt oder stimmt nicht.');
  }
  if (ZEIT_ARTEN.indexOf(art) < 0) {
    throw new functions.https.HttpsError('invalid-argument', 'Unbekannte Art des Stempels.');
  }
  if (!/^studio-\d+$/.test(studioKey)) {
    throw new functions.https.HttpsError('invalid-argument', 'Kein gültiges Studio angegeben.');
  }
  const grund = korrekturGrund(data);
  leitungFuerStudio(profil, studioKey);

  const pSnap = await db.collection('users').doc(personUid).get();
  const person = pSnap.exists ? (pSnap.data() || {}) : null;
  if (!person || (person.firma || 'koerperformen') !== (firma || 'koerperformen')) {
    throw new functions.https.HttpsError('not-found', 'Diese Person gibt es in diesem Betrieb nicht.');
  }
  if (personUid === uid && profil.role !== 'chef') {
    throw new functions.https.HttpsError('permission-denied',
      'Die eigenen Zeiten korrigiert die Geschäftsführung.');
  }

  const ts = berlinZeitpunkt(tag, uhr);
  const jetzt = Date.now();
  if (ts > jetzt) {
    throw new functions.https.HttpsError('invalid-argument',
      'Ein Stempel in der Zukunft lässt sich nicht nachtragen.');
  }
  await monatOffenPruefen(firma, tag.slice(0, 7));
  if (jetzt - ts > KORREKTUR_TAGE_MAX * 86400000) {
    throw new functions.https.HttpsError('invalid-argument',
      'Nachtragen geht bis ' + KORREKTUR_TAGE_MAX + ' Tage zurück.');
  }

  const ref = await W(firma).collection('zeiten').add({
    uid: personUid, name: person.name || '', studioKey,
    art, ts, tag, monat: tag.slice(0, 7),
    fremd: !(person.studioKeys || []).includes(studioKey),
    quelle: 'korrektur',
    grund, korrigiertVon: uid, korrigiertVonName: profil.name || '', korrigiertAm: jetzt
  });
  return { ok: true, id: ref.id, ts };
});

exports.zeitStornieren = region.https.onCall(async (data, context) => {
  const zid = String((data && data.id) || '').trim();
  if (!zid) throw new functions.https.HttpsError('invalid-argument', 'Kein Stempel angegeben.');
  const grund = korrekturGrund(data);
  const { uid, profil, firma } = await anruferProfil(context);
  const ref = W(firma).collection('zeiten').doc(zid);
  const snap = await ref.get();
  if (!snap.exists) throw new functions.https.HttpsError('not-found', 'Diesen Stempel gibt es nicht.');
  const z = snap.data() || {};
  leitungFuerStudio(profil, z.studioKey || '');
  if (z.uid === uid && profil.role !== 'chef') {
    throw new functions.https.HttpsError('permission-denied',
      'Die eigenen Zeiten korrigiert die Geschäftsführung.');
  }
  if (z.storno) {
    throw new functions.https.HttpsError('failed-precondition',
      'Dieser Stempel ist schon als ungültig markiert.');
  }
  await monatOffenPruefen(firma, String(z.tag || '').slice(0, 7));
  /* Nur dieses eine Feld kommt dazu. Zeitpunkt, Art, Gerät und Person
     bleiben, wie sie gestempelt wurden. */
  await ref.update({ storno: { von: uid, vonName: profil.name || '', am: Date.now(), grund } });
  return { ok: true };
});

/* ══════════════════════════════════════════════════════════════════════
   KORREKTURANTRAG (Runde 204)

   Aus dem Betrieb, 22.10.2026, auf die Frage, wer einen Antrag der
   Mitarbeiter bestätigt: „nur geschäftsführung".

   Wie bei Crewmeister trägt die Person selbst ein, was fehlt („Feierabend
   16:30 vergessen") — aber es wird NICHT sofort zu einem Stempel. Erst
   wenn die Geschäftsführung annimmt, legt der Server ihn an, und zwar wie
   zeitNachtragen: neuer Stempel mit quelle 'korrektur', Grund, wer, wann.
   Der Urbestand bleibt unberührt.

   `zeitAntraege` steht in firestore.rules auf write:false für alle, in
   beiden Welten. Lesen: die Person ihre eigenen, die Geschäftsführung
   alle des Betriebs.

   Zurück bis ANTRAG_TAGE_MAX Tage — wie Crewmeister (31). Weiter zurück
   ist ein Fall für ein Gespräch, nicht für ein Formular. */
const ANTRAG_TAGE_MAX = 31;
const ANTRAG_OFFEN_MAX = 20;
function antragUhrPruefen(data) {
  const tag = String((data && data.tag) || '').trim();
  const uhr = String((data && data.uhr) || '').trim();
  const art = String((data && data.art) || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tag) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(uhr)) {
    throw new functions.https.HttpsError('invalid-argument', 'Tag oder Uhrzeit fehlt oder stimmt nicht.');
  }
  if (ZEIT_ARTEN.indexOf(art) < 0) {
    throw new functions.https.HttpsError('invalid-argument', 'Unbekannte Art des Stempels.');
  }
  const ts = berlinZeitpunkt(tag, uhr);
  const jetzt = Date.now();
  if (ts > jetzt) {
    throw new functions.https.HttpsError('invalid-argument', 'Ein Stempel in der Zukunft lässt sich nicht beantragen.');
  }
  if (jetzt - ts > ANTRAG_TAGE_MAX * 86400000) {
    throw new functions.https.HttpsError('invalid-argument',
      'Beantragen geht bis ' + ANTRAG_TAGE_MAX + ' Tage zurück. Für Älteres bitte die Geschäftsführung ansprechen.');
  }
  return { tag, uhr, art, ts };
}

exports.zeitAntragStellen = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  if (profil.aktiv === false) {
    throw new functions.https.HttpsError('permission-denied', 'Dieser Zugang ist gesperrt.');
  }
  const { tag, uhr, art, ts } = antragUhrPruefen(data);
  const grund = korrekturGrund(data);
  await monatOffenPruefen(firma, tag.slice(0, 7));
  const eigene = profil.studioKeys || [];
  let studioKey = String((data && data.studioKey) || '').trim();
  /* Das Studio: angegeben und eines der eigenen — sonst das erste
     eigene. Ein Antrag für ein fremdes Studio wäre ein Weg, Stempel
     dorthin zu schreiben, wo man nicht arbeitet. */
  if (!studioKey || eigene.indexOf(studioKey) < 0) studioKey = eigene[0] || '';
  if (!/^studio-\d+$/.test(studioKey)) {
    throw new functions.https.HttpsError('failed-precondition', 'Dir ist kein Studio zugeordnet.');
  }
  const offen = await W(firma).collection('zeitAntraege')
    .where('uid', '==', uid).where('status', '==', 'offen').get();
  if (offen.size >= ANTRAG_OFFEN_MAX) {
    throw new functions.https.HttpsError('resource-exhausted',
      'Es sind schon ' + ANTRAG_OFFEN_MAX + ' Anträge offen. Bitte warten, bis die Geschäftsführung sie bearbeitet hat.');
  }
  const doppelt = offen.docs.find((d) => {
    const a = d.data() || {};
    return a.tag === tag && a.art === art && a.uhr === uhr;
  });
  if (doppelt) return { ok: true, id: doppelt.id, schonDa: true };
  const ref = await W(firma).collection('zeitAntraege').add({
    uid, name: profil.name || '', studioKey,
    tag, monat: tag.slice(0, 7), art, uhr, ts, grund,
    status: 'offen', erstellt: Date.now()
  });
  return { ok: true, id: ref.id };
});

/* Zurückziehen: nur die Person selbst, nur solange offen. Der Antrag
   bleibt mit Status stehen — wie beim Stempel geht nichts still weg. */
exports.zeitAntragZurueckziehen = region.https.onCall(async (data, context) => {
  const { uid, firma } = await anruferProfil(context);
  const id = String((data && data.id) || '').trim();
  if (!id) throw new functions.https.HttpsError('invalid-argument', 'Kein Antrag angegeben.');
  const ref = W(firma).collection('zeitAntraege').doc(id);
  const snap = await ref.get();
  if (!snap.exists || (snap.data() || {}).uid !== uid) {
    throw new functions.https.HttpsError('not-found', 'Diesen Antrag gibt es nicht.');
  }
  if ((snap.data() || {}).status !== 'offen') {
    throw new functions.https.HttpsError('failed-precondition', 'Dieser Antrag ist schon entschieden.');
  }
  await ref.update({ status: 'zurueckgezogen', entschiedenAm: Date.now() });
  return { ok: true };
});

/* Entscheiden: NUR die Geschäftsführung (role 'chef'). Angenommen →
   ein neuer Stempel wie bei zeitNachtragen; abgelehnt → mit Antwort. In
   einer Transaktion, damit ein doppelter Klick nicht zwei Stempel macht. */
exports.zeitAntragEntscheiden = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  if (profil.role !== 'chef') {
    throw new functions.https.HttpsError('permission-denied',
      'Korrekturanträge entscheidet die Geschäftsführung.');
  }
  const id = String((data && data.id) || '').trim();
  if (!id) throw new functions.https.HttpsError('invalid-argument', 'Kein Antrag angegeben.');
  const annehmen = data && data.annehmen === true;
  const antwort = String((data && data.antwort) || '').trim().slice(0, 200);
  if (!annehmen && antwort.length < 5) {
    throw new functions.https.HttpsError('invalid-argument',
      'Bitte kurz sagen, warum der Antrag abgelehnt wird.');
  }
  const ref = W(firma).collection('zeitAntraege').doc(id);
  const zeitRef = W(firma).collection('zeiten').doc();
  const jetzt = Date.now();
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new functions.https.HttpsError('not-found', 'Diesen Antrag gibt es nicht.');
    const a = snap.data() || {};
    /* Angenommen würde ein Stempel in einem abgeschlossenen Monat
       entstehen; abgelehnt ändert an den Stunden nichts und geht. */
    if (annehmen) {
      const ab = await tx.get(W(firma).collection('zeitAbschluesse').doc(String(a.tag || '').slice(0, 7)));
      if (ab.exists && (ab.data() || {}).abgeschlossen === true) {
        throw new functions.https.HttpsError('failed-precondition',
          'Der Monat ' + String(a.tag || '').slice(0, 7) + ' ist abgeschlossen. Erst wieder öffnen, dann annehmen.');
      }
    }
    if (a.status !== 'offen') {
      throw new functions.https.HttpsError('failed-precondition', 'Dieser Antrag ist schon entschieden.');
    }
    if (a.uid === uid) {
      /* Auch die Geschäftsführung bestätigt den eigenen Antrag nicht
         selbst — das wäre genau die Änderung ohne zweite Person. Sie
         trägt ihre eigenen Zeiten wie bisher über „Nachtragen" ein. */
      throw new functions.https.HttpsError('permission-denied',
        'Den eigenen Antrag entscheidet jemand anderes aus der Geschäftsführung.');
    }
    const entscheid = { entschiedenVon: uid, entschiedenVonName: profil.name || '', entschiedenAm: jetzt };
    if (!annehmen) {
      tx.update(ref, Object.assign({ status: 'abgelehnt', antwort }, entscheid));
      return { ok: true, status: 'abgelehnt' };
    }
    const pSnap = await tx.get(db.collection('users').doc(a.uid));
    const person = pSnap.exists ? (pSnap.data() || {}) : {};
    tx.set(zeitRef, {
      uid: a.uid, name: a.name || person.name || '', studioKey: a.studioKey,
      art: a.art, ts: a.ts, tag: a.tag, monat: a.tag.slice(0, 7),
      fremd: !(person.studioKeys || []).includes(a.studioKey),
      quelle: 'korrektur', antragId: id,
      grund: 'Antrag: ' + (a.grund || ''),
      korrigiertVon: uid, korrigiertVonName: profil.name || '', korrigiertAm: jetzt
    });
    tx.update(ref, Object.assign({ status: 'angenommen', zeitId: zeitRef.id }, antwort ? { antwort } : {}, entscheid));
    return { ok: true, status: 'angenommen', zeitId: zeitRef.id };
  });
});

/* ══════════════════════════════════════════════════════════════════════
   MONATSABSCHLUSS (Runde 208)

   Aus dem Betrieb, 22.10.2026, auf die Frage nach Export und Abschluss:
   „mach beides". Die Geschäftsführung schliesst einen VERGANGENEN Monat
   ab. Gespeichert wird die Übersicht, wie sie in dem Moment dastand —
   je Person Ist, Soll, Gutschrift, Saldo, Übertrag, Konto. Der nächste
   Monat liest daraus seinen Übertrag.

   Die Zahlen rechnet die App (dieselbe Rechnung, die sie anzeigt:
   Pausenregel, Soll aus den Vertragsstunden). Der Server prüft Form und
   Grenzen und dass der Monat vorbei ist; er rechnet nicht ein zweites
   Mal nach. Das ist eine bewusste Grenze: die Zahl, die die
   Geschäftsführung gesehen und bestätigt hat, ist die, die stehen bleibt.

   `zeitAbschluesse` in firestore.rules: lesen nur die Geschäftsführung,
   schreiben niemand (nur diese Funktionen). */
const ABSCHLUSS_ZEILEN_MAX = 500;
function abschlussZahl(x) {
  const n = Math.round(Number(x));
  if (!Number.isFinite(n) || Math.abs(n) > 100000 * 60) {
    throw new functions.https.HttpsError('invalid-argument', 'Eine Zahl im Abschluss stimmt nicht.');
  }
  return n;
}
function abschlussZeilenPruefen(zeilen) {
  if (!Array.isArray(zeilen) || !zeilen.length || zeilen.length > ABSCHLUSS_ZEILEN_MAX) {
    throw new functions.https.HttpsError('invalid-argument', 'Der Abschluss enthält keine Personen.');
  }
  return zeilen.map((z) => ({
    uid: String((z && z.uid) || '').slice(0, 128),
    name: String((z && z.name) || '').slice(0, 120),
    /* Alles in Minuten, ganze Zahlen. */
    ist: abschlussZahl(z.ist), soll: abschlussZahl(z.soll), gutschrift: abschlussZahl(z.gutschrift),
    saldo: abschlussZahl(z.saldo), uebertrag: abschlussZahl(z.uebertrag), konto: abschlussZahl(z.konto),
    tage: abschlussZahl(z.tage), offen: abschlussZahl(z.offen)
  })).filter((z) => z.uid);
}

exports.monatAbschliessen = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  if (profil.role !== 'chef') {
    throw new functions.https.HttpsError('permission-denied', 'Den Monat schliesst die Geschäftsführung ab.');
  }
  const monat = String((data && data.monat) || '').trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monat)) {
    throw new functions.https.HttpsError('invalid-argument', 'Kein gültiger Monat.');
  }
  if (monat >= berlinDatum(new Date()).slice(0, 7)) {
    throw new functions.https.HttpsError('failed-precondition',
      'Abschliessen geht erst, wenn der Monat vorbei ist.');
  }
  const zeilen = abschlussZeilenPruefen(data && data.zeilen);
  const ref = W(firma).collection('zeitAbschluesse').doc(monat);
  const jetzt = Date.now();
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const alt = snap.exists ? (snap.data() || {}) : null;
    if (alt && alt.abgeschlossen === true) {
      throw new functions.https.HttpsError('failed-precondition', 'Dieser Monat ist schon abgeschlossen.');
    }
    const verlauf = ((alt && alt.verlauf) || []).slice(-20);
    verlauf.push({ art: 'abgeschlossen', von: uid, vonName: profil.name || '', am: jetzt });
    tx.set(ref, { monat, abgeschlossen: true, zeilen, von: uid, vonName: profil.name || '', am: jetzt, verlauf });
    return { ok: true, monat, personen: zeilen.length };
  });
});

exports.monatOeffnen = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  if (profil.role !== 'chef') {
    throw new functions.https.HttpsError('permission-denied', 'Den Monat öffnet die Geschäftsführung.');
  }
  const monat = String((data && data.monat) || '').trim();
  const grund = korrekturGrund(data);
  const ref = W(firma).collection('zeitAbschluesse').doc(monat);
  const snap = await ref.get();
  if (!snap.exists || (snap.data() || {}).abgeschlossen !== true) {
    throw new functions.https.HttpsError('failed-precondition', 'Dieser Monat ist nicht abgeschlossen.');
  }
  const alt = snap.data() || {};
  const verlauf = (alt.verlauf || []).slice(-20);
  verlauf.push({ art: 'geoeffnet', von: uid, vonName: profil.name || '', am: Date.now(), grund });
  /* Die alten Zahlen bleiben stehen — wer wieder abschliesst, ersetzt sie;
     bis dahin sieht man, was zuletzt galt. */
  await ref.update({ abgeschlossen: false, verlauf });
  return { ok: true };
});

/* ══════════════════════════════════════════════════════════════════════
   MEIN KONTO (Runde 222)

   Aus dem Betrieb, 23.10.2026: „mitarbeiter können sich nur einstempeln
   und ihre eigenen stunden sehen ob plus oder minus und halt alles was
   sie sonst bräuchten".

   Was die Person dafür braucht, liegt an drei Stellen, die sie selbst
   NICHT lesen darf — und das bleibt so:
     · zeitAbschluesse   alle Konten eines Monats nebeneinander
     · lohnEinstellungen Soll je Wochentag und Urlaubsanspruch aller
     · planerTeam        die Vertragsstunden aller
   Diese Funktion liest sie mit Serverrechten und gibt NUR die eigene
   Zeile heraus. Eine neue Sammlung, die man in beiden Regel-Welten
   nachziehen müsste, gibt es dafür nicht — und auch keine Kopie, die
   neben dem Original veralten kann.

   Den laufenden Monat rechnet die App selbst (eigene Stempel, eigene
   Abwesenheiten, Feiertage) mit derselben Rechnung wie die
   Geschäftsführung; er heisst dort „vorläufig", bis abgeschlossen ist.
   ══════════════════════════════════════════════════════════════════════ */
const KONTO_MONATE_MAX = 12;
function monateVor(monat, n) {
  const j = Number(monat.slice(0, 4)), m = Number(monat.slice(5, 7));
  const liste = [];
  for (let i = 1; i <= n; i++) {
    const d = new Date(Date.UTC(j, m - 1 - i, 1));
    liste.push(d.toISOString().slice(0, 7));
  }
  return liste;
}
/* Aus einem gespeicherten Abschluss die eine Zeile — nur Zahlen, kein
   Name eines anderen. Ein offener (wieder geöffneter) Monat zählt
   nicht: seine Zahlen gelten gerade nicht. */
function eigeneAbschlussZeile(abschluss, uid) {
  if (!abschluss || abschluss.abgeschlossen !== true) return null;
  const z = (abschluss.zeilen || []).find((x) => x && x.uid === uid);
  if (!z) return null;
  const zahl = (x) => (Number.isFinite(Number(x)) ? Math.round(Number(x)) : 0);
  return { monat: String(abschluss.monat || ''), ist: zahl(z.ist), soll: zahl(z.soll),
    gutschrift: zahl(z.gutschrift), saldo: zahl(z.saldo), uebertrag: zahl(z.uebertrag),
    konto: zahl(z.konto), am: zahl(abschluss.am) };
}
/* Soll je Wochentag (1 = Montag … 7 = Sonntag, Minuten) und der
   Urlaubsanspruch im Jahr (Tage, Schlüssel u). */
function eigeneRegel(regel) {
  if (!regel || typeof regel !== 'object') return { tage: null, urlaubJahr: null };
  const tage = {};
  let hat = false;
  for (let k = 1; k <= 7; k++) {
    const v = Math.round(Number(regel[k]) || 0);
    tage[k] = v > 0 && v <= 14 * 60 ? v : 0;
    if (tage[k] > 0) hat = true;
  }
  const u = Number(regel.u);
  return { tage: hat ? tage : null, urlaubJahr: Number.isFinite(u) && u > 0 && u <= 60 ? Math.round(u * 2) / 2 : null };
}

exports.meinKonto = region.https.onCall(async (data, context) => {
  const { uid, firma } = await anruferProfil(context);
  const monat = berlinDatum(new Date()).slice(0, 7);
  const refs = monateVor(monat, KONTO_MONATE_MAX)
    .map((m) => W(firma).collection('zeitAbschluesse').doc(m));
  const [abschluesse, regelnSnap, teamSnap] = await Promise.all([
    db.getAll(...refs),
    W(firma).collection('lohnEinstellungen').doc('zeitregeln').get(),
    W(firma).collection('planerTeam').where('uid', '==', uid).get()
  ]);
  const monate = abschluesse
    .map((s) => (s.exists ? eigeneAbschlussZeile(Object.assign({ monat: s.id }, s.data() || {}), uid) : null))
    .filter(Boolean)
    .sort((a, b) => (a.monat < b.monat ? -1 : 1));
  const regeln = (regelnSnap.exists && (regelnSnap.data() || {}).regeln) || {};
  const regel = eigeneRegel(regeln[uid]);
  /* Steht jemand in mehreren Studios im Planer, gilt der Eintrag mit
     Vertragsstunden — wie in kontoRechnen(), wo der letzte gewinnt. */
  let vertrag = { wocheStd: 0, maxMonatStd: 0, maxTageWoche: 0 };
  teamSnap.docs.forEach((d) => {
    const p = d.data() || {};
    if (Number(p.wocheStd) > 0 || Number(p.maxMonatStd) > 0) {
      vertrag = { wocheStd: Number(p.wocheStd) || 0, maxMonatStd: Number(p.maxMonatStd) || 0,
        maxTageWoche: Number(p.maxTageWoche) || 0 };
    }
  });
  return { ok: true, monat, monate, regel: regel.tage, urlaubJahr: regel.urlaubJahr, vertrag };
});

/* ══════════════════════════════════════════════════════════════════════
   DATENSCHUTZVORFALL MELDEN (P-02, Runde 113)

   Aus dem Betrieb, 25.9.2026:
     „es soll einen knopf geben der mir nach ausfüllung sofort eine mail
      schickt mit einer bestimmten betonung von wichtigkeit"

   Jeder mit freigegebenem Zugang darf melden — eine Datenpanne bemerkt
   oft nicht die Geschäftsführung, sondern wer am Empfang sitzt.

   ── WAS PASSIERT ────────────────────────────────────────────────────
   1. Die Meldung wird ZUERST gespeichert (Sammlung `vorfaelle`, lesbar
      nur für den Betreiber). Scheitert danach die Mail, ist sie nicht
      verloren — und die Antwort sagt ehrlich, dass keine Mail ging.
   2. Dann die Mail an VORFALL_AN (Standard: die Adresse aus
      docs/av/VORFALL.md), mit `priority: 'high'`. Nodemailer setzt
      daraus X-Priority: 1, X-MSMail-Priority: High und Importance: High
      — die drei Kopfzeilen, an denen Outlook, Apple Mail und Gmail die
      Wichtigkeit erkennen. Dazu steht es im Betreff, denn nicht jedes
      Programm zeigt die Kopfzeilen an.
   3. In der Mail steht die eigene Frist aus dem AV-Vertrag (48 Stunden,
      § 8 Abs. 4) als Uhrzeit, nicht als Rechenaufgabe.

   ── GRENZE ──────────────────────────────────────────────────────────
   Höchstens fünf Meldungen je Person und 24 Stunden. Ein Knopf, der
   sofort eine Mail mit höchster Wichtigkeit auslöst, darf keine
   Mailschleuder sein.
   ══════════════════════════════════════════════════════════════════ */
const VORFALL_AN_STANDARD = 'S.gedik@kformen.com';
const VORFALL_FRIST_STUNDEN = 48;
const VORFALL_TAGESGRENZE = 5;
const VORFALL_LAEUFT = { ja: 'Ja, es läuft noch', nein: 'Nein, ist vorbei', unklar: 'Weiss ich nicht' };

/* Seit Runde 126 „Problem melden": die Art sagt, ob es ein
   Datenschutzvorfall ist (Frist läuft) oder ein anderes Problem. Aus dem
   Trockenlauf, 27.9.2026: „weil ich ja eigentlich bei jedem Problem
   helfen muss". Alte App-Fassungen schicken keine Art — sie meinten
   immer den Datenschutz, also gilt das als Vorgabe. */
function vorfallText(v, firmaName, fristBis) {
  const kopf = v.art === 'problem'
    ? ['PROBLEM GEMELDET', '', 'Kein Datenschutzvorfall laut Meldung — keine Meldefrist.',
       'Stellt sich doch einer heraus: docs/av/VORFALL.md, die Uhr läuft dann ab Kenntnis.', '']
    : ['DATENSCHUTZVORFALL GEMELDET — BITTE SOFORT ANSEHEN', '',
       'Eigene Frist laut AV-Vertrag (§ 8 Abs. 4): Kunden benachrichtigen bis spätestens',
       '  ' + fristBis + ' (48 Stunden ab jetzt).',
       'Ablauf: docs/av/VORFALL.md, Schritt 1–6.', ''];
  return kopf.concat([
    'Firma:        ' + firmaName + ' (' + (v.firma || '–') + ')',
    'Gemeldet von: ' + (v.name || '–') + ' · ' + (v.rolle || '–') + ' · ' + (v.email || 'keine Adresse'),
    'Rückruf:      ' + (v.rueckruf || '–'),
    'Bemerkt:      ' + (v.wann || '–'),
    'Läuft noch:   ' + (VORFALL_LAEUFT[v.laeuft] || v.laeuft),
    '',
    'WAS IST PASSIERT',
    v.was,
    '',
    'WER ODER WAS IST BETROFFEN',
    v.betroffen || '(nicht angegeben)',
    '',
    'Kennung der Meldung: ' + v.id
  ]).join('\n');
}

exports.vorfallMelden = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  const text = (k, max) => String((data && data[k]) || '').trim().slice(0, max);
  const was = text('was', 4000);
  if (was.length < 10) {
    throw new functions.https.HttpsError('invalid-argument',
      'Bitte beschreib in einem Satz, was passiert ist.');
  }
  const laeuft = Object.prototype.hasOwnProperty.call(VORFALL_LAEUFT, data && data.laeuft) ? data.laeuft : 'unklar';
  const art = data && data.art === 'problem' ? 'problem' : 'datenschutz';

  const seit = Date.now() - 86400000;
  const bisher = await db.collection('vorfaelle').where('uid', '==', uid).get();
  if (bisher.docs.filter((d) => (d.get('ts') || 0) > seit).length >= VORFALL_TAGESGRENZE) {
    throw new functions.https.HttpsError('resource-exhausted',
      'Du hast heute schon ' + VORFALL_TAGESGRENZE + ' Meldungen geschickt. ' +
      'Ist es dringend, schreib direkt an ' + (process.env.VORFALL_AN || VORFALL_AN_STANDARD) + '.');
  }

  const ts = Date.now();
  const eintrag = {
    uid, name: profil.name || '', email: profil.email || '', rolle: profil.role || '',
    firma: firma || null, art, was, laeuft,
    wann: text('wann', 60), betroffen: text('betroffen', 2000), rueckruf: text('rueckruf', 200),
    ts, mail: 'offen'
  };
  const ref = await db.collection('vorfaelle').add(eintrag);

  let firmaName = firma || '–';
  if (firma) {
    const f = await db.collection('firmen').doc(firma).get();
    if (f.exists && f.get('name')) firmaName = f.get('name');
  }
  const fristBis = new Date(ts + VORFALL_FRIST_STUNDEN * 3600000).toLocaleString('de-DE',
    { timeZone: 'Europe/Berlin', weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

  const mailer = getMailer();
  let mail = false;
  if (mailer) {
    try {
      await mailer.sendMail({
        from: process.env.MAIL_FROM || process.env.SMTP_USER,
        to: process.env.VORFALL_AN || VORFALL_AN_STANDARD,
        replyTo: eintrag.email || undefined,
        priority: 'high',
        subject: art === 'problem'
          ? '‼ Problem gemeldet – ' + firmaName
          : '‼ DRINGEND: Datenschutzvorfall gemeldet – ' + firmaName + ' – Frist bis ' + fristBis,
        text: vorfallText(Object.assign({ id: ref.id }, eintrag), firmaName, fristBis)
      });
      mail = true;
    } catch (e) {
      console.error('Vorfall-Mail gescheitert:', ref.id, e && e.message);
    }
  }
  await ref.update({ mail: mail ? 'gesendet' : (mailer ? 'fehlgeschlagen' : 'nicht eingerichtet') });
  return { ok: true, id: ref.id, mail, art, fristBis: art === 'datenschutz' ? fristBis : null };
});

/* ══════════════════════════════════════════════════════════════════════
   AUSKUNFT NACH ART. 15 DSGVO (P-10, Runde 114)

   Aus dem Betrieb, 25.9.2026, auf die Empfehlung „alles, was die Person
   selbst geschrieben hat oder was über sie gespeichert ist, und ein
   Knopf für den Chef, der daraus eine Datei macht": „Ja genau so".

   ── WER DARF ────────────────────────────────────────────────────────
   · die Person selbst (Ich → Daten)          → VOLLE Auskunft
   · die Geschäftsführung ihrer Firma         → Auskunft OHNE zwei Teile:
       - die Inhalte ihrer Direktnachrichten (nur die Zahl),
       - ihren persönlichen Bereich (privat/<uid>: eigene Termine,
         Notizen, Ziele …).
     Beides sieht der Chef in der App auch sonst nicht. Eine Auskunft,
     die ihm mehr zeigt als die App, wäre selbst eine Datenpanne. Der
     Hinweis dazu steht IN der Datei: die volle Fassung holt die Person
     selbst ab.

   ── WAS HINEINKOMMT ─────────────────────────────────────────────────
   Jedes Dokument der Firma, in dem die Person in einem der Felder aus
   AUSKUNFT_FELDER steht (uid, createdByUid, doneByUid …). Bewusst als
   Durchsuchen aller Sammlungen statt einer Liste einzelner Abfragen:
   eine neue Sammlung, die jemand vergisst einzutragen, wäre sonst still
   nicht dabei — und eine Auskunft, der etwas fehlt, ist falsch, nicht
   nur unvollständig.

   ── WAS NIE HINEINKOMMT ─────────────────────────────────────────────
   Felder mit hash, geheim, secret, pin, token im Namen (dieselbe Regel
   wie beim nächtlichen Export, tests/test-sicherung-inhalt.js), dazu
   zeitPins, terminalCodes und pushTokens ganz.
   ══════════════════════════════════════════════════════════════════ */
const AUSKUNFT_FELDER = ['uid', 'createdByUid', 'doneByUid', 'uploadedByUid', 'erfasstVonUid',
  'byUid', 'decidedByUid', 'deletedByUid', 'assignedTo', 'tauschVon', 'personUid',
  'korrigiertVon', 'createdBy', 'lastSender', 'vonUid', 'anUid'];
const AUSKUNFT_NIE = ['zeitPins', 'terminalCodes', 'pushTokens', 'vorfaelle', 'trash', 'versions', 'fehler', 'statistik'];
const AUSKUNFT_FELD_WEG = /hash|geheim|secret|pin|token/i;

function auskunftSauber(wert) {
  if (Array.isArray(wert)) return wert.map(auskunftSauber);
  if (wert && typeof wert === 'object') {
    if (typeof wert.toDate === 'function') return wert.toDate().toISOString();
    const aus = {};
    Object.keys(wert).forEach((k) => {
      if (AUSKUNFT_FELD_WEG.test(k)) return;
      aus[k] = auskunftSauber(wert[k]);
    });
    return aus;
  }
  /* Eingebettete Dateien (data:…) sind oft hunderte Kilobyte. In die
     Auskunft kommt, DASS es sie gibt, nicht der Inhalt. */
  if (typeof wert === 'string' && /^data:[^;]+;base64,/.test(wert) && wert.length > 2000) {
    return '[eingebettete Datei, ' + Math.round(wert.length * 0.75 / 1024) + ' KB]';
  }
  return wert;
}
function betrifft(d, uid) {
  if (!d) return false;
  if (AUSKUNFT_FELDER.some((f) => d[f] === uid)) return true;
  return ['participants', 'teilnehmer', 'mentions'].some((f) => Array.isArray(d[f]) && d[f].indexOf(uid) >= 0);
}

/* Geht alle Sammlungen der Firma durch und sammelt, was die Person
   betrifft. Eine Ebene tiefer nur dort, wo es Untersammlungen gibt
   (studios/<sk>/…, channels/<k>/messages) — eine Nachricht hat keine
   Kinder, und jede einzeln danach zu fragen, kostete bei tausend
   Nachrichten tausend Aufrufe. */
const AUSKUNFT_MIT_KINDERN = ['studios', 'channels'];
async function auskunftSammeln(wurzel, uid, voll, bereiche, flach) {
  const dazu = (name, d) => { (bereiche[name] = bereiche[name] || []).push(auskunftSauber(d)); };
  for (const s of await wurzel.listCollections()) {
    if (AUSKUNFT_NIE.indexOf(s.id) >= 0 || s.id === 'privat') continue;
    if (flach && ['users', 'firmen', 'firmenArchiv', 'beitritt'].indexOf(s.id) >= 0) continue;
    if (s.id === 'dms') {
      const q = await s.where('participants', 'array-contains', uid).get();
      for (const dm of q.docs) {
        const msgs = await dm.ref.collection('messages').get();
        const d = dm.data() || {};
        dazu('dms', voll
          ? { unterhaltung: dm.id, mit: d.names || {}, nachrichten: msgs.docs.map((m) => Object.assign({ id: m.id }, m.data())) }
          : { unterhaltung: dm.id, eigeneNachrichten: msgs.docs.filter((m) => m.get('uid') === uid).length,
              alleNachrichten: msgs.size, hinweis: 'Inhalte nur in der Auskunft, die die Person selbst abruft.' });
      }
      continue;
    }
    const q = await s.get();
    q.docs.forEach((x) => { if (betrifft(x.data(), uid)) dazu(s.id, Object.assign({ id: x.id }, x.data())); });
    if (AUSKUNFT_MIT_KINDERN.indexOf(s.id) < 0) continue;
    for (const eltern of await s.listDocuments()) {
      for (const kind of await eltern.listCollections()) {
        const k = await kind.get();
        k.docs.forEach((x) => {
          if (betrifft(x.data(), uid)) dazu(s.id + '/' + kind.id, Object.assign({ id: x.id, [s.id === 'studios' ? 'studio' : 'kanal']: eltern.id }, x.data()));
        });
      }
    }
  }
}

exports.auskunftErstellen = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  const personUid = String((data && data.uid) || uid).trim();
  const selbst = personUid === uid;
  if (!selbst && profil.role !== 'chef') {
    throw new functions.https.HttpsError('permission-denied',
      'Die Auskunft für eine andere Person erstellt nur die Geschäftsführung.');
  }
  const pSnap = await db.collection('users').doc(personUid).get();
  const person = pSnap.exists ? (pSnap.data() || {}) : null;
  if (!person || (person.firma || null) !== (firma || null)) {
    throw new functions.https.HttpsError('not-found', 'Diese Person gibt es in diesem Betrieb nicht.');
  }

  const wurzel = W(firma);
  const bereiche = {};
  await auskunftSammeln(wurzel, personUid, selbst, bereiche, !firma);
  if (selbst) {
    const privat = wurzel.collection('privat').doc(personUid);
    const pd = await privat.get();
    if (pd.exists) bereiche['privat'] = [auskunftSauber(pd.data())];
    for (const s of await privat.listCollections()) {
      const q = await s.get();
      bereiche['privat/' + s.id] = q.docs.map((x) => auskunftSauber(Object.assign({ id: x.id }, x.data())));
    }
  }
  const zahl = Object.keys(bereiche).reduce((n, k) => n + bereiche[k].length, 0);
  return {
    erstellt: new Date().toISOString(),
    erstelltVon: selbst ? 'die Person selbst' : 'Geschäftsführung (' + (profil.name || uid) + ')',
    fassung: selbst ? 'voll' : 'ohne Direktnachrichten-Inhalte und persönlichen Bereich',
    firma: firma || null,
    person: auskunftSauber(Object.assign({ uid: personUid }, person)),
    eintraege: zahl,
    bereiche
  };
});

/* ══════════════════════════════════════════════════════════════════════
   SCHULUNG — DER TEILNAHME-CODE

   Aus dem Betrieb, 22.9.2026:
     „Der Code soll am Anfang eines Webinars eingegeben werden vom
      Mitarbeiter, der erstellte Code soll vorher von der Leitung einem
      Namen zugewiesen werden, dann braucht der Mitarbeiter keinen
      eigenen Account, aber man kann tracken wer es war."

   ── WARUM DAS EIN EIGENER WEG IST UND NICHT EINFACH DAS KONTO ──────
   Eine Schulung laeuft auf dem Tablet im Studio, und dort ist ein
   Studio-Konto angemeldet — nicht die Person, die davor sitzt. Genau
   deshalb der Code: er sagt, WER es wirklich war, ohne dass jemand ein
   eigenes Konto braucht. Neue Leute koennen die Einarbeitung machen,
   bevor sie ueberhaupt einen Zugang haben.

   Mitgeschrieben wird trotzdem, WORAUF es lief: Geraetekonto, Studio
   und Uhrzeit. Das ist der zweite Teil derselben Frage aus dem Betrieb
   („dann muss man aber die Uhrzeit tracken und den Ort bzw. der Studio
   Account welcher genutzt wurde").

   ── DER CODE BLEIBT LESBAR — FUER DIE LEITUNG ──────────────────────
   Bis zum 22.9.2026 lag er gehasht und war nach dem Anlegen fuer
   niemanden mehr zu sehen, auch fuer die Leitung nicht. Aus dem
   Betrieb kam dazu:

     „ich wuerde mir wuenschen … das die codes nicht weg sind und sie
      keiner sehen kann sondern sie bei der verwaltung gespeichert
      werden, sodass man ihn immer wieder neu erstellen und ansehen und
      weiterleiten kann."

   Der Einwand trifft die Praxis: ein Code, den man nur einmal sieht,
   ist ein Zettel, der verlorengeht — und dann steht die Leitung da und
   muss fuer jeden Handgriff einen neuen erzeugen.

   WAS DAS KOSTET, und das ist keine Kleinigkeit: wer den Code lesen
   kann, KANN die Schulung im Namen dieser Person machen. Die Aussage
   des Nachweises verschiebt sich damit von „es war sicher sie" zu
   „es war sie, und die Leitung steht dafuer gerade". Fuer eine interne
   Unterweisung ist das die richtige Hoehe — wer die Auswertung
   besitzt, hat keinen Grund, sich selbst zu betruegen.

   WAS ES NICHT KOSTET: ein KOLLEGE kommt weiterhin nicht heran.
   `schulungTeilnehmer` darf nur die Leitung lesen — und die Person
   selbst ihren eigenen Datensatz. Und in die naechtliche Sicherung
   geht der Code nicht; sie traegt nur die Durchlaeufe.

   ── WARUM DER CODE EINEN OFFENEN VORDERTEIL HAT ────────────────────
   `M4K7-RPQ2-XT9B`. Die ersten vier Zeichen sind die Kennung des
   Teilnehmers und stehen im Klartext in der Datenbank; die acht
   dahinter sind das Geheimnis.

   Das ist kein Nachlassen, sondern Rechnen: scrypt braucht rund 50 ms.
   Ohne Vorderteil muesste die Funktion bei 39 Teilnehmern 39-mal
   hashen — zwei Sekunden, bei jedem Start. Mit Vorderteil ist es ein
   Zugriff und ein Hash. Die acht geheimen Zeichen aus einem Alphabet
   von 32 sind rund 10^12 Moeglichkeiten; die Bremse unten macht den
   Rest.
   ══════════════════════════════════════════════════════════════════ */

/* Ohne I, O, 0 und 1: diese vier werden auf einem Zettel und am Telefon
   zuverlaessig verwechselt, und ein Code, den man falsch abliest, ist
   ein Anruf bei der Leitung. */
const SCHULUNG_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SCHULUNG_KENNUNG_LAENGE = 4;
const SCHULUNG_GEHEIM_LAENGE = 8;
/* Die Bremse. Zehn Fehlversuche je Geraet und Stunde: wer den Code
   abgetippt und sich vertan hat, merkt nichts davon; wer probiert,
   kommt in einer Stunde auf zehn von 10^12. */
const SCHULUNG_VERSUCHE_MAX = 10;
const SCHULUNG_VERSUCHE_FENSTER_MS = 60 * 60 * 1000;

function schulungZeichen(n) {
  const b = require('crypto').randomBytes(n);
  let raus = '';
  for (let i = 0; i < n; i++) raus += SCHULUNG_ALPHABET[b[i] % SCHULUNG_ALPHABET.length];
  return raus;
}
/* Kleinbuchstaben, Leerzeichen und Bindestriche verzeihen: abgetippt
   wird das von einem Zettel, oft mit nassen Haenden. */
function schulungCodeNormal(roh) {
  return String(roh || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/* Chef ODER Studioleitung. Die Schulung ist Betriebsorganisation, nicht
   Geld und nicht Betriebswissen — dafuer waere `requireChef` zu eng:
   eingearbeitet wird im Studio, nicht in der Zentrale. */
async function requireLeitung(context) {
  requireAuth(context);
  const snap = await db.collection('users').doc(context.auth.uid).get();
  const p = snap.exists ? (snap.data() || {}) : {};
  if (p.aktiv === false) {
    throw new functions.https.HttpsError('permission-denied',
      'Dieser Zugang ist noch nicht freigegeben.');
  }
  if (p.role !== 'chef' && p.role !== 'leiter') {
    throw new functions.https.HttpsError('permission-denied',
      'Das darf nur die Leitung.');
  }
  return { uid: context.auth.uid, profil: p, firma: p.firma || null };
}

/* Einen Code erzeugen und ablegen. Gibt ihn EINMAL zurueck. */
async function schulungCodeSetzen(firma, teilnehmerId) {
  const F = W(firma);
  /* Die Kennung muss in der Firma einmalig sein, sonst zeigt sie auf
     den falschen Teilnehmer. Fuenf Anlaeufe: bei 32^4 = gut einer
     Million Moeglichkeiten und ein paar Dutzend Teilnehmern ist schon
     der erste praktisch immer frei. */
  /* Gefragt wird je Anlauf nach GENAU DIESER Kennung, nicht nach der
     ganzen Teilnehmerliste. Die Liste einmal zu holen waere der
     bequemere Weg und derselbe Fehler, der an anderer Stelle schon
     stand: ein Lesevorgang, der mit dem Betrieb waechst, fuer eine
     Frage, die mit einem einzigen zu beantworten ist. */
  let kennung = '';
  for (let i = 0; i < 5 && !kennung; i++) {
    const k = schulungZeichen(SCHULUNG_KENNUNG_LAENGE);
    const da = await F.collection('schulungTeilnehmer')
      .where('kennung', '==', k).limit(1).get();
    if (da.empty) kennung = k;
  }
  if (!kennung) {
    throw new functions.https.HttpsError('internal',
      'Es liess sich keine freie Kennung finden. Bitte noch einmal versuchen.');
  }
  const geheim = schulungZeichen(SCHULUNG_GEHEIM_LAENGE);
  return {
    kennung: kennung,
    /* Mit Bindestrichen: so steht er auf dem Zettel und so tippt man
       ihn ab. Beim Pruefen werden sie wieder weggeworfen. */
    code: kennung + '-' + geheim.slice(0, 4) + '-' + geheim.slice(4)
  };
}

/* ── Einen Teilnehmer anlegen ──
   Der Name ist der Zweck der ganzen Uebung: der Code haengt an ihm.
   `uid` ist freiwillig — wer ein Konto hat, sieht seine eigenen Zahlen
   damit spaeter im Ich-Bereich wieder. Wer keines hat, wird trotzdem
   sauber gefuehrt. */
exports.schulungTeilnehmerAnlegen = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await requireLeitung(context);
  const name = String((data && data.name) || '').trim();
  if (name.length < 2 || name.length > 80) {
    throw new functions.https.HttpsError('invalid-argument',
      'Bitte Vor- und Nachnamen eintragen.');
  }
  const F = W(firma);
  const ref = F.collection('schulungTeilnehmer').doc();
  const gesetzt = await schulungCodeSetzen(firma, ref.id);
  await ref.set({
    name: name,
    /* Nur eine Kennung aus der eigenen Firma, und nur eine, die es
       gibt. Sonst haengte der Code an einer erfundenen Person. */
    uid: String((data && data.uid) || '') || null,
    studioKey: String((data && data.studioKey) || '') || null,
    kennung: gesetzt.kennung,
    /* Der Code im Klartext — die Entscheidung vom 22.9.2026, oben
       begruendet. Lesen darf ihn die Leitung und die Person selbst;
       ein Kollege nicht, und die Sicherung traegt ihn nicht. */
    code: gesetzt.code,
    gesperrt: false,
    angelegtVonUid: uid, angelegtVon: profil.name || '',
    ts: Date.now(), codeAm: Date.now()
  });
  return { ok: true, id: ref.id, name: name, code: gesetzt.code };
});

/* ── Einen neuen Code fuer denselben Teilnehmer ──
   Zettel verlegt, Code weitergegeben, jemand geht: dann ist der alte
   sofort wertlos. Der alte Eintrag wird geloescht, nicht ueberschrieben
   — sonst bliebe die alte Kennung als Leiche stehen und zeigte weiter
   auf diesen Teilnehmer. */
exports.schulungCodeNeu = region.https.onCall(async (data, context) => {
  const { firma } = await requireLeitung(context);
  const id = String((data && data.id) || '');
  if (!id) throw new functions.https.HttpsError('invalid-argument', 'Kein Teilnehmer angegeben.');
  const F = W(firma);
  const tSnap = await F.collection('schulungTeilnehmer').doc(id).get();
  if (!tSnap.exists) {
    throw new functions.https.HttpsError('not-found', 'Diesen Teilnehmer gibt es nicht.');
  }
  const alt = (tSnap.data() || {}).kennung;
  const gesetzt = await schulungCodeSetzen(firma, id);
  /* Den alten Hash-Eintrag wegraeumen, falls es noch einen gibt. Seit
     dem 22.9.2026 legt diese Funktion keinen mehr an; Codes, die
     vorher ausgegeben wurden, haben aber noch einen. */
  if (alt) await F.collection('schulungCodes').doc(alt).delete().catch(() => {});
  await tSnap.ref.update({
    kennung: gesetzt.kennung, code: gesetzt.code, codeAm: Date.now()
  });
  return { ok: true, code: gesetzt.code };
});

/* Die Bremse. Ein Zaehler je GERAET, nicht je Code: wer probiert, sitzt
   an einem Tablet und wechselt die Codes durch — der Code ist also die
   falsche Achse. */
async function schulungVersuchPruefen(firma, uid) {
  const ref = W(firma).collection('schulungVersuche').doc(uid);
  const snap = await ref.get();
  const d = snap.exists ? (snap.data() || {}) : {};
  const jetzt = Date.now();
  if ((jetzt - (d.seit || 0)) > SCHULUNG_VERSUCHE_FENSTER_MS) return { ref, zahl: 0, seit: jetzt };
  if ((d.zahl || 0) >= SCHULUNG_VERSUCHE_MAX) {
    throw new functions.https.HttpsError('resource-exhausted',
      'Zu viele Fehlversuche auf diesem Gerät. Bitte in einer Stunde noch einmal, ' +
      'oder die Leitung erzeugt einen neuen Code.');
  }
  return { ref, zahl: d.zahl || 0, seit: d.seit || jetzt };
}

/* ── Der Testcode 0000-0000-0000 (1.10.2026) ──
   Aus dem Betrieb: „kannst du für die schulungen einen universal code
   erstellen der IMMER geht damit die chefs das auch mal durchtesten
   können ohne sich selber da einen code erstellen zu müssen (code soll
   0000-0000-0000 sein)".

   - KEIN ECHTER CODE KANN SO AUSSEHEN: das Alphabet oben hat keine 0.
     Der Testcode trifft also nie einen Teilnehmer.
   - Der Code ist öffentlich (das Repository ist es). Deshalb ist die
     Schranke die ROLLE: Geschäftsführung und Studioleitung. Die beiden
     dürfen ohnehin Codes anlegen (`requireLeitung`) — der Testcode gibt
     ihnen nichts, was sie nicht schon hätten. Allen anderen sagt er nur,
     dass er nicht für sie ist.
   - EIN TESTLAUF IST KEIN NACHWEIS. Er trägt `test: true`, hängt an
     keinem Teilnehmer und an keinem Konto (`uid: null`): er erscheint
     weder in „Meine Schulungen" noch hakt er ein Pflichtmodul ab, und
     die Auswertung zählt ihn nicht. Die Regeln lassen `test` und `uid`
     danach nicht mehr ändern — sonst würde aus einem Test ein „bestanden".
   - Die Video-Sperre gilt wie sonst: die Geschäftsführung ist davon
     ausgenommen, die Studioleitung nicht. */
const SCHULUNG_TESTCODE = '000000000000';
function schulungTestErlaubt(profil) {
  const p = profil || {};
  return p.role === 'chef' || p.role === 'leiter';
}
async function schulungTestStarten(uid, profil, firma, modulId) {
  if (!schulungTestErlaubt(profil)) {
    throw new functions.https.HttpsError('permission-denied',
      'Der Testcode ist nur für die Leitung. Deinen eigenen Code bekommst du von der Studioleitung.');
  }
  const F = W(firma);
  const mSnap = await F.collection('schulungen').doc(modulId).get();
  const m = mSnap.exists ? (mSnap.data() || {}) : null;
  if (m && m.aktiv === false) {
    throw new functions.https.HttpsError('not-found', 'Dieses Modul ist abgeschaltet.');
  }
  const teilnehmer = 'test:' + uid;
  const frueher = await F.collection('schulungLaeufe')
    .where('teilnehmer', '==', teilnehmer).where('modul', '==', modulId).get();
  const jetzt = Date.now();
  const lauf = F.collection('schulungLaeufe').doc();
  await lauf.set({
    modul: modulId, modulTitel: (m && m.titel) || '', kategorie: (m && m.kategorie) || '',
    teilnehmer: teilnehmer, teilnehmerName: profil.name || '',
    uid: null, test: true,
    geraetUid: uid, geraetName: profil.name || '',
    studioKey: (profil.studioKeys || [])[0] || null,
    start: jetzt, ende: 0, aktivMs: 0,
    durchgang: frueher.size + 1,
    schritteGesehen: [], fragen: [],
    punkte: 0, bestanden: false, status: 'laeuft',
    ts: jetzt
  });
  return { ok: true, lauf: lauf.id, name: profil.name || '', durchgang: frueher.size + 1,
           ohneVideoSperre: profil.role === 'chef', test: true };
}

/* ── Wer steckt hinter diesem Code? ──
   Seit Runde 201 an ZWEI Stellen gebraucht: beim Anfangen und beim
   Auffrischen. Eine zweite Abschrift der Prüfung wäre die Stelle, an der
   eines Tages die Bremse fehlt — deshalb steht sie genau einmal hier. */
async function schulungTeilnehmerAusCode(firma, uid, roh) {
  const F = W(firma);
  const bremse = await schulungVersuchPruefen(firma, uid);

  const kennung = roh.slice(0, SCHULUNG_KENNUNG_LAENGE);
  const geheim = roh.slice(SCHULUNG_KENNUNG_LAENGE);

  /* Gesucht wird ueber die KENNUNG — die vier offenen Zeichen vorn.
     Eine Abfrage, kein Durchgehen der ganzen Liste. */
  const tref = await F.collection('schulungTeilnehmer')
    .where('kennung', '==', kennung).limit(1).get();
  const tDoc = tref.empty ? null : tref.docs[0];
  const tDaten = tDoc ? (tDoc.data() || {}) : null;

  let stimmt = false;
  if (tDaten && tDaten.code) {
    /* Der Normalfall seit dem 22.9.2026: Klartext-Vergleich, zeitgleich.
       Dass der Code im Klartext liegt, ist eine bewusste Entscheidung —
       die Begruendung steht oben im Kopf dieses Abschnitts. */
    stimmt = tokenGleich(schulungCodeNormal(tDaten.code), roh);
  } else {
    /* RUECKFALL fuer Codes, die vor dem 22.9.2026 ausgegeben wurden:
       damals lag nur der Hash. Diese Zeilen duerfen weg, sobald kein
       Teilnehmer mehr ohne `code` dasteht. */
    const cSnap = await F.collection('schulungCodes').doc(kennung).get();
    const c = cSnap.exists ? (cSnap.data() || {}) : null;
    stimmt = !!c && tokenGleich(pinHashen(geheim, c.salz), c.hash);
  }
  if (!stimmt) {
    /* Hochzaehlen und dieselbe Auskunft wie bei einer falschen
       Kennung: ob der Vorderteil stimmt, geht niemanden etwas an. */
    await bremse.ref.set({ zahl: bremse.zahl + 1, seit: bremse.seit, letzter: Date.now() });
    throw new functions.https.HttpsError('permission-denied',
      'Dieser Code stimmt nicht.');
  }
  await bremse.ref.set({ zahl: 0, seit: Date.now(), letzter: Date.now() });

  /* Beim Rueckfall zeigt der Hash-Eintrag auf den Teilnehmer; im
     Normalfall haben wir ihn schon. */
  let tSnap = tDoc;
  if (!tSnap) {
    const cSnap2 = await F.collection('schulungCodes').doc(kennung).get();
    const c2 = cSnap2.exists ? (cSnap2.data() || {}) : {};
    tSnap = await F.collection('schulungTeilnehmer').doc(String(c2.teilnehmer || '')).get();
    if (!tSnap.exists) tSnap = null;
  }
  const t = tSnap ? (tSnap.data() || {}) : null;
  if (!t) throw new functions.https.HttpsError('not-found', 'Zu diesem Code gibt es keinen Namen mehr.');
  if (t.gesperrt) {
    throw new functions.https.HttpsError('permission-denied',
      'Dieser Code ist stillgelegt. Bitte bei der Leitung melden.');
  }
  return { tSnap, t };
}

/* ── Anfangen ──
   Der einzige Weg, auf dem ein Durchlauf entsteht. In firestore.rules
   ist `create` auf `schulungLaeufe` fuer JEDEN gesperrt — auch fuer die
   Leitung. Sonst koennte man sich mit der Browser-Konsole einen
   fertigen, bestandenen Durchlauf auf einen fremden Namen schreiben,
   und die ganze Liste waere eine Behauptung. */
exports.schulungStart = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  const roh = schulungCodeNormal(data && data.code);
  const modulId = String((data && data.modul) || '');
  if (!modulId) throw new functions.https.HttpsError('invalid-argument', 'Kein Modul angegeben.');
  if (roh.length !== SCHULUNG_KENNUNG_LAENGE + SCHULUNG_GEHEIM_LAENGE) {
    throw new functions.https.HttpsError('invalid-argument',
      'Der Code besteht aus ' + (SCHULUNG_KENNUNG_LAENGE + SCHULUNG_GEHEIM_LAENGE) +
      ' Zeichen. Bitte noch einmal ansehen.');
  }
  const F = W(firma);
  /* Der Testcode kommt VOR der Bremse: „IMMER" heisst auch nach zehn
     Fehlversuchen an diesem Gerät. Raten muss ihn niemand — er steht
     offen im Repository. Die Schranke ist die Rolle, nicht der Code. */
  if (roh === SCHULUNG_TESTCODE) return schulungTestStarten(uid, profil, firma, modulId);
  const { tSnap, t } = await schulungTeilnehmerAusCode(firma, uid, roh);

  /* ── Warum das Modul hier NICHT ueberprueft wird ──
     Der Grundstock der Schulungen liegt als Datei (schulungen-basis.js)
     und nicht in der Datenbank — dieselbe Rechnung wie beim Handbuch,
     und aus demselben Grund: in der Sammlung kostete er bei jedem
     Oeffnen so viele Lesevorgaenge, wie es Module gibt. Der Server
     sieht diese Datei nicht. Wuerde er hier auf die Sammlung pruefen,
     lehnte er JEDEN Start ab, solange kein einziges Modul von Hand
     angelegt wurde — also heute jeden.

     Das ist kein Loch: die Schranke dieses Weges ist der CODE, nicht
     die Modulkennung. Wer einen gueltigen Code hat, darf eine Schulung
     machen; welche, ist keine Frage der Sicherheit. Ein erfundener
     Modulname ergaebe hoechstens einen Durchlauf, den niemand
     zuordnen kann.

     Was aus der Sammlung kommt, wird trotzdem genommen — dann steht
     der Titel schon beim Anlegen im Datensatz. Bei einem Modul aus der
     Datei traegt ihn die App beim ersten Zwischenspeichern nach. */
  const mSnap = await F.collection('schulungen').doc(modulId).get();
  const m = mSnap.exists ? (mSnap.data() || {}) : null;
  if (m && m.aktiv === false) {
    throw new functions.https.HttpsError('not-found', 'Dieses Modul ist abgeschaltet.');
  }

  /* Wie oft hat dieselbe Person dieses Modul schon angefangen? Das ist
     die Zahl aus dem Betrieb („wie oft er alles geguckt hat"), und sie
     gehoert an den Durchlauf, nicht in eine Rechnung hinterher. */
  const frueher = await F.collection('schulungLaeufe')
    .where('teilnehmer', '==', tSnap.id).where('modul', '==', modulId).get();

  const jetzt = Date.now();
  /* Die Geschäftsführung muss ein Video nicht bis zum Ende laufen
     lassen, bevor „Weiter" geht (30.9.2026, aus dem Betrieb: „weiter zu
     sperren ist gut aber ich würde die funktion dann bei den chefs
     aussen vor lassen"). Entscheidend ist, WER die Schulung macht — der
     Teilnehmer und sein verknüpftes Konto —, nicht, auf wessen Gerät
     sie läuft: sonst klickte sich jeder am Rechner des Chefs durch. */
  let ohneVideoSperre = false;
  if (t.uid) {
    const tu = await db.collection('users').doc(String(t.uid)).get();
    const tp = tu.exists ? (tu.data() || {}) : {};
    ohneVideoSperre = tp.role === 'chef' && (tp.firma || 'koerperformen') === firma;
  }
  /* ── Weitermachen statt von vorn (Runde 201) ──
     „Das Beratungsgespräch" hat 17 Schritte und 67 Fragen, etwa
     150 Minuten. Zwischen zwei Kunden schafft das niemand am Stück. Ein
     angefangener Durchlauf derselben Person, der weniger als 30 Tage alt
     ist und schon etwas enthält, wird deshalb FORTGESETZT: dieselbe
     Kennung, derselbe Durchgang, die gesehenen Schritte und Antworten
     bleiben. Das Gerät wird auf das neue umgeschrieben — sonst liessen
     die Regeln das neue Gerät nicht hineinschreiben (`geraetUid`). */
  const offen = schulungOffenerLauf(frueher.docs.map((d) => Object.assign({ id: d.id }, d.data() || {})), jetzt);
  if (offen) {
    await F.collection('schulungLaeufe').doc(offen.id).update({
      geraetUid: uid, geraetName: profil.name || ''
    });
    return {
      ok: true, lauf: offen.id, name: t.name || '', durchgang: offen.durchgang || 1, ohneVideoSperre,
      fortsetzen: {
        schritteGesehen: Array.isArray(offen.schritteGesehen) ? offen.schritteGesehen : [],
        fragen: Array.isArray(offen.fragen) ? offen.fragen : [],
        aktivMs: offen.aktivMs || 0
      }
    };
  }
  const lauf = F.collection('schulungLaeufe').doc();
  await lauf.set({
    modul: modulId, modulTitel: (m && m.titel) || '', kategorie: (m && m.kategorie) || '',
    teilnehmer: tSnap.id, teilnehmerName: t.name || '',
    /* Steht die Person auch als Konto in der App, sieht sie ihre
       eigenen Zahlen spaeter im Ich-Bereich. Ohne Konto bleibt das
       Feld leer, und der Durchlauf ist trotzdem vollstaendig. */
    uid: t.uid || null,
    /* Worauf es lief. Genau die drei Angaben aus dem Betrieb. */
    geraetUid: uid, geraetName: profil.name || '',
    studioKey: t.studioKey || (profil.studioKeys || [])[0] || null,
    start: jetzt, ende: 0, aktivMs: 0,
    durchgang: frueher.size + 1,
    schritteGesehen: [], fragen: [],
    punkte: 0, bestanden: false, status: 'laeuft',
    ts: jetzt
  });
  return { ok: true, lauf: lauf.id, name: t.name || '', durchgang: frueher.size + 1, ohneVideoSperre };
});

/* ══════════════════════════════════════════════════════════════════════
   AUFFRISCHEN: WENIGE FRAGEN, IN WACHSENDEN ABSTÄNDEN (Runde 201)

   Aus dem Betrieb, 22.10.2026, auf den Plan „aus der einen Frage nach
   14 Tagen wird eine kleine Runde“: „plan klingt gut“ — und auf die
   Frage, wo die Antworten liegen sollen: „das was leichter ist für
   leute ohne zugang“.

   Leute ohne Zugang haben kein Konto. Sie haben nur ihren Code — also
   hängt der Lernplan am TEILNEHMER, nicht am Gerät und nicht am Konto.
   Am Studio-Tablet tippt man denselben Code wie beim Anfangen; wer ein
   verknüpftes Konto hat, braucht ihn nicht. Auf dem Gerät allein ginge
   es nicht: das Tablet weiss nicht, wer davor sitzt, und am nächsten
   Tag sitzt jemand anderes davor.

   Was die Studien sagen und woraus die Zahlen folgen:
   - Abfragen hält länger als Wiederlesen (Roediger & Karpicke 2006:
     nach zwei Tagen und nach einer Woche liegt Abfragen vorn).
   - Verteilt hält länger als am Stück; der beste Abstand wächst mit der
     Zeit, über die man es behalten will (Cepeda u. a. 2006, 2008).
   - Nach jeder Antwort gleich die Lösung zeigen (Butler & Roediger
     2008) — das macht die App.
   Die Tage 2 · 7 · 30 · 90 · 180 sind daraus ABGELEITET, nicht
   gemessen. Wer sie ändert, ändert nur die Liste unten.

   - Je Modul höchstens sechs Fragen im Plan, die beim Durchlauf
     danebengegangenen zuerst. Sonst brächte „Das Beratungsgespräch“ mit
     67 Fragen den Plan auf Wochen hinaus allein.
   - Je Runde höchstens drei, aus verschiedenen Modulen gemischt.
   - Richtig: eine Stufe weiter. Falsch: zurück auf zwei Tage.

   Was gespeichert wird: je Teilnehmer, welche Frage auf welcher Stufe
   steht und wann sie wieder dran ist (`schulungLernplan`). Die Antwort
   selbst nicht. Lesen darf den Plan im Browser niemand, auch nicht die
   Leitung („Wird es als Kontrolle empfunden, schadet es.“, Runde 134);
   die Leitung sieht nur die Summe je Frage, ohne Namen
   (`schulungFragenStat`). Beide schreibt nur diese Funktion.
   ══════════════════════════════════════════════════════════════════════ */
const AUFFRISCH_STUFEN_TAGE = [2, 7, 30, 90, 180];
const AUFFRISCH_JE_MODUL = 6;
const AUFFRISCH_JE_RUNDE = 3;
const SCHULUNG_FORTSETZEN_MS = 30 * 86400000;
const TAG_MS = 86400000;

/* Ein angefangener Durchlauf, der fortgesetzt werden kann: nicht
   fertig, kein Test, jünger als 30 Tage und nicht leer. Ein leerer wäre
   nur ein Code, der eingetippt und wieder liegen gelassen wurde. */
function schulungOffenerLauf(laeufe, jetzt) {
  return (laeufe || []).filter((l) => l && l.status === 'laeuft' && !l.test &&
      (jetzt - (l.ts || 0)) < SCHULUNG_FORTSETZEN_MS &&
      ((l.schritteGesehen || []).length > 0 || (l.fragen || []).some((f) => f && f.versuche > 0)))
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))[0] || null;
}

function auffrischHash(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return h;
}

/* Der ganze Plan als Rechnung, ohne Datenbank — deshalb prüfbar.
   laeufe: die bestandenen Durchläufe der Person. karten: der Plan, wie
   er gespeichert ist ({ 'm-start#1': { s: Stufe, f: fällig ab } }).
   sofort: beim Testcode ist alles gleich dran, damit die Leitung es
   ausprobieren kann, ohne zwei Tage zu warten. */
function auffrischRunde(laeufe, karten, jetzt, sofort) {
  const neu = Object.assign({}, karten || {});
  const juengster = {};
  (laeufe || []).forEach((l) => {
    if (!l || !l.modul || l.status !== 'fertig' || !l.bestanden) return;
    const j = juengster[l.modul];
    if (!j || (l.ende || 0) > (j.ende || 0)) juengster[l.modul] = l;
  });
  const texte = {};
  Object.keys(juengster).forEach((modul) => {
    const l = juengster[modul];
    const fragen = Array.isArray(l.fragen) ? l.fragen : [];
    fragen.forEach((f, i) => { texte[modul + '#' + i] = String((f && f.frage) || '').slice(0, 200); });
    const schonDa = Object.keys(neu).filter((k) => k.indexOf(modul + '#') === 0).length;
    if (schonDa >= AUFFRISCH_JE_MODUL) return;
    const wahl = fragen.map((f, i) => ({
      i,
      daneben: !!f && ((f.versuche || 1) > 1 || f.richtig === false),
      h: auffrischHash(String(l.id || '') + '#' + i)
    })).sort((a, b) => (a.daneben === b.daneben ? a.h - b.h : (a.daneben ? -1 : 1)));
    let platz = AUFFRISCH_JE_MODUL - schonDa;
    wahl.forEach((w) => {
      const key = modul + '#' + w.i;
      if (platz <= 0 || neu[key]) return;
      neu[key] = { s: 0, f: sofort ? jetzt : (l.ende || jetzt) + AUFFRISCH_STUFEN_TAGE[0] * TAG_MS };
      /* `d`: beim Durchlauf danebengegangen. Bei gleicher Fälligkeit kommt
         sie zuerst — sie hat es am nötigsten. */
      if (w.daneben) neu[key].d = 1;
      platz--;
    });
  });
  /* Fällig ist nur, was zu einem bestandenen Modul gehört. Wird ein
     Durchlauf gelöscht, bleiben seine Karten liegen, kommen aber nicht. */
  const faellig = Object.keys(neu)
    .filter((k) => neu[k].f <= jetzt && juengster[k.split('#')[0]])
    .sort((a, b) => (neu[a].f - neu[b].f) || ((neu[b].d || 0) - (neu[a].d || 0)) || (a < b ? -1 : 1));
  /* Gemischt: reihum aus den Modulen, die älteste zuerst. */
  const runde = [], genommen = {};
  while (runde.length < AUFFRISCH_JE_RUNDE) {
    const vorher = runde.length;
    const inDieserRunde = {};
    for (const k of faellig) {
      if (runde.length >= AUFFRISCH_JE_RUNDE) break;
      const modul = k.split('#')[0];
      if (genommen[k] || inDieserRunde[modul]) continue;
      genommen[k] = true; inDieserRunde[modul] = true; runde.push(k);
    }
    if (runde.length === vorher) break;
  }
  const spaeter = Object.keys(neu).filter((k) => neu[k].f > jetzt && juengster[k.split('#')[0]])
    .map((k) => neu[k].f);
  return {
    karten: neu,
    faellig: runde.map((k) => ({ modul: k.split('#')[0], idx: Number(k.split('#')[1]), frage: texte[k] || '' })),
    offen: faellig.length,
    naechste: spaeter.length ? Math.min.apply(null, spaeter) : 0
  };
}

/* Eine beantwortete Karte: richtig eine Stufe weiter, falsch zurück an
   den Anfang. Die letzte Stufe bleibt die letzte. */
function auffrischWeiter(karte, richtig, jetzt) {
  const s = richtig ? Math.min((karte.s || 0) + 1, AUFFRISCH_STUFEN_TAGE.length - 1) : 0;
  return richtig ? { s, f: jetzt + AUFFRISCH_STUFEN_TAGE[s] * TAG_MS } : { s, f: jetzt + AUFFRISCH_STUFEN_TAGE[s] * TAG_MS, d: 1 };
}

exports.schulungAuffrischen = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  const F = W(firma);
  const roh = schulungCodeNormal(data && data.code);
  let tId = '', t = {}, test = false;
  if (roh) {
    if (roh === SCHULUNG_TESTCODE) {
      if (!schulungTestErlaubt(profil)) {
        throw new functions.https.HttpsError('permission-denied',
          'Der Testcode ist nur für die Leitung. Deinen eigenen Code bekommst du von der Studioleitung.');
      }
      tId = 'test:' + uid; t = { name: profil.name || '' }; test = true;
    } else {
      if (roh.length !== SCHULUNG_KENNUNG_LAENGE + SCHULUNG_GEHEIM_LAENGE) {
        throw new functions.https.HttpsError('invalid-argument',
          'Der Code besteht aus ' + (SCHULUNG_KENNUNG_LAENGE + SCHULUNG_GEHEIM_LAENGE) +
          ' Zeichen. Bitte noch einmal ansehen.');
      }
      const r = await schulungTeilnehmerAusCode(firma, uid, roh);
      tId = r.tSnap.id; t = r.t;
    }
  } else {
    /* Ohne Code: das eigene, verknüpfte Konto. Wer keins hat, bekommt
       eine leere Antwort und keinen Fehler — die App fragt dann nach dem
       Code. */
    const q = await F.collection('schulungTeilnehmer').where('uid', '==', uid).limit(1).get();
    if (q.empty) return { ok: true, ohneTeilnehmer: true };
    tId = q.docs[0].id; t = q.docs[0].data() || {};
    if (t.gesperrt) return { ok: true, ohneTeilnehmer: true };
  }
  const lSnap = await F.collection('schulungLaeufe').where('teilnehmer', '==', tId).get();
  const laeufe = lSnap.docs.map((d) => Object.assign({ id: d.id }, d.data() || {}))
    .filter((l) => (test ? l.test === true : !l.test));
  const planRef = F.collection('schulungLernplan').doc(tId);
  const planSnap = await planRef.get();
  const karten = Object.assign({}, ((planSnap.exists && planSnap.data()) || {}).karten || {});
  const jetzt = Date.now();

  /* Erst die Antworten der letzten Runde eintragen, dann die nächste
     Runde rechnen. Gezählt wird nur eine Karte, die es gibt und die
     dran WAR — sonst schriebe ein Aufruf aus der Konsole beliebige
     Zahlen in die Summe der Leitung. */
  const antworten = Array.isArray(data && data.antworten) ? data.antworten.slice(0, 10) : [];
  const summe = {};
  let gezaehlt = 0;
  antworten.forEach((a) => {
    const key = String((a && a.modul) || '').slice(0, 80) + '#' + (Number(a && a.idx) | 0);
    const k = karten[key];
    if (!k || k.f > jetzt) return;
    const richtig = !!(a && a.richtig);
    karten[key] = auffrischWeiter(k, richtig, jetzt);
    gezaehlt++;
    const [modul, idx] = key.split('#');
    summe[modul] = summe[modul] || {};
    summe[modul][idx] = summe[modul][idx] || { r: 0, x: 0 };
    summe[modul][idx][richtig ? 'r' : 'x']++;
  });
  const r = auffrischRunde(laeufe, karten, jetzt, test);
  await planRef.set({ teilnehmer: tId, uid: t.uid || null, test, karten: r.karten, ts: jetzt });
  /* Die Summe für die Leitung: je Modul und Frage, wie oft richtig und
     wie oft daneben. Ohne Namen, ohne Zeitpunkt. Testläufe nicht. */
  if (!test) {
    const inc = admin.firestore.FieldValue.increment;
    await Promise.all(Object.keys(summe).map((modul) => {
      const f = {};
      Object.keys(summe[modul]).forEach((idx) => {
        f[idx] = {};
        if (summe[modul][idx].r) f[idx].r = inc(summe[modul][idx].r);
        if (summe[modul][idx].x) f[idx].x = inc(summe[modul][idx].x);
      });
      return F.collection('schulungFragenStat').doc(modul).set({ modul, f, ts: jetzt }, { merge: true });
    }));
  }
  return {
    ok: true, name: t.name || '', test, gezaehlt,
    /* Für die Frist der Pflichtmodule: seit wann die Person dabei ist. */
    angelegt: t.ts || 0,
    faellig: r.faellig, offen: r.offen, naechste: r.naechste
  };
});

/* ══ AUFFRISCHEN: EINE ERINNERUNG AUFS HANDY (Runde 216) ══════════════
   Aus dem Betrieb, 23.10.2026: „jo mach weitwr" — auf den Vorschlag
   „Push-Erinnerungen für Leute mit Zugang".

   Die Startseite sagt es schon (Runde 201) — aber nur, wer die App
   öffnet, sieht sie. Deshalb um 9:40 eine Push-Nachricht, wenn
   Fragen warten:
   - nur an Teilnehmer mit verknüpftem, aktivem Konto (Leute ohne Zugang
     haben kein Gerät in der App);
   - höchstens alle DREI Tage (`erinnertAm` am Lernplan). Täglich wäre
     lästig, und wer lästig findet, schaltet ab;
   - nur auf Geräte, auf denen „Kurz auffrischen" unter Einstellungen →
     Meldungen an ist (fehlt die Angabe, gilt sie als an — wie bei allen
     Meldungen, sonst verstummten bestehende Geräte);
   - der Text spricht von der Gewohnheit, nicht von einer Pflicht. Laut
     Duolingo (eigener Blog, Herstellerangabe) brachte ein Text, der den
     Gewohnheitsaufbau betont, mehr Zustimmung als einer über die Serie.
   Fällig rechnet dieselbe Funktion wie das Auffrischen selbst
   (auffrischRunde) — sonst meldete die Nachricht Fragen, die die App beim
   Öffnen gar nicht zeigt. Gespeichert wird dabei nur `erinnertAm`. */
const AUFFRISCH_ERINNERN_ABSTAND_MS = 3 * 86400000;
function auffrischErinnernDarf(plan, jetzt) {
  return !!plan && !!plan.uid && !plan.test &&
    (jetzt - (plan.erinnertAm || 0)) >= AUFFRISCH_ERINNERN_ABSTAND_MS;
}
function auffrischTeilnehmerGilt(t, plan) {
  return !!t && !t.gesperrt && !!t.uid && t.uid === (plan || {}).uid;
}
function auffrischErinnernText(offen) {
  return offen === 1
    ? 'Eine Frage aus deinen Schulungen wartet — dauert keine Minute.'
    : offen + ' Fragen aus deinen Schulungen warten — etwa eine Minute. Kurz und regelmässig hält am längsten.';
}
async function auffrischErinnernFirma(firma, jetzt) {
  const F = W(firma);
  const plaene = await F.collection('schulungLernplan').get();
  let gesendet = 0;
  for (const doc of plaene.docs) {
    const plan = doc.data() || {};
    if (!auffrischErinnernDarf(plan, jetzt)) continue;
    /* Der Plan merkt sich die uid von damals. Gilt sie noch? Stillgelegt,
       gelöscht oder mit einem anderen Konto verknüpft heisst: keine
       Nachricht (Runde 248 — bis dahin ging sie trotzdem raus). */
    const tn = await F.collection('schulungTeilnehmer').doc(doc.id).get();
    if (!auffrischTeilnehmerGilt(tn.exists ? tn.data() : null, plan)) continue;
    const u = await db.collection('users').doc(String(plan.uid)).get();
    const ud = u.exists ? (u.data() || {}) : null;
    if (!ud || ud.aktiv === false || !gehoertZu(ud, firma)) continue;
    const lSnap = await F.collection('schulungLaeufe').where('teilnehmer', '==', doc.id).get();
    const laeufe = lSnap.docs.map((d) => Object.assign({ id: d.id }, d.data() || {})).filter((l) => !l.test);
    const r = auffrischRunde(laeufe, plan.karten || {}, jetzt, false);
    if (!r.offen) continue;
    const tokens = await collectTokens((d) => d.uid === plan.uid && willHaben(d, 'schulung'), null, firma);
    if (!tokens.length) continue;
    await sendPush(tokens, '🔁 Kurz auffrischen', auffrischErinnernText(r.offen), 'formi', 'schulung');
    await doc.ref.update({ erinnertAm: jetzt });
    gesendet += tokens.length;
  }
  return gesendet;
}
exports.schulungAuffrischErinnern = region
  .runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('40 9 * * *')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    const jetzt = Date.now();
    for (const firma of await alleFirmen()) {
      const n = await auffrischErinnernFirma(firma, jetzt);
      if (n) console.log('Auffrischen erinnert (' + (firma || 'flach') + '): ' + n + ' Geräte');
    }
    return null;
  });


/* ── Teilnehmer gelöscht → Lernplan weg (Runde 248) ──────────────────
   Bis Runde 247 blieb der Plan liegen (FORTSCHRITT, Runde 201: „Offen").
   In der App gibt es nur „Stilllegen"; gelöscht wird ein Teilnehmer in
   der Konsole oder mit der ganzen Firma. Der Plan sagt dann über
   niemanden mehr etwas — also geht er mit. Die Durchläufe bleiben: sie
   sind der Nachweis der Unterweisung. */
const _schTnWeg = beideWelten('schulungTeilnehmer/{tId}', async (snap, ctx) => {
  const firma = (ctx.params && ctx.params.firma) || null;
  await W(firma).collection('schulungLernplan').doc(String(ctx.params.tId)).delete()
    .catch((e) => console.warn('Lernplan aufräumen:', e.message));
}, 'onDelete');
exports.onSchulungTeilnehmerWeg = _schTnWeg.flach;
exports.onSchulungTeilnehmerWegF = _schTnWeg.firma;

/* ══════════════════════════════════════════════════════════════════════
   BEITRITT PER FIRMENCODE (Runde 117)

   Aus dem Betrieb, 25.9.2026:
     „man kann ein account erstellen und wenn man dann keinen Firmen code
      eingibt und der chef das bestätigt sieht man nur ein fenster wo man
      dann sein profil und interface bearbeiten kann … aber mehr nicht"
     „Chef bestätigt trotzdem bzw ein chef der jeweiligen firma und der
      chef legt ja auch den code an (achte darauf das kein code jemals
      sich doppeln kann egal wie viele firmen es gibt)"

   Daraus:
   - Ein Konto entsteht OHNE Firma (firma:'_ohne', inaktiv). Das darf
     jeder, und es sieht nichts (firestore.rules, ohneFirma()).
   - Der Code sagt, zu WELCHEM Betrieb jemand will. Hinein kommt er
     trotzdem erst, wenn dessen Chef freigibt.
   - Den Code setzt nur der Server. Nur er sieht alle Firmen und kann
     zusagen, dass es ihn nirgends sonst gibt: firmencodes/<CODE> ist das
     Verzeichnis, angelegt in einer Transaktion.
   ══════════════════════════════════════════════════════════════════════ */
const OHNE_FIRMA = '_ohne';
const FIRMENCODE_MIN = 6;
const FIRMENCODE_MAX = 32;
const BEITRITT_VERSUCHE_MAX = 10;
const BEITRITT_FENSTER_MS = 60 * 60 * 1000;

/* Wie beim Schulungscode: Gross/klein, Leerzeichen und Bindestriche
   zählen nicht. „kf-2026" und „KF 2026" sind derselbe Code — und damit
   auch dasselbe Verzeichnis-Dokument. Genau das macht „nie doppelt"
   erst wahr: zwei Schreibweisen desselben Codes wären sonst zwei. */
function firmencodeNormal(roh) {
  return String(roh || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
/* Ein neuer Code zum Abschreiben: 8 Zeichen ohne 0/O und 1/I/L, als
   4-4 geschrieben. 32^8 ≈ 10^12 — raten ist bei 10 Versuchen je Stunde
   aussichtslos. */
function firmencodeErzeugen() {
  const z = schulungZeichen(8);
  return z.slice(0, 4) + '-' + z.slice(4);
}

/* Codes, die VOR Runde 117 gesetzt wurden, stehen nur in
   config/registrierung der jeweiligen Firma, nicht im Verzeichnis.
   Sie werden hier gefunden — einmal über alle Firmen und den flachen
   Pfad der Voreinstellung. Beim ersten erfolgreichen Beitritt wird der
   Eintrag nachgetragen. Steht derselbe Code in ZWEI Firmen, ist er
   nicht eindeutig und gilt für keine: firmencodesPruefen zeigt dem
   Betreiber, welche. */
async function firmencodeAltbestand(norm) {
  if (!norm) return [];
  const treffer = new Set();
  const firmen = await db.collection('firmen').get();
  const refs = firmen.docs.map((f) => db.collection('firmen').doc(f.id).collection('config').doc('registrierung'));
  const docs = refs.length ? await db.getAll(...refs) : [];
  docs.forEach((d, i) => {
    if (d.exists && firmencodeNormal(d.get('code')) === norm) treffer.add(firmen.docs[i].id);
  });
  const flach = await W(null).collection('config').doc('registrierung').get();
  if (flach.exists && firmencodeNormal(flach.get('code')) === norm) treffer.add(KONFIG_FIRMA_RUECKFALL);
  return Array.from(treffer);
}

/* Der Code, der JETZT bei dieser Firma steht — normalisiert. Ein
   Verzeichniseintrag gilt nur, solange er noch dazu passt. */
async function firmencodeAktuell(firma) {
  let d = await db.collection('firmen').doc(firma).collection('config').doc('registrierung').get();
  if (!d.exists && firma === KONFIG_FIRMA_RUECKFALL) d = await W(null).collection('config').doc('registrierung').get();
  return d.exists ? firmencodeNormal(d.get('codeNorm') || d.get('code')) : '';
}

/* ── Der Chef setzt (oder löscht) den Code seiner Firma ── */
exports.firmencodeSetzen = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  if (profil.role !== 'chef') {
    throw new functions.https.HttpsError('permission-denied',
      'Den Firmencode setzt die Geschäftsführung.');
  }
  const f = firma || KONFIG_FIRMA_RUECKFALL;
  const zufall = !!(data && data.zufall);
  let roh = zufall ? '' : String((data && data.code) || '').trim().slice(0, 60);
  let norm = firmencodeNormal(roh);

  if (zufall) {
    for (let i = 0; i < 6 && !norm; i++) {
      const vorschlag = firmencodeErzeugen();
      const n = firmencodeNormal(vorschlag);
      if (!(await db.collection('firmencodes').doc(n).get()).exists) { roh = vorschlag; norm = n; }
    }
    if (!norm) throw new functions.https.HttpsError('unavailable', 'Bitte noch einmal versuchen.');
  } else if (roh && (norm.length < FIRMENCODE_MIN || norm.length > FIRMENCODE_MAX)) {
    throw new functions.https.HttpsError('invalid-argument',
      'Der Code braucht ' + FIRMENCODE_MIN + ' bis ' + FIRMENCODE_MAX + ' Buchstaben oder Ziffern.');
  }

  // Altbestand: steht derselbe Code schon bei einer ANDEREN Firma?
  if (norm) {
    const andere = (await firmencodeAltbestand(norm)).filter((x) => x !== f);
    if (andere.length) {
      throw new functions.https.HttpsError('already-exists',
        'Diesen Code benutzt schon ein anderer Betrieb. Bitte einen anderen wählen — oder „Code erzeugen".');
    }
  }

  const alt = await firmencodeAktuell(f);
  const wurzel = W(firma);
  await db.runTransaction(async (t) => {
    // Erst alles lesen, dann schreiben — so will es die Transaktion.
    const ref = norm ? db.collection('firmencodes').doc(norm) : null;
    const altRef = (alt && alt !== norm) ? db.collection('firmencodes').doc(alt) : null;
    const d = ref ? await t.get(ref) : null;
    const a = altRef ? await t.get(altRef) : null;
    if (d && d.exists && d.get('firma') !== f) {
      throw new functions.https.HttpsError('already-exists',
        'Diesen Code benutzt schon ein anderer Betrieb. Bitte einen anderen wählen — oder „Code erzeugen".');
    }
    if (ref) t.set(ref, { firma: f, ts: Date.now() });
    if (a && a.exists && a.get('firma') === f) t.delete(altRef);
    /* freigabe:true für ältere App-Stände, die das Feld noch lesen. Die
       Regel verlangt seit 117 ohnehin bei JEDER Selbstanmeldung aktiv:false. */
    t.set(wurzel.collection('config').doc('registrierung'),
      { code: roh, codeNorm: norm, freigabe: true, ts: Date.now(), von: uid });
    t.set(wurzel.collection('config').doc('beitrittSchalter'),
      { codeNoetig: !!norm, freigabe: true, ts: Date.now() });
  });
  return { code: roh, codeNorm: norm };
});

/* ── Ein Konto ohne Firma fragt mit einem Code an ── */
exports.firmaBeitreten = region.https.onCall(async (data, context) => {
  requireAuth(context);
  const uid = context.auth.uid;
  const ref = db.collection('users').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new functions.https.HttpsError('failed-precondition', 'Kein Profil gefunden.');
  }
  const p = snap.data() || {};
  if (p.aktiv !== false) {
    throw new functions.https.HttpsError('failed-precondition', 'Du gehörst schon zu einem Betrieb.');
  }
  if (p.firma && p.firma !== OHNE_FIRMA) {
    throw new functions.https.HttpsError('failed-precondition',
      'Deine Anfrage liegt schon bei einem Betrieb. Zieh sie zurück, um einen anderen Code einzugeben.');
  }

  /* Raten bremsen: zehn Fehlversuche je Konto und Stunde. Wer sich
     vertippt, merkt davon nichts. */
  const vRef = db.collection('beitrittVersuche').doc(uid);
  const v = (await vRef.get()).data() || {};
  const jetzt = Date.now();
  const imFenster = (v.seit || 0) > jetzt - BEITRITT_FENSTER_MS;
  if (imFenster && (v.n || 0) >= BEITRITT_VERSUCHE_MAX) {
    throw new functions.https.HttpsError('resource-exhausted',
      'Zu viele Versuche. Bitte in einer Stunde noch einmal — oder frag die Leitung nach dem Code.');
  }
  const fehlversuch = async () => {
    await vRef.set(imFenster ? { n: (v.n || 0) + 1, seit: v.seit } : { n: 1, seit: jetzt });
  };

  const norm = firmencodeNormal(data && data.code);
  if (!norm) throw new functions.https.HttpsError('invalid-argument', 'Bitte den Firmencode eingeben.');

  const reg = await db.collection('firmencodes').doc(norm).get();
  let firmen;
  if (reg.exists) {
    const f = reg.get('firma');
    // Gilt nur, solange die Firma diesen Code noch hat.
    firmen = (await firmencodeAktuell(f)) === norm ? [f] : [];
  } else {
    firmen = await firmencodeAltbestand(norm);
  }
  if (firmen.length > 1) {
    throw new functions.https.HttpsError('failed-precondition',
      'Dieser Code ist nicht eindeutig. Bitte die Leitung, unter Verwaltung → Team einen neuen zu setzen.');
  }
  if (!firmen.length) {
    await fehlversuch();
    throw new functions.https.HttpsError('not-found',
      'Diesen Firmencode gibt es nicht. Vertippt? Frag sonst kurz bei der Leitung nach.');
  }
  const f = firmen[0];
  const fd = await db.collection('firmen').doc(f).get();
  if ((fd.exists && fd.get('aktiv') === false) || (!fd.exists && f !== KONFIG_FIRMA_RUECKFALL)) {
    throw new functions.https.HttpsError('failed-precondition',
      'Dieser Betrieb nimmt gerade keine Anmeldungen an.');
  }
  if (!reg.exists) {
    await db.collection('firmencodes').doc(norm).create({ firma: f, ts: jetzt, nachgetragen: true }).catch(() => {});
  }

  await ref.update({
    firma: f, aktiv: false, role: 'mitarbeiter',
    studios: [], studio: null, studioKeys: [], beitrittAm: jetzt
  });
  await vRef.delete().catch(() => {});

  const name = (fd.exists && fd.get('name')) || f;
  // Die Leitung erfährt es sofort — sonst wartet jemand, und keiner weiss davon.
  try {
    const chefs = [];
    (await db.collection('users').where('role', '==', 'chef').get()).forEach((d) => {
      if (gehoertZu(d.data() || {}, f) && (d.data() || {}).aktiv !== false) chefs.push(d.id);
    });
    if (chefs.length) {
      const tk = await collectTokens((d) => chefs.indexOf(d.uid) >= 0, null, f);
      await sendPush(tk, 'Neue Anmeldung', (p.name || 'Jemand') + ' möchte ins Team — bitte freigeben (Verwaltung → Team).', null, 'chef');
    }
  } catch (e) { console.warn('Beitritt-Meldung:', e.message); }

  return { firma: f, name: String(name) };
});

/* ── Anfrage zurückziehen: zurück auf „ohne Firma" ── */
exports.beitrittZurueckziehen = region.https.onCall(async (data, context) => {
  requireAuth(context);
  const ref = db.collection('users').doc(context.auth.uid);
  const snap = await ref.get();
  const p = snap.exists ? (snap.data() || {}) : null;
  if (!p || p.aktiv !== false) {
    throw new functions.https.HttpsError('failed-precondition', 'Es gibt keine offene Anfrage.');
  }
  /* Sonst verschwände ein Löschantrag aus der Sicht des Betriebs — und
     danach ginge kontoLoeschen an der Geschäftsführung vorbei. */
  if (p.loeschungBeantragt) {
    throw new functions.https.HttpsError('failed-precondition',
      'Deine Löschung ist beantragt. Abschliessen muss sie die Geschäftsführung.');
  }
  await ref.update({ firma: OHNE_FIRMA, studios: [], studio: null, studioKeys: [] });
  return { ok: true };
});

/* ── Konto löschen — für Konten, die noch in keinem Betrieb arbeiten ──
   Wer schon im Team ist, hat Zeiten, Schichten und Nachrichten, die dem
   Betrieb gehören (Aufbewahrungspflichten). Das entfernt die Leitung
   unter Verwaltung → Team, nicht die Person mit einem Tipp. */
exports.kontoLoeschen = region.https.onCall(async (data, context) => {
  requireAuth(context);
  const uid = context.auth.uid;
  if (!data || data.bestaetigt !== true) {
    throw new functions.https.HttpsError('invalid-argument', 'Bitte das Löschen bestätigen.');
  }
  const ref = db.collection('users').doc(uid);
  const snap = await ref.get();
  const p = snap.exists ? (snap.data() || {}) : {};
  if (snap.exists && p.aktiv !== false) {
    throw new functions.https.HttpsError('failed-precondition',
      'Du bist im Team eines Betriebs. Dein Konto entfernt dort die Geschäftsführung.');
  }
  /* Wer die Löschung beantragt hat, ist auch aktiv:false — aber seine
     Zeiten und Schichten gehören dem Betrieb. Den Abschluss macht die
     Geschäftsführung (loeschungBeantragen, unten). */
  if (p.loeschungBeantragt) {
    throw new functions.https.HttpsError('failed-precondition',
      'Deine Löschung ist beantragt. Abschliessen muss sie die Geschäftsführung.');
  }
  await Promise.all([
    ref.delete(),
    db.collection('beitritt').doc(uid).delete(),
    db.collection('beitrittVersuche').doc(uid).delete(),
    authMailSpurenWeg(uid, p.email),
  ].map((x) => x.catch(() => {})));
  try { await admin.auth().deleteUser(uid); }
  catch (e) { if (!/user-not-found|no user record/i.test(String(e.code || e.message))) throw e; }
  return { ok: true };
});

/* ══ LÖSCHUNG BEANTRAGEN (App Store 5.1.1(v), docs/APPSTORE.md) ══════
   Wer im Team ist, kann sein Konto nicht mit einem Tipp löschen: Zeiten,
   Schichten und Nachrichten gehören dem Betrieb, der sie aufbewahren
   muss. Was die Person selbst kann: die Löschung beantragen. Dann
     · ist sie SOFORT gesperrt (aktiv:false — die Regeln lassen sie
       nichts mehr lesen, sie sieht nur noch die Mini-Seite),
     · steht der Antrag mit Datum am Profil (loeschungBeantragt),
     · bekommt die Geschäftsführung eine Meldung und entfernt das Konto
       unter Verwaltung → Team — oder gibt es wieder frei, wenn es ein
       Versehen war.

   Nicht für die letzte Geschäftsführung: sonst stünde der Betrieb ohne
   Leitung da, und niemand könnte den Antrag abschliessen. Nicht für
   Betreiberkonten: die laufen nicht über einen Betrieb. */
exports.loeschungBeantragen = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  if (!data || data.bestaetigt !== true) {
    throw new functions.https.HttpsError('invalid-argument', 'Bitte den Antrag bestätigen.');
  }
  if (profil.admin === true) {
    throw new functions.https.HttpsError('failed-precondition',
      'Betreiberkonten entfernt der Betreiber, nicht ein Antrag.');
  }
  const f = firma || 'koerperformen';
  const chefs = [];
  (await db.collection('users').where('role', '==', 'chef').get()).forEach((d) => {
    const x = d.data() || {};
    if (gehoertZu(x, f) && x.aktiv !== false) chefs.push(d.id);
  });
  const andere = chefs.filter((c) => c !== uid);
  if (profil.role === 'chef' && !andere.length) {
    throw new functions.https.HttpsError('failed-precondition',
      'Du bist die einzige Geschäftsführung. Gib die Rolle erst an jemanden weiter — sonst kann niemand den Antrag abschliessen.');
  }
  const jetzt = Date.now();
  await db.collection('users').doc(uid).update({ aktiv: false, loeschungBeantragt: jetzt });

  try {
    if (andere.length) {
      const tk = await collectTokens((d) => andere.indexOf(d.uid) >= 0, null, f);
      await sendPush(tk, 'Löschung beantragt',
        (profil.name || 'Jemand') + ' möchte das Konto löschen lassen — ist gesperrt (Verwaltung → Team).', null, 'chef');
    }
  } catch (e) { console.warn('Löschantrag-Meldung:', e.message); }
  return { ok: true, am: jetzt };
});

/* ── Antrag war ein Versehen: die Geschäftsführung gibt wieder frei ──
   Über den Server und nicht per Regel: eine Geschäftsführung darf das
   Profil einer ANDEREN nicht schreiben (fremderChef) — und genau die
   kann ja auch einen Antrag gestellt haben. Nur bei offenem Antrag, nur
   in der eigenen Firma. Wer sonst gesperrt ist, bleibt es. */
exports.loeschungZuruecknehmen = region.https.onCall(async (data, context) => {
  const ich = await requireChef(context);
  const ziel = String((data && data.uid) || '').trim();
  if (!ziel) throw new functions.https.HttpsError('invalid-argument', 'Keine Kennung angegeben.');
  /* requireChef fragt nur die Rolle. Eine Geschäftsführung mit eigenem
     Antrag ist gesperrt und darf sich nicht selbst wieder freigeben. */
  if (ich.aktiv === false || ziel === context.auth.uid) {
    throw new functions.https.HttpsError('permission-denied', 'Den eigenen Antrag nimmt eine andere Geschäftsführung zurück.');
  }
  const ref = db.collection('users').doc(ziel);
  const snap = await ref.get();
  const p = snap.exists ? (snap.data() || {}) : null;
  if (!p || !p.loeschungBeantragt) {
    throw new functions.https.HttpsError('failed-precondition', 'Hier liegt kein Löschantrag.');
  }
  if ((p.firma || 'koerperformen') !== ((ich || {}).firma || 'koerperformen')) {
    throw new functions.https.HttpsError('permission-denied', 'Dieser Zugang gehört zu einem anderen Betrieb.');
  }
  await ref.update({ aktiv: true, loeschungBeantragt: admin.firestore.FieldValue.delete() });
  return { ok: true };
});

/* ── Für den Betreiber: stehen alte Codes doppelt? ──
   CLAUDE.md: „eine Änderung … bekommt einen Übergang und ein Werkzeug,
   das zeigt, wen sie träfe." Vor Runde 117 konnte derselbe Code in zwei
   Firmen stehen. Das hier nennt die Firmen — NICHT den Code: der
   Betreiber sieht nur Stammdaten. */
exports.firmencodesPruefen = region.https.onCall(async (data, context) => {
  await requireAdmin(context);
  const firmen = await db.collection('firmen').get();
  const nach = {};
  for (const f of firmen.docs) {
    const n = await firmencodeAktuell(f.id);
    if (!n) continue;
    (nach[n] = nach[n] || []).push(f.id);
  }
  const doppelt = Object.keys(nach).filter((k) => nach[k].length > 1).map((k) => nach[k]);
  let ohneVerzeichnis = 0;
  for (const n of Object.keys(nach)) {
    if (!(await db.collection('firmencodes').doc(n).get()).exists) ohneVerzeichnis++;
  }
  return { mitCode: Object.keys(nach).length, doppelt, ohneVerzeichnis };
});

/* ══ ZWEI-FAKTOR: WER IN DER LEITUNG HAT SIE SCHON? (Runde 119) ══════
   Aus dem Betrieb, 25.9.2026: Pflicht „für chefs, Admin und studioleiter
   accounts". CLAUDE.md verlangt vor einer schärferen Regel ein Werkzeug,
   das zeigt, wen sie träfe — das ist es. Die App weiss es nur vom
   eigenen Konto; ob die ANDEREN einen zweiten Faktor haben, steht nur im
   Anmeldedienst, und den liest nur der Server.

   Nur für die Geschäftsführung, nur die eigene Firma, nur Name, Rolle und
   ja/nein — keine Telefonnummer, kein Faktor-Name. */
exports.zweiFaktorStand = region.https.onCall(async (data, context) => {
  const { profil, firma } = await anruferProfil(context);
  if (profil.role !== 'chef') {
    throw new functions.https.HttpsError('permission-denied',
      'Diese Übersicht sieht die Geschäftsführung.');
  }
  const f = firma || KONFIG_FIRMA_RUECKFALL;
  const snap = await db.collection('users').where('firma', '==', f).get();
  const leitung = snap.docs.filter((d) => {
    const u = d.data() || {};
    return u.aktiv !== false && (u.role === 'chef' || u.role === 'leiter' || u.admin === true);
  });
  const an = {};
  for (let i = 0; i < leitung.length; i += 100) {
    const teil = leitung.slice(i, i + 100).map((d) => ({ uid: d.id }));
    const res = await admin.auth().getUsers(teil);
    res.users.forEach((u) => {
      an[u.uid] = !!(u.multiFactor && (u.multiFactor.enrolledFactors || []).length);
    });
  }
  const personen = leitung.map((d) => {
    const u = d.data() || {};
    return { uid: d.id, name: String(u.name || ''), rolle: u.admin === true ? 'admin' : u.role, an: !!an[d.id] };
  }).sort((a, b) => (a.an === b.an ? a.name.localeCompare(b.name) : (a.an ? 1 : -1)));
  return { personen };
});

/* ══ ZWEI-FAKTOR ZURÜCKSETZEN (Runde 124) ═══════════════════════════
   docs/ZWEI-FAKTOR.md, Stufe 2: „Handy verloren → der zweite Faktor muss
   sich entfernen lassen, sonst ist das Konto zu." Vor der Pflicht (Stufe
   3) muss es das geben.

   WER darf: die Geschäftsführung derselben Firma, oder der Betreiber
   (admin). NIEMAND für sich selbst — wer nur das Passwort eines Chefs
   hat, soll damit nicht auch den zweiten Faktor abstreifen können. Hat
   eine Firma nur einen Chef, hilft der Betreiber.
   WAS: alle eingetragenen Faktoren des Kontos weg (Admin-SDK); das
   Passwort bleibt. Die Person richtet danach neu ein.
   SPUR: ein Eintrag in zfProtokoll (wer, für wen, wann, warum) — nur der
   Chef liest ihn, schreiben kann ihn nur der Server. Ohne Grund geht es
   nicht. */
const ZF_GRUND_MIN = 5, ZF_GRUND_MAX = 300;
exports.zweiFaktorZuruecksetzen = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  const ziel = String((data && data.uid) || '').trim();
  const grund = String((data && data.grund) || '').trim();
  const betreiber = profil.admin === true;
  if (profil.role !== 'chef' && !betreiber) {
    throw new functions.https.HttpsError('permission-denied',
      'Zurücksetzen kann nur die Geschäftsführung.');
  }
  if (!ziel) throw new functions.https.HttpsError('invalid-argument', 'Für wen?');
  if (ziel === uid) {
    throw new functions.https.HttpsError('permission-denied',
      'Nicht für dich selbst — das macht jemand anderes aus der Geschäftsführung oder der Betreiber.');
  }
  if (grund.length < ZF_GRUND_MIN || grund.length > ZF_GRUND_MAX) {
    throw new functions.https.HttpsError('invalid-argument',
      'Bitte kurz den Grund nennen (' + ZF_GRUND_MIN + ' bis ' + ZF_GRUND_MAX + ' Zeichen), z. B. „Handy verloren".');
  }
  const zSnap = await db.collection('users').doc(ziel).get();
  if (!zSnap.exists) throw new functions.https.HttpsError('not-found', 'Konto nicht gefunden.');
  const z = zSnap.data() || {};
  const zielFirma = z.firma || KONFIG_FIRMA_RUECKFALL;
  const meine = firma || KONFIG_FIRMA_RUECKFALL;
  if (!betreiber && zielFirma !== meine) {
    throw new functions.https.HttpsError('permission-denied', 'Das Konto gehört nicht zu deinem Betrieb.');
  }
  await admin.auth().updateUser(ziel, { multiFactor: { enrolledFactors: null } });
  await W(zielFirma).collection('zfProtokoll').add({
    ts: Date.now(), von: uid, vonName: String(profil.name || ''), fuer: ziel,
    fuerName: String(z.name || ''), grund: grund, alsBetreiber: betreiber && zielFirma !== meine,
  });
  return { ok: true };
});

/* ══ SCHWARZES BRETT: ALTE AUSHÄNGE NACHZIEHEN (Runde 121) ═══════════
   Seit Runde 121 prüft die Leseregel das Feld studios; die App fragt
   (ausser beim Chef) nach studios == 'all' bzw. nach den eigenen Studios.
   Ein Aushang von VOR Runde 121 hat das Feld nicht — ihn liest nur der
   Chef, und keine der beiden Abfragen des Teams findet ihn. Ohne diesen
   Lauf sähe das Team alte Aushänge erst, wenn der Chef das Brett öffnet
   (die App des Chefs zieht beim Öffnen ebenfalls nach).

   Alle 30 Minuten, je Firma — über alleFirmen(), NICHT über
   alleFirmenUndFlach(): die flachen Pfade braucht nur der Terminplan
   (wachstum.html), und test-funktionen-pfade hält das fest. Ohne
   Firmen-Sammlung liefert alleFirmen() [null], dann ist flach die
   eine Welt und wird auch nachgezogen. Nach einem Lauf steht ein Vermerk
   in config/brettNachgezogen; solange er jünger als BRETT_VERMERK_MS ist,
   kostet der Lauf genau einen Lesevorgang je Firma. Danach wird wieder
   durchgesehen: Eine noch zwischengespeicherte alte App schreibt
   Aushänge ohne das Feld, auch nach dem Umstieg. Gesetzt wird NUR 'all'
   — genau das, was der Aushang vorher war. Niemand sieht mehr als vorher. */
const BRETT_VERMERK_MS = 6 * 60 * 60 * 1000;
async function brettNachziehenFirma(firma) {
  const wurzel = W(firma);
  const vermerk = wurzel.collection('config').doc('brettNachgezogen');
  const v = await vermerk.get();
  if (v.exists && Date.now() - (v.get('ts') || 0) < BRETT_VERMERK_MS) return 0;
  const snap = await wurzel.collection('board').get();
  const offen = snap.docs.filter((d) => d.get('studios') === undefined);
  for (let i = 0; i < offen.length; i += 400) {
    const b = db.batch();
    offen.slice(i, i + 400).forEach((d) => b.update(d.ref, { studios: 'all' }));
    await b.commit();
  }
  await vermerk.set({ ts: Date.now(), nachgezogen: offen.length });
  return offen.length;
}
exports.brettNachziehen = region.pubsub.schedule('every 30 minutes').timeZone('Europe/Berlin')
  .onRun(async () => {
    let n = 0;
    for (const f of await alleFirmen()) {
      try { n += await brettNachziehenFirma(f); }
      catch (e) { console.error('Brett nachziehen (' + (f || 'flach') + '):', e.message); }
    }
    if (n) console.log('Brett: ' + n + ' alte Aushänge auf „alle Studios" gesetzt.');
    return null;
  });

/* ══ BESTELLUNG PER MAIL (Runde 137) ══════════════════════════════════
   Aus dem Betrieb, 4.10.2026, auf die Frage, was als Nächstes kommt:
   „Bestellung per Mail" — aus der Materialliste mit einem Knopf eine
   fertige Bestellmail an den Lieferanten, plus Vermerk, wann zuletzt
   bestellt wurde. Zuerst über den bisherigen Absender.

   ── WARUM ÜBER DEN SERVER UND NICHT NUR mailto ──────────────────────
   Die Bestellmail über das Mailprogramm gab es schon (seit Runde 59).
   Was ihr fehlte, ist das Gedächtnis: niemand wusste, ob schon bestellt
   war — zwei Leitungen bestellten dieselben Handtücher, oder keiner.
   Ein mailto weiss nicht, ob es abgeschickt wurde. Dieser Weg schon:
   erst wenn der Versand geklappt hat, steht die Bestellung im Protokoll
   und in der App „zuletzt bestellt am …".

   ── WER, AN WEN ──────────────────────────────────────────────────────
   · Senden darf die Leitung (Chef und Studio-Leitung) — wie die
     Einkaufsliste auch. Eine Studio-Leitung nur für ihre Studios.
   · Empfänger ist AUSSCHLIESSLICH die hinterlegte Lieferantenadresse
     (config/lieferant, setzt der Chef). Keine freie Adresse aus dem
     Aufruf: sonst wäre das ein Versandweg mit unserem Absender an
     beliebige Leute. Dazu höchstens BESTELL_TAGESGRENZE Mails je Betrieb
     und Tag.
   · Antworten gehen an die Person, die bestellt hat (Reply-To), und sie
     bekommt eine Kopie (CC) — das ersetzt den „Gesendet"-Ordner, den
     der Weg über das eigene Mailprogramm hatte.

   ── WAS HINEINKOMMT ─────────────────────────────────────────────────
   Die Positionen kommen aus der Vorschau, so wie die Leitung sie
   gesehen (und vielleicht auf volle Kartons aufgerundet) hat. Was in
   der Vorschau stand, steht in der Mail — nicht eine Liste, die der
   Server inzwischen anders zusammengezählt hätte.

   Ohne eingerichteten Mailversand (SMTP-Geheimnisse) wird nichts
   protokolliert und ehrlich „nicht eingerichtet" gemeldet; die App
   bietet dann das Mailprogramm an. */
const BESTELL_TAGESGRENZE = 10;
const BESTELL_POS_MAX = 100, BESTELL_MENGE_MAX = 100000, BESTELL_NOTIZ_MAX = 600;
const MAIL_MUSTER = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]{2,}$/;

/* Positionen aus dem Aufruf prüfen und in eine saubere Form bringen.
   Wirft bei allem, was nicht passt — lieber eine klare Absage als eine
   Mail, in der „NaN Stück" steht. */
function bestellPositionen(roh, darfStudio) {
  if (!Array.isArray(roh) || !roh.length) {
    throw new functions.https.HttpsError('invalid-argument', 'Es fehlt nichts — es gibt nichts zu bestellen.');
  }
  if (roh.length > BESTELL_POS_MAX) {
    throw new functions.https.HttpsError('invalid-argument',
      'Höchstens ' + BESTELL_POS_MAX + ' Artikel je Bestellung.');
  }
  const ganz = (x) => Number.isInteger(x) && x >= 1 && x <= BESTELL_MENGE_MAX;
  return roh.map((p) => {
    const name = String((p && p.name) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const menge = Number(p && p.menge);
    if (!name || !ganz(menge)) {
      throw new functions.https.HttpsError('invalid-argument',
        'Jeder Artikel braucht einen Namen und eine Menge von 1 bis ' + BESTELL_MENGE_MAX + '.');
    }
    const studios = (Array.isArray(p.studios) ? p.studios : []).slice(0, 30).map((s) => {
      const key = String((s && s.key) || '').trim().slice(0, 60);
      const n = Number(s && s.n);
      if (!key || !ganz(n)) {
        throw new functions.https.HttpsError('invalid-argument', 'Die Aufteilung auf die Studios ist unvollständig.');
      }
      if (!darfStudio(key)) {
        throw new functions.https.HttpsError('permission-denied',
          'Bestellen kannst du nur für deine eigenen Studios.');
      }
      return { key, n };
    });
    return { name, menge, studios };
  });
}

/* Der Text der Mail. Rein rechnerisch — damit ihn der Test ohne Versand
   lesen kann. `namen` bildet Studio-Kennungen auf Namen ab. */
function bestellText(o) {
  const z = [];
  z.push('Guten Tag' + (o.lieferant ? ' ' + o.lieferant : '') + ',');
  z.push('');
  z.push('wir möchten Folgendes bestellen' + (o.kundennr ? ' (Kundennummer ' + o.kundennr + ')' : '') + ':');
  z.push('');
  o.positionen.forEach((p) => z.push('· ' + p.name + ': ' + p.menge + ' Stück'));
  const mitAufteilung = o.positionen.filter((p) => p.studios.length);
  if (mitAufteilung.length) {
    z.push('');
    z.push('Aufteilung auf die Studios:');
    mitAufteilung.forEach((p) => {
      z.push('· ' + p.name + ' – ' + p.studios.map((s) => (o.namen[s.key] || s.key) + ': ' + s.n).join(', '));
    });
  }
  if (o.notiz) { z.push(''); z.push('Anmerkung:'); z.push(o.notiz); }
  z.push('');
  z.push('Vielen Dank und freundliche Grüße');
  if (o.vonName) z.push(o.vonName);
  z.push(o.firmaName);
  if (o.vonMail) {
    z.push('');
    z.push('Antworten auf diese Mail gehen direkt an ' + (o.vonName || o.vonMail) + ' (' + o.vonMail + ').');
  }
  return z.join('\n');
}

/* Dokumentkennung, die rückwärts nach der Zeit sortiert: die neueste
   Bestellung steht vorne. So braucht die Abfrage der Studio-Leitung
   (array-contains-any) weder orderBy noch einen eigenen Index — eine
   Abfrage ohne Sortierung kommt nach Dokumentkennung zurück. */
function bestellKennung(ts) {
  return String(9999999999999 - ts).padStart(13, '0') + '-' + Math.random().toString(36).slice(2, 8);
}

exports.bestellungSenden = region.https.onCall(async (data, context) => {
  const { uid, profil, firma } = await anruferProfil(context);
  const chef = profil.role === 'chef';
  if (!chef && profil.role !== 'leiter') {
    throw new functions.https.HttpsError('permission-denied', 'Bestellen kann die Leitung.');
  }
  if (firma) {
    const abo = await db.collection('firmen').doc(firma).collection('abo').doc('aktuell').get();
    if (abo.exists && aboZugriff(abo.get('status')) !== 'voll') {
      throw new functions.https.HttpsError('failed-precondition',
        'Gerade lässt sich nichts ändern — und damit auch nichts bestellen.');
    }
  }
  const meine = Array.isArray(profil.studioKeys) ? profil.studioKeys : [];
  const positionen = bestellPositionen(data && data.positionen, (k) => chef || meine.indexOf(k) >= 0);
  if (!chef && positionen.some((p) => !p.studios.length)) {
    throw new functions.https.HttpsError('invalid-argument', 'Zu jedem Artikel gehört das Studio, für das er ist.');
  }
  const notiz = String((data && data.notiz) || '').trim().slice(0, BESTELL_NOTIZ_MAX);

  const wurzel = W(firma);
  const lief = (await wurzel.collection('config').doc('lieferant').get()).data() || {};
  const an = String(lief.email || '').trim();
  if (!MAIL_MUSTER.test(an)) {
    throw new functions.https.HttpsError('failed-precondition',
      'Es ist noch kein Lieferant hinterlegt. Das macht die Geschäftsführung unter Material → Einkaufsliste.');
  }

  const seit = Date.now() - 86400000;
  const heute = await wurzel.collection('bestellungen').where('ts', '>', seit).get();
  if (heute.size >= BESTELL_TAGESGRENZE) {
    throw new functions.https.HttpsError('resource-exhausted',
      'Heute sind schon ' + BESTELL_TAGESGRENZE + ' Bestellungen rausgegangen. Weitere bitte über das Mailprogramm.');
  }

  const mailer = getMailer();
  if (!mailer) {
    throw new functions.https.HttpsError('failed-precondition',
      'Der Mailversand ist noch nicht eingerichtet. Öffne die Bestellung stattdessen im Mailprogramm.');
  }

  const studioKeys = [];
  positionen.forEach((p) => p.studios.forEach((s) => { if (studioKeys.indexOf(s.key) < 0) studioKeys.push(s.key); }));
  const namen = {};
  for (const k of studioKeys) namen[k] = await studioName(firma, k);
  const firmaName = await firmaAnzeigeName(firma);
  const vonMail = MAIL_MUSTER.test(String(profil.email || '')) ? String(profil.email) : '';
  const ts = Date.now();
  const kundennr = String(lief.kundennr || '').trim().slice(0, 40);
  const text = bestellText({ lieferant: String(lief.name || '').trim().slice(0, 80), kundennr,
    positionen, namen, notiz, vonName: String(profil.name || ''), vonMail, firmaName });
  const datum = new Date(ts).toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric' });

  try {
    await mailer.sendMail({
      from: '"' + firmaName.replace(/"/g, '') + '" <' + (process.env.MAIL_FROM || process.env.SMTP_USER) + '>',
      to: an,
      cc: vonMail || undefined,
      replyTo: vonMail || undefined,
      subject: 'Bestellung ' + firmaName + ' · ' + datum,
      text
    });
  } catch (e) {
    console.error('Bestellmail gescheitert:', e && e.message);
    throw new functions.https.HttpsError('unavailable',
      'Die Mail ging nicht raus. Bitte später noch einmal — oder über das Mailprogramm.');
  }

  /* Erst NACH dem Versand protokollieren: „zuletzt bestellt" soll nur
     dastehen, wenn die Mail wirklich unterwegs ist. */
  const id = bestellKennung(ts);
  await wurzel.collection('bestellungen').doc(id).set({
    ts, vonUid: uid, vonName: String(profil.name || ''), an,
    lieferant: String(lief.name || ''), positionen, studioKeys,
    notiz, kopieAn: vonMail || null
  });
  return { ok: true, id, ts, an, kopieAn: vonMail || null, artikel: positionen.length };
});

/* ══ KENNZAHLEN JE STUDIO: ERINNERUNG AM MONATSANFANG (Runde 138) ═════
   Aus dem Betrieb, 4.10.2026, auf den Vorschlag „am Monatsersten zwei
   Zahlen eintragen, eine Minute im Monat, eine Erinnerung kommt aufs
   Handy": „geht fit".

   Am 1. und noch einmal am 4. um 9:55 Uhr: wer ein Studio leitet, für
   das die Zahlen des Vormonats noch fehlen, bekommt eine Push-Nachricht
   mit genau diesen Studios. Ein Studio ohne aktive Studioleitung fällt
   der Geschäftsführung zu — sonst erinnerte niemand daran. Hat die
   Leitung eingetragen, kommt am 4. nichts mehr. Geschlossene Studios
   zählen nicht. Wer Aufgaben-Meldungen am Gerät abgeschaltet hat, bekommt
   auch diese nicht (willHaben 'todos').
   Nur über alleFirmen(), wie jeder geplante Lauf. */
function kennzahlMonatVor(jetzt) {
  const t = berlinDatum(jetzt);          // 'JJJJ-MM-TT' in Berliner Zeit
  let j = +t.slice(0, 4), m = +t.slice(5, 7) - 1;
  if (m === 0) { m = 12; j -= 1; }
  return j + '-' + String(m).padStart(2, '0');
}
/* Wer bekommt welche Studios genannt? Rein rechnerisch, damit es der
   Test ohne Datenbank prüfen kann. studios: { key: name }, vorhanden:
   Set der Studios mit Eintrag, nutzer: [{ uid, role, aktiv, studioKeys }]. */
function kennzahlEmpfaenger(studios, vorhanden, nutzer) {
  const fehlen = Object.keys(studios).filter((k) => !vorhanden.has(k));
  const aus = {};
  const dazu = (uid, k) => { (aus[uid] = aus[uid] || []).push(studios[k]); };
  fehlen.forEach((k) => {
    const leitung = (nutzer || []).filter((u) => u && u.aktiv !== false && u.role === 'leiter' &&
      Array.isArray(u.studioKeys) && u.studioKeys.indexOf(k) >= 0);
    if (leitung.length) leitung.forEach((u) => dazu(u.uid, k));
    else (nutzer || []).filter((u) => u && u.aktiv !== false && u.role === 'chef').forEach((u) => dazu(u.uid, k));
  });
  return aus;
}
const MONATSNAMEN = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August',
  'September', 'Oktober', 'November', 'Dezember'];
async function kennzahlenErinnernFirma(firma, jetzt) {
  const monat = kennzahlMonatVor(jetzt);
  const wurzel = W(firma);
  /* Nur, wer die Kennzahlen benutzt (Runde 141). Sonst bekäme jede
     Studioleitung jedes Betriebs am Monatsersten eine Aufforderung für
     eine Ansicht, die dort nie jemand geöffnet hat — für einen Betrieb,
     der danach nicht gefragt hat, ist das Lärm. Benutzt heisst: es gibt
     schon einen Eintrag. */
  const benutzt = await wurzel.collection('kennzahlen').limit(1).get();
  if (benutzt.empty) return 0;
  let studios = {};
  try {
    const cfg = (await wurzel.collection('config').doc('studios').get()).data() || {};
    (Array.isArray(cfg.liste) ? cfg.liste : []).forEach((x) => {
      if (x && x.id && x.aktiv !== false) studios[x.id] = x.name || x.id;
    });
  } catch (e) { /* Rückfall unten */ }
  if (!Object.keys(studios).length) studios = await alleStudios(firma);
  if (!Object.keys(studios).length) return 0;
  const snap = await wurzel.collection('kennzahlen').where('monat', '==', monat).get();
  const vorhanden = new Set(snap.docs.map((d) => d.get('studioKey')));
  const us = await db.collection('users').get();
  const nutzer = [];
  us.forEach((doc) => {
    const d = doc.data() || {};
    if (gehoertZu(d, firma)) nutzer.push({ uid: doc.id, role: d.role, aktiv: d.aktiv, studioKeys: d.studioKeys });
  });
  const wem = kennzahlEmpfaenger(studios, vorhanden, nutzer);
  const name = MONATSNAMEN[+monat.slice(5, 7) - 1];
  let gesendet = 0;
  for (const uid of Object.keys(wem)) {
    const liste = wem[uid];
    const tokens = await collectTokens((d) => d.uid === uid && willHaben(d, 'todos'), null, firma);
    await sendPush(tokens, '📊 Kennzahlen ' + name,
      'Bitte Mitglieder und Kündigungen eintragen: ' + liste.join(', ') +
      '. Verwaltung → Kennzahlen, dauert eine Minute.', null, 'chef');
    gesendet += tokens.length;
  }
  return gesendet;
}
exports.kennzahlenErinnern = region
  .runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('55 9 1,4 * *')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    const jetzt = Date.now();
    for (const firma of await alleFirmen()) {
      try {
        const n = await kennzahlenErinnernFirma(firma, jetzt);
        if (n) console.log('Kennzahlen erinnert (' + (firma || 'flach') + '): ' + n + ' Geräte');
      } catch (e) { console.error('Kennzahlen erinnern (' + (firma || 'flach') + '):', e.message); }
    }
    return null;
  });

/* ══════════════════════════════════════════════════════════════════════
   STUDIO-GEHIRN

   Aus dem Betrieb, 17.10.2026:
     „ich kann dir aber auch zugriff auf github geben das du zugriff auf
      studio chat hast … und wir nutzen es darüber"

   Das Studio-Gehirn ist ein eigener kleiner Server (Cloudflare Worker,
   Wissen in einer eigenen Datenbank, dieselbe KI auch für WhatsApp).
   StudioChat stellt die Frage nur weiter und zeigt die Antwort.

   ── WARUM ÜBER EINE FUNCTION UND NICHT DIREKT AUS DEM BROWSER ───────
   Der Worker will einen Schlüssel (STUDIO_GEHIRN_KEY). Stünde er in der
   App, stünde er in einem ÖFFENTLICHEN Repository. Hier liegt er in
   functions/.env, kommt aus den GitHub-Secrets — und die Function prüft
   vorher, wer fragt: angemeldet, freigegeben, und Körperformen. Andere
   Firmen derselben Datenbank sehen den Bereich nicht und kommen auch
   über einen nachgebauten Aufruf nicht hinein.

   ── WAS NICHT HIER LIEGT ────────────────────────────────────────────
   Keine Fragen, keine Antworten in Firestore. Der Verlauf liegt beim
   Gehirn (Leitstand, mit Löschfrist). So landet er auch nicht im
   nächtlichen Vollexport unter sicherung/.
   ══════════════════════════════════════════════════════════════════════ */
const GEHIRN_FIRMEN = ['koerperformen'];
const GEHIRN_URL_STANDARD = 'https://studio-gehirn.semihgedik2006.workers.dev';
const GEHIRN_TEXT_MAX = 2000;
const GEHIRN_TAGESGRENZE = 300;

/* null = flache Datenbank ohne Mandanten: das ist Körperformen selbst. */
function gehirnErlaubt(firma) {
  return firma === null || firma === undefined || GEHIRN_FIRMEN.indexOf(firma) >= 0;
}

/* Was an den Worker geht. Nur Name und Studio, keine Mailadresse, keine
   Kennung — mehr braucht der Leitstand nicht, um nachzufragen. */
function gehirnAuftrag(daten, profil) {
  const art = (daten || {}).art === 'idee' ? 'idee' : 'frage';
  const text = String((daten || {}).text || '').trim().slice(0, GEHIRN_TEXT_MAX);
  const p = profil || {};
  const studio = String(p.studio || (Array.isArray(p.studios) && p.studios[0]) || '').slice(0, 60);
  const name = String(p.name || 'Unbekannt').slice(0, 60);
  /* Vorname und Ton (20.10.2026, „einen lockereren ton das die ki
     lebendig wirkt"): der Ton kommt vom Gerät (wählbar), nur „sachlich"
     oder „locker". */
  const vorname = name.split(' ')[0].slice(0, 30);
  const ton = (daten || {}).ton === 'sachlich' ? 'sachlich' : 'locker';
  /* Runde 217 (23.10.2026, „er soll mehr integration haben"): die Lage
     aus der App — nur, was die Person dort ohnehin sieht; das Gerät baut
     sie aus seinen eigenen Daten. Geht nur ins Gespräch mit der KI, der
     Worker speichert sie nicht. Höchstens 9000 Zeichen. */
  const lage = typeof (daten || {}).lage === 'string' ? daten.lage.slice(0, 9000) : '';
  const body = art === 'idee' ? { text, name, studio } : Object.assign({ frage: text, name, studio, vorname, ton }, lage ? { lage } : {});
  return { art, text, body };
}

exports.gehirnFrage = region
  .runWith({ timeoutSeconds: 60, memory: '256MB' })
  .https.onCall(async (data, context) => {
    const { profil } = await anruferProfil(context);
    const firma = await firmaVonProfil(profil);
    if (!gehirnErlaubt(firma)) {
      throw new functions.https.HttpsError('permission-denied',
        'Formi ist für diesen Betrieb nicht eingerichtet.');
    }
    const auftrag = gehirnAuftrag(data, profil);
    if (!auftrag.text) {
      throw new functions.https.HttpsError('invalid-argument', 'Bitte zuerst eine Frage eingeben.');
    }
    return gehirnFrageAusfuehren(auftrag, firma);
  });

/* Der Weg zum Worker — von gehirnFrage und (seit 19.10.2026, „nur einen
   knopf") von gehirnAktion, wenn die KI den Satz als Frage erkennt. */
async function gehirnFrageAusfuehren(auftrag, firma) {
    const schluessel = process.env.STUDIO_GEHIRN_KEY || '';
    if (!schluessel) {
      throw new functions.https.HttpsError('failed-precondition',
        'Formi ist noch nicht verbunden (STUDIO_GEHIRN_KEY fehlt in den GitHub-Secrets).');
    }
    await tagesGrenze('gehirnFrage', GEHIRN_TAGESGRENZE, firma);
    const url = (process.env.GEHIRN_URL || GEHIRN_URL_STANDARD).replace(/\/+$/, '') + '/api/' + auftrag.art;
    let antwort, json;
    try {
      antwort = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-studio-key': schluessel },
        body: JSON.stringify(auftrag.body)
      });
      json = await antwort.json().catch(() => ({}));
    } catch (e) {
      console.error('gehirnFrage: nicht erreichbar', e && e.message);
      throw new functions.https.HttpsError('unavailable', 'Formi ist gerade nicht erreichbar. Bitte gleich noch einmal.');
    }
    if (!antwort.ok) {
      console.error('gehirnFrage HTTP ' + antwort.status + ':', JSON.stringify(json).slice(0, 300));
      if (antwort.status === 429) {
        throw new functions.https.HttpsError('resource-exhausted', json.fehler || 'Für heute ist die Grenze erreicht. Morgen geht es weiter.');
      }
      throw new functions.https.HttpsError('internal', 'Formi hat nicht geantwortet (' + antwort.status + ').');
    }
    if (auftrag.art === 'idee') return { ok: true };
    return {
      antwort: String(json.antwort || '').slice(0, 6000),
      abgedeckt: !!json.abgedeckt,
      offen: json.offenId || null,
      /* „Woher weiß ich das?" und „Gelernt!" (20.10.2026) */
      quellen: (Array.isArray(json.quellen) ? json.quellen : []).slice(0, 3).map(q => ({
        thema: String((q && q.thema) || '').slice(0, 120), auszug: String((q && q.auszug) || '').slice(0, 400), gelernt: !!(q && q.gelernt)
      })).filter(q => q.thema),
      /* Für den Daumen unter der Antwort (20.10.2026). */
      nachricht: Number(json.nachrichtId) > 0 ? Number(json.nachrichtId) : null,
      /* Runde 217: worauf die Antwort beruht (wissen/app/allgemein/unsicher). */
      grundlage: ['wissen', 'app', 'allgemein', 'unsicher'].indexOf(json.grundlage) >= 0 ? json.grundlage : null,
      /* Runde 229: wie Formi sich bei der Antwort fühlt — für das Gesicht. */
      stimmung: ['freut', 'begeistert', 'stolz', 'staunt', 'mitfuehlend', 'verwirrt', 'ernst', 'ruhig'].indexOf(json.stimmung) >= 0 ? json.stimmung : null
    };
}

/* ── Daumen unter einer Antwort (20.10.2026) ────────────────────────
   Aus dem Betrieb: „muss ich jetzt hoffen das ich und das team 500
   verschiedene fragen stellt". Ein Daumen hoch ist ein geprüftes
   Beispiel fürs eigene Training; Daumen runter geht als offene Frage an
   Semih. Der Name kommt aus dem Profil, nicht aus dem Aufruf — der
   Worker lässt nur die eigene Antwort bewerten. */
function gehirnBewertungPruefen(daten) {
  const d = daten || {};
  const wert = Number(d.wert);
  const nachricht = Number(d.nachricht);
  if (!(wert === 1 || wert === -1)) return null;
  if (!Number.isInteger(nachricht) || nachricht <= 0) return null;
  return { wert, nachricht };
}

/* ── Erinnerungen (20.10.2026) ──────────────────────────────────────
   Aus der Ideenliste („mach alles davon"): „erinner mich um 18 Uhr an
   die Wäsche" kommt als Push. Gespeichert unter firmen/<f>/
   gehirnErinnerungen — NUR der Server liest und schreibt dort (Regel
   „false" in beiden Welten). So braucht es keine Abfrage über alle
   privat-Bereiche hinweg und keinen eigenen Index. Höchstens 20 offene
   je Person, höchstens 7 Tage im Voraus, Text höchstens 140 Zeichen. */
const GEHIRN_ERINNERUNG_MAX = 20;
function gehirnErinnerungPruefen(daten, jetzt) {
  const d = daten || {};
  const text = String(d.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  const wann = Number(d.wann);
  if (!text || !Number.isFinite(wann)) return null;
  if (wann < jetzt + 30000 || wann > jetzt + 7 * 86400000) return null;
  return { text, wann: Math.round(wann) };
}
exports.gehirnErinnerung = region
  .runWith({ timeoutSeconds: 30, memory: '256MB' })
  .https.onCall(async (data, context) => {
    const { profil, uid } = await anruferProfil(context);
    const firma = await firmaVonProfil(profil);
    if (!gehirnErlaubt(firma)) throw new functions.https.HttpsError('permission-denied', 'Formi ist für diesen Betrieb nicht eingerichtet.');
    const sammlung = W(firma).collection('gehirnErinnerungen');
    const ich = uid || (context.auth && context.auth.uid);
    if ((data || {}).art === 'weg') {
      const id = String((data || {}).id || '').slice(0, 60);
      if (!id) throw new functions.https.HttpsError('invalid-argument', 'Welche Erinnerung?');
      const ref = sammlung.doc(id); const doc = await ref.get();
      if (!doc.exists || doc.data().uid !== ich) throw new functions.https.HttpsError('not-found', 'Diese Erinnerung gibt es nicht (mehr).');
      await ref.delete();
      return { ok: true };
    }
    const e = gehirnErinnerungPruefen(data, Date.now());
    if (!e) throw new functions.https.HttpsError('invalid-argument', 'Die Zeit muss in der Zukunft liegen, höchstens 7 Tage — und es braucht einen Text.');
    const offen = await sammlung.where('uid', '==', ich).get();
    if (offen.size >= GEHIRN_ERINNERUNG_MAX) throw new functions.https.HttpsError('resource-exhausted', 'Du hast schon ' + GEHIRN_ERINNERUNG_MAX + ' offene Erinnerungen.');
    const ref = await sammlung.add({ uid: ich, text: e.text, faellig: e.wann, erstellt: Date.now() });
    return { id: ref.id, wann: e.wann };
  });
async function gehirnErinnerungenFirma(firma, jetzt) {
  const snap = await W(firma).collection('gehirnErinnerungen').where('faellig', '<=', jetzt).limit(100).get();
  let n = 0;
  for (const doc of snap.docs) {
    const e = doc.data() || {};
    try {
      const tokens = await collectTokens((d) => d.uid === e.uid, null, firma);
      await sendPush(tokens, '⏰ Erinnerung', String(e.text || ''), 'formi', 'gehirn');
      n++;
    } catch (err) { console.error('Erinnerung ' + doc.id + ':', err.message); }
    await doc.ref.delete().catch(() => {});
  }
  return n;
}
exports.gehirnErinnerungenSenden = region
  .runWith({ timeoutSeconds: 120, memory: '256MB' })
  .pubsub.schedule('every 5 minutes')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    const jetzt = Date.now();
    /* alleFirmen(): angelegt wird unter W(firmaVonProfil) — das ist
       flach nur, wenn es gar keine Firmen-Sammlung gibt, und genau dann
       liefert alleFirmen() [null]. */
    for (const firma of await alleFirmen()) {
      try {
        const n = await gehirnErinnerungenFirma(firma, jetzt);
        if (n) console.log('Erinnerungen gesendet (' + (firma || 'flach') + '): ' + n);
      } catch (e) { console.error('Erinnerungen (' + (firma || 'flach') + '):', e.message); }
    }
    return null;
  });

/* ── Übergabe in Stichpunkte fassen (20.10.2026) ────────────────────
   „Übergabe diktieren → saubere Stichpunkte". Die KI bekommt nur den
   Text der Übergabe — keine Namen aus dem Profil, keine Daten der App. */
function gehirnStichpunkteText(roh) {
  const zeilen = String(roh || '').split(/\n+/).map(z => z.replace(/^[\s•*\-–]+/, '').trim()).filter(Boolean).slice(0, 8);
  return zeilen.map(z => '• ' + z.slice(0, 120)).join('\n').slice(0, 700);
}
/* Formi beibringen (Runde 312, 8.12.2026): aus einer gesprochenen
   Erklärung („ähm, also zuerst …") nummerierte Schritte. Höchstens 15
   Schritte, je Zeile 220 Zeichen, zusammen 4000 Zeichen; das Thema
   höchstens 80 Zeichen. Leer, wenn nichts Brauchbares kam. */
function gehirnAnleitungText(roh) {
  const zeilen = String(roh || '').split(/\n+/).map(z => z.replace(/^[\s•*\-–]+/, '').trim()).filter(Boolean).slice(0, 18);
  let n = 0;
  return zeilen.map(z => {
    if (/^(wichtig|achtung|hinweis)\s*:/i.test(z)) return z.slice(0, 220);
    n += 1;
    return n + '. ' + z.replace(/^\d+\s*[.)]\s*/, '').slice(0, 220);
  }).join('\n').slice(0, 4000);
}
function gehirnAnleitungThema(roh) {
  return String(roh || '').replace(/[\r\n]+/g, ' ').replace(/^[„"']+|[“"']+$/g, '').trim().slice(0, 80);
}
exports.gehirnUmformen = region
  .runWith({ timeoutSeconds: 60, memory: '256MB' })
  .https.onCall(async (data, context) => {
    const { profil } = await anruferProfil(context);
    const firma = await firmaVonProfil(profil);
    if (!gehirnErlaubt(firma)) throw new functions.https.HttpsError('permission-denied', 'Formi ist für diesen Betrieb nicht eingerichtet.');
    if ((data || {}).art === 'anleitung') {
      const lang = String((data || {}).text || '').trim().slice(0, 5000);
      if (lang.length < 20) throw new functions.https.HttpsError('invalid-argument', 'Kein Text.');
      await tagesGrenze('gehirnUmformen', 200, firma);
      const thema = String((data || {}).thema || '').trim().slice(0, 120);
      const sysA = 'Du machst aus einer gesprochenen Erklärung eine klare Schritt-für-Schritt-Anleitung für Mitarbeiter eines EMS-Studios. ' +
        'Schreibe auf Deutsch höchstens 15 kurze Schritte, je ein Satz mit höchstens 25 Wörtern, jeder in einer eigenen Zeile, ohne Nummern. ' +
        'Nichts erfinden, nichts weglassen, was man tun muss; Füllwörter, Wiederholungen und Versprecher weg. ' +
        'Warnungen als eigene Zeile, die mit „Wichtig:" beginnt. Keine Kundennamen und keine Gesundheitsdetails übernehmen. ' +
        'Dazu ein kurzes Thema mit höchstens 8 Wörtern. Antworte NUR mit JSON: {"thema":"…","text":"Schritt\nSchritt"}';
      let rohA = null;
      try { rohA = await kiJson(sysA, (thema ? 'Thema: ' + thema + '\n\n' : '') + lang, process.env.GEMINI_API_KEY || ''); } catch (e) { console.error('gehirnUmformen (Anleitung):', e.message); }
      const neuA = gehirnAnleitungText(rohA && rohA.text);
      if (!neuA) throw new functions.https.HttpsError('unavailable', 'Das hat gerade nicht geklappt — dein Text bleibt, wie er ist.');
      return { text: neuA, thema: gehirnAnleitungThema(rohA && rohA.thema) };
    }
    const text = String((data || {}).text || '').trim().slice(0, 1500);
    if (!text) throw new functions.https.HttpsError('invalid-argument', 'Kein Text.');
    await tagesGrenze('gehirnUmformen', 200, firma);
    const system = 'Du fasst eine Übergabe-Notiz für die nächste Schicht eines EMS-Fitnessstudios zusammen. ' +
      'Schreibe 2 bis 6 kurze Stichpunkte auf Deutsch, je höchstens 12 Wörter, jeder in einer eigenen Zeile. Nichts erfinden, nichts weglassen, was zu tun ist. ' +
      'Keine Kundennamen und keine Gesundheitsdetails übernehmen. Antworte NUR mit JSON: {"text":"Zeile 1\nZeile 2"}';
    let roh = null;
    try { roh = await kiJson(system, text, process.env.GEMINI_API_KEY || ''); } catch (e) { console.error('gehirnUmformen:', e.message); }
    const neu = gehirnStichpunkteText(roh && roh.text);
    if (!neu) throw new functions.https.HttpsError('unavailable', 'Das hat gerade nicht geklappt — die Übergabe bleibt, wie sie ist.');
    return { text: neu };
  });

/* ── Defekt mit Foto (20.10.2026) ───────────────────────────────────
   Das Foto geht an den Worker (Workers AI, Bild nur gelesen, nicht
   gespeichert) und kommt als Gerät + Beschreibung zurück. Die App bittet,
   nur das Gerät zu fotografieren. Gemeldet wird danach im normalen
   Defekt-Weg — mit Vorschau. */
exports.gehirnFoto = region
  .runWith({ timeoutSeconds: 60, memory: '512MB' })
  .https.onCall(async (data, context) => {
    const { profil } = await anruferProfil(context);
    const firma = await firmaVonProfil(profil);
    if (!gehirnErlaubt(firma)) throw new functions.https.HttpsError('permission-denied', 'Formi ist für diesen Betrieb nicht eingerichtet.');
    const bild = String((data || {}).bild || '');
    if (!/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(bild) || bild.length > 900000) throw new functions.https.HttpsError('invalid-argument', 'Das Foto ist zu gross oder kein Bild.');
    const geraete = (Array.isArray((data || {}).geraete) ? data.geraete : []).map(x => String(x || '').slice(0, 60)).filter(Boolean).slice(0, 40);
    const schluessel = process.env.STUDIO_GEHIRN_KEY || '';
    if (!schluessel) throw new functions.https.HttpsError('failed-precondition', 'Formi ist noch nicht verbunden.');
    await tagesGrenze('gehirnFoto', 100, firma);
    let antwort, json;
    try {
      antwort = await fetch((process.env.GEHIRN_URL || GEHIRN_URL_STANDARD).replace(/\/+$/, '') + '/api/bild', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-studio-key': schluessel }, body: JSON.stringify({ bild, geraete })
      });
      json = await antwort.json().catch(() => ({}));
    } catch (e) { throw new functions.https.HttpsError('unavailable', 'Formi ist gerade nicht erreichbar.'); }
    if (!antwort.ok) throw new functions.https.HttpsError('unavailable', String(json.fehler || 'Das Foto konnte ich nicht lesen.').slice(0, 160));
    return { geraet: String(json.geraet || '').slice(0, 80), text: String(json.text || '').slice(0, 400) };
  });

/* ── Formi sieht Bilder (05.11.2026) ────────────────────────────────
   Aus dem Betrieb: „am aller wichtigsten finde ich auch die bild
   erkennung das man ihm jegliche bilder schicken könnte und er antwortet
   drauf und sagt was er sieht". Auf die Rückfragen: Personen und Atteste
   darf Formi ansehen („ne er kann das schon annehmen"), schicken dürfen
   alle mit einer Grenze, und aus dem Bild darf Formi etwas anlegen —
   aber erst, wenn man es bestätigt.

   Das Bild wird nur angesehen, nirgends gespeichert. Erst Gemini (sieht
   am besten), dann der Worker (/api/bild, Workers AI, kostenlos). Was
   Formi vorschlägt, läuft durch dieselbe Prüfung wie jeder Satz
   (gehirnBefehlPruefen) und kommt als Vorschau zurück — gespeichert
   wird in der App erst mit dem Druck auf den Knopf. */
const GEHIRN_BILD_GRENZE = 150;       // je Firma und Tag
const GEHIRN_BILD_PERSON = 25;        // je Person und Tag
const GEHIRN_BILD_MAX = 900000;       // Zeichen der data-URL (~650 KB)
const GEHIRN_BILD_AKTIONEN = ['defekt', 'material', 'aufgabe', 'uebergabe', 'erinnerung', 'idee'];
const GEHIRN_BILD_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/;

/* Der Systemtext. Rein rechnerisch (__intern). */
function gehirnBildSystem(o) {
  const rolle = o.rolle, namen = o.namen || {}, erlaubt = o.erlaubt || [];
  const verwaltet = rolle === 'chef' || rolle === 'leiter';
  const heute = o.heute || tagBerlin(new Date());
  const locker = o.ton !== 'sachlich';
  return (
    'Du bist ' + gehirnKurz(o.formiName || 'Formi', 30) + ', die KI in der App StudioChat eines EMS-Fitnessstudios. ' +
    gehirnKurz(o.name, 40) + ' (' + (rolle === 'chef' ? 'Geschäftsführung' : (rolle === 'leiter' ? 'Studioleitung' : 'Mitarbeiter')) + ') zeigt dir ein Bild. ' +
    'Heute ist ' + heute + ' (Europe/Berlin). ' +
    'Sag auf Deutsch, was du auf dem Bild siehst, und beantworte die Frage dazu, wenn eine dabei ist — in 2 bis 5 Sätzen, ' +
    (locker ? 'locker wie ein Kollege, der daneben steht. ' : 'sachlich und knapp. ') +
    'Steht Text auf dem Bild (Zettel, Display, Fehlermeldung, Etikett), lies das Wichtige wörtlich ab. ' +
    'Erfinde nichts: Was du nicht sicher erkennst, nennst du unsicher ("sieht aus wie …"). Keine Diagnosen, keine Medikamente. ' +
    'Passt zum Bild GENAU EINE Sache, die man in der App eintragen würde, schlage sie als "aktion" vor, sonst null. Möglich: ' +
    '{"typ":"defekt","geraet":"Name des Geräts","text":"was kaputt aussieht","studio":"Studioname oder leer"}; ' +
    '{"typ":"material","artikel":"Stichwort","ist":Zahl oder null,"fehlt":Zahl oder null,"studio":"Studioname oder leer"}; ' +
    (verwaltet ? '{"typ":"aufgabe","titel":"...","text":"...","schritte":["..."],"frist":"YYYY-MM-DD oder leer","studios":["Studioname" oder "alle"]}; ' : '') +
    '{"typ":"uebergabe","text":"Notiz an die nächste Schicht","studio":"Studioname oder leer"}; ' +
    '{"typ":"erinnerung","wann":"YYYY-MM-DDTHH:MM","text":"woran"} (nur wenn ein Termin auf dem Bild steht und die Person erinnert werden will); ' +
    '{"typ":"idee","text":"..."}. ' +
    'Ein Vorschlag wird erst gespeichert, wenn die Person ihn bestätigt — schlage nur vor, was wirklich naheliegt. ' +
    'In eine Aktion kommen keine Kundennamen und keine Gesundheitsdetails. ' +
    'Studios nur aus dieser Liste: ' + JSON.stringify(erlaubt.map(k => namen[k]).filter(Boolean)) + '. ' +
    'Antworte NUR mit JSON: {"antwort":"...","aktion":{...} oder null,"stimmung":"freut"|"staunt"|"verwirrt"|"mitfuehlend"|"ruhig"}' +
    gehirnKontextText(o.kontext) +
    gehirnVerlaufText(o.verlauf));
}

/* Antwort der KI prüfen: Text kürzen, Aktion nur aus der Liste und nur,
   wenn sie die normale Prüfung besteht. Rein rechnerisch (__intern). */
function gehirnBildErgebnis(roh, namen, erlaubt, rolle, heute) {
  const r = roh && typeof roh === 'object' ? roh : {};
  const antwort = String(r.antwort || r.text || '').replace(/\s+\n/g, '\n').trim().slice(0, 1500);
  let vorschlag = null;
  const a = r.aktion && typeof r.aktion === 'object' ? r.aktion : null;
  if (a && GEHIRN_BILD_AKTIONEN.indexOf(a.typ) >= 0) {
    const g = gehirnBefehlPruefen(a, namen, erlaubt, rolle, heute);
    if (g && GEHIRN_BILD_AKTIONEN.indexOf(g.typ) >= 0) vorschlag = g;
  }
  const stimmung = ['freut', 'staunt', 'verwirrt', 'mitfuehlend', 'ruhig'].indexOf(r.stimmung) >= 0 ? r.stimmung : null;
  return { antwort, vorschlag, stimmung };
}

/* Der Worker als Ersatz. Ab Worker 2.29 beschreibt /api/bild mit
   art:"frei" das ganze Bild; ein älterer Worker kennt nur Geräte und
   liefert {geraet, text} — auch das ist eine Antwort. */
async function gehirnBildWorker(bild, frage, geraete) {
  const schluessel = process.env.STUDIO_GEHIRN_KEY || '';
  if (!schluessel) throw new Error('STUDIO_GEHIRN_KEY fehlt');
  const r = await fetch((process.env.GEHIRN_URL || GEHIRN_URL_STANDARD).replace(/\/+$/, '') + '/api/bild', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-studio-key': schluessel },
    body: JSON.stringify({ bild, geraete, frage, art: 'frei' })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(String(j.fehler || ('Studio-Gehirn ' + r.status)).slice(0, 160));
  if (j.antwort) return { antwort: j.antwort, aktion: j.aktion || null, stimmung: j.stimmung || null };
  if (j.text) {
    return { antwort: (j.geraet ? 'Ich sehe ' + j.geraet + '. ' : '') + j.text,
      aktion: j.geraet ? { typ: 'defekt', geraet: j.geraet, text: j.text } : null };
  }
  throw new Error('Auf dem Bild konnte ich nichts erkennen.');
}

exports.gehirnBild = region
  .runWith({ timeoutSeconds: 60, memory: '512MB' })
  .https.onCall(async (data, context) => {
    const { profil } = await anruferProfil(context);
    const firma = await firmaVonProfil(profil);
    if (!gehirnErlaubt(firma)) throw new functions.https.HttpsError('permission-denied', 'Formi ist für diesen Betrieb nicht eingerichtet.');
    const d = data || {};
    const bild = String(d.bild || '');
    if (!GEHIRN_BILD_RE.test(bild) || bild.length > GEHIRN_BILD_MAX) {
      throw new functions.https.HttpsError('invalid-argument', 'Das Bild ist zu gross oder kein Bild.');
    }
    const frage = String(d.text || '').replace(/\s+/g, ' ').trim().slice(0, 1000);
    await tagesGrenze('gehirnBild', GEHIRN_BILD_GRENZE, firma);
    /* Je Person: der Zähler heisst nach der Nutzerkennung, damit eine
       Person nicht das ganze Kontingent des Betriebs aufbraucht. */
    const uid = String((context.auth && context.auth.uid) || 'x').replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
    try { await tagesGrenze('gehirnBild_' + uid, GEHIRN_BILD_PERSON, firma); }
    catch (e) {
      throw new functions.https.HttpsError('resource-exhausted', 'Für heute hast du ' + GEHIRN_BILD_PERSON + ' Bilder geschickt — morgen geht es weiter.');
    }
    const rolle = profil.role;
    const namen = await alleStudios(firma);
    const erlaubt = rolle === 'chef'
      ? Object.keys(namen)
      : (Array.isArray(profil.studioKeys) ? profil.studioKeys : []).filter(k => namen[k]);
    const heute = tagBerlin(new Date());
    const system = gehirnBildSystem({ rolle, namen, erlaubt, name: profil.name, heute,
      ton: d.ton === 'sachlich' ? 'sachlich' : 'locker', formiName: d.formiName, kontext: d.kontext, verlauf: d.verlauf });
    const nutzer = frage ? 'Meine Frage zum Bild: ' + frage : 'Was siehst du auf dem Bild?';
    const apiKey = process.env.GEMINI_API_KEY || '';
    let roh = null, geminiFehler = null;
    if (apiKey && Date.now() >= _geminiAusBis) {
      try { roh = await geminiJson(system, nutzer, apiKey, bild); }
      catch (e) {
        geminiFehler = e;
        if ([401, 402, 403].indexOf(e.status) >= 0) _geminiAusBis = Date.now() + 30 * 60000;
      }
    }
    if (!roh || !(roh.antwort || roh.text)) {
      const geraete = (Array.isArray(d.kontext && d.kontext.geraete) ? d.kontext.geraete : []).map(x => String(x || '').slice(0, 60)).filter(Boolean).slice(0, 40);
      try { roh = await gehirnBildWorker(bild, frage, geraete); }
      catch (e) {
        console.error('gehirnBild: Ersatz', e && e.message, geminiFehler && geminiFehler.message);
        throw new functions.https.HttpsError('unavailable', 'Das Bild konnte ich gerade nicht ansehen. Bitte gleich noch einmal.');
      }
    }
    const erg = gehirnBildErgebnis(roh, namen, erlaubt, rolle, heute);
    if (!erg.antwort) throw new functions.https.HttpsError('unavailable', 'Auf dem Bild konnte ich nichts erkennen.');
    return erg;
  });

/* Runde 278: Die Stimm-Function (gehirnStimme, 20.10.2026) ist entfernt —
   aus dem Betrieb (24.10.2026): „das vor lesen ist auch unnötig". Die App
   ruft sie seit Runde 263 nicht mehr auf; mit --force räumt der Deploy sie
   ab. Der Pfad /api/stimme im Worker bleibt bis zu dessen nächster
   Auslieferung stehen, ohne Aufrufer. */

exports.gehirnBewerten = region
  .runWith({ timeoutSeconds: 30, memory: '256MB' })
  .https.onCall(async (data, context) => {
    const { profil } = await anruferProfil(context);
    const firma = await firmaVonProfil(profil);
    if (!gehirnErlaubt(firma)) {
      throw new functions.https.HttpsError('permission-denied',
        'Formi ist für diesen Betrieb nicht eingerichtet.');
    }
    const b = gehirnBewertungPruefen(data);
    if (!b) throw new functions.https.HttpsError('invalid-argument', 'Diese Bewertung verstehe ich nicht.');
    const schluessel = process.env.STUDIO_GEHIRN_KEY || '';
    if (!schluessel) throw new functions.https.HttpsError('failed-precondition', 'Formi ist noch nicht verbunden.');
    await tagesGrenze('gehirnBewerten', GEHIRN_TAGESGRENZE, firma);
    const name = String((profil || {}).name || 'Unbekannt').slice(0, 60);
    let antwort, json;
    try {
      antwort = await fetch((process.env.GEHIRN_URL || GEHIRN_URL_STANDARD).replace(/\/+$/, '') + '/api/bewertung', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-studio-key': schluessel },
        body: JSON.stringify({ nachrichtId: b.nachricht, wert: b.wert, name })
      });
      json = await antwort.json().catch(() => ({}));
    } catch (e) {
      throw new functions.https.HttpsError('unavailable', 'Formi ist gerade nicht erreichbar.');
    }
    if (!antwort.ok || !json.ok) {
      console.error('gehirnBewerten HTTP ' + antwort.status + ':', JSON.stringify(json).slice(0, 200));
      throw new functions.https.HttpsError('failed-precondition', json.fehler || 'Die Bewertung kam nicht an.');
    }
    return { ok: true, wert: b.wert, offen: json.offenId || null };
  });

/* ══════════════════════════════════════════════════════════════════════
   STUDIO-GEHIRN, RUNDE 150: ANLEGEN LASSEN UND LAGEBERICHT

   Aus dem Betrieb, 18.10.2026: „sachen auch anlegen … für die chefs und
   das dann zusammenfasst das die chefs und ich wissen was abgeht".
   Auf die Rückfragen: Vorschlag + Bestätigen; Bericht täglich und
   montags, in der App und per Mail.

   ── WARUM GEMINI UND NICHT DER WORKER ───────────────────────────────
   Für beides braucht es Daten AUS StudioChat (Studios, offene Aufgaben)
   und eine Antwort in fester Form. Der Worker kennt die App nicht; der
   Gemini-Schlüssel liegt hier schon (marketingChat). Der Worker liefert
   nur seine eigenen Zahlen (/api/bericht).

   ── WAS DIE KI NICHT DARF ───────────────────────────────────────────
   Nichts anlegen. gehirnAktion gibt einen VORSCHLAG zurück; die App
   füllt damit das normale Formular, und erst der Mensch drückt dort
   „erstellen" — mit seinen eigenen Rechten. Studios, die die Person
   nicht verwalten darf, fallen hier schon heraus.
   ══════════════════════════════════════════════════════════════════════ */
const GEHIRN_AKTION_GRENZE = 400;
const DATUM_RE = /^\d{4}-\d{2}-\d{2}$/;

/* Reihenfolge der Modelle: fällt eines aus (Kontingent, Überlast, nicht
   verfügbar), versucht es das nächste. Am 18.10.2026 kam „Anlegen
   lassen" live nur mit „Die KI hat gerade nicht geantwortet" zurück —
   ohne Grund. Deshalb jetzt Ersatzmodelle UND ein Grund in der Meldung. */
const GEMINI_MODELLE = ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.5-flash-lite', 'gemini-flash-lite-latest'];

/* Aus HTTP-Status ein Satz für Menschen. Rein rechnerisch (__intern). */
function geminiFehlerText(status) {
  if (status === 429) return 'Das Kontingent der KI ist gerade aufgebraucht. Bitte in ein paar Minuten noch einmal.';
  if (status === 402) return 'Das Google-Konto der KI verlangt eine Zahlung (402). Bitte Abrechnung im Google AI Studio prüfen.';
  if (status === 400 || status === 401 || status === 403) return 'Der KI-Schlüssel wird abgelehnt (' + status + '). Bitte GEMINI_API_KEY prüfen.';
  if (status) return 'Die KI hat gerade nicht geantwortet (' + status + '). Bitte gleich noch einmal.';
  return 'Die KI hat keine lesbare Antwort geliefert. Bitte anders formulieren oder gleich noch einmal.';
}

async function geminiJson(system, nutzer, apiKey, bild) {
  let letzter = 0;
  /* Formi sieht Bilder (05.11.2026): ein JPEG als data-URL geht als
     inlineData mit. Ohne Bild bleibt alles wie bisher. */
  const teileNutzer = [{ text: nutzer }];
  /* Runde 313: auch ein PDF (Formi liest Dokumente). Was hierher darf,
     prüft der Aufrufer — gehirnBild lässt nur Bilder durch. */
  const bm = bild ? /^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+\/=]+)$/.exec(bild) : null;
  if (bm) teileNutzer.unshift({ inlineData: { mimeType: bm[1], data: bm[2] } });
  for (const modell of GEMINI_MODELLE) {
    let resp, json;
    try {
      resp = await fetch(
        'https://generativelanguage.googleapis.com/v1beta/models/' + modell + ':generateContent',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: 'user', parts: teileNutzer }],
            generationConfig: { temperature: 0.2, responseMimeType: 'application/json' }
          })
        });
      json = await resp.json().catch(() => ({}));
    } catch (e) {
      console.error('Gemini ' + modell + ': Netz', e.message);
      letzter = 503; continue;
    }
    if (!resp.ok) {
      console.error('Gemini ' + modell + ' HTTP ' + resp.status + ':', JSON.stringify(json).slice(0, 300));
      letzter = resp.status;
      /* Schlüssel abgelehnt oder Zahlung verlangt (402, live am
         18.10.2026): ein anderes Modell hilft nicht. */
      if (resp.status === 401 || resp.status === 402 || resp.status === 403) break;
      if (resp.status === 400 && /API.?key/i.test(JSON.stringify(json))) break;
      continue;
    }
    const teile = (((json.candidates || [])[0] || {}).content || {}).parts || [];
    const text = teile.filter(p => !p.thought).map(p => p.text || '').join('');
    try { return JSON.parse(text); } catch (e) {
      const m = text.match(/\{[\s\S]*\}/);
      if (m) { try { return JSON.parse(m[0]); } catch (e2) { /* nächstes Modell */ } }
    }
    console.error('Gemini ' + modell + ': keine lesbare Antwort', text.slice(0, 200));
    letzter = 0;
  }
  const f = new Error(geminiFehlerText(letzter));
  f.status = letzter;
  throw f;
}

/* Dieselbe Aufgabe über das Studio-Gehirn (Cloudflare Workers AI,
   kostenlos). Ersatz, wenn Gemini nicht antwortet — live am 18.10.2026
   mit 402. Braucht Worker 2.4 (/api/json) und STUDIO_GEHIRN_KEY. */
async function gehirnWorkerJson(system, nutzer) {
  const schluessel = process.env.STUDIO_GEHIRN_KEY || '';
  if (!schluessel) throw new Error('STUDIO_GEHIRN_KEY fehlt');
  const url = (process.env.GEHIRN_URL || GEHIRN_URL_STANDARD).replace(/\/+$/, '') + '/api/json';
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-key': schluessel },
    body: JSON.stringify({ system, text: nutzer })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ergebnis || typeof j.ergebnis !== 'object') {
    throw new Error('Studio-Gehirn ' + r.status + ': ' + String(j.fehler || '').slice(0, 120));
  }
  return j.ergebnis;
}

/* Erst Gemini, dann das Studio-Gehirn. Scheitern beide, trägt die
   Meldung den Gemini-Grund — der ist für Menschen lesbar. */
/* Verlangt Google eine Zahlung (402) oder lehnt den Schlüssel ab, wird
   Gemini 30 Minuten lang gar nicht erst gefragt — jeder vergebliche
   Versuch kostete live eine knappe Sekunde (19.10.2026: „die ki braucht
   echt lang"). Gilt je Instanz; nach einem Neustart wird neu geprüft. */
let _geminiAusBis = 0;
async function kiJson(system, nutzer, apiKey) {
  let geminiFehler = null;
  if (apiKey && Date.now() >= _geminiAusBis) {
    try { return await geminiJson(system, nutzer, apiKey); }
    catch (e) {
      geminiFehler = e;
      if ([401, 402, 403].indexOf(e.status) >= 0) _geminiAusBis = Date.now() + 30 * 60000;
    }
  }
  try { return await gehirnWorkerJson(system, nutzer); }
  catch (e) {
    console.error('KI-Ersatz Studio-Gehirn:', e.message);
    throw geminiFehler || new Error(geminiFehlerText(0));
  }
}

/* Prüft, was die KI vorschlägt, und macht es harmlos. Rein rechnerisch,
   damit es sich ohne Datenbank prüfen lässt (siehe __intern).
     roh        Antwort der KI
     namen      { studioKey: 'Name' } der Firma
     erlaubt    Studio-Kennungen, die die Person verwalten darf
     rolle      'chef' | 'leiter'
     heute      'YYYY-MM-DD' (Berlin) */
function gehirnVorschlagPruefen(roh, namen, erlaubt, rolle, heute) {
  const r = roh || {};
  const typ = r.typ === 'ankuendigung' ? 'ankuendigung' : (r.typ === 'aufgabe' ? 'aufgabe' : null);
  if (!typ) return null;
  const kurz = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const titel = kurz(r.titel, 120);
  const text = String(r.text || '').trim().slice(0, typ === 'ankuendigung' ? 2000 : 1000);
  if (typ === 'aufgabe' && !titel) return null;
  if (typ === 'ankuendigung' && !text && !titel) return null;
  const schritte = typ === 'aufgabe' && Array.isArray(r.schritte)
    ? r.schritte.map(x => kurz(x, 120)).filter(Boolean).slice(0, 12) : [];
  let frist = String(r.frist || '');
  if (!DATUM_RE.test(frist) || (heute && frist < heute)) frist = '';
  /* Studios: Namen der KI auf Kennungen abbilden, und zwar NUR auf die,
     die diese Person verwalten darf. „alle" heisst für die Leitung:
     alle eigenen. Eine Ankündigung an „alle Mitarbeiter" gibt es nur
     für den Chef — dieselbe Grenze wie im Formular. */
  const erlaubtSet = new Set(erlaubt || []);
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9äöüß]/g, '');
  const gewuenscht = Array.isArray(r.studios) ? r.studios.map(String) : [];
  let alle = r.alle === true || gewuenscht.some(s => /^alle/i.test(s.trim()));
  let keys = [];
  if (!alle) {
    for (const g of gewuenscht) {
      const n = norm(g);
      if (!n) continue;
      const k = Object.keys(namen || {}).find(key => erlaubtSet.has(key) &&
        (norm(namen[key]) === n || norm(namen[key]).indexOf(n) >= 0 || n.indexOf(norm(namen[key])) >= 0));
      if (k && keys.indexOf(k) < 0) keys.push(k);
    }
  }
  if (alle && rolle !== 'chef') { alle = false; keys = Array.from(erlaubtSet).filter(k => namen && namen[k]); }
  if (typ === 'ankuendigung' && !alle) keys = keys.slice(0, 1);
  return {
    typ, titel, text, schritte, frist, alle,
    studioKeys: keys,
    studioNamen: keys.map(k => (namen || {})[k] || k),
    wichtig: typ === 'ankuendigung' && r.wichtig === true
  };
}

/* ── Studio-Gehirn steuert die App (19.10.2026) ──────────────────────
   Aus dem Betrieb: „kannst du auch dafür sorgen das die ki die ganze app
   steuern kann". Entschieden: alle dürfen, aber nur, was sie selbst
   dürfen; Lesen und Öffnen sofort, alles was speichert mit Vorschau und
   Knopf. Die KI wählt nur aus diesem Katalog — nichts ausserhalb davon
   kann sie auslösen, und geschrieben wird im Gerät mit den Rechten der
   Person (dieselben Regeln wie die Formulare). */
const GEHIRN_BEFEHL_ZIELE = {
  home: 'Startseite', todos: 'Aufgaben', putzplan: 'Putzplan', material: 'Material',
  geraete: 'Geräte', team: 'Team (Schichten, Abwesenheiten, Übergaben, Brett)', chat: 'Chat',
  ann: 'Infos der Leitung', dm: 'Direktnachrichten', docs: 'Dokumente', schulung: 'Schulung',
  probe: 'Probetraining', persoenlich: 'Profil und Einstellungen', archive: 'Archiv', chef: 'Verwaltung'
};
const GEHIRN_ABFRAGEN = ['aufgaben', 'dienst', 'abwesend'];

/* Prüft den Befehl der KI und macht ihn harmlos. Rein rechnerisch
   (__intern). Aufgabe und Ankündigung gehen weiter durch
   gehirnVorschlagPruefen; der Rest wird hier geprüft. */
function gehirnBefehlPruefen(roh, namen, erlaubt, rolle, heute) {
  const r = roh || {};
  const verwaltet = rolle === 'chef' || rolle === 'leiter';
  const kurz = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const erlaubtSet = new Set(erlaubt || []);
  const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9äöüß]/g, '');
  const studioVon = (wert) => {
    const liste = Array.isArray(wert) ? wert : (wert ? [wert] : []);
    for (const g of liste) {
      const n = norm(g);
      if (!n) continue;
      const k = Object.keys(namen || {}).find(key => erlaubtSet.has(key) &&
        (norm(namen[key]) === n || norm(namen[key]).indexOf(n) >= 0 || n.indexOf(norm(namen[key])) >= 0));
      if (k) return k;
    }
    return '';
  };
  const mitStudio = (o, k) => Object.assign(o, { studioKey: k, studioName: k ? ((namen || {})[k] || k) : '' });

  if (r.typ === 'frage') return { typ: 'frage' };
  /* Rückfrage (20.10.2026): zwei, drei Deutungen zum Antippen. Die
     Optionen gehen als neuer Satz durch denselben Weg — nichts wird
     dadurch direkt ausgeführt. */
  if (r.typ === 'rueckfrage') {
    const frage = kurz(r.frage, 160);
    const optionen = [];
    (Array.isArray(r.optionen) ? r.optionen : []).forEach(o => { const t = kurz(o, 80); if (t && optionen.indexOf(t) < 0 && optionen.length < 3) optionen.push(t); });
    return frage && optionen.length >= 2 ? { typ: 'rueckfrage', frage, optionen } : null;
  }
  if (r.typ === 'idee') {
    const text = String(r.text || '').trim().slice(0, 2000);
    return text ? { typ: 'idee', text } : { typ: 'frage' };
  }
  if (r.typ === 'aufgabe' || r.typ === 'ankuendigung') {
    if (!verwaltet) return { typ: 'verboten', hinweis: 'Aufgaben und Ankündigungen legt die Studioleitung an. Frag sie, oder schick es als Idee an die Leitung.' };
    return gehirnVorschlagPruefen(r, namen, erlaubt, rolle, heute);
  }
  if (r.typ === 'navigation') {
    const ziel = String(r.ziel || '');
    if (!GEHIRN_BEFEHL_ZIELE[ziel]) return null;
    if (ziel === 'chef' && !verwaltet) return null;
    return mitStudio({ typ: 'navigation', ziel, zielName: GEHIRN_BEFEHL_ZIELE[ziel] }, studioVon(r.studio || r.studios));
  }
  if (r.typ === 'abfrage') {
    const was = String(r.was || '');
    if (GEHIRN_ABFRAGEN.indexOf(was) < 0) return null;
    return mitStudio({ typ: 'abfrage', was }, studioVon(r.studio || r.studios));
  }
  if (r.typ === 'abwesenheit') {
    const art = ['urlaub', 'krank', 'frei'].indexOf(r.art) >= 0 ? r.art : '';
    let von = String(r.von || ''), bis = String(r.bis || '');
    if (!art || !DATUM_RE.test(von)) return null;
    if (!DATUM_RE.test(bis) || bis < von) bis = von;
    /* Krank darf heute beginnen (oder gestern, wer es morgens nachträgt);
       Urlaub und Frei liegen in der Zukunft. Mehr als ein Jahr voraus
       ist fast sicher ein falsch gelesenes Datum. */
    const gestern = heute ? new Date(new Date(heute + 'T12:00:00Z').getTime() - 864e5).toISOString().slice(0, 10) : '';
    if (heute && von < (art === 'krank' ? gestern : heute)) return null;
    const grenze = heute ? (Number(heute.slice(0, 4)) + 1) + heute.slice(4) : '';
    if (grenze && bis > grenze) return null;
    const k = studioVon(r.studio || r.studios) || (erlaubt || [])[0] || '';
    if (!k) return null;
    return mitStudio({ typ: 'abwesenheit', art, von, bis, notiz: kurz(r.notiz, 200) }, k);
  }
  /* Stufe 2 (19.10.2026): abhaken und Defekt melden. Die KI nennt nur,
     WAS gemeint ist (in Worten); welcher Eintrag das ist, sucht das
     Gerät in den eigenen Listen — Gerätenamen und Putzpunkte gehen
     nicht an die KI. */
  if (r.typ === 'abhaken') {
    const bereich = r.bereich === 'aufgabe' ? 'aufgabe' : (r.bereich === 'putzplan' ? 'putzplan' : '');
    const was = kurz(r.was, 120);
    if (!bereich || !was) return null;
    return mitStudio({ typ: 'abhaken', bereich, was }, studioVon(r.studio || r.studios));
  }
  if (r.typ === 'defekt') {
    const geraet = kurz(r.geraet, 80);
    const text = String(r.text || '').trim().slice(0, 500);
    if (!geraet) return null;
    const k = studioVon(r.studio || r.studios) || (erlaubt || [])[0] || '';
    if (!k) return null;
    return mitStudio({ typ: 'defekt', geraet, text }, k);
  }
  /* Etappe 3 (23.10.2026), aus dem Betrieb auf die Rückfrage „Welche
     Formulare soll Formi ausfüllen?": „Gerät defekt melden, Material
     nachbestellen, Urlaub/Frei beantragen, Probetraining eintragen".
     Defekt und Urlaub gab es schon; Material und Probetraining sind neu.
     Wie bei „defekt" nennt die KI nur den Artikel in Worten — welcher
     Eintrag das ist, sucht das Gerät in seiner eigenen Liste. */
  if (r.typ === 'material') {
    const artikel = kurz(r.artikel, 60);
    const zahl = (x, min) => { const n = Math.round(Number(x)); return (x !== null && x !== '' && x !== undefined && isFinite(n) && n >= min && n <= 9999) ? n : null; };
    const ist = zahl(r.ist, 0), fehlt = zahl(r.fehlt, 1);
    if (!artikel || (ist === null && fehlt === null)) return null;
    const k = studioVon(r.studio || r.studios) || (erlaubt || [])[0] || '';
    if (!k) return null;
    return mitStudio({ typ: 'material', artikel, ist, fehlt: ist === null ? fehlt : null }, k);
  }
  if (r.typ === 'probe') {
    const datum = DATUM_RE.test(String(r.datum || '')) ? String(r.datum) : heute;
    /* Eingetragen wird, was war: heute oder in den letzten 30 Tagen. */
    const frueh = heute ? new Date(new Date(heute + 'T12:00:00Z').getTime() - 30 * 864e5).toISOString().slice(0, 10) : '';
    if (!datum || (heute && (datum > heute || datum < frueh))) return null;
    const k = studioVon(r.studio || r.studios) || (erlaubt || [])[0] || '';
    if (!k) return null;
    return mitStudio({ typ: 'probe', datum, abschluss: r.abschluss === true, notiz: kurz(r.notiz, 200) }, k);
  }
  /* Etappe 4 (20.10.2026): Erinnerung und Schichttausch. */
  if (r.typ === 'erinnerung') {
    const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})$/.exec(String(r.wann || ''));
    const text = kurz(r.text, 140);
    if (!m || !text) return null;
    const wann = berlinZuUtc(m[1], m[2] + ':' + m[3]).getTime();
    const jetzt = Date.now();
    if (wann < jetzt + 30000 || wann > jetzt + 7 * 86400000) return null;
    return { typ: 'erinnerung', wann, text };
  }
  /* Mail aus der App (20.10.2026): nur ein Entwurf — abgeschickt wird
     erst mit „Senden" unter der Vorschau, über formiMailSenden. */
  if (r.typ === 'mail') {
    const an = String(r.an || '').trim().toLowerCase().slice(0, 120);
    if (!FORMI_MAIL_RE.test(an)) return null;
    const betreff = kurz(r.betreff, 120) || 'Nachricht aus dem Studio';
    const text = String(r.text || '').trim().slice(0, 4000);
    if (!text) return null;
    return { typ: 'mail', an, betreff, text };
  }
  if (r.typ === 'tausch') {
    const datum = String(r.datum || '');
    if (!DATUM_RE.test(datum) || datum < heute) return null;
    return { typ: 'tausch', datum };
  }
  if (r.typ === 'uebergabe') {
    const text = String(r.text || '').trim().slice(0, 500);
    if (!text) return null;
    const k = studioVon(r.studio || r.studios) || (erlaubt || [])[0] || '';
    if (!k) return null;
    return mitStudio({ typ: 'uebergabe', text }, k);
  }
  return null;
}

/* Kontext aus der App (19.10.2026, freigegeben: „ja er darf auch
   Mitarbeiter Namen haben … das wirkt persönlicher"): was es im Studio
   gibt, damit die KI „Klo ist sauber" dem Putzpunkt „Toiletten
   reinigen" zuordnet. Nur Titel und Vornamen, gekürzt und begrenzt —
   keine Kundendaten, keine Inhalte aus Chats. Rein rechnerisch (__intern). */
function gehirnKurz(x, n) { return String(x || '').replace(/[\r\n"]+/g, ' ').trim().slice(0, n); }
function gehirnKontextText(k) {
  if (!k || typeof k !== 'object') return '';
  const liste = (a, n, m) => (Array.isArray(a) ? a : []).map(x => gehirnKurz(x, m)).filter(Boolean).slice(0, n);
  const teile = [];
  const putz = liste(k.putz, 40, 60), aufg = liste(k.aufgaben, 40, 80), ger = liste(k.geraete, 30, 50), team = liste(k.team, 40, 30);
  if (putz.length) teile.push('Offene Putzpunkte: ' + JSON.stringify(putz));
  if (aufg.length) teile.push('Offene Aufgaben: ' + JSON.stringify(aufg));
  if (ger.length) teile.push('Geräte: ' + JSON.stringify(ger));
  if (team.length) teile.push('Team (Vornamen): ' + JSON.stringify(team));
  return teile.length ? ' Was es gerade gibt — nutze genau diese Bezeichnungen bei "was"/"geraet": ' + teile.join('; ') + '.' : '';
}

/* Der Systemtext für gehirnAktion — auch für Mails mit Leitungs-Code
   (formiMail). Reine Rechnung (__intern). */
function gehirnAktionSystem(o) {
  const rolle = o.rolle, namen = o.namen || {}, erlaubt = o.erlaubt || [], heute = o.heute || tagBerlin(new Date());
  const verwaltet = rolle === 'chef' || rolle === 'leiter';
  const wochentag = new Date().toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin', weekday: 'long' });
  const ziele = Object.keys(GEHIRN_BEFEHL_ZIELE).filter(z => z !== 'chef' || verwaltet)
    .map(z => z + ' = ' + GEHIRN_BEFEHL_ZIELE[z]).join('; ');
  return (
    'Du steuerst die App StudioChat eines EMS-Studios für eine Person mit der Rolle ' +
    (rolle === 'chef' ? 'Geschäftsführung' : (rolle === 'leiter' ? 'Studioleitung' : 'Mitarbeiter')) + '. ' +
    'Heute ist ' + wochentag + ', ' + heute + ' (Europe/Berlin). Wähle eine Aktion und antworte NUR mit JSON. ' +
    'Enthält der Satz MEHRERE getrennte Aufträge (z. B. "Klo ist sauber und die Handtücher sind leer"), antworte {"befehle":[Aktion, Aktion]} mit höchstens 3 Aktionen. ' +
    'Mögliche Aktionen: ' +
    '{"typ":"frage"} — eine Frage zum Studio, zu EMS, zu Abläufen oder zur Bedienung der App (das Studio-Wissen antwortet). Im Zweifel IMMER "frage". ' +
    /* 24.10.2026, aus dem Betrieb: „was ich tun soll wenn ein Kunde mitten im Training Durchfall hat und er
       meinte ich soll keine Kunden Daten weiter geben". Eine Situation mit einem Kunden ist eine Frage —
       kein Auftrag, jemanden abzumelden, und kein Datenschutzfall. */
    'Beschreibt jemand eine Situation mit einem Kunden oder Kollegen und will wissen, was zu tun ist ("Kunde hat Durchfall", "Kundin ist schwindelig", "Kollege ist nicht gekommen, was jetzt?"), ist das IMMER "frage" — nie "keins", nie "abwesenheit". ' +
    '{"typ":"idee","text":"..."} — ein Vorschlag, eine Idee oder ein Anliegen an die Leitung (z. B. "wir bräuchten …", "man könnte …"). ' +
    '{"typ":"navigation","ziel":"<Schlüssel>","studio":"Studioname oder leer"} — eine Seite öffnen. Ziele: ' + ziele + '. ' +
    '{"typ":"abfrage","was":"aufgaben"|"dienst"|"abwesend","studio":"Studioname oder leer"} — offene/überfällige Aufgaben, wer heute Dienst hat, wer heute fehlt. ' +
    '{"typ":"abwesenheit","art":"urlaub"|"krank"|"frei","von":"YYYY-MM-DD","bis":"YYYY-MM-DD","notiz":"..."} — die Person meldet SICH SELBST ab (nur sich selbst). ' +
    '{"typ":"uebergabe","text":"...","studio":"Studioname oder leer"} — Notiz an die nächste Schicht. ' +
    '{"typ":"abhaken","bereich":"putzplan"|"aufgabe","was":"Stichwort, z. B. Westen waschen","studio":"Studioname oder leer"} — etwas als erledigt markieren. ' +
    '{"typ":"defekt","geraet":"Name oder Beschreibung des Geräts","text":"was los ist","studio":"Studioname oder leer"} — ein Gerät als defekt melden. ' +
    '{"typ":"material","artikel":"Stichwort, z. B. Westen M","ist":Zahl oder null,"fehlt":Zahl oder null,"studio":"Studioname oder leer"} — Bestand melden: "ist" = wie viele noch da sind ("nur noch 2 Westen M"), "fehlt" = wie viele fehlen ("es fehlen 3 Gurte"). ' +
    '{"typ":"probe","datum":"YYYY-MM-DD","abschluss":true|false,"notiz":"...","studio":"Studioname oder leer"} — ein Probetraining eintragen, das die Person gegeben hat (heute oder in den letzten 30 Tagen); "abschluss" true, wenn der Interessent unterschrieben hat. Notiz OHNE Kundennamen. ' +
    (verwaltet
      ? '{"typ":"aufgabe","titel":"...","text":"...","schritte":["..."],"frist":"YYYY-MM-DD oder leer","studios":["Studioname" oder "alle"]} — etwas, das im Studio erledigt und abgehakt wird. ' +
        '{"typ":"ankuendigung","text":"...","studios":["Studioname" oder "alle"],"wichtig":true|false} — Information an das Team. '
      : '') +
    '{"typ":"erinnerung","wann":"YYYY-MM-DDTHH:MM","text":"woran erinnert wird"} — die Person will SICH SELBST später erinnern lassen (höchstens 7 Tage im Voraus, Uhrzeit Europe/Berlin). ' +
    '{"typ":"mail","an":"name@beispiel.de","betreff":"...","text":"..."} — eine E-Mail schreiben, NUR wenn eine Mailadresse im Satz steht (die Person sieht sie vorher und schickt sie selbst ab). ' +
    '{"typ":"tausch","datum":"YYYY-MM-DD"} — die Person kann an einem Tag ihre EIGENE Schicht nicht machen und sucht jemanden, der sie übernimmt. ' +
    '{"typ":"rueckfrage","frage":"...","optionen":["...","..."]} — NUR wenn klar etwas getan werden soll, aber zwei oder drei Deutungen gleich gut passen; jede Option ist ein kurzer, vollständiger Satz, den man so wieder schicken kann. ' +
    '{"typ":"keins","hinweis":"..."} — nur wenn etwas getan werden soll, das es nicht gibt oder das andere Personen betrifft (z. B. jemand anderen krankmelden, etwas löschen). ' +
    'Regeln: Datumsangaben wie "morgen", "bis Freitag" in echte Daten umrechnen. Titel kurz (max. 80 Zeichen). ' +
    'Studios nur aus dieser Liste: ' + JSON.stringify(erlaubt.map(k => namen[k])) + '. ' +
    'Keine Kundennamen und keine Gesundheitsdetails übernehmen — bei "krank" keinen Grund in die Notiz. ' +
    'Die Person heisst ' + gehirnKurz(o.name, 40) + '. Rechtschreibfehler und Umgangssprache sind normal — lies, was gemeint ist.' +
    gehirnKontextText(o.kontext) +
    gehirnVerlaufText(o.verlauf));
}

/* Der Gesprächsverlauf (20.10.2026, „er kann nicht auf vorherige
   nachrichten eingehen"): die letzten höchstens vier Wechsel aus dem
   Gerät, gekürzt. Nur für diesen Aufruf, nirgends gespeichert. Steht im
   Systemtext als Hintergrund — die KI soll den neuen Satz damit zu einem
   vollständigen Auftrag ergänzen, nicht den Verlauf ausführen. */
function gehirnVerlaufText(v) {
  const liste = (Array.isArray(v) ? v : []).slice(-4)
    .map(x => (x && typeof x === 'object') ? { f: gehirnKurz(x.f, 200), a: gehirnKurz(x.a, 240) } : null)
    .filter(x => x && x.f);
  if (!liste.length) return '';
  return ' Bisheriges Gespräch (älteste zuerst, NUR Hintergrund — nichts davon erneut ausführen): ' +
    liste.map((x, i) => (i + 1) + ') Person: ' + JSON.stringify(x.f) + (x.a ? ' — Ergebnis: ' + JSON.stringify(x.a) : '')).join(' ') +
    ' Bezieht sich der neue Satz darauf (z. B. "in Hürth", "ich meinte den Spiegel", "und das andere?", "wie lange dauert das?"), ' +
    'lies beides zusammen und antworte mit dem vollständigen Auftrag. Bei "frage" ergänze "frage":"die Frage als vollständiger Satz ohne Bezugswörter".';
}

/* Ein Knopf für alles (19.10.2026): wohin mit dem Satz? Rein rechnerisch
   (__intern). „frage", wenn die KI es so sagt, nichts liefert oder etwas
   Unbekanntes; „unklar", wenn eine bekannte Aktion die Prüfung nicht
   besteht (z. B. Urlaub in der Vergangenheit) — sonst bekäme man auf
   „Ich will gestern Urlaub" eine Antwort aus dem Wissen; „hinweis" bei
   „keins" mit Begründung; sonst „aktion". */
const GEHIRN_BEKANNT = ['navigation', 'abfrage', 'abwesenheit', 'uebergabe', 'abhaken', 'defekt', 'aufgabe', 'ankuendigung', 'idee', 'rueckfrage', 'erinnerung', 'tausch', 'mail', 'material', 'probe'];
/* Mehrere Aufträge in einem Satz (20.10.2026): „Klo ist sauber und die
   Handtücher sind leer". Höchstens drei; jeder einzeln geprüft wie
   sonst auch. Fragen und Verbotenes fallen heraus — eine Frage mitten
   in einer Aufzählung beantwortet das Gehirn nicht nebenbei. Rein
   rechnerisch (__intern). */
function gehirnMehrfach(roh, pruefe) {
  if (!roh || !Array.isArray(roh.befehle)) return null;
  const liste = roh.befehle.slice(0, 3).map(pruefe).filter(x => x && x.typ !== 'frage' && x.typ !== 'verboten' && x.typ !== 'rueckfrage');
  return liste.length >= 2 ? liste : null;
}
/* ── Klare Frage ohne Einordnen (Runde 297, 5.11.2026) ─────────────────
   Aus dem Betrieb: „was können wir an formi noch alles optimieren das es
   bis nächstes jahr wirklich flüssig läuft". Bisher ging JEDER Satz zuerst
   an Gemini (Aufgabe? Material? Frage?) und eine Frage danach an das
   Studio-Gehirn — zwei KI-Aufrufe hintereinander. Ein Satz, der eindeutig
   eine Frage ist und nach nichts Ausführbarem klingt, geht jetzt direkt
   an das Gehirn. Streng, lieber einmal zu viel einordnen:
   - eine Frage: Fragezeichen am Ende, Fragewort/Modalwort am Anfang oder
     „was soll/kann/mache ich";
   - kein Wort, das nach Auftrag klingt (anlegen, eintragen, erinnern,
     melden, fehlt, kaputt, Aufgabe, Übergabe, krank, Urlaub, tauschen,
     öffnen, zeigen …) — das entscheidet weiter Gemini;
   - kein Bezug auf das bisherige Gespräch („und wenn er …", „dafür",
     „dort", „dauert das?", sehr kurze Nachfragen) — den löst Gemini auf;
   - nicht „wo …" / „wer …" und nichts zu Aufgaben, Diensten oder Seiten
     der App — das kann ein Weg in der App oder eine Abfrage sein;
   - höchstens 300 Zeichen. Rein rechnerisch (__intern). */
const KLAR_FRAGEWORT = /^(wie|was|wo|wann|warum|wieso|weshalb|wer|wem|wen|welche[rsmn]?|wieviele?|woran|womit|wofuer|wozu|worauf|wohin|woher|darf|darfst|duerfen|kann|kannst|koennen|muss|musst|muessen|soll|sollte|sollen|gibt|ist|sind|hat|haben|brauche|braucht|stimmt)\b/;
const KLAR_AUFTRAG = /\b(leg|lege|legt|anleg\w*|erstell\w*|eintrag\w*|trag|trage|tragt|notier\w*|merk|merke|erinner\w*|meld\w*|ankuendig\w*|aufgabe\w*|uebergabe\w*|probetraining\w*|probe|defekt\w*|kaputt\w*|fehlt|fehlen|leer|alle|aufgebraucht|bestell\w*|nachbestell\w*|abhak\w*|hak|erledigt|sauber|geputzt|tausch\w*|uebernehm\w*|krank\w*|urlaub\w*|frei|schreib\w*|schick\w*|send\w*|poste|veroeffentlich\w*|loesch\w*|entfern\w*|aender\w*|verschieb\w*|absag\w*|zeig\w*|oeffne\w*|geh|bring|stempel\w*|einstempel\w*|ausstempel\w*|schicht\w*|dienst\w*|\w*plan|abgeb\w*|offen|ueberfaellig\w*|faellig\w*|arbeite\w*|arbeitet|find\w*|komm\w*|seite\w*|bereich\w*|app)\b/;
const KLAR_BEZUG = /^(und|aber|oder|also|dann|auch|noch)\b|\b(er|ihn|ihm|dies|diese[rsmn]?|dafuer|dazu|davon|damit|daran|darauf|dabei|darueber|dort|dahin|dasselbe|genauso|ebenfalls)\b|\b(das|es|den|die)\s*\?*\s*$/;
const KLAR_KURZ = /^(wie|was|wann|warum|wieso|welche[rsmn]?|kann|muss|soll|darf|eigentlich|genau|bitte|lange|viel|viele|mache|machen|dauert|heute|morgen)$/;
function gehirnKlareFrage(text, verlauf) {
  const roh = String(text || '').trim();
  if (!roh || roh.length > 300) return false;
  const t = roh.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss');
  const worte = t.split(/[^a-z0-9]+/).filter(Boolean);
  if (worte.length < 3) return false;
  const frage = /\?\s*$/.test(roh) || KLAR_FRAGEWORT.test(t) || /\bwas (soll|kann|mache|mach|tue|tu) ich\b/.test(t);
  if (!frage) return false;
  if (KLAR_AUFTRAG.test(t)) return false;
  /* „wo ist / wo finde …" kann ein Weg in der App sein, „wer …" eine
     Abfrage (wer hat Dienst, wer fehlt) — das entscheidet weiter Gemini. */
  if (/^(wo|wer)\b/.test(t)) return false;
  if (Array.isArray(verlauf) && verlauf.length) {
    if (KLAR_BEZUG.test(t)) return false;
    /* Kurze Nachfragen („wie lange dauert es?") brauchen das Gespräch. */
    if (worte.filter(w => w.length > 3 && !KLAR_KURZ.test(w)).length < 2) return false;
  }
  return true;
}

function gehirnWeg(roh, geprueft) {
  if (geprueft) return geprueft.typ === 'frage' ? 'frage' : 'aktion';
  const t = roh && roh.typ;
  if (t === 'keins') return roh.hinweis ? 'hinweis' : 'frage';
  return GEHIRN_BEKANNT.indexOf(t) >= 0 ? 'unklar' : 'frage';
}

exports.gehirnAktion = region
  .runWith({ timeoutSeconds: 60, memory: '256MB' })
  .https.onCall(async (data, context) => {
    const { profil } = await anruferProfil(context);
    const firma = await firmaVonProfil(profil);
    if (!gehirnErlaubt(firma)) {
      throw new functions.https.HttpsError('permission-denied', 'Formi ist für diesen Betrieb nicht eingerichtet.');
    }
    const rolle = profil.role;
    const verwaltet = rolle === 'chef' || rolle === 'leiter';
    const auftrag = String((data || {}).text || '').trim().slice(0, 1000);
    if (!auftrag) throw new functions.https.HttpsError('invalid-argument', 'Bitte zuerst schreiben, was passieren soll.');
    const apiKey = process.env.GEMINI_API_KEY || '';
    await tagesGrenze('gehirnAktion', GEHIRN_AKTION_GRENZE, firma);
    /* Runde 297: eine klare Frage geht ohne Einordnen direkt ans Gehirn. */
    if (gehirnKlareFrage(auftrag, (data || {}).verlauf)) {
      const a = await gehirnFrageAusfuehren(gehirnAuftrag({ art: 'frage', text: auftrag, ton: (data || {}).ton, lage: (data || {}).lage }, profil), firma);
      return Object.assign({ art: 'frage', direkt: true }, a);
    }

    const namen = await alleStudios(firma);
    const erlaubt = rolle === 'chef'
      ? Object.keys(namen)
      : (Array.isArray(profil.studioKeys) ? profil.studioKeys : []).filter(k => namen[k]);
    const heute = tagBerlin(new Date());
    const system = gehirnAktionSystem({ rolle, namen, erlaubt, name: profil.name, kontext: (data || {}).kontext, verlauf: (data || {}).verlauf, heute });
    let roh = null;
    try { roh = await kiJson(system, auftrag, apiKey); }
    catch (e) {
      /* Ein Knopf für alles: kann die KI den Satz nicht einordnen, wird
         er eine Frage — Fragen beantwortet das Studio-Gehirn auch ohne
         sie. Lieber eine Antwort aus dem Wissen als „hat nicht geklappt". */
      console.error('gehirnAktion (wird Frage):', e.message);
    }
    const mehrere = gehirnMehrfach(roh, x => gehirnBefehlPruefen(x, namen, erlaubt, rolle, heute));
    if (mehrere) return { vorschlag: mehrere[0], weitere: mehrere.slice(1), hinweis: '' };
    if (roh && Array.isArray(roh.befehle) && roh.befehle.length === 1) roh = roh.befehle[0];
    const geprueft = gehirnBefehlPruefen(roh, namen, erlaubt, rolle, heute);
    if (geprueft && geprueft.typ === 'verboten') return { vorschlag: null, hinweis: geprueft.hinweis };
    const weg = gehirnWeg(roh, geprueft);
    if (weg === 'unklar') {
      return { vorschlag: null, hinweis: 'Das konnte ich so nicht eintragen — schau bitte noch einmal auf Datum, Studio oder was genau gemeint ist.' };
    }
    const istFrage = weg === 'frage';
    if (istFrage) {
      /* Mit Bezug („wie lange dauert das?") schickt die KI die Frage
         ausgeschrieben mit — das Studio-Wissen kennt den Verlauf nicht. */
      const voll = roh && typeof roh.frage === 'string' && roh.frage.trim() ? roh.frage.trim().slice(0, 1000) : auftrag;
      const a = await gehirnFrageAusfuehren(gehirnAuftrag({ art: 'frage', text: voll, ton: (data || {}).ton, lage: (data || {}).lage }, profil), firma);
      return Object.assign({ art: 'frage' }, a);
    }
    return {
      vorschlag: geprueft,
      hinweis: geprueft ? '' : String((roh && roh.hinweis) || '').slice(0, 300)
    };
  });

/* ── Formi per Mail (20.10.2026) ─────────────────────────────────────
   Aus dem Betrieb: „nur Mail erstmal falls das möglich ist kostenlos";
   auf die Rückfragen: ein eigenes Gmail-Postfach, schreiben darf
   „jeder", Formi antwortet direkt per Mail, aus der App sollen Mails
   verschickt werden können, und „per Mail Aufgaben etc. anlegen … mit
   einem Geheim-Code welche die Leitung nur kennt".

   Aufbau (kostenlos): ein Google-Apps-Script im Formi-Postfach
   (tools/formi-mail/Code.gs) schaut alle 5 Minuten nach neuen Mails und
   schickt sie hierher (formiMail). Zurück kommt der Antworttext; das
   Skript antwortet im selben Verlauf. Für das Senden aus der App ruft
   formiMailSenden das Skript auf (Web-App). Beide Richtungen prüfen
   denselben Schlüssel FORMI_MAIL_TOKEN (GitHub Secret → functions/.env
   und Skript-Eigenschaft) — er steht nirgends im Code.

   Grenzen: ohne Code nur Fragen an das Studio-Wissen (keine Teamdaten,
   kein Kontext aus der App), höchstens 10 Mails je Absender und Tag, 150
   im ganzen. Mit Code: nur Aufgaben und Ankündigungen; fünf falsche
   Codes am Tag, dann gilt für heute kein Code mehr. Der Code liegt nur
   als Hash (scrypt mit Salz) in gehirnGeheim — die Sammlung ist für
   Clients in beiden Welten zu, und Felder namens hash fehlen im Export. */
const FORMI_MAIL_RE = /^[^\s@<>(),;:"']{1,64}@[a-z0-9.-]{1,120}\.[a-z]{2,24}$/i;
const FORMI_MAIL_PRO_ABSENDER = 10;
const FORMI_MAIL_GESAMT = 150;
const FORMI_MAIL_SENDEN_PRO_TAG = 20;
const FORMI_CODE_FEHLVERSUCHE = 5;

/* Den Code aus dem Text nehmen: „Code: …" oder „Geheimcode: …" irgendwo
   in der Mail. Zurück: Code und der Text ohne die Code-Zeile. Rein
   rechnerisch (__intern). */
function formiCodeLesen(text) {
  const t = String(text || '');
  const m = /(?:^|\n|\s)(?:geheim[- ]?code|formi[- ]?code|code)\s*[:=]\s*(\S{4,64})/i.exec(t);
  if (!m) return { code: '', codes: [], text: t.trim() };
  /* „Code: abc123." — das Satzzeichen kann zum Code gehören oder nicht:
     beides wird geprüft. */
  const ohne = m[1].replace(/[.,;!?)]+$/, '');
  return { code: m[1], codes: ohne && ohne !== m[1] ? [m[1], ohne] : [m[1]], text: (t.slice(0, m.index) + ' ' + t.slice(m.index + m[0].length)).replace(/[ \t]+/g, ' ').trim() };
}
/* Zitierte Vorgeschichte und Signaturen abschneiden — Formi soll nur die
   neue Nachricht lesen. Rein rechnerisch (__intern). */
function formiMailText(text) {
  const zeilen = String(text || '').replace(/\r/g, '').split('\n');
  const aus = [];
  for (const z of zeilen) {
    if (/^\s*>/.test(z)) break;
    if (/^\s*(am|on)\s.+(schrieb|wrote)\s*.*:\s*$/i.test(z)) break;
    if (/^\s*-{2,}\s*$/.test(z) || /^\s*_{5,}\s*$/.test(z)) break;
    if (/^\s*(von|from):\s/i.test(z) && aus.length) break;
    aus.push(z);
  }
  return aus.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2000);
}
function formiCodeHash(code, salz) {
  return require('crypto').scryptSync(String(code), String(salz), 32).toString('hex');
}
function formiGleich(a, b) {
  const A = Buffer.from(String(a || '')), B = Buffer.from(String(b || ''));
  return A.length === B.length && A.length > 0 && require('crypto').timingSafeEqual(A, B);
}
/* Die Firma für das Postfach: dieselbe Wahl wie bei einem Profil ohne
   eigene Angabe. */
async function formiMailFirma() {
  return firmaVonProfil({ firma: process.env.FORMI_MAIL_FIRMA || 'koerperformen' });
}
const FORMI_FUSS = '\n\n— Formi, die Studio-KI von Körperformen\nAntworte einfach auf diese Mail, wenn etwas nicht stimmt oder fehlt.';

/* Aufgaben und Ankündigungen aus einer Mail mit gültigem Code anlegen —
   in genau der Form, in der die App sie anlegt (gehirnJetztAnlegen). */
async function formiMailAnlegen(v, firma, namen) {
  const ref = W(firma);
  if (v.typ === 'ankuendigung') {
    const ziel = v.alle ? 'all' : (v.studioKeys[0] || '');
    if (!ziel) return 'Für welches Studio? Nenn es bitte in der Mail (z. B. „für Hürth") oder schreib „an alle".';
    const neu = { uid: 'formi-mail', from: 'Formi (Mail)', text: (v.text || v.titel).trim(), target: ziel, ts: Date.now() };
    if (v.wichtig) { neu.wichtig = true; neu.bestaetigtVon = []; }
    await ref.collection('announcements').add(neu);
    return 'Ankündigung gesendet' + (ziel === 'all' ? ' (an alle).' : ' (' + (namen[ziel] || ziel) + ').');
  }
  const ziele = v.alle ? Object.keys(namen) : v.studioKeys;
  if (!ziele.length) return 'Für welches Studio? Nenn es bitte in der Mail (z. B. „für Hürth") oder schreib „für alle".';
  const due = v.frist ? berlinZuUtc(v.frist, '23:59').getTime() : 0;
  const batch = db.batch();
  ziele.forEach(k => {
    const d = { title: v.titel, desc: v.text || '', done: false, doneBy: null, doneAt: null,
      createdBy: 'Formi (Mail)', createdByUid: 'formi-mail', ts: Date.now() };
    if (due) d.due = due;
    if ((v.schritte || []).length) d.steps = v.schritte.slice(0, 20).map(x => ({ t: String(x).slice(0, 120), d: false }));
    batch.set(ref.collection('studios').doc(k).collection('todos').doc(), d);
  });
  await batch.commit();
  return 'Aufgabe „' + v.titel + '" angelegt für ' + ziele.map(k => namen[k] || k).join(', ') + (v.frist ? ', fällig am ' + v.frist.split('-').reverse().join('.') : '') + '.';
}

exports.formiMail = region
  .runWith({ timeoutSeconds: 60, memory: '256MB' })
  .https.onRequest(async (req, res) => {
    if (req.method !== 'POST') { res.status(405).send(''); return; }
    const schluessel = process.env.FORMI_MAIL_TOKEN || '';
    if (!schluessel) { res.status(503).json({ fehler: 'FORMI_MAIL_TOKEN fehlt' }); return; }
    if (!formiGleich(req.get('x-formi-token'), schluessel)) { res.status(401).json({ fehler: 'Kein Zugriff' }); return; }
    const b = req.body || {};
    const von = String(b.von || '').trim().toLowerCase().slice(0, 160);
    const betreff = String(b.betreff || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const roh = formiMailText(b.text);
    if (!FORMI_MAIL_RE.test(von)) { res.json({ still: true }); return; }
    let firma;
    try { firma = await formiMailFirma(); } catch (e) { res.json({ still: true }); return; }
    if (!gehirnErlaubt(firma)) { res.json({ still: true }); return; }
    const absenderTag = 'formiMail_' + require('crypto').createHash('sha256').update(von).digest('hex').slice(0, 16);
    try {
      await tagesGrenze('formiMail', FORMI_MAIL_GESAMT, firma);
      await tagesGrenze(absenderTag, FORMI_MAIL_PRO_ABSENDER, firma);
    } catch (e) { res.json({ still: true }); return; }
    const inhalt = [betreff && !/^(re|aw|fwd?|wg):?\s*$/i.test(betreff) ? betreff : '', roh].filter(Boolean).join('\n').trim();
    const { code, codes, text } = formiCodeLesen(inhalt);
    if (!text) { res.json({ antwort: 'Hi! Schreib mir einfach deine Frage in die Mail – ich antworte dir direkt.' + FORMI_FUSS }); return; }

    if (code) {
      let fehl = false;
      try {
        const g = await W(firma).collection('gehirnGeheim').doc('mail').get();
        const d = g.exists ? g.data() : null;
        fehl = !d || !d.hash || !d.salz || !codes.some(c => formiGleich(formiCodeHash(c, d.salz), d.hash));
      } catch (e) { fehl = true; }
      if (fehl) {
        try { await tagesGrenze('formiMailFalsch', FORMI_CODE_FEHLVERSUCHE, firma); }
        catch (e) { res.json({ still: true }); return; }
        res.json({ antwort: 'Der Code stimmt nicht – ich habe nichts angelegt.' + FORMI_FUSS }); return;
      }
      const namen = await alleStudios(firma);
      const erlaubt = Object.keys(namen);
      const heute = tagBerlin(new Date());
      const system = gehirnAktionSystem({ rolle: 'chef', namen, erlaubt, name: 'Leitung (per Mail)', heute }) +
        ' Per Mail sind NUR "aufgabe" und "ankuendigung" möglich.';
      let rohK = null;
      try { rohK = await kiJson(system, text, process.env.GEMINI_API_KEY || ''); } catch (e) { rohK = null; }
      const liste = gehirnMehrfach(rohK, x => gehirnBefehlPruefen(x, namen, erlaubt, 'chef', heute)) ||
        [gehirnBefehlPruefen(rohK && Array.isArray(rohK.befehle) && rohK.befehle.length === 1 ? rohK.befehle[0] : rohK, namen, erlaubt, 'chef', heute)];
      const saetze = [];
      for (const v of liste.filter(Boolean)) {
        if (v.typ !== 'aufgabe' && v.typ !== 'ankuendigung') continue;
        try { saetze.push(await formiMailAnlegen(v, firma, namen)); }
        catch (e) { console.error('formiMail anlegen:', e.message); saetze.push('Das hat nicht geklappt: ' + (v.titel || 'Eintrag') + '.'); }
      }
      res.json({ antwort: (saetze.length ? 'Erledigt:\n• ' + saetze.join('\n• ') : 'Per Mail mit Code lege ich Aufgaben und Ankündigungen an – daraus konnte ich keine machen. Schreib z. B.: „Aufgabe für Hürth: Wasserspender auffüllen bis Freitag".') + FORMI_FUSS });
      return;
    }

    try {
      const a = await gehirnFrageAusfuehren(gehirnAuftrag({ art: 'frage', text }, { name: 'Mail ' + von.split('@')[0].slice(0, 40), studio: '' }), firma);
      const antwort = String(a.antwort || '').trim() || 'Dazu weiß ich noch nichts.';
      res.json({ antwort: antwort + (a.abgedeckt ? '' : '\n\nDie Frage habe ich an die Leitung weitergegeben – sie ergänzt mein Wissen.') + FORMI_FUSS });
    } catch (e) {
      console.error('formiMail Frage:', e && e.message);
      res.json({ antwort: 'Ich komme gerade nicht an mein Wissen. Probier es bitte später noch einmal.' + FORMI_FUSS });
    }
  });

/* Mails aus der App (über Formi). Jeder aus dem Team, höchstens 20 am
   Tag je Person; unten steht, wer sie geschickt hat. */
exports.formiMailSenden = region
  .runWith({ timeoutSeconds: 30, memory: '256MB' })
  .https.onCall(async (data, context) => {
    const { profil } = await anruferProfil(context);
    const firma = await firmaVonProfil(profil);
    if (!gehirnErlaubt(firma)) throw new functions.https.HttpsError('permission-denied', 'Formi ist für diesen Betrieb nicht eingerichtet.');
    const url = process.env.FORMI_MAIL_URL || '', token = process.env.FORMI_MAIL_TOKEN || '';
    if (!url || !token) throw new functions.https.HttpsError('failed-precondition', 'Formi-Mail ist noch nicht eingerichtet (FORMI_MAIL_URL / FORMI_MAIL_TOKEN fehlen) — siehe tools/formi-mail/ANLEITUNG.md.');
    const v = gehirnBefehlPruefen(Object.assign({ typ: 'mail' }, data || {}), {}, [], profil.role, tagBerlin(new Date()));
    if (!v) throw new functions.https.HttpsError('invalid-argument', 'Bitte eine gültige Mailadresse und einen Text angeben.');
    await tagesGrenze('formiSenden_' + context.auth.uid, FORMI_MAIL_SENDEN_PRO_TAG, firma);
    const name = gehirnKurz(profil.name, 60) || 'jemand aus dem Team';
    let antwort, json;
    try {
      antwort = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, an: v.an, betreff: v.betreff, text: v.text + '\n\n— gesendet von ' + name + ' über Formi (Studio Chat)' }), redirect: 'follow' });
      json = await antwort.json().catch(() => ({}));
    } catch (e) {
      throw new functions.https.HttpsError('unavailable', 'Das Formi-Postfach ist gerade nicht erreichbar.');
    }
    if (!antwort.ok || !json.ok) throw new functions.https.HttpsError('internal', 'Senden hat nicht geklappt' + (json && json.fehler ? ': ' + String(json.fehler).slice(0, 120) : '.'));
    return { ok: true, an: v.an };
  });

/* Den Leitungs-Code setzen (nur Geschäftsführung). Gespeichert wird nur
   der Hash; den Code selbst kennt danach niemand ausser der Leitung. */
exports.formiCodeSetzen = region
  .runWith({ timeoutSeconds: 30, memory: '256MB' })
  .https.onCall(async (data, context) => {
    const { profil } = await anruferProfil(context);
    if (profil.role !== 'chef') throw new functions.https.HttpsError('permission-denied', 'Den Mail-Code legt die Geschäftsführung fest.');
    const firma = await firmaVonProfil(profil);
    const code = String((data || {}).code || '');
    if (!/^\S{8,64}$/.test(code)) throw new functions.https.HttpsError('invalid-argument', 'Der Code braucht 8 bis 64 Zeichen ohne Leerzeichen.');
    const salz = require('crypto').randomBytes(16).toString('hex');
    await W(firma).collection('gehirnGeheim').doc('mail').set({ hash: formiCodeHash(code, salz), salz, gesetzt: Date.now(), gesetztVon: context.auth.uid });
    return { ok: true };
  });

/* ── Lagebericht ─────────────────────────────────────────────────────
   Täglich 19 Uhr („tag") und montags 7:30 Uhr („woche"). Gespeichert
   unter config/lagebericht (lesen nur Leitung, schreiben nur hier),
   per Mail an die Chefs (Schalter „lagebericht" unter Meldungen). */
async function gehirnWorkerBericht(tage) {
  const schluessel = process.env.STUDIO_GEHIRN_KEY || '';
  if (!schluessel) return null;
  try {
    const url = (process.env.GEHIRN_URL || GEHIRN_URL_STANDARD).replace(/\/+$/, '') + '/api/bericht';
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-key': schluessel },
      body: JSON.stringify({ tage })
    });
    if (!r.ok) { console.error('Lagebericht: Worker HTTP ' + r.status); return null; }
    return await r.json();
  } catch (e) { console.error('Lagebericht: Worker', e.message); return null; }
}

/* Ohne KI: dieselben Fakten, schlicht aufgezählt. Lieber ein nüchterner
   Bericht als keiner, wenn Gemini einmal nicht antwortet. */
function lageberichtOhneKi(art, g, studios) {
  const teile = [];
  const zeitraum = art === 'woche' ? 'In den letzten 7 Tagen' : 'Heute';
  if (g) {
    teile.push(zeitraum + ' gingen ' + g.fragen + (g.fragen === 1 ? ' Frage' : ' Fragen') + ' an Formi' +
      (g.fragen ? ', davon ' + g.abgedeckt + ' direkt aus dem Studio-Wissen beantwortet.' : '.'));
    if (g.offenGesamt) teile.push(g.offenGesamt + (g.offenGesamt === 1 ? ' Frage wartet' : ' Fragen warten') + ' im Leitstand auf eine Antwort.');
    if ((g.ideen || []).length) teile.push((g.ideen || []).length + ' neue ' + ((g.ideen || []).length === 1 ? 'Idee' : 'Ideen') + ' aus dem Team.');
  } else {
    teile.push('Die Zahlen von Formi waren gerade nicht abrufbar.');
  }
  const offen = studios.filter(s => s.aufgaben || s.putz).sort((a, b) => (b.aufgaben + b.putz) - (a.aufgaben + a.putz));
  if (offen.length) {
    teile.push('Noch offen: ' + offen.slice(0, 4).map(s => s.name + ' (' + standSatz({ aufgaben: s.aufgaben, putz: s.putz, gesamt: s.aufgaben + s.putz }) + ')').join(', ') + '.');
  } else if (studios.length) {
    teile.push('In allen Studios ist alles abgehakt.');
  }
  return teile.join(' ');
}

async function lageberichtBauen(firma, art) {
  const tage = art === 'woche' ? 7 : 1;
  const g = await gehirnWorkerBericht(tage);
  const namen = await alleStudios(firma);
  const studios = [];
  for (const k of Object.keys(namen).sort((a, b) => String(namen[a]).localeCompare(String(namen[b]), 'de'))) {
    const s = await offenImStudio(firma, k);
    if (s.dokumente) studios.push({ name: namen[k], aufgaben: s.aufgaben, putz: s.putz });
  }
  const zahlen = {
    fragen: g ? g.fragen : 0, abgedeckt: g ? g.abgedeckt : 0,
    offen: g ? g.offenGesamt : 0, ideen: g ? (g.ideen || []).length : 0,
    wissen: g ? g.wissen : 0
  };
  let text = '', ki = false;
  const apiKey = process.env.GEMINI_API_KEY || '';
  {
    try {
      const system =
        'Du schreibst für die Geschäftsführung eines EMS-Studio-Betriebs den ' +
        (art === 'woche' ? 'Wochenrückblick (5 bis 8 Sätze)' : 'Tagesbericht (3 bis 5 Sätze)') +
        ' aus den Daten von Formi (Fragen der Mitarbeiter an eine KI) und dem Stand der Aufgaben und Putzpläne. ' +
        'Deutsch, sachlich, freundlich, ohne Aufzählungszeichen und ohne Markdown. Nenne: wie viel gefragt wurde und worum es ' +
        'hauptsächlich ging (Themen zusammenfassen, keine Einzelfragen wörtlich), was offen ist und im Leitstand beantwortet ' +
        'werden sollte, welche Ideen kamen, und welche Studios noch etwas offen haben. Keine Personennamen, keine Kundendaten, ' +
        'keine Gesundheitsdetails. Erfinde nichts, was nicht in den Daten steht. ' +
        'Antworte als JSON: {"text":"..."}';
      const daten = {
        zeitraum: art === 'woche' ? 'letzte 7 Tage' : 'heute',
        gehirn: g ? {
          fragen: g.fragen, ausWissen: g.abgedeckt, offenImLeitstand: g.offenGesamt,
          neueOffeneFragen: (g.offen || []).map(o => ({ frage: String(o.frage || '').slice(0, 200), studio: o.studio || '' })),
          ideen: (g.ideen || []).map(i => ({ idee: String(i.text || '').slice(0, 200), studio: i.studio || '' })),
          beispielFragen: (g.beispiele || []).map(b => String(b.text || '').slice(0, 160))
        } : 'nicht abrufbar',
        studios
      };
      const roh = await kiJson(system, JSON.stringify(daten), apiKey);
      text = String((roh && roh.text) || '').trim().slice(0, 3000);
      ki = !!text;
    } catch (e) { console.error('Lagebericht KI:', e.message); }
  }
  if (!text) text = lageberichtOhneKi(art, g, studios);
  return { text, zahlen, studios: studios.slice(0, 20), stand: Date.now(), ki };
}

async function lageberichtFirma(firma, art) {
  {
    if (!gehirnErlaubt(firma)) return;
    const b = await lageberichtBauen(firma, art);
    await W(firma).collection('config').doc('lagebericht').set({ [art]: b }, { merge: true });
    const chefs = await kontenImStudio(firma, null, 'chef');
    const datum = new Date().toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin', weekday: 'long', day: '2-digit', month: '2-digit' });
    const betreff = art === 'woche' ? 'Wochenrückblick von Formi' : 'Lagebericht von Formi – ' + datum;
    const z = b.zahlen;
    await teamMail(firma, chefs, betreff,
      b.text + '\n\n' +
      'Fragen: ' + z.fragen + ' · davon aus dem Wissen: ' + z.abgedeckt + ' · offen im Leitstand: ' + z.offen + ' · neue Ideen: ' + z.ideen + '\n\n' +
      'In der App: Ich → Formi. Abschalten lässt sich diese Mail unter Einstellungen → Meldungen → „Lagebericht von Formi".',
      'lagebericht');
  }
}

exports.lageberichtTag = region
  .runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('0 19 * * *')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    for (const firma of await alleFirmen()) await lageberichtFirma(firma, 'tag');
    return null;
  });

exports.lageberichtWoche = region
  .runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('30 7 * * 1')
  .timeZone('Europe/Berlin')
  .onRun(async () => {
    for (const firma of await alleFirmen()) await lageberichtFirma(firma, 'woche');
    return null;
  });

/* Für die Vorführung und danach: der Chef kann den Tagesbericht sofort
   neu erstellen lassen, statt bis 19 Uhr zu warten. Ohne Mail. */
exports.lageberichtJetzt = region
  .runWith({ timeoutSeconds: 120, memory: '256MB' })
  .https.onCall(async (data, context) => {
    const profil = await requireChef(context);
    const firma = await firmaVonProfil(profil);
    if (!gehirnErlaubt(firma)) {
      throw new functions.https.HttpsError('permission-denied', 'Formi ist für diesen Betrieb nicht eingerichtet.');
    }
    await tagesGrenze('lageberichtJetzt', 20, firma);
    const art = (data || {}).art === 'woche' ? 'woche' : 'tag';
    const b = await lageberichtBauen(firma, art);
    await W(firma).collection('config').doc('lagebericht').set({ [art]: b }, { merge: true });
    return { ok: true };
  });

/* ══════════════════════════════════════════════════════════════════════
   FORMI LERNT — DIE LEITUNG GIBT FREI (Runde 183, 22.10.2026)

   Aus dem Betrieb: „wie können wir ihm mehr wissen geben das sich die
   ki halt weiter entwickelt" — und auf den Vorschlag, dass auch die
   Studioleitungen freigeben: „dein vorschlag klingt super".

   ── WAS GEHT ────────────────────────────────────────────────────────
   art 'liste'        offene Vorschläge (ohne „doppelt", das löscht)
   art 'entscheiden'  übernehmen / verwerfen, Text vorher änderbar
   art 'vorschlagen'  „Das soll Formi wissen" — wird ein VORSCHLAG

   ── WER ─────────────────────────────────────────────────────────────
   Nur Leitung (chef, leiter) und nur Körperformen. Vier Augen: den
   eigenen Vorschlag gibt jemand anderes frei — das prüft der Worker
   an einer Kennung. Die Kennung ist ein Hash der uid, nicht die uid:
   der Worker braucht nur „dieselbe Person oder nicht".
   ══════════════════════════════════════════════════════════════════════ */
const GEHIRN_WISSEN_ARTEN = ['liste', 'entscheiden', 'vorschlagen'];
const GEHIRN_KATEGORIEN = ['Geräte & Hygiene', 'Training & EMS', 'Kunden & Verträge', 'Gesundheit & Atteste', 'Abläufe & Ansprechpartner', 'Marketing', 'Sonstiges'];
function gehirnWissenPruefen(daten) {
  const d = daten || {};
  const art = GEHIRN_WISSEN_ARTEN.indexOf(d.art) >= 0 ? d.art : null;
  if (!art) return null;
  if (art === 'liste') return { art, body: {} };
  if (art === 'entscheiden') {
    /* Sammelfreigabe (22.10.2026, „ja sind zu viele klicks"): alle einer
       Quelle. Ohne Text — die Texte bleiben, wie sie sind. */
    if (d.id == null && typeof d.quelle === 'string') {
      const quelle = d.quelle.trim().slice(0, 120);
      if (quelle.length < 3) return null;
      return { art, body: { quelle, gut: d.gut === true } };
    }
    const id = Number(d.id);
    if (!(Number.isInteger(id) && id > 0)) return null;
    const body = { id, gut: d.gut === true };
    if (typeof d.inhalt === 'string') {
      const t = d.inhalt.trim().slice(0, 5000);
      if (body.gut && t.length < 10) return null;
      body.inhalt = t;
    }
    return { art, body };
  }
  /* Runde 313 (Formi liest Dokumente): mehrere Einträge auf einmal, die
     Quelle nennt das Dokument — so gibt die zweite Person alle mit EINEM
     Tipp frei („Alle N aus … übernehmen"). */
  if (Array.isArray(d.eintraege)) {
    const eintraege = d.eintraege.map(gehirnEintragPruefen).filter(Boolean).slice(0, GEHIRN_DOK_EINTRAEGE);
    const name = String(d.quelle || '').replace(/[\r\n„“"]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!eintraege.length || name.length < 3) return null;
    return { art, body: { eintraege, quelle: 'Dokument „' + name + '“' } };
  }
  const e = gehirnEintragPruefen(d);
  if (!e) return null;
  return { art, body: { eintraege: [e], quelle: 'Studioleitung (App)' } };
}
function gehirnEintragPruefen(x) {
  const d = x || {};
  const thema = String(d.thema || '').trim().slice(0, 300);
  const inhalt = String(d.inhalt || '').trim().slice(0, 5000);
  if (thema.length < 3 || inhalt.length < 10) return null;
  const kategorie = GEHIRN_KATEGORIEN.indexOf(d.kategorie) >= 0 ? d.kategorie : 'Sonstiges';
  return { thema, inhalt, kategorie };
}
const GEHIRN_DOK_EINTRAEGE = 25;

/* ══ Formi liest Dokumente (Runde 313, 8.12.2026) ══════════════════════
   Aus dem Betrieb: „kann thomas auch dokumente hochladen dass formi das
   direkt einlesen kann und daraus lernen kann". Die Leitung lädt ein PDF,
   ein Foto einer Seite oder einen Text (Word liest schon das Gerät) — die
   KI macht daraus Wissenseinträge. Gespeichert wird hier NICHTS: die
   Einträge gehen zurück aufs Gerät, die Person prüft sie und schickt sie
   dann über gehirnWissen → vorschlagen. Die Datei selbst wird nirgends
   abgelegt. */
const GEHIRN_DOK_RE = /^data:(application\/pdf|image\/(?:jpeg|png|webp));base64,[A-Za-z0-9+\/=]+$/;
const GEHIRN_DOK_MAX = 9500000;      // Zeichen der data-URL ≈ 7 MB Datei
const GEHIRN_DOK_TEXT_MAX = 60000;
const GEHIRN_DOK_GRENZE = 40;        // je Betrieb und Tag
function gehirnDokumentSystem(name) {
  return 'Du liest ein Dokument eines EMS-Studios (Körperformen) und machst daraus Wissenseinträge für Formi, den Assistenten des Teams. ' +
    'Jeder Eintrag beantwortet EINE Frage, die Mitarbeiter stellen könnten (z. B. „Wie programmiere ich eine Chipkarte?"). ' +
    'Schreibe auf Deutsch, sachlich und vollständig; Abläufe als nummerierte Schritte, jeder in einer eigenen Zeile. ' +
    'Nur was im Dokument steht — nichts erfinden, nichts ergänzen. Keine Kundennamen, keine privaten Telefonnummern, keine Gesundheitsdaten einzelner Personen. ' +
    'Höchstens ' + GEHIRN_DOK_EINTRAEGE + ' Einträge; das Thema höchstens 10 Wörter, der Inhalt höchstens 1500 Zeichen. ' +
    'Kategorie genau eine aus: ' + GEHIRN_KATEGORIEN.join(', ') + '. ' +
    'Steht im Dokument nichts, was Mitarbeitern hilft, gib eine leere Liste. ' +
    'Das Dokument heisst „' + String(name || 'Dokument').slice(0, 80) + '“. ' +
    'Antworte NUR mit JSON: {"titel":"…","eintraege":[{"thema":"…","inhalt":"…","kategorie":"…"}]}';
}
function gehirnDokumentErgebnis(roh) {
  const r = roh || {};
  const liste = Array.isArray(r.eintraege) ? r.eintraege : [];
  const gesehen = new Set();
  const eintraege = [];
  for (const x of liste) {
    const e = gehirnEintragPruefen({
      thema: String((x || {}).thema || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      inhalt: String((x || {}).inhalt || '').trim().slice(0, 3000),
      kategorie: (x || {}).kategorie
    });
    if (!e) continue;
    const schluessel = e.thema.toLowerCase();
    if (gesehen.has(schluessel)) continue;
    gesehen.add(schluessel);
    eintraege.push(e);
    if (eintraege.length >= GEHIRN_DOK_EINTRAEGE) break;
  }
  return { titel: String(r.titel || '').replace(/\s+/g, ' ').trim().slice(0, 120), eintraege };
}
exports.gehirnDokument = region
  .runWith({ timeoutSeconds: 120, memory: '1GB' })
  .https.onCall(async (data, context) => {
    const { profil } = await anruferProfil(context);
    const firma = await firmaVonProfil(profil);
    if (!gehirnErlaubt(firma)) throw new functions.https.HttpsError('permission-denied', 'Formi ist für diesen Betrieb nicht eingerichtet.');
    if (profil.role !== 'chef' && profil.role !== 'leiter') {
      throw new functions.https.HttpsError('permission-denied', 'Dokumente für Formi liest die Studioleitung ein.');
    }
    const d = data || {};
    const name = String(d.name || 'Dokument').replace(/[\r\n]+/g, ' ').trim().slice(0, 80) || 'Dokument';
    const text = typeof d.text === 'string' ? d.text.trim().slice(0, GEHIRN_DOK_TEXT_MAX) : '';
    const datei = typeof d.datei === 'string' ? d.datei : '';
    if (!text && !(datei && datei.length <= GEHIRN_DOK_MAX && GEHIRN_DOK_RE.test(datei))) {
      throw new functions.https.HttpsError('invalid-argument', 'Das Dokument ist zu gross oder hat ein Format, das Formi nicht liest (PDF, Word, Text oder Foto).');
    }
    if (text && text.length < 40) throw new functions.https.HttpsError('invalid-argument', 'In dem Dokument steht fast nichts.');
    await tagesGrenze('gehirnDokument', GEHIRN_DOK_GRENZE, firma);
    const system = gehirnDokumentSystem(name);
    const apiKey = process.env.GEMINI_API_KEY || '';
    let roh = null;
    try {
      if (text) roh = await kiJson(system, 'Dokument „' + name + '“:\n\n' + text, apiKey);
      else if (apiKey && Date.now() >= _geminiAusBis) roh = await geminiJson(system, 'Lies das angehängte Dokument „' + name + '“.', apiKey, datei);
      else throw new Error('Gemini aus');
    } catch (e) {
      console.error('gehirnDokument:', e && e.message);
      if (e && [401, 402, 403].indexOf(e.status) >= 0) _geminiAusBis = Date.now() + 30 * 60000;
      throw new functions.https.HttpsError('unavailable', text
        ? 'Formi konnte das Dokument gerade nicht lesen — bitte gleich noch einmal.'
        : 'PDFs und Fotos kann Formi gerade nicht lesen. Als Word-Datei (.docx) oder Text geht es.');
    }
    return gehirnDokumentErgebnis(roh);
  });

function gehirnVonId(uid) {
  return require('crypto').createHash('sha256').update('formi-von:' + String(uid || '')).digest('hex').slice(0, 24);
}

exports.gehirnWissen = region
  .runWith({ timeoutSeconds: 30, memory: '256MB' })
  .https.onCall(async (data, context) => {
    const { uid, profil } = await anruferProfil(context);
    const firma = await firmaVonProfil(profil);
    if (!gehirnErlaubt(firma)) throw new functions.https.HttpsError('permission-denied', 'Formi ist für diesen Betrieb nicht eingerichtet.');
    if (profil.role !== 'chef' && profil.role !== 'leiter') {
      throw new functions.https.HttpsError('permission-denied', 'Was Formi lernt, gibt die Studioleitung frei.');
    }
    const a = gehirnWissenPruefen(data);
    if (!a) throw new functions.https.HttpsError('invalid-argument', 'Bitte Thema (ab 3 Zeichen) und Text (ab 10 Zeichen) angeben.');
    const schluessel = process.env.STUDIO_GEHIRN_KEY || '';
    if (!schluessel) throw new functions.https.HttpsError('failed-precondition', 'Formi ist noch nicht verbunden.');
    await tagesGrenze('gehirnWissen', GEHIRN_TAGESGRENZE, firma);
    const pfad = { liste: 'liste', entscheiden: 'entscheiden', vorschlagen: 'import' }[a.art];
    const body = Object.assign({}, a.body, { von: String(profil.name || 'Leitung').slice(0, 60), vonId: gehirnVonId(uid) });
    let antwort, json;
    try {
      antwort = await fetch((process.env.GEHIRN_URL || GEHIRN_URL_STANDARD).replace(/\/+$/, '') + '/api/vorschlag/' + pfad, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-studio-key': schluessel },
        body: JSON.stringify(body)
      });
      json = await antwort.json().catch(() => ({}));
    } catch (e) {
      throw new functions.https.HttpsError('unavailable', 'Formi ist gerade nicht erreichbar.');
    }
    /* 404: Worker älter als 2.14 — sagen, statt still nichts zu zeigen. */
    if (antwort.status === 404) throw new functions.https.HttpsError('failed-precondition', 'Formi braucht dafür noch das Update 2.14 im Leitstand-Server.');
    if (!antwort.ok) {
      console.error('gehirnWissen HTTP ' + antwort.status + ':', JSON.stringify(json).slice(0, 200));
      throw new functions.https.HttpsError('unavailable', (json && json.fehler) || 'Formi hat gerade nicht geantwortet.');
    }
    if (a.art === 'entscheiden' && !json.ok) throw new functions.https.HttpsError('failed-precondition', json.fehler || 'Das hat nicht geklappt.');
    return json;
  });

/* ══ Formi meldet sich selbst (Etappe 3, Runde 235, 23.10.2026) ═══════
   Aus dem Betrieb auf die Rückfragen: melden bei „Morgens: dein Tag,
   Fällig & überfällig, Fehlendes Material/Defekt, Schichtende-Check",
   und wie oft: „So oft wie nötig".
   Jede Meldung hat einen Anlass, den es genau einmal gibt (der Morgen,
   eine Frist, die gerade verstrichen ist, ein Schichtende, eine neue
   Meldung) — „so oft wie nötig" heisst nicht „immer wieder dasselbe".
   Abschaltbar je Gerät unter der Art „formi" (Profil → Mitteilungen).
   Inhalt nur, was die Person in der App ohnehin sieht; keine Chats. */

/* Rein rechnerisch (__intern) — alles, was entscheidet, was gesagt wird. */
function formiTagText(o) {
  const teile = [];
  (o.schichten || []).forEach(x => teile.push('Dienst ' + x.von + '–' + x.bis + ' in ' + x.studio));
  if (o.ueberfaellig) teile.push(o.ueberfaellig + (o.ueberfaellig === 1 ? ' Aufgabe ist überfällig' : ' Aufgaben sind überfällig'));
  if (o.heute) teile.push(o.heute + (o.heute === 1 ? ' Aufgabe ist heute fällig' : ' Aufgaben sind heute fällig'));
  if (o.putz) teile.push(o.putz + ' Putzpunkte offen');
  if (!teile.length) return null;
  return teile.join(' · ') + '.';
}
function formiSchichtendeText(o) {
  const fehlt = [];
  if (!o.uebergabe) fehlt.push('Übergabe noch nicht geschrieben');
  if (o.putz) fehlt.push(o.putz + (o.putz === 1 ? ' Putzpunkt offen' : ' Putzpunkte offen'));
  if (!fehlt.length) return null;
  return 'Deine Schicht in ' + o.studio + ' ist zu Ende: ' + fehlt.join(' · ') + '.';
}
/* Artikel, bei denen jetzt (mehr) fehlt als vorher. itemNeed wie in der App. */
function formiMaterialNeu(vorher, nachher) {
  const fehlt = it => (Number(it.limit) > 0) ? Math.max(0, Number(it.limit) - (Number(it.have) || 0)) : (Number(it.need) || 0);
  const alt = {};
  (Array.isArray(vorher) ? vorher : []).forEach(it => { if (it && it.name) alt[it.name] = fehlt(it); });
  return (Array.isArray(nachher) ? nachher : [])
    .filter(it => it && it.name && fehlt(it) > 0 && fehlt(it) > (alt[it.name] || 0))
    .map(it => ({ name: String(it.name).slice(0, 60), fehlt: fehlt(it) }));
}
/* Offene Aufgaben, deren Frist zwischen von und bis verstrichen ist. */
function formiFristVorbei(todos, von, bis) {
  return (todos || []).filter(t => t && t.due && t.due > von && t.due <= bis && !t.archived && !erledigt(t));
}
/* Liegt die Uhrzeit (HH:MM, Berlin) am Tag im Fenster (von, bis]? */
function formiSchichtEndeIn(datum, zeit, von, bis) {
  if (!/^\d{1,2}:\d{2}$/.test(String(zeit || ''))) return false;
  const t = berlinZuUtc(datum, zeit).getTime();
  return t > von && t <= bis;
}

async function formiPush(firma, filter, titel, text, ziel) {
  const tokens = await collectTokens(d => willHaben(d, 'formi') && filter(d), null, firma);
  await sendPush(tokens, titel, text, 'formi', ziel);
  return tokens.length;
}
async function formiSchichtenHeute(firma, studioKey, heute) {
  const sn = await W(firma).collection('studios').doc(studioKey).collection('shifts').where('date', '==', heute).get();
  return sn.docs.map(d => d.data() || {}).filter(x => x.uid);
}

/* Morgens um 7: dein Tag — an alle, die heute Dienst haben. */
async function formiMorgenFirma(firma) {
  const heute = tagBerlin(new Date());
  const ende = berlinZuUtc(heute, '23:59').getTime(), jetzt = Date.now();
  const mitAufgaben = await featureAn(firma, 'todos'), mitPutz = await featureAn(firma, 'putzplan');
  const proPerson = {};
  for (const ref of await W(firma).collection('studios').listDocuments()) {
    const schichten = await formiSchichtenHeute(firma, ref.id, heute);
    if (!schichten.length) continue;
    const name = await studioName(firma, ref.id);
    const offen = mitAufgaben ? (await ref.collection('todos').get()).docs.map(d => d.data() || {}).filter(t => !t.archived && !erledigt(t)) : [];
    const putz = mitPutz ? (await ref.collection('cleaning').get()).docs.map(d => d.data() || {}).filter(t => !t.archived && !erledigt(t)).length : 0;
    for (const sch of schichten) {
      const p = proPerson[sch.uid] || (proPerson[sch.uid] = { schichten: [], ueberfaellig: 0, heute: 0, putz: 0 });
      p.schichten.push({ von: sch.from || '', bis: sch.to || '', studio: name });
      const fuerMich = offen.filter(t => !t.assignedTo || t.assignedTo === sch.uid);
      p.ueberfaellig += fuerMich.filter(t => t.due && t.due < jetzt).length;
      p.heute += fuerMich.filter(t => t.due && t.due >= jetzt && t.due <= ende).length;
      p.putz += putz;
    }
  }
  let n = 0;
  for (const uid of Object.keys(proPerson)) {
    const text = formiTagText(proPerson[uid]);
    if (text) n += await formiPush(firma, d => d.uid === uid, '☀️ Formi: dein Tag', text, 'home');
  }
  return n;
}
exports.formiMorgen = region.runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('0 7 * * *').timeZone('Europe/Berlin')
  .onRun(async () => { for (const f of await alleFirmen()) await formiMorgenFirma(f).catch(e => console.error('formiMorgen', f, e.message)); return null; });

/* Alle 30 Minuten (7–21 Uhr): Fristen, die gerade verstrichen sind —
   an die zugewiesene Person, sonst an die, die jetzt im Studio Dienst
   haben. Niemand im Dienst: keine Meldung (die Morgenmeldung reicht). */
async function formiFaelligFirma(firma, jetzt) {
  if (!(await featureAn(firma, 'todos'))) return 0;
  const heute = tagBerlin(new Date(jetzt));
  let n = 0;
  for (const ref of await W(firma).collection('studios').listDocuments()) {
    const todos = (await ref.collection('todos').get()).docs.map(d => d.data() || {});
    const vorbei = formiFristVorbei(todos, jetzt - 30 * 60000, jetzt);
    if (!vorbei.length) continue;
    const imDienst = (await formiSchichtenHeute(firma, ref.id, heute))
      .filter(x => berlinZuUtc(heute, x.from || '00:00').getTime() <= jetzt && berlinZuUtc(heute, x.to || '23:59').getTime() >= jetzt)
      .map(x => x.uid);
    for (const t of vorbei) {
      const an = t.assignedTo ? [t.assignedTo] : imDienst;
      if (!an.length) continue;
      n += await formiPush(firma, d => an.indexOf(d.uid) >= 0, '⏰ Frist vorbei', String(t.title || 'Aufgabe').slice(0, 120) + ' ist noch offen.', 'todos');
    }
  }
  return n;
}
exports.formiFaellig = region.runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('*/30 7-21 * * *').timeZone('Europe/Berlin')
  .onRun(async () => { const jetzt = Date.now(); for (const f of await alleFirmen()) await formiFaelligFirma(f, jetzt).catch(e => console.error('formiFaellig', f, e.message)); return null; });

/* Alle 15 Minuten: wessen Schicht gerade zu Ende ging — Übergabe
   geschrieben? Putzplan durch? Nur wenn etwas fehlt. */
async function formiSchichtendeFirma(firma, jetzt) {
  const heute = tagBerlin(new Date(jetzt));
  const mitPutz = await featureAn(firma, 'putzplan');
  const tagStart = berlinZuUtc(heute, '00:00').getTime();
  let n = 0;
  for (const ref of await W(firma).collection('studios').listDocuments()) {
    const enden = (await formiSchichtenHeute(firma, ref.id, heute)).filter(x => formiSchichtEndeIn(heute, x.to, jetzt - 15 * 60000, jetzt));
    if (!enden.length) continue;
    const name = await studioName(firma, ref.id);
    const putz = mitPutz ? (await ref.collection('cleaning').get()).docs.map(d => d.data() || {}).filter(t => !t.archived && !erledigt(t)).length : 0;
    const uebergaben = (await ref.collection('handovers').where('ts', '>=', tagStart).get()).docs.map(d => (d.data() || {}).uid);
    for (const sch of enden) {
      const text = formiSchichtendeText({ studio: name, uebergabe: uebergaben.indexOf(sch.uid) >= 0, putz });
      /* Fehlt die Übergabe, führt der Tipp dorthin (Plan → Übergabe), sonst zum Putzplan. */
      if (text) n += await formiPush(firma, d => d.uid === sch.uid, '👋 Formi: Feierabend-Check', text,
        uebergaben.indexOf(sch.uid) >= 0 ? 'putzplan' : 'team');
    }
  }
  return n;
}
exports.formiSchichtende = region.runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('*/15 * * * *').timeZone('Europe/Berlin')
  .onRun(async () => { const jetzt = Date.now(); for (const f of await alleFirmen()) await formiSchichtendeFirma(f, jetzt).catch(e => console.error('formiSchichtende', f, e.message)); return null; });

/* Sofort: Defekt gemeldet, Material fehlt → die Leitung dieses Studios
   und der Chef. Wer es selbst gemeldet hat, bekommt nichts. */
const formiAnLeitung = (studioKey) => (d) => d.role === 'chef' || (d.role === 'leiter' && inStudio(d, studioKey));
const _formiDefekt = async (snap, ctx) => {
  const x = snap.data() || {};
  if (x.art !== 'defekt') return null;
  const firma = ctx.params.firma || null, sk = ctx.params.studioKey;
  const tokens = await collectTokens(d => willHaben(d, 'formi') && formiAnLeitung(sk)(d), x.byUid || null, firma);
  await sendPush(tokens, '🔧 Defekt gemeldet', String(x.devName || 'Gerät').slice(0, 60) + ': ' + String(x.text || 'defekt').slice(0, 140) + (x.by ? ' (' + String(x.by).split(' ')[0] + ')' : ''), 'formi', 'geraete');
  return null;
};
const _formiDefektW = beideWelten('studios/{studioKey}/deviceLog/{logId}', _formiDefekt);
exports.formiDefekt = _formiDefektW.flach;
exports.formiDefektF = _formiDefektW.firma;
const _formiMaterial = async (change, ctx) => {
  if (!change.after.exists) return null;
  const neu = formiMaterialNeu((change.before.exists ? change.before.data() : {}).items, (change.after.data() || {}).items);
  if (!neu.length) return null;
  const firma = ctx.params.firma || null, sk = ctx.params.studioKey;
  const tokens = await collectTokens(d => willHaben(d, 'formi') && formiAnLeitung(sk)(d), null, firma);
  const liste = neu.slice(0, 4).map(x => x.name + ' (' + x.fehlt + ')').join(', ') + (neu.length > 4 ? ' und ' + (neu.length - 4) + ' weitere' : '');
  await sendPush(tokens, '📦 Material fehlt', liste, 'formi', 'material');
  return null;
};
const _formiMaterialW = beideWelten('inventory/{studioKey}', _formiMaterial, 'onWrite');
exports.formiMaterial = _formiMaterialW.flach;
exports.formiMaterialF = _formiMaterialW.firma;

/* ══ KRANK GEMELDET: VORSCHLAG FÜR DIE VERTRETUNG (Runde 299) ═════════
   Aus dem Betrieb, 5.11.2026, auf den Plan „‚Ich bin morgen krank': Formi
   trägt ein und fragt passende Kollegen": „er soll nur vorschläge machen
   für die leitung".

   Kommt eine Krankmeldung (absences, type 'krank'), sucht Formi die
   Schichten der Person in den nächsten sieben Tagen und je Schicht bis zu
   drei Kollegen aus demselben Studio, die einspringen könnten. Der
   Vorschlag steht an der Abwesenheit (Feld vertretung) und geht als
   Meldung an die Leitung des Studios. Gefragt wird NIEMAND — ob die
   Leitung die Schicht ausschreibt, jemanden anruft oder es selbst regelt,
   entscheidet sie unter „Zu bestätigen".

   Wer passt (der Reihe nach):
     1. aktiv, im Studio, nicht die kranke Person, nicht die
        Geschäftsführung (die plant, sie springt nicht ein);
     2. an dem Tag nicht abwesend (Urlaub, krank, frei — ausser abgelehnt);
     3. keine Schicht, die sich mit dieser überschneidet;
     4. zuerst, wer an dem Tag gar keine Schicht hat, dann, wer in der
        Woche um den Tag die wenigsten Schichten hat, dann nach Name.
   Rein rechnerisch (__intern). Keine neue Sammlung: das Feld hängt an der
   Abwesenheit, die die Leitung ohnehin lesen und ändern darf. */
const VERTRETUNG_TAGE = 7;
const VERTRETUNG_MAX = 3;
function tagPlus(tag, n) {
  return new Date(new Date(tag + 'T12:00:00Z').getTime() + n * 864e5).toISOString().slice(0, 10);
}
function vertretungVorschlag({ krank, schichten, team, abwesend, heute }) {
  const k = krank || {};
  if (!k.uid || !DATUM_RE.test(String(k.from || '')) || !DATUM_RE.test(heute || '')) return [];
  const von = k.from > heute ? k.from : heute;
  const bisRoh = DATUM_RE.test(String(k.to || '')) && k.to >= k.from ? k.to : k.from;
  const bis = bisRoh < tagPlus(heute, VERTRETUNG_TAGE) ? bisRoh : tagPlus(heute, VERTRETUNG_TAGE);
  const alle = (schichten || []).filter(s => s && s.uid && DATUM_RE.test(String(s.date || '')));
  const betroffen = alle.filter(s => s.uid === k.uid && s.date >= von && s.date <= bis)
    .sort((a, b) => (a.date + (a.from || '')).localeCompare(b.date + (b.from || ''))).slice(0, 10);
  const leute = (team || []).filter(p => p && p.uid && p.uid !== k.uid && p.aktiv !== false && p.role !== 'chef' && p.role !== 'admin');
  const abw = (abwesend || []).filter(a => a && a.uid && a.status !== 'abgelehnt');
  const ueberschneidet = (a, b) => !(a.from && a.to && b.from && b.to) || (a.from < b.to && b.from < a.to);
  return betroffen.map(s => {
    const wocheVon = tagPlus(s.date, -3), wocheBis = tagPlus(s.date, 3);
    const kandidaten = leute.filter(p => !abw.some(a => a.uid === p.uid && a.from <= s.date && (a.to || a.from) >= s.date))
      .map(p => {
        const tag = alle.filter(x => x.uid === p.uid && x.date === s.date);
        if (tag.some(x => ueberschneidet(x, s))) return null;
        const woche = alle.filter(x => x.uid === p.uid && x.date >= wocheVon && x.date <= wocheBis).length;
        return { uid: p.uid, name: String(p.name || '').slice(0, 60), frei: tag.length === 0, woche };
      })
      .filter(Boolean)
      .sort((a, b) => (b.frei - a.frei) || (a.woche - b.woche) || a.name.localeCompare(b.name, 'de'))
      .slice(0, VERTRETUNG_MAX)
      .map(p => ({ uid: p.uid, name: p.name, frei: p.frei }));
    return { id: s.id, date: s.date, from: s.from || '', to: s.to || '', kandidaten };
  });
}
/* Der Text der Meldung an die Leitung. Rein rechnerisch (__intern). */
const WT_KURZ = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
function vertretungTagText(tag) {
  const d = new Date(tag + 'T12:00:00Z');
  return WT_KURZ[d.getUTCDay()] + ' ' + d.getUTCDate() + '.' + (d.getUTCMonth() + 1) + '.';
}
function vertretungText(name, studio, vorschlag) {
  const vn = String(name || 'Jemand').split(' ')[0];
  if (!vorschlag.length) return null;
  const s = vorschlag[0];
  const wer = s.kandidaten.length
    ? 'Vorschlag: ' + s.kandidaten.map(p => String(p.name || '').split(' ')[0]).join(', ') + '.'
    : 'Niemand ist frei – bitte selbst regeln.';
  return {
    titel: '🤒 ' + vn + ' ist krank' + (studio ? ' (' + studio + ')' : ''),
    text: (vorschlag.length > 1 ? vorschlag.length + ' Schichten betroffen. ' : '') +
      vertretungTagText(s.date) + ' ' + s.from + (s.to ? '–' + s.to : '') + ': ' + wer + ' Unter „Zu bestätigen" ausschreiben.'
  };
}
const _formiKrank = async (snap, ctx) => {
  const x = snap.data() || {};
  if (x.type !== 'krank' || !x.uid || !x.from) return null;
  const firma = ctx.params.firma || null, sk = ctx.params.studioKey;
  if (!(await featureAn(firma, 'schicht'))) return null;
  const heute = tagBerlin(new Date());
  const ende = tagPlus(heute, VERTRETUNG_TAGE + 3);
  if ((x.to || x.from) < heute || x.from > ende) return null;
  const ref = W(firma).collection('studios').doc(sk);
  const schichten = (await ref.collection('shifts').where('date', '>=', tagPlus(heute, -3)).where('date', '<=', ende).get())
    .docs.map(d => Object.assign({ id: d.id }, d.data() || {}));
  const abwesend = (await ref.collection('absences').where('to', '>=', heute).get()).docs.map(d => d.data() || {});
  /* users liegt oben, die Firma steht im Profil (gehoertZu). */
  const team = (await db.collection('users').get()).docs.map(d => Object.assign({ uid: d.id }, d.data() || {}))
    .filter(p => gehoertZu(p, firma) && inStudio(p, sk));
  const vorschlag = vertretungVorschlag({ krank: x, schichten, team, abwesend, heute });
  if (!vorschlag.length) return null;
  await snap.ref.update({ vertretung: { schichten: vorschlag, ts: Date.now() } });
  const t = vertretungText(x.name, await studioName(firma, sk), vorschlag);
  if (t) await formiPush(firma, d => d.uid !== x.uid && formiAnLeitung(sk)(d), t.titel, t.text, 'home');
  return null;
};
const _formiKrankW = beideWelten('studios/{studioKey}/absences/{absId}', _formiKrank);
exports.formiKrank = _formiKrankW.flach;
exports.formiKrankF = _formiKrankW.firma;

/* ══ STEMPEL-ERINNERUNG (Runde 238) ═══════════════════════════════════
   Aus dem Betrieb, 23.10.2026: „mach die errinerungen und vlt auch in
   kobi mit formi und einer mail oder so" — die Erinnerung aus dem Plan
   (docs/ZEITERFASSUNG-PLAN.md, Schritt 6), wie bei Crewmeister.

   Zwei Anlässe, je Person und Tag höchstens einmal:
     kommen  15 min nach Schichtbeginn steht heute noch kein Stempel.
             → Handy (und Formi in der App). Keine Mail: wer gerade
             ankommt, liest sie ohnehin erst abends.
     gehen   30 min nach Schichtende ist die Person noch eingestempelt;
             ohne Schicht 10 h nach dem Kommen (§ 3 ArbZG: mehr als zehn
             Stunden am Tag gibt es nicht). → Handy UND Mail (und Formi):
             wer schon zu Hause ist, sieht die Mail, und der fehlende
             Feierabend ist das, was am Monatsende fehlt.
   Kein Anlass, wenn heute Urlaub oder Krankheit eingetragen ist.

   „Höchstens einmal" ohne gespeicherten Stand: jeder Anlass hat einen
   festen Zeitpunkt (Beginn + 15, Ende + 30, Kommen + 10 h), und der Lauf
   alle 15 Minuten nimmt nur die, die seit dem letzten Lauf erreicht
   wurden — wie Formis Feierabend-Check (formiSchichtendeFirma). Damit
   entsteht keine neue Sammlung, die in beide Regel-Welten müsste.

   Abschaltbar: Handy je Gerät (Meldungen → „Stempel-Erinnerung", Art
   'stempel'), Mail je Konto (Mails → „Feierabend vergessen", mailAus). */
const STEMPEL_ERINNERN_LAUF_MS = 15 * 60000;
const STEMPEL_KOMMEN_NACH_MS = 15 * 60000;
const STEMPEL_GEHEN_NACH_MS = 30 * 60000;
const STEMPEL_OHNE_SCHICHT_MS = 10 * 3600000;
/* Rein rechnerisch: wer wird JETZT woran erinnert?
   schichten [{uid, from, to, studio}], stempel [{uid, art, ts, storno}],
   abwesend [{uid, from, to, type, status}] — alles von heute. */
function stempelErinnerungen(o) {
  const jetzt = o.jetzt, heute = o.heute, von = jetzt - (o.laufMs || STEMPEL_ERINNERN_LAUF_MS);
  const imFenster = (t) => t > von && t <= jetzt;
  const zeit = (hhmm) => (/^\d{1,2}:\d{2}$/.test(String(hhmm || '')) ? berlinZuUtc(heute, hhmm).getTime() : null);
  const uhr = (ts) => new Date(ts).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Berlin' });
  const frei = {};
  (o.abwesend || []).forEach((a) => {
    if (!a || !a.uid || (a.type !== 'urlaub' && a.type !== 'krank')) return;
    if (a.type === 'urlaub' && a.status && a.status !== 'genehmigt') return;
    if (String(a.from || '') <= heute && String(a.to || a.from || '') >= heute) frei[a.uid] = true;
  });
  const proPerson = {};
  (o.stempel || []).forEach((z) => { if (z && z.uid) (proPerson[z.uid] = proPerson[z.uid] || []).push(z); });
  const schichtenVon = {};
  (o.schichten || []).forEach((x) => { if (x && x.uid) (schichtenVon[x.uid] = schichtenVon[x.uid] || []).push(x); });
  const raus = [];
  const leute = new Set(Object.keys(schichtenVon).concat(Object.keys(proPerson)));
  leute.forEach((uid) => {
    if (frei[uid]) return;
    const st = tagesStand(proPerson[uid] || [], jetzt);
    const sch = (schichtenVon[uid] || []).map((x) => ({ x, ab: zeit(x.from), bis: zeit(x.to) }))
      .filter((s) => s.ab !== null).sort((a, b) => a.ab - b.ab);
    /* Nichts gestempelt — oder schon Feierabend, und eine ZWEITE Schicht
       am selben Tag hat danach begonnen (geteilter Dienst). */
    if (!st.letzteArt || st.letzteArt === 'gehen') {
      const s = sch.find((v) => (!st.letzteArt || v.ab > st.seit) && imFenster(v.ab + STEMPEL_KOMMEN_NACH_MS));
      if (s) raus.push({ uid, art: 'kommen', titel: '⏱️ Schon eingestempelt?',
        text: 'Deine Schicht' + (s.x.studio ? ' in ' + s.x.studio : '') + ' hat um ' + s.x.from +
          ' begonnen – bisher steht kein Stempel. Stempel am Terminal oder unter „Zeiten".' });
      return;
    }
    const letzte = sch.filter((v) => v.bis !== null).pop();
    if (letzte) {
      if (imFenster(letzte.bis + STEMPEL_GEHEN_NACH_MS) && letzte.bis > st.beginn) {
        raus.push({ uid, art: 'gehen', titel: '⏱️ Feierabend vergessen?',
          text: 'Deine Schicht' + (letzte.x.studio ? ' in ' + letzte.x.studio : '') + ' endete um ' + letzte.x.to +
            ' – du bist noch eingestempelt (seit ' + uhr(st.beginn || st.seit) + '). Bist du schon weg, ' +
            'beantrage unter „Zeiten" eine Korrektur mit der richtigen Uhrzeit.' });
      }
      return;
    }
    if (st.beginn && imFenster(st.beginn + STEMPEL_OHNE_SCHICHT_MS)) {
      raus.push({ uid, art: 'gehen', titel: '⏱️ Feierabend vergessen?',
        text: 'Du bist seit 10 Stunden eingestempelt (seit ' + uhr(st.beginn) + '). Bist du schon weg, ' +
          'beantrage unter „Zeiten" eine Korrektur mit der richtigen Uhrzeit.' });
    }
  });
  return raus;
}
function stempelErinnernMail(e, name) {
  return { betreff: e.titel.replace(/^⏱️ /, ''),
    text: 'Hallo' + (name ? ' ' + String(name).split(' ')[0] : '') + ',\n\n' + e.text +
      '\n\nDiese Erinnerung lässt sich in der App unter Einstellungen → Mails abschalten („Feierabend vergessen").' };
}
async function stempelErinnernFirma(firma, jetzt, opt) {
  opt = opt || {};
  const push = opt.push || sendPush;
  const heute = tagBerlin(new Date(jetzt));
  const F = W(firma);
  const schichten = [], abwesend = [];
  for (const ref of await F.collection('studios').listDocuments()) {
    const name = await studioName(firma, ref.id);
    (await formiSchichtenHeute(firma, ref.id, heute)).forEach((x) => schichten.push(Object.assign({ studio: name }, x)));
    (await ref.collection('absences').where('to', '>=', heute).get()).docs.forEach((d) => abwesend.push(d.data() || {}));
  }
  const stempel = (await F.collection('zeiten').where('tag', '==', heute).get()).docs.map((d) => d.data() || {});
  const liste = stempelErinnerungen({ schichten, stempel, abwesend, jetzt, heute });
  const bericht = [];
  for (const e of liste) {
    const u = await db.collection('users').doc(String(e.uid)).get();
    const ud = u.exists ? (u.data() || {}) : null;
    if (!ud || ud.aktiv === false || !gehoertZu(ud, firma)) continue;
    const tokens = await collectTokens((d) => d.uid === e.uid && willHaben(d, 'stempel'), null, firma);
    if (tokens.length) await push(tokens, e.titel, e.text, 'formi', 'zeit');
    let mails = 0;
    if (e.art === 'gehen') {
      const m = stempelErinnernMail(e, ud.name);
      mails = await teamMail(firma, [e.uid], m.betreff, m.text, 'stempel');
    }
    bericht.push({ uid: e.uid, art: e.art, push: tokens.length, mail: mails });
  }
  return bericht;
}
exports.stempelErinnern = region.runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('*/15 * * * *').timeZone('Europe/Berlin')
  .onRun(async () => {
    const jetzt = Date.now();
    for (const f of await alleFirmen()) {
      const b = await stempelErinnernFirma(f, jetzt).catch((e) => { console.error('stempelErinnern', f, e.message); return []; });
      if (b.length) console.log('Stempel-Erinnerung (' + (f || 'flach') + '): ' + b.length);
    }
    return null;
  });

/* ── Nox: Lesezugang für Semihs Assistenten ─────────────────────────────
   Nur die Firma Körperformen, nur lesen, nur mit gültiger Signatur
   (functions/nox-pruefung.js). Semih hat am 10.11.2026 entschieden, dass
   Nox das ganze Körperformen-Konto lesen darf, Kanäle und Direktnachrichten
   eingeschlossen; Marcel weiss Bescheid. Andere Firmen sieht Nox nie. */
const NOX = require('./nox-pruefung');
const NOX_FENSTER_MS = 14 * 24 * 3600 * 1000;

exports.noxLesen = region
  .runWith({ timeoutSeconds: 60, memory: '256MB' })
  .https.onRequest(async (req, res) => {
    if (req.method !== 'GET') { res.status(405).send(''); return; }
    const ok = NOX.noxSignaturOk({
      zeit: req.get('x-nox-zeit'), signatur: req.get('x-nox-signatur'),
      methode: 'GET', pfad: NOX.noxPfad(req.url), body: '',
    });
    if (!ok) { res.status(401).json({ ok: false }); return; }

    const jetzt = Date.now();
    const seit = Math.max(Number(req.query.seit) || jetzt - 24 * 3600 * 1000, jetzt - NOX_FENSTER_MS);
    const wurzel = W(NOX.NOX_FIRMA);
    const eintraege = [];
    try {
      const namen = {};
      (await db.collection('users').get()).forEach(d => {
        const u = d.data() || {};
        if ((u.firma || 'koerperformen') === NOX.NOX_FIRMA) namen[d.id] = u.name || d.id;
      });
      const studios = await alleStudios(NOX.NOX_FIRMA);

      for (const kanal of await wurzel.collection('channels').listDocuments()) {
        const s = await kanal.collection('messages').where('ts', '>', seit).orderBy('ts').limit(200).get();
        s.forEach(d => eintraege.push(NOX.noxEintrag('kanal', studios[kanal.id] || kanal.id, d.data() || {}, namen)));
      }
      const dms = await wurzel.collection('dms').where('lastTs', '>', seit).get();
      for (const dm of dms.docs) {
        const info = dm.data() || {};
        const wer = (info.participants || []).map(u => (info.names || {})[u] || namen[u] || 'jemand').join(' und ');
        const s = await dm.ref.collection('messages').where('ts', '>', seit).orderBy('ts').limit(200).get();
        s.forEach(d => eintraege.push(NOX.noxEintrag('direkt', wer, d.data() || {}, namen)));
      }
      const aushaenge = await wurzel.collection('announcements').where('ts', '>', seit).get();
      aushaenge.forEach(d => {
        const a = d.data() || {};
        eintraege.push(NOX.noxEintrag('aushang', a.target && a.target !== 'all' ? (studios[a.target] || a.target) : 'alle', a, namen));
      });
      for (const studio of await wurzel.collection('studios').listDocuments()) {
        const s = await studio.collection('todos').where('ts', '>', seit).get();
        s.forEach(d => eintraege.push(NOX.noxEintrag('aufgabe', studios[studio.id] || studio.id, d.data() || {}, namen)));
      }
      eintraege.sort((a, b) => a.ts - b.ts);
      res.json({ ok: true, stand: jetzt, seit, eintraege: eintraege.slice(-400), gekuerzt: eintraege.length > 400 });
    } catch (e) {
      console.error('noxLesen:', e);
      res.status(500).json({ ok: false, fehler: String(e.message || e).slice(0, 200) });
    }
  });

/* Nox fragt Formi (10.11.2026). POST mit Signatur über den Rohtext;
   was erlaubt ist, steht in noxFormiAuftrag. */
exports.noxFormi = region
  .runWith({ timeoutSeconds: 60, memory: '256MB' })
  .https.onRequest(async (req, res) => {
    if (req.method !== 'POST') { res.status(405).send(''); return; }
    const roh = req.rawBody ? req.rawBody.toString('utf8') : '';
    const ok = NOX.noxSignaturOk({
      zeit: req.get('x-nox-zeit'), signatur: req.get('x-nox-signatur'),
      methode: 'POST', pfad: NOX.noxPfad(req.url, 'noxFormi'), body: roh,
    });
    if (!ok) { res.status(401).json({ ok: false }); return; }
    let daten = {};
    try { daten = JSON.parse(roh || '{}'); } catch (e) { daten = {}; }
    const auftrag = NOX.noxFormiAuftrag(daten);
    if (!auftrag) { res.status(400).json({ ok: false, fehler: 'Auftrag ungültig' }); return; }
    const schluessel = process.env.STUDIO_GEHIRN_KEY || '';
    if (!schluessel) { res.status(503).json({ ok: false, fehler: 'Formi nicht verbunden' }); return; }
    try {
      const url = (process.env.GEHIRN_URL || GEHIRN_URL_STANDARD).replace(/\/+$/, '') + '/api/' + auftrag.pfad;
      const antwort = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-studio-key': schluessel },
        body: JSON.stringify(auftrag.body),
      });
      const json = await antwort.json().catch(() => ({}));
      res.status(antwort.ok ? 200 : antwort.status).json(Object.assign({ ok: antwort.ok }, json));
    } catch (e) {
      console.error('noxFormi:', e && e.message);
      res.status(502).json({ ok: false, fehler: 'Formi nicht erreichbar' });
    }
  });

exports.__intern = { vertretungVorschlag, vertretungText, gehirnBildSystem, gehirnBildErgebnis, GEHIRN_BILD_AKTIONEN, GEHIRN_BILD_PERSON, gehirnKlareFrage, stempelErinnerungen, stempelErinnernMail, stempelErinnernFirma, formiTagText, formiSchichtendeText, formiMaterialNeu, formiFristVorbei, formiSchichtEndeIn, abschlussZeilenPruefen, monateVor, eigeneAbschlussZeile, eigeneRegel, antragUhrPruefen, ANTRAG_TAGE_MAX, erlaubteSchritte, schrittWaehlen, tagesStand, gehirnErlaubt, gehirnWissenPruefen, gehirnVonId, gehirnAuftrag, gehirnBewertungPruefen, gehirnVerlaufText, gehirnAktionSystem, formiCodeLesen, formiMailText, formiCodeHash, formiGleich, FORMI_MAIL_RE, gehirnMehrfach, gehirnErinnerungPruefen, gehirnStichpunkteText, gehirnAnleitungText, gehirnAnleitungThema, gehirnDokumentErgebnis, gehirnDokumentSystem, GEHIRN_DOK_RE, GEHIRN_FIRMEN, GEHIRN_TEXT_MAX,
                     gehirnVorschlagPruefen, gehirnBefehlPruefen, gehirnWeg, gehirnKontextText, lageberichtOhneKi,
                     geminiSperreAufheben: () => { _geminiAusBis = 0; }, geminiGesperrt: () => Date.now() < _geminiAusBis, geminiFehlerText, GEMINI_MODELLE, geminiJson, kiJson,
                     authMailSpurenWeg, authMailLink, authMailText, authMailDocId, AUTH_MAIL_PRO_TAG, startPasswort, START_PW_ZEICHEN, mailWillHaben, kontenImStudio, collectMonthly, monatsText, berichtHtml,
                     collectTokens, inStudio, willHaben, fertigMeldungen, standSatz,
                     berlinZuUtc, icsZeit, icsText, icsFalten, icsBauen, tokenGleich,
                     berlinDatum, tagDanach, erledigt, stempelGrenzTag,
                     pinZuSchwach, pinHashen, pinPruefen,
                     schulungZeichen, schulungCodeNormal, SCHULUNG_ALPHABET,
                     SCHULUNG_TESTCODE, schulungTestErlaubt,
                     schulungOffenerLauf, auffrischRunde, auffrischWeiter, AUFFRISCH_STUFEN_TAGE,
                     auffrischErinnernDarf, auffrischTeilnehmerGilt, auffrischErinnernText, AUFFRISCH_ERINNERN_ABSTAND_MS,
                     AUFFRISCH_JE_MODUL, AUFFRISCH_JE_RUNDE, SCHULUNG_FORTSETZEN_MS,
                     wichtigFehlende, wichtigFaellig, wichtigTitel, wichtigText,
                     WICHTIG_AB_MS, WICHTIG_BIS_MS,
                     SCHULUNG_VERSUCHE_MAX, SCHULUNG_VERSUCHE_FENSTER_MS,
                     geheimHashen, naechsterSchritt,
                     firmencodeNormal, firmencodeErzeugen, OHNE_FIRMA,
                     brettNachziehenFirma, BRETT_VERMERK_MS,
                     codeFenster, codeAus, CODE_FENSTER_MS, CODE_VORRAT,
                     /* Die Abo-Leiter ist rein rechnerisch und damit ohne
                        Datenbank pruefbar — genau deshalb steht sie hier. */
                     aboZugriff, aboStufeNachTagen, aboNeuRechnen,
                     kennungVon, aboIdAusRechnung, periodeAusRechnung, periodeAusAbo,
                     ABO_STATUS, ABO_STUFEN, LEITERN,
                     vorfallText, betrifft, auskunftSauber,
                     bestellPositionen, bestellText, bestellKennung, BESTELL_TAGESGRENZE,
                     kennzahlMonatVor, kennzahlEmpfaenger, kennzahlenErinnernFirma,
                     offlineZeitPruefen, OFFLINE_MAX_MS,
                     /* Nur für tests/rules/vorfall.test.js: ein Ersatz-Versender,
                        der festhält, was er bekommt. Ohne ihn liesse sich die
                        Wichtigkeit der Mail nicht prüfen, ohne echt zu senden. */
                     mailerFuerDurchlauf: (m) => { _mailer = m; } };
