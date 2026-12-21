(() => {
'use strict';

// ============================================================================
// INTERFACE — só UI e cola com o worker. Nada de inferência aqui.
// ============================================================================
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<"]/g, c => ({ '&':'&amp;', '<':'&lt;', '"':'&quot;' }[c]));
const log = (m, cls='') => {                       // append de nó: #log é live region
  const el = $('log');
  el.append(Object.assign(document.createElement('span'), { className: cls, textContent: m + '\n' }));
  el.scrollTop = 1e9;
};
const SR = 16000;
const fmt = t => { const ds = Math.round(t * 10);
  return `${String(Math.floor(ds / 600)).padStart(2, '0')}:${((ds % 600) / 10).toFixed(1).padStart(4, '0')}`; };
const tStamp = (t, sep) => { t = Math.max(0, t); const p = (n, l=2) => String(n).padStart(l, '0');
  return `${p(Math.floor(t/3600))}:${p(Math.floor(t/60)%60)}:${p(Math.floor(t)%60)}${sep}${p(Math.floor(t*1000)%1000,3)}`; };
const MB = n => (n / 1048576).toFixed(0) + 'MB';
const fmtDur = s => s >= 5400 ? `${(s / 3600).toFixed(1)}h` : s >= 90 ? `${Math.round(s / 60)}min` : `${Math.ceil(s)}s`;
const SPK_COLORS = [0,1,2,3,4,5].map(i => `var(--spk${i})`);

function dl(name, data, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// Dois canais de progresso, porque transcrição e diarização rodam ao mesmo tempo e
// disputariam uma barra só.
function progress(canal, label, pct, detalhe = '') {
  const linha = $('linha-' + canal), fase = $('phase-' + canal), bar = $('prog-' + canal);
  if (!fase) return;
  linha.hidden = false;
  fase.innerHTML = `<b>${esc(label)}</b>${detalhe ? ' — ' + esc(detalhe) : ''}`;
  if (pct == null) { bar.classList.add('indet'); $('pct-' + canal).textContent = ''; return; }
  bar.classList.remove('indet');
  const p = Math.max(0, Math.min(100, pct));
  bar.style.width = p + '%'; $('pct-' + canal).textContent = p.toFixed(0) + '%';
}
function limparProgresso() {
  for (const c of ['asr', 'diar']) {
    $('linha-' + c).hidden = c === 'diar';
    $('phase-' + c).textContent = ''; $('pct-' + c).textContent = '';
    const b = $('prog-' + c); b.classList.remove('indet'); b.style.width = '0';
  }
}

// ---- configuração persistida ------------------------------------------------
const REMOTOS = {
  greenpt: { nome: 'GreenPT', modelo: 'green-s-pro', conta: 'https://account.greenpt.ai/',
    aviso: 'O áudio será enviado ao GreenPT na União Europeia. Dados sensíveis exigem acordo prévio por escrito.' },
  openrouter: { nome: 'OpenRouter', modelo: 'openai/whisper-large-v3-turbo', conta: 'https://openrouter.ai/settings/keys',
    aviso: 'O áudio será enviado em trechos ao OpenRouter e ao provedor selecionado pelo serviço. Use apenas material público sem dados pessoais.' }
};
const LS = 'webgpu-transcribe.settings.v2';

const TAGARELA = 'alefiury/parakeet-tdt-0.6b-v3-ptBR-TAGARELA-onnx';
const WHISPER_SMALL = 'onnx-community/whisper-small_timestamped';
const DEFAULTS = {
  engine: 'local', model: WHISPER_SMALL, device: 'webgpu',
  lang: 'pt', diar: true, nspk: 0, dec: 'auto',
};
let saved = {};
try { saved = JSON.parse(localStorage.getItem(LS) ?? '{}') || {}; } catch {}
// Migração por lista de campos permitidos. Nunca persista credenciais nem o destino remoto.
const S = { ...DEFAULTS };
for (const k of ['model', 'device', 'lang', 'diar', 'nspk', 'dec'])
  if (Object.hasOwn(saved, k)) S[k] = saved[k];
const primeiraVisita = !Object.keys(saved).length;
saved = null;
const save = () => { try { localStorage.setItem(LS, JSON.stringify({ ...S, engine: 'local' })); } catch {} };
save();

// Tamanho real do download por modelo e backend, conferido na API do HuggingFace
// para a combinação de precisão usada no worker. O encoder fp32 mora em arquivo de
// dados externo nos modelos grandes, e esse arquivo não reporta progresso, então a
// barra fica em 100% enquanto ele ainda desce. O turbo em WebGPU agora é fp16 nas
// duas pontas: encoder de 1,27 GB e decoder de 344 MB; o wasm dele segue fp32.
const TAMANHOS = {
  [TAGARELA]: { webgpu: 673, wasm: 673 },
  'onnx-community/whisper-tiny_timestamped':           { webgpu: 114,  wasm: 61 },
  'onnx-community/whisper-base_timestamped':           { webgpu: 197,  wasm: 130 },
  'onnx-community/whisper-small_timestamped':          { webgpu: 559,  wasm: 486 },
  'onnx-community/whisper-medium_timestamped':         { webgpu: 1620, wasm: 2916 },
  'onnx-community/whisper-large-v3-turbo_timestamped': { webgpu: 1614, wasm: 2850 },
};
const tamMB = (m, d) => TAMANHOS[m]?.[d] ?? null;

// vazões aprendidas (s de áudio por s de parede), por configuração
const LSR = 'webgpu-transcribe.rates';
let RATES = {};
try { RATES = JSON.parse(localStorage.getItem(LSR) ?? '{}') || {}; } catch {}
// Chutes iniciais até haver histórico, calibrados numa RTX 3060 em WebGPU. A
// primeira versão destes números veio de medição em Node e ficou 3 a 4 vezes
// otimista demais, porque no navegador o WASM da diarização e o WebGPU da
// transcrição disputam a máquina.
const RATE_PADRAO = {
  diar: 4,
  'asr|onnx-community/whisper-tiny_timestamped|webgpu': 5,
  'asr|onnx-community/whisper-base_timestamped|webgpu': 2.2,
  'asr|onnx-community/whisper-small_timestamped|webgpu': 2.1,
  'asr|onnx-community/whisper-medium_timestamped|webgpu': 1.2,
  'asr|onnx-community/whisper-large-v3-turbo_timestamped|webgpu': 1.0,
  wasm: 0.25,
};
function learnRate(key, audioS, wallS) {
  if (wallS < 1 || audioS < 5) return;
  RATES[key] = RATES[key] ? (RATES[key] + audioS / wallS) / 2 : audioS / wallS;
  localStorage.setItem(LSR, JSON.stringify(RATES));
}
const rateKey = (stage, c) => stage === 'diar' ? 'diar'
  : c.engine === 'local' ? `asr|${c.model}|${c.device}` : c.engine;
function rateOf(stage, c) {
  const k = rateKey(stage, c);
  if (RATES[k]) return { r: RATES[k], aprendida: true };
  if (stage === 'diar') return { r: RATE_PADRAO.diar, aprendida: false };
  if (c.engine !== 'local' || c.tagarela) return { r: null, aprendida: false };
  const base = RATE_PADRAO[`asr|${c.model}|webgpu`] ?? 6;
  return { r: c.device === 'webgpu' ? base : base * RATE_PADRAO.wasm, aprendida: false };
}

function cfg() {                                   // tudo que o worker precisa, num objeto só
  const tagarela = S.engine === 'local' && S.model === TAGARELA;
  const c = {
    engine: S.engine, model: REMOTOS[S.engine]?.modelo ?? S.model, device: S.device,
    tagarela, dec: tagarela ? 'int8' : S.dec, lang: tagarela ? 'pt' : S.lang,
    diar: S.diar, nspk: S.engine === 'greenpt' ? 0 : +S.nspk || 0,
    tamMB: tamMB(S.model, S.device),
  };
  c.taxa = rateOf('asr', c).r;
  return c;
}

// ---- navegação do wizard ----------------------------------------------------
const TITULOS = ['Modo', 'Configurações', 'Arquivos', 'Estimativa', 'Confirmação'];
let passo = 1, avisouTurbo = false;
function renderSteps() {
  $('steps').innerHTML = TITULOS.map((t, i) => {
    const n = i + 1, cls = n === passo ? 'on' : n < passo ? 'done' : '';
    return `<div class="step ${cls}" style="cursor:${n < passo ? 'pointer' : 'default'}" data-jump="${n}" >
      <span class="num">${n < passo ? '✓' : n}</span>${esc(t)}</div>`;
  }).join('');
}
function irPara(n) {
  if (running || (n > passo && !podeAvancar(passo))) return;
  passo = n;
  document.querySelectorAll('section[data-step]').forEach(s => { s.hidden = +s.dataset.step !== passo; });
  renderSteps();
  if (passo === 2) syncCfg();
  if (passo === 4) renderEst();
  if (passo === 5) renderResumo();
  scrollTo({ top: 0, behavior: 'smooth' });
}
function podeAvancar(de) {
  if (de === 2) {
    const c = cfg();
    // Configuração nova sem teste local, e na CPU segue travando: avisa uma vez e deixa passar.
    if (c.engine === 'local' && /large-v3-turbo/.test(c.model) && !avisouTurbo) {
      avisouTurbo = true;
      if (c.device === 'wasm') {
        return aviso('Aviso: na CPU o large-v3-turbo usa o encoder fp32 de 2,4 GB e trava na criação da ' +
          'sessão, medido aqui: baixa tudo e congela com o runtime de 32 bits no teto de 4 GB.\n\n' +
          'Em WebGPU ele agora carrega em fp16 (1,6 GB). Troque o backend, ou clique em Próximo de novo ' +
          'para tentar na CPU mesmo assim.', $('model'));
      }
      return aviso('Aviso: o large-v3-turbo em WebGPU passou a usar encoder e decoder fp16 (1,6 GB de ' +
        'download). A combinação foi demonstrada funcionando no projeto da biblioteca, mas ainda não foi ' +
        'validada nesta máquina, e exige placa com suporte a fp16.\n\n' +
        'Se o texto sair vazio ou degradado, volte para o small. Para continuar ' +
        'com o turbo, clique em Próximo de novo.', $('model'));
    }
    if (c.engine !== 'local' && !$('apiKey').value.trim())
      return aviso('Informe a chave de API do ' + REMOTOS[c.engine].nome + '.', $('apiKey'));
  }
  if (de === 3 && !audioDur) return aviso('Carregue um áudio antes de continuar.');
  return true;
}
function aviso(msg, el) { alert(msg); el?.focus(); return false; }
document.addEventListener('click', e => {
  const go = e.target.closest('[data-go]'), jump = e.target.closest('[data-jump]');
  if (go) irPara(+go.dataset.go);
  else if (jump && +jump.dataset.jump < passo) irPara(+jump.dataset.jump);
});
document.querySelector('[role="radiogroup"]').addEventListener('change', e => {
  if (e.target.name !== 'engine') return;
  $('apiKey').value = '';
  S.engine = e.target.value;
  marcarEngine();
});
function marcarEngine() {
  document.querySelectorAll('.card.pick').forEach(c => c.classList.toggle('sel', c.dataset.engine === S.engine));
}

// ---- passo 2 -----------------------------------------------------------------
function syncCfg() {
  $('model').value = S.model; $('device').value = S.device;
  $('diar').checked = S.diar; $('nspk').value = S.nspk;
  $('dec').value = S.dec;

  const local = S.engine === 'local';
  const tagarela = local && S.model === TAGARELA;
  $('lang').value = tagarela ? 'pt' : S.lang;
  $('lang').disabled = tagarela;
  $('h-tagarela').hidden = !tagarela;
  $('h-whisper').hidden = tagarela;
  $('f-localmodel').hidden = !local; $('f-device').hidden = !local;
  $('f-sugestao').hidden = !local;
  $('remote').hidden = local;
  $('dec').closest('details').hidden = !local || tagarela;
  $('nspk').closest('.field').hidden = S.engine === 'greenpt';
  $('nspk').disabled = !S.diar;
  $('diarHelp').textContent = S.engine === 'greenpt'
    ? 'O GreenPT identifica automaticamente os falantes durante a transcrição.'
    : 'O pyannote separa as vozes neste dispositivo. Desative para evitar o download e o processamento local da diarização.';
  if (!local) {
    const r = REMOTOS[S.engine];
    $('keyLabel').textContent = 'Chave de API do ' + r.nome;
    $('keyLink').href = r.conta;
    $('remoteNote').textContent = r.aviso;
  }
  atualizaTamanho();
}
function atualizaTamanho() {
  const mb = tamMB(S.model, S.device);
  $('h-tam').textContent = mb ? `${mb} MB com a configuração atual (${S.device === 'webgpu' ? 'WebGPU' : 'CPU'}).` : '';
}
function captureCfg() {
  if (!$('lang').disabled) S.lang = $('lang').value;
  S.model = $('model').value; S.device = $('device').value;
  S.diar = $('diar').checked; S.nspk = $('nspk').value;
  S.dec = $('dec').value;

}
document.querySelector('section[data-step="2"]').addEventListener('input', e => {
  if (e.target.id === 'apiKey') return;
  captureCfg(); save();
  atualizaTamanho();                               // modelo e backend mudam o download
  renderSugestao();                                // o botão some quando a escolha já é a sugerida
  if (e.target.id === 'diar' || e.target.id === 'model') syncCfg();
});

// ---- hardware e sugestão de configuração ------------------------------------
// Tudo lido localmente; nada sai do navegador. Cada sinal pode faltar
// (deviceMemory e o detalhe do adapter são só Chromium, e o vendor pode vir
// genérico por privacidade), então ausência vira "desconhecido" e a sugestão
// fica conservadora em vez de quebrar.
const SPECS = { gpu: false, fallback: false, f16: false, vendor: '', arquit: '',
  ram: navigator.deviceMemory ?? null, nucleos: navigator.hardwareConcurrency || null, quotaMB: null };
let specsLidos = false;
async function lerSpecs() {
  try {
    const ad = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    if (ad) {
      SPECS.gpu = true;
      // isFallbackAdapter é o caso traiçoeiro: WebGPU "existe" mas roda em
      // software (SwiftShader), pior que a própria CPU em WASM.
      SPECS.fallback = !!ad.isFallbackAdapter;
      SPECS.f16 = !!(ad.features && ad.features.has('shader-f16'));
      const info = ad.info ?? await ad.requestAdapterInfo?.().catch(() => null);
      SPECS.vendor = info?.vendor ?? ''; SPECS.arquit = info?.architecture ?? '';
    }
  } catch {}
  try { const e = await navigator.storage?.estimate?.(); if (e?.quota) SPECS.quotaMB = Math.round(e.quota / 1048576); } catch {}
  specsLidos = true;
}

// As regras vêm das medições registradas em docs/NOTAS-TECNICAS.md: small
// como padrão em GPU porque foi o melhor contra gabarito; o medium nunca é
// sugerido porque perde blocos de texto; o turbo só aparece como experimento
// quando a placa declara shader-f16, que o par fp16+fp16 dele exige.
function sugerirCfg() {
  const semGpu = !SPECS.gpu || SPECS.fallback;
  const s = {
    device: semGpu ? 'wasm' : 'webgpu',
    model: semGpu ? 'onnx-community/whisper-base_timestamped' : 'onnx-community/whisper-small_timestamped',
    notas: [],
  };
  if (!SPECS.gpu) s.notas.push('Sem WebGPU a transcrição roda na CPU, então modelo pequeno.');
  else if (SPECS.fallback) s.notas.push('O WebGPU daqui é emulado em software, mais lento que a própria CPU, então vale o mesmo que não ter placa: modelo pequeno em WASM.');
  else {
    s.notas.push('O small é o melhor equilíbrio medido: quase a velocidade do base com muito menos erro.');
    if (SPECS.f16) s.notas.push('A placa declara fp16, então o large-v3-turbo (1,6 GB) é um experimento possível' +
      (SPECS.ram != null && SPECS.ram < 8 ? ', mas com pouca memória o carregamento pode falhar.' : '.'));
    else s.notas.push('A placa não declara fp16 (shader-f16), e sem isso o large-v3-turbo não deve funcionar: fique no small.');
  }
  if (SPECS.ram != null && SPECS.ram <= 4) s.notas.push(`O navegador reporta ${SPECS.ram} GB de memória: feche abas pesadas durante a execução.`);
  const tam = tamMB(s.model, s.device);
  if (SPECS.quotaMB != null && tam && SPECS.quotaMB < tam)
    s.notas.push(`O espaço de cache reportado (${SPECS.quotaMB} MB) é menor que o download, então o modelo pode baixar de novo a cada uso.`);
  return s;
}

function renderSugestao() {
  if (!specsLidos) return;
  const det = [];
  if (SPECS.gpu && !SPECS.fallback) {
    const nome = [SPECS.vendor, SPECS.arquit].filter(Boolean).join(' ');
    det.push(`placa de vídeo${nome ? ' ' + nome : ''} com WebGPU, fp16 ${SPECS.f16 ? 'sim' : 'não'}`);
  } else det.push(SPECS.fallback ? 'WebGPU só emulado em software' : 'sem WebGPU');
  det.push(SPECS.ram == null ? 'memória desconhecida'
    : `memória ${SPECS.ram >= 8 ? 'de 8 GB ou mais' : `de ${SPECS.ram} GB`}`);
  if (SPECS.nucleos) det.push(`${SPECS.nucleos} núcleos de CPU`);
  $('h-detect').textContent = `Detectado: ${det.join('; ')}.`;
  const s = sugerirCfg();
  const nomeModelo = s.model.split('/')[1].replace('_timestamped', '');
  $('h-sug').innerHTML = `<b>Sugestão: ${esc(nomeModelo)} em ${s.device === 'webgpu' ? 'WebGPU' : 'WASM (CPU)'}.</b> ${s.notas.map(esc).join(' ')}`;
  $('aplicarSug').hidden = S.model === s.model && S.device === s.device;
}
$('aplicarSug').addEventListener('click', () => {
  const s = sugerirCfg();
  S.model = s.model; S.device = s.device; save(); syncCfg(); renderSugestao();
});

(async () => {
  await lerSpecs();
  const cai = msg => {
    $('h-gpu').innerHTML = `<span class="warn">${msg}</span> A transcrição vai rodar em WASM (CPU), bem mais devagar.`;
    $('device').querySelector('option[value=webgpu]').disabled = true;
    if (S.device === 'webgpu') { S.device = 'wasm'; $('device').value = 'wasm'; save(); }
  };
  if (!SPECS.gpu) cai(navigator.gpu ? 'WebGPU sem adaptador de vídeo.' : 'WebGPU indisponível neste navegador.');
  else if (SPECS.fallback) cai('WebGPU presente, mas emulado em software, sem placa de vídeo utilizável.');
  // Primeira visita, sem escolha salva: aplica a sugestão em silêncio, porque o
  // padrão de fábrica existe para máquina desconhecida e a detecção conhece esta.
  // Quem já mexeu em qualquer configuração nunca é sobrescrito.
  if (primeiraVisita) {
    S.device = sugerirCfg().device;
    save(); syncCfg();
  }
  renderSugestao();
})();

// ---- worker ------------------------------------------------------------------
const COMPUTE_URL = new URL('compute.js', document.currentScript.src).href;
let worker = null, modo = '';                      // 'worker módulo' | 'worker clássico' | 'página'
let enviarAoCompute = null, computeReady;

let running = false, lastTurns = null, lastSecs = 0, result = null, names = {}, memWorker = '';
let resultRecording = null;

// Worker morto não ressuscita sozinho: sem recriar, uma falha deixava o app
// inutilizável até recarregar a página, e como o PCM tinha sido transferido, nem
// o áudio sobrava. Por isso a thread principal guarda uma cópia do áudio.
let reinicios = 0;

// O handshake confirma que o script carregou e já pode receber áudio.
function tentarWorker(tipo, ms = 8000) {
  return new Promise(resolve => {
    let w;
    try {
      w = new Worker(COMPUTE_URL, { type: tipo });
    } catch { return resolve(null); }
    const timer = setTimeout(() => fim(false), ms);
    const fim = ok => {
      clearTimeout(timer);
      if (!ok) w.terminate();
      resolve(ok ? w : null);
    };
    w.onmessage = e => {
      if (e.data?.t !== 'pronto') return;
      aoReceber(e);
      fim(true);
    };
    w.onerror = () => fim(false);
  });
}

// Um script clássico pode ser carregado de um arquivo vizinho em file://.
// O canal local entrega as mensagens sem transferir o buffer de áudio.
function usarPagina() {
  return new Promise((resolve, reject) => {
    self.__canal = {
      enviar: msg => aoReceber({ data: msg }),
      receber: cb => { enviarAoCompute = cb; },
    };
    const s = document.createElement('script');
    s.src = COMPUTE_URL;
    const fim = () => {
      delete self.__canal;
      if (!enviarAoCompute) {
        reject(new Error('Não foi possível carregar assets/compute.js. Mantenha a pasta assets ao lado do index.html.'));
        return;
      }
      modo = 'página';
      resolve();
    };
    s.onload = fim;
    s.onerror = fim;
    document.head.appendChild(s);
  });
}

async function iniciarCompute() {
  enviarAoCompute = null;
  if (location.protocol !== 'file:') {
    for (const tipo of ['module', 'classic']) {
      const w = await tentarWorker(tipo);
      if (!w) continue;
      worker = w;
      modo = tipo === 'module' ? 'worker módulo' : 'worker clássico';
      enviarAoCompute = (msg, transfer) => w.postMessage(msg, transfer);
      w.onmessage = aoReceber;
      w.onerror = aoFalharWorker;
      w.onmessageerror = () => { log('Mensagem do worker não pôde ser desserializada.', 'err'); terminou(); };
      return true;
    }
  }
  try {
    await usarPagina();
    $('avisoFile').hidden = false;
    return true;
  } catch (e) {
    $('fileinfo').textContent = e.message;
    log(e.message, 'err');
    return false;
  }
}

function aoFalharWorker(ev) {
  const onde = ev.filename ? ` (${ev.filename}:${ev.lineno}:${ev.colno})` : '';
  log('Falha no worker: ' + (ev.message || 'erro sem mensagem') + onde, 'err');
  if (++reinicios > 2) {
    enviarAoCompute = null;
    log('O worker morreu três vezes. Parei de reiniciar para não ficar em laço. Recarregue a página ' +
        '(Ctrl+Shift+R) e tente um modelo menor.', 'err');
    return terminou();
  }
  log('Worker sem mensagem costuma ser o navegador matando a thread por falta de memória.', 'warn');
  reiniciarWorker();
}
async function reiniciarWorker() {
  try { worker.terminate(); } catch {}
  computeReady = iniciarCompute();
  const pronto = await computeReady;
  terminou();
  if (!pronto) return;
  log(`Reiniciado (${reinicios}/2) em modo ${modo}. Os modelos vão carregar de novo, mas já estão em cache.`, 'warn');
  if (sourceBlob) {                                // redecodifica em vez de manter cópia parada na memória
    try { await decode(sourceBlob, audioName); log('Áudio recarregado.'); }
    catch { log('Não consegui recarregar o áudio. Selecione o arquivo de novo no passo 3.', 'err'); }
  }
}

const aoReceber = e => {
  const d = e.data;
  if (d.t === 'pronto') { if (d.memoria) memWorker = d.memoria; }
  else if (d.t === 'prog') progress(d.canal, d.label, d.pct, d.detalhe);
  else if (d.t === 'log') log(d.m, d.cls);
  else if (d.t === 'live') $('live').textContent = d.text;
  else if (d.t === 'erro') { progress('asr', 'Erro', 0); log(d.m, 'err'); terminou(); }
  else if (d.t === 'ok') {
    const c = cfg();
    if (d.tDiar) learnRate('diar', d.duration, d.tDiar);
    if (d.tAsr) learnRate(rateKey('asr', c), d.duration, d.tAsr);
    names = Object.create(null); lastTurns = d.turns; lastSecs = d.secs; lastCobertura = d.cobertura ?? 1;
    resultRecording = { blob: sourceBlob, name: audioName, duration: d.duration };
    $('qdpx-status').textContent = '';
    registrarExecucao(c, d);
    result = {
      file: audioName, engine: c.engine,
      model: c.model,
      language: c.lang || 'auto', duration: d.duration, text: d.texto, turns: d.turns,
    };
    render();
    progress('asr', 'Concluído', 100);
    log('Concluído.');
    $('live').textContent = '';
    terminou();
  }
};
function terminou() { running = false; $('run').disabled = !enviarAoCompute; }

// ---- passo 3: entrada de áudio -----------------------------------------------
let audioDur = 0, audioName = '', sourceBlob = null;

function decodeFail(err) {
  audioDur = 0; audioName = ''; sourceBlob = null;
  $('to4').disabled = true;
  $('fileinfo').innerHTML = `<span class="err">Não foi possível ler o áudio deste arquivo, por formato não suportado ou arquivo corrompido. (${esc(err.message)})</span>`;
}
async function decode(blob, name) {
  if (running) return;
  $('to4').disabled = true;
  audioDur = 0;
  if (!(await computeReady) || !enviarAoCompute) return;
  $('fileinfo').textContent = 'Decodificando…';
  const ctx = new AudioContext({ sampleRate: SR });   // Web Audio só existe na thread principal
  const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
  await ctx.close();
  // Transfere o PCM em vez de clonar: numa reunião de 38 min são 144 MB, e manter uma
  // cópia aqui só para poder reenviar depois de uma falha custava esse tanto o tempo
  // todo. Para recuperar, o worker recriado recebe o áudio de uma nova decodificação
  // a partir do blob original, que é pequeno.
  const pcm = new Float32Array(buf.getChannelData(0));
  audioDur = pcm.length / SR; audioName = name; sourceBlob = blob;
  enviarAoCompute({ t: 'audio', pcm, blob, name }, [pcm.buffer]);
  $('to4').disabled = false;
  $('fileinfo').innerHTML = `<b>${esc(name)}</b> · ${fmtDur(audioDur)} de áudio · ${MB(blob.size)}`;
  renderHist();                                    // já mostra execuções anteriores deste arquivo
}
$('file').onchange = e => e.target.files[0] && decode(e.target.files[0], e.target.files[0].name).catch(decodeFail);
const drop = $('drop');
drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', e => {
  e.preventDefault(); drop.classList.remove('over');
  const f = e.dataTransfer.files?.[0];
  if (f) decode(f, f.name).catch(decodeFail);
});

const EXT_BY_MIME = { 'audio/mpeg':'.mp3','audio/mp4':'.m4a','video/mp4':'.mp4','audio/wav':'.wav',
  'audio/x-wav':'.wav','audio/ogg':'.ogg','audio/webm':'.webm','video/webm':'.webm','audio/flac':'.flac','audio/aac':'.aac' };
async function loadUrl() {
  if (running) return;
  const u = $('url').value.trim();
  if (!u) return;
  if (/youtube\.com|youtu\.be/i.test(u))
    return void ($('fileinfo').innerHTML = '<span class="warn">YouTube não entrega o áudio ao navegador. Baixe com <code>yt-dlp -x "URL"</code> e carregue o arquivo.</span>');
  try {
    $('fileinfo').textContent = 'Baixando…';
    const res = await fetch(u);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const total = +res.headers.get('content-length') || 0;
    let blob;
    if (total && res.body) {
      const parts = []; let got = 0;
      const reader = res.body.getReader();
      for (;;) { const { done, value } = await reader.read(); if (done) break;
        parts.push(value); got += value.length;
        $('fileinfo').textContent = `Baixando… ${MB(got)} / ${MB(total)}`; }
      blob = new Blob(parts, { type: (res.headers.get('content-type') ?? '').split(';')[0] });
    } else blob = await res.blob();
    let name = decodeURIComponent(new URL(u, location.href).pathname.split('/').pop() || '') || 'audio-url';
    if (!/\.[a-z0-9]{2,4}$/i.test(name)) name += EXT_BY_MIME[blob.type] ?? '';
    await decode(blob, name).catch(decodeFail);
  } catch (e) {
    $('fileinfo').innerHTML = `<span class="err">${e.name === 'TypeError' && /fetch/i.test(e.message)
      ? 'O servidor dessa URL não permite acesso de navegador (CORS). Baixe o arquivo e carregue manualmente.'
      : 'Falha ao baixar: ' + esc(e.message)}</span>`;
  }
}
$('loadUrl').onclick = loadUrl;
$('url').addEventListener('keydown', e => { if (e.key === 'Enter') loadUrl(); });

let recorder = null;
$('rec').onclick = async () => {
  if (recorder) { recorder.stop(); return; }
  if (running) return;
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch (e) { return void ($('fileinfo').innerHTML = `<span class="err">Microfone indisponível: ${esc(e.message)}. A página precisa estar em https:// ou http://localhost.</span>`); }
  const chunks = [];
  recorder = new MediaRecorder(stream);
  recorder.ondataavailable = e => chunks.push(e.data);
  recorder.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    const mime = recorder.mimeType || 'audio/webm';
    recorder = null; $('rec').textContent = '● Gravar do microfone';
    await decode(new Blob(chunks, { type: mime }), 'gravacao.' + (mime.includes('ogg') ? 'ogg' : 'webm')).catch(decodeFail);
  };
  recorder.start(); $('rec').textContent = '■ Parar gravação';
};

