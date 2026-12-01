# Assistente de recrutamento

Backend para atendimento de vagas do Burger King em Caucaia/CE e Parnamirim/Natal-RN, receber mensagens pela WhatsApp Business Platform (Cloud API), conduzir o cadastro e exportar candidatos em CSV para abrir no Excel.

## Rodar localmente

Instale Node.js 20 ou superior e dê dois cliques em `Abrir Assistente.bat`. O servidor inicia em segundo plano e abre `http://127.0.0.1:3000` no navegador. O painel local não pede senha. Os logs ficam em `data/server.log` e `data/server-error.log`.

O arquivo `.env` contém as configurações locais. Não compartilhe nem versione esse arquivo.

Para reiniciar o servidor manualmente, use `npm start` no terminal.

## Hospedagem pública para webhook

Para testes de webhook, instale `cloudflared`, mantenha o servidor rodando e execute `cloudflared tunnel --url http://127.0.0.1:3000` em outro terminal. Use a URL HTTPS impressa pelo túnel como base pública e acrescente `/webhook` para o callback da Meta.

O túnel rápido é temporário: fica disponível somente enquanto o comando estiver rodando e o endereço muda quando ele é recriado. Ele serve para desenvolvimento e testes. Para uma apresentação estável, publique o servidor em um host permanente.

O painel local simula a conversa usando o mesmo fluxo, validações, sessões e armazenamento que o webhook do WhatsApp. As mensagens locais são marcadas como `Simulação local`; mensagens recebidas pela API oficial ficam marcadas como `WhatsApp`. Os cadastros ficam em `data/store.json`, fora do controle de versão. O botão `Baixar planilha CSV` exporta os registros atuais. As vagas são configuradas em `config/vacancies.json`; as imagens do procedimento ficam em `public/vacancies/`.

## Conectar a Meta

1. Crie/configure um app em [Meta for Developers](https://developers.facebook.com/) com WhatsApp e use o número de teste para começar.
2. Preencha no `.env` `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN` e `WHATSAPP_APP_SECRET`. O `WHATSAPP_VERIFY_TOKEN` deve ser o mesmo token informado ao registrar o webhook; não é o token de acesso.
3. Configure o callback com a URL do túnel seguida de `/webhook`, informe o mesmo verify token e assine o campo `messages` do webhook do WhatsApp.
4. Envie uma mensagem ao número de teste. Quando o candidato responder, a Meta envia o webhook; o servidor pergunta uma informação de cada vez, salva o registro e responde pelo Cloud API.

A Cloud API envia mensagens via `POST https://graph.facebook.com/{API_VERSION}/{PHONE_NUMBER_ID}/messages` e usa webhooks para entregar mensagens recebidas. Consulte a [visão geral oficial da WhatsApp Business Platform](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview) e siga o onboarding atual no painel da Meta.

## Publicar no Render

O servidor aceita a porta e o host definidos pelo provedor (`PORT` e `HOST`). Para Render, `HOST` deve ser `0.0.0.0`. A publicação exige conectar um repositório Git e cadastrar os segredos do `.env` como variáveis de ambiente no serviço. Antes de usar com candidatos reais, configure armazenamento persistente: o JSON local é adequado para desenvolvimento, enquanto o sistema de arquivos padrão do Render é temporário entre reinicializações/deploys.

## Limites deste primeiro backend

- As duas vagas, imagens e seus detalhes foram configurados a partir do procedimento enviado.
- A escolha do dia da entrevista em Caucaia é apenas uma preferência: o servidor não consulta a planilha nem reserva uma das 15 vagas por agenda.
- O armazenamento JSON serve para desenvolvimento em uma instância. Para produção, migrar para banco de dados, restringir o painel/CSV, definir retenção e política de privacidade e fazer backup.
- O fluxo usa perguntas e opções guiadas; não há modelo de IA conectado ainda. Ele não manda e-mail; registra o endereço para contato posterior.
- Não coloque tokens no código nem os envie pelo chat. Mantenha-os apenas no `.env` do servidor.
- O painel e a exportação CSV exigem autenticação Basic: configure `DASHBOARD_USER` e `DASHBOARD_PASSWORD` no `.env`.
- Para enviar as imagens das vagas pelo WhatsApp, `PUBLIC_BASE_URL` deve apontar para o domínio HTTPS público do serviço.
