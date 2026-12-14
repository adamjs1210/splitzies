/* Splitzies — iPhone-first Splitwise clone */

const CURRENCIES = {
  USD: { symbol: "$", label: "USD" },
  EUR: { symbol: "€", label: "EUR" },
  GBP: { symbol: "£", label: "GBP" },
};

const AVATARS = [
  "😀", "😎", "🥳", "🤠", "🦊", "🐻",
  "🐼", "🦁", "🐸", "🐙", "🦄", "🐝",
  "👩", "👨", "👧", "👦", "🧑", "👵",
];

const COLORS = [
  "#4F46E5", "#059669", "#D97706", "#DC2626",
  "#0284C7", "#7C3AED", "#DB2777", "#0D9488",
];

const state = {
  view: "events", // 'events' | 'event'
  eventTab: "expenses", // 'expenses' | 'settle' | 'people'
  events: [],
  allPeople: [],
  currentEvent: null, // bundle from /api/events/:id
};

// --- Helpers ---

function getTheme() {
  const saved = localStorage.getItem("splitzies_theme");
  if (saved === "dark" || saved === "light") return saved;
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("splitzies_theme", theme);
}

function toggleTheme() {
  const next = getTheme() === "dark" ? "light" : "dark";
  applyTheme(next);
  render();
}

applyTheme(getTheme());

function todayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function shiftDateISO(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(y, m - 1, d + deltaDays);
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  const dd = String(dt.getDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

function fmtMoney(amount, currency = "USD") {
  const sym = CURRENCIES[currency]?.symbol || `${currency} `;
  const val = Number(amount || 0);
  const absStr = Math.abs(val).toFixed(2);
  return val < 0 ? `-${sym}${absStr}` : `${sym}${absStr}`;
}

let _toastTimer = null;
function showToast(message, type = "error") {
  let el = document.getElementById("app-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "app-toast";
    document.body.appendChild(el);
  }
  el.className = `toast-banner ${type}`;
  el.innerHTML = `<span>${esc(message)}</span><span style="opacity:0.8; font-size:16px;">✕</span>`;
  el.onclick = () => {
    el.remove();
    if (_toastTimer) clearTimeout(_toastTimer);
  };
  if (_toastTimer) clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => {
    el.remove();
  }, 3500);
}

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const err = await res.json();
      if (err.detail) msg = err.detail;
    } catch (_) {}
    throw new Error(msg);
  }
  return res.json();
}

function personById(id) {
  return state.currentEvent?.people?.find((p) => p.id === id) ||
    state.allPeople.find((p) => p.id === id) ||
    { id, name: "Unknown", avatar: "👤", color: "#6B7280" };
}

function avatarHTML(person, sm = false) {
  return `<span class="avatar ${sm ? "avatar-sm" : ""}" style="background:${esc(person.color || "#4F46E5")}22; border-color:${esc(person.color || "#4F46E5")}">${esc(person.avatar || "😀")}</span>`;
}

// --- Client-side split calculation (mirrors server math_logic.py) ---

function computeSplitsClient(totalAmount, splits) {
  const totalCents = Math.round((Number(totalAmount) || 0) * 100);
  if (totalCents <= 0) {
    return { valid: false, error: "Enter an amount greater than 0.00.", shares: {} };
  }

  const customItems = splits.filter((s) => s.split_type === "custom");
  const equalItems = splits.filter((s) => s.split_type === "equal");
  const excludedItems = splits.filter((s) => s.split_type === "excluded");

  let customSumCents = 0;
  for (const item of customItems) {
    const c = Math.round((Number(item.custom_amount) || 0) * 100);
    if (c < 0) {
      return { valid: false, error: "Custom amounts cannot be negative.", shares: {} };
    }
    customSumCents += c;
  }

  const remainderCents = totalCents - customSumCents;
  if (remainderCents < 0) {
    return {
      valid: false,
      error: `Custom amounts exceed total by ${(Math.abs(remainderCents) / 100).toFixed(2)}. Must balance to 0.00.`,
      shares: {},
    };
  }

  if (equalItems.length === 0 && remainderCents !== 0) {
    return {
      valid: false,
      error: `Unallocated remainder of ${(remainderCents / 100).toFixed(2)} with no one in Split Equally. Must balance to 0.00.`,
      shares: {},
    };
  }

  const shares = {};
  for (const item of customItems) {
    const c = Math.round((Number(item.custom_amount) || 0) * 100);
    shares[item.person_id] = c / 100;
  }
  if (equalItems.length > 0) {
    const sorted = [...equalItems].sort((a, b) => a.person_id - b.person_id);
    const m = sorted.length;
    const base = Math.floor(remainderCents / m);
    const extra = remainderCents % m;
    sorted.forEach((item, idx) => {
      const c = base + (idx < extra ? 1 : 0);
      shares[item.person_id] = c / 100;
    });
  }
  for (const item of excludedItems) {
    shares[item.person_id] = 0;
  }
  return { valid: true, error: null, shares };
}

// --- Data Loading ---

async function loadHome() {
  const [events, people] = await Promise.all([api("/api/events"), api("/api/people")]);
  state.events = events;
  state.allPeople = people;
  state.view = "events";
  state.currentEvent = null;
  render();
}

async function openEvent(eventId, tab = state.eventTab) {
  const [bundle, people] = await Promise.all([
    api(`/api/events/${eventId}`),
    api("/api/people"),
  ]);
  state.currentEvent = bundle;
  state.allPeople = people;
  state.view = "event";
  state.eventTab = tab || "expenses";
  render();
}

function refreshCombinedTransfers() {
  render();
}

// --- Render Root ---

function render() {
  const root = document.getElementById("app");
  if (state.view === "events") {
    root.innerHTML = renderEventsView();
  } else {
    root.innerHTML = renderEventDetailView();
  }
}

