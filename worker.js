const HOSTS = /(^|\.)(googleapis\.com|mozilla\.com|windows\.com|apple\.com)$/;
const enc = new TextEncoder();
const b64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const publicKey = (j) => b64(new Uint8Array([4, ...unb64(j.x), ...unb64(j.y)]));

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const withCors = (res) => {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS)) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
};

async function sendPush(endpoint, env) {
  const jwk = JSON.parse(env.VAPID_JWK);
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const data = b64(enc.encode('{"typ":"JWT","alg":"ES256"}')) + '.' + b64(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 43200,
    sub: env.VAPID_SUBJECT || 'mailto:admin@example.com',
  })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(data));
  return fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `vapid t=${data}.${b64(sig)}, k=${publicKey(jwk)}`,
      TTL: '3600',
      Urgency: 'high',
    },
  });
}

// 1) Sessiz saatler: 23:30 – 07:00
function isQuietHours(nowMinutes) {
  return nowMinutes >= (23 * 60 + 30) || nowMinutes < (7 * 60);
}

// Cooldown kontrolü: yağış/rüzgâr/fırtına/kar için 6 saat, diğerleri için günde 1 kez
const COOLDOWN_MS = {
  storm: 6 * 3600 * 1000,
  snow: 6 * 3600 * 1000,
  precip: 6 * 3600 * 1000,
  wind: 6 * 3600 * 1000,
};

function canSendAlert(sent, evKey, day, nowMs) {
  if (evKey === 'warm_kombi') return !sent.warm_active;
  const markKey = `alert_${evKey}`;
  const prev = sent[markKey];
  if (!prev) return true;
  if (COOLDOWN_MS[evKey]) {
    if (typeof prev === 'number') return (nowMs - prev) >= COOLDOWN_MS[evKey];
    // Eski string formatı (YYYY-MM-DD) ile geriye uyumlu
    return prev !== day;
  }
  return prev !== day;
}

function recordAlertSent(sent, evKey, day, nowMs) {
  if (evKey === 'warm_kombi') { sent.warm_active = true; return; }
  const markKey = `alert_${evKey}`;
  sent[markKey] = COOLDOWN_MS[evKey] ? nowMs : day;
}

function detectImportantEventKey(d, alerts = {}, nowMinutes = 720) {
  const cur = d.current || {};
  const hourly = d.hourly || {};
  const daily = d.daily || {};
  const curCode = Number(cur.weather_code ?? -1);
  const curTemp = Number(cur.temperature_2m);
  const curWind = Number(cur.wind_speed_10m ?? 0);
  const curGust = Number(cur.wind_gusts_10m ?? 0);
  const quiet = isQuietHours(nowMinutes);

  // Kritik olaylar sessiz saatlerde de gelir
  if ([95, 96, 99].includes(curCode)) return 'storm';
  if ([71, 73, 75, 77, 85, 86].includes(curCode)) return 'snow';

  if (alerts.freeze !== false) {
    const todayMin = Number(daily.temperature_2m_min?.[0]);
    const tomMin = Number(daily.temperature_2m_min?.[1]);
    const drop = Number.isFinite(todayMin) && Number.isFinite(tomMin) ? (todayMin - tomMin) : 0;
    // Sessiz saatlerde yalnızca şiddetli don (-5°C ve altı) bildirilir
    if (quiet && !(Number.isFinite(curTemp) && curTemp <= -5)) return null;
    if ((Number.isFinite(curTemp) && curTemp <= 0) || drop >= 5) return 'freeze';
  }

  // Rutin olaylar sessiz saatlerde (23:30–07:00) susturulur
  if (quiet) return null;

  if (alerts.precip !== false && Array.isArray(hourly.time) && hourly.time.length) {
    const curHour = String(cur.time || '').slice(0, 13);
    const startIdx = Math.max(0, hourly.time.findIndex((t) => String(t).slice(0, 13) === curHour));
    for (let i = startIdx; i < Math.min(startIdx + 4, hourly.time.length); i++) {
      const prob = Number(hourly.precipitation_probability?.[i] ?? 0);
      const code = Number(hourly.weather_code?.[i] ?? -1);
      const isWet = [51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 99].includes(code);
      if (prob >= 50 && (isWet || prob >= 60)) return 'precip';
    }
  }

  if (alerts.wind !== false && (curWind >= 35 || curGust >= 50)) return 'wind';
  if (alerts.fog !== false && [45, 48].includes(curCode)) return 'fog';

  // Kombi tasarruf / ısınma hatırlatması (19°C üzeri, uygulama ile aynı eşik)
  if (alerts.warm_kombi !== false && Number.isFinite(curTemp) && curTemp > 19) return 'warm_kombi';

  return null;
}

