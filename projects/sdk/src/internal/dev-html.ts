/** Self-contained local UI. All simulated values must be escaped before entering HTML */
export const devTokenHeader = "x-fluxerly-dev-token"

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;")
}

export function renderDevHtml(entryName: string, devToken: string): string {
    const safeTitle = escapeHtml(entryName)
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fluxerly Dev: ${safeTitle}</title>
<style>
:root{
  --bg:#070a26;--bg-elev:#0c1133;--surface:#111842;--surface-2:#172054;--border:#25306b;
  --text:#eef2ff;--muted:#9aa5ce;--cyan:#46e3ef;--violet:#a57cff;--gold:#ecc46e;
  --ok:#7fe3a6;--err:#ff8f9c;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  --sans:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;
}
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:var(--bg);color:var(--text);font-family:var(--sans);font-size:14px}
button,input,textarea,select{font:inherit;color:inherit}
button:disabled,input:disabled{opacity:.55;cursor:not-allowed}
:focus-visible{outline:2px solid var(--cyan);outline-offset:2px}
.app{display:grid;grid-template-rows:auto minmax(0,1fr);height:100vh;height:100dvh;overflow:hidden}
header{display:flex;align-items:center;justify-content:space-between;min-height:52px;padding:8px 16px;flex-wrap:wrap;background:var(--bg-elev);border-bottom:1px solid var(--border);gap:12px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;letter-spacing:.01em}
.brand-mark{color:var(--cyan);font-size:18px}
.pill{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;font-size:12px;border:1px solid var(--border);background:var(--surface)}
.pill.ok{border-color:rgba(127,227,166,.45);color:var(--ok)}
.pill.warn{border-color:rgba(236,196,110,.5);color:var(--gold)}
.pill.err{border-color:rgba(255,143,156,.5);color:var(--err)}
.pill.cyan{border-color:rgba(70,227,239,.45);color:var(--cyan)}
.actions{display:flex;align-items:center;gap:8px}
.btn{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:6px 11px;cursor:pointer;transition:border-color .15s,background .15s}
.btn:hover{border-color:var(--cyan);background:var(--surface-2)}
.btn.primary{background:linear-gradient(135deg,rgba(70,227,239,.22),rgba(165,124,255,.22));border-color:rgba(70,227,239,.55);color:var(--text);font-weight:600}
.btn.active{border-color:var(--cyan);background:rgba(70,227,239,.16);color:var(--cyan)}
.btn.danger{border-color:rgba(255,143,156,.45);color:var(--err)}
.btn.small{padding:3px 8px;font-size:12px;border-radius:6px}
main{display:grid;grid-template-columns:clamp(195px,19vw,250px) minmax(340px,1fr) clamp(315px,30vw,420px);min-height:0}
aside,.chat,.inspector{display:flex;flex-direction:column;min-height:0;min-width:0;overflow-wrap:anywhere}
aside{background:var(--bg-elev);border-right:1px solid var(--border);padding:14px;gap:16px;overflow-y:auto}
.panel-title{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:0 0 8px}
.stack{display:flex;flex-direction:column;gap:6px}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.persona-btn{text-align:left;display:flex;flex-direction:column;gap:2px;padding:8px 10px}
.persona-sub{font-size:11px;color:var(--muted);font-family:var(--mono)}
.world-kv{font-size:12px;color:var(--muted);line-height:1.55}
.world-kv strong{color:var(--text);font-weight:600}
.chat{background:var(--bg);border-right:1px solid var(--border)}
.banner{padding:9px 14px;font-size:12px;border-bottom:1px solid var(--border);display:none;align-items:center;justify-content:space-between;gap:10px}
.banner.show{display:flex}
#replyBanner{justify-content:flex-start;flex-wrap:wrap;max-height:120px;overflow:auto}
.banner.err{background:rgba(255,143,156,.12);color:var(--err)}
.banner.warn{background:rgba(236,196,110,.12);color:var(--gold)}
.timeline{flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:12px}
.empty{margin:auto;text-align:center;color:var(--muted);max-width:340px;line-height:1.6}
.msg{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:6px}
.msg.bot{border-color:rgba(70,227,239,.3)}
.msg.system{background:transparent;border-style:dashed;color:var(--muted);font-size:12px;padding:7px 10px}
.msg-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px}
.msg-author{font-weight:600;color:var(--cyan)}
.msg.user .msg-author{color:var(--violet)}
.msg-meta{color:var(--muted);font-family:var(--mono);font-size:11px;display:flex;align-items:center;gap:8px}
.msg-body{white-space:pre-wrap;word-break:break-word;line-height:1.45}
.embed{border-left:3px solid var(--cyan);background:var(--bg-elev);border-radius:6px;padding:8px 10px;margin-top:4px;display:flex;flex-direction:column;gap:4px}
.embed-title{font-weight:600}
.embed-desc{color:var(--muted);font-size:13px;white-space:pre-wrap}
.embed-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:6px;margin-top:4px}
.embed-field-name{font-size:11px;color:var(--muted);font-weight:600}
.embed-footer{font-size:11px;color:var(--muted);margin-top:4px}
.reactions{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;align-items:center}
.rx{background:var(--bg-elev);border:1px solid var(--border);border-radius:999px;padding:2px 8px;font-size:12px;cursor:pointer}
.rx:hover{border-color:var(--cyan)}
.msg-warn{margin-top:4px;padding:6px 8px;border-radius:6px;background:rgba(236,196,110,.12);border:1px solid rgba(236,196,110,.35);color:var(--gold);font-size:12px}
.composer{display:flex;gap:8px;padding:12px;background:var(--bg-elev);border-top:1px solid var(--border);align-items:center}
.composer input{flex:1;min-width:0;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:9px 12px;outline:none}
.composer input:focus{border-color:var(--cyan)}
.inspector{background:var(--bg-elev)}
.tabs{display:flex;border-bottom:1px solid var(--border);padding:0 10px;gap:4px}
.tab{background:transparent;border:none;border-bottom:2px solid transparent;padding:11px 10px;cursor:pointer;color:var(--muted);font-weight:600;font-size:13px}
.tab.active{color:var(--cyan);border-bottom-color:var(--cyan)}
.tab-panel{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:8px 10px;font-family:var(--mono);font-size:12px;word-break:break-word}
.card.warn{border-color:rgba(236,196,110,.45)}
.card.err{border-color:rgba(255,143,156,.5)}
.card-sub{color:var(--muted);font-size:11px;margin-top:4px;white-space:pre-wrap}
.stat-row{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:4px}
.stat{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:8px;text-align:center}
.stat-val{font-size:18px;font-weight:700;color:var(--cyan)}
.stat-lbl{font-size:11px;color:var(--muted)}
.modal-backdrop{position:fixed;inset:0;background:rgba(4,6,20,.75);display:none;align-items:center;justify-content:center;padding:24px;z-index:20}
.modal-backdrop.open{display:flex}
.modal{background:var(--bg-elev);border:1px solid var(--border);border-radius:12px;width:min(820px,96vw);max-height:85vh;display:flex;flex-direction:column;overflow:hidden}
.modal-head{display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid var(--border)}
.modal pre{margin:0;padding:16px;overflow:auto;font-family:var(--mono);font-size:12px;line-height:1.5;background:var(--bg);color:var(--text);flex:1}
summary{cursor:pointer;color:var(--cyan)}
select,#emitForm input,#emitForm textarea{padding:7px 9px;border-radius:7px;background:var(--surface);border:1px solid var(--border);width:100%;min-width:0}
#emitForm{margin-top:8px}
#emitForm input,#emitForm textarea{font:12px var(--mono);resize:vertical}
.channel-bar{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--border)}
.channel-bar select{flex:1;cursor:pointer}
.channel-bar button{flex:none}
#channelSelect{font-weight:600}
#personaSelect{display:none}
.rx[aria-pressed=true]{border-color:var(--cyan);color:var(--cyan);background:rgba(70,227,239,.12)}
.poll-answer{display:flex;justify-content:space-between;align-items:center;padding:6px 8px;gap:8px;border:1px solid var(--border);border-radius:6px}
.msg-head,.brand,.msg-meta,.modal-head,.tabs{flex-wrap:wrap}
.brand,.msg-meta{min-width:0;overflow-wrap:anywhere}
#activePersonaBadge{max-width:26%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}
#exportFilename{overflow-wrap:anywhere}
@media (max-width:880px){
  .app{height:auto;overflow:visible}
  main{grid-template-columns:minmax(0,1fr);gap:10px}
  .chat{grid-row:1;height:clamp(400px,75dvh,780px);border:0}
  .inspector{grid-row:2;height:clamp(310px,50dvh,600px)}
  aside{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr));border:0}
  #personaPanel,#activePersonaBadge{display:none}
  #personaSelect{display:block;flex:.75}
  .channel-bar{flex-wrap:wrap}
  .btn,.btn.small,.rx,.tab,select,summary{min-height:40px}
  .rx{min-width:40px}
  .tabs{padding:0 6px;gap:0}
  .tab{flex:1;padding:10px 5px}
  .timeline,.composer,.channel-bar{padding:10px}
  .modal-backdrop{padding:10px}
  input,select,textarea{font-size:16px}
}
@media(max-width:500px){
  header{gap:6px;padding:8px 10px}
  .brand,.actions{gap:6px;font-size:13px}
  .channel-bar .btn{font-size:12px;padding:5px 8px}
  .channel-bar{gap:6px}
  #channelSelect{flex:1 0 100%}
  #personaSelect{flex:1}
  #entryPill{max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}
  #modePill{display:none}
}
</style>
</head>
<body>
<div class="app">
  <header>
    <div class="brand">
      <span class="brand-mark">&#8776;</span>
      <span>Fluxerly Dev</span>
      <span class="pill cyan" id="entryPill">${safeTitle}</span>
      <span class="pill" id="modePill">auto</span>
      <span class="pill ok" id="reloadPill">Live</span>
    </div>
    <div class="actions">
      <button class="btn small" id="reloadBtn" type="button">Reload</button>
      <button class="btn small" id="resetBtn" type="button" title="Reload the bot, reset the world and clear this recording">Reset</button>
      <button class="btn small primary" id="exportBtn" type="button">Export node:test</button>
    </div>
  </header>
  <main>
    <aside>
      <div id="personaPanel">
        <h2 class="panel-title">Persona</h2>
        <div class="stack" id="personaList"></div>
      </div>
      <div>
        <h2 class="panel-title">Fault injection</h2>
        <div class="grid2">
          <button class="btn small" data-fault="429" type="button">429</button>
          <button class="btn small" data-fault="403" type="button">403</button>
          <button class="btn small" data-fault="disconnect" type="button">Disconnect</button>
          <button class="btn small" data-fault="clear" type="button">Clear</button>
        </div>
        <div style="margin-top:6px;font-size:12px;color:var(--muted)" id="faultStatus">Active fault: none</div>
      </div>
      <div>
        <h2 class="panel-title">Simulated clock</h2>
        <div class="grid2">
          <button class="btn small" data-clock="+30s" type="button">+30s</button>
          <button class="btn small" data-clock="+5m" type="button">+5m</button>
        </div>
        <div style="display:flex;gap:6px;margin-top:6px">
          <input id="customClock" placeholder="+1h" style="flex:1;min-width:0;background:var(--surface);border:1px solid var(--border);border-radius:6px;padding:4px 8px;font-size:12px">
          <button class="btn small" id="customClockBtn" type="button">Jump</button>
        </div>
        <div style="margin-top:6px;font-size:12px;color:var(--muted)" id="clockStatus">Offset: +0ms</div>
      </div>
      <div>
        <h2 class="panel-title">TestWorld</h2>
        <div class="world-kv" id="worldInfo"></div>
      </div>
      <details>
        <summary>Custom event</summary>
        <form class="stack" id="emitForm">
          <label for="eventType">Dispatch type</label>
          <input id="eventType" required placeholder="GUILD_MEMBER_ADD" autocomplete="off">
          <label for="eventData">Payload (JSON)</label>
          <textarea id="eventData" rows="4" placeholder="{}"></textarea>
          <button class="btn" type="submit">Emit event</button>
          <span id="eventFeedback" role="status"></span>
        </form>
      </details>
    </aside>
    <section class="chat" aria-label="Offline chat">
      <div class="channel-bar">
        <select id="channelSelect" aria-label="Channel"></select>
        <select id="personaSelect" aria-label="Persona"></select>
        <button class="btn" type="button" id="joinBtn" title="Emit GUILD_MEMBER_ADD for the member persona">Member joins</button>
      </div>
      <div class="banner err" id="requestBanner" role="alert"></div>
      <div class="banner warn" id="accessBanner" role="status"></div>
      <div class="banner" id="replyBanner" role="status"></div>
      <div class="banner err" id="reloadBanner"></div>
      <div class="banner warn" id="profilerBanner"></div>
      <div class="timeline" id="timeline"></div>
      <form class="composer" id="composerForm">
        <span class="pill cyan" id="activePersonaBadge">owner</span>
        <input id="messageInput" aria-label="Chat message" autocomplete="off" placeholder="Send a message" disabled>
        <button class="btn primary" type="submit" id="sendBtn" disabled>Send</button>
      </form>
    </section>
    <section class="inspector">
      <div class="tabs">
        <button class="tab active" data-tab="rest" type="button">REST</button>
        <button class="tab" data-tab="gateway" type="button">Gateway</button>
        <button class="tab" data-tab="logs" type="button">Logs</button>
        <button class="tab" data-tab="world" type="button">World</button>
      </div>
      <div class="tab-panel" id="inspectorBody"></div>
    </section>
  </main>