// ---- passo 4: estimativa ------------------------------------------------------
function estimar() {
  const c = cfg(), dur = audioDur;
  const partes = [];
  let algumChute = false;
  let tDiar = 0, tAsr = 0;
  if (c.diar && c.engine !== 'greenpt') {
    const { r, aprendida } = rateOf('diar', c);
    tDiar = dur / r; partes.push({ nome: 'Diarização (local, em paralelo)', s: tDiar, aprendida });
    algumChute ||= !aprendida;
  }
  const { r, aprendida } = rateOf('asr', c);
  tAsr = r ? dur / r : 0;
  if (r) partes.push({ nome: 'Transcrição · ' + (REMOTOS[c.engine]?.nome ?? 'Local'), s: tAsr, aprendida });
  algumChute ||= !aprendida;
  // as duas rodam em paralelo, então o tempo total é o da mais lenta
  const total = Math.max(tDiar, tAsr);
  return { dur, partes, total, algumChute, c, paralelo: tDiar > 0 };
}
function renderEst() {
  const { dur, partes, total, algumChute, c, paralelo } = estimar();
  const nomeMotor = nomeCurto(c);
  const remoto = REMOTOS[c.engine];
  const euros = c.lang ? 0.23 : 0.28;
  const custo = !remoto ? 'R$ 0,00' : c.engine === 'greenpt'
    ? '≈ € ' + (euros * dur / 3600).toFixed(4).replace('.', ',') + ' (€ ' + String(euros).replace('.', ',') + '/h)'
    : 'Variável por provedor. <a target="_blank" rel="noreferrer" href="https://openrouter.ai/openai/whisper-large-v3-turbo">Consultar tarifas em US$</a>';
  const semHistorico = (remoto || c.tagarela) && !rateOf('asr', c).aprendida;
  $('est').innerHTML = `
    <p class="kv">Motor: <b>${esc(nomeMotor)}</b> · 1 arquivo · ${fmtDur(dur)} de áudio</p>
    <p class="kv"><b>Tempo estimado:</b> ${semHistorico ? 'Disponível após a primeira execução' : fmtDur(total)}</p>
    <p class="kv"><b>Custo estimado:</b> ${custo}</p>
    <p class="help">${remoto ? 'Tempo e preço dependem do serviço e da conexão. Uma nova tentativa pode gerar outra cobrança.' :
      algumChute ? 'Estimativa inicial baseada no dispositivo.' : 'Baseado na velocidade medida nas execuções anteriores.'}</p>
    <details style="margin-top:12px"><summary>Detalhes do cálculo</summary>
      <table style="font-size:13px;border-collapse:collapse;margin-top:8px">
        ${partes.map(p => `<tr><td style="padding:3px 18px 3px 0">${esc(p.nome)}</td>
          <td style="padding:3px 18px 3px 0"><b>${fmtDur(p.s)}</b></td>
          <td style="color:var(--mut)">${p.aprendida ? 'velocidade medida' : 'estimativa inicial'} · ${(dur / p.s).toFixed(1)}× tempo real</td></tr>`).join('')}

      </table>
      <p class="help">${paralelo ? 'A diarização e a transcrição rodam em paralelo. ' : ''}${remoto ? 'A cobrança é feita pelo serviço selecionado.' : 'O primeiro download dos modelos não entra na estimativa.'}</p>
    </details>`;
}
function renderResumo() {
  const { c } = estimar();
  $('resumo').innerHTML = `
    <p class="kv"><b>Arquivo:</b> ${esc(audioName)} (${fmtDur(audioDur)})</p>
    <p class="kv"><b>Motor:</b> ${esc(nomeCurto(c))}</p>
    <p class="kv"><b>Idioma:</b> ${c.tagarela ? 'Português brasileiro' : esc($('lang').selectedOptions[0].textContent)}</p>
    <p class="kv"><b>Diarização:</b> ${c.diar ? (c.nspk ? `ligada, ${c.nspk} falantes` : 'ligada, número de falantes automático') : 'desligada'}</p>
    ${c.engine !== 'local' ? `<p class="kv warn">${esc(REMOTOS[c.engine].aviso)}</p>
      <label class="chk"><input type="checkbox" id="consent"> ${c.engine === 'greenpt'
        ? 'Tenho autorização para enviar este áudio ao GreenPT e cumpro os requisitos para dados sensíveis.'
        : 'Confirmo que este áudio é público, sem dados pessoais, e autorizo o envio ao OpenRouter.'}</label>` : ''}`;
  $('run').textContent = REMOTOS[c.engine] ? 'Enviar ao ' + REMOTOS[c.engine].nome + ' e transcrever' : 'Transcrever localmente';
}

