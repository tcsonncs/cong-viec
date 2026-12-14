// Chạy trên GitHub Actions: lấy lịch công tác tuần của trường SONG SONG từ cả 2 nguồn:
//   1. Nguồn mới (thử nghiệm): https://multisite.io.vn/lich-tuan/ (nhúng vanphongso.nau.edu.vn → API công khai api-gw.nau.edu.vn)
//   2. Nguồn cũ:               https://naue.edu.vn/LichTuan.aspx
// Gộp 2 nguồn theo tuần, chống trùng (việc có ở cả 2 nguồn chỉ lấy 1 lần, ưu tiên bản nguồn mới),
// lọc theo vai trò của Thầy, ghi vào Firestore (users/{uid}/lich/{YYYY-Www}) và báo khi mục của Thầy mới hoặc đổi.
//
// Chạy thử không ghi Firebase:
//   DRY=1 FILES=old.html NEW_FILES=api_w1.json,api_w2.json node nhac/lich.mjs
//   DRY=1 LIVE=1 node nhac/lich.mjs

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// lichloc.js là mã dùng chung với app (ở thư mục gốc). Nạp qua địa chỉ data: để không cần package.json "type": "module".
const locSrc = readFileSync(fileURLToPath(new URL('../lichloc.js', import.meta.url)), 'utf8');
export const loc = await import('data:text/javascript;base64,' + Buffer.from(locSrc).toString('base64'));

const URL_LICH_CU = 'https://naue.edu.vn/LichTuan.aspx';
const API_LICH_MOI = 'https://api-gw.nau.edu.vn/slink/lich-tuan/public/from';
const SEL = 'ctl00$MainContent$ddlTuanSo';
const DAY = 864e5;
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; AppCongViec/1.0)' };

export const vnDate = (offset = 0, base = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date(base.getTime() + offset * DAY));
const vnTime = d =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
const vnHourMin = () => {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  return +p.find(x => x.type === 'hour').value * 60 + +p.find(x => x.type === 'minute').value;
};

/* ---------- Tách trang CŨ (naue.edu.vn/LichTuan.aspx) ---------- */
const COMBINING = { acute: '́', grave: '̀', circ: '̂', tilde: '̃', uml: '̈', cedil: '̧', ring: '̊' };
const NAMED = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•' };

export function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (all, n) => {
    if (n[0] === '#') return String.fromCodePoint(n[1].toLowerCase() === 'x' ? parseInt(n.slice(2), 16) : +n.slice(1));
    if (NAMED[n]) return NAMED[n];
    const m = /^([a-z])(acute|grave|circ|tilde|uml|cedil|ring)$/i.exec(n);
    return m ? (m[1] + COMBINING[m[2].toLowerCase()]).normalize('NFC') : all;
  });
}

// HTML → chữ: mỗi đoạn <p> một dòng, bỏ thẻ, giải mã ký tự đặc biệt, gộp khoảng trắng.
export function text(html) {
  const t = decode(html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, ''));
  return t.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

const cell = (block, cls) => {
  const m = new RegExp(`<div class="${cls}">([\\s\\S]*?)</div>`).exec(block);
  return m ? text(m[1]) : '';
};

function assignIds(items) {
  const seen = {};
  for (const it of items) {
    const base = createHash('sha1').update(it.date + '|' + loc.norm(it.content).toLowerCase()).digest('hex').slice(0, 10);
    seen[base] = (seen[base] || 0) + 1;
    it.id = seen[base] > 1 ? `${base}-${seen[base]}` : base;
  }
  return items;
}

export function parsePage(html) {
  const items = [];
  const rows = html.split(/<li class="hang">/).slice(1);
  for (const row of rows) {
    const d = /(\d{2})\/(\d{2})\/(\d{4})/.exec((/<div class="col-1">([\s\S]*?)<\/div>/.exec(row) || [])[1] || '');
    if (!d) continue;
    const date = `${d[3]}-${d[2]}-${d[1]}`;
    for (const ev of row.split(/<div class="su-kien/).slice(1)) {
      const it = { date, time: cell(ev, 'time'), content: cell(ev, 'content'), chutri: cell(ev, 'chutri'), thanhphan: cell(ev, 'thanhphan'), diadiem: cell(ev, 'diadiem') };
      if (it.content) items.push(it);
    }
  }
  return assignIds(items);
}

export function parseOptions(html) {
  const sel = /<select[^>]*ddlTuanSo[\s\S]*?<\/select>/.exec(html);
  if (!sel) return [];
  return [...sel[0].matchAll(/<option([^>]*)value="(\d+)"[^>]*>([^<]*)<\/option>/g)]
    .map(m => ({ value: m[2], label: decode(m[3]), selected: /selected/.test(m[1]) }));
}

/* ---------- Tải trang CŨ (GET, rồi POST để chọn tuần) ---------- */
const hidden = (html, name) => { const m = new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html); return m ? decode(m[1]) : ''; };

