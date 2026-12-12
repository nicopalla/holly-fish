// Uso: node src/create-user.js <usuario> <contraseña> <admin|cocina>
const { run } = require('./db');
const { hashPassword } = require('./auth');
const [username, password, role] = process.argv.slice(2);
if (!username || !password || !['admin', 'cocina'].includes(role)) {
  console.log('Uso: npm run user -- <usuario> <contraseña> <admin|cocina>'); process.exit(1);
}
run(`INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)
  ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, role = excluded.role`,
  username.trim().toLowerCase(), hashPassword(password), role)
  .then(() => console.log(`Usuario ${username} (${role}) listo.`));