// ---- execução -----------------------------------------------------------------
$('run').onclick = () => {
  if (running || !audioDur || !enviarAoCompute) return;
  if (recorder) return log('Pare a gravação antes de transcrever.', 'warn');
  const c = cfg();
  if (c.engine !== 'local') {
    if (!$('consent')?.checked) return aviso('Confirme a autorização antes de enviar.', $('consent'));
    c.key = $('apiKey').value.trim();
    if (!c.key) return aviso('Volte às configurações e informe a chave.');
    $('consent').checked = false;
  }
  running = true;
  $('run').disabled = true; $('log').textContent = ''; $('live').textContent = ''; $('out').hidden = true;
  $('livehint').hidden = c.engine !== 'local';
  limparProgresso();
  const m = performance.memory;
  log(`Início: ${nomeCurto(c)}` +
      `, áudio de ${fmtDur(audioDur)}` +
      (m ? `. Aba usando ${(m.usedJSHeapSize / 1048576).toFixed(0)} MB de ${(m.jsHeapSizeLimit / 1048576).toFixed(0)} MB` : '') +
      (memWorker ? `. Worker no início: ${memWorker}` : '') + '.');
  enviarAoCompute({ t: 'run', cfg: c });
};

// ---- histórico de execuções ------------------------------------------------------
// Sem isto não dá para comparar modelos: a pessoa roda o medium, acha lento, e não
// tem contra o que comparar. Guarda o essencial de cada execução por arquivo.
const LSH = 'webgpu-transcribe.historico';
let HIST = [];
try { HIST = JSON.parse(localStorage.getItem(LSH) ?? '[]') || []; } catch {}
let lastCobertura = 1;