const idOf = async (endpoint) => b64(await crypto.subtle.digest('SHA-256', enc.encode(endpoint)));

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const path = new URL(request.url).pathname;
    try {
      if (!env.VAPID_JWK) return withCors(new Response('VAPID_JWK tanımlı değil', { status: 500 }));
      if (path === '/key') return withCors(Response.json({ key: publicKey(JSON.parse(env.VAPID_JWK)) }));
      if (request.method !== 'POST') return withCors(new Response('Bulunamadı', { status: 404 }));
      const body = await request.json();
      const endpoint = body.subscription?.endpoint;
      if (!endpoint) return withCors(new Response('Geçersiz abonelik', { status: 400 }));
      const url = new URL(endpoint);
      if (url.protocol !== 'https:' || !HOSTS.test(url.hostname)) {
        return withCors(new Response('Geçersiz abonelik', { status: 400 }));
      }
      const id = await idOf(endpoint);
      if (path === '/subscribe') {
        const old = await env.SUBS.get(id, 'json');
        const { enabled, morning, evening, alerts, tz, city, lat, lon, boilerType, insulation } = body;
        await env.SUBS.put(id, JSON.stringify({
          endpoint, enabled, morning, evening,
          alerts: alerts || { precip: true, freeze: true, wind: true, fog: true, warm_kombi: true },
          tz: tz || 'Europe/Istanbul',
          city, lat, lon, boilerType, insulation,
          sent: old?.sent || {},
        }));
        return withCors(Response.json({ ok: true }));
      }
      if (path === '/test') {
        const r = await sendPush(endpoint, env);
        return withCors(Response.json({ ok: r.ok, status: r.status, detail: await r.text() }, { status: r.ok ? 200 : 502 }));
      }
      return withCors(new Response('Bulunamadı', { status: 404 }));
    } catch (e) {
      return withCors(new Response('Hata: ' + e.message, { status: 500 }));
    }
  },

  async scheduled(event, env) {
    const nowMs = event.scheduledTime || Date.now();
    let cursor;
    do {
      const page = await env.SUBS.list({ cursor });
      for (const { name } of page.keys) {
        try {
          const s = await env.SUBS.get(name, 'json');
          if (!s?.enabled) continue;
          const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
            timeZone: s.tz || 'Europe/Istanbul',
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
          }).formatToParts(new Date(nowMs)).map((x) => [x.type, x.value]));
          const day = `${p.year}-${p.month}-${p.day}`, now = p.hour * 60 + +p.minute;
          s.sent = s.sent || {};
          let deleted = false;
          let dirty = false;

          // 1) Mevcut sabah / akşam sabit bildirimleri (aynen korundu)
          for (const slot of ['morning', 'evening']) {
            const [h, m] = (s[slot] || '').split(':').map(Number);
            const late = now - (h * 60 + m), mark = `${day} ${s[slot]}`;
            if (!(late >= 0 && late < 10) || s.sent[slot] === mark) continue;
            const r = await sendPush(s.endpoint, env);
            if (r.status === 404 || r.status === 410) { await env.SUBS.delete(name); deleted = true; break; }
            if (!r.ok) { console.log('push hatası', r.status, await r.text()); continue; }
            s.sent[slot] = mark;
            dirty = true;
          }
          if (deleted) continue;

          // 2) Önemli hava olayları (6 saatlik cooldown + sessiz saatler + kombi ısınma)
          if (Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lon))) {
            try {
              const wUrl = `https://api.open-meteo.com/v1/forecast?latitude=${s.lat}&longitude=${s.lon}&current=temperature_2m,weather_code,wind_speed_10m,wind_gusts_10m&hourly=precipitation_probability,weather_code&daily=temperature_2m_min,temperature_2m_max&forecast_days=2&timezone=auto`;
              const wr = await fetch(wUrl);
              if (wr.ok) {
                const wd = await wr.json();
                if (s.sent.warm_active && Number(wd.current?.temperature_2m) <= 14) { delete s.sent.warm_active; dirty = true; }
                const evKey = detectImportantEventKey(wd, s.alerts || {}, now);
                if (evKey && canSendAlert(s.sent, evKey, day, nowMs)) {
                  const r = await sendPush(s.endpoint, env);
                  if (r.status === 404 || r.status === 410) { await env.SUBS.delete(name); continue; }
                  if (r.ok) {
                    recordAlertSent(s.sent, evKey, day, nowMs);
                    dirty = true;
                  } else {
                    console.log('olay push hatası', r.status, await r.text());
                  }
                }
              }
            } catch (we) {
              console.log('hava kontrol hatası', we.message);
            }
          }

          if (dirty) await env.SUBS.put(name, JSON.stringify(s));
        } catch (e) { console.log('zamanlama hatası', e.message); }
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  },
};