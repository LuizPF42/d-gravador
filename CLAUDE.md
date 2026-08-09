# WebGPU Transcribe — notas para agentes

## Estado em 09/08/2026

Funcionando de ponta a ponta, verificado no Chrome com WebGPU numa RTX 3060: clipe de 90s com troca de locutor saiu em 5 turnos, 2 locutores, troca marcada em 00:15,5 contra 00:15 reais, a 2,0× tempo real, com a página respondendo o tempo todo.

Aberto, em ordem de valor:

1. ~~Comparar small e turbo~~ — feito em 09/08/2026. O **turbo travou** no teste: exige encoder fp32 de 2,4 GB, baixa tudo e congela na criação da sessão, com 2,7 GB residentes e CPU parada em 5s por mais de dois minutos. Continua na lista, com aviso, porque o limite é entre 1,6 GB (medium, que carrega) e 2,7 GB, e vale a pessoa tentar na própria máquina. O **small é o teto prático e deve ser o padrão de uso**: medido na RTX 3060, 2,1× tempo real contra 2,2× do base, isto é, mesma velocidade com qualidade melhor. Para qualidade de large-v3, usar o motor de API com a Groq (~R$ 0,14 numa reunião de 38 min).
2. ~~medium com timestamps errados~~ — confirmado e mitigado em 09/08/2026. O medium devolve timestamp degenerado em algumas janelas e o `buildTurns` **descartava** essas palavras: numa reunião de 38 min isso apagou 322s, 22% do áudio, em 15 lacunas, com frases cortadas no meio da palavra e turnos de duração zero em múltiplos de 20s, que é o passo da janela. Agora `preencherTempos()` interpola em vez de descartar, e a cobertura é medida e avisada abaixo de 90%. **Falta verificar** se a interpolação recupera o texto ou se as palavras nem chegam em `out.chunks`: comparar contagem de palavras de `out.text` com a dos turnos numa execução do medium.

3. **ANTIGO ITEM 2:** O modelo (1620 MB) roda a 1,4× tempo real e transcreve visivelmente melhor que o base: acertou "Raissa" e "mini-workshop" onde o base deu "raíça" e "mini workshop". Só que o resultado veio com **1 locutor apesar da diarização ter achado 2**, e o primeiro turno saiu com duração zero em 00:30, que é exatamente a fronteira da primeira janela. Parece que a primeira janela devolveu timestamps degenerados e todas as palavras caíram no mesmo segmento. **Observado uma vez, não confirmado.** Se reproduzir, investigar as `alignment_heads` desse repositório.
3. **O motor WhisperX nunca foi executado.** O código segue o contrato documentado da Replicate, mas não se sabe se o navegador consegue chamar `api.replicate.com` direto ou se a CORS bloqueia. Nenhuma linha desse caminho foi testada contra o serviço.
4. ~~Web Worker~~ — feito em 09/08/2026.
5. **Caractere quebrado ocasional** (`er�ança`): um multibyte partido entre dois tokens no timestamp por palavra. Um caso em 4911 palavras. Sem correção limpa conhecida.

Áudios de teste da pessoa, duas reuniões reais de ~38 min, duas vozes cada:
`C:\Users\user\Documents\Zoom\2026-05-21 11.24.54 …\audio1827336886.m4a` e
`C:\Users\user\Documents\Zoom\2026-05-28 11.09.30 …\audio1247379605.m4a`.

Aplicação de **arquivo único** (`index.html`): HTML + CSS + dois scripts inline, um deles carregado como Web Worker por Blob. Sem build, sem bundler, sem framework, sem dependência local. A única dependência é `@huggingface/transformers@3.7.6` pinada via CDN (jsdelivr). Manter assim, porque "abrir e funciona" é requisito, não acidente.

## Arquitetura

> **`file://` é requisito, e o worker não funciona lá.** A origem é opaca e o worker por Blob morre com `ErrorEvent` vazio, indistinguível de morte por falta de memória — isso custou um dia de diagnóstico apontando para o lado errado. Por isso `iniciarCompute()` **testa** em vez de assumir: tenta worker módulo, depois worker clássico, e por fim injeta o mesmo código como `<script type="module">` na própria página. O código é o mesmo texto nos três modos, o que exige duas coisas: **import dinâmico** da biblioteca (estático não funcionaria em worker clássico) e o objeto `CANAL`, que abstrai `postMessage` para a cola poder entregar mensagens direto quando roda na página.

