# Plano de Otimização de Arquitetura — Consulta-Olist (2026-11-27)

## Sobre este documento

Análise crítica da arquitetura atual (base: [`docs/arquitetura-atual.md`](arquitetura-atual.md)
e o histórico de decisões do `CLAUDE.md`), com um plano concreto pra reduzir a dependência do
app da API da Olist — menos chamadas, menos tempo de resposta sujeito à Olist estar
disponível/rápida, e uma base local (Supabase) de onde qualquer funcionalidade nova possa ser
construída sem precisar ir à Olist de novo.

Este documento é uma **proposta**, não uma decisão tomada — cada fase tem um custo/risco que
cabe ao Rafael avaliar antes de eu começar a implementar qualquer parte dela.

**Revisão de 2026-11-27**: adicionada a seção 2 (inventário completo dos recursos da API da
Olist v3, não só o que o código de hoje já usa) — pedido do Rafael, pra que o plano não fique
só reativo ao que já existe, e sim pensado também pra necessidades futuras ainda não escritas.
Na mesma revisão, o Rafael confirmou uma direção concreta de expansão (seção 2.1): uma
possível força de vendas própria, com e-commerce B2B, no lugar do Mercos — isso muda quais
recursos da seção 2 eram "fora de escopo" e deixaram de ser.

## 1. O diagnóstico, em uma frase

O projeto já usa o padrão certo (espelhar dado da Olist no Supabase, sincronizar incremental)
em **alguns** módulos — mas de forma inconsistente: às vezes a Olist é consultada ao vivo a
cada clique do usuário, às vezes o espelho existe mas só guarda o resultado já *processado*
(perdendo o dado cru por trás), e cada módulo reinventou seu próprio mecanismo de
sincronização em vez de compartilhar um só.

## 2. Inventário completo de recursos da API da Olist v3 (não só o que o app já usa)

Levantado direto da especificação oficial da API v3 (33 categorias de recurso) — não da
documentação de guia, que costuma estar incompleta. Objetivo: separar "o que já usamos",
"o que não usamos mas pode valer a pena" e "o que não tem a ver com este app", pra o modelo de
dados da seção 4 não ficar limitado ao que o código de hoje já conhece.

