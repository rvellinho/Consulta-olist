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

**Status (2026-11-27): Fase 1 implementada, testada ao vivo e commitada** (commit `cb8e378`,
ainda não enviado ao GitHub). `olist_contatos`, `olist_vendedores` e `olist_ordens_compra`
existem, com sync próprio, e os três pontos de leitura mais frequentes (busca de Clientes,
relatório de Estoque, cálculo de compras do CMV Paralelo) foram religados pro espelho — ver
seção 10 pro detalhe do que ficou de fora dela e seção 3/5 pro estado atualizado de cada
tabela. As fases 2-5 continuam como proposta, não implementadas.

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
| **Contatos/clientes** (cadastro) | **Sim, desde 2026-11-27** (`olist_contatos`) — busca/listagem da aba Clientes e Relatórios lê daqui | Só o detalhe do cliente (`?id=`, limite de crédito) e o lookup por CNPJ *dentro* do lote de `api/importar.js` (não foi rewired nesta fase) | Ainda alta pro caso do Importar; baixa pro resto |
| **Limite de crédito** (do contato) | Não (nem deveria — ver seção 4) | Toda vez que um analista abre o modal de um cliente | Média — por clique, não por busca |
| **Produtos (cadastro + elegibilidade)** | **Sim**, bem resolvido (`estoque_catalogo`) | Só no sync diário/manual | Baixa |
| **Saldo em estoque** (quantidade) | **Não** | Toda vez que a aba Estoque é aberta (lote de até ~800 produtos, paginado) | Média-alta — por abertura de aba, não por produto |
| **Ordens de compra pendentes** | **Sim, desde 2026-11-27** (`olist_ordens_compra`, qualquer situação) | Só no sync próprio (full refresh, cabe numa chamada) | Baixa |
| **Vendedores** (cadastro) | **Sim, desde 2026-11-27** (`olist_vendedores`) | Só no sync (junto com contatos) | Baixa |
| **Contas a pagar/receber** | **Parcialmente** — só o resultado já classificado (`financeiro_mensal`), nunca o título cru | Sync diário (sempre revisita a janela de 2 meses, mais frescor de 5 dias) | Baixa (automatizada), mas cara por rodada (centenas de títulos) |
| **Notas fiscais (cabeçalho)** | **Sim** (`relatorio_cache`) | Sync diário + coleta manual | Baixa |
| **Notas fiscais (itens/CMV)** | **Não** — refeito 2-3x em lugares diferentes | Sync financeiro (CMV do DRE: 1 chamada V2 por nota, `buscarDetalheNotaVendaV2`/`calcularCmvNota`), sync do CMV Paralelo (compras/vendas, idem, item a item) | Baixa, mas redundante — **nota**: desde 2026-11-27 a *lista* de notas do CMV do DRE vem de `relatorio_cache` (mesma fonte da receita, elimina a listagem live), mas o *detalhe* de cada nota (itens, pra custo) ainda é uma chamada V2 ao vivo por nota — essa parte não mudou |
| **Categorias financeiras** | **Sim**, bem resolvido (`financeiro_categorias`) | Sync diário | Baixa |
| **Caixa/extrato bancário** | Não, e hoje nem é possível (403) | — | — |

