/**
 * R!Concert V2 — Day 1 雙 Key 與模型聯網配額診斷腳本 (v1.1)
 * 目的：精準測出兩條 AQ Key 在不同模型掛載 google_search 的實際可用性與剩餘額度，並印出完整錯誤明細
 */

const PRIMARY_KEY = (process.env.GEMINI_PRIMARY_KEY || '').trim();
const BACKUP_KEY = (process.env.GEMINI_BACKUP_KEY || '').trim();

const TEST_PROMPT = `請使用 Google Search 查詢「Charlie Puth 香港演唱會 2027」最新官方資料，並只回傳純 JSON（不要 Markdown）：
{
  "artist": "Charlie Puth",
  "venue": "最新場館名稱",
  "dates": "具體演出日期",
  "prices": "所有票價等級",
  "ticket_platform": "官方售票網名稱",
  "official_url": "官方售票或主辦專頁網址"
}`;

async function resolveRedirectUrl(startUrl, maxHops = 5) {
  let currentUrl = startUrl;
  let hops = 0;
  let lastStatus = null;

  while (hops < maxHops) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml'
        }
      });
      clearTimeout(timer);
      lastStatus = res.status;

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) break;
        currentUrl = new URL(loc, currentUrl).toString();
        hops++;
      } else {
        break;
      }
    } catch (err) {
      clearTimeout(timer);
      return { finalUrl: currentUrl, hops, lastStatus: `ERR:${err.name}` };
    }
  }
  return { finalUrl: currentUrl, hops, lastStatus };
}

async function callGemini(apiKey, model, promptText, enableSearch) {
  const encodedKey = encodeURIComponent(apiKey);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodedKey}`;

  const body = {
    contents: [{ parts: [{ text: promptText }] }],
    generationConfig: { temperature: 0.1 }
  };
  if (enableSearch) {
    body.tools = [{ google_search: {} }];
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  const rawText = await res.text();
  if (!res.ok) {
    return { ok: false, status: res.status, error: rawText };
  }

  const json = JSON.parse(rawText);
  const cand = json.candidates?.[0] || {};
  const text = (cand.content?.parts || []).map(p => p.text || '').join('\n').trim();
  const chunks = cand.groundingMetadata?.groundingChunks || [];
  const rawGroundingUrls = chunks
    .map(ch => ({ title: ch.web?.title || '', uri: ch.web?.uri || '' }))
    .filter(x => x.uri);

  return { ok: true, status: res.status, text, rawGroundingUrls };
}

function summarizeError(rawErr) {
  try {
    const obj = JSON.parse(rawErr);
    const msg = obj.error?.message || '';
    const details = obj.error?.details || [];
    const quotaLines = [];
    for (const d of details) {
      if (d.violations) {
        for (const v of d.violations) {
          quotaLines.push(`metric=${v.quotaMetric} | limit=${v.quotaValue || 'N/A'} | model=${v.quotaDimensions?.model || 'N/A'}`);
        }
      }
      if (d.retryDelay) {
        quotaLines.push(`retryDelay=${d.retryDelay}`);
      }
    }
    return `${msg}${quotaLines.length ? '\n     明細: ' + quotaLines.join(' ; ') : ''}`;
  } catch {
    return rawErr.slice(0, 600);
  }
}

async function main() {
  console.log('======================================================');
  console.log('🔍 R!Concert V2 — 雙 Key × 模型聯網配額診斷 (v1.1)');
  console.log('======================================================\n');

  const keys = [
    { label: '主力 Key #2 (GEMINI_PRIMARY_KEY)', key: PRIMARY_KEY },
    { label: '後備 Key #1 (GEMINI_BACKUP_KEY)', key: BACKUP_KEY }
  ];

  // 實測組合：先測輕量模型掛 google_search，再測標準 flash 掛 google_search，最後測無聯網確認是否純粹 search 限額
  const tests = [
    { model: 'gemini-flash-lite-latest', search: true, desc: 'flash-lite + 聯網' },
    { model: 'gemini-flash-latest', search: true, desc: 'flash + 聯網' },
    { model: 'gemini-2.5-flash', search: true, desc: '2.5-flash + 聯網' },
    { model: 'gemini-flash-lite-latest', search: false, desc: 'flash-lite 純文字' }
  ];

  let firstSuccessResult = null;
  let firstSuccessLabel = '';

  for (const k of keys) {
    console.log(`▶ 測試對象：${k.label}`);
    if (!k.key) {
      console.log('  ⚠️ 未設定此 Key，略過\n');
      continue;
    }

    for (const t of tests) {
      const prompt = t.search ? TEST_PROMPT : '只回覆兩個英文字母：OK';
      const res = await callGemini(k.key, t.model, prompt, t.search);
      if (res.ok) {
        console.log(`  ✅ [${t.desc}] 成功 (HTTP 200｜來源數：${res.rawGroundingUrls.length})`);
        if (t.search && !firstSuccessResult) {
          firstSuccessResult = res;
          firstSuccessLabel = `${k.label} / ${t.desc}`;
        }
      } else {
        console.log(`  ❌ [${t.desc}] 失敗 (HTTP ${res.status})`);
        console.log(`     ${summarizeError(res.error)}`);
      }
      // 每次請求間隔 1.5 秒，避免觸發每分鐘請求速率限制
      await new Promise(r => setTimeout(r, 1500));
    }
    console.log('');
  }

  if (firstSuccessResult) {
    console.log('======================================================');
    console.log(`🎉 實測聯網結果示範（使用：${firstSuccessLabel}）：`);
    console.log('======================================================');
    console.log(firstSuccessResult.text);
    console.log('');
    console.log(`🔗 開始還原前 5 條 Google Grounding 真實網址（共 ${firstSuccessResult.rawGroundingUrls.length} 條）：`);
    const sample = firstSuccessResult.rawGroundingUrls.slice(0, 5);
    for (let i = 0; i < sample.length; i++) {
      const item = sample[i];
      const resolved = await resolveRedirectUrl(item.uri);
      console.log(`  [${i + 1}] ${item.title}`);
      console.log(`      ➔ ${resolved.finalUrl} (跳轉 ${resolved.hops} 次｜狀態 ${resolved.lastStatus})`);
    }
    console.log('\n✅ 診斷完成！已成功確認可用之 Key、模型與真實網址還原能力。');
  } else {
    console.log('❌ 兩條 Key 所有聯網組合均未成功，請貼上上方錯誤明細以確認配額狀態。');
    process.exit(1);
  }
}

main().catch(err => {
  console.error('❌ 執行錯誤：', err);
  process.exit(1);
});
