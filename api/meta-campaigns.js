import { onlyTeam } from './lib/guard.js';
// Kampanie z Meta Ads. Korzystają z tego stary i nowy Plex, dlatego dotychczasowe pola zostają bez zmian.
// Wyniki i lista kampanii idą osobno i równolegle: szybciej, a na koncie jest już ponad 900 kampanii. Gdyby Meta odmówiła, czytamy po staremu, po 100.
const DAY = 864e5, day = t => new Date(t).toISOString().slice(0, 10);
const span = () => ({ since: day(Date.now() - 365 * DAY), until: day(Date.now()) });
const RANGES = { '30d': ['date_preset(last_30d)', 'date_preset=last_30d'], '90d': ['date_preset(last_90d)', 'date_preset=last_90d'], '12m': () => [`time_range(${JSON.stringify(span())})`, 'time_range=' + encodeURIComponent(JSON.stringify(span()))] };
const NUM = 'spend,reach,impressions,clicks,cpm,ctr,frequency';

async function readAll(path, token, until) {
  const all = []; let url = `https://graph.facebook.com/${path}&access_token=${encodeURIComponent(token)}`;
  for (let page = 0; url; page++) {
    const left = until - Date.now(); if (page && left < 1500) return { all, partial: true };
    let raw;
    try { raw = await (await fetch(url, { signal: AbortSignal.timeout(Math.max(1000, left)) })).json(); }
    catch (e) { if (page) return { all, partial: true }; throw Object.assign(new Error('Błąd połączenia z Meta API'), { code: 502 }); }
    if (raw.error) { if (page) return { all, partial: true }; throw Object.assign(new Error(raw.error.message), { code: 400 }); }
    all.push(...(raw.data || [])); url = raw.paging?.next || null;
  }
  return { all, partial: false };
}
async function quick(account, token, when) {
  const until = Date.now() + 12000;
  const [list, nums] = await Promise.all([
    readAll(`v25.0/act_${account}/campaigns?fields=id,name,status,objective,created_time,stop_time&limit=400`, token, until),
    readAll(`v25.0/act_${account}/insights?level=campaign&fields=campaign_id,campaign_name,objective,${NUM}&${when}&limit=400`, token, until),
  ]);
  if (nums.partial) throw new Error('niepełne wyniki');
  const by = new Map(nums.all.map(n => [n.campaign_id, n])), all = list.all.map(c => { const n = by.get(c.id); by.delete(c.id); return { ...c, insights: n && { data: [n] } }; });
  for (const n of by.values()) all.push({ id: n.campaign_id, name: n.campaign_name, status: list.partial ? 'UNKNOWN' : 'ARCHIVED', objective: n.objective, insights: { data: [n] } });   // archiwalne kampanie są tylko w wynikach
  return { all, partial: false };
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!await onlyTeam(req, res)) return;
  const token = process.env.META_ACCESS_TOKEN, account = String(process.env.META_AD_ACCOUNT_ID || '').replace(/^act_/, '');
  if (!token || !account) return res.status(500).json({ error: 'Brak META_ACCESS_TOKEN lub META_AD_ACCOUNT_ID' });
  const search = String(req.query.search || '').trim().toLowerCase(), range = RANGES[req.query.range] ? req.query.range : '30d';
  const [nested, when] = typeof RANGES[range] === 'function' ? RANGES[range]() : RANGES[range];
  const base = `id,name,status,objective,insights.${nested}{${NUM}}`, slow = (v, fields) => readAll(`${v}/act_${account}/campaigns?fields=${encodeURIComponent(fields)}&limit=100`, token, Date.now() + 14000);
  let got;
  try { got = await quick(account, token, when); }
  catch (q) {
    console.error('meta quick', q.message);
    try { got = await slow('v25.0', `${base},created_time,stop_time`); }
    catch (e) {
      if (e.code === 502) return res.status(502).json({ error: e.message });
      try { got = await slow('v20.0', base); } catch (x) { return res.status(x.code || 500).json({ error: x.message }); }
    }
  }
  const f = v => v ? parseFloat(v) : null, i = v => v ? parseInt(v, 10) : null;
  let campaigns = got.all.map(c => {
    const n = c.insights?.data?.[0] || {};
    return { id: c.id, name: c.name || '', status: c.status, objective: c.objective || null, spend: f(n.spend), reach: i(n.reach), impressions: i(n.impressions), clicks: i(n.clicks), cpm: f(n.cpm), ctr: f(n.ctr), frequency: f(n.frequency),
      created: c.created_time ? c.created_time.slice(0, 10) : null, stop: c.stop_time || null };
  });
  if (search) campaigns = campaigns.filter(c => c.name.toLowerCase().includes(search));
  campaigns.sort((a, b) => (b.status === 'ACTIVE') - (a.status === 'ACTIVE') || (b.spend || 0) - (a.spend || 0));
  return res.status(200).json({ v: 3, campaigns, partial: got.partial, range, fetched_at: new Date().toISOString() });
}

export const config = { maxDuration: 30 };
