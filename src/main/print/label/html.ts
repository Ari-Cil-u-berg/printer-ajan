import type { LabelElement, LabelJob, LabelPartSize, LabelTextPart } from '../../../shared/types';

/**
 * Etiketin HTML'i — ajanın İÇİNDE kurulur; sunucudan gelen metin yalnız kaçışlanmış
 * düz metin olarak girer (HTML/CSS/SVG sunucudan alınmaz). Sayfada betik yok
 * (pencere `javascript:false`), CSP ağı ve dış kaynağı kapatır; logo yalnız
 * doğrulanmış `data:image/png` adresi. Aynı HTML iki yolun ikisine de gider:
 * sürücüye sayfa olarak ve 1 bitlik resme.
 *
 * Ölçüler mm: tarayıcı mm'yi 96 dpi CSS pikseline çevirir. Resim yolunda sayfa CSS `zoom`
 * ile `dpi / 96` büyütülür (`scale`), böylece 1 mm = yazıcının nokta sayısı. Pencerenin
 * yakınlaştırması (`setZoomFactor`) kullanılmaz: yükleme sıfırlıyordu (23.11 duman testi).
 */

/** Yazı boyu, mm (harf yüksekliği ~ yazı boyunun %70'i). Küçük etikette okunur kalsın diye sabit. */
export const LABEL_FONT_MM: Record<LabelPartSize, number> = { S: 2.8, M: 3.8, L: 5.4, XL: 8.5 };

/**
 * Arial/Helvetica Bold glif genişlikleri (1000 birim/em; Adobe Helvetica-Bold AFM — Arial aynı
 * ölçülerle çizilir). `FIT` satırı sayfada betik olmadan (pencerede JavaScript kapalı) ölçülemez:
 * genişlik buradan tahmin edilir, SVG `textLength` metni tam genişliğe oturtur — tahmin yalnız
 * harflerin ne kadar sıkışıp genişleyeceğini belirler.
 */
const BOLD_WIDTHS: Record<string, number> = (() => {
  const table: Record<string, number> = {};
  const set = (chars: string, width: number) => {
    for (const ch of chars) table[ch] = width;
  };
  set(' ', 278);
  set('0123456789$#_', 556);
  set('!()-:;[]`*', 333);
  set(".,/'\\", 278);
  set('"', 474);
  set('%', 889);
  set('&ABCDHKNRU', 722);
  set('EPSVXY', 667);
  set('FLTZ?bdghnopqu', 611);
  set('GOQw', 778);
  set('Iijl', 278);
  set('Jacekstvxy', 556);
  set('M', 833);
  set('W', 944);
  set('m', 889);
  set('frt', 333);
  set('r', 389);
  set('z', 500);
  set('+<=>^~', 584);
  set('@', 975);
  set('{}', 389);
  set('|', 280);
  return table;
})();

/** Türkçe harfler temel harfin genişliğinde (aksan genişlik değiştirmez). */
const BASE_LETTER: Record<string, string> = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', Ç: 'C', Ğ: 'G', İ: 'I', Ö: 'O', Ş: 'S', Ü: 'U' };

/** Metnin kalın Arial'da em cinsinden tahmini genişliği. Bilinmeyen karakter ortalama (0,6 em). */
export function boldWidthEm(text: string): number {
  let units = 0;
  for (const ch of text) units += BOLD_WIDTHS[BASE_LETTER[ch] ?? ch] ?? 600;
  return Math.max(units, 300) / 1000;
}

const PADDING_MM = 1.5;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** QR'ın SVG yolu: her siyah modül 1×1 kare (yatay komşular tek dikdörtgende). */
export function qrPath(rows: readonly string[]): string {
  const parts: string[] = [];
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (row[x] !== '1') {
        x += 1;
        continue;
      }
      const start = x;
      while (x < row.length && row[x] === '1') x += 1;
      parts.push(`M${start} ${y}h${x - start}v1h-${x - start}z`);
    }
  });
  return parts.join('');
}

/** QR standardının sessiz bölgesi: her kenarda 4 modül (CodeRabbit #14). */
export const QR_QUIET = 4;

