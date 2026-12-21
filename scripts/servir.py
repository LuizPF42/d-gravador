"""Servidor estático mínimo para abrir o app. Equivalente ao servir.mjs, sem Node.

    py scripts/servir.py            -> http://localhost:8099
    py scripts/servir.py 3000       -> outra porta

Só usa a biblioteca padrão. Existe por dois motivos: o servir.mjs precisa de Node, que
não está instalado em toda máquina, e o `py -m http.server` NÃO manda os cabeçalhos
abaixo, que é a parte que importa.

COOP + COEP não são decoração. Eles ligam `crossOriginIsolated`, que é a condição que o
onnxruntime-web exige para usar a build multi-thread do WASM. Sem eles o WASM roda em UM
thread, e o embedding de voz é 90% do custo da diarização. Medido em 02/09/2026 num
i5-1240P, contando forwards e intercalando as rodadas entre duas origens para anular a
deriva da máquina:

    sem os cabeçalhos   1 thread    1548-1576 ms por embedding, 361-410 ms por segmentação
    com os cabeçalhos   4 threads    524-552 ms                 174-180 ms

2,9x no embedding e 2,2x na segmentação. Numa diarização de 126s de áudio isso é ~97s
contra ~35s, ou seja, a diferença entre a diarização ser o gargalo e não ser.

O COEP require-corp exige que TODO recurso de outra origem seja limpo de CORS. Verificado:
o jsdelivr (biblioteca) e o huggingface.co (modelos) passam, o worker por Blob herda a
política, e o app carrega e roda igual, sem erro no console. Se algum dia entrar um
recurso externo sem CORS, ele quebra aqui e não na máquina de outra pessoa.

Isto NÃO ajuda em file://, onde não há cabeçalho nenhum: lá o WASM segue em um thread só,
e isso entra no custo de escolher file:// por conveniência de autorização.
"""
import functools
import http.server
import os
import sys
from pathlib import Path

RAIZ = Path(__file__).resolve().parent.parent
PORTA = int(sys.argv[1]) if len(sys.argv) > 1 else 8099

# No console do Windows o Python já escreve UTF-8, mas ao redirecionar para arquivo ou
# pipe ele cai na codepage local e o texto acentuado sai quebrado no log. Uma linha
# resolve, e vale porque a máquina de referência deste projeto é Windows.
for fluxo in (sys.stdout, sys.stderr):
    try:
        fluxo.reconfigure(encoding='utf-8')
    except (AttributeError, ValueError):
        pass

# O mimetypes do Windows sai do registro e costuma não conhecer os formatos de áudio,
# o que faz o navegador recusar o arquivo. Mesma lista do servir.mjs, fixada aqui.
MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
    '.png': 'image/png',
    '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
    '.webm': 'audio/webm', '.mp4': 'video/mp4', '.flac': 'audio/flac',
}


class Handler(http.server.SimpleHTTPRequestHandler):
    # HTTP/1.1 para o navegador reusar a conexão. Exige Content-Length correto, que o
    # SimpleHTTPRequestHandler já manda.
    protocol_version = 'HTTP/1.1'
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, **MIME}

    def end_headers(self):
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
        self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()

    def log_message(self, formato, *args):
        pass                                   # silencioso, como o servir.mjs

    def log_error(self, formato, *args):
        sys.stderr.write(f'{formato % args}\n')


class Servidor(http.server.ThreadingHTTPServer):
    # O TCPServer liga SO_REUSEADDR por padrão, e no Windows isso permite bindar numa
    # porta JÁ EM USO: o segundo servidor sobe calado e os dois passam a disputar as
    # conexões, o que aparece como página que às vezes carrega e às vezes não. Medido
    # aqui. No POSIX a flag tem outra semântica e serve para não esbarrar no TIME_WAIT
    # ao reiniciar, que é útil, então só desligamos no Windows.
    allow_reuse_address = os.name != 'nt'
    daemon_threads = True


def main():
    # ThreadingHTTPServer, não HTTPServer: com um thread só, o keep-alive do navegador
    # segura a única conexão e o servidor para de responder no meio do uso. Aconteceu
    # durante o teste dos cabeçalhos e custou um diagnóstico à toa.
    #
    # Escuta só em 127.0.0.1, e não em todas as interfaces, porque isto serve a pasta do
    # repositório inteira: em rede de laboratório ou de café isso não deve sair da máquina.
    # Sem tentar classificar o erro: no Windows o código de "porta em uso" chega em
    # winerror (10048) e não em errno, e uma primeira versão daqui checava socket.EADDRINUSE,
    # que não existe. Falha de bind no arranque é quase sempre porta ocupada, então a
    # mensagem diz isso e mostra o erro cru em vez de esconder o caso raro.
    try:
        servidor = Servidor(('127.0.0.1', PORTA), functools.partial(Handler, directory=str(RAIZ)))
    except OSError as erro:
        sys.exit(f'Não foi possível escutar na porta {PORTA}. O motivo mais comum é ela já '
                 f'estar em uso: feche o outro servidor ou passe outra porta, por exemplo '
                 f'"py scripts/servir.py {PORTA + 1}".\nErro do sistema: {erro}')
    print(f'Servindo {RAIZ}')
    print(f'Abra:  http://localhost:{PORTA}')
    print('Multi-thread do WASM ligado (COOP/COEP). Confira com crossOriginIsolated no console.')
    print('Ctrl+C para parar.')
    try:
        servidor.serve_forever()
    except KeyboardInterrupt:
        print('\nParado.')
    finally:
        servidor.server_close()


if __name__ == '__main__':
    main()
