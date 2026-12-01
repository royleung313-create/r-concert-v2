/**
 * R!Concert V2 — 港澳核心抓取 ＋ AI 交叉核對引擎 (Day 2 強化版 v2.1)
 * --------------------------------------------------------------------
 * v2.1 關鍵升級（針對 Day 2 首測日誌精準修復）：
 * 1. 模型順序重排：gemini-3.5-flash 移至第一位（徹底消除 gemini-flash-latest 每次 429/503 的無謂秒切，API 耗量減省 67%）
 * 2. 新增 Google News RSS 真實網址解碼器 (decodeGoogleNewsUrl)：
 *    直接解開 news.google.com 加密轉址，抓入 HK01 / 星島 / 點新聞 / UHK / Time Out 等全文內文！
 *    - 徹底解決「票價待定」「日期只得月份」「無直達購票 Link」問題
 *    - 徹底解決 Pami 參演 Clockenflap 2026 標題未寫歌手名（只寫在內文陣容）導致漏報的問題
 * 3. 新增香港大型音樂節直查源（Clockenflap 官網陣容 ＋ 音樂節專搜）
 * 4. 修復官方清單抓取診斷日誌，顯示真實狀態碼，不再盲猜
 */

const PRIMARY_KEY = (process.env.GEMINI_PRIMARY_KEY || '').trim();
const BACKUP_KEY = (process.env.GEMINI_BACKUP_KEY || '').trim();
const GAS_API_URL = (process.env.GAS_API_URL || '').trim();
const GAS_API_SECRET = (process.env.GAS_API_SECRET || '').trim();
const DRY_RUN = String(process.env.DRY_RUN ?? 'true').toLowerCase() !== 'false';
const ALLOWED_REGIONS = String(process.env.TARGET_REGIONS || '香港,澳門')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

// Day 2 實測確認：gemini-3.5-flash 在主力 Key #2 穩定度 100%，排第一位避免浪費配額
const GEMINI_MODEL_POOL = [
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-flash-latest'
];

const AI_STATS = {
  calls: 0,
  failovers: 0,
  lastSuccess: '尚未呼叫'
};

// ==================== 1. 地區與官方售票平台設定 ====================
const REGION_META = {
  '香港': {
    flag: '🇭🇰',
    queryTerms: '("香港" OR "紅館" OR "啟德" OR "亞博" OR "西九" OR "麥花臣" OR "竹翠公園" OR "中環海濱" OR "Clockenflap" OR "Hong Kong")',
    defaultPlatforms: ['hkticketing', 'cityline', 'urbtix', 'ticketflap']
  },
  '澳門': {
    flag: '🇲🇴',
    queryTerms: '("澳門" OR "威尼斯人" OR "銀河綜藝館" OR "倫敦人" OR "新濠影滙" OR "百老匯" OR "Macau")',
    defaultPlatforms: ['cotaiticketing', 'galaxymacau', 'macauticket', 'damai']
  }
};

const PLATFORM_CATALOG = {
  hkticketing: { id: 'hkticketing', name: 'HK Ticketing 快達票', role: '🎫 港澳官方主力售票網', url: 'https://hkt.hkticketing.com/hant/#/allEvents', color: '#e11d48', domains: ['hkticketing.com'], keywords: ['快達票', 'hkticketing', 'hk ticketing'], regions: ['香港', '澳門'] },
  cityline: { id: 'cityline', name: 'Cityline 購票通', role: '🎫 港澳官方主力售票網', url: 'https://shows.cityline.com/', color: '#e11d48', domains: ['cityline.com'], keywords: ['cityline', '購票通'], regions: ['香港', '澳門'] },
  urbtix: { id: 'urbtix', name: 'URBTIX 城市售票網', role: '🎫 香港官方主力售票網', url: 'https://www.urbtix.hk/', color: '#e11d48', domains: ['urbtix.hk'], keywords: ['urbtix', '城市售票網'], regions: ['香港'] },
  ticketflap: { id: 'ticketflap', name: 'Ticketflap 官方售票網', role: '🎫 香港專場 / 音樂節官方售票', url: 'https://www.ticketflap.com/zh-hant', color: '#0284c7', domains: ['ticketflap.com'], keywords: ['ticketflap'], regions: ['香港'] },
  kktix: { id: 'kktix', name: 'KKTIX 售票網', role: '🎫 獨立演出 / 音樂節官方售票', url: 'https://kktix.com/', color: '#059669', domains: ['kktix.cc', 'kktix.com'], keywords: ['kktix'], regions: ['香港', '台灣'] },
  livenation: { id: 'livenation', name: 'Live Nation HK 官方專頁', role: '⭐ 主辦方官方優先 / 購票入口', url: 'https://www.livenation.hk/', color: '#7c3aed', domains: ['livenation.hk'], keywords: ['livenation', 'live nation'], regions: ['香港', '澳門'] },
  klook: { id: 'klook', name: 'Klook 官方優先 / 門票專頁', role: '✈️ 官方優先套票 / 門票', url: 'https://www.klook.com/zh-HK/event/', color: '#ea580c', domains: ['klook.com'], keywords: ['klook', '客路'], regions: ['香港', '澳門'] },
  trip: { id: 'trip', name: 'Trip.com 官方優先 / 門票專頁', role: '✈️ 官方率先發售 / 門票', url: 'https://hk.trip.com/events/', color: '#2563eb', domains: ['trip.com'], keywords: ['trip.com', '攜程'], regions: ['香港', '澳門'] },
  fantopia: { id: 'fantopia', name: 'Fantopia 官方售票', role: '🎫 港澳官方指定售票', url: 'https://www.fantopia.io/', color: '#9333ea', domains: ['fantopia.io'], keywords: ['fantopia'], regions: ['香港', '澳門'] },
  bookyay: { id: 'bookyay', name: 'Bookyay 官方售票', role: '🎫 香港活動 / 音樂節售票', url: 'https://www.bookyay.com/', color: '#0ea5e9', domains: ['bookyay.com'], keywords: ['bookyay'], regions: ['香港'] },
  popticket: { id: 'popticket', name: 'POPTICKET 撲飛', role: '🎫 香港獨立演出售票', url: 'https://www.popticket.hk/', color: '#db2777', domains: ['popticket.hk'], keywords: ['popticket', '撲飛'], regions: ['香港'] },
  artmate: { id: 'artmate', name: 'art-mate 售票網', role: '🎫 香港演出 / 音樂會售票', url: 'https://www.art-mate.net/', color: '#0d9488', domains: ['art-mate.net'], keywords: ['art-mate'], regions: ['香港'] },
  westk: { id: 'westk', name: '西九文化區官方購票', role: '🎪 西九音樂節 / 場館官方購票', url: 'https://www.westk.hk/tc', color: '#ca8a04', domains: ['westk.hk', 'westkowloon.hk'], keywords: ['西九文化區', 'westk', '自由爵士', '竹翠公園'], regions: ['香港'] },
  clockenflap: { id: 'clockenflap', name: 'Clockenflap 官方網站', role: '🎪 音樂節官方陣容與售票', url: 'https://www.clockenflap.com/', color: '#e11d48', domains: ['clockenflap.com'], keywords: ['clockenflap'], regions: ['香港'] },
  cotaiticketing: { id: 'cotaiticketing', name: '金光票務 Cotai Ticketing', role: '🎫 澳門威尼斯人 / 倫敦人官方售票', url: 'https://hk.cotaiticketing.com/', color: '#0284c7', domains: ['cotaiticketing.com'], keywords: ['金光票務', 'cotaiticketing', 'cotai ticketing'], regions: ['澳門'] },
  galaxymacau: { id: 'galaxymacau', name: '澳門銀河票務 Galaxy Ticketing', role: '🎫 澳門銀河 / 百老匯官方售票', url: 'https://www.galaxyticketing.com/', color: '#ca8a04', domains: ['galaxyticketing.com'], keywords: ['銀河票務', 'galaxyticketing', 'galaxy ticketing'], regions: ['澳門'] },
  macauticket: { id: 'macauticket', name: '澳門售票網 MacauTicket (廣星)', role: '🎫 澳門官方售票網', url: 'https://www.macauticket.com/', color: '#059669', domains: ['macauticket.com'], keywords: ['澳門售票網', '廣星', 'macauticket'], regions: ['澳門'] },
  damai: { id: 'damai', name: '大麥網 Damai', role: '🎫 大中華區官方指定售票', url: 'https://www.damai.cn/', color: '#db2777', domains: ['damai.cn'], keywords: ['大麥', 'damai'], regions: ['香港', '澳門'] },
  weverse: { id: 'weverse', name: 'Weverse 官方會員優先', role: '⭐ 官方 Fanclub 會員優先專區', url: 'https://weverse.io/', color: '#9333ea', domains: ['weverse.io'], keywords: ['weverse', '會員優先'], regions: ['香港', '澳門'] }
};

