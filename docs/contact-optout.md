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
Uma única decisão, no ponto que executa o envio, independente do que a origem disse ou de política a montante (`src/lib/outbound-decision.ts`: `classifyOutbound` linha 76, `purposeFromScope` 100, `decideOutbound` 160, `assertOutboundAllowed` 312, `precheckOutbound` 351). O ator (pessoa, IA, automação, API) nunca é entrada. Entradas: finalidade (vem do escopo, aberto só por código do sistema), conteúdo (texto livre, modelo com categoria lida na Graph, ou não-comunicação) e fatos lidos no banco.

### Classificação
| Classe | Quando | Com contato bloqueado | Exemplos |
|---|---|---|---|
| RESPOSTA | texto livre, finalidade de resposta, E o cliente escreveu nas últimas 24 h numa conversa ativa do mesmo canal (depois do último reinício de sessão), para o mesmo contato | passa (o bloqueio não é removido) | atendente ou IA respondendo "oi" que o cliente acabou de mandar; resposta por e-mail na mesma caixa dentro da janela; webchat |
| OPERACIONAL | modelo UTILITY com vínculo ATUAL verificável (abaixo), fora de envio em massa; ou modelo UTILITY dentro de contexto de resposta | passa | aviso sobre o atendimento que o cliente reabriu depois do bloqueio; retomada pedida pelo cliente (agenda `scheduled`) |
| PROATIVA | todo o resto: texto sem contexto, MARKETING, categoria desconhecida, AUTHENTICATION (sem processo de autenticação no sistema), qualquer coisa em campanha/envio em massa, API que não é resposta individual declarada (lote, abrir conversa, nota, automação), régua, inatividade, pesquisa, UTILITY sem vínculo atual | barrada (409 `CONTACT_OPTED_OUT` na rota; `OutboundGuardBlockedError("contact_opted_out")` no envio) | campanha de modelo; atendente abrindo conversa com modelo comercial; texto da API fora da janela |
| NAO_COMUNICACAO | reação, confirmação de leitura, "digitando", revogação de mensagem; grupo; e-mail transacional do sistema (decisão explícita `nonContact`) | passa, sem consulta | reação a mensagem do cliente |

Texto livre nunca é operacional. Contexto de resposta não torna comercial um modelo MARKETING. A finalidade da cadeia de escopos é a mais restritiva (abaixo); o emissor (pessoa, IA, automação ou API) nunca é entrada.

### Critério de "operacional" (decisão do dono)
A categoria Meta é só sinal inicial, nunca critério único, e é lida da Graph no servidor no momento do envio (nunca de `WhatsAppTemplateConfig.category` nem do corpo da rota; 1 tentativa, 4 s, cache de 5 min só para sucesso; falha = desconhecida).
- MARKETING ou desconhecida: respeita o bloqueio.
- UTILITY: operacional só com vínculo ATUAL e verificável a uma necessidade real do cliente (pedido em execução ou atendimento que ele mesmo reabriu depois do bloqueio). **Negócio ganho NÃO é vínculo**: o status de ganho não comprova serviço ativo (decisão do dono, 11/12), seja de ontem, de 6 meses ou de 2 anos.
- AUTHENTICATION: só ligada a processo legítimo de autenticação. Hoje não existe esse processo no sistema, então é tratada como comercial.
- Campanhas e envios em massa: respeitam o bloqueio qualquer que seja a categoria (inclui automação disparada por campanha).
- Sem prova do propósito operacional, aplica-se o bloqueio. Nada é inventado nem presumido.

