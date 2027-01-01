// Pobieranie pliku pod właściwą nazwą: link ważny 5 minut, tylko dla zalogowanych.
import { getStorage } from 'firebase-admin/storage';
import { onlyTeam } from './lib/guard.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  if (!await onlyTeam(req, res)) return;
  const { path, name } = req.body || {};
  if (!/^(invoices\/[A-Za-z0-9_-]+|library)\/[A-Za-z0-9_-]+\.[a-z0-9]{1,5}$/.test(String(path))) return res.status(400).json({ error: 'path' });
  const n = String(name || 'file').replace(/[\u0000-\u001f\\/:*?"<>|]+/g, '-').slice(0, 150);
  try {
    const f = getStorage().bucket('fourceplex-market.firebasestorage.app').file(path), [ok] = await f.exists();
    if (!ok) return res.status(404).json({ error: 'missing' });
    const [url] = await f.getSignedUrl({ version: 'v4', action: 'read', expires: Date.now() + 5 * 60000, responseDisposition: `attachment; filename="${n.normalize('NFKD').replace(/[^\x20-\x7e]/g, '')}"; filename*=UTF-8''${encodeURIComponent(n).replace(/['()]/g, c => '%' + c.charCodeAt(0).toString(16))}` });
    return res.status(200).json({ url });
  } catch (e) { console.error('[file]', e.code || e.name, e.message?.slice(0, 200)); return res.status(500).json({ error: 'storage' }); }
}
