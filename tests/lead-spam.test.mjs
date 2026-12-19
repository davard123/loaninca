// 咨询挡推销：全部离线。fetch、D1 都是假的，不会碰 Telegram / Resend / 线上数据库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost } from '../functions/api/[[path]].js';
import { assessSpam, leadFreeText } from '../functions/api/lead-utils.mjs';

function harness() {
  const fetchCalls = [];
  const inserts = [];
  const waits = [];
  globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }), text: async () => '' };
  };
  const env = {
    TELEGRAM_BOT_TOKEN: 'fake-bot', TELEGRAM_CHAT_ID: '1', RESEND_API_KEY: 'fake-resend',
    DB: { prepare(sql) { return { bind(...args) { return { run: async () => { inserts.push({ sql, args }); return {}; } }; } }; } },
  };
  async function post(body) {
    const request = new Request('https://www.loaninca.com/api/leads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const res = await onRequestPost({ request, env, waitUntil: p => waits.push(p) });
    await Promise.all(waits);
    return { status: res.status, json: await res.json() };
  }
  return { post, fetchCalls, inserts };
}

const summary = 'LoanInCA 初步方向\n目标：买自住房\n收入：W2\n身份文件：H1B\n信用范围：720–759\n房产：自住房\n建议了解：Conventional 或其他购房路径\n首选方式：Email';

test('真客户中文咨询：200 成功，存 D1 不带标记，Telegram 原样，自动回复照发', async () => {
  const h = harness();
  const r = await h.post({ website: '', name: '测试客户', email: 'client@example.invalid', inquiry_type: 'loan_finder', note: summary + '\n补充：明年想在尔湾买房，首付 30%', elapsed_ms: '120000' });
  assert.equal(r.status, 200); assert.equal(r.json.success, true);
  assert.equal(h.inserts.length, 1);
  assert.equal(h.inserts[0].args[7], null, 'internal_note 为空');
  const tg = h.fetchCalls.find(c => c.url.includes('api.telegram.org'));
  assert.ok(tg.body.text.startsWith('🎉 新客户咨询'));
  assert.ok(h.fetchCalls.some(c => c.url.includes('api.resend.com')));
});

test('英文 SEO 推销带链接：照存（internal_note 写原因）、照发 Telegram（标疑似推销），不发自动回复，访客仍看到成功', async () => {
  const h = harness();
  const r = await h.post({ website: '', name: 'Mark Lee', email: 'mark@seo-agency.example.com', inquiry_type: 'loan_finder', note: summary + '\n补充：Our SEO team can build quality backlinks for your site, see https://seo-agency.example.com', elapsed_ms: '50000' });
  assert.equal(r.status, 200); assert.equal(r.json.success, true);
  assert.equal(h.inserts.length, 1);
  assert.match(h.inserts[0].args[7], /^疑似推销：/);
  const tg = h.fetchCalls.find(c => c.url.includes('api.telegram.org'));
  assert.ok(tg.body.text.startsWith('🚫 疑似推销'));
  assert.ok(!h.fetchCalls.some(c => c.url.includes('api.resend.com')));
});

test('隐藏栏被填：不再悄悄丢掉，照存照通知（带标记），不发自动回复', async () => {
  const h = harness();
  const r = await h.post({ website: 'http://bot.example', name: 'Bot', email: 'bot@example.invalid', note: 'hello', elapsed_ms: '900' });
  assert.equal(r.status, 200); assert.equal(r.json.success, true);
  assert.equal(h.inserts.length, 1);
  assert.match(h.inserts[0].args[7], /隐藏栏被填写/);
  assert.match(h.inserts[0].args[7], /提交过快/);
  assert.ok(h.fetchCalls.find(c => c.url.includes('api.telegram.org')).body.text.startsWith('🚫 疑似推销'));
  assert.ok(!h.fetchCalls.some(c => c.url.includes('api.resend.com')));
});

test('只检查访客自己写的补充，不检查问卷摘要', () => {
  assert.equal(leadFreeText('LoanInCA 初步方向 目标：买投资房 建议了解：DSCR 首选方式：Phone'), '');
  assert.equal(leadFreeText('LoanInCA 初步方向 目标：买投资房 首选方式：Phone 补充：see https://x.example.com'), 'see https://x.example.com');
  assert.equal(leadFreeText('plain note'), 'plain note');
});

test('规则本身：拿不准的不标记', () => {
  for (const message of ['想了解 school ranking 好的学区附近的房子', 'Refinance my rental, rate quote please. Zillow: https://www.zillow.com/homedetails/abc', '', 'Seo-yeon, H1B, first home'])
    assert.equal(assessSpam({ message }).flagged, false, message);
  for (const message of ['We offer digital marketing and lead generation for mortgage brokers', '我们提供代运营和精准客户引流'])
    assert.equal(assessSpam({ message }).flagged, true, message);
});
