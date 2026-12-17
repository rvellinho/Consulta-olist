// DRE + plano de contas + CRUD de lançamentos manuais + sync diário.
// Fundido num arquivo só (antes: api/financeiro.js + api/financeiro-sync-diario.js)
// pra caber no limite de 12 Serverless Functions do plano Hobby da Vercel — ver
// CLAUDE.md "Vercel serverless — limitações". O sync diário roda agora via
// `?acao=sync-diario` (antes era o arquivo inteiro) — ver vercel.json (crons).
//
// Nota sobre o sync diário (GET /caixa): devolve 403 com a conexão OAuth atual
// — testado ao vivo, a lista de "roles" do token de acesso não inclui nenhuma
// de caixa/extrato. Por isso NÃO existe aqui uma fase "caixa" separada e barata
// (uma chamada por categoria) como foi pensado antes de testar. Em vez disso:
//   - Receita (grupos 1.xx) vem de contas-receber, pelo mês de EMISSÃO
//     (dataCompetencia nunca vem preenchida em contas a receber na prática —
//     confirmado ao vivo em várias notas pagas; emissão já é a competência de
//     uma venda, então nem precisa de janela alargada aqui).
//   - Imposto sobre venda (5.01) e despesas/CMV (2.xx/3.xx/4.xx) vêm de
//     contas-pagar, numa janela alargada por vencimento (±1 mês), com detalhe
//     por título decidindo o mês real: dataCompetencia pro imposto,
//     dataLiquidacao (data em que foi de fato pago) pra despesa.
const https = require("https");
const { getAccessToken } = require("./_lib/olist-auth");
const { getConfigEmpresa } = require("./_lib/empresas");
// Mesmos filtros de exclusão que relatorio_cache já aplica (venda futura
// "Simples Faturamento" e remessa de garantia — ver "2026-12-02" no
// CLAUDE.md) — usados em buscarVendasDoMes (CMV Paralelo) pra não contar
// como venda real uma nota que o Relatório de Vendas/DRE já exclui.
const { temMarcador, MARCADOR_VENDA_FUTURA_EXCLUIR, naturezaProdutoExcluida } = require("./_lib/relatorio-coleta");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const CRON_SECRET = process.env.CRON_SECRET;

function httpsRequest(method, hostname, path, body, headers) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname, path, method, headers }, (res) => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
// O ritmo entre chamadas era 600ms (~100/min), calibrado pro limite assumido
// de 120/min — só que o limite REAL da conta (header `x-limit-api` na V2,
// confirmado ao vivo em 2026-11-26 pras duas empresas) é 60/min. 600ms
// rodava ~70% mais rápido do que a conta permite, todo santo dia,
// independente de qualquer bloqueio pontual — ver PACE_MS abaixo.
// Esse limite é da CONTA Olist, não do nosso app: Mercos (só Rampa) e
// Nuvemshop (Rampa e TF) também fazem chamadas contra a mesma conta, sem a
// gente ter visibilidade de quanto cada um consome num dado minuto. Por
// pedido do Rafael (2026-11-26, "ser bem conservadores"), o ritmo passou a
// visar só ~metade do limite pra nós (30/min), deixando a outra metade de
// margem pra essas integrações — ver "Rate limit Olist" no CLAUDE.md.
const PACE_MS = 2000; // ~30/min pra nós, deixando margem pra Mercos/Nuvemshop
// Olist diz "aguarde alguns minutos" nesse erro (429 na V3, ou "API Bloqueada"
// no corpo da V2) — mas o loop tentava de novo em só 600ms, o que mantinha o
// bloqueio ativo pelo resto do orçamento inteiro, em vez de dar o tempo que a
// própria Olist pede. Qualquer catch que bata nesse padrão insere uma pausa
// bem maior antes do próximo item, pras chamadas seguintes terem chance real
// de passar (achado em produção, 2026-11-26 — centenas de 429 por dia desde
// 2026-11-23, sempre no mesmo ritmo de 600ms).
const PADRAO_BLOQUEIO_OLIST = /HTTP 429|API Bloqueada|Excedido o n.mero de acessos/i;
async function pausaSeBloqueio(erro, contexto) {
  if (PADRAO_BLOQUEIO_OLIST.test(erro?.message || "")) {
    console.error(`[financeiro-sync] bloqueio da Olist detectado (${contexto}), pausando 15s`);
    await sleep(15000);
  }
}
function parseJSON(text) { try { return JSON.parse(text); } catch { return {}; } }
function parseBody(reqBody) {
  if (!reqBody) return {};
  if (typeof reqBody === "object") return reqBody;
  if (typeof reqBody === "string") return parseJSON(reqBody);
  return {};
}

const supaHeaders = {
  apikey: SUPABASE_KEY,
  Authorization: "Bearer " + SUPABASE_KEY,
  "Content-Type": "application/json",
};
function supaHost() { return SUPABASE_URL.replace("https://", ""); }

// ============================================================================
// DRE + plano de contas + CRUD manual (antigo api/financeiro.js)
// ============================================================================

// --- estrutura fixa do DRE (ver plano: "Plano de contas") ---
// sinal: como o bloco entra no resultado acumulado. subtotalNome: o rótulo do
// subtotal exibido IMEDIATAMENTE DEPOIS deste bloco (null = não fecha subtotal).
const ESTRUTURA_DRE = [
  { bloco: "Receita Bruta", linhas: ["receita_bruta"], sinal: 1, subtotalNome: null },
  { bloco: "Deduções da Receita Bruta", linhas: ["deducao_receita_bruta"], sinal: -1, subtotalNome: "Receita Líquida" },
  { bloco: "Custo da Mercadoria/Serviço Vendido", linhas: ["custo_mercadoria"], sinal: -1, subtotalNome: "Lucro Bruto" },
  {
    bloco: "Despesas Operacionais",
    linhas: ["despesa_marketing", "despesa_vendas_diretas", "custos_comerciais", "despesa_fretes",
      "despesa_infraestrutura", "despesa_pessoal", "despesa_estoque_armazenamento", "despesa_veiculos",
      "outras_despesas_operacao"],
    sinal: -1, subtotalNome: "Resultado Antes de Juros",
  },
  { bloco: "Despesas Financeiras (Juros)", linhas: ["despesa_endividamento"], sinal: -1, subtotalNome: "Lucro Líquido" },
  { bloco: "Distribuição de Lucro", linhas: ["distribuicao_lucro"], sinal: -1, subtotalNome: "Resultado do Período" },
];

async function buscarPlanoContas() {
  const r = await httpsRequest("GET", supaHost(),
    "/rest/v1/financeiro_plano_contas?select=codigo_grupo,descricao_grupo,linha_dre,ordem,regime,entra_dre,fonte_tiny&order=ordem.asc",
    null, supaHeaders);
  return parseJSON(r.text);
}

async function buscarMensal(empresas, ano, mes) {
  const filtroEmpresa = empresas.length === 1 ? `empresa=eq.${empresas[0]}` : `empresa=in.(${empresas.join(",")})`;
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/financeiro_mensal?${filtroEmpresa}&ano=eq.${ano}&mes=eq.${mes}&select=empresa,codigo_grupo,categoria_id,origem,regime,valor,titulo_tipo,titulo_id,intercompany,descricao,historico,data_emissao,data_pagamento`,
    null, supaHeaders);
  return parseJSON(r.text);
}

// Nível 3 do DRE (ver CLAUDE.md "árvore de nível 3"): categoria_id já carrega
// o código de 3 níveis da própria Tiny (ex: "1.01.03 Serviços prestados"),
// extraído como codigo_leaf/descricao_raw em financeiro_categorias — uma
// leitura por empresa (categoria_id é um ID da conta Olist daquela empresa,
// então não dá pra misturar entre rampa/tf no consolidado).
async function buscarCategoriasPorEmpresa(empresas) {
  const porEmpresa = {};
  const leavesPorGrupo = {}; // { [codigo_grupo]: Set<descricao_raw> } — todas as subcategorias conhecidas, pra sempre aparecerem na árvore (mesmo com R$0) em ordem numérica.
  for (const empresa of empresas) {
    const r = await httpsRequest("GET", supaHost(),
      `/rest/v1/financeiro_categorias?empresa=eq.${empresa}&select=categoria_id,descricao_raw,codigo_grupo`, null, supaHeaders);
    const linhas = parseJSON(r.text);
    const mapa = {};
    (Array.isArray(linhas) ? linhas : []).forEach(l => {
      mapa[l.categoria_id] = l.descricao_raw;
      if (l.codigo_grupo && l.descricao_raw) {
        if (!leavesPorGrupo[l.codigo_grupo]) leavesPorGrupo[l.codigo_grupo] = new Set();
        leavesPorGrupo[l.codigo_grupo].add(l.descricao_raw);
      }
    });
    porEmpresa[empresa] = mapa;
  }
  porEmpresa.__leavesPorGrupo = leavesPorGrupo;
  return porEmpresa;
}
// Rótulo da subcategoria (nível 3) de uma linha de financeiro_mensal/manuais.
// Nem toda linha tem categoria_id (CMV vem do item da nota, não de uma
// categoria financeira) — essas ganham um rótulo sintético em vez de ficarem
// sem nível 3.
function resolverLeaf(l, categoriasPorEmpresa) {
  if (l.categoria_id != null) {
    const descricao = categoriasPorEmpresa[l.empresa]?.[l.categoria_id];
    if (descricao) return descricao;
  }
  // 4.01 virou "Custo da Mercadoria Vendida (CMV)" com 2 subgrupos sintéticos
  // — Vendas (nota de venda × custo) e Devoluções (nota de devolução de
  // venda × custo, negativo) — pedido do Rafael, 2026-11-27: antes só existia
  // "Vendas" (rotulado "sem categoria"), devolução de venda nunca descontava
  // o CMV (só a receita, 1.01.04) — ver CLAUDE.md.
  if (l.titulo_tipo === "cmv") return "Vendas";
  if (l.titulo_tipo === "cmv_devolucao") return "Devoluções";
  if (l.subitem) return l.subitem; // lançamento manual
  return "Sem subcategoria";
}

async function buscarManuais(empresas, ano, mes) {
  const filtroEmpresa = empresas.length === 1 ? `empresa=eq.${empresas[0]}` : `empresa=in.(${empresas.join(",")})`;
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/financeiro_lancamentos_manuais?${filtroEmpresa}&ano=eq.${ano}&mes=eq.${mes}&select=*&order=codigo_grupo.asc`,
    null, supaHeaders);
  return parseJSON(r.text);
}

// Cada grupo/linha/bloco guarda {operacional, intercompany} em vez de um valor
// só — ver CLAUDE.md "Intercompany Rampa↔TF". `valor`/`total`/`resultadoFinal`
// continuam somando os dois (operacional + intercompany), sem mudar o que já
// existia; os campos novos (*Operacional/*Intercompany) são só a abertura.
function montarDRE(planoContas, linhasMensal, linhasManuais, categoriasPorEmpresa, alocacoesOrigem, alocacoesDestino) {
  alocacoesOrigem = alocacoesOrigem || {};
  alocacoesDestino = alocacoesDestino || [];
  const porGrupo = {}; // { [codigo_grupo]: {operacional, intercompany} }
  const porGrupoLeaf = {}; // { [codigo_grupo]: { [descricaoLeaf]: {operacional, intercompany} } }
  const naoClassificado = { total: 0, qtd: 0, itens: [] };

  // Semeia toda subcategoria conhecida (financeiro_categorias) com R$0 — assim
  // ela sempre aparece na árvore de nível 3, na posição numérica certa, mesmo
  // sem nenhum lançamento no mês (decisão do Rafael, 2026-11-24: evita que uma
  // conta como "1.01.02 Produtos vendidos (PDV)" simplesmente suma da lista
  // quando não teve movimento, em vez de aparecer como R$0,00).
  const leavesPorGrupo = categoriasPorEmpresa.__leavesPorGrupo || {};
  for (const [grupo, descricoes] of Object.entries(leavesPorGrupo)) {
    // 4.01 (CMV) nunca usa categoria real da Tiny — só os 2 subgrupos
    // sintéticos Vendas/Devoluções (ver resolverLeaf) — semear as categorias
    // antigas ("Compras de mercadoria"/"(-) Devoluções de compras de
    // mercadoria", nunca usadas desde que o CMV passou a vir de nota×custo em
    // 2026-11-21) só poluiria a árvore com 2 linhas de R$0,00 permanentes.
    if (grupo === "4.01") continue;
    porGrupoLeaf[grupo] = {};
    for (const descricao of descricoes) {
      porGrupoLeaf[grupo][descricao] = { operacional: 0, intercompany: 0 };
    }
  }

  function somar(grupo, valor, intercompany, leaf) {
    if (!porGrupo[grupo]) porGrupo[grupo] = { operacional: 0, intercompany: 0 };
    if (intercompany) porGrupo[grupo].intercompany += valor;
    else porGrupo[grupo].operacional += valor;

    if (!porGrupoLeaf[grupo]) porGrupoLeaf[grupo] = {};
    if (!porGrupoLeaf[grupo][leaf]) porGrupoLeaf[grupo][leaf] = { operacional: 0, intercompany: 0 };
    if (intercompany) porGrupoLeaf[grupo][leaf].intercompany += valor;
    else porGrupoLeaf[grupo][leaf].operacional += valor;
  }

  for (const l of linhasMensal) {
    const valor = Number(l.valor) || 0;
    if (!l.codigo_grupo) {
      naoClassificado.total += valor;
      naoClassificado.qtd += 1;
      naoClassificado.itens.push({
        empresa: l.empresa, categoria_id: l.categoria_id,
        categoriaRaw: categoriasPorEmpresa[l.empresa]?.[l.categoria_id] || null,
        origem: l.origem, titulo_tipo: l.titulo_tipo, titulo_id: l.titulo_id, valor,
        intercompany: !!l.intercompany, descricao: l.descricao, historico: l.historico,
        data_emissao: l.data_emissao, data_pagamento: l.data_pagamento,
      });
      continue;
    }
    const aloc = l.titulo_tipo === "pagar" ? alocacoesOrigem[`${l.titulo_tipo}:${l.titulo_id}`] : null;
    if (aloc) {
      // Redesenho 2026-11-24 (decisão do Rafael): Operacional sempre mostra o
      // valor BRUTO lançado na empresa, sem split — Intercompany vira um
      // ajuste com SINAL (negativo aqui, na origem que pagou), e o Total
      // (Operacional + Intercompany) é que reflete o real da empresa depois
      // da realocação. Ver "intercompany MANUAL (despesas)" acima.
      const leaf = resolverLeaf(l, categoriasPorEmpresa);
      const alocado = Math.min(Number(aloc.valor_alocado) || 0, valor);
      somar(l.codigo_grupo, valor, false, leaf);
      if (alocado > 0) somar(l.codigo_grupo, -alocado, true, leaf);
    } else if (l.intercompany) {
      // Venda/CMV automático Rampa→TF (grupos 1.01/4.01): Real sempre mostra o
      // valor cheio, igual uma venda normal (pedido do Rafael, 2026-11-24) — e
      // o ajuste intercompany entra com o valor NEGADO (não só "não invertido"
      // como antes) pras duas linhas, receita e CMV. Como a Rampa vende pra TF
      // abaixo do custo, isso faz a coluna Intercompany do bloco Lucro Bruto
      // (receita negada − CMV negado, com o sinal -1 do bloco de CMV) virar
      // POSITIVA — o espelho do resultado real negativo que fica na coluna
      // Real — e a coluna Ajustado (Real+Intercompany) zera pra essas linhas,
      // já que o efeito é todo absorvido pela relação entre as empresas.
      const leaf = resolverLeaf(l, categoriasPorEmpresa);
      somar(l.codigo_grupo, valor, false, leaf);
      somar(l.codigo_grupo, -valor, true, leaf);
    } else {
      somar(l.codigo_grupo, valor, false, resolverLeaf(l, categoriasPorEmpresa));
    }
  }
  // Entradas sintéticas da alocação intercompany: dinheiro que, pela
  // alocação manual, é desta empresa mesmo tendo sido pago pela outra — não
  // existe nenhuma linha real em financeiro_mensal pra isso, por isso entra
  // direto aqui, na categoria de destino escolhida (ver
  // buscarAlocacoesParaDestino). Nunca passado em modo consolidado (ver
  // acao=dre) — lá o título real da origem já conta o valor cheio uma vez só,
  // e somar de novo aqui duplicaria.
  for (const a of alocacoesDestino) {
    if (!a.codigo_grupo_destino || !(a.valor > 0)) continue;
    // leaf_destino (nível 3, escolhido no modal — ver "intercompany: categoria de
    // destino no nível 3") é o normal desde 2026-11-24; o fallback cobre só as
    // poucas alocações migradas do desenho antigo, que nunca tiveram leaf.
    const leaf = a.leaf_destino || a.nota || `Intercompany de ${String(a.empresa_origem || "").toUpperCase()} — ${a.descricaoOrigem || a.historicoOrigem || "despesa"}`;
    somar(a.codigo_grupo_destino, a.valor, true, leaf);
  }
  for (const l of linhasManuais) {
    if (!l.codigo_grupo) continue;
    // Lançamentos manuais (provisões/ajustes) nunca são intercompany — esse
    // esquema só existe pra lançamentos que vêm da Olist (nota de venda da
    // Rampa pra TF, ou despesa marcada manualmente num título real).
    // Precisa passar por resolverLeaf (categoria_id tem prioridade sobre
    // subitem) — sem isso, um manual lançado com categoria real (ex: pra
    // cobrir um título que a Tiny não lista, categoria "6.02.03 Parcelas de
    // Empréstimos e Parcelamentos") caía sempre no rótulo genérico
    // "Lançamento manual", nunca batendo no REGEX_LEAF_PARCELAS_EMPRESTIMO
    // usado tanto pra tirar essa leaf de "Fora do DRE" quanto pra somá-la em
    // "Resultado com Amortizações" (achado ao vivo, 2026-11-27).
    const leaf = resolverLeaf(l, categoriasPorEmpresa);
    somar(l.codigo_grupo, Number(l.valor) || 0, false, leaf === "Sem subcategoria" ? "Lançamento manual" : leaf);
  }

  // Nível 3 (leafs) de um grupo, em ordem numérica da conta (1.01.01,
  // 1.01.02... — ver nota de ordenação abaixo) — usado tanto pros grupos que
  // entram no DRE quanto pros que ficam de fora dele (6.01/6.02).
  function montarLeafsOrdenados(codigoGrupo) {
    return Object.entries(porGrupoLeaf[codigoGrupo] || {})
      .map(([descricao, v]) => ({
        descricao, valor: v.operacional + v.intercompany,
        valorOperacional: v.operacional, valorIntercompany: v.intercompany,
      }))
      .sort((a, b) => {
        // Ordem numérica da conta (1.01.01, 1.01.02, 1.01.03, 1.01.04...) —
        // antes ordenava por valor absoluto, o que colocava "1.01.04 (-)
        // Devoluções" antes de "1.01.03 Serviços prestados" sempre que a
        // devolução fosse maior em módulo do que o serviço. Leaf sem código
        // numérico na descrição (CMV, lançamento manual, "sem subcategoria")
        // não tem como ordenar por conta — fica depois das que têm, por
        // valor absoluto entre si (comportamento antigo).
        const codigoA = /^(\d+(?:\.\d+)*)/.exec(a.descricao)?.[1];
        const codigoB = /^(\d+(?:\.\d+)*)/.exec(b.descricao)?.[1];
        if (codigoA && codigoB) {
          return codigoA.localeCompare(codigoB, undefined, { numeric: true });
        }
        if (codigoA) return -1;
        if (codigoB) return 1;
        return Math.abs(b.valor) - Math.abs(a.valor);
      });
  }

  // Busca por TEXTO (não por codigo_leaf/prefixo numérico) — achado ao vivo
  // que a TF numera essa mesma conta como "5.02.03" na própria Tiny (mesmo
  // grupo_raw "6.02 Saídas", prefixo diferente do da Rampa). Compartilhado
  // entre o filtro da tabela "fora do DRE" (abaixo) e o cálculo de
  // amortização (mais abaixo, onde essa linha já aparece em destaque).
  const REGEX_LEAF_PARCELAS_EMPRESTIMO = /Parcelas de Empr[eé]stimos e Parcelamentos/i;

  const porLinhaDre = {}; // { [linha_dre]: {operacional, intercompany} }
  const gruposPorLinhaDre = {};
  // "Fora do DRE" (grupos com entra_dre=false, hoje só 6.01/6.02) — pedido do
  // Rafael, 2026-11-26: mostrar numa tabela separada, só pra conferência (ver
  // se não tem lançamento de contas a pagar que devia estar numa categoria
  // real do DRE em vez de cair aqui). Nunca entram em porLinhaDre/blocos.
  const gruposForaDre = [];
  for (const grupo of planoContas) {
    const valores = porGrupo[grupo.codigo_grupo] || { operacional: 0, intercompany: 0 };
    if (!grupo.entra_dre) {
      // "Parcelas de Empréstimos e Parcelamentos" não repete aqui — pedido do
      // Rafael, 2026-11-26: já aparece em destaque na tabela de Amortização
      // logo acima, não precisa mostrar de novo na conferência, nem duplicar
      // no TOTAL do grupo (6.02 Saídas) — por isso tira o valor dessa leaf do
      // total também, não só da lista de nível 3.
      const leafsCompletos = montarLeafsOrdenados(grupo.codigo_grupo);
      const leafs = leafsCompletos.filter(lf => !REGEX_LEAF_PARCELAS_EMPRESTIMO.test(lf.descricao));
      const removido = leafsCompletos
        .filter(lf => REGEX_LEAF_PARCELAS_EMPRESTIMO.test(lf.descricao))
        .reduce((acc, lf) => ({
          operacional: acc.operacional + lf.valorOperacional,
          intercompany: acc.intercompany + lf.valorIntercompany,
        }), { operacional: 0, intercompany: 0 });
      const valoresSemAmortizacao = {
        operacional: valores.operacional - removido.operacional,
        intercompany: valores.intercompany - removido.intercompany,
      };
      gruposForaDre.push({
        codigo_grupo: grupo.codigo_grupo, descricao_grupo: grupo.descricao_grupo,
        valor: valoresSemAmortizacao.operacional + valoresSemAmortizacao.intercompany,
        valorOperacional: valoresSemAmortizacao.operacional, valorIntercompany: valoresSemAmortizacao.intercompany,
        leafs,
      });
      continue;
    }
    const leafs = montarLeafsOrdenados(grupo.codigo_grupo);
    if (!porLinhaDre[grupo.linha_dre]) porLinhaDre[grupo.linha_dre] = { operacional: 0, intercompany: 0 };
    porLinhaDre[grupo.linha_dre].operacional += valores.operacional;
    porLinhaDre[grupo.linha_dre].intercompany += valores.intercompany;
    (gruposPorLinhaDre[grupo.linha_dre] = gruposPorLinhaDre[grupo.linha_dre] || []).push({
      codigo_grupo: grupo.codigo_grupo, descricao_grupo: grupo.descricao_grupo,
      valor: valores.operacional + valores.intercompany,
      valorOperacional: valores.operacional, valorIntercompany: valores.intercompany,
      leafs,
    });
  }

  let acumulado = 0, acumuladoOperacional = 0, acumuladoIntercompany = 0;
  const blocos = ESTRUTURA_DRE.map(def => {
    const grupos = def.linhas.flatMap(ld => gruposPorLinhaDre[ld] || []);
    const totalOperacional = def.linhas.reduce((s, ld) => s + (porLinhaDre[ld]?.operacional || 0), 0);
    const totalIntercompany = def.linhas.reduce((s, ld) => s + (porLinhaDre[ld]?.intercompany || 0), 0);
    const total = totalOperacional + totalIntercompany;
    acumulado += def.sinal * total;
    acumuladoOperacional += def.sinal * totalOperacional;
    acumuladoIntercompany += def.sinal * totalIntercompany;
    return {
      bloco: def.bloco, sinal: def.sinal, total, totalOperacional, totalIntercompany, grupos,
      subtotalNome: def.subtotalNome,
      subtotalValor: def.subtotalNome ? acumulado : null,
      subtotalOperacional: def.subtotalNome ? acumuladoOperacional : null,
      subtotalIntercompany: def.subtotalNome ? acumuladoIntercompany : null,
    };
  });

  // "Resultado com Amortizações" — pedido do Rafael, 2026-11-26: 6.02.03
  // (parcelas de empréstimo pagas, fora do DRE) mistura principal + juros;
  // o juros já está corretamente em 3.01.02 (Despesas Financeiras, dentro do
  // DRE). Separa o principal (Valor Amortizado = 6.02.03 − 3.01.02) e mostra
  // um resultado ajustado que também desconta esse principal do Resultado do
  // Período — ele é saída de caixa real (pagamento de dívida), mas não é uma
  // despesa do regime de competência do DRE normal.
  // Busca por TEXTO (REGEX_LEAF_PARCELAS_EMPRESTIMO, declarada acima — não
  // por codigo_leaf/prefixo numérico): achado ao vivo que a TF numera essa
  // conta na própria Tiny como "5.02.03" (mesmo grupo_raw "6.02 Saídas",
  // prefixo diferente do da Rampa) — um prefixo fixo "6.02.03" bateria certo
  // só pra Rampa e ficaria mudo pra TF (e pro consolidado, que soma as
  // duas). Soma (em vez de achar só a 1ª ocorrência) porque o consolidado
  // tem as duas variantes de texto como leafs DIFERENTES no mesmo grupo.
  function somarLeafsPorTexto(codigoGrupo, regex) {
    const leafsGrupo = porGrupoLeaf[codigoGrupo] || {};
    let operacional = 0, intercompany = 0;
    for (const [descricao, v] of Object.entries(leafsGrupo)) {
      if (regex.test(descricao)) { operacional += v.operacional; intercompany += v.intercompany; }
    }
    return { operacional, intercompany, valor: operacional + intercompany };
  }
  const amortLinha6023 = somarLeafsPorTexto("6.02", REGEX_LEAF_PARCELAS_EMPRESTIMO);
  const amortJuros = somarLeafsPorTexto("3.01", /Despesas de empr[eé]stimos e financiamentos/i);
  const amortValorAmortizado = {
    operacional: amortLinha6023.operacional - amortJuros.operacional,
    intercompany: amortLinha6023.intercompany - amortJuros.intercompany,
    valor: amortLinha6023.valor - amortJuros.valor,
  };
  const amortizacao = {
    linha6023: amortLinha6023,
    valorAmortizado: amortValorAmortizado,
    juros: amortJuros,
    resultadoComAmortizacoes: {
      operacional: acumuladoOperacional - amortValorAmortizado.operacional,
      intercompany: acumuladoIntercompany - amortValorAmortizado.intercompany,
      valor: acumulado - amortValorAmortizado.valor,
    },
  };

  return {
    blocos, resultadoFinal: acumulado,
    resultadoFinalOperacional: acumuladoOperacional, resultadoFinalIntercompany: acumuladoIntercompany,
    naoClassificado, gruposForaDre, amortizacao,
  };
}

