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

## Decisões do dono sobre as duas pendências (12/12/2026)
1. "Palavras isoladas: reconheça 'pare', 'stop' e 'sair' como pedidos de bloqueio quando o contexto indicar claramente interrupção de comunicações. Não trate essas palavras automaticamente como bloqueio em qualquer conversa. Por exemplo, 'quero sair do curso' não é necessariamente um pedido para parar mensagens. Considere também as palavras configuradas pelos agentes da empresa. A proteção deve ser consistente entre o registro do bloqueio e a decisão de envio."
2. "Mensagem comum após bloqueio: não aprovo a liberação automática de modelos de utilidade por sete dias após qualquer mensagem, como 'ok'. Uma mensagem posterior pode permitir resposta legítima na mesma conversa e dentro da janela válida, mas não cria autorização geral para novos envios operacionais. Preserve as comunicações operacionais comprovadamente necessárias, sem confundi-las com reativação comercial."

Resumo do que libera envio a contato bloqueado e do que não libera:

| Situação | Libera? |
|---|---|
| RESPOSTA no contexto de resposta (mesma organização, contato, conversa ativa, canal e janela de 24 h), por pessoa, IA, automação pertinente ou API (resposta declarada à conversa): texto livre e modelo UTILITY | Sim (não revoga o bloqueio) |
| OPERACIONAL com o vínculo L2: pedido do PRÓPRIO cliente em execução (agenda `scheduled` criada depois do bloqueio, com mensagem do cliente nas 24 h anteriores), conferido no banco | Sim |
| Mensagem comum do cliente depois do bloqueio ("ok", pergunta, mídia), de qualquer idade, fora do contexto de resposta | Não: não cria vínculo nem prazo |
| Negócio ganho | Não |
| Campanha e qualquer envio em massa, MARKETING, categoria desconhecida, AUTHENTICATION | Não |
| Falha de leitura de qualquer fato | Não envia (retido) |

## Como a decisão é tomada (`assertOutboundAllowed`)
Uma única decisão, no ponto que executa o envio, independente do que a origem disse ou de política a montante (`src/lib/outbound-decision.ts`: `classifyOutbound` linha 76, `purposeFromScope` 100, `decideOutbound` 160, `assertOutboundAllowed` 312, `precheckOutbound` 351). O ator (pessoa, IA, automação, API) nunca é entrada. Entradas: finalidade (vem do escopo, aberto só por código do sistema), conteúdo (texto livre, modelo com categoria lida na Graph, ou não-comunicação) e fatos lidos no banco.

### Classificação
| Classe | Quando | Com contato bloqueado | Exemplos |
|---|---|---|---|
| RESPOSTA | texto livre, finalidade de resposta, E o cliente escreveu nas últimas 24 h numa conversa ativa do mesmo canal (depois do último reinício de sessão), para o mesmo contato | passa (o bloqueio não é removido) | atendente ou IA respondendo "oi" que o cliente acabou de mandar; resposta por e-mail na mesma caixa dentro da janela; webchat |
| OPERACIONAL | modelo UTILITY com vínculo ATUAL verificável (abaixo), fora de envio em massa; ou modelo UTILITY dentro de contexto de resposta | passa | retomada pedida pelo cliente (agenda `scheduled`) |
| PROATIVA | todo o resto: texto sem contexto, MARKETING, categoria desconhecida, AUTHENTICATION (sem processo de autenticação no sistema), qualquer coisa em campanha/envio em massa, API que não é resposta individual declarada (lote, abrir conversa, nota, automação), régua, inatividade, pesquisa, UTILITY sem vínculo atual | barrada (409 `CONTACT_OPTED_OUT` na rota; `OutboundGuardBlockedError("contact_opted_out")` no envio) | campanha de modelo; atendente abrindo conversa com modelo comercial; texto da API fora da janela |
| NAO_COMUNICACAO | reação, confirmação de leitura, "digitando", revogação de mensagem; grupo; e-mail transacional do sistema (decisão explícita `nonContact`) | passa, sem consulta | reação a mensagem do cliente |

Texto livre nunca é operacional. Contexto de resposta não torna comercial um modelo MARKETING. A finalidade da cadeia de escopos é a mais restritiva (abaixo); o emissor (pessoa, IA, automação ou API) nunca é entrada.