| Recurso na API | Usado hoje? | Vale espelhar? | Por quê |
|---|---|---|---|
| Contatos | Sim (ao vivo) | **Sim** — já no plano | Base de clientes/fornecedores (seção 4). |
| Produtos | Sim (parcial, `estoque_catalogo`) | **Sim** — já no plano | Falta só o saldo (seção 4). |
| Estoque | Sim (ao vivo) | **Sim** — já no plano | Saldo por produto (seção 4). |
| Depósitos | Indireto (afeta cálculo de saldo) | Talvez, mais pra frente | Só relevante se um dia precisarmos de saldo *por depósito/loja*, não só total. Hoje o total já basta. |
| Ordem de Compra | Sim (ao vivo) | **Sim** — já no plano | Seção 4. |
| Contas a pagar | Sim (parcial) | **Sim** — já no plano | Seção 4. |
| Contas a receber | Sim (parcial) | **Sim** — já no plano | Seção 4. |
| Notas | Sim (parcial, `relatorio_cache`) | **Sim** — já no plano | Notas de venda/serviço/devolução/representação/águia (seção 4). |
| Categorias / Categorias de receita e despesa | Sim (`financeiro_categorias`) | Já resolvido | — |
| **Vendedores** | **Indireto** — só o nome do vendedor vem junto de notas/pedidos; não existe espelho do cadastro de vendedor da Olist em si (`vendedor_responsavel` é uma tabela nossa, de mapeamento manual, não um espelho) | **Sim — achado nesta revisão** | Ter o cadastro de vendedor da Olist (id, nome, ativo/inativo, talvez comissão) deixaria de depender só do texto livre do nome pra cruzar informação — hoje, se um vendedor for renomeado na Tiny, qualquer relatório que agrupa "por nome" pode quebrar silenciosamente. Baixo esforço, baixo risco. |
| **Caixa / Extrato Bancário / Contas Bancárias / Contas Financeiras** | **Não** — `/caixa` já foi tentado e devolveu 403 (sem permissão no token atual, documentado no CLAUDE.md) | **Sim, em potencial — o maior achado desta revisão** | Hoje o DRE trabalha só com títulos de contas a pagar/receber (visão "deveria ter entrado/saído"), nunca com o extrato bancário real (visão "o que de fato entrou/saiu da conta"). Ter o extrato bancário espelhado abriria caminho pra uma conciliação de caixa de verdade — mas está bloqueado hoje pela mesma falta de permissão de app que já impede `/caixa` (ver CLAUDE.md, seção "Fonte de cada grupo"). Só o Rafael pode resolver isso, ampliando o escopo do app no painel da Tiny — não é implementação, é uma decisão/ação dele primeiro. |
| Lista de Preços | Não | Baixa prioridade | Só relevante se um dia o app tratar de precificação de venda, não só custo/margem. Não é o caso hoje. |
| Marcas | Não | Baixa prioridade | Agrupamento de marca de produto — nenhum módulo hoje precisa disso. |
| Tags de Produtos / Grupos de Tags | Não | Baixa prioridade | Sem uso identificado hoje. |
| Formas de pagamento / Formas de recebimento / Meios de recebimento | Não | Baixa prioridade | Só relevante junto com Caixa/Extrato Bancário — se aquele vier, revisitar estes. |
| Pedidos (venda) | Parcial — só os filtrados pra representação/águia | **Sim, se a força de vendas avançar** — ver 2.1 | Hoje só entra pedido quando é representação/águia. Um espelho completo de pedido (ciclo de vida, não só o resultado em nota) é exatamente o que uma força de vendas própria precisaria ler/escrever. |
| Lista de Preços, Formas de pagamento, Formas de recebimento, Meios de recebimento, Orçamentos | Não | **Reclassificado — ver 2.1** | Deixam de ser "baixa prioridade sem uso" se a força de vendas/e-commerce B2B sair do papel: um pedido B2B precisa de tabela de preço, forma de pagamento e, antes dele, muitas vezes um orçamento. |
| CRM, Ordem de Serviço, Expedição, Logística, Separação, Intermediadores, Dados da empresa, Usuarios (da Tiny) | Não | **Fora de escopo por enquanto** | Mesmo com a força de vendas, esses continuam sem uso claro hoje (fluxo de expedição/logística da Tiny, CRM genérico, marketplace) — revisitar só quando o desenho da força de vendas estiver concreto, não agora. |

**Os achados que mudam o plano**: `Vendedores` (fácil, baixo risco, resolve uma fragilidade
real de hoje), `Caixa/Extrato Bancário` (alto valor potencial pro Financeiro, mas trancado
atrás de uma permissão que só o Rafael pode destrancar — ver Fase 5 na seção 10), e o grupo
de recursos de **Pedidos/Preço/Pagamento** (que só vira prioridade se a força de vendas da
seção 2.1 avançar de intenção para projeto).

### 2.1 Direção de expansão confirmada: força de vendas própria + e-commerce B2B

O Rafael confirmou que pretende expandir bastante o uso deste app, citando como exemplo
concreto: **substituir o Mercos por uma força de vendas própria, com e-commerce B2B**. Isso
não é só "mais uma função" — muda o que vale a pena espelhar desde já:

- **Pedidos completo** (não só o filtrado pra representação/águia) deixa de ser dispensável —
  é o núcleo de qualquer força de vendas (criar pedido, acompanhar status, histórico por
  cliente/vendedor).
- **Criação de pedido via API v3** (escrita, não só leitura) entra no radar — hoje o projeto
  só escreve na Olist pra limite de crédito e custo de produto; uma força de vendas escreveria
  pedidos. É uma categoria de risco nova (escrita em produção, não só leitura/espelho) que os
  módulos atuais não têm.
- **Lista de Preços e Formas de pagamento/recebimento** passam a ser relevantes — um pedido
  B2B precisa saber a tabela de preço do cliente e como ele vai pagar.
