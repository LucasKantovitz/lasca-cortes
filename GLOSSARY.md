# Glossário da Lasca

**Baixar**: trazer um vídeo de uma rede social para uma pasta que o usuário escolhe a cada vez. O vídeo fica no computador.

**Baixador**: a parte da Lasca que baixa os vídeos. Ela precisa ser atualizada de vez em quando, porque as redes sociais mudam e um baixador antigo para de conseguir baixar. _Evite_: "yt-dlp" (o nome da ferramenta por baixo) para o usuário.

**Só transcrever**: transcrever o que é falado num link sem guardar o vídeo nem o som. O resultado só vira arquivo quando o usuário pede para salvar. _Evite_: "baixar a transcrição".

**Corte**: um trecho do vídeo, com o seu enquadramento, título e gancho, que vira um vídeo vertical. Toda edição que muda esse vídeo passa por um só módulo, `renderer/clip.js` (ticket 24). Pode ter **trechos tirados**: o vídeo dele são as partes que ficam, emendadas.

**Borda**: o começo ou o fim de um corte. Ela cai numa "pausa" ou na "fala"; quando cai dentro de uma palavra, o card avisa que a borda corta uma palavra. _Evite_: "ponta", "corte" (o corte é o trecho inteiro).

**Placa**: a tarja com o nome do programa e uma frase entre aspas seguida de quem a disse (por exemplo, “NINGUÉM ME CONTOU ISSO NO PRIMEIRO EMPREGO”, DIZ A CONVIDADA), queimada no vídeo no lugar do título. _Evite_: "título" (o título é o texto simples da versão normal), "card do Instagram".

**Versão com placa**: um segundo vídeo do mesmo corte, igual à versão normal, mas com a placa no lugar do título. Só sai quando o usuário pede na exportação; a versão normal sai sempre.

**Hashtags fixas**: as hashtags do programa que entram em todo post, antes das que a IA sugere. Com elas, o post tem no máximo 5 hashtags.

**Trecho tirado**: um pedaço de dentro de um corte que não entra no vídeo dele (uma pergunta, um desvio). O corte continua indo do início ao fim, com a lista dos trechos tirados (`removed`); a duração e a exportação contam só as partes que ficam (`LascaShared.keptParts`), e "Tocar" pula os trechos. Marca-se com "Tirar trecho" (X) duas vezes e devolve-se pelo ✕ do card (ticket 45).

**Exportação desatualizada**: o vídeo já exportado de um corte não mostra mais o corte como ele está (mudou uma borda, o enquadramento, o título, o gancho, o formato, a qualidade, a legenda ou uma fala corrigida dentro do corte…) e precisa ser exportado de novo. O arquivo antigo continua no lugar. Descrição e hashtags não contam, porque só vão para o `.txt` do post. A **versão com placa** é conferida à parte, pelo que ela mostra: mudar a placa não desatualiza a versão normal, e mudar o título não desatualiza a versão com placa.

**Busca local**: o "Encontrar momentos" sem IA. Escolhe os cortes no próprio computador, pelo que é falado (a transcrição) e pela energia do áudio. Nada sai da máquina, e não custa nada. _Evite_: "análise grátis", "modo sem IA".

**Motivo**: a linha curta no card de um corte que diz por que ele foi escolhido (por exemplo, "Começa com pergunta · risada aos 0:12"). Vem da IA ou da busca local.

**Avaliação**: o "Gostei" ou "Não gostei" que o usuário dá a um corte, com um porquê opcional. Sem marcação, o corte está "não avaliado", que é diferente de "não gostei". Fica só no projeto, não muda o vídeo nem a busca, e serve de gabarito para medir a **Busca local**. O porquê explica uma avaliação, então sai quando ela muda ou é tirada. Uma nova busca não apaga um corte avaliado: ele fica entre os manuais, fora da ordem da busca. _Evite_: "nota" (a posição e a barra do card são da escolha da IA ou da busca, não do usuário).

**Parte 2**: um corte manual criado a partir de outro, que começa onde ele termina, para continuar o mesmo assunto em outra publicação. Depois de criada, a parte é um corte como os outros: mudar a borda de uma não mexe na outra.

**Gancho**: uma frase de dentro do corte, de até `HOOK_MAX` segundos, tocada antes do corte inteiro como um teaser. Só vale quando o usuário o liga e enquanto a frase está dentro do corte. Ele conta na duração do corte: se o total passar do máximo, o fim do corte recua (e volta quando o gancho é desligado). A frase pode vir da IA (`hookAi`), da Lasca (`hookAuto`: pelo que é dito, com as mesmas regras da **Busca local**, e pela energia do áudio só para desempatar) ou da escolha do usuário. As regras ficam num só módulo, em `renderer/shared.js` (ticket 21).
