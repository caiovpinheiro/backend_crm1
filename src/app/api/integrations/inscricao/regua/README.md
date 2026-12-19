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
| `POST /api/integrations/inscricao/regua/automacoes` | `automation:create` (+ `automation:publish` com `ativa: true`) |
| `PUT  /api/integrations/inscricao/regua/automacoes/:id` | `automation:edit` (+ `automation:publish` se `ativa` muda o estado) |
| `POST /api/integrations/inscricao/regua/automacoes/:id/estado` | `automation:edit` e `automation:publish` |
| `POST /api/integrations/inscricao/regua/unica` | `automation:create` |
| `GET  /api/integrations/inscricao/regua/unica/:id` | `automation:view` |
| `PUT  /api/integrations/inscricao/regua/unica/:id` | `automation:edit` |
| `POST /api/integrations/inscricao/regua/unica/:id/rotas/:chave/estado` | `automation:edit` e `automation:publish` |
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

## Régua única (uma automação para todas as tags)

Em vez de N automações (uma por tag), a régua única é **uma** automação `tag_added`
com o gatilho "Tag adicionada com vários caminhos" (`triggerConfig.tagRoutes`):

```
tag_added { tagRoutes: [{ id: "regua-<chave>", tagName, nextStepId }], reguaUnica: true }
  ├─ rota prova    → send_whatsapp_template (reguaChave: prova)    ─┐
  ├─ rota aprovado → send_whatsapp_template (reguaChave: aprovado) ─┼→ finish (compartilhado)
  └─ ...                                                           ─┘
```

- `reguaUnica: true` marca as automações gerenciadas por estas rotas.
- Rota **ligada** = entrada em `tagRoutes` com `nextStepId` apontando para o passo de
  modelo. Rota **desligada** = a mesma entrada **sem** `nextStepId` (o executor não roda
  nada para essa tag).
- Cada passo de modelo leva `reguaChave`, `nextStepId` (o `finish`) e `__hasExplicitEdges: true`.
- Ids dos passos: na criação o serviço gera os ids (UUID) antes de gravar e já os usa em
  `nextStepId` e `tagRoutes`. Na edição reaproveita o id do passo pela `chave` (o histórico
  do `AutomationLog` fica no mesmo passo) e o id do `finish`.
- O liga/desliga da automação inteira continua em `POST /automacoes/:id/estado`.

### Formato `condicao` (uma tag gatilho → Condição → um caminho por mensagem)

Com `"formato": "condicao"` e `"gatilho": { "tagName": "<tag gatilho>" }` (obrigatório) a
automação não usa `tagRoutes`: a escolha da mensagem é um passo **Condição**.

```
tag_added { tagName: <gatilho>, reguaUnica: true, formato: "condicao" }
  └─ condition { branches: [
         { id: "regua-<chave>", label: <tagName>, rules: [{ field: "deal.tags", op: "has_tag", value: <tagName> }], nextStepId },
         ... (na MESMA ORDEM de `rotas` do corpo: etapa mais avançada primeiro)
       ], elseStepId: <finish> }
       ├─ rota LIGADA    → nextStepId = passo de modelo ─┐
       └─ rota DESLIGADA → nextStepId = finish           ─┴→ finish (compartilhado)
```

- Passos, em ordem: `condition`, um `send_whatsapp_template` por rota (mesma config de hoje),
  `finish` (`nextStepId: "__none__"`).
- O executor usa o **primeiro** ramo que bate; por isso a rota desligada aponta para o `finish`
  (segura o ramo) em vez de ficar sem destino. Ramo sem `nextStepId` só para o fluxo.
- `deal.tags` com `has_tag`: o executor avalia a união das tags do contato e do negócio.
- Rota **ligada** = `branch.nextStepId === <passo de modelo da rota>`. O liga/desliga da rota
  (`/rotas/:chave/estado`) troca esse `nextStepId` entre o modelo e o `finish`, com as mesmas
  regras de ativar/desativar a automação.
- `PUT` com `formato: "condicao"` numa automação gerenciada em `tagRoutes` **converte** (sem
  `substituirPassos`): mantém os ids dos modelos pela `chave`, o estado ligada de cada rota e
  `active`. Ids da Condição e do `finish` também são reaproveitados nas edições seguintes.
- Sem `formato` o corpo continua no formato `tagRoutes` (compatibilidade).
- Ramos de rotas desligadas deixam o passo de modelo sem entrada; o auditor de automações
  pode avisar "inalcançável" para eles (igual às rotas desligadas do formato `tagRoutes`).

Corpo do `POST /unica` e do `PUT /unica/:id`:

```json
{
  "nome": "Régua · Inscrição",
  "descricao": "opcional",
  "channelId": "<id do canal>",
  "rotas": [
    { "chave": "prova", "tagName": "Prova liberada", "templateName": "link_prova",
      "languageCode": "pt_BR", "components": [], "ligada": true },
    { "chave": "aprovado", "tagName": "Aprovado", "templateName": "aviso_aprovado" }
  ]
}
```

- `chave`: `^[a-zA-Z][a-zA-Z0-9_]{0,40}$`, única (sem diferenciar maiúsculas). `tagName`:
  não vazio, único sem diferenciar maiúsculas. De 1 a 30 rotas. `templateName`, `components`
  e canal seguem as mesmas regras das automações da régua (`400 CANAL_INVALIDO`).
- `POST` cria **sempre desligada** (`active: false`, mesmo que o corpo traga `ativa`). `201 { automacao }`.
- `PUT` troca a lista de rotas: as ausentes do corpo saem junto com o passo. Rota sem
  `ligada` mantém o estado atual; rota nova nasce desligada. **Nunca muda `active`.** Se a
  automação está ativa, passa pela checagem de canal de cada passo de modelo
  (`400 MISSING_CHANNEL_ON_FIRST_MESSAGE_STEP`). Automação sem `reguaUnica` devolve
  `409 FORMATO_NAO_UNICA`, a não ser com `"substituirPassos": true`.
- `GET /unica/:id` (CUID ou número) devolve `{ automacao }`; `404 NOT_FOUND` também para id de outra org.

`automacao` (`ResumoUnica`): `automationId`, `number`, `nome`, `ativa`, `formatoUnica`,
`formato` (`"condicao"` | `"tagRoutes"`), `gatilho` (`{ tagName }` ou `null`),
`atualizadaEm` e `rotas[]` com `chave`, `tagName`, `ligada`, `stepId`, `templateName`,
`languageCode`, `components`, `channelId`, `channelScope`, `channelIds` e `ultimoEnvio`
(último `SUCCESS` do passo da rota: `executedAt`, `dealId`, `dealNumber`, ou `null`).

`POST /unica/:id/rotas/:chave/estado` com `{ "ligada": true|false }` **define** o estado da
rota (repetir devolve `mudou: false`):

- ligar numa automação desativada também a ativa (valida gatilho e canal);
- desligar a última rota ligada desativa a automação;
- chave desconhecida: `404 ROTA_NAO_ENCONTRADA`; automação fora do formato: `409 FORMATO_NAO_UNICA`;
- a escrita é condicional (`updatedAt` + `active`): chamadas simultâneas gravam uma vez;
- grava `AuditLog` (`source: integration:inscricao-regua`, `field: reguaRota`);
- resposta `{ chave, ligada, mudou, automacaoAtiva, propagacaoMaxMs }`: 45 s ao ligar, 10 s ao desligar.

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
