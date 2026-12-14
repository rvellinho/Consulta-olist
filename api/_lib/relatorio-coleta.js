// Lógica de coleta de dados da Olist pro Relatório de Vendas — compartilhada
// entre api/relatorios.js (acionado pela tela, período grande, com barra de
// progresso no navegador) e o sync diário (acao=sync-diario no mesmo arquivo,
// cron automático, período curto, roda sozinho no servidor).
const https = require("https");

// Multi-empresa (2026-11-24): cada função que fala com a Olist V2 recebe
// `tokenV2` por parâmetro (vem de getConfigEmpresa(empresa).tokenV2 em quem
// chama) em vez de ler um token fixo daqui — antes só existia a Rampa. Cada
// função que fala com relatorio_cache/relatorio_cache_status recebe `empresa`
// pelo mesmo motivo (ver migration que adicionou a coluna `empresa` nas duas
// tabelas). buscarMapeamentoResponsavel/buscarAlteracoes continuam sem
// `empresa` de propósito — são config da aba Relatórios, que continua
// Rampa-only na tela; pra TF (usado só internamente pelo DRE) o campo
// `responsavel` gravado no cache fica sem sentido real, mas não é lido por
// nada hoje.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const supaHeaders = {
  apikey: SUPABASE_KEY,
  Authorization: "Bearer " + SUPABASE_KEY,
  "Content-Type": "application/json",
};

// Serviços que não devem entrar no relatório (ex: cobrança interna, não é venda)
const DESCRICOES_SERVICO_EXCLUIDAS = ["serviço de apoio na área de vendas"];

// situação: 1=Pendente, 3=Cancelada, 5=Rejeitada, 10=Denegada — nunca contam.
// Tudo mais (2=Emitida, 6=Autorizada, 7=Emitida DANFE, 8=Registrada, etc) conta como válida —
// a Olist usa mais códigos de "emitida com sucesso" do que a documentação lista.
const SITUACOES_INVALIDAS = ["1", "3", "5", "10"];
// finalidade: 4, 7, 8 = Devolução/Retorno
const FINALIDADES_DEVOLUCAO = ["4", "7", "8"];
// situação de nota de serviço: 1=Pendente, 3=Cancelada — nunca contam.
// 2=Emitida, 4=Enviada (aguardando recibo) contam como válidas.
const SITUACOES_INVALIDAS_SERVICO = ["1", "3"];

// Pedidos de representação: a NF é emitida pelo fornecedor, então não existe
// nota fiscal nossa pra esse pedido (id_nota_fiscal = 0). Identificados por
// situação "Faturado" + marcador "rep". A data de faturamento considerada é a
// "data prevista" do pedido, não a data de cadastro (que é o que a Olist
// permite filtrar na busca) — por isso buscamos com uma margem de dias antes/
// depois do período e filtramos pela data prevista depois.
const MARCADOR_REPRESENTACAO = "rep";
const MARGEM_DIAS_REPRESENTACAO = 30;

// Pedidos com a tag "aguia": vendidos por aqui mas faturados por outro CNPJ
// nosso (outra conta na Olist), então também não têm NF nessa conta.
const MARCADOR_AGUIA = "aguia";
const MARGEM_DIAS_AGUIA = 30;

// Notas de venda com marcador "vf-faturamento" são só a cobrança antecipada de
// uma venda futura — não contam. A entrega/venda de fato é uma nota separada,
// com marcador "vf-entrega" (essa sim conta, normalmente). A Olist não deixa
// filtrar notas fiscais por marcador na busca, então isso só dá pra saber
// olhando o detalhe de cada nota.
const MARCADOR_VENDA_FUTURA_EXCLUIR = "vf-faturamento";

// Notas de saída (tipo=S) cuja natureza de operação não é venda de verdade —
// ex: remessa de mercadoria em virtude de garantia (troca de peça/produto,
// sem contrapartida de venda) — nunca devem contar como "produto" no
// relatório nem no DRE. Achado ao vivo, 2026-12-02: NF 013377 (Rampa,
// R$0,12, 29/09/2026) entrou no relatório mesmo não sendo venda. Mesmo
// padrão de exclusão por texto já usado em DESCRICOES_SERVICO_EXCLUIDAS,
// aplicado em "produto" em vez de "serviço".
const NATUREZAS_PRODUTO_EXCLUIDAS = ["remessa de mercadoria em virtude de garantia"];

function naturezaProdutoExcluida(detalhe) {
  const natureza = (detalhe?.natureza_operacao || "").toLowerCase();
  return NATUREZAS_PRODUTO_EXCLUIDAS.some(n => natureza.includes(n));
}

const HTTP_TIMEOUT_MS = 30000;

// Prazo (timestamp em ms) depois do qual nenhuma chamada NOVA à Olist é feita —
// definido só pelo sync diário (cron), pra função parar sozinha ANTES dos 300s
// do maxDuration da Vercel e conseguir gravar o erro, em vez de ser morta no meio
// sem deixar rastro (ver CLAUDE.md, "Cron de Relatórios morria por tempo"). Fora
// do cron fica null (sem efeito nenhum nas telas que usam este módulo).
let prazoOlistMs = null;
function definirPrazoOlist(ts) { prazoOlistMs = ts || null; }

