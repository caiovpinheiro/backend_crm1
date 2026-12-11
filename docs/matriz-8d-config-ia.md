# Matriz 8D de configuração e contrato do LLM (gerada)

Gerada por `npx tsx scripts/config-liveness.ts --write` a partir do teste de configuração morta (E2.5). **Não editar à mão**: o CI compara este arquivo com o código.

Verificação **estática** (texto do código). Prova ausência de leitor e o papel do arquivo que lê. Não prova que o efeito está correto.

## Resumo

| Escopo | Valores | Vivos | Mortos | Parciais | Só log |
|---|---|---|---|---|---|
| Configuração (`normalizeV2Config`) | 478 | 428 | 46 | 4 | 0 |
| Contrato de saída do LLM | 17 | 14 | 2 | 0 | 1 |

## Dimensões não verificáveis por código (NV)

- **Dimensão 3** NV: exige contagem agregada no banco de produção (janela e denominador); esta régua só lê código.
- **Dimensão 4** NV: exige distribuição de valores e concordância com rótulo independente; não é verificável por código.
- **Dimensão 6** NV: exige comparação controlada com métrica da operação; fora do alcance estático.
- **Dimensão 7** NV: exige ciclo fechado resultado, avaliação, mudança governada; não é verificável por código.
- **Dimensão 8** NV: versionamento e rollback da configuração são tratados em E0.2 e E1.1, não por campo.

## Exceções (campos sem leitor ou com efeito parcial)

| Escopo | Campo | Tipo | Motivo | Ação recomendada | Justificativa | Entrega futura |
|---|---|---|---|---|---|---|
| config | `businessHours.outsideAction` | morto | A tela oferece message, handoff ou silence e o motor ignora a escolha. | **ligar** | O comportamento fora do expediente não é o configurado; é o campo mais grave da lista (P1). Ligar cumpre a promessa da tela. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `themes[].answerBy` | morto | Roteamento do assunto para outro agente nunca acontece; o validador avisa como se funcionasse. | **ligar** | Validador e tela prometem roteamento. Ligar, ou remover junto com o aviso do validador se o dono não quiser roteamento por assunto. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `scope.onInsist` | morto | Escolha handoff ou close ao insistir em assunto proibido é ignorada. | **ligar** | A escolha existe na tela; o motor transfere sempre do mesmo jeito. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `scope.forbidden[].destination` | morto | Destino por assunto proibido nunca é lido; o prompt só manda transferir. | **ligar** | O destino por assunto é o ponto do campo; sem ele a transferência vai ao destino padrão. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `fallback.unknown.message` | morto | Mensagem do fallback de intenção desconhecida nunca é enviada. | **ligar** | Campo da tela sem efeito (fallback.noSource, error e confusion são lidos; unknown, não). | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `fallback.unknown.action` | morto | Ação (handoff ou silêncio) do fallback desconhecido nunca é lida. | **ligar** | Mesmo caso: precisa decidir o comportamento antes de ligar. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `fallback.unknown.retries` | morto | Número de tentativas do fallback desconhecido nunca é lido. | **remover** | Sem mecanismo de tentativa no motor; só faria sentido se unknown for ligado. Remover da tela e aceitar o valor antigo sem efeito. | Entrega de configuração (trilha A), junto com o validador |
| config | `fallback.humanRequest.message` | morto | Mensagem do pedido de atendente via fallback nunca é lida. | **ligar** | Ou ligar, ou remover por duplicar handoff.message e systemMessages.humanRequestAsk. Decisão de produto. | Entrega de configuração (trilha A), junto com o validador |
| config | `limits.silenceMinutes` | morto | Minutos de silêncio nunca são lidos. | **remover** | Sem mecanismo correspondente; nonsenseAction cobre o caso. Remover da tela e do schema (aceitar valor antigo). | Entrega de configuração (trilha A), junto com o validador |
| config | `limits.loopDetectionWindowMinutes` | morto | A janela de 60 min de detecção de loop não existe; o loop é contado sem janela. | **ligar** | Sem janela, conversas longas acumulam contagem e disparam falso loop. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `limits.maxAiTransfers` | morto | Legado: o próprio comentário do schema diz que não tem efeito desde a detecção de ciclo. | **remover** | Substituído por resolveHandoffDestination. Manter só a aceitação do valor antigo. | Entrega de configuração (trilha A), junto com o validador |
| config | `closure.shortReplyMessage` | morto | Legado: closure.ts diz que não vale mais. | **remover** | Substituído por closure.postCloseMessages. Remover da tela. | Entrega de configuração (trilha A), junto com o validador |
| config | `media.maxDurationSeconds` | morto | Limite de duração de mídia não é aplicado. | **ligar** | Limite configurável sem efeito deixa o custo de transcrição sem teto. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `media.maxSizeBytes` | morto | Limite de tamanho de mídia não é aplicado. | **ligar** | Mesmo caso de maxDurationSeconds. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `sentiment.notifyUserId` | morto | Ninguém é notificado: notify_and_continue só gera trace. | **ligar** | Junto com sentiment.action; sem destinatário o aviso não existe. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `survey.type` | morto | A escala nps, csat ou binary não é interpretada; parseSurveyScore não tem chamador. | **ligar** | Sem o tipo a nota gravada não tem significado. Ligar junto da leitura das respostas. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `survey.when` | morto | Momento da pesquisa nunca é lido. | **remover** | Não há agendamento de pesquisa; remover até existir. Decisão do dono. | Entrega de configuração (trilha A), junto com o validador |
| config | `survey.askReason` | morto | Pedir o motivo da nota nunca é lido. | **remover** | Sem fluxo de segunda pergunta. Remover até existir. | Entrega de configuração (trilha A), junto com o validador |
| config | `survey.maxFrequencyDays` | morto | A pesquisa pode repetir sem teto de frequência. | **ligar** | Teto de frequência protege o cliente de pesquisa repetida (proteção, P2). | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `productPolicy.maxItems` | morto | Quantidade máxima de produtos no cartão não é aplicada. (nível agente). | **ligar** | Opção de catálogo decorativa; ligar no cartão do produto. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `productPolicy.showPrice` | morto | Exibir preço não é lido; o cartão sai igual. (nível agente). | **ligar** | Opção de catálogo decorativa; ligar no cartão do produto. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `productPolicy.showConditions` | morto | Exibir condições não é lido. (nível agente). | **ligar** | Opção de catálogo decorativa; ligar no cartão do produto. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `productPolicy.showImage` | morto | Exibir imagem não é lido. (nível agente). | **ligar** | Opção de catálogo decorativa; ligar no cartão do produto. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `productPolicy.showLink` | morto | Exibir link não é lido. (nível agente). | **ligar** | Opção de catálogo decorativa; ligar no cartão do produto. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `productPolicy.citableFields` | morto | Campos citáveis do produto não são lidos (nível agente). | **remover** | A citação é controlada por contextFields.permissions e grounding; este campo duplica. Remover. | Entrega de configuração (trilha A), junto com o validador |
| config | `themes[].productPolicy.maxItems` | morto | Quantidade máxima de produtos no cartão não é aplicada. (nível assunto). | **ligar** | Opção de catálogo decorativa; ligar no cartão do produto. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `themes[].productPolicy.showPrice` | morto | Exibir preço não é lido; o cartão sai igual. (nível assunto). | **ligar** | Opção de catálogo decorativa; ligar no cartão do produto. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `themes[].productPolicy.showConditions` | morto | Exibir condições não é lido. (nível assunto). | **ligar** | Opção de catálogo decorativa; ligar no cartão do produto. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `themes[].productPolicy.showImage` | morto | Exibir imagem não é lido. (nível assunto). | **ligar** | Opção de catálogo decorativa; ligar no cartão do produto. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `themes[].productPolicy.showLink` | morto | Exibir link não é lido. (nível assunto). | **ligar** | Opção de catálogo decorativa; ligar no cartão do produto. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `themes[].productPolicy.citableFields` | morto | Campos citáveis do produto não são lidos (nível assunto). | **remover** | A citação é controlada por contextFields.permissions e grounding; este campo duplica. Remover. | Entrega de configuração (trilha A), junto com o validador |
| config | `onboarding.onEmptyDeal` | morto | Ação com negócio vazio nunca é lida. | **ligar** | Fluxo onboarding incompleto; ligar ou remover junto das demais opções do bloco. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `onboarding.trackProgress` | morto | Acompanhar progresso nunca é lido; o estado do passo é sempre gravado. | **manter** | Comportamento atual é sempre ligado; manter aceitando o campo com valor verdadeiro único não muda nada. Decidir junto do fluxo onboarding. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `onboarding.finalActions` | morto | Ações finais do onboarding não são executadas. | **ligar** | Prometidas pela tela; sem elas o fim do fluxo não faz nada. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `onboarding.deliveryAgentId` | morto | Agente de entrega do onboarding nunca é lido. | **remover** | Sem handoff para agente de entrega; remover ou ligar no handoff final. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `onboarding.steps[].reminderHours` | morto | Lembrete por passo nunca é enviado. | **ligar** | Lembrete de onboarding depende do agendador; entregar com E2.1 ou depois. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `onboarding.steps[].openingMessage` | morto | Mensagem de abertura do passo não é lida. | **ligar** | O passo promete restringir ferramentas e conhecimento e não restringe. Ligar no prompt e nas permissões do passo. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `onboarding.steps[].collectFields` | morto | Campos a coletar no passo não são lidos. | **ligar** | O passo promete restringir ferramentas e conhecimento e não restringe. Ligar no prompt e nas permissões do passo. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `onboarding.steps[].allowedTools` | morto | Ferramentas permitidas no passo não são lidas. | **ligar** | O passo promete restringir ferramentas e conhecimento e não restringe. Ligar no prompt e nas permissões do passo. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `onboarding.steps[].knowledgeDocIds` | morto | Documentos do passo não são lidos. | **ligar** | O passo promete restringir ferramentas e conhecimento e não restringe. Ligar no prompt e nas permissões do passo. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `onboarding.steps[].messageModelIds` | morto | Modelos de mensagem do passo não são lidos. | **ligar** | O passo promete restringir ferramentas e conhecimento e não restringe. Ligar no prompt e nas permissões do passo. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `tabulation.required` | morto | Tabulação obrigatória nunca é exigida. | **ligar** | Se obrigatória, o encerramento sem tabulação deveria ser bloqueado ou registrado. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `tabulation.mode` | morto | Modo suggest ou require nunca é lido. | **ligar** | Mesma família de tabulation.required. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `rules[].actions[].variable.key` | morto | A ação set_variable de regra grava action.key/value, não variable.key: o valor configurado se perde. | **ligar** | Contrato inconsistente entre tela e executor; corrigir o executor ou o schema (a correção toca actions.ts, fora desta entrega). | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `rules[].actions[].variable.value` | morto | Idem variable.key. | **ligar** | Mesma inconsistência de variable.key: o valor da variável não chega ao executor. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `costCap.action` | morto | Enum de um único valor (handoff); cost-guard lê só os tetos. | **manter** | Valor único igual ao comportamento atual: ler não muda nada. Manter e documentar; só ligar se surgir segunda ação. | Nenhuma (documentar na tela) |
| config | `responseBehavior` | parcial | Vira temperatura, mas provider.ts zera a temperatura em modelos de raciocínio: o campo não tem efeito nesses modelos e nada avisa. | **manter** | manter: o campo vale nos modelos que aceitam temperatura. Falta aviso no validador. | Aviso no validador (trilha A) |
| config | `sentiment.action` | parcial | Só handoff age; notify_and_continue e log_only geram só trace. | **ligar** | O nome promete notificação e o código só registra trace. | Entrega de motor (trilha D), com corpus E1.0 sem diferença inesperada |
| config | `conversationProfile` | parcial | Só troca trechos de texto do prompt; nenhum perfil muda rota, ferramenta ou regra. | **manter** | manter: é decisão de desenho (perfil como texto). Declarar na tela que é prompt, não regra. | Documentar na tela |
| config | `personMemory[]` | parcial | Memória conversacional: devolve ao prompt o que o modelo coletou; sem agregação nem aprendizado. | **manter** | manter: é o desenho atual. Aprendizado entre contatos é E5, com decisão de retenção do dono. | E5 (fora da primeira onda) |
| config | `emojis` | parcial | Só texto de prompt. | **manter** | manter: preferência de estilo, sem decisão a tomar. | Nenhuma necessária |
| llm | `sentiment` | morto | Campo do LLM nunca consumido; o prompt não o pede e o valor fica sempre neutral. | **remover** | Capacidade declarada que não diferencia nada. Remover do contrato (ou passar a pedir no prompt e consumir, decisão do dono). Mantida a leitura antiga do log. | Entrega de motor sobre llm.ts (trilha D) |
| llm | `tabulationId` | morto | Campo do LLM nunca consumido; a tabulação sai de tabulation.ts (outra chamada ao modelo) e o prompt não pede o campo. | **remover** | Duplicidade com a tabulação por IA. Remover do contrato. | Entrega de motor sobre llm.ts (trilha D) |
| llm | `reason` | so_log | Só registro: trace e diagnóstico; não muda decisão. | **manter** | manter: serve ao diagnóstico do gestor. Não deve ser promovido a sinal de decisão sem validação. | Nenhuma necessária |

