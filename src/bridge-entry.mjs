// Точка входа Service Binding «бот оплат → Service Desk» (11.12.2026). Логика и правила — в bridge.mjs.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { bridgeUser, bridgeNotify } from './bridge.mjs';

export class PayBridge extends WorkerEntrypoint {
  async ping() { return { ok: true, version: 'v10.5' }; }
  async user(tgId) { return bridgeUser(this.env, tgId); }
  async notify(msg) { return bridgeNotify(this.env, msg || {}); }
}