**Atualizado após a Fase 1 (2026-11-27)**: dos 3 padrões de "espelho zero" que mais chamavam
atenção nesta tabela — contatos/clientes (a funcionalidade mais usada do app), ordens de
compra e vendedores — os três já foram resolvidos. O próximo padrão que mais chama atenção
agora é **contas a pagar/receber crus** (só o resultado classificado existe, nunca o título
em si) e **notas fiscais (itens/CMV)**, que continua batendo na Olist item a item em pelo
menos dois lugares (CMV do DRE e CMV Paralelo) mesmo depois da mudança de 2026-11-27 — ver
Fase 2/3 na seção 10.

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
| `olist_contatos` | **Implementada (2026-11-27)** | Cadastro de cliente/fornecedor (nome, cnpj, situação, vendedor, telefone, endereço, empresa). Alimenta a busca/listagem da aba Clientes e a busca de CNPJ em Relatórios. **Pendente**: o lookup por CNPJ *dentro* do lote de `api/importar.js` continua indo à Olist ao vivo — não foi rewired nesta fase (importação em lote é um fluxo próprio, menos frequente que a busca interativa). |
| `estoque_catalogo` → renomear conceitualmente pra "o cadastro completo de produto" | **Já existe, expandir** | Já tem cadastro + elegibilidade + custo. Falta só o saldo em estoque (próxima linha) pra virar o espelho completo de produto. |
| `olist_estoque_saldo` | **Nova** (ou campo novo em `estoque_catalogo` com timestamp de atualização) | Snapshot da quantidade disponível por produto, atualizado por um sync com TTL curto (ver seção 6), não a cada abertura da aba. |
| `olist_ordens_compra` (+ itens, em jsonb) | **Implementada (2026-11-27)** | Espelho de TODAS as ordens de compra (qualquer situação), itens embutidos. Substituiu as 2 chamadas live (Estoque + compras do CMV Paralelo) por leitura local nos dois lugares — testado ao vivo (88 Rampa / 72 TF). |
| `olist_contas_pagar` / `olist_contas_receber` | **Implementada (2026-12-01), escopo reduzido** | Espelho cru, 1 linha por título, usado hoje como **cache-aside de 12h** pras duas rotinas que buscavam o mesmo detalhe em duplicidade (`filaPagar` + Impostos) — não como fonte de onde `financeiro_mensal` é derivada (isso continua vindo da Olist ao vivo, só sem a duplicação). Contas a receber ainda sem consumidor. Derivar `financeiro_mensal` inteiramente do espelho fica pra uma Fase 2b futura, se o ganho justificar o risco. |
| `olist_notas_fiscais` + `olist_notas_fiscais_itens` | **Expandir o que já existe** (`relatorio_cache` guarda só o cabeçalho) | Cobre **notas de venda, devoluções, serviço, representação e águia** — são os mesmos 5 tipos que `relatorio_cache` já guarda hoje (coluna `tipo`), só falta o item (produto × quantidade × custo), que hoje é buscado ao vivo em 2-3 sincronizações diferentes, cada uma repetindo a mesma chamada à Olist pra uma nota que já foi vista antes. **Ainda válida após 2026-11-27**: a mudança de CMV daquela data só trocou a *fonte da lista* de notas (de listagem live pra `relatorio_cache`) — o *detalhe por item* (`buscarDetalheNotaVendaV2` em `calcularCmvNota`, uma chamada V2 por nota) continua ao vivo, tanto no CMV do DRE quanto no CMV Paralelo. Essa tabela resolveria os dois de uma vez. |
| `olist_fretes_ctes` (hoje `estoque_fretes_ctes`) | **Já existe, mas estreito** | Hoje só guarda CTe que o sync já conseguiu ligar a uma ordem de compra (pro rateio de frete do CMV Paralelo) — não é um espelho geral de CTe, é um caso particular. Se aparecer outro uso pra CTe além do frete de compra, vale generalizar essa tabela pra guardar toda CTe de entrada, ligada ou não a uma OC, em vez de criar outra tabela nova. |
| `olist_vendedores` | **Implementada (2026-11-27)** | Cadastro de vendedor da Olist (id, nome). Sincronizada junto com `olist_contatos` (listagem única, 7 vendedores por empresa). **Ainda não consumida** em nenhum relatório — hoje resolve só a disponibilidade do dado; cruzar relatório por `vendedor_id` em vez de nome em texto livre continua como melhoria pendente, não feita nesta fase. |
| `olist_extrato_bancario` / `olist_contas_bancarias` | **Bloqueada — depende de permissão** | Só vira viável se o Rafael ampliar o escopo do app no painel da Tiny (mesma barreira que já existe pra `/caixa`, documentada no CLAUDE.md). Ver Fase 5. |
| `financeiro_categorias` | Já bem resolvido | Nenhuma mudança — é o exemplo de como as outras tabelas deveriam funcionar. |

## 6. Como manter os espelhos atualizados com o mínimo de chamadas

### 6.1 Webhooks da Olist — confirmado ao vivo (2026-11-28), disponível e pronto pra usar