function renderEventsView() {
  const cards = state.events.length
    ? state.events
        .map(
          (ev) => `
      <div class="card event-card" style="${ev.is_settled ? "opacity:0.75;" : ""}" onclick="openEvent(${ev.id}, 'expenses')">
        <div>
          <div style="font-weight:700; font-size:17px;">${esc(ev.name)}</div>
          <div class="expense-meta">${ev.people_count} people · ${ev.expense_count} expenses</div>
        </div>
        <div style="display:flex; align-items:center; gap:6px;">
          ${ev.is_settled ? `<span class="badge green">✓ Settled Up</span>` : ""}
          <span class="badge">${esc(ev.default_currency)}</span>
        </div>
      </div>`
        )
        .join("")
    : `<div class="card" style="text-align:center; color:var(--muted); padding:32px 16px;">
        <div style="font-size:36px; margin-bottom:8px;">🧾</div>
        <div style="font-weight:600; color:var(--text);">No events yet</div>
        <div style="font-size:14px; margin-top:4px;">Create an event like "Tahoe Trip" or "Euro Vacation" to start splitting.</div>
      </div>`;

  return `
    <div class="top-bar">
      <div class="top-bar-row">
        <h1 class="top-title brand-lockup">
          <img class="brand-logo" src="/static/favicon.svg" alt="" />
          <span>Splitzies</span>
        </h1>
        <div style="display:flex; align-items:center; gap:8px;">
          <button class="icon-btn" onclick="toggleTheme()" title="Toggle Dark Theme">${getTheme() === "dark" ? "☀️" : "🌙"}</button>
          <button class="icon-btn" onclick="openPeopleDirectoryModal()">👥 People</button>
        </div>
      </div>
    </div>
    <div class="content">
      <div class="section-label">Events</div>
      ${cards}
    </div>
    <div class="fab-bar">
      <button class="btn-primary" onclick="openNewEventModal()">+ New Event</button>
    </div>
  `;
}

function renderEventDetailView() {
  const b = state.currentEvent;
  const ev = b.event;
  let body = "";
  let fab = "";

  if (state.eventTab === "expenses") {
    body = renderExpensesTab(b);
    fab = `<div class="fab-bar"><button class="btn-primary" onclick="openExpenseModal(null)">+ Add Expense</button></div>`;
  } else if (state.eventTab === "settle") {
    body = renderSettleTab(b);
    fab = `<div class="fab-bar"><button class="btn-primary" onclick="openPaymentModal()">+ Record Payment</button></div>`;
  } else {
    body = renderEventPeopleTab(b);
    fab = `<div class="fab-bar"><button class="btn-primary" onclick="openAddPersonToEventModal()">+ Add Person to Event</button></div>`;
  }

  return `
    <div class="top-bar">
      <div class="top-bar-row">
        <button class="icon-btn" onclick="loadHome()">← Events</button>
        <h1 class="top-title">${esc(ev.name)}</h1>
        <button class="icon-btn" onclick="openEditEventModal()">⚙️</button>
      </div>
      <div class="seg-tabs">
        <button class="seg-tab ${state.eventTab === "expenses" ? "active" : ""}" onclick="switchTab('expenses')">Expenses</button>
        <button class="seg-tab ${state.eventTab === "settle" ? "active" : ""}" onclick="switchTab('settle')">Settle Up</button>
        <button class="seg-tab ${state.eventTab === "people" ? "active" : ""}" onclick="switchTab('people')">People (${b.people.length})</button>
      </div>
    </div>
    <div class="content">${body}</div>
    ${fab}
  `;
}

function switchTab(tab) {
  state.eventTab = tab;
  render();
}

function renderExpensesTab(b) {
  const ev = b.event;
  if (!b.people.length) {
    return `<div class="card" style="text-align:center; padding:24px 16px;">
      <div style="font-weight:600;">Add people first</div>
      <div class="expense-meta" style="margin:6px 0 12px;">Add avatars to this event before adding expenses.</div>
      <button class="btn-secondary" onclick="switchTab('people')">Go to People</button>
    </div>`;
  }

  if (!b.expenses.length && !b.payments.length) {
    return `<div class="card" style="text-align:center; color:var(--muted); padding:28px 16px;">
      <div style="font-size:32px; margin-bottom:6px;">💸</div>
      <div style="font-weight:600; color:var(--text);">No expenses yet</div>
      <div style="font-size:14px; margin-top:4px;">Tap "+ Add Expense" below to log your first expense.</div>
    </div>`;
  }

  const expHTML = b.expenses.length
    ? b.expenses
        .map((exp) => {
          const payer = personById(exp.paid_by_person_id);
          let fxSub = "";
          if (exp.currency !== ev.default_currency && exp.fx_rate) {
            const converted = exp.amount * exp.fx_rate;
            fxSub = `<div class="expense-meta">≈ ${fmtMoney(converted, ev.default_currency)}</div>`;
          }
          return `
            <div class="card expense-item" onclick="openExpenseModal(${exp.id})">
              <div style="display:flex; align-items:center; gap:10px; min-width:0;">
                ${avatarHTML(payer, true)}
                <div style="min-width:0;">
                  <div style="font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(exp.title)}</div>
                  <div class="expense-meta">${esc(exp.date)} · Paid by ${esc(payer.name)}</div>
                </div>
              </div>
              <div class="expense-amount">
                <div>${fmtMoney(exp.amount, exp.currency)}</div>
                ${fxSub}
              </div>
            </div>
          `;
        })
        .join("")
    : `<div class="card" style="text-align:center; color:var(--muted); padding:18px;">No expenses yet</div>`;

  const transfersHTML = b.payments.length
    ? `
      <div class="section-label">Transfers (${b.payments.length})</div>
      ${b.payments
        .map((item) => {
          const payer = personById(item.payer_person_id);
          const payee = personById(item.payee_person_id);
          return `
            <div class="card expense-item" onclick="openPaymentModal(${item.payer_person_id}, ${item.payee_person_id}, ${item.amount}, '${item.currency}', ${item.id})">
              <div style="display:flex; align-items:center; gap:10px; min-width:0;">
                ${avatarHTML(payer, true)}
                <div style="min-width:0;">
                  <div style="font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">🔄 ${esc(payer.name)} → ${esc(payee.name)}</div>
                  <div class="expense-meta">${esc(item.date)}${item.note ? " · " + esc(item.note) : ""}</div>
                </div>
              </div>
              <div class="expense-amount">
                <span class="badge green">${fmtMoney(item.amount, item.currency)}</span>
              </div>
            </div>
          `;
        })
        .join("")}
    `
    : "";

  return `<div class="section-label">Expenses (${b.expenses.length})</div>${expHTML}${transfersHTML}`;
}

