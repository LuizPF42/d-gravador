(() => {
'use strict';

// ============================================================================
// WORKER — todo o trabalho pesado. A thread principal só cuida da interface.
// O mesmo script roda no worker ou, em file://, na página.
// ============================================================================
// As bibliotecas do CDN são importadas sob demanda nos dois ambientes.
// 3.8.1 e não a 4.x: a 4.2.0 ainda tem regressão de timestamp no Whisper
// (transformers.js#1684), e timestamp por palavra é a espinha deste app.
const CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
let TJS = null;
async function lib() {
  if (!TJS) {
    TJS = await import(CDN);
    TJS.env.allowLocalModels = false;              // só modelos do HF Hub, cacheados pelo browser
  }
  return TJS;
}

const SR = 16000;
// Canal de mensagens: no worker é postMessage; na página, a cola instala um objeto
// em self.__canal que entrega direto, sem serializar.
const CANAL = self.__canal ?? {
  enviar: o => self.postMessage(o),
  receber: cb => { self.onmessage = e => cb(e.data); },
};
const post = o => CANAL.enviar(o);
const log = (m, cls = '') => post({ t: 'log', m, cls });

// Um worker morto por memória não consegue relatar nada, e o ErrorEvent que chega
// na página vem vazio. Estes três avisam antes de morrer, quando dá, e o 'pronto'
// distingue "não conseguiu nem carregar" de "morreu trabalhando".
self.addEventListener('error', e =>
  log(`Erro no worker: ${e.message || '(sem mensagem)'} @ ${e.filename || '?'}:${e.lineno ?? '?'}`, 'err'));
// Passa por friendly() em vez de despejar a mensagem crua: uma rejeição fora do
// try/catch de run() é justamente onde chegam as falhas de GPU, e o texto interno
// do driver não ajuda ninguém.
self.addEventListener('unhandledrejection', e => {
  const r = e.reason;
  log(`Promessa rejeitada no worker: ${r instanceof Error ? friendly(r) : (r?.message ?? r)}`, 'err');
});
const memoria = () => {
  const m = self.performance?.memory;
  return m ? `${(m.usedJSHeapSize / 1048576).toFixed(0)}MB usados de ${(m.jsHeapSizeLimit / 1048576).toFixed(0)}MB` : null;
};
// Progresso e prévia saem a cada token gerado. Sem limitar a taxa, um clipe curto
// manda milhares de mensagens e a thread principal passa mais tempo redesenhando
// texto do que respondendo: medido 8,9s de bloqueio no pior caso. 10 por segundo
// por canal é imperceptível para quem olha e some do perfil.
const ultimo = {};
function prog(canal, label, pct, detalhe = '') {
  const agora = performance.now();
  if (pct != null && pct < 100 && agora - (ultimo[canal] ?? 0) < 100) return;
  ultimo[canal] = agora;
  post({ t: 'prog', canal, label, pct, detalhe });
}
let ultLive = 0;
function live(text) {
  const agora = performance.now();
  if (agora - ultLive < 100) return;
  ultLive = agora;
  post({ t: 'live', text });
}
const fmt = t => { const ds = Math.round(t * 10);
  return `${String(Math.floor(ds / 600)).padStart(2, '0')}:${((ds % 600) / 10).toFixed(1).padStart(4, '0')}`; };
const fmtDur = s => s >= 5400 ? `${(s / 3600).toFixed(1)}h` : s >= 90 ? `${Math.round(s / 60)}min` : `${Math.ceil(s)}s`;
const MB = n => (n / 1048576).toFixed(0) + 'MB';
const yield_ = () => new Promise(r => setTimeout(r, 0));

let audio = null, sourceBlob = null, audioName = '';

// Um agregador de download por canal: com ASR e diarizador carregando ao mesmo
// tempo, um Map compartilhado misturaria os dois números.
function mkProgress(canal) {
  const files = new Map();
  return p => {
    if (p.status === 'initiate') files.set(p.file, { loaded: 0, total: 0 });
    else if (p.status === 'progress') files.set(p.file, { loaded: p.loaded, total: p.total || p.loaded });
    else if (p.status === 'done') { const f = files.get(p.file); if (f) f.loaded = f.total; }
    else return;
    let loaded = 0, total = 0;
    for (const f of files.values()) { loaded += f.loaded; total += f.total; }
    if (total) prog(canal, 'Baixando modelo', loaded / total * 100, `${MB(loaded)} / ${MB(total)}`);
  };
}

let asr = null, asrKey = '', segProc = null, segModel = null, embProc = null, embModel = null;

async function loadTagarela(c) {
  const cdn = 'https://cdn.jsdelivr.net/npm/';
  const base = 'https://huggingface.co/' + c.model + '/resolve/6235416f71c11eeaf81c534c9a78b1ebd38ecdb9/';
  prog('asr', 'Carregando TAGARELA', null, 'Até 673 MB no primeiro uso');
  const { fromUrls } = await import(cdn + 'parakeet.js@1.4.4/+esm');
  const model = await fromUrls({
    encoderUrl: base + 'encoder-model.int8.onnx',
    decoderUrl: base + 'decoder_joint-model.int8.onnx',
    tokenizerUrl: base + 'vocab.txt',
    preprocessorUrl: base + 'nemo128.onnx',
    preprocessorBackend: 'onnx',
    backend: c.device === 'webgpu' ? 'webgpu-hybrid' : 'wasm',
    cpuThreads: crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1,
    wasmPaths: cdn + 'onnxruntime-web@1.24.1/dist/',
  });
  return {
    transcribe: pcm => model.transcribeLongAudio(pcm, SR, {
      returnTimestamps: 'word', chunkLengthS: 40, enableProfiling: false,
    }),
    dispose: () => Promise.allSettled([
      model.encoderSession.release(), model.joinerSession.release(),
      model.onnxPreprocessor?.session?.release(),
    ]),
  };
}

async function loadASR(c) {
  const key = `${c.model}|${c.device}|${c.tagarela ? 'int8' : c.dec}`;
  if (asrKey === key) return;
  // Sem isto, trocar de modelo empilha os dois na memória e o navegador acaba
  // matando o worker: depois de tentar o turbo, até o small passava a falhar.
  if (asr) { try { await asr.dispose(); } catch {} asr = null; asrKey = ''; }
  if (c.tagarela) {
    asr = await loadTagarela(c);
    asrKey = key;
    return;
  }
  // Encoder fp32 como regra. Testado numa RTX 3060 em WebGPU com whisper-base, 30s de
  // fala: fp32+q4 devolve 85 palavras corretas, enquanto fp16 devolve 1 palavra,
  // q4 entra em loop, bnb4 devolve lixo, uint8 devolve vazio e int8/q4f16 nem
  // carregam. Nenhum encoder quantizado serve, por mais que economizasse download.
  // EXCEÇÃO: o large-v3-turbo em WebGPU usa fp16 nas duas pontas. O encoder fp32
  // dele tem 2,4 GB e trava na criação da sessão dentro do teto de 4 GB do WASM de
  // 32 bits (medido aqui em 09/08/2026); o par fp16+fp16 foi demonstrado funcionando
  // com este mesmo repositório em transformers.js#1590, e derruba o encoder para
  // 1,27 GB. O teste do fp16 que falhou acima era em outro modelo e com decoder q4.
  // Decoder: q4 na GPU (o fp32 degradou para 12 palavras no mesmo teste) e int8 na
  // CPU, porque 'q8' aponta para _quantized.onnx, que falha ao carregar.
  const turboGPU = /large-v3-turbo/.test(c.model) && c.device === 'webgpu';
  const enc = turboGPU ? 'fp16' : 'fp32';
  const dec = c.dec !== 'auto' ? c.dec : turboGPU ? 'fp16' : c.device === 'webgpu' ? 'q4' : 'int8';
  prog('asr', 'Carregando modelo', null, c.model);
  const mem = memoria();
  log(`Carregando ${c.model.split('/')[1]} com encoder ${enc} e decoder ${dec} em ${c.device}.` + (mem ? ` Memória: ${mem}.` : ''));
  if (c.tamMB) log(`Se for o primeiro uso deste modelo, o download é de cerca de ${c.tamMB} MB. ` +
    'Arquivos de dados externos não reportam progresso, então a barra pode ficar em 100% enquanto o download continua.');
  const { pipeline } = await lib();
  asr = await pipeline('automatic-speech-recognition', c.model, {
    device: c.device,
    dtype: { encoder_model: enc, decoder_model_merged: dec },
    progress_callback: mkProgress('asr'),
  });
  if (c.device === 'webgpu') {                     // como no demo oficial do transformers.js:
    prog('asr', 'Compilando shaders', null);       // uma passada boba compila tudo antes do trabalho real
    await asr(new Float32Array(SR), { language: 'en' });
  }
  asrKey = key;
}

async function loadDiarizer() {
  const pc = mkProgress('diar');
  if (!segModel) {
    prog('diar', 'Carregando diarizador', null, 'pyannote-segmentation-3.0');
    const id = 'onnx-community/pyannote-segmentation-3.0';
    const { AutoProcessor, AutoModelForAudioFrameClassification } = await lib();
    segProc = await AutoProcessor.from_pretrained(id);
    // WebGPU não suporta este modelo: onnxruntime#21386. O demo oficial fixa wasm igual.
    segModel = await AutoModelForAudioFrameClassification.from_pretrained(id,
      { device: 'wasm', dtype: 'fp32', progress_callback: pc });
  }
  if (!embModel) {
    prog('diar', 'Carregando modelo de voz', null, 'wespeaker-voxceleb-resnet34-LM');
    const id = 'onnx-community/wespeaker-voxceleb-resnet34-LM';
    const { AutoProcessor, AutoModel } = await lib();
    embProc = await AutoProcessor.from_pretrained(id);
    embModel = await AutoModel.from_pretrained(id, { dtype: 'fp32', progress_callback: pc });
  }
}

// ---- diarização --------------------------------------------------------------
// Passar o áudio inteiro num forward só custava ~4,8 GB em 37 min de reunião e matava
// a aba. O pyannote foi treinado em janelas de 10s, então processamos em janelas e
// reidentificamos o locutor globalmente por embedding de voz. Pico medido: ~380 MB.
//
// Código adaptado de onnx-asr (Copyright (c) 2025 Ilya Stupakov, MIT)
// e pyannote.audio (Copyright (c) 2020 CNRS, MIT). Consulte LICENSES/.
// A COSTURA DAS JANELAS é porte do pyannote, via onnx-asr (models/pyannote.py), e são
// três coisas que só funcionam juntas:
//
//   1. Marginalização do powerset. A saída tem 7 classes: NO_SPEAKER, SPEAKER_1..3 e
//      os três pares sobrepostos. Antes os pares eram DESCARTADOS, e com isso toda
//      fala sobreposta desaparecia da diarização; em entrevista, sobreposição é
//      justamente onde as pessoas se atropelam. Um frame marcado SPEAKERS_1_AND_2 é
//      evidência a favor do locutor 1 E do locutor 2, então a probabilidade do par
//      entra nas duas colunas.
//   2. Janelas sobrepostas (10s com passo de ~5s, como o pyannote) fundidas pela
//      média na região comum. É o que denoisa a fronteira: cada frame passa a ter
//      duas medições independentes em vez de uma.
//   3. Casamento dos rótulos locais por permutação antes de fundir. Os ids do
//      pyannote valem SÓ dentro da janela: a coluna 1 de uma janela pode ser a
//      coluna 2 da seguinte. Fundir sem casar misturaria duas pessoas na mesma
//      coluna, o que é pior que não fundir.
//
// O casamento também deixa o rótulo local coerente ao longo do arquivo, mas isso NÃO
// substitui a identidade global: a cadeia se apoia em 5s de sobreposição por vez e
// não sobrevive a quem fala só no começo e volta no fim. Identidade global continua
// vindo do embedding de voz e de agrupar(), como no pyannote.
const SEG_W = 10 * SR;                             // janela de segmentação (tamanho de treino)
const SEG_RF = 991, SEG_HOP = 270;                 // campo receptivo e passo do modelo, em amostras
const SEG_F = Math.floor((SEG_W - SEG_RF) / SEG_HOP) + 1;   // 589 frames para 10s
const SEG_KEEP = 296;                              // frames novos por janela
// O passo é 296 frames em vez de 5s redondos de propósito: 296×270 = 79920 amostras,
// múltiplo exato do passo de frame, e assim o frame local j da janela w é o frame
// global w×296+j sem arredondamento. Com 5s exatos (80000) o resto de 80 amostras
// por janela viraria ~2,3s de deriva num áudio de 38 min.
const SEG_STEP = SEG_KEEP * SEG_HOP;               // 79920 amostras (~4,995s)
const SEG_OV = SEG_F - SEG_KEEP;                   // 293 frames de sobreposição
const SEG_ON = 0.5, SEG_OFF = 0.35;                // histerese: entra em 0.5, sai em limiar-0.15
const PERMS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
const EMB_W = 3.0, EMB_STEP = 2.0, MIN_EMB = 0.7;  // janela deslizante de embedding de voz

async function diarize(nspk) {
  const dur = audio.length / SR;

  // probabilidade por frame dos 3 locutores locais, no eixo de tempo global
  const nJan = Math.max(1, Math.ceil(Math.max(0, audio.length - SEG_W) / SEG_STEP) + 1);
  const nF = (nJan - 1) * SEG_KEEP + SEG_F;
  const P = [new Float32Array(nF), new Float32Array(nF), new Float32Array(nF)];
  const escrito = new Uint8Array(nF);
  const tFrame = g => (g * SEG_HOP + SEG_RF / 2) / SR;
  let ultimoF = -1;

  for (let w = 0; w < nJan; w++) {
    const off = w * SEG_STEP;
    const chunk = audio.subarray(off, Math.min(off + SEG_W, audio.length));
    if (chunk.length < SEG_RF + SEG_HOP) break;    // curta demais para render um frame
    const { logits } = await segModel(await segProc(chunk));
    const nfw = logits.dims[1], nc = logits.dims[2], d = logits.data;

    const col = [new Float32Array(nfw), new Float32Array(nfw), new Float32Array(nfw)];
    const p = new Float64Array(nc);
    for (let j = 0; j < nfw; j++) {
      const o = j * nc;
      // Softmax nas 7 classes. O grafo do pyannote já sai em log-softmax, e nesse
      // caso a softmax é identidade (a soma dos exp dá 1), então a mesma conta serve
      // para as duas convenções e não depende de adivinhar qual delas é.
      let mx = -Infinity;
      for (let k = 0; k < nc; k++) if (d[o + k] > mx) mx = d[o + k];
      let sum = 0;
      for (let k = 0; k < nc; k++) { p[k] = Math.exp(d[o + k] - mx); sum += p[k]; }
      // id2label: 0 NO_SPEAKER, 1..3 SPEAKER_1..3, 4 {1,2}, 5 {1,3}, 6 {2,3}
      col[0][j] = (p[1] + p[4] + p[5]) / sum;
      col[1][j] = (p[2] + p[4] + p[6]) / sum;
      col[2][j] = (p[3] + p[5] + p[6]) / sum;
    }

    // custo por permutação na sobreposição, frame a frame. O onnx-asr soma a
    // diferença no eixo do tempo ANTES do módulo, o que deixa uma voz no começo
    // cancelar a outra no fim; aqui o módulo vem primeiro, que é o critério do
    // permutate() do pyannote e não admite esse cancelamento.
    let ordem = PERMS[0];
    if (w > 0) {
      const lim = Math.min(SEG_OV, nfw);
      let melhor = Infinity;
      for (const perm of PERMS) {
        let custo = 0;
        for (let j = 0; j < lim; j++) {
          const g = w * SEG_KEEP + j;
          for (let k = 0; k < 3; k++) custo += Math.abs(col[perm[k]][j] - P[k][g]);
        }
        if (custo < melhor) { melhor = custo; ordem = perm; }
      }
    }

    // Fusão. Cada frame recebe contribuição de no máximo duas janelas, então a
    // segunda escrita é a média das duas.
    for (let j = 0; j < nfw; j++) {
      const g = w * SEG_KEEP + j;
      if (g >= nF) break;
      for (let k = 0; k < 3; k++) {
        const v = col[ordem[k]][j];
        P[k][g] = escrito[g] ? (P[k][g] + v) / 2 : v;
      }
      escrito[g] = 1;
      if (g > ultimoF) ultimoF = g;
    }

    if (w % 4 === 0) { prog('diar', 'Detectando fala', off / audio.length * 35,
      `${fmt(off / SR)} / ${fmt(dur)}`); await yield_(); }
  }
  if (ultimoF < 0) return [];

  // Histerese por coluna, como o _find_segments do pyannote: entra em SEG_ON e só sai
  // em SEG_OFF, para não picar o trecho a cada oscilação em volta do limiar.
  // ativo[] conta quantos locutores estão acima do limiar no frame, e é o que marca
  // sobreposição para a etapa de embedding.
  const ativo = new Uint8Array(ultimoF + 1);
  const porCol = [];
  for (let k = 0; k < 3; k++) {
    const lista = [];
    let dentro = false, ini = 0, soma = 0, q = 0;
    for (let g = 0; g <= ultimoF; g++) {
      const pv = P[k][g];
      if (!dentro && pv > SEG_ON) { dentro = true; ini = g; soma = 0; q = 0; }
      else if (dentro && pv < SEG_OFF) {
        dentro = false;
        lista.push({ start: tFrame(ini), end: tFrame(g), local: `SPEAKER_${k + 1}`, conf: soma / (q || 1) });
      }
      if (dentro) { ativo[g]++; soma += pv; q++; }
    }
    if (dentro) lista.push({ start: tFrame(ini), end: tFrame(ultimoF), local: `SPEAKER_${k + 1}`, conf: soma / (q || 1) });
    // junta trechos colados que a oscilação partiu, dentro da MESMA coluna: aqui o
    // rótulo local já é coerente entre janelas, então não há risco de colar pessoas
    // diferentes, que era o motivo do antigo guarda por índice de janela
    const juntos = [];
    for (const s of lista) {
      const last = juntos.at(-1);
      if (last && s.start - last.end < 0.15) { last.end = Math.max(last.end, s.end); last.conf = Math.max(last.conf, s.conf); }
      else juntos.push(s);
    }
    porCol.push(juntos);
  }
  const segs = porCol.flat().sort((a, b) => a.start - b.start || a.local.localeCompare(b.local));
  if (!segs.length) return [];
  // Um embedding por janela deslizante dentro da fala, não um por trecho. É o que o
  // pyannote faz, e a densidade é o que torna a clusterização estável: medido em
  // 4 casos, com 1 embedding por trecho (0,15/s) nenhum min_cluster_size acerta,
  // e com janela de 2s (0,46/s) todos acertam.
  // Fala sobreposta NÃO entra no embedding. Agora que a marginalização recupera a
  // sobreposição, dois trechos podem cobrir o mesmo tempo, e um recorte dali
  // misturaria duas vozes num vetor só, que é justamente o que envenena a
  // clusterização. O pyannote zera esses frames (clean_frames = soma < 2) e volta a
  // usar o trecho inteiro quando sobra pouco; aqui é a mesma regra, por trecho.
  const gDe = t => Math.round((t * SR - SEG_RF / 2) / SEG_HOP);
  const limpo = (a, b) => {
    const gf = Math.min(ultimoF, gDe(b));
    for (let g = Math.max(0, gDe(a)); g <= gf; g++) if (ativo[g] > 1) return false;
    return true;
  };
  const janelas = [];
  let sobrepostas = 0;
  segs.forEach((s, si) => {
    const antes = janelas.length;
    for (let t = s.start; t + MIN_EMB <= s.end; t += EMB_STEP) {
      const w = Math.min(EMB_W, s.end - t);
      if (w < MIN_EMB) break;
      if (limpo(t, t + w)) janelas.push({ si, mid: t + w / 2, w });
    }
    if (janelas.length > antes) return;
    for (let t = s.start; t + MIN_EMB <= s.end; t += EMB_STEP) {   // nada limpo: usa mesmo assim
      const w = Math.min(EMB_W, s.end - t);
      if (w < MIN_EMB) break;
      janelas.push({ si, mid: t + w / 2, w });
      sobrepostas++;
    }
  });
  if (janelas.length < 2) return segs.map(s => ({ ...s, label: 'SPEAKER_1' }));

  const embs = [];
  for (let i = 0; i < janelas.length; i++) {
    const j = janelas[i];
    const a = Math.max(0, Math.round((j.mid - j.w / 2) * SR)), z = Math.min(audio.length, Math.round((j.mid + j.w / 2) * SR));
    const out = await embModel(await embProc(audio.subarray(a, z)));
    const t = out.embeddings ?? out.logits ?? Object.values(out)[0];
    const v = Float32Array.from(t.data);
    let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1;
    for (let k = 0; k < v.length; k++) v[k] /= n;
    embs.push(v);
    if (i % 8 === 0) { prog('diar', 'Identificando vozes', 35 + i / janelas.length * 60,
      `${i} / ${janelas.length} janelas`); await yield_(); }
  }

  prog('diar', 'Agrupando locutores', 97);
  await yield_();
  const lab = agrupar(embs, nspk);

  // cada trecho fica com o locutor que domina as suas janelas, por tempo
  const votos = segs.map(() => ({}));
  janelas.forEach((j, i) => { votos[j.si][lab[i]] = (votos[j.si][lab[i]] ?? 0) + j.w; });
  segs.forEach((s, si) => {
    const v = votos[si], ks = Object.keys(v);
    if (ks.length) s.label = `SPEAKER_${+ks.reduce((a, b) => v[a] >= v[b] ? a : b) + 1}`;
  });

  // trechos curtos demais para render uma janela herdam o vizinho mais próximo
  const comLabel = segs.filter(s => s.label);
  for (const s of segs) {
    if (s.label) continue;
    let melhor = null, d = Infinity;
    for (const a of comLabel) {
      const dd = s.start > a.end ? s.start - a.end : a.start > s.end ? a.start - s.end : 0;
      if (dd < d) { d = dd; melhor = a; }
    }
    s.label = melhor?.label ?? 'SPEAKER_1';
  }
  const nomes = new Set(segs.map(s => s.label));
  let fOv = 0; for (let g = 0; g <= ultimoF; g++) if (ativo[g] > 1) fOv++;
  log(`${segs.length} trechos de fala, ${janelas.length} janelas de voz, ${nomes.size} locutor(es).` +
    (fOv ? ` Fala sobreposta em ${(fOv * SEG_HOP / SR).toFixed(1)}s (${(fOv / (ultimoF + 1) * 100).toFixed(1)}% do detectado), ` +
           'que antes da marginalização do powerset era descartada.' : '') +
    (sobrepostas ? ` ${sobrepostas} janela(s) de voz saíram de trecho sem áudio limpo e podem misturar vozes.` : ''));
  prog('diar', 'Diarização concluída', 100);
  return segs;
}

// Clusterização com a MECÂNICA do pyannote/speaker-diarization-3.1 — corta o
// dendrograma, mantém só os grupos com pelo menos min_cluster_size membros e
// reatribui os pequenos ao centróide grande mais próximo — mas com ligação e limiar
// medidos aqui, porque os do config.yaml deles não transferem: o pyannote extrai um
// embedding por locutor com máscara de ativação, e aqui é recorte cru de áudio.
//
// Medido em 4 casos com verdade conhecida (clipe de 90s com 2 vozes, dois trechos de
// 10 min com 2 vozes cada, e os dois concatenados, que têm 3 vozes por compartilharem
// um participante):
//   centroid 0.7045 (config oficial)  3/4  — funde as duas vozes no clipe curto
//   average  1.05 a 1.25              4/4  — platô largo, daí o 1.15 do meio
//   complete qualquer limiar          <=2/4
// Distância euclidiana sobre embeddings unit-normalizados; 1.15 equivale a 0.66 de
// distância cosseno. min_cluster_size e a heurística para poucos embeddings vêm do
// pyannote sem alteração.
const CLUST = { threshold: 1.15, minSize: 12 };

function agrupar(vs, forcedK) {
  const n = vs.length, dim = vs[0].length;
  if (n <= 1) return new Array(n).fill(0);
  const minSize = Math.min(CLUST.minSize, Math.max(1, Math.round(0.1 * n)));
  const dEuc = (a, b) => { let s = 0; for (let t = 0; t < dim; t++) { const d = a[t] - b[t]; s += d * d; } return Math.sqrt(s); };

  // Uma passagem de average linkage (UPGMA) até o fim, guardando a ordem das fusões,
  // a distância de cada uma e quantos grupos GRANDES restaram. Depois escolhe onde
  // cortar: no limiar (automático) ou onde há exatamente K grupos grandes (informado).
  // Contar grupos grandes, e não grupos vivos, é o que impede um punhado de outliers
  // de ocupar o lugar de um locutor quando o número é informado.
  const D = Array.from({ length: n }, () => new Float64Array(n).fill(Infinity));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) D[i][j] = D[j][i] = dEuc(vs[i], vs[j]);
  const cont = new Array(n).fill(1), vivo = new Array(n).fill(true);
  const fusoes = [];
  let qGrandes = minSize <= 1 ? n : 0;
  for (let passo = 0; passo < n - 1; passo++) {
    let melhor = Infinity, bi = -1, bj = -1;
    for (let i = 0; i < n; i++) { if (!vivo[i]) continue;
      for (let j = i + 1; j < n; j++) { if (!vivo[j]) continue;
        if (D[i][j] < melhor) { melhor = D[i][j]; bi = i; bj = j; } } }
    if (bi < 0) break;
    const ni = cont[bi], nj = cont[bj];
    for (let k = 0; k < n; k++) { if (!vivo[k] || k === bi || k === bj) continue;
      D[bi][k] = D[k][bi] = (ni * D[bi][k] + nj * D[bj][k]) / (ni + nj); }
    cont[bi] = ni + nj; vivo[bj] = false;
    if (ni >= minSize) qGrandes--;                 // atualiza a contagem só com o que mudou
    if (nj >= minSize) qGrandes--;
    if (cont[bi] >= minSize) qGrandes++;
    fusoes.push({ bi, bj, d: melhor, grandes: qGrandes });
  }

  let corte = -1;                                  // índice da última fusão aplicada
  if (forcedK) {
    for (let t = 0; t < fusoes.length; t++) if (fusoes[t].grandes === forcedK) corte = t;
    if (corte < 0) {                               // nenhum corte dá exatamente K grupos grandes
      let melhorDif = Infinity;
      fusoes.forEach((f, t) => { const dif = Math.abs(f.grandes - forcedK);
        if (f.grandes >= 1 && dif <= melhorDif) { melhorDif = dif; corte = t; } });
      const obtido = corte >= 0 ? fusoes[corte].grandes : 1;
      if (obtido !== forcedK) log(`Diarização: foram pedidos ${forcedK} falantes mas as vozes se agrupam em ${obtido}. ` +
        'Se o número estiver certo, o áudio pode ter vozes muito parecidas ou fala de menos de alguém.', 'warn');
    }
  } else {
    for (let t = 0; t < fusoes.length; t++) { if (fusoes[t].d > CLUST.threshold) break; corte = t; }
  }

  const pai = new Array(n).fill(-1);               // reconstrói o estado até o corte
  for (let t = 0; t <= corte; t++) pai[fusoes[t].bj] = fusoes[t].bi;
  const raiz = x => { while (pai[x] >= 0) x = pai[x]; return x; };
  const bruto = vs.map((_, i) => raiz(i));
  const tam = {}; for (const r of bruto) tam[r] = (tam[r] ?? 0) + 1;
  const gr = Object.keys(tam).map(Number).filter(r => tam[r] >= minSize);
  if (!gr.length) { log('Diarização: nenhum grupo de voz atingiu o tamanho mínimo, tudo virou um locutor só.', 'warn'); return bruto.map(() => 0); }

  const cenDe = r => { const c = new Float64Array(dim); let q = 0;
    bruto.forEach((b, i) => { if (b === r) { for (let t = 0; t < dim; t++) c[t] += vs[i][t]; q++; } });
    for (let t = 0; t < dim; t++) c[t] /= q || 1; return c; };
  const cg = gr.map(cenDe);
  const idx = new Map(gr.map((r, k) => [r, k]));
  return bruto.map((r, i) => {                     // pequenos vão para o centróide grande mais próximo
    if (idx.has(r)) return idx.get(r);
    let melhor = Infinity, bk = 0;
    cg.forEach((c, k) => { const d = dEuc(vs[i], c); if (d < melhor) { melhor = d; bk = k; } });
    return bk;
  });
}

// ---- ASR local ---------------------------------------------------------------
// O pipeline aplica o stride dos dois lados: avanço real da janela = 30 − 2×5 = 20s.
const CHUNK_S = 30, STRIDE_S = 5, STEP_S = CHUNK_S - 2 * STRIDE_S;

async function localTranscribe(c) {
  if (c.tagarela) {
    prog('asr', 'Transcrevendo com TAGARELA', null);
    const result = await asr.transcribe(audio);
    return { text: result.text, words: result.words.map(w => ({
      text: ' ' + w.text, timestamp: [w.start_time, w.end_time],
    })) };
  }
  const duration = audio.length / SR, ts = performance.now();
  // on_finalize é o piso confiável por janela. Com return_timestamps:'word' o modelo
  // não emite tokens de timestamp, então on_chunk_start nunca dispara; o contador de
  // tokens dá movimento dentro da janela, limitado ao teto dela.
  let chunks = 0, floorT = 0, curT = 0, tokens = 0, text = '';
  const bump = t => {
    curT = Math.max(curT, Math.min(t, duration));
    const el = (performance.now() - ts) / 1000;
    const eta = curT > 3 && el > 3 ? ` · faltam ~${fmtDur((duration - curT) * el / curT)}` : '';
    prog('asr', 'Transcrevendo', curT / duration * 100, `${fmt(curT)} / ${fmt(duration)} · ${(tokens / el).toFixed(1)} tok/s${eta}`);
  };
  const { WhisperTextStreamer } = await lib();
  const streamer = new WhisperTextStreamer(asr.tokenizer, {
    time_precision: (asr.processor.feature_extractor.config.chunk_length ?? 30) /
                    (asr.model.config.max_source_positions ?? 1500),
    token_callback_function: () => { tokens++; bump(Math.min(curT + 0.2, floorT + CHUNK_S * 0.95)); },
    // A prévia mostra só a janela corrente. O streamer emite os tokens de TODAS as
    // janelas, inclusive os 5s de sobreposição de cada lado que a fusão descarta
    // depois; acumular isso fazia a prévia repetir as bordas (medido: 963 palavras
    // na prévia contra 625 no texto final). O resultado real vem de out.text.
    callback_function: s => { text += s; live(text.slice(-400)); },
    on_finalize: () => { chunks++; floorT = STEP_S * chunks; bump(floorT); text = ''; },
  });
  const out = await asr(audio, {
    return_timestamps: 'word', chunk_length_s: CHUNK_S, stride_length_s: STRIDE_S, streamer,
    ...(c.lang ? { language: c.lang, task: 'transcribe' } : {}),
  });
  return { words: out.chunks ?? [], text: out.text };
}

// ---- APIs de transcrição ----------------------------------------------------
class ApiError extends Error {
  constructor(status, body) { super(`HTTP ${status}: ${String(body).slice(0, 400)}`); this.status = status; }
}
function pcmToWav(f32) {
  const n = f32.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) { const s = Math.max(-1, Math.min(1, f32[i])); v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
  return new Blob([buf], { type: 'audio/wav' });
}

async function enviarAudio(url, key, body, tipo, prefixo, signal) {
  const resposta = await fetch(url, {
    method: 'POST', signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    headers: { Authorization: prefixo + ' ' + key, 'Content-Type': tipo }, body
  });
  if (!resposta.ok) throw new ApiError(resposta.status,
    resposta.status === 402 ? 'Saldo insuficiente.' : 'O provedor recusou a transcrição.');
  const json = await resposta.json();
  if (json.error) throw new Error('O provedor não conseguiu transcrever o áudio.');
  return json;
}

async function greenPT(c) {
  const url = new URL('https://api.greenpt.ai/v1/listen');
  url.search = new URLSearchParams({ model: c.model, language: c.lang || 'multi', punctuate: 'true' });
  if (c.diar) url.searchParams.set('diarize_model', 'v2');
  prog('asr', 'Transcrevendo com GreenPT', 5);
  // Só as amostras de áudio, sem nome, vídeo ou metadados do arquivo original.
  const j = await enviarAudio(url, c.key, pcmToWav(audio), 'audio/wav', 'Token');
  const alt = j.results?.channels?.[0]?.alternatives?.[0];
  if (typeof alt?.transcript !== 'string') throw new Error('Resposta inesperada do GreenPT.');
  // Alguns resultados trazem pontuação apenas na transcrição completa.
  const tokens = alt.transcript.trim().split(/\s+/);
  const alinhado = tokens.length === alt.words?.length;
  const words = (alt.words ?? []).map((w, i) => ({
    text: ' ' + (w.punctuated_word || (alinhado && tokens[i]) || w.word || '').trim(),
    timestamp: [w.start, w.end],
    speaker: c.diar && Number.isInteger(w.speaker) ? 'SPEAKER_' + (w.speaker + 1) : null
  }));
  const turns = words.length ? buildTurns(words, null) : [];
  if (!turns.length && alt.transcript.trim())
    turns.push({ start: 0, end: audio.length / SR, speaker: null, text: alt.transcript });
  return { turns, text: alt.transcript };
}

// Trechos curtos evitam o limite de tempo do provedor. Prefira pausas perto do corte.
function fimTrecho(inicio) {
  const teto = inicio + 180 * SR;
  if (teto >= audio.length) return audio.length;
  let menor = Infinity, fim = teto;
  for (let i = teto - 5 * SR; i < teto; i += 1600) {
    let energia = 0;
    for (let k = i; k < i + 1600; k++) energia += audio[k] ** 2;
    if (energia < menor) { menor = energia; fim = i + 800; }
  }
  return fim;
}

async function openRouter(c, signal) {
  const turns = [], textos = [];
  for (let i = 0; i < audio.length;) {
    signal.throwIfAborted();
    const fim = fimTrecho(i), offset = i / SR;
    prog('asr', 'OpenRouter · trecho ' + (textos.length + 1), 100 * i / audio.length);
    const wav = pcmToWav(audio.subarray(i, fim));
    const bytes = new Uint8Array(await wav.arrayBuffer());
    let bin = '';
    for (let k = 0; k < bytes.length; k += 16384)
      bin += String.fromCharCode(...bytes.subarray(k, k + 16384));
    const body = JSON.stringify({
      model: c.model, input_audio: { data: btoa(bin), format: 'wav' },
      ...(c.lang ? { language: c.lang } : {}),
      response_format: 'verbose_json', timestamp_granularities: ['word']
    });
    const j = await enviarAudio('https://openrouter.ai/api/v1/audio/transcriptions',
      c.key, body, 'application/json', 'Bearer', signal);
    if (typeof j.text !== 'string') throw new Error('Resposta inesperada do OpenRouter.');
    textos.push(j.text.trim());
    const trechos = j.words?.length ? j.words : j.segments;
    if (trechos?.length) {
      for (const t of trechos) turns.push({
        text: ' ' + (t.word ?? t.text ?? '').trim(),
        timestamp: [offset + (t.start ?? 0), offset + (t.end ?? t.start ?? 0)]
      });
    } else if (j.text.trim()) {
      log('Trecho sem marcação por palavra. Tempos e falantes aproximados.', 'warn');
      turns.push({ text: ' ' + j.text.trim(), timestamp: [offset, fim / SR] });
    }
    i = fim;
  }
  return { text: textos.join(' ').trim(), words: turns };
}

// ---- loop de repetição do Whisper --------------------------------------------
// Mede a maior repetição CONSECUTIVA de um n-grama. Frequência global não serve:
// num trecho real de 10 min, "que a gente tem" aparece 3 vezes espalhadas (fala
// normal) enquanto o loop de verdade deu "os eua" 108 vezes seguidas.
const norm = s => String(s ?? '').toLowerCase().replace(/[.,!?;:…]/g, '').trim();
function loopScore(t) {
  const w = norm(t).split(/\s+/).filter(Boolean);
  if (w.length < 40) return null;
  let r = 0, expr = '';
  for (let n = 1; n <= 6; n++)
    for (let i = 0; i + n <= w.length; i++) {
      const g = w.slice(i, i + n).join(' ');
      let k = 1;
      while (w.slice(i + k * n, i + (k + 1) * n).join(' ') === g) k++;
      if (k > r) { r = k; expr = g; }
    }
  return { r, expr };
}
const LOOP_MIN = 8;                                // 8 repetições seguidas não é fala

// Remove a repetição degenerada das palavras antes de montar os turnos, guardando
// duas ocorrências. Acontece sobretudo na última janela, que vai quase toda
// preenchida com silêncio e faz o Whisper alucinar.
function dropLoops(words) {
  const out = [], MAX = 2;
  for (let i = 0; i < words.length; ) {
    let achou = false;
    // n crescente: a unidade mais curta primeiro, senão "é é é é…" casaria como
    // n-grama de 6 e sobrariam 12 cópias em vez de 2.
    for (let n = 1; n <= 6 && !achou; n++) {
      if (i + n * 2 > words.length) continue;
      const g = words.slice(i, i + n).map(w => norm(w.text)).join(' ');
      if (!g) continue;
      let k = 1;
      while (words.slice(i + k * n, i + (k + 1) * n).map(w => norm(w.text)).join(' ') === g) k++;
      if (k >= 4) { out.push(...words.slice(i, i + n * MAX)); i += n * k; achou = true; }
    }
    if (!achou) out.push(words[i++]);
  }
  return out;
}

// ---- palavras + locutores → turnos -------------------------------------------
// Palavra sem timestamp NÃO pode ser descartada. O whisper-medium devolve timestamp
// degenerado em algumas janelas, e o descarte silencioso apagou 22% do áudio de uma
// reunião de 38 min: 322s em 15 lacunas, com frases cortadas no meio da palavra.
// Aqui os buracos são preenchidos por interpolação entre os vizinhos conhecidos.
function preencherTempos(words) {
  const ws = words.map(w => ({ text: w.text, speaker: w.speaker, s: w.timestamp?.[0] ?? null, e: w.timestamp?.[1] ?? null }));
  let semTempo = 0;
  for (let i = 0; i < ws.length; i++) {
    if (ws[i].s != null) continue;
    let j = i; while (j < ws.length && ws[j].s == null) j++;         // corrida de buracos [i, j)
    const antes = i > 0 ? (ws[i - 1].e ?? ws[i - 1].s) : null;
    const depois = j < ws.length ? ws[j].s : null;
    const ini = antes ?? depois ?? 0;
    const fim = depois ?? (antes != null ? antes + (j - i) * 0.3 : 0);
    const passo = (fim - ini) / (j - i || 1);
    for (let k = i; k < j; k++) { ws[k].s = ini + passo * (k - i); ws[k].e = ws[k].s + passo; semTempo++; }
    i = j - 1;
  }
  // Timestamp presente mas FORA DE ORDEM faz tanto estrago quanto timestamp ausente,
  // e escapava daqui porque a checagem acima só olha null. Medido no whisper-base:
  // uma palavra em 50,0s seguida de outra em 40,0s fez os turnos saírem com a linha
  // do tempo andando para trás, o que corrompe toda exportação. A ordem é forçada
  // aqui, sem descartar palavra nenhuma.
  let foraDeOrdem = 0;
  for (let k = 1; k < ws.length; k++) {
    if (ws[k].s < ws[k - 1].s) { ws[k].s = ws[k - 1].s; foraDeOrdem++; }
    if (ws[k].e != null && ws[k].e < ws[k].s) ws[k].e = ws[k].s;
  }
  return { ws, semTempo, foraDeOrdem };
}

function buildTurns(words, segments) {
  const { ws, semTempo, foraDeOrdem } = preencherTempos(words);
  if (semTempo) log(`${semTempo} palavras vieram sem marcação de tempo do modelo e foram posicionadas por ` +
    'interpolação. Se forem muitas, os tempos dessas partes são aproximados.', 'warn');
  if (foraDeOrdem) log(`${foraDeOrdem} palavras vieram com o tempo fora de ordem e foram realinhadas. ` +
    'É sinal de que o modelo se perdeu nessas janelas: confira o texto dessa região com atenção.', 'warn');
  const turns = [];
  for (const w of ws) {
    const s = w.s, e = w.e;
    const mid = e == null ? s : (s + e) / 2;
    let spk = w.speaker ?? null;
    if (segments?.length) {
      // Com a sobreposição recuperada, mais de um trecho pode conter a mesma palavra.
      // O find() antigo pegava o primeiro na ordem do array, que é arbitrário; agora
      // vence o locutor com maior probabilidade média no trecho.
      const dentro = segments.filter(g => mid >= g.start && mid <= g.end);
      const seg = dentro.length
        ? dentro.reduce((a, b) => (b.conf ?? 0) > (a.conf ?? 0) ? b : a)
        : segments.reduce((a, b) => Math.abs((b.start + b.end) / 2 - mid) < Math.abs((a.start + a.end) / 2 - mid) ? b : a);
      spk = seg.label;
    }
    const last = turns.at(-1);
    const gap = last ? s - last.end : 0, len = last ? s - last.start : 0;
    if (last && last.speaker === spk && gap < 1.2 && len < 45 && !(len > 25 && gap > 0.4)) {
      last.text += w.text; last.end = Math.max(last.end, e ?? s);
    } else turns.push({ speaker: spk, start: s, end: e ?? s, text: w.text.trimStart() });
  }
  return turns;
}

function friendly(e) {
  if (e instanceof ApiError) {
    if (e.status === 401 || e.status === 403) return `Chave recusada (${e.status}). Confira o token. ${e.message}`;
    if (e.status === 404) return 'Modelo ou serviço de transcrição indisponível (404).';
    if (e.status === 413) return `Arquivo grande demais para o provedor (413). ${e.message}`;
    if (e.status === 429) return `Limite de requisições ou quota esgotada (429). ${e.message}`;
    return e.message;
  }
  if (e.name === 'TypeError' && /fetch|network/i.test(e.message ?? ''))
    return 'Falha de rede ou bloqueio de CORS. Verifique a conexão e a disponibilidade do serviço.';
  // Perda de dispositivo WebGPU chega como texto interno do Dawn ("A valid external
  // Instance reference no longer exists"), que não diz nada a ninguém. É a mesma
  // armadilha do ErrorEvent vazio: falha real com mensagem sem significado.
  if (/GPUBuffer|GPUDevice|GPUAdapter|external Instance|device (was )?lost|WebGPU/i.test(e.message ?? ''))
    return 'A GPU perdeu o contexto no meio da execução. Costuma ser falta de memória de vídeo ou outra aba ' +
           'usando WebGPU ao mesmo tempo: feche as outras abas, escolha um modelo menor, ou troque o ' +
           `dispositivo para WASM no passo de configurações. (${e.message})`;
  if (/out of memory|allocation|Aborted/i.test(e.message ?? ''))
    return `Memória insuficiente no navegador. Tente um modelo menor ou um áudio mais curto. (${e.message})`;
  return e.stack || e.message;
}

// ---- execução ----------------------------------------------------------------
async function run(c) {
  const envio = new AbortController();
  const t0 = performance.now(), duration = audio.length / SR;
  let tDiar = 0, tAsr = 0;
  try {
    // O GreenPT devolve os falantes. Nos outros modos, o pyannote roda aqui.
    const pDiar = (c.diar && c.engine !== 'greenpt')
      ? (async () => { await loadDiarizer(); const t = performance.now();
          const s = await diarize(c.nspk); tDiar = (performance.now() - t) / 1000; return s; })()
      : Promise.resolve(null);
    const pAsr = (async () => {
      if (c.engine === 'local') await loadASR(c);
      const t = performance.now();
      const r = c.engine === 'local' ? await localTranscribe(c) : c.engine === 'greenpt' ? await greenPT(c) : await openRouter(c, envio.signal);
      tAsr = (performance.now() - t) / 1000;
      return r;
    })();
    const [diarResult, asrResult] = await Promise.allSettled([
      pDiar.catch(error => { envio.abort(); throw error; }), pAsr,
    ]);
    if (diarResult.status === 'rejected') throw diarResult.reason;
    if (asrResult.status === 'rejected') throw asrResult.reason;
    const segments = diarResult.value, res = asrResult.value;

    let turns, texto = res.text;
    if (c.engine === 'greenpt') {
      turns = res.turns;
      if (!turns.length) log('Nenhuma fala identificada.', 'warn');
      else if (c.diar && turns.every(t => t.speaker == null))
        log('O GreenPT não identificou falantes neste áudio.', 'warn');
    } else if (res.words?.length) {
      const limpo = c.engine === 'local' && !c.tagarela ? dropLoops(res.words) : res.words;
      if (limpo.length < res.words.length)
        log(`${res.words.length - limpo.length} palavras removidas por repetição degenerada do modelo.`, 'warn');
      turns = buildTurns(limpo, segments);
      texto = limpo.map(w => w.text).join('').trim() || texto;
    } else {
      turns = [{ speaker: null, start: 0, end: duration, text: (res.text ?? '').trim() }];
      if (c.diar) log('Não há marcações de tempo para separar as falas.', 'warn');
    }

    // Cobertura em PALAVRAS, não em tempo. Somar a duração dos turnos subestimava a
    // perda em cerca de 3×, porque preencherTempos estica os turnos por cima dos
    // buracos e o tempo "coberto" continua parecendo cheio: medido no mesmo áudio de
    // 2 min, o tempo dizia 87% quando 20% das palavras tinham sumido, e 83% quando
    // eram 35%. Comparar out.text com out.chunks ainda responde ONDE elas somem, que
    // era a dúvida em aberto: se este número cai, elas não chegaram nos chunks e
    // nenhuma interpolação as traz de volta.
    // Duas checagens, porque há duas formas independentes de perder conteúdo.
    // (1) PALAVRAS: o modelo transcreveu texto que não chegou aos turnos. Comparar
    // out.text com out.chunks é o que responde ONDE elas somem: se este número cai,
    // não vieram nos chunks e nenhuma interpolação as traz de volta.
    // (2) TEMPO: trechos sem turno nenhum, que pega o caso em que o modelo não
    // produziu nada ali e a checagem de palavras não enxerga.
    const contarP = s => (String(s ?? '').match(/\S+/g) ?? []).length;
    const nTexto = contarP(res.text), nChunks = res.words?.length ?? 0;
    const cobPalavras = nTexto > 0 && nChunks > 0 ? Math.min(1, nChunks / nTexto) : 1;
    if (cobPalavras < 0.95)
      log(`O modelo transcreveu ${nTexto} palavras, mas só ${nChunks} vieram com marcação de tempo: ` +
          `${nTexto - nChunks} não entraram nos turnos. Isso é texto perdido, não silêncio.`, 'warn');

    const coberto = turns.reduce((a, t) => a + Math.max(0, t.end - t.start), 0);
    const cobTempo = duration > 0 ? Math.min(1, coberto / duration) : 1;
    const cobertura = Math.min(cobPalavras, cobTempo);
    if (cobTempo < 0.9)
      log(`Cobertura de tempo de ${(cobTempo * 100).toFixed(0)}%: ${fmtDur(duration - coberto)} do áudio ficaram ` +
          'sem turno nenhum. Pode ser silêncio, mas esta medida subestima a perda real em cerca de 3×, porque os ' +
          'turnos se esticam por cima dos buracos. Trate como piso e compare com outro modelo antes de confiar.', 'warn');

    const l = loopScore(texto);
    if (l && l.r >= LOOP_MIN)
      log(`Atenção: a transcrição repetiu "${l.expr}" ${l.r} vezes seguidas, o que indica loop do modelo.` +
           (c.tagarela ? ' Compare este trecho com Whisper Small.' : c.engine === 'local'
            ? ' Em configurações avançadas, troque a precisão do decoder para fp32, ou use um modelo maior.'
            : ' Tente outro modelo no provedor.'), 'warn');

    post({ t: 'ok', turns, texto, duration, secs: (performance.now() - t0) / 1000, tDiar, tAsr, cobertura });
  } catch (e) {
    envio.abort();
    const dica = c.tagarela ? (c.device === 'webgpu' ? ' Tente executar o TAGARELA em WASM (CPU).' :
      ' Verifique se os arquivos do modelo podem ser baixados. Você também pode tentar com Whisper Small.') : '';
    post({ t: 'erro', m: friendly(e) + dica });
  }
}

CANAL.receber(d => {
  if (d.t === 'audio') { audio = d.pcm; sourceBlob = d.blob; audioName = d.name; return; }
  if (d.t === 'run') run(d.cfg);
});
post({ t: 'pronto', memoria: memoria() });
})();