function httpsRequest(method, hostname, path, body, headers) {
  if (prazoOlistMs && hostname === "api.tiny.com.br" && Date.now() > prazoOlistMs) {
    return Promise.reject(new Error("tempo esgotado: prazo interno da execução atingido antes desta chamada à Olist"));
  }
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname, path, method, headers }, (res) => {
      const chunks = []; res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    // Sem isso, uma conexão que a Olist deixa pendurada (sem responder nem fechar)
    // segura a função inteira até a Vercel matá-la no maxDuration — sem cair em
    // nenhum catch, sem gravar ultimo_erro. Visto em produção 2026-12-10: o cron das
    // duas empresas marcou a tentativa e morreu sem salvar nada nem deixar erro.
    req.setTimeout(HTTP_TIMEOUT_MS, () => req.destroy(new Error(`sem resposta em ${HTTP_TIMEOUT_MS / 1000}s (${hostname}${String(path).split("?")[0]})`)));
    if (body) req.write(body);
    req.end();
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
// Limite real da conta Olist é 60/min (header x-limit-api, confirmado ao
// vivo 2026-11-26), não os 120/min assumidos — ver mesmo comentário em
// api/financeiro.js e api/estoque-sync-diario.js. E é limite da CONTA, não
// do nosso app — Mercos/Nuvemshop também consomem dele (ver CLAUDE.md,
// "Rate limit Olist"), por isso o ritmo conservador (~metade do limite).
const PACE_MS = 2000;
// Orçamento de tempo pro catch-up de idsFaltantes de CADA tipo (produto,
// devolucao, servico, representacao, aguia), dentro de revalidarNotas/
// revalidarNotasServico/revalidarPedidos. Como a janela de revalidação agora
// cobre a história INTEIRA do cache (ver buscarDataMaisAntigaCache), um
// backlog grande de gaps nunca antes descobertos poderia, numa única
// chamada, processar detalhe-por-item (pace de 2s cada) por tempo demais e
// estourar o maxDuration de 300s da função — mesmo padrão de checkpoint já
// usado em api/estoque-sync-diario.js/api/financeiro.js. Se não couber tudo
// numa chamada, o que sobrar continua "faltante" e é retomado na próxima
// (idempotente — nunca reprocessa o que já foi adicionado).
const ORCAMENTO_CATCHUP_MS = 15000; // por tipo — rede de segurança de tempo (ver abaixo)
// Catch-up de idsFaltantes só processa item com data dentro dos últimos N dias — a REMOÇÃO
// de id inválido (idsFicticios) continua sem limite de data (cobre a história inteira, é só
// listagem, barato). Testado ao vivo 2026-12-01: mesmo com ORCAMENTO_CATCHUP_MS por tipo,
// revalidar a história inteira (~7 meses) sem filtro de data no catch-up estourou os 300s —
// a listagem sozinha já é cara o bastante quando soma os 5 tipos, sem sobrar orçamento pra
// processar item por item de um backlog de meses. Um gap bem antigo (tipo o de setembro,
// achado só quando o Rafael comparou com o controle paralelo dele) continua precisando de
// correção manual pontual quando descoberto — o catch-up automático cobre o caso do dia a dia
// (nota cancelada ontem, pedido que entrou atrasado), não um histórico de meses.
const JANELA_CATCHUP_FALTANTES_DIAS = 90;
function parseJSON(text) { try { return JSON.parse(text); } catch { return {}; } }

// A Olist usa códigos de erro diferentes pra "nenhum resultado" dependendo do
// endpoint (6 em notas fiscais, 20 em pedidos) — mais confiável checar pela
// mensagem do que decorar um código por endpoint.
function ehErroSemResultados(erro) {
  return String(erro?.erros?.[0]?.erro || "").toLowerCase().includes("não retornou");
}

// Normaliza número de nota pra comparação (remove zeros à esquerda) —
// assim "012662" cadastrado numa alteração casa com "12662" digitado por engano.
function normalizarNumero(numero) {
  const n = parseInt(String(numero).replace(/\D/g, ""), 10);
  return Number.isNaN(n) ? String(numero).trim() : String(n);
}

function formatarDataBR(isoDate) {
  const [y, m, d] = isoDate.split("-");
  return `${d}/${m}/${y}`;
}

function paraIso(dataBR) {
  const m = String(dataBR || "").match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

function parseDataBR(str) {
  const m = String(str || "").match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
}

function somarDiasBR(dataStrBR, dias) {
  const d = parseDataBR(dataStrBR);
  d.setDate(d.getDate() + dias);
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${d.getFullYear()}`;
}

// Usado pra limitar o catch-up de idsFaltantes a um horizonte recente (ver
// JANELA_CATCHUP_FALTANTES_DIAS) — nunca pra decidir se uma nota/pedido é
// válido ou não, só pra saber se vale a pena gastar orçamento de tempo
// reprocessando o detalhe dele agora.
function dentroDosUltimosDias(dataBR, dias) {
  const d = parseDataBR(dataBR);
  if (!d) return false;
  const limite = new Date();
  limite.setDate(limite.getDate() - dias);
  return d >= limite;
}

function formatarDataBRDate(date) {
  const dd = String(date.getDate()).padStart(2, "0");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${date.getFullYear()}`;
}

function hojeBR() {
  return formatarDataBRDate(new Date());
}

// ── DE-PARA vendedor → responsável (tabela vendedor_responsavel) ─────────
// Uma linha "tipo=*" vale como padrão pro vendedor; uma linha com tipo
// específico (ex: "representacao") tem prioridade só pra esse tipo de nota —
// é o caso da Patrícia Curvello, que é "CARTEIRA 5 (C/M)" nas vendas normais
// mas "CARTEIRA 5" nas vendas de representação.
// DE-PARA vendedor→carteira (tabela vendedor_responsavel) é só da Rampa. Nas
// outras empresas não existe carteira: carteira = o próprio vendedor (decisão
// do Rafael, 2026-12-11) — mapeamento vazio faz resolverResponsavel devolver
// o vendedor.
async function buscarMapeamentoResponsavel(empresa = "rampa") {
  if (empresa !== "rampa") return [];
  const supaHost = SUPABASE_URL.replace("https://", "");
  const r = await httpsRequest("GET", supaHost,
    "/rest/v1/vendedor_responsavel?select=vendedor,tipo,responsavel",
    null, supaHeaders);
  const data = parseJSON(r.text);
  return Array.isArray(data) ? data : [];
}

function resolverResponsavel(mapeamento, vendedor, tipo) {
  const especifico = mapeamento.find(m => m.vendedor === vendedor && m.tipo === tipo);
  if (especifico) return especifico.responsavel;
  const padrao = mapeamento.find(m => m.vendedor === vendedor && m.tipo === "*");
  if (padrao) return padrao.responsavel;
  return vendedor || "Sem responsável";
}

// ── Correções manuais (tela de Alterações) ───────────────────────────────
// Correções são por empresa (coluna empresa desde 2026-12-11) — número de nota
// pode repetir entre Rampa e TF.
async function buscarAlteracoes(tipoNota, empresa = "rampa") {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const r = await httpsRequest("GET", supaHost,
    `/rest/v1/alteracoes_relatorio?tipo_nota=eq.${tipoNota}&empresa=eq.${empresa}&select=numero_nota,vendedor,data_emissao,observacao`,
    null, supaHeaders);
  const data = parseJSON(r.text);
  const mapa = {};
  (Array.isArray(data) ? data : []).forEach(a => { mapa[normalizarNumero(a.numero_nota)] = a; });
  return mapa;
}

// ── Cliente: código + razão social (pra cache), com memoização por CNPJ ──
const cacheClientePorCnpj = {};
async function buscarClientePorCnpj(tokenV2, cnpj) {
  const limpo = String(cnpj || "").replace(/\D/g, "");
  if (!limpo) return null;
  if (cacheClientePorCnpj[limpo]) return cacheClientePorCnpj[limpo];
  const body = new URLSearchParams({ token: tokenV2, formato: "JSON", cpf_cnpj: limpo }).toString();
  const r = await httpsRequest("POST", "api.tiny.com.br", "/api2/contatos.pesquisa.php", body,
    { "Content-Type": "application/x-www-form-urlencoded" });
  const data = parseJSON(r.text);
  const contato = data.retorno?.contatos?.[0]?.contato;
  const info = contato ? { codigo: contato.codigo, razaoSocial: contato.nome } : null;
  cacheClientePorCnpj[limpo] = info;
  return info;
}

// ── Notas fiscais (produto/devolução) ────────────────────────────────────
async function buscarPaginaNotas(tokenV2, tipoNota, dataInicial, dataFinal, pagina) {
  const body = new URLSearchParams({
    token: tokenV2, formato: "JSON",
    tipoNota, dataInicial, dataFinal, pagina: String(pagina),
  }).toString();
  const r = await httpsRequest("POST", "api.tiny.com.br",
    "/api2/notas.fiscais.pesquisa.php", body,
    { "Content-Type": "application/x-www-form-urlencoded" });
  const data = parseJSON(r.text);
  if (data.retorno && data.retorno.status === "Erro") {
    if (ehErroSemResultados(data.retorno)) return [];
    throw new Error(data.retorno.erros?.[0]?.erro || "Erro ao pesquisar notas fiscais");
  }
  // Resposta sem `retorno` (HTTP não-200, corpo não-JSON, instabilidade da Olist)
  // NUNCA deve virar "fim da paginação" — mesmo padrão de "data.itens||[]"
  // já corrigido em estoque.js/financeiro.js (ver CLAUDE.md, "Erros conhecidos"
  // nº 7), nunca aplicado aqui. Uma página perdida assim fazia o loop parar
  // cedo e tratar notas de páginas seguintes como se não existissem — achado
  // ao vivo, 2026-12-02 (pedidos de representação faltando no cache).
  if (!data.retorno) {
    throw new Error(`Resposta inesperada da Olist (notas.fiscais.pesquisa.php, HTTP ${r.status})`);
  }
  return data.retorno.notas_fiscais || [];
}

async function buscarTodasNotas(tokenV2, tipoNota, dataInicial, dataFinal) {
  const todas = [];
  let pagina = 1;
  while (true) {
    const lista = await buscarPaginaNotas(tokenV2, tipoNota, dataInicial, dataFinal, pagina);
    lista.forEach(n => { if (n.nota_fiscal) todas.push(n.nota_fiscal); });
    if (lista.length < 100) break;
    pagina++;
    await sleep(PACE_MS);
  }
  return todas.filter(n => !SITUACOES_INVALIDAS.includes(String(n.situacao)));
}

async function buscarDetalheNotaFiscal(tokenV2, id) {
  const body = new URLSearchParams({ token: tokenV2, id: String(id), formato: "JSON" }).toString();
  const r = await httpsRequest("POST", "api.tiny.com.br", "/api2/nota.fiscal.obter.php",
    body, { "Content-Type": "application/x-www-form-urlencoded" });
  return parseJSON(r.text).retorno?.nota_fiscal || null;
}

function temMarcador(notaOuPedido, marcador) {
  const marcadores = (notaOuPedido?.marcadores || []).map(m => (m.marcador?.descricao || "").toLowerCase());
  return marcadores.includes(marcador.toLowerCase());
}

// ── Notas de serviço ──────────────────────────────────────────────────────
async function buscarPaginaNotasServico(tokenV2, dataInicial, dataFinal, pagina) {
  const body = new URLSearchParams({
    token: tokenV2, formato: "JSON",
    dataInicial, dataFinal, pagina: String(pagina),
  }).toString();
  const r = await httpsRequest("POST", "api.tiny.com.br",
    "/api2/notas.servico.pesquisa.php", body,
    { "Content-Type": "application/x-www-form-urlencoded" });
  const data = parseJSON(r.text);
  if (data.retorno && data.retorno.status === "Erro") {
    if (ehErroSemResultados(data.retorno)) return [];
    throw new Error(data.retorno.erros?.[0]?.erro || "Erro ao pesquisar notas de serviço");
  }
  if (!data.retorno) {
    throw new Error(`Resposta inesperada da Olist (notas.servico.pesquisa.php, HTTP ${r.status})`);
  }
  return data.retorno.notas_servico || [];
}

async function buscarTodasNotasServico(tokenV2, dataInicial, dataFinal) {
  const todas = [];
  let pagina = 1;
  while (true) {
    const lista = await buscarPaginaNotasServico(tokenV2, dataInicial, dataFinal, pagina);
    lista.forEach(n => { if (n.nota_servico) todas.push(n.nota_servico); });
    if (lista.length < 100) break;
    pagina++;
    await sleep(PACE_MS);
  }
  return todas.filter(n => !SITUACOES_INVALIDAS_SERVICO.includes(String(n.situacao)));
}

async function buscarDetalheNotaServico(tokenV2, id) {
  const body = new URLSearchParams({ token: tokenV2, id: String(id), formato: "JSON" }).toString();
  const r = await httpsRequest("POST", "api.tiny.com.br", "/api2/nota.servico.obter.php",
    body, { "Content-Type": "application/x-www-form-urlencoded" });
  return parseJSON(r.text).retorno?.nota_fiscal || null;
}

// ── Pedidos (representação / aguia) ──────────────────────────────────────
async function buscarPaginaPedidos(tokenV2, situacao, marcador, dataInicial, dataFinal, pagina) {
  const body = new URLSearchParams({
    token: tokenV2, formato: "JSON",
    situacao, marcador, dataInicial, dataFinal, pagina: String(pagina),
  }).toString();
  const r = await httpsRequest("POST", "api.tiny.com.br",
    "/api2/pedidos.pesquisa.php", body,
    { "Content-Type": "application/x-www-form-urlencoded" });
  const data = parseJSON(r.text);
  if (data.retorno && data.retorno.status === "Erro") {
    if (ehErroSemResultados(data.retorno)) return [];
    throw new Error(data.retorno.erros?.[0]?.erro || "Erro ao pesquisar pedidos");
  }
  // Ver mesmo comentário em buscarPaginaNotas — achado ao vivo, 2026-12-02:
  // 6 pedidos de representação de novembro (Carteira 5/Patrícia) sumiam do
  // cache porque uma página dessa listagem, ao falhar, virava [] em vez de
  // erro, e o loop de paginação tratava isso como fim da lista.
  if (!data.retorno) {
    throw new Error(`Resposta inesperada da Olist (pedidos.pesquisa.php, HTTP ${r.status})`);
  }
  return data.retorno.pedidos || [];
}

async function buscarTodosPedidos(tokenV2, situacao, marcador, dataInicial, dataFinal) {
  const todos = [];
  let pagina = 1;
  while (true) {
    const lista = await buscarPaginaPedidos(tokenV2, situacao, marcador, dataInicial, dataFinal, pagina);
    lista.forEach(p => { if (p.pedido) todos.push(p.pedido); });
    if (lista.length < 100) break;
    pagina++;
    await sleep(PACE_MS);
  }
  return todos;
}

async function buscarDetalhePedido(tokenV2, id) {
  const body = new URLSearchParams({ token: tokenV2, id: String(id), formato: "JSON" }).toString();
  const r = await httpsRequest("POST", "api.tiny.com.br", "/api2/pedido.obter.php",
    body, { "Content-Type": "application/x-www-form-urlencoded" });
  return parseJSON(r.text).retorno?.pedido || null;
}

// ── Número do pedido de venda que originou a NF ───────────────────────────
// A Tiny escreve "Nº Pedido: 1429" na observação da NF gerada a partir de um
// pedido (confirmado ao vivo, 2026-12-11). Sem isso, devolve null — quem chama
// pode cair no id_venda (id interno do pedido) e buscar o número pelo detalhe.
function extrairNumeroPedido(detalhe) {
  const m = String(detalhe?.obs || "").match(/N[ºo°.]*\s*Pedido:\s*(\d+)/i);
  return m ? m[1] : null;
}

// ── Devolução: referência à nota de venda original ───────────────────────
function extrairReferenciaOrigem(obs) {
  const mNumero = (obs || "").match(/N[uú]mero da NF-e referenciada:\s*(\d+)/i);
  const mData = (obs || "").match(/Data de emiss[ãa]o da NF-e referenciada:\s*(\d{2}\/\d{2}\/\d{4})/i);
  const mChave = (obs || "").match(/Chave de acesso da NF-e referenciada:\s*(\d+)/i);
  if (!mNumero || !mData) return null;
  return { numero: mNumero[1], data: mData[1], chave: mChave ? mChave[1] : null };
}

async function buscarVendedorDaNotaOrigem(tokenV2, referencia) {
  const body = new URLSearchParams({
    token: tokenV2, formato: "JSON",
    tipoNota: "S", numero: referencia.numero,
    dataInicial: referencia.data, dataFinal: referencia.data,
  }).toString();
  const r = await httpsRequest("POST", "api.tiny.com.br",
    "/api2/notas.fiscais.pesquisa.php", body,
    { "Content-Type": "application/x-www-form-urlencoded" });
  const data = parseJSON(r.text);
  if (data.retorno?.status === "Erro") return null;
  const candidatas = (data.retorno?.notas_fiscais || []).map(n => n.nota_fiscal);
  const origem = referencia.chave
    ? candidatas.find(n => n.chave_acesso === referencia.chave)
    : candidatas[0];
  return origem?.nome_vendedor || null;
}

// ── Cache (Supabase) ──────────────────────────────────────────────────────
// Substitui (apaga e recria) as linhas de um tipo dentro do período informado
// — garante que notas que deixaram de existir/valer (ex: devolução cancelada,
// pedido "aguia" que ganhou NF própria) somem do relatório na próxima sync.
async function salvarNoCache(empresa, tipo, dataInicial, dataFinal, linhas, opcoes = {}) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const isoInicial = paraIso(dataInicial);
  const isoFinal = paraIso(dataFinal);

  // Ordem invertida em 2026-12-10: antes apagava o período inteiro e SÓ DEPOIS
  // regravava — se a gravação falhasse (ou a função morresse) no meio, o período
  // ficava vazio sem erro nenhum (ver "buraco no cache ... delete-then-insert não
  // atômico" no CLAUDE.md). Agora grava primeiro (upsert pela chave única) e só
  // então apaga do período o que NÃO veio nesta coleta (nota que deixou de valer).
  // Uma falha em qualquer ponto deixa, no máximo, dado velho a mais — nunca buraco.
  const unicas = [...new Map(linhas.map(l => [String(l.numero), l])).values()];
  if (unicas.length > 0) {
    const mapeamento = await buscarMapeamentoResponsavel(empresa);
    // numero_pedido só vai no payload quando a coleta sabe dele — numa gravação
    // que não traz esse campo (ex: fluxo manual da tela) a coluna fica de fora e
    // o valor já salvo é preservado (merge-duplicates só mexe nas colunas enviadas).
    const temNumeroPedido = unicas.some(l => l.numeroPedido !== undefined);
    const payload = JSON.stringify(unicas.map(l => ({
      ...(temNumeroPedido ? { numero_pedido: l.numeroPedido != null ? String(l.numeroPedido) : null } : {}),
      tipo, empresa,
      numero_nota: String(l.numero),
      id_olist: l.id ? String(l.id) : null,
      data: paraIso(l.data),
      vendedor: l.vendedor,
      responsavel: resolverResponsavel(mapeamento, l.vendedor, tipo),
      valor: l.valor,
      valor_frete: l.valorFrete ?? null,
      cliente_cnpj: l.clienteCnpj || null,
      cliente_codigo: l.clienteCodigo || null,
      cliente_razao_social: l.clienteRazaoSocial || null,
      // Quando o detalhe da nota foi buscado na Olist pela última vez — usado pela
      // coleta incremental pra não rebuscar o que acabou de ser buscado.
      atualizado_em: l.atualizadoEm || new Date().toISOString(),
    })));
    const rUp = await httpsRequest("POST", supaHost, "/rest/v1/relatorio_cache?on_conflict=tipo,numero_nota,empresa", payload,
      { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
    if (rUp.status >= 300) throw new Error(`falha ao gravar ${tipo} no cache: HTTP ${rUp.status} ${String(rUp.text).slice(0, 300)}`);
  }

  // semLimpeza: gravação PARCIAL (coleta interrompida no meio) — nunca apagar nada,
  // senão as notas ainda não coletadas sumiriam do período.
  if (opcoes.semLimpeza) return;

  let filtroLimpeza = `/rest/v1/relatorio_cache?tipo=eq.${tipo}&empresa=eq.${empresa}&data=gte.${isoInicial}&data=lte.${isoFinal}`;
  if (unicas.length > 0) {
    const lista = unicas.map(l => `"${String(l.numero).replace(/"/g, "")}"`).join(",");
    filtroLimpeza += `&numero_nota=not.in.(${encodeURIComponent(lista)})`;
  }
  const rDel = await httpsRequest("DELETE", supaHost, filtroLimpeza, null, { ...supaHeaders, Prefer: "return=minimal" });
  if (rDel.status >= 300) throw new Error(`falha ao limpar ${tipo} no cache: HTTP ${rDel.status} ${String(rDel.text).slice(0, 300)}`);

  await atualizarStatusCache(empresa, isoInicial);
}

// Guarda a data mais antiga já sincronizada (nunca "recua" o valor pra uma
// data mais recente, mesmo que um sync posterior cubra um período menor).
async function atualizarStatusCache(empresa, isoInicialDesteSync) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const r = await httpsRequest("GET", supaHost,
    `/rest/v1/relatorio_cache_status?empresa=eq.${empresa}&select=sincronizado_desde`,
    null, supaHeaders);
  const atual = parseJSON(r.text)?.[0]?.sincronizado_desde || null;
  const novoSincronizadoDesde = (!atual || isoInicialDesteSync < atual) ? isoInicialDesteSync : atual;

  const payload = JSON.stringify({
    ultima_atualizacao: new Date().toISOString(),
    sincronizado_desde: novoSincronizadoDesde,
  });
  await httpsRequest("PATCH", supaHost, `/rest/v1/relatorio_cache_status?empresa=eq.${empresa}`,
    payload, { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "return=minimal" });
}

// ── Revalidação (pega nota/pedido que deixou de valer DEPOIS de já estar no
// cache — ex: nota cancelada alguns dias após emitida, mas o sync diário só
// olha os últimos 7 dias, então se o cancelamento coincidir com uma falha do
// cron naquela janela, a nota cancelada fica "fantasma" pra sempre no
// relatório). Olha só a listagem (que já traz a situação), nunca o detalhe
// nota a nota — por isso dá pra rodar numa janela bem mais larga (semanas)
// sem pesar no tempo de execução. Ver CLAUDE.md "Relatório de Vendas" pro
// caso real que motivou isso (nota 013461, R$97, cancelada depois do sync).
// O Supabase (PostgREST) devolve no máximo 1.000 linhas por consulta, em silêncio — sem erro e
// sem aviso de que cortou. Achado ao vivo, 2026-12-14: o cache de produto da Rampa passou de
// 1.000 notas (1.094), então buscarIdsCache via só 1.000 e ~94 notas já salvas pareciam
// "faltando" TODO dia; a reposição automática gastava o tempo dela regravando essas e nunca
// chegava na que faltava de verdade (NF 013816). Toda leitura que pode passar de 1.000 linhas
// usa isto: lê de 1.000 em 1.000 até acabar, e erro de leitura vira erro, nunca lista menor.
async function lerTodasLinhasSupabase(caminho) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const TAM = 1000;
  const todas = [];
  for (let offset = 0; ; offset += TAM) {
    const r = await httpsRequest("GET", supaHost, `${caminho}&order=id.asc&limit=${TAM}&offset=${offset}`, null, supaHeaders);
    if (r.status !== 200 && r.status !== 206) throw new Error(`falha ao ler ${caminho.split("?")[0]}: HTTP ${r.status} ${String(r.text).slice(0, 200)}`);
    const pagina = parseJSON(r.text);
    if (!Array.isArray(pagina)) throw new Error(`resposta inesperada ao ler ${caminho.split("?")[0]}`);
    todas.push(...pagina);
    if (pagina.length < TAM) return todas;
  }
}

async function buscarIdsCache(empresa, tipo, dataInicial, dataFinal) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const isoInicial = paraIso(dataInicial);
  const isoFinal = paraIso(dataFinal);
  const data = await lerTodasLinhasSupabase(
    `/rest/v1/relatorio_cache?tipo=eq.${tipo}&empresa=eq.${empresa}&data=gte.${isoInicial}&data=lte.${isoFinal}&select=id_olist`);
  return data.map(l => l.id_olist).filter(Boolean);
}