</div>
<div class="modal-backdrop" id="exportModal">
  <div class="modal">
    <div class="modal-head">
      <strong id="exportFilename">session.test.ts</strong>
      <div class="actions">
        <button class="btn small" id="copyExportBtn" type="button">Copy</button>
        <button class="btn small primary" id="downloadExportBtn" type="button">Download</button>
        <button class="btn small" id="closeExportBtn" type="button">Close</button>
      </div>
    </div>
    <pre id="exportCode"></pre>
  </div>
</div>
<script>
const DEV_TOKEN = ${JSON.stringify(devToken)};
const state = { snapshot: null, tab: "rest", history: [], historyIdx: -1, exportData: null };
const el = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");

async function postJson(path, body) {
  const banner = el("requestBanner");
  banner.classList.remove("show");
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", "${devTokenHeader}": DEV_TOKEN },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Action failed");
    if (events.readyState !== EventSource.OPEN && data.state) render(data.state);
    return data;
  } catch (error) {
    banner.textContent = error.message;
    banner.classList.add("show");
    if (state.snapshot) renderPersonas(state.snapshot);
    return null;
  }
}

function renderPersonas(snap) {
  el("personaList").innerHTML = snap.personas.map((p) => {
    const active = p.name === snap.persona ? " active" : "";
    return '<button class="btn persona-btn' + active + '" aria-pressed="' + Boolean(active) + '" data-persona="' + esc(p.name) + '" type="button">'
      + '<span>' + esc(p.name) + '</span>'
      + '<span class="persona-sub">@' + esc(p.username) + ' · ' + esc(p.scope) + '</span>'
      + '</button>';
  }).join("");
  el("activePersonaBadge").textContent = snap.persona;
  const personas = el("personaSelect");
  personas.replaceChildren(...snap.personas.map(p => new Option(p.name, p.name, false, p.name === snap.persona)));
  const channels = el("channelSelect");
  const isDm = snap.personas.find(p => p.name === snap.persona)?.scope === "Direct messages";
  const names = new Set(snap.world.channels.map(c => c.name));
  const duplicate = names.size !== snap.world.channels.length;
  channels.replaceChildren(...snap.world.channels.map(c =>
    new Option((isDm ? "" : "#") + c.name + (duplicate ? " · " + c.id : ""), c.id, false, c.id === snap.channelId)
  ));
  if (!snap.channelId) channels.add(new Option("No visible channels", ""));
  channels.disabled = !snap.channelId;
  el("messageInput").disabled = el("sendBtn").disabled = !snap.canSend;
  const note = el("accessBanner");
  note.classList.toggle("show", !snap.canSend);
  note.textContent = snap.channelId ? "Read-only channel for " + snap.persona : "Switch persona to see other channels";
  const replies = el("replyBanner");
  replies.classList.toggle("show", snap.replyChannels.length > 0);
  replies.replaceChildren("Bot replied in");
  for (const id of snap.replyChannels) {
    const button = document.createElement("button");
    button.className = "btn small";
    button.textContent = "#" + snap.world.channels.find(c => c.id === id).name;
    button.addEventListener("click", () => postJson("/api/channel", {channelId:id}));
    replies.append(button);
  }

}

