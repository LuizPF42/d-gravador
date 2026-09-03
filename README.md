# WebGPU Transcribe

Transcrição de áudio com diarização (quem disse o quê) em um único `index.html`. Sem build, sem servidor, sem dependência instalada. A interface é um assistente de 5 passos: Modelo, Configurações, Arquivos, Estimativa, Confirmação.

O processamento roda num Web Worker quando o navegador permite, e aí a página continua respondendo enquanto trabalha. Onde worker não é permitido, como ao abrir o arquivo direto do disco, o app cai sozinho para execução na própria página, com o mesmo resultado.

## Dois motores

| Motor | Onde roda | Áudio sai da máquina | Custo |
|---|---|---|---|
| **Navegador** | Whisper + pyannote via [transformers.js](https://github.com/huggingface/transformers.js) em WebGPU (WASM como reserva) | Não | R$ 0 |
| **Portal** | WhisperX numa GPU do portal de serviços do LabDados: transcrição e diarização juntas, na mesma passada | Sim | ~R$ 0,03 por minuto |

A escolha é deliberadamente binária. **Navegador** é para material sensível, porque nada é enviado a lugar nenhum e não há serviço, contrato nem terceiro envolvido. **Portal** é para quando a qualidade precisa ser a melhor possível e o áudio é material que pode ser processado na infraestrutura da instituição.

Não há mais motores de API genéricos (OpenAI, Groq, Azure OpenAI, Replicate). Eles existiram durante o desenvolvimento e foram removidos: o objetivo deste repositório passou a ser combinar o processamento local com um único destino interno.

## Para quem administra o portal

**Esta é a parte que precisa de ação do outro lado.** O app é uma página que roda dentro do navegador, sem servidor intermediário, e por isso depende de três liberações de CORS que hoje bloqueiam a chamada. Sem elas o navegador barra a requisição antes de a chave sequer ser enviada, e o erro que aparece parece falha de rede.

Medido em 10/08/2026 contra a API do portal: o middleware de CORS **está funcionando**, mas a lista de origens só contém o frontend. Uma sondagem com a origem do frontend devolve `200` com `access-control-allow-origin`; com `null` (arquivo local) ou `http://localhost:8099` devolve `400` sem esse cabeçalho.

As três liberações:

**1. Na API do portal**, acrescentar estas duas origens à lista permitida:

```
null
http://localhost:8099
```

São duas porque o app tem dois modos de uso, e vale conceder os dois:

- `null` é o que o navegador envia quando a página é aberta **como arquivo local**, com duplo clique. É o modo que o projeto trata como requisito, porque é o que dispensa qualquer instalação. Em contrapartida é uma origem ampla: ela vale para qualquer arquivo HTML local, em qualquer máquina. Quem tiver a chave de API entra; quem não tiver, não — mas é justo considerar isso antes de conceder.
- `http://localhost:8099` é o que aparece quando a pasta é **servida** antes de abrir (`py -m http.server 8099`). É origem específica e de aprovação mais tranquila, ao custo de rodar um comando antes de usar.

Se só uma for concedida, tudo bem: o app funciona nos dois modos, e quem usa se adapta ao que estiver liberado.

> **Detalhe que custa tempo:** o portal responde `access-control-allow-credentials: true`. Com isso ligado o FastAPI **se recusa a ecoar `"*"`**, então tentar resolver com `allow_origins=["*"]` continua falhando, sem mensagem que explique. A lista precisa ser explícita.

Não adianta hospedar a página em domínio próprio para evitar isso. O GitHub Pages não publica de repositório privado no plano gratuito e, mesmo quando publica, deixa o site acessível na internet, o que não é o que se quer aqui.

**2. Na conta de armazenamento**, regra de CORS permitindo `PUT`, com as mesmas origens, porque o upload vai direto para o Blob via URL assinada, sem passar pela API.

**3. Na mesma conta**, regra permitindo `GET`, para o app baixar o `result_url`.

Só a primeira está no código do portal; as outras duas são configuração do Azure Storage, em outro lugar do painel. **Se apenas a primeira for feita, a execução cria o pedido e falha no envio do áudio**, com erro que parece de rede — o app tenta explicar isso na mensagem, mas é a armadilha mais provável.

### O que o app espera de volta

O motor consome o fluxo já documentado no `openapi.json` do portal: `POST /api/v1/uploads/sas` → `PUT` no Blob → `POST /api/v1/requests` → polling em `GET /api/v1/requests/{id}` → `GET result_url`. Autenticação por `x-api-key`.

O ponto que importa para a qualidade: **o resultado precisa ser JSON com `segments[]`, cada um com `speaker`, `start`, `end` e `text`.** É desse campo `speaker` que sai a separação de falantes. Se o resultado vier como texto corrido ou SRT, a transcrição aparece, mas num locutor só, e o app avisa no log — essa informação não tem como ser recuperada depois.

### Teste de aceite

Este comando prova que a liberação 1 funcionou, sem precisar abrir o app. Basta aparecer uma linha `access-control-allow-origin` na saída:

```bash
curl -i -X OPTIONS https://SEU-PORTAL/api/v1/requests -H "Origin: null" -H "Access-Control-Request-Method: POST" -H "Access-Control-Request-Headers: x-api-key,content-type"
```

Hoje esse mesmo comando devolve `400` e **nenhuma** linha `access-control-allow-origin`, que é exatamente o bloqueio. Trocando `Origin: null` pela origem do frontend do portal ele devolve `200` com o cabeçalho, o que mostra que o middleware está certo e só falta a entrada na lista.

As liberações 2 e 3 não têm teste equivalente por fora, porque dependem de uma URL assinada válida. Elas aparecem na primeira execução real: o pedido é criado e o envio do áudio falha.

## Modelos do motor Navegador

Os modelos são baixados uma vez do HuggingFace e ficam no cache do navegador, então depois disso funciona sem internet.

O app lê o hardware da máquina (placa de vídeo, suporte a fp16, memória, núcleos) e mostra no passo 2 uma sugestão de modelo e backend, aplicada sozinha na primeira visita. A leitura acontece só no navegador e nada é enviado a lugar nenhum.

| Modelo Whisper | Download em WebGPU | Velocidade medida (RTX 3060) |
|---|---|---|
| tiny | 114 MB | — |
| base | 197 MB | 2,2× tempo real |
| **small** | **559 MB** | **2,1× tempo real** |
| medium | 1620 MB | 1,4× tempo real |
| large-v3-turbo | 1614 MB | sem teste local ainda |

**Comece pelo small.** Ele roda praticamente na mesma velocidade do base e erra bem menos, porque o base é pequeno demais para ocupar a placa de vídeo. Medido contra gabarito num clipe sintético de 2 minutos: 2,05% de erro de palavra, cobertura de 100%, 16 de 16 turnos com o locutor correto.

O **medium não deve ser usado**. Ele devolve timestamp degenerado em algumas janelas e perde blocos inteiros de texto: no mesmo gabarito entregou 65% das palavras, com um bloco contíguo de 55 palavras desaparecido. A linha do tempo sai contínua e plausível, o que torna a perda invisível para quem lê.

O **large-v3-turbo passou a carregar em fp16** no WebGPU (encoder e decoder, 1,6 GB no total). Antes ele exigia o encoder fp32 de 2,4 GB, que estourava o teto de 4 GB do runtime de 32 bits: baixava os 2,7 GB e congelava na criação da sessão. A configuração nova foi demonstrada funcionando no projeto da biblioteca com este mesmo modelo, mas ainda não foi validada nesta máquina, e exige placa de vídeo com suporte a fp16. Na CPU (WASM) ele segue no encoder fp32 e segue travando.

Os tamanhos são grandes porque o encoder dos demais modelos precisa rodar em fp32. Testado numa RTX 3060 com whisper-base: toda quantização de encoder quebra a saída em WebGPU — fp16 devolve uma palavra, q4 entra em loop, int8 nem carrega. O turbo é a exceção descrita acima: lá o par usado é fp16+fp16.

## Como usar

**Funciona clicando duas vezes no `index.html`.** Em `file://` o navegador dá à página uma origem opaca e não deixa criar Web Worker, então o app detecta isso sozinho e roda o processamento na própria thread da interface. O resultado é o mesmo; o custo é que a página trava por instantes durante a execução.

Para a versão fluida, sirva a pasta e abra `http://localhost:8099`:

```bash
py servir.py
```

No Windows use `py`: o `python` costuma ser o atalho vazio da Microsoft Store. Se preferir Node, o repositório traz `node servir.mjs`, que faz o mesmo.

**Servir vale bem mais que fluidez, e por um motivo que não é óbvio.** O `servir.py` manda dois cabeçalhos (`Cross-Origin-Opener-Policy` e `Cross-Origin-Embedder-Policy`) que autorizam o navegador a usar **vários núcleos do processador**. Sem eles, o runtime que executa os modelos roda em um núcleo só. Medido num i5-1240P: a separação de falantes fica **cerca de 3× mais rápida** com os cabeçalhos, porque a parte mais caro dela (calcular a impressão digital de cada voz, 90% do tempo) é justamente a que estava presa num núcleo.

Não use `py -m http.server`: ele serve igual, mas sem os cabeçalhos. Para saber em qual dos dois você está, digite `crossOriginIsolated` no console do navegador. Ao abrir o arquivo direto do disco não há cabeçalho nenhum, e aí o processamento segue em um núcleo só.

Servir também é o que faz o **microfone** funcionar, porque o navegador só libera captura de áudio em `https://` ou `http://localhost`.

Depois é só seguir os passos. Entrada por arquivo, arrastar e soltar, microfone ou URL direta. Saída em turnos por locutor na tela, com exportação em TXT, SRT, VTT e JSON. Clicar no nome do locutor renomeia.

## Diarização

No motor **Navegador** ela roda localmente, em três etapas:

1. **Detecção de fala** com `pyannote-segmentation-3.0` em janelas de 10 segundos, que é o tamanho em que o modelo foi treinado. As janelas se sobrepõem pela metade e a região comum é fundida pela média, então cada instante tem duas medições em vez de uma.
2. **Identificação de voz** com `wespeaker-voxceleb-resnet34-LM`.
3. **Agrupamento** aglomerativo (average linkage, distância cosseno) dos embeddings.

**A fala sobreposta conta.** O modelo classifica cada pedacinho de áudio em 7 categorias: ninguém falando, locutor 1, 2, 3, e três combinações de duas pessoas falando ao mesmo tempo. Uma versão anterior descartava as combinações, e com isso todo trecho em que duas pessoas se atropelavam desaparecia da separação de falantes. Agora a probabilidade da combinação entra nas duas pessoas envolvidas, que é a leitura correta: um pedaço marcado como "locutor 1 e locutor 2" é evidência a favor dos dois.

Em troca, os momentos de atropelo são ignorados no cálculo da voz, porque um recorte dali misturaria duas pessoas num vetor só. Quando um trecho não tem nenhum instante limpo, ele é usado mesmo assim e o log avisa.

**Os rótulos de locutor valem só dentro de cada janela**, então o locutor 1 de uma pode ser o locutor 2 da seguinte. Antes de fundir, o app testa as 6 combinações possíveis e fica com a que casa melhor na sobreposição. Isso não é detalhe: num teste com resposta conhecida, desligar esse casamento fragmentou 2 trechos em 4 e **apagou quase 2 segundos de fala** na emenda entre janelas, porque a média misturou a voz de um com o silêncio do outro e caiu abaixo do limite de detecção.

No motor **Portal** ela não roda aqui: o WhisperX já devolve o locutor junto do texto, e refazer localmente seria trabalho jogado fora.

**Informe o número de falantes se você souber.** Numa entrevista você sabe que são 2, e com isso o agrupamento é cortado exatamente nesse ponto em vez de adivinhado por limiar.

Os embeddings saem de uma janela deslizante de 3 segundos a cada 2 dentro da fala, e não um por trecho: essa densidade é o que torna o agrupamento estável. Grupos com poucos membros são reatribuídos ao centróide do grupo grande mais próximo.

Validado em 4 casos com verdade conhecida: 12 acertos em 12 entre automático, K informado igual a 2 e K informado igual a 3. Numa reunião real de 37,5 minutos: **25 segundos e 364 MB de pico**, encontrando os 2 falantes corretos.

## Estimativa de tempo e custo

O app mede a velocidade real de cada configuração a cada execução e guarda no navegador. A partir da segunda vez a estimativa do passo 4 usa a sua velocidade medida em vez de um chute.

Para o Portal a estimativa é grosseira por natureza: ela não tem como prever quanto tempo o pedido fica aguardando aprovação, nem o cold start do serviço, que vai de 2 a 15 minutos quando a GPU está desligada.

## Privacidade

A chave do portal e os dados do pesquisador ficam só no `localStorage` deste navegador e são enviados apenas ao endereço configurado. No motor **Navegador** nada sai da máquina. No motor **Portal** o áudio é enviado e fica sujeito às regras de retenção do serviço, o que merece atenção em material sensível como entrevista de pesquisa com termo de consentimento.

## Se a transcrição sair repetitiva

O Whisper às vezes entra em loop e repete a mesma expressão dezenas de vezes, principalmente na última janela do áudio, que vai quase toda preenchida com silêncio. O app remove essas repetições antes de montar o resultado e avisa quando isso acontece. Se ainda assim o texto sair repetitivo, vá em configurações avançadas e mude a **precisão do decoder** para `fp32`, ou use um modelo maior.

O texto que aparece durante o processamento é apenas uma **prévia da janela corrente** e mostra repetição por natureza, porque inclui as sobreposições entre janelas que são descartadas na montagem final. Julgue o resultado pelo texto final, não pela prévia.

## O que aproveitamos do Transcritório?

O [Transcritório](https://github.com/antrologos/Transcritorio) (Rogério Jerônimo Barbosa, IESP-UERJ/CERES, MIT) resolve o mesmo problema deste repositório por outro caminho: é um programa de desktop em Python que se instala na máquina, com WhisperX, pyannote e um estúdio de revisão completo. Este aqui é uma página de navegador de arquivo único. São arquiteturas incompatíveis, e **nenhuma linha de código dele foi copiada para cá.**

Mesmo assim ele foi decisivo, de um jeito indireto que vale registrar.

**Ele nos levou ao `onnx-asr`.** O Transcritório usa a biblioteca [`onnx-asr`](https://github.com/istupakov/onnx-asr) (Ilya Stupakov, MIT) para rodar o Parakeet. Ao ler o código dele para entender essa parte, descobrimos que o `onnx-asr` também reimplementa o pyannote em matemática de vetores pura, sem PyTorch e sem GPU. **É de lá que veio a costura das janelas de diarização desta versão**, portada quase linha por linha:

| do `onnx-asr` | o que virou aqui |
|---|---|
| `merge_spk_probs` | a marginalização do powerset, que recuperou a fala sobreposta |
| `reorder` | o casamento dos rótulos locais por permutação |
| `fuse` | a fusão pela média na região de sobreposição |
| `_find_segments` | a binarização por histerese (entra em 0,5, sai em 0,35) |

Uma divergência consciente: o `onnx-asr` soma a diferença no eixo do tempo **antes** do módulo, o que deixa uma voz no começo cancelar a outra no fim. Aqui o módulo vem primeiro, que é o critério do `permutate()` do pyannote e não admite esse cancelamento.

Do [`pyannote-audio`](https://github.com/pyannote/pyannote-audio) (CNRS, MIT) veio direto a regra de tirar a fala sobreposta do cálculo de voz, com o mesmo fallback de usar o trecho inteiro quando não sobra nada limpo.

**Ele nos poupou de reescrever 763 linhas.** Ler a diarização do Transcritório mostrou que ele chama o pipeline real do pyannote; seguir daí até o código-fonte do pyannote mostrou que o agrupamento deste repositório **já implementava a mesma mecânica** (a heurística de `min_cluster_size`, o corte no limiar, a separação entre grupos grandes e pequenos, a reatribuição ao centróide mais próximo). Havia um plano de portar aquilo. Não precisava.

**Ele reclassificou o Parakeet no navegador.** O laço de decodificação do transdutor TDT, que parecia exigir uma arquitetura nova na biblioteca de modelos, são **~30 linhas** no `onnx-asr` mais uma especialização de 2 linhas, e o pré-processamento de áudio já vem como grafo ONNX. Ou seja: é viável. O que barra hoje é outra coisa, o encoder de 2,27 GB em fp32 sem variante quantizada publicada, que estoura a memória do navegador. Não implementado, mas deixou de ser um problema de arquitetura e passou a ser um problema de tamanho de arquivo.

### O que olhamos e decidimos não trazer

- **A métrica de cobertura dele.** É `último timestamp ÷ duração`, que só detecta corte no fim do áudio. As duas checagens deste repositório são mais rigorosas, porque a perda perigosa é o bloco que desaparece no meio e deixa a linha do tempo contínua e plausível.
- **O fatiamento do Parakeet dele** (janela de 170 s, 5 s de sobreposição, emenda no ponto médio sempre em fronteira de palavra). É um bom algoritmo, mas só faz sentido quando existir Parakeet aqui.
- **O projeto em pasta no disco e o estúdio de revisão em Qt.** São o produto dele, e dependem de escrita em disco e de janelas nativas. Uma página de navegador não sustenta isso, e tentar imitar daria uma versão pior da mesma coisa.

### O caminho de volta

Na direção contrária há uma lacuna clara: o Transcritório mede velocidade em detalhe e **não mede acurácia em nenhum lugar** do repositório, e o motor Parakeet dele está marcado como experimental justamente à espera dessa comparação. Este repositório tem clipe de gabarito reproduzível e taxa de erro medida por modelo. É a contribuição mais óbvia a oferecer, e é medição, não código.

> Os três projetos citados são MIT, o que torna o porte limpo desde que a origem seja creditada, que é o propósito desta seção. **Este repositório ainda não tem arquivo `LICENSE`**, e isso vale resolver antes de qualquer contribuição em qualquer direção.

## Histórico

As mudanças, com as medições que as justificam, estão no [`CHANGELOG.md`](CHANGELOG.md). As notas técnicas de decisão, incluindo o que foi testado e descartado, estão no [`CLAUDE.md`](CLAUDE.md).

## Limitações conhecidas

- **A costura das janelas de diarização é recente e não foi validada em gravação real.** Ela foi testada com dados fabricados de resposta conhecida e num clipe sintético de 2 minutos, mas não nas reuniões reais de 38 minutos. O sinal a observar é o número de trechos e a atribuição de locutor em trecho de atropelo.
- **O motor Portal nunca foi executado contra o serviço.** Ele segue o contrato do `openapi.json` do portal, mas nenhuma linha desse caminho foi testada de ponta a ponta, porque a CORS bloqueia antes. O motor Navegador está testado e funcionando.
- **YouTube não é suportado.** O YouTube não entrega áudio a páginas de navegador. Baixe com `yt-dlp -x "URL"` e carregue o arquivo.
- A diarização automática se apoia num limiar de distância entre vozes, então um participante que fala muito pouco pode ser absorvido por outro. Sempre que souber o número de falantes, informe.
- Um caractere multibyte ocasionalmente sai partido no timestamp por palavra (um caso em 4911 palavras). Sem correção limpa conhecida.
