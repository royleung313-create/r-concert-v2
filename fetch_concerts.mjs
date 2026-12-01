/**
 * R!Concert V2 — 港澳核心抓取 ＋ AI 交叉核對引擎 (Day 2 實測版 v2.0)
 * --------------------------------------------------------------------
 * 核心設計（基於 Day 1 實測結果定案）：
 * 1. 零外部依賴（純 Node 24 原生 fetch，免 npm install，秒速啟動）
 * 2. 零免費額度地雷：全面停用會觸發 429 的 Gemini 內建 google_search 及亂回簡體的 Bing RSS
 * 3. 三軌資料源：
 *    - 第一層：香港一手官方活動與主辦清單（Live Nation HK / Ticketflap / KKTIX HK / Timable）
 *    - 第二層：Google News RSS (香港/澳門) — 全面解除音樂節封鎖，專場與音樂節並重
 *    - 第三層：Yahoo HK / DuckDuckGo 網頁狙擊 ＋ 深度抓取內文與隱藏官方購票連結
 * 4. 雙 Key × 多模型 20 秒超時秒切：優先主力 Key #2 + gemini-flash-latest，遇 503/429/超時秒切
 * 5. 動態《歌手身分檔》(Artists_Profile)：自動補齊中英全名、別名與身分特徵，嚴防撞名
 * 6. 嚴格官方連結白名單 ＋ 實測驗證關卡：嚴擋黃牛網與無效主頁，只放行真實購票專頁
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

// Day 1 實測確認之高速穩定純文字模型池（刻意避開極易 503 卡死的 gemini-3.8-flash）
const GEMINI_MODEL_POOL = [
  'gemini-flash-latest',
  'gemini-3.5-flash',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite'
];

const AI_STATS = {
  calls: 0,
  failovers: 0,
  lastSuccess: '尚未呼叫'
};

// ==================== 1. 地區與官方售票平台設定（港澳優先，預留台日韓） ====================
const REGION_META = {
  '香港': {
    flag: '🇭🇰',
    queryTerms: '("香港" OR "紅館" OR "啟德" OR "亞博" OR "西九" OR "麥花臣" OR "竹翠公園" OR "Clockenflap" OR "Hong Kong")',
    mustWords: ['香港', '紅館', '香港體育館', '啟德', '亞博', '亞洲國際博覽館', '西九', '竹翠公園', '麥花臣', '中環海濱', '伊館', '東蒲', 'clockenflap', 'waterbomb', 'hong kong', 'kai tak', 'asiaworld'],
    defaultPlatforms: ['hkticketing', 'cityline', 'urbtix', 'ticketflap']
  },
  '澳門': {
    flag: '🇲🇴',
    queryTerms: '("澳門" OR "威尼斯人" OR "銀河綜藝館" OR "倫敦人" OR "新濠影滙" OR "百老匯" OR "Macau")',
    mustWords: ['澳門', '威尼斯人', '金光綜藝館', '銀河綜藝館', '倫敦人', '新濠影滙', '百老匯', '美高梅', '永利', 'macau', 'macao'],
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

// 嚴格黃牛與非官方二手網站黑名單
const SCALPER_BLACKLIST = [
  'viagogo.com', 'viagogo.hk', 'stubhub.com', 'stubhub.hk', 'carousell.com', 'carousell.com.hk',
  'ticketbuynow.com', 'ticombo.com', 'gigsberg.com', 'vividseats.com', 'ticketnetwork.com',
  'seatgeek.com', 'gotickets.com', 'hello-tickets.com'
];

// 允許提取的真實官方購票專頁規則（排除主頁充數）
const OFFICIAL_DEEP_LINK_PATTERNS = [
  /^https?:\/\/hkt\.hkticketing\.com\/(?:hant|hans|en)\/#\/allEvents\/detail\?projectId=\d+/i,
  /^https?:\/\/premier\.hkticketing\.com\/shows\/show\.aspx\?sh=[a-z0-9_.-]+/i,
  /^https?:\/\/(?:priority|shows|venue|www)\.cityline\.com\/(?:tc|en|sc|Events|utsvInternet)\/.{5,}/i,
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
  /^https?:\/\/(?:www\.)?clockenflap\.com\/(?:tickets|lineup|zh-hant\/tickets|zh-hant\/lineup)/i,
  /^https?:\/\/(?:hk\.|www\.)?cotaiticketing\.com\/[a-z0-9_./-]{8,}/i,
  /^https?:\/\/(?:www\.)?galaxyticketing\.com\/[a-z0-9_./-]{8,}/i,
  /^https?:\/\/(?:www\.)?macauticket\.com\/TicketWeb2023\/programme\/[a-z0-9_.-]+/i,
  /^https?:\/\/detail\.damai\.cn\/item\.htm\?id=\d+/i
];

// 只過濾純八卦/防騙/快閃店（⚠️ 絕不過濾音樂節、拼盤、Clockenflap、Waterbomb！）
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
  if (/\/(zh-hant|en|allEvents|events|shows)\/?$/i.test(clean)) return false;
  return OFFICIAL_DEEP_LINK_PATTERNS.some(re => re.test(clean));
}

function extractOfficialUrlsFromHtml(html, baseUrl = '') {
  const found = new Set();
  const text = String(html || '');

  // 1. 抓 href="..." 及純文字 URL
  const urlRegex = /https?:\/\/[^\s"'<>\\)]+/gi;
  let m;
  while ((m = urlRegex.exec(text)) !== null) {
    let candidate = m[0].replace(/[.,;\]}>]+$/, '').replace(/&amp;/g, '&');
    if (isOfficialDeepTicketUrl(candidate)) {
      found.add(candidate);
    }
  }

  // 2. 若本身是官網，補捉相對路徑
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

/**
 * 實測驗證候選官方購票連結：
 * 拒絕 404/410 死鏈，容許官方白名單網站因 WAF 回傳 403/405
 */
