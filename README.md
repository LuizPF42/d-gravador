# WebGPU Transcribe

Transcrição de áudio com diarização (quem disse o quê) em um único `index.html`. Sem build, sem servidor, sem dependência instalada. A interface é um assistente de 5 passos: Modelo, Configurações, Arquivos, Estimativa, Confirmação.

O processamento roda num Web Worker quando o navegador permite, e aí a página continua respondendo enquanto trabalha e **transcrição e diarização rodam ao mesmo tempo**, com o tempo total sendo o da etapa mais lenta e não a soma. Onde worker não é permitido, como ao abrir o arquivo direto do disco, o app cai sozinho para execução na própria página, com o mesmo resultado.

## Três motores

| Motor | Onde roda | Áudio sai da máquina | Custo |
|---|---|---|---|
| **Navegador** | Whisper + pyannote via [transformers.js](https://github.com/huggingface/transformers.js) em WebGPU (WASM como reserva) | Não | R$ 0 |
| **API (BYOK)** | Transcrição em OpenAI / Groq / Azure OpenAI / servidor compatível. **Diarização continua local.** | Sim | ~US$ 0,0007 a 0,006 por minuto |
| **WhisperX** | Transcrição e diarização juntas em GPU na Replicate | Sim | ~US$ 0,0058 por minuto + cold start |

No motor Navegador os modelos são baixados uma vez do HuggingFace e ficam no cache do navegador, então depois disso funciona sem internet.

| Modelo Whisper | Download em WebGPU | Velocidade medida (RTX 3060) |
|---|---|---|
| tiny | 114 MB | — |
| base | 197 MB | 2,2× tempo real |
| **small** | **559 MB** | **2,1× tempo real** |
| medium | 1620 MB | 1,4× tempo real |
| large-v3-turbo | 2749 MB | travou no teste |

**Comece pelo small.** Ele roda praticamente na mesma velocidade do base e erra bem menos, porque o base é pequeno demais para ocupar a placa de vídeo.

O **medium** carrega e transcreve melhor, mas numa execução os timestamps por palavra saíram errados e todos os turnos foram parar num locutor só. Está disponível para testar, com essa ressalva.

O **large-v3-turbo travou** aqui: o encoder fp32 dele tem 2,4 GB, e o runtime do navegador é de 32 bits com teto de 4 GB, então ele baixa os 2,7 GB e congela na criação da sessão. Como o medium (1,6 GB) carrega, o limite fica em algum ponto entre os dois. Continua na lista, com aviso, para quem quiser tentar na própria máquina. Para qualidade de large-v3 sem esse risco, use o motor de API com o `whisper-large-v3-turbo` da Groq, que custa cerca de R$ 0,14 numa reunião de 38 minutos.


Os tamanhos são grandes porque o encoder precisa rodar em fp32. Testado numa RTX 3060: toda quantização de encoder quebra a saída em WebGPU — fp16 devolve uma palavra, q4 entra em loop, int8 nem carrega. Como o encoder dos modelos maiores vem em arquivo de dados externo, que não reporta progresso, a barra pode ficar em 100% enquanto ele ainda desce, e o log avisa o tamanho esperado antes de começar.

## Como usar

**Funciona clicando duas vezes no `index.html`.** Em `file://` o navegador dá à página uma origem opaca e não deixa criar Web Worker, então o app detecta isso sozinho e roda o processamento na própria thread da interface. O resultado é o mesmo; o custo é que a página trava por instantes durante a execução e as duas etapas deixam de correr em paralelo de verdade.

Para a versão fluida, sirva a pasta e abra `http://localhost:8099`:

```bash
py -m http.server 8099
```

No Windows use `py`: o `python` costuma ser o atalho vazio da Microsoft Store. Se preferir Node, o repositório traz `node servir.mjs`, que faz o mesmo.

Depois é só seguir os passos. Entrada por arquivo, arrastar e soltar, microfone ou URL direta. Saída em turnos por locutor na tela, com exportação em TXT, SRT, VTT e JSON. Clicar no nome do locutor renomeia.

## Diarização

Roda sempre no navegador nos motores Navegador e API, em três etapas:

1. **Detecção de fala** com `pyannote-segmentation-3.0` em janelas de 10 segundos, que é o tamanho em que o modelo foi treinado.
2. **Identificação de voz** com `wespeaker-voxceleb-resnet34-LM`, um embedding por trecho de fala.
3. **Agrupamento** aglomerativo (average linkage, distância cosseno) dos embeddings.

**Informe o número de falantes se você souber.** Numa entrevista você sabe que são 2, e com isso o agrupamento é cortado exatamente nesse ponto em vez de adivinhado por limiar. O campo aceita 0 para descobrir sozinho, o que é uma estimativa.

Os embeddings saem de uma janela deslizante de 3 segundos a cada 2 dentro da fala, e não um por trecho: essa densidade é o que torna o agrupamento estável. Grupos com poucos membros são reatribuídos ao centróide do grupo grande mais próximo, o que descarta fragmentos espúrios.

Validado em 4 casos com verdade conhecida (um clipe de 90s com 2 vozes, dois trechos de 10 min com 2 vozes cada, e os dois concatenados, que têm 3 vozes): 12 acertos em 12 entre automático, K informado igual a 2 e K informado igual a 3.

Medido numa reunião real de 37,5 minutos: **25 segundos e 364 MB de pico**, encontrando os 2 falantes corretos tanto em automático quanto com o número informado.

> Versões anteriores passavam o áudio inteiro num único forward do pyannote. Isso pedia 4,8 GB em 37 minutos de áudio e travava a aba, porque o WASM do navegador tem teto de 4 GB. Se você vier de uma versão antiga, é esse o bug corrigido.

## Estimativa de tempo e custo

O app mede a velocidade real de cada configuração a cada execução e guarda no navegador. A partir da segunda vez a estimativa do passo 4 usa a sua velocidade medida em vez de um chute, e durante a execução mostra quanto falta.

Os preços por minuto são valores de tabela dos provedores, conferidos manualmente e sujeitos a desatualizar. Em configurações avançadas dá para corrigir o preço e a cotação do dólar.

## Notas por provedor

- **OpenAI**: `whisper-1` devolve timestamps por palavra e permite diarização. `gpt-4o-transcribe` e `gpt-4o-mini-transcribe` só devolvem texto corrido, então a separação de falantes não funciona com eles.
- **Groq**: opção mais barata, devolve timestamps por palavra.
- **Azure OpenAI**: use uma api-version preview. As GA datadas (2024-06-01, 2024-10-21) não aceitam `timestamp_granularities` nem devolvem `words`, o que degrada a diarização.
- **Servidor compatível**: qualquer um que exponha `POST /audio/transcriptions` no formato da OpenAI (speaches, faster-whisper-server, LocalAI, whisper.cpp server). O Ollama não faz transcrição de áudio.
- **WhisperX na Replicate**: exige token da Replicate e token do HuggingFace, com os termos de `pyannote/speaker-diarization-3.1` e `pyannote/segmentation-3.0` aceitos na sua conta. **Não foi verificado se a Replicate aceita chamada direta de navegador.** Se a CORS bloquear, o app avisa e você aponta o campo de URL base para um proxy seu.

Arquivos que cabem no limite do provedor (~25 MB) são enviados como estão. Maiores são fatiados em WAV 16 kHz mono de ~10 minutos, com corte no ponto mais silencioso perto da fronteira para não partir palavra.

## Privacidade

Chaves e tokens ficam só no `localStorage` deste navegador e são enviados apenas ao endpoint configurado. No motor Navegador nada sai da máquina. Nos outros dois o áudio é enviado ao provedor escolhido, o que merece atenção em material sensível como entrevista de pesquisa.

## Se a transcrição sair repetitiva

O Whisper às vezes entra em loop e repete a mesma expressão dezenas de vezes, principalmente na última janela do áudio, que vai quase toda preenchida com silêncio. O app remove essas repetições antes de montar o resultado e avisa quando isso acontece. Se ainda assim o texto sair repetitivo, vá em configurações avançadas e mude a **precisão do decoder** para `fp32`, que é mais lenta e não tem perda de quantização, ou use um modelo maior.

O texto que aparece durante o processamento é apenas uma **prévia da janela corrente** e mostra repetição por natureza, porque inclui as sobreposições entre janelas que são descartadas na montagem final. Julgue o resultado pelo texto final, não pela prévia.

## Limitações conhecidas

- **YouTube não é suportado.** O YouTube não entrega áudio a páginas de navegador. Baixe com `yt-dlp -x "URL"` e carregue o arquivo.
- Tudo roda na thread principal. A interface cede o controle entre as janelas de processamento, mas em áudio muito longo a página fica pesada.
- A diarização automática se apoia num limiar de distância entre vozes, então um participante que fala muito pouco pode ser absorvido por outro. Sempre que souber o número de falantes, informe.
