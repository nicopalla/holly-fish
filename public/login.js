// Pantalla de ingreso compartida por cocina y admin
async function requireLogin(roles, onReady) {
  try { const me = await api('/api/me'); if (roles.includes(me.role)) return onReady(me); } catch {}
  document.body.insertAdjacentHTML('beforeend', `
    <div id="login" style="position:fixed;inset:0;background:var(--bg);z-index:50;display:grid;place-items:center;padding:20px">
      <form class="card" style="width:100%;max-width:340px">
        <h3 style="margin-top:0">Ingresar</h3>
        <label>Usuario</label><input name="u" autocomplete="username" autocapitalize="none">
        <label>Contraseña</label><input name="p" type="password" autocomplete="current-password">
        <div class="err" id="loginErr"></div><br>
        <button class="btn block">Entrar</button>
      </form></div>`);
  document.querySelector('#login form').onsubmit = async e => {
    e.preventDefault();
    const f = e.target;
    try {
      const me = await api('/api/login', { method: 'POST', body: { username: f.u.value, password: f.p.value } });
      if (!roles.includes(me.role)) throw new Error('Este usuario no tiene acceso acá');
      document.getElementById('login').remove(); onReady(me);
    } catch (err) { document.getElementById('loginErr').textContent = err.message; }
  };
}
async function logout() { await api('/api/logout', { method: 'POST' }); location.reload(); }
