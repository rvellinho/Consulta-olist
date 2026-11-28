# Rampa · Consultas Olist — Fotografia da Arquitetura (2026-11-27)

## Sobre este documento

Isso aqui é uma **fotografia do sistema como ele está hoje** — schema real do banco (lido
direto do Supabase, não copiado de memória), todos os endpoints da API, os crons, os fluxos
do frontend e as regras de negócio organizadas **por assunto**, não por data.

Diferença em relação ao `CLAUDE.md`: o `CLAUDE.md` é um **diário de decisões** — registra o
que mudou, quando, por quê, e os bugs encontrados no caminho (hoje com ~2270 linhas cobrindo
desde 2026-11-18). Esse arquivo aqui (`docs/arquitetura-atual.md`) é o **estado atual**,
sem a história de como chegamos até ele. Serve de base pra uma análise de arquitetura/
otimização (eficiência de chamadas à API, organização do banco, redução de redundância).

**Como manter atualizado**: depois de qualquer mudança estrutural relevante (tabela nova,
endpoint novo, cron novo, fluxo novo no frontend), vale rodar a skill `varredura-arquitetura`
(ver `.claude/skills/varredura-arquitetura/SKILL.md`) pra regerar este documento do zero —
mais simples e mais confiável do que tentar editar incrementalmente um documento desse
tamanho. O `CLAUDE.md` continua sendo a fonte da verdade sobre *por que* cada coisa é como é.

---

## 1. Visão geral

App interno de gestão de crédito que integra o ERP Olist Tiny com um backend Supabase.
Frontend estático (`index.html`, ~3.600 linhas — cresceu bem além dos ~1.000 linhas
originalmente documentados no CLAUDE.md) servido junto com funções serverless da Vercel
(`api/*.js`). Sem build, sem bundler, sem framework — tudo em HTML/CSS/JS inline e CommonJS
puro com `https` nativo do Node.

Duas contas Olist (Rampa e Timbers+Fabrique/"TF") convivem no mesmo app, selecionadas por um
parâmetro `empresa` que percorre toda a stack (frontend → API → credenciais → tabelas).

Cinco grandes áreas funcionais, cada uma com seu próprio ciclo de sincronização:
- **Clientes/Crédito** — consulta e edição de limite de crédito (o módulo original do app)
- **Estoque** — relatório de disponibilidade + catálogo de elegibilidade sincronizado 1x/dia
- **Relatórios de Vendas** — notas fiscais por tipo (produto/serviço/devolução/representação/águia)
- **Financeiro (DRE)** — demonstrativo de resultado gerencial, por competência/caixa misto
- **CMV Paralelo** — reconciliação de estoque (fórmula clássica) cruzada contra o CMV do DRE

## 2. Stack e deploy

- **Frontend**: `index.html` único, sem framework.
- **Backend**: Vercel Serverless Functions, Node.js/CommonJS, só `https` nativo (sem SDK da Olist).
- **Banco**: Supabase (Postgres + PostgREST), projeto `oxkogbiydwjufdimtfnw` — **compartilhado
  com pelo menos outras duas aplicações** (ver seção 4.4).
- **ERP**: Olist Tiny — API v2 (`api2/*.php`, token fixo) para leitura, API v3
  (`public-api/v3/*`, OAuth2) para escrita e leituras em lote.
- **Plano Vercel**: Hobby — limites que moldam várias decisões de arquitetura (ver seção 7.4).
- **Sem CI/CD formal**: deploy é o próprio `git push` pro branch que a Vercel monitora; não
  há suite de testes automatizados.

## 3. Banco de dados (Supabase) — schema verificado ao vivo

Projeto `oxkogbiydwjufdimtfnw`, schema `public`. **27 tabelas no total**, das quais **22
pertencem a este app**; as outras 5 (`reuniao_*`: `reuniao_areas`, `reuniao_perfis`,
`reuniao_semanas`, `reuniao_indicadores`, `reuniao_lancamentos`, `reuniao_metas` — na
verdade 6, não 5) são de **outro app do Rafael** que roda no mesmo projeto Supabase. Achado
nesta varredura: existe também um **schema `sankhya`** (fora de `public`) com pelo menos 3
funções (`admin_create_user`, `admin_delete_user`, `is_admin`/`is_admin_or_financeiro`) —
indício de uma **terceira aplicação** compartilhando este mesmo projeto Supabase, nunca
mencionada no CLAUDE.md. Não investigado a fundo (fora do escopo deste app), mas relevante
pra qualquer decisão futura sobre isolar/migrar o banco deste projeto pra um Supabase próprio.

Todas as 22 tabelas deste app têm **RLS ligado e sem nenhuma policy** (deny-all pra
`anon`/`authenticated` — confirmado via advisor do Supabase nesta varredura, 22 achados
`rls_enabled_no_policy`, todos nível INFO/esperado). O backend sempre usa a `service_role` key
(`SUPABASE_KEY`), que ignora RLS. Nenhuma tabela deste app tem policy nenhuma — é proposital.

