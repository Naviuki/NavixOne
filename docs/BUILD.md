# Подробная инструкция по сборке NavixOne (Navix) под все платформы

Этот документ описывает **точный, воспроизводимый порядок сборки** NavixOne для **Windows, macOS, Linux, Android (и Android TV) и iOS** — как локально, так и через GitHub Actions CI, а также разбор частых ошибок сборки.

---

## Содержание

1. [Главные правила (прочтите перед сборкой)](#1-главные-правила-прочтите-перед-сборкой)
2. [Требования к окружению по платформам](#2-требования-к-окружению-по-платформам)
3. [Общий шаг: подготовка репозитория и ключей](#3-общий-шаг-подготовка-репозитория-и-ключей)
4. [Локальный запуск в браузере и тесты](#4-локальный-запуск-в-браузере-и-тесты)
5. [Сборка под Windows (.exe и .msi)](#5-сборка-под-windows-exe-и-msi)
6. [Сборка под macOS (.dmg и .zip)](#6-сборка-под-macos-dmg-и-zip)
7. [Сборка под Linux (.AppImage, .deb, .rpm, .pacman, .tar.gz)](#7-сборка-под-linux-appimage-deb-rpm-pacman-targz)
8. [Сборка под Android (.apk)](#8-сборка-под-android-apk)
9. [Сборка под iOS / iPadOS (.ipa)](#9-сборка-под-ios--ipados-ipa)
10. [Автоматическая сборка и релиз через GitHub Actions CI](#10-автоматическая-сборка-и-релиз-через-github-actions-ci)
11. [Частые ошибки и способы их решения](#11-частые-ошибки-и-способы-их-решения)
12. [Проверка ТВ-режима, всех экранов и чек-лист перед релизом](#12-проверка-тв-режима-всех-экранов-и-чек-лист-перед-релизом)

---

## 1. Главные правила (прочтите перед сборкой)

Если собираете проект вручную или через автоматизацию, соблюдайте эти 5 правил — их нарушение приводит к «пустым экранам», неработающему плееру или сломанным пакетам:

1. **Веб-бандл для Android и iOS генерируется скриптами `sync-web.mjs` — не копируйте `public/` вручную!**
   - Android: `node android/tools/sync-web.mjs` (вызывается автоматически задачей Gradle `syncWeb`, но при ручной отладке запускайте его явно).
   - iOS: **`node ios/tools/sync-web.mjs` ОБЯЗАТЕЛЕН перед `xcodegen generate` и `xcodebuild`** — он копирует `public/`, собирает `ios/AnixApp/www/ios/server.js`, вшивает `shim.js` и `ios.css` в `index.html`. Без этого шага в `.ipa` не будет папки `www` или она будет устаревшей.
2. **Не кладите временные/тестовые файлы в `public/` и `ios/AnixApp/www/`** — всё из `public/` попадает в десктопные и мобильные сборки.
3. **Версия должна совпадать везде:**
   - Основной источник версии — поле `"version"` в корневом `package.json`.
   - Тег GitHub для релиза обязан быть `v<version>` (например, `v2.0.0` при `"version": "2.0.0"`), иначе джоба `plan` остановит сборку.
   - Для Android Gradle читает версию из `package.json` автоматически; для iOS обновляйте `MARKETING_VERSION` в `ios/project.yml` (в CI это делается автоматически).
4. **Единственный исходник иконки — `build/icon.svg`:** если меняете логотип, отредактируйте этот SVG и выполните `npm run build:icons`. Скрипт `tools/build-icons.mjs` пересоберёт `build/icon.png`, `build/icon.ico`, `build/icon.icns`, `build/icons/*.png`, `public/icon.png`, `docs/site/icon.{png,svg}` и `ios/AnixApp/Assets.xcassets/AppIcon.appiconset/*`. Для растеризации SVG нужен один из инструментов: `rsvg-convert` (librsvg), `resvg`, ImageMagick (`magick`/`convert`) или Inkscape.
5. **`config.local.json` опционален:** если файла нет, приложение полностью собирается и работает (просто без приватных ключей из этого файла). Если создаёте его, он обязан быть валидным JSON (см. `config.example.json`).

---

## 2. Требования к окружению по платформам

| Платформа | ОС для сборки | Необходимые инструменты | Итоговые артефакты |
|---|---|---|---|
| **Windows** | Windows 10/11 (x64) | Node.js 22–24, npm | `release/NavixOne-Setup-<v>.exe`, `release/NavixOne-Setup-<v>.msi`, `latest.yml` |
| **macOS** | macOS 13+ | Node.js 22–24, npm, Xcode Command Line Tools | `release/NavixOne-<v>-mac-arm64.dmg`, `NavixOne-<v>-mac-x64.dmg`, `.zip`, `latest-mac.yml` |
| **Linux** | Ubuntu/Debian (x64) | Node.js 22–24, npm, `rpm`, `libarchive-tools` | `.AppImage`, `.deb`, `.rpm`, `.pacman`, `.tar.gz`, `latest-linux.yml` |
| **Android** | Windows / macOS / Linux | Node.js 22–24, **JDK 21** (Temurin), Android SDK (`compileSdk 37`, `platform-tools`) | `android/app/build/outputs/apk/release/NavixOne-<v>-release.apk` |
| **iOS** | **Только macOS** | Node.js 22–24, **Xcode 15+**, **XcodeGen** (`brew install xcodegen`), `zip` | `NavixOne-<v>.ipa` |

---

## 3. Общий шаг: подготовка репозитория и ключей

```bash
git clone https://github.com/Naviuki/navixone.git
cd navixone
npm ci
```

> Если используете Node.js 22/24 и Electron не докачал бинарник (иногда бывает в Windows/CI), выполните:
> ```bash
> node node_modules/electron/install.js
> ```

Опционально — если у вас есть локальные ключи (например, URL своего сервера синхронизации):
```bash
cp config.example.json config.local.json
# отредактируйте config.local.json
```

Проверьте синтаксис и базовые тесты перед сборкой:
```bash
npm run lint
npm test
```
Обе команды должны завершиться с `lint ok` и `ALL OK`.

---

## 4. Локальный запуск в браузере и тесты

```bash
# Запуск веб-версии с открытием браузера на http://127.0.0.1:8371/
npm start

# Запуск десктопного приложения Electron без упаковки
npm run app

# Синхронизация веб-бандлов для обеих мобильных платформ (Android + iOS)
npm run build
```

---

## 5. Сборка под Windows (`.exe` и `.msi`)

Выполнять в **PowerShell** или **Command Prompt** на Windows x64:

```powershell
# 1. Установка зависимостей и бинарника Electron
npm ci
node node_modules/electron/install.js

# 2. Отключение автопоиска сертификата подписи (если нет платного Code Signing сертификата)
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"

# 3. Сборка обоих установщиков: NSIS (.exe) и MSI (.msi)
npx electron-builder --win nsis msi --x64 --publish never
```

Или короткие npm-скрипты (при уже выставленном `CSC_IDENTITY_AUTO_DISCOVERY=false`):
- `npm run build:win` — оба установщика (`.exe` + `.msi`)
- `npm run build:installer` — только `.exe` (NSIS)
- `npm run build:win:msi` — только `.msi`

**Результат в папке `release/`:**
- `NavixOne-Setup-<версия>.exe`
- `NavixOne-Setup-<версия>.exe.blockmap`
- `NavixOne-Setup-<версия>.msi`
- `latest.yml`

---

## 6. Сборка под macOS (`.dmg` и `.zip`)

Выполнять в **Терминале** на macOS:

```bash
npm ci
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac dmg zip --arm64 --x64 --publish never
```

Чтобы собрать только под свою архитектуру быстрее:
- Apple Silicon (M1/M2/M3/M4):
  ```bash
  CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac dmg zip --arm64 --publish never
  ```
- Intel Mac:
  ```bash
  CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac dmg zip --x64 --publish never
  ```

**Результат в папке `release/`:**
- `NavixOne-<версия>-mac-arm64.dmg` и `.zip`
- `NavixOne-<версия>-mac-x64.dmg` и `.zip`
- `latest-mac.yml`

**Первый запуск неподписанной сборки на macOS:**
После копирования `NavixOne.app` в `/Applications`, если Gatekeeper пишет «приложение повреждено» или «неизвестный разработчик», выполните один раз:
```bash
xattr -cr /Applications/NavixOne.app
```

---

## 7. Сборка под Linux (`.AppImage`, `.deb`, `.rpm`, `.pacman`, `.tar.gz`)

Выполнять на Linux x64 (Ubuntu / Debian):

```bash
# 1. Системные пакеты, необходимые для сборки .rpm и .pacman
sudo apt-get update
sudo apt-get install -y rpm libarchive-tools

# 2. Зависимости Node.js
npm ci

# 3. Сборка всех форматов сразу
npx electron-builder --linux AppImage deb rpm pacman tar.gz --x64 --publish never
```

> На других дистрибутивах установите аналоги пакетов `rpm-build` и `libarchive` (команда `bsdtar` нужна для сборки `.pacman`).

**Результат в папке `release/`:**
- `NavixOne-<версия>-linux-x64.AppImage`
- `NavixOne-<версия>-linux-x64.deb`
- `NavixOne-<версия>-linux-x64.rpm`
- `NavixOne-<версия>-linux-x64.pacman`
- `NavixOne-<версия>-linux-x64.tar.gz`
- `latest-linux.yml`

---

## 8. Сборка под Android (`.apk`)

### Подготовка окружения
1. Установите **JDK 21** (например, Eclipse Temurin 21) и убедитесь, что `java -version` показывает `21`.
2. Установите **Android SDK** (через Android Studio или `cmdline-tools`) и задайте переменную `ANDROID_HOME` (или `ANDROID_SDK_ROOT`).
3. Убедитесь, что `node -v` >= 20 (Gradle запускает `android/tools/sync-web.mjs` через `node`).

### Вариант А — Release APK с отладочной подписью (быстрая локальная сборка)

```bash
# 1. Явно проверьте генерацию веб-бандла (опционально, Gradle тоже её вызывает)
node android/tools/sync-web.mjs

# 2. Сборка APK (Linux / macOS)
chmod +x android/gradlew
cd android && ./gradlew assembleRelease --no-daemon
```

На Windows (PowerShell):
```powershell
node android/tools/sync-web.mjs
cd android
.\gradlew.bat assembleRelease --no-daemon
```

Готовый файл: `android/app/build/outputs/apk/release/NavixOne-<версия>-release.apk`.

### Вариант Б — Release APK со своим ключом подписи (для обновлений поверх старой версии)

1. Один раз создайте keystore:
   ```bash
   keytool -genkey -v -keystore android/release.keystore -alias anix \
     -keyalg RSA -keysize 2048 -validity 10000
   ```
2. Задайте переменные окружения и соберите:
   ```bash
   export ANIX_KEYSTORE="release.keystore"
   export ANIX_KEYSTORE_PASSWORD="пароль_хранилища"
   export ANIX_KEY_ALIAS="anix"
   export ANIX_KEY_PASSWORD="пароль_ключа"
   cd android && ./gradlew assembleRelease --no-daemon
   ```

### Проверка собранного APK перед установкой
Убедитесь, что веб-бандл действительно попал в APK:
```bash
unzip -l android/app/build/outputs/apk/release/NavixOne-*-release.apk | grep -E "assets/www/(index\.html|android/shim\.js|js/player\.js)"
```
Должны присутствовать `assets/www/index.html`, `assets/www/android/shim.js`, `assets/www/android/server.js` и `assets/www/js/player.js`.

Установка на подключённый телефон через ADB:
```bash
adb install -r android/app/build/outputs/apk/release/NavixOne-*-release.apk
```

---

## 9. Сборка под iOS / iPadOS (`.ipa`)

> **Важно:** сборка iOS возможна **только на macOS** с установленным Xcode 15+ (SDK `iphoneos`).

### Пошаговая сборка неподписанного `.ipa` (для AltStore / SideStore / Sideloadly / TrollStore)

```bash
# 1. Установите XcodeGen (один раз)
brew install xcodegen

# 2. ОБЯЗАТЕЛЬНО: соберите свежий веб-бандл в ios/AnixApp/www/
node ios/tools/sync-web.mjs

# 3. Убедитесь, что в ios/project.yml указана нужная MARKETING_VERSION (как в package.json)
VERSION=$(node -p "require('./package.json').version")
node -e "const fs=require('fs');const f='ios/project.yml';fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace(/MARKETING_VERSION:\s*\"[^\"]+\"/,'MARKETING_VERSION: \"${VERSION}\"'));"

# 4. Сгенерируйте Xcode-проект из ios/project.yml
(cd ios && xcodegen generate)

# 5. Соберите приложение для реального устройства (arm64, iphoneos) без подписи
xcodebuild \
  -project ios/NavixOne.xcodeproj \
  -scheme NavixOne \
  -configuration Release \
  -sdk iphoneos \
  -derivedDataPath ios/build \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  build

# 6. Упакуйте NavixOne.app в стандартный .ipa (архив с корневой папкой Payload/)
rm -rf ios/ipa_stage
mkdir -p ios/ipa_stage/Payload
cp -R ios/build/Build/Products/Release-iphoneos/NavixOne.app ios/ipa_stage/Payload/
(cd ios/ipa_stage && zip -r -y "../../NavixOne-${VERSION}.ipa" Payload)
```

### Проверка собранного `.ipa` (обязательно!)
Проверьте, что в `.ipa` лежит папка `Payload/NavixOne.app/www/` со всеми файлами фронтенда:
```bash
unzip -l "NavixOne-${VERSION}.ipa" | grep -E "NavixOne\.app/www/(index\.html|ios/shim\.js|ios/ios\.css|ios/server\.js|js/player\.js)"
```
Если список пустой — значит перед `xcodegen generate` не был выполнен `node ios/tools/sync-web.mjs`!

### Сборка и запуск в Xcode (если есть Apple ID / Developer Account)
```bash
node ios/tools/sync-web.mjs
(cd ios && xcodegen generate)
open ios/NavixOne.xcodeproj
```
В Xcode выберите таргет **NavixOne → Signing & Capabilities**, укажите свою команду (**Team**), подключите iPhone/iPad и нажмите **Run (⌘R)**.

### Установка `.ipa` на iPhone / iPad
- **AltStore / SideStore**: откройте `NavixOne-<версия>.ipa` в приложении и подпишите своим Apple ID.
- **Sideloadly**: перетащите `.ipa` в окно Sideloadly на Windows/macOS, выберите устройство и нажмите **Start**.
- **TrollStore** (поддерживаемые версии iOS): откройте `.ipa` напрямую в TrollStore (постоянная установка без переподписи каждые 7 дней).

---

## 10. Автоматическая сборка и релиз через GitHub Actions CI

Файл пайплайна: [`.github/workflows/release.yml`](../.github/workflows/release.yml). Он сам собирает все 5 платформ параллельно на облачных раннерах GitHub (`windows-latest`, `macos-latest`, `ubuntu-latest`) и прикрепляет все файлы к GitHub Release.

### Опциональные секреты репозитория (`Settings → Secrets and variables → Actions`)

| Секрет | Обязателен? | Назначение |
|---|---|---|
| `CONFIG_LOCAL_JSON` | Нет | Содержимое `config.local.json` (если нужны приватные ключи) |
| `ANDROID_KEYSTORE_BASE64` | Нет | Файл `release.keystore`, закодированный в base64 (`base64 -w 0 release.keystore`) |
| `ANDROID_KEYSTORE_PASSWORD` | Если задан keystore | Пароль хранилища Android |
| `ANDROID_KEY_ALIAS` | Если задан keystore | Алиас ключа (например, `anix`) |
| `ANDROID_KEY_PASSWORD` | Если задан keystore | Пароль ключа |

> Если секреты не заданы, все 5 платформ всё равно успешно соберутся (Android подпишется debug-ключом, iOS — unsigned IPA).

### Выпуск полного релиза (все 5 платформ)

1. Обновите `"version"` в `package.json` (например, `"2.0.1"`) и сделайте коммит в `main`:
   ```bash
   git add .
   git commit -m "Release 2.0.1"
   git push origin main
   ```
2. Создайте аннотированный тег с точным совпадением версии и отправьте его:
   ```bash
   git tag -a v2.0.1 -m "NavixOne 2.0.1 — исправления плеера Android и запуска iOS"
   git push origin v2.0.1
   ```
3. Откройте вкладку **Actions** в репозитории GitHub и дождитесь завершения всех 6 джоб (`plan`, `windows`, `macos`, `linux`, `android`, `ios`, `release`).

### Выпуск только выбранных платформ
В тексте аннотированного тега добавьте строку `Платформы:`:
```bash
git tag -a v2.0.1 -m "NavixOne 2.0.1
Платформы: android, ios"
git push origin v2.0.1
```
Поддерживаемые имена: `windows`, `macos`, `linux`, `android`, `ios`.

### Тестовая сборка без создания релиза
На GitHub откройте **Actions → Release → Run workflow** (`workflow_dispatch`). Все артефакты будут доступны для скачивания на странице запуска (хранятся 14 дней), но публичный GitHub Release создан не будет.

---

## 11. Частые ошибки и способы их решения

### 1. iOS: серый экран при запуске или пустое окно
- **Причина А (забыли веб-бандл):** перед `xcodegen generate` не запущен `node ios/tools/sync-web.mjs`, поэтому в `NavixOne.app` отсутствует `www/`.
  - **Решение:** запустите `node ios/tools/sync-web.mjs`, перегенерируйте проект `(cd ios && xcodegen generate)` и пересоберите.
- **Причина Б (повторная сборка со старым `NavixOne.xcodeproj`):** `xcodegen` не был перегенерирован после добавления файлов в `ios/AnixApp/`.
  - **Решение:** удалите `ios/NavixOne.xcodeproj` и `ios/build`, затем выполните `node ios/tools/sync-web.mjs && (cd ios && xcodegen generate)`.
- **Причина В (CSS-цикл в `ios/web/ios.css`):** никогда не задавайте `#bottomnav { height: calc(var(--bottomnav-h) + ...) }`, потому что `layout.js` через `ResizeObserver` записывает `offsetHeight` обратно в `--bottomnav-h`. Используйте `height: auto; padding-bottom: calc(8px + var(--safe-b));`.

### 2. Android: «Не удалось запустить плеер» или старая версия интерфейса в APK
- **Причина:** сборка Gradle прошла с закэшированным `android/app/build/web/www` либо со старой версией `public/js/player.js`.
- **Решение:** очистите кэш и пересоберите начисто:
  ```bash
  node android/tools/sync-web.mjs
  cd android && ./gradlew clean assembleRelease --no-daemon
  ```

### 3. Android: ошибка Gradle `Unsupported class file major version` или `compileSdk`
- **Причина:** используется JDK ниже 21 (например, JDK 11/17) или не установлен Android SDK 37.
- **Решение:** установите **JDK 21** (`JAVA_HOME` должен указывать на JDK 21) и Android SDK Platform 37.

### 4. Android: «Приложение не установлено / конфликт пакета» при обновлении
- **Причина:** старый APK и новый APK подписаны разными ключами (например, debug-ключ vs release-ключ).
- **Решение:** удалите старую версию приложения перед установкой нового APK, либо используйте один и тот же `release.keystore` для всех сборок.

### 5. Linux: ошибка сборки `.rpm` или `.pacman` (`rpmbuild not found` / `bsdtar not found`)
- **Причина:** не установлены системные утилиты упаковки.
- **Решение:** `sudo apt-get install -y rpm libarchive-tools`.

### 6. Windows / macOS: ошибка подписи кода (`CSC_LINK`, `signtool`, `codesign`)
- **Причина:** `electron-builder` пытается найти сертификат разработчика в системе.
- **Решение:** перед сборкой установите переменную `CSC_IDENTITY_AUTO_DISCOVERY=false`.

### 7. CI: джоба `plan` падает с ошибкой «Тег не совпадает с версией в package.json»
- **Причина:** тег, например, `v2.0.1`, а в `package.json` всё ещё `"version": "2.0.0"`.
- **Решение:** обновите `"version"` в `package.json`, закоммитьте, удалите локальный/удалённый тег и создайте тег заново.

### 8. Electron не запускается после `npm ci` (`Electron failed to install correctly`)
- **Причина:** антивирус или кэш npm прервал postinstall-скрипт Electron.
- **Решение:** выполните вручную `node node_modules/electron/install.js`.

---

## 12. Проверка ТВ-режима, всех экранов и чек-лист перед релизом

Перед публикацией тега и релизом выполните короткую проверку по всем ключевым сценариям:

### Проверка адаптивности (Web / Desktop / Mobile)
1. Запустите локальный сервер (`npm start`) и откройте DevTools.
2. Проверьте ширины **360×780** (узкий телефон), **390×844** (iPhone), **768×1024** (планшет) и **1440×900** (десктоп):
   - Откройте **Профиль** (с друзьями, статистикой, динамикой просмотра, оценками и пустым блогом «Записи»): все карточки должны оставаться строго в пределах экрана без горизонтальной обрезки.
   - Откройте **Страницу релиза → Серии → Встроенный плеер**: верхние чипы озвучки/серий и сетка серий `.pop-eps` не выходят за края экрана.
   - Проверьте нижнюю навигацию (`#bottomnav`): при переключении вкладок с клавиатуры/тача нет грубой квадратной рамки вокруг ячейки.

### Проверка ТВ-режима и пульта (Android TV / Web TV)
1. Включите **Настройки → Внешний вид → Режим Android TV** (на Android TV включается автоматически).
2. Проверьте навигацию стрелками (`↑ ↓ ← →`), `Enter / OK` и `Esc / Backspace`:
   - Фокус мягко подсвечивает карточки, плавно центрирует строки и горизонтальные карусели, а при переходе `←` в боковой рельс и обратно `→` запоминает последнюю карточку на экране.
   - Внизу экрана отображается компактная строка подсказок пульта (`#tv-hints`); её можно отключить в **Настройках → Внешний вид → Подсказки пульта ТВ**.
3. Во встроенном плеере в ТВ-режиме проверьте:
   - **Пропуск опенинга/эндинга:** при появлении кнопки фокус автоматически переходит на неё — одно нажатие `OK` пропускает заставку.
   - **Ускоренная перемотка:** удержание `←` / `→` (в чистом просмотре или на таймлайне) плавно разгоняет шаг `×1 → ×2 → ×4 → ×8` с показом времени в HUD.
   - **Быстрое меню серий и озвучки:** нажатие `↑` в чистом просмотре переводит фокус на верхние переключатели озвучки/серий, а клавиша `Меню` (`ContextMenu` / `F10` / кнопка `Menu` на пульте Android TV) мгновенно открывает сетку серий и переключает между сериями и озвучкой.

### Обязательный предрелизный чек-лист
```bash
# 1. Проверка синтаксиса, тестов и синхронизация мобильных веб-бандлов
npm run lint
npm test
node android/tools/sync-web.mjs
node ios/tools/sync-web.mjs

# 2. Убедитесь, что в git нет временных файлов и версия в package.json совпадает с будущим тегом
git status
node -p "require('./package.json').version"
```