A Olist ERP (Tiny) tem um mecanismo de webhook de verdade, via uma extensão própria
("Webhooks", grátis) que precisa estar instalada na Loja de Extensões da conta — **confirmado
ao vivo, pelo Rafael, direto na conta Rampa, com acompanhamento no navegador**: a extensão já
está instalada, sem nenhum bloqueio de plano. A tela fica em `Configurações → geral → Outras
configurações → Webhooks` (`erp.olist.com/configuracoes_webhooks_empresa`) e tem 4 toggles,
**todos desligados hoje**:

- **Receber notificações de vendas** — dispara quando um pedido/venda é criado ou alterado.
- **Receber notificações de pedidos enviados** — dispara quando o pedido avança pra "enviado".
- **Receber notificações de lançamentos de estoque** — dispara em movimentação de saldo.
- **Receber notificações de notas fiscais autorizadas** — dispara quando uma NF-e é autorizada.

Isso cobre bem os tópicos de cadastro/baixa frequência (produto/estoque, pedido, nota) — como
já previsto aqui pelo princípio da seção 4 — mas segue sem cobertura pra contas a
pagar/receber (nenhuma fonte, nem a própria tela, menciona esse tópico; o financeiro continua
dependendo de sync periódico mesmo se o resto migrar pra webhook).

Ligar um toggle revela um campo de texto só pra URL daquele evento (testado em "vendas" e
"estoque", os dois com **campo vazio** — nada salvo, nada foi alterado na conta real). Isso
**corrige uma suposição**: o Rafael imaginava que o Mercos já recebia aviso de mudança de
estoque por aqui, já que consome o mesmo rate limit da conta — mas campo vazio quer dizer que
não é por este mecanismo. O mais provável é que o Mercos faça *polling* (ele mesmo consultando
a API periodicamente), não recebimento passivo de webhook — consistente com o já documentado no
CLAUDE.md (Mercos consome do teto de 60 req/min, padrão típico de quem fica puxando dado, não de
quem só escuta). **Consequência prática**: o campo de URL de estoque está livre — não tem
nenhuma integração existente pra atrapalhar se a gente cadastrar nossa própria URL ali.

**Pendências antes de ligar de verdade** (nenhuma delas é bloqueio externo — são só trabalho
nosso, ver Fase 3 na seção 10):
1. Construir o endpoint receptor — não existe hoje, e **não pode ser arquivo novo em `api/`**,
   porque o projeto já está exatamente no teto de 12 funções serverless do plano Hobby
   (confirmado contando os arquivos atuais) — precisa entrar dentro de um arquivo que já existe
   (`api/estoque.js` é o candidato natural, com uma rota nova tipo `?acao=webhook-estoque`).