### 3.1 Clientes / Crédito

| Tabela | Chave | Campos-chave | Observação |
|---|---|---|---|
| `analises_credito` | `id` (serial) | `cliente_id`, `data_analise`, `anotacoes`, `ultimo_usuario`, `empresa` | 7.971 linhas. Chave lógica é `cliente_id` (CNPJ/CPF limpo) + `empresa`, não `id`. |
| `usuarios` | `id` (serial) | `login` (unique), `senha` (texto puro, sem hash), `perfil` (admin/analista/visualizador), `ativo`, `empresas` (jsonb) | 4 linhas. Login/senha em texto puro é uma decisão aceita, não um descuido pendente. |
| `olist_contatos` | `(id, empresa)` | `codigo`, `nome`, `fantasia`, `tipo_pessoa`, `cpf_cnpj`, `cpf_cnpj_limpo`, `endereco/numero/complemento/bairro/cep/cidade/uf`, `email`, `fone`, `id_vendedor`, `nome_vendedor`, `situacao`, `data_criacao_olist` | ~9.7k linhas (8.571 Rampa + 1.175 TF, 2026-11-27). Espelho full-refresh do cadastro (Fase 1 de `plano-otimizacao-arquitetura.md`) — a busca/listagem da aba Clientes lê daqui, nunca mais da Olist ao vivo; o detalhe (`?id=`, limite de crédito) continua ao vivo de propósito. |
| `olist_vendedores` | `(id, empresa)` | `nome`, `situacao` | 14 linhas (7 Rampa + 7 TF). |

### 3.2 Estoque

| Tabela | Chave | Campos-chave | Observação |
|---|---|---|---|
| `estoque_catalogo` | **sem PK declarada** (lógica: `produto_id`+`empresa`) | `produto_id`, `sku`, `nome`, `categoria`, `fornecedor`, `elegivel`, `motivo_exclusao`, `custo_atual`, `ativo`, `empresa` | 1.100 linhas. A ausência de PK/unique constraint real (`primary_keys: []`) é um ponto de atenção — nada no banco impede duplicar `produto_id`+`empresa`; a consistência depende só da lógica do upsert em `api/estoque-sync-diario.js`. |
| `estoque_sync_status` | `empresa` | `em_andamento`, `pendentes` (jsonb), `ids_do_dia`, `processados`, `ultima_tentativa_em`, `ultimo_erro` | 2 linhas (uma por empresa). Checkpoint do cron diário. |
| `estoque_saldo_mensal` | `(empresa, ano, mes, produto_id)` | `quantidade`, `sku` | 2.769 linhas. Importado manualmente do `.xls` "Saldos em Estoque" da Tiny — não há endpoint de API pra isso. |
| `estoque_movimentos_mensal` | `id` (identity) | `empresa, ano, mes, produto_id, tipo` (compra/venda/devolucao_compra/devolucao_venda), `origem_id`, `quantidade`, `custo_unitario`, `custo_total`, `data`, `data_prevista`, `divergente_data` | 1.211 linhas. Alimenta só o CMV Paralelo, nunca o DRE. |
| `estoque_fretes_ctes` | `id` (identity) | `empresa, nota_id` (unique implícito), `valor_frete`, `numero_pedido_detectado`, `ordem_id`, `vinculo_manual` | 7 linhas. CTe de frete vinculada manual ou automaticamente a uma OC. |
| `olist_ordens_compra` | `(id, empresa)` | `numero`, `data`, `data_prevista`, `situacao`, `desconto`, `frete`, `total_produtos`, `total_pedido_compra`, `contato_id/nome`, `categoria_id/nome`, `itens` (jsonb) | 160 linhas (88 Rampa + 72 TF, 2026-11-27). Espelho de TODAS as ordens de compra, qualquer situação — alimenta `buscarComprasPendentesLocal` (relatório de Estoque) e `buscarOrdensCompraAtendidasDoMes`/`buscarOrdemPorNumero` (CMV Paralelo, `api/financeiro.js`), ambos antes ao vivo. Fase 1 de `plano-otimizacao-arquitetura.md`. |
| `olist_sync_status` | `(empresa, entidade)` | `em_andamento`, `ultima_tentativa_em`, `ultimo_erro`, `concluido_em`, `total_sincronizado` | Checkpoint dos syncs de espelho (`contatos`, `vendedores`, `ordens_compra`) — mesmo desenho de `estoque_sync_status`/`financeiro_sync_status`. |

### 3.3 Financeiro (DRE)