- **`olist_contatos`, `olist_produtos` (+ saldo) e `olist_vendedores`** (já propostos nas
  seções 2/5) deixam de ser "só uma otimização de hoje" e passam a ser **pré-requisito direto**
  de uma força de vendas — ela precisaria exatamente dessas três bases (cliente, produto
  disponível, vendedor) pra existir. Isso é um argumento a mais pra priorizar esses três na
  Fase 1 (seção 10), independente da força de vendas sair do papel ou não.
- **Rate limit da Olist**: o Mercos hoje consome uma parte do teto de 60 req/min da conta
  Rampa (documentado no CLAUDE.md, seção "Integrações externas que também usam a conta
  Olist"). Se o Mercos for substituído, esse consumo não desaparece — ele migra pra dentro do
  nosso próprio app (toda consulta de preço/estoque/cliente que um vendedor fizer numa força
  de vendas nossa também gasta desse mesmo teto). Isso reforça, ainda mais, a importância de
  os vendedores lerem de um espelho local (`olist_contatos`/`olist_produtos`) em vez de ao
  vivo — senão a força de vendas nova vira a maior fonte de chamadas do projeto, não a menor.
- **Confirmado pelo Rafael**: o conjunto de ferramentas achado nesta sessão (busca de
  clientes/pedidos/produtos, criação de pedido, ranking de vendedores, carteira e perfil de
  cliente) é o **próprio Mercos**, conectado aqui no Claude como plugin — não é parte da
  Olist. Olist e Mercos são sistemas independentes, integrados entre si; o Mercos existe
  porque tem funcionalidades que a Olist não tem (CRM/gestão de força de vendas). Isso é
  exatamente o sistema que uma força de vendas própria pretenderia substituir.
- **Consequência prática**: antes de desenhar uma força de vendas do zero, vale usar esse
  mesmo conector Mercos (já disponível aqui) pra **mapear com precisão o que o Mercos faz que
  a Olist não faz** — é esse gap específico, e só ele, que uma força de vendas própria
  precisaria cobrir. Isso é trabalho pra quando essa direção virar projeto de verdade, não
  agora; registrado aqui pra não ser esquecido.

Isso não entra como uma fase nova agora (é direção, não projeto definido) — fica registrado
aqui pra influenciar a prioridade das fases que já existem (seção 10) e pra não ser esquecido
quando a força de vendas for de fato desenhada.

## 3. Onde a Olist é consultada ao vivo hoje (por entidade)

| Entidade | Espelhada no Supabase hoje? | Quando é consultada ao vivo | Frequência típica |
|---|---|---|---|
| **Contatos/clientes** (cadastro) | **Não** — só a nossa própria análise de crédito (`analises_credito`) | Toda busca na aba Clientes, toda busca de CNPJ na Importar/Relatórios | Alta — a cada busca digitada por um analista |
| **Limite de crédito** (do contato) | Não (nem deveria — ver seção 4) | Toda vez que um analista abre o modal de um cliente | Média — por clique, não por busca |
| **Produtos (cadastro + elegibilidade)** | **Sim**, bem resolvido (`estoque_catalogo`) | Só no sync diário/manual | Baixa |
| **Saldo em estoque** (quantidade) | **Não** | Toda vez que a aba Estoque é aberta (lote de até ~800 produtos, paginado) | Média-alta — por abertura de aba, não por produto |
| **Ordens de compra pendentes** | **Não** | Toda vez que a aba Estoque é aberta, e de novo no sync do CMV Paralelo | Média-alta |
| **Contas a pagar/receber** | **Parcialmente** — só o resultado já classificado (`financeiro_mensal`), nunca o título cru | Sync diário (sempre revisita a janela de 2 meses, mais frescor de 5 dias) | Baixa (automatizada), mas cara por rodada (centenas de títulos) |
| **Notas fiscais (cabeçalho)** | **Sim** (`relatorio_cache`) | Sync diário + coleta manual | Baixa |
| **Notas fiscais (itens/CMV)** | **Não** — refeito 2-3x em lugares diferentes | Sync financeiro (CMV), sync do CMV Paralelo (compras/vendas) | Baixa, mas redundante |
| **Categorias financeiras** | **Sim**, bem resolvido (`financeiro_categorias`) | Sync diário | Baixa |
| **Vendedores** (cadastro) | Não (só o nome, via texto livre) | Nunca isolado — vem embutido em notas/pedidos | — |
| **Caixa/extrato bancário** | Não, e hoje nem é possível (403) | — | — |

**O padrão que mais chama atenção**: contatos/clientes é a funcionalidade mais usada do app
(é literalmente a aba padrão, a razão original do projeto existir) e é a única que **nunca**
foi espelhada — toda busca de um analista, o dia inteiro, bate direto na Olist V2.

## 4. Princípio norteador: o que pode ser espelhado e o que tem que ficar ao vivo

Nem tudo deve virar cache. A régua é: **dado que muda raramente e que, se estiver um pouco
atrasado, não causa problema real** → espelha. **Dado que precisa estar exato no momento da
decisão** → fica ao vivo, mas só na operação pontual que realmente precisa dele, nunca na
busca/listagem.

- **Cadastro de cliente** (nome, CNPJ, telefone, endereço, situação) muda raramente → espelha.
- **Limite de crédito** é o dado mais sensível do app — é literalmente o motivo do app
  existir, e pode ser alterado direto na Tiny por outra pessoa, fora do nosso app. **Continua
  ao vivo**, mas só quando o analista abre o cliente específico (1 chamada, não uma por linha
  da lista).
- **Saldo em estoque** muda a cada venda/compra — não dá pra manter "sempre certo" sem
  webhook real; mas um analista olhando a aba não precisa de precisão ao segundo, precisa de
  precisão "de poucos minutos atrás". Vale um cache com TTL curto, não necessariamente um
  espelho 1x/dia como o catálogo.
- **Ordens de compra, contas a pagar/receber, notas fiscais, vendedores** mudam quando alguém
  lança algo na Tiny — não em tempo real do ponto de vista do nosso uso (ninguém precisa ver
  uma compra lançada há 30 segundos). Um espelho sincronizado algumas vezes ao dia é
  suficiente.
- **Extrato bancário/caixa**, se um dia for liberado, provavelmente merece o mesmo tratamento
  de contas a pagar/receber (espelho + sync diário) — não precisa ser tempo real pra servir de
  conciliação.

## 5. Modelo de dados proposto

Seguindo o princípio que o Rafael já trouxe — **uma tabela por entidade da Olist, incrementada
com mais colunas quando preciso, em vez de tabela nova pra cada necessidade nova** — e dando
nome consistente (prefixo `olist_`) pra deixar claro "isso é um espelho de algo que existe na
Olist", separado das tabelas que são do app em si (`financeiro_*`, `usuarios`, etc.).

| Tabela proposta | Status | O que muda |
|---|---|---|
| `olist_contatos` | **Nova** | Cadastro de cliente/fornecedor (nome, cnpj, situação, vendedor, telefone, endereço, empresa). Alimenta a busca/listagem da aba Clientes, Importar e a busca de CNPJ em Relatórios — hoje, 3 lugares que batem na Olist ao vivo pra pesquisar a mesma coisa. |
| `estoque_catalogo` → renomear conceitualmente pra "o cadastro completo de produto" | **Já existe, expandir** | Já tem cadastro + elegibilidade + custo. Falta só o saldo em estoque (próxima linha) pra virar o espelho completo de produto. |
| `olist_estoque_saldo` | **Nova** (ou campo novo em `estoque_catalogo` com timestamp de atualização) | Snapshot da quantidade disponível por produto, atualizado por um sync com TTL curto (ver seção 6), não a cada abertura da aba. |
| `olist_ordens_compra` (+ itens, como tabela filha ou jsonb) | **Nova** — exatamente o exemplo que o Rafael deu | Substitui as 2 chamadas live hoje (Estoque + CMV Paralelo) por uma leitura local nos dois lugares. |
| `olist_contas_pagar` / `olist_contas_receber` | **Nova** — espelho cru, 1 linha por título | Hoje só existe o resultado já classificado (`financeiro_mensal`). Ter o título cru localmente permite reclassificar/reprocessar o DRE **sem nenhuma chamada à Olist**, e abre caminho pra qualquer relatório futuro de contas a pagar/receber sem depender da Olist. `financeiro_mensal` passaria a ser *derivada* desta tabela, calculada localmente. |
| `olist_notas_fiscais` + `olist_notas_fiscais_itens` | **Expandir o que já existe** (`relatorio_cache` guarda só o cabeçalho) | Cobre **notas de venda, devoluções, serviço, representação e águia** — são os mesmos 5 tipos que `relatorio_cache` já guarda hoje (coluna `tipo`), só falta o item (produto × quantidade × custo), que hoje é buscado ao vivo em 2-3 sincronizações diferentes, cada uma repetindo a mesma chamada à Olist pra uma nota que já foi vista antes. |
| `olist_fretes_ctes` (hoje `estoque_fretes_ctes`) | **Já existe, mas estreito** | Hoje só guarda CTe que o sync já conseguiu ligar a uma ordem de compra (pro rateio de frete do CMV Paralelo) — não é um espelho geral de CTe, é um caso particular. Se aparecer outro uso pra CTe além do frete de compra, vale generalizar essa tabela pra guardar toda CTe de entrada, ligada ou não a uma OC, em vez de criar outra tabela nova. |
| `olist_vendedores` | **Nova — achado nesta revisão** | Cadastro de vendedor da Olist (id, nome, ativo). Baixo esforço: é uma listagem só, sem detalhe por item. Resolve a fragilidade de hoje (cruzar relatório só pelo nome em texto livre). |
| `olist_extrato_bancario` / `olist_contas_bancarias` | **Bloqueada — depende de permissão** | Só vira viável se o Rafael ampliar o escopo do app no painel da Tiny (mesma barreira que já existe pra `/caixa`, documentada no CLAUDE.md). Ver Fase 5. |
| `financeiro_categorias` | Já bem resolvido | Nenhuma mudança — é o exemplo de como as outras tabelas deveriam funcionar. |

## 6. Como manter os espelhos atualizados com o mínimo de chamadas

### 6.1 Webhooks da Olist — pesquisado, precisa confirmar ao vivo

A documentação pública da Olist (`dev.olist.com`) descreve um mecanismo de notificação com
pelo menos o tópico de **pedidos** (dispara quando um pedido é criado ou atualizado). Uma
integração de terceiros (VNDA) usa notificações separadas para **estoque, produtos, rastreio,
nota fiscal e preço** — sugerindo que esses tópicos também existem. Por outro lado, pelo menos
um integrador de cobranças relata que a **API v3 não expõe webhook de contas a receber** —
só dá pra sincronizar por ciclo periódico.

Isso bate com o princípio da seção 4: os tópicos com webhook aparente são justamente os de
cadastro/baixa frequência de mudança (produto, preço, nota) ou evento discreto (pedido) —
não os financeiros.

**Isso precisa ser confirmado ao vivo**, do mesmo jeito que todo o resto deste projeto já
trata a documentação da Olist como ponto de partida, nunca como verdade — a prática
estabelecida no `CLAUDE.md` é sempre testar contra a conta real antes de confiar. O lugar
certo pra confirmar é o painel de apps da própria Tiny (mesmo painel onde hoje se vê os ~48
escopos de permissão do nosso app OAuth) — procurar por "Webhooks" ou "Notificações". Não fiz
essa verificação ainda porque exige acesso ao painel da conta, que é só do Rafael.

### 6.2 Na ausência de webhook confirmado: generalizar o padrão que já existe

O projeto já tem, espalhado em 3 lugares diferentes (catálogo de estoque, sync financeiro,
impostos), a mesma receita: checkpoint de progresso + "frescor" (não revisita um item visto
há menos de N dias) + retentativa com pausa em bloqueio. Isso **já é** um motor de
sincronização incremental — só nunca foi extraído como um só mecanismo reutilizável.

Proposta: criar um helper comum (`api/_lib/sync-incremental.js`) com essa receita genérica
(buscar lista → filtrar quem precisa revisita por frescor → processar com checkpoint →
retomar na próxima chamada), parametrizado por entidade. Isso reduz a chance do mesmo bug
("checkpoint que nunca avança", "upsert que não apaga") aparecer de novo numa sincronização
nova, porque a lógica de resiliência passa a existir uma vez só, não uma vez por entidade.

### 6.3 Cache com TTL curto pra saldo de estoque

Diferente dos outros espelhos (1x/dia ou sob demanda), saldo em estoque muda o dia inteiro.
Em vez de "sempre ao vivo" ou "só 1x/dia", um meio-termo: guardar o último saldo lido com
timestamp, e só ir à Olist de novo se fizer mais de alguns minutos desde a última leitura
(parametrizável). Isso não elimina as chamadas, mas elimina a repetição quando duas pessoas
abrem a aba Estoque em sequência rápida, ou quando a mesma pessoa recarrega a página.

## 7. Impacto nos módulos existentes

- **Clientes/Importar**: busca/listagem passa a ler `olist_contatos` (Supabase, instantâneo).
  Abrir um cliente específico continua indo à Olist pro limite de crédito — sem mudança de
  comportamento percebido, só menos chamadas na busca.
- **Estoque**: catálogo já é local; saldo passa a ter TTL em vez de sempre ao vivo; ordens de
  compra pendentes passam a ler `olist_ordens_compra`.
- **Financeiro/DRE**: a maior refatoração. `montarDRE` passaria a ler `olist_contas_pagar`/
  `olist_contas_receber` (locais) e aplicar a classificação (regime, grupo, leaf) como um
  cálculo local — o sync diário vira só "atualizar o espelho cru", separado de "classificar
  pro DRE". Isso simplifica o `api/financeiro.js` (hoje com ~65 funções fazendo as duas coisas
  misturadas) e torna qualquer ajuste de regra de classificação **instantâneo** (recalcula
  local, sem esperar o próximo sync nem gastar uma chamada à Olist). Se o extrato bancário um
  dia for liberado (seção 2), esse é o módulo que ganharia uma conciliação de caixa real.
