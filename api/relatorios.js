// Relatório de Vendas por Notas Fiscais — endpoints separados para evitar timeout.
// A coleta de dados na Olist fica em api/_lib/relatorio-coleta.js (compartilhada
// com o job automático de sync diário, acao=sync-diario abaixo — antes era um
// arquivo próprio, api/relatorio-sync-diario.js, fundido aqui pra caber no
// limite de 12 Serverless Functions do plano Hobby da Vercel — ver CLAUDE.md
// "Vercel serverless — limitações").
const lib = require("./_lib/relatorio-coleta");
const { getConfigEmpresa } = require("./_lib/empresas");
const {
  SUPABASE_URL, supaHeaders,
  DESCRICOES_SERVICO_EXCLUIDAS, FINALIDADES_DEVOLUCAO,
  MARCADOR_REPRESENTACAO, MARGEM_DIAS_REPRESENTACAO,
  MARCADOR_AGUIA, MARGEM_DIAS_AGUIA, MARCADOR_VENDA_FUTURA_EXCLUIR,
  naturezaProdutoExcluida,
  httpsRequest, sleep, PACE_MS, parseJSON, normalizarNumero, formatarDataBR, parseDataBR, somarDiasBR, hojeBR, paraIso,
  buscarAlteracoes, buscarClientePorCnpj, temMarcador,
  buscarMapeamentoResponsavel, resolverResponsavel,
  buscarTodasNotas, buscarTodasNotasServico, buscarDetalheNotaServico, buscarDetalheNotaFiscal,
  buscarTodosPedidos, buscarDetalhePedido, extrairNumeroPedido,
  extrairReferenciaOrigem, buscarVendedorDaNotaOrigem,
  salvarNoCache,
  buscarDataMaisAntigaCache,
  revalidarNotas, revalidarNotasServico, revalidarPedidos,
} = lib;

// ============================================================================
// Sync diário (antigo api/relatorio-sync-diario.js) — acionado via
// ?acao=sync-diario, nunca chamado pelo frontend (só pelo cron no vercel.json).
// Cobre só os últimos 7 dias (janela curta de propósito: com navegador dá pra
// fazer loop longo, mas aqui dentro do serverless o tempo de execução é
// limitado).
// ============================================================================

const DIAS_JANELA_DIARIA = 7;

// Revalidação: nota/pedido que ficou "fantasma" no cache porque foi cancelada
// DEPOIS do sync normal (ex: cancelamento coincidiu com uma falha do cron na
// janela de 7 dias — caso real, ver CLAUDE.md "Relatório de Vendas"). Só usa
// as listagens (já trazem a situação), sem detalhe nota a nota, então dá pra
// olhar uma janela bem mais larga sem pesar no tempo de execução.
//
// Até 2026-12-01 isso era um número fixo de dias (45) — mas uma nota cancelada
// DEPOIS de sair dessa janela nunca mais era revisitada e ficava fantasma pra
// sempre (caso real: nota 013282, emitida 11/09, cancelada na Olist meses
// depois — só achada porque o Rafael reportou). Como o volume total do cache
// é pequeno, a janela agora cobre a história INTEIRA já cacheada (desde a
// data mais antiga salva), sem limite fixo — ver buscarDataMaisAntigaCache.
const DIAS_JANELA_REVALIDACAO_FALLBACK = 45; // só usado se o cache estiver vazio (empresa nova)

async function revalidarCacheSync(tokenV2, empresa, dataInicial, dataFinal) {
  // Cada revalidar* agora devolve {removidos, adicionados} — "adicionados" é
  // o catch-up de idsFaltantes (nota/pedido válido que nunca entrou no cache
  // por alguma falha de coleta — ver comentário em revalidarNotas/
  // revalidarPedidos, api/_lib/relatorio-coleta.js).
  const resultado = {};
  resultado.produto = await revalidarNotas(tokenV2, empresa, "produto", "S", dataInicial, dataFinal);
  await sleep(PACE_MS);
  resultado.devolucao = await revalidarNotas(tokenV2, empresa, "devolucao", "E", dataInicial, dataFinal);
  await sleep(PACE_MS);
  resultado.servico = await revalidarNotasServico(tokenV2, empresa, dataInicial, dataFinal);
  await sleep(PACE_MS);
  resultado.representacao = await revalidarPedidos(tokenV2, empresa, "representacao", MARCADOR_REPRESENTACAO, MARGEM_DIAS_REPRESENTACAO, dataInicial, dataFinal);
  await sleep(PACE_MS);
  resultado.aguia = await revalidarPedidos(tokenV2, empresa, "aguia", MARCADOR_AGUIA, MARGEM_DIAS_AGUIA, dataInicial, dataFinal);
  return resultado;
}

