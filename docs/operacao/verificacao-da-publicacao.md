# Verificação automatizada da publicação

Ferramenta somente leitura para conferir uma publicação de produção em quatro momentos: linha de base (antes), 30 minutos depois, 24 horas depois e depois de um rollback. Ela não publica, não reinicia, não escreve no banco e não envia mensagem.

Código: `scripts/ops/release/`. Consultas: `scripts/ops/release/consultas/M01` a `M11` (cada `.sql` tem no cabeçalho o significado, o limiar e a nota de privacidade).

## Garantias

- Banco: só `psql "service=crm_leitura"`, dentro de `BEGIN READ ONLY`. O executor recusa rodar (status 3, sem executar consulta alguma) se o serviço não for `crm_leitura`, se o usuário não for de leitura, se `default_transaction_read_only` não estiver ligado, se for superusuário ou se tiver permissão de escrita em tabela.
- Cada SQL passa por um lint antes de rodar: só `SELECT`/`WITH`, uma instrução, nenhuma coluna proibida (conteúdo de mensagem, `automation_logs.message`/`payload`, textos de `ai_simple_turn_logs`, `waJid`, nome, telefone, e-mail, CPF, comentários livres). `sendError` só entra em `LIKE` com prefixo constante; `error` (código do turno da IA) só em `IS [NOT] NULL` ou em `IN` / `NOT IN` com lista constante de códigos (nunca o valor, nunca `=`, `LIKE` ou subconsulta).
- Rede: só `GET` em `https://api.bwipo.com/api/health` e `https://bwipo.com/api/app-revision` (públicos, sem token).
- Saída: contagens, nomes de empresa, marcas md5 de 6 caracteres (agente e canal) e estados. Nunca conteúdo de mensagem nem dado pessoal.

## Como rodar

Pré-requisitos: `psql` com o serviço `crm_leitura` no `~/.pg_service.conf`, Node e as dependências do repositório (`npm ci`). Cada rodada leva cerca de 1 minuto.

```bash
# 1. Linha de base (antes de publicar; repita 2 ou 3 vezes em horários próximos ao da janela)
scripts/ops/release/verificar-publicacao.sh linha-de-base <SHA em produção> <SHA do frontend>

# 2. Depois da publicação (aos 10, 20 e 30 min; o veredito "seguir" só sai com 30 min completos)
scripts/ops/release/verificar-publicacao.sh pos-30min <SHA publicado> <SHA do frontend> 2026-12-15T10:00:00Z

# 3. 24 horas depois
scripts/ops/release/verificar-publicacao.sh pos-24h <SHA publicado> <SHA do frontend> 2026-12-15T10:00:00Z

# 4. Depois de um rollback (o momento é o do rollback; o SHA é o de destino)
scripts/ops/release/verificar-publicacao.sh pos-rollback <SHA de destino> <SHA do frontend> 2026-12-15T10:20:00Z
```

O momento da publicação é o horário (UTC) em que o workflow `promote-production.yml` terminou, do resumo do run. Os serviços da primeira rodada sobem antes disso: por isso o boot declarado é comparado com o INÍCIO da publicação (`--inicio-publicacao`, o horário em que o workflow começou; sem ele vale o momento da publicação) menos uma tolerância (`--tolerancia-boot-min`, padrão proposto de 10 min). O frontend não muda numa publicação só de backend: informe o SHA que está em produção. A linha de base mais recente da pasta de saída é usada para comparar (`BASELINE=arquivo.json` força outra). Use `SAIDA_DIR` para escolher a pasta dos relatórios (`.md` e `.json`).

Chamada direta, com todas as opções: `npx tsx scripts/ops/release/verificar-publicacao.ts --modo ... --sha ... --sha-frontend ... [--publicado-em ...] [--baseline ...] [--declaracoes-versao ...] [--inicio-publicacao ...] [--tolerancia-boot-min 10] [--margem-relogio-min 2] [--confirmar-apos-s 120] [--observacao-inicio AAAA-MM-DD] [--gatilhos-metricas observacao|rollback-por-metrica] --saida-md ... --saida-json ...`. No atalho `.sh`: `INICIO_PUBLICACAO`, `TOLERANCIA_BOOT_MIN`, `MARGEM_RELOGIO_MIN`, `CONFIRMAR_APOS_S`, `GATILHOS_METRICAS`. **Toda data digitada (`--publicado-em`, `--inicio-publicacao`) precisa de fuso explícito (`Z` ou `±hh:mm`)**: sem fuso a ferramenta recusa (status 3), porque o mesmo texto valeria instantes diferentes conforme o fuso da máquina.

Calibração dos limites (somente leitura, só no fim da observação): `npx tsx scripts/ops/release/verificar-publicacao.ts --modo calibracao [--dias 14] [--saida-md cal.md]`. Repete as regras de falha de envio (M3) e de erro da IA (M5) sobre os últimos N dias (1 a 60) em janelas fixas de 30 min e imprime, por empresa e por dia, quantos alarmes cada regra teria dado (atendimento, campanhas e modelos, falha do provedor, regressão da aplicação). Mesmas proteções (conexão de leitura, lint). Aproximações: base de M3 = taxa do período inteiro, não os 7 dias anteriores; sem a regra de queda de turnos; erro da IA por agente. **A contagem é do alarme de LINHA (cada janela de 30 min isolada), não do alarme sustentado por 60 min que gera o alarme humano (G5) nem da confirmação de G3; por isso ela superestima os alarmes humanos que o dia a dia teria dado.** Use os números como teto.

Status de saída: `0` seguir, `1` observar, `2` voltar, `3` uso inválido ou conexão recusada.

### O que cada modo roda

