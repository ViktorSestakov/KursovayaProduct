// npm run demo — создаёт отдельную демонстрационную БД (не затирая рабочую) и запускает приложение.
//
// По умолчанию: data/demo-hotel.sqlite. Если файла нет — создаётся с демоданными (даты привязаны к дню запуска).
// Если файл уже есть и дата привязки отличается от сегодняшней, спросим в консоли (при не-интерактивном запуске просто
// используем существующую БД). Свежая демобаза:
//   Windows:   del /q data\demo-hotel.sqlite*
//   Linux/macOS: rm -f data/demo-hotel.sqlite*
//   затем npm run demo
// Либо npm run demo -- --fresh — пересоздать demo-БД (удаляет только demo-файл, если он создан этим режимом).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createClock } from '../src/config.js';
import { seedDemo, getMeta, ensureMeta } from '../src/seed.js';

const args = process.argv.slice(2);
const fresh = args.includes('--fresh');
const config = loadConfig();
const demoPath = process.env.DEMO_DB_PATH || path.resolve('data', 'demo-hotel.sqlite');
const port = Number(process.env.DEMO_PORT || args.find((a) => /^--port=/.test(a))?.split('=')[1] || 3082);
const host = config.host;

function rmDemoFiles(p) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const f = p + suffix;
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}

async function ask(question) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = await new Promise((resolve) => rl.question(question, resolve));
    return /^(д|y|да|yes)$/i.test(a.trim());
  } finally {
    rl.close();
  }
}

async function main() {
  const clock = createClock();
  if (path.resolve(demoPath) === path.resolve(config.dbPath)) throw Error('Для демо нужна отдельная база');
  if (fs.existsSync(demoPath)) {
    const probe = new DatabaseSync(demoPath, { readOnly: true });
    try {
      if (!probe.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get() || !probe.prepare("SELECT 1 FROM meta WHERE key='demo_anchor'").get()) throw Error('Отсутствует маркер демобазы');
    } finally { probe.close(); }
  }
  if (fresh) {
    rmDemoFiles(demoPath);
    console.log(`Демонстрационная БД пересоздана: ${demoPath}`);
  }
  const existed = fs.existsSync(demoPath);
  if (existed) {
    // Проверить дату привязки существующей демо-БД
    const probe = openDatabase(demoPath).db;
    try {
      const anchor = getMeta(probe, 'demo_anchor');
      if (anchor && anchor !== clock.today()) {
        console.log(`Существующая демо-БД создана ${anchor}, сегодня ${clock.today()}: сценарии «сегодняшней смены» рассчитаны на дату привязки.`);
        const ans = await ask('Создать свежую демобазу (будет заменён только файл demo-БД)? [д/н]: ');
        if (ans) {
          probe.close();
          rmDemoFiles(demoPath);
        }
      }
    } finally {
      try { probe.close(); } catch { /* закрыта */ }
    }
  }
  {
    const db = openDatabase(demoPath).db;
    seedDemo(db, { clock, log: (m) => console.log(m) });
    // Дату привязки фиксируем как «сегодня» для этого запуска демо, если БД только что создана.
    if (!existed || fresh) {
      db.prepare("INSERT INTO meta (key, value) VALUES ('demo_anchor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(clock.today());
    }
    db.close();
  }
  process.env.DB_PATH = demoPath;
  const app = createApp({ config: { ...config, dbPath: demoPath, port }, seed: false });
  const addr = await app.listen(port, host);
  const h = typeof addr === 'object' && addr ? addr.address : host;
  const shown = h === '::1' ? '[::1]' : h;
  console.log(`\nДемонстрационное приложение запущено: http://${shown}:${port}`);
  console.log(`Демонстрационная БД: ${demoPath}`);
  console.log('Демопользователи: admin/admin123 (администратор), reception/reception123 (служба приёма), manager/manager123 (руководитель)');
  console.log(`Дата привязки демоданных: ${app.clock.today()}`);
}

main().catch((err) => {
  console.error('Ошибка запуска демо:', err && err.stack ? err.stack : err);
  process.exit(1);
});
