// Точка входа: npm start — запуск сервера на локальном адресе, хранение данных в SQLite.
import { createApp } from './src/app.js';
import { loadConfig } from './src/config.js';

const config = loadConfig();
const app = createApp({ config });

async function main() {
  const addr = await app.listen(config.port, config.host);
  const host = typeof addr === 'object' && addr ? addr.address : config.host;
  const port = typeof addr === 'object' && addr ? addr.port : config.port;
  const shownHost = host === '::1' ? '[::1]' : host;
  console.log(`Приложение запущено: http://${shownHost}:${port}`);
  console.log(`База данных: ${config.dbPath}${app.created ? ' (создана новая)' : ''}`);
  if (app.created) {
    console.log('Создана новая БД: логин admin, пароль admin123 (или значение ADMIN_PASSWORD). Смените пароль после первого входа.');
  }
  console.log('Дата гостиницы (Екатеринбург):', app.clock.today(), app.clock.fixed ? '(фиксированная для тестов)' : '');
}

main().catch((err) => {
  console.error('Не удалось запустить сервер:', err && err.message ? err.message : err);
  process.exit(1);
});