| Tabela | Chave | Campos-chave | Observação |
|---|---|---|---|
| `financeiro_plano_contas` | `codigo_grupo` | `linha_dre`, `regime` (competencia/caixa/manual), `entra_dre`, `fonte_tiny` | 20 linhas, seed manual, **sem** coluna `empresa` (compartilhado pelas duas empresas). |
| `financeiro_categorias` | `(empresa, categoria_id)` | `codigo_grupo`, `codigo_leaf`, `grupo_raw`, `descricao_raw`, `forca_manual` | 188 linhas. Cache de `GET /categorias-receita-despesa`, sincronizado 1x/dia. |
| `financeiro_mensal` | `id` (serial) | `empresa, ano, mes, codigo_grupo, categoria_id, titulo_tipo, titulo_id, valor, origem, regime, intercompany, descricao, historico, data_emissao, data_pagamento` | 1.422+ linhas. **Uma linha por título/NF**, nunca pré-somado. `titulo_tipo` aceito: `receber, pagar, cmv, cmv_devolucao, devolucao, ajuste_conciliacao, nf_produto, nf_servico` (o CHECK ainda permite `ajuste_conciliacao`, que é legado — nenhum código grava mais isso). **`cmv`/`cmv_devolucao` (desde 2026-11-27)**: o grupo `4.01` (renomeado "Custo da Mercadoria Vendida (CMV)") passou a somar por NF em `relatorio_cache` — a mesma fonte que já alimenta a receita por NF (grupo 1.01) — em vez de listar nota de venda direto na Olist V2; isso garante paridade nota-a-nota entre receita e CMV (toda NF de receita tem uma linha de CMV correspondente, e vice-versa) e elimina uma chamada duplicada que a função antiga fazia. `origem` aceito: `tiny_caixa, tiny_competencia, tiny_historico, manual, tiny_notas_itens, relatorio_cache, ajuste_conciliacao` — **`tiny_historico` ainda é permitido pelo CHECK apesar de o mecanismo que o gerava ter sido removido por completo em 2026-11-26** (constraint não foi estreitada; não há risco prático, é só uma folga que sobrou). **Toda escrita passa por `upsertMensal`** (usada por CMV, receita por NF e contas a pagar) — até 2026-11-27 essa função não checava o status HTTP da gravação no Supabase, então um lote recusado silenciosamente perdia dado sem erro nenhum (achado reprocessando o CMV: 27 notas ficaram órfãs); corrigido pra lançar erro em `status >= 300`, caindo na mesma fila de retentativa que erro de rede já usava. |
| `financeiro_lancamentos_manuais` | `id` (serial) | `empresa, ano, mes, codigo_grupo, categoria_id, subitem, valor, observacao, usuario` | 61 linhas (59 são as parcelas do 6.02.03 lançadas nesta mesma sessão). |
| `financeiro_sync_status` | `empresa` | `em_andamento, pendentes, processados, total, ultima_tentativa_em, ultimo_erro` | 2 linhas. Checkpoint do sync diário financeiro (contas a pagar/receber + CMV). |
| `financeiro_custo_mensal` | `(empresa, produto_id, ano, mes)` | `custo`, `congelado_em` | 173 linhas. Congelamento do custo usado no CMV de um mês já fora da janela de reprocessamento. |
| `financeiro_intercompany_alocacoes` | `(empresa_origem, titulo_tipo, titulo_id)` | `valor_alocado`, `empresa_destino`, `codigo_grupo_destino`, `leaf_destino`, `nota` | 16 linhas. Alocação manual de despesa intercompany Rampa↔TF. |
| `financeiro_impostos_titulos` | `(empresa, titulo_id)` | `codigo_grupo, categoria_id, origem, historico, valor, data_vencimento, mes_competencia, confirmado, pago_manual` | 10 linhas. Catalogação manual de 5.01/5.02 — só título `confirmado=true` entra no DRE. |
| `financeiro_titulos_revisados` | `id` (identity) | `empresa, titulo_id, revisado_em` | 430 linhas. Checkpoint de "já avaliado" do sync de Impostos (todo título, vire imposto ou não). |

### 3.4 Relatórios de Vendas

| Tabela | Chave | Campos-chave | Observação |
|---|---|---|---|
| `relatorio_cache` | `id` (identity), unique `(tipo, numero_nota, empresa)` | `tipo` (produto/servico/devolucao/representacao/aguia), `id_olist`, `data`, `vendedor`, `valor`, `cliente_cnpj`, `cliente_razao_social`, `responsavel`, `empresa` | 1.401 linhas. Fonte da aba Relatórios, da receita por NF do DRE (grupo 1.01, desde 2026-11-24) **e**, desde 2026-11-27, do CMV por NF (grupo 4.01) — a mesma tabela agora alimenta os dois lados do Lucro Bruto. |
| `relatorio_cache_status` | `empresa` (unique), `id` smallint | `ultima_atualizacao`, `sincronizado_desde` | 2 linhas. |
| `alteracoes_relatorio` | `id` (identity) | `tipo_nota, numero_nota, vendedor, data_emissao, observacao` | 3 linhas. **Não documentada no índice de tabelas do CLAUDE.md** — registra correções manuais de vendedor/data numa nota específica, usada pela tela de Relatórios (CRUD via `api/alteracoes.js`). |
| `vendedor_responsavel` | `id` (identity) | `vendedor, tipo, responsavel` | 7 linhas. Também fora do índice do CLAUDE.md — mapeia vendedor → responsável (carteira) pra agrupar o relatório por responsável em vez de por vendedor individual. |
| `contatos_propostas` | `id` (identity), unique `(ano, mes, carteira)` | `contatos, propostas, atualizado_por` | 0 linhas hoje. Lançamento manual mensal, Rampa-only. |

