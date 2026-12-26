# Linkbox

[![CI](https://github.com/T0BLER0N/linkbox/actions/workflows/ci.yml/badge.svg)](https://github.com/T0BLER0N/linkbox/actions/workflows/ci.yml)

Небольшой локальный HTTP-сервер для хранения ссылок. Написан на TypeScript,
данные хранит в PostgreSQL.

## Требования

- Node.js с поддержкой TypeScript без сборки (проверено на Node.js v26.15.0).
- PostgreSQL (проверено на PostgreSQL 16).

## Запуск

Подключение к базе задаётся переменной окружения `DATABASE_URL`. Для локального
запуска положите её в файл `.env` в корне проекта:

```dotenv
DATABASE_URL=postgres://postgres:linkbox@localhost:5432/linkbox
```

После этого:

```powershell
npm start
```

или с автоматическим перезапуском при изменении файла:

```powershell
npm run dev
```

Сервер будет доступен по адресу: http://localhost:3000. При старте `PgLinkStore`
применяет `src/schema.sql` (с `CREATE TABLE IF NOT EXISTS`), поэтому таблица
создаётся автоматически при первом подключении.

Порт задаётся переменной окружения `PORT` (по умолчанию `3000`):

```powershell
$env:PORT = 4000; npm start
```

## Запуск в Docker Compose

Собрать и запустить оба контейнера (PostgreSQL и приложение):

```powershell
docker compose up -d --build
```

Сервер будет доступен по адресу: http://localhost:3000.

Остановить и удалить контейнеры (данные в volume `pgdata` сохранятся):

```powershell
docker compose down
```

Остановить и удалить также данные БД:

```powershell
docker compose down -v
```

Подключиться к БД:

```powershell
docker compose exec db psql -U postgres -d linkbox
```

## API

| Метод    | Путь          | Описание                                              |
|----------|---------------|-------------------------------------------------------|
| `GET`    | `/links`      | Получить все ссылки (JSON-массив).                    |
| `POST`   | `/links`      | Добавить ссылку. Тело: `{ "url": "...", "title": "..." }`. `title` необязателен. |
| `DELETE` | `/links/:id`  | Удалить ссылку по `id`.                               |

Коды ответов:

- `GET /links` — `200`, JSON-массив ссылок.
- `POST /links` — `201` и созданная ссылка; `400` при некорректном JSON, отсутствующем/пустом `url` или нестроковом `title`.
- `DELETE /links/:id` — `204` при успехе, `404`, если ссылка не найдена.
- Прочие запросы — `404`.

Новый `id` назначается PostgreSQL (`SERIAL`).

### Примеры запросов (PowerShell / curl.exe)

```powershell
# Получить все ссылки
curl.exe -s http://localhost:3000/links

# Добавить ссылку
curl.exe -s -X POST http://localhost:3000/links -H 'Content-Type: application/json' --data-raw '{\"url\":\"https://example.org\",\"title\":\"Example\"}'

# Удалить ссылку с id 1
curl.exe -s -i -X DELETE http://localhost:3000/links/1
```

## Хранение данных

Ссылки сохраняются в таблицу `links` в PostgreSQL. Схема таблицы создаётся
из `src/schema.sql`. Пароль и адрес подключения лежат в локальном `.env`
(добавлен в `.gitignore`).

## Тесты

Тесты используют отдельную базу `linkbox_test`. Создайте её один раз (при запущенном
`docker compose`):

```powershell
docker compose exec db createdb -U postgres linkbox_test
```

Для тестов добавьте в `.env` строку:

```dotenv
DATABASE_URL_TEST=postgres://postgres:linkbox@localhost:5432/linkbox_test
```

Запуск тестов:

```powershell
npm test
```

Перед каждым тестом таблица `links` очищается (`TRUNCATE links RESTART IDENTITY`),
поэтому тесты не зависят от данных друг друга.

## Структура

```
src/types.ts     — тип Link
src/pg-store.ts  — PgLinkStore (пул подключений передаётся из main.ts)
src/schema.sql   — SQL-схема таблицы links
src/app.ts       — HTTP-обработчик createApp(store)
src/main.ts      — точка входа: создание Pool, PgLinkStore и HTTP-сервера
test/helpers.ts  — создание тестового пула и очистка тестовой БД
test/api.test.ts — интеграционные тесты HTTP API
Dockerfile       — образ Node.js для запуска приложения
.dockerignore    — файлы, не попадающие в образ
docker-compose.yml — запуск приложения и PostgreSQL через Docker Compose
.env             — локальные переменные окружения (в git не хранится)
package.json     — манифест проекта (ESM)
README.md        — описание проекта
.gitignore       — исключённые из git файлы
```
