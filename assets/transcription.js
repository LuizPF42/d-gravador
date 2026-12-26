'use strict';

self.criarTranscricao = ({ SR, lib, mkProgress, log, prog, live, fmt, fmtDur, memoria }) => {
  let asr = null, asrKey = '';

  async function loadTagarela(c) {
    const cdn = 'https://cdn.jsdelivr.net/npm/';
    prog('asr', 'Carregando TAGARELA', null, 'Até 673 MB no primeiro uso');
    const { fromUrls, getModelFile } = await import(cdn + 'parakeet.js@1.4.4/+esm');
    // getModelFile guarda os arquivos no IndexedDB. Entregar a URL direto ao runtime deixa
    // o reaproveitamento para o cache HTTP, que no Chromium recusa arquivo deste tamanho:
    // medido com 650 MB, o download se repetia a cada abertura da página.
    const pc = mkProgress('asr');
    const baixar = arquivo => getModelFile(c.model, arquivo, {
      revision: '6235416f71c11eeaf81c534c9a78b1ebd38ecdb9',
      progress: p => pc({ status: 'progress', ...p }),
    });
    const encoderUrl = await baixar('encoder-model.int8.onnx');
    const decoderUrl = await baixar('decoder_joint-model.int8.onnx');
    const tokenizerUrl = await baixar('vocab.txt');
    const preprocessorUrl = await baixar('nemo128.onnx');
    prog('asr', 'Carregando TAGARELA', null, 'Preparando o modelo');
    let model;
    try {
      model = await fromUrls({
        encoderUrl, decoderUrl, tokenizerUrl, preprocessorUrl,
        preprocessorBackend: 'onnx',
        backend: c.device === 'webgpu' ? 'webgpu-hybrid' : 'wasm',
        cpuThreads: crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1,
        wasmPaths: cdn + 'onnxruntime-web@1.24.1/dist/',
      });
    } finally {
      // O preprocessador fica: a biblioteca pode recriar a sessão dele no primeiro uso.
      for (const url of [encoderUrl, decoderUrl, tokenizerUrl]) URL.revokeObjectURL(url);
    }
    return {
      transcribe: pcm => model.transcribeLongAudio(pcm, SR, {
        returnTimestamps: 'word', chunkLengthS: 40, enableProfiling: false,
      }),
      dispose: () => Promise.allSettled([
        model.encoderSession.release(), model.joinerSession.release(),
        model.preprocessor?.session?.release(),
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

  // ---- ASR local ---------------------------------------------------------------
  // O pipeline aplica o stride dos dois lados: avanço real da janela = 30 − 2×5 = 20s.
  const CHUNK_S = 30, STRIDE_S = 5, STEP_S = CHUNK_S - 2 * STRIDE_S;

  async function localTranscribe(audio, c) {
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
  function pcmToWav(f32, ganho = 1) {
    const n = f32.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) { const s = Math.max(-1, Math.min(1, f32[i] * ganho)); v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
    return new Blob([buf], { type: 'audio/wav' });
  }

  async function enviarAudio(url, headers, body, signal) {
    const resposta = await fetch(url, {
      method: 'POST', signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', headers, body
    });
    if (!resposta.ok) throw new ApiError(resposta.status,
      resposta.status === 402 ? 'Saldo insuficiente.' : 'O provedor recusou a transcrição.');
    const json = await resposta.json();
    if (json.error) throw new Error('O provedor não conseguiu transcrever o áudio.');
    return json;
  }

  // O GreenPT quase não ouve gravação baixa: medido em 25/12/2026, o mesmo trecho com a fala a
  // -67 dBFS voltou sem 91% das palavras, e com volume normal, sem 8%. A fala é medida pelas
  // janelas mais altas, e o pico das 0,5% mais altas segura o ganho para ela não distorcer.
  // Gravação em volume normal (-21 a -25 dBFS nos testes) segue como está.
  const VOLUME_BAIXO = -35, VOLUME_ALVO = -20, SEM_SOM = -80;   // dBFS
  const amplitude = db => 10 ** (db / 20);
  function ganhoDeVolume(pcm) {
    const passo = SR / 10, niveis = [], picos = [];
    for (let i = 0; i + passo <= pcm.length; i += passo) {
      let e = 0, p = 0;
      for (let k = i; k < i + passo; k++) { e += pcm[k] ** 2; p = Math.max(p, Math.abs(pcm[k])); }
      niveis.push(Math.sqrt(e / passo)); picos.push(p);
    }
    const quantil = (l, q) => l.sort((a, b) => a - b)[Math.floor((l.length - 1) * q)] ?? 0;
    const fala = quantil(niveis, 0.95);
    if (fala < amplitude(SEM_SOM) || fala >= amplitude(VOLUME_BAIXO)) return 1;
    return Math.max(1, Math.min(amplitude(VOLUME_ALVO) / fala, 1 / quantil(picos, 0.995)));
  }

  async function pedirGreenPT(wav, c, diar) {
    const url = new URL('https://api.greenpt.ai/v1/listen');
    url.search = new URLSearchParams({ model: c.model, language: c.lang || 'multi', punctuate: 'true' });
    // Os falantes do serviço são a reserva para quando a diarização local falha.
    if (diar) url.searchParams.set('diarize_model', 'v2');
    // Só as amostras de áudio, sem nome, vídeo ou metadados do arquivo original.
    const j = await enviarAudio(url, { Authorization: 'Token ' + c.key, 'Content-Type': 'audio/wav' }, wav);
    const alt = j.results?.channels?.[0]?.alternatives?.[0];
    if (typeof alt?.transcript !== 'string') throw new Error('Resposta inesperada do GreenPT.');
    // Alguns resultados trazem pontuação apenas na transcrição completa.
    const tokens = alt.transcript.trim().split(/\s+/);
    const alinhado = tokens.length === alt.words?.length;
    const words = (alt.words ?? []).map((w, i) => ({
      text: ' ' + (w.punctuated_word || (alinhado && tokens[i]) || w.word || '').trim(),
      timestamp: [w.start, w.end],
      speaker: diar && Number.isInteger(w.speaker) ? 'SPEAKER_' + (w.speaker + 1) : null
    }));
    return { words, text: alt.transcript };
  }

  async function greenPT(audio, c) {
    prog('asr', 'Transcrevendo com GreenPT', 5);
    const ganho = ganhoDeVolume(audio);
    if (ganho > 1) log(`O volume da gravação está muito baixo. A cópia enviada ao GreenPT foi amplificada em ${(20 * Math.log10(ganho)).toFixed(0)} dB, e o seu arquivo não muda.`);
    return pedirGreenPT(pcmToWav(audio, ganho), c, c.diar);
  }

  // Endereço da região, e não o do recurso: chave de outra região é recusada, então o áudio só é
  // transcrito no Brasil.
  const AZURE_URL = 'https://brazilsouth.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15';
  const AZURE_IDIOMAS = { pt: 'pt-BR', en: 'en-US', es: 'es-MX', fr: 'fr-FR', de: 'de-DE', it: 'it-IT' };
  // A referência da API limita o pedido a 2 horas e 250 MB. Em WAV, 1h50 ocupa 211 MB.
  const AZURE_MAX_S = 110 * 60;
  async function pedirAzure(wav, c, signal) {
    const form = new FormData();
    form.append('audio', wav, 'audio.wav');
    form.append('definition', JSON.stringify({
      locales: c.lang ? [AZURE_IDIOMAS[c.lang]] : [],   // lista vazia: modelo multilíngue
      profanityFilterMode: 'None',                      // o padrão troca palavrões por asteriscos
    }));
    const j = await enviarAudio(AZURE_URL, { 'Ocp-Apim-Subscription-Key': c.key }, form, signal);
    if (!Array.isArray(j.phrases)) throw new Error('Resposta inesperada do Azure.');
    const item = w => ({ text: ' ' + (w.text ?? '').trim(),
      timestamp: [w.offsetMilliseconds / 1000, (w.offsetMilliseconds + w.durationMilliseconds) / 1000] });
    return {
      words: j.phrases.flatMap(f => (f.words?.length ? f.words : [f]).map(item)),
      text: (j.combinedPhrases ?? j.phrases).map(f => f.text).join(' ').trim(),
    };
  }

  async function azure(audio, c, signal) {
    const words = [], textos = [];
    for (let i = 0; i < audio.length;) {
      const fim = fimTrecho(audio, i, AZURE_MAX_S), t = i / SR;
      prog('asr', 'Transcrevendo com Azure', Math.max(5, 100 * i / audio.length));
      const r = await pedirAzure(pcmToWav(audio.subarray(i, fim)), c, signal);
      textos.push(r.text);
      words.push(...r.words.map(w => ({ ...w, timestamp: w.timestamp.map(x => x + t) })));
      i = fim;
    }
    return { words, text: textos.join(' ').trim() };
  }

  // O GreenPT pula frases inteiras sem avisar, mais em áudio com ruído e eco. Os trechos em que a
  // separação de falantes ouviu voz e não veio palavra voltam ao serviço num pedido só, um atrás
  // do outro. Medido em 25/12/2026 em 1 hora de áudio: as palavras que faltam caem de 7,1% para
  // 4,1%, com 217 s reenviados. Cada trecho é reenviado uma vez, até o teto de custo.
  const PULADO_MIN = 2.5, MARGEM = 1, SILENCIO = 1;  // segundos
  const TETO_REENVIO = 0.25, TETO_MIN = 60;          // parcela da duração, com piso em segundos
  async function recuperarPulados(audio, c, words, pulados) {
    const dur = audio.length / SR, blocos = [];
    let saldo = Math.max(TETO_MIN, dur * TETO_REENVIO);
    for (const p of pulados.filter(p => p.fala >= PULADO_MIN).sort((a, b) => b.fala - a.fala)) {
      const antes = words.filter(w => w.timestamp[0] <= p.start).slice(-6);
      const depois = words.filter(w => w.timestamp[0] >= p.end).slice(0, 6);
      // A última palavra pode vir esticada por cima do buraco, então ela conta até 1 s.
      const [s, e] = antes.at(-1)?.timestamp ?? [0, 0];
      const ini = Math.min(e, s + 1), a = Math.max(0, ini - MARGEM), b = Math.min(dur, p.end + MARGEM);
      if (b - a + SILENCIO > saldo) continue;
      saldo -= b - a + SILENCIO;
      blocos.push({ a, b, ini, fim: p.end, antes, depois });
    }
    if (!blocos.length) return null;
    prog('asr', 'Reenviando trechos pulados', 90, `${blocos.length} de ${fmtDur(dur)}`);
    blocos.sort((x, y) => x.a - y.a);
    let total = 0;
    for (const x of blocos) { x.t = total / SR; x.pcm = audio.subarray(Math.round(x.a * SR), Math.round(x.b * SR)); total += x.pcm.length + SILENCIO * SR; }
    const junto = new Float32Array(total);
    for (const x of blocos) {
      const ganho = ganhoDeVolume(x.pcm), o = Math.round(x.t * SR);
      for (let i = 0; i < x.pcm.length; i++) junto[o + i] = Math.max(-1, Math.min(1, x.pcm[i] * ganho));
    }
    const { words: ouvidas } = await pedirGreenPT(pcmToWav(junto), c, false);

    const chave = w => w.text.normalize('NFD').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
    const iguais = (xs, ys) => xs.length === ys.length && xs.every((x, i) => chave(x) === chave(ys[i]));
    const meio = w => (w.timestamp[0] + w.timestamp[1]) / 2;
    const novas = [];
    for (const { a, b, t, ini, fim, antes, depois } of blocos) {
      let q = ouvidas.filter(w => meio(w) >= t && meio(w) < t + b - a)
        .map(w => ({ ...w, timestamp: w.timestamp.map(x => x - t + a) }));
      // A margem repete as palavras vizinhas, e elas já estão no texto. Até duas palavras a mais
      // na ponta ainda contam como repetição.
      for (let n = Math.min(5, q.length); n > 0; n--) {
        const i = [0, 1, 2].find(i => i + n <= q.length && iguais(antes.slice(-n), q.slice(i, i + n)));
        if (i != null) { q = q.slice(i + n); break; }
      }
      for (let n = Math.min(5, q.length); n > 0; n--) {
        const i = [0, 1, 2].find(i => i + n <= q.length && iguais(depois.slice(0, n), q.slice(q.length - i - n, q.length - i)));
        if (i != null) { q = q.slice(0, q.length - i - n); break; }
      }
      const ocupado = m => [...antes, ...depois].some(({ timestamp: [s, e] }) => s <= m && m <= Math.min(e, s + 0.8));
      novas.push(...q.filter(w => meio(w) >= ini - 0.3 && meio(w) <= fim + 0.1 && !ocupado(meio(w))));
    }
    return { novas, trechos: blocos.length, segundos: total / SR,
      words: [...words, ...novas].sort((x, y) => x.timestamp[0] - y.timestamp[0]) };
  }

  // Trechos curtos evitam o limite de tempo do provedor. Prefira pausas perto do corte.
  function fimTrecho(audio, inicio, maximo = 180) {
    const teto = inicio + maximo * SR;
    if (teto >= audio.length) return audio.length;
    let menor = Infinity, fim = teto;
    for (let i = teto - 5 * SR; i < teto; i += 1600) {
      let energia = 0;
      for (let k = i; k < i + 1600; k++) energia += audio[k] ** 2;
      if (energia < menor) { menor = energia; fim = i + 800; }
    }
    return fim;
  }

  async function openRouter(audio, c, signal) {
    const turns = [], textos = [];
    for (let i = 0; i < audio.length;) {
      signal.throwIfAborted();
      const fim = fimTrecho(audio, i), offset = i / SR;
      prog('asr', 'OpenRouter · trecho ' + (textos.length + 1), 100 * i / audio.length);
      const wav = pcmToWav(audio.subarray(i, fim));
      const bytes = new Uint8Array(await wav.arrayBuffer());
      let bin = '';
      for (let k = 0; k < bytes.length; k += 16384)
        bin += String.fromCharCode(...bytes.subarray(k, k + 16384));
      const body = JSON.stringify({
        model: c.model, input_audio: { data: btoa(bin), format: 'wav' },
        ...(c.lang ? { language: c.lang } : {}),
        response_format: 'verbose_json', timestamp_granularities: ['word'],
        // Só provedores sem retenção e sem uso dos dados. Se nenhum atender, o pedido falha.
        provider: { zdr: true, data_collection: 'deny' },
      });
      const j = await enviarAudio('https://openrouter.ai/api/v1/audio/transcriptions',
        { Authorization: 'Bearer ' + c.key, 'Content-Type': 'application/json' }, body, signal);
      if (typeof j.text !== 'string') throw new Error('Resposta inesperada do OpenRouter.');
      textos.push(j.text.trim());
      const trechos = j.words?.length ? j.words : j.segments;
      if (trechos?.length) {
        // A lista de palavras costuma vir sem pontuação, que só existe no texto completo.
        const tokens = j.text.trim().split(/\s+/);
        const alinhado = trechos === j.words && tokens.length === trechos.length;
        for (const [k, t] of trechos.entries()) turns.push({
          text: ' ' + ((alinhado && tokens[k]) || t.word || t.text || '').trim(),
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

  return { loadASR, localTranscribe, greenPT, azure, recuperarPulados, openRouter, ApiError, loopScore, LOOP_MIN, dropLoops };
};
