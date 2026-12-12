# Pedido de não receber mensagens proativas, gravado no contato

Uma linha por organização e contato em `contact_proactive_optouts`: origem (`ai`, `human`, `automation`, `import`), canal, data e reversão. Só ids, códigos e datas; nenhum texto de cliente. Histórico de cada gravação e reversão em `audit_logs` (`entity=contact_optout`).

## Regras do dono (11/12/2026)
1. Resposta legítima a mensagem iniciada pelo cliente continua permitida (IA, automação relevante ou atendente).
2. Envio manual não é exceção geral: modelo comercial e mensagem proativa de atendente respeitam a preferência do contato.
3. A classificação considera finalidade, origem e contexto. Não basta saber se quem enviou é pessoa ou automação.
4. O cliente voltar a falar permite responder o pedido, mas não remove o bloqueio de ofertas comerciais futuras.
5. Na última etapa do envio a validação é obrigatória para toda comunicação proativa, inclusive quando a origem não identifica o contato. Sem identificador, não passa em silêncio.
6. Preferência impossível de consultar: o envio proativo falha em segurança (retido). Ausência comprovada de bloqueio é diferente de falha de consulta.
7. Mensagens operacionais necessárias são preservadas (critério abaixo).
8. Testes adversariais obrigatórios nos caminhos manual, API, campanha, automação e resposta a mensagem recebida.

## Como a decisão é tomada (`assertOutboundAllowed`)
Uma única decisão, no ponto que executa o envio, independente do que a origem disse ou de política a montante (`src/lib/outbound-decision.ts`: `classifyOutbound` linha 73, `decideOutbound` 156, `assertOutboundAllowed` 308). O ator (pessoa, IA, automação, API) nunca é entrada. Entradas: finalidade (vem do escopo, aberto só por código do sistema), conteúdo (texto livre, modelo com categoria lida na Graph, ou não-comunicação) e fatos lidos no banco.

### Classificação
| Classe | Quando | Com contato bloqueado | Exemplos |
|---|---|---|---|
| RESPOSTA | texto livre, finalidade de resposta, E o cliente escreveu nas últimas 24 h numa conversa ativa do mesmo canal (depois do último reinício de sessão), para o mesmo contato | passa (o bloqueio não é removido) | atendente ou IA respondendo "oi" que o cliente acabou de mandar; resposta por e-mail na mesma caixa dentro da janela; webchat |
| OPERACIONAL | modelo UTILITY com vínculo verificável (abaixo), fora de envio em massa; ou modelo UTILITY dentro de contexto de resposta | passa | aviso de um negócio já ganho do próprio contato; retomada pedida pelo cliente (agenda `scheduled`) |
| PROATIVA | todo o resto: texto sem contexto, MARKETING, categoria desconhecida, AUTHENTICATION (sem processo de autenticação no sistema), qualquer coisa em campanha/envio em massa, API externa, régua, inatividade, pesquisa | barrada (409 `CONTACT_OPTED_OUT` na rota; `OutboundGuardBlockedError("contact_opted_out")` no envio) | campanha de modelo; atendente abrindo conversa com modelo comercial; texto da API fora da janela |
| NAO_COMUNICACAO | reação, confirmação de leitura, "digitando", revogação de mensagem; grupo; e-mail transacional do sistema (decisão explícita `nonContact`) | passa, sem consulta | reação a mensagem do cliente |

Texto livre nunca é operacional. Contexto de resposta não torna comercial um modelo MARKETING. O envio por API externa é proativo mesmo dentro da janela.

### Critério de "operacional" (decisão do dono)
A categoria Meta é só sinal inicial, nunca critério único, e é lida da Graph no servidor no momento do envio (nunca de `WhatsAppTemplateConfig.category` nem do corpo da rota; 1 tentativa, 4 s, cache de 5 min só para sucesso; falha = desconhecida).
- MARKETING ou desconhecida: respeita o bloqueio.
- UTILITY: operacional só com vínculo verificável a necessidade real, matrícula, contrato, pedido ou serviço existente.
- AUTHENTICATION: só ligada a processo legítimo de autenticação. Hoje não existe esse processo no sistema, então é tratada como comercial.
- Campanhas e envios em massa: respeitam o bloqueio qualquer que seja a categoria (inclui automação disparada por campanha).
- Sem prova do propósito operacional, aplica-se o bloqueio. Nada é inventado nem presumido.