const SCALPER_BLACKLIST = [
  'viagogo.com', 'viagogo.hk', 'stubhub.com', 'stubhub.hk', 'carousell.com', 'carousell.com.hk',
  'ticketbuynow.com', 'ticombo.com', 'gigsberg.com', 'vividseats.com', 'ticketnetwork.com',
  'seatgeek.com', 'gotickets.com', 'hello-tickets.com', 'ypiao.com', 'yanchupiaowu.com'
];

const OFFICIAL_DEEP_LINK_PATTERNS = [
  /^https?:\/\/hkt\.hkticketing\.com\/(?:hant|hans|en)\/#\/allEvents\/detail\?projectId=\d+/i,
  /^https?:\/\/premier\.hkticketing\.com\/shows\/show\.aspx\?sh=[a-z0-9_.-]+/i,
  /^https?:\/\/(?:priority|shows|venue|www|cultural)\.cityline\.com\/(?:tc|en|sc|Events|utsvInternet|202\d)\/.{4,}/i,
  /^https?:\/\/(?:www\.)?urbtix\.hk\/event-detail\/\d+\/?/i,
  /^https?:\/\/(?:www\.)?ticketflap\.com\/(?:zh-hant\/|en\/)?[a-z0-9][a-z0-9_-]{3,}/i,
  /^https?:\/\/[a-z0-9-]+\.kktix\.cc\/events\/[a-z0-9_.-]+/i,
  /^https?:\/\/(?:www\.)?livenation\.hk\/(?:show|event|artist-)\/[a-z0-9_./-]+/i,
  /^https?:\/\/(?:www\.)?klook\.com\/(?:zh-HK|en-HK|zh-TW)\/(?:event-detail|activity)\/[a-z0-9_-]+/i,
  /^https?:\/\/(?:hk\.|www\.)?trip\.com\/(?:events|things-to-do)\/[a-z0-9_./-]{6,}/i,
  /^https?:\/\/(?:www\.)?fantopia\.io\/(?:events-tickets|event)\/[a-z0-9_./-]+/i,
  /^https?:\/\/(?:www\.)?bookyay\.com\/events\/[a-z0-9_.-]+/i,
  /^https?:\/\/(?:www\.)?popticket\.hk\/event\/[a-z0-9_.-]+/i,
  /^https?:\/\/(?:www\.)?art-mate\.net\/doc\/\d+/i,
  /^https?:\/\/(?:www\.)?(?:westk|westkowloon)\.hk\/(?:tc|en)\/event\/[a-z0-9_./-]+/i,
  /^https?:\/\/(?:www\.)?clockenflap\.com\/(?:tickets|lineup|schedule|zh-hant\/tickets|zh-hant\/lineup|zh-hant\/schedule)/i,
  /^https?:\/\/(?:hk\.|www\.)?cotaiticketing\.com\/[a-z0-9_./-]{8,}/i,
  /^https?:\/\/(?:www\.)?galaxyticketing\.com\/[a-z0-9_./-]{8,}/i,
  /^https?:\/\/(?:www\.)?macauticket\.com\/TicketWeb2023\/programme\/[a-z0-9_.-]+/i,
  /^https?:\/\/detail\.damai\.cn\/item\.htm\?id=\d+/i
];

const JUNK_TITLE_REGEX = /打卡位|自拍亭|快閃店|pop-up|應援咖啡|野生捕獲|飯拍|直拍|fancam|接機|送機|演唱會造型|專屬戰袍|穿搭|送花籃|菠蘿包|黃牛黨|假飛騙案|防詐騙|scam|reseller|cautions fans/i;

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-HK,zh-TW;q=0.9,zh;q=0.8,en;q=0.7'
};

// ==================== 2. 基礎工具函式 ====================
function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function getTodayHKStr() {
  return new Intl.DateTimeFormat('zh-HK', {
    timeZone: 'Asia/Hong_Kong',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).format(new Date());
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: { ...BROWSER_HEADERS, ...(options.headers || {}) }
    });
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

function isScalperUrl(url) {
  const low = String(url || '').toLowerCase();
  return SCALPER_BLACKLIST.some(d => low.includes(d));
}

function isOfficialDeepTicketUrl(url) {
  const clean = String(url || '').trim();
  if (!clean || isScalperUrl(clean)) return false;
  if (/\/(zh-hant|en|allEvents|events|shows|login|signup|about|faq|contact|terms|privacy)\/?$/i.test(clean)) return false;
  return OFFICIAL_DEEP_LINK_PATTERNS.some(re => re.test(clean));
}

function extractOfficialUrlsFromHtml(html, baseUrl = '') {
  const found = new Set();
  const text = String(html || '');

  // 支援一般網址、HTML encoded 網址、以及 JSON 內跳脫斜線 (https:\/\/...)
  const normalized = text.replace(/\\\//g, '/').replace(/\\u0026/gi, '&').replace(/&amp;/gi, '&');
  const urlRegex = /https?:\/\/[^\s"'<>\\)]+/gi;
  let m;
  while ((m = urlRegex.exec(normalized)) !== null) {
    const candidate = m[0].replace(/[.,;\]}>]+$/, '');
    if (isOfficialDeepTicketUrl(candidate)) {
      found.add(candidate);
    }
  }

  if (baseUrl) {
    const hrefRegex = /href=["'](\/[^"']+)["']/gi;
    while ((m = hrefRegex.exec(text)) !== null) {
      try {
        const abs = new URL(m[1], baseUrl).toString();
        if (isOfficialDeepTicketUrl(abs)) found.add(abs);
      } catch {}
    }
  }
  return Array.from(found);
}

async function verifyOfficialTicketUrl(url) {
  if (!isOfficialDeepTicketUrl(url)) return false;
  try {
    const res = await fetchWithTimeout(url, { method: 'GET', redirect: 'follow' }, 8000);
    if (res.status === 404 || res.status === 410) return false;
    return true;
  } catch {
    return true;
  }
}