// Ngày bắt đầu tuần từ chữ "Tuần 10(19/10/2026 - 25/10/2026)".
const weekStart = label => { const m = /(\d{2})\/(\d{2})\/(\d{4})/.exec(label || ''); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };

async function fetchOldWeeks(count = 2) {
  const r = await fetch(URL_LICH_CU, { headers: UA });
  if (!r.ok) throw new Error('Trang lịch cũ trả về mã ' + r.status);
  const html = await r.text();
  const cookie = (r.headers.getSetCookie?.() || []).map(c => c.split(';')[0]).join('; ');
  const opts = parseOptions(html).slice(0, count);
  const pages = [];
  for (const o of opts) {
    if (o.selected) { pages.push({ label: o.label, html }); continue; }
    const body = new URLSearchParams({
      __EVENTTARGET: SEL, __EVENTARGUMENT: '', __VIEWSTATE: hidden(html, '__VIEWSTATE'),
      __VIEWSTATEGENERATOR: hidden(html, '__VIEWSTATEGENERATOR'), __EVENTVALIDATION: hidden(html, '__EVENTVALIDATION'), [SEL]: o.value
    });
    const p = await fetch(URL_LICH_CU, { method: 'POST', headers: { ...UA, 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie }, body });
    if (!p.ok) throw new Error('Không chọn được tuần ' + o.label + ' (mã ' + p.status + ')');
    pages.push({ label: o.label, html: await p.text() });
  }
  return pages.map(p => {
    const items = parsePage(p.html);
    const start = weekStart(p.label) || (items.length ? loc.mondayOf(items[0].date) : null);
    return { key: start ? loc.weekKey(start) : null, start, items };
  }).filter(w => w.key);
}

/* ---------- Tách & tải trang MỚI (multisite.io.vn/lich-tuan/ → API vanphongso.nau.edu.vn) ---------- */
const cleanLine = s => String(s || '').normalize('NFC').replace(/\s+/g, ' ').trim();

export function parseNewApi(json) {
  const data = json && json.data ? json.data : {};
  const lists = [data.lichTuanChung, data.lichBanGiamDoc, data.lichTuanDonVi, data.lichTuanTruongPhoPhong].filter(Array.isArray);
  const raw = lists.flat();
  const items = [];
  for (const ev of raw) {
    if (!ev || ev.hoan === true) continue;
    if (ev.trangThai && !/đã duyệt/i.test(String(ev.trangThai))) continue;
    const dt = ev.thoiGianBatDau ? new Date(ev.thoiGianBatDau) : null;
    if (!dt || Number.isNaN(dt.getTime())) continue;
    const date = vnDate(0, dt);
    const time = vnTime(dt);
    const content = cleanLine(ev.noiDungCongViec || ev.noiDungCongViecGoc || '').replace(/\.$/, '');
    if (!content) continue;
    const chutri = (ev.chuTri || [])
      .map(x => cleanLine(typeof x === 'string' ? x : (x?.ten || x?.fullname || '')))
      .filter(Boolean).join('; ');
    const tpParts = [];
    if (ev.tatCaCanBo) tpParts.push('Toàn thể cán bộ, giảng viên, viên chức');
    for (const x of ev.thanhPhanThamDu || []) {
      const s = cleanLine(typeof x === 'string' ? x : (x?.tenDonVi || x?.ten || ''));
      if (s) tpParts.push(s);
    }
    for (const x of ev.thanhPhanNguoiThamDu || []) {
      const s = cleanLine(typeof x === 'string' ? x : (x?.ten || x?.fullname || ''));
      if (s) tpParts.push(s);
    }
    if (ev.thanhPhanThamDuKhac) {
      const s = cleanLine(ev.thanhPhanThamDuKhac);
      if (s) tpParts.push(s);
    }
    const thanhphan = [...new Set(tpParts)].join('\n');
    let diadiem = (ev.diaDiem || [])
      .map(x => cleanLine(typeof x === 'string' ? x : (x?.value || x?.tenPhong || '')))
      .filter(Boolean).join('; ');
    if (!diadiem && ev.online) diadiem = 'Trực tuyến';
    items.push({ date, time, content, chutri, thanhphan, diadiem });
  }
  return assignIds(items);
}