Sinais verificados (`src/lib/outbound-facts.ts`, parâmetros em `OPERATIONAL_LINK_PARAMS`, linha 63):
- L1 relação vigente: negócio com `status = WON`, do mesmo contato e da mesma organização.
- L2 pedido do cliente em execução: linha da agenda (`kind = scheduled`, `status = SENDING`) criada DEPOIS do bloqueio, com mensagem do cliente nas 24 h anteriores à criação, na conversa ativa do contato.
- L3 atendimento aberto pelo cliente: conversa ativa do canal de saída com mensagem recebida nos últimos 7 dias.
Os nomes são genéricos; o núcleo não cita curso, matrícula, empresa ou segmento.

### A proteção é centralizada?
Sim para o envio ao provedor: todo ponto de saída chama `assertOutboundAllowed` antes de falar com o provedor.
- Meta WhatsApp `src/lib/meta-whatsapp/client.ts:460`, Messenger/Instagram `src/lib/meta-messaging/client.ts:74`, Baileys `src/workers/baileys/baileys-session.ts:752`, e-mail da caixa `src/services/email-smtp.ts:334`, e-mail do sistema `src/lib/mail/transport.ts:121`, webchat da IA `src/services/ai/send-agent-webchat.ts:96`.
- Consumidor das filas (`guardQueueJob`, `src/lib/proactive-send-queue.ts`) e filtros de origem (`checkContactProactiveOptOut`, `src/lib/proactive-send-guard.ts`) são camadas antes; não são a proteção. Origens que podem ter modelo operacional adiam para a última etapa (`deferToLastStep`); campanha nunca adia.
- Sem escopo (envio de pessoa ou reativo) também passa pela decisão; sem organização resolvível retém (`no_org`).
Pré-checagem das rotas de pessoa (`outboundPrecheckResponse`, mesma decisão, antes de gravar a bolha): `conversations/:id/messages` (também cobre o webchat humano, que grava direto no banco), `conversations/:id/products`, `deals/:id/messages`, `deals/:id/product-message`. Falhas: 409 `CONTACT_OPTED_OUT`, 423 `PROACTIVE_SENDS_STOPPED`.
Limite conhecido: conversa sem contato (visitante anônimo do webchat) não tem preferência registrável e a rota humana não consulta.

### Falha segura
Consulta tri-estado: NENHUM (ausência comprovada), ATIVO, INDISPONIVEL (erro, timeout, tabela ou coluna ausente, nenhum identificador). INDISPONIVEL num envio proativo retém (`ProactiveSendHeldError`, `read_failed` ou `no_org`); texto com contexto de resposta verificado sai mesmo assim (resposta legítima preservada). Falha ao ler um fato de que o envio dependia (contexto, vínculo) também retém. O kill switch (`proactive.sendsStopped`) é lido antes e continua valendo.

### Quem é o contato
Resolvido pelo destino real do envio (telefone com sufixo de 8 dígitos confirmado em memória, BSUID, PSID/IGSID, JID, e-mail, visitante do webchat), sempre dentro da organização. O `contactId` do escopo é só mais um sinal: se uma rota o esquece, o destino ainda barra. Contatos duplicados com o mesmo telefone: basta um bloqueado.

## Regra de cada origem
- Barra na origem: campanha (inclui o tipo automação), inatividade e pesquisa de satisfação, API externa, texto/mídia de automação proativa e e-mail de automação ao contato (e-mail "Para" interno não é do contato).
- Adia para a última etapa: passo de modelo da automação, agenda `scheduled`, mensagem agendada por pessoa, `deals/:id/messages` kind modelo.
- Retomada pedida pelo cliente depois do bloqueio (agenda `scheduled`) é verificada por L2 e sai como resposta (dentro da janela) ou operacional (UTILITY); sem revogar.
- "Conversa criada" só é reativa se o cliente a abriu (mensagem recebida no banco); o campo `source` do pedido é forjável e não vale.
- Volta do cliente: só uma frase explícita ("quero voltar a receber") revoga, com origem `client`. Falar de outro assunto não revoga.
- Reversão por pessoa: `DELETE /api/contacts/:id/optout`, permissão `contact:optout_revoke` (gestor e administrador).

