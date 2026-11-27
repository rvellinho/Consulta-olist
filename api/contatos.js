// v5 — a busca/listagem (GET sem id) agora lê do espelho local `olist_contatos`
// em vez de bater na Olist V2 a cada busca (ver docs/plano-otimizacao-arquitetura.md,
// Fase 1). O detalhe (GET com id, usado pra abrir o cliente e ver o limite de
// crédito) continua ao vivo de propósito — é o dado mais sensível do app e
// pode mudar fora daqui. `?acao=sync-diario` (cron) mantém `olist_contatos` e
// `olist_vendedores` atualizados.
const https = require("https");
const { getConfigEmpresa } = require("./_lib/empresas");
const { getAccessToken } = require("./_lib/olist-auth");

const PACE_MS = 2000; // mesmo ritmo conservador (~30/min) usado no resto do projeto

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;

function post(hostname, path, body, headers) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname, path, method: "POST", headers }, (res) => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function get(hostname, path, headers) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname, path, method: "GET", headers }, (res) => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

const supabaseHeaders = {
  apikey: SUPABASE_KEY,
  Authorization: "Bearer " + SUPABASE_KEY,
  "Content-Type": "application/json",
};

async function buscarUsuario(login, senha) {
  const supaHost = SUPABASE_URL.replace("https://", "");
  const r = await get(supaHost,
    `/rest/v1/usuarios?login=eq.${encodeURIComponent(login)}&senha=eq.${encodeURIComponent(senha)}&ativo=eq.true&select=id,login,perfil,empresas`,
    supabaseHeaders
  );
  const data = parseJSON(r.text);
  return Array.isArray(data) && data.length > 0 ? data[0] : null;
}

function parseJSON(text) {
  try { return JSON.parse(text); } catch { return {}; }
}