// ============================================================================
// Sync diário (antigo api/financeiro-sync-diario.js) — acionado via
// ?acao=sync-diario, nunca chamado pelo frontend (só pelo cron no vercel.json).
// ============================================================================

const ORCAMENTO_TOTAL_MS = 280000; // folga sob os 300s de maxDuration (vercel.json)
const MAX_TENTATIVAS_POR_TITULO = 3;
const SALVAR_PROGRESSO_A_CADA = 20;
// Mesmo raciocínio do estoque: precisa ser bem maior que o intervalo do cron
// diário (~24h), senão uma execução que precisa de vários dias pra terminar
// nunca termina (recomeça do zero todo dia antes de acabar).
const TRAVADO_APOS_MS = 36 * 60 * 60 * 1000;

function mesAlvoAnterior(ano, mes) {
  return mes === 1 ? { ano: ano - 1, mes: 12 } : { ano, mes: mes - 1 };
}
function formatarYYYYMM(ano, mes) { return `${ano}-${String(mes).padStart(2, "0")}`; }
function formatarData(ano, mes, dia) { return `${ano}-${String(mes).padStart(2, "0")}-${String(dia).padStart(2, "0")}`; }
function addMeses(ano, mes, delta) {
  const total = ano * 12 + (mes - 1) + delta;
  return { ano: Math.floor(total / 12), mes: (total % 12) + 1 };
}
// new Date(ano, mes, 0) usa mes como índice do MÊS SEGUINTE (Date é 0-indexed) —
// dia 0 desse mês seguinte é o último dia do mês humano "mes".
function ultimoDiaDoMes(ano, mes) { return new Date(ano, mes, 0).getDate(); }
function formatarDataBR(ano, mes, dia) { return `${String(dia).padStart(2, "0")}/${String(mes).padStart(2, "0")}/${ano}`; }
function dataBRparaISO(dataBR) {
  if (!dataBR) return null;
  const [dia, mes, ano] = String(dataBR).split("/");
  return dia && mes && ano ? `${ano}-${mes}-${dia}` : null;
}

// --- intercompany Rampa↔TF ---
// Rampa vende pra TF abaixo do custo; em contrapartida a TF paga algumas
// despesas da Rampa (e, mais raro, o inverso também acontece). Decisão do
// Rafael (2026-11-21): separar esses lançamentos numa coluna própria no DRE
// das duas empresas, sem mudar o total que já existia (total = operacional +
// intercompany — ver montarDRE).
//   - Receita/CMV da Rampa: automático — toda nota de venda pro cliente TF
//     (cadastro na Tiny da Rampa: "TF COMERCIO E SERVICOS LTDA", id 893415936,
//     CNPJ 51.251.441/0001-05) marca intercompany=true sozinho, todo sync.
//   - Despesas de QUALQUER empresa (titulo_tipo=pagar): nunca automático —
//     não tem padrão (nome de fornecedor varia) — só manual. Desde 2026-11-24
//     isso não é mais um boolean tudo-ou-nada em financeiro_mensal.intercompany
//     (esse campo, pra titulo_tipo=pagar, não é mais lido em lugar nenhum — só
//     continua valendo pro caso automático de receita/CMV acima): vive na
//     tabela financeiro_intercompany_alocacoes (ver "intercompany MANUAL
//     (despesas)", mais abaixo), que permite valor PARCIAL do título e deixa
//     escolher em qual categoria esse valor entra na outra empresa — e
//     injeta esse valor de fato no DRE da outra empresa (ver montarDRE).
//     Por isso o campo `intercompany` nunca entra no payload do lote nos
//     dois ramos de contas-pagar do sync: fica de fora do upsert, que
//     preserva o que já tiver no banco (ver "Bug de acumulação" — upsert com
//     merge-duplicates só sobrescreve coluna que estiver no payload) — hoje
//     isso só importa porque o campo nunca é tocado ali de propósito, não
//     porque algo ainda dependa do valor que ele guarda pra titulo_tipo=pagar.
const CNPJ_TF = "51251441000105";
function limparCnpj(v) { return String(v || "").replace(/\D/g, ""); }

// --- subsídio intercompany Rampa→TF, só no CMV Paralelo (pedido do Rafael, 2026-12-04) ---
// A Rampa vende pra TF por um preço de transferência de ~35% do custo real
// (decisão de negócio, não documentada em lugar nenhum da Tiny) — isso faz o
// "Compras" do CMV Paralelo da TF (que usa o valor REAL da OC/nota) ficar
// sempre subestimado nas compras cujo fornecedor é a Rampa, gerando uma
// divergência crônica e esperada contra o CMV real do DRE (que usa o custo
// cadastrado no produto, não o preço pago). Achado via SQL em
// olist_ordens_compra (empresa='tf', contato_nome ilike '%rampa%') — mesmo
// contato em todas as OCs testadas, então um ID fixo, igual CNPJ_TF acima
// (só que no sentido contrário: TF comprando da Rampa, não Rampa vendendo
// pra TF).
const CONTATO_ID_RAMPA_NA_TF = 893104135;
const FATOR_SUBSIDIO_INTERCOMPANY_TF = 1 / 0.35 - 1; // custo real ≈ valor pago / 0,35

// --- intercompany MANUAL (despesas) — redesenho 2026-11-24, decisão do Rafael ---
// O boolean `intercompany` em financeiro_mensal (acima) resolvia só o caso
// automático (receita/CMV da Rampa) e, pro caso manual, só permitia tudo ou
// nada (o título inteiro virava intercompany, sempre na mesma categoria).
// Rafael pediu algo mais rico: marcar só uma PARTE do valor como intercompany,
// escolher em qual categoria esse valor entra na OUTRA empresa, e ver esse
// valor aparecer de fato no DRE da outra empresa (não só desaparecer da
// origem).
// Redesenho 2026-11-24 (decisão do Rafael, depois de usar a v1 acima): o
// Operacional (coluna 1) sempre mostra o valor BRUTO lançado na empresa —
// nunca split —, e o Intercompany (coluna 2) passou a ser um ajuste com
// SINAL: negativo em quem pagou (dinheiro saindo), positivo em quem é de
// fato a despesa (dinheiro entrando). O Total (coluna 3 = col1+col2) é o
// "DRE real" por empresa — na origem ele CAI pelo valor alocado (antes
// ficava igual, só trocava de coluna); no destino, sobe pelo mesmo valor.
// Deliberadamente só pra despesa manual — a receita/CMV automático abaixo
// continua sem mudança (total intocado), Rafael ainda não decidiu se
// aplica esse mesmo modelo lá. Isso vive numa tabela própria (financeiro_intercompany_alocacoes,
// uma linha por título — titulo_tipo sempre 'pagar' na prática, é só despesa
// que não tem como detectar sozinho de qual empresa é de verdade) em vez do
// boolean, que ficou só pro caso automático (nunca usado pra pagar desde essa
// migração — ver CLAUDE.md "Intercompany Rampa↔TF").
function empresaContraria(empresa) { return empresa === "rampa" ? "tf" : "rampa"; }

async function buscarAlocacoesPorOrigem(empresa) {
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/financeiro_intercompany_alocacoes?empresa_origem=eq.${empresa}&select=*`, null, supaHeaders);
  const linhas = parseJSON(r.text);
  const mapa = {};
  (Array.isArray(linhas) ? linhas : []).forEach(a => { mapa[`${a.titulo_tipo}:${a.titulo_id}`] = a; });
  return mapa;
}

// Alocações que apontam PRA essa empresa (ela é a empresa_destino) — pra cada
// uma, confirma que o título original ainda cai no mês pedido (lendo o valor
// real dele em financeiro_mensal, do lado da empresa de origem) antes de
// devolver, e já traz descrição/histórico pra exibir. Um título cujo mês
// mudou (reprocessamento) ou que saiu do catálogo simplesmente não aparece
// mais — sem precisar apagar a alocação, ela some e volta sozinha se o título
// voltar a cair no mesmo mês de novo.
async function buscarAlocacoesParaDestino(empresa, ano, mes) {
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/financeiro_intercompany_alocacoes?empresa_destino=eq.${empresa}&select=*`, null, supaHeaders);
  const alocacoes = parseJSON(r.text);
  if (!Array.isArray(alocacoes) || !alocacoes.length) return [];
  const resultado = [];
  for (const a of alocacoes) {
    const r2 = await httpsRequest("GET", supaHost(),
      `/rest/v1/financeiro_mensal?empresa=eq.${a.empresa_origem}&titulo_tipo=eq.${a.titulo_tipo}&titulo_id=eq.${a.titulo_id}` +
      `&ano=eq.${ano}&mes=eq.${mes}&select=valor,descricao,historico`, null, supaHeaders);
    const linha = parseJSON(r2.text);
    const origemRow = Array.isArray(linha) ? linha[0] : null;
    if (!origemRow) continue;
    const valorTitulo = Number(origemRow.valor) || 0;
    const valor = Math.min(Number(a.valor_alocado) || 0, valorTitulo);
    if (valor <= 0) continue;
    resultado.push({ ...a, valor, valorTitulo, descricaoOrigem: origemRow.descricao, historicoOrigem: origemRow.historico });
  }
  return resultado;
}

// --- CMV (custo da mercadoria vendida): itens de nota de venda × custo do produto ---
// Ver CLAUDE.md "Módulo Financeiro (DRE)" — grupos 4.01/4.02 antes vinham de
// contas-pagar (pagamento de compra), o que o Rafael pediu pra tirar do DRE
// (2026-11-20): compra não é custo da venda. O cálculo certo é por nota
// emitida: quantidade vendida × custo do produto na Tiny. Só cobre 4.01
// (Estoques) por enquanto — 4.02 (Insumos de Serviços) continua manual.
//
// 4.01 (renomeado "Custo da Mercadoria Vendida (CMV)", 2026-11-27) tem 2
// subgrupos sintéticos (ver resolverLeaf): "Vendas" (nota de venda × custo,
// titulo_tipo='cmv') e "Devoluções" (nota de devolução de venda × custo,
// titulo_tipo='cmv_devolucao', valor NEGATIVO) — a soma dos dois é o CMV
// final. Pedido do Rafael: o conjunto de notas de venda/devolução do CMV tem
// que bater exatamente com o que já alimenta a receita — por isso a lista de
// notas vem de `relatorio_cache` (listarRelatorioCache, tipo='produto' e
// tipo='devolucao' — mesma fonte de sincronizarReceitaPorNotasFiscais), não
// mais de uma listagem própria contra a Olist. Antes (até 2026-11-27) a fila
// vinha de listarNotasFiscaisV2(tokenV2,"S",...), que trazia QUALQUER nota de
// saída no período — incluindo devolução de COMPRA (também tipoNota=S) como
// se fosse venda — e nunca incluía devolução de VENDA (tipoNota=E), que por
// isso nunca descontava o CMV (só a receita, via 1.01.04).
// Custo do produto: NUNCA busca na Olist aqui — vem de estoque_catalogo
// (coluna custo_atual, já capturada de graça pelo sync diário de Estoque, ver
// api/estoque-sync-diario.js) mais a tabela financeiro_custo_mensal, que
// congela o custo por produto/mês (2026-11-22, correção de bug real):
//   - mês atual (ainda aberto): usa sempre custo_atual (o mês ainda não tem
//     "custo final", é esperado seguir o que estiver na Tiny agora).
//   - mês anterior (ainda dentro da janela de 2 meses reprocessada): usa o
//     custo CONGELADO desse produto nesse mês/empresa, se já existir; se não
//     existir ainda (primeira vez que esse produto aparece no mês anterior),
//     congela agora com o custo_atual do momento e nunca mais toca nisso —
//     auto-recuperável contra cron perdido, sem depender de cair exatamente
//     no último dia do mês. Isso evita o bug original: mudar o custo de um
//     produto em novembro não pode retroagir e mudar o CMV de outubro, que já
//     foi fechado com o custo que era real em outubro.
//
// Produto sem custo cadastrado conta como custo 0 nesse item (em vez de
// travar o cálculo todo) — enquanto o cadastro de custos não estiver completo
// na Tiny, o CMV fica subestimado, não errado por estimativa.
const SITUACOES_INVALIDAS_NOTA_VENDA_V2 = ["1", "3", "5", "10"]; // Pendente, Cancelada, Rejeitada, Denegada
// Mesmos códigos de `_lib/relatorio-coleta.js` (duplicado aqui de propósito,
// mesmo padrão de pequena duplicação já existente entre api/*.js — ver
// CLAUDE.md). Nota "S" (saída) com uma dessas finalidades = devolução de
// COMPRA (mercadoria saindo de volta pro fornecedor); nota "E" (entrada) =
// devolução de VENDA (cliente devolvendo) — mesma lógica já usada no
// Relatório de Vendas, só que lá só a direção "E" importava.
const FINALIDADES_DEVOLUCAO = ["4", "7", "8"];
function ehErroSemResultadosV2(erro) {
  return String(erro?.erros?.[0]?.erro || "").toLowerCase().includes("não retornou");
}
async function listarNotasFiscaisV2(tokenV2, tipoNota, dataInicialBR, dataFinalBR) {
  const todas = [];
  let pagina = 1;
  while (true) {
    const body = new URLSearchParams({
      token: tokenV2, formato: "JSON", tipoNota,
      dataInicial: dataInicialBR, dataFinal: dataFinalBR, pagina: String(pagina),
    }).toString();
    const r = await httpsRequest("POST", "api.tiny.com.br", "/api2/notas.fiscais.pesquisa.php", body,
      { "Content-Type": "application/x-www-form-urlencoded" });
    const data = parseJSON(r.text);
    if (data.retorno?.status === "Erro") {
      if (ehErroSemResultadosV2(data.retorno)) break;
      throw new Error(data.retorno.erros?.[0]?.erro || "Erro ao pesquisar notas fiscais");
    }
    const lista = (data.retorno?.notas_fiscais || []).map(n => n.nota_fiscal).filter(Boolean);
    todas.push(...lista);
    if (lista.length < 100) break;
    pagina++;
    await sleep(PACE_MS);
  }
  return todas.filter(n => !SITUACOES_INVALIDAS_NOTA_VENDA_V2.includes(String(n.situacao)));
}
async function buscarDetalheNotaVendaV2(tokenV2, id) {
  const body = new URLSearchParams({ token: tokenV2, id: String(id), formato: "JSON" }).toString();
  const r = await httpsRequest("POST", "api.tiny.com.br", "/api2/nota.fiscal.obter.php", body,
    { "Content-Type": "application/x-www-form-urlencoded" });
  const data = parseJSON(r.text);
  if (data.retorno?.status === "Erro") {
    throw new Error(data.retorno.erros?.[0]?.erro || `erro ao obter nota ${id}`);
  }
  return data.retorno?.nota_fiscal || null;
}

// --- receita: data de emissão da NF (não da parcela) + exclusão de notas de
// "apoio em vendas" (ver CLAUDE.md "Receita classificada pela parcela..." e
// "Comissão de apoio em vendas...") ---

// Custo atual de cada produto do catálogo (coluna custo_atual, preenchida de
// graça pelo sync diário de Estoque — ver api/estoque-sync-diario.js) — uma
// leitura só no Supabase pra empresa inteira, nada de bater na Olist produto
// a produto aqui (era assim que o antigo buscarCustoProdutoV2 fazia).
async function lerCustoAtualCatalogo(empresa) {
  const mapa = new Map();
  const limit = 1000;
  let offset = 0;
  while (true) {
    const r = await httpsRequest("GET", supaHost(),
      `/rest/v1/estoque_catalogo?empresa=eq.${empresa}&select=produto_id,custo_atual&limit=${limit}&offset=${offset}`,
      null, supaHeaders);
    const linhas = parseJSON(r.text);
    if (!Array.isArray(linhas)) break;
    linhas.forEach(l => mapa.set(Number(l.produto_id), Number(l.custo_atual) || 0));
    if (linhas.length < limit) break;
    offset += limit;
  }
  return mapa;
}
// Custos já congelados do mês anterior (financeiro_custo_mensal) — só esse
// mês precisa, é o único que pode estar "fechando" nesta chamada.
async function lerCustoCongeladoMes(empresa, ano, mes) {
  const mapa = new Map();
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/financeiro_custo_mensal?empresa=eq.${empresa}&ano=eq.${ano}&mes=eq.${mes}&select=produto_id,custo`,
    null, supaHeaders);
  const linhas = parseJSON(r.text);
  if (Array.isArray(linhas)) linhas.forEach(l => mapa.set(Number(l.produto_id), Number(l.custo) || 0));
  return mapa;
}
// Grava os congelamentos novos descobertos nesta chamada. ignore-duplicates
// (nunca merge-duplicates): uma vez congelado um produto/mês, a linha é
// definitiva — se outra chamada (do mesmo dia ou de dias seguintes, enquanto
// esse mês ainda for "mês anterior") tentar congelar de novo, o insert é
// ignorado e o valor original permanece intocado.
async function salvarCongelamentos(novosCongelamentos) {
  if (!novosCongelamentos.size) return;
  const payload = JSON.stringify([...novosCongelamentos.values()]);
  await httpsRequest("POST", supaHost(), "/rest/v1/financeiro_custo_mensal?on_conflict=empresa,produto_id,ano,mes", payload,
    { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=ignore-duplicates,return=minimal" });
  novosCongelamentos.clear();
}
// Calcula o CMV de uma nota (soma quantidade × custo de cada item) e devolve
// também quantos itens ficaram sem custo cadastrado, só pra log/diagnóstico.
// `obterCusto(idProduto)` resolve o custo certo (atual ou congelado, ver
// comentário acima sobre congelamento) — nunca busca nada na Olist aqui.
async function calcularCmvNota(tokenV2, idNota, obterCusto) {
  const nota = await buscarDetalheNotaVendaV2(tokenV2, idNota);
  let valor = 0, semCusto = 0, totalItens = 0;
  for (const itWrap of (nota?.itens || [])) {
    const it = itWrap?.item;
    const idProduto = it?.id_produto;
    const quantidade = Number(it?.quantidade) || 0;
    if (!it) continue;
    totalItens++;
    if (!idProduto) { semCusto++; continue; }
    const custo = obterCusto(idProduto);
    if (!custo) { semCusto++; continue; }
    valor += quantidade * custo;
  }
  const intercompanyTF = limparCnpj(nota?.cliente?.cpf_cnpj) === CNPJ_TF;
  return { valor, semCusto, totalItens, intercompanyTF, clienteNome: nota?.cliente?.nome || null };
}

// --- status / checkpoint (mesmo padrão de estoque_sync_status) ---

// `chave` é opcional e serve só pro fechamento manual de um mês fora da janela
// normal (ver `mesFechamento` em executarSyncDiario) — isola o checkpoint
// desse processamento avulso do checkpoint do cron diário normal (que usa só
// `empresa`), senão os dois brigariam pela mesma linha em
// financeiro_sync_status. Quando ausente, `chave` é a própria `empresa`
// (comportamento de sempre, sem mudança pro cron).
async function lerStatusSync(empresa, chave) {
  chave = chave || empresa;
  const r = await httpsRequest("GET", supaHost(), `/rest/v1/financeiro_sync_status?empresa=eq.${chave}&select=*`, null, supaHeaders);
  return parseJSON(r.text)?.[0] || null;
}
async function criarStatusSync(empresa, chave) {
  chave = chave || empresa;
  const payload = JSON.stringify({ empresa: chave });
  await httpsRequest("POST", supaHost(), "/rest/v1/financeiro_sync_status?on_conflict=empresa", payload,
    { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=ignore-duplicates,return=minimal" });
}
async function salvarStatusSync(empresa, status, chave) {
  chave = chave || empresa;
  // `ultima_tentativa_em` é escrito só por marcarTentativaSync (timestamp
  // fresco a cada chamada, via PATCH parcial próprio) — nunca reenviar aqui
  // o valor que está no objeto `status` em memória, porque esse valor foi
  // lido no INÍCIO da execução (lerStatusSync), ANTES de marcarTentativaSync
  // rodar. Sem esse corte, qualquer checkpoint (ou esse save final) durante
  // uma execução que RETOMA um ciclo (não cria um novo) reenviava esse valor
  // velho e sobrescrevia o timestamp fresco de volta. Achado ao vivo,
  // 2026-11-26: isso congelava `ultima_tentativa_em` no instante do primeiro
  // "resume" de um ciclo pra sempre — o relógio de TRAVADO_APOS_MS passava a
  // contar a partir desse instante congelado, não da última atividade real,
  // fazendo qualquer ciclo que precisasse de mais de uma chamada (ex: TF,
  // ~1150 títulos) reiniciar do zero a cada ~36h sozinho, mesmo com o cron
  // rodando todo dia sem parar — descartando todo o progresso já feito.
  const { ultima_tentativa_em, ...resto } = status;
  const payload = JSON.stringify(resto);
  await httpsRequest("PATCH", supaHost(), `/rest/v1/financeiro_sync_status?empresa=eq.${chave}`, payload,
    { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "return=minimal" });
}
// Grava ANTES de qualquer trabalho arriscado (e de novo no catch fatal) —
// mesmo motivo do estoque: sem isso uma falha bem no início não deixa
// rastro nenhum depois que o log da Vercel expira (ver CLAUDE.md).
async function marcarTentativaSync(empresa, erro, chave) {
  chave = chave || empresa;
  await criarStatusSync(empresa, chave);
  const campos = { ultima_tentativa_em: new Date().toISOString() };
  if (erro) campos.ultimo_erro = erro;
  const payload = JSON.stringify(campos);
  await httpsRequest("PATCH", supaHost(), `/rest/v1/financeiro_sync_status?empresa=eq.${chave}`, payload,
    { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "return=minimal" });
}

// --- plano de contas / categorias (lidos uma vez por execução) ---

async function lerPlanoContasSync() {
  const r = await httpsRequest("GET", supaHost(), "/rest/v1/financeiro_plano_contas?select=codigo_grupo,regime,fonte_tiny", null, supaHeaders);
  const linhas = parseJSON(r.text);
  const mapa = {};
  (Array.isArray(linhas) ? linhas : []).forEach(l => { mapa[l.codigo_grupo] = l; });
  return mapa;
}

async function lerCategoriasMapeadas(empresa) {
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/financeiro_categorias?empresa=eq.${empresa}&select=categoria_id,codigo_grupo,codigo_leaf,forca_manual`, null, supaHeaders);
  const linhas = parseJSON(r.text);
  const mapa = {};
  (Array.isArray(linhas) ? linhas : []).forEach(l => { mapa[l.categoria_id] = l; });
  return mapa;
}

// --- categorias ---