## Onde é consultado
`assertOutboundAllowed` (última etapa, por destino e conteúdo), `outboundPrecheckResponse` (rotas de pessoa), `guardQueueJob` (fila, relê o registro) e `checkContactProactiveOptOut` (filtro da origem). Leitura direto no banco, sem cache; custo de contato sem registro: 1 consulta indexada por organização. A única consulta crua (`outbound-facts.ts`) é filtrada por organização, parte da tabela de registros e junta o contato pela chave primária.

## Configuração (chave de organização `contact.optOut`, JSON; ausente = padrões)
| Campo | Padrão | Efeito |
|---|---|---|
| `enforce` | `true` | `false` solta o bloqueio da organização (a gravação continua). É uma chave que afrouxa a proteção: restrinja quem pode alterá-la. |
| `captureFromAi` | `false` | `true`: a IA grava o pedido quando o turno encerra. Desligado, só conta `contact_optout.would_capture`. |
| `reactivation` | `explicit` | Só `explicit` tem efeito (volta por frase explícita). `new_request` é aceito pela validação, mas **não está implementado**: nenhum ponto do código informa "conversa nova" ao gancho, então não muda nada. Não use. |
| `optInTerms` | lista padrão | Frases de volta da organização. |
| `humanTemplate` | `warn` | Reservado para o aviso no envio de modelo por pessoa (tela). |

Emergência: `CONTACT_OPTOUT_ENFORCE_DISABLED=1` e reiniciar os workers (solta a decisão inteira; é a única forma de desligar a proteção além de `enforce`).

## Serviços que precisam ser atualizados juntos
O bloqueio é lido em mais de um processo; versão antiga de um deles deixa aquele ponto sem bloqueio. Hoje `worker-campaigns` e `worker-distribution` rodam a versão anterior e não são atualizados automaticamente na publicação (conferir no EasyPanel e subir à mão).

| Serviço | Precisa subir junto? | Se ficar na versão anterior |
|---|---|---|
| `worker-campaigns` | **Sim, obrigatório, na mesma janela** | A única consulta do bloqueio na campanha está em `src/workers/campaigns-worker.ts` (`processRecipient`). Versão anterior não consulta: campanha de **modelo** sai para contato bloqueado (a trava de última milha também não barra, porque a versão anterior não leva o `contactId` no escopo). Campanha de **automação** é pulada no worker de automação (versão nova), mas o destinatário já foi dado como enviado pela campanha (conta como enviado, sem aviso). |
| `worker-distribution` | Recomendado, risco baixo | Não consulta nem grava o bloqueio: nenhum arquivo de `distribution-worker.ts`, `src/jobs/distribution` ou `src/services/distribution` importa `contact-optout` ou `proactive-send-guard`, e ele só atribui conversas (não envia mensagem). Ficar na versão anterior não deixa envio sem bloqueio; subir junto só mantém todos na mesma versão. |
| API, `worker-whatsapp`, `worker-baileys`, `worker-automations` | Sim, mesma janela | Mesma regra do `docs/runbook-kill-switch-proativo.md` (seção 1). Réplica antiga não barra: API por token, passo de automação e consumidor das filas ficam sem o bloqueio. |

A decisão da última etapa (`outbound-decision`) vive no cliente da Meta, no Baileys, no e-mail e no webchat: qualquer serviço que envie precisa estar na versão nova. `worker-campaigns` na versão anterior continua sem consulta nem última etapa nova: é o ponto de maior risco da janela.

Conferência depois de subir: nenhuma réplica antiga de pé em nenhum dos serviços acima; a métrica `proactive.contact_optout_block{kind="campaign"}` passa a crescer quando houver contato bloqueado em campanha.

## Operação: tabela ausente
A migração `contact_proactive_optouts` precisa estar aplicada ANTES do código novo. Se a tabela não existir, a consulta é "indisponível" (não "sem bloqueio"): todo envio proativo fica retido (métrica `contact_optout.table_missing`, aviso no log) até a migração rodar, e texto de resposta com contexto verificado continua saindo. Retido volta sozinho depois da migração, dentro da validade do kill switch. Conferir antes de publicar: `SELECT to_regclass('public.contact_proactive_optouts');` deve devolver o nome.

## Reverter
1. Por organização: `{"enforce": false}` em `contact.optOut`.
2. Emergência: variável acima.
3. Código: reverter o PR (a tabela fica sem leitor). O contexto de resposta e o vínculo operacional só existem no código novo.
4. Banco: `DROP TABLE IF EXISTS "contact_proactive_optouts";` só depois do passo 3 (apaga registros legais; exporte antes).
