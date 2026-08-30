# WebGPU Transcribe — notas para agentes

## Estado em 10/08/2026

**O escopo mudou.** O app tinha cinco destinos remotos (OpenAI, Groq, Azure OpenAI, servidor compatível, Replicate) e agora tem **dois motores só**: `local` e `portal`. O objetivo passou a ser combinar o processamento no navegador com um único destino interno — o portal de serviços do LabDados, que roda WhisperX em GPU — como piloto para depois migrar esse portal para o servidor próprio da instituição. Tudo que era API genérica foi removido de propósito; não reintroduzir sem que alguém peça.

O motor `local` está **verificado funcionando** depois do corte: execução completa em `http://localhost:8099`, download do modelo, transcrição, diarização e render dos turnos, sem referência órfã na página.

O motor `portal` **nunca foi executado contra o serviço**, e não é possível executar ainda. Ver a seção do portal.

Aberto, em ordem de valor:

1. ~~Comparar small e turbo~~ — feito em 09/08/2026. O **turbo travou** no teste: exige encoder fp32 de 2,4 GB, baixa tudo e congela na criação da sessão, com 2,7 GB residentes e CPU parada em 5s por mais de dois minutos. Continua na lista, com aviso, porque o limite é entre 1,6 GB (medium, que carrega) e 2,7 GB, e vale a pessoa tentar na própria máquina. O **small é o teto prático e deve ser o padrão de uso**: medido na RTX 3060, 2,1× tempo real contra 2,2× do base, isto é, mesma velocidade com qualidade melhor. Para qualidade de large-v3, usar o motor `portal`. **Atualização em 30/08/2026**: o turbo em WebGPU passou a carregar **encoder fp16 + decoder fp16** (1,27 GB + 344 MB, contra os 2,7 GB do fp32 que estouravam a montagem da sessão), com a biblioteca subida de 3.7.6 para **3.8.1**. A combinação vem de reprodução do próprio repositório `whisper-large-v3-turbo_timestamped` funcionando com transcrição e timestamps corretos em WebGPU (transformers.js#1590) — o teste local de fp16 que falhou era em whisper-base e com decoder q4, condição diferente. **Ainda não foi validado nesta máquina**; o aviso do passo 2 diz isso. Na CPU (WASM) o turbo segue fp32 e segue travando.
2. ~~medium com timestamps errados~~ — confirmado, mitigado e **medido contra gabarito** em 09/08/2026. O medium devolve timestamp degenerado em algumas janelas e o `buildTurns` **descartava** essas palavras: numa reunião de 38 min isso apagou 322s, 22% do áudio, em 15 lacunas, com frases cortadas no meio da palavra e turnos de duração zero em múltiplos de 20s, que é o passo da janela. Agora `preencherTempos()` interpola em vez de descartar. **A dúvida que estava aberta foi respondida: a interpolação NÃO recupera o texto.** Num clipe de 2 min com verdade conhecida o medium entregou 190 das 293 palavras, 65%, com um bloco contíguo de **55 palavras** desaparecido — os tempos foram preenchidos e a linha do tempo ficou contínua e plausível, mas as palavras não voltaram porque nunca chegaram em `out.chunks`. Isso agora é medido sozinho a cada execução, ver cobertura em duas checagens. **Consequência prática: o medium não deve ser usado**, e cabe um aviso duro no seletor ou a remoção dele da lista.

3. ~~Replicate aceita chamada de navegador?~~ — **respondido em 10/08/2026: não.** Sondagem de preflight em `api.replicate.com/v1/predictions` devolve `200` com **nenhum** cabeçalho `access-control-*`, com origem `null` e com `http://localhost:8099`. Não é lista fechada, é ausência total, então nenhuma origem funciona e hospedar a página em domínio próprio não resolve. Só um proxy resolveria. O motor foi removido junto com os outros.
4. **O motor `portal` está bloqueado por CORS, e a correção não é aqui.** Ver a seção do portal: são três liberações, duas delas na conta de armazenamento do Azure, e nenhuma pode ser feita deste lado.
5. **Caractere quebrado ocasional** (`er�ança`): um multibyte partido entre dois tokens no timestamp por palavra. Um caso em 4911 palavras. Sem correção limpa conhecida.

Áudios de teste da pessoa: duas reuniões reais de ~38 min, duas vozes cada, gravadas no Zoom e guardadas fora do repositório. Mais o clipe sintético de 2 min com gabarito, cuja receita está em "Qualidade medida contra gabarito".

Aplicação de **arquivo único** (`index.html`): HTML + CSS + dois scripts inline, um deles carregado como Web Worker por Blob. Sem build, sem bundler, sem framework, sem dependência local. A única dependência é `@huggingface/transformers@3.8.1` pinada via CDN (jsdelivr). Manter assim, porque "abrir e funciona" é requisito, não acidente. **Não subir para a 4.x sem verificar**: a 4.2.0 tem regressão de timestamp no Whisper reportada (transformers.js#1684), e timestamp por palavra é a espinha do app.

## Arquitetura

> **`file://` é requisito, e o worker não funciona lá.** A origem é opaca e o worker por Blob morre com `ErrorEvent` vazio, indistinguível de morte por falta de memória — isso custou um dia de diagnóstico apontando para o lado errado. Por isso `iniciarCompute()` **testa** em vez de assumir: tenta worker módulo, depois worker clássico, e por fim injeta o mesmo código como `<script type="module">` na própria página. O código é o mesmo texto nos três modos, o que exige duas coisas: **import dinâmico** da biblioteca (estático não funcionaria em worker clássico) e o objeto `CANAL`, que abstrai `postMessage` para a cola poder entregar mensagens direto quando roda na página.

**Duas threads.** O `index.html` tem dois scripts: um `<script id="wsrc" type="text/plain">` com todo o trabalho pesado, e um `<script type="module">` só com interface. O primeiro vira um Worker por Blob (`URL.createObjectURL`), o que preserva a propriedade de arquivo único — o worker importa a biblioteca do CDN por URL absoluta, o que funciona mesmo com o script vindo de `blob:`.

A thread principal só decodifica o áudio (Web Audio não existe em worker), transfere o PCM sem cópia e desenha. Medido com ping-pong de `MessagePort` durante uma execução completa: 11,2 milhões de amostras, pior bloqueio de **20 ms**, nenhum acima de 50 ms.

> Cuidado ao medir responsividade pelo navegador: `requestAnimationFrame` e `setInterval` são congelados em aba de segundo plano, e isso me deu um falso "8,9 s de bloqueio". `MessageChannel` não sofre esse throttling.

**No motor `local`, transcrição e diarização rodam em paralelo** (`Promise.all`), como no demo oficial: a diarização usa WASM e a transcrição usa WebGPU, então uma ocupa a CPU enquanto a outra ocupa a GPU. A estimativa do passo 4 reflete isso: o total é o da etapa mais lenta, não a soma. Duas barras de progresso, porque uma só seria disputada pelas duas etapas.

**No motor `portal` a diarização local não roda.** O WhisperX devolve o locutor junto do texto, na mesma passada, e rodar de novo aqui seria trabalho jogado fora. Isso foi medido e não é teoria: numa execução do Groq com 38 min de áudio o total foi 15 min, e **o gargalo era a diarização no navegador**, não a rede nem o provedor. Mover a transcrição para GPU remota sem mover a diarização junto não acelera nada.

O worker limita progresso e prévia a 10 mensagens por segundo por canal. Sem isso são milhares de mensagens por execução, uma por token gerado.

Assistente de 5 passos (Modelo, Configurações, Arquivos, Estimativa, Confirmação) sobre um pipeline de duas passagens: **diarizar** e depois **transcrever**, com o casamento palavra→locutor no fim. É a mesma forma do WhisperX.

Dois motores:
- `local` — Whisper via transformers.js em WebGPU/WASM, com a diarização rodando ao lado no navegador.
- `portal` — portal de serviços do LabDados, WhisperX em GPU. Devolve segmentos já com locutor, então pula a diarização local.

## O motor `portal`

Fluxo tirado do `openapi.json` do portal, em `portalTranscribe()`:

1. `POST /api/v1/uploads/sas` → devolve `upload_url` (URL assinada) e `blob_path`
2. `PUT` no `upload_url`, com `x-ms-blob-type: BlockBlob` — **vai direto para o Azure Blob, não passa pela API**
3. `POST /api/v1/requests` com `service_id: transcription`, `model_id: whisperx`, config, metadados do arquivo e os dados do pesquisador
4. Polling em `GET /api/v1/requests/{id}` a cada 5s, pelos estados `PENDING → APPROVED → RUNNING → COMPLETED`, com `FAILED` e `REJECTED` como saídas de erro
5. `GET result_url` — **de novo direto no Blob**

Autenticação por `x-api-key`, não `Authorization: Bearer`. Isso é convenção do portal e diverge do padrão de mercado; foi conferido no `openapi.json` deles.

> **São três liberações de CORS, em dois lugares, e é aqui que isso morre.** Medido em 10/08/2026: a API do portal responde `200` com `access-control-allow-origin` para a origem do frontend, e `400` sem esse cabeçalho para `null` (arquivo local) e para `http://localhost:8099`. O middleware funciona, a lista de origens é que é fechada. Além dela, os passos 2 e 5 falam com o Blob Storage, que tem CORS própria configurada na conta de armazenamento, fora do código do portal. **Se só a CORS da API for liberada, a execução cria o pedido e falha no upload**, com erro que parece de rede — por isso `friendly()` diz explicitamente onde olhar.
>
> Detalhe que custa tempo: o portal responde `access-control-allow-credentials: true`. Com isso ligado o FastAPI **se recusa a ecoar `"*"`**, então quem tentar resolver com `allow_origins=["*"]` vai ver continuar falhando.

**O `output_format` importa mais que tudo.** `portalResultado()` lê tolerante: JSON com `segments[].speaker` é o caso bom e o único que produz separação de falantes; JSON com `text` ou texto corrido viram um turno só. Não é limitação de código, é ausência de informação — se o portal não marcar locutor, não há de onde tirar. O `run()` avisa no log quando a diarização estava ligada e nenhum turno veio com locutor.

Não há fatiamento neste motor: o portal aceita até 2 GB, contra os ~25 MB das APIs estilo OpenAI. O arquivo original sobe como está quando existe (`sourceBlob`), porque o portal aceita `m4a`, `mp3`, `ogg`, `flac` e `wma`; só gravação de microfone, já decodificada, é remontada em WAV.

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

Por isso `enc = 'fp32'` como regra. O custo é o tamanho: o encoder fp32 dos modelos maiores mora em arquivo de dados externo (2,4 GB no turbo), e esse arquivo **não reporta progresso**, então a barra crava em 100% enquanto ele ainda desce. Daí o aviso de tamanho no log antes de baixar.

**Exceção desde 30/08/2026: o large-v3-turbo em WebGPU usa `fp16` + `fp16`.** O fp32 dele nem chega a rodar — trava na criação da sessão dentro do teto de 4 GB do WASM de 32 bits — então a regra acima não tinha o que proteger ali. A tabela acima é do whisper-base, e o `fp16 | q4 | 1 palavra` dela **não condena o par fp16+fp16**: em transformers.js#1590 há reprodução do próprio `whisper-large-v3-turbo_timestamped` com `encoder_model: 'fp16', decoder_model_merged: 'fp16'` transcrevendo correto com timestamps em WebGPU, na 3.8.1. Falta validar na máquina do usuário (exige GPU com fp16); enquanto isso o aviso do passo 2 avisa. Se degradar, os suspeitos são a placa sem `shader-f16` ou este par em áudio longo, e o caminho de volta é o small ou o portal, não o fp32.

Na CPU o decoder é `int8`, porque `q8` aponta para `_quantized.onnx`, que falha ao carregar nesses repositórios.

## Qualidade medida contra gabarito (09/08/2026)

Até aqui a qualidade era impressão. Agora tem número, porque foi gerado um áudio sintético **com verdade exata conhecida**: 2 min 2 s, 16 kHz mono, 16 turnos alternando dois locutores, 308 palavras a ~141 palavras por minuto, com números por extenso, siglas (CNPq, IBGE), nomes próprios e vocabulário de metodologia plantados de propósito.

Como refazer: sintetizar cada turno com a voz `Microsoft Maria Desktop` (pt-BR, a única em português na máquina) via `System.Speech.Synthesis` com `Rate = 3`; criar o segundo locutor deslocando tom e formantes com `ffmpeg -af "asetrate=22050*0.86,aresample=22050,atempo=1.16279"`; cortar silêncio das pontas e concatenar com pausas fixas de 0,40 s. Frequência fundamental medida por autocorrelação: locutor A a 176 Hz, B a 153 Hz.

| execução | erro de palavra | volume entregue | velocidade | locutor | palavras perdidas |
|---|---|---|---|---|---|
| **whisper-small, RTX 3060** | **2,05%** | 101% | 1,4× | **16/16** | **0** |
| whisper-base, laptop Iris Xe | 26,62% | 80% | 1,2× | 16/16 | 61 |
| whisper-medium, RTX 3060 | 36,18% | 65% | 0,9× | 12/13 | 104 |
| Parakeet TDT v3 (fluidaudio) | 6,48% | — | 21–70× | não rodou | 8 |

Três leituras que mudam decisão:

- **O small é o padrão certo, e por margem enorme.** 2,05% de erro com zero omissão. Os únicos erros foram `recusa`→"recosa", `sugeri`→"sugiri" e `dois mil e vinte e dois`→"2020 e 2".
- **A diarização é a parte mais robusta do projeto.** 16 de 16 turnos com o locutor correto **nas duas máquinas**, incluindo o laptop com gráficos integrados onde o transcritor falhava ao redor dela, e com várias fronteiras dentro de 0,1 s do real. E isso num caso mais difícil que a realidade, já que as duas vozes são a mesma síntese diferindo só em altura e formantes.
- **Erro invisível é pior que erro visível.** O small errou `recosa`, que qualquer leitor pega. O medium e o Parakeet apagaram blocos inteiros deixando a frase gramaticalmente perfeita — perda que ninguém detecta sem gabarito. Para transcrição de entrevista, o tipo do erro pesa mais que a taxa.

**Limites deste áudio.** Voz sintética é limpa: sem ruído, sem sobreposição, sem hesitação, sem variação de microfone. Ele mede se a ferramenta funciona e se o português presta, e **não prediz desempenho em gravação real**, que será pior para todos. Sinal de alerta: `sugeri`→"sugiri" apareceu idêntico no small e no Parakeet, e quando dois sistemas independentes erram igual o suspeito é o áudio, não os modelos.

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
- **Timestamp fora de ordem é tão danoso quanto ausente**, e escapava porque `preencherTempos()` só olhava `null`. O whisper-base devolveu uma palavra em 50,0s seguida de outra em 40,0s, e os turnos saíram com a linha do tempo **andando para trás**, o que corrompe toda exportação. Por isso existe a passada de monotonicidade no fim de `preencherTempos()` e o `Math.max` no `last.end` de `buildTurns()`. Não remova achando redundante: o realinhamento também é avisado, porque tempo embaralhado é sintoma de o modelo ter se perdido naquela janela, e o texto de lá merece desconfiança.
- **Cobertura são duas checagens, porque há duas formas de perder conteúdo.** Palavras: compara `out.text` com `out.chunks` e pega o texto que o modelo produziu mas não chegou aos turnos. Tempo: pega o trecho onde o modelo não produziu nada, que a contagem de palavras não enxerga. A medida de tempo sozinha **subestima a perda em cerca de 3×**, porque os turnos interpolados se esticam por cima dos buracos: medido no mesmo áudio, o tempo dizia 87% quando 20% das palavras tinham sumido, e 83% quando eram 35%. Por isso a mensagem do tempo diz explicitamente que é piso, não medida.
- **Perda de dispositivo WebGPU** chega como texto interno do Dawn (`A valid external Instance reference no longer exists`), que não diz nada a ninguém — é a mesma armadilha do `ErrorEvent` vazio. `friendly()` traduz, e o `unhandledrejection` do worker passa por ele em vez de despejar a mensagem crua.
- **O fatiamento em WAV foi removido junto com as APIs estilo OpenAI.** Ele existia por causa do teto de ~25 MB por requisição; o portal aceita 2 GB, então `quietestNear()` e `planWavPieces()` saíram. Se algum dia voltar um destino com limite pequeno, o código está no histórico do git.
- **Estimativa**: vazão real por configuração aprendida em `localStorage` (`webgpu-transcribe.rates`), com chutes iniciais em `RATE_PADRAO` (o de diarização vem de medição). A medição exclui download e compilação de modelo. Para o `portal` a taxa padrão é chute grosseiro, porque mede fila e aprovação junto com a GPU.
- **A chave do `localStorage` virou `.v2`** ao cortar os motores. O estado antigo guardava provedores que não existem mais e preço em dólar, e converter isso não valia; a chave nova simplesmente ignora o que havia.
- **Concorrência**: flag `running` guarda `decode`, `loadUrl` e o botão de execução; iniciar com gravação em curso é recusado.
- `log()` faz `append` de nó, nunca `innerHTML +=`, porque `#log` é live region.
- **Detecção de hardware e sugestão de configuração** (passo 2, desde 30/08/2026): `lerSpecs()` lê o adapter WebGPU (`shader-f16`, `isFallbackAdapter`, vendor), `deviceMemory`, núcleos e cota de cache, tudo local. `sugerirCfg()` só codifica as medições deste arquivo: small como padrão em GPU, base em WASM, medium nunca, turbo mencionado como experimento apenas quando a placa declara `shader-f16` (que o par fp16+fp16 exige). Na primeira visita, sem estado salvo, a sugestão é aplicada sozinha; depois disso só pelo botão, escolha da pessoa nunca é sobrescrita. `isFallbackAdapter` é tratado como "sem GPU" e também desabilita a opção WebGPU, porque SwiftShader é mais lento que o WASM. Sinal ausente (Firefox e Safari não têm `deviceMemory`) vira "desconhecido" com sugestão conservadora, nunca erro. Smoke test em Chromium headless (sem GPU) passou: detecção, auto-aplicação na primeira visita e o ciclo do botão.

## Parakeet como motor rápido: o que já foi investigado (09/08/2026)

Levantamento de um dia, para não ser refeito. O candidato é o **Parakeet TDT 0.6B v3** da NVIDIA (CC-BY-4.0, 25 idiomas incluindo português), que é transdutor com predição de duração: ele marca o texto enquanto escuta e **pula pedaços de áudio**, e é daí que vem a velocidade. Medido a 6,48% de erro contra 2,05% do small, com 21× a 70× tempo real.

- **Os dois apagões.** As 8 palavras que o Parakeet perdeu sumiram em **duas lacunas de exatamente 2,440 s**, idênticas ao milissegundo, enquanto todas as outras 24 lacunas do SRT ficam entre 0,000 e 0,240 s. É assinatura de bug, não de qualidade: sem eles o erro cai para **3,75%**. A hipótese é o próprio mecanismo de pulo passando por cima de fala real.
- **O transformers.js NÃO resolve isso, e não vai resolver empacotando modelo.** A partir da 4.2.0 ele tem Parakeet, mas só a classe `ParakeetForCTC` — conferido no bundle publicado, `ParakeetForTDT`, `TDT`, `RNNT` e `Transducer` aparecem **zero vezes**. Falta a arquitetura, não o artefato. E o Parakeet-CTC que ele suporta é **só inglês**; não existe CTC multilíngue. Esperar o `onnx-community` publicar a v3 em ONNX não desbloqueia nada.
- **O único TDT no navegador é o `FluidInference/fluidaudio-web`**, que escreveu o laço do transdutor em Rust/WASM com kernels WGSL à mão. Esse é o ativo escasso deles, não a velocidade. Versão 0.1.0, uma semana de vida, uma estrela — trate como protótipo.
- **O README deles mente sobre exigir empacotador.** O pacote publicado no npm é pré-compilado, com mapa de exportações por subcaminho, e o worker pool está dentro de um `try` que cai para decodificação em thread com um `console.warn`. Ou seja, deve carregar por CDN como a biblioteca do HuggingFace já carrega, inclusive em `file://`. **Não testado nessa configuração.**
- **O caminho sem escrever código** era o servidor `groxaxo/parakeet-tdt-0.6b-v3-fastapi-openai` (MIT, 212 estrelas), que expõe `POST /v1/audio/transcriptions` com `verbose_json` e lista `words`. Isso servia quando o app tinha o motor `remote` estilo OpenAI; **com o corte para dois motores, não há mais onde apontar**, então reaproveitar exigiria reintroduzir aquele motor. Ficam registradas as duas armadilhas, caso volte: o serviço de CPU está atrás de `profiles: ["cpu"]` no compose, e o servidor **não tem CORS** (o `main.py` só importa `FastAPI`).
- **Sortformer (diarização do fluidaudio) não compensa.** É CC-BY-NC-4.0, contra o Apache-2.0 do wespeaker atual, então **pioraria** o licenciamento. Tem teto de 4 locutores. O próprio código diz que o caminho de áudio longo é "a follow-up", enquanto os arquivos reais têm 38 min. E no teste ele marcou todos os segmentos visíveis como `spk0` embora reportasse "2 speakers" no resumo — não conclusivo, porque a lista completa nunca foi obtida.

## Não verificado

**Todo o motor `portal`.** Ele foi escrito contra o `openapi.json` do serviço, campo por campo, mas nenhuma linha rodou contra o portal de verdade, porque a CORS barra antes de a primeira requisição sair. O que não se sabe, em ordem de risco:

1. **O formato do resultado.** Se o `result_url` entrega JSON com `segments[].speaker`, funciona; qualquer outra coisa vira um turno só. É a incógnita que mais pesa, porque é justamente a diarização que motiva o motor.
2. Se o `PUT` com `x-ms-blob-type: BlockBlob` é o que a URL assinada espera.
3. Se os campos de `config` (`language`, `diarization`, `num_speakers`, `include_timestamps`, `output_format`) têm exatamente esses nomes no serviço. Vieram do catálogo `/api/services`, não da execução.
4. Quanto tempo um pedido fica em `PENDING` na prática.

Os arquivos `api.json`, `svc.json` e `resp.txt` (a especificação levantada do portal) estão no `.gitignore` de propósito: são a superfície interna de um serviço de terceiro e não devem ser publicados.

## Convenções

- UI, comentários e mensagens em **pt-BR**. Sem travessão nos textos de interface.
- Toda interpolação em `innerHTML` passa por `esc()`.
- Estado de configuração vive em `S`, persistido em `webgpu-transcribe.settings.v2`; `cfg()` devolve o retrato usado pela execução.

## Teste manual mínimo

Servir com `py -m http.server 8099` (o `python` na máquina dele é o atalho vazio da Store) ou `node servir.mjs`. **Testar também em `file://`**, que é como ele usa: lá o app cai para o modo página, e esse caminho quebra fácil sem ninguém notar. Para exercitar o fallback sem `file://`, injete `window.Worker = function(){ throw 0 };` antes dos scripts do app. Checklist:

1. Os 5 passos avançam e voltam, e a validação barra a passagem quando falta URL, chave, nome, instituição, e-mail ou áudio. **Verificado em 10/08/2026** com os dois motores.
2. Motor local em WebGPU e em WASM; trocar de modelo recarrega, repetir não.
3. Motor `portal`: enquanto a CORS não for liberada, o teste possível é conferir que a falha aparece como mensagem do `friendly()` apontando as três liberações, e não como erro cru.
4. Diarização ligada com `nspk=0` e com `nspk=2` num áudio de duas pessoas; renomear locutor; os 4 exports.
5. Áudio longo (30 min ou mais): a aba não trava e a barra progride nas duas etapas.
6. Máquina sem WebGPU: aviso no passo 2, opção desabilitada e o bloco "Sugestão para esta máquina" apontando base em WASM. Em máquina com GPU, o bloco deve dizer se há fp16 e o botão "Aplicar sugestão" deve aparecer só quando a escolha atual diverge da sugerida.
7. Durante uma execução, arrastar arquivo, Enter no campo de URL e gravar não interferem.
8. **Regressão de qualidade**: rodar o clipe sintético de 2 min (receita em "Qualidade medida contra gabarito") e conferir contra os números da tabela. O small deve dar ~2% de erro, cobertura de palavras em 100%, 16 turnos e nenhum aviso. Qualquer aviso de cobertura ou de tempo fora de ordem ali é regressão.

Para medir a diarização fora do navegador, extraia o PCM com `ffmpeg -i entrada -ac 1 -ar 16000 -f f32le pcm.raw` e rode a função `agrupar()` contra ela em Node com o mesmo janelamento.

**Teste no navegador de verdade.** Node não executa WebGPU, e foi só abrindo o app no Chrome que apareceram o rótulo de tamanho congelado e a saída vazia do encoder fp16. Sirva com um estático qualquer e use a entrada por URL para carregar um clipe do próprio servidor, que exercita o mesmo caminho de um arquivo local sem depender de seletor de arquivo.
