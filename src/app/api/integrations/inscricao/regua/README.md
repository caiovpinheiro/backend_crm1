# Integração — régua de comunicação da inscrição automática

O serviço de inscrição automática (painel EDUIT, aba da régua) lê, cria e edita
as automações e os modelos de WhatsApp que formam a régua: tag no negócio
→ modelo da Meta. Todas as rotas aceitam **só token de API** (`Authorization:
Bearer eduit_…`), pelo `withIntegrationsApi` (`src/lib/integrations-api.ts`).
Sessão recebe `401 bearer_required`. Em produção o Bearer só vale no processo
`APP_MODE=api-public` (`https://integrations.bwipo.com`).

O token age como o usuário que o criou (org e papel). ADMIN passa em tudo.

| Rota | Permissão |
|------|-----------|
| `GET  /api/integrations/inscricao/regua/automacoes?ids=a,b` | `automation:view` |
| `POST /api/integrations/inscricao/regua/automacoes` | `automation:create` |
| `PUT  /api/integrations/inscricao/regua/automacoes/:id` | `automation:edit` |
| `POST /api/integrations/inscricao/regua/automacoes/:id/estado` | `automation:edit` |
| `GET  /api/integrations/inscricao/regua/modelos?channelId=` | `template:view` |
| `POST /api/integrations/inscricao/regua/modelos` | `template:view` + (ADMIN/MANAGER ou `template:submit_meta`) |
| `POST /api/integrations/inscricao/regua/modelos/clonar` | `template:view` + (ADMIN/MANAGER ou `template:submit_meta`) |

`:id` e os `ids` aceitam o CUID ou o número da automação na organização.

## Automações

Forma fixa: gatilho `tag_added` (`triggerConfig.tagName`) → `send_whatsapp_template`
→ `finish`. A gravação passa por `createAutomation` / `updateAutomation`.

Corpo do `POST` e do `PUT`:

```json
{
  "nome": "Régua · Prova liberada",
  "descricao": "opcional",
  "tagName": "Prova liberada",
  "templateName": "multipla_com_link_da_prova_v2",
  "languageCode": "pt_BR",
  "components": [{ "type": "body", "parameters": [{ "type": "text", "text": "{{contact.name | first}}" }] }],
  "channelId": "<id do canal>",
  "ativa": false
}
```

- Canal: **um** entre `channelId`, `channelIds: [...]` ou `channelScope: "all"`.
  Os ids precisam ser canais WhatsApp Cloud API da org (`400 CANAL_INVALIDO`).
- `components` vai como está para o passo (componentes de envio da Meta, com as
  variáveis do crm1 que o executor interpola).
- `POST` cria desligada, a não ser que venha `ativa: true`.
- `PUT` sem `ativa` mantém o estado atual. Reaproveita os ids dos passos, então o
  histórico do `AutomationLog` continua no mesmo passo. Se o modelo é o mesmo,
  preserva o resto da config gravada pela tela (mídia do cabeçalho, timeouts).
- `PUT` numa automação fora desse formato devolve `409 FORMATO_NAO_REGUA`.
  Para trocar os passos mesmo assim: `"substituirPassos": true`.
- Automação que vai ficar **ativa** passa pela checagem de canal do toggle:
  com 2+ canais WhatsApp conectados, o passo precisa dizer o canal
  (`400 MISSING_CHANNEL_ON_FIRST_MESSAGE_STEP`).

`GET ?ids=` devolve, para cada id, `found`, `nome`, `ativa`, `triggerType`,
`triggerConfig`, `formatoRegua`, `passos` (tipo, `templateName`, `languageCode`,
`components`, canal) e `ultimoEnvio` (último `send_whatsapp_template` com
`SUCCESS` no `AutomationLog`: `executedAt`, `dealId`, `dealNumber`). Id de outra
org responde `found: false`.

`POST /:id/estado` com `{ "ativa": true|false }` define o estado (não inverte).
Repetir devolve `mudou: false`. Ligar valida gatilho e canal. Desligar nunca é
bloqueado. Cada mudança grava `AuditLog` (`source: integration:inscricao-regua`).
`propagacaoMaxMs`: até 10 s para parar de disparar, até 45 s para começar.

## Modelos

- `GET /modelos?channelId=` lista todos os modelos da WABA do canal (até 10
  páginas de 500): `name`, `status`, `language`, `category`, `components`,
  `rejected_reason`. Sem `channelId`, usa o canal Cloud API conectado mais recente.
- `POST /modelos` cria e envia para a aprovação da Meta. Mesmo corpo assistido da
  tela (`name`, `category`, `language`, `body`, `bodyExamples`, `headerFormat`
  `NONE`|`TEXT`, `headerText`, `headerExamples`, `footer`, `buttons`,
  `parameterFormat`, `channelId`). Cabeçalho de mídia não é aceito aqui: crie
  pela tela do crm1.
- `POST /modelos/clonar` com `{ sourceChannelId, targetChannelId, skipNames? }`
  copia os modelos entre WABAs. Cada modelo copiado entra em revisão na Meta.

Recusa da Meta volta como `502` com a mensagem (e `code`, `subcode`, `fbtraceId`
quando a Graph manda).