function renderSettleTab(b) {
  const s = b.settlements;
  const famSection = `
    <div class="card">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
        <div>
          <div style="font-weight:700;">Families / Couples</div>
          <div class="expense-meta">Combine people who pay together</div>
        </div>
        <button class="icon-btn primary" onclick="openFamilyModal()">+ Group</button>
      </div>
      ${
        b.families.length
          ? `<div style="margin-top:10px; display:flex; flex-direction:column; gap:6px;">
              ${b.families
                .map(
                  (f) => `
                <div style="display:flex; justify-content:space-between; align-items:center; background:var(--bg); padding:8px 10px; border-radius:10px;">
                  <div>
                    <div style="font-weight:600; font-size:14px;">${esc(f.name)}</div>
                    <div class="expense-meta">${f.member_ids.map((id) => esc(personById(id).name)).join(" + ")}</div>
                  </div>
                  <button class="clear-custom-btn" onclick="deleteFamily(${f.id})" title="Ungroup">×</button>
                </div>`
                )
                .join("")}
            </div>`
          : ""
      }
    </div>
  `;

  if (!b.expenses.length && !b.payments.length) {
    return `${famSection}<div class="card" style="text-align:center; color:var(--muted); padding:24px;">No expenses or transfers recorded yet.</div>`;
  }

  const curr = s.currency;
  const rateNote = Object.entries(s.rates || {})
    .filter(([c]) => c !== curr)
    .map(([c, r]) => `1 ${c} = ${Number(r).toFixed(4)} ${curr}`)
    .join(" · ");

  const familiesHTML = s.families
    .map(
      (f) => `
      <div class="card family-card">
        <div style="font-weight:700; margin-bottom:6px;">👨‍👩‍👧 ${esc(f.name)}</div>
        ${f.members
          .map(
            (m) => `
          <div class="balance-row">
            <div style="display:flex; align-items:center; gap:8px;">
              ${avatarHTML(m, true)}
              <span style="font-weight:600;">${esc(m.name)}</span>
            </div>
            <div style="text-align:right; font-size:13px;">
              <div>Paid ${fmtMoney(m.paid, curr)}</div>
              <div class="expense-meta">Owed ${fmtMoney(m.owed, curr)}</div>
            </div>
          </div>`
          )
          .join("")}
        <div class="family-totals">
          <span>Family Total</span>
          <span>Paid ${fmtMoney(f.paid, curr)} · Owed ${fmtMoney(f.owed, curr)} · <span style="color:${f.net >= 0 ? "var(--green)" : "var(--red)"}">${f.net >= 0 ? "+" : ""}${fmtMoney(f.net, curr)}</span></span>
        </div>
      </div>`
    )
    .join("");

  const ungroupedHTML = s.ungrouped.length
    ? `<div class="card">
        ${s.ungrouped
          .map(
            (m) => `
          <div class="balance-row">
            <div style="display:flex; align-items:center; gap:8px;">
              ${avatarHTML(m, true)}
              <div>
                <div style="font-weight:600;">${esc(m.name)}</div>
                <div class="expense-meta">Paid ${fmtMoney(m.paid, curr)} · Owed ${fmtMoney(m.owed, curr)}</div>
              </div>
            </div>
            <span class="badge ${m.net >= 0 ? "green" : "red"}">${m.net >= 0 ? "+" : ""}${fmtMoney(m.net, curr)}</span>
          </div>`
          )
          .join("")}
      </div>`
    : "";

  const transfersHTML = s.transfers.length
    ? s.transfers
        .map((t) => {
          const multiCurrText = Object.entries(t.amounts_by_currency || {})
            .map(([c, amt]) => fmtMoney(amt, c))
            .join(" / ");
          const payButtons = Object.entries(t.amounts_by_currency || {})
            .map(
              ([c, amt]) =>
                `<button class="icon-btn primary" onclick="openPaymentModal(${t.from_person_id}, ${t.to_person_id}, ${amt}, '${c}')">Pay ${fmtMoney(amt, c)}</button>`
            )
            .join("");
          return `
            <div class="card">
              <div style="font-weight:700; font-size:16px;">${esc(t.from_name)} → ${esc(t.to_name)}</div>
              <div class="expense-meta" style="margin:2px 0 8px;">${multiCurrText}</div>
              <div style="display:flex; flex-wrap:wrap; gap:8px;">${payButtons}</div>
            </div>
          `;
        })
        .join("")
    : `<div class="card" style="color:var(--green); font-weight:600; text-align:center;">✓ All settled up!</div>`;

  return `
    ${famSection}
    <div class="section-label">Balances (${curr})</div>
    ${rateNote ? `<div class="expense-meta" style="margin:0 4px;">Rates: ${esc(rateNote)}</div>` : ""}
    ${familiesHTML}
    ${ungroupedHTML}
    <div class="section-label">Settle Up Transfers</div>
    ${transfersHTML}
  `;
}

function renderEventPeopleTab(b) {
  if (!b.people.length) {
    return `<div class="card" style="text-align:center; color:var(--muted); padding:28px 16px;">
      No people in this event yet. Tap "+ Add Person to Event" below.
    </div>`;
  }
  return `
    <div class="section-label">People in Event (${b.people.length})</div>
    <div class="card">
      ${b.people
        .map(
          (p) => `
        <div class="balance-row">
          <div style="display:flex; align-items:center; gap:10px; cursor:pointer; flex:1;" onclick="openEditPersonModal(${p.id})">
            ${avatarHTML(p)}
            <span style="font-weight:600;">${esc(p.name)}</span>
          </div>
          <div style="display:flex; align-items:center; gap:6px;">
            <button class="icon-btn" onclick="openEditPersonModal(${p.id})">Edit</button>
            <button class="clear-custom-btn" onclick="removePersonFromEvent(${p.id})" title="Remove from event">×</button>
          </div>
        </div>`
        )
        .join("")}
    </div>
  `;
}