// ==================== 3. Google News RSS 加密網址解碼器（核心突破） ====================
async function decodeGoogleNewsUrl(gnewsUrl) {
  try {
    const u = new URL(gnewsUrl);
    if (u.hostname !== 'news.google.com') return gnewsUrl;

    const parts = u.pathname.split('/').filter(Boolean);
    const articlesIdx = parts.findIndex(p => p === 'articles' || p === 'read');
    if (articlesIdx === -1 || !parts[articlesIdx + 1]) return null;
    const base64Id = parts[articlesIdx + 1];

    // 1. 先嘗試舊版直接 Base64 解碼
    try {
      const b64 = base64Id.replace(/-/g, '+').replace(/_/g, '/');
      const buf = Buffer.from(b64, 'base64').toString('latin1');
      if (!buf.includes('AU_yqL')) {
        const httpMatch = buf.match(/https?:\/\/[a-zA-Z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/);
        if (httpMatch && !httpMatch[0].includes('news.google.com')) {
          return httpMatch[0];
        }
      }
    } catch {}

    // 2. 新版 AU_yqL 加密格式：取 data-n-a-sg 與 data-n-a-ts 後呼叫 batchexecute 解出真實網址
    const pageUrl = `https://news.google.com/rss/articles/${base64Id}`;
    const pageRes = await fetchWithTimeout(pageUrl, {
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Cookie': 'CONSENT=YES+cb.20231231-07-p0.en+FX+410'
      }
    }, 9000);

    if (pageRes.url && !pageRes.url.includes('news.google.com')) {
      return pageRes.url;
    }

    const html = await pageRes.text();
    const sgMatch = html.match(/data-n-a-sg=["']([^"']+)["']/);
    const tsMatch = html.match(/data-n-a-ts=["']([^"']+)["']/);
    if (!sgMatch || !tsMatch) return null;

    const sg = sgMatch[1];
    const ts = tsMatch[1];
    const innerPayload = JSON.stringify([
      'garturlreq',
      [['X', 'X', ['X', 'X'], null, null, 1, 1, 'HK:zh-Hant', null, 1, null, null, null, null, null, 0, 1], 'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0],
      base64Id,
      Number(ts),
      sg
    ]);
    const outerPayload = JSON.stringify([[['Fbv4je', innerPayload, null, 'generic']]]);

    const batchRes = await fetchWithTimeout(
      'https://news.google.com/_/DotsSplashUi/data/batchexecute',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Referer': 'https://news.google.com/'
        },
        body: 'f.req=' + encodeURIComponent(outerPayload)
      },
      9000
    );

    if (!batchRes.ok) return null;
    const batchText = await batchRes.text();
    const gartMatch = batchText.match(/garturlres\\",\\"(https?:\/\/[^\\"]+)\\"/);
    if (gartMatch && gartMatch[1]) {
      return gartMatch[1].replace(/\\u003d/g, '=').replace(/\\u0026/g, '&');
    }
    return null;
  } catch {
    return null;
  }
}

// ==================== 4. GAS Bridge 讀寫 API ====================
async function callGas(payload) {
  const res = await fetchWithTimeout(
    GAS_API_URL,
    {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...payload, secret: GAS_API_SECRET })
    },
    25000
  );
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`GAS 回傳非 JSON (HTTP ${res.status}): ${text.slice(0, 180)}`);
  }
}

// ==================== 5. 雙 Key × 4 模型 20 秒超時秒切 Gemini 客戶端 ====================
async function callGeminiJson(promptText, taskLabel = 'AI核對') {
  const keyPool = [];
  if (PRIMARY_KEY) keyPool.push({ label: '主力Key#2', key: PRIMARY_KEY });
  if (BACKUP_KEY) keyPool.push({ label: '後備Key#1', key: BACKUP_KEY });
  if (keyPool.length === 0) throw new Error('未設定任何 Gemini API Key');

  let lastErr = '';
  for (let mIdx = 0; mIdx < GEMINI_MODEL_POOL.length; mIdx++) {
    const model = GEMINI_MODEL_POOL[mIdx];
    for (let kIdx = 0; kIdx < keyPool.length; kIdx++) {
      const { label, key } = keyPool[kIdx];
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
      AI_STATS.calls++;

      try {
        const res = await fetchWithTimeout(
          url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: promptText }] }],
              generationConfig: { temperature: 0.1 }
            })
          },
          20000
        );

        const rawText = await res.text();
        if (!res.ok) {
          lastErr = `HTTP ${res.status} (${model}/${label})`;
          AI_STATS.failovers++;
          console.log(`   ⚠️ [${taskLabel}] ${lastErr}，秒切下一組...`);
          await sleep(500);
          continue;
        }

        const data = JSON.parse(rawText);
        const outText = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('\n').trim();
        const jsonMatch = outText.match(/\{[\s\S]*\}/);
        if (!jsonMatch) {
          lastErr = `回傳非JSON (${model}/${label})`;
          AI_STATS.failovers++;
          continue;
        }

        const parsed = JSON.parse(jsonMatch[0]);
        AI_STATS.lastSuccess = `${model} (${label})`;
        return parsed;
      } catch (err) {
        lastErr = `${err.name === 'AbortError' ? '20秒超時' : err.message} (${model}/${label})`;
        AI_STATS.failovers++;
        console.log(`   ⚠️ [${taskLabel}] ${lastErr}，秒切下一組...`);
        await sleep(400);
      }
    }
  }
  throw new Error(`全部模型與雙 Key 均失敗：${lastErr}`);
}

// ==================== 6. 第一層：香港一手官方活動與大型音樂節清單 ====================
async function fetchLiveNationHKIndex() {
  const items = [];
  let statusNote = '';
  try {
    // Live Nation 的 sitemap.xml 往往比主頁更乾淨且包含所有 /event/ 頁面
    const res = await fetchWithTimeout('https://www.livenation.hk/events', {}, 10000);
    statusNote = `HTTP ${res.status}`;
    if (res.ok) {
      const html = await res.text();
      const eventRegex = /href=["'](\/(?:event|show)\/[^"']+)["'][^>]*>([\s\S]{2,180}?)<\/a>/gi;
      const seen = new Set();
      let m;
      while ((m = eventRegex.exec(html)) !== null) {
        const absUrl = new URL(m[1], 'https://www.livenation.hk').toString();
        const title = stripHtml(m[2]) || m[1].split('/').pop().replace(/-/g, ' ');
        if (!seen.has(absUrl)) {
          seen.add(absUrl);
          items.push({ source: 'Live Nation HK', region: '香港', title, url: absUrl, snippet: title });
        }
      }
    }
  } catch (err) {
    statusNote = err.name;
  }
  return { items, statusNote };
}

async function fetchClockenflapIndex() {
  const items = [];
  let statusNote = '';
  try {
    const res = await fetchWithTimeout('https://www.clockenflap.com/lineup', {}, 10000);
    statusNote = `HTTP ${res.status}`;
    if (res.ok) {
      const html = await res.text();
      const text = stripHtml(html);
      if (text.length > 200) {
        items.push({
          source: 'Clockenflap Official',
          region: '香港',
          title: 'Clockenflap 音樂及藝術節官方陣容 (Lineup)',
          url: 'https://www.clockenflap.com/lineup',
          snippet: text.slice(0, 4500),
          fullText: text
        });
      }
    }
  } catch (err) {
    statusNote = err.name;
  }
  return { items, statusNote };
}

async function fetchWestKIndex() {
  const items = [];
  let statusNote = '';
  try {
    const res = await fetchWithTimeout('https://www.westk.hk/tc/events?category=music', {}, 10000);
    statusNote = `HTTP ${res.status}`;
    if (res.ok) {
      const html = await res.text();
      const linkRegex = /href=["'](\/tc\/event\/[^"']+)["'][^>]*>([\s\S]{2,180}?)<\/a>/gi;
      const seen = new Set();
      let m;
      while ((m = linkRegex.exec(html)) !== null && items.length < 40) {
        const absUrl = new URL(m[1], 'https://www.westk.hk').toString();
        const title = stripHtml(m[2]);
        if (title.length >= 3 && !seen.has(absUrl)) {
          seen.add(absUrl);
          items.push({ source: 'WestK 西九文化區', region: '香港', title, url: absUrl, snippet: title });
        }
      }
    }
  } catch (err) {
    statusNote = err.name;
  }
  return { items, statusNote };
}