async function verifyOfficialTicketUrl(url) {
  if (!isOfficialDeepTicketUrl(url)) return false;
  try {
    const res = await fetchWithTimeout(url, { method: 'GET', redirect: 'follow' }, 8000);
    if (res.status === 404 || res.status === 410) {
      console.log(`      🚫 連結實測失效 (HTTP ${res.status})：${url}`);
      return false;
    }
    return true;
  } catch {
    // 逾時或 TLS 阻擋時，只要符合嚴格官方深層白名單仍予以保留（防止雲端 IP 被擋誤殺真連結）
    return true;
  }
}

// ==================== 3. GAS Bridge 讀寫 API ====================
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

// ==================== 4. 雙 Key × 4 模型 20 秒超時秒切 Gemini 客戶端 ====================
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
          await sleep(600);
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
        await sleep(500);
      }
    }
  }
  throw new Error(`全部模型與雙 Key 均失敗：${lastErr}`);
}

// ==================== 5. 第一層：直拉香港一手官方活動與主辦清單 ====================
async function fetchLiveNationHKIndex() {
  const items = [];
  try {
    const res = await fetchWithTimeout('https://www.livenation.hk/events', {}, 10000);
    if (!res.ok) return items;
    const html = await res.text();

    // 提取 JSON-LD MusicEvent 結構化資料
    const ldRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = ldRegex.exec(html)) !== null) {
      try {
        const parsed = JSON.parse(m[1]);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        for (const ev of arr) {
          if (ev && (ev['@type'] === 'MusicEvent' || ev['@type'] === 'Event') && ev.name) {
            items.push({
              source: 'Live Nation HK',
              region: '香港',
              title: String(ev.name),
              url: ev.url ? new URL(ev.url, 'https://www.livenation.hk').toString() : 'https://www.livenation.hk/events',
              snippet: `${ev.startDate || ''} ${ev.location?.name || ''} ${ev.description || ''}`.trim()
            });
          }
        }
      } catch {}
    }

    // 補充抓取 /show/ 連結
    const showRegex = /href=["'](\/show\/[^"']+)["'][^>]*>([\s\S]{3,160}?)<\/a>/gi;
    while ((m = showRegex.exec(html)) !== null) {
      const absUrl = new URL(m[1], 'https://www.livenation.hk').toString();
      const title = stripHtml(m[2]);
      if (title && !items.some(x => x.url === absUrl)) {
        items.push({ source: 'Live Nation HK', region: '香港', title, url: absUrl, snippet: title });
      }
    }
  } catch (err) {
    console.log(`   ⚠️ Live Nation HK 直拉受阻：${err.name}`);
  }
  return items;
}

