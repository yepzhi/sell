/**
 * Yepzhi Sell — Cloudflare Worker API + Static Assets Router
 * Replicates Sellbird's 6-stage pipeline, deterministic priority engine,
 * 15-minute heartbeat ledger, and mandatory Human-in-the-Loop Approval Gate.
 * Zero observability cost ($0), D1 SQLite storage, mounted at yepzhi.com/sell.
 */

const BASE_PATH = "/sell";
const AUTH_WINDOW_MS = 10 * 60 * 1000;
const AUTH_LOCK_MS = 15 * 60 * 1000;
const AUTH_MAX_FAILURES = 5;

const PUBLIC_ORIGIN_ALLOWLIST = new Set([
  "https://yepzhi.com",
  "https://www.yepzhi.com",
  "https://jovenesstem.com",
  "https://www.jovenesstem.com",
  "https://stemos.org",
  "https://www.stemos.org",
  "http://127.0.0.1:8787",
  "http://localhost:8787"
]);

function uid(prefix = "id") {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${Date.now().toString(36)}_${hex}`;
}

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allowed = PUBLIC_ORIGIN_ALLOWLIST.has(origin) ? origin : "https://yepzhi.com";
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Engine-Token",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  };
}

function json(data, status = 200, request = null, extraHeaders = {}) {
  const headers = request ? corsHeaders(request) : { "Content-Type": "application/json; charset=utf-8" };
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, ...extraHeaders }
  });
}

async function hmacSign(secret, payload) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function getPinSecret(env) {
  return (env && env.ADMIN_PIN && String(env.ADMIN_PIN).trim()) || "";
}

function getEngineSecret(env) {
  return (env && env.ENGINE_TOKEN && String(env.ENGINE_TOKEN).trim()) || "";
}

async function issueSessionToken(env) {
  const secret = getPinSecret(env);
  if (!secret) throw new Error("ADMIN_PIN secret not configured");
  const exp = Date.now() + 7 * 24 * 60 * 60 * 1000;
  const payload = `sell:${exp}`;
  const sig = await hmacSign(secret, payload);
  return `${payload}:${sig}`;
}

async function verifyAuth(request, env) {
  const engineToken = request.headers.get("X-Engine-Token") || "";
  const expectedEngine = getEngineSecret(env);
  if (engineToken && expectedEngine && timingSafeEqual(engineToken, expectedEngine)) {
    return { ok: true, role: "engine" };
  }

  const secret = getPinSecret(env);
  if (!secret) return { ok: false };

  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return { ok: false };

  const parts = token.split(":");
  if (parts.length !== 3 || parts[0] !== "sell") return { ok: false };
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || Date.now() > exp) return { ok: false };

  const expectedSig = await hmacSign(secret, `${parts[0]}:${parts[1]}`);
  if (!timingSafeEqual(parts[2], expectedSig)) return { ok: false };
  return { ok: true, role: "admin" };
}

async function checkRateLimitD1(db, key) {
  const now = Date.now();
  const row = await db.prepare("SELECT failures, window_start, locked_until FROM auth_rate_limits WHERE key = ?").bind(key).first();
  if (!row) return { blocked: false };
  if (row.locked_until && now < row.locked_until) {
    return { blocked: true, retryAfter: Math.max(1, Math.ceil((row.locked_until - now) / 1000)) };
  }
  if (now - row.window_start > AUTH_WINDOW_MS) {
    await db.prepare("DELETE FROM auth_rate_limits WHERE key = ?").bind(key).run();
    return { blocked: false };
  }
  if (row.failures >= AUTH_MAX_FAILURES) {
    return { blocked: true, retryAfter: Math.max(1, Math.ceil((row.window_start + AUTH_WINDOW_MS - now) / 1000)) };
  }
  return { blocked: false };
}

async function recordFailureD1(db, key) {
  const now = Date.now();
  const row = await db.prepare("SELECT failures, window_start FROM auth_rate_limits WHERE key = ?").bind(key).first();
  if (!row || now - row.window_start > AUTH_WINDOW_MS) {
    await db.prepare(
      "INSERT INTO auth_rate_limits (key, failures, window_start, locked_until) VALUES (?, 1, ?, 0) ON CONFLICT(key) DO UPDATE SET failures = 1, window_start = excluded.window_start, locked_until = 0"
    ).bind(key, now).run();
    return 1;
  }
  const nextFailures = Number(row.failures) + 1;
  const lockedUntil = nextFailures >= AUTH_MAX_FAILURES ? now + AUTH_LOCK_MS : 0;
  await db.prepare("UPDATE auth_rate_limits SET failures = ?, locked_until = ? WHERE key = ?")
    .bind(nextFailures, lockedUntil, key).run();
  return nextFailures;
}

async function clearFailuresD1(db, key) {
  await db.prepare("DELETE FROM auth_rate_limits WHERE key = ?").bind(key).run();
}

async function auditLog(db, eventType, actor, ip, detail = "") {
  try {
    await db.prepare(
      "INSERT INTO security_audit_logs (event_type, actor, ip, detail) VALUES (?, ?, ?, ?)"
    ).bind(eventType, actor, String(ip || "").slice(0, 64), String(detail || "").slice(0, 300)).run();
  } catch {
    // Never break request flow if audit insert fails
  }
}

function isSafeExternalUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    if (
      h === "localhost" || h === "0.0.0.0" || h === "::1" || h.endsWith(".local") || h.endsWith(".internal") ||
      /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function getSettingsMap(db) {
  const rows = await db.prepare("SELECT key, value FROM settings").all();
  const map = {};
  for (const r of rows.results || []) map[r.key] = r.value;
  return map;
}

async function getTodaySentCount(db) {
  const row = await db.prepare(
    "SELECT COUNT(*) AS c FROM outbox WHERE status = 'sent' AND date(sent_at) = date('now')"
  ).first();
  return Number(row?.c || 0);
}

// ---------------------------------------------------------------------------
// Deterministic $0 Website Profiler (up to 3 HTTP fetches, zero model cost)
// ---------------------------------------------------------------------------
const SIGNAL_RULES = [
  { key: "stem_focus", label: "Menciona STEM / Ciencias / Robótica", re: /\b(stem|rob[oó]tica|ciencias|programaci[oó]n|laboratorio|tecnolog[ií]a)\b/i },
  { key: "english_program", label: "Programa bilingüe o de inglés", re: /\b(biling[uü]e|ingl[eé]s|english|toefl|toeic|cambridge|idiomas)\b/i },
  { key: "lms_digital", label: "Usa plataforma digital / LMS", re: /\b(moodle|classroom|canvas|blackboard|plataforma virtual|campus virtual)\b/i },
  { key: "industry_tech", label: "Manufactura / Semiconductores / Ingeniería", re: /\b(manufactura|semiconductores|automotriz|aeroespacial|ingenier[ií]a|industrial|maquiladora)\b/i },
  { key: "admissions_active", label: "Convocatoria o inscripciones activas", re: /\b(inscripciones|admisi[oó]n|nuevo ingreso|becas|convocatoria)\b/i },
  { key: "training_hr", label: "Capacitación / Talento / Vinculación", re: /\b(capacitaci[oó]n|vinculaci[oó]n|bolsa de trabajo|talento|certificaci[oó]n)\b/i }
];

function stripHtml(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractEmails(text) {
  const matches = String(text || "").match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
  const bad = /\.(png|jpg|jpeg|svg|webp|gif|css|js)$/i;
  const clean = [];
  for (const m of matches) {
    const low = m.toLowerCase();
    if (bad.test(low)) continue;
    if (low.includes("example.com") || low.includes("sentry.io") || low.includes("wixpress")) continue;
    if (!clean.includes(low)) clean.push(low);
  }
  return clean.slice(0, 5);
}

async function fetchPageSafe(url) {
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 5500);
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "User-Agent": "YepzhiSellProfiler/1.0 (+https://yepzhi.com/sell)" }
    });
    clearTimeout(t);
    if (!res.ok) return "";
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("text/html") && !ct.includes("text/plain")) return "";
    const text = await res.text();
    return text.slice(0, 60000);
  } catch {
    return "";
  }
}

async function profileWebsite(rawUrl) {
  let base = String(rawUrl || "").trim();
  if (!base) return { ok: false, reason: "Sin sitio web registrado", signals: [], emails: [], summary: "" };
  if (!/^https?:\/\//i.test(base)) base = `https://${base}`;
  if (!isSafeExternalUrl(base)) {
    return { ok: false, reason: "URL bloqueada por política SSRF (solo dominios públicos http/https)", signals: [], emails: [], summary: "" };
  }
  let origin;
  try {
    origin = new URL(base).origin;
  } catch {
    return { ok: false, reason: "URL inválida", signals: [], emails: [], summary: "" };
  }

  const urls = [base, `${origin}/contacto`, `${origin}/nosotros`];
  const pages = await Promise.all(urls.map(fetchPageSafe));
  const combinedHtml = pages.filter(Boolean).join("\n");
  if (!combinedHtml) {
    return { ok: false, reason: "No se pudo leer el sitio (timeout o bloqueo HTTP)", signals: [], emails: [], summary: "" };
  }

  const titleMatch = combinedHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripHtml(titleMatch[1]).slice(0, 140) : "";
  const plain = stripHtml(combinedHtml);
  const emails = extractEmails(combinedHtml);

  const signals = [];
  for (const rule of SIGNAL_RULES) {
    if (rule.re.test(plain)) signals.push(rule.label);
  }

  const summary = [title, plain.slice(0, 320)].filter(Boolean).join(" — ").slice(0, 420);
  return {
    ok: true,
    signals,
    emails,
    summary,
    domain: new URL(origin).hostname.replace(/^www\./, "")
  };
}

