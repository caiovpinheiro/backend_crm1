# Integração — anexos do negócio (boletim do ENEM)

O serviço de inscrição lê a foto ou o PDF que o candidato mandou no WhatsApp
(boletim do ENEM) para transcrever as notas. **Somente leitura**: não altera
`Message` nem nenhum caminho de escrita. Só **token de API** (`Authorization:
Bearer eduit_…`), pelo `withIntegrationsApi`; sessão recebe `401 bearer_required`.
A organização vem do token e entra em toda consulta.

| Rota | Permissões |
|------|------------|
| `GET /api/integrations/inscricao/negocios/:dealId/anexos?dias=7&limite=10` | `deal:view` + `conversation:view` |
| `GET /api/integrations/inscricao/negocios/:dealId/anexos/:messageId/arquivo` | `deal:view` + `conversation:view` |

`:dealId` aceita o CUID ou o número público do negócio na organização. Negócio
de outra organização responde `404`.

## Listar

Mensagens **recebidas** (`direction = "in"`, não privadas) das conversas do
contato do negócio, com mídia `image/jpeg|png|webp|gif` ou `application/pdf`,
dos últimos `dias` (1..30, padrão 7), mais novas primeiro, no máximo `limite`
(1..20, padrão 10). Fora da faixa: `400`.

```json
{
  "dealId": "…",
  "contatoId": "…",
  "anexos": [
    { "id": "<messageId>", "conversaId": "…", "recebidoEm": "2026-11-30T12:00:00.000Z",
      "mimeType": "image/jpeg", "nome": null, "tamanhoBytes": 123456 }
  ]
}
```

- `nome` é sempre `null`: `Message` não guarda o nome original do arquivo.
- `tamanhoBytes` é `null` se o storage não responder ao `stat`.
- O MIME sai da extensão do arquivo gravado (o webhook a escolhe pelo MIME
  recebido da Meta/Baileys). `bin`, áudio e vídeo ficam de fora.

## Baixar

Devolve os bytes com o `Content-Type` do anexo (`Content-Disposition:
attachment`, `nosniff`, `no-store`). `404` se a mensagem não for do contato do
negócio, não for recebida, não tiver mídia de MIME permitido ou o arquivo não
existir; `413` se passar de 15 MB.

**Origem dos bytes:** só o storage da própria organização
(`/api/storage/<org>/inbound-media/<arquivo>`), lido por `readStoredFile`
(`src/lib/storage/local.ts`, driver local ou S3). `mediaUrl` que não seja esse
caminho (outra org, outro bucket, URL externa, link da Meta) vale `404`: nenhuma
URL é seguida, então não há SSRF.

**Auditoria:** cada download grava um `AuditLog` (`entity: message_attachment`,
`action: download`, `entityId` = id da mensagem) com `metadata.source =
"integration:inscricao-anexos"`, `dealId`, `mimeType`, `sizeBytes` e o ator do
token. Sem nome, telefone nem conteúdo.

Código: `src/services/inscricao-anexos.ts`.

## Produtos do negócio (curso exato)

`GET /api/integrations/inscricao/negocios/:dealId/produtos` — permissões
`deal:view` + `product:view`, mesma autenticação (só token de API).

O card manda o curso como texto livre ("Educação Física"), que pode bater com
mais de um curso da loja (licenciatura, bacharelado, semipresencial). O produto
do negócio diz qual: o serviço de inscrição usa o nome, o SKU e o grau para achar
o curso certo. **Somente leitura** de `DealProduct`, `Product` e `CourseConfig`
da organização do token.

```json
{
  "dealId": "…",
  "produtos": [
    { "id": "<dealProductId>", "produtoId": "…", "nome": "Educação Física", "sku": "3276",
      "tipo": "COURSE", "ativo": true, "quantidade": 1, "adicionadoEm": "2026-12-09T11:00:00.000Z",
      "curso": { "nivel": "GRADUATION", "modalidade": "HYBRID", "grau": "Licenciatura", "semestre": 8 } }
  ]
}
```

- Ordem: a em que os produtos foram adicionados ao negócio.
- `curso` é `null` para produto sem configuração de curso; `grau` e `sku` vazios saem `null`.
- Negócio de outra organização ou inexistente: `404`. Sem produtos: `produtos: []`.

Código: `src/services/inscricao-produtos.ts`.

## Documentos dos campos do negócio (somente leitura)

O formulário do WhatsApp (Flow) grava o arquivo anexado (foto ou PDF, ex.: o
boletim do ENEM) num campo personalizado do tipo `DOCUMENT`, do negócio ou do
contato. O serviço de inscrição lê esses arquivos para extrair as notas.

`GET /api/integrations/inscricao/negocios/:dealId/documentos` — permissões
`deal:view` + `contact:view`.

```json
{
  "dealId": "cuid",
  "documentos": [
    {
      "id": "n-<campoId>-0",
      "origem": "negocio",
      "campo": { "id": "cuid", "nome": "enem_notas", "rotulo": "Enem Notas" },
      "nome": "boletim.pdf",
      "mimeType": "application/pdf",
      "tamanhoBytes": 2048
    }
  ]
}
```

`GET /api/integrations/inscricao/negocios/:dealId/documentos/:id/arquivo` — os
bytes do documento (`Content-Type` do arquivo).

- Só campos `DOCUMENT` do negócio (`n-…`) e do contato dele (`c-…`).
- Só arquivos do storage da própria organização, no bucket `inbound-media`, com
  MIME de imagem ou PDF. Nenhuma URL externa é seguida.
- Id desconhecido ou de outro negócio: `404`. Acima de 15 MB: `413`.
- Cada download grava um AuditLog (`integration:inscricao-documentos`), sem dado pessoal.

Código: `src/services/inscricao-documentos.ts`.
