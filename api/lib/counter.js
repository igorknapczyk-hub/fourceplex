// netlify/functions/utils/counter.js
// Wspólna logika liczenia biletów (TM + eBilet + zapis do Firebase).
// Importowana przez count-background.js i count-scheduled.js.

import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

function normalize(str) {
  return (str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

let db;
export function getDb() {
  if (db) return db;
  if (!getApps().length) {
    const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    initializeApp({ credential: cert(sa) });
  }
  db = getFirestore();
  return db;
}

export async function getEbiletToken() {
  const res = await fetch(
    `https://login.microsoftonline.com/${process.env.EBILET_TENANT_ID}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type:    'client_credentials',
        client_id:     process.env.EBILET_CLIENT_ID,
        client_secret: process.env.EBILET_CLIENT_SECRET,
        scope:         process.env.EBILET_SCOPE,
      }).toString(),
    }
  );
  const data = await res.json();
  if (!data.access_token) throw new Error('eBilet token error');
  return data.access_token;
}

export async function fetchEbilet(token, eventName, eventDate, altName, eventTime) {
  const target = new Date(eventDate);
  const normMain = normalize(eventName);
  const normAlt  = altName ? normalize(altName) : '';

  // Zapytaj eBilet dla każdej nazwy osobno, deduplikuj wyniki po kluczu event_name|event_time
  const terms = [...new Set([eventName, altName].filter(Boolean))];
  const seenKeys = new Set();
  const allItems = [];

  for (const term of terms) {
    const res = await fetch(process.env.EBILET_GRAPHQL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({
        query: `query($n:String){sales(filter:{event_name:{contains:$n}}orderBy:null){items{event_name event_time event_external_id sales_ticket_count free_seats_without_reservations all_seats sales_gross sales_net}}}`,
        variables: { n: term },
      }),
    });
    const data = await res.json();
    // Dodaj wszystkie rekordy z tego termu których klucze nie wystąpiły w POPRZEDNICH termach
    for (const item of (data?.data?.sales?.items ?? [])) {
      const key = item.event_external_id || `${item.event_name}|${item.event_time}`;
      if (!seenKeys.has(key)) allItems.push(item);
    }
    // Zarejestruj klucze z tego termu na potrzeby dedup kolejnych termów
    for (const item of (data?.data?.sales?.items ?? [])) {
      const key = item.event_external_id || `${item.event_name}|${item.event_time}`;
      seenKeys.add(key);
    }
  }

  // Filtruj po dacie, godzinie (jeśli podana) i nazwie (OR: główna lub alternatywna) — client-side
  const matches = allItems.filter(item => {
    if (!item.event_time) return false;
    const d = new Date(item.event_time);
    if (d.getFullYear() !== target.getFullYear()
     || d.getMonth()    !== target.getMonth()
     || d.getDate()     !== target.getDate()) return false;
    if (eventTime) {
      const [h, m] = eventTime.split(':').map(Number);
      if (d.getHours() !== h || d.getMinutes() !== m) return false;
    }
    const itemNorm = normalize(item.event_name);
    return itemNorm.includes(normMain) || (normAlt && itemNorm.includes(normAlt));
  });

  const paid = matches.filter(m => (m.sales_gross ?? 0) > 0);
  return {
    eb:      paid.reduce((s, m) => s + (m.sales_ticket_count ?? 0), 0),
    remains: matches.reduce((s, m) => s + (m.free_seats_without_reservations ?? 0), 0),
    cap:     matches.reduce((s, m) => s + (m.all_seats ?? 0), 0),
  };
}

export async function getTmSession() {
  const res = await fetch(
    `${process.env.TM_URL}/reports/login?apikey=${process.env.TM_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
      body: new URLSearchParams({
        username: process.env.TM_USERNAME,
        password: Buffer.from(process.env.TM_PASSWORD).toString('base64'),
        market:   process.env.TM_MARKET,
      }).toString(),
    }
  );
  const data = await res.json();
  if (!data.sessionId) throw new Error('TM login error');
  return data.sessionId;
}

// Wersja nie-rzucająca — zwraca null gdy TM niedostępny (np. wygasłe hasło).
// Używana żeby awaria TM nie blokowała zapisu danych z eBilet.
export async function getTmSessionSafe() {
  try { return await getTmSession(); } catch { return null; }
}

// Jedno okno 31 dni z Ticketmastera, do trzech prób. Chwilowa awaria (sieć, 401, 429, 5xx, urwana odpowiedź)
// zwraca null = "nie wiadomo", a nie pustą listę: brak miesiąca zaniżałby wynik i trafiał do historii countów.
// Inne odpowiedzi 4xx traktujemy jak dotąd: brak sprzedaży w tym oknie.
async function fetchTmPeriod(sessionId, period) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(
        `${process.env.TM_URL}/reports/eventSales?apikey=${process.env.TM_API_KEY}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept':       'application/json',
            'sessionId':    sessionId,
            'marketCode':   process.env.TM_MARKET,
          },
          body: JSON.stringify({ from: period.from, to: period.to }),
          signal: AbortSignal.timeout(25000),
        }
      );
      if (res.ok) {
        const data = await res.json();
        return Array.isArray(data) ? data : (data?.transactions ?? []);
      }
      if (![401, 408, 429].includes(res.status) && res.status < 500) return [];
      console.warn(`[fetchTm] okno ${period.from}: HTTP ${res.status}, próba ${attempt}/3`);
    } catch (err) {
      console.warn(`[fetchTm] okno ${period.from}: ${err.message}, próba ${attempt}/3`);
    }
    if (attempt < 3) await new Promise(r => setTimeout(r, attempt * 1000));
  }
  return null;
}

export async function fetchTm(sessionId, eventName, eventDate, onSaleDate, altName, eventTime) {
  const pad = n => String(n).padStart(2, '0');
  const fmt = d => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} 00:00:00`;
  const anchor = new Date(eventDate); anchor.setDate(anchor.getDate() + 7);
  const start  = onSaleDate ? new Date(onSaleDate) : new Date(anchor);
  if (!onSaleDate) start.setDate(start.getDate() - 365);
  const periods = [];
  let cursor = new Date(anchor);
  while (cursor > start) {
    const to   = new Date(cursor);
    const from = new Date(cursor); from.setDate(from.getDate() - 31);
    if (from < start) from.setTime(start.getTime());
    periods.push({ from: fmt(from), to: fmt(to) });
    cursor.setDate(cursor.getDate() - 31);
  }
  const periodResults = await Promise.all(periods.map(p => fetchTmPeriod(sessionId, p)));
  if (periodResults.some(r => r === null)) {
    console.warn(`[fetchTm] NIEPEŁNE dane TM dla "${eventName}" (${eventDate}) — zostaje poprzednia liczba.`);
    return { tm: null, buyers: null };
  }
  const allTrx = periodResults.flat();
  const target = new Date(eventDate);
  let tmTimeFieldMissingWarned = false;
  const filtered = allTrx.filter(t => {
    const titleNorm = normalize(t.eventTitle);
    const matchesMain = titleNorm.includes(normalize(eventName));
    const matchesAlt  = altName && titleNorm.includes(normalize(altName));
    if (!matchesMain && !matchesAlt) return false;
    if (!t.eventDate) return true;
    const p = t.eventDate.split('/');
    if (p.length !== 3) return true;
    const d = new Date(`20${p[2]}-${p[1]}-${p[0]}`);
    if (d.getFullYear() !== target.getFullYear()
     || d.getMonth()    !== target.getMonth()
     || d.getDate()     !== target.getDate()) return false;
    if (eventTime) {
      const tmTime = t.eventTime || t.sessionTime || t.performanceTime || null;
      if (tmTime) {
        if (String(tmTime).trim().slice(0, 5) !== eventTime) return false;
      } else if (!tmTimeFieldMissingWarned) {
        tmTimeFieldMissingWarned = true;
        console.warn(`[fetchTm] TM nie zwraca godziny sesji dla "${eventName}" (${eventDate}) — nie da się rozdzielić dwóch eventów tego samego dnia, liczę razem.`);
      }
    }
    return true;
  });
  let sold = 0;
  const buyers = [];
  filtered.forEach(t => {
    const s = (t.status||'').toLowerCase();
    if (s === 'sold' || s === 'sold reserved') {
      sold++;
      if (!(t.gdprFlags && t.gdprFlags.length)) {
        const city  = (t.city   || '').trim();
        const email = (t.email1 || t.email2 || '').trim();
        if (city || email) {
          buyers.push({
            city:      city || null,
            email:     email || null,
            firstName: (t.firstName || '').trim() || null,
            lastName:  (t.lastName  || '').trim() || null,
          });
        }
      }
    }
    if (s === 'cancelled sale') sold--;
  });
  return { tm: Math.max(0, sold), buyers };
}

export async function saveToFirebase(evId, ev, tm, eb, remains, ebCap, buyers) {
  const db = getDb();
  const evRef = db.collection('ticketing_events').doc(evId);

  // Fallback: jeśli nowo odczytana wartość jest pusta/zerowa, a poprzednia
  // w Firestore była > 0 — to prawdopodobnie awaria API, zostaw poprzednią.
  const prevSnap = await evRef.get();
  const prev = prevSnap.exists ? prevSnap.data() : {};
  const safeTm = (!tm || tm <= 0) && (prev.tm || 0) > 0 ? prev.tm : (tm ?? 0);
  const safeEb = (!eb || eb <= 0) && (prev.eb || 0) > 0 ? prev.eb : eb;
  const fallbackUsed = safeTm !== tm || safeEb !== eb;
  console.log(`[saveToFirebase] ${ev.name || evId} — pobrane: tm=${tm} eb=${eb} | zapisane: tm=${safeTm} eb=${safeEb}${fallbackUsed ? ' ⚠ UŻYTO STAREJ WARTOŚCI (świeże dane puste/zero, poprzednie >0)' : ''}`);

  const tot = Math.max(0, safeTm + safeEb + (ev.other || 0) - (ev.comps || 0));
  const pct = ev.cap ? Math.round(tot / ev.cap * 100) : 0;
  const now = Date.now();
  await evRef.update({
    tm: safeTm, eb: safeEb, remains, ebCap: ebCap || 0,
    updatedAt: now, updatedBy: 'auto', lastCountedAt: now,
  });
  // data w Warszawie: count z ręki tuż po północy nie może nadpisać wczorajszego wpisu
  const [y, m, day] = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Warsaw' }).split('-').map(Number);
  const dateStr = `${day}.${m}.${y}`;
  const sid = `snap_${evId}_${dateStr.replace(/\./g,'_')}`;
  await db.collection('ticketing_snapshots').doc(sid).set({
    eventId: evId, eventName: ev.name, date: dateStr,
    tm: safeTm, eb: safeEb, other: ev.other||0, comps: ev.comps||0, total: tot,
    remains, wraps: ev.wraps||0, pct,
    createdBy: 'auto', createdAt: now,
  });

  if (buyers && buyers.length) {
    await db.collection('ticketing_buyers').doc(evId).set({
      eventId: evId, eventName: ev.name, buyers, updatedAt: now,
    });
  }
}

