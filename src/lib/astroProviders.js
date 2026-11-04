// The AI behind Astro. Two providers, one shape, so the assistant code does not care which is used.
//
// Choose with ASTRO_PROVIDER=openai|gemini, or just set a key: OPENAI_API_KEY wins over GEMINI_API_KEY.
//
// A provider turns Astro's neutral conversation into its own API format and back:
//   convo: [{ role: 'user', text }, { role: 'assistant', text, calls, raw }, { role: 'tool', results: [{ id, name, response }] }]
//   generate({ system, convo, tools }) -> { text, calls: [{ id, name, args }], raw }
// Errors carry .upstream (HTTP status), .timeout, or .quota so the caller can show a clear message.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TIMEOUT_MS = 18_000;

// Retries a busy or slow service, then moves to the fallback models. A refused key is not retried.
async function withFallbacks(models, attempt, label) {
  const plan = models.flatMap((m, i) => (i === 0 ? [m, m] : [m]));
  let last;
  for (let i = 0; i < plan.length; i += 1) {
    try {
      return await attempt(plan[i]);
    } catch (err) {
      last = err;
      console.error(`Astro attempt failed (${label} ${plan[i]}):`, err.message);
      const retryable = err.timeout || [500, 502, 503, 504].includes(err.upstream);
      const modelProblem = [400, 404].includes(err.upstream);
      if (!retryable && !modelProblem) break;
      if (retryable && plan[i + 1] === plan[i]) await sleep(900);
    }
  }
  throw last;
}

// ── Google Gemini ────────────────────────────────────────────────────────────────────────────
const GEMINI_DEFAULT = 'gemini-3.8-flash';

async function geminiAttempt(model, body) {
  let res;
  try {
    res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (cause) {
    const err = new Error(`Gemini (${model}) did not answer: ${cause && cause.message}`); err.timeout = true; throw err;
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    const err = new Error(`Gemini ${res.status} (${model}): ${detail.slice(0, 300)}`); err.upstream = res.status; throw err;
  }
  return res.json();
}

function geminiTransport(body) {
  const primary = process.env.GEMINI_MODEL || GEMINI_DEFAULT;
  const fallbacks = (process.env.GEMINI_FALLBACK_MODELS || 'gemini-flash-latest').split(',').map((m) => m.trim()).filter((m) => m && m !== primary);
  return withFallbacks([primary, ...fallbacks], (model) => geminiAttempt(model, body), 'gemini');
}

function geminiProvider(transport) {
  return {
    name: 'Google Gemini',
    async generate({ system, convo, tools }) {
      const contents = convo.map((m) => {
        if (m.role === 'user') return { role: 'user', parts: [{ text: m.text }] };
        if (m.role === 'assistant') {
          // A turn written by another provider has no raw Gemini content: rebuild it, tool calls included.
          if (m.raw) return m.raw;
          const parts = [...(m.text ? [{ text: m.text }] : []), ...(m.calls || []).map((c) => ({ functionCall: { name: c.name, args: c.args || {} } }))];
          return { role: 'model', parts: parts.length ? parts : [{ text: ' ' }] };
        }
        return { role: 'user', parts: m.results.map((r) => ({ functionResponse: { name: r.name, response: r.response } })) };
      });
      const data = await (transport || geminiTransport)({
        systemInstruction: { parts: [{ text: system }] },
        contents,
        tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, ...(Object.keys(t.params).length ? { parameters: { type: 'OBJECT', properties: t.params, ...(t.required?.length ? { required: t.required } : {}) } } : {}) })) }],
        generationConfig: { temperature: 0.4, maxOutputTokens: 1500 },
      });
      const content = data?.candidates?.[0]?.content;
      const parts = content?.parts || [];
      const calls = parts.filter((p) => p.functionCall).map((p, i) => ({ id: `${p.functionCall.name}-${i}`, name: p.functionCall.name, args: p.functionCall.args || {} }));
      return { text: parts.map((p) => p.text || '').join('').trim(), calls, raw: content };
    },
  };
}

