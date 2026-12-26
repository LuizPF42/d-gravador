# Histórico de mudanças

Datas no formato dia/mês/ano. As medições citadas estão nas [notas técnicas](NOTAS-TECNICAS.md). O README reúne a origem das adaptações e os créditos. [Inspiração e agradecimentos](../README.md#inspiração-e-agradecimentos)

## 26/12/2026

### Transcrição no Azure, com o áudio no Brasil

- Novo modo externo: a transcrição rápida da Microsoft, só na região Brazil South. Chave de outra região é recusada.
- Nos mesmos áudios de 1 hora, faltaram 2,5% e 5,2% das palavras, contra 7,1% e 14,1% no GreenPT antes do reenvio.
- O texto vem sem o filtro padrão da Microsoft, que troca palavrões por asteriscos.
- O passo 2 explica como criar a chave e avisa que o cadastro só aceita cartão de crédito físico. Em destaque, lembra de selecionar a região Brazil South e informa o crédito de US$ 200,00 por 30 dias oferecido em 26/12/2026.
- A estimativa e a confirmação alertam que o Azure cobra por uso, sem limite automático. A confirmação passa a mostrar o custo estimado em todos os modos externos.

## 25/12/2026

### Áudio longo no GreenPT e correção dos falantes na tela

- A tela de resultados permite testar outro número de falantes sem transcrever de novo e sem custo.
- Clicar no nome de quem fala abre a correção: renomear a pessoa, passar a fala inteira ou só algumas frases para outra pessoa, ou criar alguém que faltava. As falas corrigidas servem de exemplo para refazer as outras. Em 1 hora de áudio com três vozes, partindo do número errado de falantes, uma correção baixou as palavras no falante errado de 2.228 para 40.
- Trechos com voz que o GreenPT pulou são reenviados uma vez e encaixados no texto. Em 1 hora de áudio com ruído leve, as palavras que faltavam caíram de 7,1% para 4,1%. O reenvio soma no máximo 25% ao custo, ou 1 minuto em áudios curtos, e depende da diarização ligada.
- Gravação com volume muito baixo é amplificada na cópia enviada ao GreenPT. O arquivo original não muda.
- Quando o GreenPT não devolve texto e há voz no áudio, o aviso sugere conferir o idioma escolhido.

### Falante por frase e padrões do modo Local

- O falante passa a ser decidido por frase, comparando a voz dela com a de cada pessoa. Perguntas curtas deixam de ir para quem está respondendo. Com o GreenPT e o número de falantes informado, as palavras no falante errado caíram de 6,3% para 0,8% nos áudios sintéticos e de 13,6% para 5,4% em vozes reais. Vale para todos os modelos.
- O Whisper Small passa a rodar em WASM (CPU) por padrão, mesmo com placa de vídeo. Em quatro áudios limpos, ele perdeu 51 de 674 palavras em WebGPU e nenhuma na CPU. Quem já tinha escolhido WebGPU mantém a escolha e vê a sugestão no passo 2.
- O whisper-medium aparece como não recomendado, e o passo 2 avisa antes de continuar com ele. O seletor dizia que a qualidade era acima do Small.
- A precisão `fp32` deixa de ser recomendada para texto repetitivo, porque também pulou frases inteiras. O `int8` é indicado só para a CPU.
- A estimativa de tempo do large-v3-turbo cai de 1,0× para 0,4× do tempo real, e os textos dizem que ele é lento. O teste de 30/08/2026 em laptop com vídeo integrado, que tinha ficado fora da versão principal, deu 0,3×.

## 22/12/2026

- Respostas de uma palavra ("Não.", "Nunca.") passam a ser comparadas com a voz de cada pessoa. Antes, trechos com menos de 0,7 s herdavam o falante vizinho, que costuma ser quem perguntou.
- A confirmação avisa quando o número de falantes está em 1, porque o áudio inteiro fica com a mesma pessoa.
- Palavras na troca de turno deixam de ir para o falante vizinho. Fora dos trechos de voz, vale a borda mais próxima, e não o centro. A primeira palavra de uma resposta, quando o serviço a adianta para antes da pausa, volta para quem responde. Vale para todos os modelos.

## 21/12/2026

### Após os testes com serviços externos e placa de vídeo

- Aviso quando há voz sem texto correspondente. O Whisper Small pulava frases inteiras e o log terminava sem alerta. Depende da diarização ligada.
- Com diarização local, a cobertura de tempo considera só os trechos com voz. No OpenRouter, as pausas entre falas geravam aviso sem faltar texto.
- No GreenPT, os falantes passam a ser separados no dispositivo, com número de falantes opcional. O serviço juntava perguntas curtas à resposta vizinha. Os falantes dele ficam de reserva.
- No OpenRouter, o pedido só aceita provedores que declaram não reter nem usar os dados.
- O TAGARELA passa a começar em WASM (CPU) quando é selecionado. Ao voltar para o Whisper, o backend anterior é restaurado.

### Correções após revisão

- A autorização de envio vale só para o arquivo que estava na tela. Uma URL lenta que terminava depois da confirmação trocava o áudio sem avisar, e o arquivo novo seguia com a autorização do anterior.
- O TAGARELA passou a ficar guardado no navegador. Antes, os cerca de 673 MB eram baixados de novo a cada abertura da página. O download agora mostra progresso.
- Se a separação de falantes falhar, a transcrição pronta é mantida sem falantes. Se a transcrição falhar, a separação para na hora e o erro aparece logo.
- Armazenamento do navegador cheio ou bloqueado não impede mais o resultado de aparecer.
- Áudio com mais de um canal é somado pela média. Antes só o primeiro canal era lido, o que apagava uma das vozes em gravador com um microfone por pessoa.
- No OpenRouter, a pontuação do texto completo volta para os turnos e a cobertura não acusa mais texto perdido quando os tempos vêm por segmento.
- No GreenPT, o português passou a usar o Green-S. O Green-S Pro não lista o idioma fora do modo multilíngue.
- Falantes com o mesmo nome viram um código só no QDPX e no QualiLab.
- A ficha e o TXT mostram o modelo e a duração da execução, e não os da tela.
- O `servir.mjs` escuta só na própria máquina, não entrega arquivos de pastas vizinhas e não cai com endereço malformado.

### Publicação

- Interface, transcrição, diarização e exportação em scripts próprios, com o carregamento direto por `file://` preservado.

- CSS, interface e processamento em arquivos separados, com abertura direta por `file://` e worker quando servido.

- Imagem, servidores locais e documentação separados em `assets/`, `scripts/` e `docs/`. O aplicativo continua na raiz.

- Identidade D·Gravador com monograma na aba do navegador e documentação dos modos e das exportações.

- Minutagem opcional no texto exportado e exportação textual para QualiLab com substituição dos nomes dos falantes.

- Exportação QDPX com mídia incorporada, transcrição sincronizada e códigos de falante.

- TAGARELA v1 INT8 como opção local experimental para português brasileiro, com a mesma diarização. Whisper Small é o padrão para instalações novas.

- Local como padrão, com GreenPT e OpenRouter no lugar do serviço externo anterior.
- Chaves em memória, aviso de privacidade e autorização por envio.
- Diarização por palavra no GreenPT e separação local opcional no OpenRouter.

## 02 e 03/09/2026

A diarização desta rodada é **porte da costura de janelas do pyannote**, feita a partir do [`onnx-asr`](https://github.com/istupakov/onnx-asr) (MIT), biblioteca que encontramos por ela ser o que o [Transcritório](https://github.com/antrologos/Transcritorio) usa para rodar o Parakeet. Detalhes e crédito no README.

### A fala sobreposta deixou de ser jogada fora

O modelo que detecta vozes classifica cada pedacinho de áudio em 7 categorias: ninguém falando, locutor 1, 2, 3, e três combinações de duas pessoas falando ao mesmo tempo. O app **descartava as combinações**, e com isso todo trecho em que duas pessoas se atropelavam simplesmente desaparecia da separação de falantes. Em entrevista, atropelo é o normal.

Agora a probabilidade das combinações entra nas duas pessoas envolvidas, que é a leitura correta: um pedaço marcado como "locutor 1 e locutor 2" é evidência a favor dos dois, não evidência de que ninguém falou.

Consequência obrigatória: como dois trechos podem passar a cobrir o mesmo instante, o cálculo da impressão digital da voz ignora os momentos de atropelo, porque um recorte dali misturaria duas vozes num vetor só. Quando um trecho não tem nenhum instante limpo, ele é usado mesmo assim e o log avisa, porque a atribuição de locutor dele é menos confiável.

### As janelas de análise passaram a se sobrepor

Antes o áudio era analisado em pedaços de 10 segundos encostados um no outro. Agora eles se sobrepõem pela metade e a região comum é fundida pela média, como faz o pyannote original: cada instante passa a ter duas medições independentes em vez de uma.

Para fundir é preciso antes resolver um detalhe que não é óbvio: os rótulos "locutor 1, 2, 3" valem **só dentro de cada janela**, então o locutor 1 de uma pode ser o locutor 2 da seguinte. Fundir sem descobrir qual é qual misturaria duas pessoas na mesma coluna, o que é pior que não fundir. O app agora testa as 6 combinações possíveis e fica com a que casa melhor na região de sobreposição.

**Isso vale sozinho, e foi medido com controle.** Num teste com resposta conhecida (locutor A de 0 a 12s, B de 13 a 24s, com os rótulos embaralhados a cada janela de propósito):

| | trechos encontrados | início do locutor B |
|---|---|---|
| com o casamento de rótulos | 2 (correto) | 13,01 s (verdade: 13,00) |
| sem o casamento | 4 | 14,97 s |

Sem o casamento, quase **2 segundos de fala foram apagados** na emenda entre janelas, porque a média misturou a voz de um com o silêncio do outro e o resultado caiu abaixo do limite de detecção.

### Efeitos colaterais medidos

- Os trechos de fala caíram de **75 para 34** no mesmo áudio, com os mesmos 2 locutores: a fusão junta fragmentos que antes saíam picados.
- O custo é **+11%** nessa etapa. Menos do que parece porque detectar vozes é só 7% do tempo de diarização; calcular a impressão digital das vozes é 90%.
- A montagem dos turnos precisou de critério de desempate: com trechos sobrepostos, mais de um pode conter a mesma palavra, e antes vencia o primeiro da lista, que é arbitrário. Agora vence o locutor com maior probabilidade média no trecho.

**O que ainda não foi feito:** isso foi validado com dados fabricados de resposta conhecida e num clipe sintético, mas **não** nas gravações reais de reunião de 38 minutos.

### Servidor local: o WASM passou a usar vários núcleos

Descoberta com o maior efeito da rodada, e não tem nada a ver com o código do app.

Existem dois cabeçalhos HTTP (`Cross-Origin-Opener-Policy` e `Cross-Origin-Embedder-Policy`) que autorizam o navegador a usar **vários núcleos do processador**. Sem eles, o runtime que executa os modelos roda em um núcleo só. Como calcular a impressão digital das vozes é 90% do custo da diarização, e é justamente essa parte que estava presa num núcleo, o efeito é grande.

Medido num i5-1240P, com duas origens no ar ao mesmo tempo e rodadas alternadas entre elas para que a instabilidade da máquina não falseasse o resultado:

| | núcleos usados | tempo por cálculo de voz | tempo por detecção |
|---|---|---|---|
| sem os cabeçalhos | 1 | 1548 a 1576 ms | 361 a 410 ms |
| com os cabeçalhos | 4 | 524 a 552 ms | 174 a 180 ms |

**2,9× mais rápido no cálculo de voz, 2,2× na detecção.** Numa separação de falantes de 2 minutos de áudio, isso é a diferença entre cerca de 97 e cerca de 35 segundos.

### `servir.py` novo, e `servir.mjs` atualizado

- **`servir.py`** (novo): serve a pasta com os cabeçalhos, usando só a biblioteca padrão do Python. Existe porque o `servir.mjs` precisa de Node, que não está instalado em toda máquina, e porque o `py -m http.server` não manda os cabeçalhos.
- **`servir.mjs`**: passou a mandar os mesmos cabeçalhos. **Não foi executado**, porque não há Node na máquina de referência.

Verificado que nada quebra com os cabeçalhos ligados: a biblioteca continua carregando do CDN, os modelos continuam baixando do HuggingFace, o Web Worker herda a política e o app abre normalmente, sem erro no console.

**Atenção ao medir tempo:** `py -m http.server` serve igual mas sem os cabeçalhos, e a diarização fica cerca de 3× mais lenta. Qualquer número tirado dele não é comparável. Digitar `crossOriginIsolated` no console do navegador diz na hora em qual dos dois você está.

Isso **não ajuda ao abrir o arquivo direto do disco** (`file://`), onde não existe cabeçalho nenhum: lá o processamento segue em um núcleo só.

### Correções de documentação

Três coisas que estavam registradas erradas ou de forma que induzia a erro:

- **A cobertura de 94% no clipe de referência não é defeito.** O clipe tem 15 pausas de 0,4 segundo entre as falas, o que é 5% do total por construção. E a interface mostra o menor dos dois números de cobertura que calcula, o que confundia: o checklist pedia "cobertura de palavras em 100%" enquanto a tela mostrava a de tempo. O que indica regressão ali é **aviso**, não o número.
- **Não conte palavras contra o clipe de referência sem desfazer a normalização de número.** O gabarito escreve por extenso e o app escreve em dígito (`quarenta e sete` → `47`), o que deflaciona a contagem em 13 palavras e faz parecer que houve perda. Somando de volta dá exatamente as 308 esperadas.
- **O whisper-small roda no laptop de vídeo integrado com a mesma qualidade da placa dedicada**: 16 de 16 turnos com locutor correto, zero palavra perdida, e exatamente os mesmos três erros de transcrição. O laptop só paga em tempo. Reforça o small como padrão até em máquina fraca, onde o base falha feio.

### Duas hipóteses testadas e descartadas

Ficam registradas para não serem reinvestigadas:

- **Faltava uma normalização no cálculo da voz?** Não. A biblioteca já subtrai a média por banda de frequência, e a configuração do modelo é justamente a que liga esse comportamento. A diferença de limiar em relação ao pyannote original tem outra causa.
- **Valia portar o agrupamento do pyannote?** Não, porque já está portado. O código original usa só matemática de vetores, sem GPU e sem biblioteca pesada, e faz exatamente o que este repositório já fazia. O que de fato falta é como o pyannote calcula a voz: ele passa uma máscara de quais instantes pertencem a cada pessoa **para dentro** do modelo, e o modelo usado aqui não tem essa entrada.
