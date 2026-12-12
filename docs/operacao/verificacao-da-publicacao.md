# Verificação automatizada da publicação

Ferramenta somente leitura para conferir uma publicação de produção em quatro momentos: linha de base (antes), 30 minutos depois, 24 horas depois e depois de um rollback. Ela não publica, não reinicia, não escreve no banco e não envia mensagem.

> **ATENÇÃO, LEIA PRIMEIRO: no modo padrão esta ferramenta NÃO TEM NENHUM CAMINHO AUTOMÁTICO DE "VOLTAR".** O veredito só pode ser **SEGUIR** ou **OBSERVAR**. Tudo que antes seria motivo de voltar (fila da Meta sem processar, `/api/health` `degraded`, versão ou ciclo de quedas declarados) sai como **ALARME EM DESTAQUE** para uma pessoa decidir, porque nenhuma dessas leituras é atribuível à publicação sem ambiguidade (decisão do dono, 11/12/2026: "Não aceito declarações manuais como prova suficiente para recomendar rollback" e, se a atribuição à publicação não for inequívoca, alarme em destaque no lugar da recomendação automática). **Evolução prevista, NÃO implementada:** a recomendação automática volta quando houver prova MEDIDA de versão e de sinal de vida por serviço (frente #423, PR 423). O modo antigo explícito por métrica (`--gatilhos-metricas rollback-por-metrica`) ainda existe, mas **NÃO está autorizado durante os 14 dias de observação** (11/12 a 25/12/2026). A mesma frase abre o relatório, o JSON (`politica.aviso_voltar`) e a saída de erro da linha de comando.

Código: `scripts/ops/release/`. Consultas: `scripts/ops/release/consultas/M01` a `M11` (cada `.sql` tem no cabeçalho o significado, o limiar e a nota de privacidade).

## Garantias

- Banco: só `psql "service=crm_leitura"`, dentro de `BEGIN READ ONLY`. O executor recusa rodar (status 3, sem executar consulta alguma) se o serviço não for `crm_leitura`, se o usuário não for de leitura, se `default_transaction_read_only` não estiver ligado, se for superusuário ou se tiver permissão de escrita em tabela.
- Cada SQL passa por um lint antes de rodar: só `SELECT`/`WITH`, uma instrução, nenhuma coluna proibida (conteúdo de mensagem, `automation_logs.message`/`payload`, textos de `ai_simple_turn_logs`, `waJid`, nome, telefone, e-mail, CPF, comentários livres). `sendError` só entra em `LIKE` com prefixo constante; `error` (código do turno da IA) só em `IS [NOT] NULL` ou em `IN` / `NOT IN` com lista constante de códigos (nunca o valor, nunca `=`, `LIKE` ou subconsulta).
- Fuso: as consultas comparam colunas de data sem fuso (o Prisma grava em UTC) com `now()`, então o fuso da sessão importa. A ferramenta NÃO pressupõe que a sessão de `crm_leitura` está em UTC (a direção mediu `SHOW timezone` = GMT, mas isso pode mudar): em cada transação de dados ela faz `SET LOCAL TIME ZONE 'UTC'`, imprime a conferência (`current_setting('TimeZone')`, o mesmo que `SHOW timezone`) e aborta ANTES da consulta se o fuso em vigor não for `UTC` ou `Etc/UTC`. Se não conseguir fixar ou conferir, as leituras que dependem de data (M1 a M11, sinal de vida dos workers, relógio do banco) ficam **não verificável** (nunca ok), com o alarme em destaque "fuso UTC da sessão do banco não fixado ou não conferido". A conferência de identidade (usuário de leitura, somente leitura) não depende de data e roda sem essa trava. FATO (sonda em Postgres local, papel configurado em `America/Sao_Paulo`): um evento de 3 h 30 min atrás entrava numa janela de 2 h (contagem 1); com a trava, a contagem é 0.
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

Chamada direta, com todas as opções: `npx tsx scripts/ops/release/verificar-publicacao.ts --modo ... --sha ... --sha-frontend ... [--publicado-em ...] [--baseline ...] [--declaracoes-versao ...] [--inicio-publicacao ...] [--tolerancia-boot-min 10] [--margem-relogio-min 2] [--observacao-inicio AAAA-MM-DD] [--gatilhos-metricas observacao|rollback-por-metrica] --saida-md ... --saida-json ...`. No atalho `.sh`: `INICIO_PUBLICACAO`, `TOLERANCIA_BOOT_MIN`, `MARGEM_RELOGIO_MIN`, `GATILHOS_METRICAS`. **Toda data digitada (`--publicado-em`, `--inicio-publicacao`) precisa de fuso explícito (`Z` ou `±hh:mm`)**: sem fuso a ferramenta recusa (status 3), porque o mesmo texto valeria instantes diferentes conforme o fuso da máquina.

Calibração dos limites (somente leitura, só no fim da observação): `npx tsx scripts/ops/release/verificar-publicacao.ts --modo calibracao [--dias 14] [--saida-md cal.md]`. Repete as regras de falha de envio (M3) e de erro da IA (M5) sobre os últimos N dias (1 a 60) em janelas fixas de 30 min e imprime, por empresa e por dia, quantos alarmes cada regra teria dado (atendimento, campanhas e modelos, falha do provedor, regressão da aplicação). Mesmas proteções (conexão de leitura, lint). Aproximações: base de M3 = taxa do período inteiro, não os 7 dias anteriores; sem a regra de queda de turnos; erro da IA por agente. **A contagem é do alarme de LINHA (cada janela de 30 min isolada), não do alarme sustentado por 60 min que gera o alarme humano (G5) nem da confirmação de G3; por isso ela superestima os alarmes humanos que o dia a dia teria dado.** Use os números como teto.

Status de saída: `0` seguir, `1` observar, `2` voltar (só no modo antigo por métrica, não autorizado nos 14 dias), `3` uso inválido ou conexão recusada. No modo padrão o status `2` não ocorre.

### O que cada modo roda

| Modo | Consultas | Janela | Observação |
|---|---|---|---|
| linha-de-base | M1 a M11 | 30 min (M1 a M6) e 24 h (M7 a M11) | Grava os números de antes. M6 e M11 viram "referência". O veredito não autoriza publicar. |
| pos-30min | M1 a M6 | 30 min | Com menos de 30 min decorridos a janela ainda cobre o período anterior: o veredito não passa de "observar". |
| pos-24h | M1 a M11 | 30 min e 24 h | Repete M1 a M6 como conferência pontual. M11 compara com a linha de base: sem `--baseline` válido (ausente, ou com M11 falho nela) fica "não verificável", com alarme em destaque, e o veredito não passa de "observar". |
| pos-rollback | M1 a M6 e M11 | 30 min (M11 é retrato do momento) | M6 vira referência (o #407 saiu), a menos que se informe `--rollback-mantem-407 sim` (alvo f1f7a94a, 65a98635 ou 003c4427): aí M6 deve ser 0. M6 como referência NÃO prova a volta; confira pelo GIT_SHA. M11 segue a mesma regra do pos-24h: sem linha de base válida, "não verificável" e "observar". Com a janela parcial, alarme é rebaixado a atenção e o gatilho fica pendente: repita depois de 30 min. |

Todos os modos também verificam saúde HTTP, revisão do frontend, sinal de vida dos workers e declaração de versão por serviço.

## Política de rollback e alarmes (aprovada pelo dono em 11/12/2026)

> Rollback automático apenas para falhas técnicas inequívocas de publicação, com confirmação suficiente para evitar falsos positivos por falhas transitórias de monitoramento.

> Erros de IA e falhas de envio ficam inicialmente como alarmes para avaliação humana, com 14 dias de observação antes de fixarmos limites definitivos. Separe campanhas de atendimento e diferencie falhas de provedor de regressões da aplicação.

Em termos da ferramenta:

- **Resultado da quinta conferência (decisão da direção, aplicando a decisão do dono): no modo padrão NÃO EXISTE nenhum caminho automático de VOLTAR.** O veredito é SEGUIR ou OBSERVAR. Princípio: **prova declarada por pessoa não é prova inequívoca** (quarta conferência) e **leitura medida que a ferramenta não consegue atribuir à publicação também não** (quinta). Qualquer dúvida sobre data, origem ou causa é "sem prova": OBSERVAR, com **ALARME EM DESTAQUE** dizendo o que foi lido e o que a pessoa confere. Nunca SEGUIR com leitura que falhou ou serviço ruim.
- **Por que a fila da Meta saiu de "voltar" (FATO, sondas S1 e S2 reproduzidas com a SQL real num Postgres local):** com 100 ou mais eventos COM organização recebidos depois do limite, nenhum processado e recebidos maduros, a causa pode ser o worker parado **ou** a API que gravou o evento e não conseguiu enfileirá-lo (`src/lib/meta-webhook/handler.ts:3052-3065` responde 503 e deixa a linha com organização sem processar). (S1) Redis em manutenção até 1 min atrás, 4 eventos por minuto, nenhum evento novo desde então: os números são os mesmos de um worker morto, e a API já está `ok`. (S2) Redis que responde ao PING mas recusa escrita (memória cheia ou só leitura): `/api/health` só faz PING (`src/lib/health-check.ts:91`), então fica `ok`, e o banco não distingue "a API não enfileirou" de "o worker não consumiu". Por isso a fila da Meta é sempre **alarme em destaque**: "fila da Meta sem processar depois da publicação: worker parado OU a API não conseguiu enfileirar (Redis); a ferramenta não distingue; conferir o worker-meta-webhook e o Redis agora", com os números medidos (eventos depois do limite, processados, recebidos maduros). **Texto refutado e removido:** "Redis ou banco fora deixa a API ruim na mesma leitura": a manutenção pode já ter terminado (S1) e o Redis pode responder ao PING recusando escrita (S2).
- **Por que `/api/health` `degraded` saiu de "voltar":** o caminho "degraded só por banco" era inalcançável com a resposta pública (traz só o status) e, mesmo com o detalhe, banco e Redis são gerenciados fora da aplicação: a queda não é atribuível à publicação. `degraded` (por qualquer causa) e `draining` são alarme em destaque.
- **Confirmação em duas leituras: REMOVIDA.** Só servia aos dois caminhos acima. Não há mais segunda leitura, `--confirmar-apos-s`, `CONFIRMAR_APOS_S` nem a seção de confirmação no relatório. Quando a prova medida da frente #423 existir e um caminho de "voltar" voltar, a confirmação deve voltar junto, com a mesma exigência: medida, datada, posterior à publicação, atribuível e repetida.
- **O que nunca dá SEGUIR:** falha de monitoramento: timeout, erro de rede, HTTP 502, 504 ou 503 sem JSON de saúde, corpo ilegível, status desconhecido, consulta com erro ou sem permissão, fuso UTC não fixado ou não conferido. Vira "não verificável" (ou ERRO da consulta) e o veredito é OBSERVAR. Se a API não pôde ser lida, o relatório traz o alarme destacado **"API não respondeu: verificar agora"** no topo e nos motivos (também na linha de base). Uma API realmente fora do ar nunca dá SEGUIR. A declaração de saúde não cobre essa falha (ver abaixo).
- **Relógio do banco e alarme nomeado (sexta conferência):** (1) qualquer falha na leitura do relógio do banco (`SELECT now()`: erro, resposta vazia ou hora ilegível), em cada uma das duas chamadas (início da execução e leitura dos serviços), vira o item "relógio do banco" **não verificável** com o alarme em destaque **"relógio do banco indisponível: conferir a conexão de leitura"** e o veredito é OBSERVAR (também na linha de base). A ferramenta nunca cai para o relógio da máquina em silêncio: se a PRIMEIRA leitura falha, o tempo decorrido desde a publicação sai calculado pela máquina e marcado como **aproximação** (`decorrido_aproximado: true` no JSON, nota no cabeçalho e nos motivos); se a SEGUNDA falha, nenhuma data de evidência (boot declarado) é conferida e a fila da Meta fica sem o limite da publicação (alarme genérico em vez do de fila parada). (2) **Regra geral, testada por varredura:** todo veredito OBSERVAR causado por problema (alarme, leitura que falhou ou não verificável por falha de leitura) traz ao menos um alarme em destaque, não vazio, que nomeia o serviço (ou a verificação M1 a M11) e diz o que conferir. Ficam SEM destaque, por serem pendência rotineira de quem rodou: serviço sem declaração de versão quando não há arquivo de declarações, serviço sem medição possível (`api-public`, `crm-mcp`, `worker-leads`, `worker-baileys`), sinal indireto sem atividade e a falta de `--sha-frontend`; o estado "atenção" também não gera destaque. Worker de sinal direto sem atividade passa a ter alarme em destaque que lista as causas possíveis sem culpar a publicação (pouco tráfego, provedor de IA fora, interruptor geral, worker parado).
- **DECISÃO DO DONO PENDENTE (registrada, comportamento NÃO alterado):** com declaração de saúde `"ok"` digitada por pessoa no arquivo de declarações, um worker de sinal indireto sem atividade (`worker-campaigns`, `worker-distribution`, `worker-etl`) ou sem sinal definido (`worker-leads`, `worker-baileys`), e também `api-public` e `crm-mcp` (sem endpoint de saúde), vira "ok" e o veredito pode ser SEGUIR (`servicos.ts` `aplicarDeclaracoesDeSaude`, linhas 611-631 do head 218f3a21). É o único ponto em que uma declaração manual ainda influencia o veredito, e só no sentido de SEGUIR (a declaração nunca produz VOLTAR nem troca uma medição por ok). Vale para a declaração com `bootEm` conferido contra o início da publicação ou sem `bootEm`. Teste que registra o comportamento: "REGISTRO (decisão do dono, comportamento mantido)" em `executor.test.ts`. Se o dono quiser fechar o ponto, a alternativa é exigir medição também para esses serviços (então a declaração deixa de liberar SEGUIR).
- **Alarmes em destaque (OBSERVAR), lista completa na tabela "Alarmes em destaque para uma pessoa" abaixo:** fila da Meta sem processar (parada, ou antiga/com worker processando); eventos da Meta SEM organização (a API responde 503 sem enfileirar; contagem à parte, alarme a partir de 50, PROPOSTO); `/api/health` `degraded` e `draining`; zero atividade de worker (provedor de IA fora, IA desligada pelo interruptor geral e 20 min sem eventos da Meta também zeram a atividade); saídas do robô pendentes há mais de 5 min no `worker-whatsapp` (20 ou mais: consumidor parado OU freio de envio proativo, a contagem não distingue); revisão do frontend diferente; SHA esperado (`--sha`) inválido; fuso UTC não conferido. **E TUDO que vem do arquivo de declarações:** SHA declarado diferente do esperado, ciclo de quedas declarado, SHA declarado inválido, `bootEm` ausente, ilegível, sem fuso, inexistente no calendário, no futuro ou anterior ao limite, **serviço obrigatório AUSENTE do arquivo (com o arquivo existindo e declarando outros serviços), chave de serviço desconhecida e valor de saúde desconhecido**.
- **Gatilhos por métrica (G1 a G5):** nenhum dá VOLTAR no período de observação. Cada um vira ALARME PARA DECISÃO DE UMA PESSOA: o veredito é OBSERVAR e o relatório traz a seção "Alarmes para decisão de uma pessoa" com cada alarme, o número medido, a base e o alvo de rollback sugerido caso a pessoa decida voltar (alvos da tabela abaixo). O modo é explícito: `--gatilhos-metricas observacao` (padrão). **O modo antigo `--gatilhos-metricas rollback-por-metrica` (G1 a G5 atingido dá "voltar") continua existindo, mas NÃO ESTÁ AUTORIZADO durante os 14 dias de observação**; aparece em destaque no relatório ("MODO ANTIGO ... NÃO AUTORIZADO"), no motivo do veredito e na saída de erro.
- **Período de observação:** 14 dias a partir de `--observacao-inicio` (padrão 2026-12-11, fim 2026-12-25). Os limites marcados PROPOSTO são revistos ao fim dele, com a ajuda do modo `calibracao`.

## Como ler o veredito

| Veredito | Significa | O que fazer |
|---|---|---|
| **SEGUIR** | Nenhum alarme, atenção, janela parcial, gatilho pendente nem versão sem prova de QUALQUER dos 11 serviços (o aceite do webhook não prova que o contêiner subiu). | Registrar e seguir para o próximo marco. |
| **OBSERVAR** | Há atenção, alarme (inclusive os de métrica G1 a G5 e todos os alarmes em destaque), consulta com erro ou não verificável, falha de monitoramento, janela parcial, gatilho pendente ou versão sem prova de qualquer serviço. | Ler as seções "Motivos" e "Alarmes para decisão de uma pessoa", resolver cada item, repetir a verificação. Uma pessoa decide se volta. |
| **VOLTAR** | **Não ocorre no modo padrão** (a ferramenta não tem nenhum caminho automático de voltar). Só no modo antigo explícito `--gatilhos-metricas rollback-por-metrica` (NÃO autorizado nos 14 dias de observação), quando um gatilho por métrica G1 a G5 é atingido. | Se aparecer, o relatório foi gerado no modo antigo: conferir o parâmetro. O rollback é sempre decisão e ação do dono; nos alarmes em destaque a pessoa decide olhando o painel e o log. |

Estados de cada verificação: `ok`, `atenção`, `ALARME`, `referência` (valor registrado sem julgamento), `não verificável` (sem permissão ou sem sinal: nunca vira ok), `ERRO` (a consulta falhou: nunca vira ok) e `n/a` (não faz parte do modo).

Para cada serviço o relatório diz "vivo", "sem atividade" ou "não verificável". Sinal direto (webhook da Meta, saída do robô, automações) sem atividade em 20 min é "sem atividade" (ALARME para uma pessoa); a fila parada do webhook da Meta também é alarme em destaque (acima), nunca "voltar". No `worker-whatsapp`, saídas pendentes antigas são alarme destacado para pessoa, nunca falha técnica: conferir no painel/log se o consumidor está de pé e se alguma empresa está com o freio de envio proativo ligado (`docs/runbook-kill-switch-proativo.md`); envio retido pelo freio é intencional (a linha fica `pending` por até 24 h) e sai sozinho quando o freio for retirado. Sinal indireto (campanhas, distribuição, ETL) com atividade é "vivo"; sem atividade fica "não verificável", porque não prova parada. Workers sem permissão de leitura (`worker-leads`, `worker-baileys`) ficam "não verificável" de forma permanente. Reiniciar um contêiner não prova que a imagem mudou: a versão de `worker-campaigns` e `worker-distribution` (reinício manual no Easypanel) só se prova pela linha `[entrypoint] build: GIT_SHA=` do log de boot ou por declaração, e sem essa prova o veredito não passa de "observar".

### Declaração de versão por serviço (ponto de extensão)

Arquivo JSON conferido à mão, passado em `--declaracoes-versao` (ou `DECLARACOES=...` no atalho). O exemplo abaixo mostra o formato com 2 serviços; **um arquivo real deve trazer os 11 serviços do backend**, senão os que faltam saem como alarme em destaque (item (a) abaixo):

```json
{ "worker-campaigns": { "sha": "abcf6a06", "fonte": "log de boot, conferido em 15/12 10:12" },
  "worker-distribution": { "sha": "abcf6a06", "fonte": "log de boot" } }
```

Declaração de saúde (opcional, por serviço): a versão provada não prova que o contêiner ficou de pé. **Só vale para serviço SEM medição possível** (api-public, crm-mcp, worker-leads, worker-baileys, ou worker de sinal indireto sem atividade), e o relatório marca "declarada por pessoa, não medida". O veredito só passa de OBSERVAR para esses serviços com `"saude": "ok"` e `"bootEm"` (hora do boot no log, ISO 8601 com fuso, não anterior ao início da publicação menos a tolerância nem no futuro). **A declaração nunca troca uma medição por ok:** nem uma medição boa, nem ruim, nem uma leitura que falhou (API sem resposta, frontend ilegível, consulta com erro ou sem permissão em worker com sinal de vida).

Declaração de versão: o `sha` precisa ser hexadecimal de 8 a 40 caracteres; fora disso (digitação, 7 caracteres) é "não verificável", não falha. **SHA válido e diferente do esperado NÃO dá VOLTAR, com ou sem `bootEm`:** é alarme em destaque ("versão DECLARADA por pessoa em <serviço> difere da esperada: declarou X, esperado Y ... a decisão é de uma pessoa") e o veredito é OBSERVAR. Motivo (FATO, reproduzido em sonda na quarta reconferência): o SHA esperado ou o declarado, digitado ou colado errado (hexadecimal válido, um caractere trocado, SHA de outro serviço), é indistinguível de uma versão antiga de fato, e a releitura do arquivo devolve o mesmo texto. Com `bootEm` legível, com fuso, não no futuro e posterior ao limite o item fica "ALARME"; sem data (arquivo antigo é indistinguível de serviço que não atualizou) ou sem momento da publicação, fica "não verificável"; nos dois casos com o alarme em destaque. O `bootEm` é comparado com o INÍCIO da publicação (`--inicio-publicacao`) menos `--tolerancia-boot-min` (padrão proposto: 10 min; sem o início vale o momento da publicação, que é o fim do workflow). Boot anterior ao limite (o serviço não reiniciou depois da publicação, ou a hora foi digitada errada), `bootEm` presente e ilegível, sem fuso (`Z` ou `±hh:mm`), inexistente no calendário (por exemplo `2026-11-45`) ou no futuro (depois do "agora" do banco mais `--margem-relogio-min`, padrão 2) é "sem prova de reinício depois da publicação": não verificável, OBSERVAR, com alarme em destaque. Uma única função de leitura de data (`lerInstante` e `lerDataDeEvidencia` em `servicos.ts`) serve a versão, o ciclo de quedas, a declaração de saúde e as datas digitadas na linha de comando; ela nunca usa o fuso da máquina. SHA igual ao esperado, sem `bootEm`, continua valendo como versão provada (declarada por pessoa). SHA ESPERADO (`--sha`) inválido não prova nada (não verificável). **Sem arquivo nenhum (ou arquivo vazio `{}`)** continua sendo pendência rotineira (sem alarme em destaque): é a ausência do arquivo, não uma declaração com problema.

**O arquivo também é conferido como um todo (quinta conferência).** Com o arquivo existindo e declarando algum serviço, saem ALARMES EM DESTAQUE (OBSERVAR, nunca VOLTAR, nunca SEGUIR) para: (a) **serviço obrigatório AUSENTE** do arquivo (um alarme só, listando todos os que faltam; pode ser linha apagada, nome digitado errado ou arquivo de outra publicação): **declare os 11 serviços do backend, ou o alarme sai**; (b) **chave de serviço desconhecida** (qualquer chave fora dos 11 serviços e de `frontend`, que a ferramenta lê para ciclo de quedas; a declaração dessa chave não é lida), com o item "arquivo-de-declaracoes" em ALARME na tabela de serviços; (c) **valor de saúde desconhecido** (`saude` diferente de `"ok"` e `"ciclo_de_quedas"`, como `"OK"`, `"ciclo-de-quedas"`, número ou vazio): o valor é ignorado e o serviço fica sem declaração de saúde, e o alarme diz o serviço e o valor (cortado em 40 caracteres), porque um `ciclo_de_quedas` digitado errado esconderia o alarme de ciclo.

Ciclo de quedas declarado (`"saude": "ciclo_de_quedas"`): **nunca dá VOLTAR.** Em qualquer serviço (inclusive chave fora do backend, como `frontend`), com qualquer data (posterior ao limite, anterior, ausente, ilegível, sem fuso, no futuro), na linha de base ou depois da publicação, com a API ok ou não: o item vira "ALARME" e sai alarme em destaque ("ciclo de quedas DECLARADO por pessoa em <serviço> ... a decisão é de uma pessoa"). Motivo (FATO, sondas da quarta reconferência): serviço que reinicia durante manutenção do Redis entra em ciclo sem culpa da publicação, e um ciclo que já existia antes da publicação sempre tem o último boot recente. O alarme diz quando a evidência é anterior ao limite ou sem prova de data e, se a linha de base já trazia o ciclo declarado no mesmo serviço (`--baseline`), que ele "já constava na linha de base (anterior à publicação)". Não troca nem esconde um alarme medido do mesmo serviço: os dois alarmes em destaque aparecem. Uma chave digitada errada, sem leitura correspondente, não é lida (e sai como "chave de serviço desconhecida"). Quando há medição do mesmo serviço (por exemplo `/api/health` `ok` ou worker "vivo"), o item mostra "alarme por DECLARAÇÃO de pessoa (ciclo de quedas, não medido)" e a medição como retrato do instante da leitura ("um retrato não prova que não houve reinícios"); o texto do alarme aparece uma única vez nos motivos.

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

- Não há confirmação em duas leituras nem caminho automático de VOLTAR no modo padrão (ver a Política). A versão e o ciclo de quedas por declaração (arquivo JSON) são prova DECLARADA e não medida; a fila da Meta e `/api/health` `degraded` são medidos, mas não atribuíveis à publicação: todos são alarme em destaque.
- `api-public` e `crm-mcp` não têm endpoint de saúde: só a declaração de pessoa os libera. `degraded` e `draining` são alarme em destaque, nunca VOLTAR: banco e Redis são gerenciados fora da aplicação e a resposta pública não identifica a dependência (`src/lib/health-check.ts` só devolve o detalhe com o token do monitor, que a ferramenta não usa; mesmo com o detalhe, o resultado seria o mesmo alarme).
- O fuso UTC é fixado e conferido pela própria ferramenta em cada transação de dados (seção Garantias). Limite: a conferência cobre a transação da consulta; ela não altera o fuso de outras sessões do mesmo papel.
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

> As rodadas de reconferência abaixo são o HISTÓRICO de como a ferramenta chegou aqui. Onde dizem que algo "dá VOLTAR" ou que há "confirmação em duas leituras", vale a **quinta conferência** (no fim desta seção): no modo padrão não existe caminho automático de voltar e a confirmação foi removida.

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
  - Fila da Meta (`servicos.ts`, `SINAIS_WORKERS`) [SUPERADO na quinta conferência: hoje é sempre alarme em destaque]: FATO (`src/lib/meta-webhook/handler.ts:3007` grava o evento como não processado; `:3050-3074` responde 503 sem enfileirar com Redis fora ou sem organização; nada recoloca esses eventos) uma queda ANTERIOR à publicação deixa linhas órfãs. Agora só é falha técnica com 100 ou mais não processados recebidos DEPOIS do limite (e, desde a quarta reconferência, COM organização), nenhum processado entre os recebidos nos últimos 20 min (havendo recebidos com mais de 2 min), a API saudável na mesma leitura e a segunda leitura repetindo. HIPÓTESE: a view `v_meta_status_events` não está no repositório e a tabela `meta_webhook_events` não tem data de processamento (`prisma/schema.prisma:3802`), então "processado nos últimos 20 min" é medido pelos eventos RECEBIDOS nos últimos 20 min que já constam processados (proxy). Um worker vivo que processa um backlog em ordem, atrasado, também aparece como "nenhum processado": é fila com atraso grave, não distinguível de fila parada.
  - SHA diferente sem `bootEm`: sem prova, agora também com alarme em destaque.
  - Datas: fuso explícito, calendário real e não posterior ao agora do banco mais a margem; função única.
  - `/api/health`: FATO (`src/lib/health-check.ts`, `src/app/api/health/route.ts`): `degraded` vem de `SELECT 1` ou `PING` com limite de 2 s; a resposta pública traz só o status; `draining` é parada graciosa (`isApiDraining`).
  - Caminhos achados na varredura própria (além dos quatro pedidos): (a) fila da Meta parada com a API degradada ou ilegível na mesma leitura (REFUTADO e removido na quinta conferência: a premissa "Redis fora derruba as duas coisas" vale só enquanto o Redis está fora; a fila da Meta passou a ser alarme em destaque em qualquer estado da API); (b) SHA ESPERADO digitado com menos de 8 caracteres fazia qualquer declaração parecer "diferente" e dar VOLTAR: agora é "não verificável"; (c) `--publicado-em` e `--inicio-publicacao` sem fuso dependiam do fuso da máquina e moviam o limite: agora são recusados; (d) a declaração de saúde `ok` com `bootEm` no futuro ou sem fuso era aceita: agora é ignorada; (e) relógio do banco indisponível: nenhuma data pode ser conferida contra o futuro e a fila da Meta não tem limite, então os dois ficam "sem prova".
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

- Quinta conferência (head 65e6347f), decisão da direção aplicando a decisão do dono ("PR 424: mantenha a investigação dos falsos positivos da fila Meta. Se a atribuição à publicação não for inequívoca, substitua a recomendação automática de rollback por alarme destacado"). Resultado da conferência: nada do arquivo de declarações dava mais "voltar" (4.368 combinações), e restava UM caminho necessário: a fila da Meta dava "voltar" por causa do Redis, sem culpa da publicação (sondas S1 e S2, com a SQL real num Postgres local). Todas as mudanças têm teste (`executor.test.ts`, blocos "quinta conferência"):
  1. **Fila da Meta nunca liga falha técnica** (`servicos.ts` `SINAIS_WORKERS`, `alarmeMetaParada`): vira alarme em destaque com os números medidos. Removidos o caminho técnico, o desconto por API ruim (`descontarApiRuimDaFilaMeta`) e o alarme "com a API degradada" que só existiam para ele; o texto "só dá voltar com 100 ou mais..." saiu de `ALARME_META_SEM_PROCESSAR`. Testes: S1, S2, fila parada de verdade com API `ok`, `degraded`, ilegível e `draining`.
  2. **`degraded` só por banco** (`verificarHttp`): sem marca técnica; alarme em destaque ("sem atribuição inequívoca à publicação"). Removido o parâmetro `bancoAlcancado`.
  3. **Sem caminho automático de voltar no modo padrão.** Como nada mais produz falha técnica, a confirmação em duas leituras ficou sem uso e foi removida (código e testes): `falhasTecnicas`, `confirmar`, `ItemServico.tecnica`, `RelatorioJson.confirmacao`, `--confirmar-apos-s`, `CONFIRMAR_APOS_S`, `OpcoesExecucao.confirmarAposS` e `.esperar`. O aviso entra no topo do relatório, em `politica.aviso_voltar` / `politica.voltar_automatico` no JSON e na saída de erro. O modo antigo por métrica fica marcado como NÃO autorizado nos 14 dias.
  4. **Fuso** (`banco.ts` `montarScript` e `interpretarSaida`): `SET LOCAL TIME ZONE 'UTC'` e conferência antes da consulta; sem isso, "não verificável" com alarme em destaque. Testes com um `psql` de mentira (script enviado, outro fuso, sem conferência, identidade sem trava) e com o banco simulado.
  5. **Cobertura:** `.github/workflows/checks.yml` ganhou o passo "Test (verificação da publicação)", que roda `npx vitest run --config scripts/ops/release/vitest.config.mts` em todo push e PR. Sem segredos e sem mudar gatilhos. (Pendência (i) resolvida.)
  6. **Arquivo de declarações:** serviço AUSENTE (com arquivo declarando outros), chave desconhecida e valor de saúde desconhecido viram alarme em destaque; sem arquivo nenhum continua pendência rotineira.
  7. **Textos refutados corrigidos:** "Redis ou banco fora deixa a API ruim na mesma leitura" (removido) e o motivo contraditório do ciclo declarado com medição boa (o detalhe repetia o alarme e dizia "em alarme" com a medição "ok"; agora o alarme aparece uma vez e o item diz que vem da declaração, com a medição como retrato do instante).
  - Varreduras gerais atualizadas: nenhuma combinação de métricas, workers (inclusive a fila da Meta parada de verdade), API, frontend e declarações dá "voltar" no modo padrão (13.824 combinações: 6 de métricas x 8 de workers x 6 respostas da API x 3 do frontend x 16 arquivos de declaração) e nenhuma leitura que falhou ou serviço ruim dá "seguir" (só a combinação toda boa segue).
  - Verificação dos testes: 27 testes novos ou alterados falham contra o código do head 65e6347f e passam depois; a suíte passou de 207 para 221 testes.
  - Limite conhecido: o SQL da fila da Meta continua sem ser executado nos testes (não há banco no CI); a consulta é conferida pelo texto de cada coluna e o comportamento pela linha devolvida. A trava de fuso foi exercitada à mão contra um Postgres local (papel em `America/Sao_Paulo`), não no CI.

- Sexta conferência (head 218f3a21). Resultado da conferência: no modo padrão não existe mais caminho de "voltar" (40.000 combinações), o fuso é fixado e conferido e a suíte roda no CI (221 testes). Restaram dois pontos necessários e um nit, todos corrigidos com teste que falha antes e passa depois (`executor.test.ts`, blocos "sexta conferência"):
  1. **N1, relógio do banco indisponível dava SEGUIR sem alarme** (`executor.ts`, duas chamadas de `SELECT now()`; antes as duas falhando davam "seguir" com `momento_db` nulo e 0 alarmes, e só a segunda falhando dava "seguir" e tirava da fila da Meta o limite da publicação). Agora `lerRelogioDoBanco` e `itemRelogioIndisponivel` (`servicos.ts`) tratam erro, resposta vazia e hora ilegível como falha de leitura: item "relógio do banco" não verificável, alarme em destaque "relógio do banco indisponível: conferir a conexão de leitura", veredito OBSERVAR em qualquer modo; o tempo decorrido calculado pela máquina aparece como aproximação (`decorrido_aproximado`). Se a máquina diz que a publicação está no futuro e o banco está fora, a execução é recusada (status 3) com mensagem clara.
  2. **N2, "observar" sem alarme em destaque nem instrução do que conferir** (worker sem atividade, consulta de worker com erro comum, leitura do frontend que falhou ou deu revisão diferente). Regra geral na seção "Em termos da ferramenta": todo OBSERVAR por problema traz alarme em destaque que nomeia o serviço e diz o que conferir. Também passaram a nomear o serviço: fuso por worker, eventos da Meta sem organização, SHA esperado inválido, o item "arquivo-de-declaracoes" e as verificações M1 a M11 em alarme, com erro ou não verificáveis (`alarmeDeVerificacao` em `executor.ts`).
  3. **Nit, saída de erro com o aviso "sem voltar automático"** (`verificar-publicacao.ts:121`): sobrevivia à mutação. Agora dois testes rodam a ferramenta de verdade (psql de mentira, sem rede e sem banco) e conferem o aviso e a linha do veredito no stderr, no modo padrão e no modo antigo; removendo a escrita do aviso os dois falham.
  - Varredura ampliada (9.600 combinações: 4 de métricas x 6 de workers x 4 da API x 4 do frontend x 5 do relógio do banco x 5 de declarações): (a) nenhuma falha de leitura, incluindo o relógio do banco em cada uma das chamadas, dá "seguir" (seguem só as duas combinações sem falha e com a declaração completa); (b) todo "observar" por problema traz alarme em destaque não vazio com o nome. Mutações que removem cada correção fazem a varredura falhar.
  - Registrado sem mudar o comportamento (decisão do dono pendente): declaração de saúde `ok` sobre worker de sinal indireto sem atividade ou sem sinal definido pode dar SEGUIR (bullet "DECISÃO DO DONO PENDENTE" acima).

- Sétima conferência (head 3ec04849). Resultado da conferência: relógio do banco e alarmes nomeados corrigidos (40.000 combinações: 0 "voltar"; 0 "seguir" com algo quebrado; 0 "observar" por problema sem alarme nomeado). Restaram dois pontos e dois detalhes, corrigidos com teste que falha antes e passa depois (`executor.test.ts`, blocos "sétima conferência"; 15 dos testes novos ou alterados falham contra o código do head 3ec04849 e passam depois):
  1. **N1, M11 sem linha de base válida dava OK e SEGUIR** (`regras.ts`, `avaliarM11`; antes, sem `--baseline`, ou com M11 falho na própria linha de base, ficava "só registro, sem julgamento": com 5.000 conversas órfãs, pos-24h e pos-rollback davam "seguir" sem alarme). Decisão: nos modos depois da publicação, M11 sem linha de base válida é "não verificável", com alarme em destaque que nomeia M11 e manda conferir o arquivo de `--baseline` ou gravar a linha de base (`alarmeDeVerificacao`, `executor.ts`), e uma pendência manual; bloqueia "seguir". Na linha de base M11 continua "referência".
     Varredura das demais verificações atrás do padrão "sem base = ok ou referência que deixa seguir" (uma a uma; a lista de quem depende da linha de base gravada é `DEPENDEM_DA_LINHA_DE_BASE` em `regras.ts`, e um teste prova que a linha de base gravada não muda o estado de nenhuma outra):
     - M1: limiar absoluto (esperado 0), sem base. Nada a mudar.
     - M2: compara com a base de 7 dias que a própria consulta traz (`base_janela`); sem histórico a base é 0 e o alarme sai mais fácil, não menos. Nada a mudar.
     - M3: base da própria consulta (`base_pct`); sem ela vale o piso de 0,1%, mais rigoroso. Sem envio de atendimento na janela (`pct` nulo) é "ok" porque não há o que falhar; a queda de volume é julgada por M4. Nada a mudar.
     - M4: base da semana passada, trazida pela consulta. Entrada de org principal sem amostra já é "não verificável" (terceira conferência). Saída e orgs que não são principais com amostra pequena ficam "ok" com a nota "amostra pequena" (não afeta G2): decisão antiga, mantida; ver "Registrado sem mudar" abaixo.
     - M5: erro por limiar absoluto. A queda do agente isolado é só atenção; a linha TOTAL (queda de turnos, base da semana passada) só existe com base de 100 ou mais turnos, e abaixo disso G3 pelo caminho da queda fica "não atingido" sem aviso: ver "Registrado sem mudar".
     - M6: limiar absoluto; só é "referência" na linha de base e no pos-rollback sem `--rollback-mantem-407` (ver "Registrado sem mudar").
     - M7 e M8: limiar absoluto. M9: limiar sobre a porcentagem do total de turnos da própria janela; sem turnos, "ok" (M5 mostra a ausência). M10: informativo por definição, nunca julga.
     - M11: a única que julga SÓ pela comparação com a linha de base gravada: corrigida. Em pos-30min M11 não faz parte do modo, então nenhuma verificação desse modo depende da linha de base (teste confirma que a base ausente ou falha não muda o veredito ali).
  2. **N2, o alarme de API degradada não dizia o que conferir** (`servicos.ts`, `ALARME_API_DEGRADADA`): agora termina com "conferir banco e Redis no provedor e o log da API". A varredura geral passou a exigir que todo alarme em destaque de "observar por problema" contenha uma instrução de conferência (conferir ou verificar), não só o nome; a varredura achou mais um sem ela (eventos da Meta sem organização, que dizia só "avaliar com uma pessoa") e foi corrigido.
  3. **Detalhe, relógio do banco**: `lerRelogioDoBanco` (`servicos.ts`) usa a mesma função de leitura de data (`lerInstante`: fuso explícito e calendário real). Hora sem fuso é ilegível (antes `new Date` a lia no fuso da máquina). O banco real devolve `+00:00` em JSON, que continua lido.
  4. **Detalhe, alarme do M4**: quando falta a linha de entrada de uma org principal (ou há amostra pequena na semana passada), o alarme não manda mais "conferir as permissões"; diz para conferir se a org está recebendo mensagens agora (webhook da Meta, canal conectado, log da API) e repetir com janela maior (`--janela-m4`). Consulta que falha por permissão ou fuso continua mandando conferir as permissões e a conexão.
  - Varredura ampliada: (a) modo x tipo de linha de base (ausente, M11 com erro, sem permissão, com fuso ou válida) x órfãs: depois da publicação, onde M11 roda, sem base válida nunca segue; (b) 14.400 combinações da varredura geral (5 de métricas, com M4 sem amostra, x 6 de workers x 4 da API x 4 do frontend x 6 do relógio do banco, inclusive hora sem fuso, x 5 de declarações) conferem que todo alarme em destaque de "observar por problema" traz verbo de conferência; um teste à parte percorre os alarmes conhecidos em pos-30min, pos-24h e pos-rollback.
  - Registrado sem mudar o comportamento (decisão do dono pendente; fora do escopo desta rodada):
    - M6 no pos-rollback sem `--rollback-mantem-407` fica "referência" e pode dar SEGUIR; a pendência manual avisa que não prova a volta. O julgamento ali não é a linha de base, é o alvo informado. HIPÓTESE de decisão: tratar como "não verificável" até o alvo ser informado.
    - M5 (queda do total) e M4 (saída, orgs não principais) sem base suficiente na semana passada não julgam a queda e não avisam. FATO: a regra de base mínima foi calibrada contra ruído (19 de 232 janelas); trocar por "não verificável" derrubaria o "seguir" nos horários de pouco volume.

### Pendências anotadas

- (i) RESOLVIDA na quinta conferência: o passo "Test (verificação da publicação)" do `checks.yml` roda a suíte em todo push e PR.
- (ii) RESOLVIDA na quinta conferência: a ferramenta fixa o fuso UTC na transação e confere antes das consultas (seção Garantias); não depende mais de a sessão de `crm_leitura` estar em UTC.
- (iii) RESOLVIDA por remoção: o caminho "degraded só por banco" não existe mais; `degraded` é sempre alarme em destaque.
- (iv) Evolução prevista: prova medida de versão e de sinal de vida por serviço pelo registro de sinal de vida da frente #423 (acima).

### Caminhos que dão VOLTAR no modo padrão (`--gatilhos-metricas observacao`): NENHUM

Lista final, depois da quinta conferência. Os dois caminhos que restavam e para onde foram:

| Caminho que existia (`servicos.ts`) | Por que saiu | Hoje |
|---|---|---|
| Fila da Meta parada (`worker-meta-webhook`) | Worker parado OU a API não conseguiu enfileirar (Redis em manutenção, ou PING ok com escrita recusada, sondas S1 e S2): o banco não distingue, então não é atribuível à publicação | Alarme em destaque "fila da Meta sem processar depois da publicação: worker parado OU a API não conseguiu enfileirar (Redis)..." com os números medidos |
| `/api/health` `degraded` por BANCO | Inalcançável com a resposta pública e, mesmo com o detalhe, banco gerenciado fora da aplicação | Alarme em destaque "API degradada: dependência externa..." |
| Versão declarada diferente e ciclo de quedas declarado (removidos na quarta conferência) | Prova declarada por pessoa em arquivo digitado | Alarme em destaque |

**Único "voltar" que sobra:** o modo antigo explícito `--gatilhos-metricas rollback-por-metrica` (gatilho G1 a G5 atingido), **NÃO autorizado durante os 14 dias de observação**, marcado "MODO ANTIGO" no relatório, no motivo e na saída de erro. **Evolução prevista (frente #423, NÃO implementada):** a recomendação automática volta quando houver prova medida de versão e de sinal de vida por serviço (registro de sinal de vida), com a exigência de prova medida, datada, posterior à publicação, atribuível e repetida na segunda leitura.

### Alarmes em destaque para uma pessoa (OBSERVAR, nunca VOLTAR)

| Alarme em destaque | Quando sai | O que a pessoa confere |
|---|---|---|
| "versão DECLARADA por pessoa em <serviço> difere da esperada: declarou X, esperado Y" | SHA declarado válido e diferente do esperado, com ou sem data (inclui um caractere trocado, SHA de outro serviço e SHA esperado digitado errado) | `GIT_SHA` do log de boot do serviço; se `--sha` e o arquivo foram digitados certo |
| "ciclo de quedas DECLARADO por pessoa em <serviço>" | Qualquer `saude: "ciclo_de_quedas"` no arquivo, em qualquer serviço e data, na linha de base ou depois | Log e painel: dependência externa fora (Redis em manutenção) ou ciclo anterior à publicação (a nota diz se a linha de base já o trazia) |
| "sem prova de reinício depois da publicação em <serviço>" | Declaração com `bootEm` anterior ao limite (serviço não reiniciou), ilegível, sem fuso, inexistente no calendário ou no futuro; SHA declarado inválido; declaração de saúde `ok` ignorada pelo mesmo motivo (só depois da publicação) | Log de boot do serviço e a hora digitada |
| "eventos da Meta SEM organização acumulados ...; conferir com uma pessoa se há canal sem organização cadastrada e se o Redis ou o banco estavam fora no recebimento" | 50 ou mais (PROPOSTO) eventos sem organização não processados há mais de 15 min | Canal sem organização, ou Redis/banco fora no recebimento (painel e log da API e do `worker-meta-webhook`); não é fila parada |
| "fila da Meta sem processar depois da publicação: worker parado OU a API não conseguiu enfileirar (Redis); a ferramenta não distingue; conferir o worker-meta-webhook e o Redis agora" (com os números medidos) | 100 ou mais eventos COM organização recebidos depois do limite sem processar há mais de 15 min, nenhum processado entre os recebidos em 20 min, havendo recebidos maduros; com a API `ok` ou não | `worker-meta-webhook` no painel/log e o Redis (memória, modo só leitura, manutenção) |
| "eventos da Meta sem processar: podem ser órfãos..." | 100 ou mais atrasados com organização sem a combinação acima (antigos, ou worker processando, ou sem recebidos maduros) | `worker-meta-webhook` e o Redis no painel/log |
| "serviço(s) obrigatório(s) AUSENTE(S) do arquivo de declarações, que declara outros serviços: ..." | Arquivo existe e declara algum serviço, mas faltam serviços obrigatórios | Completar o arquivo com os 11 serviços (nome digitado errado também causa) |
| "chave de serviço DESCONHECIDA no arquivo de declarações" | Chave fora dos 11 serviços do backend e de `frontend` | Nome digitado errado |
| "valor de saúde DESCONHECIDO no arquivo de declarações" | `saude` diferente de `"ok"` e `"ciclo_de_quedas"` | Corrigir o valor (um `ciclo_de_quedas` errado esconderia o alarme) |
| "fuso UTC da sessão do banco não fixado ou não conferido" | A trava de UTC falhou ou não pôde ser conferida | Conexão `crm_leitura`; repetir antes de confiar no relatório |
| "API não respondeu: verificar agora" | Falha de leitura da API | API e rede |
| "API degradada: dependência externa; voltar a publicação pode não resolver; conferir banco e Redis no provedor e o log da API" e "API em parada graciosa (draining)" | `degraded` (sem causa atribuível à publicação); `draining` | Banco e Redis no provedor e o log da API; para `draining`, quem está reiniciando ou publicando |
| "Saídas do robô pendentes há mais de 5 min" | 20 ou mais no `worker-whatsapp` | Consumidor de pé e freio de envio proativo |
| "relógio do banco indisponível: conferir a conexão de leitura" | `SELECT now()` falhou (erro, vazio, ilegível ou hora SEM fuso explícito) em qualquer das duas chamadas | Conexão `crm_leitura`; repetir. Se foi a primeira chamada, o tempo decorrido do relatório é aproximado pela máquina |
| "<worker> sem atividade em N min: pode ser pouco tráfego no período, provedor de IA fora, IA desligada pelo interruptor geral ou worker parado..." | Worker de sinal direto (`worker-meta-webhook`, `worker-whatsapp`, `worker-automations`) sem atividade em 20 min | Painel/log do worker, tráfego do período, provedor de IA e interruptor geral; não prova falha da publicação |
| "leitura do sinal de vida de <worker> falhou / sem permissão para o papel crm_leitura" | Consulta do sinal com erro comum ou sem permissão (worker com sinal definido) | Conexão e privilégios de leitura; painel/log do worker |
| "frontend: leitura da revisão pública (/api/app-revision) falhou" e "frontend: revisão pública X difere da esperada Y" | Falha de leitura do frontend; revisão diferente da esperada | `/api/app-revision`, painel/log do frontend e o `--sha-frontend` |
| "M1 a M11 (<título>) em ALARME", "NÃO VERIFICÁVEL" ou "a consulta falhou" | Verificação em alarme, sem permissão, fuso não conferido ou com erro | Linhas em alarme em "Detalhe por verificação"; conexão e permissões de leitura |
| "M11 (...) NÃO VERIFICÁVEL: sem linha de base válida de M11 ..." | Depois da publicação (pos-24h e pos-rollback), `--baseline` ausente, ou arquivo em que M11 está ausente ou falhou | O arquivo de `--baseline` (modo linha-de-base, com M11 medido) e, se não houver, gravar a linha de base e rodar de novo com `--baseline` |
| "M4 (...) NÃO VERIFICÁVEL: entrada de org principal sem amostra para julgar (<org>\|in)" | Org principal (Cruzeiro EaD, Cruzeiro Comercial, Dna Work) sem 200 mensagens de entrada na mesma janela da semana passada, ou sem nenhuma linha de entrada | Se a org está recebendo mensagens agora (webhook da Meta, canal conectado, log da API: a entrada pode ter parado) e repetir com `--janela-m4 "2 hours"` |
| "[arquivo-de-declaracoes: conferir o arquivo passado em --declaracoes-versao]" (fim do alarme de chave ou saúde desconhecida) | O item "arquivo-de-declaracoes" em ALARME | O arquivo de declarações |

Caminhos que NUNCA dão VOLTAR (no modo padrão, nada dá): tudo que vem do arquivo de declarações (versão, ciclo de quedas, saúde, serviço ausente, chave desconhecida), `degraded` por qualquer causa, `draining`, fila da Meta (parada, atrasada anterior ao limite, com worker processando ou sem organização), falha de leitura (API, frontend, consulta, permissão), zero atividade de worker, saídas pendentes do `worker-whatsapp`, revisão do frontend diferente, SHA esperado inválido, relógio do banco indisponível, métricas G1 a G5 no modo padrão.

- Gatilhos de workflow conferidos: `build-and-deploy.yml` só roda em push no `main`; push em outros branches e abertura de PR disparam apenas checks, testes de integração e lint.
- Pendentes (fora deste PR): requisito 8 (integração à Fase 0), requisito 9 (mecanismos administrativos), idade máxima de 2 h da recuperação (revisar com o dono), M6 alarma aos 10 e 20 min por janela parcial, e `status_orfao_no_canal` não vale para o SAC (o status chega em outro canal).