async function fetchTicketflapHKIndex() {
  const items = [];
  try {
    const res = await fetchWithTimeout('https://www.ticketflap.com/zh-hant', {}, 10000);
    if (!res.ok) return items;
    const html = await res.text();
    const linkRegex = /href=["']((?:https?:\/\/www\.ticketflap\.com)?\/(?:zh-hant\/)?[a-z0-9][a-z0-9-]{3,})["'][^>]*>([\s\S]{2,200}?)<\/a>/gi;
    const seen = new Set();
    let m;
    while ((m = linkRegex.exec(html)) !== null && items.length < 60) {
      const rawPath = m[1];
      if (/\/(login|signup|about|faq|contact|terms|privacy|help|sell|events|zh-hant|en)\/?$/i.test(rawPath)) continue;
      const absUrl = new URL(rawPath, 'https://www.ticketflap.com').toString();
      const title = stripHtml(m[2]);
      if (title.length >= 3 && !seen.has(absUrl)) {
        seen.add(absUrl);
        items.push({ source: 'Ticketflap HK', region: '香港', title, url: absUrl, snippet: title });
      }
    }
  } catch (err) {
    console.log(`   ⚠️ Ticketflap HK 直拉受阻：${err.name}`);
  }
  return items;
}

async function fetchKktixHKIndex() {
  const items = [];
  try {
    const res = await fetchWithTimeout('https://kktix.com/events.atom?area=hk', {}, 10000);
    if (!res.ok) return items;
    const xml = await res.text();
    const entryRegex = /<entry>([\s\S]*?)<\/entry>/gi;
    let m;
    while ((m = entryRegex.exec(xml)) !== null && items.length < 50) {
      const block = m[1];
      const title = decodeXmlEntities((block.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
      const url = ((block.match(/<link[^>]*href=["']([^"']+)["']/i) || [])[1] || '').trim();
      const summary = stripHtml(decodeXmlEntities((block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i) || [])[1] || ''));
      if (title && url) {
        items.push({ source: 'KKTIX HK', region: '香港', title, url, snippet: summary.slice(0, 300) });
      }
    }
  } catch (err) {
    console.log(`   ⚠️ KKTIX HK 直拉受阻：${err.name}`);
  }
  return items;
}

async function fetchTimableHKIndex() {
  const items = [];
  try {
    const res = await fetchWithTimeout('https://timable.com/hk/music', {}, 10000);
    if (!res.ok) return items;
    const html = await res.text();
    const linkRegex = /href=["']((?:https?:\/\/timable\.com)?\/(?:zh-hk\/|en\/)?event\/\d+[^"']*)["'][^>]*>([\s\S]{2,220}?)<\/a>/gi;
    const seen = new Set();
    let m;
    while ((m = linkRegex.exec(html)) !== null && items.length < 60) {
      const absUrl = new URL(m[1], 'https://timable.com').toString();
      const title = stripHtml(m[2]);
      if (title.length >= 3 && !seen.has(absUrl)) {
        seen.add(absUrl);
        items.push({ source: 'Timable HK', region: '香港', title, url: absUrl, snippet: title });
      }
    }
  } catch (err) {
    console.log(`   ⚠️ Timable HK 直拉受阻：${err.name}`);
  }
  return items;
}

async function buildOfficialEventIndex() {
  console.log('📡 【第 1 層】直拉香港一手官方活動與主辦清單...');
  const [ln, tf, kk, tm] = await Promise.all([
    fetchLiveNationHKIndex(),
    fetchTicketflapHKIndex(),
    fetchKktixHKIndex(),
    fetchTimableHKIndex()
  ]);
  const all = [...ln, ...tf, ...kk, ...tm];
  console.log(`   ✅ 清單抓取完成：Live Nation (${ln.length})｜Ticketflap (${tf.length})｜KKTIX (${kk.length})｜Timable (${tm.length})｜合計 ${all.length} 筆\n`);
  return all;
}

// ==================== 6. 第二／三層：Google News RSS ＋ Yahoo HK / DDG 搜尋 ====================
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
      if (title && !JUNK_TITLE_REGEX.test(title)) {
        items.push({ source: 'GoogleNewsHK', title, url: link, snippet: desc, pubDate });
      }
    }
  } catch {}
  return items;
}