**Duas threads.** O `index.html` tem dois scripts: um `<script id="wsrc" type="text/plain">` com todo o trabalho pesado, e um `<script type="module">` só com interface. O primeiro vira um Worker por Blob (`URL.createObjectURL`), o que preserva a propriedade de arquivo único — o worker importa a biblioteca do CDN por URL absoluta, o que funciona mesmo com o script vindo de `blob:`.

A thread principal só decodifica o áudio (Web Audio não existe em worker), transfere o PCM sem cópia e desenha. Medido com ping-pong de `MessagePort` durante uma execução completa: 11,2 milhões de amostras, pior bloqueio de **20 ms**, nenhum acima de 50 ms.

> Cuidado ao medir responsividade pelo navegador: `requestAnimationFrame` e `setInterval` são congelados em aba de segundo plano, e isso me deu um falso "8,9 s de bloqueio". `MessageChannel` não sofre esse throttling.

**Transcrição e diarização rodam em paralelo** (`Promise.all`), como no demo oficial. A diarização usa WASM e a transcrição local usa WebGPU, então uma ocupa a CPU enquanto a outra ocupa a GPU; com motor remoto, a diarização roda enquanto a rede trabalha. A estimativa do passo 4 reflete isso: o total é o da etapa mais lenta, não a soma. Duas barras de progresso, porque uma só seria disputada pelas duas etapas.

O worker limita progresso e prévia a 10 mensagens por segundo por canal. Sem isso são milhares de mensagens por execução, uma por token gerado.

Assistente de 5 passos (Modelo, Configurações, Arquivos, Estimativa, Confirmação) sobre um pipeline de duas passagens: **diarizar** e depois **transcrever**, com o casamento palavra→locutor no fim. É a mesma forma do WhisperX.

Três motores:
- `local` — Whisper via transformers.js em WebGPU/WASM.
- `remote` — `POST /audio/transcriptions` estilo OpenAI. Azure é o caso especial: URL `{endpoint}/openai/deployments/{dep}/audio/transcriptions?api-version=…` e header `api-key` no lugar de `Authorization: Bearer`.
- `whisperx` — Replicate (Files API → predictions → polling). Devolve segmentos já com locutor, então pula a diarização local.

Nos motores `local` e `remote` a diarização roda **sempre no navegador**.

## Diarização (a parte que mais importa)

`diarize()` faz segmentação janelada → embedding por trecho → clusterização.

- **Janela de 10s** porque é o tamanho de treino do pyannote. Passar o áudio inteiro num forward só custava **4,8 GB em 37,5 min** e matava a aba (WASM do navegador tem teto de 4 GB). Com janelas o pico medido é **364 MB**, em 25s.
- A saída do pyannote é um powerset de 7 classes: id 0 = `NO_SPEAKER`, ids 4–6 = pares sobrepostos (`SPEAKERS_1_AND_2`…). Só `SPEAKER_\d+` é locutor real, o resto é descartado.
- Rótulos do pyannote são **locais a cada janela**, então identidade global vem de `wespeaker-voxceleb-resnet34-LM` e de `agrupar()`. Os rótulos locais ainda servem para uma coisa: a fusão de trechos colados só junta o mesmo locutor local, para que nenhuma janela de embedding atravesse troca de voz.

