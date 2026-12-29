const APP_CACHE = 'hk-app-v3';
const CDN_CACHE = 'hk-cdn-v1';
const PREFS_CACHE = 'hk-sw-prefs-v1';
const PREFS_URL = '/__hk_push_prefs__';

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(APP_CACHE);
    // Çevrimdışı açılış için uygulama kabuğunu önceden sakla
    await cache.addAll(['./', './index.html', './manifest.json', './icon-192.png', './icon-512.png']).catch(() => {});
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k !== APP_CACHE && k !== CDN_CACHE && k !== PREFS_CACHE)
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

// İnternet varsa güncelini al, yoksa kayıtlı kopyayı göster.
// CDN dosyaları (Tailwind, Chart, Lucide, fontlar) ayrıca saklanır ki çevrimdışı tasarım bozulmasın.
const CDN_HOSTS = ['cdn.tailwindcss.com', 'unpkg.com', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const isAsset = url.origin === self.location.origin;
  const isCdn = CDN_HOSTS.includes(url.hostname);

  if (isCdn) {
    event.respondWith((async () => {
      const cache = await caches.open(CDN_CACHE);
      const hit = await cache.match(req);
      const network = fetch(req).then((res) => {
        if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone()).catch(() => {});
        return res;
      }).catch(() => null);
      return hit || (await network) || Response.error();
    })());
    return;
  }

  if (!isAsset) return;
  event.respondWith((async () => {
    const cache = await caches.open(APP_CACHE);
    try {
      const res = await fetch(req);
      if (res.ok && res.type === 'basic') await cache.put(req, res.clone()).catch(() => {});
      return res;
    } catch (err) {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === 'navigate') {
        const shell = await cache.match('./index.html') || await cache.match('./');
        if (shell) return shell;
      }
      throw err;
    }
  })());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SAVE_PUSH_PREFS' && event.data.prefs) {
    event.waitUntil(
      caches.open(PREFS_CACHE).then((cache) =>
        cache.put(
          PREFS_URL,
          new Response(JSON.stringify(event.data.prefs), {
            headers: { 'Content-Type': 'application/json' },
          })
        )
      )
    );
  }
});

async function getSavedPrefs() {
  try {
    const cache = await caches.open(PREFS_CACHE);
    const res = await cache.match(PREFS_URL);
    if (res) return await res.json();
  } catch (_) {}
  return null; // kayıtlı ayar yoksa yanlış şehir gösterme
}

function estimateKombiWater(temp, boilerType = 'condensing', insulation = 'medium', windOff = 0) {
  // index.html computeRecommendations ile aynı formül
  if (temp > 19) return 0;
  const insOff = insulation === 'good' ? -3 : insulation === 'poor' ? 5 : 0;
  if (boilerType === 'conventional' || boilerType === 'standard') {
    return Math.min(68, Math.max(50, Math.round(58 - 0.8 * temp) + insOff + windOff));
  }
  return Math.min(70, Math.max(35, Math.round(55 - temp) + insOff + windOff));
}

function weatherLabelFromCode(code) {
  const c = Number(code);
  if (c === 0) return 'Açık';
  if (c === 1 || c === 2) return 'Parçalı bulutlu';
  if (c === 3) return 'Bulutlu';
  if (c === 45 || c === 48) return 'Sisli';
  if ([51, 53, 55, 56, 57].includes(c)) return 'Çisenti';
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(c)) return 'Yağmurlu';
  if ([71, 73, 75, 77, 85, 86].includes(c)) return 'Karlı';
  if ([95, 96, 99].includes(c)) return 'Fırtınalı';
  return '';
}

function isWetCode(code) {
  return [51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 99].includes(Number(code));
}

function findPrecipEndHour(hourly, startIdx) {
  for (let i = startIdx + 1; i < Math.min(startIdx + 10, hourly.time.length); i++) {
    const prob = Number(hourly.precipitation_probability?.[i] ?? 0);
    const code = Number(hourly.weather_code?.[i] ?? -1);
    if (!isWetCode(code) && prob < 35) {
      return String(hourly.time[i]).slice(11, 16);
    }
  }
  return '';
}