function renderEmbed(embed) {
  const border = embed.color !== null ? "#" + embed.color.toString(16).padStart(6, "0") : "var(--cyan)";
  const fields = embed.fields.length ? '<div class="embed-fields">' + embed.fields.map((f) =>
    '<div><div class="embed-field-name">' + esc(f.name) + '</div><div>' + esc(f.value) + '</div></div>'
  ).join("") + '</div>' : "";
  return '<div class="embed" style="border-left-color:' + border + '">'
    + (embed.title ? '<div class="embed-title">' + esc(embed.title) + '</div>' : "")
    + (embed.description ? '<div class="embed-desc">' + esc(embed.description) + '</div>' : "")
    + fields
    + (embed.footer ? '<div class="embed-footer">' + esc(embed.footer) + '</div>' : "")
    + '</div>';
}

function renderTimeline(snap) {
  const box = el("timeline");
  if (!snap.messages.length) {
    box.innerHTML = '<div class="empty">' + (snap.canSend
      ? 'Send a message to the offline bot or simulate a member joining'
      : 'No messages to show') + '</div>';
    return;
  }
  box.innerHTML = snap.messages.map((m) => {
    if (m.kind === "system") return '<div class="msg system">' + esc(m.content) + '</div>';
    const embeds = m.embeds.map(renderEmbed).join("");
    const poll = !m.poll ? "" : '<div class="embed"><strong>' + esc(m.poll.question) + '</strong>'
      + m.poll.answers.map((answer) => '<div class="poll-answer"><span>' + esc(answer.text) + '</span>'
        + (answer.count === null ? "" : '<span class="pill">' + answer.count + '</span>') + '</div>').join("")
      + (m.poll.closed ? '<div class="embed-footer">Poll closed</div>' : "")
      + '</div>';
    const rxPills = m.reactions.map((r) =>
      '<button class="rx" ' + ((r.mine ? snap.canRemoveReaction : snap.canAddReaction) ? "" : "disabled ") + 'aria-pressed="' + r.mine + '" title="' + (r.mine ? "Remove reaction" : "Add reaction")
        + '" data-rx-id="' + esc(m.id) + '" data-rx-emoji="' + esc(r.emoji) + '" type="button">' + esc(r.emoji) + ' ' + r.count + '</button>'
    ).join("");
    const existingRx = new Set(m.reactions.map((r) => r.emoji));
    const quickRx = m.kind === "bot" && snap.canAddReaction
      ? ["👍","✅","❌"].filter((em) => !existingRx.has(em)).map((em) => '<button class="rx" data-rx-id="' + esc(m.id) + '" data-rx-emoji="' + em + '" type="button">' + em + '</button>').join("")
      : "";
    const restBadge = m.turnRestCount !== null
      ? '<span class="pill ' + (m.turnWarnings.length ? 'warn' : 'ok') + '">' + m.turnRestCount + ' REST</span>'
      : "";
    const warns = m.turnWarnings.map((w) => '<div class="msg-warn">' + esc(w.message) + '</div>').join("");
    return '<div class="msg ' + esc(m.kind) + '">'
      + '<div class="msg-head"><span class="msg-author">' + esc(m.author) + '</span>'
      + '<span class="msg-meta">' + restBadge + '<span>' + esc(m.id) + '</span></span></div>'
      + '<div class="msg-body">' + esc(m.content || (m.embeds.length || m.poll ? "" : "(empty message)")) + '</div>'
      + embeds + poll
      + '<div class="reactions">' + rxPills + quickRx + '</div>'
      + warns
      + '</div>';
  }).join("");
  box.scrollTop = box.scrollHeight;
}