- **Os parâmetros do `config.yaml` do pyannote não transferem.** Eles usam `method: centroid`, `threshold: 0.7045654963945799`, `min_cluster_size: 12`, mas extraem um embedding por locutor com máscara de ativação, enquanto aqui é recorte cru de áudio. Medido em 4 casos com verdade conhecida: centroid a 0,7045 acerta 3/4 e funde as duas vozes num clipe de 90s; average linkage acerta 4/4 num platô largo de 1,05 a 1,25, daí o **1,15** fixado. A mecânica deles (corte + `min_cluster_size` + reatribuição ao centróide grande mais próximo) transfere; os números não.
- **Número de falantes informado é o caminho bom.** Numa entrevista o pesquisador sabe quantas pessoas falam, e aí o corte é determinístico: o app procura no dendrograma o ponto com exatamente K grupos **grandes** (≥ `min_cluster_size`). Contar grupos grandes, e não grupos vivos, é o que impede um punhado de outliers de ocupar o lugar de um locutor — cortar em "K clusters vivos" devolvia `[395,153,6]` onde o certo era `[244,157,153]`. O automático existe como reserva e é um chute por limiar.

- **Densidade de embedding é o que faz a clusterização funcionar**, mais do que qualquer limiar. Com um embedding por trecho de fala (0,15/s) nenhum `min_cluster_size` acerta os casos de teste; com janela deslizante de 2s (0,46/s) todos acertam. Foi o erro de origem: eu compensava a densidade baixa com heurísticas inventadas que só funcionavam nos casos fáceis.
- Trechos curtos demais para embedding herdam o locutor do vizinho mais próximo no tempo.
- `yield_()` a cada poucas janelas cede o event loop do worker, para as mensagens de progresso saírem e a etapa paralela ganhar vez.

Validado num áudio real de reunião de 37,5 min: 2 locutores em 44%/40%, igual em automático e com `nspk=2`.

## Precisão dos modelos: só uma combinação funciona em WebGPU

Medido em navegador real (RTX 3060, WebGPU, whisper-base, 30s de fala em português). **Não mude isto sem repetir o teste**, porque a intuição erra: quantizar o encoder parece só economizar download e na verdade destrói a saída.

| encoder | decoder | resultado |
|---|---|---|
| **fp32** | **q4** | **85 palavras, correto** |
| fp32 | fp32 | 12 palavras, degradado |
| fp16 | q4 | 1 palavra |
| fp16 | fp32 | 1 palavra |
| q4 | q4 | 349 palavras, em loop |
| bnb4 | q4 | 444 palavras de lixo |
| uint8 | q4 | vazio |
| int8 | q4 | erro: sem implementação |
| q4f16 | q4 | erro: tipo não suportado |

Por isso `enc = 'fp32'` sempre. O custo é o tamanho: o encoder fp32 dos modelos maiores mora em arquivo de dados externo (2,4 GB no turbo), e esse arquivo **não reporta progresso**, então a barra crava em 100% enquanto ele ainda desce. Daí o aviso de tamanho no log antes de baixar.

Na CPU o decoder é `int8`, porque `q8` aponta para `_quantized.onnx`, que falha ao carregar nesses repositórios.

## Loop de repetição do Whisper

Três coisas separadas, todas medidas:

- **A prévia ao vivo não é a transcrição.** O streamer emite os tokens de todas as janelas, inclusive os 5s de sobreposição de cada lado que a fusão descarta depois. Acumular esse texto dava 963 palavras contra 625 no `out.text` do mesmo trecho. Por isso `on_finalize` zera o `text`: a prévia mostra só a janela corrente.
- **A última janela alucina.** Quando o áudio acaba no meio de uma janela, o resto vai preenchido com silêncio e o Whisper entra em loop. Medido: cortar o áudio em 600s produziu `"os eua"` 108 vezes seguidas; deixando seguir até 700s, 5 ocorrências legítimas. `dropLoops()` remove essas repetições no nível de palavra antes de montar os turnos, guardando duas ocorrências e registrando quantas removeu.
- **Detectar loop por frequência global não funciona.** Num trecho real de 10 min, `"que a gente tem"` aparece 3 vezes espalhadas, que é fala normal. O que caracteriza loop é repetição **consecutiva**, então `loopScore()` mede a maior sequência de n-gramas repetidos em fila (limiar `LOOP_MIN = 8`).

`q8` aponta para `decoder_model_merged_quantized.onnx`, que **falha ao carregar** nesses repositórios. Use `int8`, que é a mesma quantização em outro arquivo. A precisão do decoder é configurável, com `fp32` como saída quando o texto sai repetitivo.

