# WebGPU Transcribe — notas para agentes

Aplicação de **arquivo único** (`index.html`): HTML + CSS + um módulo ES inline. Sem build, sem bundler, sem framework, sem dependência local. A única dependência é `@huggingface/transformers@3.7.6` pinada via CDN (jsdelivr). Manter assim — a portabilidade de "abrir e funciona" é requisito, não acidente.

## Arquitetura

Fluxo: decodifica áudio para PCM 16 kHz mono (`decode`) → diarização local opcional (`diarize`, pyannote-segmentation-3.0) → ASR local (`localTranscribe`) **ou** remoto (`remoteTranscribe`) → `buildTurns` casa palavra→locutor pelo ponto médio do timestamp → `render` + exports (TXT/SRT/VTT/JSON).

- A diarização roda **sempre no navegador**, mesmo com ASR remoto. O pyannote carrega sem `device` (CPU/WASM) de propósito — WebGPU para esse modelo não foi validado.
- Motor remoto fala `POST /audio/transcriptions` estilo OpenAI. Azure é o caso especial: URL `{endpoint}/openai/deployments/{dep}/audio/transcriptions?api-version=…` e header `api-key` em vez de `Authorization: Bearer`. O default de api-version é `2025-01-01-preview` de propósito: as GA datadas (2024-06-01, 2024-10-21) não aceitam `timestamp_granularities` nem retornam `words` (verificado nos specs oficiais em ago/2026).
- A saída do pyannote é um powerset de 7 classes: id 0 = `NO_SPEAKER` e ids 4–6 = pares sobrepostos (`SPEAKERS_1_AND_2`…). `diarize()` mantém só `SPEAKER_\d+`; palavra que cai em silêncio/sobreposição vai para o segmento de locutor único mais próximo em `buildTurns`.
- Configurações (incl. chaves BYOK, uma por provedor) persistem em `localStorage` (`webgpu-transcribe.settings`). Chave nunca vai para o repositório nem para outro endpoint que não o configurado.
- **Estimador de tempo**: vazão real (s de áudio / s de parede) aprendida por configuração em `localStorage` (`webgpu-transcribe.rates`, média com histórico). Alimenta a estimativa pré-execução (`showReady`) e o "faltam ~X" durante ASR/diarização. A medição exclui download/compilação de modelo de propósito.
- **Entrada por URL** (`loadUrl`): fetch direto, só funciona com CORS do lado da mídia. YouTube é bloqueado com aviso — exigiria backend; decisão registrada como "fica para depois".

## Decisões que não são óbvias

- **Encoder fp32, decoder q4 (WebGPU) / q8 (WASM)** — estabilidade numérica no encoder, memória/velocidade no decoder.
- **Barra de download agrega todos os arquivos em voo** num `Map` (`onProgress`) — sem isso cada arquivo sobrescreve o anterior e a barra pula de 90% para 0%.
- **Progresso da transcrição local ancorado em tempo de áudio**: `on_finalize` é o piso garantido por janela. O avanço real da janela no transformers.js é `chunk − 2×stride` = 20 s (o stride escalar vale dos dois lados — `STEP_S` reflete isso). Com `return_timestamps:'word'` o modelo não emite tokens de timestamp, então `on_chunk_start` nunca dispara; o contador de tokens dá movimento dentro da janela (limitado a 95% dela).
- **Remoto**: arquivo original vai direto se ≤ 24 MB; senão o PCM é fatiado em WAV de ~600 s cortado no ponto mais silencioso (menor energia RMS em t±20 s, `quietestNear`) para não partir palavra. A codificação WAV é adiada até o envio (`make()`).
- **Fallbacks do remoto em cascata**: `verbose_json` + `timestamp_granularities=word` quando o modelo aparenta suportar; 400 → repete sem timestamps; arquivo original recusado (400/413/415/422) → replaneja como WAV fatiado **e re-deriva `wantWords`** — um 400 causado pelo arquivo não pode desligar timestamps para sempre (a OpenAI usa 400 tanto para formato de arquivo quanto para response_format). `gpt-4o-transcribe*` já entra sem verbose_json.
- **Sem timestamps → sem diarização**: vira um turno único com aviso, não erro.
- `requestAnimationFrame` antes do forward do pyannote deixa a barra pintar antes de a thread travar.
- **Concorrência**: flag `running` guarda `decode`, `loadUrl` e `$('run')`; os controles de entrada (incluindo o input `#url`, não só o botão) são desabilitados durante a execução, e iniciar um run com gravação em curso é recusado — sem isso, um segundo áudio trocaria o buffer global no meio do pipeline e as closures de `planWavPieces` fatiariam o áudio errado.
- `log()` faz `append` de um nó, nunca `innerHTML +=`: o `#log` é live region (`role="log"`) e reatribuir innerHTML faria o leitor de tela reanunciar o histórico inteiro.

## Convenções

- UI, comentários e mensagens de log em **pt-BR**.
- Toda interpolação em `innerHTML` passa por `esc()` (`&`, `<`, `"`). `log()` já escapa internamente.
- IDs do DOM acessados via `$()`. Estado de configuração vive em `S`; campos de texto capturam a cada `input`, então `S` está sempre atual.

## Teste manual mínimo

Servir com `python -m http.server` (em `file://` quebram cache de modelos e microfone). Checklist:

1. Upload, drag-and-drop e gravação de microfone geram "Pronto para transcrever".
2. Motor local em WebGPU e em WASM; troca de modelo recarrega, repetição não.
3. Motor remoto contra um servidor local compatível (ex.: speaches) sem chave.
4. Diarização ligada/desligada; renomear locutor clicando no nome; os 4 exports.
5. Máquina sem WebGPU: badge de aviso e opção desabilitada, WASM selecionado.
6. URL direta (com CORS) baixa com %; URL de YouTube gera aviso, não erro. Após uma execução, "Pronto para transcrever" passa a mostrar estimativa de tempo.
7. Durante uma execução, arrastar arquivo / Enter no campo de URL / gravar não interferem na barra nem trocam o áudio; arquivo que não decodifica desabilita o Transcrever em vez de deixar o áudio anterior ativo.
