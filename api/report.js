// Zgłoszenie z Plexa ("Report to Igor") → pokój na Google Chat.
// Adres pokoju jest tylko na Vercelu (PLEX_CHAT_WEBHOOK). Wysłać może wyłącznie osoba zalogowana kontem @fource.com.
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const clean = (v, max) => String(v ?? '').replace(/[<>]/g, '').replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').trim().slice(0, max);   // bez < > nie da się wstawić @all ani linku

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const hook = process.env.PLEX_CHAT_WEBHOOK || '';
  if (!hook.startsWith('https://chat.googleapis.com/')) return res.status(503).json({ error: 'not_set' });

  let user;
  try {
    if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)), projectId: 'fourceplex-market' });
    user = await getAuth().verifyIdToken(String(req.headers.authorization || '').replace(/^Bearer /, ''));
  } catch (e) { console.error('[report] token', e.code || e.name); return res.status(401).json({ error: 'login' }); }
  if (!user.email_verified || !/^[^@\s]+@fource\.com$/i.test(user.email || '')) return res.status(403).json({ error: 'login' });

  const b = req.body || {}, message = clean(b.message, 2000), facts = (Array.isArray(b.facts) ? b.facts : []).slice(0, 12).map(f => Array.isArray(f) ? [clean(f[0], 40), clean(f[1], 500)] : ['', '']).filter(f => f[0] && f[1]);
  if (!message && !facts.length) return res.status(400).json({ error: 'empty' });
  const text = [`*Plex: ${clean(b.title, 120) || 'Problem reported'}*`, message, facts.map(([k, v]) => `${k}: ${v}`).join('\n'), `From: ${clean(user.email, 100)}`].filter(Boolean).join('\n\n');
  try {
    const r = await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(12000) });
    if (!r.ok) { console.error('[report] chat', r.status); return res.status(502).json({ error: 'chat' }); }
  } catch (e) { console.error('[report] chat', e.name); return res.status(502).json({ error: 'chat' }); }
  return res.status(200).json({ ok: true });
}

export const config = { maxDuration: 30 };
