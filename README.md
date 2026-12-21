# Yepzhi Sell (`yepzhi.com/sell`)

Motor de prospección B2B/EdTech inspirado 100 % en [Sellbird](https://github.com/ethanplusai/sellbird), adaptado a tu stack ($0 en Cloudflare Workers + D1 + tu IA local `yzai` 35B MoE) para vender **JóvenesSTEM** (`jovenesstem.com`) y **stemOS** (`stemos.org`).

## Regla de oro
**Nada se envía sin tu OK.** Todo correo redactado por la IA entra a la cola **Por aprobar** con el motivo exacto por el cual se eligió el prospecto y el estado de verificación del correo. Solo tú puedes aprobarlo desde `https://yepzhi.com/sell`.

## Arquitectura
1. **Panel web 24/7 en `https://yepzhi.com/sell`** (`worker/index.js` + `public/` + Cloudflare D1 `sell-db`):
   - 6 destinos tipo Sellbird: **Hoy**, **Outbound** (Aprobaciones, Respuestas, Campañas + Discover $0 con OpenStreetMap), **Inbound**, **Personas**, **Calendario** y **Métricas**.
   - Profiler web gratuito ($0, hasta 3 peticiones HTTP por sitio sin gastar IA).
   - Redactor IA con cascada automática: `yzai` local (35B MoE, $0) → Gemini Flash opcional → Plantilla personalizada si la Mini PC está apagada.
2. **Motor autónomo local cada 15 minutos** (`engine/sellbird_engine.py`):
   - Corre en tu Mac o Mini PC con Python 3.11+ (solo librería estándar).
   - Latido determinista cada 15 min: `handle_replies > send_approved > write_campaigns > profile > idle`.
   - Respeta kill-switch remoto, horario de oficina, límite diario de envíos y opt-outs inmediatos.

## Despliegue rápido en Cloudflare
```bash
npm install
npx wrangler d1 create sell-db
# Copia el database_id en wrangler.toml
npx wrangler d1 migrations apply sell-db --remote
npx wrangler secret put ADMIN_PIN
npx wrangler secret put ENGINE_TOKEN
npx wrangler deploy
```

## Ejecutar el ciclo local cada 15 minutos
```bash
cp .env.example .env
# Configura SELL_ENGINE_TOKEN y opcionalmente SMTP_USER / SMTP_PASS (App Password de Gmail)
python3 engine/sellbird_engine.py          # Loop cada 15 min
python3 engine/sellbird_engine.py --once   # Un solo ciclo de prueba
```