function renderInspector(snap) {
  const body = el("inspectorBody");
  if (state.tab === "world") {
    const world = snap.world;
    const policy = !world.permissionsEnforced ? "Checks disabled" : world.permissionsComplete ? "Checks enabled" : "Partial permission scan";
    const permissions = world.botPermissions.length ? world.botPermissions.join(", ")
      : snap.channelId === world.dmChannelId ? "Direct messages" : "No channel permissions";
    body.innerHTML = world.warnings.map((w) => '<div class="card warn">' + esc(w) + '</div>').join("")
      + '<div class="card"><strong>Bot permissions (' + esc(world.permissionsSource) + ')</strong>'
      + '<div class="card-sub">' + esc(policy) + '</div><div class="card-sub">' + esc(permissions) + '</div></div>'
      + '<div class="card"><strong>' + esc(world.guildName) + ' roles</strong>'
      + '<div class="card-sub">' + esc(world.roles.join(", ")) + '</div></div>'
      + snap.personas.map((p) => '<div class="card"><strong>' + esc(p.name) + '</strong> · '
        + (p.canView ? "Can see this channel" : "Cannot see this channel")
        + '<div class="card-sub">@' + esc(p.username) + ' · ' + esc(p.scope)
        + (p.roles.length ? " · " + esc(p.roles.join(", ")) : "") + '</div></div>').join("");
    return;
  }
  if (state.tab === "rest") {
    const p = snap.profiler;
    const stats = '<div class="stat-row">'
      + '<div class="stat"><div class="stat-val">' + p.totalRequests + '</div><div class="stat-lbl">REST calls</div></div>'
      + '<div class="stat"><div class="stat-val">' + p.totalTurns + '</div><div class="stat-lbl">Turns</div></div>'
      + '<div class="stat"><div class="stat-val" style="color:' + (p.totalWarnings ? 'var(--gold)' : 'var(--ok)') + '">' + p.totalWarnings + '</div><div class="stat-lbl">Cost warnings</div></div>'
      + '</div>';
    const turnCards = p.recentTurns.filter((t) => t.warnings.length > 0).map((t) =>
      '<div class="card warn"><strong>Turn #' + t.turnId + ' (' + esc(t.trigger) + ') · ' + t.totalRequests + ' REST</strong>'
      + t.warnings.map((w) => '<div class="card-sub">' + esc(w.message) + '</div>').join("")
      + '</div>'
    ).join("");
    const reqCards = [...snap.requests].reverse().map((r) =>
      '<div class="card"><div><strong>' + esc(r.method) + '</strong> ' + esc(r.path) + ' <span style="color:var(--muted)">(' + (r.matched ? "matched" : "unmatched") + ')</span></div>'
      + (r.outcome || r.responseStatus ? '<div class="card-sub">' + esc(r.responseStatus) + " " + esc(r.outcome) + '</div>' : "")
      + (r.bodyPreview ? '<div class="card-sub">' + esc(r.bodyPreview) + '</div>' : "")
      + '</div>'
    ).join("") || '<div class="card">No HTTP requests recorded yet</div>';
    body.innerHTML = stats + turnCards + reqCards;
    return;
  }
  if (state.tab === "gateway") {
    body.innerHTML = [...snap.gateway].reverse().map((g) =>
      '<div class="card"><div><strong>[' + esc(g.kind) + ']</strong> ' + esc(g.label) + '</div>'
      + '<div class="card-sub">' + esc(g.payloadPreview) + '</div></div>'
    ).join("") || '<div class="card">No gateway traffic recorded yet</div>';
    return;
  }
  const records = [...snap.logs, ...snap.failures.filter(f => !snap.logs.some(log =>
    log.code === f.code && log.time === f.time && log.message === f.message
  ))];
  body.innerHTML = records.reverse().map((l) => {
    const cls = l.level === "error" || l.level === "fatal" ? " err" : l.level === "warn" ? " warn" : "";
    const details = l.details.length ? '<div class="card-sub">' + l.details.map(esc).join("\\n") + '</div>' : "";
    return '<div class="card' + cls + '"><div><strong>[' + esc(l.level) + ']</strong> ' + esc(l.code) + '</div>'
      + '<div class="card-sub">' + esc(l.message) + '</div>' + details + '</div>';
  }).join("") || '<div class="card">No log records captured yet</div>';
}