function limparDoc(doc) {
  return String(doc || "").replace(/[.\-\/]/g, "");
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function supaHost() { return SUPABASE_URL.replace("https://", ""); }

// ── Sync diário (cron) — mantém olist_contatos e olist_vendedores atualizados ──
//
// contatos.pesquisa.php (V2) não tem filtro de "alterado desde" — a única
// forma de saber o que mudou é relistar tudo. Isso é aceitável aqui porque o
// catálogo de contatos ativos é pequeno o bastante (~8.600 na Rampa, ~1.200 na
// TF, medido em 2026-11-27) pra uma relistagem completa caber numa única
// chamada de função (maxDuration 300s, ritmo de 2s/página ⇒ ~3min pra Rampa).
// Se o catálogo crescer muito, vale revisitar pra um checkpoint por página.
async function sincronizarContatos(empresa) {
  const { tokenV2 } = getConfigEmpresa(empresa);
  let pagina = 1;
  let total = 0;
  while (true) {
    const params = new URLSearchParams({ token: tokenV2, situacao: "A", pagina: String(pagina), formato: "JSON" });
    const r = await post("api.tiny.com.br", "/api2/contatos.pesquisa.php", params.toString(), { "Content-Type": "application/x-www-form-urlencoded" });
    const data = parseJSON(r.text);
    const ret = data.retorno || {};
    if (ret.status === "Erro") {
      if (ret.codigo_erro === "6") break; // sem mais registros
      throw new Error(ret.erros?.[0]?.erro || "Erro desconhecido na pesquisa de contatos");
    }
    const lista = (ret.contatos || []).map(c => c.contato);
    if (!lista.length) break;

    const linhas = lista.map(c => ({
      id: Number(c.id), empresa,
      codigo: c.codigo || null, nome: c.nome || null, fantasia: c.fantasia || null,
      tipo_pessoa: c.tipo_pessoa || null, cpf_cnpj: c.cpf_cnpj || null, cpf_cnpj_limpo: limparDoc(c.cpf_cnpj) || null,
      endereco: c.endereco || null, numero: c.numero || null, complemento: c.complemento || null,
      bairro: c.bairro || null, cep: c.cep || null, cidade: c.cidade || null, uf: c.uf || null,
      email: c.email || null, fone: c.fone || null,
      id_vendedor: c.id_vendedor ? Number(c.id_vendedor) : null, nome_vendedor: c.nome_vendedor || null,
      situacao: c.situacao || null, data_criacao_olist: c.data_criacao || null,
      atualizado_em: new Date().toISOString(),
    }));
    await upsertContatos(linhas);
    total += linhas.length;

    const numeroPaginas = Number(ret.numero_paginas) || pagina;
    if (pagina >= numeroPaginas) break;
    pagina++;
    await sleep(PACE_MS);
  }
  return total;
}

async function upsertContatos(linhas) {
  const payload = JSON.stringify(linhas);
  const r = await post(supaHost(), "/rest/v1/olist_contatos?on_conflict=id,empresa", payload,
    { ...supabaseHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
  if (r.status >= 300) throw new Error(`upsert olist_contatos: HTTP ${r.status} - ${r.text.slice(0, 500)}`);
}

async function sincronizarVendedores(empresa) {
  const accessToken = await getAccessToken(empresa);
  const r = await get("api.tiny.com.br", "/public-api/v3/vendedores?limit=100&offset=0", { Authorization: "Bearer " + accessToken });
  const data = parseJSON(r.text);
  if (r.status !== 200 || !Array.isArray(data.itens)) {
    throw new Error(`vendedores: HTTP ${r.status} - ${r.text.slice(0, 300)}`);
  }
  const linhas = data.itens.map(v => ({
    id: Number(v.id), empresa, nome: v.contato?.nome || null, situacao: v.situacao || null,
    atualizado_em: new Date().toISOString(),
  }));
  if (linhas.length) {
    const payload = JSON.stringify(linhas);
    const ru = await post(supaHost(), "/rest/v1/olist_vendedores?on_conflict=id,empresa", payload,
      { ...supabaseHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
    if (ru.status >= 300) throw new Error(`upsert olist_vendedores: HTTP ${ru.status} - ${ru.text.slice(0, 500)}`);
  }
  return linhas.length;
}

async function marcarTentativaSync(empresa, entidade, erro) {
  const payload = JSON.stringify({
    empresa, entidade, ultima_tentativa_em: new Date().toISOString(), ultimo_erro: erro || null,
  });
  await post(supaHost(), "/rest/v1/olist_sync_status?on_conflict=empresa,entidade", payload,
    { ...supabaseHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
}

async function marcarConcluidoSync(empresa, entidade, totalSincronizado) {
  const payload = JSON.stringify({
    empresa, entidade, concluido_em: new Date().toISOString(), total_sincronizado: totalSincronizado, ultimo_erro: null,
  });
  await post(supaHost(), "/rest/v1/olist_sync_status?on_conflict=empresa,entidade", payload,
    { ...supabaseHeaders, "Content-Length": Buffer.byteLength(payload), Prefer: "resolution=merge-duplicates,return=minimal" });
}

async function executarSyncDiario(empresa) {
  for (const [entidade, fn] of [["contatos", sincronizarContatos], ["vendedores", sincronizarVendedores]]) {
    await marcarTentativaSync(empresa, entidade, null);
    const total = await fn(empresa);
    await marcarConcluidoSync(empresa, entidade, total);
  }
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  // Checagem do cron ANTES de qualquer curto-circuito por método/acao — mesmo
  // cuidado já documentado no CLAUDE.md ("Falha silenciosa do cron diário"):
  // o cron da Vercel sempre chega como GET, marcado com este header.
  const vercelCron = req.headers["x-vercel-cron-schedule"];
  if (vercelCron || req.query.acao === "sync-diario") {
    const empresa = String(req.query.empresa || "rampa").toLowerCase();
    try {
      await executarSyncDiario(empresa);
      return res.status(200).json({ ok: true, empresa });
    } catch (e) {
      await marcarTentativaSync(empresa, "contatos", e.message).catch(() => {});
      return res.status(500).json({ erro: e.message, empresa });
    }
  }

  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    // ── GET login ─────────────────────────────────────────────────────────
    if (req.method === "GET" && req.query.login) {
      const usuario = await buscarUsuario(req.query.login, req.query.senha);
      if (!usuario) return res.status(401).json({ erro: "Usuário ou senha incorretos" });
      return res.status(200).json({ usuario });
    }

    // ── GET lista — lê do espelho local (olist_contatos), não da Olist ──────
    if (req.method === "GET" && !req.query.id) {
      const empresa = String(req.query.empresa || "rampa").toLowerCase();
      const pagina = Number(req.query.pagina) || 1;
      const pesquisa = String(req.query.pesquisa || "").trim();
      const limit = 100;
      const offset = (pagina - 1) * limit;

      const somenteNumeros = pesquisa.replace(/[.\-\/\s]/g, "");
      const isCnpj = /^\d{11,14}$/.test(somenteNumeros);

      let filtro = `empresa=eq.${empresa}`;
      if (isCnpj) {
        filtro += `&cpf_cnpj_limpo=ilike.*${somenteNumeros}*`;
      } else if (pesquisa) {
        const termo = pesquisa.replace(/[,()]/g, " ");
        filtro += `&or=(nome.ilike.*${encodeURIComponent(termo)}*,fantasia.ilike.*${encodeURIComponent(termo)}*)`;
      }

      const r = await get(supaHost(),
        `/rest/v1/olist_contatos?${filtro}&order=nome.asc&limit=${limit}&offset=${offset}`,
        supabaseHeaders);
      if (r.status >= 300) throw new Error(`olist_contatos: HTTP ${r.status} - ${r.text.slice(0, 300)}`);
      const lista = parseJSON(r.text) || [];

      // Busca análises por CNPJ/CPF
      const chaves = lista.map(c => c.cpf_cnpj_limpo || String(c.id)).filter(Boolean);
      let analises = {};

      if (chaves.length > 0) {
        const ar = await get(supaHost(), "/rest/v1/analises_credito?cliente_id=in.(" + chaves.join(",") + ")&empresa=eq." + empresa, supabaseHeaders);
        const ad = parseJSON(ar.text);
        if (Array.isArray(ad)) ad.forEach(a => { analises[a.cliente_id] = a; });
      }

      return res.status(200).json({ itens: lista, analises });
    }

    // ── GET individual ────────────────────────────────────────────────────
    if (req.method === "GET" && req.query.id) {
      const { tokenV2 } = getConfigEmpresa(req.query.empresa);
      const params = new URLSearchParams({ token: tokenV2, id: req.query.id, formato: "JSON" });
      const r = await post("api.tiny.com.br", "/api2/contato.obter.php", params.toString(), { "Content-Type": "application/x-www-form-urlencoded" });
      const data = parseJSON(r.text);
      return res.status(200).json({ contato: (data.retorno && data.retorno.contato) ? data.retorno.contato : {} });
    }

    // GET /api/contatos?login=xxx&senha=yyy — autenticar usuário
    if (req.method === "GET" && req.query.login) {
      const usuario = await buscarUsuario(req.query.login, req.query.senha);
      if (!usuario) return res.status(401).json({ erro: "Usuário ou senha incorretos" });
      return res.status(200).json({ usuario });
    }

    return res.status(405).json({ erro: "Método não permitido" });

  } catch (e) {
    return res.status(500).json({ erro: e.message, stack: e.stack });
  }
};
