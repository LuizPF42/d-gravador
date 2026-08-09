// Servidor estático mínimo para abrir o app. Necessário porque em file:// a origem
// é opaca e o Web Worker que faz o processamento não carrega.
//
//   node servir.mjs            → http://localhost:8099
//   node servir.mjs 3000       → outra porta
//
// Só usa módulos internos do Node. Nada para instalar.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = path.dirname(fileURLToPath(import.meta.url));
const PORTA = Number(process.argv[2]) || 8099;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
  '.webm': 'audio/webm', '.mp4': 'video/mp4', '.flac': 'audio/flac',
};

http.createServer((req, res) => {
  const pedido = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const alvo = path.join(RAIZ, pedido === '/' ? 'index.html' : pedido);
  if (!alvo.startsWith(RAIZ)) { res.writeHead(403).end('403'); return; }   // sem subir de pasta
  fs.readFile(alvo, (erro, dados) => {
    if (erro) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Não encontrado: ' + pedido); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(alvo).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': dados.length,
      'Cache-Control': 'no-cache',
    });
    res.end(dados);
  });
}).listen(PORTA, () => {
  console.log(`Servindo ${RAIZ}`);
  console.log(`Abra:  http://localhost:${PORTA}`);
  console.log('Ctrl+C para parar.');
});