- **CMV Paralelo**: compras/vendas do mês passam a vir de `olist_ordens_compra` e
  `olist_notas_fiscais_itens` locais — o botão "Sincronizar" continua existindo, mas passa a
  sincronizar o espelho geral (reaproveitado por todo o app), não uma cópia paralela só pra
  essa tela.
- **Relatórios**: já é o módulo mais próximo do ideal — ganha a consolidação de itens de nota
  compartilhada com o CMV, e pode passar a agrupar por `olist_vendedores` em vez de texto livre.

## 8. Funcionalidades novas, sem chamada à Olist

Esse é o ganho que o Rafael pediu diretamente: qualquer função nova (um dashboard, um
relatório, uma automação) que só precise de dado que já está em algum `olist_*` pode ser
construída **inteiramente em cima do Supabase**, sem nenhuma chamada nova à Olist — a função
nova só define sua própria consulta/agregação sobre tabelas que já existem e já são mantidas
atualizadas por sync que roda de qualquer forma, pros módulos que já existem. Quanto mais
completo o inventário da seção 2 for coberto com o tempo, maior a chance de uma função nova
já encontrar o dado que precisa, sem esperar por um sync novo.

## 9. Riscos e trade-offs (pra decidir de olhos abertos)

- **Dado espelhado é sempre "de um tempo atrás"**, nunca exatamente agora — aceitável pra
  quase tudo (seção 4), mas é uma mudança de expectativa que vale alinhar antes, não descobrir
  depois que alguém notou um número "desatualizado" sem saber por quê.