// ---------------------------------------------------------------------------
// AI Writer (yzai 35B MoE $0 -> Gemini optional -> Deterministic template)
// ---------------------------------------------------------------------------
async function generateColdEmail({ prospect, campaign, settings, env, channel = "email" }) {
  const isSocial = channel !== "email";
  const signals = (() => {
    try { return JSON.parse(prospect.signals_json || "[]"); } catch { return []; }
  })();

  const isStemos = campaign.product === "stemos";
  const isLot = campaign.product === "lot";
  const isBose = campaign.product === "bose";
  const productLabel = isStemos
    ? "stemOS (stemos.org)"
    : isLot
      ? "LOT (yepzhi.com/lot)"
      : isBose
        ? "Bose Hi-Def Parties (yepzhi.com/bose)"
        : "JóvenesSTEM (jovenesstem.com)";
  const roleLine = isBose
    ? "Eres un especialista comercial de eventos y alianzas con salones/planners redactando un correo en frío breve, humano y sin relleno."
    : isLot
      ? "Eres un especialista comercial local redactando un correo en frío breve, cercano y práctico sin relleno comercial."
      : "Eres un especialista en alianzas educativas B2B redactando un correo en frío breve, humano y sin relleno comercial.";
  const senderRole = isBose
    ? "Fundador de Bose Hi-Def Parties (@hidefparties)"
    : isLot
      ? "Creador de LOT (yepzhi.com/lot)"
      : "Fundador de JóvenesSTEM y stemOS";
  const prompt = [
    roleLine,
    `Remitente: ${settings.sender_name || "Alberto Yépiz"}, ${senderRole}.`,
    `Producto: ${productLabel}`,
    `Propuesta de valor: ${campaign.value_prop}`,
    `CTA: ${campaign.cta}`,
    `Idioma: ${campaign.language === "en" ? "Inglés" : "Español (México, trato cordial y profesional)"}`,
    `Prospecto: ${prospect.org_name} (${prospect.org_type}, ${prospect.city || "México"})`,
    `Contacto: ${prospect.contact_name || "Equipo Directivo"} (${prospect.contact_role || "Dirección Académica"})`,
    `Sitio web: ${prospect.website || "No disponible"}`,
    `Señales detectadas en su web: ${signals.length ? signals.join("; ") : "Institución educativa/técnica en zona prioritaria"}`,
    `Resumen del sitio: ${prospect.profile_summary || "N/A"}`,
    `Reglas estrictas:`,
    isSocial
      ? `- Formato MENSAJE CORTO para ${channel === "whatsapp" ? "WhatsApp" : channel === "instagram" ? "DM de Instagram" : "Messenger de Facebook"}: máximo 3 líneas (máx. 55 palabras), natural, cero formalidad de correo.`
      : `- Máximo 120 palabras en el cuerpo.`,
    `- Incluye enlaces completos con https:// (sitio del producto y https://calendly.com/yepzhi/30min para agendar).`,
    `- Menciona 1 detalle real de la institución o señal detectada (nunca menciones metadatos como "operador: sep").`,
    `- Sin signos de exclamación excesivos ni palabras spam ("revolucionario", "oferta imperdible").`,
    `- Responde SOLO JSON válido con las llaves: {"subject": "...", "body": "...", "rationale": "..."}`
  ].join("\n");

  // 1. Try local Mini PC yzai (OpenAI-compatible, $0)
  const yzaiUrl = (settings.yzai_base_url || "https://api-yzai.yepzhi.com/v1").replace(/\/$/, "");
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);
    const res = await fetch(`${yzaiUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${env.YZAI_API_KEY || "local-yzai"}`
      },
      body: JSON.stringify({
        model: "feynman-35b",
        temperature: 0.4,
        max_tokens: 450,
        messages: [
          { role: "system", content: "Devuelve únicamente JSON válido con subject, body y rationale." },
          { role: "user", content: prompt }
        ]
      })
    });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      const raw = data?.choices?.[0]?.message?.content || "";
      const match = raw.match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        if (parsed.subject && parsed.body) {
          return {
            subject: String(parsed.subject).trim(),
            body: String(parsed.body).trim(),
            rationale: String(parsed.rationale || `Generado por yzai 35B MoE con señales: ${signals.join(", ") || "ICP directo"}`),
            provider: "yzai-35b"
          };
        }
      }
    }
  } catch {
    // Mini PC offline or unreachable — fall through cleanly
  }

  // 2. Optional Gemini API fallback (only if GEMINI_API_KEY secret is configured)
  if (env && env.GEMINI_API_KEY) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
        {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.4, maxOutputTokens: 450 }
          })
        }
      );
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        const match = raw.match(/\{[\s\S]*\}/);
        if (match) {
          const parsed = JSON.parse(match[0]);
          if (parsed.subject && parsed.body) {
            return {
              subject: String(parsed.subject).trim(),
              body: String(parsed.body).trim(),
              rationale: String(parsed.rationale || "Generado por Gemini Flash fallback"),
              provider: "gemini-flash"
            };
          }
        }
      }
    } catch {
      // Fall through to deterministic template
    }
  }

  // 3. Deterministic personalized fallback ($0, works even when Mini PC is off)
  const greeting = prospect.contact_name ? `Hola ${prospect.contact_name},` : `Hola equipo de ${prospect.org_name},`;
  const meaningfulSignals = signals.filter(s => !/^(operador:|col\.|ubicado en|hallado en|tiene sitio web|school$|university$|college$|events$)/i.test(String(s).trim()));
  const signalLine = meaningfulSignals.length
    ? `Estuve revisando ${prospect.org_name} y me llamó la atención su perfil (${meaningfulSignals[0]}).`
    : `Estuve revisando el perfil de ${prospect.org_name} en ${prospect.city || "México"}.`;
  const calendlyUrl = "https://calendly.com/yepzhi/30min";

  if (isSocial) {
    const first = prospect.contact_name ? `Hola ${prospect.contact_name}` : `¡Hola equipo de ${prospect.org_name}!`;
    const shortMsg = isBose
      ? `${first} Soy Alberto Yépiz de Bose Hi-Def Parties (@hidefparties · https://yepzhi.com/bose). Rentamos audio profesional BOSE® en Hermosillo (desde $1,500, promo 5 hrs $2,000, sin anticipo y con Audio Expert). ¿Te late tenernos como proveedor aliado para tus eventos? Te mando videos reales en 1 min.`
      : isLot
        ? `${first} Soy Alberto, creador de LOT (https://yepzhi.com/lot). Es un catálogo/tienda local gratis sin comisiones con botón directo a tu WhatsApp y hasta 5 fotos HD. Si me pasas 2 anuncios te los subo hoy gratis para que pruebes tu enlace.`
        : isStemos
          ? `${first} Soy Alberto Yépiz de stemOS (https://stemos.org). Ayudamos a universidades e industria a elevar el inglés técnico STEM con Pre/Post-Test y métricas en vivo. Agenda 15 min aquí: ${calendlyUrl}`
          : `${first} Soy Alberto Yépiz de JóvenesSTEM (https://jovenesstem.com). Ofrecemos una plataforma STEM bilingüe 100% gratis para escuelas (234 módulos + tutor IA). Agenda 15 min aquí: ${calendlyUrl}`;
    return {
      subject: `DM ${channel.toUpperCase()} — ${prospect.org_name}`,
      body: shortMsg,
      rationale: `Mensaje corto para ${channel} ($0). Señales: ${meaningfulSignals.join(", ") || "Perfil social / local"}`,
      provider: "template-social"
    };
  }

  if (isBose) {
    return {
      subject: `Alianza de audio profesional BOSE® sin anticipo para eventos en ${prospect.org_name}`,
      body: `${greeting}\n\n${signalLine}\n\nSoy Alberto Yépiz, de Bose Hi-Def Parties (https://yepzhi.com/bose · @hidefparties). Ofrecemos audio profesional BOSE® en Hermosillo para eventos de hasta 100 personas: 4x Bose S1 Pro + Subwoofer F1, micrófonos inalámbricos, karaoke con pantalla de 32", luces LED RGB y Audio Expert incluido toda la fiesta. Tarifas desde $1,500 MXN (promo 5 hrs $2,000), sin anticipo.\n\n${campaign.cta}\n\nAgenda una llamada rápida aquí: ${calendlyUrl}\n\nSaludos,\nAlberto Yépiz\nhttps://yepzhi.com/bose · @hidefparties`,
      rationale: `Plantilla personalizada ($0, yzai offline). Señales: ${meaningfulSignals.join(", ") || "ICP Bose Hi-Def Parties"}`,
      provider: "template-local"
    };
  }

  if (isLot) {
    return {
      subject: `Tu catálogo/tienda gratis con botón directo a WhatsApp para ${prospect.org_name}`,
      body: `${greeting}\n\n${signalLine}\n\nSoy Alberto Yépiz, creador de LOT (https://yepzhi.com/lot), un marketplace de clasificados y mini-tiendas locales en Hermosillo sin comisiones ni registro complicado. Puedes subir hasta 5 fotos HD por anuncio, compartir tu enlace de tienda en Instagram/WhatsApp y recibir clientes directo a tu número.\n\n${campaign.cta}\n\nAgenda 15 min aquí: ${calendlyUrl}\n\nSaludos,\nAlberto Yépiz\nhttps://yepzhi.com/lot`,
      rationale: `Plantilla personalizada ($0, yzai offline). Señales: ${meaningfulSignals.join(", ") || "ICP LOT"}`,
      provider: "template-local"
    };
  }

  if (isStemos) {
    return {
      subject: `Inglés técnico STEM y métricas Pre/Post-Test para ${prospect.org_name}`,
      body: `${greeting}\n\n${signalLine}\n\nSoy Alberto Yépiz, fundador de stemOS (https://stemos.org). Ayudamos a universidades tecnológicas e industria a fortalecer el inglés técnico STEM (electrónica, semiconductores, manufactura e IA) con Placement Test inicial, Post-Test de ganancia real (A1→B1) y tablero de KPIs en vivo para docentes.\n\n${campaign.cta}\n\nAgenda directamente una demo de 15 minutos aquí:\n${calendlyUrl}\n\nSaludos,\nAlberto Yépiz\nhttps://stemos.org · https://jovenesstem.com`,
      rationale: `Plantilla personalizada ($0, yzai offline). Señales: ${meaningfulSignals.join(", ") || "ICP stemOS"}`,
      provider: "template-local"
    };
  }

  return {
    subject: `Piloto STEM gratuito con tutor IA para ${prospect.org_name}`,
    body: `${greeting}\n\n${signalLine}\n\nSoy Alberto Yépiz, fundador de JóvenesSTEM (https://jovenesstem.com). Ofrecemos una plataforma STEM bilingüe 100% gratuita para escuelas públicas (y accesible para colegios privados) con 234 módulos alineados a NGSS/CSTA/EC0049, tutor socrático con IA, tablero docente en vivo y constancias verificables.\n\n${campaign.cta}\n\nAgenda directamente una demo de 15 minutos aquí:\n${calendlyUrl}\n\nO si prefieres llenar la solicitud institucional:\nhttps://jovenesstem.com/#contacto-institucional\n\nSaludos,\nAlberto Yépiz\nhttps://jovenesstem.com · https://stemos.org`,
    rationale: `Plantilla personalizada ($0, yzai offline). Señales: ${meaningfulSignals.join(", ") || "ICP JóvenesSTEM"}`,
    provider: "template-local"
  };
}