### 3.5 Infra / OAuth

| Tabela | Chave | Observação |
|---|---|---|
| `tokens_oauth` | `id` (texto: `olist_refresh_token_rampa`/`_tf`) | 2 linhas. Refresh token OAuth2 V3, rotativo. |

### 3.6 Nota sobre o índice de tabelas do CLAUDE.md

O índice de 16 tabelas na seção "Estrutura do banco Supabase" do CLAUDE.md está **desatualizado**
— reflete o estado em 2026-11-24 (quando o RLS foi ligado). Faltam lá: `alteracoes_relatorio`,
`vendedor_responsavel`, `relatorio_cache`, `relatorio_cache_status` (essas duas já existiam antes,
mas nunca entraram nessa lista específica), `financeiro_impostos_titulos`,
`financeiro_titulos_revisados`, `estoque_fretes_ctes` (as 3 últimas foram criadas depois do RLS,
mas documentadas em outras seções do mesmo arquivo — só não voltaram pra atualizar a lista).

## 4. Mapa de endpoints (`api/*.js`)

Todo endpoint é um módulo CommonJS isolado, exportando `async (req, res) => {...}` — não há
roteador compartilhado. Boilerplate (`httpsRequest`, `parseJSON`, `parseBody`, headers do
Supabase) é duplicado em quase todo arquivo — reconhecido no próprio CLAUDE.md como dívida
técnica aceita, nunca extraído pra um helper comum (o projeto só tem 4 arquivos em `_lib/`).

| Arquivo | Método/`?acao=` | Função | Fala com a Olist? |
|---|---|---|---|
| `contatos.js` | `GET ?login=&senha=` | Login — checa `usuarios`, cruza com `empresas` do usuário | Não |
| | `GET` sem `id` | Busca/pesquisa de contatos (paginada) — **lê o espelho `olist_contatos`, nunca mais a Olist ao vivo** (Fase 1, 2026-11-27) | Não |
| | `GET ?id=` | Detalhe de um contato (limite de crédito ao vivo) | V2 |
| | `GET`/`POST`/cron `?acao=sync-diario` | Sync diário do espelho `olist_contatos`+`olist_vendedores` (full refresh) | V2 (contatos) + V3 (vendedores) |
| `salvar.js` | `POST` | Salva uma análise de crédito: atualiza limite na Olist V3 + upsert em `analises_credito` | V3 (escrita) |
| `importar.js` | `POST` | Versão em lote de `salvar.js`, por CNPJ, para importação de planilha | V2 (busca) + V3 (escrita) |
| `estoque.js` | `GET ?acao=relatorio` | Relatório de estoque: catálogo (Supabase) + saldo (V3, paginado) + compras pendentes (**espelho `olist_ordens_compra`, desde 2026-11-27**) | V3 (só saldo) |
| | `GET`/cron `?acao=sync-ordens-compra` | Sync diário do espelho `olist_ordens_compra` (full refresh, qualquer situação) | V3 |
| `estoque-sync-diario.js` | `GET` sem cron header | Status-only (não processa) | Não |
| | `GET`/`POST` com `x-vercel-cron-schedule` OU `POST` manual | Roda/retoma o sync diário de catálogo (classificação V2 produto a produto) | V2 |
| `financeiro.js` | `GET ?acao=dre` | Monta o DRE completo (ver `montarDRE`) | Não (só lê Supabase) |
| | `GET ?acao=titulos` | Drill-down de títulos por grupo/leaf | Não |
| | `GET ?acao=impostos-titulos` | Lista títulos catalogados em Impostos | Não |
| | `PATCH ?acao=imposto-titulo` | Edita mês de competência/confirmado/pago de um título de imposto | Não |
| | `GET ?acao=plano-contas` | Devolve plano de contas + categorias por empresa | Não |
| | `GET ?acao=estoque-cmv-paralelo` | Relatório de reconciliação (ver seção 6) | Não |
| | `GET ?acao=estoque-ctes` | Lista CTes de frete do mês | Não |
| | `POST ?acao=estoque-saldo-importar` | Importa saldo mensal (do `.xls` da Tiny) | Não |
| | `POST ?acao=estoque-movimentos-sync` | Sincroniza compras (OC) + vendas (notas) do mês pro CMV Paralelo | V2 + V3 |
| | `POST`/`DELETE ?acao=estoque-cte-vincular/-desvincular` | Vincula/desvincula CTe a uma OC | V3 (busca por número) |
| | `POST`/`DELETE ?acao=intercompany-alocacao` | CRUD de alocação intercompany manual | Não |
| | `POST`/`PUT`/`DELETE` sem `acao` | CRUD de `financeiro_lancamentos_manuais` | Não |
| | cron: `?acao=sync-diario` | Sync diário de contas a pagar/receber + CMV + receita por NF | V2 + V3 |
| | cron: `?acao=impostos-sync` | Sync diário de catalogação de impostos (5.01/5.02) | V3 |
| `relatorios.js` | `GET ?acao=vendas/entradas/servicos/representacao/aguia` | Coleta ao vivo (acionada pela tela, com progresso) | V2 |
| | `GET ?acao=*-detalhe` / `?acao=nota` | Detalhe de uma nota/pedido específico | V2 |
| | `GET ?acao=cache` | Lê o cache já processado (rápido, sem Olist) | Não |
| | `POST ?acao=cache-salvar` | Grava no cache (delete-then-insert por período) | Não |
| | cron: `?acao=sync-diario` | Sync diário (últimos 7 dias) + revalidação (últimos 45 dias) | V2 |
| `alteracoes.js` | `GET`/`POST`/`PUT`/`DELETE` | CRUD de `alteracoes_relatorio` | Não |
| `lancamentos.js` | `GET`/`POST`/`PUT`/`DELETE` | CRUD de `contatos_propostas` | Não |
| `usuarios.js` | `GET`/`POST`/`PUT`/`DELETE` | CRUD de `usuarios` | Não |
| `ping.js` | `GET ?empresa=` | Força a renovação do token OAuth V3 (cron, 2x/dia) | V3 (token) |
| `callback.js` | `GET ?code=&state=` | Troca inicial do código OAuth por tokens (setup manual, uma vez por empresa) | V3 (token) |