/**
 * QR'ın kenarı (mm): modül başına TAM SAYI yazıcı noktası, en az 2 (1 noktalık modül okunmaz).
 * Önce etiketin kısa kenarının yarısı denenir; modül başına 2 nokta düşmüyorsa kenar, etiketin
 * kullanılabilir kısa kenarına kadar büyür. Orada da sığmıyorsa sığan en büyük (en az 1).
 * 177 modüllük QR 50×30 mm / 203 dpi'de yarım kenara (15 mm ≈ 120 nokta) sığmıyordu (CodeRabbit #14).
 */
export function qrSideMm(modules: number, job: Pick<LabelJob, 'widthMm' | 'heightMm' | 'dpi'>): number {
  const total = modules + QR_QUIET * 2;
  const dotsFor = (mm: number) => Math.floor((mm / 25.4) * job.dpi);
  const short = Math.min(job.widthMm, job.heightMm);
  const preferred = Math.floor(dotsFor(short * 0.5) / total);
  const fits = Math.floor(dotsFor(short - PADDING_MM * 2) / total);
  const perModule = Math.max(1, Math.min(Math.max(2, preferred), fits));
  return Math.round(((total * perModule) / job.dpi) * 25.4 * 100) / 100;
}

/** Barkod sessiz bölgesi, her yanda modül (Code 128 en az 10, EAN-13 sol 11 / sağ 7). */
export const BARCODE_QUIET = 11;

/**
 * Barkodun ölçüsü (mm): modül başına TAM SAYI nokta (okuyucu için), sığdığı kadar (en çok 3);
 * yükseklik etiketin %28'i, 6–14 mm arası.
 */
export function barcodeSizeMm(modules: number, job: Pick<LabelJob, 'widthMm' | 'heightMm' | 'dpi'>): { width: number; height: number } {
  const total = modules + BARCODE_QUIET * 2;
  const usable = Math.floor(((job.widthMm - PADDING_MM * 2) / 25.4) * job.dpi);
  const perModule = Math.max(1, Math.min(3, Math.floor(usable / total)));
  // 1 noktada bile sığmıyorsa etiketin genişliğine sıkışır (okunmayabilir; sunucu önizlemede uyarır).
  const width = Math.min(Math.round(((total * perModule) / job.dpi) * 25.4 * 100) / 100, job.widthMm - PADDING_MM * 2);
  const height = Math.round(Math.min(14, Math.max(6, job.heightMm * 0.28)) * 10) / 10;
  return { width, height };
}

/** Barkod çubuklarının SVG yolu (yan yana siyah modüller tek dikdörtgen). */
export function barsPath(bars: string): string {
  return qrPath([bars]);
}

/** `FIT` satırının en çok yüksekliği (mm): etiketin kabaca yarısı, çok kısa etikette en az 6. */
export function fitMaxHeightMm(job: Pick<LabelJob, 'heightMm'>): number {
  return Math.round(Math.max(6, job.heightMm * 0.55 - PADDING_MM * 2) * 10) / 10;
}

function partHtml(part: LabelTextPart, cls: string): string {
  return `<span class="${cls}" style="font-size:${LABEL_FONT_MM[part.size]}mm;font-weight:${part.bold ? 700 : 400}">${escapeHtml(part.text)}</span>`;
}