async function syncCategorias(empresa, accessToken) {
  const limit = 100;
  let offset = 0;
  let total = 0;
  const linhas = [];
  while (true) {
    const r = await httpsRequest("GET", "api.tiny.com.br",
      `/public-api/v3/categorias-receita-despesa?limit=${limit}&offset=${offset}`,
      null, { Authorization: "Bearer " + accessToken });
    const data = parseJSON(r.text);
    const itens = data.itens || [];
    itens.forEach(it => {
      const grupoMatch = String(it.grupo || "").match(/^(\d+\.\d+)/);
      const leafMatch = String(it.descricao || "").match(/^(\d+\.\d+\.\d+)/);
      linhas.push({
        categoria_id: it.id,
        grupo_raw: it.grupo || null,
        descricao_raw: it.descricao || null,
        codigo_grupo: grupoMatch ? grupoMatch[1] : null,
        codigo_leaf: leafMatch ? leafMatch[1] : null,
        atualizado_em: new Date().toISOString(),
      });
    });
    total = data.paginacao?.total ?? itens.length;
    offset += limit;
    if (itens.length < limit || offset >= total) break;
    await sleep(PACE_MS);
  }
  if (linhas.length) {
    const payload = JSON.stringify(linhas.map(l => ({ ...l, empresa })));
    // forca_manual NÃO entra no payload — upsert não toca nela, preserva o
    // que foi marcado à mão.
    await httpsRequest("POST", supaHost(), "/rest/v1/financeiro_categorias?on_conflict=empresa,categoria_id", payload,
      { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
  }
  console.log(`[financeiro-sync:${empresa}] categorias: ${linhas.length} sincronizadas`);
  return linhas.length;
}

// --- upsert na agregação mensal ---

async function upsertMensal(empresa, linhas) {
  if (!linhas.length) return;
  const payload = JSON.stringify(linhas.map(l => ({ ...l, empresa, atualizado_em: new Date().toISOString() })));
  const r = await httpsRequest("POST", supaHost(), "/rest/v1/financeiro_mensal?on_conflict=empresa,titulo_tipo,titulo_id", payload,
    { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
  // Sem essa checagem, um lote inteiro podia falhar no Supabase (ex: erro
  // transitório, lote grande demais) sem nenhum log nem retentativa — o
  // checkpoint seguinte nunca salva `status.pendentes` reduzido (porque essa
  // função lança antes), então o item shiftado da fila é reprocessado na
  // próxima chamada em vez de ficar perdido pra sempre. Achado ao vivo
  // (2026-11-27): 10 notas de venda de outubro ficaram de fora do CMV novo
  // sem erro nenhum — mesmo padrão de "upsert nunca checava status HTTP" já
  // documentado várias vezes no projeto (ver CLAUDE.md), só que nesta função
  // específica nunca tinha sido corrigido.
  if (r.status >= 300) throw new Error(`upsertMensal: HTTP ${r.status} - ${r.text.slice(0, 300)}`);
}

// Remove um título que passou a ser excluído do DRE (ex: "apoio em vendas"
// classificado depois de já ter sido gravado por uma execução anterior, antes
// dessa exclusão existir) — upsert nunca apaga, só sobrescreve quem ele
// recebe, então sem isso um título excluído hoje continuava com a linha
// antiga parada em financeiro_mensal pra sempre.
async function excluirMensal(empresa, tituloTipo, tituloId) {
  await httpsRequest("DELETE", supaHost(),
    `/rest/v1/financeiro_mensal?empresa=eq.${empresa}&titulo_tipo=eq.${tituloTipo}&titulo_id=eq.${tituloId}`,
    null, { ...supaHeaders, Prefer: "return=minimal" });
}

// --- receita (contas-receber, por emissão = competência de uma venda) ---

// Busca uma página de listagem com retentativa — uma listagem grande (várias
// centenas de títulos, não só os que importam pro chamador) pagina várias
// vezes, e uma ÚNICA página batendo em bloqueio da Olist não pode derrubar a
// listagem inteira sem nenhuma tentativa de novo (achado ao vivo, 2026-11-26:
// a tela de Impostos quebrava com "HTTP 429" na 3ª página, mesmo sem nenhum
// outro sync rodando ao mesmo tempo — o limite é compartilhado com
// Mercos/Nuvemshop, ver "Integrações externas..." no CLAUDE.md, então mesmo
// uma listagem sozinha pode esbarrar nele). Mesmo padrão de retentativa já
// usado pra título individual (filaPagar/filaCmv), só que aqui por página.
async function buscarPaginaComRetentativa(url, accessToken, contexto) {
  for (let tentativa = 1; ; tentativa++) {
    const r = await httpsRequest("GET", "api.tiny.com.br", url, null, { Authorization: "Bearer " + accessToken });
    const data = parseJSON(r.text);
    const itens = Array.isArray(data) ? data : data.itens;
    if (r.status === 200 && Array.isArray(itens)) return { data, itens };
    const erro = new Error(`${contexto}: HTTP ${r.status} - ${r.text.slice(0, 200)}`);
    if (tentativa > MAX_TENTATIVAS_POR_TITULO) throw erro;
    console.error(`[financeiro-sync] erro na ${contexto} (tentativa ${tentativa}/${MAX_TENTATIVAS_POR_TITULO}): ${erro.message}`);
    await pausaSeBloqueio(erro, contexto);
    await sleep(PACE_MS);
  }
}

async function listarIdsContasReceber(accessToken, dataIni, dataFim) {
  const ids = [];
  const limit = 100;
  let offset = 0;
  while (true) {
    // Mesmo bug já visto em api/estoque.js ("página perdida por rate-limit virava
    // lista vazia, tratada como fim da paginação") — aqui fazia o título simplesmente
    // nunca entrar na fila (nem processado, nem "não classificado"), sem erro nenhum.
    const { data, itens } = await buscarPaginaComRetentativa(
      `/public-api/v3/contas-receber?dataInicialEmissao=${dataIni}&dataFinalEmissao=${dataFim}&limit=${limit}&offset=${offset}`,
      accessToken, `contas-receber (listagem offset=${offset})`);
    itens.forEach(it => ids.push(it.id));
    const total = data.paginacao?.total ?? itens.length;
    offset += limit;
    if (itens.length < limit || offset >= total) break;
    await sleep(PACE_MS);
  }
  return ids;
}

// --- contas a pagar (imposto sobre venda por competência + despesas por caixa, numa janela larga por vencimento) ---

async function listarIdsContasPagar(accessToken, dataIni, dataFim) {
  const ids = [];
  const limit = 100;
  let offset = 0;
  while (true) {
    // Mesmo bug de "página perdida por rate-limit virava lista vazia" de
    // listarIdsContasReceber acima — ver comentário lá.
    const { data, itens } = await buscarPaginaComRetentativa(
      `/public-api/v3/contas-pagar?dataInicialVencimento=${dataIni}&dataFinalVencimento=${dataFim}&limit=${limit}&offset=${offset}`,
      accessToken, `contas-pagar (listagem offset=${offset})`);
    itens.forEach(it => ids.push(it.id));
    const total = data.paginacao?.total ?? itens.length;
    offset += limit;
    if (itens.length < limit || offset >= total) break;
    await sleep(PACE_MS);
  }
  return ids;
}

// --- espelho local de contas a pagar/receber (Fase 2 do plano de otimização)
//
// Hoje EXISTEM DUAS rotinas independentes buscando o detalhe do MESMO título
// de contas a pagar (`GET /contas-pagar/{id}`), sem nenhuma saber da outra: o
// loop principal deste sync (abaixo) e `sincronizarImpostosTitulos` — rodam
// em crons separados no mesmo dia (vercel.json: 40min de diferença pra
// Rampa) e cada um relê o título do zero. Este cache resolve isso: a
// primeira chamada a buscar um título (de qualquer uma das duas rotinas)
// grava a resposta crua em `olist_contas_pagar`/`olist_contas_receber`; a
// segunda, se vier dentro de FRESCOR_MIRROR_CONTAS_MS, usa o espelho em vez
// de bater na Olist de novo. `raw` guarda a resposta inteira sem
// reinterpretar nada — por isso nenhuma lógica de classificação (regime
// caixa/competência, 5.01/5.02, Impostos) precisa mudar: ela recebe o mesmo
// formato de objeto, venha ele do cache ou da Olist ao vivo.
//
// Isso NÃO elimina chamada nenhuma à Olist pra sempre — um espelho nunca
// atualizado ficaria incorreto (categoria/situação mudam na Tiny). O ganho
// real é não bater duas vezes no mesmo título dentro de uma janela curta.
const FRESCOR_MIRROR_CONTAS_MS = 12 * 60 * 60 * 1000; // 12h — cobre a folga entre
// os dois crons do mesmo dia (sync-diario/impostos-sync) e qualquer
// reexecução manual, sem deixar uma reclassificação ficar velha por muito
// tempo quando o título volta a ser reexaminado (5 dias/3 dias, já existente
// nos respectivos mecanismos de catch-up/frescor de cada rotina).

async function buscarEspelhoConta(tabela, empresa, id) {
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/${tabela}?empresa=eq.${empresa}&id=eq.${id}&select=raw,atualizado_em`,
    null, supaHeaders);
  const linhas = parseJSON(r.text);
  return Array.isArray(linhas) ? linhas[0] || null : null;
}

async function upsertEspelhoConta(tabela, empresa, id, d, colunasExtra) {
  const payload = JSON.stringify([{
    empresa, id, raw: d, atualizado_em: new Date().toISOString(), ...colunasExtra,
  }]);
  await httpsRequest("POST", supaHost(), `/rest/v1/${tabela}?on_conflict=empresa,id`, payload,
    { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
}

async function obterDetalheContaPagar(empresa, id, accessToken) {
  const existente = await buscarEspelhoConta("olist_contas_pagar", empresa, id);
  if (existente && (Date.now() - new Date(existente.atualizado_em).getTime()) < FRESCOR_MIRROR_CONTAS_MS) {
    return existente.raw; // objeto idêntico ao que a Olist devolveria
  }
  const rd = await httpsRequest("GET", "api.tiny.com.br", `/public-api/v3/contas-pagar/${id}`, null, { Authorization: "Bearer " + accessToken });
  if (rd.status !== 200) throw new Error(`contas-pagar/${id}: HTTP ${rd.status} - ${rd.text.slice(0, 200)}`);
  const d = parseJSON(rd.text);
  await upsertEspelhoConta("olist_contas_pagar", empresa, id, d, {
    categoria_id: d.categoria?.id ?? null, contato_id: d.contato?.id ?? null, contato_nome: d.contato?.nome || null,
    historico: d.historico || null, numero_documento: d.numeroDocumento || null,
    data: d.data || null, data_vencimento: d.dataVencimento || null,
    data_competencia: d.dataCompetencia || null, data_liquidacao: d.dataLiquidacao || null,
    valor: d.valor ?? null, valor_pago: d.valorPago ?? null, situacao: d.situacao || null,
  });
  return d;
}

async function obterDetalheContaReceber(empresa, id, accessToken) {
  const existente = await buscarEspelhoConta("olist_contas_receber", empresa, id);
  if (existente && (Date.now() - new Date(existente.atualizado_em).getTime()) < FRESCOR_MIRROR_CONTAS_MS) {
    return existente.raw;
  }
  const rd = await httpsRequest("GET", "api.tiny.com.br", `/public-api/v3/contas-receber/${id}`, null, { Authorization: "Bearer " + accessToken });
  if (rd.status !== 200) throw new Error(`contas-receber/${id}: HTTP ${rd.status} - ${rd.text.slice(0, 200)}`);
  const d = parseJSON(rd.text);
  // Payload de contas-receber confirmado ao vivo em 2026-12-01 (nunca tinha
  // sido chamado neste projeto até então): `cliente` no lugar de `contato`
  // (que é o nome usado em contas-pagar), mais um campo `saldo` que pagar
  // não tem. Nunca assumir shape sem testar — mesma lição do dia (webhook de
  // estoque, formato documentado ≠ formato real).
  await upsertEspelhoConta("olist_contas_receber", empresa, id, d, {
    categoria_id: d.categoria?.id ?? null, cliente_id: d.cliente?.id ?? null, cliente_nome: d.cliente?.nome || null,
    historico: d.historico || null, numero_documento: d.numeroDocumento || null,
    data: d.data || null, data_vencimento: d.dataVencimento || null,
    data_competencia: d.dataCompetencia || null, data_liquidacao: d.dataLiquidacao || null,
    valor: d.valor ?? null, valor_pago: d.valorPago ?? null, saldo: d.saldo ?? null, situacao: d.situacao || null,
  });
  return d;
}

// --- receita de Venda Interna (grupo 1.01) direto da nota fiscal, não do
// título de contas a receber (decisão do Rafael, 2026-11-23; generalizada
// pras duas empresas em 2026-11-24 — "qualquer ajuste que tenhamos feito na
// Rampa, vale pra TF também. a lógica é igual") ---
// Caçar título a título os casos que apareciam como "sumidos" (Kalil, Dario
// Neves, Germano Petersen, Castanhel — ver CLAUDE.md "Totais Rampa não
// bateram...") nunca ia ter 100% de confiabilidade, e um ajuste de
// conciliação que só fechava a diferença em dinheiro (tentado antes disso)
// escondia casos novos atrás de um número só. Nenhum desses casos era
// problema na NF — só no título (fora da janela de busca, devolução
// integral sem título correspondente, nota marcada "futura" mas que já é
// entrega de verdade). Decisão do Rafael: nesse primeiro momento o DRE olha
// só nota/faturamento, nunca título — título fica pra quando entrarmos em
// auditoria/balanço. Fonte: relatorio_cache (Relatório de Vendas), já
// multi-empresa (coluna empresa — ver migration de 2026-11-24) e já
// auditado/corrigido (cancelamento, revalidação, buracos de coleta) — não
// refaz nenhuma consulta na Olist aqui.
//   - tipo='produto'   -> leaf 1.01.01 Produtos vendidos (Danfe)
//   - tipo='servico'   -> leaf 1.01.03 Serviços prestados (relatorio_cache já
//     filtra "apoio em vendas" na própria coleta — ver DESCRICOES_SERVICO_EXCLUIDAS
//     em relatorio-coleta.js — então tudo que chega aqui é serviço de verdade,
//     inclusive a nota de R$2.200 que o Rafael confirmou ser 1.01.03)
//   - tipo='devolucao' -> leaf 1.01.04 (-) Devoluções e estornos, negativo —
//     entra como linha própria por NF, nunca abatendo a venda original
//     (decisão do Rafael: "tem que constar 2x, venda e estorno" — ex: Kalil
//     NF 013421 +1620,05 e devolução NF 013429 -1620,05, as duas visíveis)
// titulo_id = id_olist da própria nota (estável e único por tipo — checado
// ao vivo em 2026-11-23: produto/serviço/devolução de outubro, 0 nulos, sem
// duplicata), então o upsert é idempotente por NF, nunca por mês agregado.
// categoria_id de cada leaf é diferente por empresa na Tiny (confirmado ao
// vivo, 2026-11-24: Danfe Rampa=361455283/TF=358506367, Serviços
// Rampa=361455286/TF=358506432, Devoluções Rampa=361455287/TF=360821669) —
// por isso nunca usar um id fixo, sempre resolver pelo codigo_leaf (mesmo
// texto nas duas empresas) contra o `categorias` da empresa em questão.
const CODIGO_GRUPO_VENDA_INTERNA = "1.01";

function categoriaIdPorLeaf(categorias, leaf) {
  for (const [id, info] of Object.entries(categorias)) {
    if (info.codigo_leaf === leaf) return Number(id);
  }
  return null;
}

async function listarRelatorioCache(empresa, tipo, dataIniIso, dataFimIso) {
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/relatorio_cache?tipo=eq.${tipo}&empresa=eq.${empresa}&data=gte.${dataIniIso}&data=lte.${dataFimIso}&select=id_olist,valor,cliente_razao_social,cliente_cnpj,data`,
    null, supaHeaders);
  const linhas = parseJSON(r.text);
  return Array.isArray(linhas) ? linhas : [];
}

async function sincronizarReceitaPorNotasFiscais(empresa, periodos, categorias) {
  const categoriaProduto = categoriaIdPorLeaf(categorias, "1.01.01");
  const categoriaServico = categoriaIdPorLeaf(categorias, "1.01.03");
  const categoriaDevolucao = categoriaIdPorLeaf(categorias, "1.01.04");
  for (const p of periodos) {
    // Limpa título de contas a receber que já tenha sido classificado em 1.01
    // numa execução anterior e cujo ID não voltou a aparecer na janela de
    // listarIdsContasReceber desta vez (ex: parcela cuja própria data cai fora
    // da janela mesmo com a NF referenciada dentro do mês — mesmo padrão de
    // borda do caso Germano Petersen, só que aqui sobra em vez de faltar).
    // A exclusão no loop de contas a receber só acontece pra título
    // efetivamente revisitado; sem isso, um título assim duplica a receita
    // pra sempre (título antigo + NF nova) — achado ao vivo em 2026-11-23: 7
    // títulos de outubro (D1 Litoral, Bordini Green, Kalil OC 1852, Termofrax
    // — R$20.911,34) continuaram em "receber" depois do primeiro sync com NF.
    await httpsRequest("DELETE", supaHost(),
      `/rest/v1/financeiro_mensal?empresa=eq.${empresa}&codigo_grupo=eq.${CODIGO_GRUPO_VENDA_INTERNA}` +
      `&titulo_tipo=eq.receber&ano=eq.${p.ano}&mes=eq.${p.mes}`,
      null, { ...supaHeaders, Prefer: "return=minimal" });

    // Limpa as próprias linhas nf_produto/nf_servico/devolucao de uma execução
    // ANTERIOR antes de regravar a partir do relatorio_cache atual — sem isso,
    // uma NF que foi removida do cache depois (cancelada na Olist, ou excluída
    // por uma regra nova, ex: natureza "remessa em garantia") fica órfã pra
    // sempre em financeiro_mensal (mesmo "upsert nunca apaga" de sempre — só o
    // bloco de CMV, mais abaixo, já fazia esse DELETE; este nunca fazia).
    // Achado ao vivo, 2026-12-02: 3 notas de setembro (013282 cancelada, mais
    // uma antiga, e a nova exclusão por natureza de garantia) continuaram
    // contando R$8.120,12 a mais na receita mesmo depois de removidas do
    // relatorio_cache.
    await httpsRequest("DELETE", supaHost(),
      `/rest/v1/financeiro_mensal?empresa=eq.${empresa}&codigo_grupo=eq.${CODIGO_GRUPO_VENDA_INTERNA}` +
      `&titulo_tipo=in.(nf_produto,nf_servico,devolucao)&ano=eq.${p.ano}&mes=eq.${p.mes}`,
      null, { ...supaHeaders, Prefer: "return=minimal" });

    const dataIni = formatarData(p.ano, p.mes, 1);
    const dataFim = formatarData(p.ano, p.mes, ultimoDiaDoMes(p.ano, p.mes));
    const [produtos, servicos, devolucoes] = await Promise.all([
      listarRelatorioCache(empresa, "produto", dataIni, dataFim),
      listarRelatorioCache(empresa, "servico", dataIni, dataFim),
      listarRelatorioCache(empresa, "devolucao", dataIni, dataFim),
    ]);
    // Venda da Rampa pro cliente TF (mesmo CNPJ_TF usado no CMV — ver CLAUDE.md
    // "Intercompany Rampa↔TF") marca intercompany sozinha, igual já fazia o
    // caminho por título — sem isso a receita por NF perderia esse apontamento
    // automático (ex: NF 013495, R$0,50, cliente "TF Comercio e Serviços").
    const linhas = [
      ...produtos.map(l => ({
        ano: p.ano, mes: p.mes, codigo_grupo: CODIGO_GRUPO_VENDA_INTERNA, categoria_id: categoriaProduto,
        origem: "relatorio_cache", regime: "competencia", titulo_tipo: "nf_produto", titulo_id: Number(l.id_olist),
        valor: Number(l.valor) || 0, descricao: l.cliente_razao_social || null, data_emissao: l.data || null,
        intercompany: limparCnpj(l.cliente_cnpj) === CNPJ_TF,
      })),
      ...servicos.map(l => ({
        ano: p.ano, mes: p.mes, codigo_grupo: CODIGO_GRUPO_VENDA_INTERNA, categoria_id: categoriaServico,
        origem: "relatorio_cache", regime: "competencia", titulo_tipo: "nf_servico", titulo_id: Number(l.id_olist),
        valor: Number(l.valor) || 0, descricao: l.cliente_razao_social || null, data_emissao: l.data || null,
        intercompany: limparCnpj(l.cliente_cnpj) === CNPJ_TF,
      })),
      ...devolucoes.map(l => ({
        ano: p.ano, mes: p.mes, codigo_grupo: CODIGO_GRUPO_VENDA_INTERNA, categoria_id: categoriaDevolucao,
        origem: "relatorio_cache", regime: "competencia", titulo_tipo: "devolucao", titulo_id: Number(l.id_olist),
        valor: -(Number(l.valor) || 0), descricao: l.cliente_razao_social || null, data_emissao: l.data || null,
        intercompany: limparCnpj(l.cliente_cnpj) === CNPJ_TF,
      })),
    ];
    if (linhas.length) await upsertMensal(empresa, linhas);
    console.log(`[financeiro-sync:${empresa}] receita por NF ${p.ano}-${p.mes}: ${produtos.length} produto + ${servicos.length} serviço + ${devolucoes.length} devolução`);
  }
}

async function executarSyncDiario(req, res) {
  const empresa = String(req.query.empresa || "rampa").toLowerCase();

  // Fechamento manual de um mês específico, fora da janela normal de 2 meses
  // (mês atual + anterior) — pedido do Rafael, 2026-11-28: fechar o DRE de um
  // mês que já saiu da janela antes de ela existir de verdade (ex: setembro,
  // só "mês anterior" enquanto outubro era "mês atual", ou seja, bem antes de
  // todas as correções de novembro — receita por NF, CMV com devolução,
  // intercompany por categoria de nível 3, etc.). `mesFechamento=YYYY-MM` na
  // query substitui inteiramente mesAtual/mesAnterior por esse único mês, e
  // usa uma chave de checkpoint própria (`chaveStatus`) em
  // financeiro_sync_status — nunca a mesma linha do cron diário normal,
  // senão os dois brigariam pelo mesmo checkpoint. Nunca chamado pelo
  // frontend nem por cron — só manual, uma vez, quando precisar reabrir um
  // mês congelado.
  const mesFechamentoParam = req.query.mesFechamento || null;
  const chaveStatus = mesFechamentoParam ? `${empresa}_fechamento_${mesFechamentoParam}` : undefined;

  // A Vercel SEMPRE dispara o cron via GET (confirmado na documentação
  // oficial), marcando a chamada com o header `x-vercel-cron-schedule` (não
  // `x-vercel-cron`, que não existe e nunca bateu aqui). Por isso essa
  // checagem tem que vir ANTES da leitura de status abaixo — caso contrário
  // TODO disparo do cron caía no "só lê status" e nunca processava nada
  // (achado em produção, 2026-11-20 — ver CLAUDE.md "Vercel serverless —
  // limitações", mesmo bug do estoque-sync-diario.js).
  const vercelCron = req.headers["x-vercel-cron-schedule"];

  // GET só lê o status (usado por um eventual botão "sincronizar agora" no
  // frontend, igual ao de Estoque) — não dispara processamento. Só entra
  // aqui quando NÃO é o cron de verdade.
  if (!vercelCron && req.method === "GET") {
    try {
      const status = await lerStatusSync(empresa, chaveStatus);
      return res.status(200).json({ ok: true, status });
    } catch (e) {
      return res.status(500).json({ erro: e.message });
    }
  }

  if (CRON_SECRET && req.headers.authorization !== `Bearer ${CRON_SECRET}` && !vercelCron) {
    return res.status(401).json({ erro: "não autorizado" });
  }

  const inicioExecucao = Date.now();

  try {
    let status = await lerStatusSync(empresa, chaveStatus);
    const ultimaAtividade = status?.ultima_tentativa_em || status?.iniciado_em;
    const iniciadoHaMuito = status?.em_andamento && ultimaAtividade
      && (Date.now() - new Date(ultimaAtividade).getTime() > TRAVADO_APOS_MS);
    await marcarTentativaSync(empresa, null, chaveStatus);

    const accessToken = await getAccessToken(empresa);
    const tokenV2 = getConfigEmpresa(empresa).tokenV2;
    const planoContas = await lerPlanoContasSync();
    const grupoCmv = Object.values(planoContas).find(l => l.fonte_tiny === "notas_fiscais_itens")?.codigo_grupo || null;

    // Categorias são rápidas (uma lista paginada só) — sempre atualiza antes
    // de montar a fila, pra qualquer categoria nova já entrar classificada.
    await syncCategorias(empresa, accessToken);
    const categorias = await lerCategoriasMapeadas(empresa);

    let mesAtual, mesAnterior, periodos;
    if (mesFechamentoParam) {
      // Fechamento manual de um mês só — tratado como "mesAnterior" pra todo
      // efeito de congelamento de custo (ver obterCustoProduto): mês fora da
      // janela normal é sempre considerado fechado, nunca "aberto" como o mês
      // corrente.
      const [anoFech, mesFech] = mesFechamentoParam.split("-").map(Number);
      mesAtual = { ano: anoFech, mes: mesFech };
      mesAnterior = mesAtual;
      periodos = [mesAtual];
    } else {
      const hoje = new Date();
      mesAtual = { ano: hoje.getFullYear(), mes: hoje.getMonth() + 1 };
      mesAnterior = mesAlvoAnterior(mesAtual.ano, mesAtual.mes);
      periodos = [mesAtual, mesAnterior]; // reprocessa os 2 últimos meses, não assume mês fechado como imutável
    }

    // Custo pro CMV: nunca busca na Olist aqui (ver comentário em cima de
    // calcularCmvNota) — lê o custo atual de todo o catálogo de uma vez e o
    // que já estiver congelado do mês anterior, de uma vez cada.
    const custoAtualPorProduto = grupoCmv ? await lerCustoAtualCatalogo(empresa) : new Map();
    const custoCongeladoMesAnterior = grupoCmv ? await lerCustoCongeladoMes(empresa, mesAnterior.ano, mesAnterior.mes) : new Map();
    const novosCongelamentos = new Map(); // chave produtoId -> linha pra inserir em financeiro_custo_mensal
    function obterCustoProduto(idProduto, ano, mes) {
      const custoAtual = custoAtualPorProduto.get(Number(idProduto)) || 0;
      if (ano !== mesAnterior.ano || mes !== mesAnterior.mes) return custoAtual; // mês atual (aberto): sempre o custo de agora
      if (custoCongeladoMesAnterior.has(Number(idProduto))) return custoCongeladoMesAnterior.get(Number(idProduto));
      // primeira vez que esse produto aparece no mês anterior: congela agora
      // com o custo atual e nunca mais muda (ver salvarCongelamentos).
      custoCongeladoMesAnterior.set(Number(idProduto), custoAtual);
      novosCongelamentos.set(Number(idProduto), { empresa, produto_id: idProduto, ano, mes, custo: custoAtual });
      return custoAtual;
    }

    if (!status || !status.em_andamento || iniciadoHaMuito) {
      const filaReceita = [];
      const filaPagar = [];
      const filaCmv = [];
      // Ids de nota (venda+devolução) válidos por período, só pra limpeza de
      // órfão NO FIM do ciclo (ver bloco "concluído" abaixo) — nunca mais um
      // DELETE eager aqui. Achado ao vivo, 2026-12-03: o DELETE antigo rodava
      // na hora de montar a fila (1ª chamada do ciclo), mas o reprocessamento
      // de verdade (filaCmv) só roda depois que `pagar` esvazia — com o
      // volume normal de títulos a pagar (centenas), isso significa o CMV do
      // DRE ficar zerado por horas (até dias, se o ciclo precisar de várias
      // chamadas) toda vez que um ciclo novo começa — e como um ciclo
      // concluído sempre dispara outro novo na chamada seguinte (reprocessa
      // sempre os 2 últimos meses, de propósito), isso não é um incidente
      // pontual de virada de mês: acontece de novo cada vez que um ciclo
      // termina. Mesma categoria de bug já documentada várias vezes no
      // CLAUDE.md ("upsert nunca apaga" / nunca deletar antes do fetch ter
      // sucesso) — aqui invertido: nunca deletar ANTES de ter o substituto
      // pronto. O upsert por `titulo_id` já corrige cada nota no lugar; só o
      // órfão (nota cancelada/excluída que não está mais na lista fresca)
      // precisa de um DELETE, e esse só é seguro depois que a lista fresca
      // inteira já foi gravada.
      const idsCmvValidosPorPeriodo = {};
      for (const p of periodos) {
        const iniEmissao = formatarData(p.ano, p.mes, 1);
        const fimEmissao = formatarData(p.ano, p.mes, ultimoDiaDoMes(p.ano, p.mes));
        const idsReceber = await listarIdsContasReceber(accessToken, iniEmissao, fimEmissao);
        idsReceber.forEach(id => filaReceita.push({ id, ano: p.ano, mes: p.mes }));
        await sleep(PACE_MS);

        // Janela larga por vencimento (mês alvo ±1) pra pegar título cuja
        // competência/liquidação real cai no mês alvo mesmo com vencimento
        // num mês vizinho.
        const jIni = addMeses(p.ano, p.mes, -1);
        const jFim = addMeses(p.ano, p.mes, 1);
        const idsPagar = await listarIdsContasPagar(accessToken, formatarData(jIni.ano, jIni.mes, 1), formatarData(jFim.ano, jFim.mes, ultimoDiaDoMes(jFim.ano, jFim.mes)));
        idsPagar.forEach(id => filaPagar.push({ id, ano: p.ano, mes: p.mes }));
        await sleep(PACE_MS);

        if (grupoCmv) {
          // CMV agora nasce das MESMAS notas que já alimentam a receita (ver
          // sincronizarReceitaPorNotasFiscais) — relatorio_cache, não mais uma
          // listagem própria contra a Olist (que trazia qualquer tipoNota=S,
          // inclusive devolução de COMPRA por engano, e nunca olhava devolução
          // de VENDA, que é tipoNota=E). Pedido do Rafael, 2026-11-27: "as
          // vendas/devoluções/produtos que constam no CMV deve bater com o que
          // consta nas receitas". `tipo='produto'` = mesma fonte de 1.01.01;
          // `tipo='devolucao'` = mesma fonte de 1.01.04 (negativo lá e aqui).
          // Leitura no Supabase, não na Olist — sem PACE_MS aqui.
          const dataIniCmv = formatarData(p.ano, p.mes, 1);
          const dataFimCmv = formatarData(p.ano, p.mes, ultimoDiaDoMes(p.ano, p.mes));
          const [vendasCmv, devolucoesCmv] = await Promise.all([
            listarRelatorioCache(empresa, "produto", dataIniCmv, dataFimCmv),
            listarRelatorioCache(empresa, "devolucao", dataIniCmv, dataFimCmv),
          ]);
          idsCmvValidosPorPeriodo[`${p.ano}-${p.mes}`] =
            [...vendasCmv.map(l => Number(l.id_olist)), ...devolucoesCmv.map(l => Number(l.id_olist))];
          vendasCmv.forEach(l => filaCmv.push({ id: Number(l.id_olist), ano: p.ano, mes: p.mes, dataEmissaoIso: l.data, tipoCmv: "venda" }));
          devolucoesCmv.forEach(l => filaCmv.push({ id: Number(l.id_olist), ano: p.ano, mes: p.mes, dataEmissaoIso: l.data, tipoCmv: "devolucao" }));
        }
      }
      // Dedup simples por id+ano+mes (a janela de meses vizinhos pode repetir título em dois períodos-alvo)
      const vistoPagar = new Set();
      const filaPagarUnica = filaPagar.filter(it => {
        const chave = `${it.id}:${it.ano}:${it.mes}`;
        if (vistoPagar.has(chave)) return false;
        vistoPagar.add(chave); return true;
      });

      status = {
        em_andamento: true,
        pendentes: {
          receita: filaReceita, pagar: filaPagarUnica, cmv: filaCmv,
          // Persistidos (dentro de `pendentes`, que já é jsonb — evita
          // migration) pro catch-up de pagar (abaixo) poder reconsultar
          // exatamente a mesma janela mais tarde, mesmo num call que resume
          // dias depois (recalcular "hoje" bateria num mês diferente se o
          // ciclo atravessar virada de mês) — ver "Catch-up de contas a
          // pagar num ciclo longo" no CLAUDE.md, 2026-11-26.
          periodosPagar: periodos,
          idsVistosPagar: filaPagarUnica.map(it => `${it.id}:${it.ano}:${it.mes}`),
          idsCmvValidosPorPeriodo,
        },
        total: filaReceita.length + filaPagarUnica.length + filaCmv.length,
        processados: 0,
        iniciado_em: new Date().toISOString(),
        concluido_em: null,
        ultimo_erro: null,
      };
      await salvarStatusSync(empresa, status, chaveStatus);
      console.log(`[financeiro-sync:${empresa}] execução nova: ${filaReceita.length} contas a receber + ${filaPagarUnica.length} contas a pagar + ${filaCmv.length} notas de venda (cmv) a classificar`);
    } else {
      console.log(`[financeiro-sync:${empresa}] retomando: ${status.pendentes.receita.length} receber + ${status.pendentes.pagar.length} pagar + ${(status.pendentes.cmv || []).length} cmv pendentes`);
    }

    // Catch-up: (1) título de contas a pagar lançado na Tiny DEPOIS da foto
    // inicial deste ciclo, e (2) título já processado nesse ciclo cuja
    // categoria foi trocada na Tiny DEPOIS de ter sido processado — nos dois
    // casos, um ciclo grande (ex: TF, ~1150 títulos) pode levar vários dias
    // só pra terminar o CMV, e a fila de pagar fica travada na lista/
    // classificação que existia no momento em que cada título foi
    // processado, sem nunca ser revisitada até o ciclo inteiro terminar e um
    // novo começar do zero. Achados ao vivo, 2026-11-26: 3 títulos da TF
    // (OLIST - CONTA DIGITAL, STONE PAGAMENTOS x2, vencimento 31/10)
    // ausentes de financeiro_mensal (caso 1); e um título da Rampa
    // (HENRIQUE DE OLIVEIRA MEDINA, R$846) preso na categoria antiga
    // "2.05.02 Limpeza e conservação" depois do Rafael reclassificar pra
    // "2.05.03 Manutenção predial" direto na Tiny (caso 2) — confirmado ao
    // vivo comparando o `categoria.id` atual da Tiny com o que estava
    // gravado em financeiro_mensal.
    // Reconsulta só a LISTAGEM (barata, paginada, sem detalhe por título) —
    // sempre que a fila de pagar já estiver vazia (fase terminada ou nunca
    // mais tocada) — e usa `idsVistosPagar` (mapa chave -> quando foi
    // enfileirado pela última vez, não mais um Set) pra decidir: nunca visto
    // → entra (caso 1); visto há mais de FRESCOR_PAGAR_MS → entra de novo,
    // pra repegar qualquer reclassificação feita na Tiny nesse meio-tempo
    // (caso 2); visto há pouco tempo → pula. `periodosPagar`/`idsVistosPagar`
    // ausentes (ciclo em_andamento que já estava rodando ANTES desse fix
    // existir) cai no fallback: usa os `periodos` recalculados agora (seguro
    // — só muda se o ciclo atravessar virada de mês) e trata todo mundo como
    // "nunca visto" — reprocessa a fila de pagar inteira uma vez (upsert
    // idempotente, só custa chamadas extra à Tiny), e a partir daí passa a
    // usar o checkpoint normalmente. Formato antigo de `idsVistosPagar`
    // (array simples, do primeiro deploy deste catch-up) também cai nesse
    // mesmo fallback — trata tudo como "nunca visto" uma vez, pra migrar sem
    // precisar de um passo separado.
    const FRESCOR_PAGAR_MS = 5 * 24 * 60 * 60 * 1000; // 5 dias
    if (status.pendentes.pagar.length === 0) {
      const periodosPagar = status.pendentes.periodosPagar || periodos;
      const vistosBrutos = status.pendentes.idsVistosPagar;
      const vistos = (vistosBrutos && !Array.isArray(vistosBrutos)) ? { ...vistosBrutos } : {};
      const agora = Date.now();
      const novosPagar = [];
      for (const p of periodosPagar) {
        const jIni = addMeses(p.ano, p.mes, -1);
        const jFim = addMeses(p.ano, p.mes, 1);
        const idsPagar = await listarIdsContasPagar(accessToken, formatarData(jIni.ano, jIni.mes, 1), formatarData(jFim.ano, jFim.mes, ultimoDiaDoMes(jFim.ano, jFim.mes)));
        await sleep(PACE_MS);
        for (const id of idsPagar) {
          const chave = `${id}:${p.ano}:${p.mes}`;
          const ultimoVisto = vistos[chave];
          if (ultimoVisto && (agora - new Date(ultimoVisto).getTime()) < FRESCOR_PAGAR_MS) continue;
          vistos[chave] = new Date(agora).toISOString();
          novosPagar.push({ id, ano: p.ano, mes: p.mes });
        }
      }
      if (novosPagar.length) {
        console.log(`[financeiro-sync:${empresa}] catch-up: ${novosPagar.length} título(s) de contas a pagar novo(s) ou pra revisitar (categoria pode ter mudado na Tiny)`);
        status.pendentes.pagar = novosPagar;
        status.total += novosPagar.length;
      }
      status.pendentes.periodosPagar = periodosPagar;
      status.pendentes.idsVistosPagar = vistos;
      await salvarStatusSync(empresa, status, chaveStatus);
    }

    const filaReceita = [...status.pendentes.receita];
    const filaPagar = [...status.pendentes.pagar];
    const filaCmv = [...(status.pendentes.cmv || [])]; // (|| []) cobre execução que ficou em_andamento de antes desse campo existir
    // Granularidade por título (não por categoria somada): cada upsert é
    // idempotente, então um checkpoint no meio do caminho nunca sobrescreve
    // parte do total já gravado por um checkpoint anterior — a soma por
    // categoria/mês é feita por quem lê (acao=dre), nunca aqui.
    let lote = [];
    let processadosDesdeCheckpoint = 0;

    async function salvarLote() {
      if (lote.length) await upsertMensal(empresa, lote);
      lote = [];
    }

    // Receita nunca mais é classificada por título de contas a receber —
    // decisão do Rafael (2026-11-24): "contas a receber... não devem estar
    // aí... combinamos que apenas contas a pagar estarão nesse primeiro
    // momento, pois receitas virão das notas". Cobre não só o grupo 1.01
    // (que já tinha saído daqui em 2026-11-23, só pra Rampa) como QUALQUER
    // classificação de receber por categoria, nas duas empresas — inclusive
    // a "Olist Conta Digital" (transferência bancária importada automática,
    // nunca uma venda) que aparecia como "não classificado" na TF. Por isso
    // nenhuma chamada à Tiny é feita aqui: só limpa qualquer linha que uma
    // execução anterior (antes dessa mudança, ou do fix de 2026-11-23 pro
    // grupo 1.01) tenha gravado em financeiro_mensal pelo caminho
    // título-based — upsert não apaga sozinho, então sem isso o título
    // ficaria preso lá pra sempre.
    while (filaReceita.length > 0 && (Date.now() - inicioExecucao) < ORCAMENTO_TOTAL_MS) {
      const item = filaReceita.shift();
      // Popula o espelho `olist_contas_receber` (Fase 2 do plano de
      // otimização) — sem consumidor no DRE ainda (receita vem das notas
      // fiscais, não daqui), só a base pra um relatório futuro, mesmo
      // espírito de `olist_vendedores` na Fase 1. Nunca deve impedir a
      // limpeza abaixo (que já é garantida hoje) de rodar — por isso num
      // try/catch próprio, só logando. `sleep(PACE_MS)` é novo aqui: antes
      // este loop nunca batia na Olist (só `excluirMensal`, direto no
      // Supabase), agora bate uma vez por título.
      try {
        await obterDetalheContaReceber(empresa, item.id, accessToken);
        await sleep(PACE_MS);
      } catch (erroEspelho) {
        console.error(`[financeiro-sync] erro ao espelhar contas-receber ${item.id}: ${erroEspelho.message}`);
      }
      try {
        await excluirMensal(empresa, "receber", item.id);
      } catch (erroRede) {
        console.error(`[financeiro-sync] erro ao excluir título contas-receber ${item.id}: ${erroRede.message}`);
        item.tentativas = (item.tentativas || 0) + 1;
        if (item.tentativas <= MAX_TENTATIVAS_POR_TITULO) filaReceita.push(item);
      }
      processadosDesdeCheckpoint++;
      if (processadosDesdeCheckpoint >= SALVAR_PROGRESSO_A_CADA) {
        status.pendentes.receita = filaReceita;
        status.processados = status.total - filaReceita.length - filaPagar.length;
        await salvarStatusSync(empresa, status, chaveStatus);
        console.log(`[financeiro-sync:${empresa}] checkpoint (receita): ${status.processados}/${status.total}`);
        processadosDesdeCheckpoint = 0;
      }
    }

    while (filaPagar.length > 0 && (Date.now() - inicioExecucao) < ORCAMENTO_TOTAL_MS) {
      const item = filaPagar.shift();
      await sleep(PACE_MS);
      try {
        const d = await obterDetalheContaPagar(empresa, item.id, accessToken);
        const catId = d.categoria?.id;
        const cat = catId != null ? categorias[catId] : null;
        if (cat && cat.forca_manual) {
          // Categoria só por lançamento manual — se o título tinha sido gravado
          // antes com outra categoria, tira (upsert nunca apaga).
          await excluirMensal(empresa, "pagar", item.id);
        } else {
          // Categoria=null (ex: categoria criada na Tiny depois do título já
          // ter sido lançado) fica como "não classificado" — decisão do
          // Rafael, 2026-11-26: removida a classificação por texto do
          // histórico que existia aqui (cobria só o grupo 5.01, e casava
          // falso-positivo com parcelamento de dívida — ver CLAUDE.md
          // "Impostos"). Título sem categoria real nunca mais vira 5.01 por
          // conta própria.
          const codigoGrupo = cat?.codigo_grupo || null;
          const linha = codigoGrupo ? planoContas[codigoGrupo] : null;

          // descricao é só informativo (pra tela de apontamento manual — ver
          // acao=titulos) — sempre recalculado no sync, nunca preservado como o
          // intercompany, que fica de fora do payload nos dois ramos abaixo.
          const descricao = d.contato?.nome || d.historico || null;
          if (codigoGrupo === "5.01" || codigoGrupo === "5.02") {
            // Impostos (5.01/5.02) saíram do caminho automático — agora vêm só
            // da catalogação manual (financeiro_impostos_titulos, ver seção
            // "Impostos" abaixo). Nunca escrever aqui, senão duplica no DRE:
            // uma vez como titulo_tipo=pagar (este caminho) e outra como
            // titulo_tipo=imposto (catálogo, quando confirmado). Se o título
            // já tinha sido gravado por uma execução anterior ao catálogo
            // existir, limpa (mesmo cuidado de sempre: upsert nunca apaga).
            await excluirMensal(empresa, "pagar", item.id);
          } else if (linha && linha.regime === "competencia" && linha.fonte_tiny === "contas_pagar") {
            // Despesa por competência (grupos fora de imposto, ex: nenhum hoje
            // além de 5.01/5.02, mas o desenho fica genérico pro plano de
            // contas). Conta no mês da dataCompetencia real, não do
            // vencimento usado pra listar.
            const competenciaReal = d.dataCompetencia || String(d.dataVencimento || "").slice(0, 7);
            if (competenciaReal === formatarYYYYMM(item.ano, item.mes)) {
              lote.push({
                ano: item.ano, mes: item.mes, codigo_grupo: codigoGrupo, categoria_id: catId,
                origem: "tiny_competencia", regime: "competencia",
                titulo_tipo: "pagar", titulo_id: item.id, valor: Number(d.valor) || 0,
                data_emissao: d.data || null, data_pagamento: d.dataLiquidacao || null,
                descricao, historico: d.historico || null,
              });
            }
          } else if ((!linha || linha.regime === "caixa") && (d.situacao === "pago" || d.situacao === "parcial")) {
            // Despesa/CMV por caixa: conta no mês em que foi de fato liquidado.
            // Categoria não mapeada (linha=null) também cai aqui, como "não
            // classificado" (codigo_grupo=null), em vez de ser descartada.
            const dataLiq = String(d.dataLiquidacao || "").slice(0, 7); // "YYYY-MM"
            if (dataLiq === formatarYYYYMM(item.ano, item.mes)) {
              const valor = Number(d.valorPago) || Number(d.valor) || 0;
              lote.push({
                ano: item.ano, mes: item.mes, codigo_grupo: codigoGrupo, categoria_id: catId ?? null,
                origem: "tiny_caixa", regime: "caixa",
                titulo_tipo: "pagar", titulo_id: item.id, valor,
                data_emissao: d.data || null, data_pagamento: d.dataLiquidacao || null,
                descricao, historico: d.historico || null,
              });
            }
          } else if (linha && !(linha.regime === "caixa" || (linha.regime === "competencia" && linha.fonte_tiny === "contas_pagar"))) {
            // Categoria de um grupo que não vem de contas a pagar (ex: 4.01, que
            // vem de nota×custo, ou grupo só manual). Achado ao vivo (2026-12-17):
            // títulos da TF recategorizados na Olist de 2.05.09 pra 4.01.01
            // ficavam presos na categoria antiga no DRE, porque nenhum ramo
            // acima gravava nem apagava nada. Tira a linha antiga.
            await excluirMensal(empresa, "pagar", item.id);
          }
        }
      } catch (erroRede) {
        console.error(`[financeiro-sync] erro no título contas-pagar ${item.id}: ${erroRede.message}`);
        item.tentativas = (item.tentativas || 0) + 1;
        if (item.tentativas <= MAX_TENTATIVAS_POR_TITULO) filaPagar.push(item);
        await pausaSeBloqueio(erroRede, `contas-pagar ${item.id}`);
      }
      processadosDesdeCheckpoint++;
      if (processadosDesdeCheckpoint >= SALVAR_PROGRESSO_A_CADA) {
        await salvarLote();
        status.pendentes.pagar = filaPagar;
        status.processados = status.total - filaReceita.length - filaPagar.length - filaCmv.length;
        await salvarStatusSync(empresa, status, chaveStatus);
        console.log(`[financeiro-sync:${empresa}] checkpoint (pagar): ${status.processados}/${status.total}`);
        processadosDesdeCheckpoint = 0;
      }
    }

    // `lote`/`processadosDesdeCheckpoint` são compartilhados entre as 3 fases
    // (receita não usa `lote`, pagar e cmv usam) — sem este flush, se a fila
    // de pagar esvaziar exatamente no meio de um checkpoint (restam < 20
    // itens desde o último `salvarLote()`), esses itens ficam presos em
    // `lote` até a fase de CMV começar a empilhar objetos com um formato
    // DIFERENTE (cmv tem `intercompany`, não tem `data_pagamento`/
    // `historico`; pagar é o oposto) — o primeiro `salvarLote()` da fase de
    // CMV then tenta gravar um lote com chaves inconsistentes entre os itens,
    // e o PostgREST rejeita o UPSERT inteiro com `PGRST102 All object keys
    // must match`, numa retentativa infinita (achado ao vivo fechando
    // setembro/2026 da Rampa, 2026-11-28 — a fila de pagar, menor que a do
    // cron normal de 2 meses, chegou a esvaziar sozinha dentro do mesmo
    // orçamento de tempo, expondo esse bug latente que o cron normal nunca
    // tinha disparado). Flush explícito aqui garante que `lote` sempre
    // começa vazio pra fase de CMV, não importa como a fase de pagar terminou.
    await salvarLote();
    let semCustoNoLote = 0, itensNoLote = 0;
    while (grupoCmv && filaCmv.length > 0 && (Date.now() - inicioExecucao) < ORCAMENTO_TOTAL_MS) {
      const item = filaCmv.shift();
      await sleep(PACE_MS);
      try {
        const obterCusto = (idProduto) => obterCustoProduto(idProduto, item.ano, item.mes);
        const { valor, semCusto, totalItens, intercompanyTF, clienteNome } = await calcularCmvNota(tokenV2, item.id, obterCusto);
        semCustoNoLote += semCusto;
        itensNoLote += totalItens;
        // Devolução de venda entra NEGATIVA, mesmo padrão da receita (1.01.04)
        // — "Vendas" e "Devoluções" somadas dão o CMV final (ver resolverLeaf).
        const ehDevolucao = item.tipoCmv === "devolucao";
        lote.push({
          ano: item.ano, mes: item.mes, codigo_grupo: grupoCmv, categoria_id: null,
          origem: "tiny_notas_itens", regime: "competencia",
          titulo_tipo: ehDevolucao ? "cmv_devolucao" : "cmv",
          titulo_id: item.id, valor: ehDevolucao ? -valor : valor,
          data_emissao: item.dataEmissaoIso || null,
          intercompany: empresa === "rampa" && intercompanyTF, descricao: clienteNome,
        });
      } catch (erroRede) {
        console.error(`[financeiro-sync] erro na nota de venda (cmv) ${item.id}: ${erroRede.message}`);
        item.tentativas = (item.tentativas || 0) + 1;
        if (item.tentativas <= MAX_TENTATIVAS_POR_TITULO) filaCmv.push(item);
        await pausaSeBloqueio(erroRede, `cmv nota ${item.id}`);
      }
      processadosDesdeCheckpoint++;
      if (processadosDesdeCheckpoint >= SALVAR_PROGRESSO_A_CADA) {
        await salvarLote();
        await salvarCongelamentos(novosCongelamentos);
        status.pendentes.cmv = filaCmv;
        status.processados = status.total - filaReceita.length - filaPagar.length - filaCmv.length;
        await salvarStatusSync(empresa, status, chaveStatus);
        console.log(`[financeiro-sync:${empresa}] checkpoint (cmv): ${status.processados}/${status.total}` +
          (itensNoLote ? ` — ${semCustoNoLote}/${itensNoLote} itens sem custo cadastrado neste lote` : ""));
        processadosDesdeCheckpoint = 0;
        semCustoNoLote = 0; itensNoLote = 0;
      }
    }

    await salvarLote();
    await salvarCongelamentos(novosCongelamentos);
    // Atualiza só as 3 filas, nunca substitui `pendentes` inteiro — ele também
    // guarda `periodosPagar`/`idsVistosPagar` (escritos pelo catch-up acima),
    // e um `status.pendentes = {...}` aqui apagava os dois a cada checkpoint
    // que não terminasse na mesma chamada. Com isso perdido, a PRÓXIMA chamada
    // sempre via `idsVistosPagar` como vazio e o catch-up tratava TODO título
    // de contas a pagar como "nunca visto" de novo — reenfileirando a janela
    // inteira toda vez que a fila de pagar esvaziava, nunca convergindo (achado
    // ao vivo, 2026-12-02, rodando um `mesFechamento` que ficava crescendo em
    // vez de terminar). Corrigido: atualiza só as chaves das 3 filas.
    status.pendentes.receita = filaReceita;
    status.pendentes.pagar = filaPagar;
    status.pendentes.cmv = filaCmv;
    status.processados = status.total - filaReceita.length - filaPagar.length - filaCmv.length;

    if (filaReceita.length === 0 && filaPagar.length === 0 && filaCmv.length === 0) {
      // Roda depois que a fila de contas a receber terminou de verdade —
      // é nesse mesmo passo que títulos de grupo 1.01 (Venda Interna) da
      // Rampa são excluídos (ver loop acima), então só faz sentido gravar a
      // receita por NF depois que essa exclusão já rodou pra todos. Cobre os
      // dois períodos (mês atual + anterior): diferente do antigo ajuste de
      // conciliação (que comparava contra um total e podia ficar negativo se
      // o cache do mês corrente estivesse incompleto), aqui cada linha é só
      // "o que o Relatório de Vendas já sabe pra essa NF" — nunca fica errado,
      // só fica incompleto até o sync de Relatórios (relatorio_cache) trazer
      // os dias que faltam do mês em andamento.
      await sincronizarReceitaPorNotasFiscais(empresa, periodos, categorias);
      // Limpeza de órfão do CMV (nota cancelada/excluída que não está mais na
      // lista fresca) — só AGORA, com a fila de cmv já 100% reprocessada e
      // regravada por upsert (nunca antes, ver comentário acima de onde
      // `idsCmvValidosPorPeriodo` é montado). Sem isso o CMV antigo (pré-
      // reprocessamento) ficava zerado por horas a cada ciclo novo; com isso,
      // a única mudança visível durante o ciclo é nota-a-nota sendo
      // corrigida no lugar (upsert por titulo_id), nunca um apagão total.
      if (grupoCmv && status.pendentes.idsCmvValidosPorPeriodo) {
        for (const [chave, idsValidos] of Object.entries(status.pendentes.idsCmvValidosPorPeriodo)) {
          const [anoP, mesP] = chave.split("-").map(Number);
          const filtroIds = idsValidos.length ? `&titulo_id=not.in.(${idsValidos.join(",")})` : "";
          await httpsRequest("DELETE", supaHost(),
            `/rest/v1/financeiro_mensal?empresa=eq.${empresa}&codigo_grupo=eq.${grupoCmv}` +
            `&titulo_tipo=in.(cmv,cmv_devolucao)&ano=eq.${anoP}&mes=eq.${mesP}${filtroIds}`,
            null, { ...supaHeaders, Prefer: "return=minimal" });
        }
      }
      status.em_andamento = false;
      status.concluido_em = new Date().toISOString();
      await salvarStatusSync(empresa, status, chaveStatus);
      console.log(`[financeiro-sync:${empresa}] concluído: ${status.total} títulos classificados em ${Math.round((Date.now() - inicioExecucao) / 1000)}s`);
      return res.status(200).json({ ok: true, concluido: true, total: status.total });
    }

    await salvarStatusSync(empresa, status, chaveStatus);
    console.error(`[financeiro-sync:${empresa}] orçamento de tempo esgotado: ${status.processados}/${status.total} — precisa de outra chamada pra terminar`);
    return res.status(200).json({ ok: true, concluido: false, processados: status.processados, restante: filaReceita.length + filaPagar.length + filaCmv.length });

  } catch (e) {
    console.error(`[financeiro-sync:${empresa}] erro fatal:`, e.message);
    try { await marcarTentativaSync(empresa, e.message, chaveStatus); } catch (_) { /* best-effort */ }
    return res.status(500).json({ erro: e.message, stack: e.stack });
  }
}

// ============================================================================
// CMV paralelo (Estoque Inicial + Compras − Estoque Final) — em desenho desde
// 2026-11-25, ver CLAUDE.md. Controle INDEPENDENTE do CMV do DRE acima (nota ×
// custo do produto) — serve pra comparar os dois e investigar divergência,
// nunca substitui nem altera o CMV que já entra no DRE.
//
// v1, escopo deliberadamente contido:
//   - Estoque inicial/final: a Olist não tem endpoint de saldo histórico (o
//     endpoint de log de movimentação devolve 403 — provável permissão de
//     app, mesmo padrão do /caixa, só o Rafael resolve isso no painel da
//     Tiny). Em vez disso, o saldo de fechamento de cada mês é IMPORTADO do
//     relatório "Saldos em Estoque" que o Rafael exporta direto da tela da
//     Tiny (ela reconstrói esse histórico internamente, só não expõe via
//     API) — ver acao=estoque-saldo-importar.
//   - Compras do mês: ordens de compra com situacao=Atendido cuja `data` cai
//     no mês (decisão do Rafael, 2026-11-25) — custo rateia o FRETE da
//     própria OC + o frete de qualquer CTe vinculada a ela (ver abaixo) e o
//     DESCONTO da OC (confirmado ao vivo, 2026-11-26: é sempre valor fixo em
//     R$, nunca percentual — bate exatamente com `totalPedidoCompra` em
//     várias OCs reais) entre os itens, proporcional ao valor de cada um.
//     Devoluções de compra/venda (ver buscarVendasDoMes) já entram no cálculo
//     de quantidade desde a v1.
//   - Frete de CTe separada (quando a transportadora emite nota própria, fora
//     da OC): a CTe entra na Tiny como nota de entrada (tipo E) só de
//     serviço (item único, sem produto) — o número do pedido costuma vir no
//     campo `obs` ("ref ped 1080"), extraído por regex e resolvido contra
//     `GET /ordem-compra?numero=`. Quando não acha (ou o texto não bate com
//     nenhuma OC), fica pendente de vínculo manual na tela — ver
//     `estoque_fretes_ctes`/sincronizarCtesDoMes. Como a CTe pode chegar bem
//     depois da OC ter sido atendida (mês diferente), vincular uma CTe só
//     entra no custo da OC na PRÓXIMA vez que o mês da OC for sincronizado.
//   - Vendas do mês: mesma fonte de nota V2 que o CMV do DRE já usa (mas é um
//     passe PRÓPRIO, independente do sync-diario acima — não reaproveita nem
//     altera nada da fila de CMV, pra não arriscar o sync que já está em
//     produção) — soma quantidade por produto a partir dos itens de cada nota.
//   - Sem cron: tudo acionado manualmente (botão na tela), nos moldes do
//     "Atualizar Catálogo Agora" da aba Estoque. Dá pra automatizar depois se
//     fizer sentido.
// ============================================================================

const ORCAMENTO_MOVIMENTOS_MS = 280000;

async function buscarSkuParaProdutoId(empresa) {
  const mapa = new Map();
  const limit = 1000;
  let offset = 0;
  while (true) {
    const r = await httpsRequest("GET", supaHost(),
      `/rest/v1/estoque_catalogo?empresa=eq.${empresa}&select=produto_id,sku&limit=${limit}&offset=${offset}`,
      null, supaHeaders);
    const linhas = parseJSON(r.text);
    if (!Array.isArray(linhas)) break;
    linhas.forEach(l => { if (l.sku) mapa.set(String(l.sku).trim().toUpperCase(), Number(l.produto_id)); });
    if (linhas.length < limit) break;
    offset += limit;
  }
  return mapa;
}

// Importa o snapshot de saldo de fechamento de um mês (linhas vindas do
// relatório "Saldos em Estoque" exportado da Tiny, já parseado no navegador —
// mesmo padrão de upload client-side que a aba Importar já usa pra planilha
// de clientes). SKU que não bate com nenhum produto do catálogo (produto
// descontinuado há muito tempo, ou erro de digitação na planilha) entra na
// lista de "não encontrados" devolvida pro usuário, em vez de travar o resto.
async function importarSaldoMensal(empresa, ano, mes, linhas) {
  const skuParaProdutoId = await buscarSkuParaProdutoId(empresa);
  const naoEncontrados = [];
  const payload = [];
  for (const l of linhas) {
    const sku = String(l.sku || "").trim().toUpperCase();
    const produtoId = skuParaProdutoId.get(sku);
    if (!produtoId) { naoEncontrados.push(l.sku); continue; }
    payload.push({
      empresa, ano, mes, produto_id: produtoId, sku: l.sku,
      quantidade: Number(l.quantidade) || 0, importado_em: new Date().toISOString(),
    });
  }
  if (payload.length) {
    const body = JSON.stringify(payload);
    const r = await httpsRequest("POST", supaHost(), "/rest/v1/estoque_saldo_mensal?on_conflict=empresa,ano,mes,produto_id", body,
      { ...supaHeaders, "Content-Length": Buffer.byteLength(body), Prefer: "resolution=merge-duplicates,return=minimal" });
    if (r.status >= 300) {
      throw new Error(`upsert estoque_saldo_mensal: HTTP ${r.status} - ${r.text.slice(0, 500)}`);
    }
  }
  return { importados: payload.length, naoEncontrados };
}

async function upsertMovimentos(empresa, linhas) {
  if (!linhas.length) return;
  const payload = JSON.stringify(linhas.map(l => ({ ...l, empresa, atualizado_em: new Date().toISOString() })));
  const r = await httpsRequest("POST", supaHost(), "/rest/v1/estoque_movimentos_mensal?on_conflict=empresa,tipo,origem_id,produto_id", payload,
    { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
  if (r.status >= 300) {
    throw new Error(`upsert estoque_movimentos_mensal: HTTP ${r.status} - ${r.text.slice(0, 500)}`);
  }
}

// Soma, por ordem de compra, o frete de toda CTe já vinculada a ela (ver
// sincronizarCtesDoMes) — independente do mês em que a CTe foi emitida, já
// que ela costuma chegar depois da OC ter sido atendida.
async function buscarFretesCtesPorOrdens(empresa, ordemIds) {
  if (!ordemIds.length) return new Map();
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/estoque_fretes_ctes?empresa=eq.${empresa}&ordem_id=in.(${ordemIds.join(",")})&select=ordem_id,valor_frete`,
    null, supaHeaders);
  const linhas = parseJSON(r.text) || [];
  const mapa = new Map();
  for (const l of linhas) {
    const id = Number(l.ordem_id);
    mapa.set(id, (mapa.get(id) || 0) + (Number(l.valor_frete) || 0));
  }
  return mapa;
}

// Ajuste manual de data (OC ou CTe) — ferramenta pedida pelo Rafael
// (2026-12-03): quando a emissão e a previsão de uma OC divergem (ou a data
// de uma CTe está errada), corrige direto no app em vez de precisar editar a
// Tiny. `origem_id` é o `id` da OC (olist_ordens_compra) ou o `nota_id` da
// CTe (estoque_fretes_ctes) — nunca o `numero`, que pode repetir entre
// empresas/tipos diferentes.
async function buscarDatasAjustadas(empresa, tipo) {
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/estoque_datas_ajustadas?empresa=eq.${empresa}&tipo=eq.${tipo}&select=origem_id,data_ajustada`,
    null, supaHeaders);
  if (r.status >= 300) throw new Error(`estoque_datas_ajustadas (tipo=${tipo}): HTTP ${r.status} - ${r.text.slice(0, 200)}`);
  const linhas = parseJSON(r.text) || [];
  const mapa = new Map();
  for (const l of linhas) mapa.set(Number(l.origem_id), l.data_ajustada);
  return mapa;
}

async function upsertDataAjustada(empresa, tipo, origemId, numero, dataAjustada, nota) {
  const payload = JSON.stringify([{
    empresa, tipo, origem_id: origemId, numero: numero || null,
    data_ajustada: dataAjustada, nota: nota || null, atualizado_em: new Date().toISOString(),
  }]);
  const r = await httpsRequest("POST", supaHost(), "/rest/v1/estoque_datas_ajustadas?on_conflict=empresa,tipo,origem_id", payload,
    { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
  if (r.status >= 300) throw new Error(`upsert estoque_datas_ajustadas: HTTP ${r.status} - ${r.text.slice(0, 500)}`);
}

async function removerDataAjustada(empresa, tipo, origemId) {
  const r = await httpsRequest("DELETE", supaHost(),
    `/rest/v1/estoque_datas_ajustadas?empresa=eq.${empresa}&tipo=eq.${tipo}&origem_id=eq.${origemId}`,
    null, supaHeaders);
  if (r.status >= 300) throw new Error(`delete estoque_datas_ajustadas: HTTP ${r.status} - ${r.text.slice(0, 500)}`);
}

// Ordens de compra Atendido (situacao=1) classificadas no mês pedido pela
// `data_prevista` (não mais pela `data`/emissão) — decisão do Rafael
// (2026-12-03): quando as duas divergem, a previsão costuma ser a correta
// (ex: OC emitida no fim de um mês com entrega prevista — e de fato recebida
// — só no mês seguinte). Um ajuste manual (`estoque_datas_ajustadas`, ver
// acima) tem prioridade sobre as duas, pra cobrir o caso em que o Rafael sabe
// que nem a previsão está certa (ex: a emissão é que reflete a data real de
// entrada, caso OC 52/NAV251610, 2026-12-03). Fallback pra `data` quando a OC
// não tem `data_prevista` preenchida. Lê do espelho local
// `olist_ordens_compra` (api/estoque.js, Fase 1 de
// docs/plano-otimizacao-arquitetura.md) em vez de paginar a Olist ao vivo a
// cada sync do financeiro — o espelho já cobre o histórico inteiro (menos de
// 100 ordens por empresa, medido 2026-11-27). Custo de cada item = preço do
// item + rateio de (FRETE da própria OC + frete de CTe vinculada − DESCONTO
// da OC), proporcional ao valor do item — ver comentário no topo desta seção.
async function buscarOrdensCompraAtendidasDoMes(empresa, accessToken, ano, mes) {
  const alvo = formatarYYYYMM(ano, mes);
  const [r, ajustesMap] = await Promise.all([
    httpsRequest("GET", supaHost(),
      `/rest/v1/olist_ordens_compra?empresa=eq.${empresa}&situacao=eq.1&select=id,data,data_prevista,desconto,frete,total_produtos,itens`,
      null, supaHeaders),
    buscarDatasAjustadas(empresa, "ordem_compra"),
  ]);
  if (r.status >= 300) throw new Error(`olist_ordens_compra (atendidas): HTTP ${r.status} - ${r.text.slice(0, 300)}`);
  const todasAtendidas = parseJSON(r.text) || [];
  const comDataEfetiva = todasAtendidas.map(o => {
    const ajuste = ajustesMap.get(Number(o.id));
    return { ...o, dataEfetiva: ajuste || o.data_prevista || o.data, ajustada: !!ajuste };
  });
  const ordensDoMes = comDataEfetiva.filter(o => String(o.dataEfetiva || "").slice(0, 7) === alvo);

  const fretesCteMap = await buscarFretesCtesPorOrdens(empresa, ordensDoMes.map(o => o.id));
  const linhas = [];
  for (const ordem of ordensDoMes) {
    const itensOrdem = ordem.itens || [];
    const totalProdutos = Number(ordem.total_produtos) || itensOrdem.reduce((s, it) => s + (Number(it.preco) || 0) * (Number(it.quantidade) || 0), 0);
    const frete = (Number(ordem.frete) || 0) + (fretesCteMap.get(ordem.id) || 0);
    // `desconto` já vem como numero puro (parseado na sincronização do espelho,
    // ver sincronizarOrdensCompra em api/estoque.js) — na Olist em si é texto em
    // formato BR ("16,7"), sempre valor fixo em R$, nunca percentual.
    const desconto = Number(ordem.desconto) || 0;
    // Sinaliza quando a emissão (`data`) diverge do mês em que a OC de fato
    // foi classificada (`dataEfetiva` — previsão ou ajuste manual, ver acima)
    // — antes comparava só `data_prevista` contra o alvo; agora que a
    // classificação já usa `data_prevista`/ajuste, o sinal útil é "a emissão
    // discorda de onde a OC caiu".
    const divergenteData = String(ordem.data || "").slice(0, 7) !== alvo;
    // Uma mesma OC pode listar o mesmo produto em mais de uma linha (lotes/preços
    // diferentes) — agrega por produto ANTES de empilhar em `linhas`, porque o
    // upsert é por (empresa,tipo,origem_id,produto_id) e duas linhas com a mesma
    // chave no mesmo lote fazem o Postgres rejeitar o upsert inteiro (erro 21000,
    // "ON CONFLICT DO UPDATE command cannot affect row a second time")
    const porProduto = new Map();
    for (const item of itensOrdem) {
      const produtoId = item.produto?.id;
      const quantidade = Number(item.quantidade) || 0;
      if (!produtoId || !quantidade) continue;
      const valorItem = (Number(item.preco) || 0) * quantidade;
      // IPI (achado ao vivo, 2026-12-03, Rampa/setembro: Rafael comparou contra o
      // total de OCs + CTe do próprio Tiny e sobrava ~R$20 mil) — `totalPedidoCompra`
      // da própria OC já inclui o IPI de cada item (confirmado ao vivo:
      // totalPedidoCompra = totalProdutos − desconto + frete + Σ IPI), mas até aqui
      // nunca entrava no custo rateado por produto, só preço × quantidade. Rateio de
      // frete/desconto continua proporcional a `totalProdutos` (sem IPI) — a mesma
      // base que a própria Tiny usa.
      const ipiItem = valorItem * (Number(item.ipi) || 0) / 100;
      const proporcao = totalProdutos > 0 ? valorItem / totalProdutos : 0;
      const custoTotalItem = valorItem + ipiItem + frete * proporcao - desconto * proporcao;
      const acc = porProduto.get(produtoId) || { quantidade: 0, custoTotal: 0 };
      acc.quantidade += quantidade;
      acc.custoTotal += custoTotalItem;
      porProduto.set(produtoId, acc);
    }
    for (const [produtoId, acc] of porProduto) {
      linhas.push({
        ano, mes, produto_id: produtoId, tipo: "compra", origem_id: ordem.id,
        quantidade: acc.quantidade, custo_unitario: acc.custoTotal / acc.quantidade, custo_total: acc.custoTotal,
        data: ordem.data || null, data_prevista: ordem.data_prevista || null, divergente_data: divergenteData,
      });
    }
  }
  return linhas;
}

// ----------------------------------------------------------------------------
// Vínculo CTe (nota de frete separada) ↔ ordem de compra
//
// A CTe entra na Tiny como nota de entrada (tipo E) só de serviço — item
// único, sem produto (valor_produtos=0, id_produto="0"), e não é devolução.
// O número do pedido costuma vir no campo `obs` ("ref ped 1080" — confirmado
// ao vivo em notas reais da Rampa, 2026-11-26); quando não acha ou o número
// não bate com nenhuma OC, fica pendente de vínculo manual na tela (ver
// endpoints estoque-ctes/estoque-cte-vincular/estoque-cte-desvincular).
// ----------------------------------------------------------------------------
const PADRAO_REF_PEDIDO_CTE = /ref\.?\s*ped\.?\s*(\d+)/i;

function ehCandidataCte(nf) {
  if (FINALIDADES_DEVOLUCAO.includes(String(nf?.finalidade))) return false;
  return Number(nf?.valor_produtos) === 0 && Number(nf?.valor_servicos) > 0;
}

// Lê do espelho local `olist_ordens_compra` em vez de bater na Olist ao vivo
// (Fase 1 de docs/plano-otimizacao-arquitetura.md) — lança erro em falha de
// leitura no Supabase, nunca trata como "não encontrado" (mesmo padrão de
// "nunca tratar falha de API como lista vazia" já corrigido várias vezes no
// projeto, ver CLAUDE.md "Erros conhecidos" nº 7).
async function buscarOrdemPorNumero(empresa, numero) {
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/olist_ordens_compra?empresa=eq.${empresa}&numero=eq.${encodeURIComponent(String(numero))}&select=id,numero,data,data_prevista,situacao,contato_nome,total_pedido_compra&limit=1`,
    null, supaHeaders);
  if (r.status >= 300) throw new Error(`olist_ordens_compra (numero=${numero}): HTTP ${r.status} - ${r.text.slice(0, 200)}`);
  const linhas = parseJSON(r.text) || [];
  return linhas[0] || null;
}

// Lookup pra ferramenta de ajuste manual de data (ver estoque_datas_ajustadas,
// acima) — CTe por número da própria nota (nota_numero), não por `numero` de
// OC. Espera uma só por empresa/número (raro ter duas CTes com o mesmo
// número vindas de fornecedores diferentes, mas pega a mais recente se houver).
async function buscarCtePorNumero(empresa, numeroNota) {
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/estoque_fretes_ctes?empresa=eq.${empresa}&nota_numero=eq.${encodeURIComponent(String(numeroNota))}&select=nota_id,nota_numero,fornecedor_nome,valor_frete,data_emissao,ordem_id,ordem_numero,vinculo_manual&order=data_emissao.desc&limit=1`,
    null, supaHeaders);
  if (r.status >= 300) throw new Error(`estoque_fretes_ctes (nota_numero=${numeroNota}): HTTP ${r.status} - ${r.text.slice(0, 200)}`);
  const linhas = parseJSON(r.text) || [];
  return linhas[0] || null;
}

async function buscarCtesComVinculoManual(empresa) {
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/estoque_fretes_ctes?empresa=eq.${empresa}&vinculo_manual=eq.true&select=nota_id`,
    null, supaHeaders);
  const linhas = parseJSON(r.text) || [];
  return new Set(linhas.map(l => Number(l.nota_id)));
}

async function upsertFretesCtes(empresa, linhas) {
  if (!linhas.length) return;
  const payload = JSON.stringify(linhas.map(l => ({ ...l, empresa, atualizado_em: new Date().toISOString() })));
  const r = await httpsRequest("POST", supaHost(), "/rest/v1/estoque_fretes_ctes?on_conflict=empresa,nota_id", payload,
    { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
  if (r.status >= 300) {
    throw new Error(`upsert estoque_fretes_ctes: HTTP ${r.status} - ${r.text.slice(0, 500)}`);
  }
}

// Sincroniza as CTes do mês (por data de emissão): lista notas de entrada,
// filtra candidatas (ehCandidataCte), tenta resolver automaticamente contra
// o número citado no `obs`, e grava tudo — quem não resolver fica com
// ordem_id=null, pendente na tela. NUNCA sobrescreve uma linha já vinculada
// manualmente (mesmo cuidado de "não apagar decisão do operador" já usado no
// catálogo de Impostos).
async function sincronizarCtesDoMes(empresa, accessToken, tokenV2, ano, mes) {
  const jaManuais = await buscarCtesComVinculoManual(empresa);
  const notas = await buscarNotasComDetalhe(tokenV2, "E", ano, mes);
  const linhas = [];
  for (const { nota, detalhe } of notas) {
    if (!detalhe || !ehCandidataCte(detalhe) || jaManuais.has(Number(nota.id))) continue;

    const matchObs = PADRAO_REF_PEDIDO_CTE.exec(detalhe.obs || "");
    const numeroPedidoDetectado = matchObs ? matchObs[1] : null;
    let ordemId = null, ordemNumero = null, falhouResolucao = false;
    if (numeroPedidoDetectado) {
      for (let tentativas = 0; ; tentativas++) {
        try {
          const ordem = await buscarOrdemPorNumero(empresa, numeroPedidoDetectado);
          if (ordem) { ordemId = ordem.id; ordemNumero = ordem.numero; }
          break;
        } catch (e) {
          console.error(`[estoque-movimentos-sync] erro ao buscar OC numero=${numeroPedidoDetectado} (CTe ${nota.id}): ${e.message}`);
          await pausaSeBloqueio(e, `ordem-compra numero=${numeroPedidoDetectado}`);
          if (tentativas + 1 > MAX_TENTATIVAS_POR_TITULO) { falhouResolucao = true; break; }
        }
      }
      await sleep(PACE_MS);
    }
    // Falha persistente ao resolver (não "não achei") — pula esta CTe nesta
    // execução, sem gravar nada, pra não fixar um ordem_id=null que na
    // verdade era só uma falha de rede/rate-limit. Tenta de novo no próximo sync.
    if (falhouResolucao) continue;
    linhas.push({
      nota_id: nota.id, nota_numero: nota.numero, fornecedor_nome: nota.nome || null,
      valor_frete: Number(detalhe.valor_servicos) || Number(detalhe.valor_nota) || 0,
      data_emissao: dataBRparaISO(nota.data_emissao),
      numero_pedido_detectado: numeroPedidoDetectado, ordem_id: ordemId, ordem_numero: ordemNumero,
      vinculo_manual: false,
    });
  }
  await upsertFretesCtes(empresa, linhas);
  return { total: linhas.length, vinculadas: linhas.filter(l => l.ordem_id).length, pendentes: linhas.filter(l => !l.ordem_id).length };
}

// Vendas do mês, por quantidade — mesma fonte V2 (nota.fiscal.*) que o CMV do
// DRE já usa, mas um passe PRÓPRIO e independente do sync-diario acima (ver
// comentário no topo desta seção pro motivo de não reaproveitar aquela fila).
//
// Separa por finalidade (pedido do Rafael, 2026-11-25 — colunas C/D de
// compras e V/D de vendas): nota "S" (saída) com finalidade normal = venda;
// com finalidade de devolução (FINALIDADES_DEVOLUCAO) = devolução de COMPRA
// (mercadoria voltando pro fornecedor). Nota "E" (entrada) com essa mesma
// finalidade = devolução de VENDA (cliente devolvendo) — mesmo padrão já
// usado em `_lib/relatorio-coleta.js`/coletarDevolucoesSync, só que aqui por
// quantidade/produto, não por valor. A devolução de COMPRA é suposição por
// simetria (nunca vista ao vivo até hoje, ver CLAUDE.md "CMV paralelo") —
// vale confirmar contra um caso real na Tiny quando aparecer um.
async function buscarNotasComDetalhe(tokenV2, tipoNota, ano, mes) {
  const iniBR = formatarDataBR(ano, mes, 1);
  const fimBR = formatarDataBR(ano, mes, ultimoDiaDoMes(ano, mes));
  const notas = await listarNotasFiscaisV2(tokenV2, tipoNota, iniBR, fimBR);
  const resultado = [];
  // Fila com retentativa (antes: sem nenhuma — uma nota que batesse em
  // bloqueio da Olist era descartada pra sempre, silenciosamente, nessa
  // mesma execução) e pausa quando detecta bloqueio (ver PADRAO_BLOQUEIO_OLIST).
  const fila = notas.map(n => ({ n, tentativas: 0 }));
  while (fila.length > 0) {
    const { n, tentativas } = fila.shift();
    await sleep(PACE_MS);
    try {
      const detalhe = await buscarDetalheNotaVendaV2(tokenV2, n.id);
      resultado.push({ nota: n, detalhe });
    } catch (e) {
      console.error(`[estoque-movimentos-sync] erro ao buscar nota ${n.id}: ${e.message}`);
      if (tentativas + 1 <= MAX_TENTATIVAS_POR_TITULO) fila.push({ n, tentativas: tentativas + 1 });
      await pausaSeBloqueio(e, `nota ${n.id}`);
    }
  }
  return resultado;
}

// Agrega por produto (uma nota pode ter o mesmo produto em mais de uma linha
// de item) — mesmo padrão que `buscarOrdensCompraAtendidasDoMes` já faz.
function movimentosPorProduto(ano, mes, notaId, tipo, dataEmissaoBR, itens) {
  const porProduto = new Map();
  for (const itWrap of (itens || [])) {
    const it = itWrap?.item;
    const produtoId = it?.id_produto;
    const quantidade = Number(it?.quantidade) || 0;
    if (!produtoId || !quantidade) continue;
    porProduto.set(produtoId, (porProduto.get(produtoId) || 0) + quantidade);
  }
  return [...porProduto].map(([produtoId, quantidade]) => ({
    ano, mes, produto_id: produtoId, tipo, origem_id: notaId,
    quantidade, custo_unitario: null, custo_total: null,
    data: dataBRparaISO(dataEmissaoBR), data_prevista: null, divergente_data: false,
  }));
}

async function buscarVendasDoMes(tokenV2, ano, mes) {
  const linhas = [];

  const notasSaida = await buscarNotasComDetalhe(tokenV2, "S", ano, mes);
  for (const { nota, detalhe } of notasSaida) {
    // Mesma exclusão que relatorio_cache já aplica (nunca contava aqui até
    // 2026-12-03) — sem isso, uma nota de cobrança de venda futura (duplicada
    // da remessa real) ou de remessa em garantia inflava "vendas" e, com
    // isso, o CMV (vendas) do CMV Paralelo, divergindo do CMV real do DRE.
    if (temMarcador(detalhe, MARCADOR_VENDA_FUTURA_EXCLUIR) || naturezaProdutoExcluida(detalhe)) continue;
    const ehDevolucaoCompra = FINALIDADES_DEVOLUCAO.includes(String(detalhe?.finalidade));
    const tipo = ehDevolucaoCompra ? "devolucao_compra" : "venda";
    linhas.push(...movimentosPorProduto(ano, mes, nota.id, tipo, nota.data_emissao, detalhe?.itens));
  }

  await sleep(PACE_MS);
  const notasEntrada = await buscarNotasComDetalhe(tokenV2, "E", ano, mes);
  for (const { nota, detalhe } of notasEntrada) {
    const ehDevolucaoVenda = FINALIDADES_DEVOLUCAO.includes(String(detalhe?.finalidade));
    if (!ehDevolucaoVenda) continue; // nota de entrada que não é devolução não interessa aqui
    linhas.push(...movimentosPorProduto(ano, mes, nota.id, "devolucao_venda", nota.data_emissao, detalhe?.itens));
  }

  return linhas;
}

async function executarMovimentosSync(empresa, ano, mes) {
  const inicio = Date.now();
  const accessToken = await getAccessToken(empresa);
  const tokenV2 = getConfigEmpresa(empresa).tokenV2;

  // CTes primeiro — o rateio das compras já lê o vínculo resolvido aqui.
  const ctes = await sincronizarCtesDoMes(empresa, accessToken, tokenV2, ano, mes);

  if (Date.now() - inicio > ORCAMENTO_MOVIMENTOS_MS) {
    return { ok: true, concluido: false, etapa: "ctes", ctes, compras: 0, vendas: 0 };
  }

  const compras = await buscarOrdensCompraAtendidasDoMes(empresa, accessToken, ano, mes);
  await upsertMovimentos(empresa, compras);

  if (Date.now() - inicio > ORCAMENTO_MOVIMENTOS_MS) {
    return { ok: true, concluido: false, etapa: "compras", ctes, compras: compras.length, vendas: 0 };
  }

  // buscarVendasDoMes devolve vendas, devoluções de compra (notas "S") e
  // devoluções de venda (notas "E") misturadas em `tipo` — conta cada uma
  // separado só pro retorno informativo do botão "Sincronizar agora".
  const movimentosVenda = await buscarVendasDoMes(tokenV2, ano, mes);
  await upsertMovimentos(empresa, movimentosVenda);

  // Limpa venda/devolução que ficaram órfãs de uma execução ANTERIOR — ex:
  // nota que passou a ser excluída agora (venda futura/garantia, filtro
  // adicionado em 2026-12-03) — pra não ficarem presas pra sempre (mesmo
  // "upsert nunca apaga" de sempre, CLAUDE.md "Erros conhecidos" nº
  // 6/9/11/18). Só DEPOIS do upsert acima ter sucesso, nunca antes — um
  // fetch que falhe no meio (rate-limit, timeout) não apaga dado bom que já
  // estava lá. Nunca toca em "compra", tratada em fase própria acima.
  for (const tipo of ["venda", "devolucao_compra", "devolucao_venda"]) {
    const idsFrescos = [...new Set(movimentosVenda.filter(l => l.tipo === tipo).map(l => l.origem_id))];
    const filtroIds = idsFrescos.length ? `&origem_id=not.in.(${idsFrescos.join(",")})` : "";
    await httpsRequest("DELETE", supaHost(),
      `/rest/v1/estoque_movimentos_mensal?empresa=eq.${empresa}&ano=eq.${ano}&mes=eq.${mes}&tipo=eq.${tipo}${filtroIds}`,
      null, { ...supaHeaders, Prefer: "return=minimal" });
  }
  const contarTipo = (tipo) => movimentosVenda.filter(l => l.tipo === tipo).length;

  return {
    ok: true, concluido: true, ctes, compras: compras.length,
    vendas: contarTipo("venda"), devolucoesCompra: contarTipo("devolucao_compra"), devolucoesVenda: contarTipo("devolucao_venda"),
  };
}

// Relatório de reconciliação em si: estoque inicial (saldo importado do mês
// anterior) + compras − vendas = estoque final CALCULADO, comparado contra o
// estoque final REAL (saldo importado do mês pedido). Produto sem saldo
// importado nos dois extremos ainda aparece se tiver movimento no mês (com
// `inicial=0` e `temSaldoInicial=false` pro front avisar que falta importar).
// Soma o CMV "real" do DRE (nota de venda × custo do produto — ver "CMV
// real" no CLAUDE.md) pro mesmo ano/mês, pra comparar com o calculado pela
// fórmula clássica (Estoque Inicial + Compras − Estoque Final) do CMV
// Paralelo. Mesma tabela/filtro que o DRE usa pro bloco de Estoques (4.01).
async function buscarCmvRealDoMes(empresa, ano, mes) {
  // Precisa somar "cmv" E "cmv_devolucao" — o bloco 4.01 do DRE mostra os
  // dois juntos (Vendas − Devoluções); só "cmv" (achado ao vivo, 2026-12-03)
  // deixava esse resumo R$184,50 maior que o DRE de verdade pra novembro/
  // Rampa, por nunca descontar a devolução de venda do mês.
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/financeiro_mensal?empresa=eq.${empresa}&ano=eq.${ano}&mes=eq.${mes}&titulo_tipo=in.(cmv,cmv_devolucao)&select=valor`,
    null, supaHeaders);
  const linhas = parseJSON(r.text) || [];
  return linhas.reduce((s, l) => s + (Number(l.valor) || 0), 0);
}

async function montarCmvParalelo(empresa, ano, mes) {
  const anterior = mesAlvoAnterior(ano, mes);
  // Só pra TF: lista as OCs cujo fornecedor é a Rampa (ver "subsídio
  // intercompany" acima) — pra empresa==='rampa' isso nunca é usado, então
  // nem faz a chamada.
  const rOrdensRampaPromise = empresa === "tf"
    ? httpsRequest("GET", supaHost(), `/rest/v1/olist_ordens_compra?empresa=eq.tf&contato_id=eq.${CONTATO_ID_RAMPA_NA_TF}&select=id`, null, supaHeaders)
    : Promise.resolve(null);
  const [rInicial, rFinal, rMov, rCatalogo, custoAtualMap, custoCongeladoMap, cmvReal, rOrdensRampa] = await Promise.all([
    httpsRequest("GET", supaHost(), `/rest/v1/estoque_saldo_mensal?empresa=eq.${empresa}&ano=eq.${anterior.ano}&mes=eq.${anterior.mes}&select=produto_id,quantidade`, null, supaHeaders),
    httpsRequest("GET", supaHost(), `/rest/v1/estoque_saldo_mensal?empresa=eq.${empresa}&ano=eq.${ano}&mes=eq.${mes}&select=produto_id,quantidade`, null, supaHeaders),
    httpsRequest("GET", supaHost(), `/rest/v1/estoque_movimentos_mensal?empresa=eq.${empresa}&ano=eq.${ano}&mes=eq.${mes}&select=produto_id,tipo,quantidade,custo_total,origem_id`, null, supaHeaders),
    httpsRequest("GET", supaHost(), `/rest/v1/estoque_catalogo?empresa=eq.${empresa}&select=produto_id,sku,nome,ativo`, null, supaHeaders),
    lerCustoAtualCatalogo(empresa),
    lerCustoCongeladoMes(empresa, ano, mes),
    buscarCmvRealDoMes(empresa, ano, mes),
    rOrdensRampaPromise,
  ]);
  const idsOrdensRampaTF = rOrdensRampa ? new Set((parseJSON(rOrdensRampa.text) || []).map(o => Number(o.id))) : null;
  const inicialMap = new Map((parseJSON(rInicial.text) || []).map(l => [Number(l.produto_id), Number(l.quantidade) || 0]));
  const finalRealMap = new Map((parseJSON(rFinal.text) || []).map(l => [Number(l.produto_id), Number(l.quantidade) || 0]));
  const catalogoMap = new Map((parseJSON(rCatalogo.text) || []).map(l => [Number(l.produto_id), l]));
  // Mesmo custo "do mês" usado no CMV do DRE (congelado se o mês já passou
  // por lá, senão o atual do catálogo) — só LÊ, nunca escreve/congela nada
  // novo a partir daqui (isso é feito só pelo sync diário do financeiro, ver
  // "CMV real" no CLAUDE.md), já que este é um relatório de leitura.
  const custoDoMes = (id) => custoCongeladoMap.has(id) ? custoCongeladoMap.get(id) : (custoAtualMap.get(id) || 0);

  // Compras/vendas BRUTAS e devoluções somadas separado (pedido do Rafael,
  // 2026-11-25: colunas "C"/"D" pra compras e "V"/"D" pra vendas) — o
  // calculado usa o NETO de cada par (compra − devolução de compra, venda −
  // devolução de venda), então a devolução entra com sinal contrário ao da
  // sua coluna-mãe.
  const comprasMap = new Map(), devCompraMap = new Map(), vendasMap = new Map(), devVendaMap = new Map();
  const mapaPorTipo = { compra: comprasMap, devolucao_compra: devCompraMap, venda: vendasMap, devolucao_venda: devVendaMap };
  // Compras em R$ já vêm com o rateio de frete da própria OC aplicado (ver
  // "CMV paralelo" no CLAUDE.md) — só tipo "compra" tem custo_total gravado;
  // venda/devolução são só quantidade, nunca entraram em R$ nesse relatório.
  const comprasReaisPorProdutoMap = new Map();
  // Só preenchido pra TF (idsOrdensRampaTF null em Rampa) — soma bruta das
  // compras cujo fornecedor é a Rampa, usada no subsídio intercompany abaixo.
  let comprasIntercompanyReais = 0;
  for (const m of (parseJSON(rMov.text) || [])) {
    const mapa = mapaPorTipo[m.tipo];
    if (!mapa) continue;
    const id = Number(m.produto_id);
    mapa.set(id, (mapa.get(id) || 0) + (Number(m.quantidade) || 0));
    if (m.tipo === "compra") {
      comprasReaisPorProdutoMap.set(id, (comprasReaisPorProdutoMap.get(id) || 0) + (Number(m.custo_total) || 0));
      if (idsOrdensRampaTF && idsOrdensRampaTF.has(Number(m.origem_id))) {
        comprasIntercompanyReais += Number(m.custo_total) || 0;
      }
    }
  }

  const produtoIds = new Set([...inicialMap.keys(), ...finalRealMap.keys(), ...comprasMap.keys(), ...devCompraMap.keys(), ...vendasMap.keys(), ...devVendaMap.keys()]);
  const produtos = [...produtoIds].map(id => {
    const inicial = inicialMap.get(id) || 0;
    const compras = comprasMap.get(id) || 0;
    const devolucaoCompra = devCompraMap.get(id) || 0;
    const vendas = vendasMap.get(id) || 0;
    const devolucaoVenda = devVendaMap.get(id) || 0;
    const finalCalculado = inicial + (compras - devolucaoCompra) - (vendas - devolucaoVenda);
    const cat = catalogoMap.get(id);
    const estaNoCatalogo = !!cat;
    const temFinalReal = finalRealMap.has(id);
    // Pedido do Rafael (2026-12-03): "a gente tem que ter um banco de dados
    // dos nossos produtos... se o produto não existir, eu vou presumir que
    // esse saldo é zero" — produto que já está no nosso cadastro (mesmo
    // inativo — estoque_catalogo retém produto inativado pra sempre, ver
    // CLAUDE.md "produto inativado na Tiny perdia o custo no CMV") mas sem
    // saldo de fechamento importado pro mês tem o saldo presumido como ZERO
    // (provável inativação depois da última compra/venda, por isso ficou de
    // fora da planilha "Saldos em Estoque" exportada da Tiny) em vez de
    // excluído do cálculo. Isso NUNCA é silencioso — ver avisoSaldoPresumido
    // no retorno desta função, sinalizado na tela. Produto que nem está no
    // catálogo (nunca visto antes em nenhuma sincronização) continua
    // null/excluído — não dá pra presumir nada sobre algo totalmente
    // desconhecido — mas também é sinalizado (avisoSemCadastro), nunca só
    // descartado em silêncio.
    const finalPresumido = !temFinalReal && estaNoCatalogo;
    const finalConsiderado = temFinalReal || finalPresumido;
    const finalReal = finalConsiderado ? (temFinalReal ? finalRealMap.get(id) : 0) : null;
    // Sinal invertido a pedido do Rafael (2026-11-25): diferença = real − calculado
    // (positivo quando falta no calculado, negativo quando sobra).
    const diferenca = finalConsiderado ? finalReal - finalCalculado : null;
    const custoUnitario = custoDoMes(id);
    // Detalhamento em R$ por produto (pedido do Rafael, 2026-11-26: "quero
    // isso detalhado... preciso ter a visão por produto", respondendo ao
    // resumo agregado de CMV em R$ — ver resumoReais abaixo). `comprasReais`
    // é o custo de compra REAL do produto (rateio de frete da própria OC já
    // aplicado, pode diferir do custoUnitario corrente se o preço mudou
    // desde a compra). `inicialReais`/`finalReais` usam o mesmo custoUnitario
    // "do mês" (congelado ou atual) que o resto deste relatório, pra ficar
    // na mesma base da fórmula agregada. Só calculável quando o produto tem
    // saldo final real importado (mesma condição de `calculavel` do resumo).
    const inicialReais = inicial * custoUnitario;
    const comprasReaisProduto = comprasReaisPorProdutoMap.get(id) || 0;
    const finalReaisProduto = finalConsiderado ? finalReal * custoUnitario : null;
    const cmvCalculadoReaisProduto = finalConsiderado ? inicialReais + comprasReaisProduto - finalReaisProduto : null;
    // CMV pela via "vendas" (pedido do Rafael, 2026-12-03): (vendas −
    // devolução de venda) do mês × custo do produto cadastrado — NUNCA usa
    // saldo inicial/final (diferente de cmvCalculadoReaisProduto, que é a
    // fórmula clássica Estoque Inicial + Compras − Estoque Final), então
    // fica disponível mesmo sem nenhum saldo importado pro produto.
    const cmvVendasReais = (vendas - devolucaoVenda) * custoUnitario;
    return {
      produto_id: id, sku: cat?.sku || null, nome: cat?.nome || `Produto ${id}`,
      inicial, temInicial: inicialMap.has(id), compras, devolucaoCompra, vendas, devolucaoVenda, finalCalculado,
      finalReal, temFinalReal, finalPresumido, estaNoCatalogo, diferenca,
      custoUnitario, custoDiferenca: diferenca != null ? diferenca * custoUnitario : null,
      inicialReais, comprasReaisProduto, finalReaisProduto, cmvVendasReais, cmvCalculadoReaisProduto,
    };
  });
  // Ordenado por descrição do produto (pedido do Rafael, 2026-11-25) — antes
  // era por |diferença| decrescente, difícil de acompanhar na tela.
  produtos.sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
  const totalCustoDiferenca = produtos.reduce((s, p) => s + (p.custoDiferenca || 0), 0);
  // Soma dos CMV calculados por produto — é a MESMA soma que alimenta o
  // resumo agregado logo abaixo (nunca uma conta à parte — pedido explícito
  // do Rafael, 2026-12-03: "a origem deles tem que ser a mesma", depois de
  // achar o resumo e esta coluna divergindo R$7.307,00 em Rampa/setembro).
  // Antes, o resumo somava estoqueInicialReais/estoqueFinalReais de TODO
  // produto com aquele saldo importado, mesmo sem o outro saldo — um produto
  // com inicial mas sem final entrava no "Estoque inicial" do resumo, mas
  // nunca no "CMV calculado (produto)" da tabela (que exige os dois). Agora
  // os 4 números do resumo (inicial/compras/final/calculado) são somados só
  // sobre o MESMO conjunto de produtos que a coluna usa (quem tem inicial E
  // final) — por construção, nunca mais podem divergir.
  const totalCmvCalculadoReaisProdutos = produtos.reduce((s, p) => s + (p.cmvCalculadoReaisProduto || 0), 0);

  // CMV em R$ pela fórmula clássica (Estoque Inicial + Compras − Estoque
  // Final), valorizado pelo mesmo custo "do mês" usado em todo o resto deste
  // relatório — comparável ao CMV real do DRE (nota de venda × custo), que é
  // calculado de um jeito totalmente independente (não usa saldo de estoque
  // nem compra, só nota fiscal). A diferença entre os dois é, por desenho,
  // tudo que esse cálculo por saldo capta e a via de notas não — devolução,
  // perda, quebra, timing de lançamento — nunca um erro de cálculo em si.
  // Só é possível calcular quando os dois extremos (saldo inicial E final)
  // já foram importados — ver temSaldoInicial/temSaldoFinal.
  let estoqueInicialReais = 0, comprasReaisResumo = 0, estoqueFinalReais = 0;
  for (const p of produtos) {
    if (p.cmvCalculadoReaisProduto == null) continue; // mesma exigência da coluna: inicial E final
    estoqueInicialReais += p.inicialReais;
    comprasReaisResumo += p.comprasReaisProduto;
    estoqueFinalReais += p.finalReaisProduto;
  }
  const cmvCalculadoReais = totalCmvCalculadoReaisProdutos;
  const diferencaReais = cmvCalculadoReais - cmvReal;
  const resumoReais = {
    estoqueInicialReais, comprasReais: comprasReaisResumo, estoqueFinalReais, cmvCalculadoReais,
    cmvRealReais: cmvReal, diferencaReais,
    calculavel: inicialMap.size > 0 && finalRealMap.size > 0,
  };
  // Subsídio intercompany Rampa→TF (ver CONTATO_ID_RAMPA_NA_TF acima) — só
  // calculado/exibido pra TF; em Rampa os dois campos ficam ausentes (não
  // null) pro frontend simplesmente não mostrar a coluna extra.
  if (empresa === "tf") {
    resumoReais.subsidioIntercompanyTF = comprasIntercompanyReais * FATOR_SUBSIDIO_INTERCOMPANY_TF;
    resumoReais.diferencaAjustadaTF = diferencaReais + resumoReais.subsidioIntercompanyTF;
  }

  // Avisos visíveis (pedido do Rafael, 2026-12-03: "nunca pode ficar
  // silencioso") — nunca exclui um produto sem dizer por quê:
  // - avisoSaldoPresumido: produto conhecido (já no catálogo, mesmo
  //   inativo) sem saldo de fechamento importado pro mês — teve o saldo
  //   presumido como zero (ver finalPresumido acima), mas isso é informado.
  // - avisoSemCadastro: produto com movimento (compra/venda) que nem está
  //   no catálogo — não dá pra presumir nada, continua excluído do cálculo,
  //   mas sinalizado pra investigação (rodar "Atualizar Catálogo Agora").
  const avisoSaldoPresumido = produtos.filter(p => p.finalPresumido)
    .map(p => ({ produto_id: p.produto_id, sku: p.sku, nome: p.nome }));
  const avisoSemCadastro = produtos.filter(p => !p.estaNoCatalogo)
    .map(p => ({ produto_id: p.produto_id, nome: p.nome }));

  return {
    ano, mes, anterior, totalCustoDiferenca, totalCmvCalculadoReaisProdutos, resumoReais,
    temSaldoInicial: inicialMap.size > 0, temSaldoFinal: finalRealMap.size > 0,
    avisoSaldoPresumido, avisoSemCadastro,
    produtos,
  };
}

// ============================================================================
// Impostos (5.01/5.02) — catalogação manual (2026-11-25, decisão do Rafael)
//
// Antes, 5.01 vinha automático (categoria, com fallback por texto do
// histórico pra título lançado antes da categoria existir na Tiny) e 5.02
// era 100% manual via financeiro_lancamentos_manuais. Problema do Rafael:
// "hoje pegamos por competência, porém esses dados não estão certos no
// sistema" — a dataCompetencia da Tiny não é confiável pra imposto. Desenho
// novo:
//   - Todo título de contas a pagar cuja categoria REAL na Tiny seja de
//     imposto (5.01/5.02) entra num catálogo próprio
//     (financeiro_impostos_titulos), filtrado só por VENCIMENTO — nunca por
//     dataCompetencia, nunca por estar pago ou não. O fallback por texto do
//     histórico (pra título sem categoria) foi REMOVIDO em 2026-11-26 —
//     decisão do Rafael, depois de achar "PARCELAMENTO PIS/COFINS/ICMS"
//     (acordo de dívida, não a guia do imposto) classificado como 5.01 só
//     por conter o nome do imposto no texto. Título sem categoria real agora
//     fica só como "não classificado" (fora do DRE), nunca mais 5.01/5.02
//     por heurística — ver "Impostos" no CLAUDE.md.
//   - Cada título entra com mes_competencia PRÉ-preenchido (= mês ANTERIOR
//     ao do vencimento — pedido do Rafael, 2026-11-25), mas livremente
//     editável pelo operador — é esse campo, não o vencimento, que decide em
//     que mês do DRE o imposto conta.
//   - Só título CONFIRMADO entra no DRE. Não confirmado conta como pendência
//     (ver contarImpostosPendentes, surfaced em acao=dre) — aparece na tela
//     principal do DRE como aviso, sem precisar abrir a tela de catalogação
//     pra descobrir que existe pendência.
//   - `pago_manual` é uma marcação NOSSA, independente do `situacao` da Tiny
//     — só pra controle visual na tela de catalogação, nunca entra em
//     cálculo nenhum.
//   - Vencimento além do mês atual nunca é buscado (decisão do Rafael — nada
//     de mostrar parcela futura que ainda nem venceu).
//   - Nunca sobrescreve mes_competencia/confirmado/pago_manual de um título
//     já catalogado — lê o que já existe antes de montar o upsert (mesmo
//     cuidado do "Bug de acumulação" do CLAUDE.md, aqui invertido: o risco
//     não é perder dado novo, é apagar a decisão manual do operador).
//   - Checkpoint por FRESCOR, numa tabela PRÓPRIA de "já revisado"
//     (`financeiro_titulos_revisados`), separada do catálogo de impostos.
//     Histórico do que foi tentado aqui, 2026-11-26, pra não repetir:
//     1ª tentativa (achado ao vivo: 290 títulos na janela da Rampa × 2s de
//     pausa passa de 9min, bem mais que o orçamento de 260s) — sem nenhum
//     checkpoint, uma chamada que estourava o orçamento reconstruía a fila
//     com a lista INTEIRA de ids e começava do zero, reprocessando os
//     mesmos primeiros títulos pra sempre. 2ª tentativa (também errada,
//     quase foi publicada assim) — pular título já presente em
//     `financeiro_impostos_titulos` há menos de FRESCOR_IMPOSTOS_MS, usando
//     o `atualizado_em` que o upsert do catálogo já grava. Essa 2ª versão
//     só funciona pra título que VIRA imposto (só esse é upsertado) — como a
//     grande maioria dos títulos de contas a pagar NÃO é imposto (só
//     avaliados e descartados, nunca escritos em lugar nenhum), eles nunca
//     ganham um `atualizado_em` e nunca ficam puláveis: reportado ao vivo
//     pelo Rafael ("a tela segue congelada no 122... faz 11 minutos") — a
//     Rampa tinha 0 títulos classificados como imposto nos primeiros ~122
//     da janela, então TODA chamada reprocessava os mesmos ~122 do início,
//     gastando o orçamento inteiro neles e nunca alcançando o resto —
//     travamento real, não só lentidão, confirmado comparando os logs da
//     Vercel (chamada nova a cada ~5min) contra o banco (0 linhas em
//     `financeiro_impostos_titulos` o tempo todo). **Corrigido de vez**:
//     `financeiro_titulos_revisados` (empresa, titulo_id, revisado_em)
//     grava TODO título avaliado nesta janela, seja imposto ou não — é
//     essa tabela, não o catálogo de impostos, que decide o que pular. Um
//     título já revisado há menos de FRESCOR_IMPOSTOS_MS nem entra na fila
//     (filtrado antes de montar `fila`, conta direto em `processados`) —
//     uma chamada seguinte, minutos depois, passa voando pelo que já foi
//     visto e gasta o orçamento inteiro no que falta.
//   - Roda num cron PRÓPRIO (`acao=impostos-sync`, ver vercel.json), não
//     dentro do sync-diario principal — mesma decisão de isolamento já usada
//     no CMV Paralelo, pra não arriscar o orçamento de tempo do sync que já
//     está em produção.
// ============================================================================

const ORCAMENTO_IMPOSTOS_MS = 260000;
// 3 dias: dá folga pra uma lista grande ser coberta em várias chamadas/crons
// sucessivos sem nunca "esfriar" antes de ser alcançada, mas ainda revisita
// cada título periodicamente (categoria pode mudar na Tiny depois).
const FRESCOR_IMPOSTOS_MS = 3 * 24 * 60 * 60 * 1000;

// categoria aqui é a linha de financeiro_categorias (categorias[catId]), não
// o objeto bruto da Tiny — mesmo shape que lerCategoriasMapeadas devolve.
// Só categoria REAL (5.01/5.02 na própria Tiny) — sem fallback por texto do
// histórico, removido em 2026-11-26 (ver nota no topo desta seção).
function classificarImposto(categoria) {
  if (categoria?.codigo_grupo === "5.01" || categoria?.codigo_grupo === "5.02") {
    return categoria.codigo_grupo;
  }
  return null;
}

async function buscarImpostosExistentes(empresa, ids) {
  if (!ids.length) return new Map();
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/financeiro_impostos_titulos?empresa=eq.${empresa}&titulo_id=in.(${ids.join(",")})&select=titulo_id,mes_competencia,confirmado,pago_manual,atualizado_em`,
    null, supaHeaders);
  const linhas = parseJSON(r.text);
  const mapa = new Map();
  (Array.isArray(linhas) ? linhas : []).forEach(l => mapa.set(Number(l.titulo_id), l));
  return mapa;
}

async function upsertImpostos(empresa, linhas) {
  if (!linhas.length) return;
  const payload = JSON.stringify(linhas.map(l => ({ ...l, empresa, atualizado_em: new Date().toISOString() })));
  const r = await httpsRequest("POST", supaHost(), "/rest/v1/financeiro_impostos_titulos?on_conflict=empresa,titulo_id", payload,
    { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
  if (r.status >= 300) throw new Error(`upsert financeiro_impostos_titulos: HTTP ${r.status} - ${r.text.slice(0, 500)}`);
}

async function excluirImposto(empresa, tituloId) {
  await httpsRequest("DELETE", supaHost(),
    `/rest/v1/financeiro_impostos_titulos?empresa=eq.${empresa}&titulo_id=eq.${tituloId}`,
    null, { ...supaHeaders, Prefer: "return=minimal" });
}

// Checkpoint de "já revisado" — independente de ter virado imposto ou não
// (ver nota "Checkpoint por FRESCOR" acima pro motivo de existir separado
// do catálogo de impostos).
async function buscarRevisadosRecentes(empresa, ids) {
  if (!ids.length) return new Set();
  const corte = new Date(Date.now() - FRESCOR_IMPOSTOS_MS).toISOString();
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/financeiro_titulos_revisados?empresa=eq.${empresa}&titulo_id=in.(${ids.join(",")})&revisado_em=gte.${corte}&select=titulo_id`,
    null, supaHeaders);
  const linhas = parseJSON(r.text);
  return new Set((Array.isArray(linhas) ? linhas : []).map(l => Number(l.titulo_id)));
}

async function upsertRevisados(empresa, ids) {
  if (!ids.length) return;
  const agora = new Date().toISOString();
  const payload = JSON.stringify(ids.map(id => ({ empresa, titulo_id: id, revisado_em: agora })));
  const r = await httpsRequest("POST", supaHost(), "/rest/v1/financeiro_titulos_revisados?on_conflict=empresa,titulo_id", payload,
    { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
  if (r.status >= 300) throw new Error(`upsert financeiro_titulos_revisados: HTTP ${r.status} - ${r.text.slice(0, 500)}`);
}

async function sincronizarImpostosTitulos(empresa, accessToken, categorias, dataIniVenc) {
  const hoje = new Date();
  const anoAtual = hoje.getFullYear(), mesAtualNum = hoje.getMonth() + 1;
  const fimMesAtual = formatarData(anoAtual, mesAtualNum, ultimoDiaDoMes(anoAtual, mesAtualNum));
  const ids = await listarIdsContasPagar(accessToken, dataIniVenc, fimMesAtual);
  const existentes = await buscarImpostosExistentes(empresa, ids);
  const jaRevisados = await buscarRevisadosRecentes(empresa, ids);
  const inicio = Date.now();
  let falhas = 0;
  const linhas = [];
  const revisadosNestaChamada = [];
  // Título já revisado há menos de FRESCOR_IMPOSTOS_MS nem entra na fila —
  // conta direto em `processados`, sem gastar orçamento nenhum nele. É esse
  // filtro (na tabela financeiro_titulos_revisados, não no catálogo de
  // impostos) que faz a chamada seguinte avançar de verdade, mesmo quando
  // nenhum ou quase nenhum título da janela é imposto de fato.
  let processados = ids.filter(id => jaRevisados.has(id)).length;
  const fila = ids.filter(id => !jaRevisados.has(id)).map(id => ({ id, tentativas: 0 }));
  // Fila com retentativa por título (mesmo padrão de filaPagar/filaCmv no
  // sync principal) — achado ao vivo, 2026-11-26: antes era um `for` simples
  // sem nenhum catch, então um único 429 no meio de centenas de títulos
  // jogava fora TODO o progresso já feito (nem salvava o que já tinha
  // classificado). Título que esgota as tentativas é só pulado (conta como
  // falha, nunca entra em `revisadosNestaChamada` — a próxima chamada tenta
  // ele de novo, nunca fica marcado como "visto" sem ter sido de verdade).
  while (fila.length > 0) {
    if (Date.now() - inicio > ORCAMENTO_IMPOSTOS_MS) {
      await upsertImpostos(empresa, linhas);
      await upsertRevisados(empresa, revisadosNestaChamada);
      return { ok: true, concluido: false, processados, totalIds: ids.length, falhas };
    }
    const { id, tentativas } = fila.shift();
    await sleep(PACE_MS);
    let d;
    try {
      d = await obterDetalheContaPagar(empresa, id, accessToken);
    } catch (erroRede) {
      console.error(`[impostos-sync:${empresa}] erro no título ${id} (tentativa ${tentativas + 1}/${MAX_TENTATIVAS_POR_TITULO}): ${erroRede.message}`);
      await pausaSeBloqueio(erroRede, `contas-pagar ${id}`);
      if (tentativas + 1 <= MAX_TENTATIVAS_POR_TITULO) fila.push({ id, tentativas: tentativas + 1 });
      else falhas++;
      continue;
    }
    const catId = d.categoria?.id;
    const cat = catId != null ? categorias[catId] : null;
    const codigoGrupo = classificarImposto(cat);
    const existente = existentes.get(id);
    revisadosNestaChamada.push(id);
    if (!codigoGrupo) {
      // Não é (ou não é mais) imposto — se já tinha sido catalogado antes
      // (categoria mudou na Tiny), tira do catálogo (upsert nunca apaga).
      if (existente) await excluirImposto(empresa, id);
      processados++;
      continue;
    }
    // Competência pré-preenchida = mês ANTERIOR ao vencimento (pedido do
    // Rafael, 2026-11-25 — a informação original, "mês do vencimento", estava
    // errada). Continua livremente editável — isso aqui é só o valor padrão
    // na primeira vez que o título é catalogado.
    const vencAno = parseInt(String(d.dataVencimento || "").slice(0, 4), 10);
    const vencMes = parseInt(String(d.dataVencimento || "").slice(5, 7), 10);
    const mesAnteriorVenc = (vencAno && vencMes) ? mesAlvoAnterior(vencAno, vencMes) : null;
    const competenciaPadrao = mesAnteriorVenc
      ? formatarYYYYMM(mesAnteriorVenc.ano, mesAnteriorVenc.mes)
      : String(d.dataVencimento || "").slice(0, 7);
    linhas.push({
      titulo_id: id, codigo_grupo: codigoGrupo,
      categoria_id: catId,
      origem: "tiny_categoria",
      descricao: d.contato?.nome || d.historico || null,
      historico: d.historico || null,
      valor: Number(d.valor) || 0,
      data_vencimento: d.dataVencimento || null,
      mes_competencia: existente?.mes_competencia || competenciaPadrao,
      confirmado: existente?.confirmado ?? false,
      pago_manual: existente?.pago_manual ?? false,
    });
    processados++;
  }
  await upsertImpostos(empresa, linhas);
  await upsertRevisados(empresa, revisadosNestaChamada);
  const removidos = await limparImpostosExcluidosNaOlist(empresa, accessToken, ids, dataIniVenc, fimMesAtual, inicio);
  return { ok: true, concluido: true, processados, totalIds: ids.length, impostos: linhas.length, falhas, removidos };
}

// Título apagado (ou cancelado) na Olist depois de catalogado nunca mais
// aparece na listagem — e o loop acima só revisita o que a listagem traz,
// então ele ficava no catálogo pra sempre. Achado ao vivo (2026-12-17):
// "AGUIA - GUIA - ICMS", R$10.000, venc. 11/12, catalogado em 03/12 e
// apagado na Olist depois. Pra cada título do catálogo dentro da janela
// que sumiu da listagem, confirma pelo id direto (nunca apaga só por não
// estar na listagem: título com emissão de mais de 24 meses também some da
// listagem — ver CLAUDE.md "6.02.03" — mas continua existindo pelo id).
// Só apaga com 404 ou situação cancelada; qualquer outro erro deixa como está.
async function limparImpostosExcluidosNaOlist(empresa, accessToken, idsListagem, dataIni, dataFim, inicio) {
  const naListagem = new Set(idsListagem.map(Number));
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/financeiro_impostos_titulos?empresa=eq.${empresa}` +
    `&data_vencimento=gte.${dataIni}&data_vencimento=lte.${dataFim}&select=titulo_id`,
    null, supaHeaders);
  if (r.status !== 200) throw new Error(`leitura financeiro_impostos_titulos: HTTP ${r.status} - ${r.text.slice(0, 300)}`);
  const sumidos = (parseJSON(r.text) || []).map(l => Number(l.titulo_id)).filter(id => !naListagem.has(id));
  const removidos = [];
  for (const id of sumidos) {
    if (Date.now() - inicio > ORCAMENTO_IMPOSTOS_MS) break; // termina na próxima chamada
    await sleep(PACE_MS);
    const rd = await httpsRequest("GET", "api.tiny.com.br", `/public-api/v3/contas-pagar/${id}`, null, { Authorization: "Bearer " + accessToken });
    const cancelado = rd.status === 200 && /^cancelad/i.test(String(parseJSON(rd.text)?.situacao || ""));
    if (rd.status === 404 || cancelado) {
      await excluirImposto(empresa, id);
      removidos.push(id);
      console.log(`[impostos-sync:${empresa}] título ${id} removido do catálogo (${rd.status === 404 ? "não existe mais na Olist" : "cancelado"})`);
    } else if (rd.status !== 200) {
      await pausaSeBloqueio(new Error(`HTTP ${rd.status} - ${rd.text.slice(0, 200)}`), `contas-pagar ${id}`);
    }
  }
  return removidos;
}

async function buscarImpostosConfirmados(empresas, ano, mes) {
  const filtroEmpresa = empresas.length === 1 ? `empresa=eq.${empresas[0]}` : `empresa=in.(${empresas.join(",")})`;
  const mesStr = formatarYYYYMM(ano, mes);
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/financeiro_impostos_titulos?${filtroEmpresa}&mes_competencia=eq.${mesStr}&confirmado=eq.true` +
    `&select=empresa,titulo_id,codigo_grupo,categoria_id,origem,descricao,historico,valor`,
    null, supaHeaders);
  const linhas = parseJSON(r.text);
  return (Array.isArray(linhas) ? linhas : []).map(l => ({
    empresa: l.empresa, codigo_grupo: l.codigo_grupo, categoria_id: l.categoria_id,
    origem: l.origem, titulo_tipo: "imposto", titulo_id: l.titulo_id, valor: Number(l.valor) || 0,
    intercompany: false, descricao: l.descricao, historico: l.historico,
    data_emissao: null, data_pagamento: null,
  }));
}

async function contarImpostosPendentes(empresas) {
  const filtroEmpresa = empresas.length === 1 ? `empresa=eq.${empresas[0]}` : `empresa=in.(${empresas.join(",")})`;
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/financeiro_impostos_titulos?${filtroEmpresa}&confirmado=eq.false&select=valor`, null, supaHeaders);
  const linhas = parseJSON(r.text);
  const arr = Array.isArray(linhas) ? linhas : [];
  return { qtd: arr.length, total: arr.reduce((s, l) => s + (Number(l.valor) || 0), 0) };
}

async function executarImpostosSync(req, res) {
  const empresa = String(req.query.empresa || "rampa").toLowerCase();
  const vercelCron = req.headers["x-vercel-cron-schedule"];
  if (!vercelCron && req.method === "GET") {
    return res.status(200).json({ ok: true });
  }
  if (CRON_SECRET && req.headers.authorization !== `Bearer ${CRON_SECRET}` && !vercelCron) {
    return res.status(401).json({ erro: "não autorizado" });
  }
  try {
    const accessToken = await getAccessToken(empresa);
    await syncCategorias(empresa, accessToken);
    const categorias = await lerCategoriasMapeadas(empresa);
    const body = parseBody(req.body);
    const hoje = new Date();
    const mesAnterior = mesAlvoAnterior(hoje.getFullYear(), hoje.getMonth() + 1);
    // Janela padrão: igual o resto do financeiro, só os 2 últimos meses (por
    // vencimento). `dataIni` no corpo/query permite um backfill manual mais
    // largo (ex: o catch-up único desde agosto/2026 — ver CLAUDE.md).
    const dataIniPadrao = formatarData(mesAnterior.ano, mesAnterior.mes, 1);
    const dataIniVenc = body.dataIni || req.query.dataIni || dataIniPadrao;
    const resultado = await sincronizarImpostosTitulos(empresa, accessToken, categorias, dataIniVenc);
    return res.status(200).json(resultado);
  } catch (e) {
    return res.status(500).json({ erro: e.message });
  }
}

// ============================================================================
// Lançamentos manuais ligados a um título da Olist (titulo_tiny_id) — hoje as
// parcelas dos dois parcelamentos de dívida federal, que a API nunca lista
// (fora da janela de retenção do plano Tiny, ver CLAUDE.md "6.02.03") mas
// devolve normalmente pelo id direto. Pedido do Rafael (2026-12-17): mantê-los
// sempre iguais à Olist — valor, mês e categoria — pela regra de caixa das
// despesas: pago → mês da data de pagamento e valor pago; em aberto → mês do
// vencimento e valor do título. Um cron diário relê cada título pelo id.
// ============================================================================

const ORCAMENTO_PARCELAS_MS = 240000;

function calcularLancamentoPeloTitulo(d) {
  const pago = !!d.dataLiquidacao;
  const dataRef = pago ? d.dataLiquidacao : d.dataVencimento;
  const m = /^(\d{4})-(\d{2})/.exec(dataRef || "");
  if (!m) return null;
  const valor = pago && Number(d.valorPago) > 0 ? Number(d.valorPago) : Number(d.valor);
  if (!Number.isFinite(valor)) return null;
  return { ano: Number(m[1]), mes: Number(m[2]), valor: Math.round(valor * 100) / 100 };
}

async function sincronizarLancamentosComTitulo(empresa) {
  const inicio = Date.now();
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/financeiro_lancamentos_manuais?empresa=eq.${empresa}&titulo_tiny_id=not.is.null` +
    `&select=id,ano,mes,valor,codigo_grupo,categoria_id,titulo_tiny_id&order=sincronizado_em.asc.nullsfirst`,
    null, supaHeaders);
  if (r.status !== 200) throw new Error(`falha ao ler lançamentos manuais: HTTP ${r.status}`);
  const lancamentos = parseJSON(r.text);
  if (!lancamentos.length) return { ok: true, empresa, total: 0, concluido: true };
  const accessToken = await getAccessToken(empresa);
  const categorias = await lerCategoriasMapeadas(empresa);
  const resultado = { ok: true, empresa, total: lancamentos.length, conferidos: 0, alterados: [], erros: [], concluido: true };

  for (const l of lancamentos) {
    if (Date.now() - inicio > ORCAMENTO_PARCELAS_MS) { resultado.concluido = false; break; }
    const agora = new Date().toISOString();
    let updates;
    try {
      let d = null;
      for (let tentativa = 1; tentativa <= MAX_TENTATIVAS_POR_TITULO; tentativa++) {
        try { d = await obterDetalheContaPagar(empresa, l.titulo_tiny_id, accessToken); break; }
        catch (e) {
          if (tentativa === MAX_TENTATIVAS_POR_TITULO) throw e;
          await pausaSeBloqueio(e, `parcela ${l.titulo_tiny_id}`);
          await sleep(PACE_MS);
        }
      }
      if (/^cancelad/i.test(String(d.situacao || ""))) throw new Error("título cancelado na Olist — lançamento mantido como estava");
      const novo = calcularLancamentoPeloTitulo(d);
      if (!novo) throw new Error("título sem data de vencimento/pagamento ou valor");
      updates = { ...novo, sincronizado_em: agora, sync_erro: null };
      const cat = d.categoria?.id != null ? categorias[d.categoria.id] : null;
      if (cat?.codigo_grupo) { updates.categoria_id = d.categoria.id; updates.codigo_grupo = cat.codigo_grupo; }
      const mudou = updates.ano !== l.ano || updates.mes !== l.mes || updates.valor !== Number(l.valor) ||
        (updates.categoria_id !== undefined && updates.categoria_id !== l.categoria_id);
      if (mudou) {
        updates.atualizado_em = agora;
        resultado.alterados.push({ titulo: l.titulo_tiny_id, de: `${l.mes}/${l.ano} R$${l.valor}`, para: `${updates.mes}/${updates.ano} R$${updates.valor}` });
      }
      resultado.conferidos++;
    } catch (e) {
      updates = { sincronizado_em: agora, sync_erro: String(e.message).slice(0, 300) };
      resultado.erros.push({ titulo: l.titulo_tiny_id, erro: updates.sync_erro });
    }
    const payload = JSON.stringify(updates);
    const rp = await httpsRequest("PATCH", supaHost(), `/rest/v1/financeiro_lancamentos_manuais?id=eq.${l.id}`, payload,
      { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "return=minimal" });
    if (rp.status >= 300) throw new Error(`falha ao gravar lançamento ${l.id}: HTTP ${rp.status} ${rp.text.slice(0, 200)}`);
    await sleep(PACE_MS);
  }
  if (resultado.erros.length) console.error(`[parcelas-sync] ${empresa}: ${resultado.erros.length} erro(s)`, JSON.stringify(resultado.erros));
  return resultado;
}

async function executarParcelasSync(req, res) {
  const empresa = String(req.query.empresa || "rampa").toLowerCase();
  const vercelCron = req.headers["x-vercel-cron-schedule"];
  if (!vercelCron && req.method === "GET") return res.status(200).json({ ok: true });
  if (CRON_SECRET && req.headers.authorization !== `Bearer ${CRON_SECRET}` && !vercelCron) {
    return res.status(401).json({ erro: "não autorizado" });
  }
  try {
    return res.status(200).json(await sincronizarLancamentosComTitulo(empresa));
  } catch (e) {
    console.error("[parcelas-sync] erro fatal:", e.message);
    return res.status(500).json({ erro: e.message });
  }
}

// ============================================================================
// Análise Complementar (Margem de Produtos por vendedor + Fretes) — separada
// do DRE, só Rampa por enquanto (pedido do Rafael, 2026-12-02). Reaproveita
// a mesma montagem do DRE (montarDRE) pra 1.01/1.02/2.04/2.08/5.01 — nunca
// duplica essa lógica — e cruza financeiro_mensal (fonte real de 1.01/4.01)
// com relatorio_cache (vendedor + frete destacado por nota) via titulo_id=id_olist.
// ============================================================================

const PERC_FRETE_EMBUTIDO_ESTIMADO = 0.027;

function totaisPorGrupo(dre) {
  const mapa = {};
  for (const bloco of dre.blocos) {
    for (const g of bloco.grupos) mapa[g.codigo_grupo] = g.valor;
  }
  return mapa;
}

async function buscarCacheVendedorFrete(empresa, ano, mes) {
  const inicio = formatarData(ano, mes, 1);
  const fim = formatarData(ano, mes, ultimoDiaDoMes(ano, mes));
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/relatorio_cache?empresa=eq.${empresa}&data=gte.${inicio}&data=lte.${fim}` +
    `&tipo=in.(produto,servico,devolucao)&select=tipo,id_olist,vendedor,valor_frete`,
    null, supaHeaders);
  const linhas = parseJSON(r.text);
  const mapa = {};
  for (const l of (Array.isArray(linhas) ? linhas : [])) {
    mapa[`${l.tipo}:${l.id_olist}`] = { vendedor: l.vendedor || "Sem vendedor", valorFrete: Number(l.valor_frete) || 0 };
  }
  return mapa;
}

async function buscarDespesaPessoalManual(empresa, ano, mes) {
  const r = await httpsRequest("GET", supaHost(),
    `/rest/v1/margem_fretes_manual?empresa=eq.${empresa}&ano=eq.${ano}&mes=eq.${mes}&select=despesa_pessoal`,
    null, supaHeaders);
  const linhas = parseJSON(r.text);
  return linhas?.[0] ? Number(linhas[0].despesa_pessoal) || 0 : null;
}

async function montarAnaliseVendedor(ano, mes) {
  const empresa = "rampa";
  const [planoContas, linhasMensal, linhasManuais, categoriasPorEmpresa, linhasImpostos, alocacoesOrigem, alocacoesDestino, cacheMapa, despesaPessoalManual] =
    await Promise.all([
      buscarPlanoContas(),
      buscarMensal([empresa], ano, mes),
      buscarManuais([empresa], ano, mes),
      buscarCategoriasPorEmpresa([empresa]),
      buscarImpostosConfirmados([empresa], ano, mes),
      buscarAlocacoesPorOrigem(empresa),
      buscarAlocacoesParaDestino(empresa, ano, mes),
      buscarCacheVendedorFrete(empresa, ano, mes),
      buscarDespesaPessoalManual(empresa, ano, mes),
    ]);

  const dre = montarDRE(planoContas, [...linhasMensal, ...linhasImpostos], linhasManuais, categoriasPorEmpresa, alocacoesOrigem, alocacoesDestino);
  const totais = totaisPorGrupo(dre);
  // 1.01 NUNCA vem do "Ajustado" da DRE aqui — pra uma venda intercompany
  // Rampa→TF, o DRE soma o valor cheio no operacional e o nega no
  // intercompany (ver montarDRE), então o Ajustado de 1.01 pode ficar bem
  // menor que a soma real vendida por vendedor (ou até ~0, se o mês for
  // majoritariamente intercompany) — essa análise é sobre venda real por
  // vendedor, não sobre a reclassificação contábil pra TF. Por isso o total
  // usado aqui é a própria soma por vendedor (gross), calculada abaixo.
  const total102 = totais["1.02"] || 0;
  const total204 = totais["2.04"] || 0;
  const total208 = totais["2.08"] || 0;
  const total501 = totais["5.01"] || 0;

  const TIPO_CACHE_POR_TITULO = { nf_produto: "produto", nf_servico: "servico", devolucao: "devolucao" };
  const receita101PorVendedor = {};
  const freteDestacadoPorVendedor = {};
  const cmvPorVendedor = {};

  for (const l of linhasMensal) {
    const valor = Number(l.valor) || 0;
    if (l.codigo_grupo === "1.01" && TIPO_CACHE_POR_TITULO[l.titulo_tipo]) {
      const tipoCache = TIPO_CACHE_POR_TITULO[l.titulo_tipo];
      const info = cacheMapa[`${tipoCache}:${l.titulo_id}`];
      const vendedor = info?.vendedor || "Sem vendedor";
      receita101PorVendedor[vendedor] = (receita101PorVendedor[vendedor] || 0) + valor;
      if (tipoCache === "produto") {
        freteDestacadoPorVendedor[vendedor] = (freteDestacadoPorVendedor[vendedor] || 0) + (info?.valorFrete || 0);
      }
    } else if (l.codigo_grupo === "4.01" && (l.titulo_tipo === "cmv" || l.titulo_tipo === "cmv_devolucao")) {
      // "cmv" vem de nota tipo='produto' (venda); "cmv_devolucao" vem de nota
      // tipo='devolucao' (devolução de venda) — mesma fonte usada pra
      // sincronizarReceitaPorNotasFiscais (ver CLAUDE.md "CMV (grupo 4.01)
      // passa a descontar devolução"). Usar sempre "produto" aqui jogava toda
      // devolução em "Sem vendedor" (achado ao vivo testando out/2026).
      const tipoCache = l.titulo_tipo === "cmv_devolucao" ? "devolucao" : "produto";
      const info = cacheMapa[`${tipoCache}:${l.titulo_id}`];
      const vendedor = info?.vendedor || "Sem vendedor";
      cmvPorVendedor[vendedor] = (cmvPorVendedor[vendedor] || 0) + valor;
    }
  }

  const total101 = Object.values(receita101PorVendedor).reduce((s, v) => s + v, 0);
  const baseParticipacao = total101 + total102;
  const participacao101 = baseParticipacao ? total101 / baseParticipacao : 0;
  const participacao102 = baseParticipacao ? total102 / baseParticipacao : 0;
  const imposto101 = total501 * participacao101;
  const imposto102 = total501 * participacao102;

  const vendedores = new Set([...Object.keys(receita101PorVendedor), ...Object.keys(cmvPorVendedor)]);
  const porVendedor = [...vendedores].map(vendedor => {
    const receita1_01 = receita101PorVendedor[vendedor] || 0;
    const freteDestacado = freteDestacadoPorVendedor[vendedor] || 0;
    const valorSemFrete = receita1_01 - freteDestacado;
    const freteEmbutidoEstimado = valorSemFrete * PERC_FRETE_EMBUTIDO_ESTIMADO;
    const valorProdutos = valorSemFrete - freteEmbutidoEstimado;
    const cmv = cmvPorVendedor[vendedor] || 0;
    const margemBrutaProdutos = valorProdutos - cmv;
    // Rateio do imposto de 1.01: a fração de "Valor de Produtos" sobre o
    // total da empresa (nunca sobre o 1.01 do próprio vendedor) decide quanto
    // do imposto-empresa-pra-1.01 é "parte de produto" — ver CLAUDE.md/
    // explicação do Rafael. O restante (ver bloco Fretes) fica com frete.
    const impostoProdutos = total101 ? imposto101 * (valorProdutos / total101) : 0;
    const lucroBrutoProdutos = margemBrutaProdutos - impostoProdutos;
    const pct = v => (receita1_01 ? v / receita1_01 : 0);
    return {
      vendedor, receita1_01, freteDestacado, valorSemFrete, freteEmbutidoEstimado, valorProdutos,
      cmv, margemBrutaProdutos, impostoProdutos, lucroBrutoProdutos,
      pctMargemBrutaProdutos: pct(margemBrutaProdutos),
      pctImpostoProdutos: pct(impostoProdutos),
      pctLucroBrutoProdutos: pct(lucroBrutoProdutos),
    };
  }).sort((a, b) => b.receita1_01 - a.receita1_01);

  const somaCampo = campo => porVendedor.reduce((s, v) => s + v[campo], 0);
  const totalLinha = {
    vendedor: "Total",
    receita1_01: somaCampo("receita1_01"),
    freteDestacado: somaCampo("freteDestacado"),
    valorSemFrete: somaCampo("valorSemFrete"),
    freteEmbutidoEstimado: somaCampo("freteEmbutidoEstimado"),
    valorProdutos: somaCampo("valorProdutos"),
    cmv: somaCampo("cmv"),
    margemBrutaProdutos: somaCampo("margemBrutaProdutos"),
    impostoProdutos: somaCampo("impostoProdutos"),
    lucroBrutoProdutos: somaCampo("lucroBrutoProdutos"),
  };
  totalLinha.pctMargemBrutaProdutos = totalLinha.receita1_01 ? totalLinha.margemBrutaProdutos / totalLinha.receita1_01 : 0;
  totalLinha.pctImpostoProdutos = totalLinha.receita1_01 ? totalLinha.impostoProdutos / totalLinha.receita1_01 : 0;
  totalLinha.pctLucroBrutoProdutos = totalLinha.receita1_01 ? totalLinha.lucroBrutoProdutos / totalLinha.receita1_01 : 0;

  // Fretes — nível empresa (nunca por vendedor, pedido do Rafael). O imposto
  // de frete é o RESTANTE do imposto-pra-1.01 depois do que já foi pra
  // produtos (totalLinha.impostoProdutos) — garante que os dois somam
  // exatamente imposto101, sem sobra nem falta.
  const freteDestacadoTotal = totalLinha.freteDestacado;
  const freteEmbutidoEstimadoTotal = totalLinha.freteEmbutidoEstimado;
  const receitaFretesTotal = freteDestacadoTotal + freteEmbutidoEstimadoTotal;
  const impostoFretes = imposto101 - totalLinha.impostoProdutos;
  const lucroBrutoFretes = receitaFretesTotal - impostoFretes;
  const resultadoFretes = lucroBrutoFretes - total204 - total208 - (despesaPessoalManual || 0);

  return {
    ano, mes, empresa,
    rateioImpostos: {
      total1_01: total101, total1_02: total102, totalImpostos501: total501,
      participacao1_01: participacao101, participacao1_02: participacao102,
      imposto1_01: imposto101, imposto1_02: imposto102,
    },
    margemProdutos: { porVendedor, total: totalLinha },
    fretes: {
      freteDestacadoTotal, freteEmbutidoEstimadoTotal, receitaFretesTotal,
      impostoFretes, lucroBrutoFretes,
      despesa2_04: total204, despesa2_08: total208,
      despesaPessoalManual, resultadoFretes,
    },
  };
}

// ============================================================================
// Handler principal
// ============================================================================

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  // Sync diário (cron) — nunca chamado pelo frontend, ver vercel.json.
  if (req.query.acao === "sync-diario") {
    return executarSyncDiario(req, res);
  }

  // Sync de impostos (cron próprio + botão "Sincronizar agora" na tela de
  // catalogação) — isolado do sync-diário de propósito, ver seção "Impostos".
  if (req.query.acao === "impostos-sync") {
    return executarImpostosSync(req, res);
  }

  // Lançamentos manuais ligados a título da Olist (parcelamentos) — cron.
  if (req.query.acao === "parcelas-sync") {
    return executarParcelasSync(req, res);
  }

  try {
    if (req.method === "PATCH" && req.query.acao === "imposto-titulo") {
      const corpo = parseBody(req.body);
      const empresaImp = String(corpo.empresa || "").toLowerCase();
      const tituloIdImp = corpo.titulo_id;
      if (!empresaImp || !tituloIdImp) return res.status(400).json({ erro: "empresa e titulo_id são obrigatórios" });
      const updates = { atualizado_em: new Date().toISOString() };
      if (corpo.mes_competencia !== undefined) updates.mes_competencia = corpo.mes_competencia;
      if (corpo.confirmado !== undefined) updates.confirmado = !!corpo.confirmado;
      if (corpo.pago_manual !== undefined) updates.pago_manual = !!corpo.pago_manual;
      const payload = JSON.stringify(updates);
      const r = await httpsRequest("PATCH", supaHost(),
        `/rest/v1/financeiro_impostos_titulos?empresa=eq.${empresaImp}&titulo_id=eq.${tituloIdImp}`,
        payload, { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "return=minimal" });
      if (r.status >= 300) return res.status(400).json({ erro: `HTTP ${r.status} - ${r.text}` });
      return res.status(200).json({ ok: true });
    }

    if (req.method === "GET") {
      const acao = req.query.acao;

      if (acao === "dre") {
        const ano = parseInt(req.query.ano, 10);
        const mes = parseInt(req.query.mes, 10);
        if (!ano || !mes) return res.status(400).json({ erro: "ano e mes são obrigatórios" });
        const consolidado = req.query.consolidado === "true";
        const empresas = consolidado ? ["rampa", "tf"] : [String(req.query.empresa || "rampa").toLowerCase()];

        const [planoContas, linhasMensal, linhasManuais, categoriasPorEmpresa, linhasImpostos, pendenciasImpostos] = await Promise.all([
          buscarPlanoContas(),
          buscarMensal(empresas, ano, mes),
          buscarManuais(empresas, ano, mes),
          buscarCategoriasPorEmpresa(empresas),
          buscarImpostosConfirmados(empresas, ano, mes),
          contarImpostosPendentes(empresas),
        ]);
        // Alocação intercompany manual só se aplica visualizando UMA empresa
        // por vez — no consolidado o título real já soma o valor cheio uma
        // vez (do lado de quem pagou), então nem divide a origem nem injeta
        // a entrada sintética no destino (duplicaria o valor).
        let alocacoesOrigem = {}, alocacoesDestino = [];
        if (!consolidado) {
          [alocacoesOrigem, alocacoesDestino] = await Promise.all([
            buscarAlocacoesPorOrigem(empresas[0]),
            buscarAlocacoesParaDestino(empresas[0], ano, mes),
          ]);
        }
        const dre = montarDRE(planoContas, [...linhasMensal, ...linhasImpostos], linhasManuais, categoriasPorEmpresa, alocacoesOrigem, alocacoesDestino);
        return res.status(200).json({ ano, mes, empresa: consolidado ? "consolidado" : empresas[0], ...dre, pendenciasImpostos });
      }

      if (acao === "impostos-titulos") {
        // Tela de catalogação — lista os títulos de imposto (5.01/5.02) já
        // catalogados pro operador confirmar/editar mês de competência.
        const empresaImp = String(req.query.empresa || "rampa").toLowerCase();
        const statusImp = req.query.status || "pendentes"; // pendentes | confirmados | todos
        let path = `/rest/v1/financeiro_impostos_titulos?empresa=eq.${empresaImp}&select=*&order=data_vencimento.desc`;
        if (statusImp === "pendentes") path += "&confirmado=eq.false";
        if (statusImp === "confirmados") path += "&confirmado=eq.true";
        const r = await httpsRequest("GET", supaHost(), path, null, supaHeaders);
        const linhas = parseJSON(r.text);
        return res.status(200).json(Array.isArray(linhas) ? linhas : []);
      }

      if (acao === "titulos") {
        // Drill-down por grupo/mês/empresa — alimenta a tela de apontamento
        // manual do intercompany (um ou mais codigo_grupo, separados por vírgula,
        // pra cobrir uma linha_dre que tenha vários grupos). Com `leaf`, filtra
        // ainda mais fino pro nível 3 (mesmo rótulo que resolverLeaf monta pro
        // DRE) — usado pela lupa de cada sub-linha da árvore.
        const empresaTit = String(req.query.empresa || "rampa").toLowerCase();
        const anoTit = parseInt(req.query.ano, 10);
        const mesTit = parseInt(req.query.mes, 10);
        const grupos = String(req.query.codigo_grupo || "").split(",").map(s => s.trim()).filter(Boolean);
        const leafFiltro = req.query.leaf != null ? String(req.query.leaf) : null;
        if (!anoTit || !mesTit || !grupos.length) {
          return res.status(400).json({ erro: "empresa, ano, mes e codigo_grupo são obrigatórios" });
        }
        const filtroGrupo = grupos.length === 1
          ? `codigo_grupo=eq.${encodeURIComponent(grupos[0])}`
          : `codigo_grupo=in.(${grupos.map(encodeURIComponent).join(",")})`;
        const [r, alocacoesOrigemTit, alocacoesDestinoTit] = await Promise.all([
          httpsRequest("GET", supaHost(),
            `/rest/v1/financeiro_mensal?empresa=eq.${empresaTit}&ano=eq.${anoTit}&mes=eq.${mesTit}&${filtroGrupo}` +
            `&select=titulo_tipo,titulo_id,codigo_grupo,categoria_id,valor,origem,descricao,historico,intercompany,data_emissao,data_pagamento&order=valor.desc`,
            null, supaHeaders),
          buscarAlocacoesPorOrigem(empresaTit),
          buscarAlocacoesParaDestino(empresaTit, anoTit, mesTit),
        ]);
        let data = parseJSON(r.text);
        data = Array.isArray(data) ? data : [];
        // Anota cada título de despesa com a alocação que já existe (pra
        // mostrar o valor alocado e a empresa/categoria de destino no botão,
        // em vez do checkbox antigo — ver "intercompany MANUAL" acima).
        data = data.map(l => {
          if (l.titulo_tipo !== "pagar") return l;
          const aloc = alocacoesOrigemTit[`${l.titulo_tipo}:${l.titulo_id}`];
          return aloc ? { ...l, alocacao: aloc } : l;
        });
        // Entradas sintéticas: dinheiro que, por alocação de outra empresa,
        // é desta empresa — só entram se o grupo pedido bater com a
        // categoria de destino escolhida na alocação.
        for (const a of alocacoesDestinoTit) {
          if (!grupos.includes(a.codigo_grupo_destino)) continue;
          data.push({
            sintetico: true,
            titulo_tipo: "pagar",
            titulo_id: a.titulo_id,
            codigo_grupo: a.codigo_grupo_destino,
            categoria_id: null,
            valor: a.valor,
            origem: "intercompany_alocacao",
            descricao: a.descricaoOrigem,
            historico: a.historicoOrigem,
            intercompany: true,
            data_emissao: null,
            data_pagamento: null,
            empresa_origem: a.empresa_origem,
            empresa_destino: a.empresa_destino,
            codigo_grupo_destino: a.codigo_grupo_destino,
            leaf_destino: a.leaf_destino,
            nota: a.nota,
            valor_total_titulo: a.valorTitulo,
          });
        }
        // Impostos (5.01/5.02) não vêm mais de financeiro_mensal — se o grupo
        // pedido for um desses, une os confirmados do catálogo próprio pra
        // lupa não aparecer vazia enquanto o total do DRE mostra valor.
        if (grupos.includes("5.01") || grupos.includes("5.02")) {
          const impostosTit = await buscarImpostosConfirmados([empresaTit], anoTit, mesTit);
          data.push(...impostosTit.filter(l => grupos.includes(l.codigo_grupo)));
        }
        if (leafFiltro != null) {
          const categoriasPorEmpresa = await buscarCategoriasPorEmpresa([empresaTit]);
          data = data.filter(l => {
            if (l.sintetico) return (l.leaf_destino || l.nota || `Intercompany de ${String(l.empresa_origem || "").toUpperCase()} — ${l.descricao || l.historico || "despesa"}`) === leafFiltro;
            return resolverLeaf({ ...l, empresa: empresaTit }, categoriasPorEmpresa) === leafFiltro;
          });
        }
        return res.status(200).json(data);
      }

      if (acao === "estoque-cmv-paralelo") {
        const empresaCmvPar = String(req.query.empresa || "rampa").toLowerCase();
        const anoCmvPar = parseInt(req.query.ano, 10);
        const mesCmvPar = parseInt(req.query.mes, 10);
        if (!anoCmvPar || !mesCmvPar) return res.status(400).json({ erro: "ano e mes são obrigatórios" });
        const relatorio = await montarCmvParalelo(empresaCmvPar, anoCmvPar, mesCmvPar);
        return res.status(200).json(relatorio);
      }

      if (acao === "estoque-ctes") {
        // Tela de vínculo manual: lista as CTes já sincronizadas no mês,
        // vinculadas (automático ou manual) ou pendentes.
        const empresaCte = String(req.query.empresa || "rampa").toLowerCase();
        const anoCte = parseInt(req.query.ano, 10);
        const mesCte = parseInt(req.query.mes, 10);
        if (!anoCte || !mesCte) return res.status(400).json({ erro: "ano e mes são obrigatórios" });
        const inicioCte = formatarData(anoCte, mesCte, 1);
        const fimCte = formatarData(anoCte, mesCte, ultimoDiaDoMes(anoCte, mesCte));
        const r = await httpsRequest("GET", supaHost(),
          `/rest/v1/estoque_fretes_ctes?empresa=eq.${empresaCte}&data_emissao=gte.${inicioCte}&data_emissao=lte.${fimCte}&select=*&order=data_emissao.asc`,
          null, supaHeaders);
        const linhas = parseJSON(r.text);
        return res.status(200).json(Array.isArray(linhas) ? linhas : []);
      }

      if (acao === "estoque-data-ajuste") {
        // Ferramenta de ajuste manual de data (OC ou CTe) — busca por número
        // e devolve o registro + o ajuste já salvo, se houver.
        const empresaAj = String(req.query.empresa || "rampa").toLowerCase();
        const tipoAj = String(req.query.tipo || "").toLowerCase();
        const numeroAj = String(req.query.numero || "").trim();
        if (!["ordem_compra", "cte"].includes(tipoAj) || !numeroAj) {
          return res.status(400).json({ erro: "tipo (ordem_compra|cte) e numero são obrigatórios" });
        }
        const registro = tipoAj === "ordem_compra"
          ? await buscarOrdemPorNumero(empresaAj, numeroAj)
          : await buscarCtePorNumero(empresaAj, numeroAj);
        if (!registro) return res.status(404).json({ erro: `Nenhum(a) ${tipoAj === "ordem_compra" ? "pedido de compra" : "CTe"} com número ${numeroAj}` });
        const origemId = tipoAj === "ordem_compra" ? registro.id : registro.nota_id;
        const ajustesMapAj = await buscarDatasAjustadas(empresaAj, tipoAj);
        return res.status(200).json({ registro, data_ajustada: ajustesMapAj.get(Number(origemId)) || null });
      }

      if (acao === "plano-contas") {
        const empresa = String(req.query.empresa || "rampa").toLowerCase();
        const [planoContas, rCategorias] = await Promise.all([
          buscarPlanoContas(),
          httpsRequest("GET", supaHost(),
            `/rest/v1/financeiro_categorias?empresa=eq.${empresa}&select=categoria_id,grupo_raw,descricao_raw,codigo_grupo,codigo_leaf,forca_manual&order=codigo_grupo.asc`,
            null, supaHeaders),
        ]);
        return res.status(200).json({ planoContas, categorias: parseJSON(rCategorias.text) });
      }

      if (acao === "analise-vendedor") {
        const ano = parseInt(req.query.ano, 10);
        const mes = parseInt(req.query.mes, 10);
        if (!ano || !mes) return res.status(400).json({ erro: "ano e mes são obrigatórios" });
        const analise = await montarAnaliseVendedor(ano, mes);
        return res.status(200).json(analise);
      }

      // Sem acao: listar lançamentos manuais (filtros opcionais empresa/ano/mes)
      const { empresa, ano, mes } = req.query;
      let path = "/rest/v1/financeiro_lancamentos_manuais?select=*&order=ano.desc,mes.desc,codigo_grupo.asc";
      if (empresa) path += "&empresa=eq." + encodeURIComponent(String(empresa).toLowerCase());
      if (ano) path += "&ano=eq." + encodeURIComponent(ano);
      if (mes) path += "&mes=eq." + encodeURIComponent(mes);
      const r = await httpsRequest("GET", supaHost(), path, null, supaHeaders);
      const data = parseJSON(r.text);
      return res.status(200).json(Array.isArray(data) ? data : []);
    }

    if (req.method === "POST" && req.query.acao === "analise-despesa-fretes") {
      // Valor único por mês, pra empresa toda (nunca por vendedor — pedido
      // do Rafael, 2026-12-02) — parte da Despesa com Pessoal (2.06) que o
      // próprio Rafael decide alocar pro bloco Fretes desta análise.
      const { ano, mes, despesa_pessoal } = parseBody(req.body);
      if (!ano || !mes || despesa_pessoal == null) {
        return res.status(400).json({ erro: "ano, mes e despesa_pessoal são obrigatórios" });
      }
      const payload = JSON.stringify({
        empresa: "rampa", ano: parseInt(ano, 10), mes: parseInt(mes, 10),
        despesa_pessoal: Number(despesa_pessoal), atualizado_em: new Date().toISOString(),
      });
      const r = await httpsRequest("POST", supaHost(), "/rest/v1/margem_fretes_manual?on_conflict=empresa,ano,mes", payload,
        { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
      if (r.status >= 300) return res.status(400).json({ erro: `HTTP ${r.status} - ${r.text}` });
      return res.status(200).json({ ok: true });
    }

    if (req.method === "POST" && req.query.acao === "estoque-saldo-importar") {
      const { empresa, ano, mes, linhas } = parseBody(req.body);
      if (!empresa || !ano || !mes || !Array.isArray(linhas)) {
        return res.status(400).json({ erro: "empresa, ano, mes e linhas (array) são obrigatórios" });
      }
      const resultado = await importarSaldoMensal(String(empresa).toLowerCase(), parseInt(ano, 10), parseInt(mes, 10), linhas);
      return res.status(200).json({ ok: true, ...resultado });
    }

    if (req.method === "POST" && req.query.acao === "estoque-cte-vincular") {
      const { empresa, nota_id, ordem_numero } = parseBody(req.body);
      if (!empresa || !nota_id || !ordem_numero) {
        return res.status(400).json({ erro: "empresa, nota_id e ordem_numero são obrigatórios" });
      }
      const empresaNorm = String(empresa).toLowerCase();
      const ordem = await buscarOrdemPorNumero(empresaNorm, String(ordem_numero).trim());
      if (!ordem) return res.status(404).json({ erro: `Nenhum pedido de compra com número ${ordem_numero}` });
      const payload = JSON.stringify({
        empresa: empresaNorm, ordem_id: ordem.id, ordem_numero: ordem.numero,
        vinculo_manual: true, atualizado_em: new Date().toISOString(),
      });
      const r = await httpsRequest("PATCH", supaHost(),
        `/rest/v1/estoque_fretes_ctes?empresa=eq.${empresaNorm}&nota_id=eq.${nota_id}`,
        payload, { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "return=minimal" });
      if (r.status >= 300) return res.status(400).json({ erro: `HTTP ${r.status} - ${r.text}` });
      return res.status(200).json({ ok: true, ordem_id: ordem.id, ordem_numero: ordem.numero });
    }

    if (req.method === "POST" && req.query.acao === "estoque-data-ajustar") {
      // Ferramenta de ajuste manual de data (ver estoque_datas_ajustadas,
      // acima de buscarOrdensCompraAtendidasDoMes) — pedida pelo Rafael
      // (2026-12-03). Pra OC, muda o mês em que a compra é classificada no
      // CMV Paralelo (prioridade sobre data_prevista/data). Pra CTe, só
      // registra o ajuste (nunca sobrescreve `data_emissao` em
      // estoque_fretes_ctes) — hoje o custo da CTe já soma inteiro na OC
      // vinculada, independente do mês dela, então o ajuste de data de CTe
      // não muda nenhum número, só fica guardado pra referência/auditoria.
      // Não mutar `data_emissao` direto evita perder o valor original (não
      // teria como "remover o ajuste" e voltar ao que a Tiny mandou).
      const { empresa, tipo, origem_id, data_ajustada, nota } = parseBody(req.body);
      if (!empresa || !tipo || !origem_id || !data_ajustada) {
        return res.status(400).json({ erro: "empresa, tipo, origem_id e data_ajustada são obrigatórios" });
      }
      if (!["ordem_compra", "cte"].includes(tipo)) return res.status(400).json({ erro: "tipo precisa ser ordem_compra ou cte" });
      const empresaNorm = String(empresa).toLowerCase();
      const tabelaNumero = tipo === "ordem_compra"
        ? { tabela: "olist_ordens_compra", filtro: "id", campoNumero: "numero" }
        : { tabela: "estoque_fretes_ctes", filtro: "nota_id", campoNumero: "nota_numero" };
      const r = await httpsRequest("GET", supaHost(),
        `/rest/v1/${tabelaNumero.tabela}?empresa=eq.${empresaNorm}&${tabelaNumero.filtro}=eq.${origem_id}&select=${tabelaNumero.campoNumero}&limit=1`,
        null, supaHeaders);
      const linhas = parseJSON(r.text) || [];
      const numero = linhas[0]?.[tabelaNumero.campoNumero] || null;
      await upsertDataAjustada(empresaNorm, tipo, Number(origem_id), numero, data_ajustada, nota);
      return res.status(200).json({ ok: true });
    }

    if (req.method === "DELETE" && req.query.acao === "estoque-data-ajustar") {
      const { empresa, tipo, origem_id } = parseBody(req.body);
      if (!empresa || !tipo || !origem_id) return res.status(400).json({ erro: "empresa, tipo e origem_id são obrigatórios" });
      await removerDataAjustada(String(empresa).toLowerCase(), tipo, Number(origem_id));
      return res.status(200).json({ ok: true });
    }

    if (req.method === "POST" && req.query.acao === "estoque-cte-desvincular") {
      const { empresa, nota_id } = parseBody(req.body);
      if (!empresa || !nota_id) return res.status(400).json({ erro: "empresa e nota_id são obrigatórios" });
      const payload = JSON.stringify({
        ordem_id: null, ordem_numero: null, vinculo_manual: false, atualizado_em: new Date().toISOString(),
      });
      const r = await httpsRequest("PATCH", supaHost(),
        `/rest/v1/estoque_fretes_ctes?empresa=eq.${String(empresa).toLowerCase()}&nota_id=eq.${nota_id}`,
        payload, { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "return=minimal" });
      if (r.status >= 300) return res.status(400).json({ erro: `HTTP ${r.status} - ${r.text}` });
      return res.status(200).json({ ok: true });
    }

    if (req.method === "POST" && req.query.acao === "estoque-movimentos-sync") {
      const { empresa, ano, mes } = parseBody(req.body);
      if (!empresa || !ano || !mes) return res.status(400).json({ erro: "empresa, ano e mes são obrigatórios" });
      try {
        const resultado = await executarMovimentosSync(String(empresa).toLowerCase(), parseInt(ano, 10), parseInt(mes, 10));
        return res.status(200).json(resultado);
      } catch (e) {
        return res.status(500).json({ erro: e.message });
      }
    }

    if (req.method === "POST" && req.query.acao === "intercompany-alocacao") {
      // Cria ou edita a alocação intercompany manual de um título de despesa
      // (titulo_tipo=pagar) — substitui o antigo acao=marcar-intercompany
      // (checkbox tudo-ou-nada) por valor parcial + categoria de destino
      // escolhida (decisão do Rafael, 2026-11-24 — ver "intercompany MANUAL"
      // acima). empresa_destino é sempre a outra empresa, nunca escolhida
      // pelo usuário (só existem duas hoje).
      const { empresa_origem, titulo_tipo, titulo_id, valor_alocado, leaf_destino, nota } = parseBody(req.body);
      if (!empresa_origem || !titulo_tipo || !titulo_id || !leaf_destino || !(Number(valor_alocado) > 0)) {
        return res.status(400).json({ erro: "empresa_origem, titulo_tipo, titulo_id, leaf_destino e valor_alocado (> 0) são obrigatórios" });
      }
      if (titulo_tipo !== "pagar") {
        return res.status(400).json({ erro: "alocação intercompany manual só vale pra despesas (titulo_tipo=pagar)" });
      }
      const empresaOrigemNorm = String(empresa_origem).toLowerCase();
      const empresaDestinoNorm = empresaContraria(empresaOrigemNorm);
      // categoria de destino agora é sempre do nível 3 (leaf) — o grupo (nível 2)
      // é derivado aqui a partir do leaf escolhido, nunca confiado direto do
      // corpo da requisição, pra não dar pra mandar um leaf de um grupo e um
      // codigo_grupo_destino de outro sem querer (decisão do Rafael, 2026-11-24
      // — ver "intercompany: categoria de destino no nível 3").
      const rCat = await httpsRequest("GET", supaHost(),
        `/rest/v1/financeiro_categorias?empresa=eq.${empresaDestinoNorm}&descricao_raw=eq.${encodeURIComponent(leaf_destino)}&select=codigo_grupo&limit=1`,
        null, supaHeaders);
      const catEncontrada = parseJSON(rCat.text)?.[0];
      if (!catEncontrada?.codigo_grupo) {
        return res.status(400).json({ erro: `categoria de destino "${leaf_destino}" não encontrada pra ${empresaDestinoNorm}` });
      }
      const payload = JSON.stringify({
        empresa_origem: empresaOrigemNorm,
        titulo_tipo,
        titulo_id: Number(titulo_id),
        valor_alocado: Number(valor_alocado),
        empresa_destino: empresaDestinoNorm,
        codigo_grupo_destino: catEncontrada.codigo_grupo,
        leaf_destino,
        nota: nota || null,
        atualizado_em: new Date().toISOString(),
      });
      const r = await httpsRequest("POST", supaHost(), "/rest/v1/financeiro_intercompany_alocacoes?on_conflict=empresa_origem,titulo_tipo,titulo_id", payload,
        { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=representation" });
      if (r.status >= 400) return res.status(400).json({ erro: r.text });
      const data = parseJSON(r.text);
      return res.status(200).json(Array.isArray(data) ? data[0] : data);
    }

    if (req.method === "DELETE" && req.query.acao === "intercompany-alocacao") {
      const { empresa_origem, titulo_tipo, titulo_id } = parseBody(req.body);
      if (!empresa_origem || !titulo_tipo || !titulo_id) {
        return res.status(400).json({ erro: "empresa_origem, titulo_tipo e titulo_id são obrigatórios" });
      }
      const r = await httpsRequest("DELETE", supaHost(),
        `/rest/v1/financeiro_intercompany_alocacoes?empresa_origem=eq.${encodeURIComponent(String(empresa_origem).toLowerCase())}` +
        `&titulo_tipo=eq.${encodeURIComponent(titulo_tipo)}&titulo_id=eq.${encodeURIComponent(titulo_id)}`,
        null, { ...supaHeaders, Prefer: "return=minimal" });
      if (r.status >= 400) return res.status(400).json({ erro: r.text });
      return res.status(200).json({ ok: true });
    }

    if (req.method === "POST") {
      const { empresa, ano, mes, codigo_grupo, categoria_id, subitem, valor, observacao, usuario } = parseBody(req.body);
      if (!empresa || !ano || !mes || !codigo_grupo || valor === undefined) {
        return res.status(400).json({ erro: "empresa, ano, mes, codigo_grupo e valor são obrigatórios" });
      }
      const payload = JSON.stringify({
        empresa: String(empresa).toLowerCase(),
        ano: parseInt(ano, 10),
        mes: parseInt(mes, 10),
        codigo_grupo,
        categoria_id: categoria_id || null,
        subitem: subitem || null,
        valor: Number(valor) || 0,
        observacao: observacao || null,
        usuario: usuario || null,
        atualizado_em: new Date().toISOString(),
      });
      const r2 = await httpsRequest("POST", supaHost(), "/rest/v1/financeiro_lancamentos_manuais", payload,
        { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "return=representation" });
      if (r2.status >= 400) return res.status(400).json({ erro: r2.text });
      const data2 = parseJSON(r2.text);
      return res.status(200).json(Array.isArray(data2) ? data2[0] : data2);
    }

    if (req.method === "PUT") {
      const { id, codigo_grupo, categoria_id, subitem, valor, observacao, usuario } = parseBody(req.body);
      if (!id) return res.status(400).json({ erro: "id obrigatório" });
      const updates = { atualizado_em: new Date().toISOString() };
      if (codigo_grupo !== undefined) updates.codigo_grupo = codigo_grupo;
      if (categoria_id !== undefined) updates.categoria_id = categoria_id || null;
      if (subitem !== undefined) updates.subitem = subitem || null;
      if (valor !== undefined) updates.valor = Number(valor) || 0;
      if (observacao !== undefined) updates.observacao = observacao || null;
      if (usuario !== undefined) updates.usuario = usuario || null;
      const payload = JSON.stringify(updates);
      const r = await httpsRequest("PATCH", supaHost(), "/rest/v1/financeiro_lancamentos_manuais?id=eq." + id, payload,
        { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "return=minimal" });
      if (r.status >= 400) return res.status(400).json({ erro: r.text });
      return res.status(200).json({ ok: true });
    }

    if (req.method === "DELETE") {
      const { id } = parseBody(req.body);
      if (!id) return res.status(400).json({ erro: "id obrigatório" });
      const r = await httpsRequest("DELETE", supaHost(), "/rest/v1/financeiro_lancamentos_manuais?id=eq." + id, null,
        { ...supaHeaders, Prefer: "return=minimal" });
      if (r.status >= 400) return res.status(400).json({ erro: r.text });
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ erro: "Método não permitido" });

  } catch (e) {
    return res.status(500).json({ erro: e.message });
  }
};