function detectImportantAlert(d, prefs) {
  const cur = d.current || {};
  const hourly = d.hourly || {};
  const daily = d.daily || {};
  const curCode = Number(cur.weather_code ?? -1);
  const curTemp = Number(cur.temperature_2m);
  const curWind = Number(cur.wind_speed_10m ?? 0);
  const curGust = Number(cur.wind_gusts_10m ?? 0);

  // 1) Fırtına / şimşek (kritik öncelik)
  if (prefs.alertPrecip !== false && [95, 96, 99].includes(curCode)) {
    return { tag: 'hk-alert-storm', critical: true, text: 'Fırtına ve şimşek riski var, dikkatli olun.' };
  }

  // 2) Kar yağışı (kritik öncelik)
  if (prefs.alertPrecip !== false && [71, 73, 75, 77, 85, 86].includes(curCode)) {
    return { tag: 'hk-alert-snow', critical: true, text: 'Kar yağışı etkili, buzlanmaya dikkat.' };
  }

  // 3) Don (Worker ile aynı sıra) / ani soğuma (past_days=1 nedeniyle index 1=bugün, 2=yarın)
  if (prefs.alertFreeze !== false) {
    const todayMin = Number(daily.temperature_2m_min?.[1] ?? daily.temperature_2m_min?.[0]);
    const tomMin = Number(daily.temperature_2m_min?.[2] ?? daily.temperature_2m_min?.[1]);
    const coolingDrop = Number.isFinite(todayMin) && Number.isFinite(tomMin) ? (todayMin - tomMin) : 0;
    if (Number.isFinite(curTemp) && curTemp <= 0) {
      return { tag: 'hk-alert-freeze', critical: true, text: `Sıcaklık ${Math.round(curTemp)}°C — don ve buzlanma riski.` };
    }
    if (coolingDrop >= 5 && Number.isFinite(tomMin) && tomMin <= 2) {
      return { tag: 'hk-alert-freeze', critical: false, text: `Yarın en düşük ${Math.round(tomMin)}°C (${Math.round(coolingDrop)}°C daha soğuk).` };
    }
  }

  // 4) Yaklaşan veya süren yağış (tahmini bitiş saati dahil)
  if (prefs.alertPrecip !== false && Array.isArray(hourly.time) && hourly.time.length) {
    const curHour = String(cur.time || '').slice(0, 13);
    const startIdx = Math.max(0, hourly.time.findIndex((t) => String(t).slice(0, 13) === curHour));
    for (let i = startIdx; i < Math.min(startIdx + 4, hourly.time.length); i++) {
      const prob = Number(hourly.precipitation_probability?.[i] ?? 0);
      const code = Number(hourly.weather_code?.[i] ?? -1);
      const isWet = isWetCode(code);
      if (prob >= 50 && (isWet || prob >= 60)) {
        const isSnow = [71, 73, 75, 77, 85, 86].includes(code);
        const kind = isSnow ? 'Kar' : 'Yağmur';
        if (i === startIdx) {
          const endHour = findPrecipEndHour(hourly, startIdx);
          const endNote = endHour ? ` — ~${endHour} civarı dinebilir` : '';
          return { tag: 'hk-alert-precip', critical: false, text: `${kind} sürüyor (%${Math.round(prob)})${endNote}.` };
        }
        const when = `${String(hourly.time[i]).slice(11, 16)} civarı başlayabilir`;
        return { tag: 'hk-alert-precip', critical: false, text: `${kind} ${when} (%${Math.round(prob)}).` };
      }
    }
  }

  // 5) Kuvvetli rüzgâr
  if (prefs.alertWind !== false && (curWind >= 35 || curGust >= 50)) {
    return { tag: 'hk-alert-wind', critical: false, text: `Kuvvetli rüzgâr (${Math.round(curWind)} km/sa, hamle ${Math.round(curGust)} km/sa).` };
  }

  // 6) Yoğun sis
  if (prefs.alertFog !== false && [45, 48].includes(curCode)) {
    return { tag: 'hk-alert-fog', critical: false, text: 'Sisli hava — görüş mesafesi düşük olabilir.' };
  }

  // 7) Kombi ısınma hatırlatması (19°C üzeri, uygulama ile aynı eşik)
  if (prefs.alertWarm !== false && Number.isFinite(curTemp) && curTemp > 19) {
    return { tag: 'hk-alert-warm', critical: false, text: `Hava ısındı (${Math.round(curTemp)}°C), kombiyi kapatabilirsin.` };
  }

  return null;
}

