#!/usr/bin/env node
/**
 * Çevrimdışı protokolü backend deposundan kopyalar.
 *   node scripts/sync-offline-protocol.mjs ../ari-adisyon-backend
 * Kaynak tek: backend `packages/types/src/offline*.ts` ve satır hesabının
 * kullandığı saf yardımcılar (porsiyon, ek seçenek, set menü). Kopyadan sonra
 * `npm test` — vektör testi iki tarafın aynı baytları ürettiğini doğrular.
 */
import fs from 'node:fs';
import path from 'node:path';

const backend = process.argv[2];
if (!backend) {
  console.error('Kullanım: node scripts/sync-offline-protocol.mjs <backend deposu>');
  process.exit(1);
}
const src = path.join(backend, 'packages/types/src');
const dst = path.join(path.dirname(new URL(import.meta.url).pathname), '../src/main/offline');
const head = (file) =>
  `/**\n * KOPYA — kaynak: ari-adisyon-backend/packages/types/src/${file}.\n * Elle değiştirme; \`node scripts/sync-offline-protocol.mjs <backend yolu>\` ile yenile.\n * Sözleşme \`tests/offline-protocol.test.mjs\` içindeki sabit vektörlerle kilitli.\n */\n`;

/** [kaynak, hedef, içerik dönüşümü] — backend'deki `./offline` burada `./protocol`. */
const FILES = [
  ['offline.ts', 'protocol.ts'],
  ['offline-vectors.ts', 'vectors.ts'],
  ['package-fee.ts', 'package-fee.ts'],
  ['offline-lines.ts', 'offline-lines.ts', (s) => s.replace(/from '\.\/offline'/g, "from './protocol'")],
  ['portions.ts', 'portions.ts'],
  ['product-options.ts', 'product-options.ts'],
  ['set-menu.ts', 'set-menu.ts'],
];

// Önce hepsi okunur, sonra yazılır: bir kaynak eksikse hiçbir dosya değişmez
// (yarım kopya = iki tarafın sözleşmesi karışık).
const out = FILES.map(([from, to, transform]) => {
  const body = fs.readFileSync(path.join(src, from), 'utf8');
  return [to, head(from) + (transform ? transform(body) : body)];
});
for (const [to, content] of out) fs.writeFileSync(path.join(dst, to), content);
console.log(`${FILES.map(([, to]) => to).join(', ')} güncellendi`);
