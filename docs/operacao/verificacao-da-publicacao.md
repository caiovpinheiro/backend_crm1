# Verificação automatizada da publicação

Ferramenta somente leitura para conferir uma publicação de produção em quatro momentos: linha de base (antes), 30 minutos depois, 24 horas depois e depois de um rollback. Ela não publica, não reinicia, não escreve no banco e não envia mensagem.

Código: `scripts/ops/release/`. Consultas: `scripts/ops/release/consultas/M01` a `M11` (cada `.sql` tem no cabeçalho o significado, o limiar e a nota de privacidade).

## Garantias

- Banco: só `psql "service=crm_leitura"`, dentro de `BEGIN READ ONLY`. O executor recusa rodar (status 3, sem executar consulta alguma) se o serviço não for `crm_leitura`, se o usuário não for de leitura, se `default_transaction_read_only` não estiver ligado, se for superusuário ou se tiver permissão de escrita em tabela.
- Cada SQL passa por um lint antes de rodar: só `SELECT`/`WITH`, uma instrução, nenhuma coluna proibida (conteúdo de mensagem, `automation_logs.message`/`payload`, textos de `ai_simple_turn_logs`, `waJid`, nome, telefone, e-mail, CPF, comentários livres). `sendError` só entra em `LIKE` com prefixo constante; `error` só em `IS [NOT] NULL`.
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

O momento da publicação é o horário (UTC) em que o workflow `promote-production.yml` terminou, do resumo do run. O frontend não muda numa publicação só de backend: informe o SHA que está em produção. A linha de base mais recente da pasta de saída é usada para comparar (`BASELINE=arquivo.json` força outra). Use `SAIDA_DIR` para escolher a pasta dos relatórios (`.md` e `.json`).

Chamada direta, com todas as opções: `npx tsx scripts/ops/release/verificar-publicacao.ts --modo ... --sha ... --sha-frontend ... [--publicado-em ...] [--baseline ...] [--declaracoes-versao ...] --saida-md ... --saida-json ...`.

Status de saída: `0` seguir, `1` observar, `2` voltar, `3` uso inválido ou conexão recusada.

### O que cada modo roda

