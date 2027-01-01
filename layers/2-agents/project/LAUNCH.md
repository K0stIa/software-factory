# Запуск Project: інструкція для shepherd

Команда: `bin/factory launch <SPEC.md> --repo <owner/name|url> --base <branch> --scope <stages>`.

Вона нічого не запускає сама в типовому режимі. Вона готує все для ручного запуску Project.

## Що робить команда

1. Перевіряє SPEC (існує і не порожній), `--repo`, `--base`, `--scope`. `--base main` і його варіанти (`origin/main`) відхиляє з кодом 2. Перевірку `isMainBase` взято з `brief.mjs`.
2. Перевіряє бюджет через `ledger.mjs` (`checkBudget`).
3. Пише в `--out` (типово `evidence/project-launch`):
   - `brief.md`: бриф для координатора, тобто вивід `brief.mjs` (стандартна політика + SPEC). Готовий бриф можна передати через `--brief <файл>`.
   - `launch.json`: repo, base, scope, шлях до брифу, ledger.
   - `CHECKLIST.md`: що вставити в Grok Build.
4. Без `--dry-run` записує в ledger один рядок через `recordRun`: `cli: project`, `role: project-launch`, `ticket: project-<scope>`, `estUsd: 0`. Сам запуск Project грошей не коштує, витрати агентів пишуться окремо.

## Ручний запуск

1. Виконай dry-run і переглянь `brief.md`:
   `bin/factory launch SPEC.md --repo K0stIa/medcheck-web --base sf/stage-a --scope A --dry-run --out /tmp/launch-A`
2. Виконай ту саму команду без `--dry-run`, щоб записати запуск у ledger.
3. Пройди `CHECKLIST.md`: Projects, New Project, вибрати репозиторій, Create Project, вставити весь `brief.md` у чат координатора.
4. URL агента має вигляд `https://cursor.com/agents/bc-<uuid>`. Він в адресному рядку відкритого Project.
5. Ledger не має поля для id агента. Запиши `bc-<uuid>` у звіт поруч із рядком ledger `role: project-launch`.

## API (необов'язково)

Документований шлях: Cloud Agents API, `POST /v1/projects` (docs.grok.com, Cloud Agents API, розділ Projects). Тіло: `prompt.text` = бриф, `repos[0].url`, `repos[0].startingRef` = base. Відповідь містить `project.id` виду `bc-...`.

Прапорець `--api` викликає цей endpoint, лише якщо задано `PROJECT_API_KEY`. Без ключа він завершується кодом 3 і нічого не записує. З `--dry-run` API не викликається. Цей шлях ще не перевірено живим викликом: живий виклик створює справжній Project.

Код виходу: 0 готово, 2 хибні аргументи, 3 API недоступне або відмовило.

## Перевірка

`npm run test:launch` або `node layers/2-agents/project/prove-launch.mjs`.
