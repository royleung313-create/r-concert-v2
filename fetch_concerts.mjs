/**
 * R!Concert V2 — 港澳台三地核心核對引擎 (v2.6.5 地區防搶位＋長網頁完整讀取版)
 * --------------------------------------------------------------------
 * v2.6.5 精準除錯（不動 AI 核對鐵律與原有 3 路搜證，專治跨區搶位與長網頁截斷）：
 * 1. 地區標題加／扣分＋深抓名額平衡：查香港站時標題含香港／紅館／啟德等加分，明顯屬外地（如耶誕城／台北／澳門）
 *    自動扣分；近 30 日通道最多佔 4 個解碼名額，確保原本 3 路穩陣通道永不被擠走。
 * 2. 長網頁防攔腰截斷：將原始 HTML 上限由 420KB 放寬至 1.5MB，先完整剝除 <head>/<script>/<style>
 *    再擷取正文，避免大型媒體頁（如香港01）未讀到內文即被斬斷。
 * 3. Log 加印「深抓明細」：清楚列出前幾篇解碼頁的抓取狀態（成功字數／HTTP狀態碼／逾時）與網域，
 *    一眼分辨是否遇上媒體反爬蟲擋 IP。
 *
 * 完整繼承 v2.6.4 / v2.6.2 / v2.6.1 / v2.6 / v2.5 全部功能：
 * 1. Email 情報卡強制排序（解決舊場次佔據開信頂部問題）：
 *    首封確認報告依序置頂「加場發售 → 發售中 → 已官宣 → 已售罄 → 監察中」，
 *    所有「已結束 (PAST_CONCERT)」舊場次強制沉底；同狀態下按開騷日期由近至遠排列。
 * 2. 修復跨年新巡演撞名吞通知 Bug (findExistingEvent)：
 *    當新舊場次具明確不同年份（例：2026 舊騷 vs 2027 新巡演），不再因標題前 8 字相同而誤判為同一場，
 *    避免新一年巡演繼承舊場 notified_flags 而漏寄官宣通知。
 * 3. 修復跨年演出日期誤判 Bug (enforceDateStatusGuard)：
 *    如遇「2026年12月31日至2027年1月2日」等跨年場次且無 ISO 日期時，改取正確結束年份，避免誤標已結束。
 * 4. 修復電郵空白字元防重寄與寄信容錯：
 *    統一 trim 電郵避免首封與更新信雙重發送；更新通知改為確認發信成功後才鎖定 notified_flags；
 *    首封確認報告逐筆 try/catch 保護，防止單一電郵失敗中斷其他新用戶的狀態標記；
 *    連結提取補齊 \u003d 轉義解碼。
 * 5. 完整繼承 v2.6.1 / v2.6 / v2.5 防線：Log 電郵自動遮罩、音樂節跟歌手演出日計結束、
 *    已售罄不補發買飛通知、過期 14 日賣飛防呆、購票頁實測預讀、跨區與平台一致攔截、雙 Key 秒切。
 */

const PRIMARY_KEY = (process.env.GEMINI_PRIMARY_KEY || '').trim();
const BACKUP_KEY = (process.env.GEMINI_BACKUP_KEY || '').trim();
const GAS_API_URL = (process.env.GAS_API_URL || '').trim();
const GAS_API_SECRET = (process.env.GAS_API_SECRET || '').trim();
const DRY_RUN = String(process.env.DRY_RUN ?? 'false').toLowerCase() === 'true';
const ALLOWED_REGIONS = String(process.env.TARGET_REGIONS || '香港,澳門,台灣')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const GEMINI_MODEL_POOL = [
  { name: 'gemini-3.5-flash-lite', timeoutMs: 25000 },
  { name: 'gemini-flash-lite-latest', timeoutMs: 25000 },
  { name: 'gemini-3.5-flash', timeoutMs: 35000 }
];

const AI_STATS = {
  calls: 0,
  failovers: 0,
  lastSuccess: '尚未呼叫'
};

// ==================== 1. 港澳台地區與官方售票平台設定 ====================
const REGION_META = {
  '香港': {
    flag: '🇭🇰',
    newsLocale: { hl: 'zh-HK', gl: 'HK', ceid: 'HK:zh-Hant' },
    queryTerms: '("香港" OR "紅館" OR "啟德" OR "亞博" OR "西九" OR "麥花臣" OR "竹翠公園" OR "中環海濱" OR "演藝學院" OR "Clockenflap" OR "Hong Kong")',
    recentRegionTerms: '("香港" OR "紅館" OR "啟德" OR "亞博" OR "Hong Kong")',
    ticketKeywords: '票價 OR 公開發售 OR 優先訂票 OR 快達票 OR Cityline OR URBTIX OR Ticketflap OR "Live Nation" OR 懶人包 OR 附連結',
    festivalKeywords: '音樂節 OR Clockenflap OR Waterbomb OR 西九 OR 陣容 OR 時間表 OR Timetable OR Festival',
    defaultPlatforms: ['hkticketing', 'cityline', 'urbtix', 'ticketflap']
  },
  '澳門': {
    flag: '🇲🇴',
    newsLocale: { hl: 'zh-HK', gl: 'HK', ceid: 'HK:zh-Hant' },
    queryTerms: '("澳門" OR "威尼斯人" OR "銀河綜藝館" OR "倫敦人" OR "新濠影滙" OR "百老匯" OR "Macau")',
    recentRegionTerms: '("澳門" OR "威尼斯人" OR "銀河" OR "倫敦人" OR "Macau")',
    ticketKeywords: '票價 OR 公開發售 OR 優先訂票 OR 金光票務 OR 銀河票務 OR 澳門售票網 OR 大麥 OR 懶人包',
    festivalKeywords: '音樂節 OR 音樂盛典 OR 拼盤 OR 陣容 OR 時間表 OR Festival',
    defaultPlatforms: ['cotaiticketing', 'galaxymacau', 'macauticket', 'damai']
  },
  '台灣': {
    flag: '🇹🇼',
    newsLocale: { hl: 'zh-TW', gl: 'TW', ceid: 'TW:zh-Hant' },
    queryTerms: '("台灣" OR "台北" OR "高雄" OR "小巨蛋" OR "大巨蛋" OR "高雄巨蛋" OR "世運主場館" OR "北流" OR "高流" OR "林口體育館" OR "大港開唱" OR "Taipei" OR "Kaohsiung")',
    recentRegionTerms: '("台灣" OR "台北" OR "高雄" OR "小巨蛋" OR "大巨蛋")',
    ticketKeywords: '票價 OR 搶票 OR 售票 OR 購票連結 OR 售票網頁 OR 拓元 OR tixcraft OR KKTIX OR 寬宏 OR ibon OR 遠大 OR 年代售票 OR "Live Nation" OR 座位圖',
    festivalKeywords: '音樂節 OR 音樂祭 OR 大港開唱 OR 浪人祭 OR 浮現祭 OR 霓虹綠洲 OR 陣容 OR 時間表 OR Timetable OR Festival',
    defaultPlatforms: ['tixcraft', 'kktix', 'kham', 'ibon']
  }
};

// 購票頁內容跨區偵測特徵（用於剔除「查澳門卻抓到香港站紅館頁」等跨站錯 Link）
const REGION_PAGE_MARKERS = {
  '香港': {
    strong: /香港站|香港體育館|紅磡體育館|紅館|啟德體藝館|啟德主場館|啟德體育園|亞洲國際博覽館|亞博|香港演藝學院|麥花臣場館|西九文化區|中環海濱|竹翠公園|Hong\s*Kong\s*Coliseum|AsiaWorld-Expo|Kai\s*Tak/i,
    any: /香港|Hong\s*Kong|HK\$/i
  },
  '澳門': {
    strong: /澳門站|威尼斯人綜藝館|威尼斯人劇場|銀河綜藝館|倫敦人綜藝館|新濠影滙|澳門百老匯|澳門戶外表演區|金光綜藝館|Cotai\s*Arena|Galaxy\s*Arena|Londoner\s*Arena/i,
    any: /澳門|Macau|Macao|MOP/i
  },
  '台灣': {
    strong: /台灣站|臺灣站|台北站|臺北站|高雄站|台北小巨蛋|臺北小巨蛋|台北大巨蛋|臺北大巨蛋|高雄巨蛋|高雄國家體育場|世運主場館|台北流行音樂中心|高雄流行音樂中心|林口體育館|Taipei\s*Arena|Kaohsiung/i,
    any: /台灣|臺灣|台北|臺北|高雄|NT\$|TWD|新台幣/i
  }
};

// v2.6.5：新聞標題地區判別特徵（防外地新聞霸佔深抓名額）
const REGION_TITLE_HINTS = {
  '香港': /香港|紅館|紅磡|啟德|亞博|西九|麥花臣|竹翠公園|中環海濱|Clockenflap|Hong\s*Kong|HK/i,
  '澳門': /澳門|威尼斯人|銀河綜藝館|銀河|倫敦人|新濠影滙|百老匯|Macau|Macao/i,
  '台灣': /台灣|臺灣|台北|臺北|新北|耶誕城|高雄|台中|臺中|台南|臺南|桃園|小巨蛋|大巨蛋|北流|高流|林口|世運|大港開唱|Taipei|Kaohsiung/i
};

