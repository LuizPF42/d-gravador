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
const MB = n => (n / 1048576).toFixed(0) + 'MB';
const fmtDur = s => s >= 5400 ? `${(s / 3600).toFixed(1)}h` : s >= 90 ? `${Math.round(s / 60)}min` : `${Math.ceil(s)}s`;
const SPK_COLORS = [0,1,2,3,4,5].map(i => `var(--spk${i})`);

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
  azure: { nome: 'Azure', modelo: 'fast-transcription', conta: 'https://portal.azure.com/',
    aviso: 'O áudio será enviado à Microsoft e transcrito na região Brazil South. Antes de enviar dados sensíveis, confira as condições do seu contrato com ela.',
    consentimento: 'Tenho autorização para enviar este áudio à Microsoft e cumpro os requisitos para dados sensíveis.',
    porHora: () => ['US$', 0.36],
    cobranca: 'O Azure cobra por uso no cartão da conta, sem limite automático, e cada envio conta, inclusive as novas tentativas.',
    credito: 'No momento de desenvolvimento (26/12/2026), o Azure oferecia US$ 200,00 de crédito por 30 dias.' },
  greenpt: { nome: 'GreenPT', modelo: 'green-s-pro', conta: 'https://account.greenpt.ai/',
    aviso: 'O áudio será enviado ao GreenPT na União Europeia. Dados sensíveis exigem acordo prévio por escrito.',
    consentimento: 'Tenho autorização para enviar este áudio ao GreenPT e cumpro os requisitos para dados sensíveis.',
    porHora: c => ['€', c.lang ? 0.23 : 0.28] },
  openrouter: { nome: 'OpenRouter', modelo: 'openai/whisper-large-v3-turbo', conta: 'https://openrouter.ai/settings/keys',
    aviso: 'O áudio será enviado em trechos ao OpenRouter e ao provedor selecionado pelo serviço, só entre os que declaram não reter os dados. Use apenas material público sem dados pessoais.',
    consentimento: 'Confirmo que este áudio é público, sem dados pessoais, e autorizo o envio ao OpenRouter.' }
};
// Com idioma escolhido, a documentação do GreenPT só lista inglês e alemão no Green-S Pro,
// entre os idiomas daqui. Português, espanhol, francês e italiano são do Green-S, pelo
// mesmo preço. O modo multilíngue existe só no Pro.
const modeloRemoto = (engine, lang) => engine === 'greenpt' && lang && !['en', 'de'].includes(lang)
  ? 'green-s' : REMOTOS[engine]?.modelo;
const LS = 'webgpu-transcribe.settings.v2';

const TAGARELA = 'alefiury/parakeet-tdt-0.6b-v3-ptBR-TAGARELA-onnx';
const WHISPER_SMALL = 'onnx-community/whisper-small_timestamped';
const DEFAULTS = {
  engine: 'local', model: WHISPER_SMALL, device: 'wasm',
  lang: 'pt', diar: true, nspk: 0, dec: 'auto',
};
let saved = {};
try { saved = JSON.parse(localStorage.getItem(LS) ?? '{}') || {}; } catch {}
// Migração por lista de campos permitidos. Nunca persista credenciais nem o destino remoto.
const S = { ...DEFAULTS };
for (const k of ['model', 'device', 'lang', 'diar', 'nspk', 'dec'])
  if (Object.hasOwn(saved, k)) S[k] = saved[k];