// Igual buscarIdsCache, mas devolve também a `data` já salva — usado só pra
// pedido (representação/aguia), onde a "data" cacheada é a data_prevista do
// pedido na Tiny, um campo editável a qualquer momento (diferente da emissão
// de uma NF, que não muda depois de emitida). Precisa pra detectar deriva de
// mês — ver corrigirDataPrevistaCache abaixo.
async function buscarCacheIdData(empresa, tipo, dataInicial, dataFinal) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const isoInicial = paraIso(dataInicial);
  const isoFinal = paraIso(dataFinal);
  const data = await lerTodasLinhasSupabase(
    `/rest/v1/relatorio_cache?tipo=eq.${tipo}&empresa=eq.${empresa}&data=gte.${isoInicial}&data=lte.${isoFinal}&select=id_olist,data`);
  const mapa = new Map();
  data.forEach(l => { if (l.id_olist) mapa.set(String(l.id_olist), l.data); });
  return mapa;
}

// Corrige só a coluna `data` de uma linha já cacheada (PATCH parcial, nunca
// um upsert de linha inteira — upsertCacheLinha faria merge-duplicates e
// apagaria cliente_cnpj/codigo/razao_social se não forem passados de novo).
// Usada quando a data_prevista de um pedido muda na Tiny DEPOIS de já estar
// cacheado sob o mês antigo — achado ao vivo, 2026-12-02: pedidos 1302/826
// (Carteira 5) tinham data_prevista errada há meses (corrigida pelo Rafael
// direto na Tiny); sem este fix, um pedido nessa situação ficaria preso pra
// sempre no mês errado — o id continua "válido" (nunca vira idFicticio) e
// já "está no cache" (nunca vira idFaltante), então nenhum dos dois
// mecanismos de revalidação existentes o tocaria.
async function corrigirDataPrevistaCache(empresa, tipo, idOlist, novaDataIso) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const payload = JSON.stringify({ data: novaDataIso });
  await httpsRequest("PATCH", supaHost,
    `/rest/v1/relatorio_cache?tipo=eq.${tipo}&empresa=eq.${empresa}&id_olist=eq.${idOlist}`,
    payload, { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "return=minimal" });
}

