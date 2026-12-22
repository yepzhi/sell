(() => {
  const BASE = window.location.pathname.startsWith("/sell") ? "/sell" : "";
  const API = `${BASE}/api`;
  const TOKEN_KEY = "yepzhi_sell_token";

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || "",
    view: "today",
    subtab: "approvals",
    campaigns: [],
    settings: {}
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function vlog(msg, level = "info") {
    const panel = $("#verbose-panel");
    const logEl = $("#verbose-log");
    if (!panel || !logEl) return;
    panel.hidden = false;
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    const line = document.createElement("div");
    line.className = `vlog-line ${level}`;
    line.innerHTML = `<span class="vlog-time">[${hh}:${mm}:${ss}]</span>${esc(msg)}`;
    logEl.appendChild(line);
    while (logEl.children.length > 120) logEl.removeChild(logEl.firstChild);
    logEl.scrollTop = logEl.scrollHeight;
  }

  function logTrace(trace) {
    if (!Array.isArray(trace)) return;
    for (const item of trace) {
      vlog(`${item.t ? `${item.t} ` : ""}${item.msg || item}`, item.level || "info");
    }
  }

  function toast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 3400);
  }

  async function api(path, opts = {}) {
    const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
    if (state.token) headers["Authorization"] = `Bearer ${state.token}`;
    const res = await fetch(`${API}${path}`, { ...opts, headers });
    if (res.status === 401) {
      logout(false);
      throw new Error("Sesión expirada");
    }
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (Array.isArray(data.trace) && data.trace.length) logTrace(data.trace);
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `Error HTTP ${res.status}`);
    }
    return data;
  }

  function showAuth() {
    $("#auth-gate").hidden = false;
    $("#app-shell").hidden = true;
    $("#pin-input").focus();
  }

  function showApp() {
    $("#auth-gate").hidden = true;
    $("#app-shell").hidden = false;
  }

  function logout(notify = true) {
    state.token = "";
    localStorage.removeItem(TOKEN_KEY);
    showAuth();
    if (notify) toast("Sesión cerrada.");
  }

  // Navigation
  function switchView(view) {
    state.view = view;
    $$(".nav-tab").forEach(btn => {
      const active = btn.dataset.view === view;
      btn.classList.toggle("active", active);
      if (active) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });
    $$(".view").forEach(sec => {
      sec.hidden = sec.id !== `view-${view}`;
    });
    loadCurrentView();
  }

  function switchSubtab(sub) {
    state.subtab = sub;
    $$(".subtab").forEach(btn => btn.classList.toggle("active", btn.dataset.subtab === sub));
    $$(".subview").forEach(div => { div.hidden = div.id !== `outbound-${sub}`; });
    if (sub === "approvals" || sub === "approved") loadOutbox();
    if (sub === "replies") loadReplies();
    if (sub === "campaigns") loadCampaigns();
  }

  async function loadCurrentView() {
    try {
      if (state.view === "today") await loadToday();
      else if (state.view === "campaigns") await loadCampaigns();
      else if (state.view === "outbound") {
        await loadCampaigns();
        if (state.subtab === "replies") await loadReplies();
        else await loadOutbox();
      }
      else if (state.view === "inbound") await loadInbound();
      else if (state.view === "people") { await loadCampaigns(); await loadPeople(); }
      else if (state.view === "calendar") await loadCalendar();
      else if (state.view === "numbers") await loadNumbers();
    } catch (err) {
      toast(err.message);
    }
  }

  // 1. TODAY
  async function loadToday() {
    const data = await api("/today");
    $("#today-headline").textContent = data.headline;
    $("#kpi-awaiting").textContent = data.kpis.awaiting_approval;
    $("#kpi-replies").textContent = data.kpis.replies_to_review;
    $("#kpi-sent-today").textContent = `${data.kpis.sent_today} / ${data.daily_send_cap}`;
    $("#kpi-meetings").textContent = data.kpis.scheduled_meetings;

    const pill = $("#engine-pill");
    pill.textContent = data.engine_enabled ? `Motor activo · ${data.cycle_minutes} min` : "Motor pausado";
    pill.className = `status-badge ${data.engine_enabled ? "online" : "paused"}`;
    $("#btn-toggle-engine").textContent = data.engine_enabled ? "Pausar motor" : "Reanudar motor";
    $("#btn-toggle-engine").dataset.enabled = String(data.engine_enabled);

    const badge = $("#badge-outbound");
    const pendingTotal = data.kpis.awaiting_approval + data.kpis.replies_to_review;
    badge.textContent = pendingTotal;
    badge.hidden = pendingTotal === 0;

    $("#last-heartbeat-label").textContent = data.last_heartbeat
      ? `Último latido del motor local: ${data.last_heartbeat} UTC`
      : "Último latido del motor local: aún sin conectar (puedes operar directo desde este panel).";

    const logsEl = $("#today-logs");
    if (!data.recent_logs.length) {
      logsEl.innerHTML = `<p class="muted small">Sin ciclos registrados todavía. Ve a Outbound → Campañas y Discover para encontrar tus primeros prospectos.</p>`;
    } else {
      logsEl.innerHTML = data.recent_logs.map(l => `
        <div class="log-row">
          <div>
            <span class="tag">${esc(l.decision)}</span>
            <span style="margin-left:8px;">${esc(l.summary)}</span>
          </div>
          <span class="muted small">${esc(l.ran_at)}</span>
        </div>
      `).join("");
    }

    const campEl = $("#today-campaigns");
    if (campEl) {
      const camps = data.campaigns || [];
      campEl.innerHTML = camps.map(c => {
        const label = c.product === "stemos" ? "stemOS" : c.product === "lot" ? "LOT" : c.product === "bose" ? "Bose Hi-Def" : "JóvenesSTEM";
        return `
          <article class="item-card" data-campaign-jump="${esc(c.id)}" data-product="${esc(c.product)}">
            <span class="tag ${esc(c.product)}">${label}</span>
            <h4 class="item-title" style="margin-top:8px;">${esc(c.name)}</h4>
            <p class="muted small">${esc(c.target_icp)}</p>
            <div class="tag-row">
              <span class="tag">Prospectos: ${c.prospects_count || 0}</span>
              <span class="tag">Por aprobar: ${c.awaiting_count || 0}</span>
              <span class="tag verified">Enviados: ${c.sent_count || 0}</span>
            </div>
            <div class="item-actions" style="margin-top:10px;">
              <button type="button" class="btn-primary js-run-campaign" data-camp-id="${esc(c.id)}" data-product="${esc(c.product)}">▶ Correr campaña ahora</button>
              <button type="button" class="btn-ghost js-jump-discover" data-camp-id="${esc(c.id)}" data-product="${esc(c.product)}">Buscar manual ($0)</button>
            </div>
          </article>
        `;
      }).join("");
    }

    const searchEl = $("#today-searches");
    if (searchEl) {
      const runs = data.recent_searches || [];
      if (!runs.length) {
        searchEl.innerHTML = `<p class="muted small">Aún no has ejecutado búsquedas. Usa <strong>Buscar leads ($0)</strong> en cualquiera de tus campañas de arriba para empezar en OpenStreetMap, Instagram o Facebook.</p>`;
      } else {
        searchEl.innerHTML = runs.map(r => {
          const prev = Array.isArray(r.results_preview) ? r.results_preview : [];
          const pills = prev.map(x => {
            const href = x.url || x.website || "";
            return href
              ? `<a class="preview-pill" href="${esc(href)}" target="_blank" rel="noopener">${esc(x.org_name)}${x.phone ? ` · ${esc(x.phone)}` : ""} ↗</a>`
              : `<span class="preview-pill">${esc(x.org_name)}${x.contact_email ? ` · ${esc(x.contact_email)}` : ""}</span>`;
          }).join("");
          return `
            <div class="search-run-row">
              <div class="search-run-head">
                <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                  <span class="tag channel">${esc(r.source)}</span>
                  <strong style="font-size:0.88rem;">${esc(r.query)}</strong>
                  <span class="muted small">· ${esc(r.city || "")}</span>
                </div>
                <div style="display:flex; align-items:center; gap:8px;">
                  <span class="tag verified">${r.found_count} hallados · ${r.added_count} nuevos</span>
                  <span class="muted small">${esc(r.ran_at)}</span>
                </div>
              </div>
              ${pills ? `<div class="preview-pills">${pills}</div>` : ""}
            </div>
          `;
        }).join("");
      }
    }
  }

  // 2. OUTBOUND — Approvals, Approved/Sent, Replies, Campaigns
  async function loadOutbox() {
    const data = await api("/outbox");
    const awaiting = data.items.filter(i => i.status === "awaiting_approval");
    const others = data.items.filter(i => i.status !== "awaiting_approval");

    const badge = $("#badge-outbound");
    badge.textContent = awaiting.length;
    badge.hidden = awaiting.length === 0;

    const appEl = $("#approval-list");
    if (!awaiting.length) {
      appEl.innerHTML = `<div class="card"><p class="muted">No hay correos pendientes de aprobación. Ve a <strong>Personas</strong> y presiona <strong>Redactar correo (IA)</strong> sobre cualquier prospecto.</p></div>`;
    } else {
      appEl.innerHTML = awaiting.map(item => {
        const ch = item.channel || "email";
        const chLabel = ch === "whatsapp" ? "WhatsApp" : ch === "instagram" ? "Instagram DM" : ch === "facebook" ? "Facebook DM" : "Email";
        const digits = String(item.phone || "").replace(/\D/g, "");
        const mxPhone = digits.length >= 10 ? `52${digits.slice(-10)}` : "";
        const igUrl = item.instagram_url || "";
        const fbUrl = item.facebook_url || "";
        const socialUrl = igUrl || fbUrl;
        return `
        <article class="item-card" data-outbox-id="${esc(item.id)}" data-channel="${esc(ch)}" data-phone="${esc(mxPhone)}" data-social-url="${esc(socialUrl)}">
          <div class="item-top">
            <div>
              <h4 class="item-title">${esc(item.org_name || "Prospecto")} ${item.city ? `· ${esc(item.city)}` : ""}</h4>
              <div class="tag-row">
                <span class="tag ${esc(item.product || "jovenesstem")}">${item.product === "stemos" ? "stemOS" : item.product === "lot" ? "LOT" : item.product === "bose" ? "Bose Hi-Def" : "JóvenesSTEM"}</span>
                <span class="tag channel">${chLabel}</span>
                ${ch === "email" ? `<span class="tag ${esc(item.email_status || "guess")}">Correo: ${esc(item.email_status || "guess")}</span>` : ""}
                <span class="tag">IA: ${esc(item.ai_provider || "yzai")}</span>
                ${igUrl ? `<a class="tag" href="${esc(igUrl)}" target="_blank" rel="noopener">IG ↗</a>` : ""}
                ${fbUrl ? `<a class="tag" href="${esc(fbUrl)}" target="_blank" rel="noopener">FB ↗</a>` : ""}
                ${item.website ? `<a class="tag" href="${esc(item.website.startsWith("http") ? item.website : "https://" + item.website)}" target="_blank" rel="noopener">Web ↗</a>` : ""}
                ${mxPhone ? `<span class="tag verified">WA: ${esc(digits.slice(-10))}</span>` : ""}
              </div>
            </div>
          </div>
          <div class="why-box"><strong>Por qué se eligió:</strong> ${esc(item.why_selected || item.ai_rationale || "Coincide con tu perfil ideal (ICP).")}</div>
          <div class="draft-editor">
            <input class="ed-to" type="${ch === "email" ? "email" : "text"}" value="${esc(item.to_email)}" placeholder="${ch === "email" ? "correo@institucion.edu.mx" : "Teléfono / IG / FB"}" />
            <input class="ed-subject" type="text" value="${esc(item.subject)}" placeholder="Asunto" ${ch === "email" ? "" : "hidden"} />
            <textarea class="ed-body" rows="${ch === "email" ? "7" : "4"}">${esc(item.body)}</textarea>
          </div>
          <div class="item-actions">
            ${ch === "email" ? `<button type="button" class="btn-primary js-approve">Aprobar para envío</button><button type="button" class="btn-ghost js-open-gmail">Abrir en Gmail</button>` : ""}
            ${mxPhone ? `<button type="button" class="btn-whatsapp js-open-whatsapp">📱 Abrir WhatsApp</button>` : ""}
            ${socialUrl ? `<button type="button" class="btn-social js-copy-open-social">📋 Copiar DM y abrir ${igUrl ? "IG" : "FB"}</button>` : ""}
            <button type="button" class="btn-ghost js-mark-sent">✓ Ya lo envié</button>
            <button type="button" class="btn-ghost danger-text js-reject">Rechazar</button>
          </div>
        </article>
      `;
      }).join("");
    }

    const otherEl = $("#approved-list");
    if (!others.length) {
      otherEl.innerHTML = `<div class="card"><p class="muted">Aún no hay correos aprobados o enviados.</p></div>`;
    } else {
      otherEl.innerHTML = others.map(item => `
        <article class="item-card" data-outbox-id="${esc(item.id)}">
          <div class="item-top">
            <div>
              <h4 class="item-title">${esc(item.org_name)} — ${esc(item.subject)}</h4>
              <div class="tag-row">
                <span class="tag ${item.status === "sent" ? "verified" : item.status === "approved" ? "jovenesstem" : "invalid"}">${esc(item.status)}</span>
                <span class="tag">${esc(item.to_email)}</span>
              </div>
            </div>
          </div>
          ${item.status === "approved" ? `
            <div class="item-actions">
              <button type="button" class="btn-ghost js-open-gmail-readonly" data-to="${esc(item.to_email)}" data-sub="${esc(item.subject)}" data-body="${esc(item.body)}">Abrir en Gmail</button>
              <button type="button" class="btn-primary js-mark-sent">Marcar como enviado</button>
            </div>
          ` : `<p class="muted small">Enviado: ${esc(item.sent_at || item.updated_at)}</p>`}
        </article>
      `).join("");
    }
  }

  async function loadReplies() {
    const data = await api("/replies");
    const el = $("#replies-list");
    if (!data.replies.length) {
      el.innerHTML = `<div class="card"><p class="muted">Aún no hay respuestas registradas.</p></div>`;
      return;
    }
    el.innerHTML = data.replies.map(r => `
      <article class="item-card" data-reply-id="${esc(r.id)}">
        <div class="item-top">
          <div>
            <h4 class="item-title">${esc(r.from_name || r.from_email)} — ${esc(r.subject)}</h4>
            <div class="tag-row">
              <span class="tag ${esc(r.classification)}">${esc(r.classification)}</span>
              <span class="tag">${esc(r.status)}</span>
            </div>
          </div>
        </div>
        <div class="why-box"><strong>Mensaje recibido:</strong> ${esc(r.received_body)}</div>
        ${r.draft_reply ? `
          <textarea class="reply-draft-box" rows="5">${esc(r.draft_reply)}</textarea>
          <div class="item-actions">
            <button type="button" class="btn-primary js-reply-gmail" data-to="${esc(r.from_email)}" data-sub="Re: ${esc(r.subject)}">Responder en Gmail</button>
            <button type="button" class="btn-ghost js-reply-done">Marcar respondida</button>
          </div>
        ` : `<p class="muted small">Sin respuesta requerida (${esc(r.status)}).</p>`}
      </article>
    `).join("");
  }

  async function loadCampaigns() {
    const data = await api("/campaigns");
    state.campaigns = data.campaigns;
    const opts = state.campaigns.map(c => `<option value="${esc(c.id)}" data-product="${esc(c.product)}">${esc(c.name)}</option>`).join("");
    if ($("#discover-campaign")) $("#discover-campaign").innerHTML = opts;
    if ($("#social-discover-campaign")) $("#social-discover-campaign").innerHTML = opts;
    if ($("#prospect-campaign")) $("#prospect-campaign").innerHTML = opts;

    const list = $("#campaigns-list");
    if (list) {
      list.innerHTML = state.campaigns.map(c => `
        <article class="item-card">
          <span class="tag ${esc(c.product)}">${c.product === "stemos" ? "stemOS" : c.product === "lot" ? "LOT" : c.product === "bose" ? "Bose Hi-Def" : "JóvenesSTEM"}</span>
          <h4 class="item-title" style="margin-top:8px;">${esc(c.name)}</h4>
          <p class="muted small">${esc(c.target_icp)}</p>
          <div class="tag-row">
            <span class="tag">Prospectos: ${c.prospects_count || 0}</span>
            <span class="tag">Por aprobar: ${c.awaiting_count || 0}</span>
            <span class="tag verified">Enviados: ${c.sent_count || 0}</span>
          </div>
          <div class="item-actions" style="margin-top:10px;">
            <button type="button" class="btn-primary js-run-campaign" data-camp-id="${esc(c.id)}" data-product="${esc(c.product)}">▶ Correr campaña ahora</button>
          </div>
        </article>
      `).join("");
    }
  }

  // 3. INBOUND
  async function loadInbound() {
    const data = await api("/inbound");
    const el = $("#inbound-list");
    if (!data.leads.length) {
      el.innerHTML = `<div class="card"><p class="muted">Sin leads entrantes todavía. También puedes enviar leads desde jovenesstem.com o stemos.org vía POST a <code>https://yepzhi.com/sell/api/inbound/public</code>.</p></div>`;
      return;
    }
    el.innerHTML = data.leads.map(l => `
      <article class="item-card">
        <div class="item-top">
          <div>
            <h4 class="item-title">${esc(l.name)} ${l.org_name ? `· ${esc(l.org_name)}` : ""}</h4>
            <div class="tag-row">
              <span class="tag ${esc(l.product_interest)}">${esc(l.product_interest)}</span>
              <span class="tag">${esc(l.channel)}</span>
              <span class="tag">${esc(l.email)}</span>
            </div>
          </div>
          <span class="muted small">${esc(l.created_at)}</span>
        </div>
        ${l.message ? `<p class="small">${esc(l.message)}</p>` : ""}
      </article>
    `).join("");
  }

  // 4. PEOPLE
  async function loadPeople() {
    const data = await api("/prospects");
    const el = $("#people-list");
    if (!data.prospects.length) {
      el.innerHTML = `<div class="card"><p class="muted">No hay prospectos todavía. Usa <strong>Agregar prospecto</strong> o <strong>Outbound → Campañas y Discover</strong>.</p></div>`;
      return;
    }
    el.innerHTML = data.prospects.map(p => {
      let signals = [];
      try { signals = JSON.parse(p.signals_json || "[]"); } catch {}
      return `
        <article class="item-card" data-prospect-id="${esc(p.id)}">
          <div class="item-top">
            <div>
              <h4 class="item-title">${esc(p.org_name)} ${p.city ? `· ${esc(p.city)}` : ""}</h4>
              <div class="tag-row">
                <span class="tag">${esc(p.stage)}</span>
                <span class="tag ${esc(p.email_status)}">${esc(p.contact_email || "Sin correo")} (${esc(p.email_status)})</span>
                ${p.phone ? `<span class="tag verified">WA: ${esc(p.phone)}</span>` : ""}
                ${p.instagram_url ? `<a class="tag" href="${esc(p.instagram_url)}" target="_blank" rel="noopener">IG ↗</a>` : ""}
                ${p.facebook_url ? `<a class="tag" href="${esc(p.facebook_url)}" target="_blank" rel="noopener">FB ↗</a>` : ""}
                ${p.website ? `<a class="tag" href="${esc(p.website.startsWith("http") ? p.website : "https://" + p.website)}" target="_blank" rel="noopener">Sitio web ↗</a>` : ""}
              </div>
            </div>
          </div>
          ${signals.length ? `<div class="why-box"><strong>Señales detectadas:</strong> ${esc(signals.join(" · "))}</div>` : (p.why_selected ? `<p class="muted small">${esc(p.why_selected)}</p>` : "")}
          <div class="item-actions">
            <button type="button" class="btn-primary js-draft">Redactar correo (IA)</button>
            <button type="button" class="btn-ghost js-profile">Leer web ($0)</button>
            <button type="button" class="btn-ghost danger-text js-delete-prospect">Eliminar</button>
          </div>
        </article>
      `;
    }).join("");
  }

  // 5. CALENDAR
  async function loadCalendar() {
    const data = await api("/calendar");
    const el = $("#calendar-list");
    if (!data.events.length) {
      el.innerHTML = `<div class="card"><p class="muted">Sin reuniones agendadas todavía.</p></div>`;
      return;
    }
    el.innerHTML = data.events.map(ev => `
      <article class="item-card">
        <div class="item-top">
          <div>
            <h4 class="item-title">${esc(ev.title)}</h4>
            <div class="tag-row">
              <span class="tag jovenesstem">${esc(ev.event_type)}</span>
              <span class="tag">${esc(ev.scheduled_at)}</span>
            </div>
          </div>
        </div>
        ${ev.notes ? `<p class="muted small">${esc(ev.notes)}</p>` : ""}
      </article>
    `).join("");
  }

  // 6. NUMBERS
  async function loadNumbers() {
    const data = await api("/numbers");
    const f = data.funnel;
    const maxVal = Math.max(1, f.discovered);
    const steps = [
      ["Descubiertos", f.discovered],
      ["Perfilados", f.profiled],
      ["Borradores", f.drafted],
      ["Enviados", f.sent],
      ["Respuestas", f.replied],
      ["Reuniones", f.meetings]
    ];
    $("#funnel-bars").innerHTML = steps.map(([label, val]) => `
      <div class="funnel-row">
        <strong>${label}</strong>
        <div class="progress-track"><div class="progress-fill" style="width:${Math.round((val / maxVal) * 100)}%"></div></div>
        <span>${val}</span>
      </div>
    `).join("");

    const pct = Math.min(100, Math.round((data.sent_today / Math.max(1, data.daily_send_cap)) * 100));
    $("#cap-summary").textContent = `${data.sent_today} de ${data.daily_send_cap} correos enviados hoy (${pct}%).`;
    $("#cap-fill").style.width = `${pct}%`;
  }

  // Settings Modal
  async function openSettings() {
    const data = await api("/settings");
    state.settings = data.settings;
    $("#set-engine-enabled").checked = data.settings.engine_enabled === "true";
    $("#set-daily-cap").value = data.settings.daily_send_cap || 20;
    $("#set-office-start").value = data.settings.office_start_hour || 8;
    $("#set-office-end").value = data.settings.office_end_hour || 19;
    $("#set-yzai-url").value = data.settings.yzai_base_url || "https://api-yzai.yepzhi.com/v1";
    $("#set-sender-name").value = data.settings.sender_name || "Alberto Yépiz";
    $("#set-sender-email").value = data.settings.sender_email || "yepzhi@gmail.com";
    $("#settings-dialog").showModal();
  }

  function openGmailCompose(to, subject, body) {
    const url = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(to)}&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    window.open(url, "_blank", "noopener");
  }

  // Event Listeners
  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("#auth-error").hidden = true;
    try {
      const pin = $("#pin-input").value.trim();
      const data = await api("/auth/login", { method: "POST", body: JSON.stringify({ pin }) });
      state.token = data.token;
      localStorage.setItem(TOKEN_KEY, data.token);
      $("#pin-input").value = "";
      showApp();
      switchView("today");
    } catch (err) {
      $("#auth-error").textContent = err.message;
      $("#auth-error").hidden = false;
    }
  });

  $$(".nav-tab").forEach(btn => btn.addEventListener("click", () => switchView(btn.dataset.view)));
  $$(".subtab").forEach(btn => btn.addEventListener("click", () => switchSubtab(btn.dataset.subtab)));

  $("#btn-toggle-verbose")?.addEventListener("click", () => {
    const panel = $("#verbose-panel");
    if (!panel) return;
    panel.hidden = !panel.hidden;
    if (!panel.hidden && !$("#verbose-log")?.children.length) {
      vlog("Consola Verbose activa. Presiona '▶ Correr campaña ahora' o cualquier búsqueda para ver cada paso en vivo.", "info");
    }
  });
  $("#btn-clear-verbose")?.addEventListener("click", () => { if ($("#verbose-log")) $("#verbose-log").innerHTML = ""; });
  $("#btn-close-verbose")?.addEventListener("click", () => { if ($("#verbose-panel")) $("#verbose-panel").hidden = true; });
  $("#btn-refresh").addEventListener("click", () => { loadCurrentView(); toast("Actualizado."); });
  $("#btn-logout").addEventListener("click", () => logout(true));
  $("#btn-open-settings").addEventListener("click", () => openSettings().catch(e => toast(e.message)));
  $("#btn-close-settings").addEventListener("click", () => $("#settings-dialog").close());
  $("#btn-go-approvals").addEventListener("click", () => { switchView("outbound"); switchSubtab("approvals"); });

  $("#btn-run-cycle-now").addEventListener("click", async () => {
    const btn = $("#btn-run-cycle-now");
    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = "Ejecutando ciclo…";
    try {
      vlog("═══ Ciclo rápido iniciado (JóvenesSTEM · Hermosillo) ═══", "info");
      toast("1/3 Buscando escuelas en Hermosillo ($0)…");
      const disc = await api("/discover", {
        method: "POST",
        body: JSON.stringify({ campaign_id: "camp-jovenesstem-mx", city: "Hermosillo", org_type: "school", limit: 6 })
      });
      vlog(`Búsqueda lista: ${disc.found} hallados, ${disc.added} nuevos (${disc.source || "osm"})`, "ok");
      const list = await api("/prospects");
      const candidates = (list.prospects || []).filter(p => p.stage === "discovered" || p.stage === "profiled").slice(0, 3);
      vlog(`Candidatos para redactar: ${candidates.length}`, "info");
      let drafted = 0;
      for (const p of candidates) {
        if (p.stage === "discovered" && p.website) {
          toast(`2/3 Leyendo web de ${p.org_name}…`);
          vlog(`Perfilando web de ${p.org_name} (${p.website})…`, "info");
          await api(`/prospects/${p.id}/profile`, { method: "POST" }).catch(err => vlog(`Aviso web: ${err.message}`, "warn"));
        }
        toast(`3/3 Redactando correo para ${p.org_name}…`);
        vlog(`Redactando mensaje para ${p.org_name}…`, "info");
        await api(`/prospects/${p.id}/draft`, { method: "POST" });
        drafted++;
      }
      vlog(`═══ Ciclo completo: ${drafted} borradores listos en Por aprobar ═══`, "ok");
      toast(`Ciclo completo: ${drafted} borradores listos para tu OK.`);
      await loadToday();
    } catch (err) {
      vlog(`ERROR: ${err.message}`, "err");
      toast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  $("#btn-toggle-engine").addEventListener("click", async () => {
    const currentlyOn = $("#btn-toggle-engine").dataset.enabled === "true";
    try {
      await api("/settings", { method: "PATCH", body: JSON.stringify({ engine_enabled: !currentlyOn }) });
      toast(!currentlyOn ? "Motor reanudado." : "Motor pausado.");
      loadToday();
    } catch (err) { toast(err.message); }
  });

  $("#settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/settings", {
        method: "PATCH",
        body: JSON.stringify({
          engine_enabled: $("#set-engine-enabled").checked ? "true" : "false",
          daily_send_cap: $("#set-daily-cap").value,
          office_start_hour: $("#set-office-start").value,
          office_end_hour: $("#set-office-end").value,
          yzai_base_url: $("#set-yzai-url").value.trim(),
          sender_name: $("#set-sender-name").value.trim(),
          sender_email: $("#set-sender-email").value.trim()
        })
      });
      $("#settings-dialog").close();
      toast("Ajustes guardados.");
      loadToday();
    } catch (err) { toast(err.message); }
  });

  $("#discover-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const btn = $("#btn-discover");
    btn.disabled = true;
    $("#discover-status").textContent = "Consultando Nominatim + Photon ($0)…";
    vlog(`Buscando ${fd.get("org_type")} en ${fd.get("city")}…`, "info");
    try {
      const data = await api("/discover", {
        method: "POST",
        body: JSON.stringify({
          campaign_id: fd.get("campaign_id"),
          city: fd.get("city"),
          org_type: fd.get("org_type"),
          limit: 12
        })
      });
      $("#discover-status").textContent = `Listo (${data.source || "osm"}): ${data.found} encontrados, ${data.added} nuevos agregados a Personas.`;
      vlog(`Resultados: ${data.found} hallados, ${data.added} nuevos guardados.`, "ok");
      toast(`${data.added} prospectos nuevos agregados.`);
      loadCampaigns();
    } catch (err) {
      vlog(`ERROR en Discover: ${err.message}`, "err");
      $("#discover-status").textContent = err.message;
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  const DEFAULT_KEYWORDS = {
    bose: "salon de eventos",
    lot: "lote de autos",
    jovenesstem: "preparatoria",
    stemos: "universidad ingenieria"
  };

  $("#social-discover-campaign")?.addEventListener("change", (e) => {
    const prod = e.target.selectedOptions?.[0]?.dataset?.product;
    if (prod && DEFAULT_KEYWORDS[prod] && $("#social-keyword")) {
      $("#social-keyword").value = DEFAULT_KEYWORDS[prod];
    }
  });

  $("#social-discover-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const btn = $("#btn-social-discover");
    btn.disabled = true;
    const statusEl = $("#social-discover-status");
    statusEl.textContent = `Buscando en ${fd.get("network").toUpperCase()} ($0)…`;
    vlog(`Búsqueda social: ${fd.get("network").toUpperCase()} · "${fd.get("keyword")}" en ${fd.get("city")}…`, "info");
    try {
      const data = await api("/discover/social", {
        method: "POST",
        body: JSON.stringify({
          campaign_id: fd.get("campaign_id"),
          city: fd.get("city"),
          network: fd.get("network"),
          keyword: fd.get("keyword"),
          limit: 10
        })
      });
      statusEl.textContent = `Listo (${data.source || fd.get("network")}): ${data.found} hallados, ${data.added} nuevos agregados a Personas.`;
      vlog(`Búsqueda social lista: ${data.found} hallados, ${data.added} nuevos.`, "ok");
      toast(`${data.added} prospectos nuevos desde ${fd.get("network").toUpperCase()}.`);
      loadCampaigns();
    } catch (err) {
      vlog(`ERROR en búsqueda social: ${err.message}`, "err");
      statusEl.textContent = err.message;
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("#btn-toggle-add-prospect").addEventListener("click", () => {
    $("#add-prospect-card").hidden = !$("#add-prospect-card").hidden;
  });

  $("#prospect-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api("/prospects", { method: "POST", body: JSON.stringify(Object.fromEntries(fd.entries())) });
      e.target.reset();
      $("#add-prospect-card").hidden = true;
      toast("Prospecto guardado.");
      loadPeople();
    } catch (err) { toast(err.message); }
  });

  $("#inbound-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api("/inbound", { method: "POST", body: JSON.stringify(Object.fromEntries(fd.entries())) });
      e.target.reset();
      toast("Lead guardado.");
      loadInbound();
    } catch (err) { toast(err.message); }
  });

  $("#reply-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const res = await api("/replies", { method: "POST", body: JSON.stringify(Object.fromEntries(fd.entries())) });
      e.target.reset();
      toast(`Clasificada como: ${res.classification}`);
      loadReplies();
    } catch (err) { toast(err.message); }
  });

  $("#calendar-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api("/calendar", { method: "POST", body: JSON.stringify(Object.fromEntries(fd.entries())) });
      e.target.reset();
      toast("Reunión agendada.");
      loadCalendar();
    } catch (err) { toast(err.message); }
  });

  $("#btn-export-csv").addEventListener("click", async () => {
    try {
      const res = await fetch(`${API}/export/prospects.csv`, {
        headers: { Authorization: `Bearer ${state.token}` }
      });
      if (!res.ok) throw new Error("Error exportando CSV");
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "yepzhi-sell-prospects.csv";
      a.click();
    } catch (err) { toast(err.message); }
  });

  // Delegated clicks for Approval Gate, People, Replies, Today Campaigns
  document.addEventListener("click", async (e) => {
    const runBtn = e.target.closest(".js-run-campaign");
    if (runBtn) {
      const cid = runBtn.dataset.campId;
      const prod = runBtn.dataset.product;
      const origText = runBtn.textContent;
      runBtn.disabled = true;
      runBtn.textContent = "Corriendo…";
      try {
        vlog(`═══ Corriendo campaña: ${prod.toUpperCase()} (${cid}) ═══`, "info");
        toast("1/3 Buscando prospectos ($0)…");
        let discRes = { found: 0, added: 0 };
        if (prod === "bose") {
          discRes = await api("/discover/social", {
            method: "POST",
            body: JSON.stringify({ campaign_id: cid, city: "Hermosillo", network: "instagram", keyword: "salon de eventos", limit: 6 })
          });
        } else if (prod === "lot") {
          discRes = await api("/discover/social", {
            method: "POST",
            body: JSON.stringify({ campaign_id: cid, city: "Hermosillo", network: "instagram", keyword: "lote de autos", limit: 6 })
          });
        } else if (prod === "stemos") {
          discRes = await api("/discover", {
            method: "POST",
            body: JSON.stringify({ campaign_id: cid, city: "Hermosillo", org_type: "university", limit: 6 })
          });
        } else {
          discRes = await api("/discover", {
            method: "POST",
            body: JSON.stringify({ campaign_id: cid, city: "Hermosillo", org_type: "school", limit: 6 })
          });
        }

        const list = await api(`/prospects?campaign_id=${encodeURIComponent(cid)}`);
        const allReady = (list.prospects || []).filter(p => p.stage === "discovered" || p.stage === "profiled");
        allReady.sort((a, b) => {
          const s = p => (p.contact_email ? 4 : 0) + (p.website ? 2 : 0) + ((p.phone || p.instagram_url || p.facebook_url) ? 1 : 0);
          return s(b) - s(a);
        });
        const candidates = allReady.slice(0, 3);
        vlog(`Seleccionados ${candidates.length} prospecto(s) priorizando correo/web/redes reales`, "info");
        let drafted = 0;
        for (const p of candidates) {
          if (p.stage === "discovered" && p.website) {
            toast(`2/3 Leyendo web de ${p.org_name}…`);
            vlog(`Leyendo web + validando MX de ${p.org_name}…`, "info");
            await api(`/prospects/${p.id}/profile`, { method: "POST" }).catch(err => vlog(`Aviso web: ${err.message}`, "warn"));
          }
          toast(`3/3 Redactando mensaje para ${p.org_name}…`);
          vlog(`Redactando borrador para ${p.org_name}…`, "info");
          try {
            await api(`/prospects/${p.id}/draft`, { method: "POST" });
            drafted++;
          } catch (err) {
            vlog(`Omitido ${p.org_name}: ${err.message}`, "warn");
          }
        }
        vlog(`═══ Fin de corrida: ${discRes.found || 0} hallados (${discRes.added || 0} nuevos), ${drafted} borradores en Outbound → Por aprobar ═══`, "ok");
        toast(`Listo: ${discRes.found || 0} hallados (${discRes.added || 0} nuevos), ${drafted} borradores listos en Por aprobar.`);
        await loadCurrentView();
      } catch (err) {
        vlog(`ERROR en campaña ${prod}: ${err.message}`, "err");
        toast(err.message);
      } finally {
        runBtn.disabled = false;
        runBtn.textContent = origText;
      }
      return;
    }

    const jumpBtn = e.target.closest(".js-jump-discover");
    if (jumpBtn) {
      const cid = jumpBtn.dataset.campId;
      const prod = jumpBtn.dataset.product;
      switchView("campaigns");
      await loadCampaigns();
      if ($("#discover-campaign") && cid) $("#discover-campaign").value = cid;
      if ($("#social-discover-campaign") && cid) $("#social-discover-campaign").value = cid;
      if (prod && DEFAULT_KEYWORDS[prod] && $("#social-keyword")) $("#social-keyword").value = DEFAULT_KEYWORDS[prod];
      return;
    }

    const card = e.target.closest(".item-card");
    if (!card) return;

    const oid = card.dataset.outboxId;
    if (oid) {
      if (e.target.classList.contains("js-approve")) {
        try {
          await api(`/outbox/${oid}`, {
            method: "PATCH",
            body: JSON.stringify({
              action: "approve",
              to_email: card.querySelector(".ed-to").value.trim(),
              subject: card.querySelector(".ed-subject").value.trim(),
              body: card.querySelector(".ed-body").value.trim()
            })
          });
          toast("Aprobado. El motor local lo enviará en el próximo ciclo (o ábrelo en Gmail).");
          loadOutbox();
        } catch (err) { toast(err.message); }
      } else if (e.target.classList.contains("js-reject")) {
        try {
          await api(`/outbox/${oid}`, { method: "PATCH", body: JSON.stringify({ action: "reject" }) });
          toast("Borrador rechazado.");
          loadOutbox();
        } catch (err) { toast(err.message); }
      } else if (e.target.classList.contains("js-open-gmail")) {
        openGmailCompose(
          card.querySelector(".ed-to").value.trim(),
          card.querySelector(".ed-subject").value.trim(),
          card.querySelector(".ed-body").value.trim()
        );
      } else if (e.target.classList.contains("js-open-gmail-readonly")) {
        openGmailCompose(e.target.dataset.to, e.target.dataset.sub, e.target.dataset.body);
      } else if (e.target.classList.contains("js-open-whatsapp")) {
        const phone = card.dataset.phone || "";
        const text = card.querySelector(".ed-body")?.value || "";
        if (phone) window.open(`https://wa.me/${phone}?text=${encodeURIComponent(text)}`, "_blank", "noopener");
      } else if (e.target.classList.contains("js-copy-open-social")) {
        const url = card.dataset.socialUrl || "";
        const text = card.querySelector(".ed-body")?.value || "";
        try { await navigator.clipboard.writeText(text); toast("Mensaje copiado. Pégalo en el DM y presiona 'Ya lo envié'."); }
        catch { toast("Abriendo perfil — copia el mensaje manualmente."); }
        if (url) window.open(url, "_blank", "noopener");
      } else if (e.target.classList.contains("js-mark-sent")) {
        try {
          await api(`/outbox/${oid}`, { method: "PATCH", body: JSON.stringify({ action: "mark_sent" }) });
          toast("Marcado como enviado.");
          loadOutbox();
        } catch (err) { toast(err.message); }
      }
      return;
    }

    const pid = card.dataset.prospectId;
    if (pid) {
      if (e.target.classList.contains("js-profile")) {
        e.target.disabled = true;
        e.target.textContent = "Leyendo web…";
        try {
          const r = await api(`/prospects/${pid}/profile`, { method: "POST" });
          toast(`Perfilado: ${r.profile.signals.length} señales · correo ${r.email_status}`);
          loadPeople();
        } catch (err) { toast(err.message); e.target.disabled = false; e.target.textContent = "Leer web ($0)"; }
      } else if (e.target.classList.contains("js-draft")) {
        e.target.disabled = true;
        e.target.textContent = "Redactando…";
        try {
          const r = await api(`/prospects/${pid}/draft`, { method: "POST" });
          toast(`Borrador listo (${r.draft.provider}). Revísalo en Outbound → Por aprobar.`);
          loadPeople();
        } catch (err) { toast(err.message); e.target.disabled = false; e.target.textContent = "Redactar correo (IA)"; }
      } else if (e.target.classList.contains("js-delete-prospect")) {
        try {
          await api(`/prospects/${pid}`, { method: "DELETE" });
          toast("Prospecto eliminado.");
          loadPeople();
        } catch (err) { toast(err.message); }
      }
      return;
    }

    const rid = card.dataset.replyId;
    if (rid) {
      if (e.target.classList.contains("js-reply-gmail")) {
        const draft = card.querySelector(".reply-draft-box")?.value || "";
        openGmailCompose(e.target.dataset.to, e.target.dataset.sub, draft);
      } else if (e.target.classList.contains("js-reply-done")) {
        try {
          await api(`/replies/${rid}`, { method: "PATCH", body: JSON.stringify({ status: "sent" }) });
          toast("Respuesta marcada como atendida.");
          loadReplies();
        } catch (err) { toast(err.message); }
      }
    }
  });

  // Boot
  if (state.token) {
    showApp();
    switchView("today");
  } else {
    showAuth();
  }
})();