const PLATFORM_CATALOG = {
  // 港澳平台
  hkticketing: { id: 'hkticketing', name: 'HK Ticketing 快達票', role: '🎫 港澳官方主力售票網', url: 'https://hkt.hkticketing.com/hant/#/allEvents', color: '#e11d48', domains: ['hkticketing.com'], keywords: ['快達票', 'hkticketing', 'hk ticketing'], regions: ['香港', '澳門'] },
  cityline: { id: 'cityline', name: 'Cityline 購票通', role: '🎫 港澳官方主力售票網', url: 'https://shows.cityline.com/', color: '#e11d48', domains: ['cityline.com'], keywords: ['cityline', '購票通'], regions: ['香港', '澳門'] },
  urbtix: { id: 'urbtix', name: 'URBTIX 城市售票網', role: '🎫 香港官方主力售票網', url: 'https://www.urbtix.hk/', color: '#e11d48', domains: ['urbtix.hk'], keywords: ['urbtix', '城市售票網'], regions: ['香港'] },
  ticketflap: { id: 'ticketflap', name: 'Ticketflap 官方售票網', role: '🎫 香港專場 / 音樂節官方售票', url: 'https://www.ticketflap.com/zh-hant', color: '#0284c7', domains: ['ticketflap.com'], keywords: ['ticketflap'], regions: ['香港'] },
  livenation: { id: 'livenation', name: 'Live Nation HK 官方專頁', role: '⭐ 主辦方官方優先 / 購票入口', url: 'https://www.livenation.hk/', color: '#7c3aed', domains: ['livenation.hk'], keywords: ['livenation.hk', 'live nation hk', 'live nation'], regions: ['香港', '澳門'], isOrganizer: true },
  fantopia: { id: 'fantopia', name: 'Fantopia 官方售票', role: '🎫 港澳官方指定售票', url: 'https://www.fantopia.io/', color: '#9333ea', domains: ['fantopia.io'], keywords: ['fantopia'], regions: ['香港', '澳門'] },
  bookyay: { id: 'bookyay', name: 'Bookyay 官方售票', role: '🎫 香港活動 / 音樂節售票', url: 'https://www.bookyay.com/', color: '#0ea5e9', domains: ['bookyay.com'], keywords: ['bookyay'], regions: ['香港'] },
  popticket: { id: 'popticket', name: 'POPTICKET 撲飛', role: '🎫 香港獨立演出售票', url: 'https://www.popticket.hk/', color: '#db2777', domains: ['popticket.hk'], keywords: ['popticket', '撲飛'], regions: ['香港'] },
  artmate: { id: 'artmate', name: 'art-mate 售票網', role: '🎫 香港演出 / 音樂會售票', url: 'https://www.art-mate.net/', color: '#0d9488', domains: ['art-mate.net'], keywords: ['art-mate'], regions: ['香港'] },
  westk: { id: 'westk', name: '西九文化區官方購票', role: '🎪 西九音樂節 / 場館官方購票', url: 'https://www.westk.hk/tc', color: '#ca8a04', domains: ['westk.hk', 'westkowloon.hk'], keywords: ['西九文化區', 'westk', '自由爵士', '竹翠公園'], regions: ['香港'], isOrganizer: true },
  clockenflap: { id: 'clockenflap', name: 'Clockenflap 官方網站', role: '🎪 音樂節官方陣容與售票', url: 'https://www.clockenflap.com/', color: '#e11d48', domains: ['clockenflap.com'], keywords: ['clockenflap'], regions: ['香港'], isOrganizer: true },
  cotaiticketing: { id: 'cotaiticketing', name: '金光票務 Cotai Ticketing', role: '🎫 澳門威尼斯人 / 倫敦人官方售票', url: 'https://hk.cotaiticketing.com/', color: '#0284c7', domains: ['cotaiticketing.com'], keywords: ['金光票務', 'cotaiticketing', 'cotai ticketing'], regions: ['澳門'] },
  galaxymacau: { id: 'galaxymacau', name: '澳門銀河票務 Galaxy Ticketing', role: '🎫 澳門銀河 / 百老匯官方售票', url: 'https://www.galaxyticketing.com/', color: '#ca8a04', domains: ['galaxyticketing.com'], keywords: ['銀河票務', 'galaxyticketing', 'galaxy ticketing'], regions: ['澳門'] },
  macauticket: { id: 'macauticket', name: '澳門售票網 MacauTicket (廣星)', role: '🎫 澳門官方售票網', url: 'https://www.macauticket.com/', color: '#059669', domains: ['macauticket.com'], keywords: ['澳門售票網', '廣星', 'macauticket'], regions: ['澳門'] },

  // 台灣平台
  tixcraft: { id: 'tixcraft', name: '拓元售票系統 tixCraft', role: '🎫 台灣官方第一主力售票網', url: 'https://tixcraft.com/', color: '#0284c7', domains: ['tixcraft.com'], keywords: ['拓元', 'tixcraft'], regions: ['台灣'] },
  kham: { id: 'kham', name: '寬宏售票系統', role: '🎫 台灣官方主力售票網', url: 'https://kham.com.tw/', color: '#db2777', domains: ['kham.com.tw'], keywords: ['寬宏', 'kham'], regions: ['台灣'] },
  ibon: { id: 'ibon', name: 'ibon 售票系統', role: '🎫 台灣官方主力售票網', url: 'https://ticket.ibon.com.tw/', color: '#16a34a', domains: ['ticket.ibon.com.tw'], keywords: ['ibon'], regions: ['台灣'] },
  ticketplus: { id: 'ticketplus', name: 'Ticket Plus 遠大售票系統', role: '🎫 台灣官方主力售票網', url: 'https://ticketplus.com.tw/', color: '#2563eb', domains: ['ticketplus.com.tw'], keywords: ['遠大', 'ticket plus', 'ticketplus'], regions: ['台灣'] },
  eraticket: { id: 'eraticket', name: '年代售票 ERA Ticket', role: '🎫 台灣官方主力售票網', url: 'https://ticket.com.tw/', color: '#d97706', domains: ['ticket.com.tw'], keywords: ['年代售票', 'era ticket'], regions: ['台灣'] },
  famiticket: { id: 'famiticket', name: 'FamiTicket 全網購票網', role: '🎫 台灣官方售票網', url: 'https://www.famiticket.com.tw/', color: '#0d9488', domains: ['famiticket.com.tw'], keywords: ['famiticket', '全網購票網', '全家售票'], regions: ['台灣'] },
  livenationtw: { id: 'livenationtw', name: 'Live Nation Taiwan 官方專頁', role: '⭐ 台灣主辦方官方優先 / 購票入口', url: 'https://www.livenation.com.tw/', color: '#7c3aed', domains: ['livenation.com.tw'], keywords: ['live nation taiwan', '理想國', 'livenation.com.tw'], regions: ['台灣'], isOrganizer: true },
  indievox: { id: 'indievox', name: 'iNDIEVOX 獨立音樂售票', role: '🎪 台灣獨立演出 / 音樂祭售票', url: 'https://www.indievox.com/', color: '#ea580c', domains: ['indievox.com'], keywords: ['indievox'], regions: ['台灣'] },

  // 跨區共用平台
  kktix: { id: 'kktix', name: 'KKTIX 官方售票網', role: '🎫 港台主力 / 獨立演出售票', url: 'https://kktix.com/', color: '#059669', domains: ['kktix.cc', 'kktix.com'], keywords: ['kktix'], regions: ['香港', '台灣'] },
  klook: { id: 'klook', name: 'Klook 官方優先 / 門票專頁', role: '✈️ 官方優先套票 / 門票', url: 'https://www.klook.com/zh-HK/event/', color: '#ea580c', domains: ['klook.com'], keywords: ['klook', '客路'], regions: ['香港', '澳門', '台灣'] },
  trip: { id: 'trip', name: 'Trip.com 官方優先 / 門票專頁', role: '✈️ 官方率先發售 / 門票', url: 'https://hk.trip.com/events/', color: '#2563eb', domains: ['trip.com'], keywords: ['trip.com', '攜程'], regions: ['香港', '澳門', '台灣'] },
  damai: { id: 'damai', name: '大麥網 Damai', role: '🎫 大中華區官方指定售票', url: 'https://www.damai.cn/', color: '#db2777', domains: ['damai.cn'], keywords: ['大麥', 'damai'], regions: ['香港', '澳門'] },
  weverse: { id: 'weverse', name: 'Weverse 官方會員優先', role: '⭐ 官方 Fanclub 會員優先專區', url: 'https://weverse.io/', color: '#9333ea', domains: ['weverse.io'], keywords: ['weverse', '會員優先'], regions: ['香港', '澳門', '台灣'], isOrganizer: true }
};

const SCALPER_BLACKLIST = [
  'viagogo.com', 'viagogo.hk', 'viagogo.tw', 'stubhub.com', 'stubhub.hk', 'stubhub.tw',
  'carousell.com', 'carousell.com.hk', 'ticketbuynow.com', 'ticombo.com', 'gigsberg.com',
  'vividseats.com', 'ticketnetwork.com', 'seatgeek.com', 'gotickets.com', 'hello-tickets.com',
  'ypiao.com', 'yanchupiaowu.com', 'tixinn.com'
];

