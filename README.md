# Linkbox

[![CI](https://github.com/T0BLER0N/linkbox/actions/workflows/ci.yml/badge.svg)](https://github.com/T0BLER0N/linkbox/actions/workflows/ci.yml)

Небольшой локальный HTTP-сервер для хранения ссылок. Написан на TypeScript
и использует только встроенные модули Node.js — внешних зависимостей нет.

## Требования

- Node.js с поддержкой TypeScript без сборки (проверено на Node.js v26.15.0).

## Запуск

Из папки проекта:

```powershell
node src/main.ts
```

Либо с автоматическим перезапуском при изменении файла:

```powershell
node --watch src/main.ts
```

Сервер будет доступен по адресу: http://localhost:3000

Путь к файлу данных можно передать вторым аргументом:

```powershell
node src/main.ts my-links.json
```

Порт задаётся переменной окружения `PORT` (по умолчанию `3000`):

```powershell
$env:PORT = 4000; node src/main.ts
```

## Запуск в Docker

```powershell
docker build -t linkbox .
docker run --rm -p 3000:3000 linkbox
```

Сервер будет доступен по адресу: http://localhost:3000.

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

Новый `id` назначается как максимальный существующий `id` + 1.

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

Ссылки сохраняются в файл `links.json` в папке проекта. Файл добавлен в
`.gitignore`, так как содержит локальные данные и создаётся/изменяется во время
работы сервера.

## Тесты

```powershell
npm test
```

Или напрямую через встроенный тест-раннер Node.js:

```powershell
node --test
```

## Структура

```
src/store.ts   — класс LinkStore и тип Link
src/app.ts     — HTTP-обработчик createApp(store)
src/main.ts    — точка входа: чтение PORT/argv, загрузка store, запуск сервера
store.test.js  — юнит-тесты LinkStore
api.test.ts    — интеграционные тесты HTTP API
Dockerfile     — образ Node.js для запуска приложения
.dockerignore  — файлы, не попадающие в образ
links.json     — локальные данные (в git не хранится)
package.json   — манифест проекта (ESM)
README.md      — описание проекта
.gitignore     — исключённые из git файлы
```
