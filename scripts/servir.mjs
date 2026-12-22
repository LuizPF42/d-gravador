// Servidor estático mínimo para abrir o app. Necessário porque em file:// a origem
// é opaca e o Web Worker que faz o processamento não carrega.
//
//   node scripts/servir.mjs            → http://localhost:8099
//   node scripts/servir.mjs 3000       → outra porta
//
// Só usa módulos internos do Node. Nada para instalar.
//
// COOP + COEP não são decoração: eles ligam `crossOriginIsolated`, que é a condição
// que o onnxruntime-web exige para usar a build multi-thread do WASM. Sem eles o
// WASM roda em UM thread, e o embedding de voz é 90% do custo da diarização.
// Medido em 02/09/2026 (i5-1240P, micro-benchmark de forwards, duas rodadas
// intercaladas por origem para anular a deriva da máquina):
//
//   sem os cabeçalhos   1 thread    1548-1576 ms por embedding, 361-410 ms por segmentação
//   com os cabeçalhos   4 threads    524-552 ms                 174-180 ms
//
// 2,9× no embedding e 2,2× na segmentação. Numa diarização de 126s de áudio isso é
// ~97s contra ~35s, ou seja, a diferença entre a diarização ser o gargalo e não ser.
//
// O COEP require-corp exige que TODO recurso de outra origem seja limpo de CORS.
// Verificado: o jsdelivr (biblioteca) e o huggingface.co (modelos) passam, e o app
// carrega e roda igual. Se algum dia entrar um recurso externo sem CORS, ele quebra
// aqui e não em produção, o que é o lugar certo para descobrir.
//
// Isto NÃO ajuda em file://, onde não há cabeçalho nenhum: lá o WASM segue em um
// thread só, e é mais um item na conta de escolher `file://` por conveniência.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORTA = Number(process.argv[2]) || 8099;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
  '.webm': 'audio/webm', '.mp4': 'video/mp4', '.flac': 'audio/flac',
};

http.createServer((req, res) => {
  let pedido;
  try { pedido = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
  catch { res.writeHead(400).end('400'); return; }   // URL malformada derrubava o servidor
  const alvo = path.join(RAIZ, pedido === '/' ? 'index.html' : pedido);
  // Com o separador: sem ele, a pasta vizinha "d-gravador-audios" passava no teste.
  if (!alvo.startsWith(RAIZ + path.sep)) { res.writeHead(403).end('403'); return; }   // sem subir de pasta
  fs.readFile(alvo, (erro, dados) => {
    if (erro) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Não encontrado: ' + pedido); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(alvo).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': dados.length,
      'Cache-Control': 'no-cache',
      'Cross-Origin-Opener-Policy': 'same-origin',      // ver o comentário do topo:
      'Cross-Origin-Embedder-Policy': 'require-corp',   // é isto que libera o WASM multi-thread
    });
    res.end(dados);
  });
}).listen(PORTA, '127.0.0.1', () => {   // só esta máquina, como o servir.py: a pasta pode ter gravações
  console.log(`Servindo ${RAIZ}`);
  console.log(`Abra:  http://localhost:${PORTA}`);
  console.log('Ctrl+C para parar.');
});