saved = null;
// Armazenamento cheio ou bloqueado não pode derrubar nada: o histórico é gravado na
// chegada do resultado, e uma exceção ali fazia a transcrição pronta não aparecer.
const gravar = (chave, valor) => { try { localStorage.setItem(chave, JSON.stringify(valor)); } catch {} };
const save = () => gravar(LS, { ...S, engine: 'local' });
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
  // 0,3 medido em Iris Xe. 0,4 deixa margem para placa dedicada, que falta medir.
  'asr|onnx-community/whisper-large-v3-turbo_timestamped|webgpu': 0.4,
  wasm: 0.25,
};
function learnRate(key, audioS, wallS) {
  if (wallS < 1 || audioS < 5) return;
  RATES[key] = RATES[key] ? (RATES[key] + audioS / wallS) / 2 : audioS / wallS;
  gravar(LSR, RATES);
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
    engine: S.engine, servico: REMOTOS[S.engine]?.nome, model: modeloRemoto(S.engine, S.lang) ?? S.model, device: S.device,
    tagarela, dec: tagarela ? 'int8' : S.dec, lang: tagarela ? 'pt' : S.lang,
    diar: S.diar, nspk: +S.nspk || 0,
    tamMB: tamMB(S.model, S.device),
  };
  c.taxa = rateOf('asr', c).r;
  return c;
}

