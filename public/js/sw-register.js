// Безопасная регистрация Service Worker только в браузерной веб-версии (пропускается в Electron, Android и iOS WebView).
export function initServiceWorker() {
  try {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
    if (window.anixAndroid || window.anixIOS || window.anixartNative) return;
    if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;

    const send = (msg) => {
      try { navigator.serviceWorker.controller?.postMessage(msg); } catch { /* ignore */ }
    };

    const hadController = !!navigator.serviceWorker.controller;
    let notifiedUpdate = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || notifiedUpdate) return;
      notifiedUpdate = true;
      try { window.dispatchEvent(new CustomEvent('sw-updated')); } catch { /* ignore */ }
    });

    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then((reg) => {
      // При смене аккаунта или зеркала сбрасываем кэш API-ответов, чтобы не смешивать данные
      window.addEventListener('auth-changed', () => send({ type: 'CLEAR_API_CACHE' }));
      window.addEventListener('mirror-changed', () => send({ type: 'CLEAR_API_CACHE' }));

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
