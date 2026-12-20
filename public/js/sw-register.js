// Безопасная регистрация Service Worker только в браузерной веб-версии (пропускается в Electron, Android и iOS WebView).
let swRegistered = false;

function sendToSw(msg) {
  try { navigator.serviceWorker?.controller?.postMessage(msg); } catch { /* ignore */ }
}

export function clearSwHlsCache() {
  sendToSw({ type: 'CLEAR_HLS_CACHE' });
}

export function prefetchSwUrls(urls) {
  if (!Array.isArray(urls) || !urls.length) return;
  sendToSw({ type: 'PREFETCH_URLS', urls });
}

export function getSwCacheStats(timeoutMs = 1500) {
  return new Promise((resolve) => {
    try {
      const ctrl = navigator.serviceWorker?.controller;
      if (!ctrl) { resolve(null); return; }
      const ch = new MessageChannel();
      const timer = setTimeout(() => {
        try { ch.port1.close(); } catch { /* ignore */ }
        resolve(null);
      }, timeoutMs);
      ch.port1.onmessage = (ev) => {
        clearTimeout(timer);
        resolve(ev.data || null);
      };
      ctrl.postMessage({ type: 'GET_CACHE_STATS' }, [ch.port2]);
    } catch {
      resolve(null);
    }
  });
}

export function initServiceWorker() {
  try {
    if (swRegistered) return;
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
    if (window.anixAndroid || window.anixIOS || window.anixartNative) return;
    if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
    swRegistered = true;

    const hadController = !!navigator.serviceWorker.controller;
    let notifiedUpdate = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || notifiedUpdate) return;
      notifiedUpdate = true;
      try { window.dispatchEvent(new CustomEvent('sw-updated')); } catch { /* ignore */ }
    });

    navigator.serviceWorker.addEventListener('message', (event) => {
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'SW_NET_STATUS') {
        try {
          window.dispatchEvent(new CustomEvent('sw-net-status', {
            detail: { offline: !!data.offline, reason: data.reason || '', ts: data.ts || Date.now() },
          }));
        } catch { /* ignore */ }
      }
    });

    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then((reg) => {
      // При смене аккаунта или зеркала сбрасываем кэш API-ответов, чтобы не смешивать данные
      window.addEventListener('auth-changed', () => sendToSw({ type: 'CLEAR_API_CACHE' }));
      window.addEventListener('mirror-changed', () => {
        sendToSw({ type: 'CLEAR_API_CACHE' });
        sendToSw({ type: 'CLEAR_HLS_CACHE' });
      });

      let lastCheck = Date.now();
      const checkNow = () => {
        if (!reg || typeof reg.update !== 'function') return;
        const now = Date.now();
        if (now - lastCheck < 30000) return;
        lastCheck = now;
        reg.update().catch(() => {});
      };
      setTimeout(checkNow, 15000);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') checkNow();
      });
      window.addEventListener('online', checkNow);
    }).catch(() => { /* в ограниченных WebView/iframe регистрация может быть недоступна */ });
  } catch { /* ignore */ }
}