// Igual buscarCacheIdData, mas também traz `numero_nota` e `vendedor` — usada
// por revalidarNotas pra casar com a tela de Alterações (alteracoes_relatorio)
// e corrigir uma nota JÁ cacheada cujo vendedor foi corrigido manualmente
// depois (a Olist não deixa editar o vendedor de uma NF já emitida — por
// isso a correção só existe na nossa tela de Alterações, nunca na Tiny).
async function buscarCacheNotasParaCorrecao(empresa, tipo, dataInicial, dataFinal) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const isoInicial = paraIso(dataInicial);
  const isoFinal = paraIso(dataFinal);
  return lerTodasLinhasSupabase(
    `/rest/v1/relatorio_cache?tipo=eq.${tipo}&empresa=eq.${empresa}&data=gte.${isoInicial}&data=lte.${isoFinal}&select=id_olist,numero_nota,vendedor,data`);
}

// PATCH parcial de vendedor/responsavel (e opcionalmente data) numa linha já
// cacheada — mesmo cuidado de corrigirDataPrevistaCache (nunca um upsert de
// linha inteira, que apagaria cliente_cnpj/codigo/razao_social).
async function corrigirVendedorCache(empresa, tipo, idOlist, campos) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const payload = JSON.stringify(campos);
  await httpsRequest("PATCH", supaHost,
    `/rest/v1/relatorio_cache?tipo=eq.${tipo}&empresa=eq.${empresa}&id_olist=eq.${idOlist}`,
    payload, { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "return=minimal" });
}