2. Decidir o que esse endpoint faz ao ser chamado — a Olist só manda um aviso de "mudou", não o
   dado completo (confirmado pela doc: "seu app deve usar esse ID pra fazer um GET e buscar os
   dados completos"), então o endpoint precisaria buscar o produto na Olist e atualizar
   `estoque_catalogo`/saldo local.
3. A Olist reenvia um webhook que falhar — **as duas páginas oficiais discordam sobre quantas
   vezes** (até 10x com +5min por tentativa numa, 3x em 0/1/5min com descarte+e-mail na outra;
   nenhuma menciona desativação automática após 20 falhas, confirmado ao vivo lendo as duas
   páginas em 2026-12-01 — aquele número não tem fonte oficial) — o endpoint precisa responder
   `200` rápido de qualquer forma (processamento pesado fora do handler síncrono, mesma regra
   de "não processar pesado no serverless" já em uso no projeto) e nunca deixar um erro interno
   virar status de falha, ou corre o risco de reenvio/desativação e o espelho silenciosamente
   parar de atualizar — mesma categoria de "falha silenciosa" já documentada várias vezes no
   CLAUDE.md.

**Status (2026-12-01): endpoint construído e testado localmente** — ver detalhe na Fase 3
(seção 10).

### 6.2 Enquanto o webhook não está implementado do nosso lado: generalizar o padrão que já existe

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

- **Clientes/Importar**: ✅ **feito (2026-11-27)** — busca/listagem lê `olist_contatos`
  (Supabase, instantâneo). Abrir um cliente específico continua indo à Olist pro limite de
  crédito, de propósito (sem mudança de comportamento percebido, só menos chamadas na busca).
  **Pendente**: o lookup por CNPJ dentro do loop de `api/importar.js` ainda bate na Olist ao
  vivo, item por item do lote — não foi rewired nesta fase (ver §5).
- **Estoque**: ✅ **ordens de compra pendentes, feito (2026-11-27)** — lê `olist_ordens_compra`
  em vez de ao vivo. **Ainda pendente**: saldo em estoque continua sempre ao vivo, sem TTL
  (Fase 4) — catálogo (`estoque_catalogo`) já era local antes desta revisão.
- **Financeiro/DRE**: ainda a maior refatoração pendente, mas o desenho mudou em relação à
  proposta original desta seção — em 2026-11-27 (outra sessão, não esta Fase) a receita (1.01)
  e o CMV (4.01) passaram a compartilhar `relatorio_cache` como fonte da *lista* de notas
  (eliminando a listagem live duplicada entre os dois), com paridade nota-a-nota verificada.
  Isso NÃO substitui a proposta de `olist_contas_pagar`/`olist_contas_receber` crus desta
  seção — contas a pagar/receber continuam sem espelho cru, e o detalhe por item de cada nota
  (pro custo do CMV) continua uma chamada V2 ao vivo por nota (`calcularCmvNota`). `montarDRE`
  ainda misturaria as duas coisas (buscar + classificar) se essa fase for feita — a Fase 2
  continua válida como proposta, sem alteração de escopo.
- **CMV Paralelo**: compras já leem `olist_ordens_compra` (✅ feito, 2026-11-27, Fase 1) —
  vendas continuam buscando nota a nota ao vivo na Olist, exatamente como antes. A proposta de
  `olist_notas_fiscais_itens` desta seção resolveria as duas pontas que ainda restam ao vivo:
  o detalhe de nota do CMV Paralelo **e** o do CMV do DRE (ver §5) — não é mais só uma
  conveniência de uma tela, é um ganho duplicado.
- **Relatórios**: sem mudança nesta fase. Continua o módulo mais próximo do ideal — ganharia a
  consolidação de itens de nota compartilhada com o CMV (mesma observação de antes), e pode
  passar a agrupar por `olist_vendedores` (já disponível desde 2026-11-27, ainda não consumido
  — ver §5) em vez de texto livre.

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
- **Webhook, mesmo confirmado disponível (seção 6.1), tem custo de implementação**: o endpoint
  receptor precisa entrar dentro de um arquivo `api/*.js` já existente (o projeto já está no
  teto de 12 funções do Hobby, não dá pra criar um arquivo novo), precisa de validação de
  autenticidade do payload, e precisa ser resiliente a evento duplicado/fora de ordem — não é
  "de graça" só porque reduz chamadas de leitura.
- **A Olist continua sendo a única fonte de verdade pra escrita** — nada disso muda onde o
  limite de crédito, o lançamento de uma compra, etc. são de fato registrados. O espelho é só
  pra leitura.

## 10. Plano de implementação em fases

Ordenado por impacto (volume de chamadas eliminadas × frequência de uso) dividido pelo
risco/esforço de cada mudança.

**Fase 1 — maior impacto, menor risco — ✅ CONCLUÍDA (2026-11-27, commit `cb8e378`, ainda não
enviado ao GitHub)**
- `olist_contatos`: ✅ feito — cadastro de cliente espelhado, sync incremental
  (`?acao=sync-diario` em `api/contatos.js`), busca/listagem da aba Clientes e Relatórios lê
  daqui. Testado ao vivo (8571 Rampa / 1175 TF). **Não cobre** o lookup de CNPJ dentro do loop
  de `api/importar.js`, que continua ao vivo (ver §5/§7) — deixado de fora deliberadamente
  nesta fase por ser um fluxo mais raro (importação em lote) que a busca interativa.
- `olist_ordens_compra`: ✅ feito — espelho de qualquer situação, itens embutidos, sync
  próprio (`?acao=sync-ordens-compra` em `api/estoque.js`). Testado ao vivo (88 Rampa / 72 TF),
  religado em dois lugares: compras pendentes do relatório de Estoque e compras do CMV
  Paralelo (incluindo o lookup de OC por número usado no vínculo de CTe).
- `olist_vendedores`: ✅ feito — sincronizado junto com contatos (7 vendedores por empresa).
  **Não consumido ainda** em nenhum relatório (ver §5) — ficou disponível, mas a troca de
  "agrupar por nome" pra "agrupar por `vendedor_id`" em Relatórios não foi feita nesta fase.
- As três tabelas já valem como pré-requisito de uma futura força de vendas (seção 2.1),
  independente dessa direção avançar ou não.

**Fase 2 — escopo reduzido e concluído (2026-12-01): cache compartilhado, não a derivação
completa de `financeiro_mensal`**
- ✅ **Construído e validado**: `olist_contas_pagar`/`olist_contas_receber` (tabelas novas, RLS
  sem policy, `raw` jsonb + colunas explícitas). Mas o escopo real entregue é menor que o
  originalmente proposto aqui — não é "`financeiro_mensal` derivada localmente sem nenhuma
  chamada à Olist" (isso exigiria reescrever como cada regra de classificação lê o dado, risco
  maior que o problema concreto encontrado). O que foi feito: um **cache-aside com frescor de
  12h** (`FRESCOR_MIRROR_CONTAS_MS`, `api/financeiro.js`) atrás de `obterDetalheContaPagar`/
  `obterDetalheContaReceber`, eliminando a chamada **duplicada** entre `filaPagar` (sync
  principal) e `sincronizarImpostosTitulos` (catalogador de Impostos) — as duas rotinas que hoje
  buscam o MESMO `GET /contas-pagar/{id}` sem saber uma da outra, em crons só 40min de diferença.
  Nenhuma regra de classificação mudou (mesmo objeto `d`, só a origem). Contas a receber ganhou o
  mesmo espelho, ainda sem nenhum consumidor no DRE (base pra um futuro relatório, mesmo espírito
  de `olist_vendedores` na Fase 1).