// ---------------------------------------------------------------------------
// Reply Classification (Deterministic opt-out/OOO + AI/Template draft)
// ---------------------------------------------------------------------------
function classifyReplyText(body) {
  const text = String(body || "");
  if (/\b(unsubscribe|no me escribas|baja|eliminar de la lista|stop|remove me|no contactar|dejar de recibir)\b/i.test(text)) {
    return "opt_out";
  }
  if (/\b(out of office|fuera de la oficina|vacaciones|respuesta autom[aá]tica|automatic reply)\b/i.test(text)) {
    return "ooo";
  }
  if (/\b(interesa|agend|reuni[oó]n|demo|llamada|platicar|platiquemos|cu[aá]ndo|disponible|env[ií]ame m[aá]s|me gustar[ií]a)\b/i.test(text)) {
    return "interested";
  }
  if (/\b(presupuesto|caro|precio|ya tenemos|no por ahora|otro momento|siguiente semestre|ocupados)\b/i.test(text)) {
    return "objection";
  }
  return "other";
}

function buildReplyDraft(classification, fromName) {
  const greet = fromName ? `Hola ${fromName},` : "Hola,";
  if (classification === "opt_out") return "";
  if (classification === "ooo") return "";
  if (classification === "interested") {
    return `${greet}\n\n¡Muchas gracias por responder! Con gusto te muestro en 15 minutos cómo funciona el piloto y el tablero docente en vivo.\n\nPuedes elegir el horario que mejor te quede aquí:\nhttps://calendly.com/yepzhi/30min\n\nSaludos,\nAlberto Yépiz`;
  }
  if (classification === "objection") {
    return `${greet}\n\nEntiendo perfectamente el tema de tiempos y presupuesto. Precisamente por eso el piloto de JóvenesSTEM es 100% gratuito para escuelas públicas y sin compromiso de instalación (corre directo en navegador/celular).\n\nSi gustas, te comparto un acceso demo de 2 minutos para que lo revises cuando tengas espacio el próximo semestre.\n\nSaludos,\nAlberto Yépiz`;
  }
  return `${greet}\n\nGracias por tu mensaje. Con gusto te comparto más detalles o coordinamos una breve llamada de 10 minutos cuando te sea más conveniente.\n\nSaludos,\nAlberto Yépiz`;
}

// ---------------------------------------------------------------------------
// OpenStreetMap Overpass Discovery ($0, no API key)
// ---------------------------------------------------------------------------
const CITY_BBOX = {
  "hermosillo": [28.98, -111.08, 29.18, -110.88],
  "obregon": [27.43, -110.02, 27.55, -109.88],
  "nogales": [31.25, -111.01, 31.34, -110.88],
  "tijuana": [32.43, -117.13, 32.56, -116.82],
  "mexicali": [32.55, -115.55, 32.68, -115.35],
  "monterrey": [25.60, -100.42, 25.78, -100.20],
  "guadalajara": [20.60, -103.45, 20.75, -103.25],
  "cdmx": [19.30, -99.25, 19.50, -99.05],
  "chihuahua": [28.58, -106.16, 28.72, -106.00],
  "culiacan": [24.74, -107.47, 24.86, -107.33]
};

async function discoverFromOSM(cityQuery, orgType = "school", limit = 15) {
  const key = String(cityQuery || "hermosillo").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  let bbox = null;
  for (const [k, box] of Object.entries(CITY_BBOX)) {
    if (key.includes(k)) { bbox = box; break; }
  }
  if (!bbox) bbox = CITY_BBOX.hermosillo;

  const [s, w, n, e] = bbox;
  const amenityFilter = orgType === "university"
    ? `["amenity"~"university|college"]`
    : orgType === "events"
      ? `["amenity"~"events_venue|community_centre|conference_centre|nightclub"]`
      : orgType === "company"
        ? `["office"~"company|it|engineering|industrial"]`
        : `["amenity"~"school|college|university"]`;

  const query = `[out:json][timeout:12];(node${amenityFilter}(${s},${w},${n},${e});way${amenityFilter}(${s},${w},${n},${e}););out center tags ${Math.min(limit * 2, 40)};`;

  const mirrors = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter"
  ];
  let data = null;
  let lastErr = null;
  for (const endpoint of mirrors) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "YepzhiSell/1.0" },
        body: `data=${encodeURIComponent(query)}`
      });
      if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
      data = await res.json();
      break;
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  if (!data) throw lastErr || new Error("Overpass unavailable");

  const seen = new Set();
  const items = [];
  for (const el of data.elements || []) {
    const tags = el.tags || {};
    const name = (tags.name || "").trim();
    if (!name || name.length < 4) continue;
    const norm = name.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    items.push({
      org_name: name,
      org_type: orgType === "events" ? "events" : (tags.amenity === "university" || tags.amenity === "college" ? "university" : (tags.office ? "company" : "school")),
      city: tags["addr:city"] || cityQuery || "Hermosillo",
      website: tags.website || tags["contact:website"] || "",
      contact_email: tags.email || tags["contact:email"] || ""
    });
    if (items.length >= limit) break;
  }
  return items;
}

// ---------------------------------------------------------------------------
// Social & Web Discovery via DuckDuckGo HTML ($0, no API key, no login)
// ---------------------------------------------------------------------------
function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function stripTags(str) {
  return decodeHtmlEntities(String(str || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

function extractMxPhone(text) {
  const m = String(text || "").match(/(?:\+?52\s*)?(?:\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})/);
  if (!m) return "";
  const digits = m[0].replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : "";
}

function extractFirstEmail(text) {
  const m = String(text || "").match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  if (!m) return "";
  const email = m[0].toLowerCase();
  if (/sentry|example\.com|wixpress|noreply/.test(email)) return "";
  return email;
}

function cleanSocialTitle(rawTitle, network) {
  let t = stripTags(rawTitle);
  t = t.replace(/\s*\(\s*@[a-zA-Z0-9._]+\s*\).*$/i, "");
  t = t.replace(/\s*[•|·—-]\s*(Instagram|Facebook|Photos|Fotos|Videos|Reels).*$/i, "");
  if (network === "instagram") {
    t = t.replace(/\s*on Instagram.*$/i, "").replace(/\s*en Instagram.*$/i, "");
  }
  return t.trim().slice(0, 120);
}

async function discoverFromSocialWeb({ city = "Hermosillo", network = "instagram", keyword = "salon de eventos", limit = 10 }) {
  const cleanCity = String(city || "Hermosillo").trim();
  const cleanKw = String(keyword || "salon de eventos").trim();
  const query = network === "instagram"
    ? `site:instagram.com "${cleanKw}" "${cleanCity}"`
    : network === "facebook"
      ? `site:facebook.com "${cleanKw}" "${cleanCity}"`
      : `"${cleanKw}" "${cleanCity}" whatsapp OR instagram OR facebook`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    method: "GET",
    signal: controller.signal,
    headers: {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      "Accept-Language": "es-MX,es;q=0.9,en;q=0.8"
    }
  });
  clearTimeout(timer);
  if (!res.ok) throw new Error(`DuckDuckGo HTTP ${res.status}`);
  const html = await res.text();

  const items = [];
  const seenUrls = new Set();
  const anchorRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorRe.exec(html)) !== null && items.length < limit) {
    let href = decodeHtmlEntities(match[1]);
    if (href.includes("uddg=")) {
      try {
        const u = new URL(href.startsWith("http") ? href : `https:${href}`);
        const inner = u.searchParams.get("uddg");
        if (inner) href = decodeURIComponent(inner);
      } catch {}
    }
    if (!href.startsWith("http")) continue;
    const normUrl = href.split("?")[0].replace(/\/$/, "");
    if (seenUrls.has(normUrl)) continue;
    seenUrls.add(normUrl);

    const isIg = /instagram\.com\//i.test(normUrl);
    const isFb = /facebook\.com\//i.test(normUrl);
    if (network === "instagram" && (!isIg || /\/(p|reel|reels|explore|tags)\//i.test(normUrl))) continue;
    if (network === "facebook" && (!isFb || /\/(sharer|login|groups\/feed|watch)\b/i.test(normUrl))) continue;

    const after = html.slice(match.index, match.index + 1400);
    const snipMatch = after.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i);
    const snippet = snipMatch ? stripTags(snipMatch[1]) : "";
    const title = cleanSocialTitle(match[2], network);
    if (!title || title.length < 3) continue;

    const phone = extractMxPhone(`${title} ${snippet}`);
    const contact_email = extractFirstEmail(`${title} ${snippet}`);
    const handleMatch = normUrl.match(/instagram\.com\/([a-zA-Z0-9._]+)/i);
    const signals = [];
    if (isIg && handleMatch) signals.push(`Instagram @${handleMatch[1]}`);
    else if (isIg) signals.push("Perfil de Instagram");
    if (isFb) signals.push("Página de Facebook");
    if (phone) signals.push(`Tel/WA ${phone}`);
    if (contact_email) signals.push(`Correo público`);
    if (!signals.length) signals.push(`Hallado en web (${cleanKw})`);

    items.push({
      org_name: title,
      org_type: /salon|jardin|evento|boda|wedding|fiesta|planner/i.test(cleanKw) ? "events" : (/preparatoria|escuela|colegio|cobach|cbtis/i.test(cleanKw) ? "school" : (/universidad|tec|instituto/i.test(cleanKw) ? "university" : "company")),
      city: cleanCity,
      website: isIg || isFb ? "" : normUrl,
      instagram_url: isIg ? normUrl : "",
      facebook_url: isFb ? normUrl : "",
      phone,
      contact_email,
      email_status: contact_email ? "verified" : "guess",
      signals,
      profile_summary: snippet.slice(0, 260)
    });
  }
  return { query, items };
}

