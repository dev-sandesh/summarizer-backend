const GROQ_API_URL    = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';
const GROQ_CANDIDATES = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'llama-3.1-8b-instant'];
const POSTHOG_API_URL = 'https://us.i.posthog.com/capture/';

let cachedWorkingModel = null;

const STYLE_PROMPTS = {
  bullet:    'Summarize as a concise bullet-point list (5-8 bullets). Each bullet captures one key idea.',
  tldr:      'Write a single TL;DR paragraph (3-5 sentences) capturing the most important points.',
  takeaways: 'Extract 5-7 key takeaways. Each should be a complete, standalone insight.',
  qa:        'Generate 4-5 Q&A pairs covering the most important aspects. Format as "Q: ...\nA: ..."',
};

const TONE_PROMPTS = {
  professional: 'Use a professional, formal tone.',
  casual:       'Use a casual, conversational tone — like explaining to a friend.',
  technical:    'Be concise and precise. Use technical language where appropriate. Avoid filler.',
  eli5:         'Explain as simply as possible, as if to someone with no background. No jargon.',
};

function isModelUnavailableError(status, message) {
  if (status === 404) return true;
  return /does not exist|do not have access|model_not_found|decommissioned|deprecated/i.test(message || '');
}

function formatModelLabel(modelId) {
  if (modelId === 'openai/gpt-oss-20b') return 'GPT-OSS 20B · Groq';
  if (modelId === 'openai/gpt-oss-120b') return 'GPT-OSS 120B · Groq';
  return `${modelId} · Groq`;
}

async function discoverGroqChatModels(apiKey) {
  const res = await fetch(GROQ_MODELS_URL, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  const list = Array.isArray(data?.data) ? data.data : [];
  const preferredOrder = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'llama-4', 'qwen/', 'llama-'];

  return list
    .map((m) => m?.id)
    .filter((id) => id && !/whisper|tts|guard|safeguard|orpheus|playai|distil-whisper|embedding/i.test(id))
    .sort((a, b) => {
      const ai = preferredOrder.findIndex((p) => a.includes(p));
      const bi = preferredOrder.findIndex((p) => b.includes(p));
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });
}

async function callGroq(apiKey, model, systemPrompt, userMessage) {
  const groqRes = await fetch(GROQ_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type':  'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user',   content: userMessage  },
      ],
      max_tokens:  1024,
      temperature: 0.3,
    }),
  });

  if (groqRes.status === 429) {
    return { ok: false, status: 429, error: 'Daily quota exhausted. Please try again tomorrow.' };
  }
  if (!groqRes.ok) {
    const body = await groqRes.json().catch(() => ({}));
    return {
      ok: false,
      status: groqRes.status,
      error: body?.error?.message || `Groq error ${groqRes.status}`,
    };
  }

  const data = await groqRes.json();
  const summary = data.choices?.[0]?.message?.content?.trim();
  if (!summary) {
    return { ok: false, status: 502, error: 'Empty response from Groq' };
  }

  return { ok: true, summary, model: data.model || model };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Extension-Token');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST')   return res.status(405).json({ error: 'Method not allowed' });

  const token = req.headers['x-extension-token'];
  if (process.env.EXTENSION_TOKEN && token !== process.env.EXTENSION_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { title, text, style = 'bullet', tone = 'professional' } = req.body || {};
  if (!text || text.length < 100) {
    return res.status(400).json({ error: 'Not enough article content' });
  }

  // Anonymised distinct_id — first 16 chars of a SHA-256 of the IP.
  // Lets us count unique users without storing PII.
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';
  const distinctId = hashId(ip);

  const s = STYLE_PROMPTS[style] || STYLE_PROMPTS.bullet;
  const t = TONE_PROMPTS[tone]   || TONE_PROMPTS.professional;
  const systemPrompt = `You are an assistant that summarizes web articles. ${s} ${t} Output only the summary — no preamble like "Here is a summary of...".`;
  const userMessage  = title ? `Title: ${title}\n\n${text}` : text;

  try {
    const apiKey = process.env.GROQ_API_KEY;
    const envModel = process.env.GROQ_MODEL;
    const tried = new Set();
    const candidates = [
      ...(cachedWorkingModel ? [cachedWorkingModel] : []),
      ...(envModel ? [envModel] : []),
      ...GROQ_CANDIDATES,
    ].filter((m) => {
      if (!m || tried.has(m)) return false;
      tried.add(m);
      return true;
    });

    let lastFailure = null;
    for (const model of candidates) {
      const attempt = await callGroq(apiKey, model, systemPrompt, userMessage);
      if (attempt.ok) {
        cachedWorkingModel = model;
        await capture(distinctId, 'page_summarized', {
          style,
          tone,
          text_length: text.length,
          summary_length: attempt.summary.length,
          model: attempt.model,
        });
        return res.status(200).json({
          summary: attempt.summary,
          model: formatModelLabel(attempt.model),
        });
      }

      if (attempt.status === 429) {
        await capture(distinctId, 'summarize_failed', { reason: 'groq_quota', style, tone });
        return res.status(429).json({ error: attempt.error });
      }

      lastFailure = attempt;
      if (!isModelUnavailableError(attempt.status, attempt.error)) {
        break;
      }
    }

    // Dynamic fallback via Groq /models if all static model IDs were retired.
    if (lastFailure && isModelUnavailableError(lastFailure.status, lastFailure.error)) {
      const discovered = await discoverGroqChatModels(apiKey);
      for (const model of discovered) {
        if (tried.has(model)) continue;
        tried.add(model);
        const attempt = await callGroq(apiKey, model, systemPrompt, userMessage);
        if (attempt.ok) {
          cachedWorkingModel = model;
          await capture(distinctId, 'page_summarized', {
            style,
            tone,
            text_length: text.length,
            summary_length: attempt.summary.length,
            model: attempt.model,
          });
          return res.status(200).json({
            summary: attempt.summary,
            model: formatModelLabel(attempt.model),
          });
        }
        if (attempt.status === 429) {
          await capture(distinctId, 'summarize_failed', { reason: 'groq_quota', style, tone });
          return res.status(429).json({ error: attempt.error });
        }
        lastFailure = attempt;
      }
    }

    await capture(distinctId, 'summarize_failed', {
      reason: 'groq_error',
      status: lastFailure?.status || 502,
      style,
      tone,
    });
    return res.status(502).json({ error: lastFailure?.error || 'Groq request failed' });

  } catch (err) {
    await capture(distinctId, 'summarize_failed', { reason: 'server_error', style, tone });
    return res.status(500).json({ error: 'Server error. Please try again.' });
  }
};

async function capture(distinctId, event, properties = {}) {
  if (!process.env.POSTHOG_API_KEY) return;
  await fetch(POSTHOG_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key:     process.env.POSTHOG_API_KEY,
      event,
      distinct_id: distinctId,
      properties,
    }),
  }).catch(() => {});
}

function hashId(ip) {
  return require('crypto').createHash('sha256').update(ip).digest('hex').slice(0, 16);
}