// Data mais antiga já em cache pra essa empresa (qualquer tipo) — usada como
// início da janela de revalidação (ver comentário acima), em vez de um número
// fixo de dias. Uma nota cancelada DEPOIS de sair de uma janela fixa (ex: 45
// dias) nunca mais seria revisitada e ficaria fantasma pra sempre (caso real:
// nota 013282, cancelada na Olist meses depois de emitida — achada só porque
// o Rafael reportou, não por nenhuma revalidação automática). Como a listagem
// usada aqui é barata (sem detalhe por nota) e o volume total do cache é
// pequeno (a few mil linhas no total, todos os tipos), revalidar a história
// inteira todo dia é sustentável e fecha essa classe de bug de vez.
async function buscarDataMaisAntigaCache(empresa) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const r = await httpsRequest("GET", supaHost,
    `/rest/v1/relatorio_cache?empresa=eq.${empresa}&select=data&order=data.asc&limit=1`,
    null, supaHeaders);
  const data = parseJSON(r.text);
  return Array.isArray(data) && data[0]?.data ? formatarDataBR(data[0].data) : null;
}

async function removerDoCachePorId(empresa, tipo, ids) {
  if (!ids.length) return;
  const supaHost = SUPABASE_URL.replace("https://", "");
  const lista = ids.map(id => `"${id}"`).join(",");
  await httpsRequest("DELETE", supaHost,
    `/rest/v1/relatorio_cache?tipo=eq.${tipo}&empresa=eq.${empresa}&id_olist=in.(${lista})`,
    null, { ...supaHeaders, Prefer: "return=minimal" });
}

