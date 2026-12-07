# Grade sob demanda + botões com ações na mensagem do produto

## Por quê
A grade curricular (`course_configs.gradeUrl`) hoje vai **automaticamente** junto com a
mensagem do produto sempre que o curso tem grade (`sidebar.tsx › handleSendCourseOffers`
anexa `gradeUrl` como mídia). A operação quer o contrário: a grade só sai quando o
**consultor** pede ou quando o **lead** pede, clicando num botão da mensagem do produto.
Aproveitando, a mensagem do produto passa a ter botões configuráveis com ações (mover fila,
iniciar automação, adicionar tag, adicionar nota), para o lead se autoatender ("Falar com
atendente" → fila X, etc.). Isso destrava a importação das 128 grades da Cruzeiro Comercial
(script `src/scripts/import-course-grades.ts`, mapa já validado), suspensa até esta entrega.

## Objetivos
1. **Grade fora do envio automático.** A mensagem do produto nunca anexa a grade sozinha.
2. **Botão "Enviar grade" no card do produto** (seção Produtos do negócio — pipeline, flow,
   lista e inbox, onde o `sidebar.tsx` aparece), logo abaixo do valor do item. Envia o PDF
   da grade daquele curso para a conversa do negócio. **Desabilitado** (com tooltip "Curso
   sem grade cadastrada") quando o curso não tem grade.
3. **Botões na mensagem do produto** (`ProductMessageTemplate`, tela "Mensagens" › "Editar
   mensagem"), fixos: o consultor não altera texto nem botões no envio.
   - "Ver grade curricular" vem **pré-incluído** em mensagens de curso e pode ser removido.
   - Demais botões: nome livre + lista de ações. Ações desta entrega: **mover fila**,
     **iniciar automação**, **adicionar tag**, **adicionar nota**.
   - Se o curso enviado **não tem grade**, o botão "Ver grade curricular" **é omitido** da
     mensagem (o WhatsApp não tem botão desabilitado); os demais saem normalmente.
4. Clique do lead num botão de mensagem de produto executa as ações daquele botão
   (e, no botão de grade, envia o PDF da grade daquele curso).

## Não-objetivos
- Outras ações (mover etapa, atribuir responsável, responder texto) — ficam para depois.
- Template aprovado pela Meta (envio fora da janela de 24 h).
- Botões em canais que não são API oficial da Meta (Baileys): nessa org os dois números são
  `META_CLOUD_API`. Em canal sem suporte, vale o fluxo atual (texto + imagem no campo do
  chat, sem botões e sem grade) — *call do builder*.
- Mudar o editor de botões das automações.

## Anti-objetivos (falha mesmo funcionando)
- A grade ir para o lead sem pedido de ninguém.
- Clique em "Ver grade" de um curso mandar a grade de **outro** curso (vários produtos no
  negócio, vários envios na conversa).
- Clique num botão de produto ser engolido por uma automação que está aguardando resposta,
  ou o contrário (clique de automação ser tratado como botão de produto).
- Mudar o comportamento de mensagens de produto **sem** botões (continuam indo para o campo
  do chat para o consultor revisar, como hoje).

## Restrições (WhatsApp Cloud API)
- Mensagem interativa de botões: até **3** botões, título até **20** caracteres, corpo até
  **1024** caracteres, `id` do botão até 256 caracteres; só dentro da janela de 24 h.
- Cabeçalho pode ser imagem (link público ou media id). Hoje `client.sendInteractiveButtons`
  só aceita cabeçalho de texto — ampliar para imagem. As imagens de produto ficam no storage
  autenticado (`/api/storage/...`): usar o mesmo caminho que o envio de imagem do inbox já
  usa para entregar mídia do storage à Meta (upload de mídia / link assinado).

## Abordagens
- **A — botões guardados na própria mensagem do produto (escolhida).** Coluna nova no
  template com a lista de botões e ações; o clique é reconhecido pelo `id` do botão e as ações
  rodam com as mesmas rotinas das automações. Tudo num lugar, fácil de alterar.
- B — cada botão gera uma automação escondida: reaproveita o motor, mas polui a lista de
  automações e divide a edição em duas telas. Descartada.
- C — template aprovado pela Meta com botões: funciona fora das 24 h, mas exige aprovação a
  cada mudança e não comporta os valores por curso. Descartada.

## Desenho (decidido com o usuário)
### Dados
- `ProductMessageTemplate.buttons Json @default("[]")` — lista ordenada (máx. 3):
  ```
  { id: string (cuid, estável), label: string (≤20), kind: "grade" | "custom",
    actions: Array<
      | { type: "move_queue"; departmentId: string }
      | { type: "start_automation"; automationId: string }   // só automações ativas com gatilho manual (decidido com o usuário)
      | { type: "add_tag"; tagId: string }
      | { type: "add_note"; text: string } > }
  ```
  `kind: "grade"` não tem ações configuráveis (a ação é enviar a grade). No máximo um botão
  `grade` por template. Novo template de curso nasce com `[{ kind: "grade", label: "Ver grade
  curricular" }]`; templates existentes não ganham o botão sozinhos (migração só cria a coluna)
  — *call do builder: ver "Deixado ao builder"*.
- Validação no PUT do template: ≤3 botões, label 1–20 chars sem repetição, ações com ids que
  pertencem à org (fila, automação, tag), nota não vazia.

### Envio da mensagem do produto (sidebar)
- Template **sem botões** → comportamento atual (texto + imagem no campo do chat), mas
  **sem** anexar a grade.
- Template **com botões** → envio direto, sem passar pelo campo do chat: endpoint novo
  (`POST /api/deals/:id/product-message` `{ productId, unitPrice, discount, quantity }` — o
  card do negócio não conhece a conversa; a rota resolve a conversa do negócio como
  `/api/deals/:id/messages` já faz) que renderiza o texto como hoje (`resolveProductMessage`), monta a mensagem
  interativa (cabeçalho = imagem do produto, quando houver; corpo = texto; botões =
  template, sem o de grade se o curso não tem grade), envia pelo canal da conversa e grava a
  mensagem na conversa como as demais saídas. O botão "Enviar produto" na UI pede
  confirmação curta ("Enviar mensagem com botões para o lead?") porque não há revisão no chat.
- Sem conversa de WhatsApp aberta no negócio, ou fora da janela de 24 h: o envio é
  bloqueado com a mesma mensagem de erro que o chat já mostra hoje fora da janela (nenhuma
  mensagem livre sai nesse caso, com ou sem botões) — *call do builder*.
- `id` de cada botão enviado: `pm:<buttonId>:<productId>:<dealId>` — identifica o botão, o
  curso e o negócio daquele envio (resolve vários cursos e vários negócios abertos do mesmo
  contato; cabe nos 256 caracteres) — *call do builder*.
- Variável `{{grade}}` no texto: hoje vira a URL interna do storage (inútil para o lead).
  Passa a renderizar vazio e sai da lista de variáveis do editor.

### Botão "Enviar grade" (consultor)
- Abaixo do valor do item na lista de produtos do `sidebar.tsx`. Envia o PDF da grade
  (`gradeUrl`, nome `gradeFileName`, `gradeMime`) para a conversa do negócio pelo mesmo
  caminho de anexo do campo do chat (o consultor vê e confirma o envio, como hoje faz com a
  mídia do produto). Desabilitado com tooltip quando o curso não tem grade ou o produto não
  é curso.

### Clique do lead
- No webhook da Meta (`meta-webhook/handler.ts`), antes do atendimento por IA
  (`ensureInboundAiAttendance`) e do roteamento para automações: se `interactiveButtonId`
  começa com `pm:`, tratar como botão de produto — **não** aciona o agente de IA nem
  automações que aguardam resposta; só as ações do botão rodam. Caso contrário, fluxo atual
  intacto. (Decidido com o usuário.)
- O clique continua sendo gravado e exibido como mensagem recebida normal no inbox (conta
  como não lida, gera notificação), para o consultor ver a interação. (Decidido com o
  usuário.)
- Resolver o template que tem o `buttonId` (busca na org). Botão não encontrado (removido
  depois do envio) → só registra o clique, sem ações.
- `kind: "grade"` → envia o PDF da grade **do `productId` do id**; se o curso não tiver mais
  grade, envia texto curto "No momento a grade deste curso não está disponível."
- `custom` → executa as ações em ordem com as rotinas das automações
  (`transfer_department`, disparo manual de automação pelo mesmo caminho de
  `/api/automations/[id]/run`, com a mesma proteção contra laço, `add_tag`,
  `create_conversation_note`), no contexto da conversa/contato e do negócio do `dealId` do
  botão (se esse negócio não existir mais: o negócio aberto mais recente do contato), como
  ator Sistema. Falha numa ação é registrada e não impede as seguintes.
- Registra na timeline/feed do negócio: "Lead clicou em <botão> (<produto>)".

### Editor (tela Mensagens › Editar mensagem)
- Seção "Botões" abaixo do texto, no mesmo visual do editor de botões das automações:
  adicionar (até 3), renomear, reordenar, remover; por botão personalizado, lista de ações
  com seletor de fila/automação/tag e campo de nota. O seletor de automação lista só as
  automações ativas com gatilho manual. Prévia mostra os botões sob o texto.
- Contador de caracteres do corpo (1024) quando há botões.

## Deixado ao builder
- Onde exatamente reaproveitar as ações (extrair funções das automações vs. chamar o
  executor com um passo sintético) — desde que o efeito seja o mesmo das automações.
- Templates existentes: sugerido **não** incluir o botão de grade automaticamente; o
  usuário adiciona pela tela (evita mudar mensagens em uso sem aviso).
- Formato do registro na timeline e de logs.
- Testes: unitários do parse/validação dos botões, do roteamento `pm:` no webhook (inclusive
  automação aguardando resposta), do omitir grade sem arquivo, e do envio sem anexar grade.

## Ordem de entrega
1. Grade fora do envio automático + botão "Enviar grade" no card (pequeno; libera a
   importação das grades).
2. Botões com ações na mensagem do produto.

## Revisão do texto antes do envio (ajuste de 30/11/2026, decidido com o usuário)
O envio direto (só com "Enviar mensagem com botões para o lead?") tirou do consultor a
edição do texto. O certo: o consultor **edita o texto**, mas **nunca os botões**.
- "Enviar produto" abre a **janela de revisão**: texto preenchido e editável (contador de
  1024), imagem do produto, botões com cadeado (só visualização) e prévia do WhatsApp.
  Vários produtos → uma janela por produto; cancelar um não impede os outros.
- `POST /api/deals/:id/product-message` ganha `preview: true` (devolve texto, imagem e
  rótulos dos botões, sem enviar nem abrir conversa) e `text` (texto revisado, 1–1024; vazio
  ou acima do limite → 400). Os botões são sempre os do template: o corpo da requisição não
  consegue alterá-los.
- Canal sem botões (`sent:false`) → o texto revisado vai para o campo do chat, como antes.