// ---- navegação do wizard ----------------------------------------------------
const TITULOS = ['Modo', 'Configurações', 'Arquivos', 'Estimativa', 'Confirmação'];
let passo = 1, avisouTurbo = false, avisouMedium = false;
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
    // O medium apaga blocos inteiros e o texto continua parecendo correto. Avisa uma vez e deixa passar.
    if (c.engine === 'local' && /whisper-medium/.test(c.model) && !avisouMedium) {
      avisouMedium = true;
      return aviso('Aviso: o whisper-medium pode perder blocos inteiros de texto sem deixar sinal na leitura. ' +
        'No teste contra gabarito ele entregou 65% das palavras, e o small entregou todas.\n\n' +
        'Prefira o small. Para usar o medium mesmo assim, clique em Continuar de novo.', $('model'));
    }
    // Lento em WebGPU e travando na CPU: avisa uma vez e deixa passar.
    if (c.engine === 'local' && /large-v3-turbo/.test(c.model) && !avisouTurbo) {
      avisouTurbo = true;
      if (c.device === 'wasm') {
        return aviso('Aviso: na CPU o large-v3-turbo usa o encoder fp32 de 2,4 GB e trava na criação da ' +
          'sessão, medido aqui: baixa tudo e congela com o runtime de 32 bits no teto de 4 GB.\n\n' +
          'Em WebGPU ele agora carrega em fp16 (1,6 GB). Troque o backend, ou clique em Continuar de novo ' +
          'para tentar na CPU mesmo assim.', $('model'));
      }
      return aviso('Aviso: o large-v3-turbo em WebGPU baixa 1,6 GB, exige placa com suporte a fp16 e é lento. ' +
        'Num laptop de vídeo integrado, levou cerca de 3 minutos para cada minuto de áudio. Em placa ' +
        'dedicada deve ser mais rápido, mas isso ainda não foi medido.\n\n' +
        'Se o texto sair vazio ou degradado, volte para o small. Para continuar ' +
        'com o turbo, clique em Continuar de novo.', $('model'));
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
  document.querySelector(`input[name="engine"][value="${S.engine}"]`).checked = true;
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
  $('nspk').disabled = !S.diar;
  $('diarHelp').textContent = 'O pyannote separa as vozes neste dispositivo. Desative para evitar o download e o processamento local da diarização.' +
    (S.engine === 'greenpt' ? ' Se a separação local falhar, o app usa os falantes identificados pelo GreenPT. É ela também que descobre os trechos que o GreenPT pulou.' : '');
  if (!local) {
    const r = REMOTOS[S.engine];
    $('keyLabel').textContent = 'Chave de API do ' + r.nome;
    $('keyLink').href = r.conta;
    $('remoteNote').textContent = r.aviso;
    $('h-azure').hidden = S.engine !== 'azure';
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
let backendWhisper = null;
document.querySelector('section[data-step="2"]').addEventListener('input', e => {
  if (e.target.id === 'apiKey') return;
  const anterior = S.model;
  captureCfg();
  // O TAGARELA começa em WASM: na Iris Xe ele levou 42s contra 50s em WebGPU, com o mesmo
  // texto. Ao voltar para o Whisper, vale o backend de antes. A escolha manual continua valendo.
  if (e.target.id === 'model' && (anterior === TAGARELA) !== (S.model === TAGARELA)) {
    if (S.model === TAGARELA) { backendWhisper = S.device; S.device = 'wasm'; }
    else S.device = backendWhisper ?? sugerirCfg().device;
  }
  save();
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

// As regras vêm das medições registradas em docs/NOTAS-TECNICAS.md: WASM mesmo com
// placa, porque em áudio limpo o small pulou frases em WebGPU e não pulou na CPU; o
// medium nunca é sugerido porque perde blocos de texto; o turbo só aparece como
// experimento quando a placa declara shader-f16, que o par fp16+fp16 dele exige.
function sugerirCfg() {
  const semGpu = !SPECS.gpu || SPECS.fallback;
  const s = {
    device: 'wasm',
    model: semGpu ? 'onnx-community/whisper-base_timestamped' : WHISPER_SMALL,
    notas: [],
  };
  if (!SPECS.gpu) s.notas.push('Sem WebGPU a transcrição roda na CPU, então modelo pequeno.');
  else if (SPECS.fallback) s.notas.push('O WebGPU daqui é emulado em software, mais lento que a própria CPU, então vale o mesmo que não ter placa: modelo pequeno em WASM.');
  else {
    s.notas.push('Nos testes com áudio limpo, o small pulou frases inteiras na placa de vídeo e não pulou na CPU. A placa costuma ser mais rápida. Com ruído ou falas sobrepostas, os dois perderam trechos.');
    if (SPECS.f16) s.notas.push('A placa declara fp16, então o large-v3-turbo (1,6 GB) é um experimento possível, ' +
      'mas lento: cerca de 3 minutos para cada minuto de áudio em vídeo integrado.' +
      (SPECS.ram != null && SPECS.ram < 8 ? ' Com pouca memória o carregamento pode falhar.' : ''));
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
    $('h-gpu').innerHTML = `<span class="warn">${msg}</span> A transcrição vai rodar em WASM (CPU).`;
    $('device').querySelector('option[value=webgpu]').disabled = true;
    if (S.device === 'webgpu') { S.device = 'wasm'; $('device').value = 'wasm'; save(); }
  };
  if (!SPECS.gpu) cai(navigator.gpu ? 'WebGPU sem adaptador de vídeo.' : 'WebGPU indisponível neste navegador.');
  else if (SPECS.fallback) cai('WebGPU presente, mas emulado em software, sem placa de vídeo utilizável.');
  renderSugestao();
})();

// ---- worker ------------------------------------------------------------------
const COMPUTE_URL = new URL('compute.js', document.currentScript.src).href;
let worker = null, modo = '';                      // 'worker módulo' | 'worker clássico' | 'página'
let enviarAoCompute = null, computeReady;

let running = false, lastTurns = null, lastSecs = 0, result = null, names = {}, memWorker = '';
let resultRecording = null, resultLabel = '';
// Separação de falantes refeita na tela. `separavel` diz se o worker ainda tem as vozes.
let separavel = false, refazendo = false, nspkAtual = 0, correcoes = [], cores = new Map();
let correcaoNova = false;                          // há correção que as outras falas ainda não levaram em conta
let editando = null;                               // { de, frases }: a fala aberta e as frases marcadas nela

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

// Scripts clássicos podem ser carregados de arquivos vizinhos em file://.
function carregarScript(arquivo) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL(arquivo, COMPUTE_URL).href;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Não foi possível carregar assets/' + arquivo
      + '. Mantenha a pasta assets ao lado do index.html.'));
    document.head.appendChild(s);
  });
}

