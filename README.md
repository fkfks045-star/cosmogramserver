# cosmogramserver
Сервер для мессенджера Космограм: регистрация по номеру и коду, личные чаты, группы, каналы, фото и файлы, стикеры, подарки за монеты, панель создателя `cosmogramcreator`.

## Запуск
    npm install
    CREATOR_KEY=ваш-секретный-ключ node server.js

## Переменные окружения
| Переменная | Описание |
|---|---|
| `CREATOR_KEY` | секретный ключ, по которому регистрируется `cosmogramcreator` (обязательно) |
| `DATA_DIR` | папка данных (по умолчанию `./data`) — должна храниться постоянно |
| `DEV_CODES` | `1` (по умолчанию) — без SMS-провайдера код возвращается приложению; `0` — выключить |
| `TWILIO_SID`, `TWILIO_TOKEN`, `TWILIO_FROM` | настоящие SMS через Twilio |
| `PORT` | порт (по умолчанию 3000) |

## Автозапуск в один клик
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/fkfks045-star/cosmogramserver)

Render сам соберёт и запустит сервер (`render.yaml`), перезапустит при сбое и обновит при каждом пуше. Ключ создателя `CREATOR_KEY` генерируется автоматически: Dashboard → cosmogramserver → Environment.
Workflow `keepalive.yml` пингует `/health` каждые 10 минут, чтобы бесплатный сервер не засыпал. Если адрес сервера не `https://cosmogramserver.onrender.com`, задайте переменную репозитория `SERVER_URL`.
Важно: на бесплатном плане данные (`/data`) стираются при перезапуске. Для постоянного хранения подключите диск (платный план).

## Деплой вручную
Docker/Render/Railway/Fly.io/VPS. Нужен постоянный диск для `DATA_DIR`. В приложении на экране входа нажмите «⚙️ Сервер» и укажите адрес (https://...).