async function fetchYahooHKSearch(query, limit = 8) {
  const url = `https://hk.search.yahoo.com/search?p=${encodeURIComponent(query)}&ei=UTF-8`;
  const items = [];
  try {
    const res = await fetchWithTimeout(url, {}, 10000);
    if (!res.ok) return items;
    const html = await res.text();

    // 提取 Yahoo 搜尋卡片的 /RU=.../RK= 真實跳轉網址與標題摘要
    const cardRegex = /<div[^>]*class="[^"]*dd algo[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/li>/gi;
    const seen = new Set();
    let m;
    while ((m = cardRegex.exec(html)) !== null && items.length < limit) {
      const block = m[1];
      const ruMatch = block.match(/\/RU=([^\/"']+)\/RK=/i);
      const rawHrefMatch = block.match(/href="(https?:\/\/[^"]+)"/i);
      let realUrl = '';
      if (ruMatch) {
        try { realUrl = decodeURIComponent(ruMatch[1]); } catch {}
      } else if (rawHrefMatch && !/yahoo\.com/i.test(rawHrefMatch[1])) {
        realUrl = rawHrefMatch[1];
      }
      if (!realUrl || isScalperUrl(realUrl) || seen.has(realUrl)) continue;
      seen.add(realUrl);

      const h3Match = block.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
      const title = stripHtml(h3Match ? h3Match[1] : '').slice(0, 140);
      const snippet = stripHtml(block).slice(0, 320);
      if (title && !JUNK_TITLE_REGEX.test(title)) {
        items.push({ source: 'YahooHK', title, url: realUrl, snippet });
      }
    }

    // 後備：若 Yahoo DOM 改版，仍掃描所有 /RU= 連結
    if (items.length === 0) {
      const ruAll = /\/RU=([^\/"']+)\/RK=/gi;
      while ((m = ruAll.exec(html)) !== null && items.length < limit) {
        try {
          const decoded = decodeURIComponent(m[1]);
          if (decoded.startsWith('http') && !/yahoo\.com|google\.com/i.test(decoded) && !isScalperUrl(decoded) && !seen.has(decoded)) {
            seen.add(decoded);
            items.push({ source: 'YahooHK', title: decoded, url: decoded, snippet: '' });
          }
        } catch {}
      }
    }
  } catch {}
  return items;
}

async function fetchDuckDuckGoHtml(query, limit = 6) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const items = [];
  try {
    const res = await fetchWithTimeout(url, {}, 10000);
    if (!res.ok) return items;
    const html = await res.text();
    const blockRegex = /<div class="result[^"]*">([\s\S]*?)<\/div>\s*<\/div>/gi;
    const seen = new Set();
    let m;
    while ((m = blockRegex.exec(html)) !== null && items.length < limit) {
      const block = m[1];
      const aMatch = block.match(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
      if (!aMatch) continue;
      let href = decodeXmlEntities(aMatch[1]);
      const uddg = href.match(/uddg=([^&]+)/i);
      if (uddg) {
        try { href = decodeURIComponent(uddg[1]); } catch {}
      }
      if (!href.startsWith('http') || isScalperUrl(href) || seen.has(href)) continue;
      seen.add(href);
      const title = stripHtml(aMatch[2]);
      const snipMatch = block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/i);
      const snippet = stripHtml(snipMatch ? snipMatch[1] : '');
      if (title && !JUNK_TITLE_REGEX.test(title)) {
        items.push({ source: 'DDG', title, url: href, snippet });
      }
    }
  } catch {}
  return items;
}

/**
 * 深度抓取目標網頁全文，圍繞歌手／門票關鍵字擷取高價值段落，並從 HTML 內收割官方售票網直達連結
 */
function extractFocusedExcerpt(fullText, aliases, maxLen = 2800) {
  if (fullText.length <= maxLen) return fullText;
  const low = fullText.toLowerCase();
  const focusKeywords = [
    ...aliases.map(a => a.toLowerCase()),
    '票價', '公開發售', '優先訂票', '開賣', '快達票', 'cityline', 'urbtix', 'ticketflap', '演出時間', '陣容', 'lineup'
  ];

  // 先取開頭 900 字（通常含演出日期、場地、摘要）
  let out = fullText.slice(0, 900);
  const usedRanges = [[0, 900]];

  for (const kw of focusKeywords) {
    if (out.length >= maxLen) break;
    if (!kw || kw.length < 2) continue;
    const idx = low.indexOf(kw, 900);
    if (idx > -1) {
      const start = Math.max(900, idx - 220);
      const end = Math.min(fullText.length, idx + 480);
      const overlaps = usedRanges.some(([s, e]) => start < e && end > s);
      if (!overlaps) {
        usedRanges.push([start, end]);
        out += ' ... ' + fullText.slice(start, end);
      }
    }
  }
  return out.slice(0, maxLen);
}

async function deepFetchPages(candidateUrls, aliases, maxPages = 4) {
  const priorityDomains = [
    'livenation.hk', 'ticketflap.com', 'kktix.cc', 'kktix.com', 'hkticketing.com',
    'cityline.com', 'urbtix.hk', 'westk.hk', 'clockenflap.com', 'cotaiticketing.com',
    'galaxyticketing.com', 'timable.com', 'klook.com', 'hk01.com', 'ulifestyle.com.hk',
    'timeout.com', 'weekendhk.com', 'holidaysmart.io', 'stheadline.com', 'am730.com.hk',
    'voguehk.com', 'elle.com.hk', 'mingpao.com', 'yahoo.com'
  ];

  const scored = candidateUrls
    .filter(u => u && u.startsWith('http') && !/news\.google\.com|youtube\.com|instagram\.com|facebook\.com|tiktok\.com|threads\.net|wikipedia\.org/i.test(u) && !isScalperUrl(u))
    .map(u => {
      const low = u.toLowerCase();
      let score = 0;
      if (isOfficialDeepTicketUrl(u)) score += 100;
      const idx = priorityDomains.findIndex(d => low.includes(d));
      if (idx > -1) score += (50 - idx);
      return { url: u, score };
    })
    .sort((a, b) => b.score - a.score);

  const uniqueUrls = [];
  for (const s of scored) {
    if (!uniqueUrls.includes(s.url)) uniqueUrls.push(s.url);
    if (uniqueUrls.length >= maxPages) break;
  }

  const fetchedPages = [];
  const harvestedOfficialUrls = new Set();

  for (const url of uniqueUrls) {
    if (isOfficialDeepTicketUrl(url)) harvestedOfficialUrls.add(url);
    try {
      const res = await fetchWithTimeout(url, { redirect: 'follow' }, 9000);
      if (!res.ok) continue;
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('text/html') && !ct.includes('application/xhtml')) continue;

      const html = (await res.text()).slice(0, 350000);
      const linksInside = extractOfficialUrlsFromHtml(html, res.url || url);
      linksInside.forEach(l => harvestedOfficialUrls.add(l));

      const cleanText = stripHtml(html);
      if (cleanText.length >= 120) {
        fetchedPages.push({
          url: res.url || url,
          excerpt: extractFocusedExcerpt(cleanText, aliases, 2600)
        });
      }
    } catch {}
  }

  return {
    fetchedPages,
    harvestedOfficialUrls: Array.from(harvestedOfficialUrls)
  };
}

// ==================== 7. 動態《歌手身分檔》(Artists_Profile) ====================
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
  // 先做一次快速搜尋協助 AI 準確鎖定獨立/冷門歌手（例如 pami -> 徐嘉琳 / Pamiga Sooksawee）
  const [yRes, gRes] = await Promise.all([
    fetchYahooHKSearch(`${rawInput} 歌手 OR 樂隊 OR 演唱會 OR 音樂節`, 4),
    fetchGoogleNewsRss(`"${rawInput}" (歌手 OR 樂隊 OR 演唱會 OR 音樂節)`, 4)
  ]);
  const hints = [...yRes, ...gRes]
    .map(x => `- ${x.title}：${x.snippet}`)
    .join('\n')
    .slice(0, 1800);

  const prompt = `你是音樂資料庫管理員。用戶輸入想追蹤的歌手／團體名稱為：「${rawInput}」。
請參考以下香港搜尋參考摘要，辨識最著名且最符合香港樂迷語境的音樂人，建立標準《歌手身分檔》。
只輸出純 JSON（不要 Markdown）：
{
  "canonical_artist": "標準顯示名稱（例：陳奕迅 (Eason Chan)、Charlie Puth、pami (徐嘉琳)、BIGBANG）",
  "en_name": "主要英文或羅馬拼音名",
  "aliases": ["包含中文名、英文全名、常用藝名/暱稱的 3 至 6 個檢索別名"],
  "identity_note": "15至30字身分特徵備註，用於防止同名撞人（例：泰國華裔獨立創作女歌手，原名 Pamiga Sooksawee）",
  "category": "hkpop 或 mandopop 或 kpop 或 jpop 或 intl 或 indie"
}

搜尋參考摘要：
${hints || '（無額外摘要，請依專業音樂知識判斷）'}`;

  const aiProfile = await callGeminiJson(prompt, `建檔:${rawInput}`);
  const profile = {
    canonical_artist: String(aiProfile.canonical_artist || rawInput).trim(),
    en_name: String(aiProfile.en_name || rawInput).trim(),
    aliases: Array.from(new Set([rawInput, aiProfile.canonical_artist, aiProfile.en_name, ...(aiProfile.aliases || [])].filter(Boolean))),
    identity_note: String(aiProfile.identity_note || '').trim(),
    category: String(aiProfile.category || 'general').trim(),
    isNew: true
  };

  // 立即寫入 Artists_Profile，供日後永久重用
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

// ==================== 8. 核心：多源搜證 ＋ 深度抓取 ＋ AI 交叉核對 ====================
function matchOfficialIndexForArtist(officialIndex, profile, region) {
  const aliases = (profile.aliases || [profile.canonical_artist])
    .map(a => String(a).toLowerCase().trim())
    .filter(a => a.length >= 2);

  return officialIndex.filter(item => {
    if (item.region !== region) return false;
    const hay = `${item.title} ${item.snippet} ${item.url}`.toLowerCase();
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
    ...(profile.aliases || []).slice(0, 3)
  ].filter(x => x && x.length >= 2)));

  const kwOr = mainTerms.slice(0, 3).map(t => `"${t}"`).join(' OR ');
  const primarySearchName = mainTerms[0];

  // 1. 第一層：一手官方活動清單比對
  const officialHits = matchOfficialIndexForArtist(officialIndex, profile, region);

  // 2. 第二／三層：並行跑 Google News RSS (含音樂節) ＋ Yahoo HK ＋ DDG 狙擊官方售票頁
  const gQueryMain = `(${kwOr}) ${regMeta.queryTerms} (演唱會 OR 音樂節 OR 開騷 OR 門票 OR 公售 OR 優先 OR 演出陣容 OR Concert OR Festival)`;
  const gQueryTicket = `(${kwOr}) "${region}" (快達票 OR Cityline OR URBTIX OR Ticketflap OR "Live Nation" OR KKTIX OR 票價 OR 優先訂票 OR 金光票務 OR 銀河票務)`;
  const webQueryDetail = `${primarySearchName} ${region} 2026 OR 2027 演唱會 OR 音樂節 門票 票價 優先`;
  const webQueryTicketSniper = `${primarySearchName} ${region} (hkticketing OR livenation OR cityline OR urbtix OR ticketflap OR kktix OR timable OR cotaiticketing OR galaxyticketing)`;

  const [gMain, gTicket, yDetail, ySniper, ddgSniper] = await Promise.all([
    fetchGoogleNewsRss(gQueryMain, 8),
    fetchGoogleNewsRss(gQueryTicket, 6),
    fetchYahooHKSearch(webQueryDetail, 6),
    fetchYahooHKSearch(webQueryTicketSniper, 6),
    fetchDuckDuckGoHtml(webQueryTicketSniper, 5)
  ]);

  const allSnippets = [...officialHits, ...gMain, ...gTicket, ...yDetail, ...ySniper, ...ddgSniper];
  const candidateUrls = [
    ...officialHits.map(x => x.url),
    ...ySniper.map(x => x.url),
    ...ddgSniper.map(x => x.url),
    ...yDetail.map(x => x.url)
  ];

  // 3. 深度抓網頁內文 ＋ 收割隱藏的官方售票直達連結
  const deep = await deepFetchPages(candidateUrls, mainTerms, 4);

  // 4. 實測驗證收割到的候選官方售票連結
  const rawCandidateTicketUrls = Array.from(new Set([
    ...deep.harvestedOfficialUrls,
    ...candidateUrls.filter(u => isOfficialDeepTicketUrl(u))
  ]));

  const verifiedTicketUrls = [];
  for (const u of rawCandidateTicketUrls.slice(0, 6)) {
    if (await verifyOfficialTicketUrl(u)) {
      verifiedTicketUrls.push(u);
    }
  }

  console.log(`   🔎 [${profile.canonical_artist} - ${region}] 搜證完成：官方清單(${officialHits.length})｜新聞(${gMain.length + gTicket.length})｜網頁(${yDetail.length + ySniper.length + ddgSniper.length})｜深抓全文(${deep.fetchedPages.length})｜驗證真Link(${verifiedTicketUrls.length})`);

  if (allSnippets.length === 0 && deep.fetchedPages.length === 0) {
    return [];
  }

  // 5. 組裝真實證據包交給 Gemini 做嚴格交叉核對
  const snippetBlock = allSnippets.slice(0, 18).map((it, idx) =>
    `[摘要${idx + 1}｜${it.source}${it.pubDate ? '｜' + it.pubDate : ''}] ${it.title}\n網址：${it.url}\n內容：${String(it.snippet || '').slice(0, 260)}`
  ).join('\n\n');

  const fullPageBlock = deep.fetchedPages.map((p, idx) =>
    `[深抓網頁全文${idx + 1}] 網址：${p.url}\n內文摘錄：${p.excerpt}`
  ).join('\n\n');

  const ticketUrlsBlock = verifiedTicketUrls.length > 0
    ? verifiedTicketUrls.map((u, i) => `  ${i + 1}. ${u}`).join('\n')
    : '  （暫未抓到已驗證之單場深層購票專頁網址）';

  const todayHK = getTodayHKStr();

  const auditPrompt = `今天香港時間是：${todayHK}。
你是「R!Concert V2 極度嚴謹的演唱會與音樂節核對總編輯」。
請【嚴格根據以下實時抓取的網頁原文與摘要】進行交叉核對，找出目標歌手在「${region}」於 2026 至 2027 年的所有【已確認個人/團體專場演唱會】及【已確認參演之音樂節／大型音樂演出】。

【目標歌手身分鎖定（嚴防同名撞人）】：
- 標準名稱：${profile.canonical_artist}
- 英文名：${profile.en_name}
- 別名：${(profile.aliases || []).join(' / ')}
- 身分特徵：${profile.identity_note}

【嚴格核對鐵律】：
1. **身分驗明正身**：必須確定證據中的演出者真的是上述目標歌手（符合身分特徵），絕不可張冠李戴，也不可將他人作品展、歌迷見面會、快閃店或純八卦納入。
2. **專場與音樂節並重（分別建項）**：
   - 若為個人或團體專場，event_type 填 "SOLO"。
   - 若為音樂節／大型拼盤參演（例如 Clockenflap、西九音樂節、Waterbomb 等，即使歌手並非壓軸頭條，只要陣容名單確實包含該歌手），event_type 填 "FESTIVAL"！
   - 若同一歌手在${region}同時有專場和音樂節，請分別輸出兩個獨立物件。
3. **以最新改期／加推資料為準**：若某場次曾宣布延期、改期或轉場館（例：原定 2026 年改至 2027 年），必須以最新公布的場館、日期、票價與售票時間為準。
4. **音樂節演出次序時間 (set_time_info)**：
   - 當 event_type 為 "FESTIVAL" 時，若證據有寫具體出場日期、舞台或時段（例：12月6日 17:30 舞台名），請準確填寫；若只知音樂節日期而未知幾點出場，請填寫「官方尚未公布具體出場時間（通常開騷前 1–2 週公布）」。
   - 當 event_type 為 "SOLO" 時填 ""。
5. **嚴禁捏造**：所有日期、場地、票價、優先與公售時間必須來自下方證據，找不到就老實填「待定」，絕不可把「新聞發佈日」誤當「演出日」。
6. **機器時間 ISO (+08:00)**：凡是有明確年月日（及時間）的演出日、優先開賣日、公開發售日，必須輸出標準 ISO 字串（例："2026-11-27T12:00:00+08:00"，若無寫鐘數則時間填 T00:00:00+08:00）；無明確日期則填 ""。
7. **已驗證官方直達連結 (verified_direct_url)**：必須從下方【已通過實測之官方購票專頁候選清單】挑選最吻合該場次的一條完整網址；若清單為空或無對應此場次的網址，一律填 ""，嚴禁自編網址或填新聞報導連結！
8. **狀態 status 定義**：
   - "ENCORE_ON_SALE"：最新宣布加場或加推門票
   - "ON_SALE"：正在公開發售／優先發售中，或已公布確切開賣日期時間
   - "ANNOUNCED"：已官宣開騷或參演音樂節，售票詳情待公布
   - "SOLD_OUT"：本輪門票已明確售罄（但尚未演出）
   - "PAST_CONCERT"：演出結束日期早於今天（${todayHK}）

【已通過實測之官方購票專頁候選清單】：
${ticketUrlsBlock}

【深抓網頁全文】：
${fullPageBlock || '（無深抓全文）'}

【新聞與搜尋摘要】：
${snippetBlock}

請只回傳純 JSON（不要 Markdown、不要多餘解釋）：
{
  "events": [
    {
      "event_slug": "簡短穩定英文代號，例 2027-04-solo 或 2026-12-clockenflap",
      "event_type": "SOLO 或 FESTIVAL",
      "event_title": "官方演唱會或音樂節正式名稱",
      "venue": "具體場館名稱 或 待定",
      "event_date_text": "清晰演出日期、星期及場數 或 待定",
      "event_start_iso": "YYYY-MM-DDTHH:mm:ss+08:00 或 空字串",
      "event_end_iso": "YYYY-MM-DDTHH:mm:ss+08:00 或 空字串",
      "set_time_info": "音樂節出場日期/舞台/時段 或 空字串",
      "price_info": "由高至低列出所有票價等級（嚴禁只寫XX起） 或 待定",
      "presale_text": "優先訂票資格、平台及具體開賣日期時間 或 待定",
      "presale_start_iso": "YYYY-MM-DDTHH:mm:ss+08:00 或 空字串",
      "public_sale_text": "公開發售平台、具體開賣日期時間及狀態 或 待定",
      "public_sale_start_iso": "YYYY-MM-DDTHH:mm:ss+08:00 或 空字串",
      "status": "ENCORE_ON_SALE / ON_SALE / ANNOUNCED / SOLD_OUT / PAST_CONCERT",
      "verified_direct_url": "從候選清單選出之官方購票專頁網址 或 空字串",
      "platform_ids": ["從 hkticketing, cityline, urbtix, ticketflap, kktix, livenation, klook, trip, fantopia, bookyay, popticket, artmate, westk, clockenflap, cotaiticketing, galaxymacau, macauticket, damai, weverse 選出有實際關聯的 1 至 3 個 ID"],
      "source_urls": ["1 至 2 條支持以上資料的真實參考網址"]
    }
  ]
}`;

  const aiResult = await callGeminiJson(auditPrompt, `核對:${profile.canonical_artist}/${region}`);
  const rawEvents = Array.isArray(aiResult?.events) ? aiResult.events : [];

  // 二次程式把關：強制校驗 verified_direct_url 必須是真白名單連結、防 AI 亂塞新聞連結
  const validatedEvents = [];
  for (const ev of rawEvents) {
    if (!ev || !ev.event_title) continue;
    let directUrl = String(ev.verified_direct_url || '').trim();
    if (directUrl && !verifiedTicketUrls.includes(directUrl)) {
      // 若 AI 自行挑了內文其他連結，必須重新過白名單關卡
      directUrl = isOfficialDeepTicketUrl(directUrl) ? directUrl : '';
    }

    // 精準單選官方平台（不胡亂塞無關售票網）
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
      source_urls: (Array.isArray(ev.source_urls) ? ev.source_urls : []).filter(u => String(u).startsWith('http')).slice(0, 2)
    });
  }

  return validatedEvents;
}