## Matriz por campo

Colunas: 1 existência, 2 implementação, 5 influência. Dimensões 3, 4, 6, 7 e 8: NV (motivos acima). Agregados (objetos e listas) não entram na contagem.

| Escopo | Campo | Situação | 1 | 2 | 5 | Leitores (papéis) |
|---|---|---|---|---|---|---|
| config | `name` | vivo | Sim | Sim | Sim | route.ts, route.ts +30 (decisao) |
| config | `flow` | vivo | Sim | Sim | Sim | engine.ts (decisao) |
| config | `channelIds` | vivo | Sim | Sim | Sim | automation-workflow.ts, store.ts (decisao) |
| config | `model` | vivo | Sim | Sim | Sim | route.ts, route.ts +16 (decisao/log/prompt) |
| config | `responseBehavior` | parcial | Sim | Parcial | Parcial | agents.ts, llm.ts (decisao/prompt) |
| config | `tone` | vivo | Sim | Sim | Sim | agenda-worker.ts, agents.ts +5 (decisao/log/prompt) |
| config | `globalRules` | vivo | Sim | Sim | Sim | agents.ts, diagnose.ts +6 (decisao/log/prompt) |
| config | `variables[].key` | vivo | Sim | Sim | Sim | route.ts, message-render.ts +7 (decisao/log/prompt) |
| config | `variables[].value` | vivo | Sim | Sim | Sim | route.ts, message-render.ts +9 (decisao/log/prompt) |
| config | `contextFields.contact[].key` | vivo | Sim | Sim | Sim | field-mask.ts, message-render.ts +7 (decisao/log/prompt) |
| config | `contextFields.contact[].label` | vivo | Sim | Sim | Sim | field-mask.ts, message-render.ts +8 (decisao/log/prompt) |
| config | `contextFields.contact[].permissions` | vivo | Sim | Sim | Sim | action-policy.ts, actions.ts +5 (decisao/log/prompt) |
| config | `contextFields.contact[].mask` | vivo | Sim | Sim | Sim | field-mask.ts, context.ts +1 (decisao/prompt) |
| config | `contextFields.deal[].key` | vivo | Sim | Sim | Sim | field-mask.ts, message-render.ts +7 (decisao/log/prompt) |
| config | `contextFields.deal[].label` | vivo | Sim | Sim | Sim | route.ts, field-mask.ts +9 (decisao/log/prompt) |
| config | `contextFields.deal[].permissions` | vivo | Sim | Sim | Sim | action-policy.ts, actions.ts +5 (decisao/log/prompt) |
| config | `contextFields.deal[].mask` | vivo | Sim | Sim | Sim | field-mask.ts, context.ts +1 (decisao/prompt) |
| config | `dealSelection` | vivo | Sim | Sim | Sim | context.ts, diagnose.ts +3 (decisao/log/prompt) |
| config | `includeLostDeals` | vivo | Sim | Sim | Sim | context.ts, diagnose.ts (decisao/log) |
| config | `entry.openingEnabled` | vivo | Sim | Sim | Sim | engine.ts, test-turn.ts (decisao) |
| config | `entry.openingMessage` | vivo | Sim | Sim | Sim | engine.ts, test-turn.ts (decisao) |
| config | `entry.confirmationMessage` | vivo | Sim | Sim | Sim | engine.ts, test-turn.ts (decisao) |
| config | `entry.identificationMessage` | vivo | Sim | Sim | Sim | engine.ts, test-turn.ts (decisao) |
| config | `entry.onDealNotFound` | vivo | Sim | Sim | Sim | diagnose.ts, engine.ts +1 (decisao/log) |
| config | `entry.confirmContact` | vivo | Sim | Sim | Sim | diagnose.ts, engine.ts +1 (decisao/log) |
| config | `entry.confirmationFields` | vivo | Sim | Sim | Sim | engine.ts, test-turn.ts (decisao) |
| config | `entry.confirmationMode` | vivo | Sim | Sim | Sim | diagnose.ts, engine.ts +1 (decisao/log) |
| config | `entry.automationVariablesMapping` | vivo | Sim | Sim | Sim | automation-bridge.ts (decisao) |
| config | `entry.maxAttempts` | vivo | Sim | Sim | Sim | diagnose.ts, engine.ts (decisao/log) |
| config | `entry.onAiTransfer` | vivo | Sim | Sim | Sim | engine.ts (decisao) |
| config | `entry.onQueueReturn` | vivo | Sim | Sim | Sim | engine.ts (decisao) |
| config | `entry.firstAttendanceOwnership` | vivo | Sim | Sim | Sim | first-attendance.ts (decisao) |
| config | `themes[].id` | vivo | Sim | Sim | Sim | route.ts, message-model-mode.ts +21 (decisao/log/prompt) |
| config | `themes[].name` | vivo | Sim | Sim | Sim | route.ts, action-policy.ts +14 (decisao/log/prompt) |
| config | `themes[].when` | vivo | Sim | Sim | Sim | diagnose.ts, feedback.ts +4 (decisao/log) |
| config | `themes[].examples` | vivo | Sim | Sim | Sim | diagnose.ts, listen-extract.ts +3 (decisao/log) |
| config | `themes[].instructions` | vivo | Sim | Sim | Sim | diagnose.ts, feedback.ts +4 (decisao/log/prompt) |
| config | `themes[].allowedTools` | vivo | Sim | Sim | Sim | action-policy.ts, diagnose.ts +1 (decisao/log) |
| config | `themes[].allowedKnowledgeDocIds` | vivo | Sim | Sim | Sim | diagnose.ts, llm.ts +1 (decisao/log/prompt) |
| config | `themes[].allowedMessageModelIds` | vivo | Sim | Sim | Sim | action-policy.ts, reply-quality.ts (decisao/log) |
| config | `themes[].knowledgeDocIds` | vivo | Sim | Sim | Sim | diagnose.ts, llm.ts +1 (decisao/log/prompt) |
| config | `themes[].messageModelIds` | vivo | Sim | Sim | Sim | action-policy.ts (decisao) |
| config | `themes[].productPolicy.enabled` | vivo | Sim | Sim | Sim | action-policy.ts, llm.ts (decisao/prompt) |
| config | `themes[].productPolicy.maxItems` | morto | Sim | Não | Não | nenhum |
| config | `themes[].productPolicy.showPrice` | morto | Sim | Não | Não | nenhum |
| config | `themes[].productPolicy.showConditions` | morto | Sim | Não | Não | nenhum |
| config | `themes[].productPolicy.showImage` | morto | Sim | Não | Não | nenhum |
| config | `themes[].productPolicy.showLink` | morto | Sim | Não | Não | nenhum |
| config | `themes[].productPolicy.citableFields` | morto | Sim | Não | Não | nenhum |
| config | `themes[].productPolicy.allowedProductIds` | vivo | Sim | Sim | Sim | action-policy.ts, actions.ts +1 (decisao/prompt) |
| config | `themes[].productPolicy.filter` | vivo | Sim | Sim | Sim | action-policy.ts, actions-report.ts +21 (decisao/log/prompt) |
| config | `themes[].productPolicy.actions` | vivo | Sim | Sim | Sim | diagnose.ts, engine.ts +4 (decisao/log/prompt) |
| config | `themes[].productPolicy.sendCard` | vivo | Sim | Sim | Sim | action-policy.ts (decisao) |
| config | `themes[].productPolicy.priceChannel` | vivo | Sim | Parcial | Sim | actions.ts, llm.ts +1 (decisao/prompt) |
| config | `themes[].handoffDestination` | vivo | Sim | Sim | Sim | engine.ts, handoff-options.ts +3 (decisao/log) |
| config | `themes[].directHandoff` | vivo | Sim | Sim | Sim | engine.ts, test-turn.ts +1 (decisao) |
| config | `themes[].objectiveId` | vivo | Sim | Sim | Sim | inactivity.ts, voice-delivery-reconcile.ts (decisao) |
| config | `themes[].idle.followUps[].after` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `themes[].idle.followUps[].mode` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `themes[].idle.followUps[].message` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `themes[].idle.followUps[].procedureMessage` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `themes[].idle.followUps[].questionMessage` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `themes[].idle.closeAfter` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `themes[].idle.onTimeout` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `themes[].idle.timeoutMessage` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `themes[].tabulationId` | vivo | Sim | Sim | Sim | actions-report.ts, tabulation.ts (decisao/log) |
| config | `themes[].maxTurns` | vivo | Sim | Parcial | Não | actions-report.ts, feedback.ts (log) |
| config | `themes[].answerBy` | morto | Sim | Não | Não | nenhum |
| config | `themes[].replyEnding.inherit` | vivo | Sim | Sim | Sim | reply-ending.ts (decisao) |
| config | `themes[].replyEnding.procedure.enabled` | vivo | Sim | Sim | Sim | reply-ending.ts (decisao) |
| config | `themes[].replyEnding.procedure.phrases` | vivo | Sim | Sim | Sim | replay.ts, reply-ending.ts +1 (decisao/log) |
| config | `themes[].replyEnding.procedure.buttons` | vivo | Sim | Sim | Sim | reply-ending.ts (decisao) |
| config | `themes[].replyEnding.info.enabled` | vivo | Sim | Sim | Sim | pending-shared.ts (decisao) |
| config | `themes[].replyEnding.info.phrases` | vivo | Sim | Sim | Sim | replay.ts, reply-ending.ts +1 (decisao/log) |
| config | `themes[].replyEnding.info.buttons` | vivo | Sim | Sim | Sim | route.ts, automation-auditor.ts +6 (decisao) |
| config | `themes[].messageModelMode` | vivo | Sim | Sim | Sim | message-model-mode.ts (decisao) |
| config | `rules[].id` | vivo | Sim | Sim | Sim | route.ts, route.ts +39 (decisao/log/prompt) |
| config | `rules[].name` | vivo | Sim | Sim | Sim | route.ts, route.ts +26 (decisao/log/prompt) |
| config | `rules[].order` | vivo | Sim | Sim | Sim | diagnose.ts, rules.ts (decisao/log) |
| config | `rules[].enabled` | vivo | Sim | Sim | Sim | route.ts, route.ts +14 (decisao/prompt) |
| config | `rules[].conditions[].type` | vivo | Sim | Sim | Sim | automation-workflow.ts, dispatch.ts +5 (decisao) |
| config | `rules[].conditions[].values` | vivo | Sim | Sim | Sim | engine.ts, rules.ts +1 (decisao) |
| config | `rules[].conditions[].field` | vivo | Sim | Sim | Sim | automation-workflow.ts, rules.ts +1 (decisao) |
| config | `rules[].conditions[].expected` | vivo | Sim | Parcial | Sim | rules.ts (decisao) |
| config | `rules[].conditions[].negate` | vivo | Sim | Sim | Sim | rules.ts (decisao) |
| config | `rules[].actions[].type` | vivo | Sim | Sim | Sim | scan.ts, actions.ts +19 (decisao/log/prompt) |
| config | `rules[].actions[].message` | vivo | Sim | Sim | Sim | actions.ts, diagnose.ts +8 (decisao/log/prompt) |
| config | `rules[].actions[].themeId` | vivo | Sim | Sim | Sim | actions.ts, engine.ts +3 (decisao/prompt) |
| config | `rules[].actions[].destination` | vivo | Sim | Sim | Sim | actions.ts, engine.ts +3 (decisao) |
| config | `rules[].actions[].tag` | vivo | Sim | Sim | Sim | actions.ts (decisao) |
| config | `rules[].actions[].variable.key` | morto | Sim | Não | Não | nenhum |
| config | `rules[].actions[].variable.value` | morto | Sim | Não | Não | nenhum |
| config | `rules[].actions[].modelId` | vivo | Sim | Sim | Sim | actions.ts, engine.ts +3 (decisao/prompt) |
| config | `rules[].actions[].releaseTo` | vivo | Sim | Sim | Sim | no-reply-release.ts (decisao) |
| config | `handoff.defaultDestination` | vivo | Sim | Sim | Sim | actions.ts, agenda-worker.ts +7 (decisao/log) |
| config | `handoff.message` | vivo | Sim | Sim | Sim | closure.ts, diagnose.ts +5 (decisao/log) |
| config | `handoff.humanRequestKeywords` | vivo | Sim | Sim | Sim | config.ts#funcoes-auxiliares (decisao) |
| config | `handoff.humanRequestWithSubject` | vivo | Sim | Sim | Sim | engine.ts, test-turn.ts (decisao) |
| config | `handoff.whileQueued` | vivo | Sim | Sim | Sim | engine.ts (decisao) |
| config | `handoff.queuedMessage` | vivo | Sim | Sim | Sim | engine.ts, replay.ts +1 (decisao/log) |
| config | `handoff.moveToStageId` | vivo | Sim | Sim | Sim | actions.ts, agenda-worker.ts +3 (decisao) |
| config | `handoff.leads.enabled` | vivo | Sim | Sim | Sim | handoff-options.ts, handoff-readiness.ts +2 (decisao) |
| config | `handoff.leads.roleIds` | vivo | Sim | Sim | Sim | handoff-readiness.ts, handoff.ts (decisao) |
| config | `handoff.leads.userIds` | vivo | Sim | Sim | Sim | route.ts, tools-conversations.ts +5 (decisao/log) |
| config | `handoff.silenceSafetyNet.enabled` | vivo | Sim | Sim | Sim | silence-safety-net.ts (decisao) |
| config | `handoff.silenceSafetyNet.afterMinutes` | vivo | Sim | Sim | Sim | silence-safety-net.ts (decisao) |
| config | `handoff.noDestination.mode` | vivo | Sim | Sim | Sim | handoff-readiness.ts (decisao) |
| config | `handoff.noDestination.fallbackDestination.type` | vivo | Sim | Sim | Sim | engine.ts (decisao) |
| config | `handoff.noDestination.fallbackDestination.id` | vivo | Sim | Sim | Sim | engine.ts (decisao) |
| config | `handoff.noDestination.notice` | vivo | Sim | Sim | Sim | engine.ts, handoff-readiness.ts +1 (decisao) |
| config | `handoff.noDestination.requireOnline` | vivo | Sim | Sim | Sim | handoff-readiness.ts (decisao) |
| config | `handoff.noDestination.treatFullQueueAsUnavailable` | vivo | Sim | Parcial | Sim | handoff-readiness.ts (decisao) |
| config | `handoff.waitEstimate.mode` | vivo | Sim | Sim | Sim | wait-estimate.ts (decisao) |
| config | `handoff.waitEstimate.thresholdMinutes` | vivo | Sim | Sim | Sim | wait-estimate.ts (decisao) |
| config | `handoff.waitEstimate.windowMinutes` | vivo | Sim | Sim | Sim | engine.ts, test-turn.ts +1 (decisao) |
| config | `handoff.waitEstimate.minSamples` | vivo | Sim | Sim | Sim | wait-estimate.ts (decisao) |
| config | `handoff.waitEstimate.minutesPerService` | vivo | Sim | Sim | Sim | wait-estimate.ts (decisao) |
| config | `handoff.waitEstimate.concurrentPerAgent` | vivo | Sim | Sim | Sim | wait-estimate.ts (decisao) |
| config | `handoff.waitEstimate.minMinutes` | vivo | Sim | Sim | Sim | wait-estimate.ts (decisao) |
| config | `handoff.waitEstimate.maxMinutes` | vivo | Sim | Sim | Sim | wait-estimate.ts (decisao) |
| config | `handoff.waitEstimate.busyMessage` | vivo | Sim | Sim | Sim | wait-estimate.ts (decisao) |
| config | `handoff.waitEstimate.unknownMessage` | vivo | Sim | Parcial | Sim | wait-estimate.ts (decisao) |
| config | `handoff.waitEstimate.closedMessage` | vivo | Sim | Sim | Sim | wait-estimate.ts (decisao) |
| config | `handoff.waitEstimate.waitLabel` | vivo | Sim | Sim | Sim | wait-estimate.ts (decisao) |
| config | `handoff.waitEstimate.laterLabel` | vivo | Sim | Sim | Sim | wait-estimate.ts (decisao) |
| config | `handoff.waitEstimate.laterAction` | vivo | Sim | Sim | Sim | engine.ts, wait-estimate.ts (decisao) |
| config | `handoff.waitEstimate.laterTabulationId` | vivo | Sim | Sim | Sim | engine.ts, wait-estimate.ts (decisao) |
| config | `handoff.slaAlert.minutes` | vivo | Sim | Sim | Sim | engine.ts, handoff-outcome.ts +4 (decisao) |
| config | `handoff.slaAlert.notify` | vivo | Sim | Sim | Sim | handoff-sla-worker.ts (decisao) |
| config | `handoff.departmentDistribution` | vivo | Sim | Sim | Sim | handoff-options.ts, handoff-readiness.ts +2 (decisao) |
| config | `handoff.transferScope` | vivo | Sim | Sim | Sim | handoff-options.ts (decisao) |
| config | `closure.summary.enabled` | vivo | Sim | Sim | Sim | summary.ts (decisao) |
| config | `closure.summary.verbosity` | vivo | Sim | Sim | Sim | summary.ts (decisao) |
| config | `closure.summary.everyTurn` | vivo | Sim | Sim | Sim | engine.ts, summary.ts (decisao) |
| config | `closure.postCloseWindowHours` | vivo | Sim | Sim | Sim | diagnose.ts, engine.ts (decisao/log) |
| config | `closure.courtesyBehavior` | vivo | Sim | Sim | Sim | closure.ts, diagnose.ts (decisao/log) |
| config | `closure.newDemandBehavior` | vivo | Sim | Sim | Sim | closure.ts, diagnose.ts (decisao/log) |
| config | `closure.ambiguousBehavior` | vivo | Sim | Sim | Sim | closure.ts, diagnose.ts (decisao/log) |
| config | `closure.goodbyeMessage` | vivo | Sim | Sim | Sim | closure.ts, engine.ts +2 (decisao/log) |
| config | `closure.lossReasons.enabled` | vivo | Sim | Parcial | Sim | loss-reason.ts (decisao) |
| config | `closure.lossReasons.reasonIds` | vivo | Sim | Parcial | Sim | loss-reason.ts (decisao) |
| config | `closure.returnToOriginStage` | vivo | Sim | Parcial | Sim | closure.ts (decisao) |
| config | `closure.nextAutomationStepId` | vivo | Sim | Sim | Sim | automation-bridge.ts, engine.ts (decisao) |
| config | `closure.fieldUpdates[].entity` | vivo | Sim | Sim | Sim | actions.ts, reset.ts (decisao) |
| config | `closure.fieldUpdates[].key` | vivo | Sim | Sim | Sim | actions.ts, engine.ts +1 (decisao) |
| config | `closure.fieldUpdates[].value` | vivo | Sim | Sim | Sim | actions.ts, engine.ts (decisao) |
| config | `closure.shortReplyMessage` | morto | Sim | Não | Não | nenhum |
| config | `closure.postCloseMessages.courtesy` | vivo | Sim | Sim | Sim | closure.ts (decisao) |
| config | `closure.postCloseMessages.new_demand` | vivo | Sim | Sim | Sim | closure.ts (decisao) |
| config | `closure.postCloseMessages.ambiguous` | vivo | Sim | Sim | Sim | closure.ts (decisao) |
| config | `closure.postCloseQuestion.message` | vivo | Sim | Sim | Sim | closure.ts (decisao) |
| config | `closure.postCloseQuestion.yesLabel` | vivo | Sim | Sim | Sim | closure.ts (decisao) |
| config | `closure.postCloseQuestion.noLabel` | vivo | Sim | Sim | Sim | closure.ts (decisao) |
| config | `limits.maxCourtesyReplies` | vivo | Sim | Sim | Sim | engine.ts, limits.ts (decisao) |
| config | `limits.maxHelpOffers` | vivo | Sim | Sim | Sim | limits.ts (decisao) |
| config | `limits.maxStalledExchanges` | vivo | Sim | Sim | Sim | limits.ts (decisao) |
| config | `limits.stalledExchangesAction` | vivo | Sim | Sim | Sim | engine.ts (decisao) |
| config | `limits.nonsenseLimit` | vivo | Sim | Sim | Sim | limits.ts (decisao) |
| config | `limits.nonsenseAction` | vivo | Sim | Sim | Sim | limits.ts (decisao) |
| config | `limits.silenceMinutes` | morto | Sim | Não | Não | nenhum |
| config | `limits.loopDetectionWindowMinutes` | morto | Sim | Não | Não | nenhum |
| config | `limits.maxLoopCount` | vivo | Sim | Sim | Sim | limits.ts (decisao) |
| config | `limits.maxAiTransfers` | morto | Sim | Não | Não | nenhum |
| config | `media.audio.action` | vivo | Sim | Sim | Sim | engine.ts, media-turn.ts (decisao) |
| config | `media.audio.askTextMessage` | vivo | Sim | Sim | Sim | media.ts (decisao) |
| config | `media.audio.handoffMessage` | vivo | Sim | Sim | Sim | media.ts (decisao) |
| config | `media.audio.notUnderstoodMessage` | vivo | Sim | Sim | Sim | engine.ts (decisao) |
| config | `media.image.action` | vivo | Sim | Sim | Sim | engine.ts, media-turn.ts (decisao) |
| config | `media.image.askTextMessage` | vivo | Sim | Sim | Sim | media.ts (decisao) |
| config | `media.image.handoffMessage` | vivo | Sim | Parcial | Sim | media.ts (decisao) |
| config | `media.image.notUnderstoodMessage` | vivo | Sim | Sim | Sim | engine.ts (decisao) |
| config | `media.document.action` | vivo | Sim | Sim | Sim | engine.ts, media-turn.ts (decisao) |
| config | `media.document.askTextMessage` | vivo | Sim | Sim | Sim | media.ts (decisao) |
| config | `media.document.handoffMessage` | vivo | Sim | Parcial | Sim | media.ts (decisao) |
| config | `media.document.notUnderstoodMessage` | vivo | Sim | Sim | Sim | engine.ts (decisao) |
| config | `media.confirmUnderstanding` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| config | `media.maxDurationSeconds` | morto | Sim | Não | Não | nenhum |
| config | `media.maxSizeBytes` | morto | Sim | Não | Não | nenhum |
| config | `productPolicy.enabled` | vivo | Sim | Sim | Sim | action-policy.ts, llm.ts (decisao/prompt) |
| config | `productPolicy.maxItems` | morto | Sim | Não | Não | nenhum |
| config | `productPolicy.showPrice` | morto | Sim | Não | Não | nenhum |
| config | `productPolicy.showConditions` | morto | Sim | Não | Não | nenhum |
| config | `productPolicy.showImage` | morto | Sim | Não | Não | nenhum |
| config | `productPolicy.showLink` | morto | Sim | Não | Não | nenhum |
| config | `productPolicy.citableFields` | morto | Sim | Não | Não | nenhum |
| config | `productPolicy.allowedProductIds` | vivo | Sim | Sim | Sim | action-policy.ts, actions.ts +1 (decisao/prompt) |
| config | `productPolicy.filter` | vivo | Sim | Sim | Sim | action-policy.ts, actions.ts +2 (decisao/prompt) |
| config | `productPolicy.actions` | vivo | Sim | Sim | Sim | llm.ts, test-turn.ts (decisao/prompt) |
| config | `productPolicy.sendCard` | vivo | Sim | Sim | Sim | action-policy.ts (decisao) |
| config | `productPolicy.priceChannel` | vivo | Sim | Parcial | Sim | actions.ts, llm.ts +1 (decisao/prompt) |
| config | `sentiment.enabled` | vivo | Sim | Sim | Sim | engine.ts, sentiment.ts (decisao) |
| config | `sentiment.threshold` | vivo | Sim | Sim | Sim | sentiment.ts (decisao) |
| config | `sentiment.action` | parcial | Sim | Parcial | Parcial | engine.ts, test-turn.ts (decisao) |
| config | `sentiment.notifyUserId` | morto | Sim | Não | Não | nenhum |
| config | `survey.enabled` | vivo | Sim | Sim | Sim | survey.ts (decisao) |
| config | `survey.type` | morto | Sim | Não | Não | nenhum |
| config | `survey.when` | morto | Sim | Não | Não | nenhum |
| config | `survey.question` | vivo | Sim | Sim | Sim | actions.ts, survey.ts (decisao) |
| config | `survey.askReason` | morto | Sim | Não | Não | nenhum |
| config | `survey.maxFrequencyDays` | morto | Sim | Não | Não | nenhum |
| config | `onboarding.steps[].id` | vivo | Sim | Sim | Sim | route.ts, route.ts +22 (decisao) |
| config | `onboarding.steps[].name` | vivo | Sim | Sim | Sim | automation-templates.ts, graceful-shutdown.ts (decisao) |
| config | `onboarding.steps[].goal` | vivo | Sim | Sim | Sim | route.ts, route.ts +7 (decisao) |
| config | `onboarding.steps[].openingMessage` | morto | Sim | Não | Não | nenhum |
| config | `onboarding.steps[].collectFields` | morto | Sim | Não | Não | nenhum |
| config | `onboarding.steps[].completionCriteria.type` | vivo | Sim | Sim | Sim | onboarding.ts (decisao) |
| config | `onboarding.steps[].completionCriteria.field` | vivo | Sim | Sim | Sim | onboarding.ts (decisao) |
| config | `onboarding.steps[].completionCriteria.value` | vivo | Sim | Sim | Sim | onboarding.ts (decisao) |
| config | `onboarding.steps[].completionCriteria.action` | vivo | Sim | Sim | Sim | onboarding.ts (decisao) |
| config | `onboarding.steps[].allowedTools` | morto | Sim | Não | Não | nenhum |
| config | `onboarding.steps[].knowledgeDocIds` | morto | Sim | Não | Não | nenhum |
| config | `onboarding.steps[].messageModelIds` | morto | Sim | Não | Não | nenhum |
| config | `onboarding.steps[].handoffOnStuck` | vivo | Sim | Sim | Sim | engine.ts, handoff-options.ts (decisao) |
| config | `onboarding.steps[].maxAttempts` | vivo | Sim | Sim | Sim | onboarding.ts (decisao) |
| config | `onboarding.steps[].reminderHours` | morto | Sim | Não | Não | nenhum |
| config | `onboarding.onEmptyDeal` | morto | Sim | Não | Não | nenhum |
| config | `onboarding.trackProgress` | morto | Sim | Não | Não | nenhum |
| config | `onboarding.finalActions` | morto | Sim | Não | Não | nenhum |
| config | `onboarding.deliveryAgentId` | morto | Sim | Não | Não | nenhum |
| config | `allowedDomains` | vivo | Sim | Sim | Sim | engine.ts, llm.ts +2 (decisao/log/prompt) |
| config | `autonomyMode` | vivo | Sim | Sim | Sim | agenda-worker.ts, agents.ts +5 (decisao/log) |
| config | `simulateTyping` | vivo | Sim | Sim | Sim | actions.ts (decisao) |
| config | `typingPerCharMs` | vivo | Sim | Sim | Sim | actions.ts (decisao) |
| config | `markMessagesRead` | vivo | Sim | Sim | Sim | actions.ts (decisao) |
| config | `costCap.maxUsdPerDay` | vivo | Sim | Sim | Sim | cost-guard.ts (decisao) |
| config | `costCap.maxUsdPerMonth` | vivo | Sim | Sim | Sim | cost-guard.ts (decisao) |
| config | `costCap.action` | morto | Sim | Não | Não | nenhum |
| config | `dailyTokenCap` | vivo | Sim | Sim | Sim | cost-guard.ts (decisao) |
| config | `enabledTools` | vivo | Sim | Sim | Sim | action-policy.ts, diagnose.ts +1 (decisao/log/prompt) |
| config | `actionOptions.tags` | vivo | Sim | Sim | Sim | action-policy.ts, llm.ts (decisao/prompt) |
| config | `actionOptions.stageIds` | vivo | Sim | Sim | Sim | action-policy.ts, llm.ts (decisao/prompt) |
| config | `toolGovernor.maxCallsPerTurn` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| config | `toolGovernor.maxRepeatsPerTool` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| config | `allowedKnowledgeDocIds` | vivo | Sim | Sim | Sim | diagnose.ts, themes.ts (decisao/log) |
| config | `allowedMessageModelIds` | vivo | Sim | Sim | Sim | action-policy.ts, reply-quality.ts (decisao/log) |
| config | `allowedFlowIds` | vivo | Sim | Sim | Sim | action-policy.ts, actions.ts (decisao) |
| config | `allowedPhoneNumbers` | vivo | Sim | Sim | Sim | actions-report.ts, agenda-worker.ts +4 (decisao/log) |
| config | `voice.enabled` | vivo | Sim | Sim | Sim | voice.ts (decisao) |
| config | `voice.provider` | vivo | Sim | Sim | Sim | route.ts, route.ts +4 (decisao) |
| config | `voice.voiceId` | vivo | Sim | Sim | Sim | route.ts, voice.ts (decisao) |
| config | `voice.model` | vivo | Sim | Sim | Sim | route.ts, agenda-worker.ts +6 (decisao/prompt) |
| config | `voice.settings.stability` | vivo | Sim | Sim | Sim | voice-provider.ts (decisao) |
| config | `voice.settings.similarityBoost` | vivo | Sim | Parcial | Sim | voice-provider.ts (decisao) |
| config | `voice.settings.style` | vivo | Sim | Sim | Sim | voice-provider.ts, voice.ts (decisao) |
| config | `voice.settings.speakerBoost` | vivo | Sim | Parcial | Sim | voice-provider.ts (decisao) |
| config | `voice.settings.speed` | vivo | Sim | Sim | Sim | voice-provider.ts (decisao) |
| config | `voice.mode` | vivo | Sim | Sim | Sim | voice.ts (decisao) |
| config | `voice.guidance` | vivo | Sim | Sim | Sim | engine.ts, voice.ts (decisao) |
| config | `voice.permissionQuestion` | vivo | Sim | Sim | Sim | voice.ts (decisao) |
| config | `voice.companionText` | vivo | Sim | Sim | Sim | voice.ts (decisao) |
| config | `voice.companionLine` | vivo | Sim | Sim | Sim | voice.ts (decisao) |
| config | `voice.scriptStyle` | vivo | Sim | Sim | Sim | voice.ts (decisao) |
| config | `voice.identityText` | vivo | Sim | Sim | Sim | voice.ts (decisao) |
| config | `voice.speechFrom` | vivo | Sim | Sim | Sim | engine.ts (decisao) |
| config | `voice.maxChars` | vivo | Sim | Sim | Sim | voice.ts (decisao) |
| config | `voice.maxPerConversation` | vivo | Sim | Parcial | Sim | voice.ts (decisao) |
| config | `voice.dailyCharCap` | vivo | Sim | Sim | Sim | engine.ts, voice.ts (decisao) |
| config | `voice.deliveryGuard` | vivo | Sim | Sim | Sim | engine.ts (decisao) |
| config | `responseLength` | vivo | Sim | Sim | Sim | diagnose.ts, llm.ts +1 (decisao/log/prompt) |
| config | `privacy.greetingFirstNameOnly` | vivo | Sim | Sim | Sim | contact-privacy.ts (decisao) |
| config | `privacy.contactPlaceholderNames` | vivo | Sim | Sim | Sim | agenda-worker.ts, context.ts +1 (decisao) |
| config | `emojis` | parcial | Sim | Parcial | Parcial | llm.ts (prompt) |
| config | `bold` | vivo | Sim | Sim | Sim | engine.ts, llm.ts +1 (decisao/prompt) |
| config | `notices[].id` | vivo | Sim | Sim | Sim | agenda.ts, engine.ts +4 (decisao/log/prompt) |
| config | `notices[].title` | vivo | Sim | Sim | Sim | engine.ts, llm.ts +1 (decisao/prompt) |
| config | `notices[].message` | vivo | Sim | Sim | Sim | engine.ts, llm.ts +2 (decisao/log/prompt) |
| config | `notices[].startsAt` | vivo | Sim | Sim | Sim | notices.ts, rules.ts (decisao) |
| config | `notices[].endsAt` | vivo | Sim | Sim | Sim | notices.ts, rules.ts (decisao) |
| config | `notices[].themeIds` | vivo | Sim | Sim | Sim | notices.ts (decisao) |
| config | `notices[].when` | vivo | Sim | Sim | Sim | notices.ts, rules.ts (decisao) |
| config | `notices[].holdTransfers` | vivo | Sim | Sim | Sim | notices.ts (decisao) |
| config | `calendar.events[].id` | vivo | Sim | Sim | Sim | route.ts, route.ts +8 (decisao/log/prompt) |
| config | `calendar.events[].start` | vivo | Sim | Sim | Sim | calendar-import.ts (decisao) |
| config | `calendar.events[].end` | vivo | Sim | Sim | Sim | calendar-import.ts (decisao) |
| config | `calendar.events[].title` | vivo | Sim | Sim | Sim | calendar-import.ts, llm.ts (decisao/prompt) |
| config | `structuredOutput` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| config | `fallback.unknown.message` | morto | Sim | Não | Não | nenhum |
| config | `fallback.unknown.action` | morto | Sim | Não | Não | nenhum |
| config | `fallback.unknown.retries` | morto | Sim | Não | Não | nenhum |
| config | `fallback.humanRequest.message` | morto | Sim | Não | Não | nenhum |
| config | `fallback.noSource.message` | vivo | Sim | Sim | Sim | llm.ts, no-source.ts +1 (decisao/log/prompt) |
| config | `fallback.error.message` | vivo | Sim | Sim | Sim | route.ts, route.ts +22 (decisao/log/prompt) |
| config | `fallback.confusion.action` | vivo | Sim | Sim | Sim | engine.ts, llm.ts +1 (decisao/prompt) |
| config | `scope.message` | vivo | Sim | Sim | Sim | engine.ts, llm.ts (decisao/prompt) |
| config | `scope.onInsist` | morto | Sim | Não | Não | nenhum |
| config | `scope.forbidden[].subject` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| config | `scope.forbidden[].destination` | morto | Sim | Não | Não | nenhum |
| config | `replyEnding.inherit` | vivo | Sim | Sim | Sim | reply-ending.ts (decisao) |
| config | `replyEnding.procedure.enabled` | vivo | Sim | Sim | Sim | reply-ending.ts (decisao) |
| config | `replyEnding.procedure.phrases` | vivo | Sim | Sim | Sim | replay.ts, reply-ending.ts +1 (decisao/log) |
| config | `replyEnding.procedure.buttons` | vivo | Sim | Sim | Sim | reply-ending.ts (decisao) |
| config | `replyEnding.info.enabled` | vivo | Sim | Sim | Sim | pending-shared.ts (decisao) |
| config | `replyEnding.info.phrases` | vivo | Sim | Sim | Sim | replay.ts, reply-ending.ts +1 (decisao/log) |
| config | `replyEnding.info.buttons` | vivo | Sim | Sim | Sim | route.ts, automation-auditor.ts +6 (decisao) |
| config | `messageModelAdapt` | vivo | Sim | Parcial | Sim | actions.ts, llm.ts (decisao/prompt) |
| config | `messageModelMode` | vivo | Sim | Sim | Sim | message-model-mode.ts (decisao) |
| config | `groundingCheck` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| config | `offerNameCheck` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| config | `groundingEvidenceShare` | vivo | Sim | Parcial | Parcial | llm.ts (prompt) |
| config | `queryRewriteTimeoutMs` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| config | `groundingFallback` | vivo | Sim | Sim | Sim | no-source.ts (decisao) |
| config | `conversationProfile` | parcial | Sim | Parcial | Parcial | conversation-profile.ts, decision-record.ts +1 (decisao/prompt) |
| config | `profileGuide` | vivo | Sim | Sim | Sim | conversation-profile.ts, config.ts#funcoes-auxiliares (decisao/prompt) |
| config | `profileLabel` | vivo | Sim | Sim | Sim | conversation-profile.ts, config.ts#funcoes-auxiliares (decisao/prompt) |
| config | `conversationCraft.enabled` | vivo | Sim | Sim | Parcial | conversation-profile.ts (prompt) |
| config | `conversationCraft.mission` | vivo | Sim | Sim | Parcial | conversation-profile.ts (prompt) |
| config | `personMemory[].key` | vivo | Sim | Sim | Parcial | conversation-profile.ts (prompt) |
| config | `personMemory[].label` | vivo | Sim | Sim | Parcial | conversation-profile.ts (prompt) |
| config | `replyBubbles` | vivo | Sim | Sim | Sim | conversation-profile.ts, engine.ts +1 (decisao/prompt) |
| config | `groundingFallbackMessage` | vivo | Sim | Sim | Sim | no-source.ts (decisao) |
| config | `useDispatchText` | vivo | Sim | Sim | Sim | dispatch.ts, engine.ts (decisao) |
| config | `dispatch.resolveBy` | vivo | Sim | Sim | Sim | dispatch.ts (decisao) |
| config | `dispatch.allowContentBody` | vivo | Sim | Sim | Sim | dispatch.ts (decisao) |
| config | `dispatch.recordFact` | vivo | Sim | Sim | Sim | dispatch.ts (decisao) |
| config | `unsupportedClaimPolicy` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| config | `unsupportedClaimFallbackMessage` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| config | `unsupportedClaimFallbackAction` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| config | `vocabulary.productIgnoreWords` | vivo | Sim | Sim | Sim | vocabulary.ts, llm.ts (decisao/prompt) |
| config | `vocabulary.productCategories[].name` | vivo | Sim | Sim | Sim | vocabulary.ts, llm.ts (decisao/prompt) |
| config | `vocabulary.productCategories[].terms` | vivo | Sim | Sim | Sim | vocabulary.ts (decisao) |
| config | `vocabulary.priceTerms` | vivo | Sim | Sim | Sim | vocabulary.ts, llm.ts (decisao/prompt) |
| config | `vocabulary.conditionTerms` | vivo | Sim | Sim | Sim | vocabulary.ts, llm.ts (decisao/prompt) |
| config | `vocabulary.verifiableTerms` | vivo | Sim | Sim | Sim | vocabulary.ts, claim-check.ts +2 (decisao/log/prompt) |
| config | `vocabulary.cardEquivalents` | vivo | Sim | Sim | Sim | vocabulary.ts, claim-check.ts +2 (decisao/log/prompt) |
| config | `vocabulary.processSteps` | vivo | Sim | Sim | Sim | vocabulary.ts, engine.ts +1 (decisao) |
| config | `vocabulary.offerTerms` | vivo | Sim | Sim | Sim | vocabulary.ts, claim-check.ts +2 (decisao/prompt) |
| config | `vocabulary.offerNameIgnore` | vivo | Sim | Sim | Sim | vocabulary.ts, llm.ts (decisao/prompt) |
| config | `vocabulary.advancedLevelTerms` | vivo | Sim | Sim | Sim | vocabulary.ts, llm.ts (decisao/prompt) |
| config | `vocabulary.completedMarkers` | vivo | Sim | Sim | Sim | vocabulary.ts, llm.ts (decisao/prompt) |
| config | `inactivity.enabled` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `inactivity.nudgeAfter` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `inactivity.nudgeMessage` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `inactivity.closeAfter` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `inactivity.closeMessage` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `inactivity.lostDeal.enabled` | vivo | Sim | Parcial | Sim | inactivity.ts (decisao) |
| config | `inactivity.lostDeal.stageId` | vivo | Sim | Sim | Sim | agenda-worker.ts, agenda.ts +1 (decisao) |
| config | `inactivity.lostDeal.reasonId` | vivo | Sim | Parcial | Sim | inactivity.ts (decisao) |
| config | `inactivity.followUps[].after` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `inactivity.followUps[].mode` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `inactivity.followUps[].message` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `inactivity.followUps[].procedureMessage` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `inactivity.followUps[].questionMessage` | vivo | Sim | Sim | Sim | inactivity.ts (decisao) |
| config | `inactivity.objectiveId` | vivo | Sim | Sim | Sim | agenda-worker.ts, inactivity.ts +2 (decisao) |
| config | `autoSend.sendWindow[].day` | vivo | Sim | Sim | Sim | action-policy.ts, agenda.ts +1 (decisao) |
| config | `autoSend.sendWindow[].start` | vivo | Sim | Sim | Sim | action-policy.ts, agenda.ts +1 (decisao) |
| config | `autoSend.sendWindow[].end` | vivo | Sim | Sim | Sim | action-policy.ts, agenda.ts +1 (decisao) |
| config | `autoSend.maxPerDay` | vivo | Sim | Sim | Sim | agenda-worker.ts, agenda.ts (decisao) |
| config | `autoSend.templates[].name` | vivo | Sim | Sim | Sim | route.ts, repair-template-media.ts +5 (decisao/prompt) |
| config | `autoSend.templates[].language` | vivo | Sim | Sim | Sim | route.ts, agenda.ts (decisao) |
| config | `autoSend.templates[].variables` | vivo | Sim | Sim | Sim | agenda.ts, llm.ts (decisao/prompt) |
| config | `autoSend.templates[].purpose` | vivo | Sim | Parcial | Sim | agenda.ts (decisao) |
| config | `autoSend.autoPickTemplates` | vivo | Sim | Sim | Sim | agenda.ts (decisao) |
| config | `autoSend.noTemplate` | vivo | Sim | Parcial | Sim | agenda-worker.ts (decisao) |
| config | `autoSend.optOutTerms` | vivo | Sim | Sim | Sim | agenda-worker.ts, closure.ts +3 (decisao) |
| config | `autoSend.optOutDays` | vivo | Sim | Parcial | Sim | agenda-worker.ts (decisao) |
| config | `autoSend.presendRecheck` | vivo | Sim | Parcial | Sim | agenda-worker.ts, inactivity.ts (decisao) |
| config | `scheduling.enabled` | vivo | Sim | Sim | Sim | action-policy.ts, agenda-worker.ts +1 (decisao) |
| config | `scheduling.maxDaysAhead` | vivo | Sim | Sim | Sim | action-policy.ts, agenda.ts (decisao) |
| config | `scheduling.laterDefaultHours` | vivo | Sim | Sim | Sim | action-policy.ts, agenda.ts (decisao) |
| config | `scheduling.fallbackMessage` | vivo | Sim | Sim | Sim | agenda-worker.ts (decisao) |
| config | `scheduling.stopOnStageChange` | vivo | Sim | Sim | Sim | agenda-worker.ts, agenda.ts (decisao) |
| config | `followUpSequences[].id` | vivo | Sim | Sim | Sim | agenda-worker.ts, agenda.ts +2 (decisao) |
| config | `followUpSequences[].name` | vivo | Sim | Sim | Sim | agenda-worker.ts, agenda.ts +1 (decisao) |
| config | `followUpSequences[].enabled` | vivo | Sim | Sim | Sim | agenda-worker.ts, agenda.ts +2 (decisao) |
| config | `followUpSequences[].dealStages` | vivo | Sim | Sim | Sim | agenda.ts (decisao) |
| config | `followUpSequences[].steps[].after` | vivo | Sim | Sim | Sim | agenda.ts, inactivity.ts (decisao) |
| config | `followUpSequences[].steps[].mode` | vivo | Sim | Sim | Sim | agenda-worker.ts, inactivity.ts (decisao) |
| config | `followUpSequences[].steps[].message` | vivo | Sim | Sim | Sim | agenda-worker.ts, inactivity.ts (decisao) |
| config | `followUpSequences[].steps[].templates[].name` | vivo | Sim | Sim | Sim | route.ts, repair-template-media.ts +4 (decisao) |
| config | `followUpSequences[].steps[].templates[].language` | vivo | Sim | Sim | Sim | route.ts, agenda.ts (decisao) |
| config | `followUpSequences[].steps[].templates[].variables` | vivo | Sim | Sim | Sim | agenda.ts (decisao) |
| config | `followUpSequences[].steps[].templates[].purpose` | vivo | Sim | Parcial | Sim | agenda.ts (decisao) |
| config | `followUpSequences[].stopOnStageChange` | vivo | Sim | Sim | Sim | agenda-worker.ts, agenda.ts (decisao) |
| config | `followUpSequences[].objectiveId` | vivo | Sim | Sim | Sim | agenda-worker.ts, inactivity.ts (decisao) |
| config | `followUpSequences[].onEnd.action` | vivo | Sim | Sim | Sim | agenda-worker.ts, agenda.ts (decisao) |
| config | `followUpSequences[].onEnd.after` | vivo | Sim | Sim | Sim | agenda.ts (decisao) |
| config | `followUpSequences[].onEnd.stageId` | vivo | Sim | Sim | Sim | agenda-worker.ts, agenda.ts +1 (decisao) |
| config | `followUpSequences[].onEnd.tag` | vivo | Sim | Sim | Sim | agenda-worker.ts (decisao) |
| config | `followUpSequences[].onEnd.destination` | vivo | Sim | Parcial | Sim | agenda-worker.ts, handoff-options.ts (decisao) |
| config | `followUpSequences[].onEnd.message` | vivo | Sim | Sim | Sim | agenda-worker.ts (decisao) |
| config | `objectives[].id` | vivo | Sim | Sim | Sim | agenda-worker.ts, inactivity.ts +2 (decisao) |
| config | `objectives[].description` | vivo | Sim | Sim | Sim | agenda-worker.ts (decisao) |
| config | `objectives[].completionFact[].ref.source` | vivo | Sim | Sim | Sim | handler.ts, conversation-ref.ts +7 (decisao/log) |
| config | `objectives[].completionFact[].ref.key` | vivo | Sim | Sim | Sim | parse-wa-flow-json.ts, objective.ts +1 (decisao) |
| config | `objectives[].completionFact[].ref.tag` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].completionFact[].ref.eventType` | vivo | Sim | Sim | Sim | handler.ts, objective-facts.ts +1 (decisao) |
| config | `objectives[].completionFact[].ref.metaKey` | vivo | Sim | Parcial | Sim | objective.ts (decisao) |
| config | `objectives[].completionFact[].ref.since` | vivo | Sim | Sim | Sim | engine.ts, objective.ts (decisao) |
| config | `objectives[].completionFact[].operator` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].completionFact[].value` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].completionFact[].missing` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].pendingFact[].ref.source` | vivo | Sim | Sim | Sim | handler.ts, conversation-ref.ts +7 (decisao/log) |
| config | `objectives[].pendingFact[].ref.key` | vivo | Sim | Sim | Sim | parse-wa-flow-json.ts, objective.ts +1 (decisao) |
| config | `objectives[].pendingFact[].ref.tag` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].pendingFact[].ref.eventType` | vivo | Sim | Sim | Sim | handler.ts, objective-facts.ts +1 (decisao) |
| config | `objectives[].pendingFact[].ref.metaKey` | vivo | Sim | Parcial | Sim | objective.ts (decisao) |
| config | `objectives[].pendingFact[].ref.since` | vivo | Sim | Sim | Sim | engine.ts, objective.ts (decisao) |
| config | `objectives[].pendingFact[].operator` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].pendingFact[].value` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].pendingFact[].missing` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].followupCondition.windowDays` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].followupCondition.deadline.source` | vivo | Sim | Parcial | Sim | objective-facts.ts, objective.ts +1 (decisao) |
| config | `objectives[].followupCondition.deadline.key` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].followupCondition.deadline.tag` | vivo | Sim | Parcial | Sim | objective.ts (decisao) |
| config | `objectives[].followupCondition.deadline.eventType` | vivo | Sim | Parcial | Sim | objective-facts.ts, objective.ts (decisao) |
| config | `objectives[].followupCondition.deadline.metaKey` | vivo | Sim | Parcial | Sim | objective.ts (decisao) |
| config | `objectives[].followupCondition.deadline.since` | vivo | Sim | Sim | Sim | objective.ts, send-agent-media.ts (decisao) |
| config | `objectives[].followupCondition.maxFollowups` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].followupCondition.sendWindow[].day` | vivo | Sim | Sim | Sim | objective-facts.ts (decisao) |
| config | `objectives[].followupCondition.sendWindow[].start` | vivo | Sim | Sim | Sim | objective-facts.ts (decisao) |
| config | `objectives[].followupCondition.sendWindow[].end` | vivo | Sim | Sim | Sim | objective-facts.ts (decisao) |
| config | `objectives[].unknownPolicy` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].onConflict` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].recheckMinutes` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].holdMaxMinutes` | vivo | Sim | Sim | Sim | objective.ts (decisao) |
| config | `objectives[].sendEnabled` | vivo | Sim | Sim | Sim | objective-decisions.ts, objective.ts (decisao) |
| config | `tabulation.enabled` | vivo | Sim | Sim | Sim | tabulation.ts (decisao) |
| config | `tabulation.when` | vivo | Sim | Sim | Sim | tabulation.ts (decisao) |
| config | `tabulation.required` | morto | Sim | Não | Não | nenhum |
| config | `tabulation.fallbackId` | vivo | Sim | Sim | Sim | tabulation.ts (decisao) |
| config | `tabulation.transferFallbackId` | vivo | Sim | Sim | Sim | tabulation.ts (decisao) |
| config | `tabulation.byTheme` | vivo | Sim | Sim | Sim | tabulation.ts (decisao) |
| config | `tabulation.mode` | morto | Sim | Não | Não | nenhum |
| config | `tabulation.strategy` | vivo | Sim | Sim | Sim | tabulation.ts (decisao) |
| config | `tabulation.allowedIds` | vivo | Sim | Sim | Sim | tabulation.ts (decisao) |
| config | `tabulation.instructions` | vivo | Sim | Sim | Sim | tabulation.ts (decisao) |
| config | `themeRecognition.preset` | vivo | Sim | Sim | Sim | theme-semantic.ts (decisao) |
| config | `knowledgeSearch.preset` | vivo | Sim | Sim | Sim | similarity-presets.ts (decisao) |
| config | `derivedFields[].id` | vivo | Sim | Sim | Sim | context.ts (decisao) |
| config | `derivedFields[].label` | vivo | Sim | Sim | Sim | field-mask.ts, message-render.ts +1 (decisao) |
| config | `derivedFields[].parts[].kind` | vivo | Sim | Sim | Sim | field-mask.ts, context.ts (decisao) |
| config | `derivedFields[].parts[].entity` | vivo | Sim | Sim | Sim | field-mask.ts, context.ts (decisao) |
| config | `derivedFields[].parts[].key` | vivo | Sim | Sim | Sim | field-mask.ts, message-render.ts +1 (decisao) |
| config | `derivedFields[].parts[].take` | vivo | Sim | Sim | Sim | field-mask.ts (decisao) |
| config | `derivedFields[].parts[].count` | vivo | Sim | Sim | Sim | field-mask.ts (decisao) |
| config | `derivedFields[].parts[].digitsOnly` | vivo | Sim | Sim | Sim | field-mask.ts (decisao) |
| config | `derivedFields[].parts[].charset` | vivo | Sim | Sim | Sim | field-mask.ts (decisao) |
| config | `derivedFields[].parts[].letterCase` | vivo | Sim | Sim | Sim | field-mask.ts (decisao) |
| config | `derivedFields[].parts[].accents` | vivo | Sim | Sim | Sim | field-mask.ts (decisao) |
| config | `derivedFields[].parts[].text` | vivo | Sim | Sim | Sim | field-mask.ts, message-render.ts (decisao) |
| config | `derivedFields[].mask` | vivo | Sim | Sim | Sim | field-mask.ts, context.ts (decisao) |
| config | `systemMessages.materialAlreadySent` | vivo | Sim | Sim | Sim | sent-materials.ts (decisao) |
| config | `systemMessages.attachmentAbove` | vivo | Sim | Parcial | Sim | sent-materials.ts (decisao) |
| config | `systemMessages.mediaResent` | vivo | Sim | Sim | Sim | system-messages.ts (decisao) |
| config | `systemMessages.mediaResentAfterFailure` | vivo | Sim | Sim | Sim | system-messages.ts (decisao) |
| config | `systemMessages.mediaCannotSend` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.mediaNotArriving` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.humanRequestAsk` | vivo | Sim | Sim | Sim | system-messages.ts (decisao) |
| config | `systemMessages.humanRequestOffer` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.triedAndFailedHandoff` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.returnPromiseHandoff` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.loopWarning` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.identificationRetry` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.queueOutsideHours` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.queueCancel` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.queueUpset` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.queueCall` | vivo | Sim | Sim | Sim | system-messages.ts (decisao) |
| config | `systemMessages.queueAgain` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.repeatAfterAnswer` | vivo | Sim | Sim | Sim | system-messages.ts (decisao) |
| config | `systemMessages.stillHere` | vivo | Sim | Sim | Sim | system-messages.ts (decisao) |
| config | `systemMessages.confusionRephrase` | vivo | Sim | Sim | Sim | system-messages.ts (decisao) |
| config | `systemMessages.confusionAsk` | vivo | Sim | Sim | Sim | system-messages.ts (decisao) |
| config | `systemMessages.optionsPrompt` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.optionsButton` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.deferralReply` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `systemMessages.verificationHandoffAck` | vivo | Sim | Parcial | Sim | system-messages.ts (decisao) |
| config | `businessHours.enabled` | vivo | Sim | Sim | Sim | rules.ts (decisao) |
| config | `businessHours.timezone` | vivo | Sim | Sim | Sim | agenda.ts, cost-guard.ts +10 (decisao/log/prompt) |
| config | `businessHours.weekdays[].day` | vivo | Sim | Sim | Sim | business-hours.ts, rules.ts +1 (decisao) |
| config | `businessHours.weekdays[].start` | vivo | Sim | Sim | Sim | business-hours.ts, rules.ts +1 (decisao) |
| config | `businessHours.weekdays[].end` | vivo | Sim | Sim | Sim | business-hours.ts, rules.ts +1 (decisao) |
| config | `businessHours.offHoursMessage` | vivo | Sim | Sim | Sim | llm.ts, rules.ts +1 (decisao/prompt) |
| config | `businessHours.outsideAction` | morto | Sim | Não | Não | nenhum |
| config | `businessHours.holidaysClosed` | vivo | Sim | Sim | Sim | rules.ts (decisao) |
| config | `businessHours.closures[].id` | vivo | Sim | Sim | Sim | rules.ts (decisao) |
| config | `businessHours.closures[].label` | vivo | Sim | Sim | Sim | rules.ts (decisao) |
| config | `businessHours.closures[].startsAt` | vivo | Sim | Sim | Sim | rules.ts (decisao) |
| config | `businessHours.closures[].endsAt` | vivo | Sim | Sim | Sim | rules.ts (decisao) |
| llm | `reply` | vivo | Sim | Sim | Sim | engine.ts, llm.ts +3 (decisao/prompt) |
| llm | `theme` | vivo | Sim | Sim | Sim | route.ts, engine.ts +1 (decisao) |
| llm | `messageModel` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| llm | `flow` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| llm | `attachments` | vivo | Sim | Sim | Parcial | llm.ts (prompt) |
| llm | `voice` | vivo | Sim | Sim | Sim | engine.ts, llm.ts +1 (decisao/prompt) |
| llm | `speech` | vivo | Sim | Sim | Sim | engine.ts, test-turn.ts (decisao) |
| llm | `voiceConsent` | vivo | Sim | Sim | Sim | engine.ts (decisao) |
| llm | `handoff` | vivo | Sim | Sim | Sim | engine.ts, llm.ts +2 (decisao/prompt) |
| llm | `concluded` | vivo | Sim | Sim | Sim | closure.ts, engine.ts +2 (decisao) |
| llm | `confirmed` | vivo | Sim | Sim | Sim | engine.ts, test-turn.ts (decisao) |
| llm | `outOfScope` | vivo | Sim | Sim | Sim | engine.ts, test-turn.ts (decisao) |
| llm | `sentiment` | morto | Sim | Não | Não | nenhum |
| llm | `tabulationId` | morto | Sim | Não | Não | nenhum |
| llm | `collected` | vivo | Sim | Sim | Sim | actions.ts, engine.ts +1 (decisao/prompt) |
| llm | `reason` | so_log | Sim | Parcial | Não | diagnose.ts, engine.ts +4 (decisao/log/prompt) |
| llm | `actions` | vivo | Sim | Sim | Sim | closure.ts, engine.ts +4 (decisao/prompt) |
