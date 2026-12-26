# D·Gravador

<p align="center">
  <img src="assets/logo.png" width="150" height="150" alt="Monograma D·">
</p>

**Transcrição de áudio para pesquisa qualitativa.** O D·Gravador separa as falas por participante e exporta áudio e texto sincronizados. Abra o `index.html` com a pasta `assets/` ao lado. O app roda no navegador sem build. Os cinco passos são Modo, Configurações, Arquivos, Estimativa e Confirmação.

O D·Gravador se inspira no **Transcritório**, aplicativo de transcrição local de entrevistas em português brasileiro criado por **Rogério Jerônimo Barbosa (IESP-UERJ/CERES)**. [Transcritório](https://github.com/antrologos/Transcritorio) · [Inspiração e agradecimentos](#inspiração-e-agradecimentos)

O processamento roda num Web Worker quando o navegador permite, e aí a página continua respondendo enquanto trabalha. Onde worker não é permitido, como ao abrir o arquivo direto do disco, o app cai sozinho para execução na própria página, com o mesmo resultado.

## Antes de usar com dados reais

O D·Gravador é um projeto pessoal em desenvolvimento, distribuído sob licença MIT, sem garantias e sem auditoria de segurança independente documentada. O app não anonimiza o material. [Onde o áudio é processado](#onde-processar-o-áudio) · [Privacidade](#privacidade)

## Isenção de responsabilidade

O D·Gravador é um projeto pessoal do autor. Ele não é produto, serviço nem recomendação de nenhuma instituição com que o autor tenha ou tenha tido vínculo, e nenhuma delas responde pelo aplicativo ou pelo uso que se faz dele.

O software é oferecido no estado em que se encontra, sem garantia de funcionamento, precisão ou adequação a uma finalidade, nos termos da [licença MIT](LICENSE). A transcrição e a separação de falantes contêm erros e omissões. Na medida permitida pela lei, o autor não responde por perdas ou danos decorrentes do uso.

Cabe a quem usa:

- ter autorização para gravar, processar e, nos modos externos, enviar o áudio;
- cumprir a LGPD, as regras da própria instituição e as exigências do comitê de ética;
- conferir o texto com a gravação antes de citar, publicar ou tomar decisões com base nele;
- avaliar os termos, a segurança e os custos do Azure, do GreenPT e do OpenRouter, que são serviços de terceiros.

## Onde processar o áudio

| Modo | Transcrição | Separação de falantes | Cobrança |
|---|---|---|---|
| **Local** (padrão) | Whisper Small por padrão ou TAGARELA v1 INT8 experimental para PT-BR. Usa CPU ou WebGPU. | pyannote + WeSpeaker no dispositivo | Grátis |
| **Azure** | Transcrição rápida da Microsoft, na região Brazil South. | pyannote + WeSpeaker no dispositivo, se ativado | US$ 0,36/h, por uso, no cartão da conta |
| **GreenPT** | Green-S em português, espanhol, francês e italiano. Green-S Pro em inglês, alemão e no modo multilíngue. Na União Europeia. | pyannote + WeSpeaker no dispositivo, com o GreenPT v2 como reserva | € 0,23/h com idioma escolhido ou € 0,28/h no modo multilíngue |
| **OpenRouter** | Whisper Large V3 Turbo via provedor externo. Reserve para material público sem dados pessoais. | pyannote + WeSpeaker no dispositivo, se ativado | [Tarifa do provedor](https://openrouter.ai/openai/whisper-large-v3-turbo) |

Para usar um serviço externo, crie uma chave pessoal no [Azure](#criar-a-chave-do-azure), no [GreenPT](https://account.greenpt.ai/) ou no [OpenRouter](https://openrouter.ai/settings/keys), cole no passo 2 e confirme o destino no passo 5. Não há troca automática de serviço. Desative a diarização se o computador não comportar o pyannote. No OpenRouter, o pedido só aceita provedores que declaram não reter nem usar os dados, e falha se nenhum atender.

Os modos externos enviam apenas o canal de áudio decodificado em WAV mono de 16 kHz, sem o nome original nem vídeo. O [Azure](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/fast-transcription-create) recebe o áudio inteiro num pedido, ou em partes de até 1h50 cortadas numa pausa. O app pede o texto sem o filtro que troca palavrões por asteriscos. O [GreenPT](https://docs.greenpt.ai/audio-prerecorded) recebe o áudio inteiro num pedido. Se ele pular trechos com voz, um segundo pedido leva só esses trechos, o que soma no máximo 25% ao custo, ou 1 minuto em áudios curtos. Gravação com volume muito baixo é amplificada na cópia enviada. Uma hora em WAV ocupa cerca de 115 MB. O [OpenRouter](https://openrouter.ai/blog/tutorials/transcription-on-openrouter/) recebe trechos consecutivos de até três minutos. Os tempos são ajustados para o arquivo inteiro. Se houver falha, trechos já processados podem ter sido cobrados.

### Azure ou GreenPT

Os dois receberam os mesmos áudios sintéticos e de domínio público em português. Em gravação curta e limpa, empatam. Em áudio longo ou com ruído, o Azure perde menos texto.

| Áudio | Azure | GreenPT |
|---|---|---|
| 1 h, 2 vozes, ruído leve: palavras que faltam | 2,5% | 7,1%, ou 4,1% com o reenvio dos trechos pulados |
| 1 h, 3 vozes, mais ruído: palavras que faltam | 5,2% | 14,1% sem o reenvio |
| 4 min, com ruído, eco e falas sobrepostas: erro de palavra | 4,0% | 8,1% |

Nenhum dos dois foi medido com gravação real de entrevista. [Medições completas](docs/NOTAS-TECNICAS.md#azure-medido-em-26122026)

### Criar a chave do Azure

> [!IMPORTANT]
> **Selecione a região certa: Brazil South.** Confira esse campo ao criar o recurso, porque ele pode vir com outra região marcada e não dá para trocar depois. É essa região que mantém o áudio no Brasil, e o app recusa chave de qualquer outra.

> [!NOTE]
> **No momento de desenvolvimento (26/12/2026), o Azure oferecia US$ 200,00 de crédito por 30 dias.** Confira a [oferta atual](https://azure.microsoft.com/pt-br/free) antes de abrir a conta.

1. Abra uma conta em [azure.microsoft.com](https://azure.microsoft.com/pt-br/free) com um **cartão de crédito físico**. No Brasil, a Microsoft [não aceita cartão virtual ou pré-pago](https://learn.microsoft.com/en-us/azure/cost-management-billing/manage/change-credit-card), nem de débito, e a mensagem de erro não explica o motivo.
2. No [portal](https://portal.azure.com/), crie um recurso de **Serviços de fala**.
3. Escolha a região **Brazil South**, um nome que ninguém use e a faixa **Standard S0**. A gratuita (F0) não inclui a transcrição de arquivos. Na aba Rede, mantenha **Todas as redes**.
4. No recurso pronto, abra **Chaves e Ponto de Extremidade** e copie a CHAVE 1.

**Cuidado com a fatura.** A conta com crédito só passa a cobrar se você mudar para o pagamento por uso. Depois da mudança, cada envio vai para o cartão e [não há limite de gasto](https://learn.microsoft.com/en-us/azure/cost-management-billing/manage/spending-limit) para ligar. Um [orçamento](https://learn.microsoft.com/pt-br/azure/cost-management-billing/costs/tutorial-acm-create-budgets) avisa por e-mail quando o gasto passa do valor definido, mas não interrompe a cobrança.

## Modelos do modo Local

O **Whisper Small** vem selecionado em instalações novas. Quem já escolheu outro modelo mantém a preferência.

O **TAGARELA v1 INT8** é uma opção experimental para português brasileiro. Selecione o modelo no passo **Configurações**. O primeiro uso faz um download de cerca de 673 MB para a transcrição, que fica guardado no navegador. A escolha de diarização continua disponível e usa o mesmo pipeline local de separação de falantes. Em WebGPU, o encoder usa a GPU onde a operação é suportada e o decoder roda em WASM. Ao escolher o modelo, o app seleciona WASM (CPU), que foi mais rápido no teste com placa integrada. Você pode trocar para WebGPU.

O modelo foi ajustado a partir do Parakeet TDT v3. O D·Gravador usa a versão ONNX INT8 de Alef Iury, licenciada em CC BY 4.0, e executa a inferência com parakeet.js 1.4.4. [Créditos e licença do TAGARELA v1 INT8](https://huggingface.co/alefiury/parakeet-tdt-0.6b-v3-ptBR-TAGARELA-onnx) · [parakeet.js](https://github.com/ysdede/parakeet.js)

O primeiro uso baixa bibliotecas e modelos. O processamento local mantém a gravação no dispositivo. O navegador pode reaproveitar arquivos em cache nas próximas execuções.

O app lê os recursos que o navegador disponibiliza e sugere uma configuração no passo 2. O padrão é o Whisper Small em WASM (CPU), mesmo com placa de vídeo. Em áudio limpo, o Small pulou frases inteiras em WebGPU e não pulou na CPU. A WebGPU costuma ser mais rápida e continua disponível. Quem já tinha escolhido um backend mantém a escolha e vê a sugestão no passo 2.

| Modelo Whisper | Download em WebGPU | Velocidade medida (RTX 3060) |
|---|---|---|
| tiny | 114 MB | — |
| base | 197 MB | 2,2× tempo real |
| **small** | **559 MB** | **2,1× tempo real** |
| medium | 1620 MB | 1,4× tempo real |
| large-v3-turbo | 1614 MB | 0,3× em laptop com Iris Xe; sem medição na RTX 3060 |

**Comece pelo small.** Ele roda praticamente na mesma velocidade do base e erra bem menos, porque o base é pequeno demais para ocupar a placa de vídeo. Medido contra gabarito num clipe sintético de 2 minutos: 2,05% de erro de palavra, cobertura de 100%, 16 de 16 turnos com o locutor correto.

O **medium não deve ser usado**. Ele devolve timestamp degenerado em algumas janelas e perde blocos inteiros de texto: no mesmo gabarito entregou 65% das palavras, com um bloco contíguo de 55 palavras desaparecido. A linha do tempo sai contínua e plausível, o que torna a perda invisível para quem lê.

O **large-v3-turbo passou a carregar em fp16** no WebGPU (encoder e decoder, 1,6 GB no total). Antes ele exigia o encoder fp32 de 2,4 GB, que estourava o teto de 4 GB do runtime de 32 bits: baixava os 2,7 GB e congelava na criação da sessão. Num laptop com vídeo integrado, a configuração nova transcreveu o clipe de teste e entregou mais texto que o base na mesma máquina (288 palavras contra 233), mas a 0,3× tempo real, cerca de 3 minutos para cada minuto de áudio. Falta medir em placa dedicada. Ela exige placa de vídeo com suporte a fp16. Na CPU (WASM) ele segue no encoder fp32 e segue travando.

Os tamanhos são grandes porque o encoder dos demais modelos precisa rodar em fp32. Testado numa RTX 3060 com whisper-base: toda quantização de encoder quebra a saída em WebGPU — fp16 devolve uma palavra, q4 entra em loop, int8 nem carrega. O turbo é a exceção descrita acima: lá o par usado é fp16+fp16.

## Como usar

**Funciona clicando duas vezes no `index.html`.** Com `file://`, o app carrega os scripts e o CSS da pasta `assets/` e executa o processamento na própria página. A interface pode pausar durante a execução. Com um servidor local, o processamento pode usar um Web Worker.

Para a versão fluida, sirva a pasta e abra `http://localhost:8099`:

```bash
py scripts/servir.py
```

No Windows, use `py`. Em outros sistemas, rode `python3 scripts/servir.py`. Se preferir Node.js, rode `node scripts/servir.mjs`. Execute o comando na pasta do projeto.

**Servir vale bem mais que fluidez, e por um motivo que não é óbvio.** O `servir.py` manda dois cabeçalhos (`Cross-Origin-Opener-Policy` e `Cross-Origin-Embedder-Policy`) que autorizam o navegador a usar **vários núcleos do processador**. Sem eles, o runtime que executa os modelos roda em um núcleo só. Medido num i5-1240P: a separação de falantes fica **cerca de 3× mais rápida** com os cabeçalhos, porque a parte mais caro dela (calcular a impressão digital de cada voz, 90% do tempo) é justamente a que estava presa num núcleo.

Não use `py -m http.server`: ele serve igual, mas sem os cabeçalhos. Para saber em qual dos dois você está, digite `crossOriginIsolated` no console do navegador. Ao abrir o arquivo direto do disco não há cabeçalho nenhum, e aí o processamento segue em um núcleo só.

Servir também é o que faz o **microfone** funcionar, porque o navegador só libera captura de áudio em `https://` ou `http://localhost`.

Depois é só seguir os passos. Entrada por arquivo, arrastar e soltar, microfone ou URL direta. Saída em turnos por locutor na tela, com exportação em TXT, SRT, VTT, JSON e QDPX. Clique no nome de um locutor para renomeá-lo antes de exportar. Se a diarização dividir uma pessoa em dois locutores, dê o mesmo nome aos dois e eles viram um código só no QDPX.

### Corrigir quem fala depois da transcrição

A separação de falantes pode ser refeita na tela de resultados, sem transcrever de novo e sem custo.

1. **Teste outro número** em **Falantes**. O texto se reorganiza, e a parcela da fala de cada pessoa ajuda a ver qual opção faz sentido.
2. **Corrija uma fala** clicando no nome ao lado dela. Escolha outra pessoa ou **Alguém que não está na lista**. Se só uma parte for de outra pessoa, marque antes as frases dela.
3. **Refaça as outras falas.** As falas corrigidas servem de exemplo de voz, e ficam sempre com quem você apontou.

As vozes ficam na memória até você carregar outro áudio, transcrever de novo ou fechar a página. Depois disso, ainda dá para renomear e corrigir fala por fala.

## Exportações

| Opção | Conteúdo |
|---|---|
| **Copiar** e **TXT** | Transcrição organizada por turno e nome do falante |
| **SRT** e **VTT** | Legendas com tempos de início e fim |
| **JSON** | Texto, tempos dos turnos, identificadores e nomes dos falantes, modelo e métricas da execução |
| **QDPX com mídia** | Gravação original, texto UTF-8, seleção sincronizada por turno e códigos de falante |
| **Exportar para QualiLab** | QDPX textual com turnos codificados por falante, sem mídia e com censura de nomes opcional |

### QDPX com mídia

Após transcrever, clique em **QDPX** no painel de resultados. O projeto REFI-QDA inclui a mídia de entrada no formato original, a transcrição UTF-8 e os tempos de início e fim de cada turno em milissegundos. Os nomes exibidos aparecem na transcrição e no livro de códigos. Cada turno com falante identificado recebe seu código tanto na seleção de mídia quanto na seleção de texto.

O navegador monta o arquivo localmente e inclui a gravação e a transcrição em um único pacote. O limite deste exportador é de aproximadamente 4 GB por projeto. A importação de seleções e a reprodução da mídia dependem do suporte do programa de destino. [Especificação REFI-QDA](https://www.qdasoftware.org/project-implementation-files)

A opção **Incluir minutagem?** insere o tempo de início de cada turno no texto copiado, no TXT e nas transcrições dos dois tipos de QDPX. Ela vem desmarcada. O QDPX com mídia mantém os tempos de início e fim na estrutura do projeto. SRT e VTT sempre têm minutagem.

### QualiLab

Clique em **Exportar para QualiLab** e importe o arquivo pela opção QDPX do QualiLab. **Censurar nomes dos participantes?** vem marcada. Ela troca os rótulos por “Participante 1”, “Participante 2” etc., substitui menções exatas a nomes atribuídos aos falantes e usa um título genérico, inclusive no nome do arquivo. Revise apelidos, grafias alternativas e outras informações identificáveis antes de compartilhar.

## Diarização

Em todos os modos, a diarização opcional roda no dispositivo em quatro etapas.

1. **Detecção de fala** com `pyannote-segmentation-3.0` em janelas de 10 segundos, que é o tamanho em que o modelo foi treinado. As janelas se sobrepõem pela metade e a região comum é fundida pela média, então cada instante tem duas medições em vez de uma.
2. **Identificação de voz** com `wespeaker-voxceleb-resnet34-LM`.
3. **Agrupamento** aglomerativo (average linkage, distância cosseno) dos embeddings.
4. **Conferência por frase.** Depois da transcrição, a voz de cada frase é comparada com a de cada pessoa. É o que devolve ao dono a pergunta curta que a detecção juntou à resposta.

**A fala sobreposta conta.** O modelo classifica cada pedacinho de áudio em 7 categorias: ninguém falando, locutor 1, 2, 3, e três combinações de duas pessoas falando ao mesmo tempo. Uma versão anterior descartava as combinações, e com isso todo trecho em que duas pessoas se atropelavam desaparecia da separação de falantes. Agora a probabilidade da combinação entra nas duas pessoas envolvidas, que é a leitura correta: um pedaço marcado como "locutor 1 e locutor 2" é evidência a favor dos dois.

Em troca, os momentos de atropelo são ignorados no cálculo da voz, porque um recorte dali misturaria duas pessoas num vetor só. Quando um trecho não tem nenhum instante limpo, ele é usado mesmo assim e o log avisa.

**Os rótulos de locutor valem só dentro de cada janela**, então o locutor 1 de uma pode ser o locutor 2 da seguinte. Antes de fundir, o app testa as 6 combinações possíveis e fica com a que casa melhor na sobreposição. Isso não é detalhe: num teste com resposta conhecida, desligar esse casamento fragmentou 2 trechos em 4 e **apagou quase 2 segundos de fala** na emenda entre janelas, porque a média misturou a voz de um com o silêncio do outro e caiu abaixo do limite de detecção.

No **GreenPT**, o serviço também retorna um identificador de falante por palavra. O aplicativo só o usa se a separação no dispositivo falhar.

**Informe o número de falantes se você souber.** Numa entrevista você sabe que são 2, e com isso o agrupamento é cortado exatamente nesse ponto em vez de adivinhado por limiar. Com três pessoas de voz parecida, isso pesa muito: nos testes, o automático juntou duas delas numa só.

Os embeddings saem de uma janela deslizante de 3 segundos a cada 2 dentro da fala, e não um por trecho: essa densidade é o que torna o agrupamento estável. Grupos com poucos membros são reatribuídos ao centróide do grupo grande mais próximo.

Validado em 4 casos com verdade conhecida: 12 acertos em 12 entre automático, K informado igual a 2 e K informado igual a 3. Numa reunião real de 37,5 minutos: **25 segundos e 364 MB de pico**, encontrando os 2 falantes corretos.

## Estimativa de tempo e custo

O app mede a velocidade real de cada configuração a cada execução e guarda no navegador. A partir da segunda vez a estimativa do passo 4 usa a sua velocidade medida em vez de um chute.

Para serviços externos, o tempo aparece após a primeira medição. Os valores são indicativos e podem mudar.

## Privacidade

O aplicativo inicia em Local. As chaves externas ficam em memória e são descartadas ao mudar de modo. O histórico no navegador inclui o nome do arquivo e métricas. Evite nomes que identifiquem participantes.

A censura se aplica à exportação para o QualiLab e substitui apenas os nomes atribuídos aos falantes e suas menções exatas. O QDPX com mídia inclui a gravação original. Revise o conteúdo antes de compartilhar.

Os rótulos de LGPD representam a avaliação desta integração. Consulte o Comitê de Ética antes do uso. No Azure, a avaliação se apoia na [política de dados da transcrição](https://learn.microsoft.com/en-us/azure/foundry/responsible-ai/speech-service/speech-to-text/data-privacy-security): a transcrição rápida não guarda o áudio nem o texto depois da resposta, e o processamento fica na região do recurso. O app só usa o endereço da região Brazil South, que recusa chave de outra região. Antes de enviar dados sensíveis, confira as condições do seu contrato com a Microsoft. A [adequação da UE pela ANPD](https://www.gov.br/anpd/pt-br/assuntos/assuntos-internacionais/transferencia-internacional-de-dados) e a [política do GreenPT](https://www.greenpt.com/privacy-policy) fundamentam a avaliação do GreenPT. Os [termos, seção 4](https://greenpt.com/terms-of-service), exigem acordo escrito prévio para categorias especiais de dados. No OpenRouter, o aplicativo não verifica as condições de cada provedor. Use apenas material público sem dados pessoais.

## Se a transcrição sair repetitiva

O Whisper às vezes entra em loop e repete a mesma expressão dezenas de vezes, principalmente na última janela do áudio, que vai quase toda preenchida com silêncio. O app remove essas repetições antes de montar o resultado e avisa quando isso acontece. Se ainda assim o texto sair repetitivo, use o backend **WASM (CPU)** com a precisão automática e compare o trecho com outro modelo. Trocar a precisão para `fp32` não é uma saída segura, porque ela também pulou frases inteiras nos testes.

O texto que aparece durante o processamento é apenas uma **prévia da janela corrente** e mostra repetição por natureza, porque inclui as sobreposições entre janelas que são descartadas na montagem final. Julgue o resultado pelo texto final, não pela prévia.

## Inspiração e agradecimentos

Agradecemos a Rogério Jerônimo Barbosa pelo **Transcritório**. Seu trabalho com transcrição local, separação de falantes e revisão de entrevistas inspirou o D·Gravador e orientou a investigação do Parakeet e da diarização. [Projeto Transcritório](https://github.com/antrologos/Transcritorio)

O README do Transcritório reconhece as equipes de Whisper, WhisperX, faster-whisper e CTranslate2, mlx-whisper, pyannote.audio, NVIDIA Parakeet e onnx-asr, Qwen, GLiNER, PyTorch, PySide6/Qt, FFmpeg e uv. Registramos esses créditos como **agradecimentos do projeto original**. [Licença, autoria e agradecimentos do Transcritório](https://github.com/antrologos/Transcritorio#licença-e-autoria)

### Referências técnicas da diarização

O Transcritório usa o **onnx-asr**, de Ilya Stupakov, para rodar o Parakeet. Essa biblioteca serviu de referência direta para adaptar a costura das janelas de diarização no navegador. A tabela registra a origem de cada adaptação. [onnx-asr](https://github.com/istupakov/onnx-asr)

| do `onnx-asr` | o que virou aqui |
|---|---|
| `merge_spk_probs` | a marginalização do powerset, que recuperou a fala sobreposta |
| `reorder` | o casamento dos rótulos locais por permutação |
| `fuse` | a fusão pela média na região de sobreposição |
| `_find_segments` | a binarização por histerese (entra em 0,5, sai em 0,35) |

Uma divergência consciente: o `onnx-asr` soma a diferença no eixo do tempo **antes** do módulo, o que deixa uma voz no começo cancelar a outra no fim. Aqui o módulo vem primeiro, que é o critério do `permutate()` do pyannote e não admite esse cancelamento.

Do [`pyannote-audio`](https://github.com/pyannote/pyannote-audio) (CNRS, MIT) veio direto a regra de tirar a fala sobreposta do cálculo de voz, com o mesmo fallback de usar o trecho inteiro quando não sobra nada limpo.

A leitura do pipeline também ajudou a conferir a lógica de agrupamento de vozes. A implementação experimental atual do TAGARELA usa o **parakeet.js** e os pesos ONNX INT8 descritos na seção de modelos locais. [parakeet.js](https://github.com/ysdede/parakeet.js)

## Autoria, manutenção e licença

O código original do D·Gravador está sob a [licença MIT](LICENSE). Consulte os [avisos de terceiros](THIRD-PARTY-NOTICES.md) para as atribuições e licenças do código adaptado e das dependências.

O D·Gravador é um projeto pessoal de [Luiz Pimenta Filho](https://orcid.org/0000-0002-5165-6232). É mantido pelo autor e desenvolvido com ChatGPT via [Codex](https://openai.com/codex/), sob sua direção e revisão. Leia também a [isenção de responsabilidade](#isenção-de-responsabilidade).

## Histórico

As mudanças estão no [histórico](docs/CHANGELOG.md). A arquitetura, as medições e os testes estão nas [notas técnicas](docs/NOTAS-TECNICAS.md).

## Estrutura do repositório

| Caminho | Conteúdo |
|---|---|
| [`index.html`](index.html) | Tela e ponto de entrada do aplicativo |
| [`assets/app.css`](assets/app.css) | Estilos da interface |
| [`assets/app.js`](assets/app.js) | Interface, entrada de áudio e controle do worker |
| [`assets/transcription.js`](assets/transcription.js) | Modelos locais e serviços de transcrição |
| [`assets/diarization.js`](assets/diarization.js) | Separação de falantes e montagem dos turnos |
| [`assets/export.js`](assets/export.js) | Cópia e exportações TXT, SRT, VTT, JSON e QDPX |
| [`assets/compute.js`](assets/compute.js) | Coordenação da transcrição e da diarização no worker ou na página |
| [`assets/logo.png`](assets/logo.png) | Monograma e favicon |
| [`scripts/`](scripts/) | Servidores locais em Python e Node.js |
| [`docs/`](docs/) | Histórico e notas técnicas |
| [`LICENSES/`](LICENSES/) | Textos das licenças de terceiros |

## Limitações conhecidas

- **A costura das janelas de diarização é recente e não foi validada em gravação real.** Ela foi testada com dados fabricados de resposta conhecida e num clipe sintético de 2 minutos, mas não nas reuniões reais de 38 minutos. O sinal a observar é o número de trechos e a atribuição de locutor em trecho de atropelo.
- Os serviços externos dependem de saldo, conectividade, limites de tamanho e disponibilidade do provedor. Confirme os termos vigentes antes de enviar áudio.
- **O GreenPT pula frases inteiras sem avisar, mais em gravação com ruído e eco.** Em 1 hora de áudio com ruído leve, faltaram 7,1% das palavras, e 4,1% depois do reenvio dos trechos pulados. Os que sobram aparecem no log. Sem a diarização, o app não tem como descobrir esses trechos.
- **O Azure também pode perder trechos, em escala menor.** Num trecho de 5 minutos com o ruído acima da voz, ele deixou vãos de até 21 segundos. O app avisa no log e não reenvia, porque nos testes o reenvio trouxe pouco texto certo e algum inventado.
- **O Whisper Small pode omitir frases inteiras.** Num áudio sintético difícil, com ruído, eco e falas sobrepostas, ele perdeu cerca de um quarto das palavras, tanto na CPU quanto na placa de vídeo. Confira o texto com a gravação, sobretudo quando o log avisar de cobertura baixa ou de voz sem texto.
- **YouTube não é suportado.** O YouTube não entrega áudio a páginas de navegador. Baixe com `yt-dlp -x "URL"` e carregue o arquivo.
- A diarização automática se apoia num limiar de distância entre vozes, então um participante que fala muito pouco pode ser absorvido por outro. Sempre que souber o número de falantes, informe.
- Um caractere multibyte ocasionalmente sai partido no timestamp por palavra (um caso em 4911 palavras). Sem correção limpa conhecida.