// --- Modal Helpers ---

function showModal(html) {
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this) closeModal()">
      <div class="modal-sheet">${html}</div>
    </div>
  `;
}

function closeModal() {
  document.getElementById("modal-root").innerHTML = "";
}

// --- Event Modals ---

function openNewEventModal() {
  const peopleChecks = state.allPeople
    .map(
      (p) => `
      <label style="display:flex; align-items:center; gap:8px; padding:6px 0;">
        <input type="checkbox" class="new-ev-person" value="${p.id}" checked />
        ${avatarHTML(p, true)}
        <span>${esc(p.name)}</span>
      </label>`
    )
    .join("");

  showModal(`
    <h2 style="margin:0 0 12px;">New Event</h2>
    <div class="field">
      <label>Event Name</label>
      <input type="text" id="ev-name" placeholder="e.g. Lake Tahoe Weekend" />
    </div>
    <div class="field">
      <label>Default Currency</label>
      <select id="ev-curr">
        <option value="USD">USD ($)</option>
        <option value="EUR">EUR (€)</option>
        <option value="GBP">GBP (£)</option>
      </select>
    </div>
    ${state.allPeople.length ? `<div class="field"><label>Include People</label>${peopleChecks}</div>` : ""}
    <div style="display:flex; gap:10px; margin-top:14px;">
      <button class="btn-secondary" onclick="closeModal()">Cancel</button>
      <button class="btn-primary" onclick="submitNewEvent()">Create</button>
    </div>
  `);
}

async function submitNewEvent() {
  const name = document.getElementById("ev-name").value.trim();
  const default_currency = document.getElementById("ev-curr").value;
  if (!name) return showToast("Please enter an event name.");
  const person_ids = Array.from(document.querySelectorAll(".new-ev-person:checked")).map((el) =>
    Number(el.value)
  );
  const bundle = await api("/api/events", {
    method: "POST",
    body: JSON.stringify({ name, default_currency, person_ids }),
  });
  closeModal();
  state.currentEvent = bundle;
  state.view = "event";
  state.eventTab = "expenses";
  render();
}

function openEditEventModal() {
  const ev = state.currentEvent.event;
  showModal(`
    <h2 style="margin:0 0 12px;">Event Settings</h2>
    <div class="field">
      <label>Event Name</label>
      <input type="text" id="edit-ev-name" value="${esc(ev.name)}" />
    </div>
    <div class="field">
      <label>Default Currency</label>
      <select id="edit-ev-curr">
        <option value="USD" ${ev.default_currency === "USD" ? "selected" : ""}>USD ($)</option>
        <option value="EUR" ${ev.default_currency === "EUR" ? "selected" : ""}>EUR (€)</option>
        <option value="GBP" ${ev.default_currency === "GBP" ? "selected" : ""}>GBP (£)</option>
      </select>
    </div>
    <div style="display:flex; gap:10px; margin-top:14px;">
      <button class="btn-secondary" onclick="closeModal()">Cancel</button>
      <button class="btn-primary" onclick="submitEditEvent()">Save</button>
    </div>
    <button class="btn-secondary" style="margin-top:12px; color:var(--red); border-color:#FCA5A5;" onclick="deleteCurrentEvent()">Delete Event</button>
  `);
}

async function submitEditEvent() {
  const ev = state.currentEvent.event;
  const name = document.getElementById("edit-ev-name").value.trim();
  const default_currency = document.getElementById("edit-ev-curr").value;
  if (!name) return;
  const bundle = await api(`/api/events/${ev.id}`, {
    method: "PUT",
    body: JSON.stringify({ name, default_currency }),
  });
  closeModal();
  state.currentEvent = bundle;
  render();
}

async function deleteCurrentEvent() {
  if (!confirm("Delete this event and all its expenses?")) return;
  await api(`/api/events/${state.currentEvent.event.id}`, { method: "DELETE" });
  closeModal();
  await loadHome();
}

// --- People Modals ---

function openPeopleDirectoryModal() {
  const list = state.allPeople
    .map(
      (p) => `
      <div class="balance-row">
        <div style="display:flex; align-items:center; gap:10px; cursor:pointer; flex:1;" onclick="openEditPersonModal(${p.id})">
          ${avatarHTML(p)}
          <span style="font-weight:600;">${esc(p.name)}</span>
        </div>
        <button class="icon-btn" onclick="openEditPersonModal(${p.id})">Edit</button>
      </div>`
    )
    .join("");

  showModal(`
    <h2 style="margin:0 0 12px;">People</h2>
    <div class="field">
      <label>Name (no email or phone needed)</label>
      <input type="text" id="dir-p-name" placeholder="e.g. Maya" />
    </div>
    <div class="field">
      <label>Avatar (type any emoji from your keyboard, or tap below)</label>
      <input type="text" id="dir-p-avatar" value="😀" style="font-size:24px; text-align:center; width:76px; margin-bottom:6px;" oninput="syncEmojiInput(this, 'dir-emoji-grid')" />
      <div class="emoji-grid" id="dir-emoji-grid">
        ${AVATARS.map((a, i) => `<button type="button" class="emoji-opt ${i === 0 ? "selected" : ""}" data-emoji="${a}" onclick="selectEmoji(this, 'dir-p-avatar')">${a}</button>`).join("")}
      </div>
    </div>
    <button class="btn-primary" onclick="submitDirectoryPerson()">+ Add Person</button>
    <div style="margin-top:14px;">${list}</div>
  `);
}

function selectEmoji(btn, inputId) {
  btn.parentElement.querySelectorAll(".emoji-opt").forEach((b) => b.classList.remove("selected"));
  btn.classList.add("selected");
  const inp = document.getElementById(inputId);
  if (inp) inp.value = btn.dataset.emoji;
}

function syncEmojiInput(inp, gridId) {
  const val = inp.value.trim();
  const grid = document.getElementById(gridId);
  if (!grid) return;
  grid.querySelectorAll(".emoji-opt").forEach((b) => {
    b.classList.toggle("selected", b.dataset.emoji === val);
  });
}

async function submitDirectoryPerson() {
  const name = document.getElementById("dir-p-name").value.trim();
  if (!name) return showToast("Enter a name");
  const avatar = (document.getElementById("dir-p-avatar").value || "").trim() || "😀";
  const color = COLORS[state.allPeople.length % COLORS.length];
  await api("/api/people", {
    method: "POST",
    body: JSON.stringify({ name, avatar, color }),
  });
  state.allPeople = await api("/api/people");
  openPeopleDirectoryModal();
}

function openAddPersonToEventModal() {
  const existingIds = new Set(state.currentEvent.people.map((p) => p.id));
  const available = state.allPeople.filter((p) => !existingIds.has(p.id));

  showModal(`
    <h2 style="margin:0 0 12px;">Add Person to Event</h2>
    ${
      available.length
        ? `<div class="field">
            <label>Existing People</label>
            <div style="display:flex; flex-wrap:wrap; gap:8px;">
              ${available
                .map(
                  (p) => `<button class="icon-btn" onclick="addExistingPersonToEvent(${p.id})">${esc(p.avatar)} ${esc(p.name)}</button>`
                )
                .join("")}
            </div>
          </div>`
        : ""
    }
    <div class="field">
      <label>Or Create New Person</label>
      <input type="text" id="ev-p-name" placeholder="Name" />
    </div>
    <div class="field">
      <label>Avatar (type any emoji from your keyboard, or tap below)</label>
      <input type="text" id="ev-p-avatar" value="😀" style="font-size:24px; text-align:center; width:76px; margin-bottom:6px;" oninput="syncEmojiInput(this, 'ev-emoji-grid')" />
      <div class="emoji-grid" id="ev-emoji-grid">
        ${AVATARS.map((a, i) => `<button type="button" class="emoji-opt ${i === 0 ? "selected" : ""}" data-emoji="${a}" onclick="selectEmoji(this, 'ev-p-avatar')">${a}</button>`).join("")}
      </div>
    </div>
    <div style="display:flex; gap:10px; margin-top:14px;">
      <button class="btn-secondary" onclick="closeModal()">Close</button>
      <button class="btn-primary" onclick="submitNewPersonToEvent()">Add Person</button>
    </div>
  `);
}

async function addExistingPersonToEvent(personId) {
  const bundle = await api(`/api/events/${state.currentEvent.event.id}/people`, {
    method: "POST",
    body: JSON.stringify({ person_id: personId }),
  });
  closeModal();
  state.currentEvent = bundle;
  render();
}

async function submitNewPersonToEvent() {
  const name = document.getElementById("ev-p-name").value.trim();
  if (!name) return showToast("Enter a name");
  const avatar = (document.getElementById("ev-p-avatar").value || "").trim() || "😀";
  const color = COLORS[(state.allPeople.length + 1) % COLORS.length];
  const bundle = await api(`/api/events/${state.currentEvent.event.id}/people`, {
    method: "POST",
    body: JSON.stringify({ name, avatar, color }),
  });
  closeModal();
  state.currentEvent = bundle;
  state.allPeople = await api("/api/people");
  render();
}

async function removePersonFromEvent(personId) {
  try {
    const bundle = await api(`/api/events/${state.currentEvent.event.id}/people/${personId}`, {
      method: "DELETE",
    });
    state.currentEvent = bundle;
    render();
  } catch (e) {
    showToast(e.message);
  }
}

function openEditPersonModal(personId) {
  const p = personById(personId);
  showModal(`
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
      <h2 style="margin:0;">Edit Person</h2>
      <button class="icon-btn" onclick="closeModal()">✕</button>
    </div>
    <div class="field">
      <label>Name</label>
      <input type="text" id="edit-p-name" value="${esc(p.name)}" />
    </div>
    <div class="field">
      <label>Avatar (type any emoji from your keyboard, or tap below)</label>
      <input type="text" id="edit-p-avatar" value="${esc(p.avatar)}" style="font-size:24px; text-align:center; width:76px; margin-bottom:6px;" oninput="syncEmojiInput(this, 'edit-emoji-grid')" />
      <div class="emoji-grid" id="edit-emoji-grid">
        ${AVATARS.map((a) => `<button type="button" class="emoji-opt ${a === p.avatar ? "selected" : ""}" data-emoji="${a}" onclick="selectEmoji(this, 'edit-p-avatar')">${a}</button>`).join("")}
      </div>
    </div>
    <div style="display:flex; gap:10px; margin-top:14px;">
      <button class="btn-secondary" onclick="closeModal()">Cancel</button>
      <button class="btn-primary" onclick="submitEditPerson(${p.id}, '${esc(p.color || "#4F46E5")}')">Save</button>
    </div>
  `);
}

async function submitEditPerson(personId, color) {
  const name = document.getElementById("edit-p-name").value.trim();
  if (!name) return showToast("Enter a name");
  const avatar = (document.getElementById("edit-p-avatar").value || "").trim() || "😀";
  await api(`/api/people/${personId}`, {
    method: "PUT",
    body: JSON.stringify({ name, avatar, color }),
  });
  closeModal();
  state.allPeople = await api("/api/people");
  if (state.currentEvent) {
    state.currentEvent = await api(`/api/events/${state.currentEvent.event.id}`);
  }
  render();
}

// --- Expense Modal (with 3-section split, collapsible payer, day stepper, FX lookup) ---

let expDraft = null;

function openExpenseModal(expenseId) {
  const b = state.currentEvent;
  const ev = b.event;
  const existing = expenseId ? b.expenses.find((e) => e.id === expenseId) : null;

  const defaultPayer = existing ? existing.paid_by_person_id : b.people[0]?.id;
  const splits = b.people.map((p) => {
    if (existing) {
      const sh = existing.shares.find((s) => s.person_id === p.id);
      if (sh) {
        return {
          person_id: p.id,
          split_type: sh.split_type,
          custom_amount: sh.split_type === "custom" ? sh.amount : 0,
        };
      }
    }
    return { person_id: p.id, split_type: existing ? "excluded" : "equal", custom_amount: 0 };
  });

  expDraft = {
    id: existing ? existing.id : null,
    date: existing ? existing.date : todayISO(),
    title: existing ? existing.title : "",
    amount: existing ? String(existing.amount) : "",
    currency: existing ? existing.currency : ev.default_currency,
    fx_rate: existing ? existing.fx_rate : null,
    fx_loading: false,
    fx_error: null,
    paid_by_person_id: defaultPayer,
    payerCollapsed: Boolean(existing),
    splits,
  };

  renderExpenseModal();
}

function fetchDraftFx() {}

function updateFxBannerOnly() {}

function renderExpenseModal() {
  const b = state.currentEvent;
  const ev = b.event;
  const payer = personById(expDraft.paid_by_person_id);
  const splitRes = computeSplitsClient(expDraft.amount, expDraft.splits);

  const payerHTML = expDraft.payerCollapsed
    ? `<div class="payer-collapsed" onclick="expDraft.payerCollapsed=false; renderExpenseModal();">
        <div style="display:flex; align-items:center; gap:10px;">
          ${avatarHTML(payer, true)}
          <div>
            <div style="font-size:12px; color:var(--primary); font-weight:700;">PAID BY</div>
            <div style="font-weight:700;">${esc(payer.name)}</div>
          </div>
        </div>
        <span style="font-size:13px; font-weight:600; color:var(--primary);">Change ▾</span>
      </div>`
    : `<div class="payer-grid">
        ${b.people
          .map(
            (p) => `
          <button type="button" class="payer-tile ${p.id === expDraft.paid_by_person_id ? "selected" : ""}" onclick="selectPayer(${p.id})">
            ${avatarHTML(p, true)}
            <span>${esc(p.name)}</span>
          </button>`
          )
          .join("")}
      </div>`;

  const topItems = expDraft.splits.filter((s) => s.split_type === "custom");
  const midItems = expDraft.splits.filter((s) => s.split_type === "equal");
  const botItems = expDraft.splits.filter((s) => s.split_type === "excluded");

  function renderSplitRow(item) {
    const p = personById(item.person_id);
    const checked = item.split_type !== "excluded";
    const shareVal =
      item.split_type === "custom"
        ? Number(item.custom_amount || 0).toFixed(2)
        : item.split_type === "equal"
        ? (splitRes.shares[p.id] ?? 0).toFixed(2)
        : "0.00";

    return `
      <div class="split-person-row">
        <div class="split-person-left">
          <input type="checkbox" class="split-checkbox" ${checked ? "checked" : ""} onchange="toggleSplitCheck(${p.id}, this.checked)" />
          <div class="avatar-name-stack">
            ${avatarHTML(p, true)}
            <span class="pname">${esc(p.name)}</span>
          </div>
        </div>
        <div class="split-amount-wrap">
          <span style="font-weight:700; color:var(--muted);">${CURRENCIES[expDraft.currency].symbol}</span>
          <input
            type="number"
            step="0.01"
            min="0"
            inputmode="decimal"
            class="split-amount-input"
            value="${item.split_type === "custom" && item._raw !== undefined ? esc(item._raw) : shareVal}"
            onfocus="this.select()"
            onchange="setCustomSplit(${p.id}, this.value)"
            ${item.split_type === "excluded" ? "disabled" : ""}
          />
          ${
            item.split_type === "custom"
              ? `<button type="button" class="clear-custom-btn" onclick="clearCustomSplit(${p.id})" title="Return to Split Equally">×</button>`
              : ""
          }
        </div>
      </div>
    `;
  }

  showModal(`
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
      <h2 style="margin:0;">${expDraft.id ? "Edit Expense" : "New Expense"}</h2>
      <button class="icon-btn" onclick="closeModal()">✕</button>
    </div>

    ${
      !expDraft.id
        ? `<div class="seg-tabs" style="grid-template-columns:repeat(2, 1fr); margin:0 0 12px;">
            <button type="button" class="seg-tab active">Expense</button>
            <button type="button" class="seg-tab" onclick="openPaymentModal()">Transfer</button>
          </div>`
        : ""
    }

    <div class="field">
      <label>Date</label>
      <div class="date-stepper">
        <button type="button" class="step-btn" onclick="stepExpDate(-1)">−</button>
        <input type="date" id="exp-date" value="${esc(expDraft.date)}" onchange="onExpDateChange(this.value)" />
        <button type="button" class="step-btn" onclick="stepExpDate(1)">+</button>
      </div>
    </div>

    <div class="field">
      <label>Title</label>
      <input type="text" id="exp-title" placeholder="e.g. Dinner, Tickets, Groceries" value="${esc(expDraft.title)}" oninput="expDraft.title=this.value" />
    </div>

    <div class="field">
      <label>Amount & Currency</label>
      <div class="amount-currency-row">
        <input type="number" step="0.01" min="0" inputmode="decimal" id="exp-amount" placeholder="0.00" value="${esc(expDraft.amount)}" oninput="onExpAmountInput(this.value)" />
        <div class="curr-pills">
          ${Object.keys(CURRENCIES)
            .map(
              (c) => `<button type="button" class="curr-pill ${expDraft.currency === c ? "active" : ""}" onclick="onExpCurrencyChange('${c}')">${c}</button>`
            )
            .join("")}
        </div>
      </div>
    </div>

    <div id="fx-banner-slot"></div>

    <div class="field">
      <label>Who Paid?</label>
      ${payerHTML}
    </div>

    <div class="split-section">
      ${
        topItems.length
          ? `<div class="split-section-title">Specific Amounts (${topItems.length})</div>${topItems.map(renderSplitRow).join("")}`
          : ""
      }
      <div class="split-section-title">Split Equally (${midItems.length})</div>
      ${midItems.length ? midItems.map(renderSplitRow).join("") : `<div class="expense-meta" style="padding:6px 4px;">No one in Split Equally</div>`}
      ${
        botItems.length
          ? `<div class="split-section-title">Not Part of Expense (${botItems.length})</div>${botItems.map(renderSplitRow).join("")}`
          : ""
      }
    </div>

    <div id="split-validation-slot">
      ${!splitRes.valid && Number(expDraft.amount) > 0 ? `<div class="error-banner">${esc(splitRes.error)}</div>` : ""}
    </div>

    <div style="display:flex; gap:10px; margin-top:14px;">
      <button type="button" class="btn-secondary" onclick="closeModal()">Cancel</button>
      <button type="button" id="save-exp-btn" class="btn-primary" ${!splitRes.valid ? "disabled" : ""} onclick="saveExpense()">Save Expense</button>
    </div>
    ${
      expDraft.id
        ? `<button type="button" class="btn-secondary" style="margin-top:10px; color:var(--red); border-color:#FCA5A5;" onclick="deleteExpense(${expDraft.id})">Delete Expense</button>`
        : ""
    }
  `);

  updateFxBannerOnly();
}

function stepExpDate(delta) {
  expDraft.date = shiftDateISO(expDraft.date, delta);
  document.getElementById("exp-date").value = expDraft.date;
  if (expDraft.currency !== state.currentEvent.event.default_currency) {
    fetchDraftFx();
  }
}

function onExpDateChange(val) {
  if (!val) return;
  expDraft.date = val;
  if (expDraft.currency !== state.currentEvent.event.default_currency) {
    fetchDraftFx();
  }
}

function onExpAmountInput(val) {
  expDraft.amount = val;
  updateFxBannerOnly();
  // Re-render only split values + validation without losing input focus
  const splitRes = computeSplitsClient(expDraft.amount, expDraft.splits);
  const valSlot = document.getElementById("split-validation-slot");
  if (valSlot) {
    valSlot.innerHTML =
      !splitRes.valid && Number(expDraft.amount) > 0
        ? `<div class="error-banner">${esc(splitRes.error)}</div>`
        : "";
  }
  const saveBtn = document.getElementById("save-exp-btn");
  if (saveBtn) saveBtn.disabled = !splitRes.valid;
  // Update equal split amounts in place
  const inputs = document.querySelectorAll(".split-person-row");
  inputs.forEach((row) => {
    const inp = row.querySelector(".split-amount-input");
    const cb = row.querySelector(".split-checkbox");
    const clearBtn = row.querySelector(".clear-custom-btn");
    if (cb && cb.checked && !clearBtn && inp) {
      const pname = row.querySelector(".pname")?.textContent;
      const person = state.currentEvent.people.find((p) => p.name === pname);
      if (person && splitRes.shares[person.id] !== undefined) {
        inp.value = splitRes.shares[person.id].toFixed(2);
      }
    }
  });
}

function onExpCurrencyChange(curr) {
  expDraft.currency = curr;
  expDraft.fx_rate = null;
  renderExpenseModal();
  fetchDraftFx();
}

function selectPayer(personId) {
  expDraft.paid_by_person_id = personId;
  expDraft.payerCollapsed = true;
  renderExpenseModal();
}

function toggleSplitCheck(personId, isChecked) {
  const item = expDraft.splits.find((s) => s.person_id === personId);
  if (!item) return;
  if (!isChecked) {
    item.split_type = "excluded";
    item.custom_amount = 0;
    delete item._raw;
  } else {
    item.split_type = "equal";
    item.custom_amount = 0;
    delete item._raw;
  }
  renderExpenseModal();
}

function setCustomSplit(personId, val) {
  const item = expDraft.splits.find((s) => s.person_id === personId);
  if (!item) return;
  const num = parseFloat(val);
  if (isNaN(num)) return;
  item.split_type = "custom";
  item.custom_amount = num;
  delete item._raw;
  renderExpenseModal();
}

function clearCustomSplit(personId) {
  const item = expDraft.splits.find((s) => s.person_id === personId);
  if (!item) return;
  item.split_type = "equal";
  item.custom_amount = 0;
  delete item._raw;
  renderExpenseModal();
}

async function saveExpense() {
  const title = (expDraft.title || "").trim();
  if (!title) return showToast("Please enter a title.");
  const amount = parseFloat(expDraft.amount);
  const splitRes = computeSplitsClient(amount, expDraft.splits);
  if (!splitRes.valid) return showToast(splitRes.error);

  const payload = {
    date: expDraft.date,
    title,
    amount,
    currency: expDraft.currency,
    fx_rate: expDraft.fx_rate,
    fx_target_currency: state.currentEvent.event.default_currency,
    paid_by_person_id: expDraft.paid_by_person_id,
    splits: expDraft.splits.map((s) => ({
      person_id: s.person_id,
      split_type: s.split_type,
      custom_amount: s.split_type === "custom" ? Number(s.custom_amount || 0) : 0,
    })),
  };

  let bundle;
  if (expDraft.id) {
    bundle = await api(`/api/expenses/${expDraft.id}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
  } else {
    bundle = await api(`/api/events/${state.currentEvent.event.id}/expenses`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }
  closeModal();
  state.currentEvent = bundle;
  await refreshCombinedTransfers();
}