const nomeCurto = c => c.engine === 'local'
  ? (c.tagarela ? 'TAGARELA v1 INT8' : c.model.split('/')[1].replace('_timestamped', '')) + ' · ' + c.device
  : REMOTOS[c.engine].nome + ' · ' + c.model;

function registrarExecucao(c, d) {
  const palavras = d.turns.reduce((a, t) => a + (t.text.trim() ? t.text.trim().split(/\s+/).length : 0), 0);
  HIST.unshift({
    quando: Date.now(), arquivo: audioName, dur: d.duration, modelo: nomeCurto(c),
    secs: d.secs, palavras, turnos: d.turns.length,
    locutores: new Set(d.turns.map(t => t.speaker).filter(s => s != null)).size,
    cobertura: d.cobertura ?? 1,
  });
  HIST = HIST.slice(0, 20);
  localStorage.setItem(LSH, JSON.stringify(HIST));
  renderHist();
}
function renderHist() {
  const rel = HIST.filter(h => h.arquivo === audioName);
  $('hist').hidden = rel.length < 2;
  if (rel.length < 2) return;
  $('histTab').innerHTML = `<table style="width:100%;font-size:13px;border-collapse:collapse">
    <tr style="color:var(--mut);text-align:left">
      <th style="padding:4px 10px 4px 0">Modelo</th><th style="padding:4px 10px 4px 0">Levou</th>
      <th style="padding:4px 10px 4px 0">Velocidade</th><th style="padding:4px 10px 4px 0">Palavras</th>
      <th style="padding:4px 10px 4px 0">Locutores</th><th>Cobertura</th></tr>
    ${rel.map(h => `<tr style="border-top:1px solid var(--bd)">
      <td style="padding:5px 10px 5px 0">${esc(h.modelo)}</td>
      <td style="padding:5px 10px 5px 0"><b>${fmtDur(h.secs)}</b></td>
      <td style="padding:5px 10px 5px 0">${(h.dur / h.secs).toFixed(1)}×</td>
      <td style="padding:5px 10px 5px 0">${h.palavras}</td>
      <td style="padding:5px 10px 5px 0">${h.locutores || '—'}</td>
      <td style="color:${h.cobertura < 0.9 ? 'var(--warn)' : 'inherit'}">${(h.cobertura * 100).toFixed(0)}%</td>
    </tr>`).join('')}</table>`;
}
$('limparHist').onclick = () => { HIST = []; localStorage.removeItem(LSH); $('hist').hidden = true; };

