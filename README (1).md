# Life AI Server

Servidor que serve o site (`public/index.html`) e renderiza a edit com FFmpeg.

## Subir
1. Crie um repositório no GitHub e envie estes arquivos (Dockerfile, package.json, server.js, public/).
2. No Render: New > Web Service > escolha o repositório > Runtime: Docker.
3. Abra a URL do serviço. O site e o render ficam no mesmo endereço.

## Ajustes (variáveis de ambiente)
- `W` e `H`: resolução da saída (padrão 720x1280). Use 1080 e 1920 em planos com mais memória.
- `MAX_SECONDS`: duração máxima da edit (padrão 120).