// Coleta incremental (2026-12-10): nota que JÁ está no cache e foi emitida há mais
// de DIAS_REBUSCA_DETALHE dias não tem o detalhe buscado de novo na Olist — reaproveita
// o que já foi salvo (frete destacado, código do cliente). Só nota nova (ou recente,
// cujo marcador ainda pode ser corrigido no Tiny) gasta a chamada de detalhe. Antes,
// todo dia as ~50-60 notas dos últimos 7 dias eram rebuscadas uma a uma (~160-185s
// só nessa etapa), o que empurrava o cron pra perto dos 300s da Vercel — e de
// madrugada, com a Olist mais lenta, passou do limite (ver CLAUDE.md, "Cron de
// Relatórios morria por tempo"). Cancelamento/vendedor de nota já cacheada continuam
// cobertos pela revalidação (listagem), não dependem desse detalhe.
const DIAS_REBUSCA_DETALHE = 2;
// Nota recente já rebuscada nas últimas FRESCOR_REBUSCA_MS não é rebuscada de novo
// (ex: a repescagem das 05h não refaz o que a coleta das 03h35 já fez).
const FRESCOR_REBUSCA_MS = 6 * 60 * 60 * 1000;

async function buscarCacheProdutoPorId(empresa, dataInicial, dataFinal) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const r = await httpsRequest("GET", supaHost,
    `/rest/v1/relatorio_cache?tipo=eq.produto&empresa=eq.${empresa}&data=gte.${paraIso(dataInicial)}&data=lte.${paraIso(dataFinal)}&select=id_olist,valor_frete,cliente_codigo,numero_pedido,atualizado_em`,
    null, supaHeaders);
  if (r.status !== 200) throw new Error(`falha ao ler cache de produto: HTTP ${r.status}`);
  const mapa = new Map();
  for (const l of (parseJSON(r.text) || [])) if (l.id_olist) mapa.set(String(l.id_olist), l);
  return mapa;
}

async function buscarContatosPorCnpj(supaHost, empresa, cnpjs) {
  const limpos = [...new Set(cnpjs.map(c => String(c || "").replace(/\D/g, "")).filter(Boolean))];
  const mapa = new Map();
  for (let i = 0; i < limpos.length; i += 150) {
    const lote = limpos.slice(i, i + 150);
    const r = await httpsRequest("GET", supaHost,
      `/rest/v1/olist_contatos?empresa=eq.${empresa}&cpf_cnpj_limpo=in.(${lote.join(",")})&select=cpf_cnpj_limpo,codigo,fantasia`,
      null, supaHeaders);
    // Fantasia é só enfeite do relatório — falha aqui não pode derrubar a tela.
    if (r.status !== 200) continue;
    for (const c of (parseJSON(r.text) || [])) if (!mapa.has(c.cpf_cnpj_limpo)) mapa.set(c.cpf_cnpj_limpo, c);
  }
  return mapa;
}

async function coletarProdutosSync(tokenV2, dataInicial, dataFinal, cacheados, empresa) {
  const notas = await buscarTodasNotas(tokenV2, "S", dataInicial, dataFinal);
  const alteracoes = await buscarAlteracoes("produto", empresa);
  const isoLimiteRebusca = paraIso(somarDiasBR(hojeBR(), -DIAS_REBUSCA_DETALHE));
  const resultado = [];
  try {
  for (const n of notas) {
    const jaCacheada = cacheados?.get(String(n.id));
    const rebuscadaHaPouco = jaCacheada?.atualizado_em && (Date.now() - new Date(jaCacheada.atualizado_em).getTime()) < FRESCOR_REBUSCA_MS;
    if (jaCacheada && (paraIso(n.data_emissao) < isoLimiteRebusca || rebuscadaHaPouco)) {
      const alt = alteracoes[normalizarNumero(n.numero)];
      resultado.push({
        numero: n.numero, id: n.id,
        data: alt?.data_emissao ? formatarDataBR(alt.data_emissao) : n.data_emissao,
        vendedor: alt?.vendedor || n.nome_vendedor || "Sem vendedor",
        valor: parseFloat(n.valor || 0),
        valorFrete: jaCacheada.valor_frete != null ? parseFloat(jaCacheada.valor_frete) : null,
        numeroPedido: jaCacheada.numero_pedido ?? null,
        clienteCnpj: n.cliente?.cpf_cnpj || null,
        clienteRazaoSocial: n.cliente?.nome || null,
        clienteCodigo: jaCacheada.cliente_codigo || undefined,
        // Já resolvido na coleta em que a nota entrou — mesmo vazio (cliente sem
        // código cadastrado, comum na TF) não precisa consultar a Olist de novo.
        clienteJaResolvido: true,
        atualizadoEm: jaCacheada.atualizado_em || null,
      });
      continue;
    }
    await sleep(PACE_MS);
    const detalhe = await buscarDetalheNotaFiscal(tokenV2, n.id);
    if (!detalhe) throw new Error(`detalhe da nota ${n.numero} não veio da Olist (erro/bloqueio momentâneo)`);
    if (temMarcador(detalhe, MARCADOR_VENDA_FUTURA_EXCLUIR) || naturezaProdutoExcluida(detalhe)) {
      await lib.registrarExcluida(empresa, "produto", n.id, n.numero, "venda futura (faturamento) ou natureza excluída");
      continue;
    }
    const alt = alteracoes[normalizarNumero(n.numero)];
    resultado.push({
      numero: n.numero, id: n.id,
      data: alt?.data_emissao ? formatarDataBR(alt.data_emissao) : n.data_emissao,
      vendedor: alt?.vendedor || n.nome_vendedor || "Sem vendedor",
      valor: parseFloat(n.valor || 0),
      // Frete destacado na própria NF — usado pela Análise Complementar
      // (Margem de Produtos/Fretes) pra separar frete de valor de produto.
      // `detalhe` já é buscado acima só pra checar marcador/natureza; captar
      // esse campo aqui não custa nenhuma chamada nova à Olist.
      valorFrete: parseFloat(detalhe.valor_frete || 0),
      // "Nº Pedido: X" na observação da NF — relatório de vendas por vendedor.
      numeroPedido: extrairNumeroPedido(detalhe),
      clienteCnpj: n.cliente?.cpf_cnpj || null,
      clienteRazaoSocial: n.cliente?.nome || null,
    });
  }
  } catch (e) {
    // Guarda o que já foi coletado — o chamador grava isso SEM apagar nada (upsert
    // puro), pra próxima chamada (repescagem) não ter que refazer tudo do zero.
    e.parcial = resultado;
    throw e;
  }
  return resultado;
}