const OFFICIAL_DEEP_LINK_PATTERNS = [
  // 港澳深層購票專頁
  /^https?:\/\/hkt\.hkticketing\.com\/(?:hant|hans|en)\/#\/allEvents\/detail\?projectId=\d+/i,
  /^https?:\/\/premier\.hkticketing\.com\/shows\/show\.aspx\?sh=[a-z0-9_.-]+/i,
  /^https?:\/\/(?:priority|shows|venue|www|cultural)\.cityline\.com\/(?:tc|en|sc|Events|utsvInternet|202\d)\/.{4,}/i,
  /^https?:\/\/(?:www\.)?urbtix\.hk\/event-detail\/\d+\/?/i,
  /^https?:\/\/(?:www\.)?ticketflap\.com\/(?:zh-hant\/|en\/)?[a-z0-9][a-z0-9_-]{3,}/i,
  /^https?:\/\/(?:www\.)?livenation\.hk\/(?:show|event|artist-)\/[a-z0-9_./-]+/i,
  /^https?:\/\/(?:www\.)?fantopia\.io\/(?:events-tickets|event)\/[a-z0-9_./-]+/i,
  /^https?:\/\/(?:www\.)?bookyay\.com\/events\/[a-z0-9_.-]+/i,
  /^https?:\/\/(?:www\.)?popticket\.hk\/event\/[a-z0-9_.-]+/i,
  /^https?:\/\/(?:www\.)?art-mate\.net\/doc\/\d+/i,
  /^https?:\/\/(?:www\.)?(?:westk|westkowloon)\.hk\/(?:tc|en)\/event\/[a-z0-9_./-]+/i,
  /^https?:\/\/(?:www\.)?clockenflap\.com\/(?:tickets|lineup|schedule|zh-hant\/tickets|zh-hant\/lineup|zh-hant\/schedule)/i,
  /^https?:\/\/(?:hk\.|www\.)?cotaiticketing\.com\/[a-z0-9_./-]{8,}/i,
  /^https?:\/\/(?:www\.)?galaxyticketing\.com\/[a-z0-9_./-]{8,}/i,
  /^https?:\/\/(?:www\.)?macauticket\.com\/TicketWeb2023\/programme\/[a-z0-9_.-]+/i,
  /^https?:\/\/detail\.damai\.cn\/item\.htm\?id=\d+/i,

  // 台灣深層購票專頁
  /^https?:\/\/tixcraft\.com\/activity\/(?:detail|game)\/[a-z0-9_.-]+/i,
  /^https?:\/\/[a-z0-9-]+\.kktix\.cc\/events\/[a-z0-9_.-]+/i,
  /^https?:\/\/(?:www\.)?kktix\.com\/events\/[a-z0-9_.-]+/i,
  /^https?:\/\/(?:www\.)?kham\.com\.tw\/application\/UTK0[12]\/UTK0[12]01_[^"'<>\s]+/i,
  /^https?:\/\/ticket\.ibon\.com\.tw\/ActivityInfo\/Details\/\d+/i,
  /^https?:\/\/ticketplus\.com\.tw\/activity\/[a-z0-9_-]+/i,
  /^https?:\/\/(?:www\.)?ticket\.com\.tw\/application\/UTK0[12]\/UTK0[12]01_[^"'<>\s]+/i,
  /^https?:\/\/(?:www\.)?famiticket\.com\.tw\/Home\/Activity\/Info\/[a-zA-Z0-9_%+-]+/i,
  /^https?:\/\/(?:www\.)?livenation\.com\.tw\/(?:show|event|artist-)\/[a-z0-9_./-]+/i,
  /^https?:\/\/(?:www\.)?indievox\.com\/activity\/detail\/[a-z0-9_.-]+/i,

  // 跨區旅遊票務專頁
  /^https?:\/\/(?:www\.)?klook\.com\/(?:zh-HK|en-HK|zh-TW)\/(?:event-detail|activity)\/[a-z0-9_-]+/i,
  /^https?:\/\/(?:hk\.|tw\.|www\.)?trip\.com\/(?:events|things-to-do)\/[a-z0-9_./-]{6,}/i
];

// 新聞標題層過濾：排除展覽、電影放映、快閃店、打卡、八卦、詐騙（絕不過濾音樂節與音樂祭）
const JUNK_TITLE_REGEX = /展覽|媒體展|特展|藝術展|紀念展|攝影展|巡迴展|exhibition|演唱會電影|紀錄片|大銀幕|戲院|影院|放映|movie|screening|打卡位|自拍亭|快閃店|pop-up|應援咖啡|野生捕獲|飯拍|直拍|fancam|接機|送機|演唱會造型|專屬戰袍|穿搭|送花籃|菠蘿包|黃牛黨|假飛騙案|防詐騙|scam|reseller|cautions fans/i;

// 程式層硬攔截非現場演出（雙重保險）
const NON_LIVE_TITLE_REGEX = /展覽|媒體展|特展|藝術展|紀念展|攝影展|巡迴展|exhibition|演唱會電影|紀錄片|大銀幕|戲院|影院|放映|screening|concert\s*film|pop-up|快閃店/i;
const NON_LIVE_VENUE_REGEX = /舖位|號舖|商舖|商店|戲院|影城|cinema|emperor cinemas|broadway circuit|mcl\s|pop-up/i;

// 購票頁「已完結／已結束」狀態攔截（直接淘汰過期舊頁）
const TICKET_PAGE_ENDED_REGEX = /已完結|活動已結束|演出已結束|售票已結束|優先訂票已結束|已結束發售|已截止登記|沒有找到相關內容|event\s*(?:has\s*)?ended|past\s*event|booking\s*(?:has\s*)?closed/i;

// 優先訂票否定詞硬攔截（配合 has_active_presale 雙重保險）
const NO_PRESALE_EXACT_REGEX = /^(待定|無|沒有|無需|不設|不適用|暫無|略|n\/a|none|-|—)$/i;
const NO_PRESALE_CONTAINS_REGEX = /未公布|尚未公布|無優先|無提及|沒有提及|未提及|不設優先|不適用|沒有優先|暫無優先|已結束|已完結|已截止|直接.*公開發售|全數.*抽籤/;

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-HK,zh-TW;q=0.9,zh;q=0.8,en;q=0.7'
};

// ==================== 2. 基礎工具與守衛 ====================
function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// v2.6.1：Log 電郵私隱遮罩（royleung313@gmail.com -> r***@gmail.com）
function maskEmail(email) {
  const s = String(email || '').trim();
  const atIdx = s.indexOf('@');
  if (atIdx <= 0) return '***';
  return `${s[0]}***${s.slice(atIdx)}`;
}

function getTodayHKInfo() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Hong_Kong',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(new Date());
  const get = t => parts.find(p => p.type === t)?.value || '00';
  const y = get('year'), m = get('month'), d = get('day'), hh = get('hour'), mm = get('minute');
  return {
    isoDate: `${y}-${m}-${d}`,
    display: `${y}年${m}月${d}日 ${hh}:${mm} (ISO: ${y}-${m}-${d})`
  };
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

function extractHtmlTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return '';
  return decodeXmlEntities(m[1]).replace(/\s+/g, ' ').trim();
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
  if (/\/(zh-hant|en|allEvents|events|shows|activity|login|signup|about|faq|contact|terms|privacy)\/?$/i.test(clean)) return false;
  return OFFICIAL_DEEP_LINK_PATTERNS.some(re => re.test(clean));
}

function getPlatformIdFromUrl(url) {
  const low = String(url || '').toLowerCase();
  for (const [pid, pf] of Object.entries(PLATFORM_CATALOG)) {
    if (pf.domains.some(d => low.includes(d))) return pid;
  }
  return '';
}

function isNonLiveEvent(ev) {
  const title = String(ev?.event_title || '');
  const venue = String(ev?.venue || '');
  if (NON_LIVE_TITLE_REGEX.test(title)) return true;
  if (NON_LIVE_VENUE_REGEX.test(venue)) return true;
  return false;
}

function extractHktProjectId(url) {
  const m = String(url || '').match(/hkt\.hkticketing\.com\/[^#]+#\/allEvents\/detail\?projectId=(\d+)/i);
  if (!m) return null;
  try { return BigInt(m[1]); } catch { return null; }
}

function pickNewerDirectUrl(candidateUrl, existingUrl) {
  const cur = String(candidateUrl || '').trim();
  const old = String(existingUrl || '').trim();
  if (!cur) return old;
  if (!old) return cur;

  const curPid = extractHktProjectId(cur);
  const oldPid = extractHktProjectId(old);
  if (curPid !== null && oldPid !== null && oldPid > curPid) {
    console.log(`      🛡️ [快達票新舊ID守衛] 保留較新 projectId=${oldPid}，忽略舊連結 projectId=${curPid}`);
    return old;
  }
  return cur;
}

function extractOfficialUrlsFromHtml(html, baseUrl = '') {
  const found = new Set();
  const text = String(html || '');
  const normalized = text
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\u003d/gi, '=')
    .replace(/&amp;/gi, '&');
  const urlRegex = /https?:\/\/[^\s"'<>\\)]+/gi;
  let m;
  while ((m = urlRegex.exec(normalized)) !== null) {
    const candidate = m[0].replace(/[.,;\]}>]+$/, '');
    if (isOfficialDeepTicketUrl(candidate)) found.add(candidate);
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

/**
 * 解析中文或數字日期文字（如「2026年9月22日」、「2026-09-22」、「2026/9/22」），
 * 回傳所有合法日期的時間戳陣列（HKT 23:59:59）。
 */
function extractDateTimestampsFromText(text) {
  const s = String(text || '');
  const results = [];
  const pad = n => String(n).padStart(2, '0');

  // 2026年9月22日
  for (const m of s.matchAll(/(202[5-9])\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)) {
    const ms = Date.parse(`${m[1]}-${pad(m[2])}-${pad(m[3])}T23:59:59+08:00`);
    if (!isNaN(ms)) results.push(ms);
  }
  // 2026-09-22 或 2026/09/22
  for (const m of s.matchAll(/(202[5-9])[-\/](\d{1,2})[-\/](\d{1,2})/g)) {
    const ms = Date.parse(`${m[1]}-${pad(m[2])}-${pad(m[3])}T23:59:59+08:00`);
    if (!isNaN(ms)) results.push(ms);
  }
  return results;
}

/**
 * v2.5/v2.6 購票頁內容實測驗證器（不再只檢查 404）：
 */
async function inspectAndVerifyOfficialTicketUrl(url, targetRegion) {
  if (!isOfficialDeepTicketUrl(url)) return { ok: false, reason: '非官方深層購票網址' };

  const platformId = getPlatformIdFromUrl(url);
  if (platformId && PLATFORM_CATALOG[platformId]) {
    if (!PLATFORM_CATALOG[platformId].regions.includes(targetRegion)) {
      return { ok: false, reason: `平台 ${platformId} 不適用於【${targetRegion}】` };
    }
  }

  try {
    const res = await fetchWithTimeout(url, { method: 'GET', redirect: 'follow' }, 9000);
    if (res.status === 404 || res.status === 410) {
      return { ok: false, reason: `HTTP ${res.status}` };
    }

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('text/html') && !ct.includes('application/xhtml')) {
      return { ok: true, url, platformId, pageTitle: '', pageSnippet: '（非 HTML 頁面，略過內文讀取）' };
    }

    const html = (await res.text()).slice(0, 180000);
    const pageTitle = extractHtmlTitle(html);
    const bodyText = stripHtml(html).slice(0, 1200);
    const inspectText = `${pageTitle} ${bodyText}`.trim();

    // 1. 狀態攔截：過期／已完結／找不到內容之購票頁直接淘汰
    if (inspectText.length >= 20 && TICKET_PAGE_ENDED_REGEX.test(inspectText)) {
      return { ok: false, reason: `購票頁顯示已完結／無相關內容（${pageTitle || url.slice(0, 60)}）` };
    }

    // 2. 跨區攔截：若購票頁寫明其他地區站點／場館，且完全沒出現目標地區，直接淘汰
    if (inspectText.length >= 30 && REGION_PAGE_MARKERS[targetRegion]) {
      const hasTargetMarker = REGION_PAGE_MARKERS[targetRegion].any.test(inspectText);
      if (!hasTargetMarker) {
        for (const [otherReg, markers] of Object.entries(REGION_PAGE_MARKERS)) {
          if (otherReg === targetRegion) continue;
          if (markers.strong.test(inspectText)) {
            return {
              ok: false,
              reason: `跨區錯頁：目標【${targetRegion}】但購票頁屬於【${otherReg}】（${pageTitle || bodyText.slice(0, 60)}）`
            };
          }
        }
      }
    }

    const snippet = bodyText.length >= 30
      ? bodyText.slice(0, 220)
      : '（動態載入頁，需配合新聞內文與官方售票網核對）';

    return {
      ok: true,
      url,
      platformId,
      pageTitle: pageTitle || '（動態標題）',
      pageSnippet: snippet
    };
  } catch {
    return {
      ok: true,
      url,
      platformId,
      pageTitle: '（售票網受保護未能預讀）',
      pageSnippet: '（請嚴格核對該網址所屬售票網是否與該場次實際售票平台吻合）'
    };
  }
}

/**
 * v2.5/v2.6 後置平台一致性守衛
 */
function isDirectUrlConsistentWithEvent(directUrl, ev, region, inspectedMeta) {
  if (!directUrl) return false;
  const urlPid = getPlatformIdFromUrl(directUrl);
  if (!urlPid || !PLATFORM_CATALOG[urlPid]) return true;

  const urlPf = PLATFORM_CATALOG[urlPid];
  if (!urlPf.regions.includes(region)) {
    console.log(`      🚫 [平台跨區攔截] ${urlPf.name} 不屬於【${region}】，已捨棄連結`);
    return false;
  }

  // priority.cityline.com 專屬優先訂票頁：若該場次根本無有效優先訂票，一律拒收
  if (/^https?:\/\/priority\.cityline\.com\//i.test(directUrl) && ev.has_active_presale !== true) {
    console.log(`      🚫 [優先頁防呆攔截] 該場次無有效優先訂票，捨棄優先專頁連結：${directUrl}`);
    return false;
  }

  // 主辦方官網不受售票商名稱限制
  if (urlPf.isOrganizer) return true;

  const saleText = `${ev.presale_text || ''} ${ev.public_sale_text || ''}`.toLowerCase();
  const statedVendorPids = [];
  for (const [pid, pf] of Object.entries(PLATFORM_CATALOG)) {
    if (pf.isOrganizer) continue;
    if (pf.keywords.some(k => saleText.includes(k))) statedVendorPids.push(pid);
  }

  if (statedVendorPids.length > 0 && !statedVendorPids.includes(urlPid)) {
    console.log(`      🚫 [售票平台不一致攔截] 場次售票網為 [${statedVendorPids.join(',')}]，捨棄無關平台連結 (${urlPid})：${directUrl}`);
    return false;
  }

  const pageInfoText = `${inspectedMeta?.pageTitle || ''} ${inspectedMeta?.pageSnippet || ''}`;
  if (pageInfoText.length >= 25 && REGION_PAGE_MARKERS[region]) {
    const hasTarget = REGION_PAGE_MARKERS[region].any.test(pageInfoText);
    if (!hasTarget) {
      for (const [otherReg, markers] of Object.entries(REGION_PAGE_MARKERS)) {
        if (otherReg !== region && markers.strong.test(pageInfoText)) {
          console.log(`      🚫 [後置跨區攔截] 連結內文屬【${otherReg}】非【${region}】，已捨棄：${directUrl}`);
          return false;
        }
      }
    }
  }

  return true;
}

function parseJsonLenient(rawText) {
  const match = String(rawText || '').match(/\{[\s\S]*\}/);
  if (!match) return null;
  const candidate = match[0];
  try {
    return JSON.parse(candidate);
  } catch {
    try {
      const cleaned = candidate.replace(/,\s*([}\]])/g, '$1').replace(/[\u0000-\u0019]+/g, ' ');
      return JSON.parse(cleaned);
    } catch {
      return null;
    }
  }
}