async function fetchNewWeeks(count = 2) {
  const mon = loc.mondayOf(vnDate(0));
  const weeks = [];
  for (let k = 0; k < count; k++) {
    const start = loc.addDays(mon, k * 7);
    const end = loc.addDays(start, 6);
    const startMs = Date.parse(`${start}T00:00:00+07:00`);
    const endMs = Date.parse(`${end}T23:59:59.999+07:00`);
    const url = `${API_LICH_MOI}/${startMs}/to/${endMs}`;
    const r = await fetch(url, { headers: { ...UA, Accept: 'application/json' } });
    if (!r.ok) throw new Error('API lịch mới trả về mã ' + r.status);
    const json = await r.json();
    const items = parseNewApi(json);
    weeks.push({ key: loc.weekKey(start), start, items });
  }
  return weeks;
}

/* ---------- Gộp 2 nguồn & chống trùng ---------- */
const OLD_TONE = [
  [/uỷ/g, 'ủy'], [/uỳ/g, 'ùy'], [/uý/g, 'úy'], [/uỹ/g, 'ũy'], [/uỵ/g, 'ụy'],
  [/oà/g, 'òa'], [/oá/g, 'óa'], [/oả/g, 'ỏa'], [/oã/g, 'õa'], [/oạ/g, 'ọa']
];

