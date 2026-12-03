# Инструкция для ИИ-агента: сборка всех билдов и публикация NavixOne на GitHub

Скопируйте промпт ниже и передайте локальному ИИ-агенту (Claude Code, Cursor, Codex, Windsurf, Gemini CLI) в корневой папке репозитория `navixone`:

---

```text
Ты выполняешь финальную проверку, подготовку и публикацию мультиплатформенного релиза NavixOne (Navix) в репозиторий https://github.com/Naviuki/navixone.

Выполни строго по шагам, не пропуская проверки:

1. ПРЕДВАРИТЕЛЬНАЯ ПРОВЕРКА И СИНХРОНИЗАЦИЯ
   - Убедись, что находишься в корне проекта и установлен Node.js 20+.
   - Выполни `npm install`.
   - Проверь, что свежая иконка `build/icon.png` присутствует; при необходимости пересобери иконки: `npm run build:icons`.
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
   - Прочитай `version` из `package.json` (сейчас `2.0.0`).
     - Если тег `v<version>` УЖЕ существует в `origin`, подними версию (например, до `2.1.0`) в `package.json` и синхронизируй версию в `android/app/build.gradle.kts` (`versionName` и `versionCode + 1`) и `ios/project.yml` (`MARKETING_VERSION`), затем снова выполни `npm run build`.
     - Если тега `v<version>` ещё нет, оставь текущую версию из `package.json`.
   - Проверь `git status`: убедись, что не попадают временные файлы, секреты (`config.local.json`, `*.keystore`, `release/`).
   - Сделай коммит и запушь ветку `main`:
     `git add -A`
     `git commit -m "NavixOne v<version>: brand icon, glass dock, UI scale, license unlock, profile charts, FrameGen v3, OP/ED skip fixes"`
     `git push origin main`

3. СБОРКА ВСЕХ ПЛАТФОРМ И ПУБЛИКАЦИЯ РЕЛИЗА
   - Основной способ (рекомендуемый — собирает ВСЕ 5 платформ: Windows .exe/.msi, macOS arm64+x64 .dmg/.zip, Linux AppImage/deb/rpm/pacman/tar.gz, Android/TV .apk, iOS .ipa в GitHub Actions и автоматически прикрепляет их к GitHub Release):
     1) Создай аннотированный тег, строго совпадающий с `version` в `package.json`:
        `git tag -a v<version> -m "NavixOne <version> — фирменная иконка, адаптивный стеклянный док, масштаб интерфейса, доступ к лицензированным тайтлам, графики профиля, FrameGen v3 без артефактов и исправленный пропуск OP/ED"`
     2) Отправь тег в GitHub:
        `git push origin v<version>`
     3) Отслеживай выполнение workflow `.github/workflows/release.yml` (через `gh run list --workflow=release.yml` и `gh run watch`), пока все 6 джоб (`plan`, `windows`, `macos`, `linux`, `android`, `ios`, `release`) не завершатся со статусом `success`.
     4) Если какая-то джоба упала — изучи лог (`gh run view <id> --log-failed`), исправь код, запушь фикс, переставь тег (`git tag -f -a v<version> ... && git push -f origin v<version>`) и дождись зелёного релиза.

   - Дополнительно, если нужно собрать локальные установщики прямо на текущей ОС:
     - Windows: `npm run build:win` → `release/NavixOne-Setup-<version>.exe` и `.msi`
     - Linux:   `npm run build:linux` → `release/NavixOne-<version>-linux-x64.{AppImage,deb,rpm,pacman,tar.gz}`
     - macOS:   `npm run build:mac` → `release/NavixOne-<version>-mac-{arm64,x64}.{dmg,zip}`
     - Android: `npm run build:android` → `android/app/build/outputs/apk/release/`

4. ИТОГОВАЯ ПРОВЕРКА РЕЛИЗА
   - Убедись через `gh release view v<version> -R Naviuki/navixone`, что в релизе прикреплены все артефакты (`NavixOne-Setup-<ver>.exe`, `.msi`, `mac-arm64.dmg`, `mac-x64.dmg`, `linux-x64.AppImage/.deb/.rpm/.pacman/.tar.gz`, `NavixOne-<ver>.apk`, `NavixOne-<ver>.ipa`) и на главной странице репозитория отображается актуальная иконка `build/icon.png` и обновлённый `README.md`.
   - Выведи пользователю прямую ссылку на опубликованный релиз и список собранных файлов.
```