- **Validado contra outubro/2026 Rampa** (DRE grupo a grupo, antes/depois, idêntico) e contra
  população real dos espelhos (152 pagar, 230 receber) e não-reconsulta dentro da janela de 12h.
  Ver CLAUDE.md ("Fase 2 do plano de otimização") pro detalhe completo, inclusive o efeito
  colateral do próprio processo de teste (chamadas concorrentes contra o mesmo checkpoint) que
  precisou ser reparado antes de considerar a fase concluída.
- **Derivar `financeiro_mensal` inteiramente do espelho local, sem nenhuma chamada à Olist**
  continua como ideia válida, mas não foi essa a entrega — fica como uma possível Fase 2b
  futura, separada e com seu próprio plano de validação, se o ganho (zero chamada recorrente)
  justificar o risco de reescrever a leitura de cada regra de classificação.

**Fase 3 — piloto de estoque publicado e em produção (2026-12-01); bug do formato do
payload achado e corrigido no mesmo dia, com movimento real validando o fix**
- ✅ Confirmado ao vivo: a extensão "Webhooks" está instalada, grátis, e disponível na conta
  Rampa — não é bloqueio de plano (ver seção 6.1).
- ✅ **Construído, publicado e cadastrado**: `?acao=webhook-estoque` dentro de `api/estoque.js`
  (sem arquivo novo, já estamos no teto de 12 funções do Hobby). Deploy feito,
  `WEBHOOK_ESTOQUE_SECRET` criado em produção na Vercel, URL cadastrada e toggle "lançamentos de
  estoque" ligado no painel da Olist (conta Rampa).