### Critério de "operacional" (decisão do dono)
A categoria Meta é só sinal inicial, nunca critério único, e é lida da Graph no servidor no momento do envio (nunca de `WhatsAppTemplateConfig.category` nem do corpo da rota; 1 tentativa, 4 s, cache de 5 min só para sucesso; falha = desconhecida).
- MARKETING ou desconhecida: respeita o bloqueio.
- UTILITY: operacional só com vínculo ATUAL e verificável a uma necessidade real do cliente: o pedido do PRÓPRIO cliente em execução (L2, conferido no banco). **Mensagem comum do cliente depois do bloqueio ("ok", pergunta, mídia) NÃO é vínculo e não libera modelo de utilidade por prazo** (decisão do dono, 12/12; o antigo vínculo "atendimento aberto", L3, com prazo de 7 dias, foi removido). Ela só vale como contexto de RESPOSTA: na mesma conversa ativa, canal e janela de 24 h, e nada além disso. **Negócio ganho NÃO é vínculo**: o status de ganho não comprova serviço ativo (decisão do dono, 11/12), seja de ontem, de 6 meses ou de 2 anos.
- AUTHENTICATION: só ligada a processo legítimo de autenticação. Hoje não existe esse processo no sistema, então é tratada como comercial.
- Campanhas e envios em massa: respeitam o bloqueio qualquer que seja a categoria (inclui automação disparada por campanha).
- Sem prova do propósito operacional, aplica-se o bloqueio. Nada é inventado nem presumido.

Sinais verificados (`src/lib/outbound-facts.ts`, parâmetros em `OPERATIONAL_LINK_PARAMS`). Só existe um (`OperationalLink = "L2_pedido_do_cliente"`; `findOperationalLink` nunca devolve outro valor além de L2 ou nulo):
- L2 pedido do cliente em execução: linha da agenda (`kind = scheduled`, `status = SENDING`) criada DEPOIS do bloqueio, com mensagem do cliente nas 24 h anteriores à criação, na conversa ativa do contato.
- Não existem L1 nem L3. O vínculo "negócio ganho" foi removido por decisão do dono: "O status de ganho não comprova vínculo ativo. Os 12 meses podem permanecer como limite de referência histórica configurável, mas não como autorização de envio. Comunicação operacional exige vínculo atual verificável e finalidade legítima. Não quero regras específicas de educação embutidas no motor universal." O limite de 12 meses NÃO foi criado: seria um parâmetro sem efeito na decisão (configuração morta, barrada pelo gerador `config-liveness`). Definir "vínculo ativo" configurável por empresa, sem regra de produto no motor, é **decisão futura do dono**.
Os nomes são genéricos; o núcleo não cita curso, matrícula, empresa ou segmento.

### Registro do bloqueio: detector único de pedido de parar (`src/lib/stop-request.ts`)
A decisão de envio NÃO detecta pedido de parar (o L3, que o fazia, saiu). O texto do cliente é lido em dois pontos, e os dois usam o MESMO detector (`isStopRequest`), determinístico, sem modelo de linguagem, sem texto em log, métrica ou banco:
- Registro: `captureOptOutFromTurn` (`src/services/ai-v2/optout-capture.ts`), no encerramento do turno da IA, com `captureFromAi` ligado. É o único registro automático por texto.
- Gancho de mensagem recebida: `noteInboundForOptOut` (`src/lib/contact-optout.ts`), que só REVOGA; usa o detector para NÃO revogar quando a frase de volta também é pedido de parar (`isOptIn`). Os 4 pontos de entrada (`meta-webhook/handler.ts`, `meta-webhook/messaging-handler.ts`, `webchat/inbound.ts`, `workers/baileys/message-handler.ts`) passam conversa e hora da mensagem.

O pedido é a união de:
1. Frases padrão (`DEFAULT_OPT_OUT_TERMS`, lista inalterada e compartilhada com a régua de follow-up e a pesquisa de satisfação).
2. Termos configurados nos agentes da MESMA organização (`autoSend.optOutTerms`, publicado e rascunho) e no agente do turno: UNIÃO com os padrão, nunca substituição (só para o registro do bloqueio por contato; a régua, a inatividade, o encerramento e a pesquisa seguem com `isOptOut` e a lista própria SUBSTITUINDO a padrão). Termo de outra organização nunca entra. Leitura com cache de 60 s por organização; configuração ilegível = sem termos próprios (as frases padrão e as 3 palavras continuam), com métrica sem conteúdo.
3. Palavras soltas "pare", "stop" e "sair" (e termos de agente de uma palavra), SOMENTE com contexto claro de interrupção de comunicações. Termo de agente com 2 ou mais palavras vale como frase.

