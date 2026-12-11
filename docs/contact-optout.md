# Pedido de não receber mensagens proativas, gravado no contato

Uma linha por organização e contato em `contact_proactive_optouts`: origem (`ai`, `human`, `automation`, `import`), canal, data e reversão. Só ids, códigos e datas; nenhum texto de cliente. Histórico de cada gravação e reversão em `audit_logs` (`entity=contact_optout`).

## Regra
- A mensagem do cliente é sempre respondida (IA, automação por mensagem recebida e pessoa no inbox). Só o envio proativo ao próprio contato é barrado.
- Barra: agenda, inatividade, campanha (inclui o tipo automação), passo de automação proativo e e-mail de automação, mensagem agendada, API externa (409 `CONTACT_OPTED_OUT`) e pesquisa de satisfação.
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
| `reactivation` | `explicit` | `new_request`: conversa nova que não seja cortesia nem novo pedido para parar revoga. |
| `optInTerms` | lista padrão | Frases de volta da organização. |
| `humanTemplate` | `warn` | Reservado para o aviso no envio de modelo por pessoa (tela). |

Emergência: `CONTACT_OPTOUT_ENFORCE_DISABLED=1` e reiniciar os workers.

## Reverter
1. Por organização: `{"enforce": false}` em `contact.optOut`.
2. Emergência: variável acima.
3. Código: reverter o PR (a tabela fica sem leitor).
4. Banco: `DROP TABLE IF EXISTS "contact_proactive_optouts";` só depois do passo 3 (apaga registros legais; exporte antes).