### 4.1 Padrão comum entre os endpoints "grandes"

`estoque-sync-diario.js`, `financeiro.js` (ambas as rotas de cron) e `relatorios.js` seguem o
mesmo esqueleto: checagem do header `x-vercel-cron-schedule` antes de qualquer curto-circuito
por método HTTP → leitura de status/checkpoint → processamento em lote com pausa/retentativa
→ gravação de checkpoint a cada N itens → `maxDuration` do `vercel.json` como limite de
orçamento por chamada, retomando na próxima chamada.

## 5. Bibliotecas compartilhadas (`api/_lib/*.js`)

- **`empresas.js`** (29 linhas) — mapa `EMPRESAS` (rampa/tf) → env vars; `getConfigEmpresa(empresa)`.
- **`olist-auth.js`** (64 linhas) — `getAccessToken(empresa)`: lê refresh token do Supabase,
  troca na Tiny, salva o novo refresh token se ele rotacionou. Único lugar que faz isso (antes
  era duplicado em 4 arquivos).
- **`estoque-classificacao.js`** (18 linhas) — `classificarProduto(prod)`: a única regra de
  "isso é serviço/representação/elegível" do projeto, usada tanto no sync diário quanto no
  relatório ao vivo.
- **`relatorio-coleta.js`** (449 linhas, ~34 funções) — toda a lógica de coleta/cache/
  revalidação de Relatórios de Vendas, compartilhada entre a coleta ao vivo (`relatorios.js`)
  e o cron diário.

`api/financeiro.js` (2.585 linhas, ~65 funções) é, de longe, o maior arquivo do projeto — e
o único que **não** tem nenhuma lógica extraída pra `_lib/`, apesar de concentrar 4
responsabilidades bem distintas: DRE/CRUD, sync diário financeiro, catalogação de impostos, e
CMV Paralelo (saldo+movimentos+CTes). Ver seção 9.

## 6. Automações (cron) — `vercel.json`

Todos os horários abaixo são UTC (BRT = UTC−3).

| Horário UTC | Rota | O que faz |
|---|---|---|
| 05:30 | `/api/contatos?acao=sync-diario` | Sync de espelho contatos+vendedores — Rampa |
| 05:45 | `/api/contatos?acao=sync-diario&empresa=tf` | Idem — TF |
| 06:00 | `/api/ping` | Renova token OAuth V3 — Rampa |
| 06:05 | `/api/ping?empresa=tf` | Idem — TF |
| 06:00 | `/api/relatorios?acao=sync-diario` | Sync de Relatórios — Rampa |
| 06:10 | `/api/relatorios?acao=sync-diario&empresa=tf` | Idem — TF |
| 06:30 | `/api/estoque-sync-diario` | Sync de catálogo de Estoque — Rampa |
| 06:50 | `/api/estoque-sync-diario?empresa=tf` | Idem — TF |
| 06:55 | `/api/estoque?acao=sync-ordens-compra` | Sync de espelho ordens de compra — Rampa |
| 07:00 | `/api/estoque?acao=sync-ordens-compra&empresa=tf` | Idem — TF |
| 07:40 | `/api/financeiro?acao=sync-diario` | Sync financeiro (contas+CMV+receita) — Rampa |
| 08:00 | `/api/financeiro?acao=sync-diario&empresa=tf` | Idem — TF |
| 08:20 | `/api/financeiro?acao=impostos-sync` | Sync de catalogação de Impostos — Rampa |
| 08:40 | `/api/financeiro?acao=impostos-sync&empresa=tf` | Idem — TF |

