# Инструкция для ИИ-агента: сборка всех билдов и публикация NavixOne на GitHub

Скопируйте промпт ниже и передайте локальному ИИ-агенту (Claude Code, Cursor, Codex, Windsurf, Gemini CLI) в корневой папке репозитория `navixone`:

---

```text
Ты выполняешь финальную проверку, подготовку и публикацию мультиплатформенного релиза NavixOne (Navix) в репозиторий https://github.com/Naviuki/navixone.

Выполни строго по шагам, не пропуская проверки:

1. ПРЕДВАРИТЕЛЬНАЯ ПРОВЕРКА И СИНХРОНИЗАЦИЯ
   - Убедись, что находишься в корне проекта и установлен Node.js 20+.
   - Выполни `npm install`.
   - Обязательно пересобери все иконки (Кицунэ-N) для всех платформ и проверь `build/icon.{png,ico,icns,svg}`:
     `npm run build:icons`
   - Обязательно синхронизируй веб-бандлы для Android и iOS:
     `npm run build`
     (выполняет `node android/tools/sync-web.mjs && node ios/tools/sync-web.mjs`).
   - Проверь синтаксис и базовые тесты:
     `npm run lint`
     `npm test`
   - Если какая-либо команда упала — исправь причину до перехода к следующему шагу.

2. ВЕРСИЯ И GIT-РЕПОЗИТОРИЙ
   - Проверь remote:
     `git remote -v`
     Если `origin` не указывает на `https://github.com/Naviuki/navixone.git` (или SSH `git@github.com:Naviuki/navixone.git`), настрой его.
   - Проверь существующие теги в удалённом репозитории:
     `git fetch --tags origin`
     `git tag -l`
   - Прочитай `version` из `package.json`.
     - Если тег `v<version>` УЖЕ существует в `origin`, подними версию (например, до `2.1.0`) в `package.json` и синхронизируй версию в `android/app/build.gradle.kts` (`versionName` и `versionCode + 1`) и `ios/project.yml` (`MARKETING_VERSION`), затем снова выполни `npm run build`.
     - Если тега `v<version>` ещё нет, оставь текущую версию из `package.json`.
   - Проверь `git status`: убедись, что не попадают временные файлы, секреты (`config.local.json`, `*.keystore`, `release/`), а обновлённые `build/icon.*`, `public/icon.png`, `docs/site/icon.*` и `README.md` включены в коммит.
   - Сделай коммит и запушь ветку `main`:
     `git add -A`
     `git commit -m "NavixOne v<version>: Kitsune-N icon, Liquid Glass, unified nav, nav editor, profile cover, FrameGen v5, mobile resume fix"`
     `git push origin main`

3. СБОРКА ВСЕХ ПЛАТФОРМ И ПУБЛИКАЦИЯ РЕЛИЗА
   - Основной способ (рекомендуемый — собирает ВСЕ 5 платформ: Windows .exe/.msi, macOS arm64+x64 .dmg/.zip, Linux AppImage/deb/rpm/pacman/tar.gz, Android/TV .apk, iOS .ipa в GitHub Actions и автоматически прикрепляет их к GitHub Release):
     1) Создай аннотированный тег, строго совпадающий с `version` в `package.json`:
        `git tag -a v<version> -m "NavixOne <version> — маскот Кицунэ-N, Жидкое стекло, единый стиль панелей, редактор навигации, обложка профиля, FrameGen v5 и стабильный выход из фона"`
     2) Отправь тег в GitHub:
        `git push origin v<version>`
     3) Отслеживай выполнение workflow `.github/workflows/release.yml` (через `gh run list --workflow=release.yml` и `gh run watch`), пока все джобы (`plan`, `windows`, `macos`, `linux`, `android`, `ios`, `release`) не завершатся со статусом `success`.
     4) Если какая-то джоба упала — изучи лог (`gh run view <id> --log-failed`), исправь код, запушь фикс, переставь тег (`git tag -f -a v<version> ... && git push -f origin v<version>`) и дождись зелёного релиза.

   - Локальная пересборка (ОБЯЗАТЕЛЬНО удаляет старый `release/win-unpacked`, чтобы не оставалась старая версия и иконка):
     - Windows (портативная папка `release/win-unpacked`): `npm run build:win:dir`
     - Windows (установщики `.exe` + `.msi` + свежий `win-unpacked`): `npm run build:win`
     - Linux:   `npm run build:linux` → `release/NavixOne-<version>-linux-x64.{AppImage,deb,rpm,pacman,tar.gz}`
     - macOS:   `npm run build:mac` → `release/NavixOne-<version>-mac-{arm64,x64}.{dmg,zip}`
     - Android: `npm run build:android` → `android/app/build/outputs/apk/release/`

4. ИТОГОВАЯ ПРОВЕРКА РЕЛИЗА
   - Убедись через `gh release view v<version> -R Naviuki/navixone`, что в релизе прикреплены все артефакты (`NavixOne-Setup-<ver>.exe`, `.msi`, `mac-arm64.dmg`, `mac-x64.dmg`, `linux-x64.AppImage/.deb/.rpm/.pacman/.tar.gz`, `NavixOne-<ver>.apk`, `NavixOne-<ver>.ipa`) и на главной странице репозитория отображается актуальная иконка `build/icon.png` и обновлённый `README.md`.
   - Если собирался локальный `release/win-unpacked/NavixOne.exe`, проверь его дату и версию в свойствах — он должен быть пересобран начисто с новой иконкой.
   - Выведи пользователю прямую ссылку на опубликованный релиз и список собранных файлов.
```