// ---- resultado ------------------------------------------------------------------
const disp = s => s == null ? '—' : (names[s] ?? String(s).replace(/^SPEAKER[_ ]?/, 'Locutor '));

function render() {
  const turns = lastTurns;
  const spks = [...new Set(turns.map(t => t.speaker).filter(s => s != null))];
  const palavras = turns.reduce((a, t) => a + (t.text.trim() ? t.text.trim().split(/\s+/).length : 0), 0);
  $('stats').textContent = `${turns.length} turno(s)` + (spks.length ? ` · ${spks.length} locutor(es)` : '') +
    ` · ${palavras} palavras`;
  const c = cfg();
  $('ficha').innerHTML =
    `<b>Levou ${fmtDur(lastSecs)}</b> para ${fmtDur(audioDur)} de áudio, ${(audioDur / lastSecs).toFixed(1)}× tempo real` +
    ` · ${esc(nomeCurto(c))}` +
    ` · cobertura <b style="color:${lastCobertura < 0.9 ? 'var(--warn)' : 'inherit'}">${(lastCobertura * 100).toFixed(0)}%</b>` +
    (modo !== 'worker módulo' ? ` · modo ${esc(modo)}` : '');
  $('turns').innerHTML = turns.map(t => `
    <div class="turn">
      <div>
        ${t.speaker != null ? `<button class="spk" data-spk="${esc(t.speaker)}" title="Clique para renomear"
            style="color:${SPK_COLORS[spks.indexOf(t.speaker) % SPK_COLORS.length]}">${esc(disp(t.speaker))}</button>` : ''}
        <div class="ts">${fmt(t.start)}–${fmt(t.end)}</div>
      </div>
      <div>${esc(t.text)}</div>
    </div>`).join('');
  $('out').hidden = false;
}
$('turns').onclick = e => {
  const el = e.target.closest('.spk');
  if (!el) return;
  const orig = el.dataset.spk, v = prompt('Nome do locutor:', disp(orig));
  if (v != null && v.trim()) { names[orig] = v.trim(); render(); }
};