Ordem deliberada (Contatos → Relatórios → Estoque (+ordens de compra) → Financeiro → Impostos,
Rampa sempre antes de TF): os espelhos (contatos/vendedores/ordens de compra) ficam frescos antes
de quem os lê (financeiro lê ordens de compra); custo do produto usado no CMV fica fresco no
mesmo dia; e, como Rampa/TF usam tokens Olist **separados**, não há concorrência de rate-limit
entre empresas — só dentro da mesma conta.

`maxDuration`/`memory` por função (`vercel.json`):

| Função | memory | maxDuration |
|---|---|---|
| `api/salvar.js` | 256 | padrão (10s) |
| `api/contatos.js` | 256 | 300s (sync de ~8,6k contatos Rampa) |
| `api/estoque.js` | 256 | 60s |
| `api/relatorios.js` | 256 | 60s |
| `api/estoque-sync-diario.js` | 256 | 300s |
| `api/financeiro.js` | 256 | 300s |

Nenhum cron se auto-encadeia via HTTP (bloqueado pela Vercel com `508 Loop Detected`,
documentado em CLAUDE.md) — todo processamento longo usa checkpoint em tabela + retomada na
próxima chamada (cron do dia seguinte, ou clique manual no botão correspondente da tela).

**12 funções serverless hoje** (`ls api/*.js | wc -l`), no limite do plano Hobby (máx. 12 por
deploy) — qualquer endpoint novo precisa ser absorvido num arquivo existente (via `?acao=`
novo) ou vai falhar o deploy.

## 7. Padrões de resiliência contra a Olist

- **Rate limit**: 60 req/min por CONTA Olist (confirmado ao vivo via header `x-limit-api`,
  2026-11-26) — compartilhado com Mercos (só Rampa) e Nuvemshop (Rampa e TF). O projeto usa
  só ~metade (`PACE_MS` = 2000ms entre chamadas, ~30/min), de propósito, pra deixar margem.
- **Backoff em bloqueio**: ao detectar o padrão de erro de bloqueio da Olist, pausa 15s antes
  de continuar (em vez de insistir no mesmo ritmo).
- **Toda chamada de listagem/paginação precisa checar `status === 200` e `itens` como array**
  — tratar erro como "lista vazia"/"fim da paginação" foi a causa-raiz de pelo menos 4 bugs
  distintos já documentados (estoque zerado, títulos financeiros fantasmas, impostos que nunca
  terminavam de sincronizar). Ver "Erros conhecidos" no CLAUDE.md, itens 7, 10, 11.
- **Checkpoint por frescor**: quando um sync não cabe numa chamada só (orçamento de
  `maxDuration`), cada item processado precisa deixar um registro de "já visto" — mas numa
  tabela que recebe **todo** resultado, não só os que "deram em algo" (bug corrigido em
  Impostos: `financeiro_titulos_revisados` existe só por isso).

## 8. Frontend (`index.html`, ~3.615 linhas)

Sem framework/build — tudo inline. Estrutura:

- **Autenticação**: `POST /api/contatos?login=&senha=` → sessão em `sessionStorage["sessao"]`.
  Falha de rede cai em modo DEMO (dados fixos, sem tocar no backend).
- **Seleção de empresa**: `empresaAtual` (global), persistida em
  `sessionStorage["empresaEscolhida"]`, trocável pelo seletor no cabeçalho.
- **Abas** (via `.hidden`, não rotas): `aba-clientes` (default), `aba-importar`,
  `aba-estoque`, `aba-relatorios`, `aba-usuarios`, `aba-financeiro-dre`, `aba-cmv-paralelo`,
  `aba-impostos` — 8 no total (o CLAUDE.md descreve 5, mais 2 submenus; na prática o DOM tem
  8 divs de aba distintas hoje, incluindo CMV Paralelo e Impostos que nasceram depois da
  última vez que a seção "Frontend" do CLAUDE.md foi revisada de ponta a ponta).
- **Navegação**: `tab-clientes`, `tab-estoque` direto; `tab-configuracoes` (dropdown:
  Usuários + Importar) e `tab-financeiro` (dropdown: DRE + CMV Paralelo + Impostos +
  Lançamentos) — ambos admin-only.
- **Perfis**: `admin` (tudo), `analista` (Clientes + Estoque), `visualizador` (Clientes
  somente leitura).

Chamadas de API por aba (contagem de pontos de `fetch` distintos no código, não de chamadas
em runtime):