async function deleteExpense(expenseId) {
  if (!confirm("Delete this expense?")) return;
  const bundle = await api(`/api/expenses/${expenseId}`, { method: "DELETE" });
  closeModal();
  state.currentEvent = bundle;
  await refreshCombinedTransfers();
}

// --- Family & Payment Modals ---

function openFamilyModal() {
  const b = state.currentEvent;
  showModal(`
    <h2 style="margin:0 0 12px;">Group Family / Couple</h2>
    <div class="field">
      <label>Group Name</label>
      <input type="text" id="fam-name" placeholder="e.g. Smith Family" />
    </div>
    <div class="field">
      <label>Select Members</label>
      ${b.people
        .map(
          (p) => `
        <label style="display:flex; align-items:center; gap:8px; padding:6px 0;">
          <input type="checkbox" class="fam-member" value="${p.id}" />
          ${avatarHTML(p, true)}
          <span>${esc(p.name)}</span>
        </label>`
        )
        .join("")}
    </div>
    <div style="display:flex; gap:10px; margin-top:14px;">
      <button class="btn-secondary" onclick="closeModal()">Cancel</button>
      <button class="btn-primary" onclick="submitFamily()">Save Group</button>
    </div>
  `);
}

async function submitFamily() {
  const name = document.getElementById("fam-name").value.trim();
  if (!name) return showToast("Enter a group name.");
  const member_ids = Array.from(document.querySelectorAll(".fam-member:checked")).map((el) =>
    Number(el.value)
  );
  if (member_ids.length < 2) return showToast("Select at least 2 people for a family/couple.");
  const bundle = await api(`/api/events/${state.currentEvent.event.id}/families`, {
    method: "POST",
    body: JSON.stringify({ name, member_ids }),
  });
  closeModal();
  state.currentEvent = bundle;
  await refreshCombinedTransfers();
}