// ── OpenAI ───────────────────────────────────────────────────────────────────────────────────
const OPENAI_DEFAULT = 'gpt-4o-mini';

async function openaiAttempt(model, body) {
  let res;
  try {
    res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: JSON.stringify({ ...body, model }), signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (cause) {
    const err = new Error(`OpenAI (${model}) did not answer: ${cause && cause.message}`); err.timeout = true; throw err;
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    const err = new Error(`OpenAI ${res.status} (${model}): ${detail.slice(0, 300)}`);
    err.upstream = res.status;
    if (/insufficient_quota|billing/i.test(detail)) err.quota = true;
    throw err;
  }
  return res.json();
}

function openaiTransport(body) {
  const primary = process.env.OPENAI_MODEL || OPENAI_DEFAULT;
  const fallbacks = (process.env.OPENAI_FALLBACK_MODELS || '').split(',').map((m) => m.trim()).filter((m) => m && m !== primary);
  return withFallbacks([primary, ...fallbacks], (model) => openaiAttempt(model, body), 'openai');
}

// Gemini writes parameter types in capitals; OpenAI wants JSON Schema in lower case.
const lowerTypes = (schema) => {
  if (Array.isArray(schema)) return schema.map(lowerTypes);
  if (schema && typeof schema === 'object') return Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, k === 'type' && typeof v === 'string' ? v.toLowerCase() : lowerTypes(v)]));
  return schema;
};

function openaiProvider(transport) {
  return {
    name: 'OpenAI',
    async generate({ system, convo, tools }) {
      const messages = [{ role: 'system', content: system }];
      for (const m of convo) {
        if (m.role === 'user') messages.push({ role: 'user', content: m.text });
        else if (m.role === 'assistant') {
          messages.push({ role: 'assistant', content: m.text || null, ...(m.calls?.length ? { tool_calls: m.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args || {}) } })) } : {}) });
        } else for (const r of m.results) messages.push({ role: 'tool', tool_call_id: r.id, content: JSON.stringify(r.response).slice(0, 12_000) });
      }
      const data = await (transport || openaiTransport)({
        messages,
        tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: { type: 'object', properties: lowerTypes(t.params), ...(t.required?.length ? { required: t.required } : {}) } } })),
      });
      const message = data?.choices?.[0]?.message || {};
      const calls = (message.tool_calls || []).map((c) => {
        let args = {};
        try { args = JSON.parse(c.function?.arguments || '{}'); } catch { /* the model sent broken JSON: treat as no arguments */ }
        return { id: c.id, name: c.function?.name, args };
      });
      return { text: String(message.content || '').trim(), calls, raw: null };
    },
  };
}

// Tries each provider in order. If the first is down, out of credit or refusing, the next one answers,
// so a farmer never sees an outage that the other service could have covered.
function chain(list) {
  if (list.length === 1) return list[0];
  return {
    name: list[0].name,
    async generate(args) {
      let last;
      for (const p of list) {
        try {
          return await p.generate(args);
        } catch (err) {
          err.providerName = p.name;
          last = err;
          console.error(`Astro: ${p.name} failed, ${p === list[list.length - 1] ? 'no more providers' : 'trying the next one'}:`, err.message);
        }
      }
      throw last;
    },
  };
}

// Which provider to use, or null if none is set up. OpenAI is the main one and Gemini the fallback
// (swap them with ASTRO_PROVIDER=gemini). Tests inject pretend transports.
function pickProvider({ gemini, openai } = {}) {
  const make = {
    openai: () => (openai ? openaiProvider(openai) : process.env.OPENAI_API_KEY ? openaiProvider() : null),
    gemini: () => (gemini ? geminiProvider(gemini) : process.env.GEMINI_API_KEY ? geminiProvider() : null),
  };
  const order = String(process.env.ASTRO_PROVIDER || '').toLowerCase() === 'gemini' ? ['gemini', 'openai'] : ['openai', 'gemini'];
  const list = order.map((k) => make[k]()).filter(Boolean);
  return list.length ? chain(list) : null;
}

module.exports = { pickProvider };
