---
name: deploy-railway
description: Steps to deploy LLM Observatory (API + Web) to Railway, including the API_INTERNAL_URL gotcha. Use when the user asks to deploy, set up Railway, or configure Railway networking for this project.
---

## Deploy to Railway

1. Fork repo → push to GitHub
2. New Railway project → Add PostgreSQL plugin (auto-injects `DATABASE_URL`)
3. Two services:
   - **API** → Root: `packages/api`
   - **Web** → Root: `packages/web`, set `API_INTERNAL_URL=http://<service-name>.railway.internal:3001`
4. Enable Private Networking on API service

> **Nota sobre `API_INTERNAL_URL`:** Railway genera el hostname interno a partir del nombre del servicio en el dashboard (ej. `llm-observatory.railway.internal`). El valor por defecto `api.railway.internal` solo funciona si el servicio se llama exactamente `api`. Verifica el nombre real en Railway → servicio API → Settings → Networking.


## Servicio Cron (obligatorio — LLM-CRON)

El API duerme en Railway, así que los trabajos programados corren en un tercer servicio que arranca cada hora, ejecuta `jobs/scheduled.js` y termina.

1. **+ Create → GitHub Repo** → este repo. Renombrar a `LLM-CRON`.
2. Settings → Source: **Root Directory** `/packages/api`, branch `main`.
3. Settings → Deploy: **Custom Start Command** `node scripts/run-scheduled.js`, **Cron Schedule** `50 * * * *`, Healthcheck vacío, **Restart Policy: Never**.
4. Variables (Raw Editor, por referencia):
   ```
   DATABASE_URL=${{LLM-API.DATABASE_URL}}
   ENCRYPTION_KEY=${{LLM-API.ENCRYPTION_KEY}}
   JWT_SECRET=${{LLM-API.JWT_SECRET}}
   RESEND_API_KEY=${{LLM-API.RESEND_API_KEY}}
   EMAIL_FROM=${{LLM-API.EMAIL_FROM}}
   APP_URL=${{LLM-API.APP_URL}}
   NODE_ENV=production
   ```
5. En **LLM-API**: `SCHEDULER_IN_PROCESS=false` (evita doble ejecución cuando está despierto).
6. Verificar: `railway logs --service LLM-CRON` → `[run-scheduled] revoked-tokens-cleanup:ok alert-check:ok key-watch:ok`.

⚠️ Si `SCHEDULER_IN_PROCESS=false` está puesto y LLM-CRON no existe, **no corre nada** (ni sync, ni key watch, ni alertas, ni retención).
