import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { handleUpdate } from '../src/bot.mjs';
import { authorized } from '../src/admin.mjs';
import { startLogin, pollLogin } from '../src/tglogin.mjs';

const ADMIN = { id: 1, name: 'Анатолий' }, STRANGER = { id: 9, name: 'Чужой' };
async function setup() { resetSchemaFlag(); const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot'; await ensureSchema(env); await handleUpdate(env, msg(ADMIN, '/start')); return { env, sent }; }
const cookieReq = c => new Request('https://x/desk/api/state', { headers: { cookie: c.split(';')[0] } });

test('Вход через Telegram: админ подтверждает в боте, вкладка получает сессию', async () => {
  const { env, sent } = await setup();
  const s = await startLogin(env);
  assert.match(s.link, /^https:\/\/t\.me\/EnerGosdbot\?start=login_[0-9a-f]{32}$/);
  assert.equal((await pollLogin(env, s.nonce, s.poll)).status, 'wait');
  await handleUpdate(env, msg(ADMIN, `/start login_${s.nonce}`));
  assert.match(sent.at(-1).text, /подтверждён/);
  const r = await pollLogin(env, s.nonce, s.poll);
  assert.equal(r.status, 'ok');
  assert.match(r.cookie, /HttpOnly; Secure; SameSite=Strict/);
  assert.deepEqual(await authorized(cookieReq(r.cookie), env), { by: 'tg:1', tg_id: 1 });
  assert.equal((await pollLogin(env, s.nonce, s.poll)).status, 'expired', 'второй раз сессию не выдаёт');
});
test('Вход через Telegram: чужой секрет опроса, не админ, поддельная cookie — отказ', async () => {
  const { env } = await setup();
  const s = await startLogin(env);
  await handleUpdate(env, msg(ADMIN, `/start login_${s.nonce}`));
  assert.equal((await pollLogin(env, s.nonce, 'x'.repeat(48))).status, 'expired');
  const s2 = await startLogin(env);
  await handleUpdate(env, msg(STRANGER, `/start login_${s2.nonce}`));
  assert.equal((await pollLogin(env, s2.nonce, s2.poll)).status, 'wait');
  assert.equal(await authorized(cookieReq('sd_session=' + 'a'.repeat(64)), env), null);
});
test('Сессия перестаёт работать, если человека лишили роли admin', async () => {
  const { env } = await setup();
  const s = await startLogin(env);
  await handleUpdate(env, msg(ADMIN, `/start login_${s.nonce}`));
  const r = await pollLogin(env, s.nonce, s.poll);
  await env.DB.prepare("UPDATE users SET role='member' WHERE tg_id=1").run();
  assert.equal(await authorized(cookieReq(r.cookie), env), null);
});
test('Заголовки Cloudflare Access больше не дают доступа', async () => {
  const { env } = await setup();
  env.ADMIN_EMAILS = 'boss@energo.uz';
  const req = new Request('https://x/desk/api/state', { headers: { 'cf-access-authenticated-user-email': 'boss@energo.uz', 'cf-access-jwt-assertion': 'a.b.c' } });
  assert.equal(await authorized(req, env), null);
});
