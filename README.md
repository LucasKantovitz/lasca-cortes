# Lasca

Aplicativo desktop para Windows que transforma vídeos longos, principalmente podcasts, em **cortes verticais curtos** prontos para as redes sociais.

Você abre um vídeo (ou cola o link), a Lasca transcreve a fala, sugere os melhores trechos, enquadra quem está falando e exporta cada corte em 9:16 com legenda, título e gancho. Quase tudo roda no próprio computador.

> Projeto pessoal, desenvolvido com apoio de IA (Claude Code). Eu defini o que o app deveria fazer, testei cada etapa com vídeos reais e decidi as correções. Os tickets com o processo de cada funcionalidade ficam num repositório privado, porque usam vídeos de teste que não são meus.

## O que ele faz

- **Baixar vídeos** de redes sociais (YouTube, Instagram, TikTok e outras), só de posts públicos, usando o yt-dlp
- **Transcrever a fala no próprio computador**, com o filtro `whisper` do FFmpeg, ou **só transcrever** um link sem guardar o vídeo
- **Sugerir cortes com IA**: só o texto da transcrição é enviado à API do Claude, nunca o vídeo ou o áudio. A IA devolve os trechos com nota, título e gancho
- **Ajustar as bordas** de cada corte para não começar nem terminar no meio de uma palavra
- **Enquadrar em vertical** de quatro jeitos: manual, seguindo o rosto, duas pessoas empilhadas ou seguindo quem está falando (detecção de rosto e de fala com modelos ONNX locais)
- **Editar o corte**: corrigir a legenda, tirar um trecho do meio, colocar título, gancho e tarja com o nome do programa
- **Exportar** em 9:16 com o volume igualado (-14 LUFS) e um arquivo de texto com a legenda do post
- **Salvar o projeto** de cada vídeo para continuar depois

## Tecnologias

- JavaScript e Electron (sem framework na interface)
- FFmpeg e FFprobe (corte, legendas, áudio e transcrição com o filtro `whisper`)
- yt-dlp (downloads)
- ONNX Runtime Web, com os modelos UltraFace (rosto) e Light-ASD (quem está falando)
- API do Claude (Anthropic), com saída estruturada, para escolher os cortes

## Privacidade

- O vídeo e o áudio nunca saem do computador.
- A IA é opcional. Sem chave, o app continua cortando, transcrevendo e enquadrando.
- A chave da API é salva **criptografada** pelo sistema (`safeStorage` do Electron), nunca em texto puro, e não é enviada para a interface.

## Como rodar

Requisitos: Windows, [Node.js](https://nodejs.org/), FFmpeg com o filtro `whisper` e yt-dlp no `PATH`.

```powershell
winget install --id yt-dlp.FFmpeg --exact --version N-121583-g4348bde2d2-20251031
winget install --id yt-dlp.yt-dlp --exact
npm install
npm start
```

Também dá para abrir com um duplo clique em `Abrir Lasca.cmd`.

A chave da API do Claude é colada dentro do próprio app, quando você quiser usar a sugestão de cortes.

## Testes

- `npm run check`: testes de unidade e um teste da linha de produção de vídeo. Não abre janela, não usa internet e não tem custo.
- `npm run check:app`: abre o app em janelas de teste e percorre os fluxos da interface e da IA sozinho (a IA é simulada).
- `npm run instalador`: gera o instalador para Windows.

## Estrutura

```
main.js, preload.js   processo principal do Electron e a ponte com a interface
src/                  mídia (FFmpeg), transcrição, rostos, quem fala, IA, downloads, projetos
renderer/             interface: HTML, CSS e JavaScript puro
models/               modelos ONNX de rosto e de fala, com as licenças
scripts/              testes automatizados e geração do instalador
```

## Licenças de terceiros

- UltraFace (Ultra-Light-Fast-Generic-Face-Detector-1MB): MIT, ver `models/rosto-ultraface-rfb-320.LICENSE.txt`
- Light-ASD: MIT, ver `models/fala-light-asd.LICENSE.txt`

---

Feito por **Lucas Kantovitz Francisco** · [LinkedIn](https://www.linkedin.com/in/lucaskantovitz) · [GitHub](https://github.com/LucasKantovitz)
