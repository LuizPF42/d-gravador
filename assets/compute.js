(async () => {
'use strict';

if (typeof document === 'undefined') {
  await Promise.all([import('./transcription.js'), import('./diarization.js')]);
}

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

let audio = null;
// Palavras e vozes da última transcrição, para refazer a separação de falantes sem transcrever
// de novo. As vozes seguram o áudio, então um arquivo novo ou outra execução solta tudo.
let sessao = null;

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

const { loadDiarizer, diarize, buildTurns } =
  self.criarDiarizacao({ SR, lib, mkProgress, log, prog, fmt, yield_ });
const { loadASR, localTranscribe, greenPT, azure, recuperarPulados, openRouter, ApiError, loopScore, LOOP_MIN, dropLoops } =
  self.criarTranscricao({ SR, lib, mkProgress, log, prog, live, fmt, fmtDur, memoria });

function friendly(e) {
  if (e instanceof ApiError) {
    if (e.status === 401 || e.status === 403) return `Chave recusada (${e.status}). Confira o token. ${e.message}`;
    if (e.status === 404) return 'Modelo ou serviço de transcrição indisponível (404). No OpenRouter, também pode ser falta de provedor sem retenção de dados.';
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

// Junta trechos sobrepostos, para fala simultânea não contar duas vezes.
function unirTrechos(trechos) {
  const out = [];
  for (const g of [...trechos].sort((a, b) => a.start - b.start)) {
    const u = out.at(-1);
    if (u && g.start <= u.end) u.end = Math.max(u.end, g.end);
    else out.push({ start: g.start, end: g.end });
  }
  return out;
}
const somaTempo = trechos => trechos.reduce((s, t) => s + t.end - t.start, 0);
// Tempo em comum entre duas listas já unidas.
const tempoComum = (as, bs) => as.reduce((s, a) => s + bs.reduce((t, b) =>
  t + Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start)), 0), 0);

// O modelo pode pular uma frase inteira e entregar texto e palavras coerentes entre si,
// e aí a cobertura por palavras dá 100%. A diarização ouviu o áudio por conta própria:
// voz detectada por vários segundos sem nenhuma palavra começando é fala omitida.
// Medido em 21/12/2026: até 0,92s em transcrição sem erro, e de 2,0s a 8,5s onde faltou frase.
const FALA_MUDA_S = 1.8;
function falaSemPalavras(words, segments, duration) {
  // Itens com várias palavras são segmentos, e o começo deles não diz onde cada uma está.
  if (!words?.length || !segments?.length || words.some(w => /\S\s+\S/.test(w.text))) return [];
  const voz = unirTrechos(segments);
  const inicios = words.map(w => w.timestamp?.[0]).filter(t => t != null).sort((a, b) => a - b);
  const marcos = [0, ...inicios, duration], achados = [];
  for (let i = 1; i < marcos.length; i++) {
    const [a, b] = [marcos[i - 1], marcos[i]];
    const fala = tempoComum(voz, [{ start: a, end: b }]);
    if (fala >= FALA_MUDA_S) achados.push({ start: a, end: b, fala });
  }
  return achados;
}

const conferirIdioma = c => {
  if (!c.lang || c.tagarela) return 'Confira se a gravação está audível.';
  const nome = new Intl.DisplayNames('pt-BR', { type: 'language' }).of(c.lang);
  return `Confira se a gravação está mesmo em ${nome}. Se não estiver, troque o idioma no passo 2 ou use a detecção automática.`;
};

// Serviços que recebem o áudio inteiro de uma vez e marcam o tempo de cada palavra.
const umPedido = c => c.engine === 'greenpt' || c.engine === 'azure';

// Pede de novo ao GreenPT só os trechos com voz e sem palavra. O texto que já veio foi pago:
// se o reenvio falhar, ele fica como está, e os trechos aparecem no aviso do fim.
async function completar(c, res, segments, duration, contarTempo) {
  const t = performance.now();
  try {
    const r = await recuperarPulados(audio, c, res.words, falaSemPalavras(res.words, segments, duration));
    if (!r) return res;
    log(`O GreenPT pulou ${r.trechos} trecho(s) com voz. Eles foram reenviados, ${fmtDur(r.segundos)} de áudio ao todo, ` +
        `e ${r.novas.length} palavras entraram no texto.`);
    return { words: r.words, text: res.text + r.novas.map(w => w.text).join('') };
  } catch (e) {
    log(`Os trechos pulados pelo GreenPT não puderam ser reenviados. ${friendly(e)}`, 'warn');
    return res;
  } finally { contarTempo((performance.now() - t) / 1000); }
}

// ---- execução ----------------------------------------------------------------
async function run(c) {
  sessao = null;
  const envio = new AbortController();
  const t0 = performance.now(), duration = audio.length / SR;
  let tDiar = 0, tAsr = 0;
  try {
    // O pyannote roda aqui em todos os modos. O GreenPT também devolve falantes, mas juntou
    // perguntas curtas à resposta vizinha (7 turnos em vez de 10), então os dele são reserva.
    const pDiar = c.diar
      ? (async () => { await loadDiarizer(); const t = performance.now();
          const s = await diarize(audio, c.nspk, envio.signal); tDiar = (performance.now() - t) / 1000; return s; })()
      : Promise.resolve(null);
    const pAsr = (async () => {
      if (c.engine === 'local') await loadASR(c);
      const t = performance.now();
      const r = await { local: localTranscribe, greenpt: greenPT, azure, openrouter: openRouter }[c.engine](audio, c, envio.signal);
      tAsr = (performance.now() - t) / 1000;
      return r;
    })();
    // Quem falha primeiro interrompe o outro, e o motivo viaja no abort: assim o erro
    // mostrado é o original. Sem interromper a diarização, uma chave recusada só aparecia
    // depois de separar os falantes do arquivo inteiro.
    const [diarResult, asrResult] = await Promise.allSettled([
      pDiar.catch(error => {
        envio.abort(error);
        post({ t: 'prog', canal: 'diar', label: 'Separação de falantes interrompida', pct: 0 });
        throw error;
      }),
      pAsr.catch(error => { envio.abort(error); throw error; }),
    ]);
    if (asrResult.status === 'rejected') throw asrResult.reason;
    // Texto pronto não se joga fora: pode ter custado uma hora de máquina ou dinheiro.
    if (diarResult.status === 'rejected')
      log((c.engine === 'greenpt'
        ? 'A separação de falantes neste dispositivo falhou e foram usados os falantes do GreenPT. '
        : 'A separação de falantes falhou e a transcrição foi mantida sem falantes. ') + friendly(diarResult.reason), 'err');
    const segments = diarResult.value ?? null;
    let res = asrResult.value;
    if (c.engine === 'greenpt' && segments) res = await completar(c, res, segments, duration, s => { tAsr += s; });

    let turns, texto = res.text;
    if (umPedido(c) && !res.text.trim()) {
      turns = [];
      const fala = segments ? somaTempo(unirTrechos(segments)) : 0;
      log(fala >= FALA_MUDA_S
        ? `O ${c.servico} não devolveu texto, mas há ${fmtDur(fala)} de voz neste áudio. ${conferirIdioma(c)}`
        : `Nenhuma fala identificada.${segments ? '' : ' ' + conferirIdioma(c)}`, 'warn');
    } else if (res.words?.length) {
      const limpo = c.engine === 'local' && !c.tagarela ? dropLoops(res.words) : res.words;
      if (limpo.length < res.words.length)
        log(`${res.words.length - limpo.length} palavras removidas por repetição degenerada do modelo.`, 'warn');
      const t = performance.now();
      turns = await buildTurns(limpo, segments);     // com diarização, confere a voz de cada frase
      if (segments?.voz) sessao = { words: limpo, segments };
      if (segments) tDiar += (performance.now() - t) / 1000;
      texto = limpo.map(w => w.text).join('').trim() || texto;
      if (c.engine === 'greenpt' && c.diar && turns.every(t => t.speaker == null))
        log('Não foi possível identificar os falantes deste áudio.', 'warn');
    } else {
      turns = [{ speaker: null, start: 0, end: duration, text: (res.text ?? '').trim() }];
      if (segments) log('Não há marcações de tempo para separar as falas.', 'warn');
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
    // Conta as palavras dentro de cada item, porque no OpenRouter um item pode ser um
    // segmento ou um trecho inteiro, e não uma palavra.
    const nTexto = contarP(res.text), nChunks = contarP(res.words?.map(w => w.text).join(''));
    const cobPalavras = nTexto > 0 && nChunks > 0 ? Math.min(1, nChunks / nTexto) : 1;
    if (cobPalavras < 0.95)
      log(`O modelo transcreveu ${nTexto} palavras, mas só ${nChunks} vieram com marcação de tempo: ` +
          `${nTexto - nChunks} não entraram nos turnos. Isso é texto perdido, não silêncio.`, 'warn');

    // Com diarização local, só o tempo com voz entra na conta: pausa entre turnos não é
    // buraco. No OpenRouter, que devolve tempos justos, as pausas sozinhas davam 84%.
    // A folga absorve a diferença de borda entre a diarização e o transcritor.
    const FOLGA_S = 0.25;
    const voz = segments?.length ? unirTrechos(segments) : null;
    const base = voz ?? [{ start: 0, end: duration }];
    const total = somaTempo(base);
    const coberto = tempoComum(base, unirTrechos(!voz ? turns :
      turns.map(t => ({ start: t.start - FOLGA_S, end: t.end + FOLGA_S }))));
    const cobTempo = total > 0 ? Math.min(1, coberto / total) : 1;
    if (cobTempo < 0.9)
      log(`Cobertura de tempo de ${(cobTempo * 100).toFixed(0)}%: ${fmtDur(total - coberto)} ${voz ? 'de voz' : 'do áudio'} ficaram ` +
          `sem turno nenhum. ${voz ? 'Esta' : 'Pode ser silêncio, mas esta'} medida ` +
          'subestima a perda real em cerca de 3×, porque os ' +
          'turnos se esticam por cima dos buracos. Trate como piso e compare com outro modelo antes de confiar.', 'warn');

    const omitidos = falaSemPalavras(res.words, segments, duration);
    // O turno se estica por cima da frase que falta, então a voz sem texto sai da cobertura.
    const cobVoz = omitidos.length ? 1 - tempoComum(voz, omitidos) / total : 1;
    const cobertura = Math.min(cobPalavras, cobTempo, cobVoz);
    if (omitidos.length)
      log(`Há voz sem texto correspondente em ${omitidos.map(o => `${fmt(o.start)}–${fmt(o.end)}`).join(', ')}. ` +
          'O modelo pode ter pulado frases. Ouça esses trechos e compare com outro modelo.' +
          (cobVoz < 0.5 ? ' Falta mais da metade da voz. ' + conferirIdioma(c) : ''), 'warn');

    const l = loopScore(texto);
    if (l && l.r >= LOOP_MIN)
      log(`Atenção: a transcrição repetiu "${l.expr}" ${l.r} vezes seguidas, o que indica loop do modelo.` +
           (c.tagarela ? ' Compare este trecho com Whisper Small.' : c.engine === 'local'
            ? (c.device === 'webgpu' ? ' Tente de novo com o backend WASM (CPU).' : ' Compare este trecho com outro modelo.')
            : ' Tente outro modelo no provedor.'), 'warn');

    post({ t: 'ok', turns, texto, duration, secs: (performance.now() - t0) / 1000, tDiar, tAsr, cobertura, separavel: !!sessao });
  } catch (e) {
    envio.abort();
    const dica = c.engine === 'azure' && [401, 403].includes(e.status)
      ? ' Use a CHAVE 1 de um recurso de fala criado na região Brazil South, na faixa Standard S0.' : c.tagarela ? (c.device === 'webgpu' ? ' Tente executar o TAGARELA em WASM (CPU).' :
      ' Verifique se os arquivos do modelo podem ser baixados. Você também pode tentar com Whisper Small.') : '';
    post({ t: 'erro', m: friendly(e) + dica });
  }
}

// Outro número de falantes, ou falas corrigidas na tela. Nada é transcrito nem enviado.
async function refazerFalantes({ nspk, fixas }) {
  try {
    if (!sessao) throw new Error('As vozes desta transcrição já saíram da memória. Transcreva de novo para mudar a separação.');
    const { words, segments } = sessao;
    await segments.voz.separar(nspk, fixas);
    post({ t: 'falantes', turns: await buildTurns(words, segments, fixas) });
  } catch (e) { post({ t: 'falantes', erro: friendly(e) }); }
}

CANAL.receber(d => {
  if (d.t === 'audio') { audio = d.pcm; sessao = null; return; }
  if (d.t === 'falantes') { refazerFalantes(d); return; }
  if (d.t === 'run') run(d.cfg);
});
post({ t: 'pronto', memoria: memoria() });
})().catch(error => {
  // Um erro ao carregar os scripts deve alcançar a rotina de inicialização do worker.
  setTimeout(() => { throw error; }, 0);
});
