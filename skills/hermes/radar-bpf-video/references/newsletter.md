# Newsletter semanal (Radar BPF)

Procedimento para transformar o Radar Semanal (domingo) em e-mail HTML + post de LinkedIn.

## 1. Gerar
`cd ~/canal-bpf && python3 newsletter.py dados/legenda_<data>.txt` (aceita o arquivo da edição ou o resumo da semana).
Saídas:
- `saida/newsletter_<data>.html` — e-mail de 600px, CTA em botão, fontes clicáveis, rodapé com descadastro
- `saida/newsletter_<data>.txt` — versão texto puro (o corpo enviado por e-mail)
- `dados/linkedin_<data>.txt` — post enxuto (≤1300 caracteres, UTM `linkedin`, gancho + bullets + CTA + fecho)

O parser: CTA pode estar em bloco próprio (`Conheça o Feed_BPF...`) ou no fim do parágrafo; linhas com `#` viram linha de hashtags; bloco `Fontes:` sai como lista de URLs. Sem CTA reconhecido, o script usa a URL padrão do Feed_BPF.

## 2. Publicar a página (recomendado)
`cp saida/newsletter_<data>.html publica/` → fica em `https://midia.bpfconsult.com.br/newsletter_<data>.html` (o Caddy/servidor já serve essa pasta).
Confira: `curl -sI https://midia.bpfconsult.com.br/newsletter_<data>.html | head -1` (esperar 200).

## 3. Disparar por e-mail
O envio é feito pelo `mail_gd.py` (SMTP GoDaddy `smtp.secureserver.net:465`, credenciais em `~/.config/canal-bpf/mail.env`) — ele registra em `marketing/enviados_log.csv`:

`python3 mail_gd.py send <para> "<assunto>" <arquivo.txt>`

Corpo em texto puro: síntese dos itens (data | assunto — link + contexto), "O que vem na próxima semana", CTA com link para a página HTML e as fontes com URL completa. Envie sempre cópia para `claudiolx.nunes@gmail.com` (e-mail do próprio Cláudio); sem lista de assinantes, o envio vira teste para `contato@bpfconsult.com.br`. O corpo vai em texto puro com link para a página HTML — `mail_gd.py` não anexa HTML; o multipart MIME em smtplib próprio pendurou no SMTP GoDaddy na última tentativa, então não reinvente MIME.

## Regras
- Só o Radar Semanal vira newsletter; edições diárias ficam nas 4 redes (vídeo + legenda).
- URL completa em toda fonte (nunca só o domínio) e nenhuma menção a "Vaccinar".
- Sem aprovação do Cláudio, nada vai para o ar — nem a página nem o e-mail.
- Newsletter é o documento completo (5-6 itens, 1-2 linhas cada); LinkedIn recebe só a versão curta.