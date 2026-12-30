// Регистрация всех экранов: главный экран доступен сразу, остальные подгружаются по требованию
// (экономит >70% времени парсинга JS и памяти при холодном старте на слабых устройствах).
import { registerLazyScreen } from '../router.js';
import './home.js';

const loadDiscover = registerLazyScreen(['tab:discover', 'top', 'watching', 'recommendations', 'schedule'], () => import('./discover.js'));
const loadBookmarks = registerLazyScreen(['tab:bookmarks'], () => import('./bookmarks.js'));
const loadFeed = registerLazyScreen(['tab:feed', 'feed-search', 'article', 'channel', 'channels'], () => import('./feed.js'));
const loadProfile = registerLazyScreen(['tab:profile', 'profile', 'login-history', 'friends', 'profile-lists', 'profile-votes', 'profile-comments'], () => import('./profile.js'));
const loadRelease = registerLazyScreen(['release', 'related', 'release-collections', 'release-videos'], () => import('./release.js'));
registerLazyScreen(['episodes'], () => import('./episodes.js'));
registerLazyScreen(['search'], () => import('./search.js'));
registerLazyScreen(['filter'], () => import('./filter.js'));
registerLazyScreen(['collections', 'my-collections', 'profile-collections', 'collection'], () => import('./collections.js'));
registerLazyScreen(['collection-editor'], () => import('./collection-editor.js'));
registerLazyScreen(['comments', 'replies'], () => import('./comments.js'));
registerLazyScreen(['social-register', 'auth', 'signup', 'verify', 'restore', 'restore-verify'], () => import('./auth.js'));
registerLazyScreen(['settings'], () => import('./settings.js'));
registerLazyScreen(['profile-settings', 'profile-login', 'profile-badges', 'profile-blocklist', 'profile-deletion'], () => import('./profile-settings.js'));
registerLazyScreen(['notifications', 'notification-settings', 'notification-releases'], () => import('./notifications.js'));
registerLazyScreen(['downloads'], () => import('./downloads.js'));
registerLazyScreen(['tab:ai'], () => import('./ai.js'));

// Мягкий прогрев основных вкладок в idle-простое (только на обычных устройствах; на слабых/в экономии не тратим RAM/CPU)
export function warmCoreScreens() {
  const lowEnd = ((navigator.hardwareConcurrency || 4) <= 2) || ((navigator.deviceMemory || 4) <= 2);
  if (lowEnd || document.documentElement.classList.contains('economy')) return;
  const queue = [loadRelease, loadDiscover, loadBookmarks, loadProfile, loadFeed];
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 250));
  let i = 0;
  const next = () => {
    if (i >= queue.length) return;
    const fn = queue[i++];
    Promise.resolve(fn()).catch(() => {}).finally(() => {
      if (i < queue.length) idle(next, { timeout: 2500 });
    });
  };
  idle(next, { timeout: 2000 });
}