async function coletarDevolucoesSync(tokenV2, dataInicial, dataFinal, empresa) {
  const entradas = await buscarTodasNotas(tokenV2, "E", dataInicial, dataFinal);
  const alteracoes = await buscarAlteracoes("devolucao", empresa);
  const resultado = [];
  for (const entrada of entradas) {
    await sleep(PACE_MS);
    const resp = await httpsRequest("POST", "api.tiny.com.br", "/api2/nota.fiscal.obter.php",
      new URLSearchParams({ token: tokenV2, id: String(entrada.id), formato: "JSON" }).toString(),
      { "Content-Type": "application/x-www-form-urlencoded" });
    const nota = parseJSON(resp.text).retorno?.nota_fiscal;
    if (!nota) continue;
    const ehDevolucao = FINALIDADES_DEVOLUCAO.includes(String(nota.finalidade));
    if (!ehDevolucao) {
      await lib.registrarExcluida(empresa, "devolucao", entrada.id, entrada.numero, "nota de entrada que não é devolução");
      continue;
    }

    let vendedor = null;
    const referencia = extrairReferenciaOrigem(nota.obs);
    if (referencia) {
      await sleep(400);
      vendedor = await buscarVendedorDaNotaOrigem(tokenV2, referencia);
    }
    const alt = alteracoes[normalizarNumero(nota.numero)];
    if (alt?.vendedor) vendedor = alt.vendedor;

    resultado.push({
      numero: nota.numero, id: nota.id,
      data: nota.data_emissao,
      vendedor: vendedor || "Sem vendedor",
      valor: parseFloat(nota.valor_nota || 0),
      clienteCnpj: nota.cliente?.cpf_cnpj || null,
      clienteRazaoSocial: nota.cliente?.nome || null,
    });
  }
  return resultado;
}

async function coletarServicosSync(tokenV2, dataInicial, dataFinal, empresa) {
  const notas = await buscarTodasNotasServico(tokenV2, dataInicial, dataFinal);
  const alteracoes = await buscarAlteracoes("servico", empresa);
  const resultado = [];
  for (const n of notas) {
    await sleep(PACE_MS);
    const detalhe = await buscarDetalheNotaServico(tokenV2, n.id);
    const descricao = detalhe?.servico?.descricao || "";
    const excluido = DESCRICOES_SERVICO_EXCLUIDAS.some(d => descricao.toLowerCase().includes(d));
    if (excluido) {
      if (detalhe) await lib.registrarExcluida(empresa, "servico", n.id, n.numero, "serviço de apoio em vendas");
      continue;
    }
    const alt = alteracoes[normalizarNumero(n.numero)];
    resultado.push({
      numero: n.numero, id: n.id,
      data: n.data_emissao,
      vendedor: alt?.vendedor || n.nome_vendedor || "Sem vendedor",
      valor: parseFloat(n.valor || 0),
      clienteCnpj: detalhe?.cliente?.cpf_cnpj || null,
      clienteRazaoSocial: detalhe?.cliente?.nome || null,
    });
  }
  return resultado;
}

