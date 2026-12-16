import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const MAX_BODY = 32 * 1024;
const MAX_ATTEMPTS = 3;
const WINDOW_MS = 60_000;
const RATE_LIMIT = 12;
const requests = new Map();

const json = (res, status, data) => {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(JSON.stringify(data));
};

function rateLimited(ip) {
  const now = Date.now();
  const recent = (requests.get(ip) || []).filter(t => now - t < WINDOW_MS);
  if (recent.length >= RATE_LIMIT) return true;
  recent.push(now);
  requests.set(ip, recent);
  return false;
}

async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (Buffer.byteLength(raw) > MAX_BODY) throw new Error("Pedido demasiado grande.");
  }
  return JSON.parse(raw || "{}");
}

async function callModel(messages, maxTokens = 700) {
  const apiKey = process.env.AI_API_KEY;
  if (!apiKey) throw new Error("AI_API_KEY não configurada no ambiente.");
  const base = (process.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  const model = process.env.AI_MODEL || "gpt-4o-mini";
  const response = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      "authorization": `Bearer ${apiKey}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({ model, messages, temperature: 0.2, max_tokens: maxTokens })
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error(`Fornecedor IA respondeu HTTP ${response.status}: ${detail}`);
  }
  const data = await response.json();
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("Resposta vazia do fornecedor IA.");
  return content.trim();
}

function parseJson(text) {
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  return JSON.parse(cleaned);
}

async function chief(task) {
  const raw = await callModel([
    { role: "system", content: "És a IA Chefe. Decompõe o pedido numa tarefa JSON concisa. Responde APENAS JSON válido com as chaves goal, requirements (array), output_format, acceptance_criteria (array). Não inventes requisitos." },
    { role: "user", content: task }
  ], 350);
  const plan = parseJson(raw);
  if (!plan || typeof plan.goal !== "string" || !Array.isArray(plan.requirements) || !Array.isArray(plan.acceptance_criteria)) {
    throw new Error("A IA Chefe produziu um plano JSON inválido.");
  }
  return plan;
}

async function specialist(plan, previous = "", feedback = "") {
  return callModel([
    { role: "system", content: "És a IA Especialista. Produz apenas o artefacto pedido, sem introduções nem explicações. Cumpre o plano. Não afirmes que executaste testes que não executaste." },
    { role: "user", content: JSON.stringify({ plan, previous_result: previous || null, fiscal_feedback: feedback || null }) }
  ], 1800);
}

async function inspector(plan, result) {
  const raw = await callModel([
    { role: "system", content: `És a IA Fiscal. Avalia o resultado de forma rigorosa. Só aceita se cumprir pelo menos 70% dos critérios. Responde APENAS JSON válido: {"accepted":boolean,"score":number,"reason":"string","fixes":["string"]}. A pontuação deve ser um número entre 0 e 100.` },
    { role: "user", content: JSON.stringify({ criteria: plan.acceptance_criteria, requested_goal: plan.goal, candidate: result }) }
  ], 300);
  const verdict = parseJson(raw);
  if (typeof verdict.accepted !== "boolean" || typeof verdict.score !== "number" || !Number.isFinite(verdict.score) || verdict.score < 0 || verdict.score > 100) {
    throw new Error("A IA Fiscal produziu uma avaliação inválida.");
  }
  const accepted = verdict.accepted && verdict.score >= 70;
  return {
    ...verdict,
    accepted,
    reason: accepted ? verdict.reason : (verdict.score < 70 ? `Rejeitado: pontuação de ${verdict.score}/100, abaixo dos 70 necessários. ${verdict.reason || ""}`.trim() : verdict.reason)
  };
}

async function runMegazord(task) {
  let plan;
  let planningFallback = false;
  const errors = [];
  try {
    plan = await chief(task);
  } catch (error) {
    planningFallback = true;
    errors.push({ stage: "chefe", message: error.message });
    plan = {
      goal: task,
      requirements: ["Cumprir o pedido do utilizador com uma solução simples e funcional."],
      output_format: "artefacto solicitado",
      acceptance_criteria: ["Resultado não vazio", "Resultado relacionado com o pedido", "Sem conteúdo perigoso ou manifestamente incorreto"]
    };
  }

  let candidate = "";
  let verdict = null;
  let attempts = 0;
  let feedback = "";
  let fiscalError = "";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    attempts = attempt;
    try {
      candidate = await specialist(plan, candidate, feedback);
    } catch (error) {
      errors.push({ stage: "especialista", attempt, message: error.message });
      feedback = `Falha na tentativa ${attempt}: ${error.message}. Tenta produzir uma versão válida.`;
      continue;
    }

    try {
      verdict = await inspector(plan, candidate);
      if (verdict.accepted) {
        return { status: "accepted", plan, result: candidate, verdict, attempts, fallback: planningFallback, errors };
      }
      feedback = verdict.fixes?.join("\n") || verdict.reason || "Corrige os problemas críticos.";
    } catch (error) {
      fiscalError = error.message;
      errors.push({ stage: "fiscal", attempt, message: error.message });
      feedback = `A Fiscal falhou: ${error.message}. Revê e melhora o resultado.`;
    }
  }

  if (candidate.trim()) {
    return {
      status: "review-required",
      plan,
      result: candidate,
      verdict: verdict || { accepted: false, score: 0, reason: `A Fiscal não conseguiu validar o resultado: ${fiscalError || "erro desconhecido"}`, fixes: [] },
      attempts,
      fallback: planningFallback,
      errors
    };
  }

  return {
    status: "error",
    plan,
    result: "",
    verdict: { accepted: false, score: 0, reason: "Não foi possível gerar um resultado. Nenhum fallback foi aprovado.", fixes: [] },
    attempts,
    fallback: true,
    errors
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (req.method === "GET" && url.pathname === "/healthz") {
    return json(res, 200, { ok: true, service: "megazord", maxAttempts: MAX_ATTEMPTS, aiConfigured: Boolean(process.env.AI_API_KEY) });
  }
  if (req.method === "GET" && url.pathname === "/") {
    try {
      const html = await readFile(path.join(ROOT, "public", "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff" });
      return res.end(html);
    } catch {
      return json(res, 500, { error: "Frontend não encontrado." });
    }
  }
  if (req.method === "POST" && url.pathname === "/api/run") {
    const ip = req.socket.remoteAddress || "unknown";
    if (rateLimited(ip)) return json(res, 429, { error: "Limite temporário atingido. Tenta novamente dentro de um minuto." });
    try {
      const body = await readBody(req);
      const task = typeof body.task === "string" ? body.task.trim() : "";
      if (!task) return json(res, 400, { error: "O campo task é obrigatório." });
      if (task.length > 12_000) return json(res, 400, { error: "O pedido excede 12.000 caracteres." });
      if (!process.env.AI_API_KEY) return json(res, 503, { error: "Configura AI_API_KEY nas Environment Variables do Render." });
      return json(res, 200, await runMegazord(task));
    } catch (error) {
      const status = error instanceof SyntaxError ? 400 : 502;
      return json(res, status, { error: error.message || "Erro interno." });
    }
  }
  return json(res, 404, { error: "Rota não encontrada." });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Megazord online na porta ${PORT}`);
});