| Modo | Consultas | Janela | Observação |
|---|---|---|---|
| linha-de-base | M1 a M11 | 30 min (M1 a M6) e 24 h (M7 a M11) | Grava os números de antes. M6 e M11 viram "referência". O veredito não autoriza publicar. |
| pos-30min | M1 a M6 | 30 min | Com menos de 30 min decorridos a janela ainda cobre o período anterior: o veredito não passa de "observar". |
| pos-24h | M1 a M11 | 30 min e 24 h | Repete M1 a M6 como conferência pontual. |
| pos-rollback | M1 a M6 e M11 | 30 min | M6 vira referência (o #407 saiu). Com a janela parcial, alarme é rebaixado a atenção e o gatilho fica pendente: repita depois de 30 min. |

Todos os modos também verificam saúde HTTP, revisão do frontend, sinal de vida dos workers e declaração de versão por serviço.

## Como ler o veredito

| Veredito | Significa | O que fazer |
|---|---|---|
| **SEGUIR** | Nenhum alarme, atenção, janela parcial, gatilho pendente nem versão sem prova (workers de reinício manual). | Registrar e seguir para o próximo marco. |
| **OBSERVAR** | Há atenção, alarme sem gatilho, consulta com erro ou não verificável, janela parcial, gatilho pendente ou versão sem prova. | Ler a seção "Motivos" do relatório, resolver cada item, repetir a verificação. Alarme fora dos gatilhos: o dono decide. |
| **VOLTAR** | Pelo menos um gatilho objetivo de rollback atingido (G1 a G5). | Seguir a coluna "Alvo" do gatilho. O rollback é decisão e ação do dono. |

Estados de cada verificação: `ok`, `atenção`, `ALARME`, `referência` (valor registrado sem julgamento), `não verificável` (sem permissão ou sem sinal: nunca vira ok), `ERRO` (a consulta falhou: nunca vira ok) e `n/a` (não faz parte do modo).

Para cada serviço o relatório diz "vivo", "parado" ou "não verificável". Sinal direto (webhook da Meta, saída do robô, automações) sem atividade em 20 min é "parado" (alarme). Sinal indireto (campanhas, distribuição, ETL) com atividade é "vivo"; sem atividade fica "não verificável", porque não prova parada. Workers sem permissão de leitura (`worker-leads`, `worker-baileys`) ficam "não verificável" de forma permanente. Reiniciar um contêiner não prova que a imagem mudou: a versão de `worker-campaigns` e `worker-distribution` (reinício manual no Easypanel) só se prova pela linha `[entrypoint] build: GIT_SHA=` do log de boot ou por declaração, e sem essa prova o veredito não passa de "observar".

### Declaração de versão por serviço (ponto de extensão)

Arquivo JSON conferido à mão, passado em `--declaracoes-versao` (ou `DECLARACOES=...` no atalho):

```json
{ "worker-campaigns": { "sha": "abcf6a06", "fonte": "log de boot, conferido em 15/12 10:12" },
  "worker-distribution": { "sha": "abcf6a06", "fonte": "log de boot" } }
```

A frente de integridade das publicações vai trazer a declaração automática. Quando existir, implemente um `ProvedorVersao` (`servicos.ts`) e passe-o ao executor no lugar do arquivo.

## Critérios objetivos de sucesso

Todos, no modo `pos-30min` com 30 min completos e depois no `pos-24h`:

| Critério | Sucesso |
|---|---|
| M1 envio bloqueado por falta de canal | 0 em todas as orgs |
| M2 automações com falha | abaixo de 2x a base da janela (ou menos de 5) |
| M3 falha de envio | até 1,5x a base, por org |
| M4 volume | queda abaixo de 25% em org grande, entrada e saída |
| M5 IA | erro até 0,5%; total de turnos com queda abaixo de 30%; conferência até 60% do limite |
| M6 status de outra org | 0 |
| M7 retentativa retida (24 h) | até 5 por dia |
| M8 conferência (24 h) | até 20 por dia; SAC da EaD (agente 149c50) até 33,9% de transferência com mais de 1.000 turnos |
| M9 degradação (24 h) | `rewrite_timeout` até 2% dos turnos |
| M10 eco de dado pessoal | informativo |
| M11 órfãs no SAC | até 1,2x a linha de base |
| Serviços | API `ok`; revisão do frontend confere; nenhum worker com sinal direto "parado"; fila do webhook sem atraso; versões dos workers de reinício manual provadas |
| Amostra humana (manual, 24 h) | menos de 3 transferências indevidas em 10 |

## Critérios objetivos de rollback

Gatilhos atingidos viram o veredito VOLTAR. A fonte é a seção 5 da análise da publicação conjunta (`fase0_publicacao_2026-12-11/analise_publicacao_conjunta.md`).

| Gatilho | Condição | Alvo |
|---|---|---|
| G1 | M1: 10 ou mais bloqueios em 30 min em qualquer org (somando canais), ou qualquer bloqueio no canal marca 882c37 da Cruzeiro EaD (SAC) | Voltar a `f4fd2c96`. Correção preferida: completar a credencial do canal. `META_ENV_FALLBACK_ORG_IDS=*` não é a solução preferida (compromete o isolamento entre orgs) e só com ordem expressa do dono |
| G2 | M4: entrada com queda acima de 50% em 30 min numa org grande (semana passada com 200 ou mais mensagens na janela), fora de feriado | Voltar a `f4fd2c96` |
| G3 | M5: `pct_erro` acima de 1% (20 ou mais turnos) em 30 min, ou queda do total de turnos acima de 50% contra a mesma janela da semana passada (base de 30 ou mais) | Voltar a `65a98635` |
| G4 | M8: mais de 40 transferências da conferência por dia em um agente, ou transferência do SAC da EaD acima de 38% com mais de 1.000 turnos; ou 3 ou mais indevidas em 10 na amostra humana (manual) | Voltar a `f1f7a94a` |
| G5 | M3: falha de envio acima de 2x a base por 1 h (60 min decorridos, 100 ou mais envios e 10 ou mais falhas na hora) | Voltar a `f4fd2c96` |

Um gatilho cuja janela ainda não completou fica "pendente" e o veredito é "observar": repita a verificação.

## Limiares propostos (a análise não fixou número)

Marcados `PROPOSTO` nos cabeçalhos dos `.sql` e em `regras.ts`: toda a faixa de "atenção"; M2 (atenção acima de 2x a base e 5 ou mais; alarme acima de 4x e 20 ou mais); amostra mínima de "org grande" do M4 (200); bases mínimas do M5 (20 turnos para erro, 30 para o total, 50 por agente); M7 acima de 5; M9 acima de 2%; M11 acima de 1,2x e mínimo de 10. Ajuste em `regras.ts` e no cabeçalho do `.sql` juntos.

Escolha de identificação do SAC da EaD: o agente `149c50`, por eliminação (a análise lista os outros três agentes da EaD como conferência por regras). Na linha de base o `98401a` opera perto de 37% de transferência, e por isso a regra de 38% não vale para ele.

## Limites conhecidos

- A revisão do backend não é pública: `/api/health` sem token só diz `ok` ou `degraded`. A versão por serviço depende da declaração (acima).
- `api-public` e `crm-mcp` não têm endpoint público de saúde documentado. `worker-leads` e `worker-baileys` não têm sinal legível pelo papel de leitura.
- O sinal de vida pelo banco prova que algum processo consome a fila, não qual versão do código escreveu a linha.
- M11 é um retrato do momento (não histórico): só faz sentido comparado com a linha de base.
- Uma janela de 30 min na linha de base é uma amostra única e oscila (por exemplo, a queda de volume do M4 chegou a 32% numa rodada e 22% em outra, sem publicação). Rode a linha de base mais de uma vez.
- Recuperação de mensagens que falharam durante a publicação (M1 e M7 por id de conversa, sem duplicar) é um procedimento humano, tratado à parte; o relatório só lembra a pendência.