// ---------------------------------------------------------------------------
// Real DNS MX Verification ($0 via Cloudflare DoH)
// ---------------------------------------------------------------------------
async function hasMxRecord(domain) {
  const clean = String(domain || "").trim().toLowerCase().replace(/^www\./, "");
  if (!clean || !clean.includes(".")) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(clean)}&type=MX`, {
      signal: controller.signal,
      headers: { Accept: "application/dns-json" }
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Array.isArray(data.Answer) && data.Answer.length > 0;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const GENERIC_OSM_NAMES = /^(escuela preparatoria|edificio de preparatoria|preparatoria|escuela|universidad|sal[oó]n de eventos|jard[ií]n de eventos|sal[oó]n|edificio)$/i;

// ---------------------------------------------------------------------------
// Fast Reliable OSM Discovery: Nominatim + Photon ($0, works from Cloudflare)
// ---------------------------------------------------------------------------
function normalizeSocialUrl(val, network) {
  const s = String(val || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  const clean = s.replace(/^@/, "").replace(/^\/+/, "");
  if (network === "instagram") return `https://www.instagram.com/${clean}`;
  if (network === "facebook") return `https://www.facebook.com/${clean}`;
  return "";
}

function makeTrace(startMs) {
  const trace = [];
  const push = (step, level = "info") => {
    const dt = Date.now() - startMs;
    trace.push({ t: `+${dt}ms`, level, msg: step });
  };
  return { trace, push };
}

