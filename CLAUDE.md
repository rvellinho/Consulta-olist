# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project overview

"Rampa · Consultas Olist" — an internal credit-management tool that integrates the Olist Tiny ERP
with a Supabase backend. It is a static single-page frontend (`index.html`) backed by Vercel
serverless functions in `api/`. There is no build step, no bundler, and no npm dependencies
(`package.json` only declares the package name).

## Development / deployment

- No build, lint, or test commands exist in this repo — it deploys to Vercel as-is.
- Local dev: `vercel dev` (requires the Vercel CLI and the env vars below in `.env`/Vercel project settings).
- `vercel.json` sets `memory: 256` for `api/salvar.js` and `api/contatos.js` (these make several
  sequential outbound HTTPS calls and need extra headroom/time).

### Required environment variables
- `OLIST_TOKEN` — Olist/Tiny API v2 token (legacy `api2/*.php` endpoints, used for read/search) — conta Rampa.
- `OLIST_CLIENT_ID`, `OLIST_CLIENT_SECRET` — OAuth2 client for Olist/Tiny API v3 (`public-api/v3/*`, used for writes) — conta Rampa.
- `OLIST_TOKEN_TF`, `OLIST_CLIENT_ID_TF`, `OLIST_CLIENT_SECRET_TF` — mesmas credenciais, mas da conta Olist
  da Timbers/Fabrique ("TF"). Ver "Multi-empresa" abaixo.
- `SUPABASE_URL`, `SUPABASE_KEY` — Supabase project URL and service key, used as the app's database via PostgREST.

## Backend (`api/*.js`)

Each file is a standalone Vercel serverless function exporting `module.exports = async (req, res) => {...}`.
They are plain CommonJS using only Node's built-in `https` module — there's a small amount of
duplicated boilerplate across files (`httpsRequest`/`post`/`get`, `parseJSON`, `parseBody`,
`supaHeaders`/`supabaseHeaders`). When fixing a bug in one of these helpers, check the other files
for the same duplicated logic.

- **`api/contatos.js`** — Reads/searches contacts via Olist v2 (`contatos.pesquisa.php`,
  `contato.obter.php`). Also doubles as the login endpoint: `GET /api/contatos?login=&senha=`
  checks `usuarios` table in Supabase (plaintext password match — no hashing). Cross-references
  results with the `analises_credito` Supabase table keyed by cleaned CNPJ/CPF.
- **`api/salvar.js`** — Saves a credit-limit analysis: updates `limiteCredito` on Olist v3
  (`PUT /public-api/v3/contatos/:id`) and upserts a row in Supabase `analises_credito`
  (PATCH first, falls back to POST if no row was updated, based on `Content-Range` header).
  Business rule: a limit of 0 is sent to Olist as 1.
- **`api/importar.js`** — Bulk version of `salvar.js` for spreadsheet imports: looks up each
  client by CNPJ via Olist v2, then updates limit (v3) + analysis (Supabase) per row, with a
  600ms delay between rows to respect Olist's rate limit (120 req/min).
- **`api/estoque.js`** — Stock report, single endpoint (`acao=relatorio`). Used to loop
  product-by-product against Olist (600ms delay × ~250 products ⇒ minutes) because
  eligibility could only be known after fetching each product. Not anymore: cadastro +
  eligibility come from `estoque_catalogo` (Supabase, populated by the daily sync below —
  doesn't touch Olist for that), stock quantities come from Olist v3's `GET /estoque` in
  batches of up to 100 products (paginated — a handful of calls for the whole catalog
  instead of one per product), and pending purchase orders come from `GET /ordem-compra`
  filtered by `situacao`, which already returns each order's line items inline (no
  per-order detail call needed — verified live, see "Erros conhecidos" below). End-to-end:
  ~3-4s instead of minutes. **Também contém o receptor do webhook de estoque da Olist**
  (`?acao=webhook-estoque`, POST) — ver "Webhook de estoque (piloto)" abaixo.
- **`api/estoque-sync-diario.js`** — Daily cron (see "Rotina diária de estoque" below) that keeps
  `estoque_catalogo` up to date (cadastro + elegibilidade, via `api/_lib/estoque-classificacao.js`)
  — this is the only place that still classifies products one-by-one against Olist v2, since the
  bulk v3 endpoints don't expose the fields (`classe_produto`, `localizacao`, etc.) needed for that.
- **`api/financeiro.js`** — Monta o DRE (`GET ?acao=dre&ano=&mes=&empresa=` ou `&consolidado=true`
  pra somar rampa+tf), devolve o plano de contas (`GET ?acao=plano-contas`) e faz CRUD de
  lançamentos manuais na tabela `financeiro_lancamentos_manuais` (sem `acao`, estilo
  `api/lancamentos.js`). Essas rotas só lêem/agregam dados já sincronizados — nunca batem na
  Olist. **Também contém o cron diário** (`?acao=sync-diario&empresa=`, nunca chamado pelo
  frontend — só pelo cron no `vercel.json`) que mantém `financeiro_mensal` atualizada:
  sincroniza `financeiro_categorias` e classifica cada título de contas a receber/pagar dos
  últimos 2 meses por categoria/competência/caixa, mesmo padrão de checkpoint de
  `api/estoque-sync-diario.js`. Fundido num arquivo só em 2026-11-20 (antes eram dois arquivos,
  `api/financeiro.js` + `api/financeiro-sync-diario.js`) — ver "Limite de Serverless Functions
  (Hobby)" abaixo pro motivo. Ver "Módulo Financeiro (DRE)" abaixo pro resto do detalhe.
- **`api/relatorios.js`** — Relatório de Vendas por Notas Fiscais (aba Relatórios): endpoints
  acionados pela tela (`acao=vendas/entradas/servicos/representacao/aguia/...`, coleta ao vivo
  com barra de progresso no navegador) e leitura do cache já processado (`acao=cache`/
  `cache-salvar`). Coleta compartilhada com o sync diário via `api/_lib/relatorio-coleta.js`.
  **Também contém o cron diário** (`?acao=sync-diario`, nunca chamado pelo frontend — só pelo
  cron no `vercel.json`) que atualiza o cache pros últimos 7 dias sozinho no servidor. Fundido
  num arquivo só em 2026-11-20 (antes eram dois arquivos, `api/relatorios.js` +
  `api/relatorio-sync-diario.js`) — ver "Limite de Serverless Functions (Hobby)" abaixo.
- **`api/usuarios.js`** — CRUD for the `usuarios` table in Supabase (admin-only in the UI).
- **`api/lancamentos.js`** — CRUD for the `contatos_propostas` table in Supabase: manual monthly
  entry of Contatos/Propostas counts per Carteira, shown in the Relatórios tab (admin-only in the
  UI). Unique on `(ano, mes, carteira)` — `POST` rejects duplicates (Postgres code `23505`), `PUT`
  edits by `id`.
- **`api/callback.js`** — One-time OAuth authorization-code → token exchange for initial Olist v3
  setup (manual flow, hits `accounts.tiny.com.br`). Resolve a empresa pelo parâmetro `state` que a
  Tiny devolve no redirect (`?code=...&state=tf`) — sem `state`, assume `rampa`.
- **`api/ping.js`** — Refreshes the Olist v3 OAuth token using the stored refresh token (intended
  to be hit periodically, e.g. via cron, to keep the refresh token from expiring). Aceita
  `?empresa=` (default `rampa`).
- **`api/_lib/empresas.js`** — mapa de credenciais por empresa (`rampa`, `tf`), lê as env vars
  certas pra cada uma e lança erro claro se a empresa pedida ainda não tiver as env vars
  preenchidas.
- **`api/_lib/olist-auth.js`** — `getAccessToken(empresa)` consolidado (ver "Multi-empresa" abaixo).

### Olist v3 OAuth refresh-token flow
O refresh token é persistido na tabela `tokens_oauth` do Supabase — uma linha por empresa
(`id = olist_refresh_token_rampa` / `olist_refresh_token_tf`). `getAccessToken(empresa)`, em
`api/_lib/olist-auth.js`, lê o refresh token certo, troca em
`accounts.tiny.com.br/realms/tiny/protocol/openid-connect/token` e — se a Tiny rotacionou o
refresh token (ela sempre rotaciona) — salva o novo de volta no Supabase.

## Multi-empresa (Rampa + TF)

Esse projeto atende duas contas Olist: **Rampa** (a original) e **TF** (Timbers + Fabrique —
duas marcas que dividem CNPJ e uma única conta Olist). O parâmetro `empresa` (valores: `rampa`
ou `tf`, default `rampa` quando omitido — compatibilidade com chamadas antigas/crons) percorre
toda a stack:

- **Credenciais**: `api/_lib/empresas.js` resolve `empresa` pras env vars certas (`OLIST_TOKEN`
  vs `OLIST_TOKEN_TF`, etc.) e pro id certo em `tokens_oauth`.
- **Backend**: todo endpoint que fala com a Olist ou com uma tabela correlacionada aceita
  `empresa` via query string (GET) ou corpo (POST) e usa `api/_lib/empresas.js` /
  `api/_lib/olist-auth.js` — nunca lê `process.env.OLIST_TOKEN` direto.
- **Supabase**: `estoque_catalogo`, `estoque_sync_status` e `analises_credito` têm uma coluna
  `empresa` (default `'rampa'`) — toda query/upsert nessas tabelas tem que filtrar por ela,
  senão mistura dado das duas contas (ex: `produto_id` é um ID interno da Olist, pode colidir
  entre as duas contas).
- **`usuarios`**: coluna `empresas` (jsonb, ex: `["rampa"]` ou `["rampa","tf"]`) — controla o
  seletor de empresa no frontend.
- **Frontend**: `empresaAtual` (global em `index.html`) guarda a empresa escolhida (tela logo
  após o login, ou direto se o usuário só tiver acesso a uma); todo `fetch` pras rotas acima
  passa `empresa=${empresaAtual}`. A TF está conectada (credenciais configuradas, catálogo
  sincronizado) e a aba Estoque funciona de fato pra ela desde 2026-11-19 — Clientes e
  Importar continuam escondidos quando `empresaAtual !== "rampa"` (código já aceita
  `empresa=tf` nesses endpoints, só não foi habilitado na UI porque essas funções ainda não
  foram pensadas/testadas pra TF). A aba Relatórios (Venda x Dia, Vendas por Carteira,
  Alterações, Atualizar dados) funciona pras duas desde 2026-12-11 — ver "Relatórios de venda
  pra TF"; só "Contatos e Propostas" continua Rampa-only (carteiras da Rampa).
- **Adicionar uma empresa nova**: criar a entrada em `EMPRESAS` (`api/_lib/empresas.js`),
  as env vars `OLIST_TOKEN_<X>`/`OLIST_CLIENT_ID_<X>`/`OLIST_CLIENT_SECRET_<X>`, rodar o fluxo
  OAuth uma vez (via `api/callback.js?state=<x>`) pra gerar o primeiro refresh token, e
  adicionar `<x>` em `EMPRESAS` no frontend (`index.html`).

## Frontend (`index.html`)

Single file containing all CSS and JS inline (~1000 lines). No framework, no modules.

- **Layout compacto (2026-12-11, pedido do Rafael, pra caber mais na tela)**: o menu de abas
  (`.nav-tabs`) fica dentro do cabeçalho, centralizado entre o logo e o seletor de empresa
  (abaixo de 900px de largura ele desce pra uma linha própria). O app inteiro (`.app`) e todas
  as janelas (`.overlay > div`) usam `zoom: var(--z)` (90%) — a tela de login não. Como `100vh`
  dentro de uma área com `zoom` também encolhe, alturas máximas baseadas na tela usam
  `calc(100vh / var(--z) - Npx)`; janela que já fica dentro de `.app` não leva o zoom de novo
  (senão ficaria 81%). Espaço acima/abaixo do texto de botões, campos, menus e células de tabela
  também foi reduzido. Pra mudar o tamanho geral, ajustar só `--z` no `:root`.

- **Auth/session**: login posts to `/api/contatos?login=&senha=`; the returned `usuario`
  (`{id, login, perfil}`) is cached in `sessionStorage` under `"sessao"` and restored on load.
  If the API call throws (e.g. offline), it falls back to a hardcoded `DEMO_USERS` list and a
  `DEMO` dataset, sets `modoDemo = true`, and shows a "DEMO" badge.
- **Roles (`perfil`)**: `admin`, `analista`, `visualizador`. `visualizador` is read-only (no
  "Análise" column/edit form). Only `admin` sees the "⚙️ Configurações" menu (Usuários +
  Importar, consolidated into one dropdown — see `tab-configuracoes`) and the "💰 Financeiro"
  menu (DRE); Estoque is visible to both `admin` and `analista`.
- **Empresa** (`empresaAtual`, `rampa` ou `tf`): escolhida numa tela própria logo após o login
  (pulada se o usuário só tiver acesso a uma — campo `empresas` do usuário) e trocável sem sair
  do app pelo seletor no cabeçalho. Clientes/Importar ficam escondidos quando a empresa não é
  `rampa` (ver "Multi-empresa" acima). Persistida em `sessionStorage["empresaEscolhida"]`.
- **Tabs** (`mudarAba`): Clientes (default), Usuários, Importar, Estoque, Financeiro/DRE — each
  is a `<div>` toggled via `.hidden`, not separate routes/pages (Usuários/Importar/Financeiro são
  acessadas por menus suspensos — Configurações / Financeiro —, mas continuam sendo as mesmas
  abas internamente).
- **Clientes tab**: paginated (100/page) search against `/api/contatos`; clicking a row opens a
  modal that lazily fetches the live credit limit (`/api/contatos?id=`) and shows/edits the
  matching `analisesBD` entry; saving posts to `/api/salvar`.
- **Importar tab**: client-side CSV/XLSX parsing (column-name matching for `cnpj`, `limite`,
  `data_analise`, `anotacoes`), preview table, then batches of 10 rows posted to `/api/importar`.
- **Estoque tab**: one fetch to `/api/estoque?acao=relatorio` (server does all the Olist calls —
  see `api/estoque.js` above), result rendered directly. Also shows a "Catálogo: X produtos —
  atualizado em ..." line (reads `/api/estoque-sync-diario` via GET) and an "Atualizar Catálogo
  Agora" button (POST to the same endpoint) to force the daily sync on demand, for when a
  product's cadastro changed and the admin doesn't want to wait for the 6am cron. Report is
  filterable/sortable/groupable client-side, and exportable to `.xls` (HTML table trick, not a
  real Excel format).
- **Financeiro/DRE tab** (`aba-financeiro-dre`, admin-only, sem restrição por empresa — funciona
  pra rampa/tf/consolidado independente da empresa escolhida no cabeçalho): filtro de
  empresa/ano/mês, busca `/api/financeiro?acao=dre`, renderiza os blocos do DRE com subtotais
  (Receita Líquida, Lucro Bruto, Resultado Antes de Juros, Lucro Líquido, Resultado do Período) e
  um aviso vermelho quando existem lançamentos "não classificados" (categoria da Tiny não mapeada
  no plano de contas). Botão "+ Lançamento Manual" abre `modal-fin-overlay`, que faz CRUD contra
  `/api/financeiro` (sem `acao`) pros lançamentos que nunca vêm da Olist — ver "Módulo Financeiro
  (DRE)" abaixo.

## Regras críticas da API Olist — LEIA ANTES DE QUALQUER ALTERAÇÃO

### API V2 vs V3
- **Escritas** → sempre API V3 (OAuth2, `public-api/v3/*`) — a V2 NÃO atualiza limite de
  crédito de forma confiável, nunca usar V2 pra isso
- **Leituras**: historicamente sempre V2 (token-based, `api2/*.php`), mas a V3 tem endpoints
  de leitura **em lote** que a V2 não tem — vale usar quando servem:
  - `GET /public-api/v3/estoque` — saldo/reservado/disponível de até 100 produtos por
    chamada, paginado (`limit`/`offset`). Usado em `api/estoque.js`. **Não** devolve
    `classe_produto`, `localizacao`, fornecedor nem estoque mínimo — não serve pra
    classificação de elegibilidade, só pra quantidade
  - `GET /public-api/v3/ordem-compra` filtrado por `situacao` — a listagem já traz os
    `itens` (produto + quantidade) embutidos, sem precisar buscar o detalhe de cada ordem.
    Confirmado ao vivo em produção (2026-11-18): nenhuma ordem veio sem itens na listagem
  - `GET /public-api/v3/produtos` (listar produtos) existe mas **não** tem os campos de
    classificação (`classe_produto`, `localizacao`, fornecedor, estoque mínimo) — por isso
    a sincronização diária do catálogo (`api/estoque-sync-diario.js`) continua usando V2
    produto a produto, não dá pra trocar por esse endpoint
  - Limite de requisição da V3 não é documentado com número fixo (a doc só diz que GET
    tem limite maior que POST/PUT/DELETE, por conta, não por app — ver headers
    `X-RateLimit-*` nas respostas se precisar medir de verdade)

### Payload V3 — campo `limiteCredito`
- O campo `limiteCredito` deve estar na **raiz** do JSON payload
- NUNCA colocar dentro de `dadosAdicionais` — não funciona
- Correto:
```json
  { "limiteCredito": 1500.00 }
```
- Errado:
```json
  { "dadosAdicionais": { "limiteCredito": 1500.00 } }
```

### Regra de negócio — limite zero
- Limites de R$0,00 são SEMPRE enviados à Olist como R$1,00
- Motivo: evitar que clientes apareçam sem restrição no ERP
- Implementado em `api/salvar.js` e `api/importar.js` — manter consistente

### OAuth2 — refresh token
- O refresh token é rotativo — a Olist emite um novo a cada uso
- Sempre salvar o novo refresh token no Supabase após cada troca
- Tabela: `tokens_oauth`, uma linha por empresa (`id = olist_refresh_token_rampa` /
  `olist_refresh_token_tf`)
- `getAccessToken(empresa)` mora só em `api/_lib/olist-auth.js` (consolidado — antes era
  duplicado em `salvar.js`/`importar.js`/`estoque.js`/`ping.js`). Qualquer correção é num
  lugar só agora.

### Integrações externas que também usam a conta Olist (Mercos, Nuvemshop)
O limite de requisições da Olist (ver "Rate limit Olist" abaixo) é por **CONTA**, não por
app/integração — qualquer sistema conectado àquela conta Olist consome do mesmo teto, e a
Olist não distingue de onde veio a chamada na hora de bloquear.

- **Mercos** (CRM/gestão de vendas): conectado só na conta **Rampa**.
- **Nuvemshop** (e-commerce): conectado nas **duas** contas, Rampa e TF.
- Esse projeto (Consulta-Olist) é só mais um consumidor do mesmo teto — não o único.
- **Não temos nenhuma visibilidade de quanto cada uma dessas integrações consome do limite
  num dado minuto** — a API da Olist não expõe um header de "quanto resta", só o teto fixo
  (`x-limit-api`). Não há como medir isso em tempo real, só inferir pelo comportamento (se
  continuarmos batendo em bloqueio mesmo dentro do nosso próprio ritmo, é sinal de que outra
  integração está consumindo bastante naquele momento).
- Por isso (decisão explícita do Rafael, 2026-11-26: "ser bem conservadores"), o ritmo das
  **nossas** chamadas (`PACE_MS`, ver "Rate limit Olist" abaixo) visa só **~metade do limite
  da conta (~30/min)**, nunca o teto inteiro, mesmo que a conta aguentasse mais — essa
  metade reservada é margem de propósito pra Mercos/Nuvemshop, não desperdício.
- **Consequência aceita**: sincronizações grandes deste projeto (catálogo da TF, ~644
  produtos; janela de 2 meses do financeiro, ~1150 títulos) ficam ~2x mais lentas pra
  completar do que ficariam se usássemos o teto inteiro — podem precisar de mais de um dia
  de retomada manual em vez de terminar no mesmo dia.
- Se no futuro entrar uma nova integração nessa conta, ou Mercos/Nuvemshop forem
  desligados/reduzidos, vale revisitar esse ~30/min (pra mais ou pra menos).

### Rate limit Olist
- **Limite real: 60 requisições/minuto** (não 120 — esse número nunca foi confirmado, só
  estimado; o real foi lido ao vivo em 2026-11-26 no header `x-limit-api` de uma resposta
  da API v2, igual pras contas Rampa e TF — plano "Evoluir"). Até essa data todo loop do
  projeto pausava 600ms entre chamadas (~100/min) — ou seja, rodava ~70% mais rápido do
  que a conta permite, **todo santo dia**, não só em picos. Isso explica o padrão crônico
  de erro 429 visto nos logs desde pelo menos 2026-11-18, não uma instabilidade pontual.
  **Corrigido** (1ª rodada): ritmo ajustado pra 1050ms entre chamadas (`PACE_MS`, em
  `api/financeiro.js`, `api/estoque-sync-diario.js`, `api/importar.js`, `api/relatorios.js`
  e `api/_lib/relatorio-coleta.js`) — commit 2026-11-26. Se o volume de chamadas crescer
  (catálogo maior, mais títulos), vale reconferir esse header de novo antes de assumir
  que ainda é 60 (pode mudar se o plano Olist mudar) — ver `x-limit-api` na resposta de
  qualquer chamada v2.
- Esse ritmo por si só não bastava: ao bater em bloqueio (429 na v3, ou "API Bloqueada"
  no corpo da v2), o loop tentava de novo no mesmo ritmo de 600/1050ms — mas a Olist pede
  explicitamente "aguarde alguns minutos". **Corrigido** (commit anterior, mesma sessão):
  ao detectar esse padrão de erro, pausa 15s antes de continuar, em vez de voltar direto
  pro ritmo normal — ver `PADRAO_BLOQUEIO_OLIST`/`pausaSeBloqueio` nos mesmos arquivos.
- **O limite de 60/min é da CONTA Olist, não do nosso app** — descoberto no mesmo dia
  (2026-11-26, informação do Rafael: Mercos e Nuvemshop também consomem dele — ver
  "Integrações externas que também usam a conta Olist" acima). **Corrigido (2ª rodada, mesmo
  dia)**: `PACE_MS` subiu de 1050ms pra 2000ms (~30/min pra nós, só metade do limite da
  conta), deixando a outra metade de margem pra essas integrações.
- O processamento em loop NUNCA deve rodar no serverless Vercel (timeout)
- Sempre mover loops pesados para o frontend (browser)

### Catálogo de produtos — campo `tipo`
- `tipo: "S"` significa **"Simples"** (variação de produto)
- NÃO significa "Serviço" — erro já cometido anteriormente

### Vercel serverless — limitações
- Timeout curto — funções não podem fazer loops longos
- `api/salvar.js` e `api/contatos.js` têm `memory: 256` no `vercel.json`
- Processamento de relatórios e importações em lote → sempre no frontend
- Plano é o gratuito (Hobby): cron só dispara 1x/dia por rota — não dá pra agendar
  em intervalos curtos (ex: de 5 em 5 min)
- **Uma função NUNCA pode se auto-chamar via HTTP pra continuar processando depois.**
  Testado em produção (2026-11-18): a própria Vercel detecta e bloqueia com
  `508 Loop Detected` depois de alguns saltos — não é falha de rede, é proteção de
  plataforma, documentação pública não deixa isso claro. Pra rotinas longas (ver
  "Rotina diária de estoque"), a saída foi aumentar `maxDuration` e processar tudo
  numa única chamada, com checkpoint de progresso salvo no banco como rede de
  segurança (não como mecanismo de continuação)
- **Logs de runtime no Hobby só ficam disponíveis por 1h** (Pro: 1 dia, Enterprise: 3
  dias). Descoberto em produção (2026-11-19) tentando investigar por que um cron das
  06h não tinha rodado — por volta das 11h40 já não dava mais pra ver nada daquele
  horário. Pra qualquer rotina que roda sem supervisão (cron), isso significa que
  `console.error`/`console.log` sozinhos não servem pra diagnosticar depois — o estado
  de erro precisa ser persistido em algum lugar que não expire (ex: Supabase), não só
  logado. Ver "Falha silenciosa do cron diário" na seção de estoque
- **Limite de Serverless Functions (Hobby): no máximo 12 por deploy.** Descoberto em
  produção (2026-11-20): o deploy do commit que adicionava `api/financeiro.js` +
  `api/financeiro-sync-diario.js` (15º/16º arquivo top-level em `api/`) falhou com
  `errorCode: "exceeded_serverless_functions_per_deployment"` — build passou, só o
  deploy final falhou (o site continuou no ar na versão anterior, não houve downtime).
  Cada arquivo `.js` direto em `api/` (não em `api/_lib/`, que o `_` exclui do roteamento)
  conta uma função. Correção aplicada: fundiu dois pares de arquivo-cron-dedicado +
  arquivo-acionado-pela-tela num arquivo só cada (`api/financeiro.js` ganhou de volta
  `?acao=sync-diario`; `api/relatorios.js` ganhou `?acao=sync-diario`), voltando a 12.
  **Se precisar adicionar outro endpoint novo no futuro, checar a contagem antes**
  (`ls api/*.js | wc -l` deve ficar ≤12) — a alternativa é upgrade pro plano Pro (pago),
  decisão que é sempre do Rafael, nunca automática.
- **Cron diário de estoque/financeiro nunca processava nada (achado e corrigido
  2026-11-20).** A documentação oficial da Vercel confirma que todo cron dispara via
  **GET** (nunca POST), marcado com o header `x-vercel-cron-schedule`. Só que o handler
  de `api/estoque-sync-diario.js` e de `api/financeiro.js` (`?acao=sync-diario`) tinha um
  `if (req.method === "GET") { return status-only }` ANTES de checar se era o cron de
  verdade (e checava um header errado, `x-vercel-cron`, que nem existe) — ou seja, como
  o cron sempre chega como GET, ele sempre caía nesse curto-circuito e nunca processava
  nada, desde que esse código existe. Confirmado em produção comparando
  `ultima_tentativa_em` de `estoque_sync_status`/`financeiro_sync_status` contra os
  horários exatos dos crons no `vercel.json` — nunca bateram, só com horários de teste
  manual. O que mantinha `estoque_catalogo` atualizado até aqui era só o botão "Atualizar
  Catálogo Agora" (POST); o financeiro (novo nesse mesmo dia) nunca tinha rodado pelo
  cron nem uma vez. **Corrigido**: a checagem do header real (`x-vercel-cron-schedule`)
  agora vem ANTES do curto-circuito por método, então o cron passa direto pro
  processamento mesmo chegando como GET — testado ao vivo nos dois arquivos (GET sem o
  header continua só lendo status; GET com o header processa de verdade). `api/relatorios.js`
  (`?acao=sync-diario`) nunca teve esse problema — não tinha esse curto-circuito por GET.
  **Lição**: um `if (req.method === "GET")` bem no topo de um handler que também recebe
  cron merece desconfiança — sempre checar primeiro na documentação do provedor qual
  método e qual header ele realmente usa pra disparar, antes de assumir que "GET = leitura,
  outra coisa = ação" cobre o caso do cron.

---

## Rotina diária de estoque (`api/estoque-sync-diario.js`)

Mantém `estoque_catalogo` (cadastro + elegibilidade de cada produto) atualizado, pra aba
Estoque não precisar reclassificar os ~250 produtos do catálogo (dos quais quase metade é
serviço/representação e nunca entra no relatório) a cada vez que alguém pede o relatório —
só o necessário (quantidade em estoque, ordens de compra) continua sendo buscado em tempo real.

- Roda 1x/dia via cron (09:00 UTC = 06:00 BRT), configurado em `vercel.json`
- **Desenho atual: uma chamada só, sem auto-encadeamento.** Primeira versão tentava a
  função se auto-chamar via HTTP pra continuar depois de estourar o tempo — a Vercel
  bloqueia isso com `508 Loop Detected` depois de alguns saltos (descoberto em produção,
  2026-11-18 — ver "Vercel serverless — limitações"). A solução foi dar fôlego de verdade
  pra função (`maxDuration: 300` no `vercel.json`) e processar o catálogo inteiro (~250
  produtos, ~150-250s de trabalho) numa chamada única.
  - A função salva checkpoint em `estoque_sync_status` a cada `SALVAR_PROGRESSO_A_CADA`
    (hoje 20) produtos processados — isso é rede de segurança, não mecanismo de
    continuação: se o catálogo crescer e não couber mais em 300s, ou a chamada cair no
    meio, uma nova chamada retoma de onde parou (lê `pendentes` do checkpoint) em vez de
    recomeçar do zero
  - Produto que falha ao classificar (ex: bloqueio momentâneo da Olist) volta pro fim da
    fila e tenta de novo até `MAX_TENTATIVAS_POR_PRODUTO` vezes antes de desistir por
    hoje — na primeira versão isso não existia e ~12% do catálogo ficou faltando sem
    nenhum aviso
- Se `em_andamento` ficar travado (ex: uma chamada falhou no meio) sem nenhuma atividade por
  mais de `TRAVADO_APOS_MS` (hoje 36h), a próxima chamada recomeça do zero — busca a lista de
  produtos de novo e reclassifica tudo. Esse prazo é comparado contra a última tentativa
  registrada (`ultima_tentativa_em`), não contra o início do ciclo (`iniciado_em`) — ver bug
  corrigido abaixo ("Catálogo grande não termina em 1 chamada + cron 1x/dia")
- Ao terminar o catálogo inteiro com sucesso, remove de `estoque_catalogo` quem não apareceu
  mais na listagem de produtos ativos do dia (produto inativado/excluído na Olist)
- A regra de classificação (o que é serviço, o que é representação) mora em
  `api/_lib/estoque-classificacao.js` — usada tanto aqui quanto em `api/estoque.js`. Qualquer
  ajuste nessa regra precisa ser feito só ali, nunca duplicado

### Falha silenciosa do cron diário (2026-11-19) e visibilidade de erro
Descoberto: o cron das 09:00 UTC (06:00 BRT) não rodou em 2026-11-19 — `estoque_sync_status`
continuava com o `concluido_em` do dia anterior. Causa raiz não confirmada (os logs da
Vercel no plano Hobby só ficam 1h — ver "Vercel serverless — limitações" — e por volta
das 11h o rastro já tinha sumido), mas o cenário mais provável é a função ter caído numa
exceção **antes** de salvar qualquer status (ex: falha/rate-limit da Olist V2 dentro de
`buscarTodosProdutosAtivos()`), já que o `catch` do handler só fazia `console.log` — nada
era persistido no banco, então uma falha bem no início não deixava rastro nenhum em
lugar consultável depois que o log da Vercel expirava.
- Corrigido: a função agora grava `ultima_tentativa_em` (e `ultimo_erro`, se houver) em
  `estoque_sync_status` a cada chamada, **antes** de qualquer trabalho que possa falhar, e
  de novo no `catch` fatal. Isso dá um rastro persistente no Supabase (consultável a
  qualquer hora, sem depender da retenção curta de log da Vercel) de quando a função foi
  chamada por último e se deu erro — mesmo que a falha seja na primeira linha.
- A aba Estoque mostra esse erro: se a última tentativa for mais recente que a última
  conclusão e tiver `ultimo_erro`, a linha "Catálogo: ..." fica vermelha e mostra a
  mensagem de erro em vez de só repetir a data da última sincronização bem-sucedida (que
  antes parecia "tudo normal" mesmo com o cron quebrado há dias)
- **Lição**: qualquer rotina que roda sem ninguém olhar (cron) precisa persistir seu
  próprio estado de erro num lugar que sobrevive à expiração do log — não dá pra confiar
  só em `console.error`/logs da Vercel pra diagnosticar depois no Hobby

### Catálogo grande não termina em 1 chamada + cron 1x/dia → nunca terminava (2026-11-19)
Descoberto ao conectar a TF: o catálogo dela tem 644 produtos (vs. ~250-280 da Rampa), não
cabe no orçamento de uma chamada (`ORCAMENTO_TOTAL_MS`, folga sob os 300s de
`maxDuration`) — precisou de 3 chamadas manuais seguidas pra terminar a primeira vez.

Isso por si só é esperado (ver "retoma de onde parou" acima) — o problema é que o Hobby só
dispara o cron 1x/dia, e a trava de "travado" (`TRAVADO_APOS_MS`) comparava com
`iniciado_em` (início do ciclo inteiro), não com a última atividade. Como o intervalo entre
dois disparos do cron é sempre ~24h, **qualquer** execução incompleta de um dia seria vista
como "travada" no disparo do dia seguinte e recomeçava do zero — pra um catálogo que precisa
de várias chamadas, isso significa nunca terminar (processa os primeiros ~280 produtos todo
dia, reseta, de novo, pra sempre). Não é bug visível de cara: só aparece quando o catálogo
de alguma empresa cresce além do que uma chamada dá conta.

- Corrigido em `api/estoque-sync-diario.js`: a comparação de "travado" agora usa
  `ultima_tentativa_em` (atualizado a cada chamada, inclusive as que só retomam) em vez de
  `iniciado_em`, e `TRAVADO_APOS_MS` subiu de 30 minutos pra 36 horas — folga suficiente pro
  cron diário retomar normalmente de um dia pro outro, mas ainda autorrecupera se a execução
  for realmente abandonada por mais de um dia e meio.
- **Lição**: qualquer limite de "tempo parado = travado" precisa ser maior que o intervalo
  real entre as chamadas que fazem esse trabalho continuar — um cron 1x/dia com um job que
  pode levar mais de um dia pra terminar precisa de uma margem bem acima de 24h, não de
  minutos.

---

## Relatório de Estoque (`api/estoque.js`)

### Webhook de estoque (piloto, 2026-12-01)
Primeira implementação da Fase 3 de `docs/plano-otimizacao-arquitetura.md` (extensão
"Webhooks" da Olist, confirmada disponível ao vivo em 2026-11-28 — ver §6.1 do plano).
`?acao=webhook-estoque` (POST, dentro de `api/estoque.js` pra não estourar o teto de 12
funções do Hobby) recebe o aviso de "mudou o estoque do produto X" e grava o saldo mais
recente por produto em `estoque_saldo_webhook` (upsert por `empresa,produto_id`).

- **A doc oficial da Olist sobre o payload deste tópico estava errada — achado ao vivo em
  produção, 2026-12-01.** O código original seguiu a doc (`produtos[]` com
  `{id,sku,nome,saldo,saldo_anterior,tipo_movimento,deposito_id,deposito_nome,observacao}`),
  mas o payload real, visto em vários avisos reais já recebidos desde o cadastro da URL no
  painel (antes mesmo de qualquer teste proposital), é outro:
  `{versao,cnpj,tipo:"estoque",dados:{idProduto,sku,nome,saldo}}` — um produto por chamada
  (objeto `dados`, não array), sem `evento`/`data_hora` na raiz, e **sem** `saldo_anterior`,
  `tipo_movimento`, `deposito_id`, `deposito_nome` nem `observacao` — nenhum desses campos
  existe de verdade no aviso, só na doc. `cnpj` vem no payload (não documentado) mas não é
  usado — a empresa já é resolvida pela URL cadastrada (`?empresa=`). **Consequência**: até a
  correção, todo aviso real caía no ramo de "payload inesperado" (só logado, nunca salvo) — o
  endpoint respondia 200 certinho (não gerou risco de desativação), mas não funcionava de fato.
  Nenhum dado foi perdido (não existia nada salvo ainda). O código agora aceita as duas formas
  (a documentada e a real), por segurança, caso a Olist volte a mudar. O saldo novo continua
  vindo pronto no aviso — **não precisa de GET de volta na Olist** pra esse tópico.
- **Sem autenticidade documentada pela Olist** (nenhuma assinatura/HMAC/token no payload) — a
  defesa é um token secreto nosso (`WEBHOOK_ESTOQUE_SECRET`) na própria URL cadastrada no
  painel, checado antes de processar.
- **Sempre responde 200 rápido, mesmo em erro interno** (só loga, nunca propaga como falha) —
  as duas páginas oficiais da Olist discordam sobre o número de retentativas (10x vs 3x) e
  nenhuma confirma desativação automática após 20 falhas (isso só constava numa pesquisa
  trazida pelo Rafael, sem fonte oficial) — por segurança, nunca arriscar entrar em qualquer
  um dos dois cenários de retentativa/desativação por um erro nosso.
- **`estoque_saldo_webhook` ainda não é lida por nenhuma tela** — é só o alicerce do cache de
  saldo com TTL curto proposto (§6.3 do plano); decidir se/quando o relatório de Estoque passa
  a consumir isso é uma etapa separada, deliberadamente não feita ainda.
- **Físico vs. disponível — RESOLVIDO com dois movimentos reais (2026-12-01).** Rafael fez dois
  testes seguidos no mesmo produto (PAPIC15120250): (1) entrada de 1 unidade — webhook
  `saldo:6`, `GET /estoque` v3 confirmou `saldo:6, reservado:0, disponivel:6` (inconclusivo,
  nada reservado ainda); (2) **reserva de 2 unidades no mesmo item** — webhook chegou de novo,
  mas com **`saldo:6` (inalterado)**, enquanto o `GET /estoque` v3 ao vivo logo depois mostrou
  `saldo:6, reservado:2, disponivel:4`. **O `saldo` do webhook é o físico, não o disponível** —
  uma reserva não mexe nele, só em `reservado`/`disponivel`. Confirmado, não é mais suposição.
  - **Depósito-vs-total continua sem resposta** — o payload real não traz `deposito_id` (ver
    item acima), e o produto testado só tem saldo num único depósito ("2. Depósito"), então não
    dá pra saber se `saldo` somaria vários depósitos numa conta com mais de um ativo (caso real
    da TF, que tem dois depósitos que contam — ver abaixo). Pra responder isso precisaria de um
    teste num produto com saldo em mais de um depósito simultaneamente.
  - **Ainda vale manter `estoque_saldo_webhook` como log bruto por enquanto** — não porque o
    significado do `saldo` esteja em dúvida (não está mais), mas porque o payload não distingue
    depósito nenhum, então a tabela mistura "físico total da conta" sem detalhamento — decidir
    se/quando usar isso no relatório de Estoque (que mostra físico/reservado/disponível
    separados) continua em aberto, por esse motivo.
- **IDs dos depósitos (pra interpretar o `deposito_id` do webhook)** — a tela da Tiny não
  mostra o ID (confirmado pelo Rafael, 2026-12-01), e o endpoint V2 de estoque por produto
  também não devolve ID, só nome/desconsiderar — achado via `GET /public-api/v3/depositos`
  (V3, não documentado em nenhum lugar deste arquivo até agora):
  - **Rampa**: `339540272` = "2. Depósito" (padrão, **conta** no saldo) · `361371678` = "3. Em
    Produção" · `361371701` = "4. Produtos Avariados" · `361371721` = "5. Produtos de Garantia"
    (os 3 últimos com `desconsideraSaldo=true`, confirmado pelo Rafael olhando a tela — só
    "2. Depósito" entra no disponível/físico que o relatório de Estoque mostra).
  - **TF**: `339536753` = "1. Loja" (padrão, **conta**) · `358504386` = "2. Depósito"
    (**também conta** — `desconsideraSaldo=false` nos dois) · `358504473` = "3. Em Produção" ·
    `358698768` = "4. Produtos Avariados" · `358698783` = "5. Produtos de Garantia" (esses 3
    desconsiderados). **Diferença importante pra TF**: tem DOIS depósitos que contam (Loja +
    Depósito), não um só como a Rampa — reconstruir o disponível da TF a partir de eventos do
    webhook exigiria somar os dois, nunca olhar só um.
- **Publicado em produção (2026-12-01)**: deploy feito, `WEBHOOK_ESTOQUE_SECRET` criado no
  ambiente da Vercel, URL cadastrada e toggle ligado no painel da Olist (só conta Rampa por
  enquanto — não confirmado se a TF tem a mesma extensão disponível). Testado localmente antes
  (`vercel dev`, token certo/errado, payload de exemplo) e depois corrigido/revalidado com o
  payload real de produção (ver item do formato do payload, acima).

### Página perdida por rate-limit da Olist virava estoque zerado, sem erro nenhum (corrigido, 2026-11-23)
`buscarEstoqueTodos` e `buscarComprasPendentes` paginam `GET /public-api/v3/estoque` e
`GET /public-api/v3/ordem-compra` em páginas de 100. Até aqui, cada página fazia
`const itens = data.itens || []` — se a Olist respondesse com erro (rate-limit 429, instabilidade
momentânea) em vez de 200, `data.itens` vinha `undefined`, virava `[]`, e como `[]` é "menor que o
limit" o loop simplesmente **parava ali, sem lançar erro nenhum**. O relatório seguia em frente só
com as páginas que deram certo — todo produto que só existia nas páginas perdidas aparecia com
estoque 0 (zerado), indistinguível de um produto que realmente está zerado na Olist.

Achado ao vivo: usuário reportou TECO2055 (Tapume Ecológico 2,00 X 0,55) aparecendo zerado num
load e com saldo correto (77 un) no load seguinte, poucos minutos depois, sem nenhuma mudança real
de estoque na Tiny entre os dois. Esse produto fica na 2ª página da paginação (offset 100-200) —
bateu exatamente com o padrão de "página 1 ok, página 2 falhou e foi tratada como fim da lista".
No momento do diagnóstico havia sync pesado rodando em paralelo (`api/financeiro.js` +
`api/estoque-sync-diario.js`, ambos batendo na Olist ao mesmo tempo), com rate-limit confirmado
nos logs (`API Bloqueada - Excedido o número de acessos a API`) — reproduzido ao vivo durante o
teste da correção (ver abaixo).

- **Corrigido**: as duas funções agora checam `r.status !== 200 || !Array.isArray(data.itens)` e
  lançam erro explícito (com status + trecho do corpo da resposta) em vez de tratar como fim da
  paginação. O endpoint devolve 500 com a mensagem de erro, e a tela mostra "Erro: ..." em vez de
  silenciosamente exibir estoque errado que parece legítimo. Testado ao vivo: nessa própria sessão
  de debug, uma tentativa real bateu em rate-limit (429) durante o teste e a tela mostrou o erro
  corretamente em vez de dar zero.
- **Lição**: o mesmo padrão de "trate falha como lista vazia" que apareceu aqui é parecido com o
  bug de `retorno.status === "Erro"` não checado em outras partes do projeto (ver "Bug: falha
  passageira da Tiny virava custo zero" no Módulo Financeiro) — mas aqui era pior, porque uma
  lista vazia some silenciosamente dentro de uma paginação em vez de gerar um valor óbvio de
  "faltou". Em qualquer loop de paginação contra a Olist, uma resposta que não seja 200 com
  `itens` como array **tem que lançar erro**, nunca ser tratada como "não tem mais nada".

### Filtro "Mostrar inativos" (desmarcado por padrão, desde 2026-11-23)
Depois que `estoque_catalogo` passou a guardar produto inativo também (ver "Catálogo grande..."
abaixo e o bug do CMV), o relatório de Estoque ganhou um checkbox "Mostrar inativos" (desmarcado
por padrão) em vez de decidir isso no código: no dia a dia o relatório só mostra produto ativo
(`acao=relatorio` sem `&inativos=true`); marcando a caixa, o fetch manda `&inativos=true` e
`buscarCatalogoElegivel` tira o filtro `ativo=eq.true` da query, trazendo os dois. Produto inativo
aparece com uma tag "inativo" ao lado do nome na tabela (visível só com a coluna larga o
suficiente — truncamento normal de nome longo pode escondê-la, mesmo comportamento das outras
colunas).

### Fase 1 do plano de otimização: espelhamento Olist→Supabase (contatos, vendedores, ordens de compra) — 2026-11-27
Primeira fase de `docs/plano-otimizacao-arquitetura.md`: em vez de bater na Olist ao vivo a cada
busca/listagem, três entidades de baixo risco e alto impacto (e pré-requisito direto de uma
futura força de vendas própria — ver §2.1 do plano) passam a ser espelhadas no Supabase, com a
Olist seguindo como única fonte de ESCRITA, nunca de leitura recorrente.

- **`olist_contatos`** (`api/contatos.js`) — espelho do cadastro de contatos (clientes/
  fornecedores). `sincronizarContatos(empresa)` pagina `contatos.pesquisa.php` (V2, `situacao=A`)
  inteiro — full refresh, não incremental (a V2 não expõe um filtro de "atualizado desde"), upsert
  por `(id, empresa)`. O volume (8,6 mil Rampa / 1,2 mil TF) cabe dentro do `maxDuration` de 300s
  configurado pra `api/contatos.js`. A listagem/busca da aba Clientes (`GET /api/contatos` sem
  `id`) **não bate mais na Olist** — lê `olist_contatos` via PostgREST (`ilike` com `*termo*` pra
  nome/fantasia, `cpf_cnpj_limpo` pra CNPJ). O detalhe de um contato (`?id=`, usado no modal pra
  mostrar o limite de crédito atual) **continua ao vivo** de propósito — esse valor precisa estar
  fresco no momento da decisão, nunca espelhado.
- **`olist_vendedores`** — espelho do cadastro de vendedores (`GET /public-api/v3/vendedores`,
  cabe numa página só — 7 vendedores em cada empresa).
- **`olist_ordens_compra`** (`api/estoque.js`) — espelho de TODAS as ordens de compra (qualquer
  situação, sem filtro), itens embutidos em `itens` (jsonb) — 88 ordens na Rampa e 72 na TF
  (2026-11-27), cabem numa página só (`limit=100`), sem checkpoint. Alimenta dois lugares que
  antes batiam na Olist ao vivo cada um: `buscarComprasPendentesLocal` em `api/estoque.js` (soma
  quantidade pendente por produto nas ordens `situacao in (0,3)`, pro relatório de Estoque) e
  `buscarOrdensCompraAtendidasDoMes`/`buscarOrdemPorNumero` em `api/financeiro.js` (CMV Paralelo —
  custo de compra do mês e vínculo CTe↔OC).
- **Sync**: `?acao=sync-diario` em `api/contatos.js` (contatos + vendedores) e
  `?acao=sync-ordens-compra` em `api/estoque.js` — ambos seguem o padrão já estabelecido no
  projeto (checagem de `x-vercel-cron-schedule` ANTES de qualquer curto-circuito por método, ver
  "Falha silenciosa do cron diário" acima) e gravam tentativa/erro/conclusão em
  `olist_sync_status` (`empresa`+`entidade`, mesmo desenho de `estoque_sync_status`). Crons em
  `vercel.json`: contatos 05:30/05:45 UTC (rampa/tf), ordens de compra 06:55/07:00 UTC — antes do
  financeiro (07:40/08:00), que é quem lê o espelho de ordens de compra.
- **Testado ao vivo via `vercel dev`**: sync de contatos+vendedores rodado pras duas empresas
  (8571 contatos + 7 vendedores Rampa, 1175 + 7 TF, zero erro); busca por nome/fantasia e por CNPJ
  completo confirmadas contra o espelho; sync de ordens de compra rodado pras duas empresas (88
  Rampa, 72 TF — bate com o total real já medido via inspeção direta da API); relatório de Estoque
  confirmado mostrando `emCompra` correto a partir do espelho; CMV Paralelo (`estoque-movimentos-
  sync`) confirmado funcionando com `buscarOrdensCompraAtendidasDoMes` lendo do espelho.
- **Fases 2-5 do plano** (contas a pagar/receber, notas fiscais, webhooks, estoque com TTL cache,
  caixa/extrato bancário) ficam pra depois — ver `docs/plano-otimizacao-arquitetura.md`.

### Fase 2 do plano de otimização: espelho de contas a pagar/receber + cache compartilhado — 2026-12-01
Problema real que motivou esta fase: existiam DUAS rotinas independentes buscando o detalhe do
MESMO título de contas a pagar (`GET /public-api/v3/contas-pagar/{id}`) sem nenhuma saber da
outra — o loop principal do sync diário (`filaPagar`) e o catalogador de Impostos
(`sincronizarImpostosTitulos`), rodando em crons só 40min de diferença. Contas a receber nunca
tinha o detalhe buscado (só a listagem de IDs, pra limpeza — a receita já vem de nota fiscal
desde 2026-11-24).

- **2 tabelas novas** (`olist_contas_pagar`, `olist_contas_receber`, RLS ligado sem policy):
  guardam a resposta `raw` (jsonb, sem reinterpretar nada) de cada título já buscado, mais
  colunas explícitas pra consulta SQL direta. `id`+`empresa` é a chave.
- **Cache-aside com frescor de 12h** (`FRESCOR_MIRROR_CONTAS_MS`, `api/financeiro.js`):
  `obterDetalheContaPagar`/`obterDetalheContaReceber` checam o espelho primeiro — se existe e
  tem menos de 12h, devolve `existente.raw` (idêntico ao que a Olist devolveria), sem nenhuma
  chamada à Olist; senão busca ao vivo e upserta. **Não elimina todo tráfego com a Olist** — só a
  chamada DUPLICADA entre `filaPagar` e o sync de Impostos dentro da janela de 12h (confirmado ao
  vivo: `atualizado_em` do espelho não mudou numa segunda passada que reusou o cache).
- **Nenhuma regra de classificação mudou** — os 2 pontos que buscavam o detalhe
  (`filaPagar`/`sincronizarImpostosTitulos`) só trocaram a chamada direta pelo helper; tudo que
  lê `d.categoria?.id`/`d.historico`/etc. continua idêntico. Contas a receber ganhou o mesmo
  espelho (`filaReceita`, antes do `excluirMensal` de sempre) — ainda **sem nenhum consumidor no
  DRE**, serve de base pra um futuro relatório de contas a receber (mesmo espírito de
  `olist_vendedores` na Fase 1: espelhado, ainda não usado em nenhuma tela).
- **Validado contra outubro/2026 Rampa** (mês já conferido manualmente várias vezes): DRE
  comparado grupo a grupo antes/depois da mudança, batendo exatamente (classificação não mudou,
  só a origem do `d`). Espelhos confirmados populados (152 pagar, 230 receber).
- **Efeito colateral do próprio teste, corrigido**: interromper manualmente (via `TaskStop`) uma
  chamada em andamento do `mesFechamento` deixou `financeiro_mensal` com linhas de CMV
  deletadas-mas-não-repostas por uma execução; e rodar várias chamadas em paralelo contra o MESMO
  ciclo (`financeiro_sync_status`) causou uma corrida de leitura-e-escrita que corrompeu o
  checkpoint (`periodosPagar` virou `null`). **Não é bug do cron de produção** (que nunca roda
  duas vezes ao mesmo tempo pra mesma empresa) — foi reparado com um reinício limpo (serial, uma
  chamada por vez) do mesmo ciclo, que resolveu os dois problemas porque toda "execução nova"
  reconstrói o checkpoint e repopula CMV do zero. **Lição**: nunca rodar chamadas concorrentes
  contra o mesmo `?acao=sync-diario&...` (mesma empresa/chave) em teste manual — o desenho do
  checkpoint assume uma única chamada em voo por vez, igual o cron real.

---

## Módulo Financeiro (DRE) (`api/financeiro.js` — DRE/CRUD e `?acao=sync-diario` no mesmo arquivo)

DRE gerencial pra Rampa e TF (balanço/fluxo de caixa ficam pra depois — este módulo cobre só o
DRE). Prioridade explícita do usuário; decisão dele sobre regime contábil (2026-11-20): **receitas
e impostos sobre a venda por competência, despesas por caixa** — descasamento entre os dois mês a
mês é esperado, não é bug. **Exceção, desde 2026-11-21**: CMV (grupo `4.01`) é por competência
também (mês da nota de venda emitida), não por caixa — ver "CMV real" abaixo pro motivo (compra
paga não é o custo da venda).

- **Plano de contas** (`financeiro_plano_contas`, ~16-20 linhas, seed manual): mapeia
  `codigo_grupo` (ex: `"2.06"`) pra uma `linha_dre` (slug usado por `api/financeiro.js` pra montar
  os blocos do DRE, na ordem certa) e um `regime` (`competencia`/`caixa`/`manual`). Os grupos
  `6.01`/`6.02` (Entradas/Saídas) têm `entra_dre=false` — nunca aparecem no relatório, mas existem
  pra não travar um futuro fluxo de caixa.
- **Categorias da Tiny** (`financeiro_categorias`, cache de `GET /categorias-receita-despesa`,
  sincronizada 1x/dia): cada categoria tem `codigo_grupo` (extraído por regex do campo `grupo` da
  Tiny) e um flag `forca_manual`. **Grupos/categorias que NUNCA são puxados automaticamente da
  Tiny, mesmo que existam lançamentos lá** (apuração não-mensal ou valor que precisa de
  estimativa, não o dado bruto):
  - `financeiro_plano_contas.regime='manual'` no grupo `5.02` (Impostos sobre o resultado —
    IRPJ/CSLL são apurados trimestralmente; um pull mensal bruto distorceria o DRE).
  - `financeiro_categorias.forca_manual=true` nas categorias de provisão (inadimplência, 13º
    salário, depreciação) dentro de grupos que por outro lado sincronizam normal.
  - Pra esses casos, o lançamento é sempre manual via `financeiro_lancamentos_manuais`
    (`codigo_grupo` + `subitem` livre, ex: `"Provisão"` vs `"Ajuste"` dentro do grupo `5.02`).
- **Fonte de cada grupo** (`financeiro_plano_contas.fonte_tiny`): `GET /caixa` (lançamentos de
  caixa da Olist) devolve **403 com a conexão OAuth atual** — testado ao vivo, o token de acesso
  não tem nenhuma role de caixa/extrato entre as 48 liberadas (é permissão de app, só o Rafael
  resolve isso ampliando o escopo no painel da Tiny). Por isso:
  - Receita (`1.01`-`1.03`): fonte `contas_receber`, mês = **data de emissão** (`dataCompetencia`
    nunca vem preenchida em contas a receber na prática — confirmado ao vivo em vários títulos
    pagos; emissão já é a competência de uma venda).
  - Imposto sobre venda (`5.01`): fonte `contas_pagar`, mês = `dataCompetencia` real do título
    (essa sim vem preenchida em contas a pagar), buscado numa janela alargada por vencimento
    (±1 mês) porque vencimento pode ficar longe da competência real.
  - Despesas (`2.xx`/`3.01`/`3.02`): fonte `contas_pagar`, mês = `dataLiquidacao` (data em que
    foi de fato pago), mesma janela alargada por vencimento.
  - CMV/Estoques (`4.01`): fonte `notas_fiscais_itens` — **não** vem de `contas_pagar` desde
    2026-11-21 (ver "CMV real" abaixo). Insumos de Serviços (`4.02`): desde 2026-12-17 vem de
    `contas_pagar` por caixa (mês do pagamento), igual as despesas — ver "Contas recategorizadas na
    Olist ficavam presas na categoria antiga" abaixo. Antes era só lançamento manual.
- **`financeiro_mensal`**: uma linha por título (não por categoria somada) — chave única
  `(empresa, titulo_tipo, titulo_id)`. A soma por categoria/mês é feita em tempo de leitura em
  `api/financeiro.js`, nunca gravada pré-somada. **Isso não é acidental** — ver "Bug de
  acumulação" abaixo pro motivo de ter sido desenhado assim.
- **Classificação por histórico (stopgap, 2026-11-20)**: pra título de contas a pagar com
  `categoria: null` na Tiny (categoria nova, criada depois do lançamento — caso real: categorias
  de imposto só foram cadastradas em 2026-11-20, títulos pagos antes ficam sem categoria pra
  sempre até alguém retaguear manualmente), o sync diário (`api/financeiro.js`,
  `?acao=sync-diario`) casa o texto do campo `historico` do título contra padrões (`PIS`, `COFINS`, `ICMS`, `ISS`/`ISSQN`, `SIMPLES
  NACIONAL`) e classifica como grupo `5.01` mesmo sem categoria real, gravando com
  `origem='tiny_historico'` (valor específico pra isso em `financeiro_mensal.origem`, distinto de
  `tiny_caixa`/`tiny_competencia`/`manual`) — fica visualmente distinguível de uma classificação
  oficial da Tiny. **Escopo deliberadamente restrito ao grupo `5.01`** — nunca estender esse
  mecanismo pro grupo `5.02`, que é manual por desenho. Auto-corretivo: quando a categoria for
  corrigida na Tiny, o próximo sync substitui a linha pela classificação real (idempotente por
  `titulo_id`), sem precisar de script de limpeza.
- Roda 1x/dia por empresa via cron (`vercel.json`), mesmo padrão de checkpoint/retomada de
  `api/estoque-sync-diario.js` (`ORCAMENTO_TOTAL_MS`, `MAX_TENTATIVAS_POR_TITULO`,
  `SALVAR_PROGRESSO_A_CADA`, `TRAVADO_APOS_MS`). Reprocessa sempre os 2 últimos meses (mês
  corrente + anterior), não assume mês fechado como imutável. Volume medido ao vivo pra Rampa
  (2026-11-20): ~1150 títulos pra reprocessar 2 meses, ~200s de trabalho — precisa de várias
  chamadas por dia pra terminar (TF ainda não medido).

### CMV real: nota de venda × custo do produto, não compra paga (2026-11-21)
Desenho original (v1, 2026-11-20) sourceava `4.01`/`4.02` de `contas_pagar` por caixa — ou seja,
"CMV" era na prática "quanto se pagou de fornecedor no mês". **Errado por desenho, não bug**:
corrigido a pedido explícito do Rafael (compra não é o custo da venda; produto comprado em
outubro pode só ser vendido em dezembro). Produziu ~R$627 mil de "CMV" incorreto pra Rampa
(out+nov/2026) que foi apagado de `financeiro_mensal` na correção.

- **Cálculo**: pra cada nota de venda (tipoNota=S, API V2) emitida dentro da janela de 2 meses
  reprocessada, soma `quantidade × custo` de cada item (`nota.fiscal.obter.php` →
  `itens[].item.{id_produto,quantidade}`). Grava uma linha em `financeiro_mensal` por nota
  (`titulo_tipo='cmv'`, `titulo_id=<id da nota>`, `origem='tiny_notas_itens'`), mês = emissão da
  nota (mesma base da receita, pra Lucro Bruto bater).
- **Custo do produto (desde 2026-11-22, substitui o desenho original que buscava
  `preco_custo` direto na Tiny a cada item)**: nunca bate na Tiny durante o sync do financeiro —
  lê `estoque_catalogo.custo_atual` (já populado pela sincronização diária de estoque, de graça,
  no mesmo `produto.obter.php` usado pra classificação — ver "Rotina diária de estoque"). Motivo:
  buscar custo ao vivo a cada sync fazia o CMV de um mês **já fechado** mudar retroativamente
  sempre que alguém corrigia o custo de um produto na Tiny depois. Por isso existe
  `financeiro_custo_mensal` (`empresa+produto_id+ano+mes`, insert `ignore-duplicates`, nunca
  `merge`): a primeira vez que um produto aparece no "mês anterior" (dos 2 da janela), o custo
  daquele momento é congelado ali e nunca mais muda pra aquele mês; o "mês atual" (mais recente da
  janela) sempre usa `custo_atual` ao vivo. `obterCustoProduto(idProduto, ano, mes)` em
  `api/financeiro.js` decide entre os dois.
- **Só cobre o grupo `4.01` (Estoques)** — mercadoria física vendida. **Não cobre `4.02` (Insumos
  de Serviços)**: não existe hoje uma forma confiável de ligar "material gasto numa nota de
  serviço" a produtos/custo pela nota. **Atualizado 2026-12-17**: `4.02` passou a vir dos títulos de
  contas a pagar que a própria TF categoriza em "4.02.01 Materiais usados em serviços" (por caixa).
- **Produto sem custo cadastrado conta como custo R$0 nesse item** (não trava o cálculo da nota
  inteira) — o sync loga quantos itens de cada lote ficaram sem custo
  (`checkpoint (cmv): X/Y — N/M itens sem custo cadastrado neste lote`). **Testado ao vivo em
  2026-11-21: Rampa com 0 produtos com `preco_custo`/`preco_custo_medio` cadastrado em qualquer
  venda recente (CMV = R$0,00 em 256 notas) — TF já tem custo cadastrado em parte do catálogo
  (CMV = R$3.835,85 em 260 notas, não-zero)** — pra Rampa, enquanto isso não mudar, o CMV aparece
  como R$0 no DRE (subestimado, não estimado errado); pra TF, o valor já reflete parcialmente a
  realidade, mas ainda subestimado enquanto nem todo produto tiver custo cadastrado. O cadastro de
  custo é manual, direto na Tiny (tela do produto). **Correção (2026-11-25)**: a afirmação
  original aqui ("não existe endpoint de API pra escrever `preco_custo`") estava incompleta —
  checava só o endpoint errado. `PUT /produtos/{id}/preco` é mesmo só pra preço de venda
  (`preco`/`precoPromocional`), mas existe um endpoint **dedicado** pra custo:
  `PUT /produtos/{id}/custos`, que edita o histórico de custo do produto — confirmado ao vivo que
  esse histórico existe de verdade na conta (campo `custos[]` no `GET /produtos/{id}`, cada item
  com `id`, `data`, `saldoAtual`, `saldoAnterior`, `precoCusto`, `custoMedio`, `precoVenda`,
  `impostosRecuperaveis` — exatamente o payload que a doc da v3 pede pra escrever nesse endpoint).
  **Nenhuma escrita foi testada ainda** (mudaria custo real em produção) — só a leitura foi
  confirmada ao vivo. Ver "CMV paralelo" abaixo pro que isso destrava.
- **Congelamento por mês, mesma regra de reprocessamento de 2 meses**: enquanto um mês está
  dentro da janela (atual + anterior), o CMV é recalculado a cada sync com o custo que estiver na
  Tiny **naquele dia**; quando o mês sai da janela, nunca mais é tocado — fica congelado no
  último valor calculado enquanto ainda estava na janela (não exatamente no último dia do mês,
  mas pouco depois, dentro do mês seguinte). Decisão explícita do Rafael: evita que cadastrar um
  custo novo mude retroativamente o resultado de um mês já fechado há mais de 2 meses.
- **Migration necessária** (já aplicada em produção): `financeiro_mensal.titulo_tipo` e
  `financeiro_mensal.origem` tinham `CHECK` restringindo os valores aceitos — precisou adicionar
  `'cmv'` e `'tiny_notas_itens'` às listas permitidas. `financeiro_plano_contas.fonte_tiny`
  também tinha `CHECK`, precisou adicionar `'notas_fiscais_itens'`.

#### Bug: falha passageira da Tiny virava "custo zero" (corrigido, 2026-11-22)
`buscarDetalheNotaVendaV2` e `buscarCustoProdutoV2` não checavam `retorno.status === "Erro"` —
se a Tiny respondesse HTTP 200 com um erro no corpo (instabilidade, rate-limit momentâneo), o
código simplesmente não achava `retorno.nota_fiscal`/`retorno.produto`, e `custo` virava `0`
silenciosamente, sem lançar exceção e **sem entrar na fila de retentativa** (`filaCmv`/
`MAX_TENTATIVAS_POR_TITULO`, que só é acionada por exceção). Visto em produção: a contagem de
notas com CMV zerado mudava a cada sync (12 → 31 → 28 em Rampa, por exemplo) mesmo com o
catálogo de custos estável — um script de diagnóstico (consultando os mesmos produtos/notas
direto na Tiny) não achou nenhum produto de verdade sem custo entre os que apareciam zerados.
Piorou porque um script de debug bateu na mesma conta/token da Tiny ao mesmo tempo que o sync de
produção, aumentando a chance de a Tiny recusar/atrasar alguma chamada pontual.
- **Corrigido**: as duas funções agora checam `retorno.status === "Erro"` e lançam exceção
  (mesmo padrão que `listarNotasVendaV2` já usava) — o erro propaga pro `catch` em
  `executarSyncDiario` que devolve a nota pra `filaCmv` (até `MAX_TENTATIVAS_POR_TITULO` vezes),
  em vez de gravar CMV subestimado de forma permanente.
- **Lição**: o mesmo padrão de "resposta HTTP 200 com erro no corpo" que já tinha mordido outras
  partes do projeto (ver `listarNotasVendaV2`, que já tratava isso) apareceu de novo em código
  novo que não seguiu o padrão — ao escrever uma chamada nova pra Tiny, sempre checar
  `retorno.status === "Erro"` explicitamente, nunca confiar que um campo ausente no JSON (ex:
  `produto` ausente) significa "sem custo"/"vazio" em vez de "a chamada falhou".

#### Bug: produto inativado na Tiny perdia o custo no CMV (corrigido, 2026-11-23)
`estoque_catalogo` só guardava produto **ativo** (`situacao=A` na busca de
`api/estoque-sync-diario.js`) — produto inativado/descontinuado na Tiny saía do catálogo (a
limpeza em `limparForaDoCatalogo` existe exatamente pra isso) e `custo_atual` deixava de existir
pra ele. Problema: o CMV usa esse valor pra **qualquer mês da janela de 2 meses**, incluindo
vendas feitas quando o produto ainda estava ativo — um produto vendido em outubro e inativado
depois (ex: antes do fechamento de outubro acontecer) virava custo R$0 no CMV daquele mês, por
estar inativo **hoje**, não por estar sem custo cadastrado. Achado ao vivo (Rampa, 2026-11-23):
`PJO221114`/`PJO221117`, ambos com `preco_custo` cadastrado normal na Tiny (`situacao: "I"`),
ficaram de fora do catálogo e contaram R$0 de custo em 3 notas de outubro.
- **Corrigido**: `api/estoque-sync-diario.js` agora busca `situacao=A` **e** `situacao=I`
  (`buscarTodosProdutos`, duas passadas de `produtos.pesquisa.php`) e grava os dois em
  `estoque_catalogo`, com uma coluna nova `ativo` (boolean, migration aplicada em produção)
  marcando qual é qual — `p.situacao === "A"` no retorno do `produto.obter.php` de cada item,
  não o resultado da busca (mais preciso, evita qualquer divergência entre as duas chamadas).
  **Nunca mais remover produto inativo do catálogo** — ele só some de verdade se nem aparecer
  mais em nenhuma das duas buscas (produto excluído de fato).
- **`api/financeiro.js` (`lerCustoAtualCatalogo`) não filtra por `ativo`** — lê todo mundo,
  então o CMV já pega custo de produto inativo automaticamente, sem mudança nenhuma lá.
- **`api/estoque.js` (`buscarCatalogoElegivel`) passou a filtrar `ativo=eq.true`** — a aba
  Estoque é sobre estoque **atual**, então continua só mostrando produto ativo; sem esse filtro
  novo, produto descontinuado passaria a aparecer ali também (regressão que esse filtro evita).
- **Decisão do Rafael**: "esses itens estão inativos hoje, mas estavam ativos em outubro, então
  tem que ter o custo considerado" — situação atual do produto na Tiny não deve retroagir sobre
  o custo de um mês em que ele ainda estava ativo e foi vendido.

### Intercompany Rampa↔TF (2026-11-22)
A Rampa vende pra TF abaixo do custo; em contrapartida a TF paga algumas despesas da Rampa (e,
mais raro, o inverso também acontece). Pedido explícito do Rafael: separar esses lançamentos numa
coluna própria no DRE das duas empresas (**Operacional** vs **Intercompany Rampa↔TF**), sem mudar
o total que já existia (`total = operacional + intercompany` em todo bloco/subtotal — ver
`montarDRE` em `api/financeiro.js`).

- **Receita/CMV da Rampa (grupos `1.01` e `4.01`): automático.** Toda nota de venda da Rampa pro
  cliente TF (cadastro na Tiny da própria Rampa: "TF COMERCIO E SERVICOS LTDA", id `893415936`,
  CNPJ `51.251.441/0001-05`) marca `intercompany=true` sozinho, a cada sync — tanto na receita
  (`d.cliente.id === ID_CLIENTE_TF_NA_RAMPA`) quanto no CMV (`calcularCmvNota` compara o CNPJ do
  cliente da nota contra `CNPJ_TF`). Na tela, esse apontamento aparece como texto fixo
  ("✓ automático" / "Automático — nota de venda pro cliente TF"), sem checkbox — mexer nele na mão
  seria sobrescrito no sync do dia seguinte.
- **Despesas de QUALQUER empresa (`titulo_tipo=pagar`): sempre manual.** Não tem padrão
  confiável pra detectar sozinho (nome de fornecedor varia, não é sempre "TF" no texto) — por
  isso **Rafael pediu que a marcação manual exista simetricamente nas duas empresas** ("vamos
  permitir que na Rampa também possa ser anotado se uma despesa for da TF, então ambas as
  empresas podemos registrar essa informação"). Desde 2026-11-24 isso **não** grava mais um
  boolean na própria linha do `financeiro_mensal` — ver "Alocação intercompany manual" abaixo.
- **Coluna `descricao`** (nome do contato/histórico do título): sempre recalculada a cada sync,
  existe só pra dar contexto na tela de drill-down (não é usada em nenhum cálculo do DRE).
- **Testado ao vivo em 2026-11-22**: 3 ciclos completos do sync (Rampa, 1410/1410 títulos, zero
  erro) e a tela (login → seleção de empresa → Financeiro/DRE → drill-down → marcar/desmarcar
  checkbox, PATCH confirmado e DRE recalculando em tempo real) — isso testava o desenho antigo
  (checkbox tudo-ou-nada), substituído pelo de baixo.

### Colunas renomeadas: Operacional→Real, Total→Ajustado (2026-11-24)
Pedido do Rafael, pra ficar mais claro o que cada coluna significa agora que o DRE tem lógica de
sinal em cima do valor bruto (ver redesenhos desta mesma data). Troca só de rótulo na tela
(`index.html`) — os nomes internos dos campos (`valorOperacional`, `totalOperacional`,
`subtotalOperacional` etc. em `api/financeiro.js`) continuam iguais, não é uma migration. Vale
pra toda a tela do DRE (é a mesma coluna renderizada em toda linha, inclusive a alocação manual de
despesa já existente), não só pra receita/CMV automático abaixo.

### Receita/CMV automático Rampa→TF: Real sempre cheio, Intercompany com sinal invertido (redesenho, 2026-11-24)
Pedido do Rafael, na mesma linha do redesenho de intercompany manual (ver "Operacional sempre
bruto, Intercompany com sinal" acima, que só valia pra despesa manual): agora o automático
(receita `1.01` e CMV `4.01`, marcado por `intercompany=true` no sync — ver "Intercompany
Rampa↔TF" acima) segue o mesmo padrão de "Real sempre mostra o valor cheio, sem zerar". Antes
(desde 2026-11-22), uma linha marcada `intercompany=true` ia inteira pra coluna Intercompany
(Real ficava R$0,00 pra ela). Agora: Real sempre recebe o valor cheio (igual uma venda normal), e
o mesmo valor entra **negado** no Intercompany — pras duas linhas, receita e CMV.

- **Pedido específico do Rafael** (corrigindo um pedido anterior, no mesmo dia, que tinha o sinal
  oposto): "a receita deve ficar negativa, e o CMV deve ficar negativo também, de forma que o
  resultado deles no Lucro Bruto seja positivo" — com um número de conferência (outubro/2026 da
  Rampa): R$10.895,64 positivo.
- **Efeito**: como a Rampa vende pra TF abaixo do custo (CMV > receita nessas notas), negar os dois
  inverte o sinal da conta receita−CMV dentro da coluna Intercompany — o que seria um prejuízo de
  R$10.895,64 (receita menor que custo) vira um ganho de R$10.895,64 **nessa coluna**. A coluna
  Ajustado (Real+Intercompany) zera pra essas linhas especificamente (valor cheio + o mesmo valor
  negado = R$0,00) — o efeito da venda abaixo do custo fica todo absorvido/reclassificado na
  coluna Intercompany, sem sobrar nem faltar nada no total.
- **Implementado em `montarDRE` (`api/financeiro.js`)**: dentro do loop principal, quando a linha
  não é `titulo_tipo=pagar` (ou seja, não passa pela alocação manual) e tem `intercompany=true`,
  chama `somar(grupo, valor, false, leaf)` (Real, valor cheio) e depois `somar(grupo, -valor, true, leaf)`
  (Intercompany, valor negado) — mesmo padrão estrutural do `aloc` (gross + ajuste), só que aqui o
  ajuste é o espelho negativo do valor cheio, não um valor parcial escolhido à mão.
- **Testado ao vivo**: outubro/2026 da Rampa via `vercel dev` local — bloco "Lucro Bruto":
  Real R$87.854,42, Intercompany **R$10.895,64** (bateu exatamente com o número do Rafael),
  Ajustado R$98.750,06. Linha `1.01 Venda Interna`: Real R$492.364,21, Intercompany -R$5.739,28,
  Ajustado R$486.624,93. Linha `4.01 Estoques`: Real R$358.163,21, Intercompany -R$16.634,92,
  Ajustado R$341.528,29.

### Alocação intercompany manual — valor parcial + categoria de destino (redesenho, 2026-11-24)
O desenho original de despesa manual (acima, 2026-11-22) era um checkbox por título: tudo ou
nada, sempre na mesma categoria, e só tirava o valor do Operacional de quem pagou — não fazia
esse valor aparecer de fato no DRE da outra empresa. Pedido explícito do Rafael pra substituir:
> "acho melhor que não deixemos o intercompany da forma como está, para somente marcar ao lado
> da parcela. o ideal é termos uma janela de lançamento. onde escolhemos a despesa e dizemos
> qual parte daquele valor é intercompany, pois pode acontecer de não ser o total. [...] se
> estamos assumindo que esse valor será removido de uma empresa, ele deve entrar na outra
> empresa. então devemos poder escolher em qual categoria ele irá entrar na outra empresa. e
> aparecer na coluna de intercompany da outra empresa também."

Desenhado primeiro como mockup (Design canvas) e aprovado por ele antes de qualquer código.

- **Tabela nova `financeiro_intercompany_alocacoes`** (sem coluna `ano`/`mes` — o mês é sempre
  herdado do título real, nunca fixo, pra sobreviver a reclassificação): `empresa_origem`,
  `titulo_tipo` (sempre `'pagar'` na prática — único caso manual, igual antes),  `titulo_id`,
  `valor_alocado` (pode ser menor que o valor total do título), `empresa_destino`,
  `codigo_grupo_destino` (categoria escolhida — pode ser diferente da categoria do título na
  origem), `nota` opcional. Única por `(empresa_origem, titulo_tipo, titulo_id)` — um título tem
  no máximo uma alocação (não dá pra splitar um título em mais de um destino/categoria). RLS
  ligado, sem policy (mesmo padrão das outras 16 tabelas — service_role do backend ignora RLS).
  `empresa_destino` nunca é escolhida pelo usuário: é sempre `empresaContraria(empresa_origem)`
  (só existem duas empresas hoje).
- **O boolean `financeiro_mensal.intercompany` não é mais lido em lugar nenhum pra
  `titulo_tipo=pagar`** — só continua valendo pro caso automático de receita/CMV (acima), que
  não foi tocado por este redesenho. As 7 marcações manuais que existiam (checkbox do desenho
  antigo) foram migradas pra `financeiro_intercompany_alocacoes` com valor cheio e
  `codigo_grupo_destino` = mesma categoria da origem (é o que o checkbox fazia), e o boolean
  dessas 7 linhas foi resetado pra `false` (não é mais usado, ficaria confuso deixar `true`).
- **`montarDRE` (ver função em `api/financeiro.js`)**: pra cada título de despesa que tem
  alocação, injeta o valor **bruto e cheio** do título no bucket `operacional` (nunca mais faz
  split aqui — ver "Operacional sempre bruto, Intercompany com sinal" abaixo) e, separadamente, o
  valor alocado **negativo** no bucket `intercompany`, mesmo `codigo_grupo`. Separadamente, pra
  cada alocação cuja `empresa_destino` é a empresa sendo visualizada, **injeta uma entrada
  sintética positiva** — sem nenhuma linha real em `financeiro_mensal` por trás — no
  `codigo_grupo_destino` escolhido, bucket `intercompany`. **Só roda em modo não-consolidado** —
  ver próximo bullet.
- **Por que não roda no `acao=dre&consolidado=true`**: o título real já conta o valor cheio uma
  vez, do lado de quem pagou. Se a injeção sintética também rodasse ali, o valor apareceria
  2x no total consolidado. Visualizar uma empresa de cada vez é exatamente o caso de uso do
  Rafael ("quando olho o DRE **somente da rampa**") — o consolidado continua mostrando o dado
  real sem nenhuma reclassificação manual, que é uma pergunta diferente (correta à sua própria
  maneira: soma o que de fato saiu do caixa de cada empresa).
- **`acao=titulos` (drill-down)**: cada título de despesa vem anotado com `alocacao` quando já
  tem uma (pra mostrar o botão com o valor/categoria atual); as entradas sintéticas de destino
  entram como linhas extras (`sintetico:true`) quando o grupo pedido bate com o
  `codigo_grupo_destino` de alguma alocação apontando pra essa empresa — clicável do mesmo jeito
  (abre o mesmo modal, pré-preenchido a partir da alocação).
- **Endpoints**: `POST /api/financeiro?acao=intercompany-alocacao` (cria/edita — upsert por
  `Prefer: resolution=merge-duplicates` na chave única) e `DELETE` do mesmo `acao` (remove —
  título volta a ser 100% operacional na origem e some do destino). Substituem o antigo
  `PATCH ?acao=marcar-intercompany`, removido.
- **Tela** (`index.html`): o checkbox da tabela de drill-down virou um botão — "+ Intercompany"
  quando não tem alocação, `🔗 R$ X → <empresa>` quando tem (origem) ou `🔗 de <empresa>`
  (destino, linha sintética) — que abre um modal novo (`modal-alocacao-overlay`,
  `abrirModalAlocacao`) com o valor total do título, um campo de valor parcial com preview ao
  vivo (quanto sai/entra em cada empresa), um `<select>` de categoria de destino (lista o plano
  de contas inteiro, igual o modal de lançamento manual) e nota opcional. Salvar/Remover
  recarrega o DRE inteiro e o próprio drill-down (`mtRecarregar`, guarda a última
  abertura do modal de títulos pra poder recarregar sem fechar o fluxo).
- **Testado ao vivo em 2026-11-24**: TF outubro/2026, grupo `2.06` — criada uma alocação parcial
  (R$1.200 de um título de R$3.000, categoria de destino `2.05`), confirmado que (a) o total do
  grupo `2.06` na TF não mudou (só a divisão operacional/intercompany), (b) o grupo `2.05` da
  **Rampa** passou a mostrar os R$1.200 a mais na coluna Intercompany, aumentando o total do
  grupo, e (c) a linha sintética apareceu no drill-down da Rampa como "🔗 de TF", clicável,
  reabrindo o modal pré-preenchido com os dados certos. Removida a alocação de teste depois —
  banco voltou a ter só as 7 migradas do desenho antigo.

### Intercompany manual: Operacional passa a ser sempre o bruto, Intercompany fica com sinal (redesenho, 2026-11-24)
No mesmo dia do redesenho acima, depois de usar/revisar a v1 (split positivo: o valor saía do
Operacional e ia pro Intercompany, mas o **total do grupo na origem não mudava** — só trocava de
coluna), o Rafael apontou o problema: "a questão do intercompany não está boa ainda" — o total
real da empresa que pagou não refletia que aquele valor não é dela de verdade. Pedido dele:
> "a gente considerar aquela primeira coluna do DRE [...] como as despesas que estão na empresa,
> independente do que é, se ela está no intercompany ou não, vai aparecer tudo que está
> cadastrado na empresa [...] aquela segunda coluna, que é o intercompany, a gente vai fazer um
> lançamento que ele pode ser positivo ou pode ser negativo. [...] vamos supor que eu tenho uma
> despesa na rampa [...] de R$3.000, só que essa despesa é da TF. [...] na primeira coluna, essa
> despesa apareceria ali. Na segunda coluna, como ela está indo para a TF, [...] ficaria [...]
> menos R$3.000. E [...] a última coluna [...] ficaria, de fato, o DRE real da empresa. [...] Por
> outro lado, lá na TF vai ser o oposto. [...] na primeira coluna [zerada] [...] na segunda coluna
> vai aparecer um número positivo [...] e na última coluna vai estar o valor de R$3.000."

- **Modelo novo**: Operacional (coluna 1) = valor **bruto** lançado na empresa, sempre, sem
  nenhum split — exatamente o que estaria lá sem o recurso de intercompany existir. Intercompany
  (coluna 2) passa a ser um ajuste **com sinal**: negativo na empresa que pagou mas não é dela de
  verdade, positivo na empresa que é a dona real da despesa. Total (coluna 3 = col1+col2) é o
  "DRE real" por empresa — na origem ele **cai** pelo valor alocado (antes ficava igual), no
  destino **sobe** pelo mesmo valor. Bônus: a coluna Intercompany das duas empresas, pro mesmo
  lançamento, sempre soma zero — nada se perde nem duplica.
- **Só muda o lado da origem** (`montarDRE`, bloco `if (aloc)`): em vez de `resto`/`alocado`
  positivos somando pro mesmo total de antes, agora soma o valor cheio em `operacional` e o valor
  alocado **negativo** em `intercompany`. O lado do destino (`alocacoesDestino`, entrada
  sintética) já era positivo e não mudou — continua certo nesse modelo.
- **Escopo deliberado: só despesa manual.** O mecanismo automático de receita/CMV (venda
  Rampa→TF, grupos `1.01`/`4.01` — ver "Intercompany Rampa↔TF" acima) continua exatamente como
  estava (total intocado, decisão de 2026-11-21) — o próprio Rafael disse não saber ainda como
  aplicar esse modelo de sinal lá ("em relação à receita e ao custo [...] eu não sei exatamente
  como é que a gente poderia fazer"). Fica pra uma decisão futura, separada desta.
- **Tela**: textos do modal de alocação e do drill-down atualizados pra não falar mais em
  "sai do Operacional" (não sai mais — o bruto fica) — agora "negativo no Intercompany" /
  "positivo no Intercompany". Coluna Intercompany ganhou cor: vermelho quando negativa, verde
  quando positiva (antes só tinha uma cor pra "tem valor" vs "zerado").
- **Testado isolado (sem precisar login/produção)**: a função `montarDRE` real foi carregada via
  `vm` direto do arquivo (sem tocar Supabase/Olist) e chamada com o exemplo exato do Rafael
  (R$3.000, alocação total e parcial) — Rampa bateu 3000/-3000/0, TF bateu 0/3000/3000; conferido
  também o caso parcial (1200 de 3000: Rampa 3000/-1200/1800, TF 0/1200/1200). Criar um usuário de
  teste pra validar pela UI foi bloqueado pelo classificador de auto mode (criação de conta
  requer autorização explícita) — a validação ficou só no nível da função, não passou pela tela.

### Bug de acumulação em `financeiro_mensal` (corrigido, 2026-11-20)
O desenho original de `financeiro_mensal` era pré-somado (uma linha por categoria/mês, `valor`
já agregado), com o sync acumulando em memória (`acumulado[chave].valor += valor`) e fazendo
upsert a cada checkpoint de 20 títulos. **Quebrou na prática**: o upsert usa `Prefer:
resolution=merge-duplicates`, que **substitui** a coluna `valor` no conflito (é um `SET col =
EXCLUDED.col` coluna-a-coluna), não soma — então cada checkpoint sobrescrevia o total do
checkpoint anterior pra mesma categoria/mês (e o mesmo valeria entre invocações separadas, já
que cada chamada nova do Node começa com o acumulador vazio). Visto ao vivo: receita de
outubro/2026 aparecia como R$8.431,09 em vez do valor real (~R$428 mil). **Lição**: um upsert com
`merge-duplicates` nunca é seguro pra acumular um total em cima de chamadas parciais — ou a
chave é granular o suficiente pra cada upsert ser idempotente por si só (como ficou: uma linha
por título), ou a soma tem que acontecer inteira numa única chamada, nunca em pedaços.

### Bug: janela de busca cortava no dia 28 de todo mês (corrigido, 2026-11-23)
`executarSyncDiario` montava o fim da janela de busca (emissão pra contas a receber, vencimento
pra contas a pagar) com `formatarData(ano, mes, 28)` — dia **fixo**, não o último dia real do
mês. Resultado: títulos emitidos/vencidos nos dias 29, 30 e 31 nunca eram nem buscados na Tiny —
não apareciam nem classificados nem em "não classificado", simplesmente não existiam pro DRE.
Isso afeta todo mês com mais de 28 dias (ou seja, todos exceto fevereiro), toda vez que o sync
roda. Achado ao vivo verificando a receita de outubro/2026 da Rampa direto na Tiny: 8 títulos de
contas a receber emitidos em 29-30/10, R$ 20.700,31, estavam fora da janela e por isso ausentes
do DRE. **Corrigido**: as duas janelas agora usam `ultimoDiaDoMes(ano, mes)` (helper que já
existia, usada em outro lugar do arquivo) em vez do `28` fixo. **Lição**: nunca hardcodar um
número de dia como "fim do mês" — mesmo um "quase sempre certo" como 28 (que só erra em 10 dos 12
meses) é um bug silencioso, porque não dá erro nenhum, só omite dado sem avisar.

### Bug: buraco no cache de Relatórios de Vendas por delete-then-insert não atômico (achado, 2026-11-23)
`salvarNoCache` (`api/_lib/relatorio-coleta.js`) sempre apaga as linhas do período antes de
regravar (`DELETE` seguido de `INSERT`) — pensado pra limpar nota que deixou de valer (devolução
cancelada, pedido que ganhou NF própria). Problema: se a coleta daquele período falhar ou vier
vazia/parcial por qualquer motivo depois do DELETE (timeout da Tiny, aba fechada no meio do loop
pesado no frontend, rate-limit) a janela fica sem nenhuma linha e sem nenhum erro visível na
tela. Achado comparando nota a nota contra a Tiny pra investigar uma reclamação de receita
errada: dois buracos reais no cache "produto" da Rampa — **17 a 22/10/2026** (38 notas, R$
123.854,90) e **12 a 15/11/2026** (18 notas, R$ 66.459,90) — nenhum alerta indicava isso, o
relatório só mostrava menos venda do que existia de verdade. **Dado corrigido** re-coletando os
dois períodos manualmente (rodando a mesma lógica de `executarSyncDiario` localmente, com janela
arbitrária em vez dos últimos 7 dias — bateu num rate-limit da Tiny na primeira tentativa,
confirmando a própria causa suspeita; resolvido esperando a API liberar e espaçando mais as
chamadas). Outubro da Rampa foi de R$ 369.843,66 pra **R$ 493.698,56** em "produto" depois do
backfill. **Risco que permanece (não corrigido)**: o padrão delete-then-insert em si — qualquer
resync futuro de um período pode abrir o mesmo buraco se falhar no meio (rate-limit incluído, como
aconteceu aqui mesmo durante a correção). Uma correção futura precisaria só apagar depois de
confirmar que a nova coleta veio não-vazia (ou comparar contagem antes de trocar). **Atenuado
(não eliminado) em 2026-11-23** pela revalidação de situação abaixo, que pelo menos detecta e
limpa um buraco desse tipo na janela dos últimos 45 dias — fora dela, o risco continua.

### Seletor de período trocado pra ano/mês cheio, igual o DRE (2026-12-01)
Antes, a aba Relatórios tinha dois campos de data livre (`rel-data-inicial`/`rel-data-final`,
default "mês atual, dia 1 até hoje") + botão "Buscar" manual. Pedido do Rafael: usar o mesmo
padrão do DRE (ano número + mês `<select>`, sempre o mês inteiro, recarregando sozinho ao entrar
na aba ou trocar ano/mês — sem botão). `buscarRelatorioDoCache` agora calcula o 1º e o último dia
do mês escolhido em vez de ler os inputs de data; `inicializarFiltrosRelatorio` substitui
`inicializarDatasRelatorio`/`definirPeriodoMesAtual`/`definirPeriodoMesAnterior` (removidas).

### Bug: buraco de setembro (14-15/09) achado pelo mesmo padrão de delete-then-insert não
atômico — fora da janela de revalidação de 45 dias (achado e corrigido, 2026-12-01)
Rafael reportou "números de setembro não fecham, entre os dias 11 e 16". Confirmado comparando
`relatorio_cache` contra a Tiny ao vivo: tipo `produto` tinha os dias 14 e 15/09/2026 totalmente
ausentes (19 notas reais, R$90.961,99) e `representação` também (3 pedidos, R$28.128,40) — mesma
causa-raiz já documentada acima (delete-then-insert não atômico, provavelmente uma coleta que
falhou no meio entre setembro e o momento da descoberta). **Diferença desta vez**: setembro já
estava fora da janela de 45 dias da revalidação de situação (hoje é 01/12, ~77 dias depois) —
essa revalidação só detecta nota que deixou de ser válida, nunca repõe uma que nunca chegou a ser
salva, então nem ela pega esse tipo de buraco fora da própria janela. **Corrigido**: recoletados
os dois dias manualmente (mesma lógica de `atualizarDadosOlist`, rodada via script isolado contra
`vercel dev` local, escopo estreito de só 14-15/09 pra não arriscar nada fora da janela). Os
outros dias "vazios" do mês (5,6,7,12,13,19,20,26,27) são fins de semana + feriado de 7 de
setembro — confirmado contra o calendário, não são buraco. **Risco que permanece inalterado**: o
padrão delete-then-insert em si continua sem correção definitiva (ver bug acima) — qualquer
período fora da janela de 45 dias de revalidação que sofra uma falha de coleta no meio fica
invisível até alguém notar o número errado e pedir pra conferir, como aconteceu aqui.

### Revalidação passa a REPOR nota/pedido faltante, não só remover inválido — fecha a causa raiz dos 3 buracos acima (achado e corrigido, 2026-12-01)
No mesmo dia da correção do buraco de setembro (14-15/09, acima), dois novos casos reais do
MESMO padrão apareceram, confirmando que o problema nunca foi um incidente pontual:

- **Nota 013282 (produto, Rampa)**: cancelada na Olist (`situacao: "3"`, confirmado ao vivo),
  mas ainda contando como venda válida no relatório — R$6.080,00, 11/09/2026. A revalidação de
  situação (ver "Revalidação de situação" e "Bug: buraco de setembro" acima) só olhava os
  últimos 45 dias **a partir de hoje** — como hoje é 01/12 e a nota é de 11/09 (81 dias atrás),
  ela tinha saído dessa janela há semanas e nunca mais foi reconferida, mesmo tendo sido
  cancelada bem depois de emitida.
- **9 pedidos de representação de setembro nunca entraram no cache**: 799, 819, 728, 835, 850,
  752, 869 (Patrícia Curvello/Carteira 5) e 806, 807 (Rafael Vellinho/Carteira 4) — confirmados
  ao vivo na Tiny (situação "Faturado", sem NF própria, dentro da janela normal de
  representação) mas ausentes de `relatorio_cache`. Achado porque o Rafael comparou o total de
  Carteira 5 com o controle paralelo dele: R$196.807,64 no app vs. R$238.008,04 na Olist — gap de
  exatamente R$41.200,40, batendo com a soma dos 7 pedidos da Patrícia que faltavam. Mesma
  causa-raiz dos outros 2 buracos de representação já documentados (outubro, 12 pedidos;
  setembro 14-15, 3 pedidos) — uma falha de coleta que nunca foi reconferida depois.

**Causa raiz, agora resolvida de vez**: a revalidação (`revalidarNotas`/`revalidarNotasServico`/
`revalidarPedidos`, `api/_lib/relatorio-coleta.js`) sempre só REMOVIA id que ficou inválido
(`idsFicticios`) — nunca REPUNHA um id válido que nunca tinha entrado no cache (`idsFaltantes`).
Então toda vez que a coleta original falhava no meio (rate-limit, timeout — mesmo padrão de
sempre), o buraco só era fechado se alguém notasse e pedisse uma recoleta manual, como aconteceu
nos 3 casos acima. **Duas correções, as duas em `api/_lib/relatorio-coleta.js` /
`api/relatorios.js`**:

1. **Janela de revalidação sem limite fixo** (`buscarDataMaisAntigaCache`, substitui o
   `DIAS_JANELA_REVALIDACAO = 45` fixo): a cada sync diário, a janela de revalidação passa a
   cobrir a história INTEIRA já salva em `relatorio_cache` pra aquela empresa (da data mais
   antiga salva até hoje), não mais só os últimos 45 dias. Viável porque a listagem usada aqui é
   barata (sem detalhe por nota) e o volume total do cache é pequeno (~1600 linhas em 7 meses) —
   testado ao vivo: rodou em poucos segundos cobrindo 14/05 a 01/12 e já removeu sozinho mais uma
   nota cancelada que ninguém tinha reportado ainda.
2. **Catch-up de `idsFaltantes`**: as 3 funções de revalidação agora também comparam
   `idsValidos` (da listagem Olist) contra `idsCache` e, pra cada id válido que nunca entrou no
   cache, buscam o detalhe e aplicam a MESMA classificação do coletor normal (exclusão de venda
   futura por `temMarcador`, finalidade de devolução, descrição de serviço excluído, checagem de
   NF própria em representação/aguia) antes de salvar — nunca grava sem reclassificar. Usa um
   upsert de UMA linha só (`upsertCacheLinha`, `on_conflict=tipo,numero_nota,empresa` — chave
   real confirmada via SQL), diferente do `salvarNoCache` existente (que apaga e recria a janela
   inteira) — assim não arrisca nenhuma linha já correta na mesma janela.

Cada função agora devolve `{removidos, adicionados}` em vez de só um número — o endpoint
`?acao=sync-diario` reporta os dois nos logs/resposta, então uma reposição automática fica
visível (não só a remoção, como antes).

**Correção manual imediata nesta sessão** (antes do fix de código acima estar em produção): nota
013282 removida direto do cache (SQL), os 9 pedidos de representação inseridos manualmente com
os dados reais da Tiny (cliente, código, vendedor, responsável) — Carteira 5 de setembro voltou
a bater exatamente com a Olist (R$238.008,04). **Resíduo não explicado**: o controle paralelo do
Rafael aponta R$240.368,04 pra Carteira 5 em setembro — R$2.360 acima do que a Olist mostra pra
"faturado + marcador rep + sem NF própria" hoje; não investigado a fundo nesta sessão (pode ser
timing de quando ele conferiu, ou um pedido que mudou de situação depois) — vale conferir se
persistir.

**Lição, a mesma de outros itens deste arquivo (ver "Erros conhecidos" nº 11/12), só que agora
fechada pra Relatório de Vendas**: qualquer mecanismo de revalidação que só sabe REMOVER o que
ficou inválido, sem nunca REPOR o que ficou faltando, deixa a mesma classe de buraco se repetir
pra sempre — a correção real não é "recolher de novo quando alguém notar", é o catch-up rodar
sozinho todo dia.

### Bug: 12 pedidos de representação de outubro faltando no cache (achado e corrigido, 2026-11-23)
Mesma causa-raiz do bug acima (buraco por delete-then-insert não atômico), mas no tipo
`representação`, achado de um jeito diferente: o Rafael mandou a lista de vendas de representação
de outubro da Carteira 5 que ele mesmo acompanha em paralelo (35 linhas) pra comparar com o
sistema. 22 batiam, 13 não — comparação ao vivo com a Tiny (`buscarTodosPedidos` pro marcador
"rep", sem gravar nada) confirmou que 12 desses pedidos existem de verdade como representação em
outubro (R$ 62.578,40) e só não estavam no cache; o 13º item da lista do Rafael era um valor
digitado errado (R$ 2.500,00 duma MGF Leaves que na Tiny é R$ 8.188,00 — mesmo pedido, mesmo
cliente, mesma data). **Corrigido**: recoletada a representação inteira de outubro (34 pedidos,
R$ 263.615,15) e regravada no cache, substituindo as 22 linhas antigas.

### Revalidação de situação — nota cancelada DEPOIS do sync fica fantasma no relatório (corrigido, 2026-11-23)
Achado pelo Rafael comparando o relatório com o controle paralelo dele: a nota 013461 (pedido
1071, TF Comércio e Serviços, R$ 97,00, emitida 15/10/2026) aparecia como venda válida no
relatório, mas está **Cancelada** (`situacao: "3"`) na Tiny — confirmado ao vivo direto na API.
O sync diário já filtra nota cancelada (`SITUACOES_INVALIDAS`), então se essa nota fosse coletada
hoje ela nem entraria — o problema é que ela foi coletada **antes** de ser cancelada (quando ainda
era válida) e o sync diário só reconfere os últimos 7 dias; uma vez que a data de emissão "sai"
dessa janela, a nota nunca mais é revisitada, então um cancelamento que aconteça depois disso
(mesmo um cancelamento normal, dentro do prazo curto que a SEFAZ permite) pode nunca ser
percebido — inclusive porque esse período (15-22/10) coincide com o buraco de rate-limit já
documentado acima, então é provável que o cron tenha simplesmente falhado bem no dia em que
precisava reconferir essa nota.
- **Corrigido com uma segunda checagem no sync diário** (`revalidarNotas`/`revalidarNotasServico`/
  `revalidarPedidos` em `api/_lib/relatorio-coleta.js`, chamadas por `revalidarCacheSync` em
  `api/relatorios.js`): a cada rodada do cron, além da coleta normal dos últimos 7 dias, uma
  passada adicional releia a **listagem** (não o detalhe nota a nota — a listagem já traz a
  situação/se o pedido continua "faturado" com o marcador) numa janela de **45 dias** e apaga do
  cache qualquer nota/pedido que não esteja mais na lista de válidos. Por usar só a listagem
  (poucas chamadas paginadas, sem bater no detalhe de cada nota), essa passada é barata e não
  pesa no tempo de execução mesmo numa janela bem maior que os 7 dias da coleta normal.
  Testado ao vivo rodando manualmente: removeu a nota de R$97 e mais uma outra nota "produto"
  cancelada que ninguém tinha reportado ainda.
- **Não cobre tudo**: 45 dias é uma margem de segurança generosa sobre o prazo curto de
  cancelamento de NF-e pela SEFAZ, mas se uma nota for cancelada depois disso (bem incomum, mas
  não impossível), ainda ficaria fantasma até alguém notar. Também não cobre o caso de um pedido
  de representação que ganhou nota fiscal própria depois (isso exigiria olhar o detalhe do
  pedido, não só a listagem) — só o caso de cancelamento/mudança de situação, que foi o problema
  real encontrado.
- **Lição**: um sync que só olha "os últimos N dias" previne atraso de dado chegando, mas não
  protege contra dado que **deixa de valer** depois de já ter sido salvo — isso precisa de uma
  conferência própria, separada da coleta normal, voltando a olhar pra trás periodicamente.

### Bug: resposta de erro da Tiny virava título com valor zero, sem retentativa (corrigido, 2026-11-23)
`executarSyncDiario` buscava o detalhe de cada título (`GET /public-api/v3/contas-receber/{id}` e
`/contas-pagar/{id}`) e usava o corpo da resposta (`d.valor`, `d.categoria`) sem checar o status
HTTP antes. Quando a Tiny respondia com erro (rate-limit, instabilidade pontual — mesmo padrão já
visto e documentado no cálculo do CMV), `parseJSON` devolvia `{}`, e o título entrava no
`financeiro_mensal` com **valor R$0,00 e sem categoria**, de forma silenciosa — sem cair na fila
de retentativa (`MAX_TENTATIVAS_POR_TITULO`), que só é acionada por exceção. Achado investigando a
mesma reclamação de receita errada: ~50 títulos de contas a receber de outubro/2026 da Rampa
gravados como R$0,00, mas com valor real e não-zero na Tiny (confirmado ao vivo em 3 deles —
R$9.858, R$4.112,55, R$1.039,20). **Corrigido**: as duas chamadas agora lançam erro quando
`status !== 200`, caindo na mesma lógica de retentativa que erro de rede já usava. **Lição**:
mesmo padrão do bug do CMV ("200 com erro no corpo" — ver seção de CMV) apareceu de novo em
outra parte do mesmo arquivo que não tinha a checagem — ao adicionar uma chamada nova pra Tiny,
sempre checar o status/corpo de erro explicitamente, nunca confiar que um campo ausente significa
"zero"/"sem categoria" em vez de "a chamada falhou".

### "Serviço de apoio na área de vendas" nunca entra no DRE (decisão do Rafael, 2026-11-23)
Nota de serviço mensal que a Rampa emite pra receber comissão de parceiro/distribuidor (Elite,
Tubogran, Millato, Meta Caixas, Concretize Muros, Brambilla, Castanhel...) — **não é venda**, é só
o jeito de cobrar a comissão, então nunca deve contar como receita no DRE (mesmo
`DESCRICOES_SERVICO_EXCLUIDAS` que já excluía isso do Relatório de Vendas — `api/_lib/
relatorio-coleta.js`). Detecção: o `numeroDocumento` do título de contas a receber ("000130/01")
referencia o número do RPS da nota de serviço; `buscarMapaRpsParaId` busca todas as notas de
serviço da janela 1x por execução (mapa `numero_rps → id`), e só busca o detalhe (`servico.
descricao`) das que o título realmente referencia. **Não dá pra detectar pela categoria**: alguns
desses títulos vêm com categoria "Serviços prestados" (mesma de serviço de verdade, ex: frete —
não dá pra diferenciar só por categoria), mas outros (Elite/Tubogran/Meta Caixas/Millato,
confirmado ao vivo) vêm com `categoria: null` na própria Tiny — por isso a checagem roda sempre,
nunca condicionada a ter categoria.

#### Bug: título excluído continuava "não classificado" porque upsert nunca apaga (corrigido, 2026-11-23)
A exclusão acima, na primeira versão, só evitava que o título ENTRASSE de novo em
`financeiro_mensal` — mas 4 títulos (Elite/Tubogran/Meta Caixas/Millato, R$14.079,45) tinham sido
gravados com `codigo_grupo=null` por uma execução **anterior** a essa exclusão existir, e como
`upsertMensal` usa `Prefer: resolution=merge-duplicates` (só escreve, nunca apaga — mesmo padrão do
"Bug de acumulação" acima), essas 4 linhas antigas continuavam presas em "não classificado" mesmo
depois de reiniciar o `vercel dev` e rodar o sync de novo com a exclusão já no código (confirmado
ao vivo: reiniciar o servidor não mudou nada, porque o bug nunca foi de cache de módulo — era dado
velho que nada apagava). **Corrigido**: nova função `excluirMensal(empresa, tituloTipo, tituloId)`
que faz `DELETE` explícito em `financeiro_mensal`, chamada sempre que um título bate na exclusão de
apoio-em-vendas (cobre tanto não gravar de novo quanto limpar uma linha antiga de uma execução
anterior). As 4 linhas órfãs foram apagadas manualmente pra não esperar os títulos saírem da janela
de 2 meses. **Lição**: qualquer regra de exclusão que nasce DEPOIS que o dado já foi gravado por
upsert-only precisa de uma saída explícita de `DELETE` pro caso já gravado — só mudar a lógica de
inserção daqui pra frente não limpa o passado.

### Lupa (drill-down) também no nível 3 da árvore do DRE (2026-11-23)
Depois da árvore de nível 3 (ver "Módulo Financeiro (DRE)" acima — expande cada grupo pra ver a
composição por subcategoria), pedido do Rafael: cada sub-linha (leaf) também precisa de uma lupa
pra ver os títulos que a compõem, não só o grupo inteiro. `acao=titulos` ganhou um parâmetro
opcional `leaf` (a mesma string que `resolverLeaf` monta pro rótulo do nível 3) — com ele, o
endpoint busca os títulos do grupo normalmente e filtra server-side recalculando `resolverLeaf`
de cada linha, comparando com o texto recebido. `abrirModalTitulos` no frontend ganhou um 3º
parâmetro opcional (`leaf`) que, quando presente, entra na query string.

### `listarIdsContasReceber`/`listarIdsContasPagar` tinham o mesmo bug de "página perdida" do Estoque (corrigido, 2026-11-23)
Mesmo padrão já documentado em "Página perdida por rate-limit da Olist virava estoque zerado"
(seção de Relatório de Estoque) e no erro 7 de "Erros conhecidos" — `const itens = data.itens ||
[]` sem checar o status HTTP antes. Se uma página da listagem de contas a receber/pagar (`GET
/public-api/v3/contas-receber`/`contas-pagar`) respondesse com erro (rate-limit, instabilidade),
o título simplesmente nunca entrava na fila de processamento — nem como classificado, nem como
"não classificado" — ficava invisível, sem erro nenhum. Achado investigando por que duas notas de
"apoio em vendas" (Concretize Muros e Brambilla, ver acima) não tinham sido reprocessadas em
nenhuma das rodadas de hoje mesmo com a exclusão já corrigida no código: o título delas
simplesmente não estava sendo buscado. **Corrigido**: as duas funções agora lançam erro quando
`status !== 200` ou `itens` não é array, em vez de tratar como fim da paginação — mesmo padrão
aplicado em `api/estoque.js`.

### Totais Rampa não bateram entre DRE e Relatório de Vendas — investigação de 2026-11-23
Comparando NF a NF (relatório de vendas × títulos de contas a receber classificados no grupo
`1.01`), restaram só 3 casos reais de um total de ~R$76 mil em NFs aparentemente "sem
referência" (a maioria tinha "Ref. ao pedido de venda nº X" no histórico em vez de "Ref. a NF nº
X" — já estava corretamente contada, só não bate com o regex de verificação usado na investigação):
- **Kalil (NF 013421, R$1.620,05) e Dario Neves (NF 013438, R$248,56)**: busca ampla (ago-dez,
  qualquer mês) não achou NENHUM título de contas a receber pra essas NFs na Tiny — ambas são
  NFs "Emitida" normais, pagas via Pix, mas aparentemente nunca geraram um título no módulo
  financeiro da Tiny. **Não é bug do sync** — é uma lacuna do lado da Tiny/processo (venda
  faturada sem o título correspondente nunca ter sido criado); não tem o que corrigir no código,
  só fica documentado como gap conhecido.
- **Germano Petersen (NF 013394, R$1.390,00)**: esse sim é um limite real do sync — o título
  (único, sem parcelas) tem `data`="30/09/2026", um dia **antes** da emissão real da NF
  (01/10/2026), e o histórico é "Ref. ao pedido de venda nº 992" (não "Ref. a NF"), então nem a
  correção por NF salva — o título nunca é buscado porque a janela de busca de contas a receber
  usa o dia 1 exato do mês alvo como início.
  - **Tentativa de correção abortada**: cheguei a alargar o início da busca do mês mais antigo
    reprocessado em 5 dias pra trás — resolveu o Germano, mas também trouxe de volta 4 títulos que
    são **de verdade** de setembro (Shopping das Calcinhas R$5.834,40, Terra Mats R$1.229,58,
    Nova Vicenza R$321,50, e — mais grave — uma nota de Castanhel que também é "apoio em vendas"
    mas cujo RPS não bateu no mapa da janela, R$5.000) sendo contados em outubro só porque não
    tinham "Ref. a NF" pra corrigir o mês, inflando a Receita Bruta de outubro em R$13.775,48.
    **Revertido** — as 5 linhas foram apagadas manualmente e o alargamento de janela foi tirado do
    código. **Lição**: alargar uma janela de busca pra pegar um caso de borda, sem uma forma
    confiável de resolver o mês certo de cada título que ela trouxer de mais, troca um gap
    pequeno e visível (um título que falta) por um erro maior e silencioso (título do mês errado
    contado como receita) — o custo de um alargamento genérico pode ser pior que o problema
    original. Esse R$1.390 do Germano Petersen fica como gap conhecido, não corrigido.
- Gap residual original (~R$300 de ~R$493 mil) nunca foi rastreado item a item — resolvido junto
  com o resto pela reconciliação abaixo, não por achar a causa exata dele.

### Receita de Venda Interna (grupo 1.01) virou NF-based, não mais título (decisão do Rafael, 2026-11-23)
Depois da investigação acima (Kalil, Dario Neves, Germano, e um resíduo que nunca foi 100% caçado),
o Rafael cortou o problema pela raiz: **"nesse primeiro momento devemos olhar somente notas/
faturamento, e não títulos/contas a receber. O que deve entrar no DRE é o valor total da NF, não o
título. Títulos olharemos apenas depois, quando partirmos para auditoria, balanço e outras
análises."** Uma primeira tentativa (reconciliação por um "ajuste" que só fechava a diferença em
dinheiro, sem saber se cada caso individual estava certo) foi explicitamente rejeitada pelo Rafael
("você colocou só um número no DRE pra fechar a conta, mas não sabe nem se está certo") — reescrito
do zero pra fonte direta.

- **Fonte**: `sincronizarReceitaPorNotasFiscais(empresa, periodos)` em `api/financeiro.js`, chamada
  no fim do sync diário (depois que a fila de contas a receber termina). Só Rampa — `relatorio_cache`
  (fonte do Relatório de Vendas) não tem coluna `empresa`. Lê `relatorio_cache` (já auditado:
  cancelamento, revalidação, buracos de coleta corrigidos nas seções acima — não refaz nenhuma
  consulta na Olist) pros dois períodos reprocessados (mês atual + anterior) e grava uma linha por
  NF em `financeiro_mensal`, `titulo_id = id_olist` (estável e único por tipo):
  - `tipo='produto'` → leaf `1.01.01 Produtos vendidos (Danfe)` (`titulo_tipo='nf_produto'`)
  - `tipo='servico'` → leaf `1.01.03 Serviços prestados` (`titulo_tipo='nf_servico'`) — a coleta de
    Relatórios já filtra "apoio em vendas" na própria origem (`DESCRICOES_SERVICO_EXCLUIDAS`), então
    tudo que chega aqui é serviço de verdade (ex: a NF de R$2.200 da "SOCIEDADE GERAL DE EMPREITADAS",
    que o Rafael confirmou ser 1.01.03).
  - `tipo='devolucao'` → leaf `1.01.04 (-) Devoluções e estornos` (categoria real da Tiny,
    `categoria_id` 361455287), valor negativo, **como linha própria por NF** — nunca abate a venda
    original. Caso Kalil (venda NF 013421 R$1.620,05 + devolução NF 013429 R$1.620,05): as duas
    aparecem separadas, exatamente como o Rafael pediu ("tem que constar 2x, venda e estorno").
  - `intercompany`: marcado automaticamente comparando o CNPJ do cliente da NF
    (`relatorio_cache.cliente_cnpj`) contra `CNPJ_TF` — mesmo padrão já usado no CMV (ver
    "Intercompany Rampa↔TF"). Sem isso a receita por NF perderia esse apontamento (achado testando a
    NF 013495, R$0,50, cliente TF).
- **Título de contas a receber nunca mais gera linha nenhuma de receita** (ver "Receita por título
  eliminada por completo" logo abaixo, decisão de 2026-11-24 que generalizou isto além do grupo 1.01):
  todo título do loop de contas a receber é só `excluirMensal`'d, incondicionalmente.
- **Resolve os três casos da investigação sem nenhum código especial**: Germano Petersen (NF do dia
  1/10, nunca teve problema — só o título que ficava fora da janela por causa da emissão num dia
  diferente), Dario Neves (NF do dia 9/10 marcada "nota futura", mas é a nota de entrega/remessa de
  verdade, contada normal), Castanhel (entra pelo valor cheio da NF, sem segunda-adivinhação contra o
  título — o Rafael reconheceu que esse caso "está estranho", mas títulos ficam pra depois) — todos
  já estavam certos em `relatorio_cache`, o problema nunca foi a NF, só a tentativa de achar o título
  certo pra ela.
- **Bug achado rodando a primeira vez (corrigido no mesmo dia)**: 7 títulos de outubro (D1 Litoral
  R$11.014,50, Bordini Green R$4.797,52 em 3 parcelas, Kalil OC 1852 R$3.759,32 em 2 parcelas —
  uma NF diferente da do caso de devolução acima —, Termofrax R$1.340,00) continuaram classificados
  como `receber` depois do primeiro sync, duplicando a receita (R$20.911,34) porque a NF deles já
  tinha sido contada pela função nova, mas o título antigo nunca foi revisitado nessa chamada
  (mesmo padrão de borda do caso Germano, só que aqui sobra em vez de faltar — a parcela/título tem
  uma data própria que pode cair fora da janela de busca mesmo com a NF dentro do mês). **Corrigido**:
  `sincronizarReceitaPorNotasFiscais` agora começa cada período apagando qualquer `titulo_tipo='receber'`
  ainda presente em `codigo_grupo='1.01'` daquele mês/empresa, antes de gravar as linhas por NF — torna
  a limpeza automática a cada sync, sem precisar de SQL manual de novo.
- **Escopo: só os 2 meses reprocessados (mês atual + anterior)** — mês que já saiu da janela fica
  congelado com a classificação antiga por título (mesmo padrão de "congelamento" já usado no CMV).
  Confirmado ao vivo: setembro/2026 Rampa ainda tem 17 títulos somando R$44.364,49 em `1.01` pela via
  antiga, intocados de propósito (não foram migrados nem apagados — apagar sem substituir seria
  perder receita real de um mês fechado). Se precisar re-auditar um mês antigo pelo método novo,
  seria um backfill manual, não automático.
- **Lição**: um "ajuste" que só fecha o número total escondia um caso novo (viu-se isso rodando essa
  mesma correção — achamos a duplicação dos 7 títulos só porque comparamos a NF-based contra a
  título-based linha a linha, não só o total). Fonte única por NF, com `titulo_id` estável por nota,
  deixa qualquer divergência futura visível e fácil de achar (basta comparar os dois caminhos), em
  vez de escondida atrás de uma única linha de ajuste.

### Receita por título eliminada por completo + generalização pra TF (decisão do Rafael, 2026-11-24)
Até aqui, só o grupo 1.01 (Venda Interna) da **Rampa** tinha saído do caminho título-based (ver
seção acima, 2026-11-23) — grupos 1.02/1.03 continuavam vindo de contas a receber, e a TF inteira
(1.01 incluído) ainda classificava receita por categoria do título, exatamente como a Rampa fazia
antes da correção. Investigando lançamentos da TF (produtos R$65.062,34/serviços R$20.432,00 do
controle gerencial do Rafael batendo só parcialmente, uma nota de serviço "Fernando Ferrari"
aparecendo errado em PDV mesmo após corrigida a categoria na Tiny), apareceram 7-11 lançamentos
"Olist Conta Digital" (transferência bancária importada automaticamente, nunca uma venda) somando
R$94.000/R$40.000 (out/nov) classificados como "não classificado" em contas a receber da TF.
Decisão final do Rafael: **"é exatamente o problema que você já resolveu pra Rampa... temos que ter
a mesma regra para as duas. qualquer ajuste que tenhamos feito na Rampa, vale pra TF também. a
lógica é igual"** — ou seja, não só generalizar 1.01 pra TF, mas eliminar QUALQUER classificação de
receita por título de contas a receber, nas duas empresas (bate com a decisão original de
2026-11-23: "receitas virão das notas", nunca de título).

- **`relatorio_cache`/`relatorio_cache_status` (Rampa-only até aqui) ganharam coluna `empresa`**
  (migration 2026-11-24, default `'rampa'` — compatibilidade com dado antigo): `relatorio_cache`
  trocou a unique constraint de `(tipo, numero_nota)` pra `(tipo, numero_nota, empresa)`;
  `relatorio_cache_status` trocou o `CHECK(id=1)` por unique em `empresa` (ganhou uma 2ª linha,
  `id=2, empresa='tf'`). Toda função de `api/_lib/relatorio-coleta.js` que falava com a Olist V2
  agora recebe `tokenV2` por parâmetro (era um `const TOKEN_V2 = process.env.OLIST_TOKEN` fixo —
  só Rampa) e toda função que fala com as duas tabelas acima recebe `empresa`. `api/relatorios.js`
  resolve os dois (`empresa` da query/corpo, `tokenV2` via `getConfigEmpresa(empresa)`) e propaga
  pra cada `acao` — inclusive o cron (`?acao=sync-diario&empresa=`, novo em `vercel.json`,
  `10 6 * * *`, logo depois do de Rampa). `buscarMapeamentoResponsavel`/`buscarAlteracoes`
  continuam sem `empresa` de propósito — config da aba Relatórios, que segue Rampa-only na tela.
- **Receita por NF (`sincronizarReceitaPorNotasFiscais`) generalizada**: o guard `if (empresa !==
  "rampa") return` saiu. Os `categoria_id` de cada leaf (1.01.01/1.01.03/1.01.04) eram constantes
  fixas da Rampa (`CATEGORIA_*_RAMPA`) — **não davam pra reaproveitar na TF**, confirmado ao vivo
  que o `categoria_id` é diferente por empresa na Tiny (Danfe: Rampa 361455283/TF 358506367;
  Serviços: Rampa 361455286/TF 358506432; Devoluções: Rampa 361455287/TF 360821669, mesmo
  `codigo_leaf` texto nas duas). Troca pra `categoriaIdPorLeaf(categorias, leaf)`, que resolve o id
  certo a cada chamada a partir do `financeiro_categorias` da própria empresa — a função ganhou um
  3º parâmetro (`categorias`, já em escopo no `executarSyncDiario`, de `lerCategoriasMapeadas`).
- **Grupo 1.01 (e, com a eliminação abaixo, qualquer grupo de receita) nunca mais passa por
  categoria de título, em nenhuma empresa.** O loop de contas a receber (`filaReceita`) não bate
  mais na Tiny: pra cada título revisitado, só chama `excluirMensal(empresa, "receber", id)`,
  incondicional. Isso tornou **dead code** todo o mecanismo de detecção de "apoio em vendas" por
  RPS (`buscarMapaRpsParaId`, `buscarDescricaoNotaServicoPorId`, `ehServicoApoioEmVendas`,
  `PADRAO_HISTORICO_REF_NF`, `buscarDataEmissaoNotaPorNumero`) — a exclusão de "apoio em vendas" já
  acontecia na origem (`DESCRICOES_SERVICO_EXCLUIDAS` em `relatorio-coleta.js`, usada por
  `coletarServicosSync`), então o título nunca precisava dessa segunda checagem — e também
  `GRUPOS_RECEITA_SEM_FONTE_AUTOMATICA` (1.02/1.03 zerados por decisão de 2026-11-24, agora
  irrelevante porque NENHUM grupo de receita vem mais de título). Todo esse código foi removido.
  Grupos 1.02/1.03 continuam sem fonte automática — zerados, igual antes, só que agora pelo mesmo
  motivo universal (receita só vem de NF) em vez de uma exceção própria.
- **Backfill TF**: como `relatorio_cache` da TF nunca tinha sido populado (a tela de Relatórios
  sempre foi Rampa-only), rodado um script pontual (fora do repo) replicando a mesma coleta do sync
  diário (produto/serviço/devolução/representação/aguia) numa janela maior (01/10 a 24/11/2026, a
  mesma janela de 2 meses que o financeiro reprocessa) — só assim `sincronizarReceitaPorNotasFiscais`
  teria alguma NF de TF pra ler na primeira execução depois da generalização.
- **Mesma lição de "upsert não apaga" de novo**: título já classificado em qualquer grupo de
  receita por uma execução anterior (qualquer empresa) fica preso lá até ser revisitado — a limpeza
  é automática (roda a cada sync, pros títulos dentro da janela de 2 meses), mas **não** retroage
  pra fora da janela: um mês já fora do reprocessamento (ex: setembro/2026 Rampa, 17 títulos,
  R$44.364,49, documentado acima) fica congelado com a classificação antiga, de propósito — nunca
  apagar isso sem repor pela via NF primeiro.

### Árvore de nível 3 agora semeia toda subcategoria conhecida com R$0 (decisão do Rafael, 2026-11-24)
Antes, uma subcategoria (leaf) só aparecia na árvore se tivesse pelo menos um lançamento no mês —
achado porque "1.01.02 Produtos vendidos (PDV)" (categoria real da Tiny, nunca teve título/NF
classificado nela até hoje) simplesmente não aparecia na lista, quebrando a sequência numérica
visível (1.01.01 → 1.01.03 → 1.01.04, sem o 02). Corrigido em `buscarCategoriasPorEmpresa` (monta
também `leavesPorGrupo`, todo `codigo_leaf`/`descricao_raw` de `financeiro_categorias` agrupado por
`codigo_grupo`) e `montarDRE` (semeia `porGrupoLeaf` com todas elas, R$0,00, antes de somar os
lançamentos de verdade) — vale pra qualquer grupo do DRE, não só 1.01. Continua ordenado por código
numérico (ver fix anterior); agora a lista em si também fica completa.

### CMV ainda não está 100% coberto — gap real em "Artefatos de Concreto" (achado, 2026-11-24)
Rafael pediu confirmação de que já tinha cadastrado custo em todos os produtos. Conferido ao vivo
(`estoque_catalogo`, Rampa, produtos ativos): 104 de 252 têm `custo_atual > 0` — cobre bem a linha
de madeira (sarrafo, prancha, tábua, OSB — custo não-zero confirmado) — mas **125 produtos da
categoria "20 Artefatos de Concreto"** (tubo de concreto, piso intertravado) ainda estão com custo
zero. Confirmado direto na Tiny (`produto.obter.php`, ao vivo): `preco_custo` e `preco_custo_medio`
realmente zerados pra um desses produtos. **Não é gap, é esperado**: segundo o Rafael, todo o
catálogo de Artefatos de Concreto é vendido por representação — a Rampa não é dona do custo dessa
mercadoria (ganha por comissão, não por margem de revenda), então não faz sentido cadastrar custo
pra esses produtos, e o CMV zerado pra eles está correto. Com isso, o custo cadastrado cobre
exatamente a parte do catálogo que precisa dele (venda própria de madeira).

### Horário dos crons reorganizado (2026-11-24)
Pedido do Rafael pra evitar concorrência de rate-limit entre Estoque e Financeiro. Na prática, Rampa
e TF usam tokens/contas Olist **separadas** (ver "Multi-empresa"), então estoque-rampa nunca disputa
limite com financeiro-tf (e vice-versa) — e os dois jobs da mesma empresa já tinham ~1h de intervalo
entre si (bem mais que o `maxDuration` de 300s de cada um). O 429 sustentado visto nessa sessão de
debug veio de testes manuais repetidos (local, batendo na mesma conta Rampa várias vezes seguidas em
poucos minutos), não de dois crons de produção se cruzando — confirmado comparando `ultima_tentativa_em`
dos dois status na hora do problema. Mesmo assim, reorganizado por segurança e pra rodar Estoque
**antes** de Financeiro (custo do produto usado no CMV fica mais fresco no mesmo dia): Relatórios
06:00 → Estoque Rampa 06:30 → Estoque TF 06:50 → Financeiro Rampa 07:40 → Financeiro TF 08:00 (todos
UTC, `vercel.json`).

### `.env` local da TF tinha um token placeholder, nunca um token real (achado e corrigido, 2026-11-24)
`OLIST_TOKEN_TF` no `.env` local era literalmente a string `"nao-usado-localmente-so-oauth-v3"` — nunca
um token de verdade. Só não dava problema até aqui porque localmente só o fluxo OAuth V3 (escrita) era
exercitado pra TF; qualquer chamada V2 (leitura, usada pelos scripts de diagnóstico/backfill deste dia)
falhava com "token inválido". A suspeita inicial (token desatualizado/divergente entre local e produção,
pelo mesmo padrão do incidente de `SUPABASE_KEY` — ver seção de RLS abaixo) foi descartada confirmando
via `financeiro_sync_status` que a produção já tinha token V2 funcionando. **Corrigido**: Rafael forneceu
o token V2 real da conta Olist da TF, gravado em `.env` local.

### Receita por título eliminada + generalização pra TF: rodado de ponta a ponta (2026-11-24)
Depois do código (ver seção acima, "Receita por título eliminada por completo + generalização pra
TF"), faltava rodar de fato e validar com dado real:
- **Backfill do `relatorio_cache` da TF** (script isolado, fora do repo, mesma lógica de
  `api/relatorios.js`, janela 01/10–24/11/2026): 270 notas de produto, 31 de serviço, 0
  devolução/representação/águia. Validado contra o controle gerencial do próprio Rafael: outubro da
  TF bateu **exatamente** — produtos R$65.062,34, serviços R$20.432,00.
- **Sync do financeiro rodado até concluir pras duas empresas** (via `vercel dev` local, batendo no
  mesmo Supabase de produção — rota de produção direta ficou de fora por ser ação disparada
  manualmente contra ambiente real; local não tem essa trava e escreve na mesma base): TF
  1145/1145, Rampa 1474/1474. Confirmado ao vivo: outubro e novembro da TF com
  `naoClassificado: {total: 0, qtd: 0}`.
- **4 linhas órfãs em `financeiro_mensal`** (TF, `titulo_tipo='receber'`, `codigo_grupo=null`,
  descricao "TF COMERCIO E SERVICOS LTDA"/"Olist Conta Digital", R$40.000,00 no total,
  `titulo_id` 400757115/402558592/403985300/404257732): sobraram de uma execução anterior (antes do
  código novo existir) e a nova lógica não as revisitou nessa rodada — mesmo padrão de "upsert não
  apaga" já documentado várias vezes neste arquivo. **Apagadas manualmente via SQL** (mesmo precedente
  já estabelecido no projeto pra esse tipo de sobra).

### Bug: título classificado por histórico (sem categoria na Tiny) também não tem `dataCompetencia` → desaparecia sem erro nenhum (corrigido, 2026-11-24)
Pedido do Rafael: **"os impostos da TF estão zerados? não tem categoria, como na Rampa, mas teriam
que estar pelo menos classificados pelo histórico, como fizemos na Rampa"** — 4 títulos "DAS - SIMPLES
NACIONAL" da TF (ver screenshot dele da tela de Contas a Pagar da própria Tiny: vencimentos 20/08,
21/09, 20/10, 23/11/2026, todos sem Categoria). `classificarPorHistorico` já é genérico (não é
Rampa-only) e já tem o padrão `/SIMPLES\s*NACIONAL/i` → grupo `5.01` — mas os 4 títulos não apareciam
em `financeiro_mensal` de jeito nenhum, nem como "não classificado" (`codigo_grupo=null`), mesmo com o
sync da TF concluído sem erro.

Causa raiz, achada consultando a Tiny direto (`GET /public-api/v3/contas-pagar/{id}` dos 4 títulos):
grupo `5.01` (Imposto sobre venda) é `regime='competencia'` + `fonte_tiny='contas_pagar'`, e o código
só grava a linha quando `d.dataCompetencia === <mês do período sendo reprocessado>` — pensado pra usar
a competência real do título, não o vencimento usado só pra buscar. Isso funciona pra Rampa (confirmado
ao vivo: os títulos de PIS/COFINS/ICMS/ISSQN da Rampa TÊM `dataCompetencia` preenchida, ex: `"2026-10"`)
— mas os 4 títulos da TF têm `dataCompetencia: ""` (vazio) na própria Tiny. Como a condição exige
igualdade exata com uma string vazia, nunca batia com nenhum período testado — o título simplesmente
nunca entrava em `lote`, nem pra ser gravado como classificado nem como "não classificado". **Não é o
mesmo bug já visto antes** (resposta de erro HTTP tratada como vazio) — aqui a chamada funcionava
normal (HTTP 200), só que o campo em si vem vazio na Tiny pra esses títulos específicos (TF não
preenche "Data de Competência" ao lançar o DAS; Rampa preenche).

**Corrigido**: quando `d.dataCompetencia` vem vazio, usa `dataVencimento` (campo real, já usado pra
decidir em qual janela/período esse título foi buscado) como aproximação de competência, só nesse caso
— quando a Tiny já preenche `dataCompetencia` (caso normal da Rampa), nada muda, porque o fallback só
entra em jogo se o campo real estiver vazio. Testado ao vivo rodando o sync da TF de novo depois do
fix: os 2 títulos de DAS dentro da janela de 2 meses reprocessada (vencimento 20/10 e 23/11) entraram
certinho em `5.01`, origem `tiny_historico`, com o valor certo (R$6.279,01 e R$6.494,62). Os de
agosto/setembro ficam de fora por estarem fora da janela — esperado, mesmo escopo de sempre.
**Lição**: um campo que "sempre vem preenchido" numa empresa pode estar vazio pra outra — a mesma
Tiny, contas diferentes, hábitos de lançamento diferentes. Qualquer condição que dependa de um campo
específico da Tiny merece um fallback pra quando ele vier vazio, em vez de assumir que vai estar lá
só porque sempre esteve numa conta.

### Bug: editar alocação intercompany existente dava erro de duplicidade (corrigido, 2026-11-24)
`POST ?acao=intercompany-alocacao` já fazia upsert com `Prefer: resolution=merge-duplicates`, mas
esquecia o `?on_conflict=empresa_origem,titulo_tipo,titulo_id` na URL — sem isso, o PostgREST não
sabe contra qual constraint fazer o merge e tenta sempre um INSERT puro, que falha com
`23505 duplicate key` sempre que o usuário tentava editar (valor ou categoria) uma alocação que já
existia. Único jeito de "editar" até aqui era apagar e recriar — e mesmo assim, como vários títulos
de "Limpeza Rampa e Fabrique" (ver abaixo) são praticamente indistinguíveis na lista, apagar/recriar
podia acertar um título diferente do pretendido. **Corrigido**: adicionado o `on_conflict` na URL,
igual todo outro upsert do arquivo já fazia (`financeiro_mensal`, `financeiro_categorias`, etc. —
ver `api/financeiro.js`). Testado ao vivo: reenviar o mesmo título duas vezes agora atualiza a
mesma linha (`id` e `criado_em` preservados), não cria uma segunda.

### Bug: select de categoria de destino sem opção em branco → caía sem querer em "Venda Interna" (achado e corrigido, 2026-11-24)
Achado investigando a reclamação do Rafael ("lancei de novo, mas na outra empresa segue o
excluído"): não era alocação "fantasma" sobrevivendo — eram 5 títulos reais e genuinamente
diferentes (5 parcelas semanais da faxina da Daiana em outubro, mesma descrição/histórico/valor
R$690,00 cada, impossíveis de diferenciar na lista de títulos). Das 5, 3 foram alocadas certo pra
`2.05` (despesa) e 2 foram parar em `1.01 Venda Interna` — uma categoria de **receita**, o que não
faz sentido pra uma despesa. Causa: o `<select>` de categoria no modal de intercompany nunca tinha
uma opção em branco — ele monta a lista e o navegador deixa a PRIMEIRA opção pré-selecionada por
padrão, que por coincidência é sempre "1.01 Venda Interna" (primeiro grupo em ordem numérica do
plano de contas). Se o usuário não clicasse explicitamente pra trocar, salvava com "1.01" sem
avisar nada — bateu exatamente com as 2 parcelas erradas. **Corrigido**: o select agora sempre
abre com `<option value="" disabled selected>Selecione uma categoria...</option>` como primeira
opção, e `salvarAlocacao()` recusa salvar sem uma escolha real. As 2 parcelas já erradas foram
corrigidas na mesma leva que resolveu o pedido abaixo (categoria de nível 3), usando o próprio
endpoint da aplicação (não SQL direto — alteração de dado de produção passa pela validação normal
do app). **Risco relacionado, não corrigido**: o select de grupo do modal de **lançamento manual**
(`mf-grupo`, aba Financeiro → "+ Lançamento Manual") tem o mesmo padrão (sem opção em branco,
primeira opção = "1.01 Venda Interna") — mesmo risco em tese, não mexido porque não foi o que o
Rafael pediu nem reportou; vale olhar se aparecer o mesmo sintoma lá.

### Categoria de destino do intercompany agora é do nível 3, não do nível 2 (pedido do Rafael, 2026-11-24)
Até aqui, a alocação intercompany manual guardava só `codigo_grupo_destino` (nível 2, ex: "2.05")
— o valor entrava na árvore do DRE como uma sub-linha sintética própria ("Intercompany de RAMPA —
<descrição do título de origem>"), separada das subcategorias reais da empresa de destino, em vez
de cair numa conta de verdade. Pedido do Rafael: que a categoria escolhida seja do terceiro nível,
igual as subcategorias reais que já aparecem na árvore.

- **Tabela `financeiro_intercompany_alocacoes` ganhou a coluna `leaf_destino`** (text, nullable —
  migration aplicada em produção): guarda o texto exato da subcategoria escolhida (`descricao_raw`,
  ex: `"2.05.02 Limpeza e conservação"`), o mesmo texto usado como chave em `porGrupoLeaf` na árvore
  do DRE — escolher uma subcategoria real faz o valor da alocação somar na MESMA linha que um
  lançamento normal naquela conta usaria, em vez de ficar numa linha sintética à parte.
- **`codigo_grupo_destino` (nível 2) continua existindo** — ainda usado pros totais por grupo e
  pelo filtro de grupo no drill-down (`acao=titulos`) — mas agora é **derivado no backend** a
  partir do `leaf_destino` escolhido (busca em `financeiro_categorias` da empresa de destino qual
  `codigo_grupo` aquele `descricao_raw` pertence), nunca mais confiado direto do corpo da
  requisição — evita mandar um leaf de um grupo com um `codigo_grupo_destino` de outro por engano.
  `POST ?acao=intercompany-alocacao` agora exige `leaf_destino` (não mais `codigo_grupo_destino`
  no corpo) e devolve erro 400 se o texto não bater com nenhuma categoria conhecida da empresa de
  destino.
- **`montarDRE`**: a entrada sintética da alocação agora usa `a.leaf_destino` como leaf (fallback
  pro texto antigo só pras poucas alocações legadas que nunca tiveram leaf — ids 1-7, 20, 24,
  migradas antes dessa mudança, ainda mostram o texto antigo até serem reeditadas).
- **Tela**: o select de categoria no modal (`aloc-cat-destino`) passou a listar as subcategorias
  reais da empresa de destino, agrupadas por grupo (`<optgroup>`) — mesma fonte que já alimenta a
  árvore de nível 3 do DRE (`acao=plano-contas&empresa=X` → `categorias`), cacheada por empresa
  (`categoriasPorEmpresaFin`), já que a categoria é sempre da empresa de destino, não da que está
  selecionada no cabeçalho. Sem opção pré-selecionada (ver bug acima).
- **As 5 parcelas da Daiana corrigidas nessa mesma leva**: todas as 5 reclassificadas pra
  `2.05.02 Limpeza e conservação` (as 2 que estavam em `1.01` corrigidas, as 3 que já estavam em
  `2.05` ganharam o leaf também, pra ficarem consistentes) — testado ao vivo: a árvore da TF em
  outubro passou a mostrar R$1.725,00 (5×345) numa linha só em `2.05.02`, e `1.01` zerou no
  Intercompany.
- **Testado ao vivo** (sessão local, usuário demo via `sessionStorage` simulado — nunca criada
  conta nova): abrir alocação existente preenche o select com a subcategoria certa; abrir uma nova
  (título ainda não alocado) abre sem nada selecionado; salvar grava `codigo_grupo_destino` e
  `leaf_destino` corretos; editar a mesma alocação duas vezes não duplica (upsert funcionando).

### CMV paralelo (Estoque Inicial + Compras − Estoque Final) — v1 implementada (2026-11-25)
Pedido do Rafael: um controle de CMV **paralelo** ao que já existe no DRE (hoje: nota de venda ×
custo do produto — ver "CMV real" acima), calculado pela fórmula clássica `Estoque Inicial +
Compras − Estoque Final`, separado por empresa, pra comparar os dois e apontar divergência. Partes
do pedido original (descrição completa abaixo) e, em seguida, o escopo real da v1 implementada.
- **Compras do mês**: todo pedido (OC) com "data de entrada" (chegada da mercadoria) dentro do mês
  considerado, mais as notas de frete/CTe de entrada "registradas" (que sempre devem ter o número
  da OC nas observações). Na visualização, OC de mercadoria + CTe de frete da mesma compra podem
  aparecer agrupadas. Se uma CTe não tiver o número do pedido na OBS (e não dá pra editar OBS na
  Tiny depois que a CTe foi paga), precisa de um campo próprio no nosso app pra apontar manualmente
  a qual OC ela pertence.
- **Custo de entrada por produto**: nessas compras, registrar custo = custo da OC + frete/descontos/
  acréscimos constantes na OC (rateados entre os itens) + frete da CTe (rateado) — e comparar contra
  o custo atual cadastrado (`estoque_catalogo.custo_atual`). Serve pra auditoria e, possivelmente,
  pra atualizar o custo cadastrado. **Atualizado (2026-11-25, corrige o bloqueio que constava
  aqui)**: cadastro de custo É editável via API, pelo endpoint dedicado `PUT /produtos/{id}/custos`
  (ver correção na seção "CMV real" acima) — só não foi testado em escrita ainda. Uma ferramenta de
  "atualizar custo pelo app" passa a ser viável em tese; decisão de construir ou não isso fica pro
  Rafael depois que o resto do desenho estiver pronto (prioridade mais baixa que o CMV paralelo
  em si, que funciona mesmo só mostrando divergência).
- **Movimentação de estoque (data/qtde/entrada-saída) via API**: `GET /produtos/{id}/estoque/.../
  logs-movimentacao` (existe na doc da v3) devolve **403 com corpo vazio**, confirmado de novo em
  2026-11-25 com parâmetros/produtos diferentes (mesmo sem nenhum filtro) — mesmo padrão já visto
  no endpoint `/caixa` (ver "Payload V3"/Erros conhecidos): o token tem os roles normais de estoque
  (`estoque-leitura`/`estoque-escrita`, confirmado decodificando o JWT), então a suspeita é a mesma
  de sempre — permissão de **app**, liberada no painel da Tiny, não um role que falta no token.
  **Só o Rafael pode investigar/liberar isso diretamente no painel de apps da Tiny** — até lá, a
  única fonte de "o que entrou/saiu" fica sendo os documentos reais (nota, OC, devolução), nunca um
  log de movimento cru; um ajuste manual (quebra, avaria) feito direto na tela de controle de
  estoques da Tiny não aparece em nenhum documento, então só vira visível pra nós como a
  **divergência residual** do relatório paralelo (estoque inicial + compras − vendas ≠ estoque
  final real), nunca como um lançamento identificável por data/motivo.
- **Estoque inicial/final**: posição de estoque (produto × quantidade) no último dia do mês,
  valorizada pelo custo daquele mês (mesma regra de congelamento por mês já usada no CMV do DRE —
  ver `financeiro_custo_mensal`/"CMV real" acima). **Resolvido (2026-11-25)**: a API não tem
  endpoint de saldo histórico, mas a própria tela da Tiny tem — Rafael exportou da Tiny (telas de
  relatório, não API) 3 "Saldos em Estoque" (fim de agosto, setembro e outubro/2026 da Rampa) e 2
  "Entradas e Saídas de Estoque" (setembro e outubro/2026), todos `.xls` reais (BIFF/OLE2, não o
  truque de HTML que o próprio app usa pra exportar — ver Estoque tab). Conferido linha a linha:
  bate exatamente (saldo final de um mês = saldo inicial do mês seguinte = coluna "Saldo antes
  de"/"Saldo em" do relatório de movimentação do mês certo), confirmando que a Tiny consegue
  reconstruir saldo histórico internamente (só não expõe isso pra nós via API, por causa do 403
  acima). **Então o plano passa a ser**: Rafael (ou quem tiver acesso) exporta manualmente esse
  relatório da Tiny no fechamento de cada mês, e o app importa esse arquivo (mesmo padrão de
  upload client-side que a aba Importar já usa) pra popular o "estoque final do mês" — sem rotina
  de "fotografia" automática nossa, pelo menos enquanto o 403 não for resolvido. **Pendência real**:
  o relatório de movimentação da Tiny só tem Entradas/Saídas agregadas por produto, sem quebra por
  depósito. **Confirmado pelo Rafael (2026-11-25)**: o relatório da Tiny já ignora os depósitos
  marcados `desconsiderar` — mesma régua que o `saldo`/`disponivel` da API já usa (ver seção
  "Multi-empresa"/deposit no histórico desta investigação). Nenhuma mudança necessária por conta
  disso.
- **Validado com dado real (2026-11-25)**: Rafael exportou e eu confirmei, linha a linha, pra
  Rampa E TF (ago/set/out/2026, ~130 produtos na Rampa e ~800 na TF): saldo final de um relatório
  bate 100% com o "saldo antes de" do relatório de movimentação do mês seguinte, e com o "saldo em"
  do mês atual — zero divergência de encadeamento nos dois casos. A conta interna
  (antes + entradas − saídas = depois) também bateu perfeitamente, **com uma única exceção real**:
  TF, setembro/2026, `OLPEMO1` (Óleo para madeira Olio Per Mobili 1L) — antes=8, entradas=30,
  saídas=23, depois=14 (deveria ser 15, falta 1 unidade). Não investigado a fundo (não é o foco
  agora), mas serve de exemplo real do tipo de coisa que o relatório de reconciliação paralelo vai
  capturar.

#### Implementação v1 (2026-11-25) — escopo real, menor que o pedido original acima
2 tabelas novas no Supabase (`estoque_saldo_mensal`, `estoque_movimentos_mensal` — RLS ligado, sem
policy, igual toda tabela do projeto) e 3 `?acao=` novas em `api/financeiro.js` (sem arquivo novo —
limite de 12 funções do Hobby):
- **`estoque-saldo-importar`** (POST): recebe `{empresa, ano, mes, linhas:[{sku,quantidade}]}` já
  parseado no navegador a partir do `.xls` "Saldos em Estoque" exportado da Tiny — resolve
  `sku -> produto_id` via `estoque_catalogo` e faz upsert em `estoque_saldo_mensal`
  (`empresa,ano,mes,produto_id`). SKU sem match (produto não existe no catálogo) entra em
  `naoEncontrados` na resposta, não trava o resto.
- **`estoque-movimentos-sync`** (POST, manual — sem cron, sem checkpoint, igual o botão "Atualizar
  Catálogo Agora" da aba Estoque): recebe `{empresa, ano, mes}` e faz DOIS passes:
  - **Compras**: pagina `GET /ordem-compra?situacao=1` (Atendido) e filtra pela `data` caindo no
    mês pedido (decisão do Rafael, 2026-11-25) — custo de cada item = preço do item + rateio do
    **frete da própria OC + frete de CTe vinculada − desconto da OC** (proporcional ao valor do
    item). `divergente_data=true` quando o mês de `dataPrevista` diverge do mês de `data`. Ver
    "v2 do CMV Paralelo" abaixo pro desconto/CTe (rateados desde 2026-11-26 — na v1 original,
    ficavam de fora).
  - **Vendas**: passe PRÓPRIO e independente do sync-diario do DRE (mesma fonte V2 de notas de
    venda, mas não reaproveita a fila `filaCmv` — decisão deliberada pra não arriscar o sync
    financeiro que já está em produção) — soma quantidade por produto a partir dos itens de cada
    nota de venda do mês.
  - **Devoluções (compra e venda) ficam de fora desta v1** — sem exemplo vivo até hoje (confirmado
    raro), e exigiriam escanear notas V3 por CFOP (fonte totalmente separada da V2 usada pro resto)
    só pra um caso que nunca ocorreu ainda. Entram como divergência residual não explicada se/quando
    acontecerem — tratamento melhor fica pra quando houver um caso real pra testar contra.
  - Roda dentro do orçamento de tempo da função (`maxDuration=300` já configurado); se não couber
    (catálogo grande, muitas notas), devolve `concluido:false` e o usuário clica de novo — sem
    perda de progresso porque o upsert é idempotente, só reprocessa mais devagar que o ideal.
- **`estoque-cmv-paralelo`** (GET `?empresa=&ano=&mes=`): monta o relatório — pra cada produto com
  saldo ou movimento no período, `inicial` (saldo do mês anterior) `+ compras − vendas = final
  calculado`, comparado contra `final real` (saldo importado do próprio mês); ordenado por
  `|diferença|` desc. Avisa explicitamente quando falta importar o saldo inicial e/ou final do
  período (em vez de mostrar um número incompleto como se fosse definitivo).
- **Tela**: novo item "📦 CMV Paralelo" no mesmo menu suspenso "💰 Financeiro" (admin-only, herda a
  mesma trava de perfil que já escondia o menu inteiro) — filtro empresa/ano/mês, botão de
  importar o `.xls` (usa SheetJS, carregado via CDN só pra isso — o parser da aba Importar é
  texto/CSV puro, não lê o binário real do `.xls` da Tiny) e botão de sincronizar compras+vendas,
  mais a tabela de reconciliação.
- **Testado ao vivo via `vercel dev`** com os 5 relatórios reais que o Rafael exportou: importado
  saldo de ago/set/out/2026 pra Rampa e TF (6 importações, 126 produtos Rampa / 797 TF cada),
  sincronizado compras+vendas de setembro e outubro pras duas empresas. Nenhum valor de custo foi
  escrito na Tiny (só leitura, confirma o que já estava documentado em "CMV real").
- **Deferido pra uma v2 — status 2026-11-26**: devolução de compra/venda já foi implementada
  (commit `13be983`, sem nunca ter atualizado esta nota — colunas "Dev. Compra"/"Dev. Venda" na
  tela, líquido entra no final calculado). Rateio do desconto da OC e vínculo manual CTe↔OC
  também implementados nesta data — ver "v2 do CMV Paralelo" abaixo. Só a ferramenta de
  "atualizar custo cadastrado pelo app" continua não construída (viável via
  `PUT /produtos/{id}/custos`, ver correção acima, mas sem prioridade — não bloqueia nada do CMV
  Paralelo, que já funciona mostrando a divergência produto a produto).

#### Bug: upsert de movimentos nunca checava o status HTTP → lote com produto duplicado sumia inteiro, sem erro nenhum (corrigido, 2026-11-25)
Achado na própria verificação pós-implementação (antes de reportar a v1 como validada): rodando
os 4 combos de teste (Rampa/TF × set/out), **Rampa/outubro saiu com ZERO linhas** em
`estoque_movimentos_mensal` (nem compra nem venda) e **TF/setembro saiu sem nenhuma venda** —
mesmo com a resposta do endpoint dizendo `{"ok":true,"concluido":true,"compras":52,"vendas":230}`
pra Rampa/outubro. `upsertMovimentos` fazia o `POST` pro Supabase e **nunca checava `r.status`** —
se o Postgres rejeitasse o lote inteiro, a função engolia o erro e devolvia sucesso baseado só no
tamanho do array em memória, nunca no que de fato foi gravado.

Causa raiz, achada ligando a checagem de status (`r.status >= 300` → lança erro) e rodando de
novo: erro Postgres `21000` — **"ON CONFLICT DO UPDATE command cannot affect row a second time"**
— porque `buscarOrdensCompraAtendidasDoMes`/`buscarVendasDoMes` empilhavam uma linha por item de
pedido/nota sem agregar, e quando o MESMO produto aparece em mais de uma linha de item dentro da
MESMA OC/nota (lote diferente, preço diferente), o upsert tenta inserir duas linhas com a mesma
chave (`empresa,tipo,origem_id,produto_id`) no mesmo comando — o Postgres rejeita o **lote
inteiro**, não só a linha duplicada. Confirmado ao vivo que OCs reais de Rampa/outubro (ex: OC
395280168, produto GEU2510540/SEU257540) batiam nesse padrão.

**Corrigido**: (1) `upsertMovimentos` agora lança erro se `r.status >= 300`, nunca mais silencioso;
(2) as duas funções de coleta agora agregam por produto (soma quantidade, soma custo) **antes**
de empilhar em `linhas`, uma linha por produto por OC/nota, nunca mais uma por item bruto. Testado
ao vivo re-rodando os 4 combos depois do fix — Rampa/outubro e TF/setembro passaram a gravar
normalmente, e a reconciliação de Rampa/outubro (que antes do fix mostrava 54 produtos com
divergência >5 unidades, muito acima dos outros 3 combos) caiu pra 13 — mesma faixa dos outros
3 (Rampa/set 13, TF/set 6, TF/out 12) — confirmando que o problema era esse bug, não uma
característica real dos dados de outubro.

**Lição**: é a mesma categoria de erro já documentada várias vezes neste arquivo ("200 com erro
no corpo", "`data.itens||[]` virando lista vazia") — uma chamada que nunca falha visivelmente
porque ninguém checou a resposta. Aqui o padrão específico é novo: um **upsert em lote cujo
`Prefer: resolution=merge-duplicates` falha inteiro** quando há chave duplicada dentro do próprio
lote (não entre lotes) — qualquer upsert em lote contra o Supabase/PostgREST que agrupa dados de
uma origem com granularidade mais fina que a chave de conflito (aqui: item de pedido → produto)
precisa agregar por chave antes de montar o payload, e toda chamada HTTP de escrita precisa
checar o status, nunca assumir sucesso pelo que foi *tentado* enviar.

#### Convenção interna sobre datas de estoque/contas a pagar em compras (e-mail do Rafael pra equipe, registrado 2026-11-25)
Contexto de negócio por trás da divergência "data da OC" vs. "data prevista" que o CMV paralelo
precisa apontar quando não baterem — Rafael pediu que isso fique registrado tanto pra levar em
conta no cálculo quanto pra eventuais auditorias futuras:
> Para nossos controles internos, por padrão sempre consideramos nas OC de mercadorias que:
> • Estoque entra na data de chegada da mercadoria
> • Contas a pagar tem data de emissão na data de chegada da mercadoria.
>
> Porém o Olist tem o lançamento de estoque e das contas a pagar manual, e o sistema considera para
> os dois casos a data em que foi feito esse lançamento, e não a data da OC ou da previsão. Portanto,
> se fizermos hoje uma entrada de material que chegou em outra data, ao lançarmos estoque e contas a
> data fica errada.
>
> Essas datas podem ser ajustadas manualmente após o lançamento:
> • Sempre procurar fazer a entrada de OC e lançamento de estoque e contas na data de chegada
> • Caso não seja possível (ou os lançamentos precisem ser estornados e refeitos): entrar no item
>   pelo controle de estoque, clicar no lançamento de entrada e alterar a data; entrar nas contas a
>   pagar, filtrar pelas contas a pagar da OC em questão, entrar em cada parcela e alterar manualmente.
>
> Se o pedido tem muitos itens/parcelas, corrigir um por um é trabalhoso (não achamos forma de
> corrigir o conjunto de uma vez). Em termos de impacto, só é problema quando a data errada vira o
> mês — então, se for muito trabalhoso trocar, pode deixar a data errada, com atenção especial só
> pros pedidos recebidos no fim do mês (garantir que esses não fiquem com data errada).

- **Implicação pro CMV paralelo**: como esse erro de data só importa quando cruza virada de mês, e
  é uma convenção interna (não um campo que a Tiny valida), o cálculo de "compras do mês" vai
  precisar comparar `data` (data da OC) contra `dataPrevista` e apontar divergência pro Rafael
  corrigir manualmente na Tiny quando fizer diferença de mês — nunca tentar adivinhar/corrigir
  sozinho qual é a data "certa".

#### Caso real rastreado de ponta a ponta: 10 un. de diferença em NAV251610 (TF, setembro/2026) — os dois padrões de divergência confirmados com números exatos (2026-12-03)
Rafael colou o relatório de "Entradas e Saídas de Estoque" da própria Tiny pra um produto (NAV251610,
TF — Compensado Naval Virola 2,50m x 1,60m, 10mm) e pediu pra entender uma diferença de 10 unidades
entre entradas/saídas e o saldo final de setembro. Reconstruindo a planilha colada cronologicamente
(encadeando saldo mês a mês), ela bate **exatamente** com `estoque_saldo_mensal` em todos os 4 meses
testados (ago=17, set=8, out=17, nov=17) — confirma que o relatório manual da Tiny é confiável como
fonte de verdade pra conferência. Comparado contra `estoque_movimentos_mensal`/`montarCmvParalelo`:
nosso calculado pra setembro dava `17 (inicial) + 18 (compras) − 17 (vendas) = 18`, contra o real 8 —
10 unidades de diferença, causada por 2 fatores distintos, cada um confirmado com números exatos:

1. **9 un. — compra classificada no mês errado por divergência entre `data` da OC e a entrada física
   manual no estoque.** O pedido de compra nº 52 (TF) tem `data=2026-09-30` (confirmado em
   `olist_ordens_compra`) — por isso nosso sistema conta essas 9 unidades em setembro — mas a entrada
   física de estoque (lançamento manual, planilha colada pelo Rafael) só aconteceu em **01/10**, batendo
   exatamente com o `data_prevista=2026-10-01` do mesmo pedido. É o mesmo padrão já documentado acima
   ("Convenção interna sobre datas"), agora com um caso real e valores exatos por trás. **Decisão do
   Rafael pra este caso**: a `data` da OC (30/09) é a correta (data de emissão de NF vinda da Rampa,
   que ele não quer mexer) — ele vai corrigir a **data de entrada manual no módulo de estoque** (não a
   OC) pra trazê-la de volta pra setembro, e reimportar o saldo de setembro depois (`estoque-saldo-
   importar`) — nenhuma mudança de código necessária aqui, porque `buscarOrdensCompraAtendidasDoMes`
   já classifica pela `data` da OC (30/09, que permanece correta e inalterada).
2. **1 un. — baixa de "produção de fracionados" nunca é capturada (gap estrutural novo, sem solução
   de código).** Uma saída de 1 unidade em 14/09, motivo "produção de fracionados", reduz o estoque
   físico de verdade mas nunca gera nota fiscal — e `estoque_movimentos_mensal` só conta "vendas" vindas
   de nota (V2). **Explicação do Rafael**: esse SKU (chapa inteira) é cortado fisicamente em peças
   menores, que entram como um SKU diferente (menor) — "no final das contas, um movimento anula o
   outro", só que em produtos DIFERENTES: a chapa-mãe perde 1 unidade sem nenhuma nota/pedido
   correspondente, e o SKU fracionado ganha unidades do mesmo jeito (sem nota nem pedido de compra do
   lado dele também) — os dois lados ficam com uma diferença residual permanente e espelhada (sinal
   contrário), que nenhum ajuste de data resolve, porque não existe documento (nota ou OC) nenhum por
   trás desse movimento em qualquer um dos dois SKUs. **Decisão do Rafael**: aceito como diferença
   residual esperada, sem necessidade de correção — mesma categoria de "o que um caminho capta e o
   outro não" já documentada em "CMV em R$ comparável ao CMV do DRE" acima, só que entre SKUs
   fracionados, não entre DRE/estoque.
- **Lição**: o relatório de movimentação manual da Tiny (`Entradas e Saídas de Estoque`, exportado
  produto a produto) é uma fonte de verdade independente e confiável pra depurar uma diferença
  específica do CMV Paralelo — encadear seu saldo cronologicamente contra `estoque_saldo_mensal` já
  importado confirma ou refuta rapidamente se o problema é na classificação de mês (compra/venda) ou
  num tipo de movimento que o relatório simplesmente não modela (produção/fracionamento, ajuste manual
  de balanço, etc.).

### Classificação de compras passa a usar `data_prevista`, não `data` (emissão) — + ferramenta de ajuste manual de data (OC e CTe) (2026-12-03)

Logo depois do caso NAV251610 acima, o Rafael achou outro caso real do mesmo padrão (OC 44, TF,
SL MATERIAIS PARA MOVEIS LTDA, R$2.907,00): `data` (emissão) = 27/08/2026, `data_prevista`
(previsão de entrega) = 03/09/2026 — como a classificação de mês até aqui usava só `data`,
essa compra caía em agosto, mas o pedido nunca tinha sido nem entregue/recebido antes de
setembro. Pedido dele: **"caso estejam divergente, o mais provável é que a data de previsto
esteja correta. então o ideal é que puxássemos as compras por essa data"** — e, junto,
**"precisamos de uma ferramenta de ajuste da data de compra nas OC e também das ctes. caso
tenha que mudar, conseguimos fazer manualmente no app"**, citando especificamente o caso do OC
52/NAV251610 (onde ele tinha decidido corrigir a data de entrada direto na Tiny, mas agora pode
preferir só ajustar no nosso app).

- **`buscarOrdensCompraAtendidasDoMes` (`api/financeiro.js`) muda a classificação padrão**: em
  vez de `data` (emissão), cada OC passa a ser classificada pelo mês de `dataEfetiva = ajuste
  manual || data_prevista || data` — ajuste manual (ver abaixo) tem prioridade máxima, depois
  `data_prevista`, com fallback pra `data` só quando a OC não tem previsão preenchida. O campo
  `divergente_data` (gravado em `estoque_movimentos_mensal`, ainda só informativo — não aparece
  na tela) mudou de significado: antes comparava `data_prevista` contra o mês alvo; agora compara
  `data` (emissão) contra o mês em que a OC de fato foi classificada — sinaliza "a emissão
  discorda de onde a compra caiu", que é o sinal útil agora que a previsão manda.
- **Tabela nova `estoque_datas_ajustadas`** (`empresa,tipo,origem_id` único, RLS ligado sem
  policy — mesmo padrão de sempre): guarda o ajuste manual, pra OC (`origem_id` = `id` da
  própria OC em `olist_ordens_compra`) ou CTe (`origem_id` = `nota_id` em
  `estoque_fretes_ctes`) — nunca o `numero`, que pode repetir entre empresas/tipos diferentes.
- **Pra OC, o ajuste manual muda de verdade o mês de classificação** (prioridade sobre
  `data_prevista`/`data`) — cobre o caso em que nem a previsão está certa (o próprio caso
  NAV251610/OC52: emissão 30/09 é que reflete a entrada real, não a previsão 01/10). **Pra CTe,
  o ajuste é só registro — nunca sobrescreve `estoque_fretes_ctes.data_emissao`, nunca muda
  nenhum número do CMV Paralelo.** Motivo: o frete de uma CTe já soma inteiro no custo da OC
  vinculada (`buscarFretesCtesPorOrdens`), independente do mês da própria CTe — a data da CTe
  hoje só afeta em qual mês o sync (`sincronizarCtesDoMes`) a descobre pela primeira vez, nunca
  o cálculo final. A primeira versão desta ferramenta chegou a fazer um `PATCH` direto em
  `data_emissao` pro ajuste de CTe — **corrigido antes de publicar**: isso sobrescrevia o valor
  real sem guardar o original, então "remover o ajuste" não tinha como voltar ao que a Tiny
  mandou. Guardar só no registro de ajuste (nunca mutar o dado sincronizado) resolve isso —
  simétrico ao desenho da OC, onde o ajuste também nunca sobrescreve `data`/`data_prevista`.
- **Endpoints novos em `api/financeiro.js`**: `GET ?acao=estoque-data-ajuste&tipo=&numero=`
  (busca OC ou CTe pelo número, devolve o registro + ajuste já salvo, se houver — usa
  `buscarOrdemPorNumero`, com `select` estendido pra trazer `data`/`data_prevista`/
  `contato_nome`/`total_pedido_compra` pra exibição, e o novo `buscarCtePorNumero` pra CTe, por
  `nota_numero`), `POST`/`DELETE ?acao=estoque-data-ajustar` (cria/edita ou remove o ajuste).
- **Tela** (`index.html`, aba Conferência CMV): novo bloco "Ajuste manual de data" — tipo
  (Ordem de compra/CTe) + número, botão Buscar mostra fornecedor/valor/datas reais e um campo
  de data pra salvar o ajuste (ou removê-lo, se já existir um).
- **Upsert por `(empresa,tipo,origem_id,produto_id)` em `estoque_movimentos_mensal` não inclui
  `ano,mes`** — por isso, quando um ajuste (ou a troca do campo padrão) move uma OC de um mês pro
  outro, resincronizar o mês NOVO já move a linha existente no lugar (muda `ano,mes` nela), sem
  deixar duplicata no mês antigo — confirmado ao vivo: sincronizar outubro depois de forçar um
  ajuste de teste na OC 44 moveu a linha de setembro pra outubro, sem sobrar nada em setembro.
- **Testado ao vivo** (TF, via chamada direta ao handler + navegador): OC 44 classificada em
  setembro depois da mudança de campo padrão (antes caía em agosto); ajuste manual de teste
  movendo a mesma OC pra outubro e de volta pra setembro, confirmando que a linha se move sem
  duplicar; ajuste de CTe testado (nota 560534, TF) confirmando que `data_emissao` nunca é
  tocada, só o registro de ajuste; ferramenta testada na tela (Financeiro → Conferência CMV →
  "Ajuste manual de data", tipo Ordem de compra, número 44) mostrando
  "SL MATERIAIS PARA MOVEIS LTDA · R$ 2.907,00 · emissão 27/08/2026 · previsto 03/09/2026".
- **Pendente, decisão do Rafael antes de aplicar em massa**: a troca do campo padrão (`data` →
  `data_prevista`) só tem efeito nos meses/empresas já sincronizados quando esses meses forem
  resincronizados de novo (igual aconteceu com o fix do IPI, 2026-12-03 mais cedo) — qualquer OC
  com `data`/`data_prevista` em meses diferentes, já processada antes desta mudança, está
  classificada no mês errado (o antigo, por emissão) até alguém rodar "Sincronizar compras +
  vendas do mês" de novo pra ela. Resincronizar todo o histórico de uma vez é uma ação ampla —
  fica pro Rafael decidir o escopo (só os meses já auditados/com import de saldo? todos?) antes
  de rodar em massa.

### Subsídio intercompany Rampa→TF no resumo do CMV Paralelo (2026-12-04)

A Rampa vende pra TF por um preço de transferência de ~35% do custo real (decisão de negócio, não
documentada em lugar nenhum da Tiny — ex: venda de R$6.000 corresponde a um custo real de
~R$17.150). Isso faz o "Compras" do CMV Paralelo da TF — que usa o valor REAL da OC/nota — ficar
sempre subestimado nas compras vindas da Rampa, gerando uma divergência crônica e esperada contra
o CMV real do DRE (que usa o custo cadastrado no produto, não o preço pago). Pedido do Rafael:
mostrar, só na TF, o tamanho desse subsídio e uma "diferença ajustada" que já desconta esse efeito
conhecido, pra aproximar o número residual do que é divergência de verdade.

- **Identificação das compras da Rampa**: `olist_ordens_compra` (espelho de OCs, ver "Fase 1" mais
  acima) já guarda `contato_id`/`contato_nome` de cada OC — confirmado via SQL que toda OC da TF
  com fornecedor Rampa tem o mesmo `contato_id` (893104135, "RAMPA COMERCIO E LOGISTICA LTDA"),
  então um ID fixo basta (`CONTATO_ID_RAMPA_NA_TF`, `api/financeiro.js`) — mesmo padrão de
  `CNPJ_TF` já usado pro sentido contrário (Rampa vendendo pra TF).
- **Cálculo** (`montarCmvParalelo`): soma o `custo_total` de toda linha de `estoque_movimentos_mensal`
  (tipo='compra') cujo `origem_id` é uma OC com esse `contato_id` — isso é o valor PAGO (subsidiado).
  Subsídio = valor pago × (1/0,35 − 1) ≈ valor pago × 1,857 (`FATOR_SUBSIDIO_INTERCOMPANY_TF`) — o
  custo real estimado seria valor pago + subsídio. Diferença ajustada = diferença atual (CMV
  calculado − CMV real) + subsídio — like a diferença atual é negativa por causa das compras
  baratas, somar o subsídio aproxima o número de zero.
- **Só aparece pra TF** — os dois campos (`subsidioIntercompanyTF`, `diferencaAjustadaTF`) só
  entram no retorno da API quando `empresa==='tf'`; em Rampa ficam ausentes (não `null`), e o
  frontend esconde as duas divs extras do resumo quando não vêm.
- **É uma aproximação, não uma reconciliação exata** — 35% é "cerca de", então a diferença
  ajustada não zera necessariamente; ela só aproxima o número do que seria divergência de
  verdade, descontando o efeito já conhecido e esperado do preço de transferência.
- **Testado ao vivo** (TF, novembro/2026, via `vercel dev`): compras da Rampa no mês somaram
  R$6.029,18 (29 linhas) → subsídio R$11.197,05 → diferença caiu de -R$10.591,13 pra apenas
  R$605,91 (diferença ajustada) — confirma que o subsídio é de fato o principal fator por trás da
  divergência crônica da TF. Confirmado também que Rampa não mostra os campos extras.

### CMV em R$ comparável ao CMV do DRE — implementado (2026-11-26)

A v1 do CMV Paralelo (acima) só reconciliava **quantidade** por produto. A segunda metade do
pedido original do Rafael — um CMV em R$ pela fórmula clássica, comparável ao CMV que já entra
no DRE — nunca tinha sido construída (achado revisando o pedido original nesta data).

- **Cálculo** (`montarCmvParalelo`, mesma função da v1, campo novo `resumoReais` no retorno):
  `Estoque Inicial (R$) + Compras (R$) − Estoque Final (R$) = CMV calculado`. Estoque inicial/final
  em R$ = saldo real importado (mesma fonte da v1, `estoque_saldo_mensal`) × custo do produto
  naquele mês — reaproveita a MESMA função `custoDoMes` (congelado via `financeiro_custo_mensal`
  se o mês já passou por lá, senão `custo_atual` do catálogo) já usada pra valorizar a coluna
  "Custo da diferença" da v1, pra ficar na mesma base do CMV do DRE. Compras em R$ vêm de
  `estoque_movimentos_mensal.custo_total` (só o tipo `compra` tem custo gravado — já inclui o
  rateio de frete da própria OC, ver v1 acima).
- **CMV real** (`buscarCmvRealDoMes`): soma `financeiro_mensal.valor` onde `titulo_tipo='cmv'`
  pro mesmo ano/mês/empresa — a mesma fonte que já alimenta o bloco "Estoques (4.01)" do DRE
  (nota de venda × custo do produto, ver "CMV real" acima).
- **A diferença entre os dois é esperada, por desenho** — os dois caminhos são calculados de
  jeitos totalmente independentes (um por saldo físico de estoque, outro por nota fiscal). O que
  um capta e o outro não (devolução sem valor registrado, perda/quebra nunca lançada como
  documento, timing de fechamento) aparece como divergência residual — não é erro de conta, é
  exatamente o que o relatório deveria mostrar pro Rafael investigar.
- **Só calculável quando os dois extremos (saldo inicial E final) já foram importados** — mesma
  condição `temSaldoInicial`/`temSaldoFinal` da v1 (campo `resumoReais.calculavel`); sem os dois,
  a tela não mostra o resumo em R$ em vez de mostrar um número incompleto.
- **Validado com dado real** (Rampa, outubro/2026): Estoque Inicial R$534.507,04 + Compras
  R$397.771,36 − Estoque Final R$606.128,35 = CMV calculado R$326.150,05, contra CMV real (DRE)
  R$358.163,21 — diferença de R$32.013,16 (~9%), plausível dado que a v1 ainda não valoriza
  devolução de compra/venda em R$ (só quantidade — ver "Deferido pra uma v2" acima).
- **Tela**: resumo em R$ no topo da aba CMV Paralelo (acima da tabela produto a produto),
  escondido quando `calculavel=false`.

#### CMV calculado detalhado por produto, não só o agregado (pedido do Rafael, 2026-11-26)
Depois de ver o resumo em R$ acima, pedido do Rafael: "já temos na tela o total, porém eu quero
isso detalhado, justamente pra poder ver onde está a diferença — preciso ter a visão por produto."

- **2 colunas novas na tabela produto a produto** (mesma função `montarCmvParalelo`, sem chamada
  nova à Olist — só reaproveita dado já coletado): **Custo unit.** (`custoUnitario`, já calculado
  pra v1, só não era exibido) e **CMV calculado (produto)** = `inicialReais + comprasReaisProduto
  − finalReaisProduto`, onde `inicialReais`/`finalReaisProduto` usam o mesmo `custoDoMes` do
  resumo agregado, e `comprasReaisProduto` é o custo de compra REAL do produto naquele mês (soma
  de `estoque_movimentos_mensal.custo_total` só daquele produto — já com rateio de frete da OC,
  pode diferir do `custoUnitario` corrente se o preço mudou desde a compra). Só calculável
  (`!= null`) quando o produto tem saldo final real importado, mesma condição do resumo.
- **Rodapé soma a coluna nova** (`totalCmvCalculadoReaisProdutos`, retornado pela função) — é a
  MESMA soma que alimenta `resumoReais.cmvCalculadoReais` do resumo agregado desde a correção de
  2026-12-03 (ver "Resumo agregado e coluna por produto nunca mais divergem" abaixo) — nunca mais
  pode divergir, nem um centavo.
- **Testado ao vivo** (Rampa, outubro/2026, via `vercel dev` lendo o mesmo Supabase de produção,
  sem bater na Olist — esse endpoint só lê dado já sincronizado): total da coluna nova
  (R$326.150,05) bateu **exatamente** com o CMV calculado do resumo agregado.
- **Não existe (e não foi construído) um "CMV real (DRE) por produto"** — o CMV real vem de
  `financeiro_mensal.titulo_tipo='cmv'`, uma linha por NOTA (soma de todos os itens daquela nota),
  nunca por produto; quebrar isso por produto exigiria reestruturar como o CMV real é persistido
  (fora de escopo aqui). Por isso a comparação fica só do lado "calculado" — o Rafael usa a coluna
  "CMV calculado (produto)" pra achar visualmente produtos com custo zerado/inesperado ou volume
  fora do padrão, não pra bater produto a produto contra o DRE.

#### Resumo agregado e coluna por produto nunca mais divergem (corrigido, 2026-12-03)
Rafael apontou (Rampa/setembro) o resumo mostrando "CMV calculado" R$383.647,46 e a coluna "CMV
calculado (produto)" somando R$376.340,46 no rodapé — rejeitou a explicação de que isso era
esperado ("não importa a questão de saldo... eles têm que bater porque a origem deles tem que ser
a mesma"): o resumo é só uma apresentação agregada do MESMO cálculo por produto, nunca uma conta
paralela — se um produto entra na tabela, tem que entrar no resumo do mesmo jeito, e vice-versa.

Causa: `estoqueInicialReais`/`estoqueFinalReais` do resumo somavam `inicialMap`/`finalRealMap`
inteiros — TODO produto com aquele saldo importado, mesmo sem o outro saldo. Já a coluna "CMV
calculado (produto)" só calcula pra quem tem os DOIS saldos (`temFinalReal`). No caso de setembro,
3 produtos tinham só um saldo importado — entravam no "Estoque inicial"/"Compras" do resumo (que
nunca checava os dois), mas nunca no "CMV calculado (produto)" da tabela, abrindo os R$7.307,00 de
gap. Mesmo problema, maior escala, no "Diferença" do resumo vs. a nova coluna "Diferença CMV" (ver
acima, 2026-12-03) — ali o gap batia R$7.535,60, porque "CMV (vendas)" nunca é null (soma todo
produto) mas "CMV calculado (produto)" só soma quem tem os dois saldos.

**Corrigido em `montarCmvParalelo`**: os 4 números do resumo (`estoqueInicialReais`, `comprasReais`,
`estoqueFinalReais`, `cmvCalculadoReais`) agora são somados só sobre os produtos com
`cmvCalculadoReaisProduto != null` — o MESMO filtro que a coluna já usa — em vez de duas contas
agregadas independentes. `cmvCalculadoReais` do resumo passou a ser literalmente
`totalCmvCalculadoReaisProdutos` (a mesma variável, não só o mesmo valor) — por construção, nunca
mais pode divergir da coluna. Testado ao vivo (Rampa/setembro): resumo e rodapé bateram
**exatamente** (`CMV calculado` R$376.340,46 nos dois, `Diferença` -R$33.215,64 nos dois).
**Efeito colateral esperado**: como o resumo passou a excluir produto com saldo incompleto, os
números de "Estoque inicial"/"Compras"/"Estoque final" do topo podem ficar menores que antes (só
contam quem o relatório consegue calcular de ponta a ponta) — é o preço de nunca mais divergir da
coluna, decisão explícita do Rafael.

#### Custo de compra nunca incluía o IPI do item — gap de ~R$20 mil num único mês (achado e corrigido, 2026-12-03)
Mesma investigação acima: mesmo com o resumo e a coluna já batendo entre si, o total de "Compras"
ainda ficava bem abaixo do que a própria Tiny mostra. Rafael comparou direto na tela da Tiny: 10
ordens de compra (Atendido) de setembro somando R$406.174,82, mais 6 notas de CTe de frete
(R$24.684,40) vinculadas a essas mesmas ordens — total real **R$430.859,22**. Nosso app mostrava
só R$402.820,52 (ou R$410.127,52 sem o filtro de saldo completo) — um gap de quase R$20-28 mil.

Causa: `buscarOrdensCompraAtendidasDoMes` calculava o custo de cada item só como `preço × quantidade`
(mais rateio de frete/desconto) — **nunca somava o IPI**, que cada item da OC carrega como campo
próprio (`item.ipi`, percentual). Confirmado ao vivo, item a item, contra a Olist: o campo
`totalPedidoCompra` da própria OC já é exatamente `totalProdutos − desconto + frete + Σ IPI` — a
Tiny inclui o IPI no total da ordem, mas nosso rateio por produto nunca o capturava, subestimando
sistematicamente o custo de TODA compra com IPI > 0 (a maioria).

**Corrigido**: cada item agora soma `valorItem × ipi/100` ao seu custo antes do rateio de
frete/desconto (que continua proporcional a `totalProdutos`, sem IPI — mesma base que a própria
Tiny usa). Testado ao vivo: resincronizando setembro/Rampa com a correção, o total de compras foi
pra **R$430.859,15** — bate com os R$430.859,22 do Rafael (7 centavos de diferença, arredondamento
em centenas de itens, irrelevante). `estoque_movimentos_mensal.itens`/`olist_ordens_compra.itens`
já guardava o campo `ipi` de cada item (preservado pela sincronização do espelho) — não precisou de
nenhuma migration nem nova chamada à Olist, só usar um dado que já estava ali.
**Efeito nos outros meses/empresas**: a mesma correção vale pra TF e pra qualquer mês — mas só
um mês já resincronizado (`?acao=estoque-movimentos-sync`) depois desta correção reflete o IPI;
meses antigos ficam com o valor subestimado até alguém clicar "Sincronizar compras + vendas do
mês" de novo (ou um script forçar, como feito aqui pra setembro/Rampa).

#### Produto excluído silenciosamente por falta de saldo → presunção de saldo zero pra produto já conhecido, com aviso visível (decisão do Rafael, 2026-12-03)
Mesmo depois do fix do IPI acima, o "Compras" exibido no resumo (R$422.760,34) ainda ficava
R$8.098,81 abaixo do total bruto já confirmado por SQL (R$430.859,15) — gap causado por 3
produtos (PCO221110C/112C/117C, Compensado Plastificado Pinus) que tinham movimento de compra em
setembro mas nenhuma linha em `estoque_saldo_mensal` (nem inicial, nem final) pra esse mês — por
desenho (ver "Resumo agregado e coluna por produto nunca mais divergem" acima), um produto sem
saldo final importado tem `cmvCalculadoReaisProduto=null` e é excluído tanto da coluna quanto do
resumo. Rafael rejeitou essa exclusão silenciosa de frente:

> "Mas isso não pode acontecer. Então, tudo tem que ser considerado... a gente tem que ter um
> banco de dados dos nossos produtos com todos os SKU, independente de vir em relatório ou não.
> Então, se o produto apareceu pelo menos uma vez já em algum relatório, ele tem que estar no
> nosso banco de dados. A partir do momento que eu coloco que eu subo um saldo de estoque, se o
> produto estiver lá, beleza, eu pego o saldo dele. Agora, se ele não existir, eu vou presumir
> que esse saldo é zero. Ou seja, provavelmente esse produto foi inativado e por isso não
> apareceu no relatório... a primeira vez que um produto aparecer em qualquer tipo de relatório
> que a gente buscar, ele já tem que ser incluído no nosso banco de dados e a partir daí ser
> monitorado para sempre."

Conferido ao vivo: os 3 produtos JÁ estão em `estoque_catalogo` (nosso cadastro permanente, que
desde 2026-11-23 já retém produto inativado pra sempre — ver "produto inativado na Tiny perdia o
custo no CMV" acima), todos com `ativo=false` — batendo exatamente com a hipótese do Rafael
(comprado, vendido, depois inativado, por isso ficou fora da planilha "Saldos em Estoque"
exportada da Tiny naquele mês).

- **`estoque_catalogo` já É o "banco de dados dos nossos produtos"** que o Rafael pediu — é
  sincronizado diariamente e retém produto inativo pra sempre, então não precisou de nenhuma
  tabela nova. A mudança foi só em `montarCmvParalelo`: produto presente em `estoque_catalogo`
  (`estaNoCatalogo`, mesmo inativo) mas sem linha em `estoque_saldo_mensal` pro saldo final do
  mês (`!temFinalReal`) tem o saldo final **presumido como 0** (`finalPresumido=true`) em vez de
  excluído (`cmvCalculadoReaisProduto` deixa de ser `null` pra esse caso) — participa normalmente
  do cálculo (inicial + compras − final presumido), da coluna por produto E do resumo agregado.
- **Produto com movimento mas que nem está em `estoque_catalogo`** (nunca visto em nenhuma
  sincronização) continua excluído — não dá pra presumir nada sobre um produto totalmente
  desconhecido (pode estar ativo com estoque real, só nunca classificado) — mas isso também é
  sinalizado (`avisoSemCadastro`), nunca descartado em silêncio; a saída recomendada na tela é
  rodar "Atualizar Catálogo Agora" (aba Estoque), que é o mecanismo que já registra qualquer
  produto retornado pela Olist (`situacao=A` e `I`) nesse cadastro permanente.
- **Nunca mais silencioso**: a função devolve `avisoSaldoPresumido`/`avisoSemCadastro` (lista de
  produtos em cada situação), renderizados no `cmvp-avisos` da tela (mesmo aviso vermelho já
  usado pra "falta importar saldo"), e cada linha presumida na tabela ganha um `*` no "Final real
  (Tiny)" com tooltip explicando a presunção — nunca um "—" indistinguível de "não calculável".
- **Testado ao vivo** (Rampa/setembro, via `vercel dev` local): `avisoSaldoPresumido` lista os 3
  SKUs esperados, `avisoSemCadastro` vazio (os 3 já tinham cadastro); resumo "Compras" passou a
  **R$430.859,15** (bate exatamente com o total bruto já confirmado por SQL/Tiny), "CMV
  calculado" R$404.379,09, "Diferença" -R$5.177,01 (bem menor que antes — a exclusão desses 3
  produtos era a maior parte do gap residual). Confirmado na tela (aba CMV Paralelo): aviso
  vermelho citando os 3 SKUs, linha de cada um mostrando "0*" em itálico na coluna "Final real".

### v2 do CMV Paralelo: rateio do desconto da OC + vínculo manual CTe↔OC (2026-11-26)

Dois dos itens que ficavam pra "uma v2" (ver nota acima, que também corrige a descrição errada de
que devolução ainda estava pendente — ela já tinha sido feita antes, commit `13be983`).

- **Desconto da OC**: o campo `ordem.desconto` (texto em formato BR, ex: `"16,7"`, `"0,01"`)
  estava de fora do rateio porque não era claro se era valor fixo em R$ ou percentual.
  **Confirmado ao vivo** (consulta direta, só leitura, a várias OCs reais da Rampa): é sempre
  valor fixo em R$ — `totalProdutos − desconto` bate exatamente com o campo `totalPedidoCompra`
  da própria OC em todos os casos testados (ex: OC 1097, `desconto: "16,7"`, previsto
  R$14.944,00 = `totalPedidoCompra`). Agora rateado proporcional ao valor de cada item, igual o
  frete, só que subtraindo em vez de somando (`buscarOrdensCompraAtendidasDoMes` em
  `api/financeiro.js`).
- **Frete de CTe separada**: quando a transportadora emite nota própria (fora da OC), ela entra
  na Tiny como nota de entrada (tipo E) só de serviço — **confirmado ao vivo** em notas reais da
  Rampa: item único `"Serviço CTe"`, `id_produto="0"`, `cfop=6353`, `valor_produtos=0`,
  `valor_servicos` = valor do frete. O campo `obs` costuma trazer o número do pedido
  (`"ref ped 1080"`, `"REF PED 1083"` — maiúsculas variam) — e a API da Olist aceita busca
  direta por número (`GET /ordem-compra?numero=1080`, confirmado ao vivo, devolve a OC exata).
  - **Tabela nova `estoque_fretes_ctes`** (`empresa`+`nota_id` único): `nota_numero`,
    `fornecedor_nome`, `valor_frete`, `data_emissao`, `numero_pedido_detectado` (extraído do
    `obs` por regex `/ref\.?\s*ped\.?\s*(\d+)/i`), `ordem_id`/`ordem_numero` (resolvidos — `null`
    quando não acha), `vinculo_manual` (bool).
  - **`sincronizarCtesDoMes`** roda dentro do mesmo `estoque-movimentos-sync` (antes de buscar as
    compras): lista notas de entrada do mês, filtra candidatas (`ehCandidataCte` —
    `valor_produtos=0 && valor_servicos>0`, exclui devolução), tenta resolver automático pelo
    `obs`, grava tudo. **Nunca sobrescreve uma linha com `vinculo_manual=true`** — mesmo cuidado
    de "não apagar decisão do operador" já usado no catálogo de Impostos.
  - **`buscarOrdensCompraAtendidasDoMes` soma o frete de toda CTe vinculada a cada OC** (de
    qualquer mês — uma CTe pode chegar bem depois da OC ter sido atendida) ao frete que a própria
    OC já embute, antes de ratear. **Consequência**: vincular/desvincular uma CTe só entra no
    custo na PRÓXIMA vez que o mês da OC (não da CTe) for sincronizado — não é automático,
    precisa clicar em "Sincronizar compras + vendas do mês" de novo pra aquele mês.
  - **Tela**: seção "Fretes de CTe" na aba CMV Paralelo (acima da tabela de produtos, escondida
    quando não há CTe no mês) — lista fornecedor/nota/data/valor, e pra cada uma vinculada
    automaticamente mostra "Pedido N" com botão Desvincular, ou pendente mostra um campo de texto
    pro número do pedido + botão Vincular (`acao=estoque-cte-vincular`/`estoque-cte-desvincular`
    em `api/financeiro.js`, resolve o `ordem_id` pela API no momento de salvar).
- **Bug achado e corrigido no próprio teste (2026-11-26)**: `buscarOrdemPorNumero` tratava
  qualquer falha HTTP (rate-limit/instabilidade) como "pedido não encontrado" — mesmo padrão já
  documentado várias vezes neste arquivo ("Erros conhecidos" nº 7). Achado ao vivo: numa 1ª
  rodada de teste (Rampa, outubro/2026), a CTe "ref ped 1080" ficou sem vínculo mesmo com o
  número detectado certo — uma consulta isolada confirmou que `numero=1080` resolvia normal,
  então a falha só podia ter sido transitória (rate-limit) durante o sync. **Corrigido**:
  `buscarOrdemPorNumero` agora lança erro em `status !== 200`, e `sincronizarCtesDoMes` tenta de
  novo até `MAX_TENTATIVAS_POR_TITULO` vezes; se esgotar as tentativas, pula a CTe nesta execução
  SEM gravar `ordem_id=null` (evita fixar como "não encontrado" algo que foi só uma falha de
  rede) — tenta de novo no próximo sync. Testado ao vivo rodando a mesma rodada de novo: a CTe
  1080 resolveu certo na 2ª vez (6 de 7 CTes vinculadas, só a que realmente não tinha "ref ped"
  no `obs` ficou pendente, como esperado).
- **Validado com dado real** (Rampa, outubro/2026, via `vercel dev` local rodando o sync de
  verdade — escreve em produção, mesmo comportamento do botão "Sincronizar" de sempre): 7 CTes
  achadas, 6 vinculadas automaticamente (R$19.070,73 de frete, somado ao que já vinha da OC,
  menos o desconto rateado). Resumo em R$ do CMV Paralelo: Compras subiu de R$397.771,36 (só
  frete da própria OC, sem desconto/CTe) pra R$416.837,29; a diferença contra o CMV real do DRE
  caiu de R$32.013,16 pra **R$12.947,23** — bem mais perto, exatamente o esperado ao fechar essas
  duas lacunas.
- **Ainda não construído**: a ferramenta de "atualizar custo cadastrado pelo app" (único item
  real que resta da lista original de v2) e qualquer vínculo automático por outro critério além
  do texto do `obs` (ex: casar valor+data) — não pedido, não construído.

### Impostos (5.01/5.02) — catalogação manual (implementada 2026-11-25, publicada 2026-11-26)

Tela nova (menu Financeiro → Impostos, admin-only) que substitui a classificação automática de
imposto por categoria/histórico, que não era confiável pra esse grupo — motivo do Rafael:
"hoje pegamos por competência, porém esses dados não estão certos no sistema" (`dataCompetencia`
da Tiny não é boa referência pra imposto).

- Todo título de contas a pagar classificado como imposto (categoria real, ou — só pro grupo
  5.01 — fallback por texto do histórico, mesma heurística de sempre) entra num catálogo próprio
  (`financeiro_impostos_titulos`), filtrado só por **vencimento** — nunca por `dataCompetencia`,
  nunca por estar pago ou não, até o mês atual (nada de parcela futura ainda não vencida).
- Cada título entra com `mes_competencia` pré-preenchido (= mês **anterior** ao vencimento), mas
  livremente editável — é esse campo, não o vencimento, que decide em que mês do DRE o imposto
  conta. `pago_manual` é uma marcação nossa só pra controle visual, nunca entra em cálculo.
- **Só título `confirmado=true` entra no DRE.** Os pendentes aparecem como aviso na tela
  principal do DRE (`pendenciasImpostos`, quantidade + total) e no menu (badge), sem precisar
  abrir a tela de catalogação pra descobrir que existe pendência.
- **Tabela da tela** (pedido do Rafael, 2026-11-26 — conferindo os títulos recém-sincronizados):
  colunas Vencimento, Grupo, **Fornecedor** (renomeada de "Descrição" — o campo sempre mostrou
  `d.contato?.nome`, nunca uma descrição livre), **Categoria** (nome da categoria da Tiny,
  resolvido do `categoria_id` via o mesmo cache de `carregarCategoriasDestino` que já alimenta o
  select do modal de intercompany — mostra "— (por histórico)" quando o título foi classificado
  pelo fallback de texto, sem categoria real na Tiny), **Histórico** (campo cru `historico` do
  título, já vinha gravado desde a v1, só não aparecia na tela), Valor, Mês de competência,
  **Conferido** (renomeado de "Confirmado", mesmo campo `confirmado` — reordenada pra antes de
  Pago). Nenhuma coluna nova exigiu mudança de backend — `categoria_id`/`historico` já eram
  gravados e devolvidos por `acao=impostos-titulos` (`select=*`), só não eram exibidos.
- Roda num cron próprio (`?acao=impostos-sync`, 1x/dia por empresa, depois do sync financeiro
  normal — ver `vercel.json`) e também por um botão na própria tela.
- **Botão "Sincronizar tudo" (pedido do Rafael, 2026-11-26) chama as duas empresas e continua
  sozinho até terminar** — o loop fica inteiramente no frontend (`sincronizarImpostos` em
  `index.html`): pra cada empresa, chama `?acao=impostos-sync` repetidamente enquanto a resposta
  vier com `concluido:false`, só passa pra próxima empresa depois que a atual terminar, e nunca
  delega isso ao backend (ver "Vercel serverless — limitações" — função não pode se auto-chamar
  via HTTP). O seletor "Empresa" da tela virou só filtro de visualização da tabela, não escopo do
  botão. Trava de segurança: 30 chamadas por empresa sem terminar aborta com erro, em vez de rodar
  pra sempre.
- **Bug achado e corrigido antes de publicar (2026-11-26)**: o caminho automático antigo de
  contas a pagar (`filaPagar`, mesmo loop do sync-diário financeiro) continuava classificando
  título em grupo `5.01` e gravando em `financeiro_mensal` normalmente — a implementação do
  catálogo só *adicionava* a leitura nova (`linhasImpostos`) ao DRE, sem *remover* a escrita
  antiga. Resultado: um título confirmado na tela nova entraria **duplicado** no DRE — uma vez
  via `titulo_tipo=pagar` (caminho antigo), outra via `titulo_tipo=imposto` (catálogo). Mesma
  categoria de bug já documentada várias vezes neste arquivo ("upsert não apaga" — aqui o
  problema irmão é "um caminho novo não excluiu o caminho antigo que ele substitui"). Corrigido
  excluindo `5.01`/`5.02` do caminho automático (chama `excluirMensal` em vez de empilhar em
  `lote`) e limpando manualmente as 10 linhas órfãs que já existiam em produção (8 Rampa + 2 TF,
  ~R$86 mil) antes de publicar. **Essa é provavelmente a razão de o recurso ter ficado pronto no
  código por dias sem nunca ter sido publicado** — não era seguro publicar como estava.
- **Efeito esperado ao vivo, não é bug**: como nenhum título foi confirmado ainda na tela nova,
  os grupos 5.01/5.02 vão aparecer **zerados** no DRE até alguém abrir a tela de Impostos e
  confirmar cada título (o aviso de pendência mostra quantos e quanto estão esperando).

#### Sync de Impostos derrubava tudo num único 429, e nunca terminava uma janela grande (achado e corrigido, 2026-11-26)
Reportado pelo Rafael em uso real (botão "Sincronizar agora" na tela de Impostos, Rampa): "deu
erro... são poucos dados, porque esse erro? vamos corrigir" — a tela mostrava
`Erro ao sincronizar: contas-pagar (listagem offset=200): HTTP 429 -`, sem nenhum título na
tabela. Três causas, as duas primeiras do mesmo tipo já visto várias vezes neste arquivo (uma
chamada à Olist sem nenhuma tentativa de novo):
- `listarIdsContasReceber`/`listarIdsContasPagar` lançavam erro na primeira página que respondesse
  diferente de 200, sem nenhuma retentativa — e por listarem a **janela inteira** de contas a
  pagar (não só imposto; o filtro por categoria/histórico só acontece depois, título por título),
  paginam centenas de títulos, então mesmo uma listagem sozinha (sem nenhum outro sync rodando ao
  mesmo tempo) tem chance real de esbarrar no limite compartilhado com Mercos/Nuvemshop (ver
  "Integrações externas..." acima). Corrigido com `buscarPaginaComRetentativa` — mesmo padrão de
  pausa/retentativa (`pausaSeBloqueio`, `MAX_TENTATIVAS_POR_TITULO`) já usado pro resto do projeto,
  só que por página em vez de por título.
- `sincronizarImpostosTitulos` buscava o detalhe de cada título num `for` simples sem `try/catch`
  nenhum — um único título batendo em bloqueio no meio de centenas jogava fora **todo** o
  progresso já classificado naquela chamada (o `upsertImpostos` só rodava no final, nunca no erro).
  Corrigido convertendo pra fila com retentativa (mesmo padrão de `filaPagar`/`filaCmv` do sync
  principal) — título que esgota as tentativas só conta como falha, nunca derruba o resto.
- **A suposição original de desenho ("cabe numa chamada só", documentada acima em "Checkpoint por
  FRESCOR") era falsa pra uma janela grande** — testado ao vivo: a janela da Rampa tem 290
  títulos de contas a pagar pra revisar (não só imposto — todo mundo precisa do detalhe pra saber
  a categoria), e só a pausa de 2s entre eles já passa de 9 minutos, bem mais que o orçamento de
  260s por chamada. Sem nenhum checkpoint, uma chamada que estourava o orçamento devolvia
  `concluido:false` mas a PRÓXIMA chamada reconstruía a fila com a lista inteira de ids e
  recomeçava do título 1 — ou seja, ficava presa revisitando pra sempre os mesmos primeiros ~30-130
  títulos, nunca alcançando o fim da lista (nem um backfill manual, nem o cron diário, jamais
  terminariam uma janela desse tamanho). Corrigido sem precisar de tabela/coluna nova: título já
  catalogado há menos de `FRESCOR_IMPOSTOS_MS` (3 dias) é pulado sem bater na Tiny, usando o
  próprio `atualizado_em` que o upsert já grava — uma chamada minutos depois passa voando pelo que
  já foi feito e gasta o orçamento no que falta; o cron do dia seguinte também pula o que foi feito
  há poucos dias, avançando pela lista em vez de reiniciar (e ainda revisita cada título a cada ~3
  dias, pra pegar categoria que mudou na Tiny depois).
- **Testado ao vivo contra a Rampa** (`vercel dev`, mesmas 290 contas a pagar): 1ª chamada
  processou 30/290 e parou no orçamento, 0 falhas permanentes; 2ª chamada pulou os 30 já feitos e
  avançou pra 106/290 — confirma que o checkpoint por frescor funciona (chamada seguinte avança em
  vez de reiniciar). Uma instabilidade de rede local real no meio do teste (várias
  `ENOTFOUND`/`ECONNRESET`, mais um 429 de verdade) serviu de prova a mais pra retentativa: nenhuma
  delas chegou a derrubar a chamada ou virar falha permanente.
- **Lição**: o mesmo padrão "sem retentativa" já corrigido em várias outras partes deste arquivo
  (listagem de estoque, listagem de contas a receber/pagar do sync principal) tinha sido repetido
  de novo num código novo — toda chamada nova à Olist precisa nascer já com a mesma pausa/
  retentativa, não só ganhar depois de alguém reportar o erro. E "cabe numa chamada só" é uma
  suposição que só vale até o volume real crescer — qualquer sync sem checkpoint precisa de um
  plano B (mesmo que simples, como o frescor aqui) pro dia em que não couber mais.

#### Checkpoint por frescor acima estava incompleto — só pulava título que virava imposto, nunca a maioria que não vira (achado e corrigido, 2026-11-26)
O "Testado ao vivo" do bug anterior (30→106/290) provou que o checkpoint avança **quando há
títulos virando imposto no meio do caminho** — mas não cobre o caso real da Rampa, reportado pelo
próprio Rafael poucos minutos depois de publicado: "ok. mas a tela segue congelada no 122. faz 11
minutos que mandei o outro print" (duas capturas de tela, 11 minutos de intervalo, os dois
mostrando exatamente "42% (122/290 títulos)" — nenhum avanço, apesar de o ticker confirmar chamadas
novas acontecendo).

Causa raiz: a 1ª versão do checkpoint só marcava "já visto" um título que **virava imposto**
(`buscarImpostosExistentes`/`existentes.get(id).atualizado_em` — só grava quando
`upsertImpostos` escreve em `financeiro_impostos_titulos`). Confirmado ao vivo: a tabela
`financeiro_impostos_titulos` tinha **0 linhas** pra Rampa o tempo todo, e os logs da Vercel
mostravam chamada nova a cada ~5min sem nenhum erro — ou seja, a função rodava normal, só que
**nenhum dos primeiros ~122 títulos da janela da Rampa é imposto de verdade**. Como só título
classificado como imposto ficava marcável, a lista de "pulável" nunca crescia — toda chamada
reconstruía a fila inteira, reprocessava os mesmos ~122 primeiros títulos (gastando o orçamento
todo neles, batendo o `PACE_MS` de 2s por título) e nunca alcançava o restante — travamento real,
não lentidão, igual ao bug original ("nunca termina uma janela grande"), só que disparado por um
padrão de dado diferente (janela com poucos/nenhum imposto no início) que o teste anterior não
cobriu por acaso (a Rampa daquele teste tinha impostos espalhados logo nos primeiros 106).

- **Corrigido com uma tabela própria, dedicada a "já revisado"** — `financeiro_titulos_revisados`
  (`empresa`, `titulo_id`, `revisado_em`, unique em `empresa+titulo_id`) — desacoplada do catálogo
  de impostos. `sincronizarImpostosTitulos` agora grava **todo título avaliado nesta janela, seja
  imposto ou não** (`upsertRevisados`), e é essa tabela — nunca `financeiro_impostos_titulos` —
  que decide o que pular (`buscarRevisadosRecentes`, mesmo `FRESCOR_IMPOSTOS_MS` de 3 dias). Um
  título que esgota as tentativas de retentativa (bloqueio persistente) NUNCA é marcado como
  revisado — só conta como falha — pra não ficar "pulável" sem ter sido de fato avaliado.
- **Lição, mais geral que o bug em si**: um checkpoint por frescor só é válido se **todo item
  processado, qualquer que seja o resultado**, deixar um registro de "visto" em algum lugar.
  Amarrar esse sinal a uma tabela que só recebe ALGUNS resultados (aqui: só quem vira imposto)
  reintroduz silenciosamente o mesmo bug de travamento que o checkpoint deveria ter resolvido,
  pra qualquer conjunto de dados em que o resultado "registrado" seja raro ou ausente no trecho
  processado primeiro. Entra no mesmo catálogo de padrões recorrentes deste arquivo ("upsert nunca
  apaga", "200 com erro no corpo", "`data.itens||[]` em erro de paginação") — ver item 11 em
  "Erros conhecidos".
- **Efeito pra quem já tinha uma sincronização em andamento**: nenhuma ação necessária — a aba
  aberta do Rafael continua chamando a mesma rota (`?acao=impostos-sync`), e a Vercel sempre
  roteia pro código mais recente publicado (confirmado em sessões anteriores); a próxima chamada
  automática do ticker já usa o checkpoint novo e passa a avançar de verdade além do 122/290.

#### "PARCELAMENTO X" classificado como 5.01 pelo histórico, mas não é a guia do imposto (achado e corrigido, 2026-11-26)
Com a tela de Impostos já mostrando dado real, o Rafael apontou 4 títulos da Rampa não marcados em
Conferido: "esses itens não marcados em CONFERIDO não estão corretos. não são do grupo 5.01, não
deveriam estar aí" — todos com histórico "RAMPA - PARCELAMENTO PIS E CONFINS" (2) ou "RAMPA -
PARCELAMENTO ICMS" (2), sem categoria real na Tiny, classificados só pelo fallback de texto
(`classificarPorHistorico`/`origem='tiny_historico'`).

Causa: `PADROES_HISTORICO_5_01` só checa se o nome do imposto aparece no texto (`/\bPIS\b/i`,
`/\bICMS\b/i`, etc.) — essa heurística foi pensada pra título que É a guia do imposto mas só não
tem `categoria_id` preenchido ainda na Tiny (ver seção "Classificação por histórico" acima). Um
**parcelamento** (acordo de pagamento de dívida tributária em prestações) contém o nome do imposto
no texto mas não é a mesma coisa que pagar a guia do mês — Rafael confirmou que não deve ser
classificado automático.

- **Corrigido**: `classificarPorHistorico` agora retorna `null` de cara se o texto contém
  "PARCELAMENTO" (`/PARCELAMENTO/i`), antes de testar os padrões de imposto — nunca mais vira 5.01
  por esse caminho, pra nenhuma empresa (heurística é compartilhada). O título cai como "não
  classificado" comum, igual qualquer outro título sem categoria — fica disponível pra lançamento
  manual (`financeiro_lancamentos_manuais`) se algum dia precisar entrar no DRE.
- **As 4 linhas já catalogadas foram removidas manualmente** (`DELETE` direto em
  `financeiro_impostos_titulos`, titulo_ids 364707063/364707181/364707060/364707178) — nenhuma
  estava `confirmado=true`, então não afetava o DRE ainda, mas ficariam presas na tela até o sync
  revisitar esses títulos (até 3 dias, pelo checkpoint de frescor corrigido acima) sem o fix de
  código. Escopo só Rampa até agora (TF não tinha nenhum título "PARCELAMENTO" na mesma busca).
- **Lição**: uma heurística de texto que detecta o NOME de uma coisa (aqui, o nome do imposto)
  pode casar com um contexto totalmente diferente (um parcelamento da dívida, não a guia em si) —
  vale sempre excluir explicitamente os contextos "parecidos mas diferentes" conhecidos, não só
  confiar na presença da palavra-chave.

**Superado pela remoção completa abaixo** ("Classificação por histórico REMOVIDA por completo") —
a correção do PARCELAMENTO foi só um band-aid de poucas horas; no mesmo dia o Rafael pediu pra
tirar o mecanismo inteiro, não só esse caso.

#### Classificação por histórico REMOVIDA por completo (decisão do Rafael, 2026-11-26)
Mesmo dia da correção do PARCELAMENTO acima, o Rafael pediu pra ir além: "vamos remover a regra de
tentar classificar pelo histórico" — não só excluir o caso do parcelamento, mas tirar o mecanismo
inteiro (`classificarPorHistorico`/`PADROES_HISTORICO_5_01`) de vez.

- **`classificarImposto` e o ramo de contas a pagar do sync principal (`filaPagar`) não têm mais
  nenhum fallback por texto** — título de contas a pagar sem categoria real na Tiny (`categoria=null`
  no momento do lançamento) fica só como "não classificado" (fora do DRE), nunca mais vira 5.01 por
  conta própria. `classificarImposto` perdeu o parâmetro `historico` e o retorno `viaHistorico`
  (agora só devolve o `codigo_grupo` ou `null`); `origem` em `financeiro_impostos_titulos` só grava
  `'tiny_categoria'` daqui pra frente (`'tiny_historico'` nunca mais é gravado — confirmado por
  query que não sobrava nenhuma linha com esse `origem` em produção antes desta mudança).
- **Nenhuma linha órfã pra limpar** — o fix do PARCELAMENTO já tinha zerado as 4 linhas que
  existiam com `origem='tiny_historico'` em `financeiro_impostos_titulos`; confirmado por query
  que não sobrou nenhuma outra antes de remover o mecanismo.
- Se um título de guia de imposto genuíno ficar sem categoria na Tiny no futuro (mesmo cenário
  original de 2026-11-20, categoria criada depois do lançamento), a única forma de ele entrar no
  DRE agora é retaguear a categoria real na Tiny — não existe mais fallback automático.

#### Título apagado na Olist ficava no catálogo de Impostos pra sempre (achado e corrigido, 2026-12-17)
Rafael viu na tela de Impostos um "AGUIA - GUIA - ICMS" (Secretaria da Fazenda do RS, R$10.000,
venc. 11/12/2026, id 363915443) que não existia na Olist. Confirmado: `GET /contas-pagar/363915443`
devolve 404 ("Conta a pagar não localizada") — foi catalogado em 03/12, quando existia, e apagado
na Olist depois. Como o sync de Impostos só revisita o que a listagem traz, um título apagado (ou
cancelado) nunca mais era olhado e ficava no catálogo. **Corrigido**
(`limparImpostosExcluidosNaOlist`, `api/financeiro.js`): ao terminar a fila, todo título do
catálogo dentro da janela que sumiu da listagem é conferido pelo id direto — só sai do catálogo
com 404 ou situação cancelada (nunca só por não estar na listagem, porque título com emissão de
mais de 24 meses também some da listagem e continua existindo — ver "6.02.03"). Rodado na Rampa:
removeu só esse título (14 → 13 no catálogo).

#### Duas tabelas novas abaixo do DRE: Resultado com Amortizações + Fora do DRE (2026-11-26)
Mesmo pedido do Rafael acima (junto com a remoção da classificação por histórico): confirmou que o
desenho atual já está certo pro resto (5.01 catalogado manual → DRE por competência; despesa de
categoria mapeada vai pra linha certa) e pediu duas telas novas, abaixo do DRE principal, **mesmas
3 colunas** (Real / Intercompany Rampa↔TF / Ajustado) — `montarDRE` (`api/financeiro.js`) devolve
os campos novos `amortizacao` e `gruposForaDre`, que já existiam calculados internamente (`porGrupo`/
`porGrupoLeaf` somam TODO grupo, inclusive os com `entra_dre=false` — só o loop que monta os blocos
do DRE que filtrava por `entra_dre`) — não precisou de nenhuma chamada nova à Olist nem ao Supabase.

- **"Resultado com Amortizações"**: 6.02.03 (Parcelas de Empréstimos e Parcelamentos, fora do DRE)
  mistura principal + juros da parcela — o juros já está corretamente em 3.01.02 (Despesas
  Financeiras, dentro do DRE). 4 linhas: (1) 6.02.03 cheio, (2) **Valor Amortizado** = 6.02.03 −
  3.01.02 (o principal), (3) **Juros** = valor de 3.01.02, (4) **Resultado com Amortizações**
  (destacada, mesmo estilo de "Resultado do Período") = Resultado do Período − Valor Amortizado —
  desconta do resultado uma saída de caixa real (pagamento de dívida) que não é despesa de
  competência e por isso nunca aparece no DRE normal.
- **"Lançamentos fora do DRE (conferência)"**: lista os grupos `entra_dre=false` (hoje só 6.01
  Entradas / 6.02 Saídas) com a mesma árvore de nível 3 (toggle ▸/▾) e a mesma lupa de drill-down
  do DRE principal (`abrirModalTitulos` já é genérico por `codigo_grupo`/`leaf`, funcionou sem
  nenhuma mudança) — só pra conferência visual, nunca entra em nenhum total. Objetivo do Rafael:
  revisar se não tem lançamento de contas a pagar classificado aí por engano que devia estar numa
  categoria real do DRE.
  - **Ajuste (mesmo dia)**: a leaf "Parcelas de Empréstimos e Parcelamentos" foi tirada da árvore
    dessa tabela — pedido do Rafael: "já colocamos acima nas amortizações", redundante repetir a
    mesma linha nas duas tabelas.
  - **Segundo ajuste (mesmo dia, mesma conversa)**: "ele não deve constar no total também, pra não
    ficar duplicado" — não bastava esconder a LINHA, o valor ainda somava no total do grupo "6.02
    Saídas" (ficava visível ali mesmo sem a linha de detalhe que o explicasse). Corrigido: o total
    de cada grupo fora do DRE agora é calculado já descontando o valor de qualquer leaf filtrada
    (hoje só a de Parcelas de Empréstimos) — `montarDRE` soma `leafsCompletos` filtradas pela mesma
    regex e subtrai do total antes de montar `gruposForaDre`; o cálculo da tabela de Amortização
    (que lê direto de `porGrupoLeaf`, não do total já filtrado) não foi tocado. Testado ao vivo:
    "6.02 Saídas" caiu de R$20.862,91 pra R$0,00 (outubro/2026 Rampa, mês sem mais nenhum outro
    lançamento nesse grupo) — o valor continua inteiro, só na tabela de Amortização agora.
- **Achado buscando os valores de 6.02.03/3.01.02**: a TF numera essas categorias na própria Tiny
  diferente da Rampa — o mesmo item "Parcelas de Empréstimos e Parcelamentos" (`grupo_raw` "6.02
  Saídas" nas duas empresas) tem `codigo_leaf`/prefixo "6.02.03" na Rampa mas "5.02.03" na TF
  (confirmado ao vivo via SQL). Buscar pelo prefixo numérico "6.02.03"/"3.01.02" bateria certo só
  pra Rampa e ficaria mudo pra TF (e pro consolidado, que precisa somar as duas variantes de
  texto). **Corrigido na origem**: `somarLeafsPorTexto` busca por TEXTO (`/Parcelas de Empr[eé]stimos
  e Parcelamentos/i`, `/Despesas de empr[eé]stimos e financiamentos/i`), somando toda leaf que bater
  o regex dentro do grupo, não só a primeira — cobre a Rampa, a TF (com seu próprio prefixo) e o
  consolidado (que teria as duas variantes como leafs diferentes) com o mesmo código.
- **Testado ao vivo via `vercel dev`** (Rampa, outubro/2026): 6.02.03 R$20.862,91, 3.01.02 R$0,00
  (nenhum título caiu em "Despesas Financeiras" ainda em produção — grupo existe, só não tem
  lançamento), Valor Amortizado = R$20.862,91 (= todo o 6.02.03, já que juros está zerado agora),
  Resultado com Amortizações = Resultado do Período (R$−24.648,28 Real) − R$20.862,91. Fora do DRE:
  6.01 zerado, 6.02 R$20.862,91 com 3 subcategorias (inclui "6.02.03 Parcelas..."), lupa abriu o
  drill-down normal mostrando os títulos reais (BMP, Secretaria da Fazenda do RS — parcelamento de
  ICMS, Itaú). TF também testado: `gruposForaDre` mostra corretamente "5.02.03 Parcelas..." (texto
  próprio da TF) dentro do mesmo `codigo_grupo` "6.02".

### Contas recategorizadas na Olist ficavam presas na categoria antiga (achado e corrigido, 2026-12-17)
Rafael mudou na Olist a categoria de várias contas da TF (de "2.05.09 Material de escritório e
consumo" pra "4.02.01 Materiais usados em serviços"), e o DRE continuou mostrando em 2.05.09. Causa:
no loop de contas a pagar (`filaPagar`), um título cuja categoria cai num grupo que esse caminho não
grava (grupo `regime='manual'` como era o 4.02, grupo 4.01 que vem de nota×custo, ou categoria
`forca_manual`) não entrava em nenhum ramo — nem gravava a categoria nova nem apagava a linha antiga
(mesmo padrão de "upsert nunca apaga"). E título que JÁ nascia em 4.02 nunca entrava no DRE.
- **Corrigido**: esses casos agora chamam `excluirMensal` (tira a linha antiga). E, decisão do Rafael,
  o grupo 4.02 passou a `regime='caixa'`, `fonte_tiny='contas_pagar'` (migration
  `plano_contas_4_02_caixa_contas_pagar`) — conta paga em 4.02 entra no DRE pelo mês do pagamento.
- Outubro e novembro da TF reprocessados com `mesFechamento` pra puxar tudo (inclusive as contas que
  sempre estiveram em 4.02 e nunca tinham entrado).

### Despesa paga lançada depois na Tiny nunca aparecia + `ultima_tentativa_em` congelado há dias (achado e corrigido, 2026-11-26)
Rafael reportou: 3 despesas da TF de outubro (OLIST - CONTA DIGITAL "TF - DÉBITO DE TITULOS"
R$10,66; STONE PAGAMENTOS S.A "TF - TAXAS ADMINISTRATIVAS..." R$71,51 e R$800,99 — grupo `2.02.01`,
todas pagas e com "Pago em" 31/10/2026 na própria Tiny) não apareciam em lugar nenhum do DRE da TF.

**Causa raiz #1 (a que explica a ausência em si)**: o sync diário (`executarSyncDiario`) só
reconsulta a LISTAGEM de contas a pagar (`listarIdsContasPagar`) no momento em que um ciclo é
CRIADO — ciclos grandes (TF, ~1150 títulos) levam mais de uma chamada pra terminar (checkpoint em
`financeiro_sync_status.pendentes`), e enquanto o ciclo está "retomando" a lista de ids fica
travada na fotografia do momento em que ele começou. Um título lançado na Tiny DEPOIS dessa
fotografia (comum pra títulos de conciliação automática como "OLIST CONTA DIGITAL"/Stone, que
entram na Tiny com atraso em relação à data real do pagamento) nunca era nem avaliado até o ciclo
inteiro terminar (ou travar por 36h) e um novo começar do zero — o que, pro volume da TF, podia
levar dias. Confirmado ao vivo: um teste isolado (fora do loop do sync) buscou o id 405468880
numa listagem fresca de contas a pagar da TF e seu detalhe bateu exatamente com a 1ª despesa
reportada (OLIST - CONTA DIGITAL, R$10,66, vencimento e "Pago em" 31/10/2026) — confirma que o
título existe e cai na janela certa, só nunca tinha sido nem buscado de novo.

- **Corrigido**: `executarSyncDiario` agora faz um "catch-up" de contas a pagar — sempre que a
  fila de pagar já estiver vazia (fase terminada nessa execução, ou já tinha terminado antes e
  essa chamada só está cuidando do CMV), reconsulta só a LISTAGEM (barata, paginada, sem detalhe
  por título) na mesma janela usada na criação do ciclo (persistida em
  `status.pendentes.periodosPagar`, pra não depender de recalcular "hoje" num call que resume
  dias depois) e compara contra todo id já visto neste ciclo
  (`status.pendentes.idsVistosPagar`) — só os genuinamente novos entram na fila de pagar de novo.
  Ciclo que já estava em andamento ANTES desse fix (sem esses dois campos ainda) cai num
  fallback seguro: reprocessa a fila de pagar inteira uma vez (upsert idempotente, só custa
  chamadas extra à Tiny) e a partir daí passa a usar o checkpoint normalmente.

**Causa raiz #2 (separada, achada investigando a #1 — mais grave)**: `salvarStatusSync`
(`financeiro.js`) e `salvarStatus` (`estoque-sync-diario.js`) sempre mandavam o objeto `status`
INTEIRO (`JSON.stringify(status)`) num PATCH a cada checkpoint — e esse objeto, numa execução que
RETOMA um ciclo (não cria um novo), vem de `lerStatusSync`/`lerStatus` lido no INÍCIO da execução,
ANTES de `marcarTentativaSync`/`marcarTentativa` atualizar `ultima_tentativa_em` pra agora (essa
função grava via PATCH parcial próprio, separado). Resultado: todo checkpoint desse tipo de
execução reenviava o valor VELHO de `ultima_tentativa_em` (capturado na leitura inicial) e
sobrescrevia o timestamp fresco de volta. Isso congelava `ultima_tentativa_em` no instante do
primeiro "resume" de um ciclo pra sempre — e como `TRAVADO_APOS_MS` (36h) é calculado a partir
desse campo (decisão deliberada de 2026-11-19, pra não confundir "ciclo grande ainda rodando" com
"travado" — ver "Catálogo grande não termina em 1 chamada" acima), o relógio de travamento passava
a contar a partir desse instante CONGELADO, não da última atividade real. Achado ao vivo
(2026-11-26, ~21h UTC): tanto o ciclo da TF (iniciado 2026-11-25 08:47) quanto o da Rampa
(iniciado 2026-11-25 08:17) estavam com `ultima_tentativa_em` parado no exato minuto em que cada
um tinha RETOMADO por volta daquele horário — ou seja, mesmo com o cron chamando a função todo
dia sem parar, o relógio nunca avançava, e ~36h depois do primeiro resume o ciclo era descartado e
reiniciado do zero sozinho (confirmado: meu teste manual da TF, ao reconsultar o status, disparou
exatamente esse reset — "execução nova" em vez de "retomando" — porque já tinham passado as 36h
desde aquele instante congelado). Pro volume da TF/Rampa, isso significava reiniciar catálogos
grandes do zero a cada ~1,5 dia, descartando progresso real (CMV, que é a fase mais lenta) repetidas
vezes — o mesmo tipo de bug que o fix de 2026-11-19 tentou resolver, só que reintroduzido de outro
jeito.
- **Corrigido**: as duas funções (`salvarStatusSync`/`salvarStatus`) agora excluem
  `ultima_tentativa_em` do payload antes de mandar o PATCH (`const { ultima_tentativa_em, ...resto
  } = status`) — esse campo é escrito exclusivamente por `marcarTentativaSync`/`marcarTentativa`,
  nunca pelo objeto de status geral. `ultimo_erro` continua sendo enviado normalmente pelos dois
  caminhos (é legítimo: a criação de um ciclo novo limpa esse campo de propósito).
- **Testado ao vivo**: depois do fix, uma chamada que RETOMOU o ciclo da TF (`retomando: 0 receber
  + 394 pagar + 290 cmv pendentes`) processou um checkpoint de pagar (541/1207) e
  `financeiro_sync_status.ultima_tentativa_em` ficou com o horário exato dessa chamada
  (`2026-11-26 21:21:24`), não revertido pro valor velho de 2026-11-25 — confirma que o
  checkpoint já não clobbera mais o timestamp.
- **Lição**: um PATCH que reenvia um objeto inteiro lido no início de uma execução sobrescreve
  qualquer campo que uma função SEPARADA, DENTRO DA MESMA execução, já tenha atualizado via PATCH
  parcial próprio — mesmo que a ordem das chamadas pareça "a de agora vem depois". Um campo com
  dono único (aqui, `ultima_tentativa_em` pertence só a `marcarTentativaSync`) nunca deveria viajar
  dentro do payload de outra função que lê-e-regrava o resto do estado.

### Catch-up de pagar também revisita título já processado (categoria pode ter mudado na Tiny) — 2026-11-26
Mesmo dia da correção acima, Rafael reportou outro caso real: um título da Rampa (HENRIQUE DE
OLIVEIRA MEDINA, R$846,00, "TIMBERS - Infra e instalação dos ares obra Fabrique...") continuava
preso na categoria antiga (`2.05.02 Limpeza e conservação`) no DRE, mesmo depois de ele ter
reclassificado esse título na própria Tiny pra `2.05.03 Manutenção predial`. Confirmado ao vivo
buscando o título direto na Tiny: `categoria: {id: 361455318, descricao: "2.05.03 Manutenção
predial"}` — nosso `financeiro_mensal` ainda tinha `categoria_id=361455316` (a antiga).

Causa: uma vez que um id sai da fila de pagar (processado), ele nunca é revisitado dentro do mesmo
ciclo — só um ciclo novo (fresh, com listagem+reclassificação completa) pega uma mudança de
categoria feita na Tiny depois. O catch-up de 2026-11-26 (acima) só resolvia "título novo", não
"título já visto cuja categoria mudou".

- **Corrigido**: `idsVistosPagar` deixou de ser um array simples (chave vista = nunca mais
  revisitada) e virou um mapa `chave -> quando foi enfileirado pela última vez`. No catch-up
  (roda sempre que a fila de pagar esvaziar), cada id da listagem fresca entra na fila de novo
  se: nunca foi visto (título novo, caso de 2026-11-26 mais cedo) OU já foi visto, mas há mais de
  `FRESCOR_PAGAR_MS` (5 dias). Isso faz qualquer título dentro da janela de 2 meses ser
  reprocessado pelo menos 1x a cada ~5 dias, pegando reclassificação de categoria feita na Tiny
  nesse meio-tempo — mesmo padrão de "frescor" já usado no sync de Impostos (lá, 3 dias).
  `idsVistosPagar` no formato antigo (array, do primeiro deploy deste catch-up) ou ausente (ciclo
  anterior a qualquer um dos dois fixes) cai no mesmo fallback: trata tudo como "nunca visto" uma
  vez, migrando sem precisar de passo manual.
- **Lição**: um catch-up pensado só pra "pegar o que é novo" é incompleto se o dado já visto
  também pode MUDAR depois (aqui: a categoria de um título que a Tiny deixa editar livremente a
  qualquer momento) — qualquer checkpoint "já vi isso, não preciso olhar de novo" precisa de uma
  janela de frescor, não um "visto = nunca mais revisitado" permanente.

### Verificação dos dois achados restantes do Rafael (2.02.01 e 6.02.03) — 2026-11-26/27
Depois dos fixes de catch-up/`ultima_tentativa_em` acima, Rafael reportou (mesma mensagem do caso
Henrique Medina) mais dois números pra conferir, comparando com a tela da Tiny: **2.02.01
Despesas de cobrança** zerado no DRE (devia ser R$1.470,36) e **6.02.03 Parcelas de Empréstimos**
mostrando R$20.862,91 no nosso sistema vs R$22.997,86 que ele viu na Tiny.

- **2.02.01 — confirmado corrigido.** Rodado o ciclo de Rampa até a fila de `pagar` zerar de
  verdade (catch-up incluso) e reconferido `financeiro_mensal` pra `categoria_id=361455300`
  (2.02.01, Rampa): outubro bateu **exatamente R$1.470,36** (2 títulos) — o mesmo valor que
  Rafael reportou como faltando. Era o mesmo bug já corrigido (fila de pagar só revisitada no
  "resume" antigo) — nenhuma correção nova precisou.
- **6.02.03 — explicado, mas é um limite real da própria Tiny, não um bug nosso.** Rafael mandou
  print da tela da Tiny mostrando 2 títulos a mais de outubro que o nosso DRE não tinha: `364706897`
  (R$635,00, "TIMBERS - PARCELAMENTO PIS E CONFINS MESES ABRIL/JULHO Par. 24/49") e `364706764`
  (R$1.499,95, "RAMPA - parcelamento das dívidas federais da RAMPA Par. 25/59"). Os dois existem de
  verdade (confirmado buscando direto pelo ID: categoria 6.02.03, situação paga, vencimento e
  liquidação 30/10/2026) — `20.862,91 + 635,00 + 1.499,95 = 22.997,86`, bate exatamente com o
  número do Rafael.
  - **Causa raiz: esses dois títulos (e, confirmado depois, toda a série de parcelas anteriores
    da mesma "TIMBERS - PARCELAMENTO PIS E CONFINS MESES ABRIL/JULHO" — Par. 22/49, 23/49 etc.,
    meses diferentes, IDs diferentes, não é o mesmo título reeditado) nunca aparecem em NENHUMA
    listagem de `GET /public-api/v3/contas-pagar`, não importa o filtro.** Testado ao vivo: a
    listagem por vencimento exato (só o dia 30/10, ou só o dia 30/09 pra achar a parcela de
    setembro que o Rafael mostrou existir) devolve um conjunto completo de outros títulos daquele
    mesmo dia, mas nunca inclui esses — mesmo order o `paginacao.total` batendo com a contagem real
    dos outros. Também testado com o ano inteiro e sem filtro de data nenhum: mesmo resultado,
    sempre ausentes. Só aparecem via `GET /contas-pagar/{id}` direto, sabendo o ID de antemão. Ou
    seja, não é um problema de paginação perdida, retentativa ou catch-up — é a própria busca da
    Tiny que não indexa esses registros pra consulta por critério nenhum, só por ID exato.
  - **Investigação a fundo (2026-11-27), pedida pelo Rafael**: tentei isolar o campo exato que causa
    a invisibilidade, comparando byte a byte o retorno completo da API pros 2 títulos invisíveis
    contra títulos visíveis da MESMA categoria/mesmo contato (MINISTERIO DA FAZENDA — a parcela de
    R$559,76 que aparece normal é do mesmo contato). Todos os campos batem (mesma categoria, mesmo
    `contato.id`, mesma `formaPagamento`, mesmo `ocorrencia:"U"`, mesmo `numeroDocumento:""`) —
    **a única diferença visível é o campo `data` (emissão)**: 2024-10-04/2024-09-06 nos invisíveis
    vs 2026-03-11 no visível.
    - **Hipótese "data antiga = invisível" testada e DESCARTADA**: títulos de outras séries de
      empréstimo de longo prazo (ITAU PRONAMPE Par. 27/48, id `364706665`, `data:"2024-12-31"`; BMP
      Empréstimo Estímulo, id `364706982`, `data:"2025-12-09"`) têm `data` igualmente antiga e
      **aparecem normalmente** na listagem. Não é simplesmente "título antigo = invisível".
    - **Confirmado que o problema é a SÉRIE INTEIRA, não só a parcela de outubro**: testando os IDs
      vizinhos (`364706895`/`364706897`/`364706899` pra "TIMBERS - PARCELAMENTO...", espaçados de 2
      em 2 — os ids ímpares do meio dão 404, são outro tipo de registro da Tiny, não relacionado) e
      (`364706761`/`364706764`/`364706766`/`364706768` pra "parcelamento das dívidas federais"),
      **todas as parcelas de setembro, outubro, novembro e dezembro de AMBAS as séries são
      igualmente invisíveis** em qualquer listagem — não é um problema pontual de outubro, é
      estrutural pra essas duas séries inteiras, desde sempre. As duas séries foram criadas em lote
      com `data` de 2024-10-04 e 2024-09-06 respectivamente (uma semana de diferença) — datas que
      batem com quando a Rampa deve ter formalizado essas duas renegociações de dívida federal.
    - **Conclusão**: não dá pra isolar com certeza, via API, qual campo/metadado interno da Tiny
      causa isso — comparando os campos que a API expõe, não existe nenhum que diferencie
      corretamente "visível" de "invisível" em todos os casos testados (a idade da `data` é a
      única pista, mas tem contraexemplo). É consistente com uma falha pontual de indexação no
      momento em que essas duas séries foram criadas em lote na Tiny (2024), que nunca foi
      corrigida desde então — mas isso só o suporte da Tiny, com acesso ao índice de busca interno
      deles, pode confirmar ou corrigir.
    - **Escala do problema**: como afeta a série INTEIRA (não só outubro), **toda parcela futura
      dessas duas séries (novembro, dezembro, e assim por diante até completar 49 e 59 parcelas)
      vai continuar invisível pro nosso sync todo mês**, exigindo lançamento manual recorrente até
      a Tiny corrigir (ou até as séries terminarem). Vale reportar formalmente ao suporte da Tiny
      com os IDs específicos (`364706761/764/766/768` e `364706895/897/899`) — eles têm acesso ao
      que nenhuma chamada de API nossa consegue ver.
  - **Não tem solução do nosso lado.** Como o problema é a própria indexação de busca da Tiny (não
    algo que paginação, retentativa ou catch-up resolvem), nenhum ajuste no nosso sync vai
    encontrar esses títulos sozinho — nem hoje, nem nos meses seguintes, enquanto quem lança
    continuar criando um título novo por parcela dessa mesma série (R$617,94 jul, R$624,08 ago,
    R$629,56 set, R$635,00 out — confirmado pelo Rafael que são títulos distintos, não o mesmo
    editado). **Esse gap de ~R$2.135/mês tende a se repetir todo mês**, só com valores mudando
    (juros acumulando). Única saída viável: Rafael reportar o padrão pro suporte da Tiny (parece
    bug deles), ou — enquanto isso — corrigir manualmente via lançamento em
    `financeiro_lancamentos_manuais` quando notado, mês a mês.
  - **Os 5 títulos que o DRE já mostrava (BMP, Secretaria da Fazenda do RS, Itaú, Leila Pasqualeto,
    Ministério da Fazenda PIS/COFINS R$559,76) continuam corretos** — a pergunta nunca foi se eles
    estavam errados, só que faltavam esses outros 2 que são estruturalmente invisíveis pra API.
  - **Descoberta lateral útil**: o parâmetro `categoriaId` em `GET /public-api/v3/contas-pagar`
    (listagem) **é ignorado silenciosamente** pela Tiny — testado passando categorias diferentes
    (inclusive trocada) sem o `paginacao.total` nunca mudar. A categoria de um título só existe no
    endpoint de **detalhe** (`GET /contas-pagar/{id}`), nunca na listagem — não dá pra filtrar por
    categoria sem abrir detalhe título por título (caro, ver "Rate limit Olist" acima). Diferente
    disso, o filtro por `dataVencimento`/`situacao` funciona normalmente (confirmado) — só não pega
    esses casos específicos, por outro motivo (a indexação de busca, não o parâmetro em si).
- **Lição**: existe pelo menos um conjunto de títulos reais, bem classificados, que a própria busca
  da API da Tiny não indexa — nenhuma quantidade de retentativa/paginação/catch-up do nosso lado
  resolve isso, porque o problema é anterior (a Tiny nunca devolve esses IDs numa listagem, só no
  acesso direto). Se aparecer de novo um gap pequeno e recorrente num grupo específico, vale
  suspeitar desse padrão (sobretudo se envolver "Stone Timbers" ou títulos com `data` de emissão
  muito mais antiga que o vencimento) antes de assumir que é um bug no nosso código.

#### Causa confirmada pelo suporte da Tiny: não é bug, é o limite de retenção do plano (2026-11-27)
Rafael reportou o caso no suporte da Tiny (ver chamado acima) e a resposta deles confirma a
suspeita, só que com uma causa mais simples do que "falha de indexação": **a API aplica um filtro
por tempo vinculado ao plano contratado** — título mais antigo que a janela de retenção do plano
simplesmente não aparece em NENHUMA listagem, só por busca direta por ID (que não sofre essa
restrição). Não é falha pontual de 2024, é comportamento normal e permanente do plano atual — por
isso afeta a série INTEIRA (todo título daquelas duas séries, de qualquer mês, pra sempre, enquanto
o plano não mudar). Dois caminhos que a Tiny ofereceu: contratar adicional de meses de
armazenamento / mudar de plano (decisão comercial do Rafael, não temos opinião técnica aqui), ou
continuar pela via que já usamos — ID direto.

**Processo acordado com o Rafael**: ele levanta manualmente, direto na Tiny, os títulos antigos
dessa natureza (fora da janela de retenção — não só as duas séries já achadas, qualquer título
velho pode ter o mesmo problema) e manda numa planilha com o ID de cada um; a partir disso, fazemos
um lançamento em lote em `financeiro_lancamentos_manuais` pra cada um, com o ID gravado em
`observacao` (mesmo padrão já usado nos dois lançamentos de outubro — ver "Sim, lança" acima), pra
manter rastreável. **Pra cada linha da planilha, precisamos**: empresa, ID do título na Tiny, mês/
ano (do vencimento — mesmo critério que o sync normal usaria), categoria de nível 3 (ex: "6.02.03
Parcelas de Empréstimos e Parcelamentos") e valor.
- **Enquanto o plano não mudar, isso não é um lançamento único** — toda parcela nova dessas duas
  séries, mês a mês, vai continuar fora da janela de retenção assim que for criada (criada em 2024,
  já nasce "velha" pros padrões do plano atual) — então o mesmo processo (Rafael identifica o ID,
  manda, lançamos manual) precisa se repetir todo mês até as séries terminarem (faltam ~25 e ~34
  parcelas, respectivamente) ou o plano ser ampliado.
- **Concluído (2026-11-27)**: Rafael exportou da própria Tiny (tela de Contas a Pagar, não a API —
  essa tela não sofre a mesma restrição) a lista completa das duas séries, todas as 71 parcelas
  (passado e futuro, até a 49ª e a 59ª), em `.xls`. Conferido contra `financeiro_mensal`: nenhuma
  das 71 estava lá — como o módulo financeiro só existe desde 2026-11-20 e sempre reprocessou só
  "mês atual + anterior" (hoje: out+nov/2026), nenhum mês anterior a outubro/2026 chegou a ser
  processado por este sistema (não é regressão, é escopo de sempre). Das 71, 2 (out/2026,
  R$635,00 e R$1.499,95) já tinham sido lançadas manualmente antes (ver "Sim, lança" acima); as
  outras **59** (nov/2026 até ago/2029) foram lançadas em lote em `financeiro_lancamentos_manuais`
  nesta mesma sessão — `categoria_id=364700217` (6.02.03), ID do título Tiny de cada uma gravado em
  `observacao`. Testado ao vivo: `amortizacao.linha6023` de novembro/2026 passou a refletir os dois
  novos valores daquele mês (R$640,38 + R$1.512,57) somados ao resto. **Com isso, o problema deixa
  de ser recorrente mês a mês** — a tabela já tem a parcela certa pronta pra quando cada mês futuro
  virar "mês atual" na janela de 2 meses do sync, sem precisar repetir o processo manualmente.
- Isso substitui a hipótese anterior ("falha pontual de indexação em 2024") — mantida acima só como
  registro de como a investigação chegou até aqui, mas a explicação oficial da Tiny é a válida.

**Confirmado com o painel "Consulta de dados" da Tiny (2026-11-27)**: Rafael mandou print do painel
de plano — `Período: 24 meses`, `Consulta disponível desde: 28/11/2024`. Bate EXATAMENTE com todo
ponto de dado já levantado: os títulos invisíveis das duas séries (`data` 2024-09-06/2024-10-04,
ambas ANTES de 28/11/2024) ficam de fora; os títulos visíveis usados como contraexemplo (ITAU
PRONAMPE `data` 2024-12-31, BMP `data` 2025-12-09, ambas DEPOIS de 28/11/2024) ficam dentro. A regra
real é simples: **título com `data` (emissão) anterior ao corte do plano nunca aparece em nenhuma
listagem, só por ID direto** — não é a `dataVencimento` que importa pra essa restrição, é a `data`.
- **É uma janela ROLANDO, não uma data fixa** — `28/11/2024` é quase exatamente "hoje (27/11/2026)
  menos 24 meses", então o corte avança junto com o calendário. **Consequência**: títulos que hoje
  ainda aparecem normalmente (como o ITAU PRONAMPE, `data` 2024-12-31) vão ficar invisíveis também,
  assim que o corte passar dessa data — em poucas semanas, nesse caso. Isso significa que o
  problema não fica restrito às duas séries já achadas: **qualquer título antigo de pagamento
  longo (financiamento, parcelamento) vai eventualmente cair fora da janela conforme o tempo passa**,
  não só esses dois casos pontuais.
- **Processo final acordado com o Rafael (2026-11-27)**: como ele já tem TODAS as parcelas dessas
  duas séries cadastradas como título na própria Tiny (passado e futuro, até a parcela final — 49ª e
  59ª), ele vai levantar e mandar a lista INTEIRA (não só o histórico já vencido), com ID de cada
  parcela. Lançamos tudo de uma vez em `financeiro_lancamentos_manuais` (mês/ano pelo vencimento,
  categoria 6.02.03, ID na `observacao`) — isso cobre o mês corrente E os futuros automaticamente,
  sem precisar repetir o processo todo mês (a linha já existe na tabela quando o mês chegar).
  **Risco a lembrar se o plano da Tiny for ampliado no futuro**: se a janela de retenção crescer e
  esses títulos voltarem a aparecer na listagem, o sync normal (`filaPagar`) vai tentar gravá-los de
  novo em `financeiro_mensal` — duplicando com o lançamento manual que já existe. Nesse caso,
  lembrar de apagar os lançamentos manuais equivalentes (mesmo padrão de "caminho novo não desliga o
  antigo" já documentado no item 9 de "Erros conhecidos").

#### Parcelas lançadas à mão passam a se atualizar sozinhas pela Olist (2026-12-17)
Rafael perguntou se mudar valor/pagamento de uma parcela na Olist atualizava o DRE — não atualizava
(eram cópias estáticas de 27/11; a parcela de dez/2026 já tinha mudado na Olist: R$1.179,58 → R$1.524,01
e R$503,05 → R$645,26). Como a API devolve esses títulos normalmente **pelo id direto** (só não lista),
dá pra manter igual à Olist:
- `financeiro_lancamentos_manuais` ganhou `titulo_tiny_id` (bigint, único por empresa quando
  preenchido — preenchido a partir do "Título Tiny N" da observação), `sincronizado_em` e `sync_erro`.
- `?acao=parcelas-sync&empresa=` (`api/financeiro.js`, cron diário 08:40 UTC, só Rampa — a TF não tem
  nenhum): relê cada título pelo id (`obterDetalheContaPagar`, com retentativa) e grava valor, ano/mês e
  categoria. **Regra pedida pelo Rafael**: pago (`dataLiquidacao` preenchida) → mês do pagamento e
  `valorPago`; em aberto → mês do vencimento e `valor` do título (mesmo regime de caixa das outras
  despesas). Categoria só muda se a da Olist estiver mapeada em `financeiro_categorias`. Título
  cancelado ou sem data/valor → não mexe no lançamento, grava `sync_erro`.
- Na tela (modal de Lançamento Manual) esses lançamentos têm o selo "🔄 Olist" (vermelho "⚠ Olist" se
  a última atualização deu erro) — **editar à mão é desfeito no dia seguinte**; a correção é na Olist.
- Primeira rodada (local, contra produção): 61 conferidos, 2 alterados (as parcelas de dez/2026), 0 erros.

#### Bug: lançamento manual com categoria real nunca passava por `resolverLeaf` — ficava preso como "Lançamento manual" genérico (achado e corrigido, 2026-11-27)
Depois de lançar os dois títulos acima (R$635,00 e R$1.499,95, `codigo_grupo='6.02'`,
`categoria_id=364700217` → "6.02.03 Parcelas de Empréstimos e Parcelamentos") em
`financeiro_lancamentos_manuais`, Rafael reportou dois sintomas na tela: (1) os R$2.134,95 continuavam
aparecendo na tabela "Lançamentos fora do DRE (conferência)" — exatamente a leaf que devia estar
escondida de lá desde 2026-11-26 (ver "Duas tabelas novas abaixo do DRE" acima) — e (2) não apareciam
na tabela "Resultado com Amortizações" (Valor Amortizado continuava R$20.862,91, sem os R$2.134,95).

Causa: o loop que soma `linhasManuais` em `montarDRE` (`api/financeiro.js`) nunca chamava
`resolverLeaf` — usava direto `l.subitem || "Lançamento manual"`, ignorando `categoria_id` por
completo (diferente de todo outro loop da função, que sempre resolve via `resolverLeaf`, priorizando
`categoria_id` sobre `subitem`). Como os dois lançamentos foram inseridos com `subitem=null` e só
`categoria_id` preenchido, caíam sempre no rótulo genérico "Lançamento manual" — que não bate com o
`REGEX_LEAF_PARCELAS_EMPRESTIMO` usado tanto pra tirar essa leaf de "Fora do DRE" (e do seu total)
quanto pra somá-la em "Resultado com Amortizações" (`somarLeafsPorTexto`). Resultado: o lançamento
manual aparecia exatamente onde não devia (fora do DRE) e ficava ausente de onde devia aparecer
(Amortização) — o oposto do comportamento de um título real da mesma categoria.

**Corrigido**: o loop agora chama `resolverLeaf(l, categoriasPorEmpresa)` como todo o resto da
função — com um ajuste só pro fallback final: quando `resolverLeaf` devolve "Sem subcategoria"
(nenhum `categoria_id` válido e nenhum `subitem`), usa "Lançamento manual" em vez disso, pra manter
o rótulo que lançamento sem categoria real sempre teve (provisão/ajuste genérico).

Testado ao vivo via `vercel dev` local contra o Supabase/Tiny de produção (`acao=dre&ano=2026&mes=10&
empresa=rampa`, sem nenhuma escrita): `amortizacao.linha6023`/`valorAmortizado` passaram a
**R$22.997,86** (exatamente o número do Olist que o Rafael reportou), e `gruposForaDre` pro grupo
"6.02" não mostra mais nenhuma leaf "Parcelas de Empréstimos..." nem conta os R$2.134,95 no total
(sobrou só `6.02.02 Saídas de Caixa Diversas`, R$3.000,00 — um lançamento manual não relacionado).

**Lição**: qualquer novo caminho de soma dentro de `montarDRE` precisa passar pelo mesmo
`resolverLeaf` que os outros — um caminho que resolve o leaf "na mão", mesmo que pareça inofensivo
(era só um fallback de texto), fica invisível pros filtros/agregações baseados em texto de leaf
(regex de "fora do DRE", soma de amortização) que dependem de todo mundo gerar o MESMO rótulo pra
mesma categoria.

### Modal de Lançamento Manual: categoria agora é do nível 3, não do nível 2 (pedido do Rafael, 2026-11-26)
Até aqui, "+ Lançamento Manual" só deixava escolher o GRUPO (nível 2, ex: "2.05 Despesas de
Infra-estrutura") e digitar um "Subitem" livre opcional — mesmo a tabela `financeiro_lancamentos_
manuais` já tendo uma coluna `categoria_id` (FK pra uma categoria real da Tiny) que `resolverLeaf`
já priorizava sobre `subitem` no backend, nunca exposta nessa tela. Rafael pediu: "aqui temos que
ter a escolha da categoria no terceiro nivel, nao no segundo" — mesma régua já aplicada ao select
de categoria de destino do intercompany (2026-11-24).

- **Frontend only** — nenhuma mudança de backend precisou (o campo e a prioridade em
  `resolverLeaf` já existiam). O select `mf-grupo` (nível 2) + input `mf-subitem` viraram um único
  select `mf-categoria` (nível 3, agrupado por `<optgroup>` nível 2, mesma fonte —
  `categoriasPorEmpresaFin`/`carregarCategoriasDestino`, já cacheada por empresa pro modal de
  intercompany, reaproveitada aqui) — valor da option é o `categoria_id` direto (mais simples que
  o texto usado no intercompany, já que aqui a tabela tem a FK pronta). Grupo com `regime='manual'`
  continua marcado com ⚠ no `<optgroup>`, mesmo aviso de antes. Trocar a empresa do modal
  (`mf-empresa`) recarrega a lista de categorias certa (números diferem entre Rampa/TF).
- Tabela de lançamentos já salvos: coluna "Subitem" virou "Categoria" (`descricaoCategoriaFin`,
  mesma prioridade categoria_id→subitem do `resolverLeaf` do backend, só que no cliente — cobre
  lançamento antigo salvo só com subitem, que continua aparecendo igual antes).
- **Testado ao vivo** (`vercel dev`, sessão simulada): criado um lançamento de teste em
  "2.05.03 Manutenção predial" (categoria_id 361455318) — gravou `codigo_grupo="2.05"` e
  `categoria_id=361455318` corretos, apareceu na tabela com o rótulo certo, reabriu pra edição com
  a categoria pré-selecionada — removido depois (era só teste).

### CMV (grupo 4.01) passa a descontar devolução de venda — renomeado "Custo da Mercadoria Vendida (CMV)" (2026-11-27)
Pedido do Rafael: devolução de venda (nota de entrada, tipoNota=E) nunca tinha sido descontada do
CMV real do DRE desde que ele foi criado (2026-11-21) — só a receita (1.01.04) descontava. O grupo
4.01 (antes "Estoques", com categorias antigas da Tiny "Compras de mercadoria"/"(-) Devoluções de
compras de mercadoria" nunca usadas desde que o CMV passou a vir de nota×custo) foi renomeado pra
**"Custo da Mercadoria Vendida (CMV)"**, com 2 subgrupos sintéticos (`resolverLeaf`, nunca mais lê
categoria real da Tiny pra esse grupo): **Vendas** (`titulo_tipo='cmv'`, igual antes) e
**Devoluções** (`titulo_tipo='cmv_devolucao'`, NOVO, valor sempre negativo) — a soma dos dois é o
CMV final. `financeiro_mensal_titulo_tipo_check` ganhou `'cmv_devolucao'` (migration aplicada).

- **Exigência explícita do Rafael**: "as vendas/devoluções/produtos que constam no CMV deve bater
  com o que consta nas receitas" — por isso a fila de notas do CMV deixou de vir de uma listagem
  própria contra a Olist (`listarNotasFiscaisV2(tokenV2,"S",...)`, que trazia qualquer nota de
  saída do período — **incluindo devolução de COMPRA por engano** (também tipoNota=S) **e nunca
  olhando devolução de VENDA** (tipoNota=E, por isso nunca descontava) — e passou a vir da MESMA
  fonte já auditada que alimenta a receita: `relatorio_cache` (`tipo='produto'` = mesma base de
  1.01.01, `tipo='devolucao'` = mesma base de 1.01.04). Puro Supabase, sem chamada à Olist nessa
  etapa. **Troca de fonte limpa o que a fonte antiga tinha gravado**: a cada período reprocessado,
  um `DELETE` em `financeiro_mensal` (`titulo_tipo in (cmv,cmv_devolucao)`) roda antes de
  reenfileirar — mesmo cuidado de sempre ("upsert nunca apaga").
- **Validado ao vivo, parità exata com a receita** (Rampa, via `vercel dev` local): depois de um
  ciclo completo (forçado do zero, `em_andamento=false`), outubro e novembro batem 157/157 e
  138/138 — toda nota de `nf_produto` (receita) tem exatamente uma linha `cmv` correspondente, e
  vice-versa, nos dois sentidos. Devolução gravada corretamente negativa (R$-1.879,38 out,
  R$-184,50 nov — o primeiro valor é exatamente a estimativa feita na investigação do gap do CMV
  Paralelo, ver "CMV Paralelo" acima). Tela confirmada: "4.01 Custo da Mercadoria Vendida (CMV)"
  expande em "Vendas" (R$358.163,21) e "Devoluções" (-R$1.879,38), somando R$356.283,83.

#### Bug achado no mesmo teste: `upsertMensal` nunca checava status HTTP → lote inteiro podia falhar em silêncio, sem erro, sem retentativa (corrigido, 2026-11-27)
Rodando o ciclo completo pra validar a parità acima, 27 notas (10 de outubro, 17 de novembro —
R$73.682,24 em valor de venda) que tinham `nf_produto` (receita) gravado nunca apareceram como
`cmv` — sem nenhuma linha de erro no log, sem nenhuma retentativa. Investigado a fundo: a consulta
de notas (`listarRelatorioCache`) estava certa (reconfirmado rodando a mesma query isolada — as 27
notas vêm normalmente), e o processamento das notas individualmente também (nenhum erro de rede
registrado). A causa real: `upsertMensal` (função que grava QUALQUER linha em `financeiro_mensal`
— usada pelo CMV, pela receita por NF e por `salvarLote()` do loop de contas a pagar) fazia o POST
pro Supabase e **nunca checava `r.status`** — mesmo padrão de "escrita que nunca falha visivelmente
porque ninguém checou a resposta" já documentado várias vezes neste arquivo (ver "Erros conhecidos"
nº 7, 10, 11), só que nesta função específica, usada por TODO o módulo financeiro, nunca tinha sido
corrigido.
- **Corrigido**: `upsertMensal` agora lança erro se `r.status >= 300`. Efeito: uma falha de
  gravação agora propaga pro `catch` que já existe em `executarSyncDiario` (grava `ultimo_erro`,
  loga "erro fatal") **sem** ter avançado `status.pendentes` pra aquele checkpoint — então o item
  continua na fila e é reprocessado automaticamente na próxima chamada, em vez de desaparecer pra
  sempre sem deixar rastro. Isso vale pra qualquer escrita por `upsertMensal`, não só CMV.
- **As 27 notas órfãs foram reprocessadas manualmente** (script isolado, reaproveitando a mesma
  lógica de `calcularCmvNota`/custo congelado — nenhuma mudou de mês, já estavam dentro da janela
  de 2 meses): todas as 27 gravadas com sucesso, parità final 157/157 (out) e 138/138 (nov)
  confirmada depois.
- **Causa raiz do próprio upsert ter falhado nessas 27 nunca foi identificada** (não havia nada de
  especial nessas notas — nem duplicidade de chave, nem dado fora do padrão) — mais provável é
  alguma instabilidade transitória do lado do Supabase durante um teste que fez centenas de
  chamadas em sequência, mas sem o `r.status` sendo checado antes, não havia como saber.
- **Lição**: `upsertMensal` é usada em pelo menos 3 fluxos diferentes do módulo financeiro (CMV,
  receita por NF, contas a pagar) — um bug nela afeta todos ao mesmo tempo, silenciosamente. Função
  compartilhada de escrita merece a MESMA disciplina de checar status que já existe nas funções de
  leitura paginada (`buscarPaginaComRetentativa`) — não dá pra assumir que só porque é "só gravar
  no nosso próprio banco" (em vez de bater na Olist) a escrita não precisa da mesma checagem.

#### Bug achado fechando setembro: `lote` compartilhado entre pagar e CMV sem flush gerava upsert com chaves misturadas (corrigido, 2026-11-28)
`lote`/`processadosDesdeCheckpoint` (em `executarSyncDiario`) são compartilhados pelas fases de
pagar e CMV — se a fila de pagar esvaziasse exatamente no meio de um checkpoint (menos de 20
itens desde o último `salvarLote()`), esses itens heterogêneos ficavam presos em `lote` até a
fase de CMV começar a empilhar objetos de formato diferente (cmv tem `intercompany`, não tem
`data_pagamento`/`historico`; pagar é o oposto) — o primeiro `salvarLote()` da fase de CMV
tentava gravar um lote com chaves inconsistentes entre os itens, e o PostgREST rejeitava o
upsert inteiro com `PGRST102 "All object keys must match"`, numa retentativa infinita (o erro
nunca muda o estado, só volta a acontecer). Achado ao vivo fechando setembro/2026 da Rampa
(2026-11-28): a fila de pagar, menor que a do cron normal de 2 meses, esvaziou sozinha dentro
do mesmo orçamento de tempo — algo que o cron normal nunca tinha disparado (volume grande o
bastante pra sempre estourar o orçamento antes de a fila de pagar zerar na mesma chamada).
**Corrigido**: `await salvarLote()` explícito logo antes do `while` da fase de CMV, garantindo
que `lote` sempre começa vazio pra ela, não importa como a fase de pagar terminou. Mesma
categoria de bug de sempre (estado carregado entre fases que deveriam ser independentes) — ver
"Erros conhecidos" no fim deste arquivo.

### Fechamento manual de um mês fora da janela (`mesFechamento`) — 2026-11-28
Pedido do Rafael: reabrir/fechar um mês que já saiu da janela normal de 2 meses (ex: setembro,
que só foi "mês anterior" muito antes de todas as correções de novembro — receita por NF, CMV
com devolução, intercompany nível 3, etc.) — sem mexer no processamento automático do mês
corrente. `executarSyncDiario` (`api/financeiro.js`) aceita `?mesFechamento=YYYY-MM` (só POST,
nunca chamado por cron nem pelo frontend): substitui inteiramente `mesAtual`/`mesAnterior` por
esse único mês, tratado como **sempre fechado** (custo do CMV sempre congelado — mesma lógica
de `obterCustoProduto`, só que aplicada ao único período), e usa uma chave própria de
checkpoint em `financeiro_sync_status` (`<empresa>_fechamento_<mes>`, nunca a mesma linha do
cron diário — senão os dois brigariam pelo mesmo checkpoint). `lerStatusSync`/
`salvarStatusSync`/`marcarTentativaSync`/`criarStatusSync` ganharam um parâmetro opcional
`chave` pra isso (default: a própria `empresa`, sem mudança de comportamento quando ausente).
Mesma retentativa/checkpoint/paginação de sempre — só roda mais de uma chamada se o mês tiver
volume suficiente pra estourar `ORCAMENTO_TOTAL_MS`.

### Setembro não batia entre Relatório de Vendas e DRE — 2 bugs reais achados rodando o primeiro `mesFechamento` de verdade (2026-12-02)
Rafael reportou: total de vendas de setembro não bate entre Relatório de Vendas e DRE. Comparando
`relatorio_cache` (produto) contra `financeiro_mensal` (`nf_produto`) pra Rampa/setembro: 160
notas no relatório vs. 143 no DRE, R$560.071,10 vs. R$477.229,11 — a causa raiz era a esperada e
já documentada (congelamento): setembro ficou "mês anterior" muito antes de todas as correções de
novembro (receita por NF, CMV com devolução) e de todas as correções de hoje mesmo (backfill dos
10 pedidos de representação, remoção da NF 013282 cancelada — ver seção de Relatório de Vendas) —
nunca foi reprocessado depois disso. TF batia perfeitamente (184/184), confirmando que o problema
era só o congelamento da Rampa, não um bug novo.

Rodado `?acao=sync-diario&empresa=rampa&mesFechamento=2026-09` (local, via `vercel dev`, mesmo
Supabase de produção) pra reabrir o mês — e isso expôs dois bugs reais no próprio mecanismo,
nunca exercitados de verdade até hoje porque nenhum ciclo anterior tinha demorado tantas chamadas
pra terminar:

1. **Checkpoint final de toda chamada incompleta apagava `periodosPagar`/`idsVistosPagar`,
   fazendo o catch-up de contas a pagar reprocessar a janela inteira pra sempre, sem nunca
   convergir.** `status.pendentes = { receita: filaReceita, pagar: filaPagar, cmv: filaCmv }`
   (no fim de cada chamada que não termina) **substituía** o objeto `pendentes` inteiro, em vez
   de atualizar só essas 3 chaves — descartando `periodosPagar`/`idsVistosPagar`, escritos pelo
   catch-up (ver "Catch-up de pagar também revisita título já processado", 2026-11-26). Na
   chamada seguinte, `idsVistosPagar` vinha `undefined` → todo título de contas a pagar virava
   "nunca visto" de novo → toda vez que a fila de pagar esvaziava dentro de uma chamada, o
   catch-up reenfileirava a janela de vencimento inteira (~300-400 títulos) outra vez. Visto ao
   vivo: o total do ciclo (`status.total`) ficou subindo a cada 2-3 chamadas (836 → 1270 → 1704)
   em vez de só o `processados` avançar — um ciclo que nunca terminaria sozinho. **Esse bug não é
   exclusivo do `mesFechamento`** — o mesmo código roda no cron diário normal (Rampa/TF, 2 meses),
   só nunca tinha sido pego porque ciclos normais historicamente terminavam antes da fila de pagar
   esvaziar MAIS DE UMA VEZ dentro do mesmo ciclo; um volume maior (ou um rate-limit que force
   várias chamadas) dispara o mesmo problema ali também. **Corrigido**: a atualização final agora
   só sobrescreve `status.pendentes.receita`/`.pagar`/`.cmv`, nunca o objeto inteiro.
2. **`sincronizarReceitaPorNotasFiscais` nunca apagava `nf_produto`/`nf_servico`/`devolucao`
   antigos antes de regravar — só o bloco de CMV, mais abaixo no mesmo arquivo, já fazia esse
   DELETE.** Uma NF que foi contada numa execução anterior e depois removida de `relatorio_cache`
   (cancelada, ou excluída por uma regra nova — ver NF 013377/natureza de garantia abaixo) ficava
   órfã pra sempre em `financeiro_mensal`, inflando a receita (mesmo "upsert nunca apaga" de
   sempre, catalogado nos "Erros conhecidos" nº 6/9/11). Achado ao vivo: 3 notas órfãs em
   setembro/Rampa (013282 cancelada R$6.080,00; uma outra nota inválida R$2.040,00; e a NF 013377
   de garantia, R$0,12 — mais um `cmv` órfão de R$911,28 pra essa última, já que ela tinha entrado
   na fila de CMV antes de ser excluída do cache) somando R$8.120,12 de receita e R$911,28 de CMV
   a mais que não deveriam estar lá. **Corrigido**: a função agora faz
   `DELETE ... titulo_tipo in (nf_produto,nf_servico,devolucao)` por período, antes de ler
   `relatorio_cache` e regravar — mesmo padrão que o bloco de CMV já usava. As 3 linhas órfãs (+ o
   `cmv` órfão) que já existiam em produção foram apagadas manualmente via SQL.
- **Setembro/Rampa validado depois dos dois fixes + reconciliação manual**: `nf_produto`
  159/R$560.070,98 e `cmv` 159/R$414.155,30 batendo exatamente com `relatorio_cache` (159 notas de
  produto, mesmo total) — `devolucao`/`cmv_devolucao` e `nf_servico` já batiam antes, sem mudança.
- **Lição**: o mesmo catálogo de padrões recorrentes deste arquivo ("upsert nunca apaga" e
  "checkpoint que perde estado entre chamadas") apareceu de novo, em dois lugares diferentes do
  mesmo módulo, só nunca tinha sido exercitado por um ciclo longo o bastante (`mesFechamento` foi
  o primeiro uso real do mecanismo pra um mês com volume suficiente pra precisar de muitas
  chamadas) — qualquer mecanismo de checkpoint/limpeza-antes-de-regravar só está de fato testado
  quando alguém roda um caso grande o bastante pra expor a borda.

### Vendedor da NF ≠ vendedor do pedido de origem (2 casos em 167, novembro/Rampa) + correção manual de vendedor nunca valia pra nota já cacheada (2026-12-02)
Rafael reportou que as notas 013631 e 013714 apareciam no relatório com vendedor "Rafael Vellinho",
mas na Tiny estavam pra outra pessoa. Investigado ao vivo: o campo `nome_vendedor` da própria NF
(`nota.fiscal.obter.php`) realmente diz "Rafael Vellinho" nas duas — só que o **pedido de venda**
que originou cada NF (referenciado no `obs` como "Nº Pedido: 1241"/"1249") tem outro vendedor
("Viviane Chaves"/"Fabiana Pereira", confirmados via `pedidos.pesquisa.php`). Ou seja, a
inconsistência é da própria Tiny/integração Mercos (a NF nasceu com um vendedor diferente do
pedido que a gerou) — não um bug do nosso sync, que só reflete fielmente o que a NF diz.

- **Auditoria de escala**: conferidas as 167 notas de produto de novembro/Rampa (script isolado,
  fora do repo, 2 chamadas por nota: abre a NF pra achar o "Nº Pedido" no `obs`, busca o pedido
  pelo número pra pegar o vendedor real) — só essas 2 tinham divergência; as outras 165 batem
  exatamente. Não é um problema sistêmico, foi pontual nessas duas.
- **Problema real, maior que as 2 notas**: a Olist **não deixa editar o vendedor de uma NF já
  emitida** — a única correção possível é manual, pela tela de Alterações do próprio app
  (`alteracoes_relatorio`, lida por `buscarAlteracoes`). Mas essa correção só era aplicada quando a
  nota ainda não estava cacheada (`idsFaltantes`, catch-up) — pra uma nota JÁ em cache (caso comum,
  já que o Rafael só vai notar o erro depois de a nota já ter sido sincronizada normalmente), o id
  continua "válido" na Olist (nunca vira `idFicticio`) e já "está no cache" (nunca entra em
  `idsFaltantes`) — então nenhum dos dois mecanismos de revalidação tocava nela, e a correção
  cadastrada na tela de Alterações nunca tinha efeito nenhum. Mesma categoria do bug já corrigido
  pra `data_prevista` de pedido (ver "2 bugs reais no catch-up de idsFaltantes" acima), só que pra
  vendedor de nota em vez de data de pedido.
- **Corrigido em `revalidarNotas`/`revalidarNotasServico`** (`api/_lib/relatorio-coleta.js`): a
  cada revalidação, além de remover ficticío e repor faltante, agora também relê toda linha já
  cacheada do período e, se houver uma correção manual (`alteracoes_relatorio`) com vendedor
  diferente do que está salvo, faz um PATCH parcial (`corrigirVendedorCache`, nunca um upsert de
  linha inteira — apagaria `cliente_cnpj`/`codigo`/`razao_social`) atualizando `vendedor` +
  `responsavel` (e `data`, se também houver override de data de emissão). Dessa forma, cadastrar a
  correção na tela de Alterações agora tem efeito mesmo numa nota que já foi sincronizada há tempo
  — na próxima rodada do cron (ou revalidação), o cache se corrige sozinho.
- **Ação do Rafael**: cadastrar as duas correções na tela de Alterações (013631 → Viviane Chaves;
  013714 → Fabiana Pereira) — o próximo sync aplica sozinho, sem precisar de SQL manual.

### NF com natureza "remessa de mercadoria em virtude de garantia" não é venda — excluída do relatório (2026-12-02)
Rafael reportou (NF 013377, Rampa, R$0,12, 29/09/2026, natureza "Remessa de mercadoria em virtude
de garantia"): essa nota não é uma venda (é a remessa de reposição de uma troca em garantia) e não
deve constar em nenhum relatório. Mesmo padrão de exclusão por texto já usado em
`DESCRICOES_SERVICO_EXCLUIDAS` (serviço de apoio em vendas), só que aplicado à coleta de
"produto" (notas de saída, tipoNota=S) em vez de serviço: nova constante
`NATUREZAS_PRODUTO_EXCLUIDAS` (`api/_lib/relatorio-coleta.js`) e helper `naturezaProdutoExcluida`,
checando `detalhe.natureza_operacao` (campo estruturado da NF-e, não um marcador manual — mais
confiável que depender de alguém marcar a nota certinho). Aplicado nos 3 pontos que classificam
nota como "produto": coleta normal (`coletarProdutosSync`), catch-up de `idsFaltantes`
(`revalidarNotas`) e o endpoint usado pelo fluxo manual do frontend (`acao=venda-detalhe`) — os
mesmos 3 pontos que já checavam o marcador `vf-faturamento`. A NF 013377 foi removida do cache
manualmente (a regra nova só vale pra coleta/revalidação daqui pra frente, não retroage sozinha).
**Não coberto**: não há como buscar, de forma barata, se existe alguma outra nota com essa mesma
natureza já contada em algum mês passado — isso exigiria abrir o detalhe de cada nota já
cacheada (centenas de chamadas à Olist), e só vale a pena se o Rafael reportar outro caso.

### 2 bugs reais no catch-up de idsFaltantes achados conferindo NFs/pedidos específicos (2026-12-02)
Rafael apontou duas faltas concretas: as NFs 013722/013723 (produto, Rampa) e, num print da tela
de Pedidos de venda da Tiny (filtro Novembro/Faturado/marcador "rep", 19 pedidos, R$108.912,07),
pedidos de representação da Patrícia (Carteira 5) que deveriam estar todos no cache.

- **NFs 013722/013723: estavam no cache, mas com `valor=0,00`.** As duas tinham sido repostas
  pelo catch-up de `idsFaltantes` (`revalidarNotas`, rodado por volta de 2026-12-01) — mas o
  catch-up usava `detalhe.valor` pra gravar o valor da nota "produto", e esse campo **não existe**
  no retorno de `nota.fiscal.obter.php` (os campos reais são `valor_produtos`, `valor_servicos`,
  `valor_frete`, `valor_nota`, etc. — confirmado ao vivo). `detalhe.valor` sempre vinha
  `undefined`, e `parseFloat(undefined || 0)` virava `0` silenciosamente, sem erro nenhum. O
  coletor normal (`coletarProdutosSync`) nunca teve esse problema porque usa `n.valor` da
  LISTAGEM (`notas.fiscais.pesquisa.php`), que tem esse campo — só o catch-up, que lê do
  DETALHE, usava o nome errado. Valores reais confirmados ao vivo: 013722 R$1.748,30 (produtos
  R$1.578,30 + frete R$170,00), 013723 R$580,01 (produtos R$490,01 + frete R$90,00) — as duas
  corrigidas manualmente no cache. **Corrigido na origem**: `revalidarNotas` agora usa
  `detalhe.valor_nota` também pro caso "produto" (devolução já usava o campo certo).
- **6 pedidos de representação de novembro (Carteira 5/Patrícia) sumidos do cache**: 1284, 1246,
  1245, 1280, 1076, 1221 — todos `situacao=Faturado`, marcador `rep`, `id_nota_fiscal=0`
  (confirmados ao vivo, elegíveis de verdade), com `data_prevista` dentro de novembro. Causa:
  `buscarPaginaPedidos`/`buscarPaginaNotas`/`buscarPaginaNotasServico` (as 3 funções de
  paginação deste arquivo) nunca tinham o mesmo tratamento de erro já aplicado em
  `api/estoque.js`/`api/financeiro.js` (ver "Erros conhecidos" nº 7) — uma resposta sem
  `retorno` (HTTP não-200, corpo não-JSON, instabilidade pontual da Olist) caía direto em
  `data.retorno?.X || []`, virando página vazia em vez de erro, e o loop de paginação tratava
  isso como fim da lista. Diferente do bug já documentado em `api/estoque.js`/`api/financeiro.js`
  (que já tinham sido corrigidos), **este arquivo nunca tinha recebido o mesmo fix**, apesar de
  usar o mesmíssimo padrão de paginação. As 6 linhas foram repostas manualmente no cache
  (valores confirmados ao vivo contra a listagem da Olist, batendo exatamente com o print do
  Rafael: R$7.220,00, R$3.986,00, R$2.315,25, R$11.040,00, R$11.400,00, R$4.596,50). **Corrigido
  na origem**: as 3 funções agora lançam erro explícito quando a resposta não tem `retorno`, em
  vez de devolver `[]`.
- **2 pedidos do mesmo print (1302 e 826) continuam de fora, de propósito**: `data_prevista` de
  cada um está errada na própria Tiny (06/10/2026 e 01/09/2026, respectivamente, não novembro) —
  mesmo padrão já visto no pedido 936 (ver "Fase 2 do plano de otimização" acima). Não forçamos
  esses dois pra novembro; ficam fora até o Rafael corrigir a data prevista direto na Tiny.
  Conferência final: 17 pedidos somando R$100.350,07 no cache + esses 2 (R$1.542,00 + R$7.020,00
  = R$8.562,00) fecham exatamente os R$108.912,07 do print.
- **Lição**: o mesmo catálogo de padrões recorrentes deste arquivo (CLAUDE.md, "Erros conhecidos")
  segue aparecendo em código que não foi tocado quando o padrão foi corrigido em outro lugar —
  "erro HTTP/corpo inesperado vira lista vazia" (nº 7) e "usar o nome de campo certo ao ler o
  detalhe de uma chamada nova" (mesma categoria do bug do CMV, campo `valor` vs `valor_nota`) iam
  junto neste arquivo há quem sabe quanto tempo, só nunca tinham sido reportados porque ninguém
  tinha comparado o cache contra a Tiny pra esse tipo e período específico.

### 3 alocações intercompany sem autoria removidas do grupo 2.06 (2026-12-02)
Rafael apontou, olhando o DRE da Rampa (novembro), que não reconhecia 3 lançamentos no grupo
"2.06 Despesas com Pessoal" — duas negativas no Intercompany (-R$9.034,90 em Salários/pró-labore,
-R$6.256,97 em Honorários PJ) e uma positiva (+R$6.500,00, rótulo "Migrado automaticamente da
marcação manual anterior..."). Investigado via `financeiro_intercompany_alocacoes`: as 3 (ids 1,
2, 7) tinham o **mesmo `criado_em` ao microssegundo** (`2026-11-24 16:14:09.728399+00`) e a mesma
`nota` — ou seja, nenhuma foi criada por alguém usando o modal atual (`+ Intercompany`); as 3 (e
mais 4 do grupo 2.05, não reportadas) vieram do script de migração que, no mesmo dia, converteu as
7 marcações do sistema antigo (checkbox, 2026-11-22) pro formato novo (valor parcial + categoria).
Os 3 títulos reais por trás: 363914674 ("RAMPA - FOLHA", R$9.034,90, pago 05/11 pela Rampa),
363914717 ("RAMPA - PJ PATRICIA PIX", R$6.256,97, pago 05/11 pela Rampa) e 399206619 ("PRO LABORE
COMPLEMENTO PIX" pro próprio Rafael, R$6.500,00, pago 05/11 pela TF) — os 3 somam exatamente os
-R$8.791,87 do grupo 2.06 no período. A pedido do Rafael, **as 3 foram removidas** (`DELETE` em
`financeiro_intercompany_alocacoes`) — os títulos voltam a contar 100% pra empresa que de fato
pagou, sem nenhuma reclassificação intercompany.

### Sync diário do Financeiro só tinha 1 chance por dia pra terminar — agora tem 5 (2026-12-02)
Rafael reportou o CMV da TF zerado em novembro, mesmo com o cron diário configurado. Causa:
`financeiro_sync_status` mostrava `em_andamento:true`, só 97 dos ~720 títulos então conhecidos
processados, com as 121 notas de CMV **todas** ainda pendentes — o cron desse dia (00h UTC)
rodou, avançou o que deu dentro dos 300s de `maxDuration` (ritmo de ~2s por chamada à Olist, pra
respeitar o rate-limit compartilhado — ver "Rate limit Olist"), e parou no meio. Como o Vercel
Hobby só dispara cada cron **1x por dia** e uma função não pode se auto-chamar pra continuar (ver
"Vercel serverless — limitações"), nada mais avançava o ciclo até o cron do dia seguinte — a
reposição ficava na mão de alguém notar e rodar `?acao=sync-diario` manualmente (como já tinha
acontecido com a Rampa nesse mesmo dia, numa investigação separada).

**Corrigido sem precisar de upgrade de plano**: o limite do Hobby é "1x por dia **por job**", não
"1x por dia por rota" no sentido de só poder existir uma entrada — `vercel.json` ganhou **5
horários por dia** pra cada empresa, todos chamando a mesma rota. Como o progresso já é salvo por
checkpoint (um título por vez, com frescor de alguns dias pra pular quem já foi revisto — ver
"Checkpoint por frescor"), cada chamada só continua de onde a anterior parou — não há risco de
duplicar nem de rodar concorrente, desde que o intervalo entre chamadas seja bem maior que os 5
minutos que uma chamada pode levar. O ritmo de requisições à Olist dentro de cada chamada não muda
(seguia `PACE_MS`) — só aumenta quantas janelas de 5 minutos o dia oferece pra terminar sozinho.
**Alternativa não aplicada, decisão do Rafael se quiser no futuro**: upgrade pro plano Pro da
Vercel permitiria agendar em poucos minutos (em vez de só horários fixos), terminando o ciclo
sempre no mesmo dia com folga — resolveria isso e o mesmo problema em Relatórios/Estoque/Impostos
de uma vez, mas é decisão comercial dele, nunca automática.

**Ajuste no mesmo dia, pedido do Rafael**: todo cron de atualização (não só o do financeiro) deve
rodar de madrugada, entre 00h e 06h no horário de Brasília (03h-09h UTC) — nunca de dia, pra não
competir com o uso real do app nem com outras integrações na mesma janela. Os 5 horários do
financeiro, e todos os outros crons já existentes (ping, contatos, relatórios, estoque, ordens de
compra, impostos), foram remarcados pra caber inteiros dentro dessa janela de 6h, mantendo a
ordem relativa de sempre (contatos → relatórios → estoque → financeiro → impostos) e um
espaçamento de pelo menos ~15-20min entre qualquer par de chamadas. Horários finais, em UTC (ver
`vercel.json` pro detalhe minuto a minuto): ping 03:00-03:05 · contatos 03:10-03:20 · relatórios
03:35-03:45 (coleta; + repescagem 05:25/06:15 e revalidação 06:35/06:55 desde 2026-12-10) · estoque-sync 04:00-04:15 · ordens de compra 04:30-04:40 · financeiro (5 chamadas por
empresa, intercaladas com os 2 impostos) 04:55-08:25. O último horário (financeiro TF, 5ª chamada)
cai às 08:25 UTC = 05:25 BRT — dentro da janela, com folga antes das 06h.

### CMV do DRE zerava por horas toda vez que um ciclo novo começava — não só na virada de mês (achado e corrigido, 2026-12-03)
Rafael reportou CMV de novembro zerado no DRE da Rampa e da TF (bloco "4.01 Custo da Mercadoria/
Serviço Vendido" em R$0,00, sem nenhuma seta ▸ pra expandir — a árvore só mostra seta quando tem
pelo menos uma subcategoria com linha, e sem nenhuma linha de CMV não tinha o que mostrar).

**Não era um incidente pontual de virada de mês** (1º de dezembro mudando a janela de "mês atual +
anterior" de out+nov pra nov+dez) — é estrutural, e se repete toda vez que um ciclo termina.
Causa: ao montar a fila de um ciclo novo (`if (!status.em_andamento...)`), o código fazia um
`DELETE` de TODAS as linhas `cmv`/`cmv_devolucao` do período **na hora**, antes de processar
qualquer nota — mas o reprocessamento de verdade (`filaCmv`) só roda **depois** que a fila de
contas a pagar esvazia (centenas de títulos, ver ordem das 3 fases em `executarSyncDiario`), o que
só acontece várias chamadas depois (os crons só rodam 5x/dia — ver seção acima). Resultado: o
CMV fica zerado desde o instante em que o ciclo novo começa até a fila de pagar inteira terminar
de drenar, o que pode levar horas ou até mais de um dia — e como um ciclo concluído sempre dispara
outro novo na chamada seguinte (decisão deliberada: "reprocessa sempre os 2 últimos meses, não
assume mês fechado como imutável"), isso acontece de novo toda vez que um ciclo termina, não só em
virada de mês. É a mesma classe de bug já catalogada várias vezes neste arquivo ("upsert nunca
apaga"/nunca deletar antes do fetch ter sucesso — ver "Erros conhecidos" nº 6/9/11/18/19) — só que
aqui invertida: o problema não era deixar de apagar, era **apagar cedo demais**, antes de ter o
substituto pronto pra por no lugar.

**Corrigido** (`api/financeiro.js`): o `DELETE` eager saiu de dentro do loop de montagem da fila.
Em vez disso, os ids de nota (venda + devolução) válidos de cada período são guardados em
`status.pendentes.idsCmvValidosPorPeriodo` (persistido no mesmo jsonb `pendentes`, mesmo padrão de
`periodosPagar`/`idsVistosPagar`) — e o upsert de cada nota processada (`on_conflict=empresa,
titulo_tipo,titulo_id`) já corrige a linha EXISTENTE no lugar, sem precisar de delete nenhum pra
isso. A limpeza de órfão (nota cancelada/excluída que não está mais na lista fresca) só roda **no
fim do ciclo**, quando as 3 filas (receita/pagar/cmv) já estão vazias — nesse ponto, com a lista
fresca 100% confirmada, é seguro apagar qualquer `titulo_id` que não esteja mais nela. Efeito: o
CMV do DRE nunca mais fica zerado durante um ciclo — o que muda, nota a nota, é só o valor sendo
corrigido no lugar, igual já acontecia com contas a pagar (que nunca teve esse problema, porque
nunca fazia delete eager — só upsert em cada título conforme processado).

**Lição**: um `DELETE` em lote pra "limpar antes de regravar" só é seguro quando a regravação
acontece logo em seguida, na mesma chamada (como `sincronizarReceitaPorNotasFiscais`, que lê do
Supabase e regrava em milissegundos, sem pacing contra a Olist) — quando a regravação depende de
várias chamadas pausadas pra respeitar rate-limit (qualquer loop com `PACE_MS`), o delete e o
replace nunca podem acontecer juntos: o delete tem que esperar a lista fresca estar 100%
confirmada, e a correção de cada item individual tem que vir só por upsert (nunca por
delete-then-insert), senão o buraco entre as duas pontas fica visível no app pelo tempo que o
reprocessamento levar — minutos, horas ou dias, dependendo do volume.

### Relatório de Vendas: falha em 1 tipo descartava os outros 4 já coletados na mesma chamada (achado e corrigido, 2026-12-02)
Rafael reportou TF com vendas de produto faltando em novembro e notas de serviço zeradas. Achado:
`relatorio_cache` da TF tinha produto só até 25/11 (nada de 26/11 a 02/12) e **zero** linhas de
serviço em novembro inteiro — mesmo a TF tendo tido serviço normal em setembro/outubro.

Causa: `executarSyncDiario` (`api/relatorios.js`) coletava os 5 tipos (produto, águia, devolução,
serviço, representação) em sequência, guardando cada um numa variável, e só chamava `salvarNoCache`
pra todos **depois que os 5 tivessem sucesso**. Se qualquer um deles lançasse erro no meio (ex:
rate-limit da Olist durante a coleta de serviço), a exceção pulava direto pro `catch` final — os
outros tipos que já tinham sido coletados com sucesso na mesma chamada (produto incluído) nunca
eram salvos, porque a função nunca chegava nas linhas de `salvarNoCache`. Isso também explica por
que o cache da TF não teve NENHUM tipo novo desde 25/11: uma vez que esse padrão começa a falhar
(rate-limit, instabilidade pontual da Olist), ele se repete todo dia, sempre descartando tudo —
mesma categoria de bug já documentada várias vezes neste arquivo (ver "Erros conhecidos"), só que
aqui a unidade perdida não é uma linha, é a chamada inteira.

**Corrigido**: cada tipo agora é coletado E salvo dentro do seu próprio `try/catch`, independente
dos outros 4 — uma falha num tipo só marca aquele tipo como erro na resposta (`erros: {tipo:
mensagem}`) e não impede os demais de serem salvos. Testado ao vivo rodando os dois: TF completou
os 5 tipos sem erro (produto 53, serviço 26 pra janela 25/11-02/12, revalidação de 01/09 até hoje
sem nenhuma nota perdida/faltante) — dados já corrigidos em produção. Rampa, na mesma rodada,
bateu de verdade num rate-limit real da Olist (consequência do volume de testes desta sessão) nos
tipos serviço/representação/revalidação — e, com o fix, produto/águia/devolução **ainda assim
foram salvos** (prova ao vivo de que o isolamento funciona: antes desse fix, essa mesma chamada
teria descartado os 3 que já tinham funcionado).

**Também implementado** (pendência antiga do plano de confiabilidade de Relatórios, nunca feita
antes): `relatorio_cache_status` ganhou `ultima_tentativa_em`/`ultimo_erro` (migration aplicada),
gravados a cada chamada do sync diário — `ultima_tentativa_em` (limpando `ultimo_erro`) antes de
qualquer chamada à Olist, e `ultimo_erro` com o resumo dos tipos que falharam (ou no catch fatal).
Mesmo padrão já usado em `estoque_sync_status`/`financeiro_sync_status` — agora esse rastro
sobrevive à expiração do log da Vercel (1h no Hobby), em vez de só aparecer como erro 500 sem
deixar vestígio em lugar nenhum consultável depois.

### Cron de Relatórios morria por tempo, sem salvar nada e sem gravar erro (achado e corrigido, 2026-12-10)
Rafael reportou o Relatório de Vendas sem o dia 09/12, mesmo com o cron das 03h35/03h45 UTC tendo
"rodado". `relatorio_cache_status` mostrava `ultima_tentativa_em` de 10/12 nas duas empresas, mas
`ultima_atualizacao` parada em 09/12 e `ultimo_erro` **vazio** — ou seja, a função começou,
não conseguiu salvar NENHUM tipo e não gravou erro: foi morta pela Vercel no `maxDuration` (300s),
que é um corte seco, sem passar por nenhum `catch`.

- **Causa medida ao vivo** (rodando a mesma rotina local, com tempo por etapa na resposta): a
  chamada única fazia coleta (7 dias, ~55 notas por empresa, detalhe nota a nota a cada 2s) +
  revalidação (listagem do histórico inteiro desde maio). Rampa: **292s** (produto 156s +
  revalidação ~116s); TF: **251s** (produto 184s). Ou seja, já operava no limite em horário
  comercial — de madrugada (horário em que outras integrações fazem carga na mesma conta Olist,
  respostas mais lentas) passou dos 300s antes mesmo de terminar a etapa de produto. E a
  revalidação cresce todo dia, porque o histórico cresce. Não era incidente pontual: ia piorar.
- **Agravante**: `httpsRequest` (`api/_lib/relatorio-coleta.js`) não tinha timeout — uma conexão
  que a Olist deixasse pendurada também segurava a função até a morte silenciosa.
- **Correções** (`api/relatorios.js`, `api/_lib/relatorio-coleta.js`, `vercel.json`, `index.html`):
  1. **Etapas separadas**: `?acao=sync-diario&etapa=coleta|revalidacao` (sem `etapa` = as duas,
     pra chamada manual). Cron: coleta 03:35/03:45, **repescagem** da coleta 05:25/06:15
     (`&seNecessario=1` — só roda se a coleta não concluiu sem erro nas últimas 6h), revalidação
     06:35/06:55 (todos UTC, dentro da janela de madrugada pedida pelo Rafael). A repescagem vem
     ANTES da revalidação de propósito: a revalidação também marca tentativa e limpa
     `ultimo_erro`, e apagaria o sinal que a repescagem usa pra decidir se roda.
  2. **Coleta incremental de produto**: nota já cacheada só tem o detalhe rebuscado na Olist se
     foi emitida nos últimos `DIAS_REBUSCA_DETALHE` (2) dias E não foi rebuscada nas últimas 6h
     (`relatorio_cache.atualizado_em`, que agora é gravado com o horário da busca do detalhe) — o
     resto reaproveita frete/código do cliente do próprio cache. Medido: coleta sem nota nova caiu
     de ~176s pra **20s**. Cancelamento/vendedor de nota antiga continuam cobertos pela revalidação.
     **Troca consciente**: uma tag `vf-faturamento` corrigida no Tiny mais de ~2 dias depois da
     emissão não é mais percebida pela coleta (antes, 7 dias) — se isso acontecer, recoletar o
     período à mão.
  3. **Prazo interno** (`definirPrazoOlist`): depois de 240s nenhuma chamada nova à Olist é feita
     (lança "tempo esgotado"), sobrando tempo pra gravar o erro. Se a coleta de produto é
     interrompida, o que já foi coletado é gravado **sem apagar nada** (`salvarNoCache(..., {
     semLimpeza: true })`) — a repescagem continua de onde parou. Testado forçando prazo de 25s:
     gravou 38 notas, registrou o erro, nenhuma linha sumiu.
  4. **Alarme de último recurso**: `setTimeout` em 285s grava `ultimo_erro` ("tempo esgotado ...
     etapa em andamento: X") se a execução ainda não terminou — nunca mais morte silenciosa.
  5. **Timeout de 30s por chamada HTTP** em `httpsRequest`.
  6. **`salvarNoCache` deixou de ser delete-then-insert**: agora grava primeiro (upsert por
     `tipo,numero_nota,empresa`, checando status HTTP) e só depois apaga do período o que não veio
     na coleta — fecha o risco de "buraco" documentado em "Bug: buraco no cache de Relatórios de
     Vendas por delete-then-insert não atômico" (2026-11-23), que estava em aberto até aqui.
  7. **Aviso na tela**: a linha "Última atualização" da aba Relatórios fica vermelha com a
     mensagem quando `ultimo_erro` está preenchido, ou quando passou de 30h sem atualizar.
- **Pendência a observar**: a revalidação lê o histórico inteiro do cache todo dia (hoje ~2min) e
  cresce ~15s por mês de histórico — em alguns meses vai encostar no prazo. Quando isso acontecer
  (vai aparecer como erro na tela, não silenciosamente), limitar a janela (ex: últimos 12 meses).
- **Dados recuperados na hora**: rodada manual das duas empresas repôs 09/12 (Rampa: 13 notas,
  R$57.974,13) e o parcial de 10/12.

### Reposição automática de nota faltante estava travada — NF 013816 fora do relatório (achado e corrigido, 2026-12-14)
Rafael reportou a NF 013816 (Rampa, 11/12, CREARE, Viviane, R$1.595,00) fora do relatório. Na Olist
ela é válida ("Emitida DANFE"), e a reposição automática de `idsFaltantes` (revalidação diária)
devia ter reposto sozinha — não repôs por dois motivos, os dois corrigidos:

1. **Corte silencioso de 1.000 linhas do Supabase.** `buscarIdsCache`/`buscarCacheIdData`/
   `buscarCacheNotasParaCorrecao` liam o cache sem paginar; o PostgREST devolve no máximo 1.000
   linhas, sem erro. O cache de produto da Rampa passou de 1.000 (1.094), então ~94 notas já
   salvas (as mais recentes) pareciam "faltando" todo dia, e a reposição gastava o orçamento dela
   (`ORCAMENTO_CATCHUP_MS`, ~7 notas por tipo por dia) regravando essas — nunca chegava na que
   faltava de verdade. **Corrigido** com `lerTodasLinhasSupabase` (`api/_lib/relatorio-coleta.js`):
   lê de 1.000 em 1.000 até acabar e lança erro em vez de devolver lista menor. Aplicado também na
   leitura do relatório (`acao=cache`, período personalizado longo podia cortar) e na lista de
   vendedores das Alterações (`limit=20000` não valia — o teto do servidor manda).
2. **Nota que nunca entra era conferida de novo todo dia.** Nota "vf-faturamento"/natureza
   excluída, entrada que não é devolução, serviço de apoio em vendas e pedido com NF própria são
   listados como válidos pela Olist, então também viravam "faltantes" todo dia e comiam o mesmo
   orçamento. **Corrigido** com a tabela `relatorio_cache_excluidas` (`empresa,tipo,id_olist`
   único, RLS ligado sem policy): a coleta normal e a reposição registram cada exclusão
   (`registrarExcluida`), e a reposição pula o que foi conferido há menos de 30 dias
   (`FRESCOR_EXCLUIDA_MS` — depois disso confere de novo, pra pegar marcador/natureza corrigidos).
   A fila da reposição também passou a andar da mais recente pra mais antiga (`maisRecentesPrimeiro`).

- **Testado ao vivo** (`vercel dev`, mesma base de produção): a 1ª rodada na Rampa ainda gastou o
  orçamento regravando notas já salvas (o corte de 1.000); depois do fix de paginação, a 013816
  entrou na rodada seguinte (Carteira 2, pedido 1465), e a rodada seguinte já veio com fila zerada
  (0 faltantes) e caiu de ~125s pra ~70-85s. TF rodou sem erro (só repôs 4 notas emitidas no
  próprio dia). A NF 013812 (mesma data) fica fora de propósito — é a nota de "Simples
  Faturamento" de venda futura, com marcador `vf-faturamento`.
- **Não explicado**: por que a coleta normal (últimos 7 dias, roda toda madrugada) não pegou a
  013816 nos dias 12-14/12. Hipótese mais provável: a nota ainda não estava autorizada (situação
  fora das válidas) nas rodadas da madrugada. Com a reposição destravada, um caso assim agora se
  corrige sozinho na revalidação do dia seguinte.

### Relatório de Vendas: notas por vendedor, valores clicáveis e lista de vendedores (2026-12-11)
Três pedidos do Rafael, entregues juntos:

- **Lista suspensa de vendedor na tela de Alterações** (antes era texto livre).
  `GET /api/alteracoes?acao=vendedores&empresa=` devolve `{cadastro, outros}`: `cadastro` é o
  espelho `olist_vendedores` (cadastro de vendedores da Olist, o mesmo do campo vendedor dos
  pedidos — atualizado pelo cron diário de contatos), `outros` são nomes que já apareceram em
  alguma nota do `relatorio_cache` e não estão no cadastro (vendedor antigo/inativado). As duas
  fontes são mantidas pelas rotinas automáticas — vendedor novo entra na lista sozinho, sem tabela
  própria. Uma alteração antiga com nome fora da lista continua aparecendo selecionada ao editar.
  `normalizarVendedor` (`api/alteracoes.js`) passou a manter como veio todo nome com maiúsculas e
  minúsculas misturadas — só ajusta nome digitado todo em MAIÚSCULO/minúsculo. Antes, "Loja (Rampa)"
  virava "Loja (rampa)" e quebrava o DE-PARA de responsável.
- **Visão "Vendas por carteira"** na aba Relatórios (item próprio no menu Relatórios, logo abaixo
  de "Relatório Venda x Dia" — `acaoRelatorioVendedorMenu`/`mudarVisaoRelatorio`): período mês
  fechado ou personalizado, filtro de carteira opcional; sem filtro, agrupa por **carteira**
  (responsável), na mesma ordem das colunas do "Venda por dia", com a lista de notas de cada uma.
  Primeira versão agrupava por vendedor — Rafael pediu a mesma regra do "Venda por dia" porque, por
  vendedor, a Patrícia misturava CARTEIRA 5 (representação) com CARTEIRA 5 (C/M). Conferido:
  o total de cada carteira em nov/2026 bate com o "Total Geral" da mesma coluna do "Venda por dia".
  Os nomes internos (`rv-vendedor`, `renderVendasPorVendedor`) ficaram como estavam. Lê o mesmo
  `acao=cache` da visão por dia (nada novo bate na Olist). Devolução entra NEGATIVA na lista e no
  total, então o total geral bate com o "Total Geral" da visão por dia (conferido: nov/2026,
  R$ 526.207,93 nas duas).
- **Valores clicáveis na visão "Venda por dia"**: cada célula de dia × carteira, o total do dia e
  as linhas Total Bruto / Devoluções / Notas de Produto / Notas de Serviço / Representação / Total
  Geral (por carteira e no total) abrem um popup com as notas que formam aquele valor. Conferido
  por script: os 116 valores clicáveis de nov/2026 batem com o total do popup (Devoluções aparece
  negativo no popup, porque é subtraído).
- **Tabela de notas (popup e relatório por vendedor)**: Pedido, Nota, Emissão/Faturamento (data de
  faturamento = `data_prevista` pra representação/águia, que já é o que o cache guarda), Tipo,
  Carteira (só no popup), Cód. cliente, Cliente (razão social + fantasia), Valor. Campo corrigido
  na tela de Alterações ganha a marca ✎ (com a observação da alteração no tooltip) — `acao=cache`
  agora devolve `alterado_vendedor`/`alterado_data`/`alteracao_obs`. **Não marca** correção
  feita direto no banco (SQL manual) — só o que passou pela tela de Alterações.
- **Botão ✎ em cada nota** (1ª coluna da tabela, popup e relatório por vendedor): abre a tela de
  Alterações já com tipo e número da nota preenchidos — ou a alteração que já existe pra essa nota,
  em modo edição (`abrirAlteracaoDaNota`). Ao salvar, a tela fecha e a lista aberta é recarregada
  (`altAoSalvar` → `recarregarVendasAbertas`, reabre o mesmo popup), já mostrando o dado corrigido.
- **Dados novos**:
  - `relatorio_cache.numero_pedido` (migration 2026-12-11): pra nota de produto, vem da observação
    da NF ("Nº Pedido: 1429", escrito pela própria Tiny — `extrairNumeroPedido` em
    `api/_lib/relatorio-coleta.js`), capturado na coleta normal, no catch-up de `idsFaltantes` e
    no fluxo manual da tela, sem chamada extra à Olist (o detalhe da nota já era buscado). Pra
    representação/águia é o próprio número do pedido. Serviço/devolução não têm pedido ("—").
    `salvarNoCache` só manda a coluna quando a coleta sabe dela — nunca apaga um número já salvo.
    Backfill único das ~1.080 notas de produto da Rampa já cacheadas rodado em 2026-12-11 (script
    fora do repo, detalhe nota a nota no ritmo normal de 2s).
  - Nome fantasia: `acao=cache` cruza `cliente_cnpj` com o espelho `olist_contatos` (Supabase) e
    devolve `cliente_fantasia` (+ `cliente_codigo` quando a nota não trouxe) — sem Olist.
- Liberado pra TF no mesmo dia — ver a seção seguinte.

### Relatórios de venda pra TF (2026-12-11)
Pedido do Rafael: os mesmos relatórios de venda da Rampa pra TF, com o menu Relatórios habilitado.
- **Carteira = vendedor na TF.** O DE-PARA vendedor→carteira (`vendedor_responsavel`) é só da
  Rampa: `buscarMapeamentoResponsavel(empresa)` devolve vazio pra qualquer outra empresa, então
  `resolverResponsavel` cai no próprio vendedor. Na tela, `segmentosRelatorio()` só devolve os
  segmentos (CORPORATIVO/CONCRETO/OUTROS) na Rampa; na TF as colunas do Venda x Dia são os
  vendedores, numa ordem fixa pedida pelo Rafael (`SEGMENTOS_RESPONSAVEL_TF`: Mauro, Ester,
  Timbers, E-commerce — quem não está na lista vai no fim, em "OUTROS"), com nome curto pra quem
  tem nome longo (`APELIDO_CARTEIRA` / `rotuloCarteira`: "Mauro", "Ester") em cabeçalho, popup,
  filtro e relatório por carteira. O apelido é só de exibição — a chave continua o nome completo.
- **Largura das colunas**: no Venda x Dia, toda coluna de carteira (e o Total) tem largura fixa
  de `LARGURA_COLUNA_CARTEIRA` (135px — medido na Rampa sem esticar, 102–133px) nas duas
  empresas, e a tabela tem a largura do próprio conteúdo, centralizada (antes esticava pra tela
  toda e a TF, com menos colunas, ficava larga demais).
- **`alteracoes_relatorio` ganhou a coluna `empresa`** (migration 2026-12-11, default `'rampa'` —
  as 7 alterações existentes ficaram na Rampa) e a chave única passou de `(tipo_nota, numero_nota)`
  pra `(empresa, tipo_nota, numero_nota)`. **Bug latente que isso fecha**: `buscarAlteracoes` não
  filtrava empresa, então o cron da TF aplicava correções da Rampa a uma nota da TF com o mesmo
  número (nunca aconteceu na prática, mas os números de serviço já se cruzam). Todo chamador agora
  passa `empresa`. **Outro bug achado junto**: o `CHECK` de `tipo_nota` só aceitava
  produto/servico/devolucao — alteração de representação/águia (que a tela oferece desde sempre)
  dava erro ao salvar; o `CHECK` agora aceita os 5 tipos.
- **Tela**: menu Relatórios visível pra TF (`aplicarVisibilidadeAbas`), "Contatos e Propostas"
  escondido fora da Rampa (esse segue a empresa do cabeçalho).
- **Seletor de empresa no próprio relatório** (pedido do Rafael, mesmo dia — igual o DRE): campo
  "Empresa" no Venda x Dia e no Vendas por Carteira (`rel-empresa`/`rv-empresa`, sincronizados),
  só com as empresas que o usuário tem acesso (escondido se for uma só). Toda chamada da aba
  (`acao=cache`, fluxo "Atualizar dados", Alterações, lista de vendedores, código do cliente) e a
  regra de carteira/apelido usam `empRel()` (`empresaRelatorio`), não `empresaAtual` — trocar
  aqui não mexe no cabeçalho nem em Clientes/Estoque. Trocar a empresa no cabeçalho faz o
  relatório acompanhar (`empresaRelatorio` é reiniciada em `trocarEmpresa`/`escolherEmpresa`).
  A tela de Alterações mostra de qual empresa são as correções.
- **Dado da TF**: `relatorio_cache` da TF já era alimentado pelo cron desde a generalização do
  financeiro (2026-11-24). Código do cliente fica vazio — a TF não tem código cadastrado em nenhum
  contato na Olist (conferido: 146 clientes de nov/2026, todos no espelho, 0 com código); fantasia
  quase sempre vazio também (131 dos 146 são pessoa física). Número do pedido das notas antigas da
  TF preenchido pelo mesmo backfill da Rampa, rodado em 2026-12-11.
- Conferido (nov/2026, TF): 94 valores clicáveis batem com os popups; Vendas por Carteira soma
  R$ 77.785,72, igual ao Total Geral do Venda x Dia. Rampa conferida sem mudança (R$ 526.207,93).

---

## Análise Complementar: Margem de Produtos por vendedor + Fretes (2026-12-02)

Nova aba (menu Financeiro → "📊 Análise Complementar", admin-only), **separada do DRE** — não
altera nenhum número do DRE nem lê/escreve nas mesmas linhas de resultado. Pedido do Rafael, a
partir de um documento próprio (`analise DRE.docx`): mensal, só Rampa por enquanto, aberta por
vendedor na parte de produtos (fretes fica só no nível da empresa toda — confirmado
explicitamente, não é por vendedor).

### Rateio de Impostos (tabela 1)
Rateia a linha "5.01 Impostos sobre a venda" (DRE, Ajustado) entre "1.01 Venda Interna" e "1.02
Outros Serviços" (os dois literais grupos do plano de contas — "1.02" normalmente aparece
zerado, a menos que exista lançamento manual nele), proporcional à participação de cada um na
soma dos dois. **Importante**: o total de "1.01" usado aqui é a soma BRUTA por vendedor (ver
abaixo), não o "Ajustado" da DRE — ver motivo na seção "Margem de Produtos".

### Margem de Produtos — por vendedor
Pra cada vendedor (resolvido via `relatorio_cache.vendedor`, cruzado com `financeiro_mensal` por
`titulo_id = relatorio_cache.id_olist`, igual já feito no CMV Paralelo):
`1.01 Venda Interna (vendedor) → (-) Frete destacado → (=) Valor sem frete destacado → (-) Frete
embutido estimado (2,7% sobre Valor sem frete) → (=) Valor de Produtos → (-) CMV (cmv +
cmv_devolucao) → (=) Margem Bruta de Produtos → (-) Impostos (rateio) → (=) Lucro Bruto de
Produtos`. O imposto de produtos de cada vendedor é `imposto1_01_empresa × (Valor de Produtos do
vendedor / 1.01 Venda Interna da EMPRESA toda)` — nunca a razão própria do vendedor — garantindo
que a soma de todos os vendedores reconcilie exatamente com o total da empresa (ver bloco Fretes,
que fica com o restante). As 3 últimas colunas mostram também o % sobre o 1.01 daquele vendedor.

**Por que "1.01 Venda Interna" aqui é a soma bruta por vendedor, não o "Ajustado" da DRE**: uma
venda intercompany Rampa→TF soma o valor cheio no operacional e o nega no intercompany (ver
"Intercompany Rampa↔TF"/`montarDRE`), então o "Ajustado" de 1.01 pode ficar bem menor que a venda
real feita por cada vendedor naquele mês (até ~zero, num mês bem intercompany) — essa análise é
sobre venda real por vendedor, nunca sobre a reclassificação contábil pra TF. Por isso o total
"1.01" usado em toda essa análise (ratio table incluída) é recalculado aqui como a soma bruta das
notas de produto/serviço/devolução por vendedor, não lido do `dre.blocos`.

### Fretes (empresa toda, nunca por vendedor)
`Frete destacado (soma de todos os vendedores) + Frete embutido estimado (mesma fórmula, 2,7%
sobre o total sem frete) = Receita de Fretes`. O imposto de fretes é o **restante** do
imposto-pra-1.01 depois do que já foi alocado pra produtos (`imposto1_01 −
totalImpostoProdutos`) — garante que os dois somam exatamente `imposto1_01`, sem sobra nem
falta. `(-) 2.04 Despesas de Fretes` e `(-) 2.08 Despesas com Veículos` vêm do "Ajustado" da DRE
(aqui sim é o certo — intercompany manual de despesa deve refletir o líquido real da Rampa). `(-)
2.06 Despesas com Pessoal (parte alocada a fretes)` é **digitável na própria tela** — um valor
único por mês, pra empresa toda (nunca puxado do DRE nem por vendedor, pedido explícito do
Rafael) — salvo em `margem_fretes_manual` (`empresa,ano,mes` único).

### Dados novos
- `relatorio_cache.valor_frete` (coluna nova, nullable): frete destacado da própria NF de
  produto (`detalhe.valor_frete`, API V2 `nota.fiscal.obter.php`) — capturado **sem nenhuma
  chamada nova à Olist**, já que `detalhe` já era buscado em `coletarProdutosSync`
  (`api/relatorios.js`) só pra checar marcador/natureza e descartado depois; agora também é
  persistido. Mesmo campo capturado no catch-up de `idsFaltantes`
  (`revalidarNotas`, `api/_lib/relatorio-coleta.js`). Só populado pra `tipo='produto'`.
- `margem_fretes_manual` (`empresa,ano,mes` único): o valor digitável de despesa de pessoal
  alocada a fretes, acima.
- Backend: `montarAnaliseVendedor(ano, mes)` em `api/financeiro.js` (reaproveita `montarDRE` pra
  1.02/2.04/2.08/5.01 — nunca duplica essa lógica) + 2 `?acao=` novas no mesmo arquivo
  (`analise-vendedor` GET, `analise-despesa-fretes` POST) — nenhum arquivo novo (limite de 12
  funções serverless do Hobby já no teto).
- **Backfill único** (2026-12-02, fora do repo): `valor_frete` das ~324 notas de produto da
  Rampa já cacheadas em out+nov/2026, rodado uma vez contra produção pra validar a análise com
  dado real — daqui pra frente a coleta normal já persiste isso sozinha, sem precisar de
  backfill de novo.

### Testado
Validado via `vercel dev` local contra o Supabase/Tiny de produção (leitura), outubro e novembro
de 2026 da Rampa — ver resultado concreto na conversa com o Rafael antes de publicar.

---

## RLS (Row Level Security) nas 16 tabelas do projeto — ligado (2026-11-24)

O Supabase deste projeto (`oxkogbiydwjufdimtfnw`) é **compartilhado com outro app** (tabelas/funções
`reuniao_*`, de um projeto diferente do Rafael) — o que significa que a `anon key` desse projeto já
está embutida publicamente no frontend desse outro app. Até 2026-11-24, as 16 tabelas deste projeto
(Consulta-Olist) estavam com RLS **desligado**, então qualquer requisição com essa `anon key` (que
também é pública, por padrão do Supabase) conseguia ler/escrever direto em `usuarios`, `tokens_oauth`,
`financeiro_mensal`, etc. — achado via `get_advisors` (lint `rls_disabled_in_public`, nível ERROR), não
era exposição teórica.

- **Corrigido**: RLS ligado nas 16 tabelas, sem nenhuma policy (deny-all pra `anon`/`authenticated`).
  O backend (`api/*.js`) usa `SUPABASE_KEY` = chave `service_role`, que **sempre ignora RLS** — não
  precisou de nenhuma policy pra o app continuar funcionando.
- **Incidente na primeira tentativa (mesmo dia, revertido e corrigido)**: ligar RLS quebrou o login em
  produção ("senha incorreta") na hora, mesmo já tendo sido testado localmente sem problema. Causa:
  a variável `SUPABASE_KEY` configurada na Vercel (produção) **não era a mesma chave `service_role`**
  do `.env` local — provavelmente uma chave antiga/errada, que só nunca deu problema porque RLS estava
  desligado (qualquer chave lia/escrevia igual). Com RLS ligado, essa chave errada passou a ser tratada
  como anônima e foi bloqueada. **Rollback imediato** (RLS desligado de novo) restaurou o login
  enquanto a causa era investigada.
- **Correção real**: Rafael corrigiu o valor de `SUPABASE_KEY` na Vercel (produção) pra bater com o
  `service_role` genuíno do `.env` local, e fez redeploy — confirmado ao vivo em produção (login +
  busca de clientes funcionando) antes de religar o RLS de vez.
- **Por que não dá pra confirmar que uma chave da Vercel está certa sem testar de verdade**: o
  Claude Code bloqueia automaticamente qualquer tentativa de ler/decodificar o valor de uma env var de
  produção (mesmo só pra comparar, nunca pra expor) — por desenho, é tratado como manuseio de API
  key/credencial. Então a única forma seguro de confirmar é o próprio Rafael colar o valor certo na
  Vercel e testar o efeito (login funcionando ou não), nunca o Claude lendo o segredo diretamente.
- **Lição**: uma env var de produção que "sempre funcionou" não prova que está certa — só prova que
  nada até agora dependia dela estar certa. RLS desligado mascarava isso há quem sabe quanto tempo.
  Antes de ligar RLS (ou qualquer controle de acesso novo) em produção, vale testar a chave certa
  primeiro, não só localmente — local e produção podem ter valores diferentes pra mesma variável.
- **Não resolvido, fora de escopo deste projeto**: os 5 achados WARN sobre funções `reuniao_*`
  (`SECURITY DEFINER` executável por `anon`/`authenticated`) são do outro app que compartilha esse
  Supabase — não tocados, não são deste projeto.

---

## Estrutura do banco Supabase

| Tabela | Chave | Descrição |
|---|---|---|
| `analises_credito` | CNPJ + `empresa` | Histórico de análises de crédito |
| `tokens_oauth` | `id` (string, `olist_refresh_token_<empresa>`) | Tokens OAuth2 da Olist, uma linha por empresa |
| `usuarios` | `id` | Usuários do sistema (admin, analista, visualizador) + coluna `empresas` (jsonb) |
| `contatos_propostas` | `id` (unique em `ano`+`mes`+`carteira`) | Lançamento manual de Contatos/Propostas por mês/carteira, na aba Relatórios (Rampa-only por enquanto) |
| `estoque_catalogo` | `produto_id` + `empresa` | Cadastro + elegibilidade de cada produto (serviço/representação), atualizado 1x/dia — ver "Rotina diária de estoque" |
| `estoque_sync_status` | `empresa` (uma linha por empresa) | Progresso/estado da rotina diária de estoque (lista de pendentes, saltos, última conclusão, última tentativa e último erro — ver "Falha silenciosa do cron diário") |
| `financeiro_plano_contas` | `codigo_grupo` | Mapeamento grupo→linha do DRE + regime (competência/caixa/manual) + fonte Tiny — seed manual, sem coluna `empresa` (compartilhado) |
| `financeiro_categorias` | `categoria_id` + `empresa` | Cache de `GET /categorias-receita-despesa`, com `codigo_grupo` extraído e flag `forca_manual` |
| `financeiro_mensal` | `empresa` + `titulo_tipo` + `titulo_id` | Uma linha por título/NF já classificado (não pré-somado — ver "Módulo Financeiro (DRE)"). `titulo_tipo`: `pagar` (título — receita nunca mais usa esse caminho, nenhuma empresa, desde 2026-11-24), `cmv`/`cmv_devolucao`/`nf_produto`/`nf_servico`/`devolucao` (direto da NF, `titulo_id=id_olist` — `cmv_devolucao` sempre negativo, ver "CMV (grupo 4.01)... (2026-11-27)"), `ajuste_conciliacao` (legado, não mais gravado). Colunas `intercompany` (bool, default `false` — só vale pro caso automático de receita/CMV; pra `titulo_tipo=pagar` não é mais lido, ver `financeiro_intercompany_alocacoes`) e `descricao` (texto) — ver "Intercompany Rampa↔TF" |
| `financeiro_intercompany_alocacoes` | `empresa_origem` + `titulo_tipo` + `titulo_id` | Alocação manual de despesa intercompany (valor parcial + categoria de destino, nível 3 via `leaf_destino` — `codigo_grupo_destino` é derivado dele) — ver "Alocação intercompany manual" e "Categoria de destino do intercompany agora é do nível 3" |
| `financeiro_lancamentos_manuais` | `id` | Lançamentos que nunca vêm da Olist (provisões, ajustes) — `codigo_grupo` + `subitem` livre opcional |
| `financeiro_sync_status` | `empresa` (uma linha por empresa) | Progresso/estado da rotina diária financeira, mesmo padrão de `estoque_sync_status` |
| `financeiro_impostos_titulos` | `empresa` + `titulo_id` | Catalogação manual de imposto (5.01/5.02): mês de competência, confirmado, pago_manual — ver "Impostos" |
| `financeiro_titulos_revisados` | `empresa` + `titulo_id` | Checkpoint de "já avaliado" do sync de Impostos — todo título revisado, imposto ou não (nunca o catálogo de impostos, que só recebe uma parte) — ver "Checkpoint por frescor acima estava incompleto" |
| `estoque_saldo_mensal` | `empresa` + `ano` + `mes` + `produto_id` | Saldo de FECHAMENTO de cada mês, importado manualmente do relatório "Saldos em Estoque" exportado da Tiny (sem endpoint de saldo histórico na API) — ver "CMV paralelo" |
| `estoque_movimentos_mensal` | `empresa` + `tipo` + `origem_id` + `produto_id` | Compras (via OC) e vendas (via nota) do mês, por produto — alimenta o relatório de reconciliação do "CMV paralelo", nunca o DRE |
| `estoque_datas_ajustadas` | `empresa` + `tipo` + `origem_id` | Ajuste manual de data de OC/CTe (ferramenta na aba Conferência CMV) — pra OC muda o mês de classificação da compra; pra CTe é só registro, não muda número nenhum — ver "Classificação de compras passa a usar data_prevista" |
| `olist_contatos` | `id` + `empresa` | Espelho do cadastro de contatos (clientes/fornecedores) da Olist — ver "Fase 1: espelhamento Olist→Supabase" |
| `olist_vendedores` | `id` + `empresa` | Espelho do cadastro de vendedores da Olist |
| `olist_ordens_compra` | `id` + `empresa` | Espelho de TODAS as ordens de compra (qualquer situação), itens embutidos em `itens` (jsonb) |
| `olist_sync_status` | `empresa` + `entidade` | Progresso/estado dos syncs de espelho (contatos, vendedores, ordens_compra) — mesmo padrão de `estoque_sync_status`/`financeiro_sync_status` |
| `estoque_saldo_webhook` | `empresa` + `produto_id` | Saldo mais recente recebido pelo webhook de estoque da Olist (piloto, 2026-12-01) — upsert, não log histórico; ainda não lida por nenhuma tela, ver "Webhook de estoque" |
| `relatorio_cache_excluidas` | `empresa` + `tipo` + `id_olist` | Notas/pedidos que a Olist lista como válidos mas que nunca entram no relatório pela nossa regra (vf-faturamento, não-devolução, apoio em vendas, pedido com NF própria) — a reposição automática pula por 30 dias, ver "Reposição automática de nota faltante estava travada" |
| `margem_fretes_manual` | `empresa,ano,mes` único | Valor digitável (único por mês, empresa toda) da parte da Despesa com Pessoal (2.06) alocada ao bloco Fretes da Análise Complementar — ver "Análise Complementar" |

- CNPJ é a chave primária preferida (mais estável que IDs internos da Olist)
- CNPJ sempre armazenado limpo (sem `.`, `/`, `-`)
- Toda tabela correlacionada à Olist tem `empresa` (default `'rampa'`) — ver "Multi-empresa"

---

## Perfis de usuário

| Perfil | Permissões |
|---|---|
| `admin` | Acesso total — Clientes, Usuários, Importar, Estoque, Relatórios, Financeiro/DRE |
| `analista` | Clientes (leitura + edição de análise) e Estoque |
| `visualizador` | Clientes (somente leitura) |

---

## Erros conhecidos — não repetir

1. **`limiteCredito` em `dadosAdicionais`** → campo ignorado pela API, limite não atualiza
2. **Usar API V2 para escrever limite** → operação silenciosa, sem erro mas sem efeito
3. **Loop de produtos no serverless** → timeout do Vercel, mover para o frontend
4. **Não salvar novo refresh token após troca** → token expira, OAuth para de funcionar
5. **`tipo: "S"` interpretado como Serviço** → é Simples (variação), não serviço
6. **Upsert com `Prefer: resolution=merge-duplicates` pra acumular um total em cima de
   chamadas parciais** → o upsert SUBSTITUI a coluna no conflito, não soma — cada checkpoint
   sobrescrevia o total do checkpoint anterior (ver "Bug de acumulação" no Módulo Financeiro).
   Granularidade tem que ser fina o suficiente pra cada upsert ser idempotente por si só
7. **`data.itens || []` numa página de paginação contra a Olist** → uma resposta de erro
   (rate-limit, instabilidade) vira lista vazia, que o loop lê como "fim dos dados" — produto
   das páginas seguintes aparece com valor zerado, sem erro nenhum visível (ver "Página perdida
   por rate-limit" no Relatório de Estoque). Sempre checar `status !== 200` / `itens` não ser
   array e lançar erro, nunca tratar como lista vazia
8. **Assumir o limite da Olist sem confirmar no header `x-limit-api`** → o projeto rodou meses
   pausando 600ms entre chamadas (~100/min), calibrado pro número "~120/min" documentado mas
   nunca verificado — o real é 60/min (plano "Evoluir", confirmado ao vivo 2026-11-26). Isso
   gerava bloqueio todo santo dia, não só em picos de uso. E, ao bater o bloqueio, tentar de
   novo no mesmo ritmo de sempre em vez de pausar — a Olist pede explicitamente "aguarde alguns
   minutos" nesse erro. Ver "Rate limit Olist" acima pro que foi corrigido (`PACE_MS` e
   `pausaSeBloqueio`/`PADRAO_BLOQUEIO_OLIST`)
9. **Criar um caminho novo que lê de um lugar novo, sem desligar o caminho antigo que escrevia
   no lugar velho** → duplica o valor (ver "Impostos" no Módulo Financeiro: o catálogo manual de
   5.01/5.02 foi somado ao DRE antes de o sync automático parar de escrever 5.01 em
   `financeiro_mensal` — quase foi publicado assim). Toda vez que uma fonte de dado é substituída,
   o caminho antigo tem que ser explicitamente desligado (e os dados órfãos que ele já gravou,
   limpos), não só deixado "existir em paralelo" com o novo
10. **Uma chamada nova à Olist nascer sem retentativa/pausa, e um sync sem checkpoint assumir
    "cabe numa chamada só"** → ver "Sync de Impostos derrubava tudo num único 429" no Módulo
    Financeiro. Um único 429 no meio de uma listagem ou de um loop de detalhe-por-título jogava
    fora todo o progresso já feito; e, numa janela grande o bastante pra não caber no orçamento de
    uma chamada, a falta de checkpoint fazia a chamada seguinte recomeçar do título 1 pra sempre,
    nunca alcançando o fim da lista. Toda chamada nova à Olist nasce com o mesmo padrão de pausa/
    retentativa do resto do projeto, e todo sync sem garantia de caber numa chamada só precisa de
    algum checkpoint (mesmo que simples, como pular título já catalogado há pouco tempo)
11. **Checkpoint por frescor amarrado a uma tabela que só recebe ALGUNS resultados do
    processamento, não todos** → ver "Checkpoint por frescor acima estava incompleto" no Módulo
    Financeiro. A 1ª versão do checkpoint de Impostos só marcava "visto" um título que virava
    imposto de fato (só esse era upsertado); como a maioria dos títulos de contas a pagar NÃO é
    imposto, eles nunca ficavam puláveis, e a sincronização ficou travada reprocessando os mesmos
    ~122 primeiros títulos pra sempre, pra uma empresa cuja janela não tinha imposto no começo —
    mesmo bug de "nunca termina uma janela grande" (item 10), só que disparado por um padrão de
    dado que o teste anterior não cobriu. Corrigido com uma tabela PRÓPRIA só pra isso
    (`financeiro_titulos_revisados`), que grava todo título avaliado, seja imposto ou não. Um
    checkpoint por frescor só é válido se TODO item processado — qualquer que seja o resultado —
    deixar um registro de "visto"; nunca reusar uma tabela de resultado específico pra esse sinal
12. **Fila de contas a pagar de um ciclo longo só é refeita quando o ciclo é criado, nunca durante
    um "resume"** → ver "Despesa paga lançada depois na Tiny nunca aparecia" no Módulo Financeiro.
    Um título lançado na Tiny depois da fotografia inicial do ciclo (comum em títulos de
    conciliação automática — cartão, Pix — que entram com atraso) nunca era avaliado até o ciclo
    inteiro terminar. Corrigido com um catch-up: sempre que a fila de pagar já estiver vazia,
    reconsulta só a listagem (barata) e enfileira de novo qualquer id que ainda não tinha sido
    visto neste ciclo
13. **PATCH que reenvia o objeto de status inteiro sobrescreve um campo que outra função, na MESMA
    execução, já tinha atualizado via PATCH parcial próprio** → ver "ultima_tentativa_em
    congelado" no Módulo Financeiro. `salvarStatusSync`/`salvarStatus` mandavam `JSON.stringify(status)`
    inteiro a cada checkpoint; como `status` foi lido ANTES de `marcarTentativaSync` atualizar
    `ultima_tentativa_em`, todo checkpoint reenviava o valor velho e desfazia a atualização —
    congelando esse campo pra sempre a partir do primeiro "resume" de um ciclo, e quebrando (de
    outro jeito) a mesma proteção contra reinício indevido que o fix de "Catálogo grande não
    termina em 1 chamada" tinha implementado. Um campo com dono único nunca deve viajar dentro do
    payload de uma função que lê-e-regrava o resto do estado
14. **Função de escrita compartilhada (`upsertMensal`) sem checar status HTTP** → ver "Bug achado
    no mesmo teste: upsertMensal..." no Módulo Financeiro. Usada por CMV, receita por NF e contas a
    pagar ao mesmo tempo — uma falha silenciosa nela (sem log, sem retentativa) perdia dado em
    qualquer um dos três fluxos sem deixar rastro. Mesma categoria do erro 7/10/11, só que numa
    função de ESCRITA no próprio Supabase, não de leitura da Olist — "é só gravar no nosso banco"
    não dispensa checar a resposta
15. **Buffer (`lote`) compartilhado entre fases que empilham objetos de formato diferente, sem
    flush explícito entre elas** → ver "Bug achado fechando setembro" no Módulo Financeiro. A fase
    de pagar e a de CMV gravam no mesmo array `lote`; se uma fase esvaziar a fila sem bater o
    checkpoint exato, os itens dela ficam presos até a próxima fase empilhar um formato diferente
    em cima — o primeiro upsert dessa mistura quebra inteiro (`PGRST102`). Qualquer buffer
    compartilhado entre fases de formato diferente precisa de um flush explícito na transição, não
    só nos próprios checkpoints de cada fase
16. **Revalidação que só REMOVE id inválido, nunca REPÕE id válido faltante** → ver
    "Revalidação passa a REPOR nota/pedido faltante" no Relatório de Vendas. Uma falha de coleta
    (rate-limit, timeout) deixava nota/pedido de fora do cache pra sempre — a revalidação de
    situação só comparava pra remover o que tinha ficado inválido, nunca pra repor o que faltava
    (`idsFaltantes = idsValidos - idsCache`), então o mesmo buraco se repetiu 3 vezes
    (representação de outubro, produto+representação de 14-15/09, representação de 9 pedidos de
    setembro) antes de ser corrigido na raiz. Qualquer revalidação contra uma listagem "fonte da
    verdade" precisa comparar nos dois sentidos — o que sobra (inválido, remover) E o que falta
    (válido, repor) — nunca só um lado
17. **Checkpoint final de uma chamada incompleta substituía `status.pendentes` inteiro em vez de
    atualizar só as filas** → ver "Setembro não batia entre Relatório de Vendas e DRE" no Módulo
    Financeiro. Isso apagava `idsVistosPagar`/`periodosPagar` (escritos pelo catch-up de contas a
    pagar) a cada chamada que não terminava — a chamada seguinte via esses campos como vazios e
    reenfileirava a janela de vencimento inteira de novo, nunca convergindo. Um checkpoint parcial
    nunca deve substituir o objeto de estado inteiro — só as chaves que ele de fato processou
18. **Função de receita por NF nunca apagava sua própria linha antiga antes de regravar** → ver
    mesma seção acima. `sincronizarReceitaPorNotasFiscais` fazia upsert de `nf_produto`/
    `nf_servico`/`devolucao` direto do `relatorio_cache` atual, sem nunca ter um DELETE por
    período antes (diferente do bloco de CMV, logo abaixo no mesmo arquivo, que sempre teve esse
    DELETE) — uma nota removida do cache depois (cancelada, ou excluída por regra nova) ficava
    órfã pra sempre em `financeiro_mensal`, inflando a receita. Mesmo padrão de "upsert nunca
    apaga" (itens 6/9/11), só que num lugar que nunca tinha sido corrigido porque nunca tinha sido
    reprocessado de verdade depois que uma nota saía do cache
19. **Um fix de paginação (item 7) aplicado num arquivo não propaga sozinho pros outros que usam
    o mesmo padrão** → ver "2 bugs reais no catch-up de idsFaltantes" no Relatório de Vendas.
    `buscarPaginaNotas`/`buscarPaginaNotasServico`/`buscarPaginaPedidos`
    (`api/_lib/relatorio-coleta.js`) nunca tinham ganho a checagem de "resposta sem `retorno` =
    erro, nunca lista vazia" que `api/estoque.js`/`api/financeiro.js` já tinham — mesmo sendo o
    mesmíssimo padrão de paginação contra a Olist. 6 pedidos de representação de um mês sumiram
    do cache por causa disso. Além disso, o catch-up de `idsFaltantes` pra nota "produto" lia
    `detalhe.valor` (campo que não existe no detalhe da Olist — o certo é `valor_nota`, mesmo
    nome já usado pro caso "devolução" ali do lado) e gravava R$0,00 sem erro nenhum. Ao corrigir
    um padrão recorrente num arquivo, procurar os outros arquivos que repetem o mesmo trecho de
    código antes de considerar o bug fechado
20. **Um id que "continua válido" e "já está no cache" nunca era revisitado — mesmo quando um
    CAMPO dele (não a existência) precisava ser corrigido** → ver "Vendedor da NF ≠ vendedor do
    pedido de origem" no Relatório de Vendas e "Trava contra deriva de mês" nos bugs do
    `mesFechamento`. `revalidarPedidos` só sabia remover id inválido e repor id faltante — uma
    `data_prevista` corrigida na Tiny DEPOIS de o pedido já estar cacheado nunca atualizava o mês
    salvo. `revalidarNotas`/`revalidarNotasServico` tinham o mesmo problema pro vendedor: como a
    Olist não deixa editar vendedor de NF emitida, a única correção é manual (tela de Alterações),
    mas ela só surtia efeito numa nota ainda não cacheada, nunca numa já sincronizada. As duas
    revalidações agora também comparam o conteúdo da linha já cacheada contra a fonte atual
    (listagem da Olist, ou a correção manual) e corrigem com PATCH parcial quando diverge. Um
    mecanismo de revalidação que só decide "existe ou não existe" não basta quando o dado que pode
    mudar é um CAMPO da linha, não a linha inteira
21. **Rotina que roda perto do `maxDuration` da Vercel, sem prazo interno** → ver "Cron de
    Relatórios morria por tempo". A Vercel mata a função no limite sem passar por nenhum `catch` —
    nada salvo, nenhum erro gravado, só a `ultima_tentativa_em` como pista. Medir o tempo real de
    cada etapa (não estimar), manter folga grande (de madrugada a Olist é mais lenta), separar
    etapas pesadas em chamadas diferentes, ter prazo interno que para antes do limite e um alarme
    que grava erro se mesmo assim não terminar, e toda chamada HTTP com timeout
22. **Ler uma tabela do Supabase sem paginar** → o PostgREST corta em 1.000 linhas em silêncio
    (nem erro, nem aviso; `limit` maior que isso não vale). Qualquer leitura que possa passar de
    1.000 linhas (listas de ids pra comparação, períodos longos) usa `lerTodasLinhasSupabase` —
    ver "Reposição automática de nota faltante estava travada". Relacionado: uma reposição com
    orçamento de tempo precisa pular o que já sabe que nunca vai entrar, senão gasta o orçamento
    sempre nos mesmos itens

---

## Checklist antes de alterar qualquer código de API

- [ ] A operação é leitura ou escrita?
- [ ] Estou usando V2 para leitura e V3 para escrita?
- [ ] O payload V3 tem `limiteCredito` na raiz?
- [ ] Se alterei `getAccessToken()`, foi só em `api/_lib/olist-auth.js`?
- [ ] Limite zero está sendo convertido para R$1,00?
- [ ] Loops pesados estão no frontend, não no serverless?
- [ ] Esse endpoint fala com a Olist ou com uma tabela correlacionada? Se sim, aceita e
      propaga `empresa` (default `"rampa"`), e usa `api/_lib/empresas.js`/`olist-auth.js`?
