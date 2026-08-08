# WebGPU Transcribe

Transcrição de áudio com identificação de locutores (diarização) em um único `index.html`. Dois motores:

- **Navegador (offline)** — Whisper roda localmente via [transformers.js](https://github.com/huggingface/transformers.js) com WebGPU (ou WASM como fallback). Os modelos são baixados do HuggingFace na primeira execução e ficam no cache do navegador; depois disso funciona sem internet. Nenhum áudio sai da máquina.
- **API externa (BYOK)** — o áudio é enviado a um endpoint `POST /audio/transcriptions` compatível com a API da OpenAI, com a sua chave. Suporta OpenAI, Groq, Azure OpenAI e servidores locais compatíveis.

A diarização (pyannote-segmentation-3.0) roda **sempre no navegador**, mesmo com ASR remoto — os timestamps de palavra da API são casados com os segmentos de locutor localmente.

## Como usar

Sirva a pasta por um servidor local (necessário para microfone e cache de modelos — `file://` não funciona bem):

```bash
python -m http.server 8080
```

Abra `http://localhost:8080`, escolha o motor, carregue um arquivo (ou arraste para a página, grave do microfone, ou cole uma **URL direta** de áudio/vídeo) e clique em **Transcrever + Diarizar**.

- **Estimativa de tempo**: o app aprende a velocidade real de cada configuração (modelo+backend, ou provedor de API) a cada execução e passa a mostrar a estimativa antes de rodar e o tempo restante durante a transcrição.
- **URL direta** funciona quando o servidor da mídia permite CORS (comum em CDNs de podcast). **YouTube não é suportado** — o YouTube não entrega áudio a páginas de navegador; baixe com `yt-dlp -x "URL"` e carregue o arquivo. Suporte direto exigiria um servidor/proxy.

Não há build, dependências nem chave embutida. A única dependência externa é o `@huggingface/transformers@3.7.6` via CDN.

## Motor navegador

| Modelo | Tamanho | Observação |
|---|---|---|
| whisper-tiny | ~80 MB | mais rápido |
| whisper-base | ~150 MB | equilíbrio (padrão) |
| whisper-small | ~500 MB | melhor para PT |
| large-v3-turbo | ~1.5 GB | melhor qualidade |

WebGPU exige navegador com suporte (Chrome/Edge atuais; a página verifica e cai para WASM sozinha).

## Motor API externa (BYOK)

| Provedor | Campos | Modelos sugeridos |
|---|---|---|
| OpenAI | API key, modelo | `whisper-1` (com timestamps → diarização), `gpt-4o-transcribe` (sem timestamps de palavra) |
| Groq | API key, modelo | `whisper-large-v3-turbo`, `whisper-large-v3` |
| Azure OpenAI | endpoint, deployment, api-version, API key | deployment de `whisper` |
| OpenAI-compatível | URL base, modelo, chave opcional | [speaches](https://github.com/speaches-ai/speaches), faster-whisper-server, LocalAI, whisper.cpp server |

Notas:

- A chave fica no `localStorage` deste navegador e é enviada apenas ao endpoint configurado. No modo API, o **áudio é enviado ao provedor** — considere isso para material sensível.
- Arquivos que cabem no limite do provedor (~25 MB) são enviados como estão; maiores são fatiados em WAV 16 kHz mono de ~10 min, com corte no ponto mais silencioso perto da fronteira.
- Diarização com ASR remoto precisa de um modelo que retorne timestamps de palavra (`verbose_json`): `whisper-1`, os Whisper do Groq e a maioria dos servidores locais. `gpt-4o-transcribe` devolve só texto — a transcrição funciona, a separação por locutor não.
- **Ollama não expõe transcrição de áudio.** Para um endpoint local, use speaches/faster-whisper-server ao lado dele.
- Azure OpenAI: use uma api-version com suporte a `timestamp_granularities` — o padrão do app é `2025-01-01-preview`. As GA datadas (2024-06-01, 2024-10-21) não retornam timestamps de palavra, o que degrada a diarização para o nível de segmento.

## Saídas

Turnos por locutor na tela (clique no nome do locutor para renomear), e exportação em **TXT**, **SRT**, **VTT** e **JSON** (com timestamps e locutores).

## Privacidade

| | Áudio | Modelos | Chave |
|---|---|---|---|
| Navegador | nunca sai da máquina | CDN/HuggingFace no 1º uso, depois cache | não há |
| API externa | enviado ao provedor escolhido | — | localStorage local |
