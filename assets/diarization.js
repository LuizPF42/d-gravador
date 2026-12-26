'use strict';

self.criarDiarizacao = ({ SR, lib, mkProgress, log, prog, fmt, yield_ }) => {
  let segProc = null, segModel = null, embProc = null, embModel = null;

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
  // vindo do embedding de voz e do agrupamento, como no pyannote.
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
  const MIN_CURTO = 0.3, FOLGA_CURTO = 0.1;          // resposta de uma palavra: só compara, não agrupa
  const VOZ_MAX = 10, COBERTURA_MIN = 0.75;          // voz de uma frase: teto em segundos e parcela mínima

  async function diarize(audio, nspk, signal) {
    const dur = audio.length / SR;

    // probabilidade por frame dos 3 locutores locais, no eixo de tempo global
    const nJan = Math.max(1, Math.ceil(Math.max(0, audio.length - SEG_W) / SEG_STEP) + 1);
    const nF = (nJan - 1) * SEG_KEEP + SEG_F;
    const P = [new Float32Array(nF), new Float32Array(nF), new Float32Array(nF)];
    const escrito = new Uint8Array(nF);
    const tFrame = g => (g * SEG_HOP + SEG_RF / 2) / SR;
    const gDe = t => Math.round((t * SR - SEG_RF / 2) / SEG_HOP);
    let ultimoF = -1;

    for (let w = 0; w < nJan; w++) {
      signal?.throwIfAborted();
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
      let dentro = false, ini = 0;
      for (let g = 0; g <= ultimoF; g++) {
        const pv = P[k][g];
        if (!dentro && pv > SEG_ON) { dentro = true; ini = g; }
        else if (dentro && pv < SEG_OFF) {
          dentro = false;
          lista.push({ start: tFrame(ini), end: tFrame(g), local: `SPEAKER_${k + 1}` });
        }
        if (dentro) ativo[g]++;
      }
      if (dentro) lista.push({ start: tFrame(ini), end: tFrame(ultimoF), local: `SPEAKER_${k + 1}` });
      // junta trechos colados que a oscilação partiu, dentro da MESMA coluna: aqui o
      // rótulo local já é coerente entre janelas, então não há risco de colar pessoas
      // diferentes, que era o motivo do antigo guarda por índice de janela
      const juntos = [];
      for (const s of lista) {
        const last = juntos.at(-1);
        if (last && s.start - last.end < 0.15) last.end = Math.max(last.end, s.end);
        else juntos.push(s);
      }
      porCol.push(juntos);
    }
    // Probabilidade da coluna somada no intervalo, em segundos. É o que decide a palavra
    // quando dois trechos cobrem o mesmo instante.
    porCol.forEach((lista, k) => lista.forEach(s => {
      s.forca = (a, b) => {
        let soma = 0;
        const gf = Math.min(ultimoF, gDe(Math.min(b, s.end)));
        for (let g = Math.max(0, gDe(Math.max(a, s.start))); g <= gf; g++) soma += P[k][g];
        return soma * SEG_HOP / SR;
      };
    }));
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

    const unitario = v => {
      let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1;
      for (let k = 0; k < v.length; k++) v[k] /= n;
      return v;
    };
    const vozDe = async (ini, fim) => {
      const a = Math.max(0, Math.round(ini * SR)), z = Math.min(audio.length, Math.round(fim * SR));
      const out = await embModel(await embProc(audio.subarray(a, z)));
      const t = out.embeddings ?? out.logits ?? Object.values(out)[0];
      return unitario(Float32Array.from(t.data));
    };
    const embs = [];
    for (let i = 0; i < janelas.length; i++) {
      signal?.throwIfAborted();
      const j = janelas[i];
      embs.push(await vozDe(j.mid - j.w / 2, j.mid + j.w / 2));
      if (i % 8 === 0) { prog('diar', 'Identificando vozes', 35 + i / janelas.length * 60,
        `${i} / ${janelas.length} janelas`); await yield_(); }
    }

    prog('diar', 'Agrupando locutores', 97);
    await yield_();
    const arvore = montarArvore(embs);

    // Voz de uma frase, para buildTurns. Quando as janelas já calculadas que cabem nela cobrem
    // quase tudo, a média delas serve, e metade da conta é poupada. Com cobertura baixa não
    // serve: o Whisper estica o tempo das palavras e a janela pode ser só da outra pessoa.
    // O que for calculado fica guardado, porque refazer a separação pergunta quase tudo de novo.
    const prontas = janelas.map((j, i) => ({ ini: j.mid - j.w / 2, fim: j.mid + j.w / 2, voz: embs[i] }));
    const guardadas = new Map();
    const vozGuardada = async (ini, fim) => {
      const chave = ini + '|' + fim;
      if (!guardadas.has(chave)) guardadas.set(chave, await vozDe(ini, fim));
      return guardadas.get(chave);
    };
    const daFrase = (ini, fim) => {
      const dentro = prontas.filter(j => j.ini >= ini - FOLGA_CURTO && j.fim <= fim + FOLGA_CURTO);
      const coberto = Math.max(...dentro.map(j => j.fim)) - Math.min(...dentro.map(j => j.ini));
      if (coberto >= (fim - ini) * COBERTURA_MIN)
        return unitario(dentro[0].voz.map((_, k) => dentro.reduce((s, j) => s + j.voz[k], 0)));
      const meio = (ini + fim) / 2;                  // o teto protege a memória se um item cobrir minutos
      return vozGuardada(Math.max(ini, meio - VOZ_MAX / 2), Math.min(fim, meio + VOZ_MAX / 2));
    };

    // Decide quem é quem e escreve o rótulo em cada trecho. Pode ser chamada de novo com outro
    // número de falantes ou com exemplos corrigidos na tela, [{ start, end, speaker }]: as
    // vozes e a árvore de fusões já estão prontas, e nada é transcrito outra vez.
    const conhecidas = new Map();                    // pessoa → janelas dela na última separação em que apareceu
    const separar = async (k, exemplos = []) => {
      const lab = cortar(arvore, embs, k);
      const apontadas = exemplos.map(x => janelas.flatMap((j, i) => j.mid >= x.start && j.mid <= x.end ? [i] : []));
      // Quem acabou de ser criado na tela também conta, senão um grupo novo poderia pegar o nome dele.
      const novas = new Set(exemplos.map(x => x.speaker).filter(id => !conhecidas.has(id)));
      for (const id of novas) conhecidas.set(id, new Set(exemplos.flatMap((x, n) => x.speaker === id ? apontadas[n] : [])));
      const ids = nomear(lab, conhecidas, new Set([...segs.map(s => s.label), ...exemplos.map(x => x.speaker)]));
      const presas = new Map(), avulsas = [];
      for (const [n, x] of exemplos.entries()) {
        let g = ids.indexOf(x.speaker);
        if (g < 0) g = ids.push(x.speaker) - 1;
        for (const i of apontadas[n]) presas.set(i, g);
        if (!apontadas[n].length && x.end - x.start >= MIN_CURTO)
          avulsas.push({ g, voz: await daFrase(x.start, x.end) });
      }
      if (exemplos.length) calibrar(embs, lab, presas, avulsas);
      ids.forEach((id, g) => {
        const minhas = new Set(lab.flatMap((l, i) => l === g ? [i] : []));
        if (minhas.size) conhecidas.set(id, minhas);
      });

      // cada trecho fica com o locutor que domina as suas janelas, por tempo
      const votos = segs.map(() => ({}));
      janelas.forEach((j, i) => { votos[j.si][lab[i]] = (votos[j.si][lab[i]] ?? 0) + j.w; });
      segs.forEach((s, si) => {
        const v = votos[si], ks = Object.keys(v);
        s.label = ks.length ? ids[ks.reduce((a, b) => v[a] >= v[b] ? a : b)] : null;
      });

      // Trecho curto não entra no agrupamento, mas tem voz: vai para a pessoa mais parecida.
      // Herdar o vizinho errava justamente a resposta de uma palavra, em que o vizinho é quem
      // perguntou. Medido em 22/12/2026 com 11 trechos curtos: 4 certos herdando, 10 assim.
      // Se outro trecho cobre o curto inteiro, quem fala ali é outra pessoa ("Aham").
      const comLabel = segs.filter(s => s.label);
      const centros = new Map();
      for (const { g, voz } of [...lab.map((g, i) => ({ g, voz: embs[i] })), ...avulsas]) {
        const id = ids[g];
        if (!centros.has(id)) centros.set(id, new Float32Array(voz.length));
        const c = centros.get(id);
        for (let t = 0; t < c.length; t++) c[t] += voz[t];
      }
      centros.forEach(unitario);
      for (const s of segs) {
        if (s.label || s.end - s.start < MIN_CURTO) continue;
        signal?.throwIfAborted();
        const cobre = new Set(comLabel.filter(a => a.start <= s.start && a.end >= s.end).map(a => a.label));
        const v = await vozGuardada(s.start - FOLGA_CURTO, s.end + FOLGA_CURTO);
        let melhor = null, m = -Infinity;
        for (const [id, c] of centros) {
          if (cobre.has(id) && cobre.size < centros.size) continue;
          let p = 0; for (let t = 0; t < c.length; t++) p += c[t] * v[t];
          if (p > m) { m = p; melhor = id; }
        }
        s.label = melhor;
      }
      // menor que isso não dá para comparar: herda o vizinho mais próximo
      for (const s of segs) {
        if (s.label) continue;
        let melhor = null, d = Infinity;
        for (const a of comLabel) {
          const dd = s.start > a.end ? s.start - a.end : a.start > s.end ? a.start - s.end : 0;
          if (dd < d) { d = dd; melhor = a; }
        }
        s.label = melhor?.label ?? 'SPEAKER_1';
      }
      segs.voz = { centros, daFrase, separar };
    };
    await separar(nspk);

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

  const dEuc = (a, b) => { let s = 0; for (let t = 0; t < a.length; t++) { const d = a[t] - b[t]; s += d * d; } return Math.sqrt(s); };

  // A árvore de fusões não depende do número de falantes. É a parte cara, 6 a 9 s para uma
  // hora de áudio, e guardada ela deixa a troca de 2 para 3 falantes imediata.
  function montarArvore(vs) {
    const n = vs.length;
    const minSize = Math.min(CLUST.minSize, Math.max(1, Math.round(0.1 * n)));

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
    return { fusoes, minSize };
  }

  // Grupo de cada vetor, de 0 em diante, com K grupos ou, sem K, no limiar.
  function cortar({ fusoes, minSize }, vs, forcedK) {
    const n = vs.length, dim = vs[0].length;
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

  // Corrige os grupos com as vozes que alguém apontou na tela. Quem já tinha grupo soma os
  // exemplos a ele, e quem é novo começa só pelos exemplos. Depois cada janela vai para a voz
  // com quem mais se parece, em média, até ninguém mudar de lugar. A média não é normalizada:
  // um exemplo solto tem mais ruído que um grupo grande, e normalizar os dois faria o grupo
  // grande ganhar sempre.
  function calibrar(vs, lab, presas, avulsas) {
    presas.forEach((g, i) => { lab[i] = g; });
    const total = Math.max(...lab, ...avulsas.map(x => x.g)) + 1;
    const media = lista => {
      if (!lista.length) return null;                // grupo que perdeu todas as janelas não volta
      const m = new Float64Array(vs[0].length);
      for (const v of lista) for (let t = 0; t < m.length; t++) m[t] += v[t] / lista.length;
      return m;
    };
    const perto = (a, b) => { let p = 0; for (let t = 0; t < a.length; t++) p += a[t] * b[t]; return p; };
    const perfilDe = g => media([...vs.filter((_, i) => lab[i] === g), ...avulsas.filter(x => x.g === g).map(x => x.voz)]);
    let perfis = Array.from({ length: total }, (_, g) => perfilDe(g));
    for (let volta = 0, mudou = true; mudou && volta < 20; volta++) {
      mudou = false;
      vs.forEach((v, i) => {
        if (presas.has(i)) return;
        let melhor = -Infinity, bg = lab[i];
        perfis.forEach((p, g) => { const x = p ? perto(v, p) : -Infinity; if (x > melhor) { melhor = x; bg = g; } });
        if (bg !== lab[i]) { lab[i] = bg; mudou = true; }
      });
      perfis = perfis.map((_, g) => perfilDe(g));
    }
  }

  // Dá nome aos grupos de uma nova separação. Cada grupo herda a pessoa com quem mais coincide,
  // para o nome que alguém escreveu na tela continuar na mesma voz quando o número muda. Só
  // herda quem tem a maioria das janelas em comum, de um lado ou do outro. Quem está na tela ou
  // foi apontado numa correção passa na frente de quem só existiu numa tentativa anterior.
  function nomear(lab, conhecidas, atuais) {
    const grupos = Array.from({ length: Math.max(...lab) + 1 }, () => new Set());
    lab.forEach((g, i) => grupos[g].add(i));
    const pares = [];
    grupos.forEach((meu, g) => conhecidas.forEach((dela, id) => {
      let comum = 0; for (const i of meu) if (dela.has(i)) comum++;
      if (comum * 2 > Math.min(meu.size, dela.size)) pares.push({ g, id, p: atuais.has(id) + comum / (meu.size + dela.size - comum) });
    }));
    const ids = [], usados = new Set();
    for (const { g, id } of pares.sort((a, b) => b.p - a.p))
      if (!ids[g] && !usados.has(id)) { ids[g] = id; usados.add(id); }
    let n = 1;
    return grupos.map((_, g) => {
      if (ids[g]) return ids[g];
      while (conhecidas.has('SPEAKER_' + n)) n++;
      return 'SPEAKER_' + n++;
    });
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

  // Quem fala em cada palavra é decidido por frase, em dois passos.
  //
  // 1. Pelos trechos. Cada palavra vota em quem está mais ativo naquele instante, e a frase
  //    só troca de pessoa no meio com duas palavras ou mais de evidência. Isso segura a
  //    palavra que o transcritor adianta para antes da pausa ou estica até a fala seguinte.
  // 2. Pela voz. O pyannote cola pergunta curta na fala do outro ("De quê?"), e aí o trecho
  //    está errado. O texto diz onde a frase começa e termina, então a voz dela é comparada
  //    com a de cada pessoa. Quando ela não se parece com ninguém, ou se parece com duas,
  //    fica o passo 1.
  //
  // A pontuação pode faltar, e aí o texto inteiro seria uma frase só: passando de FRASE_MAX
  // palavras, o corte é nas pausas e uma palavra já basta para trocar de pessoa.
  const FIM_FRASE = /[.?!…]["'”’»)\]]*$/;
  const TROCA_NA_FRASE = 1.5, TROCA_NA_PAUSA = 0.5;  // em palavras de evidência contrária
  const FRASE_MAX = 25, PAUSA_MIN = 0.1;             // palavras e segundos
  const VOZ_MIN = 0.3, VOZ_MARGEM = 0.1;             // semelhança cosseno mínima e folga sobre a segunda

  // Parte a lista antes de cada item em que corta(anterior, item) vale.
  function partir(itens, corta) {
    const out = [];
    itens.forEach((x, i) => {
      if (!i || corta(itens[i - 1], x)) out.push([]);
      out.at(-1).push(x);
    });
    return out;
  }

  function falantesDaFrase(frase, segments, ids, troca) {
    const fimDe = w => Math.max(w.e ?? w.s, w.s + 0.02);
    const votos = frase.map(w => {
      const f = new Map();
      for (const g of segments) if (g.start < fimDe(w) && g.end > w.s)
        f.set(g.label, (f.get(g.label) ?? 0) + g.forca(w.s, fimDe(w)));
      return f.size ? [...f].reduce((a, b) => b[1] > a[1] ? b : a)[0] : null;
    });
    if (votos.every(v => v == null)) {               // fora de todos os trechos: a borda mais próxima
      const [s, e] = [frase[0].s, fimDe(frase.at(-1))];
      const distancia = g => Math.max(g.start - e, s - g.end, 0);
      const perto = segments.reduce((a, b) => distancia(b) < distancia(a) ? b : a);
      return frase.map(() => perto.label);
    }
    let custo = ids.map(() => 0);
    const veio = votos.map(v => {
      const m = custo.indexOf(Math.min(...custo));
      const de = ids.map((_, k) => custo[k] <= custo[m] + troca ? k : m);
      custo = ids.map((id, k) => Math.min(custo[k], custo[m] + troca) + (v != null && v !== id ? 1 : 0));
      return de;
    });
    const out = [];
    for (let i = votos.length - 1, k = custo.indexOf(Math.min(...custo)); i >= 0; k = veio[i][k], i--) out[i] = ids[k];
    return out;
  }

  async function atribuirFalantes(ws, segments) {
    const ids = [...new Set(segments.map(g => g.label))], pedacos = [];
    const marcar = (frase, troca) => {
      const quem = falantesDaFrase(frase, segments, ids, troca);
      frase.forEach((w, i) => { w.speaker = quem[i]; });
      pedacos.push(...partir(frase, (a, w) => a.speaker !== w.speaker));
    };
    for (const frase of partir(ws, a => FIM_FRASE.test(a.text.trim()))) {
      if (frase.length <= FRASE_MAX) marcar(frase, TROCA_NA_FRASE);
      else for (const f of partir(frase, (a, w) => w.s - (a.e ?? a.s) >= PAUSA_MIN)) marcar(f, TROCA_NA_PAUSA);
    }

    const { centros, daFrase } = segments.voz ?? {};
    if (!(centros?.size > 1)) return;
    for (let i = 0; i < pedacos.length; i++) {
      if (i % 8 === 0) { prog('diar', 'Conferindo a voz de cada frase', i / pedacos.length * 100,
        `${i} / ${pedacos.length} frases`); await yield_(); }
      const p = pedacos[i], s = p[0].s, e = p.at(-1).e ?? s;
      if (e - s < MIN_CURTO) continue;
      const v = await daFrase(s, e);
      const [um, dois] = [...centros]
        .map(([id, c]) => ({ id, p: c.reduce((soma, x, k) => soma + x * v[k], 0) }))
        .sort((a, b) => b.p - a.p);
      if (um.p >= VOZ_MIN && um.p - dois.p >= VOZ_MARGEM) for (const w of p) w.speaker = um.id;
    }
    prog('diar', 'Diarização concluída', 100);
  }

  // Cada turno leva as suas frases, e turno e frase levam o número da primeira e da última
  // palavra em `de` e `ate`. As falas corrigidas na tela voltam em `fixas` com essa mesma
  // numeração, e nenhuma conta passa por cima delas.
  async function buildTurns(words, segments, fixas = []) {
    const { ws, semTempo, foraDeOrdem } = preencherTempos(words);
    if (semTempo) log(`${semTempo} palavras vieram sem marcação de tempo do modelo e foram posicionadas por ` +
      'interpolação. Se forem muitas, os tempos dessas partes são aproximados.', 'warn');
    if (foraDeOrdem) log(`${foraDeOrdem} palavras vieram com o tempo fora de ordem e foram realinhadas. ` +
      'É sinal de que o modelo se perdeu nessas janelas: confira o texto dessa região com atenção.', 'warn');
    // O texto já está pronto e pode ter custado dinheiro: se a conferência falhar, valem os trechos.
    if (segments?.length) try { await atribuirFalantes(ws, segments); }
    catch (e) { log(`A conferência da voz de cada frase falhou e ficaram os falantes dos trechos. (${e.message})`, 'warn'); }
    for (const f of fixas) for (let i = f.de; i <= f.ate; i++) ws[i].speaker = f.speaker;
    const turns = [];
    for (const [i, w] of ws.entries()) {
      const s = w.s, e = w.e, spk = w.speaker ?? null;
      const last = turns.at(-1), frase = { de: i, ate: i, start: s, end: e ?? s, text: w.text };
      const gap = last ? s - last.end : 0, len = last ? s - last.start : 0;
      if (last && last.speaker === spk && gap < 1.2 && len < 45 && !(len > 25 && gap > 0.4)) {
        last.text += w.text; last.end = Math.max(last.end, e ?? s); last.ate = i;
        const f = last.frases.at(-1);
        if (FIM_FRASE.test(f.text.trim())) last.frases.push(frase);
        else { f.text += w.text; f.end = Math.max(f.end, e ?? s); f.ate = i; }
      } else turns.push({ speaker: spk, start: s, end: e ?? s, text: w.text.trimStart(), de: i, ate: i, frases: [frase] });
    }
    return turns;
  }

  return { loadDiarizer, diarize, buildTurns };
};
