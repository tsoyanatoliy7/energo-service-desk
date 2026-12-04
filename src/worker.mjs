// EnerGo Service Desk: Telegram-бот задач + веб-админка /desk/.
// Маршруты: POST /tg (webhook Telegram), GET /health (без побочных эффектов),
// POST /setup (регистрация webhook, только с ключом), /desk/ и /desk/api/* (админка).
import { ensureSchema } from './db.mjs';
import { handleUpdate, tg } from './bot.mjs';
import { handleAdminApi, authorized } from './admin.mjs';
import { scheduled } from './cron.mjs';
import ADMIN_HTML from './admin.html';

export const VERSION = 'v8.0-test';

export async function webhookSecret(env) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(env.BOT_TOKEN) + ':energo-service-desk'));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (p === '/health' || p === '/') {
        return new Response(`EnerGo Service Desk ${VERSION}\nБот: ${env.BOT_TOKEN ? 'токен задан' : 'нет BOT_TOKEN'}\nБаза: ${env.DB ? 'подключена' : 'нет DB'}\nИИ: ${env.AI ? 'подключён' : 'нет'}\n`, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      if (!env.DB) return new Response('Нет привязки DB', { status: 500 });
      await ensureSchema(env);
      if (p === '/tg' && req.method === 'POST') {
        if (!env.BOT_TOKEN) return new Response('no token', { status: 503 });
        if (req.headers.get('x-telegram-bot-api-secret-token') !== await webhookSecret(env)) return new Response('forbidden', { status: 403 });
        const upd = await req.json();
        try { await handleUpdate(env, upd); } catch (e) { console.error('update', upd?.update_id, e?.stack || e); }
        return new Response('ok');
      }
      if (p === '/setup' && req.method === 'POST') {
        if (!(await authorized(req, env))) return new Response('forbidden', { status: 403 });
        const r = await tg(env, 'setWebhook', { url: `${url.origin}/tg`, secret_token: await webhookSecret(env), allowed_updates: ['message', 'callback_query'], drop_pending_updates: false });
        await tg(env, 'setMyCommands', { commands: [{ command: 'tasks', description: 'Мои задачи' }, { command: 'help', description: 'Как пользоваться' }, { command: 'cancel', description: 'Сбросить черновик' }, { command: 'id', description: 'Мой Telegram ID' }] });
        return Response.json(r);
      }
      if (p === '/desk') return new Response(ADMIN_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' } });
      if (p.startsWith('/desk/api/')) return handleAdminApi(req, env, p);
      return new Response('not found', { status: 404 });
    } catch (e) {
      console.error(e?.stack || e);
      return new Response('error', { status: 500 });
    }
  },
  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    ctx.waitUntil(scheduled(event, env));
  },
};