export function canon(s) {
  let t = String(s || '').normalize('NFC').toLowerCase();
  for (const [re, rep] of OLD_TONE) t = t.replace(re, rep);
  return t.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

function normTime(t) {
  const m = /^(\d{1,2})[:h](\d{2})/.exec(String(t || '').trim());
  return m ? `${String(+m[1]).padStart(2, '0')}:${m[2]}` : String(t || '').trim();
}

function wordJaccard(a, b) {
  const sa = new Set(a.split(' ').filter(Boolean));
  const sb = new Set(b.split(' ').filter(Boolean));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  return inter / (sa.size + sb.size - inter);
}

export function isDuplicate(a, b) {
  if (a.date !== b.date) return false;
  const ca = canon(a.content), cb = canon(b.content);
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  if (normTime(a.time) !== normTime(b.time)) return false;
  const shorter = ca.length <= cb.length ? ca : cb;
  const longer = ca.length <= cb.length ? cb : ca;
  if (shorter.length >= 15 && longer.includes(shorter)) return true;
  return wordJaccard(ca, cb) >= 0.75;
}

// Gộp mục của một tuần: ưu tiên nguồn mới (cập nhật trực tiếp hơn), bổ sung mục chưa trùng từ nguồn cũ.
export function dedupeItems(newItems, oldItems) {
  const merged = [];
  const pushUnique = (it) => {
    const dup = merged.find(x => isDuplicate(x, it));
    if (!dup) {
      merged.push({ ...it });
    } else {
      // Nếu bản đã giữ thiếu trường (chủ trì / thành phần / địa điểm), mượn từ bản còn lại.
      if (!dup.chutri && it.chutri) dup.chutri = it.chutri;
      if (!dup.thanhphan && it.thanhphan) dup.thanhphan = it.thanhphan;
      if (!dup.diadiem && it.diadiem) dup.diadiem = it.diadiem;
    }
  };
  for (const it of newItems || []) pushUnique(it);
  for (const it of oldItems || []) pushUnique(it);
  merged.sort((a, b) => a.date.localeCompare(b.date) || normTime(a.time).localeCompare(normTime(b.time)));
  return assignIds(merged);
}

export function mergeWeeks(newWeeks, oldWeeks) {
  const map = new Map();
  for (const w of newWeeks || []) {
    if (!w.key) continue;
    map.set(w.key, { key: w.key, start: w.start, newItems: w.items || [], oldItems: [] });
  }
  for (const w of oldWeeks || []) {
    if (!w.key) continue;
    if (!map.has(w.key)) map.set(w.key, { key: w.key, start: w.start, newItems: [], oldItems: w.items || [] });
    else map.get(w.key).oldItems.push(...(w.items || []));
  }
  const out = [];
  for (const w of map.values()) {
    const items = dedupeItems(w.newItems, w.oldItems);
    if (items.length || w.newItems.length || w.oldItems.length) {
      out.push({ key: w.key, start: w.start, items, _counts: { moi: w.newItems.length, cu: w.oldItems.length, gop: items.length } });
    }
  }
  out.sort((a, b) => a.key.localeCompare(b.key));
  return out;
}

/* ---------- So sánh với bản đã lưu ---------- */
export function diffMine(oldItems, newItems) {
  const old = new Map((oldItems || []).map(i => [i.id, i]));
  const out = [];
  for (const n of newItems.filter(i => i.mine)) {
    const o = old.get(n.id);
    if (!o) out.push({ kind: 'mới', item: n });
    else if (o.time !== n.time || o.diadiem !== n.diadiem) out.push({ kind: 'đổi', item: n });
  }
  return out;
}

const dm = date => `${+date.slice(8)}/${+date.slice(5, 7)}`;
export function describeChanges(ch) {
  const list = ch.slice(0, 3).map(c => `${c.kind === 'mới' ? 'Mới' : 'Đổi'} ${dm(c.item.date)} ${loc.shortTime(c.item.time)} ${c.item.content}`);
  return list.join('; ') + (ch.length > 3 ? ` (+${ch.length - 3})` : '');
}

// Tóm tắt mục trong ngày cho thông báo: "8h00 Họp…; 14h00 …".
// Mục có `clash` (danh sách tên mục trùng giờ) thì thêm cảnh báo cuối câu.
export function describeDay(items) {
  const s = items.slice().sort((a, b) => a.time.localeCompare(b.time));
  const bad = s.find(i => i.clash && i.clash.length);
  return s.slice(0, 3).map(i => `${loc.shortTime(i.time)} ${i.content}`).join('; ') + (s.length > 3 ? ` (+${s.length - 3})` : '') +
    (bad ? ` ⚠ Trùng giờ: ${bad.content} và ${bad.clash[0]}` : '');
}

// Mục của Thầy trong một ngày: lịch trường đã lọc theo vai trò, cộng lịch riêng (events), kèm `clash` nếu trùng giờ.
// Mỗi phần tử có dạng { time, content, clash? } để dùng với describeDay.
// done: mục Thầy đã tích "Xong" ({ khoá: ngày }) thì không nhắc nữa.
export function mineOnDate(weekDocs, cfg, date, events = [], done = {}) {
  const school = weekDocs.flatMap(w => w.items || []).filter(i => i.date === date && loc.matchItem(i, cfg).mine && !done['t:' + i.id]);
  const own = loc.expandEvents(events, date, date).filter(o => !done['e:' + o.key]);
  const clash = loc.findClashes([...school.map(loc.schoolSpan), ...own.map(loc.ownSpan)]);
  return [
    ...school.map(i => ({ time: i.time, content: i.content, clash: clash.get('t:' + i.id) })),
    ...own.map(o => ({ time: o.start || '00:00', content: o.title, clash: clash.get('e:' + o.key) }))
  ];
}

/* ---------- Chạy ---------- */
async function loadWeeks(DRY, LIVE) {
  if (DRY && !LIVE) {
    const oldWeeks = (process.env.FILES || '').split(',').filter(Boolean).map(f => {
      const items = parsePage(readFileSync(f, 'utf8'));
      const start = items.length ? loc.mondayOf(items[0].date) : null;
      return { key: start ? loc.weekKey(start) : null, start, items };
    }).filter(w => w.key);
    const newWeeks = (process.env.NEW_FILES || '').split(',').filter(Boolean).map(f => {
      const items = parseNewApi(JSON.parse(readFileSync(f, 'utf8')));
      const start = items.length ? loc.mondayOf(items[0].date) : null;
      return { key: start ? loc.weekKey(start) : null, start, items };
    }).filter(w => w.key);
    return mergeWeeks(newWeeks, oldWeeks);
  }
  const [resNew, resOld] = await Promise.allSettled([fetchNewWeeks(2), fetchOldWeeks(2)]);
  if (resNew.status === 'rejected') console.warn('Cảnh báo: không lấy được lịch từ nguồn mới:', resNew.reason?.message || resNew.reason);
  if (resOld.status === 'rejected') console.warn('Cảnh báo: không lấy được lịch từ nguồn cũ:', resOld.reason?.message || resOld.reason);
  if (resNew.status === 'rejected' && resOld.status === 'rejected') {
    throw new Error('Cả hai nguồn lịch (mới và cũ) đều lỗi.');
  }
  return mergeWeeks(
    resNew.status === 'fulfilled' ? resNew.value : [],
    resOld.status === 'fulfilled' ? resOld.value : []
  );
}

async function main() {
  const DRY = process.env.DRY === '1';
  const LIVE = process.env.LIVE === '1';
  const weeks = await loadWeeks(DRY, LIVE);
  if (!weeks.length) throw new Error('Không tách được tuần nào từ cả hai nguồn – có thể trang trường đã đổi giao diện.');

  if (DRY) {
    for (const w of weeks) {
      const c = w._counts;
      console.log(`\n== ${w.key} (từ ${w.start}) – Mới: ${c.moi}, Cũ: ${c.cu} → Sau gộp: ${c.gop} mục`);
      for (const it of w.items) {
        const m = loc.matchItem(it, loc.DEFAULT_CFG);
        console.log(`${m.mine ? '★' : ' '} ${it.date} ${it.time} ${it.content}  [${it.id}]${m.mine ? '  ← ' + m.roles.map(r => r.name + ': ' + r.kw).join(' | ') : ''}`);
      }
    }
    return;
  }

  const { initializeApp, cert } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const { getMessaging } = await import('firebase-admin/messaging');
  initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = getFirestore();
  const messaging = getMessaging();

  const devices = await db.collectionGroup('devices').get();
  const byUser = new Map();
  for (const d of devices.docs) {
    const uid = d.ref.parent.parent.id;
    if (!byUser.has(uid)) byUser.set(uid, []);
    byUser.get(uid).push(d);
  }

  const quiet = vnHourMin() >= 20 * 60 + 30; // sau 20h30 không gửi, dồn sang nhắc 6h sáng
  for (const [uid, docs] of byUser) {
    const cfgSnap = await db.doc(`users/${uid}/cfg/lich`).get();
    const cfg = cfgSnap.exists ? cfgSnap.data() : loc.DEFAULT_CFG;
    const changes = [];
    for (const w of weeks) {
      const ref = db.doc(`users/${uid}/lich/${w.key}`);
      const prev = await ref.get();
      const items = w.items.map(i => ({ ...i, ...(m => ({ mine: m.mine, roles: m.roles.map(r => r.name) }))(loc.matchItem(i, cfg)) }));
      await ref.set({ items, updated: new Date().toISOString(), start: w.start });
      // Lần đầu có tuần này trong kho thì chỉ lưu, không báo (tránh báo cả tuần).
      if (prev.exists) changes.push(...diffMine(prev.data().items, items));
    }
    // Xoá tuần cũ hơn 4 tuần.
    const oldKey = loc.weekKey(vnDate(-28));
    const all = await db.collection(`users/${uid}/lich`).get();
    for (const d of all.docs) if (d.id < oldKey) await d.ref.delete();

    console.log(`Đã lưu ${weeks.map(w => `${w.key}: ${w.items.length} mục (mới ${w._counts.moi}, cũ ${w._counts.cu})`).join(', ')}; thay đổi của Thầy: ${changes.length}`);
    if (!changes.length || quiet) continue;
    const msg = { title: 'Lịch trường thay đổi', body: describeChanges(changes) };
    const res = await messaging.sendEach(docs.map(d => ({ token: d.data().token, data: msg, webpush: { headers: { Urgency: 'high', TTL: '3600' } } })));
    for (let i = 0; i < res.responses.length; i++) {
      const r = res.responses[i];
      if (!r.success && r.error?.code === 'messaging/registration-token-not-registered') await docs[i].ref.delete();
    }
    console.log(`Đã báo ${res.successCount}/${docs.length} thiết bị: ${msg.body}`);
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  main().catch(e => { console.error(e); process.exit(1); });
}