// Upsert de UMA linha do cache (ao contrário de salvarNoCache, que apaga e
// recria a janela inteira) — usado pelo catch-up de "idsFaltantes" abaixo,
// pra completar um item que nunca chegou a ser salvo, sem arriscar nenhum
// outro já correto na mesma janela. Resolve `responsavel` do mesmo jeito que
// salvarNoCache, pra ficar idêntico a uma linha salva pelo caminho normal.
async function upsertCacheLinha(empresa, tipo, linha) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const mapeamento = await buscarMapeamentoResponsavel(empresa);
  const payload = JSON.stringify({
    tipo, empresa,
    numero_nota: String(linha.numero),
    id_olist: linha.id ? String(linha.id) : null,
    data: paraIso(linha.data),
    vendedor: linha.vendedor,
    responsavel: resolverResponsavel(mapeamento, linha.vendedor, tipo),
    valor: linha.valor,
    valor_frete: linha.valorFrete ?? null,
    cliente_cnpj: linha.clienteCnpj || null,
    cliente_codigo: linha.clienteCodigo || null,
    cliente_razao_social: linha.clienteRazaoSocial || null,
    numero_pedido: linha.numeroPedido != null ? String(linha.numeroPedido) : null,
  });
  const r = await httpsRequest("POST", supaHost,
    "/rest/v1/relatorio_cache?on_conflict=tipo,numero_nota,empresa",
    payload, { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
  // Sem essa checagem uma falha de gravação passava como "adicionada" (ver
  // "Erros conhecidos" nº 14 — escrita sem checar status).
  if (r.status >= 300) throw new Error(`falha ao repor ${tipo} ${linha.numero} no cache: HTTP ${r.status} ${String(r.text).slice(0, 200)}`);
}

// Notas/pedidos que a Olist lista como válidos mas que NUNCA entram no relatório pela nossa
// própria regra (nota "vf-faturamento"/natureza excluída, entrada que não é devolução, serviço
// de apoio em vendas, pedido que já tem NF própria). Sem guardar isso, o catch-up de
// idsFaltantes (revalidar*) via essas notas como "faltando" TODO dia, buscava o detalhe de cada
// uma de novo e gastava nelas o orçamento inteiro (ORCAMENTO_CATCHUP_MS, ~7 notas/dia) — nunca
// chegava numa nota que faltava de verdade. Caso real, 2026-12-14: NF 013816 (Rampa, válida,
// R$1.595,00) ficou fora do relatório por dias sem a reposição automática chegar nela.
// Revisita cada exclusão depois de FRESCOR_EXCLUIDA_MS (pega marcador/natureza corrigidos depois).
const FRESCOR_EXCLUIDA_MS = 30 * 24 * 60 * 60 * 1000;

async function buscarExcluidasRecentes(empresa, tipo) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const desde = new Date(Date.now() - FRESCOR_EXCLUIDA_MS).toISOString();
  const r = await httpsRequest("GET", supaHost,
    `/rest/v1/relatorio_cache_excluidas?select=id_olist&empresa=eq.${empresa}&tipo=eq.${tipo}&verificado_em=gte.${encodeURIComponent(desde)}&limit=20000`,
    null, supaHeaders);
  if (r.status !== 200) throw new Error(`falha ao ler relatorio_cache_excluidas: HTTP ${r.status} ${String(r.text).slice(0, 200)}`);
  const lista = parseJSON(r.text);
  return new Set((Array.isArray(lista) ? lista : []).map(x => String(x.id_olist)));
}