function enforceDateStatusGuard(ev) {
  let endMs = ev.event_end_iso ? Date.parse(ev.event_end_iso) : NaN;
  let startMs = ev.event_start_iso ? Date.parse(ev.event_start_iso) : NaN;

  // 針對音樂節：若 AI 未填好 event_end_iso，但 set_time_info 有該歌手明確演出日期，優先採用歌手演出日
  if (isNaN(endMs) && ev.event_type === 'FESTIVAL' && ev.set_time_info) {
    const setDates = extractDateTimestampsFromText(ev.set_time_info);
    if (setDates.length > 0) {
      endMs = Math.max(...setDates);
      ev.event_end_iso = new Date(endMs).toISOString();
      if (isNaN(startMs)) {
        startMs = Math.min(...setDates);
        ev.event_start_iso = new Date(startMs).toISOString();
      }
    }
  }

  if (isNaN(endMs) && ev.event_date_text) {
    // v2.6.2：同時處理跨年場次（例：「2026年12月31日至2027年1月2日」），避免只拎首年份引致誤判已結束
    const yMatches = [...ev.event_date_text.matchAll(/(202[5-9])\s*年/g)];
    if (yMatches.length > 0) {
      const startYear = parseInt(yMatches[0][1], 10);
      let endYear = parseInt(yMatches[yMatches.length - 1][1], 10);
      const mdMatches = [...ev.event_date_text.matchAll(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)];
      if (mdMatches.length > 0) {
        const first = mdMatches[0];
        const last = mdMatches[mdMatches.length - 1];
        const firstM = parseInt(first[1], 10);
        const firstD = parseInt(first[2], 10);
        let endM = parseInt(last[1], 10);
        let endD = parseInt(last[2], 10);
        // 若文字只寫了一個年份但月份倒轉（例：2026年12月31日至1月2日），自動進位跨年
        if (yMatches.length === 1 && endM < firstM) {
          endYear = startYear + 1;
        }
        const tailDay = ev.event_date_text.match(/(?:至|-|~|及|、)\s*(\d{1,2})\s*日/);
        if (tailDay) {
          const td = parseInt(tailDay[1], 10);
          if (td >= endD && td <= 31) endD = td;
        }
        const pad = n => String(n).padStart(2, '0');
        ev.event_end_iso = `${endYear}-${pad(endM)}-${pad(endD)}T23:59:59+08:00`;
        endMs = Date.parse(ev.event_end_iso);
        if (isNaN(startMs)) {
          ev.event_start_iso = `${startYear}-${pad(firstM)}-${pad(firstD)}T00:00:00+08:00`;
          startMs = Date.parse(ev.event_start_iso);
        }
      }
    }
  }

  const refEndMs = !isNaN(endMs) ? endMs : (!isNaN(startMs) ? startMs + 24 * 3600 * 1000 : NaN);
  if (isNaN(refEndMs)) return ev;

  const nowMs = Date.now();
  if (refEndMs > nowMs) {
    if (ev.status === 'PAST_CONCERT') {
      const hasSaleInfo = Boolean(ev.verified_direct_url) ||
        (ev.public_sale_text && ev.public_sale_text !== '待定') ||
        (ev.price_info && ev.price_info !== '待定');
      ev.status = hasSaleInfo ? 'ON_SALE' : 'ANNOUNCED';
      console.log(`      🛡️ [時間守衛修正] 演出未結束 (${ev.event_date_text})，狀態修正為 ${ev.status}`);
    }
  } else if (nowMs - refEndMs > 12 * 3600 * 1000) {
    if (ev.status !== 'PAST_CONCERT') {
      ev.status = 'PAST_CONCERT';
      console.log(`      🛡️ [時間守衛修正] 演出已結束 (${ev.event_date_text})，狀態修正為 PAST_CONCERT`);
    }
  }
  return ev;
}

