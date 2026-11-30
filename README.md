<div align="center">

<img src="build/icon.png" width="112" alt="Anix">

# Anix

**Неофициальный клиент [Anixart](https://anixart.tv) для Windows, macOS, Linux, Android, iOS и браузера — с нейросетевым апскейлом, генератором кадров v2 и AI-помощником**

[![Release](https://img.shields.io/github/v/release/Naviuki/anix?style=flat-square&color=f04e5c)](https://github.com/Naviuki/anix/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/Naviuki/anix/total?style=flat-square&color=8b5cf6)](https://github.com/Naviuki/anix/releases)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android%20%7C%20iOS-0ea5e9?style=flat-square)](#скачать)
[![License](https://img.shields.io/github/license/Naviuki/anix?style=flat-square&color=22c55e)](LICENSE)

[**Windows (.exe / .msi)**](https://github.com/Naviuki/anix/releases/latest) · [**macOS (.dmg)**](https://github.com/Naviuki/anix/releases/latest) · [**Linux (.AppImage / .deb / .rpm / .pacman)**](https://github.com/Naviuki/anix/releases/latest) · [**Android (.apk)**](https://github.com/Naviuki/anix/releases/latest) · [**iOS (.ipa)**](https://github.com/Naviuki/anix/releases/latest)

<img src="docs/screenshots/release.jpg" alt="Страница аниме: «Продолжить · 5 серия», рядом — следующая серия и «Смотреть вместе»">

</div>

Anix — кроссплатформенное приложение для компьютера и телефона, в котором можно смотреть аниме из каталога Anixart.
Тот же каталог, тот же аккаунт, те же закладки, история и комментарии. Плюс своё: совместный просмотр с друзьями между
любыми устройствами, продвинутый плеер с нейросетевым апскейлом и обновлённым генератором кадров без артефактов,
мини-плеер, «Картинка в картинке» и AI-помощник.

> Anix — независимый проект: он не связан с разработчиками Anixart и не одобрен ими.
> Названия и товарные знаки принадлежат их правообладателям (см. [NOTICE.md](NOTICE.md)).

## Скачать

Все сборки бесплатные и собираются автоматически через GitHub Actions на [странице релизов](https://github.com/Naviuki/anix/releases).

### Windows (10 / 11, x64)

1. Скачайте `Anix-Setup-<версия>.exe` (установка для пользователя) или `Anix-Setup-<версия>.msi` (MSI-установщик) со [страницы релизов](https://github.com/Naviuki/anix/releases/latest).
2. Запустите файл и следуйте шагам мастера.
3. Если Windows SmartScreen покажет предупреждение — нажмите **«Подробнее»** → **«Выполнить в любом случае»** (сборка без платного сертификата).

### macOS (Apple Silicon `arm64` и Intel `x64`)

1. Скачайте `Anix-<версия>-mac-arm64.dmg` (Apple M1/M2/M3/M4) или `Anix-<версия>-mac-x64.dmg` (Intel) со [страницы релизов](https://github.com/Naviuki/anix/releases/latest).
2. Откройте `.dmg` и перетащите **Anix** в папку **Программы (Applications)**.
3. Если macOS сообщит о неподписанном приложении, выполните один раз в Терминале:
   ```bash
   xattr -cr /Applications/Anix.app
   ```

### Linux (все дистрибутивы, x64)

Выберите пакет под ваш дистрибутив со [страницы релизов](https://github.com/Naviuki/anix/releases/latest):

- **Любой дистрибутив (универсально)**: `Anix-<версия>-linux-x64.AppImage`
  ```bash
  chmod +x Anix-*-linux-x64.AppImage && ./Anix-*-linux-x64.AppImage
  ```
- **Debian / Ubuntu / Linux Mint / Pop!_OS**: `Anix-<версия>-linux-x64.deb`
  ```bash
  sudo apt install ./Anix-*-linux-x64.deb
  ```
- **Fedora / openSUSE / RHEL / Nobara**: `Anix-<версия>-linux-x64.rpm`
  ```bash
  sudo dnf install ./Anix-*-linux-x64.rpm
  ```
- **Arch Linux / Manjaro / EndeavourOS / SteamOS**: `Anix-<версия>-linux-x64.pacman`
  ```bash
  sudo pacman -U ./Anix-*-linux-x64.pacman
  ```
- **Переносной архив**: `Anix-<версия>-linux-x64.tar.gz`

### Android (11+)

1. Скачайте `Anix-<версия>.apk` со [страницы релизов](https://github.com/Naviuki/anix/releases/latest).
2. Откройте файл и разрешите установку из браузера (один раз).

### iOS / iPadOS (15+)

1. Скачайте `Anix-<версия>.ipa` со [страницы релизов](https://github.com/Naviuki/anix/releases/latest).
2. Установите IPA через **AltStore**, **SideStore**, **Sideloadly** или **TrollStore**.
3. Откройте **Anix** и войдите в аккаунт Anixart.

## Возможности по платформам

| Возможность | Windows | macOS | Linux | Android | iOS |
|---|:---:|:---:|:---:|:---:|:---:|
| Каталог, закладки, история, комментарии, расписание | ✓ | ✓ | ✓ | ✓ | ✓ |
| Плеер: пропуск опенинга/филлеров, смена озвучки на ходу, мини-плеер, PiP | ✓ | ✓ | ✓ | ✓ | ✓ |
| Смотреть вместе (общие комнаты между всеми устройствами) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Улучшение картинки (апскейл) | WebGPU + NVIDIA RTX | WebGPU (Metal) | WebGPU (Vulkan) | Anime4K GLSL + резкость | Anime4K GLSL + резкость |
| Генератор кадров v2 (двунаправленный оптический поток + защита контуров и субтитров) | ✓ | ✓ | ✓ | | |
| Жесты пальцем (перемотка свайпом, режим кадра щипком) | | | | ✓ | ✓ |
| Горячие клавиши, открытие в mpv / VLC | ✓ | ✓ | ✓ | | |
| AI-помощник (Claude / OpenAI-совместимые / Gemini) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Автообновление | ✓ | ✓ | AppImage | ✓ | уведомление о релизе |

## Главные улучшения

### Генератор кадров v2 (чистые контуры и защита субтитров)
Полностью переработанный WebGL2-конвейер интерполяции кадров (`2× / 60 / Авто`):
- **Точные буферы оптического потока (`RGBA16F`)** с двухуровневой пирамидой поиска и 9-точечным патчем по яркости, цветности и градиентам контуров.
- **Двунаправленная оценка (Forward + Backward)** с проверкой окклюзий и край-сохраняющим сглаживанием (bilateral filter) — резкие аниме-линии не «плывут» и не двоятся.
- **Полноразрешающая защита статичных элементов и субтитров** — текст и логотипы не размазываются при движении фона.
- **Корректный режим сравнения (split-screen)** и автоматическое определение дублирующихся кадров (12/24 fps) и смены сцен.

### Улучшение картинки (Апскейл)
<img src="docs/screenshots/upscale.jpg" alt="Слева — исходный кадр, справа — улучшенный нейросетью">

Плеер прямо во время просмотра делает картинку чётче: нейросети ArtCNN / AnimeJaNai / AniSD на ПК (WebGPU + опциональное ускорение TensorRT на NVIDIA RTX) и быстрые шейдеры Anime4K + дебандинг на телефонах. Режим **«Авто»** сам тестирует видеокарту и подбирает оптимальный пресет.

### Удобный плеер и «Смотреть вместе»
<img src="docs/screenshots/player.jpg" alt="Плеер Anix">

- Пропуск опенинга, эндинга и филлеров, смена озвучки и качества прямо в плеере без потери позиции.
- Комнаты **«Смотреть вместе»** с чатом, очередью «Дальше» и синхронизацией между Windows, macOS, Linux, Android и iOS.
- Улучшение звука: ночное выравнивание громкости, чёткий голос, объёмный звук для наушников.

## Сборка и выпуск релизов (CI)

В репозитории настроен автоматический пайплайн [`.github/workflows/release.yml`](.github/workflows/release.yml), который параллельно собирает установщики для **всех 5 платформ** и публикует их в GitHub Releases:

```bash
# 1. Залить код в репозиторий Naviuki/anix
git push origin main

# 2. Создать тег версии (должен совпадать с version в package.json) и отправить его
git tag -a v2.0.0 -m "Anix 2.0.0 — новая иконка, генератор кадров v2, поддержка macOS, Linux и iOS"
git push origin v2.0.0
```

После пуша тега GitHub Actions соберёт и прикрепит к релизу:
- **Windows**: `Anix-Setup-<ver>.exe`, `Anix-Setup-<ver>.msi`, `latest.yml`, `.blockmap`
- **macOS**: `Anix-<ver>-mac-arm64.dmg`, `Anix-<ver>-mac-x64.dmg`, `.zip`, `latest-mac.yml`
- **Linux**: `.AppImage`, `.deb`, `.rpm`, `.pacman`, `.tar.gz`, `latest-linux.yml`
- **Android**: `Anix-<ver>.apk`
- **iOS**: `Anix-<ver>.ipa`

Для запуска в браузере локально:
```bash
npm install
npm start
```

Подробная инструкция по локальной сборке под все 5 платформ, настройке CI и решению частых ошибок: **[docs/BUILD.md](docs/BUILD.md)**.
Техническая документация: [docs/TECHNICAL.md](docs/TECHNICAL.md).

## Лицензия

Код — [MIT](LICENSE). Шрифт, библиотеки и товарные знаки — см. [NOTICE.md](NOTICE.md).
Модели апскейла распространяются по лицензиям их авторов (ArtCNN — MIT, AnimeJaNai — CC BY-NC-SA 4.0, AniSD — CC BY-NC 4.0).
