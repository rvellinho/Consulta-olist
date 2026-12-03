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
  buscarTodosPedidos, buscarDetalhePedido,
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

async function coletarProdutosSync(tokenV2, dataInicial, dataFinal) {
  const notas = await buscarTodasNotas(tokenV2, "S", dataInicial, dataFinal);
  const alteracoes = await buscarAlteracoes("produto");
  const resultado = [];
  for (const n of notas) {
    await sleep(PACE_MS);
    const detalhe = await buscarDetalheNotaFiscal(tokenV2, n.id);
    if (temMarcador(detalhe, MARCADOR_VENDA_FUTURA_EXCLUIR) || naturezaProdutoExcluida(detalhe)) continue;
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
      clienteCnpj: n.cliente?.cpf_cnpj || null,
      clienteRazaoSocial: n.cliente?.nome || null,
    });
  }
  return resultado;
}

async function coletarDevolucoesSync(tokenV2, dataInicial, dataFinal) {
  const entradas = await buscarTodasNotas(tokenV2, "E", dataInicial, dataFinal);
  const alteracoes = await buscarAlteracoes("devolucao");
  const resultado = [];
  for (const entrada of entradas) {
    await sleep(PACE_MS);
    const resp = await httpsRequest("POST", "api.tiny.com.br", "/api2/nota.fiscal.obter.php",
      new URLSearchParams({ token: tokenV2, id: String(entrada.id), formato: "JSON" }).toString(),
      { "Content-Type": "application/x-www-form-urlencoded" });
    const nota = parseJSON(resp.text).retorno?.nota_fiscal;
    if (!nota) continue;
    const ehDevolucao = FINALIDADES_DEVOLUCAO.includes(String(nota.finalidade));
    if (!ehDevolucao) continue;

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

async function coletarServicosSync(tokenV2, dataInicial, dataFinal) {
  const notas = await buscarTodasNotasServico(tokenV2, dataInicial, dataFinal);
  const alteracoes = await buscarAlteracoes("servico");
  const resultado = [];
  for (const n of notas) {
    await sleep(PACE_MS);
    const detalhe = await buscarDetalheNotaServico(tokenV2, n.id);
    const descricao = detalhe?.servico?.descricao || "";
    const excluido = DESCRICOES_SERVICO_EXCLUIDAS.some(d => descricao.toLowerCase().includes(d));
    if (excluido) continue;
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

async function coletarPedidosMarcadosSync(tokenV2, marcador, margemDias, dataInicial, dataFinal, tipoAlteracao) {
  const inicioBuscado = somarDiasBR(dataInicial, -margemDias);
  const fimBuscado = somarDiasBR(dataFinal, margemDias);
  const pedidos = await buscarTodosPedidos(tokenV2, "faturado", marcador, inicioBuscado, fimBuscado);

  const inicioPeriodo = parseDataBR(dataInicial);
  const fimPeriodo = parseDataBR(dataFinal);
  const noPeriodo = pedidos.filter(p => {
    const dp = parseDataBR(p.data_prevista);
    return dp && dp >= inicioPeriodo && dp <= fimPeriodo;
  });

  const alteracoes = await buscarAlteracoes(tipoAlteracao);
  const resultado = [];
  for (const p of noPeriodo) {
    await sleep(PACE_MS);
    const detalhe = await buscarDetalhePedido(tokenV2, p.id);
    const temNotaFiscal = !!(detalhe && Number(detalhe.id_nota_fiscal) > 0);
    if (temNotaFiscal) continue;
    const alt = alteracoes[normalizarNumero(p.numero)];
    resultado.push({
      numero: p.numero, id: p.id,
      data: alt?.data_emissao ? formatarDataBR(alt.data_emissao) : p.data_prevista,
      vendedor: alt?.vendedor || p.nome_vendedor || "Sem vendedor",
      valor: parseFloat(p.valor || 0),
      clienteCnpj: detalhe?.cliente?.cpf_cnpj || null,
      clienteRazaoSocial: detalhe?.cliente?.nome || null,
    });
  }
  return resultado;
}

async function anexarCodigoClienteSync(tokenV2, linhas) {
  for (const l of linhas) {
    if (!l.clienteCnpj) continue;
    const info = await buscarClientePorCnpj(tokenV2, l.clienteCnpj);
    if (info) l.clienteCodigo = info.codigo;
  }
  return linhas;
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
  try {
    // Grava a tentativa (e limpa o erro anterior) ANTES de qualquer chamada à Olist —
    // mesmo padrão de estoque_sync_status/financeiro_sync_status, pra sempre ter um
    // rastro de "quando foi chamado pela última vez", mesmo que falhe logo na primeira
    // linha (ver CLAUDE.md "Falha silenciosa do cron diário").
    await marcarTentativaCache(empresa);

    const { tokenV2 } = getConfigEmpresa(empresa);
    const hoje = hojeBR();
    const dataInicial = somarDiasBR(hoje, -DIAS_JANELA_DIARIA);
    const dataFinal = hoje;

    // Cada tipo é coletado E salvo dentro do seu próprio try/catch — até 2026-12-02 os
    // 5 eram coletados em sequência e só salvos no final, todos juntos: uma falha em
    // QUALQUER um (ex: rate-limit no meio da coleta de serviços) descartava os outros 4
    // que já tinham sido coletados com sucesso na mesma chamada. Achado ao vivo: a TF
    // ficou dias sem nenhum produto/serviço novo no cache por causa disso — uma falha
    // recorrente na coleta de serviços também apagava o progresso de produtos daquele
    // dia, todo santo dia, até alguém notar o buraco.
    const tiposParaColetar = [
      ["produto", async () => anexarCodigoClienteSync(tokenV2, await coletarProdutosSync(tokenV2, dataInicial, dataFinal))],
      ["aguia", async () => anexarCodigoClienteSync(tokenV2, await coletarPedidosMarcadosSync(tokenV2, MARCADOR_AGUIA, MARGEM_DIAS_AGUIA, dataInicial, dataFinal, "aguia"))],
      ["devolucao", async () => anexarCodigoClienteSync(tokenV2, await coletarDevolucoesSync(tokenV2, dataInicial, dataFinal))],
      ["servico", async () => anexarCodigoClienteSync(tokenV2, await coletarServicosSync(tokenV2, dataInicial, dataFinal))],
      ["representacao", async () => anexarCodigoClienteSync(tokenV2, await coletarPedidosMarcadosSync(tokenV2, MARCADOR_REPRESENTACAO, MARGEM_DIAS_REPRESENTACAO, dataInicial, dataFinal, "representacao"))],
    ];

    const contagens = {};
    const erros = {};
    for (const [tipo, coletar] of tiposParaColetar) {
      try {
        const linhas = await coletar();
        await salvarNoCache(empresa, tipo, dataInicial, dataFinal, linhas);
        contagens[tipo] = linhas.length;
      } catch (e) {
        erros[tipo] = e.message;
      }
    }

    // Guarda de orçamento: a coleta diária acima (volume da semana, fora do nosso controle)
    // pode sozinha consumir boa parte dos 300s da função (medido ao vivo 2026-12-01: ~177s
    // numa semana de volume normal) — sem essa checagem, a revalidação (listagem + catch-up)
    // entraria em cima disso e poderia estourar o maxDuration. Se sobrar pouco tempo, pula a
    // revalidação dessa vez (a próxima chamada do cron, mais tarde no mesmo dia ou amanhã,
    // tenta de novo — nunca é "perdida", só adiada) em vez de arriscar a função inteira ser
    // matada no meio.
    const ORCAMENTO_TOTAL_MS = 280000; // folga de 20s sob os 300s do maxDuration
    const TEMPO_MINIMO_REVALIDACAO_MS = 30000;
    const tempoRestante = ORCAMENTO_TOTAL_MS - (Date.now() - inicioExecucao);

    let dataInicialRevalidacao = null;
    let removidos = null;
    let revalidacaoPulada = false;
    if (tempoRestante >= TEMPO_MINIMO_REVALIDACAO_MS) {
      try {
        dataInicialRevalidacao = (await buscarDataMaisAntigaCache(empresa)) || somarDiasBR(hoje, -DIAS_JANELA_REVALIDACAO_FALLBACK);
        removidos = await revalidarCacheSync(tokenV2, empresa, dataInicialRevalidacao, dataFinal);
      } catch (e) {
        erros.revalidacao = e.message;
      }
    } else {
      revalidacaoPulada = true;
    }

    if (Object.keys(erros).length) {
      await registrarErroCache(empresa, JSON.stringify(erros));
    }

    return res.status(200).json({
      ok: true,
      periodo: { dataInicial, dataFinal },
      contagens,
      erros: Object.keys(erros).length ? erros : undefined,
      revalidacao: revalidacaoPulada
        ? { pulada: true, motivo: "coleta diária consumiu o orçamento de tempo desta chamada" }
        : { periodo: { dataInicial: dataInicialRevalidacao, dataFinal }, removidos },
    });
  } catch (e) {
    try { await registrarErroCache(empresa, e.message); } catch (_) {}
    return res.status(500).json({ erro: e.message, stack: e.stack });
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
      const alteracoes = await buscarAlteracoes("produto");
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
      return res.status(200).json({ excluir });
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
      const alteracoes = await buscarAlteracoes("servico");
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

      const alteracoes = await buscarAlteracoes("representacao");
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

      const alteracoes = await buscarAlteracoes("aguia");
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
        const alteracoes = await buscarAlteracoes("devolucao");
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

      const [rLinhas, rStatus] = await Promise.all([
        httpsRequest("GET", supaHost,
          `/rest/v1/relatorio_cache?empresa=eq.${empresa}&data=gte.${isoInicial}&data=lte.${isoFinal}&select=*`,
          null, supaHeaders),
        httpsRequest("GET", supaHost,
          `/rest/v1/relatorio_cache_status?empresa=eq.${empresa}&select=ultima_atualizacao,sincronizado_desde`,
          null, supaHeaders),
      ]);
      const linhasBrutas = parseJSON(rLinhas.text);
      const status = parseJSON(rStatus.text)?.[0] || {};

      // Reaplica as correções da tela de Alterações e o DE-PARA de responsável
      // por cima do cache — assim uma correção ou uma mudança no DE-PARA já
      // aparece na hora, sem esperar o próximo "Atualizar dados".
      const tiposPresentes = [...new Set((Array.isArray(linhasBrutas) ? linhasBrutas : []).map(l => l.tipo))];
      const mapaAlteracoesPorTipo = {};
      const [_, mapeamentoResponsavel] = await Promise.all([
        Promise.all(tiposPresentes.map(async tipo => { mapaAlteracoesPorTipo[tipo] = await buscarAlteracoes(tipo); })),
        buscarMapeamentoResponsavel(),
      ]);

      const linhas = (Array.isArray(linhasBrutas) ? linhasBrutas : []).map(l => {
        const alt = mapaAlteracoesPorTipo[l.tipo]?.[normalizarNumero(l.numero_nota)];
        const vendedor = alt?.vendedor || l.vendedor;
        return {
          ...l,
          vendedor,
          data: alt?.data_emissao || l.data,
          responsavel: resolverResponsavel(mapeamentoResponsavel, vendedor, l.tipo),
        };
      });

      return res.status(200).json({
        linhas,
        ultimaAtualizacao: status.ultima_atualizacao || null,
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