Não foi possível testar WebGPU fora do navegador, então não se sabe se `q4` na GPU degenera onde `q4` na CPU não degenera.

## Outras decisões que não são óbvias

- **Encoder fp32, decoder q4 (WebGPU) / q8 (WASM)** — estabilidade numérica no encoder, memória e velocidade no decoder.
- **Barra de download agrega todos os arquivos em voo** num `Map` (`onProgress`), senão cada arquivo sobrescreve o anterior e a barra pula de 90% para 0%.
- **Progresso da transcrição local** ancorado em `on_finalize`. O avanço real da janela é `chunk − 2×stride` = 20s, porque o stride escalar vale dos dois lados. Com `return_timestamps:'word'` o modelo não emite tokens de timestamp, então `on_chunk_start` nunca dispara.
- **Remoto**: arquivo original vai direto se ≤ 24 MB, senão o PCM é fatiado em WAV de ~600s cortado no ponto mais silencioso (`quietestNear`), com a codificação adiada até o envio.
- **Fallbacks do remoto em cascata**: 400 → repete sem `verbose_json`; arquivo recusado (400/413/415/422) → replaneja como WAV **e re-deriva `wantWords`**, porque a OpenAI usa 400 tanto para formato de arquivo quanto para `response_format`.
- **Azure**: default `2025-01-01-preview`, com migração de versões GA datadas gravadas no `localStorage`, que não devolvem `words`.
- **Estimativa**: vazão real por configuração aprendida em `localStorage` (`webgpu-transcribe.rates`), com chutes iniciais em `RATE_PADRAO` (o de diarização vem de medição). A medição exclui download e compilação de modelo.
- **Concorrência**: flag `running` guarda `decode`, `loadUrl` e o botão de execução; iniciar com gravação em curso é recusado.
- `log()` faz `append` de nó, nunca `innerHTML +=`, porque `#log` é live region.

## Não verificado

A Replicate pode não aceitar chamada direta de navegador (CORS). O código segue o contrato documentado, mas isso não foi testado contra o serviço. O erro de rede em `friendly()` orienta o usuário a usar proxy.

## Convenções

- UI, comentários e mensagens em **pt-BR**. Sem travessão nos textos de interface.
- Toda interpolação em `innerHTML` passa por `esc()`.
- Estado de configuração vive em `S`, persistido em `webgpu-transcribe.settings`; `cfg()` devolve o retrato usado pela execução.

## Teste manual mínimo

Servir com `py -m http.server 8099` (o `python` na máquina dele é o atalho vazio da Store) ou `node servir.mjs`. **Testar também em `file://`**, que é como ele usa: lá o app cai para o modo página, e esse caminho quebra fácil sem ninguém notar. Para exercitar o fallback sem `file://`, injete `window.Worker = function(){ throw 0 };` antes dos scripts do app. Checklist:

1. Os 5 passos avançam e voltam, e a validação barra a passagem quando falta chave, endpoint ou áudio.
2. Motor local em WebGPU e em WASM; trocar de modelo recarrega, repetir não.
3. Motor de API contra um servidor local compatível sem chave.
4. Diarização ligada com `nspk=0` e com `nspk=2` num áudio de duas pessoas; renomear locutor; os 4 exports.
5. Áudio longo (30 min ou mais): a aba não trava e a barra progride nas duas etapas.
6. Máquina sem WebGPU: aviso no passo 2 e opção desabilitada.
7. Durante uma execução, arrastar arquivo, Enter no campo de URL e gravar não interferem.

Para medir a diarização fora do navegador, extraia o PCM com `ffmpeg -i entrada -ac 1 -ar 16000 -f f32le pcm.raw` e rode a função `agrupar()` contra ela em Node com o mesmo janelamento.

**Teste no navegador de verdade.** Node não executa WebGPU, e foi só abrindo o app no Chrome que apareceram o rótulo de tamanho congelado e a saída vazia do encoder fp16. Sirva com um estático qualquer e use a entrada por URL para carregar um clipe do próprio servidor, que exercita o mesmo caminho de um arquivo local sem depender de seletor de arquivo.