- **Essa é uma migração grande, não um ajuste pontual** — toca o módulo mais complexo do
  projeto (Financeiro/DRE), que já teve várias rodadas de bug corrigido por causa de nuances
  da própria Olist (ver "Erros conhecidos" no CLAUDE.md). Qualquer fase que toque ali precisa
  ser validada contra os números já conhecidos (ex: o DRE de outubro/2026 da Rampa, já
  conferido manualmente várias vezes) antes de trocar a fonte de dado por baixo.
  **Vai gastar bastante consumo de agente pra implementar com o cuidado que o módulo exige** —
  é trabalho real de refatoração, não uma tarefa rápida.
- **Mais tabelas = mais sincronizações pra manter saudáveis** — mesmo sem webhook, cada
  entidade nova espelhada é mais um lugar onde um sync pode falhar silenciosamente se não
  seguir a mesma disciplina (status persistido, checkpoint, retentativa) já estabelecida no
  projeto. Isso vale também pras duas entidades novas desta revisão (vendedores é barato;
  extrato bancário, se vier, não é).
- **O limite de 60 req/min da Olist não desaparece** — ele só passa a ser gasto no sync
  (previsível, fora do horário de uso) em vez de no uso (imprevisível, na hora que o analista
  está trabalhando). Isso é uma melhoria real de experiência, mas não "elimina" o limite.
