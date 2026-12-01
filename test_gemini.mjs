/**
 * R!Concert V2 — Day 1 極簡連線與解址實測腳本 (Node 20+ 原生 fetch，免 npm install)
 * 測試項目：
 * 1. 驗證 GitHub Secrets 是否齊全（不顯示完整金鑰，保障安全）
 * 2. 驗證 GitHub Actions <-> Google Apps Script (GAS) 雙向讀寫（並寫入首筆打卡測試至 System_Logs）
 * 3. 驗證主力 Key #2 (GEMINI_PRIMARY_KEY) 掛載 google_search 聯網搜尋＋實測解開真實售票網址
 * 4. 驗證後備 Key #1 (GEMINI_BACKUP_KEY) 待命狀態正常
 */

const PRIMARY_KEY = (process.env.GEMINI_PRIMARY_KEY || '').trim();
const BACKUP_KEY = (process.env.GEMINI_BACKUP_KEY || '').trim();
const GAS_API_URL = (process.env.GAS_API_URL || '').trim();
const GAS_API_SECRET = (process.env.GAS_API_SECRET || '').trim();

function maskKey(val) {
  if (!val) return '❌ 未設定 (空值)';
  if (val.length < 10) return `⚠️ 長度異常 (${val.length} 字元)`;
  return `✅ 已讀取 (${val.slice(0, 6)}...，總長 ${val.length} 字元)`;
}

/**
 * 呼叫新版 GAS Bridge API
 */
async function callGas(payload) {
  const res = await fetch(GAS_API_URL, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ ...payload, secret: GAS_API_SECRET })
  });

  const text = await res.text();
  try {
    return { ok: res.ok, status: res.status, data: JSON.parse(text) };
  } catch (err) {
    return {
      ok: false,
      status: res.status,
      error: '回傳內容非 JSON（請檢查 GAS 部署是否設定為「所有人」存取，以及網址是否以 /exec 結尾）',
      rawPreview: text.slice(0, 200)
    };
  }
}

/**
 * 解開 Google Grounding 加密跳轉網址 (vertexaisearch.cloud.google.com/grounding-api-redirect/...)
 * 採用 redirect: 'manual' 逐層追蹤 Location 標頭，即使目標售票網回傳 403 仍能還原真實網址！
 */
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

/**
 * 呼叫 Gemini REST API (相容 AQ. 與 AIza 開頭 Key)
 */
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
    return { ok: false, status: res.status, error: rawText.slice(0, 300) };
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