Regra da palavra solta (exata). O texto normalizado (sem acento, caixa, pontuação e emoji) tem exatamente UMA palavra de {pare, stop, sair} (ou termo de agente de uma palavra), mais no máximo 2 palavras de cortesia mínima {por, favor, pfv, pf, pls, please}. Qualquer outra palavra derruba. E as 3 condições de contexto, sobre M = a mensagem anterior mais recente da MESMA conversa à PRIMEIRA mensagem do cliente (descartadas as privadas, `note`, `ai_draft`, `ai_summary`, `event`, `event_transfer`, `reaction` e as de autor `system`):
1. M é saída e não falhou (`sendStatus` diferente de `failed`). Qualquer mensagem do cliente ou resposta livre de pessoa ou IA entre a proativa e a palavra desfaz o contexto.
2. M tem no máximo `STOP_WORD_CONTEXT_MS` (**72 h, PROPOSTO**, constante única).
3. M é PROATIVA comprovável por um sinal real (nunca por conteúdo): `messageType = template` (campanha, mensagem agendada, follow-up e inatividade por modelo, API de modelo); `AIV2ScheduledSend.sentMessageId` (agenda e régua de follow-up); `ScheduledMessage.sentMessageId`; `ConversationCsat.messageId` (pesquisa); `CampaignRecipient.metaMessageId = Message.externalId` (campanha em texto pela Cloud API).

Exemplos: "pare", "PARE!!", "Pare.", "stop 🛑", "Sair", "sáir", "pare por favor" logo depois de modelo, campanha, follow-up, mensagem agendada ou pesquisa: registra. A mesma palavra depois de resposta livre, com mensagem do cliente no meio, com 72 h e 1 min ou depois de envio que falhou: não registra. "quero sair do curso", "pare um pouco que vou pegar o documento", "stop loss", "sair hoje?" e "pare pare de novo": não registram, nem depois de modelo. "Não quero mais" e as demais frases padrão registram em qualquer contexto.

Custo: texto comum não faz leitura nova de mensagens. Palavra solta candidata: 1 leitura de mensagem (índice `conversationId, createdAt`) e até 4 leituras pontuais indexadas, curto-circuitadas (modelo resolve sem leitura extra). Falha de leitura do contexto = não registra, com métrica (`stop_request.context_read_failed`) e sem texto em log. No turno da IA a hora usada é a da PRIMEIRA mensagem do cliente do turno: a resposta que a IA acabou de enviar não quebra o contexto.

Limites conhecidos (vão ao dono, ver "Decisões a apresentar"): lembrete de inatividade e passo de automação em TEXTO LIVRE não têm sinal comprovável na mensagem (autor `bot` com agente de IA é indistinguível de resposta livre), então ficam fora da regra; "Quem é? / pare" depois de campanha (há mensagem do cliente no meio); rajada juntada no turno ("oi pare"); palavra depois de 72 h; organização com `captureFromAi` desligado (só `would_capture`); turno da IA que não encerra a conversa (a captura só roda no ramo de encerramento). Em todos o cliente pode repetir com frase e o atendente pode registrar à mão. Falso positivo conhecido: "sair" como resposta literal a um modelo que oferece a opção, e "pare" respondendo a um lembrete de agenda que o próprio cliente pediu (hoje bloqueia só o proativo; a resposta continua liberada).

### A proteção é centralizada?
Sim para o envio ao provedor: todo ponto de saída chama `assertOutboundAllowed` antes de falar com o provedor.
- Meta WhatsApp `src/lib/meta-whatsapp/client.ts:460`, Messenger/Instagram `src/lib/meta-messaging/client.ts:74`, Baileys `src/workers/baileys/baileys-session.ts:752`, e-mail da caixa `src/services/email-smtp.ts:334`, e-mail do sistema `src/lib/mail/transport.ts:121`, webchat da IA `src/services/ai/send-agent-webchat.ts:96`.
- Consumidor das filas (`guardQueueJob`, `src/lib/proactive-send-queue.ts`) e filtros de origem (`checkContactProactiveOptOut`, `src/lib/proactive-send-guard.ts`) são camadas antes; não são a proteção. Origens que podem ter modelo operacional adiam para a última etapa (`deferToLastStep`); campanha nunca adia.
- Sem escopo (envio de pessoa ou reativo) também passa pela decisão; sem organização resolvível retém (`no_org`).
Pré-checagem das rotas (`outboundPrecheckResponse` / `precheckOutbound`, mesma decisão, antes de gravar a bolha): `conversations/:id/messages` (também cobre o webchat humano, que grava direto no banco), `conversations/:id/products`, `conversations/:id/attachments` (anexo, antes de reabrir ticket e subir o arquivo), `conversations/:id/template` e `deals/:id/messages` kind modelo (serviço `sendTemplateToConversation`, com a categoria lida na Graph), `deals/:id/product-message`. Falhas: 409 `CONTACT_OPTED_OUT`, 423 `PROACTIVE_SENDS_STOPPED` (inclusive quando a consulta falha); o corpo traz `code`. Sem mudança de frontend.
Limite conhecido: conversa sem contato (visitante anônimo do webchat) não tem preferência registrável e a rota humana não consulta.