function getYesterdayDiffText(daily) {
  const yMax = Number(daily?.temperature_2m_max?.[0]);
  const tMax = Number(daily?.temperature_2m_max?.[1]);
  if (!Number.isFinite(yMax) || !Number.isFinite(tMax)) return '';
  const diff = Math.round(tMax - yMax);
  if (Math.abs(diff) <= 1) return 'Dünle benzer';
  return diff < 0 ? `Düne göre ${Math.abs(diff)}°C daha soğuk` : `Düne göre ${diff}°C daha sıcak`;
}

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let payload = null;
    try {
      if (event.data) payload = event.data.json();
    } catch (_) {
      try {
        const text = event.data?.text();
        if (text) payload = { title: 'Hava Durumu', body: text };
      } catch (_) {}
    }

    if (payload?.title || payload?.body) {
      await self.registration.showNotification(payload.title || 'Hava Durumu', {
        body: payload.body || 'Güncel hava durumu ve kombi öneriniz hazır.',
        tag: payload.tag || 'hk-weather-summary',
        renotify: Boolean(payload.renotify),
        icon: './icon-192.png',
        badge: './icon-192.png',
      });
      return;
    }

    // Empty push ("tickle") from Cloudflare Worker: fetch live weather with saved prefs
    const prefs = await getSavedPrefs();
    if (!prefs || !Number.isFinite(Number(prefs.lat)) || !Number.isFinite(Number(prefs.lon))) {
      await self.registration.showNotification('Hava Durumu', {
        body: 'Güncel hava durumu ve kombi önerin hazır. Uygulamayı aç.',
        tag: 'hk-weather-summary',
        icon: './icon-192.png',
        badge: './icon-192.png',
      });
      return;
    }
    const city = prefs.city || 'Konumunuz';
    let title = `Hava Durumu · ${city}`;
    let body = `${city} için güncel hava ve kombi öneriniz hazır.`;
    let tag = 'hk-weather-summary';
    let renotify = false;
    let requireInteraction = false;

    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${prefs.lat}&longitude=${prefs.lon}&current=temperature_2m,weather_code,wind_speed_10m,wind_gusts_10m&hourly=precipitation_probability,weather_code&daily=temperature_2m_min,temperature_2m_max&past_days=1&forecast_days=2&timezone=auto`;
      const r = await fetch(url);
      if (r.ok) {
        const d = await r.json();
        const t = Math.round(d.current?.temperature_2m ?? 0);
        const cond = weatherLabelFromCode(d.current?.weather_code);
        const w = estimateKombiWater(t, prefs.boilerType, prefs.insulation,
          (d.current?.wind_speed_10m >= 25 || d.current?.wind_gusts_10m >= 40) ? 2 : 0);
        const kombiText = w === 0 ? 'Kombi: Kapalı' : `Kombi: ${w}°C`;
        let alert = detectImportantAlert(d, prefs);
        // Isınma hatırlatması yalnızca bir kez; hava 14°C altına inince yeniden kurulur
        const cache = await caches.open(PREFS_CACHE);
        if (t <= 14) await cache.delete('/__hk_warm__');
        if (alert?.tag === 'hk-alert-warm') {
          if (prefs.alertWarm === false || await cache.match('/__hk_warm__')) alert = null;
          else await cache.put('/__hk_warm__', new Response('1'));
        }
        const yDiff = getYesterdayDiffText(d.daily);

        if (alert) {
          tag = alert.tag;
          renotify = true;
          requireInteraction = Boolean(alert.critical);
          body = `${t}°C${cond ? ' · ' + cond : ''} — ${alert.text} (${kombiText})`;
        } else {
          tag = 'hk-weather-summary';
          renotify = false;
          body = `${t}°C${cond ? ' · ' + cond : ''}${yDiff ? ' · ' + yDiff : ''} — ${kombiText}`;
        }
      }
    } catch (_) {}

    await self.registration.showNotification(title, {
      body,
      tag,
      renotify,
      requireInteraction,
      icon: './icon-192.png',
      badge: './icon-192.png',
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of allClients) {
      if ('focus' in client) return client.focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow('./');
  })());
});
// Tarayıcı aboneliği yenilerse yeni aboneliği sunucuya kaydet
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      const prefs = await getSavedPrefs();
      const options = event.oldSubscription?.options;
      let sub = event.newSubscription || null;
      if (!sub && options) {
        sub = await self.registration.pushManager.subscribe(options).catch(() => null);
      }
      if (sub && prefs?.workerUrl && prefs.notifEnabled !== false) {
        await fetch(`${prefs.workerUrl}/subscribe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            subscription: sub.toJSON(),
            enabled: true,
            morning: prefs.morning,
            evening: prefs.evening,
            alerts: {
              precip: prefs.alertPrecip !== false,
              freeze: prefs.alertFreeze !== false,
              wind: prefs.alertWind !== false,
              fog: prefs.alertFog !== false,
              warm_kombi: prefs.alertWarm !== false,
            },
            tz: prefs.tz || 'Europe/Istanbul',
            city: prefs.city || '',
            lat: prefs.lat,
            lon: prefs.lon,
            boilerType: prefs.boilerType || 'condensing',
            insulation: prefs.insulation || 'medium',
          }),
        }).catch(() => {});
      }
      const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      allClients.forEach((c) => c.postMessage({ type: 'PUSH_SUB_CHANGED' }));
    } catch (_) {}
  })());
});