async function usarPagina() {
  await Promise.all(['transcription.js', 'diarization.js'].map(carregarScript));
  self.__canal = {
    enviar: msg => aoReceber({ data: msg }),
    receber: cb => { enviarAoCompute = cb; },
  };
  try {
    await carregarScript('compute.js');
    if (!enviarAoCompute) throw new Error('Não foi possível iniciar o processamento de áudio.');
    modo = 'página';
  } finally {
    delete self.__canal;
  }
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
    terminou();
    return semVozes();
  }
  log('Worker sem mensagem costuma ser o navegador matando a thread por falta de memória.', 'warn');
  reiniciarWorker();
}
async function reiniciarWorker() {
  try { worker.terminate(); } catch {}
  computeReady = iniciarCompute();
  const pronto = await computeReady;
  terminou();
  semVozes();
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
  else if (d.t === 'prog' && refazendo) $('falantes-status').textContent = d.label + (d.detalhe ? ': ' + d.detalhe : '');
  else if (d.t === 'prog') progress(d.canal, d.label, d.pct, d.detalhe);
  else if (d.t === 'log') log(d.m, d.cls);
  else if (d.t === 'live') $('live').textContent = d.text;
  else if (d.t === 'erro') { progress('asr', 'Erro', 0); log(d.m, 'err'); terminou(); }
  else if (d.t === 'falantes') falantesRefeitos(d);
  else if (d.t === 'ok') {
    const c = cfg();
    if (d.tDiar) learnRate('diar', d.duration, d.tDiar);
    if (d.tAsr) learnRate(rateKey('asr', c), d.duration, d.tAsr);
    separavel = !!d.separavel; nspkAtual = c.nspk;
    correcoes = []; correcaoNova = false; editando = null; cores = new Map(); $('falantes-status').textContent = '';
    names = Object.create(null); lastTurns = d.turns; lastSecs = d.secs; lastCobertura = d.cobertura ?? 1;
    resultRecording = { blob: sourceBlob, name: audioName, duration: d.duration };
    resultLabel = nomeCurto(c);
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
function terminou() { running = refazendo = false; $('run').disabled = !enviarAoCompute; }
// Áudio novo ou worker reiniciado: o texto continua na tela, mas a separação não pode mais ser refeita.
function semVozes() { separavel = false; if (lastTurns) render(); }

// ---- passo 3: entrada de áudio -----------------------------------------------
let audioDur = 0, audioName = '', sourceBlob = null;
let carga = 0;                                     // só o carregamento mais recente pode valer

function decodeFail(err) {
  audioDur = 0; audioName = ''; sourceBlob = null;
  $('to4').disabled = true;
  $('fileinfo').innerHTML = `<span class="err">Não foi possível ler o áudio deste arquivo, por formato não suportado ou arquivo corrompido. (${esc(err.message)})</span>`;
}
async function decode(blob, name) {
  if (running) return;
  const id = ++carga;
  $('to4').disabled = true;
  audioDur = 0;
  if (!(await computeReady) || !enviarAoCompute || id !== carga) return;
  $('fileinfo').textContent = 'Decodificando…';
  const ctx = new AudioContext({ sampleRate: SR });   // Web Audio só existe na thread principal
  let buf;
  try { buf = await ctx.decodeAudioData(await blob.arrayBuffer()); }
  catch (e) { if (id !== carga) return; throw e; }
  finally { ctx.close(); }
  if (id !== carga) return;
  // Transfere o PCM em vez de clonar: numa reunião de 38 min são 144 MB, e manter uma
  // cópia aqui só para poder reenviar depois de uma falha custava esse tanto o tempo
  // todo. Para recuperar, o worker recriado recebe o áudio de uma nova decodificação
  // a partir do blob original, que é pequeno.
  const pcm = new Float32Array(buf.getChannelData(0));
  // Média dos canais. Gravador com um microfone por pessoa põe cada voz num canal, e
  // ficar só com o primeiro apagava a outra.
  const nc = buf.numberOfChannels;
  for (let k = 1; k < nc; k++) { const ch = buf.getChannelData(k); for (let i = 0; i < pcm.length; i++) pcm[i] += ch[i]; }
  if (nc > 1) for (let i = 0; i < pcm.length; i++) pcm[i] /= nc;
  audioDur = pcm.length / SR; audioName = name; sourceBlob = blob;
  enviarAoCompute({ t: 'audio', pcm }, [pcm.buffer]);
  semVozes();
  $('to4').disabled = false;
  $('fileinfo').innerHTML = `<b>${esc(name)}</b> · ${fmtDur(audioDur)} de áudio · ${MB(blob.size)}`;
  renderHist();                                    // já mostra execuções anteriores deste arquivo
  // Uma URL lenta pode terminar com a pessoa já na confirmação. Redesenhar mostra o
  // arquivo novo e desmarca a autorização, que tinha sido dada para o anterior.
  if (passo === 4) renderEst();
  if (passo === 5) renderResumo();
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
  const id = ++carga;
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
        if (id !== carga) return void reader.cancel();
        parts.push(value); got += value.length;
        $('fileinfo').textContent = `Baixando… ${MB(got)} / ${MB(total)}`; }
      blob = new Blob(parts, { type: (res.headers.get('content-type') ?? '').split(';')[0] });
    } else blob = await res.blob();
    let name = decodeURIComponent(new URL(u, location.href).pathname.split('/').pop() || '') || 'audio-url';
    if (!/\.[a-z0-9]{2,4}$/i.test(name)) name += EXT_BY_MIME[blob.type] ?? '';
    if (id !== carga) return;
    await decode(blob, name).catch(decodeFail);
  } catch (e) {
    if (id !== carga) return;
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
    // O Safari grava em MP4, e a extensão vai para a mídia dentro do QDPX.
    await decode(new Blob(chunks, { type: mime }), 'gravacao' + (EXT_BY_MIME[mime.split(';')[0]] ?? '.webm')).catch(decodeFail);
  };
  recorder.start(); $('rec').textContent = '■ Parar gravação';
};