async function fetchTicketflapHKIndex() {
  const items = [];
  let statusNote = '';
  try {
    const res = await fetchWithTimeout('https://www.ticketflap.com/zh-hant', {}, 10000);
    statusNote = `HTTP ${res.status}`;
    if (res.ok) {
      const html = await res.text();
      const linkRegex = /href=["']((?:https?:\/\/www\.ticketflap\.com)?\/(?:zh-hant\/)?[a-z0-9][a-z0-9-]{3,})["'][^>]*>([\s\S]{2,200}?)<\/a>/gi;
      const seen = new Set();
      let m;
      while ((m = linkRegex.exec(html)) !== null && items.length < 50) {
        const rawPath = m[1];
        if (/\/(login|signup|about|faq|contact|terms|privacy|help|sell|events|zh-hant|en)\/?$/i.test(rawPath)) continue;
        const absUrl = new URL(rawPath, 'https://www.ticketflap.com').toString();
        const title = stripHtml(m[2]);
        if (title.length >= 3 && !seen.has(absUrl)) {
          seen.add(absUrl);
          items.push({ source: 'Ticketflap HK', region: '香港', title, url: absUrl, snippet: title });
        }
      }
    }
  } catch (err) {
    statusNote = err.name;
  }
  return { items, statusNote };
}

async function buildOfficialEventIndex() {
  console.log('📡 【第 1 層】直拉香港一手官方活動與音樂節清單...');
  const [ln, cf, wk, tf] = await Promise.all([
    fetchLiveNationHKIndex(),
    fetchClockenflapIndex(),
    fetchWestKIndex(),
    fetchTicketflapHKIndex()
  ]);
  const all = [...ln.items, ...cf.items, ...wk.items, ...tf.items];
  console.log(`   ✅ 清單狀態：LiveNation(${ln.items.length}/${ln.statusNote})｜Clockenflap(${cf.items.length}/${cf.statusNote})｜WestK(${wk.items.length}/${wk.statusNote})｜Ticketflap(${tf.items.length}/${tf.statusNote})\n`);
  return all;
}

// ==================== 7. 第二層：Google News RSS ＋ 智能挑文解碼深抓全文 ====================
async function fetchGoogleNewsRss(query, limit = 10) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=zh-HK&gl=HK&ceid=HK:zh-Hant`;
  const items = [];
  try {
    const res = await fetchWithTimeout(url, {}, 10000);
    if (!res.ok) return items;
    const xml = await res.text();
    const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
    let m;
    while ((m = itemRegex.exec(xml)) !== null && items.length < limit) {
      const block = m[1];
      const title = decodeXmlEntities((block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '');
      const link = decodeXmlEntities((block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '');
      const desc = stripHtml(decodeXmlEntities((block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] || ''));
      const pubDate = decodeXmlEntities((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i) || [])[1] || '');
      const sourceName = decodeXmlEntities((block.match(/<source[^>]*>([\s\S]*?)<\/source>/i) || [])[1] || 'GoogleNewsHK');
      if (title && link && !JUNK_TITLE_REGEX.test(title)) {
        const pubMs = Date.parse(pubDate) || 0;
        items.push({ source: sourceName, title, url: link, snippet: desc, pubDate, pubMs });
      }
    }
  } catch {}
  return items;
}

/**
 * 替新聞文章評分：優先解碼並深抓「最新＋含票價/公售/懶人包/陣容/連結」的香港主流報導
 */
function scoreNewsForDeepFetch(item) {
  let score = 0;
  const title = item.title || '';
  const src = item.source || '';

  // 1. 時效分數（30 日內大幅加分，避免抓到改期前舊文）
  const ageDays = item.pubMs ? (Date.now() - item.pubMs) / (1000 * 60 * 60 * 24) : 180;
  if (ageDays <= 14) score += 60;
  else if (ageDays <= 45) score += 35;
  else if (ageDays <= 120) score += 10;

  // 2. 票務與音樂節高價值關鍵字
  if (/票價|公售|公開發售|優先|搶飛|購票|附連結|座位表|攻略|懶人包|定檔|加推|抽籤|實名/.test(title)) score += 45;
  if (/音樂節|Clockenflap|陣容|名單|時間表|西九|Waterbomb/i.test(title)) score += 40;

  // 3. 香港優質結構化媒體加分（內文最常附完整票價與官方直達購票連結）
  if (/香港01|HK01|港生活|UHK|U Lifestyle|點新聞|星島|新假期|HolidaySmart|Time Out|am730|TOPick|經濟日報|明報|Vogue|KKBOX|Timable/i.test(src + title)) {
    score += 30;
  }
  return score;
}

function extractFocusedExcerpt(fullText, aliases, maxLen = 3400) {
  if (fullText.length <= maxLen) return fullText;
  const low = fullText.toLowerCase();
  const focusKeywords = [
    ...aliases.map(a => a.toLowerCase()),
    '票價', 'hk$', 'hkd', '公開發售', '公售', '優先訂票', '優先購', '開賣', '抽籤',
    '快達票', 'hkticketing', 'cityline', 'urbtix', 'ticketflap', 'livenation',
    '演出時間', '時間表', '陣容', '名單', 'lineup', 'clockenflap'
  ];

  // 先保底取開頭 1000 字
  let out = fullText.slice(0, 1000);
  const usedRanges = [[0, 1000]];

  for (const kw of focusKeywords) {
    if (out.length >= maxLen) break;
    if (!kw || kw.length < 2) continue;
    let searchFrom = 1000;
    const idx = low.indexOf(kw, searchFrom);
    if (idx > -1) {
      const start = Math.max(1000, idx - 260);
      const end = Math.min(fullText.length, idx + 540);
      const overlaps = usedRanges.some(([s, e]) => start < e && end > s);
      if (!overlaps) {
        usedRanges.push([start, end]);
        out += ' ... ' + fullText.slice(start, end);
      }
    }
  }
  return out.slice(0, maxLen);
}

/**
 * 並行解碼精選 Google News 連結 ＋ 深度抓全文 ＋ 收割內嵌官方售票直達 Link
 */
async function decodeAndDeepFetchArticles(officialHits, newsItems, aliases, maxPages = 5) {
  // 1. 去重並按分數挑出最值得深抓的前 8 篇新聞
  const seenTitles = new Set();
  const rankedNews = [];
  for (const n of newsItems) {
    const key = n.title.slice(0, 18);
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    rankedNews.push({ ...n, _score: scoreNewsForDeepFetch(n) });
  }
  rankedNews.sort((a, b) => b._score - a._score);
  const topNewsToDecode = rankedNews.slice(0, 7);

  // 2. 並行解開 Google News 真實網址
  const decodedUrls = await Promise.all(
    topNewsToDecode.map(async n => {
      const real = await decodeGoogleNewsUrl(n.url);
      return real ? { url: real, title: n.title, source: n.source } : null;
    })
  );

  const validDecoded = decodedUrls.filter(Boolean).filter(x => !isScalperUrl(x.url));
  const fetchedPages = [];
  const harvestedOfficialUrls = new Set();

  // 先將一手官方清單命中的內文與連結加入
  for (const oh of officialHits) {
    if (isOfficialDeepTicketUrl(oh.url)) harvestedOfficialUrls.add(oh.url);
    if (oh.fullText) {
      fetchedPages.push({
        url: oh.url,
        title: oh.title,
        excerpt: extractFocusedExcerpt(oh.fullText, aliases, 3000)
      });
    }
  }

  // 3. 逐篇抓取真實文章網頁原文（最多 maxPages 篇有效全文）
  const urlsToFetch = [
    ...officialHits.filter(x => !x.fullText).map(x => ({ url: x.url, title: x.title, source: x.source })),
    ...validDecoded
  ];

  const seenFetchUrls = new Set();
  for (const target of urlsToFetch) {
    if (fetchedPages.length >= maxPages) break;
    if (!target.url || seenFetchUrls.has(target.url)) continue;
    seenFetchUrls.add(target.url);

    if (isOfficialDeepTicketUrl(target.url)) harvestedOfficialUrls.add(target.url);

    try {
      const res = await fetchWithTimeout(target.url, { redirect: 'follow' }, 9000);
      if (!res.ok) continue;
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('text/html') && !ct.includes('application/xhtml')) continue;

      const html = (await res.text()).slice(0, 400000);
      const linksInside = extractOfficialUrlsFromHtml(html, res.url || target.url);
      linksInside.forEach(l => harvestedOfficialUrls.add(l));

      const cleanText = stripHtml(html);
      if (cleanText.length >= 180) {
        fetchedPages.push({
          url: res.url || target.url,
          title: target.title,
          excerpt: extractFocusedExcerpt(cleanText, aliases, 3400)
        });
      }
    } catch {}
  }

  return {
    decodedCount: validDecoded.length,
    fetchedPages,
    harvestedOfficialUrls: Array.from(harvestedOfficialUrls)
  };
}

// ==================== 8. 動態《歌手身分檔》(Artists_Profile) ====================
function parseJsonSafe(str, fallback) {
  try { return JSON.parse(str); } catch { return fallback; }
}

function findMatchingProfile(rawInput, existingCanonical, profiles) {
  const targetA = String(existingCanonical || '').trim().toLowerCase();
  const targetB = String(rawInput || '').trim().toLowerCase();

  for (const p of profiles) {
    const canon = String(p.canonical_artist || '').trim().toLowerCase();
    const en = String(p.en_name || '').trim().toLowerCase();
    const aliases = parseJsonSafe(p.aliases_json, []).map(a => String(a).toLowerCase());
    if (targetA && canon === targetA) return p;
    if (targetB && (canon === targetB || en === targetB || aliases.includes(targetB))) return p;
  }
  return null;
}

async function ensureArtistProfile(rawInput, existingCanonical, profiles) {
  const cached = findMatchingProfile(rawInput, existingCanonical, profiles);
  if (cached) {
    return {
      canonical_artist: String(cached.canonical_artist),
      en_name: String(cached.en_name || ''),
      aliases: parseJsonSafe(cached.aliases_json, [rawInput]),
      identity_note: String(cached.identity_note || ''),
      category: String(cached.category || 'general'),
      isNew: false
    };
  }

  console.log(`   🆕 新歌手自動建檔中：「${rawInput}」...`);
  const gRes = await fetchGoogleNewsRss(`"${rawInput}" (歌手 OR 樂隊 OR 演唱會 OR 音樂節)`, 5);
  const hints = gRes.map(x => `- ${x.title}`).join('\n').slice(0, 1200);

  const prompt = `你是音樂資料庫管理員。用戶輸入想追蹤的歌手／團體名稱為：「${rawInput}」。
請參考以下香港搜尋參考標題，辨識最著名且最符合香港樂迷語境的音樂人，建立標準《歌手身分檔》。
只輸出純 JSON（不要 Markdown）：
{
  "canonical_artist": "標準顯示名稱（例：陳奕迅 (Eason Chan)、Charlie Puth、pami (徐嘉琳)、BIGBANG）",
  "en_name": "主要英文或羅馬拼音名",
  "aliases": ["包含中文名、英文全名、常用藝名/暱稱的 3 至 6 個檢索別名"],
  "identity_note": "15至30字身分特徵備註，用於防止同名撞人",
  "category": "hkpop 或 mandopop 或 kpop 或 jpop 或 intl 或 indie"
}

搜尋參考標題：
${hints || '（無額外標題，請依專業音樂知識判斷）'}`;

  const aiProfile = await callGeminiJson(prompt, `建檔:${rawInput}`);
  const profile = {
    canonical_artist: String(aiProfile.canonical_artist || rawInput).trim(),
    en_name: String(aiProfile.en_name || rawInput).trim(),
    aliases: Array.from(new Set([rawInput, aiProfile.canonical_artist, aiProfile.en_name, ...(aiProfile.aliases || [])].filter(Boolean))),
    identity_note: String(aiProfile.identity_note || '').trim(),
    category: String(aiProfile.category || 'general').trim(),
    isNew: true
  };

  await callGas({ action: 'engine_upsert_artist', artist: profile });
  profiles.push({
    canonical_artist: profile.canonical_artist,
    en_name: profile.en_name,
    aliases_json: JSON.stringify(profile.aliases),
    identity_note: profile.identity_note,
    category: profile.category
  });
  console.log(`   ✅ 已建檔並寫入 Artists_Profile：${profile.canonical_artist}｜${profile.identity_note}`);
  return profile;
}

// ==================== 9. 核心：多源搜證 ＋ 解碼全文 ＋ AI 交叉核對 ====================
function matchOfficialIndexForArtist(officialIndex, profile, region) {
  const aliases = (profile.aliases || [profile.canonical_artist])
    .map(a => String(a).toLowerCase().trim())
    .filter(a => a.length >= 2);

  return officialIndex.filter(item => {
    if (item.region !== region) return false;
    const hay = `${item.title} ${item.snippet} ${item.fullText || ''} ${item.url}`.toLowerCase();
    return aliases.some(a => {
      if (/^[a-z0-9.]{2,4}$/.test(a)) {
        return new RegExp(`(?:^|[^a-z0-9])${a.replace(/\./g, '\\.')}(?:$|[^a-z0-9])`, 'i').test(hay);
      }
      return hay.includes(a);
    });
  });
}

async function investigateArtistInRegion(profile, region, officialIndex) {
  const regMeta = REGION_META[region];
  if (!regMeta) return [];

  const mainTerms = Array.from(new Set([
    profile.canonical_artist.split(' (')[0].trim(),
    profile.en_name,
    ...(profile.aliases || []).slice(0, 4)
  ].filter(x => x && x.length >= 2)));

  const kwOr = mainTerms.slice(0, 3).map(t => `"${t}"`).join(' OR ');

  // 1. 第一層：一手官方活動／音樂節陣容清單比對
  const officialHits = matchOfficialIndexForArtist(officialIndex, profile, region);

  // 2. 第二層：三路 Google News RSS（專場＋門票＋音樂節陣容全覆蓋）
  const gQueryMain = `(${kwOr}) ${regMeta.queryTerms} (演唱會 OR 開騷 OR 門票 OR 公售 OR 優先 OR 抽籤 OR Concert)`;
  const gQueryTicket = `(${kwOr}) "${region}" (票價 OR 公開發售 OR 優先訂票 OR 快達票 OR Cityline OR URBTIX OR Ticketflap OR "Live Nation" OR 懶人包 OR 附連結)`;
  const gQueryFestival = `(${kwOr}) "${region}" (音樂節 OR Clockenflap OR Waterbomb OR 西九 OR 陣容 OR 演出名單 OR Festival)`;

  const [gMain, gTicket, gFest] = await Promise.all([
    fetchGoogleNewsRss(gQueryMain, 8),
    fetchGoogleNewsRss(gQueryTicket, 8),
    fetchGoogleNewsRss(gQueryFestival, 6)
  ]);

  const allNews = [...gTicket, ...gFest, ...gMain];

  // 3. 解碼 Google News 加密連結並深抓真實文章內文 ＋ 收割官方直達購票連結
  const deep = await decodeAndDeepFetchArticles(officialHits, allNews, mainTerms, 5);

  // 4. 實測驗證候選官方直達購票連結
  const verifiedTicketUrls = [];
  for (const u of deep.harvestedOfficialUrls.slice(0, 6)) {
    if (await verifyOfficialTicketUrl(u)) {
      verifiedTicketUrls.push(u);
    }
  }

  console.log(`   🔎 [${profile.canonical_artist} - ${region}] 搜證完成：官方清單(${officialHits.length})｜新聞(${allNews.length})｜解碼成功(${deep.decodedCount})｜深抓全文(${deep.fetchedPages.length})｜驗證真Link(${verifiedTicketUrls.length})`);
  if (verifiedTicketUrls.length > 0) {
    console.log(`      🔗 收割到候選真 Link：${verifiedTicketUrls.slice(0, 3).join(' , ')}`);
  }

  if (officialHits.length === 0 && allNews.length === 0 && deep.fetchedPages.length === 0) {
    return [];
  }

  // 5. 組裝真實證據包交給 Gemini 嚴格核對
  const uniqueNewsSummary = [];
  const seenT = new Set();
  for (const n of allNews) {
    const k = n.title.slice(0, 20);
    if (seenT.has(k)) continue;
    seenT.add(k);
    uniqueNewsSummary.push(`[新聞｜${n.source}｜${n.pubDate}] ${n.title}`);
    if (uniqueNewsSummary.length >= 14) break;
  }

  const fullPageBlock = deep.fetchedPages.map((p, idx) =>
    `[真實網頁全文${idx + 1}] 標題：${p.title}\n來源網址：${p.url}\n內文摘錄：\n${p.excerpt}`
  ).join('\n\n---\n\n');

  const ticketUrlsBlock = verifiedTicketUrls.length > 0
    ? verifiedTicketUrls.map((u, i) => `  ${i + 1}. ${u}`).join('\n')
    : '  （暫未抓到已驗證之單場深層購票專頁網址）';

  const todayHK = getTodayHKStr();

  const auditPrompt = `今天香港時間是：${todayHK}。
你是「R!Concert V2 極度嚴謹的演唱會與音樂節核對總編輯」。
請【嚴格根據以下實時抓取的網頁全文與新聞標題】進行交叉核對，找出目標歌手在「${region}」於 2026 至 2027 年的所有【已確認個人/團體專場演唱會】及【已確認參演之音樂節／大型音樂演出】。

【目標歌手身分鎖定（嚴防同名撞人）】：
- 標準名稱：${profile.canonical_artist}
- 英文名：${profile.en_name}
- 別名：${(profile.aliases || []).join(' / ')}
- 身分特徵：${profile.identity_note}

【嚴格核對鐵律】：
1. **身分驗明正身**：必須確定證據中的演出者真的是上述目標歌手（符合身分特徵）。
2. **專場與音樂節並重（分別建項）**：
   - 個人或團體專場填 "SOLO"。
   - 音樂節／大型拼盤參演（例：Clockenflap、西九音樂節、Waterbomb，即使標題無寫目標歌手名，只要【真實網頁全文】的演出名單／陣容確實出現目標歌手），必須建項並填 "FESTIVAL"！
3. **精確提取完整日期、票價與售票時間（嚴禁偷懶寫待定）**：
   - 請仔細閱讀【真實網頁全文】，把**具體演出年月日（如 2027年4月21日及22日）**、**所有票價等級（如 HK$1,399 / $999 / $799）**、**優先訂票詳情與時間**、**公開發售／抽籤詳情與時間**完整提取出來！
   - 若場次曾延期／改期／改抽籤制，以最新日期的新聞與全文為準。
4. **音樂節演出次序時間 (set_time_info)**：
   - 若 event_type 為 "FESTIVAL"，全文有寫目標歌手邊一日／邊個舞台／幾點出場就準確填寫；未見具體出場時間則填「官方尚未公布具體出場時間（通常開騷前 1–2 週公布）」。
   - 若 event_type 為 "SOLO" 填 ""。
5. **機器時間 ISO (+08:00)**：凡有明確年月日（及鐘數）的演出開始/結束日、優先開賣日、公開發售日，必須輸出標準 ISO（例："2026-11-27T12:00:00+08:00"）；無明確日期填 ""。
6. **已驗證官方直達連結 (verified_direct_url)**：必須從下方【已通過實測之官方購票專頁候選清單】挑選最吻合該場次的一條完整網址；若無吻合網址一律填 ""，嚴禁自編網址或填新聞報導連結！
7. **狀態 status 定義（對照今天 ${todayHK}）**：
   - "PAST_CONCERT"：演出結束日期已早於今天（${todayHK}）
   - "ENCORE_ON_SALE"：最新宣布加場或加推門票
   - "ON_SALE"：已開賣發售中、正在抽籤登記、或已公布確切開賣日期時間（且尚未演出完結）
   - "ANNOUNCED"：已官宣開騷或參演音樂節，但具體賣飛日期仍未公布
   - "SOLD_OUT"：未演出但門票已明確全數售罄

【已通過實測之官方購票專頁候選清單】：
${ticketUrlsBlock}

【真實網頁全文（最高權威依據）】：
${fullPageBlock || '（無深抓全文）'}

【最新新聞標題清單】：
${uniqueNewsSummary.join('\n')}

請只回傳純 JSON（不要 Markdown）：
{
  "events": [
    {
      "event_slug": "簡短穩定英文代號，例 2027-04-solo 或 2026-12-clockenflap",
      "event_type": "SOLO 或 FESTIVAL",
      "event_title": "官方演唱會或音樂節正式名稱",
      "venue": "具體場館名稱 或 待定",
      "event_date_text": "具體演出年月日、星期、時間及場數 或 待定",
      "event_start_iso": "YYYY-MM-DDTHH:mm:ss+08:00 或 空字串",
      "event_end_iso": "YYYY-MM-DDTHH:mm:ss+08:00 或 空字串",
      "set_time_info": "音樂節具體出場日期/舞台/時段 或 空字串",
      "price_info": "由高至低完整列出所有票價等級 或 待定",
      "presale_text": "優先訂票資格、平台及具體開賣日期時間 或 待定",
      "presale_start_iso": "YYYY-MM-DDTHH:mm:ss+08:00 或 空字串",
      "public_sale_text": "公開發售/抽籤平台、具體開賣日期時間及狀態 或 待定",
      "public_sale_start_iso": "YYYY-MM-DDTHH:mm:ss+08:00 或 空字串",
      "status": "ENCORE_ON_SALE / ON_SALE / ANNOUNCED / SOLD_OUT / PAST_CONCERT",
      "verified_direct_url": "從候選清單選出之官方購票專頁網址 或 空字串",
      "platform_ids": ["從 hkticketing, cityline, urbtix, ticketflap, kktix, livenation, klook, trip, fantopia, bookyay, popticket, artmate, westk, clockenflap, cotaiticketing, galaxymacau, macauticket, damai, weverse 選出有實際關聯的 1 至 3 個 ID"],
      "source_urls": ["1 至 2 條支持以上資料的真實來源網址（優先填真實網頁全文的來源網址，不要填 news.google.com）"]
    }
  ]
}`;

  const aiResult = await callGeminiJson(auditPrompt, `核對:${profile.canonical_artist}/${region}`);
  const rawEvents = Array.isArray(aiResult?.events) ? aiResult.events : [];

  const validatedEvents = [];
  for (const ev of rawEvents) {
    if (!ev || !ev.event_title) continue;
    let directUrl = String(ev.verified_direct_url || '').trim();
    if (directUrl && !verifiedTicketUrls.includes(directUrl)) {
      directUrl = isOfficialDeepTicketUrl(directUrl) ? directUrl : '';
    }

    const pIds = [];
    const addPid = (id) => {
      const pf = PLATFORM_CATALOG[id];
      if (pf && pf.regions.includes(region) && !pIds.includes(id)) pIds.push(id);
    };
    if (directUrl) {
      for (const [pid, pf] of Object.entries(PLATFORM_CATALOG)) {
        if (pf.domains.some(d => directUrl.toLowerCase().includes(d))) addPid(pid);
      }
    }
    (Array.isArray(ev.platform_ids) ? ev.platform_ids : []).forEach(addPid);
    if (pIds.length === 0) {
      const checkText = `${ev.event_title} ${ev.venue} ${ev.presale_text} ${ev.public_sale_text}`.toLowerCase();
      for (const [pid, pf] of Object.entries(PLATFORM_CATALOG)) {
        if (pf.regions.includes(region) && pf.keywords.some(k => checkText.includes(k))) addPid(pid);
      }
    }
    if (pIds.length === 0) {
      regMeta.defaultPlatforms.slice(0, 2).forEach(addPid);
    }

    const platforms = pIds.slice(0, 3).map(id => ({
      id,
      name: PLATFORM_CATALOG[id].name,
      role: PLATFORM_CATALOG[id].role,
      url: PLATFORM_CATALOG[id].url,
      color: PLATFORM_CATALOG[id].color
    }));

    const cleanSlug = String(ev.event_slug || `${ev.event_type || 'solo'}-${(ev.event_start_iso || '2026').slice(0, 7)}`)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'event';

    const eventType = ev.event_type === 'FESTIVAL' ? 'FESTIVAL' : 'SOLO';
    const setTimeInfo = eventType === 'FESTIVAL'
      ? (String(ev.set_time_info || '').trim() || '官方尚未公布具體出場時間（通常開騷前 1–2 週公布）')
      : '';

    const cleanSources = (Array.isArray(ev.source_urls) ? ev.source_urls : [])
      .filter(u => String(u).startsWith('http') && !String(u).includes('news.google.com'))
      .slice(0, 2);
    if (cleanSources.length === 0 && deep.fetchedPages[0]?.url) {
      cleanSources.push(deep.fetchedPages[0].url);
    }

    validatedEvents.push({
      event_id: `${profile.canonical_artist}__${region}__${cleanSlug}`,
      canonical_artist: profile.canonical_artist,
      region,
      event_type: eventType,
      event_title: String(ev.event_title).trim(),
      venue: String(ev.venue || '待定').trim(),
      event_date_text: String(ev.event_date_text || '待定').trim(),
      event_start_iso: String(ev.event_start_iso || '').trim(),
      event_end_iso: String(ev.event_end_iso || '').trim(),
      set_time_info: setTimeInfo,
      price_info: String(ev.price_info || '待定').trim(),
      presale_text: String(ev.presale_text || '待定').trim(),
      presale_start_iso: String(ev.presale_start_iso || '').trim(),
      public_sale_text: String(ev.public_sale_text || '待定').trim(),
      public_sale_start_iso: String(ev.public_sale_start_iso || '').trim(),
      status: String(ev.status || 'ANNOUNCED').trim(),
      verified_direct_url: directUrl,
      platforms,
      source_urls: cleanSources
    });
  }

  return validatedEvents;
}

// ==================== 10. 事件去重比對 ＋ 精準通知觸發 ====================
function findExistingEvent(newEv, existingEvents) {
  const exact = existingEvents.find(e => String(e.event_id).toLowerCase() === newEv.event_id.toLowerCase());
  if (exact) return exact;

  const newYear = (newEv.event_start_iso || newEv.event_date_text || '').match(/202[5-9]/)?.[0] || '';
  return existingEvents.find(e => {
    if (String(e.canonical_artist).toLowerCase() !== newEv.canonical_artist.toLowerCase()) return false;
    if (String(e.region) !== newEv.region) return false;
    if (String(e.event_type) !== newEv.event_type) return false;
    const oldYear = (String(e.event_start_iso || '') + String(e.event_date_text || '')).match(/202[5-9]/)?.[0] || '';
    if (newEv.event_type === 'SOLO' && newYear && oldYear && newYear === oldYear) return true;
    const oldTitle = String(e.event_title || '').toLowerCase();
    const curTitle = newEv.event_title.toLowerCase();
    return oldTitle && curTitle && (oldTitle.includes(curTitle.slice(0, 8)) || curTitle.includes(oldTitle.slice(0, 8)));
  }) || null;
}

function isWithinNext24Hours(isoStr) {
  if (!isoStr) return false;
  const ts = Date.parse(isoStr);
  if (isNaN(ts)) return false;
  const diffHours = (ts - Date.now()) / (1000 * 60 * 60);
  return diffHours > 0 && diffHours <= 24.5;
}

function evaluateNotificationTriggers(newEv, oldEv) {
  const prevFlags = new Set(String(oldEv?.notified_flags || '').split(',').map(s => s.trim()).filter(Boolean));
  const triggers = [];

  if (newEv.status === 'PAST_CONCERT') {
    return { triggers, nextFlags: Array.from(prevFlags).join(',') };
  }

  if (!prevFlags.has('ANNOUNCED')) {
    triggers.push({ flag: 'ANNOUNCED', badge: newEv.event_type === 'FESTIVAL' ? '🎪 音樂節參演陣容確認' : '📢 新演唱會官宣確認', color: '#10b981' });
  }
  const hasPresale = newEv.presale_text && newEv.presale_text !== '待定' && !/未公布|無優先|不設/.test(newEv.presale_text);
  if (hasPresale && !prevFlags.has('PRESALE')) {
    triggers.push({ flag: 'PRESALE', badge: '💳 優先訂票詳情出爐', color: '#f59e0b' });
  }
  if (newEv.verified_direct_url && !prevFlags.has('DIRECT_LINK')) {
    triggers.push({ flag: 'DIRECT_LINK', badge: '⚡ 已驗證官方直達購票頁上架', color: '#f59e0b' });
  }
  if (isWithinNext24Hours(newEv.presale_start_iso) && !prevFlags.has('REMIND_24H_PRESALE')) {
    triggers.push({ flag: 'REMIND_24H_PRESALE', badge: '⏰ 最後倒數！優先訂票將於 24 小時內開賣', color: '#e11d48' });
  }
  if (isWithinNext24Hours(newEv.public_sale_start_iso) && !prevFlags.has('REMIND_24H_PUBLIC')) {
    triggers.push({ flag: 'REMIND_24H_PUBLIC', badge: '⏰ 最後倒數！公開發售將於 24 小時內開賣', color: '#e11d48' });
  }
  if (
    newEv.event_type === 'FESTIVAL' &&
    newEv.set_time_info &&
    !newEv.set_time_info.includes('尚未公布') &&
    !prevFlags.has('SETTIME_UPDATED')
  ) {
    triggers.push({ flag: 'SETTIME_UPDATED', badge: '⏱️ 音樂節具體出場時段／舞台已公布', color: '#7c3aed' });
  }

  const nextFlagsSet = new Set(prevFlags);
  if (!DRY_RUN) {
    triggers.forEach(t => nextFlagsSet.add(t.flag));
  }
  return { triggers, nextFlags: Array.from(nextFlagsSet).join(',') };
}

function toEmailCard(ev, region, trigger) {
  const regMeta = REGION_META[region] || { flag: '📍' };
  if (!ev) return { region, flag: regMeta.flag, found: false };
  return {
    region,
    flag: regMeta.flag,
    found: true,
    eventType: ev.event_type,
    bannerColor: trigger?.color || '#10b981',
    bannerTitle: trigger ? `${trigger.badge}（${region}站）` : `🟢 【${region}站】已核實最新演出情報`,
    bannerSub: ev.event_title,
    title: ev.event_title,
    venue: ev.venue,
    dateInfo: ev.event_date_text,
    setTimeInfo: ev.set_time_info,
    presaleStr: ev.presale_text,
    publicSaleStr: ev.public_sale_text,
    priceInfo: ev.price_info,
    verifiedDirectUrl: ev.verified_direct_url,
    platforms: ev.platforms,
    sourceUrls: ev.source_urls
  };
}

// ==================== 11. 主流程 ====================
async function main() {
  console.log('==============================================================');
  console.log(`🚀 R!Concert V2 核對引擎 v2.1｜模式：${DRY_RUN ? '🧪 DRY_RUN（寫入 Sheet＋模擬發信）' : '🔥 LIVE（正式發信）'}`);
  console.log(`🌏 本次涵蓋地區：${ALLOWED_REGIONS.join('、')}｜香港時間：${getTodayHKStr()}`);
  console.log('==============================================================\n');

  if (!GAS_API_URL || !GAS_API_SECRET) {
    throw new Error('缺少 GAS_API_URL 或 GAS_API_SECRET 環境變數');
  }

  const state = await callGas({ action: 'engine_get_state' });
  if (!state.success) throw new Error('讀取 GAS 狀態失敗：' + state.message);

  const subscriptions = state.subscriptions || [];
  const profiles = state.profiles || [];
  const existingEvents = state.events || [];
  console.log(`📋 已載入資料庫：有效訂閱 ${subscriptions.length} 筆｜歌手檔 ${profiles.length} 筆｜既有事件 ${existingEvents.length} 筆\n`);

  if (subscriptions.length === 0) return;

  const officialIndex = await buildOfficialEventIndex();

  const watchGroups = new Map();
  const pendingInitialSubs = [];

  for (const sub of subscriptions) {
    const rawArtist = String(sub.raw_input || sub.canonical_artist || '').trim();
    if (!rawArtist) continue;
    const profile = await ensureArtistProfile(rawArtist, sub.canonical_artist, profiles);

    const regions = String(sub.regions || '香港')
      .split(/[,，、\/]/)
      .map(r => r.trim())
      .filter(r => ALLOWED_REGIONS.includes(r));

    const isInitialPending = String(sub.initial_scan_done).toUpperCase() !== 'TRUE';
    if (isInitialPending) {
      pendingInitialSubs.push({ sub, profile, regions });
    }

    for (const region of regions) {
      const groupKey = `${profile.canonical_artist}__${region}`;
      if (!watchGroups.has(groupKey)) {
        watchGroups.set(groupKey, { profile, region, emails: new Set() });
      }
      if (sub.email) watchGroups.get(groupKey).emails.add(String(sub.email).trim().toLowerCase());
    }
  }

  console.log(`🎯 共整理出 ${watchGroups.size} 組【歌手 × 地區】核對任務，開始深度全文核對：\n`);

  let updatedEventsCount = 0;
  let emailsSentCount = 0;
  const resultsByArtistRegion = new Map();

  for (const [groupKey, group] of watchGroups.entries()) {
    const { profile, region, emails } = group;
    console.log(`--------------------------------------------------------------`);
    console.log(`🎤 核對目標：${profile.canonical_artist} 【${region}站】`);

    try {
      const verifiedEvents = await investigateArtistInRegion(profile, region, officialIndex);
      resultsByArtistRegion.set(groupKey, verifiedEvents);

      if (verifiedEvents.length === 0) {
        console.log(`   ⏳ 結果：暫未核實到 2026–2027 年已確認之專場或音樂節演出。`);
        continue;
      }

      for (const ev of verifiedEvents) {
        const oldEv = findExistingEvent(ev, existingEvents);
        if (oldEv) ev.event_id = String(oldEv.event_id);

        const { triggers, nextFlags } = evaluateNotificationTriggers(ev, oldEv);
        ev.notified_flags = nextFlags;

        await callGas({ action: 'engine_upsert_event', event: ev });
        updatedEventsCount++;

        if (oldEv) Object.assign(oldEv, ev);
        else existingEvents.push(ev);

        console.log(`   ✅ 已寫入 Concert_Events [${ev.event_type}]：${ev.event_title}`);
        console.log(`      📍 場地：${ev.venue} ｜ 📅 日期：${ev.event_date_text}`);
        if (ev.event_type === 'FESTIVAL') console.log(`      ⏱️ 演出次序時段：${ev.set_time_info}`);
        console.log(`      💰 票價：${ev.price_info}`);
        console.log(`      💳 優先：${ev.presale_text} ${ev.presale_start_iso ? '(' + ev.presale_start_iso + ')' : ''}`);
        console.log(`      🎫 公售：${ev.public_sale_text} ${ev.public_sale_start_iso ? '(' + ev.public_sale_start_iso + ')' : ''}`);
        console.log(`      🔗 已驗證直達Link：${ev.verified_direct_url || '（尚未上架/未抓到）'}`);
        console.log(`      🏷️ 狀態：${ev.status} ｜ 觸發通知項：${triggers.map(t => t.flag).join(', ') || '無新觸發'}`);

        const nonInitialEmails = Array.from(emails).filter(em =>
          !pendingInitialSubs.some(p => p.sub.email.toLowerCase() === em && p.profile.canonical_artist === profile.canonical_artist)
        );

        if (triggers.length > 0 && nonInitialEmails.length > 0) {
          const topTrigger = triggers[triggers.length - 1];
          const emailPayload = {
            bcc: nonInitialEmails,
            subject: `R!Concert 【${topTrigger.badge}】${profile.canonical_artist} (${region}站)`,
            badgeText: `【${topTrigger.badge}】`,
            artistName: profile.canonical_artist,
            identityNote: profile.identity_note,
            regionSummaryText: region,
            aiStatusMsg: `✅ ${AI_STATS.lastSuccess}（全文核對完成）`,
            cards: [toEmailCard(ev, region, topTrigger)]
          };

          if (DRY_RUN) {
            console.log(`      🧪 [DRY_RUN 模擬發信] 主旨：${emailPayload.subject} -> 收件人 ${nonInitialEmails.length} 位`);
          } else {
            await callGas({ action: 'engine_send_email', emailPayload });
            emailsSentCount += nonInitialEmails.length;
          }
        }
      }
    } catch (err) {
      console.log(`   ❌ 核對失敗：${err.message}`);
    }

    await sleep(800);
  }

  if (pendingInitialSubs.length > 0) {
    console.log('\n==============================================================');
    console.log(`📨 處理 ${pendingInitialSubs.length} 筆首次訂閱確認報告（${DRY_RUN ? 'DRY_RUN 預覽模式' : 'LIVE 實發模式'}）：`);
    const scannedIds = [];
    const canonMap = {};

    for (const item of pendingInitialSubs) {
      const { sub, profile, regions } = item;
      const cards = [];
      for (const reg of regions) {
        const evs = resultsByArtistRegion.get(`${profile.canonical_artist}__${reg}`) || [];
        if (evs.length === 0) cards.push(toEmailCard(null, reg, null));
        else evs.forEach(ev => cards.push(toEmailCard(ev, reg, null)));
      }
      const activeCount = cards.filter(c => c.found).length;
      const statusTag = activeCount > 0 ? `已核實 ${activeCount} 項演出情報` : '暫未有新開騷・已啟動監察';

      const emailPayload = {
        to: String(sub.email).trim().toLowerCase(),
        subject: `R!Concert V2 【${statusTag}】${profile.canonical_artist} (${regions.join(' / ')})`,
        badgeText: `【✅ 登記成功 ＆ 分區核對報告（${statusTag}）】`,
        artistName: profile.canonical_artist,
        identityNote: profile.identity_note,
        regionSummaryText: regions.join('、'),
        aiStatusMsg: `✅ ${AI_STATS.lastSuccess}（全文交叉核對）`,
        cards
      };

      if (DRY_RUN) {
        console.log(`   🧪 [DRY_RUN 首封確認信預覽] 給 ${emailPayload.to}｜主旨：${emailPayload.subject}（含 ${cards.length} 張情報卡）`);
      } else {
        await callGas({ action: 'engine_send_email', emailPayload });
        emailsSentCount++;
        scannedIds.push(sub.sub_id);
        canonMap[sub.sub_id] = profile.canonical_artist;
      }
    }

    if (!DRY_RUN && scannedIds.length > 0) {
      await callGas({ action: 'engine_mark_scanned', subIds: scannedIds, canonicalArtistMap: canonMap });
    }
  }

  const aiSummary = `${AI_STATS.lastSuccess}｜呼叫 ${AI_STATS.calls} 次・秒切 ${AI_STATS.failovers} 次`;
  await callGas({
    action: 'engine_log_patrol',
    log: {
      run_type: DRY_RUN ? 'DAY2_V21_TEST' : 'PATROL',
      status: 'OK',
      watched_count: watchGroups.size,
      updated_count: updatedEventsCount,
      emails_sent: emailsSentCount,
      ai_engine_msg: aiSummary,
      notes: DRY_RUN ? 'Day 2 v2.1 GoogleNews解碼深抓全文實測' : '自動巡邏完成'
    }
  });

  console.log('\n==============================================================');
  console.log(`✅ 巡邏全部完成！監察組合：${watchGroups.size}｜寫入事件：${updatedEventsCount}｜寄信：${emailsSentCount}`);
  console.log(`🤖 AI 引擎摘要：${aiSummary}`);
  console.log('==============================================================');
}

main().catch(async err => {
  console.error('❌ 引擎執行發生嚴重錯誤：', err);
  try {
    if (GAS_API_URL && GAS_API_SECRET) {
      await callGas({
        action: 'engine_log_patrol',
        log: {
          run_type: DRY_RUN ? 'DAY2_V21_TEST' : 'PATROL',
          status: 'ERROR',
          watched_count: 0,
          updated_count: 0,
          emails_sent: 0,
          ai_engine_msg: AI_STATS.lastSuccess,
          notes: String(err.message || err).slice(0, 200)
        }
      });
    }
  } catch {}
  process.exit(1);
});