async function main() {
  console.log('======================================================');
  console.log('🚀 R!Concert V2 — Day 1 地基與 API 聯網實測開始');
  console.log('======================================================\n');

  // ---------- 檢查 1：GitHub Secrets ----------
  console.log('【檢查 1】GitHub Secrets 讀取狀態：');
  console.log('  - GEMINI_PRIMARY_KEY (主力 Key #2):', maskKey(PRIMARY_KEY));
  console.log('  - GEMINI_BACKUP_KEY  (後備 Key #1):', maskKey(BACKUP_KEY));
  console.log('  - GAS_API_URL        (新版 /exec) :', GAS_API_URL ? `✅ 已讀取 (${GAS_API_URL.slice(0, 42)}...)` : '❌ 未設定');
  console.log('  - GAS_API_SECRET     (通關密碼)   :', maskKey(GAS_API_SECRET));
  console.log('');

  let gasOk = false;
  let primaryOk = false;
  let backupOk = false;

  // ---------- 檢查 2：GAS 雙向讀寫測試 ----------
  console.log('【檢查 2】測試連接 Google Sheets (GAS Bridge)...');
  if (!GAS_API_URL || !GAS_API_SECRET) {
    console.log('  ❌ 略過：請先補齊 GAS_API_URL 與 GAS_API_SECRET');
  } else {
    const stateRes = await callGas({ action: 'engine_get_state' });
    if (stateRes.ok && stateRes.data?.success) {
      gasOk = true;
      console.log(`  ✅ 讀取成功！目前有效訂閱：${stateRes.data.subscriptions.length} 筆｜歌手檔：${stateRes.data.profiles.length} 筆｜事件：${stateRes.data.events.length} 筆`);

      const logRes = await callGas({
        action: 'engine_log_patrol',
        log: {
          run_type: 'DAY1_TEST',
          status: 'OK',
          watched_count: stateRes.data.subscriptions.length,
          updated_count: 0,
          emails_sent: 0,
          ai_engine_msg: 'Day 1 連線測試通過',
          notes: 'GitHub Actions -> GAS 雙向讀寫驗證成功'
        }
      });
      if (logRes.ok && logRes.data?.success) {
        console.log(`  ✅ 寫入成功！已自動在 Google Sheet 的 System_Logs 寫入測試打卡（${logRes.data.timestamp}）`);
      } else {
        console.log('  ⚠️ 讀取成功但寫入 System_Logs 失敗：', logRes.data || logRes.error);
      }
    } else {
      console.log('  ❌ GAS 連線失敗：', stateRes.data?.message || stateRes.error || stateRes.status);
      if (stateRes.rawPreview) console.log('     回應預覽：', stateRes.rawPreview);
    }
  }
  console.log('');

  // ---------- 檢查 3：主力 Key 聯網搜尋 ＋ 真實網址解碼 ----------
  console.log('【檢查 3】測試主力 Key (gemini-flash-latest + google_search 聯網 ＋ 真實網址還原)...');
  if (!PRIMARY_KEY) {
    console.log('  ❌ 略過：未設定 GEMINI_PRIMARY_KEY');
  } else {
    const testPrompt = `請使用 Google Search 查詢「Charlie Puth 香港演唱會 2027」最新官方資料，並只回傳純 JSON（不要 Markdown）：
{
  "artist": "Charlie Puth",
  "venue": "最新場館名稱",
  "dates": "具體演出日期",
  "prices": "所有票價等級",
  "ticket_platform": "官方售票網名稱",
  "official_url": "官方售票或主辦專頁網址"
}`;

    const aiRes = await callGemini(PRIMARY_KEY, 'gemini-flash-latest', testPrompt, true);
    if (aiRes.ok) {
      primaryOk = true;
      console.log('  ✅ 主力 Key 聯網搜尋成功！(HTTP 200)');
      console.log('  📄 AI 回傳內容：');
      console.log(aiRes.text);
      console.log('');

      console.log(`  🔗 偵測到 ${aiRes.rawGroundingUrls.length} 條 Google Grounding 來源，開始還原真實網址（最多測試前 5 條）：`);
      const sampleUrls = aiRes.rawGroundingUrls.slice(0, 5);
      for (let i = 0; i < sampleUrls.length; i++) {
        const item = sampleUrls[i];
        const resolved = await resolveRedirectUrl(item.uri);
        console.log(`     [${i + 1}] 來源標題：${item.title}`);
        console.log(`         還原真網址：${resolved.finalUrl} (跳轉 ${resolved.hops} 次｜狀態 ${resolved.lastStatus})`);
      }
    } else {
      console.log(`  ❌ 主力 Key 呼叫失敗 (HTTP ${aiRes.status})：`, aiRes.error);
    }
  }
  console.log('');

  // ---------- 檢查 4：後備 Key 待命測試 ----------
  console.log('【檢查 4】測試後備 Key (gemini-flash-lite-latest 快速握手)...');
  if (!BACKUP_KEY) {
    console.log('  ⚠️ 未設定 GEMINI_BACKUP_KEY（不影響主力運作，但建議補上作備援）');
  } else {
    const bkRes = await callGemini(BACKUP_KEY, 'gemini-flash-lite-latest', '只回覆兩個英文字母：OK', false);
    if (bkRes.ok) {
      backupOk = true;
      console.log(`  ✅ 後備 Key 握手成功！(HTTP 200｜回覆：${bkRes.text.slice(0, 20)})`);
    } else {
      console.log(`  ❌ 後備 Key 呼叫失敗 (HTTP ${bkRes.status})：`, bkRes.error);
    }
  }

  console.log('\n======================================================');
  console.log('📊 Day 1 實測總結：');
  console.log(`   1. Google Sheets 雙向讀寫：${gasOk ? '✅ 通過' : '❌ 失敗'}`);
  console.log(`   2. 主力 AQ Key 聯網＋解址：${primaryOk ? '✅ 通過' : '❌ 失敗'}`);
  console.log(`   3. 後備 AQ Key 備援握手  ：${backupOk ? '✅ 通過' : '⚠️ 未通過/未設'}`);
  console.log('======================================================');

  if (!gasOk || !primaryOk) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('❌ 執行過程發生未預期錯誤：', err);
  process.exit(1);
});