### Falha segura
Consulta tri-estado: NENHUM (ausência comprovada), ATIVO, INDISPONIVEL (erro, timeout, tabela ou coluna ausente, nenhum identificador). INDISPONIVEL num envio proativo retém (`ProactiveSendHeldError`, `read_failed` ou `no_org`); texto com contexto de resposta verificado sai mesmo assim (resposta legítima preservada). Falha ao ler um fato de que o envio dependia (contexto, vínculo) também retém. O kill switch (`proactive.sendsStopped`) é lido antes e continua valendo.

### Quem é o contato
Resolvido pelo destino real do envio (telefone com sufixo de 8 dígitos confirmado em memória, BSUID, PSID/IGSID, JID, e-mail, visitante do webchat), sempre dentro da organização. O `contactId` do escopo é só mais um sinal: se uma rota o esquece, o destino ainda barra. Contatos duplicados com o mesmo telefone: basta um bloqueado.

#### Baileys por LID (B2)
`contacts.whatsappJid` não é gravado por nenhum código, então o JID de um LID (`xxx@lid`, sem telefone) não resolvia contato e passava como "sem bloqueio comprovado". Agora o LID (e `@hosted.lid`) identifica o contato pela conversa do PRÓPRIO envio, quando conhecida (`destination.conversationId`, que o job do Baileys leva até `session.sendMessage`; só conta se a conversa for da mesma organização), E por qualquer conversa da MESMA organização com aquele `conversations.waJid`, de qualquer canal (N-A: a resposta pode sair por outro número, e o LID gravado é o do canal de origem); também por `contacts.whatsappJid`, se alguém o gravar. LID que casa com mais de um contato: todos entram, basta um com bloqueio ativo para barrar o proativo. **Isto só IDENTIFICA o contato**: o contexto de resposta continua preso ao canal de saída (conversa ativa do canal de saída com mensagem do cliente nas 24 h), então resposta por outro número a contato bloqueado sem mensagem do cliente nesse canal é barrada, e com ela sai como resposta; contato sem registro volta a sair com 1 leitura, como em main. **LID sem correspondência em nenhuma conversa da organização = INDISPONIVEL** (nunca NENHUM): o envio proativo é retido; LID de outra organização nunca resolve. Varredura dos demais destinos: JID de telefone (`@s.whatsapp.net` com sufixo de dispositivo, `@c.us`, só dígitos) vira telefone; grupo não é contato; JID de domínio desconhecido (`@broadcast`, `@newsletter`) sem correspondência é INDISPONIVEL; e-mail, BSUID, PSID/IGSID e visitante do webchat resolvem por campos que o sistema grava (sem correspondência = ausência comprovada).

## Regra de cada origem
- Barra na origem: campanha (inclui o tipo automação), inatividade e pesquisa de satisfação, API externa, texto/mídia de automação proativa e e-mail de automação ao contato (e-mail "Para" interno não é do contato).
- Adia para a última etapa: passo de modelo da automação, agenda `scheduled`, mensagem agendada por pessoa, `deals/:id/messages` kind modelo.
- Retomada pedida pelo cliente depois do bloqueio (agenda `scheduled`) é verificada por L2 e sai como resposta (dentro da janela) ou operacional (UTILITY); sem revogar.
- "Conversa criada" só é reativa se o cliente a abriu (mensagem recebida no banco); o campo `source` do pedido é forjável e não vale.
- Volta do cliente: só uma frase explícita ("quero voltar a receber") revoga, com origem `client`, e só se o texto não for também pedido de parar (detector único acima). Falar de outro assunto, ou só mandar mensagem comum, não revoga.
- Reversão por pessoa: `DELETE /api/contacts/:id/optout`, permissão `contact:optout_revoke` (gestor e administrador).

