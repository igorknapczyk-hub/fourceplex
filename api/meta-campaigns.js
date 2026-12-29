// Kampanie z Meta Ads. Korzystają z tego stary i nowy Plex, dlatego dotychczasowe pola zostają bez zmian.
// Poprawki: czyta wszystkie kampanie (wcześniej tylko pierwsze 100), a "ostatni rok" to ostatnie 12 miesięcy (wcześniej poprzedni rok kalendarzowy).
const DAY = 864e5, day = t => new Date(t).toISOString().slice(0, 10);
const RANGES = {
  '30d': () => 'date_preset(last_30d)', '90d': () => 'date_preset(last_90d)',
  '12m': () => `time_range(${JSON.stringify({ since: day(Date.now() - 365 * DAY), until: day(Date.now()) })})`,
};
const NUM = 'spend,reach,impressions,clicks,cpm,ctr,frequency';

async function readAll(version, fields, account, token) {
  const start = Date.now(), all = [];
  let url = `https://graph.facebook.com/${version}/act_${account}/campaigns?fields=${encodeURIComponent(fields)}&limit=100&access_token=${encodeURIComponent(token)}`;
  for (let page = 0; url; page++) {
    if (page && (page >= 15 || Date.now() - start > 14000)) return { all, partial: true };
    let raw;
    try { raw = await (await fetch(url, { signal: AbortSignal.timeout(12000) })).json(); }
    catch (e) { if (page) return { all, partial: true }; throw Object.assign(new Error('Błąd połączenia z Meta API'), { code: 502 }); }
    if (raw.error) { if (page) return { all, partial: true }; throw Object.assign(new Error(raw.error.message), { code: 400 }); }
    all.push(...(raw.data || [])); url = raw.paging?.next || null;
  }
  return { all, partial: false };
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  const token = process.env.META_ACCESS_TOKEN, account = String(process.env.META_AD_ACCOUNT_ID || '').replace(/^act_/, '');
  if (!token || !account) return res.status(500).json({ error: 'Brak META_ACCESS_TOKEN lub META_AD_ACCOUNT_ID' });
  const search = String(req.query.search || '').trim().toLowerCase(), range = RANGES[req.query.range] ? req.query.range : '30d';
  const base = `id,name,status,objective,insights.${RANGES[range]()}{${NUM}}`;
  let got;
  try { got = await readAll('v25.0', `${base},created_time,stop_time`, account, token); }
  catch (e) {
    if (e.code === 502) return res.status(502).json({ error: e.message });
    try { got = await readAll('v20.0', base, account, token); }        // gdyby nowsza wersja odmówiła: tak, jak było dotąd
    catch (x) { return res.status(x.code || 500).json({ error: x.message }); }
  }
  const f = v => v ? parseFloat(v) : null, i = v => v ? parseInt(v, 10) : null;
  let campaigns = got.all.map(c => {
    const n = c.insights?.data?.[0] || {};
    return { id: c.id, name: c.name || '', status: c.status, objective: c.objective || null, spend: f(n.spend), reach: i(n.reach), impressions: i(n.impressions), clicks: i(n.clicks), cpm: f(n.cpm), ctr: f(n.ctr), frequency: f(n.frequency),
      created: c.created_time ? c.created_time.slice(0, 10) : null, stop: c.stop_time || null };
  });
  if (search) campaigns = campaigns.filter(c => c.name.toLowerCase().includes(search));
  campaigns.sort((a, b) => (b.status === 'ACTIVE') - (a.status === 'ACTIVE') || (b.spend || 0) - (a.spend || 0));
  return res.status(200).json({ v: 2, campaigns, partial: got.partial, range, fetched_at: new Date().toISOString() });
}

export const config = { maxDuration: 30 };