async function coletarPedidosMarcadosSync(tokenV2, marcador, margemDias, dataInicial, dataFinal, tipoAlteracao, empresa) {
  const inicioBuscado = somarDiasBR(dataInicial, -margemDias);
  const fimBuscado = somarDiasBR(dataFinal, margemDias);
  const pedidos = await buscarTodosPedidos(tokenV2, "faturado", marcador, inicioBuscado, fimBuscado);

  const inicioPeriodo = parseDataBR(dataInicial);
  const fimPeriodo = parseDataBR(dataFinal);
  const noPeriodo = pedidos.filter(p => {
    const dp = parseDataBR(p.data_prevista);
    return dp && dp >= inicioPeriodo && dp <= fimPeriodo;
  });

  const alteracoes = await buscarAlteracoes(tipoAlteracao, empresa);
  const resultado = [];
  for (const p of noPeriodo) {
    await sleep(PACE_MS);
    const detalhe = await buscarDetalhePedido(tokenV2, p.id);
    const temNotaFiscal = !!(detalhe && Number(detalhe.id_nota_fiscal) > 0);
    if (temNotaFiscal) {
      await lib.registrarExcluida(empresa, tipoAlteracao, p.id, p.numero, "pedido já tem NF própria");
      continue;
    }
    const alt = alteracoes[normalizarNumero(p.numero)];
    resultado.push({
      numero: p.numero, id: p.id,
      data: alt?.data_emissao ? formatarDataBR(alt.data_emissao) : p.data_prevista,
      vendedor: alt?.vendedor || p.nome_vendedor || "Sem vendedor",
      valor: parseFloat(p.valor || 0),
      numeroPedido: p.numero,
      clienteCnpj: detalhe?.cliente?.cpf_cnpj || null,
      clienteRazaoSocial: detalhe?.cliente?.nome || null,
    });
  }
  return resultado;
}

async function anexarCodigoClienteSync(tokenV2, linhas) {
  for (const l of linhas) {
    if (!l.clienteCnpj || l.clienteCodigo || l.clienteJaResolvido) continue;
    try {
      const info = await buscarClientePorCnpj(tokenV2, l.clienteCnpj);
      if (info) l.clienteCodigo = info.codigo;
    } catch (_) { /* código do cliente é só informativo — nunca derruba a coleta */ }
  }
  return linhas;
}

const JANELA_REPESCAGEM_MS = 6 * 60 * 60 * 1000;

async function lerStatusCache(empresa) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const r = await httpsRequest("GET", supaHost,
    `/rest/v1/relatorio_cache_status?empresa=eq.${empresa}&select=ultima_atualizacao,ultimo_erro`, null, supaHeaders);
  return parseJSON(r.text)?.[0] || null;
}

async function marcarTentativaCache(empresa) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const payload = JSON.stringify({ ultima_tentativa_em: new Date().toISOString(), ultimo_erro: null });
  await httpsRequest("PATCH", supaHost, `/rest/v1/relatorio_cache_status?empresa=eq.${empresa}`,
    payload, { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "return=minimal" });
}

async function registrarErroCache(empresa, mensagem) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const payload = JSON.stringify({ ultimo_erro: String(mensagem).slice(0, 2000) });
  await httpsRequest("PATCH", supaHost, `/rest/v1/relatorio_cache_status?empresa=eq.${empresa}`,
    payload, { ...supaHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "return=minimal" });
}

