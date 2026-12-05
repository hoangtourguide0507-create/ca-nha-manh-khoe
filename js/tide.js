// Cảnh báo triều cường TP.HCM theo âm lịch.
//
// Triều cường trên sông Sài Gòn lên cao theo hai kỳ mỗi tháng âm:
//   • kỳ rằm   : 14 → 18 âm
//   • kỳ mùng 1: cuối tháng → mùng 3 âm
// Cao nhất vào tháng 9 – 11 âm, tháng Chạp và tháng Giêng vẫn còn cao.
// Đỉnh triều thường lên chiều tối (khoảng 16h – 20h), mỗi ngày lệch một chút.
// Đây là ước lượng theo lịch, giờ và mức nước chính xác xem bản tin của Đài KTTV Nam Bộ.
//
// worker/worker.js có bản sao của các hàm này (Worker là một file) — sửa ở đây thì sửa cả bên đó.

import { toLunar } from './lunar.js';

export const TIDE_DEFAULT = { on: true, kys: ['ram'], season: 'all', hour: 8 };
export const TIDE_HOURS = 'khoảng 16h – 20h';
export const TIDE_SEARCH = 'https://www.google.com/search?q=' + encodeURIComponent('dự báo triều cường TPHCM hôm nay');

export const KYS = [
  { id: 'ram', name: 'Kỳ rằm', range: '14 – 18 âm' },
  { id: 'dau', name: 'Kỳ mùng 1', range: '30 – mùng 3 âm' },
];

const pad = (n) => String(n).padStart(2, '0');
function addDay(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + n * 86400000);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** Cấu hình đã lưu (config id 'tide') ghép với mặc định. */
export function tideConfig(saved) {
  const c = { ...TIDE_DEFAULT, ...(saved || {}) };
  if (!Array.isArray(c.kys)) c.kys = TIDE_DEFAULT.kys;
  return c;
}

/** Tháng âm của đợt triều (ngày cuối tháng tính sang tháng sau). */
function tideMonth(l) {
  return l.day >= 25 ? (l.month % 12) + 1 : l.month;
}

/** Mức triều theo tháng âm. */
export function tideLevel(month) {
  if (month >= 9 && month <= 11) return { id: 'high', label: 'Mùa triều cường — dễ ngập', short: 'triều rất cao' };
  if (month === 12 || month === 1) return { id: 'mid', label: 'Triều còn cao', short: 'triều cao' };
  return { id: 'low', label: 'Triều thường thấp hơn mùa cao điểm', short: 'triều lên' };
}

/** Ngày 'YYYY-MM-DD' có nằm trong đợt triều cường không. null nếu không. */
export function tideDay(s, cfg = TIDE_DEFAULT) {
  if (!cfg.on) return null;
  const l = toLunar(s);
  let ky = null;
  if (cfg.kys.includes('ram') && l.day >= 14 && l.day <= 18) ky = 'ram';
  else if (cfg.kys.includes('dau') && (l.day <= 3 || l.day === l.monthDays)) ky = 'dau';
  if (!ky) return null;
  const month = tideMonth(l);
  if (cfg.season === 'season' && !(month >= 9 || month === 1)) return null;
  return { day: s, ky, lunar: l, month, level: tideLevel(month), peak: ky === 'ram' ? l.day >= 15 && l.day <= 17 : l.day >= 1 && l.day <= 3 };
}

/** Đợt triều gần nhất có ngày cuối >= from (đang diễn ra hoặc sắp tới), dò tối đa `within` ngày. */
export function nextTide(from, cfg = TIDE_DEFAULT, within = 40) {
  if (!cfg.on) return null;
  let s = from;
  // đang giữa đợt thì lùi về ngày đầu
  if (tideDay(s, cfg)) while (tideDay(addDay(s, -1), cfg)) s = addDay(s, -1);
  for (let i = 0; i < within; i++, s = addDay(s, 1)) {
    const first = tideDay(s, cfg);
    if (!first) continue;
    const days = [first];
    let e = s;
    while (days.length < 8) {
      const nx = tideDay(addDay(e, 1), cfg);
      if (!nx) break;
      days.push(nx);
      e = addDay(e, 1);
    }
    return { start: s, end: e, days, ky: first.ky, level: tideLevel(days[days.length >> 1].month) };
  }
  return null;
}
