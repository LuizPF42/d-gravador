# D·Gravador — notas técnicas

## Estado em 21/12/2026

A escolha do serviço é explícita. Iniciar em Local, manter as chaves fora do armazenamento e pedir confirmação para cada envio externo.

O motor `local` está **verificado funcionando** depois do corte: execução completa em `http://localhost:8099`, download do modelo, transcrição, diarização e render dos turnos, sem referência órfã na página.


Aberto, em ordem de valor:

1. ~~Comparar small e turbo~~ — feito em 09/08/2026. O **turbo travou** no teste: exige encoder fp32 de 2,4 GB, baixa tudo e congela na criação da sessão, com 2,7 GB residentes e CPU parada em 5s por mais de dois minutos. Continua na lista, com aviso, porque o limite é entre 1,6 GB (medium, que carrega) e 2,7 GB, e vale a pessoa tentar na própria máquina. O **small é o teto prático e deve ser o padrão de uso**: medido na RTX 3060, 2,1× tempo real contra 2,2× do base, isto é, mesma velocidade com qualidade melhor. **Atualização em 30/08/2026**: o turbo em WebGPU passou a carregar **encoder fp16 + decoder fp16** (1,27 GB + 344 MB, contra os 2,7 GB do fp32 que estouravam a montagem da sessão), com a biblioteca subida de 3.7.6 para **3.8.1**. A combinação vem de reprodução do próprio repositório `whisper-large-v3-turbo_timestamped` funcionando com transcrição e timestamps corretos em WebGPU (transformers.js#1590) — o teste local de fp16 que falhou era em whisper-base e com decoder q4, condição diferente. **Executado no mesmo dia num laptop com Iris Xe: carrega e transcreve, a 0,3× tempo real.** Ver "O turbo em fp16" abaixo. Falta a RTX 3060. Na CPU (WASM) o turbo segue fp32 e segue travando.
2. ~~medium com timestamps errados~~ — confirmado, mitigado e **medido contra gabarito** em 09/08/2026. O medium devolve timestamp degenerado em algumas janelas e o `buildTurns` **descartava** essas palavras: numa reunião de 38 min isso apagou 322s, 22% do áudio, em 15 lacunas, com frases cortadas no meio da palavra e turnos de duração zero em múltiplos de 20s, que é o passo da janela. Agora `preencherTempos()` interpola em vez de descartar. **A dúvida que estava aberta foi respondida: a interpolação NÃO recupera o texto.** Num clipe de 2 min com verdade conhecida o medium entregou 190 das 293 palavras, 65%, com um bloco contíguo de **55 palavras** desaparecido — os tempos foram preenchidos e a linha do tempo ficou contínua e plausível, mas as palavras não voltaram porque nunca chegaram em `out.chunks`. Isso agora é medido sozinho a cada execução, ver cobertura em duas checagens. **Consequência prática: o medium não deve ser usado**, e desde 25/12/2026 o seletor diz isso e o passo 2 avisa antes de continuar.

3. ~~Replicate aceita chamada de navegador?~~ — **respondido em 10/08/2026: não.** Sondagem de preflight em `api.replicate.com/v1/predictions` devolve `200` com **nenhum** cabeçalho `access-control-*`, com origem `null` e com `http://localhost:8099`. Não é lista fechada, é ausência total, então nenhuma origem funciona e hospedar a página em domínio próprio não resolve. Só um proxy resolveria. O motor foi removido junto com os outros.
5. **Caractere quebrado ocasional** (`er�ança`): um multibyte partido entre dois tokens no timestamp por palavra. Um caso em 4911 palavras. Sem correção limpa conhecida.

Áudios de teste da pessoa: duas reuniões reais de ~38 min, duas vozes cada, gravadas no Zoom e guardadas fora do repositório. Mais o clipe sintético de 2 min com gabarito, cuja receita está em "Qualidade medida contra gabarito".

Aplicativo estático sem build ou framework. O `index.html` carrega a interface e os estilos de `assets/app.js` e `assets/app.css`. As bibliotecas externas são importadas sob demanda por URL absoluta. O Whisper usa `@huggingface/transformers@3.8.1`. Antes de mudar para 4.x, valide os timestamps por palavra por causa da regressão registrada em transformers.js#1684.

## Arquitetura

O coordenador `assets/compute.js` usa as funções de `assets/transcription.js` para reconhecimento de fala e de `assets/diarization.js` para separar falantes e montar turnos. Por HTTP ou HTTPS, o worker importa esses scripts da mesma origem. Se o worker falhar ou o app estiver em `file://`, a interface carrega os mesmos arquivos como scripts clássicos. Assim a abertura direta dispensa módulos locais e `fetch()`.

O objeto `CANAL` usa `postMessage` no worker e entrega direta na página. O processamento sinaliza quando o canal está pronto. A interface aguarda esse sinal antes de enviar o áudio.

O script `assets/export.js` recebe da interface os dados da transcrição concluída. O worker não participa da exportação.

A thread principal só decodifica o áudio (Web Audio não existe em worker), transfere o PCM sem cópia e desenha. Medido com ping-pong de `MessagePort` durante uma execução completa: 11,2 milhões de amostras, pior bloqueio de **20 ms**, nenhum acima de 50 ms.

> Cuidado ao medir responsividade pelo navegador: `requestAnimationFrame` e `setInterval` são congelados em aba de segundo plano, e isso me deu um falso "8,9 s de bloqueio". `MessageChannel` não sofre esse throttling.

**No motor `local`, transcrição e diarização rodam em paralelo** (`Promise.allSettled`), como no demo oficial: a diarização usa WASM e a transcrição usa WebGPU, então uma ocupa a CPU enquanto a outra ocupa a GPU. A estimativa do passo 4 reflete isso: o total é o da etapa mais lenta, não a soma. Duas barras de progresso, porque uma só seria disputada pelas duas etapas.


O worker limita progresso e prévia a 10 mensagens por segundo por canal. Sem isso são milhares de mensagens por execução, uma por token gerado.

O assistente tem cinco passos. Quando usado, o pyannote roda em paralelo com a transcrição.

Quatro motores
- `local` — Whisper via transformers.js em WebGPU/WASM, com a diarização rodando ao lado no navegador.
- `azure` envia WAV em multipart para a transcrição rápida, `speechtotext/transcriptions:transcribe`, versão 2025-10-15, no endereço da região `brazilsouth`. Os tempos vêm por palavra, dentro de cada frase. A diarização do serviço não é pedida: ela analisaria a voz das pessoas fora do dispositivo, e a local já funciona. O pedido leva `profanityFilterMode: 'None'`, porque o padrão mascara palavrões. Sem idioma escolhido, `locales` vai vazio, o que aciona o modelo multilíngue.
- `greenpt` envia WAV para /v1/listen. A montagem dos turnos usa os tempos das palavras e a diarização local. O falante que o serviço marca por palavra fica de reserva para quando ela falha. O modelo depende do idioma: a [documentação](https://docs.greenpt.ai/audio-prerecorded), lida em 21/12/2026, não lista português no `green-s-pro` com idioma fixo, e sim no `green-s`.
- `openrouter` envia WAV em base64 para /api/v1/audio/transcriptions. A montagem dos turnos usa os tempos de cada trecho e a diarização local. O pedido leva `provider: { zdr: true, data_collection: 'deny' }`. Em 21/12/2026, os três provedores do modelo (DeepInfra, Prime Intellect e Groq) estavam na lista pública de retenção zero do OpenRouter.

## Diarização (a parte que mais importa)

`diarize()` faz segmentação janelada → embedding por trecho → clusterização.

- **Janela de 10s** porque é o tamanho de treino do pyannote. Passar o áudio inteiro num forward só custava **4,8 GB em 37,5 min** e matava a aba (WASM do navegador tem teto de 4 GB). Com janelas o pico medido é **364 MB**, em 25s.
- **A costura das janelas é porte do pyannote, via `onnx-asr` (`models/pyannote.py`), desde 02/09/2026.** São três coisas que só funcionam juntas, e antes disso nenhuma das três existia aqui.
- A saída do pyannote é um powerset de 7 classes: id 0 = `NO_SPEAKER`, ids 1–3 = `SPEAKER_1..3`, ids 4–6 = pares sobrepostos (`SPEAKERS_1_AND_2`…). Os pares **eram descartados**, e com isso toda fala sobreposta desaparecia da diarização. Agora a probabilidade do par entra nas duas colunas (`spk1 += p4 + p5`, `spk2 += p4 + p6`, `spk3 += p5 + p6`), que é a marginalização correta: um frame marcado `SPEAKERS_1_AND_2` é evidência a favor do locutor 1 **e** do 2, não evidência de que ninguém falou. Em entrevista, sobreposição é justamente onde as pessoas se atropelam.
- As janelas passaram a ser **sobrepostas** (10s com passo de 296 frames) e fundidas pela média na região comum, como no pyannote: cada frame ganha duas medições independentes em vez de uma. O passo é 296 frames em vez de 5s redondos de propósito — 296×270 = 79920 amostras é múltiplo exato do passo de frame, e com 5s exatos o resto de 80 amostras por janela viraria ~2,3s de deriva em 38 min de áudio.
- Rótulos do pyannote são **locais a cada janela**, então antes de fundir é preciso **casar as colunas por permutação** (6 permutações de 3 locutores, custo = diferença absoluta frame a frame na sobreposição). Fundir sem casar mistura duas pessoas na mesma coluna, o que é pior que não fundir. Deviação consciente do `onnx-asr`: ele soma a diferença no eixo do tempo **antes** do módulo, o que deixa uma voz no começo cancelar a outra no fim; aqui o módulo vem primeiro, que é o critério do `permutate()` do pyannote.
- **O casamento vale sozinho, e foi medido com controle** (02/09/2026, logits sintéticos com verdade conhecida — A em 0–12s, B em 13–24s, eixo de locutores rotacionado a cada janela de propósito). Com casamento: 2 trechos, fronteiras a **0,03s** da verdade. Com a busca desativada: **4 trechos**, rótulos alternando na mesma pessoa, e o início de B escorregando de 13,01s para **14,97s** — quase 2s de fala apagados na emenda, porque a fusão desalinhada mediou a probabilidade de B com o silêncio de A e derrubou abaixo do limiar. É a mesma família do problema de perda em fronteira de janela que aparece na transcrição.
- Binarização por **histerese** (entra em 0,5, sai em 0,35 = limiar − 0,15), como o `_find_segments` do pyannote, para não picar o trecho a cada oscilação em volta do limiar.
- **Fala sobreposta não entra no embedding.** É consequência obrigatória da marginalização: dois trechos passam a cobrir o mesmo tempo, e um recorte dali misturaria duas vozes num vetor só, que é exatamente o que envenena a clusterização. Mesma regra do `exclude_overlap` do pyannote (`clean_frames = soma < 2`), com o mesmo fallback de usar o trecho inteiro quando não sobra nada limpo — e o log avisa quantas janelas caíram no fallback, porque a atribuição de locutor delas é menos confiável.
- Identidade global continua vindo de `wespeaker-voxceleb-resnet34-LM` e de `montarArvore()` com `cortar()`. **O casamento por permutação NÃO substitui isso**: a cadeia se apoia em 5s de sobreposição por vez e não sobrevive a quem fala só no começo e volta no fim. No `onnx-asr` esse casamento serve para VAD, onde identidade não importa; aqui ele serve para a fusão ser correta e para o rótulo local ser um prior utilizável.
- **O falante é decidido por frase, em `atribuirFalantes()`** (25/12/2026). Substitui o desempate por probabilidade média do trecho (`conf`) e a regra da palavra antes da pausa, de 22/12/2026.
  1. *Pelos trechos.* Cada palavra vota em quem tem mais probabilidade somada naquele intervalo (`forca()`). A média do trecho inteiro mandava uma fala curta, dentro do trecho longo de outra pessoa, para a pessoa errada. Dentro da frase, trocar de falante custa 1,5 palavra, então uma palavra adiantada ou esticada não leva a frase com ela.
  2. *Pela voz.* O pyannote às vezes junta uma pergunta curta à fala vizinha, e aí o trecho está errado. A voz da frase é comparada com o centro de cada pessoa e vence se a semelhança cosseno for de 0,3 ou mais, com folga de 0,1 sobre a segunda. Fora disso fica o passo 1.
  - Frase com mais de 25 palavras indica texto sem pontuação. Ela é cortada nas pausas de 0,1 s, e a troca passa a custar 0,5 palavra.
  - As janelas de voz já calculadas são reaproveitadas se cobrirem 75% da frase. Com qualquer cobertura, o ganho sumia no Whisper Small, que estica o tempo das palavras.
  - Se a conferência falhar, a transcrição sai com os falantes do passo 1 e um aviso no log.

  As medições estão em "Falante por palavra medido em 25/12/2026".

- **CMN não é o que explica o limiar** (verificado em 02/09/2026, hipótese descartada). O `onnx-asr` subtrai a média por banda fora do grafo (`features -= features.mean(axis=1)`), o que sugeria que aqui faltasse. Não falta: o `WeSpeakerFeatureExtractor` do transformers.js já faz essa subtração, e o `fbank_centering_span` do `onnx-community/wespeaker-voxceleb-resnet34-LM` é `null`, que é o que liga esse branch. A diferença de limiar continua sendo o recorte cru contra a máscara de ativação.
- **Máscara de ativação no embedding não é portável como está.** O pyannote extrai um embedding por (janela × locutor local) passando a máscara de frames como `weights` para o **pooling dentro do modelo** (`speaker_diarization.py`, `get_embeddings`). O grafo ONNX do wespeaker não tem entrada de pesos — só `feats` → `embs` — então pooling ponderado não existe por aqui. Aproximações possíveis (zerar as amostras inativas, ou concatenar só as ativas) não são o mesmo cálculo e precisam ser medidas contra os 4 casos antes de valerem algo. **É este o item que resta para tentar herdar o `threshold: 0.7045` oficial**, não a clusterização.
- **A clusterização já É o pyannote, e isso foi confirmado lendo o upstream.** `pyannote/audio/pipelines/clustering.py` importa só `numpy`, `scipy` e `sklearn` — zero torch, zero CUDA — e o `AgglomerativeClustering.cluster()` de lá faz exatamente o que `montarArvore()` faz: mesma heurística de `min_cluster_size` (`min(12, max(1, round(0.1*n)))`), unit-norm para tratar cosseno como euclidiano, corte no limiar, separação entre grupos grandes e pequenos, busca de iteração quando K é informado, e reatribuição dos pequenos ao centróide grande mais próximo. Não há o que portar ali.
- **Os parâmetros do `config.yaml` do pyannote não transferem.** Eles usam `method: centroid`, `threshold: 0.7045654963945799`, `min_cluster_size: 12`, mas extraem um embedding por locutor com máscara de ativação, enquanto aqui é recorte cru de áudio. Medido em 4 casos com verdade conhecida: centroid a 0,7045 acerta 3/4 e funde as duas vozes num clipe de 90s; average linkage acerta 4/4 num platô largo de 1,05 a 1,25, daí o **1,15** fixado. A mecânica deles (corte + `min_cluster_size` + reatribuição ao centróide grande mais próximo) transfere; os números não.
- **Número de falantes informado é o caminho bom.** Numa entrevista o pesquisador sabe quantas pessoas falam, e aí o corte é determinístico: o app procura no dendrograma o ponto com exatamente K grupos **grandes** (≥ `min_cluster_size`). Contar grupos grandes, e não grupos vivos, é o que impede um punhado de outliers de ocupar o lugar de um locutor — cortar em "K clusters vivos" devolvia `[395,153,6]` onde o certo era `[244,157,153]`. O automático existe como reserva e é um chute por limiar.

- **Densidade de embedding é o que faz a clusterização funcionar**, mais do que qualquer limiar. Com um embedding por trecho de fala (0,15/s) nenhum `min_cluster_size` acerta os casos de teste; com janela deslizante de 2s (0,46/s) todos acertam. Foi o erro de origem: eu compensava a densidade baixa com heurísticas inventadas que só funcionavam nos casos fáceis.
- Trechos com menos de 0,7 s não entram no agrupamento. De 0,3 s para cima, cada um vai para o centro de voz mais parecido. Só abaixo de 0,3 s o trecho herda o locutor do vizinho mais próximo no tempo. A medição está em "Serviços externos e WebGPU medidos em 21/12/2026".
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

**Exceção desde 30/08/2026: o large-v3-turbo em WebGPU usa `fp16` + `fp16`.** O fp32 dele nem chega a rodar — trava na criação da sessão dentro do teto de 4 GB do WASM de 32 bits — então a regra acima não tinha o que proteger ali. A tabela acima é do whisper-base, e o `fp16 | q4 | 1 palavra` dela **não condena o par fp16+fp16**: em transformers.js#1590 há reprodução do próprio `whisper-large-v3-turbo_timestamped` com `encoder_model: 'fp16', decoder_model_merged: 'fp16'` transcrevendo correto com timestamps em WebGPU, na 3.8.1. Se degradar, os suspeitos são a placa sem `shader-f16` ou este par em áudio longo, e o caminho de volta é o small, não o fp32.

**O turbo em fp16, medido em 30/08/2026.** Laptop com Iris Xe, o pior caso de propósito, com o clipe sintético de 2 min. O registro ficou numa branch antiga e entrou aqui em 25/12/2026.

| Execução | Levou | Velocidade | Palavras | Locutores | Cobertura |
|---|---|---|---|---|---|
| large-v3-turbo fp16, WebGPU | 6 min | 0,3× | 288 | 2 | 92% |
| base, mesmo laptop | 2 min | 1,2× | 233 | 2 | 87% |

- **O travamento acabou**, e nomes próprios e siglas saíram corretos. A comparação vale só contra o base, na mesma máquina. O registro não traz o Small nesse laptop.
- **0,3× é o piso.** São 1,6 GB de pesos em vídeo integrado, e um áudio de 38 min levaria mais de 2 h. `RATE_PADRAO` era 1,0 e prometia um terço do tempo. Passou a 0,4, um meio-termo até haver medição em placa dedicada, e a velocidade real o substitui depois da primeira execução.
- **Um loop de 3 repetições escapou do `dropLoops()`**, que exige 8 (`LOOP_MIN`). Baixar o limite pede medição, porque 3 repetições seguidas acontecem em fala real ("não, não, não").
- **Os tempos vieram levemente adiantados na troca de turno**, e palavras finais foram para o turno anterior. A atribuição por frase, de 25/12/2026, trata esse tipo de erro, mas não foi testada com o turbo.

Na CPU o decoder é `int8`, porque `q8` aponta para `_quantized.onnx`, que falha ao carregar nesses repositórios.

## Qualidade medida contra gabarito (09/08/2026)

Até aqui a qualidade era impressão. Agora tem número, porque foi gerado um áudio sintético **com verdade exata conhecida**: 2 min 2 s, 16 kHz mono, 16 turnos alternando dois locutores, 308 palavras a ~141 palavras por minuto, com números por extenso, siglas (CNPq, IBGE), nomes próprios e vocabulário de metodologia plantados de propósito.

Como refazer: sintetizar cada turno com a voz `Microsoft Maria Desktop` (pt-BR, a única em português na máquina) via `System.Speech.Synthesis` com `Rate = 3`; criar o segundo locutor deslocando tom e formantes com `ffmpeg -af "asetrate=22050*0.86,aresample=22050,atempo=1.16279"`; cortar silêncio das pontas e concatenar com pausas fixas de 0,40 s. Frequência fundamental medida por autocorrelação: locutor A a 176 Hz, B a 153 Hz.

| execução | erro de palavra | volume entregue | velocidade | locutor | palavras perdidas |
|---|---|---|---|---|---|
| **whisper-small, RTX 3060** | **2,05%** | 101% | 1,4× | **16/16** | **0** |
| **whisper-small, laptop Iris Xe** | **~2%** | 96%* | 0,5× | **16/16** | **0** |
| whisper-base, laptop Iris Xe | 26,62% | 80% | 1,2× | 16/16 | 61 |
| whisper-medium, RTX 3060 | 36,18% | 65% | 0,9× | 12/13 | 104 |
| Parakeet TDT v3 (fluidaudio) | 6,48% | — | 21–70× | não rodou | 8 |

\* O volume de 96% do small no laptop é **artefato de contagem**, não perda: o gabarito escreve número por extenso e o app normaliza para dígito (`quarenta e sete` → `47`, `dois mil e vinte e dois` → `2020 e 2`). São 13 palavras de déficit, e 295 + 13 = 308 exatos. **Não conte palavras contra este gabarito sem desfazer isso primeiro**, ou você inventa uma regressão.

Medido em 02/09/2026: o small no laptop de gráficos integrados entrega **a mesma qualidade** que na RTX 3060 — 16/16 turnos, zero palavra perdida, e exatamente os mesmos três erros (`recosa`, `sugiri`, `2020 e 2`). O laptop só paga em tempo. Isso reforça o small como padrão até em máquina fraca, onde o base falha feio.

Três leituras que mudam decisão:

- **O small é o padrão certo, e por margem enorme.** 2,05% de erro com zero omissão. Os únicos erros foram `recusa`→"recosa", `sugeri`→"sugiri" e `dois mil e vinte e dois`→"2020 e 2".
- **A diarização é a parte mais robusta do projeto.** 16 de 16 turnos com o locutor correto **nas duas máquinas**, incluindo o laptop com gráficos integrados onde o transcritor falhava ao redor dela, e com várias fronteiras dentro de 0,1 s do real. E isso num caso mais difícil que a realidade, já que as duas vozes são a mesma síntese diferindo só em altura e formantes.
- **Erro invisível é pior que erro visível.** O small errou `recosa`, que qualquer leitor pega. O medium e o Parakeet apagaram blocos inteiros deixando a frase gramaticalmente perfeita — perda que ninguém detecta sem gabarito. Para transcrição de entrevista, o tipo do erro pesa mais que a taxa.

**Limites deste áudio.** Voz sintética é limpa: sem ruído, sem sobreposição, sem hesitação, sem variação de microfone. Ele mede se a ferramenta funciona e se o português presta, e **não prediz desempenho em gravação real**, que será pior para todos. Sinal de alerta: `sugeri`→"sugiri" apareceu idêntico no small e no Parakeet, e quando dois sistemas independentes erram igual o suspeito é o áudio, não os modelos.

## Onde está o custo da diarização (02/09/2026)

Instrumentado no laptop i5-1240P / Iris Xe, clipe de 126s, dois locutores, contando **forwards** em vez de
cronometrar (ver a armadilha abaixo):

| | forwards de segmentação | forwards de embedding | ms por forward |
|---|---|---|---|
| antes da costura do pyannote | 13 | 53 | 326 (seg) / 1093 (emb) |
| depois | 25 | 56 | 352 / 1501 |

- **O embedding é 90% do tempo de diarização; a segmentação é 7%.** O wespeaker ResNet34 custa ~1,1s por janela de
  3s em WASM single-thread, e são ~53 janelas em 126s de áudio. **É aqui que qualquer otimização tem que mirar**, e
  não na segmentação. Foi por isso que dobrar as janelas de segmentação saiu barato: elas nunca foram o gargalo.
- **A costura do pyannote custa +11% do estágio**, calculado com os forwards EXTRA na taxa antiga (12×326ms +
  3×1093ms = 7,2s sobre 64,3s). Em troca: 75 trechos viraram **34** (a fusão consolida fragmento), 2 locutores nas
  duas versões (sem locutor fantasma), e sobreposição reportada de 0,1% num clipe que não tem atropelo nenhum —
  ou seja, a marginalização **não** dá falso positivo.
- **Não meça isso com relógio nesta máquina.** O MESMO código com a MESMA entrada deu 81,7s e depois **1413,5s**
  (17×), com resultado idêntico, e o custo por forward do mesmo modelo variou 37% entre rodadas (1093 → 1501 ms).
  Num A/B de relógio, os +11% ficam invisíveis dentro da deriva. Instrumente `segModel`/`embModel` com contador e
  compare **forwards**, que são determinísticos; se precisar de tempo, use a taxa por forward de uma única rodada.
  (Ao embrulhar `segModel`, copie o `.config` para o wrapper: o código lê `segModel.config.id2label`.)
- **COOP/COEP dão 2,9× no embedding, e o `servir.mjs` passou a mandá-los** (testado em 02/09/2026). O
  onnxruntime-web só usa a build multi-thread do WASM quando `crossOriginIsolated` é verdadeiro, o que exige
  `Cross-Origin-Opener-Policy: same-origin` e `Cross-Origin-Embedder-Policy: require-corp`. Micro-benchmark de
  forwards, duas origens no ar ao mesmo tempo e rodadas **intercaladas** para anular a deriva da máquina:

  | | threads | ms por embedding | ms por segmentação |
  |---|---|---|---|
  | sem os cabeçalhos | 1 | 1548 / 1576 | 361 / 410 |
  | com, padrão do ORT | 4 | 524 / 552 | 174 / 180 |
  | com, `numThreads = 8` | 8 | 399 / 451 | 138 / 181 |
  | com, `numThreads = 12` | 12 | 470 | 198 |

  Projetado na diarização de 126s (25 forwards de segmentação + 56 de embedding): **~97s sem, ~35s com**. É a
  diferença entre a diarização ser o gargalo e não ser.
- **`numThreads` fica em 4 de propósito.** Subir para 8 dá mais ~15%, mas 12 PIORA — o i5-1240P tem 4 P-cores e 8
  E-cores, e passar de 8 puxa os lentos. O joelho é específico desta máquina, então o padrão do ORT fica como está;
  o número está aqui para quem quiser tentar `TJS.env.backends.onnx.wasm.numThreads` na própria.
- **Cuidado ao medir: `py -m http.server` NÃO manda os cabeçalhos.** Qualquer número de tempo tirado com ele é
  de WASM single-thread e não é comparável com o do `servir.py` ou do `servir.mjs`. Um `crossOriginIsolated` no
  console diz na hora em qual dos dois você está. Foi para fechar essa armadilha que o `servir.py` entrou: a
  máquina de referência não tem Node, então sem ele o único caminho prático era justamente o lento.
- **Duas pegadinhas do `servir.py`, as duas medidas aqui.** (1) `ThreadingHTTPServer`, nunca `HTTPServer`: com um
  thread só, o keep-alive do navegador segura a única conexão e o servidor para de responder no meio do uso.
  (2) `allow_reuse_address = False` no Windows: o `TCPServer` liga `SO_REUSEADDR` por padrão, e no Windows isso
  permite bindar numa porta **já em uso**, então um segundo servidor sobe calado e os dois disputam as conexões,
  o que aparece como página que às vezes carrega e às vezes não. No POSIX a flag serve para não esbarrar no
  TIME_WAIT ao reiniciar, que é útil, então o desligamento é só no Windows.
- O COEP `require-corp` exige que todo recurso de outra origem seja limpo de CORS. Verificado: jsdelivr
  (biblioteca) e huggingface.co (modelos) passam, o worker da mesma origem recebe a política e o app carrega, sem
  erro no console. **Não ajuda em `file://`**, onde não há cabeçalho: lá o WASM segue em um thread só, e isso é
  mais um item no custo de escolher `file://` por conveniência de autorização.

## Loop de repetição do Whisper

Três coisas separadas, todas medidas:

- **A prévia ao vivo não é a transcrição.** O streamer emite os tokens de todas as janelas, inclusive os 5s de sobreposição de cada lado que a fusão descarta depois. Acumular esse texto dava 963 palavras contra 625 no `out.text` do mesmo trecho. Por isso `on_finalize` zera o `text`: a prévia mostra só a janela corrente.
- **A última janela alucina.** Quando o áudio acaba no meio de uma janela, o resto vai preenchido com silêncio e o Whisper entra em loop. Medido: cortar o áudio em 600s produziu `"os eua"` 108 vezes seguidas; deixando seguir até 700s, 5 ocorrências legítimas. `dropLoops()` remove essas repetições no nível de palavra antes de montar os turnos, guardando duas ocorrências e registrando quantas removeu.
- **Detectar loop por frequência global não funciona.** Num trecho real de 10 min, `"que a gente tem"` aparece 3 vezes espalhadas, que é fala normal. O que caracteriza loop é repetição **consecutiva**, então `loopScore()` mede a maior sequência de n-gramas repetidos em fila (limiar `LOOP_MIN = 8`).

`q8` aponta para `decoder_model_merged_quantized.onnx`, que **falha ao carregar** nesses repositórios. Use `int8`, que é a mesma quantização em outro arquivo. A precisão do decoder é configurável, mas `fp32` não é saída para texto repetitivo: ele também pula frases inteiras. Ver as medições de 25/12/2026.

Não foi possível testar WebGPU fora do navegador, então não se sabe se `q4` na GPU degenera onde `q4` na CPU não degenera.

## Outras decisões que não são óbvias

- **Encoder fp32, decoder q4 (WebGPU) / int8 (WASM)** — estabilidade numérica no encoder, memória e velocidade no decoder.
- **Barra de download agrega todos os arquivos em voo** num `Map` (`onProgress`), senão cada arquivo sobrescreve o anterior e a barra pula de 90% para 0%.
- **Progresso da transcrição local** ancorado em `on_finalize`. O avanço real da janela é `chunk − 2×stride` = 20s, porque o stride escalar vale dos dois lados. Com `return_timestamps:'word'` o modelo não emite tokens de timestamp, então `on_chunk_start` nunca dispara.
- **Timestamp fora de ordem é tão danoso quanto ausente**, e escapava porque `preencherTempos()` só olhava `null`. O whisper-base devolveu uma palavra em 50,0s seguida de outra em 40,0s, e os turnos saíram com a linha do tempo **andando para trás**, o que corrompe toda exportação. Por isso existe a passada de monotonicidade no fim de `preencherTempos()` e o `Math.max` no `last.end` de `buildTurns()`. Não remova achando redundante: o realinhamento também é avisado, porque tempo embaralhado é sintoma de o modelo ter se perdido naquela janela, e o texto de lá merece desconfiança.
- **Cobertura são duas checagens, porque há duas formas de perder conteúdo.** Palavras: compara `out.text` com `out.chunks` e pega o texto que o modelo produziu mas não chegou aos turnos. Tempo: pega o trecho onde o modelo não produziu nada, que a contagem de palavras não enxerga. A medida de tempo sozinha **subestima a perda em cerca de 3×**, porque os turnos interpolados se esticam por cima dos buracos: medido no mesmo áudio, o tempo dizia 87% quando 20% das palavras tinham sumido, e 83% quando eram 35%. Por isso a mensagem do tempo diz explicitamente que é piso, não medida.
- **Perda de dispositivo WebGPU** chega como texto interno do Dawn (`A valid external Instance reference no longer exists`), que não diz nada a ninguém — é a mesma armadilha do `ErrorEvent` vazio. `friendly()` traduz, e o `unhandledrejection` do worker passa por ele em vez de despejar a mensagem crua.
- Os cortes do OpenRouter procuram uma pausa nos últimos cinco segundos de cada bloco de três minutos.
- A estimativa remota usa o histórico por serviço após a primeira medição.
- **Falha de uma etapa.** Quem falha aborta a outra por `envio`, com o erro original como motivo. A diarização confere o sinal a cada janela. Se só a diarização falhar, o texto pronto é entregue sem falantes, ou com os do GreenPT nesse modo. No OpenRouter, a falha da diarização ainda interrompe os envios que faltam, para não gerar cobrança.
- **Os pesos do TAGARELA passam por `getModelFile` do parakeet.js, que grava no IndexedDB.** Medido em Chromium com um arquivo de 650 MB e cabeçalho de cache de um ano: o cache HTTP não o guarda, e duas visitas deram dois downloads. Com 20 MB, deram um. Com o modelo real, a segunda abertura baixou 642 MB antes da mudança e 0 MB depois, por servidor e em `file://`. O armazenamento é separado por endereço, então trocar a porta do servidor baixa tudo de novo.
- **TAGARELA e Small medidos em 21/12/2026** numa entrevista sintética de 63 s, com duas vozes do Piper (`faber` e `cadu`), 10 turnos e 161 palavras, em WASM com 4 núcleos: TAGARELA com 1,2% de erro de palavra e Small com 0,6%, ambos com 10 de 10 turnos e 2 locutores. É voz limpa e não prediz gravação real. Com uma voz por canal, ler só o primeiro canal deixava 60 das 161 palavras e 1 locutor. Com a média, 160 e 2.
- **Autorização de envio.** `decode()` redesenha a confirmação quando troca o áudio, o que desmarca a caixa. `carga` descarta o carregamento que não é o mais recente.
- As preferências v2 são filtradas na leitura. Nunca salvar a chave de API.
- **Concorrência**: flag `running` guarda `decode`, `loadUrl` e o botão de execução; iniciar com gravação em curso é recusado.
- `log()` faz `append` de nó, nunca `innerHTML +=`, porque `#log` é live region.
- **Detecção de hardware e sugestão de configuração** (passo 2, desde 30/08/2026): `lerSpecs()` lê o adapter WebGPU (`shader-f16`, `isFallbackAdapter`, vendor), `deviceMemory`, núcleos e cota de cache, tudo local. `sugerirCfg()` só codifica as medições deste arquivo: small em WASM quando há placa, base em WASM quando não há, medium nunca, turbo mencionado como experimento apenas quando a placa declara `shader-f16` (que o par fp16+fp16 exige). O padrão de fábrica é o small em WASM. A sugestão só muda algo pelo botão, e a escolha da pessoa nunca é sobrescrita. `isFallbackAdapter` é tratado como "sem GPU" e também desabilita a opção WebGPU, porque SwiftShader é mais lento que o WASM. Sinal ausente (Firefox e Safari não têm `deviceMemory`) vira "desconhecido" com sugestão conservadora, nunca erro. Conferido em 25/12/2026 no Chrome com a Iris Xe e com o WebGPU desligado: padrão da primeira visita, configuração salva em WebGPU preservada e o ciclo do botão.

## Parakeet como motor rápido: o que já foi investigado (09/08/2026)

Levantamento de um dia, para não ser refeito. O candidato é o **Parakeet TDT 0.6B v3** da NVIDIA (CC-BY-4.0, 25 idiomas incluindo português), que é transdutor com predição de duração: ele marca o texto enquanto escuta e **pula pedaços de áudio**, e é daí que vem a velocidade. Medido a 6,48% de erro contra 2,05% do small, com 21× a 70× tempo real.

- **Os dois apagões.** As 8 palavras que o Parakeet perdeu sumiram em **duas lacunas de exatamente 2,440 s**, idênticas ao milissegundo, enquanto todas as outras 24 lacunas do SRT ficam entre 0,000 e 0,240 s. É assinatura de bug, não de qualidade: sem eles o erro cai para **3,75%**. A hipótese é o próprio mecanismo de pulo passando por cima de fala real.
- **O transformers.js NÃO resolve isso, e não vai resolver empacotando modelo.** A partir da 4.2.0 ele tem Parakeet, mas só a classe `ParakeetForCTC` — conferido no bundle publicado, `ParakeetForTDT`, `TDT`, `RNNT` e `Transducer` aparecem **zero vezes**. Falta a arquitetura, não o artefato. E o Parakeet-CTC que ele suporta é **só inglês**; não existe CTC multilíngue. Esperar o `onnx-community` publicar a v3 em ONNX não desbloqueia nada.
- **O único TDT no navegador é o `FluidInference/fluidaudio-web`**, que escreveu o laço do transdutor em Rust/WASM com kernels WGSL à mão. Esse é o ativo escasso deles, não a velocidade. Versão 0.1.0, uma semana de vida, uma estrela — trate como protótipo.
- **O README deles mente sobre exigir empacotador.** O pacote publicado no npm é pré-compilado, com mapa de exportações por subcaminho, e o worker pool está dentro de um `try` que cai para decodificação em thread com um `console.warn`. Ou seja, deve carregar por CDN como a biblioteca do HuggingFace já carrega, inclusive em `file://`. **Não testado nessa configuração.**
- **O caminho sem escrever código** era o servidor `groxaxo/parakeet-tdt-0.6b-v3-fastapi-openai` (MIT, 212 estrelas), que expõe `POST /v1/audio/transcriptions` com `verbose_json` e lista `words`. Isso servia quando o app tinha o motor `remote` estilo OpenAI; **com o corte para dois motores, não há mais onde apontar**, então reaproveitar exigiria reintroduzir aquele motor. Ficam registradas as duas armadilhas, caso volte: o serviço de CPU está atrás de `profiles: ["cpu"]` no compose, e o servidor **não tem CORS** (o `main.py` só importa `FastAPI`).
- **Sortformer (diarização do fluidaudio) não compensa.** É CC-BY-NC-4.0, contra o CC BY 4.0 do modelo WeSpeaker atual, então **pioraria** o licenciamento. Tem teto de 4 locutores. O próprio código diz que o caminho de áudio longo é "a follow-up", enquanto os arquivos reais têm 38 min. E no teste ele marcou todos os segmentos visíveis como `spk0` embora reportasse "2 speakers" no resumo — não conclusivo, porque a lista completa nunca foi obtida.

## Serviços externos e WebGPU medidos em 21/12/2026

Laptop com Iris Xe, Chrome, `servir.py`. Entrevista sintética de 63,3 s com as vozes Maria e Daniel do Windows, 10 turnos, 161 palavras. É outro áudio, não comparável direto com o das vozes do Piper.

| motor | backend | decoder | erro de palavra | turnos |
|---|---|---|---|---|
| Small | WebGPU | q4 (padrão) | 11,8% | 10 |
| Small | WebGPU | fp32 | 16,8% | 10 |
| Small | WebGPU | int8 | parado em "Compilando shaders" por mais de 4 min | |
| Small | WASM | int8 (padrão) | 0,0% | 10 |
| Small | WASM | q4 | 11,8% | 10 |
| Small | WASM | fp32 | 16,8% | 10 |
| TAGARELA | WebGPU | int8 | 0,0%, 50 s | 10 |
| TAGARELA | WASM | int8 | 0,0%, 42 s | 10 |
| GreenPT green-s | | | 0,6%, 4 s | 7 |
| OpenRouter large-v3-turbo | | | 0,6%, 13 s | 10 |

- **O Small pula frases inteiras, e isso acompanha a precisão do decoder, não o backend.** q4 e fp32 erram igual em WebGPU e em WASM. O int8 acertou aqui, mas um áudio só não prova que ele seja seguro. A repetição com mais áudios está na seção seguinte.
- **A cobertura não via a perda**, porque a frase falta tanto em `out.text` quanto em `out.chunks`. `falaSemPalavras()` compara com a diarização, que ouviu o áudio por conta própria: soma a voz entre o começo de uma palavra e o da seguinte. O maior vão foi 0,92 s nas execuções sem erro e 2,0, 3,4 e 8,5 s onde faltou frase. O limiar de 1,8 s vem de um único áudio sintético, e hesitação longa em gravação real pode dar alarme falso.
- **O encoder INT8 do TAGARELA roda em WebGPU**, apesar de o `getParakeetModel` do parakeet.js forçar fp32 nesse caso. O app usa `fromUrls`, que não passa por essa troca. Na Iris Xe não houve ganho. Falta medir em placa dedicada.
- **GreenPT**: aceita chamada do navegador e devolve 2 falantes e pontuação, mas atribuiu 23 das 160 palavras ao falante errado, juntando perguntas e respostas curtas. Por isso a diarização local passou a valer também nesse modo.
- **OpenRouter**: o aviso de cobertura de tempo disparava com 84% sem faltar palavra, porque os tempos vêm justos e as pausas entre turnos contavam como buraco. Com diarização local, a cobertura passou a considerar só o tempo com voz, com folga de 0,25 s nas bordas de cada turno. Sem diarização, vale a conta antiga sobre o áudio todo. Conferido com resposta simulada nos tempos da chamada real, não com nova chamada paga: 96% sem perda, e 80% com aviso ao retirar um turno de 9 s. Uma pergunta de 2,6 s retirada não derruba a cobertura abaixo de 90%, e quem avisa é `falaSemPalavras()`. A voz sem texto que ela encontra também é descontada da cobertura mostrada, porque o turno se estica por cima da frase que falta.
- **Chamadas reais em 22/12/2026**, com áudio sintético: GreenPT com diarização local deu 10 turnos e cobertura de 100%, com 3 palavras na troca de turno no falante errado. Após a correção, nova chamada real com o mesmo áudio deu 10 turnos e nenhuma palavra no falante errado. OpenRouter com retenção zero foi atendido, com 10 turnos e cobertura de 100%.
- **Áudio sintético difícil em 22/12/2026** (3min35, 3 pessoas, 577 palavras, com sobreposição, eco, ventilador, telefone e respostas de uma palavra), antes da correção abaixo. O falante errado é a parcela das palavras transcritas:

| Serviço | Erro de palavra | Faltaram | Falante errado |
|---|---|---|---|
| OpenRouter large-v3-turbo | 4,5% | 16 | 6,0% |
| GreenPT green-s | 7,8% | 33 | não vale: rodou com 1 falante |
| TAGARELA WASM | 23,4% | 121 | 8,1% |

- **Trecho curto é comparado, não herdado.** Com menos de 0,7 s não entra no agrupamento, mas de 0,3 s para cima vai para o centro de voz mais parecido, com 0,1 s de folga de cada lado. Dos 11 trechos curtos desse áudio, herdar o vizinho acertava 4 e a comparação acerta 10, contando a regra de que o trecho coberto por outro inteiro é de outra pessoa. Com as palavras do gabarito, os erros de falante caem de 46 para 42 em 577, e as três respostas curtas do bloco de perguntas rápidas ficam certas. Limites que continuam: vozes parecidas em troca rápida caem num trecho só, e palavra em fala sobreposta vai para o trecho de maior probabilidade.

## Backend do Small medido em 25/12/2026

Laptop com Iris Xe, Chrome, `servir.py`, diarização desligada, encoder fp32. Quatro áudios sintéticos limpos, somando 674 palavras (dois com o roteiro de 21/12/2026 em gravações diferentes e dois com roteiros novos), e o áudio difícil de 22/12/2026, com 578. Números normalizados por extenso nos dois lados.

| Modelo | Backend | Decoder | Limpos: erro | Limpos: faltaram | Difícil: erro | Difícil: faltaram |
|---|---|---|---|---|---|---|
| Small | WASM | int8 (padrão) | 0,4% | 0 | 26,5% | 138 |
| Small | WebGPU | q4 (padrão) | 8,8% | 51 | 25,3% | 130 |
| Small | WebGPU | fp32 | 9,1% | 56 | 27,2% | 146 |
| Base | WASM | int8 (padrão) | 3,3% | 1 | 56,2% | 310 |

- **O padrão do Small passou a ser WASM, mesmo com placa.** Em áudio limpo, q4 pulou frases em três dos quatro áudios e fp32 em dois. O int8 não pulou em nenhum. O áudio original de 21/12 foi repetido e deu os mesmos 11,8%, 16,8% e 0,0%.
- **O fp32 deixou de ser recomendado contra repetição.** Ele perde blocos tanto quanto o q4. Nenhum loop apareceu nesses áudios, então o efeito dele sobre repetição não foi medido.
- **O int8 na CPU não resolve áudio ruim.** No difícil, os três perderam quase os mesmos blocos, o maior com 59 palavras seguidas. A causa não é só a precisão do decoder e continua sem investigação.
- **Velocidade:** com uma fila na placa e outra na CPU ao mesmo tempo, o Small ficou entre 0,9× e 1,1× em WebGPU e entre 0,6× e 1,1× em WASM, sem contar as execuções que incluíram download. Serve de ordem de grandeza, não de comparação fina.

## Falante por palavra medido em 25/12/2026

Parcela das palavras atribuídas à pessoa errada. São dois conjuntos:

- **Sintéticos:** sete áudios com gabarito e 1.592 palavras no GreenPT. Inclui o áudio difícil de 22/12/2026, um de troca rápida e um com três vozes, em que a terceira é uma das outras com o tom alterado.
- **Vozes reais:** quatro conversas montadas com leituras em português do MLS/LibriVox (domínio público), com 759 palavras, 2 ou 3 pessoas e cortes arbitrários. O gabarito é o tempo de cada recorte. Serviram para conferir. Os limites da conferência de voz foram escolhidos nos sintéticos, e a regra do texto sem pontuação e a cobertura de 75% foram ajustadas olhando os dois conjuntos.

| Palavras de | Sintéticos: antes | Sintéticos: agora | Vozes reais: antes | Vozes reais: agora |
|---|---|---|---|---|
| GreenPT green-s | 6,3% | 0,8% | 13,6% | 5,4% |
| TAGARELA WASM | 6,5% | 0,3% | 13,6% | 4,7% |
| Whisper Small WASM | 6,5% | 1,9% | 10,8% | 7,5% |
| GreenPT sem pontuação (simulado) | 6,4% | 3,5% | 13,6% | 5,0% |
| GreenPT em segmentos por frase (simulado) | 7,0% | 2,3% | 18,5% | 9,9% |

Número de falantes informado. Em automático, as vozes reais dão o mesmo resultado, e os sintéticos com GreenPT caem só de 11,4% para 9,5%, porque nos dois áudios de três pessoas o agrupamento acha duas.

**Comparação com outros projetos.** Lidos em 25/12/2026, com as palavras do GreenPT. As três primeiras linhas usam os nossos trechos e mudam só a atribuição. A quarta troca também a diarização, com `pyannote.audio` 4.2.0 e o modelo `community-1`. Parcela no falante errado:

| Método | Sintéticos, informado | Sintéticos, automático | Reais, informado | Reais, automático |
|---|---|---|---|---|
| WhisperX e aTrain: maior interseção com a palavra | 6,4% | 11,4% | 12,9% | 12,9% |
| noScribe: menor trecho que cobre 80%, aplicado por palavra | 6,0% | 11,0% | 12,9% | 12,9% |
| whisper-diarization: início da palavra e maioria da frase | 7,0% | 12,1% | 18,6% | 18,6% |
| pyannote community-1 com atribuição do WhisperX | 5,6% | 7,2% | 11,1% | 14,6% |
| D·Gravador | 0,8% | 9,5% | 5,4% | 5,4% |

- **A receita é a mesma nos projetos lidos:** diarização e transcrição separadas, unidas pelo tempo. A frase como unidade também existe no whisper-diarization. A comparação de voz por frase não apareceu em nenhum deles.
- **O community-1 conta melhor os falantes no áudio de três vozes** (achou 3, e aqui saem 2), mas achou 4 no áudio difícil, que tem 3. O agrupamento dele (VBx com PLDA) é o candidato para melhorar o automático.
- **O community-1 cabe no navegador sem Pyodide.** O Pyodide não lista PyTorch nem onnxruntime entre os pacotes. Já existe conversão para ONNX de 33 MB, CC BY 4.0, em [daniel-g-c/scriba-models](https://huggingface.co/daniel-g-c/scriba-models). Não foi testada aqui. O código do Scriba é GPL-3.0, então o VBx teria de partir do original, Apache-2.0.
- **Tempo:** a conferência levou 5,4 s em 3min35 de áudio, contra 19,3 s da diarização. Entra na estimativa como parte dela.
- **O que ainda erra:** frase em que a pontuação junta duas pessoas, e fala sobreposta. Nas vozes reais, os cortes arbitrários deixam a pontuação pior que numa entrevista. Por outro lado, cada voz vem de uma gravação diferente, o que facilita a comparação.

## Áudio longo no GreenPT medido em 25/12/2026

Conversas montadas com leituras em português do MLS/LibriVox, com ruído, eco e silêncios longos. Chamadas reais ao green-s, com o idioma informado.

| Áudio | Resposta em | Palavras que faltam | Trechos de fala pulados (2,5 s ou mais) | Falante errado: serviço | Falante errado: app |
|---|---|---|---|---|---|
| 1 h, 2 vozes, SNR de 20 dB | 27 s | 7,1% | 31, somando 203 s | 0,2% | 0,1% |
| 1 h, 3 vozes, SNR de 13 dB, uma longe do microfone e 5 min com SNR de 2 dB | 28 s | 14,1% | 33, somando 391 s | 21,7% | 0,6% |
| 2 h, 2 vozes, 230 MB | 73 s | 7,9% | 64, somando 460 s | 21,0% | não medido |

- **Não houve limite de tamanho, laço de repetição, tempo desalinhado nem piora ao longo do áudio.** O defeito é a frase pulada, com confiança alta nas vizinhas.
- **A causa é a qualidade do som, não a duração.** Os mesmos 10 minutos perderam 12,7% das palavras com ruído e eco e 3,6% sem eles. Um trecho de 3 minutos enviado sozinho perdeu mais do que dentro do arquivo de 1 hora.
- **Volume.** Com a fala a -67 dBFS, faltaram 91% das palavras. Com o volume normalizado, 7,6%. `ganhoDeVolume()` só age abaixo de -35 dBFS. O ponto exato em que o serviço começa a perder texto não foi medido.
- **Reenvio.** `recuperarPulados()` junta os trechos com 2,5 s ou mais de voz sem palavra, com 1 s de margem e 1 s de silêncio entre eles, num pedido só. No áudio de 1 hora com 2 vozes, os trechos escolhidos pelo app somam 217 s. As palavras que faltam caem de 7,1% para 4,1%, as que sobram sobem de 3,9% para 4,7%, e os trechos pulados caem de 31 para 19, somando 72 s. Medido com o pedido real do app ao serviço, que respondeu em 4 s.
- **Idioma errado** devolve texto vazio com resposta 200. Ruído puro e música também, sem texto inventado.
- **Tempo do app:** 13 min para cada áudio de 1 hora em WASM, com os dois rodando ao mesmo tempo no i5-1240P.

## Refazer os falantes na tela (25/12/2026)

`diarize()` guarda as vozes e a árvore de fusões, que não depende do número de falantes. `segs.voz.separar(k, exemplos)` corta a árvore de novo e refaz os rótulos, e `buildTurns()` remonta os turnos. Num áudio de 1 hora com 1.562 janelas, cada troca de número levou de 0,7 a 1,2 s no Chrome, depois dos 9min41 da primeira passagem. O automático achou 6 falantes ali, com 181 palavras erradas; com 3 informados, foram 34 de 7.127.

- **Correção como exemplo.** `calibrar()` prende as janelas das falas corrigidas à pessoa apontada, soma essas vozes ao grupo dela e redistribui as outras janelas até ninguém mudar de lugar. Começar o grupo só pelos exemplos foi testado e descartado: uma interrupção curta usada como segundo exemplo levava os erros de 15 para 454.
- **Nome e voz.** `nomear()` faz cada grupo herdar a pessoa com quem mais coincide, para um nome escrito na tela não passar para outra voz quando o número muda.

Palavras no falante errado, simulando alguém que corrige a pior fala e manda refazer:

| Áudio | Ponto de partida | Antes | Após 1 correção |
|---|---|---|---|
| Sintético difícil, 3 vozes | automático achou 2 | 101 de 544 | 15 |
| Sintético, 3 vozes | automático achou 2 | 58 de 174 | 7 |
| Vozes reais, 3 vozes | 2 informados | 53 de 194 | 2 |
| 1 h, 3 vozes | 2 informados | 2.228 de 7.127 | 40 |

A correção não desfaz uma pessoa partida em dois grupos. No áudio de 1 hora em automático, cinco correções só baixaram os erros de 181 para 118. Nesse caso, escolha o número de falantes ou dê o mesmo nome aos dois.

## Azure medido em 26/12/2026

Chamadas reais, com os áudios sintéticos e de domínio público dos testes anteriores. Os números do GreenPT são das respostas de 25/12/2026 para os mesmos arquivos, sem o reenvio de trechos pulados.

| Áudio | Azure, faltam | GreenPT, faltam | Vãos de voz de 2,5 s ou mais, Azure | GreenPT |
|---|---|---|---|---|
| 1 h, 2 vozes, ruído leve | 2,5% | 7,1% | 7, somando 23 s | 31, somando 203 s |
| 1 h, 3 vozes, mais ruído, com 5 min de ruído acima da voz | 5,2% | 14,1% | 15, somando 111 s | 33, somando 391 s |

- **Texto:** nos sete áudios sintéticos, com 1.637 palavras, 2,4% de erro contra 4,0%. Em cinco deles, os dois empatam. A diferença está no de três vozes, 1,7% contra 2,8%, e no difícil, 4,0% contra 8,1%.
- **Falantes:** com o número informado, 0,6% das palavras no falante errado nos sintéticos e 6,0% nas vozes reais. O GreenPT deu 0,8% e 5,4% com a mesma versão da diarização.
- **1 hora pelo app:** com a resposta real do Azure repetida no Chrome, 10 min no total, quase tudo da separação de falantes no dispositivo. Com 2 falantes informados, 0,1% das palavras no falante errado.
- **Tempo do serviço:** 17 s e 25 s para 1 hora, contando o envio de 115 MB. Áudios de 1 a 4 minutos voltam em 1 a 2 s. Com `locales` vazio, cerca de 11 s.
- **Volume baixo:** o áudio com a fala a -67 dBFS voltou sem nenhum erro. A amplificação feita para o GreenPT não é usada aqui.
- **Reenvio de trechos pulados:** testado e descartado. Nos 7 vãos do primeiro áudio, voltaram 11 palavras, e 9 estavam no gabarito. Nos 15 do segundo, 55 e 31, ou seja, no trecho ruim o serviço inventa texto. Os vãos continuam aparecendo no log.
- **Região:** a chave de Brazil South deu 401 em `eastus` e `westeurope`.
- **Limite por pedido:** o guia fala em 5 horas e 500 MB, e a referência da API em 2 horas e 250 MB. O app corta em 1h50, que ocupa 211 MB.
- **Faixa F0:** a [tabela de limites](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/speech-services-quotas-and-limits) não oferece a transcrição rápida nela.
- **Preço:** US$ 0,36 por hora em `brazilsouth`, lido na API pública de preços da Microsoft.

## Não verificado

Separação de falantes por frase em entrevista real, com todos no mesmo microfone. Separação de falantes em áudio de 2 horas no navegador. Áudio de mais de 1h50 no Azure com chamada real, e idiomas além do português nele. Áudio longo no OpenRouter e o aviso de voz sem texto em gravação real. O Small em WASM contra WebGPU numa placa dedicada, com os áudios de 25/12/2026. O large-v3-turbo em placa dedicada.

## Convenções

- UI, comentários e mensagens em **pt-BR**. Sem travessão nos textos de interface.
- Toda interpolação em `innerHTML` passa por `esc()`.
- Estado de configuração vive em `S`, persistido em `webgpu-transcribe.settings.v2`; `cfg()` devolve o retrato usado pela execução.

## Teste manual mínimo

Na raiz, execute `py scripts/servir.py` ou `node scripts/servir.mjs` para testar com COOP/COEP e WASM multithread. O comando `py -m http.server` omite esses cabeçalhos, o que altera o desempenho da diarização. Teste também em `file://`, onde o app pode executar o processamento na própria página. Para testar esse caminho sem `file://`, injete `window.Worker = function(){ throw 0 };` antes dos scripts do app.

1. Percorrer os cinco passos e verificar a validação de chave, áudio e confirmação de envio.
2. Motor local em WebGPU e em WASM; trocar de modelo recarrega, repetir não.
3. Verificar os três modos externos, troca de chave, tempos dos trechos, histórico e exportação.
4. Diarização ligada com `nspk=0` e com `nspk=2` num áudio de duas pessoas; renomear locutor; trocar o número de falantes no resultado, corrigir uma fala inteira e só uma frase, refazer e descartar; os 4 exports.
5. Áudio longo (30 min ou mais): a aba não trava e a barra progride nas duas etapas.
6. Máquina sem WebGPU: aviso no passo 2, opção desabilitada e o bloco "Sugestão para esta máquina" apontando base em WASM. Em máquina com GPU, o bloco deve dizer se há fp16 e o botão "Aplicar sugestão" deve aparecer só quando a escolha atual diverge da sugerida.
7. Durante uma execução, arrastar arquivo, Enter no campo de URL e gravar não interferem.
8. **Regressão de qualidade**: rodar o clipe sintético de 2 min (receita em "Qualidade medida contra gabarito") e conferir contra os números da tabela. O small deve dar ~2% de erro, 16 turnos e nenhum aviso. **Atenção ao número de cobertura que a interface mostra: ele é `Math.min(cobPalavras, cobTempo)`, e no gabarito o esperado é ~94%**, porque as 15 pausas de 0,40s são 5% do clipe por construção. Isso vale sem diarização. Com ela, as pausas saem da conta e o número sobe. 94% não é regressão: o aviso de tempo só dispara abaixo de 90% e o de palavras abaixo de 95%. O que é regressão é **aviso**, não o número. Qualquer aviso de cobertura ou de tempo fora de ordem ali é regressão.

9. **Costura da segmentação, sem baixar modelo.** Em uma cópia de teste de `assets/diarization.js`, injete modelos simulados e passe o PCM sintético a `diarize(audio, nspk)`. O segmentador falso devolve `{logits:{dims:[1,F,7],data}}`, com `F = floor((n-991)/270)+1`. O modelo de embeddings falso lê o recorte para embutir a verdade. Use um callback de log na fábrica. Como controle, reduza `PERMS` a `[[0,1,2]]` e verifique a fragmentação e a perda de aproximadamente 2 s na emenda.

Para medir a diarização fora do navegador, extraia o PCM com `ffmpeg -i entrada -ac 1 -ar 16000 -f f32le pcm.raw` e rode as funções `montarArvore()` e `cortar()` contra ela em Node com o mesmo janelamento.

**Teste no navegador de verdade.** Node não executa WebGPU, e foi só abrindo o app no Chrome que apareceram o rótulo de tamanho congelado e a saída vazia do encoder fp16. Sirva com um estático qualquer e use a entrada por URL para carregar um clipe do próprio servidor, que exercita o mesmo caminho de um arquivo local sem depender de seletor de arquivo.