- ⚠️ **A documentação oficial da Olist sobre o payload estava errada — achado em produção no
  mesmo dia da publicação.** O código original seguiu a doc lida ao vivo
  (`api-docs.erp.olist.com/api-v2/webhooks/atualizacao-estoque`):
  `produtos[].{id,sku,nome,saldo,saldo_anterior,tipo_movimento,deposito_id,deposito_nome,
  observacao}`. O payload real, visto em avisos genuínos já chegando desde o cadastro da URL
  (antes mesmo de qualquer teste proposital), é bem mais simples:
  `{versao,cnpj,tipo:"estoque",dados:{idProduto,sku,nome,saldo}}` — um produto por chamada
  (objeto, não array), sem `evento`/`data_hora`, e **sem** `saldo_anterior`, `tipo_movimento`,
  `deposito_id`, `deposito_nome` nem `observacao` (nenhum existe de verdade). Até a correção,
  todo aviso real caía no ramo de "payload inesperado" — só logado, nunca salvo (sem risco de
  desativação, já que sempre respondia 200; mas o endpoint não funcionava de fato). Nenhum dado
  foi perdido (não existia nada salvo ainda). **Corrigido no mesmo dia**: o parser agora aceita
  as duas formas (documentada e real). O saldo novo continua vindo pronto no aviso — segue sem
  precisar de GET de volta na Olist pra esse tópico.
  - Grava o saldo mais recente por produto numa tabela (`estoque_saldo_webhook`, upsert por
    `empresa,produto_id`) — ainda não é lida por nenhuma tela; é o alicerce do cache de saldo
    com TTL curto da seção 6.3, não a integração em si. Decidir se/quando o relatório de Estoque
    passa a ler daqui fica pra depois, deliberadamente fora do escopo desta entrega.
  - **Físico vs. disponível — resolvido com dois movimentos reais (2026-12-01).** 1º teste:
    entrada de 1 unidade no produto PAPIC15120250 — webhook `saldo:6`, `GET /estoque` v3
    confirmou `saldo:6, reservado:0, disponivel:6` (inconclusivo, nada reservado). 2º teste,
    mesmo produto: **reserva de 2 unidades** — webhook chegou de novo com **`saldo:6`
    (inalterado)**, enquanto o v3 mostrou `saldo:6, reservado:2, disponivel:4`. **Confirmado: o
    `saldo` do webhook é o físico, não o disponível** (reserva não mexe nele). Depósito-vs-total
    segue sem resposta — o payload não traz `deposito_id`, e o produto testado só tem saldo num
    depósito, então não dá pra saber se somaria vários (caso real da TF, com dois depósitos que
    contam). `estoque_saldo_webhook` segue como log bruto por esse motivo (não por dúvida sobre
    o significado do `saldo`, que já está resolvida).
  - **Sem mecanismo de autenticidade documentado pela Olist** (nenhuma das duas páginas oficiais
    menciona assinatura/HMAC/token) — a defesa é nossa: a URL cadastrada no painel carrega um
    token secreto próprio por query string (`WEBHOOK_ESTOQUE_SECRET`), checado antes de
    processar qualquer coisa.
  - **As duas páginas da doc discordam sobre retentativa** (uma diz até 10x com +5min por
    tentativa, a outra diz 3x em 0/1/5min e descarta com e-mail) — nenhuma menciona desativação
    automática após 20 falhas (aquele número vinha só da pesquisa trazida pelo Rafael, não da
    doc oficial). Por segurança, o endpoint sempre responde 200 rápido e nunca deixa um erro
    interno virar status de falha (evita qualquer um dos dois cenários de retentativa).
  - **Lição**: a mesma categoria de "doc oficial não bate com o comportamento real" que já
    apareceu várias vezes com a API v2/v3 da Olist (ver CLAUDE.md) também vale pra doc de
    webhooks — mesmo lendo a doc ao vivo antes de codificar, só um teste com tráfego real (ou
    um movimento provocado de propósito) confirma de fato o formato.
- Pilotando só no tópico de estoque primeiro (maior ganho, e é o que o CMV/relatório de Estoque
  mais usa) antes de ligar os outros 3 tópicos (vendas, pedidos enviados, notas fiscais).
