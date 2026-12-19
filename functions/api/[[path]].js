// Cloudflare Pages Functions API for LoanInCA Admin System
// Handles: leads, visits, news, knowledge, analytics, federal reserve rates

import {
  buildDailyMarketRates,
  buildFederalReserveRates,
  parseFredCsvSeries
} from './rate-utils.mjs';
import { escapeHtml, validateLead } from './lead-utils.mjs';
import { loadGeoReportData } from './geo-utils.mjs';

// 管理接口鉴权：请求头 x-admin-key 必须等于 Pages secret ADMIN_KEY。
// 没设置 ADMIN_KEY（或太短）时一律拒绝——默认锁死，避免客户资料被公开读取。
function isAdmin(request, env) {
  const expected = env.ADMIN_KEY || '';
  const got = request.headers.get('x-admin-key') || '';
  if (expected.length < 16 || got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

const unauthorized = () => Response.json({ error: 'Unauthorized' }, { status: 401 });

// 访客可以调用的公开接口：只有提交询问和计算器统计（POST），以及读取利率
const PUBLIC_POST = new Set(['leads', 'analytics', 'visits']);
const PUBLIC_GET = new Set(['fed-rates', 'daily-rates']);

export async function onRequestPost({ request, env, waitUntil }) {
  const url = new URL(request.url);
  const path = url.pathname.split('/').filter(Boolean);

  if (!PUBLIC_POST.has(path[1]) && !isAdmin(request, env)) return unauthorized();

  try {
    const data = await request.json();

    // Fetch and update Federal Reserve rates
    if (path[1] === 'fed-rates' && path[2] === 'update') {
      const seriesById = await fetchFredMarketSeries();
      const rates = buildFederalReserveRates(seriesById);

      for (const rate of rates) {
        // Check if rate already exists
        const existing = await env.DB.prepare('SELECT * FROM federal_reserve_rates WHERE rate_type = ? ORDER BY last_updated DESC LIMIT 1').bind(rate.rate_type).first();

        // Only update if there's a change or no existing record
        if (!existing || existing.rate_value !== rate.rate_value || existing.change !== rate.change) {
          const id = 'fed-' + rate.rate_type + '-' + Date.now();
          await env.DB.prepare(`
            INSERT INTO federal_reserve_rates (id, rate_type, rate_value, previous_value, change, change_percent, last_updated, effective_date, source_url, notes)
            VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?)
          `).bind(id, rate.rate_type, rate.rate_value, rate.previous_value, rate.change, rate.change_percent, rate.effective_date, rate.source_url, rate.notes).run();

          // Also create news article if there's a significant change
          if (existing && Math.abs(rate.change) >= 0.25) {
            await createRateNews(env, rate);
          }
        }
      }

      await syncDailyRates(env, seriesById);

      return Response.json({ success: true, updated: rates.length });
    }

    if (path[1] === 'leads') {
      const validation = validateLead(data);
      if (!validation.ok) {
        return Response.json({ success: false, error: validation.error }, { status: 400 });
      }
      // 疑似推销不再悄悄丢掉：照存 D1（internal_note 写原因）、照发 Telegram（开头标出来），只是不发自动回复。
      // 访客看到的结果和真客户一样。
      const suspectedSpam = validation.spam;
      const spamNote = suspectedSpam ? '疑似推销：' + validation.spamReasons.join('；') : '';
      Object.assign(data, validation.lead);

      const id = 'lead-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9);
      await env.DB.prepare(`
        INSERT INTO leads (id, name, phone, email, inquiry_type, loan_amount, note, internal_note, source_url, utm_source, utm_medium, utm_campaign, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', datetime('now'))
      `).bind(
        id,
        data.name || '',
        data.phone || '',
        data.email || '',
        data.inquiry_type || '',
        data.loan_amount || '',
        data.note || '',
        spamNote || null,
        data.source_url || '',
        data.utm_source || '',
        data.utm_medium || '',
        data.utm_campaign || ''
      ).run();

      // Send Telegram notification to admin
      const leadData = {
        name: data.name || '未提供',
        phone: data.phone || '未提供',
        email: data.email || '未提供',
        inquiry_type: data.inquiry_type || '未指定',
        loan_amount: data.loan_amount || '未提供',
        note: data.note || '无'
      };

      const spamHeader = suspectedSpam
        ? `🚫 疑似推销（${validation.spamReasons.join('；')}）\n已存档，没发自动回复邮件。如果其实是真客户，请直接联系。\n\n`
        : '';
      const telegramMsg = spamHeader + `🎉 新客户咨询

姓名：${leadData.name}
电话：${leadData.phone}
邮箱：${leadData.email}
咨询类型：${leadData.inquiry_type}
贷款金额：${leadData.loan_amount}
备注：${leadData.note}

提交时间：${new Date().toLocaleString('zh-CN')}
来源：${data.source_url || '未知'}`;

      // Send to Telegram Bot using waitUntil to ensure it completes
      const sendTelegram = async () => {
        try {
          if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
            const tgRes = await fetch(
              `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  chat_id: env.TELEGRAM_CHAT_ID,
                  text: telegramMsg
                })
              }
            );
            const tgData = await tgRes.json();
            if (tgRes.ok) {
              console.log('Telegram notification sent:', tgData.result?.message_id);
            } else {
              console.error('Telegram API error:', tgData);
            }
          } else {
            console.log('Telegram not configured. Has token:', !!env.TELEGRAM_BOT_TOKEN, 'Has chat ID:', !!env.TELEGRAM_CHAT_ID);
          }
        } catch (tgErr) {
          console.error('Telegram send failed:', tgErr.message);
        }
      };

      // Use waitUntil to ensure Telegram notification is sent even after response
      if (waitUntil) {
        waitUntil(sendTelegram());
      } else {
        await sendTelegram();
      }

      // Send auto-reply email if client provided an email address
      if (!suspectedSpam && data.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email) && env.RESEND_API_KEY) {
        const sendAutoReply = async () => {
          const inquiryType = escapeHtml(leadData.inquiry_type || '房贷咨询')
          const loanAmount = leadData.loan_amount ? `<br>贷款金额：${escapeHtml(leadData.loan_amount)}` : ''
          const noteRow = leadData.note && leadData.note !== '无' ? `<br>备注：${escapeHtml(leadData.note)}` : ''
          const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8"/>
</head>
<body style="margin:0;padding:0;background:#f7f4f0;font-family:'Helvetica Neue',Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f7f4f0;padding:32px 0;">
  <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff;border-radius:4px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.06);">
      <tr>
        <td style="background:#0d1117;padding:28px 40px;text-align:center;">
          <p style="margin:0;color:#c8a96e;font-size:13px;letter-spacing:.3em;text-transform:uppercase;font-weight:500;">LoanInCA</p>
          <p style="margin:4px 0 0;color:#888;font-size:11px;letter-spacing:.15em;">David Dai · NMLS# 2454756</p>
        </td>
      </tr>
      <tr>
        <td style="padding:40px;">
          <p style="margin:0 0 4px;color:#999;font-size:12px;letter-spacing:.2em;text-transform:uppercase;">咨询确认</p>
          <h1 style="margin:0 0 24px;font-size:22px;font-weight:400;color:#0d1117;">已收到您的房贷咨询</h1>
          <p style="margin:0 0 16px;color:#444;font-size:15px;line-height:1.8;">${escapeHtml(leadData.name)} 您好，</p>
          <p style="margin:0 0 16px;color:#666;font-size:14px;line-height:1.8;">
            我已收到您关于 <strong>${inquiryType}</strong> 的咨询请求，将在 1 个工作日内与您联系。
          </p>
          <table cellpadding="0" cellspacing="0" style="width:100%;background:#faf8f5;border:1px solid #ede8e0;border-radius:3px;margin-bottom:24px;">
            <tr><td style="padding:12px 20px;border-bottom:1px solid #ede8e0;">
              <span style="color:#999;font-size:12px;letter-spacing:.1em;text-transform:uppercase;margin-right:12px;">咨询类型</span>
              <span style="color:#333;font-size:14px;">${inquiryType}</span>
            </td></tr>
            ${leadData.loan_amount ? `<tr><td style="padding:12px 20px;border-bottom:1px solid #ede8e0;">
              <span style="color:#999;font-size:12px;letter-spacing:.1em;text-transform:uppercase;margin-right:12px;">贷款金额</span>
              <span style="color:#333;font-size:14px;">${leadData.loan_amount}</span>
            </td></tr>` : ''}
            <tr><td style="padding:12px 20px;">
              <span style="color:#999;font-size:12px;letter-spacing:.1em;text-transform:uppercase;margin-right:12px;">联系电话</span>
              <span style="color:#333;font-size:14px;">${leadData.phone}</span>
            </td></tr>
          </table>
          <p style="margin:0 0 16px;color:#666;font-size:14px;line-height:1.8;">
            如需更快响应，欢迎直接微信或电话联系 David：
            <strong style="color:#0d1117;">NMLS# 2454756</strong>
          </p>
          <p style="margin:24px 0 0;text-align:center;">
            <a href="https://www.loaninca.com/#contact" style="display:inline-block;background:#0d1117;color:#fff;text-decoration:none;font-size:12px;letter-spacing:.2em;padding:12px 32px;text-transform:uppercase;">访问 LoanInCA</a>
          </p>
        </td>
      </tr>
      <tr>
        <td style="background:#faf8f5;padding:20px 40px;text-align:center;border-top:1px solid #ede8e0;">
          <p style="margin:0;color:#999;font-size:11px;line-height:1.6;">
            此邮件由 <a href="https://www.loaninca.com" style="color:#c8a96e;text-decoration:none;">loaninca.com</a> 自动发送。
            David Dai · NMLS# 2454756 · Universal Elite Realty
          </p>
        </td>
      </tr>
    </table>
  </td></tr>
</table>
</body>
</html>`

          // 发不出去时不能悄悄失败：记日志，并在 Telegram 上提醒 David（只带状态码和 Resend 给的原因，不带客户信息）
          let failure = ''
          try {
            const mailRes = await fetch('https://api.resend.com/emails', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${env.RESEND_API_KEY}`,
                'Content-Type': 'application/json; charset=utf-8',
              },
              body: JSON.stringify({
                from: env.RESEND_FROM || 'onboarding@resend.dev',
                to: data.email,
                subject: `已收到您的房贷咨询 | LoanInCA`,
                html,
              }),
            })
            if (!mailRes.ok) {
              const detail = (await mailRes.text().catch(() => '')).slice(0, 300)
              failure = `HTTP ${mailRes.status} ${detail}`
            }
          } catch (error) {
            failure = `请求出错：${error.message}`
          }
          if (failure) {
            console.error('Auto-reply email failed:', failure)
            if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
              await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  chat_id: env.TELEGRAM_CHAT_ID,
                  text: `⚠️ LoanInCA 给客户的自动回复邮件没发出去（咨询本身已收到，见上一条）
原因：${failure}`,
                }),
              }).catch(() => {})
            }
          }
        }
        if (waitUntil) {
          waitUntil(sendAutoReply())
        } else {
          await sendAutoReply()
        }
      }

      return Response.json({ success: true, id });
    }

    if (path[1] === 'visits') {
      const id = 'visit-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9);
      await env.DB.prepare(`
        INSERT INTO visits (id, page, referrer, user_agent, utm_source, utm_medium, utm_campaign, ip_hash, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).bind(
        id,
        data.page,
        data.referrer || '',
        data.userAgent || '',
        data.utm_source || '',
        data.utm_medium || '',
        data.utm_campaign || '',
        data.ipHash || ''
      ).run();
      return Response.json({ success: true });
    }

    if (path[1] === 'analytics') {
      const id = 'analytics-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9);
      await env.DB.prepare(`
        INSERT INTO calculator_analytics (id, calculator_type, input_data, result_data, session_id, utm_source, utm_medium, utm_campaign, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).bind(
        id,
        data.calculator_type,
        JSON.stringify(data.input_data || {}),
        JSON.stringify(data.result_data || {}),
        data.session_id || '',
        data.utm_source || '',
        data.utm_medium || '',
        data.utm_campaign || ''
      ).run();
      return Response.json({ success: true });
    }

    return Response.json({ error: 'Unknown endpoint' }, { status: 404 });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const path = url.pathname.split('/').filter(Boolean);

  if (!PUBLIC_GET.has(path[1]) && !isAdmin(request, env)) return unauthorized();

  try {
    // 利率接口改读 assets/market-rates.json：GitHub Actions 每周从 FRED 公开数据刷新。
    // 原来读 D1 里手填的报价，2026-04 之后再没人更新，接口一直返回旧数字。
    if (path[1] === 'fed-rates' || path[1] === 'daily-rates') {
      const res = await env.ASSETS.fetch(new URL('/assets/market-rates.json', request.url));
      if (!res.ok) return Response.json({ success: false, error: 'Rates unavailable' }, { status: 503 });
      const market = await res.json();
      const headers = { 'cache-control': 'public, max-age=3600' };
      if (path[1] === 'fed-rates') return Response.json(market.fed_rates, { headers });
      return Response.json({ ...market.daily_rates, generated_at: market.generated_at, source: market.source }, { headers });
    }

    // Test endpoint for Telegram
    if (path[1] === 'test-telegram') {
      const hasToken = !!env.TELEGRAM_BOT_TOKEN;
      const hasChatId = !!env.TELEGRAM_CHAT_ID;

      // Try to send test message
      let testResult = 'not attempted';
      if (hasToken && hasChatId) {
        try {
          const tgRes = await fetch(
            `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: env.TELEGRAM_CHAT_ID,
                text: '✅ LoanInCA Telegram 测试消息 - ' + new Date().toLocaleString('zh-CN')
              })
            }
          );
          const tgData = await tgRes.json();
          testResult = tgRes.ok ? 'sent (message_id: ' + (tgData.result?.message_id || 'unknown') + ')' : 'error: ' + JSON.stringify(tgData);
        } catch (e) {
          testResult = 'exception: ' + e.message;
        }
      }

      return Response.json({
        success: true,
        hasToken,
        hasChatId,
        testResult
      });
    }

    // Debug endpoint for Telegram config
    if (path[1] === 'debug') {
      return Response.json({
        hasTelegramToken: !!env.TELEGRAM_BOT_TOKEN,
        hasChatId: !!env.TELEGRAM_CHAT_ID,
      });
    }

    // 每周 GEO 报表用的只读数据（需要管理密钥）：AI 爬虫抓取、AI 来源访问、咨询来源页。不含客户姓名和联系方式。
    if (path[1] === 'geo-report') {
      return Response.json(await loadGeoReportData(env.DB, url.searchParams.get('days') || 14));
    }

    if (path[1] === 'leads') {
      const { results } = await env.DB.prepare('SELECT * FROM leads ORDER BY created_at DESC').all();
      return Response.json(results);
    }

    if (path[1] === 'visits') {
      const { results } = await env.DB.prepare('SELECT * FROM visits ORDER BY created_at DESC LIMIT 1000').all();
      return Response.json(results);
    }

    if (path[1] === 'news') {
      const { results } = await env.DB.prepare('SELECT * FROM news ORDER BY published_at DESC').all();
      return Response.json(results);
    }

    if (path[1] === 'knowledge') {
      const { results } = await env.DB.prepare('SELECT * FROM loan_knowledge ORDER BY created_at DESC').all();
      return Response.json(results);
    }

    if (path[1] === 'analytics') {
      const { results } = await env.DB.prepare(`
        SELECT calculator_type, COUNT(*) as usage_count, DATE(created_at) as date
        FROM calculator_analytics
        GROUP BY calculator_type, DATE(created_at)
        ORDER BY date DESC LIMIT 30
      `).all();
      return Response.json(results);
    }

    return Response.json({ error: 'Unknown endpoint' }, { status: 404 });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}

export async function onRequestPut({ request, env }) {
  const url = new URL(request.url);
  const path = url.pathname.split('/').filter(Boolean);

  if (!isAdmin(request, env)) return unauthorized();
  const id = path[2];

  try {
    const data = await request.json();

    if (path[1] === 'leads' && id) {
      await env.DB.prepare(`
        UPDATE leads SET status = ?, internal_note = ?, updated_at = datetime('now') WHERE id = ?
      `).bind(data.status, data.internal_note, id).run();
      return Response.json({ success: true });
    }

    if (path[1] === 'news' && id) {
      await env.DB.prepare(`
        UPDATE news SET title = ?, title_en = ?, content = ?, content_en = ?, category = ?, is_published = ?, updated_at = datetime('now') WHERE id = ?
      `).bind(data.title, data.title_en, data.content, data.content_en, data.category, data.is_published ? 1 : 0, id).run();
      return Response.json({ success: true });
    }

    if (path[1] === 'knowledge' && id) {
      await env.DB.prepare(`
        UPDATE loan_knowledge SET title = ?, title_en = ?, content = ?, content_en = ?, category = ?, tags = ?, is_published = ?, updated_at = datetime('now') WHERE id = ?
      `).bind(data.title, data.title_en, data.content, data.content_en, data.category, data.tags, data.is_published ? 1 : 0, id).run();
      return Response.json({ success: true });
    }

    return Response.json({ error: 'Unknown endpoint' }, { status: 404 });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}

export async function onRequestDelete({ request, env }) {
  const url = new URL(request.url);
  const path = url.pathname.split('/').filter(Boolean);

  if (!isAdmin(request, env)) return unauthorized();
  const id = path[2];

  try {
    if (path[1] === 'news' && id) {
      await env.DB.prepare('DELETE FROM news WHERE id = ?').bind(id).run();
      return Response.json({ success: true });
    }

    if (path[1] === 'knowledge' && id) {
      await env.DB.prepare('DELETE FROM loan_knowledge WHERE id = ?').bind(id).run();
      return Response.json({ success: true });
    }

    return Response.json({ error: 'Unknown endpoint' }, { status: 404 });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}

async function fetchFredMarketSeries() {
  const seriesIds = ['FEDFUNDS', 'MORTGAGE30US', 'MORTGAGE15US', 'DGS10'];
  const entries = await Promise.all(seriesIds.map(async (seriesId) => {
    const response = await fetch(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${seriesId}`);

    if (!response.ok) {
      throw new Error(`Failed to fetch ${seriesId} from FRED: ${response.status}`);
    }

    const csvText = await response.text();
    return [seriesId, parseFredCsvSeries(csvText)];
  }));

  return Object.fromEntries(entries);
}

async function syncDailyRates(env, seriesById) {
  const dailyRates = buildDailyMarketRates(seriesById);

  await env.DB.prepare('DELETE FROM daily_rates').run();

  for (const rate of dailyRates) {
    await env.DB.prepare(`
      INSERT OR REPLACE INTO daily_rates (
        id, rate_name, rate_name_cn, rate_value, apr, category, display_order, effective_date, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    `).bind(
      rate.id,
      rate.rate_name,
      rate.rate_name_cn,
      rate.rate_value,
      rate.apr,
      rate.category,
      rate.display_order,
      rate.effective_date
    ).run();
  }
}

// Helper function to create news article when rates change significantly
async function createRateNews(env, rate) {
  const today = new Date();
  const direction = rate.change > 0 ? '上涨' : '下降';
  const newsId = 'news-fed-' + Date.now();

  let title = '';
  let content = '';

  if (rate.rate_type === 'fed_funds_rate') {
    title = `美联储利率${direction}${Math.abs(rate.change)}个基点 - ${today.toLocaleDateString('zh-CN')}`;
    content = `联邦基金利率${direction}${Math.abs(rate.change)}个基点，从${rate.previous_value}%调整至${rate.rate_value}%。这是自${today.getFullYear()}年以来的重要调整，将对房贷利率和整体经济产生重要影响。`;
  } else if (rate.rate_type === 'mortgage_30yr_fixed') {
    title = `30 年期房贷利率${direction}${Math.abs(rate.change)}个基点 - ${today.toLocaleDateString('zh-CN')}`;
    content = `30 年期固定房贷利率${direction}${Math.abs(rate.change)}个基点，从${rate.previous_value}%调整至${rate.rate_value}%。对于$500,000 贷款，月供将${rate.change > 0 ? '增加' : '减少'}约$${Math.abs(Math.round(rate.change * 5000 / 12))}。`;
  }

  if (title) {
    await env.DB.prepare(`
      INSERT INTO news (id, title, title_en, content, content_en, category, is_published, published_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'news', 1, datetime('now'), datetime('now'), datetime('now'))
    `).bind(
      newsId,
      title,
      `Fed Rate ${direction} by ${Math.abs(rate.change)}bps - ${today.toLocaleDateString('en-US')}`,
      content,
      content
    ).run();
  }
}