// Só uma dica pra economizar chamadas — se falhar, a nota é conferida de novo amanhã. Nunca
// derruba a coleta por isso.
async function registrarExcluida(empresa, tipo, id, numero, motivo) {
  if (!id) return;
  try {
    const supaHost = SUPABASE_URL.replace("https://", "");
    const payload = JSON.stringify({ empresa, tipo, id_olist: String(id), numero_nota: numero != null ? String(numero) : null, motivo, verificado_em: new Date().toISOString() });
    const r = await httpsRequest("POST", supaHost,
      "/rest/v1/relatorio_cache_excluidas?on_conflict=empresa,tipo,id_olist",
      payload, { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
    if (r.status >= 300) console.warn(`[relatorio] não gravou exclusão ${tipo} ${numero}: HTTP ${r.status}`);
  } catch (e) { console.warn(`[relatorio] não gravou exclusão ${tipo} ${numero}: ${e.message}`); }
}

// Mais recente primeiro: nota nova faltando é o caso do dia a dia — não pode ficar atrás de backlog antigo.
function maisRecentesPrimeiro(lista, campoData) {
  return lista.slice().sort((a, b) => String(paraIso(b[campoData]) || "").localeCompare(String(paraIso(a[campoData]) || "")));
}

// tipoCache: "produto" | "devolucao"; tipoNotaOlist: "S" | "E" — reaproveita
// buscarTodasNotas, que já filtra por situação válida na própria listagem.
//
// Além de remover nota inválida (idsFicticios, como sempre), agora também
// REPÕE nota válida que nunca chegou a entrar no cache (idsFaltantes) — caso
// real, 2026-12-01: nota 013282 (ghost cancelada) expôs que a revalidação só
// olhava 45 dias (corrigido acima, buscarDataMaisAntigaCache), mas mesmo numa
// janela maior ela só REMOVIA, nunca REPUNHA — uma nota que falhou na coleta
// original (rate-limit, timeout) ficava faltando pra sempre. Catch-up busca o
// detalhe só dos ids faltantes (poucos, na prática) e aplica a MESMA
// classificação do coletor normal (coletarProdutosSync/coletarDevolucoesSync
// em api/relatorios.js) antes de salvar — nunca grava sem reclassificar.
async function revalidarNotas(tokenV2, empresa, tipoCache, tipoNotaOlist, dataInicial, dataFinal) {
  const validas = await buscarTodasNotas(tokenV2, tipoNotaOlist, dataInicial, dataFinal);
  const idsValidos = new Set(validas.map(n => String(n.id)));
  const idsCache = await buscarIdsCache(empresa, tipoCache, dataInicial, dataFinal);
  const idsCacheSet = new Set(idsCache.map(String));
  const idsFicticios = idsCache.filter(id => !idsValidos.has(String(id)));
  await removerDoCachePorId(empresa, tipoCache, idsFicticios);

  const alteracoes = await buscarAlteracoes(tipoCache, empresa);

  // Trava contra correção manual presa: a Olist não deixa editar o vendedor
  // de uma NF já emitida (achado ao vivo, 2026-12-02 — notas 013631/013714
  // com vendedor errado na própria NF, sem jeito de corrigir na Tiny), então
  // a única saída é a tela de Alterações deste app (`alteracoes_relatorio`).
  // Mas uma correção cadastrada lá DEPOIS que a nota já estava cacheada nunca
  // era aplicada — só entrava em jogo pra nota nova (idsFaltantes), igual o
  // mesmo tipo de bug já corrigido pra data_prevista de pedido (ver
  // revalidarPedidos/corrigirDataPrevistaCache). Corrige vendedor (+
  // responsavel) e, se também houver override de data, a data — PATCH
  // parcial, nunca reescreve a linha inteira.
  let corrigidos = 0;
  if (Object.keys(alteracoes).length) {
    const cacheLinhas = await buscarCacheNotasParaCorrecao(empresa, tipoCache, dataInicial, dataFinal);
    const mapeamento = await buscarMapeamentoResponsavel(empresa);
    for (const linha of cacheLinhas) {
      const alt = alteracoes[normalizarNumero(linha.numero_nota)];
      if (!alt) continue;
      const campos = {};
      if (alt.vendedor && alt.vendedor !== linha.vendedor) {
        campos.vendedor = alt.vendedor;
        campos.responsavel = resolverResponsavel(mapeamento, alt.vendedor, tipoCache);
      }
      if (alt.data_emissao && alt.data_emissao !== linha.data) {
        campos.data = alt.data_emissao;
      }
      if (Object.keys(campos).length) {
        await corrigirVendedorCache(empresa, tipoCache, linha.id_olist, campos);
        corrigidos++;
      }
    }
  }

  const excluidas = await buscarExcluidasRecentes(empresa, tipoCache);
  const faltantes = maisRecentesPrimeiro(validas.filter(n => !idsCacheSet.has(String(n.id)) && !excluidas.has(String(n.id)) && dentroDosUltimosDias(n.data_emissao, JANELA_CATCHUP_FALTANTES_DIAS)), "data_emissao");
  let adicionados = 0;
  const inicioCatchUp = Date.now();
  for (const n of faltantes) {
    if (Date.now() - inicioCatchUp > ORCAMENTO_CATCHUP_MS) break;
    await sleep(PACE_MS);
    const detalhe = await buscarDetalheNotaFiscal(tokenV2, n.id);
    if (!detalhe) continue;
    if (tipoCache === "produto") {
      if (temMarcador(detalhe, MARCADOR_VENDA_FUTURA_EXCLUIR) || naturezaProdutoExcluida(detalhe)) {
        await registrarExcluida(empresa, tipoCache, n.id, n.numero, "venda futura (faturamento) ou natureza excluída");
        continue;
      }
    } else if (tipoCache === "devolucao") {
      if (!FINALIDADES_DEVOLUCAO.includes(String(detalhe.finalidade))) {
        await registrarExcluida(empresa, tipoCache, n.id, n.numero, "nota de entrada que não é devolução");
        continue;
      }
    }
    const alt = alteracoes[normalizarNumero(n.numero)];
    let vendedor = alt?.vendedor;
    if (!vendedor && tipoCache === "devolucao") {
      const referencia = extrairReferenciaOrigem(detalhe.obs);
      if (referencia) {
        await sleep(400);
        vendedor = await buscarVendedorDaNotaOrigem(tokenV2, referencia);
      }
    }
    if (!vendedor) vendedor = detalhe.nome_vendedor;
    let clienteCodigo = null;
    const cnpj = detalhe.cliente?.cpf_cnpj || null;
    if (cnpj) clienteCodigo = (await buscarClientePorCnpj(tokenV2, cnpj))?.codigo || null;
    await upsertCacheLinha(empresa, tipoCache, {
      numero: n.numero, id: n.id,
      data: alt?.data_emissao ? formatarDataBR(alt.data_emissao) : detalhe.data_emissao,
      vendedor: vendedor || "Sem vendedor",
      // O detalhe de nota (nota.fiscal.obter.php) não tem campo "valor" — isso
      // sempre existiu só na LISTAGEM (buscarTodasNotas, usada no coletor
      // normal). O campo certo no detalhe é "valor_nota" (idêntico ao que já
      // era usado pra devolução) — usar "valor" aqui sempre dava undefined,
      // e parseFloat(undefined || 0) virava 0 silenciosamente. Achado ao
      // vivo, 2026-12-02: NFs 013722 (R$1.748,30 real) e 013723 (R$580,01
      // real) entraram no cache via este catch-up com valor R$0,00.
      valor: parseFloat(detalhe.valor_nota || 0),
      // Mesmo campo capturado na coleta normal (coletarProdutosSync, api/relatorios.js)
      // — usado pela Análise Complementar (Margem de Produtos/Fretes).
      valorFrete: tipoCache === "produto" ? parseFloat(detalhe.valor_frete || 0) : null,
      numeroPedido: tipoCache === "produto" ? extrairNumeroPedido(detalhe) : null,
      clienteCnpj: cnpj, clienteCodigo,
      clienteRazaoSocial: detalhe.cliente?.nome || null,
    });
    adicionados++;
  }

  return { removidos: idsFicticios.length, adicionados, corrigidos };
}

async function revalidarNotasServico(tokenV2, empresa, dataInicial, dataFinal) {
  const validas = await buscarTodasNotasServico(tokenV2, dataInicial, dataFinal);
  const idsValidos = new Set(validas.map(n => String(n.id)));
  const idsCache = await buscarIdsCache(empresa, "servico", dataInicial, dataFinal);
  const idsCacheSet = new Set(idsCache.map(String));
  const idsFicticios = idsCache.filter(id => !idsValidos.has(String(id)));
  await removerDoCachePorId(empresa, "servico", idsFicticios);

  const alteracoes = await buscarAlteracoes("servico", empresa);

  // Mesma trava de revalidarNotas (ver comentário lá) — correção manual de
  // vendedor cadastrada depois da nota já estar cacheada.
  let corrigidos = 0;
  if (Object.keys(alteracoes).length) {
    const cacheLinhas = await buscarCacheNotasParaCorrecao(empresa, "servico", dataInicial, dataFinal);
    const mapeamento = await buscarMapeamentoResponsavel(empresa);
    for (const linha of cacheLinhas) {
      const alt = alteracoes[normalizarNumero(linha.numero_nota)];
      if (!alt) continue;
      const campos = {};
      if (alt.vendedor && alt.vendedor !== linha.vendedor) {
        campos.vendedor = alt.vendedor;
        campos.responsavel = resolverResponsavel(mapeamento, alt.vendedor, "servico");
      }
      if (alt.data_emissao && alt.data_emissao !== linha.data) {
        campos.data = alt.data_emissao;
      }
      if (Object.keys(campos).length) {
        await corrigirVendedorCache(empresa, "servico", linha.id_olist, campos);
        corrigidos++;
      }
    }
  }

  const excluidas = await buscarExcluidasRecentes(empresa, "servico");
  const faltantes = maisRecentesPrimeiro(validas.filter(n => !idsCacheSet.has(String(n.id)) && !excluidas.has(String(n.id)) && dentroDosUltimosDias(n.data_emissao, JANELA_CATCHUP_FALTANTES_DIAS)), "data_emissao");
  let adicionados = 0;
  const inicioCatchUp = Date.now();
  for (const n of faltantes) {
    if (Date.now() - inicioCatchUp > ORCAMENTO_CATCHUP_MS) break;
    await sleep(PACE_MS);
    const detalhe = await buscarDetalheNotaServico(tokenV2, n.id);
    if (!detalhe) continue;
    const descricao = detalhe?.servico?.descricao || "";
    if (DESCRICOES_SERVICO_EXCLUIDAS.some(d => descricao.toLowerCase().includes(d))) {
      await registrarExcluida(empresa, "servico", n.id, n.numero, "serviço de apoio em vendas");
      continue;
    }
    const alt = alteracoes[normalizarNumero(n.numero)];
    let clienteCodigo = null;
    const cnpj = detalhe?.cliente?.cpf_cnpj || null;
    if (cnpj) clienteCodigo = (await buscarClientePorCnpj(tokenV2, cnpj))?.codigo || null;
    await upsertCacheLinha(empresa, "servico", {
      numero: n.numero, id: n.id,
      data: n.data_emissao,
      vendedor: alt?.vendedor || n.nome_vendedor || "Sem vendedor",
      valor: parseFloat(n.valor || 0),
      clienteCnpj: cnpj, clienteCodigo,
      clienteRazaoSocial: detalhe?.cliente?.nome || null,
    });
    adicionados++;
  }

  return { removidos: idsFicticios.length, adicionados, corrigidos };
}

// tipoCache: "representacao" | "aguia" — reaproveita buscarTodosPedidos
// (situação "faturado" + marcador), sem buscar detalhe pedido a pedido pra
// decidir validade — só pra decidir se já tem NF própria (ver coletarPedidos-
// MarcadosSync em api/relatorios.js, mesma regra). Caso real que motivou o
// catch-up (2026-12-01): 9 pedidos de representação de setembro (799, 819,
// 728, 835, 850, 752, 869, 806, 807) nunca tinham entrado no cache — a
// revalidação só removia pedido inválido, nunca repunha um válido faltante,
// então ficaram faltando por meses sem nenhum aviso (R$41.200,40 a menos no
// total de Carteira 5, achado só porque o Rafael comparou com o controle
// paralelo dele).
async function revalidarPedidos(tokenV2, empresa, tipoCache, marcador, margemDias, dataInicial, dataFinal) {
  const inicioBuscado = somarDiasBR(dataInicial, -margemDias);
  const fimBuscado = somarDiasBR(dataFinal, margemDias);
  const validos = await buscarTodosPedidos(tokenV2, "faturado", marcador, inicioBuscado, fimBuscado);
  const idsValidos = new Set(validos.map(p => String(p.id)));
  const cacheMapa = await buscarCacheIdData(empresa, tipoCache, dataInicial, dataFinal);
  const idsCacheSet = new Set(cacheMapa.keys());
  const idsFicticios = [...cacheMapa.keys()].filter(id => !idsValidos.has(id));
  await removerDoCachePorId(empresa, tipoCache, idsFicticios);

  const alteracoes = await buscarAlteracoes(tipoCache, empresa);

  // Trava contra deriva de mês: pedido já cacheado cuja data_prevista mudou
  // na Tiny DEPOIS de já estar salvo (ex: operador corrige uma data prevista
  // errada) nunca era revisitado — não vira idFicticio (o id continua
  // válido) nem idFaltante (já "está no cache") — e ficava preso pra sempre
  // no mês antigo. Corrige só a coluna `data`, nunca quando há um override
  // manual (`alteracoes`), que sempre tem prioridade sobre data_prevista.
  let corrigidos = 0;
  for (const p of validos) {
    const idStr = String(p.id);
    const dataCacheIso = cacheMapa.get(idStr);
    if (!dataCacheIso) continue;
    const alt = alteracoes[normalizarNumero(p.numero)];
    if (alt?.data_emissao) continue;
    const dataRealIso = paraIso(p.data_prevista);
    if (dataRealIso && dataRealIso !== dataCacheIso) {
      await corrigirDataPrevistaCache(empresa, tipoCache, idStr, dataRealIso);
      corrigidos++;
    }
  }

  const inicioPeriodo = parseDataBR(dataInicial);
  const fimPeriodo = parseDataBR(dataFinal);
  const excluidas = await buscarExcluidasRecentes(empresa, tipoCache);
  const faltantes = maisRecentesPrimeiro(validos.filter(p => {
    if (idsCacheSet.has(String(p.id)) || excluidas.has(String(p.id))) return false;
    const dp = parseDataBR(p.data_prevista);
    if (!dp || dp < inicioPeriodo || dp > fimPeriodo) return false;
    return dentroDosUltimosDias(p.data_prevista, JANELA_CATCHUP_FALTANTES_DIAS);
  }), "data_prevista");
  let adicionados = 0;
  const inicioCatchUp = Date.now();
  for (const p of faltantes) {
    if (Date.now() - inicioCatchUp > ORCAMENTO_CATCHUP_MS) break;
    await sleep(PACE_MS);
    const detalhe = await buscarDetalhePedido(tokenV2, p.id);
    if (!detalhe) continue;
    const temNotaFiscal = Number(detalhe.id_nota_fiscal) > 0;
    if (temNotaFiscal) {
      await registrarExcluida(empresa, tipoCache, p.id, p.numero, "pedido já tem NF própria");
      continue;
    }
    const alt = alteracoes[normalizarNumero(p.numero)];
    let clienteCodigo = null;
    const cnpj = detalhe?.cliente?.cpf_cnpj || null;
    if (cnpj) clienteCodigo = (await buscarClientePorCnpj(tokenV2, cnpj))?.codigo || null;
    await upsertCacheLinha(empresa, tipoCache, {
      numero: p.numero, id: p.id,
      data: alt?.data_emissao ? formatarDataBR(alt.data_emissao) : p.data_prevista,
      vendedor: alt?.vendedor || p.nome_vendedor || "Sem vendedor",
      valor: parseFloat(p.valor || 0),
      numeroPedido: p.numero,
      clienteCnpj: cnpj, clienteCodigo,
      clienteRazaoSocial: detalhe?.cliente?.nome || null,
    });
    adicionados++;
  }

  return { removidos: idsFicticios.length, adicionados, corrigidos };
}

module.exports = {
  SUPABASE_URL, SUPABASE_KEY, supaHeaders,
  DESCRICOES_SERVICO_EXCLUIDAS, FINALIDADES_DEVOLUCAO,
  MARCADOR_REPRESENTACAO, MARGEM_DIAS_REPRESENTACAO,
  MARCADOR_AGUIA, MARGEM_DIAS_AGUIA, MARCADOR_VENDA_FUTURA_EXCLUIR,
  NATUREZAS_PRODUTO_EXCLUIDAS, naturezaProdutoExcluida,
  httpsRequest, sleep, PACE_MS, parseJSON, normalizarNumero,
  formatarDataBR, paraIso, parseDataBR, somarDiasBR, formatarDataBRDate, hojeBR,
  buscarAlteracoes, buscarClientePorCnpj, temMarcador,
  buscarMapeamentoResponsavel, resolverResponsavel,
  buscarTodasNotas, buscarTodasNotasServico, buscarDetalheNotaServico, buscarDetalheNotaFiscal,
  buscarTodosPedidos, buscarDetalhePedido, extrairNumeroPedido,
  extrairReferenciaOrigem, buscarVendedorDaNotaOrigem,
  salvarNoCache, definirPrazoOlist,
  buscarDataMaisAntigaCache,
  revalidarNotas, revalidarNotasServico, revalidarPedidos,
  registrarExcluida, lerTodasLinhasSupabase,
};