### Resposta por API (decisão do dono, 11/12: "aprovada com condições")
Frase do dono: "A API deve ter o mesmo tratamento de atendentes e IA quando responder legitimamente ao cliente que escreveu após o bloqueio, na mesma empresa, contato e conversa, dentro da janela válida. A classificação deve considerar finalidade, origem e contexto, nunca apenas o emissor. Campanhas, automações proativas e reativações não podem se apresentar como resposta para contornar o bloqueio. Na dúvida ou falha de validação, não enviar."
- Só o envio INDIVIDUAL a uma conversa existente pode ser resposta: as rotas `conversations/:id/messages` e `conversations/:id/products` (código do sistema) chamam `declareApiIndividualReply(conversa)` (`src/lib/proactive-send-guard.ts:419`) no escopo `api_external`. A declaração sozinha não libera nada: a decisão confere no banco pela MESMA regra de contexto de pessoa e IA (mesma organização, conversa ativa, mesmo canal, mensagem do cliente nas 24 h depois do último reinício de sessão), presa à conversa declarada, cujo contato tem de ser o bloqueado. Conversa de outro contato com o mesmo telefone, de outro canal, de outra organização, encerrada, inexistente ou canal ausente: não é resposta.
- Continua PROATIVA: qualquer lote por API (a declaração vale para UMA conversa), rota que abre conversa, cria nota ou dispara automação (não declaram), modelo MARKETING ou de categoria desconhecida, e envio fora do contexto. Leitura do contexto, do bloqueio ou dos contatos falhando = retido (423 na rota).
- Isto vale só para o bloqueio por contato. O tratamento de `api_external` no freio geral de envios proativos (`proactive.sendsStopped`, E0.1 F3) NÃO mudou: segue proativo.
- Lacuna a decidir pelo dono: a regra de contexto é a de pessoa e IA, que conta também a mensagem que pediu para parar (a resposta que confirma o pedido). O texto do dono diz "escreveu após o bloqueio"; se ele quiser a API mais estrita que pessoa e IA, é regra própria da API (hoje não existe).

### Cadeia de escopos: a finalidade mais restritiva vale (N4)
O escopo interno NUNCA afrouxa o externo (`withProactiveSendScope`, `effectiveScopeFloor`, `src/lib/proactive-send-guard.ts`). Cada escopo carrega a restrição herdada do externo (`floor`: `massa` > `proativa`) e a própria (campanha = massa; inatividade, automação, mensagem agendada, pesquisa, agenda sem pedido do cliente, API sem declaração = proativa; `agent_template`, `agent_flow`, oferta de ligação perdida, agenda com pedido e API declarada = podem ser resposta). A decisão usa a mais restritiva (`purposeFromScope`). O carimbo da fila leva a restrição herdada, e o consumidor reabre o escopo com ela. O pedido do cliente (agenda `scheduled`) acompanha a cadeia e é conferido (L2) seja qual for a origem interna. Consequência: campanha ou inatividade em volta de `agent_template` com modelo UTILITY deixam de sair como resposta; campanha e API chamando a API por dentro, ou abrindo escopo `api_external`, continuam sem se apresentar como resposta.

### Origens que não enviam ao contato (N3)
Aviso a gestor (`stakeholder_notify`), envio a grupo (`group_send`) e encaminhamento de e-mail (`email_rule_forward`) não carregam o contato do cliente do negócio no escopo nem no carimbo (`NON_CONTACT_ORIGINS`): o contato os motivou, não os recebe. O destino real do payload decide: o gestor recebe mesmo com o cliente bloqueado, e se o destino real for o telefone do cliente bloqueado, continua barrado.

## Onde é consultado
`assertOutboundAllowed` (última etapa, por destino e conteúdo), `outboundPrecheckResponse` (rotas de pessoa), `guardQueueJob` (fila, relê o registro) e `checkContactProactiveOptOut` (filtro da origem). Leitura direto no banco, sem cache; custo de contato sem registro: 1 consulta indexada por organização. A única consulta crua (`outbound-facts.ts`) é filtrada por organização, parte da tabela de registros e junta o contato pela chave primária.

## Configuração (chave de organização `contact.optOut`, JSON; ausente = padrões)
A proteção essencial NÃO tem chave de desligamento (decisão do dono): nem variável de ambiente nem configuração da organização. `enforce` e `CONTACT_OPTOUT_ENFORCE_DISABLED` nasceram neste PR e foram removidos antes de qualquer publicação; um `enforce` antigo gravado é aceito e descartado, sem invalidar o resto. Nada disso existia em `main`.