const baseName = () => (audioName || 'transcricao').replace(/\.[^.]+$/, '');
const cabecalho = () => {
  const c = cfg();
  return `# ${audioName} · ${fmtDur(audioDur)} de áudio\n` +
    `# ${nomeCurto(c)} · levou ${fmtDur(lastSecs)} (${(audioDur / lastSecs).toFixed(1)}x tempo real) · ` +
    `cobertura ${(lastCobertura * 100).toFixed(0)}%\n\n`;
};
const includeExportTime = () => $('export-time').checked;
const turnLine = (text, speaker, start, includeTime) =>
  (includeTime ? '[' + fmt(start) + '] ' : '') + (speaker ? speaker + ': ' : '') + text;
const transcriptOut = () => lastTurns.map(t =>
  turnLine(t.text.trim(), t.speaker != null ? disp(t.speaker) : null, t.start, includeExportTime())).join('\n');
const txtOut = () => cabecalho() + transcriptOut();
function toSub(sep, vtt) {
  const cues = lastTurns.map((t, i) =>
    `${vtt ? '' : (i + 1) + '\n'}${tStamp(t.start, sep)} --> ${tStamp(Math.max(t.end, t.start + 0.5), sep)}\n` +
    `${t.speaker != null ? disp(t.speaker) + ': ' : ''}${t.text.trim()}`);
  return (vtt ? 'WEBVTT\n\n' : '') + cues.join('\n\n') + '\n';
}
function flashBtn(b, t) {                          // reentrante: guarda o rótulo uma vez e cancela o timer pendente
  b.dataset.label ??= b.textContent;
  clearTimeout(+b.dataset.tid || 0);
  b.textContent = t;
  b.dataset.tid = setTimeout(() => { b.textContent = b.dataset.label; }, 1500);
}
$('copy').onclick = () => navigator.clipboard.writeText(transcriptOut())
  .then(() => flashBtn($('copy'), 'Copiado!'), () => flashBtn($('copy'), 'Falhou'));