| Modo | Consultas | Janela | Observação |
|---|---|---|---|
| linha-de-base | M1 a M11 | 30 min (M1 a M6) e 24 h (M7 a M11) | Grava os números de antes. M6 e M11 viram "referência". O veredito não autoriza publicar. |
| pos-30min | M1 a M6 | 30 min | Com menos de 30 min decorridos a janela ainda cobre o período anterior: o veredito não passa de "observar". |
| pos-24h | M1 a M11 | 30 min e 24 h | Repete M1 a M6 como conferência pontual. |
| pos-rollback | M1 a M6 e M11 | 30 min | M6 vira referência (o #407 saiu), a menos que se informe `--rollback-mantem-407 sim` (alvo f1f7a94a, 65a98635 ou 003c4427): aí M6 deve ser 0. M6 como referência NÃO prova a volta; confira pelo GIT_SHA. Com a janela parcial, alarme é rebaixado a atenção e o gatilho fica pendente: repita depois de 30 min. |

Todos os modos também verificam saúde HTTP, revisão do frontend, sinal de vida dos workers e declaração de versão por serviço.

## Política de rollback e alarmes (aprovada pelo dono em 11/12/2026)

> Rollback automático apenas para falhas técnicas inequívocas de publicação, com confirmação suficiente para evitar falsos positivos por falhas transitórias de monitoramento.

> Erros de IA e falhas de envio ficam inicialmente como alarmes para avaliação humana, com 14 dias de observação antes de fixarmos limites definitivos. Separe campanhas de atendimento e diferencie falhas de provedor de regressões da aplicação.

Em termos da ferramenta:

- **Princípio para dar VOLTAR (decisão da direção, quarta reconferência):** **prova declarada por pessoa não é prova inequívoca.** A ferramenta só dá "voltar" com prova **MEDIDA por ela mesma, datada, posterior ao início da publicação (menos a tolerância), atribuível à publicação e repetida na segunda leitura**. Nada que venha do arquivo de declarações (versão diferente, ciclo de quedas, saúde) produz "voltar": produz "observar" com **ALARME EM DESTAQUE** dizendo o que foi declarado, para qual serviço, e que a decisão é de uma pessoa. Qualquer dúvida sobre data, origem ou causa (dado antigo, sem data, data no futuro, sem fuso, dependência externa que a ferramenta não consegue conferir, arquivo que pode ser de outra publicação ou digitado errado) é "sem prova": OBSERVAR. Nunca SEGUIR com leitura que falhou ou serviço ruim.
- **O que dá VOLTAR (só isto), lista final:** ver a "Tabela final de caminhos que dão VOLTAR" abaixo. São dois, ambos de prova medida e **confirmados em duas leituras**: (1) **fila do webhook da Meta parada**: 100 ou mais eventos **com organização** recebidos depois do limite sem processar há mais de 15 min, nenhum processado entre os recebidos (com organização) nos últimos 20 min, havendo recebidos maduros, e a API saudável na mesma leitura; (2) **saúde**: `/api/health` `degraded` por banco apenas (só quando a resposta identifica a dependência) e a ferramenta alcançando o banco na mesma leitura (hoje inalcançável com a resposta pública: ver pendência iii). Nada além destes dois dá VOLTAR (fora o modo antigo explícito das métricas). A prova medida de **versão** e de **sinal de vida por serviço** virá do registro de sinal de vida da frente #423 (EVOLUÇÃO PREVISTA, não implementada aqui): quando existir, ela entra como um provedor medido e só então versão e ciclo de quedas poderão voltar a ser caminhos de "voltar".
- **Confirmação:** se a primeira leitura indicar falha técnica, a ferramenta espera `--confirmar-apos-s` segundos (padrão proposto: 120; aceita de 10 a 1800) e repete a leitura dos serviços. Só dá VOLTAR se a segunda leitura repetir a MESMA falha no MESMO serviço (mesmo domínio: sinal de vida ou saúde). Segunda leitura sem a falha, com falha de monitoramento ou com falha em outro serviço: não confirma, veredito OBSERVAR, e o relatório mostra a seção de confirmação. A linha de base não repete a leitura. O arquivo de declarações não entra na confirmação: ele nunca produz falha técnica, então reler o arquivo (que devolve sempre o mesmo texto digitado) não seria uma segunda prova.
- **O que nunca dá VOLTAR (nem SEGUIR):** falha de monitoramento: timeout, erro de rede, HTTP 502, 504 ou 503 sem JSON de saúde, corpo ilegível, status desconhecido, consulta com erro ou sem permissão. Vira "não verificável" (ou ERRO da consulta) e o veredito é OBSERVAR. Se a API não pôde ser lida, o relatório traz o alarme destacado **"API não respondeu: verificar agora"** no topo e nos motivos (também na linha de base). Uma API realmente fora do ar nunca dá SEGUIR. A declaração de saúde não cobre essa falha (ver abaixo).
- **Também nunca dá VOLTAR (alarme para uma pessoa ou "sem prova", OBSERVAR):** `/api/health` `draining` (parada graciosa: alarme destacado) e `degraded` por Redis ou sem causa identificada (alarme destacado "API degradada: dependência externa; voltar a publicação pode não resolver"; a resposta pública só diz `degraded`, sem a dependência); fila da Meta com 100 ou mais atrasados ANTIGOS (anteriores ao limite, possíveis órfãos de uma queda anterior) ou com o worker processando (alarme destacado "eventos da Meta sem processar: podem ser órfãos de uma queda anterior"); **eventos da Meta SEM organização** (a API responde 503 sem enfileirar; contagem à parte, só informativa, com alarme para pessoa a partir de 50, PROPOSTO); fila da Meta parada com a API degradada ou ilegível na mesma leitura (Redis fora derruba os dois); zero atividade de worker sozinho (provedor de IA fora, IA desligada pelo interruptor geral e 20 min sem eventos da Meta também zeram a atividade); **saídas do robô pendentes há mais de 5 min no `worker-whatsapp` (20 ou mais, com ou sem saída recente): ALARME DESTACADO** com as duas causas possíveis, consumidor parado ou envio retido pelo freio de envio proativo (a contagem não as distingue; o papel de leitura não lê `organization_settings`, então não dá para descontar as empresas com o freio ligado); revisão do frontend diferente (decisão sobre o frontend, não rollback do backend); SHA esperado (`--sha`) inválido. **E, por decisão da direção, TUDO que vem do arquivo de declarações:** SHA declarado diferente do esperado (com ou sem data, com um caractere trocado, de outro serviço colado ou com o SHA esperado digitado errado), ciclo de quedas declarado (em qualquer serviço, com qualquer data, com a API ok ou não, já existente na linha de base ou não), SHA declarado inválido, `bootEm` ausente, ilegível, sem fuso, inexistente no calendário, no futuro ou anterior ao limite. Todos saem como **alarme em destaque** (lista abaixo).
- **Gatilhos por métrica (G1 a G5):** nenhum dá VOLTAR no período de observação. Cada um vira ALARME PARA DECISÃO DE UMA PESSOA: o veredito é OBSERVAR e o relatório traz a seção "Alarmes para decisão de uma pessoa" com cada alarme, o número medido, a base e o alvo de rollback sugerido caso a pessoa decida voltar (alvos da tabela abaixo). O modo é explícito: `--gatilhos-metricas observacao` (padrão). A volta ao comportamento antigo exige `--gatilhos-metricas rollback-por-metrica`, que aparece em destaque no relatório ("MODO ANTIGO") e no motivo do veredito.
- **Período de observação:** 14 dias a partir de `--observacao-inicio` (padrão 2026-12-11, fim 2026-12-25). Os limites marcados PROPOSTO são revistos ao fim dele, com a ajuda do modo `calibracao`.

## Como ler o veredito

| Veredito | Significa | O que fazer |
|---|---|---|
| **SEGUIR** | Nenhum alarme, atenção, janela parcial, gatilho pendente nem versão sem prova de QUALQUER dos 11 serviços (o aceite do webhook não prova que o contêiner subiu). | Registrar e seguir para o próximo marco. |
| **OBSERVAR** | Há atenção, alarme (inclusive os de métrica G1 a G5, que são alarmes para decisão humana), consulta com erro ou não verificável, falha de monitoramento, falha técnica não confirmada, janela parcial, gatilho pendente ou versão sem prova de qualquer serviço. | Ler as seções "Motivos" e "Alarmes para decisão de uma pessoa", resolver cada item, repetir a verificação. Uma pessoa decide se volta. |
| **VOLTAR** | Falha técnica inequívoca de publicação, com prova MEDIDA pela ferramenta, confirmada em duas leituras (acima). Nunca por declaração de pessoa. No modo antigo explícito, também gatilho por métrica atingido. | Seguir o alvo do motivo (a versão anterior da linha de base). O rollback é decisão e ação do dono. |

Estados de cada verificação: `ok`, `atenção`, `ALARME`, `referência` (valor registrado sem julgamento), `não verificável` (sem permissão ou sem sinal: nunca vira ok), `ERRO` (a consulta falhou: nunca vira ok) e `n/a` (não faz parte do modo).

Para cada serviço o relatório diz "vivo", "sem atividade" ou "não verificável". Sinal direto (webhook da Meta, saída do robô, automações) sem atividade em 20 min é "sem atividade" (ALARME para uma pessoa, sem segunda leitura); só vira falha técnica quando há prova de fila parada do webhook da Meta (acima). No `worker-whatsapp`, saídas pendentes antigas são alarme destacado para pessoa, nunca falha técnica: conferir no painel/log se o consumidor está de pé e se alguma empresa está com o freio de envio proativo ligado (`docs/runbook-kill-switch-proativo.md`); envio retido pelo freio é intencional (a linha fica `pending` por até 24 h) e sai sozinho quando o freio for retirado. Sinal indireto (campanhas, distribuição, ETL) com atividade é "vivo"; sem atividade fica "não verificável", porque não prova parada. Workers sem permissão de leitura (`worker-leads`, `worker-baileys`) ficam "não verificável" de forma permanente. Reiniciar um contêiner não prova que a imagem mudou: a versão de `worker-campaigns` e `worker-distribution` (reinício manual no Easypanel) só se prova pela linha `[entrypoint] build: GIT_SHA=` do log de boot ou por declaração, e sem essa prova o veredito não passa de "observar".

### Declaração de versão por serviço (ponto de extensão)

Arquivo JSON conferido à mão, passado em `--declaracoes-versao` (ou `DECLARACOES=...` no atalho):

```json
{ "worker-campaigns": { "sha": "abcf6a06", "fonte": "log de boot, conferido em 15/12 10:12" },
  "worker-distribution": { "sha": "abcf6a06", "fonte": "log de boot" } }
```

Declaração de saúde (opcional, por serviço): a versão provada não prova que o contêiner ficou de pé. **Só vale para serviço SEM medição possível** (api-public, crm-mcp, worker-leads, worker-baileys, ou worker de sinal indireto sem atividade), e o relatório marca "declarada por pessoa, não medida". O veredito só passa de OBSERVAR para esses serviços com `"saude": "ok"` e `"bootEm"` (hora do boot no log, ISO 8601 com fuso, não anterior ao início da publicação menos a tolerância nem no futuro). **A declaração nunca troca uma medição por ok:** nem uma medição boa, nem ruim, nem uma leitura que falhou (API sem resposta, frontend ilegível, consulta com erro ou sem permissão em worker com sinal de vida).

Declaração de versão: o `sha` precisa ser hexadecimal de 8 a 40 caracteres; fora disso (digitação, 7 caracteres) é "não verificável", não falha. **SHA válido e diferente do esperado NÃO dá VOLTAR, com ou sem `bootEm`:** é alarme em destaque ("versão DECLARADA por pessoa em <serviço> difere da esperada: declarou X, esperado Y ... a decisão é de uma pessoa") e o veredito é OBSERVAR. Motivo (FATO, reproduzido em sonda na quarta reconferência): o SHA esperado ou o declarado, digitado ou colado errado (hexadecimal válido, um caractere trocado, SHA de outro serviço), é indistinguível de uma versão antiga de fato, e a releitura do arquivo devolve o mesmo texto. Com `bootEm` legível, com fuso, não no futuro e posterior ao limite o item fica "ALARME"; sem data (arquivo antigo é indistinguível de serviço que não atualizou) ou sem momento da publicação, fica "não verificável"; nos dois casos com o alarme em destaque. O `bootEm` é comparado com o INÍCIO da publicação (`--inicio-publicacao`) menos `--tolerancia-boot-min` (padrão proposto: 10 min; sem o início vale o momento da publicação, que é o fim do workflow). Boot anterior ao limite (o serviço não reiniciou depois da publicação, ou a hora foi digitada errada), `bootEm` presente e ilegível, sem fuso (`Z` ou `±hh:mm`), inexistente no calendário (por exemplo `2026-11-45`) ou no futuro (depois do "agora" do banco mais `--margem-relogio-min`, padrão 2) é "sem prova de reinício depois da publicação": não verificável, OBSERVAR, com alarme em destaque. Uma única função de leitura de data (`lerInstante` e `lerDataDeEvidencia` em `servicos.ts`) serve a versão, o ciclo de quedas, a declaração de saúde e as datas digitadas na linha de comando; ela nunca usa o fuso da máquina. SHA igual ao esperado, sem `bootEm`, continua valendo como versão provada (declarada por pessoa). SHA ESPERADO (`--sha`) inválido não prova nada (não verificável). **Serviço SEM declaração nenhuma** continua sendo pendência rotineira (sem alarme em destaque): é a ausência do arquivo, não uma declaração com problema.

Ciclo de quedas declarado (`"saude": "ciclo_de_quedas"`): **nunca dá VOLTAR.** Em qualquer serviço (inclusive chave fora do backend, como `frontend`), com qualquer data (posterior ao limite, anterior, ausente, ilegível, sem fuso, no futuro), na linha de base ou depois da publicação, com a API ok ou não: o item vira "ALARME" e sai alarme em destaque ("ciclo de quedas DECLARADO por pessoa em <serviço> ... a decisão é de uma pessoa"). Motivo (FATO, sondas da quarta reconferência): serviço que reinicia durante manutenção do Redis entra em ciclo sem culpa da publicação, e um ciclo que já existia antes da publicação sempre tem o último boot recente. O alarme diz quando a evidência é anterior ao limite ou sem prova de data e, se a linha de base já trazia o ciclo declarado no mesmo serviço (`--baseline`), que ele "já constava na linha de base (anterior à publicação)". Não troca nem esconde um alarme medido do mesmo serviço: os dois alarmes em destaque aparecem. Uma chave digitada errada, sem leitura correspondente, não é lida.

```json
{ "api-public": { "sha": "abcf6a06", "fonte": "log de boot e painel, 15/12 10:14", "saude": "ok", "bootEm": "2026-12-15T10:09:00Z" } }
```

**Evolução prevista (frente #423, não implementada aqui):** o registro de sinal de vida da frente de integridade das publicações trará a prova MEDIDA de versão e de sinal de vida por serviço. Quando existir, implemente um `ProvedorVersao` (`servicos.ts`) medido e passe-o ao executor no lugar do arquivo; só então versão e ciclo de quedas poderão ser reavaliados como caminhos de "voltar" (com a mesma exigência: medida, datada, posterior à publicação, atribuível e repetida na segunda leitura).

## Critérios objetivos de sucesso

Todos, no modo `pos-30min` com 30 min completos e depois no `pos-24h`:

| Critério | Sucesso |
|---|---|
| M1 envio bloqueado por falta de canal | 0 em todas as orgs |
| M2 automações com falha | abaixo de 2x a base da janela (ou menos de 5) |
| M3 falha de envio | atendimento: até 1,5x a base da empresa e abaixo do piso de falhas; campanhas e modelos: informativo |
| M4 volume | queda abaixo de 25% em org grande, entrada e saída |
| M5 IA | erro da IA (provedor e aplicação, sem contar o previsto como `limit_turns`) até 0,5% por classe; total de turnos com queda abaixo de 30%; conferência até 60% do limite |
| M6 status de outra org | 0 |
| M7 retentativa retida (24 h) | até 5 por dia |
| M8 conferência (24 h) | até 20 por dia; SAC da EaD (agente 149c50) até 33,9% de transferência com mais de 1.000 turnos |
| M9 degradação (24 h) | `rewrite_timeout` até 2% dos turnos |
| M10 eco de dado pessoal | informativo |
| M11 órfãs no SAC | até 1,2x a linha de base |
| Serviços | API `ok`; revisão do frontend confere; nenhum worker com sinal direto sem atividade; fila do webhook sem atraso; versões dos workers de reinício manual provadas |
| Amostra humana (manual, 24 h) | menos de 3 transferências indevidas em 10 |

## Alarmes por métrica e alvo sugerido de rollback (G1 a G5)

Atingidos, viram "Alarmes para decisão de uma pessoa" (veredito OBSERVAR). O alvo só vale se a pessoa decidir voltar. A fonte é a seção 5 da análise da publicação conjunta (`fase0_publicacao_2026-12-11/analise_publicacao_conjunta.md`), ajustada à política de 11/12/2026.

| Gatilho | Condição | Alvo sugerido |
|---|---|---|
| G1 | M1: 10 ou mais bloqueios em 30 min em qualquer org (somando canais), ou qualquer bloqueio no canal marca 882c37 da Cruzeiro EaD (SAC); ou, pelo caminho de automação (indicador indireto em M2): 10 ou mais falhas de passo de envio de WhatsApp em 30 min e mais de 5x a base da org | Voltar a `f4fd2c96` (ou a `003c4427`, que mantém a #404, se só a #405 causar o bloqueio). Correção preferida: completar a credencial do canal. `META_ENV_FALLBACK_ORG_IDS=*` não é a solução preferida (compromete o isolamento entre orgs) e só com ordem expressa do dono |
| G2 | M4: entrada com queda acima de 50% na janela (30 min; ampliável com `--janela-m4`) numa org grande (semana passada com 200 ou mais mensagens na janela), fora de feriado. Sem amostra: NÃO AVALIÁVEL | Voltar a `f4fd2c96` |
| G3 | M5, erro da IA por código, separado em **falha do provedor** e **regressão da aplicação** (cada uma: acima de 1% com 5 ou mais turnos com erro em 30 min num agente); ou queda do total de turnos acima de 50% contra a semana passada em 30 min (base de 100 ou mais) E em 60 min (base de 200 ou mais), com 60 min decorridos | Voltar a `65a98635`. Para falha do provedor o relatório avisa que voltar provavelmente não resolve (HIPÓTESE: as 2 ocorrências de 7 min da base medida foram anteriores a qualquer publicação) |
| G4 | M8: mais de 40 transferências da conferência por dia em um agente, ou transferência do SAC da EaD acima de 38% com mais de 1.000 turnos; ou 3 ou mais indevidas em 10 na amostra humana (manual) | Voltar a `f1f7a94a` |
| G5 | M3, falha de envio sustentada por 1 h (60 min decorridos), separada em **atendimento** (messageType diferente de `template`: 8 ou mais falhas em 30 min, 20 ou mais envios e mais de 2x a base de atendimento) e **campanhas e modelos** (`template`: só com desvio grande, mais de 3x a base de modelos, 50 ou mais falhas e 100 ou mais envios); o total de 60 min usa o mínimo de envios da própria categoria (20 no atendimento, 100 em campanhas e modelos) | Voltar a `f4fd2c96` |

Um alarme cuja janela ainda não completou fica "pendente" e o veredito é "observar": repita a verificação.

### Erro da IA: classificação por código (M5)

A coluna `error` de `ai_simple_turn_logs` só guarda um código de uma lista fechada, definida em `src/services/ai-v2/turn-error.ts` (`CODE_RE`, linha 14). A consulta M5 só compara a coluna com listas constantes e conta; o valor nunca é lido nem impresso.

| Classe | Códigos | Origem no código | Alarme |
|---|---|---|---|
| Previsto | `limit_tokens`, `limit_turns`, `limit_tools` | `isLimitTurnError`, `turn-error.ts:16-19`: "o motor parou de propósito, não houve defeito" | Fora do alarme (só contado) |
| Provedor | `llm_timeout`, `llm_error`, `rewrite_timeout`, `rewrite_error` | `classifyLlmError`, `turn-error.ts:31-38`; `llm.ts:513` para o rewrite | "Falha do provedor" |
| Ignorado | `engine_no_v2_agent`, `engine_config_invalid`, `engine_agent_inactive`, `engine_no_contact`, `engine_ai_disabled`, `engine_phone_not_allowed`, `engine_conversation_not_found` (os `engine_*` de `engineCode`, menos `engine_no_response`) | `isSkipTurnError`, `turn-error.ts:21-24` e `engineCode`, `turn-error.ts:118-129`; o motor também os pula em `audit.ts:166`, `actions-report.ts:283`, `feedback-extract.ts:184` | Fora do alarme (só contado): IA desligada pelo interruptor geral, telefone fora da lista de teste e agente inativo não são defeito |
| Aplicação | todos os demais códigos da lista (`kb_error`, `send_failed`, `handoff_failed`, `media_failed`, `turn_resumed`, `engine_no_response`, `tool_error:*`) e qualquer valor fora da lista ("outros (aplicação)") | `turn-error.ts:14` | "Regressão da aplicação" |

Testes comparam LISTA A LISTA (previsto, provedor, ignorado e a exclusão da aplicação) entre as constantes de `regras.ts`, a consulta M5, a calibração e o `turn-error.ts`: tirar um código de uma lista quebra o teste. O código do erro só é gravado desde o PR #390 (10/12/2026); antes disso a coluna não distingue. Limite: um `engine_*` novo, fora da lista fixa, conta como aplicação até entrar em `CODIGOS_ERRO_IGNORADO` (o lint proíbe `LIKE`).

### Falha de envio: atendimento e campanhas e modelos (M3)

FATO (produção, 30 dias, medido pela direção): 96% das falhas de envio são de `template` (taxa de falha própria de 9,5%); sem template, por meia hora em todas as empresas somadas: mediana 0, 90% até 2, 95% até 3, 99% até 7, máximo 39. A regra antiga (2x a base de 7 dias, sustentada em 60 min) teria dado 54 gatilhos de rollback em 23 dias de operação normal. Por isso: atendimento usa taxa contra a base mais piso absoluto (8 falhas, acima do 99% de 7), e campanhas e modelos é informativo (a linha fica como "referência") e só alarma com desvio grande. Pisos e fatores são PROPOSTOS e saem de `regras.ts` (`M3_ATEND_*`, `M3_CAMP_*`).

## Limiares propostos (a análise não fixou número)

Marcados `PROPOSTO` nos cabeçalhos dos `.sql` e em `regras.ts`: toda a faixa de "atenção"; M2 (atenção acima de 2x a base e 5 ou mais; alarme acima de 4x e 20 ou mais); amostra mínima de "org grande" do M4 (200); bases mínimas do M5 (20 turnos e 3 erros por classe para alarme, 5 erros por classe para G3, 100 turnos em 30 min e 200 em 60 min para o total, 50 por agente); M3 (atendimento: piso de 8 falhas, 20 envios, 2x a base, atenção com 5 falhas e 1,5x; campanhas e modelos: 3x a base, 50 falhas, 100 envios); classificação do erro da IA (limit_* previsto; os 7 `engine_*` de turno ignorado fora do alarme; `engine_no_response` em aplicação); prova de fila parada (100 eventos da Meta atrasados, com organização), o piso de alarme para eventos da Meta sem organização (50, `SEM_ORG_META_PISO`) e o limite do alarme de saídas pendentes antigas do worker-whatsapp (20); tolerância de 10 min do boot declarado; intervalo de 120 s da confirmação; indicador indireto de G1 em M2 (5 falhas de passo de envio para alarme, 10 para gatilho, 5x a base); M7 acima de 5; M9 acima de 2%; M11 acima de 1,2x e mínimo de 10. Ajuste em `regras.ts` e no cabeçalho do `.sql` juntos.

Escolha de identificação do SAC da EaD: o agente `149c50`, por eliminação (a análise lista os outros três agentes da EaD como conferência por regras). Na linha de base o `98401a` opera perto de 37% de transferência, e por isso a regra de 38% não vale para ele.

## Limites conhecidos

- A confirmação em duas leituras usa o intervalo de `--confirmar-apos-s` (padrão 120 s); falha que se resolve antes, ou que o monitoramento não consegue ler, não dá VOLTAR. A versão e o ciclo de quedas por declaração (arquivo JSON) são prova DECLARADA e não medida: por isso nunca entram na confirmação nem dão VOLTAR.
- `api-public` e `crm-mcp` não têm endpoint de saúde: só a declaração de pessoa os libera. `degraded` e `draining` não dão VOLTAR por si: banco e Redis são gerenciados fora da aplicação (manutenção do provedor por mais de 2 min deixaria `degraded` nas duas leituras, e voltar a publicação não resolveria), e a resposta pública não identifica a dependência (`src/lib/health-check.ts` só devolve o detalhe com o token do monitor, que a ferramenta não usa). Hoje, portanto, `degraded` sempre sai como alarme destacado; o caminho do banco só se abre se a resposta trouxer o detalhe (HIPÓTESE: um monitor com o token pode alimentá-lo no futuro). Ou seja, o caminho "degraded só por banco" é INALCANÇÁVEL hoje com a resposta pública de `/api/health` (pendência iii).
- As chaves das linhas de M3 mudaram de `org` para `org|categoria` (`atendimento` ou `campanhas_modelos`). Linhas de base gravadas antes desta mudança não casam com a coluna "Linha de base" de M3 (fica vazia); grave uma nova linha de base.

- A revisão do backend não é pública: `/api/health` sem token só diz `ok` ou `degraded`. A versão por serviço depende da declaração (acima).
- `api-public` e `crm-mcp` não têm endpoint público de saúde documentado. `worker-leads` e `worker-baileys` não têm sinal legível pelo papel de leitura.
- O sinal de vida pelo banco prova que algum processo consome a fila, não qual versão do código escreveu a linha.
- M11 é um retrato do momento (não histórico): só faz sentido comparado com a linha de base.
- Uma janela de 30 min na linha de base é uma amostra única e oscila (por exemplo, a queda de volume do M4 chegou a 32% numa rodada e 22% em outra, sem publicação). Rode a linha de base mais de uma vez.
- A recuperação de mensagens que falharam durante a publicação é um procedimento humano, descrito na seção "Recuperação de mensagens" abaixo. O script só lista candidatos e confere; nunca reenvia.

## Recuperação de mensagens que falharam durante a publicação

**O reenvio exige autorização expressa do dono, por escrito, com a lista final em mãos. Nada é reenviado sem isso, e nenhum script reenvia.**

Código: `scripts/ops/release/candidatos-recuperacao.sh` (atalho) e `candidatos-recuperacao.ts`. É somente leitura, como o verificador: só `SELECT` via `crm_leitura` dentro de `BEGIN READ ONLY`, recusa rodar se a conexão não for a de leitura, não tem modo de envio, não toca em API nem em Redis e nunca imprime conteúdo de mensagem, nome, telefone, e-mail ou `waJid`. A saída é Markdown, JSON e CSV só com ids, classes, flags e contagens.

### Por que há um procedimento

O botão "Reenviar" da tela cria uma mensagem humana nova. Envio humano fica fora da trava de duplicata e fora do freio de proativos, e um template é mandado como texto. Logo, o caminho normal da tela não mantém as travas. Quem protege é este procedimento: lista congelada, reconferência logo antes do reenvio e uma pessoa por empresa.

### Classes de falha e decisão sugerida

| Classe | O que é | A Meta recebeu? | Decisão sugerida |
|---|---|---|---|
| C1 `no_org_channel` | Bloqueio da #405 antes de chamar a Meta | Não | CANDIDATO (só depois de o canal da empresa ter credencial; nunca com `META_ENV_FALLBACK_ORG_IDS=*`) |
| C2 fila indisponível | Não enfileirou | Não | CANDIDATO |
| C3 pendente ou job travado | Processo morto no meio do envio | Desconhecido | REVISAR_AMBIGUO |
| C4 timeout, transitório, "sem confirmação" | Erro ambíguo | Talvez | REVISAR_AMBIGUO |
| C10 outros | Erro sem código conhecido | Desconhecido | REVISAR_AMBIGUO |
| C5 trava atuou | A trava reteve uma cópia | A anterior saiu ou ficou ambígua | NAO_REENVIAR |
| C6 freio vencido | Política do dono | Não | FORA_DO_ESCOPO |
| C7 a Meta recusou | Recusa definitiva (131049, 131026, 131050, 130472...) | Sim, e recusou | FORA_DO_ESCOPO |

**Caso ambíguo (C3, C4, C10): nunca é candidato automático, nunca entra em lote e o padrão é não reenviar.** O script nunca o marca como CANDIDATO, mesmo sem nenhum impedimento. Só o dono, caso a caso, uma conversa por vez, com o revisor confirmando pela conversa que o cliente não recebeu.

Na Cruzeiro EaD, com o freio ligado, nenhuma mensagem de origem automática (autor diferente de `human`) é reenviada. Resposta de IA que não saiu não se reenvia: a conversa recebe resposta nova, ao estado atual.

### Condições (todas obrigatórias) e quem confirma

| # | Condição | Quem confirma |
|---|---|---|
| a | A Meta não aceitou o original (sem `externalId`; classe C1 ou C2) | script |
| b | Nenhuma mensagem igual saiu depois (mesmo tipo, autor e modelo). Igualdade de texto: só o revisor, na tela | script e revisor |
| c | O cliente não escreveu depois | script |
| d | A conversa não foi assumida nem encerrada (sem evento de atribuição, transferência, saída ou tabulação; sem humano ativo para robô) | script |
| e | O contato não pediu para não receber. **Não existe campo estruturado de opt-out**: o script só mostra um indício (`sinal_optout`: código 131050 em envio ao contato ou CSAT `opted_out`) | revisor, lendo a conversa |
| f | A mensagem ainda faz sentido no tempo (idade até 2 h; lembrete com data passada não se reenvia) | script (idade) e revisor |
| g | Janela de 24 h da Meta: texto livre só com cliente que escreveu nas últimas 23 h 30 min; fora disso, só template | script (na reconferência) |
| h | Template se reenvia pelo seletor de modelo, nunca pelo botão "Reenviar" | revisor e atendente |
| i | Freio da empresa (lista informada pelo dono em `ORGS_COM_FREIO`) | script |
| j | Não é campanha já enviada (Q6, `metaMessageId` nulo) | dono, no pgAdmin |

### Passos

| Passo | O que é feito | Quem faz |
|---|---|---|
| 1. Congelar | No fim da janela (início = disparo da promoção menos 5 min; fim = último reinício mais 30 min), rodar `listar`. Guardar o CSV e o sha256. O dono roda a Q6 (campanha) no pgAdmin, porque `crm_leitura` não lê `campaign_recipients` | Operador técnico |
| 2. Classificar | O script já atribui classe e decisão sugerida (`CANDIDATO`, `REVISAR_AMBIGUO`, `NAO_REENVIAR`, `FORA_DO_ESCOPO`) | script |
| 3. Revisar | Supervisor de cada empresa abre cada conversa pelo id e confirma b, e, f e h. Ninguém revisa conversa de outra empresa | Supervisor |
| 4. Autorizar | O dono recebe a contagem por classe e a lista de ids e autoriza **por escrito** ("autorizo o reenvio da lista X, N mensagens"). Sem isso, nada sai | **Dono** |
| 5. Reconferir | No máximo 15 min antes de reenviar, rodar `reconferir` com os ids aprovados. Cai da lista quem mudou (cliente escreveu, conversa atribuída ou encerrada, janela fechada, mensagem já saiu) | Operador técnico |
| 6. Reenviar | Uma pessoa por empresa, item a item, pela tela: texto dentro da janela, ou modelo pelo seletor. Nunca em lote, nunca por script, nunca religando o fallback do ambiente | Atendente designado |
| 7. Conferir | Rodar `conferir` com a hora do reenvio: para cada id deve existir **exatamente uma** saída nova com `externalId` e sem falha. Duas ou mais: duplicidade, avisar o dono. Nenhuma: falhou de novo, e o item só volta com nova revisão | Operador técnico |

O reenvio humano também encerra automações ativas do contato e cancela mensagens agendadas da conversa. O revisor deve saber disso antes de reenviar uma mensagem que era de robô. Em rollback, o procedimento é o mesmo.

### Como rodar

```bash
export ORGS_COM_FREIO="Cruzeiro EaD"           # informado pelo dono
export SAIDA_DIR=./recuperacao-de-mensagens

# 1. Congelar (horários em UTC; empresa opcional)
scripts/ops/release/candidatos-recuperacao.sh listar "2026-12-15 09:55" "2026-12-15 11:00"

# 5. Reconferir (arquivo com um message_id por linha, ou o CSV aprovado com a coluna message_id)
scripts/ops/release/candidatos-recuperacao.sh reconferir lista_aprovada.csv

# 7. Conferir depois do reenvio (hora em UTC do primeiro reenvio)
scripts/ops/release/candidatos-recuperacao.sh conferir lista_final.csv "2026-12-15 12:30"
```

Em `listar`, a janela leva uma mensagem que falhou (ou ficou pendente há mais de 10 min) sem `externalId`. O rodapé traz o resumo de Q2 a Q5 (turnos de IA sem resposta, rascunhos de IA, passos de automação com falha e "status órfão", que indica envio que saiu e não foi gravado). A Q5 é lenta (cerca de 30 s); use `--sem-q5` na chamada direta para pular. Sem `CANDIDATO` nem `REVISAR_AMBIGUO`, o relatório diz "nada a recuperar".

Status de saída: `0` ok, `1` (só `conferir`) duplicidade, item que não saiu ou id não encontrado, `3` uso inválido ou conexão recusada.

### Limites

- Não vê campanha (Q6 é do dono), mensagens agendadas nem a auditoria de `no_org_channel`: `crm_leitura` não lê essas tabelas.
- O envio que saiu e não foi gravado só aparece como contagem por canal (Q5), sem ligação com a conversa.
- Mensagens que já têm `externalId` (a Meta aceitou e depois recusou) ficam fora da lista por definição.
- O `conferir` casa por conversa e tipo de mensagem. Reenvio em formato diferente (por exemplo, template no lugar de texto) aparece como `NAO_SAIU` com o aviso "saída nova de outro tipo": confira na tela.
- O próprio script nada faz sobre a causa. Para reduzir falhas: `stop_grace_period` de 35 s (120 s nos workers de job longo) e "Tempo de inatividade zero" desligado nos workers, e não publicar com campanha em disparo. São configurações de produção e dependem de ordem do dono.


## Revisão do PR #424: limites e ajustes

- Versão e saúde: sem declaração (`--declaracoes-versao`) de versão, ou sem medição ou declaração de saúde, o serviço impede SEGUIR (os 11). Vale para qualquer modo depois da publicação; na linha de base não entra.
- M4/G2: a entrada de Cruzeiro EaD, Cruzeiro Comercial e Dna Work só é avaliada com 200 ou mais mensagens na mesma janela da semana passada. Sem isso a linha fica "não verificável" (nunca "ok") e G2 "não avaliável" (nunca "não atingido"). FATO (psql, 14 dias): às 07:00 BRT nenhuma combinação de empresa e direção chegou a 200 em 30 min (máximo 172), e o total de entrada de todas as empresas ficou entre 63 e 150. Use `--janela-m4 "2 hours"` (ou `JANELA_M4`) e espere a janela completa depois da publicação, ou publique em horário de mais volume. A janela só vale para M4.
- G3 recalibrado contra o histórico (psql, só contagens): 1 erro em 20 ou mais turnos disparava em 14 janelas de 30 min em 14 dias; com 3 erros para alarme e 5 para o gatilho, 2. Queda do total acima de 50% com base de 30 disparava em 19 de 232 janelas em 7 dias; com base de 100, 3 de 83; com a confirmação em 60 min (base de 200), 0 de 83. Os números são PROPOSTOS e precisam de aceite do dono.
- M1/G1 não enxergam bloqueio de automação por `no_org_channel` (não grava em `messages`) nem falha de campanha (`campaign_recipients`, ilegível para `crm_leitura`). Indicador indireto: falha de passo de envio de WhatsApp (`stepType` `send_whatsapp...`) por empresa em M2, contra a base de 7 dias. Não distingue o motivo da falha; confirmar pela auditoria `outbound/no_org_channel` (o papel não lê `audit_logs`). FATO (14 dias): na Dna Work houve 4 janelas de 30 min com 10 ou mais falhas desse tipo, por isso o gatilho pede 10 e mais de 5x a base. Empresa com base alta (Cruzeiro Comercial, cerca de 14 por janela ativa) só dispara com volume muito acima.
- Pós-rollback para alvo sem o #407 (`--rollback-mantem-407 nao`): M6 > 0 é o sinal automático de que a volta pegou; M6 = 0 com eventos na janela completa vira atenção; sem eventos, não verificável. Sempre confirmar também pelo GIT_SHA do log de boot.
- Recuperação: só a última tentativa falha (mesmo tipo, autor e modelo na conversa) pode ser candidata; as anteriores saem como `TENTATIVA_MAIS_NOVA_NA_CONVERSA`. Qualquer saída aceita pela Meta depois (de qualquer tipo ou autor, fora eventos de sistema e notas privadas) impede: `CONVERSA_JA_ATENDIDA_POR_OUTRA_SAIDA`. FATO (7 dias): 3 tentativas anteriores e 5 conversas já atendidas por outro caminho seriam barradas.
- `--baseline` só aceita relatório do modo linha-de-base.
- worker-whatsapp: o sinal de vida usa saída com `externalId` e dá alarme destacado para pessoa quando há 20 ou mais saídas pendentes há mais de 5 min (limiar PROPOSTO), nunca falha técnica (ver a segunda reconferência).
- Recuperação: resposta de IA (`aiAgentUserId` preenchido) nunca é candidata. Sem `--orgs-com-freio`, vale `Cruzeiro EaD` com freio; `--orgs-com-freio nenhuma` abre o freio e só com ordem expressa do dono.
- Reconferência independente (head 684b6b42): B1 (API fora do ar nunca dá SEGUIR; `degraded`/`draining` é leitura válida; declaração só cobre serviço sem medição), N1 (zero atividade é alarme humano; técnica só com fila parada), N2 (boot com tolerância e início da publicação; SHA inválido não dá VOLTAR; releitura real do arquivo), N3 (testes lista a lista), N4 (classe "ignorado"), N5 (lint de `error` com e sem alias e aspas); G5 de campanhas usa o mínimo de 100 envios. REFUTADO pela quarta reconferência: "releitura real do arquivo" não é segunda prova (devolve o mesmo texto digitado); o arquivo saiu da confirmação.
- Segunda reconferência (head 70873b87), decisão da direção:
  - N1: `servicos.ts` (`SINAIS_WORKERS`, `worker-whatsapp`): 20 ou mais saídas pendentes antigas, com ou sem saída recente, viram ALARME destacado (`ALARME_ENVIO_PENDENTE`, topo do relatório, motivos e `alarmes_destacados` do JSON), nunca falha técnica e nunca VOLTAR. Motivo (FATO, `src/lib/proactive-send-queue.ts:1-16` e `:284-297`): o freio de envio proativo devolve o job à fila sem marcar falha, e a linha fica `pending` por até 24 h; a contagem não distingue isso de fila parada, e `crm_leitura` não lê `organization_settings`. O atraso do webhook da Meta continua falha técnica: FATO, nenhum freio, pausa ou janela segura esses eventos (o `src/workers/meta-webhook-worker.ts` não usa o guard de envio proativo, que está só em `src/workers/campaign-worker.ts` e `src/workers/baileys/outbound-consumer.ts`; nos caminhos que li, o evento fica sem `processed` quando o processamento lança erro e esgota as 5 tentativas do BullMQ, `src/lib/queue.ts` `enqueueMetaWebhookEvent`, ou quando o worker está parado; HIPÓTESE: não há outro caminho).
  - N2: ~~ciclo de quedas só é falha técnica em serviço do backend e com `bootEm` legível e posterior ao limite~~ REFUTADO pela quarta reconferência (serviço que reinicia por manutenção do Redis, ou ciclo que já existia, passava nesse teste): ciclo declarado nunca dá VOLTAR, é sempre alarme em destaque.
  - Detalhe: `bootEm` ilegível com SHA válido e diferente é "não verificável", não VOLTAR.
- Terceira reconferência (head f5cc1e4f), decisão da direção: princípio geral "prova positiva, datada, posterior ao início e atribuível" aplicado a TODOS os caminhos que dão VOLTAR (tabela final abaixo).
  - Fila da Meta (`servicos.ts`, `SINAIS_WORKERS`): FATO (`src/lib/meta-webhook/handler.ts:3007` grava o evento como não processado; `:3050-3074` responde 503 sem enfileirar com Redis fora ou sem organização; nada recoloca esses eventos) uma queda ANTERIOR à publicação deixa linhas órfãs. Agora só é falha técnica com 100 ou mais não processados recebidos DEPOIS do limite (e, desde a quarta reconferência, COM organização), nenhum processado entre os recebidos nos últimos 20 min (havendo recebidos com mais de 2 min), a API saudável na mesma leitura e a segunda leitura repetindo. HIPÓTESE: a view `v_meta_status_events` não está no repositório e a tabela `meta_webhook_events` não tem data de processamento (`prisma/schema.prisma:3802`), então "processado nos últimos 20 min" é medido pelos eventos RECEBIDOS nos últimos 20 min que já constam processados (proxy). Um worker vivo que processa um backlog em ordem, atrasado, também aparece como "nenhum processado": é fila com atraso grave, não distinguível de fila parada.
  - SHA diferente sem `bootEm`: sem prova, agora também com alarme em destaque.
  - Datas: fuso explícito, calendário real e não posterior ao agora do banco mais a margem; função única.
  - `/api/health`: FATO (`src/lib/health-check.ts`, `src/app/api/health/route.ts`): `degraded` vem de `SELECT 1` ou `PING` com limite de 2 s; a resposta pública traz só o status; `draining` é parada graciosa (`isApiDraining`).
  - Caminhos achados na varredura própria (além dos quatro pedidos): (a) fila da Meta parada com a API degradada ou ilegível na mesma leitura (Redis fora derruba as duas coisas): vira alarme destacado; (b) SHA ESPERADO digitado com menos de 8 caracteres fazia qualquer declaração parecer "diferente" e dar VOLTAR: agora é "não verificável"; (c) `--publicado-em` e `--inicio-publicacao` sem fuso dependiam do fuso da máquina e moviam o limite: agora são recusados; (d) a declaração de saúde `ok` com `bootEm` no futuro ou sem fuso era aceita: agora é ignorada; (e) relógio do banco indisponível: nenhuma data pode ser conferida contra o futuro e a fila da Meta não tem limite, então os dois ficam "sem prova".
  - HIPÓTESE residual (não resolvida pela ferramenta): `--publicado-em` digitado com a data (não o fuso) errada, anterior à real, alarga o limite; o relatório mostra o momento e os minutos decorridos para conferência humana. Uma publicação POSTERIOR por outra pessoa, com `--sha` desatualizado, também apareceria como SHA diferente, agora só como alarme em destaque para pessoa (o operador que informa o `--sha` é a defesa).

- Quarta reconferência (head 0470af59), decisão da direção: **prova declarada por pessoa não é prova inequívoca.** Quatro conferências seguidas reproduziram causas legítimas de "voltar" quase todas nos dois caminhos que dependem do arquivo de declarações. Os caminhos foram REMOVIDOS, não remendados. Achados reproduzidos em sonda e como foram fechados (todos com teste, `executor.test.ts`, bloco "quarta reconferência"):
  - N1: ciclo de quedas declarado dava "voltar" com dependência externa fora (`servicos.ts` `aplicarCicloDeQuedas`, antes `:490-518`). Agora: sempre alarme em destaque, nunca técnico.
  - N2: ciclo que já existia antes da publicação dava "voltar" (num ciclo o último boot é sempre recente). Agora: alarme em destaque; se a linha de base já trazia o ciclo, o alarme diz isso (`ItemServico.cicloDeclarado`).
  - N3: SHA esperado ou declarado digitado ou colado errado, hexadecimal válido, dava "voltar" (`verificarVersoes`, antes `:596` e `:619`), e a releitura do arquivo devolvia o mesmo texto. Agora: SHA diferente é sempre alarme em destaque, nunca técnico.
  - N4: os casos "sem prova" saíam misturados às pendências rotineiras. Agora há alarme em destaque (topo do relatório, motivos e `alarmes_destacados` do JSON) sempre que houver SHA declarado diferente do esperado, ciclo declarado, ou serviço declarado sem prova de reinício depois da publicação (SHA diferente sem data, boot no futuro, sem fuso, ilegível, anterior ao limite, SHA declarado inválido, declaração de saúde `ok` ignorada).
  - N5: eventos da Meta SEM organização recebidos depois do limite, com pouco tráfego, davam "voltar": a API responde 503 sem enfileirar (FATO, `src/lib/meta-webhook/handler.ts:3067-3074`) e a condição "há recebidos maduros" era satisfeita pelos próprios órfãos. Agora as contagens de atrasados, atrasados depois do limite, processados e maduros filtram `"organizationId" IS NOT NULL` (a coluna existe na view; a consulta M06 já a usa). Eventos sem organização viram a contagem à parte `sem_org_atrasados`, só informativa, com alarme em destaque para pessoa a partir de 50 (`SEM_ORG_META_PISO`, PROPOSTO). Limite conhecido: as contagens `recente`, `n_1h` e `n_24h` (sinal de "vivo" do worker) ainda incluem eventos sem organização; só não entram na prova de fila parada.
  - Nit: o teste de calendário usava 30 de fevereiro e passava pelo motivo errado (a data era anterior ao limite de qualquer jeito). Agora usa `2026-11-45`, que numa leitura frouxa seria `2026-12-15` (a data da publicação), e confere o motivo "inexistente no calendário".
  - Varreduras gerais mantidas: nenhuma leitura que falhou dá "seguir"; nenhuma métrica nem declaração dá "voltar" no modo padrão (nova varredura sobre combinações de serviço, SHA, `bootEm` e saúde declarados).
  - Verificação dos testes: os 25 testes novos ou alterados falham contra o código do head 0470af59 e passam depois. Limite: o SQL da fila da Meta não é executado nos testes (não há banco); a consulta é conferida pelo texto de cada coluna e o comportamento pela linha devolvida.

### Pendências anotadas (fora deste PR, sem implementar)

- (i) Nenhum workflow do GitHub roda a suíte desta ferramenta (`npx vitest run --config scripts/ops/release/vitest.config.mts`): o CI verde do PR não a cobre. Rodar à mão antes de usar.
- (ii) As consultas comparam colunas de data sem fuso com `now()` e pressupõem que a sessão do usuário de leitura (`crm_leitura`) está em UTC. Premissa a conferir (`SHOW timezone` na sessão) antes do uso real; se a sessão estiver em outro fuso, as janelas deslocam.
- (iii) O caminho "degraded só por banco" é inalcançável hoje: a resposta pública de `/api/health` traz só o status, sem o detalhe por dependência (`src/lib/health-check.ts`). Com isso, `degraded` sempre sai como alarme em destaque, nunca "voltar".
- (iv) Evolução prevista: prova medida de versão e de sinal de vida por serviço pelo registro de sinal de vida da frente #423 (acima).

### Tabela final de caminhos que dão VOLTAR (modo padrão, `--gatilhos-metricas observacao`)

Só prova MEDIDA pela própria ferramenta, datada, posterior à publicação, atribuível a ela e repetida na segunda leitura (mesma falha, mesmo serviço, intervalo `--confirmar-apos-s`, padrão 120 s). Segunda leitura sem a falha ou com falha de monitoramento não confirma.

| Caminho (`servicos.ts`) | Prova exigida | Por que nenhuma causa legítima conhecida o dispara |
|---|---|---|
| Fila da Meta parada (`worker-meta-webhook`) | 100 ou mais eventos COM organização, não processados, recebidos depois do limite e há mais de 15 min; nenhum processado entre os recebidos (com organização) nos últimos 20 min, havendo recebidos maduros (mais de 2 min); relógio do banco lido; API `ok` na mesma leitura | Órfãos de queda anterior ficam antes do limite; eventos sem organização ficam fora de todas as contagens (a API não os enfileira); worker processando zera o caminho; pouco tráfego com organização não tem recebidos maduros; Redis ou banco fora deixa a API `degraded` ou ilegível; freio de envio proativo e pausa de campanha não tocam esta fila (FATO, `src/workers/meta-webhook-worker.ts` não usa o guard). Limite: worker vivo que processa um backlog em ordem também aparece como "nenhum processado" (HIPÓTESE, proxy por eventos recebidos) |
| `/api/health` `degraded` por BANCO | Resposta com detalhe dizendo `db` falho e `redis` bom, e as consultas da própria ferramenta ao banco respondendo na mesma leitura (nenhuma com erro) | Manutenção do provedor derruba também a ferramenta (não dá VOLTAR); Redis ou os dois, ou resposta sem causa (a pública), dão só alarme; `draining` é alarme; `ok` com HTTP errado e qualquer falha de leitura são "não verificável". Inalcançável hoje com a resposta pública (pendência iii) |
| Modo antigo explícito (`--gatilhos-metricas rollback-por-metrica`) | Gatilho por métrica G1 a G5 atingido | Fora da política, só com parâmetro explícito, marcado "MODO ANTIGO" no relatório e no motivo |

**Removidos como caminhos de "voltar" (quarta reconferência):** versão declarada diferente e ciclo de quedas declarado. Provas declaradas por pessoa em arquivo digitado.

### Alarmes em destaque para uma pessoa (OBSERVAR, nunca VOLTAR)

| Alarme em destaque | Quando sai | O que a pessoa confere |
|---|---|---|
| "versão DECLARADA por pessoa em <serviço> difere da esperada: declarou X, esperado Y" | SHA declarado válido e diferente do esperado, com ou sem data (inclui um caractere trocado, SHA de outro serviço e SHA esperado digitado errado) | `GIT_SHA` do log de boot do serviço; se `--sha` e o arquivo foram digitados certo |
| "ciclo de quedas DECLARADO por pessoa em <serviço>" | Qualquer `saude: "ciclo_de_quedas"` no arquivo, em qualquer serviço e data, na linha de base ou depois | Log e painel: dependência externa fora (Redis em manutenção) ou ciclo anterior à publicação (a nota diz se a linha de base já o trazia) |
| "sem prova de reinício depois da publicação em <serviço>" | Declaração com `bootEm` anterior ao limite (serviço não reiniciou), ilegível, sem fuso, inexistente no calendário ou no futuro; SHA declarado inválido; declaração de saúde `ok` ignorada pelo mesmo motivo (só depois da publicação) | Log de boot do serviço e a hora digitada |
| "eventos da Meta SEM organização acumulados" | 50 ou mais (PROPOSTO) eventos sem organização não processados há mais de 15 min | Canal sem organização, ou Redis/banco fora no recebimento; não é fila parada |
| "eventos da Meta sem processar: podem ser órfãos..." | 100 ou mais atrasados com organização sem a prova de fila parada (antigos, ou worker processando, ou sem recebidos maduros) | `worker-meta-webhook` no painel/log |
| "eventos da Meta sem processar com a API degradada ou ilegível na mesma leitura" | Fila parada provada, mas API não `ok` | Redis e banco |
| "API não respondeu: verificar agora" | Falha de leitura da API | API e rede |
| "API degradada: dependência externa..." e "API em parada graciosa (draining)" | `degraded` sem causa de banco atribuível; `draining` | Provedor de banco/Redis; quem está reiniciando ou publicando |
| "Saídas do robô pendentes há mais de 5 min" | 20 ou mais no `worker-whatsapp` | Consumidor de pé e freio de envio proativo |

Caminhos que NUNCA dão VOLTAR: tudo que vem do arquivo de declarações (versão, ciclo de quedas, saúde), `degraded` por Redis ou sem causa, `draining`, fila da Meta atrasada anterior ao limite, com worker processando ou sem organização, falha de leitura (API, frontend, consulta, permissão), zero atividade de worker, saídas pendentes do `worker-whatsapp`, revisão do frontend diferente, SHA esperado inválido, métricas G1 a G5 no modo padrão.

- Gatilhos de workflow conferidos: `build-and-deploy.yml` só roda em push no `main`; push em outros branches e abertura de PR disparam apenas checks, testes de integração e lint.
- Pendentes (fora deste PR): requisito 8 (integração à Fase 0), requisito 9 (mecanismos administrativos), idade máxima de 2 h da recuperação (revisar com o dono), M6 alarma aos 10 e 20 min por janela parcial, e `status_orfao_no_canal` não vale para o SAC (o status chega em outro canal).
