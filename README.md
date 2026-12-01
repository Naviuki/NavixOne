<div align="center">

<img src="build/icon.png" width="112" alt="NavixOne">

# NavixOne

**Кроссплатформенный неофициальный клиент [Anixart](https://anixart.tv) для Windows, macOS, Linux, Android, Android TV, iOS и браузера — с нейросетевым апскейлом, генератором кадров v2, кинотеатральным ТВ-режимом и мультипровайдерным AI-помощником**

<sub>Короткое название на телефоне, ТВ и в живой речи — <b>Navix</b></sub>

[![Release](https://img.shields.io/github/v/release/Naviuki/navixone?style=flat-square&color=f04e5c)](https://github.com/Naviuki/navixone/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/Naviuki/navixone/total?style=flat-square&color=8b5cf6)](https://github.com/Naviuki/navixone/releases)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android%20%26%20TV%20%7C%20iOS-0ea5e9?style=flat-square)](#скачать)
[![License](https://img.shields.io/github/license/Naviuki/navixone?style=flat-square&color=22c55e)](LICENSE)

[**Windows (.exe / .msi)**](https://github.com/Naviuki/navixone/releases/latest) · [**macOS (.dmg)**](https://github.com/Naviuki/navixone/releases/latest) · [**Linux (.AppImage / .deb / .rpm / .pacman)**](https://github.com/Naviuki/navixone/releases/latest) · [**Android / TV (.apk)**](https://github.com/Naviuki/navixone/releases/latest) · [**iOS (.ipa)**](https://github.com/Naviuki/navixone/releases/latest)

<img src="docs/screenshots/release.jpg" alt="Страница аниме в NavixOne: «Продолжить · 5 серия», рядом — следующая серия и «Смотреть вместе»">

</div>

**NavixOne** (коротко — **Navix**) — кроссплатформенный клиент каталога Anixart для компьютера, телефона, телевизора и браузера.
Тот же каталог, тот же аккаунт, те же закладки, история и комментарии. Плюс всё, чего не хватает в оригинале:
совместный просмотр с друзьями между любыми устройствами, облачная синхронизация истории, продвинутый плеер с нейросетевым
апскейлом и генератором кадров v2, кинотеатральный режим для Android TV и пульта, настраиваемый интерфейс (4 стиля навигации)
и мультипровайдерный AI-помощник.

> **NavixOne (Navix)** — независимый open-source проект: он не связан с разработчиками Anixart и не одобрен ими.
> Все названия и товарные знаки принадлежат их правообладателям (см. [NOTICE.md](NOTICE.md)).

## Скачать

Все сборки бесплатные и собираются автоматически через GitHub Actions на [странице релизов](https://github.com/Naviuki/navixone/releases).

### Windows (10 / 11, x64)

1. Скачайте `NavixOne-Setup-<версия>.exe` (установка для пользователя) или `NavixOne-Setup-<версия>.msi` (MSI-установщик) со [страницы релизов](https://github.com/Naviuki/navixone/releases/latest).
2. Запустите файл и следуйте шагам мастера.
3. Если Windows SmartScreen покажет предупреждение — нажмите **«Подробнее»** → **«Выполнить в любом случае»** (сборка без платного сертификата).

### macOS (Apple Silicon `arm64` и Intel `x64`)

1. Скачайте `NavixOne-<версия>-mac-arm64.dmg` (Apple M1/M2/M3/M4) или `NavixOne-<версия>-mac-x64.dmg` (Intel) со [страницы релизов](https://github.com/Naviuki/navixone/releases/latest).
2. Откройте `.dmg` и перетащите **NavixOne** в папку **Программы (Applications)**.
3. Если macOS сообщит о неподписанном приложении, выполните один раз в Терминале:
   ```bash
   xattr -cr /Applications/NavixOne.app
   ```

### Linux (все дистрибутивы, x64)

Выберите пакет под ваш дистрибутив со [страницы релизов](https://github.com/Naviuki/navixone/releases/latest):

- **Любой дистрибутив (универсально)**: `NavixOne-<версия>-linux-x64.AppImage`
  ```bash
  chmod +x NavixOne-*-linux-x64.AppImage && ./NavixOne-*-linux-x64.AppImage
  ```
- **Debian / Ubuntu / Linux Mint / Pop!_OS**: `NavixOne-<версия>-linux-x64.deb`
  ```bash
  sudo apt install ./NavixOne-*-linux-x64.deb
  ```
- **Fedora / openSUSE / RHEL / Nobara**: `NavixOne-<версия>-linux-x64.rpm`
  ```bash
  sudo dnf install ./NavixOne-*-linux-x64.rpm
  ```
- **Arch Linux / Manjaro / EndeavourOS / SteamOS**: `NavixOne-<версия>-linux-x64.pacman`
  ```bash
  sudo pacman -U ./NavixOne-*-linux-x64.pacman
  ```
- **Переносной архив**: `NavixOne-<версия>-linux-x64.tar.gz`

### Android и Android TV (11+)

1. Скачайте `NavixOne-<версия>.apk` со [страницы релизов](https://github.com/Naviuki/navixone/releases/latest).
2. Откройте файл и разрешите установку из браузера / файлового менеджера (один раз).
3. На телевизорах и приставках Android TV кинотеатральный ТВ-режим включается автоматически (на других устройствах его можно включить в **Настройки → Внешний вид → Режим Android TV**).

### iOS / iPadOS (15+)

1. Скачайте `NavixOne-<версия>.ipa` со [страницы релизов](https://github.com/Naviuki/navixone/releases/latest).
2. Установите IPA через **AltStore**, **SideStore**, **Sideloadly** или **TrollStore**.
3. Откройте **Navix** и войдите в аккаунт Anixart.

## Возможности по платформам

| Возможность | Windows | macOS | Linux | Android / TV | iOS |
|---|:---:|:---:|:---:|:---:|:---:|
| Каталог, закладки, история, комментарии, расписание, синхронизация истории | ✓ | ✓ | ✓ | ✓ | ✓ |
| Плеер: пропуск опенинга/эндинга/филлеров, смена озвучки на ходу, мини-плеер, PiP | ✓ | ✓ | ✓ | ✓ | ✓ |
| Смотреть вместе (общие комнаты `navix://watch/<код>` между всеми устройствами) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Улучшение картинки (апскейл) | WebGPU + NVIDIA RTX | WebGPU (Metal) | WebGPU (Vulkan) | Anime4K GLSL + дебандинг + CAS | Anime4K GLSL + резкость |
| Генератор кадров v2 (двунаправленный оптический поток + защита контуров и субтитров) | ✓ | ✓ | ✓ | | |
| Кинотеатральный ТВ-режим и управление пультом (D-pad) | ✓ | ✓ | ✓ | ✓ (авто на TV) | |
| 4 стиля навигации (боковая / нижняя / док / верхняя) + упрощённые эффекты | ✓ | ✓ | ✓ | ✓ | ✓ |
| Жесты пальцем (перемотка свайпом, режим кадра щипком) | | | | ✓ | ✓ |
| Редактор горячих клавиш, шаг перемотки, сторонние плееры (mpv / VLC), Discord RPC | ✓ | ✓ | ✓ | с клавиатурой | с клавиатурой |
| AI-помощник (Gemini, OpenRouter/Groq/DeepSeek/Ollama/LM Studio, Claude на ПК) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Автообновление | ✓ | ✓ | AppImage | ✓ | уведомление о релизе |

## Главные возможности NavixOne

### Кинотеатральный ТВ-режим (Android TV и управление пультом)
- **Мягкий фокус и плавный скролл:** выделенная карточка аккуратно подсвечивается и центрируется на экране, а при уходе в боковую панель и возврате обратно фокус помнит последнюю выбранную карточку.
- **Автофокус на «Пропустить опенинг»:** когда появляется кнопка пропуска заставки или эндинга, фокус сам переходит на неё — достаточно одного нажатия `OK`.
- **Ускоренная перемотка удержанием `←` / `→`:** плавный разгон шага `×1 → ×2 → ×4 → ×8` с крупным HUD-индикатором времени.
- **Быстрое меню серий и озвучки в плеере:** `↑` в чистом просмотре открывает верхние чипы озвучки и серий, а кнопка `Меню` на пульте сразу вызывает сетку серий и переключает между сериями и озвучкой.
- **Компактная строка подсказок пульта** внизу экрана (отключается в **Настройки → Внешний вид → Подсказки пульта ТВ**).

### Генератор кадров v2 (чистые контуры и защита субтитров)
Полностью переработанный WebGL2-конвейер интерполяции кадров (`2× / 60 / Авто`) на ПК:
- **Точные буферы оптического потока (`RGBA16F`)** с двухуровневой пирамидой поиска и 9-точечным патчем по яркости, цветности и градиентам контуров.
- **Двунаправленная оценка (Forward + Backward)** с проверкой окклюзий и край-сохраняющим сглаживанием (bilateral filter) — резкие аниме-линии не «плывут» и не двоятся.
- **Полноразрешающая защита статичных элементов и субтитров** — текст и логотипы не размазываются при движении фона.
- **Режим сравнения (split-screen)** и автоматическое определение дублирующихся кадров (`12/24 fps`) и смены сцен.

### Улучшение картинки (Апскейл)
<img src="docs/screenshots/upscale.jpg" alt="Слева — исходный кадр, справа — улучшенный нейросетью">

Плеер прямо во время просмотра делает картинку чётче: нейросети **ArtCNN / AnimeJaNai / AniSD** на ПК (WebGPU + опциональное ускорение TensorRT на NVIDIA RTX) и быстрые шейдеры **Anime4K + дебандинг + AMD CAS** на телефонах. Режим **«Авто»** сам тестирует видеокарту и подбирает оптимальный пресет.

### Плеер, «Смотреть вместе» и кастомизация
<img src="docs/screenshots/player.jpg" alt="Плеер NavixOne">

- **Умный плеер:** пропуск опенинга, эндинга и филлеров, смена озвучки и качества прямо в плеере без потери позиции, настраиваемый шаг перемотки и редактор горячих клавиш, внешние плееры **mpv / VLC** на ПК.
- **Улучшение звука (Web Audio):** ночное выравнивание громкости, чёткий голос поверх музыки, объёмный звук для наушников.
- **«Смотреть вместе»:** комнаты с чатом, очередью «Дальше», приглашениями `navix://watch/<код>` и синхронизацией между всеми платформами (работает без собственного сервера).
- **Гибкий интерфейс:** 4 стиля панели навигации (боковая, нижняя, плавающий док, верхняя) + компактный режим, светлая/тёмная/системная тема, выбор иконки на Android, **«Упрощённые визуальные эффекты»** (отключает blur и тени на слабых устройствах) и **«Режим экономии ресурсов»**.
- **Синхронизация истории и Discord:** серия, озвучка и позиция синхронизируются между ПК и телефоном; на ПК доступен статус «Смотрит…» в Discord.

### Мультипровайдерный AI-помощник
- Подбирает аниме по вашим спискам, оценкам и истории просмотров, умеет добавлять релизы в закладки, ставить оценки, собирать коллекции и вести долговременную память о ваших предпочтениях.
- Поддерживает **Google Gemini** (встроен по умолчанию), готовые пресеты **OpenRouter, Groq, DeepSeek, Ollama, LM Studio**, любые свои **OpenAI-совместимые** и **Gemini API** эндпоинты, а на ПК — также **Claude**.

## Сборка и выпуск релизов (CI)

В репозитории настроен автоматический пайплайн [`.github/workflows/release.yml`](.github/workflows/release.yml), который параллельно собирает установщики для **всех 5 платформ** и публикует их в GitHub Releases:

```bash
# 1. Залить код в репозиторий Naviuki/navixone
git push origin main

# 2. Создать тег версии (должен совпадать с version в package.json) и отправить его
git tag -a v2.0.0 -m "NavixOne 2.0.0 — ребрендинг в NavixOne (Navix), ТВ-режим, генератор кадров v2, macOS, Linux и iOS"
git push origin v2.0.0
```

После пуша тега GitHub Actions соберёт и прикрепит к релизу:
- **Windows**: `NavixOne-Setup-<ver>.exe`, `NavixOne-Setup-<ver>.msi`, `latest.yml`, `.blockmap`
- **macOS**: `NavixOne-<ver>-mac-arm64.dmg`, `NavixOne-<ver>-mac-x64.dmg`, `.zip`, `latest-mac.yml`
- **Linux**: `NavixOne-<ver>-linux-x64.AppImage`, `.deb`, `.rpm`, `.pacman`, `.tar.gz`, `latest-linux.yml`
- **Android / Android TV**: `NavixOne-<ver>.apk`
- **iOS**: `NavixOne-<ver>.ipa`

### Локальный запуск из исходников

```bash
npm install
npm start          # веб-версия в браузере на http://127.0.0.1:8371/
npm run app        # десктопное приложение (Electron)
npm run build:icons # пересборка иконок всех платформ из исходника
```

Подробная инструкция по локальной сборке под все 5 платформ, настройке CI и решению частых ошибок: **[docs/BUILD.md](docs/BUILD.md)**.
Техническая документация: [docs/TECHNICAL.md](docs/TECHNICAL.md).

## Лицензия

Код — [MIT](LICENSE). Шрифт, библиотеки и товарные знаки — см. [NOTICE.md](NOTICE.md).
Модели апскейла распространяются по лицензиям их авторов (ArtCNN — MIT, AnimeJaNai — CC BY-NC-SA 4.0, AniSD — CC BY-NC 4.0).