| Aba | Endpoints chamados |
|---|---|
| Clientes | `contatos` (busca/detalhe), `salvar` |
| Importar | `contatos` (CNPJ), `importar` (lote de 10) |
| Estoque | `estoque?acao=relatorio`, `estoque-sync-diario` (status + forçar) |
| Usuários | `usuarios` (CRUD) |
| Relatórios | `relatorios` (7 `acao`s de coleta ao vivo + `cache`/`cache-salvar`), `contatos` (busca cliente), `alteracoes` (CRUD) |
| Financeiro/DRE | `financeiro?acao=dre/titulos/plano-contas/intercompany-alocacao`, `lancamentos` (CRUD) |
| CMV Paralelo | `financeiro?acao=estoque-cmv-paralelo/estoque-ctes/estoque-saldo-importar/estoque-movimentos-sync/estoque-cte-vincular/-desvincular` |
| Impostos | `financeiro?acao=impostos-titulos/imposto-titulo/impostos-sync` |

## 9. Multi-empresa (Rampa × TF)

Já documentado em detalhe no CLAUDE.md (seção "Multi-empresa") — aqui só o resumo
estrutural, verificado nesta varredura:

- Credenciais isoladas por empresa (`OLIST_TOKEN[_TF]`, `OLIST_CLIENT_ID[_TF]`, etc.),
  resolvidas via `api/_lib/empresas.js`.
- Toda tabela correlacionada à Olist tem coluna `empresa` (default `'rampa'`) — confirmado
  presente em todas as 22 tabelas deste app, exceto `financeiro_plano_contas` (compartilhada
  de propósito) e `tokens_oauth`/`financeiro_titulos_revisados`/`financeiro_impostos_titulos`
  (usam `empresa` como parte da chave, não como filtro simples — mesma ideia).
  `usuarios.empresas` (plural, jsonb) é o único caso de "lista de empresas" em vez de uma só.
- Clientes/Importar ficam escondidos na UI quando `empresaAtual !== "rampa"` — mas o backend
  já aceita `empresa=tf` nesses endpoints (só não testado/habilitado na tela).
- Relatórios/Lançamentos (`contatos_propostas`) continuam Rampa-only por decisão deliberada.

## 10. Regras de negócio consolidadas (por módulo)

Esta seção resume as regras **vigentes hoje** — o "porquê" histórico de cada uma está no
CLAUDE.md, que deve continuar sendo a referência pra entender a motivação ou reabrir uma
decisão.

### 10.1 Olist — V2 vs V3
Escritas sempre V3. Leituras historicamente V2, exceto onde V3 oferece leitura em lote
(`/estoque`, `/ordem-compra`) e os campos não exigem a V2 (classificação de produto só sai
pela V2). `limiteCredito` sempre na raiz do payload V3, nunca em `dadosAdicionais`. Limite
R$0,00 é sempre enviado como R$1,00.

### 10.2 DRE — regime contábil
Receita e impostos sobre venda: competência. Despesas: caixa. Receita (1.01, todas as
empresas) e CMV (4.01, "Custo da Mercadoria Vendida (CMV)", desde 2026-11-27) vêm da **mesma
fonte**: NF em `relatorio_cache`, nunca de título de contas a receber/pagar nem de listagem
direta de nota na Olist — título de receita é sempre excluído de `financeiro_mensal`. O CMV se
divide em dois leafs sintéticos, Vendas (nota × custo do produto) e Devoluções (nota de entrada
do cliente, valor negativo) — a soma dos dois é o CMV final, e a mesma NF que gera receita
sempre gera uma linha de CMV correspondente (paridade verificada, não só esperada). Impostos
(5.01/5.02): catalogação manual obrigatória, nada entra automático.

### 10.3 Intercompany Rampa↔TF
Automático só pra receita/CMV de venda Rampa→TF (grupos 1.01/4.01): Real sempre cheio,
Intercompany com o mesmo valor negado (líquido zero na coluna Ajustado dessas linhas).
Despesa: sempre manual, via `financeiro_intercompany_alocacoes` — Real sempre bruto,
Intercompany negativo na origem/positivo no destino (nunca split no bruto).

### 10.4 CMV Paralelo
Fórmula clássica (Estoque Inicial + Compras − Estoque Final) calculada **de forma
independente** do CMV do DRE (nota × custo) — a divergência entre os dois é esperada e é
o próprio objetivo do relatório, não um erro a zerar.

### 10.5 Limites de retenção da Olist
A API da Olist tem uma janela de retenção de 24 meses (rolante, baseada na `data` de emissão
do título) que afeta somente a **listagem** — busca direta por ID sempre funciona. Título
fora da janela precisa ser lançado manualmente em `financeiro_lancamentos_manuais`.

## 11. Catálogo de padrões de bug (referência rápida)

O CLAUDE.md documenta 14 "Erros conhecidos" numerados. Agrupando por padrão estrutural (o
que mais importa pra uma análise de arquitetura, já que o mesmo padrão se repetiu várias
vezes em código novo):

