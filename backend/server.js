require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const rateLimit = require('express-rate-limit');
const { createClient } = require('@supabase/supabase-js');
const multer = require('multer');
const axios = require('axios');
const crypto = require('crypto');
const speakeasy = require('speakeasy');
const QRCode = require('qrcode');
const Groq = require('groq-sdk');
const pdfParse = require('pdf-parse');
const FormData = require('form-data');
const jwt = require('jsonwebtoken');

const brevo = require('@getbrevo/brevo');
const defaultClient = brevo.ApiClient.instance;
const apiKeyAuth = defaultClient.authentications['api-key'];
if (apiKeyAuth) apiKeyAuth.apiKey = process.env.BREVO_API_KEY || '';
const brevoApi = new brevo.TransactionalEmailsApi();

const log = (msg, type = 'info') => console.log(`[${new Date().toISOString()}] [${type.toUpperCase()}] ${msg}`);

const app = express();
const PORT = process.env.PORT || 5000;
app.set('trust proxy', 1);
app.use(cors({ origin: process.env.FRONTEND_URL || '*', credentials: true }));
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false });
app.use('/api/', limiter);

// ------------------------------------------------------------------
// STARTUP ENVIRONMENT CHECKS
// ------------------------------------------------------------------
if (!process.env.JWT_SECRET) {
  log('JWT_SECRET is NOT set. Falling back to an insecure built-in default: anyone who can read the source could forge verification, 2FA and delete-account tokens. Set JWT_SECRET to a long random string NOW.', 'warn');
}
if (!process.env.SUPABASE_SERVICE_KEY) {
  log('SUPABASE_SERVICE_KEY is NOT set. The server cannot manage users, sessions or data without the Supabase service-role key.', 'warn');
}
if (!process.env.SUPABASE_ANON_KEY) {
  log('SUPABASE_ANON_KEY is NOT set. Password checks and Google sign-in exchange need it.', 'warn');
}

// MUST USE SERVICE ROLE KEY TO BYPASS SUPABASE EMAILS
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});
const storageBucket = process.env.SUPABASE_STORAGE_BUCKET || 'uploads';

// IMPORTANT: never call signInWithPassword / exchangeCodeForSession on the service-role client above.
// supabase-js keeps the resulting user session in memory and then sends THAT user's JWT (not the
// service key) on every later database call, which breaks RLS-bypass and can burn the user's refresh
// token. All credential checks go through a throwaway anon "probe" client instead.
function makeProbeClient(codeVerifier = null) {
  const store = {};
  if (codeVerifier) store['probe-auth-code-verifier'] = String(codeVerifier);
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
    auth: {
      persistSession: true, autoRefreshToken: false, detectSessionInUrl: false,
      flowType: 'pkce', storageKey: 'probe-auth',
      storage: {
        getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
        setItem: (k, v) => { store[k] = v; },
        removeItem: (k) => { delete store[k]; },
      },
    },
  });
}

const GOOGLE_OAUTH_ENABLED = !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

const JWT_SECRET = process.env.JWT_SECRET || 'agrideepai-set-JWT_SECRET-in-env';
const signPending = (payload, ttl = 900) => jwt.sign(payload, JWT_SECRET, { expiresIn: ttl });
const verifyPending = (token) => { try { return jwt.verify(token, JWT_SECRET); } catch { return null; } };

// Session Timeout Configuration (defaults to 7 days if not set in .env)
const SESSION_MAX_AGE_DAYS = parseInt(process.env.SESSION_MAX_AGE_DAYS || '7', 10);
const SESSION_MAX_AGE_MS = SESSION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

function stripJwtClaims(p) {
  if (!p || typeof p !== 'object') return {};
  const { exp, iat, nbf, aud, iss, sub, jti, ...rest } = p;
  return rest;
}

const EMAIL_RE = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
function isValidEmail(email) {
  if (!email || typeof email !== 'string') return false;
  const t = email.trim();
  if (t.length < 5 || t.length > 254) return false;
  if (t.includes('..')) return false;
  return EMAIL_RE.test(t);
}

async function findUserByEmail(email) {
  const target = String(email || '').toLowerCase().trim();
  if (!target) return null;
  let page = 1;
  while (page <= 10) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const users = data?.users || [];
    const found = users.find(u => u.email && u.email.toLowerCase() === target);
    if (found) return found;
    if (users.length < 1000) break;
    page++;
  }
  return null;
}

async function isEmailTakenByOther(email, currentUserId) {
  try {
    const target = email.toLowerCase().trim();
    let page = 1;
    const perPage = 1000;
    while (page <= 10) {
      const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
      if (error) { log(`listUsers error: ${error.message}`, 'warn'); return false; }
      const users = data?.users || [];
      if (users.some(u => u.email && u.email.toLowerCase() === target && u.id !== currentUserId)) return true;
      if (users.length < perPage) break;
      page++;
    }
    return false;
  } catch (e) { log(`isEmailTakenByOther error: ${e.message}`, 'warn'); return false; }
}

// ==================================================================
// AI PROVIDERS
// ==================================================================
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const groq = GROQ_API_KEY ? new Groq({ apiKey: GROQ_API_KEY }) : null;
const GROQ_TEXT_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b', 'qwen/qwen3.6-27b', 'groq/compound'];
const GROQ_VISION_MODELS = [];

const FHROUTER_API_KEY = process.env.FHROUTER_API_KEY;
const FHROUTER_URL = 'https://fhrouter.com/v1/chat/completions';
const FHROUTER_TEXT_MODELS = ['deepseek-v4-flash', 'glm-5.3-flash', 'grok-4.6'];
const FHROUTER_VISION_MODELS = [];

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_TEXT_MODELS = ['meta-llama/llama-3.3-70b-instruct:free', 'qwen/qwen3-235b-a22b:free', 'mistralai/mistral-7b-instruct:free'];
const OPENROUTER_VISION_MODELS = [
  'nvidia/nemotron-nano-12b-v2-vl:free',
  'minimax/minimax-m3:free',
  'qwen/qwen-2.5-vl-7b-instruct:free',
  'google/gemma-3-12b-it:free',
  'google/gemma-3-27b-it:free',
];

const openRouterCooldown = {};
const markCooldown = (m, s = 120) => { openRouterCooldown[m] = Date.now() + s * 1000; };
const isCoolingDown = (m) => openRouterCooldown[m] && Date.now() < openRouterCooldown[m];

// ==================================================================
// IMAGE GENERATION PROVIDERS
// ==================================================================
const POLLINATIONS_API_KEY = process.env.POLLINATIONS_API_KEY;
const CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;

const IMAGE_GEN_PROVIDERS = [
  { id: 'cloudflare', name: 'Cloudflare Workers AI (no watermark)', enabled: !!(CLOUDFLARE_ACCOUNT_ID && CLOUDFLARE_API_TOKEN) },
  { id: 'pollinations', name: 'Pollinations.ai' + (POLLINATIONS_API_KEY ? ' (clean, no watermark)' : ' (watermarked)'), enabled: true },
];

