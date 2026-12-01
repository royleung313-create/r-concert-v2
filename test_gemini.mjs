/**
 * R!Concert V2 — Day 1 最終驗證腳本 (v1.2)
 * 測試項目：
 * 1. 查詢官方 /v1beta/models 清單，印出此 Key 實際可用之所有 Flash 模型名稱
 * 2. 改用官方提示的新版模型 gemini-3.8-flash（純文字 ＋ 聯網分開實測，並印出完整 429 原因）
 * 3. 實測「零配額風險架構」：Node.js 免費直抓網頁/搜尋結果 ＋ Gemini 純文字核對提取 JSON
 */

const PRIMARY_KEY = (process.env.GEMINI_PRIMARY_KEY || '').trim();
const BACKUP_KEY = (process.env.GEMINI_BACKUP_KEY || '').trim();

async function listFlashModels(apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
  try {
    const res = await fetch(url);
    if (!res.ok) return { ok: false, status: res.status, models: [] };
    const data = await res.json();
    const names = (data.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''))
      .filter(n => /flash/i.test(n));
    return { ok: true, status: res.status, models: names };
  } catch (err) {
    return { ok: false, status: err.name, models: [] };
  }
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

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Node.js 免費直抓 Bing HK RSS 搜尋結果（不消耗任何 Gemini 聯網額度）
 */