async function deleteFamily(familyId) {
  const bundle = await api(`/api/families/${familyId}`, { method: "DELETE" });
  state.currentEvent = bundle;
  await refreshCombinedTransfers();
}

function openPaymentModal(payerId = null, payeeId = null, amount = "", currency = null, paymentId = null) {
  const b = state.currentEvent;
  const existing = paymentId ? b.payments.find((p) => p.id === paymentId) : null;
  const defCurr = existing ? existing.currency : (currency || b.event.default_currency);
  const p1 = existing ? existing.payer_person_id : (payerId || b.people[0]?.id);
  const p2 = existing ? existing.payee_person_id : (payeeId || b.people[1]?.id || b.people[0]?.id);
  const amtVal = existing ? existing.amount : amount;
  const dateVal = existing ? existing.date : todayISO();
  const noteVal = existing ? existing.note : "";

  showModal(`
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
      <h2 style="margin:0;">${existing ? "Edit Transfer" : "Record Transfer"}</h2>
      <button class="icon-btn" onclick="closeModal()">✕</button>
    </div>
    ${
      !existing
        ? `<div class="seg-tabs" style="grid-template-columns:repeat(2, 1fr); margin:0 0 12px;">
            <button type="button" class="seg-tab" onclick="openExpenseModal(null)">Expense</button>
            <button type="button" class="seg-tab active">Transfer</button>
          </div>`
        : ""
    }
    <div class="field">
      <label>Date</label>
      <input type="date" id="pay-date" value="${esc(dateVal)}" />
    </div>
    <div class="field">
      <label>Payer (Who Paid)</label>
      <select id="pay-payer">
        ${b.people.map((p) => `<option value="${p.id}" ${p.id === p1 ? "selected" : ""}>${esc(p.avatar)} ${esc(p.name)}</option>`).join("")}
      </select>
    </div>
    <div class="field">
      <label>Payee (Who Received)</label>
      <select id="pay-payee">
        ${b.people.map((p) => `<option value="${p.id}" ${p.id === p2 ? "selected" : ""}>${esc(p.avatar)} ${esc(p.name)}</option>`).join("")}
      </select>
    </div>
    <div class="field">
      <label>Amount & Currency</label>
      <div class="amount-currency-row">
        <input type="number" step="0.01" min="0" inputmode="decimal" id="pay-amount" value="${esc(amtVal)}" placeholder="0.00" />
        <select id="pay-curr" style="width:auto;">
          ${Object.keys(CURRENCIES)
            .map((c) => `<option value="${c}" ${c === defCurr ? "selected" : ""}>${c}</option>`)
            .join("")}
        </select>
      </div>
    </div>
    <div class="field">
      <label>Note (optional)</label>
      <input type="text" id="pay-note" value="${esc(noteVal)}" placeholder="e.g. Venmo / Cash" />
    </div>
    <div style="display:flex; gap:10px; margin-top:14px;">
      <button class="btn-secondary" onclick="closeModal()">Cancel</button>
      <button class="btn-primary" onclick="submitPayment(${existing ? existing.id : "null"})">${existing ? "Save Transfer" : "Record Transfer"}</button>
    </div>
    ${
      existing
        ? `<button type="button" class="btn-secondary" style="margin-top:10px; color:var(--red); border-color:#FCA5A5;" onclick="deletePayment(${existing.id}); closeModal();">Delete Transfer</button>`
        : ""
    }
  `);
}