// ==================== 3. Google News 加密轉址解碼器 ====================
async function decodeGoogleNewsUrl(gnewsUrl) {
  try {
    const u = new URL(gnewsUrl);
    if (u.hostname !== 'news.google.com') return gnewsUrl;

    const parts = u.pathname.split('/').filter(Boolean);
    const articlesIdx = parts.findIndex(p => p === 'articles' || p === 'read');
    if (articlesIdx === -1 || !parts[articlesIdx + 1]) return null;
    const base64Id = parts[articlesIdx + 1];

    try {
      const b64 = base64Id.replace(/-/g, '+').replace(/_/g, '/');
      const buf = Buffer.from(b64, 'base64').toString('latin1');
      if (!buf.includes('AU_yqL')) {
        const httpMatch = buf.match(/https?:\/\/[a-zA-Z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/);
        if (httpMatch && !httpMatch[0].includes('news.google.com')) return httpMatch[0];
      }
    } catch {}

    const pageUrl = `https://news.google.com/rss/articles/${base64Id}`;
    const pageRes = await fetchWithTimeout(pageUrl, {
      redirect: 'follow',
      headers: {
        'User-Agent': BROWSER_HEADERS['User-Agent'],
        'Cookie': 'CONSENT=YES+cb.20231231-07-p0.en+FX+410'
      }
    }, 9000);

    if (pageRes.url && !pageRes.url.includes('news.google.com')) return pageRes.url;

    const html = await pageRes.text();
    const sgMatch = html.match(/data-n-a-sg=["']([^"']+)["']/);
    const tsMatch = html.match(/data-n-a-ts=["']([^"']+)["']/);
    if (!sgMatch || !tsMatch) return null;

    const innerPayload = JSON.stringify([
      'garturlreq',
      [['X', 'X', ['X', 'X'], null, null, 1, 1, 'HK:zh-Hant', null, 1, null, null, null, null, null, 0, 1], 'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0],
      base64Id,
      Number(tsMatch[1]),
      sgMatch[1]
    ]);
    const outerPayload = JSON.stringify([[['Fbv4je', innerPayload, null, 'generic']]]);

    const batchRes = await fetchWithTimeout(
      'https://news.google.com/_/DotsSplashUi/data/batchexecute',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': BROWSER_HEADERS['User-Agent'],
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

// ==================== 5. 雙 Key × 高速模型池 Gemini 客戶端 ====================
async function callGeminiJson(promptText, taskLabel = 'AI核對') {
  const keyPool = [];
  if (PRIMARY_KEY) keyPool.push({ label: '主力Key#2', key: PRIMARY_KEY });
  if (BACKUP_KEY) keyPool.push({ label: '後備Key#1', key: BACKUP_KEY });
  if (keyPool.length === 0) throw new Error('未設定任何 Gemini API Key');

  let lastErr = '';
  for (const modelCfg of GEMINI_MODEL_POOL) {
    for (const { label, key } of keyPool) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelCfg.name}:generateContent?key=${encodeURIComponent(key)}`;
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
          modelCfg.timeoutMs
        );

        const rawText = await res.text();
        if (!res.ok) {
          lastErr = `HTTP ${res.status} (${modelCfg.name}/${label})`;
          AI_STATS.failovers++;
          console.log(`   ⚠️ [${taskLabel}] ${lastErr}，秒切下一組...`);
          await sleep(500);
          continue;
        }

        const data = JSON.parse(rawText);
        const outText = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('\n').trim();
        const parsed = parseJsonLenient(outText);
        if (!parsed) {
          lastErr = `JSON解析失敗 (${modelCfg.name}/${label})`;
          AI_STATS.failovers++;
          console.log(`   ⚠️ [${taskLabel}] ${lastErr}，秒切下一組...`);
          continue;
        }

        AI_STATS.lastSuccess = `${modelCfg.name} (${label})`;
        return parsed;
      } catch (err) {
        lastErr = `${err.name === 'AbortError' ? (modelCfg.timeoutMs / 1000) + '秒超時' : err.message} (${modelCfg.name}/${label})`;
        AI_STATS.failovers++;
        console.log(`   ⚠️ [${taskLabel}] ${lastErr}，秒切下一組...`);
        await sleep(400);
      }
    }
  }
  throw new Error(`全部模型與雙 Key 均失敗：${lastErr}`);
}

// ==================== 6. Google News RSS (港澳/台灣分區) ＋ 解碼深抓全文 ====================
async function fetchGoogleNewsRss(query, locale = { hl: 'zh-HK', gl: 'HK', ceid: 'HK:zh-Hant' }, limit = 10, sortByNewest = false) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=${locale.hl}&gl=${locale.gl}&ceid=${locale.ceid}`;
  const items = [];
  const parseCap = sortByNewest ? 40 : limit;
  try {
    const res = await fetchWithTimeout(url, {}, 10000);
    if (!res.ok) return items;
    const xml = await res.text();
    const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
    let m;
    while ((m = itemRegex.exec(xml)) !== null && items.length < parseCap) {
      const block = m[1];
      const title = decodeXmlEntities((block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '');
      const link = decodeXmlEntities((block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '');
      const desc = stripHtml(decodeXmlEntities((block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] || ''));
      const pubDate = decodeXmlEntities((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i) || [])[1] || '');
      const sourceName = decodeXmlEntities((block.match(/<source[^>]*>([\s\S]*?)<\/source>/i) || [])[1] || 'GoogleNews');
      if (title && link && !JUNK_TITLE_REGEX.test(title)) {
        const pubMs = Date.parse(pubDate) || 0;
        items.push({ source: sourceName, title, url: link, snippet: desc, pubDate, pubMs });
      }
    }
  } catch {}
  if (sortByNewest) {
    items.sort((a, b) => b.pubMs - a.pubMs);
    return items.slice(0, limit);
  }
  return items;
}

function scoreNewsForDeepFetch(item, region = '') {
  let score = item._fromRecent ? 40 : 0;
  const title = item.title || '';
  const src = item.source || '';

  const ageDays = item.pubMs ? (Date.now() - item.pubMs) / (1000 * 60 * 60 * 24) : 180;
  if (ageDays <= 14) score += 60;
  else if (ageDays <= 45) score += 35;
  else if (ageDays <= 120) score += 10;

  if (/票價|公售|公開發售|優先|搶飛|搶票|購票|售票|附連結|購票連結|售票連結|座位表|座位圖|攻略|懶人包|定檔|加推|加場|抽籤|實名|tixcraft|kktix/i.test(title)) score += 45;
  if (/音樂節|音樂祭|Clockenflap|大港開唱|陣容|名單|時間表|Timetable|出場時間|西九|Waterbomb/i.test(title)) score += 45;

  if (/香港01|HK01|港生活|UHK|U Lifestyle|點新聞|星島|新假期|HolidaySmart|Time Out|am730|TOPick|經濟日報|明報|Vogue|ELLE|Marie Claire|GQ|KKBOX|Timable|吹音樂|LINE TODAY|ETtoday|聯合新聞網|UDN|中時|自由時報|鏡週刊|Yahoo奇摩/i.test(src + title)) {
    score += 35;
  }

  // v2.6.5：地區標題加／扣分，防止外地新聞（例：新北耶誕城）搶走香港站深抓名額
  if (region && REGION_TITLE_HINTS[region]) {
    const matchesTarget = REGION_TITLE_HINTS[region].test(title);
    if (matchesTarget) {
      score += 50;
    } else {
      const matchesOther = Object.entries(REGION_TITLE_HINTS).some(
        ([otherReg, re]) => otherReg !== region && re.test(title)
      );
      if (matchesOther) score -= 120;
    }
  }
  return score;
}

function extractFocusedExcerpt(fullText, aliases, maxLen = 2800) {
  if (fullText.length <= maxLen) return fullText;
  const low = fullText.toLowerCase();
  const focusKeywords = [
    ...aliases.map(a => a.toLowerCase()),
    '2027', '紅館', '啟德', '票價', 'hk$', 'hkd', 'nt$', 'ntd', '台幣', '公開發售', '公售', '優先訂票', '優先購', '預購', '開賣', '搶票', '抽籤',
    '快達票', 'hkticketing', 'cityline', 'urbtix', 'ticketflap', 'livenation', '拓元', 'tixcraft', 'kktix', '寬宏', 'ibon', '遠大', '年代',
    '時間表', 'timetable', '演出時間', '出場時間', '舞台', '陣容', '名單', 'lineup', 'clockenflap', '大港開唱'
  ];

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

async function decodeAndDeepFetchArticles(newsItems, aliases, maxPages = 6, region = '') {
  const seenTitles = new Set();
  const rankedNews = [];
  for (const n of newsItems) {
    const key = n.title.slice(0, 18);
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    rankedNews.push({ ...n, _score: scoreNewsForDeepFetch(n, region) });
  }
  rankedNews.sort((a, b) => b._score - a._score);

  // v2.6.5：平衡解碼名額——近 30 日通道最多佔 4 席（且排除負分跨區文），至少保留 4 席給原有 3 路穩陣通道
  const recentCandidates = rankedNews.filter(x => x._fromRecent && x._score > 0).slice(0, 4);
  const pickedSet = new Set(recentCandidates);
  const classicCandidates = rankedNews.filter(x => !x._fromRecent && !pickedSet.has(x)).slice(0, Math.max(4, 8 - recentCandidates.length));
  classicCandidates.forEach(x => pickedSet.add(x));
  const topNewsToDecode = [...recentCandidates, ...classicCandidates];
  if (topNewsToDecode.length < 8) {
    for (const x of rankedNews) {
      if (topNewsToDecode.length >= 8) break;
      if (!pickedSet.has(x)) {
        topNewsToDecode.push(x);
        pickedSet.add(x);
      }
    }
  }
  topNewsToDecode.sort((a, b) => b._score - a._score);

  const decodedUrls = await Promise.all(
    topNewsToDecode.map(async n => {
      const real = await decodeGoogleNewsUrl(n.url);
      return real ? { url: real, title: n.title, source: n.source } : null;
    })
  );

  const validDecoded = decodedUrls.filter(Boolean).filter(x => !isScalperUrl(x.url));
  const fetchedPages = [];
  const harvestedOfficialUrls = new Set();
  const fetchLogs = [];

  const getHost = u => {
    try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return 'unknown'; }
  };

  const seenFetchUrls = new Set();
  for (const target of validDecoded) {
    if (fetchedPages.length >= maxPages) break;
    if (!target.url || seenFetchUrls.has(target.url)) continue;
    seenFetchUrls.add(target.url);

    const host = getHost(target.url);
    if (isOfficialDeepTicketUrl(target.url)) harvestedOfficialUrls.add(target.url);

    try {
      const res = await fetchWithTimeout(target.url, { redirect: 'follow' }, 9000);
      if (!res.ok) {
        fetchLogs.push(`HTTP${res.status}[${host}]`);
        continue;
      }
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('text/html') && !ct.includes('application/xhtml')) {
        fetchLogs.push(`非HTML[${host}]`);
        continue;
      }

      // v2.6.5：放寬至 1.5MB 並先完整剝除 <head>/<script>/<style>，防止長網頁正文被攔腰斬斷
      const rawHtml = (await res.text()).slice(0, 1500000);
      const linksInside = extractOfficialUrlsFromHtml(rawHtml, res.url || target.url);
      linksInside.forEach(l => harvestedOfficialUrls.add(l));

      const cleanText = stripHtml(rawHtml);
      if (cleanText.length >= 180) {
        fetchedPages.push({
          url: res.url || target.url,
          title: target.title,
          excerpt: extractFocusedExcerpt(cleanText, aliases, 2800)
        });
        fetchLogs.push(`OK:${cleanText.length}字[${host}]`);
      } else {
        fetchLogs.push(`過短:${cleanText.length}字[${host}]`);
      }
    } catch (err) {
      fetchLogs.push(`${err.name === 'AbortError' ? '超時' : '錯誤'}[${host}]`);
    }
  }

  return {
    decodedCount: validDecoded.length,
    fetchedPages,
    harvestedOfficialUrls: Array.from(harvestedOfficialUrls),
    fetchLogs,
    rankedNews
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
  const gRes = await fetchGoogleNewsRss(`"${rawInput}" (歌手 OR 樂隊 OR 樂團 OR 演唱會 OR 音樂節)`, REGION_META['香港'].newsLocale, 5);
  const hints = gRes.map(x => `- ${x.title}`).join('\n').slice(0, 1200);

  const prompt = `你是音樂資料庫管理員。用戶輸入想追蹤的歌手／團體名稱為：「${rawInput}」。
請參考以下華語搜尋參考標題，辨識最著名且最符合港台樂迷語境的音樂人，建立標準《歌手身分檔》。
注意：若用戶輸入的是「組合／樂團名」，aliases 只放該組合的名稱，不可放入個別成員名字；若輸入的是「個別成員名」，aliases 只放該成員個人名字，不可放入整隊組合名稱！
只輸出純 JSON（不要 Markdown）：
{
  "canonical_artist": "標準顯示名稱（例：陳奕迅 (Eason Chan)、Charlie Puth、Pami (徐嘉琳)、BIGBANG、周子瑜 (Tzuyu)）",
  "en_name": "主要英文或羅馬拼音名",
  "aliases": ["包含中文名、英文全名、常用藝名/暱稱的 3 至 6 個檢索別名（團體與個人嚴格分開）"],
  "identity_note": "15至30字身分特徵備註，需明確寫明是『個人歌手』或『組合/樂團』，用於防撞名及團體個人分家",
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

// ==================== 8. 核心：三路搜證 ＋ 解碼全文 ＋ 購票頁內容實測 ＋ AI 交叉核對 ====================
async function investigateArtistInRegion(profile, region) {
  const regMeta = REGION_META[region];
  if (!regMeta) return [];

  const mainTerms = Array.from(new Set([
    profile.canonical_artist.split(' (')[0].trim(),
    profile.en_name,
    ...(profile.aliases || []).slice(0, 4)
  ].filter(x => x && x.length >= 2)));

  const kwOr = mainTerms.slice(0, 3).map(t => `"${t}"`).join(' OR ');

  const gQueryMain = `(${kwOr}) ${regMeta.queryTerms} (演唱會 OR 開騷 OR 開唱 OR 門票 OR 公售 OR 搶票 OR 優先 OR 抽籤 OR Concert) -展覽 -特展 -媒體展 -電影 -快閃店`;
  const gQueryTicket = `(${kwOr}) "${region}" (${regMeta.ticketKeywords}) -展覽 -特展 -快閃店`;
  const gQueryFestival = `(${kwOr}) "${region}" (${regMeta.festivalKeywords})`;
  // v2.6.4：第 4 路「近 30 日突發通道」改按發布時間由新到舊強制排序，確保剛出爐官宣穩居第 1 位
  const gQueryRecent = `(${kwOr}) ${regMeta.recentRegionTerms || `"${region}"`} (演唱會 OR 門票 OR 音樂節 OR Concert) when:30d`;

  const [gRecent, gMain, gTicket, gFest] = await Promise.all([
    fetchGoogleNewsRss(gQueryRecent, regMeta.newsLocale, 8, true),
    fetchGoogleNewsRss(gQueryMain, regMeta.newsLocale, 8),
    fetchGoogleNewsRss(gQueryTicket, regMeta.newsLocale, 8),
    fetchGoogleNewsRss(gQueryFestival, regMeta.newsLocale, 6)
  ]);

  gRecent.forEach(item => { item._fromRecent = true; });
  const allNews = [...gRecent, ...gTicket, ...gFest, ...gMain];
  const deep = await decodeAndDeepFetchArticles(allNews, mainTerms, 6, region);

  const verifiedTicketEntries = [];
  const inspectedMap = new Map();
  for (const u of deep.harvestedOfficialUrls.slice(0, 10)) {
    const check = await inspectAndVerifyOfficialTicketUrl(u, region);
    if (check.ok) {
      verifiedTicketEntries.push(check);
      inspectedMap.set(check.url, check);
    } else {
      console.log(`      🧹 [購票頁實測淘汰] ${check.reason} -> ${u}`);
    }
  }

  // 快達票候選連結按 projectId 由大到小排序（最新場次排第一）
  verifiedTicketEntries.sort((a, b) => {
    const pidA = extractHktProjectId(a.url);
    const pidB = extractHktProjectId(b.url);
    if (pidA !== null && pidB !== null) return pidB > pidA ? 1 : (pidB < pidA ? -1 : 0);
    return 0;
  });

  const verifiedTicketUrls = verifiedTicketEntries.map(x => x.url);

  console.log(`   🔎 [${profile.canonical_artist} - ${region}] 搜證完成：新聞(${allNews.length}｜近30日:${gRecent.length})｜解碼(${deep.decodedCount})｜深抓全文(${deep.fetchedPages.length})｜實測通過真Link(${verifiedTicketEntries.length})`);
  if (gRecent.length > 0) {
    const previewRecent = gRecent.slice(0, 2).map(x => {
      const dt = x.pubMs ? new Date(x.pubMs + 8 * 3600 * 1000).toISOString().slice(5, 10) : '??';
      return `[${dt}] ${x.title.slice(0, 34)}`;
    }).join(' ｜ ');
    console.log(`      📰 近30日最新：${previewRecent}`);
  }
  if (deep.fetchLogs && deep.fetchLogs.length > 0) {
    console.log(`      📄 深抓明細：${deep.fetchLogs.slice(0, 6).join(' ｜ ')}`);
  }
  if (verifiedTicketEntries.length > 0) {
    console.log(`      🔗 通過實測真 Link：${verifiedTicketEntries.slice(0, 3).map(x => `${x.url} [${x.pageTitle.slice(0, 28)}]`).join(' , ')}`);
  }

  if (allNews.length === 0 && deep.fetchedPages.length === 0) return [];

  const uniqueNewsSummary = [];
  const seenT = new Set();
  const summarySource = (deep.rankedNews && deep.rankedNews.length > 0) ? deep.rankedNews : allNews;
  for (const n of summarySource) {
    const k = n.title.slice(0, 20);
    if (seenT.has(k)) continue;
    seenT.add(k);
    uniqueNewsSummary.push(`[新聞｜${n.source}｜${n.pubDate}] ${n.title}`);
    if (uniqueNewsSummary.length >= 14) break;
  }

  const fullPageBlock = deep.fetchedPages.map((p, idx) =>
    `[真實網頁全文${idx + 1}] 標題：${p.title}\n來源網址：${p.url}\n內文摘錄：\n${p.excerpt}`
  ).join('\n\n---\n\n');

  const ticketUrlsBlock = verifiedTicketEntries.length > 0
    ? verifiedTicketEntries.map((item, i) =>
        `  ${i + 1}. 網址：${item.url}\n     頁面標題：${item.pageTitle}\n     頁面摘錄：${item.pageSnippet}`
      ).join('\n')
    : '  （暫未抓到通過實測之單場深層購票專頁網址）';

  const todayInfo = getTodayHKInfo();
  const regionPlatformIds = Object.keys(PLATFORM_CATALOG).filter(id => PLATFORM_CATALOG[id].regions.includes(region)).join(', ');

  const auditPrompt = `今天香港/台北時間是：${todayInfo.display}。
你是「R!Concert V2 極度嚴謹的演唱會與音樂節核對總編輯」。
請【嚴格根據以下實時抓取的網頁全文與新聞標題】進行交叉核對，找出目標歌手／組合在「${region}」於 2026 至 2027 年的所有【已確認現場實體個人/團體專場演唱會】及【已確認親臨現場參演之音樂節／音樂祭】。

【目標身分鎖定】：
- 標準名稱：${profile.canonical_artist}
- 英文名：${profile.en_name}
- 別名：${(profile.aliases || []).join(' / ')}
- 身分特徵：${profile.identity_note}

【嚴格核對鐵律（違反任一條即視為錯誤）】：
1. **必須是歌手親臨現場的實體音樂演出（嚴禁非現場活動）**：
   - 絕對禁止收錄：展覽、媒體展（Media Exhibition）、週年特展、攝影展、快閃店（Pop-up Store）、商場舖位打卡活動、演唱會電影／戲院放映（Concert Film / Screening）。即使有售票網賣飛都絕不可收錄！
2. **團體與成員個人騷嚴格分家**：
   - 若目標是「組合／樂團」（如五月天、BIGBANG、TWICE、BLACKPINK），**只能收錄以該組合整體名義舉辦或合體參演的演出**！絕對禁止把個別成員的個人專場（例：阿信個人演出、G-Dragon 個人騷、單一成員見面會）算進組合！
   - 若目標是「單一歌手／組合個別成員」（如阿信、子瑜、G-Dragon），**只能收錄該歌手本人的個人專場或個人名義參演之音樂節**！絕對禁止把所屬組合全體巡演或其他隊友的演出混入！
3. **地區嚴格核實**：舉辦地點必須確實位於「${region}」，切勿把其他地區巡演混入。
4. **專場與音樂節並重（分別建項）**：
   - 個人或團體專場填 "SOLO"。
   - 音樂節／音樂祭／大型拼盤親臨參演（例：Clockenflap、西九音樂節、大港開唱等，只要【真實網頁全文】演出陣容確實出現目標歌手／組合），建項並填 "FESTIVAL"。
5. **精確提取完整日期、票價與售票時間**：
   - 從【真實網頁全文】提取**具體演出年月日**、**由高至低完整票價等級**（香港用 HK$，澳門用 MOP/HK$，台灣用 NT$）、**優先訂票詳情**、**公開發售／抽籤詳情**。
   - 若場次曾延期／改期／改抽籤制，以最新日期的新聞與全文為準。
6. **優先訂票布林值 has_active_presale（防誤發信關鍵）**：
   - 只有當該場次**確實設有優先／率先預購訂票機制**（如信用卡優先、會員優先、主辦優先），且**該優先訂票尚未結束**（優先結束日 >= ${todayInfo.isoDate}，或剛宣布即將開放優先訂票）時，才填 true！
   - 若該場次「無優先訂票」、「不適用」、「全數抽籤」、「直接公開發售」、「待定／未公布」、或所有優先期均已於今天（${todayInfo.isoDate}）之前結束，一律填 **false**！
   - 若沒有優先訂票，presale_text 請統一填「無優先訂票」；若尚未公布請填「待定」。
7. **音樂節演出次序時間 (set_time_info) 與結束日期鐵律（v2.6 重點）**：
   - 若 event_type 為 "FESTIVAL"，全文有寫具體出場日期、舞台或時段就準確填寫；未見則填「官方尚未公布具體出場時間（通常開騷前 1–2 週公布）」。若為 "SOLO" 填 ""。
   - **極重要**：若 event_type 為 "FESTIVAL" 且已明確知道目標歌手只於其中特定日子演出（例：音樂節為 12 月 4 至 6 日，而該歌手於 12 月 5 日演出），**event_start_iso 與 event_end_iso 必須填寫「該歌手實際演出當日」**（例：2026-12-05T00:00:00+08:00 至 2026-12-05T23:59:59+08:00），不要填成整個音樂節的最後一日！只有未知歌手具體哪天演出時，才填整個音樂節的起訖日期。
8. **機器時間 ISO (+08:00)**：凡有明確年月日（及鐘數）的演出開始日、結束日、優先開賣日、公開發售日，輸出標準 ISO（例："2026-12-04T00:00:00+08:00"）；無明確日期填 ""。
9. **已驗證官方直達連結 (verified_direct_url) 嚴格配對規則**：
   - 只能從下方【已通過實測之官方購票專頁候選清單】挑選，且必須同時核對「頁面標題」、「頁面摘錄」、「售票網平台」與「地區」完全吻合該場次！
   - 若該場次於金光票務／大麥／Trip.com 發售，絕不可亂選 Cityline 或其他平台連結；亦絕不可選用其他地區站點（例：澳門站選到香港站）或已完結之舊場次連結！
   - 寧缺勿濫：沒有 100% 吻合該場次與地區的候選連結時，一律填 ""，嚴禁自編網址或填新聞連結！
10. **狀態 status 定義（嚴格對照今天 ${todayInfo.isoDate}）**：
   - 只有當演出結束日期（音樂節以歌手實際演出日為準）**嚴格早於 ${todayInfo.isoDate}** 時才可填 "PAST_CONCERT"。
   - "ENCORE_ON_SALE"：最新宣布加場或加推門票
   - "SOLD_OUT"：未演出但門票已明確全數售罄／搶購一空／賣晒（即使未來才開騷，只要所有場次門票已售罄就必須填 "SOLD_OUT"）
   - "ON_SALE"：已開賣發售中、正在抽籤登記、或已公布確切開賣日期時間（且演出未結束、未售罄）
   - "ANNOUNCED"：已官宣開騷或參演音樂節，但具體賣飛日期仍未公布

【已通過實測之官方購票專頁候選清單】：
${ticketUrlsBlock}

【真實網頁全文（最高權威依據）】：
${fullPageBlock || '（無深抓全文）'}

【最新新聞標題清單】：
${uniqueNewsSummary.join('\n')}

請只回傳合法純 JSON（不要 Markdown、鍵名必須雙引號、不可有尾逗號）：
{
  "events": [
    {
      "event_slug": "簡短穩定英文代號，例 2027-04-solo 或 2026-12-clockenflap",
      "event_type": "SOLO 或 FESTIVAL",
      "event_title": "官方演唱會或音樂節正式名稱",
      "venue": "具體場館名稱 或 待定",
      "event_date_text": "具體演出年月日、星期、時間及場數 或 待定",
      "event_start_iso": "YYYY-MM-DDTHH:mm:ss+08:00 或 空字串（音樂節優先填目標歌手實際演出日）",
      "event_end_iso": "YYYY-MM-DDTHH:mm:ss+08:00 或 空字串（音樂節優先填目標歌手實際演出日）",
      "set_time_info": "音樂節具體出場日期/舞台/時段 或 空字串",
      "price_info": "由高至低完整列出所有票價等級 或 待定",
      "has_active_presale": false,
      "presale_text": "優先訂票資格、平台及具體開賣日期時間；如無請填「無優先訂票」；未知填「待定」",
      "presale_start_iso": "YYYY-MM-DDTHH:mm:ss+08:00 或 空字串",
      "public_sale_text": "公開發售/抽籤平台、具體開賣日期時間及狀態 或 待定",
      "public_sale_start_iso": "YYYY-MM-DDTHH:mm:ss+08:00 或 空字串",
      "status": "ENCORE_ON_SALE / ON_SALE / ANNOUNCED / SOLD_OUT / PAST_CONCERT",
      "verified_direct_url": "從候選清單選出且地區與售票平台完全吻合之官方購票專頁網址 或 空字串",
      "platform_ids": ["從 ${regionPlatformIds} 選出有實際關聯的 1 至 3 個 ID"],
      "source_urls": ["1 至 2 條支持以上資料的真實來源網址（不要填 news.google.com）"]
    }
  ]
}`;

  const aiResult = await callGeminiJson(auditPrompt, `核對:${profile.canonical_artist}/${region}`);
  const rawEvents = Array.isArray(aiResult?.events) ? aiResult.events : [];

  const validatedEvents = [];
  for (const ev of rawEvents) {
    if (!ev || !ev.event_title) continue;

    if (isNonLiveEvent(ev)) {
      console.log(`      🚫 [非現場演出攔截] 已過濾：${ev.event_title}（場地：${ev.venue || '未知'}）`);
      continue;
    }

    let directUrl = String(ev.verified_direct_url || '').trim();
    if (directUrl && !verifiedTicketUrls.includes(directUrl)) {
      console.log(`      🚫 [非候選清單攔截] AI 回傳未經實測之連結，已捨棄：${directUrl}`);
      directUrl = '';
    }
    if (directUrl) {
      const inspectedMeta = inspectedMap.get(directUrl);
      if (!isDirectUrlConsistentWithEvent(directUrl, ev, region, inspectedMeta)) {
        directUrl = '';
      }
    }

    const pIds = [];
    const addPid = (id) => {
      const pf = PLATFORM_CATALOG[id];
      if (pf && pf.regions.includes(region) && !pIds.includes(id)) pIds.push(id);
    };
    if (directUrl) {
      const urlPid = getPlatformIdFromUrl(directUrl);
      if (urlPid) addPid(urlPid);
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

    const builtEv = {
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
      has_active_presale: ev.has_active_presale === true,
      presale_text: String(ev.presale_text || '待定').trim(),
      presale_start_iso: String(ev.presale_start_iso || '').trim(),
      public_sale_text: String(ev.public_sale_text || '待定').trim(),
      public_sale_start_iso: String(ev.public_sale_start_iso || '').trim(),
      status: String(ev.status || 'ANNOUNCED').trim(),
      verified_direct_url: directUrl,
      platforms,
      source_urls: cleanSources
    };

    validatedEvents.push(enforceDateStatusGuard(builtEv));
  }

  return validatedEvents;
}

// ==================== 9. 事件去重比對 ＋ 精準通知觸發 ＋ 情報卡排序 ====================
function findExistingEvent(newEv, existingEvents) {
  const exact = existingEvents.find(e => String(e.event_id).toLowerCase() === newEv.event_id.toLowerCase());
  if (exact) return exact;

  const newYear = (newEv.event_start_iso || newEv.event_date_text || '').match(/202[5-9]/)?.[0] || '';
  return existingEvents.find(e => {
    if (String(e.canonical_artist).toLowerCase() !== newEv.canonical_artist.toLowerCase()) return false;
    if (String(e.region) !== newEv.region) return false;
    if (String(e.event_type) !== newEv.event_type) return false;
    const oldYear = (String(e.event_start_iso || '') + String(e.event_date_text || '')).match(/202[5-9]/)?.[0] || '';
    // v2.6.2 修復：新舊場次明確不同年份時（例：2026 舊騷 vs 2027 新騷），嚴禁因標題前綴相近而誤併
    if (newYear && oldYear && newYear !== oldYear) return false;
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

function isRealActivePresale(ev) {
  if (ev.has_active_presale !== true) return false;
  const txt = String(ev.presale_text || '').trim();
  if (!txt || NO_PRESALE_EXACT_REGEX.test(txt) || NO_PRESALE_CONTAINS_REGEX.test(txt)) {
    return false;
  }
  if (ev.presale_start_iso) {
    const startMs = Date.parse(ev.presale_start_iso);
    if (!isNaN(startMs) && (Date.now() - startMs) > 14 * 24 * 3600 * 1000) {
      return false;
    }
  }
  return true;
}

/**
 * v2.6 過期賣飛防呆守衛（專治已賣晒或開賣多時後才撈到動態死 Link 的誤補發）：
 * - 已售罄 (SOLD_OUT) -> 禁止補發 DIRECT_LINK
 * - 若屬最新加場 (ENCORE_ON_SALE) -> 允許補發
 * - 若公售／優先售票日期已過去超過 14 日 -> 禁止事後補發 DIRECT_LINK
 */
function isStaleOrSoldOutForDirectLink(ev) {
  if (ev.status === 'SOLD_OUT' || ev.status === 'PAST_CONCERT') return true;
  if (ev.status === 'ENCORE_ON_SALE') return false;

  const FOURTEEN_DAYS_MS = 14 * 24 * 3600 * 1000;
  const nowMs = Date.now();
  const saleTimestamps = [];

  if (ev.public_sale_start_iso) {
    const ms = Date.parse(ev.public_sale_start_iso);
    if (!isNaN(ms)) saleTimestamps.push(ms);
  }
  if (ev.presale_start_iso) {
    const ms = Date.parse(ev.presale_start_iso);
    if (!isNaN(ms)) saleTimestamps.push(ms);
  }

  // 同時從文字欄擷取明確年份之售票／結束日期（例：「會員優先搶飛已於2026年9月22日結束」）
  saleTimestamps.push(...extractDateTimestampsFromText(ev.public_sale_text));
  saleTimestamps.push(...extractDateTimestampsFromText(ev.presale_text));

  if (saleTimestamps.length > 0) {
    const latestSaleMs = Math.max(...saleTimestamps);
    if (nowMs - latestSaleMs > FOURTEEN_DAYS_MS) {
      return true;
    }
  }

  return false;
}

function evaluateNotificationTriggers(newEv, oldEv) {
  const prevFlags = new Set(String(oldEv?.notified_flags || '').split(',').map(s => s.trim()).filter(Boolean));
  const triggers = [];

  if (newEv.status === 'PAST_CONCERT') {
    return { triggers, prevFlagsStr: Array.from(prevFlags).join(','), nextFlags: Array.from(prevFlags).join(',') };
  }

  if (!prevFlags.has('ANNOUNCED')) {
    triggers.push({ flag: 'ANNOUNCED', badge: newEv.event_type === 'FESTIVAL' ? '🎪 音樂節參演陣容確認' : '📢 新演唱會官宣確認', color: '#10b981' });
  }

  // 已售罄場次不再觸發優先訂票、直達購票頁與 24 小時開賣倒數
  if (newEv.status !== 'SOLD_OUT') {
    if (isRealActivePresale(newEv) && !prevFlags.has('PRESALE')) {
      triggers.push({ flag: 'PRESALE', badge: '💳 優先訂票詳情出爐', color: '#f59e0b' });
    }
    if (newEv.verified_direct_url && !prevFlags.has('DIRECT_LINK')) {
      if (isStaleOrSoldOutForDirectLink(newEv)) {
        console.log(`      🛡️ [v2.6 過期賣飛防呆] 售票已過去逾 14 日或已售罄，略過補發 DIRECT_LINK 通知：${newEv.event_title}`);
      } else {
        triggers.push({ flag: 'DIRECT_LINK', badge: '⚡ 已驗證官方直達購票頁上架', color: '#f59e0b' });
      }
    }
    if (isWithinNext24Hours(newEv.presale_start_iso) && !prevFlags.has('REMIND_24H_PRESALE')) {
      triggers.push({ flag: 'REMIND_24H_PRESALE', badge: '⏰ 最後倒數！優先訂票將於 24 小時內開賣', color: '#e11d48' });
    }
    if (isWithinNext24Hours(newEv.public_sale_start_iso) && !prevFlags.has('REMIND_24H_PUBLIC')) {
      triggers.push({ flag: 'REMIND_24H_PUBLIC', badge: '⏰ 最後倒數！公開發售將於 24 小時內開賣', color: '#e11d48' });
    }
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
  return {
    triggers,
    prevFlagsStr: Array.from(prevFlags).join(','),
    nextFlags: Array.from(nextFlagsSet).join(',')
  };
}

// v2.6.2：Email 情報卡強制排序權重（「即將開賣／官宣中」置頂，「已結束」沉底）
function getEmailCardSortRank(ev) {
  if (!ev) return 5; // 暫未核實到新演出（監察中）
  switch (ev.status) {
    case 'ENCORE_ON_SALE': return 1; // 加場／加推開賣最優先
    case 'ON_SALE': return 2;        // 發售中／即將開賣
    case 'ANNOUNCED': return 3;      // 已官宣待售票
    case 'SOLD_OUT': return 4;       // 未來場次但已售罄
    case 'PAST_CONCERT': return 6;   // 已結束舊場次一律沉底
    default: return 3;
  }
}

function sortEmailCardEntries(entries) {
  return entries
    .slice()
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      // 未來場次：開騷日期愈近愈靠頂；已結束場次：愈近結束愈靠前
      if (a.rank <= 4) {
        const ta = isNaN(a.startMs) ? Number.POSITIVE_INFINITY : a.startMs;
        const tb = isNaN(b.startMs) ? Number.POSITIVE_INFINITY : b.startMs;
        if (ta !== tb) return ta - tb;
      } else if (a.rank === 6) {
        const ta = isNaN(a.startMs) ? 0 : a.startMs;
        const tb = isNaN(b.startMs) ? 0 : b.startMs;
        if (ta !== tb) return tb - ta;
      }
      return a.origIdx - b.origIdx;
    })
    .map(item => item.card);
}

function toEmailCard(ev, region, trigger) {
  const regMeta = REGION_META[region] || { flag: '📍' };
  if (!ev) return { region, flag: regMeta.flag, found: false, isPast: false };
  const isPast = ev.status === 'PAST_CONCERT';
  const isSoldOut = ev.status === 'SOLD_OUT';
  return {
    region,
    flag: regMeta.flag,
    found: true,
    isPast,
    eventType: ev.event_type,
    bannerColor: trigger?.color || (isPast ? '#a855f7' : (isSoldOut ? '#f59e0b' : '#10b981')),
    bannerTitle: trigger
      ? `${trigger.badge}（${region}站）`
      : (isPast
          ? `🏁 【${region}站】近期演出已圓滿結束（正監察未來新一輪）`
          : (isSoldOut
              ? `🟠 【${region}站】演出門票已售罄（正監察加場／加推）`
              : `🟢 【${region}站】已核實最新演出情報`)),
    bannerSub: ev.event_title,
    title: ev.event_title,
    venue: ev.venue,
    dateInfo: ev.event_date_text,
    setTimeInfo: ev.set_time_info,
    presaleStr: ev.presale_text,
    publicSaleStr: ev.public_sale_text,
    priceInfo: ev.price_info,
    verifiedDirectUrl: (isPast || isSoldOut) ? '' : ev.verified_direct_url,
    platforms: ev.platforms,
    sourceUrls: ev.source_urls
  };
}

// ==================== 10. 主流程 ====================
async function main() {
  const todayInfo = getTodayHKInfo();
  console.log('==============================================================');
  console.log(`🚀 R!Concert V2 核對引擎 v2.6.5｜模式：${DRY_RUN ? '🧪 DRY_RUN（寫入 Sheet＋模擬發信）' : '🔥 LIVE（正式發信）'}`);
  console.log(`🌏 本次涵蓋地區：${ALLOWED_REGIONS.join('、')}｜香港時間：${todayInfo.display}`);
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

  if (subscriptions.length === 0) {
    await callGas({
      action: 'engine_log_patrol',
      log: {
        run_type: DRY_RUN ? 'DRY_RUN' : 'AUTO_PATROL',
        status: 'OK',
        watched_count: 0,
        updated_count: 0,
        emails_sent: 0,
        ai_engine_msg: '待命中（目前無生效訂閱）',
        notes: 'v2.6.5 巡邏正常完成'
      }
    });
    return;
  }

  const watchGroups = new Map();
  const pendingInitialSubs = [];

  for (const sub of subscriptions) {
    const rawArtist = String(sub.raw_input || sub.canonical_artist || '').trim();
    if (!rawArtist) continue;
    const profile = await ensureArtistProfile(rawArtist, sub.canonical_artist, profiles);

    const parsedRegions = String(sub.regions || '香港')
      .replace(/臺灣/g, '台灣')
      .split(/[,，、\/]/)
      .map(r => r.trim())
      .filter(r => ALLOWED_REGIONS.includes(r));
    const regions = parsedRegions.length > 0 ? parsedRegions : [ALLOWED_REGIONS[0] || '香港'];

    const isInitialPending = String(sub.initial_scan_done).toUpperCase() !== 'TRUE';
    if (isInitialPending) pendingInitialSubs.push({ sub, profile, regions });

    for (const region of regions) {
      const groupKey = `${profile.canonical_artist}__${region}`;
      if (!watchGroups.has(groupKey)) {
        watchGroups.set(groupKey, { profile, region, emails: new Set() });
      }
      const cleanEmail = String(sub.email || '').trim().toLowerCase();
      if (cleanEmail) watchGroups.get(groupKey).emails.add(cleanEmail);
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
      const verifiedEvents = await investigateArtistInRegion(profile, region);
      resultsByArtistRegion.set(groupKey, verifiedEvents);

      if (verifiedEvents.length === 0) {
        console.log(`   ⏳ 結果：暫未核實到 2026–2027 年已確認之現場專場或音樂節演出。`);
        continue;
      }

      for (const ev of verifiedEvents) {
        const oldEv = findExistingEvent(ev, existingEvents);
        if (oldEv) {
          ev.event_id = String(oldEv.event_id);
          const oldValidUrl = isDirectUrlConsistentWithEvent(oldEv.verified_direct_url, ev, region, null)
            ? oldEv.verified_direct_url
            : '';
          ev.verified_direct_url = pickNewerDirectUrl(ev.verified_direct_url, oldValidUrl);
        }

        const { triggers, prevFlagsStr, nextFlags } = evaluateNotificationTriggers(ev, oldEv);

        const nonInitialEmails = Array.from(emails).filter(em =>
          !pendingInitialSubs.some(p =>
            String(p.sub.email || '').trim().toLowerCase() === em &&
            p.profile.canonical_artist === profile.canonical_artist
          )
        );

        let emailSucceeded = true;
        if (triggers.length > 0 && nonInitialEmails.length > 0) {
          const topTrigger = triggers[triggers.length - 1];
          const emailPayload = {
            bcc: nonInitialEmails,
            subject: `R!Concert 【${topTrigger.badge}】${profile.canonical_artist} (${region}站)`,
            badgeText: `【${topTrigger.badge}】`,
            artistName: profile.canonical_artist,
            identityNote: profile.identity_note,
            regionSummaryText: region,
            aiStatusMsg: `✅ ${AI_STATS.lastSuccess}（v2.6.5 實測核對＋防誤報守衛）`,
            cards: [toEmailCard(ev, region, topTrigger)]
          };

          if (DRY_RUN) {
            console.log(`      🧪 [DRY_RUN 模擬發信] 主旨：${emailPayload.subject} -> 收件人 ${nonInitialEmails.length} 位`);
          } else {
            try {
              const sendRes = await callGas({ action: 'engine_send_email', emailPayload });
              if (sendRes && sendRes.success === false) {
                throw new Error(sendRes.message || 'GAS 回傳發信失敗');
              }
              emailsSentCount += nonInitialEmails.length;
              console.log(`      📩 已發送更新通知信至 ${nonInitialEmails.length} 位訂閱者`);
            } catch (sendErr) {
              emailSucceeded = false;
              console.log(`      ⚠️ 更新通知信發送失敗（保留舊旗標待下輪重試）：${sendErr.message}`);
            }
          }
        }

        // 確認通知發送無誤後才寫入新旗標，避免發信失敗卻永久鎖死旗標導致漏通知
        ev.notified_flags = emailSucceeded ? nextFlags : prevFlagsStr;

        await callGas({ action: 'engine_upsert_event', event: ev });
        updatedEventsCount++;

        if (oldEv) Object.assign(oldEv, ev);
        else existingEvents.push(ev);

        console.log(`   ✅ 已寫入 Concert_Events [${ev.event_type}]：${ev.event_title}`);
        console.log(`      📍 場地：${ev.venue} ｜ 📅 日期：${ev.event_date_text}`);
        if (ev.event_type === 'FESTIVAL') console.log(`      ⏱️ 演出次序時段：${ev.set_time_info}`);
        console.log(`      💰 票價：${ev.price_info}`);
        console.log(`      💳 優先：${ev.presale_text} [active=${ev.has_active_presale}] ${ev.presale_start_iso ? '(' + ev.presale_start_iso + ')' : ''}`);
        console.log(`      🎫 公售：${ev.public_sale_text} ${ev.public_sale_start_iso ? '(' + ev.public_sale_start_iso + ')' : ''}`);
        console.log(`      🔗 已驗證直達Link：${ev.verified_direct_url || '（尚未上架/未抓到）'}`);
        console.log(`      🏷️ 狀態：${ev.status} ｜ 觸發通知項：${triggers.map(t => t.flag).join(', ') || '無新觸發'}`);
      }
    } catch (err) {
      console.log(`   ❌ 核對失敗：${err.message}`);
    }

    await sleep(600);
  }

  if (pendingInitialSubs.length > 0) {
    console.log('\n==============================================================');
    console.log(`📨 處理 ${pendingInitialSubs.length} 筆首次訂閱確認報告（${DRY_RUN ? 'DRY_RUN 預覽模式' : 'LIVE 實發模式'}）：`);
    const scannedIds = [];
    const canonMap = {};

    for (const item of pendingInitialSubs) {
      const { sub, profile, regions } = item;
      const cardEntries = [];
      let idxCounter = 0;

      for (const reg of regions) {
        const evs = resultsByArtistRegion.get(`${profile.canonical_artist}__${reg}`) || [];
        if (evs.length === 0) {
          cardEntries.push({
            card: toEmailCard(null, reg, null),
            rank: getEmailCardSortRank(null),
            startMs: NaN,
            origIdx: idxCounter++
          });
        } else {
          evs.forEach(ev => {
            const startMs = ev.event_start_iso ? Date.parse(ev.event_start_iso) : (ev.event_end_iso ? Date.parse(ev.event_end_iso) : NaN);
            cardEntries.push({
              card: toEmailCard(ev, reg, null),
              rank: getEmailCardSortRank(ev),
              startMs,
              origIdx: idxCounter++
            });
          });
        }
      }

      // v2.6.2：強制排序（即將開賣／官宣中置頂，已結束場次一律沉底）
      const cards = sortEmailCardEntries(cardEntries);

      const upcomingCount = cards.filter(c => c.found && !c.isPast).length;
      const pastCount = cards.filter(c => c.found && c.isPast).length;
      let statusTag = '暫未有新開騷・已啟動監察';
      if (upcomingCount > 0) statusTag = `已核實 ${upcomingCount} 項即將演出情報`;
      else if (pastCount > 0) statusTag = '近期場次已結束・正監察新一輪';

      const cleanTo = String(sub.email || '').trim().toLowerCase();
      if (!cleanTo) continue;

      const emailPayload = {
        to: cleanTo,
        subject: `R!Concert V2 【${statusTag}】${profile.canonical_artist} (${regions.join(' / ')})`,
        badgeText: `【✅ 登記成功 ＆ 分區核對報告（${statusTag}）】`,
        artistName: profile.canonical_artist,
        identityNote: profile.identity_note,
        regionSummaryText: regions.join('、'),
        aiStatusMsg: `✅ ${AI_STATS.lastSuccess}（v2.6.5 全文交叉核對）`,
        cards
      };

      if (DRY_RUN) {
        console.log(`   🧪 [DRY_RUN 首封確認信預覽] 給 ${maskEmail(emailPayload.to)}｜主旨：${emailPayload.subject}（含 ${cards.length} 張情報卡）`);
      } else {
        try {
          const sendRes = await callGas({ action: 'engine_send_email', emailPayload });
          if (sendRes && sendRes.success === false) {
            throw new Error(sendRes.message || 'GAS 回傳發信失敗');
          }
          emailsSentCount++;
          scannedIds.push(sub.sub_id);
          canonMap[sub.sub_id] = profile.canonical_artist;
          console.log(`   📩 已寄出首封報告至 ${maskEmail(emailPayload.to)}（${profile.canonical_artist}）`);
        } catch (sendErr) {
          console.log(`   ⚠️ 首封報告寄送失敗 (${maskEmail(emailPayload.to)} / ${profile.canonical_artist})：${sendErr.message}`);
        }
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
      run_type: DRY_RUN ? 'DRY_RUN' : 'AUTO_PATROL',
      status: 'OK',
      watched_count: watchGroups.size,
      updated_count: updatedEventsCount,
      emails_sent: emailsSentCount,
      ai_engine_msg: aiSummary,
      notes: DRY_RUN ? 'v2.6.5 手動測試模式（未發信）' : `v2.6.5 港澳台巡邏完成（監察 ${watchGroups.size} 組）`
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
          run_type: DRY_RUN ? 'DRY_RUN' : 'AUTO_PATROL',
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