1. **Erro HTTP/corpo-de-erro tratado como dado vazio** (itens 7, 10 do CLAUDE.md) — qualquer
   chamada nova à Olist que não checa `status`/`itens` explicitamente.
2. **Upsert com `merge-duplicates` usado pra acumular, nunca pra substituir** (item 6) —
   quebra sempre que a granularidade da chave não é fina o suficiente.
3. **Caminho novo que não desliga o caminho antigo que ele substitui** (item 9) — gera
   duplicação até alguém notar.
4. **Checkpoint por frescor amarrado a uma tabela que só recebe parte dos resultados**
   (item 11) — trava silenciosamente num subconjunto dos dados.
5. **Campo de "última atividade" sobrescrito por um PATCH que reenvia o objeto inteiro**
   (item 13) — qualquer função que lê-e-regrava estado precisa nunca carregar um campo que
   outra função já escreve via PATCH parcial.
6. **Função de ESCRITA compartilhada sem checar status HTTP** (item 14, achado 2026-11-27) —
   mesma categoria do item 1, mas do lado de dentro: `upsertMensal` (usada por CMV, receita por
   NF e contas a pagar em `api/financeiro.js`) gravava no Supabase sem checar se a gravação deu
   certo; um lote recusado silenciosamente (27 notas de CMV) desaparecia sem erro nenhum.
   "É só gravar no nosso próprio banco" não dispensa a mesma checagem que já existe pra leitura
   da Olist.

Esses 6 padrões são o material mais útil pra revisar código novo antes de publicar — mais do
que os 14 itens individuais.

## 12. Pontos de atenção observados nesta varredura

Estes são achados **factuais** da varredura (não é ainda a análise de otimização em si —
essa fica pro próximo passo, usando este documento como base):

- **`estoque_catalogo` sem PK/unique real** (seção 3.2) — a integridade de `produto_id`+
  `empresa` depende só do código do upsert, nunca do banco.
- **`api/financeiro.js` concentra 4 responsabilidades** (DRE, sync diário, impostos, CMV
  Paralelo) em 2.585 linhas e ~65 funções, sem nada extraído pra `_lib/` — é o único módulo
  grande do projeto que não segue o padrão de separar coleta (`_lib/relatorio-coleta.js`) da
  rota HTTP. Isso é também efeito direto do limite de 12 funções serverless do Hobby, que
  empurra tudo pro mesmo arquivo em vez de permitir arquivos novos.
- **Boilerplate duplicado** (`httpsRequest`, `parseJSON`, `parseBody`, headers do Supabase)
  em praticamente todo arquivo de `api/*.js` — só `getAccessToken` foi consolidado.
- **`index.html` cresceu 3,6x** do tamanho original documentado (de ~1.000 para ~3.615
  linhas) sem nenhuma divisão em módulos — único arquivo pra HTML+CSS+JS do app inteiro.
- **`CLAUDE.md` com ~2.270 linhas** — extremamente valioso como registro histórico, mas
  cada sessão nova paga o custo de carregar o arquivo inteiro: é o principal motivo de este
  documento existir separadamente, com estado atual sem a narrativa cronológica.
- **Terceiro schema (`sankhya`) achado no mesmo projeto Supabase** (seção 3) — nunca
  mencionado antes; junto com `reuniao_*`, confirma que este Supabase hospeda pelo menos 3
  aplicações distintas no mesmo projeto.
- **Rate limit da Olist é por conta, compartilhado com Mercos/Nuvemshop** — qualquer
  otimização de "fazer menos chamadas" neste projeto só ajuda até certo ponto; o teto real
  depende de integrações fora do nosso controle.
- **Nenhuma suíte de testes automatizados** — toda verificação de regressão até hoje foi
  manual, ao vivo, via `vercel dev` contra produção (prática já estabelecida e documentada
  no CLAUDE.md, mas vale registrar como característica estrutural, não só como nota de rodapé).
- **Receita e CMV do DRE agora compartilham fonte (`relatorio_cache`) e função de escrita
  (`upsertMensal`)** (seção 10.2) — ganho de consistência (paridade garantida nota-a-nota), mas
  também acoplamento: um bug em `upsertMensal` afeta os dois ao mesmo tempo, como já aconteceu
  (seção 11, padrão 6). Vale lembrar disso antes de adicionar um terceiro consumidor na mesma
  função sem reforçar os testes manuais de paridade.
- **Fase 1 do plano de otimização implementada (2026-11-27)**: `olist_contatos`,
  `olist_vendedores` e `olist_ordens_compra` (seções 3.1/3.2) passaram a existir, com sync
  próprio e os três pontos de leitura mais frequentes (busca de Clientes, relatório de Estoque,
  compras do CMV Paralelo) religados pra ler do espelho em vez da Olist ao vivo. A busca por
  CNPJ feita *dentro* de `api/importar.js` (lote de importação) continua ao vivo — não foi
  tocada por esta fase, só a busca da aba Clientes/Relatórios (ambas via `api/contatos.js`).