async function submitPayment(paymentId = null) {
  const date = document.getElementById("pay-date").value;
  const payer_person_id = Number(document.getElementById("pay-payer").value);
  const payee_person_id = Number(document.getElementById("pay-payee").value);
  const amount = parseFloat(document.getElementById("pay-amount").value);
  const currency = document.getElementById("pay-curr").value;
  const note = document.getElementById("pay-note").value;

  if (payer_person_id === payee_person_id) return showToast("Payer and Payee must be different.");
  if (!amount || amount <= 0) return showToast("Enter a valid amount.");

  let bundle;
  if (paymentId) {
    bundle = await api(`/api/payments/${paymentId}`, {
      method: "PUT",
      body: JSON.stringify({ date, payer_person_id, payee_person_id, amount, currency, note }),
    });
  } else {
    bundle = await api(`/api/events/${state.currentEvent.event.id}/payments`, {
      method: "POST",
      body: JSON.stringify({ date, payer_person_id, payee_person_id, amount, currency, note }),
    });
  }
  closeModal();
  state.currentEvent = bundle;
  await refreshCombinedTransfers();
}

async function deletePayment(paymentId) {
  if (!confirm("Delete this recorded transfer?")) return;
  const bundle = await api(`/api/payments/${paymentId}`, { method: "DELETE" });
  state.currentEvent = bundle;
  await refreshCombinedTransfers();
}

// --- Boot ---
loadHome();
