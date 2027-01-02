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

Порты сервисов публикуются только на `127.0.0.1` — для внешнего доступа нужен
reverse proxy (Caddy/Nginx) с HTTPS.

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

Проверка доступности:

| Метод | Путь      | Описание |
|-------|-----------|----------|
| `GET` | `/health` | Проверяет приложение и доступность PostgreSQL (`SELECT 1`). Не требует авторизации. Возвращает `200 { "status": "ok" }` или `503 { "status": "error", "error": "database unavailable" }`. |

Проверка БД выполняется с таймаутом 2 секунды, результат кэшируется на 5 секунд.
Ответ содержит заголовок `Cache-Control: no-store`.

Авторизация:

| Метод    | Путь              | Описание |
|----------|-------------------|----------|
| `POST`   | `/auth/register`  | Регистрация. Тело: `{ "email": "...", "password": "..." }`. Возвращает `201 { "id": ..., "email": "..." }`. |
| `POST`   | `/auth/login`     | Вход. Тело: `{ "email": "...", "password": "..." }`. Возвращает `200 { "token": "..." }`. |
| `POST`   | `/auth/logout`    | Выход. Нужен `Authorization: Bearer <token>`. Возвращает `204`. |

Ссылки:

| Метод    | Путь          | Описание |
|----------|---------------|----------|
| `GET`    | `/links`      | Получить ссылки текущего пользователя. Требует Bearer-токен. |
| `POST`   | `/links`      | Добавить ссылку. Тело: `{ "url": "...", "title": "..." }`. `title` необязателен. Требует Bearer-токен. |
| `DELETE` | `/links/:id`  | Удалить свою ссылку по `id`. Требует Bearer-токен. |

Все ошибки возвращаются в JSON-виде: `{ "error": "текст ошибки" }`.

- `POST /auth/register` — `201`; `409`, если email уже зарегистрирован; `400` при некорректных данных.
- `POST /auth/login` — `200` и токен; `401` при неверной паре email/пароль.
- `POST /auth/logout` — `204`; без валидного токена — `401`.
- `GET /links` — `200`, JSON-массив ссылок пользователя; без токена — `401`.
- `POST /links` — `201`; `400` при некорректном JSON/данных; без токена — `401`.
- `DELETE /links/:id` — `204`; `404`, если ссылка не найдена у текущего пользователя; без токена — `401`.
- `GET /health` — `200`, если БД доступна; `503`, если проверка БД не прошла или истёк таймаут.
- Прочие запросы — `404`.

Ограничения частоты запросов:

- `POST /auth/register` — не более 5 запросов с одного IP в час;
- `POST /auth/login` — не более 10 запросов с одного IP за 5 минут; успешный вход
  сбрасывает счётчик для этого IP.
- `GET /health` — не более 60 запросов с одного IP в минуту.

При превышении лимита возвращается `429`:

```json
{ "error": "too many requests" }
```

и заголовок `Retry-After` с числом секунд до сброса лимита. IP берётся из
последнего элемента `X-Forwarded-For` (Caddy перезаписывает этот заголовок),
а при его отсутствии — из адреса соединения. Счётчики хранятся в памяти
процесса и сбрасываются при перезапуске приложения.

Новый `id` назначается PostgreSQL (`SERIAL`). Ссылки хранятся отдельно для каждого
пользователя.

### Примеры запросов (PowerShell / curl.exe)

```powershell
# Регистрация
curl.exe -s -X POST http://localhost:3000/auth/register -H 'Content-Type: application/json' --data-raw '{\"email\":\"user@example.com\",\"password\":\"password123\"}'

# Вход и получение токена
$login = (curl.exe -s -X POST http://localhost:3000/auth/login -H 'Content-Type: application/json' --data-raw '{\"email\":\"user@example.com\",\"password\":\"password123\"}') | ConvertFrom-Json
$token = $login.token

# Получить свои ссылки
curl.exe -s http://localhost:3000/links -H "Authorization: Bearer $token"

# Добавить ссылку
curl.exe -s -X POST http://localhost:3000/links -H 'Content-Type: application/json' -H "Authorization: Bearer $token" --data-raw '{\"url\":\"https://example.org\",\"title\":\"Example\"}'

# Удалить ссылку с id 1
curl.exe -s -i -X DELETE http://localhost:3000/links/1 -H "Authorization: Bearer $token"

# Выйти
curl.exe -s -i -X POST http://localhost:3000/auth/logout -H "Authorization: Bearer $token"
```

## Хранение данных

В PostgreSQL хранятся таблицы:
- `users` — пользователи с уникальным email и хэшем пароля;
- `sessions` — сессии с хэшем токена, привязкой к пользователю и сроком действия (1 день);
- `links` — ссылки, привязанные к `user_id`.

Схема создаётся из `src/schema.sql` при старте приложения. Пароль и адрес подключения
лежат в локальном `.env` (добавлен в `.gitignore`).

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

Перед каждым тестом очищаются таблицы `sessions`, `users` и `links`
(`TRUNCATE ... RESTART IDENTITY`), поэтому тесты не зависят от данных друг друга.

## Структура

```
src/types.ts     — типы Link, PublicUser и UserRecord
src/auth.ts      — хэширование паролей, проверка паролей, генерация и хэширование токенов
src/pg-store.ts  — PgLinkStore (пул подключений передаётся из main.ts)
src/user-store.ts — PgUserStore: пользователи в PostgreSQL
src/session-store.ts — PgSessionStore: сессии в PostgreSQL
src/schema.sql   — SQL-схема таблиц users, sessions и links
src/health.ts    — проверка доступности БД с кэшированием и таймаутом
src/app.ts       — HTTP API, auth-роуты и проверка Bearer-токена
src/main.ts      — точка входа: создание Pool, хранилищ и HTTP-сервера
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
