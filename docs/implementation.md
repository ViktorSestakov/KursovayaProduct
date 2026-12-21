# Реализация

## Файлы и их назначение

| Файл | Содержимое |
|---|---|
| `server.js` | Точка входа `npm start`: `createApp({ config })`, `app.listen(port, host)`; печать адреса, пути БД, даты гостиницы. |
| `scripts/demo.js` | `npm run demo`: создание/пересоздание `data/demo-hotel.sqlite` через `seedDemo`, запуск приложения на порту 3082. |
| `src/config.js` | `HOTEL_TIME_ZONE`, `isValidDate`, `addDays`, `nightsBetween`, `localParts`, `createClock({ fixedNow })` (внутренняя зависимость даты для тестов), `loadConfig(env)`. |
| `src/db.js` | `SCHEMA_SQL` (все таблицы, CHECK-ограничения, индексы), `openDatabase(dbPath)` (PRAGMA foreign_keys, WAL, busy_timeout), `withTransaction(db, fn)` (BEGIN IMMEDIATE; вложенные вызовы — SAVEPOINT), `randomToken`. |
| `src/domain.js` | `AppError` и `badRequest/unauthenticated/forbidden/notFound/conflict`, `parseRublesToKopecks`, `formatKopecks`, `normalizeRange`, `overlaps`, `clampRange`, `nightsOf`, `BOOKING_TRANSITIONS`, `canTransition`, `calculateTotal`, `calculateBalance`, словари `METHODS`, `BLOCK_TYPES`, `STATUSES`, `ROLES`. |
| `src/auth.js` | `hashPassword`/`verifyPassword` (scrypt, индивидуальная соль), `sha256`, `newSessionToken`, `parseCookies`, `sessionCookie` (HttpOnly, SameSite=Lax), `clearSessionCookie`, `checkOrigin`. |
| `src/services.js` | `createServices(db, { clock, sessionTtlHours })` — все операции (см. ниже). |
| `src/seed.js` | `seedInitial(db, { clock })` (администратор + 3 категории), `seedDemo(db, { clock })` (3 демопользователя, категории, номера, гости, брони, ремонт, история), `getMeta/setMeta` (`demo_anchor`). |
| `src/app.js` | `createApp(options)` — HTTP-сервер: статика только из `client/` (`serveStatic` с проверкой выхода за каталог), JSON API (`ROUTES`, `route()`, `handle()`), права в `handle()`, чтение тела (`readJsonBody`, пустое тело допустимо), заголовки безопасности (`SECURITY_HEADERS` с CSP). |
| `client/index.html`, `client/styles.css`, `client/app.js` | Интерфейс: `h()` (безопасное создание DOM, текст через `createTextNode`), `api()` (fetch), hash-роутер `loadRoute()`/`ROUTES`, `NAV_ITEMS` (пункты меню по ролям), разделы `renderToday`, `renderRooms`, `renderGuests`, `renderBookings`, `renderBookingCard`, `renderCalendar`, `renderUsers`, `renderPayments`, `renderStates`, `renderReports`, `renderAudit`, диалоги `openBookingDialog`, `openRoomDialog`, `openCategoryDialog`, `openGuestDialog`, `openUserDialog`, `openBlockDialog`, `openExtendDialog`, `openRelocateDialog`, `confirmDialog`. |
| `tests/*.test.js`, `tests/helpers.js` | Тесты `node:test`; `startApp`, `makeClient`, `asUser`, `createGuest`, `createRoom`, `createBooking`. |

## Схема данных (соответствие модели главы 2)

```
roles(id, code, name)                               — 1 admin, 2 reception, 3 manager
users(id, login UNIQUE, full_name, role_id→roles, password_hash, password_salt, active, created_at, updated_at, disabled_at)
sessions(id, token_hash UNIQUE, user_id→users, created_at, expires_at, revoked_at, user_agent)
categories(id, name UNIQUE, base_price CHECK>=0, created_at, updated_at)
rooms(id, code UNIQUE, category_id→categories, capacity CHECK 1..20, amenities, base_price CHECK>=0,
      housekeeping CHECK('ready','dirty'), archived CHECK 0/1, created_at, updated_at, archived_at)
guests(id, full_name, phone, note, created_at, updated_at)                     — индекс по phone
bookings(id, code UNIQUE, guest_id→guests, guests_count CHECK>=1,
         status CHECK('new','confirmed','checked_in','checked_out','cancelled'),
         created_by→users, created_at, updated_at, cancel_reason, cancelled_by, cancelled_at, title,
         CHECK: отмена только с причиной)
stay_periods(id, booking_id→bookings, room_id→rooms, planned_check_in, planned_check_out,
             actual_check_in, actual_check_out, price_per_night CHECK>=0, original_price CHECK>=0,
             created_at, updated_at, CHECK(planned_check_out > planned_check_in))
booking_history(id, booking_id, period_id, changed_by, changed_at, kind, old_value, new_value, reason)  — изменения условий до заезда
room_blocks(id, room_id→rooms, start_date, end_date, type CHECK('repair','other'), reason,
            created_by, created_at, cancelled_by, cancelled_at, cancel_reason, CHECK(end_date > start_date))
payments(id, booking_id→bookings, kind CHECK('payment','refund'), amount CHECK>0,
         method CHECK('cash','card','bank_transfer'), paid_at, comment, created_by, created_at) — возврат — отдельная запись с положительной суммой
audit_log(id, at, user_id, user_login, user_role, action, entity_type, entity_id, entity_label,
          old_value, new_value, details)                                        — журнал операций
meta(key, value)                                                                — служебная (демо-якорь даты)
```