async function discoverFromNominatim({ city, queries, orgType, limit = 10, push }) {
  const items = [];
  const seen = new Set();
  for (const kw of queries) {
    if (items.length >= limit) break;
    const q = `${kw} ${city} Sonora Mexico`;
    const t0 = Date.now();
    push?.(`Consultando Nominatim OSM: "${q}"…`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&extratags=1&addressdetails=1&limit=${Math.min(limit * 2, 20)}&q=${encodeURIComponent(q)}`;
      const res = await fetch(url, {
        method: "GET",
        signal: controller.signal,
        headers: {
          "User-Agent": "YepzhiSell/1.0 (https://yepzhi.com/sell; yepzhi@gmail.com)",
          "Accept-Language": "es-MX,es;q=0.9"
        }
      });
      if (!res.ok) {
        push?.(`Nominatim devolvió HTTP ${res.status} en ${Date.now() - t0}ms`, "warn");
        continue;
      }
      const rows = await res.json();
      let addedHere = 0;
      for (const r of Array.isArray(rows) ? rows : []) {
        const name = String(r.name || (r.display_name || "").split(",")[0] || "").trim();
        if (!name || name.length < 4 || GENERIC_OSM_NAMES.test(name)) continue;
        const norm = name.toLowerCase();
        if (seen.has(norm)) continue;
        seen.add(norm);
        const ex = r.extratags || {};
        const addr = r.address || {};
        const website = String(ex.website || ex["contact:website"] || ex.url || "").trim();
        const email = String(ex.email || ex["contact:email"] || "").trim().toLowerCase();
        const phone = extractMxPhone(ex.phone || ex["contact:phone"] || ex["contact:whatsapp"] || "");
        const ig = normalizeSocialUrl(ex["contact:instagram"] || ex.instagram || "", "instagram");
        const fb = normalizeSocialUrl(ex["contact:facebook"] || ex.facebook || "", "facebook");
        const signals = [];
        if (addr.suburb || addr.neighbourhood) signals.push(`Col. ${addr.suburb || addr.neighbourhood}`);
        if (ex.operator) signals.push(`Operador: ${ex.operator}`);
        if (r.type && r.type !== "yes") signals.push(String(r.type).replace(/_/g, " "));
        if (website) signals.push("Tiene sitio web");
        if (phone) signals.push(`Tel/WA ${phone}`);
        if (ig) signals.push("IG verificado");
        if (fb) signals.push("FB verificado");
        if (!signals.length) signals.push(`Ubicado en ${addr.city || city}`);

        items.push({
          org_name: name,
          org_type: orgType,
          city: addr.city || addr.town || city,
          website,
          contact_email: email,
          email_status: email ? "verified" : "guess",
          phone,
          instagram_url: ig,
          facebook_url: fb,
          signals,
          profile_summary: String(r.display_name || "").slice(0, 220)
        });
        addedHere++;
        if (items.length >= limit) break;
      }
      push?.(`Nominatim OK (${Date.now() - t0}ms): ${addedHere} prospectos únicos`, "ok");
    } catch (err) {
      push?.(`Nominatim falló (${Date.now() - t0}ms): ${err.message}`, "warn");
    } finally {
      clearTimeout(timer);
    }
  }
  return items;
}

async function discoverFromPhoton({ city, query, orgType, limit = 10, push }) {
  const q = `${query} ${city} Mexico`;
  const t0 = Date.now();
  push?.(`Consultando Photon OSM: "${q}"…`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=${Math.min(limit * 2, 18)}`;
    const res = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: { "User-Agent": "YepzhiSell/1.0 (https://yepzhi.com/sell)" }
    });
    if (!res.ok) {
      push?.(`Photon devolvió HTTP ${res.status} (${Date.now() - t0}ms)`, "warn");
      return [];
    }
    const data = await res.json();
    const seen = new Set();
    const items = [];
    for (const f of data?.features || []) {
      const p = f.properties || {};
      const name = String(p.name || "").trim();
      if (!name || name.length < 4 || GENERIC_OSM_NAMES.test(name)) continue;
      const norm = name.toLowerCase();
      if (seen.has(norm)) continue;
      seen.add(norm);
      const signals = [];
      if (p.street) signals.push(p.street);
      if (p.district) signals.push(p.district);
      if (p.osm_value) signals.push(String(p.osm_value).replace(/_/g, " "));
      items.push({
        org_name: name,
        org_type: orgType,
        city: p.city || city,
        website: "",
        contact_email: "",
        email_status: "guess",
        phone: "",
        instagram_url: "",
        facebook_url: "",
        signals: signals.length ? signals : [`Hallado en ${city}`],
        profile_summary: [p.name, p.street, p.district, p.city, p.state].filter(Boolean).join(", ").slice(0, 220)
      });
      if (items.length >= limit) break;
    }
    push?.(`Photon OK (${Date.now() - t0}ms): ${items.length} prospectos`, "ok");
    return items;
  } catch (err) {
    push?.(`Photon falló (${Date.now() - t0}ms): ${err.message}`, "warn");
    return [];
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Main Request Handler
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let pathname = url.pathname;

    // Strip /sell prefix for API and asset resolution
    if (pathname === BASE_PATH) {
      return Response.redirect(`${url.origin}${BASE_PATH}/`, 301);
    }
    const stripped = pathname.startsWith(`${BASE_PATH}/`) ? pathname.slice(BASE_PATH.length) : pathname;

    if (request.method === "OPTIONS" && stripped.startsWith("/api/")) {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    // -----------------------------------------------------------------------
    // API Routes
    // -----------------------------------------------------------------------
    if (stripped.startsWith("/api/")) {
      const db = env.DB;

      // Health check (public)
      if (stripped === "/api/health" && request.method === "GET") {
        return json({ ok: true, service: "yepzhi-sell", version: "1.0.0", time: new Date().toISOString() }, 200, request);
      }

      // Public inbound lead capture (from jovenesstem.com / stemos.org forms)
      if (stripped === "/api/inbound/public" && request.method === "POST") {
        try {
          const body = await request.json();
          const name = String(body.name || "").trim().slice(0, 120);
          const email = String(body.email || "").trim().toLowerCase().slice(0, 160);
          if (!name || !email || !email.includes("@")) {
            return json({ ok: false, error: "Nombre y correo válidos son requeridos." }, 400, request);
          }
          const id = uid("inb");
          await db.prepare(
            "INSERT INTO inbound_leads (id, name, org_name, email, product_interest, channel, message) VALUES (?, ?, ?, ?, ?, ?, ?)"
          ).bind(
            id,
            name,
            String(body.org_name || "").trim().slice(0, 160),
            email,
            String(body.product_interest || "jovenesstem").slice(0, 40),
            String(body.channel || "web_form").slice(0, 40),
            String(body.message || "").trim().slice(0, 1000)
          ).run();
          return json({ ok: true, id }, 201, request);
        } catch (err) {
          return json({ ok: false, error: "Error guardando lead." }, 500, request);
        }
      }

      // Login with PIN (fail-closed + persistent D1 rate limit + audit log)
      if (stripped === "/api/auth/login" && request.method === "POST") {
        const ip = request.headers.get("CF-Connecting-IP") || "local";
        const expectedPin = getPinSecret(env);
        if (!expectedPin) {
          return json({ ok: false, error: "ADMIN_PIN no configurado en el servidor." }, 503, request);
        }
        const rlKey = `login:${ip}`;
        const rl = await checkRateLimitD1(db, rlKey);
        if (rl.blocked) {
          await auditLog(db, "login_locked", "anonymous", ip, `Rate limit activo (${rl.retryAfter}s)`);
          return json({ ok: false, error: `Demasiados intentos. Espera ${rl.retryAfter}s.` }, 429, request, { "Retry-After": String(rl.retryAfter) });
        }
        try {
          const body = await request.json();
          const pin = String(body.pin || "").trim();
          if (!timingSafeEqual(pin, expectedPin)) {
            const count = await recordFailureD1(db, rlKey);
            await auditLog(db, "login_fail", "anonymous", ip, `Intento fallido #${count}`);
            return json({ ok: false, error: "PIN incorrecto." }, 401, request);
          }
          await clearFailuresD1(db, rlKey);
          await auditLog(db, "login_ok", "admin", ip, "Inicio de sesión exitoso");
          const token = await issueSessionToken(env);
          return json({ ok: true, token }, 200, request);
        } catch {
          return json({ ok: false, error: "Solicitud inválida." }, 400, request);
        }
      }

      // All remaining API routes require Admin Bearer Token or Engine Token
      const auth = await verifyAuth(request, env);
      if (!auth.ok) {
        return json({ ok: false, error: "No autorizado. Inicia sesión con tu PIN." }, 401, request);
      }

      // GET /api/today — Sellbird Today summary (+ campaigns & search history)
      if (stripped === "/api/today" && request.method === "GET") {
        const [settings, pendingOutbox, pendingReplies, totalProspects, sentToday, totalMeetings, recentLogs, campaignsRows, searchRunsRows] = await Promise.all([
          getSettingsMap(db),
          db.prepare("SELECT COUNT(*) AS c FROM outbox WHERE status = 'awaiting_approval'").first(),
          db.prepare("SELECT COUNT(*) AS c FROM replies WHERE status = 'needs_review'").first(),
          db.prepare("SELECT COUNT(*) AS c FROM prospects").first(),
          getTodaySentCount(db),
          db.prepare("SELECT COUNT(*) AS c FROM calendar_events WHERE event_type IN ('meeting','demo') AND status = 'scheduled'").first(),
          db.prepare("SELECT * FROM cycle_logs ORDER BY id DESC LIMIT 12").all(),
          db.prepare(`
            SELECT c.*,
              (SELECT COUNT(*) FROM prospects p WHERE p.campaign_id = c.id) AS prospects_count,
              (SELECT COUNT(*) FROM outbox o WHERE o.campaign_id = c.id AND o.status = 'awaiting_approval') AS awaiting_count,
              (SELECT COUNT(*) FROM outbox o WHERE o.campaign_id = c.id AND o.status = 'sent') AS sent_count
            FROM campaigns c ORDER BY c.created_at DESC
          `).all(),
          db.prepare("SELECT * FROM search_runs ORDER BY ran_at DESC LIMIT 10").all().catch(() => ({ results: [] }))
        ]);

        const awaiting = Number(pendingOutbox?.c || 0);
        const revReplies = Number(pendingReplies?.c || 0);
        const headline = awaiting > 0 || revReplies > 0
          ? `Tienes ${awaiting} mensajes esperando tu OK y ${revReplies} respuestas por revisar. Nada se envía sin tu aprobación.`
          : `Tu embudo está al día: ${totalProspects?.c || 0} prospectos registrados y ${sentToday} correos enviados hoy.`;

        const recent_searches = (searchRunsRows.results || []).map(r => {
          let results_preview = [];
          try { results_preview = JSON.parse(r.results_preview_json || "[]"); } catch {}
          return { ...r, results_preview };
        });

        return json({
          ok: true,
          headline,
          engine_enabled: settings.engine_enabled === "true",
          require_approval: settings.require_approval !== "false",
          last_heartbeat: settings.last_heartbeat || null,
          cycle_minutes: Number(settings.cycle_minutes || 15),
          daily_send_cap: Number(settings.daily_send_cap || 20),
          kpis: {
            awaiting_approval: awaiting,
            replies_to_review: revReplies,
            total_prospects: Number(totalProspects?.c || 0),
            sent_today: sentToday,
            scheduled_meetings: Number(totalMeetings?.c || 0)
          },
          recent_logs: recentLogs.results || [],
          campaigns: campaignsRows.results || [],
          recent_searches
        }, 200, request);
      }

      // GET/POST /api/campaigns
      if (stripped === "/api/campaigns" && request.method === "GET") {
        const rows = await db.prepare(`
          SELECT c.*,
            (SELECT COUNT(*) FROM prospects p WHERE p.campaign_id = c.id) AS prospects_count,
            (SELECT COUNT(*) FROM outbox o WHERE o.campaign_id = c.id AND o.status = 'awaiting_approval') AS awaiting_count,
            (SELECT COUNT(*) FROM outbox o WHERE o.campaign_id = c.id AND o.status = 'sent') AS sent_count
          FROM campaigns c ORDER BY c.created_at DESC
        `).all();
        return json({ ok: true, campaigns: rows.results || [] }, 200, request);
      }

      if (stripped === "/api/campaigns" && request.method === "POST") {
        const b = await request.json();
        const id = uid("camp");
        await db.prepare(
          "INSERT INTO campaigns (id, product, name, target_icp, value_prop, cta, language, city_focus, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(
          id,
          b.product || "jovenesstem",
          String(b.name || "Nueva campaña").trim(),
          String(b.target_icp || "").trim(),
          String(b.value_prop || "").trim(),
          String(b.cta || "").trim(),
          b.language || "es",
          b.city_focus || "Hermosillo, Sonora",
          "active"
        ).run();
        return json({ ok: true, id }, 201, request);
      }

      // GET/POST /api/prospects
      if (stripped === "/api/prospects" && request.method === "GET") {
        const stage = url.searchParams.get("stage");
        const campaignId = url.searchParams.get("campaign_id");
        let sql = "SELECT * FROM prospects WHERE 1=1";
        const params = [];
        if (stage) { sql += " AND stage = ?"; params.push(stage); }
        if (campaignId) { sql += " AND campaign_id = ?"; params.push(campaignId); }
        sql += " ORDER BY updated_at DESC LIMIT 200";
        const stmt = db.prepare(sql);
        const rows = params.length ? await stmt.bind(...params).all() : await stmt.all();
        return json({ ok: true, prospects: rows.results || [] }, 200, request);
      }

      if (stripped === "/api/prospects" && request.method === "POST") {
        const b = await request.json();
        if (!b.org_name) return json({ ok: false, error: "Nombre de institución/empresa requerido." }, 400, request);
        const id = uid("pros");
        const email = String(b.contact_email || "").trim().toLowerCase();
        const emailStatus = email ? (b.email_status || "verified") : "guess";
        await db.prepare(`
          INSERT INTO prospects (id, campaign_id, org_name, org_type, city, website, contact_name, contact_role, contact_email, email_status, phone, instagram_url, facebook_url, why_selected, stage, source)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'discovered', 'manual')
        `).bind(
          id,
          b.campaign_id || "camp-jovenesstem-mx",
          String(b.org_name).trim(),
          b.org_type || "school",
          String(b.city || "").trim(),
          String(b.website || "").trim(),
          String(b.contact_name || "").trim(),
          String(b.contact_role || "").trim(),
          email,
          emailStatus,
          String(b.phone || "").trim(),
          String(b.instagram_url || "").trim(),
          String(b.facebook_url || "").trim(),
          String(b.why_selected || "Agregado manualmente").trim()
        ).run();
        return json({ ok: true, id }, 201, request);
      }

      // POST /api/discover — Fast reliable Nominatim + Photon discovery ($0, never blocked)
      if (stripped === "/api/discover" && request.method === "POST") {
        const started = Date.now();
        const { trace, push } = makeTrace(started);
        try {
          const b = await request.json();
          const city = String(b.city || "Hermosillo").trim();
          const orgType = b.org_type || "school";
          const campaignId = b.campaign_id || "camp-jovenesstem-mx";
          const limit = Math.min(Math.max(Number(b.limit || 10), 1), 25);

          const queryMap = {
            school: ["preparatoria", "colegio"],
            university: ["universidad", "instituto tecnologico"],
            events: ["salon de eventos", "jardin de eventos"],
            company: ["empresa", "parque industrial"]
          };
          const queries = queryMap[orgType] || ["escuela"];
          push(`Iniciando descubrimiento en ${city} (${orgType}, límite ${limit})…`);

          let found = await discoverFromNominatim({ city, queries, orgType, limit, push });
          let sourceUsed = "nominatim";

          if (found.length < limit) {
            const extra = await discoverFromPhoton({ city, query: queries[0], orgType, limit: limit - found.length, push });
            const seen = new Set(found.map(x => x.org_name.toLowerCase()));
            for (const x of extra) {
              if (!seen.has(x.org_name.toLowerCase())) {
                found.push(x);
                seen.add(x.org_name.toLowerCase());
              }
            }
            if (extra.length) sourceUsed = found.length === extra.length ? "photon" : "nominatim+photon";
          }

          found.sort((a, b) => {
            const score = x => (x.contact_email ? 4 : 0) + (x.website ? 2 : 0) + (x.phone ? 1 : 0);
            return score(b) - score(a);
          });
          let added = 0;
          let skipped = 0;
          for (const item of found) {
            const exists = await db.prepare(
              "SELECT id FROM prospects WHERE lower(org_name) = lower(?) AND lower(city) = lower(?)"
            ).bind(item.org_name, item.city).first();
            if (exists) { skipped++; continue; }
            const id = uid("pros");
            const emailStatus = item.contact_email ? "verified" : "guess";
            const hasReach = Boolean(item.contact_email || item.phone || item.instagram_url || item.facebook_url);
            await db.prepare(`
              INSERT INTO prospects (id, campaign_id, org_name, org_type, city, website, contact_email, email_status, phone, instagram_url, facebook_url, signals_json, profile_summary, why_selected, stage, source)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).bind(
              id, campaignId, item.org_name, item.org_type, item.city,
              item.website || "", item.contact_email || "", emailStatus,
              item.phone || "", item.instagram_url || "", item.facebook_url || "",
              JSON.stringify(item.signals || []),
              item.profile_summary || "",
              `Hallado vía ${sourceUsed.toUpperCase()} (${city}, ${orgType}): ${(item.signals || []).join(" · ")}`,
              hasReach ? "profiled" : "discovered",
              sourceUsed
            ).run();
            added++;
          }
          push(`Guardado en D1: ${added} nuevos, ${skipped} duplicados omitidos (${Date.now() - started}ms total)`, "ok");

          const preview = found.slice(0, 6).map(x => ({
            org_name: x.org_name,
            website: x.website || x.instagram_url || x.facebook_url || "",
            phone: x.phone || "",
            contact_email: x.contact_email || ""
          }));
          await db.prepare(
            "INSERT INTO search_runs (id, campaign_id, source, query, city, found_count, added_count, results_preview_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
          ).bind(uid("srch"), campaignId, sourceUsed, orgType, city, found.length, added, JSON.stringify(preview)).run().catch(() => {});

          await db.prepare(
            "INSERT INTO cycle_logs (decision, summary, actions_count, ai_provider) VALUES ('prospect', ?, ?, ?)"
          ).bind(`Discover en ${city} (${orgType} · ${sourceUsed}): ${found.length} hallados, ${added} nuevos.`, added, sourceUsed).run();

          return json({ ok: true, found: found.length, added, preview, source: sourceUsed, trace }, 200, request);
        } catch (err) {
          push(`Error fatal en /discover: ${err.message}`, "err");
          return json({ ok: false, error: `Error en Discover: ${err.message}`, trace }, 502, request);
        }
      }

      // POST /api/discover/social — Try DuckDuckGo HTML (4.5s) then fast Nominatim+Photon fallback ($0)
      if (stripped === "/api/discover/social" && request.method === "POST") {
        const started = Date.now();
        const { trace, push } = makeTrace(started);
        try {
          const b = await request.json();
          const city = String(b.city || "Hermosillo").trim();
          const network = ["instagram", "facebook", "web"].includes(b.network) ? b.network : "instagram";
          const keyword = String(b.keyword || "salon de eventos").trim();
          const campaignId = b.campaign_id || "camp-bose-hmo";
          const limit = Math.min(Math.max(Number(b.limit || 10), 1), 15);

          let query = `${network}: "${keyword}" en ${city}`;
          let items = [];
          let sourceUsed = network;

          push(`Probando búsqueda directa ${network.toUpperCase()} para "${keyword}" en ${city}…`);
          try {
            const ddg = await discoverFromSocialWeb({ city, network, keyword, limit });
            query = ddg.query;
            items = ddg.items || [];
            push(`DuckDuckGo devolvió ${items.length} resultados`, items.length ? "ok" : "warn");
          } catch (err) {
            push(`DuckDuckGo bloqueó/expiró (${err.message}). Activando motor OSM (Nominatim + Photon)…`, "warn");
          }

          if (!items.length) {
            const orgType = /salon|jardin|evento|boda|wedding|fiesta|planner/i.test(keyword)
              ? "events"
              : /preparatoria|escuela|colegio|cobach|cbtis/i.test(keyword)
                ? "school"
                : /universidad|tec|instituto/i.test(keyword)
                  ? "university"
                  : "company";
            sourceUsed = `${network}+osm`;
            items = await discoverFromNominatim({ city, queries: [keyword], orgType, limit, push });
            if (items.length < limit) {
              const extra = await discoverFromPhoton({ city, query: keyword, orgType, limit: limit - items.length, push });
              const seen = new Set(items.map(x => x.org_name.toLowerCase()));
              for (const x of extra) {
                if (!seen.has(x.org_name.toLowerCase())) {
                  items.push(x);
                  seen.add(x.org_name.toLowerCase());
                }
              }
            }
            // Add direct IG/FB search link hints when a business lacks a mapped profile tag
            for (const x of items) {
              const qHint = encodeURIComponent(`${x.org_name} ${city}`);
              if (network === "instagram" && !x.instagram_url) {
                x.instagram_url = `https://www.instagram.com/explore/search/keyword/?q=${qHint}`;
              } else if (network === "facebook" && !x.facebook_url) {
                x.facebook_url = `https://www.facebook.com/search/top/?q=${qHint}`;
              }
            }
            push(`Enlaces rápidos de búsqueda ${network.toUpperCase()} preparados para ${items.length} negocios`, "info");
          }

          found.sort((a, b) => {
            const score = x => (x.contact_email ? 4 : 0) + (x.website ? 2 : 0) + (x.phone ? 1 : 0);
            return score(b) - score(a);
          });
          let added = 0;
          let skipped = 0;
          for (const item of items) {
            const exists = await db.prepare(
              "SELECT id FROM prospects WHERE lower(org_name) = lower(?) AND lower(city) = lower(?)"
            ).bind(item.org_name, item.city).first();
            if (exists) { skipped++; continue; }
            const id = uid("pros");
            const hasReach = Boolean(item.contact_email || item.phone || item.instagram_url || item.facebook_url);
            await db.prepare(`
              INSERT INTO prospects (id, campaign_id, org_name, org_type, city, website, contact_email, email_status, phone, instagram_url, facebook_url, signals_json, profile_summary, why_selected, stage, source)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).bind(
              id, campaignId, item.org_name, item.org_type, item.city,
              item.website || "", item.contact_email || "", item.email_status || "guess",
              item.phone || "", item.instagram_url || "", item.facebook_url || "",
              JSON.stringify(item.signals || []),
              item.profile_summary || "",
              `Hallado vía ${sourceUsed.toUpperCase()} ("${keyword}" en ${city}): ${(item.signals || []).join(" · ")}`,
              hasReach ? "profiled" : "discovered",
              `social_${sourceUsed}`
            ).run();
            added++;
          }
          push(`Guardado en D1: ${added} nuevos, ${skipped} duplicados (${Date.now() - started}ms total)`, "ok");

          const preview = items.slice(0, 6).map(x => ({
            org_name: x.org_name,
            url: x.instagram_url || x.facebook_url || x.website || "",
            phone: x.phone || "",
            contact_email: x.contact_email || ""
          }));
          await db.prepare(
            "INSERT INTO search_runs (id, campaign_id, source, query, city, found_count, added_count, results_preview_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
          ).bind(uid("srch"), campaignId, sourceUsed, query, city, items.length, added, JSON.stringify(preview)).run().catch(() => {});

          await db.prepare(
            "INSERT INTO cycle_logs (decision, summary, actions_count, ai_provider) VALUES ('prospect', ?, ?, ?)"
          ).bind(`Búsqueda ${sourceUsed.toUpperCase()} ("${keyword}", ${city}): ${items.length} hallados, ${added} nuevos.`, added, sourceUsed).run();

          return json({ ok: true, query, found: items.length, added, preview, source: sourceUsed, trace }, 200, request);
        } catch (err) {
          push(`Error fatal en /discover/social: ${err.message}`, "err");
          return json({ ok: false, error: `Error buscando en redes: ${err.message}`, trace }, 502, request);
        }
      }

      // POST /api/prospects/:id/profile — Free HTTP website profiler
      const profileMatch = stripped.match(/^\/api\/prospects\/([^/]+)\/profile$/);
      if (profileMatch && request.method === "POST") {
        const pid = profileMatch[1];
        const prospect = await db.prepare("SELECT * FROM prospects WHERE id = ?").bind(pid).first();
        if (!prospect) return json({ ok: false, error: "Prospecto no encontrado." }, 404, request);

        const tProf0 = Date.now();
        const result = await profileWebsite(prospect.website);
        const extractedEmail = result.emails && result.emails[0] ? result.emails[0] : "";
        const foundEmail = prospect.contact_email || extractedEmail || (result.domain ? `contacto@${result.domain}` : "");
        const checkDomain = foundEmail.includes("@") ? foundEmail.split("@")[1] : "";
        const mxOk = checkDomain ? await hasMxRecord(checkDomain) : false;
        const emailStatus = !foundEmail
          ? "invalid"
          : !mxOk
            ? "invalid"
            : (prospect.contact_email || extractedEmail)
              ? "verified"
              : "risky";
        const why = result.signals.length
          ? `Señales web: ${result.signals.join(" · ")}`
          : (result.ok ? "Sitio verificado sin señales específicas aún." : `Observación: ${result.reason}`);

        await db.prepare(`
          UPDATE prospects
          SET signals_json = ?, profile_summary = ?, why_selected = ?, contact_email = ?, email_status = ?, stage = 'profiled', updated_at = datetime('now')
          WHERE id = ?
        `).bind(
          JSON.stringify(result.signals),
          result.summary || result.reason || "",
          why,
          foundEmail,
          emailStatus,
          pid
        ).run();

        await db.prepare(
          "INSERT INTO cycle_logs (decision, summary, actions_count, ai_provider) VALUES ('profile', ?, 1, 'http-free')"
        ).bind(`Perfilado ${prospect.org_name}: ${result.signals.length} señales, correo ${emailStatus} (MX=${mxOk ? "OK" : "NO"}).`).run();

        return json({
          ok: true,
          profile: result,
          contact_email: foundEmail,
          email_status: emailStatus,
          mx_valid: mxOk,
          trace: [{ t: `+${Date.now() - tProf0}ms`, level: mxOk ? "ok" : "warn", msg: `Web ${prospect.org_name}: ${result.signals.length} señales, email=${foundEmail || "ninguno"} (${emailStatus}, MX=${mxOk ? "OK" : "NO"})` }]
        }, 200, request);
      }

      // POST /api/prospects/:id/draft — Generate personalized email (ALWAYS awaiting_approval)
      const draftMatch = stripped.match(/^\/api\/prospects\/([^/]+)\/draft$/);
      if (draftMatch && request.method === "POST") {
        const pid = draftMatch[1];
        const prospect = await db.prepare("SELECT * FROM prospects WHERE id = ?").bind(pid).first();
        if (!prospect) return json({ ok: false, error: "Prospecto no encontrado." }, 404, request);
        if (prospect.opted_out) return json({ ok: false, error: "Prospecto dio de baja (opt-out). Bloqueado por Gate." }, 409, request);

        const campaign = await db.prepare("SELECT * FROM campaigns WHERE id = ?").bind(prospect.campaign_id).first();
        const settings = await getSettingsMap(db);
        const tDraft0 = Date.now();
        // Auto-profile website if email is missing before deciding channel
        if (!prospect.contact_email && prospect.website) {
          const prof = await profileWebsite(prospect.website);
          const extracted = prof.emails && prof.emails[0] ? prof.emails[0] : "";
          const candidateEmail = extracted || (prof.domain ? `contacto@${prof.domain}` : "");
          const dom = candidateEmail.includes("@") ? candidateEmail.split("@")[1] : "";
          const mxOk = dom ? await hasMxRecord(dom) : false;
          if (candidateEmail && mxOk) {
            prospect.contact_email = candidateEmail;
            prospect.email_status = extracted ? "verified" : "risky";
            await db.prepare("UPDATE prospects SET contact_email = ?, email_status = ?, signals_json = ?, updated_at = datetime('now') WHERE id = ?")
              .bind(candidateEmail, prospect.email_status, JSON.stringify(prof.signals || []), pid).run();
          }
        }

        const channel = prospect.contact_email
          ? "email"
          : prospect.phone
            ? "whatsapp"
            : prospect.instagram_url
              ? "instagram"
              : prospect.facebook_url
                ? "facebook"
                : null;

        if (!channel) {
          return json({
            ok: false,
            error: `Sin correo real ni WhatsApp/IG para ${prospect.org_name}. Agrega un correo o sitio web primero.`
          }, 422, request);
        }

        const draft = await generateColdEmail({ prospect, campaign, settings, env, channel });
        const targetDest = prospect.contact_email || prospect.phone || prospect.instagram_url || prospect.facebook_url;

        const oid = uid("mail");
        await db.prepare(`
          INSERT INTO outbox (id, prospect_id, campaign_id, sequence_step, to_email, subject, body, ai_rationale, ai_provider, status, channel)
          VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, 'awaiting_approval', ?)
        `).bind(
          oid,
          prospect.id,
          prospect.campaign_id,
          targetDest,
          draft.subject,
          draft.body,
          draft.rationale,
          draft.provider,
          channel
        ).run();

        await db.prepare("UPDATE prospects SET stage = 'drafted', updated_at = datetime('now') WHERE id = ?").bind(pid).run();
        await db.prepare(
          "INSERT INTO cycle_logs (decision, summary, actions_count, ai_provider) VALUES ('write_campaigns', ?, 1, ?)"
        ).bind(`Borrador ${channel.toUpperCase()} creado para ${prospect.org_name} (esperando tu OK).`, draft.provider).run();

        return json({
          ok: true,
          outbox_id: oid,
          channel,
          draft,
          trace: [{ t: `+${Date.now() - tDraft0}ms`, level: "ok", msg: `Borrador ${channel.toUpperCase()} listo (${draft.provider}) para ${prospect.org_name}` }]
        }, 201, request);
      }

      // PATCH/DELETE /api/prospects/:id
      const prosIdMatch = stripped.match(/^\/api\/prospects\/([^/]+)$/);
      if (prosIdMatch && request.method === "PATCH") {
        const pid = prosIdMatch[1];
        const b = await request.json();
        await db.prepare(`
          UPDATE prospects
          SET contact_name = COALESCE(?, contact_name),
              contact_role = COALESCE(?, contact_role),
              contact_email = COALESCE(?, contact_email),
              email_status = COALESCE(?, email_status),
              website = COALESCE(?, website),
              stage = COALESCE(?, stage),
              opted_out = COALESCE(?, opted_out),
              updated_at = datetime('now')
          WHERE id = ?
        `).bind(
          b.contact_name ?? null, b.contact_role ?? null, b.contact_email ?? null,
          b.email_status ?? null, b.website ?? null, b.stage ?? null,
          b.opted_out !== undefined ? (b.opted_out ? 1 : 0) : null, pid
        ).run();
        return json({ ok: true }, 200, request);
      }

      if (prosIdMatch && request.method === "DELETE") {
        const pid = prosIdMatch[1];
        await db.prepare("DELETE FROM outbox WHERE prospect_id = ?").bind(pid).run();
        await db.prepare("DELETE FROM prospects WHERE id = ?").bind(pid).run();
        return json({ ok: true }, 200, request);
      }

      // GET /api/outbox — Approval queue & sent ledger
      if (stripped === "/api/outbox" && request.method === "GET") {
        const status = url.searchParams.get("status");
        let sql = `
          SELECT o.*, p.org_name, p.city, p.contact_name, p.contact_role, p.email_status, p.why_selected, p.opted_out, p.phone, p.instagram_url, p.facebook_url, p.website, c.product, c.name AS campaign_name
          FROM outbox o
          LEFT JOIN prospects p ON p.id = o.prospect_id
          LEFT JOIN campaigns c ON c.id = o.campaign_id
        `;
        const params = [];
        if (status) { sql += " WHERE o.status = ?"; params.push(status); }
        sql += " ORDER BY o.created_at DESC LIMIT 150";
        const stmt = db.prepare(sql);
        const rows = params.length ? await stmt.bind(...params).all() : await stmt.all();
        return json({ ok: true, items: rows.results || [] }, 200, request);
      }

      // PATCH /api/outbox/:id — Human Approval Gate (approve / reject / edit / mark_sent)
      const outboxMatch = stripped.match(/^\/api\/outbox\/([^/]+)$/);
      if (outboxMatch && request.method === "PATCH") {
        const oid = outboxMatch[1];
        const b = await request.json();
        const item = await db.prepare(`
          SELECT o.*, p.opted_out, p.email_status, p.org_name
          FROM outbox o LEFT JOIN prospects p ON p.id = o.prospect_id
          WHERE o.id = ?
        `).bind(oid).first();
        if (!item) return json({ ok: false, error: "Borrador no encontrado." }, 404, request);

        if (b.action === "approve") {
          if (auth.role !== "admin") {
            return json({ ok: false, error: "Solo el administrador humano puede aprobar envíos." }, 403, request);
          }
          if (item.opted_out) {
            return json({ ok: false, error: "Bloqueado por Gate: este prospecto tiene opt-out activo." }, 409, request);
          }
          const toEmail = String(b.to_email || item.to_email || "").trim();
          if (!toEmail || !toEmail.includes("@") || toEmail.includes("pendiente@verificar")) {
            return json({ ok: false, error: "Bloqueado por Gate: asigna un correo electrónico válido antes de aprobar." }, 400, request);
          }
          await db.prepare(`
            UPDATE outbox
            SET to_email = ?, subject = COALESCE(?, subject), body = COALESCE(?, body),
                status = 'approved', approved_at = datetime('now'), updated_at = datetime('now')
            WHERE id = ?
          `).bind(toEmail, b.subject ?? null, b.body ?? null, oid).run();
          await auditLog(db, "outbox_approve", auth.role, request.headers.get("CF-Connecting-IP"), `Aprobado ${oid} -> ${toEmail}`);
          return json({ ok: true, status: "approved" }, 200, request);
        }

        if (b.action === "reject") {
          await db.prepare("UPDATE outbox SET status = 'rejected', updated_at = datetime('now') WHERE id = ?").bind(oid).run();
          return json({ ok: true, status: "rejected" }, 200, request);
        }

        if (b.action === "edit") {
          await db.prepare(`
            UPDATE outbox
            SET to_email = COALESCE(?, to_email), subject = COALESCE(?, subject), body = COALESCE(?, body), updated_at = datetime('now')
            WHERE id = ?
          `).bind(b.to_email ?? null, b.subject ?? null, b.body ?? null, oid).run();
          return json({ ok: true }, 200, request);
        }

        if (b.action === "mark_sent") {
          if (item.status !== "approved" && auth.role === "engine") {
            return json({ ok: false, error: "El motor solo puede marcar como enviado un correo previamente aprobado por el humano." }, 403, request);
          }
          await db.prepare("UPDATE outbox SET status = 'sent', sent_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").bind(oid).run();
          await db.prepare("UPDATE prospects SET stage = 'sent', updated_at = datetime('now') WHERE id = ?").bind(item.prospect_id).run();
          await db.prepare(
            "INSERT INTO cycle_logs (decision, summary, actions_count, ai_provider) VALUES ('send_approved', ?, 1, 'smtp')"
          ).bind(`Enviado correo aprobado a ${item.org_name} (${item.to_email}).`).run();
          return json({ ok: true, status: "sent" }, 200, request);
        }

        return json({ ok: false, error: "Acción no reconocida." }, 400, request);
      }

      // GET/POST/PATCH /api/replies
      if (stripped === "/api/replies" && request.method === "GET") {
        const rows = await db.prepare("SELECT * FROM replies ORDER BY received_at DESC LIMIT 100").all();
        return json({ ok: true, replies: rows.results || [] }, 200, request);
      }

      if (stripped === "/api/replies" && request.method === "POST") {
        const b = await request.json();
        const fromEmail = String(b.from_email || "").trim().toLowerCase();
        const bodyText = String(b.received_body || "").trim();
        if (!fromEmail || !bodyText) return json({ ok: false, error: "Correo y contenido requeridos." }, 400, request);

        const classification = b.classification || classifyReplyText(bodyText);
        const draftReply = b.draft_reply !== undefined ? b.draft_reply : buildReplyDraft(classification, b.from_name || "");
        const status = classification === "opt_out" ? "opt_out_honored" : (classification === "ooo" ? "archived" : "needs_review");

        const prospect = await db.prepare("SELECT id FROM prospects WHERE lower(contact_email) = ?").bind(fromEmail).first();
        if (b.only_known_prospects === true && !prospect?.id) {
          const outMatch = await db.prepare("SELECT id FROM outbox WHERE lower(to_email) = ? LIMIT 1").bind(fromEmail).first();
          if (!outMatch?.id) {
            return json({ ok: true, ignored: true, reason: "not_a_known_prospect" }, 200, request);
          }
        }
        const rid = uid("rep");
        await db.prepare(`
          INSERT INTO replies (id, prospect_id, from_email, from_name, subject, received_body, classification, draft_reply, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(rid, prospect?.id || null, fromEmail, b.from_name || "", b.subject || "(Sin asunto)", bodyText, classification, draftReply, status).run();

        if (prospect?.id) {
          if (classification === "opt_out") {
            await db.prepare("UPDATE prospects SET opted_out = 1, stage = 'opted_out', updated_at = datetime('now') WHERE id = ?").bind(prospect.id).run();
          } else if (classification === "interested" || classification === "objection") {
            await db.prepare("UPDATE prospects SET stage = 'replied', updated_at = datetime('now') WHERE id = ?").bind(prospect.id).run();
          }
        }

        await db.prepare(
          "INSERT INTO cycle_logs (decision, summary, actions_count, ai_provider) VALUES ('handle_replies', ?, 1, 'classifier')"
        ).bind(`Respuesta de ${fromEmail} clasificada como "${classification}".`).run();

        return json({ ok: true, id: rid, classification, status, draft_reply: draftReply }, 201, request);
      }

      const replyMatch = stripped.match(/^\/api\/replies\/([^/]+)$/);
      if (replyMatch && request.method === "PATCH") {
        const rid = replyMatch[1];
        const b = await request.json();
        await db.prepare(
          "UPDATE replies SET draft_reply = COALESCE(?, draft_reply), status = COALESCE(?, status), updated_at = datetime('now') WHERE id = ?"
        ).bind(b.draft_reply ?? null, b.status ?? null, rid).run();
        return json({ ok: true }, 200, request);
      }

      // GET/POST/PATCH /api/inbound
      if (stripped === "/api/inbound" && request.method === "GET") {
        const rows = await db.prepare("SELECT * FROM inbound_leads ORDER BY created_at DESC LIMIT 100").all();
        return json({ ok: true, leads: rows.results || [] }, 200, request);
      }

      if (stripped === "/api/inbound" && request.method === "POST") {
        const b = await request.json();
        const id = uid("inb");
        await db.prepare(
          "INSERT INTO inbound_leads (id, name, org_name, email, product_interest, channel, message) VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).bind(id, b.name || "Sin nombre", b.org_name || "", b.email || "", b.product_interest || "jovenesstem", b.channel || "manual", b.message || "").run();
        return json({ ok: true, id }, 201, request);
      }

      // GET/POST/PATCH /api/calendar
      if (stripped === "/api/calendar" && request.method === "GET") {
        const rows = await db.prepare("SELECT * FROM calendar_events ORDER BY scheduled_at ASC LIMIT 100").all();
        return json({ ok: true, events: rows.results || [] }, 200, request);
      }

      if (stripped === "/api/calendar" && request.method === "POST") {
        const b = await request.json();
        const id = uid("cal");
        await db.prepare(
          "INSERT INTO calendar_events (id, prospect_id, title, event_type, scheduled_at, notes) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(id, b.prospect_id || null, b.title || "Demo JóvenesSTEM / stemOS", b.event_type || "meeting", b.scheduled_at || new Date().toISOString(), b.notes || "").run();
        if (b.prospect_id) {
          await db.prepare("UPDATE prospects SET stage = 'meeting', updated_at = datetime('now') WHERE id = ?").bind(b.prospect_id).run();
        }
        return json({ ok: true, id }, 201, request);
      }

      // GET /api/numbers — Funnel analytics
      if (stripped === "/api/numbers" && request.method === "GET") {
        const [stages, outboxStats, settings, sentToday] = await Promise.all([
          db.prepare("SELECT stage, COUNT(*) AS c FROM prospects GROUP BY stage").all(),
          db.prepare("SELECT status, COUNT(*) AS c FROM outbox GROUP BY status").all(),
          getSettingsMap(db),
          getTodaySentCount(db)
        ]);
        const stageMap = {};
        for (const r of stages.results || []) stageMap[r.stage] = Number(r.c);
        const outboxMap = {};
        for (const r of outboxStats.results || []) outboxMap[r.status] = Number(r.c);

        return json({
          ok: true,
          funnel: {
            discovered: Object.values(stageMap).reduce((a, b) => a + b, 0),
            profiled: (stageMap.profiled || 0) + (stageMap.drafted || 0) + (stageMap.sent || 0) + (stageMap.replied || 0) + (stageMap.meeting || 0),
            drafted: (outboxMap.awaiting_approval || 0) + (outboxMap.approved || 0) + (outboxMap.sent || 0),
            sent: outboxMap.sent || 0,
            replied: (stageMap.replied || 0) + (stageMap.meeting || 0),
            meetings: stageMap.meeting || 0
          },
          outbox: outboxMap,
          daily_send_cap: Number(settings.daily_send_cap || 20),
          sent_today: sentToday
        }, 200, request);
      }

      // GET/PATCH /api/settings
      if (stripped === "/api/settings" && request.method === "GET") {
        const settings = await getSettingsMap(db);
        return json({ ok: true, settings }, 200, request);
      }

      if (stripped === "/api/settings" && request.method === "PATCH") {
        const b = await request.json();
        const allowedKeys = [
          "engine_enabled", "require_approval", "cycle_minutes",
          "daily_send_cap", "office_start_hour", "office_end_hour",
          "ai_provider", "yzai_base_url", "sender_name", "sender_email"
        ];
        for (const k of allowedKeys) {
          if (b[k] !== undefined) {
            await db.prepare(
              "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
            ).bind(k, String(b[k])).run();
          }
        }
        return json({ ok: true, settings: await getSettingsMap(db) }, 200, request);
      }

      // POST /api/engine/heartbeat — Sellbird 15-min deterministic decision engine
      if (stripped === "/api/engine/heartbeat" && request.method === "POST") {
        const settings = await getSettingsMap(db);
        await db.prepare(
          "INSERT INTO settings (key, value, updated_at) VALUES ('last_heartbeat', datetime('now'), datetime('now')) ON CONFLICT(key) DO UPDATE SET value = datetime('now'), updated_at = datetime('now')"
        ).run();

        if (settings.engine_enabled !== "true") {
          await db.prepare("INSERT INTO cycle_logs (decision, summary, actions_count) VALUES ('paused', 'Motor pausado por el usuario desde el panel.', 0)").run();
          return json({ ok: true, decision: "paused", reason: "Kill-switch activo" }, 200, request);
        }

        const sentToday = await getTodaySentCount(db);
        const dailyCap = Number(settings.daily_send_cap || 20);
        const remainingCap = Math.max(0, dailyCap - sentToday);

        const [approvedOutbox, needsProfile, needsDraft, pendingReplies] = await Promise.all([
          db.prepare("SELECT o.*, p.org_name, p.opted_out FROM outbox o JOIN prospects p ON p.id = o.prospect_id WHERE o.status = 'approved' AND p.opted_out = 0 AND (o.channel IS NULL OR o.channel = 'email') ORDER BY o.approved_at ASC LIMIT 5").all(),
          db.prepare("SELECT * FROM prospects WHERE stage = 'discovered' AND opted_out = 0 AND website != '' ORDER BY created_at ASC LIMIT 3").all(),
          db.prepare("SELECT * FROM prospects WHERE stage = 'profiled' AND opted_out = 0 ORDER BY updated_at ASC LIMIT 3").all(),
          db.prepare("SELECT COUNT(*) AS c FROM replies WHERE status = 'needs_review'").first()
        ]);

        // Exact Sellbird deterministic priority:
        // handle_replies > send_approved > write_campaigns > profile > idle
        let decision = "idle";
        let payload = [];

        if (Number(pendingReplies?.c || 0) > 0) {
          decision = "handle_replies";
        } else if ((approvedOutbox.results || []).length > 0 && remainingCap > 0) {
          decision = "send_approved";
          payload = (approvedOutbox.results || []).slice(0, remainingCap);
        } else if ((needsDraft.results || []).length > 0) {
          decision = "write_campaigns";
          payload = needsDraft.results || [];
        } else if ((needsProfile.results || []).length > 0) {
          decision = "profile";
          payload = needsProfile.results || [];
        }

        const b = await request.json().catch(() => ({}));
        if (b.log_summary) {
          await db.prepare(
            "INSERT INTO cycle_logs (decision, summary, actions_count, ai_provider) VALUES (?, ?, ?, ?)"
          ).bind(b.log_decision || decision, String(b.log_summary).slice(0, 300), Number(b.actions_count || 0), b.ai_provider || "engine").run();
        }

        return json({
          ok: true,
          decision,
          remaining_daily_cap: remainingCap,
          office_hours: {
            start: Number(settings.office_start_hour || 8),
            end: Number(settings.office_end_hour || 19)
          },
          items: payload
        }, 200, request);
      }

      // GET /api/export/prospects.csv — Sellbird export parity
      if (stripped === "/api/export/prospects.csv" && request.method === "GET") {
        const rows = await db.prepare("SELECT org_name, org_type, city, website, contact_name, contact_role, contact_email, email_status, stage, why_selected FROM prospects ORDER BY created_at DESC").all();
        const header = "org_name,org_type,city,website,contact_name,contact_role,contact_email,email_status,stage,why_selected";
        const esc = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
        const lines = (rows.results || []).map(r => [r.org_name, r.org_type, r.city, r.website, r.contact_name, r.contact_role, r.contact_email, r.email_status, r.stage, r.why_selected].map(esc).join(","));
        return new Response([header, ...lines].join("\n"), {
          status: 200,
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": "attachment; filename=\"yepzhi-sell-prospects.csv\""
          }
        });
      }

      return json({ ok: false, error: "Endpoint no encontrado." }, 404, request);
    }

    // -----------------------------------------------------------------------
    // Static Assets under /sell/*
    // -----------------------------------------------------------------------
    if (env && env.ASSETS) {
      const assetPath = stripped === "/" || stripped === "" ? "/" : stripped;
      const assetUrl = new URL(assetPath, url.origin);
      const assetRes = await env.ASSETS.fetch(new Request(assetUrl.toString(), request));
      if (assetRes.status !== 404) {
        const headers = new Headers(assetRes.headers);
        headers.set("X-Content-Type-Options", "nosniff");
        headers.set("X-Frame-Options", "SAMEORIGIN");
        headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
        return new Response(assetRes.body, { status: assetRes.status, statusText: assetRes.statusText, headers });
      }
      // SPA fallback
      const fallbackUrl = new URL("/", url.origin);
      return env.ASSETS.fetch(new Request(fallbackUrl.toString(), request));
    }

    return new Response("Not found", { status: 404 });
  }
};