| Campo | Padrão | Efeito |
|---|---|---|
| `captureFromAi` | `false` | `true`: a IA grava o pedido (detector único: frases padrão, termos dos agentes e palavra solta com contexto) quando o turno encerra a conversa. Desligado, só conta `contact_optout.would_capture`. |
| `reactivation` | `explicit` | Só `explicit` tem efeito (volta por frase explícita). `new_request` é aceito pela validação, mas **não está implementado**: nenhum ponto do código informa "conversa nova" ao gancho, então não muda nada. Não use. |
| `optInTerms` | lista padrão | Frases de volta da organização. |
| `humanTemplate` | `warn` | Reservado para o aviso no envio de modelo por pessoa (tela). |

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

## Reverter (não há chave de emergência)
Sem chave de desligamento, o caminho de reversão é **voltar a publicação** (reverter o PR e republicar API e workers). A tabela `contact_proactive_optouts` deve existir ANTES do código novo (seção anterior); sem ela, todo envio proativo fica retido até a migração rodar.
1. Código: reverter o PR e republicar (a tabela fica sem leitor). O contexto de resposta e o vínculo operacional só existem no código novo.
2. Banco: `DROP TABLE IF EXISTS "contact_proactive_optouts";` só depois do passo 1 (apaga registros legais; exporte antes).

## Decisões a apresentar ao dono (comportamento atual mantido)
- AUTHENTICATION é tratada como comercial (não há processo de autenticação do sistema).
- E-mail nunca é operacional.
- Resposta em conversa encerrada é barrada.
- Exclusão de contato apaga o registro de bloqueio em cascata.
- Webchat anônimo (visitante sem contato) não tem preferência registrável.
- Decidido pelo dono (12/12): não há liberação automática de modelo de utilidade por sete dias depois de qualquer mensagem do cliente. O L3 (e o leitor, o prazo, o detector e a união de termos que só ele usava) foi removido.
- Palavras soltas (decisão 1 do dono, implementada): a lista padrão continua só com frases; "pare", "stop" e "sair" valem SOMENTE com o contexto da seção "Registro do bloqueio". Pontos abertos, com a recomendação atual entre parênteses:
  1. O GANCHO deve REGISTRAR? Hoje ele só revoga (`noteInboundForOptOut`) e o único registro automático por texto é o turno da IA, com `captureFromAi` ligado e no ramo de encerramento. Se o dono quiser o registro no gancho, há duas formas: gravar com origem `client` (o tipo é só código; a coluna `source` é texto, sem mudança de schema), sob a mesma chave `captureFromAi` ou sob uma chave nova. (Apresentar; não implementado.)
  2. Prazo da palavra solta depois da proativa: PROPOSTO 72 h, constante única `STOP_WORD_CONTEXT_MS`. Alternativas: 24 h (janela da sessão) ou 7 dias.
  3. Mensagem do cliente entre a proativa e a palavra ("Quem é? / pare"): o desenho é estrito e não registra. Afrouxar para "só mensagens do cliente no meio, nenhuma resposta nossa" reduz falso negativo.
  4. Inatividade e automação em TEXTO LIVRE não têm sinal comprovável na mensagem: ficam fora. Incluir exige uma marca de origem na mensagem (mudança de schema, fora deste escopo) ou aceitar a heurística de `idle_follow_up.lastAt` (mais ou menos 5 s).
  5. Cortesia mínima aceita junto da palavra: {por, favor, pfv, pf, pls, please}, até 2 palavras. Confirmar ou reduzir para zero.
  6. Termos de agente do RASCUNHO (`draftConfig`) entram na união, como o leitor do antigo L3. Confirmar ou restringir à configuração publicada.
  7. Detecção também fora do ramo de encerramento do turno da IA: hoje não acontece; incluir amplia o escopo e muda quando o bloqueio nasce.
- "Vínculo ativo" configurável por empresa (sem regra de produto no motor), que substituiria o negócio ganho e o antigo L3: decisão futura do dono, NÃO implementada.
- Resposta por API: se deve ser mais estrita que pessoa e IA (exigir mensagem posterior ao bloqueio, sem contar a que pediu para parar).
- Pré-checagem da rota que abre conversa (`conversations/create`) e da API que abre conversa: a última etapa barra; a tela ainda não recebe o 409 antes.
