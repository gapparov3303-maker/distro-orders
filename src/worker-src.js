/*
  Сервер для Telegram-бота и мини-приложения оптового каталога (Cloudflare Worker + Durable Object).
  При сборке (build.js) перед этим файлом подставляется shared.js и константа APP_HTML.

  Worker отдаёт страницу приложения и пересылает всё остальное в один Durable Object "Shop".
  Shop хранит каталог, фото, заказы и список продавцов, принимает запросы приложения и обновления от Telegram.
*/

const TG_API = 'https://api.telegram.org/bot';
const TG_FILE = 'https://api.telegram.org/file/bot';
const MAX_NEW_PER_USER = 5;   // сколько неподтверждённых заказов может висеть у одного покупателя
const MAX_ACTIVE = 300;       // защита от переполнения: столько активных заказов на весь склад
const HIST_CAP = 150;         // сколько завершённых заказов показывать в панели
const PROD_PHOTO_MAX = 300000; // фото товара: до 300 КБ (после сжатия на телефоне обычно 50-150 КБ)
const MAX_CATS = 40;          // категорий в каталоге
const MAX_ITEMS = 300;        // товаров в каталоге
const MAX_CART_LINES = 30;    // разных товаров в одном заказе
const MAX_QTY = 10000;        // штук одного товара в заказе
const PROD_BODY_MAX = 400000; // размер каталога, который принимает сервер (символов)
const MAX_STOCK = 1000000;    // предел для остатка и порога
const JR_CAP = 200;           // сколько последних движений остатков хранить в журнале
const MAX_CLIENTS = 3000;     // покупателей в базе
const MAX_ADDRS = 5;
const MAX_FAV = 100;
const WAIT_MAX = 50;           // «Kelganda ayting»: товаров, которые ждёт один покупатель
const WAIT_PER = 300;          // магазинов, которые ждут один товар
/* Оценка доставки: магазин ставит 1–5 звёзд и отмечает короткие пометки. RATE_DAYS — сколько дней после доставки можно оценить,
   RATE_KEEP — сколько последних оценок хранится для сводки продавца, RATE_LOW — с какой оценки продавцу приходит сообщение. */
const RATE_DAYS = 14, RATE_KEEP = 400, RATE_LOW = 3, RATE_C = 300;
const RATE_TAGS = { ontime: ['Вовремя', 'Oʻz vaqtida'], intact: ['Товар целый', 'Mahsulot butun'], polite: ['Вежливый', 'Xushmuomala'], late: ['Опоздал', 'Kechikdi'], miss: ['Чего-то не хватало', 'Nimadir yetishmadi'] };
const RATE_GOOD = ['ontime', 'intact', 'polite'];
/* Можно ли оценить доставку: выданный заказ с доставкой (или привёз доставщик), не продажа на месте, не старше RATE_DAYS. */
function rateable(o, now) {
  if (!o || o.status !== 'done' || o.rt || o.fs || o.vd) return false;
  if (o.mode !== 'delivery' && !o.cr && !o.far) return false;
  const t = Date.parse(o.statusAt || o.createdAt || '');
  return Number.isFinite(t) && (now || Date.now()) - t <= RATE_DAYS * 86400000;
}
const rateTags = k => (Array.isArray(k) ? k : []).map(x => RATE_TAGS[x] ? L(RATE_TAGS[x][0], RATE_TAGS[x][1]) : '').filter(Boolean).join(', ');          // товаров в избранном у одного покупателя          // адресов доставки у одного покупателя
const TEXT_MAX = 4000;        // сообщение Telegram до 4096 знаков, берём с запасом
const INIT_MAX_AGE = 2 * 24 * 3600; // initData старше двух суток не принимаем
const MAIN = 'main';          // первый продавец: его данные лежали в хранилище ещё до появления площадки
const MAX_SHOPS = 50;         // продавцов на площадке
const MIN_CODE = 12;          // короткий код продавца не принимаем
const HUB_TITLE = 'Sarbon';
const validDid = d => typeof d === 'string' && /^[a-z0-9]{2,12}$/.test(d);
/* Продажа на месте: покупатель из базы, который ещё не заходил в приложение, получает «аккаунт-заготовку».
   Настоящие номера Telegram намного меньше 1e13, поэтому заготовка с ними не пересекается; номер выводится из номера записи в базе. */
const VU_BASE = 1e13;
const vuOf = bid => VU_BASE + (parseInt(String(bid).slice(1), 36) % 9e12);
const isVu = uid => Number.isSafeInteger(uid) && uid >= VU_BASE;
const NEXT ={ new: ['accepted', 'cancelled'], accepted: ['ready', 'cancelled'], ready: ['done', 'cancelled'] };

/* ---------- утилиты ---------- */
const enc = new TextEncoder();
const toHex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(data));
}
const sha256hex = async s => toHex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
function safeEq(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
/* Проверяет, что байты похожи на настоящий JPEG разумного размера (читает только заголовки). */
function checkJpeg(u, lim) {
  const minW = lim.minW, minH = lim.minH, maxSide = lim.maxSide;
  const n = u.length;
  if (n < 1000 || u[0] !== 0xFF || u[1] !== 0xD8 || u[2] !== 0xFF || u[n - 2] !== 0xFF || u[n - 1] !== 0xD9) return false;
  let i = 2, w = 0, h = 0;
  while (i + 4 < n) {
    if (u[i] !== 0xFF) return false;
    const m = u[i + 1];
    if (m === 0xFF) { i++; continue; }
    if (m === 0x01 || (m >= 0xD0 && m <= 0xD8)) { i += 2; continue; }
    const len = (u[i + 2] << 8) | u[i + 3];
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
      if (i + 9 > n) return false;
      h = (u[i + 5] << 8) | u[i + 6];
      w = (u[i + 7] << 8) | u[i + 8];
      break;
    }
    if (m === 0xDA || len < 2) return false;
    i += 2 + len;
  }
  return !(w < minW || h < minH || w > maxSide || h > maxSide);
}
const PROD_PHOTO_LIM = { minW: 64, minH: 64, maxSide: 2000 };
/* фото при доставке (снимает доставщик перед «Доставлен покупателю»): JPEG до 400 КБ, лежит под ключом dp:<заказ>, у заказа метка dph {v, at, c, cn} */
const DPH_MAX = 400000, DPH_LIM = { minW: 200, minH: 200, maxSide: 2000 };
const INV_PHOTO_MAX = 1500000, INV_PHOTO_LIM = { minW: 300, minH: 300, maxSide: 8000 };   // фото накладной (рисует телефон доставщика): до 1,5 МБ, длинная сторона до 8000 px
/* Фото компании (логотип в списке продавцов): одно, JPEG до 200 КБ, лежит в хранилище компании под ключом logo;
   версия (cfg.shop.logo) меняется с каждой загрузкой, поэтому адрес /img/<компания>/_logo?v=… кэшируется навсегда. */
const LOGO_MAX = 200000, LOGO_LIM = { minW: 64, minH: 64, maxSide: 1200 }, LOGO_ID = '_logo';
const cleanLogoV = v => (typeof v === 'string' && /^[A-Za-z0-9]{1,12}$/.test(v) ? v : '');
/* Фото товара: до трёх. Первое (pv) показывается на карточке в каталоге и лежит там же, где лежало единственное фото раньше (p:<товар>);
   второе и третье (pv2, pv3) лежат в p2:<товар> и p3:<товар>. Фото всегда идут подряд, без дыр: убрали первое, второе встаёт на его место. */
const PHOTOS_MAX = 3;
const photoKey = (id, n) => (n > 1 ? 'p' + n + ':' : 'p:') + id;
const photoVers = it => {
  const v = [it.pv, it.pv2, it.pv3].map(x => (typeof x === 'string' ? x : ''));
  const n = v.findIndex(x => !x);
  return n < 0 ? v : v.slice(0, n);
};

const json = (obj, status) => new Response(JSON.stringify(obj), {
  status: status || 200,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});
const html = (body, status) => new Response(body, {
  status: status || 200,
  headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
});
/* Запрос к Telegram Bot API. Сбой сети не бросает ошибку, а возвращается как {ok:false}. */
async function tgApi(token, method, payload) {
  if (!token) return { ok: false, description: 'BOT_TOKEN не задан' };
  try {
    const r = await fetch(TG_API + token + '/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload || {}),
      signal: AbortSignal.timeout(6000)
    });
    return await r.json();
  } catch (e) {
    return { ok: false, description: String(e && e.message || e) };
  }
}
const ID_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function randId(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return [...a].map(x => ID_CHARS[x % ID_CHARS.length]).join('');
}
const cleanStr = (v, n, keepNl) => typeof v === 'string'
  ? v.replace(keepNl ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n)
  : '';
const clampN = (v, lo, hi, def) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def; };

/* Проверка подписи данных Mini App (initData) по алгоритму Telegram. */
async function verifyInitData(initData, token) {
  if (!initData || typeof initData !== 'string' || initData.length > 4096) return { err: 'auth' };
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash) return { err: 'auth' };
  p.delete('hash');
  const entries = [...p.entries()].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  const dcs = entries.map(e => e[0] + '=' + e[1]).join('\n');
  const secret = await hmac('WebAppData', token);
  const calc = toHex(await hmac(secret, dcs));
  if (!safeEq(calc, hash.toLowerCase())) return { err: 'auth' };
  const age = Math.floor(Date.now() / 1000) - Number(p.get('auth_date') || 0);
  if (!(age >= -300 && age <= INIT_MAX_AGE)) return { err: 'expired' };
  let user = null;
  try { user = JSON.parse(p.get('user') || 'null'); } catch (e) { /* ignore */ }
  if (!user || !Number.isSafeInteger(user.id)) return { err: 'auth' };
  return { user };
}

/* ---------- настройки склада, которые присылает продавец ---------- */
function sanitizeCfg(d) {
  const out = mergeCfg(d && typeof d === 'object' ? d : null);
  const s = out.shop;
  s.name = cleanStr(s.name, 60) || DEFAULT.shop.name;
  s.legal = cleanStr(s.legal, 80);   // юридическое название: показывается под названием в каталоге
  s.info = cleanStr(s.info, 100);    // строка для информации (адрес) по-русски: под названием в списке продавцов
  s.infoUz = cleanStr(s.infoUz, 100);   // то же по-узбекски; если один язык пуст, показывается другой
  s.logo = cleanLogoV(s.logo);       // версия фото компании: меняется только загрузкой фото, не формой настроек
  s.phone = cleanStr(s.phone, 30);
  s.telegram = cleanStr(s.telegram, 40).replace(/^@/, '').replace(/[^A-Za-z0-9_]/g, '');
  s.address = cleanStr(s.address, 120);
  s.addressUz = cleanStr(s.addressUz, 120);
  s.delivery = s.delivery !== false;
  s.leadHours = Math.round(clampN(s.leadHours, 0, 240, 2));
  s.deliveryLeadHours = Math.round(clampN(s.deliveryLeadHours, 0, 240, 24));
  s.openFrom = Math.round(clampN(s.openFrom, 0, 22, 9));
  s.openTo = Math.round(clampN(s.openTo, 1, 23, 20));
  if (s.openTo <= s.openFrom) s.openTo = Math.min(23, s.openFrom + 1);
  s.minOrder = Math.round(clampN(s.minOrder, 0, 1e9, 0));
  s.deliveryFee = Math.round(clampN(s.deliveryFee, 0, 1e9, 0));
  s.freeDeliveryFrom = Math.round(clampN(s.freeDeliveryFrom, 0, 1e9, 0));
  s.discounts = cleanDiscounts(s.discounts);
  s.ref = cleanRef(s.ref);   // «Магазин приглашает магазин»
  s.dph = cleanDph(s.dph);   // «Фото при доставке»: выключено, по желанию доставщика, обязательно
  s.regions = cleanRegions(s.regions);
  s.rates = cleanRates(s.rates, s.regions);   // свои цена доставки, порог и минимум по регионам
  s.far = cleanFar(s.far);   // «Дальняя доставка: после оплаты» (Производители)
  s.home = cleanRegion(s.home);
  s.category = cleanCat(s.category);
  s.bazaar = s.category === 'bazaar' ? cleanBz(s.bazaar) : '';   // базар выбирается только в категории «Базары»
  return out;
}

/* ---------- каталог ---------- */
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(id);
/* Видео товара: пост в общем публичном канале площадки. vd = «канал/номер поста» (канал хранится вместе с постом, чтобы ссылка жила и после смены канала).
   Ставит только бот, когда продавец прислал ему видео; приложение vd не задаёт (sanitizeProd берёт его из сохранённых данных). */
const VIDEO_CH = 'sarbon_video';            // канал по умолчанию, владелец меняет в приложении
const VIDEO_MAX_SEC = 60;                   // длиннее — бот не принимает
const VIDEO_MAX_BYTES = 20 * 1024 * 1024;   // в приложении играет ролик не тяжелее: бот может скачать у Telegram файл не больше 20 МБ, а приложению видео отдаёт наш сервер
const VIDEO_UP_BYTES = 50 * 1024 * 1024;    // в канал можно до 50 МБ: бот копирует пост, не скачивая файл; тяжелее 20 МБ в приложении — кнопка «Открыть в Telegram»
const VIDEO_WAIT_MS = 15 * 60 * 1000;       // сколько бот ждёт видео после нажатия «Добавить видео»
const VIDEO_DAY_MAX = 30;                   // видео от одного человека в сутки
const TG_MINIAPP = 'app';                   // короткое имя Mini App в BotFather (t.me/<бот>/app): по нему кнопка под видео в канале открывает приложение сразу на товаре
const miniLink = (bot, did, pid) => 'https://t.me/' + bot + '/' + TG_MINIAPP + '?startapp=p_' + did + '_' + pid;
/* Кнопка под постом в канале (в каналах разрешены только кнопки-ссылки) */
const videoMarkup = (bot, did, pid) => bot && validDid(did) && validId(pid) ? { inline_keyboard: [[{ text: btn2('🛒 Buyurtma berish', '🛒 Заказать'), url: miniLink(bot, did, pid) }]] } : undefined;
/* Свой текст продавца под видео: ссылку на товар из текста убираем — её заменяет кнопка под постом */
const VIDEO_LINK_RE = /(?:https?:\/\/)?t\.me\/[A-Za-z0-9_]{5,32}\/app\?startapp=\S+/g;
const videoOwnCap = cap => String(cap).replace(VIDEO_LINK_RE, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1024);
const VIDEO_CAP_MAX = 1000;                 // подпись под видео: у Telegram предел 1024 знака, оставляем запас
const VIDEO_CAP_EDITS = 20;                 // сколько подписей правим за один раз (дальше Telegram начинает отказывать)
const cleanVd = v => typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_]{4,31}\/\d{1,12}$/.test(v) ? v : '';
const cleanVch = v => { const t = String(v || '').trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^@/, '').replace(/[/?#].*$/, ''); return /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(t) ? t : ''; };
/* Как проиграть видео в приложении: номера файлов в Telegram (видео, кадр-заставка) и тип. Это знает только сервер, покупателю и клиенту не отдаётся. */
const TG_FILE_ID = /^[A-Za-z0-9_-]{10,200}$/;
const cleanVx = v => {
  if (!v || typeof v !== 'object' || typeof v.f !== 'string' || !TG_FILE_ID.test(v.f)) return null;
  const o = { f: v.f };
  if (typeof v.t === 'string' && TG_FILE_ID.test(v.t)) o.t = v.t;
  o.m = typeof v.m === 'string' && /^video\/[a-z0-9.+-]{2,30}$/.test(v.m) ? v.m : 'video/mp4';
  if (v.c === 1) o.c = 1;   // под видео свой текст продавца: при правке товара подпись не переписываем
  return o;
};
/* Range: bytes=a-b, bytes=a-, bytes=-n → [начало, конец] или null, если диапазон не годится */
function parseRange(h, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(h || '').trim());
  if (!m || (m[1] === '' && m[2] === '') || !(size > 0)) return null;
  let a, b;
  if (m[1] === '') { const n = Number(m[2]); if (!(n > 0)) return null; a = Math.max(0, size - n); b = size - 1; }
  else { a = Number(m[1]); b = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
  return a <= b && a < size ? [a, b] : null;
}
const vdParts = vd => { const m = cleanVd(vd).match(/^(.+)\/(\d+)$/); return m ? { ch: m[1], id: Number(m[2]) } : null; };
/* Подпись под видео в канале: два блока (узбекский, потом русский) и в конце продавец. В блоке три части, между ними пустая строка:
   название с весом; цена, акция или новинка, упаковка, минимум, ступени цены; описание (переносы строк продавца сохраняются).
   Части без данных не пишутся, без узбекского названия остаётся один русский блок.
   Не длиннее VIDEO_CAP_MAX знаков: при нехватке места обрезается описание, сначала более длинное. */
function videoCaption(it, seller) {
  const was = LANG;
  const block = lang => {
    setLang(lang);
    const uz = lang === 'uz', name = cleanStr(uz ? it.uz : it.name, 60);
    if (!name) return null;
    const w = weightLabel(it), head = name + (w ? ', ' + w : ''), lines = [], price = Number(it.price) || 0;
    if (price > 0) lines.push('💰 ' + money(price) + ' / ' + pcsWord(it));
    if (it.tag === 'sale') lines.push('🔥 ' + tagName('sale') + (oldPrice(it) ? ' −' + salePct(it) + '% (' + L('было ', 'avval ') + money(oldPrice(it)) + ')' : ''));
    else if (it.tag === 'new') lines.push('🆕 ' + tagName('new'));
    const pk = PACK_KEYS.filter(k => packSize(it, k)).map((k, i) => (uz ? (k === 'box' ? 'qutida ' : 'blokda ') : (i ? 'в ' : 'В ') + (k === 'box' ? 'коробке ' : 'блоке ')) + packSize(it, k) + ' ' + pcsWord(it));
    if (pk.length) lines.push('📦 ' + (uz ? pk[0].charAt(0).toUpperCase() + pk[0].slice(1) : pk[0]) + pk.slice(1).map(x => ', ' + x).join('') + (packOnly(it) ? ' · ' + L('только ', 'faqat ') + packOnlyWord(it) : ''));
    if (minQty(it)) lines.push('📌 ' + minText(it));
    const tr = tiersOf(it).filter(t => Number(t.n) >= 2 && Number(t.price) > 0).map(t => qtyFrom(it, t.n) + ': ' + money(t.price));
    if (tr.length) lines.push('📉 ' + tr.join('; '));
    const desc = String((uz ? it.descUz : it.desc) || '').replace(/\r/g, '').replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return { head, lines, label: L('Описание: ', 'Tavsif: '), desc };
  };
  const blocks = [block('uz'), block('ru')].filter(Boolean);
  setLang(was);
  const tail = cleanStr(seller, 60);
  const render = () => blocks.map(b => [[b.head], b.lines, b.desc ? [b.label + b.desc] : []].filter(x => x.length).map(x => x.join('\n')).join('\n\n')).join('\n\n') + (tail ? '\n\n' + tail : '');
  let out = render();
  while (out.length > VIDEO_CAP_MAX) {
    const b = blocks.slice().sort((x, y) => y.desc.length - x.desc.length)[0];
    if (!b || !b.desc) break;
    const over = out.length - VIDEO_CAP_MAX;
    b.desc = over + 1 >= b.desc.length ? '' : b.desc.slice(0, b.desc.length - over - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…';
    out = render();
  }
  return out.slice(0, VIDEO_CAP_MAX);
}
const emptyProd = () => ({ cats: [], items: [] });
function normProd(d) {
  const out = emptyProd();
  if (d && typeof d === 'object') {
    out.cats = (Array.isArray(d.cats) ? d.cats : []).filter(x => x && typeof x === 'object');
    out.items = (Array.isArray(d.items) ? d.items : []).filter(x => x && typeof x === 'object');
  }
  return out;
}
/* Штук в блоке или коробке: 0 (нет такой упаковки) или от 2 до 10 000. */
const cleanPack = v => { const n = Math.round(Number(v)); return n >= 2 && n <= MAX_QTY ? n : 0; };
/* «Продаётся только упаковками»: 'box' или 'blk', и только если такая упаковка у товара есть. Поле не прислали (прайс из Excel, старое приложение) — остаётся прежнее. */
const cleanOnly = (v, blk, box, prevOnly) => { const k = v === undefined ? prevOnly : v; return (k === 'box' && box) || (k === 'blk' && blk) ? k : ''; };
/* Проверка товаров. У одобренного товара метки ms нет совсем (так выглядят и все прежние товары).
   ms: 'draft' — продавец добавил, но ещё не отправил на проверку; 'wait' — ждёт проверки; 'ret' — владелец вернул с причиной mc.
   mt — когда статус менялся в последний раз, ma — когда владелец одобрил. Эти поля продавец не задаёт: берутся из сохранённых данных. */
const MOD_BAD_NAMES = ['', 'Без названия', 'Новый товар'];
const MOD_REASON_MAX = 300;
const isShown = it => !it.ms && !it.hid;   // одобрен и не скрыт продавцом: такие считаются в списке продавцов
const ruCount = (n, w) => { const m = n % 100, k = n % 10; return m > 10 && m < 15 ? w[2] : k === 1 ? w[0] : k > 1 && k < 5 ? w[1] : w[2]; };
const ruTovar = n => n + ' ' + ruCount(n, ['товар', 'товара', 'товаров']);
/* Что мешает отправить товар на проверку: название, цена, категория. */
function modProblems(it, cats) {
  const bad = [];
  if (MOD_BAD_NAMES.includes(String(it.name || '').trim())) bad.push('name');
  if (!(Number(it.price) > 0)) bad.push('price');
  if (!cats.some(c => c.id === it.cat)) bad.push('cat');
  return bad;
}
/* Чистит то, что прислал продавец. Версию фото (pv) клиент не задаёт: берём из сохранённых данных.
   mod: {state, at} — в каком состоянии начинают новые товары (draft, wait; у владельца ok — метки нет). */
function sanitizeProd(d, old, mod) {
  const oldItems = new Map(normProd(old).items.map(i => [i.id, i]));
  const src = normProd(d);
  const cats = [], seenC = new Set();
  src.cats.slice(0, MAX_CATS).forEach(c => {
    let id = validId(c.id) ? c.id : 'c' + randId(5);
    while (seenC.has(id)) id = 'c' + randId(5);
    seenC.add(id);
    cats.push({ id, name: cleanStr(c.name, 40) || 'Без названия', uz: cleanStr(c.uz, 40) });
  });
  const items = [], seen = new Set();
  src.items.slice(0, MAX_ITEMS).forEach(o => {
    let id = validId(o.id) ? o.id : 'p' + randId(6);
    while (seen.has(id)) id = 'p' + randId(6);
    seen.add(id);
    const prev = oldItems.get(id);
    const price = Math.round(clampN(o.price, 0, 1e8, 0));
    const blk = cleanPack(o.blk), box = cleanPack(o.box);
    // минимум для заказа: в коробках или блоках, только если такая упаковка у товара есть; иначе в штуках (от 2); не больше 10 000 штук
    const mu = o.mu === 'box' && box ? 'box' : o.mu === 'blk' && blk ? 'blk' : '';
    const mn0 = Math.floor(Number(o.mn)), mn = mn0 >= (mu ? 1 : 2) ? Math.min(mn0, Math.floor(MAX_QTY / (mu === 'box' ? box : mu === 'blk' ? blk : 1))) : 0;
    items.push({
      id,
      cat: cats.some(c => c.id === o.cat) ? o.cat : (cats[0] ? cats[0].id : ''),
      name: cleanStr(o.name, 60) || 'Без названия',
      uz: cleanStr(o.uz, 60),
      desc: cleanStr(o.desc, 300, true),
      descUz: cleanStr(o.descUz, 300, true),
      amount: Math.round(clampN(o.amount, 0, 100000, 0) * 1000) / 1000,
      unit: UNIT_IDS.includes(o.unit) ? o.unit : 'g',
      price,
      tiers: cleanTiers(o.tiers, price),
      blk,
      box,
      only: cleanOnly(o.only, blk, box, prev && prev.only),
      ...(hasDims(o) ? { dl: cleanDim(o.dl), dw: cleanDim(o.dw), dh: cleanDim(o.dh) } : {}),   // габариты одной штуки в упаковке, см (для доставки «за габарит»)
      ...(mn ? { mn, ...(mu ? { mu } : {}) } : {}),   // минимум для заказа: mn штук, коробок или блоков (mu)
      on: o.on !== false,
      ...(o.hid === true ? { hid: true } : {}),   // продавец скрыл товар: покупатели его не видят, продавцу он виден с пометкой «Скрыт»
      tag: o.tag === 'sale' || o.tag === 'new' ? o.tag : '',
      ...(trKid(o.ret) ? { ret: o.ret } : {}),   // вид возвратной тары или инвентаря, который идёт с товаром (магазин возвращает)
      old: o.tag === 'sale' ? Math.round(clampN(o.old, 0, 1e8, 0)) : 0,
      pv: prev && typeof prev.pv === 'string' ? prev.pv : '',
      pv2: prev && typeof prev.pv2 === 'string' ? prev.pv2 : '',
      pv3: prev && typeof prev.pv3 === 'string' ? prev.pv3 : '',
      ...(prev && cleanVd(prev.vd) ? { vd: prev.vd, ...(cleanVx(prev.vx) ? { vx: cleanVx(prev.vx) } : {}) } : {})   // видео ставит только бот
    });
    const it = items[items.length - 1];
    if (prev) {
      if (prev.ms) { it.ms = prev.ms; if (prev.mt) it.mt = prev.mt; if (prev.mc) it.mc = prev.mc; }
      if (prev.ma) it.ma = prev.ma;
    } else if (mod && mod.state && mod.state !== 'ok') {
      it.ms = mod.state;
      if (mod.state === 'wait') it.mt = mod.at;
    }
  });
  return { cats, items };
}

/* ---------- остатки ---------- */
/* Каталог для покупателей: у товаров с учётом добавляется av (сколько можно заказать, не больше 10 000) и lw (товара мало).
   Товар на проверке виден покупателю без цены (серой карточкой «На модерации»), черновики и возвращённые не видны совсем.
   Скрытый продавцом товар (hid) покупателю не отдаётся вовсе.
   admin: продавцу отдаётся всё, с метками проверки и скрытое тоже. */
function publicProd(prod, stk, admin) {
  const items = [];
  prod.items.forEach(it => {
    if (it.hid && !admin) return;
    if (it.ms && !admin) {
      if (it.ms !== 'wait') return;
      items.push({ id: it.id, cat: it.cat, name: it.name, uz: it.uz || '', desc: it.desc, descUz: it.descUz, amount: it.amount, unit: it.unit, price: 0, tiers: [], blk: 0, box: 0, on: true, tag: '', old: 0, pv: it.pv, pv2: it.pv2, pv3: it.pv3, ms: 'wait' });
      return;
    }
    const v = stk && !it.ms ? stkPublic(stk[it.id], MAX_QTY) : undefined;
    const pub = 'vx' in it ? (({ vx, ...r }) => r)(it) : it;   // номера файлов Telegram наружу не идут
    items.push(!v ? pub : Object.assign({}, pub, v.lw ? { av: v.av, lw: 1 } : { av: v.av }));
  });
  return { cats: prod.cats, items };
}
/* «Kelganda ayting»: можно ли сейчас заказать товар (то же, что soldOut в приложении, наоборот). */
function canOrder(it, stk) {
  if (!it || it.hid || it.ms || it.on === false) return false;
  const v = stk ? stkPublic(stk[it.id], MAX_QTY) : undefined;
  if (!v) return true;
  if (!(v.av > 0)) return false;
  if (packOnly(it) && v.av < packStep(it)) return false;
  if (minQty(it) > 0 && v.av < minQty(it)) return false;
  return true;
}
/* Сообщение магазину, который ждал товар: на его языке. */
function waitText(it, lang, shopName) {
  setLang(lang);
  const t = (lang === 'uz' ? uzTitle(it) : ruTitle(it));
  setLang(lang);
  const out = L('✅ Товар, который вы ждали, снова в продаже!\n\n', '✅ Siz kutgan mahsulot yana sotuvda!\n\n') + t
    + (Number(it.price) > 0 ? '\n' + L('Цена: ', 'Narxi: ') + money(it.price) : '')
    + (shopName ? '\n' + L('Продавец: ', 'Sotuvchi: ') + shopName : '');
  setLang('ru');
  return out;
}
/* Название для журнала и сообщений: «Рис, 25 кг». */
function ruTitle(it) {
  setLang('ru');
  const w = weightLabel(it);
  return String(it.name || '') + (w ? ', ' + w : '');
}
function uzTitle(it) {
  setLang('uz');
  const w = weightLabel(it);
  return String(it.uz || it.name || '') + (w ? ', ' + w : '');
}
const intIn = (v, lo, hi) => (typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi) ? v : null;

/* ---------- проверка заказа и пересчёт цены на сервере ---------- */
/* Имя, телефон, способ получения, адрес, комментарий и время. */
function validateForm(f, cfg) {
  const name = cleanStr(f.name, 60);
  const phone = cleanStr(f.phone, 25);
  const digits = phone.replace(/\D/g, '').length;
  const comment = cleanStr(f.comment, 500, true);
  if (!name || digits < 9 || digits > 15) return { err: 'bad_request' };
  // дальняя доставка после оплаты (Производители): только доставка по адресу, времени нет — срок считается от оплаты
  if (farOn(cfg.shop)) {
    const address = cleanStr(f.address, 200);
    if (address.length < 5) return { err: 'bad_request' };
    const eta = ymd(new Date(shopNow().getTime() + Math.max(1, cleanFar(cfg.shop.far).days) * 86400000));
    return { name, phone, comment, mode: 'delivery', address, region: '', pickupAt: eta + 'T12:00', far: true, loc: cleanLoc(f.loc) };
  }
  const mode = f.mode === 'delivery' ? 'delivery' : 'pickup';
  // продавец категории «Базар»: покупатель в Навои, товар едет на склад в Навои. Дата и время не нужны, доставку до двери согласует продавец
  const bz = isBzShop(cfg.shop);
  let address = '', region = '';
  if (mode === 'delivery') {
    if (!bz && cfg.shop.delivery === false) return { err: 'no_delivery' };
    // доставка только в отмеченные регионы: регион нужен, и он должен быть из списка. Самовывоз не ограничен.
    if (!bz) {
      region = cleanRegion(f.region);
      if (hasZone(cfg.shop.regions)) {
        if (!region) return { err: 'region_need' };
        if (!cleanRegions(cfg.shop.regions).includes(region)) return { err: 'no_region' };
      }
    }
    address = cleanStr(f.address, 200);
    if (address.length < 5) return { err: 'bad_request' };
  }
  if (bz) return { name, phone, comment, mode, address, region: '', pickupAt: '', bz: true, loc: cleanLoc(f.loc) };
  const date = typeof f.date === 'string' ? f.date : '', time = typeof f.time === 'string' ? f.time : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return { err: 'pickup' };
  // час запаса, чтобы не спорить с клиентскими часами
  const pk = pickupInfo(cfg, new Date(shopNow().getTime() - 3600000), leadFor(cfg, mode));
  if (date > pk.max || !pk.slots(date).includes(time)) return { err: 'pickup' };
  // точка на карте необязательна; неверную молча отбрасываем, заказ из-за неё не отклоняем
  return { name, phone, comment, mode, address, region, pickupAt: date + 'T' + time, loc: cleanLoc(f.loc) };
}

/* Продажа на месте: покупатель берётся из базы, поэтому проверяем только имя и телефон. Выдано «сейчас» (время по часам магазина), доставки нет. */
function validateFieldForm(f) {
  const name = cleanStr(f.name, 60), phone = cleanStr(f.phone, 25);
  const digits = phone.replace(/\D/g, '').length;
  if (!name || digits < 9 || digits > 15) return { err: 'bad_request' };
  const nw = shopNow();
  return { name, phone, comment: '', mode: 'delivery', address: cleanStr(f.address || '', 200), region: '', pickupAt: ymd(nw) + 'T' + String(nw.getHours()).padStart(2, '0') + ':' + String(nw.getMinutes()).padStart(2, '0'), loc: null };
}

/* Заказ: цены и названия берём только из каталога на сервере. */
/* Предел ручной скидки доставщика, %: 0 — скидку давать нельзя (так у всех, пока продавец не включит). */
const DM_MAX = 50;
const crDm = c => { const v = c && c.dm; return Number.isInteger(v) && v >= 1 && v <= DM_MAX ? v : 0; };
function validateOrder(b, cfg, prod, stk, field, rp) {
  // field: продажа на месте; {dm} — сколько процентов скидки доставщику разрешено (0 — нисколько)
  const fdm = field && typeof field === 'object' ? crDm({ dm: field.dm }) : 0;
  if (!b || typeof b !== 'object' || !Array.isArray(b.cart) || !b.form || typeof b.form !== 'object') return { err: 'bad_request' };
  if (b.cart.length < 1 || b.cart.length > MAX_CART_LINES) return { err: 'bad_request' };
  const items = [], seen = new Set();
  let total = 0, md = 0, missing = false, packBad = null, minBad = null;
  for (const c of b.cart) {
    if (!c || typeof c !== 'object') return { err: 'bad_request' };
    let qty = c.qty;
    if (typeof qty !== 'number' || !Number.isFinite(qty) || qty > MAX_QTY || typeof c.id !== 'string' || seen.has(c.id)) return { err: 'bad_request' };
    seen.add(c.id);
    const it = prod.items.find(x => x.id === c.id);
    // продажа на месте: товар на вес (кг, л) можно продать дробным весом, до сотых (9,87 кг); у остальных и в обычных заказах только целые штуки
    const wt = !!(field && it && isWt(it));
    if (wt && !Number.isInteger(qty)) {
      if (Math.abs(qty * 100 - Math.round(qty * 100)) > 1e-6) return { err: 'bad_request' };
      qty = r2(qty);
    }
    if ((!wt && !Number.isInteger(qty)) || qty < (wt ? 0.01 : 1)) return { err: 'bad_request' };
    if (!it || it.on === false || it.ms || it.hid) { missing = true; continue; }   // на проверке и скрытое заказать нельзя
    const base = unitPrice(it, qty);    // цена за штуку с учётом ступеней: считает только сервер
    let price = base;
    // продажа на месте: доставщик, которому продавец разрешил скидку, называет свою цену за единицу, но не выше обычной и не ниже предела
    if (c.price !== undefined) {
      if (!field || !fdm) return { err: 'no_discount' };
      if (typeof c.price !== 'number' || !Number.isInteger(c.price) || c.price < 1 || c.price > base) return { err: 'bad_discount', id: it.id };
      if (c.price < base) {
        const floor = Math.ceil(base * (100 - fdm) / 100);
        if (c.price < floor) return { err: 'discount_limit', id: it.id, minp: floor };
        price = c.price;
        md += lineSum(base, qty) - lineSum(price, qty);
      }
    }
    const line = { id: it.id, name: it.name, uz: it.uz || '', amount: it.amount, unit: it.unit, price, qty };
    if (trKid(it.ret)) line.ret = it.ret;   // с товаром идёт тара или инвентарь этого вида
    if (price < base) line.bp = base;
    if (hasDims(it)) { line.dl = cleanDim(it.dl); line.dw = cleanDim(it.dw); line.dh = cleanDim(it.dh); }
    if (packSize(it, 'box')) line.box = packSize(it, 'box');
    if (packSize(it, 'blk')) line.blk = packSize(it, 'blk');
    const step = packStep(it);
    if (step > 1 && qty % step) { packBad = { id: it.id, step }; break; }   // только упаковками: количество кратно упаковке
    const mq = minQty(it);
    if (mq && qty < mq && !minBad) minBad = { id: it.id, minq: mq };   // меньше минимума для заказа
    items.push(line);
    total += lineSum(price, qty);
  }
  if (packBad) return { err: 'pack', id: packBad.id, step: packBad.step };
  if (missing) return { err: 'unavailable' };
  if (minBad) return { err: 'min_qty', id: minBad.id, minq: minBad.minq };
  // остатки: заказать можно не больше, чем доступно (на складе минус уже отложенное под другие заказы)
  const short = [];
  if (stk) items.forEach(it => {
    const s = stk[it.id];
    if (s && it.qty > stkAvail(s)) short.push({ id: it.id, avail: stkAvail(s) });
  });
  if (short.length) return { err: 'stock', short };
  // продажа на месте: товар отдаётся сразу, поэтому ни даты и времени, ни региона, ни минимальной суммы, ни доставки нет
  const fm = field ? validateFieldForm(b.form) : validateForm(b.form, cfg);
  if (fm.err) return fm;
  // минимальная сумма и порог бесплатной доставки считаются по товарам до скидки, доставка к ним не прибавляется
  // у доставки в отмеченный регион могут быть свои минимум, цена и порог; самовывоз и доставка без региона по общим
  const min = field ? 0 : ratesFor(cfg.shop, fm.mode, fm.region).min;
  if (min > 0 && total < min) return { err: 'min_order', min };
  // своя цена доставщика итоговая: скидка компании по сумме заказа на неё не накладывается
  // скидка за приглашение (rp, %) прибавляется к скидке от суммы; на продажу на месте и свою цену доставщика не действует
  const dc = md > 0 ? { pct: 0, amount: 0, rp: 0 } : orderDiscountRef(cfg, total, field ? 0 : rp);
  // дальняя доставка: цену перевозки считает сервер по весу, габаритам или договорённости; в итог она входит, только если оплата «в цене заказа»
  let far = null, fee;
  if (fm.far) {
    const fc = cleanFar(cfg.shop.far), calc = farCalc(cfg.shop, items, total);
    const fp = fc.pay === 'both' ? (b.form.fp === 'drv' ? 'drv' : b.form.fp === 'in' ? 'in' : '') : fc.pay;
    if (!fp) return { err: 'bad_request' };
    far = { m: calc.m, w: calc.w, v: calc.v, fee: calc.fee, fp, dy: fc.days, rq: fc.req };
    fee = fp === 'in' && calc.fee > 0 ? calc.fee : 0;
  } else fee = field ? 0 : deliveryFee(cfg, fm.mode, total, fm.region);
  return { items, sub: total, md, disc: dc.amount, dpct: dc.pct, rfp: dc.rp || 0, fee, total: total - dc.amount + fee, name: fm.name, phone: fm.phone, comment: fm.comment, mode: fm.mode, address: fm.address, region: fm.region, pickupAt: fm.pickupAt, loc: fm.loc, far };
}

/* Настройки для покупателей: реквизиты оплаты дальней доставки видит только продавец, покупателю они приходят в сообщении о заказе */
const pubCfg = (cfg, admin) => {
  if (admin || !cfg.shop.far || !cfg.shop.far.req) return cfg;
  const c = clone(cfg);
  c.shop.far.req = '';
  return c;
};
const publicOrder = o => { const x = Object.assign({}, o); delete x.uid; delete x.agk; delete x.tg; delete x.msgs; delete x.rs; delete x.cm; delete x.cmx; delete x.vd; delete x.cr; delete x.crAt; delete x.whu; delete x.shu; delete x.sntu; delete x.rfc; return x; };
const adminOrder = o => { const x = Object.assign({}, o); delete x.uid; delete x.agk; delete x.msgs; delete x.rs; delete x.cm; delete x.cmx; delete x.whu; delete x.shu; delete x.sntu; delete x.rfc; return x; };
/* Убирает у заказа «Фото при доставке»; возвращает ключ снимка, который нужно стереть (или null). */
const dphDrop = o => { if (!o || !o.dph) return null; delete o.dph; return 'dp:' + o.id; };
/* Заказ для кладовщика: состав и данные покупателя, чтобы сверить привезённое; без внутренних полей. */
const whOrder = o => ({ id: o.id, createdAt: o.createdAt, status: o.status, mode: o.mode, name: o.name, org: o.org || '', phone: o.phone, items: o.items || [], total: o.total, comment: o.comment || '', wh: o.wh || null, ship: !!o.ship, sent: !!o.sent, sat: o.sent ? o.sent.at : '' });
/* Отправка разрешена и записана в долг: заказ уже нельзя отменить (долг в журнале расчётов закрывается оплатой, а не отменой заказа). */
const shipLocked = o => !!(o && o.ship && o.pay && o.pay.m === 'credit');
/* Заказы, которые «В корзину» не стирает: Базар (без даты) и заказы через склад Sarbon: оплата и отправка идут у них мимо кассы доставщика, откатывать их вслепую рискованно.
   Дальняя доставка стирается: оплата записана заранее (в кассу и в долги не попадает), так что откатываются только отчёт, комиссия, склад и счётчики; оплаченный заказ в пути не отменяется (paid_far). */
const eraseLocked = o => !!(o && (o.ship || o.sent || o.whu || o.shu || o.sntu || noWhen(o)));
const fmtKg = (kg, lang) => String(Math.round(Number(kg) * 100) / 100).replace('.', ',') + (lang === 'uz' ? ' kg' : ' кг');

/* ---------- клиентская база ---------- */
const phoneOk = p => { const d = p.replace(/\D/g, '').length; return d >= 9 && d <= 15; };

/* «О нас»: вступление на двух языках и контакты площадки. Правит владелец, видят все.
   Телефон хранится как +998…, Telegram и Instagram как ник (ссылку и @ человек может вписать, лишнее отрезается). */
const ABOUT_MAX = 1500;
const ABOUT_EMPTY = () => ({ ru: '', uz: '', phone: '', tg: '', ig: '' });
function cleanAbout(b) {
  b = b && typeof b === 'object' ? b : {};
  const txt = x => cleanStr(typeof x === 'string' ? x.replace(/\r\n?/g, '\n') : x, ABOUT_MAX, true).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  const v = ABOUT_EMPTY();
  v.ru = txt(b.ru); v.uz = txt(b.uz);
  const ph = cleanStr(b.phone, 25);
  if (ph) {
    if (!phoneOk(ph)) return { err: 'bad_phone' };
    const d = ph.replace(/\D/g, '');
    v.phone = '+' + (d.length === 9 ? '998' + d : d);
  }
  const nick = (x, host) => cleanStr(x, 120).replace(new RegExp('^(?:https?:\\/\\/)?(?:www\\.)?(?:' + host + ')\\/', 'i'), '').replace(/^@/, '').replace(/[/?#].*$/, '');
  const tg = nick(b.tg, 't\\.me|telegram\\.me');
  if (tg) { if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(tg)) return { err: 'bad_tg' }; v.tg = tg; }
  const ig = nick(b.ig, 'instagram\\.com');
  if (ig) { if (!/^[A-Za-z0-9._]{1,30}$/.test(ig)) return { err: 'bad_ig' }; v.ig = ig; }
  return { v };
}
const newClient = (uid, since) => ({ uid, name: '', phone: '', org: '', addrs: [], note: '', grp: '', blocked: false, since: since || new Date().toISOString(), last: '', n: 0, ds: 0, sum: 0, tg: { username: '', name: '' }, lang: '' });
/* то, что клиент видит о себе: заметка, группа и блокировка остаются у продавца */
const clientPublic = c => c ? { name: c.name, phone: c.phone, org: c.org, addrs: c.addrs } : null;
const sameAddr = (a, b) => a.toLowerCase() === b.toLowerCase();
/* Что дистрибьютор знает о магазине из общей базы: заказы у него, его заметка, группа и блокировка.
   cs: записи клиентов этого дистрибьютора, относящиеся к магазину (у магазина может быть несколько сотрудников со своими аккаунтами);
   bn: заметка и группа, которые дистрибьютор ведёт по номеру магазина в базе (работает и у магазина без аккаунта). */
function mineRow(bid, cs, bn) {
  const r = { bid, has: cs.length > 0, n: 0, ds: 0, sum: 0, last: '', blocked: false, note: '', grp: '', tg: '' };
  for (const c of cs) {
    r.n += Number(c.n) || 0; r.ds += Number(c.ds) || 0; r.sum += Number(c.sum) || 0;
    if (String(c.last || '') > r.last) r.last = String(c.last);
    if (c.blocked) r.blocked = true;
    if (!r.tg && c.tg && c.tg.username) r.tg = String(c.tg.username);
  }
  const src = bn || cs.find(c => c.note || c.grp) || {};
  r.note = src.note || ''; r.grp = src.grp || '';
  return r;
}
/* Поля клиента из запроса. Приходит только то, что меняют; admin разрешает ещё заметку, группу и блокировку. */
function cleanClient(b, admin) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { err: 'bad_request' };
  const v = {};
  for (const k of ['name', 'phone', 'org']) if (b[k] !== undefined && typeof b[k] !== 'string') return { err: 'bad_request' };
  if (b.name !== undefined) v.name = cleanStr(b.name, 60);
  if (b.phone !== undefined) { v.phone = cleanStr(b.phone, 25); if (v.phone && !phoneOk(v.phone)) return { err: 'bad_phone' }; }
  if (b.org !== undefined) v.org = cleanStr(b.org, 80);
  if (b.addrs !== undefined) {
    if (!Array.isArray(b.addrs) || b.addrs.length > 30) return { err: 'bad_request' };
    const out = [];
    for (const a of b.addrs) {
      if (typeof a !== 'string') return { err: 'bad_request' };
      const x = cleanStr(a, 200);
      if (!x) continue;
      if (x.length < 5) return { err: 'bad_addr' };
      if (!out.some(y => sameAddr(x, y))) out.push(x);
    }
    if (out.length > MAX_ADDRS) return { err: 'too_many_addrs' };
    v.addrs = out;
  }
  if (admin) {
    if (b.note !== undefined) { if (typeof b.note !== 'string') return { err: 'bad_request' }; v.note = cleanStr(b.note, 500, true); }
    if (b.grp !== undefined) { if (typeof b.grp !== 'string') return { err: 'bad_request' }; v.grp = cleanStr(b.grp, 30); }
    if (b.blocked !== undefined) v.blocked = b.blocked === true;
  }
  return { v };
}
/* Строки о клиенте для карточки продавца в Telegram: группа и заметка. */
function clientLines(cl) {
  if (!cl) return '';
  const p = [];
  if (cl.grp) p.push(L('👥 Группа: ', '👥 Guruh: ') + cl.grp);
  if (cl.note) p.push(L('📝 Заметка: ', '📝 Eslatma: ') + cl.note);
  return p.join('\n');
}

/* ---------- тексты для Telegram ---------- */
const STATUS_ICON = { new: '🆕', accepted: '🛠', ready: '✅', done: '📦', cancelled: '❌' };

/* Кнопки под заказом несут номер дистрибьютора, чтобы нажатие дошло до его хранилища. У первого дистрибьютора формат прежний: так работают и старые сообщения в чате. */
const cbPrefix = did => (did && did !== MAIN ? did + ':' : '');
/* Разбор данных кнопки под заказом: «s:<заказ>:<статус>», «c:<заказ>», «b:<заказ>», «p:<заказ>:<оплата>[:<дней>]».
   У дистрибьюторов кроме первого после буквы идёт ещё его номер. Номера заказов начинаются с «Z-», а у номера дистрибьютора дефиса нет. */
function cbParse(data) {
  const parts = String(data || '').split(':');
  const kind = parts[0];
  const withDid = kind === 's' || kind === 'q' || kind === 'h' ? parts.length >= 4 : kind === 'p' ? !/^Z-/.test(parts[1] || '') : parts.length >= 3;
  const i = withDid ? 2 : 1;
  return { kind, did: withDid ? parts[1] : MAIN, id: parts[i], to: parts[i + 1], days: parts[i + 2] };
}
/* Сообщение владельцу об оплате комиссии (узбекский сверху, русский ниже). act: '' — платёж ждёт решения, иначе итог: ok, no, void, cancel. */
function commOwnerText(name, p, due, act, by) {
  return biL(() => {
    const L1 = [L('💰 ' + name + ': оплата комиссии', '💰 ' + name + ': komissiya toʻlovi')];
    L1.push(L((p.bn || 'Продавец') + ' отметил оплату: ' + money(p.a), (p.bn || 'Sotuvchi') + ' toʻlovni belgiladi: ' + money(p.a)));
    if (p.note) L1.push(L('Комментарий: ', 'Izoh: ') + p.note);
    const d = due >= 0 ? money(due) : L('аванс ', 'avans ') + money(-due);
    L1.push((act ? L('К оплате теперь: ', 'Endi toʻlanishi kerak: ') : L('К оплате до подтверждения: ', 'Tasdiqlashdan oldin toʻlanishi kerak: ')) + d);
    const who = by ? ' (' + by + ')' : '';
    if (!act) L1.push(L('Нажмите «Получил», когда деньги пришли.', 'Pul kelgach, «Qabul qildim» tugmasini bosing.'));
    else if (act === 'ok') L1.push(L('✅ Подтверждено', '✅ Tasdiqlandi') + who);
    else if (act === 'no') L1.push(L('❌ Не получено', '❌ Olinmadi') + who);
    else if (act === 'void') L1.push(L('↩️ Отменено владельцем', '↩️ Egasi bekor qildi') + who);
    else L1.push(L('↩️ Продавец отозвал платёж', '↩️ Sotuvchi toʻlovni qaytarib oldi'));
    return L1.join('\n');
  });
}
/* Адреса, которые открывает кнопка в Telegram: каталог дистрибьютора и его панель продавца. */
const shopUrl = (origin, did) => origin + '/' + (did ? '?d=' + did : '');
const sellerUrl = (origin, did) => origin + '/?d=' + (did || MAIN) + '&v=seller';
const courierUrl = (origin, did) => origin + '/?d=' + (did || MAIN) + '&v=courier';
/* Сообщения персоналу (продавцу, доставщику, владельцу): сверху узбекский, ниже русский, как в приветствии.
   biL(f): f собирает текст через L(ru, uz) и вызывается дважды, сначала для узбекского, потом для русского. */
function biL(f, sep) {
  setLang('uz');
  const u = f();
  setLang('ru');
  return u + (sep === undefined ? '\n\n' : sep) + f();
}
/* Две готовые строки: узбекская сверху, русская ниже. Порядок аргументов как в L(): biU(русский, узбекский). */
const biU = (ru, uz, sep) => uz + (sep === undefined ? '\n\n' : sep) + ru;
/* Подпись кнопки на двух языках в одну строку. Порядок аргументов как на экране: btn2(узбекский, русский). */
const btn2 = (uz, ru) => { const e = uz.match(/^\S+/)[0]; return uz + ' · ' + (ru.startsWith(e + ' ') ? ru.slice(e.length + 1) : ru); };   // значок в начале не дублируется
/* Ответ на нажатие кнопки: узбекский сверху, русский ниже (Telegram принимает до 200 знаков). Порядок аргументов как в L(): ans2(русский, узбекский). */
const ans2 = (ru, uz) => uz + '\n' + ru;
const PAY_UZ = { cash: '💵 Naqd', card: '💳 Karta', bank: '🏦 Oʻtkazma', credit: '📒 Qarzga' };
const payBtn = k => btn2(PAY_UZ[k], PAY_RU[k].replace(/^\S+\s/, ''));
/* Что из базы магазинов добавить к карточке заказа: только то, чего в самом заказе нет или что отличается (название, другие номера, адрес). */
function bsExtra(o) {
  const b = o.bs, n = x => String(x || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!b) return { name: '', ph: [], addr: '' };
  return {
    name: b.name && n(b.name) !== n(o.org) && n(b.name) !== n(o.name) ? b.name : '',
    ph: [b.phone].concat(b.ph || []).filter(p => p && phoneKey(p) !== phoneKey(o.phone)),
    addr: o.mode === 'delivery' && b.addr && n(b.addr) !== n(o.address) ? b.addr : ''
  };
}
/* Точка для карты: своя точка заказа главная, иначе сохранённая точка магазина из базы. */
const orderLoc = o => o.loc || (o.bs && o.bs.loc) || null;
function adminCard(o, shop, origin, confirm, cl, did, debt, hasCr) {
  const px = cbPrefix(did);
  const bzo = noWhen(o);   // заказ Базара идёт через склад: доставщиков нет, закрыть можно после разрешения отправки
  if (bzo) hasCr = false;
  const day = dayOf(new Date().toISOString());
  // сначала текст на двух языках; очень длинный заказ: показываем первые позиции, чтобы итог и кнопки не потерялись
  const part = k => biL(() => {
    const who = o.tg && o.tg.username ? '@' + o.tg.username : L('без username', 'username yoʻq');
    const cLines = clientLines(cl);
    const dLine = o.status === 'cancelled' ? '' : debtLine(debt, day);
    const st = stOf(o.status, o.mode, o);
    const tail = '\n\n' + (cLines ? cLines + '\n' : '') + (dLine ? dLine + '\n' : '') + 'Telegram: ' + who + (o.tg && o.tg.name ? ' (' + o.tg.name + ')' : '')
      + (o.agn ? '\n' + L('🧑‍💼 Заказ принял агент: ', '🧑‍💼 Buyurtmani agent oldi: ') + o.agn : '')
      + '\n' + L('Статус: ', 'Holat: ') + L(st.name, st.uz) + (o.crn ? '\n' + L('🚚 Доставщик: ', '🚚 Yetkazuvchi: ') + o.crn : o.mode === 'delivery' && o.status === 'ready' && hasCr ? '\n' + L('🚚 Ждёт доставщика', '🚚 Yetkazuvchi kutilmoqda') : '') + (o.pay ? '\n' + payLine(o.pay) : '')
      + (o.dph && o.status === 'done' ? '\n' + L('📷 Фото при доставке: в приложении, в заказе', '📷 Yetkazilgandagi rasm: ilovada, buyurtma ichida') : '');
    const fnote = o.far && o.status !== 'cancelled' && o.status !== 'done' ? farAdminNote(o) : '';
    const ask = confirm === 'pay' ? '\n\n' + L('Как покупатель оплатил заказ? К оплате: ', 'Xaridor buyurtma uchun qanday toʻladi? Toʻlanadi: ') + money(o.total)
      : confirm === 'days' ? '\n\n' + L('На сколько дней записать долг?', 'Qarzni necha kunga yozamiz?') : '';
    return STATUS_ICON[o.status] + ' ' + orderText(o, shop, k) + tail + (fnote ? '\n' + fnote : '') + ask;
  });
  let text = part();
  for (let k = (o.items || []).length - 1; text.length > TEXT_MAX && k >= 1; k--) text = part(k);
  if (text.length > TEXT_MAX) text = text.slice(0, TEXT_MAX - 10) + '…';
  const rows = [];
  const btn = (t, d) => ({ text: t, callback_data: d });
  const del = o.mode === 'delivery';
  const back = btn(btn2('Orqaga', 'Назад'), 'b:' + px + o.id);
  if (confirm === 'pay') {
    rows.push([btn(payBtn('cash'), 'p:' + px + o.id + ':cash'), btn(payBtn('card'), 'p:' + px + o.id + ':card')]);
    rows.push([btn(payBtn('bank'), 'p:' + px + o.id + ':bank'), btn(payBtn('credit'), 'p:' + px + o.id + ':credit')]);
    rows.push([{ text: btn2('✂️ Qisman darhol', '✂️ Часть сразу'), web_app: { url: sellerUrl(origin, did) } }]);
    rows.push([back]);
  } else if (confirm === 'days') {
    rows.push([3, 7, 14, 30].map(n => btn(n + ' kun · дн.', 'p:' + px + o.id + ':credit:' + n)));
    rows.push([btn(btn2('Orqaga', 'Назад'), 's:' + px + o.id + ':done')]);
  } else if (confirm) {
    rows.push([btn(btn2('Ha, bekor qilish', 'Да, отменить заказ'), 's:' + px + o.id + ':cancelled')]);
    rows.push([back]);
  } else {
    if (o.status === 'new') rows.push([btn(btn2('✅ Ishga olish', '✅ Принять в работу'), 's:' + px + o.id + ':accepted')]);
    // дальняя доставка: отправить можно только после оплаты, её и данные водителя продавец отмечает в приложении
    if (o.status === 'accepted' && o.far) { if (o.pay) rows.push([btn(btn2('🚚 Joʻnatildi', '🚚 Отправлен'), 's:' + px + o.id + ':ready')]); }
    else if (o.status === 'accepted') rows.push([btn(bzo ? btn2('📦 Omborga olib bordim', '📦 Отвёз на склад') : del ? btn2('📦 Joʻnatishga tayyor', '📦 Готов к отправке') : btn2('📦 Topshirishga tayyor', '📦 Готов к выдаче'), 's:' + px + o.id + ':ready')]);
    // доставку закрывает доставщик; продавцу кнопка нужна, только если доставщиков нет (или самовывоз)
    if (o.status === 'ready' && !(del && hasCr) && !buyerCloses(o)) rows.push([btn(del ? btn2('🚚 Yetkazildi', '🚚 Доставлен покупателю') : btn2('🤝 Topshirildi', '🤝 Выдан покупателю'), 's:' + px + o.id + ':done')]);
    if (NEXT[o.status] && !o.sent && !(o.far && o.pay)) rows.push([btn(btn2('❌ Bekor qilish', '❌ Отменить'), 'c:' + px + o.id)]);
    const ml = orderLoc(o);
    if (ml) rows.push([{ text: '📍 Яндекс.Карты', url: mapUrl('y', ml) }, { text: '📍 Google Maps', url: mapUrl('g', ml) }]);
    rows.push([{ text: btn2('Sotuvchi paneli', 'Панель продавца'), web_app: { url: sellerUrl(origin, did) } }]);
  }
  return { text, reply_markup: { inline_keyboard: rows } };
}

/* Сообщение доставщику: заказ готов к доставке. state: null — свободен, 'mine' — взял этот доставщик, 'given' — назначил продавец, строка — имя того, кто уже взял. */
function courierCard(o, shop, origin, did, state) {
  const px = cbPrefix(did), bx = bsExtra(o);
  let text = biL(() => {
    const when = whenText(o);
    const head = state === 'given' ? L('🚚 Вам назначен заказ ', '🚚 Sizga buyurtma tayinlandi: ') : state === 'mine' ? L('🚚 Вы взяли заказ ', '🚚 Siz buyurtmani oldingiz: ') : state ? L('✔ Заказ ', '✔ Buyurtma ') : L('🚚 Готов к доставке: заказ ', '🚚 Yetkazishga tayyor: buyurtma ');
    return head + o.id + (state && state !== 'mine' && state !== 'given' ? L(' уже взял ' + state, ' allaqachon olingan: ' + state) : '')
      + '\n\n' + (o.org ? o.org + ' · ' : '') + o.name + '\n' + L('Телефон: ', 'Telefon: ') + o.phone
      + '\n' + L('Адрес: ', 'Manzil: ') + (o.address || '—')
      + (bx.addr ? '\n' + L('Адрес в базе: ', 'Bazadagi manzil: ') + bx.addr : '')
      + (bx.ph.length ? '\n' + L('Другие номера: ', 'Boshqa raqamlar: ') + bx.ph.join(', ') : '')
      + (bx.name ? '\n' + L('В базе: ', 'Bazada: ') + bx.name : '')
      + '\n' + L('Когда: ', 'Qachon: ') + when
      + '\n' + L('Сумма: ', 'Summa: ') + money(o.total)
      + (o.comment ? '\n' + L('Комментарий: ', 'Izoh: ') + o.comment : '');
  });
  if (text.length > TEXT_MAX) text = text.slice(0, TEXT_MAX - 1) + '…';
  const rows = [];
  if (!state) rows.push([{ text: btn2('🚚 Oldim', '🚚 Взял'), callback_data: 'k:' + px + o.id }]);
  const ml = orderLoc(o);
  if (ml) rows.push([{ text: '📍 Яндекс.Карты', url: mapUrl('y', ml) }, { text: '📍 Google Maps', url: mapUrl('g', ml) }]);
  rows.push([{ text: btn2('Yetkazib berishni ochish', 'Открыть доставку'), web_app: { url: courierUrl(origin, did) } }]);
  return { text, reply_markup: { inline_keyboard: rows } };
}

/* Что ещё нужно сделать продавцу по заказу с дальней доставкой (строка под карточкой) */
function farAdminNote(o) {
  if (o.pay && o.status === 'accepted') return L('✅ Оплата получена. Отправьте груз и отметьте это в приложении (можно указать водителя).', '✅ Toʻlov olindi. Yukni joʻnating va ilovada belgilang (haydovchini yozish mumkin).');
  if (o.pay && o.status === 'ready') return L('🚚 Груз отправлен. Заказ закроется, когда покупатель нажмёт «Получил».', '🚚 Yuk joʻnatildi. Buyurtma xaridor «Oldim» tugmasini bosganda yopiladi.');
  if (o.pay) return '';
  const need = !farFeeKnown(o) ? L('\n⚠️ Назовите стоимость доставки в приложении.', '\n⚠️ Yetkazib berish narxini ilovada ayting.') : '';
  return L('💳 Ждём оплату: груз отправляем только после неё. Оплату отмечайте в приложении.', 'Toʻlovni kutamiz: yuk faqat toʻlovdan keyin joʻnatiladi. Toʻlovni ilovada belgilang.') + need;
}
/* Блок про оплату в сообщениях покупателю: сколько платить, что водителю, реквизиты (вызывать после setLang) */
function farPayBlock(o) {
  const f = o.far || {}, P = [];
  if (farInPrice(o)) {
    P.push(L('К оплате: ', 'Toʻlanadi: ') + money(o.total) + (farFeeKnown(o) ? (f.fee > 0 ? L(' (вместе с доставкой ', ' (yetkazib berish bilan ') + money(f.fee) + ')' : '') : L(' + доставка, её цену назовёт продавец', ' + yetkazib berish, narxini sotuvchi aytadi')));
  } else {
    P.push(L('К оплате продавцу: ', 'Sotuvchiga toʻlanadi: ') + money(o.total));
    P.push(L('Перевозка водителю при получении: ', 'Yuk tashish, qabul qilganda haydovchiga: ') + (farFeeKnown(o) ? money(f.fee) : L('сумму назовёт продавец', 'summani sotuvchi aytadi')));
  }
  if (f.rq) P.push(L('Реквизиты для оплаты:\n', 'Toʻlov rekvizitlari:\n') + f.rq);
  return P.join('\n');
}
function customerText(o, kind, shop) {
  setLang(o.lang === 'uz' ? 'uz' : 'ru');
  const del = o.mode === 'delivery';
  const wl = whenLine(o);
  const bzo = noWhen(o);   // заказ Базара: самовывоз со склада в Навои, адрес продавца не показываем
  const addr = bzo ? '' : L(shop.address, shop.addressUz || shop.address);
  const contact = (shop.telegram ? '@' + shop.telegram : '') + (shop.phone ? (shop.telegram ? ', ' : '') + shop.phone : '');
  const place = del ? L('\nАдрес доставки: ', '\nYetkazib berish manzili: ') + o.address
    : (addr ? L('\nАдрес: ', '\nManzil: ') + addr : '');
  const name = shop.name || DEFAULT.shop.name;
  if (o.far && ['placed', 'faraccepted', 'farfee', 'farpaid', 'farsent', 'farremind'].includes(kind)) {
    const head = {
      placed: L('Заказ ' + o.id + ' отправлен продавцу. Когда он подтвердит, напишем сюда.', 'Buyurtma ' + o.id + ' sotuvchiga yuborildi. U tasdiqlagach, shu yerga yozamiz.'),
      faraccepted: L('🛠 Заказ ' + o.id + ' принят. Отправим товар сразу после оплаты.', '🛠 Buyurtma ' + o.id + ' qabul qilindi. Yukni toʻlovdan keyin darhol joʻnatamiz.'),
      farfee: L('💰 Заказ ' + o.id + ': продавец назвал стоимость доставки.', '💰 Buyurtma ' + o.id + ': sotuvchi yetkazib berish narxini aytdi.'),
      farremind: L('💳 Заказ ' + o.id + ' ждёт оплаты. Товар отправим сразу после неё.', '💳 Buyurtma ' + o.id + ' toʻlovni kutmoqda. Yukni toʻlovdan keyin darhol joʻnatamiz.')
    };
    if (kind === 'farpaid') return L('✅ Заказ ' + o.id + ': оплата получена. Готовим к отправке.\n' + wl, '✅ Buyurtma ' + o.id + ': toʻlov olindi. Joʻnatishga tayyorlaymiz.\n' + wl);
    if (kind === 'farsent') {
      const d = (o.far && o.far.dsp) || {}, drv = [d.n, d.ph].filter(Boolean).join(', ');
      const dl = (drv ? L('\nВодитель: ', '\nHaydovchi: ') + drv : '') + (d.wb ? L('\nНакладная / номер груза: ', '\nYuk xati / raqami: ') + d.wb : '');
      const drvPay = !farInPrice(o) ? L('\nПеревозка водителю при получении: ', '\nYuk tashish, qabul qilganda haydovchiga: ') + (farFeeKnown(o) ? money(o.far.fee) : L('сумму назовёт продавец', 'summani sotuvchi aytadi')) : '';
      return L('🚚 Заказ ' + o.id + ' отправлен.' + dl + drvPay + '\nАдрес доставки: ' + o.address + '\nКогда получите, нажмите «Получил» в «Мои заказы».',
        '🚚 Buyurtma ' + o.id + ' joʻnatildi.' + dl + drvPay + '\nYetkazib berish manzili: ' + o.address + '\nOlganingizda «Mening buyurtmalarim»da «Oldim» tugmasini bosing.');
    }
    return head[kind] + '\n' + wl + (kind === 'placed' ? L('\nАдрес доставки: ', '\nYetkazib berish manzili: ') + o.address : '') + '\n' + farPayBlock(o)
      + (kind === 'farfee' || o.pay ? '' : L('\nТовар отправляется только после оплаты.', '\nYuk faqat toʻlovdan keyin joʻnatiladi.'));
  }
  switch (kind) {
    case 'placed': return L(
      'Заказ ' + o.id + ' отправлен продавцу. Когда он подтвердит, напишем сюда.\n' + wl + place + (bzo ? '\nСумма заказа: ' + money(o.total) + '. Оплату и доставку согласуете с продавцом.' : '\nК оплате при получении: ' + money(o.total)),
      'Buyurtma ' + o.id + ' sotuvchiga yuborildi. U tasdiqlagach, shu yerga yozamiz.\n' + wl + place + (bzo ? '\nBuyurtma summasi: ' + money(o.total) + '. Toʻlov va yetkazib berishni sotuvchi bilan kelishasiz.' : '\nOlganda toʻlanadi: ' + money(o.total)));
    case 'accepted': return L(
      '🛠 Заказ ' + o.id + ' принят в работу.\n' + wl + place,
      '🛠 Buyurtma ' + o.id + ' ishga qabul qilindi.\n' + wl + place);
    case 'ready': if (bzo) return L(
      '📦 Заказ ' + o.id + ': продавец собрал заказ и отвёз его на склад Sarbon. Когда склад примет и взвесит, напишем сюда.',
      '📦 Buyurtma ' + o.id + ': sotuvchi buyurtmani yigʻib, Sarbon omboriga olib bordi. Ombor qabul qilib, tortgach, shu yerga yozamiz.');
      return del ? L(
      '📦 Заказ ' + o.id + ' собран и скоро будет доставлен.\nОплата при получении: ' + money(o.total) + place,
      '📦 Buyurtma ' + o.id + ' yigʻildi va tez orada yetkaziladi.\nOlganda toʻlanadi: ' + money(o.total) + place) : L(
      '📦 Заказ ' + o.id + ' готов, можно забирать.\nОплата при получении: ' + money(o.total) + place,
      '📦 Buyurtma ' + o.id + ' tayyor, olib ketishingiz mumkin.\nOlganda toʻlanadi: ' + money(o.total) + place);
    case 'done': {
      const owe = o.pay && o.pay.m === 'credit' ? Math.max(0, (Number(o.total) || 0) - (Number(o.pay.paid) || 0)) : 0;
      const dueRu = owe ? '\nОплатить до ' + dmy(o.pay.due) + ': ' + money(owe) : '', dueUz = owe ? '\nToʻlov muddati ' + dmy(o.pay.due) + ': ' + money(owe) : '';
      return (del ? L(
        '🤝 Заказ ' + o.id + ' доставлен. Спасибо, что выбрали ' + name + '!' + dueRu,
        '🤝 Buyurtma ' + o.id + ' yetkazildi. ' + name + 'ni tanlaganingiz uchun rahmat!' + dueUz) : L(
        '🤝 Спасибо, что выбрали ' + name + '!' + dueRu,
        '🤝 ' + name + 'ni tanlaganingiz uchun rahmat!' + dueUz));
    }
    case 'taken': return L(
      '🚚 Заказ ' + o.id + ': доставщик ' + o.crn + ' везёт ваш заказ.' + (o.crp ? '\nТелефон: ' + o.crp : '') + '\nОплата при получении: ' + money(o.total),
      '🚚 Buyurtma ' + o.id + ': yetkazib beruvchi ' + o.crn + ' buyurtmangizni olib ketmoqda.' + (o.crp ? '\nTelefon: ' + o.crp : '') + '\nOlganda toʻlanadi: ' + money(o.total));
    case 'warehouse': case 'warehouse2': {
      const w = o.wh || {}, first = kind === 'warehouse';
      const body = L('\nВес: ' + fmtKg(w.kg, 'ru') + '.\nПеревозка в Навои: ' + money(w.fee) + ' (' + money(w.rate) + ' за 1 кг), платится водителю.\nСумма заказа: ' + money(o.total) + '.',
        '\nOgʻirligi: ' + fmtKg(w.kg, 'uz') + '.\nNavoiygacha yuk tashish: ' + money(w.fee) + ' (1 kg uchun ' + money(w.rate) + '), haydovchiga toʻlanadi.\nBuyurtma summasi: ' + money(o.total) + '.');
      if (!first) return L('⚖️ Заказ ' + o.id + ': вес уточнён.' + body, '⚖️ Buyurtma ' + o.id + ': ogʻirlik aniqlashtirildi.' + body);
      return L('📦 Заказ ' + o.id + ' принят на складе Sarbon.' + body + '\nСпособ оплаты согласуйте с продавцом' + (contact ? ': ' + contact : '') + '.\nПосле оплаты склад отправит груз в Навои.',
        '📦 Buyurtma ' + o.id + ' Sarbon omboriga qabul qilindi.' + body + '\nToʻlov usulini sotuvchi bilan kelishib oling' + (contact ? ': ' + contact : '') + '.\nToʻlovdan keyin ombor yukni Navoiyga joʻnatadi.');
    }
    case 'shipok': {
      const later = !o.pay, w = o.wh || {};
      const pn = later ? L('при получении в Навои', 'Navoiyda olganda') : payLine(o.pay).replace(/^(Оплата|Toʻlov): /, '');
      const fee = w.fee ? L('\nПеревозка в Навои ' + money(w.fee) + ' платится водителю.', '\nNavoiygacha yuk tashish ' + money(w.fee) + ' haydovchiga toʻlanadi.') : '';
      return L('✅ Заказ ' + o.id + ': продавец разрешил отправку в Навои.\nОплата: ' + pn + '.' + fee + (contact ? '\nВопросы: ' + contact : ''),
        '✅ Buyurtma ' + o.id + ': sotuvchi Navoiyga joʻnatishga ruxsat berdi.\nToʻlov: ' + pn + '.' + fee + (contact ? '\nSavollar: ' + contact : ''));
    }
    case 'sent': return L(
      '🚚 Заказ ' + o.id + ' отправлен со склада в Навои.\n' + (del ? 'Доставку до двери согласует с вами продавец' + (contact ? ': ' + contact : '') + '.' : 'Заберите заказ на складе в Навои.') + '\nКогда получите, нажмите «Получил» в «Мои заказы».',
      '🚚 Buyurtma ' + o.id + ' ombordan Navoiyga joʻnatildi.\n' + (del ? 'Eshikkacha yetkazishni sotuvchi siz bilan kelishadi' + (contact ? ': ' + contact : '') + '.' : 'Buyurtmani Navoiydagi ombordan olib keting.') + '\nOlganingizda «Mening buyurtmalarim»da «Oldim» tugmasini bosing.');
    case 'unsent': return L(
      '⚠️ Заказ ' + o.id + ': склад отменил отправку в Навои. Дождитесь нового сообщения.' + (contact ? '\nВопросы: ' + contact : ''),
      '⚠️ Buyurtma ' + o.id + ': ombor Navoiyga joʻnatishni bekor qildi. Yangi xabarni kuting.' + (contact ? '\nSavollar: ' + contact : ''));
    case 'unship': return L(
      '⚠️ Заказ ' + o.id + ': продавец отозвал разрешение на отправку. Способ оплаты уточните у продавца' + (contact ? ': ' + contact : '') + '.',
      '⚠️ Buyurtma ' + o.id + ': sotuvchi joʻnatishga ruxsatni qaytarib oldi. Toʻlov usulini sotuvchi bilan aniqlashtiring' + (contact ? ': ' + contact : '') + '.');
    case 'cancelled': return L(
      '❌ Заказ ' + o.id + ' отменён продавцом.' + (contact ? '\nВопросы: ' + contact : ''),
      '❌ Buyurtma ' + o.id + ' sotuvchi tomonidan bekor qilindi.' + (contact ? '\nSavollar: ' + contact : ''));
  }
  return '';
}

/* Приветствие на двух языках: сверху язык человека (по языку его Telegram), ниже второй.
   Многие в Узбекистане пользуются Telegram на русском или английском, но говорят по-узбекски. */
const bilingual = (lang, ru, uz) => lang === 'uz' ? uz + '\n\n' + ru : ru + '\n\n' + uz;
/* Приветствие (/start): сверху всегда узбекский, ниже русский, язык Telegram у человека не важен.
   Один текст для всех, в том числе для продавцов (строки «Вы продавец…» нет). Если продавец один или человек пришёл по ссылке на продавца, выбирать из списка нечего: «выберите товары», иначе «выберите продавца и товары».
   Когда говорит площадка, она так и называется: «Bu Sarbon platformasi» / «Это платформа Sarbon»; когда от имени продавца, только его название. Про оплату одно общее: у продавцов она разная (при получении, договорная у Базара). */
function welcomeText(lang, shop) {
  setLang(lang);
  const name = (shop && shop.name) || DEFAULT.shop.name;
  const direct = !!(shop && shop.direct);
  const uz = 'Assalomu alaykum! Bu ' + (direct ? name : name + ' platformasi') + ' 🛒\n«Buyurtma» tugmasini bosing, ' + (direct ? 'mahsulotlarni' : 'sotuvchi va mahsulotlarni') + ' tanlang va buyurtma bering. Olib ketish yoki yetkazib berish. Toʻlov usuli sotuvchiga bogʻliq.';
  const ru = 'Здравствуйте! Это ' + (direct ? name : 'платформа ' + name) + ' 🛒\nНажмите «Заказать», выберите ' + (direct ? 'товары' : 'продавца и товары') + ' и оформите заказ. Самовывоз или доставка. Способ оплаты зависит от продавца.';
  return uz + '\n\n' + ru;
}
const openBtn = (origin, text, url) => ({ inline_keyboard: [[{ text, web_app: { url: url || origin + '/' } }]] });

/* ---------- выгрузки: Excel, сборочный лист, резервная копия ---------- */
const PICK_MAX = 100;                  // заказов в одном сборочном листе
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const BACKUP_PHOTO_BUDGET = 20000000;  // сколько байт фото кладём в резервную копию (Telegram принимает файл до 50 МБ)

/* ZIP без сжатия: хватает для xlsx и резервной копии, а кода почти нет. files: [{name, data: Uint8Array}] */
const CRC_T = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(u) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < u.length; i++) c = CRC_T[(c ^ u[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function zipStore(files) {
  const now = new Date();
  const dosT = (now.getUTCHours() << 11) | (now.getUTCMinutes() << 5) | (now.getUTCSeconds() >> 1);
  const dosD = ((Math.max(1980, now.getUTCFullYear()) - 1980) << 9) | ((now.getUTCMonth() + 1) << 5) | now.getUTCDate();
  const ents = files.map(f => ({ nm: enc.encode(f.name), d: f.data, crc: crc32(f.data) }));
  let size = 22;
  ents.forEach(e => { size += 30 + e.nm.length + e.d.length + 46 + e.nm.length; });
  const out = new Uint8Array(size), dv = new DataView(out.buffer);
  let p = 0;
  const offs = [];
  ents.forEach(e => {
    offs.push(p);
    dv.setUint32(p, 0x04034b50, true); dv.setUint16(p + 4, 20, true); dv.setUint16(p + 6, 0x0800, true); dv.setUint16(p + 8, 0, true);
    dv.setUint16(p + 10, dosT, true); dv.setUint16(p + 12, dosD, true); dv.setUint32(p + 14, e.crc, true);
    dv.setUint32(p + 18, e.d.length, true); dv.setUint32(p + 22, e.d.length, true); dv.setUint16(p + 26, e.nm.length, true); dv.setUint16(p + 28, 0, true);
    out.set(e.nm, p + 30); out.set(e.d, p + 30 + e.nm.length);
    p += 30 + e.nm.length + e.d.length;
  });
  const cd = p;
  ents.forEach((e, i) => {
    dv.setUint32(p, 0x02014b50, true); dv.setUint16(p + 4, 20, true); dv.setUint16(p + 6, 20, true); dv.setUint16(p + 8, 0x0800, true); dv.setUint16(p + 10, 0, true);
    dv.setUint16(p + 12, dosT, true); dv.setUint16(p + 14, dosD, true); dv.setUint32(p + 16, e.crc, true);
    dv.setUint32(p + 20, e.d.length, true); dv.setUint32(p + 24, e.d.length, true); dv.setUint16(p + 28, e.nm.length, true);
    dv.setUint16(p + 30, 0, true); dv.setUint16(p + 32, 0, true); dv.setUint16(p + 34, 0, true); dv.setUint16(p + 36, 0, true); dv.setUint32(p + 38, 0, true);
    dv.setUint32(p + 42, offs[i], true);
    out.set(e.nm, p + 46);
    p += 46 + e.nm.length;
  });
  dv.setUint32(p, 0x06054b50, true); dv.setUint16(p + 4, 0, true); dv.setUint16(p + 6, 0, true);
  dv.setUint16(p + 8, ents.length, true); dv.setUint16(p + 10, ents.length, true);
  dv.setUint32(p + 12, p - cd, true); dv.setUint32(p + 16, cd, true); dv.setUint16(p + 20, 0, true);
  return out;
}

/* Книга Excel (.xlsx). sheets: [{name, w: [ширины столбцов], money: [номера столбцов с суммами], rows: [[заголовки], [ячейки]…]}].
   Текст пишется как есть (inlineStr), поэтому ячейка вида «=1+1» остаётся текстом и формулой не становится. */
const xmlEsc = s => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = i => { let s = ''; for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + (i - 1) % 26) + s; return s; };
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
function sheetXml(sh) {
  let x = XML_HEAD + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols>'
    + sh.w.map((w, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>').join('') + '</cols><sheetData>';
  sh.rows.forEach((r, ri) => {
    x += '<row r="' + (ri + 1) + '">';
    r.forEach((v, ci) => {
      if (v === null || v === undefined || v === '') return;
      const ref = colName(ci) + (ri + 1);
      if (ri > 0 && typeof v === 'number' && Number.isFinite(v)) x += '<c r="' + ref + '" s="' + ((sh.money || []).includes(ci) ? 2 : 0) + '"><v>' + v + '</v></c>';
      else x += '<c r="' + ref + '"' + (ri === 0 ? ' s="1"' : '') + ' t="inlineStr"><is><t xml:space="preserve">' + xmlEsc(v) + '</t></is></c>';
    });
    x += '</row>';
  });
  x += '</sheetData>';
  if (sh.rows.length > 1 && !sh.plain) x += '<autoFilter ref="A1:' + colName(sh.w.length - 1) + sh.rows.length + '"/>';
  return x + '</worksheet>';
}
function xlsxBuild(sheets) {
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main', RN = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const files = [];
  const add = (name, text) => files.push({ name, data: enc.encode(text) });
  add('[Content_Types].xml', XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + sheets.map((s, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('')
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>');
  add('_rels/.rels', XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + RN + '/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  add('xl/workbook.xml', XML_HEAD + '<workbook xmlns="' + NS + '" xmlns:r="' + RN + '"><sheets>'
    + sheets.map((s, i) => '<sheet name="' + xmlEsc(s.name.replace(/[\[\]:*?\/\\]/g, ' ').slice(0, 31)) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets></workbook>');
  add('xl/_rels/workbook.xml.rels', XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + sheets.map((s, i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + RN + '/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('')
    + '<Relationship Id="rId' + (sheets.length + 1) + '" Type="' + RN + '/styles" Target="styles.xml"/></Relationships>');
  add('xl/styles.xml', XML_HEAD + '<styleSheet xmlns="' + NS + '"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
    + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFD9F0EC"/><bgColor indexed="64"/></patternFill></fill></fills>'
    + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>');
  sheets.forEach((s, i) => add('xl/worksheets/sheet' + (i + 1) + '.xml', sheetXml(s)));
  return zipStore(files);
}

/* Время создания заказа хранится по Гринвичу; в выгрузках показываем по часам склада. */
const shopTime = iso => { const t = Date.parse(iso); return isNaN(t) ? '' : new Date(t + SHOP_TZ * 3600000).toISOString().slice(0, 16).replace('T', ' '); };
const WD_RU = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
/* «2026-10-30T14:00» → «30.10.2026 (пт) 14:00» (по-узбекски «(jum)»); язык берётся из setLang */
function whenDay(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})/);
  if (!m) return String(s || '');
  return m[3] + '.' + m[2] + '.' + m[1] + ' (' + L(WD_RU, UZ_WD)[new Date(+m[1], +m[2] - 1, +m[3]).getDay()] + ') ' + m[4];
}

/* Выгрузки в Excel идут на языке интерфейса продавца (lang: 'uz' или 'ru'; без lang — русский): названия листов, заголовки,
   статусы, способы оплаты, названия товаров. Имена, адреса и комментарии клиентов остаются как их ввели. */
const XL_LANG = lang => lang === 'uz' ? 'uz' : 'ru';
const PAY_X = { cash: ['Наличные', 'Naqd'], card: ['Карта', 'Karta'], bank: ['Перечисление', 'Oʻtkazma'], credit: ['В долг', 'Qarzga'] };
const payX = k => PAY_X[k] ? L(PAY_X[k][0], PAY_X[k][1]) : '';
/* «Оплачено» и «Остаток долга» для Excel: только у заказов в долг с известным остатком (owe из журнала «Долгов»), иначе пусто */
const owePair = o => o.pay && o.pay.m === 'credit' && Number.isFinite(o.owe) ? [Math.max(0, (Number(o.total) || 0) - o.owe), Math.max(0, o.owe)] : ['', ''];
function ordersSheets(orders, lang) {
  setLang(XL_LANG(lang));
  const list = orders.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const rows = [[L('№ заказа', 'Buyurtma №'), L('Создан', 'Yaratilgan'), L('Статус', 'Holat'), L('Получение', 'Olish usuli'), L('Когда', 'Qachon'), L('Покупатель', 'Xaridor'), L('Телефон', 'Telefon'),
    L('Организация', 'Tashkilot'), 'Telegram', L('Адрес доставки', 'Yetkazib berish manzili'), L('Комментарий', 'Izoh'), L('Товары, сум', 'Mahsulotlar, soʻm'), L('Скидка, сум', 'Chegirma, soʻm'),
    L('Доставка, сум', 'Yetkazib berish, soʻm'), L('Итого, сум', 'Jami, soʻm'), L('Позиций', 'Pozitsiyalar'), L('Оплата', 'Toʻlov'), L('Доставщик', 'Yetkazuvchi'),
    L('Оплачено, сум', 'Toʻlangan, soʻm'), L('Остаток долга, сум', 'Qarz qoldigʻi, soʻm'), L('Фото при доставке', 'Yetkazilgandagi rasm')]];
  const items = [[L('№ заказа', 'Buyurtma №'), L('Статус', 'Holat'), L('Когда', 'Qachon'), L('Покупатель', 'Xaridor'), L('Товар', 'Mahsulot'), L('Вес / объём', 'Ogʻirlik / hajm'),
    L('Количество', 'Soni'), L('В упаковках', 'Qadoqlarda'), L('Цена, сум', 'Narx, soʻm'), L('Сумма, сум', 'Summa, soʻm')]];
  list.forEach(o => {
    const fee = Number(o.fee) || 0, total = Number(o.total) || 0, disc = Number(o.disc) || 0, so = stOf(o.status, o.mode, o), st = L(so.name, so.uz), when = String(o.pickupAt || '').replace('T', ' ');
    rows.push([o.id, shopTime(o.createdAt), st, noWhen(o) ? recvName(o) : o.mode === 'delivery' ? L('Доставка', 'Yetkazib berish') : L('Самовывоз', 'Olib ketish'), when, o.name || '', o.phone || '', o.org || '',
      o.tg && o.tg.username ? '@' + o.tg.username : '', o.mode === 'delivery' ? (o.address || '') : '', o.comment || '', total - fee + disc, disc, fee, total, (o.items || []).length, payPlain(o.pay), o.crn || ''].concat(owePair(o), [o.dph ? L('есть, ', 'bor, ') + shopTime(o.dph.at) : '']));
    (o.items || []).forEach(it => items.push([o.id, st, when, o.name || '', nm(it) || '', weightLabel(it), Number(it.qty) || 0, packText(it, it.qty), Number(it.price) || 0, lineSum(it.price, it.qty)]));
  });
  return [
    { name: L('Заказы', 'Buyurtmalar'), w: [11, 17, 16, 12, 17, 22, 17, 22, 16, 34, 30, 14, 12, 14, 14, 9, 30, 18, 14, 16, 20], money: [11, 12, 13, 14, 18, 19], rows },
    { name: L('Товары в заказах', 'Buyurtmadagi mahsulotlar'), w: [11, 16, 17, 22, 32, 13, 12, 20, 14, 14], money: [8, 9], rows: items }
  ];
}
function clientsSheets(clients, lang, types) {
  setLang(XL_LANG(lang));
  const list = clients.slice().sort((a, b) => String(b.last || b.since).localeCompare(String(a.last || a.since)));
  const rows = [[L('Имя', 'Ism'), L('Телефон', 'Telefon'), L('Организация', 'Tashkilot'), L('Тип', 'Turi'), L('Группа', 'Guruh'), L('Адреса доставки', 'Yetkazib berish manzillari'), L('Заметка', 'Eslatma'), L('Заказов', 'Buyurtmalar'),
    L('Завершено', 'Yakunlangan'), L('Сумма завершённых, сум', 'Yakunlanganlar summasi, soʻm'), L('Покупатель с', 'Xaridor boʻlgan sana'), L('Последний заказ', 'Oxirgi buyurtma'), 'Telegram', L('Язык', 'Til'), L('Заблокирован', 'Bloklangan')]];
  list.forEach(c => rows.push([c.name || '', c.phone || '', c.org || '', baseTypeName((types || {})[c.uid]), c.grp || '', (c.addrs || []).join(' | '), c.note || '', Number(c.n) || 0, Number(c.ds) || 0, Number(c.sum) || 0,
    shopTime(c.since), shopTime(c.last), c.tg && c.tg.username ? '@' + c.tg.username : '', c.lang === 'uz' ? L('узбекский', 'oʻzbekcha') : c.lang === 'ru' ? L('русский', 'ruscha') : '', c.blocked ? L('да', 'ha') : '']));
  return [{ name: L('Покупатели', 'Xaridorlar'), w: [22, 17, 22, 14, 14, 40, 34, 9, 10, 18, 17, 17, 16, 11, 13], money: [9], rows }];
}

/* Долги в Excel. list — строки debtRow, logs — их журналы (в том же порядке). Лист «Долги» по магазинам, лист «История» по всем записям журнала. */
const CF_X = { ok: ['подтвердил', 'tasdiqladi'], wait: ['ждём ответа', 'javob kutilmoqda'], no: ['ответил «Не так»', '«Notoʻgʻri» deb javob berdi'], na: ['не получил сообщение', 'xabarni olmadi'] };
function debtsSheets(list, logs, lang) {
  setLang(XL_LANG(lang));
  const head = [[L('Покупатель', 'Xaridor'), L('Организация', 'Tashkilot'), L('Телефон', 'Telefon'), L('Адрес', 'Manzil'), L('Долг, сум', 'Qarz, soʻm'), L('Ближайший срок', 'Eng yaqin muddat'), L('Просрочено, сум', 'Muddati oʻtgan, soʻm'),
    L('Дней просрочки', 'Kechikish kunlari'), L('Спорных записей', 'Bahsli yozuvlar'), L('Ждут ответа покупателя', 'Xaridor javobini kutayotgan'), L('Последняя оплата', 'Oxirgi toʻlov'), L('Статус', 'Holat')]];
  const hist = [[L('Покупатель', 'Xaridor'), L('Телефон', 'Telefon'), L('Дата', 'Sana'), L('Запись', 'Yozuv'), L('№ записи', 'Yozuv №'), L('№ заказа', 'Buyurtma №'), L('Сумма, сум', 'Summa, soʻm'), L('Способ', 'Usul'),
    L('Срок оплаты', 'Toʻlov muddati'), L('Ответ покупателя', 'Xaridor javobi'), L('Записал', 'Kim yozgan'), L('Комментарий', 'Izoh'), L('Отменена', 'Bekor qilingan')]];
  list.forEach((x, i) => {
    const lg = logs[i] || { rows: [] }, rows = Array.isArray(lg.rows) ? lg.rows : [];
    const voided = new Set(rows.filter(r => r.k === 'rv').map(r => r.of));
    const nm = x.name || ('ID ' + x.uid);
    const pays = rows.filter(r => r.k === 'pay' && !voided.has(r.n));
    const last = pays.length ? pays[pays.length - 1].t : '';
    const st = x.bal < 0 ? L('Аванс (покупатель переплатил)', 'Avans (xaridor ortiqcha toʻlagan)') : x.days > 0 ? L('Просрочен', 'Muddati oʻtgan') : x.bal > 0 ? L('Должен в срок', 'Muddatida qarzdor') : L('Долга нет, есть записи без ответа', 'Qarz yoʻq, javobsiz yozuvlar bor');
    head.push([nm, x.org || '', x.phone || '', x.addr || '', x.bal, dmy(x.due), x.over || 0, x.days || 0, x.fl || 0, x.wt || 0, last ? shopTime(last).slice(0, 10) : '', st + (x.fl > 0 ? L(' · спорные записи', ' · bahsli yozuvlar') : '')]);
    if (lg.base) hist.push([nm, x.phone || '', '', L('Ранние записи свёрнуты', 'Dastlabki yozuvlar jamlangan'), '', '', lg.base.d, '', dmy(lg.base.due), '', '', L('Остаток по старым записям, подробностей нет', 'Eski yozuvlar boʻyicha qoldiq, tafsilotlar yoʻq'), '']);
    rows.forEach(r => {
      const kind = r.k === 'ch' ? L('Выдача в долг', 'Qarzga berildi') : r.k === 'pay' ? L('Оплата', 'Toʻlov') : r.k === 'rv' ? L('Отмена записи №' + r.of, 'Yozuv №' + r.of + ' bekor qilindi')
        : r.k === 'rs' ? L('Спор по записи №' + r.of + ' закрыт', 'Yozuv №' + r.of + ' boʻyicha bahs yopildi')
        : r.k === 'ac' ? L('Акт сверки ' + (r.f ? dmy(r.f) : 'с начала') + ' – ' + dmy(r.e), 'Solishtirma dalolatnoma ' + (r.f ? dmy(r.f) : 'boshidan') + ' – ' + dmy(r.e)) : '';
      if (!kind) return;
      hist.push([nm, x.phone || '', shopTime(r.t), kind, r.n, r.ref || '', r.k === 'rs' ? '' : r.k === 'ac' ? Number(r.cb) || 0 : Number(r.a) || 0, r.k === 'pay' ? payX(r.m) : '', r.k === 'ch' ? dmy(r.due) : '',
        isCf(r) && CF_X[r.cf] ? L(CF_X[r.cf][0], CF_X[r.cf][1]) : '', r.bn || '', r.k === 'pay' ? (r.note || '') : (r.why || ''), voided.has(r.n) ? L('да', 'ha') : '']);
    });
  });
  return [
    { name: L('Долги', 'Qarzlar'), w: [26, 22, 17, 34, 15, 15, 16, 13, 13, 16, 16, 34], money: [4, 6], rows: head },
    { name: L('История', 'Tarix'), w: [26, 17, 17, 28, 10, 12, 15, 15, 13, 22, 20, 36, 11], money: [6], rows: hist }
  ];
}

/* Сборочный лист: сверху общий список «что достать со склада» по выбранным заказам, дальше каждый заказ на отдельной странице.
   Бумага всегда белая: это рабочий документ продавца, его печатают или открывают на телефоне. Язык — языка интерфейса (lang), без него русский. */
/* Три документа из «Заказов» (doc): 'pick' — только общий список «что достать со склада», 'inv' — накладные (на каждый заказ страница),
   'reg' — реестр (одна таблица). Без doc — прежний сборочный лист: общий список и страница на каждый заказ (кнопка в карточке заказа). */
const DOC_KIND = ['pick', 'reg', 'inv'];
const docTitle = doc => doc === 'reg' ? L('Реестр заказов', 'Buyurtmalar reyestri') : doc === 'inv' ? L('Накладные', 'Yuk xatlari') : L('Сборочный лист', 'Yigʻish roʻyxati');
/* остаток долга заказа (owe кладёт oweOf перед выгрузкой): сколько отдано после продажи и сколько осталось; пусто, если остаток неизвестен или не менялся */
const oweTxt = o => {
  if (!(o.pay && o.pay.m === 'credit') || !Number.isFinite(o.owe)) return '';
  const rest = Math.max(0, (Number(o.total) || 0) - (Number(o.pay.paid) || 0));
  if (!(rest > 0) || o.owe >= rest) return '';
  return o.owe <= 0 ? L('долг погашен', 'qarz toʻlangan') : L('отдано ', 'berildi ') + num(rest - o.owe) + L(', осталось ', ', qoldi ') + num(o.owe);
};
const docPayTxt = o => o.pay && PAY_X[o.pay.m] ? L(PAY_X[o.pay.m][0], PAY_X[o.pay.m][1]) + (o.pay.m === 'credit' && o.pay.paid ? ' (' + L('оплачено ', 'toʻlangan ') + num(o.pay.paid) + ')' : '') + (oweTxt(o) ? ' · ' + oweTxt(o) : '') : o.dop ? L('Оплачен', 'Toʻlangan') : L('При получении', 'Olganda');
function docHtml(doc, orders, shop, prod, cut, lang) {
  return doc === 'reg' ? regHtml(orders, shop, cut, lang) : pickHtml(orders, shop, prod, cut, lang, doc);
}
/* Реестр: одна таблица по заказам (для развоза и сверки) и итог: сумма, в долг, получить при доставке */
function regHtml(orders, shop, cut, lang) {
  setLang(XL_LANG(lang));
  const list = orders.slice().sort((a, b) => String(a.pickupAt).localeCompare(String(b.pickupAt)) || String(a.createdAt).localeCompare(String(b.createdAt)));
  const now = shopNow(), stamp = pad(now.getDate()) + '.' + pad(now.getMonth() + 1) + '.' + now.getFullYear() + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
  const shopName = (shop && shop.name) || DEFAULT.shop.name;
  const crs = [...new Set(list.map(o => o.crn).filter(Boolean))], one = crs.length === 1 && list.every(o => o.crn);   // один доставщик на все заказы — сверху, иначе у каждой строки
  let sum = 0, cred = 0, open = 0;
  let h = '<!doctype html><html lang="' + L('ru', 'uz') + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + docTitle('reg') + ' — ' + esc(shopName) + '</title><style>'
    + '@page{size:A4;margin:12mm}*{box-sizing:border-box}body{margin:0;padding:14px;font:14px/1.4 Arial,"Helvetica Neue",sans-serif;color:#111;background:#fff}'
    + 'h1{font-size:20px;margin:0 0 2px}.sub{color:#555;font-size:13px;margin-bottom:10px}.who{font-weight:700;margin:0 0 10px}'
    + 'table{width:100%;border-collapse:collapse}th,td{border-bottom:1px solid #bbb;padding:7px 5px;text-align:left;vertical-align:top}th{font-size:11px;color:#555;font-weight:600;text-transform:uppercase}'
    + 'td.n{width:24px;font-weight:700}td.s,th.s{text-align:right;white-space:nowrap;font-weight:700}td.c{width:26px}small{display:block;color:#555;font-size:12px}.id{font-family:"Courier New",monospace;font-weight:700}'
    + '.tot{margin-top:12px;font-size:15px}.tot div{margin:3px 0}.sign{margin-top:22px;color:#444;font-size:13px}'
    + '.cut{margin:0 0 14px;padding:8px 10px;border:1.5px solid #b3261e;border-radius:6px;color:#b3261e;font-weight:600}input[type=checkbox]{width:20px;height:20px;margin:0}'
    + '@media print{body{padding:0}input[type=checkbox]{appearance:none;-webkit-appearance:none;border:1.5px solid #111;border-radius:3px}}'
    + '</style></head><body><h1>' + docTitle('reg') + '</h1><div class="sub">' + esc(shopName) + L(' · сформирован ', ' · tuzilgan ') + stamp + L(' · заказов: ', ' · buyurtmalar: ') + list.length + '</div>';
  if (one) h += '<div class="who">' + L('Доставщик: ', 'Yetkazuvchi: ') + esc(crs.join(', ')) + '</div>';
  if (cut > 0) h += '<div class="cut">' + L('В реестр вошли первые ' + list.length + ' заказов, ещё ' + cut + ' не поместились. Сузьте фильтр.', 'Reyestrga dastlabki ' + list.length + ' ta buyurtma kirdi, yana ' + cut + ' tasi sigʻmadi. Filtrni toraytiring.') + '</div>';
  h += '<table><thead><tr><th>№</th><th>' + L('Заказ и покупатель', 'Buyurtma va xaridor') + '</th><th>' + L('Адрес', 'Manzil') + '</th><th>' + L('Оплата', 'Toʻlov') + '</th><th class="s">' + L('Сумма', 'Summa') + '</th><th class="c">✓</th></tr></thead><tbody>';
  list.forEach((o, i) => {
    const t = Number(o.total) || 0, paid = !!(o.dop || (o.pay && o.pay.m && o.pay.m !== 'credit')), cr = o.pay && o.pay.m === 'credit';
    sum += t; if (cr) cred += Number.isFinite(o.owe) ? Math.max(0, o.owe) : Math.max(0, t - (Number(o.pay.paid) || 0)); else if (!paid) open += t;
    h += '<tr><td class="n">' + (i + 1) + '</td><td><span class="id">' + esc(o.id) + '</span><small>' + esc(o.name || '') + (o.org ? ' · ' + esc(o.org) : '') + '</small><small>' + esc(o.phone || '') + '</small></td>'
      + '<td>' + esc(o.mode === 'delivery' ? (o.address || '') : L('Самовывоз', 'Olib ketish')) + (!one ? '<small>' + (o.crn ? esc(o.crn) : L('без доставщика', 'yetkazuvchisiz')) + '</small>' : '') + '</td><td>' + esc(docPayTxt(o)) + '</td><td class="s">' + num(t) + '</td><td class="c"><input type="checkbox"></td></tr>';
  });
  h += '</tbody></table><div class="tot"><div><b>' + L('Заказов: ' + list.length + ' · на сумму ' + money(sum), 'Buyurtmalar: ' + list.length + ' · summasi ' + money(sum)) + '</b></div>'
    + '<div>' + L('Получить при доставке: ', 'Yetkazishda olish: ') + money(open) + '</div><div>' + L('В долг: ', 'Qarzga: ') + money(cred) + '</div></div>'
    + '<div class="sign">' + L('Выдал: ____________ &nbsp; Принял: ____________', 'Berdi: ____________ &nbsp; Qabul qildi: ____________') + '</div>';
  return h + '</body></html>';
}
/* Накладная на один заказ: поставщик (название, юр. название, телефон из «Настроек»), покупатель, товары, скидка, доставка, итого, оплата, подписи */
function invPage(o, shop, tr) {
  const fee = Number(o.fee) || 0, disc = Number(o.disc) || 0, d = new Date(Date.parse(o.createdAt || '') + SHOP_TZ * 3600000);
  const date = isNaN(d) ? '' : pad(d.getUTCDate()) + '.' + pad(d.getUTCMonth() + 1) + '.' + d.getUTCFullYear();
  const sup = [(shop && shop.legal) || '', (shop && shop.phone) || ''].filter(Boolean).join(' · ');
  let h = '<section class="ord"><h2>' + L('Накладная № ', 'Yuk xati № ') + '<span class="id">' + esc(o.id) + '</span>' + (date ? ' <small style="display:inline;font-weight:400">' + L('от ', '') + date + '</small>' : '') + '</h2>'
    + '<div class="inv"><div><b>' + L('Поставщик:', 'Yetkazib beruvchi:') + '</b> ' + esc((shop && shop.name) || DEFAULT.shop.name) + (sup ? ' · ' + esc(sup) : '') + '</div>'
    + '<div><b>' + L('Покупатель:', 'Xaridor:') + '</b> ' + esc(o.name || '') + (o.org ? ' · ' + esc(o.org) : '') + (o.phone ? ' · ' + esc(o.phone) : '') + '</div>'
    + (o.mode === 'delivery' && o.address ? '<div><b>' + L('Адрес:', 'Manzil:') + '</b> ' + esc(o.address) + '</div>' : '') + '</div>'
    + '<table><thead>' + tr(['<th>№</th>', '<th>' + L('Товар', 'Mahsulot') + '</th>', '<th class="q">' + L('Кол-во', 'Soni') + '</th>', '<th class="p">' + L('Цена', 'Narx') + '</th>', '<th class="s">' + L('Сумма', 'Summa') + '</th>']) + '</thead><tbody>';
  (o.items || []).forEach((it, i) => {
    const w = weightLabel(it);
    h += tr(['<td>' + (i + 1) + '</td>', '<td>' + esc(nm(it)) + (w ? '<small>' + esc(w) + '</small>' : '') + '</td>', '<td class="q" style="font-size:15px">' + esc(qtyStr(it, Number(it.qty) || 0)) + '</td>', '<td class="p">' + num(it.price) + '</td>', '<td class="s">' + num((Number(it.price) || 0) * (Number(it.qty) || 0)) + '</td>']);
  });
  h += '</tbody><tfoot>' + (disc > 0 ? tr(['<td></td>', '<td colspan="3">' + L('Скидка ', 'Chegirma ') + (Number(o.dpct) || 0) + '%</td>', '<td class="s">−' + num(disc) + '</td>']) : '') + (fee > 0 ? tr(['<td></td>', '<td colspan="3">' + L('Доставка', 'Yetkazib berish') + '</td>', '<td class="s">' + num(fee) + '</td>']) : '')
    + tr(['<td></td>', '<td colspan="3">' + L('Итого', 'Jami') + '</td>', '<td class="s">' + num(o.total) + '</td>']) + '</tfoot></table>'
    + '<div class="pay">' + L('Оплата: ', 'Toʻlov: ') + '<b>' + esc(docPayTxt(o)) + '</b> · ' + esc(money(o.total)) + '</div>'
    + '<div class="sign">' + L('Отпустил: ____________ &nbsp; Получил: ____________', 'Berdi: ____________ &nbsp; Oldi: ____________') + '</div></section>';
  return h;
}
function pickHtml(orders, shop, prod, cut, lang, doc) {
  setLang(XL_LANG(lang));
  const list = orders.slice().sort((a, b) => String(a.pickupAt).localeCompare(String(b.pickupAt)) || String(a.createdAt).localeCompare(String(b.createdAt)));
  const now = shopNow(), stamp = pad(now.getDate()) + '.' + pad(now.getMonth() + 1) + '.' + now.getFullYear() + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
  const shopName = (shop && shop.name) || DEFAULT.shop.name;
  const catIx = new Map(prod.cats.map((c, i) => [c.id, i])), itIx = new Map(prod.items.map((p, i) => [p.id, i]));
  const catOf = new Map(prod.items.map(p => [p.id, p.cat]));
  const catName = new Map(prod.cats.map(c => [c.id, L(c.name, c.uz || c.name)]));
  const tr = (cells) => '<tr>' + cells.join('') + '</tr>';
  let h = '<!doctype html><html lang="' + L('ru', 'uz') + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + docTitle(doc) + ' — ' + esc(shopName) + '</title><style>'
    + '@page{size:A4;margin:12mm}*{box-sizing:border-box}body{margin:0;padding:14px;font:15px/1.4 Arial,"Helvetica Neue",sans-serif;color:#111;background:#fff}'
    + 'h1{font-size:20px;margin:0 0 2px}h2{font-size:17px;margin:0 0 6px}h3{font-size:13px;margin:14px 0 2px;color:#444;text-transform:uppercase;letter-spacing:.04em}.sub{color:#555;font-size:13px;margin-bottom:14px}'
    + 'section{margin:0 0 24px}.ord{border-top:3px solid #111;padding-top:10px}.ord+.ord,.sum+.ord{break-before:page;page-break-before:always}'
    + 'table{width:100%;border-collapse:collapse}th,td{border-bottom:1px solid #bbb;padding:7px 6px;text-align:left;vertical-align:top}th{font-size:12px;color:#555;font-weight:600}'
    + 'td.c,th.c{width:34px;padding-right:0}input[type=checkbox]{width:22px;height:22px;margin:0}td.q,th.q,td.p,th.p,td.s,th.s{text-align:right;white-space:nowrap}td.q{font-size:20px;font-weight:700}'
    + 'small{display:block;color:#555;font-size:12px}tr:has(input:checked) td{color:#888;text-decoration:line-through}tfoot td{border-bottom:0;font-weight:700}'
    + '.id{font-family:"Courier New",monospace;font-size:20px;font-weight:700}.tag{display:inline-block;border:1.5px solid #111;border-radius:6px;padding:0 7px;font-size:13px;font-weight:700;margin-left:6px}'
    + '.row{margin:2px 0}.cm{margin:6px 0;padding:6px 8px;border:1.5px dashed #111;border-radius:6px;font-weight:600}.pay{margin:10px 0 0;font-size:17px}.sign{margin-top:16px;color:#444;font-size:13px}'
    + '.cut{margin:0 0 14px;padding:8px 10px;border:1.5px solid #b3261e;border-radius:6px;color:#b3261e;font-weight:600}'
    + '@media print{body{padding:0}input[type=checkbox]{appearance:none;-webkit-appearance:none;border:1.5px solid #111;border-radius:3px}}'
    + '.inv{font-size:14px;margin:0 0 10px}.inv b{display:inline-block;min-width:96px;color:#555;font-weight:600}'
    + '</style></head><body><h1>' + docTitle(doc) + '</h1><div class="sub">' + esc(shopName) + L(' · сформирован ', ' · tuzilgan ') + stamp + L(' · заказов: ', ' · buyurtmalar: ') + list.length + '</div>';
  if (cut > 0) h += '<div class="cut">' + L('В лист вошли первые ' + list.length + ' заказов, ещё ' + cut + ' не поместились. Откройте лист ещё раз с фильтром по дате.',
    'Roʻyxatga dastlabki ' + list.length + ' ta buyurtma kirdi, yana ' + cut + ' tasi sigʻmadi. Roʻyxatni sana filtri bilan qayta oching.') + '</div>';
  if (doc !== 'inv' && (list.length > 1 || doc === 'pick')) {
    const agg = new Map();
    list.forEach(o => (o.items || []).forEach(it => {
      let a = agg.get(it.id);
      if (!a) { a = { id: it.id, name: nm(it), w: weightLabel(it), qty: 0, n: 0, pk: prod.items.find(x => x.id === it.id) || it }; agg.set(it.id, a); }
      a.qty = r2(a.qty + (Number(it.qty) || 0)); a.n += 1;
    }));
    const rows = [...agg.values()].sort((a, b) => {
      const ca = catIx.has(catOf.get(a.id)) ? catIx.get(catOf.get(a.id)) : 1e6, cb = catIx.has(catOf.get(b.id)) ? catIx.get(catOf.get(b.id)) : 1e6;
      if (ca !== cb) return ca - cb;
      const ia = itIx.has(a.id) ? itIx.get(a.id) : 1e6, ib = itIx.has(b.id) ? itIx.get(b.id) : 1e6;
      return ia !== ib ? ia - ib : String(a.name).localeCompare(String(b.name), 'ru');
    });
    h += '<section class="sum"><h2>' + L('Всего собрать со склада', 'Ombordan jami yigʻish') + '</h2><table><thead>' + tr(['<th class="c"></th>', '<th>' + L('Товар', 'Mahsulot') + '</th>', '<th class="q">' + L('Всего', 'Jami') + '</th>', '<th class="p">' + L('В заказах', 'Buyurtmalarda') + '</th>']) + '</thead><tbody>';
    let lastCat;
    rows.forEach(a => {
      const cid = catOf.get(a.id), cn = catName.get(cid) || L('Другое', 'Boshqa');
      if (cn !== lastCat) { h += '<tr><td colspan="4" style="padding:10px 6px 2px;border-bottom:0"><h3 style="margin:0">' + esc(cn) + '</h3></td></tr>'; lastCat = cn; }
      h += tr(['<td class="c"><input type="checkbox"></td>', '<td>' + esc(a.name) + (a.w ? '<small>' + esc(a.w) + '</small>' : '') + '</td>', '<td class="q">' + esc(qtyStr(a.pk, a.qty)) + (packText(a.pk, a.qty) ? '<small>' + esc(packText(a.pk, a.qty)) + '</small>' : '') + '</td>', '<td class="p">' + a.n + '</td>']);
    });
    h += '</tbody></table></section>';
  }
  if (doc === 'pick') return h + '<div class="sign">' + L('Собрал: ____________ &nbsp; Проверил: ____________', 'Yigʻdi: ____________ &nbsp; Tekshirdi: ____________') + '</div></body></html>';
  if (doc === 'inv') {
    list.forEach(o => { h += invPage(o, shop, tr); });
    return h + '</body></html>';
  }
  list.forEach(o => {
    const del = o.mode === 'delivery', fee = Number(o.fee) || 0, disc = Number(o.disc) || 0;
    h += '<section class="ord"><h2><span class="id">' + esc(o.id) + '</span><span class="tag">' + (noWhen(o) ? recvName(o) : del ? L('Доставка', 'Yetkazib berish') : L('Самовывоз', 'Olib ketish')) + '</span><span class="tag">' + esc(L(stOf(o.status, o.mode, o).name, stOf(o.status, o.mode, o).uz)) + '</span></h2>'
      + (noWhen(o) ? '<div class="row"><b>' + L('Получение', 'Olish usuli') + ':</b> ' + esc(recvName(o)) + '</div>'
        : '<div class="row"><b>' + (del ? L('Доставить', 'Yetkazish') : L('Выдать', 'Topshirish')) + ':</b> ' + esc(whenDay(o.pickupAt)) + '</div>')
      + '<div class="row"><b>' + esc(o.name || '') + '</b>' + (o.org ? ' · ' + esc(o.org) : '') + ' · ' + esc(o.phone || '') + '</div>'
      + (del && o.address ? '<div class="row"><b>' + L('Адрес', 'Manzil') + ':</b> ' + esc(o.address) + '</div>' : '')
      + (o.comment ? '<div class="cm">' + esc(o.comment) + '</div>' : '')
      + '<table><thead>' + tr(['<th class="c"></th>', '<th>' + L('Товар', 'Mahsulot') + '</th>', '<th class="q">' + L('Кол-во', 'Soni') + '</th>', '<th class="p">' + L('Цена', 'Narx') + '</th>', '<th class="s">' + L('Сумма', 'Summa') + '</th>']) + '</thead><tbody>';
    (o.items || []).forEach(it => {
      const w = weightLabel(it);
      h += tr(['<td class="c"><input type="checkbox"></td>', '<td>' + esc(nm(it)) + (w ? '<small>' + esc(w) + '</small>' : '') + '</td>', '<td class="q">' + esc(qtyStr(it, Number(it.qty) || 0)) + (packText(it, it.qty) ? '<small>' + esc(packText(it, it.qty)) + '</small>' : '') + '</td>', '<td class="p">' + num(it.price) + '</td>', '<td class="s">' + num((Number(it.price) || 0) * (Number(it.qty) || 0)) + '</td>']);
    });
    h += '</tbody><tfoot>' + (disc > 0 ? tr(['<td></td>', '<td colspan="3">' + L('Скидка ', 'Chegirma ') + (Number(o.dpct) || 0) + '%</td>', '<td class="s">−' + num(disc) + '</td>']) : '') + (fee > 0 ? tr(['<td></td>', '<td colspan="3">' + L('Доставка', 'Yetkazib berish') + '</td>', '<td class="s">' + num(fee) + '</td>']) : '')
      + tr(['<td></td>', '<td colspan="3">' + L('Итого', 'Jami') + '</td>', '<td class="s">' + num(o.total) + '</td>']) + '</tfoot></table>'
      + '<div class="pay">' + L('К оплате при получении: ', 'Olganda toʻlanadi: ') + '<b>' + esc(money(o.total)) + '</b></div><div class="sign">' + L('Собрал: ____________ &nbsp; Проверил: ____________', 'Yigʻdi: ____________ &nbsp; Tekshirdi: ____________') + '</div></section>';
  });
  return h + '</body></html>';
}

/* ---------- прайс из Excel ---------- */
const XL_MAX_FILE = 1000000;   // размер файла с прайсом
const XL_MAX_XML = 8000000;    // сколько байт XML разрешаем распаковать (защита от «архива-бомбы»)
const XL_MAX_ROWS = 1500;      // строк с товарами в файле
class XlErr extends Error { constructor(why) { super(why); this.why = why; } }

async function inflateRaw(u8, limit) {
  const ds = new DecompressionStream('deflate-raw');
  const w = ds.writable.getWriter();
  w.write(u8).then(() => w.close()).catch(() => {});
  const rd = ds.readable.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    n += value.length;
    if (n > limit) { rd.cancel().catch(() => {}); throw new XlErr('too_big'); }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let p = 0;
  chunks.forEach(c => { out.set(c, p); p += c.length; });
  return out;
}
function zipIndex(u) {
  if (u.length < 22) return null;
  const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
  let e = -1;
  for (let i = u.length - 22; i >= Math.max(0, u.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) return null;
  const n = dv.getUint16(e + 10, true);
  let p = dv.getUint32(e + 16, true);
  const out = new Map();
  for (let i = 0; i < n; i++) {
    if (p + 46 > u.length || dv.getUint32(p, true) !== 0x02014b50) return null;
    const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
    out.set(new TextDecoder().decode(u.subarray(p + 46, p + 46 + nl)), { method: dv.getUint16(p + 10, true), csize: dv.getUint32(p + 20, true), usize: dv.getUint32(p + 24, true), off: dv.getUint32(p + 42, true) });
    p += 46 + nl + xl + cl;
  }
  return out;
}
async function zipRead(u, ent, limit) {
  if (!ent || ent.usize > limit) throw new XlErr('too_big');
  const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
  if (ent.off + 30 > u.length || dv.getUint32(ent.off, true) !== 0x04034b50) throw new XlErr('not_xlsx');
  const start = ent.off + 30 + dv.getUint16(ent.off + 26, true) + dv.getUint16(ent.off + 28, true);
  const data = u.subarray(start, start + ent.csize);
  if (ent.method === 0) return data;
  if (ent.method !== 8) throw new XlErr('not_xlsx');
  return inflateRaw(data, limit);
}
function xmlUnesc(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (m, g) => {
    if (g === 'lt') return '<'; if (g === 'gt') return '>'; if (g === 'amp') return '&'; if (g === 'quot') return '"'; if (g === 'apos') return "'";
    try { return String.fromCodePoint(g[1] === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10)); } catch (e) { return ''; }
  });
}
const xmlTexts = body => [...body.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)].map(x => xmlUnesc(x[1] || '')).join('');
const colIndex = letters => { let n = 0; for (const ch of letters) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };

/* Первый лист книги (или лист «Каталог») → массив строк, в ячейках числа и текст. */
async function xlReadSheet(u) {
  const dec = x => new TextDecoder().decode(x);
  const idx = zipIndex(u);
  if (!idx || !idx.has('xl/workbook.xml')) throw new XlErr('not_xlsx');
  const wb = dec(await zipRead(u, idx.get('xl/workbook.xml'), XL_MAX_XML));
  const sheets = [...wb.matchAll(/<sheet\b([^>]*?)\/?>/g)].map(m => ({ name: xmlUnesc((/\bname="([^"]*)"/.exec(m[1]) || [])[1] || ''), rid: (/\br:id="([^"]*)"/.exec(m[1]) || [])[1] || '' }));
  if (!sheets.length) throw new XlErr('not_xlsx');
  const pick = sheets.find(s => s.name.trim().toLowerCase() === 'каталог') || sheets[0];
  let target = 'worksheets/sheet1.xml';
  if (idx.has('xl/_rels/workbook.xml.rels')) {
    const rels = dec(await zipRead(u, idx.get('xl/_rels/workbook.xml.rels'), XL_MAX_XML));
    for (const m of rels.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
      if ((/\bId="([^"]*)"/.exec(m[1]) || [])[1] === pick.rid) { target = (/\bTarget="([^"]*)"/.exec(m[1]) || [])[1] || target; break; }
    }
  }
  const sheetPath = target.startsWith('/') ? target.slice(1) : 'xl/' + target;
  if (!idx.has(sheetPath)) throw new XlErr('not_xlsx');
  const shared = [];
  if (idx.has('xl/sharedStrings.xml')) {
    const ss = dec(await zipRead(u, idx.get('xl/sharedStrings.xml'), XL_MAX_XML));
    for (const m of ss.matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)) shared.push(xmlTexts((m[1] || '').replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')));
  }
  const xml = dec(await zipRead(u, idx.get(sheetPath), XL_MAX_XML));
  const rows = [];
  for (const m of xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const ref = /\br="([A-Z]{1,3})(\d+)"/.exec(m[1]);
    if (!ref) continue;
    const ri = Number(ref[2]) - 1, ci = colIndex(ref[1]);
    if (ri < 0 || ri > XL_MAX_ROWS + 20 || ci > 40) continue;
    const t = (/\bt="([^"]*)"/.exec(m[1]) || [])[1] || 'n', body = m[2] || '';
    let v = '';
    if (t === 'inlineStr') v = xmlTexts(body);
    else {
      const vm = /<v>([\s\S]*?)<\/v>/.exec(body);
      if (vm) {
        const raw = xmlUnesc(vm[1]);
        if (t === 's') v = shared[Number(raw)] === undefined ? '' : shared[Number(raw)];
        else if (t === 'e') v = '';
        else if (t === 'b') v = raw === '1' ? 'да' : 'нет';
        else if (t === 'str') v = raw;
        else v = Number.isFinite(Number(raw)) && raw.trim() !== '' ? Number(raw) : raw;
      }
    }
    (rows[ri] || (rows[ri] = []))[ci] = v;
  }
  return Array.from(rows, r => Array.from(r || [], c => c === undefined ? '' : c));
}

/* Названия колонок прайса: сравниваем без регистра, пробелов и знаков. */
const nk = s => String(s == null ? '' : s).toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]/g, '');
const XL_COLS = {
  id: ['Код', 'ID', 'Артикул', 'Kod'],
  cat: ['Категория', 'Kategoriya'],
  name: ['Название', 'Наименование', 'Товар', 'Название товара', 'Nomi (rus.)', 'Ruscha nomi', 'Mahsulot', 'Mahsulot nomi'],
  uz: ['Название (узб.)', 'Название по-узбекски', 'Nomi', 'Nomi (uzb.)', 'Nomi (uz)', 'Oʻzbekcha nomi'],
  desc: ['Описание', 'Tavsif (rus.)', 'Ruscha tavsif'],
  descUz: ['Описание (узб.)', 'Описание по-узбекски', 'Tavsif', 'Tavsif (uzb.)', 'Tavsif (uz)', 'Oʻzbekcha tavsif'],
  amount: ['Вес / объём', 'Вес', 'Объём', 'Фасовка', 'Ogʻirlik / hajm', 'Ogʻirlik', 'Hajm'],
  unit: ['Единица', 'Ед.', 'Ед. изм.', 'Единица измерения', 'Birlik', 'Oʻlchov birligi'],
  price: ['Цена', 'Цена, сум', 'Цена за единицу', 'Цена за единицу, сум', 'Narx', 'Narx, soʻm', 'Birlik narxi', 'Birlik narxi, soʻm'],
  on: ['В наличии', 'Наличие', 'Mavjud', 'Mavjudligi'],
  tag: ['Метка', 'Belgi'],
  old: ['Старая цена', 'Старая цена, сум', 'Eski narx', 'Eski narx, soʻm']
};
const XL_KEY = (() => { const m = new Map(); Object.keys(XL_COLS).forEach(k => XL_COLS[k].forEach(a => m.set(nk(a), k))); return m; })();
const XL_UNITS = { 'г': 'g', 'гр': 'g', 'g': 'g', 'кг': 'kg', 'kg': 'kg', 'шт': 'pc', 'dona': 'pc', 'pc': 'pc', 'мл': 'ml', 'ml': 'ml', 'л': 'l', 'l': 'l', 'gr': 'g', 'litr': 'l', 'ta': 'pc' };
const XL_YES = ['да', 'yes', '1', 'true', '+', 'есть', 'ha', 'в наличии', 'mavjud', 'bor'], XL_NO = ['нет', 'no', '0', 'false', '-', 'yoq', 'yoʻq', "yo'q", 'yo‘q', 'yo’q', 'yoʼq', 'нет в наличии', 'mavjud emas', 'yoq emas'];
const XL_TAGS = { 'акция': 'sale', 'aksiya': 'sale', 'sale': 'sale', 'новинка': 'new', 'yangilik': 'new', 'new': 'new' };
const xlNum = v => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).replace(/[\s  ]/g, '').replace(',', '.');
  if (!s || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
};

/* Строки листа → список товаров прайса и список ошибок {row, msg}. Пустая ячейка — «не менять», кроме меток и старой цены. */
function xlParse(rows) {
  let hi = -1, map = null;
  for (let i = 0; i < Math.min(rows.length, 8); i++) {
    const m = {};
    (rows[i] || []).forEach((c, ci) => { const k = XL_KEY.get(nk(c)); if (k && m[k] === undefined) m[k] = ci; });
    if ((m.name !== undefined || m.uz !== undefined) && m.price !== undefined) { hi = i; map = m; break; }   // «Nomi» + «Narx» достаточно: узбекское название заменяет русское
  }
  if (!map) throw new XlErr('no_header');
  const out = [], errors = [];
  for (let i = hi + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const cell = k => { const v = map[k] === undefined ? '' : r[map[k]]; return v === undefined || v === null ? '' : v; };
    const txt = k => { const v = cell(k); return typeof v === 'number' ? String(v) : cleanStr(v === '' ? '' : String(v), 400, true); };
    if (!r.some(c => String(c).trim() !== '')) continue;
    if (out.length + errors.length >= XL_MAX_ROWS) { errors.push({ row: i + 1, msg: 'слишком много строк, остальные пропущены', uz: 'qatorlar juda koʻp, qolganlari oʻtkazib yuborildi' }); break; }
    const row = i + 1, x = { row };
    const bad = (msg, uz) => { errors.push({ row, msg, uz }); return null; };
    const nameOnly = map.name === undefined;   // русской колонки нет: единственное название идёт и в русское, и в узбекское поле
    const name = nameOnly ? txt('uz') : txt('name');
    if (!name) { bad('нет названия', 'nomi yoʻq'); continue; }
    if (name.length > 60) { bad('название длиннее 60 знаков', 'nomi 60 belgidan uzun'); continue; }
    x.name = name;
    if (nameOnly) { x.uz = name; x.nameOnly = true; }
    const pv = cell('price');
    const price = String(pv).trim() === '' ? null : xlNum(pv);
    if (price === null || price < 0 || price > 1e8) { bad('цена должна быть числом от 0 до 100 000 000', 'narx 0 dan 100 000 000 gacha son boʻlishi kerak'); continue; }
    x.price = Math.round(price);
    x.id = cleanStr(txt('id'), 24);
    x.cat = cleanStr(txt('cat'), 40);
    if (x.cat.length > 40) { bad('категория длиннее 40 знаков', 'kategoriya 40 belgidan uzun'); continue; }
    if (map.uz !== undefined && !nameOnly) { const v = txt('uz'); if (v) { if (v.length > 60) { bad('узбекское название длиннее 60 знаков', 'oʻzbekcha nomi 60 belgidan uzun'); continue; } x.uz = v; } }
    if (map.desc !== undefined) { const v = txt('desc'); if (v) x.desc = v.slice(0, 300); }
    if (map.descUz !== undefined) { const v = txt('descUz'); if (v) x.descUz = v.slice(0, 300); }
    if (map.amount !== undefined && String(cell('amount')).trim() !== '') {
      const a = xlNum(cell('amount'));
      if (a === null || a < 0 || a > 100000) { bad('вес или объём должен быть числом', 'ogʻirlik yoki hajm son boʻlishi kerak'); continue; }
      x.amount = Math.round(a * 1000) / 1000;
    }
    if (map.unit !== undefined && String(cell('unit')).trim() !== '') {
      const un = XL_UNITS[String(cell('unit')).trim().toLowerCase().replace(/\.$/, '')];
      if (!un) { bad('неизвестная единица (нужны г, кг, шт, мл или л)', 'nomaʼlum birlik (g, kg, dona, ml yoki l kerak)'); continue; }
      x.unit = un;
    }
    if (map.on !== undefined && String(cell('on')).trim() !== '') {
      const v = String(cell('on')).trim().toLowerCase();
      if (XL_YES.includes(v)) x.on = true; else if (XL_NO.includes(v)) x.on = false;
      else { bad('«В наличии»: нужно «да» или «нет»', '«Mavjud»: «ha» yoki «yoʻq» yozing'); continue; }
    }
    if (map.tag !== undefined) {
      const v = String(cell('tag')).trim().toLowerCase();
      if (!v) x.tag = ''; else if (XL_TAGS[v]) x.tag = XL_TAGS[v]; else { bad('метка: нужно «Акция» или «Новинка»', 'belgi: «Aksiya» yoki «Yangilik» yozing'); continue; }
    }
    if (map.old !== undefined) {
      const ov = cell('old');
      if (String(ov).trim() === '') x.old = 0;
      else { const o = xlNum(ov); if (o === null || o < 0 || o > 1e8) { bad('старая цена должна быть числом', 'eski narx son boʻlishi kerak'); continue; } x.old = Math.round(o); }
    }
    out.push(x);
  }
  return { rows: out, errors };
}

/* Сравнивает прайс с каталогом. Ничего не удаляет и не трогает фото и остатки. Возвращает новый каталог и список изменений. */
function xlPlan(parsed, prod) {
  const items = prod.items.map(it => Object.assign({}, it)), cats = prod.cats.map(c => Object.assign({}, c));
  const key = s => String(s || '').trim().toLowerCase().replace(/ё/g, 'е');
  const byId = new Map(items.map(i => [i.id, i]));
  const used = new Set(), changes = [], errors = parsed.errors.slice(), newCats = [];
  let same = 0, added = 0;
  const catFor = nameRaw => {
    const nmx = nameRaw || (cats[0] ? null : 'Прочее');
    if (!nmx) return cats[0].id;
    let c = cats.find(x => key(x.name) === key(nmx) || (x.uz && key(x.uz) === key(nmx)));
    if (!c) {
      if (cats.length >= MAX_CATS) return null;
      c = { id: 'c' + randId(5), name: nmx, uz: /[а-яё]/i.test(nmx) ? '' : nmx };   // название латиницей — это узбекское
      while (cats.some(x => x.id === c.id)) c.id = 'c' + randId(5);
      cats.push(c); newCats.push(c.name);
    }
    return c.id;
  };
  const catName = id => (cats.find(c => c.id === id) || {}).name || '';
  for (const r of parsed.rows) {
    let it = r.id ? byId.get(r.id) : null;
    let byCode = !!it;
    if (!it) {
      let cand = items.filter(x => key(x.name) === key(r.name));
      if (!cand.length) cand = items.filter(x => x.uz && key(x.uz) === key(r.name));   // файл по-узбекски: ищем и по узбекскому названию
      if (cand.length > 1) {
        cand = cand.filter(x => (r.amount === undefined || Number(x.amount) === r.amount) && (r.unit === undefined || x.unit === r.unit));
        if (cand.length !== 1) { errors.push({ row: r.row, msg: 'несколько товаров с названием «' + r.name + '»: укажите код или вес', uz: 'bir nechta mahsulot «' + r.name + '» nomli: kodni yoki ogʻirlikni koʻrsating' }); continue; }
      }
      it = cand[0] || null;
    }
    if (it) {
      if (used.has(it.id)) { errors.push({ row: r.row, msg: 'товар «' + it.name + '» уже был выше в файле', uz: 'mahsulot «' + it.name + '» faylda yuqorida allaqachon bor' }); continue; }
      used.add(it.id);
      const f = [];
      const set = (k, to, show) => { if (it[k] !== to) { f.push({ k, from: show ? show(it[k]) : it[k], to: show ? show(to) : to }); it[k] = to; } };
      if (r.nameOnly) { if (key(r.name) !== key(it.name)) set('uz', r.uz); }   // в файле одно название: русское в карточке не трогаем, узбекское обновляем
      else if (byCode && r.name !== it.name) set('name', r.name);
      set('price', r.price);
      if (r.uz !== undefined && !r.nameOnly) set('uz', r.uz);
      if (r.desc !== undefined) set('desc', r.desc);
      if (r.descUz !== undefined) set('descUz', r.descUz);
      if (r.amount !== undefined) set('amount', r.amount);
      if (r.unit !== undefined) set('unit', r.unit);
      if (r.on !== undefined) set('on', r.on);
      if (r.cat) {
        const cid = catFor(r.cat);
        if (cid === null) { errors.push({ row: r.row, msg: 'в каталоге уже ' + MAX_CATS + ' категорий', uz: 'katalogda allaqachon ' + MAX_CATS + ' ta kategoriya bor' }); continue; }
        if (it.cat !== cid) { f.push({ k: 'cat', from: catName(it.cat), to: catName(cid) }); it.cat = cid; }
      }
      if (r.tag !== undefined) {
        set('tag', r.tag);
        const o = r.tag === 'sale' ? (r.old || 0) : 0;
        if ((Number(it.old) || 0) !== o) { f.push({ k: 'old', from: Number(it.old) || 0, to: o }); it.old = o; }
      }
      if (f.length) changes.push({ kind: 'upd', id: it.id, name: it.name, fields: f }); else same++;
    } else {
      if (items.length >= MAX_ITEMS) { errors.push({ row: r.row, msg: 'в каталоге уже ' + MAX_ITEMS + ' товаров', uz: 'katalogda allaqachon ' + MAX_ITEMS + ' ta mahsulot bor' }); continue; }
      const cid = catFor(r.cat);
      if (cid === null) { errors.push({ row: r.row, msg: 'в каталоге уже ' + MAX_CATS + ' категорий', uz: 'katalogda allaqachon ' + MAX_CATS + ' ta kategoriya bor' }); continue; }
      let id = 'p' + randId(6);
      while (byId.has(id)) id = 'p' + randId(6);
      const n = { id, cat: cid, name: r.name, uz: r.uz || '', desc: r.desc || '', descUz: r.descUz || '', amount: r.amount || 0, unit: r.unit || 'g', price: r.price, on: r.on !== false, tag: r.tag || '', old: r.tag === 'sale' ? (r.old || 0) : 0, pv: '' };
      items.push(n); byId.set(id, n); used.add(id);
      added++;
      changes.push({ kind: 'add', id, name: n.name, fields: [{ k: 'price', from: null, to: n.price }], cat: catName(cid) });
    }
  }
  return { prod: { cats, items }, changes, errors, same, added, updated: changes.length - added, newCats };
}

/* Каталог для выгрузки в Excel (он же образец прайса). Заголовки, «да/нет», метки и подсказки идут на языке интерфейса (lang), загрузка понимает оба языка. */
function catalogSheets(prod, lang) {
  const uz = lang === 'uz';
  setLang(uz ? 'uz' : 'ru');
  const catName = new Map(prod.cats.map(c => [c.id, uz && c.uz ? c.uz : c.name]));
  const rows = [uz
    ? ['Kod', 'Kategoriya', 'Nomi (rus.)', 'Nomi (uzb.)', 'Tavsif (rus.)', 'Tavsif (uzb.)', 'Ogʻirlik / hajm', 'Birlik', 'Narx, soʻm', 'Mavjud', 'Belgi', 'Eski narx, soʻm']
    : ['Код', 'Категория', 'Название', 'Название (узб.)', 'Описание', 'Описание (узб.)', 'Вес / объём', 'Единица', 'Цена, сум', 'В наличии', 'Метка', 'Старая цена, сум']];
  prod.items.forEach(p => rows.push([p.id, catName.get(p.cat) || '', p.name, p.uz || '', p.desc || '', p.descUz || '', Number(p.amount) || 0, unitName(p.unit), Number(p.price) || 0, p.on === false ? (uz ? 'yoʻq' : 'нет') : (uz ? 'ha' : 'да'), tagName(p.tag), p.tag === 'sale' && Number(p.old) > 0 ? Number(p.old) : '']));
  const help = uz ? ['Prays-listni qanday toʻldirish',
    'Faylni ilovada yuklang: «Katalog» boʻlimi → «Prays yuklash». Qoʻllashdan oldin bot nima oʻzgarishini koʻrsatadi, siz tasdiqlaysiz.',
    'Mahsulot kod boʻyicha topiladi. Kod boʻsh yoki topilmasa, nomi boʻyicha (bir xil nomlar bir nechta boʻlsa, ogʻirligi boʻyicha). Katalogda yoʻq mahsulot qoʻshiladi.',
    'Hech narsa oʻchirilmaydi. Fayldagi yoʻq mahsulot katalogda avvalgidek qoladi. Rasmlar va ombor qoldiqlari oʻzgarmaydi.',
    'Boʻsh katak «oʻzgartirma» degani. Istisno: boʻsh «Belgi» belgini olib tashlaydi, boʻsh «Eski narx» eski narxni olib tashlaydi.',
    'Faqat «Nomi» va «Narx» ustunlari majburiy. Qolganlarini fayldan butunlay olib tashlash mumkin, shunda ular oʻzgarmaydi. Ustun sarlavhalari ruscha ham, oʻzbekcha ham boʻlishi mumkin.',
    'Birlik: g, kg, dona, ml yoki l. Mavjud: ha yoki yoʻq. Belgi: Aksiya yoki Yangilik. Eski narx faqat aksiyada va narxdan baland boʻlsa koʻrinadi.',
    'Yangi mahsulotlarning kategoriyasi «Kategoriya» ustunidan olinadi; shunday kategoriya yoʻq boʻlsa, yaratiladi.']
    : ['Как заполнять прайс',
    'Загрузите файл в приложении: вкладка «Каталог» → «Загрузить прайс». Перед применением бот покажет, что изменится, и вы подтвердите.',
    'Товар находится по коду. Если код пустой или не найден, по названию (и по весу, если одинаковых названий несколько). Нового товара нет в каталоге: он будет добавлен.',
    'Ничего не удаляется. Товар, которого нет в файле, остаётся в каталоге как был. Фото и остатки на складе не меняются.',
    'Пустая ячейка означает «не менять». Исключения: пустая «Метка» убирает метку, пустая «Старая цена» убирает старую цену.',
    'Обязательны только колонки «Название» и «Цена». Остальные можно удалить из файла целиком, тогда они не затрагиваются. Заголовки колонок могут быть и по-русски, и по-узбекски.',
    'Единица: г, кг, шт, мл или л. В наличии: да или нет. Метка: Акция или Новинка. Старая цена показывается только у акции и только если она выше цены.',
    'У новых товаров категория берётся из колонки «Категория»; если такой категории нет, она создаётся.'];
  return [{ name: uz ? 'Katalog' : 'Каталог', w: [12, 18, 34, 28, 30, 30, 12, 9, 14, 11, 11, 16], money: [8, 11], rows },
    { name: uz ? 'Qanday toʻldirish' : 'Как заполнять', w: [150], plain: true, rows: help.map(x => [x]) }];
}

/* ---------- расчёты с магазинами: способы оплаты и долги ---------- */
/* При выдаче продавец отмечает, как заплатил магазин: наличные, карта, перечисление или в долг (можно часть сразу, остаток в долг).
   По каждому магазину ведётся журнал расчётов lg:<uid>. Он только дополняется: выдача в долг (ch), оплата (pay), отмена оплаты (rv).
   d — как запись меняет долг: выдано в долг +сумма, получена оплата −сумма. Долг — сумма всех d.
   Оплаты гасят самые старые выдачи первыми, просрочка считается по непогашенной части. Заголовок lh:<uid> хранит долг и непогашенные выдачи,
   список магазинов с долгом — dbi. Записей хранится не больше LG_MAX: самые старые сворачиваются в base, журнал не растёт бесконечно. */
const PAY_M = ['cash', 'card', 'bank'];
const DEBT_ORD_MAX = 100, LG_MAX = 500, LG_FOLD = 100, LG_NOTE = 80, LG_SHOW = 100, MAX_PAY = 1e11, CREDIT_MAX_DAYS = 90, REMIND_GAP = 3600000;
const PAY_RU = { cash: '💵 Наличные', card: '💳 Карта', bank: '🏦 Перечисление', credit: '📒 В долг' };
/* Контроль денег: сколько ждём ответа магазина, сколько безналичных оплат доставщика ждут сверки, длина причины и комментария. */
const CF_LATE = 24 * 3600000, NV_MAX = 100, WHY_MIN = 3, WHY_MAX = 80, RES_MAX = 120;
/* Как назвать человека в сообщении владельцу: имя, логин и номер, чтобы не перепутать тёзок. */
const whoFull = u => (whoName(u) || L('Без имени', 'Ismsiz')) + (u && u.username ? ' (@' + u.username + ')' : '') + ', ID ' + (u && u.id);
const whoName = u => cleanStr([u && u.first_name, u && u.last_name].filter(Boolean).join(' ') || (u && u.username) || '', 40);

/* ---------- доставка: доставщики и касса наличных ---------- */
const MAX_COURIERS = 30, CC_KEEP = 200, CC_SHOW = 60, CINV_MS = 7 * 86400000;
/* Свои агенты продавца: не больше MAX_SAGENTS, районов у одного агента не больше SAG_TERR_MAX. */
const MAX_SAGENTS = 30, SAG_TERR_MAX = 40;
const validGid = id => typeof id === 'string' && /^g[a-z0-9]{3,9}$/.test(id);
/* План агента на месяц (сумма выданных заказов, 0 — без плана) и его процент от выданного (0–50, шаг 0,1). Проверяются только присланные поля. */
const AG_PCT_MAX = 50;
function agPlanPct(b, rec, own) {
  if (b.plan !== undefined) {
    const v = b.plan === null || b.plan === '' ? 0 : Number(b.plan);
    if (!Number.isInteger(v) || v < 0 || v > MAX_PAY) return 'bad_plan';
    rec.plan = v;
  }
  if (b.pct !== undefined) {
    const v = b.pct === null || b.pct === '' ? 0 : Number(b.pct);
    if (!Number.isFinite(v) || v < 0 || v > AG_PCT_MAX || Math.round(v * 10) !== v * 10) return 'bad_pct';
    rec.pct = v;
  }
  for (const f of AG_TGT) {
    if (b[f] === undefined) continue;
    const v = b[f] === null || b[f] === '' ? 0 : Number(b[f]);
    if (!Number.isInteger(v) || v < 0 || v > agTgtMax(f)) return 'bad_goal';
    rec[f] = v;
  }
  for (const f of AG_BON) {
    if (b[f] === undefined) continue;
    const v = b[f] === null || b[f] === '' ? 0 : Number(b[f]);
    if (!Number.isInteger(v) || v < 0 || v > MAX_PAY) return 'bad_bonus';
    rec[f] = v;
  }
  if (b.kx !== undefined) {
    const kx = agKxClean(b.kx, own);
    if (typeof kx === 'string') return kx;
    rec.kx = kx;
  }
  return '';
}
/* «Дополнительно» у цели: вид бонуса. fix — бонус за выполненную цель (как раньше); over — сверх цели: у денежных целей
   r процентов от суммы сверх цели, у штучных r сум за каждую штуку сверх цели (плюс бонус за саму цель);
   step — ступени [[процент цели, бонус]], агент получает бонус самой высокой пройденной ступени. mx — бонус не больше (0 — без потолка).
   Доля визитов с заказом и товары в заказе — только fix и step: «сверх» у средних значений не имеет смысла.
   wh — что считать (только у своего агента продавца, товары его каталога): {c: [категории]} или {p: [товары]}, до AG_WH_MAX;
   у заказа считается только сумма и строки этих товаров, заказ без них не считается вовсе.
   who — каких покупателей: 'new' (первый заказ у этой компании) или 'sleep' (вернувшийся «спящий»).
   wr — где: районы покупателя (до AG_WR_MAX); заказы и визиты у покупателей других районов в эту цель не идут. */
const AG_KX = ['s', 'n', 'm', 'v', 'c', 'p', 'a', 'q', 'd', 'r', 'F'], AG_KX_MONEY = ['s', 'm', 'd', 'F'], AG_KX_NOOVER = ['c', 'q'], AG_STEP_MAX = 5;
const AG_KX_WH = ['s', 'n', 'm', 'a', 'r'], AG_KX_WHO = ['s', 'n', 'm', 'a', 'q'], AG_WH_MAX = 10, AG_WHO = ['new', 'sleep'];
const AG_KX_WR = ['s', 'n', 'm', 'v', 'c', 'a', 'q', 'r'], AG_KX_WRV = ['v', 'c'], AG_WR_MAX = 20;
/* pd — срок цели внутри месяца: 'w' — каждая неделя (пн–вс, первая и последняя неделя месяца обрезаны по месяцу, цель у суммы и количества
   уменьшается по числу дней), бонус за каждую выполненную неделю; 'r' — свои даты df..dt внутри одного месяца, бонус один раз. Без pd — месяц. */
const AG_KX_PD = ['s', 'n', 'm', 'v', 'c', 'a', 'q', 'r'], AG_PD_SUM = ['s', 'n', 'v', 'a', 'r'];
const validDay = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v;
function agKxClean(v, own) {
  if (v === null) return {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'bad_goal_opts';
  const out = {};
  for (const g of Object.keys(v)) {
    const x = v[g];
    if (!AG_KX.includes(g) || !x || typeof x !== 'object') return 'bad_goal_opts';
    const bt = x.bt === undefined ? 'fix' : x.bt;
    if (!['fix', 'over', 'step'].includes(bt) || (bt === 'over' && AG_KX_NOOVER.includes(g))) return 'bad_goal_opts';
    const o = { bt }, mx = x.mx === undefined || x.mx === null || x.mx === '' ? 0 : Number(x.mx);
    if (!Number.isInteger(mx) || mx < 0 || mx > MAX_PAY) return 'bad_goal_opts';
    if (mx) o.mx = mx;
    if (bt === 'over') {
      const r = Number(x.r), money = AG_KX_MONEY.includes(g);
      if (!Number.isFinite(r) || r <= 0 || (money ? r > 100 || Math.round(r * 10) !== r * 10 : !Number.isInteger(r) || r > MAX_PAY)) return 'bad_goal_opts';
      o.r = r;
    }
    if (bt === 'step') {
      if (!Array.isArray(x.st) || !x.st.length || x.st.length > AG_STEP_MAX) return 'bad_goal_opts';
      const st = [];
      for (const s of x.st) {
        if (!Array.isArray(s) || s.length !== 2) return 'bad_goal_opts';
        const pc = Number(s[0]), bb = Number(s[1]);
        if (!Number.isInteger(pc) || pc < 1 || pc > 500 || !Number.isInteger(bb) || bb < 0 || bb > MAX_PAY) return 'bad_goal_opts';
        if (st.length && pc <= st[st.length - 1][0]) return 'bad_goal_opts';   // ступени по возрастанию, без повторов
        st.push([pc, bb]);
      }
      o.st = st;
    }
    if (x.wh !== undefined && x.wh !== null) {
      const w = x.wh, kk = w && typeof w === 'object' ? Object.keys(w) : [];
      if (!own || !AG_KX_WH.includes(g) || kk.length !== 1 || !['c', 'p'].includes(kk[0])) return 'bad_goal_opts';
      const ids = w[kk[0]];
      if (!Array.isArray(ids) || !ids.length || ids.length > AG_WH_MAX || new Set(ids).size !== ids.length || !ids.every(validFp)) return 'bad_goal_opts';
      o.wh = { [kk[0]]: ids.slice() };
    }
    if (x.who !== undefined && x.who !== null && x.who !== '' && x.who !== 'all') {
      if (!AG_KX_WHO.includes(g) || !AG_WHO.includes(x.who)) return 'bad_goal_opts';
      o.who = x.who;
    }
    if (x.wr !== undefined && x.wr !== null) {
      const w = x.wr;
      if (!AG_KX_WR.includes(g) || !Array.isArray(w) || !w.length || w.length > AG_WR_MAX || new Set(w).size !== w.length || !w.every(validTid)) return 'bad_goal_opts';
      o.wr = w.slice();
    }
    if (x.pd !== undefined && x.pd !== null && x.pd !== '' && x.pd !== 'm') {
      if (!AG_KX_PD.includes(g) || !['w', 'r'].includes(x.pd)) return 'bad_goal_opts';
      o.pd = x.pd;
      if (x.pd === 'r') {
        if (!validDay(x.df) || !validDay(x.dt) || x.df > x.dt || x.df.slice(0, 7) !== x.dt.slice(0, 7)) return 'bad_goal_dates';
        o.df = x.df; o.dt = x.dt;
      }
    }
    if (bt !== 'fix' || mx || o.wh || o.who || o.wr || o.pd) out[g] = o;
  }
  return out;
}
/* бонус по цели x {g, t, v, b} с настройкой o: {got заработано, step пройденная ступень, next следующая} */
/* Бонус «по факту» (pp): у целей-сумм и счётчиков бонус за цель платится пропорционально сделанному:
   сделано 11 % цели — 11 % бонуса, цель выполнена — весь бонус. У средних и долей (средний чек, оценка, доля визитов с заказом)
   бонус только за выполненную цель. Ступени считаются, как раньше: бонус пройденной ступени. */
const goalPart = (x, pp) => x.v >= x.t ? x.b : pp && x.t > 0 && x.v > 0 ? Math.floor(x.b * x.v / x.t) : 0;
function agGoalBonus(x, o, pp) {
  const met = x.v >= x.t;
  if (!o || o.bt === 'fix' || !o.bt) return { got: goalPart(x, pp) };
  let got = 0, extra = {};
  if (o.bt === 'over') {
    got = goalPart(x, pp);
    if (x.v > x.t) got += AG_KX_MONEY.includes(x.g) ? Math.round((x.v - x.t) * o.r / 100) : Math.floor(x.v - x.t) * o.r;
  } else if (o.bt === 'step') {
    const pc = x.t > 0 ? x.v * 100 / x.t : 0;
    for (const s of o.st) if (pc >= s[0]) { got = s[1]; extra.step = s[0]; } else if (!extra.next) extra.next = s[0];
  }
  if (o.mx && got > o.mx) got = o.mx;
  return Object.assign({ got }, extra);
}
/* KPI агента на месяц: кроме плана по выданной сумме — цели по числу выданных заказов (kn), визитам у самой точки (kv)
   новым точкам, которые прошли проверку (kp), и сумме долгов, которую агент собрал наличными (kd, отменённые продавцом оплаты не считаются);
   активным точкам — покупателям с выданным заказом за месяц (ka), доле визитов с заказом в процентах (kc, считается от AG_CONV_MIN визитов),
   среднему чеку выданного заказа (km) и среднему числу разных товаров в выданном заказе (kq, ассортимент в точке);
   вернувшимся «спящим» покупателям (kr: заказ агента после SLEEP_DAYS дней без заказов, выдан) и, у своего агента продавца,
   и, у своего агента продавца, фокусным товарам месяца (продавец выбирает из своего каталога): fx — до AG_FX_MAX товаров, у каждого
   своя выданная сумма (t) и бонус (b); fg — общий план: несколько товаров (ps), одна выданная сумма на все вместе и один бонус.
   Старая запись с одним товаром (fp, kf, bf) читается как fx из одного товара;
   0 — цели нет. За каждую выполненную цель — бонус (bs за план, bn, bv, bp, bd, ba, bc, bm, bq, br, bf), сверх процента.
   Приложение только считает: бонус платит тот, кто поставил цель. */
const AG_TGT = ['kn', 'kv', 'kp', 'kd', 'ka', 'kc', 'km', 'kq', 'kr', 'kf'], AG_BON = ['bs', 'bn', 'bv', 'bp', 'bd', 'ba', 'bc', 'bm', 'bq', 'br', 'bf'], AG_TGT_MAX = 100000, AG_NEAR_KM = 0.5, AG_CONV_MIN = 10;
/* верх цели: суммы — до MAX_PAY, доля визитов с заказом — до 100 % */
const agTgtMax = f => f === 'kd' || f === 'km' || f === 'kf' ? MAX_PAY : f === 'kc' ? 100 : AG_TGT_MAX;
function agKpi(rec) {
  const o = { plan: Math.max(0, Math.round(Number(rec && rec.plan) || 0)), pct: Math.min(AG_PCT_MAX, Math.max(0, Number(rec && rec.pct) || 0)) };
  for (const f of AG_TGT.concat(AG_BON)) o[f] = Math.max(0, Math.round(Number(rec && rec[f]) || 0));
  o.fx = agFx(rec); o.fg = agFg(rec);
  const kx = rec && rec.kx ? agKxClean(rec.kx, true) : {};   // уже проверено при сохранении
  o.kx = typeof kx === 'string' ? {} : kx;
  return o;
}
/* Сколько агент собрал долгов наличными за месяц mon по записям agc: принятые оплаты без тех, что продавец потом отменил. */
function agCol(c, mon) {
  const rows = c && Array.isArray(c.rows) ? c.rows : [], gone = new Set(rows.filter(x => x.k === 'rv').map(x => x.du + ':' + x.of));
  return rows.reduce((a, x) => a + (x.k === 'in' && dayOf(x.t).slice(0, 7) === mon && !gone.has(x.du + ':' + x.n) ? Number(x.a) || 0 : 0), 0);
}
/* Цели месяца и заработок: t — итоги заказов (agSum, col — собранные долги), vis — визиты у точки, pts — проверенные новые точки.
   goals: [{g, t цель, v сделано, b бонус, ok}] только для поставленных целей; earn = процент + бонусы выполненных. */
/* цели агента, где бонус по факту: всё, кроме средних и долей (c — доля визитов с заказом, m — средний чек, q — товаров в заказе) */
const AG_PP = g => !['c', 'm', 'q'].includes(g);
function agGoals(k, t, vis, pts, vo) {
  const goals = [], add = (g, tgt, v, b, can) => { if (tgt > 0) goals.push(Object.assign({ g, t: tgt, v, b, ok: can !== false && v >= tgt }, can === false ? { wait: 1 } : {})); };
  // у цели с «что считать», «каких покупателей» или «где» свои итоги (agSumGoals, визиты — t.gv), у остальных — общие
  const T = g => (t.gt && t.gt[g]) || t, V = g => (t.gv && t.gv[g] && !Array.isArray(t.gv[g]) ? t.gv[g] : { vis, vo });
  const addV = (g, tgt, b) => { const r = agVal(g, T(g), V(g)); add(g, tgt, r.v, b, !r.wait); };
  addV('s', k.plan, k.bs);
  addV('n', k.kn, k.bn);
  addV('v', k.kv, k.bv);
  add('p', k.kp, Number(pts) || 0, k.bp);
  add('d', k.kd, Number(t.col) || 0, k.bd);
  addV('a', k.ka, k.ba);
  addV('c', k.kc, k.bc);
  addV('m', k.km, k.bm);
  addV('q', k.kq, k.bq);
  addV('r', k.kr, k.br);
  const fm = t.fm && typeof t.fm === 'object' ? t.fm : {}, fn = t.fn && typeof t.fn === 'object' ? t.fn : {}, fv = id => Math.max(0, Math.round(Number(fm[id]) || 0));
  for (const x of k.fx || []) goals.push({ g: 'f', t: x.t, v: fv(x.p), b: x.b, ok: fv(x.p) >= x.t, n: cleanStr(String(fn[x.p] || ''), 80) });
  if (k.fg && k.fg.t > 0 && k.fg.ps.length) {
    const v = k.fg.ps.reduce((a, id) => a + fv(id), 0);
    goals.push({ g: 'F', t: k.fg.t, v, b: k.fg.b, ok: v >= k.fg.t, n: k.fg.ps.map(id => cleanStr(String(fn[id] || ''), 80)).filter(Boolean).join(', ') });
  }
  const kx = k.kx || {};
  // срок «неделя» или «свои даты»: цель считается по каждому отрезку месяца (t.pw — заказы, t.gv — визиты по отрезкам)
  for (let i = goals.length - 1; i >= 0; i--) {
    const x = goals[i], o = x.g === 'f' ? null : kx[x.g];
    if (!o || !o.pd) continue;
    const ws = (t.pw && t.pw[x.g]) || [];
    if (!ws.length) { goals.splice(i, 1); continue; }   // свои даты в другом месяце: в этом месяце цели нет
    x.pd = o.pd; if (o.pd === 'r') { x.df = o.df; x.dt = o.dt; }
    const vw = t.gv && Array.isArray(t.gv[x.g]) ? t.gv[x.g] : [];
    x.pw = ws.map((w, j) => {
      const r = agVal(x.g, w.tt || {}, vw[j] || { vis: 0, vo: 0 }), days = Math.round((Date.parse(w.t) - Date.parse(w.f)) / 86400000) + 1;
      const tg = o.pd === 'w' && AG_PD_SUM.includes(x.g) && days < 7 ? Math.max(1, Math.ceil(x.t * days / 7)) : x.t;
      const bo = r.wait ? { got: 0 } : agGoalBonus({ g: x.g, t: tg, v: r.v, b: x.b }, o, AG_PP(x.g));
      return Object.assign({ f: w.f, t: w.t, tg, v: r.v, ok: !r.wait && r.v >= tg }, r.wait ? { wait: 1 } : {}, bo);
    });
    const cur = x.pw[x.pw.length - 1];
    Object.assign(x, { v: cur.v, t: cur.tg, ok: cur.ok, got: x.pw.reduce((a, w) => a + (w.got || 0), 0) });
    if (cur.wait) x.wait = 1; else delete x.wait;
    x.pdone = x.pw.filter(w => w.ok).length;
  }
  for (const x of goals) {
    const o = x.g === 'f' ? null : kx[x.g];
    if (o) {
      x.bt = o.bt; if (o.st) x.st = o.st; if (o.r) x.r = o.r; if (o.mx) x.mx = o.mx;
      if (o.who) x.who = o.who;
      if (o.wr) x.wn = o.wr.map(id => cleanStr(String(t.tn && t.tn[id] || ''), 40)).filter(Boolean).join(', ') || '…';   // районы цели
      if (o.wh) x.wl = cleanStr(String(t.wl && t.wl[x.g] || ''), 200) || '…';   // что считается: названия категорий или товаров
    }
    if (x.pw) { const c = x.pw[x.pw.length - 1]; if (c.step) x.step = c.step; if (c.next) x.next = c.next; if (AG_PP(x.g) && (!o || o.bt !== 'step')) x.pp = 1; continue; }   // бонус уже сложен по отрезкам
    // доля визитов с заказом, пока визитов мало, бонуса не даёт ни при каком виде бонуса
    if (AG_PP(x.g) && (!o || o.bt !== 'step')) x.pp = 1;   // бонус по факту
    Object.assign(x, x.wait ? { got: 0 } : agGoalBonus(x, o, AG_PP(x.g)));
  }
  const pe = agEarn(t.ds, k.pct), bonus = goals.reduce((a, x) => a + (x.got || 0), 0);
  return { goals, pe, bonus, earn: pe + bonus };
}
/* Месяц для итогов агента: 'ГГГГ-ММ' не позже текущего, иначе текущий. */
const agMon = (q, cur) => /^\d{4}-(0[1-9]|1[0-2])$/.test(q || '') && q <= cur ? q : cur;
/* ---------- цели доставщика (раздел «Команда → Цели» у продавца, «Мои цели» у доставщика) ----------
   Цели на месяц: n — доставленные заказы, s — выданная сумма (доставка и продажа на месте), f — продажи на месте, сум,
   d — собранные долги (оплаты долга, которые принял доставщик, любым способом; отменённые продавцом не считаются),
   r — средняя оценка покупателей (хранится ×10: 47 = 4,7), o — доля оценок без пометки «Опоздал», %.
   r и o засчитываются, когда за месяц есть CR_RATE_MIN оценок. У каждой цели свой бонус b; bt 'step' — ступени [[% цели, бонус]].
   0 — цели нет. Приложение только считает: бонус платит продавец. Запись: c.kg = {g: {t, b, bt?, st?}}. */
const CR_GOALS = ['n', 's', 'f', 'd', 'r', 'o'], CR_STEP = ['n', 's', 'f', 'd'], CR_RATE_MIN = 5, CR_DCO_KEEP = 4;
const crKgMax = g => g === 'r' ? 50 : g === 'o' ? 100 : g === 'n' ? AG_TGT_MAX : MAX_PAY;
function crKgClean(v) {
  if (v === null) return {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'bad_goal';
  const out = {};
  for (const g of Object.keys(v)) {
    const x = v[g];
    if (!CR_GOALS.includes(g) || !x || typeof x !== 'object' || Array.isArray(x)) return 'bad_goal';
    const t = x.t === undefined || x.t === null || x.t === '' ? 0 : Number(x.t), b = x.b === undefined || x.b === null || x.b === '' ? 0 : Number(x.b);
    if (!Number.isInteger(t) || t < 0 || t > crKgMax(g) || (g === 'r' && t > 0 && t < 10)) return 'bad_goal';
    if (!Number.isInteger(b) || b < 0 || b > MAX_PAY) return 'bad_bonus';
    if (!t) continue;
    const o = { t, b };
    if (x.bt === 'step') {
      if (!CR_STEP.includes(g) || !Array.isArray(x.st) || !x.st.length || x.st.length > AG_STEP_MAX) return 'bad_goal_opts';
      const st = [];
      for (const s of x.st) {
        if (!Array.isArray(s) || s.length !== 2) return 'bad_goal_opts';
        const pc = Number(s[0]), bb = Number(s[1]);
        if (!Number.isInteger(pc) || pc < 1 || pc > 500 || !Number.isInteger(bb) || bb < 0 || bb > MAX_PAY) return 'bad_goal_opts';
        if (st.length && pc <= st[st.length - 1][0]) return 'bad_goal_opts';
        st.push([pc, bb]);
      }
      o.bt = 'step'; o.st = st; o.b = st[st.length - 1][1];
    }
    else if (x.bt !== undefined && x.bt !== 'fix') return 'bad_goal_opts';
    out[g] = o;
  }
  return out;
}
/* выданное доставщиком за месяц по записям журнала доставки dl (r.cr, r.a, r.f — продажа на месте, r.x — отменена) и оценкам rtl */
function crMonth(recs, rates, cid, mon) {
  const t = { n: 0, s: 0, f: 0, rn: 0, rs: 0, late: 0 };
  for (const r of recs) {
    if (r.cr !== cid || r.x || String(r.day || '').slice(0, 7) !== mon) continue;
    const a = Number(r.a) || 0;
    t.s += a;
    if (r.f) t.f += a; else t.n += 1;
  }
  for (const r of rates) {
    if (r.cr !== cid || dayOf(r.at).slice(0, 7) !== mon) continue;
    t.rn += 1; t.rs += Number(r.s) || 0;
    if ((r.k || []).includes('late')) t.late += 1;
  }
  return t;
}
/* цели месяца доставщика и бонус: goals [{g, t, v, b, ok, got, wait?, bt?, st?, step?, next?}] */
function crGoals(kg, t) {
  const goals = [];
  const rv = t.rn ? Math.round(t.rs * 10 / t.rn) : 0, ov = t.rn ? Math.round((t.rn - t.late) * 100 / t.rn) : 0;
  const val = { n: t.n, s: t.s, f: t.f, d: Number(t.d) || 0, r: rv, o: ov };
  for (const g of CR_GOALS) {
    const k = kg && kg[g];
    if (!k || !(k.t > 0)) continue;
    const x = { g, t: k.t, v: val[g], b: k.b };
    if ((g === 'r' || g === 'o') && t.rn < CR_RATE_MIN) { x.wait = 1; x.rn = t.rn; }
    x.ok = !x.wait && x.v >= x.t;
    if (k.bt === 'step') { x.bt = 'step'; x.st = k.st; }
    const pp = CR_STEP.includes(g) && k.bt !== 'step';   // суммы и счётчики — бонус по факту; оценки — только за выполненную цель
    if (pp) x.pp = 1;
    Object.assign(x, x.wait ? { got: 0 } : agGoalBonus(x, k.bt === 'step' ? { bt: 'step', st: k.st } : null, pp));
    goals.push(x);
  }
  return { goals, bonus: goals.reduce((a, x) => a + (x.got || 0), 0) };
}
/* собранные доставщиком долги по месяцам: c.dco = {'ГГГГ-ММ': сумма}, хранится CR_DCO_KEEP месяцев */
function crDco(c, mon, d) {
  const m = Object.assign({}, c.dco || {});
  m[mon] = Math.max(0, (Number(m[mon]) || 0) + d);
  c.dco = Object.fromEntries(Object.keys(m).sort().slice(-CR_DCO_KEEP).map(k => [k, m[k]]));
}
/* Итоги по записям журнала агента [{o, s}] и состояниям заказов Map(o → {st, s}): выдано, в работе, отменено.
   Заказ, которого у компании нет (стёрт), считается отменённым; компания не ответила (st === undefined у всех) — всё «в работе» по сумме из журнала. */
function agSum(list, got) {
  const t = { n: list.length, dn: 0, ds: 0, wn: 0, ws: 0, cn: 0, q: 0, akb: 0, fm: {}, wk: 0 };
  for (const x of list) {
    const o = got ? got.get(x.o) : undefined, s = o && Number.isFinite(Number(o.s)) ? Math.round(Number(o.s)) : Math.round(Number(x.s) || 0);
    if (got && !o) t.cn++;
    else if (o && o.st === 'done') { t.dn++; t.ds += s; t.q += Math.max(0, Math.round(Number(o.q) || 0)); if (o.fm && typeof o.fm === 'object') for (const id in o.fm) if (validFp(id)) t.fm[id] = (t.fm[id] || 0) + Math.max(0, Math.round(Number(o.fm[id]) || 0)); }
    else if (o && o.st === 'cancelled') t.cn++;
    else { t.wn++; t.ws += s; }
  }
  t.akb = agDoneBuyers(list, got).size;
  t.wk = agDoneBuyers(list.filter(x => x.w), got).size;   // вернувшиеся «спящие»: заказ агента после перерыва, и он выдан
  return t;
}
/* фокусный товар: номер товара из каталога компании */
const validFp = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v);
/* фокусные товары своего агента: отдельные (fx) и общий план (fg); пустые и неверные записи отбрасываются */
const AG_FX_MAX = 5, AG_FG_MAX = 10;
const agNum = (v, max) => { const n = Math.round(Number(v) || 0); return n > 0 && n <= max ? n : 0; };
function agFx(rec) {
  if (rec && Array.isArray(rec.fx)) {
    const seen = new Set();
    return rec.fx.filter(x => x && validFp(x.p) && agNum(x.t, MAX_PAY) && !seen.has(x.p) && seen.add(x.p)).slice(0, AG_FX_MAX).map(x => ({ p: x.p, t: agNum(x.t, MAX_PAY), b: agNum(x.b, MAX_PAY) }));
  }
  const kf = agNum(rec && rec.kf, MAX_PAY);
  return rec && validFp(rec.fp) && kf ? [{ p: rec.fp, t: kf, b: agNum(rec.bf, MAX_PAY) }] : [];
}
function agFg(rec) {
  const g = rec && rec.fg, ps = g && Array.isArray(g.ps) ? [...new Set(g.ps.filter(validFp))].slice(0, AG_FG_MAX) : [], t = agNum(g && g.t, MAX_PAY);
  return ps.length && t ? { ps, t, b: agNum(g.b, MAX_PAY) } : null;
}
/* все фокусные товары агента */
const agFocusIds = k => [...new Set((k.fx || []).map(x => x.p).concat(k.fg ? k.fg.ps : []))];
/* выданная сумма фокусных товаров в заказе: {товар: сумма} */
function agFocus(o, ids) {
  const out = {};
  if (!ids.length) return out;
  for (const it of o.items || []) if (it && ids.includes(it.id)) out[it.id] = (out[it.id] || 0) + lineSum(it.price, it.qty);
  return out;
}
/* сколько разных товаров в заказе */
const agLines = o => new Set((o.items || []).map(it => it && (it.id || it.name)).filter(Boolean)).size;
/* покупатели, у которых в этом месяце есть выданный заказ агента: из них складывается «Активные точки» */
function agDoneBuyers(list, got) {
  const set = new Set();
  if (got) for (const x of list) { const o = got.get(x.o); if (o && o.st === 'done' && x.b) set.add(x.b); }
  return set;
}
/* «Что считать» у цели: сумма и число разных товаров заказа только по выбранным категориям (wh.c) или товарам (wh.p); catOf: товар → категория */
function agWhat(o, wh, catOf) {
  let s = 0;
  const ids = new Set();
  for (const it of o.items || []) {
    if (!it || !(wh.p ? wh.p.includes(it.id) : (wh.c || []).includes(catOf.get(it.id)))) continue;
    s += lineSum(it.price, it.qty); ids.add(it.id || it.name);
  }
  return { s: Math.round(s), q: ids.size };
}
/* «что считать» по каждой цели с настройкой wh: {цель: {s, q}} для одного заказа */
function agWhatAll(o, k, catOf) {
  const out = {};
  for (const g of Object.keys(k.kx || {})) if (k.kx[g].wh) out[g] = agWhat(o, k.kx[g].wh, catOf);
  return out;
}
/* значение цели g по итогам заказов tt и визитам vv {vis, vo}; wait — доля визитов с заказом, пока визитов меньше AG_CONV_MIN */
function agVal(g, tt, vv) {
  const dn = Number(tt.dn) || 0, vis = Number(vv && vv.vis) || 0;
  if (g === 's') return { v: Number(tt.ds) || 0 };
  if (g === 'n') return { v: dn };
  if (g === 'm') return { v: dn ? Math.round((Number(tt.ds) || 0) / dn) : 0 };
  if (g === 'a') return { v: Number(tt.akb) || 0 };
  if (g === 'q') return { v: dn ? Math.round((Number(tt.q) || 0) * 10 / dn) / 10 : 0 };
  if (g === 'r') return { v: Number(tt.wk) || 0 };
  if (g === 'v') return { v: vis };
  if (g === 'c') return Object.assign({ v: vis > 0 ? Math.round((Number(vv.vo) || 0) * 100 / vis) : 0 }, vis >= AG_CONV_MIN ? {} : { wait: 1 });
  return { v: 0 };
}
/* отрезки срока цели в месяце mon: [[с, по]] (дни); недели — только начавшиеся к today; null — срок «месяц» */
function agWins(o, mon, today) {
  if (!o || !o.pd) return null;
  if (o.pd === 'r') return o.df.slice(0, 7) === mon ? [[o.df, o.dt]] : [];   // ещё не началась — видна с нулём
  const y = Number(mon.slice(0, 4)), m = Number(mon.slice(5, 7)), last = new Date(Date.UTC(y, m, 0)).getUTCDate(), out = [];
  let f = '';
  for (let d = 1; d <= last; d++) {
    const day = mon + '-' + String(d).padStart(2, '0');
    if (!f) f = day;
    if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0 || d === last) { if (f <= today) out.push([f, day]); f = ''; }
  }
  return out;
}
/* итоги одной цели g с настройкой o по заказам l: who — новые (nw) или вернувшиеся «спящие» (w) покупатели, wr — районы покупателей,
   wh — только суммы выбранных товаров, заказ без них не считается. Итоги agSum и _b — покупатели с выданным заказом */
function agSumOne(list, got, o, g) {
  let l = list.filter(x => (!o.who || (o.who === 'new' ? x.nw : x.w)) && (!o.wr || o.wr.includes(x.tr))), gg = got;
  if (o.wh) {
    if (!got) l = [];   // компания не ответила: без состава заказов выбранные товары не посчитать
    else {
      gg = new Map();
      for (const x of l) { const e = got.get(x.o); if (e) { const w = e.gx && e.gx[g]; gg.set(x.o, Object.assign({}, e, { s: w ? w.s : 0, q: w ? w.q : 0, fm: {} })); } }
      l = l.filter(x => { const e = gg.get(x.o); return !e || e.s > 0; });
    }
  }
  return Object.assign(agSum(l, l.length ? gg : null), { _b: [...agDoneBuyers(l, gg)] });
}
/* Итоги для целей со своими настройками: {цель: итоги} */
function agSumGoals(list, got, k) {
  const gt = {};
  for (const g of Object.keys(k.kx || {})) { const o = k.kx[g]; if (o.wh || o.who || o.wr) gt[g] = agSumOne(list, got, o, g); }
  return gt;
}
/* Итоги целей со сроком «неделя» или «свои даты» по отрезкам: {цель: [{f, t, tt}]} */
function agSumWins(list, got, k, mon, today) {
  const pw = {};
  for (const g of Object.keys(k.kx || {})) {
    const o = k.kx[g], ws = agWins(o, mon, today);
    if (ws) pw[g] = ws.map(w => ({ f: w[0], t: w[1], tt: agSumOne(list.filter(x => { const d = dayOf(x.t); return d >= w[0] && d <= w[1]; }), got, o, g) }));
  }
  return pw;
}
/* какие визиты нужны целям: {цель: {wr районы, ws отрезки}} для визитов (v) и доли визитов с заказом (c) */
function agVisQ(k, mon, today) {
  const out = {};
  for (const g of AG_KX_WRV) {
    const o = k.kx && k.kx[g];
    if (!o || (!o.wr && !o.pd)) continue;
    out[g] = {};
    if (o.wr) out[g].wr = o.wr;
    if (o.pd) out[g].ws = agWins(o, mon, today);
  }
  return out;
}
/* районы целей: {цель: [районы]} только для визитов (v, c) и есть ли районы у целей по заказам */
const agWrAny = k => Object.values(k.kx || {}).some(x => x.wr);
const agWrIds = k => [...new Set(Object.values(k.kx || {}).flatMap(x => x.wr || []))];
/* итоги по нескольким компаниям (агент площадки): суммы складываются, точка у двух компаний — одна */
function agJoinT(list) {
  const a = { n: 0, dn: 0, ds: 0, wn: 0, ws: 0, cn: 0, q: 0, wk: 0 }, s = new Set();
  for (const t of list) { for (const f of Object.keys(a)) a[f] += Number(t[f]) || 0; (t._b || []).forEach(b => s.add(b)); }
  a.akb = s.size;
  return a;
}
function agSumGoalsJoin(rows) {
  const gt = {};
  for (const g of new Set(rows.flatMap(r => Object.keys(r.gt || {})))) gt[g] = agJoinT(rows.map(r => r.gt && r.gt[g]).filter(Boolean));
  return gt;
}
function agSumWinsJoin(rows) {
  const pw = {};
  for (const g of new Set(rows.flatMap(r => Object.keys(r.pw || {})))) {
    const ws = (rows.find(r => r.pw && r.pw[g]) || {}).pw[g];
    pw[g] = ws.map((w, i) => ({ f: w.f, t: w.t, tt: agJoinT(rows.map(r => r.pw && r.pw[g] && r.pw[g][i] && r.pw[g][i].tt).filter(Boolean)) }));
  }
  return pw;
}
/* Деньги, которые агент принял у покупателей в счёт долга: у компании agc:<ключ агента> = {id, n, cash, rows}; agcx — список ключей.
   Наличные лежат у агента, пока продавец не запишет «Получил от агента». */
const AGK_RE = /^(a[a-z0-9]{3,10}|[ou]\d{1,15})$/, AGC_KEEP = 100, AGC_SHOW = 20;
const agEarn = (ds, pct) => Math.round((Number(ds) || 0) * (Number(pct) || 0) / 100);
/* Место человека в команде по заработку за месяц (процент и бонусы): list [{id, earn}] — включённые люди одной роли.
   {pl, n}: pl — место (у равных одно место), 0 — пока ни у кого нет заработка; null — человека в списке нет. Чужие суммы наружу не уходят. */
function teamRank(list, id) {
  const me = list.find(x => x.id === id);
  if (!me) return null;
  const e = x => Number(x.earn) || 0, top = list.reduce((a, x) => Math.max(a, e(x)), 0);
  return { pl: top > 0 ? 1 + list.filter(x => e(x) > e(me)).length : 0, n: list.length };
}
/* «Новые заказы»: заказы по звонку, которые доставщик записал заранее. Не больше CALL_MAX записей у доставщика, дата не дальше CALL_DAYS вперёд;
   CALL_CHARS ограничивает весь список одного доставщика, чтобы он умещался в одно значение хранилища (128 КиБ). */
const CALL_MAX = 50, CALL_DAYS = 30, CALL_NOTE = 200, CALL_CHARS = 55000, CALL_ID = /^q[a-z0-9]{7}$/;
const TRASH_MAX = 500, TRASH_ID = /^x[a-z0-9]{7}$/;   // корзина: не больше записей, вид номера записи
const validCid = c => typeof c === 'string' && /^k[a-z0-9]{3,9}$/.test(c);
const validTok = t => typeof t === 'string' && /^[a-z0-9]{6,12}$/.test(t);
/* Доставщик с телефоном и без секретов: ссылку-приглашение продавец получает отдельно. */
/* Срок сдачи наличных, дней: 0 — до конца дня приёма, −1 — без срока. Не задан — по умолчанию в тот же день. */
const DL_DEF = 0, DL_MAX = 30;
const crDl = c => { const v = c && c.dl; return Number.isInteger(v) && v >= -1 && v <= DL_MAX ? v : DL_DEF; };
/* На сколько дней просрочена сдача наличных (0 — вовремя или срока нет). cs — когда принят самый старый несданный рубль. */
function crLate(c, now) {
  const dl = crDl(c);
  if (dl < 0 || !((Number(c && c.cash) || 0) > 0) || !c.cs) return 0;
  const a = Date.parse(dayOf(c.cs) + 'T00:00:00Z'), b = Date.parse(dayOf(new Date(now).toISOString()) + 'T00:00:00Z');
  return Math.max(0, Math.round((b - a) / 86400000) - dl);
}
/* Открытый вопрос по сдаче: продавец записал сдачу (или её отмену), доставщик ещё не сказал «Верно» и вопрос не закрыт. */
const hOpen = r => (r.k === 'out' || r.k === 'ox') && (r.cf === 'wait' || r.cf === 'no' || r.cf === 'na') && !r.hr && !r.ox;
/* Сколько записей о сдаче ждут ответа самого доставщика: ещё не ответил или сообщение не дошло. */
const crAsk = c => ((c && c.hwt) || []).length + (Number(c && c.hna) || 0);
/* Сколько записей о сдаче требуют внимания: «Не так», не дошло, или нет ответа больше суток. */
const crHf = (c, now) => (Number(c && c.hfl) || 0) + ((c && c.hwt) || []).filter(t => now - Date.parse(t) > CF_LATE).length;
/* С какого времени деньги на руках: сданные деньги закрывают самые старые поступления, поэтому остаток набирается из самых новых.
   Отменённая оплата долга убирает своё поступление. Строки кассы обрезаются: если остаток не набрался, берём самое старое известное поступление. */
function cashSince(rows, cash) {
  if (!(cash > 0)) return '';
  const vs = [];
  let need = cash, last = '';
  for (let i = rows.length - 1; i >= 0 && need > 0; i--) {
    const r = rows[i];
    if (r.k === 'rv' && r.du || r.k === 'vs' && r.o || r.k === 'pc' && r.o && r.d < 0) { vs.push(r); continue; }
    if (r.k === 'pc') { need -= Number(r.d) || 0; last = r.t; continue; }   // оплату заказа сменили на наличные: деньги пришли на руки
    if (r.k !== 'in') continue;
    const vi = r.du ? vs.findIndex(v => v.du === r.du && v.a === r.a) : r.o ? vs.findIndex(v => v.o === r.o) : -1;
    if (vi >= 0) { vs.splice(vi, 1); continue; }
    need -= Number(r.a) || 0; last = r.t;
  }
  if (need > 0) { const f = rows.find(r => r.k === 'in'); return f ? f.t : ''; }
  return last;
}
/* Стирание продажи, деньги которой уже сданы продавцу: какие записи о сдаче уйдут вместе с ней. Берутся сдачи, сделанные после поступления денег
   по этому заказу, от самых старых, не больше need. Сдача целиком уходит или уменьшается на часть; уже отменённые сдачи (ox) не трогаются. */
function handPlan(rows, oid, need) {
  const inr = rows.find(r => r.k === 'in' && r.o === oid), thr = inr ? Number(inr.n) || 0 : 0;
  const drop = new Set(), cut = new Map();
  let total = 0;
  for (const r of rows) {
    if (total >= need) break;
    if (r.k !== 'out' || r.ox || r.n <= thr) continue;
    const a = Number(r.a) || 0, x = Math.min(a, need - total);
    if (!(x > 0)) continue;
    total += x;
    if (x === a) drop.add(r.n); else cut.set(r.n, x);
  }
  return total > 0 ? { drop, cut, total } : null;
}
const handApply = (rows, hp) => rows.filter(r => !(hp.drop.has(r.n) || (r.k === 'hr' && hp.drop.has(r.of))))
  .map(r => hp.cut.has(r.n) ? Object.assign({}, r, { a: r.a - hp.cut.get(r.n), d: r.d + hp.cut.get(r.n) }) : r);
/* Сохраняет кассу доставщика: старые строки обрезаются (открытые вопросы по сдаче остаются), пересчитывается «с какого времени деньги на руках» и счётчики вопросов по сдаче. */
function crSave(c, lg) {
  if (lg.rows.length > CC_KEEP) { const cut = lg.rows.length - CC_KEEP; lg.rows = lg.rows.slice(0, cut).filter(hOpen).slice(-100).concat(lg.rows.slice(cut)); }
  c.cs = cashSince(lg.rows, Number(c.cash) || 0);
  c.hfl = lg.rows.filter(r => hOpen(r) && r.cf !== 'wait').length;
  c.hwt = lg.rows.filter(r => hOpen(r) && r.cf === 'wait').map(r => r.t);
  c.hna = lg.rows.filter(r => hOpen(r) && r.cf === 'na').length;
  return { ['cc:' + c.id]: lg, ['cr:' + c.id]: c };
}
/* процент доставщика с выданной суммы месяца (продажи на месте входят, отменённые нет) */
const crPct = c => Math.min(AG_PCT_MAX, Math.max(0, Number(c && c.pct) || 0));
const crPub = c => ({ id: c.id, name: c.name, phone: c.phone || '', joined: !!c.uid, on: c.on !== false, credit: c.credit !== false, dm: crDm(c), cash: Number(c.cash) || 0, lim: Number(c.lim) || 0, nvn: (c.nv || []).length, nva: (c.nv || []).reduce((t, x) => t + (Number(x.a) || 0), 0), dl: crDl(c), cs: c.cs || '', late: crLate(c, Date.now()), hf: crHf(c, Date.now()), hw: (c.hwt || []).length, since: c.since, kg: c.kg || {}, pct: crPct(c) });
/* Текст сообщения доставщику: продавец записал сдачу денег или отменил её. */
function handText(r) {
  return biL(() => {
    const by = r.bn ? L(' Записал: ', ' Yozgan: ') + r.bn + '.' : '';
    return r.k === 'ox'
      ? L('↩️ Продавец отменил вашу сдачу ' + money(r.a) + '. Причина: ' + (r.why || '') + '.' + by + '\nНа руках теперь ' + money(r.left) + '.\n\nВсё верно?',
        '↩️ Sotuvchi ' + money(r.a) + ' topshirishingizni bekor qildi. Sabab: ' + (r.why || '') + '.' + by + '\nHozir qoʻlingizda ' + money(r.left) + '.\n\nHammasi toʻgʻrimi?')
      : L('📥 Продавец записал: вы сдали ' + money(r.a) + '.' + by + '\nОстаток на руках: ' + money(r.left) + '.\n\nВсё верно?',
        '📥 Sotuvchi yozdi: siz ' + money(r.a) + ' topshirdingiz.' + by + '\nQoʻlingizdagi qoldiq: ' + money(r.left) + '.\n\nHammasi toʻgʻrimi?');
  });
}
const handDesc = r => (r.k === 'ox' ? L('отмена сдачи ', 'topshirishni bekor qilish ') : L('сдача ', 'topshirish ')) + money(r.a);
const dmy = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d.slice(8, 10) + '.' + d.slice(5, 7) + '.' + d.slice(0, 4) : '';
/* Как заплатил магазин при выдаче заказа. Не указано — наличные: так было, пока оплата при получении была единственной. null — данные неверны. */
/* ---------- возвратная тара и инвентарь ----------
   Залога нет: считаем только штуки у каждого магазина. Два вида: 't' тара, 'i' инвентарь.
   Товар с меткой ret ('t' или 'i') уходит магазину вместе с тарой или инвентарём.
   При выдаче доставщик (или продавец) пишет, сколько оставил и сколько пустых забрал: pay.tr = { t: [оставил, забрал], i: [оставил, забрал] }.
   Остаток магазина лежит в tb:<uid>: { t, i, ft, fi (с какого времени тара лежит у магазина без возврата), at, log }; список таких магазинов в tbx.
   Остаток не уходит ниже нуля: в заказе (o.trd) хранится то, на сколько он изменился на самом деле, чтобы отмена продажи вернула ровно это. */
const TR_KINDS = ['t', 'i'];
const TR_MAX = 100000, TR_LOG = 60, TR_LATE = 14, TR_IDX = 5000;
const trN = x => { x = Number(x); return Number.isInteger(x) && x >= 0 && x <= TR_MAX ? x : 0; };
/* заметка доставщика к таре: вид тары своими словами (у каждого покупателя своя). Только текст для себя, на подсчёт не влияет. */
const TR_NOTE = 200;
const trNote = x => typeof x === 'string' ? x.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, TR_NOTE) : '';
/* Виды тары: продавец один раз заводит свои (ящик, бутыль, поддон…), каждый вид относится к таре или к инвентарю.
   Встроенные виды 't' («Тара») и 'i' («Инвентарь») есть всегда: старая тара, записанная до видов, лежит в них. Продавец может их переименовать. */
const TR_KN = 20, TR_KNAME = 40;
const trKid = x => typeof x === 'string' && /^[a-z0-9]{1,8}$/.test(x);
function trKinds(x) {
  const out = [{ id: 't', n: '', k: 't' }, { id: 'i', n: '', k: 'i' }];
  if (Array.isArray(x)) for (const e of x) {
    if (!e || !trKid(e.id)) continue;
    const n = trNote(e.n).slice(0, TR_KNAME), d = out.find(o => o.id === e.id);
    if (d) { d.n = n; if (e.off) d.off = 1; continue; }
    if (out.length >= TR_KN || !TR_KINDS.includes(e.k) || !n) continue;
    out.push(Object.assign({ id: e.id, n, k: e.k }, e.off ? { off: 1 } : {}));
  }
  return out;
}
const trKindOf = (ks, id) => (ks.find(x => x.id === id) || {}).k || (TR_KINDS.includes(id) ? id : '');
/* в заказе: { t: [оставил, забрал], i: [...], c?: { t: { вид: [оставил, забрал] }, i: {...} } }; c только если есть свои виды.
   С клиента приходит c: { вид: [оставил, забрал] } или по-старому t и i. */
function cleanTr(v, ks) {
  if (!v || typeof v !== 'object') return null;
  ks = ks || trKinds(null);
  const c = { t: {}, i: {} };
  let any = false;
  if (v.c && typeof v.c === 'object' && !Array.isArray(v.c)) {
    for (const id of Object.keys(v.c).slice(0, TR_KN * 2)) {
      const k = trKid(id) ? trKindOf(ks, id) : '';
      if (!k) continue;
      const a = Array.isArray(v.c[id]) ? v.c[id] : [], l = trN(a[0]), b = trN(a[1]);
      if (l || b) { c[k][id] = [l, b]; any = true; }
    }
  } else for (const k of TR_KINDS) {
    const a = Array.isArray(v[k]) ? v[k] : [], l = trN(a[0]), b = trN(a[1]);
    if (l || b) { c[k][k] = [l, b]; any = true; }
  }
  const out = {};
  for (const k of TR_KINDS) {
    const ls = Object.values(c[k]);
    out[k] = [Math.min(TR_MAX, ls.reduce((s, a) => s + a[0], 0)), Math.min(TR_MAX, ls.reduce((s, a) => s + a[1], 0))];
  }
  if (TR_KINDS.some(k => Object.keys(c[k]).some(id => id !== k))) out.c = c;   // только встроенные виды — запись как раньше
  const n = trNote(v.n);
  if (n) { out.n = n; any = true; }
  return any ? out : null;
}
/* строки заказа по видам: { t: { вид: [оставил, забрал] }, i: {...} } (у старых заказов — встроенные виды) */
const trLines = tr => {
  if (tr && tr.c) return tr.c;
  const c = { t: {}, i: {} };
  if (tr) for (const k of TR_KINDS) if (Array.isArray(tr[k]) && (tr[k][0] || tr[k][1])) c[k][k] = [trN(tr[k][0]), trN(tr[k][1])];
  return c;
};
const trEmpty = () => ({ t: 0, i: 0, ft: '', fi: '', at: '', n: '', c: { t: {}, i: {} }, log: [] });
/* снять cnt штук: сначала с вида first, потом со встроенного, потом с остальных. Возвращает { вид: -сколько } */
function trCSub(m, first, k, cnt) {
  const d = {};
  const order = [first, k, ...Object.keys(m).sort()].filter((x, j, a) => a.indexOf(x) === j);
  for (const id of order) {
    if (cnt <= 0) break;
    const have = m[id] || 0, take = Math.min(have, cnt);
    if (!take) continue;
    if (have - take) m[id] = have - take; else delete m[id];
    d[id] = (d[id] || 0) - take; cnt -= take;
  }
  return d;
}
const trCSum = m => Object.values(m).reduce((s, x) => s + x, 0);
function trNorm(x) {
  const b = trEmpty();
  if (x && typeof x === 'object') {
    b.t = trN(x.t); b.i = trN(x.i);
    b.ft = typeof x.ft === 'string' ? x.ft : ''; b.fi = typeof x.fi === 'string' ? x.fi : '';
    b.at = typeof x.at === 'string' ? x.at : '';
    b.n = trNote(x.n);   // последняя заметка (до видов тары)
    for (const k of TR_KINDS) {
      const src = x.c && x.c[k] && typeof x.c[k] === 'object' ? x.c[k] : {};
      for (const id of Object.keys(src)) { const v = trN(src[id]); if (trKid(id) && v > 0) b.c[k][id] = v; }
      // остаток по видам всегда сходится с общим числом: разница — во встроенном виде (так старая тара попадает в «Тару» и «Инвентарь»)
      const sum = trCSum(b.c[k]);
      if (sum < b[k]) b.c[k][k] = (b.c[k][k] || 0) + (b[k] - sum);
      else if (sum > b[k]) trCSub(b.c[k], k, k, sum - b[k]);
    }
    b.log = Array.isArray(x.log) ? x.log.slice(0, TR_LOG) : [];
  }
  return b;
}
/* остаток по видам одним списком { вид: штук } — отдаётся, только если есть свои виды (иначе хватает t и i) */
const trCFlat = b => { const o = {}; let own = false; for (const k of TR_KINDS) for (const id of Object.keys(b.c[k])) { o[id] = b.c[k][id]; if (id !== k) own = true; } return own ? o : null; };
/* сколько дней тара этого вида лежит у магазина без возврата (0, если её нет) */
const trDays = (b, k, now) => { const f = b['f' + k], t = Date.parse(f || ''); return b[k] > 0 && Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 86400000)) : 0; };
/* меняет остаток на d штук; back — сколько пустых вернули (возврат сбрасывает «давно не возвращает»). Возвращает, на сколько остаток изменился на самом деле. */
function trMove(b, k, d, back, nowIso) {
  const v0 = b[k], v1 = Math.max(0, Math.min(TR_MAX, v0 + d));
  b[k] = v1;
  if (v1 === 0) b['f' + k] = '';
  else if (v0 === 0 || back > 0 || !b['f' + k]) b['f' + k] = nowIso;
  return v1 - v0;
}
/* ставит запись заказа (строки по видам) на остаток b. Отдаёт, на сколько изменилось: trd — по таре и инвентарю, trv — по видам */
function trDo(b, tr, nowIso) {
  const c = trLines(tr), trd = {}, trv = { t: {}, i: {} };
  for (const k of TR_KINDS) {
    const m = b.c[k], ids = Object.keys(c[k]);
    let back = 0;
    for (const id of ids) {   // сначала то, что оставили
      const net = c[k][id][0] - c[k][id][1];
      back += c[k][id][1];
      if (net > 0) { const add = Math.min(net, TR_MAX - trCSum(m)); if (add) { m[id] = (m[id] || 0) + add; trv[k][id] = (trv[k][id] || 0) + add; } }
    }
    for (const id of ids) {   // потом то, что забрали
      const net = c[k][id][0] - c[k][id][1];
      if (net < 0) { const d = trCSub(m, id, k, -net); for (const x of Object.keys(d)) trv[k][x] = (trv[k][x] || 0) + d[x]; }
    }
    trd[k] = trMove(b, k, trCSum(m) - b[k], back, nowIso);
  }
  return { trd, trv };
}
/* снимает с остатка то, что поставил заказ o (o.trv; у старых заказов только o.trd — по встроенным видам) */
function trUndo(b, o, nowIso) {
  for (const k of TR_KINDS) {
    const m = b.c[k], rv = o.trv && o.trv[k] ? o.trv[k] : { [k]: Number(o.trd && o.trd[k]) || 0 };
    for (const id of Object.keys(rv)) {
      const d = Number(rv[id]) || 0;
      if (d > 0) trCSub(m, id, k, d);
      else if (d < 0) { const add = Math.min(-d, TR_MAX - trCSum(m)); if (add) m[id] = (m[id] || 0) + add; }
    }
    trMove(b, k, trCSum(m) - b[k], 0, nowIso);
  }
}
function cleanPay(p, total, today) {
  if (p === undefined || p === null) return { m: 'cash' };
  if (typeof p !== 'object') return null;
  const m = p.m === undefined ? 'cash' : p.m;
  if (PAY_M.includes(m)) return { m };
  if (m !== 'credit') return null;
  const days = Number(p.days);
  if (!Number.isInteger(days) || days < 1 || days > CREDIT_MAX_DAYS) return null;
  const r = { m: 'credit', days, due: addDays(today, days) };
  if (p.paid !== undefined && p.paid !== null && p.paid !== '' && Number(p.paid) !== 0) {
    const paid = Number(p.paid);
    // если оплачена вся сумма, это обычная оплата, а не долг
    if (!Number.isInteger(paid) || paid < 0 || paid >= total || !PAY_M.includes(p.pm)) return null;
    r.paid = paid; r.pm = p.pm;
  }
  return r;
}
/* Долг и непогашенные выдачи по журналу. all — все записи журнала (нужны, чтобы увидеть отмены, которые лежат в хвосте). */
function lgState(rows, base, all) {
  const voided = new Set((all || rows).filter(r => r.k === 'rv').map(r => r.of));
  const net = rows.filter(r => r.k !== 'rv' && r.k !== 'rs' && r.k !== 'ac' && !voided.has(r.n));
  let bal = base ? base.d : 0, paid = base && base.d < 0 ? -base.d : 0;
  const queue = [];
  if (base && base.d > 0) queue.push({ ref: '', due: base.due || '', r: base.d });
  for (const r of net) {
    bal += r.d;
    if (r.k === 'ch') queue.push({ ref: r.ref || '', due: r.due || '', r: r.d });
    else paid -= r.d;
  }
  for (const q of queue) { const t = Math.min(q.r, paid); q.r -= t; paid -= t; }
  return { bal, open: queue.filter(q => q.r > 0) };
}
/* Какие из заказов ids уже погашены. Платежи гасят долги по очереди, старые первыми (как в lgState), поэтому заказ погашен, если его запись о долге есть в журнале и в очереди открытых её нет.
   Если записи о заказе нет (она ушла в base), он погашен только когда у покупателя вообще нет долга. Пустой журнал ничего не говорит: такой заказ не считается погашенным. Отменённый платёж (rv) долг возвращает: lgState его не учитывает. */
function lgClosed(lg, ids) {
  const out = new Set();
  if (!lg || !Array.isArray(lg.rows) || (!lg.rows.length && !lg.base)) return out;
  const st = lgState(lg.rows, lg.base), open = new Set(st.open.map(q => q.ref));
  const live = new Set(lg.rows.filter(r => r.k === 'ch' && r.ref).map(r => r.ref));
  ids.forEach(id => {
    if (live.has(id)) { if (!open.has(id)) out.add(id); }
    else if (st.bal <= 0) out.add(id);
  });
  return out;
}
/* Сколько ещё не оплачено по каждому заказу ids (в долг): Map id → остаток долга. Платежи гасят долги по очереди, старые первыми (как в lgState).
   Заказ без живой записи о долге (отменена или ушла в архив журнала) в Map не попадает. */
function lgOwe(lg, ids) {
  const out = new Map();
  if (!lg || !Array.isArray(lg.rows)) return out;
  const st = lgState(lg.rows, lg.base, lg.rows);
  const voided = new Set(lg.rows.filter(r => r.k === 'rv').map(r => r.of));
  const live = new Set(lg.rows.filter(r => r.k === 'ch' && r.ref && !voided.has(r.n)).map(r => r.ref));
  ids.forEach(id => { if (live.has(id)) out.set(id, st.open.filter(q => q.ref === id).reduce((a, q) => a + q.r, 0)); });
  return out;
}
/* Когда срок и сколько просрочено на день today. */
function lgDue(open, today) {
  let over = 0, days = 0;
  const day = d => Date.parse(d + 'T00:00:00Z');
  for (const q of open || []) if (q.due && q.due < today) { over += q.r; days = Math.max(days, Math.round((day(today) - day(q.due)) / 86400000)); }
  const dues = (open || []).map(q => q.due).filter(Boolean).sort();
  return { due: dues[0] || '', over, days };
}
/* Когда записей больше LG_MAX, старые уходят в base: остаток долга по ним и самый ранний срок. */
/* Записи, которым магазин ещё не ответил (cf «wait»), отметил «не так» («no») или которые до него не дошли («na»), и которые продавец не закрыл
   и не отменил. Записи одного заказа (общий g) считаются за одну. fl — спорные, cwt — время каждой записи, ждущей ответа, first — позиция первой из них. */
function lgPend(rows) {
  const gone = new Set(), fl = new Set(), na = new Set(), cw = new Map();
  rows.forEach(r => { if (r.k === 'rv' || r.k === 'rs') gone.add(r.of); });
  let first = -1;
  rows.forEach((r, i) => {
    if (!isCf(r) || !r.cf || r.cf === 'ok' || r.cf === 'nt' || gone.has(r.n)) return;   // nt — покупатель без Telegram: подтвердить некому, обычный долг
    if (first < 0) first = i;
    const g = r.g || r.n;
    if (r.cf === 'wait') { if (!cw.has(g) || r.t < cw.get(g)) cw.set(g, r.t); } else { fl.add(g); if (r.cf === 'na') na.add(g); }
  });
  return { fl: fl.size, na: na.size, cwt: [...cw.values()].sort().slice(0, 50), first };
}
/* Сколько записей магазина требуют внимания продавца сейчас: спорные и те, на которые магазин молчит дольше суток. */
const lgFlags = (h, now) => isVu(h.uid) ? 0 : (h.fl || 0) + (h.cwt || []).filter(t => now - Date.parse(t) > CF_LATE).length;   // покупатель без Telegram не может подтвердить: его записи не спорные
/* Покупатель без Telegram (записан на месте): вопрос «Всё верно?» ему не уходит, поэтому его записи сразу обычные (cf «nt»), а не ждут ответа и не спорные. */
const lgNoTg = (uid, rows) => { if (isVu(uid)) rows.forEach(r => { if (isCf(r) && (r.cf === 'wait' || r.cf === 'na')) r.cf = 'nt'; }); return rows; };
function lgFold(rows, base) {
  if (rows.length <= LG_MAX) return { rows, base };
  let cut = rows.length - LG_MAX + LG_FOLD;
  // спорные записи остаются в журнале, пока он не вырос в полтора раза
  const pd = lgPend(rows);
  if (pd.first >= 0 && pd.first < cut && rows.length <= LG_MAX * 1.6) cut = pd.first;
  if (cut <= 0) return { rows, base };
  const s = lgState(rows.slice(0, cut), base, rows);
  return { rows: rows.slice(cut), base: { d: s.bal, due: s.open.map(q => q.due).filter(Boolean).sort()[0] || '' } };
}
const debtRow = (h, today) => Object.assign({ uid: h.uid, name: h.name || '', org: h.org || '', phone: h.phone || '', addr: h.addr || '', bal: h.bal, fl: lgFlags(h, Date.now()), wt: isVu(h.uid) ? 0 : (h.cwt || []).length }, lgDue(h.open, today));
/* Оплата заказа простым текстом для Excel. */
function payPlain(pay) {
  if (!pay) return '';
  if (pay.m !== 'credit') return payX(pay.m);
  return (pay.paid ? payX(pay.pm) + ' ' + pay.paid + ' + ' : '') + L('В долг до ' + dmy(pay.due), 'Qarzga ' + dmy(pay.due) + ' gacha');
}
function payLine(pay) {
  if (!pay) return '';
  const pn = k => L(PAY_RU[k], PAY_UZ[k]);
  if (pay.m !== 'credit') return L('Оплата: ', 'Toʻlov: ') + pn(pay.m);
  return L('Оплата: ', 'Toʻlov: ') + (pay.paid ? pn(pay.pm) + ' ' + money(pay.paid) + ' + ' : '') + L(pn('credit') + ' до ' + dmy(pay.due), pn('credit') + ' ' + dmy(pay.due) + ' gacha');
}
/* Утреннее сообщение продавцу: у кого просрочен долг. late — строки debtRow только с просрочкой, самые давние первыми. */
const MORNING_ROWS = 10;
function morningText(shopName, late) {
  return biL(() => {
    const over = late.reduce((t, x) => t + (Number(x.over) || 0), 0);
    const lines = late.slice(0, MORNING_ROWS).map((x, i) => (i + 1) + '. ' + cleanStr(x.name || x.org || ('ID ' + x.uid), 40) + ': ' + money(x.over) + ', ' + x.days + L(' дн.', ' kun'));
    return '⏰ ' + cleanStr(shopName || '', 60) + L(': просрочка на сегодня\nПокупателей: ', ': bugungi kechikishlar\nXaridorlar: ') + late.length + L(', просрочено ', ', muddati oʻtgan ') + money(over) + '\n\n' + lines.join('\n')
      + (late.length > MORNING_ROWS ? L('\nи ещё ', '\nva yana ') + (late.length - MORNING_ROWS) : '');
  });
}
function debtLine(h, today) {
  if (!h || !(h.bal > 0)) return '';
  const d = lgDue(h.open, today);
  return L('⚠️ Долг покупателя: ', '⚠️ Xaridor qarzi: ') + money(h.bal) + (d.days ? L(', просрочка ' + d.days + ' дн.', ', kechikish ' + d.days + ' kun') : d.due ? L(', срок ', ', muddat ') + dmy(d.due) : '');
}
/* Напоминание магазину. ords — состав заказов {номер: заказ}; по каждому неоплаченному заказу пишем дату, товары, сумму и остаток.
   Если текст не влезает в одно сообщение Telegram, заказов и позиций показываем меньше. */
const REMIND_STEPS = [[5, 8], [3, 3], [3, 0], [1, 0]];
const PAY_NAME2 = { cash: ['наличные', 'naqd'], card: ['карта', 'karta'], bank: ['перечисление', 'oʻtkazma'] };
const payN2 = m => PAY_NAME2[m] ? L(PAY_NAME2[m][0], PAY_NAME2[m][1]) : '';
/* Сообщение магазину, когда продавец или доставщик записал оплату долга. h — заголовок долга после записи, a — сумма, m — способ. */
function debtPayText(h, a, m, shop) {
  setLang(h.lang === 'uz' ? 'uz' : 'ru');
  const name = shop.name || DEFAULT.shop.name, pn = PAY_NAME2[m] ? ' (' + L(PAY_NAME2[m][0], PAY_NAME2[m][1]) + ')' : '';
  const head = L('✅ ' + name + ': принята оплата ' + money(a) + pn + '.', '✅ ' + name + ': toʻlov qabul qilindi: ' + money(a) + pn + '.');
  const bal = Number(h.bal) || 0;
  const tail = bal > 0 ? L('\nОстаток долга: ', '\nQarz qoldigʻi: ') + money(bal)
    : L('\nДолг погашен, спасибо!', '\nQarz toʻlandi, rahmat!') + (bal < 0 ? L(' Переплата (аванс): ', ' Ortiqcha toʻlov (avans): ') + money(-bal) : '');
  return head + tail;
}
/* Что записано, одной строкой для продавца и доставщика. */
function rowDesc(rows) {
  const ac = rows.find(r => r.k === 'ac');
  if (ac) {
    const cb = Number(ac.cb) || 0;
    return L('акт сверки ' + (ac.f ? 'с ' + dmy(ac.f) + ' ' : '') + 'по ' + dmy(ac.e) + ', ' + (cb > 0 ? 'долг ' + money(cb) : cb < 0 ? 'переплата ' + money(-cb) : 'долга нет'),
      'solishtirma dalolatnoma ' + (ac.f ? dmy(ac.f) + ' dan ' : '') + dmy(ac.e) + ' gacha, ' + (cb > 0 ? 'qarz ' + money(cb) : cb < 0 ? 'ortiqcha toʻlov ' + money(-cb) : 'qarz yoʻq'));
  }
  const ch = rows.find(r => r.k === 'ch'), p = rows.find(r => r.k === 'pay');
  if (ch) return L('заказ ' + ch.ref + ' в долг на ' + money(ch.a) + (ch.due ? ' до ' + dmy(ch.due) : '') + (p ? ', сразу оплачено ' + money(p.a) : ''),
    'buyurtma ' + ch.ref + ' qarzga ' + money(ch.a) + (ch.due ? ', muddat ' + dmy(ch.due) : '') + (p ? ', darhol toʻlangan ' + money(p.a) : ''));
  return p ? L('оплата долга ', 'qarz toʻlovi ') + money(p.a) + (PAY_NAME2[p.m] ? ' (' + payN2(p.m) + ')' : '') : '';
}
/* Сообщение магазину с просьбой подтвердить запись: выдачу в долг или принятую оплату. h — заголовок долга, rows — записи одного заказа или одна оплата. */
function confirmText(h, rows, shop) {
  const ch = rows.find(r => r.k === 'ch'), p = rows.find(r => r.k === 'pay'), who = (rows.find(r => r.bn) || {}).bn || '';
  let text;
  if (ch) {
    setLang(h.lang === 'uz' ? 'uz' : 'ru');
    const name = shop.name || DEFAULT.shop.name;
    text = L('📒 ' + name + ': заказ ' + ch.ref + ' выдан вам в долг на ' + money(ch.a) + (ch.due ? ' до ' + dmy(ch.due) : '') + '.',
      '📒 ' + name + ': ' + ch.ref + ' buyurtma sizga qarzga berildi: ' + money(ch.a) + (ch.due ? ', muddat ' + dmy(ch.due) : '') + '.');
    if (p) text += '\n' + L('Сразу оплачено: ', 'Darhol toʻlandi: ') + money(p.a) + (PAY_NAME2[p.m] ? ' (' + L(PAY_NAME2[p.m][0], PAY_NAME2[p.m][1]) + ')' : '') + '.';
  } else text = debtPayText(h, p.a, p.m, shop);
  setLang(h.lang === 'uz' ? 'uz' : 'ru');
  return text + (who ? '\n' + L('Принял: ', 'Qabul qildi: ') + who : '') + '\n\n' + L('Всё верно?', 'Hammasi toʻgʻrimi?');
}
/* Акт сверки: выписка по расчётам магазина за период. Магазин получает её в Telegram и отвечает «Верно» или «Не так».
   Запись об акте лежит в журнале долга (k «ac», сумма 0, долг не меняет), чтобы «Не так» попадало в спорные так же, как по обычным записям. */
const ACT_PER = ['this', 'prev', 'all'], ACT_PART = 3800, ACT_MAX_MSG = 6, ACT_ITEMS = 25;
/* Записи, на которые магазин отвечает «Верно» или «Не так»: выдача в долг, оплата и акт сверки. */
const isCf = r => r.k === 'ch' || r.k === 'pay' || r.k === 'ac';
/* Границы периода по дню today (YYYY-MM-DD): f — первый день (пусто — с начала записей), e — последний. */
function actPeriod(per, today) {
  if (per === 'all') return { f: '', e: today };
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  if (per === 'this') return { f: today.slice(0, 7) + '-01', e: today };
  const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1, p2 = n => (n < 10 ? '0' : '') + n;
  return { f: py + '-' + p2(pm) + '-01', e: py + '-' + p2(pm) + '-' + p2(new Date(Date.UTC(py, pm, 0)).getUTCDate()) };
}
/* Текст акта сверки по журналу lg. Возвращает { parts, f, e, ob, cb, n } или { empty }, или { long }.
   ords — состав заказов {номер: заказ}. Если текст не влезает в ACT_MAX_MSG сообщений, состав заказов убирается; если и так много — long. */
function actBuild(h, lg, per, today, ords, shop) {
  const { f, e } = actPeriod(per, today);
  const voided = new Set(lg.rows.filter(r => r.k === 'rv').map(r => r.of));
  const net = lg.rows.filter(r => (r.k === 'ch' || r.k === 'pay') && !voided.has(r.n));
  const day = r => dayOf(r.t);
  const before = f ? net.filter(r => day(r) < f) : [];
  const inside = net.filter(r => (!f || day(r) >= f) && day(r) <= e);
  const ob = (lg.base ? lg.base.d : 0) + before.reduce((t, r) => t + (Number(r.d) || 0), 0);
  const cb = ob + inside.reduce((t, r) => t + (Number(r.d) || 0), 0);
  if (!inside.length && ob === 0) return { empty: true };
  // период начинается раньше, чем помнит журнал: прежние записи свёрнуты в один остаток
  const early = !!lg.base && (!f || !lg.rows.length || f <= day(lg.rows[0]));
  const uz = h.lang === 'uz';
  setLang(uz ? 'uz' : 'ru');
  const bal = v => v < 0 ? '−' + money(-v) + L(' (переплата)', ' (ortiqcha toʻlov)') : money(v);
  const who = [h.org, h.name].filter(Boolean).map(s => cleanStr(s, 60)).join(' · ');
  const build = compact => {
    const blocks = [];
    blocks.push(L('📄 Акт сверки', '📄 Hisob-kitoblarni solishtirish dalolatnomasi') + ' — ' + cleanStr(shop.name || DEFAULT.shop.name, 60)
      + (who ? '\n' + L('Покупатель: ', 'Xaridor: ') + who : '')
      + '\n' + L('Период: ', 'Davr: ') + (f ? dmy(f) : L('с начала записей', 'yozuvlar boshidan')) + ' – ' + dmy(e));
    blocks.push((early ? L('Остаток на начало записей: ', 'Yozuvlar boshidagi qoldiq: ') : L('Остаток на ', 'Qoldiq ') + (f ? dmy(f) : L('начало', 'boshida')) + ': ') + bal(ob)
      + (early ? '\n' + L('Более ранние записи объединены в этот остаток.', 'Oldingi yozuvlar shu qoldiqqa birlashtirilgan.') : ''));
    let add = 0, paid = 0;
    for (const r of inside) {
      const a = Math.abs(Number(r.d) || 0);
      if (r.k === 'ch') {
        add += a;
        const o = r.ref ? (ords || {})[r.ref] : null;
        const items = !compact && o && Array.isArray(o.items) ? o.items : [];
        const lines = items.slice(0, ACT_ITEMS).map(it => '• ' + cleanStr(uz ? (it.uz || it.name) : it.name, 60) + (weightLabel(it) ? ' (' + weightLabel(it) + ')' : '') + ' × ' + qtyN(Number(it.qty) || 0));
        if (items.length > ACT_ITEMS) lines.push(L('…и ещё ' + (items.length - ACT_ITEMS) + ' поз.', '…yana ' + (items.length - ACT_ITEMS) + ' ta'));
        blocks.push(dmy(day(r)) + ' · ' + L('Заказ ', 'Buyurtma ') + (r.ref || '—') + (lines.length ? '\n' + lines.join('\n') : '')
          + '\n' + L('В долг: +', 'Qarzga: +') + money(a) + (r.due ? ' (' + L('срок ', 'muddat ') + dmy(r.due) + ')' : ''));
      } else {
        paid += a;
        const pn = PAY_NAME2[r.m] ? ' (' + L(PAY_NAME2[r.m][0], PAY_NAME2[r.m][1]) + ')' : '';
        blocks.push(dmy(day(r)) + ' · ' + L('Оплата', 'Toʻlov') + pn + '\n−' + money(a));
      }
    }
    if (!inside.length) blocks.push(L('За период записей нет.', 'Davr uchun yozuvlar yoʻq.'));
    else blocks.push(L('Итого за период: в долг +', 'Davr boʻyicha jami: qarzga +') + money(add) + L(', оплачено −', ', toʻlangan −') + money(paid));
    blocks.push((cb > 0 ? L('Долг на ', 'Qarz ') + dmy(e) + ': ' + money(cb) : cb < 0 ? L('Переплата (аванс) на ', 'Ortiqcha toʻlov (avans) ') + dmy(e) + ': ' + money(-cb) : L('На ', '') + dmy(e) + L(' долга нет', ' sanasida qarz yoʻq'))
      + '\n\n' + L('Всё верно?', 'Hammasi toʻgʻrimi?'));
    // сообщения: блоки подряд, пока влезает; слишком длинный блок режется
    const parts = [];
    let cur = '';
    for (let b of blocks) {
      if (b.length > ACT_PART) b = b.slice(0, ACT_PART - 1) + '…';
      if (cur && cur.length + 2 + b.length > ACT_PART) { parts.push(cur); cur = b; } else cur = cur ? cur + '\n\n' + b : b;
    }
    if (cur) parts.push(cur);
    return parts;
  };
  let parts = build(false), compact = false;
  if (parts.length > ACT_MAX_MSG) { parts = build(true); compact = true; }
  if (parts.length > ACT_MAX_MSG) return { long: true };
  const head = L('📄 Акт сверки', '📄 Dalolatnoma');
  if (parts.length > 1) parts = parts.map((p, i) => i ? head + ' · ' + (i + 1) + '/' + parts.length + '\n\n' + p : p.replace('\n', ' (1/' + parts.length + ')\n'));
  return { parts, f, e, ob, cb, n: inside.length, compact };
}
function debtRemindText(h, shop, today, ords) {
  setLang(h.lang === 'uz' ? 'uz' : 'ru');
  const d = lgDue(h.open, today);
  const name = shop.name || DEFAULT.shop.name;
  const contact = (shop.telegram ? '@' + shop.telegram : '') + (shop.phone ? (shop.telegram ? ', ' : '') + shop.phone : '');
  const late = d.days ? L(' (просрочка ' + d.days + ' дн.)', ' (' + d.days + ' kun kechikdi)') : '';
  const head = L('🔔 ' + name + ': напоминание об оплате.\nДолг по заказам: ' + money(h.bal) + (d.due ? '\nСрок оплаты: ' + dmy(d.due) + late : ''),
    '🔔 ' + name + ': toʻlov eslatmasi.\nBuyurtmalar boʻyicha qarz: ' + money(h.bal) + (d.due ? '\nToʻlov muddati: ' + dmy(d.due) + late : ''));
  const tail = contact ? L('\nВопросы: ', '\nSavollar: ') + contact : '';
  const open = (Array.isArray(h.open) ? h.open : []).filter(q => q && q.r > 0), by = ords || {};
  const block = (q, maxItems) => {
    const o = q.ref ? by[q.ref] : null;
    if (!q.ref) return L('Прежние долги: ', 'Oldingi qarzlar: ') + money(q.r);
    if (!o) return q.ref + ' · ' + L('осталось ', 'qoldi ') + money(q.r) + (q.due ? ' · ' + L('срок ', 'muddat ') + dmy(q.due) : '');
    const items = Array.isArray(o.items) ? o.items : [];
    const lines = items.slice(0, maxItems).map(it => '• ' + (L(it.name, it.uz || it.name)) + (weightLabel(it) ? ' (' + weightLabel(it) + ')' : '') + ' × ' + qtyStr(it, it.qty));
    if (items.length > maxItems) lines.push(L('…и ещё ' + (items.length - maxItems) + ' поз.', '…yana ' + (items.length - maxItems) + ' ta'));
    const paidPart = o.total > q.r ? ', ' + L('осталось ', 'qoldi ') + money(q.r) : '';
    return o.id + ' · ' + dmy(dayOf(o.at)) + '\n' + (lines.length ? lines.join('\n') + '\n' : '')
      + L('Сумма ', 'Summa ') + money(o.total) + paidPart + (q.due ? ' · ' + L('срок ', 'muddat ') + dmy(q.due) : '');
  };
  let text = head + tail;
  if (open.length) for (const [maxOrders, maxItems] of REMIND_STEPS) {
    const show = open.slice(0, maxOrders), rest = open.slice(maxOrders);
    const more = rest.length ? '\n\n' + L('…и ещё ' + rest.length + ' зак. на ' + money(rest.reduce((t, q) => t + q.r, 0)), '…yana ' + rest.length + ' ta buyurtma, ' + money(rest.reduce((t, q) => t + q.r, 0))) : '';
    text = head + '\n\n' + show.map(q => block(q, maxItems)).join('\n\n') + more + tail;
    if (text.length <= 3800) break;
  }
  return text;
}

/* ---------- отчёты ---------- */
/* Продажи копятся по дням: когда заказ становится «выдан», его сумма, товары и клиент добавляются в запись rp:<день> (день по часам склада).
   Самих заказов в панели хранится не больше 150 завершённых, поэтому отчёты берут данные не из них. Старше 400 дней записи удаляются. */
const RP_KEEP = 400;
const RP_RANGES = [7, 30, 90, 365];
/* Витрина площадки для покупателей: сколько магазинов заказывало за POP_BUYER_DAYS дней и какие товары чаще берут за POP_ITEM_DAYS дней.
   Считается раз в сутки (утром) и лежит в Hub. Мало данных (меньше POP_MIN_BUYERS магазинов или меньше POP_MIN_ITEMS товаров) — блок не показывается. */
const POP_BUYER_DAYS = 30, POP_ITEM_DAYS = 7, POP_MIN_BUYERS = 10, POP_MIN_ITEMS = 3, POP_SHOW = 5, POP_STALE_MS = 36 * 3600000;
const RP_COVER = 14;          // на сколько дней считаем запас в подсказке «что пора закупать»
const dayOf = iso => { const t = Date.parse(iso); return new Date((Number.isFinite(t) ? t : Date.now()) + SHOP_TZ * 3600000).toISOString().slice(0, 10); };
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const newRp = () => ({ n: 0, sum: 0, disc: 0, fee: 0, cb: 0, cm: 0, items: [], cl: [] });
/* Комиссия площадки: считается с суммы товаров после скидки, без доставки (итог заказа минус доставка), только с выданных заказов.
   В записи дня cb — эта сумма, cm — комиссия, начисленная по проценту на момент выдачи (позже процент меняют только для новых заказов). */
const COMM_DEFAULT = 2, COMM_MAX = 50;
const cleanPct = v => { const n = Number(String(v).replace(',', '.')); return Number.isFinite(n) && n >= 0 && n <= COMM_MAX ? Math.round(n * 100) / 100 : null; };
const commBase = r => r.cb !== undefined ? r.cb : Math.max(0, (Number(r.sum) || 0) - (Number(r.fee) || 0));
/* Оплата комиссии. Дистрибьютор отмечает, сколько перевёл владельцу, владелец подтверждает. Платежи лежат в cpay (новые сверху):
   id, a — сумма, note, st — wait / ok / no / void, at, dt (когда решили), bn / dn (кто отметил / кто решил), src — s (дистрибьютор) или o (владелец записал сам),
   vo — отменил владелец, ms — сообщения владельцам в Telegram. «К оплате» = начислено (ctot) минус подтверждённое (cpo + платежи ok).
   Когда платежей больше CP_CAP, самые старые подтверждённые сворачиваются в cpo. */
const CP_CAP = 500, CP_WAIT_MAX = 5, CP_NOTE = 120, CP_SHOW = 100;
const cpPub = p => ({ id: p.id, a: p.a, note: p.note || '', st: p.st, at: p.at, dt: p.dt || '', bn: p.bn || '', dn: p.dn || '', src: p.src || 's', vo: p.vo ? 1 : 0 });
const commUrl = (origin, did) => origin + '/?d=' + (did || MAIN) + '&v=comm';
function statRange(period) {
  const today = dayOf(new Date().toISOString());
  const first = today.slice(0, 7) + '-01';
  if (period === '7d') return { period, from: addDays(today, -6), to: today };
  if (period === '30d') return { period, from: addDays(today, -29), to: today };
  if (period === 'prev') { const last = addDays(first, -1); return { period, from: last.slice(0, 7) + '-01', to: last }; }
  return { period: 'month', from: first, to: today };
}
function rpAdd(rp, o, pct, catOf, sg, cmFix) {
  sg = sg === -1 ? -1 : 1;   // −1: откат продажи (записывается как минус в записи дня)
  const total = Number(o.total) || 0;
  if (!rp.n) rp.v = 2;   // день начат с подсчётом заказов по товарам и категориям (у записей до этого счёта поля v нет)
  if (rp.cb === undefined) rp.cb = Math.max(0, (Number(rp.sum) || 0) - (Number(rp.fee) || 0));   // запись дня, начатая до комиссии
  const base = Math.max(0, total - (Number(o.fee) || 0));
  rp.cb += sg * base; rp.cm = (Number(rp.cm) || 0) + sg * (cmFix !== undefined ? cmFix : Math.round(base * (Number(pct) || 0) / 100));
  rp.n += sg; rp.sum += sg * total; rp.disc += sg * (Number(o.disc) || 0); rp.fee += sg * (Number(o.fee) || 0);
  const seen = new Set(), cats = new Set();
  for (const it of o.items || []) {
    const qty = Number(it.qty) || 0;
    let x = rp.items.find(y => y.id === it.id);
    if (!x) { x = { id: String(it.id), name: cleanStr(it.name, 60), qty: 0, sum: 0 }; if (catOf) x.c = catOf(String(it.id)); rp.items.push(x); }
    x.qty = r2(x.qty + sg * qty); x.sum += sg * lineSum(it.price, qty);
    if (rp.v === 2 && !seen.has(x.id)) { seen.add(x.id); x.n = (Number(x.n) || 0) + sg; }
    if (catOf) cats.add(x.c !== undefined ? x.c : catOf(x.id));
  }
  if (rp.v === 2 && cats.size) { rp.cn = rp.cn || {}; cats.forEach(c => { rp.cn[c] = (Number(rp.cn[c]) || 0) + sg; }); }
  if (o.uid) {
    let c = rp.cl.find(y => y.uid === o.uid);
    if (!c) { if (rp.cl.length >= 400) return; c = { uid: o.uid, name: '', org: '', n: 0, sum: 0 }; rp.cl.push(c); }
    c.name = cleanStr(o.name, 60) || c.name; c.org = cleanStr(o.org || '', 80) || c.org;
    c.n += sg; c.sum += sg * total;
  }
}
/* После полного стирания продажи убирает из записи дня пустые строки (товар, покупатель, категория, у которых всё стало нулём). */
function rpPrune(rp) {
  rp.items = rp.items.filter(x => x.qty !== 0 || x.sum !== 0 || (Number(x.n) || 0) !== 0);
  rp.cl = rp.cl.filter(c => c.n !== 0 || c.sum !== 0);
  if (rp.cn) for (const k of Object.keys(rp.cn)) if (!rp.cn[k]) delete rp.cn[k];
}
/* Вес / объём товара сразу на двух языках: w — по-русски, wu — по-узбекски (для Excel на языке интерфейса). */
function weightBoth(it) { setLang('uz'); const wu = weightLabel(it); setLang('ru'); return { w: weightLabel(it), wu }; }
/* Собирает отчёт за days дней, заканчивая днём today. Вход: rp — Map «день → запись», rp0 — с какого дня ведётся учёт. */
function reportBuild(o) {
  const { days, today, rp, rp0, prod, stk } = o;
  const from = addDays(today, -(days - 1));
  const series = [], months = new Map(), prods = new Map(), cls = new Map();
  const tot = { n: 0, sum: 0, disc: 0, fee: 0 };
  for (let i = 0; i < days; i++) {
    const d = addDays(from, i), r = rp.get(d);
    series.push({ d, n: r ? r.n : 0, sum: r ? r.sum : 0 });
    if (!r) continue;
    tot.n += r.n; tot.sum += r.sum; tot.disc += r.disc; tot.fee += r.fee;
    const m = months.get(d.slice(0, 7)) || { m: d.slice(0, 7), n: 0, sum: 0 };
    m.n += r.n; m.sum += r.sum; months.set(m.m, m);
    r.items.forEach(x => { const a = prods.get(x.id) || { id: x.id, name: x.name, qty: 0, sum: 0 }; a.qty = r2(a.qty + x.qty); a.sum += x.sum; a.name = x.name || a.name; prods.set(x.id, a); });
    r.cl.forEach(c => { const a = cls.get(c.uid) || { name: c.name, org: c.org, n: 0, sum: 0 }; a.n += c.n; a.sum += c.sum; a.name = c.name || a.name; a.org = c.org || a.org; cls.set(c.uid, a); });
  }
  // прошлый период той же длины: только если учёт шёл уже тогда
  const pFrom = addDays(from, -days);
  let prev = null;
  if (rp0 && rp0 <= pFrom) {
    prev = { n: 0, sum: 0 };
    for (let i = 0; i < days; i++) { const r = rp.get(addDays(pFrom, i)); if (r) { prev.n += r.n; prev.sum += r.sum; } }
  }
  const pitem = new Map((prod ? prod.items : []).map(x => [x.id, x]));
  const prodsOut = [...prods.values()].sort((a, b) => b.sum - a.sum || b.qty - a.qty).slice(0, 20).map(x => {
    const it = pitem.get(x.id);
    return Object.assign({}, x, it ? Object.assign({ name: it.name, uz: it.uz || '' }, weightBoth(it)) : {});
  });
  const clOut = [...cls.values()].sort((a, b) => b.sum - a.sum || b.n - a.n).slice(0, 10);
  // что пора закупать: у товаров с учётом остатка считаем, на сколько дней хватит при нынешних продажах (за последние 30 дней или сколько есть)
  const span = Math.max(1, Math.round((Date.parse(today) - Date.parse(rp0 || today)) / 86400000) + 1);
  const W = Math.min(30, span), wFrom = addDays(today, -(W - 1));
  const sold = new Map();
  for (let i = 0; i < W; i++) { const r = rp.get(addDays(wFrom, i)); if (r) r.items.forEach(x => sold.set(x.id, r2((sold.get(x.id) || 0) + x.qty))); }
  const list = [];
  for (const it of prod ? prod.items : []) {
    const s = stk && stk[it.id];
    if (!s) continue;
    const q = sold.get(it.id) || 0;
    if (!(q > 0)) continue;
    const avail = stkAvail(s), daily = q / W, left = avail / daily;
    if (left > RP_COVER) continue;
    list.push(Object.assign({ id: it.id, name: it.name, uz: it.uz || '' }, weightBoth(it), { avail, daily: Math.round(daily * 100) / 100, left: Math.round(left * 10) / 10, need: Math.max(0, Math.ceil(daily * RP_COVER - avail)) }));
  }
  list.sort((a, b) => a.left - b.left);
  return {
    days, from, to: today, since: rp0 || today, span, thin: span < 7,
    tot: Object.assign(tot, { avg: tot.n ? Math.round(tot.sum / tot.n) : 0 }), prev,
    series, months: [...months.values()].sort((a, b) => a.m.localeCompare(b.m)),
    prods: prodsOut, cl: clOut, buy: { window: W, cover: RP_COVER, list: list.slice(0, 30) }
  };
}
/* ---------- итоги доставки ----------
   Каждая выданная доставка (заказ с доставкой или продажа на месте) записывается в журнал дня dl:<день>: короткая запись без товаров.
   id, t — время выдачи, nm — покупатель, cr / crn — доставщик, pm — как заплатили (cash, card, bank, credit), a — сумма, d — скидки,
   f — продажа на месте, x — продажу потом отменили, c — заказ с доставкой отменили, не выдав. Отменённая продажа или заказ остаётся в журнале с x и в суммы не входит; стёртая убирается совсем.
   Товары, телефон и адрес берутся из самого заказа, только для строк, которые показываются. Дней хранится столько же, сколько у отчётов;
   dlx — список дней, dl0 — с какого дня журнал ведётся (его создают по последним завершённым заказам). Дальняя доставка в итоги не входит. */
const DL_CAP = 300, DL_RANGES = [1, 7, 30, 365], DL_LIM = 10, DL_LIM_MAX = 300, DL_XLS_MAX = 2000;
const CMY_LIM = 20, CMY_MAX = 200, CMY_SCAN = 1000;   // «Мои заказы» доставщика: страница, предел страницы, сколько записей периода просматривает поиск
const dlOk = o => !!o && typeof o === 'object' && o.mode === 'delivery' && !o.far;
const dlPm = o => { const m = o.pay && o.pay.m; return m === 'card' || m === 'bank' || m === 'credit' ? m : 'cash'; };
function dlRec(o, t, x) {
  const r = { id: o.id, t: t || o.statusAt, nm: cleanStr(o.name || '', 40), cr: o.cr || '', crn: cleanStr(o.crn || '', 40), pm: dlPm(o), a: Number(o.total) || 0 };
  const d = (Number(o.disc) || 0) + (Number(o.md) || 0);
  if (d > 0) r.d = d;
  if (o.fs) r.f = 1;
  if (x) { r.x = 1; if (x === 'c') r.c = 1; }   // x — продажу потом отменили, c — заказ отменили, не дойдя до выдачи
  return r;
}
/* recs — записи журнала с полем day (день продажи). cid — только этого доставщика (пусто: все). lim — сколько строк списка вернуть. */
function dlvBuild(o) {
  const { days, today, recs, cid } = o, lim = o.lim;
  const from = addDays(today, -(days - 1)), pFrom = addDays(from, -days), since = o.since || today;
  const mine = recs.filter(r => !cid || r.cr === cid || (r.c && !r.cr));   // у доставщика ещё и отменённые заказы, которые ни за кем не были закреплены
  const cur = mine.filter(r => r.day >= from && r.day <= today);
  const tot = { n: 0, sum: 0, disc: 0, cx: 0, cxs: 0 };
  const pm = { cash: { n: 0, sum: 0 }, card: { n: 0, sum: 0 }, bank: { n: 0, sum: 0 }, credit: { n: 0, sum: 0 } }, ch = { o: { n: 0, sum: 0 }, f: { n: 0, sum: 0 } };
  const byDay = new Map(), crs = new Map();
  for (const r of cur) {
    if (r.x) { tot.cx += 1; tot.cxs += r.a; continue; }
    tot.n += 1; tot.sum += r.a; tot.disc += r.d || 0;
    const p = pm[r.pm] || pm.cash; p.n += 1; p.sum += r.a;
    const c = ch[r.f ? 'f' : 'o']; c.n += 1; c.sum += r.a;
    const d = byDay.get(r.day) || { n: 0, sum: 0 }; d.n += 1; d.sum += r.a; byDay.set(r.day, d);
    const k = r.cr || '', a = crs.get(k) || { id: k, name: '', n: 0, sum: 0 }; a.n += 1; a.sum += r.a; a.name = r.crn || a.name; crs.set(k, a);
  }
  const series = [];
  for (let i = 0; i < days; i++) { const d = addDays(from, i), v = byDay.get(d); series.push({ d, n: v ? v.n : 0, sum: v ? v.sum : 0 }); }
  // прошлый период той же длины: только если журнал шёл уже тогда
  let prev = null;
  if (since <= pFrom) {
    prev = { n: 0, sum: 0 };
    mine.forEach(r => { if (!r.x && r.day >= pFrom && r.day < from) { prev.n += 1; prev.sum += r.a; } });
  }
  const list = cur.slice().sort((a, b) => String(b.t).localeCompare(String(a.t)) || String(b.id).localeCompare(String(a.id)));
  const rows = list.slice(0, lim).map(r => { const x = Object.assign({}, r); delete x.day; return x; });
  return {
    days, from, to: today, since, thin: false,
    tot: Object.assign(tot, { avg: tot.n ? Math.round(tot.sum / tot.n) : 0 }), prev, series, pm, ch,
    cr: [...crs.values()].sort((a, b) => b.sum - a.sum || b.n - a.n), list: rows, more: list.length > rows.length, found: list.length
  };
}
/* Выгрузка итогов доставки в Excel: лист «Доставки» — по строке на заказ, лист «Итоги» — суммы за период. */
function dlvSheets(r, lang, scope) {
  setLang(XL_LANG(lang));
  const nmx = it => L(it.name, it.uz || it.name);
  const rows = [[L('№ заказа', 'Buyurtma №'), L('Выдан', 'Topshirilgan'), L('Покупатель', 'Xaridor'), L('Телефон', 'Telefon'), L('Адрес', 'Manzil'), L('Доставщик', 'Yetkazuvchi'), L('Откуда', 'Qayerdan'), L('Оплата', 'Toʻlov'),
    L('Сумма, сум', 'Summa, soʻm'), L('Скидки, сум', 'Chegirmalar, soʻm'), L('Состояние', 'Holat'), L('Товары', 'Mahsulotlar'), L('Остаток долга, сум', 'Qarz qoldigʻi, soʻm')]];
  r.list.forEach(x => rows.push([x.id, shopTime(x.t), x.nm || '', x.ph || '', x.ad || '', x.crn || '', x.f ? L('Продажа на месте', 'Joyida sotuv') : L('Заказ с доставкой', 'Yetkazib berish buyurtmasi'), x.c ? '' : payX(x.pm),
    x.a, x.d || 0, x.x ? (x.c ? L('Заказ отменён', 'Buyurtma bekor qilingan') : L('Продажа отменена', 'Sotuv bekor qilingan')) : L('Выдан', 'Topshirilgan'), (x.it || []).map(it => nmx(it) + ' × ' + qtyStr(it, it.qty)).join('; '), x.pm === 'credit' && !x.x && Number.isFinite(x.ow) ? x.ow : '']));
  const sum = [[L('Показатель', 'Koʻrsatkich'), L('Заказов', 'Buyurtmalar'), L('Сумма, сум', 'Summa, soʻm')],
    [L('Период: ', 'Davr: ') + ruDay(r.from) + ' — ' + ruDay(r.to) + (scope === 'all' ? L(' (все доставщики)', ' (barcha yetkazuvchilar)') : L(' (мои)', ' (meniki)')), '', ''],
    [L('Всего', 'Jami'), r.tot.n, r.tot.sum], [L('Скидки', 'Chegirmalar'), '', r.tot.disc], [L('Отменено (заказы и продажи)', 'Bekor qilingan (buyurtmalar va sotuvlar)'), r.tot.cx, r.tot.cxs || 0]];
  if (r.op) sum.push([L('Новые, сейчас', 'Yangi, hozir'), r.op.nw.n, r.op.nw.sum], [L('В работе, сейчас', 'Ishlanmoqda, hozir'), r.op.wk.n, r.op.wk.sum]);
  ['cash', 'card', 'bank', 'credit'].forEach(k => sum.push([L('Оплата: ', 'Toʻlov: ') + payX(k), r.pm[k].n, r.pm[k].sum]));
  sum.push([L('Заказы с доставкой', 'Yetkazib berish buyurtmalari'), r.ch.o.n, r.ch.o.sum], [L('Продажи на месте', 'Joyidagi sotuvlar'), r.ch.f.n, r.ch.f.sum]);
  if (scope === 'all') r.cr.forEach(c => sum.push([L('Доставщик: ', 'Yetkazuvchi: ') + (c.name || L('без доставщика', 'yetkazuvchisiz')), c.n, c.sum]));
  return [
    { name: L('Доставки', 'Yetkazishlar'), w: [11, 17, 22, 17, 34, 18, 22, 14, 14, 13, 18, 60, 16], money: [8, 9, 12], rows },
    { name: L('Итоги', 'Natijalar'), w: [52, 12, 16], money: [2], rows: sum }
  ];
}

/* Продажи за период для владельца: по товарам, по категориям, по клиентам. days — дни периода, map — «rp:<день>» → запись.
   Заказов по товару и по категории считаются только за дни с полем v (с запуска этого раздела), за прежние дни остаются штуки и суммы (partial).
   Категория продажи — та, что была у товара в день продажи (поле c записи); у записей без неё берётся нынешний каталог.
   Если такой категории в каталоге уже нет, продажа попадает в «Без категории» (name ''). */
function analyticsBuild(o) {
  const { days, map, prod } = o;
  const catOf = new Map(prod.items.map(p => [p.id, p.cat])), nameOf = new Map(prod.items.map(p => [p.id, p.name]));
  const catById = new Map(prod.cats.map(c => [c.id, c]));
  const tot = { n: 0, sum: 0 }, prods = new Map(), cats = new Map(), cls = new Map();
  let partial = false;
  const catRow = id => {
    const c = catById.get(id), key = c ? id : '';
    let a = cats.get(key);
    if (!a) { a = { name: c ? c.name : '', uz: c ? (c.uz || '') : '', n: 0, qty: 0, sum: 0 }; cats.set(key, a); }
    return a;
  };
  for (const d of days) {
    const r = map.get('rp:' + d);
    if (!r) continue;
    tot.n += Number(r.n) || 0; tot.sum += Number(r.sum) || 0;
    const counted = r.v === 2;
    if (!counted && r.n > 0) partial = true;
    for (const x of r.items || []) {
      let a = prods.get(x.id);
      if (!a) { a = { id: x.id, name: x.name, n: 0, qty: 0, sum: 0 }; prods.set(x.id, a); }
      a.qty = r2(a.qty + (Number(x.qty) || 0)); a.sum += Number(x.sum) || 0; a.name = nameOf.get(x.id) || x.name || a.name;
      if (counted) a.n += Number(x.n) || 0;
      const c = catRow(x.c !== undefined ? x.c : (catOf.get(x.id) || ''));
      c.qty = r2(c.qty + (Number(x.qty) || 0)); c.sum += Number(x.sum) || 0;
    }
    if (counted && r.cn) for (const k of Object.keys(r.cn)) catRow(k).n += Number(r.cn[k]) || 0;
    for (const c of r.cl || []) {
      let a = cls.get(c.uid);
      if (!a) { a = { uid: c.uid, name: c.name, org: c.org, n: 0, sum: 0, last: '' }; cls.set(c.uid, a); }
      a.n += Number(c.n) || 0; a.sum += Number(c.sum) || 0; a.name = c.name || a.name; a.org = c.org || a.org;
      if (d > a.last) a.last = d;
    }
  }
  const top = (m, cap) => [...m.values()].sort((a, b) => b.sum - a.sum || b.n - a.n).slice(0, cap);
  return { tot, partial, since: o.since || '', prods: top(prods, 500), cats: [...cats.values()].sort((a, b) => b.sum - a.sum), cls: top(cls, 1000) };
}
const MONTHS_RU = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
const ruDay = d => d.slice(8, 10) + '.' + d.slice(5, 7) + '.' + d.slice(0, 4);
const ruMonth = m => L(MONTHS_RU, UZ_MO)[Number(m.slice(5, 7)) - 1] + ' ' + m.slice(0, 4);
function reportSheets(r, lang) {
  setLang(XL_LANG(lang));
  const nmx = x => L(x.name, x.uz || x.name), wx = x => (L(x.w, x.wu || x.w)) || '';
  const days = [[L('Дата', 'Sana'), L('Заказов', 'Buyurtmalar'), L('Сумма, сум', 'Summa, soʻm')]].concat(r.series.map(x => [ruDay(x.d), x.n, x.sum]));
  days.push([L('Итого', 'Jami'), r.tot.n, r.tot.sum]);
  const months = [[L('Месяц', 'Oy'), L('Заказов', 'Buyurtmalar'), L('Сумма, сум', 'Summa, soʻm')]].concat(r.months.map(x => [ruMonth(x.m), x.n, x.sum]));
  const prods = [[L('Товар', 'Mahsulot'), L('Вес / объём', 'Ogʻirlik / hajm'), L('Продано (шт, кг или л)', 'Sotildi (dona, kg yoki l)'), L('Сумма, сум', 'Summa, soʻm')]].concat(r.prods.map(x => [nmx(x), wx(x), x.qty, x.sum]));
  const cl = [[L('Покупатель', 'Xaridor'), L('Организация', 'Tashkilot'), L('Заказов', 'Buyurtmalar'), L('Сумма, сум', 'Summa, soʻm')]].concat(r.cl.map(x => [x.name, x.org || '', x.n, x.sum]));
  const buy = [[L('Товар', 'Mahsulot'), L('Вес / объём', 'Ogʻirlik / hajm'), L('Доступно (шт, кг или л)', 'Mavjud (dona, kg yoki l)'), L('Продаётся в день (шт, кг или л)', 'Kuniga sotiladi (dona, kg yoki l)'), L('Хватит на, дней', 'Necha kunga yetadi'),
    L('Докупить на ' + r.buy.cover + ' дн. (шт, кг или л)', r.buy.cover + ' kunga sotib olish (dona, kg yoki l)')]].concat(r.buy.list.map(x => [nmx(x), wx(x), x.avail, x.daily, x.left, x.need]));
  const head = [L('Отчёт за ' + ruDay(r.from) + ' — ' + ruDay(r.to), 'Hisobot: ' + ruDay(r.from) + ' — ' + ruDay(r.to)),
    L('Учёт продаж ведётся с ' + ruDay(r.since) + '. В отчёт входят заказы со статусом «выдан» и «доставлен».', 'Savdo hisobi ' + ruDay(r.since) + ' dan yuritiladi. Hisobotga «topshirildi» va «yetkazildi» holatidagi buyurtmalar kiradi.'),
    L('Сумма товара считается по ценам в заказе, до скидки на весь заказ. Сумма заказа — то, что заплатил покупатель (со скидкой и доставкой).', 'Mahsulot summasi buyurtmadagi narxlar boʻyicha, butun buyurtmaga chegirmagacha hisoblanadi. Buyurtma summasi — xaridor toʻlagan summa (chegirma va yetkazib berish bilan).'),
    L('Заказов: ' + r.tot.n + '. Сумма: ' + num(r.tot.sum) + ' сум. Скидки: ' + num(r.tot.disc) + ' сум. Доставка: ' + num(r.tot.fee) + ' сум. Средний заказ: ' + num(r.tot.avg) + ' сум.',
      'Buyurtmalar: ' + r.tot.n + '. Summa: ' + num(r.tot.sum) + ' soʻm. Chegirmalar: ' + num(r.tot.disc) + ' soʻm. Yetkazib berish: ' + num(r.tot.fee) + ' soʻm. Oʻrtacha buyurtma: ' + num(r.tot.avg) + ' soʻm.')];
  return [
    { name: L('Сводка', 'Xulosa'), w: [150], plain: true, rows: head.map(x => [x]) },
    { name: L('По дням', 'Kunlar boʻyicha'), w: [14, 11, 16], money: [2], rows: days },
    { name: L('По месяцам', 'Oylar boʻyicha'), w: [20, 11, 16], money: [2], rows: months },
    { name: L('Товары', 'Mahsulotlar'), w: [38, 14, 14, 16], money: [3], rows: prods },
    { name: L('Покупатели', 'Xaridorlar'), w: [30, 26, 11, 16], money: [3], rows: cl },
    { name: L('Что закупать', 'Nimani sotib olish'), w: [38, 14, 14, 20, 16, 24], rows: buy }
  ];
}

/* ---------- страница настройки ---------- */
function setupPage(inner) {
  return html('<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Настройка бота</title>'
    + '<style>body{font:16px/1.5 system-ui,sans-serif;max-width:560px;margin:32px auto;padding:0 16px;color:#1A1A1E}input,button{font:inherit;padding:10px 12px;border-radius:10px;border:1.5px solid #ccc}button{background:#139A78;color:#fff;border:0;cursor:pointer}li{margin:6px 0}.ok{color:#1F7A4D}.bad{color:#D63A1F}code{background:#EFEEEC;padding:2px 6px;border-radius:6px}</style></head><body>'
    + '<h1>Настройка бота</h1>' + inner + '</body></html>');
}

/* ---------- связь между Worker, площадкой (Hub) и дистрибьюторами (Shop) ---------- */
const stubOf = (ns, name) => ns.get(ns.idFromName(name));
/* Служебный запрос внутри сервера: идёт напрямую в хранилище, снаружи такие адреса (/__/…) недоступны. */
async function internalCall(stub, did, path, body) {
  const r = await stub.fetch(new Request('https://internal' + path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-did': did }, body: JSON.stringify(body || {})
  }));
  let data = null;
  try { data = await r.json(); } catch (e) { /* пустой ответ */ }
  return { ok: r.ok, status: r.status, data };
}
const hubCall = async (env, path, body) => (await internalCall(stubOf(env.HUB, 'hub'), MAIN, path, body)).data;
const shopCall = (env, did, path, body) => internalCall(stubOf(env.SHOP, did), did, path, body);
const withDid = (request, did) => {
  const h = new Headers(request.headers);
  h.set('x-did', did);
  return new Request(request, { headers: h });
};

/* ---------- Worker ---------- */
/* Worker отдаёт страницу и раздаёт запросы: бот и список дистрибьюторов идут в Hub, всё остальное — в хранилище нужного дистрибьютора
   (его номер приложение присылает в заголовке x-shop; без заголовка работает первый дистрибьютор, как до появления площадки). */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (request.method === 'GET' && (p === '/' || p === '/index.html')) {
      return new Response(APP_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' } });
    }
    if (p === '/favicon.ico') return new Response(null, { status: 204 });
    if (p.startsWith('/about/') && request.method === 'GET') {
      // скриншоты экрана «О нас»: лежат в самом worker, адрес с отпечатком набора (?v=), поэтому браузер хранит их долго
      const name = p.slice(7);
      if (!Object.prototype.hasOwnProperty.call(ABOUT_IMG, name)) return new Response('not found', { status: 404 });
      const bin = atob(ABOUT_IMG[name]), u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      return new Response(u8, { headers: { 'content-type': 'image/webp', 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' } });
    }
    if (p === '/webhook' || p === '/api/shops' || p.startsWith('/api/hub/')) {
      if (!env.HUB) {
        // площадка не подключена (в wrangler.toml нет привязки HUB): каталог и заказы первого дистрибьютора, как раньше, и кнопки под заказами работают
        if (p === '/webhook') return stubOf(env.SHOP, MAIN).fetch(withDid(request, MAIN));
        return json({ error: 'no_hub' }, 503);
      }
      return stubOf(env.HUB, 'hub').fetch(request);
    }
    if (p === '/setup') return stubOf(env.SHOP, MAIN).fetch(withDid(request, MAIN));
    if (p.startsWith('/img/')) {
      // /img/<дистрибьютор>/<товар>; без номера дистрибьютора (старые адреса) это первый дистрибьютор
      const rest = p.slice(5).split('/');
      const did = rest.length > 1 ? rest[0] : MAIN, pid = rest[rest.length - 1];
      if (rest.length > 2 || !validDid(did)) return new Response('not found', { status: 404 });
      return stubOf(env.SHOP, did).fetch(withDid(new Request(url.origin + '/img/' + pid + url.search, request), did));
    }
    if (p.startsWith('/vid/')) {
      // /vid/<дистрибьютор>/<товар>[?t=1 — кадр-заставка]
      const rest = p.slice(5).split('/');
      if (rest.length !== 2 || !validDid(rest[0])) return new Response('not found', { status: 404 });
      return stubOf(env.SHOP, rest[0]).fetch(withDid(new Request(url.origin + '/vid/' + rest[1] + url.search, request), rest[0]));
    }
    if (p.startsWith('/api/')) {
      const did = request.headers.get('x-shop') || MAIN;
      if (!validDid(did)) return json({ error: 'bad_shop' }, 400);
      return stubOf(env.SHOP, did).fetch(withDid(request, did));
    }
    return json({ error: 'not_found' }, 404);
  },
  /* Расписание из wrangler.toml (каждое утро): напоминание продавцам о просроченных долгах. */
  async scheduled(event, env, ctx) {
    const run = async () => {
      try {
        if (env.HUB) await hubCall(env, '/__/morning', {});
        else await shopCall(env, MAIN, '/__/morning', { origin: '' });
      } catch (e) { console.error('scheduled failed', e && e.message || e); }
    };
    if (ctx && ctx.waitUntil) ctx.waitUntil(run()); else await run();
  }
};

/* ---------- Durable Object ---------- */
export class Shop {
  constructor(state, env) {
    this.state = state;
    this.st = state.storage;
    this.env = env;
    this.origin = '';
    this.did = MAIN;      // номер продавца: его присылает Worker в заголовке x-did
    this.born = undefined; // хранилище создано площадкой (у первого продавца есть всегда)
  }

  /* --- хранилище --- */
  async getMany(keys) {
    const out = new Map();
    for (let i = 0; i < keys.length; i += 100) {
      const part = await this.st.get(keys.slice(i, i + 100));
      part.forEach((v, k) => out.set(k, v));
    }
    return out;
  }
  async getOrders(ids) {
    const map = await this.getMany(ids.map(id => 'o:' + id));
    return ids.map(id => map.get('o:' + id)).filter(Boolean);
  }
  /* Данные магазина из общей базы для карточки заказа: название, номера, адрес и сохранённая точка. Если площадка не ответила, карточка остаётся как была. */
  async baseInfo(uids) {
    const ids = [...new Set(uids.filter(Number.isSafeInteger))].slice(0, 200);
    if (!ids.length || !this.env.HUB) return {};
    try { const r = await hubCall(this.env, '/__/shopinfo', { uids: ids }); return r && r.info && typeof r.info === 'object' ? r.info : {}; }
    catch (e) { console.error('shopinfo failed', e && e.message || e); return {}; }
  }
  /* Копии заказов на доставку с данными магазина из базы (bs). В хранилище они не попадают. pick: каким заказам это нужно. */
  async withBs(list, pick) {
    const need = list.filter(o => o && o.uid && o.mode === 'delivery' && (!pick || pick(o)));
    if (!need.length) return list;
    const info = await this.baseInfo(need.map(o => o.uid));
    const bsOf = x => { const y = Object.assign({}, x); delete y.chk; return y; };   // проверено ли название — служебное, в заказ не идёт
    return list.map(o => need.includes(o) && info[o.uid] ? Object.assign({}, o, { bs: bsOf(info[o.uid]) }) : o);
  }
  async bs1(o) { return o ? (await this.withBs([o]))[0] : o; }
  /* Одно имя магазина везде. Название из общей базы («Покупатели») — главное: оно становится названием (org) в карточке покупателя,
     во всех его заказах, в долгах и отчётах, а значит и в «Таре», у доставщика, в накладных и выгрузках. map: { аккаунт: название }.
     orders: перебрать и старые заказы (их может быть много — по 500 за раз, пишем по 100). */
  async bnApply(map, orders) {
    const nm = {};
    for (const k of Object.keys(map || {})) { const u = Number(k), n = cleanStr(typeof map[k] === 'string' ? map[k] : '', 80); if (Number.isSafeInteger(u) && n) nm[u] = n; }
    const uids = Object.keys(nm).map(Number);
    if (!uids.length) return { n: 0 };
    const put = {};
    const cls = await this.getMany(uids.map(u => 'c:' + u)), lhs = await this.getMany(uids.map(u => 'lh:' + u));
    uids.forEach(u => {
      const c = cls.get('c:' + u); if (c && typeof c === 'object' && c.org !== nm[u]) { c.org = nm[u]; put['c:' + u] = c; }
      const h = lhs.get('lh:' + u); if (h && typeof h === 'object' && h.org !== nm[u]) { h.org = nm[u]; put['lh:' + u] = h; }
    });
    if (orders || Object.keys(put).length) {
      let after = '';
      for (;;) {
        const page = await this.st.list(Object.assign({ prefix: 'o:', limit: 500 }, after ? { startAfter: after } : {}));
        page.forEach((o, k) => { after = k; if (o && typeof o === 'object' && nm[o.uid] !== undefined && o.org !== nm[o.uid]) { o.org = nm[o.uid]; put[k] = o; } });
        if (page.size < 500) break;
      }
      const rps = await this.getMany(((await this.st.get('rpx')) || []).map(d => 'rp:' + d));
      rps.forEach((r, k) => { if (!r || !Array.isArray(r.cl)) return; let ch = false; r.cl.forEach(c => { if (nm[c.uid] !== undefined && c.org !== nm[c.uid]) { c.org = nm[c.uid]; ch = true; } }); if (ch) put[k] = r; });
    }
    const keys = Object.keys(put);
    for (let i = 0; i < keys.length; i += 100) { const part = {}; keys.slice(i, i + 100).forEach(k => { part[k] = put[k]; }); await this.st.put(part); }
    return { n: keys.length };
  }
  /* Сверка названий с общей базой: не чаще раза в час (bnAt). Первый раз перебирает и все старые заказы. */
  async bnSync(force) {
    if (!this.env.HUB) return;
    const at = await this.st.get('bnAt'), now = Date.now();
    if (!force && at && now - Date.parse(at) < 3600000) return;
    await this.st.put('bnAt', new Date(now).toISOString());
    const idx = await this.clientsIdx(), map = {}, up = {};
    for (let i = 0; i < idx.length; i += 200) {
      const part = idx.slice(i, i + 200), info = await this.baseInfo(part), cls = await this.getMany(part.map(u => 'c:' + u));
      for (const u of Object.keys(info)) {
        const x = info[u], c = cls.get('c:' + u);
        if (!x || !x.name) continue;
        if (x.chk) map[u] = x.name;                                 // проверенное название — берём из «Покупателей»
        else if (c && c.org && c.org !== x.name) up[u] = c.org;     // непроверенное: в «Покупатели» уходит название из карточки
      }
    }
    try {
      await this.bnApply(map, !at);
      if (Object.keys(up).length) await hubCall(this.env, '/__/bnfix', { did: this.did, map: up });
    } catch (e) { console.error('name sync failed', e && e.message || e); }
  }
  /* Районы покупателей для фильтра «Территория» в «Заказах»: аккаунт -> название района из общей базы. Если площадка не ответила, фильтр просто без районов. */
  async buyerTerrNames(uids) {
    const ids = [...new Set(uids.filter(Number.isSafeInteger))].slice(0, 5000);
    if (!ids.length || !this.env.HUB) return {};
    try { const r = await hubCall(this.env, '/__/uterr', { uids: ids }); return r && r.tn && typeof r.tn === 'object' ? r.tn : {}; }
    catch (e) { console.error('uterr failed', e && e.message || e); return {}; }
  }
  async getCfg() { return mergeCfg(await this.st.get('cfg')); }
  async getClient(uid) { const c = await this.st.get('c:' + uid); return c && typeof c === 'object' ? c : null; }
  async clientsIdx() { const x = await this.st.get('cx'); return Array.isArray(x) ? x : []; }
  /* Карточка заказа для продавца вместе с группой и заметкой клиента. */
  async card(o, shop, confirm) {
    const hasCr = o.mode === 'delivery' && !o.far && o.status === 'ready' ? (await this.crActive()).length > 0 : false;
    o = await this.bs1(o);
    return adminCard(o, shop, this.origin, confirm, o.uid ? await this.getClient(o.uid) : null, this.did, o.uid ? await this.st.get('lh:' + o.uid) : null, hasCr);
  }
  /* Один раз собирает базу клиентов из уже оформленных заказов (активных и в истории). Дальше база живёт сама. */
  async ensureClients() {
    if (await this.st.get('cxb')) return;
    const ids = ((await this.st.get('act')) || []).concat((await this.st.get('hist')) || []);
    const orders = (await this.getOrders(ids)).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const map = new Map();
    for (const o of orders) {
      if (!o.uid) continue;
      let c = map.get(o.uid);
      if (!c) { if (map.size >= MAX_CLIENTS) continue; c = newClient(o.uid, o.createdAt); map.set(o.uid, c); }
      // идём от старых заказов к новым: контакты берём из самого свежего
      c.name = o.name || c.name; c.phone = o.phone || c.phone; c.lang = o.lang || c.lang;
      if (o.tg) c.tg = { username: o.tg.username || '', name: o.tg.name || '' };
      if (o.mode === 'delivery' && o.address) c.addrs = [o.address].concat(c.addrs.filter(a => !sameAddr(a, o.address))).slice(0, MAX_ADDRS);
      if (o.status !== 'cancelled') c.n += 1;
      if (o.status === 'done') { c.ds += 1; c.sum += Number(o.total) || 0; }
      c.last = o.createdAt;
    }
    const upd = { cxb: 1, cx: [...map.keys()] };
    map.forEach((c, uid) => { upd['c:' + uid] = c; });
    await this.st.put(upd);
  }
  /* Один раз при первом обращении: заполняет отчёты из уже завершённых заказов, которые ещё хранятся (до 150). Дальше записи копятся сами. */
  async ensureReports() {
    if (await this.st.get('rpx') !== undefined) return;
    const done = (await this.getOrders((await this.st.get('hist')) || [])).filter(o => o.status === 'done');
    const byDay = new Map(), catOf = await this.catOf();
    let first = null;
    for (const o of done) {
      const d = dayOf(o.statusAt || o.createdAt);
      let r = byDay.get(d);
      if (!r) { r = newRp(); byDay.set(d, r); }
      rpAdd(r, o, 0, catOf);
      if (!first || d < first) first = d;
    }
    const days = [...byDay.keys()].sort().slice(-RP_KEEP);
    const upd = { rpx: days, rp0: first || dayOf(new Date().toISOString()) };
    days.forEach(d => { upd['rp:' + d] = byDay.get(d); });
    await this.st.put(upd);
  }
  /* Категория товара по его номеру в нынешнем каталоге ('' — товара или категории нет). */
  async catOf() {
    const prod = await this.getProd(), cat = new Map(prod.items.map(p => [p.id, p.cat]));
    return id => cat.get(id) || '';
  }
  /* Продажи за период для раздела «Аналитика» владельца. */
  async analytics(from, to) {
    await this.ensureReports();
    const days = ((await this.st.get('rpx')) || []).filter(d => d >= from && d <= to);
    const map = await this.getMany(days.map(d => 'rp:' + d));
    return analyticsBuild({ days, map, prod: await this.getProd(), since: (await this.st.get('rp0')) || '' });
  }
  async report(days) {
    await this.ensureReports();
    days = RP_RANGES.includes(days) ? days : 30;
    const today = dayOf(new Date().toISOString());
    const idx = (await this.st.get('rpx')) || [];
    const need = addDays(today, -Math.max(2 * days, 30));
    const map = await this.getMany(idx.filter(d => d >= need).map(d => 'rp:' + d));
    const rp = new Map();
    map.forEach((v, k) => rp.set(k.slice(3), v));
    const rep = reportBuild({ days, today, rp, rp0: await this.st.get('rp0'), prod: await this.getProd(), stk: await this.getStk() });
    rep.comm = await this.commSummary();
    return rep;
  }
  /* ---------- итоги доставки: журнал по дням (описание у dlvBuild) ---------- */
  async ensureDlv() {
    if (await this.st.get('dlx') !== undefined) return;
    const orders = (await this.getOrders((await this.st.get('hist')) || [])).filter(o => dlOk(o) && (o.status === 'done' || (o.status === 'cancelled' && o.fs && o.vd)));
    const byDay = new Map();
    let first = null;
    for (const o of orders) {
      const x = o.status !== 'done', t = x ? (o.vd.da || o.createdAt) : (o.statusAt || o.createdAt), d = dayOf(t);
      let a = byDay.get(d);
      if (!a) { a = []; byDay.set(d, a); }
      if (a.length < DL_CAP) a.push(dlRec(o, t, x));
      if (!first || d < first) first = d;
    }
    const days = [...byDay.keys()].sort().slice(-RP_KEEP);
    const upd = { dlx: days, dl0: first || dayOf(new Date().toISOString()) };
    days.forEach(d => { upd['dl:' + d] = byDay.get(d).sort((a, b) => String(a.t).localeCompare(String(b.t))); });
    await this.st.put(upd);
  }
  /* Добавляет день в список дней журнала; дни старше RP_KEEP удаляются. Сам put делает вызывающий. */
  async dlIdx(upd, day) {
    const idx = (upd.dlx || (await this.st.get('dlx')) || []).slice();
    if (idx.includes(day)) return;
    idx.push(day); idx.sort();
    const drop = idx.splice(0, Math.max(0, idx.length - RP_KEEP));
    if (drop.length) await this.st.delete(drop.map(d => 'dl:' + d));
    upd.dlx = idx;
  }
  /* Выданный заказ попадает в журнал своего дня. Повторно тот же заказ не пишется; больше DL_CAP записей в день не хранится (защита от лимита ключа). */
  async dlAdd(upd, o, x) {
    if (!dlOk(o)) return;
    const day = dayOf(o.statusAt), key = 'dl:' + day;
    const cur = key in upd ? upd[key] : await this.st.get(key), list = Array.isArray(cur) ? cur : [];
    if (list.some(x => x.id === o.id) || list.length >= DL_CAP) return;
    upd[key] = list.concat([dlRec(o, undefined, x)]);
    await this.dlIdx(upd, day);
  }
  /* Продажу отменили (op = void: запись остаётся с пометкой x) или стёрли (op = del: запись убирается). */
  async dlMark(upd, day, id, op) {
    const key = 'dl:' + day, cur = key in upd ? upd[key] : await this.st.get(key);
    if (!Array.isArray(cur) || !cur.some(x => x.id === id)) return;
    upd[key] = op === 'del' ? cur.filter(x => x.id !== id) : cur.map(x => x.id === id ? Object.assign({}, x, { x: 1 }) : x);
  }
  /* Итоги за days дней (1, 7, 30 или 365). cid — только этого доставщика, пусто — все. Для строк списка подкладывает товары, телефон и адрес из заказа. */
  async dlvStats(cid, days, lim, cap) {
    await this.ensureDlv();
    days = DL_RANGES.includes(days) ? days : 7;
    const max = cap || DL_LIM_MAX;
    lim = Number.isInteger(lim) ? Math.max(DL_LIM, Math.min(max, lim)) : DL_LIM;
    const today = dayOf(new Date().toISOString());
    const idx = ((await this.st.get('dlx')) || []).filter(d => d >= addDays(today, -(2 * days - 1)));
    const map = await this.getMany(idx.map(d => 'dl:' + d));
    const recs = [];
    idx.forEach(d => { const a = map.get('dl:' + d); if (Array.isArray(a)) a.forEach(x => recs.push(Object.assign({ day: d }, x))); });
    const r = dlvBuild({ days, today, recs, since: (await this.st.get('dl0')) || today, cid: cid || '', lim });
    // что ещё не выдано, на сейчас (не за период): новые и в работе (принят, готов); у доставщика ещё и ничьи заказы, свои закреплённые считаются в любом случае
    const op = { nw: { n: 0, sum: 0 }, wk: { n: 0, sum: 0 } };
    (await this.getOrders((await this.st.get('act')) || [])).forEach(o => {
      if (!dlOk(o) || o.fs || !NEXT[o.status] || (cid && o.cr && o.cr !== cid)) return;
      const a = o.status === 'new' ? op.nw : op.wk;
      a.n += 1; a.sum += Number(o.total) || 0;
    });
    r.op = op;
    const om = new Map((await this.getOrders(r.list.map(x => x.id))).map(o => [o.id, o]));
    r.list.forEach(x => {
      const o = om.get(x.id);
      if (!o) return;
      x.ph = cleanStr(o.phone || '', 25); x.ad = cleanStr(o.address || '', 200);
      x.it = (o.items || []).slice(0, 100).map(it => ({ id: it.id, name: it.name, uz: it.uz || '', amount: it.amount, unit: it.unit, price: it.price, qty: it.qty, bp: it.bp, box: it.box, blk: it.blk }));
    });
    // у заказов «в долг»: dc = 1, если долг по ним уже погашен (смотрим журнал расчётов покупателя)
    const dc = r.list.filter(x => x.pm === 'credit' && !x.x && om.get(x.id) && om.get(x.id).uid);
    if (dc.length) {
      const uids = [...new Set(dc.map(x => om.get(x.id).uid))], lgs = await this.getMany(uids.map(u => 'lg:' + u));
      uids.forEach(u => {
        const ids = dc.filter(x => om.get(x.id).uid === u).map(x => x.id), done = lgClosed(lgs.get('lg:' + u), ids), ow = lgOwe(lgs.get('lg:' + u), ids);
        dc.forEach(x => { if (done.has(x.id)) x.dc = 1; if (ow.has(x.id)) x.ow = ow.get(x.id); });
      });
    }
    return r;
  }
  /* Записи журнала доставки и оценки за месяц mon: общие для всех доставщиков */
  async crMonData(mon) {
    await this.ensureDlv();
    const idx = ((await this.st.get('dlx')) || []).filter(d => d.slice(0, 7) === mon);
    const map = await this.getMany(idx.map(d => 'dl:' + d)), recs = [];
    idx.forEach(d => { const a = map.get('dl:' + d); if (Array.isArray(a)) a.forEach(x => recs.push(Object.assign({ day: d }, x))); });
    return { recs, rates: (await this.st.get('rtl')) || [] };
  }
  crStatsWith(c, mon, cur, data) {
    const t = crMonth(data.recs, data.rates, c.id, mon);
    t.d = Number((c.dco || {})[mon]) || 0;
    const r = crGoals(c.kg, t), pct = crPct(c), pe = agEarn(t.s, pct);
    return { mon, cur, id: c.id, name: c.name, n: t.n, s: t.s, f: t.f, d: t.d, rn: t.rn, goals: r.goals, bonus: r.bonus, pct, pe, earn: pe + r.bonus };
  }
  /* цели доставщика за месяц (не позже текущего) */
  async crStats(c, monQ) {
    const cur = dayOf(new Date().toISOString()).slice(0, 7), mon = agMon(monQ, cur), data = await this.crMonData(mon);
    const all = (await this.crList()).filter(x => x.on !== false).map(x => this.crStatsWith(x, mon, cur, data));
    return Object.assign(this.crStatsWith(c, mon, cur, data), { rk: teamRank(all, c.id) });   // место среди доставщиков по заработку
  }
  /* «Команда → Цели»: свои агенты и доставщики, их цели и бонусы за месяц */
  async teamGoals(monQ) {
    const cur = dayOf(new Date().toISOString()).slice(0, 7), mon = agMon(monQ, cur), data = await this.crMonData(mon);
    const cr = (await this.crList()).map(c => Object.assign(this.crStatsWith(c, mon, cur, data), { on: c.on !== false, joined: !!c.uid }));
    const ag = await Promise.all((await this.sgList()).map(async g => {
      const x = await this.sgStats(g, mon);
      return { id: g.id, name: g.name, on: g.on !== false, joined: !!g.uid, goals: x.goals, bonus: x.bonus, pe: x.pe, pct: Number(x.pct) || 0, err: x.err };
    }));
    return { mon, cur, ag, cr };
  }
  /* Процент комиссии площадки: у первого дистрибьютора по умолчанию 0, у остальных его ставит площадка при создании. */
  async getPct() { const p = await this.st.get('cpct'); return typeof p === 'number' && p >= 0 && p <= COMM_MAX ? p : 0; }
  /* Выданные заказы за период (дни включительно): сколько, на какую сумму товаров, какая комиссия, сколько заказов сейчас в работе. */
  async commRange(from, to) {
    await this.ensureReports();
    const days = ((await this.st.get('rpx')) || []).filter(d => d >= from && d <= to);
    const map = await this.getMany(days.map(d => 'rp:' + d));
    const out = { pct: await this.getPct(), n: 0, base: 0, cm: 0, active: ((await this.st.get('act')) || []).length };
    map.forEach(r => { out.n += Number(r.n) || 0; out.base += commBase(r); out.cm += Number(r.cm) || 0; });
    return out;
  }
  /* Для отчётов дистрибьютора: комиссия за этот и прошлый месяц. */
  async commSummary() {
    const today = dayOf(new Date().toISOString());
    const first = today.slice(0, 7) + '-01', last = addDays(first, -1), pfirst = last.slice(0, 7) + '-01';
    const cur = await this.commRange(first, today), prev = await this.commRange(pfirst, last);
    const pick = (m, x) => ({ m, n: x.n, base: x.base, cm: x.cm });
    return { pct: cur.pct, cur: pick(first.slice(0, 7), cur), prev: pick(last.slice(0, 7), prev) };
  }
  /* --- оплата комиссии владельцу --- */
  /* Начислено за всё время. Число ctot растёт с каждым выданным заказом и не зависит от того, что записи старых дней удаляются;
     при первом обращении оно считается по записям дней, которые есть. */
  async commAccrued() {
    const t = await this.st.get('ctot');
    if (typeof t === 'number') return t;
    const t0 = (await this.commRange('', '9999-12-31')).cm;
    await this.st.put('ctot', t0);
    return t0;
  }
  async cpays() { const a = await this.st.get('cpay'); return Array.isArray(a) ? a : []; }
  /* Для экрана «Комиссия»: сколько начислено, подтверждено, что к оплате, платежи. bad — отклонённые и отменённые владельцем платежи, которых продавец ещё не видел. */
  async commState() {
    const pays = await this.cpays(), seen = String((await this.st.get('cseen')) || '');
    let paid = Number(await this.st.get('cpo')) || 0, nw = 0, ws = 0, bad = 0;
    for (const p of pays) {
      if (p.st === 'ok') paid += p.a;
      else if (p.st === 'wait') { nw++; ws += p.a; }
      else if ((p.st === 'no' || (p.st === 'void' && p.vo)) && String(p.dt || '') > seen) bad++;
    }
    const acc = await this.commAccrued();
    return { pct: await this.getPct(), acc, paid, due: acc - paid, nw, ws, bad, pays: pays.slice(0, CP_SHOW).map(cpPub) };
  }
  /* Сохраняет платежи; сверх CP_CAP самые старые (не ждущие) уходят, подтверждённые сворачиваются в cpo. */
  async cpSave(pays) {
    let cpo = Number(await this.st.get('cpo')) || 0;
    while (pays.length > CP_CAP) {
      let i = pays.length - 1;
      while (i >= 0 && pays[i].st === 'wait') i--;
      if (i < 0) break;
      const d = pays.splice(i, 1)[0];
      if (d.st === 'ok') cpo += d.a;
    }
    await this.st.put({ cpay: pays, cpo });
  }
  /* Продавец отметил оплату: платёж ждёт подтверждения, владельцам уходит сообщение с кнопками. */
  async commPay(b, u) {
    const a = typeof b.a === 'number' ? intIn(b.a, 1, MAX_PAY) : null;
    if (a === null) return json({ error: 'bad_amount' }, 400);
    const pays = await this.cpays();
    if (pays.filter(p => p.st === 'wait').length >= CP_WAIT_MAX) return json({ error: 'too_many' }, 429);
    const p = { id: randId(8), a, note: cleanStr(b.note, CP_NOTE), st: 'wait', at: new Date().toISOString(), by: u.id, bn: whoName(u), src: 's' };
    pays.unshift(p);
    await this.cpSave(pays);
    if (this.env.HUB) {
      try {
        const st = await this.commState();
        const r = await hubCall(this.env, '/__/comm-notify', { ev: 'new', did: this.did, p: cpPub(p), due: st.due, origin: this.origin });
        const ms = r && Array.isArray(r.ms) ? r.ms : [];
        if (ms.length) {
          const cur = await this.cpays(), mine = cur.find(x => x.id === p.id);
          if (mine) { mine.ms = ms; await this.st.put('cpay', cur); }
        }
      } catch (e) { console.error('comm notify failed', e && e.message || e); }
    }
    return json({ comm: await this.commState(), id: p.id });
  }
  /* Решение по платежу. act: ok / no (платёж ждёт), void (владелец отменяет подтверждённый), cancel (продавец отзывает свой ждущий),
     add (владелец записывает полученную оплату). by — кто решил. Повторное нажатие ничего не меняет и не шлёт сообщений заново. */
  async commAct(b) {
    const act = String(b.act || '');
    const by = b.by && typeof b.by === 'object' ? { id: Number(b.by.id) || 0, name: whoName(b.by) } : { id: 0, name: '' };
    const pays = await this.cpays(), now = new Date().toISOString();
    let p;
    if (act === 'add') {
      const a = typeof b.a === 'number' ? intIn(b.a, 1, MAX_PAY) : null;
      if (a === null) return { status: 400, error: 'bad_amount' };
      p = { id: randId(8), a, note: cleanStr(b.note, CP_NOTE), st: 'ok', at: now, dt: now, by: by.id, bn: by.name, dn: by.name, src: 'o' };
      pays.unshift(p);
    } else {
      const to = { ok: 'ok', no: 'no', void: 'void', cancel: 'void' }[act];
      if (!to) return { status: 400, error: 'bad_request' };
      p = pays.find(x => x.id === String(b.id || ''));
      if (!p) return { status: 404, error: 'not_found' };
      if (p.st === to && (act !== 'void' || p.vo) && (act !== 'cancel' || !p.vo)) return { status: 200, same: true, p: cpPub(p) };
      if (p.st !== (act === 'void' ? 'ok' : 'wait')) return { status: 409, error: 'state', p: cpPub(p) };
      p.st = to; p.dt = now; p.dn = by.name;
      if (act === 'void') p.vo = 1;
    }
    await this.cpSave(pays);
    const st = await this.commState();
    // владельцам: сообщения под платежом теряют кнопки и получают итог
    if (this.env.HUB && p.ms && p.ms.length) {
      try { await hubCall(this.env, '/__/comm-notify', { ev: 'done', did: this.did, p: cpPub(p), ms: p.ms, act, by: by.name, due: st.due, origin: this.origin }); }
      catch (e) { console.error('comm notify failed', e && e.message || e); }
    }
    // продавцам: что решил владелец (кроме самого решившего и случая, когда продавец сам отозвал платёж)
    if (act !== 'cancel') await this.commTell(p, act, st.due, by.id);
    return { status: 200, p: cpPub(p), comm: st };
  }
  async commTell(p, act, due, skip) {
    const text = biL(() => {
      const d = due >= 0 ? L('К оплате сейчас: ', 'Hozir toʻlanishi kerak: ') + money(due) : L('Аванс: ', 'Avans: ') + money(-due);
      if (act === 'ok') return L('✅ Оплата комиссии подтверждена: ' + money(p.a) + '.\n', '✅ Komissiya toʻlovi tasdiqlandi: ' + money(p.a) + '.\n') + d;
      if (act === 'no') return L('❌ Оплата комиссии не подтверждена: ' + money(p.a) + '. Владелец не получил эти деньги. Проверьте и введите сумму заново.\n',
        '❌ Komissiya toʻlovi tasdiqlanmadi: ' + money(p.a) + '. Egasi bu pulni olmadi. Tekshirib, summani qaytadan kiriting.\n') + d;
      if (act === 'void') return L('↩️ Владелец отменил подтверждённую оплату: ' + money(p.a) + '.\n', '↩️ Egasi tasdiqlangan toʻlovni bekor qildi: ' + money(p.a) + '.\n') + d;
      return L('💰 Владелец записал полученную оплату комиссии: ' + money(p.a) + '.\n', '💰 Egasi olingan komissiya toʻlovini yozdi: ' + money(p.a) + '.\n') + d;
    });
    const url = /^https:\/\/(?!internal)/.test(this.origin || '') ? this.origin : '';
    for (const aid of (await this.st.get('admins')) || []) {
      if (aid === skip) continue;
      try { await this.tg('sendMessage', Object.assign({ chat_id: aid, text }, url ? { reply_markup: openBtn(url, btn2('Komissiya', 'Комиссия'), commUrl(url, this.did)) } : {})); }
      catch (e) { console.error('comm tell failed', e && e.message || e); }
    }
  }
  /* Кнопки владельца под сообщением: «Получил» и «Не получил». */
  async onCommCb(cq, parsed, answer) {
    const uid = cq.from && cq.from.id;
    if (!uid || !this.env.HUB || !(await this.isOwnerUid(uid))) return answer(ans2('Нет доступа', 'Ruxsat yoʻq'), true);
    const act = parsed.to === 'ok' ? 'ok' : parsed.to === 'no' ? 'no' : '';
    if (!act) return answer('');
    const r = await this.commAct({ act, id: parsed.id, by: cq.from });
    if (r.error === 'not_found') return answer(ans2('Платёж не найден', 'Toʻlov topilmadi'), true);
    if (r.error) return answer(ans2('Этот платёж уже обработан', 'Bu toʻlov allaqachon koʻrib chiqilgan'), true);
    const a = r.p.a;
    if (r.same) return answer(act === 'ok' ? ans2('Уже подтверждено: ' + num(a) + ' сум', 'Allaqachon tasdiqlangan: ' + num(a) + ' soʻm') : ans2('Уже отмечено: не получено', 'Allaqachon belgilangan: olinmadi'));
    return answer(act === 'ok' ? ans2('Подтверждено: ' + num(a) + ' сум', 'Tasdiqlandi: ' + num(a) + ' soʻm') : ans2('Отмечено: не получено', 'Belgilandi: olinmadi'));
  }
  async getProd() { return normProd(await this.st.get('prod')); }
  async getStk() { const s = await this.st.get('stk'); return s && typeof s === 'object' ? s : {}; }
  async pubProd(admin) { const p = publicProd(await this.getProd(), await this.getStk(), !!admin); return admin ? await this.withWait(p) : p; }
  /* Новые строки журнала + прежние (последние JR_CAP). Возвращает массив для записи. */
  async jrWith(rows) { return rows.concat((await this.st.get('jr')) || []).slice(0, JR_CAP); }
  /* Сколько штук товара сейчас отложено под активные заказы (нужно, когда учёт товара включают заново). */
  async reservedFor(id) {
    let r = 0;
    for (const o of await this.getOrders((await this.st.get('act')) || [])) if (o.rs && o.rs[id]) r = r2(r + o.rs[id]);
    return r;
  }
  /* Предупреждение продавцам: товар закончился или стало меньше порога. rows: {title,before,after,low,q,r}. */
  async stockAlert(rows) {
    const hit = x => x.after < x.before && (x.after === 0 || (x.low > 0 && x.after <= x.low && x.before > x.low));
    if (!rows.some(hit)) return;
    let text = biL(() => {
      const uz = LANG === 'uz', lines = [];
      for (const x of rows) {
        if (!hit(x)) continue;
        const t = uz ? x.titleUz || x.title : x.title;
        if (x.after === 0) lines.push(L('🚫 ' + t + ': доступного остатка нет (на складе ' + x.q + ', в заказах ' + x.r + ').', '🚫 ' + t + ': mavjud qoldiq yoʻq (omborda ' + x.q + ', buyurtmalarda ' + x.r + ').'));
        else lines.push(L('⚠️ ' + t + ': осталось ' + qtyStr(x.p, x.after) + ' (порог ' + x.low + ').', '⚠️ ' + t + ': ' + qtyTa(x.p, x.after) + ' qoldi (chegara ' + x.low + ').'));
      }
      return L('Остатки на складе:\n', 'Ombordagi qoldiqlar:\n') + lines.join('\n');
    });
    if (text.length > TEXT_MAX) text = text.slice(0, TEXT_MAX - 1) + '…';
    for (const aid of (await this.st.get('admins')) || []) await this.tg('sendMessage', { chat_id: aid, text });
  }
  async isAdmin(uid) { return ((await this.st.get('admins')) || []).includes(uid); }
  /* Публичный адрес /api/config читают все, но продавцу нужен каталог целиком (с черновиками): узнаём его, если Telegram-подпись приложена. */
  async adminIn(request) {
    const h = request.headers.get('x-init-data');
    if (!h || !this.env.BOT_TOKEN) return false;
    const au = await verifyInitData(h, this.env.BOT_TOKEN);
    return !au.err && await this.isAdmin(au.user.id);
  }

  /* --- Telegram --- */
  /* Telegram у «аккаунта-заготовки» (продажа на месте, покупатель ещё не заходил) нет: сообщение не отправляется, как у покупателя, остановившего бота */
  tg(method, payload) { return payload && isVu(Number(payload.chat_id)) ? Promise.resolve({ ok: false, description: 'virtual account' }) : tgApi(this.env.BOT_TOKEN, method, payload); }
  editCard(m, card) {
    return this.tg('editMessageText', { chat_id: m.chat_id, message_id: m.message_id, text: card.text, reply_markup: card.reply_markup });
  }
  async webhookSecret() { return sha256hex('shop-webhook:' + this.env.BOT_TOKEN); }

  /* Отправляет файл в чат (sendDocument). Telegram принимает его только как multipart-форму. */
  async tgDoc(chatId, name, bytes, mime, caption) {
    if (!this.env.BOT_TOKEN) return { ok: false, description: 'BOT_TOKEN не задан' };
    try {
      const fd = new FormData();
      fd.append('chat_id', String(chatId));
      if (caption) fd.append('caption', caption.slice(0, 1000));
      fd.append('document', new Blob([bytes], { type: mime }), name);
      const r = await fetch(TG_API + this.env.BOT_TOKEN + '/sendDocument', { method: 'POST', body: fd, signal: AbortSignal.timeout(30000) });
      return await r.json();
    } catch (e) {
      return { ok: false, description: String(e && e.message || e) };
    }
  }

  /* Отправляет фото (sendPhoto multipart). Ответ Telegram как есть. */
  async tgPhoto(chatId, bytes, caption, extra, fname) {
    if (!this.env.BOT_TOKEN) return { ok: false, description: 'BOT_TOKEN не задан' };
    if (isVu(Number(chatId))) return { ok: false, description: 'virtual account' };
    try {
      const fd = new FormData();
      fd.append('chat_id', String(chatId));
      if (caption) fd.append('caption', caption.slice(0, 1000));
      // extra: другие поля sendPhoto (например, reply_markup), объекты уходят строкой JSON
      if (extra) for (const k of Object.keys(extra)) fd.append(k, typeof extra[k] === 'string' ? extra[k] : JSON.stringify(extra[k]));
      fd.append('photo', new Blob([bytes], { type: 'image/jpeg' }), fname || 'nakladnaya.jpg');
      const r = await fetch(TG_API + this.env.BOT_TOKEN + '/sendPhoto', { method: 'POST', body: fd, signal: AbortSignal.timeout(30000) });
      return await r.json();
    } catch (e) {
      return { ok: false, description: String(e && e.message || e) };
    }
  }
  /* --- выгрузки --- */
  /* Заказы для сборочного листа: названные по номерам или все «новые» и «в работе» (можно только на один день). */
  /* Файл документа (doc) для Telegram: имя, HTML и подпись на языке lang */
  async docFile(doc, orders, cut, lang) {
    orders = await this.withOwe(orders);
    const shop = (await this.getCfg()).shop, html = docHtml(doc, orders, shop, await this.getProd(), cut || 0, lang);
    setLang(XL_LANG(lang));
    const day = dayOf(new Date().toISOString()).slice(5).split('-').reverse().join('-'), sum = orders.reduce((a, o) => a + (Number(o.total) || 0), 0), sn = (shop && shop.name) || DEFAULT.shop.name;
    const name = doc === 'reg' ? 'reestr-' + day + '.html' : doc === 'inv' ? (orders.length === 1 ? 'nakladnaya-' + orders[0].id + '.html' : 'nakladnye-' + day + '.html') : 'sborka-' + day + '.html';
    const head = doc === 'reg' ? L('Реестр: заказов ' + orders.length + ' на ' + money(sum) + '.', 'Reyestr: ' + orders.length + ' ta buyurtma, ' + money(sum) + '.')
      : doc === 'inv' ? (orders.length === 1 ? L('Накладная № ' + orders[0].id + ' на ' + money(orders[0].total) + '. Оплата: ' + docPayTxt(orders[0]).toLowerCase() + '.', 'Yuk xati № ' + orders[0].id + ', ' + money(orders[0].total) + '. Toʻlov: ' + docPayTxt(orders[0]).toLowerCase() + '.') : L('Накладные: ' + orders.length + '.', 'Yuk xatlari: ' + orders.length + ' ta.'))
      : L('Сборочный лист: заказов ' + orders.length + '.', 'Yigʻish roʻyxati: ' + orders.length + ' ta buyurtma.');
    return { name, bytes: new TextEncoder().encode(html), mime: 'text/html', caption: sn + ': ' + head + ' ' + L('Файл открывается в Telegram, его можно распечатать.', 'Fayl Telegramda ochiladi, uni chop etish mumkin.') };
  }
  /* Кому можно отправить документ: доставщики (реестр и накладные: только их заказы), покупатели (накладные: только свой заказ),
     другие продавцы компании (весь документ). ok — бот может написать (человек вошёл в бот, не отключён). */
  async docRecips(b, uid) {
    const p = await this.pickOrders({ ids: b.ids }), orders = p.orders, doc = b.doc, out = [];
    if (doc !== 'pick') {
      const crs = new Map((await this.crList()).map(c => [c.id, c]));
      const by = new Map();
      orders.forEach(o => { if (o.cr && crs.has(o.cr)) by.set(o.cr, (by.get(o.cr) || []).concat([o])); });
      by.forEach((l, id) => { const c = crs.get(id); out.push({ k: 'cr:' + id, g: 'cr', name: c.name, n: l.length, ok: !!c.uid && c.on !== false, why: !c.uid ? 'nojoin' : c.on === false ? 'off' : '' }); });
    }
    if (doc === 'inv') {
      const by = new Map();
      orders.forEach(o => {
        if (o.uid && !isVu(o.uid)) { const x = by.get(o.uid) || { k: 'b:' + o.uid, g: 'b', name: o.org || o.name || '', n: 0, ids: [], ok: true, why: '' }; x.n++; x.ids.push(o.id); by.set(o.uid, x); }
        else out.push({ k: 'x:' + o.id, g: 'b', name: o.org || o.name || '', n: 1, ids: [o.id], ok: false, why: 'noapp' });
      });
      by.forEach(x => out.push(x));
    }
    const ad = ((await this.st.get('admins')) || []).filter(a => a !== uid);
    out.push({ k: 'sl', g: 'sl', name: '', n: ad.length, ok: ad.length > 0, why: ad.length ? '' : 'none' });
    return { doc, n: orders.length, cut: p.cut, to: out };
  }
  /* Отправка: каждому получателю свой файл через бота; ответ — кому дошло */
  async docSend(b, uid) {
    const lang = b.lang === 'uz' ? 'uz' : 'ru', doc = b.doc, want = new Set(b.send.filter(x => typeof x === 'string').slice(0, 200));
    const rc = await this.docRecips(b, uid), p = await this.pickOrders({ ids: b.ids }), res = [];
    const crs = new Map((await this.crList()).map(c => [c.id, c]));
    for (const x of rc.to) {
      if (!want.has(x.k)) continue;
      if (!x.ok) { res.push({ k: x.k, ok: false }); continue; }
      let chats = [], list = p.orders, lg = lang;
      if (x.g === 'cr') { const c = crs.get(x.k.slice(3)); chats = [c.uid]; list = p.orders.filter(o => o.cr === c.id); }
      else if (x.g === 'b') { chats = [Number(x.k.slice(2))]; list = p.orders.filter(o => x.ids.includes(o.id)); lg = list[0] && list[0].lang === 'uz' ? 'uz' : list[0] && list[0].lang === 'ru' ? 'ru' : lang; }
      else chats = ((await this.st.get('admins')) || []).filter(a => a !== uid);
      let good = chats.length > 0;
      for (const ch of chats) {
        try { const f = await this.docFile(doc, list, 0, lg), sent = await this.tgDoc(ch, f.name, f.bytes, f.mime, f.caption); if (!sent || !sent.ok) good = false; }
        catch (e) { good = false; }
      }
      res.push({ k: x.k, ok: good });
    }
    return { ok: true, res };
  }
  async pickOrders(b) {
    let orders;
    if (Array.isArray(b.ids)) {
      const ids = [...new Set(b.ids.filter(x => typeof x === 'string' && /^[A-Za-z0-9-]{1,12}$/.test(x)))].slice(0, PICK_MAX);
      orders = await this.getOrders(ids);
    } else {
      orders = (await this.getOrders((await this.st.get('act')) || [])).filter(o => o.status === 'new' || o.status === 'accepted');
      const day = typeof b.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.day) ? b.day : '';
      if (day) orders = orders.filter(o => String(o.pickupAt).slice(0, 10) === day);
    }
    orders.sort((a, c) => String(a.pickupAt).localeCompare(String(c.pickupAt)) || String(a.createdAt).localeCompare(String(c.createdAt)));
    return { orders: orders.slice(0, PICK_MAX), cut: Math.max(0, orders.length - PICK_MAX) };
  }
  async allOrders() {
    return this.getOrders(((await this.st.get('act')) || []).concat((await this.st.get('hist')) || []));
  }
  /* Резервная копия: архив с backup.json (всё, что хранит бот), фото товаров и коротким описанием. Токен и код продавца в хранилище не лежат. */
  async backupFiles(lang) {
    await this.ensureClients();
    const prod = await this.getProd(), orders = await this.allOrders();
    const idx = await this.clientsIdx(), cmap = await this.getMany(idx.map(x => 'c:' + x));
    // все фото всех товаров: первое как photos/<товар>.jpg, второе и третье как photos/<товар>-2.jpg и -3.jpg
    const withPhoto = [];
    prod.items.forEach(it => photoVers(it).forEach((v, i) => withPhoto.push({ id: it.id, n: i + 1 })));
    const photos = [];
    let used = 0;
    for (let i = 0; i < withPhoto.length; i += 20) {
      const part = withPhoto.slice(i, i + 20);
      const m = await this.getMany(part.map(x => photoKey(x.id, x.n)));
      for (const x of part) {
        const b = m.get(photoKey(x.id, x.n));
        if (!b || !b.length) continue;
        const u = b instanceof Uint8Array ? b : new Uint8Array(b);
        if (used + u.length > BACKUP_PHOTO_BUDGET) continue;
        used += u.length;
        photos.push({ name: 'photos/' + x.id + (x.n > 1 ? '-' + x.n : '') + '.jpg', data: u });
      }
    }
    const at = new Date().toISOString();
    const data = {
      kind: 'distro-backup', v: 1, at,
      cfg: await this.getCfg(), prod, stk: await this.getStk(), jr: (await this.st.get('jr')) || [],
      stats: (await this.st.get('stats')) || { doneSum: 0, doneCount: 0 },
      admins: (await this.st.get('admins')) || [],
      act: (await this.st.get('act')) || [], hist: (await this.st.get('hist')) || [],
      orders: orders.map(o => { const x = Object.assign({}, o); delete x.msgs; delete x.cm; return x; }),
      clients: idx.map(x => cmap.get('c:' + x)).filter(Boolean),
      reports: await this.reportsDump(),
      debts: await this.debtsDump(),
      couriers: await this.couriersDump(),
      photos: { saved: photos.length, of: withPhoto.length }
    };
    const shopN = (data.cfg.shop && data.cfg.shop.name) || '';
    setLang(XL_LANG(lang));
    const readme = L('Резервная копия продавца «' + shopN + '»\r\nСоздана: ' + shopTime(at) + ' (время склада)\r\n\r\n'
      + 'backup.json — настройки, каталог, остатки, заказы, покупатели.\r\nphotos/ — фото товаров (' + photos.length + ' из ' + withPhoto.length + ').\r\n\r\n'
      + 'Файл не содержит токена бота и кода продавца. Храните его в надёжном месте: в нём телефоны и адреса покупателей.\r\n'
      + 'Чтобы вернуть данные, передайте этот файл разработчику бота.\r\n',
      '«' + shopN + '» sotuvchisining zaxira nusxasi\r\nYaratilgan: ' + shopTime(at) + ' (ombor vaqti)\r\n\r\n'
      + 'backup.json — sozlamalar, katalog, qoldiqlar, buyurtmalar, xaridorlar.\r\nphotos/ — mahsulot rasmlari (' + withPhoto.length + ' tadan ' + photos.length + ' tasi).\r\n\r\n'
      + 'Fayl bot tokenini va sotuvchi kodini oʻz ichiga olmaydi. Uni ishonchli joyda saqlang: unda xaridorlarning telefon raqamlari va manzillari bor.\r\n'
      + 'Maʼlumotlarni tiklash uchun bu faylni bot dasturchisiga bering.\r\n');
    setLang('ru');
    return {
      files: [{ name: 'backup.json', data: enc.encode(JSON.stringify(data)) }, { name: 'README.txt', data: enc.encode(readme) }].concat(photos),
      info: { orders: orders.length, clients: data.clients.length, photos: photos.length, photosOf: withPhoto.length }
    };
  }
  /* Доставщики и их журналы кассы для резервной копии (без ссылок-приглашений). */
  async couriersDump() {
    const list = await this.crList();
    const map = await this.getMany(list.map(c => 'cc:' + c.id));
    return list.map(c => ({ courier: Object.assign({}, c, { tok: '' }), log: map.get('cc:' + c.id) || null }));
  }
  /* Журналы расчётов магазинов с непогашенным долгом (или переплатой) для резервной копии. */
  async debtsDump() {
    const idx = (await this.st.get('dbi')) || [];
    const keys = [];
    idx.forEach(u => { keys.push('lh:' + u, 'lg:' + u); });
    const map = await this.getMany(keys);
    return idx.map(u => ({ uid: u, head: map.get('lh:' + u) || null, log: map.get('lg:' + u) || null }));
  }
  /* Записи продаж по дням для резервной копии. */
  async reportsDump() {
    await this.ensureReports();
    const idx = (await this.st.get('rpx')) || [];
    const map = await this.getMany(idx.map(d => 'rp:' + d));
    const days = {};
    idx.forEach(d => { const v = map.get('rp:' + d); if (v) days[d] = v; });
    return { since: (await this.st.get('rp0')) || '', days };
  }
  /* Собирает файл выгрузки. kind: orders | clients | backup | catalog | report | debts | pick. Возвращает {name, bytes, mime, caption, n} или {err}. */
  async makeExport(kind, b) {
    const uz = !!b && b.lang === 'uz', lang = uz ? 'uz' : 'ru';
    setLang(lang);
    const day = ymd(shopNow());
    if (kind === 'orders') {
      const orders = await this.withOwe(await this.allOrders());
      return { name: 'orders-' + day + '.xlsx', bytes: xlsxBuild(ordersSheets(orders, lang)), mime: XLSX_MIME, n: orders.length,
        caption: uz ? 'Buyurtmalar: ' + orders.length + ' (faol va oxirgi yakunlanganlar). Excelda oching.' : 'Заказы: ' + orders.length + ' (активные и последние завершённые). Откройте в Excel.' };
    }
    if (kind === 'clients') {
      await this.ensureClients();
      const idx = await this.clientsIdx(), map = await this.getMany(idx.map(x => 'c:' + x));
      const list = idx.map(x => map.get('c:' + x)).filter(Boolean);
      // тип точки живёт в общей базе (Hub); если она недоступна, колонка остаётся пустой, выгрузка не ломается
      let types = {};
      try { const r = await hubCall(this.env, '/__/types', { uids: list.map(c => c.uid) }); if (r && r.ty && typeof r.ty === 'object') types = r.ty; } catch (e) { console.error('types failed', e && e.message || e); }
      return { name: 'clients-' + day + '.xlsx', bytes: xlsxBuild(clientsSheets(list, lang, types)), mime: XLSX_MIME, n: list.length, caption: uz ? 'Xaridorlar: ' + list.length + '. Excelda oching.' : 'Покупатели: ' + list.length + '. Откройте в Excel.' };
    }
    if (kind === 'backup') {
      const bk = await this.backupFiles(lang);
      return { name: 'backup-' + day + '.zip', bytes: zipStore(bk.files), mime: 'application/zip', n: bk.info.orders,
        caption: uz ? 'Zaxira nusxasi: buyurtmalar ' + bk.info.orders + ', xaridorlar ' + bk.info.clients + ', rasmlar ' + bk.info.photos + (bk.info.photos < bk.info.photosOf ? ' (' + bk.info.photosOf + ' tadan)' : '') + '. Faylni ishonchli joyda saqlang.'
          : 'Резервная копия: заказов ' + bk.info.orders + ', покупателей ' + bk.info.clients + ', фото ' + bk.info.photos + (bk.info.photos < bk.info.photosOf ? ' из ' + bk.info.photosOf : '') + '. Сохраните файл в надёжном месте.' };
    }
    if (kind === 'catalog') {
      const prod = await this.getProd();
      return { name: 'catalog-' + day + '.xlsx', bytes: xlsxBuild(catalogSheets(prod, uz ? 'uz' : 'ru')), mime: XLSX_MIME, n: prod.items.length,
        caption: uz ? 'Katalog: mahsulotlar ' + prod.items.length + '. Narxlarni tuzating, faylni saqlang va ilovada yuklang: Katalog → Prays yuklash.'
          : 'Каталог: товаров ' + prod.items.length + '. Измените цены, сохраните файл и загрузите его в приложении: Каталог → Загрузить прайс.' };
    }
    if (kind === 'report') {
      const r = await this.report(Number(b && b.days));
      return { name: 'report-' + day + '.xlsx', bytes: xlsxBuild(reportSheets(r, lang)), mime: XLSX_MIME, n: r.tot.n,
        caption: uz ? 'Hisobot, ' + r.days + ' kun: buyurtmalar ' + r.tot.n + ', summa ' + num(r.tot.sum) + ' soʻm. Excelda oching.' : 'Отчёт за ' + r.days + ' дн.: заказов ' + r.tot.n + ', сумма ' + num(r.tot.sum) + ' сум. Откройте в Excel.' };
    }
    if (kind === 'dlv') {
      // итоги доставки: scope all — все доставщики, mine — только заказы, которые довёз сам продавец как доставщик
      const all = b && b.scope === 'all', me = all ? null : (await this.crList()).find(c => c.uid === b.uid);
      if (!all && !me) return { err: 'empty' };
      const r = await this.dlvStats(all ? '' : me.id, Number(b && b.days), DL_XLS_MAX, DL_XLS_MAX);
      if (!r.list.length) return { err: 'empty' };
      return { name: 'dostavka-' + day + '.xlsx', bytes: xlsxBuild(dlvSheets(r, lang, all ? 'all' : 'mine')), mime: XLSX_MIME, n: r.list.length,
        caption: uz ? 'Yetkazish natijalari, ' + r.days + ' kun: buyurtmalar ' + r.tot.n + ', summa ' + num(r.tot.sum) + ' soʻm. Excelda oching.' : 'Итоги доставки за ' + r.days + ' дн.: заказов ' + r.tot.n + ', сумма ' + num(r.tot.sum) + ' сум. Откройте в Excel.' };
    }
    if (kind === 'debts') {
      // f: all — все записи, over — просроченные, fl — спорные
      const f = b && ['all', 'over', 'fl'].includes(b.f) ? b.f : 'all';
      const dl = await this.debtList();
      const list = dl.debtors.filter(x => f === 'all' || (f === 'over' ? x.bal > 0 && x.days > 0 : x.fl > 0));
      if (!list.length) return { err: 'empty' };
      const map = await this.getMany(list.map(x => 'lg:' + x.uid));
      const owe = list.filter(x => x.bal > 0);
      return { name: 'debts-' + day + '.xlsx', bytes: xlsxBuild(debtsSheets(list, list.map(x => map.get('lg:' + x.uid) || null), lang)), mime: XLSX_MIME, n: list.length,
        caption: uz ? 'Qarzlar (' + (f === 'over' ? 'muddati oʻtgan' : f === 'fl' ? 'bahsli' : 'hammasi') + '): xaridorlar ' + list.length + ', qarzdor ' + num(owe.reduce((t, x) => t + x.bal, 0)) + ' soʻm, muddati oʻtgan ' + num(owe.reduce((t, x) => t + x.over, 0)) + ' soʻm. Excelda oching.'
          : 'Долги (' + (f === 'over' ? 'просроченные' : f === 'fl' ? 'спорные' : 'все') + '): покупателей ' + list.length + ', должны ' + num(owe.reduce((t, x) => t + x.bal, 0)) + ' сум, просрочено ' + num(owe.reduce((t, x) => t + x.over, 0)) + ' сум. Откройте в Excel.' };
    }
    if (kind === 'pick') {
      const p = await this.pickOrders(b || {});
      if (!p.orders.length) return { err: 'empty' };
      const doc = DOC_KIND.includes(b && b.doc) ? b.doc : '';
      if (doc) return Object.assign(await this.docFile(doc, p.orders, p.cut, lang), { n: p.orders.length });
      return { name: 'sborka-' + day + '.html', bytes: enc.encode(pickHtml(p.orders, (await this.getCfg()).shop, await this.getProd(), p.cut, lang)), mime: 'text/html', n: p.orders.length,
        caption: uz ? 'Yigʻish roʻyxati: buyurtmalar ' + p.orders.length + '. Faylni brauzerda oching va chop etish uchun Ctrl+P bosing.' : 'Сборочный лист: заказов ' + p.orders.length + '. Откройте файл в браузере и нажмите Ctrl+P, чтобы распечатать.' };
    }
    return { err: 'bad_request' };
  }

  /* --- защита кода продавца от перебора --- */
  async checkCode(code) {
    if (!this.env.ADMIN_CODE) return 'nocode';
    const f = (await this.st.get('fail')) || { n: 0, until: 0 };
    if (f.until > Date.now()) return 'locked';
    const a = await sha256hex('code:' + String(code || ''));
    const b = await sha256hex('code:' + this.env.ADMIN_CODE);
    if (safeEq(a, b)) {
      if (f.n) await this.st.put('fail', { n: 0, until: 0 });
      return 'ok';
    }
    f.n += 1;
    if (f.n >= 8) { f.n = 0; f.until = Date.now() + 3600 * 1000; }
    await this.st.put('fail', f);
    return 'bad';
  }

  /* --- маршрутизация --- */
  async fetch(request) {
    const url = new URL(request.url);
    this.origin = url.origin;
    const path = url.pathname, method = request.method;
    const did = request.headers.get('x-did') || MAIN;
    this.did = validDid(did) ? did : MAIN;
    try {
      // служебные запросы площадки (Hub): снаружи до них не добраться, Worker такие пути не пропускает
      if (path.startsWith('/__/')) return await this.internal(request, path);
      // хранилище, которое площадка не создавала, ничего не отдаёт (так нельзя «наплодить» пустых дистрибьюторов)
      if (this.did !== MAIN && !(await this.isBorn())) return json({ error: 'no_shop' }, 404);
      if (path === '/webhook' && method === 'POST') return await this.webhook(request);
      if (path === '/setup') return await this.setup(request);
      if ((method === 'GET' || method === 'HEAD') && path.startsWith('/img/')) return await this.image(path.slice(5), new URL(request.url).searchParams.get('n'));
      if ((method === 'GET' || method === 'HEAD') && path.startsWith('/vid/')) return await this.videoFile(path.slice(5), new URL(request.url).searchParams.get('t') === '1', request);
      if (path === '/api/config' && method === 'GET') { const adm = await this.adminIn(request); return json({ cfg: pubCfg(await this.getCfg(), adm), prod: await this.pubProd(adm), off: await this.isOff() }); }
      if (path.startsWith('/api/')) return await this.api(request, path, method);
      return json({ error: 'not_found' }, 404);
    } catch (e) {
      console.error('shop error', path, e && e.stack || e);
      return json({ error: 'server' }, 500);
    }
  }

  async isBorn() {
    if (this.born === undefined) this.born = !!(await this.st.get('born'));
    return this.born;
  }
  async isOff() { return !!(await this.st.get('off')); }

  /* --- связь с площадкой --- */
  /* Краткая карточка дистрибьютора для списка: название, сколько товаров, категории, есть ли доставка. */
  async summary() {
    const cfg = await this.getCfg(), prod = await this.getProd();
    const ok = prod.items.filter(isShown);   // в списке продавцов считаются только одобренные и не скрытые товары
    const cats = prod.cats.filter(c => ok.some(p => p.cat === c.id)).slice(0, 6).map(c => ({ name: c.name, uz: c.uz || '' }));
    return {
      name: cfg.shop.name || DEFAULT.shop.name, legal: cleanStr(cfg.shop.legal, 80), info: cleanStr(cfg.shop.info, 100), infoUz: cleanStr(cfg.shop.infoUz, 100), logo: cleanLogoV(cfg.shop.logo), items: ok.length, wait: prod.items.filter(i => i.ms === 'wait').length, cats,
      delivery: cfg.shop.delivery !== false, minOrder: Number(cfg.shop.minOrder) || 0,
      regions: cleanRegions(cfg.shop.regions), home: cleanRegion(cfg.shop.home), cat: cleanCat(cfg.shop.category), bz: cleanBz(cfg.shop.bazaar)
    };
  }
  /* Для витрины площадки: кто заказывал за последние POP_BUYER_DAYS дней (только номера, без имён) и какие товары чаще берут за POP_ITEM_DAYS дней.
     Берётся из дневных записей отчётов, то есть из выданных заказов. В список попадают только товары, которые можно заказать прямо сейчас. */
  async popData() {
    await this.ensureReports();
    const today = dayOf(new Date().toISOString());
    const from = addDays(today, -(POP_BUYER_DAYS - 1)), fromI = addDays(today, -(POP_ITEM_DAYS - 1));
    const idx = ((await this.st.get('rpx')) || []).filter(d => d >= from);
    const map = await this.getMany(idx.map(d => 'rp:' + d));
    const uids = new Set(), cnt = new Map();
    map.forEach((r, k) => {
      if (!r || typeof r !== 'object') return;
      (Array.isArray(r.cl) ? r.cl : []).forEach(c => { if (c && Number.isSafeInteger(c.uid)) uids.add(c.uid); });
      if (k.slice(3) >= fromI && r.v === 2) (Array.isArray(r.items) ? r.items : []).forEach(x => { if (x && x.id && Number(x.n) > 0) cnt.set(String(x.id), (cnt.get(String(x.id)) || 0) + Number(x.n)); });
    });
    const top = [];
    if (cnt.size && !(await this.isOff())) {
      const items = (await this.pubProd(false)).items;
      for (const it of items) {
        const n = cnt.get(it.id);
        if (!n || it.ms || it.on === false || it.av === 0 || !(Number(it.price) > 0)) continue;
        top.push({ id: it.id, n, name: cleanStr(it.name, 60), uz: cleanStr(it.uz || '', 60), amount: Number(it.amount) || 0, unit: it.unit || '', price: Math.round(Number(it.price)), pv: it.pv || '' });
      }
      top.sort((x, y) => y.n - x.n || (x.id < y.id ? -1 : 1));
    }
    return { uids: [...uids], top: top.slice(0, POP_SHOW) };
  }
  /* Есть ли такой базар в списке площадки (без площадки базаров нет). */
  async hubHasBz(id) {
    if (!this.env.HUB) return false;
    try { const h = await hubCall(this.env, '/__/bz-has', { id }); return !!(h && h.ok); }
    catch (e) { return false; }
  }
  /* Сообщает площадке о новом названии и составе каталога. Сбой не мешает продавцу: список обновится при следующем изменении. */
  async hubSync() {
    if (!this.env.HUB) return;
    try { await hubCall(this.env, '/__/sync', { did: this.did, summary: await this.summary() }); }
    catch (e) { console.error('hub sync failed', e && e.message || e); }
  }
  async hubOrdered(uid, prof) {
    if (!this.env.HUB) return;
    try { await this.hubClaimed(uid, await hubCall(this.env, '/__/ordered', { did: this.did, uid, prof })); }
    catch (e) { console.error('hub ordered failed', e && e.message || e); }
  }
  /* Площадка узнала в человеке покупателя, которому доставщик продал товар на месте: его прежние заказы и долг здесь переходят к настоящему аккаунту.
     Свой склад площадка не трогает сама (она вызвана из него же), поэтому перенос делает тот, кто её вызвал. */
  async hubClaimed(uid, r) {
    if (!r || !Array.isArray(r.rk)) return;
    for (const from of r.rk) {
      try { await this.rekey(Number(from), uid); } catch (e) { console.error('rekey failed', e && e.message || e); }
    }
  }
  /* Перенос записей «аккаунта-заготовки» (from) на настоящий аккаунт (to): заказы, карточка покупателя, журнал расчётов (долг).
     Если у настоящего аккаунта здесь уже есть свой журнал расчётов, журнал заготовки остаётся отдельной записью: слить два журнала без путаницы нельзя. */
  async rekey(from, to) {
    if (!isVu(from) || !Number.isSafeInteger(to) || isVu(to) || to <= 0) return { ok: false, err: 'bad_request' };
    const ids = (await this.st.get('m:' + from)) || [];
    const upd = {}, del = [];
    const mine = await this.getOrders(ids);
    mine.forEach(o => { o.uid = to; delete o.vu; upd['o:' + o.id] = o; });
    const have = await this.getOrders((await this.st.get('m:' + to)) || []);
    const all = have.concat(mine).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    if (ids.length) { upd['m:' + to] = [...new Set(all.map(o => o.id))].slice(0, 40); del.push('m:' + from); }
    const cf = await this.getClient(from);
    if (cf) {
      const ct = await this.getClient(to);
      if (ct) {
        ct.n += cf.n; ct.ds += cf.ds; ct.sum += cf.sum;
        if (!ct.name) ct.name = cf.name;
        if (!ct.phone) ct.phone = cf.phone;
        cf.addrs.forEach(a => { if (ct.addrs.length < MAX_ADDRS && !ct.addrs.some(x => sameAddr(x, a))) ct.addrs.push(a); });
        if (String(cf.last) > String(ct.last)) ct.last = cf.last;
        if (cf.note && !ct.note) ct.note = cf.note;
        if (cf.grp && !ct.grp) ct.grp = cf.grp;
        upd['c:' + to] = ct;
      } else { cf.uid = to; upd['c:' + to] = cf; }
      del.push('c:' + from);
      const cx = (await this.clientsIdx()).filter(x => x !== from);
      if (!cx.includes(to)) cx.push(to);
      upd.cx = cx;
    }
    const lf = await this.st.get('lg:' + from);
    let ledger = '';
    if (lf) {
      if (await this.st.get('lg:' + to)) ledger = 'kept';
      else {
        const hf = await this.st.get('lh:' + from);
        // покупатель теперь в Telegram: записи, которые некому было подтвердить, ждут его ответа в приложении (как «не получил сообщение»)
        (lf.rows || []).forEach(r => { if (r.cf === 'nt') r.cf = 'na'; });
        upd['lg:' + to] = lf;
        if (hf) { const pd = lgPend(lf.rows || []); Object.assign(hf, { uid: to, fl: pd.fl, na: pd.na, cwt: pd.cwt }); upd['lh:' + to] = hf; }
        del.push('lg:' + from, 'lh:' + from);
        const dbi = (await this.st.get('dbi')) || [];
        if (dbi.includes(from)) upd.dbi = dbi.filter(x => x !== from).concat(dbi.includes(to) ? [] : [to]);
        // оплата картой или переводом, ещё не сверенная продавцом, привязана к записи долга: тянем за ней
        for (const c of await this.crList()) {
          if ((c.nv || []).some(x => x.uid === from)) { c.nv.forEach(x => { if (x.uid === from) x.uid = to; }); upd['cr:' + c.id] = c; }
        }
        ledger = 'moved';
      }
    }
    // тара и инвентарь заготовки переходят к настоящему аккаунту (складываются с его остатком)
    const tf = await this.st.get('tb:' + from);
    if (tf) {
      const a = trNorm(tf), b = trNorm(await this.st.get('tb:' + to));
      for (const k of TR_KINDS) { if (a[k] > 0 && (!b['f' + k] || (a['f' + k] && a['f' + k] < b['f' + k]))) b['f' + k] = a['f' + k]; b[k] = Math.min(TR_MAX, b[k] + a[k]); }
      if (a.n && (!b.n || String(a.at) > String(b.at))) b.n = a.n;
      for (const k of TR_KINDS) for (const id of Object.keys(a.c[k])) b.c[k][id] = (b.c[k][id] || 0) + a.c[k][id];
      for (const k of TR_KINDS) if (trCSum(b.c[k]) > b[k]) trCSub(b.c[k], k, k, trCSum(b.c[k]) - b[k]);   // общее число не выше TR_MAX
      if (String(a.at) > String(b.at)) b.at = a.at;
      b.log = a.log.concat(b.log).sort((x, y) => String(y.at).localeCompare(String(x.at))).slice(0, TR_LOG);
      upd['tb:' + to] = b;
      del.push('tb:' + from);
      const tbx = ((await this.st.get('tbx')) || []).filter(x => x !== from);
      if (!tbx.includes(to)) tbx.push(to);
      upd.tbx = tbx;
    }
    const keys = Object.keys(upd);
    for (let i = 0; i < keys.length; i += 100) {
      const part = {};
      keys.slice(i, i + 100).forEach(k => { part[k] = upd[k]; });
      await this.st.put(part);
    }
    if (del.length) await this.st.delete(del);
    return { ok: true, orders: mine.length, ledger };
  }
  async internal(request, path) {
    if (request.method !== 'POST') return json({ error: 'not_found' }, 404);
    // фото от владельца приходит байтами, остальное — JSON
    const raw = path === '/__/mod-photo';
    const r = raw ? { body: {} } : await this.readBody(request, 8000);
    const b = r.body && typeof r.body === 'object' ? r.body : {};
    if (path === '/__/init') {
      // площадка создаёт дистрибьютора: помечаем хранилище и ставим название
      const cfg = await this.getCfg();
      cfg.shop.name = cleanStr(b.name, 60) || DEFAULT.shop.name;
      cfg.shop.category = cleanCat(b.cat);
      cfg.shop.bazaar = cfg.shop.category === 'bazaar' ? cleanBz(b.bz) : '';
      const upd = { born: 1, cfg: sanitizeCfg(cfg) };
      const pct = b.pct === undefined ? null : cleanPct(b.pct);
      if (pct !== null) upd.cpct = pct;
      await this.st.put(upd);
      this.born = true;
      return json({ ok: true });
    }
    if (path === '/__/wipe') {
      // дистрибьютор удалён: хранилище очищается целиком (товары, фото, заказы, клиенты, настройки); у первого дистрибьютора так нельзя
      if (this.did === MAIN) return json({ error: 'forbidden' }, 403);
      await Promise.all((await this.videoList()).map(i => this.videoDrop(i.vd)));   // видео удалённого продавца из канала тоже убираем
      await this.st.deleteAll();
      this.born = false;
      return json({ ok: true });
    }
    if (this.did !== MAIN && !(await this.isBorn())) return json({ error: 'no_shop' }, 404);
    if (path === '/__/mod-photo') return await this.modPhoto(request);
    if (path === '/__/video-info') return json(await this.videoInfo(String(b.pid || '')));
    if (path === '/__/video-set') return json(await this.videoSet(String(b.pid || ''), String(b.vd || ''), b.vx));
    if (path === '/__/video-remove') return json(await this.videoRemove(String(b.pid || '')));
    if (path === '/__/video-list') return json({ items: await this.videoList() });
    if (path === '/__/video-caps') return json({ items: await this.videoCaps() });
    if (path === '/__/summary') return json(await this.summary());
    if (path === '/__/set-cat') {
      // владелец площадки поменял категорию: хранится здесь, площадка обновляет свою копию сама
      const cfg = await this.getCfg();
      cfg.shop.category = cleanCat(b.cat);
      // базар не пришёл — остаётся прежний (если категория по-прежнему «Базары»)
      if (typeof b.bz === 'string') cfg.shop.bazaar = cleanBz(b.bz);
      const next = sanitizeCfg(cfg);
      await this.st.put('cfg', next);
      return json({ ok: true, cat: next.shop.category, bz: next.shop.bazaar });
    }
    if (path === '/__/set-legal') {
      // владелец площадки поменял юридическое название: хранится здесь, площадка обновляет свою копию сама
      const cfg = await this.getCfg();
      cfg.shop.legal = cleanStr(b.legal, 80);
      const next = sanitizeCfg(cfg);
      await this.st.put('cfg', next);
      return json({ ok: true, legal: next.shop.legal });
    }
    if (path === '/__/clients') {
      // клиенты этого дистрибьютора: площадка один раз переносит их в общую базу магазинов
      await this.ensureClients();
      const idx = await this.clientsIdx(), map = await this.getMany(idx.map(x => 'c:' + x));
      return json({ clients: idx.map(x => map.get('c:' + x)).filter(Boolean).map(c => ({ uid: c.uid, name: c.name, phone: c.phone, org: c.org, addr: (c.addrs || [])[0] || '' })) });
    }
    if (path === '/__/pop') return json(await this.popData());
    // склад Sarbon: заказы в работе для кладовщика и приём заказа с весом
    if (path === '/__/wh-list') return json({ orders: (await this.getOrders((await this.st.get('act')) || [])).filter(o => NEXT[o.status]).map(whOrder) });
    if (path === '/__/wh-receive') return await this.whReceive(b);
    if (path === '/__/wh-sent' || path === '/__/wh-unsent') {
      const r = path === '/__/wh-sent' ? await this.whSent(b) : await this.whUnsent(b);
      return r.err ? json({ error: r.err, order: r.order ? whOrder(r.order) : undefined }, r.err === 'not_found' ? 404 : r.err === 'bad_request' ? 400 : 409) : json({ order: whOrder(r.order) });
    }
    if (path === '/__/my-got') {
      const r = await this.buyerGot(b);
      return r.err ? json({ error: r.err, order: r.order ? publicOrder(r.order) : undefined }, r.err === 'not_found' ? 404 : r.err === 'bad_request' ? 400 : 409) : json({ order: publicOrder(r.order), closed: !!r.closed });
    }
    if (path === '/__/ref-join') return json(await this.refJoin(b));
    if (path === '/__/my-rate') {
      const r = await this.buyerRate(b);
      return r.err ? json({ error: r.err, order: r.order ? publicOrder(r.order) : undefined }, r.err === 'not_found' ? 404 : r.err === 'bad_request' ? 400 : 409) : json({ order: publicOrder(r.order) });
    }
    if (path === '/__/mine') return json({ rows: await this.mineRows(b.items) });
    if (path === '/__/mine-ids') return json({ uids: await this.mineIds() });
    if (path === '/__/mine-set') return await this.mineSet(b);
    if (path === '/__/mine-merge') return await this.mineMerge(b);
    if (path === '/__/mine-orders') return json({ orders: await this.mineOrders(b.uids) });
    if (path === '/__/stats') return json(await this.commRange(String(b.from || ''), String(b.to || '')));
    if (path === '/__/analytics') {
      const ymd = /^\d{4}-\d\d-\d\d$/;
      if (!ymd.test(String(b.from)) || !ymd.test(String(b.to))) return json({ error: 'bad_request' }, 400);
      return json(await this.analytics(b.from, b.to));
    }
    if (path === '/__/cpct') {
      const pct = cleanPct(b.pct);
      if (pct === null) return json({ error: 'bad_pct' }, 400);
      await this.st.put('cpct', pct);
      return json({ ok: true, pct });
    }
    if (path === '/__/comm') return json(await this.commState());
    if (path === '/__/comm-act') {
      if (/^https:\/\/(?!internal)/.test(b.origin || '')) this.origin = b.origin;
      const r = await this.commAct(b);
      const { status, ...rest } = r;
      return json(rest, status);
    }
    if (path === '/__/mod-list') return json(await this.modList(b.seg === 'ret' || b.seg === 'ok' ? b.seg : 'wait'));
    if (path === '/__/mod-approve') return await this.modApprove(b);
    if (path === '/__/mod-return') return await this.modReturn(b);
    if (path === '/__/mod-edit') return await this.modEdit(b);
    if (path === '/__/admins') return json({ admins: (await this.st.get('admins')) || [] });
    if (path === '/__/morning') return json(await this.morning(b.origin));
    if (path === '/__/admin-add') {
      const uid = Number(b.uid);
      if (!Number.isSafeInteger(uid)) return json({ error: 'bad_request' }, 400);
      const admins = (await this.st.get('admins')) || [];
      if (!admins.includes(uid)) { admins.push(uid); await this.st.put('admins', admins); }
      return json({ ok: true, admins });
    }
    // выход одного продавца: убирается только он, остальные продавцы и все данные остаются
    if (path === '/__/admin-remove') {
      const uid = Number(b.uid);
      if (!Number.isSafeInteger(uid)) return json({ error: 'bad_request' }, 400);
      const admins = (await this.st.get('admins')) || [];
      const rest = admins.filter(x => x !== uid);
      if (rest.length !== admins.length) await this.st.put('admins', rest);
      return json({ ok: true, admins: rest, was: admins.length !== rest.length });
    }
    if (path === '/__/admin-clear') {
      const admins = (await this.st.get('admins')) || [];
      await this.st.put('admins', []);
      return json({ ok: true, removed: admins });
    }
    if (path === '/__/courier-of') {
      const uid = Number(b.uid);
      if (!Number.isSafeInteger(uid)) return json({ error: 'bad_request' }, 400);
      const c = await this.courierOf(uid);
      return json({ courier: c ? { id: c.id, name: c.name } : null });
    }
    // свой агент продавца: площадка спрашивает, кто он здесь и в каких районах работает
    if (path === '/__/sagent-of') {
      const uid = Number(b.uid);
      if (!Number.isSafeInteger(uid)) return json({ error: 'bad_request' }, 400);
      const g = await this.sagentOf(uid);
      if (g) return json({ agent: Object.assign({ id: g.id, name: g.name, terr: g.terr || [] }, agKpi(g)) });
      // отключён продавцом: сейчас не агент, но запись осталась, и после включения площадка снова его узнает
      const id = await this.st.get('sgu:' + uid), off = id ? await this.sgGet(id) : null;
      return json({ agent: null, off: !!(off && off.uid === uid) });
    }
    // итоги агента: в каком состоянии заказы, которые он принял (номера из его журнала на площадке)
    if (path === '/__/agent-orders') {
      const ids = Array.isArray(b.ids) ? b.ids.filter(x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,20}$/.test(x)).slice(0, AG_LOG_MAX) : [];
      const c = AGK_RE.test(String(b.k || '')) ? await this.st.get('agc:' + b.k) : null;
      const mon = /^\d{4}-\d{2}$/.test(String(b.mon || '')) ? b.mon : '';
      // фокусный товар — только у своего агента этой компании
      const sg = /^u\d{1,15}$/.test(String(b.k || '')) ? await this.sagentOf(Number(String(b.k).slice(1))) : null, sk = sg ? agKpi(sg) : null, fids = sk ? agFocusIds(sk) : [];
      const fn = await this.prodNames(fids), wq = sk ? await this.agWhatCtx(sk) : null;
      return json({ items: (await this.getOrders(ids)).map(o => this.agOrdRow(o, fids, sk, wq)), cash: c ? Number(c.cash) || 0 : 0, col: mon ? agCol(c, mon) : 0, fn, wl: wq ? wq.wl : {} });
    }
    // место своего агента среди агентов этой компании по заработку за месяц (процент и бонусы); суммы других агентов не уходят
    if (path === '/__/agent-rank') {
      const me = /^u\d{1,15}$/.test(String(b.k || '')) ? await this.sagentOf(Number(String(b.k).slice(1))) : null;
      if (!me) return json({ rk: null });
      const cur = dayOf(new Date().toISOString()).slice(0, 7), mon = agMon(b.mon, cur);
      const all = await Promise.all((await this.sgList()).filter(g => g.on !== false).map(async g => ({ id: g.id, earn: (await this.sgStats(g, mon)).earn || 0 })));
      return json({ rk: teamRank(all, me.id) });
    }
    // долг покупателя у этой компании и наличные агента здесь (для карточки покупателя у агента)
    if (path === '/__/agent-debt') {
      const uid = Number(b.uid), k = String(b.k || '');
      if (!Number.isSafeInteger(uid) || uid <= 0 || !AGK_RE.test(k)) return json({ error: 'bad_request' }, 400);
      const lh = await this.st.get('lh:' + uid), c = await this.st.get('agc:' + k), tb = await this.trGet(uid);
      return json({ bal: lh ? Number(lh.bal) || 0 : 0, cash: c ? Number(c.cash) || 0 : 0, t: tb.t, i: tb.i });
    }
    // вход своего агента по ссылке-приглашению: «/start g_<дистрибьютор>_<ключ>» разбирает площадка
    if (path === '/__/sagent-join') {
      const uid = Number(b.uid), tok = String(b.token || '');
      if (!Number.isSafeInteger(uid) || !validTok(tok)) return json({ error: 'bad_request' }, 400);
      const id = await this.st.get('sgt:' + tok), g = id ? await this.sgGet(id) : null;
      if (!g) {
        const me = await this.sagentOf(uid);      // ссылку нажали второй раз: уже вошёл, ничего не меняем
        return me ? json({ ok: true, agent: { id: me.id, name: me.name }, again: true }) : json({ error: 'bad_token' }, 404);
      }
      if (Date.now() - (Number(g.tokAt) || 0) > CINV_MS) return json({ error: 'expired' }, 410);
      const mine = await this.st.get('sgu:' + uid);
      if (mine && mine !== g.id) return json({ error: 'already' }, 409);
      const del = ['sgt:' + tok];
      if (g.uid && g.uid !== uid) del.push('sgu:' + g.uid);       // новая ссылка передала место другому человеку
      g.uid = uid; g.tok = ''; g.tokAt = 0; g.on = true;
      await this.st.put({ ['sg:' + g.id]: g, ['sgu:' + uid]: g.id });
      await this.st.delete(del);
      return json({ ok: true, agent: { id: g.id, name: g.name } });
    }
    // вход доставщика по ссылке-приглашению: «/start c_<дистрибьютор>_<ключ>» разбирает площадка
    if (path === '/__/courier-join') {
      const uid = Number(b.uid), tok = String(b.token || '');
      if (!Number.isSafeInteger(uid) || !validTok(tok)) return json({ error: 'bad_request' }, 400);
      const id = await this.st.get('ct:' + tok), c = id ? await this.crGet(id) : null;
      if (!c) {
        const me = await this.courierOf(uid);      // ссылку нажали второй раз: уже вошёл, ничего не меняем
        return me ? json({ ok: true, courier: { id: me.id, name: me.name }, again: true }) : json({ error: 'bad_token' }, 404);
      }
      if (Date.now() - (Number(c.tokAt) || 0) > CINV_MS) return json({ error: 'expired' }, 410);
      const mine = await this.st.get('cru:' + uid);
      if (mine && mine !== c.id) return json({ error: 'already' }, 409);
      const upd = {}, del = ['ct:' + tok];
      if (c.uid && c.uid !== uid) del.push('cru:' + c.uid);       // новая ссылка передала место другому человеку
      c.uid = uid; c.tok = ''; c.tokAt = 0; c.on = true;
      upd['cr:' + c.id] = c; upd['cru:' + uid] = c.id;
      await this.st.put(upd);
      await this.st.delete(del);
      return json({ ok: true, courier: { id: c.id, name: c.name } });
    }
    if (path === '/__/off') { if (b.off) await this.st.put('off', 1); else await this.st.delete('off'); return json({ ok: true }); }
    if (path === '/__/bname') { const r = await this.bnApply(b.map, true); return json({ ok: true, n: r.n }); }   // площадка: в «Покупателях» поменялось название магазина
    if (path === '/__/my-tara') {
      const uid = Number(b.uid);
      if (!Number.isSafeInteger(uid)) return json({ error: 'bad_request' }, 400);
      const tb = await this.trGet(uid), ks = await this.trKindsGet();
      // по видам: имя вида (пустое у встроенных — магазин видит «Тара» или «Инвентарь»), тара или инвентарь, сколько штук
      const l = [];
      for (const k of TR_KINDS) for (const id of Object.keys(tb.c[k])) { const e = ks.find(x => x.id === id); l.push({ n: e ? e.n : '', k, v: tb.c[k][id] }); }
      return json({ t: tb.t, i: tb.i, at: tb.at, has: !!tb.at, l });
    }
    if (path === '/__/my-debt') {
      const uid = Number(b.uid);
      if (!Number.isSafeInteger(uid)) return json({ error: 'bad_request' }, 400);
      return json({ debt: await this.myDebt(uid, !!b.full) });
    }
    if (path === '/__/my-confirm') {
      const uid = Number(b.uid), n = Number(b.n);
      if (!Number.isSafeInteger(uid) || !Number.isInteger(n)) return json({ error: 'bad_request' }, 400);
      const res = await this.confirmRow(uid, n, !!b.ok);
      if (res.err) return json({ error: res.err }, res.err === 'not_found' ? 404 : 409);
      if (res.changed && !b.ok) await this.disputeNotify(uid, res.rows, res.hdr);
      return json({ ok: true, debt: await this.myDebt(uid, true) });
    }
    if (path === '/__/disputes') return json({ items: await this.disputes() });
    if (path === '/__/resolve' && b.cid) {
      const c = validCid(b.cid) ? await this.crGet(b.cid) : null;
      if (!c || !b.by || !Number.isSafeInteger(Number(b.by.id))) return json({ error: c ? 'bad_request' : 'not_found' }, c ? 400 : 404);
      return await this.handAct(c, 'resolve', { n: b.n, note: b.note }, { id: Number(b.by.id), first_name: String(b.by.first_name || ''), last_name: String(b.by.last_name || ''), username: String(b.by.username || '') });
    }
    if (path === '/__/resolve') {
      const uid = Number(b.uid);
      if (!Number.isSafeInteger(uid) || !b.by || !Number.isSafeInteger(Number(b.by.id))) return json({ error: 'bad_request' }, 400);
      return await this.debtAct(uid, 'resolve', { n: b.n, note: b.note }, { id: Number(b.by.id), first_name: String(b.by.first_name || ''), last_name: String(b.by.last_name || ''), username: String(b.by.username || '') });
    }
    if (path === '/__/rekey') return json(await this.rekey(Number(b.from), Number(b.to)));
    if (path === '/__/my-orders') {
      const uid = Number(b.uid);
      if (!Number.isSafeInteger(uid)) return json({ error: 'bad_request' }, 400);
      return json({ orders: await this.myOrders(uid) });
    }
    return json({ error: 'not_found' }, 404);
  }

  async readBody(request, limit) {
    const text = await request.text();
    if (text.length > limit) return { err: 413 };
    try { return { body: JSON.parse(text || 'null') }; } catch (e) { return { err: 400 }; }
  }

  async api(request, path, method) {
    if (!this.env.BOT_TOKEN) return json({ error: 'no_token' }, 500);
    const au = await verifyInitData(request.headers.get('x-init-data') || '', this.env.BOT_TOKEN);
    if (au.err) return json({ error: au.err }, 401);
    const u = au.user, uid = u.id;
    const admin = await this.isAdmin(uid);

    if (path.startsWith('/api/courier/')) {
      const cour = await this.courierOf(uid);
      if (!cour) return json({ error: 'forbidden' }, 403);
      return await this.courierApi(request, path, method, u, cour);
    }
    if (path === '/api/bootstrap' && method === 'GET') {
      await this.ensureClients();
      const cl = await this.getClient(uid);
      return json({ did: this.did, off: await this.isOff(), cfg: pubCfg(await this.getCfg(), admin), prod: await this.pubProd(admin), me: { id: uid, name: u.first_name || '', admin, courier: await this.courierMe(uid), profile: clientPublic(cl), blocked: !!(cl && cl.blocked), fav: await this.getFav(uid), wait: await this.getWait(uid), rcr: ((await this.refCredits(uid))[0] || {}).p || 0 }, orders: await this.myOrders(uid) });
    }
    if (path === '/api/profile' && method === 'PUT') {
      const r = await this.readBody(request, 6000);
      if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
      return await this.saveProfile(u, r.body);
    }
    if (path === '/api/fav' && method === 'PUT') {
      const r = await this.readBody(request, 4000);
      if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
      return await this.saveFav(uid, r.body);
    }
    // «Магазин приглашает магазин»: ссылка покупателя, кого он пригласил и его скидки
    if (path === '/api/ref' && method === 'GET') return json(await this.refState(uid));
    // «Kelganda ayting»: покупатель просит написать, когда товар снова появится (on: false — передумал)
    if (path === '/api/wait' && method === 'PUT') {
      const r = await this.readBody(request, 400);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      return await this.waitSet(u, r.body);
    }
    if (path === '/api/my-orders' && method === 'GET') return json({ orders: await this.myOrders(uid) });

    if (path === '/api/order' && method === 'POST') {
      const r = await this.readBody(request, 20000);
      if (r.err) return json({ error: 'bad_request' }, r.err);
      return await this.placeOrder(u, r.body);
    }
    // заказ агента: агент (или владелец площадки) оформляет обычный заказ за покупателя из своей базы, продавец получает его как любой заказ
    if (path === '/api/agent/order' && method === 'POST') {
      const r = await this.readBody(request, 20000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, r.err || 400);
      return await this.agentOrder(u, r.body);
    }
    // агент принял у покупателя наличные в счёт долга: долг уменьшается сразу, деньги числятся на агенте до сдачи продавцу
    if (path === '/api/agent/debt-pay' && method === 'POST') {
      const r = await this.readBody(request, 2000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, r.err || 400);
      return await this.agentDebtPay(u, r.body);
    }
    if (path === '/api/cancel' && method === 'POST') {
      const r = await this.readBody(request, 2000);
      if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
      return await this.cancelMine(uid, String(r.body.id || ''));
    }

    if (path.startsWith('/api/admin/')) {
      if (!admin) return json({ error: 'forbidden' }, 403);
      if (path === '/api/admin/orders' && method === 'GET') {
        const act = (await this.st.get('act')) || [], hist = (await this.st.get('hist')) || [];
        const raw = await this.getOrders(act.concat(hist));
        const orders = (await this.withBs(raw, o => NEXT[o.status])).map(adminOrder);   // данные покупателя из базы нужны только заказам в работе
        // у заказов в работе показываем долг магазина: продавец видит его до выдачи
        const live = raw.map((o, i) => [o, i]).filter(([o]) => o.uid && NEXT[o.status]);
        if (live.length) {
          const heads = await this.getMany([...new Set(live.map(([o]) => o.uid))].map(u => 'lh:' + u));
          const today = dayOf(new Date().toISOString());
          live.forEach(([o, i]) => {
            const h = heads.get('lh:' + o.uid);
            if (h && h.bal > 0) { const d = lgDue(h.open, today); orders[i].debt = { bal: h.bal, over: d.over, days: d.days, due: d.due }; }
          });
          const trh = await this.trhOf(live.map(([o]) => o));
          live.forEach(([o, i]) => { if (trh[o.uid]) orders[i].trh = trh[o.uid]; });   // тара и инвентарь покупателя сейчас
        }
        // для фильтров «Заказов»: район или город покупателя из общей базы (tn) и «в долг, долг ещё не закрыт» (dop)
        const tnm = await this.buyerTerrNames(raw.map(o => o.uid));
        raw.forEach((o, i) => { if (o.uid && tnm[o.uid]) orders[i].tn = tnm[o.uid]; });
        const cr = raw.map((o, i) => [o, i]).filter(([o]) => o.uid && o.pay && o.pay.m === 'credit' && o.status !== 'cancelled');
        if (cr.length) {
          const cu = [...new Set(cr.map(([o]) => o.uid))], lgs = await this.getMany(cu.map(u => 'lg:' + u));
          cu.forEach(u => {
            const mine = cr.filter(([o]) => o.uid === u), done = lgClosed(lgs.get('lg:' + u), mine.map(([o]) => o.id));
            mine.forEach(([o, i]) => { if (!done.has(o.id)) orders[i].dop = 1; });
          });
          // сколько ещё не оплачено по каждому заказу в долг: в списке видно «долг X» вместо всей суммы, если покупатель уже отдал часть
          const ow = await this.oweOf(cr.map(([o]) => o));
          cr.forEach(([o, i]) => { if (ow.has(o.id)) orders[i].owe = ow.get(o.id); });
        }
        const stats = (await this.st.get('stats')) || { doneSum: 0, doneCount: 0 };
        // доставщики, которым можно передать заказ; пока они есть, продавец не закрывает доставку сам
        const crs = (await this.crActive()).map(c => ({ id: c.id, name: c.name, phone: c.phone || '' }));
        return json({ orders, stats, crs });
      }
      if (path === '/api/admin/trash' || path === '/api/admin/trash-purge' || path.startsWith('/api/admin/trash/')) return await this.trashApi(u, path, method, request);
      // смена способа оплаты выданного заказа (магазин попросил в долг и т.п.)
      if (path === '/api/admin/pay-change' && method === 'POST') {
        const r = await this.readBody(request, 1000);
        if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
        return await this.payChangeApi(u, null, r.body);
      }
      if (path === '/api/admin/pay-undo' && method === 'POST') {
        const r = await this.readBody(request, 1000);
        if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
        return await this.payUndo(u, null, r.body);
      }
      if (path === '/api/admin/sale-void' && method === 'POST') {
        const r = await this.readBody(request, 1000);
        if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
        return await this.voidSaleApi(u, null, r.body);
      }
      // «Фото при доставке»: снимок доставщика по заказу
      if (path === '/api/admin/dphoto' && method === 'GET') return await this.dphGet(new URL(request.url).searchParams.get('id') || '', null);
      if (path === '/api/admin/status' && method === 'POST') {
        const r = await this.readBody(request, 2000);
        if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
        // «Готов к отправке» можно сразу отдать выбранному доставщику (cid); без cid заказ уходит всем доставщикам
        let assign = null;
        const cid = r.body.cid ? String(r.body.cid) : '';
        if (cid) {
          assign = validCid(cid) ? await this.crGet(cid) : null;
          if (!assign || !assign.uid || assign.on === false) return json({ error: 'no_courier' }, 409);
        }
        const res = await this.changeStatus(String(r.body.id || ''), String(r.body.to || ''), r.body.pay, null, { id: uid, name: whoName(u) }, assign);
        if (res.err) return json({ error: res.err, order: res.order ? adminOrder(await this.bs1(res.order)) : undefined }, res.err === 'not_found' ? 404 : res.err === 'bad_pay' ? 400 : 409);
        if (res.changed) { await this.afterChange(res.order, 'admin'); if (res.ask) await this.askConfirm(res.ask.uid, res.ask.n); }
        return json({ order: adminOrder(await this.bs1(res.order)), stats: res.stats || (await this.st.get('stats')) || { doneSum: 0, doneCount: 0 } });
      }
      // продавец разрешает отправку заказа, принятого на складе Sarbon, и записывает способ оплаты
      if (path === '/api/admin/ship' && method === 'POST') {
        const r = await this.readBody(request, 2000);
        if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
        const res = await this.whAllow({ id: r.body.id, pay: r.body.pay, uid, name: whoName(u) });
        if (res.err) return json({ error: res.err, order: res.order ? adminOrder(await this.bs1(res.order)) : undefined }, res.err === 'not_found' ? 404 : res.err === 'bad_pay' || res.err === 'bad_request' ? 400 : 409);
        await this.afterShip(res.order);
        if (res.ask) await this.askConfirm(res.ask.uid, res.ask.n);
        return json({ order: adminOrder(await this.bs1(res.order)) });
      }
      // продавец снимает разрешение на отправку (пока склад не отправил заказ и если он не записан в долг)
      if (path === '/api/admin/unship' && method === 'POST') {
        const r = await this.readBody(request, 500);
        if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
        const res = await this.whUnallow({ id: r.body.id });
        if (res.err) return json({ error: res.err, order: res.order ? adminOrder(await this.bs1(res.order)) : undefined }, res.err === 'not_found' ? 404 : res.err === 'bad_request' ? 400 : 409);
        await this.afterStage(res.order, 'unship');
        return json({ order: adminOrder(await this.bs1(res.order)) });
      }
      // дальняя доставка после оплаты: цена перевозки, получение оплаты, отправка груза
      if (path === '/api/admin/far/fee' && method === 'POST') {
        const r = await this.readBody(request, 1000);
        if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
        const res = await this.farFee(r.body);
        if (res.err) return json({ error: res.err, order: res.order ? adminOrder(await this.bs1(res.order)) : undefined }, res.err === 'not_found' ? 404 : res.err === 'bad_request' ? 400 : 409);
        await this.afterFar(res.order, 'farfee');
        return json({ order: adminOrder(await this.bs1(res.order)) });
      }
      if (path === '/api/admin/far/paid' && method === 'POST') {
        const r = await this.readBody(request, 1000);
        if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
        const res = await this.farPaid(r.body);
        if (res.err) return json({ error: res.err, order: res.order ? adminOrder(await this.bs1(res.order)) : undefined }, res.err === 'not_found' ? 404 : res.err === 'bad_request' || res.err === 'bad_pay' ? 400 : 409);
        await this.afterFar(res.order, 'farpaid');
        return json({ order: adminOrder(await this.bs1(res.order)) });
      }
      if (path === '/api/admin/far/sent' && method === 'POST') {
        const r = await this.readBody(request, 2000);
        if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
        const res = await this.farSend(r.body, { id: uid, name: whoName(u) });
        if (res.err) return json({ error: res.err, order: res.order ? adminOrder(await this.bs1(res.order)) : undefined }, res.err === 'not_found' ? 404 : res.err === 'bad_request' ? 400 : 409);
        if (res.changed) await this.afterChange(res.order, 'admin');
        return json({ order: adminOrder(await this.bs1(res.order)) });
      }
      // продавец назначает или меняет доставщика у готового заказа на доставку; пустой cid — вернуть заказ всем доставщикам
      if (path === '/api/admin/order-courier' && method === 'POST') {
        const r = await this.readBody(request, 1000);
        if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
        const res = await this.setCourier(String(r.body.id || ''), r.body.cid ? String(r.body.cid) : '');
        if (res.err) return json({ error: res.err, order: res.order ? adminOrder(await this.bs1(res.order)) : undefined }, res.err === 'not_found' ? 404 : 409);
        if (res.changed) await this.afterAssign(res.order, res.prev, false);
        return json({ order: adminOrder(await this.bs1(res.order)) });
      }
      if (path === '/api/admin/config' && method === 'PUT') {
        const r = await this.readBody(request, 100000);
        if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
        const cfg = sanitizeCfg(r.body.cfg);
        // категория меняется только своими запросами: устаревшая форма настроек не должна затирать выбор владельца
        const cur = (await this.getCfg()).shop;
        cfg.shop.category = cleanCat(cur.category);
        cfg.shop.bazaar = cfg.shop.category === 'bazaar' ? cleanBz(cur.bazaar) : '';
        cfg.shop.logo = cleanLogoV(cur.logo);   // фото компании меняется только своими запросами, форма настроек его не трогает
        await this.st.put('cfg', cfg);
        await this.hubSync();
        return json({ cfg });
      }
      if (path === '/api/admin/category' && method === 'PUT') {
        const r = await this.readBody(request, 500);
        if (r.err || !r.body || typeof r.body !== 'object' || typeof r.body.cat !== 'string') return json({ error: 'bad_request' }, 400);
        const cat = cleanCat(r.body.cat);
        if (r.body.cat !== '' && !cat) return json({ error: 'bad_cat' }, 400);
        if (r.body.bz !== undefined && typeof r.body.bz !== 'string') return json({ error: 'bad_request' }, 400);
        const cfg = await this.getCfg();
        let bz = '';
        if (cat === 'bazaar') {
          // базар выбирается из списка площадки; не прислан — остаётся прежний, пустая строка снимает выбор
          if (r.body.bz === undefined) bz = cleanBz(cfg.shop.bazaar);
          else if (r.body.bz !== '') {
            bz = cleanBz(r.body.bz);
            if (!bz || !(await this.hubHasBz(bz))) return json({ error: 'bad_bz' }, 400);
          }
        }
        cfg.shop.category = cat;
        cfg.shop.bazaar = bz;
        await this.st.put('cfg', sanitizeCfg(cfg));
        await this.hubSync();
        return json({ cat, bz });
      }
      if (path === '/api/admin/products' && method === 'PUT') {
        const r = await this.readBody(request, PROD_BODY_MAX);
        if (r.err || !r.body) return json({ error: 'bad_request' }, r.err || 400);
        return await this.saveProd(r.body.prod, uid);
      }
      if (path === '/api/admin/submit' && method === 'POST') {
        const r = await this.readBody(request, 6000);
        if (r.err) return json({ error: 'bad_request' }, 400);
        return await this.modSubmit(r.body && typeof r.body === 'object' ? r.body : {});
      }
      if (path === '/api/admin/clients' && method === 'GET') {
        await this.ensureClients();
        await this.bnSync();
        const idx = await this.clientsIdx();
        const map = await this.getMany(idx.map(x => 'c:' + x));
        return json({ clients: idx.map(x => map.get('c:' + x)).filter(Boolean) });
      }
      const cm = path.match(/^\/api\/admin\/clients\/(\d{1,15})$/);
      if (cm) {
        const cuid = Number(cm[1]);
        await this.ensureClients();
        if (method === 'GET') {
          const c = await this.getClient(cuid);
          if (!c) return json({ error: 'not_found' }, 404);
          const bi = (await this.baseInfo([cuid]))[cuid] || {}, bn = bi.chk ? bi.name : '';   // название проверено в «Покупателях»: правится там
          return json({ client: Object.assign({}, c, bn ? { org: cleanStr(bn, 80), bn: 1 } : {}), orders: (await this.getOrders((await this.st.get('m:' + cuid)) || [])).map(adminOrder) });
        }
        if (method === 'PUT') {
          const r = await this.readBody(request, 8000);
          if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
          const c = await this.getClient(cuid);
          if (!c) return json({ error: 'not_found' }, 404);
          const v = cleanClient(r.body, true);
          if (v.err) return json({ error: v.err }, 400);
          Object.assign(c, v.v);
          // название проверено в «Покупателях»: везде как там (поменять его можно только там); не проверено — новое название уходит туда
          const bi = (await this.baseInfo([cuid]))[cuid] || {}, bn = bi.chk ? bi.name : '';
          if (bn) c.org = cleanStr(bn, 80);
          await this.st.put('c:' + cuid, c);
          if (!bn && bi.name && c.org && c.org !== bi.name) {
            try { await hubCall(this.env, '/__/bnfix', { did: this.did, map: { [cuid]: c.org } }); } catch (e) { console.error('bnfix failed', e && e.message || e); }
            await this.bnApply({ [cuid]: c.org }, true);   // и в старых заказах, долгах и «Таре» этой компании
          }
          return json({ client: Object.assign({}, c, bn ? { bn: 1 } : {}) });
        }
        if (method === 'DELETE') {
          const dh = await this.st.get('lh:' + cuid);
          if (dh && (dh.bal !== 0 || (dh.fl || 0) > 0 || (dh.cwt || []).length)) return json({ error: 'has_debt' }, 409);
          const idx = await this.clientsIdx();
          await this.st.put('cx', idx.filter(x => x !== cuid));
          await this.st.delete('c:' + cuid);
          return json({ ok: true });
        }
      }
      if (path === '/api/admin/couriers' || path.startsWith('/api/admin/couriers/')) return await this.adminCouriers(request, path, method, uid, u);
      if (path === '/api/admin/agents' || path.startsWith('/api/admin/agents/')) return await this.adminAgents(request, path, method);
      // «Команда → Цели»: цели и бонусы своих агентов и доставщиков за месяц
      if (path === '/api/admin/team-goals' && method === 'GET') return json(await this.teamGoals(new URL(request.url).searchParams.get('mon')));
      if (path === '/api/admin/calls' && method === 'GET') return json(await this.callsAdmin());
      // итоги доставки всех доставщиков
      if (path === '/api/admin/dlv-stats' && method === 'GET') {
        const q = new URL(request.url).searchParams;
        return json({ stats: await this.dlvStats('', Number(q.get('days')), Number(q.get('lim'))) });
      }
      if (path === '/api/admin/debts' && method === 'GET') return json(await this.debtList());
      if (path === '/api/admin/tara' && method === 'GET') { await this.bnSync(); return json(await this.trList()); }
      if (path === '/api/admin/tara/kinds' && method === 'POST') {
        const r = await this.readBody(request, 4000);
        if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
        const res = await this.trKindsSet(r.body.kinds);
        if (res.err) return json({ error: res.err }, 400);
        return json(await this.trList());
      }
      if (path === '/api/admin/tara/set' && method === 'POST') {
        const r = await this.readBody(request, 3000);
        if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
        const res = await this.trSet(r.body, { id: uid, name: whoName(u) });
        if (res.err) return json({ error: res.err }, res.err === 'not_found' ? 404 : 400);
        return json(await this.trList());
      }
      if (path === '/api/admin/agent-cash' && method === 'GET') return json(await this.agCashList());
      // новые точки, которые добавили свои агенты: продавец проверяет и принимает
      if (path === '/api/admin/agent-points' && method === 'GET') return json(await this.agPoints());
      const apm = path.match(/^\/api\/admin\/agent-points\/(b[a-z0-9]{4,12})\/ok$/);
      if (apm && method === 'POST') {
        const ks = [...(await this.agKeys()).keys()];
        if (!ks.length) return json({ error: 'forbidden' }, 403);
        const r = await hubCall(this.env, '/__/point-ok', { ks, bid: apm[1] });
        if (!r || r.error) return json({ error: r && r.error || 'server' }, !r ? 502 : r.error === 'not_found' ? 404 : r.error === 'forbidden' ? 403 : 400);
        return json({ ok: true });
      }
      const acm = path.match(/^\/api\/admin\/agent-cash\/(c[a-z0-9]{6})\/take$/);
      if (acm && method === 'POST') {
        const r = await this.readBody(request, 500);
        if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
        return await this.agCashTake(acm[1], r.body, u);
      }
      if (path === '/api/admin/debts/morning' && method === 'POST') {
        const r = await this.readBody(request, 500);
        if (r.err || !r.body || typeof r.body.on !== 'boolean') return json({ error: 'bad_request' }, 400);
        if (r.body.on) await this.st.delete('mrn'); else await this.st.put('mrn', 0);
        return json({ ok: true, morning: r.body.on });
      }
      if (path === '/api/admin/disputes' && method === 'GET') return json({ items: await this.disputes() });
      const dm = path.match(/^\/api\/admin\/debts\/(\d{1,15})(?:\/(pay|void|remind|resolve|act))?$/);
      if (dm) {
        const duid = Number(dm[1]);
        if (!dm[2] && method === 'GET') return await this.debtOne(duid);
        if (dm[2] && method === 'POST') {
          const r = await this.readBody(request, 2000);
          if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
          return await this.debtAct(duid, dm[2], r.body, u);
        }
      }
      if (path === '/api/admin/comm' && method === 'GET') {
        // seen=1: продавец открыл экран. В этом ответе отклонённые платежи ещё «новые», дальше (в значке меню) уже нет
        const st = await this.commState();
        if (new URL(request.url).searchParams.get('seen') === '1' && st.bad) await this.st.put('cseen', new Date().toISOString());
        return json({ comm: st });
      }
      if (path === '/api/admin/comm' && method === 'POST') {
        const r = await this.readBody(request, 1000);
        if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
        return await this.commPay(r.body, u);
      }
      if (path === '/api/admin/comm/cancel' && method === 'POST') {
        const r = await this.readBody(request, 500);
        if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
        const x = await this.commAct({ act: 'cancel', id: r.body.id, by: u });
        const { status, ...rest } = x;
        return json(rest, status);
      }
      if (path === '/api/admin/report' && method === 'GET') {
        return json({ report: await this.report(Number(new URL(request.url).searchParams.get('days'))) });
      }
      if (path === '/api/admin/pick' && method === 'POST') {
        const r = await this.readBody(request, 4000);
        if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
        const p = await this.pickOrders(r.body);
        if (!p.orders.length) return json({ error: 'empty' }, 404);
        const doc = DOC_KIND.includes(r.body.doc) ? r.body.doc : '', lg = r.body.lang === 'uz' ? 'uz' : 'ru', shop = (await this.getCfg()).shop;
        p.orders = await this.withOwe(p.orders);
        return json({ html: doc ? docHtml(doc, p.orders, shop, await this.getProd(), p.cut, lg) : pickHtml(p.orders, shop, await this.getProd(), p.cut, lg), n: p.orders.length, cut: p.cut, doc });
      }
      if (path === '/api/admin/docsend' && method === 'POST') {
        const r = await this.readBody(request, 6000);
        if (r.err || !r.body || typeof r.body !== 'object' || !DOC_KIND.includes(r.body.doc) || !Array.isArray(r.body.ids)) return json({ error: 'bad_request' }, 400);
        if (!Array.isArray(r.body.send)) return json(await this.docRecips(r.body, uid));
        if (this.docSending) return json({ error: 'busy' }, 429);
        this.docSending = true;
        try { return json(await this.docSend(r.body, uid)); } finally { this.docSending = false; }
      }
      if (path === '/api/admin/export' && method === 'POST') {
        const r = await this.readBody(request, 4000);
        if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
        if (this.exporting) return json({ error: 'busy' }, 429);
        this.exporting = true;
        try {
          const f = await this.makeExport(String(r.body.kind || ''), Object.assign({}, r.body, { uid }));
          if (f.err) return json({ error: f.err }, f.err === 'empty' ? 404 : 400);
          // файл уходит в личный чат продавца с ботом (номер чата совпадает с номером пользователя)
          const sent = await this.tgDoc(uid, f.name, f.bytes, f.mime, f.caption);
          if (!sent || !sent.ok) return json({ error: 'send_failed', detail: String(sent && sent.description || '').slice(0, 200) }, 502);
          return json({ ok: true, name: f.name, size: f.bytes.length, n: f.n });
        } finally { this.exporting = false; }
      }
      if (path === '/api/admin/import' && method === 'POST') return await this.importPrice(request, new URL(request.url).searchParams.get('apply') === '1', uid);
      if (path === '/api/admin/stock' && method === 'GET') return json({ stk: await this.getStk() });
      if (path === '/api/admin/journal' && method === 'GET') return json({ jr: (await this.st.get('jr')) || [] });
      if (path === '/api/admin/stock' && method === 'POST') {
        const r = await this.readBody(request, 2000);
        if (r.err || !r.body) return json({ error: 'bad_request' }, 400);
        return await this.stockOp(u, r.body);
      }
      if (path === '/api/admin/logo' && (method === 'PUT' || method === 'DELETE')) {
        if (method === 'DELETE') return await this.setLogo(null);
        // как фото товара: JPEG байтами, без base64
        if (Number(request.headers.get('content-length') || 0) > LOGO_MAX) return json({ error: 'too_big' }, 413);
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (bytes.length > LOGO_MAX) return json({ error: 'too_big' }, 413);
        if (!checkJpeg(bytes, LOGO_LIM)) return json({ error: 'bad_photo' }, 400);
        return await this.setLogo(bytes);
      }
      if (path === '/api/admin/video/link' && method === 'POST') {
        const r = await this.readBody(request, 400);
        const id = r.body && typeof r.body === 'object' ? r.body.id : '';
        if (r.err || !validId(id)) return json({ error: 'bad_request' }, 400);
        if (!(await this.videoInfo(id)).ok) return json({ error: 'not_found' }, 404);
        const bot = await this.botUser();
        return json({ url: bot ? 'https://t.me/' + bot + '?start=v_' + this.did + '_' + id : '' });
      }
      // ссылка на товар для рекламы (Instagram, Telegram): открывает приложение сразу на этом товаре
      if (path === '/api/admin/prodlink' && method === 'POST') {
        const r = await this.readBody(request, 400);
        const id = r.body && typeof r.body === 'object' ? r.body.id : '';
        if (r.err || !validId(id)) return json({ error: 'bad_request' }, 400);
        if (!(await this.getProd()).items.some(x => x.id === id)) return json({ error: 'not_found' }, 404);
        const bot = await this.botUser();
        return json({ url: bot ? miniLink(bot, this.did, id) : '' });
      }
      if (path === '/api/admin/video/remove' && method === 'POST') {
        const r = await this.readBody(request, 400);
        const id = r.body && typeof r.body === 'object' ? r.body.id : '';
        if (r.err || !validId(id)) return json({ error: 'bad_request' }, 400);
        const res = await this.videoRemove(id);
        return res.ok ? json({ ok: true }) : json({ error: 'not_found' }, 404);
      }
      if (path.startsWith('/api/admin/photo/') && (method === 'PUT' || method === 'DELETE')) {
        const id = path.slice('/api/admin/photo/'.length);
        if (!validId(id)) return json({ error: 'not_found' }, 404);
        // ?n=1..3 — какое по счёту фото; без n это первое (так работало, пока фото было одно)
        const rawN = new URL(request.url).searchParams.get('n');
        const n = rawN === null ? 1 : Number(rawN);
        if (!Number.isInteger(n) || n < 1 || n > PHOTOS_MAX) return json({ error: 'bad_slot' }, 400);
        if (method === 'DELETE') return await this.setPhoto(id, null, n);
        // фото приходит как есть, байтами (JPEG), без base64: так сервер почти ничего не считает
        if (Number(request.headers.get('content-length') || 0) > PROD_PHOTO_MAX) return json({ error: 'too_big' }, 413);
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (bytes.length > PROD_PHOTO_MAX) return json({ error: 'too_big' }, 413);
        if (!checkJpeg(bytes, PROD_PHOTO_LIM)) return json({ error: 'bad_photo' }, 400);
        return await this.setPhoto(id, bytes, n);
      }
    }
    return json({ error: 'not_found' }, 404);
  }

  /* Профиль клиента: имя, телефон, организация, адреса. Заметку, группу и блокировку клиент менять не может. */
  async saveProfile(u, body) {
    await this.ensureClients();
    const v = cleanClient(body, false);
    if (v.err) return json({ error: v.err }, 400);
    const upd = {};
    let c = await this.getClient(u.id);
    if (!c) {
      const idx = await this.clientsIdx();
      if (idx.length >= MAX_CLIENTS) return json({ error: 'busy' }, 503);
      c = newClient(u.id);
      upd.cx = idx.concat([u.id]);
    }
    Object.assign(c, v.v);
    c.tg = { username: cleanStr(u.username || '', 40), name: cleanStr([u.first_name, u.last_name].filter(Boolean).join(' '), 80) };
    upd['c:' + u.id] = c;
    await this.st.put(upd);
    await this.hubProfile(u.id, c);
    return json({ profile: clientPublic(c) });
  }
  /* Магазин заполнил профиль: он попадает в общую базу и без заказа (если там его ещё нет). */
  async hubProfile(uid, c) {
    if (!this.env.HUB) return;
    const name = cleanStr(c.org, 60) || cleanStr(c.name, 60);
    if (name.length < 2 || !phoneOk(String(c.phone || ''))) return;
    try { await this.hubClaimed(uid, await hubCall(this.env, '/__/profile', { did: this.did, uid, prof: { name: c.name, phone: c.phone, org: c.org, addr: (c.addrs || [])[0] || '' } })); }
    catch (e) { console.error('hub profile failed', e && e.message || e); }
  }

  /* --- клиенты в общей базе: данные дистрибьютора о магазине (площадка спрашивает их только у самого дистрибьютора) ---
     Заметка и группа лежат по номеру магазина в базе (bn:<номер>), поэтому их можно вести и у магазина, который ещё не заходил в приложение.
     Если у магазина есть запись клиента c:<uid>, заметка и группа дублируются и туда: так они попадают в карточку заказа в Telegram.
     Блокировка живёт только в c:<uid>: она нужна при оформлении заказа. */
  mineUids(x) { return (Array.isArray(x && x.uids) ? x.uids : []).slice(0, 10).map(Number).filter(Number.isSafeInteger); }
  async mineRows(items) {
    await this.ensureClients();
    const list = (Array.isArray(items) ? items : []).slice(0, 60).filter(x => x && typeof x.bid === 'string' && /^b[a-z0-9]{4,12}$/.test(x.bid));
    const uids = [...new Set(list.flatMap(x => this.mineUids(x)))];
    const cm = await this.getMany(uids.map(u => 'c:' + u));
    const bm = await this.getMany(list.map(x => 'bn:' + x.bid));
    return list.map(x => mineRow(x.bid, this.mineUids(x).map(u => cm.get('c:' + u)).filter(Boolean), bm.get('bn:' + x.bid)));
  }
  /* Номера клиентов, которые заказывали у этого дистрибьютора (не считая отменённых). */
  async mineIds() {
    await this.ensureClients();
    const idx = await this.clientsIdx(), map = await this.getMany(idx.map(x => 'c:' + x));
    return idx.filter(x => { const c = map.get('c:' + x); return c && c.n > 0; });
  }
  async mineSet(b) {
    await this.ensureClients();
    const bid = typeof b.bid === 'string' && /^b[a-z0-9]{4,12}$/.test(b.bid) ? b.bid : '';
    if (!bid) return json({ error: 'bad_request' }, 400);
    const uids = this.mineUids(b);
    const v = cleanClient({ note: b.note, grp: b.grp, blocked: b.blocked }, true);
    if (v.err) return json({ error: v.err }, 400);
    const cs = (await Promise.all(uids.map(u => this.getClient(u)))).filter(Boolean);
    if (v.v.blocked !== undefined && !cs.length) return json({ error: 'no_client' }, 409);
    const upd = {};
    if (v.v.note !== undefined || v.v.grp !== undefined) {
      const bn = (await this.st.get('bn:' + bid)) || { note: '', grp: '' };
      if (v.v.note !== undefined) bn.note = v.v.note;
      if (v.v.grp !== undefined) bn.grp = v.v.grp;
      upd['bn:' + bid] = bn;
    }
    for (const c of cs) { Object.assign(c, v.v); upd['c:' + c.uid] = c; }
    if (Object.keys(upd).length) await this.st.put(upd);
    return json({ row: (await this.mineRows([{ bid, uids }]))[0] });
  }
  /* Объединение магазинов в базе: заметка и группа, которые этот дистрибьютор вёл по номеру задвоенного магазина (from), переходят к оставшемуся (to).
     Заметка и группа оставшегося главные; если заметки есть у обоих и они разные, они записываются подряд. uids: все аккаунты объединённого магазина. */
  async mineMerge(b) {
    await this.ensureClients();
    const ok = x => typeof x === 'string' && /^b[a-z0-9]{4,12}$/.test(x);
    if (!ok(b.from) || !ok(b.to) || b.from === b.to) return json({ error: 'bad_request' }, 400);
    const uids = this.mineUids(b), fromUids = this.mineUids({ uids: b.fromUids });
    const rows = await this.mineRows([{ bid: b.from, uids: fromUids }, { bid: b.to, uids: uids.filter(u => !fromUids.includes(u)) }]);
    const rf = rows[0], rt = rows[1];
    let note = rt.note;
    if (rf.note && !note) note = rf.note;
    else if (rf.note && rf.note !== note && !note.includes(rf.note)) note = (note + '\n' + rf.note).slice(0, 500);
    const grp = rt.grp || rf.grp, upd = {};
    if (note || grp) {
      upd['bn:' + b.to] = { note, grp };
      for (const c of (await Promise.all(uids.map(u => this.getClient(u)))).filter(Boolean)) { c.note = note; c.grp = grp; upd['c:' + c.uid] = c; }
      await this.st.put(upd);
    }
    await this.st.delete('bn:' + b.from);
    return json({ ok: true });
  }
  /* Последние заказы магазина у этого дистрибьютора. */
  async mineOrders(uids) {
    const ids = [];
    for (const u of this.mineUids({ uids })) for (const id of (await this.st.get('m:' + u)) || []) if (!ids.includes(id)) ids.push(id);
    const orders = await this.getOrders(ids);
    return orders.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 30).map(adminOrder);
  }

  /* Избранное клиента: хранится отдельно от базы клиентов, поэтому тот, кто только отмечает товары, в базе не появляется. */
  async getFav(uid) { const x = await this.st.get('f:' + uid); return Array.isArray(x) ? x : []; }
  async saveFav(uid, body) {
    if (!Array.isArray(body.ids) || body.ids.length > MAX_FAV) return json({ error: 'bad_request' }, 400);
    const have = new Set((await this.getProd()).items.map(i => i.id));
    const ids = [];
    for (const id of body.ids) {
      if (!validId(id)) return json({ error: 'bad_request' }, 400);
      if (have.has(id) && !ids.includes(id)) ids.push(id);
    }
    if (ids.length) await this.st.put('f:' + uid, ids); else await this.st.delete('f:' + uid);
    return json({ fav: ids });
  }

  /* «Kelganda ayting». wt:<покупатель> — какие товары он ждёт (для кнопки в приложении), wn:<товар> — кто ждёт [{u, l}],
     wnx — товары, которые кто-то ждёт. Когда товар снова можно заказать (waitCheck), бот пишет каждому и список товара стирается. */
  /* «Магазин приглашает магазин» (настройки cfg.shop.ref, см. cleanRef).
     rk:<покупатель> — его ключ в ссылке, rq:<ключ> — чей ключ; ri:<покупатель> — кого он пригласил [{u, nm, at, st: join|ord|ok|lim}];
     rj:<новый> — кто его пригласил {by, at, ord, ok}; rw:<покупатель> — его скидки за приглашения [{p, k: inv|new, nm, at}], по одной на заказ. */
  async refCredits(uid) { const x = await this.st.get('rw:' + uid); return Array.isArray(x) ? x.filter(c => c && c.p > 0) : []; }
  async refLink(uid) {
    let tok = await this.st.get('rk:' + uid);
    if (!tok) {
      do { tok = randId(8).toLowerCase(); } while (await this.st.get('rq:' + tok));
      await this.st.put({ ['rk:' + uid]: tok, ['rq:' + tok]: uid });
    }
    const bot = await this.botUser();
    return bot ? 'https://t.me/' + bot + '?start=r_' + this.did + '_' + tok : '';
  }
  async refState(uid) {
    const ref = cleanRef((await this.getCfg()).shop.ref);
    if (!ref.on) return { on: false };
    const list = ((await this.st.get('ri:' + uid)) || []).map(x => ({ nm: x.nm, at: x.at, st: x.st }));
    return { on: true, p: ref.p, np: ref.np, mx: ref.mx, link: await this.refLink(uid), list, cr: (await this.refCredits(uid)).map(c => ({ p: c.p, k: c.k, nm: c.nm || '' })) };
  }
  /* Новый человек открыл ссылку магазина (бот передал её с площадки). Засчитывается только тому, кто здесь ещё ничего не заказывал. */
  async refJoin(b) {
    const ref = cleanRef((await this.getCfg()).shop.ref), uid = Number(b.uid), tok = String(b.tok || '');
    if (!ref.on || !Number.isSafeInteger(uid) || !/^[a-z0-9]{6,12}$/.test(tok)) return { ok: false };
    const by = await this.st.get('rq:' + tok);
    if (!by || by === uid) return { ok: false };
    if (await this.st.get('rj:' + uid)) return { ok: false, why: 'again' };
    if (((await this.st.get('m:' + uid)) || []).length || await this.getClient(uid)) return { ok: false, why: 'old' };
    const at = new Date().toISOString(), nm = cleanStr(b.nm || '', 60);
    const ri = [{ u: uid, nm, at, st: 'join' }].concat((await this.st.get('ri:' + by)) || []).slice(0, 50);
    const upd = { ['rj:' + uid]: { by, at }, ['ri:' + by]: ri };
    if (ref.np > 0) upd['rw:' + uid] = [{ p: ref.np, k: 'new', at }];
    await this.st.put(upd);
    return { ok: true, by };
  }
  /* Новый магазин оформил заказ: у пригласившего в списке он «сделал заказ», с названием магазина. */
  async refOrdered(uid, o) {
    const rj = await this.st.get('rj:' + uid);
    if (!rj || rj.ord) return {};
    rj.ord = o.createdAt;
    const ri = (await this.st.get('ri:' + rj.by)) || [], e = ri.find(x => x.u === uid);
    if (e) { e.st = e.st === 'join' ? 'ord' : e.st; e.nm = cleanStr(o.org || o.name || e.nm, 60); }
    return { ['rj:' + uid]: rj, ['ri:' + rj.by]: ri };
  }
  /* Первая выдача нового магазина: пригласивший получает скидку на следующий заказ (если в этом месяце предел не исчерпан) и сообщение. */
  async refReward(o) {
    const rj = await this.st.get('rj:' + o.uid);
    if (!rj || rj.ok) return null;
    const ref = cleanRef((await this.getCfg()).shop.ref), at = new Date().toISOString(), mon = at.slice(0, 7);
    const ri = (await this.st.get('ri:' + rj.by)) || [], e = ri.find(x => x.u === o.uid), nm = cleanStr(o.org || o.name || (e && e.nm) || '', 60);
    const got = ri.filter(x => x.st === 'ok' && String(x.ok || '').slice(0, 7) === mon).length;
    const ok = ref.on && got < ref.mx;
    rj.ok = at;
    if (e) { e.st = ok ? 'ok' : 'lim'; e.nm = nm; if (ok) e.ok = at; }
    const put = { ['rj:' + o.uid]: rj, ['ri:' + rj.by]: ri };
    if (!ok) return { put, msg: null };
    put['rw:' + rj.by] = (await this.refCredits(rj.by)).concat([{ p: ref.p, k: 'inv', nm, at }]).slice(0, 50);
    const cfg = await this.getCfg();
    const msg = { chat_id: rj.by, text: biL(() => L('🎉 ' + nm + ' получил свой первый заказ! Спасибо за приглашение: на следующий заказ в «' + (cfg.shop.name || '') + '» у вас скидка ' + ref.p + '%.',
      '🎉 ' + nm + ' birinchi buyurtmasini oldi! Taklifingiz uchun rahmat: «' + (cfg.shop.name || '') + '»dagi keyingi buyurtmangizga ' + ref.p + '% chegirma.')),
      reply_markup: openBtn(this.origin, btn2('Katalogni ochish', 'Открыть каталог'), shopUrl(this.origin, this.did)) };
    return { put, msg };
  }
  async getWait(uid) { const x = await this.st.get('wt:' + uid); return Array.isArray(x) ? x : []; }
  async waitSet(u, b) {
    const uid = u.id, id = b.id, on = b.on !== false;
    if (!validId(id)) return json({ error: 'bad_request' }, 400);
    const prod = await this.getProd(), it = prod.items.find(x => x.id === id);
    let mine = await this.getWait(uid);
    if (!on) {
      if (mine.includes(id)) {
        mine = mine.filter(x => x !== id);
        const list = ((await this.st.get('wn:' + id)) || []).filter(w => w.u !== uid);
        const upd = {}, del = [];
        if (mine.length) upd['wt:' + uid] = mine; else del.push('wt:' + uid);
        if (list.length) upd['wn:' + id] = list; else { del.push('wn:' + id); upd.wnx = ((await this.st.get('wnx')) || []).filter(x => x !== id); }
        if (Object.keys(upd).length) await this.st.put(upd);
        if (del.length) await this.st.delete(del);
      }
      return json({ wait: mine });
    }
    if (!it || it.hid || (it.ms && it.ms !== 'wait')) return json({ error: 'not_found' }, 404);
    if (canOrder(it, await this.getStk())) return json({ error: 'in_stock', wait: mine }, 409);
    if (mine.includes(id)) return json({ wait: mine });
    if (mine.length >= WAIT_MAX) return json({ error: 'limit', wait: mine }, 409);
    const list = (await this.st.get('wn:' + id)) || [];
    if (list.length >= WAIT_PER) return json({ error: 'full', wait: mine }, 409);
    list.push({ u: uid, l: u.language_code === 'ru' ? 'ru' : 'uz' });
    const lang = cleanStr(b.lang || '', 2);
    if (lang === 'ru' || lang === 'uz') list[list.length - 1].l = lang;
    mine = mine.concat([id]);
    const idx = (await this.st.get('wnx')) || [];
    await this.st.put({ ['wt:' + uid]: mine, ['wn:' + id]: list, wnx: idx.includes(id) ? idx : idx.concat([id]) });
    return json({ wait: mine });
  }
  /* Сколько магазинов ждёт каждый товар: продавцу в каталоге (поле wq у товара). */
  async waitCounts() {
    const idx = (await this.st.get('wnx')) || [];
    if (!idx.length) return {};
    const map = await this.getMany(idx.map(id => 'wn:' + id)), out = {};
    idx.forEach(id => { const l = map.get('wn:' + id); if (Array.isArray(l) && l.length) out[id] = l.length; });
    return out;
  }
  async withWait(pub) {
    const c = await this.waitCounts();
    if (Object.keys(c).length) pub.items = pub.items.map(it => c[it.id] ? Object.assign({}, it, { wq: c[it.id] }) : it);
    return pub;
  }
  /* После всего, что может вернуть товар в продажу (остаток, «есть в наличии», проверка, отмена заказа): кто ждал — получает сообщение. */
  async waitCheck() {
    const idx = (await this.st.get('wnx')) || [];
    if (!idx.length) return 0;
    const prod = await this.getProd(), stk = await this.getStk();
    const byId = new Map(prod.items.map(i => [i.id, i]));
    const ready = idx.filter(id => !byId.has(id) || canOrder(byId.get(id), stk));
    if (!ready.length) return 0;
    const lists = await this.getMany(ready.map(id => 'wn:' + id));
    const users = new Map(), shopName = (await this.getCfg()).shop.name || '';
    const bot = await this.botUser();
    let sent = 0;
    for (const id of ready) {
      const it = byId.get(id), list = lists.get('wn:' + id) || [];
      for (const w of list) {
        if (!users.has(w.u)) users.set(w.u, []);
        users.get(w.u).push(id);
        if (!it) continue;   // товар удалили: ждать больше нечего, сообщения нет
        const btn = w.l === 'ru' ? '🛒 Заказать' : '🛒 Buyurtma berish';
        const markup = bot ? { inline_keyboard: [[{ text: btn, url: miniLink(bot, this.did, id) }]] } : openBtn(this.origin, btn, shopUrl(this.origin, this.did));
        try { const r = await this.tg('sendMessage', { chat_id: w.u, text: waitText(it, w.l, shopName), reply_markup: markup }); if (r && r.ok) sent++; }
        catch (e) { console.error('wait notify failed', e && e.message || e); }
      }
    }
    const upd = { wnx: idx.filter(id => !ready.includes(id)) }, del = ready.map(id => 'wn:' + id);
    if (users.size) {
      const wts = await this.getMany([...users.keys()].map(x => 'wt:' + x));
      for (const [uid, ids] of users) {
        const left = (wts.get('wt:' + uid) || []).filter(x => !ids.includes(x));
        if (left.length) upd['wt:' + uid] = left; else del.push('wt:' + uid);
      }
    }
    await this.st.put(upd);
    await this.st.delete(del);
    return sent;
  }

  /* Склад принял заказ: кладовщик ввёл вес, перевозка = вес × ставка. Статус заказа не меняется. Первый приём пишет покупателю и продавцу,
     повторный (поправили вес) только покупателю. */
  async whReceive(b) {
    if (/^https:\/\/(?!internal)/.test(b.origin || '')) this.origin = b.origin;
    const id = String(b.id || ''), kg = Math.round(Number(b.kg) * 100) / 100, rate = Number(b.rate);
    if (!validId(id) || !Number.isFinite(kg) || kg <= 0 || kg > WH_KG_MAX || !Number.isInteger(rate) || rate < 0 || rate > WH_RATE_MAX) return json({ error: 'bad_request' }, 400);
    const o = await this.st.get('o:' + id);
    if (!o) return json({ error: 'not_found' }, 404);
    if (!NEXT[o.status]) return json({ error: 'closed', order: whOrder(o) }, 409);
    if (o.ship) return json({ error: 'shipping_allowed', order: whOrder(o) }, 409);
    const first = !o.wh, now = new Date().toISOString();
    o.wh = { at: first ? now : o.wh.at, kg, rate, fee: Math.round(kg * rate), bn: cleanStr(b.name, 60) };
    if (!first) o.wh.upd = now;
    o.whu = Number(b.uid) || 0;
    await this.st.put('o:' + id, o);
    if (this.env.BOT_TOKEN) {
      const cfg = await this.getCfg();
      if (o.uid) {
        try { await this.tg('sendMessage', { chat_id: o.uid, text: customerText(o, first ? 'warehouse' : 'warehouse2', cfg.shop), reply_markup: openBtn(this.origin, o.lang === 'uz' ? 'Buyurtmalarim' : 'Мои заказы', this.origin + '/?v=mine') }); }
        catch (e) { console.error('warehouse notify failed', e && e.message || e); }
      }
      if (first) {
        const who = [o.name, o.phone].filter(Boolean).join(', ');
        await this.notifyAdmins(biL(() => L('📦 Заказ ' + o.id + ' принят на складе Sarbon: вес ' + fmtKg(o.wh.kg, 'ru') + ', перевозка ' + money(o.wh.fee) + '.\nПокупатель: ' + who + '.\nДоговоритесь с покупателем об оплате.',
          '📦 Buyurtma ' + o.id + ' Sarbon omboriga qabul qilindi: ogʻirligi ' + fmtKg(o.wh.kg, 'uz') + ', yuk tashish ' + money(o.wh.fee) + '.\nXaridor: ' + who + '.\nToʻlov haqida xaridor bilan kelishib oling.')), btn2('Buyurtmalar', 'Заказы'));
      }
    }
    return json({ order: whOrder(o), first });
  }

  async myOrders(uid) {
    const ids = (await this.st.get('m:' + uid)) || [];
    const list = await this.getOrders(ids);
    return list.map(publicOrder);
  }

  /* --- заказы --- */
  /* Заказ агента: площадка проверяет, что покупатель из зоны агента, и называет его номер аккаунта (у покупателя без Telegram — «заготовку»).
     Дальше всё как у обычного заказа: те же проверки, остатки, уведомления продавцу; имя и телефон берутся из базы. */
  /* Агент принимает оплату долга наличными. Покупатель тот же, что и для заказа агента (площадка проверяет район и компанию).
     Сумма не больше долга; покупатель с Telegram получает обычный вопрос «Верно?». */
  async agentDebtPay(u, body) {
    if (!this.env.HUB) return json({ error: 'no_hub' }, 403);
    const amount = Number(body.amount);
    if (!validBid(body.bid) || !Number.isInteger(amount) || amount < 1 || amount > MAX_PAY) return json({ error: 'bad_request' }, 400);
    let hb = null;
    try { hb = await hubCall(this.env, '/__/sale-buyer', { uid: u.id, did: this.did, bid: body.bid, peek: 1 }); } catch (e) { console.error('agent buyer failed', e && e.message || e); }
    if (!hb || !hb.ok || !hb.buyer) return json({ error: hb && hb.error === 'forbidden' ? 'not_agent' : hb && hb.error === 'not_found' ? 'no_buyer' : 'hub_down' }, hb && hb.error === 'forbidden' ? 403 : hb && hb.error === 'not_found' ? 404 : 502);
    const suid = Number(hb.buyer.uid), k = hb.ag && String(hb.ag.k || ''), an = cleanStr((hb.ag && hb.ag.n) || '', 40);
    if (!Number.isSafeInteger(suid) || suid <= 0 || !AGK_RE.test(k)) return json({ error: 'hub_down' }, 502);
    const { lh } = await this.lgLoad(suid);
    const bal = lh ? Number(lh.bal) || 0 : 0;
    if (bal <= 0) return json({ error: 'no_debt' }, 409);
    if (amount > bal) return json({ error: 'over_debt', bal }, 409);
    const who = lh.name || lh.org || hb.buyer.name || '';
    const row = { k: 'pay', d: -amount, a: amount, m: 'cash', by: u.id, bn: an, agk: k, agn: an, note: cleanStr(body.note || '', LG_NOTE), cf: 'wait' };
    const res = await this.lgAdd(suid, [row]);
    const c = (await this.st.get('agc:' + k)) || { id: 'c' + randId(6).toLowerCase(), n: an, cash: 0, rows: [] };
    c.n = an || c.n; c.cash = (Number(c.cash) || 0) + amount;
    c.rows = c.rows.concat([{ t: new Date().toISOString(), k: 'in', a: amount, nm: cleanStr(who, 60), du: suid, n: res.ns[0] }]).slice(-AGC_KEEP);
    res.put['agc:' + k] = c;
    const idx = (await this.st.get('agcx')) || [];
    if (!idx.includes(k)) res.put.agcx = idx.concat([k]);
    await this.st.put(res.put);
    await this.askConfirm(suid, res.ns[0]);
    try { await hubCall(this.env, '/__/agent-cash-at', { k, did: this.did }); } catch (e) { console.error('agent cash index failed', e && e.message || e); }
    await this.notifyAdmins(biL(() => L('💰 Агент ' + an + ' принял оплату долга наличными: ' + (who || 'покупатель') + ', ' + money(amount) + '. Деньги у агента, пока вы не запишете «Получил».',
      '💰 Agent ' + an + ' qarz toʻlovini naqd qabul qildi: ' + (who || 'xaridor') + ', ' + money(amount) + '. «Oldim» deb yozmaguningizcha pul agentda.')));
    return json({ ok: true, bal: res.hdr.bal, cash: c.cash });
  }
  /* «Деньги у агентов» для продавца: у кого сколько на руках и последние записи. Ключ агента наружу не уходит, только номер записи. */
  /* свои агенты, уже вошедшие в приложение: 'u<аккаунт>' → имя */
  async agKeys() {
    const m = new Map();
    (await this.sgList()).forEach(g => { if (g.uid) m.set('u' + g.uid, g.name || ''); });
    return m;
  }
  async agPoints() {
    const m = await this.agKeys();
    if (!m.size) return { items: [], terrs: [] };
    let r = null;
    try { r = await hubCall(this.env, '/__/agent-points', { ks: [...m.keys()] }); } catch (e) { console.error('agent points failed', e && e.message || e); }
    if (!r || !Array.isArray(r.items)) return { items: [], terrs: [], err: true };
    return { items: r.items.map(x => Object.assign(x, { an: m.get(x.agent) || '' })), terrs: r.terrs || [] };
  }
  async agCashList() {
    const idx = (await this.st.get('agcx')) || [], items = [];
    for (const k of idx) {
      const c = await this.st.get('agc:' + k);
      if (c) items.push({ id: c.id, name: c.n || '', cash: Number(c.cash) || 0, rows: c.rows.slice(-AGC_SHOW).reverse().map(x => ({ t: x.t, k: x.k, a: x.a, nm: x.nm || '', bn: x.bn || '' })) });
    }
    items.sort((a, b) => b.cash - a.cash || String(a.name).localeCompare(String(b.name)));
    return { items, total: items.reduce((a, x) => a + x.cash, 0) };
  }
  /* Продавец записывает, что получил деньги от агента: сумма не больше того, что у агента на руках. */
  async agCashTake(id, body, u) {
    const amount = Number(body.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_PAY) return json({ error: 'bad_request' }, 400);
    const idx = (await this.st.get('agcx')) || [];
    for (const k of idx) {
      const c = await this.st.get('agc:' + k);
      if (!c || c.id !== id) continue;
      if (amount > (Number(c.cash) || 0)) return json({ error: 'over_cash', cash: Number(c.cash) || 0 }, 409);
      c.cash = (Number(c.cash) || 0) - amount;
      c.rows = c.rows.concat([{ t: new Date().toISOString(), k: 'out', a: amount, by: u.id, bn: whoName(u) }]).slice(-AGC_KEEP);
      await this.st.put('agc:' + k, c);
      return json(await this.agCashList());
    }
    return json({ error: 'not_found' }, 404);
  }
  async agentOrder(u, body) {
    if (await this.isOff()) return json({ error: 'shop_off' }, 403);
    if (!this.env.HUB) return json({ error: 'no_hub' }, 403);
    if (!validBid(body.bid) || !body.form || typeof body.form !== 'object') return json({ error: 'bad_request' }, 400);
    let hb = null;
    try { hb = await hubCall(this.env, '/__/sale-buyer', { uid: u.id, did: this.did, bid: body.bid }); } catch (e) { console.error('agent buyer failed', e && e.message || e); }
    if (!hb || !hb.ok || !hb.buyer) return json({ error: hb && hb.error === 'forbidden' ? 'not_agent' : hb && hb.error === 'not_found' ? 'no_buyer' : 'hub_down' }, hb && hb.error === 'forbidden' ? 403 : hb && hb.error === 'not_found' ? 404 : 502);
    const buyer = hb.buyer, suid = Number(buyer.uid);
    if (!Number.isSafeInteger(suid) || suid <= 0 || !hb.ag || typeof hb.ag.k !== 'string') return json({ error: 'hub_down' }, 502);
    const f = body.form;
    const form = { name: buyer.name, phone: buyer.phone, mode: f.mode, address: f.address, region: f.region, date: f.date, time: f.time, comment: f.comment, fp: f.fp };
    // новый покупатель для этой компании: до этого заказа у неё не было ни одного его заказа
    const prev = await this.getClient(suid), nw = !prev || !(Number(prev.n) > 0);
    const res = await this.placeOrder(u, Object.assign({}, body, { form }), { uid: suid, bid: buyer.id, k: hb.ag.k, n: cleanStr(hb.ag.n || '', 40) });
    if (res.status === 200) {
      try {
        const d = await res.clone().json();
        if (d && d.order) await hubCall(this.env, '/__/agent-ordered', { k: hb.ag.k, bid: buyer.id, did: this.did, oid: d.order.id, total: d.order.total, nw });
      } catch (e) { console.error('agent ordered failed', e && e.message || e); }
    }
    return res;
  }
  async placeOrder(u, body, ao) {
    if (await this.isOff()) return json({ error: 'shop_off' }, 403);
    await this.ensureClients();
    const cl0 = await this.getClient(ao ? ao.uid : u.id);
    if (cl0 && cl0.blocked) return json({ error: 'blocked' }, 403);
    const cfg = await this.getCfg();
    const prod = await this.getProd();
    const stk = await this.getStk();
    const rw = ao ? [] : await this.refCredits(u.id);
    const v = validateOrder(body, cfg, prod, stk, false, rw.length ? rw[0].p : 0);
    if (v.err) {
      const fresh = v.err === 'unavailable' || v.err === 'no_delivery' || v.err === 'no_region' || v.err === 'region_need' || v.err === 'stock' || v.err === 'min_order' || v.err === 'pack' || v.err === 'min_qty';
      return json({ error: v.err, short: v.short, min: v.min, id: v.id, step: v.step, minq: v.minq, cfg: fresh ? cfg : undefined, prod: fresh ? publicProd(prod, stk) : undefined }, fresh ? 409 : 400);
    }
    if (body.expectTotal !== undefined && Number(body.expectTotal) !== v.total) {
      return json({ error: 'price_changed', cfg, prod: publicProd(prod, stk) }, 409);
    }
    const uid = ao ? ao.uid : u.id;
    const ids = (await this.st.get('m:' + uid)) || [];
    const mine = await this.getOrders(ids);
    if (mine.filter(o => o.status === 'new').length >= MAX_NEW_PER_USER) return json({ error: 'too_many' }, 429);
    const act = (await this.st.get('act')) || [];
    if (act.length >= MAX_ACTIVE) return json({ error: 'busy' }, 503);

    let id;
    do { id = 'Z-' + randId(5); } while (await this.st.get('o:' + id));
    const order = {
      id, createdAt: new Date().toISOString(), status: 'new', lang: body.lang === 'uz' ? 'uz' : 'ru',
      name: v.name, phone: v.phone, mode: v.mode, address: v.address, pickupAt: v.pickupAt, comment: v.comment,
      items: v.items, total: v.total,
      uid, tg: ao ? { username: '', name: '' } : { username: cleanStr(u.username || '', 40), name: cleanStr([u.first_name, u.last_name].filter(Boolean).join(' '), 80) },
      msgs: []
    };
    if (ao) { order.agk = ao.k; order.agn = ao.n; if (isVu(uid)) order.vu = 1; if (validBid(ao.bid)) order.bid = ao.bid; }   // bid — точка из базы: при первой выдаче новая точка агента принимается сама   // кто из агентов принял заказ (agk — ключ агента на площадке, наружу не уходит)
    if (cl0 && cl0.org) order.org = cl0.org;
    const bi0 = (await this.baseInfo([uid]))[uid] || {}, bn0 = bi0.chk ? bi0.name : '';
    if (bn0) order.org = cleanStr(bn0, 80);   // магазин есть в «Покупателях»: в заказе его название оттуда (одно имя везде)
    if (v.mode === 'delivery' && v.region) order.region = v.region;
    if (v.loc) order.loc = v.loc;   // только в заказе: в базу покупателей точка попадает после подтверждения агентом
    if (v.fee > 0 || v.disc > 0) order.sub = v.sub;
    if (v.disc > 0) { order.disc = v.disc; order.dpct = v.dpct; }
    if (v.rfp > 0) { order.rfp = v.rfp; order.rfc = rw[0]; }   // часть скидки — за приглашение; при отмене заказа она вернётся покупателю
    if (v.fee > 0) order.fee = v.fee;
    if (v.far) order.far = v.far;   // дальняя доставка после оплаты: способ расчёта, вес, габариты, цена перевозки, как платят за неё, реквизиты
    ids.unshift(id); act.unshift(id);
    // откладываем товар под заказ: пока заказ не выдан и не отменён, эти штуки другим покупателям недоступны
    const upd = { ['o:' + id]: order, ['m:' + uid]: ids.slice(0, 40), act };
    if (v.rfp > 0) upd['rw:' + uid] = rw.slice(1);
    if (!ao) Object.assign(upd, await this.refOrdered(uid, order));
    const low = [];
    v.items.forEach(it => {
      const s = stk[it.id];
      if (!s) return;
      const before = stkAvail(s);
      s.r = r2(s.r + it.qty);
      (order.rs = order.rs || {})[it.id] = it.qty;
      low.push({ title: ruTitle(it), titleUz: uzTitle(it), p: it, before, after: stkAvail(s), low: s.low, q: s.q, r: s.r });
    });
    if (order.rs) upd.stk = stk;
    // клиентская база: заказ создаёт клиента, а у существующего дополняет только пустые поля и добавляет новый адрес
    let cl = cl0;
    if (!cl) {
      const idx = await this.clientsIdx();
      if (idx.length < MAX_CLIENTS) { cl = newClient(uid, order.createdAt); upd.cx = idx.concat([uid]); }
    }
    if (cl) {
      if (!cl.name) cl.name = order.name;
      if (!cl.phone) cl.phone = order.phone;
      if (bn0) cl.org = order.org;
      if (order.mode === 'delivery' && order.address && cl.addrs.length < MAX_ADDRS && !cl.addrs.some(a => sameAddr(a, order.address))) cl.addrs.push(order.address);
      cl.n += 1;
      cl.last = order.createdAt;
      if (!ao) { cl.tg = order.tg; cl.lang = order.lang; }
      else if (!cl.lang) cl.lang = order.lang;
      upd['c:' + uid] = cl;
    }
    await this.st.put(upd);
    // покупатель из заказа агента уже есть в базе: его данные там правит агент, заказ их не трогает
    if (!ao) await this.hubOrdered(uid, { name: order.name, phone: order.phone, org: order.org || '', addr: order.mode === 'delivery' ? order.address : '', terr: cleanStr(body.form.terr, 12), loc: order.loc });

    // уведомления: ошибки Telegram не должны ломать приём заказа
    const sent = [];
    const card = adminCard(await this.bs1(order), cfg.shop, this.origin, false, cl, this.did, await this.st.get('lh:' + uid));
    for (const aid of (await this.st.get('admins')) || []) {
      const t = await this.tg('sendMessage', { chat_id: aid, text: card.text, reply_markup: card.reply_markup });
      if (t.ok && t.result) sent.push({ chat_id: aid, message_id: t.result.message_id });
    }
    if (sent.length) {
      const cur = await this.st.get('o:' + id);
      if (cur) {
        cur.msgs = (cur.msgs || []).concat(sent);
        await this.st.put('o:' + id, cur);
      }
    }
    if (!isVu(uid)) await this.tg('sendMessage', { chat_id: uid, text: customerText(order, 'placed', cfg.shop), reply_markup: openBtn(this.origin, order.lang === 'uz' ? 'Buyurtmalarim' : 'Мои заказы', this.origin + '/?v=mine') });
    await this.stockAlert(low);
    return json({ order: publicOrder(order), rcr: ((v.rfp > 0 ? rw[1] : rw[0]) || {}).p || 0 });
  }

  /* --- каталог --- */
  async saveProd(input, uid) { return json({ prod: await this.applyProd(input, uid) }); }
  /* Владелец площадки? Без площадки (одиночный магазин) продавец и есть владелец. */
  async isOwnerUid(uid) {
    if (!this.env.HUB) return true;
    try { const r = await hubCall(this.env, '/__/is-owner', { uid }); return !!(r && r.owner); } catch (e) { return false; }
  }
  /* Сохраняет каталог целиком (его присылает приложение или прайс) и возвращает его продавцу с метками проверки.
     Новые товары продавца начинаются черновиками (из прайса — сразу «ждёт проверки»), у владельца — сразу одобренными. */
  async applyProd(input, uid, newState) {
    const old = await this.getProd();
    const oldIds = new Set(old.items.map(i => i.id));
    const hasNew = normProd(input).items.some(o => !(validId(o.id) && oldIds.has(o.id)));
    const mod = hasNew && !(await this.isOwnerUid(uid)) ? { state: newState || 'draft', at: new Date().toISOString() } : null;
    const prod = sanitizeProd(input, old, mod);
    const kids = new Set((await this.trKindsGet()).map(x => x.id));
    prod.items.forEach(i => { if (i.ret && !kids.has(i.ret)) delete i.ret; });   // вид тары, которого у продавца нет, не сохраняем
    const keep = new Set(prod.items.map(i => i.id));
    const gone = old.items.map(i => i.id).filter(id => !keep.has(id));
    const stk = await this.getStk();
    const upd = { prod };
    if (gone.some(id => stk[id])) { gone.forEach(id => { delete stk[id]; }); upd.stk = stk; }   // остаток удалённого товара не копим
    await this.st.put(upd);
    if (gone.length) await this.st.delete(gone.flatMap(id => [1, 2, 3].map(n => photoKey(id, n))));   // фото удалённых товаров не копим
    await Promise.all(old.items.filter(i => gone.includes(i.id) && cleanVd(i.vd)).map(i => this.videoDrop(i.vd)));   // и посты с их видео в канале
    await this.videoResync(old.items, prod);   // у остальных постов подпись следует за товаром
    await this.hubSync();
    if (mod && mod.state === 'wait') {
      const fresh = prod.items.filter(i => i.ms === 'wait' && !oldIds.has(i.id));
      if (fresh.length) await this.modNotifyOwner(fresh.length);
    }
    await this.waitCheck();
    return await this.withWait(publicProd(prod, stk, true));
  }
  /* Продавец отправляет новые (или возвращённые) товары на проверку. ids — какие; без них — все черновики и возвращённые.
     Нужны название, цена и категория: у остальных в ответе bad (что исправить), они остаются как были. */
  async modSubmit(b) {
    const prod = await this.getProd();
    const want = Array.isArray(b.ids) ? new Set(b.ids.filter(validId)) : null;
    const sent = [], bad = [], now = new Date().toISOString();
    for (const it of prod.items) {
      if ((it.ms !== 'draft' && it.ms !== 'ret') || (want && !want.has(it.id))) continue;
      const why = modProblems(it, prod.cats);
      if (why.length) { bad.push({ id: it.id, why }); continue; }
      it.ms = 'wait'; it.mt = now; delete it.mc;
      sent.push(it);
    }
    if (!sent.length) return json({ error: 'nothing', bad }, 400);
    await this.st.put('prod', prod);
    await this.hubSync();
    await this.modNotifyOwner(sent.length);
    return json({ prod: publicProd(prod, await this.getStk(), true), sent: sent.length, bad });
  }
  /* Один раз на отправку: владельцу уходит «Дистрибьютор: на проверке N товаров» с кнопкой в раздел проверки. */
  async modNotifyOwner(n) {
    if (!this.env.HUB || !(n > 0)) return;
    try { await hubCall(this.env, '/__/mod-notify', { did: this.did, n, origin: this.origin }); }
    catch (e) { console.error('mod notify failed', e && e.message || e); }
  }
  /* Сообщение продавцам этого дистрибьютора (одобрили или вернули). */
  async modTellSellers(text, origin) {
    const url = /^https:\/\/(?!internal)/.test(origin || '') ? origin : '';
    for (const aid of (await this.st.get('admins')) || []) {
      try { await this.tg('sendMessage', Object.assign({ chat_id: aid, text }, url ? { reply_markup: openBtn(url, btn2('Mahsulotlarni ochish', 'Открыть товары'), sellerUrl(url, this.did)) } : {})); }
      catch (e) { console.error('mod tell failed', e && e.message || e); }
    }
  }
  /* Владелец: список товаров по статусам. seg: wait, ret или ok (одобренные через проверку). Ответ — вместе с числами по всем трём. */
  async modList(seg) {
    const prod = await this.getProd();
    const cat = new Map(prod.cats.map(c => [c.id, c]));
    const counts = { wait: 0, ret: 0, ok: 0 };
    prod.items.forEach(i => { if (i.ms === 'wait') counts.wait++; else if (i.ms === 'ret') counts.ret++; else if (!i.ms && i.ma) counts.ok++; });
    const pick = i => seg === 'ok' ? (!i.ms && i.ma) : i.ms === seg;
    const rows = prod.items.filter(pick).sort((a, b) => String(b.ma || b.mt || '').localeCompare(String(a.ma || a.mt || ''))).slice(0, 150)
      .map(i => Object.assign({}, i, { catName: (cat.get(i.cat) || {}).name || '', catUz: (cat.get(i.cat) || {}).uz || '' }));
    return { items: rows, counts, name: (await this.getCfg()).shop.name || '', cats: prod.cats };
  }
  async modApprove(b) {
    const prod = await this.getProd(), ids = new Set((Array.isArray(b.ids) ? b.ids : []).filter(validId));
    const done = [], now = new Date().toISOString();
    for (const it of prod.items) {
      if (!ids.has(it.id) || (it.ms !== 'wait' && it.ms !== 'ret')) continue;
      delete it.ms; delete it.mt; delete it.mc; it.ma = now;
      done.push(it);
    }
    if (done.length) {
      await this.st.put('prod', prod);
      await this.hubSync();
      await this.waitCheck();
      await this.modTellSellers(biL(() => {
        const nmOf = i => LANG === 'uz' ? i.uz || i.name : i.name;
        const names = done.slice(0, 8).map(i => '• ' + nmOf(i)).join('\n') + (done.length > 8 ? L('\n… и ещё ', '\n… va yana ') + (done.length - 8) : '');
        return done.length === 1 ? L('✅ Товар «' + nmOf(done[0]) + '» одобрен и появился в каталоге.', '✅ «' + nmOf(done[0]) + '» mahsuloti tasdiqlandi va katalogda paydo boʻldi.')
          : L('✅ Одобрено: ' + ruTovar(done.length) + '. Они появились в каталоге.\n', '✅ Tasdiqlandi: ' + done.length + ' ta mahsulot. Ular katalogda paydo boʻldi.\n') + names;
      }), b.origin);
    }
    return json({ ok: true, n: done.length });
  }
  async modReturn(b) {
    const reason = cleanStr(b.reason, MOD_REASON_MAX, true);
    if (!validId(b.id) || !reason) return json({ error: 'bad_request' }, 400);
    const prod = await this.getProd(), it = prod.items.find(x => x.id === b.id);
    if (!it) return json({ error: 'not_found' }, 404);
    if (it.ms !== 'wait' && it.ms !== 'ret') return json({ error: 'not_pending' }, 409);
    it.ms = 'ret'; it.mt = new Date().toISOString(); it.mc = reason; delete it.ma;
    await this.st.put('prod', prod);
    await this.hubSync();
    await this.modTellSellers(biL(() => L('↩️ Товар «' + it.name + '» возвращён на доработку.\nЧто исправить: ' + reason + '\nОткройте «Продавец» → «Каталог», исправьте и отправьте снова.',
      '↩️ «' + (it.uz || it.name) + '» mahsuloti qayta ishlash uchun qaytarildi.\nNimani tuzatish kerak: ' + reason + '\n«Sotuvchi» → «Katalog» boʻlimini oching, tuzating va qayta yuboring.')), b.origin);
    return json({ ok: true });
  }
  /* Владелец правит товар сам (текст, цена, упаковка); статус проверки при этом не меняется. */
  async modEdit(b) {
    if (!validId(b.id) || !b.item || typeof b.item !== 'object') return json({ error: 'bad_request' }, 400);
    const old = await this.getProd();
    if (!old.items.some(x => x.id === b.id)) return json({ error: 'not_found' }, 404);
    const F = ['name', 'uz', 'desc', 'descUz', 'cat', 'amount', 'unit', 'price', 'tiers', 'blk', 'box', 'only', 'tag', 'old'];
    const patch = {};
    F.forEach(k => { if (b.item[k] !== undefined) patch[k] = b.item[k]; });
    const prod = sanitizeProd({ cats: old.cats, items: old.items.map(x => x.id === b.id ? Object.assign({}, x, patch) : x) }, old);
    await this.st.put('prod', prod);
    await this.videoResync(old.items, prod);
    await this.hubSync();
    await this.waitCheck();
    return json({ item: prod.items.find(x => x.id === b.id) });
  }
  /* Фото товара от владельца (через площадку): то же, что у продавца, с теми же проверками. del=1 — убрать. */
  async modPhoto(request) {
    const q = new URL(request.url).searchParams, id = q.get('id') || '', n = Number(q.get('n') || 1);
    if (!validId(id)) return json({ error: 'not_found' }, 404);
    if (!Number.isInteger(n) || n < 1 || n > PHOTOS_MAX) return json({ error: 'bad_slot' }, 400);
    if (q.get('del') === '1') return await this.setPhoto(id, null, n);
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length > PROD_PHOTO_MAX) return json({ error: 'too_big' }, 413);
    if (!checkJpeg(bytes, PROD_PHOTO_LIM)) return json({ error: 'bad_photo' }, 400);
    return await this.setPhoto(id, bytes, n);
  }
  /* Прайс из Excel: apply=false только показывает, что изменится; apply=true записывает. */
  async importPrice(request, apply, uid) {
    if (Number(request.headers.get('content-length') || 0) > XL_MAX_FILE) return json({ error: 'bad_file', why: 'too_big' }, 413);
    const u = new Uint8Array(await request.arrayBuffer());
    if (u.length > XL_MAX_FILE) return json({ error: 'bad_file', why: 'too_big' }, 413);
    if (u.length < 100 || u[0] !== 0x50 || u[1] !== 0x4B) return json({ error: 'bad_file', why: 'not_xlsx' }, 400);
    let plan;
    try { plan = xlPlan(xlParse(await xlReadSheet(u)), await this.getProd()); }
    catch (e) {
      if (!(e instanceof XlErr)) console.error('import error', e && e.stack || e);
      return json({ error: 'bad_file', why: e instanceof XlErr ? e.why : 'not_xlsx' }, 400);
    }
    const out = {
      ok: true, applied: false,
      summary: { added: plan.added, updated: plan.updated, same: plan.same, errors: plan.errors.length, newCats: plan.newCats },
      changes: plan.changes.slice(0, 200), moreChanges: Math.max(0, plan.changes.length - 200),
      errors: plan.errors.slice(0, 50), moreErrors: Math.max(0, plan.errors.length - 50)
    };
    if (apply && plan.changes.length) { out.prod = await this.applyProd(plan.prod, uid, 'wait'); out.applied = true; }   // новые строки прайса сразу идут на проверку
    return json(out);
  }

  /* Приход, исправление остатка, порог «мало», выключение учёта. Всё считает сервер, приложение шлёт только действие. */
  async stockOp(u, b) {
    if (!validId(b.id)) return json({ error: 'bad_request' }, 400);
    const prod = await this.getProd();
    const it = prod.items.find(x => x.id === b.id);
    if (!it) return json({ error: 'not_found' }, 404);
    const stk = await this.getStk();
    const s0 = stk[it.id];
    const row = (kind, d, q) => ({ t: new Date().toISOString(), id: it.id, name: ruTitle(it), kind, d, q, by: cleanStr(u.first_name || '', 30) });
    const rows = [], low = [];
    if (b.op === 'off') {
      if (s0) { delete stk[it.id]; rows.push(row('off', 0, s0.q)); }
    } else if (b.op === 'low') {
      const n = intIn(b.n, 0, MAX_STOCK);
      if (n === null) return json({ error: 'bad_request' }, 400);
      if (!s0) return json({ error: 'not_tracked' }, 409);
      s0.low = n;
    } else if (b.op === 'in' || b.op === 'set') {
      // количество можно прислать в упаковках: u = 'box' (коробки) или 'blk' (блоки), n — их число; на склад идут штуки
      let nIn = b.n;
      if (b.u !== undefined && b.u !== null && b.u !== 'pc') {
        const size = b.u === 'box' || b.u === 'blk' ? packSize(it, b.u) : 0;
        if (!size) return json({ error: 'no_pack' }, 400);
        if (typeof b.n !== 'number' || !Number.isInteger(b.n) || b.n < 0 || b.n > MAX_STOCK) return json({ error: 'bad_request' }, 400);
        nIn = b.n * size;
      }
      const n = intIn(nIn, b.op === 'in' ? 1 : 0, MAX_STOCK);
      const lw = b.low === undefined || b.low === null ? null : intIn(b.low, 0, MAX_STOCK);
      if (n === null || (b.low !== undefined && b.low !== null && lw === null)) return json({ error: 'bad_request' }, 400);
      let s = s0;
      if (!s) { s = stk[it.id] = { q: 0, r: await this.reservedFor(it.id), low: 0 }; }
      const before = stkAvail(s), q0 = s.q;
      s.q = b.op === 'in' ? Math.min(MAX_STOCK, r2(s.q + n)) : n;
      if (lw !== null) s.low = lw;
      rows.push(row(!s0 ? 'start' : b.op === 'in' ? 'in' : 'fix', r2(s.q - q0), s.q));
      if (s0) low.push({ title: ruTitle(it), titleUz: uzTitle(it), p: it, before, after: stkAvail(s), low: s.low, q: s.q, r: s.r });
    } else return json({ error: 'bad_request' }, 400);
    const upd = { stk };
    if (rows.length) upd.jr = await this.jrWith(rows);
    await this.st.put(upd);
    await this.stockAlert(low);
    await this.waitCheck();
    return json({ stk });
  }
  /* Видео товара (см. VIDEO_CH). Бот спрашивает название, привязывает пост и убирает прежний; продавец и владелец убирают видео сами. */
  async videoInfo(pid) {
    const it = (await this.getProd()).items.find(x => x.id === pid);
    return it ? { ok: true, name: it.name, uz: it.uz || '', vd: cleanVd(it.vd), cap: videoCaption(it, await this.videoSeller()) } : { ok: false };
  }
  /* Имя продавца в подписи: то же, что площадка показывает в списке (summary().name) */
  async videoSeller() { return cleanStr((await this.getCfg()).shop.name || DEFAULT.shop.name, 60); }
  /* Подписи всех постов этого продавца: {pid, vd, cap} (владелец обновляет их кнопкой) */
  async videoCaps() {
    const prod = await this.getProd(), seller = await this.videoSeller();
    return prod.items.filter(i => cleanVd(i.vd) && !(i.vx && i.vx.c)).map(i => ({ pid: i.id, vd: i.vd, cap: videoCaption(i, seller) }));
  }
  /* Товар изменили (цена, акция, упаковка, описание...): у постов, чья подпись из-за этого поменялась, правим подпись в канале.
     Сравниваем подпись до и после, поэтому лишнего не трогаем. Сбой не страшен: пост останется со старой подписью. */
  async videoResync(oldItems, prod) {
    if (!this.env.HUB) return;
    try {
      const was = new Map(oldItems.map(i => [i.id, i])), seller = await this.videoSeller(), edits = [];
      prod.items.forEach(it => {
        const o = was.get(it.id);
        if (!o || !cleanVd(it.vd) || it.vd !== o.vd || (it.vx && it.vx.c)) return;   // нет видео, видео только что заменили (подпись уже свежая) или текст свой
        const cap = videoCaption(it, seller);
        if (cap !== videoCaption(o, seller)) edits.push({ pid: it.id, vd: it.vd, cap });
      });
      if (edits.length) await hubCall(this.env, '/__/video-edit', { did: this.did, edits: edits.slice(0, VIDEO_CAP_EDITS) });
    } catch (e) { console.error('video resync failed', e && e.message || e); }
  }
  async videoSet(pid, vd, vx) {
    const prod = await this.getProd();
    const it = prod.items.find(x => x.id === pid);
    if (!it || !cleanVd(vd)) return { ok: false };
    const old = cleanVd(it.vd);
    it.vd = vd;
    const x = cleanVx(vx);
    if (x) it.vx = x; else delete it.vx;
    await this.st.put('prod', prod);
    return { ok: true, old };
  }
  /* Удаляет пост из канала (нужно право «Удаление сообщений»); сбой не страшен: пост просто останется в канале. */
  async videoDrop(vd) {
    const v = vdParts(vd);
    if (v) await this.tg('deleteMessage', { chat_id: '@' + v.ch, message_id: v.id });
  }
  async videoRemove(pid) {
    const prod = await this.getProd();
    const it = prod.items.find(x => x.id === pid);
    if (!it) return { ok: false };
    const old = cleanVd(it.vd);
    if (old) { delete it.vd; delete it.vx; await this.st.put('prod', prod); await this.videoDrop(old); }
    return { ok: true };
  }
  async videoList() {
    return (await this.getProd()).items.filter(i => cleanVd(i.vd)).map(i => ({ id: i.id, name: i.name, uz: i.uz || '', vd: i.vd }));
  }
  /* Кладёт фото под номером n (замена или добавление в конец) или убирает его, а следующие сдвигает на одно место вперёд.
     Номер больше «сколько есть + 1» нельзя: фото идут подряд. Ответ: версии всех трёх мест (пустая строка, если места нет). */
  async setPhoto(id, bytes, n) {
    n = n || 1;
    const prod = await this.getProd();
    const it = prod.items.find(x => x.id === id);
    if (!it) return json({ error: 'not_found' }, 404);
    const vers = photoVers(it);
    const put = {}, del = [];
    if (bytes) {
      if (n > vers.length + 1) return json({ error: 'bad_slot' }, 400);
      vers[n - 1] = randId(6);
      put[photoKey(id, n)] = bytes;
    } else if (n <= vers.length) {
      for (let i = n; i < vers.length; i++) {
        // фото i+1 переезжает на место i, под новой версией, чтобы адрес в кэше не совпал ни с каким прежним
        put[photoKey(id, i)] = await this.st.get(photoKey(id, i + 1));
        vers[i - 1] = randId(6);
      }
      del.push(photoKey(id, vers.length));
      vers.length--;
    }
    it.pv = vers[0] || ''; it.pv2 = vers[1] || ''; it.pv3 = vers[2] || '';
    await this.st.put(Object.assign(put, { prod }));
    if (del.length) await this.st.delete(del);
    return json({ pv: it.pv, pv2: it.pv2, pv3: it.pv3 });
  }
  /* Фото компании: кладёт новое (версия меняется) или убирает; список продавцов на площадке обновляется сразу. */
  async setLogo(bytes) {
    const cfg = await this.getCfg();
    if (bytes) {
      cfg.shop.logo = randId(6);
      await this.st.put({ cfg, logo: bytes });
    } else {
      cfg.shop.logo = '';
      await this.st.put('cfg', cfg);
      await this.st.delete('logo');
    }
    await this.hubSync();
    return json({ logo: cfg.shop.logo });
  }
  /* Фото товара: открыто всем, как обычная картинка в каталоге. Адрес с ?v= меняется вместе с фото, поэтому кэш вечный.
     ?n=2 и ?n=3 — второе и третье фото; без n это первое. */
  async image(id, n) {
    if (!validId(id)) return new Response('not found', { status: 404 });
    const k = Number(n);
    const bytes = await this.st.get(id === LOGO_ID ? 'logo' : photoKey(id, Number.isInteger(k) && k >= 1 && k <= PHOTOS_MAX ? k : 1));
    if (!bytes) return new Response('not found', { status: 404 });
    return new Response(bytes, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' } });
  }

  /* Видео и кадр-заставка для просмотра в приложении: сервер берёт файл у Telegram и отдаёт его сам (ключ бота наружу не виден).
     Только у одобренных товаров. Safari просит куски файла (Range), поэтому они поддержаны. */
  async videoFile(id, thumb, request) {
    const gone = () => new Response('not found', { status: 404 });
    if (!validId(id)) return gone();
    const it = (await this.getProd()).items.find(x => x.id === id);
    const vx = it && !it.ms && cleanVd(it.vd) ? cleanVx(it.vx) : null;
    const fid = vx ? (thumb ? vx.t : vx.f) : '';
    if (!fid) return gone();
    const g = await this.tg('getFile', { file_id: fid });
    const fp = g && g.ok && g.result && typeof g.result.file_path === 'string' ? g.result.file_path : '';
    if (!/^[A-Za-z0-9_\/.-]{1,200}$/.test(fp) || fp.includes('..') || Number(g.result.file_size) > VIDEO_MAX_BYTES) return gone();
    const range = thumb ? '' : request.headers.get('range') || '';
    let up;
    try { up = await fetch(TG_FILE + this.env.BOT_TOKEN + '/' + fp, { headers: range ? { range } : {}, signal: AbortSignal.timeout(25000) }); }
    catch (e) { console.error('video fetch failed', e && e.message || e); return new Response('bad gateway', { status: 502 }); }
    if (up.status !== 200 && up.status !== 206) return gone();
    const head = { 'content-type': thumb ? 'image/jpeg' : vx.m, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff' };
    const isHead = request.method === 'HEAD';
    if (up.status === 206) {   // Telegram сам отдал кусок
      for (const k of ['content-range', 'content-length']) if (up.headers.get(k)) head[k] = up.headers.get(k);
      return new Response(isHead ? null : up.body, { status: 206, headers: head });
    }
    if (!range) {
      if (up.headers.get('content-length')) head['content-length'] = up.headers.get('content-length');
      return new Response(isHead ? null : up.body, { status: 200, headers: head });
    }
    // Telegram отдал файл целиком, хотя просили кусок: режем сами (файл не больше 20 МБ)
    const buf = await up.arrayBuffer(), size = buf.byteLength, r = parseRange(range, size);
    if (!r) return new Response(null, { status: 416, headers: Object.assign(head, { 'content-range': 'bytes */' + size }) });
    return new Response(isHead ? null : buf.slice(r[0], r[1] + 1), { status: 206, headers: Object.assign(head, { 'content-range': 'bytes ' + r[0] + '-' + r[1] + '/' + size, 'content-length': String(r[1] - r[0] + 1) }) });
  }

  async cancelMine(uid, id) {
    const o = await this.st.get('o:' + id);
    if (!o || o.uid !== uid) return json({ error: 'not_found' }, 404);
    // покупатель отменяет заказ, пока его не приняли; дальний заказ можно отменить и после принятия, пока он не оплачен
    if (!(o.status === 'new' || o.far && !o.pay && o.status === 'accepted') || shipLocked(o)) return json({ error: 'not_cancellable', order: publicOrder(o) }, 409);
    const res = await this.changeStatus(id, 'cancelled');
    if (res.err) return json({ error: res.err }, 409);
    await this.afterChange(res.order, 'customer');
    return json({ order: publicOrder(res.order) });
  }

  /* Выдача в долг (и часть, оплаченная сразу) в журнал расчётов магазина; магазин подтверждает запись в Telegram (cf «wait»). Возвращает put и номера записей. */
  async lgCredit(o, payRec, by, cour) {
    const total = Number(o.total) || 0;
    const mk = r => Object.assign(r, { by: by ? by.id : 0, bn: by ? by.name : '', cf: 'wait' }, cour ? { cid: cour.id } : {});
    const adds = [mk({ k: 'ch', d: total, a: total, ref: o.id, due: payRec.due })];
    if (payRec.paid) adds.push(mk({ k: 'pay', d: -payRec.paid, a: payRec.paid, m: payRec.pm, ref: o.id }));
    if (cour && payRec.paid && payRec.pm !== 'cash') adds[1].vr = 'wait';
    const snap = {};
    if (o.name) snap.name = o.name;
    if (o.org) snap.org = o.org;
    if (o.phone) snap.phone = o.phone;
    if (o.mode === 'delivery' && o.address) snap.addr = o.address;
    if (o.lang) snap.lang = o.lang;
    return await this.lgAdd(o.uid, adds, snap);
  }

  /* Продавец разрешает отправку заказа со склада и записывает, как договорились об оплате: наличные, карта, перечисление или в долг (срок и часть, оплаченная сразу).
     Оплата записывается только здесь, обязательно: варианта «при получении» нет. Работает только для принятого на складе заказа, один раз. Оплата попадает в o.pay, долг в журнал расчётов. */
  async whAllow(b) {
    const id = String(b.id || '');
    if (!validId(id)) return { err: 'bad_request' };
    const o = await this.st.get('o:' + id);
    if (!o) return { err: 'not_found' };
    if (!NEXT[o.status]) return { err: 'closed', order: o };
    if (!o.wh) return { err: 'not_received', order: o };
    if (o.ship) return { err: 'already', order: o };
    const p = b.pay;
    if (!p || typeof p !== 'object') return { err: 'bad_pay', order: o };
    const nowIso = new Date().toISOString(), total = Number(o.total) || 0;
    const payRec = p.m === undefined ? null : cleanPay(p, total, dayOf(nowIso));
    if (!payRec) return { err: 'bad_pay', order: o };
    o.ship = { at: nowIso, m: payRec.m };
    o.shu = Number(b.uid) || 0;
    o.pay = payRec;
    const upd = { ['o:' + id]: o };
    let ask = null;
    if (payRec.m === 'credit' && o.uid && total > 0) {
      const lr = await this.lgCredit(o, payRec, { id: Number(b.uid) || 0, name: cleanStr(b.name, 60) }, null);
      Object.assign(upd, lr.put);
      ask = { uid: o.uid, n: lr.ns[0] };
    }
    await this.st.put(upd);
    return { order: o, ask };
  }

  /* Склад отправил заказ в Навои. Можно только после разрешения продавца, один раз; покупатель и продавец получают сообщение. */
  async whSent(b) {
    if (/^https:\/\/(?!internal)/.test(b.origin || '')) this.origin = b.origin;
    const id = String(b.id || '');
    if (!validId(id)) return { err: 'bad_request' };
    const o = await this.st.get('o:' + id);
    if (!o) return { err: 'not_found' };
    if (!NEXT[o.status]) return { err: 'closed', order: o };
    if (!o.ship) return { err: 'not_allowed', order: o };
    if (o.sent) return { err: 'already', order: o };
    o.sent = { at: new Date().toISOString(), bn: cleanStr(b.name, 60) };
    o.sntu = Number(b.uid) || 0;
    await this.st.put('o:' + id, o);
    await this.afterStage(o, 'sent');
    return { order: o };
  }
  /* Склад возвращает заказ из «Отправлены» (нажали по ошибке). Пока покупатель не отметил получение. */
  async whUnsent(b) {
    if (/^https:\/\/(?!internal)/.test(b.origin || '')) this.origin = b.origin;
    const id = String(b.id || '');
    if (!validId(id)) return { err: 'bad_request' };
    const o = await this.st.get('o:' + id);
    if (!o) return { err: 'not_found' };
    if (!NEXT[o.status]) return { err: 'closed', order: o };
    if (!o.sent) return { err: 'not_sent', order: o };
    if (o.got) return { err: 'received', order: o };
    delete o.sent; delete o.sntu;
    await this.st.put('o:' + id, o);
    await this.afterStage(o, 'unsent');
    return { order: o };
  }
  /* Продавец снимает разрешение на отправку: пока склад не отправил заказ и если он не записан в долг (долг уже в журнале расчётов). Запись об оплате при разрешении стирается, вес снова можно менять. */
  async whUnallow(b) {
    const id = String(b.id || '');
    if (!validId(id)) return { err: 'bad_request' };
    const o = await this.st.get('o:' + id);
    if (!o) return { err: 'not_found' };
    if (!NEXT[o.status]) return { err: 'closed', order: o };
    if (!o.ship) return { err: 'not_allowed', order: o };
    if (o.sent) return { err: 'sent', order: o };
    if (shipLocked(o)) return { err: 'credit', order: o };
    delete o.ship; delete o.shu; delete o.pay;
    await this.st.put('o:' + id, o);
    return { order: o };
  }
  /* Покупатель нажал «Получил»: заказ закрывается. Только так он и закрывается: само время заказ не закрывает. Оплата записана при разрешении отправки, при закрытии повторно не пишется.
     Старый заказ с оплатой «при получении» (раньше такой вариант был): закрывает продавец и записывает оплату. */
  async buyerGot(b) {
    if (/^https:\/\/(?!internal)/.test(b.origin || '')) this.origin = b.origin;
    const id = String(b.id || ''), uid = Number(b.uid);
    if (!validId(id) || !Number.isSafeInteger(uid)) return { err: 'bad_request' };
    const o = await this.st.get('o:' + id);
    if (!o || o.uid !== uid) return { err: 'not_found' };
    if (!NEXT[o.status]) return { err: 'closed', order: o };
    if (!o.sent && !farSent(o)) return { err: 'not_sent', order: o };
    if (o.got) return { order: o, closed: false };
    o.got = { at: new Date().toISOString(), by: 'buyer' };
    await this.st.put('o:' + id, o);
    const r = await this.afterGot(o);
    return { order: r.order, closed: r.closed };
  }
  /* Магазин оценил доставку. Оценка пишется в заказ (rt) и в короткий список rtl для сводки продавца.
     Оценка RATE_LOW и ниже — сообщение продавцу; 5 звёзд — спасибо доставщику (ему приходят только хорошие оценки). */
  async buyerRate(b) {
    if (/^https:\/\/(?!internal)/.test(b.origin || '')) this.origin = b.origin;
    const id = String(b.id || ''), uid = Number(b.uid), sc = b.s;
    if (!validId(id) || !Number.isSafeInteger(uid) || !Number.isInteger(sc) || sc < 1 || sc > 5) return { err: 'bad_request' };
    const k = Array.isArray(b.k) ? [...new Set(b.k.filter(x => typeof x === 'string' && RATE_TAGS[x]))] : [];
    const c = cleanMsg(b.c || '', RATE_C);
    const o = await this.st.get('o:' + id);
    if (!o || o.uid !== uid) return { err: 'not_found' };
    if (o.rt) return { err: 'rated', order: o };
    if (!rateable(o)) return { err: 'not_rateable', order: o };
    const at = new Date().toISOString();
    o.rt = { s: sc, k, c, at };
    const row = { id, s: sc, k, c, at, nm: cleanStr(o.org || o.name || '', 60), cr: o.cr || '', crn: cleanStr(o.crn || '', 40) };
    const rtl = [row].concat((await this.st.get('rtl')) || []).slice(0, RATE_KEEP);
    await this.st.put({ ['o:' + id]: o, rtl });
    const stars = n => '★'.repeat(n) + '☆'.repeat(5 - n);
    if (sc <= RATE_LOW) {
      await this.notifyAdmins(biL(() => L('⚠️ ' + row.nm + ' оценил доставку: ' + stars(sc) + ' (' + sc + ' из 5).\nЗаказ ' + id + (row.crn ? ', доставщик ' + row.crn : '') + '.'
        + (k.length ? '\nПометки: ' + rateTags(k) + '.' : '') + (c ? '\nКомментарий: «' + c + '»' : '') + '\nПозвоните покупателю и узнайте, что случилось.',
        '⚠️ ' + row.nm + ' yetkazib berishni baholadi: ' + stars(sc) + ' (5 dan ' + sc + ').\nBuyurtma ' + id + (row.crn ? ', yetkazuvchi ' + row.crn : '') + '.'
        + (k.length ? '\nBelgilar: ' + rateTags(k) + '.' : '') + (c ? '\nIzoh: «' + c + '»' : '') + '\nXaridorga qoʻngʻiroq qilib, nima boʻlganini bilib oling.')), btn2('Buyurtmalar', 'Заказы'));
    } else if (sc === 5 && o.cr) {
      const cr = await this.st.get('cr:' + o.cr), good = k.filter(x => RATE_GOOD.includes(x));
      if (cr && cr.uid) {
        try { await this.tg('sendMessage', { chat_id: cr.uid, text: biL(() => L('🌟 ' + row.nm + ' поставил вам 5 звёзд за доставку' + (good.length ? ': «' + rateTags(good) + '»' : '') + '. Спасибо!', '🌟 ' + row.nm + ' sizga yetkazib berish uchun 5 yulduz qoʻydi' + (good.length ? ': «' + rateTags(good) + '»' : '') + '. Rahmat!')) }); }
        catch (e) { console.error('rate thanks failed', e && e.message || e); }
      }
    }
    return { order: o };
  }
  /* Сводка оценок за 30 дней для продавца: средняя, доля «вовремя», по доставщикам, низкие оценки (последние 10). */
  async rateSummary() {
    const from = Date.now() - 30 * 86400000;
    const rows = ((await this.st.get('rtl')) || []).filter(r => Date.parse(r.at) >= from);
    if (!rows.length) return { n: 0 };
    const avg = a => Math.round(a.reduce((t, r) => t + r.s, 0) / a.length * 10) / 10;
    const by = new Map();
    rows.forEach(r => { if (!r.cr) return; if (!by.has(r.cr)) by.set(r.cr, { id: r.cr, name: r.crn, rows: [] }); by.get(r.cr).rows.push(r); });
    const top = a => { const m = {}; a.forEach(r => (r.k || []).forEach(x => { if (RATE_GOOD.includes(x)) m[x] = (m[x] || 0) + 1; })); return Object.keys(m).sort((x, y) => m[y] - m[x]).slice(0, 2); };
    return {
      n: rows.length, avg: avg(rows),
      ontime: Math.round(rows.filter(r => (r.k || []).includes('ontime')).length / rows.length * 100),
      cr: [...by.values()].map(x => ({ id: x.id, name: x.name, n: x.rows.length, avg: avg(x.rows), good: top(x.rows) })).sort((x, y) => y.avg - x.avg || y.n - x.n),
      low: rows.filter(r => r.s <= RATE_LOW).slice(0, 10).map(r => ({ id: r.id, s: r.s, k: r.k, c: r.c, at: r.at, nm: r.nm, crn: r.crn }))
    };
  }
  async afterGot(o) {
    const who = [o.name, o.phone].filter(Boolean).join(', ');
    const lab = btn2('Buyurtmalar', 'Заказы');
    if (!buyerCloses(o)) {
      await this.afterChange(o, 'ship');
      await this.notifyAdmins(biL(() => L('📥 Покупатель получил заказ ' + o.id + '.\nПокупатель: ' + who + '.\nОплата при получении: закройте заказ и отметьте, как заплатил покупатель.',
        '📥 Xaridor ' + o.id + ' buyurtmasini oldi.\nXaridor: ' + who + '.\nOlganda toʻlanadi: buyurtmani yoping va xaridor qanday toʻlaganini belgilang.')), lab);
      return { order: o, closed: false };
    }
    if (o.status !== 'ready') {   // склад уже принял заказ, значит продавец его отвёз: шаг «Отвезён на склад» пропускать нельзя
      o.status = 'ready'; o.statusAt = new Date().toISOString();
      await this.st.put('o:' + o.id, o);
    }
    const res = await this.changeStatus(o.id, 'done', undefined, null, { id: Number(o.uid) || 0, name: o.name || '' }, undefined, true);
    if (res.err) return { order: o, closed: false };
    await this.afterChange(res.order, null);
    await this.notifyAdmins(biL(() => L('✅ Покупатель получил заказ ' + o.id + ', заказ закрыт.\nПокупатель: ' + who + '.', '✅ Xaridor ' + o.id + ' buyurtmasini oldi, buyurtma yopildi.\nXaridor: ' + who + '.')), lab);
    return { order: res.order, closed: true };
  }
  /* Сообщения об этапах склада: карточки продавца обновляются, покупатель получает сообщение, продавцу пишем про отправку и её отмену. */
  async afterStage(o, kind) {
    await this.afterChange(o, 'ship');
    if (!this.env.BOT_TOKEN) return;
    const cfg = await this.getCfg(), who = [o.name, o.phone].filter(Boolean).join(', ');
    if (o.uid) {
      try { await this.tg('sendMessage', { chat_id: o.uid, text: customerText(o, kind, cfg.shop), reply_markup: openBtn(this.origin, o.lang === 'uz' ? 'Buyurtmalarim' : 'Мои заказы', this.origin + '/?v=mine') }); }
      catch (e) { console.error('stage notify failed', e && e.message || e); }
    }
    if (kind === 'sent') await this.notifyAdmins(biL(() => L('🚚 Заказ ' + o.id + ' отправлен со склада в Навои.\nПокупатель: ' + who + '.', '🚚 Buyurtma ' + o.id + ' ombordan Navoiyga joʻnatildi.\nXaridor: ' + who + '.')), btn2('Buyurtmalar', 'Заказы'));
    if (kind === 'unsent') await this.notifyAdmins(biL(() => L('⚠️ Склад отменил отправку заказа ' + o.id + ' в Навои.\nПокупатель: ' + who + '.', '⚠️ Ombor ' + o.id + ' buyurtmasini Navoiyga joʻnatishni bekor qildi.\nXaridor: ' + who + '.')), btn2('Buyurtmalar', 'Заказы'));
  }

  /* Меняет статус без обращений к сети между чтением и записью. */
  async changeStatus(id, to, pay, cour, by, assign, viaBuyer) {
    await this.ensureClients();
    await this.ensureReports();
    await this.ensureDlv();
    const o = await this.st.get('o:' + id);
    if (!o) return { err: 'not_found' };
    if (o.status === to) return { order: o, same: true };
    if (!(NEXT[o.status] || []).includes(to)) return { err: 'bad_transition', order: o };
    if (to === 'cancelled' && shipLocked(o)) return { err: 'shipping_allowed', order: o };
    // склад уже отправил заказ Базара в Навои: отменять поздно
    if (to === 'cancelled' && o.sent) return { err: 'shipped', order: o };
    // дальняя доставка: после «Оплата получена» отменить нельзя никому, возврат продавец и покупатель решают напрямую
    if (to === 'cancelled' && o.far && o.pay) return { err: 'paid_far', order: o };
    // заказ Базара закрывает только покупатель кнопкой «Получил» (viaBuyer): продавцу закрывать нечем
    if (to === 'done' && !cour && !viaBuyer && buyerCloses(o)) return { err: 'buyer_closes', order: o };
    // доставщик закрывает только свой заказ на доставку
    if (cour && (o.mode !== 'delivery' || o.cr !== cour.id || to !== 'done')) return { err: 'not_yours', order: o };
    // «Фото при доставке: обязательно»: без своего снимка доставщик заказ не закрывает (продажу на месте это не касается)
    if (cour && !o.fs && !(o.dph && o.dph.c === cour.id) && cleanDph((await this.getCfg()).shop.dph) === 'req') return { err: 'need_photo', order: o };
    // продавец не закрывает доставку, если есть доставщики: «Доставлен клиенту» нажимает доставщик
    if (!cour && to === 'done' && o.mode === 'delivery' && !noWhen(o) && !o.far && (await this.crActive()).length) return { err: 'use_courier', order: o };
    // дальняя доставка: груз везёт сам продавец или его водитель, отправлять без оплаты нельзя
    if (to === 'ready' && o.far && !o.pay) return { err: 'not_paid', order: o };
    const nowIso = new Date().toISOString();
    // отправка со склада уже разрешена с оплатой: она записана тогда, при выдаче повторно не пишется
    const prepaid = to === 'done' && !!((o.ship || o.far) && o.pay);   // оплата записана раньше: при разрешении отправки со склада или при получении денег за дальнюю доставку
    const payRec = to === 'done' ? (prepaid ? o.pay : cleanPay(pay, Number(o.total) || 0, dayOf(nowIso))) : null;
    if (to === 'done' && !payRec) return { err: 'bad_pay', order: o };
    o.status = to;
    o.statusAt = nowIso;
    if (to === 'ready' && o.far && !o.far.sd) o.far.sd = nowIso;   // груз отправлен: покупатель может нажать «Получил»
    // «Готов к отправке» с выбранным доставщиком: заказ сразу закреплён за ним
    if (assign && to === 'ready' && o.mode === 'delivery' && !o.far) {
      o.cr = assign.id; o.crn = assign.name; o.crAt = nowIso;
      if (assign.phone) o.crp = assign.phone; else delete o.crp;
    }
    const upd = { ['o:' + id]: o };
    let stats = null, ask = null, refMsg = null;
    if (!NEXT[to]) {
      const act = ((await this.st.get('act')) || []).filter(x => x !== id);
      const hist = ((await this.st.get('hist')) || []).filter(x => x !== id);
      hist.unshift(id);
      upd.act = act;
      upd.hist = hist.slice(0, HIST_CAP);
      stats = (await this.st.get('stats')) || { doneSum: 0, doneCount: 0 };
      if (to === 'done') { stats.doneSum += Number(o.total) || 0; stats.doneCount += 1; }
      upd.stats = stats;
      // отчёты: выданный заказ добавляется в запись своего дня
      if (to === 'done') {
        const day = dayOf(o.statusAt);
        const rp = (await this.st.get('rp:' + day)) || newRp();
        const cm0 = Number(rp.cm) || 0, tot0 = await this.commAccrued();   // итог «начислено» берётся до записи этого заказа
        rpAdd(rp, o, await this.getPct(), await this.catOf());
        upd['rp:' + day] = rp;
        upd.ctot = tot0 + (Number(rp.cm) || 0) - cm0;
        o.cmx = (Number(rp.cm) || 0) - cm0;   // комиссия, начисленная с этого заказа: нужна, если продажу отменят или сотрут
        const idx = (await this.st.get('rpx')) || [];
        if (!idx.includes(day)) {
          idx.push(day); idx.sort();
          const drop = idx.splice(0, Math.max(0, idx.length - RP_KEEP));
          if (drop.length) await this.st.delete(drop.map(d => 'rp:' + d));
          upd.rpx = idx;
        }
      }
      // отменённый заказ с доставкой остаётся в журнале «Итогов» с пометкой (в суммы не входит, считается в «Отменены»)
      if (to === 'cancelled' && !o.fs) await this.dlAdd(upd, o, 'c');
      // оплата: как заплатил магазин; выдача в долг (и часть, оплаченная сразу) попадает в журнал расчётов
      if (to === 'done') {
        o.pay = payRec;
        o.dk = cour ? 'c' : 's';   // кто выдал: доставщик (деньги у него) или продавец — нужно смене оплаты
        // тара и инвентарь: сколько оставили магазину и сколько пустых забрали
        const trv = cleanTr(pay && pay.tr, pay && pay.tr ? await this.trKindsGet() : null);
        if (trv && o.uid) {
          o.tr = trv;
          const tp = await this.trApply(o.uid, o, by, 1);
          Object.assign(upd, tp.put);
        }
        await this.dlAdd(upd, o);   // журнал «Итогов» доставки: в том же put, что и сам заказ
        const total = Number(o.total) || 0;
        if (!prepaid && payRec.m === 'credit' && o.uid && total > 0) {
          const lr = await this.lgCredit(o, payRec, by, cour);
          Object.assign(upd, lr.put);
          ask = { uid: o.uid, n: lr.ns[0], pn: payRec.paid && cour && payRec.pm !== 'cash' ? lr.ns[1] : 0 };
        }
        // наличные, которые доставщик принял у клиента, оседают в его кассе до сдачи продавцу (оплаченное при разрешении отправки сюда не попадает)
        if (cour && !prepaid) {
          const cashIn = payRec.m === 'cash' ? total : payRec.m === 'credit' && payRec.pm === 'cash' ? (payRec.paid || 0) : 0;
          // карта и перечисление не попадают в наличные доставщика: они ждут сверки продавцом с банком
          const nvIn = payRec.m === 'card' || payRec.m === 'bank' ? total : payRec.m === 'credit' && payRec.paid && payRec.pm !== 'cash' ? payRec.paid : 0;
          const c = cashIn > 0 || nvIn > 0 ? await this.crGet(cour.id) : null;
          if (c && cashIn > 0) Object.assign(upd, await this.crAdd(c, [{ k: 'in', d: cashIn, a: cashIn, o: o.id, nm: o.name || '' }]));
          else if (c) {
            const nm = payRec.m === 'credit' ? payRec.pm : payRec.m;
            this.nvAdd(c, Object.assign({ k: 'o', a: nvIn, m: nm, o: o.id, nm: o.name || '' }, ask && ask.pn ? { uid: o.uid, n: ask.pn } : {}));
            Object.assign(upd, await this.crAdd(c, [{ k: 'nv', d: 0, a: nvIn, m: nm, o: o.id, nm: o.name || '' }]));
          }
        }
      }
      // счётчики клиента: выдача добавляет сумму, отмена убирает заказ из счёта
      const cl = o.uid ? await this.getClient(o.uid) : null;
      if (cl) {
        if (to === 'done') { cl.ds += 1; cl.sum += Number(o.total) || 0; } else cl.n = Math.max(0, cl.n - 1);
        upd['c:' + o.uid] = cl;
      }
      // скидка за приглашение: при отмене заказа возвращается покупателю; первая выдача нового магазина награждает пригласившего
      if (to === 'cancelled' && o.rfc && o.uid) { upd['rw:' + o.uid] = [o.rfc].concat(await this.refCredits(o.uid)).slice(0, 50); delete o.rfc; upd['o:' + o.id] = o; }
      if (to === 'done' && o.uid && !o.fs) { const rr = await this.refReward(o); if (rr) { Object.assign(upd, rr.put); refMsg = rr.msg; } }
      // отложенный товар: при отмене возвращается в доступный, при выдаче списывается со склада
      if (o.rs) {
        const stk = await this.getStk(), rows = [];
        for (const pid of Object.keys(o.rs)) {
          const s = stk[pid], qty = Number(o.rs[pid]) || 0;
          if (!s) continue;
          s.r = Math.max(0, r2(s.r - qty));
          if (to === 'done') {
            const q0 = s.q, it = (o.items || []).find(x => x.id === pid) || { name: pid };
            s.q = Math.max(0, r2(s.q - qty));
            rows.push({ t: o.statusAt, id: pid, name: ruTitle(it), kind: 'out', d: r2(s.q - q0), q: s.q, ref: o.id });
          }
        }
        delete o.rs;
        upd.stk = stk;
        if (rows.length) upd.jr = await this.jrWith(rows);
      }
    }
    await this.st.put(upd);
    if (upd.stk) await this.waitCheck();   // отмена вернула отложенное: товар мог снова появиться
    // покупатель получил заказ: новая точка агента настоящая, знак «Ждёт проверки» снимается сам
    if (to === 'done' && this.env.HUB && (o.bid || o.uid)) { try { await hubCall(this.env, '/__/point-got', { bid: o.bid || '', uid: Number(o.uid) || 0 }); } catch (e) { console.error('point got failed', e && e.message || e); } }
    if (refMsg) { try { await this.tg('sendMessage', refMsg); } catch (e) { console.error('ref thanks failed', e && e.message || e); } }
    return { order: o, changed: true, stats: stats || undefined, ask: ask || undefined };
  }

  /* --- доставка: доставщики, «Взял», касса наличных --- */
  async crList() {
    const idx = (await this.st.get('crx')) || [];
    const map = await this.getMany(idx.map(i => 'cr:' + i));
    return idx.map(i => map.get('cr:' + i)).filter(Boolean);
  }
  /* Доставщики, которым можно передать заказ: вошли по ссылке и не отключены. Пока такие есть, доставку закрывает только доставщик. */
  async crActive() { return (await this.crList()).filter(c => c.uid && c.on !== false); }
  /* Остаток долга по заказам «в долг» из списка: Map id → сколько ещё не оплачено (0 — долг погашен). */
  /* копии заказов с остатком долга owe: для накладных, реестра и Excel */
  async withOwe(orders) {
    const ow = await this.oweOf(orders);
    return ow.size ? orders.map(o => ow.has(o.id) ? Object.assign({}, o, { owe: ow.get(o.id) }) : o) : orders;
  }
  async oweOf(list) {
    const cr = (list || []).filter(o => o && o.uid && o.pay && o.pay.m === 'credit' && o.status === 'done');
    const out = new Map();
    if (!cr.length) return out;
    const cu = [...new Set(cr.map(o => o.uid))], lgs = await this.getMany(cu.map(u => 'lg:' + u));
    cu.forEach(u => lgOwe(lgs.get('lg:' + u), cr.filter(o => o.uid === u).map(o => o.id)).forEach((v, k) => out.set(k, v)));
    return out;
  }
  async crGet(id) { const c = validCid(id) ? await this.st.get('cr:' + id) : null; return c && typeof c === 'object' ? c : null; }
  /* Доставщик по номеру в Telegram: только тот, кто вошёл по ссылке и не отключён. */
  async courierOf(uid) {
    const id = await this.st.get('cru:' + uid);
    const c = id ? await this.crGet(id) : null;
    return c && c.uid === uid && c.on !== false ? c : null;
  }
  async botUser() {
    if (!this.botun) {
      this.botun = (await this.st.get('botun')) || '';
      if (!this.botun) {
        const me = await this.tg('getMe', {});
        if (me.ok && me.result && me.result.username) { this.botun = String(me.result.username); await this.st.put('botun', this.botun); }
      }
    }
    return this.botun;
  }
  async courierMe(uid) { const c = await this.courierOf(uid); return c ? { id: c.id, name: c.name, credit: c.credit !== false, dm: crDm(c) } : null; }
  async crOut(c) {
    const o = crPub(c);
    const fresh = c.tok && Date.now() - (Number(c.tokAt) || 0) < CINV_MS;
    const b = fresh ? await this.botUser() : '';
    o.link = fresh && b ? 'https://t.me/' + b + '?start=c_' + this.did + '_' + c.tok : '';
    return o;
  }
  async crDetail(c) {
    const lg = (await this.st.get('cc:' + c.id)) || { rows: [] };
    return { courier: await this.crOut(c), rows: this.crRows(lg), nv: (c.nv || []).slice().reverse() };
  }
  /* Строки кассы для показа, новые сверху: последние CC_SHOW и все открытые вопросы по сдаче. Закрытие вопроса и отмена сдачи приклеены к своей строке. */
  crRows(lg, whole) {
    const now = Date.now(), all = lg.rows;
    const hr = new Map(all.filter(r => r.k === 'hr').map(r => [r.of, r])), ox = new Map(all.filter(r => r.k === 'ox').map(r => [r.of, r]));
    return (whole ? all : all.slice(0, -CC_SHOW).filter(hOpen).concat(all.slice(-CC_SHOW))).filter(r => r.k !== 'hr').map(r => {
      const x = Object.assign({}, r);
      if (r.k === 'out' || r.k === 'ox') {
        if (hOpen(r) && r.cf === 'wait' && now - Date.parse(r.t) > CF_LATE) x.late = true;
        const h = hr.get(r.n), v = ox.get(r.n);
        if (h) x.rsl = { bn: h.bn || '', why: h.why || '', t: h.t };
        if (v) { x.vwhy = v.why || ''; x.vbn = v.bn || ''; }
      }
      return x;
    }).reverse();
  }
  /* Касса доставщика целиком: то, что видит он сам. */
  async courierCash(c) {
    const lg = (await this.st.get('cc:' + c.id)) || { rows: [] };
    return { cash: Number(c.cash) || 0, lim: Number(c.lim) || 0, dl: crDl(c), cs: c.cs || '', late: crLate(c, Date.now()), hf: crHf(c, Date.now()), ask: crAsk(c), rows: this.crRows(lg), nv: (c.nv || []).slice().reverse() };
  }
  /* Дописывает строки в кассу доставщика и меняет остаток. Сам ничего не сохраняет: вызывающий кладёт put вместе со своими правками. */
  async crAdd(c, adds) {
    const lg = (await this.st.get('cc:' + c.id)) || { rows: [], seq: 0 };
    const now = new Date().toISOString();
    adds.forEach(a => { lg.seq += 1; lg.rows.push(Object.assign({ n: lg.seq, t: now }, a)); c.cash = (Number(c.cash) || 0) + a.d; });
    return crSave(c, lg);
  }
  /* Что видит доставщик: заказы на доставку, готовые к выезду (свободные и свои), и свои выданные сегодня. */
  async courierOrders(cour) {
    const act = (await this.st.get('act')) || [], hist = ((await this.st.get('hist')) || []).slice(0, 60);
    const del = (await this.getOrders(act)).filter(o => o.mode === 'delivery' && !o.far);
    const today = dayOf(new Date().toISOString());
    const done = (await this.getOrders(hist)).filter(o => (o.status === 'done' || o.status === 'cancelled' && o.fs && o.vd) && o.mode === 'delivery' && o.cr === cour.id && dayOf(o.statusAt) === today);
    const list = await this.withBs(del.filter(o => o.status === 'ready').concat(done));
    const heads = await this.getMany([...new Set(list.map(o => o.uid).filter(Boolean))].map(u => 'lh:' + u)), ow = await this.oweOf(done), trh = await this.trhOf(list);
    const orders = list.map(o => {
      const x = this.cview(o, cour);
      if (o.uid && trh[o.uid]) x.trh = trh[o.uid];   // сколько тары и инвентаря сейчас у покупателя: доставщик видит до выдачи
      if (ow.has(o.id)) x.owe = ow.get(o.id);
      const h = o.status === 'ready' && o.uid ? heads.get('lh:' + o.uid) : null;
      if (h && h.bal > 0) { const d = lgDue(h.open, today); x.debt = { bal: h.bal, over: d.over, days: d.days, due: d.due, uid: o.uid }; }
      return x;
    });
    return { orders, soon: del.filter(o => o.status === 'accepted').length, cash: Number(cour.cash) || 0, lim: Number(cour.lim) || 0, nvn: (cour.nv || []).length, dl: crDl(cour), late: crLate(cour, Date.now()), hf: crHf(cour, Date.now()), ask: crAsk(cour), dm: crDm(cour), dpm: cleanDph((await this.getCfg()).shop.dph) };
  }
  /* bot — покупатель есть в боте: ему можно прислать накладную файлом */
  cview(o, cour) { const x = adminOrder(o); x.mine = o.cr === cour.id; if (o.uid && !isVu(o.uid)) x.bot = 1; return x; }
  /* «Мои заказы» доставщика. st: go — везёт сейчас, done — выданные за days дней, x — отменённые за days дней.
     q — поиск по покупателю, телефону или номеру заказа. Выданные и отменённые берутся из журнала доставки (он хранится дольше списка завершённых). */
  async courierMy(cour, q) {
    await this.ensureDlv();
    const days = DL_RANGES.includes(Number(q.get('days'))) ? Number(q.get('days')) : 7;
    const st = ['go', 'done', 'x'].includes(q.get('st')) ? q.get('st') : 'go';
    const lim = Math.max(CMY_LIM, Math.min(CMY_MAX, Math.floor(Number(q.get('lim')) || CMY_LIM)));
    const s = cleanStr(q.get('q') || '', 40).trim().toLowerCase();
    const hit = o => !s || [o.id, o.name, o.org, o.phone].some(v => String(v || '').toLowerCase().includes(s));
    const today = dayOf(new Date().toISOString()), from = addDays(today, -(days - 1));
    const go = (await this.getOrders((await this.st.get('act')) || [])).filter(o => o.mode === 'delivery' && o.status === 'ready' && o.cr === cour.id);
    const idx = ((await this.st.get('dlx')) || []).filter(d => d >= from && d <= today);
    const map = await this.getMany(idx.map(d => 'dl:' + d)), recs = [];
    idx.forEach(d => { const a = map.get('dl:' + d); if (Array.isArray(a)) a.forEach(r => { if (r && r.cr === cour.id) recs.push(r); }); });
    recs.sort((a, b) => String(b.t).localeCompare(String(a.t)) || String(b.id).localeCompare(String(a.id)));
    const dn = recs.filter(r => !r.x), xx = recs.filter(r => r.x);
    const n = { go: go.length, done: dn.length, x: xx.length }, sum = dn.reduce((a, r) => a + (Number(r.a) || 0), 0);
    let list;
    if (st === 'go') list = go.sort((a, b) => String(a.crAt || '').localeCompare(String(b.crAt || ''))).filter(hit);
    else {
      const src = (st === 'done' ? dn : xx).slice(0, CMY_SCAN);
      // без поиска грузим только нужную страницу; с поиском — все записи периода (не больше CMY_SCAN)
      list = (await this.getOrders((s ? src : src.slice(0, lim + 1)).map(r => r.id))).filter(hit);
    }
    const page = await this.withBs(list.slice(0, lim)), ow = await this.oweOf(page), trh = await this.trhOf(page);
    return { st, days, n, sum, found: list.length, more: list.length > lim, orders: page.map(o => Object.assign(this.cview(o, cour), ow.has(o.id) ? { owe: ow.get(o.id) } : {}, o.uid && trh[o.uid] ? { trh: trh[o.uid] } : {})) };
  }
  /* Накладная фото по своему выданному заказу (доставка или продажа на месте).
     toBuyer — бот присылает фото покупателю (он должен быть в боте; не чаще раза в минуту на заказ).
     Иначе фото приходит самому доставщику (копия у него в боте) и готовится сообщение для выбора контакта в Telegram (shareMessage):
     он отправляет его покупателю от своего имени, даже если покупатель ещё не заходил в Sarbon. pid пустой — переслать фото из бота. */
  async courierInvPhoto(cour, id, toBuyer, ln, bytes) {
    const o = /^[A-Za-z0-9-]{1,12}$/.test(id) ? await this.st.get('o:' + id) : null;
    if (!o) return { err: 'not_found', code: 404 };
    if (o.cr !== cour.id || o.mode !== 'delivery') return { err: 'not_yours', code: 403 };
    if (o.status !== 'done') return { err: 'not_done', code: 409 };
    const sum = Number(o.total) || 0, link = /^https:\/\/t\.me\/[A-Za-z0-9_]{3,40}(\?start(app)?=[A-Za-z0-9_-]{1,64})?$/.test(ln) ? ln : '';
    // под фото только «спасибо» и ссылка: номер и сумма уже на самой накладной
    const cap = 'Спасибо за покупку! / Xaridingiz uchun rahmat!' + (link ? '\n' + link : '');
    if (toBuyer) {
      if (!o.uid || isVu(o.uid)) return { err: 'no_bot', code: 409 };
      const now = Date.now(), last = Number(await this.st.get('civ:' + o.id)) || 0;
      if (now - last < 60000) return { err: 'too_soon', code: 429 };
      await this.st.put('civ:' + o.id, now);
      const sent = await this.tgPhoto(o.uid, bytes, cap);
      if (!sent || !sent.ok) { await this.st.delete('civ:' + o.id); return { err: 'send_fail', code: 502 }; }
      return { ok: true, to: 'b' };
    }
    if (!cour.uid) return { err: 'send_fail', code: 502 };
    const own = await this.tgPhoto(cour.uid, bytes, 'Перешлите это фото покупателю.\nBu rasmni xaridorga yuboring.\n\n' + cap);
    const ph = own && own.ok && own.result && Array.isArray(own.result.photo) ? own.result.photo : [];
    const fid = ph.length ? String(ph[ph.length - 1].file_id || '') : '';
    if (!fid) return { err: 'send_fail', code: 502 };
    let pid = '';
    const pr = await this.tg('savePreparedInlineMessage', { user_id: cour.uid, result: { type: 'photo', id: ('i' + o.id + Date.now().toString(36)).slice(0, 64), photo_file_id: fid, caption: cap.slice(0, 1000) }, allow_user_chats: true, allow_group_chats: true });
    if (pr && pr.ok && pr.result && pr.result.id) pid = String(pr.result.id);
    return { ok: true, pid };
  }

  async courierTake(cour, id) {
    const o = await this.st.get('o:' + id);
    if (!o) return { err: 'not_found' };
    if (o.mode !== 'delivery' || o.status !== 'ready') return { err: 'bad_transition', order: o };
    if (o.cr === cour.id) return { order: o, same: true };
    if (o.cr) return { err: 'taken', order: o };
    // наличных на руках больше лимита или не сверено слишком много безнала: сначала сдать деньги
    if (cour.lim > 0 && (Number(cour.cash) || 0) >= cour.lim) return { err: 'cash_limit', order: o, cash: Number(cour.cash) || 0, lim: cour.lim };
    if ((cour.nv || []).length >= NV_MAX) return { err: 'nv_full', order: o };
    // деньги не сданы в срок: сначала сдать
    const late = crLate(cour, Date.now());
    if (late > 0) return { err: 'cash_late', order: o, cash: Number(cour.cash) || 0, late };
    o.cr = cour.id; o.crn = cour.name; o.crAt = new Date().toISOString();
    if (cour.phone) o.crp = cour.phone;
    await this.st.put('o:' + id, o);
    return { order: o, changed: true };
  }
  async courierRelease(cour, id) {
    const o = await this.st.get('o:' + id);
    if (!o) return { err: 'not_found' };
    if (o.cr !== cour.id || o.status !== 'ready') return { err: 'not_yours', order: o };
    delete o.cr; delete o.crn; delete o.crAt; delete o.crp;
    const dk = dphDrop(o);   // снимок этого доставщика заказу больше не нужен: следующий снимет свой
    await this.st.put('o:' + id, o);
    if (dk) await this.st.delete(dk);
    return { order: o, changed: true };
  }
  /* «Фото при доставке»: доставщик снимает накладную с подписью или товар у магазина до «Доставлен покупателю».
     Новый снимок заменяет прежний. Только свой заказ на доставку, пока он не выдан, и только если продавец не выключил фото. */
  async courierDph(cour, id, bytes) {
    const o = /^[A-Za-z0-9-]{1,12}$/.test(id) ? await this.st.get('o:' + id) : null;
    if (!o) return { err: 'not_found', code: 404 };
    if (o.cr !== cour.id || o.mode !== 'delivery') return { err: 'not_yours', code: 403 };
    if (o.status !== 'ready') return { err: 'not_ready', code: 409 };
    if (cleanDph((await this.getCfg()).shop.dph) === 'off') return { err: 'dph_off', code: 409 };
    o.dph = { v: Date.now().toString(36), at: new Date().toISOString(), c: cour.id, cn: cour.name || '' };
    await this.st.put({ ['o:' + id]: o, ['dp:' + id]: bytes });
    return { order: o };
  }
  /* Сам снимок: JPEG. Продавцу — любой заказ, доставщику — только свой. */
  async dphGet(id, cour) {
    const o = /^[A-Za-z0-9-]{1,12}$/.test(id) ? await this.st.get('o:' + id) : null;
    if (!o || !o.dph) return new Response('not found', { status: 404 });
    if (cour && o.cr !== cour.id) return new Response('forbidden', { status: 403 });
    const bytes = await this.st.get('dp:' + id);
    if (!bytes) return new Response('not found', { status: 404 });
    return new Response(bytes, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, no-store' } });
  }
  /* Продавец назначает доставщика (или возвращает заказ всем, если cid пустой). Лимиты кассы здесь не проверяются: решение за продавцом. */
  async setCourier(id, cid) {
    const o = await this.st.get('o:' + id);
    if (!o) return { err: 'not_found' };
    if (o.mode !== 'delivery' || o.status !== 'ready') return { err: 'bad_transition', order: o };
    let c = null;
    if (cid) {
      c = validCid(cid) ? await this.crGet(cid) : null;
      if (!c || !c.uid || c.on === false) return { err: 'no_courier', order: o };
    }
    if ((o.cr || '') === (c ? c.id : '')) return { order: o, same: true };
    const prev = o.cr ? { id: o.cr, name: o.crn || '' } : null;
    if (c) {
      o.cr = c.id; o.crn = c.name; o.crAt = new Date().toISOString();
      if (c.phone) o.crp = c.phone; else delete o.crp;
    } else { delete o.cr; delete o.crn; delete o.crAt; delete o.crp; }
    const dk = dphDrop(o);   // заказ у другого доставщика: прежний снимок не его
    await this.st.put('o:' + id, o);
    if (dk) await this.st.delete(dk);
    return { order: o, changed: true, prev };
  }
  /* Заказ закреплён продавцом за доставщиком: карточка уходит только ему, у остальных сообщения обновляются, прежний доставщик узнаёт, что заказ снят.
     fresh: заказ только что стал «готов» (карточки продавцов и клиент уже обработаны в afterChange). Без доставщика заказ уходит всем, как «Готов к отправке» из Telegram. */
  async afterAssign(o, prev, fresh) {
    const cfg = await this.getCfg(), ob = await this.bs1(o);
    if (!fresh) {
      await this.afterChange(o, null);
      if (o.cr && o.uid) await this.tg('sendMessage', { chat_id: o.uid, text: customerText(o, 'taken', cfg.shop), reply_markup: openBtn(this.origin, o.lang === 'uz' ? 'Buyurtmalarim' : 'Мои заказы', this.origin + '/?v=mine') });
    }
    if (o.cr) {
      for (const m of o.cm || []) await this.editCard(m, courierCard(ob, cfg.shop, this.origin, this.did, m.cid === o.cr ? 'given' : o.crn));
      const c = await this.crGet(o.cr);
      if (c && c.uid) {
        const card = courierCard(ob, cfg.shop, this.origin, this.did, 'given');
        const t = await this.tg('sendMessage', { chat_id: c.uid, text: card.text, reply_markup: card.reply_markup });
        if (t.ok && t.result) {
          const cur = await this.st.get('o:' + o.id);
          if (cur) { cur.cm = (cur.cm || []).concat([{ chat_id: c.uid, message_id: t.result.message_id, cid: c.id }]); await this.st.put('o:' + o.id, cur); }
        }
      }
    } else {
      for (const m of o.cm || []) await this.editCard(m, courierCard(ob, cfg.shop, this.origin, this.did, null));
      await this.notifyCouriers(o, cfg, null, true);
    }
    if (prev && prev.id !== o.cr) {
      const pc = await this.crGet(prev.id);
      if (pc && pc.uid) await this.tg('sendMessage', { chat_id: pc.uid, text: biL(() => L('↩️ Продавец снял с вас заказ ' + o.id + (o.cr ? ': теперь его везёт ' + o.crn + '.' : '.'), '↩️ Sotuvchi ' + o.id + ' buyurtmasini sizdan oldi' + (o.cr ? ': endi uni ' + o.crn + ' olib boradi.' : '.'))) });
    }
  }
  /* Заказ взяли: карточки продавцов и сообщения других доставщиков обновляются, клиент узнаёт, кто везёт. */
  async afterTake(o) {
    const cfg = await this.getCfg(), ob = await this.bs1(o);
    await this.afterChange(o, null);
    for (const m of o.cm || []) {
      const card = courierCard(ob, cfg.shop, this.origin, this.did, m.cid === o.cr ? 'mine' : o.crn);
      await this.editCard(m, card);
    }
    await this.tg('sendMessage', { chat_id: o.uid, text: customerText(o, 'taken', cfg.shop), reply_markup: openBtn(this.origin, o.lang === 'uz' ? 'Buyurtmalarim' : 'Мои заказы', this.origin + '/?v=mine') });
  }
  /* Заказ вернули в свободные: сообщения доставщиков снова с кнопкой «Взял», продавцы видят, что доставщика нет. */
  async afterRelease(o, byId) {
    const cfg = await this.getCfg(), ob = await this.bs1(o);
    await this.afterChange(o, null);
    for (const m of o.cm || []) await this.editCard(m, courierCard(ob, cfg.shop, this.origin, this.did, null));
    await this.notifyCouriers(o, cfg, byId, true);
  }
  /* Готовый заказ на доставку приходит всем доставщикам с кнопкой «Взял»; номера сообщений запоминаются, чтобы потом обновить. */
  async notifyCouriers(o, cfg, except, again) {
    const list = (await this.crActive()).filter(c => c.id !== except);
    if (!list.length) return;
    const sent = [], ob = await this.bs1(o);
    for (const c of list) {
      if (again && (o.cm || []).some(m => m.cid === c.id)) continue;   // у него сообщение уже есть и обновлено
      const card = courierCard(ob, cfg.shop, this.origin, this.did, null);
      const t = await this.tg('sendMessage', { chat_id: c.uid, text: card.text, reply_markup: card.reply_markup });
      if (t.ok && t.result) sent.push({ chat_id: c.uid, message_id: t.result.message_id, cid: c.id });
    }
    if (sent.length) {
      const cur = await this.st.get('o:' + o.id);
      if (cur) { cur.cm = (cur.cm || []).concat(sent); await this.st.put('o:' + o.id, cur); }
    }
  }
  /* Нажатие «Взял» под сообщением в чате доставщика. */
  async onCourierCb(cq, p, answer) {
    const cour = cq.from ? await this.courierOf(cq.from.id) : null;
    if (!cour) return answer(ans2('Нет доступа', 'Ruxsat yoʻq'), true);
    const cfg = await this.getCfg();
    const here = cq.message && cq.message.chat ? { chat_id: cq.message.chat.id, message_id: cq.message.message_id } : null;
    const res = await this.courierTake(cour, p.id);
    if (res.err === 'not_found') return answer(ans2('Заказ не найден', 'Buyurtma topilmadi'), true);
    if (res.err === 'taken') {
      if (here) await this.editCard(here, courierCard(await this.bs1(res.order), cfg.shop, this.origin, this.did, res.order.crn));
      return answer(ans2('Заказ уже взял ' + res.order.crn, 'Buyurtmani allaqachon ' + res.order.crn + ' olgan'), true);
    }
    if (res.err === 'cash_limit') return answer(biL(() => L('Сначала сдайте деньги продавцу: на руках ' + money(res.cash) + ', лимит ' + money(res.lim), 'Avval pulni sotuvchiga topshiring: qoʻlingizda ' + money(res.cash) + ', limit ' + money(res.lim)), '\n'), true);
    if (res.err === 'nv_full') return answer(ans2('Сначала покажите продавцу оплаты картой и переводом на сверку', 'Avval karta va oʻtkazma toʻlovlarini sotuvchiga solishtirish uchun koʻrsating'), true);
    if (res.err === 'cash_late') return answer(biL(() => L('Сначала сдайте деньги продавцу: на руках ' + money(res.cash) + ', просрочка ' + res.late + ' дн.', 'Avval pulni sotuvchiga topshiring: qoʻlingizda ' + money(res.cash) + ', kechikish ' + res.late + ' kun'), '\n'), true);
    if (res.err) return answer(ans2('Этот заказ уже не ждёт доставки', 'Bu buyurtma endi yetkazishni kutmayapti'), true);
    if (res.changed) await this.afterTake(res.order);
    else if (here) await this.editCard(here, courierCard(await this.bs1(res.order), cfg.shop, this.origin, this.did, 'mine'));
    return answer(ans2('Вы взяли заказ ' + p.id, 'Siz buyurtmani oldingiz: ' + p.id));
  }
  /* API доставщика: заказы, «Взял», выдача с оплатой, должники, касса. */
  /* Продажа на месте. Доставщик, который одновременно агент (или владелец площадки), продаёт товар покупателю лично: заказ создаётся сразу «Выдан»,
     а оплата, наличные в кассе доставщика, долг, склад и отчёты проходят теми же шагами, что и при обычной выдаче (changeStatus).
     Покупатель — запись из общей базы; пока он не заходил в приложение, заказ записывается на его «аккаунт-заготовку» и после входа переходит к нему. */
  /* --- отмена и стирание «Продажи на месте» --- */
  /* Кто и как: доставщик (cour) отменяет свою продажу за сегодня; продавец отменяет любую; «стереть совсем» только владелец площадки. */
  /* Корзина: что владелец убрал («В корзину» у продажи, записи кассы доставщика). Только смотреть и очищать, на деньги, склад и долги она не влияет.
     Каждая запись лежит отдельным ключом tr:<номер>; список для показа (без подробностей) — trx, новые в конце. Любое новое удаление подключается одной строкой:
     await this.trashAdd(upd, { k, by, ti, a, n, d }) кладёт запись в тот же put, что и само удаление, поэтому в корзине всегда ровно то, что действительно убрано. */
  async trashIdx() { const x = await this.st.get('trx'); return Array.isArray(x) ? x : []; }
  async trashAdd(upd, e) {
    const idx = upd.trx || await this.trashIdx();
    let id;
    do { id = 'x' + randId(7).toLowerCase(); } while (idx.some(r => r.id === id));
    const ti = cleanStr(e.ti || '', 60), a = Number(e.a) || 0, n = Number(e.n) || 0;
    upd['tr:' + id] = { id, k: e.k, t: new Date().toISOString(), by: e.by.id, bn: e.by.name || '', ti, a, n, d: e.d };
    upd.trx = idx.concat([{ id, k: e.k, t: Date.now(), ti, a, n }]);
    return id;
  }
  async trashApi(u, path, method, request) {
    if (!(await this.isOwnerUid(u.id))) return json({ error: 'forbidden' }, 403);
    if (path === '/api/admin/trash' && method === 'GET') return json({ items: (await this.trashIdx()).slice().reverse(), max: TRASH_MAX });
    const m = path.match(/^\/api\/admin\/trash\/(x[a-z0-9]{7})$/);
    if (m && method === 'GET') {
      const e = await this.st.get('tr:' + m[1]);
      return e && typeof e === 'object' ? json({ item: e }) : json({ error: 'not_found' }, 404);
    }
    if (path === '/api/admin/trash-purge' && method === 'POST') {
      const r = await this.readBody(request, 500);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const idx = await this.trashIdx();
      let gone;
      if (r.body.all === true) gone = idx.map(x => x.id);
      else {
        const id = String(r.body.id || '');
        if (!TRASH_ID.test(id)) return json({ error: 'bad_request' }, 400);
        if (!idx.some(x => x.id === id)) return json({ error: 'not_found' }, 404);
        gone = [id];
      }
      const set = new Set(gone);
      await this.st.put('trx', idx.filter(x => !set.has(x.id)));
      for (let i = 0; i < gone.length; i += 100) await this.st.delete(gone.slice(i, i + 100).map(x => 'tr:' + x));
      return json({ ok: true, items: (await this.trashIdx()).slice().reverse(), max: TRASH_MAX });
    }
    return json({ error: 'not_found' }, 404);
  }
  async voidSaleApi(u, cour, b) {
    const id = String(b.id || ''), mode = b.mode === 'erase' ? 'erase' : 'cancel';
    if (!validId(id)) return json({ error: 'bad_request' }, 400);
    const admin = await this.isAdmin(u.id), owner = admin && await this.isOwnerUid(u.id);
    let role;
    if (mode === 'erase') { if (!owner) return json({ error: 'forbidden' }, 403); role = 'owner'; }
    else role = cour ? 'courier' : owner ? 'owner' : 'admin';
    const res = await this.voidSale(id, mode, { id: u.id, name: whoName(u) }, role, cour, { why: cleanStr(b.why || '', WHY_MAX), ack: b.ack === true });
    if (res.err) {
      const st = { not_found: 404, forbidden: 403, not_yours: 403, bad_request: 400, not_field: 400 }[res.err] || 409;
      return json({ error: res.err, warn: res.warn, order: res.order ? adminOrder(await this.bs1(res.order)) : undefined }, st);
    }
    const c = res.cid ? await this.crGet(res.cid) : null;
    return json({ ok: true, erased: !!res.erased, same: !!res.same, order: res.order && !res.erased ? adminOrder(await this.bs1(res.order)) : undefined, cash: c ? Number(c.cash) || 0 : undefined });
  }
  /* Смена способа оплаты уже выданного заказа: магазин попросил оставить в долг, или оплату записали не так.
     Записи считаются так, будто при выдаче сразу выбрали новый способ: долг этого заказа в журнале расчётов отменяется (rv) и пишется новый,
     касса доставщика (если заказ выдал доставщик) получает строку pc на разницу наличных, несверенный безнал пересобирается, в «Итогах доставки» меняется способ.
     Отчёт, комиссия, склад и счётчики не меняются: сумма заказа та же. В заказе остаётся история: кто, когда, с какого способа на какой (o.pch).
     Если деньги уже ушли дальше (наличные сданы, долг оплачен, безнал сверен), без ack: true вернётся need_ack с цифрами. */
  /* Долг заказа уже погашен (целиком или частью) оплатами в «Долгах»: сколько и какие последние оплаты покупателя могли его закрыть.
     Смена оплаты эти оплаты не отменяет, поэтому продавцу показываем их рядом с формой и даём отменить ту, что записана по ошибке. */
  async paidOff(o) {
    if (!o || !o.uid || !(o.pay && o.pay.m === 'credit')) return null;
    const { lg } = await this.lgLoad(o.uid);
    const owe = lgOwe(lg, [o.id]);
    if (!owe.has(o.id)) return null;
    const rest = Math.max(0, (Number(o.total) || 0) - (Number(o.pay.paid) || 0)), sum = rest - owe.get(o.id);
    if (!(sum > 0)) return null;
    const gone = new Set(lg.rows.filter(r => r.k === 'rv').map(r => r.of));
    const rows = lg.rows.filter(r => r.k === 'pay' && r.ref !== o.id && !gone.has(r.n)).slice(-5).reverse().map(r => ({ n: r.n, a: r.a, m: r.m || 'cash', t: r.t, bn: r.bn || '' }));
    return { sum, rows };
  }
  /* Из формы «Изменить оплату»: отменить оплату в «Долгах», которая погасила долг этого заказа по ошибке. Так же, как «Отменить» в «Долгах»:
     долг возвращается, наличные уходят из кассы доставщика, покупатель получает сообщение. Доставщик — только если он ещё и продавец. */
  async payUndo(u, cour, b) {
    if (cour && !(await this.isAdmin(u.id))) return json({ error: 'seller_only' }, 403);
    const id = String(b.id || ''), n = Number(b.n);
    if (!validId(id) || !Number.isSafeInteger(n)) return json({ error: 'bad_request' }, 400);
    const o = await this.st.get('o:' + id);
    if (!o || o.status !== 'done') return json({ error: 'not_found' }, 404);
    const dp = await this.paidOff(o);
    if (!dp || !dp.rows.some(r => r.n === n)) return json({ error: 'not_found' }, 404);
    const r = await this.debtAct(o.uid, 'void', { n, reason: 'Оплата записана по ошибке / Toʻlov xato yozilgan (' + id + ')' }, u, null);
    if (r.status !== 200) return r;
    const o2 = await this.st.get('o:' + id), ow = await this.oweOf([o2]);
    return json({ ok: true, order: Object.assign(adminOrder(await this.bs1(o2)), ow.has(id) ? { owe: ow.get(id) } : {}), dp: await this.paidOff(o2) });
  }
  async payChangeApi(u, cour, b) {
    // доставщик, который ещё и продавец этой компании (продал сам), меняет оплату как продавец
    if (cour && await this.isAdmin(u.id)) cour = null;
    const res = await this.payChange(String(b.id || ''), b.pay, { id: u.id, name: whoName(u) }, { ack: b.ack === true, cour, probe: b.probe === true });
    if (res.probe) return json(Object.assign({ ok: true, probe: true, seller: !cour }, !cour ? { dp: await this.paidOff(res.order) } : {}));
    if (res.err) {
      const st = { not_found: 404, bad_request: 400, bad_pay: 400, not_yours: 403, no_credit: 403 }[res.err] || 409;
      return json(Object.assign({ error: res.err, warn: res.warn, order: res.order ? adminOrder(await this.bs1(res.order)) : undefined }, res.err === 'same' && !cour ? { dp: await this.paidOff(res.order) } : {}), st);
    }
    const c = res.cid ? await this.crGet(res.cid) : null, ow = await this.oweOf([res.order]);
    return json({ ok: true, order: Object.assign(adminOrder(await this.bs1(res.order)), ow.has(res.order.id) ? { owe: ow.get(res.order.id) } : {}), cash: c ? Number(c.cash) || 0 : undefined });
  }
  /* opts.cour — меняет доставщик: только свой выданный заказ, «в долг» — только если ему разрешены долги (как при выдаче). Если деньги заказа уже ушли дальше
     (наличные сданы, безнал сверен, долг частично оплачен), доставщику отказ seller_only: это решает продавец. О каждой смене доставщиком продавцы получают сообщение.
     opts.probe — только проверить до открытия формы: ничего не пишется; способ берётся «худший» (наличные/безнал → в долг, долг → наличные), чтобы доставщик сразу узнал, что менять будет продавец. */
  async payChange(id, p, by, opts) {
    opts = opts || {};
    const cour = opts.cour || null;
    await this.ensureClients();
    await this.ensureDlv();
    if (!validId(id)) return { err: 'bad_request' };
    const o = await this.st.get('o:' + id);
    if (!o || typeof o !== 'object') return { err: 'not_found' };
    if (o.status !== 'done') return { err: 'bad_state', order: o };
    const nowIso = new Date().toISOString(), today = dayOf(nowIso), total = Number(o.total) || 0, uid = o.uid;
    if (cour && o.cr !== cour.id) return { err: 'not_yours', order: o };
    const op = o.pay && PAY_X[o.pay.m] ? o.pay : { m: 'cash' };
    const probe = !!opts.probe;
    if (probe) p = op.m === 'credit' ? { m: 'cash' } : { m: 'credit', days: 1 };
    else if (cour && p && p.m === 'credit' && cour.credit === false) return { err: 'no_credit', order: o };
    const np = cleanPay(p, total, today);
    if (!np || !p || typeof p !== 'object') return { err: 'bad_pay', order: o };
    if (np.m !== 'credit' && np.m === op.m) return { err: 'same', order: o };
    // долг → долг с тем же сроком и той же частью, оплаченной сразу: менять нечего (оплату в «Долгах» это не отменяет)
    if (!probe && np.m === 'credit' && op.m === 'credit' && np.due === op.due && (Number(np.paid) || 0) === (Number(op.paid) || 0) && (np.paid ? np.pm : '') === (op.paid ? op.pm : '')) return { err: 'same', order: o };
    if (!probe && np.m === 'credit' && !(uid && total > 0)) return { err: 'no_buyer', order: o };
    const upd = { ['o:' + id]: o }, warn = {};

    // --- журнал расчётов: живые записи этого заказа (долг и часть, оплаченная сразу) отменяются, новый долг пишется следом
    const ord = uid ? await this.lgLoad(uid) : null;
    const gone = ord ? new Set(ord.lg.rows.filter(r => r.k === 'rv').map(r => r.of)) : new Set();
    const mine = ord ? ord.lg.rows.filter(r => r.ref === o.id && (r.k === 'ch' || r.k === 'pay')) : [];
    const live = mine.filter(r => !gone.has(r.n));
    if (op.m === 'credit' && uid && total > 0 && !live.some(r => r.k === 'ch')) return { err: 'archived', order: o };   // запись о долге свёрнута в архив журнала
    const payRow = mine.filter(r => r.k === 'pay').pop(), paidVoided = op.m === 'credit' && !!(payRow && gone.has(payRow.n));
    const why = 'Смена оплаты / Toʻlov oʻzgardi: ' + PAY_X[op.m][0] + ' → ' + PAY_X[np.m][0];
    let chN = 0, payN = 0, bal0 = 0, bal1 = 0;
    if (ord && (live.length || np.m === 'credit')) {
      const lg = ord.lg;
      bal0 = lgState(lg.rows, lg.base, lg.rows).bal;
      let seq = Number(lg.seq) || 0;
      const add = a => { seq += 1; lg.rows.push(Object.assign({ n: seq, t: nowIso }, a)); return seq; };
      live.forEach(r => add({ k: 'rv', of: r.n, d: -r.d, a: r.a, by: by.id, bn: by.name, why }));
      lg.seq = seq;
      bal1 = lgState(lg.rows, lg.base, lg.rows).bal;
      // переплата: покупатель уже гасил этот долг, а теперь заказ оплачен иначе
      if (np.m !== 'credit' && bal1 < 0 && bal1 < bal0) warn.bal = { before: bal0, after: bal1 };
      ord.np = np;
    }

    // --- касса доставщика: заказ выдал доставщик (продажа на месте или доставка, закреплённая за ним)
    const c = o.cr && (o.fs || o.mode === 'delivery' && !o.far && !o.ship && o.dk !== 's') ? await this.crGet(o.cr) : null;
    const cashOf = (q, skipPaid) => q.m === 'cash' ? total : q.m === 'credit' && q.pm === 'cash' && !skipPaid ? Number(q.paid) || 0 : 0;
    const nvOf = (q, skipPaid) => q.m === 'card' || q.m === 'bank' ? total : q.m === 'credit' && q.paid && q.pm !== 'cash' && !skipPaid ? Number(q.paid) || 0 : 0;
    const cash0 = c ? cashOf(op, paidVoided) : 0, cash1 = c ? cashOf(np) : 0, dCash = cash1 - cash0;
    const nv0 = c ? nvOf(op, paidVoided) : 0, nv1 = c ? nvOf(np) : 0;
    const nvE = c ? (c.nv || []).find(x => x.o === o.id) : null;
    const have = c ? Number(c.cash) || 0 : 0;
    if (c && dCash < 0 && have + dCash < 0) warn.cash = { have, a: -dCash, after: have + dCash };
    if (c && nv0 > 0 && !nvE) warn.bank = { a: nv0 };
    if (c && nv1 > 0 && !nvE && (c.nv || []).length >= NV_MAX) return { err: 'nv_full', order: o };
    // деньги ушли дальше (сданы, сверены, долг частично оплачен): доставщик сам не меняет, это решает продавец
    if (cour && Object.keys(warn).length) return { err: 'seller_only', warn, order: o };
    if (probe) return { probe: true, order: o };
    if (Object.keys(warn).length && !opts.ack) return { err: 'need_ack', warn, order: o };

    // --- новый долг: одной записью с отменами, в одном put; магазин подтверждает его в Telegram
    if (ord && ord.np) {
      const lg = ord.lg;
      if (np.m === 'credit') {
        const mk = r => Object.assign(r, { by: by.id, bn: by.name, cf: 'wait' }, c ? { cid: c.id } : {});
        lg.seq += 1; chN = lg.seq;
        lg.rows.push(mk({ n: chN, t: nowIso, k: 'ch', d: total, a: total, ref: o.id, due: np.due }));
        if (np.paid) {
          lg.seq += 1; payN = lg.seq;
          const pr = mk({ n: payN, t: nowIso, k: 'pay', d: -np.paid, a: np.paid, m: np.pm, ref: o.id, g: chN });
          if (c && np.pm !== 'cash') pr.vr = 'wait';
          lg.rows.push(pr);
          lg.rows.find(r => r.n === chN).g = chN;
        }
      }
      const snap = {};
      if (o.name) snap.name = o.name;
      if (o.org) snap.org = o.org;
      if (o.phone) snap.phone = o.phone;
      if (o.mode === 'delivery' && o.address) snap.addr = o.address;
      if (o.lang) snap.lang = o.lang;
      Object.assign(upd, (await this.lgSave(uid, lg, ord.lh, snap, nowIso)).put);
    }

    // --- касса доставщика и список сверки безнала
    if (c) {
      const adds = [], nm = o.name || '';
      if (dCash) adds.push({ k: 'pc', d: dCash, a: Math.abs(dCash), o: o.id, nm, m: np.m, f: op.m });
      if (nvE) { c.nv = c.nv.filter(x => x.o !== o.id); adds.push({ k: 'nx', d: 0, a: Number(nvE.a) || nv0, m: nvE.m, o: o.id, nm }); }
      if (nv1 > 0) {
        const m = np.m === 'credit' ? np.pm : np.m;
        this.nvAdd(c, Object.assign({ k: 'o', a: nv1, m, o: o.id, nm }, payN ? { uid, n: payN } : {}));
        adds.push({ k: 'nv', d: 0, a: nv1, m, o: o.id, nm });
      }
      if (adds.length) Object.assign(upd, await this.crAdd(c, adds));
    }

    // --- «Итоги доставки»: способ оплаты в записи дня
    if (dlOk(o)) {
      const key = 'dl:' + dayOf(o.statusAt), cur = await this.st.get(key);
      if (Array.isArray(cur) && cur.some(x => x.id === o.id)) upd[key] = cur.map(x => x.id === o.id ? Object.assign({}, x, { pm: dlPm({ pay: np }) }) : x);
    }

    // --- сам заказ: новый способ и история смен
    o.pay = np;
    if (o.ship) o.ship.m = np.m;
    o.pch = (o.pch || []).concat([{ t: nowIso, by: by.id, bn: by.name, f: op.m, to: np.m }]).slice(-10);
    await this.st.put(upd);

    // --- сообщения: после записи; ошибки Telegram откат не трогают
    // карточки заказа в Telegram у продавцов и доставщика показывают оплату: перерисовываем их
    try { await this.afterChange(o, null); } catch (e) { console.error('pay change cards failed', e && e.message || e); }
    if (chN) await this.askConfirm(uid, chN);
    else if (op.m === 'credit' && uid && !o.vu && this.env.BOT_TOKEN) {
      try {
        setLang(o.lang === 'uz' ? 'uz' : 'ru');
        await this.tg('sendMessage', { chat_id: uid, text: L('ℹ️ Оплата заказа ' + o.id + ' (' + money(total) + ') изменена: ' + PAY_X[np.m][0] + '. Долг по этому заказу убран.',
          'ℹ️ ' + o.id + ' buyurtmasi (' + money(total) + ') toʻlovi oʻzgardi: ' + PAY_X[np.m][1] + '. Bu buyurtma boʻyicha qarz olib tashlandi.'), reply_markup: openBtn(this.origin, o.lang === 'uz' ? 'Mening qarzim' : 'Мой долг', this.origin + '/?v=debt') });
      } catch (e) { console.error('pay change notify failed', e && e.message || e); }
    }
    if (cour) await this.notifyAdmins(biL(() => L('ℹ️ Доставщик ' + (o.crn || by.name) + ' изменил оплату заказа ' + o.id + ' (' + (o.name || '') + ', ' + money(total) + '): ' + PAY_X[op.m][0] + ' → ' + PAY_X[np.m][0] + '.',
      'ℹ️ Yetkazuvchi ' + (o.crn || by.name) + ' ' + o.id + ' buyurtmasi toʻlovini oʻzgartirdi (' + (o.name || '') + ', ' + money(total) + '): ' + PAY_X[op.m][1] + ' → ' + PAY_X[np.m][1] + '.')), btn2('Buyurtmalar', 'Заказы'));
    else if (c && c.uid && c.uid !== by.id && (dCash || nvE || nv1) && this.env.BOT_TOKEN) {
      try {
        await this.tg('sendMessage', { chat_id: c.uid, text: biL(() => L('ℹ️ Продавец изменил оплату заказа ' + o.id + ' (' + (o.name || '') + ', ' + money(total) + '): ' + PAY_X[op.m][0] + ' → ' + PAY_X[np.m][0] + '.\nНаличные на руках: ' + money(Number(c.cash) || 0) + '.',
          'ℹ️ Sotuvchi ' + o.id + ' buyurtmasi toʻlovini oʻzgartirdi (' + (o.name || '') + ', ' + money(total) + '): ' + PAY_X[op.m][1] + ' → ' + PAY_X[np.m][1] + '.\nQoʻlingizdagi naqd: ' + money(Number(c.cash) || 0) + '.')),
          reply_markup: openBtn(this.origin, btn2('Mening kassam', 'Моя касса'), courierUrl(this.origin, this.did)) });
      } catch (e) { console.error('pay change courier notify failed', e && e.message || e); }
    }
    return { order: o, cid: c ? c.id : '' };
  }
  /* mode: cancel (заказ остаётся серым «Отменён», откат пишется сегодняшним числом) или erase (заказ и все его следы исчезают).
     Откатываются: долг покупателя, касса доставщика, остаток на складе, комиссия, отчёт, счётчики. Если деньги уже ушли дальше (сдача, оплата долга, сверка безнала),
     без ack: true вернётся need_ack с цифрами. Все записи кладутся одним put, сообщения уходят после. */
  async voidSale(id, mode, by, role, cour, opts) {
    opts = opts || {};
    await this.ensureClients();
    await this.ensureReports();
    await this.ensureDlv();
    let o = await this.st.get('o:' + id);
    if (!o || typeof o !== 'object') return { err: 'not_found' };
    const erase = mode === 'erase', plain = !o.fs;   // plain: обычный заказ компании, у него только «В корзину» (владелец)
    if (plain && !erase) return { err: 'not_field', order: o };
    if (erase && role !== 'owner') return { err: 'forbidden' };
    if (plain && eraseLocked(o)) return { err: 'special', order: o };
    const nowIso = new Date().toISOString(), today = dayOf(nowIso);
    if (role === 'courier' && (!cour || o.cr !== cour.id)) return { err: 'not_yours', order: o };
    const work = plain && !!NEXT[o.status], st0 = o.status;
    const done = o.status === 'done', voided = o.status === 'cancelled' && !!o.vd;
    if (!erase && voided) return { order: o, same: true, cid: o.cr };
    if (!done && !voided && !work && !(plain && o.status === 'cancelled')) return { err: 'bad_state', order: o };
    if (role === 'courier' && dayOf(o.statusAt) !== today) return { err: 'not_today', order: o };
    if (erase && (await this.trashIdx()).length >= TRASH_MAX) return { err: 'trash_full', order: o };
    // заказ в работе (новый, принят, готов): сначала обычная отмена, покупатель получает сообщение «Заказ отменён», товар возвращается в продажу; потом то же, что у отменённого
    if (work) {
      const cr = await this.changeStatus(id, 'cancelled', undefined, null, by);
      if (cr.err) return { err: cr.err, order: cr.order || o };
      o = cr.order;
      try { if (cr.changed) await this.afterChange(o, 'admin'); } catch (e) { console.error('erase cancel notify failed', e && e.message || e); }
    }

    const total = Number(o.total) || 0, pay = o.pay || {}, uid = o.uid;
    const upd = {}, del = [];
    const whyTxt = erase ? '' : cleanStr(opts.why || '', WHY_MAX);
    const c = o.cr ? await this.crGet(o.cr) : null;

    // --- журнал расчётов покупателя: записи этого заказа (выдача в долг и оплаченная сразу часть) и их отмены
    const ord = uid ? await this.lgLoad(uid) : null;
    const mine = ord ? ord.lg.rows.filter(r => r.ref === o.id && (r.k === 'ch' || r.k === 'pay')) : [];
    const gone = ord ? new Set(ord.lg.rows.filter(r => r.k === 'rv').map(r => r.of)) : new Set();
    const mineNs = new Set(mine.map(r => r.n));
    if (done && pay.m === 'credit' && uid && total > 0 && !mine.some(r => r.k === 'ch')) return { err: 'archived', order: o };   // запись о долге уже свёрнута в архив журнала
    // часть, оплаченная сразу: последняя запись об оплате этого заказа (после смены оплаты старые уже отменены);
    // если её отменили в «Долгах», заказ хранит её в vp
    const payRow = mine.filter(r => r.k === 'pay').pop(), paidVoided = pay.m === 'credit' && (!!pay.vp || !!(payRow && gone.has(payRow.n)));
    const pp = pay.m === 'credit' ? (pay.paid ? pay : pay.vp || {}) : {};
    const paid = Number(pp.paid) || 0, ppm = pp.pm;
    // отмена этой части в кассе доставщика: новые записи помечены заказом, у старых заказа нет
    const ccRv = r => r.k === 'rv' && r.o === o.id;
    const rvOf = new Map(ord ? ord.lg.rows.filter(r => r.k === 'rv').map(r => [r.of, r]) : []);
    // наличные этого заказа, принятые доставщиком и отменённые в «Долгах» (не сменой оплаты): старые записи кассы без номера заказа
    const dbVoid = mine.filter(r => r.k === 'pay' && r.m === 'cash' && r.cid && rvOf.has(r.n) && !/^Смена оплаты/.test(String(rvOf.get(r.n).why || ''))).map(r => Number(r.a) || 0);
    // сколько этот заказ дал в кассу доставщика (наличными) и в список сверки (карта, перечисление); отменённая оплата части уже убрана своей отменой
    let cashIn = done ? (pay.m === 'cash' ? total : pay.m === 'credit' && ppm === 'cash' && !paidVoided ? paid : 0) : 0;
    let nvIn = done ? (pay.m === 'card' || pay.m === 'bank' ? total : pay.m === 'credit' && paid && ppm !== 'cash' && !paidVoided ? paid : 0) : 0;
    const nvE = c ? (c.nv || []).find(x => x.o === o.id) : null;
    // стирание, если касса из-за него уйдёт в минус: сдача, в которую ушли эти деньги, стирается вместе с продажей (отмена сдачу не трогает)
    const ccl = c ? ((await this.st.get('cc:' + c.id)) || { rows: [], seq: 0 }) : null;
    // обычный заказ: деньги попали в кассу доставщика, только если его закрыл доставщик; сколько именно, видно по записям кассы этого заказа
    // (продажа на месте всегда идёт через доставщика, там сумма считается по способу оплаты)
    if (plain && done) {
      const mineRows = ccl ? ccl.rows.filter(r => r.o === o.id) : [];
      // pc — смена способа оплаты после выдачи (разница наличных со знаком), nx — снятая запись безнала
      // rv с номером заказа — отменённая в «Долгах» часть, оплаченная сразу; у старых записей номера нет, их сумма вычитается по заказу
      cashIn = Math.max(0, mineRows.filter(r => r.k === 'in').reduce((t, r) => t + (Number(r.a) || 0), 0) + mineRows.filter(r => r.k === 'pc' || ccRv(r)).reduce((t, r) => t + (Number(r.d) || 0), 0) - (mineRows.some(ccRv) ? 0 : dbVoid.reduce((t, a) => t + a, 0)));
      nvIn = Math.max(0, mineRows.filter(r => r.k === 'nv').reduce((t, r) => t + (Number(r.a) || 0), 0) - mineRows.filter(r => r.k === 'nx').reduce((t, r) => t + (Number(r.a) || 0), 0));
      // записи кассы хранятся не бесконечно: если этот заказ старше самой ранней сохранённой записи, сказать, ушли ли его деньги в кассу доставщика, уже нельзя
      if (c && !mineRows.length && ccl.rows.length >= CC_KEEP && String(ccl.rows[0].t) > String(o.statusAt) && (pay.m === 'cash' || pay.m === 'card' || pay.m === 'bank' || paid > 0)) return { err: 'old_cash', order: o };
    }
    const have = c ? Number(c.cash) || 0 : 0;
    let hp = null;
    if (erase && c) {
      const tagged = ccl.rows.some(ccRv);
      const inAmt = Math.max(0, ccl.rows.filter(r => (r.k === 'in' || r.k === 'pc' || ccRv(r)) && r.o === o.id).reduce((t, r) => t + (r.k === 'in' ? Number(r.a) || 0 : Number(r.d) || 0), 0) - (tagged ? 0 : dbVoid.reduce((t, a) => t + a, 0)));
      const need = done ? (have - cashIn < 0 ? cashIn : 0) : (have < 0 ? Math.min(inAmt, -have) : 0);
      if (need > 0) hp = handPlan(ccl.rows, o.id, need);
    }
    const hTot = hp ? hp.total : 0;

    // --- предупреждения: деньги ушли дальше, и откат уводит кассу или баланс покупателя в минус
    const warn = {};
    let rowsAfter = null;
    if (ord) {
      rowsAfter = ord.lg.rows.filter(r => !mineNs.has(r.n) && !(r.k === 'rv' || r.k === 'rs') || (r.k === 'rv' || r.k === 'rs') && !mineNs.has(r.of));
      if (done) {
        const before = lgState(ord.lg.rows, ord.lg.base, ord.lg.rows).bal, after = lgState(rowsAfter, ord.lg.base, rowsAfter).bal;
        if (after < 0 && after < before) warn.bal = { before, after };
      }
    }
    if (done && c && cashIn > 0 && have - cashIn + hTot < 0) warn.cash = { have, a: cashIn, after: have - cashIn + hTot };
    if (hTot > 0) warn.hand = { a: hTot };
    if (done && c && nvIn > 0 && !nvE) warn.bank = { a: nvIn };
    if (Object.keys(warn).length && !opts.ack) return { err: 'need_ack', warn, order: o };

    // --- итоги площадки: выданное и отчёт, комиссия
    const pct = await this.getPct(), catOf = await this.catOf();
    const idxAdd = async day => {
      const idx = upd.rpx || (await this.st.get('rpx')) || [];
      if (idx.includes(day)) return;
      idx.push(day); idx.sort();
      const drop = idx.splice(0, Math.max(0, idx.length - RP_KEEP));
      if (drop.length) await this.st.delete(drop.map(d => 'rp:' + d));
      upd.rpx = idx;
    };
    const base = Math.max(0, total - (Number(o.fee) || 0));
    let cmv = null;   // комиссия этого заказа
    if (done) {
      cmv = Number.isFinite(o.cmx) ? o.cmx : Math.round(base * (Number(pct) || 0) / 100);
      const stats = (await this.st.get('stats')) || { doneSum: 0, doneCount: 0 };
      stats.doneSum = Math.max(0, stats.doneSum - total); stats.doneCount = Math.max(0, stats.doneCount - 1);
      upd.stats = stats;
      const tot0 = await this.commAccrued();
      upd.ctot = tot0 - cmv;
      if (erase) {
        const day = dayOf(o.statusAt), rp = await this.st.get('rp:' + day);
        if (rp) { rpAdd(rp, o, pct, catOf, -1, cmv); rpPrune(rp); upd['rp:' + day] = rp; }
      } else {
        const rp = (await this.st.get('rp:' + today)) || newRp();
        rpAdd(rp, o, pct, catOf, -1, cmv);
        upd['rp:' + today] = rp;
        await idxAdd(today);
      }
    } else if (erase && o.vd) {
      // уже отменённая продажа: стираем и саму продажу в её дне, и откат в его дне (итог комиссии и выданного не меняется)
      const cm = Number(o.vd.cm) || 0;
      const d1 = dayOf(o.vd.da || o.createdAt), d2 = String(o.vd.day || '');
      const rp1 = await this.st.get('rp:' + d1);
      if (rp1) { rpAdd(rp1, o, pct, catOf, -1, cm); rpPrune(rp1); upd['rp:' + d1] = rp1; }
      const rp2 = d2 ? (d2 === d1 && rp1 ? rp1 : await this.st.get('rp:' + d2)) : null;
      if (rp2) { rpAdd(rp2, o, pct, catOf, 1, cm); rpPrune(rp2); upd['rp:' + d2] = rp2; }
    }

    // --- счётчики покупателя
    if (done && uid) {
      const cl = await this.getClient(uid);
      if (cl) { cl.ds = Math.max(0, cl.ds - 1); cl.sum = Math.max(0, cl.sum - total); cl.n = Math.max(0, cl.n - 1); upd['c:' + uid] = cl; }
    }
    // --- тара и инвентарь: остаток магазина возвращается к тому, что был до этой выдачи
    if (done && uid && o.trd) Object.assign(upd, (await this.trApply(uid, o, by, -1)).put);

    // --- склад: проданное возвращается; при стирании записи журнала этого заказа убираются
    {
      const stk = await this.getStk(), rows = [], jr = (await this.st.get('jr')) || [];
      let touched = false;
      // обычный заказ: возвращается ровно то, что при выдаче списали (запись журнала склада этого заказа); товары без учёта и так ничего не списали
      const outs = plain && done ? jr.filter(r => r.ref === o.id && r.kind === 'out') : [];
      if (outs.length) for (const r of outs) {
        const s = stk[r.id], back = -(Number(r.d) || 0);
        if (!s || !(back > 0)) continue;
        s.q = r2(s.q + back); touched = true;
      }
      else if (done) for (const it of o.items || []) {
        const s = stk[it.id], qty = Number(it.qty) || 0;
        if (!s || !(qty > 0)) continue;
        s.q = r2(s.q + qty); touched = true;
        if (!erase) rows.push({ t: nowIso, id: it.id, name: ruTitle(it), kind: 'ret', d: qty, q: s.q, ref: o.id });
      }
      if (touched) upd.stk = stk;
      if (erase) { const jr2 = jr.filter(r => r.ref !== o.id); if (jr2.length !== jr.length) upd.jr = jr2; }
      else if (rows.length) upd.jr = await this.jrWith(rows);
    }

    // --- журнал расчётов с покупателем
    if (ord && mine.length) {
      if (erase) {
        ord.lg.rows = ord.lg.rows.filter(r => !mineNs.has(r.n) && !((r.k === 'rv' || r.k === 'rs') && mineNs.has(r.of)));
        Object.assign(upd, (await this.lgSave(uid, ord.lg, ord.lh)).put);
      } else {
        const adds = mine.filter(r => !gone.has(r.n)).map(r => ({ k: 'rv', of: r.n, d: -r.d, a: r.a, by: by.id, bn: by.name, why: whyTxt }));
        if (adds.length) Object.assign(upd, (await this.lgAdd(uid, adds)).put);
      }
    }

    // --- касса доставщика и список сверки безнала
    if (c) {
      if (erase) {
        const lg = ccl;
        let rows = lg.rows.filter(r => r.o !== o.id);
        if (!lg.rows.some(ccRv)) dbVoid.forEach(a => { const i = rows.findIndex(r => r.k === 'rv' && r.du === uid && r.a === a && !r.o); if (i >= 0) rows.splice(i, 1); });
        if (hp) rows = handApply(rows, hp);
        lg.rows = rows;
        c.cash = have - cashIn + hTot;
        c.nv = (c.nv || []).filter(x => x.o !== o.id);
        Object.assign(upd, crSave(c, lg));
      } else if (done) {
        const adds = [];
        if (cashIn > 0) adds.push({ k: 'vs', d: -cashIn, a: cashIn, o: o.id, nm: o.name || '' });
        if (nvE) { c.nv = c.nv.filter(x => x.o !== o.id); adds.push({ k: 'nx', d: 0, a: Number(nvE.a) || nvIn, m: nvE.m, o: o.id, nm: o.name || '' }); }
        if (adds.length) Object.assign(upd, await this.crAdd(c, adds));
      }
    }

    // --- журнал «Итогов» доставки: отменённая продажа остаётся с пометкой, стёртая убирается (день — тот, в котором продажа была записана)
    await this.dlMark(upd, voided ? dayOf(o.vd.da || o.createdAt) : dayOf(o.statusAt), o.id, erase ? 'del' : 'void');

    // --- сам заказ
    const extra = (o.msgs || []).concat(o.cm || []);
    if (erase) {
      // копия продажи в корзину: в том же put, что и стирание
      const snap = { id: o.id, name: o.name || '', phone: o.phone || '', address: o.address || '', createdAt: o.createdAt || '', statusAt: o.statusAt || '', status: o.status, total, pay: o.pay || {},
        crn: o.crn || '', crp: o.crp || '', disc: o.disc, sub: o.sub, dpct: o.dpct, vd: o.vd || null, hand: hTot,
        ...(plain ? { was: st0, mode: o.mode || '', pickupAt: o.pickupAt || '', comment: cleanStr(o.comment || '', 300), org: o.org || '', far: !!o.far } : {}),
        items: (o.items || []).slice(0, 100).map(it => ({ id: it.id, name: it.name, uz: it.uz, amount: it.amount, unit: it.unit, price: it.price, bp: it.bp, qty: it.qty })) };
      await this.trashAdd(upd, { k: plain ? 'order' : 'sale', by, ti: o.id + (o.name ? ' · ' + o.name : ''), a: total, n: (o.items || []).length, d: snap });
      del.push('o:' + o.id);
      if (o.dph) del.push('dp:' + o.id);   // снимок при доставке уходит вместе с заказом
      if (uid) upd['m:' + uid] = ((await this.st.get('m:' + uid)) || []).filter(x => x !== o.id);
      upd.hist = ((await this.st.get('hist')) || []).filter(x => x !== o.id);
      upd.act = ((await this.st.get('act')) || []).filter(x => x !== o.id);
    } else {
      o.vd = { at: nowIso, by: by.id, bn: by.name, role, why: whyTxt, day: today, da: o.statusAt, cm: cmv };
      o.status = 'cancelled'; o.statusAt = nowIso;
      upd['o:' + o.id] = o;
    }
    await this.st.put(upd);
    if (del.length) await this.st.delete(del);
    if (upd.stk) await this.waitCheck();   // товар вернулся на склад

    // --- сообщения: после записи, ошибки Telegram откат не трогают
    try {
      if (erase) {
        for (const m of extra.slice(0, 20)) { try { await this.tg('deleteMessage', { chat_id: m.chat_id, message_id: m.message_id }); } catch (e) { /* сообщение уже могло исчезнуть */ } }
      } else {
        await this.afterChange(o, null);
        await this.voidTell(o, by, role, c);
      }
    } catch (e) { console.error('sale void notify failed', e && e.message || e); }
    return { order: erase ? null : o, erased: erase, cid: o.cr };
  }
  /* Сообщения об отмене продажи: покупателю; продавцам, если отменил доставщик; доставщику, если отменил продавец или владелец. */
  async voidTell(o, by, role, c) {
    if (!this.env.BOT_TOKEN) return;
    const total = Number(o.total) || 0, why = o.vd && o.vd.why || '';
    if (o.uid && !o.vu) {   // покупателю-заготовке (ещё без Telegram) писать некуда
      try {
        setLang(o.lang === 'uz' ? 'uz' : 'ru');
        const credit = o.pay && o.pay.m === 'credit';
        await this.tg('sendMessage', { chat_id: o.uid, text: L('❌ Продажа ' + o.id + ' (' + money(total) + ') отменена.' + (why ? '\nПричина: ' + why : '') + (credit ? '\nДолг по этой продаже убран.' : ''),
          '❌ ' + o.id + ' sotuvi (' + money(total) + ') bekor qilindi.' + (why ? '\nSabab: ' + why : '') + (credit ? '\nBu sotuv boʻyicha qarz olib tashlandi.' : '')), reply_markup: openBtn(this.origin, o.lang === 'uz' ? 'Buyurtmalarim' : 'Мои заказы', this.origin + '/?v=mine') });
      } catch (e) { console.error('void buyer notify failed', e && e.message || e); }
    }
    if (role === 'courier') {
      await this.notifyAdmins(biL(() => L('❌ Доставщик ' + (o.crn || by.name) + ' отменил продажу ' + o.id + ' (' + (o.name || '') + ', ' + money(total) + ').' + (why ? '\nПричина: ' + why : ''),
        '❌ Yetkazuvchi ' + (o.crn || by.name) + ' ' + o.id + ' sotuvini bekor qildi (' + (o.name || '') + ', ' + money(total) + ').' + (why ? '\nSabab: ' + why : ''))), btn2('Buyurtmalar', 'Заказы'));
    } else if (c && c.uid && c.uid !== by.id) {
      try {
        await this.tg('sendMessage', { chat_id: c.uid, text: biL(() => L('❌ Продавец отменил вашу продажу ' + o.id + ' (' + (o.name || '') + ', ' + money(total) + ').' + (why ? '\nПричина: ' + why : '') + '\nНаличные на руках: ' + money(Number(c.cash) || 0) + '.',
          '❌ Sotuvchi ' + o.id + ' sotuvingizni bekor qildi (' + (o.name || '') + ', ' + money(total) + ').' + (why ? '\nSabab: ' + why : '') + '\nQoʻlingizdagi naqd: ' + money(Number(c.cash) || 0) + '.')),
        reply_markup: openBtn(this.origin, btn2('Mening kassam', 'Моя касса'), courierUrl(this.origin, this.did)) });
      } catch (e) { console.error('void courier notify failed', e && e.message || e); }
    }
  }
  async courierSale(u, cour, body) {
    if (await this.isOff()) return json({ error: 'shop_off' }, 403);
    if (!this.env.HUB) return json({ error: 'no_hub' }, 403);
    const pay = body.pay;
    if (!validBid(body.bid) || !Array.isArray(body.cart) || !pay || typeof pay !== 'object') return json({ error: pay ? 'bad_request' : 'bad_pay' }, 400);
    // продажа по записи из «Новых заказов»: запись должна быть у этого доставщика и на этого же покупателя; убирается она вместе с созданием заказа
    const pre = body.pre === undefined ? '' : body.pre;
    if (pre !== '' && (typeof pre !== 'string' || !CALL_ID.test(pre))) return json({ error: 'bad_request' }, 400);
    if (pre) {
      const r0 = (await this.callList(cour.id)).find(x => x.id === pre);
      if (!r0 || r0.bid !== body.bid) return json({ error: 'pre_gone' }, 409);
    }
    if (pay.m === 'credit' && cour.credit === false) return json({ error: 'no_credit' }, 403);
    // деньги на руках и несверенные оплаты: те же правила, что при «Взял»
    if (cour.lim > 0 && (Number(cour.cash) || 0) >= cour.lim) return json({ error: 'cash_limit', cash: Number(cour.cash) || 0, lim: cour.lim }, 409);
    if ((cour.nv || []).length >= NV_MAX) return json({ error: 'nv_full' }, 409);
    const late = crLate(cour, Date.now());
    if (late > 0) return json({ error: 'cash_late', cash: Number(cour.cash) || 0, late }, 409);
    // площадка проверяет, что доставщик ещё и агент (или владелец) и что покупатель из его зоны, и называет номер аккаунта покупателя
    let hb = null;
    try { hb = await hubCall(this.env, '/__/sale-buyer', { uid: u.id, did: this.did, bid: body.bid }); } catch (e) { console.error('sale buyer failed', e && e.message || e); }
    if (!hb || !hb.ok || !hb.buyer) return json({ error: hb && hb.error === 'forbidden' ? 'not_agent' : hb && hb.error === 'not_found' ? 'no_buyer' : 'hub_down' }, hb && hb.error === 'forbidden' ? 403 : hb && hb.error === 'not_found' ? 404 : 502);
    const buyer = hb.buyer, suid = Number(buyer.uid);
    if (!Number.isSafeInteger(suid) || suid <= 0) return json({ error: 'hub_down' }, 502);
    await this.ensureClients();
    await this.ensureReports();
    const cl0 = await this.getClient(suid);
    if (cl0 && cl0.blocked) return json({ error: 'blocked' }, 403);
    const cfg = await this.getCfg(), prod = await this.getProd(), stk = await this.getStk();
    const v = validateOrder({ cart: body.cart, form: { name: buyer.name, phone: buyer.phone, address: buyer.addr } }, cfg, prod, stk, { dm: crDm(cour) });
    if (v.err) {
      const fresh = v.err === 'unavailable' || v.err === 'stock' || v.err === 'pack' || v.err === 'min_qty';
      return json({ error: v.err, short: v.short, id: v.id, step: v.step, minq: v.minq, minp: v.minp, cfg: fresh ? cfg : undefined, prod: fresh ? publicProd(prod, stk) : undefined }, fresh ? 409 : v.err === 'no_discount' ? 403 : 400);
    }
    if (body.expectTotal !== undefined && Number(body.expectTotal) !== v.total) return json({ error: 'price_changed', cfg, prod: publicProd(prod, stk) }, 409);
    const nowIso = new Date().toISOString();
    if (!cleanPay(pay, v.total, dayOf(nowIso))) return json({ error: 'bad_pay' }, 400);
    const act = (await this.st.get('act')) || [];
    if (act.length >= MAX_ACTIVE) return json({ error: 'busy' }, 503);
    let id;
    do { id = 'Z-' + randId(5); } while (await this.st.get('o:' + id));
    const order = {
      id, createdAt: nowIso, status: 'ready', statusAt: nowIso, lang: body.lang === 'uz' ? 'uz' : 'ru',
      name: v.name, phone: v.phone, mode: 'delivery', address: v.address, pickupAt: v.pickupAt, comment: '',
      items: v.items, total: v.total, uid: suid, tg: { username: '', name: '' }, msgs: [],
      fs: 1, cr: cour.id, crn: cour.name, crAt: nowIso
    };
    if (cour.phone) order.crp = cour.phone;
    if (isVu(suid)) order.vu = 1;
    if (cl0 && cl0.org) order.org = cl0.org;
    const bi0 = (await this.baseInfo([suid]))[suid] || {}, bn0 = bi0.chk ? bi0.name : '';
    if (bn0) order.org = cleanStr(bn0, 80);   // название магазина как в «Покупателях»
    if (v.disc > 0) { order.sub = v.sub; order.disc = v.disc; order.dpct = v.dpct; }
    if (v.md > 0) order.md = v.md;     // сколько сум скинул доставщик (кто — в crn); цены в строках уже со скидкой, обычная цена в bp
    const ids = (await this.st.get('m:' + suid)) || [];
    ids.unshift(id); act.unshift(id);
    const upd = { ['o:' + id]: order, ['m:' + suid]: ids.slice(0, 40), act };
    if (pre) {
      // запись могли продать или удалить, пока шла проверка: читаем заново и убираем в том же put, что и создание заказа (двойной продажи не будет)
      const l1 = await this.callList(cour.id);
      if (!l1.some(x => x.id === pre)) return json({ error: 'pre_gone' }, 409);
      upd['ca:' + cour.id] = l1.filter(x => x.id !== pre);
    }
    v.items.forEach(it => {
      const s = stk[it.id];
      if (!s) return;
      s.r = r2(s.r + it.qty);
      (order.rs = order.rs || {})[it.id] = it.qty;
    });
    if (order.rs) upd.stk = stk;
    let cl = cl0;
    if (!cl) {
      const idx = await this.clientsIdx();
      if (idx.length < MAX_CLIENTS) { cl = newClient(suid, nowIso); upd.cx = idx.concat([suid]); }
    }
    if (cl) {
      if (!cl.name) cl.name = order.name;
      if (!cl.phone) cl.phone = order.phone;
      if (bn0) cl.org = order.org;
      if (order.address && cl.addrs.length < MAX_ADDRS && !cl.addrs.some(a => sameAddr(a, order.address))) cl.addrs.push(order.address);
      cl.n += 1;
      cl.last = nowIso;
      if (!cl.lang) cl.lang = order.lang;
      upd['c:' + suid] = cl;
    }
    await this.st.put(upd);
    const res = await this.changeStatus(id, 'done', pay, cour, { id: u.id, name: whoName(u) });
    if (res.err) {
      // заказ создан и закреплён за доставщиком, но закрыть его не вышло: он остаётся в «Мои заказы», выдать можно обычной кнопкой
      console.error('field sale close failed', res.err);
      return json({ error: 'close_failed', order: this.cview(await this.bs1(res.order || order), cour) }, 500);
    }
    if (res.changed) { await this.afterChange(res.order, 'admin'); if (res.ask) await this.askConfirm(res.ask.uid, res.ask.n); }
    try { await hubCall(this.env, '/__/bought', { bid: buyer.id, did: this.did }); } catch (e) { console.error('sale bought failed', e && e.message || e); }
    const c = await this.crGet(cour.id);
    return json({ order: this.cview(await this.bs1(res.order), cour), cash: c ? Number(c.cash) || 0 : 0, buyer: { id: buyer.id, name: buyer.name, app: !!buyer.app } });
  }
  /* ---------- «Новые заказы»: записи доставщика о заказах по звонку ----------
     Запись ничего не откладывает: ни склад, ни касса, ни долги, ни отчёты её не видят, пока по ней не оформлена продажа.
     Список одного доставщика лежит в одном ключе ca:<id>; продажа по записи убирает её тем же put, что создаёт заказ. */
  async callList(cid) { const a = validCid(cid) ? await this.st.get('ca:' + cid) : null; return Array.isArray(a) ? a : []; }
  async callsApi(request, path, method, u, cour) {
    const nowIso = new Date().toISOString(), today = dayOf(nowIso);
    if (path === '/api/courier/calls' && method === 'GET') return json({ calls: await this.callList(cour.id), today, max: CALL_MAX });
    const r = method === 'POST' ? await this.readBody(request, 6000) : { err: 400 };
    if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
    const b = r.body, list = await this.callList(cour.id);
    if (path === '/api/courier/calls/del') {
      const id = String(b.id || '');
      if (!list.some(x => x.id === id)) return json({ error: 'not_found', calls: list, today }, 404);
      const rest = list.filter(x => x.id !== id);
      await this.st.put('ca:' + cour.id, rest);
      return json({ calls: rest, today });
    }
    // запись или правка: покупатель из базы агента, товары и цены проверяются теми же правилами, что при продаже на месте (кроме остатков: они проверятся при продаже)
    if (!validBid(b.bid) || !Array.isArray(b.lines) || (b.id !== undefined && !CALL_ID.test(String(b.id)))) return json({ error: 'bad_request' }, 400);
    const d = String(b.d || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || new Date(Date.parse(d + 'T00:00:00Z')).toISOString().slice(0, 10) !== d) return json({ error: 'bad_date', today }, 400);
    const old = b.id === undefined ? null : list.find(x => x.id === b.id);
    if (b.id !== undefined && !old) return json({ error: 'not_found', calls: list, today }, 404);
    if (!old && list.length >= CALL_MAX) return json({ error: 'calls_full', max: CALL_MAX }, 409);
    const last = addDays(today, CALL_DAYS);
    if (!(old && old.d === d) && (d < today || d > last)) return json({ error: 'bad_date', today, last }, 400);
    if (!this.env.HUB) return json({ error: 'no_hub' }, 403);
    let hb = null;
    try { hb = await hubCall(this.env, '/__/sale-buyer', { uid: u.id, did: this.did, bid: b.bid }); } catch (e) { console.error('call buyer failed', e && e.message || e); }
    if (!hb || !hb.ok || !hb.buyer) return json({ error: hb && hb.error === 'forbidden' ? 'not_agent' : hb && hb.error === 'not_found' ? 'no_buyer' : 'hub_down' }, hb && hb.error === 'forbidden' ? 403 : hb && hb.error === 'not_found' ? 404 : 502);
    const buyer = hb.buyer;
    const cart = b.lines.map(l => l && typeof l === 'object' && typeof l.id === 'string' ? (l.price === undefined ? { id: l.id, qty: l.qty } : { id: l.id, qty: l.qty, price: l.price }) : null);
    if (cart.includes(null)) return json({ error: 'bad_request' }, 400);
    const cfg = await this.getCfg(), prod = await this.getProd();
    const v = validateOrder({ cart, form: { name: buyer.name, phone: buyer.phone, address: buyer.addr } }, cfg, prod, null, { dm: crDm(cour) });
    if (v.err) {
      const fresh = v.err === 'unavailable' || v.err === 'pack' || v.err === 'min_qty';
      return json({ error: v.err, id: v.id, step: v.step, minq: v.minq, minp: v.minp, cfg: fresh ? cfg : undefined, prod: fresh ? publicProd(prod, await this.getStk()) : undefined }, fresh ? 409 : v.err === 'no_discount' ? 403 : 400);
    }
    let id = old ? old.id : '';
    while (!id) { id = 'q' + randId(7).toLowerCase(); if (list.some(x => x.id === id)) id = ''; }   // у правки номер прежний, у новой записи — новый
    const rec = { id, bid: b.bid, nm: cleanStr(buyer.name || '', 60), ph: cleanStr(buyer.phone || '', 25), ad: cleanStr(buyer.addr || '', 200), d, note: cleanStr(b.note || '', CALL_NOTE), at: old ? old.at : nowIso,
      lines: v.items.map(it => it.bp ? { id: it.id, q: it.qty, p: it.price } : { id: it.id, q: it.qty }) };
    const next = old ? list.map(x => x.id === old.id ? rec : x) : list.concat([rec]);
    if (JSON.stringify(next).length > CALL_CHARS) return json({ error: 'calls_full', max: CALL_MAX }, 409);
    await this.st.put('ca:' + cour.id, next);
    return json({ calls: next, today, rec });
  }
  /* Продавец смотрит все записи своих доставщиков (только чтение). */
  async callsAdmin() {
    const crs = await this.crList(), map = await this.getMany(crs.map(c => 'ca:' + c.id)), calls = [];
    crs.forEach(c => { const a = map.get('ca:' + c.id); if (Array.isArray(a)) a.forEach(x => calls.push(Object.assign({ cid: c.id, cn: c.name }, x))); });
    calls.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : String(a.at) < String(b.at) ? -1 : 1));
    return { calls, today: dayOf(new Date().toISOString()) };
  }
  async courierApi(request, path, method, u, cour) {
    const uid = u.id;
    if (path === '/api/courier/orders' && method === 'GET') return json(await this.courierOrders(cour));
    // «Мои заказы»: везёт сейчас, выданные и отменённые за период, поиск
    if (path === '/api/courier/my' && method === 'GET') return json(await this.courierMy(cour, new URL(request.url).searchParams));
    // накладная фото: тело — JPEG, который нарисовал телефон доставщика
    if (path === '/api/courier/inv-photo' && method === 'POST') {
      const q = new URL(request.url).searchParams;
      if (Number(request.headers.get('content-length') || 0) > INV_PHOTO_MAX) return json({ error: 'too_big' }, 413);
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > INV_PHOTO_MAX) return json({ error: 'too_big' }, 413);
      if (!checkJpeg(bytes, INV_PHOTO_LIM)) return json({ error: 'bad_photo' }, 400);
      const res = await this.courierInvPhoto(cour, q.get('id') || '', q.get('to') === 'b', q.get('ln') || '', bytes);
      return res.err ? json({ error: res.err }, res.code) : json(res);
    }
    // «Фото при доставке»: снимок до выдачи (тело — JPEG, сжатый телефоном) и просмотр своего снимка
    if (path === '/api/courier/dphoto' && method === 'POST') {
      const q = new URL(request.url).searchParams;
      if (Number(request.headers.get('content-length') || 0) > DPH_MAX) return json({ error: 'too_big' }, 413);
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > DPH_MAX) return json({ error: 'too_big' }, 413);
      if (!checkJpeg(bytes, DPH_LIM)) return json({ error: 'bad_photo' }, 400);
      const res = await this.courierDph(cour, q.get('id') || '', bytes);
      return res.err ? json({ error: res.err }, res.code) : json({ order: this.cview(await this.bs1(res.order), cour) });
    }
    if (path === '/api/courier/dphoto' && method === 'GET') return await this.dphGet(new URL(request.url).searchParams.get('id') || '', cour);
    if (path === '/api/courier/cash' && method === 'GET') return json(await this.courierCash(cour));
    // «Мои цели»: цели месяца, которые поставил продавец, и бонус
    if (path === '/api/courier/goals' && method === 'GET') return json(await this.crStats(cour, new URL(request.url).searchParams.get('mon')));
    // итоги: только заказы этого доставщика
    if (path === '/api/courier/stats' && method === 'GET') {
      const q = new URL(request.url).searchParams;
      return json({ stats: await this.dlvStats(cour.id, Number(q.get('days')), Number(q.get('lim'))) });
    }
    // ответ доставщика в приложении на «Продавец записал сдачу»: то же, что кнопки в Telegram
    if (path === '/api/courier/confirm' && method === 'POST') {
      const r = await this.readBody(request, 500);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const n = Number(r.body.n), res = Number.isInteger(n) ? await this.handConfirm(cour, n, !!r.body.ok) : { err: 'not_found' };
      if (res.err) return json({ error: res.err }, res.err === 'not_found' ? 404 : 409);
      if (res.changed && !r.body.ok) await this.handDisputeNotify(cour, res.row);
      return json(await this.courierCash(cour));
    }
    // продажа на месте: доставщик, который ещё и агент, оформляет заказ «Выдан» покупателю из базы
    if (path === '/api/courier/sale' && method === 'POST') {
      const r = await this.readBody(request, 6000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      return await this.courierSale(u, cour, r.body);
    }
    // отмена продажи на месте: доставщик отменяет свою продажу за сегодня (владелец ещё и стирает)
    if (path === '/api/courier/sale-void' && method === 'POST') {
      const r = await this.readBody(request, 1000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      return await this.voidSaleApi(u, cour, r.body);
    }
    // смена способа оплаты своего выданного заказа (покупатель попросил оставить в долг)
    if (path === '/api/courier/pay-change' && method === 'POST') {
      const r = await this.readBody(request, 1000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      return await this.payChangeApi(u, cour, r.body);
    }
    if (path === '/api/courier/pay-undo' && method === 'POST') {
      const r = await this.readBody(request, 1000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      return await this.payUndo(u, cour, r.body);
    }
    if (path === '/api/courier/calls' || path === '/api/courier/calls/del') return await this.callsApi(request, path, method, u, cour);
    if (path === '/api/courier/debts' && method === 'GET') return json(await this.debtList());
    // «Тара» доставщика: у кого сколько тары и инвентаря и сколько дней не возвращают (только смотреть, править остаток может продавец)
    if (path === '/api/courier/tara' && method === 'GET') { await this.bnSync(); const r = await this.trList(); r.rows.forEach(x => { delete x.log; }); return json(r); }
    // доставщик собирает пустую тару по списку «Тара»: «Забрал» уменьшает остаток покупателя (не больше, чем числится)
    if (path === '/api/courier/tara-take' && method === 'POST') {
      const r = await this.readBody(request, 3000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const res = await this.trTake(r.body, { id: uid, name: whoName(u) });
      if (res.err) return json({ error: res.err, t: res.t, i: res.i, c: res.c }, res.err === 'not_found' ? 404 : res.err === 'too_many' ? 409 : 400);
      const l = await this.trList(); l.rows.forEach(x => { delete x.log; }); return json(l);
    }
    const dm = path.match(/^\/api\/courier\/debts\/(\d{1,15})(?:\/(pay|remind))?$/);
    if (dm) {
      const duid = Number(dm[1]);
      if (!dm[2] && method === 'GET') return await this.debtOne(duid);
      if (dm[2] && method === 'POST') {
        const r = await this.readBody(request, 2000);
        if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
        return await this.debtAct(duid, dm[2], r.body, u, cour);
      }
    }
    // доставщик дописывает или исправляет тару в своём выданном заказе: сколько оставил и сколько забрал пустых
    if (path === '/api/courier/tara-fix' && method === 'POST') {
      const r = await this.readBody(request, 3000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const res = await this.trFixOrder(String(r.body.id || ''), r.body.tr, cour, { id: uid, name: whoName(u) });
      if (res.err) return json({ error: res.err }, res.err === 'not_found' ? 404 : res.err === 'not_yours' ? 403 : res.err === 'bad_request' ? 400 : 409);
      return json({ order: this.cview(await this.bs1(res.order), cour), trh: res.trh });
    }
    const om = path.match(/^\/api\/courier\/(take|release|done)$/);
    if (om && method === 'POST') {
      const r = await this.readBody(request, 2000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const id = String(r.body.id || '');
      if (om[1] === 'take') {
        const res = await this.courierTake(cour, id);
        if (res.err) return json({ error: res.err, order: res.order ? this.cview(await this.bs1(res.order), cour) : undefined, cash: res.cash, lim: res.lim, late: res.late }, res.err === 'not_found' ? 404 : 409);
        if (res.changed) await this.afterTake(res.order);
        return json({ order: this.cview(await this.bs1(res.order), cour) });
      }
      if (om[1] === 'release') {
        const res = await this.courierRelease(cour, id);
        if (res.err) return json({ error: res.err, order: res.order ? this.cview(await this.bs1(res.order), cour) : undefined }, res.err === 'not_found' ? 404 : 409);
        await this.afterRelease(res.order, cour.id);
        return json({ order: this.cview(await this.bs1(res.order), cour) });
      }
      const pay = r.body.pay;
      if (pay && typeof pay === 'object' && pay.m === 'credit' && cour.credit === false) return json({ error: 'no_credit' }, 403);
      const res = await this.changeStatus(id, 'done', pay, cour, { id: uid, name: whoName(u) });
      if (!res.err && res.same && res.order.cr !== cour.id) res.err = 'not_yours';
      if (res.err) return json({ error: res.err, order: res.order ? this.cview(await this.bs1(res.order), cour) : undefined }, res.err === 'not_found' ? 404 : res.err === 'bad_pay' ? 400 : res.err === 'not_yours' ? 403 : 409);
      if (res.changed) { await this.afterChange(res.order, 'admin'); if (res.ask) await this.askConfirm(res.ask.uid, res.ask.n); }
      const c = await this.crGet(cour.id);
      return json({ order: this.cview(await this.bs1(res.order), cour), cash: c ? Number(c.cash) || 0 : 0 });
    }
    return json({ error: 'not_found' }, 404);
  }
  /* Управление доставщиками (продавец): список, приглашение ссылкой, правка, сдача денег, удаление. */
  /* ---------- Свои агенты продавца ----------
     sg:<id> {id,name,phone,uid,on,terr[],since,tok,tokAt}, sgx — номера, sgt:<ключ> — приглашение, sgu:<аккаунт> — кто есть кто.
     Агент работает с общей базой покупателей площадки, но только в районах, которые выбрал продавец, и заказывает только у этой компании. */
  async sgGet(id) { const g = validGid(id) ? await this.st.get('sg:' + id) : null; return g && typeof g === 'object' ? g : null; }
  /* название товара каталога для подписи фокусного товара */
  /* для «что считать»: товар → категория и подписи целей {цель: «Крупы, Мука»}; null, если у агента таких целей нет */
  async agWhatCtx(k) {
    const gs = Object.keys(k.kx || {}).filter(g => k.kx[g].wh);
    if (!gs.length) return null;
    const pr = await this.getProd(), catOf = new Map(pr.items.map(x => [x.id, x.cat])), wl = {};
    const cn = new Map(pr.cats.map(x => [x.id, cleanStr(x.name || '', 60)])), pn = new Map(pr.items.map(x => [x.id, cleanStr(x.name || '', 60)]));
    for (const g of gs) { const w = k.kx[g].wh; wl[g] = (w.p ? w.p.map(id => pn.get(id)) : w.c.map(id => cn.get(id))).filter(Boolean).join(', '); }
    return { catOf, wl };
  }
  /* заказ для итогов агента: состояние, сумма, товары, фокусные товары и «что считать» по целям */
  agOrdRow(o, fids, k, wq) {
    const r = { o: o.id, st: o.status, s: Number(o.total) || 0, q: agLines(o), fm: agFocus(o, fids) };
    if (wq) r.gx = agWhatAll(o, k, wq.catOf);
    return r;
  }
  async prodNames(ids) {
    const out = {};
    if (!ids.length) return out;
    for (const p of (await this.getProd()).items) if (ids.includes(p.id)) out[p.id] = cleanStr(p.name || '', 80);
    return out;
  }
  async sagentOf(uid) {
    const id = await this.st.get('sgu:' + uid);
    const g = id ? await this.sgGet(id) : null;
    return g && g.uid === uid && g.on !== false ? g : null;
  }
  async sgList() {
    const idx = (await this.st.get('sgx')) || [];
    if (!idx.length) return [];
    const map = await this.st.get(idx.map(x => 'sg:' + x));
    return idx.map(x => map.get('sg:' + x)).filter(Boolean);
  }
  async sgOut(g) {
    const o = { id: g.id, name: g.name, phone: g.phone || '', on: g.on !== false, joined: !!g.uid, terr: g.terr || [], since: g.since || '' };
    Object.assign(o, agKpi(g));
    const fresh = g.tok && Date.now() - (Number(g.tokAt) || 0) < CINV_MS;
    const bn = fresh ? await this.botUser() : '';
    o.link = fresh && bn ? 'https://t.me/' + bn + '?start=g_' + this.did + '_' + g.tok : '';
    return o;
  }
  /* районы агента: номера районов площадки, без повторов; что за районы, знает площадка */
  sgTerr(v) {
    if (!Array.isArray(v) || v.length > SAG_TERR_MAX || !v.every(validTid)) return null;
    return [...new Set(v)];
  }
  /* итоги своего агента за месяц: заказы, визиты, точки, долги, цели и заработок */
  async sgStats(g, monQ) {
    const today = dayOf(new Date().toISOString()), cur = today.slice(0, 7), mon = agMon(monQ, cur);
    let list = [], err = false, vis = 0, pts = 0, vo = 0, gv = null, tn = {};
    if (g.uid) {
      try {
        const kk = agKpi(g), wr = agWrAny(kk), vq = agVisQ(kk, mon, today);
        const r = await hubCall(this.env, '/__/agent-log', Object.assign({ k: 'u' + g.uid, mon, d: this.did, acts: 1 }, wr ? { tr: 1, tn: agWrIds(kk) } : {}, Object.keys(vq).length ? { vq } : {}));
        list = r && Array.isArray(r.items) ? r.items : [];
        vis = Number(r && r.vis) || 0; pts = Number(r && r.pts) || 0; vo = Number(r && r.vo) || 0;
        if (r && r.gv) gv = r.gv;
        if (r && r.tn) tn = r.tn;
      }
      catch (e) { console.error('agent log failed', e && e.message || e); err = true; }
    }
    const k = agKpi(g), fids = agFocusIds(k), wq = await this.agWhatCtx(k);
    const got = new Map((await this.getOrders(list.map(x => x.o))).map(o => [o.id, this.agOrdRow(o, fids, k, wq)]));
    const t = agSum(list, got);
    t.gt = agSumGoals(list, got, k); t.pw = agSumWins(list, got, k, mon, today); t.wl = wq ? wq.wl : {}; t.gv = gv; t.tn = tn;
    t.col = g.uid ? agCol(await this.st.get('agc:u' + g.uid), mon) : 0;
    t.fn = await this.prodNames(fids);
    const res = Object.assign({ mon, cur, plan: k.plan, pct: k.pct, vis, pts, vo, err }, t, agGoals(k, t, vis, pts, vo));
    delete res.gt; delete res.pw; delete res.wl; delete res.gv; delete res.tn;
    return res;
  }
  async adminAgents(request, path, method) {
    if (path === '/api/admin/agents') {
      if (method === 'GET') return json({ agents: await Promise.all((await this.sgList()).map(g => this.sgOut(g))) });
      if (method !== 'POST') return json({ error: 'not_found' }, 404);
      const r = await this.readBody(request, 3000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const name = cleanStr(r.body.name, 40), phone = cleanStr(r.body.phone || '', 25), terr = this.sgTerr(r.body.terr || []);
      if (name.length < 2) return json({ error: 'bad_name' }, 400);
      if (phone && !phoneOk(phone)) return json({ error: 'bad_phone' }, 400);
      if (!terr) return json({ error: 'bad_terr' }, 400);
      const idx = (await this.st.get('sgx')) || [];
      if (idx.length >= MAX_SAGENTS) return json({ error: 'too_many' }, 409);
      let id;
      do { id = 'g' + randId(5).toLowerCase(); } while (idx.includes(id));
      const g = { id, name, phone, uid: 0, on: true, terr, since: new Date().toISOString(), tok: randId(8).toLowerCase(), tokAt: Date.now() };
      await this.st.put({ ['sg:' + id]: g, sgx: idx.concat([id]), ['sgt:' + g.tok]: id });
      return json({ agent: await this.sgOut(g) });
    }
    const m = path.match(/^\/api\/admin\/agents\/(g[a-z0-9]{3,9})(?:\/(link|stats))?$/);
    if (!m) return json({ error: 'not_found' }, 404);
    const g = await this.sgGet(m[1]), sub = m[2];
    if (!g) return json({ error: 'not_found' }, 404);
    if (!sub && method === 'PUT') {
      const r = await this.readBody(request, 8000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const b = r.body;
      if (b.name !== undefined) { g.name = cleanStr(b.name, 40); if (g.name.length < 2) return json({ error: 'bad_name' }, 400); }
      if (b.phone !== undefined) { g.phone = cleanStr(b.phone, 25); if (g.phone && !phoneOk(g.phone)) return json({ error: 'bad_phone' }, 400); }
      if (b.terr !== undefined) { const t = this.sgTerr(b.terr); if (!t) return json({ error: 'bad_terr' }, 400); g.terr = t; }
      if (b.on !== undefined) g.on = b.on !== false;
      const pe = agPlanPct(b, g, true);
      if (pe) return json({ error: pe }, 400);
      // «что считать»: категории и товары только из своего каталога
      if (b.kx !== undefined && g.kx && Object.values(g.kx).some(x => x.wh)) {
        const pr = await this.getProd(), cs = new Set(pr.cats.map(x => x.id)), ps = new Set(pr.items.map(x => x.id));
        for (const x of Object.values(g.kx)) if (x.wh && !(x.wh.c || []).every(id => cs.has(id)) || x.wh && !(x.wh.p || []).every(id => ps.has(id))) return json({ error: 'bad_product' }, 400);
      }
      if (b.fp !== undefined) {
        if (b.fp === '' || b.fp === null) delete g.fp;
        else if (!validFp(b.fp) || !(await this.getProd()).items.some(x => x.id === b.fp)) return json({ error: 'bad_product' }, 400);
        else g.fp = b.fp;
      }
      // фокусные товары: отдельно по товарам (fx) и общий план (fg); товары только из своего каталога
      if (b.fx !== undefined || b.fg !== undefined) {
        const have = new Set((await this.getProd()).items.map(x => x.id)), int = v => v === undefined || v === null || v === '' ? 0 : Number(v);
        const okN = (v, min) => Number.isInteger(v) && v >= min && v <= MAX_PAY;
        if (b.fx !== undefined) {
          if (!Array.isArray(b.fx) || b.fx.length > AG_FX_MAX) return json({ error: 'bad_focus' }, 400);
          const seen = new Set(), fx = [];
          for (const x of b.fx) {
            if (!x || typeof x !== 'object' || !validFp(x.p) || !have.has(x.p) || seen.has(x.p)) return json({ error: 'bad_product' }, 400);
            const t = int(x.t), bb = int(x.b);
            if (!okN(t, 1) || !okN(bb, 0)) return json({ error: 'bad_focus' }, 400);
            seen.add(x.p); fx.push({ p: x.p, t, b: bb });
          }
          g.fx = fx; delete g.fp; g.kf = 0; g.bf = 0;   // старая запись одного товара заменена списком
        }
        if (b.fg !== undefined) {
          if (b.fg === null) delete g.fg;
          else {
            const ps = b.fg && Array.isArray(b.fg.ps) ? b.fg.ps : null, t = int(b.fg && b.fg.t), bb = int(b.fg && b.fg.b);
            if (!ps || !ps.length || ps.length > AG_FG_MAX || new Set(ps).size !== ps.length) return json({ error: 'bad_focus' }, 400);
            if (!ps.every(x => validFp(x) && have.has(x))) return json({ error: 'bad_product' }, 400);
            if (!okN(t, 1) || !okN(bb, 0)) return json({ error: 'bad_focus' }, 400);
            g.fg = { ps, t, b: bb };
          }
        }
      }
      await this.st.put('sg:' + g.id, g);
      return json({ agent: await this.sgOut(g) });
    }
    if (!sub && method === 'DELETE') {
      const del = ['sg:' + g.id];
      if (g.uid) del.push('sgu:' + g.uid);
      if (g.tok) del.push('sgt:' + g.tok);
      await this.st.put('sgx', ((await this.st.get('sgx')) || []).filter(x => x !== g.id));
      await this.st.delete(del);
      return json({ ok: true });
    }
    // итоги агента за месяц в этой компании: номера заказов из его журнала на площадке, состояние — по своим заказам
    if (sub === 'stats' && method === 'GET') return json(await this.sgStats(g, new URL(request.url).searchParams.get('mon')));
    if (sub === 'link' && method === 'POST') {
      if (g.tok) await this.st.delete('sgt:' + g.tok);
      g.tok = randId(8).toLowerCase(); g.tokAt = Date.now();
      await this.st.put({ ['sg:' + g.id]: g, ['sgt:' + g.tok]: g.id });
      return json({ agent: await this.sgOut(g) });
    }
    return json({ error: 'not_found' }, 404);
  }
  async adminCouriers(request, path, method, uid, u) {
    if (path === '/api/admin/couriers') {
      if (method === 'GET') return json({ couriers: await Promise.all((await this.crList()).map(c => this.crOut(c))), rt: await this.rateSummary() });
      if (method === 'POST') {
        const r = await this.readBody(request, 2000);
        if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
        const name = cleanStr(r.body.name, 40), phone = cleanStr(r.body.phone || '', 25);
        if (name.length < 2) return json({ error: 'bad_name' }, 400);
        if (phone && !phoneOk(phone)) return json({ error: 'bad_phone' }, 400);
        const idx = (await this.st.get('crx')) || [];
        if (idx.length >= MAX_COURIERS) return json({ error: 'too_many' }, 409);
        let id;
        do { id = 'k' + randId(5).toLowerCase(); } while (idx.includes(id));
        const c = { id, name, phone, uid: 0, on: true, credit: true, cash: 0, since: new Date().toISOString(), tok: randId(8).toLowerCase(), tokAt: Date.now() };
        await this.st.put({ ['cr:' + id]: c, crx: idx.concat([id]), ['ct:' + c.tok]: id });
        return json({ courier: await this.crOut(c) });
      }
      return json({ error: 'not_found' }, 404);
    }
    const m = path.match(/^\/api\/admin\/couriers\/(k[a-z0-9]{3,9})(?:\/(link|handover|verify|hresolve|hvoid|trash|goals))?$/);
    if (!m) return json({ error: 'not_found' }, 404);
    const c = await this.crGet(m[1]), sub = m[2];
    if (!c) return json({ error: 'not_found' }, 404);
    if (!sub && method === 'GET') return json(await this.crDetail(c));
    if (sub === 'goals' && method === 'GET') return json(await this.crStats(c, new URL(request.url).searchParams.get('mon')));
    if (!sub && method === 'PUT') {
      const r = await this.readBody(request, 2000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const b = r.body;
      if (b.name !== undefined) { c.name = cleanStr(b.name, 40); if (c.name.length < 2) return json({ error: 'bad_name' }, 400); }
      if (b.phone !== undefined) { c.phone = cleanStr(b.phone, 25); if (c.phone && !phoneOk(c.phone)) return json({ error: 'bad_phone' }, 400); }
      if (b.credit !== undefined) c.credit = b.credit !== false;
      if (b.on !== undefined) c.on = b.on !== false;
      if (b.lim !== undefined) {
        const lim = b.lim === null || b.lim === '' ? 0 : Number(b.lim);
        if (!Number.isInteger(lim) || lim < 0 || lim > MAX_PAY) return json({ error: 'bad_lim' }, 400);
        c.lim = lim;
      }
      if (b.dl !== undefined) {
        if (typeof b.dl !== 'number' || !Number.isInteger(b.dl) || b.dl < -1 || b.dl > DL_MAX) return json({ error: 'bad_dl' }, 400);
        c.dl = b.dl;
      }
      if (b.dm !== undefined) {
        if (typeof b.dm !== 'number' || !Number.isInteger(b.dm) || b.dm < 0 || b.dm > DM_MAX) return json({ error: 'bad_dm' }, 400);
        c.dm = b.dm;
      }
      // процент доставщика с выданного им за месяц (0–AG_PCT_MAX, шаг 0,1), как у агента
      if (b.pct !== undefined) {
        const v = b.pct === null || b.pct === '' ? 0 : Number(b.pct);
        if (!Number.isFinite(v) || v < 0 || v > AG_PCT_MAX || Math.round(v * 10) !== v * 10) return json({ error: 'bad_pct' }, 400);
        if (v) c.pct = v; else delete c.pct;
      }
      // цели на месяц и бонусы (раздел «Команда → Цели»)
      if (b.kg !== undefined) {
        const kg = crKgClean(b.kg);
        if (typeof kg === 'string') return json({ error: kg }, 400);
        if (Object.keys(kg).length) c.kg = kg; else delete c.kg;
      }
      await this.st.put('cr:' + c.id, c);
      return json(await this.crDetail(c));
    }
    if (!sub && method === 'DELETE') {
      if ((Number(c.cash) || 0) !== 0) return json({ error: 'has_cash', cash: Number(c.cash) || 0 }, 409);
      if ((c.nv || []).length) return json({ error: 'has_nv', n: c.nv.length }, 409);
      if (crHf(c, Date.now()) > 0 || (c.hwt || []).length) return json({ error: 'has_hq' }, 409);
      const upd = {}, del = ['cr:' + c.id, 'cc:' + c.id, 'ca:' + c.id];
      if (c.uid) del.push('cru:' + c.uid);
      if (c.tok) del.push('ct:' + c.tok);
      // заказы, которые он вёз, снова свободны
      for (const o of await this.getOrders((await this.st.get('act')) || [])) {
        if (o.cr === c.id) { delete o.cr; delete o.crn; delete o.crAt; delete o.crp; upd['o:' + o.id] = o; }
      }
      upd.crx = ((await this.st.get('crx')) || []).filter(x => x !== c.id);
      await this.st.put(upd);
      await this.st.delete(del);
      return json({ ok: true });
    }
    if (sub === 'link' && method === 'POST') {
      if (c.tok) await this.st.delete('ct:' + c.tok);
      c.tok = randId(8).toLowerCase(); c.tokAt = Date.now();
      await this.st.put({ ['cr:' + c.id]: c, ['ct:' + c.tok]: c.id });
      return json({ courier: await this.crOut(c) });
    }
    // «Деньги пришли»: продавец сверил оплату картой или переводом, принятую доставщиком, с банком
    if (sub === 'verify' && method === 'POST') {
      const r = await this.readBody(request, 2000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const e = (c.nv || []).find(x => x.id === Number(r.body.id));
      if (!e) return json({ error: 'not_found' }, 404);
      c.nv = c.nv.filter(x => x !== e);
      const put = await this.crAdd(c, [{ k: 'vr', d: 0, a: e.a, m: e.m, du: e.uid, o: e.o, nm: e.nm, by: uid }]);
      if (e.uid && e.n) {
        const { lg, lh } = await this.lgLoad(e.uid), row = lg.rows.find(x => x.n === e.n);
        if (row && lh) { row.vr = 'ok'; row.vrt = new Date().toISOString(); row.vb = whoName(u); Object.assign(put, (await this.lgSave(e.uid, lg, lh)).put); }
      }
      await this.st.put(put);
      return json(await this.crDetail(c));
    }
    if (sub === 'handover' && method === 'POST') {
      const r = await this.readBody(request, 2000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const amount = Number(r.body.amount);
      if (!Number.isInteger(amount) || amount < 1 || amount > (Number(c.cash) || 0)) return json({ error: 'bad_amount', cash: Number(c.cash) || 0 }, 400);
      // доставщик подтверждает сдачу в Telegram; без привязки к Telegram подтверждать некому
      const row = { k: 'out', d: -amount, a: amount, by: uid, bn: whoName(u), left: (Number(c.cash) || 0) - amount };
      if (c.uid) row.cf = 'wait';
      const put = await this.crAdd(c, [row]);
      await this.st.put(put);
      if (c.uid) await this.askHandover(c.id, put['cc:' + c.id].seq);
      return json(await this.crDetail(await this.crGet(c.id)));
    }
    if (sub === 'trash' && method === 'POST') {
      // записи кассы доставщика уходят в корзину, когда на руках 0 и нет неподтверждённых записей: история начинается с чистого листа
      if (!(await this.isOwnerUid(uid))) return json({ error: 'forbidden' }, 403);
      const lg = (await this.st.get('cc:' + c.id)) || { rows: [], seq: 0 };
      if (!lg.rows.length) return json({ error: 'empty' }, 409);
      if ((Number(c.cash) || 0) !== 0) return json({ error: 'cash_not_zero', cash: Number(c.cash) || 0 }, 409);
      if (lg.rows.some(hOpen)) return json({ error: 'pending' }, 409);
      if ((c.nv || []).length) return json({ error: 'nv_left', n: c.nv.length }, 409);
      if ((await this.trashIdx()).length >= TRASH_MAX) return json({ error: 'trash_full' }, 409);
      const upd = {}, n = lg.rows.length;
      await this.trashAdd(upd, { k: 'cash', by: { id: uid, name: whoName(u) }, ti: c.name, a: 0, n, d: { cn: c.name, rows: this.crRows({ rows: lg.rows.slice(-CC_KEEP) }, true), more: Math.max(0, n - CC_KEEP) } });
      lg.rows = [];
      Object.assign(upd, crSave(c, lg));
      await this.st.put(upd);
      return json(await this.crDetail(await this.crGet(c.id)));
    }
    if ((sub === 'hresolve' || sub === 'hvoid') && method === 'POST') {
      const r = await this.readBody(request, 2000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      return await this.handAct(c, sub === 'hvoid' ? 'void' : 'resolve', r.body, u);
    }
    return json({ error: 'not_found' }, 404);
  }

  /* --- журнал расчётов с магазинами (долги) --- */
  /* ---------- тара и инвентарь у магазинов ---------- */
  async trGet(uid) { return trNorm(await this.st.get('tb:' + uid)); }
  async trKindsGet() { return trKinds(await this.st.get('trk')); }
  /* sign 1: выдача заказа o (o.tr: оставил и забрал по видам); -1: отмена этой выдачи (возвращает ровно то, что поставила выдача). Отдаёт ключи для put; o.trd и o.trv записываются в сам заказ. */
  async trApply(uid, o, by, sign) {
    const b = await this.trGet(uid), nowIso = new Date().toISOString(), put = {};
    let moved = false, d;
    if (sign > 0) {
      const r = trDo(b, o.tr, nowIso);
      o.trd = r.trd;
      if (TR_KINDS.some(k => Object.keys(r.trv[k]).some(id => id !== k))) o.trv = r.trv; else delete o.trv;
      d = r.trd;
    } else {
      const t0 = b.t, i0 = b.i;
      trUndo(b, o, nowIso);
      d = { t: b.t - t0, i: b.i - i0 };
      delete o.trd; delete o.trv;
    }
    if (d.t || d.i) moved = true;
    b.at = nowIso;
    const n = sign > 0 && o.tr && o.tr.n ? o.tr.n : '';
    if (n) b.n = n;
    b.log.unshift(Object.assign({ at: nowIso, k: sign > 0 ? 'g' : 'v', o: o.id, t: sign > 0 ? (o.tr && o.tr.t) || [0, 0] : d.t, i: sign > 0 ? (o.tr && o.tr.i) || [0, 0] : d.i, bn: (by && by.name) || '' }, sign > 0 && o.tr && o.tr.c ? { c: o.tr.c } : {}, n ? { n } : {}));
    b.log = b.log.slice(0, TR_LOG);
    put['tb:' + uid] = b;
    if (moved || sign > 0) {
      const idx = (await this.st.get('tbx')) || [];
      if (!idx.includes(uid) && idx.length < TR_IDX) put.tbx = idx.concat([uid]);
    }
    return { put };
  }
  /* сколько тары и инвентаря сейчас у покупателей этих заказов: { uid: {t, i, c?} } (у кого записей нет — 0; c — по видам, если есть свои виды) */
  async trhOf(orders) {
    const uids = [...new Set(orders.map(o => o && o.uid).filter(Boolean))];
    const m = uids.length ? await this.getMany(uids.map(u => 'tb:' + u)) : new Map(), out = {};
    uids.forEach(u => { const b = trNorm(m.get('tb:' + u)), c = trCFlat(b); out[u] = Object.assign({ t: b.t, i: b.i }, c ? { c } : {}); });
    return out;
  }
  /* Тара в уже выданном заказе: прежняя запись заказа снимается с остатка покупателя, новая (оставил, забрал по видам) ставится.
     Остаток, список «Тара» у продавца и доставщика и строка в заказе меняются вместе. Всё по нулям — запись тары из заказа убирается. */
  async trFixOrder(id, trIn, cour, by) {
    const o = /^[A-Za-z0-9-]{1,24}$/.test(id) ? await this.st.get('o:' + id) : null;
    if (!o) return { err: 'not_found' };
    if (!cour || o.cr !== cour.id) return { err: 'not_yours' };
    if (o.status !== 'done' || o.vd) return { err: 'bad_state' };
    if (!o.uid) return { err: 'no_buyer' };
    if (!trIn || typeof trIn !== 'object') return { err: 'bad_request' };
    const tr = cleanTr(trIn, await this.trKindsGet()), nowIso = new Date().toISOString(), b = await this.trGet(o.uid), old = o.tr || null;
    trUndo(b, o, nowIso);   // снимаем прежнюю запись заказа
    delete o.trd; delete o.trv;
    if (tr) {
      const r = trDo(b, tr, nowIso);
      o.tr = tr; o.trd = r.trd;
      if (TR_KINDS.some(k => Object.keys(r.trv[k]).some(x => x !== k))) o.trv = r.trv;
    } else delete o.tr;
    o.tre = { at: nowIso, bn: by.name || '' };   // кто и когда исправил тару
    b.at = nowIso;
    if (tr && tr.n) b.n = tr.n;
    b.log.unshift(Object.assign({ at: nowIso, k: 'e', o: o.id, t: tr ? tr.t : [0, 0], i: tr ? tr.i : [0, 0], was: old ? { t: old.t, i: old.i } : null, bn: by.name || '' }, tr && tr.c ? { c: tr.c } : {}, tr && tr.n ? { n: tr.n } : {}));
    b.log = b.log.slice(0, TR_LOG);
    const put = { ['o:' + o.id]: o, ['tb:' + o.uid]: b };
    const idx = (await this.st.get('tbx')) || [];
    if (!idx.includes(o.uid) && idx.length < TR_IDX) put.tbx = idx.concat([o.uid]);
    await this.st.put(put);
    const c = trCFlat(b);
    return { order: o, trh: Object.assign({ t: b.t, i: b.i }, c ? { c } : {}) };
  }
  /* «Тара» у продавца: все магазины, у которых что-то лежит или лежало, с остатком (и по видам) и сколько дней не возвращают; kinds — виды тары продавца */
  async trList() {
    const idx = (await this.st.get('tbx')) || [], now = Date.now();
    const recs = await this.getMany(idx.map(u => 'tb:' + u)), cls = await this.getMany(idx.map(u => 'c:' + u));
    const rows = [];
    idx.forEach(uid => {
      const b = trNorm(recs.get('tb:' + uid)), c = cls.get('c:' + uid) || {}, cf = trCFlat(b);
      rows.push(Object.assign({ uid, name: c.name || '', org: c.org || '', phone: c.phone || '', addr: (c.addrs || [])[0] || '', t: b.t, i: b.i, dt: trDays(b, 't', now), di: trDays(b, 'i', now), at: b.at, log: b.log.slice(0, 10) }, cf ? { c: cf } : {}));
    });
    rows.sort((a, b) => Math.max(b.dt, b.di) - Math.max(a.dt, a.di) || (b.t + b.i) - (a.t + a.i));
    return { rows, t: rows.reduce((s, r) => s + r.t, 0), i: rows.reduce((s, r) => s + r.i, 0), late: rows.filter(r => Math.max(r.dt, r.di) >= TR_LATE).length, lateDays: TR_LATE, kinds: await this.trKindsGet() };
  }
  /* виды тары продавца: можно переименовать, добавить, убрать (убранный вид не предлагается при выдаче, но его остаток виден) */
  async trKindsSet(list) {
    if (!Array.isArray(list) || list.length > TR_KN) return { err: 'bad_request' };
    const cur = await this.trKindsGet(), out = [];
    for (const e of list) {
      if (!e || typeof e !== 'object') return { err: 'bad_request' };
      const n = trNote(e.n).slice(0, TR_KNAME), was = trKid(e.id) ? cur.find(x => x.id === e.id) : null;
      if (was) { out.push(Object.assign({ id: was.id, n, k: was.k }, e.off ? { off: 1 } : {})); continue; }   // у вида нельзя сменить «тара / инвентарь»: остаток уже посчитан
      if (!n || !TR_KINDS.includes(e.k)) return { err: 'bad_request' };
      let id;
      do { id = 'k' + Math.random().toString(36).slice(2, 8); } while (cur.some(x => x.id === id) || out.some(x => x.id === id));
      out.push({ id, n, k: e.k });
    }
    for (const x of cur) if (!out.some(y => y.id === x.id)) out.push(Object.assign({}, x, { off: 1 }));   // вид не удаляется совсем: у кого-то может лежать
    const res = trKinds(out);
    if (res.filter(x => !x.off).length === 0) return { err: 'bad_request' };
    await this.st.put('trk', res);
    return { ok: true };
  }
  /* доставщик забрал у покупателя пустую тару и инвентарь без заказа: остаток уменьшается, «давно не возвращает» сбрасывается.
     c: { вид: штук } (или по-старому t и i). Больше, чем числится у покупателя по этому виду, нельзя. */
  async trTake(b, by) {
    const uid = Number(b && b.uid);
    if (!Number.isSafeInteger(uid) || uid <= 0) return { err: 'bad_request' };
    const ks = await this.trKindsGet(), want = { t: {}, i: {} };
    if (b.c && typeof b.c === 'object' && !Array.isArray(b.c)) {
      for (const id of Object.keys(b.c).slice(0, TR_KN * 2)) {
        const n = Number(b.c[id]), k = trKid(id) ? trKindOf(ks, id) : '';
        if (!k || !Number.isInteger(n) || n < 0 || n > TR_MAX) return { err: 'bad_request' };
        if (n) want[k][id] = n;
      }
    } else {
      const t = Number(b.t), i = Number(b.i);
      if (![t, i].every(x => Number.isInteger(x) && x >= 0 && x <= TR_MAX)) return { err: 'bad_request' };
      if (t) want.t[''] = t;
      if (i) want.i[''] = i;
    }
    if (!TR_KINDS.some(k => Object.keys(want[k]).length)) return { err: 'bad_request' };
    if (!((await this.st.get('tbx')) || []).includes(uid)) return { err: 'not_found' };
    const r = await this.trGet(uid);
    const over = TR_KINDS.some(k => Object.keys(want[k]).some(id => id ? want[k][id] > (r.c[k][id] || 0) : false) || trCSum(want[k]) > r[k]);
    if (over) { const c = trCFlat(r); return Object.assign({ err: 'too_many', t: r.t, i: r.i }, c ? { c } : {}); }
    const nowIso = new Date().toISOString(), lg = {};
    for (const k of TR_KINDS) {
      let n = 0;
      for (const id of Object.keys(want[k])) { trCSub(r.c[k], id || k, k, want[k][id]); n += want[k][id]; }
      trMove(r, k, trCSum(r.c[k]) - r[k], n, nowIso);
      lg[k] = [0, n];
    }
    r.at = nowIso;
    const cl = { t: {}, i: {} };
    for (const k of TR_KINDS) for (const id of Object.keys(want[k])) cl[k][id || k] = [0, want[k][id]];
    r.log.unshift(Object.assign({ at: nowIso, k: 'take', t: lg.t, i: lg.i, bn: (by && by.name) || '' }, TR_KINDS.some(k => Object.keys(cl[k]).some(id => id !== k)) ? { c: cl } : {}));
    r.log = r.log.slice(0, TR_LOG);
    await this.st.put('tb:' + uid, r);
    return { ok: true };
  }
  /* продавец поправляет остаток магазина (например, тара была у магазина ещё до учёта в приложении).
     c: { вид: штук } — ставит ровно столько по каждому названному виду; по-старому t и i — общее число (разница во встроенном виде) */
  async trSet(b, by) {
    const uid = Number(b && b.uid);
    if (!Number.isSafeInteger(uid) || uid <= 0) return { err: 'bad_request' };
    const ks = await this.trKindsGet(), set = {};
    let t, i;
    if (b.c && typeof b.c === 'object' && !Array.isArray(b.c)) {
      for (const id of Object.keys(b.c).slice(0, TR_KN * 2)) {
        const n = Number(b.c[id]), k = trKid(id) ? trKindOf(ks, id) : '';
        if (!k || !Number.isInteger(n) || n < 0 || n > TR_MAX) return { err: 'bad_request' };
        set[id] = { k, n };
      }
    } else {
      t = Number(b.t); i = Number(b.i);
      if (![t, i].every(x => Number.isInteger(x) && x >= 0 && x <= TR_MAX)) return { err: 'bad_request' };
    }
    const idx = (await this.st.get('tbx')) || [];
    if (!idx.includes(uid) && !(await this.getClient(uid))) return { err: 'not_found' };
    const r = await this.trGet(uid), nowIso = new Date().toISOString(), put = {}, t0 = r.t, i0 = r.i;
    if (b.c && typeof b.c === 'object' && !Array.isArray(b.c)) {
      for (const id of Object.keys(set)) { const m = r.c[set[id].k]; if (set[id].n) m[id] = set[id].n; else delete m[id]; }
      for (const k of TR_KINDS) { if (trCSum(r.c[k]) > TR_MAX) return { err: 'bad_request' }; trMove(r, k, trCSum(r.c[k]) - r[k], 0, nowIso); }
    } else {
      const want = { t, i };
      for (const k of TR_KINDS) {
        const d = want[k] - r[k];
        if (d > 0) r.c[k][k] = (r.c[k][k] || 0) + d; else if (d < 0) trCSub(r.c[k], k, k, -d);
        trMove(r, k, d, 0, nowIso);
      }
    }
    r.at = nowIso;
    const cf = trCFlat(r);
    r.log.unshift(Object.assign({ at: nowIso, k: 'fix', t: r.t - t0, i: r.i - i0, bn: (by && by.name) || '' }, cf ? { c: cf } : {}));
    r.log = r.log.slice(0, TR_LOG);
    put['tb:' + uid] = r;
    if (!idx.includes(uid)) { if (idx.length >= TR_IDX) return { err: 'full' }; put.tbx = idx.concat([uid]); }
    await this.st.put(put);
    return { ok: true };
  }
  async lgLoad(uid) {
    const lg = await this.st.get('lg:' + uid), lh = await this.st.get('lh:' + uid);
    return { lg: lg && Array.isArray(lg.rows) ? lg : { rows: [], base: null, seq: 0 }, lh: lh && typeof lh === 'object' ? lh : null };
  }
  /* Дописывает записи в журнал магазина и считает новый заголовок. Сам ничего не сохраняет: вызывающий кладёт put одной операцией вместе со своими правками. */
  async lgAdd(uid, adds, snap) {
    const { lg, lh } = await this.lgLoad(uid);
    const now = new Date().toISOString(), ns = [];
    adds.forEach(a => { lg.seq += 1; ns.push(lg.seq); lg.rows.push(Object.assign({ n: lg.seq, t: now }, a)); });
    // записи одного заказа подтверждаются магазином вместе
    if (ns.length > 1) lg.rows.slice(-ns.length).forEach(r => { r.g = ns[0]; });
    const res = await this.lgSave(uid, lg, lh, snap, now);
    res.ns = ns;
    return res;
  }
  /* Пересчитывает заголовок долга и список должников по журналу. now — время новой записи; без него заголовок только пересчитывается (подтверждение, закрытие спора). */
  async lgSave(uid, lg, lh, snap, now) {
    lgNoTg(uid, lg.rows);
    const f = lgFold(lg.rows, lg.base);
    lg.rows = f.rows; lg.base = f.base;
    const st = lgState(lg.rows, lg.base), pd = lgPend(lg.rows);
    const hdr = Object.assign({ uid, name: '', org: '', phone: '', lang: '', rem: 0 }, lh || {}, snap || {}, { bal: st.bal, open: st.open, fl: pd.fl, na: pd.na, cwt: pd.cwt, upd: now || (lh && lh.upd) || new Date().toISOString() });
    const idx = (await this.st.get('dbi')) || [];
    const has = idx.includes(uid), need = st.bal !== 0 || pd.fl > 0 || pd.cwt.length > 0;
    const put = { ['lg:' + uid]: lg, ['lh:' + uid]: hdr };
    if (need && !has) put.dbi = idx.concat([uid]);
    else if (!need && has) put.dbi = idx.filter(x => x !== uid);
    return { put, hdr };
  }
  /* Список магазинов с долгом: просроченные сверху, потом по ближайшему сроку. Переплата (аванс) уходит в конец. */
  async debtList() {
    const idx = (await this.st.get('dbi')) || [];
    const map = await this.getMany(idx.map(u => 'lh:' + u));
    const today = dayOf(new Date().toISOString());
    const list = idx.map(u => map.get('lh:' + u)).filter(h => h && (h.bal !== 0 || lgFlags(h, Date.now()) > 0 || (!isVu(h.uid) && (h.cwt || []).length))).map(h => debtRow(h, today));
    list.sort((a, b) => ((b.fl > 0) - (a.fl > 0)) || ((a.bal < 0) - (b.bal < 0)) || (b.days - a.days) || (a.due || '9').localeCompare(b.due || '9') || b.bal - a.bal);
    const owing = list.filter(x => x.bal > 0);
    return { debtors: list, total: owing.reduce((t, x) => t + x.bal, 0), overdue: owing.reduce((t, x) => t + x.over, 0), n: owing.length, late: owing.filter(x => x.days > 0).length, fl: list.reduce((t, x) => t + x.fl, 0), morning: (await this.st.get('mrn')) !== 0 };
  }
  /* Утреннее напоминание продавцам. Вызывается площадкой по расписанию. Молчит, если выключено, уже было сегодня или просрочки нет. */
  async morning(origin) {
    if (!this.env.BOT_TOKEN) return { sent: 0, why: 'no_token' };
    if (/^https:\/\/(?!internal)/.test(origin || '')) this.origin = origin;
    try { await this.farRemind(); } catch (e) { console.error('far remind failed', e && e.message || e); }   // напоминания покупателям про оплату дальних заказов
    if ((await this.st.get('mrn')) === 0) return { sent: 0, why: 'off' };
    const day = dayOf(new Date().toISOString());
    if ((await this.st.get('mrd')) === day) return { sent: 0, why: 'done' };
    const dl = await this.debtList();
    const late = dl.debtors.filter(x => x.bal > 0 && x.days > 0).sort((a, b) => b.days - a.days || b.over - a.over);
    if (!late.length) return { sent: 0, why: 'none' };
    await this.st.put('mrd', day);      // отметка до отправки: повторный запуск в тот же день не задвоит сообщения
    const text = morningText((await this.getCfg()).shop.name, late);
    const markup = this.origin ? openBtn(this.origin, btn2('Qarzlar', 'Долги'), sellerUrl(this.origin, this.did)) : undefined;
    let sent = 0;
    for (const aid of (await this.st.get('admins')) || []) {
      try { const r = await this.tg('sendMessage', Object.assign({ chat_id: aid, text }, markup ? { reply_markup: markup } : {})); if (r && r.ok) sent++; }
      catch (e) { console.error('morning failed', e && e.message || e); }
    }
    return { sent, n: late.length };
  }
  /* Состав заказов, по которым числится долг. Берётся из самих заказов; если заказа уже нет, номер остаётся без состава. */
  async debtOrders(refs) {
    const ids = [...new Set(refs.filter(r => typeof r === 'string' && /^Z-[A-Z0-9]{3,12}$/.test(r)))].slice(0, DEBT_ORD_MAX);
    const map = await this.getMany(ids.map(r => 'o:' + r));
    const out = {};
    ids.forEach(r => {
      const o = map.get('o:' + r);
      if (!o || typeof o !== 'object') return;
      out[r] = { id: r, at: o.createdAt, total: Number(o.total) || 0, fee: Number(o.fee) || 0, disc: Number(o.disc) || 0, sub: Number(o.sub) || 0, items: Array.isArray(o.items) ? o.items : [] };
    });
    return out;
  }
  async debtOne(uid) {
    const { lg, lh } = await this.lgLoad(uid);
    if (!lh) return json({ error: 'not_found' }, 404);
    const voided = new Set(lg.rows.filter(r => r.k === 'rv').map(r => r.of));
    const rsl = new Map(lg.rows.filter(r => r.k === 'rs').map(r => [r.of, r]));
    const now = Date.now();
    lgNoTg(uid, lg.rows);   // старые записи покупателя без Telegram («не получил сообщение») показываются обычными
    const rows = lg.rows.filter(r => r.k !== 'rs').slice(-LG_SHOW).reverse().map(r => {
      const x = voided.has(r.n) ? Object.assign({}, r, { void: true }) : Object.assign({}, r);
      const z = rsl.get(r.n);
      if (z) x.rsl = { bn: z.bn || '', why: z.why || '', t: z.t };
      else if (r.cf === 'wait' && !x.void && now - Date.parse(r.t) > CF_LATE) x.late = true;
      return x;
    });
    const ords = await this.debtOrders((lh.open || []).map(q => q.ref).concat(rows.filter(r => r.k === 'ch').map(r => r.ref)));
    return json({ debt: Object.assign(debtRow(lh, dayOf(new Date().toISOString())), { open: lh.open, rows, ords, more: lg.rows.length > LG_SHOW || !!lg.base, rem: lh.rem || 0 }) });
  }
  /* То, что видит сам магазин в «Мой долг»: без заметок продавца и служебных полей. Без full только суммы и сроки. Нет долга — null. */
  async myDebt(uid, full) {
    const { lg, lh } = await this.lgLoad(uid);
    const ask = lh ? (lh.cwt || []).length + (lh.fl || 0) : 0;
    if (!lh || (!(lh.bal > 0) && !ask)) return null;
    const d = debtRow(lh, dayOf(new Date().toISOString()));
    const out = { bal: Math.max(0, d.bal), due: d.due, over: d.over, days: d.days, ask: (lh.cwt || []).length + (lh.na || 0) };
    if (!full) return out;
    const voided = new Map(lg.rows.filter(r => r.k === 'rv').map(r => [r.of, r]));
    const rsl = new Map(lg.rows.filter(r => r.k === 'rs').map(r => [r.of, r]));
    const rows = lg.rows.filter(r => r.k !== 'rv' && r.k !== 'rs').slice(-LG_SHOW).reverse().map(r => {
      const x = { n: r.n, g: r.g || r.n, t: r.t, k: r.k, a: r.a };
      if (r.k === 'pay') { x.m = r.m; if (voided.has(r.n)) { x.void = true; x.vwhy = voided.get(r.n).why || ''; } }
      else if (r.k === 'ch' && voided.has(r.n)) { x.void = true; x.vwhy = voided.get(r.n).why || ''; x.ref = r.ref || ''; x.due = r.due || ''; }
      else if (r.k === 'ac') { x.f = r.f || ''; x.e = r.e || ''; x.cb = Number(r.cb) || 0; }
      else { x.ref = r.ref || ''; x.due = r.due || ''; }
      if (r.cf) { x.cf = r.cf; x.bn = r.bn || ''; }
      const z = rsl.get(r.n);
      if (z) x.rsl = { bn: z.bn || '', why: z.why || '' };
      return x;
    });
    const open = Array.isArray(lh.open) ? lh.open : [];
    const shop = (await this.getCfg()).shop;
    return Object.assign(out, {
      open, rows, more: lg.rows.length > LG_SHOW || !!lg.base,
      ords: await this.debtOrders(open.map(q => q.ref).concat(rows.filter(r => r.k === 'ch').map(r => r.ref))),
      contact: { telegram: shop.telegram || '', phone: shop.phone || '' }
    });
  }
  /* Все продавцы дистрибьютора получают короткое сообщение с кнопкой в приложение. */
  async notifyAdmins(text, label) {
    if (!this.env.BOT_TOKEN) return;
    for (const aid of (await this.st.get('admins')) || []) {
      try { await this.tg('sendMessage', { chat_id: aid, text, reply_markup: openBtn(this.origin, label || btn2('Qarzlar', 'Долги'), sellerUrl(this.origin, this.did)) }); }
      catch (e) { console.error('admin notify failed', e && e.message || e); }
    }
  }
  /* Магазин просят подтвердить запись: выдачу в долг или принятую оплату. n — номер записи (или первой записи заказа).
     Не удалось отправить в Telegram — запись сразу помечается «магазин не получил», продавец видит её среди спорных. */
  async askConfirm(uid, n) {
    if (!this.env.BOT_TOKEN) return;
    try {
      const { lg, lh } = await this.lgLoad(uid);
      const rows = lg.rows.filter(r => (r.g || r.n) === n && (r.k === 'ch' || r.k === 'pay'));
      if (!rows.length || !lh) return;
      const text = confirmText(lh, rows, (await this.getCfg()).shop), px = cbPrefix(this.did), uz = lh.lang === 'uz';
      const kb = openBtn(this.origin, uz ? 'Mening qarzim' : 'Мой долг', this.origin + '/?v=debt').inline_keyboard;
      const r = await this.tg('sendMessage', { chat_id: uid, text, reply_markup: { inline_keyboard: [[
        { text: uz ? '✅ Toʻgʻri' : '✅ Верно', callback_data: 'q:' + px + n + ':y' }, { text: uz ? '❌ Notoʻgʻri' : '❌ Не так', callback_data: 'q:' + px + n + ':n' }
      ]].concat(kb) } });
      if (r && r.ok) return;
      const cur = await this.lgLoad(uid), now = new Date().toISOString();
      let hit = false;
      cur.lg.rows.forEach(x => { if ((x.g || x.n) === n && x.cf === 'wait') { x.cf = 'na'; x.cft = now; hit = true; } });
      if (hit) await this.st.put((await this.lgSave(uid, cur.lg, cur.lh)).put);
    } catch (e) { console.error('confirm ask failed', e && e.message || e); }
  }
  /* Магазин ответил на вопрос «Всё верно?». ok — «Верно», иначе «Не так». «Верно» окончательно; «Не так» магазин ещё может изменить на «Верно». */
  async confirmRow(uid, n, ok) {
    const { lg, lh } = await this.lgLoad(uid);
    const grp = lh ? lg.rows.filter(r => (r.g || r.n) === n && isCf(r) && r.cf) : [];
    if (!grp.length) return { err: 'not_found' };
    const has = (k, r) => lg.rows.some(z => z.k === k && z.of === r.n);
    const live = grp.filter(r => !has('rv', r));
    if (!live.length) return { err: 'void', hdr: lh };
    if (live.some(r => r.cf === 'ok')) return { err: 'final', hdr: lh, rows: live };
    if (!ok && live.some(r => has('rs', r))) return { err: 'resolved', hdr: lh };
    const to = ok ? 'ok' : 'no';
    let hdr = lh;
    const changed = live.some(r => r.cf !== to);
    if (changed) {
      const now = new Date().toISOString();
      live.forEach(r => { r.cf = to; r.cft = now; });
      const sv = await this.lgSave(uid, lg, lh);
      await this.st.put(sv.put);
      hdr = sv.hdr;
    }
    return { rows: live, hdr, changed };
  }
  /* Магазин отметил запись «Не так»: продавцы и доставщик, который её принял, узнают сразу. */
  async disputeNotify(uid, rows, hdr) {
    if (!this.env.BOT_TOKEN) return;
    const who = hdr.name || hdr.org || '', bn = (rows.find(r => r.bn) || {}).bn || '';
    const text = tail => biL(() => '⚠️ ' + (who || L('Покупатель', 'Xaridor')) + L(' отметил запись «Не так»: ', ' yozuvni «Notoʻgʻri» deb belgiladi: ') + rowDesc(rows) + (bn ? L('. Записал: ', '. Yozgan: ') + bn : '') + '.'
      + (tail ? '\n' + L('Откройте «Долги» и разберитесь с покупателем.', '«Qarzlar» boʻlimini oching va xaridor bilan hal qiling.') : ''));
    await this.notifyAdmins(text(true));
    const cid = (rows.find(r => r.cid) || {}).cid, c = cid ? await this.crGet(cid) : null;
    if (c && c.uid) {
      try { await this.tg('sendMessage', { chat_id: c.uid, text: text(false) }); } catch (e) { console.error('dispute courier notify failed', e && e.message || e); }
    }
  }
  /* Что видит сам магазин при ответе «Верно» или «Не так»: текст сообщения и кнопки после ответа. */
  confirmEdit(text, hdr, to, px, n) {
    setLang(hdr.lang === 'uz' ? 'uz' : 'ru');
    const base = String(text || '').replace(/\n\n(✅|❌) [^\n]*$/, '');
    const kb = openBtn(this.origin, L('Мой долг', 'Mening qarzim'), this.origin + '/?v=debt').inline_keyboard;
    if (to === 'ok') return { text: base + '\n\n' + L('✅ Вы подтвердили. Спасибо!', '✅ Tasdiqladingiz. Rahmat!'), reply_markup: { inline_keyboard: kb } };
    return { text: base + '\n\n' + L('❌ Вы отметили «Не так». Продавец увидит это.', '❌ «Notoʻgʻri» deb belgiladingiz. Sotuvchi buni koʻradi.'),
      reply_markup: { inline_keyboard: [[{ text: L('✅ Всё-таки верно', '✅ Baribir toʻgʻri'), callback_data: 'q:' + px + n + ':y' }]].concat(kb) } };
  }
  /* Нажатие «Верно» / «Не так» под сообщением магазину. Отвечать может только сам магазин. */
  async onConfirmCb(cq, p, answer) {
    const uid = cq.from && cq.from.id, n = Number(p.id);
    if (!uid || !Number.isInteger(n) || (p.to !== 'y' && p.to !== 'n')) return answer('');
    const ok = p.to === 'y';
    const res = await this.confirmRow(uid, n, ok);
    if (res.err === 'not_found') return answer(ans2('Запись не найдена', 'Yozuv topilmadi'), true);
    const hdr = res.hdr || {};
    setLang(hdr.lang === 'uz' ? 'uz' : 'ru');
    const here = cq.message && cq.message.chat ? { chat_id: cq.message.chat.id, message_id: cq.message.message_id } : null;
    const px = cbPrefix(this.did);
    if (res.err === 'void') return answer(L('Эта запись уже отменена продавцом', 'Bu yozuv sotuvchi tomonidan bekor qilingan'), true);
    if (res.err === 'resolved') return answer(L('Продавец уже закрыл этот вопрос. Если не согласны, напишите ему.', 'Sotuvchi bu masalani yopgan. Rozi boʻlmasangiz, unga yozing.'), true);
    if (res.err === 'final') {
      if (here) await this.editCard(here, this.confirmEdit(cq.message.text, hdr, 'ok', px, n));
      return answer(L('Вы уже подтвердили эту запись', 'Bu yozuvni allaqachon tasdiqlagansiz'), true);
    }
    if (here) await this.editCard(here, this.confirmEdit(cq.message.text, hdr, ok ? 'ok' : 'no', px, n));
    if (res.changed && !ok) await this.disputeNotify(uid, res.rows, hdr);
    return answer(ok ? L('Спасибо, подтверждено', 'Rahmat, tasdiqlandi') : L('Отмечено «Не так». Продавец увидит.', '«Notoʻgʻri» deb belgilandi'));
  }
  /* Спорные записи: магазин ответил «Не так», сообщение не дошло или магазин молчит больше суток. Не закрытые и не отменённые. */
  async disputes() {
    const idx = (await this.st.get('dbi')) || [], now = Date.now();
    const map = await this.getMany(idx.map(u => 'lh:' + u));
    const cand = idx.map(u => map.get('lh:' + u)).filter(h => h && lgFlags(h, now) > 0).slice(0, 60);
    const out = [];
    for (const h of cand) {
      const { lg } = await this.lgLoad(h.uid);
      const gone = new Set(lg.rows.filter(r => r.k === 'rv' || r.k === 'rs').map(r => r.of)), seen = new Set();
      for (const r of lg.rows) {
        if (!isCf(r) || !r.cf || r.cf === 'ok' || r.cf === 'nt' || gone.has(r.n)) continue;
        if (r.cf === 'wait' && now - Date.parse(r.t) <= CF_LATE) continue;
        const g = r.g || r.n;
        if (seen.has(g)) continue;
        seen.add(g);
        out.push(Object.assign({ uid: h.uid, name: h.name || '', org: h.org || '', phone: h.phone || '', n: r.n, k: r.k, a: r.a, m: r.m || '', ref: r.ref || '', t: r.t, bn: r.bn || '', cf: r.cf === 'wait' ? 'late' : r.cf, cft: r.cft || '' }, r.k === 'ac' ? { f: r.f || '', e: r.e || '', cb: Number(r.cb) || 0 } : {}));
      }
    }
    // сдача денег доставщиками: вопросы без ответа и доставщики с просроченной сдачей
    for (const c of await this.crList()) {
      const late = crLate(c, now);
      if (late > 0) out.push({ h: 2, cid: c.id, cn: c.name, late, a: Number(c.cash) || 0, t: c.cs });
      if (crHf(c, now) < 1) continue;
      const lg = (await this.st.get('cc:' + c.id)) || { rows: [] };
      for (const r of lg.rows) {
        if (!hOpen(r) || (r.cf === 'wait' && now - Date.parse(r.t) <= CF_LATE)) continue;
        out.push({ h: 1, cid: c.id, cn: c.name, n: r.n, k: r.k, a: r.a, t: r.t, bn: r.bn || '', why: r.why || '', cf: r.cf === 'wait' ? 'late' : r.cf, cft: r.cft || '' });
      }
    }
    out.sort((a, b) => String(b.t).localeCompare(String(a.t)));
    return out.slice(0, 100);
  }
  /* Доставщика просят подтвердить запись продавца о сдаче денег (или об отмене сдачи). Не дошло в Telegram — запись сразу «доставщик не получил». */
  async askHandover(cid, n) {
    if (!this.env.BOT_TOKEN) return;
    try {
      const c = await this.crGet(cid), lg = c ? await this.st.get('cc:' + cid) : null;
      const row = lg && lg.rows.find(r => r.n === n && (r.k === 'out' || r.k === 'ox'));
      if (!c || !c.uid || !row || row.cf !== 'wait') return;
      const px = cbPrefix(this.did);
      const r = await this.tg('sendMessage', { chat_id: c.uid, text: handText(row), reply_markup: { inline_keyboard: [[
        { text: btn2('✅ Toʻgʻri', '✅ Верно'), callback_data: 'h:' + px + n + ':y' }, { text: btn2('❌ Notoʻgʻri', '❌ Не так'), callback_data: 'h:' + px + n + ':n' }
      ]].concat(openBtn(this.origin, btn2('Mening kassam', 'Моя касса'), courierUrl(this.origin, this.did)).inline_keyboard) } });
      if (r && r.ok) return;
      row.cf = 'na'; row.cft = new Date().toISOString();
      await this.st.put(crSave(c, lg));
    } catch (e) { console.error('handover ask failed', e && e.message || e); }
  }
  /* Доставщик ответил «Верно» / «Не так». «Верно» окончательно; «Не так» он ещё может изменить на «Верно». */
  async handConfirm(c, n, ok) {
    const lg = await this.st.get('cc:' + c.id), row = lg && lg.rows.find(r => r.n === n && (r.k === 'out' || r.k === 'ox') && r.cf);
    if (!row) return { err: 'not_found' };
    if (row.ox) return { err: 'void' };
    if (row.cf === 'ok') return { err: 'final', row };
    if (!ok && row.hr) return { err: 'resolved', row };
    const to = ok ? 'ok' : 'no', changed = row.cf !== to;
    if (changed) { row.cf = to; row.cft = new Date().toISOString(); await this.st.put(crSave(c, lg)); }
    return { row, changed };
  }
  /* Что видит сам доставщик после ответа: текст сообщения и кнопки. */
  handEdit(text, to, px, n) {
    const base = String(text || '').replace(/\n\n(✅|❌) [^\n]*(\n(✅|❌) [^\n]*)?$/, '');
    const kb = openBtn(this.origin, btn2('Mening kassam', 'Моя касса'), courierUrl(this.origin, this.did)).inline_keyboard;
    if (to === 'ok') return { text: base + '\n\n' + biU('✅ Вы подтвердили. Спасибо!', '✅ Tasdiqladingiz. Rahmat!', '\n'), reply_markup: { inline_keyboard: kb } };
    return { text: base + '\n\n' + biU('❌ Вы отметили «Не так». Продавец увидит это.', '❌ «Notoʻgʻri» deb belgiladingiz. Sotuvchi buni koʻradi.', '\n'),
      reply_markup: { inline_keyboard: [[{ text: btn2('✅ Baribir toʻgʻri', '✅ Всё-таки верно'), callback_data: 'h:' + px + n + ':y' }]].concat(kb) } };
  }
  /* Доставщик отметил сдачу «Не так»: продавцы узнают сразу. */
  async handDisputeNotify(c, row) {
    await this.notifyAdmins(biL(() => L('⚠️ Доставщик ' + c.name + ' отметил «Не так»: ' + handDesc(row) + (row.bn ? '. Записал: ' + row.bn : '') + '.\nОткройте «Доставка» и разберитесь с доставщиком.',
      '⚠️ Yetkazuvchi ' + c.name + ' «Notoʻgʻri» deb belgiladi: ' + handDesc(row) + (row.bn ? '. Yozgan: ' + row.bn : '') + '.\n«Yetkazib berish» boʻlimini oching va yetkazuvchi bilan hal qiling.')), btn2('Yetkazib berish', 'Доставка'));
  }
  /* Нажатие «Верно» / «Не так» под сообщением доставщику. Отвечать может только сам доставщик. */
  async onHandCb(cq, p, answer) {
    const uid = cq.from && cq.from.id, n = Number(p.id);
    if (!uid || !Number.isInteger(n) || (p.to !== 'y' && p.to !== 'n')) return answer('');
    const id = await this.st.get('cru:' + uid), c = id ? await this.crGet(id) : null;
    if (!c || c.uid !== uid) return answer(ans2('Нет доступа', 'Ruxsat yoʻq'), true);
    const ok = p.to === 'y', res = await this.handConfirm(c, n, ok);
    if (res.err === 'not_found') return answer(ans2('Запись не найдена', 'Yozuv topilmadi'), true);
    if (res.err === 'void') return answer(ans2('Эта запись уже отменена продавцом', 'Bu yozuv sotuvchi tomonidan bekor qilingan'), true);
    if (res.err === 'resolved') return answer(ans2('Продавец уже закрыл этот вопрос. Если не согласны, напишите ему.', 'Sotuvchi bu masalani yopgan. Rozi boʻlmasangiz, unga yozing.'), true);
    const here = cq.message && cq.message.chat ? { chat_id: cq.message.chat.id, message_id: cq.message.message_id } : null;
    const px = cbPrefix(this.did);
    if (res.err === 'final') {
      if (here) await this.editCard(here, this.handEdit(cq.message.text, 'ok', px, n));
      return answer(ans2('Вы уже подтвердили эту запись', 'Bu yozuvni allaqachon tasdiqlagansiz'), true);
    }
    if (here) await this.editCard(here, this.handEdit(cq.message.text, ok ? 'ok' : 'no', px, n));
    if (res.changed && !ok) await this.handDisputeNotify(c, res.row);
    return answer(ok ? ans2('Спасибо, подтверждено', 'Rahmat, tasdiqlandi') : ans2('Отмечено «Не так». Продавец увидит.', '«Notoʻgʻri» deb belgilandi. Sotuvchi koʻradi.'));
  }
  /* Сдача денег доставщиком: закрыть спорную запись с комментарием или отменить запись о сдаче с причиной. u — Telegram-пользователь продавца или владельца. */
  async handAct(c, act, body, u) {
    const by = u.id, bn = whoName(u), n = Number(body.n), now = new Date().toISOString();
    const lg = (await this.st.get('cc:' + c.id)) || { rows: [], seq: 0 };
    const row = lg.rows.find(r => r.n === n && (r.k === 'out' || r.k === 'ox'));
    if (!row) return json({ error: 'not_found' }, 404);
    if (act === 'resolve') {
      const note = cleanStr(body.note || '', RES_MAX);
      if (note.length < WHY_MIN) return json({ error: 'bad_note' }, 400);
      if (!row.cf || row.cf === 'ok') return json({ error: 'not_found' }, 404);
      if (row.hr || row.ox) return json({ error: 'already' }, 409);
      if (row.cf === 'wait' && Date.now() - Date.parse(row.t) <= CF_LATE) return json({ error: 'not_flagged' }, 409);
      lg.seq += 1; row.hr = lg.seq;
      lg.rows.push({ n: lg.seq, t: now, k: 'hr', d: 0, a: 0, of: n, by, bn, why: note });
      await this.st.put(crSave(c, lg));
      if (c.uid && this.env.BOT_TOKEN) {
        try { await this.tg('sendMessage', { chat_id: c.uid, text: biL(() => L('ℹ️ Продавец закрыл вопрос по записи: ' + handDesc(row) + '.\nКомментарий: ' + note, 'ℹ️ Sotuvchi yozuv boʻyicha masalani yopdi: ' + handDesc(row) + '.\nIzoh: ' + note)), reply_markup: openBtn(this.origin, btn2('Mening kassam', 'Моя касса'), courierUrl(this.origin, this.did)) }); }
        catch (e) { console.error('hand resolve notify failed', e && e.message || e); }
      }
      return json(await this.crDetail(await this.crGet(c.id)));
    }
    // отмена записи о сдаче: только сама сдача, один раз, с причиной; деньги снова числятся на руках у доставщика
    if (row.k !== 'out') return json({ error: 'not_found' }, 404);
    if (row.ox) return json({ error: 'already' }, 409);
    const why = cleanStr(body.reason || '', WHY_MAX);
    if (why.length < WHY_MIN) return json({ error: 'bad_reason' }, 400);
    const left = (Number(c.cash) || 0) + row.a;
    lg.seq += 1; row.ox = lg.seq;
    lg.rows.push(Object.assign({ n: lg.seq, t: now, k: 'ox', d: row.a, a: row.a, of: n, by, bn, why, left }, c.uid ? { cf: 'wait' } : {}));
    c.cash = left;
    await this.st.put(crSave(c, lg));
    if (c.uid) await this.askHandover(c.id, lg.seq);
    return json(await this.crDetail(await this.crGet(c.id)));
  }
  nvAdd(c, e) { c.nvs = (Number(c.nvs) || 0) + 1; c.nv = (c.nv || []).concat([Object.assign({ id: c.nvs, t: new Date().toISOString() }, e)]); }
  /* Приём оплаты, отмена записи об оплате, закрытие спорной записи и напоминание магазину. u — пользователь Telegram, который это делает. */
  async debtAct(uid, act, body, u, cour) {
    const by = u.id, bn = whoName(u);
    const { lg, lh } = await this.lgLoad(uid);
    if (!lh) return json({ error: 'not_found' }, 404);
    const who = lh.name || lh.org || '';
    if (act === 'remind') {
      if (!(lh.bal > 0)) return json({ error: 'no_debt' }, 409);
      if (Date.now() - (Number(lh.rem) || 0) < REMIND_GAP) return json({ error: 'too_soon' }, 429);
      if (!this.env.BOT_TOKEN) return json({ error: 'server' }, 500);
      const r = await this.tg('sendMessage', { chat_id: uid, text: debtRemindText(lh, (await this.getCfg()).shop, dayOf(new Date().toISOString()), await this.debtOrders((lh.open || []).slice(0, 12).map(q => q.ref))), reply_markup: openBtn(this.origin, lh.lang === 'uz' ? 'Mening qarzim' : 'Мой долг', this.origin + '/?v=debt') });
      if (!r.ok) return json({ error: 'tg_failed' }, 502);
      lh.rem = Date.now();
      await this.st.put('lh:' + uid, lh);
      return json({ ok: true, rem: lh.rem });
    }
    if (act === 'act') {
      if (cour) return json({ error: 'forbidden' }, 403);
      if (!ACT_PER.includes(body.period)) return json({ error: 'bad_request' }, 400);
      if (!this.env.BOT_TOKEN) return json({ error: 'server' }, 500);
      const lastAct = lg.rows.filter(r => r.k === 'ac').pop();
      if (lastAct && Date.now() - Date.parse(lastAct.t) < REMIND_GAP) return json({ error: 'too_soon' }, 429);
      const ords = await this.debtOrders(lg.rows.filter(r => r.k === 'ch').map(r => r.ref)), shop = (await this.getCfg()).shop;
      // дальше без пауз: журнал читается заново, акт собирается и записывается одной операцией
      const cur = await this.lgLoad(uid);
      const built = actBuild(cur.lh, cur.lg, body.period, dayOf(new Date().toISOString()), ords, shop);
      if (built.empty) return json({ error: 'empty' }, 404);
      if (built.long) return json({ error: 'too_long' }, 413);
      // прежний акт, на который магазин не ответил, заменяется новым; ответивший остаётся в истории
      cur.lg.rows = cur.lg.rows.filter(r => !(r.k === 'ac' && (r.cf === 'wait' || r.cf === 'na')));
      const now = new Date().toISOString();
      cur.lg.seq += 1;
      const n = cur.lg.seq;
      cur.lg.rows.push({ n, t: now, k: 'ac', d: 0, a: 0, by, bn, cf: 'wait', pr: body.period, f: built.f, e: built.e, ob: built.ob, cb: built.cb });
      await this.st.put((await this.lgSave(uid, cur.lg, cur.lh, null, now)).put);
      const px = cbPrefix(this.did), uz = cur.lh.lang === 'uz';
      let sent = true;
      for (let i = 0; i < built.parts.length && sent; i++) {
        const msg = { chat_id: uid, text: built.parts[i] };
        if (i === built.parts.length - 1) msg.reply_markup = { inline_keyboard: [[
          { text: uz ? '✅ Toʻgʻri' : '✅ Верно', callback_data: 'q:' + px + n + ':y' }, { text: uz ? '❌ Notoʻgʻri' : '❌ Не так', callback_data: 'q:' + px + n + ':n' }
        ]].concat(openBtn(this.origin, uz ? 'Mening qarzim' : 'Мой долг', this.origin + '/?v=debt').inline_keyboard) };
        try { const r = await this.tg('sendMessage', msg); sent = !!(r && r.ok); } catch (e) { console.error('act send failed', e && e.message || e); sent = false; }
      }
      if (!sent) {
        // магазин акт не получил: запись в журнале не нужна, продавцу ответ об ошибке
        const fresh = await this.lgLoad(uid);
        fresh.lg.rows = fresh.lg.rows.filter(r => r.n !== n);
        await this.st.put((await this.lgSave(uid, fresh.lg, fresh.lh)).put);
        return json({ error: 'tg_failed' }, 502);
      }
      return await this.debtOne(uid);
    }
    if (act === 'pay') {
      const amount = Number(body.amount);
      if (!Number.isInteger(amount) || amount < 1 || amount > MAX_PAY || !PAY_M.includes(body.m)) return json({ error: 'bad_request' }, 400);
      if (cour) {
        // доставщик с лимитом наличных не берёт новые наличные, пока не сдаст деньги; безналичные оплаты ждут сверки продавцом
        if (body.m === 'cash' && cour.lim > 0 && (Number(cour.cash) || 0) >= cour.lim) return json({ error: 'cash_limit', cash: Number(cour.cash) || 0, lim: cour.lim }, 409);
        if (body.m === 'cash' && crLate(cour, Date.now()) > 0) return json({ error: 'cash_late', cash: Number(cour.cash) || 0, late: crLate(cour, Date.now()) }, 409);
        if (body.m !== 'cash' && (cour.nv || []).length >= NV_MAX) return json({ error: 'nv_full' }, 409);
      }
      const row = { k: 'pay', d: -amount, a: amount, m: body.m, by, bn, note: cleanStr(body.note || '', LG_NOTE), cf: 'wait' };
      if (cour) { row.cid = cour.id; if (body.m !== 'cash') row.vr = 'wait'; }
      const res = await this.lgAdd(uid, [row]);
      if (cour) {
        crDco(cour, dayOf(new Date().toISOString()).slice(0, 7), amount);   // цель «Собранные долги»
        if (body.m === 'cash') Object.assign(res.put, await this.crAdd(cour, [{ k: 'in', d: amount, a: amount, du: uid, nm: who }]));
        else { this.nvAdd(cour, { k: 'd', a: amount, m: body.m, nm: who, uid, n: res.ns[0] }); Object.assign(res.put, await this.crAdd(cour, [{ k: 'nv', d: 0, a: amount, m: body.m, du: uid, nm: who }])); }
      }
      await this.st.put(res.put);
      await this.askConfirm(uid, res.ns[0]);
      if (cour) await this.notifyAdmins(biL(() => L('💰 Доставщик ' + cour.name + ' принял оплату долга: ' + (who || 'покупатель') + ', ' + money(amount) + ' (' + payN2(body.m) + ').',
        '💰 Yetkazuvchi ' + cour.name + ' qarz toʻlovini qabul qildi: ' + (who || 'xaridor') + ', ' + money(amount) + ' (' + payN2(body.m) + ').')));
      return await this.debtOne(uid);
    }
    if (cour) return json({ error: 'forbidden' }, 403);
    const n = Number(body.n), row = lg.rows.find(r => r.n === n);
    if (act === 'resolve') {
      const note = cleanStr(body.note || '', RES_MAX);
      if (note.length < WHY_MIN) return json({ error: 'bad_note' }, 400);
      if (!row || !isCf(row) || !row.cf || row.cf === 'ok') return json({ error: 'not_found' }, 404);
      const closed = r => lg.rows.some(z => (z.k === 'rv' || z.k === 'rs') && z.of === r.n);
      if (closed(row)) return json({ error: 'already' }, 409);
      if (row.cf === 'wait' && Date.now() - Date.parse(row.t) <= CF_LATE) return json({ error: 'not_flagged' }, 409);
      const grp = lg.rows.filter(r => (r.g || r.n) === (row.g || row.n) && isCf(r) && r.cf && r.cf !== 'ok' && !closed(r));
      const res = await this.lgAdd(uid, grp.map(r => ({ k: 'rs', of: r.n, d: 0, a: 0, by, bn, why: note })));
      await this.st.put(res.put);
      if (this.env.BOT_TOKEN) {
        try {
          setLang(lh.lang === 'uz' ? 'uz' : 'ru');
          await this.tg('sendMessage', { chat_id: uid, text: L('ℹ️ Продавец закрыл вопрос по записи: ', 'ℹ️ Sotuvchi yozuv boʻyicha masalani yopdi: ') + rowDesc(grp) + '.\n' + L('Комментарий: ', 'Izoh: ') + note, reply_markup: openBtn(this.origin, L('Мой долг', 'Mening qarzim'), this.origin + '/?v=debt') });
        } catch (e) { console.error('resolve notify failed', e && e.message || e); }
      }
      return await this.debtOne(uid);
    }
    // отменить можно только запись об оплате, и один раз, с причиной; ошибочную выдачу в долг гасят оплатой
    if (!row || row.k !== 'pay') return json({ error: 'not_found' }, 404);
    if (lg.rows.some(r => r.k === 'rv' && r.of === n)) return json({ error: 'already' }, 409);
    const why = cleanStr(body.reason || '', WHY_MAX);
    if (why.length < WHY_MIN) return json({ error: 'bad_reason' }, 400);
    const res = await this.lgAdd(uid, [{ k: 'rv', of: n, d: -row.d, a: row.a, by, bn, why }]);
    // наличные, принятые доставщиком, возвращаются из его кассы; неподтверждённый безнал уходит из списка сверки
    const c = row.cid ? await this.crGet(row.cid) : null;
    // часть, оплаченная сразу при выдаче в долг: запись кассы помечена заказом, чтобы удаление продажи и смена оплаты видели отмену
    if (c && row.m === 'cash') Object.assign(res.put, await this.crAdd(c, [Object.assign({ k: 'rv', d: -row.a, a: row.a, du: uid, nm: who }, row.ref ? { o: row.ref } : {})]));
    // в самом заказе эта часть больше не «оплачена»: карточки, накладная, Excel и итоги показывают весь заказ в долг
    let vo = null;
    if (row.ref && validId(row.ref)) {
      const o = await this.st.get('o:' + row.ref);
      const p = o && o.pay;
      if (p && p.m === 'credit' && Number(p.paid) === Number(row.a) && (p.pm || 'cash') === (row.m || 'cash')) {
        o.pay = Object.assign({}, p, { vp: { paid: Number(p.paid), pm: p.pm } });
        delete o.pay.paid; delete o.pay.pm;
        res.put['o:' + o.id] = o; vo = o;
      }
    }
    // наличные, которые принял агент: отменённая оплата уходит с его рук и не идёт в цель «Собранные долги»
    if (row.agk && row.m === 'cash' && AGK_RE.test(String(row.agk))) {
      const ac = await this.st.get('agc:' + row.agk);
      if (ac) {
        ac.cash = Math.max(0, (Number(ac.cash) || 0) - (Number(row.a) || 0));
        ac.rows = ac.rows.concat([{ t: new Date().toISOString(), k: 'rv', a: row.a, nm: cleanStr(who || '', 60), du: uid, of: n }]).slice(-AGC_KEEP);
        res.put['agc:' + row.agk] = ac;
      }
    }
    else if (c && (c.nv || []).some(x => x.uid === uid && x.n === n)) {
      c.nv = c.nv.filter(x => !(x.uid === uid && x.n === n));
      Object.assign(res.put, await this.crAdd(c, [Object.assign({ k: 'nx', d: 0, a: row.a, m: row.m, du: uid, nm: who }, row.ref ? { o: row.ref } : {})]));
    }
    // отменённая оплата не идёт в цель доставщика «Собранные долги» того месяца, когда её приняли
    if (c) { crDco(c, dayOf(row.t).slice(0, 7), -(Number(row.a) || 0)); res.put['cr:' + c.id] = c; }
    await this.st.put(res.put);
    if (vo) { try { await this.afterChange(vo, null); } catch (e) { console.error('void order cards failed', e && e.message || e); } }
    if (this.env.BOT_TOKEN) {
      try {
        setLang(lh.lang === 'uz' ? 'uz' : 'ru');
        await this.tg('sendMessage', { chat_id: uid, text: L('❌ Запись об оплате ' + money(row.a) + ' отменена продавцом.\nПричина: ' + why, '❌ ' + money(row.a) + ' toʻlov yozuvi sotuvchi tomonidan bekor qilindi.\nSabab: ' + why), reply_markup: openBtn(this.origin, L('Мой долг', 'Mening qarzim'), this.origin + '/?v=debt') });
        if (c && c.uid) await this.tg('sendMessage', { chat_id: c.uid, text: biL(() => L('❌ Продавец отменил принятую вами оплату: ' + (who || 'покупатель') + ', ' + money(row.a) + '.\nПричина: ' + why, '❌ Sotuvchi siz qabul qilgan toʻlovni bekor qildi: ' + (who || 'xaridor') + ', ' + money(row.a) + '.\nSabab: ' + why)) });
      } catch (e) { console.error('void notify failed', e && e.message || e); }
    }
    return await this.debtOne(uid);
  }

  /* Обновляет карточки продавца и пишет клиенту. */
  /* Отправка разрешена: карточки заказа у персонала обновляются, покупателю пишем, что разрешено и как записана оплата. */
  async afterShip(o) {
    await this.afterChange(o, 'ship');
    if (!this.env.BOT_TOKEN || !o.uid) return;
    try {
      const cfg = await this.getCfg();
      await this.tg('sendMessage', { chat_id: o.uid, text: customerText(o, 'shipok', cfg.shop), reply_markup: openBtn(this.origin, o.lang === 'uz' ? 'Buyurtmalarim' : 'Мои заказы', this.origin + '/?v=mine') });
    } catch (e) { console.error('ship notify failed', e && e.message || e); }
  }
  /* --- дальняя доставка после оплаты: продавец называет цену перевозки, отмечает оплату и отправку --- */
  /* Заказ с дальней доставкой, который ещё в работе */
  async farOrder(id) {
    id = String(id || '');
    if (!validId(id)) return { err: 'bad_request' };
    const o = await this.st.get('o:' + id);
    if (!o) return { err: 'not_found' };
    if (!o.far) return { err: 'not_far', order: o };
    if (!NEXT[o.status]) return { err: 'closed', order: o };
    return { o };
  }
  /* Продавец называет (или меняет) цену перевозки, пока заказ не оплачен. «В цене заказа» — меняется итог заказа, «водителю» — итог остаётся. */
  async farFee(b) {
    const r = await this.farOrder(b.id);
    if (r.err) return r;
    const o = r.o, fee = intIn(b.fee, 0, RATE_MAX);
    if (fee === null) return { err: 'bad_request', order: o };
    if (o.pay) return { err: 'paid', order: o };
    o.far.fee = fee;
    if (farInPrice(o)) {
      const goods = (o.items || []).reduce((a, it) => a + lineSum(it.price, it.qty), 0), disc = Number(o.disc) || 0;
      if (fee > 0) o.fee = fee; else delete o.fee;
      if (fee > 0 || disc > 0) o.sub = goods; else delete o.sub;
      o.total = goods - disc + fee;
    }
    await this.st.put('o:' + o.id, o);
    return { order: o };
  }
  /* Продавец получил оплату (наличные, карта или перечисление): это записывается, срок доставки считается от этого дня. Один раз. */
  async farPaid(b) {
    const r = await this.farOrder(b.id);
    if (r.err) return r;
    const o = r.o;
    if (o.pay) return { err: 'already', order: o };
    if (farInPrice(o) && !farFeeKnown(o)) return { err: 'fee_need', order: o };
    const m = b.pay && typeof b.pay === 'object' ? b.pay.m : '';
    if (!PAY_M.includes(m)) return { err: 'bad_pay', order: o };
    const now = new Date();
    o.pay = { m };
    o.far.pd = now.toISOString();
    if (o.status === 'new') { o.status = 'accepted'; o.statusAt = o.far.pd; }
    o.pickupAt = ymd(new Date(shopNow().getTime() + farDays(o) * 86400000)) + 'T12:00';
    await this.st.put('o:' + o.id, o);
    return { order: o };
  }
  /* Продавец отправил груз: можно записать водителя (имя, телефон) и номер накладной. Заказ становится «Отправлен»; без оплаты нельзя. */
  async farSend(b, by) {
    const r = await this.farOrder(b.id);
    if (r.err) return r;
    const o = r.o;
    if (!o.pay) return { err: 'not_paid', order: o };
    if (o.status !== 'accepted') return { err: 'bad_transition', order: o };
    const d = {}, n = cleanStr(b.drv, 60), ph = cleanStr(b.ph, 25), wb = cleanStr(b.wb, 120);
    if (n) d.n = n;
    if (ph) d.ph = ph;
    if (wb) d.wb = wb;
    if (Object.keys(d).length) { o.far.dsp = d; await this.st.put('o:' + o.id, o); }
    return await this.changeStatus(o.id, 'ready', undefined, null, by);
  }
  /* Карточки продавцов обновляются, покупателю уходит сообщение (kind — farfee, farpaid, farsent, farremind) */
  async afterFar(o, kind) {
    await this.afterChange(o, 'ship');
    if (!this.env.BOT_TOKEN || !o.uid) return;
    try {
      const cfg = await this.getCfg();
      await this.tg('sendMessage', { chat_id: o.uid, text: customerText(o, kind, cfg.shop), reply_markup: openBtn(this.origin, o.lang === 'uz' ? 'Buyurtmalarim' : 'Мои заказы', this.origin + '/?v=mine') });
    } catch (e) { console.error('far notify failed', e && e.message || e); }
  }
  /* Раз в сутки: покупателю, который не оплатил дальний заказ за сутки, одно напоминание (если цена перевозки уже известна) */
  async farRemind() {
    const day = dayOf(new Date().toISOString());
    if ((await this.st.get('frd')) === day) return 0;
    await this.st.put('frd', day);
    const act = (await this.st.get('act')) || [];
    let n = 0;
    for (const o of await this.getOrders(act)) {
      if (!o || !o.far || o.pay || o.far.rm || !o.uid || (o.status !== 'new' && o.status !== 'accepted')) continue;
      if (Date.now() - Date.parse(o.createdAt) < 24 * 3600000) continue;
      if (o.status === 'new' || (farInPrice(o) && !farFeeKnown(o))) continue;   // продавец ещё не принял заказ или не назвал цену: напоминать рано
      o.far.rm = new Date().toISOString();
      await this.st.put('o:' + o.id, o);
      await this.afterFar(o, 'farremind');
      n++;
    }
    return n;
  }
  async afterChange(o, by, extraMsg) {
    const cfg = await this.getCfg();
    const card = await this.card(o, cfg.shop, false);
    const seen = new Set(), targets = [];
    (o.msgs || []).concat(extraMsg ? [extraMsg] : []).forEach(m => {
      const k = m.chat_id + ':' + m.message_id;
      if (!seen.has(k)) { seen.add(k); targets.push(m); }
    });
    for (const m of targets) {
      await this.editCard(m, card);
    }
    if (by === 'admin') {
      // заказ сразу ушёл выбранному доставщику: клиенту вместо «собран» сразу пишем, кто везёт
      const toCr = o.status === 'ready' && o.mode === 'delivery' && !o.far;
      const kind = o.far ? (o.status === 'accepted' ? 'faraccepted' : o.status === 'ready' ? 'farsent' : o.status) : (toCr && o.cr ? 'taken' : o.status);
      const text = customerText(o, kind, cfg.shop);
      const rm = openBtn(this.origin, o.lang === 'uz' ? 'Buyurtmalarim' : 'Мои заказы', this.origin + '/?v=mine');
      // «Фото при доставке»: сообщение «Заказ доставлен» приходит подписью под снимком доставщика
      const ph = text && o.status === 'done' && o.dph ? await this.st.get('dp:' + o.id) : null;
      const cap = ph ? text + '\n📷 ' + (o.lang === 'uz' ? 'Yetkazilgandagi rasm' : 'Фото при доставке') : '';
      const sent = ph && cap.length <= 1000 ? await this.tgPhoto(o.uid, ph, cap, { reply_markup: rm }, 'dostavka.jpg') : null;
      if (text && !(sent && sent.ok)) await this.tg('sendMessage', { chat_id: o.uid, text, reply_markup: rm });
      if (toCr) { if (o.cr) await this.afterAssign(o, null, true); else await this.notifyCouriers(o, cfg); }
    } else if (by === 'customer') {
      for (const aid of (await this.st.get('admins')) || []) {
        await this.tg('sendMessage', { chat_id: aid, text: biL(() => L('❌ Покупатель отменил заказ ' + o.id + ' (' + o.name + ').', '❌ Xaridor ' + o.id + ' buyurtmasini bekor qildi (' + o.name + ').')) });
      }
    }
  }

  /* --- webhook Telegram --- */
  async webhook(request) {
    if (!this.env.BOT_TOKEN) return new Response('no token', { status: 500 });
    const secret = await this.webhookSecret();
    if (!safeEq(request.headers.get('x-telegram-bot-api-secret-token') || '', secret)) return new Response('forbidden', { status: 403 });
    let up = null;
    try { up = await request.json(); } catch (e) { return json({ ok: true }); }
    try {
      // сообщения («/start», «/admin КОД») разбирает площадка (Hub), сюда доходят только нажатия кнопок под заказами
      if (up && up.callback_query) await this.onCallback(up.callback_query);
    } catch (e) {
      console.error('webhook handler error', e && e.stack || e);
    }
    return json({ ok: true });
  }

  async onCallback(cq) {
    const answer = (text, alert) => this.tg('answerCallbackQuery', { callback_query_id: cq.id, text: text ? String(text).slice(0, 190) : undefined, show_alert: !!alert });
    const parsed = cbParse(cq.data);
    if (parsed.kind === 'k') return await this.onCourierCb(cq, parsed, answer);
    if (parsed.kind === 'q') return await this.onConfirmCb(cq, parsed, answer);
    if (parsed.kind === 'h') return await this.onHandCb(cq, parsed, answer);
    if (parsed.kind === 'cp') return await this.onCommCb(cq, parsed, answer);
    if (!cq.from || !(await this.isAdmin(cq.from.id))) return answer(ans2('Нет доступа', 'Ruxsat yoʻq'), true);
    const { kind, id, to, days } = parsed;
    const o = id ? await this.st.get('o:' + id) : null;
    if (!o) return answer(ans2('Заказ не найден', 'Buyurtma topilmadi'), true);
    const cfg = await this.getCfg();
    const here = cq.message && cq.message.chat ? { chat_id: cq.message.chat.id, message_id: cq.message.message_id } : null;
    const edit = card => here ? this.editCard(here, card) : null;

    // склад уже отправил заказ: отменять поздно (в старых сообщениях кнопка «Отменить» остаётся)
    if ((kind === 'c' || kind === 's' && to === 'cancelled') && o.sent) {
      await edit(await this.card(o, cfg.shop, false));
      return answer(ans2('Заказ уже отправлен со склада, отменить нельзя', 'Buyurtma ombordan joʻnatilgan, bekor qilib boʻlmaydi'), true);
    }
    if (kind === 'c') { await edit(await this.card(o, cfg.shop, true)); return answer(ans2('Отменить заказ ' + id + '?', 'Buyurtma ' + id + ' bekor qilinsinmi?')); }
    if (kind === 'b') { await edit(await this.card(o, cfg.shop, false)); return answer(''); }
    // доставку закрывает доставщик: в старых сообщениях кнопка «Доставлен» остаётся, но продавцу она не подходит
    if ((kind === 's' && to === 'done' || kind === 'p') && o.mode === 'delivery' && !noWhen(o) && !o.far && o.status === 'ready' && (await this.crActive()).length) {
      await edit(await this.card(o, cfg.shop, false));
      return answer(ans2('Доставленным заказ отмечает доставщик', 'Buyurtmani yetkazilgan deb yetkazuvchi belgilaydi'), true);
    }
    // заказ Базара закрывает покупатель («Получил»): в старых сообщениях кнопка «Выдан» остаётся, но продавцу она не подходит
    if ((kind === 's' && to === 'done' || kind === 'p') && buyerCloses(o)) {
      await edit(await this.card(o, cfg.shop, false));
      return answer(ans2('Заказ закрывает покупатель кнопкой «Получил»', 'Buyurtmani xaridor «Oldim» tugmasi bilan yopadi'), true);
    }
    // «Выдан клиенту» сначала спрашивает, как оплатил клиент (нажатия в старых сообщениях тоже придут сюда); дальняя доставка оплачена заранее
    if (kind === 's' && to === 'done' && o.status === 'ready' && !o.far) { await edit(await this.card(o, cfg.shop, 'pay')); return answer(ans2('Как оплатил покупатель?', 'Xaridor qanday toʻladi?')); }
    if (kind === 'p' && to === 'credit' && !days && o.status === 'ready') { await edit(await this.card(o, cfg.shop, 'days')); return answer(ans2('На сколько дней в долг?', 'Necha kunga qarzga?')); }
    if (kind === 's' || kind === 'p') {
      const pay = kind === 'p' ? (to === 'credit' ? { m: 'credit', days: Number(days) } : { m: to }) : undefined;
      const res = await this.changeStatus(id, kind === 'p' ? 'done' : to, pay, null, { id: cq.from.id, name: whoName(cq.from) });
      if (res.err === 'bad_pay') return answer(ans2('Не получилось: проверьте способ оплаты', 'Boʻlmadi: toʻlov usulini tekshiring'), true);
      if (res.err === 'not_paid') {   // дальняя доставка: без оплаты груз не отправляем
        await edit(await this.card(res.order, cfg.shop, false));
        return answer(ans2('Сначала получите оплату: отметьте её в приложении', 'Avval toʻlovni oling: ilovada belgilang'), true);
      }
      if (res.err === 'use_courier') {   // у заказа Базара доставщиков нет, сюда он не попадает
        await edit(await this.card(res.order, cfg.shop, false));
        return answer(ans2('Доставленным заказ отмечает доставщик', 'Buyurtmani yetkazilgan deb yetkazuvchi belgilaydi'), true);
      }
      if (res.err === 'paid_far') {   // оплаченный заказ дальней доставки не отменяется: в старых сообщениях кнопка «Отменить» могла остаться
        await edit(await this.card(res.order, cfg.shop, false));
        return answer(ans2('Оплата получена, отменить нельзя. Возврат решите с покупателем', 'Toʻlov olingan, bekor qilib boʻlmaydi. Qaytarishni xaridor bilan hal qiling'), true);
      }
      if (res.err === 'buyer_closes' || res.err === 'shipped') {
        await edit(await this.card(res.order, cfg.shop, false));
        return answer(res.err === 'shipped' ? ans2('Заказ уже отправлен со склада, отменить нельзя', 'Buyurtma ombordan joʻnatilgan, bekor qilib boʻlmaydi') : ans2('Заказ закрывает покупатель кнопкой «Получил»', 'Buyurtmani xaridor «Oldim» tugmasi bilan yopadi'), true);
      }
      if (res.err === 'bad_transition') {
        await edit(await this.card(res.order, cfg.shop, false));
        const st0 = stOf(res.order.status, res.order.mode, res.order);
        return answer(ans2('Статус уже другой: ' + st0.name, 'Holat allaqachon boshqa: ' + st0.uz), true);
      }
      if (res.err) return answer(ans2('Не получилось', 'Boʻlmadi'), true);
      await this.afterChange(res.order, res.changed ? 'admin' : null, here);
      if (res.changed && res.ask) await this.askConfirm(res.ask.uid, res.ask.n);
      const st1 = stOf(res.order.status, res.order.mode, res.order);
      return answer(ans2(st1.name, st1.uz));
    }
    return answer('');
  }

  /* --- страница /setup: один раз связывает бота с этим сервером --- */
  async setup(request) {
    if (request.method !== 'POST') {
      return setupPage('<p>Введите код продавца (<code>ADMIN_CODE</code>), который вы задали при установке. Страница подключит бота к этому адресу.</p>'
        + '<form method="post"><p><input type="password" name="code" autocomplete="off" autofocus required style="width:100%"></p><p><button type="submit">Подключить бота</button></p></form>');
    }
    const code = new URLSearchParams(await request.text()).get('code') || '';
    const r = await this.checkCode(code);
    if (r === 'nocode') return setupPage('<p class="bad">На сервере не задан секрет <code>ADMIN_CODE</code>. Задайте его командой <code>npx wrangler secret put ADMIN_CODE</code> и откройте страницу снова.</p>');
    if (r === 'locked') return setupPage('<p class="bad">Слишком много неверных попыток. Подождите час.</p>');
    if (r !== 'ok') return setupPage('<p class="bad">Неверный код.</p><p><a href="/setup">Попробовать ещё раз</a></p>');
    if (!this.env.BOT_TOKEN) return setupPage('<p class="bad">На сервере не задан секрет <code>BOT_TOKEN</code>. Задайте его командой <code>npx wrangler secret put BOT_TOKEN</code> и откройте страницу снова.</p>');

    const steps = [];
    const me = await this.tg('getMe', {});
    steps.push(['Токен бота', me.ok, me.ok ? '@' + me.result.username : me.description]);
    if (me.ok) {
      const hook = await this.tg('setWebhook', { url: this.origin + '/webhook', secret_token: await this.webhookSecret(), allowed_updates: ['message', 'callback_query'], max_connections: 10 });
      steps.push(['Приём сообщений бота', hook.ok, hook.ok ? 'подключён' : hook.description]);
      const menu = await this.tg('setChatMenuButton', { menu_button: { type: 'web_app', text: '🛒 Sarbon', web_app: { url: this.origin + '/' } } });
      steps.push(['Кнопка меню в боте', menu.ok, menu.ok ? 'установлена' : menu.description]);
      const cmds = await this.tg('setMyCommands', { commands: [{ command: 'start', description: 'Открыть Sarbon' }] });
      steps.push(['Команды бота', cmds.ok, cmds.ok ? 'установлены' : cmds.description]);
      // площадка дистрибьюторов: реестр создаётся при первом обращении, имя бота нужно для ссылок на каталоги
      try {
        await hubCall(this.env, '/__/bot', { username: me.result.username });
        const hub = await hubCall(this.env, '/__/ensure', {});
        steps.push(['Площадка продавцов', !!(hub && hub.ok), hub && hub.ok ? 'готова, продавцов: ' + hub.shops : 'не отвечает']);
      } catch (e) {
        steps.push(['Площадка продавцов', false, 'не подключена: проверьте wrangler.toml (привязка HUB) и опубликуйте приложение заново']);
      }
    }
    const allOk = steps.every(s => s[1]);
    return setupPage('<ul>' + steps.map(s => '<li class="' + (s[1] ? 'ok' : 'bad') + '">' + (s[1] ? '✔ ' : '✘ ') + esc(s[0]) + ': ' + esc(s[2]) + '</li>').join('') + '</ul>'
      + (allOk ? '<p>Готово. Теперь откройте бота' + (me.ok ? ' <b>@' + esc(me.result.username) + '</b>' : '') + ' в Telegram и отправьте ему сообщение <code>/admin ВАШ_КОД</code>. После этого заказы будут приходить вам.</p>'
        : '<p class="bad">Не всё получилось. Проверьте токен бота и повторите.</p>'));
  }
}

/* ---------- Площадка: реестр дистрибьюторов, их коды, вход продавцов, заказы клиента по всем компаниям ---------- */
const newRec = (id, name, hash, sum) => ({
  id, name: cleanStr(name, 60) || DEFAULT.shop.name, legal: cleanStr(sum && sum.legal, 80), info: cleanStr(sum && sum.info, 100), infoUz: cleanStr(sum && sum.infoUz, 100), logo: cleanLogoV(sum && sum.logo), on: true, hash: hash || '', since: new Date().toISOString(), sellers: 0,
  items: sum && Number(sum.items) || 0, wait: sum && Number(sum.wait) || 0, cats: sum && Array.isArray(sum.cats) ? sum.cats : [], delivery: !sum || sum.delivery !== false, minOrder: sum && Number(sum.minOrder) || 0,
  regions: cleanRegions(sum && sum.regions), home: cleanRegion(sum && sum.home), cat: cleanCat(sum && sum.cat), bz: cleanCat(sum && sum.cat) === 'bazaar' ? cleanBz(sum && sum.bz) : ''
});
/* Что видит клиент в списке. Код и служебные поля не уходят. */
const pubRec = r => ({ id: r.id, name: r.name, legal: cleanStr(r.legal, 80), info: cleanStr(r.info, 100), infoUz: cleanStr(r.infoUz, 100), logo: cleanLogoV(r.logo), items: r.items, cats: r.cats, delivery: r.delivery, minOrder: r.minOrder, regions: cleanRegions(r.regions), home: cleanRegion(r.home), cat: cleanCat(r.cat), bz: cleanCat(r.cat) === 'bazaar' ? cleanBz(r.bz) : '' });
const newCode = () => randId(4) + '-' + randId(4) + '-' + randId(4);

/* ---------- База магазинов: территории, агенты, записи ---------- */
const MAX_BASE = 5000, MAX_TERR = 100, MAX_AGENTS = 100, BASE_PAGE = 50, MAX_BAZAARS = 30;
const AG_DAY_MAX = 200, AG_LOG_MAX = 3000;   // визитов агента за день; записей в журнале заказов агента за месяц
/* Склад Sarbon: кладовщики, ставка перевозки (сум за 1 кг, платится водителю), предельный вес одного заказа. */
const MAX_WH = 30, WH_RATE_DEF = 500, WH_RATE_MAX = 100000, WH_KG_MAX = 20000;
/* «Как это работает» у базара: первая строка заголовок, дальше шаги. До 9 строк, до 400 знаков в строке и до 1500 всего. */
function cleanHow(v) {
  if (typeof v !== 'string') return '';
  const out = v.replace(/\r/g, '').split('\n').map(x => cleanStr(x, 400)).filter(Boolean).slice(0, 9).join('\n');
  return out.length > 1500 ? out.slice(0, 1500) : out;
}
/* У магазина один основной телефон и до пяти дополнительных номеров (ph): так одна точка заказывает с нескольких номеров. */
const MAX_PH = 5;
/* «Спят»: покупатель заказывал раньше, но не делал заказов SLEEP_DAYS дней и больше. Дата последнего заказа хранится в записи по компаниям: lo = { did: ISO } */
const SLEEP_DAYS = 14, LO_MAX = 40;
const loOf = (b, dids) => { let m = ''; if (b.lo && typeof b.lo === 'object') for (const d in b.lo) if ((!dids || dids.includes(d)) && String(b.lo[d]) > m) m = String(b.lo[d]); return m; };
const PEOPLE_GAP = 600000, PEOPLE_MAX = 1000;
/* «Написать нам»: обращения пользователей к владельцу площадки (ошибка, новая функция, другое). Не больше FB_DAY в день с человека, FB_MAX хранится, текст до FB_LEN знаков. */
const FB_KINDS = ['bug', 'idea', 'other'], FB_DAY = 5, FB_MAX = 300, FB_LEN = 1000, FB_MIN = 5;
const FB_KIND = { bug: ['Ошибка', 'Xato'], idea: ['Новая функция', 'Yangi funksiya'], other: ['Другое', 'Boshqa'] };
const FB_ROLE = { owner: 'Владелец', seller: 'Продавец', courier: 'Доставщик', agent: 'Агент', wh: 'Склад' };
const validFb = id => /^F-[A-Z0-9]{5}$/.test(String(id || ''));
/* Текст обращения: переводы строк сохраняются (не больше двух подряд), лишние пробелы убираются. */
function cleanMsg(v, n) {
  if (typeof v !== 'string') return '';
  return v.replace(/\r/g, '').split('\n').map(x => cleanStr(x, n, true)).join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, n);
}
/* Роли человека для обращения: «Продавец «X», Склад»; без ролей — «Покупатель» (и название магазина, если он заказывал). */
function fbRoleText(it) {
  const parts = (it.roles || []).map(r => FB_ROLE[r.r] ? FB_ROLE[r.r] + (r.n ? ' «' + r.n + '»' : '') : '').filter(Boolean);
  if (!parts.length) parts.push('Покупатель' + (it.shop && it.shop.name ? ' «' + it.shop.name + '»' : ''));
  return parts.join(', ');
}
/* Сообщение владельцу: заголовок на двух языках, текст обращения один раз. */
function fbMessage(it) {
  const who = [it.nm, it.un ? '@' + it.un : '', it.shop && it.shop.phone || ''].filter(Boolean).join(' · ') || 'ID ' + it.uid;
  const k = FB_KIND[it.k] || FB_KIND.other;
  return '📨 Murojaat / Обращение ' + it.id + '\n' + k[1] + ' · ' + k[0] + '\nKimdan / От: ' + who + '\nRol / Роль: ' + fbRoleText(it) + '\n\n' + it.t;
}
/* «Стать продавцом»: заявки. Не больше AP_DAY заявок в день от человека, хранится последние AP_MAX, комментарий до AP_TEXT знаков, причина отказа до AP_WHY. */
const AP_DAY = 3, AP_MAX = 300, AP_TEXT = 500, AP_WHY = 300;
const validAp = id => /^Z-[A-Z0-9]{5}$/.test(String(id || ''));
/* Что видит сам заявитель: без служебных полей. */
const apPub = it => it ? { id: it.id, st: it.st, n: it.n, c: it.c, at: it.at, dt: it.dt || '', why: it.st === 'no' ? (it.why || '') : '' } : null;
/* Сообщение владельцу о новой заявке: заголовок на двух языках, комментарий заявителя один раз. */
function apMessage(it) {
  const who = [it.nm, it.un ? '@' + it.un : ''].filter(Boolean).join(' · ') || 'ID ' + it.uid, cat = SHOP_CAT_NAMES[it.c] || ['', ''];
  return '🆕 Ariza / Заявка ' + it.id + '\nSotuvchi boʻlish / Стать продавцом\nKompaniya / Компания: ' + it.n + '\nKategoriya / Категория: ' + cat[1] + ' · ' + cat[0]
    + '\nTelefon / Телефон: ' + it.ph + '\nHudud / Район: ' + it.rg + '\nKimdan / От: ' + who + (it.t ? '\n\n' + it.t : '')
    + '\n\nIlova: ☰ → Kelganlar → Arizalar · Приложение: ☰ → Входящие → Заявки';
}
const BASE_STATUS = ['new', 'talk', 'refuse'];
/* Тип точки (один на всех дистрибьюторов, ставит агент или владелец): магазин, супермаркет, оптовый покупатель, HoReCa. Пусто — не указан. */
const BASE_TYPES = ['shop', 'super', 'whole', 'horeca'];
const baseTypeName = k => ({ shop: L('Магазин', 'Doʻkon'), super: L('Супермаркет', 'Supermarket'), whole: L('Оптом', 'Ulgurji'), horeca: 'HoReCa' })[k] || '';
/* Ключ для поиска повторов: последние 9 цифр номера (код страны, пробелы и скобки не мешают). */
const phoneKey = p => { const d = String(p || '').replace(/\D/g, ''); return d.length > 9 ? d.slice(-9) : d; };
/* Второй ключ повтора: то же название по тому же адресу (без регистра, пробелов и знаков). Без адреса ключа нет. */
const nameKey = (name, addr) => {
  const n = String(name || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''), a = String(addr || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return n && a ? (n + '|' + a).slice(0, 200) : '';
};
const validAid = a => typeof a === 'string' && /^a[a-z0-9]{3,10}$/.test(a);
const validBid = b => typeof b === 'string' && /^b[a-z0-9]{4,12}$/.test(b);
const validTid = t => typeof t === 'string' && /^t[a-z0-9]{2,8}$/.test(t);
/* Запись магазина для того, кто смотрит: владелец и агент видят всё, дистрибьютор только то, что нужно для звонка и доставки. */
/* Точка магазина: loc — сохранённая (поставил агент или владелец, либо принята от клиента), cloc — то, что прислал клиент в заказе и ждёт подтверждения.
   Дистрибьютор видит только сохранённую точку. */
const locOut = l => l ? { lat: l.lat, lng: l.lng, by: l.by || '' } : null;
const baseOwn = b => { const o = { id: b.id, name: b.name, phone: b.phone, addr: b.addr, terr: b.terr, st: b.st, note: b.note, agent: b.agent, app: !!b.uid, chk: !!b.chk, src: b.src }; if (b.ty) o.ty = b.ty; if (b.ph && b.ph.length) o.ph = b.ph.slice(); if (b.loc) o.loc = locOut(b.loc); if (b.cloc) o.cloc = { lat: b.cloc.lat, lng: b.cloc.lng }; if (b.lm) o.lm = b.lm; if (b.nw) o.nw = true; if (b.pv) o.pv = b.pv; return o; };
const basePub = b => { const o = { id: b.id, name: b.name, phone: b.phone, addr: b.addr, terr: b.terr, app: !!b.uid }; if (b.ty) o.ty = b.ty; if (b.ph && b.ph.length) o.ph = b.ph.slice(); if (b.loc) o.loc = { lat: b.loc.lat, lng: b.loc.lng }; return o; };
/* Клиент прислал точку в заказе: запоминаем как предложение. Если она рядом с уже сохранённой (до 50 м), ничего не меняем. Возвращает, изменилась ли запись. */
function setClientLoc(rec, loc, now) {
  const l = cleanLoc(loc);
  if (!l) return false;
  if (rec.loc && distKm(rec.loc, l) < 0.05) { if (!rec.cloc) return false; delete rec.cloc; return true; }
  if (rec.cloc && distKm(rec.cloc, l) < 0.005) return false;
  rec.cloc = { lat: l.lat, lng: l.lng, t: now };
  return true;
}
const lowName = (a, b) => { const x = a.name.toLowerCase(), y = b.name.toLowerCase(); return x < y ? -1 : x > y ? 1 : 0; };

export class Hub {
  constructor(state, env) {
    this.st = state.storage;
    this.env = env;
    this.origin = '';
    this.ready = false;
  }
  tg(method, payload) { return tgApi(this.env.BOT_TOKEN, method, payload); }
  webhookSecret() { return sha256hex('shop-webhook:' + this.env.BOT_TOKEN); }

  /* --- реестр --- */
  /* Один раз при первом обращении: первый дистрибьютор (то, что бот хранил до площадки) вносится в реестр, а его продавцы становятся владельцами. */
  async ensure() {
    if (this.ready) return;
    if (!(await this.st.get('init'))) {
      const sum = (await shopCall(this.env, MAIN, '/__/summary')).data || {};
      const adm = (await shopCall(this.env, MAIN, '/__/admins')).data;
      const admins = adm && Array.isArray(adm.admins) ? adm.admins.filter(Number.isSafeInteger) : [];
      const rec = newRec(MAIN, sum.name, '', sum);
      rec.sellers = admins.length;
      const upd = { init: 1, dx: [MAIN], ['d:' + MAIN]: rec, owners: admins };
      admins.forEach(uid => { upd['adm:' + uid] = [MAIN]; });
      await this.st.put(upd);
    }
    this.ready = true;
  }
  async getRec(did) { const r = await this.st.get('d:' + did); return r && typeof r === 'object' ? r : null; }
  async allRecs() {
    const idx = (await this.st.get('dx')) || [];
    const map = await this.st.get(idx.map(x => 'd:' + x));
    return idx.map(x => map.get('d:' + x)).filter(Boolean);
  }
  async owners() { const o = await this.st.get('owners'); return Array.isArray(o) ? o : []; }
  async sellsOf(uid) { const a = await this.st.get('adm:' + uid); return Array.isArray(a) ? a : []; }
  async title() { return (await this.st.get('title')) || HUB_TITLE; }
  /* Публичный канал, куда бот выкладывает видео товаров (владелец меняет в приложении). */
  async vch() { return cleanVch(await this.st.get('vch')) || VIDEO_CH; }
  /* Канал и все видео всех продавцов (владелец убирает любое). */
  async videoState() {
    const recs = await this.allRecs();
    const got = await Promise.all(recs.map(async rec => {
      const r = await shopCall(this.env, rec.id, '/__/video-list', {});
      return ((r.data && r.data.items) || []).map(x => ({ did: rec.id, shop: rec.name, id: x.id, name: x.name, uz: x.uz || '', vd: x.vd }));
    }));
    return { ch: await this.vch(), bot: await this.botName(), items: [].concat(...got) };
  }
  async about() { return cleanAbout(await this.st.get('about')).v || ABOUT_EMPTY(); }
  async botName() {
    let b = await this.st.get('bot');
    if (!b) {
      const me = await this.tg('getMe', {});
      if (me.ok && me.result && me.result.username) { b = String(me.result.username); await this.st.put('bot', b); }
    }
    return b || '';
  }
  async link(did) { const b = await this.botName(); return b ? 'https://t.me/' + b + '?start=d_' + did : ''; }
  /* Запись дистрибьютора для владельца: всё, кроме хэша кода. */
  async ownerRec(r) { return Object.assign(pubRec(r), { on: r.on, sellers: r.sellers, since: r.since, own: !!r.hash, link: await this.link(r.id) }); }

  /* --- вход продавцов по коду --- */
  /* Код продавца ищется среди кода владельца (ADMIN_CODE) и кодов дистрибьюторов. Ошибки считаются по человеку: 8 подряд закрывают ввод на час. */
  async tryCode(code, uid) {
    if (!this.env.ADMIN_CODE) return { r: 'nocode' };
    const f = (await this.st.get('fail:' + uid)) || { n: 0, until: 0 };
    if (f.until > Date.now()) return { r: 'locked' };
    const h = await sha256hex('code:' + String(code || ''));
    let did = '', owner = false;
    if (safeEq(h, await sha256hex('code:' + this.env.ADMIN_CODE))) { did = MAIN; owner = true; }
    for (const rec of await this.allRecs()) if (rec.hash && safeEq(h, rec.hash) && !did) did = rec.id;
    if (!did) {
      f.n += 1;
      if (f.n >= 8) { f.n = 0; f.until = Date.now() + 3600 * 1000; }
      await this.st.put('fail:' + uid, f);
      return { r: 'bad' };
    }
    if (f.n || f.until) await this.st.delete('fail:' + uid);
    const had = (await this.sellsOf(uid)).includes(did), hadOwner = (await this.owners()).includes(uid);
    const res = await shopCall(this.env, did, '/__/admin-add', { uid });
    if (!res.ok || !res.data) return { r: 'error' };
    await this.setSeller(uid, did, true, res.data.admins);
    if (owner) {
      const own = await this.owners();
      if (!own.includes(uid)) { own.push(uid); await this.st.put('owners', own); }
    }
    // fresh: этот человек вошёл по коду впервые (стал продавцом или владельцем), а не повторил команду
    return { r: 'ok', did, owner, fresh: !had || (owner && !hadOwner) };
  }
  /* Запоминает, у каких дистрибьюторов человек продавец, и сколько продавцов у дистрибьютора. */
  async setSeller(uid, did, on, admins) {
    const list = await this.sellsOf(uid);
    const has = list.includes(did);
    if (on && !has) await this.st.put('adm:' + uid, list.concat([did]));
    if (!on && has) { const rest = list.filter(x => x !== did); if (rest.length) await this.st.put('adm:' + uid, rest); else await this.st.delete('adm:' + uid); }
    const rec = await this.getRec(did);
    if (rec && Array.isArray(admins)) { rec.sellers = admins.length; await this.st.put('d:' + did, rec); }
  }

  /* --- маршрутизация --- */
  async fetch(request) {
    const url = new URL(request.url);
    this.origin = url.origin;
    const path = url.pathname, method = request.method;
    try {
      // адрес сайта нужен рассылкам по расписанию: там нет запроса, из которого его можно взять
      if (!this.originSaved && /^https:\/\/(?!internal)/.test(this.origin)) {
        this.originSaved = true;
        if ((await this.st.get('origin')) !== this.origin) await this.st.put('origin', this.origin);
      }
      if (path === '/webhook' && method === 'POST') return await this.webhook(request);
      await this.ensure();
      if (path.startsWith('/__/')) return await this.internal(request, path);
      if (path === '/api/shops' && method === 'GET') return await this.publicList(request);
      if (path.startsWith('/api/hub/')) return await this.api(request, path, method);
      return json({ error: 'not_found' }, 404);
    } catch (e) {
      console.error('hub error', path, e && e.stack || e);
      return json({ error: 'server' }, 500);
    }
  }
  async readBody(request, limit) {
    const text = await request.text();
    if (text.length > limit) return { err: 413 };
    try { return { body: JSON.parse(text || 'null') }; } catch (e) { return { err: 400 }; }
  }

  /* Запросы от дистрибьюторов: новое название и каталог, новый заказ клиента. */
  async internal(request, path) {
    if (request.method !== 'POST') return json({ error: 'not_found' }, 404);
    const r = await this.readBody(request, 20000);
    const b = r.body && typeof r.body === 'object' ? r.body : {};
    if (path === '/__/ensure') return json({ ok: true, shops: ((await this.st.get('dx')) || []).length });
    if (path === '/__/morning') {
      // запуск по расписанию: каждому включённому дистрибьютору напоминание о просрочке
      await this.ensure();
      const origin = (await this.st.get('origin')) || '';
      let sent = 0, shops = 0;
      try { await this.popBuild(); } catch (e) { console.error('pop build failed', e && e.message || e); }
      for (const rec of await this.allRecs()) {
        if (!rec.on) continue;
        try { const r = await shopCall(this.env, rec.id, '/__/morning', { origin }); shops++; sent += (r.data && r.data.sent) || 0; }
        catch (e) { console.error('morning shop failed', rec.id, e && e.message || e); }
      }
      return json({ ok: true, shops, sent });
    }
    if (path === '/__/video-edit') return json(validDid(b.did) && (await this.getRec(b.did)) ? await this.videoEdit(b.did, b.edits) : { done: 0, failed: 0 });
    if (path === '/__/bot') { if (typeof b.username === 'string' && /^[A-Za-z0-9_]{3,64}$/.test(b.username)) await this.st.put('bot', b.username); return json({ ok: true }); }
    if (path === '/__/sync') {
      const rec = validDid(b.did) ? await this.getRec(b.did) : null;
      if (!rec || !b.summary || typeof b.summary !== 'object') return json({ ok: false });
      const s = b.summary;
      rec.name = cleanStr(s.name, 60) || rec.name;
      rec.legal = cleanStr(s.legal, 80);
      rec.info = cleanStr(s.info, 100);
      rec.infoUz = cleanStr(s.infoUz, 100);
      rec.logo = cleanLogoV(s.logo);
      rec.items = Math.max(0, Math.min(MAX_ITEMS, Math.round(Number(s.items) || 0)));
      rec.wait = Math.max(0, Math.min(MAX_ITEMS, Math.round(Number(s.wait) || 0)));
      rec.cats = (Array.isArray(s.cats) ? s.cats : []).slice(0, 6).map(c => ({ name: cleanStr(c && c.name, 40), uz: cleanStr(c && c.uz, 40) })).filter(c => c.name);
      rec.delivery = s.delivery !== false;
      rec.minOrder = Math.max(0, Math.round(Number(s.minOrder) || 0));
      rec.regions = cleanRegions(s.regions);
      rec.home = cleanRegion(s.home);
      rec.cat = cleanCat(s.cat);
      rec.bz = rec.cat === 'bazaar' ? cleanBz(s.bz) : '';
      await this.st.put('d:' + rec.id, rec);
      return json({ ok: true });
    }
    if (path === '/__/is-owner') return json({ owner: (await this.owners()).includes(Number(b.uid)) });
    if (path === '/__/bz-has') return json({ ok: (await this.bazaars()).some(x => x.id === b.id) });
    if (path === '/__/mod-notify') {
      // продавец отправил товары на проверку: владельцам уходит одно сообщение на отправку
      const n = Math.round(Number(b.n));
      if (!validDid(b.did) || !(n > 0)) return json({ ok: false });
      const rec = await this.getRec(b.did), origin = /^https:\/\/(?!internal)/.test(b.origin || '') ? b.origin : '';
      const text = biL(() => (rec ? rec.name : b.did) + L(': на проверке ' + ruTovar(n), ': tekshiruvda ' + n + ' ta mahsulot'));
      for (const oid of await this.owners()) {
        try { await this.tg('sendMessage', Object.assign({ chat_id: oid, text }, origin ? { reply_markup: openBtn(origin, btn2('Tekshirish', 'Проверить'), origin + '/?v=review') } : {})); }
        catch (e) { console.error('mod notify send failed', e && e.message || e); }
      }
      return json({ ok: true });
    }
    if (path === '/__/comm-notify') {
      // оплата комиссии: ev «new» — владельцам уходит сообщение с кнопками, ev «done» — те же сообщения получают итог и теряют кнопки
      if (!validDid(b.did) || !b.p || typeof b.p !== 'object' || !validId(b.p.id)) return json({ ok: false });
      const rec = await this.getRec(b.did), origin = /^https:\/\/(?!internal)/.test(b.origin || '') ? b.origin : '';
      const name = rec ? rec.name : b.did, due = Number(b.due) || 0;
      const open = origin ? openBtn(origin, btn2('Komissiya', 'Комиссия'), origin + '/?v=comm').inline_keyboard : [];
      if (b.ev === 'new') {
        const text = commOwnerText(name, b.p, due, '', '');
        const cb = to => 'cp:' + b.did + ':' + b.p.id + ':' + to;
        const kb = { inline_keyboard: [[{ text: btn2('✅ Qabul qildim', '✅ Получил'), callback_data: cb('ok') }, { text: btn2('❌ Kelmadi', '❌ Не получил'), callback_data: cb('no') }]].concat(open) };
        const ms = [];
        for (const oid of await this.owners()) {
          try {
            const r = await this.tg('sendMessage', { chat_id: oid, text, reply_markup: kb });
            if (r && r.ok && r.result) ms.push({ chat_id: oid, message_id: r.result.message_id });
          } catch (e) { console.error('comm notify send failed', e && e.message || e); }
        }
        return json({ ok: true, ms });
      }
      if (b.ev === 'done' && Array.isArray(b.ms)) {
        const text = commOwnerText(name, b.p, due, String(b.act || ''), cleanStr(b.by, 40));
        for (const m of b.ms.slice(0, 20)) {
          if (!m || !Number.isSafeInteger(Number(m.chat_id)) || !Number.isSafeInteger(Number(m.message_id))) continue;
          try { await this.tg('editMessageText', { chat_id: m.chat_id, message_id: m.message_id, text, reply_markup: { inline_keyboard: open } }); }
          catch (e) { console.error('comm notify edit failed', e && e.message || e); }
        }
        return json({ ok: true });
      }
      return json({ ok: false });
    }
    if (path === '/__/sale-buyer') return await this.saleBuyer(b);
    if (path === '/__/agent-ordered') return json(await this.agentOrdered(b));
    // компания, где у агента есть записи о принятых деньгах: её видно в «План и итоги» и без заказов
    if (path === '/__/agent-cash-at') {
      const k = String(b.k || '');
      if (!AGK_RE.test(k) || !validDid(b.did)) return json({ error: 'bad_request' }, 400);
      const list = (await this.st.get('agcd:' + k)) || [];
      if (!list.includes(b.did)) await this.st.put('agcd:' + k, list.concat([b.did]).slice(-50));
      return json({ ok: true });
    }
    // новые точки своих агентов продавца: список и «Принять» (ks — номера его агентов 'u<аккаунт>')
    if (path === '/__/agent-points' || path === '/__/point-ok') {
      const ks = (Array.isArray(b.ks) ? b.ks : []).filter(k => typeof k === 'string' && /^u\d{1,15}$/.test(k)).slice(0, 200);
      if (path === '/__/agent-points') return json({ items: ks.length ? await this.pointsWaiting(ks) : [], terrs: (await this.terrs()).map(t => ({ id: t.id, name: t.name })) });
      if (!validBid(b.bid) || !ks.length) return json({ error: 'bad_request' }, 400);
      const r = await this.pointOk(b.bid, ks);
      return json(r.err ? { error: r.err } : { item: baseOwn(r.item) });
    }
    if (path === '/__/agent-log') {
      const k = String(b.k || ''), mon = String(b.mon || '');
      if (!/^(a[a-z0-9]{3,10}|[ou]\d{1,15})$/.test(k) || !/^\d{4}-\d{2}$/.test(mon) || !validDid(b.d)) return json({ error: 'bad_request' }, 400);
      const out = { items: ((await this.st.get('ao:' + k + ':' + mon)) || []).filter(x => x.d === b.d) };
      // цели с «где»: магазину нужен район покупателя у каждого заказа, визиты по районам и названия районов
      const vq = {};
      if (b.vq && typeof b.vq === 'object') for (const g of AG_KX_WRV) {
        const q = b.vq[g];
        if (!q || typeof q !== 'object') continue;
        vq[g] = {};
        if (Array.isArray(q.wr) && q.wr.length && q.wr.every(validTid)) vq[g].wr = q.wr.slice(0, AG_WR_MAX);
        if (Array.isArray(q.ws)) vq[g].ws = q.ws.filter(w => Array.isArray(w) && validDay(w[0]) && validDay(w[1])).slice(0, 31);
      }
      if (b.tr) { const tr = await this.buyerTerr(out.items.map(x => x.b)); out.items = out.items.map(x => tr.has(x.b) ? Object.assign({}, x, { tr: tr.get(x.b) }) : x); }
      if (b.acts) Object.assign(out, await this.agentActs(k, mon, vq));
      if (Array.isArray(b.tn)) out.tn = await this.terrNames(b.tn.filter(validTid).slice(0, 200));
      return json(out);
    }
    if (path === '/__/ordered') {
      const uid = Number(b.uid);
      if (!validDid(b.did) || !Number.isSafeInteger(uid)) return json({ ok: false });
      const list = await this.userShops(uid, b.did);
      if (!list.includes(b.did)) await this.st.put('u:' + uid, list.concat([b.did]));
      // магазин оформил заказ: если его ещё нет в общей базе, он добавляется с данными из заказа
      let rk = [];
      try { rk = (await this.baseTouch(uid, b.prof, undefined, b.did)) || []; } catch (e) { console.error('base touch failed', e && e.message || e); }
      try { const bid = await this.st.get('bu:' + uid); if (bid) await this.markLo(bid, b.did); } catch (e) { console.error('last order failed', e && e.message || e); }
      return json({ ok: true, rk });
    }
    if (path === '/__/bought') {
      // продажа на месте: у покупателя из базы обновляется дата последнего заказа у этой компании; товар отдан — новая точка принимается сама
      if (!validBid(b.bid) || !validDid(b.did)) return json({ ok: false });
      await this.markLo(b.bid, b.did);
      await this.pointOk(b.bid, null, true);
      return json({ ok: true });
    }
    if (path === '/__/point-got') {
      // компания выдала заказ: новая точка агента («Ждёт проверки») принимается сама — покупатель настоящий
      let bid = validBid(b.bid) ? b.bid : '';
      const uid = Number(b.uid);
      if (!bid && Number.isSafeInteger(uid) && uid > 0) bid = (await this.st.get('bu:' + uid)) || '';
      if (!bid) return json({ ok: false });
      const r = await this.pointOk(bid, null, true);
      return json({ ok: !r.err });
    }
    if (path === '/__/types') {
      // типы точек для выгрузки клиентов дистрибьютора: номер аккаунта -> тип (пусто, если не указан или магазина нет в базе)
      const uids = (Array.isArray(b.uids) ? b.uids : []).slice(0, 5000).map(Number).filter(Number.isSafeInteger);
      const bu = await this.getMany(uids.map(u => 'bu:' + u));
      const recs = await this.getMany([...new Set([...bu.values()])].map(id => 'b:' + id));
      const ty = {};
      uids.forEach(u => { const r = recs.get('b:' + bu.get('bu:' + u)); if (r && r.ty) ty[u] = r.ty; });
      return json({ ty });
    }
    if (path === '/__/uterr') {
      // район или город покупателя для фильтра заказов у продавца: аккаунт -> название района (заметки, статус и агент наружу не уходят)
      const uids = (Array.isArray(b.uids) ? b.uids : []).slice(0, 5000).map(Number).filter(Number.isSafeInteger);
      const bu = await this.getMany(uids.map(u => 'bu:' + u));
      const recs = await this.getMany([...new Set([...bu.values()])].map(id => 'b:' + id));
      const terrs = await this.terrs(), tn = {};
      uids.forEach(u => { const r = recs.get('b:' + bu.get('bu:' + u)); const t = r && r.terr && terrs.find(x => x.id === r.terr); if (t) tn[u] = t.name; });
      return json({ tn });
    }
    if (path === '/__/bnfix') {
      // компания поправила название магазина в карточке покупателя, а в «Покупателях» его ещё никто не проверял: там берём её название (одно имя везде)
      if (!validDid(b.did) || !b.map || typeof b.map !== 'object') return json({ ok: false });
      let n = 0;
      for (const k of Object.keys(b.map).slice(0, 200)) {
        const u = Number(k), name = cleanStr(typeof b.map[k] === 'string' ? b.map[k] : '', 60);
        if (!Number.isSafeInteger(u) || name.length < 2) continue;
        const bid = await this.st.get('bu:' + u), rec = bid ? await this.st.get('b:' + bid) : null;
        if (!rec || rec.chk || rec.name === name) continue;
        const shops = await this.userShops(u);
        if (!shops.includes(b.did) && !(rec.lo && rec.lo[b.did])) continue;   // только компания, где он покупал
        const was = this.idxOf(rec), next = Object.assign({}, rec, { name, upd: new Date().toISOString(), ver: (Number(rec.ver) || 0) + 1 });
        if (await this.findDup([], name, next.addr, rec.id)) continue;   // такое название с этим адресом уже у другого магазина
        const now = this.idxOf(next), del = Object.keys(was).filter(x => !(x in now));
        await this.st.put(Object.assign({ ['b:' + rec.id]: next }, now));
        if (del.length) await this.st.delete(del);
        await this.bnPush(next);
        n++;
      }
      return json({ ok: true, n });
    }
    if (path === '/__/shopinfo') {
      // данные магазина из общей базы для карточки заказа у доставщика и продавца: аккаунт -> название, номера, адрес, сохранённая точка
      const uids = (Array.isArray(b.uids) ? b.uids : []).slice(0, 200).map(Number).filter(Number.isSafeInteger);
      const bu = await this.getMany(uids.map(u => 'bu:' + u));
      const recs = await this.getMany([...new Set([...bu.values()])].map(id => 'b:' + id));
      const info = {}, terrs = await this.terrs();
      uids.forEach(u => {
        const r = recs.get('b:' + bu.get('bu:' + u));
        if (!r) return;
        const x = { name: r.name, phone: r.phone };
        if (r.chk) x.chk = 1;   // название проверил владелец или агент: оно главное везде
        if (r.ph && r.ph.length) x.ph = r.ph.slice();
        if (r.addr) x.addr = r.addr;
        const tn = r.terr && (terrs.find(t => t.id === r.terr) || {}).name;
        if (tn) x.terr = tn;   // район или город из базы (для накладной); заметки, статус и агент наружу не уходят
        if (r.ty) x.ty = r.ty;
        if (r.loc) x.loc = { lat: r.loc.lat, lng: r.loc.lng };
        info[u] = x;
      });
      return json({ info });
    }
    if (path === '/__/profile') {
      // магазин заполнил профиль у дистрибьютора: заносим в общую базу, если его там ещё нет
      const uid = Number(b.uid);
      if (!validDid(b.did) || !Number.isSafeInteger(uid)) return json({ ok: false });
      let rk = [];
      try { rk = (await this.baseTouch(uid, b.prof, 'profile', b.did)) || []; } catch (e) { console.error('base touch failed', e && e.message || e); }
      return json({ ok: true, rk });
    }
    return json({ error: 'not_found' }, 404);
  }
  /* У каких дистрибьюторов у человека есть заказы. Кто заказывал до площадки, найдётся у первого: это проверяется один раз. */
  async userShops(uid, skip) {
    const have = await this.st.get('u:' + uid);
    if (Array.isArray(have)) return have;
    let list = [];
    if (skip !== MAIN) {
      const r = await shopCall(this.env, MAIN, '/__/my-orders', { uid });
      if (r.data && Array.isArray(r.data.orders) && r.data.orders.length) list = [MAIN];
    }
    await this.st.put('u:' + uid, list);
    return list;
  }

  /* --- территории, агенты, база магазинов --- */
  async getMany(keys) {
    const out = new Map();
    for (let i = 0; i < keys.length; i += 100) {
      const part = await this.st.get(keys.slice(i, i + 100));
      part.forEach((v, k) => out.set(k, v));
    }
    return out;
  }
  async terrs() { const t = await this.st.get('terr'); return Array.isArray(t) ? t : []; }
  /* Базары категории «Базары»: [{id,name,uz}], ведёт владелец; пустое название на одном из языков показывается языком другого. */
  async bazaars() { const t = await this.st.get('bz'); return Array.isArray(t) ? t : []; }
  async allAgents() {
    const idx = (await this.st.get('ax')) || [];
    if (!idx.length) return [];
    const map = await this.st.get(idx.map(x => 'a:' + x));
    return idx.map(x => map.get('a:' + x)).filter(Boolean);
  }
  /* Агент, который вошёл по коду с этого аккаунта. Новый код отключает прежний аккаунт. */
  async agentOf(uid) {
    const aid = await this.st.get('agu:' + uid);
    const a = aid ? await this.st.get('a:' + aid) : null;
    return a && a.on && a.uid === uid ? a : null;
  }
  async agentLink(id) { const b = await this.botName(); return b ? 'https://t.me/' + b + '?start=a_' + id : ''; }
  /* Склад Sarbon: кладовщики [{id,name,on,hash,since,uid,bz}] (bz: свой базар или '' — все базары), вход по коду «/sklad КОД». */
  async allWh() {
    const idx = (await this.st.get('wx')) || [];
    if (!idx.length) return [];
    const map = await this.st.get(idx.map(x => 'w:' + x));
    return idx.map(x => map.get('w:' + x)).filter(Boolean);
  }
  async whOf(uid) {
    const wid = await this.st.get('wu:' + uid);
    const w = wid ? await this.st.get('w:' + wid) : null;
    return w && w.on && w.uid === uid ? w : null;
  }
  /* Ставка перевозки, сум за 1 кг: её платит покупатель водителю. */
  async whRate() { const r = await this.st.get('whrate'); return Number.isInteger(r) && r >= 0 && r <= WH_RATE_MAX ? r : WH_RATE_DEF; }
  /* Реестр людей: кто открывал приложение или писал боту (имя, логин, первый и последний заход). Роли здесь не хранятся: они считаются при показе списка.
     Запись обновляется не чаще раза в 10 минут на человека, чтобы каждый запрос не писал в хранилище. */
  async touchPerson(u) {
    try {
      if (!u || !Number.isInteger(u.id) || u.id <= 0) return;
      const now = Date.now();
      if (!this.pseen) this.pseen = new Map();
      if (now - (this.pseen.get(u.id) || 0) < PEOPLE_GAP) return;
      if (this.pseen.size > 5000) this.pseen.clear();
      this.pseen.set(u.id, now);
      const nm = whoName(u), un = cleanStr(u.username || '', 40), iso = new Date(now).toISOString();
      const cur = await this.st.get('pp:' + u.id);
      if (cur && cur.nm === nm && cur.un === un && now - Date.parse(cur.last) < PEOPLE_GAP) return;
      await this.st.put('pp:' + u.id, { id: u.id, nm, un, first: cur && cur.first ? cur.first : iso, last: iso });
    } catch (e) { console.error('touchPerson failed', e && e.message || e); }
  }
  /* Список для владельца: все, кто заходил, плюс держатели ролей, которых ещё не видели после появления списка. Самые свежие первыми. */
  async peopleSeen() {
    const rec = new Map();
    const row = (id) => { let r = rec.get(id); if (!r) { r = { id, nm: '', un: '', first: '', last: '', roles: [], shop: null }; rec.set(id, r); } return r; };
    for (const v of (await this.st.list({ prefix: 'pp:' })).values()) if (v && v.id) Object.assign(row(v.id), { nm: v.nm || '', un: v.un || '', first: v.first || '', last: v.last || '' });
    const recs = new Map((await this.allRecs()).map(r => [r.id, r.name]));
    const uidOf = k => Number(String(k).slice(String(k).indexOf(':') + 1));
    for (const id of await this.owners()) row(id).roles.push({ r: 'owner' });
    for (const [k, list] of (await this.st.list({ prefix: 'adm:' })).entries()) for (const did of Array.isArray(list) ? list : []) row(uidOf(k)).roles.push({ r: 'seller', n: recs.get(did) || did });
    for (const [k, list] of (await this.st.list({ prefix: 'dls:' })).entries()) for (const did of Array.isArray(list) ? list : []) if (recs.has(did)) row(uidOf(k)).roles.push({ r: 'courier', n: recs.get(did) });
    const ags = new Map((await this.allAgents()).map(a => [a.id, a]));
    for (const a of ags.values()) if (a.on && a.uid) row(a.uid).roles.push({ r: 'agent', n: a.name });
    for (const w of await this.allWh()) if (w.on && w.uid) row(w.uid).roles.push({ r: 'wh', n: w.name });
    for (const b of (await this.st.list({ prefix: 'b:' })).values()) if (b && b.uid) row(b.uid).shop = { name: b.name || '', phone: b.phone || '' };
    const all = [...rec.values()].filter(x => Number.isInteger(x.id) && x.id > 0);
    all.sort((a, b) => String(b.last).localeCompare(String(a.last)) || a.id - b.id);
    return { people: all.slice(0, PEOPLE_MAX), total: all.length, max: PEOPLE_MAX };
  }
  /* ---------- «Написать нам»: обращения к владельцу ----------
     fb:<id> — обращение, fbx — номера (свежие первыми, не больше FB_MAX), fbn — сколько ещё не решено (число на значке владельца),
     fbr:<uid> — сколько обращений человек отправил сегодня. */
  async fbRoles(uid) {
    const roles = [];
    if ((await this.owners()).includes(uid)) roles.push({ r: 'owner' });
    const recs = new Map((await this.allRecs()).map(r => [r.id, r.name]));
    for (const did of await this.sellsOf(uid)) roles.push({ r: 'seller', n: recs.get(did) || did });
    for (const did of (await this.st.get('dls:' + uid)) || []) if (recs.has(did)) roles.push({ r: 'courier', n: recs.get(did) });
    const ag = await this.agentOf(uid);
    if (ag) roles.push({ r: 'agent', n: ag.name });
    for (const x of await this.sagOf(uid)) roles.push({ r: 'agent', n: x.cn });
    const w = await this.whOf(uid);
    if (w) roles.push({ r: 'wh', n: w.name });
    return roles.slice(0, 6);
  }
  async fbItems() {
    const idx = (await this.st.get('fbx')) || [];
    if (!idx.length) return [];
    const map = await this.getMany(idx.map(x => 'fb:' + x));
    return idx.map(x => map.get('fb:' + x)).filter(Boolean);
  }
  /* Пересчёт «не решено» по списку: число на значке не может разойтись с самим списком. */
  async fbRecount(items) {
    const n = (items || await this.fbItems()).filter(x => x.st === 'new').length;
    if ((await this.st.get('fbn')) !== n) await this.st.put('fbn', n);
    return n;
  }
  async feedbackAdd(user, body) {
    const kind = FB_KINDS.includes(body && body.kind) ? body.kind : '';
    const text = cleanMsg(body && body.text, FB_LEN);
    if (!kind) return { err: 'bad_kind' };
    if (text.length < FB_MIN) return { err: 'short' };
    const uid = user.id, now = new Date().toISOString(), day = dayOf(now);
    const lim = await this.st.get('fbr:' + uid);
    const n = lim && lim.d === day ? Number(lim.n) || 0 : 0;
    if (n >= FB_DAY) return { err: 'limit' };
    let id;
    do { id = 'F-' + randId(5); } while (await this.st.get('fb:' + id));
    const item = { id, uid, nm: whoName(user), un: cleanStr(user.username || '', 40), roles: await this.fbRoles(uid), k: kind, t: text, at: now, st: 'new' };
    const bid = await this.st.get('bu:' + uid), br = bid ? await this.st.get('b:' + bid) : null;
    if (br && (br.name || br.phone)) item.shop = { name: cleanStr(br.name || '', 60), phone: cleanStr(String(br.phone || ''), 30) };
    const idx = (await this.st.get('fbx')) || [];
    idx.unshift(id);
    const drop = idx.splice(FB_MAX);
    await this.st.put({ ['fb:' + id]: item, fbx: idx, ['fbr:' + uid]: { d: day, n: n + 1 } });
    for (const d of drop) await this.st.delete('fb:' + d);
    await this.fbRecount();
    await this.notifyOwners(fbMessage(item));
    return { item };
  }
  /* Владелец: список обращений (GET) и отметка «Решено» или «Вернуть в новые» (POST done). */
  async adminFeedback(request, path, method, user) {
    if (path === '/api/hub/admin/feedback' && method === 'GET') {
      const items = await this.fbItems();
      return json({ items, n: await this.fbRecount(items), max: FB_MAX });
    }
    if (path === '/api/hub/admin/feedback/done' && method === 'POST') {
      const r = await this.readBody(request, 500);
      const b = r.body && typeof r.body === 'object' ? r.body : null;
      if (r.err || !b || !validFb(b.id) || typeof b.done !== 'boolean') return json({ error: 'bad_request' }, 400);
      const it = await this.st.get('fb:' + b.id);
      if (!it) return json({ error: 'not_found' }, 404);
      if (b.done && it.st !== 'done') { it.st = 'done'; it.dt = new Date().toISOString(); it.db = whoName(user); }
      else if (!b.done && it.st === 'done') { it.st = 'new'; delete it.dt; delete it.db; }
      await this.st.put('fb:' + it.id, it);
      return json({ item: it, n: await this.fbRecount() });
    }
    return null;
  }
  /* Сообщение всем владельцам площадки (кроме самого человека, если он владелец). */
  async notifyOwners(text, exceptUid, markup) {
    if (!this.env.BOT_TOKEN) return;
    for (const o of await this.owners()) {
      if (o === exceptUid) continue;
      try { await this.tg('sendMessage', markup ? { chat_id: o, text, reply_markup: markup } : { chat_id: o, text }); } catch (e) { console.error('owner notify failed', e && e.message || e); }
    }
  }
  /* ---------- «Стать продавцом»: заявки ----------
     ap:<id> — заявка, apx — номера (свежие первыми, не больше AP_MAX), apn — сколько ждут решения (число на значке владельца),
     apu:<uid> — последняя заявка человека, apr:<uid> — сколько заявок человек подал сегодня.
     Заявка: n название компании, c категория, ph телефон, rg район или город, t комментарий, st new | ok | no, why причина отказа, did номер созданного продавца. */
  async apItems() {
    const idx = (await this.st.get('apx')) || [];
    if (!idx.length) return [];
    const map = await this.getMany(idx.map(x => 'ap:' + x));
    return idx.map(x => map.get('ap:' + x)).filter(Boolean);
  }
  /* Пересчёт «ждут решения» по списку: число на значке не может разойтись с самим списком. */
  async apRecount(items) {
    const n = (items || await this.apItems()).filter(x => x.st === 'new').length;
    if ((await this.st.get('apn')) !== n) await this.st.put('apn', n);
    return n;
  }
  /* Что видит человек про свою заявку. Одобренная, но не введённая код заявка остаётся «одобрена» (пока продавец не удалён). */
  async applyState(uid) {
    const seller = (await this.sellsOf(uid)).length > 0 || (await this.owners()).includes(uid);
    const id = await this.st.get('apu:' + uid);
    let it = id ? await this.st.get('ap:' + id) : null;
    if (it && it.st === 'ok' && it.did && !(await this.getRec(it.did))) it = null;   // продавца потом удалили: можно подать новую заявку
    const bid = await this.st.get('bu:' + uid), br = bid ? await this.st.get('b:' + bid) : null;
    return { seller, item: apPub(it), phone: br && br.phone ? cleanStr(String(br.phone), 30) : '' };
  }
  async applyAdd(user, body) {
    const uid = user.id;
    if ((await this.sellsOf(uid)).length || (await this.owners()).includes(uid)) return { err: 'already_seller' };
    const n = cleanStr(body && body.name, 60), c = cleanCat(body && body.cat), ph = cleanStr(String((body && body.phone) || ''), 30);
    const rg = cleanStr(body && body.region, 60), t = cleanMsg(body && body.text, AP_TEXT);
    if (n.length < 2) return { err: 'bad_name' };
    if (!c) return { err: 'bad_cat' };
    if (!phoneOk(ph)) return { err: 'bad_phone' };
    if (rg.length < 2) return { err: 'bad_region' };
    const lastId = await this.st.get('apu:' + uid), last = lastId ? await this.st.get('ap:' + lastId) : null;
    if (last && last.st === 'new') return { err: 'pending' };
    if (last && last.st === 'ok' && last.did && await this.getRec(last.did)) return { err: 'approved' };
    const now = new Date().toISOString(), day = dayOf(now);
    const lim = await this.st.get('apr:' + uid), cnt = lim && lim.d === day ? Number(lim.n) || 0 : 0;
    if (cnt >= AP_DAY) return { err: 'limit' };
    let id;
    do { id = 'Z-' + randId(5); } while (await this.st.get('ap:' + id));
    const item = { id, uid, nm: whoName(user), un: cleanStr(user.username || '', 40), roles: await this.fbRoles(uid), n, c, ph, rg, t, at: now, st: 'new' };
    const idx = (await this.st.get('apx')) || [];
    idx.unshift(id);
    const drop = idx.splice(AP_MAX);
    await this.st.put({ ['ap:' + id]: item, apx: idx, ['apu:' + uid]: id, ['apr:' + uid]: { d: day, n: cnt + 1 } });
    for (const d of drop) await this.st.delete('ap:' + d);
    await this.apRecount();
    await this.notifyOwners(apMessage(item), 0, openBtn(this.origin, btn2('Ilovani ochish', 'Открыть приложение'), this.origin + '/?v=owner&t=ap'));
    return { item };
  }
  /* Владелец: список заявок (GET) и решение (POST decide): одобрить создаёт продавца с новым кодом и присылает код заявителю, отклонить требует причину. */
  async adminApply(request, path, method, user) {
    if (path === '/api/hub/admin/apply' && method === 'GET') {
      const items = await this.apItems();
      return json({ items, n: await this.apRecount(items), max: AP_MAX });
    }
    if (path === '/api/hub/admin/apply/decide' && method === 'POST') {
      const r = await this.readBody(request, 2000);
      const b = r.body && typeof r.body === 'object' ? r.body : null;
      if (r.err || !b || !validAp(b.id) || typeof b.ok !== 'boolean') return json({ error: 'bad_request' }, 400);
      const it = await this.st.get('ap:' + b.id);
      if (!it) return json({ error: 'not_found' }, 404);
      if (it.st !== 'new' || it.busy) return json({ error: 'done', item: it, n: await this.apRecount() }, 409);
      const now = new Date().toISOString();
      if (!b.ok) {
        const why = cleanMsg(b.why, AP_WHY);
        if (why.length < 2) return json({ error: 'need_reason' }, 400);
        it.st = 'no'; it.why = why; it.dt = now; it.db = whoName(user);
        await this.st.put('ap:' + it.id, it);
        const sent = await this.apTell(it, biL(() => L('❌ Заявка «' + it.n + '» отклонена.\nПричина: ' + why + '\n\nИсправьте это и подайте новую заявку: ☰ → «Стать продавцом».',
          '❌ «' + it.n + '» arizasi rad etildi.\nSababi: ' + why + '\n\nUni tuzatib, yangi ariza yuboring: ☰ → «Sotuvchi boʻlish».')));
        return json({ item: it, n: await this.apRecount(), sent });
      }
      // одобрить: пока создаётся продавец, повторное нажатие не создаст второго
      it.busy = true;
      await this.st.put('ap:' + it.id, it);
      let made = null, status = 500, fail = 'server';
      try {
        const res = await this.createShop({ name: it.n, cat: it.c });
        const data = await res.json().catch(() => null);
        if (res.ok && data && data.shop && data.code) made = data;
        else { status = res.status || 500; fail = data && data.error || 'server'; }
      } catch (e) { console.error('apply approve failed', e && e.stack || e); }
      delete it.busy;
      if (!made) { await this.st.put('ap:' + it.id, it); return json({ error: fail }, status); }
      it.st = 'ok'; it.did = made.shop.id; it.dt = now; it.db = whoName(user);
      await this.st.put('ap:' + it.id, it);
      const sent = await this.apTell(it, biL(() => L('✅ Заявка одобрена: компания «' + it.n + '» добавлена на площадку.\n\nВаш код:\n' + made.code
        + '\n\nОткройте приложение: ☰ → «Стать продавцом» → «У меня уже есть код», вставьте код и нажмите «Войти как продавец». Код личный, никому его не показывайте.',
        '✅ Ariza maʼqullandi: «' + it.n + '» kompaniyasi platformaga qoʻshildi.\n\nSizning kodingiz:\n' + made.code
        + '\n\nIlovani oching: ☰ → «Sotuvchi boʻlish» → «Menda kod bor», kodni qoʻying va «Sotuvchi sifatida kirish» tugmasini bosing. Kod shaxsiy, uni hech kimga koʻrsatmang.')));
      return json({ item: it, n: await this.apRecount(), sent, code: made.code, shop: made.shop });
    }
    return null;
  }
  /* Сообщение заявителю в бот с кнопкой «Открыть приложение». Возвращает true, если Telegram принял. */
  async apTell(it, text) {
    if (!this.env.BOT_TOKEN) return false;
    try {
      const r = await this.tg('sendMessage', { chat_id: it.uid, text, reply_markup: openBtn(this.origin, btn2('Ilovani ochish', 'Открыть приложение'), this.origin + '/?v=become') });
      return !!(r && r.ok);
    } catch (e) { console.error('apply notify failed', e && e.message || e); return false; }
  }
  async baseRole(uid) {
    if ((await this.owners()).includes(uid)) return { r: 'owner' };
    const ag = await this.agentOf(uid);
    if (ag) return { r: 'agent', ag };
    // свой агент продавца: работает в районах, которые дали ему продавцы, и заказывает только у них
    const sa = await this.sagOf(uid);
    if (sa.length) return { r: 'agent', ag: { id: 'u' + uid, name: sa[0].n, terr: [...new Set(sa.flatMap(x => x.terr))], dids: sa.map(x => x.d), sa } };
    if ((await this.sellsOf(uid)).length) return { r: 'dist' };
    return null;
  }
  /* «Смотреть как» владельца: список базы отвечает так, как ответил бы человеку выбранной роли. Только сужает: владелец становится
     дистрибьютором (as=dist, если он продавец), агентом площадки (as=agent, если он агент) или своим агентом своей компании
     (as=sagent: все районы, заказы только у компании sh). Иначе роль не меняется. Права на запись этот параметр не трогает. */
  async baseAs(role, uid, as, sh) {
    if (!role || role.r !== 'owner' || !as) return role;
    const sells = await this.sellsOf(uid);
    if (as === 'dist') return sells.length ? { r: 'dist' } : role;
    if (as === 'agent') { const ag = await this.agentOf(uid); return ag ? { r: 'agent', ag } : role; }
    if (as === 'sagent') {
      const did = validDid(sh) && sells.includes(sh) ? sh : sells[0];
      if (!did) return role;
      return { r: 'agent', ag: { id: 'u' + uid, name: '', terr: (await this.terrs()).map(t => t.id), dids: [did] } };
    }
    return role;
  }
  /* У каких продавцов человек свой агент: sag:<аккаунт> = [номера компаний]; каждую компанию спрашиваем (продавец мог отключить или удалить агента).
     Ответ: [{d компания, cn её название, n имя агента, terr районы}]. Удалённые записи убираются, недоступная сейчас компания пропускается. */
  async sagOf(uid) {
    const list = (await this.st.get('sag:' + uid)) || [];
    if (!list.length) return [];
    const recs = new Map((await this.allRecs()).map(r => [r.id, r]));
    const out = [], keep = [];
    for (const did of list) {
      const rec = recs.get(did);
      if (!rec) continue;
      let r = null;
      try { r = await shopCall(this.env, did, '/__/sagent-of', { uid }); } catch (e) { console.error('sagent-of failed', e && e.message || e); }
      if (r && r.ok && r.data && r.data.agent === null && !r.data.off) continue;     // агентом больше не является (отключённого помним)
      keep.push(did);
      const g = r && r.ok && r.data && r.data.agent;
      if (g) out.push(Object.assign({ d: did, cn: rec.name, n: cleanStr(g.name, 40), terr: (Array.isArray(g.terr) ? g.terr : []).filter(validTid) }, agKpi(g)));
    }
    if (keep.length !== list.length) { if (keep.length) await this.st.put('sag:' + uid, keep); else await this.st.delete('sag:' + uid); }
    return out;
  }
  /* Агент видит и правит свои магазины, магазины своих территорий и магазины без территории (их добавили сами по заказу). */
  inScope(ag, b) { return b.agent === ag.id || !b.terr || (ag.terr || []).includes(b.terr); }
  async newBid() {
    let id;
    do { id = 'b' + randId(7).toLowerCase(); } while (await this.st.get('b:' + id));
    return id;
  }
  /* Нет ли уже такого магазина: по телефону (основному или дополнительному; phone может быть списком номеров) или по названию с тем же адресом.
     except: запись, которую правим. */
  async findDup(phone, name, addr, except) {
    const ids = [];
    for (const p of Array.isArray(phone) ? phone : [phone]) ids.push(await this.st.get('bp:' + phoneKey(p)));
    const k = nameKey(name, addr);
    if (k) ids.push(await this.st.get('bk:' + k));
    for (const id of ids) if (id && id !== except) { const e = await this.st.get('b:' + id); if (e) return e; }
    return null;
  }
  /* Ключи поиска повторов записи: что положить и что убрать при смене телефона, названия или адреса. */
  idxOf(b) { const o = {}, k = nameKey(b.name, b.addr); for (const p of [b.phone].concat(b.ph || [])) o['bp:' + phoneKey(p)] = b.id; if (k) o['bk:' + k] = b.id; if (b.nw) o['bw:' + b.id] = b.id; return o; }
  /* Магазин оформил заказ. Есть в базе — ничего не меняем (данные могла проверить агент); нет — добавляем из заказа, агент потом проверит. */
  async baseTouch(uid, p, src, here) {
    if (!p || typeof p !== 'object' || !Number.isSafeInteger(uid)) return;
    // территорию называет сам магазин в заказе; принимаем только из списка владельца
    const tid = cleanStr(p.terr, 12), terr = tid && (await this.terrs()).some(t => t.id === tid) ? tid : '';
    const have = await this.st.get('bu:' + uid);
    const hv = have ? await this.st.get('b:' + have) : null;
    if (hv) {
      // запись уже есть: пустую территорию дополняем, уже выбранную (в том числе агентом) не меняем
      const now = new Date().toISOString();
      let ch = false;
      if (!hv.terr && terr) { hv.terr = terr; hv.upd = now; ch = true; }
      if (setClientLoc(hv, p.loc, now)) ch = true;
      if (ch) await this.st.put('b:' + hv.id, hv);
      // продажи на месте, которые не удалось перенести в прошлый раз, переносятся при следующем заказе или профиле
      if (hv.uid === uid && hv.vs && hv.vs.length) return await this.saleClaim(hv, here);
      return;
    }
    const name = cleanStr(p.org, 60) || cleanStr(p.name, 60), phone = cleanStr(p.phone, 25), addr = cleanStr(p.addr, 200);
    if (name.length < 2 || !phoneOk(phone)) return;
    const ex = await this.findDup(phone, name, addr, '');
    const now = new Date().toISOString();
    if (ex) {
      // уже есть (внёс агент или другой сотрудник магазина): привязываем человека к записи
      const upd = { ['bu:' + uid]: ex.id };
      if (!ex.uid) { ex.uid = uid; upd['b:' + ex.id] = ex; }
      if (!ex.terr && terr) { ex.terr = terr; ex.upd = now; upd['b:' + ex.id] = ex; }
      if (setClientLoc(ex, p.loc, now)) upd['b:' + ex.id] = ex;
      await this.st.put(upd);
      // покупателю уже продавали на месте (пока он не заходил): его заказы и долг переходят на настоящий аккаунт
      if (ex.uid === uid && ex.vs && ex.vs.length) return await this.saleClaim(ex, here);
      return;
    }
    const n = (await this.st.get('bn')) || 0;
    if (n >= MAX_BASE) return;
    const id = await this.newBid();
    const ref = await this.st.get('ref:' + uid);
    const agent = validAid(ref) && (await this.st.get('a:' + ref)) ? ref : '';
    const rec = { id, name, phone, addr, terr, st: 'new', note: '', agent, uid, chk: false, ver: 0, src: src || 'order', created: now, upd: now };
    setClientLoc(rec, p.loc, now);
    await this.st.put(Object.assign({ ['b:' + id]: rec, ['bu:' + uid]: id, bn: n + 1 }, this.idxOf(rec)));
  }
  /* Покупатель, которому продавали на месте, стал настоящим пользователем (rec.uid): просим склады перенести заказы и долг с «аккаунта-заготовки».
     here — склад, из которого пришёл вызов: он переносит у себя сам (его хранилище сейчас занято этим запросом), мы лишь называем ему номера заготовок.
     Что не удалось перенести, остаётся в rec.vs до следующего раза. */
  async saleClaim(rec, here) {
    const left = [], rk = [], moved = [];
    for (const v of rec.vs || []) {
      if (v.d === here) { rk.push(v.u); moved.push(v); continue; }
      let r = null;
      try { r = await shopCall(this.env, v.d, '/__/rekey', { from: v.u, to: rec.uid }); } catch (e) { console.error('sale rekey failed', e && e.message || e); }
      if (r && r.ok && r.data && r.data.ok) moved.push(v); else left.push(v);
    }
    const upd = {}, del = [];
    if (left.length) rec.vs = left; else delete rec.vs;
    upd['b:' + rec.id] = rec;
    // «Мои заказы» покупателя собираются по списку складов: у каждого, куда перешла продажа, он теперь значится покупателем
    const have = await this.userShops(rec.uid, '');
    let list = have;
    for (const v of moved) if (!list.includes(v.d)) list = list.concat([v.d]);
    if (list !== have) upd['u:' + rec.uid] = list;
    moved.forEach(v => { if (!left.some(x => x.u === v.u)) del.push('bu:' + v.u); });
    await this.st.put(upd);
    if (del.length) await this.st.delete([...new Set(del)]);
    return rk;
  }
  /* Продажа на месте: можно ли этому человеку продавать этому покупателю и под каким номером аккаунта записывать заказ.
     Продаёт агент (покупатель из его зоны) или владелец площадки. Покупателю без аккаунта даём «заготовку» и запоминаем, на каких складах она появилась. */
  async saleBuyer(b) {
    const uid = Number(b.uid);
    if (!validDid(b.did) || !Number.isSafeInteger(uid) || !validBid(b.bid)) return json({ error: 'bad_request' }, 400);
    const role = await this.baseRole(uid);
    if (!role || role.r === 'dist') return json({ error: 'forbidden' }, 403);
    const rec = await this.st.get('b:' + b.bid);
    if (!rec) return json({ error: 'not_found' }, 404);
    if (role.r === 'agent' && !this.inScope(role.ag, rec)) return json({ error: 'forbidden' }, 403);
    // свой агент продавца заказывает только у своих компаний
    if (role.r === 'agent' && role.ag.dids && !role.ag.dids.includes(b.did)) return json({ error: 'forbidden' }, 403);
    let suid = Number(rec.uid) || 0;
    if (b.peek) suid = suid || vuOf(rec.id);   // только узнать покупателя (оплата долга): ничего не записываем
    else if (suid) {
      const list = await this.userShops(suid, b.did);
      if (!list.includes(b.did)) await this.st.put('u:' + suid, list.concat([b.did]));
    } else {
      suid = vuOf(rec.id);
      const vs = Array.isArray(rec.vs) ? rec.vs : [], upd = {};
      if (!vs.some(x => x.d === b.did && x.u === suid)) {
        if (vs.length >= 30) return json({ error: 'too_many' }, 409);
        rec.vs = vs.concat([{ d: b.did, u: suid }]);
        upd['b:' + rec.id] = rec;
      }
      if ((await this.st.get('bu:' + suid)) !== rec.id) upd['bu:' + suid] = rec.id;
      if (Object.keys(upd).length) await this.st.put(upd);
    }
    return json({ ok: true, buyer: { id: rec.id, name: rec.name, phone: rec.phone, addr: rec.addr || '', uid: suid, app: !!rec.uid }, ag: await this.agKey(role, uid) });
  }
  /* ---------- Работа агента: визиты за день и журнал заказов ----------
     Ключ агента: номер агента площадки, у своего агента продавца 'u' + номер аккаунта, у владельца площадки 'o' + номер аккаунта (владелец тоже может работать как агент).
     Визиты: vz:<ключ>:<день> = [{b, t, km?, o?}] (по одному на покупателя за день; o — в этот день агент оформил ему заказ).
     Журнал заказов: ao:<ключ>:<месяц> = [{t, d, o, b, s}] (компания, номер заказа, покупатель, сумма). */
  async agKey(role, uid) {
    if (role.r === 'agent') return { k: role.ag.id, n: role.ag.name };
    const p = await this.st.get('pp:' + uid);
    return { k: 'o' + uid, n: cleanStr((p && p.nm) || 'Владелец', 40) };
  }
  async agentDay(k, day) { const a = await this.st.get('vz:' + k + ':' + day); return Array.isArray(a) ? a : []; }
  /* дата последнего заказа покупателя у компании (для «Спят 14+ дней»); дата правки записи не меняется: это не правка данных */
  async markLo(id, did) {
    const rec = await this.st.get('b:' + id);
    if (!rec || !validDid(did)) return;
    const lo = rec.lo && typeof rec.lo === 'object' ? Object.assign({}, rec.lo) : {};
    lo[did] = new Date().toISOString();
    const ks = Object.keys(lo).sort((x, y) => String(lo[y]).localeCompare(String(lo[x])));
    ks.slice(LO_MAX).forEach(k => { delete lo[k]; });
    rec.lo = lo;
    await this.st.put('b:' + id, rec);
  }
  async agentOrdered(b) {
    const k = String(b.k || '');
    if (!/^(a[a-z0-9]{3,10}|[ou]\d{1,15})$/.test(k) || !validBid(b.bid) || !validDid(b.did) || typeof b.oid !== 'string') return { ok: false };
    const now = new Date().toISOString(), day = dayOf(now), mon = day.slice(0, 7);
    const log = (await this.st.get('ao:' + k + ':' + mon)) || [];
    const e = { t: now, d: b.did, o: cleanStr(b.oid, 20), b: b.bid, s: Math.max(0, Math.round(Number(b.total) || 0)) };
    // покупатель «спал»: заказывал раньше, но последний заказ был SLEEP_DAYS дней назад и больше — агент его вернул
    const br = await this.st.get('b:' + b.bid), lo = br ? loOf(br, null) : '';
    if (lo && lo < new Date(Date.now() - SLEEP_DAYS * 86400000).toISOString()) e.w = 1;
    if (b.nw === true) e.nw = 1;   // первый заказ покупателя у этой компании
    if (log.length < AG_LOG_MAX) log.push(e);
    const upd = { ['ao:' + k + ':' + mon]: log };
    // визит за сегодня (если агент уже отметил «Был») помечается как визит с заказом
    const vz = await this.agentDay(k, day), v = vz.find(x => x.b === b.bid);
    if (v && !v.o) { v.o = 1; upd['vz:' + k + ':' + day] = vz; }
    await this.st.put(upd);
    await this.markLo(b.bid, b.did);
    return { ok: true };
  }
  /* «Был»: агент отмечает визит к покупателю; точка телефона нужна, расстояние до сохранённой точки покупателя пишется в визит. */
  async agentApi(request, path, method, uid) {
    const role = await this.baseRole(uid);
    if (!role || role.r === 'dist') return json({ error: 'forbidden' }, 403);
    const { k } = await this.agKey(role, uid), today = dayOf(new Date().toISOString());
    if (path === '/api/hub/agent/visits' && method === 'GET') {
      const q = new URL(request.url).searchParams.get('day');
      const day = /^\d{4}-\d{2}-\d{2}$/.test(q || '') && q <= today ? q : today;
      return json({ day, today, items: await this.agentDay(k, day) });
    }
    if (path === '/api/hub/agent/visit' && method === 'POST') {
      const r = await this.readBody(request, 1000);
      if (r.err || !r.body || typeof r.body !== 'object' || !validBid(r.body.bid)) return json({ error: 'bad_request' }, 400);
      const rec = await this.st.get('b:' + r.body.bid);
      if (!rec) return json({ error: 'not_found' }, 404);
      if (role.r === 'agent' && !this.inScope(role.ag, rec)) return json({ error: 'forbidden' }, 403);
      let vz = await this.agentDay(k, today);
      if (r.body.undo) vz = vz.filter(x => x.b !== rec.id);
      else {
        const here = cleanLoc(r.body.loc);
        if (!here) return json({ error: 'no_loc' }, 400);
        const v = { b: rec.id, t: new Date().toISOString() }, old = vz.find(x => x.b === rec.id);
        if (rec.loc) v.km = Math.round(distKm(here, rec.loc) * 100) / 100;
        const log = (await this.st.get('ao:' + k + ':' + today.slice(0, 7))) || [];
        if ((old && old.o) || log.some(x => x.b === rec.id && dayOf(x.t) === today)) v.o = 1;
        if (!old && vz.length >= AG_DAY_MAX) return json({ error: 'too_many' }, 409);
        vz = old ? vz.map(x => x.b === rec.id ? v : x) : vz.concat([v]);
      }
      await this.st.put('vz:' + k + ':' + today, vz);
      return json({ day: today, today, items: vz });
    }
    if (path === '/api/hub/agent/stats' && method === 'GET') return json(await this.agentStats(role, k, new URL(request.url).searchParams.get('mon')));
    if (path === '/api/hub/agent/debts' && method === 'GET') {
      const d = await this.agentDebts(role, k, new URL(request.url).searchParams.get('bid'));
      return json(d, d.error ? ({ bad_request: 400, not_found: 404, forbidden: 403 })[d.error] : 200);
    }
    return json({ error: 'not_found' }, 404);
  }
  /* Долги покупателя по компаниям, где он покупал (для агента: только его компании), и наличные агента в каждой из них. */
  async agentDebts(role, k, bid) {
    if (!validBid(bid)) return { error: 'bad_request' };
    const rec = await this.st.get('b:' + bid);
    if (!rec) return { error: 'not_found' };
    if (role.r === 'agent' && !this.inScope(role.ag, rec)) return { error: 'forbidden' };
    const real = Number(rec.uid) || 0, uid = real || vuOf(rec.id);
    let dids = real ? ((await this.st.get('u:' + real)) || []) : (Array.isArray(rec.vs) ? rec.vs.map(x => x.d) : []);
    if (role.r === 'agent' && role.ag.dids) dids = dids.filter(d => role.ag.dids.includes(d));
    dids = dids.filter((d, i, a) => validDid(d) && a.indexOf(d) === i).slice(0, 30);
    const recs = new Map((await this.allRecs()).map(r => [r.id, r])), items = [];
    for (const d of dids) {
      if (!recs.has(d)) continue;
      try {
        const r = await shopCall(this.env, d, '/__/agent-debt', { uid, k });
        if (r && r.ok && r.data) items.push({ d, name: recs.get(d).name || '', bal: Number(r.data.bal) || 0, cash: Number(r.data.cash) || 0, t: Number(r.data.t) || 0, i: Number(r.data.i) || 0 });
        else items.push({ d, name: recs.get(d).name || '', err: 1 });
      } catch (e) { items.push({ d, name: recs.get(d).name || '', err: 1 }); }
    }
    items.sort((a, b) => (b.bal || 0) - (a.bal || 0));
    return { bid: rec.id, name: rec.name, items };
  }
  /* «План и итоги» агента за месяц: по компаниям из его журнала заказов; состояние заказов спрашиваем у компаний.
     План и процент: у агента площадки общие (ставит владелец), у своего агента продавца — у каждой компании свои (ставит продавец). */
  async agentStats(role, k, q) {
    const today = dayOf(new Date().toISOString()), cur = today.slice(0, 7), mon = agMon(q, cur), acts = await this.agentActs(k, mon);
    let log = (await this.st.get('ao:' + k + ':' + mon)) || [];
    const own = role.r === 'agent' && role.ag.sa ? new Map(role.ag.sa.map(x => [x.d, x])) : null;
    // цели с «где»: район покупателя у каждого заказа, названия районов
    const kps = own ? [...own.values()].map(agKpi) : role.r === 'agent' ? [agKpi(role.ag)] : [];
    const tn = kps.some(agWrAny) ? await this.terrNames([...new Set(kps.flatMap(agWrIds))]) : {};
    if (kps.some(agWrAny)) { const tr = await this.buyerTerr(log.map(x => x.b)); log = log.map(x => tr.has(x.b) ? Object.assign({}, x, { tr: tr.get(x.b) }) : x); }
    const byD = new Map();
    log.forEach(x => { const a = byD.get(x.d) || []; a.push(x); byD.set(x.d, a); });
    if (own) for (const d of own.keys()) if (!byD.has(d)) byD.set(d, []);   // компания своего агента видна и без заказов (план стоит)
    for (const d of (await this.st.get('agcd:' + k)) || []) if (!byD.has(d) && (!own || own.has(d))) byD.set(d, []);   // и компания, где у агента деньги на руках
    const recs = new Map((await this.allRecs()).map(r => [r.id, r]));
    const rows = [], agKpiP = role.r === 'agent' && !own ? agKpi(role.ag) : null;
    for (const [d, list] of byD) {
      let got = null, cash = 0, col = 0, fn = {}, wl = {}, ok = false;
      try {
        const r = await shopCall(this.env, d, '/__/agent-orders', { ids: list.map(x => x.o), k, mon });
        if (r && r.ok && r.data && Array.isArray(r.data.items)) { ok = true; got = new Map(r.data.items.map(x => [x.o, x])); cash = Number(r.data.cash) || 0; col = Number(r.data.col) || 0; fn = r.data.fn && typeof r.data.fn === 'object' ? r.data.fn : {}; wl = r.data.wl && typeof r.data.wl === 'object' ? r.data.wl : {}; }
      } catch (e) { console.error('agent orders failed', e && e.message || e); }
      const row = Object.assign({ d, name: recs.has(d) ? recs.get(d).name : '' }, agSum(list, list.length ? got : null), { cash, col, fn, _b: [...agDoneBuyers(list, got)] });
      if (!ok) row.err = 1;
      const sa = own && own.get(d), kp = sa ? agKpi(sa) : role.r === 'agent' && !own ? agKpiP : null;
      if (kp) { row.gt = agSumGoals(list, list.length ? got : null, kp); row.pw = agSumWins(list, list.length ? got : null, kp, mon, today); }
      if (sa) {
        row.wl = wl; row.tn = tn;
        const vq = agVisQ(kp, mon, today);
        if (Object.keys(vq).length) row.gv = (await this.agentActs(k, mon, vq)).gv;
        Object.assign(row, kp, agGoals(kp, row, acts.vis, acts.pts, acts.vo));
        try { const rr = await shopCall(this.env, d, '/__/agent-rank', { k, mon }); row.rk = rr && rr.ok && rr.data ? rr.data.rk || null : null; }   // место среди агентов компании
        catch (e) { console.error('agent rank failed', e && e.message || e); row.rk = null; }
      }
      rows.push(row);
    }
    rows.sort((a, b) => b.ds - a.ds || b.n - a.n || String(a.name).localeCompare(String(b.name)));
    const tot = { n: 0, dn: 0, ds: 0, wn: 0, ws: 0, cn: 0, cash: 0, col: 0, q: 0 };
    rows.forEach(r => { for (const f of Object.keys(tot)) tot[f] += r[f]; });
    tot.akb = new Set(rows.flatMap(r => r._b || [])).size;
    tot.wk = rows.reduce((a, r) => a + (r.wk || 0), 0);   // одна точка, заказавшая у двух компаний, — одна активная точка
    if (agKpiP) {
      tot.gt = agSumGoalsJoin(rows); tot.pw = agSumWinsJoin(rows); tot.tn = tn;
      const vq = agVisQ(agKpiP, mon, today);
      if (Object.keys(vq).length) tot.gv = (await this.agentActs(k, mon, vq)).gv;
      // свои даты и недели без единой компании: отрезки всё равно нужны, чтобы цель была видна
      for (const g of Object.keys(agKpiP.kx || {})) if (!tot.pw[g]) { const ws = agWins(agKpiP.kx[g], mon, today); if (ws) tot.pw[g] = ws.map(w => ({ f: w[0], t: w[1], tt: {} })); }
    }
    rows.forEach(r => { delete r._b; delete r.gt; delete r.pw; delete r.wl; delete r.gv; delete r.tn; });
    const out = Object.assign({ mon, cur, rows, tot, own: !!own }, acts);
    if (agKpiP) { Object.assign(out, agKpiP, agGoals(agKpiP, tot, acts.vis, acts.pts, acts.vo)); delete tot.gt; delete tot.pw; delete tot.gv; delete tot.tn; }
    else if (own) out.earn = rows.reduce((a, r) => a + (r.earn || 0), 0);
    return out;
  }
  /* Для целей агента за месяц: визиты у самой точки (отмечены не дальше AG_NEAR_KM от точки на карте или у точки нет места на карте)
     и новые точки агента, которые прошли проверку в этом месяце. */
  async agentActs(k, mon, vq) {
    const y = Number(mon.slice(0, 4)), m = Number(mon.slice(5, 7)), last = new Date(Date.UTC(y, m, 0)).getUTCDate(), keys = [];
    for (let d = 1; d <= last; d++) keys.push('vz:' + k + ':' + mon + '-' + String(d).padStart(2, '0'));
    let vis = 0, vo = 0;
    const near = [];
    const got = await this.st.get(keys);
    keys.forEach(key => { const a = got.get(key); if (Array.isArray(a)) a.forEach(x => { if (x && !(Number(x.km) > AG_NEAR_KM)) { vis++; if (x.o) vo++; near.push(Object.assign({ day: key.slice(-10) }, x)); } }); });
    const out = { vis, vo, pts: Number(await this.st.get('apk:' + k + ':' + mon)) || 0 };
    // визиты для целей с «где» (только у покупателей выбранных районов) и со сроком (по отрезкам месяца)
    const gs = Object.keys(vq || {});
    if (gs.length) {
      const tr = gs.some(g => vq[g].wr) ? await this.buyerTerr(near.map(x => x.b)) : new Map();
      const cnt = l => ({ vis: l.length, vo: l.filter(x => x.o).length });
      out.gv = {};
      for (const g of gs) {
        const q = vq[g], l = near.filter(x => !q.wr || q.wr.includes(tr.get(x.b)));
        out.gv[g] = Array.isArray(q.ws) ? q.ws.map(w => cnt(l.filter(x => x.day >= w[0] && x.day <= w[1]))) : cnt(l);
      }
    }
    return out;
  }
  /* район каждого покупателя: Map(покупатель → район) */
  async buyerTerr(bids) {
    const ids = [...new Set(bids.filter(validBid))], recs = await this.getMany(ids.map(id => 'b:' + id)), out = new Map();
    ids.forEach(id => { const r = recs.get('b:' + id); if (r && r.terr) out.set(id, r.terr); });
    return out;
  }
  /* названия районов {район: название} */
  async terrNames(ids) {
    const out = {};
    if (ids.length) for (const t of await this.terrs()) if (ids.includes(t.id)) out[t.id] = t.name;
    return out;
  }
  /* Поля записи из запроса: проверяет только присланные. role решает, какие территории можно выбрать. */
  async baseFields(b, role) {
    const v = {}, has = k => b[k] !== undefined;
    for (const k of ['name', 'phone', 'addr', 'lm', 'terr', 'st', 'note', 'agent']) if (has(k) && typeof b[k] !== 'string') return { err: 'bad_request' };
    if (has('name')) { v.name = cleanStr(b.name, 60); if (v.name.length < 2) return { err: 'bad_name' }; }
    if (has('phone')) { v.phone = cleanStr(b.phone, 25); if (!phoneOk(v.phone)) return { err: 'bad_phone' }; }
    if (has('addr')) v.addr = cleanStr(b.addr, 200);
    // ориентир: как найти точку на месте (рядом с чем, какой вход)
    if (has('lm')) v.lm = cleanStr(b.lm, 120);
    if (has('note')) v.note = cleanStr(b.note, 500, true);
    if (has('st')) { if (!BASE_STATUS.includes(b.st)) return { err: 'bad_request' }; v.st = b.st; }
    if (has('ph')) {
      if (!Array.isArray(b.ph)) return { err: 'bad_request' };
      const out = [], seen = new Set();
      for (const x of b.ph.slice(0, 20)) {
        if (typeof x !== 'string') return { err: 'bad_request' };
        const p = cleanStr(x, 25);
        if (!p) continue;
        if (!phoneOk(p)) return { err: 'bad_phone' };
        const k = phoneKey(p);
        if (!seen.has(k)) { seen.add(k); out.push(p); }
      }
      if (out.length > MAX_PH) return { err: 'too_many_phones' };
      v.ph = out;
    }
    if (has('ty')) { if (typeof b.ty !== 'string' || (b.ty && !BASE_TYPES.includes(b.ty))) return { err: 'bad_request' }; v.ty = b.ty; }
    if (has('terr')) {
      const terrs = await this.terrs();
      if (b.terr === '') { if (terrs.length && role.r === 'agent') return { err: 'need_terr' }; v.terr = ''; }
      else {
        if (!terrs.some(t => t.id === b.terr)) return { err: 'bad_terr' };
        if (role.r === 'agent' && (role.ag.terr || []).length && !role.ag.terr.includes(b.terr)) return { err: 'bad_terr' };
        v.terr = b.terr;
      }
    }
    if (has('agent') && role.r === 'owner') {
      // агент площадки из списка или свой агент продавца ('u' + номер аккаунта), который сам добавил покупателя
      if (b.agent && !/^u\d{1,15}$/.test(String(b.agent)) && !(await this.st.get('a:' + b.agent))) return { err: 'bad_agent' };
      v.agent = b.agent;
    }
    return { v };
  }
  dupJson(e, role) {
    return json({ error: 'dup', exists: { name: e.name, terr: e.terr, mine: role.r === 'owner' || (role.ag && e.agent === role.ag.id) } }, 409);
  }
  /* Что делать с точкой: b.loc {lat,lng} — поставить; b.loc === null — убрать; b.accept === true — принять точку, присланную клиентом.
     by — кто поставил: owner, agent или client (принята от клиента). */
  locChange(role, rec, b, now) {
    if (!b || typeof b !== 'object') return {};
    if (b.accept === true) {
      if (!rec.cloc) return { err: 'no_client_loc' };
      return { accepted: { lat: rec.cloc.lat, lng: rec.cloc.lng, t: now, by: 'client' } };
    }
    if (b.loc === undefined) return {};
    if (b.loc === null) return { clear: true };
    const l = cleanLoc(b.loc);
    if (!l) return { err: 'bad_loc' };
    return { set: { lat: l.lat, lng: l.lng, t: now, by: role.r === 'owner' ? 'owner' : 'agent' } };
  }
  /* Дополнительные номера без основного и без повторов, не больше MAX_PH. */
  extraPhones(main, list) {
    const seen = new Set([phoneKey(main)]), out = [];
    for (const p of Array.isArray(list) ? list : []) { const k = phoneKey(p); if (k && !seen.has(k)) { seen.add(k); out.push(p); } }
    return out.slice(0, MAX_PH);
  }
  async baseCreate(role, b) {
    const f = await this.baseFields(Object.assign({ terr: '' }, b), role);
    if (f.err) return json({ error: f.err }, 400);
    const v = f.v;
    if (!v.name) return json({ error: 'bad_name' }, 400);
    if (!v.phone) return json({ error: 'bad_phone' }, 400);
    const n = (await this.st.get('bn')) || 0;
    if (n >= MAX_BASE) return json({ error: 'too_many' }, 409);
    const ph = this.extraPhones(v.phone, v.ph);
    const dup = await this.findDup([v.phone].concat(ph), v.name, v.addr || '', '');
    if (dup) return this.dupJson(dup, role);
    const now = new Date().toISOString(), id = await this.newBid();
    const rec = { id, name: v.name, phone: v.phone, ph, addr: v.addr || '', terr: v.terr || '', st: v.st || 'new', ty: v.ty || '', note: v.note || '', agent: role.r === 'agent' ? role.ag.id : (v.agent || ''), uid: 0, chk: true, ver: 1, src: 'agent', created: now, upd: now };
    if (v.lm) rec.lm = v.lm;
    // новую точку от агента проверяет владелец площадки (точку своего агента — и продавец): до этого на ней «Ждёт проверки»
    if (role.r === 'agent') rec.nw = true;
    const lc = this.locChange(role, {}, b, now);
    if (lc.err) return json({ error: lc.err }, 400);
    if (lc.set) rec.loc = lc.set;
    await this.st.put(Object.assign({ ['b:' + id]: rec, bn: n + 1 }, this.idxOf(rec)));
    return json({ item: baseOwn(rec) });
  }
  /* Название магазина из базы уходит во все компании, где покупали его аккаунты: там оно становится названием в карточке, заказах, долгах и «Таре». */
  async bnPush(rec) {
    if (!rec || !rec.id || !rec.name) return;
    try {
      const uids = new Set(rec.uid ? [Number(rec.uid)] : []);
      (await this.st.list({ prefix: 'bu:' })).forEach((bid, k) => { if (bid === rec.id) uids.add(Number(k.slice(3))); });
      const byDid = {};
      for (const u of uids) {
        if (!Number.isSafeInteger(u)) continue;
        const dids = new Set(Object.keys(rec.lo && typeof rec.lo === 'object' ? rec.lo : {}).concat(isVu(u) ? [] : await this.userShops(u)));
        for (const d of dids) if (validDid(d)) (byDid[d] = byDid[d] || {})[u] = rec.name;
      }
      for (const x of Array.isArray(rec.vs) ? rec.vs : []) if (x && validDid(x.d) && Number.isSafeInteger(Number(x.u))) (byDid[x.d] = byDid[x.d] || {})[Number(x.u)] = rec.name;   // продажи на месте
      for (const d of Object.keys(byDid)) { try { await shopCall(this.env, d, '/__/bname', { map: byDid[d] }); } catch (e) { console.error('bname push failed', d, e && e.message || e); } }
    } catch (e) { console.error('bname push failed', e && e.message || e); }
  }
  async baseUpdate(role, id, b) {
    const rec = await this.st.get('b:' + id);
    if (!rec) return json({ error: 'not_found' }, 404);
    if (role.r === 'agent' && !this.inScope(role.ag, rec)) return json({ error: 'forbidden' }, 403);
    const f = await this.baseFields(b, role);
    if (f.err) return json({ error: f.err }, 400);
    const v = f.v, next = Object.assign({}, rec, v);
    // дополнительные номера: основной номер в них не повторяется (если основным сделали один из них, он из списка уходит)
    next.ph = this.extraPhones(next.phone, next.ph);
    const dup = await this.findDup([next.phone].concat(next.ph), next.name, next.addr, rec.id);
    if (dup) return this.dupJson(dup, role);
    // точка магазина: только владелец и агент (эта запись — его зона); клиент и дистрибьютор её не меняют
    const lc = this.locChange(role, rec, b, new Date().toISOString());
    if (lc.err) return json({ error: lc.err }, lc.err === 'no_client_loc' ? 409 : 400);
    if (lc.set) { next.loc = lc.set; delete next.cloc; }
    else if (lc.clear) { delete next.loc; }
    if (lc.accepted) { next.loc = lc.accepted; delete next.cloc; }
    const upd = {}, del = [];
    const was = this.idxOf(rec), now = this.idxOf(next);
    Object.keys(was).forEach(k => { if (!(k in now)) del.push(k); });
    // телефон или название исправлены: магазин получит исправление в форме заказа один раз (ver)
    if ((v.name !== undefined && v.name !== rec.name) || (v.phone !== undefined && v.phone !== rec.phone)) next.ver = (Number(rec.ver) || 0) + 1;
    // правит агент или владелец: данные проверены; магазин без территории и агента закрепляется за агентом
    next.chk = true;
    if (role.r === 'agent' && !next.agent) next.agent = role.ag.id;
    next.upd = new Date().toISOString();
    await this.st.put(Object.assign({ ['b:' + id]: next }, now, upd));
    if (del.length) await this.st.delete(del);
    if (v.name !== undefined && v.name !== rec.name) await this.bnPush(next);   // одно имя магазина везде: компании, где он покупал, получают новое название
    return json({ item: baseOwn(next) });
  }
  /* Что получится при объединении магазина gone в keep (keep остаётся). Ничего не пишет. null в err, если всё в порядке.
     Номера и аккаунты обоих переходят к keep; название, основной номер, адрес, район, тип, агент, точка и статус остаются от keep, а пустые поля берутся у gone. */
  async mergePlan(role, keep, gone) {
    if (role.r === 'agent' && !(this.inScope(role.ag, keep) && this.inScope(role.ag, gone))) return { err: 'forbidden', status: 403 };
    const seen = new Set([phoneKey(keep.phone)].concat((keep.ph || []).map(phoneKey))), ph = (keep.ph || []).slice(), moved = [];
    for (const p of [gone.phone].concat(gone.ph || [])) { const k = phoneKey(p); if (k && !seen.has(k)) { seen.add(k); ph.push(p); moved.push(p); } }
    if (ph.length > MAX_PH) return { err: 'too_many_phones', status: 409, max: MAX_PH };
    const bu = await this.st.list({ prefix: 'bu:' });
    // «аккаунты-заготовки» продажи на месте — не настоящие аккаунты: в счёт не идут, их перенос ведётся отдельно (vs)
    const uidsOf = id => { const a = []; bu.forEach((bid, k) => { if (bid === id && !isVu(Number(k.slice(3)))) a.push(Number(k.slice(3))); }); return a; };
    const uk = uidsOf(keep.id), ug = uidsOf(gone.id);
    if (keep.uid && !uk.includes(keep.uid)) uk.push(keep.uid);
    if (gone.uid && !ug.includes(gone.uid)) ug.push(gone.uid);
    const all = [...new Set(uk.concat(ug))];
    if (all.length > 10) return { err: 'too_many_accounts', status: 409 };
    const next = Object.assign({}, keep, { ph }), fill = [], now = new Date().toISOString();
    const mine = role.r === 'owner' || gone.agent === (role.ag && role.ag.id);
    if (!next.addr && gone.addr) {
      // адрес берём у дубля, если из-за него название с адресом не совпадёт с каким-то третьим магазином
      next.addr = gone.addr;
      const d = await this.findDup([], next.name, next.addr, keep.id);
      if (d && d.id !== gone.id) next.addr = keep.addr || ''; else fill.push('addr');
    }
    if (!next.terr && gone.terr && (role.r === 'owner' || !(role.ag.terr || []).length || role.ag.terr.includes(gone.terr))) { next.terr = gone.terr; fill.push('terr'); }
    if (!next.ty && gone.ty) { next.ty = gone.ty; fill.push('ty'); }
    if (!next.agent && gone.agent && mine) { next.agent = gone.agent; fill.push('agent'); }
    if (!next.loc && gone.loc) { next.loc = gone.loc; fill.push('loc'); }
    if (!next.cloc && gone.cloc) next.cloc = gone.cloc;
    if (gone.lo && typeof gone.lo === 'object') {
      // даты последних заказов: у каждой компании берётся более поздняя
      const lo = Object.assign({}, keep.lo && typeof keep.lo === 'object' ? keep.lo : {});
      for (const d in gone.lo) if (String(gone.lo[d]) > String(lo[d] || '')) lo[d] = gone.lo[d];
      next.lo = lo;
    }
    if (gone.note && !next.note) { next.note = gone.note; fill.push('note'); }
    else if (gone.note && gone.note !== next.note && !next.note.includes(gone.note)) { next.note = (next.note + '\n' + gone.note).slice(0, 500); fill.push('note'); }
    if (!next.uid && ug.length) next.uid = ug[0];
    // продажи на месте обоих записей остаются связаны с общей записью
    const vsAll = (keep.vs || []).concat(gone.vs || []).filter((x, i, a) => a.findIndex(y => y.d === x.d && y.u === x.u) === i);
    if (vsAll.length) next.vs = vsAll;
    if (String(gone.created || '') && String(gone.created) < String(keep.created || '9')) next.created = gone.created;
    // у переехавших аккаунтов форма заказа один раз подставит данные магазина, который остаётся
    if (ug.length) next.ver = (Number(keep.ver) || 0) + 1;
    next.chk = true;
    if (role.r === 'owner') delete next.nw;   // объединил владелец: точку он видел
    next.upd = now;
    return { err: '', next, moved, fill, uk, ug, all, ph };
  }
  /* Объединить: магазин from (дубль) вливается в магазин id. dry: только показать, что получится.
     Сначала дистрибьюторы переносят свои заметки (это можно повторить), потом база: аккаунты и номера дубля переходят к id, дубль удаляется. Назад не вернуть. */
  async baseMerge(role, id, b) {
    const from = b.from;
    if (!validBid(from)) return json({ error: 'bad_request' }, 400);
    if (from === id) return json({ error: 'same' }, 400);
    const keep = await this.st.get('b:' + id), gone = await this.st.get('b:' + from);
    if (!keep || !gone) return json({ error: 'not_found' }, 404);
    let pl = await this.mergePlan(role, keep, gone);
    if (pl.err) return json({ error: pl.err, max: pl.max }, pl.status);
    if (b.dry === true) {
      return json({ preview: { keep: { name: keep.name, phone: keep.phone, addr: keep.addr || '' }, gone: { name: gone.name, phone: gone.phone, addr: gone.addr || '' }, phones: [keep.phone].concat(pl.ph), moved: pl.moved.length, accounts: pl.all.length, gAccounts: pl.ug.length, fill: pl.fill } });
    }
    const dists = (await this.allRecs()).map(r => r.id);
    const res = await Promise.all(dists.map(d => shopCall(this.env, d, '/__/mine-merge', { from, to: id, uids: pl.all, fromUids: pl.ug })));
    if (res.some(r => !r.ok)) return json({ error: 'retry' }, 502);
    // пока дистрибьюторы отвечали, записи могли поменяться: проверяем ещё раз
    const keep2 = await this.st.get('b:' + id), gone2 = await this.st.get('b:' + from);
    if (!keep2 || !gone2) return json({ error: 'not_found' }, 404);
    pl = await this.mergePlan(role, keep2, gone2);
    if (pl.err) return json({ error: pl.err, max: pl.max }, pl.status);
    const put = Object.assign({}, this.idxOf(gone2), { ['b:' + id]: pl.next });
    const del = ['b:' + from, 'bw:' + from, 'bph:' + from];
    delete put['bw:' + from];
    if (!pl.next.nw) del.push('bw:' + id);
    // фото точки: у оставшейся нет своего — берём у дубля
    if (!pl.next.pv && gone2.pv) { const ph = await this.st.get('bph:' + from); if (ph) { put['bph:' + id] = ph; pl.next.pv = gone2.pv; } }
    Object.keys(put).forEach(k => { if (k.startsWith('bp:')) put[k] = id; });
    Object.keys(this.idxOf(gone2)).forEach(k => { if (k.startsWith('bk:')) { delete put[k]; del.push(k); } });
    Object.assign(put, this.idxOf(pl.next));
    pl.ug.forEach(u => { put['bu:' + u] = id; });
    (gone2.vs || []).forEach(v => { put['bu:' + v.u] = id; });
    if (pl.next.uid && !pl.uk.includes(pl.next.uid)) put['bu:' + pl.next.uid] = id;
    put.bn = Math.max(0, ((await this.st.get('bn')) || 1) - 1);
    await this.st.put(put);
    await this.st.delete(del.filter(k => !(k in put)));
    // у объединённой записи уже есть настоящий аккаунт, а продажи на месте остались на заготовке: переносим
    if (pl.next.uid && pl.next.vs && pl.next.vs.length) { try { await this.saleClaim(pl.next, ''); } catch (e) { console.error('sale claim failed', e && e.message || e); } }
    await this.bnPush(pl.next);   // у аккаунтов объединённой записи название теперь одно
    return json({ item: baseOwn(pl.next), moved: pl.moved.length, accounts: pl.all.length });
  }
  /* Фото точки (одно, как его снял агент): bph:<номер> — JPEG, в записи pv — версия. Смотрят владелец и агент этой зоны,
     а ещё продавец, у которого точку добавил его собственный агент; меняют владелец и агент. */
  async basePhoto(role, uid, id, method, request) {
    const rec = await this.st.get('b:' + id);
    if (!rec) return json({ error: 'not_found' }, 404);
    let can = role.r === 'owner' || (role.r === 'agent' && this.inScope(role.ag, rec));
    if (!can && method === 'GET' && /^u\d{1,15}$/.test(rec.agent || '')) {
      const ds = (await this.st.get('sag:' + rec.agent.slice(1))) || [], mine = await this.sellsOf(uid);
      can = ds.some(d => mine.includes(d));
    }
    if (!can) return json({ error: 'forbidden' }, 403);
    if (method === 'GET') {
      const bytes = rec.pv ? await this.st.get('bph:' + id) : null;
      if (!bytes) return json({ error: 'not_found' }, 404);
      return new Response(bytes, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } });
    }
    if (method === 'DELETE') {
      delete rec.pv;
      rec.upd = new Date().toISOString();
      await this.st.put('b:' + id, rec);
      await this.st.delete('bph:' + id);
      return json({ item: baseOwn(rec) });
    }
    if (method !== 'PUT') return json({ error: 'not_found' }, 404);
    if (Number(request.headers.get('content-length') || 0) > PROD_PHOTO_MAX) return json({ error: 'too_big' }, 413);
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length > PROD_PHOTO_MAX) return json({ error: 'too_big' }, 413);
    if (!checkJpeg(bytes, PROD_PHOTO_LIM)) return json({ error: 'bad_photo' }, 400);
    rec.pv = randId(8).toLowerCase();
    rec.upd = new Date().toISOString();
    await this.st.put({ ['b:' + id]: rec, ['bph:' + id]: bytes });
    return json({ item: baseOwn(rec) });
  }
  /* Новая точка агента проверена: знак «Ждёт проверки» снимается. ks — каким агентам продавца можно (null — владелец площадки, любую).
     auto — точка принята сама: покупатель впервые получил заказ (rec.oka = 1). */
  async pointOk(id, ks, auto) {
    const rec = await this.st.get('b:' + id);
    if (!rec) return { err: 'not_found' };
    if (ks && !ks.includes(rec.agent)) return { err: 'forbidden' };
    if (rec.nw) {
      delete rec.nw;
      rec.chk = true;
      if (auto) rec.oka = 1;
      rec.upd = new Date().toISOString();
      const upd = { ['b:' + id]: rec };
      // проверенная новая точка идёт в цель агента «Новые точки» за этот месяц
      if (AGK_RE.test(String(rec.agent || ''))) { const ck = 'apk:' + rec.agent + ':' + dayOf(rec.upd).slice(0, 7); upd[ck] = (Number(await this.st.get(ck)) || 0) + 1; }
      await this.st.put(upd);
      await this.st.delete('bw:' + id);
    }
    return { item: rec };
  }
  /* Точки, которые ждут проверки (по списку bw:), только тех агентов, что в ks. */
  async pointsWaiting(ks) {
    const ids = [...(await this.st.list({ prefix: 'bw:' })).values()], out = [];
    for (let i = 0; i < ids.length; i += 100) {
      const m = await this.st.get(ids.slice(i, i + 100).map(x => 'b:' + x));
      m.forEach(r => { if (r && r.nw && ks.includes(r.agent)) out.push(Object.assign(baseOwn(r), { created: r.created || '' })); });
    }
    out.sort((a, b) => String(b.created).localeCompare(String(a.created)));
    return out.slice(0, 100);
  }
  async baseDelete(role, id) {
    const rec = await this.st.get('b:' + id);
    if (!rec) return json({ error: 'not_found' }, 404);
    // агент убирает только свои записи без привязки к приложению: магазин, который уже заказывал, остаётся в базе
    if (role.r === 'agent' && (!this.inScope(role.ag, rec) || rec.uid)) return json({ error: 'forbidden' }, 403);
    // покупателю продавали на месте: за его заказами и долгом стоит эта запись, удалить её нельзя
    if (rec.vs && rec.vs.length) return json({ error: 'has_sales' }, 409);
    const del = ['b:' + id, 'bph:' + id].concat(Object.keys(this.idxOf(rec)));
    if (rec.uid) del.push('bu:' + rec.uid);
    await this.st.delete(del);
    await this.st.put('bn', Math.max(0, ((await this.st.get('bn')) || 1) - 1));
    return json({ ok: true });
  }
  /* Список для экрана «База»: владелец видит всё, агент свою зону, дистрибьютор всех, кроме отказавшихся (без заметок и статусов).
     Фильтры (кроме района и поиска только у владельца и агента): f — статус (new, chk «не проверен», talk, app «в приложении», refuse),
     ag — агент (только владелец; «-» без агента), sort=new — сначала новые. Счётчики по районам считаются уже с учётом статуса, агента и поиска. */
  async baseList(role, url, uid) {
    const sp = url.searchParams;
    const terr = String(sp.get('terr') || '').slice(0, 12), f = String(sp.get('f') || '');
    const ag = role.r === 'owner' ? String(sp.get('ag') || '').slice(0, 12) : '';
    const byNew = sp.get('sort') === 'new';
    const here = sp.get('sort') === 'near' ? cleanLoc({ lat: sp.get('lat'), lng: sp.get('lng') }) : null;
    const q = String(sp.get('q') || '').trim().toLowerCase().slice(0, 40);
    const off = Math.max(0, Math.min(MAX_BASE, parseInt(sp.get('off') || '0', 10) || 0));
    const all = [...(await this.st.list({ prefix: 'b:' })).values()];
    let scope = all;
    if (role.r === 'agent') scope = all.filter(b => this.inScope(role.ag, b));
    else if (role.r === 'dist') scope = all.filter(b => b.st !== 'refuse');
    const qd = q.replace(/\D/g, '');
    const full = role.r !== 'dist';
    // «Спят»: последний заказ у компаний, которые видит этот человек (свой агент продавца — только его компании), был SLEEP_DAYS дней назад и раньше
    const loDids = role.r === 'agent' && role.ag.dids ? role.ag.dids : null;
    const sleepAt = new Date(Date.now() - SLEEP_DAYS * 86400000).toISOString();
    const stIs = (b, k) => !k || (k === 'chk' ? !b.chk : k === 'app' ? !!b.uid : k === 'nw' ? !!b.nw : k === 'sleep' ? (m => !!m && m < sleepAt)(loOf(b, loDids)) : b.st === k);
    const stOk = b => !full || stIs(b, f);
    const agOk = b => !ag || (ag === '-' ? !b.agent : b.agent === ag);
    // тип точки: фильтр доступен всем, кто видит базу; «-» — тип не указан
    const tyq = String(sp.get('ty') || ''), ty = tyq === '-' || BASE_TYPES.includes(tyq) ? tyq : '';
    const tyOk = b => !ty || (ty === '-' ? !b.ty : b.ty === ty);
    const qOk = b => !q || b.name.toLowerCase().includes(q) || (b.addr || '').toLowerCase().includes(q) || (qd.length >= 3 && [b.phone].concat(b.ph || []).some(p => String(p).replace(/\D/g, '').includes(qd)));
    // «Мои клиенты»: те, кто заказывал у дистрибьютора (у владельца: у любого дистрибьютора)
    const sh = role.r === 'agent' ? '' : await this.mineShop(uid, sp.get('sh'));
    let mine = null;
    if (sp.get('mine') === '1' && role.r !== 'agent') mine = await this.mineBids(role, sh);
    const pre0 = scope.filter(b => stOk(b) && agOk(b) && qOk(b) && (!mine || mine.has(b.id)));
    const pre = pre0.filter(tyOk);
    const counts = {};
    pre.forEach(b => { const k = b.terr || ''; counts[k] = (counts[k] || 0) + 1; });
    const rows = pre.filter(b => !terr || (terr === '-' ? !b.terr : b.terr === terr));
    // числа у типов считаются с учётом района и остальных фильтров, но без самого типа
    const tcounts = { '-': 0 };
    BASE_TYPES.forEach(k => { tcounts[k] = 0; });
    pre0.filter(b => !terr || (terr === '-' ? !b.terr : b.terr === terr)).forEach(b => { tcounts[b.ty || '-']++; });
    // «Ближайшие»: сначала магазины с точкой по расстоянию от того, кто смотрит, потом остальные по названию
    const dist = new Map();
    if (here) rows.forEach(b => { if (b.loc) dist.set(b.id, distKm(here, b.loc)); });
    if (here) rows.sort((x, y) => (dist.has(x.id) ? 0 : 1) - (dist.has(y.id) ? 0 : 1) || (dist.get(x.id) || 0) - (dist.get(y.id) || 0) || lowName(x, y));
    else rows.sort(byNew ? (x, y) => String(y.created || '').localeCompare(String(x.created || '')) || lowName(x, y) : lowName);
    const out = {
      role: role.r, total: rows.length, all: scope.length, counts, tcounts, more: off + BASE_PAGE < rows.length,
      items: rows.slice(off, off + BASE_PAGE).map(b => { const o = (full ? baseOwn : basePub)(b); if (dist.has(b.id)) o.d = Math.round(dist.get(b.id) * 10) / 10; if (full) { const lo = loOf(b, loDids); if (lo) o.lo = lo; } return o; }),
      terrs: (await this.terrs()).map(t => ({ id: t.id, name: t.name }))
    };
    if (role.r !== 'agent') {
      // данные клиента: у дистрибьютора только его, у владельца заказы у всех дистрибьюторов
      const ext = await this.mineAttach(role, sh, out.items.map(o => all.find(b => b.id === o.id)).filter(Boolean));
      out.items.forEach(o => { const e = ext.get(o.id); if (e) { if (e.m) o.m = e.m; if (e.my) o.my = e.my; } });
      out.sh = sh;
    }
    if (full) {
      out.unchk = scope.filter(b => !b.chk).length;
      // числа у статусов в окне «Фильтры»: с учётом района, типа, агента и поиска, но без самого статуса
      const pre1 = scope.filter(b => agOk(b) && qOk(b) && (!mine || mine.has(b.id)) && tyOk(b) && (!terr || (terr === '-' ? !b.terr : b.terr === terr)));
      out.fcounts = {};
      ['', 'new', 'chk', 'nw', 'sleep', 'talk', 'app', 'refuse'].forEach(k => { out.fcounts[k] = pre1.filter(b => stIs(b, k)).length; });
    }
    if (role.r === 'agent') out.mine = role.ag.terr || [];
    if (role.r === 'owner') out.agents = (await this.allAgents()).map(a => ({ id: a.id, name: a.name }));
    return json(out);
  }
  /* --- данные клиента для дистрибьютора и владельца ---
     Номер аккаунта (uid) наружу не выходит: площадка сама переводит номер магазина в номера аккаунтов и спрашивает дистрибьютора. */
  /* От чьего имени человек смотрит клиентов: только магазин (дистрибьютор), где он продавец. */
  async mineShop(uid, sh) {
    const sells = await this.sellsOf(uid);
    return validDid(sh) && sells.includes(sh) ? sh : (sells[0] || '');
  }
  /* Соответствие «номер магазина в базе» ↔ «номера аккаунтов». */
  async uidMap() {
    const bidOf = new Map(), uidsOf = new Map();
    (await this.st.list({ prefix: 'bu:' })).forEach((bid, k) => {
      const u = Number(k.slice(3));
      bidOf.set(u, bid);
      const a = uidsOf.get(bid) || [];
      a.push(u);
      uidsOf.set(bid, a);
    });
    return { bidOf, uidsOf };
  }
  /* Номера записей базы, которые заказывали у дистрибьютора sh (у владельца у любого). */
  async mineBids(role, sh) {
    const targets = role.r === 'owner' ? (await this.allRecs()).map(r => r.id) : (sh ? [sh] : []);
    const um = await this.uidMap();
    const out = new Set();
    const res = await Promise.all(targets.map(d => shopCall(this.env, d, '/__/mine-ids', {})));
    res.forEach(r => (r.ok && r.data && Array.isArray(r.data.uids) ? r.data.uids : []).forEach(u => { const bid = um.bidOf.get(Number(u)); if (bid) out.add(bid); }));
    return out;
  }
  /* Для записей базы: m (заказы) и my (заметка, группа, блокировка у дистрибьютора sh). */
  async mineAttach(role, sh, recs, um) {
    const out = new Map();
    if (!recs.length) return out;
    um = um || await this.uidMap();
    const items = recs.map(b => ({ bid: b.id, uids: [...new Set([...(um.uidsOf.get(b.id) || []), ...(b.uid ? [b.uid] : [])])].slice(0, 10) }));
    const owner = role.r === 'owner';
    const recsAll = owner ? await this.allRecs() : [];
    const targets = owner ? recsAll.map(r => r.id) : (sh ? [sh] : []);
    const res = await Promise.all(targets.map(async d => ({ d, r: await shopCall(this.env, d, '/__/mine', { items }) })));
    const name = new Map(recsAll.map(r => [r.id, r.name]));
    recs.forEach(b => {
      const m = { n: 0, ds: 0, sum: 0, last: '' }, by = [];
      let my = null;
      res.forEach(x => {
        const row = x.r.ok && x.r.data && Array.isArray(x.r.data.rows) ? x.r.data.rows.find(w => w.bid === b.id) : null;
        if (!row) return;
        m.n += row.n; m.ds += row.ds; m.sum += row.sum;
        if (row.last > m.last) m.last = row.last;
        if (row.n > 0) by.push({ did: x.d, name: name.get(x.d) || '', n: row.n, sum: row.sum });
        if (x.d === sh) my = { has: row.has, note: row.note, grp: row.grp, blocked: row.blocked, tg: row.tg };
      });
      const e = {};
      if (m.n > 0) { e.m = m; if (owner) e.m.by = by; }
      if (my && (my.has || my.note || my.grp || my.blocked)) e.my = my;
      out.set(b.id, e);
    });
    return out;
  }
  /* Карточка магазина у дистрибьютора: заказы и история (GET), заметка, группа, блокировка (PUT). */
  async baseMine(role, uid, bid, method, request) {
    if (role.r === 'agent') return json({ error: 'forbidden' }, 403);
    const rec = await this.st.get('b:' + bid);
    if (!rec || (role.r === 'dist' && rec.st === 'refuse')) return json({ error: 'not_found' }, 404);
    const um = await this.uidMap();
    const uids = [...new Set([...(um.uidsOf.get(bid) || []), ...(rec.uid ? [rec.uid] : [])])].slice(0, 10);
    if (method === 'GET') {
      const sh = await this.mineShop(uid, new URL(request.url).searchParams.get('sh'));
      const ext = (await this.mineAttach(role, sh, [rec], um)).get(bid) || {};
      const recsAll = await this.allRecs();
      const targets = role.r === 'owner' ? recsAll.map(r => r.id) : (sh ? [sh] : []);
      const res = await Promise.all(targets.map(async d => ({ d, r: await shopCall(this.env, d, '/__/mine-orders', { uids }) })));
      const name = new Map(recsAll.map(r => [r.id, r.name]));
      const orders = [];
      res.forEach(x => (x.r.ok && x.r.data && Array.isArray(x.r.data.orders) ? x.r.data.orders : []).forEach(o => orders.push(Object.assign(o, { did: x.d, shopName: name.get(x.d) || '' }))));
      orders.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return json({ sh, m: ext.m || null, my: ext.my || null, orders: orders.slice(0, 30) });
    }
    const rd = await this.readBody(request, 3000);
    if (rd.err || !rd.body || typeof rd.body !== 'object') return json({ error: 'bad_request' }, 400);
    const sells = await this.sellsOf(uid);
    const sh = validDid(rd.body.sh) && sells.includes(rd.body.sh) ? rd.body.sh : '';
    if (!sh) return json({ error: 'forbidden' }, 403);
    const r = await shopCall(this.env, sh, '/__/mine-set', { bid, uids, note: rd.body.note, grp: rd.body.grp, blocked: rd.body.blocked });
    if (!r.ok) return json({ error: (r.data && r.data.error) || 'bad_request' }, r.status || 400);
    const row = r.data.row;
    return json({ my: { has: row.has, note: row.note, grp: row.grp, blocked: row.blocked, tg: row.tg } });
  }
  /* Для владельца: территории и агенты со счётчиками. */
  async peopleState() {
    const rows = [...(await this.st.list({ prefix: 'b:' })).values()];
    const byT = {}, byA = {};
    rows.forEach(b => { byT[b.terr || ''] = (byT[b.terr || ''] || 0) + 1; byA[b.agent || ''] = (byA[b.agent || ''] || 0) + 1; });
    const terr = (await this.terrs()).map(t => ({ id: t.id, name: t.name, n: byT[t.id] || 0 }));
    const agents = await Promise.all((await this.allAgents()).map(async a => Object.assign({ id: a.id, name: a.name, on: a.on, since: a.since, terr: a.terr || [], used: !!a.uid, n: byA[a.id] || 0, link: await this.agentLink(a.id) }, agKpi(a))));
    const bzs = new Set((await this.bazaars()).map(b => b.id));
    const wh = (await this.allWh()).map(w => ({ id: w.id, name: w.name, on: w.on, since: w.since, bz: bzs.has(w.bz) ? w.bz : '', used: !!w.uid }));
    return { terr, agents, wh, whrate: await this.whRate(), free: byT[''] || 0, total: rows.length, max: { terr: MAX_TERR, agents: MAX_AGENTS, base: MAX_BASE, wh: MAX_WH } };
  }
  async addTerr(names) {
    const terrs = await this.terrs();
    const have = new Set(terrs.map(t => t.name.toLowerCase()));
    let added = 0;
    for (const raw of names.slice(0, 20)) {
      const name = cleanStr(raw, 40);
      if (name.length < 2 || have.has(name.toLowerCase()) || terrs.length >= MAX_TERR) continue;
      let id;
      do { id = 't' + randId(4).toLowerCase(); } while (terrs.some(t => t.id === id));
      terrs.push({ id, name });
      have.add(name.toLowerCase());
      added++;
    }
    if (added) await this.st.put('terr', terrs);
    return added;
  }
  /* Базары: добавляет, переименовывает и удаляет владелец. Название на двух языках, хватает одного. Продавцы удалённого базара
     остаются в категории «Базары», но без базара (в списке для клиента это группа «Без базара»). */
  cleanBazaar(body) {
    const name = cleanStr(body && body.name, 40), uz = cleanStr(body && body.uz, 40);
    if (name.length < 2 && uz.length < 2) return null;
    const ru = name.length >= 2 ? name : uz;
    const out = { name: ru, uz: uz.length >= 2 && uz.toLowerCase() !== ru.toLowerCase() ? uz : '' };
    if (body && body.how !== undefined) out.how = cleanHow(body.how);
    if (body && body.howUz !== undefined) out.howUz = cleanHow(body.howUz);
    return out;
  }
  async adminBazaars(request, path, method) {
    const dup = (list, c, except) => list.some(x => x.id !== except
      && [x.name, x.uz].filter(Boolean).some(n => [c.name, c.uz].filter(Boolean).some(m => n.toLowerCase() === m.toLowerCase())));
    if (path === '/api/hub/admin/bazaars' && method === 'GET') return json({ bazaars: await this.bazaars(), max: MAX_BAZAARS });
    if (path === '/api/hub/admin/bazaars' && method === 'POST') {
      const r = await this.readBody(request, 8000);
      const c = r.err || !r.body || typeof r.body !== 'object' ? null : this.cleanBazaar(r.body);
      if (!c) return json({ error: 'bad_name' }, 400);
      const list = await this.bazaars();
      if (list.length >= MAX_BAZAARS) return json({ error: 'too_many' }, 409);
      if (dup(list, c, '')) return json({ error: 'bz_dup' }, 409);
      let id;
      do { id = 'b' + randId(4).toLowerCase(); } while (list.some(x => x.id === id));
      list.push(Object.assign({ id, name: c.name, uz: c.uz }, c.how ? { how: c.how } : {}, c.howUz ? { howUz: c.howUz } : {}));
      await this.st.put('bz', list);
      return json({ bazaars: list, id, max: MAX_BAZAARS });
    }
    const m = path.match(/^\/api\/hub\/admin\/bazaars\/(b[a-z0-9]{2,8})$/);
    if (!m) return null;
    const list = await this.bazaars(), cur = list.find(x => x.id === m[1]);
    if (!cur) return json({ error: 'not_found' }, 404);
    if (method === 'PUT') {
      const r = await this.readBody(request, 8000);
      const c = r.err || !r.body || typeof r.body !== 'object' ? null : this.cleanBazaar(r.body);
      if (!c) return json({ error: 'bad_name' }, 400);
      if (dup(list, c, cur.id)) return json({ error: 'bz_dup' }, 409);
      cur.name = c.name;
      cur.uz = c.uz;
      // текст «Как это работает» меняется только если пришёл; пустой убирает его
      for (const k of ['how', 'howUz']) if (c[k] !== undefined) { if (c[k]) cur[k] = c[k]; else delete cur[k]; }
      await this.st.put('bz', list);
      return json({ bazaars: list, max: MAX_BAZAARS });
    }
    if (method === 'DELETE') {
      const rest = list.filter(x => x.id !== cur.id);
      await this.st.put('bz', rest);
      for (const rec of await this.allRecs()) {
        if (rec.bz !== cur.id) continue;
        rec.bz = '';
        await this.st.put('d:' + rec.id, rec);
        // выбор сбрасывается и в самом хранилище продавца; сбой не мешает: лишний номер всё равно не найдётся в списке
        try { await shopCall(this.env, rec.id, '/__/set-cat', { cat: 'bazaar', bz: '' }); } catch (e) { console.error('bazaar reset failed', e && e.message || e); }
      }
      return json({ bazaars: rest, max: MAX_BAZAARS });
    }
    return null;
  }
  async adminPeople(request, path, method) {
    if (path === '/api/hub/admin/people' && method === 'GET') return json(await this.peopleState());
    if (path === '/api/hub/admin/people/list' && method === 'GET') return json(await this.peopleSeen());
    if (path === '/api/hub/admin/terr' && method === 'POST') {
      const r = await this.readBody(request, 4000);
      const names = r.body && Array.isArray(r.body.names) ? r.body.names.filter(x => typeof x === 'string') : null;
      if (r.err || !names || !names.length) return json({ error: 'bad_name' }, 400);
      const added = await this.addTerr(names);
      if (!added) return json({ error: (await this.terrs()).length >= MAX_TERR ? 'too_many' : 'terr_dup' }, 409);
      return json(await this.peopleState());
    }
    const tm = path.match(/^\/api\/hub\/admin\/terr\/(t[a-z0-9]{2,8})$/);
    if (tm) {
      const terrs = await this.terrs(), t = terrs.find(x => x.id === tm[1]);
      if (!t) return json({ error: 'not_found' }, 404);
      if (method === 'PUT') {
        const r = await this.readBody(request, 1000);
        const name = r.body && typeof r.body === 'object' ? cleanStr(r.body.name, 40) : '';
        if (r.err || name.length < 2) return json({ error: 'bad_name' }, 400);
        if (terrs.some(x => x.id !== t.id && x.name.toLowerCase() === name.toLowerCase())) return json({ error: 'terr_dup' }, 409);
        t.name = name;
        await this.st.put('terr', terrs);
        return json(await this.peopleState());
      }
      if (method === 'DELETE') {
        if ([...(await this.st.list({ prefix: 'b:' })).values()].some(b => b.terr === t.id)) return json({ error: 'terr_used' }, 409);
        await this.st.put('terr', terrs.filter(x => x.id !== t.id));
        for (const a of await this.allAgents()) if ((a.terr || []).includes(t.id)) { a.terr = a.terr.filter(x => x !== t.id); await this.st.put('a:' + a.id, a); }
        return json(await this.peopleState());
      }
    }
    if (path === '/api/hub/admin/agents' && method === 'POST') {
      const r = await this.readBody(request, 3000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const name = cleanStr(r.body.name, 60);
      if (name.length < 2) return json({ error: 'bad_name' }, 400);
      const idx = (await this.st.get('ax')) || [];
      if (idx.length >= MAX_AGENTS) return json({ error: 'too_many' }, 409);
      const c = await this.pickCode(r.body.code);
      if (c.err) return json({ error: c.err }, c.err === 'code_taken' ? 409 : 400);
      const valid = new Set((await this.terrs()).map(t => t.id));
      const terr = (Array.isArray(r.body.terr) ? r.body.terr : []).filter(x => valid.has(x)).filter((x, i, a) => a.indexOf(x) === i);
      let id;
      do { id = 'a' + randId(5).toLowerCase(); } while (idx.includes(id));
      await this.st.put({ ['a:' + id]: { id, name, on: true, hash: c.hash, since: new Date().toISOString(), uid: 0, terr }, ax: idx.concat([id]) });
      return json(Object.assign(await this.peopleState(), { code: c.code, agentId: id }));
    }
    const am = path.match(/^\/api\/hub\/admin\/agents\/(a[a-z0-9]{3,10})(\/code|\/stats)?$/);
    if (am) {
      const a = await this.st.get('a:' + am[1]);
      if (!a) return json({ error: 'not_found' }, 404);
      // итоги агента площадки за месяц: те же, что видит сам агент в «План и итоги»
      if (am[2] === '/stats' && method === 'GET') return json(await this.agentStats({ r: 'agent', ag: a }, a.id, new URL(request.url).searchParams.get('mon')));
      if (am[2] === '/stats') return json({ error: 'not_found' }, 404);
      const r = await this.readBody(request, 8000);
      if (r.err) return json({ error: 'bad_request' }, 400);
      const b = r.body && typeof r.body === 'object' ? r.body : {};
      if (am[2] && method === 'POST') {
        const c = await this.pickCode(b.code, a.id);
        if (c.err) return json({ error: c.err }, c.err === 'code_taken' ? 409 : 400);
        if (a.uid) await this.st.delete('agu:' + a.uid);   // прежний аккаунт теряет доступ
        a.hash = c.hash; a.uid = 0;
        await this.st.put('a:' + a.id, a);
        return json(Object.assign(await this.peopleState(), { code: c.code, agentId: a.id }));
      }
      if (!am[2] && method === 'DELETE') {
        // агент удаляется совсем: доступ закрывается, его магазины остаются в базе без агента
        if (a.uid) await this.st.delete('agu:' + a.uid);
        const upd = {}, now = new Date().toISOString();
        (await this.st.list({ prefix: 'b:' })).forEach(rec => { if (rec.agent === a.id) { rec.agent = ''; rec.ver = (Number(rec.ver) || 0) + 1; rec.upd = now; upd['b:' + rec.id] = rec; } });
        if (Object.keys(upd).length) await this.st.put(upd);
        await this.st.put('ax', ((await this.st.get('ax')) || []).filter(x => x !== a.id));
        await this.st.delete('a:' + a.id);
        return json(await this.peopleState());
      }
      if (!am[2] && method === 'PUT') {
        if (typeof b.on === 'boolean') a.on = b.on;
        if (b.name !== undefined) { const n = cleanStr(b.name, 60); if (n.length < 2) return json({ error: 'bad_name' }, 400); a.name = n; }
        if (b.terr !== undefined) {
          if (!Array.isArray(b.terr)) return json({ error: 'bad_request' }, 400);
          const valid = new Set((await this.terrs()).map(t => t.id));
          a.terr = b.terr.filter(x => valid.has(x)).filter((x, i, arr) => arr.indexOf(x) === i);
        }
        const pe = agPlanPct(b, a);
        if (pe) return json({ error: pe }, 400);
        if (b.kx !== undefined && agWrAny(agKpi(a))) { const have = new Set((await this.terrs()).map(t => t.id)); if (!agWrIds(agKpi(a)).every(t => have.has(t))) return json({ error: 'bad_terr' }, 400); }
        await this.st.put('a:' + a.id, a);
        return json(await this.peopleState());
      }
    }
    // склад Sarbon: кладовщики и ставка перевозки
    if (path === '/api/hub/admin/whrate' && method === 'PUT') {
      const r = await this.readBody(request, 300);
      const rate = r.body && typeof r.body === 'object' ? r.body.rate : undefined;
      if (r.err || !Number.isInteger(rate) || rate < 0 || rate > WH_RATE_MAX) return json({ error: 'bad_rate' }, 400);
      await this.st.put('whrate', rate);
      return json(await this.peopleState());
    }
    const bzOk = async v => v === '' || v === undefined || v === null || (await this.bazaars()).some(b => b.id === v);
    if (path === '/api/hub/admin/wh' && method === 'POST') {
      const r = await this.readBody(request, 3000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const name = cleanStr(r.body.name, 60);
      if (name.length < 2) return json({ error: 'bad_name' }, 400);
      const idx = (await this.st.get('wx')) || [];
      if (idx.length >= MAX_WH) return json({ error: 'too_many' }, 409);
      if (!(await bzOk(r.body.bz))) return json({ error: 'bad_request' }, 400);
      const c = await this.pickCode(r.body.code);
      if (c.err) return json({ error: c.err }, c.err === 'code_taken' ? 409 : 400);
      let id;
      do { id = 'w' + randId(5).toLowerCase(); } while (idx.includes(id));
      await this.st.put({ ['w:' + id]: { id, name, on: true, hash: c.hash, since: new Date().toISOString(), uid: 0, bz: r.body.bz || '' }, wx: idx.concat([id]) });
      return json(Object.assign(await this.peopleState(), { code: c.code, whId: id }));
    }
    const wm = path.match(/^\/api\/hub\/admin\/wh\/(w[a-z0-9]{3,10})(\/code)?$/);
    if (wm) {
      const w = await this.st.get('w:' + wm[1]);
      if (!w) return json({ error: 'not_found' }, 404);
      const r = await this.readBody(request, 3000);
      if (r.err) return json({ error: 'bad_request' }, 400);
      const b = r.body && typeof r.body === 'object' ? r.body : {};
      if (wm[2] && method === 'POST') {
        const c = await this.pickCode(b.code, w.id);
        if (c.err) return json({ error: c.err }, c.err === 'code_taken' ? 409 : 400);
        if (w.uid) await this.st.delete('wu:' + w.uid);   // прежний аккаунт теряет доступ
        w.hash = c.hash; w.uid = 0;
        await this.st.put('w:' + w.id, w);
        return json(Object.assign(await this.peopleState(), { code: c.code, whId: w.id }));
      }
      if (!wm[2] && method === 'DELETE') {
        if (w.uid) await this.st.delete('wu:' + w.uid);
        await this.st.put('wx', ((await this.st.get('wx')) || []).filter(x => x !== w.id));
        await this.st.delete('w:' + w.id);
        return json(await this.peopleState());
      }
      if (!wm[2] && method === 'PUT') {
        if (typeof b.on === 'boolean') w.on = b.on;
        if (b.name !== undefined) { const n = cleanStr(b.name, 60); if (n.length < 2) return json({ error: 'bad_name' }, 400); w.name = n; }
        if (b.bz !== undefined) { if (!(await bzOk(b.bz))) return json({ error: 'bad_request' }, 400); w.bz = b.bz || ''; }
        await this.st.put('w:' + w.id, w);
        return json(await this.peopleState());
      }
    }
    if (path === '/api/hub/admin/base/import' && method === 'POST') return json(Object.assign(await this.importClients(), { state: await this.peopleState() }));
    return null;
  }
  /* Один раз (и безопасно повторно) переносит клиентов всех дистрибьюторов в общую базу. Кто уже есть (по телефону или названию с адресом), не добавляется, а привязывается. */
  async importClients() {
    const byPhone = await this.st.list({ prefix: 'bp:' }), byName = await this.st.list({ prefix: 'bk:' }), byUid = await this.st.list({ prefix: 'bu:' });
    let n = (await this.st.get('bn')) || 0, added = 0, linked = 0, skipped = 0;
    const now = new Date().toISOString(), upd = {}, touched = new Map();
    for (const shop of await this.allRecs()) {
      const r = await shopCall(this.env, shop.id, '/__/clients', {});
      for (const c of (r.data && Array.isArray(r.data.clients) ? r.data.clients : [])) {
        const uid = Number(c.uid);
        const name = cleanStr(c.org, 60) || cleanStr(c.name, 60), phone = cleanStr(c.phone, 25), addr = cleanStr(c.addr, 200);
        if (!Number.isSafeInteger(uid) || byUid.has('bu:' + uid) || name.length < 2 || !phoneOk(phone)) { skipped++; continue; }
        const k = nameKey(name, addr);
        const ex = byPhone.get('bp:' + phoneKey(phone)) || (k && byName.get('bk:' + k)) || '';
        if (ex) {
          byUid.set('bu:' + uid, ex); upd['bu:' + uid] = ex;
          const rec = touched.get(ex) || await this.st.get('b:' + ex);
          if (rec && !rec.uid) { rec.uid = uid; touched.set(ex, rec); }
          linked++;
          continue;
        }
        if (n >= MAX_BASE) { skipped++; continue; }
        let id;
        do { id = 'b' + randId(7).toLowerCase(); } while (upd['b:' + id]);
        const rec = { id, name, phone, addr, terr: '', st: 'new', note: '', agent: '', uid, chk: false, ver: 0, src: 'import', created: now, upd: now };
        upd['b:' + id] = rec; upd['bu:' + uid] = id; upd['bp:' + phoneKey(phone)] = id;
        byPhone.set('bp:' + phoneKey(phone), id); byUid.set('bu:' + uid, id);
        if (k) { upd['bk:' + k] = id; byName.set('bk:' + k, id); }
        n++; added++;
      }
    }
    touched.forEach((rec, id) => { upd['b:' + id] = rec; });
    upd.bn = n;
    const keys = Object.keys(upd);
    for (let i = 0; i < keys.length; i += 100) { const part = {}; keys.slice(i, i + 100).forEach(k => { part[k] = upd[k]; }); await this.st.put(part); }
    return { added, linked, skipped };
  }
  /* Вход агента по коду. Ошибки считаются в том же счётчике, что и у /admin. */
  async tryAgentCode(code, uid) {
    const f = (await this.st.get('fail:' + uid)) || { n: 0, until: 0 };
    if (f.until > Date.now()) return { r: 'locked' };
    const h = await sha256hex('code:' + String(code || ''));
    let ag = null;
    for (const a of await this.allAgents()) if (a.hash && safeEq(h, a.hash) && !ag) ag = a;
    if (!ag || !ag.on) {
      f.n += 1;
      if (f.n >= 8) { f.n = 0; f.until = Date.now() + 3600 * 1000; }
      await this.st.put('fail:' + uid, f);
      return { r: 'bad' };
    }
    if (f.n || f.until) await this.st.delete('fail:' + uid);
    const prev = ag.uid && ag.uid !== uid ? ag.uid : 0, fresh = ag.uid !== uid;
    if (prev) await this.st.delete('agu:' + prev);
    ag.uid = uid;
    await this.st.put({ ['a:' + ag.id]: ag, ['agu:' + uid]: ag.id });
    return { r: 'ok', ag, fresh, prev };
  }

  /* Вход кладовщика по коду. Ошибки считаются в том же счётчике, что и у /admin. */
  async tryWhCode(code, uid) {
    const f = (await this.st.get('fail:' + uid)) || { n: 0, until: 0 };
    if (f.until > Date.now()) return { r: 'locked' };
    const h = await sha256hex('code:' + String(code || ''));
    let w = null;
    for (const x of await this.allWh()) if (x.hash && safeEq(h, x.hash) && !w) w = x;
    if (!w || !w.on) {
      f.n += 1;
      if (f.n >= 8) { f.n = 0; f.until = Date.now() + 3600 * 1000; }
      await this.st.put('fail:' + uid, f);
      return { r: 'bad' };
    }
    if (f.n || f.until) await this.st.delete('fail:' + uid);
    const prev = w.uid && w.uid !== uid ? w.uid : 0, fresh = w.uid !== uid;
    if (prev) await this.st.delete('wu:' + prev);
    w.uid = uid;
    await this.st.put({ ['w:' + w.id]: w, ['wu:' + uid]: w.id });
    return { r: 'ok', w, fresh, prev };
  }

  /* --- приложение --- */
  async auth(request) {
    if (!this.env.BOT_TOKEN) return { err: 'no_token' };
    return verifyInitData(request.headers.get('x-init-data') || '', this.env.BOT_TOKEN);
  }
  /* Главный экран: дистрибьюторы, у которых есть товары и которые не отключены. Без входа через Telegram виден только список. */
  /* --- витрина для покупателей: «магазинов заказывает» и «Популярное сейчас» --- */
  /* Собирает у всех включённых продавцов, кто заказывал и что чаще берут, и кладёт в кэш. Вызывается утром по расписанию. */
  async popBuild() {
    const recs = (await this.allRecs()).filter(r => r.on && r.items > 0);
    const buyers = new Set(), all = [];
    for (let i = 0; i < recs.length; i += 8) {
      await Promise.all(recs.slice(i, i + 8).map(async rec => {
        try {
          const d = (await shopCall(this.env, rec.id, '/__/pop', {})).data;
          if (!d || typeof d !== 'object') return;
          (Array.isArray(d.uids) ? d.uids : []).forEach(u => { if (Number.isSafeInteger(u)) buyers.add(u); });
          (Array.isArray(d.top) ? d.top : []).forEach(x => all.push(Object.assign({}, x, { did: rec.id })));
        } catch (e) { console.error('pop shop failed', rec.id, e && e.message || e); }
      }));
    }
    all.sort((x, y) => y.n - x.n || (x.did + x.id < y.did + y.id ? -1 : 1));
    const pop = { at: Date.now(), b: buyers.size, top: all.slice(0, POP_SHOW * 3) };
    await this.st.put('pop', pop);
    return pop;
  }
  /* Кэш витрины. Если его нет совсем или он старше 36 часов (расписание не сработало), собирает заново; одновременные запросы ждут один расчёт. */
  async popGet() {
    const c = await this.st.get('pop');
    if (c && typeof c === 'object' && Date.now() - Number(c.at) < POP_STALE_MS) return c;
    if (!this.popP) this.popP = this.popBuild().catch(e => { console.error('pop build failed', e && e.message || e); return c || null; }).finally(() => { this.popP = null; });
    return await this.popP;
  }
  /* Что видят покупатели. Мало данных — поле пустое, и экран ничего не рисует: items пусто при меньше POP_MIN_ITEMS товаров, b = 0 при меньше POP_MIN_BUYERS магазинов. Продавцы, которых уже нет в списке, пропускаются. */
  popPub(c, recs) {
    if (!c || typeof c !== 'object') return { b: 0, items: [] };
    const ids = new Set(recs.map(r => r.id));
    const items = (Array.isArray(c.top) ? c.top : []).filter(x => ids.has(x.did)).slice(0, POP_SHOW);
    return { b: Number(c.b) >= POP_MIN_BUYERS ? Number(c.b) : 0, items: items.length >= POP_MIN_ITEMS ? items : [] };
  }
  async publicList(request) {
    const recs = (await this.allRecs()).filter(r => r.on && r.items > 0);
    const terrs = (await this.terrs()).map(t => ({ id: t.id, name: t.name }));
    const out = { title: await this.title(), about: await this.about(), shops: recs.map(pubRec), terrs, bazaars: await this.bazaars() };
    out.pop = this.popPub(await this.popGet(), recs);
    const au = await this.auth(request);
    if (au.user) {
      await this.touchPerson(au.user);
      const sells = await this.sellsOf(au.user.id);
      const all = await this.allRecs();
      const mine = sells.map(id => all.find(r => r.id === id)).filter(Boolean);
      out.me = {
        id: au.user.id, owner: (await this.owners()).includes(au.user.id), region: cleanRegion(await this.st.get('reg:' + au.user.id)),
        // ссылка на каталог нужна продавцу, чтобы раздать её клиентам
        sells: await Promise.all(mine.map(async r => ({ id: r.id, name: r.name, logo: cleanLogoV(r.logo), link: await this.link(r.id) })))
      };
      // у владельца на вкладке «Проверка» горит число товаров, которые ждут решения
      if (out.me.owner) out.me.modN = all.reduce((n, r) => n + (Number(r.wait) || 0), 0);
      // и число обращений («Написать нам»), которые ещё не решены
      if (out.me.owner) out.me.fbn = Number(await this.st.get('fbn')) || 0;
      // и число заявок «Стать продавцом», которые ждут решения
      if (out.me.owner) out.me.apn = Number(await this.st.get('apn')) || 0;
      // и число новых точек от агентов, которые ждут проверки
      if (out.me.owner) out.me.ptn = (await this.st.list({ prefix: 'bw:' })).size;
      // доставщик: у каких дистрибьюторов человек возит заказы (запись сверяется с хранилищем, снятые и удалённые пропадают)
      const dl = (await this.st.get('dls:' + au.user.id)) || [];
      if (dl.length) {
        const alive = [], keep = [];
        for (const did of dl) {
          const rec = all.find(r => r.id === did);
          if (!rec) continue;
          const r = await shopCall(this.env, did, '/__/courier-of', { uid: au.user.id });
          if (r.ok && r.data && r.data.courier === null) continue;     // доставщиком больше не является
          keep.push(did);
          if (r.ok && r.data && r.data.courier) alive.push({ id: did, name: rec.name });
        }
        if (keep.length !== dl.length) { if (keep.length) await this.st.put('dls:' + au.user.id, keep); else await this.st.delete('dls:' + au.user.id); }
        if (alive.length) out.me.delivers = alive;
      }
      const ag = await this.agentOf(au.user.id);
      if (ag) out.me.agent = { id: ag.id, name: ag.name, terr: ag.terr || [], link: await this.agentLink(ag.id) };
      // свой агент продавца: у каких компаний и в каких районах
      const sa = await this.sagOf(au.user.id);
      if (sa.length) out.me.sagent = sa.map(x => ({ id: x.d, name: x.cn, terr: x.terr }));
      const wh0 = await this.whOf(au.user.id);
      if (wh0) out.me.wh = { id: wh0.id, name: wh0.name, bz: wh0.bz || '' };
      // данные магазина из общей базы: форма заказа подставляется сама, на любом телефоне и у любого дистрибьютора
      const bid = await this.st.get('bu:' + au.user.id), br = bid ? await this.st.get('b:' + bid) : null;
      if (br) out.me.card = { name: br.name, phone: br.phone, addr: br.addr || '', terr: terrs.some(t => t.id === br.terr) ? br.terr : '', ver: Number(br.ver) || 0 };
    }
    return json(out);
  }
  async api(request, path, method) {
    const au = await this.auth(request);
    if (au.err) return json({ error: au.err }, au.err === 'no_token' ? 500 : 401);
    await this.touchPerson(au.user);
    const uid = au.user.id;

    if (path === '/api/hub/orders' && method === 'GET') {
      const all = await this.allRecs();
      const list = (await this.userShops(uid)).filter(did => all.some(x => x.id === did));   // удалённые продавцы пропускаются
      const got = await Promise.all(list.map(async did => {
        const r = await shopCall(this.env, did, '/__/my-orders', { uid });
        const rec = all.find(x => x.id === did);
        return ((r.data && r.data.orders) || []).map(o => Object.assign({}, o, { did, shopName: rec ? rec.name : did }));
      }));
      const orders = [].concat(...got).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return json({ orders });
    }

    // долг магазина по всем дистрибьюторам, у которых он заказывал; full=1 добавляет заказы, оплаты и контакты
    // «Тара и инвентарь» магазина: сколько штук лежит у него от каждой компании, где он покупал
    if (path === '/api/hub/tara' && method === 'GET') {
      const all = await this.allRecs();
      const list = (await this.userShops(uid)).filter(did => all.some(x => x.id === did));
      const got = await Promise.all(list.map(async did => {
        try {
          const r = await shopCall(this.env, did, '/__/my-tara', { uid });
          const rec = all.find(x => x.id === did);
          return r.ok && r.data && r.data.has ? { did, shopName: rec ? rec.name : did, t: Number(r.data.t) || 0, i: Number(r.data.i) || 0, l: Array.isArray(r.data.l) ? r.data.l.slice(0, 40).map(x => ({ n: String(x.n || '').slice(0, 40), k: x.k === 'i' ? 'i' : 't', v: Number(x.v) || 0 })) : [] } : null;
        } catch (e) { return null; }
      }));
      const items = got.filter(Boolean).sort((a, b) => (b.t + b.i) - (a.t + a.i));
      return json({ items, t: items.reduce((s, x) => s + x.t, 0), i: items.reduce((s, x) => s + x.i, 0) });
    }
    if (path === '/api/hub/debts' && method === 'GET') {
      const full = new URL(request.url).searchParams.get('full') === '1';
      const all = await this.allRecs();
      const list = (await this.userShops(uid)).filter(did => all.some(x => x.id === did));
      const got = await Promise.all(list.map(async did => {
        const r = await shopCall(this.env, did, '/__/my-debt', { uid, full });
        const rec = all.find(x => x.id === did), d = r.data && r.data.debt;
        return d ? Object.assign({}, d, { did, shopName: rec ? rec.name : did }) : null;
      }));
      const debts = got.filter(Boolean).sort((a, b) => (b.over > 0) - (a.over > 0) || b.bal - a.bal);
      return json({ debts, n: debts.length, total: debts.reduce((t, d) => t + d.bal, 0), over: debts.reduce((t, d) => t + d.over, 0), late: debts.filter(d => d.days > 0).length, ask: debts.reduce((t, d) => t + (d.ask || 0), 0) });
    }

    // магазин отвечает «Верно» / «Не так» на запись о выдаче в долг или оплате
    if (path === '/api/hub/debts/confirm' && method === 'POST') {
      const r = await this.readBody(request, 500);
      const b = r.body && typeof r.body === 'object' ? r.body : null;
      if (r.err || !b || !validDid(b.did) || !Number.isInteger(Number(b.n)) || typeof b.ok !== 'boolean') return json({ error: 'bad_request' }, 400);
      if (!(await this.userShops(uid)).includes(b.did) || !(await this.getRec(b.did))) return json({ error: 'not_found' }, 404);
      const sc = await shopCall(this.env, b.did, '/__/my-confirm', { uid, n: Number(b.n), ok: b.ok });
      if (!sc.ok) return json({ error: (sc.data && sc.data.error) || 'server' }, sc.status || 500);
      return json({ debt: sc.data.debt ? Object.assign({}, sc.data.debt, { did: b.did, shopName: (await this.getRec(b.did)).name }) : null });
    }

    // склад Sarbon: кладовщик видит заказы продавцов-базаров (своего базара, если задан) и принимает их с весом
    if (path === '/api/hub/wh' || path === '/api/hub/wh/receive' || path === '/api/hub/wh/sent' || path === '/api/hub/wh/unsent') {
      const w = await this.whOf(uid);
      if (!w) return json({ error: 'forbidden' }, 403);
      const sellers = async () => (await this.allRecs()).filter(r => cleanCat(r.cat) === 'bazaar' && (!w.bz || r.bz === w.bz));
      if (path === '/api/hub/wh' && method === 'GET') {
        const recs = await sellers();
        const got = await Promise.all(recs.map(async rec => {
          const r = await shopCall(this.env, rec.id, '/__/wh-list', {});
          return ((r.data && r.data.orders) || []).map(o => Object.assign({}, o, { did: rec.id, shopName: rec.name, bz: cleanBz(rec.bz) }));
        }));
        const orders = [].concat(...got).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).slice(0, 400);
        return json({ wh: { id: w.id, name: w.name, bz: w.bz || '' }, rate: await this.whRate(), orders });
      }
      if (path === '/api/hub/wh/receive' && method === 'POST') {
        const r = await this.readBody(request, 500);
        const b = r.body && typeof r.body === 'object' ? r.body : null;
        if (r.err || !b || !validDid(b.did) || !validId(b.id) || typeof b.kg !== 'number' || !(b.kg > 0) || b.kg > WH_KG_MAX) return json({ error: 'bad_request' }, 400);
        const rec = await this.getRec(b.did);
        if (!rec || !(await sellers()).some(x => x.id === rec.id)) return json({ error: 'not_found' }, 404);
        const sc = await shopCall(this.env, rec.id, '/__/wh-receive', { id: b.id, kg: b.kg, rate: await this.whRate(), name: w.name, uid, origin: this.origin });
        if (!sc.ok) return json({ error: (sc.data && sc.data.error) || 'server', order: sc.data && sc.data.order ? Object.assign({}, sc.data.order, { did: rec.id, shopName: rec.name }) : undefined }, sc.status || 500);
        return json({ order: Object.assign({}, sc.data.order, { did: rec.id, shopName: rec.name, bz: cleanBz(rec.bz) }), first: !!sc.data.first });
      }
      // «Отправлен в Навои» и возврат из отправленных
      if ((path === '/api/hub/wh/sent' || path === '/api/hub/wh/unsent') && method === 'POST') {
        const r = await this.readBody(request, 500);
        const b = r.body && typeof r.body === 'object' ? r.body : null;
        if (r.err || !b || !validDid(b.did) || !validId(b.id)) return json({ error: 'bad_request' }, 400);
        const rec = await this.getRec(b.did);
        if (!rec || !(await sellers()).some(x => x.id === rec.id)) return json({ error: 'not_found' }, 404);
        const sc = await shopCall(this.env, rec.id, path === '/api/hub/wh/sent' ? '/__/wh-sent' : '/__/wh-unsent', { id: b.id, name: w.name, uid, origin: this.origin });
        if (!sc.ok) return json({ error: (sc.data && sc.data.error) || 'server', order: sc.data && sc.data.order ? Object.assign({}, sc.data.order, { did: rec.id, shopName: rec.name, bz: cleanBz(rec.bz) }) : undefined }, sc.status || 500);
        return json({ order: Object.assign({}, sc.data.order, { did: rec.id, shopName: rec.name, bz: cleanBz(rec.bz) }) });
      }
      return json({ error: 'not_found' }, 404);
    }

    // покупатель отмечает, что получил заказ, отправленный складом в Навои
    if (path === '/api/hub/orders/got' && method === 'POST') {
      const r = await this.readBody(request, 500);
      const b = r.body && typeof r.body === 'object' ? r.body : null;
      if (r.err || !b || !validDid(b.did) || !validId(b.id)) return json({ error: 'bad_request' }, 400);
      if (!(await this.userShops(uid)).includes(b.did) || !(await this.getRec(b.did))) return json({ error: 'not_found' }, 404);
      const sc = await shopCall(this.env, b.did, '/__/my-got', { id: b.id, uid, origin: this.origin });
      const rec = await this.getRec(b.did);
      const tag = o => o ? Object.assign({}, o, { did: b.did, shopName: rec ? rec.name : b.did }) : undefined;
      if (!sc.ok) return json({ error: (sc.data && sc.data.error) || 'server', order: tag(sc.data && sc.data.order) }, sc.status || 500);
      return json({ order: tag(sc.data.order), closed: !!sc.data.closed });
    }
    // оценка доставки: магазин ставит звёзды своему выданному заказу
    if (path === '/api/hub/orders/rate' && method === 'POST') {
      const r = await this.readBody(request, 2000);
      const b = r.body && typeof r.body === 'object' ? r.body : null;
      if (r.err || !b || !validDid(b.did) || !validId(b.id)) return json({ error: 'bad_request' }, 400);
      if (!(await this.userShops(uid)).includes(b.did) || !(await this.getRec(b.did))) return json({ error: 'not_found' }, 404);
      const sc = await shopCall(this.env, b.did, '/__/my-rate', { id: b.id, uid, s: b.s, k: b.k, c: b.c, origin: this.origin });
      const rec = await this.getRec(b.did);
      const tag = o => o ? Object.assign({}, o, { did: b.did, shopName: rec ? rec.name : b.did }) : undefined;
      if (!sc.ok) return json({ error: (sc.data && sc.data.error) || 'server', order: tag(sc.data && sc.data.order) }, sc.status || 500);
      return json({ order: tag(sc.data.order) });
    }

    // выход из роли продавца: человек теряет доступ только к одной компании; компания, данные и другие продавцы не меняются
    // check:true только сообщает, останется ли компания без продавцов (для предупреждения в окне подтверждения)
    if (path === '/api/hub/leave' && method === 'POST') {
      const r = await this.readBody(request, 500);
      const b = r.body && typeof r.body === 'object' ? r.body : null;
      if (r.err || !b || !validDid(b.did)) return json({ error: 'bad_request' }, 400);
      if (!(await this.sellsOf(uid)).includes(b.did)) return json({ error: 'not_found' }, 404);
      const rec = await this.getRec(b.did);
      if (!rec) { await this.setSeller(uid, b.did, false); return json({ ok: true, alone: false, name: '' }); }
      const cur = await shopCall(this.env, b.did, '/__/admins', {});
      if (!cur.ok || !cur.data || !Array.isArray(cur.data.admins)) return json({ error: 'server' }, 502);
      const alone = !cur.data.admins.some(x => x !== uid);
      if (b.check === true) return json({ alone, name: rec.name });
      const res = await shopCall(this.env, b.did, '/__/admin-remove', { uid });
      if (!res.ok || !res.data) return json({ error: 'server' }, 502);
      await this.setSeller(uid, b.did, false, res.data.admins);
      return json({ ok: true, alone, name: rec.name });
    }

    // «Написать нам»: любой вошедший человек пишет владельцу площадки об ошибке или новой функции (не больше FB_DAY в день)
    if (path === '/api/hub/feedback' && method === 'POST') {
      const r = await this.readBody(request, 8000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const res = await this.feedbackAdd(au.user, r.body);
      if (res.err) return json({ error: res.err }, res.err === 'limit' ? 429 : 400);
      return json({ ok: true, id: res.item.id });
    }

    // «Стать продавцом»: заявка (GET — что с моей заявкой, POST — подать) и вход по коду, который выдал владелец
    if (path === '/api/hub/apply' && method === 'GET') return json(await this.applyState(uid));
    if (path === '/api/hub/apply' && method === 'POST') {
      const r = await this.readBody(request, 4000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const res = await this.applyAdd(au.user, r.body);
      if (res.err) return json({ error: res.err }, res.err === 'limit' ? 429 : res.err === 'pending' || res.err === 'approved' || res.err === 'already_seller' ? 409 : 400);
      return json({ ok: true, state: await this.applyState(uid) });
    }
    if (path === '/api/hub/seller-code' && method === 'POST') {
      const r = await this.readBody(request, 500);
      const code = r.body && typeof r.body === 'object' && typeof r.body.code === 'string' ? r.body.code.trim().slice(0, 64) : '';
      if (r.err || !code) return json({ error: 'bad_request' }, 400);
      const res = await this.tryCode(code, uid);
      if (res.r === 'locked') return json({ error: 'locked' }, 429);
      if (res.r === 'bad') return json({ error: 'bad_code' }, 403);
      if (res.r !== 'ok') return json({ error: 'server' }, 500);
      const rec = await this.getRec(res.did), sname = rec ? rec.name : res.did;
      if (res.fresh) await this.notifyOwners(biL(() => L('🔑 Вход по коду: ' + whoFull(au.user) + ' вошёл как ' + (res.owner ? 'владелец площадки' : 'продавец «' + sname + '»') + '.',
        '🔑 Kod bilan kirish: ' + whoFull(au.user) + (res.owner ? ' platforma egasi sifatida kirdi.' : ' «' + sname + '» sotuvchisi sifatida kirdi.'))), uid);
      return json({ ok: true, did: res.did, name: sname, owner: res.owner, fresh: res.fresh });
    }

    // регион магазина: запоминается, чтобы на другом телефоне список был тем же
    if (path === '/api/hub/region' && method === 'PUT') {
      const r = await this.readBody(request, 500);
      const reg = r.body && typeof r.body === 'object' ? r.body.region : undefined;
      if (r.err || (reg !== '' && !cleanRegion(reg))) return json({ error: 'bad_request' }, 400);
      if (reg) await this.st.put('reg:' + uid, reg); else await this.st.delete('reg:' + uid);
      return json({ region: reg });
    }

    // работа агента: визиты «Был» (агент и владелец)
    if (path.startsWith('/api/hub/agent/')) return await this.agentApi(request, path, method, uid);

    // база магазинов: смотрят владелец, агенты и дистрибьюторы; правят владелец и агенты
    if (path === '/api/hub/base' || path.startsWith('/api/hub/base/')) {
      const role = await this.baseRole(uid);
      if (!role) return json({ error: 'forbidden' }, 403);
      if (path === '/api/hub/base' && method === 'GET') { const u = new URL(request.url); return await this.baseList(await this.baseAs(role, uid, u.searchParams.get('as'), u.searchParams.get('sh')), u, uid); }
      const mm = path.match(/^\/api\/hub\/base\/(b[a-z0-9]{4,12})\/mine$/);
      if (mm && (method === 'GET' || method === 'PUT')) return await this.baseMine(role, uid, mm[1], method, request);
      const pm = path.match(/^\/api\/hub\/base\/(b[a-z0-9]{4,12})\/photo$/);
      if (pm) return await this.basePhoto(role, uid, pm[1], method, request);
      if (role.r === 'dist') return json({ error: 'forbidden' }, 403);
      // «Принять точку»: новую точку агента проверил владелец площадки
      const okm = path.match(/^\/api\/hub\/base\/(b[a-z0-9]{4,12})\/ok$/);
      if (okm && method === 'POST') {
        if (role.r !== 'owner') return json({ error: 'forbidden' }, 403);
        const r = await this.pointOk(okm[1], null);
        return r.err ? json({ error: r.err }, r.err === 'not_found' ? 404 : 403) : json({ item: baseOwn(r.item) });
      }
      const rd = await this.readBody(request, 3000);
      if (path === '/api/hub/base' && method === 'POST') {
        if (rd.err || !rd.body || typeof rd.body !== 'object') return json({ error: 'bad_request' }, 400);
        return await this.baseCreate(role, rd.body);
      }
      const mg = path.match(/^\/api\/hub\/base\/(b[a-z0-9]{4,12})\/merge$/);
      if (mg && method === 'POST') {
        if (rd.err || !rd.body || typeof rd.body !== 'object') return json({ error: 'bad_request' }, 400);
        return await this.baseMerge(role, mg[1], rd.body);
      }
      const bm = path.match(/^\/api\/hub\/base\/(b[a-z0-9]{4,12})$/);
      if (bm && method === 'PUT') {
        if (rd.err || !rd.body || typeof rd.body !== 'object') return json({ error: 'bad_request' }, 400);
        return await this.baseUpdate(role, bm[1], rd.body);
      }
      if (bm && method === 'DELETE') return await this.baseDelete(role, bm[1]);
      return json({ error: 'not_found' }, 404);
    }

    // дальше только владелец площадки
    if (!path.startsWith('/api/hub/admin/')) return json({ error: 'not_found' }, 404);
    if (!(await this.owners()).includes(uid)) return json({ error: 'forbidden' }, 403);
    if (path.startsWith('/api/hub/admin/mod')) return await this.adminMod(request, path, method);
    if (path.startsWith('/api/hub/admin/feedback')) {
      const res = await this.adminFeedback(request, path, method, au.user);
      if (res) return res;
    }
    if (path.startsWith('/api/hub/admin/apply')) {
      const res = await this.adminApply(request, path, method, au.user);
      if (res) return res;
    }
    if (path.startsWith('/api/hub/admin/people') || path.startsWith('/api/hub/admin/terr') || path.startsWith('/api/hub/admin/agents') || path.startsWith('/api/hub/admin/wh') || path === '/api/hub/admin/base/import') {
      const res = await this.adminPeople(request, path, method);
      if (res) return res;
    }
    if (path.startsWith('/api/hub/admin/bazaars')) {
      const res = await this.adminBazaars(request, path, method);
      if (res) return res;
    }
    if (path === '/api/hub/admin/shops' && method === 'GET') {
      const recs = await this.allRecs();
      return json({ title: await this.title(), max: MAX_SHOPS, shops: await Promise.all(recs.map(r => this.ownerRec(r))) });
    }
    if (path === '/api/hub/admin/shops' && method === 'POST') {
      const r = await this.readBody(request, 2000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      return await this.createShop(r.body);
    }
    if (path === '/api/hub/admin/title' && method === 'PUT') {
      const r = await this.readBody(request, 2000);
      if (r.err || !r.body || typeof r.body.title !== 'string') return json({ error: 'bad_request' }, 400);
      const t = cleanStr(r.body.title, 60) || HUB_TITLE;
      await this.st.put('title', t);
      return json({ title: t });
    }
    // видео товаров: канал и список всех видео
    if (path === '/api/hub/admin/video' && method === 'GET') return json(await this.videoState());
    if (path === '/api/hub/admin/video' && method === 'PUT') {
      const r = await this.readBody(request, 400);
      const ch = r.body && typeof r.body === 'object' ? cleanVch(r.body.ch) : '';
      if (r.err || !ch) return json({ error: 'bad_channel' }, 400);
      await this.st.put('vch', ch);
      return json(await this.videoState());
    }
    if (path === '/api/hub/admin/video/captions' && method === 'POST') {   // владелец переписывает подписи всех постов
      let done = 0, failed = 0;
      for (const rec of await this.allRecs()) {
        const r = await shopCall(this.env, rec.id, '/__/video-caps', {}), items = ((r.data && r.data.items) || []).slice(0, 60);
        const x = await this.videoEdit(rec.id, items);
        done += x.done; failed += x.failed;
      }
      return json({ done, failed });
    }
    if (path === '/api/hub/admin/video/remove' && method === 'POST') {
      const r = await this.readBody(request, 400);
      const b = r.body && typeof r.body === 'object' ? r.body : null;
      if (r.err || !b || !validDid(b.did) || !validId(b.id) || !(await this.getRec(b.did))) return json({ error: 'bad_request' }, 400);
      const sc = await shopCall(this.env, b.did, '/__/video-remove', { pid: b.id });
      return sc.data && sc.data.ok ? json(await this.videoState()) : json({ error: 'not_found' }, 404);
    }
    // «О нас»: вступление и контакты
    if (path === '/api/hub/admin/about' && method === 'PUT') {
      const r = await this.readBody(request, 8000);
      if (r.err || !r.body || typeof r.body !== 'object') return json({ error: 'bad_request' }, 400);
      const c = cleanAbout(r.body);
      if (c.err) return json({ error: c.err }, 400);
      await this.st.put('about', c.v);
      return json({ about: c.v });
    }
    // спорные записи по всем дистрибьюторам: владелец видит, где магазин и продавец не сошлись
    if (path === '/api/hub/admin/disputes' && method === 'GET') {
      const recs = await this.allRecs();
      const got = await Promise.all(recs.map(async rec => {
        const r = await shopCall(this.env, rec.id, '/__/disputes', {});
        return ((r.data && r.data.items) || []).map(x => Object.assign({}, x, { did: rec.id, shopName: rec.name }));
      }));
      return json({ items: [].concat(...got).sort((a, b) => String(b.t).localeCompare(String(a.t))).slice(0, 200) });
    }
    if (path === '/api/hub/admin/disputes/resolve' && method === 'POST') {
      const r = await this.readBody(request, 1000);
      const b = r.body && typeof r.body === 'object' ? r.body : null;
      const isH = !!b && validCid(b.cid);
      if (r.err || !b || !validDid(b.did) || (!isH && !Number.isSafeInteger(Number(b.uid))) || !Number.isInteger(Number(b.n))) return json({ error: 'bad_request' }, 400);
      if (!(await this.getRec(b.did))) return json({ error: 'not_found' }, 404);
      const sc = await shopCall(this.env, b.did, '/__/resolve', isH ? { cid: b.cid, n: Number(b.n), note: b.note, by: au.user } : { uid: Number(b.uid), n: Number(b.n), note: b.note, by: au.user });
      return json(sc.data || { error: 'server' }, sc.status || 500);
    }
    if (path === '/api/hub/admin/analytics' && method === 'GET') return await this.adminAnalytics(new URL(request.url));
    if (path === '/api/hub/admin/stats' && method === 'GET') {
      const rg = statRange(new URL(request.url).searchParams.get('period') || 'month');
      const recs = await this.allRecs();
      const rows = await Promise.all(recs.map(async rec => {
        const r = await shopCall(this.env, rec.id, '/__/stats', { from: rg.from, to: rg.to });
        const d = r.ok && r.data ? r.data : null;
        return { id: rec.id, name: rec.name, on: rec.on, pct: d ? d.pct : 0, n: d ? d.n : 0, base: d ? d.base : 0, cm: d ? d.cm : 0, active: d ? d.active : 0, err: !d };
      }));
      const total = rows.reduce((t, x) => ({ n: t.n + x.n, base: t.base + x.base, cm: t.cm + x.cm, active: t.active + x.active }), { n: 0, base: 0, cm: 0, active: 0 });
      return json({ period: rg.period, from: rg.from, to: rg.to, rows, total });
    }
    // оплата комиссии: по каждому дистрибьютору начислено, оплачено, что к оплате и платежи; владелец подтверждает, отклоняет, отменяет и записывает полученное
    if (path === '/api/hub/admin/comm' && method === 'GET') {
      const recs = await this.allRecs();
      const rows = await Promise.all(recs.map(async rec => {
        const r = await shopCall(this.env, rec.id, '/__/comm', {});
        const d = r.ok && r.data ? r.data : null;
        return { id: rec.id, name: rec.name, on: rec.on, err: !d, pct: d ? d.pct : 0, acc: d ? d.acc : 0, paid: d ? d.paid : 0, due: d ? d.due : 0, nw: d ? d.nw : 0, ws: d ? d.ws : 0, pays: d ? d.pays : [] };
      }));
      const total = rows.reduce((t, x) => ({ acc: t.acc + x.acc, paid: t.paid + x.paid, due: t.due + x.due, nw: t.nw + x.nw, ws: t.ws + x.ws }), { acc: 0, paid: 0, due: 0, nw: 0, ws: 0 });
      return json({ rows, total });
    }
    if (path === '/api/hub/admin/comm' && method === 'POST') {
      const r = await this.readBody(request, 1000);
      const b = r.body && typeof r.body === 'object' ? r.body : null;
      if (r.err || !b || !validDid(b.did) || !['ok', 'no', 'void', 'add'].includes(b.act)) return json({ error: 'bad_request' }, 400);
      if (!(await this.getRec(b.did))) return json({ error: 'not_found' }, 404);
      const sc = await shopCall(this.env, b.did, '/__/comm-act', { act: b.act, id: b.id, a: b.a, note: b.note, by: au.user, origin: this.origin });
      return json(sc.data || { error: 'server' }, sc.status || 500);
    }
    // категория дистрибьютора: владелец может поменять то, что выбрал продавец
    const cm = path.match(/^\/api\/hub\/admin\/shops\/([a-z0-9]{2,12})\/cat$/);
    if (cm && method === 'PUT') {
      const rec = await this.getRec(cm[1]);
      if (!rec) return json({ error: 'not_found' }, 404);
      const r = await this.readBody(request, 500);
      if (r.err || !r.body || typeof r.body !== 'object' || typeof r.body.cat !== 'string') return json({ error: 'bad_request' }, 400);
      const cat = cleanCat(r.body.cat);
      if (r.body.cat !== '' && !cat) return json({ error: 'bad_cat' }, 400);
      if (r.body.bz !== undefined && typeof r.body.bz !== 'string') return json({ error: 'bad_request' }, 400);
      // базар: не прислан — остаётся прежний, пустая строка снимает выбор, иначе он должен быть в списке
      let bz;
      if (cat === 'bazaar' && typeof r.body.bz === 'string') {
        if (r.body.bz !== '' && !(await this.bazaars()).some(x => x.id === r.body.bz)) return json({ error: 'bad_bz' }, 400);
        bz = r.body.bz;
      }
      const sc = await shopCall(this.env, rec.id, '/__/set-cat', bz === undefined ? { cat } : { cat, bz });
      if (!sc.ok) return json({ error: 'server' }, 500);
      rec.cat = cat;
      rec.bz = cat === 'bazaar' ? cleanBz(sc.data && sc.data.bz) : '';
      await this.st.put('d:' + rec.id, rec);
      return json({ shop: await this.ownerRec(rec) });
    }
    // юридическое название: владелец может поменять то, что написал продавец
    const lm = path.match(/^\/api\/hub\/admin\/shops\/([a-z0-9]{2,12})\/legal$/);
    if (lm && method === 'PUT') {
      const rec = await this.getRec(lm[1]);
      if (!rec) return json({ error: 'not_found' }, 404);
      const r = await this.readBody(request, 1000);
      if (r.err || !r.body || typeof r.body !== 'object' || typeof r.body.legal !== 'string') return json({ error: 'bad_request' }, 400);
      const sc = await shopCall(this.env, rec.id, '/__/set-legal', { legal: r.body.legal });
      if (!sc.ok) return json({ error: 'server' }, 500);
      rec.legal = cleanStr(sc.data && sc.data.legal, 80);
      await this.st.put('d:' + rec.id, rec);
      return json({ shop: await this.ownerRec(rec) });
    }
    const m = path.match(/^\/api\/hub\/admin\/shops\/([a-z0-9]{2,12})(\/code)?$/);
    if (m) {
      const rec = await this.getRec(m[1]);
      if (!rec) return json({ error: 'not_found' }, 404);
      if (!m[2] && method === 'DELETE') return await this.deleteShop(rec);
      const r = await this.readBody(request, 2000);
      if (r.err) return json({ error: 'bad_request' }, 400);
      if (m[2] && method === 'POST') return await this.resetCode(rec, r.body || {});
      if (!m[2] && method === 'PUT') {
        const b = r.body && typeof r.body === 'object' ? r.body : {};
        const hasOn = typeof b.on === 'boolean', hasPct = b.pct !== undefined;
        if (!hasOn && !hasPct) return json({ error: 'bad_request' }, 400);
        let pct;
        if (hasPct) {
          pct = cleanPct(b.pct);
          if (pct === null) return json({ error: 'bad_pct' }, 400);
          const sp = await shopCall(this.env, rec.id, '/__/cpct', { pct });
          if (!sp.ok) return json({ error: 'server' }, 500);
        }
        if (hasOn) {
          rec.on = b.on;
          await this.st.put('d:' + rec.id, rec);
          await shopCall(this.env, rec.id, '/__/off', { off: !rec.on });
        }
        return json(Object.assign({ shop: await this.ownerRec(rec) }, hasPct ? { pct } : {}));
      }
    }
    return json({ error: 'not_found' }, 404);
  }
  /* Аналитика продаж, владелец: только выданные заказы за период (7/30/90/365 дней), по всем дистрибьюторам или по одному (?sh=).
     Категории сводятся по названию, магазины по записи базы (номера аккаунтов наружу не уходят). */
  async adminAnalytics(url) {
    const sp = url.searchParams, d = Number(sp.get('days'));
    const days = RP_RANGES.includes(d) ? d : 30;
    const to = dayOf(new Date().toISOString()), from = addDays(to, -(days - 1));
    const recs = await this.allRecs();
    const sh = recs.some(r => r.id === sp.get('sh')) ? sp.get('sh') : '';
    const res = await Promise.all((sh ? recs.filter(r => r.id === sh) : recs).map(async r => ({ r, x: await shopCall(this.env, r.id, '/__/analytics', { from, to }) })));
    const um = await this.uidMap();
    const tot = { n: 0, sum: 0, shops: 0 }, cats = new Map(), prods = [], stores = new Map();
    let partial = false, failed = 0, since = '';
    for (const { r, x } of res) {
      const a = x.ok && x.data && x.data.tot ? x.data : null;
      if (!a) { failed++; continue; }
      tot.n += a.tot.n; tot.sum += a.tot.sum;
      if (a.tot.n > 0) tot.shops++;
      if (a.partial) partial = true;
      if (a.since && (!since || a.since < since)) since = a.since;
      for (const c of a.cats) {
        const key = String(c.name || '').trim().toLowerCase();
        const e = cats.get(key) || { name: c.name, uz: c.uz || '', n: 0, qty: 0, sum: 0 };
        e.n += c.n; e.qty = r2(e.qty + c.qty); e.sum += c.sum; if (!e.uz && c.uz) e.uz = c.uz;
        cats.set(key, e);
      }
      for (const p of a.prods) prods.push({ name: p.name, shop: r.id, shopName: r.name, n: p.n, qty: p.qty, sum: p.sum });
      for (const c of a.cls) {
        const bid = um.bidOf.get(Number(c.uid)), key = bid || 'u' + c.uid;
        const e = stores.get(key) || { bid, name: c.name || '', org: c.org || '', n: 0, sum: 0, shops: new Set(), last: '' };
        e.n += c.n; e.sum += c.sum; e.shops.add(r.id); if (c.last > e.last) e.last = c.last;
        stores.set(key, e);
      }
    }
    const bids = [...new Set([...stores.values()].map(e => e.bid).filter(Boolean))], nm = new Map();
    for (let i = 0; i < bids.length; i += 100) {
      const got = await this.st.get(bids.slice(i, i + 100).map(b => 'b:' + b));
      got.forEach(rec => { if (rec && rec.name) nm.set(rec.id, rec.name); });
    }
    const storesOut = [...stores.values()].map(e => ({ name: nm.get(e.bid) || e.name, n: e.n, sum: e.sum, nd: e.shops.size, last: e.last }))
      .sort((a, b) => b.sum - a.sum || b.n - a.n);
    prods.sort((a, b) => b.sum - a.sum || b.n - a.n);
    return json({
      days, from, to, sh, since, partial, failed,
      shops: recs.map(r => ({ id: r.id, name: r.name })),
      tot: Object.assign(tot, { stores: storesOut.length }),
      cats: [...cats.values()].sort((a, b) => b.sum - a.sum),
      prods: prods.slice(0, 300), nprods: prods.length,
      stores: storesOut.slice(0, 300), nstores: storesOut.length
    });
  }
  /* Проверка товаров, владелец: список со всех дистрибьюторов, одобрить, вернуть с причиной, поправить, фото. */
  async adminMod(request, path, method) {
    const url = new URL(request.url), origin = url.origin, sp = url.searchParams;
    const recs = await this.allRecs();
    if (path === '/api/hub/admin/mod' && method === 'GET') {
      const seg = sp.get('seg') === 'ret' || sp.get('seg') === 'ok' ? sp.get('seg') : 'wait';
      const got = await Promise.all(recs.map(async r => { const x = await shopCall(this.env, r.id, '/__/mod-list', { seg }); return { r, d: x.ok && x.data ? x.data : null }; }));
      const items = [], counts = { wait: 0, ret: 0, ok: 0 }, shops = [];
      got.forEach(({ r, d }) => {
        if (!d) return;
        const dn = d.name || r.name;
        counts.wait += d.counts.wait; counts.ret += d.counts.ret; counts.ok += d.counts.ok;
        if (d.items.length) shops.push({ id: r.id, name: dn, n: d.items.length, cats: d.cats || [] });
        d.items.forEach(i => items.push(Object.assign({}, i, { did: r.id, dname: dn })));
      });
      items.sort((a, b) => String(b.ma || b.mt || '').localeCompare(String(a.ma || a.mt || '')));
      return json({ seg, items: items.slice(0, 300), counts, shops });
    }
    const did = validDid(sp.get('did')) ? sp.get('did') : '';
    if (path === '/api/hub/admin/mod/photo' && (method === 'PUT' || method === 'DELETE')) {
      if (!did || !recs.some(r => r.id === did)) return json({ error: 'not_found' }, 404);
      const q = '?id=' + encodeURIComponent(sp.get('id') || '') + '&n=' + encodeURIComponent(sp.get('n') || '1') + (method === 'DELETE' ? '&del=1' : '');
      if (method === 'PUT' && Number(request.headers.get('content-length') || 0) > PROD_PHOTO_MAX) return json({ error: 'too_big' }, 413);
      const bytes = method === 'PUT' ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array(0);
      const r = await stubOf(this.env.SHOP, did).fetch(new Request('https://internal/__/mod-photo' + q, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-did': did }, body: bytes }));
      let data = null; try { data = await r.json(); } catch (e) { /* пусто */ }
      return json(data || { error: 'server' }, r.status);
    }
    const rd = await this.readBody(request, 30000);
    const b = rd.body && typeof rd.body === 'object' ? rd.body : null;
    if (rd.err || !b) return json({ error: 'bad_request' }, 400);
    const have = id => validDid(id) && recs.some(r => r.id === id);
    if (path === '/api/hub/admin/mod/approve' && method === 'POST') {
      const by = new Map();
      for (const x of (Array.isArray(b.items) ? b.items : []).slice(0, 300)) {
        if (!x || !have(x.did) || !validId(x.id)) continue;
        by.set(x.did, (by.get(x.did) || []).concat([x.id]));
      }
      let n = 0;
      for (const [d, ids] of by) { const r = await shopCall(this.env, d, '/__/mod-approve', { ids, origin }); n += r.data && r.data.n || 0; }
      return json({ ok: true, n });
    }
    if (!have(b.did)) return json({ error: 'not_found' }, 404);
    if (path === '/api/hub/admin/mod/return' && method === 'POST') {
      const r = await shopCall(this.env, b.did, '/__/mod-return', { id: b.id, reason: b.reason, origin });
      return json(r.data || { error: 'server' }, r.status);
    }
    if (path === '/api/hub/admin/mod/edit' && method === 'PUT') {
      const r = await shopCall(this.env, b.did, '/__/mod-edit', { id: b.id, item: b.item });
      return json(r.data || { error: 'server' }, r.status);
    }
    return json({ error: 'not_found' }, 404);
  }
  /* Проверяет код, который задал владелец, или придумывает новый. Возвращает {code, hash} или {err}. */
  async pickCode(want, except) {
    let code;
    if (want === undefined || want === null || want === '') code = newCode();
    else {
      if (typeof want !== 'string') return { err: 'bad_request' };
      code = cleanStr(want, 64);
      if (code.length < MIN_CODE) return { err: 'weak_code' };
    }
    const hash = await sha256hex('code:' + code);
    if (this.env.ADMIN_CODE && safeEq(hash, await sha256hex('code:' + this.env.ADMIN_CODE))) return { err: 'code_taken' };
    for (const x of await this.allRecs()) if (x.hash && x.id !== except && safeEq(hash, x.hash)) return { err: 'code_taken' };
    for (const x of await this.allAgents()) if (x.hash && x.id !== except && safeEq(hash, x.hash)) return { err: 'code_taken' };
    for (const x of await this.allWh()) if (x.hash && x.id !== except && safeEq(hash, x.hash)) return { err: 'code_taken' };
    return { code, hash };
  }
  async createShop(b) {
    const name = cleanStr(b.name, 60);
    if (name.length < 2) return json({ error: 'bad_name' }, 400);
    const idx = (await this.st.get('dx')) || [];
    if (idx.length >= MAX_SHOPS) return json({ error: 'too_many' }, 409);
    const c = await this.pickCode(b.code);
    if (c.err) return json({ error: c.err }, c.err === 'code_taken' ? 409 : 400);
    let id;
    do { id = 's' + randId(5).toLowerCase(); } while (idx.includes(id));
    const cat = cleanCat(b.cat);
    let bz = '';
    if (cat === 'bazaar' && typeof b.bz === 'string' && b.bz) {
      if (!(await this.bazaars()).some(x => x.id === b.bz)) return json({ error: 'bad_bz' }, 400);
      bz = b.bz;
    }
    const init = await shopCall(this.env, id, '/__/init', { name, pct: COMM_DEFAULT, cat, bz });
    if (!init.ok) return json({ error: 'server' }, 500);
    const rec = newRec(id, name, c.hash, { cat, bz });
    await this.st.put({ ['d:' + id]: rec, dx: idx.concat([id]) });
    return json({ shop: await this.ownerRec(rec), code: c.code });
  }
  /* Удаление дистрибьютора совсем: сначала очищается его хранилище (если не вышло, ничего не меняется), потом запись в реестре.
     Продавцы теряют доступ. Первого дистрибьютора (компанию владельца) удалить нельзя. */
  async deleteShop(rec) {
    if (rec.id === MAIN) return json({ error: 'main_shop' }, 409);
    const adm = (await shopCall(this.env, rec.id, '/__/admins', {})).data;
    const admins = adm && Array.isArray(adm.admins) ? adm.admins.filter(Number.isSafeInteger) : [];
    const wipe = await shopCall(this.env, rec.id, '/__/wipe', {});
    if (!wipe.ok) return json({ error: 'server' }, 500);
    for (const uid of admins) await this.setSeller(uid, rec.id, false);
    await this.st.put('dx', ((await this.st.get('dx')) || []).filter(x => x !== rec.id));
    await this.st.delete('d:' + rec.id);
    return json({ ok: true, id: rec.id });
  }
  /* Новый код дистрибьютора. Прежние продавцы теряют доступ и входят заново по новому коду. */
  async resetCode(rec, b) {
    const c = await this.pickCode(b.code, rec.id);
    if (c.err) return json({ error: c.err }, c.err === 'code_taken' ? 409 : 400);
    const cleared = await shopCall(this.env, rec.id, '/__/admin-clear', {});
    const removed = cleared.data && Array.isArray(cleared.data.removed) ? cleared.data.removed : [];
    for (const uid of removed) await this.setSeller(uid, rec.id, false);
    rec.hash = c.hash;
    rec.sellers = 0;
    await this.st.put('d:' + rec.id, rec);
    // владельцы площадки остаются продавцами первого дистрибьютора: у них свой код (ADMIN_CODE)
    if (rec.id === MAIN) for (const uid of await this.owners()) {
      const res = await shopCall(this.env, MAIN, '/__/admin-add', { uid });
      await this.setSeller(uid, MAIN, true, res.data && res.data.admins);
    }
    return json({ shop: await this.ownerRec(rec), code: c.code });
  }

  /* --- бот --- */
  async webhook(request) {
    if (!this.env.BOT_TOKEN) return new Response('no token', { status: 500 });
    const secret = await this.webhookSecret();
    const given = request.headers.get('x-telegram-bot-api-secret-token') || '';
    if (!safeEq(given, secret)) return new Response('forbidden', { status: 403 });
    let up = null;
    try { up = await request.json(); } catch (e) { return json({ ok: true }); }
    try {
      await this.ensure();
      if (up && up.message) await this.onMessage(up.message);
      else if (up && up.callback_query) await this.onCallback(request, up, given);
    } catch (e) {
      console.error('webhook handler error', e && e.stack || e);
    }
    return json({ ok: true });
  }
  /* Нажатие кнопки под заказом уходит в хранилище того дистрибьютора, чей это заказ. */
  async onCallback(request, up, secret) {
    const did = cbParse(up.callback_query.data).did;
    if (!validDid(did) || !(await this.getRec(did))) return;
    await stubOf(this.env.SHOP, did).fetch(new Request(request.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-did': did, 'x-telegram-bot-api-secret-token': secret },
      body: JSON.stringify(up)
    }));
  }
  async onMessage(msg) {
    if (!msg.from || !msg.chat || msg.chat.type !== 'private') return;
    await this.touchPerson(msg.from);
    const uid = msg.from.id, chat = msg.chat.id;
    const text = String(msg.text || '').trim();
    const lang = String(msg.from.language_code || '').toLowerCase().startsWith('uz') ? 'uz' : 'ru';
    const cmd = text.split(/\s+/)[0].split('@')[0].toLowerCase();
    const openText = '🛒 Заказать / Buyurtma';
    const isSeller = async () => (await this.sellsOf(uid)).length > 0;

    // видео для товара: продавец прислал его после «Добавить видео» в приложении
    if (msg.video || (msg.document && /^video\//i.test(String(msg.document.mime_type || '')))) { await this.videoReceive(msg); return; }

    if (cmd === '/admin') {
      const code = text.replace(/^\S+\s*/, '');
      if (!code) {
        const adm = await isSeller();
        await this.tg('sendMessage', { chat_id: chat, text: adm ? biU('Вы подключены как продавец. Новые заказы приходят в этот чат.', 'Siz sotuvchi sifatida ulangansiz. Yangi buyurtmalar shu chatga keladi.') : await this.welcome(lang, false, ''), reply_markup: openBtn(this.origin, openText) });
        return;
      }
      const res = await this.tryCode(code, uid);
      // код не должен оставаться в переписке
      await this.tg('deleteMessage', { chat_id: chat, message_id: msg.message_id });
      if (res.r === 'ok') {
        const rec = await this.getRec(res.did);
        const sname = rec ? rec.name : res.did;
        if (res.fresh) await this.notifyOwners(biL(() => L('🔑 Вход по коду: ' + whoFull(msg.from) + ' вошёл как ' + (res.owner ? 'владелец площадки' : 'продавец «' + sname + '»') + '.',
          '🔑 Kod bilan kirish: ' + whoFull(msg.from) + (res.owner ? ' platforma egasi sifatida kirdi.' : ' «' + sname + '» sotuvchisi sifatida kirdi.'))), uid);
        await this.tg('sendMessage', {
          chat_id: chat,
          text: biL(() => (res.did === MAIN && res.owner ? L('Готово, вы продавец.', 'Tayyor, siz sotuvchisiz.') : L('Готово, вы продавец «' + sname + '».', 'Tayyor, siz «' + sname + '» sotuvchisisiz.'))
            + L(' Новые заказы будут приходить сюда с кнопками «Принять», «Готов», «Выдан». Каталог, цены и настройки меняются в приложении, вкладка «Продавец».',
              ' Yangi buyurtmalar bu yerga «Qabul qilish», «Tayyor», «Topshirildi» tugmalari bilan keladi. Katalog, narxlar va sozlamalar ilovada, «Sotuvchi» boʻlimida oʻzgartiriladi.')
            + (res.owner ? L('\n\nВы также владелец площадки: продавцов можно добавлять в приложении: кнопка ☰ → «Продавцы» → «Добавить».',
              '\n\nSiz platforma egasisiz ham: sotuvchilarni ilovada qoʻshish mumkin: ☰ tugmasi → «Sotuvchilar» → «Qoʻshish».') : '')),
          reply_markup: openBtn(this.origin, btn2('Ilovani ochish', 'Открыть приложение'), sellerUrl(this.origin, res.did))
        });
      } else if (res.r === 'locked') {
        await this.tg('sendMessage', { chat_id: chat, text: biU('Слишком много неверных попыток. Попробуйте через час.', 'Juda koʻp notoʻgʻri urinish. Bir soatdan keyin urinib koʻring.') });
      } else if (res.r === 'nocode') {
        await this.tg('sendMessage', { chat_id: chat, text: biU('На сервере не задан ADMIN_CODE.', 'Serverda ADMIN_CODE belgilanmagan.') });
      } else if (res.r === 'error') {
        await this.tg('sendMessage', { chat_id: chat, text: biU('Не получилось подключить. Попробуйте ещё раз.', 'Ulab boʻlmadi. Qayta urinib koʻring.') });
      } else {
        await this.tg('sendMessage', { chat_id: chat, text: biU('Неверный код.', 'Kod notoʻgʻri.') });
      }
      return;
    }

    if (cmd === '/agent') {
      const code = text.replace(/^\S+\s*/, '');
      if (!code) {
        await this.tg('sendMessage', { chat_id: chat, text: biU('Отправьте «/agent КОД». Код агента выдаёт владелец площадки.', '«/agent KOD» yuboring. Agent kodini platforma egasi beradi.') });
        return;
      }
      const res = await this.tryAgentCode(code, uid);
      await this.tg('deleteMessage', { chat_id: chat, message_id: msg.message_id });   // код не должен оставаться в переписке
      if (res.r === 'ok') {
        if (res.fresh) await this.notifyOwners(biL(() => L('🔑 Вход по коду: ' + whoFull(msg.from) + ' вошёл как агент «' + res.ag.name + '».' + (res.prev ? ' Этот код раньше был у другого Telegram-аккаунта (ID ' + res.prev + '), тот аккаунт отключён.' : ''),
          '🔑 Kod bilan kirish: ' + whoFull(msg.from) + ' «' + res.ag.name + '» agenti sifatida kirdi.' + (res.prev ? ' Bu kod avval boshqa Telegram hisobida edi (ID ' + res.prev + '), u hisob oʻchirildi.' : ''))), uid);
        const names = (await this.terrs()).filter(t => (res.ag.terr || []).includes(t.id)).map(t => t.name);
        await this.tg('sendMessage', {
          chat_id: chat,
          text: biL(() => L('Готово, вы агент «' + res.ag.name + '».' + (names.length ? ' Территории: ' + names.join(', ') + '.' : '')
            + '\n\nВ приложении откройте вкладку «База»: там можно проверять данные покупателей после визита, исправлять ошибки и добавлять тех, кого ещё нет. Свою ссылку для покупателей вы найдёте там же.',
            'Tayyor, siz «' + res.ag.name + '» agentisiz.' + (names.length ? ' Hududlar: ' + names.join(', ') + '.' : '')
            + '\n\nIlovada «Baza» boʻlimini oching: u yerda tashrifdan keyin xaridor maʼlumotlarini tekshirish, xatolarni tuzatish va hali yoʻqlarini qoʻshish mumkin. Xaridorlar uchun oʻz havolangizni ham shu yerdan topasiz.')),
          reply_markup: openBtn(this.origin, btn2('Bazani ochish', 'Открыть базу'), this.origin + '/?v=base')
        });
      } else if (res.r === 'locked') await this.tg('sendMessage', { chat_id: chat, text: biU('Слишком много неверных попыток. Попробуйте через час.', 'Juda koʻp notoʻgʻri urinish. Bir soatdan keyin urinib koʻring.') });
      else await this.tg('sendMessage', { chat_id: chat, text: biU('Неверный код.', 'Kod notoʻgʻri.') });
      return;
    }

    if (cmd === '/sklad') {
      const code = text.replace(/^\S+\s*/, '');
      if (!code) {
        await this.tg('sendMessage', { chat_id: chat, text: biU('Отправьте «/sklad КОД». Код кладовщика выдаёт владелец площадки.', '«/sklad KOD» yuboring. Omborchi kodini platforma egasi beradi.') });
        return;
      }
      const res = await this.tryWhCode(code, uid);
      await this.tg('deleteMessage', { chat_id: chat, message_id: msg.message_id });   // код не должен оставаться в переписке
      if (res.r === 'ok') {
        if (res.fresh) await this.notifyOwners(biL(() => L('🔑 Вход по коду: ' + whoFull(msg.from) + ' вошёл как кладовщик «' + res.w.name + '».' + (res.prev ? ' Этот код раньше был у другого Telegram-аккаунта (ID ' + res.prev + '), тот аккаунт отключён.' : ''),
          '🔑 Kod bilan kirish: ' + whoFull(msg.from) + ' «' + res.w.name + '» omborchisi sifatida kirdi.' + (res.prev ? ' Bu kod avval boshqa Telegram hisobida edi (ID ' + res.prev + '), u hisob oʻchirildi.' : ''))), uid);
        await this.tg('sendMessage', {
          chat_id: chat,
          text: biL(() => L('Готово, вы кладовщик «' + res.w.name + '».\n\nВ приложении откройте раздел «Склад»: там заказы продавцов с базара. Когда заказ привезли, найдите его, введите вес и нажмите «Принят на складе»: покупатель и продавец получат сообщение.',
            'Tayyor, siz «' + res.w.name + '» omborchisiz.\n\nIlovada «Ombor» boʻlimini oching: u yerda bozor sotuvchilarining buyurtmalari. Buyurtma olib kelinganda uni toping, ogʻirligini kiriting va «Omborga qabul qilindi» tugmasini bosing: xaridor va sotuvchiga xabar boradi.')),
          reply_markup: openBtn(this.origin, btn2('Omborni ochish', 'Открыть склад'), this.origin + '/?v=wh')
        });
      } else if (res.r === 'locked') await this.tg('sendMessage', { chat_id: chat, text: biU('Слишком много неверных попыток. Попробуйте через час.', 'Juda koʻp notoʻgʻri urinish. Bir soatdan keyin urinib koʻring.') });
      else await this.tg('sendMessage', { chat_id: chat, text: biU('Неверный код.', 'Kod notoʻgʻri.') });
      return;
    }

    // «/start d_<номер>» — ссылка на каталог конкретного дистрибьютора; всё остальное — общее приветствие
    const payload = cmd === '/start' ? (text.split(/\s+/)[1] || '') : '';
    // «/start v_<продавец>_<товар>» — «Добавить видео» в приложении: бот запоминает товар и ждёт видео
    const vj = payload.match(/^v_([a-z0-9]{2,12})_([A-Za-z0-9_-]{1,24})$/);
    if (vj) { await this.videoStart(uid, chat, vj[1], vj[2]); return; }
    // «/start c_<дистрибьютор>_<ключ>» — приглашение доставщика, которое выдал продавец
    const cj = payload.match(/^c_([a-z0-9]{2,12})_([a-z0-9]{6,12})$/);
    if (cj) { await this.courierJoin(uid, chat, lang, cj[1], cj[2], msg.from); return; }
    // «/start g_<дистрибьютор>_<ключ>» — приглашение своего агента, которое выдал продавец
    const gj = payload.match(/^g_([a-z0-9]{2,12})_([a-z0-9]{6,12})$/);
    if (gj) { await this.sagentJoin(uid, chat, gj[1], gj[2], msg.from); return; }
    // «/start a_<номер>» — личная ссылка агента: магазин, пришедший по ней, закрепляется за агентом (при первом заказе)
    const am0 = payload.match(/^a_(a[a-z0-9]{3,10})$/);
    if (am0 && !(await this.st.get('ref:' + uid))) { const ag = await this.st.get('a:' + am0[1]); if (ag && ag.on) await this.st.put('ref:' + uid, ag.id); }
    let target = null;
    const m = payload.match(/^d_([a-z0-9]{2,12})$/);
    if (m) { const rec = await this.getRec(m[1]); if (rec && rec.on) target = rec; }
    // «/start r_<продавец>_<ключ>» — магазин пригласил знакомый магазин: открываем каталог этого продавца, продавец запоминает, кто пригласил.
    // Агент того, кто пригласил, получает и новый магазин (если у нового своего агента ещё нет)
    const rm = payload.match(/^r_([a-z0-9]{2,12})_([a-z0-9]{6,12})$/);
    if (rm) {
      const rec = await this.getRec(rm[1]);
      if (rec && rec.on) {
        target = rec;
        try {
          const r = await shopCall(this.env, rec.id, '/__/ref-join', { tok: rm[2], uid, nm: whoName(msg.from || {}) });
          if (r.ok && r.data && r.data.ok && Number.isSafeInteger(r.data.by) && !(await this.st.get('ref:' + uid))) {
            const bid = await this.st.get('bu:' + r.data.by), br = bid ? await this.st.get('b:' + bid) : null;
            const ag = br && validAid(br.agent) ? await this.st.get('a:' + br.agent) : null;
            if (ag && ag.on) await this.st.put('ref:' + uid, ag.id);
          }
        } catch (e) { console.error('ref join failed', e && e.message || e); }
      }
    }
    await this.tg('sendMessage', {
      chat_id: chat,
      text: await this.welcome(lang, target ? target.name : ''),
      reply_markup: openBtn(this.origin, openText, target ? shopUrl(this.origin, target.id) : this.origin + '/')
    });
  }
  /* Видео товара. Может продавец этой компании или владелец площадки. */
  async videoCan(uid, did) {
    if (!validDid(did)) return null;
    if (!(await this.sellsOf(uid)).includes(did) && !(await this.owners()).includes(uid)) return null;
    return await this.getRec(did);
  }
  /* Правит подписи постов в канале (их присылает хранилище продавца или владелец кнопкой). Кнопку под постом ставим заново: без неё Telegram её убирает.
     Ответ: сколько исправлено и сколько нет (пост удалён, канал недоступен, Telegram просит подождать). «Не изменилось» считается удачей. */
  async videoEdit(did, edits) {
    const bot = await this.botName(), list = (Array.isArray(edits) ? edits : []).filter(e => e && validId(e.pid) && vdParts(e.vd) && typeof e.cap === 'string' && e.cap).slice(0, VIDEO_CAP_EDITS * 3);
    let done = 0, failed = 0;
    for (let i = 0; i < list.length; i += 5) {
      await Promise.all(list.slice(i, i + 5).map(async e => {
        const v = vdParts(e.vd), p = { chat_id: '@' + v.ch, message_id: v.id, caption: e.cap.slice(0, 1024) }, mk = videoMarkup(bot, did, e.pid);
        if (mk) p.reply_markup = mk;
        const r = await this.tg('editMessageCaption', p);
        if (r.ok || /not modified/i.test(String(r.description || ''))) done++;
        else { failed++; console.error('video caption failed', e.vd, r && r.description); }
      }));
    }
    return { done, failed };
  }
  async videoStart(uid, chat, did, pid) {
    const say = (ru, uz, markup) => this.tg('sendMessage', { chat_id: chat, text: biU(ru, uz), reply_markup: markup });
    const rec = await this.videoCan(uid, did);
    const info = rec ? (await shopCall(this.env, did, '/__/video-info', { pid })).data : null;
    if (!rec || !info || !info.ok) {
      await say('Товар не найден или у вас нет доступа к этому продавцу. Откройте товар в приложении и нажмите «Добавить видео» ещё раз.',
        'Mahsulot topilmadi yoki bu sotuvchiga kirish huquqingiz yoʻq. Ilovada mahsulotni ochib, «Video qoʻshish» tugmasini qayta bosing.');
      return;
    }
    const ch = await this.vch();
    await this.st.put('vp:' + uid, { did, pid, t: Date.now() });
    await say('Отправьте сюда видео для товара «' + info.name + '»: не длиннее ' + VIDEO_MAX_SEC + ' секунд и не больше 50 МБ. Можно со своим текстом в подписи. Я опубликую его в канале @' + ch + ' с кнопкой «Заказать» и привяжу к товару.' + (info.vd ? ' Прежнее видео этого товара будет заменено.' : ''),
      '«' + (info.uz || info.name) + '» mahsuloti uchun videoni shu yerga yuboring: ' + VIDEO_MAX_SEC + ' soniyadan uzun boʻlmasin va 50 MB dan oshmasin. Izohga oʻz matningizni yozishingiz mumkin. Men uni @' + ch + ' kanaliga «Buyurtma berish» tugmasi bilan joylayman va mahsulotga bogʻlayman.' + (info.vd ? ' Mahsulotning oldingi videosi almashtiriladi.' : ''));
  }
  async videoReceive(msg) {
    const uid = msg.from.id, chat = msg.chat.id;
    const say = (ru, uz, markup) => this.tg('sendMessage', { chat_id: chat, text: biU(ru, uz), reply_markup: markup });
    const pend = await this.st.get('vp:' + uid);
    if (!pend || Date.now() - (Number(pend.t) || 0) > VIDEO_WAIT_MS) {
      await say('Сначала в приложении откройте товар и нажмите «Добавить видео», потом пришлите видео сюда.', 'Avval ilovada mahsulotni ochib «Video qoʻshish» tugmasini bosing, keyin videoni shu yerga yuboring.');
      return;
    }
    const v = msg.video || msg.document || {};
    if (msg.video && Number(v.duration) > VIDEO_MAX_SEC) { await say('Видео длиннее ' + VIDEO_MAX_SEC + ' секунд. Пришлите покороче.', 'Video ' + VIDEO_MAX_SEC + ' soniyadan uzun. Qisqaroq yuboring.'); return; }
    if (Number(v.file_size) > VIDEO_UP_BYTES) { await say('Видео больше 50 МБ. Пришлите файл поменьше.', 'Video 50 MB dan katta. Kichikroq fayl yuboring.'); return; }
    const rec = await this.videoCan(uid, pend.did);
    const info = rec ? (await shopCall(this.env, pend.did, '/__/video-info', { pid: pend.pid })).data : null;
    if (!rec || !info || !info.ok) {
      await this.st.delete('vp:' + uid);
      await say('Товар не найден или уже удалён. Откройте товар в приложении и нажмите «Добавить видео» ещё раз.', 'Mahsulot topilmadi yoki oʻchirilgan. Ilovada mahsulotni ochib, «Video qoʻshish» tugmasini qayta bosing.');
      return;
    }
    const day = new Date().toISOString().slice(0, 10), q = await this.st.get('vq:' + uid);
    const used = q && q.d === day ? Number(q.n) || 0 : 0;
    if (used >= VIDEO_DAY_MAX) { await say('На сегодня хватит: можно до ' + VIDEO_DAY_MAX + ' видео в сутки. Попробуйте завтра.', 'Bugunga yetadi: sutkada ' + VIDEO_DAY_MAX + ' tagacha video mumkin. Ertaga urinib koʻring.'); return; }
    const ch = await this.vch();
    /* Под постом кнопка «Открыть в приложении»: ссылка на Mini App открывает каталог продавца с этим товаром (в канале разрешены только кнопки-ссылки) */
    const bot = await this.botName();
    const cp = { chat_id: '@' + ch, from_chat_id: chat, message_id: msg.message_id, caption: info.cap || cleanStr(info.name + ' · ' + rec.name, 200) };   // подпись: цена, упаковка, описание на двух языках (videoCaption)
    // продавец прислал видео со своим текстом: публикуем его текст (с оформлением), ссылку на товар из текста убираем — её заменяет кнопка
    const own = typeof msg.caption === 'string' && msg.caption.trim() ? msg.caption : '';
    if (own) {
      VIDEO_LINK_RE.lastIndex = 0;
      if (VIDEO_LINK_RE.test(own)) cp.caption = videoOwnCap(own); else delete cp.caption;
      VIDEO_LINK_RE.lastIndex = 0;
    }
    const mk = videoMarkup(bot, pend.did, pend.pid);
    if (mk) cp.reply_markup = mk;
    let res = await this.tg('copyMessage', cp);
    if (!res.ok && cp.reply_markup && /button|reply.?markup/i.test(String(res.description || ''))) { delete cp.reply_markup; res = await this.tg('copyMessage', cp); }   // кнопку не приняли — видео всё равно публикуем
    if (!res.ok || !res.result || !Number.isInteger(res.result.message_id)) {
      console.error('video publish failed', ch, res && res.description);
      await say('Не получилось опубликовать видео в канале. Мы сообщили владельцу площадки, попробуйте позже.', 'Videoni kanalga joylab boʻlmadi. Platforma egasiga xabar berdik, keyinroq urinib koʻring.');
      await this.notifyOwners(biL(() => L('⚠️ Видео не опубликовано: бот не может писать в канал @' + ch + ' (' + String(res && res.description || 'нет ответа') + '). Добавьте бота администратором канала с правами «Публикация сообщений» и «Удаление сообщений».',
        '⚠️ Video joylanmadi: bot @' + ch + ' kanaliga yoza olmaydi (' + String(res && res.description || 'javob yoʻq') + '). Botni kanal administratori qiling: «Xabarlarni joylash» va «Xabarlarni oʻchirish» huquqlari bilan.')));
      return;
    }
    const mid = res.result.message_id, vd = ch + '/' + mid;
    const th = v.thumbnail || v.thumb || {};
    const vx = Object.assign({ f: String(v.file_id || ''), t: String(th.file_id || ''), m: String(v.mime_type || '') }, own ? { c: 1 } : {});   // чтобы приложение могло проиграть ролик само
    const set = (await shopCall(this.env, pend.did, '/__/video-set', { pid: pend.pid, vd, vx })).data;
    if (!set || !set.ok) {
      await this.tg('deleteMessage', { chat_id: '@' + ch, message_id: mid });
      await this.st.delete('vp:' + uid);
      await say('Товар уже удалён, видео не привязано.', 'Mahsulot allaqachon oʻchirilgan, video bogʻlanmadi.');
      return;
    }
    const old = set.old ? vdParts(set.old) : null;
    if (old) await this.tg('deleteMessage', { chat_id: '@' + old.ch, message_id: old.id });   // прежнее видео этого товара
    await this.st.put('vq:' + uid, { d: day, n: used + 1 });
    await this.st.delete('vp:' + uid);
    await say('Готово: видео опубликовано в канале и привязано к товару «' + info.name + '». Покупатели увидят его последним слайдом в просмотре фото товара. Вернитесь в приложение.',
      'Tayyor: video kanalga joylandi va «' + (info.uz || info.name) + '» mahsulotiga bogʻlandi. Xaridorlar uni mahsulot rasmlari koʻrinishida oxirgi slayd sifatida koʻradi. Ilovaga qayting.',
      openBtn(this.origin, btn2('Ilovani ochish', 'Открыть приложение'), sellerUrl(this.origin, pend.did)));
  }
  /* Доставщик нажал ссылку-приглашение: хранилище дистрибьютора проверяет ключ и записывает его, площадка запоминает, где он доставщик. */
  async courierJoin(uid, chat, lang, did, tok, from) {
    const say = (ru, uz, markup) => this.tg('sendMessage', { chat_id: chat, text: biU(ru, uz), reply_markup: markup });
    const rec = await this.getRec(did);
    const r = rec ? await shopCall(this.env, did, '/__/courier-join', { uid, token: tok }) : null;
    if (!r || !r.ok || !r.data || !r.data.ok) {
      if (r && r.status === 409) await say('Вы уже доставщик у другого продавца площадки или у этого. Один человек — одна запись.', 'Siz allaqachon yetkazib beruvchisiz. Bir kishi — bitta yozuv.');
      else await say('Ссылка не подошла: она устарела или уже использована. Попросите продавца прислать новую.', 'Havola yaroqsiz: eskirgan yoki allaqachon ishlatilgan. Sotuvchidan yangisini soʻrang.');
      return;
    }
    const dl = (await this.st.get('dls:' + uid)) || [];
    if (!dl.includes(did)) await this.st.put('dls:' + uid, dl.concat([did]));
    await this.notifyOwners(biL(() => L('🔑 Вход по приглашению: ' + whoFull(from || { id: uid }) + ' стал доставщиком «' + rec.name + '».', '🔑 Taklif bilan kirish: ' + whoFull(from || { id: uid }) + ' «' + rec.name + '» yetkazuvchisi boʻldi.')), uid);
    await say('Готово, вы доставщик «' + rec.name + '». Когда продавец отметит заказ готовым к доставке, он придёт сюда с кнопкой «Взял». Заказы, должников и кассу смотрите в приложении.',
      'Tayyor, siz «' + rec.name + '» yetkazib beruvchisisiz. Sotuvchi buyurtmani yetkazishga tayyor deb belgilasa, u shu yerga «Oldim» tugmasi bilan keladi. Buyurtmalar, qarzdorlar va kassa ilovada.',
      openBtn(this.origin, btn2('Yetkazib berishni ochish', 'Открыть доставку'), courierUrl(this.origin, did)));
  }
  /* Свой агент продавца нажал ссылку-приглашение: хранилище продавца проверяет ключ, площадка запоминает, у кого он агент. */
  async sagentJoin(uid, chat, did, tok, from) {
    const say = (ru, uz, markup) => this.tg('sendMessage', { chat_id: chat, text: biU(ru, uz), reply_markup: markup });
    const rec = await this.getRec(did);
    const r = rec ? await shopCall(this.env, did, '/__/sagent-join', { uid, token: tok }) : null;
    if (!r || !r.ok || !r.data || !r.data.ok) {
      if (r && r.status === 409) await say('Вы уже агент этого продавца. Один человек — одна запись.', 'Siz allaqachon bu sotuvchining agentisiz. Bir kishi — bitta yozuv.');
      else await say('Ссылка не подошла: она устарела или уже использована. Попросите продавца прислать новую.', 'Havola yaroqsiz: eskirgan yoki allaqachon ishlatilgan. Sotuvchidan yangisini soʻrang.');
      return;
    }
    const list = (await this.st.get('sag:' + uid)) || [];
    if (!list.includes(did)) await this.st.put('sag:' + uid, list.concat([did]));
    await this.notifyOwners(biL(() => L('🔑 Вход по приглашению: ' + whoFull(from || { id: uid }) + ' стал агентом «' + rec.name + '».', '🔑 Taklif bilan kirish: ' + whoFull(from || { id: uid }) + ' «' + rec.name + '» agenti boʻldi.')), uid);
    await say('Готово, вы агент «' + rec.name + '». В приложении откройте ☰ → «Покупатели» или «Маршрут на день»: там покупатели ваших районов, у них можно принять заказ.',
      'Tayyor, siz «' + rec.name + '» agentisiz. Ilovada ☰ → «Xaridorlar» yoki «Kunlik marshrut»ni oching: u yerda tumanlaringiz xaridorlari, ulardan buyurtma qabul qilish mumkin.',
      openBtn(this.origin, btn2('Ilovani ochish', 'Открыть приложение'), this.origin + '/?v=base'));
  }
  /* Приветствие: если дистрибьютор один (или клиент пришёл по ссылке на него), говорим от его имени, иначе от имени площадки. */
  async welcome(lang, shopName) {
    let name = shopName, direct = !!shopName;
    if (!name) {
      const vis = (await this.allRecs()).filter(r => r.on && r.items > 0);
      direct = vis.length === 1;
      name = direct ? vis[0].name : await this.title();     // один продавец: от его имени, иначе от имени площадки
    }
    return welcomeText(lang, { name, direct });
  }
}