- **Webhook, se existir de verdade, também tem custo**: um endpoint novo que recebe eventos da
  Olist ainda conta pro limite de 12 funções serverless do Hobby, precisa de validação de
  autenticidade do payload, e precisa ser resiliente a evento duplicado/fora de ordem — não é
  "de graça" só porque reduz chamadas de leitura.
- **A Olist continua sendo a única fonte de verdade pra escrita** — nada disso muda onde o
  limite de crédito, o lançamento de uma compra, etc. são de fato registrados. O espelho é só
  pra leitura.

## 10. Plano de implementação em fases

Ordenado por impacto (volume de chamadas eliminadas × frequência de uso) dividido pelo
risco/esforço de cada mudança.

**Fase 1 — maior impacto, menor risco**
- `olist_contatos`: espelha cadastro de cliente, sync incremental, busca/listagem passa a ler
  daqui. Maior volume de chamadas eliminadas (é o uso mais frequente do app) e menor risco
  (não toca em nenhuma lógica de crédito/DRE — só pesquisa).
- `olist_ordens_compra`: exatamente o exemplo que o Rafael deu, net-new, sem substituir
  nenhuma lógica de classificação complexa.
- `olist_vendedores`: achado desta revisão, o mais barato de todos (listagem simples, sem
  detalhe por item) — bom pra entrar junto nesta fase.