async function executarSyncDiario(req, res) {
  // Protege contra chamadas externas — só o cron da Vercel (ou um admin com o segredo) pode acionar.
  const segredo = process.env.CRON_SECRET;
  if (segredo && req.headers.authorization !== `Bearer ${segredo}`) {
    return res.status(401).json({ erro: "não autorizado" });
  }

  const inicioExecucao = Date.now();
  const empresa = String(req.query.empresa || "rampa").toLowerCase();
  // etapa: "coleta" (notas dos últimos 7 dias), "revalidacao" (reconfere o histórico
  // inteiro do cache contra a Olist) ou "tudo" (as duas, default — chamada manual).
  // Desde 2026-12-10 o cron chama as duas em horários SEPARADOS: juntas, numa chamada
  // só, já passavam de 250-290s (medido ao vivo) e de madrugada estouravam os 300s
  // da Vercel — a função era morta no meio, sem salvar nada e sem gravar erro (ver
  // CLAUDE.md, "Cron de Relatórios morria por tempo").
  const etapa = ["coleta", "revalidacao"].includes(String(req.query.etapa)) ? String(req.query.etapa) : "tudo";
  // seNecessario=1: repescagem — só roda se a coleta ainda não concluiu bem nas
  // últimas JANELA_REPESCAGEM_MS (ex: a coleta das 03h35 falhou/morreu).
  const seNecessario = req.query.seNecessario === "1";

  // Prazo interno: nenhuma chamada NOVA à Olist depois de PRAZO_OLIST_MS (a que
  // estiver em andamento ainda tem até 30s de timeout) — sobra tempo pra gravar o
  // erro antes dos 300s. O alarme é a última rede de segurança: se mesmo assim a
  // execução não terminar até ALARME_MS (ex: uma gravação no Supabase pendurada),
  // grava "tempo esgotado" em ultimo_erro, pra falha nunca mais ser silenciosa.
  const PRAZO_OLIST_MS = 240000;
  const ALARME_MS = 285000;
  let etapaAtual = "início";
  let terminou = false;
  const alarme = setTimeout(() => {
    if (terminou) return;
    registrarErroCache(empresa, `tempo esgotado (~${ALARME_MS / 1000}s) sem concluir — etapa em andamento: ${etapaAtual}`).catch(() => {});
  }, ALARME_MS);
  lib.definirPrazoOlist(inicioExecucao + PRAZO_OLIST_MS);

  try {
    if (seNecessario) {
      const st = await lerStatusCache(empresa);
      const ultimaOk = st?.ultima_atualizacao ? new Date(st.ultima_atualizacao).getTime() : 0;
      if (!st?.ultimo_erro && Date.now() - ultimaOk < JANELA_REPESCAGEM_MS) {
        return res.status(200).json({ ok: true, pulado: true, motivo: "coleta já concluída recentemente", ultimaAtualizacao: st.ultima_atualizacao });
      }
    }

    // Grava a tentativa (e limpa o erro anterior) ANTES de qualquer chamada à Olist —
    // mesmo padrão de estoque_sync_status/financeiro_sync_status, pra sempre ter um
    // rastro de "quando foi chamado pela última vez", mesmo que falhe logo na primeira
    // linha (ver CLAUDE.md "Falha silenciosa do cron diário").
    await marcarTentativaCache(empresa);

    const { tokenV2 } = getConfigEmpresa(empresa);
    const hoje = hojeBR();
    const dataInicial = somarDiasBR(hoje, -DIAS_JANELA_DIARIA);
    const dataFinal = hoje;

    const contagens = {};
    const erros = {};
    const duracoesSeg = {};

    if (etapa !== "revalidacao") {
      // Cada tipo é coletado E salvo dentro do seu próprio try/catch — até 2026-12-02 os
      // 5 eram coletados em sequência e só salvos no final, todos juntos: uma falha em
      // QUALQUER um (ex: rate-limit no meio da coleta de serviços) descartava os outros 4
      // que já tinham sido coletados com sucesso na mesma chamada.
      const tiposParaColetar = [
        ["produto", async () => anexarCodigoClienteSync(tokenV2, await coletarProdutosSync(tokenV2, dataInicial, dataFinal, await buscarCacheProdutoPorId(empresa, dataInicial, dataFinal), empresa))],
        ["aguia", async () => anexarCodigoClienteSync(tokenV2, await coletarPedidosMarcadosSync(tokenV2, MARCADOR_AGUIA, MARGEM_DIAS_AGUIA, dataInicial, dataFinal, "aguia", empresa))],
        ["devolucao", async () => anexarCodigoClienteSync(tokenV2, await coletarDevolucoesSync(tokenV2, dataInicial, dataFinal, empresa))],
        ["servico", async () => anexarCodigoClienteSync(tokenV2, await coletarServicosSync(tokenV2, dataInicial, dataFinal, empresa))],
        ["representacao", async () => anexarCodigoClienteSync(tokenV2, await coletarPedidosMarcadosSync(tokenV2, MARCADOR_REPRESENTACAO, MARGEM_DIAS_REPRESENTACAO, dataInicial, dataFinal, "representacao", empresa))],
      ];
      for (const [tipo, coletar] of tiposParaColetar) {
        etapaAtual = `coleta de ${tipo}`;
        const inicioTipo = Date.now();
        try {
          const linhas = await coletar();
          await salvarNoCache(empresa, tipo, dataInicial, dataFinal, linhas);
          contagens[tipo] = linhas.length;
        } catch (e) {
          erros[tipo] = e.message;
          if (e.parcial?.length) {
            try {
              await salvarNoCache(empresa, tipo, dataInicial, dataFinal, await anexarCodigoClienteSync(tokenV2, e.parcial), { semLimpeza: true });
              erros[tipo] += ` (gravadas ${e.parcial.length} notas coletadas até a falha; o resto fica pra próxima chamada)`;
            } catch (e2) { erros[tipo] += ` | falha ao gravar parcial: ${e2.message}`; }
          }
        }
        duracoesSeg[tipo] = Math.round((Date.now() - inicioTipo) / 1000);
      }
    }

    let dataInicialRevalidacao = null;
    let removidos = null;
    let revalidacaoPulada = false;
    if (etapa !== "coleta") {
      // Na chamada "tudo" (manual), a coleta pode ter consumido boa parte do tempo —
      // se sobrar pouco, pula a revalidação em vez de arriscar estourar o prazo.
      const TEMPO_MINIMO_REVALIDACAO_MS = 60000;
      if (PRAZO_OLIST_MS - (Date.now() - inicioExecucao) >= TEMPO_MINIMO_REVALIDACAO_MS) {
        etapaAtual = "revalidação";
        const inicioRev = Date.now();
        try {
          dataInicialRevalidacao = (await buscarDataMaisAntigaCache(empresa)) || somarDiasBR(hoje, -DIAS_JANELA_REVALIDACAO_FALLBACK);
          removidos = await revalidarCacheSync(tokenV2, empresa, dataInicialRevalidacao, dataFinal);
        } catch (e) {
          erros.revalidacao = e.message;
        }
        duracoesSeg.revalidacao = Math.round((Date.now() - inicioRev) / 1000);
      } else {
        revalidacaoPulada = true;
        erros.revalidacao = "pulada: a coleta consumiu o tempo desta chamada (roda de novo no próximo cron)";
      }
    }

    etapaAtual = "gravando resultado";
    if (Object.keys(erros).length) {
      await registrarErroCache(empresa, JSON.stringify(erros));
    }

    return res.status(200).json({
      ok: true,
      etapa,
      periodo: { dataInicial, dataFinal },
      contagens,
      duracoesSeg,
      duracaoTotalSeg: Math.round((Date.now() - inicioExecucao) / 1000),
      erros: Object.keys(erros).length ? erros : undefined,
      revalidacao: etapa === "coleta" ? undefined : revalidacaoPulada
        ? { pulada: true }
        : { periodo: { dataInicial: dataInicialRevalidacao, dataFinal }, removidos },
    });
  } catch (e) {
    try { await registrarErroCache(empresa, e.message); } catch (_) {}
    return res.status(500).json({ erro: e.message, stack: e.stack });
  } finally {
    terminou = true;
    clearTimeout(alarme);
    lib.definirPrazoOlist(null);
  }
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  const acao = req.query.acao;
  const { dataInicial, dataFinal } = req.query;
  const empresa = String(req.query.empresa || "rampa").toLowerCase();

  // Sync diário (cron) — nunca chamado pelo frontend, ver vercel.json.
  if (acao === "sync-diario") {
    return executarSyncDiario(req, res);
  }

  try {
    const tokenV2 = getConfigEmpresa(empresa).tokenV2;

    // ── AÇÃO: notas de venda (saída) no período, detalhadas por dia/vendedor ─
    if (acao === "vendas") {
      if (!dataInicial || !dataFinal) return res.status(400).json({ erro: "dataInicial e dataFinal obrigatórios" });
      const notas = await buscarTodasNotas(tokenV2, "S", dataInicial, dataFinal);
      const alteracoes = await buscarAlteracoes("produto", empresa);
      return res.status(200).json({
        notas: notas.map(n => {
          const alt = alteracoes[normalizarNumero(n.numero)];
          return {
            id: n.id,
            numero: n.numero,
            data: alt?.data_emissao ? formatarDataBR(alt.data_emissao) : n.data_emissao,
            vendedor: alt?.vendedor || n.nome_vendedor || "Sem vendedor",
            valor: parseFloat(n.valor || 0),
            clienteCnpj: n.cliente?.cpf_cnpj || null,
            clienteRazaoSocial: n.cliente?.nome || null,
          };
        }),
      });
    }

    // ── AÇÃO: verifica se a nota de venda é "vf-faturamento" (excluída) ──
    // Notas com marcador "vf-faturamento" são só a cobrança antecipada de uma
    // venda futura — a entrega de fato vem numa nota separada (vf-entrega).
    if (acao === "venda-detalhe") {
      const id = req.query.id;
      if (!id) return res.status(400).json({ erro: "id obrigatorio" });
      const nota = await buscarDetalheNotaFiscal(tokenV2, id);
      const excluir = temMarcador(nota, MARCADOR_VENDA_FUTURA_EXCLUIR) || naturezaProdutoExcluida(nota);
      return res.status(200).json({ excluir, numeroPedido: extrairNumeroPedido(nota) });
    }

    // ── AÇÃO: notas de entrada candidatas a devolução no período ─────
    if (acao === "entradas") {
      if (!dataInicial || !dataFinal) return res.status(400).json({ erro: "dataInicial e dataFinal obrigatórios" });
      const notas = await buscarTodasNotas(tokenV2, "E", dataInicial, dataFinal);
      return res.status(200).json({
        notas: notas.map(n => ({ id: n.id, numero: n.numero, valor: parseFloat(n.valor || 0) })),
      });
    }

    // ── AÇÃO: notas de serviço emitidas no período (lista bruta) ─────
    // A exclusão de "Serviço de apoio na área de vendas" é checada nota a nota
    // pelo frontend via acao=servico-detalhe, pra não fazer loop pesado aqui
    // dentro do serverless (timeout).
    if (acao === "servicos") {
      if (!dataInicial || !dataFinal) return res.status(400).json({ erro: "dataInicial e dataFinal obrigatórios" });
      const notas = await buscarTodasNotasServico(tokenV2, dataInicial, dataFinal);
      const alteracoes = await buscarAlteracoes("servico", empresa);
      return res.status(200).json({
        notas: notas.map(n => {
          const alt = alteracoes[normalizarNumero(n.numero)];
          return {
            id: n.id,
            numero: n.numero,
            data: n.data_emissao,
            vendedor: alt?.vendedor || n.nome_vendedor || "Sem vendedor",
            valor: parseFloat(n.valor || 0),
          };
        }),
      });
    }

    // ── AÇÃO: verifica se a nota de serviço é do tipo excluído do relatório ─
    if (acao === "servico-detalhe") {
      const id = req.query.id;
      if (!id) return res.status(400).json({ erro: "id obrigatorio" });
      const nota = await buscarDetalheNotaServico(tokenV2, id);
      const descricao = nota?.servico?.descricao || "";
      const excluir = DESCRICOES_SERVICO_EXCLUIDAS.some(d => descricao.toLowerCase().includes(d));
      return res.status(200).json({
        descricao, excluir,
        clienteCnpj: nota?.cliente?.cpf_cnpj || null,
        clienteRazaoSocial: nota?.cliente?.nome || null,
      });
    }

    // ── AÇÃO: pedidos de representação faturados no período (lista bruta) ─
    // Ainda precisa checar id_nota_fiscal (acao=representacao-detalhe) pra
    // garantir que não foi emitida NF nossa nesse meio tempo.
    if (acao === "representacao") {
      if (!dataInicial || !dataFinal) return res.status(400).json({ erro: "dataInicial e dataFinal obrigatórios" });
      const inicioBuscado = somarDiasBR(dataInicial, -MARGEM_DIAS_REPRESENTACAO);
      const fimBuscado = somarDiasBR(dataFinal, MARGEM_DIAS_REPRESENTACAO);
      const pedidos = await buscarTodosPedidos(tokenV2, "faturado", MARCADOR_REPRESENTACAO, inicioBuscado, fimBuscado);

      const inicioPeriodo = parseDataBR(dataInicial);
      const fimPeriodo = parseDataBR(dataFinal);
      const noPeriodo = pedidos.filter(p => {
        const dp = parseDataBR(p.data_prevista);
        return dp && dp >= inicioPeriodo && dp <= fimPeriodo;
      });

      const alteracoes = await buscarAlteracoes("representacao", empresa);
      return res.status(200).json({
        notas: noPeriodo.map(p => {
          const alt = alteracoes[normalizarNumero(p.numero)];
          return {
            id: p.id,
            numero: p.numero,
            data: alt?.data_emissao ? formatarDataBR(alt.data_emissao) : p.data_prevista,
            vendedor: alt?.vendedor || p.nome_vendedor || "Sem vendedor",
            valor: parseFloat(p.valor || 0),
          };
        }),
      });
    }

    // ── AÇÃO: verifica se o pedido de representação já tem NF nossa ──
    if (acao === "representacao-detalhe") {
      const id = req.query.id;
      if (!id) return res.status(400).json({ erro: "id obrigatorio" });
      const pedido = await buscarDetalhePedido(tokenV2, id);
      const temNotaFiscal = !!(pedido && Number(pedido.id_nota_fiscal) > 0);
      return res.status(200).json({
        temNotaFiscal,
        clienteCnpj: pedido?.cliente?.cpf_cnpj || null,
        clienteRazaoSocial: pedido?.cliente?.nome || null,
      });
    }

    // ── AÇÃO: pedidos "aguia" (faturados por outro CNPJ nosso) no período ──
    // Formato igual ao de "vendas" (numero/data/vendedor/valor) pra entrar
    // junto na grade por dia/vendedor, não como linha separada.
    if (acao === "aguia") {
      if (!dataInicial || !dataFinal) return res.status(400).json({ erro: "dataInicial e dataFinal obrigatórios" });
      const inicioBuscado = somarDiasBR(dataInicial, -MARGEM_DIAS_AGUIA);
      const fimBuscado = somarDiasBR(dataFinal, MARGEM_DIAS_AGUIA);
      const pedidos = await buscarTodosPedidos(tokenV2, "faturado", MARCADOR_AGUIA, inicioBuscado, fimBuscado);

      const inicioPeriodo = parseDataBR(dataInicial);
      const fimPeriodo = parseDataBR(dataFinal);
      const noPeriodo = pedidos.filter(p => {
        const dp = parseDataBR(p.data_prevista);
        return dp && dp >= inicioPeriodo && dp <= fimPeriodo;
      });

      const alteracoes = await buscarAlteracoes("aguia", empresa);
      return res.status(200).json({
        notas: noPeriodo.map(p => {
          const alt = alteracoes[normalizarNumero(p.numero)];
          return {
            id: p.id,
            numero: p.numero,
            data: alt?.data_emissao ? formatarDataBR(alt.data_emissao) : p.data_prevista,
            vendedor: alt?.vendedor || p.nome_vendedor || "Sem vendedor",
            valor: parseFloat(p.valor || 0),
          };
        }),
      });
    }

    // ── AÇÃO: verifica se o pedido "aguia" já tem NF nossa ───────────
    if (acao === "aguia-detalhe") {
      const id = req.query.id;
      if (!id) return res.status(400).json({ erro: "id obrigatorio" });
      const pedido = await buscarDetalhePedido(tokenV2, id);
      const temNotaFiscal = !!(pedido && Number(pedido.id_nota_fiscal) > 0);
      return res.status(200).json({
        temNotaFiscal,
        clienteCnpj: pedido?.cliente?.cpf_cnpj || null,
        clienteRazaoSocial: pedido?.cliente?.nome || null,
      });
    }

    // ── AÇÃO: detalhe de uma nota (pra checar a finalidade) ──────────
    if (acao === "nota") {
      const id = req.query.id;
      if (!id) return res.status(400).json({ erro: "id obrigatorio" });
      const nota = await buscarDetalheNotaFiscal(tokenV2, id);
      if (!nota) return res.status(200).json({ finalidade: null, valor: 0 });

      const ehDevolucao = FINALIDADES_DEVOLUCAO.includes(String(nota.finalidade));
      let vendedor = null;
      if (ehDevolucao) {
        const referencia = extrairReferenciaOrigem(nota.obs);
        if (referencia) {
          await sleep(400);
          vendedor = await buscarVendedorDaNotaOrigem(tokenV2, referencia);
        }
        const alteracoes = await buscarAlteracoes("devolucao", empresa);
        const alt = alteracoes[normalizarNumero(nota.numero)];
        if (alt?.vendedor) vendedor = alt.vendedor;
      }

      return res.status(200).json({
        finalidade: String(nota.finalidade ?? ""),
        data: nota.data_emissao,
        valor: parseFloat(nota.valor_nota || 0),
        ehDevolucao,
        vendedor,
        clienteCnpj: nota.cliente?.cpf_cnpj || null,
        clienteRazaoSocial: nota.cliente?.nome || null,
      });
    }

    // ── AÇÃO: lê o relatório já processado do cache (rápido, sem Olist) ──
    if (acao === "cache") {
      if (!dataInicial || !dataFinal) return res.status(400).json({ erro: "dataInicial e dataFinal obrigatórios" });
      const supaHost = SUPABASE_URL.replace("https://", "");
      const isoInicial = paraIso(dataInicial);
      const isoFinal = paraIso(dataFinal);

      // Período personalizado longo pode passar de 1.000 notas — lê tudo, em páginas.
      const [linhasBrutas, rStatus] = await Promise.all([
        lib.lerTodasLinhasSupabase(
          `/rest/v1/relatorio_cache?empresa=eq.${empresa}&data=gte.${isoInicial}&data=lte.${isoFinal}&select=*`),
        httpsRequest("GET", supaHost,
          `/rest/v1/relatorio_cache_status?empresa=eq.${empresa}&select=ultima_atualizacao,sincronizado_desde,ultima_tentativa_em,ultimo_erro`,
          null, supaHeaders),
      ]);
      const status = parseJSON(rStatus.text)?.[0] || {};

      // Reaplica as correções da tela de Alterações e o DE-PARA de responsável
      // por cima do cache — assim uma correção ou uma mudança no DE-PARA já
      // aparece na hora, sem esperar o próximo "Atualizar dados".
      const tiposPresentes = [...new Set((Array.isArray(linhasBrutas) ? linhasBrutas : []).map(l => l.tipo))];
      const mapaAlteracoesPorTipo = {};
      const [_, mapeamentoResponsavel] = await Promise.all([
        Promise.all(tiposPresentes.map(async tipo => { mapaAlteracoesPorTipo[tipo] = await buscarAlteracoes(tipo, empresa); })),
        buscarMapeamentoResponsavel(empresa),
      ]);

      // Nome fantasia (e código, quando a nota não trouxe) vem do espelho de
      // contatos no Supabase — sem nenhuma chamada à Olist.
      const contatosPorCnpj = await buscarContatosPorCnpj(supaHost, empresa,
        (Array.isArray(linhasBrutas) ? linhasBrutas : []).map(l => l.cliente_cnpj));

      const linhas = (Array.isArray(linhasBrutas) ? linhasBrutas : []).map(l => {
        const alt = mapaAlteracoesPorTipo[l.tipo]?.[normalizarNumero(l.numero_nota)];
        const vendedor = alt?.vendedor || l.vendedor;
        const contato = contatosPorCnpj.get(String(l.cliente_cnpj || "").replace(/\D/g, ""));
        return {
          ...l,
          vendedor,
          data: alt?.data_emissao || l.data,
          responsavel: resolverResponsavel(mapeamentoResponsavel, vendedor, l.tipo),
          cliente_codigo: l.cliente_codigo || contato?.codigo || null,
          cliente_fantasia: contato?.fantasia || null,
          // Sinaliza o que foi corrigido à mão na tela de Alterações, pra os
          // relatórios detalhados destacarem o campo.
          alterado_vendedor: !!alt?.vendedor,
          alterado_data: !!alt?.data_emissao,
          alteracao_obs: alt ? (alt.observacao || null) : null,
        };
      });

      return res.status(200).json({
        linhas,
        ultimaAtualizacao: status.ultima_atualizacao || null,
        ultimaTentativa: status.ultima_tentativa_em || null,
        ultimoErro: status.ultimo_erro || null,
        sincronizadoDesde: status.sincronizado_desde || null,
      });
    }

    // ── AÇÃO: grava no cache um lote já coletado pela tela ───────────
    if (acao === "cache-salvar" && req.method === "POST") {
      const corpo = typeof req.body === "string" ? parseJSON(req.body) : (req.body || {});
      const { tipo, dataInicial: di, dataFinal: df, linhas } = corpo;
      const empresaCorpo = String(corpo.empresa || "rampa").toLowerCase();
      if (!tipo || !di || !df || !Array.isArray(linhas)) {
        return res.status(400).json({ erro: "tipo, dataInicial, dataFinal e linhas são obrigatórios" });
      }
      await salvarNoCache(empresaCorpo, tipo, di, df, linhas);
      return res.status(200).json({ ok: true, salvos: linhas.length });
    }

    return res.status(400).json({
      erro: "acao invalida. Use: vendas, venda-detalhe, entradas, nota, servicos, servico-detalhe, representacao, representacao-detalhe, aguia, aguia-detalhe, cache, cache-salvar",
    });

  } catch (e) {
    return res.status(500).json({ erro: e.message, stack: e.stack });
  }
};
