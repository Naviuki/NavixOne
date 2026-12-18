// Витрина NavixOne: прямые ссылки на файлы всех платформ (GitHub API), звёзды, загрузки,
// список релизов, скриншоты, сравнение до/после.
// Без JS и при ошибке API кнопки ведут на страницу релиза — там всегда актуальные файлы.
(() => {
  'use strict';
  const REPO = 'Naviuki/NavixOne';
  const API = 'https://api.github.com/repos/' + REPO;
  const CACHE_KEY = 'navixone-site-release-v4'; // v4 — файлы всех платформ + список релизов
  const CACHE_MS = 30 * 60 * 1000; // без входа GitHub отвечает одному адресу до 60 раз в час
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  document.documentElement.classList.add('js');

  /* ---------- Платформа посетителя ---------- */
  const ua = navigator.userAgent;
  const onAndroid = /Android/i.test(ua);
  const onWindows = /Windows/i.test(ua);
  const onIOS = /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const onMac = !onIOS && /Macintosh|Mac OS X/i.test(ua);
  const onLinux = !onAndroid && /Linux/i.test(ua);
  const suggested = onAndroid ? 'android' : onIOS ? 'ios' : onWindows ? 'win' : onMac ? 'mac' : onLinux ? 'linux' : null;

  /* ---------- Релиз ---------- */
  const store = {
    get() {
      try {
        const v = JSON.parse(localStorage.getItem(CACHE_KEY));
        return v && Date.now() - v.at < CACHE_MS ? v.data : null;
      } catch { return null; }
    },
    set(data) {
      try { localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), data })); } catch { /* приватный режим */ }
    },
  };

  // Вид файла по имени ассета (имена задаёт release.yml)
  const KINDS = {
    'win-exe': (n) => /\.exe$/i.test(n),
    'win-msi': (n) => /\.msi$/i.test(n),
    'mac-arm64': (n) => /mac-arm64.*\.dmg$/i.test(n),
    'mac-x64': (n) => /mac-x64.*\.dmg$/i.test(n),
    'linux-appimage': (n) => /\.AppImage$/i.test(n),
    'linux-deb': (n) => /\.deb$/i.test(n),
    'linux-rpm': (n) => /\.rpm$/i.test(n),
    'linux-pacman': (n) => /\.pacman$/i.test(n),
    'linux-tar': (n) => /\.tar\.gz$/i.test(n),
    apk: (n) => /\.apk$/i.test(n),
    ios: (n) => /\.ipa$/i.test(n),
  };
  const isCountable = (n) => !/\.blockmap$/i.test(n) && !/^latest.*\.yml$/i.test(n) && !/\.sha\d*$/i.test(n);

  async function fetchJson(url) {
    const r = await fetch(url, { headers: { Accept: 'application/vnd.github+json' } });
    if (!r.ok) throw new Error(url + ' → ' + r.status);
    return r.json();
  }

  function releaseAssets(release) {
    const out = {};
    for (const [kind, test] of Object.entries(KINDS)) {
      const a = release.assets.find((x) => test(x.name));
      if (a) out[kind] = { url: a.browser_download_url, name: a.name, size: a.size };
    }
    return out;
  }

  async function loadRelease() {
    const cached = store.get();
    if (cached) return cached;
    const [releases, repo] = await Promise.all([
      fetchJson(API + '/releases?per_page=100'),
      fetchJson(API).catch(() => null),
    ]);
    const published = releases.filter((r) => !r.draft && !r.prerelease); // GitHub отдаёт от новых к старым
    const latest = published[0];
    if (!latest) throw new Error('нет опубликованных релизов');
    // Файл платформы — из последнего релиза, где он есть, а не только из самого свежего
    const assets = {};
    for (const kind of Object.keys(KINDS)) {
      for (const r of published) {
        const a = r.assets.find((x) => KINDS[kind](x.name));
        if (a) { assets[kind] = { url: a.browser_download_url, name: a.name, size: a.size }; break; }
      }
    }
    let downloads = 0;
    for (const r of releases) for (const a of r.assets) if (isCountable(a.name)) downloads += a.download_count;
    const data = {
      version: latest.tag_name.replace(/^v/, ''),
      date: latest.published_at,
      page: latest.html_url,
      assets,
      downloads,
      stars: repo ? repo.stargazers_count : null,
      releases: published.slice(0, 40).map((r) => ({
        ver: r.tag_name.replace(/^v/, ''),
        tag: r.tag_name,
        name: (r.name || r.tag_name).replace(/^v?\d+\.\d+\.\d+\s*[-—·]?\s*/i, '').trim(),
        date: r.published_at,
        url: r.html_url,
        body: r.body || '',
        assets: releaseAssets(r),
      })),
    };
    store.set(data);
    return data;
  }

  const nf = new Intl.NumberFormat('ru-RU');
  const plural = new Intl.PluralRules('ru-RU');
  const words = { one: 'скачивание', few: 'скачивания', many: 'скачиваний', other: 'скачивания' };
  const mb = (b) => (b >= 100 * 1024 * 1024 ? Math.round(b / 1048576) : (b / 1048576).toFixed(1).replace('.', ',')) + ' МБ';
  const day = (iso) => new Date(iso).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });

  function formatFullDate(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }).replace(/\s*г\.?$/, '');
  }

  function cmpVer(a, b) {
    const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
    const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d !== 0) return d;
    }
    return 0;
  }

  function applyRelease(d) {
    $$('[data-version]').forEach((el) => { el.textContent = d.version; });
    $$('[data-date]').forEach((el) => { el.textContent = d.date ? ' · ' + day(d.date) : ''; });
    $$('[data-release-link]').forEach((el) => { el.href = d.page; });
    const hasAny = Object.keys(KINDS).some((kind) => d.assets[kind]);
    if (hasAny) {
      $$('[data-asset]').forEach((el) => {
        const a = d.assets[el.dataset.asset];
        if (a) {
          el.href = a.url;
          if (el.target !== '_blank') el.target = '_blank';
          el.rel = 'noopener noreferrer';
        }
      });
    }
    $$('[data-asset-meta]').forEach((el) => {
      const a = d.assets[el.dataset.assetMeta];
      if (a) el.textContent = a.name + ' · ' + mb(a.size);
    });
    const ld = $('script[type="application/ld+json"]');
    if (ld) {
      try {
        const parsed = JSON.parse(ld.textContent);
        const item = Array.isArray(parsed) ? parsed.find((x) => x && x['@type'] === 'SoftwareApplication') : parsed;
        if (item) {
          item.softwareVersion = d.version;
          if (d.date) item.datePublished = String(d.date).slice(0, 10);
          ld.textContent = JSON.stringify(parsed);
        }
      } catch { /* оставляем разметку как есть */ }
    }
    if (d.stars != null) {
      const showStars = d.stars > 0;
      $$('[data-stars]').forEach((el) => { $('span', el).textContent = nf.format(d.stars); el.hidden = !showStars; });
    }
    if (d.downloads >= 100) { // маленький счётчик не показываем — он скорее отпугивает
      const li = $('[data-downloads]');
      if (li) { $('span', li).textContent = nf.format(d.downloads) + ' ' + words[plural.select(d.downloads)]; li.hidden = false; }
    }
    syncReleases(d.releases);
  }

  function extractReleaseBullets(markdown) {
    const out = [];
    for (const raw of (markdown || '').split(/\r?\n/)) {
      const m = raw.match(/^\s*[-*]\s+(.+)/);
      if (m && m[1].trim().length > 4) {
        out.push(m[1].replace(/\*\*/g, '').replace(/`/g, '').trim());
      }
      if (out.length >= 6) break;
    }
    return out;
  }

  const PLATFORMS = [
    ['windows', 'win-exe', 'Windows'],
    ['macos', 'mac-arm64', 'macOS'],
    ['linux', 'linux-appimage', 'Linux'],
    ['android', 'apk', 'Android'],
    ['ios', 'ios', 'iOS'],
  ];

  function syncReleases(releases) {
    const list = $('[data-releases]');
    if (!list || !Array.isArray(releases) || !releases.length) return;
    const existing = new Map();
    $$('.rel', list).forEach((el) => {
      const ver = ($('.rel-ver', el)?.textContent || '').replace(/^v/, '').trim();
      if (ver) existing.set(ver, el);
    });
    const topVer = [...existing.keys()].sort((a, b) => cmpVer(b, a))[0] || '0.0.0';

    for (const rel of releases) {
      const el = existing.get(rel.ver);
      if (!el) continue;
      const dateEl = $('.rel-date', el);
      if (dateEl && rel.date) dateEl.textContent = formatFullDate(rel.date);
      $$('.rel-chips a.chip:not(.chip-ghost)', el).forEach((chip) => {
        const label = chip.textContent.trim().toLowerCase();
        const plat = PLATFORMS.find(([name]) => name === label);
        const asset = plat && rel.assets[plat[1]];
        if (asset) { chip.href = asset.url; chip.title = asset.name; chip.target = '_blank'; chip.rel = 'noopener noreferrer'; }
      });
    }

    const fresh = releases
      .filter((rel) => cmpVer(rel.ver, topVer) > 0 && !existing.has(rel.ver))
      .sort((a, b) => cmpVer(a.ver, b.ver));
    for (const rel of fresh.slice(-8)) {
      const details = document.createElement('details');
      details.className = 'rel';

      const summary = document.createElement('summary');
      summary.className = 'rel-head';
      const verEl = document.createElement('span');
      verEl.className = 'rel-ver';
      verEl.textContent = 'v' + rel.ver;
      const titleEl = document.createElement('span');
      titleEl.className = 'rel-title';
      titleEl.textContent = rel.name || 'Новый релиз';
      const dateEl = document.createElement('span');
      dateEl.className = 'rel-date';
      dateEl.textContent = formatFullDate(rel.date);
      summary.append(verEl, titleEl, dateEl);

      const body = document.createElement('div');
      body.className = 'rel-body';
      const ul = document.createElement('ul');
      ul.className = 'rel-notes';
      const bullets = extractReleaseBullets(rel.body);
      for (const b of (bullets.length ? bullets : ['Новый релиз NavixOne.'])) {
        const li = document.createElement('li');
        li.textContent = b;
        ul.append(li);
      }
      const chips = document.createElement('div');
      chips.className = 'rel-chips';
      for (const [, kind, label] of PLATFORMS) {
        const asset = rel.assets[kind];
        if (!asset) continue;
        const a = document.createElement('a');
        a.className = 'chip';
        a.href = asset.url;
        a.textContent = label;
        a.title = asset.name;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        chips.append(a);
      }
      const all = document.createElement('a');
      all.className = 'chip chip-ghost';
      all.href = rel.url || ('https://github.com/' + REPO + '/releases/tag/' + rel.tag);
      all.textContent = 'Все файлы на GitHub';
      all.target = '_blank';
      all.rel = 'noopener noreferrer';
      chips.append(all);
      body.append(ul, chips);

      details.append(summary, body);
      details.open = true;
      $$('.rel[open]', list).forEach((el) => { el.open = false; });
      list.prepend(details);
      details.open = true;
    }
  }

  /* ---------- Бейдж сборки GitHub Actions ---------- */
  const ciImg = $('[data-ci-img]');
  const ciFallback = $('[data-ci-fallback]');
  if (ciImg && ciFallback) {
    const showFallback = () => {
      ciImg.hidden = true;
      ciFallback.hidden = false;
    };
    ciImg.addEventListener('error', showFallback);
    if (ciImg.complete && ciImg.naturalWidth === 0) showFallback();
  }

  loadRelease().then(applyRelease).catch((e) => console.warn('[navix-site] релиз не загрузился, ссылки ведут на страницу релиза:', e));

  /* ---------- Платформа посетителя ---------- */
  if (suggested) {
    $(`.dl-card[data-platform="${suggested}"]`)?.classList.add('suggested');
    const dlBtn = $('[data-scroll-to-download]');
    const dlLabel = dlBtn && $('.btn-txt small', dlBtn);
    if (dlLabel) {
      const names = { win: 'Windows', mac: 'macOS', linux: 'Linux', android: 'Android и Android TV', ios: 'iOS и iPadOS' };
      dlLabel.textContent = names[suggested] + ' · ваша платформа';
    }
  }

  /* ---------- Ссылки на конкретную сборку: #win, #mac, #linux, #android, #ios ---------- */
  const ALL_PLATFORMS = ['win', 'mac', 'linux', 'android', 'ios'];
  const pickPlatform = () => {
    const key = location.hash.replace(/^#/, '').toLowerCase();
    const card = ALL_PLATFORMS.includes(key) ? $(`.dl-card[data-platform="${key}"]`) : null;
    // выбранная из README сборка важнее автоопределённой платформы — две карточки не подсвечиваем
    $$('.dl-card').forEach((c) => {
      c.classList.toggle('picked', c === card);
      c.classList.toggle('suggested', c.dataset.platform === suggested && (!card || c === card));
    });
    return card;
  };
  const initialPick = pickPlatform();
  if (initialPick && document.fonts && document.fonts.ready) {
    // после загрузки шрифтов высота блоков выше меняется — доводим якорь до карточки
    document.fonts.ready.then(() => {
      if (location.hash) pickPlatform()?.scrollIntoView({ block: 'start', behavior: 'auto' });
    });
  }
  addEventListener('hashchange', () => {
    const card = pickPlatform();
    if (card) scrollToEl(card, card);
  });

  /* ---------- Кнопки «Скачать» и «наверх» ---------- */
  const scrollToEl = (el, focusEl) => {
    const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (focusEl) {
      const had = focusEl.hasAttribute('tabindex');
      if (!had) focusEl.setAttribute('tabindex', '-1');
      focusEl.focus({ preventScroll: true });
      if (!had) focusEl.addEventListener('blur', () => focusEl.removeAttribute('tabindex'), { once: true });
    }
    if (el === document.body) {
      const root = document.scrollingElement || document.documentElement;
      // scrollIntoView(body, start) в Chrome останавливается на ~36px (скролл-паддинг 96px от шапки) — едем к 0 явно
      if (smooth) root.scrollTo({ top: 0, behavior: 'smooth' });
      else root.scrollTop = 0;
    } else if (el) {
      el.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    }
  };
  // любой переход по якорю сбрасывает разовый tabindex=-1 у логотипа
  document.addEventListener('click', (e) => {
    if (!e.target.closest || !e.target.closest('a[href^="#"]')) return;
    const brand = $('.hdr .brand');
    if (brand && brand.getAttribute('tabindex') === '-1') brand.removeAttribute('tabindex');
  });
  $$('[data-scroll-to-download]').forEach((dlBtn) => {
    dlBtn.addEventListener('click', (e) => {
      e.preventDefault();
      const target = $('#download');
      if (!target) return;
      scrollToEl(target, (suggested && $(`.dl-card[data-platform="${suggested}"]`)) || target);
      history.replaceState(null, '', '#download');
    });
  });
  $$('a[href="#top"]').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      scrollToEl(document.body, link === $('.hdr .brand') ? null : $('.hdr .brand'));
      history.replaceState(null, '', location.pathname + location.search);
    });
  });

  /* ---------- Шапка ---------- */
  const hdr = $('.hdr');
  const progressBar = $('[data-progress]');
  const navLinks = $$('.hdr-nav a[href^="#"]');
  const navTargets = navLinks
    .map((a) => ({ a, el: $(a.getAttribute('href')) }))
    .filter((item) => item.el);
  if (hdr || progressBar || navTargets.length) {
    let rafId = 0;
    const updateScrollUi = () => {
      rafId = 0;
      if (hdr) hdr.classList.toggle('scrolled', scrollY > 8);
      if (progressBar) {
        const max = Math.max(1, document.documentElement.scrollHeight - innerHeight);
        const p = Math.min(1, Math.max(0, scrollY / max));
        progressBar.style.transform = `scaleX(${p.toFixed(4)})`;
      }
      if (navTargets.length) {
        const probe = 140;
        let current = null;
        for (const item of navTargets) {
          if (item.el.getBoundingClientRect().top <= probe) current = item;
        }
        navTargets.forEach((item) => item.a.classList.toggle('is-active', item === current));
      }
    };
    const schedule = () => { if (!rafId) rafId = requestAnimationFrame(updateScrollUi); };
    addEventListener('scroll', schedule, { passive: true });
    addEventListener('resize', schedule, { passive: true });
    updateScrollUi();
  }
  const burger = $('[data-burger]');
  const mobileNav = $('#mobile-nav');
  if (burger && mobileNav) {
    const burgerUse = $('use', burger);
    const setOpen = (open, restoreFocus) => {
      mobileNav.hidden = !open;
      burger.setAttribute('aria-expanded', String(open));
      burger.setAttribute('aria-label', open ? 'Закрыть меню' : 'Открыть меню');
      if (burgerUse) burgerUse.setAttribute('href', open ? '#i-close' : '#i-menu');
      if (!open && restoreFocus) burger.focus({ preventScroll: true });
    };
    burger.addEventListener('click', () => setOpen(mobileNav.hidden));
    mobileNav.addEventListener('click', (e) => { if (e.target.closest('a')) setOpen(false); });
    document.addEventListener('click', (e) => {
      if (!mobileNav.hidden && !mobileNav.contains(e.target) && !burger.contains(e.target)) setOpen(false);
    });
    addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !mobileNav.hidden) setOpen(false, true);
    });
    addEventListener('resize', () => {
      if (innerWidth >= 900 && !mobileNav.hidden) setOpen(false);
    });
  }

  const builds = $('.build-nav');
  $$('.dl-card').forEach((card) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.append(...Array.from($('h3', card).childNodes, node => node.cloneNode(true)));
    button.addEventListener('click', () => scrollToEl(card, card));
    builds.append(button);
  });
  builds.hidden = false;

  const demo = $('.demo-nav');
  const preview = $('.demo-shot');
  const hint = $('.split-hint');
  const originalHint = hint.textContent;
  const comparison = $('.split-proof .compare');
  const modes = $$('[data-demo]', demo);
  modes.forEach((button) => {
    button.addEventListener('click', () => {
      const mode = button.dataset.demo;
      const compare = mode === 'compare';
      modes.forEach(item => item.setAttribute('aria-pressed', item === button));
      comparison.hidden = !compare;
      preview.hidden = compare;
      if (compare) {
        hint.textContent = originalHint;
        return;
      }
      const slide = $(`#panel-win [data-zoom$="/${mode}-1600.webp"]`);
      preview.href = preview.dataset.zoom = slide.dataset.zoom;
      preview.dataset.caption = slide.dataset.caption;
      const img = $('img', preview);
      img.alt = slide.dataset.caption;
      img.src = slide.dataset.zoom.replace('-1600.', '-960.');
      hint.textContent = mode === 'party' ? 'Комната с друзьями · нажмите для увеличения' : 'Серии и озвучка · нажмите для увеличения';
    });
  });
  demo.hidden = false;
  $('[data-demo="player"]', demo).click();

  /* ---------- Сравнение до/после ---------- */
  $$('[data-compare]').forEach((box) => {
    const range = $('.compare-range', box);
    const set = (v = range.value) => box.style.setProperty('--pos', v + '%');
    let demoRaf = 0;
    const stopDemo = () => {
      if (demoRaf) { cancelAnimationFrame(demoRaf); demoRaf = 0; }
      box.classList.add('interacted');
    };
    range.addEventListener('input', () => { stopDemo(); set(); });
    range.addEventListener('pointerdown', () => { stopDemo(); box.classList.add('dragging'); });
    addEventListener('pointerup', () => box.classList.remove('dragging'));
    addEventListener('pointercancel', () => box.classList.remove('dragging'));
    range.addEventListener('keydown', stopDemo);
    set();
    const demonstrate = () => {
      if (reduceMotion || matchMedia('(prefers-reduced-motion: reduce)').matches || box.hidden) return;
      const base = Number(range.defaultValue);
      // короткий показ шторки после загрузки: сразу видно, что кадр живой и его можно тянуть;
      // при начале прокрутки останавливаем, чтобы не нагружать отрисовку во время перехода
      const start = performance.now() + 350;
      const dur = 1100;
      const key = (t) => {
        if (t < 0.35) return 50 + Math.sin((t / 0.35) * Math.PI * 0.5) * 14;
        if (t < 0.72) return 64 - Math.sin(((t - 0.35) / 0.37) * Math.PI * 0.5) * 26;
        return 38 + Math.sin(((t - 0.72) / 0.28) * Math.PI * 0.5) * 12;
      };
      const cancelSweep = () => {
        if (!demoRaf) return;
        cancelAnimationFrame(demoRaf);
        demoRaf = 0;
        range.value = base;
        set(base);
      };
      const onScrollStop = () => {
        if (scrollY > 24) {
          cancelSweep();
          removeEventListener('scroll', onScrollStop);
        }
      };
      addEventListener('scroll', onScrollStop, { passive: true });
      const tick = (now) => {
        if (box.classList.contains('interacted')) { demoRaf = 0; removeEventListener('scroll', onScrollStop); return; }
        if (now < start) { demoRaf = requestAnimationFrame(tick); return; }
        const p = Math.min(1, (now - start) / dur);
        const val = p >= 1 ? base : base + key(p) - 50;
        range.value = Math.round(val);
        set(val.toFixed(2));
        if (p < 1) demoRaf = requestAnimationFrame(tick);
        else { demoRaf = 0; removeEventListener('scroll', onScrollStop); }
      };
      demoRaf = requestAnimationFrame(tick);
    };
    if (box === comparison) $('[data-demo="compare"]', demo).addEventListener('click', demonstrate, { once: true });
    else if (box.getBoundingClientRect().top < innerHeight) demonstrate();
  });

  /* ---------- Вкладки скриншотов ---------- */
  const tabs = $$('.tabs [role="tab"]');
  const tablist = tabs[0]?.closest('.tabs');
  const ink = document.createElement('span');
  ink.className = 'tabs-ink';
  ink.setAttribute('aria-hidden', 'true');
  if (tablist) tablist.prepend(ink);
  function placeInk(instant) {
    const active = tabs.find((t) => t.getAttribute('aria-selected') === 'true');
    if (!ink || !tablist) return;
    if (!active || active.offsetParent === null) { ink.style.opacity = '0'; return; }
    if (instant) ink.style.transition = 'none';
    ink.style.opacity = '1';
    ink.style.width = active.offsetWidth + 'px';
    ink.style.setProperty('--ink-x', active.offsetLeft + 'px');
    ink.style.transform = `translateX(${active.offsetLeft}px)`;
    if (instant) { void ink.offsetWidth; ink.style.transition = ''; }
  }
  function selectTab(tab, focus) {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute('aria-selected', on);
      t.tabIndex = on ? 0 : -1;
      const panel = document.getElementById(t.getAttribute('aria-controls'));
      if (panel) panel.hidden = !on;
    });
    if (focus) tab.focus();
    placeInk(false);
    updateCarousel();
  }
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => selectTab(t));
    t.addEventListener('keydown', (e) => {
      if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        selectTab(tabs[e.key === 'Home' ? 0 : tabs.length - 1], true);
        return;
      }
      const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      selectTab(tabs[(i + d + tabs.length) % tabs.length], true);
    });
  });
  placeInk(true);
  addEventListener('resize', () => placeInk(true));
  if (tablist && 'ResizeObserver' in window) new ResizeObserver(() => placeInk(true)).observe(tablist);
  if (tablist && 'IntersectionObserver' in window) {
    new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) placeInk(true); }).observe(tablist);
  }
  matchMedia('(max-width: 460px)').addEventListener?.('change', () => placeInk(true));
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => placeInk(true));

  /* ---------- Карусель ---------- */
  const carousels = $$('[data-carousel]');
  const track = carousels[0] && $('.track', carousels[0]);
  // у каждого таба своя карусель: кнопки и счётчик — внутри его data-carousel
  function updateCarousel(car = carousels[0]) {
    if (!car) return;
    const tr = car === carousels[0] ? track : $('.track', car);
    if (!tr || tr.offsetParent === null) return;
    const p = $('[data-prev]', car);
    const n = $('[data-next]', car);
    const counter = $('[data-count]', car);
    const max = tr.scrollWidth - tr.clientWidth - 2;
    if (p) p.disabled = tr.scrollLeft <= 2;
    if (n) n.disabled = tr.scrollLeft >= max;
    if (counter) {
      const slides = $$('.slide', tr);
      const first = slides[0];
      if (first) {
        const gap = parseFloat(getComputedStyle(tr).columnGap) || 0;
        const i = Math.min(slides.length, Math.max(1, Math.round(tr.scrollLeft / (first.offsetWidth + gap)) + 1));
        const nextText = i + ' / ' + slides.length;
        if (counter.textContent !== nextText) {
          counter.textContent = nextText;
          if (!reduceMotion) {
            counter.classList.remove('tick');
            void counter.offsetWidth;
            counter.classList.add('tick');
          }
        }
      }
    }
  }
  if (track) {
    const step = (car, d) => {
      const tr = $('.track', car);
      const slide = $('.slide', tr);
      const gap = parseFloat(getComputedStyle(tr).columnGap) || 0;
      tr.scrollBy({ left: d * (slide.offsetWidth + gap), behavior: reduceMotion ? 'auto' : 'smooth' });
    };
    carousels.forEach((car) => {
      const tr = $('.track', car);
      if (!tr) return;
      const p = $('[data-prev]', car);
      const n = $('[data-next]', car);
      p?.addEventListener('click', () => step(car, -1));
      n?.addEventListener('click', () => step(car, 1));
      tr.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight') { e.preventDefault(); step(car, 1); }
        if (e.key === 'ArrowLeft') { e.preventDefault(); step(car, -1); }
      });
      tr.addEventListener('scroll', () => updateCarousel(car), { passive: true });
      if ('ResizeObserver' in window) new ResizeObserver(() => updateCarousel(car)).observe(tr);
      updateCarousel(car);
    });
  }
  if (onAndroid && tabs[1]) selectTab(tabs[1]);
  if (onIOS && tabs[2]) selectTab(tabs[2]);

  /* ---------- Просмотр скриншота ---------- */
  const lb = $('.lightbox');
  if (lb) {
    const lbFig = $('figure', lb);
    const lbCap = $('figcaption', lb);
    const lbImg = document.createElement('img');
    lbImg.decoding = 'async';
    lbFig.prepend(lbImg);
    let group = [];
    let index = 0;
    let opener = null;
    const unlockScroll = () => {
      document.documentElement.style.overflow = '';
      document.body.style.overflow = '';
    };

    function show(i, swapAnim) {
      index = (i + group.length) % group.length;
      const el = group[index];
      lbImg.src = el.dataset.zoom;
      lbImg.alt = $('img', el)?.alt || '';
      const many = group.length > 1;
      lbCap.textContent = (many ? `${index + 1} / ${group.length} · ` : '') + (el.dataset.caption || '');
      $('.lb-prev', lb).hidden = !many;
      $('.lb-next', lb).hidden = !many;
      if (swapAnim && !reduceMotion) {
        lbImg.classList.remove('swap');
        void lbImg.offsetWidth;
        lbImg.classList.add('swap');
      }
    }
    document.addEventListener('click', (e) => {
      const el = e.target.closest('[data-zoom]');
      if (!el) return;
      e.preventDefault();
      const scope = el.closest('.track, .tabpanel');
      group = scope ? $$('[data-zoom]', scope) : [el];
      opener = el;
      show(group.indexOf(el), false);
      document.documentElement.style.overflow = 'hidden';
      document.body.style.overflow = 'hidden';
      lb.showModal();
    });
    $('.lb-close', lb).addEventListener('click', () => lb.close());
    $('.lb-prev', lb).addEventListener('click', () => show(index - 1, true));
    $('.lb-next', lb).addEventListener('click', () => show(index + 1, true));
    let origin;
    lbImg.addEventListener('touchstart', e => {
      origin = e.touches.length === 1 ? e.touches[0] : null;
    }, { passive: true });
    lbImg.addEventListener('touchend', e => {
      if (!origin || group.length < 2 || window.visualViewport?.scale > 1) return;
      const dx = e.changedTouches[0].clientX - origin.clientX;
      const dy = e.changedTouches[0].clientY - origin.clientY;
      origin = null;
      if (Math.abs(dx) > Math.max(44, Math.abs(dy) * 1.5)) show(index - Math.sign(dx), true);
    }, { passive: true });
    lb.addEventListener('click', (e) => { if (e.target === lb || e.target === lbFig) lb.close(); });
    lb.addEventListener('keydown', (e) => {
      if (group.length < 2) return;
      if (e.key === 'ArrowRight') show(index + 1, true);
      if (e.key === 'ArrowLeft') show(index - 1, true);
    });
    lb.addEventListener('close', () => {
      unlockScroll();
      lbImg.removeAttribute('src');
      opener?.focus({ preventScroll: true });
    });
  }

  /* ---------- Интерактивные анимации ---------- */
  // Без JS (и при «уменьшить движение») всё видно сразу: класс motion навешивает только скрипт.
  if (!reduceMotion) {
    document.documentElement.classList.add('motion');
    // Появление блоков при прокрутке — с «лесенкой» внутри группы (скрытые вкладки анимируются сами при открытии)
    const reveal = $$('.sec-head, .feature-row, .extra-list li, .phones > .phone-btn, .phone-land-wrap, .plat, .table-wrap, .dl-card, .rows-head, .rel-list, .faq, .final-band, .foot-in > *')
      .filter((el) => !el.closest('.tabpanel[hidden]'));
    if ('IntersectionObserver' in window && reveal.length) {
      const groups = new Map();
      reveal.forEach((el) => {
        el.setAttribute('data-reveal', '');
        const key = el.closest('.dl-grid, .extra-list, .phones, .final-band, .foot-in') || el.closest('li, tr, a') || document.body;
        const n = groups.get(key) || 0;
        groups.set(key, n + 1);
        if (n) el.style.setProperty('--reveal-delay', Math.min(n, 5) * 70 + 'ms');
      });
      const rootMargin = '0px 0px -8% 0px';
      const io = new IntersectionObserver((entries) => {
        entries.forEach((en) => {
          if (!en.isIntersecting) return;
          en.target.classList.add('in');
          io.unobserve(en.target);
        });
      }, { rootMargin, threshold: 0.08 });
      reveal.forEach((el) => io.observe(el));
      // резкий прыжок прокрутки (якорь, End, drag полосы) может перескочить элементы —
      // включаем появление без задержки на каждом кадре rAF
      const pending = new Set(reveal);
      let catchRaf = 0;
      const catchSkipped = () => {
        catchRaf = 0;
        if (!pending.size) return;
        const vh = innerHeight;
        for (const el of pending) {
          if (el.classList.contains('in') || !el.isConnected) { pending.delete(el); continue; }
          const b = el.getBoundingClientRect();
          if (b.top < vh) {
            el.classList.add('in');
            io.unobserve(el);
            pending.delete(el);
          }
        }
        if (!pending.size) {
          removeEventListener('scroll', onCatch);
          removeEventListener('resize', onCatch);
        }
      };
      const onCatch = () => { if (!catchRaf && pending.size) catchRaf = requestAnimationFrame(catchSkipped); };
      addEventListener('scroll', onCatch, { passive: true });
      addEventListener('resize', onCatch, { passive: true });
      catchSkipped();
    }
    // Вкладки: короткая «пружина» при нажатии на плашку
    if (ink) {
      tabs.forEach((t) => t.addEventListener('pointerdown', () => ink.classList.add('pressed')));
      addEventListener('pointerup', () => ink && ink.classList.remove('pressed'));
      addEventListener('pointercancel', () => ink && ink.classList.remove('pressed'));
    }
    // Курсорный блик на карточках и 3D-параллакс в финальном блоке (только для мыши)
    if (matchMedia('(hover: hover)').matches) {
      $$('.extra-list li, .plat, .dl-card').forEach((card) => {
        card.addEventListener('pointermove', (e) => {
          const r = card.getBoundingClientRect();
          card.style.setProperty('--mx', (e.clientX - r.left).toFixed(1) + 'px');
          card.style.setProperty('--my', (e.clientY - r.top).toFixed(1) + 'px');
        });
      });
      const tiltArea = $('[data-tilt-area]');
      if (tiltArea) {
        tiltArea.addEventListener('pointermove', (e) => {
          const r = tiltArea.getBoundingClientRect();
          const nx = (e.clientX - r.left) / r.width - 0.5;
          const ny = (e.clientY - r.top) / r.height - 0.5;
          tiltArea.style.setProperty('--tilt-x', (nx * 6).toFixed(2) + 'deg');
          tiltArea.style.setProperty('--tilt-y', (-ny * 5).toFixed(2) + 'deg');
        });
        tiltArea.addEventListener('pointerleave', () => {
          tiltArea.style.setProperty('--tilt-x', '0deg');
          tiltArea.style.setProperty('--tilt-y', '0deg');
        });
      }
    }
  }
})();
