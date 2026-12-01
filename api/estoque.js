// Relatório de Estoque — um único endpoint (acao=relatorio).
//
// Antes isso era dividido em 3 chamadas (produtos/produto/ordens) e o
// frontend fazia um loop produto-a-produto na Olist (600ms de pausa cada,
// ~250 produtos => minutos), porque cada produto precisava ser buscado
// individualmente tanto pra saber se era elegível quanto pra pegar o estoque.
//
// Isso não é mais necessário:
// - Elegibilidade/cadastro já vem pronta de `estoque_catalogo` (populada
//   1x/dia por api/estoque-sync-diario.js) — não bate mais na Olist aqui.
// - Estoque (saldo/reservado/disponível) vem da Olist v3 em lote
//   (`GET /estoque`, até 100 produtos por chamada) em vez de um por um.
// - Compras pendentes vêm da listagem de ordens de compra v3, que já traz
//   os itens embutidos — sem precisar buscar o detalhe de cada ordem.
const https = require("https");
const { getAccessToken } = require("./_lib/olist-auth");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const supabaseHeaders = { apikey: SUPABASE_KEY, Authorization: "Bearer " + SUPABASE_KEY, "Content-Type": "application/json" };

function httpsRequest(method, hostname, path, body, headers) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname, path, method, headers }, (res) => {
      const chunks = []; res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function parseJSON(text) { try { return JSON.parse(text); } catch { return {}; } }
function supaHost() { return SUPABASE_URL.replace("https://", ""); }

async function buscarCatalogoElegivel(empresa, incluirInativos) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  // `estoque_catalogo` agora também guarda produto inativado na Tiny (desde
  // 2026-11-23, pro CMV do módulo Financeiro não perder o custo de um
  // produto descontinuado — ver api/estoque-sync-diario.js). Esse relatório
  // é sobre estoque ATUAL, então por padrão só traz produto ativo — a tela
  // tem um checkbox "mostrar inativos" (desmarcado por padrão) pra incluir
  // os dois quando precisar olhar um produto descontinuado.
  const filtroAtivo = incluirInativos ? "" : "&ativo=eq.true";
  const r = await httpsRequest("GET", supaHost,
    `/rest/v1/estoque_catalogo?elegivel=eq.true${filtroAtivo}&empresa=eq.${empresa}&select=produto_id,sku,nome,categoria,fornecedor,unidade,estoque_minimo,ativo`,
    null, { apikey: SUPABASE_KEY, Authorization: "Bearer " + SUPABASE_KEY });
  return parseJSON(r.text);
}

// GET /estoque (v3) — saldo/reservado/disponível de até 100 produtos por
// chamada, paginado. Não filtra por ID, então pagina o catálogo inteiro.
//
// Importante: uma página que falhar (rate-limit, erro transitório da Olist)
// tem que INTERROMPER com erro, nunca ser tratada como "fim da lista". Antes
// (até 2026-11-23) `data.itens || []` virava `[]` numa resposta de erro, e
// como `[]` é "menor que o limit", o loop simplesmente parava ali — o
// relatório seguia em frente com só as páginas anteriores, mostrando os
// produtos das páginas que faltaram com estoque 0 (zerado), sem erro nenhum
// visível. Achado ao vivo: TECO2055 (produto da 2ª página) apareceu zerado
// num load e certo no load seguinte, exatamente o padrão de uma página
// perdida por instabilidade/rate-limit da Olist durante um sync pesado
// rodando em paralelo (financeiro/estoque-sync-diario).
async function buscarEstoqueTodos(accessToken) {
  const mapa = {};
  const limit = 100;
  let offset = 0;
  while (true) {
    const r = await httpsRequest("GET", "api.tiny.com.br",
      `/public-api/v3/estoque?limit=${limit}&offset=${offset}`,
      null, { Authorization: "Bearer " + accessToken });
    const data = parseJSON(r.text);
    if (r.status !== 200 || !Array.isArray(data.itens)) {
      throw new Error(`Falha ao buscar estoque na Olist (offset ${offset}, status ${r.status}): ${r.text.slice(0, 300)}`);
    }
    const itens = data.itens;
    itens.forEach(it => {
      mapa[it.idProduto] = {
        saldo: Number(it.saldo) || 0,
        reservado: Number(it.reservado) || 0,
        disponivel: Number(it.disponivel) || 0,
      };
    });
    const total = data.paginacao?.total ?? itens.length;
    offset += limit;
    if (itens.length < limit || offset >= total) break;
  }
  return mapa;
}

