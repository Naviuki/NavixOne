// Где запущено приложение: Windows / macOS / Linux (Electron), браузер, Android (window.anixAndroid) или iOS (window.anixIOS).
export const ANDROID = !!window.anixAndroid;
export const IOS = !!window.anixIOS;
export const MOBILE = ANDROID || IOS;

const _nativePlatform = (typeof window !== 'undefined' && window.anixartNative && window.anixartNative.platform) || '';
const _ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
export const MAC = !MOBILE && (_nativePlatform === 'darwin' || /Mac OS X|Macintosh/i.test(_ua));
export const LINUX = !MOBILE && !MAC && (_nativePlatform === 'linux' || /Linux/i.test(_ua));
export const WINDOWS = !MOBILE && !MAC && !LINUX;
export const APPLE = IOS || MAC
  || /iPad|iPhone|iPod/i.test(_ua)
  || (typeof navigator !== 'undefined' && navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const PLATFORM_ID = IOS ? 'ios' : ANDROID ? 'android' : MAC ? 'macos' : LINUX ? 'linux' : 'windows';

// Системное «Понижение прозрачности» (iOS UIAccessibility + CSS prefers-reduced-transparency на iOS/macOS)
export function isSystemReduceTransparency() {
  try {
    if (typeof window !== 'undefined' && window.__ANIX_REDUCE_TRANSPARENCY__ === true) return true;
    if (typeof window !== 'undefined' && window.anixIOS?.reduceTransparency?.() === true) return true;
    if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-transparency: reduce)').matches) return true;
  } catch { /* ignore */ }
  return false;
}

// На устройствах Apple (iOS/iPadOS/macOS) «Авто» включает Жидкое стекло, если в системе не включено понижение прозрачности
export function systemPrefersLiquidGlass() {
  return APPLE && !isSystemReduceTransparency();
}

if (typeof document !== 'undefined') {
  const cl = document.documentElement.classList;
  if (IOS) cl.add('ios', 'mobile');
  if (ANDROID) cl.add('android', 'mobile');
  if (MAC && window.anixartNative) cl.add('mac');
  if (LINUX && window.anixartNative) cl.add('linux');
}

function hasFrameGenGpu() {
  if (typeof navigator === 'undefined' || typeof document === 'undefined') return false;
  if (navigator.gpu) return true;
  try { return !!document.createElement('canvas').getContext('webgl2'); } catch { return false; }
}

export const has = {
  upscale: !MOBILE,
  ai: true, // AI-помощник доступен везде: ПК, веб, Android и iOS
  discord: !MOBILE,
  externalPlayer: !MOBILE,
  sharpen: MOBILE, // улучшение картинки на телефоне: резкость и Anime4K (player.js)
  framegen: !MOBILE && hasFrameGenGpu(), // генератор кадров (WebGL2, десктоп)
};

// Полное и короткое название приложения в «О приложении» и подсказках
export const APP_NAME = 'NavixOne';
export const APP_SHORT_NAME = 'Navix';

// Палец, а не мышь (телефон, сенсорный экран): поле в выпадающем меню не получает фокус само — иначе
// клавиатура закрывает половину экрана вместе со списком
export const touch = IOS || ANDROID || matchMedia('(pointer: coarse)').matches;

// Android TV: системное определение (мост Android Leanback/UI_MODE_TYPE_TELEVISION или User-Agent)
export function isTvDevice() {
  try {
    if (window.anixartNative?.isTvDevice?.()) return true;
    if (window.anixAndroid?.isTvDevice?.()) return true;
  } catch { /* ignore */ }
  return /Android.*(TV|BRAVIA|AFT|MIBOX|SHIELD|Nexus Player|Chromecast|GoogleTV|SMART-TV)/i.test(navigator.userAgent || '');
}

export function resolveTvMode(pref = 'auto') {
  if (pref === 'on') return true;
  if (pref === 'off') return false;
  return isTvDevice();
}

// Подключённая аппаратная клавиатура: на ПК всегда есть; на мобильных — через мост или при первом нажатии реальной клавиши
let hwKeySeen = false;
export function markHardwareKeyboard() {
  if (hwKeySeen) return;
  hwKeySeen = true;
  window.dispatchEvent(new CustomEvent('hw-keyboard-changed', { detail: { connected: true } }));
}
export function hasKeyboard() {
  if (!MOBILE) return true;
  if (hwKeySeen) return true;
  try {
    if (window.anixartNative?.hasHardwareKeyboard?.()) return true;
    if (window.anixAndroid?.hasHardwareKeyboard?.()) return true;
  } catch { /* ignore */ }
  return isTvDevice();
}

// Доступные стили панели навигации: ПК — все 5, телефон — низ/док/капсула/верх, Android TV — боковая или верхняя
export function allowedNavLayouts(tvActive = false) {
  if (tvActive) return ['side', 'top'];
  return MOBILE ? ['bottom', 'dock', 'capsule', 'top'] : ['side', 'bottom', 'dock', 'capsule', 'top'];
}

export function defaultNavLayout(tvActive = false) {
  if (tvActive) return 'side';
  return MOBILE ? 'bottom' : 'side';
}

// Ссылка, которой открыли приложение (приглашение anixdesktop://, ссылка на Anixart): мост отдаёт её один раз —
// читаем один раз на всех (party/ui.js, links.js)
let launch = null;
export const launchLink = () => (launch ??= Promise.resolve(window.anixartNative?.pendingDeepLink?.() ?? null).catch(() => null));

// Отклик вибрацией (телефон, как в Anixart): 'long' — открылось меню по долгому нажатию, 'tap' — голос, оценка
export const haptic = (kind = 'tap') => window.anixartNative?.haptic?.(kind);