Денежные суммы — целые копейки (`price_per_night`, `original_price`, `amount`, `base_price`). Даты проживания —
календарные `YYYY-MM-DD`; фактические даты — `YYYY-MM-DDTHH:MM:SS` в местном времени гостиницы.

## Соответствие требованиям → код

### Пересечение интервалов и проверка занятости

- `src/domain.js`: `overlaps(a, b) { return a.start < b.end && a.end > b.start; }` — условие из задания; смежные
  интервалы не пересекаются. `normalizeRange` требует `end > start`.
- `src/services.js`:
  - `overlappingPeriods(roomId, start, end, excludePeriodIds)` — активные периоды (`status IN ('new','confirmed','checked_in')`)
    с пересечением `[start, end)`, SQL-условие `planned_check_in < ? AND planned_check_out > ?`; исключение
    переданных периодов (`NOT IN`) используется только для заменяемого периода.
  - `overlappingBlocks(roomId, start, end, excludeBlockIds)` — действующие периоды недоступности (ремонт/иное).
  - `bookingBlockClash(roomId, start, end, excludePeriodIds)` — бросает 409 `room_busy` или `room_blocked`
    с причиной (код брони и даты либо тип и причина недоступности).
  - `availability({ start, end, guests, categoryId })` — подбор на весь срок (исключает архивные, занятые и
    заблокированные номера, проверяет вместимость).

### Транзакция

- `src/db.js`: `withTransaction(db, fn)` выполняет `BEGIN IMMEDIATE` → `fn()` → `COMMIT`; при исключении
  `ROLLBACK`. Вложенные вызовы используют `SAVEPOINT`/`RELEASE`/`ROLLBACK TO`. Внешний (первый) транзакционный
  блок — на каждую операцию `services.js`.
- Повторная проверка внутри транзакции: `createBooking` → `createBookingTx` проверяет комнату/архив/вместимость/
  конфликт до `INSERT` и всё в одной транзакции; `updateBooking`, `confirmBooking`, `checkIn`, `relocateBooking`,
  `extendBooking`, `createBlock` — каждая в своём `withTransaction` с повторной проверкой конфликта.
- Запись журнала (`writeAudit`) — в той же транзакции; при ошибке откатывается вместе с изменениями (T18).

### Переселение

- `src/services.js` → `relocateBooking(actor, id, data)` (строка ~972): только из `checked_in`; дата переселения —
  сегодня; новый номер не архивный, `housekeeping = 'ready'`, вместимость не меньше числа гостей; проверка
  `overlappingBlocks`, `roomActiveStay`, `overlappingPeriods` на `[move_in, planned_check_out)`; в одной транзакции:
  старый период закрывается (фактический выезд = дата переселения, ночь переезда в новый номер), создаётся новый
  период с новой согласованной ценой, прежний номер переводится в `dirty`, запись журнала `booking.relocate`.
- Календарь (`calendar()`) для ночи показывает период, в котором `planned_check_in <= d < (actual_check_out ?? planned_check_out)`.

### Отчёт

- `src/services.js` → `periodStats(from, to)` (строка ~1197) и `buildReport(from, to)` (строка ~1265).
  - Доступные сутки: для каждой комнаты × день периода `[from, to)`; день недоступен, если пересекает
    действующую запись `room_blocks` (один день вычитается один раз независимо от числа записей);
    архивный номер не даёт суток с даты `archived_at`.
  - Факт: «состоявшиеся ночёвки» — периоды с фактическим заездом не позже сегодня; ночь `d` занята при
    `in <= d < end`, где `end = actual_check_out ?? min(planned_check_out, сегодня+1)`; переселение учитывается
    по периодам (каждая ночь в своём номере), будущие (не заселённые) брони не входят.
  - План (справочно): все неотменённые нереализованные брони.
  - `load = occupied / available * 100`, при `available = 0` → `null` (UI показывает «—»).
  - Оплаты/возвраты: `SELECT ... FROM payments WHERE paid_at >= ? AND paid_at < ?`; задолженности — по всем
    неотменённым бронированиям (`debt > 0`).
