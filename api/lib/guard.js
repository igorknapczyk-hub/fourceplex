// Kto może korzystać z serwera Plexa: osoby zalogowane kontem @fource.com oraz poranny count z Vercela.
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

/* zwraca użytkownika; gdy go nie ma, sama wysyła odpowiedź i zwraca null */
export async function onlyTeam(req, res) {
  const no = (code, error) => { res.setHeader('X-Plex-Login', 'no'); res.status(code).json({ error }); return null; };
  const token = String(req.headers?.authorization || '').replace(/^Bearer /, '');
  if (!token) return no(401, 'login');
  try {
    if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)), projectId: 'fourceplex-market' });
    const user = await getAuth().verifyIdToken(token);
    if (user.email_verified && /^[^@\s]+@fource\.com$/i.test(user.email || '')) return user;
    return no(403, 'login');
  } catch (e) {
    console.error('[guard]', e.code || e.name);
    const bad = /^auth\/(id-token|argument|user)/.test(e.code || ''); if (bad) return no(401, 'login');
    res.status(503).json({ error: 'guard' }); return null;
  }
}
/* Vercel sam dołącza CRON_SECRET do zaplanowanych zadań. Dopóki nie jest ustawiony, count działa jak dotąd. */
export function onlyCron(req, res, strict = false) {
  const s = process.env.CRON_SECRET; if (s ? req.headers?.authorization === `Bearer ${s}` : !strict) return true;
  res.status(401).json({ error: 'cron' }); return false;
}