async function fetchBingRss(query) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-HK&cc=HK&format=rss`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-HK,zh;q=0.9,en;q=0.8'
      }
    });
    clearTimeout(timer);
    if (!res.ok) return { ok: false, status: res.status, items: [] };
    const xml = await res.text();
    const items = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
    let m;
    while ((m = itemRegex.exec(xml)) !== null && items.length < 8) {
      const block = m[1];
      const title = stripHtml((block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '');
      const link = stripHtml((block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '');
      const desc = stripHtml((block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] || '');
      if (title && link) items.push({ title, link, desc });
    }
    return { ok: true, status: res.status, items };
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, status: err.name, items: [] };
  }
}

async function main() {
  console.log('======================================================');
  console.log('🚀 R!Concert V2 — Day 1 最終驗證 (v1.2)');
  console.log('======================================================\n');

  let workingPureModel = '';
  let workingKey = '';
  let searchGroundingWorks = false;

  // ---------- 測試 1：查出官方清單上真正可用的 Flash 模型 ----------
  console.log('【測試 1】查詢此 API Key 實際開放之 Flash 模型清單：');
  if (PRIMARY_KEY) {
    const listed = await listFlashModels(PRIMARY_KEY);
    if (listed.ok) {
      console.log(`  ✅ 共找到 ${listed.models.length} 個可用 Flash 模型：`);
      console.log(`     ${listed.models.join(', ')}`);
    } else {
      console.log(`  ⚠️ 查詢模型清單失敗 (${listed.status})`);
    }
  }
  console.log('');

  // ---------- 測試 2：實測新版模型純文字握手 ----------
  console.log('【測試 2】實測新版模型純文字呼叫（無 google_search）：');
  const pureCandidates = [
    { key: PRIMARY_KEY, label: '主力 Key #2', model: 'gemini-3.8-flash' },
    { key: BACKUP_KEY, label: '後備 Key #1', model: 'gemini-3.8-flash' },
    { key: PRIMARY_KEY, label: '主力 Key #2', model: 'gemini-flash-latest' },
    { key: PRIMARY_KEY, label: '主力 Key #2', model: 'gemini-flash-lite-latest' }
  ];

  for (const c of pureCandidates) {
    if (!c.key) continue;
    const r = await callGemini(c.key, c.model, '只回覆兩個英文字母：OK', false);
    if (r.ok) {
      console.log(`  ✅ [${c.label} | ${c.model} 純文字] 成功 (HTTP 200｜回覆：${r.text.slice(0, 15)})`);
      if (!workingPureModel) {
        workingPureModel = c.model;
        workingKey = c.key;
      }
    } else {
      console.log(`  ❌ [${c.label} | ${c.model} 純文字] 失敗 (HTTP ${r.status})：${r.error.slice(0, 220)}`);
    }
    await new Promise(res => setTimeout(res, 1000));
  }

  // ---------- 測試 3：實測 gemini-3.8-flash 掛載 google_search ----------
  console.log('\n【測試 3】實測 gemini-3.8-flash + google_search（確認免費版有否聯網額度）：');
  if (PRIMARY_KEY) {
    const sr = await callGemini(PRIMARY_KEY, 'gemini-3.8-flash', '查詢 Charlie Puth 2027 香港演唱會場地，一句答覆即可。', true);
    if (sr.ok) {
      searchGroundingWorks = true;
      console.log(`  ✅ [主力 Key #2 | gemini-3.8-flash + 聯網] 成功！(HTTP 200｜來源數：${sr.rawGroundingUrls.length})`);
      console.log(`     回覆：${sr.text.slice(0, 200)}`);
    } else {
      console.log(`  ⚠️ [主力 Key #2 | gemini-3.8-flash + 聯網] 不可用 (HTTP ${sr.status})`);
      console.log(`     原始錯誤：${sr.error.slice(0, 450)}`);
    }
  }

  // ---------- 測試 4：零配額風險架構實測（Node.js 免費直抓 ＋ Gemini 純文字核對） ----------
  console.log('\n【測試 4】實測「Node.js 免費直抓 ＋ Gemini 純文字核對」（免受聯網 429 影響）：');
  const q = 'Charlie Puth 香港演唱會 2027 啟德 快達票 票價';
  const bing = await fetchBingRss(q);
  console.log(`  🔎 Node.js 抓取 Bing HK 搜尋結果：${bing.ok ? `✅ 成功抓到 ${bing.items.length} 筆` : `❌ 失敗 (${bing.status})`}`);
  bing.items.slice(0, 4).forEach((it, idx) => {
    console.log(`     [${idx + 1}] ${it.title}`);
    console.log(`         URL: ${it.link}`);
  });

  let pipelineOk = false;
  if (bing.items.length > 0 && workingKey && workingPureModel) {
    const contextText = bing.items
      .map((it, i) => `[來源${i + 1}] 標題：${it.title}\n網址：${it.link}\n摘要：${it.desc}`)
      .join('\n\n');

    const extractPrompt = `請只根據以下真實抓取到的搜尋資料，整理 Charlie Puth 香港演唱會資料，嚴禁捏造；沒有提及的欄位填 "待確認"。只回傳純 JSON（不要 Markdown）：
{
  "venue": "場地",
  "dates": "演出日期",
  "prices": "所有票價",
  "public_sale": "公開發售時間與平台",
  "best_url": "最相關的官方或購票網址"
}

資料如下：
${contextText}`;

    const exRes = await callGemini(workingKey, workingPureModel, extractPrompt, false);
    if (exRes.ok) {
      pipelineOk = true;
      console.log(`\n  ✅ Gemini 純文字核對提取成功（模型：${workingPureModel}）！輸出如下：`);
      console.log(exRes.text);
    } else {
      console.log(`  ❌ Gemini 純文字提取失敗 (HTTP ${exRes.status})：${exRes.error.slice(0, 200)}`);
    }
  }

  console.log('\n======================================================');
  console.log('📊 Day 1 最終定案總結：');
  console.log(`   1. Gemini 純文字可用模型  ：${workingPureModel ? '✅ ' + workingPureModel : '❌ 無可用模型'}`);
  console.log(`   2. Gemini 內建聯網工具    ：${searchGroundingWorks ? '✅ 可用' : '⚠️ 免費額度受限（改由 Node.js 免費直抓取代）'}`);
  console.log(`   3. Node直抓 + AI純文字流程：${pipelineOk ? '✅ 100% 暢通（零聯網 429 風險）' : '❌ 未通過'}`);
  console.log('======================================================');

  if (!workingPureModel) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('❌ 執行錯誤：', err);
  process.exit(1);
});