function render(snap) {
  state.snapshot = snap;
  el("entryPill").textContent = snap.entryName;
  document.querySelector('[data-tab="logs"]').textContent = "Logs" + (snap.failures.length ? " (" + snap.failures.length + ")" : "");
  document.querySelector('[data-tab="world"]').textContent = "World" + (snap.world.warnings.length ? " (" + snap.world.warnings.length + ")" : "");
  el("modePill").textContent = snap.mode + " mode";
  const rp = el("reloadPill");
  if (snap.lastReloadError) {
    rp.className = "pill err";
    rp.textContent = "Reload error";
    el("reloadBanner").textContent = "Hot reload failed (previous bot kept running): " + snap.lastReloadError;
    el("reloadBanner").classList.add("show");
  } else {
    rp.className = "pill ok";
    rp.textContent = snap.reloadCount > 0 ? "Reloaded #" + snap.reloadCount : "Live";
    el("reloadBanner").classList.remove("show");
  }
  const latestWarnTurn = snap.profiler.recentTurns.find((t) => t.warnings.length > 0);
  if (latestWarnTurn) {
    el("profilerBanner").textContent = "REST profiler: " + latestWarnTurn.warnings[0].message;
    el("profilerBanner").classList.add("show");
  } else {
    el("profilerBanner").classList.remove("show");
  }
  el("faultStatus").textContent = "Active fault: " + (snap.activeFault || "none");
  el("clockStatus").textContent = "Offset: " + snap.clockOffsetLabel;
  el("worldInfo").innerHTML = '<div><strong>' + esc(snap.world.guildName) + '</strong> (' + esc(snap.world.guildId) + ')</div>'
    + '<div>Bot: @' + esc(snap.world.botUsername) + '</div>'
    + '<div>Channels: ' + snap.world.channels.map((c) => '#' + esc(c.name)).join(', ') + '</div>'
    + '<div>Messages: ' + snap.world.messageCount + ' · State: ' + esc(snap.botState) + '</div>';
  renderPersonas(snap);
  renderTimeline(snap);
  renderInspector(snap);
}