// Soma a quantidade pendente por produto nas ordens de compra em aberto (0)
// e em andamento (3) — lendo do espelho local `olist_ordens_compra` (ver
// sincronizarOrdensCompra abaixo) em vez de bater na Olist a cada abertura
// da aba Estoque (Fase 1 de docs/plano-otimizacao-arquitetura.md).
async function buscarComprasPendentesLocal(empresa) {
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/olist_ordens_compra?empresa=eq.${empresa}&situacao=in.(0,3)&select=itens`,
    null, supabaseHeaders);
  if (r.status >= 300) throw new Error(`olist_ordens_compra: HTTP ${r.status} - ${r.text.slice(0, 300)}`);
  const ordens = parseJSON(r.text) || [];
  const mapa = {};
  for (const ordem of ordens) {
    for (const item of ordem.itens || []) {
      const idProd = item.produto?.id;
      if (!idProd) continue;
      mapa[idProd] = (mapa[idProd] || 0) + (Number(item.quantidade) || 0);
    }
  }
  return mapa;
}

// Espelha TODAS as ordens de compra (qualquer situação) — o volume é pequeno
// o bastante (menos de 100 por empresa, medido em 2026-11-27) pra caber numa
// página só, sem checkpoint. Alimenta tanto "compras pendentes" (acima) quanto
// o CMV Paralelo em api/financeiro.js, que antes buscava isso ao vivo de novo.
async function sincronizarOrdensCompra(empresa, accessToken) {
  const linhas = [];
  const limit = 100;
  let offset = 0;
  while (true) {
    const r = await httpsRequest("GET", "api.tiny.com.br",
      `/public-api/v3/ordem-compra?limit=${limit}&offset=${offset}`,
      null, { Authorization: "Bearer " + accessToken });
    const data = parseJSON(r.text);
    if (r.status !== 200 || !Array.isArray(data.itens)) {
      throw new Error(`ordem-compra (sync, offset=${offset}): HTTP ${r.status} - ${r.text.slice(0, 300)}`);
    }
    for (const ordem of data.itens) {
      linhas.push({
        id: ordem.id, empresa, numero: ordem.numero != null ? String(ordem.numero) : null,
        data: ordem.data || null, data_prevista: ordem.dataPrevista || null, situacao: ordem.situacao != null ? String(ordem.situacao) : null,
        desconto: Number(String(ordem.desconto || "0").replace(",", ".")) || 0, frete: Number(ordem.frete) || 0,
        total_produtos: Number(ordem.totalProdutos) || null, total_pedido_compra: Number(ordem.totalPedidoCompra) || null,
        contato_id: ordem.contato?.id || null, contato_nome: ordem.contato?.nome || null,
        categoria_id: ordem.categoria?.id || null, categoria_nome: ordem.categoria?.nome || null,
        itens: ordem.itens || [], atualizado_em: new Date().toISOString(),
      });
    }
    const total = data.paginacao?.total ?? data.itens.length;
    offset += limit;
    if (data.itens.length < limit || offset >= total) break;
  }
  if (linhas.length) {
    const payload = JSON.stringify(linhas);
    const ru = await httpsRequest("POST", supaHost(), "/rest/v1/olist_ordens_compra?on_conflict=id,empresa", payload,
      { ...supabaseHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
    if (ru.status >= 300) throw new Error(`upsert olist_ordens_compra: HTTP ${ru.status} - ${ru.text.slice(0, 500)}`);
  }
  return linhas.length;
}

async function marcarSyncOrdensCompra(empresa, erro, totalSincronizado) {
  const payload = JSON.stringify({
    empresa, entidade: "ordens_compra", ultima_tentativa_em: new Date().toISOString(),
    ultimo_erro: erro || null, ...(erro ? {} : { concluido_em: new Date().toISOString(), total_sincronizado: totalSincronizado }),
  });
  await httpsRequest("POST", supaHost(), "/rest/v1/olist_sync_status?on_conflict=empresa,entidade", payload,
    { ...supabaseHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
}

// Webhook "Notificações de lançamentos de estoque" da extensão Webhooks da
// Olist (ver docs/plano-otimizacao-arquitetura.md §6.1 e CLAUDE.md, Fase 3).
//
// **A documentação oficial (api-docs.erp.olist.com) estava errada** — achado
// ao vivo em produção em 2026-12-01, com avisos reais já chegando desde que a
// URL foi cadastrada no painel: o payload de verdade é
// `{versao, cnpj, tipo:"estoque", dados:{idProduto, sku, nome, saldo}}` — um
// produto por chamada (objeto `dados`, não array `produtos[]`), sem
// `evento`/`data_hora` no nível raiz, e sem `saldo_anterior`/`tipo_movimento`/
// `deposito_id`/`deposito_nome`/`observacao` — nenhum desses campos existe no
// payload real, só no doc. `cnpj` vem no payload (não documentado) mas ainda
// não é usado pra nada (a empresa já vem da URL cadastrada, `?empresa=`).
// Antes desta correção, todo aviso real caía no ramo "payload inesperado" e
// era só logado, nunca salvo — nenhum dado foi perdido (não existia dado
// salvo ainda), mas o endpoint não funcionava de fato. Aceita as duas formas
// (a documentada e a real) por segurança, caso a Olist mude de novo.
// Grava só o saldo mais recente por produto (upsert, não um log histórico) —
// ainda não é lido por nenhuma tela; é o alicerce do cache de saldo com TTL
// curto proposto em §6.3, a decisão de consumir isso no relatório de Estoque
// fica pra depois. Segue sem responder a pergunta físico vs. disponível vs.
// depósito — o payload real tem MENOS campos que o documentado, então essa
// dúvida continua em aberto (ver CLAUDE.md).
async function salvarSaldoWebhook(empresa, produtos) {
  const validos = produtos.filter(p => p.idProduto ?? p.id);
  if (!validos.length) return;
  const payload = JSON.stringify(validos.map(p => ({
    empresa, produto_id: p.idProduto ?? p.id, sku: p.sku || null, nome: p.nome || null,
    saldo: p.saldo ?? null, saldo_anterior: p.saldo_anterior ?? null,
    tipo_movimento: p.tipo_movimento || null, deposito_id: p.deposito_id ?? null,
    deposito_nome: p.deposito_nome || null, observacao: p.observacao || null,
    evento_data_hora: p.dataHoraEvento || null, recebido_em: new Date().toISOString(),
  })));
  await httpsRequest("POST", supaHost(), "/rest/v1/estoque_saldo_webhook?on_conflict=empresa,produto_id", payload,
    { ...supabaseHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
}

module.exports = async (req, res) => {
  // Webhook da Olist — sempre POST, sem mecanismo de assinatura/autenticação
  // documentado pela Olist (confirmado 2026-12-01: nenhuma das duas páginas
  // oficiais menciona header/HMAC/token no payload), então a defesa é nossa:
  // a URL cadastrada no painel da Olist carrega um token próprio por query
  // string. A Olist exige resposta HTTP 200 em até 5s pra não reenviar/
  // acabar desativando o webhook (as duas páginas da doc discordam entre si
  // sobre o número exato de tentativas — 10 numa, 3 na outra — então o mais
  // seguro é sempre responder 200 rápido e nunca deixar um erro interno virar
  // retentativa), por isso qualquer falha de processamento aqui dentro é só
  // logada (console.error), nunca propagada como status != 200.
  if (req.query.acao === "webhook-estoque") {
    if (req.method !== "POST") return res.status(405).json({ erro: "method not allowed" });
    const tokenEsperado = process.env.WEBHOOK_ESTOQUE_SECRET;
    if (!tokenEsperado || req.query.token !== tokenEsperado) {
      return res.status(401).json({ erro: "token invalido" });
    }
    const empresaWebhook = String(req.query.empresa || "rampa").toLowerCase();
    try {
      const corpo = typeof req.body === "string" ? parseJSON(req.body) : (req.body || {});
      // Formato real visto em produção (2026-12-01): {tipo:"estoque", dados:{...}}
      // um produto por chamada — diferente do formato documentado
      // {evento:"atualizacao_estoque", produtos:[...]}. Aceita os dois.
      let produtos = [];
      if (Array.isArray(corpo.produtos)) {
        produtos = corpo.produtos.map(p => ({ ...p, dataHoraEvento: corpo.data_hora }));
      } else if (corpo.dados && typeof corpo.dados === "object") {
        produtos = [corpo.dados];
      }
      if (produtos.length) {
        await salvarSaldoWebhook(empresaWebhook, produtos);
      } else {
        console.error(`[webhook-estoque] payload inesperado (empresa=${empresaWebhook}):`, JSON.stringify(corpo).slice(0, 500));
      }
    } catch (e) {
      console.error(`[webhook-estoque] erro ao processar (empresa=${empresaWebhook}):`, e.message);
    }
    return res.status(200).json({ status: "processado" });
  }


  // Cron da Olist dispara sempre via GET com esse header — checado ANTES de
  // qualquer outro tratamento de método (mesmo padrão corrigido em 2026-11-20
  // pro estoque-sync-diario/financeiro, ver CLAUDE.md "Falha silenciosa do
  // cron diário").
  const empresaCron = String(req.query.empresa || "rampa").toLowerCase();
  if (req.headers["x-vercel-cron-schedule"] || req.query.acao === "sync-ordens-compra") {
    try {
      const accessToken = await getAccessToken(empresaCron);
      const total = await sincronizarOrdensCompra(empresaCron, accessToken);
      await marcarSyncOrdensCompra(empresaCron, null, total);
      return res.status(200).json({ ok: true, empresa: empresaCron, total });
    } catch (e) {
      await marcarSyncOrdensCompra(empresaCron, e.message, null);
      return res.status(500).json({ ok: false, erro: e.message });
    }
  }

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  const acao = req.query.acao;
  const empresa = String(req.query.empresa || "rampa").toLowerCase();
  const incluirInativos = String(req.query.inativos || "").toLowerCase() === "true";

  try {
    if (acao === "relatorio") {
      const catalogo = await buscarCatalogoElegivel(empresa, incluirInativos);
      if (!catalogo.length) {
        return res.status(200).json({ relatorio: [], catalogoVazio: true });
      }

      const accessToken = await getAccessToken(empresa);
      const [estoqueMap, comprasMap] = await Promise.all([
        buscarEstoqueTodos(accessToken),
        buscarComprasPendentesLocal(empresa),
      ]);

      const relatorio = catalogo.map(p => {
        const e = estoqueMap[p.produto_id] || { saldo: 0, reservado: 0, disponivel: 0 };
        const emCompra = comprasMap[p.produto_id] || 0;
        const dispMaisCompras = e.disponivel + emCompra;
        const estoqueMinimo = Number(p.estoque_minimo) || 0;
        // Não trava em 0: negativo deixa claro que o produto está acima do
        // estoque mínimo (disp.+compras > EM), não só "sem necessidade".
        const necessidade = estoqueMinimo - dispMaisCompras;
        return {
          id: p.produto_id, sku: p.sku || "", nome: p.nome, unidade: p.unidade || "",
          categoria: p.categoria || "—", fornecedor: p.fornecedor || "—", ativo: p.ativo,
          estoqueFisico: e.saldo, estoqueReservado: e.reservado, estoqueDisponivel: e.disponivel,
          emCompra, dispMaisCompras, estoqueMinimo, necessidade,
        };
      });
      relatorio.sort((a, b) => b.necessidade - a.necessidade || a.nome.localeCompare(b.nome));

      return res.status(200).json({ relatorio });
    }

    return res.status(400).json({ erro: "acao invalida. Use: relatorio" });

  } catch (e) {
    return res.status(500).json({ erro: e.message, stack: e.stack });
  }
};