// ---- passo 4: estimativa ------------------------------------------------------
function estimar() {
  const c = cfg(), dur = audioDur;
  const partes = [];
  let algumChute = false;
  let tDiar = 0, tAsr = 0;
  if (c.diar) {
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
// GreenPT e OpenRouter descontam de saldo comprado antes. No Azure a conta chega depois, então o
// alerta aparece junto do valor, na estimativa e na confirmação.
function custoEstimado(c, dur) {
  const remoto = REMOTOS[c.engine];
  if (!remoto) return 'R$ 0,00';
  if (!remoto.porHora) return 'Variável por provedor. <a target="_blank" rel="noreferrer" href="https://openrouter.ai/openai/whisper-large-v3-turbo">Consultar tarifas em US$</a>';
  const [moeda, porHora] = remoto.porHora(c);
  return `≈ ${moeda} ${(porHora * dur / 3600).toFixed(4).replace('.', ',')} (${moeda} ${String(porHora).replace('.', ',')}/h)`;
}
const alertaCobranca = c => REMOTOS[c.engine]?.cobranca ? `<p class="kv warn destaque"><b>Cuidado com a fatura.</b> ${esc(REMOTOS[c.engine].cobranca)} <b>${esc(REMOTOS[c.engine].credito)}</b> Confira no portal se a sua conta ainda tem crédito.</p>` : '';
function renderEst() {
  const { dur, partes, total, algumChute, c, paralelo } = estimar();
  const nomeMotor = nomeCurto(c);
  const remoto = REMOTOS[c.engine];
  const semHistorico = (remoto || c.tagarela) && !rateOf('asr', c).aprendida;
  $('est').innerHTML = `
    <p class="kv">Motor: <b>${esc(nomeMotor)}</b> · 1 arquivo · ${fmtDur(dur)} de áudio</p>
    <p class="kv"><b>Tempo estimado:</b> ${semHistorico ? 'Disponível após a primeira execução' : fmtDur(total)}</p>
    <p class="kv"><b>Custo estimado:</b> ${custoEstimado(c, dur)}</p>
    ${alertaCobranca(c)}
    <p class="help">${remoto ? 'Tempo e preço dependem do serviço e da conexão. Uma nova tentativa pode gerar outra cobrança.' +
      (c.engine === 'greenpt' && c.diar ? ' Se o GreenPT pular trechos com voz, o app reenvia só esses trechos, uma vez. Isso soma no máximo 25% ao custo, ou 1 minuto em áudios curtos.' : '') :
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
    <p class="kv"><b>Diarização:</b> ${c.diar ? (c.nspk === 1 ? 'ligada, <b>1 falante: o áudio inteiro ficará com a mesma pessoa</b>' : c.nspk ? `ligada, ${c.nspk} falantes` : 'ligada, número de falantes automático') : 'desligada'}</p>
    ${c.engine !== 'local' ? `<p class="kv"><b>Custo estimado:</b> ${custoEstimado(c, audioDur)}</p>
      ${alertaCobranca(c)}<p class="kv warn">${esc(REMOTOS[c.engine].aviso)}</p>
      <label class="chk"><input type="checkbox" id="consent"> ${esc(REMOTOS[c.engine].consentimento)}</label>` : ''}`;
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
  running = true; separavel = false;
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
  gravar(LSH, HIST);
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
$('limparHist').onclick = () => { HIST = []; try { localStorage.removeItem(LSH); } catch {} $('hist').hidden = true; };

// ---- resultado ------------------------------------------------------------------
const disp = s => s == null ? '—' : (names[s] ?? String(s).replace(/^SPEAKER[_ ]?/, 'Locutor '));

function render() {
  const turns = lastTurns;
  const spks = [...new Set(turns.map(t => t.speaker).filter(s => s != null))];
  const palavras = turns.reduce((a, t) => a + (t.text.trim() ? t.text.trim().split(/\s+/).length : 0), 0);
  $('stats').textContent = `${turns.length} turno(s)` + (spks.length ? ` · ${spks.length} locutor(es)` : '') +
    ` · ${palavras} palavras`;
  // Dados da execução, e não da tela: renomear um falante redesenha a ficha depois de a
  // pessoa já ter trocado o modelo ou carregado outro áudio.
  const { duration } = resultRecording;
  $('ficha').innerHTML =
    `<b>Levou ${fmtDur(lastSecs)}</b> para ${fmtDur(duration)} de áudio, ${(duration / lastSecs).toFixed(1)}× tempo real` +
    ` · ${esc(resultLabel)}` +
    ` · cobertura <b style="color:${lastCobertura < 0.9 ? 'var(--warn)' : 'inherit'}">${(lastCobertura * 100).toFixed(0)}%</b>` +
    (modo !== 'worker módulo' ? ` · modo ${esc(modo)}` : '');
  // A cor é da pessoa, e não da ordem na tela: refazer a separação não troca as cores de quem ficou.
  for (const s of spks) if (!cores.has(s)) cores.set(s, SPK_COLORS[cores.size % SPK_COLORS.length]);
  const corrigida = t => correcoes.some(c => c.de >= t.de && c.ate <= t.ate);
  $('turns').innerHTML = turns.map(t => `
    <div class="turn">
      <div>
        ${t.speaker != null ? `<button class="spk" data-spk="${esc(t.speaker)}" data-de="${t.de}" title="Renomear ou corrigir quem fala"
            aria-expanded="${editando?.de === t.de}" style="color:${cores.get(t.speaker)}">${esc(disp(t.speaker))}</button>` : ''}
        <div class="ts">${fmt(t.start)}–${fmt(t.end)}</div>
        ${corrigida(t) ? '<div class="ts">corrigida</div>' : ''}
      </div>
      <div>${editando?.de === t.de ? editorDe(t, spks) : esc(t.text)}</div>
    </div>`).join('');
  renderFalantes(spks);
  $('out').hidden = false;
}

// ---- falantes: renomear, corrigir e refazer ------------------------------------
const editorDe = (t, spks) => (t.frases.length > 1 ? t.frases.map((f, i) =>
    `<span class="frase" role="button" tabindex="0" data-f="${i}" aria-pressed="${editando.frases.has(i)}">${esc(f.text.trim())}</span>`).join(' ')
  : esc(t.text)) + `
  <div class="editor">
    <div class="kv"><b>Nome de ${esc(disp(t.speaker))} em toda a transcrição</b></div>
    <div class="row"><input type="text" id="editor-nome" value="${esc(disp(t.speaker))}" aria-label="Nome do falante" autocomplete="off">
      <button data-acao="nome">Salvar nome</button></div>
    <div class="kv"><b>${editando.frases.size ? 'De quem são as frases marcadas?' : 'Esta fala é de outra pessoa?'}</b>
      ${t.frases.length > 1 && !editando.frases.size ? 'Se for só uma parte, clique antes nas frases dela.' : ''}</div>
    <div class="row">${spks.filter(s => s !== t.speaker).map(s =>
      `<button class="ghost" data-acao="pessoa" data-id="${esc(s)}" style="color:${cores.get(s)}">${esc(disp(s))}</button>`).join('')}
      <button class="ghost" data-acao="nova">Alguém que não está na lista</button>
      <button class="link" data-acao="fechar">Fechar</button></div>
  </div>`;

function renderFalantes(spks) {
  $('falantes').hidden = !separavel;
  if (!separavel) return;
  const opcoes = [0, 2, 3, 4, 5, 6];
  if (!opcoes.includes(nspkAtual)) opcoes.push(nspkAtual);
  $('falantes-opcoes').innerHTML = opcoes.sort((a, b) => a - b).map(n =>
    `<button class="ghost" data-n="${n}" aria-pressed="${n === nspkAtual}">${n || 'Automático'}</button>`).join('');
  // Quanto cada um falou é o jeito mais rápido de ver se a separação faz sentido.
  const tempo = s => lastTurns.reduce((a, t) => a + (t.speaker === s ? t.end - t.start : 0), 0);
  const total = spks.reduce((a, s) => a + tempo(s), 0) || 1;
  $('falantes-tempo').innerHTML = spks.map(s =>
    `<b style="color:${cores.get(s)}">${esc(disp(s))}</b> ${(tempo(s) / total * 100).toFixed(0)}% da fala`).join(' · ');
  $('falantes-correcoes').hidden = !correcoes.length;
  $('falantes-refazer').hidden = !correcaoNova;
  $('falantes-refazer').textContent = correcoes.length === 1
    ? 'Refazer as outras falas com esta correção' : `Refazer as outras falas com as ${correcoes.length} correções`;
  document.querySelectorAll('#falantes button').forEach(b => { b.disabled = refazendo; });
}

function refazerFalantes(n) {
  if (running || !separavel) return;
  running = refazendo = true; nspkAtual = n; editando = null;
  $('run').disabled = true;
  $('falantes-status').textContent = 'Refazendo a separação.';
  render();
  enviarAoCompute({ t: 'falantes', nspk: n, fixas: correcoes });
}
function falantesRefeitos(d) {
  terminou();
  correcaoNova &&= !!d.erro;
  if (d.erro) {
    $('falantes-status').textContent = 'Não foi possível refazer a separação. ' + d.erro;
    return render();
  }
  lastTurns = d.turns; result = { ...result, turns: d.turns };
  const achados = new Set(d.turns.map(t => t.speaker)).size;
  $('falantes-status').textContent = `Separação refeita com ${achados} falante(s).`
    + (nspkAtual && achados < nspkAtual ? ` Você pediu ${nspkAtual}, mas as vozes não se dividem em mais grupos.` : '')
    + (nspkAtual && achados > nspkAtual ? ` São mais que os ${nspkAtual} pedidos por causa das suas correções.` : '');
  render();
}

// Uma fala corrigida fica com quem a pessoa apontou, mesmo quando a separação é refeita.
// Com frases marcadas, só elas mudam, e o turno se divide em volta delas.
function corrigirFala(t, quem) {
  const partes = [];
  t.frases.forEach((f, i) => {
    const speaker = !editando.frases.size || editando.frases.has(i) ? quem : t.speaker, u = partes.at(-1);
    if (u?.speaker === speaker) u.frases.push(f); else partes.push({ speaker, frases: [f] });
  });
  for (const p of partes) {
    p.de = p.frases[0].de; p.ate = p.frases.at(-1).ate;
    p.start = p.frases[0].start; p.end = Math.max(...p.frases.map(f => f.end));
    p.text = p.frases.map(f => f.text).join('').trimStart();
    if (p.speaker !== quem) continue;
    correcoes = correcoes.flatMap(c => c.ate < p.de || c.de > p.ate ? [c] : [
      ...(c.de < p.de ? [{ ...c, ate: p.de - 1, end: p.start }] : []),
      ...(c.ate > p.ate ? [{ ...c, de: p.ate + 1, start: p.end }] : []),
    ]);
    correcoes.push({ de: p.de, ate: p.ate, start: p.start, end: p.end, speaker: quem });
  }
  lastTurns.splice(lastTurns.indexOf(t), 1, ...partes);
  correcaoNova = true;
  $('falantes-status').textContent = '';
}

$('turns').onclick = e => {
  const el = e.target.closest('.spk'), acao = e.target.closest('[data-acao]')?.dataset.acao, frase = e.target.closest('.frase');
  if (running) return;
  if (frase) {
    const i = +frase.dataset.f;
    if (!editando.frases.delete(i)) editando.frases.add(i);
    render();
    return document.querySelector(`.frase[data-f="${i}"]`).focus();
  }
  if (!el && !acao) return;
  const de = el ? +el.dataset.de : editando.de, t = lastTurns.find(t => t.de === de);
  if (el) editando = editando?.de === de ? null : { de, frases: new Set() };
  else {
    if (acao === 'nome') { const v = $('editor-nome').value.trim(); if (v) names[t.speaker] = v; }
    if (acao === 'pessoa') corrigirFala(t, e.target.closest('[data-id]').dataset.id);
    if (acao === 'nova') corrigirFala(t, 'SPEAKER_' + (1 + Math.max(...[...cores.keys()].map(s => +s.match(/\d+/)?.[0] || 0))));
    editando = null;
  }
  render();
  if (editando) $('editor-nome').select();
  else document.querySelector(`.spk[data-de="${de}"]`)?.focus();
};
$('turns').onkeydown = e => {
  if (!editando) return;
  const { de } = editando;
  if (e.target.matches('.frase') && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.target.click(); }
  else if (e.key === 'Enter' && e.target.id === 'editor-nome') document.querySelector('[data-acao=nome]').click();
  else if (e.key === 'Escape') { editando = null; render(); document.querySelector(`.spk[data-de="${de}"]`)?.focus(); }
};
$('falantes-opcoes').onclick = e => { const b = e.target.closest('[data-n]'); if (b) refazerFalantes(+b.dataset.n); };
$('falantes-refazer').onclick = () => refazerFalantes(nspkAtual);
$('falantes-descartar').onclick = () => { correcoes = []; refazerFalantes(nspkAtual); };

self.configurarExportacao({
  $, fmt, fmtDur,
  getResult: () => resultRecording && lastTurns ? {
    recording: resultRecording, turns: lastTurns, result, names, disp,
    modelLabel: resultLabel, seconds: lastSecs, coverage: lastCobertura, mode: modo,
    includeTime: $('export-time').checked, censor: $('qualilab-redact').checked,
  } : null,
});

// ---- init ---------------------------------------------------------------------

marcarEngine(); syncCfg(); irPara(1);
// Ao voltar pelo histórico, o navegador restaura o rádio depois deste script e a tela
// mostrava um modo marcado e outro valendo.
addEventListener('pageshow', marcarEngine);
computeReady = iniciarCompute().then(pronto => {
  $('run').disabled = !pronto;
  return pronto;
});
})();