el("channelSelect").addEventListener("change", (ev) => postJson("/api/channel", {channelId: ev.target.value}));
el("personaSelect").addEventListener("change", (ev) => postJson("/api/persona", {persona: ev.target.value}));
el("joinBtn").addEventListener("click", async () => {
  const button = el("joinBtn");
  button.disabled = true;
  if (await postJson("/api/emit", {type:"GUILD_MEMBER_ADD"})) button.textContent = "Join again";
  button.disabled = false;
});
el("emitForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const type = el("eventType").value.trim();
  const data = el("eventData").value.trim();
  const note = el("eventFeedback");
  let payload;
  if (data) {
    try { payload = JSON.parse(data); }
    catch { note.textContent = "Check the JSON payload"; return; }
  }
  const sent = await postJson("/api/emit", {type, payload});
  note.textContent = sent ? "Sent " + type : "Could not send this event";
});
el("personaList").addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-persona]");
  if (btn) postJson("/api/persona", { persona: btn.dataset.persona });
});
document.querySelectorAll("[data-fault]").forEach((btn) => {
  btn.addEventListener("click", () => postJson("/api/fault", { action: btn.dataset.fault }));
});
document.querySelectorAll("[data-clock]").forEach((btn) => {
  btn.addEventListener("click", () => postJson("/api/clock", { duration: btn.dataset.clock }));
});
el("customClockBtn").addEventListener("click", () => {
  const val = el("customClock").value.trim();
  if (val) { postJson("/api/clock", { duration: val }); el("customClock").value = ""; }
});
el("reloadBtn").addEventListener("click", () => postJson("/api/reload", {}));
el("resetBtn").addEventListener("click", async () => {
  if (await postJson("/api/reset", {})) {
    el("joinBtn").textContent = "Member joins";
    state.history = [];
    state.historyIdx = -1;
  }
});
el("timeline").addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-rx-id]");
  if (btn) postJson("/api/react", {
    messageId: btn.dataset.rxId, emoji: btn.dataset.rxEmoji, persona:state.snapshot.persona,
    action: btn.getAttribute("aria-pressed") === "true" ? "remove" : "add"
  });
});
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    btn.classList.add("active");
    state.tab = btn.dataset.tab;
    if (state.snapshot) renderInspector(state.snapshot);
  });
});
el("composerForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const input = el("messageInput");
  const text = input.value.trim();
  if (!text || !state.snapshot?.canSend) return;
  input.value = "";
  const result = await postJson("/api/say", { content: text, persona: state.snapshot.persona, channelId: state.snapshot.channelId });
  if (!result) {
    if (!input.value) input.value = text;
    return;
  }
  state.history.push(text);
  state.historyIdx = state.history.length;
});
el("messageInput").addEventListener("keydown", (ev) => {
  if (ev.key === "ArrowUp" && state.history.length) {
    ev.preventDefault();
    state.historyIdx = Math.max(0, state.historyIdx - 1);
    el("messageInput").value = state.history[state.historyIdx] || "";
  } else if (ev.key === "ArrowDown" && state.history.length) {
    ev.preventDefault();
    state.historyIdx = Math.min(state.history.length, state.historyIdx + 1);
    el("messageInput").value = state.history[state.historyIdx] || "";
  }
});
el("exportBtn").addEventListener("click", async () => {
  const data = await (await fetch("/api/export")).json();
  state.exportData = data;
  el("exportFilename").textContent = data.filename;
  el("exportCode").textContent = data.source;
  el("exportModal").classList.add("open");
});
el("closeExportBtn").addEventListener("click", () => el("exportModal").classList.remove("open"));
el("copyExportBtn").addEventListener("click", async () => {
  if (state.exportData && navigator.clipboard) await navigator.clipboard.writeText(state.exportData.source);
});
el("downloadExportBtn").addEventListener("click", () => {
  if (!state.exportData) return;
  const blob = new Blob([state.exportData.source], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = state.exportData.filename;
  a.click();
  URL.revokeObjectURL(a.href);
});

const events = new EventSource("/api/events");
events.addEventListener("snapshot", (ev) => render(JSON.parse(ev.data)));
events.addEventListener("update", (ev) => render(JSON.parse(ev.data)));
events.addEventListener("reload", (ev) => render(JSON.parse(ev.data)));
events.addEventListener("error", () => {
  el("requestBanner").textContent = "Reconnecting to the local bot";
  el("requestBanner").classList.add("show");
});
events.addEventListener("open", () => el("requestBanner").classList.remove("show"));
</script>
</body>
</html>
`
}
