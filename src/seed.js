// Crea los usuarios iniciales. La carta arranca vacía: se carga desde el admin.
// Uso: ADMIN_PASSWORD=... COCINA_PASSWORD=... npm run seed
const { run } = require('./db');
const { hashPassword } = require('./auth');
(async () => {
  const users = [['admin', process.env.ADMIN_PASSWORD || 'admin123', 'admin'], ['cocina', process.env.COCINA_PASSWORD || 'cocina123', 'cocina']];
  for (const [u, p, r] of users) await run('INSERT OR IGNORE INTO users (username, password_hash, role) VALUES (?, ?, ?)', u, hashPassword(p), r);
  console.log('Listo: usuarios admin y cocina. La carta está vacía, cargala desde /admin.html.');
  if (!process.env.ADMIN_PASSWORD) console.log('Ojo: usaste las claves de prueba. Cambialas con npm run user antes de abrir al público.');
})();