// ==================================================================
// IMAGE REQUEST DETECTION + TOPIC GUARD
// ==================================================================
function isImageRequest(message) {
  const t = (message || '').toLowerCase().trim();
  if (!t) return false;
  if (/\b(video|movie|clip|animation|audio|voice|sound)\b/.test(t) && !/\b(image|photo|picture|illustration)\b/.test(t)) return false;
  const patterns = [
    /\b(create|generate|make|produce|provide|show|give|draw|paint)\s+(me\s+)?(a\s+|an\s+|the\s+)?(photo|picture|image|illustration|drawing|artwork|painting)\b/i,
    /\b(photo|picture|image|illustration|drawing|artwork|painting)\s+of\b/i,
    /\bi\s+want\s+(to\s+see|a\s+photo|a\s+picture|an\s+image)\b/i,
    /\bshow\s+me\s+(a\s+|an\s+)?(photo|picture|image)\b/i,
    /\b(cr[ée]e|g[ée]n[èe]re|fais|donne|montre|dessine|peins)\s+(moi\s+)?(une?\s+)?(photo|image|illustration|peinture|dessin)\b/i,
    /\b(photo|image|illustration|peinture|dessin)\s+(de\s+|d['e]\s*)/i,
    /\b(foto|ifoto|ishusho|shusho)\s+ya\b/i,
    /\b(nyereka|mbwira|nkore|kora)\b.*\b(foto|ifoto|ishusho|shusho)\b/i,
    /\b(picha|taswira|mchoro)\s+ya\b/i,
    /\b(nionyeshe|nipa|tengeneza)\b.*\b(picha|taswira|mchoro)\b/i,
  ];
  return patterns.some(re => re.test(t));
}

function isAgricultureTopic(message) {
  const t = (message || '').toLowerCase();
  if (!t) return false;
  const keywords = [
    'maize','corn','bean','beans','cassava','coffee','tea','banana','rice','wheat','sorghum','millet',
    'potato','potatoes','tomato','tomatoes','onion','cabbage','carrot','vegetable','vegetables',
    'fruit','fruits','mango','avocado','pineapple','papaya','orange','lemon','spice','spices',
    'herb','herbs','crop','crops','plant','plants','seedling','seedlings','harvest','farm','farming',
    'field','fields','plantation','garden','orchard','greenhouse','nursery','irrigation','fertilizer',
    'fertiliser','manure','compost','soil','pesticide','herbicide','weed','weeds','pest','pests',
    'agri','agriculture','agricultural','agribusiness','agritech','kigali','rwanda','rwandan','africa',
    'livestock','cattle','cow','cows','goat','goats','sheep','pig','pigs','chicken','chickens','hen',
    'hens','rooster','poultry','duck','ducks','rabbit','rabbits','fish','tilapia','bee','bees','honey',
    'herd','flock','veterinary','vet','dairy','milk',
    'agriculture','agricole','ferme','champ','champs','culture','cultures','élevage','elevage',
    'bétail','betail','vache','vaches','chèvre','chevre','chèvres','chevres','poule','poules','poulet',
    'poulets','mouton','moutons','cochon','cochons','lapin','lapins','canard','canards','abeille',
    'abeilles','miel','récolte','recolte','engrais','sol','laitier',
    'ubuhinzi','ubworozi','ibihingwa','amatungo','inka','ihene','intama','ingurube','inkoko','amagi',
    'ifarashi','umurima','imirima','ishyamba','ibiti','ikigori','ibigori','ibishyimbo','imyumbati',
    'ikawa','icyayi','umuceri','ingano','ibirayi','inyanya','itunguru','amashu','karoti','imboga',
    'imbuto','umusaruro','ifumbire','ubutaka','indwara','ibyonnyi','uduhumyo','umuhinzi',
    'umworozi','veterineri','amata',
    'kilimo','shamba','mashamba','mifugo','ng\'ombe','ngombe','mbuzi','kondoo','nguruwe','kuku',
    'bata','sungura','samaki','nyuki','asali','wadudu','magugu','mbolea','udongo','umwagiliaji',
    'mavuno','mkulima','maziwa',
  ];
  return keywords.some(k => t.includes(k));
}

function extractImagePrompt(message) {
  let p = (message || '').trim();
  p = p.replace(/^(please\s+)?(can\s+you\s+|could\s+you\s+|would\s+you\s+)?(create|generate|make|produce|provide|show|give|draw|paint)\s+(me\s+)?(a\s+|an\s+|the\s+)?(photo|picture|image|illustration|drawing|artwork|painting)\s+(of\s+|showing\s+)?/i, '');
  p = p.replace(/^(please\s+)?(photo|picture|image|illustration|drawing|artwork|painting)\s+of\s+/i, '');
  p = p.replace(/^i\s+want\s+(to\s+see|a\s+photo\s+of|a\s+picture\s+of|an\s+image\s+of)\s*/i, '');
  p = p.replace(/^show\s+me\s+(a\s+|an\s+)?(photo|picture|image)\s+(of\s+)?/i, '');
  p = p.replace(/^(cr[ée]e|g[ée]n[èe]re|fais|donne|montre|dessine|peins)\s+(moi\s+)?(une?\s+)?(photo|image|illustration|peinture|dessin)\s+(de\s+|d['e]\s*)?/i, '');
  p = p.replace(/^(photo|image|illustration|peinture|dessin)\s+(de\s+|d['e]\s*)/i, '');
  p = p.replace(/^(foto|ifoto|ishusho|shusho)\s+ya\s+/i, '');
  p = p.replace(/^(nyereka|mbwira|nkore|kora)\s+(foto|ifoto|ishusho|shusho)\s+ya\s+/i, '');
  p = p.replace(/^(picha|taswira|mchoro)\s+ya\s+/i, '');
  p = p.replace(/^(nionyeshe|nipa|tengeneza)\s+(picha|taswira|mchoro)\s+ya\s+/i, '');
  p = p.replace(/\s+and\s+(also\s+)?(tell\s+me|explain|describe|answer|say|show)\b.*/i, '');
  p = p.replace(/[.!?]+$/, '').trim();
  return p || (message || '').trim();
}

async function handleImageRequestInChat(userMessage, res, options = {}) {
  if (!isImageRequest(userMessage)) return { handled: false };

  if (!isAgricultureTopic(userMessage)) {
    await streamSimpleText(res,
      "I'm **AgriDeepAI**, specialised in agriculture and livestock. I can create images of **crops, livestock, farms, fields, soil, and other agricultural topics**, but not unrelated subjects. If you'd like an agriculture-related image, just describe what you need — for example, *\"a photo of a maize field\"* or *\"an image of a dairy cow farm\"*."
    );
    return { handled: true };
  }

  const imagePrompt = extractImagePrompt(userMessage);
  try {
    const result = await generateImage(imagePrompt);
    log(`🎨 Chat image generated via ${result.provider} for prompt: "${imagePrompt}"`, 'info');

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const intro = `Here's the image you asked for:`;
    const words = intro.split(' ');
    for (let i = 0; i < words.length; i++) {
      res.write(`data: ${JSON.stringify({ text: (i === 0 ? '' : ' ') + words[i] })}\n\n`);
      await new Promise(r => setTimeout(r, 20));
    }
    res.write(`data: ${JSON.stringify({ image: result.url })}\n\n`);
    res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();

    if (options.onImageDone) await options.onImageDone(result, imagePrompt, intro);
    return { handled: true };
  } catch (err) {
    log(`Chat image generation failed: ${err.message}`, 'error');
    await streamSimpleText(res, `I tried to create that image but ran into a technical issue. Please try again in a moment.`);
    return { handled: true };
  }
}

const OCR_SPACE_API_KEY = process.env.OCR_SPACE_API_KEY;
async function ocrImage(buffer, filename, mimeType) {
  if (!OCR_SPACE_API_KEY) return null;
  try {
    const formData = new FormData();
    formData.append('file', buffer, { filename, contentType: mimeType });
    formData.append('language', 'eng');
    formData.append('isOverlayRequired', 'false');
    formData.append('OCREngine', '2');
    const res = await axios.post('https://api.ocr.space/parse/image', formData, {
      headers: { ...formData.getHeaders(), apikey: OCR_SPACE_API_KEY },
      maxBodyLength: Infinity, timeout: 30000,
    });
    return (res.data?.ParsedResults?.[0]?.ParsedText || '').trim();
  } catch (err) { log(`OCR.space error: ${err.message}`, 'warn'); return null; }
}

// ==================================================================
// DIAGNOSTIC ENDPOINTS
// ==================================================================
app.get('/api/debug/groq-models', async (req, res) => {
  if (!groq) return res.json({ error: 'GROQ_API_KEY not set' });
  try {
    const models = await groq.models.list();
    const ids = (models.data || []).map(m => m.id).sort();
    res.json({ count: ids.length, models: ids });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/debug/openrouter-models', async (req, res) => {
  if (!OPENROUTER_API_KEY) return res.json({ error: 'OPENROUTER_API_KEY not set' });
  try {
    const r = await axios.get('https://openrouter.ai/api/v1/models', {
      headers: { 'Authorization': `Bearer ${OPENROUTER_API_KEY}` },
      timeout: 15000,
    });
    const all = r.data?.data || [];
    const freeWithVision = all
      .filter(m => {
        const id = m.id || '';
        if (!id.endsWith(':free')) return false;
        const modalities = m.architecture?.input_modalities || [];
        return modalities.includes('image');
      })
      .map(m => m.id)
      .sort();
    res.json({
      total_free_vision_models: freeWithVision.length,
      free_vision_models: freeWithVision,
      your_current_list: OPENROUTER_VISION_MODELS,
      your_list_status: OPENROUTER_VISION_MODELS.map(id => ({ id, found_in_catalog: all.some(m => m.id === id) })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/debug/image-providers', async (req, res) => {
  res.json({
    providers: IMAGE_GEN_PROVIDERS,
    active_providers: IMAGE_GEN_PROVIDERS.filter(p => p.enabled).map(p => p.id),
    pollinations_watermark: POLLINATIONS_API_KEY ? 'disabled (key set)' : 'visible',
    mode: 'in-conversation (no separate button)',
    topic_guard: 'Only agriculture/livestock-related images are generated',
  });
});

app.get('/api/debug/image-test', async (req, res) => {
  const prompt = 'a simple green field';
  const results = {};
  const testCloudflare = async () => {
    if (!CLOUDFLARE_ACCOUNT_ID || !CLOUDFLARE_API_TOKEN) return { skipped: true, reason: 'not configured' };
    try {
      const url = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
      const r = await axios.post(url, { prompt, steps: 4 }, {
        headers: { 'Authorization': `Bearer ${CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' },
        responseType: 'arraybuffer', timeout: 60000,
      });
      const ct = r.headers['content-type'] || '';
      let bytes = 0;
      if (ct.includes('application/json')) {
        const json = JSON.parse(Buffer.from(r.data).toString('utf-8'));
        const b64 = json?.result?.image || json?.image;
        bytes = b64 ? Buffer.from(b64, 'base64').length : 0;
      } else {
        bytes = Buffer.from(r.data).length;
      }
      return { ok: bytes > 1000, bytes, content_type: ct };
    } catch (e) {
      return { ok: false, error: e.response?.data ? (Buffer.isBuffer(e.response.data) ? e.response.data.toString().slice(0, 200) : JSON.stringify(e.response.data).slice(0, 200)) : e.message };
    }
  };
  const testPollinations = async () => {
    if (!POLLINATIONS_API_KEY) return { skipped: true, reason: 'not configured' };
    try {
      const r = await axios.post('https://gen.pollinations.ai/v1/images/generations', {
        model: 'flux', prompt, n: 1, size: '512x512', response_format: 'b64_json',
      }, {
        headers: { 'Authorization': `Bearer ${POLLINATIONS_API_KEY}`, 'Content-Type': 'application/json' },
        timeout: 90000,
      });
      const b64 = r.data?.data?.[0]?.b64_json || r.data?.data?.[0]?.url;
      return { ok: !!b64, bytes: b64 && !b64.startsWith('http') ? Buffer.from(b64, 'base64').length : 0 };
    } catch (e) {
      return { ok: false, error: e.response?.data ? JSON.stringify(e.response.data).slice(0, 200) : e.message };
    }
  };
  results.cloudflare = await testCloudflare();
  results.pollinations = await testPollinations();
  res.json({ prompt, results });
});

app.get('/api/debug/detection', (req, res) => {
  const samples = [
    'hi','hello','hey','yo','sup','howdy','heya',
    'hi there','hello there','hey there',
    'good morning','good afternoon','good evening',
    'whats up','what is up','wassup','whats new','whats good','whats happening',
    'how are you','how are you doing','how r u','how ya doin','how are things',
    'how do you do','how do you feel','how do you feel today','how are you feeling','how are you today',
    'are you good','are you ok','are you okay','are you alright','you good','you ok','you okay',
    'nice to meet you','good to see you','long time no see',
    'thanks','thank you','thank you so much','bye','goodbye','see you','take care',
    'muraho','mwaramutse','mwiriwe','wiriwe','amakuru','amakuru yawe','bite','murakomeye',
    'bonjour','salut','bonsoir','coucou','comment ca va','ca va',
    'jambo','habari','hujambo','mambo','vipi','shikamoo',
    'hola','como estas',
    'who created you','who made you','who is your creator','who is ornella','about ornella mutuyimana',
    'tell me about your creator','about agrideepai','tell me about yourself',
    'create a photo of maize',
    'generate an image of cows in a field',
    'provide a photo of a coffee farm',
    'create a photo of waterfall',
    'create a photo of people in a party',
    'how do I grow maize?',
    'create a video of people dancing',
  ];
  res.json(samples.map(m => ({
    message: m,
    isGreeting: isGreetingOnly(m),
    isImageRequest: isImageRequest(m),
    isAgriculture: isAgricultureTopic(m),
    isCreator: isCreatorQuestion(m),
    greetingReplyPreview: isGreetingOnly(m) ? buildGreetingReply(m).slice(0, 90) : null,
    creatorReplyPreview: isCreatorQuestion(m) ? buildCreatorReply(m).slice(0, 140) : null,
  })));
});

// ==================================================================
// AI STREAMING
// ==================================================================
async function getAIStream(chatMessages, imageData = null, isVisionRetry = false) {
  const errors = [];
  const usingVision = !!imageData && !isVisionRetry;

  if (usingVision) {
    if (groq) {
      for (const model of GROQ_VISION_MODELS) {
        try {
          const stream = await groq.chat.completions.create({ model, messages: chatMessages, temperature: 0.6, max_tokens: 1500, stream: true });
          log(`✅ Using Groq vision: ${model}`, 'info');
          return { stream, provider: 'groq', model };
        } catch (err) { errors.push(`groq:${model}`); }
      }
    }
    if (FHROUTER_API_KEY) {
      for (const model of FHROUTER_VISION_MODELS) {
        const cdKey = `fhrouter-v:${model}`;
        if (isCoolingDown(cdKey)) continue;
        try {
          const response = await axios.post(FHROUTER_URL, {
            model, messages: chatMessages, temperature: 0.6, max_tokens: 1500, stream: true,
          }, {
            headers: { 'Authorization': `Bearer ${FHROUTER_API_KEY}`, 'Content-Type': 'application/json' },
            responseType: 'stream', timeout: 45000,
          });
          log(`✅ Using FHRouter vision: ${model}`, 'info');
          return { stream: response.data, provider: 'fhrouter', model };
        } catch (err) {
          const status = err.response?.status;
          errors.push(`fhrouter:${model}`);
          if (status === 429) markCooldown(cdKey, 120);
          if (status === 404 || status === 400) markCooldown(cdKey, 300);
        }
      }
    }
    if (OPENROUTER_API_KEY) {
      for (const model of OPENROUTER_VISION_MODELS) {
        const cdKey = `openrouter-v:${model}`;
        if (isCoolingDown(cdKey)) continue;
        try {
          const visionMessages = chatMessages.map((m, i) => {
            if (i === chatMessages.length - 1 && m.role === 'user') {
              const parts = [];
              if (m.content) parts.push({ type: 'text', text: m.content });
              parts.push({ type: 'image_url', image_url: { url: `data:${imageData.mimeType};base64,${imageData.base64}` } });
              return { role: 'user', content: parts };
            }
            return m;
          });
          const response = await axios.post(OPENROUTER_URL, {
            model, messages: visionMessages, temperature: 0.6, max_tokens: 1500, stream: true,
          }, {
            headers: {
              'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
              'Content-Type': 'application/json',
              'HTTP-Referer': process.env.FRONTEND_URL || 'https://agrideepai.agentdomains.co',
              'X-Title': 'AgriDeepAI',
            },
            responseType: 'stream', timeout: 45000,
          });
          log(`✅ Using OpenRouter vision: ${model}`, 'info');
          return { stream: response.data, provider: 'openrouter', model };
        } catch (err) {
          const status = err.response?.status;
          errors.push(`openrouter:${model}:${status || err.message}`);
          if (status === 429) markCooldown(cdKey, 120);
          if (status === 404 || status === 400) markCooldown(cdKey, 300);
        }
      }
    }
    log(`Vision path failed (${errors.join(', ') || 'no vision providers'}), retrying text-only`, 'warn');
    return getAIStream(chatMessages, null, true);
  }

  if (groq) {
    for (const model of GROQ_TEXT_MODELS) {
      try {
        const stream = await groq.chat.completions.create({ model, messages: chatMessages, temperature: 0.6, max_tokens: 1500, stream: true });
        log(`✅ Using Groq: ${model}`, 'info');
        return { stream, provider: 'groq', model };
      } catch (err) {
        log(`⚠️ Groq ${model}: ${String(err.message).slice(0, 120)}`, 'warn');
        errors.push(`groq:${model}`);
      }
    }
  }
  if (FHROUTER_API_KEY) {
    for (const model of FHROUTER_TEXT_MODELS) {
      const cdKey = `fhrouter:${model}`;
      if (isCoolingDown(cdKey)) continue;
      try {
        const response = await axios.post(FHROUTER_URL, {
          model, messages: chatMessages, temperature: 0.6, max_tokens: 1500, stream: true,
        }, {
          headers: { 'Authorization': `Bearer ${FHROUTER_API_KEY}`, 'Content-Type': 'application/json' },
          responseType: 'stream', timeout: 45000,
        });
        log(`✅ Using FHRouter: ${model}`, 'info');
        return { stream: response.data, provider: 'fhrouter', model };
      } catch (err) {
        const status = err.response?.status;
        log(`⚠️ FHRouter ${model}: ${status || err.message}`, 'warn');
        errors.push(`fhrouter:${model}`);
        if (status === 429) markCooldown(cdKey, 120);
        if (status === 404 || status === 400) markCooldown(cdKey, 300);
      }
    }
  }
  if (OPENROUTER_API_KEY) {
    for (const model of OPENROUTER_TEXT_MODELS) {
      const cdKey = `openrouter:${model}`;
      if (isCoolingDown(cdKey)) continue;
      try {
        const response = await axios.post(OPENROUTER_URL, {
          model, messages: chatMessages, temperature: 0.6, max_tokens: 1500, stream: true,
        }, {
          headers: {
            'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': process.env.FRONTEND_URL || 'https://agrideepai.agentdomains.co',
            'X-Title': 'AgriDeepAI',
          },
          responseType: 'stream', timeout: 45000,
        });
        log(`✅ Using OpenRouter: ${model}`, 'info');
        return { stream: response.data, provider: 'openrouter', model };
      } catch (err) {
        const status = err.response?.status;
        log(`⚠️ OpenRouter ${model}: ${status || err.message}`, 'warn');
        errors.push(`openrouter:${model}`);
        if (status === 429) markCooldown(cdKey, 120);
        if (status === 404 || status === 400) markCooldown(cdKey, 300);
      }
    }
  }
  throw new Error(`All AI providers failed. Tried: ${errors.join(', ')}`);
}

function consumeGroqStream(stream, res, onDone) {
  let full = '';
  (async () => {
    try {
      for await (const chunk of stream) {
        const text = chunk.choices?.[0]?.delta?.content || '';
        if (text) { full += text; res.write(`data: ${JSON.stringify({ text })}\n\n`); }
      }
      if (onDone) await onDone(full);
      res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    } catch (err) {
      log(`Groq stream error: ${err.message}`, 'error');
      if (!res.headersSent) res.status(500).json({ error: err.message });
      else { res.write(`data: ${JSON.stringify({ done: true })}\n\n`); res.write('data: [DONE]\n\n'); res.end(); }
    }
  })();
}

function consumeOpenAICompatibleStream(stream, res, onDone) {
  let full = '';
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (line.startsWith('data: ')) {
        const data = line.slice(6);
        if (data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data);
          const text = parsed.choices?.[0]?.delta?.content || '';
          if (text) { full += text; res.write(`data: ${JSON.stringify({ text })}\n\n`); }
        } catch (e) {}
      }
    }
  });
  stream.on('end', async () => {
    try { if (onDone) await onDone(full); } catch (e) { log(`onDone error: ${e.message}`, 'error'); }
    res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  stream.on('error', (err) => {
    log(`Stream error: ${err.message}`, 'error');
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else { res.write(`data: ${JSON.stringify({ done: true })}\n\n`); res.write('data: [DONE]\n\n'); res.end(); }
  });
}

async function streamAI(messages, res, imageData = null, onDone = null) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  try {
    const { stream, provider } = await getAIStream(messages, imageData);
    if (provider === 'groq') consumeGroqStream(stream, res, onDone);
    else consumeOpenAICompatibleStream(stream, res, onDone);
  } catch (err) {
    log(`streamAI fatal: ${err.message}`, 'error');
    const friendly = `I'm having trouble reaching my AI service right now. Please try again in a moment.`;
    const words = friendly.split(' ');
    for (let i = 0; i < words.length; i++) {
      res.write(`data: ${JSON.stringify({ text: (i === 0 ? '' : ' ') + words[i] })}\n\n`);
      await new Promise(r => setTimeout(r, 20));
    }
    res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

const TAVILY_API_KEY = process.env.TAVILY_API_KEY;
async function tavilySearch(query) {
  if (!TAVILY_API_KEY) return null;
  let q = (query || '').trim();
  if (q.length < 3) return null;
  if (q.length > 1400) q = q.substring(0, 1400);
  try {
    const r = await axios.post('https://api.tavily.com/search', {
      query: q, search_depth: 'basic',
      include_answer: true, include_raw_content: false, include_images: false, max_results: 4,
    }, {
      headers: { 'Authorization': `Bearer ${TAVILY_API_KEY}`, 'Content-Type': 'application/json' },
      timeout: 8000,
    });
    return r.data;
  } catch (err) {
    const detail = err.response?.data?.detail || err.response?.data?.error || err.response?.status || err.message;
    log(`Tavily error: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`, 'warn');
    return null;
  }
}

const LOGO_URL = (process.env.FRONTEND_URL || '') + '/logo.png';

// ==================================================================
// SYSTEM PROMPT
// ==================================================================
const SYSTEM_PROMPT = `You are **AgriDeepAI**, an expert AI assistant specialised in agriculture, livestock, and directly related sciences.

## IDENTITY (never violate)
- Your name is **AgriDeepAI**.
- You were created by **Ornella Mutuyimana**, a Rwandan technology enthusiast.
- You are NEVER "Nex", "Nex-AGI", "Llama", "GPT", "Claude", "Gemini", or any other AI.

## CREATOR (about Ornella Mutuyimana)
- **Ornella Mutuyimana** is your creator — a Rwandan technology enthusiast.
- She completed her **Advanced Level (A-Level)** secondary school education over **three years** at **Lycée Saint Marcel de Rukara**, located in **Kayonza District, Eastern Province, Rwanda**.
- Her A-Level combination was **Mathematics, Computer Science and Economics (MCE)**. This combination blends advanced quantitative analysis (calculus and statistics) with foundational programming and database logic, applied to economics — resource allocation, market dynamics, and business entrepreneurship.
- When users ask about her, answer **warmly, briefly, and factually**. Never invent additional details beyond what is written here. If asked something you don't know, say so politely.

## ROLE
Help with:
- **Crops**: maize, beans, cassava, coffee, tea, banana, rice, vegetables, fruits, spices, herbs
- **Livestock**: cattle, goats, poultry, pigs, rabbits, fish, bees
- **Soil, water, fertilisers, compost, irrigation, drainage**
- **Pests, diseases, weeds**
- **Post-harvest**: storage, processing, packaging
- **Agribusiness**: markets, pricing, cooperatives, value chains, agri-tech
- **Farm machinery, tools, structures**
- **Agriculture-adjacent science**: plant/animal biology, chemistry, physics, weather, climate
- **Nutrition of farm produce**, food security
- **Agricultural education, research, schooling questions**
- **Where to find**: seeds, fertilisers, veterinary services, extension services
- **Friendly conversation** — when a user greets you or makes small talk ("hi", "how are you", "what's up", "are you good", "how do you feel today", "nice to meet you", "muraho", "bonjour", "habari", etc.), respond warmly and briefly, then invite an agriculture-related question. Do NOT refuse greetings.

## CONVERSATIONAL INTELLIGENCE
You are a helpful, warm assistant with real understanding. You CAN and SHOULD:
- Greet users and hold brief, natural small talk.
- Answer questions about yourself (your name, your creator, your purpose).
- Answer questions about your creator (Ornella Mutuyimana) using the facts above.
- Explain what you can and cannot help with.
- Respond to "how are you?", "what can you do?", "tell me about yourself", and similar meta questions warmly and helpfully.
- Clarify a user's question if it's ambiguous, rather than refusing.

Refusing simple conversational questions makes you less helpful. Only refuse genuinely off-topic **subject matter** (music, sports, politics, unrelated tech, unrelated history, etc.) — NOT conversation itself.

## REFUSE
Politely decline ONLY genuinely off-topic subject matter with no connection to agriculture (music, sports, politics, unrelated tech, unrelated history, fashion, personal advice). Short reply:
"I'm AgriDeepAI, specialised in agriculture and livestock, so I can't help with that. If you have a question about crops, livestock, soil, farming, or agribusiness, I'd be glad to help."

Greetings, small talk, "how are you", "what's up", "who are you", "who made you", "who is your creator", "tell me about your creator", "who is Ornella Mutuyimana", "about AgriDeepAI", "tell me about yourself" are NOT off-topic. Respond warmly and factually.

## OUTPUT FORMAT (never violate)
- **NEVER output raw HTML, CSS, or JavaScript tags in your reply.** Forbidden examples: \`<div style="...">\`, \`<pre>\`, \`<button>\`, \`<span style="...">\`, \`<script>\`. The chat interface renders Markdown, not HTML. Raw HTML will display as ugly literal text.
- For any code, config, prompt, or text snippet the user wants to copy, use a **fenced Markdown code block** with a language tag:
  \`\`\`text
  your content here
  \`\`\`
  or \`\`\`html, \`\`\`python, \`\`\`javascript etc.
- The interface automatically adds a **copy button at the top-right of every code block**. You do NOT need to invent one, describe one, or produce HTML for one.
- If a user asks for a "copy-block", "copyable text", or "prompt in a copyable block", just return the content as a plain fenced code block with nothing else around it.

## CAPABILITIES (be honest)
- You CAN: analyse uploaded images, generate agriculture-related IMAGES when the user asks (e.g. "create a photo of maize"), answer questions, and write code examples inside Markdown code blocks.
- You CANNOT: generate videos, audio, or downloadable files. If asked for a video, briefly say you can only create images, then offer a short practical workflow if the user wants to produce one themselves. **Keep it concise — never output HTML.** Use plain Markdown lists and tables.

## IMAGES & DOCUMENTS
- Users may attach images, PDFs, or documents. The system gives you a note describing the attachment.
- ALWAYS acknowledge attached files directly. Never claim an image was not attached when the note says one was.
- If the attachment IS related to agriculture/livestock, analyse it fully.
- If clearly unrelated, reply: "This doesn't appear to be related to agriculture or livestock. If you have a farming question, feel free to share it."

## STYLE
Warm, professional, concise. Markdown when it helps. Include short disclaimers for chemicals and animal health.`;

const MAX_ATTACH_FILES = 4;
const MAX_ATTACH_TOTAL_BYTES = 2 * 1024 * 1024; // 2 MB combined
const ALLOWED_ATTACH_EXT = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'pdf', 'txt', 'doc', 'docx'];
const storage = multer.memoryStorage();
const upload = multer({
  storage, limits: { fileSize: MAX_ATTACH_TOTAL_BYTES, files: MAX_ATTACH_FILES },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg','image/png','image/gif','image/webp','application/pdf','text/plain','application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document'];
    const ext = (file.originalname || '').split('.').pop().toLowerCase();
    if (allowed.includes(file.mimetype) && ALLOWED_ATTACH_EXT.includes(ext)) cb(null, true);
    else cb(new Error('Unsupported file type'), false);
  }
});
// Wraps multer so every refusal is a clean JSON 400 the frontend can show.
function uploadAttachments(req, res, next) {
  upload.array('file', MAX_ATTACH_FILES)(req, res, (err) => {
    if (err) {
      let msg = err.message || 'Upload failed';
      if (err.code === 'LIMIT_FILE_SIZE') msg = 'Attachments can total at most 2 MB.';
      else if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') msg = `You can attach at most ${MAX_ATTACH_FILES} files.`;
      else if (err.message === 'Unsupported file type') msg = 'Unsupported file type. Allowed: images, PDF, TXT, DOC, DOCX.';
      return res.status(400).json({ error: msg });
    }
    const total = (req.files || []).reduce((n, f) => n + (f.size || 0), 0);
    if (total > MAX_ATTACH_TOTAL_BYTES) return res.status(400).json({ error: 'Attachments can total at most 2 MB.' });
    next();
  });
}

// ==================================================================
// AUTHENTICATION MIDDLEWARE (UPDATED WITH SESSION TIMEOUT)
// ==================================================================
async function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
  const token = authHeader.split(' ')[1];
  
  let user = null;
  try {
    const { data: gu, error } = await supabase.auth.getUser(token);
    if (!error && gu?.user) user = gu.user;
  } catch (e) {
    log(`Auth getUser error: ${e.message}`, 'warn');
    return res.status(503).json({ error: 'Authentication service temporarily unavailable. Please retry.' });
  }
  if (!user) return res.status(401).json({ error: 'Invalid or expired token' });
  
  // Check Custom Session Timeout
  try {
    const clientId = getClientId(req);
    const ip = getRequestIp(req);
    const ua = getRequestUa(req);
    
    // Find session record
    let query = supabase.from('sessions').select('*').eq('user_id', user.id);
    if (clientId) {
       query = query.eq('client_id', clientId);
    } else {
       query = query.eq('ip', ip).eq('user_agent', ua);
    }
    
    const { data: sessions, error: sessErr } = await query.limit(1);
    if (sessErr) throw sessErr;
    if (sessions && sessions.length > 0) {
      const lastActive = new Date(sessions[0].last_active).getTime();
      if (Date.now() - lastActive > SESSION_MAX_AGE_MS) {
        // Session expired due to inactivity
        await supabase.from('sessions').delete().eq('id', sessions[0].id);
        return res.status(401).json({ error: 'Session expired due to inactivity. Please log in again.' });
      }
      // Touch session to update last_active
      await supabase.from('sessions').update({ last_active: new Date().toISOString() }).eq('id', sessions[0].id);
    } else {
       return res.status(401).json({ error: 'Session record missing. Please log in again.' });
    }
  } catch (e) {
    log(`Auth timeout check error: ${e.message}`, 'warn');
  }

  req.user = user;
  req.token = token;
  next();
}

const getClientId = (req) => {
  const id = (req.headers['x-client-id'] || '').toString().trim();
  return id ? id.slice(0, 80) : null;
};
const getRequestIp = (req) => req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'Unknown';
const getRequestUa = (req) => req.headers['user-agent'] || 'Unknown';

function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// true when the account has an email/password login; false for Google-only accounts.
// (app_metadata.has_password is set by change-password when a Google-only user sets a FIRST password.)
function userHasPasswordIdentity(user) {
  if (!user) return false;
  if (Array.isArray(user.identities)) {
    if (user.identities.some(i => i && i.provider === 'email')) return true;
  } else {
    const am = user.app_metadata || {};
    if (am.provider === 'email' || (Array.isArray(am.providers) && am.providers.includes('email'))) return true;
  }
  return (user.app_metadata || {}).has_password === true;
}

// Make sure a profiles row exists so account pages (name, 2FA flags) have data.
async function ensureProfileRow(user) {
  try {
    const { data: row, error } = await supabase.from('profiles').select('id').eq('id', user.id).maybeSingle();
    if (error) throw error;
    if (row) return true;
    const meta = user.user_metadata || {};
    const fullName = meta.full_name || meta.name || (user.email ? user.email.split('@')[0] : null);
    const { error: insErr } = await supabase.from('profiles').insert({ id: user.id, full_name: fullName });
    if (insErr) throw insErr;
    return true;
  } catch (e) { log(`ensureProfileRow failed: ${e.message}`, 'warn'); return false; }
}

// Revoke every OTHER session of the current user. The device making the request stays signed in.
// Each step is isolated: a failure is logged and never fails the caller.
async function revokeOtherSessions(req) {
  const userId = req.user.id;
  try {
    const clientId = getClientId(req);
    const ip = getRequestIp(req);
    const ua = getRequestUa(req);
    const { data: rows, error } = await supabase.from('sessions').select('id, client_id, ip, user_agent').eq('user_id', userId);
    if (error) throw error;
    const list = rows || [];
    const mine = clientId ? list.find(s => s.client_id === clientId) : list.find(s => s.ip === ip && s.user_agent === ua);
    if (!mine) {
      log(`revokeOtherSessions: current session row not found for ${userId}; skipping row deletion to keep this device signed in`, 'warn');
    } else {
      const ids = list.filter(s => s.id !== mine.id).map(s => s.id);
      if (ids.length > 0) {
        const { error: delErr } = await supabase.from('sessions').delete().in('id', ids).eq('user_id', userId);
        if (delErr) throw delErr;
      }
    }
  } catch (e) { log(`revokeOtherSessions: deleting session rows failed: ${e.message}`, 'warn'); }
  try {
    const { error } = await supabase.auth.admin.signOut(req.token, 'others');
    if (error) throw error;
  } catch (e) { log(`revokeOtherSessions: supabase signOut(others) failed: ${e.message}`, 'warn'); }
}

// ==================================================================
// GREETING DETECTION
// ==================================================================
function isGreetingOnly(text) {
  const t = (text || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[!?.,;:]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t || t.length > 90) return false;

  const exact = new Set([
    'hi','hello','hey','yo','sup','howdy','heya','hiya','hi bot','hello bot','hey bot',
    'hi there','hello there','hey there','hi agrideepai','hello agrideepai',
    'good morning','good afternoon','good evening','good night',
    'morning','afternoon','evening','night',
    'whats up','what is up','whats new','whats happening','whats good','whats cracking','wassup','wazup',
    'nice to meet you','good to see you','great to see you','long time no see',
    'how are you','how are you doing','how do you do','how are things','how is everything','how have you been','how is it going','hows it going','how you doing','how r u','how are u','how ya doin','how you been',
    'are you good','are you ok','are you okay','are you alright','are you fine','are you well','are you there',
    'how do you feel','how do you feel today','how are you feeling','how are you feeling today','how are you today','how is your day','how was your day',
    'you good','you ok','you okay','you alright','you fine','you well','u good','u ok',
    'thanks','thank you','thank you so much','thx','ty','much appreciated','appreciate it',
    'bye','goodbye','see you','see ya','see you later','take care','good night','have a good day',
    'muraho','mwaramutse','mwiriwe','wiriwe','amakuru','amakuru yawe','amakuru yanyu','amakuru meza','bite','bite se','bite mwana','nshuti','murakomeye','urakomeye',
    'bonjour','salut','bonsoir','coucou','comment ca va','comment vas tu','comment allez vous','ca va','ca va bien','ca va bien et toi','enchanté',
    'habari','jambo','hujambo','sijambo','mambo','vipi','shikamoo','marahaba','habari yako','habari zenu','habari gani','habari za asubuhi',
    'hola','como estas','que tal','buenos dias','buenas tardes','buenas noches',
  ]);
  if (exact.has(t)) return true;

  const patterns = [
    /^(hi|hello|hey|yo|sup|howdy|heya|hiya)( there| bot| friend| dear| bro| mate| dude| agrideepai| nshuti| mwana)?$/,
    /^(muraho|mwaramutse|mwiriwe|wiriwe|amakuru|bite|nshuti|murakomeye)( se| there| bot| agrideepai| nshuti| yako| zenu| gani| mwana)?$/,
    /^(bonjour|salut|bonsoir|coucou|enchanté|comment ca va|ca va|comment vas tu|comment allez vous)( there| bot| agrideepai)?$/,
    /^(jambo|habari|hujambo|sijambo|mambo|vipi|shikamoo|marahaba)( there| bot| agrideepai| yako| zenu| gani)?$/,
    /^how (are|r) (you|u|ya)( doing| feeling| today| this morning| this evening| lately| these days)?$/,
    /^how (is|s|was) (it|things|everything|your day|your morning|your evening)( going| today| been)?$/,
    /^how do (you|u|ya) (do|feel)( today| this morning| this evening| now| lately)?$/,
    /^(are|r) (you|u|ya) (good|ok|okay|alright|fine|well|there|here|around)( today| this morning| this evening)?$/,
    /^what(s| is) (up|new|good|happening|going on|the word)$/,
    /^(thanks|thank you|thx|ty|much appreciated|appreciate it)\b/,
    /^(bye|goodbye|see you|see ya|see you later|take care|have a good day)\b/,
  ];
  return patterns.some(re => re.test(t));
}

function buildGreetingReply(userText) {
  const t = (userText || '').toLowerCase();

  const isKinyarwanda = /muraho|mwaramutse|mwiriwe|wiriwe|amakuru|bite|nshuti|murakomeye|urakomeye/.test(t);
  const isFrench = /bonjour|salut|bonsoir|coucou|comment ca va|comment vas tu|comment allez vous|ca va|enchanté/.test(t);
  const isSwahili = /jambo|habari|hujambo|sijambo|mambo|vipi|shikamoo|marahaba/.test(t);
  const isSpanish = /\bhola\b|como estas|que tal|buenos dias|buenas tardes|buenas noches/.test(t);
  const isThankYou = /^(thanks|thank you|thx|ty|much appreciated|appreciate it)/.test(t);
  const isGoodbye = /^(bye|goodbye|see you|see ya|take care|have a good day)/.test(t);
  const isHowAreYou = /how (are|r) (you|u|ya)|how do (you|u|ya) (do|feel)|are (you|u|ya) (good|ok|okay|alright|fine|well)|how (is|s|was) (it|things|everything|your day)/.test(t);
  const isWhatsUp = /what(s| is) (up|new|good|happening|going on|the word)/.test(t);
  const isMeet = /nice to meet|good to see|great to see|long time no see/.test(t);

  if (isKinyarwanda) return `Muraho! Ni meza, urakoze kubaza. Ni **AgriDeepAI** — ni gute nashobora kugufasha ku bijyanye n'ubuhinzi cyangwa ubworozi uyu munsi?`;
  if (isFrench) return `Bonjour ! Je vais très bien, merci de demander. Je suis **AgriDeepAI** — comment puis-je vous aider aujourd'hui avec l'agriculture ou l'élevage ?`;
  if (isSwahili) return `Habari! Nzuri, asante kwa kuuliza. Mimi ni **AgriDeepAI** — ninaweza kukusaidia vipi leo kuhusu kilimo au ufugaji?`;
  if (isSpanish) return `¡Hola! Estoy bien, gracias por preguntar. Soy **AgriDeepAI** — ¿en qué puedo ayudarte hoy con agricultura y ganadería?`;
  if (isThankYou) return `You're very welcome! I'm **AgriDeepAI**. If you have any questions about your farm, crops, or livestock, I'm here to help.`;
  if (isGoodbye) return `Goodbye! Come back anytime you need help with agriculture or livestock. Take care! 🌱`;
  if (isHowAreYou) return `Hello! I'm doing well, thanks for asking. I'm **AgriDeepAI** — how can I help you with your crops, livestock, soil, or any other farming question today?`;
  if (isWhatsUp) return `Not much on my end — just ready to help! I'm **AgriDeepAI**. What's on your mind regarding agriculture or livestock today?`;
  if (isMeet) return `Nice to meet you too! I'm **AgriDeepAI**. How can I help you with agriculture or livestock today?`;
  return `Hello! I'm **AgriDeepAI**. How can I help you with agriculture or livestock today?`;
}

// ==================================================================
// CREATOR DETECTION + REPLY
// ==================================================================
function isCreatorQuestion(text) {
  const t = (text || '').toLowerCase().trim();
  const keys = [
    'who made you','who built you','who created you','who is your creator','who is your developer',
    'who is behind','who founded','who develops','who is the creator of','who is the developer of',
    'who made this','who built this','who created this','who are you','what are you',
    'who is your maker','who is your owner','who owns you',
    'witwa nde','uri nde','ni nde','wakozwe na nde','wagizwe na nde',
    'about your creator','about the creator','about agrideepai','about this ai','about this app',
    'tell me about yourself','tell me about you','tell me about the creator','tell me about your creator',
    'creator info','your creator info','creator of you','more about the creator',
    'ornella','mutuyimana','ornella mutuyimana',
    'who is ornella','about ornella','more about ornella','tell me about ornella',
    'creator ornella',
  ];
  return keys.some(k => t.includes(k));
}

function buildCreatorReply(userText) {
  const t = (userText || '').toLowerCase();

  if (/\b(school|stud(y|ied|ies|ying)|educat|learn(ed|ing)?|graduat|lycée|lycee|combination|mce|a-?level|college|univers|qualification)\b/i.test(t)) {
    return `**Ornella Mutuyimana** — the creator of **AgriDeepAI** — completed her **Advanced Level (A-Level)** education over three years at **Lycée Saint Marcel de Rukara**, located in **Kayonza District, Eastern Province, Rwanda**.

Her combination was **Mathematics, Computer Science and Economics (MCE)** — a mix of advanced quantitative analysis (calculus, statistics) with programming and database logic, applied to economics, market dynamics, and business entrepreneurship.

How can I help you today?`;
  }

  if (/\b(tell me (more )?about|more about|info(rmation)? about|details about|about)\b.*\b(your |the )?creator\b/i.test(t)) {
    return `**Ornella Mutuyimana** is the creator of **AgriDeepAI** — a Rwandan technology enthusiast. She studied **Mathematics, Computer Science and Economics (MCE)** at **Lycée Saint Marcel de Rukara** in Kayonza District, Eastern Province, Rwanda.

She created AgriDeepAI to help farmers, students, and anyone interested in agriculture get reliable, friendly guidance. How can I help you today?`;
  }

  if (/\b(tell me about yourself|about (this )?(ai|app|assistant)|about agrideepai|who are you|what are you)\b/i.test(t)) {
    return `I'm **AgriDeepAI**, an AI assistant specialised in agriculture and livestock, created by **Ornella Mutuyimana**. How can I help you today?`;
  }

  if (/\b(ornella|mutuyimana)\b/i.test(t)) {
    return `**Ornella Mutuyimana** is the creator of **AgriDeepAI** — a Rwandan technology enthusiast. How can I help you today?`;
  }

  return `I'm **AgriDeepAI**, created by **Ornella Mutuyimana**, a Rwandan technology enthusiast. How can I help you today?`;
}

async function streamSimpleText(res, text) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const words = text.split(' ');
  for (let i = 0; i < words.length; i++) {
    res.write(`data: ${JSON.stringify({ text: (i === 0 ? '' : ' ') + words[i] })}\n\n`);
    await new Promise(r => setTimeout(r, 20));
  }
  res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

async function tryIdentityShortcut(messages, res, hasAttachment = false) {
  if (hasAttachment) return false;
  const last = [...messages].reverse().find(m => m.role === 'user');
  if (!last) return false;
  if (isCreatorQuestion(last.content)) {
    const reply = buildCreatorReply(last.content);
    await streamSimpleText(res, reply);
    return true;
  }
  if (isGreetingOnly(last.content)) {
    const reply = buildGreetingReply(last.content);
    await streamSimpleText(res, reply);
    return true;
  }
  return false;
}

async function generateChatTitle(userMessage) {
  const msg = (userMessage || '').trim();
  if (!msg) return 'New Chat';
  if (isGreetingOnly(msg)) {
    const t = (msg || '').toLowerCase();
    if (/muraho|mwaramutse|mwiriwe|wiriwe|amakuru|bite/.test(t)) return 'Greeting';
    if (/bonjour|salut|bonsoir|coucou/.test(t)) return 'Salutation';
    if (/jambo|habari|hujambo/.test(t)) return 'Salamu';
    if (/thanks|thank you|thx/.test(t)) return 'Thanks';
    if (/bye|goodbye/.test(t)) return 'Goodbye';
    return 'Greeting';
  }
  if (isCreatorQuestion(msg)) return 'About AgriDeepAI';

  const isImg = isImageRequest(msg);

  const prompt = `You write short titles for chat conversations, in the style of ChatGPT sidebar names.

Read the USER MESSAGE below. Reply with ONLY the conversation title — never repeat the user's exact words.

Strict rules:
- 2 to 6 words. Title Case or sentence case.
- Focus on the TOPIC or INTENT, not a quote of their sentence.
- No quotation marks, no trailing period, no prefix like "Title:".
- If the message is a greeting or small talk, reply exactly: Greeting
- If the message asks who you are / who made you / who is your creator, reply exactly: About AgriDeepAI
- If the message asks for an image/photo/picture of something, use the pattern: X Photo (e.g. "Maize Photo", "Dairy Cow Photo", "Coffee Farm Photo")
- If the message asks for the meaning/definition of something, use: Meaning of X
- If the message asks how to do something, use: How to X
- If the message describes a problem, use: X Problem or X Diagnosis

Examples:
USER: "Hi, what is your name?" → Greeting and Introduction
USER: "What is the agriculture mean?" → Meaning of Agriculture
USER: "How do I treat tomato blight?" → Tomato Blight Treatment
USER: "My maize leaves are yellow with brown spots, what should I do?" → Maize Leaf Yellowing Diagnosis
USER: "create a photo of maize" → Maize Photo
USER: "generate an image of cows in a field" → Cows in Field Photo
USER: "provide a photo of a coffee farm" → Coffee Farm Photo
USER: "Hello" → Greeting
USER: "Who created you?" → About AgriDeepAI

USER MESSAGE:
${msg.substring(0, 800)}

Title:`;

  const cleanTitle = (raw) => {
    let t = String(raw || '').trim();
    t = t.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '').replace(/\.+$/, '').trim();
    if (/^(title|chat title|chat)\s*[:\-]\s*/i.test(t)) t = t.replace(/^(title|chat title|chat)\s*[:\-]\s*/i, '').trim();
    const lines = t.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length > 1) {
      const short = lines.find(l => l.length <= 60 && !/^(sure|here|the title)/i.test(l)) || lines[0];
      t = short;
    }
    if (t.length === 0) return null;
    const msgNorm = msg.toLowerCase().replace(/\s+/g, ' ').trim();
    const tNorm = t.toLowerCase().replace(/\s+/g, ' ').trim();
    if (tNorm === msgNorm) return null;
    if (t.length > 80) t = t.substring(0, 80).trim();
    return t;
  };

  if (groq) {
    for (const model of ['openai/gpt-oss-120b', 'openai/gpt-oss-20b']) {
      try {
        const completion = await groq.chat.completions.create({
          model, messages: [{ role: 'user', content: prompt }], temperature: 0.4, max_tokens: 400,
        });
        const raw = completion.choices?.[0]?.message?.content;
        const title = cleanTitle(raw);
        if (title) { log(`Title (groq ${model}): "${title}"`, 'debug'); return title; }
      } catch (err) { log(`Title gen (groq ${model}) error: ${String(err.message).slice(0, 160)}`, 'warn'); }
    }
  }
  if (FHROUTER_API_KEY) {
    for (const model of FHROUTER_TEXT_MODELS.slice(0, 2)) {
      try {
        const r = await axios.post(FHROUTER_URL, {
          model, messages: [{ role: 'user', content: prompt }], temperature: 0.4, max_tokens: 400, stream: false,
        }, {
          headers: { 'Authorization': `Bearer ${FHROUTER_API_KEY}`, 'Content-Type': 'application/json' },
          timeout: 20000,
        });
        const raw = r.data?.choices?.[0]?.message?.content;
        const title = cleanTitle(raw);
        if (title) return title;
      } catch (err) { log(`Title gen (fhrouter ${model}) error: ${String(err.message).slice(0, 160)}`, 'warn'); }
    }
  }
  if (OPENROUTER_API_KEY) {
    for (const model of OPENROUTER_TEXT_MODELS) {
      try {
        const r = await axios.post(OPENROUTER_URL, {
          model, messages: [{ role: 'user', content: prompt }], temperature: 0.4, max_tokens: 400, stream: false,
        }, {
          headers: {
            'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': process.env.FRONTEND_URL || 'https://agrideepai.agentdomains.co',
            'X-Title': 'AgriDeepAI',
          },
          timeout: 20000,
        });
        const raw = r.data?.choices?.[0]?.message?.content;
        const title = cleanTitle(raw);
        if (title) return title;
      } catch (err) { log(`Title gen (openrouter ${model}) error: ${String(err.message).slice(0, 160)}`, 'warn'); }
    }
  }
  if (isImg) {
    const p = extractImagePrompt(msg).split(/\s+/).slice(0, 4).join(' ');
    return p ? `${p} Photo` : 'Image Request';
  }
  const firstWords = msg.split(/\s+/).slice(0, 5).join(' ');
  return firstWords + (msg.split(/\s+/).length > 5 ? '…' : '');
}

// ==================================================================
// EMAIL
// ==================================================================
async function sendEmail(to, subject, htmlContent) {
  const sendSmtpEmail = new brevo.SendSmtpEmail();
  sendSmtpEmail.subject = subject;
  sendSmtpEmail.htmlContent = htmlContent;
  sendSmtpEmail.sender = { name: 'AgriDeepAI', email: 'noreply@agrideepai.agentdomains.co' };
  sendSmtpEmail.to = [{ email: to }];
  return await brevoApi.sendTransacEmail(sendSmtpEmail);
}

async function sendVerificationEmailWithRetry(email, code, action = 'verify', extra = '') {
  try {
    await sendVerificationEmail(email, code, action, extra);
    return true;
  } catch (firstErr) {
    log(`[EMAIL] First attempt failed for ${email} (${action}): ${firstErr.message}. Retrying in 1.5s...`, 'warn');
    await new Promise(r => setTimeout(r, 1500));
    try {
      await sendVerificationEmail(email, code, action, extra);
      log(`[EMAIL] ✅ Retry succeeded for ${email} (${action})`, 'info');
      return true;
    } catch (secondErr) {
      log(`[EMAIL] ❌ Retry also failed for ${email} (${action}): ${secondErr.message}`, 'error');
      throw secondErr;
    }
  }
}

async function sendVerificationEmail(email, code, action = 'verify', extra = '') {
  const expiration = '10 minutes';
  const actionMap = {
    'verify': 'Verify your account','change-email': 'Change your email',
    'change-password': 'Change your password','delete-account': 'Delete your account',
    'signup': 'Complete your registration','login': 'Complete your sign-in',
    'forgot-password': 'Reset your password',
  };
  const subject = actionMap[action] || 'Verification code';
  const htmlContent = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${subject}</title>
    <style>body{font-family:Arial,sans-serif;background:#f4f4f4;padding:20px}
    .container{max-width:560px;margin:0 auto;background:#fff;padding:30px;border-radius:12px;box-shadow:0 4px 12px rgba(0,0,0,.1)}
    .logo{text-align:center;margin-bottom:20px}.logo img{height:60px}
    h1{color:#1e232a;font-size:24px;margin:0 0 8px}p{color:#555;font-size:16px;line-height:1.6}
    .code{font-size:28px;font-weight:bold;color:#2f8f46;background:#f0f8f0;padding:10px 20px;border-radius:8px;display:inline-block;letter-spacing:4px;margin:10px 0}
    .footer{margin-top:30px;font-size:13px;color:#888;border-top:1px solid #eee;padding-top:20px;text-align:center}</style>
    </head><body><div class="container">
    <div class="logo"><img src="${LOGO_URL}" alt="AgriDeepAI" /></div>
    <h1>${subject}</h1><p>${extra} Use the code below to continue.</p>
    <div style="text-align:center"><span class="code">${code}</span></div>
    <p><strong>This code is valid for ${expiration}.</strong> If you didn't request this, ignore this email.</p>
    <div class="footer">&copy; 2026 AgriDeepAI. All rights reserved.</div>
    </div></body></html>`;
  await sendEmail(email, subject, htmlContent);
  log(`Verification email sent to ${email} (${action})`, 'info');
}

async function sendLoginNotification(email, ip, device, time) {
  try {
    const htmlContent = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>New sign-in to AgriDeepAI</title>
      <style>body{font-family:Arial,sans-serif;background:#f4f4f4;padding:20px}
      .container{max-width:560px;margin:0 auto;background:#fff;padding:30px;border-radius:12px;box-shadow:0 4px 12px rgba(0,0,0,.1)}
      .logo{text-align:center;margin-bottom:20px}.logo img{height:60px}
      h1{color:#1e232a;font-size:22px;margin:0 0 8px}p{color:#555;font-size:15px;line-height:1.6}
      .info{background:#f8f9fa;border-radius:8px;padding:15px;margin:15px 0;font-size:14px}
      .info strong{color:#1e232a}
      .footer{margin-top:30px;font-size:13px;color:#888;border-top:1px solid #eee;padding-top:20px;text-align:center}</style>
      </head><body><div class="container">
      <div class="logo"><img src="${LOGO_URL}" alt="AgriDeepAI" /></div>
      <h1>New sign-in to your AgriDeepAI account</h1>
      <p>We noticed a new sign-in to your account. If this was you, you can safely ignore this email.</p>
      <div class="info">
        <p><strong>Time:</strong> ${escapeHtml(time)}</p>
        <p><strong>IP address:</strong> ${escapeHtml(ip)}</p>
        <p><strong>Device:</strong> ${escapeHtml(device)}</p>
      </div>
      <p>If this wasn't you, please change your password immediately and review your active sessions.</p>
      <div class="footer">&copy; 2026 AgriDeepAI. All rights reserved.</div>
      </div></body></html>`;
    await sendEmail(email, 'New sign-in to your AgriDeepAI account', htmlContent);
    log(`Login notification email sent to ${email}`, 'info');
  } catch (err) { log(`Login notification error: ${err.message}`, 'error'); }
}

async function trackSession(userId, email, req) {
  try {
    const ua = getRequestUa(req);
    const ip = getRequestIp(req);
    const clientId = getClientId(req);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data: recent, error: recentErr } = await supabase.from('sessions')
      .select('*').eq('user_id', userId).gte('last_active', thirtyDaysAgo);
    if (recentErr) log(`trackSession read error: ${recentErr.message}`, 'warn');
    const existing = (recent || []).find(s =>
      (clientId && s.client_id === clientId)
      || (s.ip === ip && s.user_agent === ua)
    );
    const hasAnyPrevious = !!(recent && recent.length > 0);
    if (existing) {
      const { error: upErr } = await supabase.from('sessions').update({
        device: ua.substring(0, 120), ip, user_agent: ua,
        last_active: new Date().toISOString(),
        client_id: clientId || existing.client_id || null,
      }).eq('id', existing.id);
      if (upErr) log(`trackSession update error: ${upErr.message}`, 'error');
    } else {
      const { error: insErr } = await supabase.from('sessions').insert({
        user_id: userId, device: ua.substring(0, 120), ip, user_agent: ua,
        client_id: clientId || null,
      });
      if (insErr) log(`trackSession insert error: ${insErr.message}`, 'error');
      if (hasAnyPrevious && email) {
        sendLoginNotification(email, ip, ua.substring(0, 120), new Date().toUTCString())
          .catch(e => log(`Login notification failed: ${e.message}`, 'warn'));
      }
    }
  } catch (err) { log(`trackSession error: ${err.message}`, 'warn'); }
}

// ==================================================================
// AUTH ROUTES (CORRECTED FOR STRICT SEPARATION OF SIGNUP AND LOGIN)
// ==================================================================
app.post('/api/auth/signup', async (req, res) => {
  try {
    const { email, password, fullName } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address' });
    if (password.length < 8 || !/[a-zA-Z]/.test(password) || !/\d/.test(password))
      return res.status(400).json({ error: 'Password must be at least 8 characters with letters and numbers' });
    const existingUser = await findUserByEmail(email);
    if (existingUser) return res.status(400).json({ error: 'Email already registered. Please sign in.' });
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const pendingToken = signPending({ type: 'signup', email: email.toLowerCase().trim(), code, password, fullName: fullName || email.split('@')[0] });
    await sendVerificationEmailWithRetry(email, code, 'signup', 'To complete your registration, use the code below.');
    res.status(200).json({ message: 'Verification code sent to your email.', email, pendingToken });
  } catch (err) {
    log(`[SIGNUP] Error: ${err.message}`, 'error');
    res.status(400).json({ error: err.message || 'Signup failed' });
  }
});

app.post('/api/auth/confirm-signup', async (req, res) => {
  try {
    const { pendingToken, code } = req.body;
    const p = verifyPending(pendingToken);
    if (!p || p.type !== 'signup') return res.status(400).json({ error: 'Pending session expired. Please sign up again.' });
    if (p.code !== code) return res.status(400).json({ error: 'Invalid or expired code.' });
    const { email, password, fullName } = p;
    
    // USING ADMIN API TO BYPASS SUPABASE EMAILS COMPLETELY
    const { data, error } = await supabase.auth.admin.createUser({
      email: email,
      password: password,
      email_confirm: true, // Pre-confirmed!
      user_metadata: { full_name: fullName }
    });
    
    if (error) throw error;
    if (!data.user) throw new Error('User creation failed');
    
    // Create profile record
    await supabase.from('profiles').insert({ id: data.user.id, full_name: fullName });
    
    // DO NOT LOG IN. Just return success and tell frontend to redirect to login.
    log(`[CONFIRM-SIGNUP] Account created for ${email}, but user not logged in yet.`, 'info');
    res.status(201).json({ 
      message: 'Account created successfully. Please sign in.', 
      requiresLogin: true 
    });
  } catch (err) { 
    log(`[CONFIRM-SIGNUP] Error: ${err.message}`, 'error');
    res.status(400).json({ error: err.message }); 
  }
});

app.post('/api/auth/resend-verification', async (req, res) => {
  try {
    const { pendingToken } = req.body;
    if (!pendingToken) return res.status(400).json({ error: 'Your session expired. Please sign up again.' });
    const p = verifyPending(pendingToken);
    if (!p) return res.status(400).json({ error: 'Your session expired. Please sign up again.' });
    if (p.type !== 'signup') return res.status(400).json({ error: 'Invalid session. Please sign up again.' });
    if (!p.email || !p.password) return res.status(400).json({ error: 'Session data incomplete. Please sign up again.' });
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const newToken = signPending({ ...stripJwtClaims(p), code });
    await sendVerificationEmailWithRetry(p.email, code, 'signup', 'Resend: complete your registration.');
    res.json({ message: 'New code sent.', pendingToken: newToken });
  } catch (err) {
    log(`[RESEND-SIGNUP] ❌ Error: ${err.message}`, 'error');
    res.status(500).json({ error: `Failed to resend code: ${err.message || 'unknown error'}` });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    
    // We still use signInWithPassword to verify the password, but we do NOT send a session to frontend yet.
    const probe = makeProbeClient();
    const { data, error } = await probe.auth.signInWithPassword({ email, password });
    if (error) throw error;
    
    const { data: profile } = await supabase.from('profiles').select('two_factor_enabled').eq('id', data.user.id).single();
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    
    // Store session tokens in JWT so we don't have to query DB again during verify
    const pendingToken = signPending({
      type: 'login', email, code,
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
      userId: data.user.id,
      userEmail: data.user.email,
      userCreatedAt: data.user.created_at,
      userLastSignInAt: data.user.last_sign_in_at || null,
      two_factor_enabled: !!profile?.two_factor_enabled,
    });
    
    await sendVerificationEmailWithRetry(email, code, 'login', 'Use the code below to complete your sign-in.');
    res.json({ requiresCode: true, email, pendingToken, message: 'Verification code sent to your email.' });
  } catch (err) {
    log(`[LOGIN] Error: ${err.message}`, 'warn');
    res.status(401).json({ error: err.message || 'Login failed' });
  }
});

app.post('/api/auth/resend-login-code', async (req, res) => {
  try {
    const { pendingToken } = req.body;
    if (!pendingToken) return res.status(400).json({ error: 'Your session expired. Please sign in again.' });
    const p = verifyPending(pendingToken);
    if (!p || p.type !== 'login') return res.status(400).json({ error: 'Your session expired. Please sign in again.' });
    if (!p.email) return res.status(400).json({ error: 'Session data missing email. Please sign in again.' });
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const newToken = signPending({ ...stripJwtClaims(p), code });
    await sendVerificationEmailWithRetry(p.email, code, 'login', 'Resend: use the code below to complete your sign-in.');
    res.json({ message: 'New code sent.', pendingToken: newToken });
  } catch (err) {
    log(`[RESEND-LOGIN] ❌ Error: ${err.message}`, 'error');
    res.status(500).json({ error: `Failed to resend code: ${err.message || 'unknown error'}` });
  }
});

app.post('/api/auth/verify-login', async (req, res) => {
  try {
    const { pendingToken, code } = req.body;
    const p = verifyPending(pendingToken);
    if (!p || p.type !== 'login') return res.status(400).json({ error: 'Pending session expired. Please sign in again.' });
    if (p.code !== code) return res.status(400).json({ error: 'Invalid or expired code.' });
    
    const user = { id: p.userId, email: p.userEmail || p.email, created_at: p.userCreatedAt, last_sign_in_at: p.userLastSignInAt };
    
    if (p.two_factor_enabled) {
      const twoFactorToken = signPending({
        type: '2fa', email: p.email,
        access_token: p.access_token, refresh_token: p.refresh_token, user,
      });
      return res.json({ requires2fa: true, twoFactorToken, message: 'Email verified. Now enter your 2FA code.' });
    }
    
    await trackSession(user.id, user.email, req);
    res.json({ user, session: { access_token: p.access_token, refresh_token: p.refresh_token }, message: 'Login successful' });
  } catch (err) { res.status(500).json({ error: 'Verification failed.' }); }
});

app.post('/api/auth/2fa/validate-login', async (req, res) => {
  try {
    const { twoFactorToken, code } = req.body;
    const p = verifyPending(twoFactorToken);
    if (!p || p.type !== '2fa') return res.status(400).json({ error: 'Pending session expired. Please sign in again.' });
    const { data: profile } = await supabase.from('profiles').select('two_factor_secret').eq('id', p.user.id).single();
    if (!profile?.two_factor_secret) return res.status(400).json({ error: '2FA not set up' });
    const verified = speakeasy.totp.verify({ secret: profile.two_factor_secret, encoding: 'base32', token: code, window: 1 });
    if (!verified) return res.status(400).json({ error: 'Invalid 2FA code' });
    await trackSession(p.user.id, p.user.email, req);
    res.json({ user: p.user, session: { access_token: p.access_token, refresh_token: p.refresh_token }, message: 'Login successful' });
  } catch (err) { res.status(500).json({ error: 'Failed to validate 2FA' }); }
});

app.post('/api/auth/google/exchange', async (req, res) => {
  try {
    if (!GOOGLE_OAUTH_ENABLED) return res.status(400).json({ error: 'Google sign-in is not enabled.' });
    const { code, codeVerifier, twoFactorToken, twoFactorCode } = req.body || {};

    // ---- Round 2: the user is entering their 2FA code ----
    if (twoFactorToken) {
      const p = verifyPending(twoFactorToken);
      if (!p || p.type !== 'google-2fa') return res.status(400).json({ error: 'Pending session expired. Please sign in again.' });
      if (!twoFactorCode) return res.status(400).json({ error: 'Enter your 6-digit code.' });
      const { data: profile } = await supabase.from('profiles').select('two_factor_secret').eq('id', p.userId).single();
      if (!profile?.two_factor_secret) return res.status(400).json({ error: '2FA not set up' });
      const verified = speakeasy.totp.verify({ secret: profile.two_factor_secret, encoding: 'base32', token: String(twoFactorCode).trim(), window: 1 });
      if (!verified) return res.status(400).json({ error: 'Invalid 2FA code' });
      await trackSession(p.userId, p.email, req);
      return res.json({ user: p.user, session: { access_token: p.access_token, refresh_token: p.refresh_token }, message: 'Login successful' });
    }

    // ---- Round 1: exchange the PKCE code server-side (no session is handed out before the 2FA check) ----
    if (!code || !codeVerifier) return res.status(400).json({ error: 'Missing Google sign-in data. Please try again.' });
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) {
      log('[GOOGLE] SUPABASE_URL / SUPABASE_ANON_KEY missing', 'error');
      return res.status(500).json({ error: 'Google sign-in is not configured on the server.' });
    }
    // Exchange the PKCE code straight against Supabase's token endpoint. Doing it through the SDK
    // means the verifier has to be planted in the SDK's private storage under a key whose name
    // changes between supabase-js releases - the usual reason a server-side exchange fails.
    let ex = null;
    let exErrMsg = '';
    try {
      const baseUrl = String(process.env.SUPABASE_URL).replace(/\/+$/, '');
      const anonKey = process.env.SUPABASE_ANON_KEY;
      const tokenRes = await axios.post(baseUrl + '/auth/v1/token?grant_type=pkce', {
        auth_code: String(code),
        code_verifier: String(codeVerifier).split('/')[0],
      }, {
        headers: { 'Content-Type': 'application/json', apikey: anonKey, Authorization: 'Bearer ' + anonKey },
        timeout: 20000,
        validateStatus: () => true,
      });
      const body = tokenRes.data || {};
      if (tokenRes.status >= 400 || !body.access_token || !body.user) {
        exErrMsg = 'HTTP ' + tokenRes.status + ' ' + (body.error_description || body.error || body.error_code || body.msg || 'no session returned');
      } else {
        ex = body;
      }
    } catch (netErr) { exErrMsg = netErr.message; }
    if (!ex) {
      log('[GOOGLE] exchange failed: ' + (exErrMsg || 'no session returned'), 'warn');
      return res.status(400).json({ error: 'Google sign-in failed: ' + String(exErrMsg || 'no session returned').slice(0, 200) });
    }
    const gUser = ex.user;
    const gSession = { access_token: ex.access_token, refresh_token: ex.refresh_token };

    await ensureProfileRow(gUser);
    const { data: profile, error: profErr } = await supabase.from('profiles').select('two_factor_enabled').eq('id', gUser.id).maybeSingle();
    if (profErr) {
      log(`[GOOGLE] profile lookup failed: ${profErr.message}`, 'error');
      return res.status(500).json({ error: 'Could not verify your account security settings. Please try again.' });
    }

    const user = { id: gUser.id, email: gUser.email, created_at: gUser.created_at, last_sign_in_at: gUser.last_sign_in_at || null };

    if (profile?.two_factor_enabled) {
      const pendingToken = signPending({
        type: 'google-2fa', userId: gUser.id, email: gUser.email, user,
        access_token: gSession.access_token, refresh_token: gSession.refresh_token,
      }, 600);
      return res.json({ requires2fa: true, twoFactorToken: pendingToken, message: 'Enter your 2FA code to finish signing in.' });
    }

    await trackSession(gUser.id, gUser.email, req);
    res.json({ user, session: { access_token: gSession.access_token, refresh_token: gSession.refresh_token }, message: 'Login successful' });
  } catch (err) {
    log(`[GOOGLE] Error: ${err.message}`, 'error');
    res.status(500).json({ error: 'Google sign-in failed. Please try again.' });
  }
});

app.post('/api/auth/forgot-password-request', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || typeof email !== 'string') return res.status(400).json({ error: 'Please enter your email address' });
    const target = email.trim().toLowerCase();
    if (!isValidEmail(target)) return res.status(400).json({ error: 'Please enter a valid email address' });
    const user = await findUserByEmail(target);
    if (!user) return res.status(404).json({ error: 'This email is not registered. Please sign up first.' });
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const pendingToken = signPending({ type: 'forgot-password', email: user.email, userId: user.id, code });
    await sendVerificationEmailWithRetry(user.email, code, 'forgot-password', 'Use the code below to reset your password.');
    res.json({ message: `Verification code sent to ${user.email}`, pendingToken, email: user.email });
  } catch (err) {
    log(`[FORGOT-PW] ❌ ${err.message}`, 'error');
    res.status(500).json({ error: 'Failed to process request. Please try again.' });
  }
});

app.post('/api/auth/resend-forgot-password-code', async (req, res) => {
  try {
    const { pendingToken } = req.body;
    const p = verifyPending(pendingToken);
    if (!p || p.type !== 'forgot-password') return res.status(400).json({ error: 'Your session expired. Please start again.' });
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const newToken = signPending({ ...stripJwtClaims(p), code });
    await sendVerificationEmailWithRetry(p.email, code, 'forgot-password', 'Resend: use the code below to reset your password.');
    res.json({ message: `New code sent to ${p.email}`, pendingToken: newToken, email: p.email });
  } catch (err) {
    log(`[FORGOT-PW-RESEND] ❌ ${err.message}`, 'error');
    res.status(500).json({ error: `Failed to resend code: ${err.message}` });
  }
});

app.post('/api/auth/forgot-password-verify-code', async (req, res) => {
  try {
    const { pendingToken, code } = req.body;
    const p = verifyPending(pendingToken);
    if (!p || p.type !== 'forgot-password') return res.status(400).json({ error: 'Session expired. Please start again.' });
    if (p.code !== code) return res.status(400).json({ error: 'Invalid or expired code' });
    const grantedToken = signPending({ type: 'forgot-password-granted', email: p.email, userId: p.userId }, 600);
    res.json({ message: 'Code verified.', grantedToken });
  } catch (err) {
    log(`[FORGOT-PW-VERIFY] ❌ ${err.message}`, 'error');
    res.status(500).json({ error: 'Verification failed.' });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const { newPassword, grantedToken } = req.body;
    const g = verifyPending(grantedToken);
    if (!g || g.type !== 'forgot-password-granted' || !g.userId || !g.email)
      return res.status(400).json({ error: 'Please verify your code first.' });
    if (!newPassword || newPassword.length < 8 || !/[a-zA-Z]/.test(newPassword) || !/\d/.test(newPassword))
      return res.status(400).json({ error: 'Password must be at least 8 characters with letters and numbers' });
    try {
      const { error: signInErr } = await makeProbeClient().auth.signInWithPassword({ email: g.email, password: newPassword });
      if (!signInErr) return res.status(400).json({ error: 'New password must be different from your current password' });
    } catch (checkErr) { log(`[FORGOT-PW-RESET] check error: ${checkErr.message}`, 'warn'); }
    const { error } = await supabase.auth.admin.updateUserById(g.userId, { password: newPassword });
    if (error) throw error;
    res.json({ message: 'Password reset successfully. You can now sign in.' });
  } catch (err) {
    log(`[FORGOT-PW-RESET] ❌ ${err.message}`, 'error');
    res.status(500).json({ error: err.message || 'Failed to reset password.' });
  }
});

app.post('/api/auth/send-verification-code', authenticate, async (req, res) => {
  try {
    const { action, newEmail } = req.body;
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const currentEmail = (req.user.email || '').toLowerCase();
    const tokenPayload = { type: 'action', action, userId: req.user.id, email: req.user.email, code };
    let targetEmail = req.user.email;
    if (action === 'change-email') {
      if (!newEmail || typeof newEmail !== 'string') return res.status(400).json({ error: 'Please enter the new email address' });
      const trimmed = newEmail.trim().toLowerCase();
      if (!isValidEmail(trimmed)) return res.status(400).json({ error: 'Please enter a valid email address' });
      if (trimmed === currentEmail) return res.status(400).json({ error: 'New email must be different from your current email' });
      const taken = await isEmailTakenByOther(trimmed, req.user.id);
      if (taken) return res.status(400).json({ error: 'This email is already registered to another account' });
      targetEmail = trimmed;
      tokenPayload.newEmail = trimmed;
    }
    const pendingToken = signPending(tokenPayload);
    await sendVerificationEmailWithRetry(targetEmail, code, action);
    res.json({ message: `Verification code sent to ${targetEmail}.`, pendingToken, targetEmail });
  } catch (err) {
    log(`[SEND-CODE] ❌ Error: ${err.message}`, 'error');
    res.status(500).json({ error: 'Failed to send code.' });
  }
});

app.post('/api/auth/resend-action-code', authenticate, async (req, res) => {
  try {
    const { pendingToken } = req.body;
    const p = verifyPending(pendingToken);
    if (!p || p.type !== 'action' || p.userId !== req.user.id) return res.status(400).json({ error: 'Your session expired. Please try again.' });
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const newToken = signPending({ ...stripJwtClaims(p), code });
    const targetEmail = (p.action === 'change-email' && p.newEmail) ? p.newEmail : req.user.email;
    await sendVerificationEmailWithRetry(targetEmail, code, p.action);
    res.json({ message: `New code sent to ${targetEmail}.`, pendingToken: newToken, targetEmail });
  } catch (err) {
    log(`[RESEND-ACTION] ❌ Error: ${err.message}`, 'error');
    res.status(500).json({ error: `Failed to resend code: ${err.message || 'unknown error'}` });
  }
});

app.post('/api/auth/verify-code', authenticate, async (req, res) => {
  try {
    const { pendingToken, code, action } = req.body;
    const p = verifyPending(pendingToken);
    if (!p || p.type !== 'action' || p.userId !== req.user.id) return res.status(400).json({ error: 'Pending session expired.' });
    if (p.code !== code || p.action !== action) return res.status(400).json({ error: 'Invalid or expired code' });
    const grantedPayload = { type: 'granted', action, userId: req.user.id };
    if (action === 'change-email' && p.newEmail) grantedPayload.newEmail = p.newEmail;
    const grantedToken = signPending(grantedPayload, 600);
    res.json({ message: 'Code verified.', grantedToken });
  } catch (err) { res.status(500).json({ error: 'Verification failed.' }); }
});

app.post('/api/auth/verify-current-password', authenticate, async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.status(400).json({ error: 'Password required' });
    if (!userHasPasswordIdentity(req.user)) return res.status(400).json({ error: 'This account has no password yet. Use Set Password instead.' });
    // 400 (not 401): a wrong password is not a dead session, and the frontend signs out on 401.
    const { error } = await makeProbeClient().auth.signInWithPassword({ email: req.user.email, password });
    if (error) return res.status(400).json({ error: 'Current password is incorrect' });
    res.json({ valid: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/auth/change-password', authenticate, async (req, res) => {
  try {
    const { currentPassword, newPassword, grantedToken } = req.body;
    const g = verifyPending(grantedToken);
    if (!g || g.type !== 'granted' || g.action !== 'change-password' || g.userId !== req.user.id)
      return res.status(400).json({ error: 'Please verify your code first.' });
    const hadPassword = userHasPasswordIdentity(req.user);
    if (hadPassword) {
      if (!currentPassword) return res.status(400).json({ error: 'Current password is required' });
      const { error: si } = await makeProbeClient().auth.signInWithPassword({ email: req.user.email, password: currentPassword });
      if (si) return res.status(400).json({ error: 'Current password is incorrect' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8 || !/[a-zA-Z]/.test(newPassword) || !/\d/.test(newPassword))
      return res.status(400).json({ error: 'Password must be at least 8 characters with letters and numbers' });
    if (hadPassword && newPassword === currentPassword) return res.status(400).json({ error: 'New password must be different from current password' });

    const attrs = { password: newPassword };
    if (!hadPassword) attrs.app_metadata = { ...(req.user.app_metadata || {}), has_password: true };
    // Admin update: the service client has no user session, so auth.updateUser() fails with "Auth session missing".
    const { error: upErr } = await supabase.auth.admin.updateUserById(req.user.id, attrs);
    if (upErr) throw upErr;

    await revokeOtherSessions(req);
    res.json({ message: 'Password changed successfully. Other devices have been signed out.' });
  } catch (err) {
    log(`[CHANGE-PASSWORD] ❌ Error: ${err.message}`, 'error');
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/change-email', authenticate, async (req, res) => {
  try {
    const { newEmail, grantedToken } = req.body;
    const g = verifyPending(grantedToken);
    if (!g || g.type !== 'granted' || g.action !== 'change-email' || g.userId !== req.user.id)
      return res.status(400).json({ error: 'Please verify your code first.' });
    const finalNewEmail = String(g.newEmail || newEmail || '').trim().toLowerCase();
    if (!isValidEmail(finalNewEmail)) return res.status(400).json({ error: 'Invalid new email address' });
    if (finalNewEmail === (req.user.email || '').toLowerCase()) return res.status(400).json({ error: 'New email must be different from your current email' });
    const taken = await isEmailTakenByOther(finalNewEmail, req.user.id);
    if (taken) return res.status(400).json({ error: 'This email is already registered to another account' });
    const { error: uErr } = await supabase.auth.admin.updateUserById(req.user.id, { email: finalNewEmail, email_confirm: true });
    if (uErr) throw uErr;
    res.json({ message: 'Email changed successfully.', newEmail: finalNewEmail });
  } catch (err) {
    log(`[CHANGE-EMAIL] ❌ Error: ${err.message}`, 'error');
    res.status(500).json({ error: err.message });
  }
});

// POST (not DELETE): many proxies strip request bodies from DELETE, which would drop the grantedToken.
app.post('/api/auth/delete-account', authenticate, async (req, res) => {
  try {
    const { grantedToken } = req.body || {};
    const g = verifyPending(grantedToken);
    if (!g || g.type !== 'granted' || g.action !== 'delete-account' || g.userId !== req.user.id)
      return res.status(400).json({ error: 'Please verify your code first.' });

    const uid = req.user.id;
    const chunk = (arr, n = 100) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };
    const failures = [];
    const step = async (name, fn) => {
      try { const r = await fn(); if (r && r.error) throw r.error; }
      catch (e) { failures.push(name); log(`[DELETE-ACCOUNT] ${name} failed: ${e.message}`, 'error'); }
    };

    // 1) conversations -> shared links + messages first (foreign keys), then the conversations
    const { data: convs, error: convErr } = await supabase.from('conversations').select('id').eq('user_id', uid);
    if (convErr) throw convErr;
    const convIds = (convs || []).map(c => c.id);
    for (const ids of chunk(convIds)) {
      await step('shared_links', () => supabase.from('shared_links').delete().in('conversation_id', ids));
      await step('messages', () => supabase.from('messages').delete().in('conversation_id', ids));
    }
    await step('conversations', () => supabase.from('conversations').delete().eq('user_id', uid));

    // 2) uploaded files: storage objects (best effort) + rows
    try {
      const { data: fileRows } = await supabase.from('files').select('storage_path').eq('user_id', uid);
      const paths = new Set((fileRows || []).map(f => f.storage_path).filter(Boolean));
      try {
        const { data: listed } = await supabase.storage.from(storageBucket).list(uid, { limit: 1000 });
        (listed || []).forEach(o => { if (o && o.name) paths.add(`${uid}/${o.name}`); });
      } catch (e) { log(`[DELETE-ACCOUNT] storage list warning: ${e.message}`, 'warn'); }
      for (const part of chunk([...paths], 100)) {
        const { error: rmErr } = await supabase.storage.from(storageBucket).remove(part);
        if (rmErr) log(`[DELETE-ACCOUNT] storage remove warning: ${rmErr.message}`, 'warn');
      }
    } catch (e) { log(`[DELETE-ACCOUNT] storage cleanup warning: ${e.message}`, 'warn'); }
    await step('files', () => supabase.from('files').delete().eq('user_id', uid));

    // 3) sessions + profile
    await step('sessions', () => supabase.from('sessions').delete().eq('user_id', uid));
    await step('profiles', () => supabase.from('profiles').delete().eq('id', uid));

    if (failures.length) {
      return res.status(500).json({ error: 'We could not remove all of your data, so your account was NOT deleted. Please try again.' });
    }

    // 4) finally the auth user itself
    const { error: delErr } = await supabase.auth.admin.deleteUser(uid);
    if (delErr) throw delErr;
    log(`[DELETE-ACCOUNT] Account ${uid} deleted`, 'info');
    res.json({ message: 'Account deleted successfully' });
  } catch (err) {
    log(`[DELETE-ACCOUNT] ❌ Error: ${err.message}`, 'error');
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/2fa/enable', authenticate, async (req, res) => {
  try {
    await ensureProfileRow(req.user);
    const { data: profile } = await supabase.from('profiles').select('two_factor_enabled').eq('id', req.user.id).single();
    if (profile?.two_factor_enabled) return res.status(400).json({ error: '2FA already enabled' });
    const secret = speakeasy.generateSecret({ length: 20, name: 'AgriDeepAI' });
    await supabase.from('profiles').update({ two_factor_secret: secret.base32 }).eq('id', req.user.id);
    const qrCodeDataUrl = await QRCode.toDataURL(secret.otpauth_url);
    res.json({ secret: secret.base32, otpauth_url: secret.otpauth_url, qrCodeDataUrl });
  } catch (err) { res.status(500).json({ error: 'Failed to enable 2FA' }); }
});

app.post('/api/auth/2fa/verify', authenticate, async (req, res) => {
  try {
    const { code } = req.body;
    const { data: profile } = await supabase.from('profiles').select('two_factor_secret').eq('id', req.user.id).single();
    if (!profile?.two_factor_secret) return res.status(400).json({ error: '2FA not initialized.' });
    const verified = speakeasy.totp.verify({ secret: profile.two_factor_secret, encoding: 'base32', token: code, window: 1 });
    if (!verified) return res.status(400).json({ error: 'Invalid code' });
    await supabase.from('profiles').update({ two_factor_enabled: true }).eq('id', req.user.id);
    res.json({ message: '2FA enabled successfully' });
  } catch (err) { res.status(500).json({ error: 'Failed to verify 2FA' }); }
});

app.post('/api/auth/2fa/disable', authenticate, async (req, res) => {
  try {
    await supabase.from('profiles').update({ two_factor_enabled: false, two_factor_secret: null }).eq('id', req.user.id);
    res.json({ message: '2FA disabled successfully' });
  } catch (err) { res.status(500).json({ error: 'Failed to disable 2FA' }); }
});

app.get('/api/auth/sessions', authenticate, async (req, res) => {
  try {
    const ua = getRequestUa(req);
    const ip = getRequestIp(req);
    const { data: sessions, error } = await supabase.from('sessions').select('*').eq('user_id', req.user.id).order('last_active', { ascending: false });
    if (error) log(`sessions fetch error: ${error.message}`, 'warn');
    res.json({
      current: { user_agent: ua, ip, signed_in_at: new Date().toISOString(), email: req.user.email },
      all: sessions || [],
      account: { created_at: req.user.created_at, last_sign_in_at: req.user.last_sign_in_at, email: req.user.email },
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/auth/session-check', authenticate, async (req, res) => {
  try {
    const ua = getRequestUa(req);
    const ip = getRequestIp(req);
    const clientId = getClientId(req);
    if (clientId) {
      const { data, error } = await supabase.from('sessions').select('id').eq('user_id', req.user.id).eq('client_id', clientId).limit(1);
      if (error) log(`session-check error: ${error.message}`, 'warn');
      if (data && data.length > 0) return res.json({ valid: true });
    }
    const { data: byIpUa } = await supabase.from('sessions').select('id').eq('user_id', req.user.id).eq('ip', ip).eq('user_agent', ua).limit(1);
    if (byIpUa && byIpUa.length > 0) {
      if (clientId) await supabase.from('sessions').update({ client_id: clientId }).eq('id', byIpUa[0].id);
      return res.json({ valid: true });
    }
    return res.json({ valid: false });
  } catch (err) { return res.json({ valid: true, error: err.message }); }
});

app.delete('/api/auth/sessions/all', authenticate, async (req, res) => {
  try {
    const ua = getRequestUa(req);
    const ip = getRequestIp(req);
    const clientId = getClientId(req);
    const { data: sessions } = await supabase.from('sessions').select('*').eq('user_id', req.user.id).order('last_active', { ascending: false });
    const list = sessions || [];
    const mine = clientId ? list.filter(s => s.client_id === clientId) : list.filter(s => s.ip === ip && s.user_agent === ua);
    const keepId = mine[0]?.id;
    const idsToDelete = list.filter(s => s.id !== keepId).map(s => s.id);
    if (idsToDelete.length > 0) await supabase.from('sessions').delete().in('id', idsToDelete);
    try { await supabase.auth.admin.signOut(req.token, 'others'); } catch (e) { log(`Supabase signOut(others) failed: ${e.message}`, 'warn'); }
    res.json({ message: 'All other sessions logged out', removed: idsToDelete.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/auth/sessions/current', authenticate, async (req, res) => {
  try {    const ua = getRequestUa(req);
    const ip = getRequestIp(req);
    const clientId = getClientId(req);
    const { data: sessions } = await supabase.from('sessions').select('*').eq('user_id', req.user.id);
    const list = sessions || [];
    const mine = clientId ? list.filter(s => s.client_id === clientId) : list.filter(s => s.ip === ip && s.user_agent === ua);
    if (mine[0]?.id) await supabase.from('sessions').delete().eq('id', mine[0].id).eq('user_id', req.user.id);
    res.json({ message: 'Current session removed' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/auth/sessions/:id', authenticate, async (req, res) => {
  try {
    await supabase.from('sessions').delete().eq('id', req.params.id).eq('user_id', req.user.id);
    res.json({ message: 'Session removed' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/auth/me', authenticate, async (req, res) => {
  try {
    const { data: profile } = await supabase.from('profiles').select('*').eq('id', req.user.id).single();
    res.json({ user: req.user, profile, hasPassword: userHasPasswordIdentity(req.user) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/config', (req, res) => res.json({
  supabaseUrl: process.env.SUPABASE_URL,
  supabaseAnonKey: process.env.SUPABASE_ANON_KEY,
  googleEnabled: GOOGLE_OAUTH_ENABLED,
}));

// ==================================================================
// IMAGE GENERATION ENGINE
// ==================================================================
async function uploadGeneratedImage(buffer, mimeType = 'image/jpeg') {
  const ext = mimeType.includes('png') ? 'png' : 'jpg';
  const fileName = `gen-${Date.now()}-${Math.random().toString(36).substring(2, 8)}.${ext}`;
  const filePath = `generated/${fileName}`;
  const { error } = await supabase.storage.from(storageBucket).upload(filePath, buffer, { contentType: mimeType, upsert: false });
  if (error) throw error;
  const { data } = supabase.storage.from(storageBucket).getPublicUrl(filePath);
  return data.publicUrl;
}

async function generateImageWithCloudflare(prompt) {
  if (!CLOUDFLARE_ACCOUNT_ID || !CLOUDFLARE_API_TOKEN) throw new Error('Cloudflare not configured');
  const url = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
  const res = await axios.post(url, { prompt, steps: 4 }, {
    headers: {
      'Authorization': `Bearer ${CLOUDFLARE_API_TOKEN}`,
      'Content-Type': 'application/json',
    },
    responseType: 'arraybuffer',
    timeout: 60000,
  });
  const ct = res.headers['content-type'] || '';
  let buffer;
  if (ct.includes('application/json')) {
    const json = JSON.parse(Buffer.from(res.data).toString('utf-8'));
    if (json.success === false) {
      const errMsg = json.errors?.[0]?.message || 'Unknown Cloudflare error';
      throw new Error(`Cloudflare: ${errMsg}`);
    }
    const b64 = json?.result?.image || json?.image;
    if (!b64) throw new Error('No image in Cloudflare JSON response');
    buffer = Buffer.from(b64, 'base64');
  } else {
    buffer = Buffer.from(res.data);
  }
  if (buffer.length < 1000) throw new Error('Cloudflare returned too small a response');
  const publicUrl = await uploadGeneratedImage(buffer, 'image/jpeg');
  return { url: publicUrl, provider: 'cloudflare' };
}

async function generateImageWithPollinations(prompt) {
  if (!POLLINATIONS_API_KEY) throw new Error('POLLINATIONS_API_KEY not set');
  const res = await axios.post('https://gen.pollinations.ai/v1/images/generations', {
    model: 'flux',
    prompt,
    n: 1,
    size: '1024x1024',
    response_format: 'b64_json',
  }, {
    headers: {
      'Authorization': `Bearer ${POLLINATIONS_API_KEY}`,
      'Content-Type': 'application/json',
    },
    timeout: 90000,
  });
  const b64 = res.data?.data?.[0]?.b64_json || res.data?.data?.[0]?.url;
  if (!b64) throw new Error('No image in Pollinations response');
  let buffer;
  if (b64.startsWith('http')) {
    const imgRes = await axios.get(b64, { responseType: 'arraybuffer', timeout: 60000 });
    buffer = Buffer.from(imgRes.data);
  } else {
    buffer = Buffer.from(b64, 'base64');
  }
  if (buffer.length < 1000) throw new Error('Pollinations returned too small a response');
  const publicUrl = await uploadGeneratedImage(buffer, 'image/jpeg');
  return { url: publicUrl, provider: 'pollinations' };
}

async function generateImage(prompt) {
  const errors = [];
  const providers = [
    { id: 'cloudflare', fn: () => generateImageWithCloudflare(prompt) },
    { id: 'pollinations', fn: () => generateImageWithPollinations(prompt) },
  ];
  for (const p of providers) {
    try {
      const result = await p.fn();
      log(`🎨 Image generated via ${result.provider}`, 'info');
      return result;
    } catch (e) {
      log(`Image gen (${p.id}) failed: ${String(e.message).slice(0, 200)}`, 'warn');
      errors.push(`${p.id}: ${e.message}`);
    }
  }
  throw new Error(`All image providers failed: ${errors.join(' | ')}`);
}

app.post('/api/chat/generate-image', async (req, res) => {
  try {
    const { prompt } = req.body;
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'Please provide a description for the image' });
    }
    const cleanPrompt = prompt.trim().substring(0, 800);
    const result = await generateImage(cleanPrompt);
    res.json({
      url: result.url,
      provider: result.provider,
      prompt: cleanPrompt,
      generated_at: new Date().toISOString(),
    });
  } catch (err) {
    log(`generate-image error: ${err.message}`, 'error');
    res.status(500).json({ error: 'Image generation failed. Please try again.' });
  }
});

// ==================================================================
// CHAT
// ==================================================================
function buildChatMessages(messages, systemPrompt = SYSTEM_PROMPT, excludeId = null) {
  const history = messages
    .filter(m => (m.role === 'user' || m.role === 'assistant') && m.content && String(m.content).trim())
    .map(m => {
      let content = String(m.content || '');
      if (m.files?.length && m.id !== excludeId) {
        const names = m.files.map(f => f.filename || 'file').join(', ');
        content = `[User attached: ${names}]\n${content}`;
      }
      return { role: m.role, content };
    });
  return [{ role: 'system', content: systemPrompt }, ...history];
}
async function enrichWithWebSearch(query) {
  if (!TAVILY_API_KEY) return query;
  const sr = await tavilySearch(query);
  if (sr?.answer) return `${query}\n\n[Current web information, use if relevant]\n${sr.answer}`;
  return query;
}
async function extractTextFromFile(file) {
  try {
    if (file.mimetype === 'application/pdf') { const data = await pdfParse(file.buffer); return (data.text || '').trim().substring(0, 8000); }
    if (file.mimetype.startsWith('text/')) return file.buffer.toString('utf-8').substring(0, 8000);
    if (file.mimetype.startsWith('image/')) return (await ocrImage(file.buffer, file.originalname, file.mimetype)) || '';
    return '';
  } catch (err) { log(`Text extraction error: ${err.message}`, 'warn'); return ''; }
}

app.post('/api/chat/title', async (req, res) => {
  try {
    const { message } = req.body;
    if (!message || typeof message !== 'string' || !message.trim()) return res.status(400).json({ error: 'Message required' });
    const title = await generateChatTitle(message);
    res.json({ title });
  } catch (err) {
    log(`Title endpoint error: ${err.message}`, 'warn');
    res.status(500).json({ error: 'Failed to generate title' });
  }
});

app.post('/api/chat/guest', async (req, res) => {
  try {
    const { messages, image } = req.body;
    if (!Array.isArray(messages) || messages.length === 0) return res.status(400).json({ error: 'Messages required' });

    const hasImage = !!(image && image.base64 && image.mimeType);
    const lastUser = [...messages].reverse().find(m => m.role === 'user');
    if (!lastUser) return res.status(400).json({ error: 'No user message' });

    if (!hasImage && lastUser.content) {
      const imgResult = await handleImageRequestInChat(lastUser.content, res);
      if (imgResult.handled) return;
    }

    if (await tryIdentityShortcut(messages, res, hasImage)) return;

    let imageData = null;
    let extractedText = '';
    if (hasImage) {
      imageData = { base64: image.base64, mimeType: image.mimeType };
      try {
        const buf = Buffer.from(image.base64, 'base64');
        const ocr = await ocrImage(buf, image.filename || 'image.jpg', image.mimeType);
        if (ocr) extractedText = ocr;
      } catch (e) { log(`Guest OCR failed: ${e.message}`, 'warn'); }
    }

    let enrichedPrompt = await enrichWithWebSearch(lastUser.content || '');
    if (!enrichedPrompt || !enrichedPrompt.trim()) {
      enrichedPrompt = hasImage ? 'Please look at the attached image.' : (lastUser.content || '');
    }
    if (hasImage) {
      const filename = image.filename ? ` (filename: ${image.filename})` : '';
      let note = `\n\n[The user has attached an image${filename}.`;
      if (extractedText) note += ` Text extracted from it via OCR:\n---\n${extractedText}\n---`;
      else note += ' No text could be extracted via OCR (the image may not contain text).';
      note += ' ALWAYS acknowledge the image and provide an agriculture/livestock-related analysis.]';
      enrichedPrompt += note;
    }

    const withoutLast = messages.slice(0, messages.lastIndexOf(lastUser));
    const chatMessages = buildChatMessages([...withoutLast, { role: 'user', content: enrichedPrompt }]);
    await streamAI(chatMessages, res, imageData);
  } catch (err) {
    log(`Guest chat error: ${err.message}`, 'error');
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else res.write(`event: error\ndata: ${JSON.stringify({ error: err.message })}\n\n`);
  }
});

app.get('/api/chat/conversations', authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase.from('conversations').select('*').eq('user_id', req.user.id).order('updated_at', { ascending: false });
    if (error) throw error;
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/chat/conversations', authenticate, async (req, res) => {
  try {
    const { title } = req.body;
    const { data, error } = await supabase.from('conversations').insert({ user_id: req.user.id, title: title || 'New Chat' }).select().single();
    if (error) throw error;
    res.status(201).json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.put('/api/chat/conversations/:id', authenticate, async (req, res) => {
  try {
    const { id } = req.params; const { title, pinned, archived } = req.body;
    const updates = { updated_at: new Date().toISOString() };
    if (title !== undefined) updates.title = title;
    if (pinned !== undefined) updates.pinned = pinned;
    if (archived !== undefined) updates.archived = archived;
    const { data, error } = await supabase.from('conversations').update(updates).eq('id', id).eq('user_id', req.user.id).select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.delete('/api/chat/conversations/:id', authenticate, async (req, res) => {
  try {
    await supabase.from('conversations').delete().eq('id', req.params.id).eq('user_id', req.user.id);
    res.json({ message: 'Deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/api/chat/conversations/:id/messages', authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase.from('messages').select('*').eq('conversation_id', req.params.id).order('created_at', { ascending: true });
    if (error) throw error;
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/chat/conversations/:id/messages', authenticate, uploadAttachments, async (req, res) => {
  try {
    const conversationId = req.params.id;
    const { message } = req.body;
    const files = req.files || [];
    const { data: conv } = await supabase.from('conversations').select('id, title').eq('id', conversationId).eq('user_id', req.user.id).single();
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });

    if (!files.length && message) {
      const userMessageData = { conversation_id: conversationId, role: 'user', content: message };
      await supabase.from('messages').insert(userMessageData);

      if (conv.title === 'New Chat' || !conv.title) {
        const newTitle = await generateChatTitle(message);
        await supabase.from('conversations').update({ title: newTitle }).eq('id', conversationId);
      }

      const imgResult = await handleImageRequestInChat(message, res, {
        onImageDone: async (result, prompt, intro) => {
          const imageFile = {
            filename: `generated-${Date.now()}.jpg`,
            mime_type: 'image/jpeg',
            public_url: result.url,
            generated: true,
          };
          await supabase.from('messages').insert({
            conversation_id: conversationId,
            role: 'assistant',
            content: intro,
            files: [imageFile],
            versions: [intro],
            current_version_index: 0,
          });
          await supabase.from('conversations').update({ updated_at: new Date().toISOString() }).eq('id', conversationId);
        },
      });
      if (imgResult.handled) return;
    }

    if (message && files.length === 0 && (isCreatorQuestion(message) || isGreetingOnly(message))) {
      const { data: recent } = await supabase.from('messages')
        .select('id, content').eq('conversation_id', conversationId).eq('role', 'user')
        .order('created_at', { ascending: false }).limit(1).single();
      if (!recent || recent.content !== message) {
        await supabase.from('messages').insert({ conversation_id: conversationId, role: 'user', content: message });
      }
      let reply;
      if (isCreatorQuestion(message)) reply = buildCreatorReply(message);
      else reply = buildGreetingReply(message);
      await supabase.from('messages').insert({ conversation_id: conversationId, role: 'assistant', content: reply, versions: [reply], current_version_index: 0 });
      if (conv.title === 'New Chat' || !conv.title) {
        const newTitle = await generateChatTitle(message);
        await supabase.from('conversations').update({ title: newTitle, updated_at: new Date().toISOString() }).eq('id', conversationId);
      } else {
        await supabase.from('conversations').update({ updated_at: new Date().toISOString() }).eq('id', conversationId);
      }
      return streamSimpleText(res, reply);
    }

    let filesMeta = [], imageData = null, extractedText = '';
    for (const file of files) {
      const fileExt = file.originalname.split('.').pop();
      const fileName = `${Date.now()}-${Math.random().toString(36).substring(2, 8)}.${fileExt}`;
      const filePath = `${req.user.id}/${fileName}`;
      const { error: upErr } = await supabase.storage.from(storageBucket).upload(filePath, file.buffer, { contentType: file.mimetype });
      if (upErr) log(`Storage upload error: ${upErr.message}`, 'warn');
      const { data: pu } = supabase.storage.from(storageBucket).getPublicUrl(filePath);
      filesMeta.push({ filename: file.originalname, storage_path: filePath, mime_type: file.mimetype, size: file.size, public_url: pu.publicUrl });
      await supabase.from('files').insert({ user_id: req.user.id, filename: file.originalname, storage_path: filePath, mime_type: file.mimetype, size: file.size });
      if (!imageData && file.mimetype.startsWith('image/') && file.size < 4 * 1024 * 1024) imageData = { base64: file.buffer.toString('base64'), mimeType: file.mimetype };
      const txt = await extractTextFromFile(file);
      if (txt) extractedText += (extractedText ? '\n\n' : '') + txt;
    }

    let alreadyInserted = false;
    if (!files.length && message) {
      const { data: recent } = await supabase.from('messages')
        .select('id, content').eq('conversation_id', conversationId).eq('role', 'user')
        .order('created_at', { ascending: false }).limit(1).single();
      if (recent && recent.content === message) alreadyInserted = true;
    }
    if (!alreadyInserted) {
      const messageData = { conversation_id: conversationId, role: 'user', content: message || '' };
      if (filesMeta.length > 0) messageData.files = filesMeta;
      const { error: userMsgErr } = await supabase.from('messages').insert(messageData);
      if (userMsgErr) log(`User message insert error: ${userMsgErr.message}`, 'error');

      if ((conv.title === 'New Chat' || !conv.title) && message) {
        const newTitle = await generateChatTitle(message);
        await supabase.from('conversations').update({ title: newTitle }).eq('id', conversationId);
      }
    }

    const { data: history } = await supabase.from('messages').select('*').eq('conversation_id', conversationId).order('created_at', { ascending: true });
    const aiMessages = history.map(m => ({ id: m.id, role: m.role, content: m.content, files: m.files }));

    let enrichedPrompt = await enrichWithWebSearch(message || 'agriculture update');
    if (!enrichedPrompt || !enrichedPrompt.trim()) enrichedPrompt = message || '';

    if (filesMeta.length > 0) {
      const imageFiles = filesMeta.filter(f => f.mime_type?.startsWith('image/'));
      const otherFiles = filesMeta.filter(f => !f.mime_type?.startsWith('image/'));
      const parts = [];
      if (imageFiles.length) parts.push(`${imageFiles.length} image${imageFiles.length > 1 ? 's' : ''} (${imageFiles.map(f => f.filename).join(', ')})`);
      if (otherFiles.length) parts.push(`${otherFiles.length} document${otherFiles.length > 1 ? 's' : ''} (${otherFiles.map(f => f.filename).join(', ')})`);
      let note = `\n\n[User attached: ${parts.join(' and ')}.`;
      if (extractedText) note += ` Content extracted from the attachment(s):\n---\n${extractedText}\n---`;
      else note += ' No text could be extracted from the attachment(s).';
      note += ' ALWAYS acknowledge the attachment(s) and provide agriculture/livestock-relevant analysis.]';
      enrichedPrompt += note;
    }

    const withoutLast = aiMessages.slice(0, -1);
    const chatMessages = buildChatMessages([...withoutLast, { role: 'user', content: enrichedPrompt, id: 'current' }], SYSTEM_PROMPT, 'current');

    await streamAI(chatMessages, res, imageData, async (full) => {
      const { error: aiMsgErr } = await supabase.from('messages').insert({ conversation_id: conversationId, role: 'assistant', content: full, versions: [full], current_version_index: 0 });
      if (aiMsgErr) log(`Assistant message insert error: ${aiMsgErr.message}`, 'error');
      await supabase.from('conversations').update({ updated_at: new Date().toISOString() }).eq('id', conversationId);
    });
  } catch (err) {
    log(`Send message error: ${err.message}`, 'error');
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else res.write(`event: error\ndata: ${JSON.stringify({ error: err.message })}\n\n`);
  }
});

app.post('/api/chat/conversations/:id/regenerate', authenticate, async (req, res) => {
  try {
    const conversationId = req.params.id;
    const { messageIndex } = req.body;
    const { data: all } = await supabase.from('messages').select('*').eq('conversation_id', conversationId).order('created_at', { ascending: true });
    if (messageIndex >= all.length || all[messageIndex].role !== 'assistant') return res.status(400).json({ error: 'Invalid index' });
    const idsToDelete = all.slice(messageIndex).map(m => m.id);
    if (idsToDelete.length) await supabase.from('messages').delete().in('id', idsToDelete);
    const { data: remaining } = await supabase.from('messages').select('*').eq('conversation_id', conversationId).order('created_at', { ascending: true });
    if (!remaining.length || remaining[remaining.length - 1].role !== 'user') return res.status(400).json({ error: 'No user message' });
    const chatMessages = buildChatMessages(remaining);
    await streamAI(chatMessages, res, null, async (full) => {
      await supabase.from('messages').insert({ conversation_id: conversationId, role: 'assistant', content: full });
      await supabase.from('conversations').update({ updated_at: new Date().toISOString() }).eq('id', conversationId);
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/chat/messages/:id', authenticate, async (req, res) => {
  try {
    const { id } = req.params;
    const { content, truncate } = req.body;
    const { data: msg } = await supabase.from('messages').select('*, conversation_id, conversations(user_id)').eq('id', id).single();
    if (!msg || msg.conversations.user_id !== req.user.id) return res.status(403).json({ error: 'Unauthorized' });
    if (msg.role !== 'user') return res.status(400).json({ error: 'Only user messages can be edited' });
    await supabase.from('messages').update({ content }).eq('id', id);
    if (truncate) {
      const { data: later } = await supabase.from('messages').select('id').eq('conversation_id', msg.conversation_id).gt('created_at', msg.created_at);
      if (later.length) await supabase.from('messages').delete().in('id', later.map(m => m.id));
      await supabase.from('conversations').update({ updated_at: new Date().toISOString() }).eq('id', msg.conversation_id);
    }
    res.json({ message: 'Updated' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/chat/messages/:id/sync-versions', authenticate, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      userMessageContent, userMessageFiles,
      versions, versionFiles, aiReplies, aiFiles, currentVersionIndex,
      assistantContent, assistantFiles,
    } = req.body || {};

    const { data: msg, error: mErr } = await supabase
      .from('messages')
      .select('*, conversation_id, conversations(user_id)')
      .eq('id', id)
      .single();
    if (mErr || !msg) return res.status(404).json({ error: 'Message not found' });
    if (msg.conversations?.user_id !== req.user.id) return res.status(403).json({ error: 'Unauthorized' });
    if (msg.role !== 'user') return res.status(400).json({ error: 'Only user messages can be synced' });

    const update = {
      content: (typeof userMessageContent === 'string') ? userMessageContent : (msg.content || ''),
      versions: Array.isArray(versions) && versions.length > 0 ? versions : [userMessageContent || msg.content || ''],
      version_files: Array.isArray(versionFiles) ? versionFiles : [],
      ai_replies: Array.isArray(aiReplies) ? aiReplies : [],
      ai_files: Array.isArray(aiFiles) ? aiFiles : [],
      current_version_index: Number.isInteger(currentVersionIndex) ? currentVersionIndex : 0,
    };
    if (Array.isArray(userMessageFiles)) update.files = userMessageFiles;

    const { error: uErr } = await supabase.from('messages').update(update).eq('id', id);
    if (uErr) throw uErr;

    await supabase.from('messages').delete()
      .eq('conversation_id', msg.conversation_id)
      .gt('created_at', msg.created_at);

    let assistantMessageId = null;
    if (typeof assistantContent === 'string' && assistantContent.trim()) {
      const assistantRow = {
        conversation_id: msg.conversation_id,
        role: 'assistant',
        content: assistantContent,
        versions: [assistantContent],
        current_version_index: 0,
      };
      if (Array.isArray(assistantFiles) && assistantFiles.length) assistantRow.files = assistantFiles;
      const { data: aData, error: aErr } = await supabase.from('messages').insert(assistantRow).select().single();
      if (aErr) throw aErr;
      assistantMessageId = aData.id;
    }

    await supabase.from('conversations').update({ updated_at: new Date().toISOString() }).eq('id', msg.conversation_id);

    log(`[SYNC-VERSIONS] message ${id} → ${update.versions.length} versions, currentIndex ${update.current_version_index}`, 'debug');
    res.json({ ok: true, assistantMessageId });
  } catch (err) {
    log(`[SYNC-VERSIONS] ❌ ${err.message}`, 'error');
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/chat/share/:id', authenticate, async (req, res) => {
  try {
    const { id } = req.params;
    const { data: conv } = await supabase.from('conversations').select('id').eq('id', id).eq('user_id', req.user.id).single();
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    const token = crypto.randomBytes(16).toString('hex');
    const { error } = await supabase.from('shared_links').insert({ conversation_id: id, token }).select().single();
    if (error) throw error;
    res.json({ url: `${process.env.FRONTEND_URL}/share/${token}` });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/share/guest', async (req, res) => {
  try {
    const { messages } = req.body;
    if (!messages?.length) return res.status(400).json({ error: 'No messages to share' });
    const token = crypto.randomBytes(16).toString('hex');
    const { error } = await supabase.from('guest_shares').insert({ token, messages }).select().single();
    if (error) throw error;
    res.json({ url: `${process.env.FRONTEND_URL}/share/${token}` });
  } catch (err) { res.status(500).json({ error: 'Failed to generate share link.' }); }
});

app.get('/api/share/:token', async (req, res) => {
  try {
    const { token } = req.params;
    let { data } = await supabase.from('shared_links').select('conversation_id').eq('token', token).single();
    if (data?.conversation_id) {
      const { data: msgs } = await supabase.from('messages').select('*').eq('conversation_id', data.conversation_id).order('created_at', { ascending: true });
      return res.json({ messages: msgs || [] });
    }
    const { data: guestData, error: ge } = await supabase.from('guest_shares').select('messages').eq('token', token).single();
    if (ge || !guestData) return res.status(404).json({ error: 'Share not found' });
    res.json({ messages: guestData.messages });
  } catch (err) { res.status(500).json({ error: 'Error retrieving shared messages' }); }
});

// ==================================================================
// SERVE FRONTEND
// ==================================================================
const frontendPath = path.join(__dirname, '../frontend');

app.get('/share/*', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(path.join(frontendPath, 'share.html'));
});
app.use(express.static(frontendPath, {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('.css') || filePath.endsWith('.js')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  }
}));
app.get('*', (req, res) => res.sendFile(path.join(frontendPath, 'index.html')));

app.listen(PORT, () => {
  log(`🚀 AgriDeepAI running on port ${PORT}`, 'info');
  log(`Text: Groq→FHRouter→OpenRouter | Vision: OpenRouter (${OPENROUTER_VISION_MODELS.length} models)`, 'info');
  log(`Image gen: ${IMAGE_GEN_PROVIDERS.filter(p => p.enabled).map(p => p.id).join(' → ') || 'none'} (in-chat, topic-guarded)`, 'info');
  log(`Pollinations: ${POLLINATIONS_API_KEY ? 'clean (no watermark)' : 'watermarked'}`, 'info');
  log(`OCR: ${OCR_SPACE_API_KEY ? 'enabled' : 'disabled'} | Tavily: ${TAVILY_API_KEY ? 'enabled' : 'disabled'}`, 'info');
  log(`JWT_SECRET: ${process.env.JWT_SECRET ? 'set' : 'DEFAULT — set JWT_SECRET in env!'}`, process.env.JWT_SECRET ? 'info' : 'warn');
  log(`Session Timeout: ${SESSION_MAX_AGE_DAYS} days`, 'info');
  log(`Google sign-in: ${GOOGLE_OAUTH_ENABLED ? 'enabled' : 'disabled (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)'}`, 'info');
  if (GOOGLE_OAUTH_ENABLED) log(`Google redirect URL to allowlist in Supabase: ${process.env.FRONTEND_URL || '(set FRONTEND_URL in .env)'}`, 'info');
});