- `src/domain.js`: `calculateTotal`, `calculateBalance` — расчёт «начислено», «внесено за вычетом возвратов»,
  «долг», «переплата».

### Цена и перерасчёт

- Цена ночи хранится в `stay_periods.price_per_night` (и `original_price`); базовая цена комнаты/категории
  используется только при создании/изменении. `updateRoom`/`updateCategory` не трогают периоды.
- `bookingOut` считает итог по `effectiveEnd(p)` (`actual_check_out` последнего периода при досрочном выезде),
  `amount = ночи × price_per_night`.
- `checkOutQuote(bookingId, date)` — перерасчёт до сохранения (эндпоинт `GET /api/bookings/:id/checkout-quote`,
  отображается в подтверждении выселения).
- Предварительный расчёт брони до сохранения — `POST /api/bookings/quote` (вызывает `calculateTotal`).

### Дополнительно

- Загрузка/авторизация: `services.loginWithPassword` (scrypt, 401 `invalid_credentials`), `authenticate(token)` —
  поиск по SHA-256 хешу токена, проверка отзыва, срока, активности; `createSession` — случайный 256-битный токен.
- Отключение пользователя: `updateUser` ставит `active=0`, `UPDATE sessions SET revoked_at = ... WHERE user_id = ?`;
  `assertAdminRemains` не даёт потерять последнего активного администратора (409 `last_admin`).
- Проверка Origin: `checkOrigin(req)` в `src/app.js` для всех небезопасных методов API; при несовпадении —
  403 «источник не совпадает с приложением». Запросы без Origin (curl/тесты) допускаются.
- Статика: `serveStatic` резолвит путь относительно `client/` и отклоняет выход за каталог; CSP запрещает
  инлайн-скрипты/стили.

## Решения по неоднозначным случаям

1. **Заселение на будущую дату запрещено** (`check_in_too_early`, 409): фиксируется фактический заезд, а не
   ранний. Бронь, срок которой истёк (`planned_check_out <= сегодня`), заселить нельзя (`booking_expired`).
2. **Переселение и досрочный выезд — только на сегодняшнюю дату** (фактические события). Планируемое переселение
   на будущее оформляется как бронь с несколькими периодами (проверяется в T16).
3. **Завершённый переселением период считается по плановому сроку** (ночь до даты переселения), а досрочный
   выезд пересчитывает последний период по фактической дате (`effectiveEnd`).
4. **Архив номера** запрещён при проживании, активных/будущих бронях (`new`/`confirmed` с выездом > сегодня) и
   действующей недоступности; возврат из архива — только администратор (403 службе приёма).
5. **Отмена** разрешена только из «Оформлено»/«Подтверждено», с обязательной причиной; отменённые и завершённые
   брони не возобновляются. Возврат денег по отменённой брони допускается (запись возврата).
6. **Изменение условий** разрешено только до заселения; заменяемый период исключается из проверки занятости
   (сопоставление по номеру+датам+цене; при смене только цены — тот же период с сохранением идентификатора);
   удалённые периоды остаются в `booking_history` (period_id = NULL).
7. **Недоступность** можно снять только если её начало в будущем (`block_started`, 409).
8. **Отчёт по умолчанию** — 30 дней до сегодня; период пустой → 400. Даты оплат по умолчанию — сегодня.
9. **Сессия при фиксированном времени** (тестовые часы) не истекает по сроку, иначе тесты с фиксированной датой
   теряют сессию; в обычном режиме срок проверяется.
10. **Итог отчёта «занято»** ограничен сегодняшним днём (будущие ночи текущего проживания не являются состоявшимися);
    прошедшие ночи текущего проживания входят.

## Фрагменты кода для приложений

- Проверка пересечений: `src/services.js` — `overlappingPeriods`, `overlappingBlocks`, `bookingBlockClash`;
  `src/domain.js` — `overlaps`.
- Транзакция: `src/db.js` — `withTransaction`; пример использования — `src/services.js` — `createBookingTx`/`createBooking`.
- Переселение: `src/services.js` — `relocateBooking`.
- Отчёт: `src/services.js` — `periodStats`, `buildReport`; UI — `client/app.js` — `renderReports`.
- Переходы: `src/domain.js` — `BOOKING_TRANSITIONS`, `canTransition`; `src/services.js` — `confirmBooking`,
  `cancelBooking`, `checkIn`, `checkOut` (проверка `canTransition`/статуса).
- Оплаты/возвраты: `src/services.js` — `createPayment`; `calculateBalance` в `src/domain.js`.