- **Próximo tópico candidato, depois do piloto de estoque validado: "notas fiscais autorizadas"**
  (ideia do Rafael, 2026-12-01) — saber na hora que uma NF-e é autorizada, em vez de esperar o
  cron diário (uma vez por dia) ou a coleta manual pela tela, alimentando `relatorio_cache`
  (Relatório de Vendas) e, por tabela, a receita/CMV por NF do DRE quase em tempo real.
  - **Não substitui a revalidação de 45 dias que já existe** (ver "Revalidação de situação" no
    CLAUDE.md) — o aviso só dispara quando a nota é autorizada; se ela for cancelada ou mudar de
    situação depois, isso não chega por esse webhook. A varredura periódica continua sendo o
    jeito de pegar isso.
  - **Falta confirmar na documentação oficial da Olist** (mesmo cuidado tomado com o tópico de
    estoque — ler a doc ao vivo antes de codificar) **se esse aviso já vem com os dados da nota
    prontos** (cliente, valor, itens — o suficiente pra classificar tipo produto/serviço/
    devolução, igual já é feito no sync diário) **ou só avisa "saiu uma nota nova, vá buscar"**
    — isso muda bastante o tamanho do trabalho de construir o endpoint receptor.
  - Decisão do Rafael (2026-12-01): interessante, mas fica pra depois — não é pra começar agora.
- Consolidar itens de nota fiscal (`olist_notas_fiscais_itens`) compartilhado entre CMV e CMV
  Paralelo continua como proposta separada, sem relação direta com webhook — ver §5/§7.
- Consolidar itens de nota fiscal (`olist_notas_fiscais_itens`) compartilhado entre CMV e CMV
  Paralelo. **Revisado nesta data, por causa da pergunta "a mudança de CMV de 2026-11-27 torna
  essa proposta obsoleta?" — não**: aquela mudança só trocou de onde vem a *lista* de notas do
  CMV (passou a ser `relatorio_cache`, igual a receita); o *detalhe* de cada nota (itens, pra
  calcular custo) continua uma chamada V2 ao vivo por nota, tanto no CMV do DRE
  (`calcularCmvNota`) quanto no CMV Paralelo (sync de vendas). Essa tabela resolveria as duas
  pontas de uma vez — se antes era "uma conveniência pro CMV Paralelo", hoje é "elimina a
  última chamada ao vivo por nota que resta no módulo financeiro inteiro". Prioridade mantida,
  não rebaixada.

**Fase 4 — refinamento**
- Cache com TTL pro saldo de estoque.
- Extrair o motor de sync incremental genérico (`_lib/sync-incremental.js`) e migrar os syncs
  existentes (catálogo, financeiro, impostos) pra ele — reduz duplicação, não muda
  comportamento visível.

**Fase 5 — depende de decisão/ação do Rafael, fora do nosso código**
- Pedir (ou verificar como pedir) ampliação do escopo do app no painel da Tiny pra liberar
  `/caixa`/extrato bancário/contas bancárias. Só depois disso faz sentido desenhar
  `olist_extrato_bancario` de verdade — sem a permissão, é especulação.

Cada fase é independente — a Fase 1 já está concluída e seu ganho mais visível (busca de
cliente instantânea) já está em produção, sem comprometer com a parte mais arriscada (Fase 2),
que continua em aberto. A Fase 5 pode avançar em paralelo com qualquer outra, já que depende só
do Rafael, não de mim.

## Sources
- [Notification Mechanism — dev.olist.com](https://dev.olist.com/en/guides-and-tutorials/overview/notification-mechanism) (webhook de pedidos)
- [Olist (Tiny) — docs.dunning.kobana.com.br](https://docs.dunning.kobana.com.br/en/integracoes/olist) (relato de ausência de webhook de contas a receber na v3)
- Especificação OpenAPI da API v3 (`erp.olist.com/public-api/v3/swagger/swagger-mintlify.json`) — base do inventário de 33 recursos na seção 2
- [Documentação de Webhooks — api-docs.erp.olist.com](https://api-docs.erp.olist.com/documentacao/webhooks/webhooks) (extensão "Webhooks" na Loja de Extensões, eventos de pedido/NF/estoque/produto, regras de retentativa e remoção automática após 20 falhas) — pesquisa trazida pelo Rafael, 2026-11-28
- [Atualização de estoque — api-docs.erp.olist.com](https://api-docs.erp.olist.com/api-v2/webhooks/atualizacao-estoque) (confirma tópico de estoque)
- [Como fazer integração com o Tiny por pedido — ajuda.logmanager.com.br](https://ajuda.logmanager.com.br/docs/como-fazer-integracao-com-o-tiny-por-pedido/) (confirma tópico de pedidos/rastreio)