$('txt').onclick = () => dl(baseName() + '.txt', txtOut(), 'text/plain');
$('srt').onclick = () => dl(baseName() + '.srt', toSub(',', false), 'text/plain');
$('vtt').onclick = () => dl(baseName() + '.vtt', toSub('.', true), 'text/vtt');
$('json').onclick = () => dl(baseName() + '.json', JSON.stringify({
  ...result,
  execucao: {
    levou_s: +lastSecs.toFixed(1), vezes_tempo_real: +(audioDur / lastSecs).toFixed(2),
    cobertura: +lastCobertura.toFixed(3), modo, quando: new Date().toISOString(),
  },
  speakers: Object.fromEntries([...new Set(lastTurns.map(t => t.speaker).filter(s => s != null))].map(s => [s, disp(s)])),
  turns: lastTurns.map(t => ({ ...t, name: t.speaker != null ? disp(t.speaker) : null })),
}, null, 2), 'application/json');

// ---- Exportação REFI-QDA Project 1.0 -----------------------------------------
const qdpxUtf8 = new TextEncoder();
const qdpxXml = value => String(value)
  .replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '\ufffd')
  .replace(/[&<>"'\r\n\t]/g, c => ({
    '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&apos;',
    '\r':'&#13;', '\n':'&#10;', '\t':'&#9;'
  }[c]));

function qdpxGuid() {
  // randomUUID exige contexto seguro. getRandomValues também funciona em file://.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-');
}

const qdpxCodeBook = codes => codes.size ? '<CodeBook><Codes>' + [...codes.values()].map(code =>
  '<Code guid="' + code.guid + '" name="' + qdpxXml(code.name) + '" isCodable="true"/>'
).join('\n') + '</Codes></CodeBook>\n' : '';
const qdpxCoding = code => code ? '<Coding guid="' + qdpxGuid()
  + '"><CodeRef targetGUID="' + code.guid + '"/></Coding>' : '';
const qdpxProject = (title, codes, sources) => '<?xml version="1.0" encoding="UTF-8"?>\n'
  + '<Project xmlns="urn:QDA-XML:project:1.0" name="' + qdpxXml(title)
  + '" origin="D·Gravador" creationDateTime="' + new Date().toISOString() + '">\n'
  + qdpxCodeBook(codes) + '<Sources>' + sources + '</Sources>\n</Project>\n';

function qdpxEntries(recording, turns, speakerName, includeTime) {
  const { blob, name, duration } = recording;
  const extension = name.match(/\.([a-z0-9]{1,10})$/i)?.[1].toLowerCase();
  const audioExtensions = { 'audio/wav':'wav', 'audio/x-wav':'wav', 'audio/mpeg':'mp3',
    'audio/mp4':'m4a', 'audio/webm':'webm', 'audio/ogg':'ogg', 'audio/flac':'flac',
    'audio/aac':'aac', 'video/webm':'webm', 'video/mp4':'mp4', 'video/quicktime':'mov' };
  const mime = blob.type.split(';')[0];
  const ext = extension || audioExtensions[mime] || 'bin';
  const isVideo = mime.startsWith('video/') || (!mime.startsWith('audio/') &&
    ['mp4','mov','avi','mkv','m4v','mpeg','mpg','ogv','3gp'].includes(ext));
  const source = isVideo ? 'VideoSource' : 'AudioSource';
  const selection = isVideo ? 'VideoSelection' : 'AudioSelection';
  const mediaName = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/[. ]+$/, '') || 'gravacao';
  const displayMediaName = extension ? mediaName : mediaName + '.' + ext;
  const mediaFile = qdpxGuid() + '.' + ext;
  const transcriptFile = qdpxGuid() + '.txt';
  const projectTitle = name.replace(/\.[^.]+$/, '') || 'Entrevista';
  const codes = new Map();
  const syncPoints = [], transcriptSelections = [], mediaSelections = [], lines = [];
  let position = 0;
  const limit = Math.round(duration * 1000);
  const toMs = (value, fallback) => Number.isFinite(value)
    ? Math.min(limit, Math.max(0, Math.round(value * 1000))) : fallback;

  for (const [index, turn] of turns.entries()) {
    const begin = toMs(turn.start, 0);
    const end = Math.max(begin, toMs(turn.end, begin));
    const text = turn.text.replace(/\r\n?/g, '\n');
    let code;
    if (turn.speaker != null) {
      if (!codes.has(turn.speaker)) codes.set(turn.speaker, {
        guid: qdpxGuid(), name: speakerName(turn.speaker)
      });
      code = codes.get(turn.speaker);
    }
    const speaker = code?.name.replace(/\s+/g, ' ');
    const line = turnLine(text, speaker, begin / 1000, includeTime);
    const endPosition = position + Array.from(line).length;
    const from = qdpxGuid(), to = qdpxGuid();
    const label = qdpxXml('Turno ' + (index + 1) + (speaker ? ' · ' + speaker : ''));
    syncPoints.push('<SyncPoint guid="' + from + '" position="' + position + '" timeStamp="' + begin + '"/>',
      '<SyncPoint guid="' + to + '" position="' + endPosition + '" timeStamp="' + end + '"/>');
    transcriptSelections.push('<TranscriptSelection guid="' + qdpxGuid() + '" name="' + label
      + '" fromSyncPoint="' + from + '" toSyncPoint="' + to + '">' + qdpxCoding(code) + '</TranscriptSelection>');
    mediaSelections.push('<' + selection + ' guid="' + qdpxGuid() + '" name="' + label
      + '" begin="' + begin + '" end="' + end + '">' + qdpxCoding(code) + '</' + selection + '>');
    lines.push(line);
    position = endPosition + 1; // LF que separa os turnos no arquivo UTF-8.
  }

  const mediaSource = '<' + source + ' guid="' + qdpxGuid() + '" name="' + qdpxXml(displayMediaName)
    + '" path="internal://' + mediaFile + '">\n'
    + '<Transcript guid="' + qdpxGuid() + '" name="' + qdpxXml(projectTitle + ' (transcrição).txt')
    + '" plainTextPath="internal://' + transcriptFile + '">\n'
    + syncPoints.join('\n') + '\n' + transcriptSelections.join('\n') + '\n</Transcript>\n'
    + mediaSelections.join('\n') + '\n</' + source + '>';
  return [
    { name: 'project.qde', data: new Blob([qdpxProject(projectTitle, codes, mediaSource)]) },
    { name: 'Sources/' + transcriptFile, data: new Blob([lines.join('\n')]) },
    { name: 'Sources/' + mediaFile, data: blob },
  ];
}

