import test from 'node:test';
import assert from 'node:assert/strict';
import { authorized } from '../src/admin.mjs';

const TEAM = 'energo.cloudflareaccess.com', AUD = 'aud-test';
const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1' };
const fetchFn = async () => ({ json: async () => ({ keys: [jwk] }) });
async function jwt(payload, key = privateKey) {
  const hp = enc({ alg: 'RS256', kid: 'k1' }) + '.' + enc(payload);
  const sig = Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(hp))).toString('base64url');
  return hp + '.' + sig;
}
const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ADMIN_EMAILS: 'boss@energo.uz', DESK_KEY: 'k'.repeat(40) };
const req = h => new Request('https://x/desk/api/state', { headers: h });
const good = { email: 'boss@energo.uz', aud: [AUD], iss: `https://${TEAM}`, exp: Math.floor(Date.now() / 1000) + 600 };

test('Access: подделанный заголовок почты без подписи не пускает', async () => {
  assert.equal(await authorized(req({ 'cf-access-authenticated-user-email': 'boss@energo.uz' }), env, fetchFn), null);
});
test('Access: верная подпись и почта из списка пускают', async () => {
  assert.deepEqual(await authorized(req({ 'cf-access-jwt-assertion': await jwt(good) }), env, fetchFn), { by: 'boss@energo.uz' });
});
test('Access: чужая почта, чужой aud, просроченный токен, чужой ключ — отказ', async () => {
  assert.equal(await authorized(req({ 'cf-access-jwt-assertion': await jwt({ ...good, email: 'x@y.z' }) }), env, fetchFn), null);
  assert.equal(await authorized(req({ 'cf-access-jwt-assertion': await jwt({ ...good, aud: ['other'] }) }), env, fetchFn), null);
  assert.equal(await authorized(req({ 'cf-access-jwt-assertion': await jwt({ ...good, exp: 1 }) }), env, fetchFn), null);
  const other = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign'])).privateKey;
  assert.equal(await authorized(req({ 'cf-access-jwt-assertion': await jwt(good, other) }), env, fetchFn), null);
});
test('Ключ DESK_KEY по-прежнему работает', async () => {
  assert.deepEqual(await authorized(req({ 'x-desk-key': 'k'.repeat(40) }), env, fetchFn), { by: 'key' });
});