function element(el: LabelElement, job: LabelJob): string {
  switch (el.type) {
    case 'text': {
      const align = el.align ?? 'center';
      const weight = el.bold ? 700 : 400;
      const inverse = el.inverse ? ' i' : '';
      if (el.size === 'FIT') {
        // SVG'de 1 em = 1000 birim; metin `textLength` ile kutunun tam genişliğine oturur.
        const width = Math.round(boldWidthEm(el.text) * 1000);
        const anchor = align === 'left' ? ['start', 0] : align === 'right' ? ['end', width] : ['middle', width / 2];
        return (
          `<div class="f${inverse}"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 1000" preserveAspectRatio="xMidYMid meet" ` +
          `style="width:100%;max-height:${fitMaxHeightMm(job)}mm"><text x="${anchor[1]}" y="800" font-size="1000" ` +
          `font-weight="${weight}" text-anchor="${anchor[0]}" textLength="${width}" lengthAdjust="spacingAndGlyphs" fill="currentColor">` +
          `${escapeHtml(el.text)}</text></svg></div>`
        );
      }
      const size = LABEL_FONT_MM[el.size];
      return `<div class="t${inverse}" style="font-size:${size}mm;font-weight:${weight};text-align:${align}">${escapeHtml(el.text)}</div>`;
    }
    case 'row':
      return `<div class="r">${partHtml(el.left, 'rl')}${partHtml(el.right, 'rr')}</div>`;
    case 'barcode': {
      const { width, height } = barcodeSizeMm(el.bars.length, job);
      const n = el.bars.length;
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-${BARCODE_QUIET} 0 ${n + BARCODE_QUIET * 2} 1" preserveAspectRatio="none" ` +
        `style="width:${width}mm;height:${height}mm;flex:none" shape-rendering="crispEdges"><path fill="#000" d="${barsPath(el.bars)}"/></svg>`;
      const text = el.text ? `<div class="bt">${escapeHtml(el.text)}</div>` : '';
      return `<div class="b">${svg}${text}</div>`;
    }
    case 'frame':
      return '';
    case 'qr': {
      const n = el.rows.length;
      const side = qrSideMm(n, job);
      return (
        `<div class="c"><svg xmlns="http://www.w3.org/2000/svg" viewBox="-${QR_QUIET} -${QR_QUIET} ${n + QR_QUIET * 2} ${n + QR_QUIET * 2}" ` +
        `style="width:${side}mm;height:${side}mm;flex:none" shape-rendering="crispEdges">` +
        `<path fill="#000" d="${qrPath(el.rows)}"/></svg></div>`
      );
    }
    case 'logo':
      return `<div class="c"><img alt="" src="${el.src}"></div>`;
    case 'line':
      return '<div class="l"></div>';
  }
}

/**
 * İçeriğin dönüşümü. Kaydırma OKUMA yönünde (etiketi okuyan kişi için sağ/aşağı): döndürmeden
 * SONRA uygulanan `translate` döndürülmüş eksende kayar (CSS dönüşümleri sağdan sola uygulanır).
 */
export function contentTransform(job: Pick<LabelJob, 'rotate' | 'shiftXmm' | 'shiftYmm'>): string {
  const parts: string[] = [];
  if (job.rotate === 180) parts.push('rotate(180deg)');
  const x = job.shiftXmm ?? 0;
  const y = job.shiftYmm ?? 0;
  if (x !== 0 || y !== 0) parts.push(`translate(${x}mm,${y}mm)`);
  return parts.length > 0 ? `transform:${parts.join(' ')};` : '';
}

export function labelHtml(job: LabelJob, scale = 1): string {
  const body = job.elements.map((el) => element(el, job)).join('');
  const rotate = contentTransform(job);
  const frame = job.elements.some((el) => el.type === 'frame');
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>
@page{size:${job.widthMm}mm ${job.heightMm}mm;margin:0}
*{box-sizing:border-box;margin:0;padding:0}
html{zoom:${scale}}
html,body{width:${job.widthMm}mm;height:${job.heightMm}mm;overflow:hidden;background:#fff;color:#000}
body{font-family:Arial,Helvetica,"Segoe UI","Liberation Sans",sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.p{width:100%;height:100%;padding:${PADDING_MM}mm;display:flex;flex-direction:column;justify-content:center;gap:0.8mm;${rotate}}
${frame ? 'body{padding:0.6mm}\n.p{border:0.4mm solid #000;border-radius:1.2mm}\n' : ''}.t{line-height:1.12;overflow-wrap:anywhere;white-space:pre-wrap}
.i{background:#000;color:#fff;padding:0.3mm 1mm;border-radius:0.6mm}
.f{display:flex;justify-content:center;flex:none;line-height:0}
.f svg{overflow:visible;font-family:Arial,Helvetica,"Segoe UI","Liberation Sans",sans-serif}
.f.i{padding:0.6mm 1mm}
.r{display:flex;justify-content:space-between;align-items:baseline;gap:1.5mm;line-height:1.12}
.rl{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.rr{flex:none;white-space:nowrap}
.b{display:flex;flex-direction:column;align-items:center;flex:none}
.bt{font-size:2.6mm;line-height:1.1;letter-spacing:0.3mm}
.c{display:flex;justify-content:center}
.c img{max-width:100%;max-height:${Math.max(6, job.heightMm * 0.35)}mm;object-fit:contain}
.l{border-top:0.4mm solid #000}
</style></head><body><div class="p">${body}</div></body></html>`;
}