- **Essas três tabelas (`olist_contatos`, `olist_produtos`/saldo, `olist_vendedores`) são
  também o pré-requisito direto de uma futura força de vendas** (seção 2.1) — mais um motivo
  pra priorizá-las agora, independente dessa direção se concretizar ou não.

**Fase 2 — maior esforço, maior ganho estrutural**
- `olist_contas_pagar`/`olist_contas_receber` crus + `financeiro_mensal` passa a ser derivada
  localmente. Essa é a fase que precisa de validação cuidadosa contra os números já conferidos
  do DRE antes de trocar a fonte.

**Fase 3 — depende de confirmação externa**
- Investigar webhooks reais no painel da Tiny (precisa do Rafael). Se existir pra
  produtos/preço/estoque/pedidos, pilotar num só tópico antes de expandir.
- Consolidar itens de nota fiscal (`olist_notas_fiscais_itens`) compartilhado entre CMV e CMV
  Paralelo.

**Fase 4 — refinamento**
- Cache com TTL pro saldo de estoque.
- Extrair o motor de sync incremental genérico (`_lib/sync-incremental.js`) e migrar os syncs
  existentes (catálogo, financeiro, impostos) pra ele — reduz duplicação, não muda
  comportamento visível.

**Fase 5 — depende de decisão/ação do Rafael, fora do nosso código**
- Pedir (ou verificar como pedir) ampliação do escopo do app no painel da Tiny pra liberar
  `/caixa`/extrato bancário/contas bancárias. Só depois disso faz sentido desenhar
  `olist_extrato_bancario` de verdade — sem a permissão, é especulação.

Cada fase é independente — dá pra parar depois da Fase 1 e já ter o ganho mais visível
(busca de cliente instantânea) sem se comprometer com a parte mais arriscada (Fase 2), e a
Fase 5 pode avançar em paralelo com qualquer outra, já que depende só do Rafael, não de mim.

## Sources
- [Notification Mechanism — dev.olist.com](https://dev.olist.com/en/guides-and-tutorials/overview/notification-mechanism) (webhook de pedidos)
- [Olist (Tiny) — docs.dunning.kobana.com.br](https://docs.dunning.kobana.com.br/en/integracoes/olist) (relato de ausência de webhook de contas a receber na v3)
- Especificação OpenAPI da API v3 (`erp.olist.com/public-api/v3/swagger/swagger-mintlify.json`) — base do inventário de 33 recursos na seção 2
