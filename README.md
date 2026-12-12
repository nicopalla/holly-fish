# Holly Fish: pedidos dentro del muelle

App web para un solo local, pensada para publicarse gratis en **Vercel** con la base en **Turso** (SQLite en la nube, plan gratis).

| Pantalla | URL | Quién |
|---|---|---|
| Carta y pedido | `/` | Comprador, sin cuenta ni instalación |
| Seguimiento | `/pedido.html?id=…&t=…` | El comprador (link privado que recibe al pedir) |
| Cocina | `/cocina.html` | Usuario `cocina` (o `admin`) |
| Admin | `/admin.html` | Usuario `admin` |

## Flujo
1. El comprador arma el carrito, elige **Refugio Punta**, **Refugio T** o **Retiro en buffet**, y paga con **efectivo / transferencia** al recibir (o **Mercado Pago**, si está activado). Deja nombre y, si quiere, celular y aclaraciones.
2. Recibe un **número de pedido** (se reinicia cada día) y una página que se actualiza sola cada 10 segundos: Recibido → En preparación → Listo → Entregado. La carta muestra "Tus pedidos de hoy" en ese mismo celular.
3. **Cocina**: la pantalla consulta cada 5 segundos y suena con cada pedido nuevo. Además llega una notificación push al celular aunque esté bloqueado ("Activar avisos"). Mercado Pago llega **recién con el pago aprobado**. La cocina avanza el estado y marca "Cobrado".
4. **Admin**: productos con foto (se achica en el celular antes de subir), categoría y precio; cambio rápido de precio y visibilidad; abrir o cerrar el local; datos de transferencia; Mercado Pago (**desactivado por defecto**); ventas por día.

## Publicar en Vercel (gratis)
1. Importar este repositorio en Vercel (vercel.com/new). No hace falta configurar build.
2. En el proyecto: **Storage → Turso Cloud → Create** y conectarlo al proyecto. Eso agrega `TURSO_DATABASE_URL` y `TURSO_AUTH_TOKEN`.
3. En **Settings → Environment Variables** agregar `ADMIN_PASSWORD` y `COCINA_PASSWORD` (las claves de los usuarios `admin` y `cocina`; se crean solos en el primer ingreso).
4. **Redeploy**. Entrar a `/admin.html`, cargar la carta, alias de transferencia y abrir el local.

Opcionales: `MP_ACCESS_TOKEN` (o cargarlo en el admin), `BASE_URL` (si usás dominio propio), `VAPID_SUBJECT`, `SESSION_SECRET`.

## Correr en local
Node 20 o más nuevo. Sin variables de Turso usa un archivo en `data/`.
```bash
npm install
ADMIN_PASSWORD=xxx COCINA_PASSWORD=yyy npm start   # http://localhost:3000
npm run demo        # igual, con Mercado Pago simulado (activarlo en Admin > Local y pagos)
npm run user -- nico otra-clave admin   # crear o cambiar usuarios
```

## Notas técnicas
- Express 5 (Vercel lo detecta solo en `src/server.js`), `@libsql/client`, `web-push`, `multer`. Frontend HTML/JS sin compilar en `public/` (Vercel lo sirve desde su CDN).
- Fotos guardadas en la base (JPG de ~1000 px, unos 100 KB) y servidas con caché larga del CDN. Sin servicio de archivos aparte.
- Precios siempre desde la base, nunca del navegador. El pago de Mercado Pago se verifica contra su API (webhook y vuelta del checkout).
- Claves VAPID para push y clave de sesión se generan solas y quedan en la base.
- Push en iPhone: hay que "Agregar a inicio" la pantalla de cocina (iOS 16.4+). En Android anda directo en Chrome.
- Límites del plan gratis de Turso: 5 GB y 500 millones de lecturas por mes; de sobra para un local.