// ZIP sem compressão. O Blob mantém a mídia original, e o CRC lê em partes pequenas.
async function qdpxZip(entries) {
  const max = 0xfffffffe;
  const overhead = 22 + entries.reduce((sum, entry) => sum + 76 + 2 * qdpxUtf8.encode(entry.name).length, 0);
  if (entries.reduce((sum, entry) => sum + entry.data.size, overhead) > max)
    throw new Error('O projeto ultrapassa o limite de 4 GB desta exportação.');

  const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit++)
      value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
    return value;
  });
  const parts = [], directory = [];
  let offset = 0, directoryLength = 0;
  const dosDate = 0x21; // 1980-01-01, primeira data representável em ZIP.
  for (const { name, data } of entries) {
    let crc = 0xffffffff;
    const reader = data.stream().getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const byte of value) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
      }
    } finally {
      reader.releaseLock();
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const filename = qdpxUtf8.encode(name);
    const header = new DataView(new ArrayBuffer(30 + filename.length));
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, 20, true);
    header.setUint16(6, 0x800, true); // nomes UTF-8
    header.setUint16(12, dosDate, true);
    header.setUint32(14, crc, true);
    header.setUint32(18, data.size, true);
    header.setUint32(22, data.size, true);
    header.setUint16(26, filename.length, true);
    new Uint8Array(header.buffer).set(filename, 30);

    const central = new DataView(new ArrayBuffer(46 + filename.length));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    new Uint8Array(central.buffer).set(new Uint8Array(header.buffer, 4, 26), 6);
    central.setUint32(42, offset, true);
    new Uint8Array(central.buffer).set(filename, 46);

    parts.push(header.buffer, data);
    directory.push(central.buffer);
    directoryLength += central.byteLength;
    offset += header.byteLength + data.size;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, directoryLength, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end.buffer], { type: 'application/zip' });
}

$('qdpx').onclick = async () => {
  const button = $('qdpx'), status = $('qdpx-status');
  const recording = resultRecording;
  if (!recording || !lastTurns?.length) return;
  button.disabled = true;
  status.textContent = 'Preparando projeto…';
  try {
    const entries = qdpxEntries(recording, lastTurns, disp, includeExportTime());
    const archive = await qdpxZip(entries);
    const filename = recording.name.replace(/\.[^.]+$/, '') || 'entrevista';
    dl(filename + '.qdpx', archive, archive.type);
    status.textContent = 'Projeto QDPX pronto.';
  } catch (error) {
    status.textContent = 'Não foi possível exportar o QDPX. ' + error.message;
  } finally {
    button.disabled = false;
  }
};


function qualilabEntries(recording, turns, censor, includeTime) {
  const codes = new Map();
  const aliases = new Map();
  for (const { speaker } of turns) {
    if (speaker == null || codes.has(speaker)) continue;
    const alias = 'Participante ' + (codes.size + 1);
    codes.set(speaker, { guid: qdpxGuid(), name: censor ? alias : disp(speaker) });
    if (censor && Object.hasOwn(names, speaker)) {
      const name = names[speaker].normalize('NFC').toLocaleLowerCase('pt-BR');
      aliases.set(name, aliases.has(name) ? '[nome censurado]' : alias);
    }
  }
  const escapePattern = name => name.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  const alternatives = [...aliases.keys()].sort((a, b) => b.length - a.length).map(escapePattern);
  const pattern = alternatives.length ? new RegExp(
    '(?<![\\p{L}\\p{M}\\p{N}])(?:' + alternatives.join('|') + ')(?![\\p{L}\\p{M}\\p{N}])', 'giu') : null;
  const title = censor ? 'Entrevista' : recording.name.replace(/\.[^.]+$/, '') || 'Entrevista';
  const transcriptFile = qdpxGuid() + '.txt';
  const lines = [], selections = [];
  let position = 0;
  for (const [index, turn] of turns.entries()) {
    const code = codes.get(turn.speaker);
    const original = turn.text.replace(/\r\n?/g, '\n').trim().normalize('NFC');
    const text = pattern ? original.replace(pattern, name =>
      aliases.get(name.toLocaleLowerCase('pt-BR')) ?? '[nome censurado]') : original;
    const line = turnLine(text, code?.name, turn.start, includeTime);
    const end = position + Array.from(line).length;
    if (code && end > position) selections.push('<PlainTextSelection guid="' + qdpxGuid()
      + '" name="Turno ' + (index + 1) + '" startPosition="' + position + '" endPosition="' + end + '">'
      + qdpxCoding(code) + '</PlainTextSelection>');
    lines.push(line);
    position = end + 1;
  }
  const source = '<TextSource guid="' + qdpxGuid() + '" name="' + qdpxXml(title)
    + '" plainTextPath="internal://' + transcriptFile + '">\n' + selections.join('\n') + '\n</TextSource>';
  return { title, entries: [
    { name: 'project.qde', data: new Blob([qdpxProject(title, codes, source)]) },
    { name: 'Sources/' + transcriptFile, data: new Blob([lines.join('\n')]) },
  ] };
}

$('qualilab').onclick = async () => {
  const button = $('qualilab'), status = $('qdpx-status');
  if (!resultRecording || !lastTurns?.length) return;
  button.disabled = true;
  status.textContent = 'Preparando projeto para QualiLab…';
  try {
    const { title, entries } = qualilabEntries(resultRecording, lastTurns,
      $('qualilab-redact').checked, includeExportTime());
    const archive = await qdpxZip(entries);
    dl(title + '-QualiLab.qdpx', archive, archive.type);
    status.textContent = 'Importe o arquivo QDPX no QualiLab.';
  } catch (error) {
    status.textContent = 'Não foi possível exportar para QualiLab. ' + error.message;
  } finally {
    button.disabled = false;
  }
};


// ---- init ---------------------------------------------------------------------

marcarEngine(); syncCfg(); irPara(1);
computeReady = iniciarCompute().then(pronto => {
  $('run').disabled = !pronto;
  return pronto;
});
})();
