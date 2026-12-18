// EnerGo Service Desk: Telegram-бот задач + веб-админка /desk/.
// Маршруты: POST /tg (webhook Telegram), GET /health (без побочных эффектов),
// POST /setup (регистрация webhook, только с ключом), /desk/ и /desk/api/* (админка).
import { ensureSchema } from './db.mjs';
import { handleUpdate, tg, send, fmt } from './bot.mjs';
import { handleAdminApi, authorized } from './admin.mjs';
import { scheduled } from './cron.mjs';
import { runJobs } from './jobs.mjs';
import { startLogin, pollLogin, logout, siteLogin } from './tglogin.mjs';
import ADMIN_HTML from './admin.html';

export const VERSION = 'v10.21';
export { PayBridge } from './bridge-entry.mjs'; // бот оплат → Service Desk (Service Binding, 11.12)

export async function webhookSecret(env) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(env.BOT_TOKEN) + ':energo-service-desk'));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export const ALLOWED = ['message', 'callback_query', 'my_chat_member'];
const COMMANDS = [{ command: 'tasks', description: 'Мои задачи' }, { command: 'kb', description: 'База знаний: /kb возврат' }, { command: 'help', description: 'Как пользоваться' }, { command: 'cancel', description: 'Сбросить черновик' }, { command: 'id', description: 'Мой Telegram ID' }];
export async function registerWebhook(env, origin) {
  const r = await tg(env, 'setWebhook', { url: `${origin}/tg`, secret_token: await webhookSecret(env), allowed_updates: ALLOWED, drop_pending_updates: false });
  await tg(env, 'setMyCommands', { commands: COMMANDS });
  return r;
}
// Боевой воркер (задан PUBLIC_URL) сам регистрирует webhook, как только появился BOT_TOKEN.
// На тестовом PUBLIC_URL нет, поэтому два воркера с одним токеном не перебивают друг друга.
let hookChecked = false;
export async function ensureWebhook(env) {
  if (hookChecked || !env.PUBLIC_URL || !env.BOT_TOKEN) return;
  hookChecked = true;
  try {
    const origin = String(env.PUBLIC_URL).replace(/\/+$/, '');
    const info = await tg(env, 'getWebhookInfo', {});
    const have = info?.result?.allowed_updates || [];
    if (info?.result?.url !== `${origin}/tg` || ALLOWED.some(a => !have.includes(a))) await registerWebhook(env, origin);
  } catch (e) { hookChecked = false; console.error('webhook', e?.stack || e); }
}

export default {
  async fetch(req, env, ctx) {
    ctx?.waitUntil?.(ensureWebhook(env));
    if (env.DB) ctx?.waitUntil?.(runJobs(env, { send, fmt }).catch(e => console.error('jobs', e?.stack || e)));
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
        const r = await registerWebhook(env, url.origin);
        return Response.json(r);
      }
      if (p === '/desk/auth/start' && req.method === 'POST') {
        if (!env.BOT_USERNAME) return Response.json({ error: 'Вход через Telegram не настроен' }, { status: 503 });
        return Response.json(await startLogin(env), { headers: { 'cache-control': 'no-store' } });
      }
      if (p === '/desk/auth/poll' && req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        const r = await pollLogin(env, b.nonce, b.poll);
        return Response.json({ status: r.status }, { headers: { 'cache-control': 'no-store', ...(r.cookie ? { 'set-cookie': r.cookie } : {}) } });
      }
      if (p === '/desk/auth/site' && req.method === 'GET') {
        const r = await siteLogin(env, url.searchParams.get('p'));
        const to = r.status === 'ok' ? '/desk' : r.status === 'not_admin' ? '/desk?site=notadmin' : '/desk?site=bad';
        return new Response(null, { status: 303, headers: { location: to, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...(r.cookie ? { 'set-cookie': r.cookie } : {}) } });
      }
      if (p === '/desk/auth/logout' && req.method === 'POST') return Response.json({ ok: true }, { headers: { 'set-cookie': await logout(req, env) } });
      if (p === '/desk') return new Response(ADMIN_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' } });
      if (p.startsWith('/desk/api/')) return handleAdminApi(req, env, p);
      return new Response('not found', { status: 404 });
    } catch (e) {
      console.error(e?.stack || e);
      return new Response('error', { status: 500 });
    }
  },
  async scheduled(event, env, ctx) {
    hookChecked = false;
    await ensureWebhook(env);
    await ensureSchema(env);
    ctx.waitUntil(scheduled(event, env));
  },
};