Sinais verificados (`src/lib/outbound-facts.ts`, parâmetros em `OPERATIONAL_LINK_PARAMS`, linha 73):
- L2 pedido do cliente em execução: linha da agenda (`kind = scheduled`, `status = SENDING`) criada DEPOIS do bloqueio, com mensagem do cliente nas 24 h anteriores à criação, na conversa ativa do contato.
- L3 atendimento aberto pelo cliente: conversa ativa do canal de saída com mensagem do cliente ESTRITAMENTE POSTERIOR ao bloqueio, nos últimos 7 dias (**prazo PROPOSTO**, um único parâmetro: `openServiceMaxAgeMs`), **cuja manifestação mais recente não seja pedido de parar** (N-B, N-B2). A mensagem que pediu para parar e as anteriores não contam (o registro guarda a conversa de origem, não a mensagem; por isso a exclusão é por horário estritamente maior). Um segundo pedido de parar depois do bloqueio não atualiza a linha ativa (`recordContactOptOut` mantém a data original, que é o registro legal). O leitor (`findOperationalLink`, `src/lib/outbound-facts.ts`) lê as `openServiceMaxCandidates` (20) mensagens do cliente mais recentes do prazo, posteriores ao bloqueio, e decide em memória (`latestClientMessageOpensService`): **vale a manifestação MAIS RECENTE com texto legível**; o vínculo só existe se ela NÃO é pedido de parar. Mensagem comum seguida de novo pedido de parar = sem vínculo; pedido de parar seguido de mensagem comum = vínculo; comum, parar, comum = vínculo. Mensagens sem texto legível (vazio, só marcador de mídia como `[áudio]`, valor que não é texto) são ignoradas para achar a mais recente legível; sem nenhuma legível, não há vínculo. Pedido de parar = termos PADRÃO (`isStopRequestText`) **OU** termos de parar PRÓPRIOS (`autoSend.optOutTerms`) de QUALQUER agente de IA da MESMA organização (união, lida em memória das configurações publicada e rascunho de cada agente; a captura pela IA grava o bloqueio com a lista do agente, que SUBSTITUI a padrão, por isso a união é feita no leitor do L3). Agente de outra organização não conta. Se a configuração dos agentes não puder ser lida (erro de leitura ou forma inesperada) = sem vínculo (não presumir; barra). A configuração é lida uma vez, só depois de achar uma mensagem legível e só no caminho de contato COM bloqueio ativo avaliando vínculo: contato sem registro nunca causa essa leitura. O conteúdo lido (mensagens e termos) não vai para log nem métrica, e não há mudança de schema. Limite conhecido: termo removido da configuração depois do bloqueio deixa de valer como pedido de parar. Sem a hora do bloqueio, não vale.
- Não existe L1. O vínculo "negócio ganho" foi removido por decisão do dono: "O status de ganho não comprova vínculo ativo. Os 12 meses podem permanecer como limite de referência histórica configurável, mas não como autorização de envio. Comunicação operacional exige vínculo atual verificável e finalidade legítima. Não quero regras específicas de educação embutidas no motor universal." O limite de 12 meses NÃO foi criado: seria um parâmetro sem efeito na decisão (configuração morta, barrada pelo gerador `config-liveness`). Definir "vínculo ativo" configurável por empresa, sem regra de produto no motor, é **decisão futura do dono**.
Os nomes são genéricos; o núcleo não cita curso, matrícula, empresa ou segmento.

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
- Volta do cliente: só uma frase explícita ("quero voltar a receber") revoga, com origem `client`. Falar de outro assunto não revoga.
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
| `captureFromAi` | `false` | `true`: a IA grava o pedido quando o turno encerra. Desligado, só conta `contact_optout.would_capture`. |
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
- Prazo do L3 (7 dias): PROPOSTO, um único parâmetro (`openServiceMaxAgeMs`). Uma mensagem comum do cliente depois do bloqueio (por exemplo "ok") abre o L3 por esse prazo: comportamento atual mantido, vai ao dono como decisão. Com o N-B2, a mensagem comum só abre o L3 se for a manifestação mais recente do cliente: um novo pedido de parar depois dela fecha o vínculo.
- Termos PADRÃO de parar: não incluem palavras soltas como "pare", "stop" e "sair". Quem escreve só isso, sem agente de IA da organização que as configure em `autoSend.optOutTerms`, é lido como mensagem comum (e, se for a mais recente, abre o L3 pelo prazo proposto). A lista padrão e o momento em que o bloqueio é gravado NÃO foram alterados: decisão a apresentar ao dono.
- "Vínculo ativo" configurável por empresa (sem regra de produto no motor), que substituiria o negócio ganho: decisão futura do dono.
- Resposta por API: se deve ser mais estrita que pessoa e IA (exigir mensagem posterior ao bloqueio, sem contar a que pediu para parar).
- Pré-checagem da rota que abre conversa (`conversations/create`) e da API que abre conversa: a última etapa barra; a tela ainda não recebe o 409 antes.