// ==================== 9. 事件去重比對 ＋ 4 類精準觸發判斷 ====================
function findExistingEvent(newEv, existingEvents) {
  const exact = existingEvents.find(e => String(e.event_id).toLowerCase() === newEv.event_id.toLowerCase());
  if (exact) return exact;

  // 若 slug 微調但同歌手＋同地區＋同類型＋同年份（或標題高度相似），沿用舊 event_id 防重複行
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

  // 1. 新官宣 / 音樂節確認
  if (!prevFlags.has('ANNOUNCED')) {
    triggers.push({ flag: 'ANNOUNCED', badge: newEv.event_type === 'FESTIVAL' ? '🎪 音樂節參演陣容確認' : '📢 新演唱會官宣確認', color: '#10b981' });
  }
  // 2. 優先訂票詳情出爐
  const hasPresale = newEv.presale_text && newEv.presale_text !== '待定' && !/未公布|無優先|不設/.test(newEv.presale_text);
  if (hasPresale && !prevFlags.has('PRESALE')) {
    triggers.push({ flag: 'PRESALE', badge: '💳 優先訂票詳情出爐', color: '#f59e0b' });
  }
  // 3. 已驗證官方直達連結上架
  if (newEv.verified_direct_url && !prevFlags.has('DIRECT_LINK')) {
    triggers.push({ flag: 'DIRECT_LINK', badge: '⚡ 已驗證官方直達購票頁上架', color: '#f59e0b' });
  }
  // 4. 開賣前 24 小時搶飛鬧鐘
  if (isWithinNext24Hours(newEv.presale_start_iso) && !prevFlags.has('REMIND_24H_PRESALE')) {
    triggers.push({ flag: 'REMIND_24H_PRESALE', badge: '⏰ 最後倒數！優先訂票將於 24 小時內開賣', color: '#e11d48' });
  }
  if (isWithinNext24Hours(newEv.public_sale_start_iso) && !prevFlags.has('REMIND_24H_PUBLIC')) {
    triggers.push({ flag: 'REMIND_24H_PUBLIC', badge: '⏰ 最後倒數！公開發售將於 24 小時內開賣', color: '#e11d48' });
  }
  // 5. 音樂節演出次序時段更新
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
  if (!ev) {
    return { region, flag: regMeta.flag, found: false };
  }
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

// ==================== 10. 主流程 ====================
async function main() {
  console.log('==============================================================');
  console.log(`🚀 R!Concert V2 核對引擎啟動｜模式：${DRY_RUN ? '🧪 DRY_RUN（只寫入 Sheet＋模擬發信）' : '🔥 LIVE（正式發信）'}`);
  console.log(`🌏 本次涵蓋地區：${ALLOWED_REGIONS.join('、')}｜香港時間：${getTodayHKStr()}`);
  console.log('==============================================================\n');

  if (!GAS_API_URL || !GAS_API_SECRET) {
    throw new Error('缺少 GAS_API_URL 或 GAS_API_SECRET 環境變數');
  }

  // 1. 讀取 Google Sheets 現況
  const state = await callGas({ action: 'engine_get_state' });
  if (!state.success) throw new Error('讀取 GAS 狀態失敗：' + state.message);

  const subscriptions = state.subscriptions || [];
  const profiles = state.profiles || [];
  const existingEvents = state.events || [];
  console.log(`📋 已載入資料庫：有效訂閱 ${subscriptions.length} 筆｜歌手檔 ${profiles.length} 筆｜既有事件 ${existingEvents.length} 筆\n`);

  if (subscriptions.length === 0) {
    console.log('ℹ️ 目前 Subscriptions 分頁中沒有 status = Active 的訂閱紀錄，請先加入測試歌手。');
    await callGas({
      action: 'engine_log_patrol',
      log: {
        run_type: DRY_RUN ? 'DAY2_DRY_RUN' : 'PATROL',
        status: 'EMPTY',
        watched_count: 0,
        updated_count: 0,
        emails_sent: 0,
        ai_engine_msg: '無生效中訂閱',
        notes: '請於 Subscriptions 分頁新增 Active 測試列'
      }
    });
    return;
  }

  // 2. 直拉一手官方活動清單（全場共用一次）
  const officialIndex = await buildOfficialEventIndex();

  // 3. 整理每位歌手＋地區之監察任務（同步自動完成新歌手建檔）
  const watchGroups = new Map(); // key = canonical_artist__region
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

  console.log(`\n🎯 共整理出 ${watchGroups.size} 組【歌手 × 地區】核對任務，開始逐一深挖核對：\n`);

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
        if (oldEv) {
          ev.event_id = String(oldEv.event_id);
        }

        const { triggers, nextFlags } = evaluateNotificationTriggers(ev, oldEv);
        ev.notified_flags = nextFlags;

        // 寫入 Google Sheet Concert_Events
        await callGas({ action: 'engine_upsert_event', event: ev });
        updatedEventsCount++;

        // 更新本地快取防止重複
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

        // 若有符合 4 類觸發且非 DRY_RUN，寄發 BCC 通知（首次訂閱者由下方統一寄首封報告，避免重複收信）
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
            aiStatusMsg: `✅ ${AI_STATS.lastSuccess}（核對完成）`,
            cards: [toEmailCard(ev, region, topTrigger)]
          };

          if (DRY_RUN) {
            console.log(`      🧪 [DRY_RUN 模擬發信] 主旨：${emailPayload.subject} -> 收件人 ${nonInitialEmails.length} 位`);
          } else {
            await callGas({ action: 'engine_send_email', emailPayload });
            emailsSentCount += nonInitialEmails.length;
            console.log(`      📩 已發送更新通知信至 ${nonInitialEmails.length} 位訂閱者`);
          }
        }
      }
    } catch (err) {
      console.log(`   ❌ 核對失敗：${err.message}`);
    }

    await sleep(1000);
  }

  // 4. 處理首次訂閱確認報告（DRY_RUN 只印預覽，不改 initial_scan_done，待 Day 3 上線即自動實發）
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
        if (evs.length === 0) {
          cards.push(toEmailCard(null, reg, null));
        } else {
          evs.forEach(ev => cards.push(toEmailCard(ev, reg, null)));
        }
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
        aiStatusMsg: `✅ ${AI_STATS.lastSuccess}（雙軌實測核對）`,
        cards
      };

      if (DRY_RUN) {
        console.log(`   🧪 [DRY_RUN 首封確認信預覽] 給 ${emailPayload.to}｜主旨：${emailPayload.subject}（含 ${cards.length} 張情報卡）`);
      } else {
        await callGas({ action: 'engine_send_email', emailPayload });
        emailsSentCount++;
        scannedIds.push(sub.sub_id);
        canonMap[sub.sub_id] = profile.canonical_artist;
        console.log(`   📩 已寄出首封報告至 ${emailPayload.to}（${profile.canonical_artist}）`);
      }
    }

    if (!DRY_RUN && scannedIds.length > 0) {
      await callGas({ action: 'engine_mark_scanned', subIds: scannedIds, canonicalArtistMap: canonMap });
    }
  }

  // 5. 寫入巡邏打卡紀錄至 System_Logs
  const aiSummary = `${AI_STATS.lastSuccess}｜呼叫 ${AI_STATS.calls} 次・秒切 ${AI_STATS.failovers} 次`;
  await callGas({
    action: 'engine_log_patrol',
    log: {
      run_type: DRY_RUN ? 'DAY2_DRY_RUN' : 'PATROL',
      status: 'OK',
      watched_count: watchGroups.size,
      updated_count: updatedEventsCount,
      emails_sent: emailsSentCount,
      ai_engine_msg: aiSummary,
      notes: DRY_RUN ? 'Day 2 港澳核心引擎實測（未實發信，資料已寫入 Sheet）' : '自動巡邏完成'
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
          run_type: DRY_RUN ? 'DAY2_DRY_RUN' : 'PATROL',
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
