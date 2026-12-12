# Pedido de não receber mensagens proativas, gravado no contato

Uma linha por organização e contato em `contact_proactive_optouts`: origem (`ai`, `human`, `automation`, `import`), canal, data e reversão. Só ids, códigos e datas; nenhum texto de cliente. Histórico de cada gravação e reversão em `audit_logs` (`entity=contact_optout`).

## Regra
- A mensagem do cliente é sempre respondida (IA, automação por mensagem recebida e pessoa no inbox). Só o envio proativo ao próprio contato é barrado.
- Barra: agenda, inatividade, campanha (inclui o tipo automação), passo de automação proativo e e-mail de automação, mensagem agendada, API externa por token (409 `CONTACT_OPTED_OUT`; rotas `conversations/:id/messages`, `conversations/:id/products`, `deals/:id/messages`, `deals/:id/product-message`) e pesquisa de satisfação.
- Não barra: resposta do agente no turno, oferta após chamada perdida, aviso a terceiro, envio a grupo.
- Retomada pedida pelo cliente depois do pedido (agenda `scheduled`) sai sem revogar.
- Volta do cliente: só uma frase explícita ("quero voltar a receber") revoga, com origem `client`. Falar de outro assunto não revoga.
- Reversão por pessoa: `DELETE /api/contacts/:id/optout`, permissão `contact:optout_revoke` (gestor e administrador).

## Onde é consultado
No mesmo ponto do kill switch de envio proativo (E0.1): o escopo (`withProactiveSendScope`) leva o `contactId`; a trava de última milha (`assertProactiveScopeAllowed`) e o consumidor das filas (`guardQueueJob`) barram com `OutboundGuardBlockedError("contact_opted_out")`. As origens (campanha, automação, agenda, inatividade, agendada, API) conferem antes e registram o motivo (`CONTACT_OPTED_OUT`). Leitura direto no banco, sem cache. Erro de leitura retém o envio.

## Configuração (chave de organização `contact.optOut`, JSON; ausente = padrões)
| Campo | Padrão | Efeito |
|---|---|---|
| `enforce` | `true` | `false` solta o bloqueio (a gravação continua). |
| `captureFromAi` | `false` | `true`: a IA grava o pedido quando o turno encerra. Desligado, só conta `contact_optout.would_capture`. |
| `reactivation` | `explicit` | Só `explicit` tem efeito (volta por frase explícita). `new_request` é aceito pela validação, mas **não está implementado**: nenhum ponto do código informa "conversa nova" ao gancho, então não muda nada. Não use. |
| `optInTerms` | lista padrão | Frases de volta da organização. |
| `humanTemplate` | `warn` | Reservado para o aviso no envio de modelo por pessoa (tela). |

Emergência: `CONTACT_OPTOUT_ENFORCE_DISABLED=1` e reiniciar os workers.

## Serviços que precisam ser atualizados juntos
O bloqueio é lido em mais de um processo; versão antiga de um deles deixa aquele ponto sem bloqueio. Hoje `worker-campaigns` e `worker-distribution` rodam a versão anterior e não são atualizados automaticamente na publicação (conferir no EasyPanel e subir à mão).

| Serviço | Precisa subir junto? | Se ficar na versão anterior |
|---|---|---|
| `worker-campaigns` | **Sim, obrigatório, na mesma janela** | A única consulta do bloqueio na campanha está em `src/workers/campaigns-worker.ts` (`processRecipient`). Versão anterior não consulta: campanha de **modelo** sai para contato bloqueado (a trava de última milha também não barra, porque a versão anterior não leva o `contactId` no escopo). Campanha de **automação** é pulada no worker de automação (versão nova), mas o destinatário já foi dado como enviado pela campanha (conta como enviado, sem aviso). |
| `worker-distribution` | Recomendado, risco baixo | Não consulta nem grava o bloqueio: nenhum arquivo de `distribution-worker.ts`, `src/jobs/distribution` ou `src/services/distribution` importa `contact-optout` ou `proactive-send-guard`, e ele só atribui conversas (não envia mensagem). Ficar na versão anterior não deixa envio sem bloqueio; subir junto só mantém todos na mesma versão. |
| API, `worker-whatsapp`, `worker-baileys`, `worker-automations` | Sim, mesma janela | Mesma regra do `docs/runbook-kill-switch-proativo.md` (seção 1). Réplica antiga não barra: API por token, passo de automação e consumidor das filas ficam sem o bloqueio. |

Conferência depois de subir: nenhuma réplica antiga de pé em nenhum dos serviços acima; a métrica `proactive.contact_optout_block{kind="campaign"}` passa a crescer quando houver contato bloqueado em campanha.

## Reverter
1. Por organização: `{"enforce": false}` em `contact.optOut`.
2. Emergência: variável acima.
3. Código: reverter o PR (a tabela fica sem leitor).
4. Banco: `DROP TABLE IF EXISTS "contact_proactive_optouts";` só depois do passo 3 (apaga registros legais; exporte antes).
