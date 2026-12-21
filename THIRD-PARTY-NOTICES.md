# Avisos de terceiros

O código original do D·Gravador está sob a [licença MIT](LICENSE). As adaptações e as dependências indicadas abaixo mantêm as respectivas licenças.

## Código adaptado e referências de implementação

| Projeto | Uso no D·Gravador | Aviso e licença |
|---|---|---|
| [onnx-asr](https://github.com/istupakov/onnx-asr) | Adaptação da costura de janelas de diarização de `models/pyannote.py` para JavaScript. Inclui a marginalização das classes de sobreposição, a correspondência dos falantes entre janelas, a fusão e a histerese. | [MIT · Copyright (c) 2025 Ilya Stupakov](LICENSES/onnx-asr.txt) |
| [pyannote.audio](https://github.com/pyannote/pyannote-audio) | Referência para a adaptação da exclusão de sobreposição no cálculo de voz e da lógica de agrupamento de locutores. | [MIT · Copyright (c) 2020 CNRS](LICENSES/pyannote-audio.txt) |
| [Transformers.js 3.8.1](https://github.com/huggingface/transformers.js/tree/3.8.1) | Biblioteca carregada por CDN. Os exemplos do projeto orientaram a inicialização da transcrição em WebGPU e o uso da segmentação em WASM. | [Apache-2.0](LICENSES/transformers.js.txt) |

O [Transcritório](https://github.com/antrologos/Transcritorio), de Rogério Jerônimo Barbosa, inspirou o aplicativo e orientou a investigação dessas referências. Seus créditos estão em [Inspiração e agradecimentos](README.md#inspiração-e-agradecimentos).

## Dependências e modelos baixados em execução

- [parakeet.js 1.4.4](https://github.com/ysdede/parakeet.js) e [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) são carregados por CDN sob suas licenças MIT.
- Os pesos são baixados separadamente. Consulte as fichas de [Whisper Small](https://huggingface.co/onnx-community/whisper-small_timestamped), [TAGARELA v1 INT8](https://huggingface.co/alefiury/parakeet-tdt-0.6b-v3-ptBR-TAGARELA-onnx), [pyannote-segmentation-3.0](https://huggingface.co/onnx-community/pyannote-segmentation-3.0) e [WeSpeaker](https://huggingface.co/onnx-community/wespeaker-voxceleb-resnet34-LM) para suas atribuições e condições de uso.
