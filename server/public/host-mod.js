(function(){
  if (window.__hostMod) return;

  var chatSeq = 0;
  var hostCtxTarget = null;
  var chatCtxTarget = null;

  function byId(id){ return document.getElementById(id); }
  function esc(s){ return String(s == null ? "" : s).replace(/[&<>"']/g, function(m){ return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[m]; }); }
  function norm(s){ return String(s == null ? "" : s).trim().toLowerCase(); }
  function bridge(){ return window.__hostBridge || {}; }
  function getUser(){ var b = bridge(); return b.getUser ? String(b.getUser() || "") : ""; }
  function getHost(){ var b = bridge(); return b.getHost ? b.getHost() : null; }
  function getRoomId(){ var b = bridge(); return b.getRoomId ? b.getRoomId() : ""; }
  function getHostCode(){ var b = bridge(); return b.getHostCode ? String(b.getHostCode() || "") : ""; }
  function getAdmin(){ var b = bridge(); return b.isAdmin ? Boolean(b.isAdmin()) : false; }
  function send(o){ var b = bridge(); if (b.send) b.send(o); }
  function getOwner(){
    var b = bridge();
    var o = "";
    if (b.getOwner) { try { o = b.getOwner() || ""; } catch(e){} }
    if (!o) { var h = getHost(); o = h ? (h.hostOwner || h.ownerKey || h.hostName || "") : ""; }
    return String(o || "");
  }
  function canModerate(){ return getAdmin() || Boolean(getOwner() && norm(getOwner()) === norm(getUser())); }

  function injectStyle(){
    if (byId("hostModStyle")) return;
    var st = document.createElement("style");
    st.id = "hostModStyle";
    st.textContent = [
      ".ctx-menu{position:fixed;z-index:9999;min-width:228px;background:linear-gradient(165deg,rgba(32,9,13,.96),rgba(16,4,7,.98));border:1px solid rgba(212,175,55,.55);border-radius:14px;padding:8px;box-shadow:0 18px 44px rgba(0,0,0,.78),0 0 0 1px rgba(255,255,255,.04) inset;display:none;font-size:11.5px;direction:rtl;animation:ctxPop .14s cubic-bezier(.2,.8,.2,1)}",
      "@keyframes ctxPop{from{opacity:0;transform:scale(.94) translateY(-4px)}to{opacity:1;transform:scale(1) translateY(0)}}",
      ".ctx-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px 8px;border-bottom:1px solid rgba(212,175,55,.2);margin-bottom:6px}",
      ".ctx-title{color:#fde68a;font-weight:900;font-size:12px}",
      ".ctx-sub{font-size:10px;color:#cbd5e1;opacity:.85}",
      ".ctx-sec{font-size:10px;font-weight:800;color:#d4af37;padding:4px 8px 3px;letter-spacing:.2px;opacity:.9}",
      ".ctx-grid{display:grid;grid-template-columns:1fr 1fr;gap:4px;margin-bottom:4px}",
      ".ctx-menu button{display:flex;align-items:center;justify-content:center;gap:4px;width:100%;text-align:center;background:rgba(255,255,255,.04);color:#f8fafc;border:1px solid rgba(255,255,255,.07);padding:6px 8px;border-radius:8px;cursor:pointer;font-size:11px;font-weight:700;transition:all .14s ease}",
      ".ctx-menu button:hover{background:rgba(212,175,55,.2);border-color:rgba(212,175,55,.55);color:#fff7d6;transform:translateY(-1px)}",
      ".ctx-menu button.ctx-unmute{background:rgba(22,163,74,.18);border-color:rgba(34,197,94,.45);color:#bbf7d0;grid-column:1 / -1}",
      ".ctx-menu button.ctx-unmute:hover{background:rgba(22,163,74,.32);color:#ecfdf5}",
      ".ctx-menu button.danger{background:rgba(153,27,27,.2);border-color:rgba(248,113,113,.3);color:#fecaca}",
      ".ctx-menu button.danger:hover{background:rgba(185,28,28,.45);border-color:rgba(248,113,113,.75);color:#fff}",
      ".ctx-menu .sep{height:1px;background:rgba(255,255,255,.08);margin:6px 0}",
      ".host-user-btn{background:rgba(212,175,55,.14);border:1px solid rgba(212,175,55,.45);color:#fef3c7;border-radius:6px;padding:3px 8px;font-size:11px;font-weight:800;cursor:pointer}",
      ".host-user-btn:hover{background:rgba(212,175,55,.26)}",
      ".host-mod-row{display:flex;justify-content:space-between;align-items:center;gap:6px;padding:5px 6px;border-bottom:1px solid rgba(255,255,255,.06)}",
      ".host-mod-left{display:flex;align-items:center;gap:4px;flex-wrap:wrap}",
      ".host-mod-ban{display:inline-flex;align-items:center;gap:4px;margin:2px;padding:2px 6px;border-radius:6px;background:rgba(127,29,29,.45)}",
      ".host-mod-ban button{padding:1px 5px;font-size:9px}",
      ".chat-sender-btn{background:rgba(212,175,55,.12);border:1px solid rgba(212,175,55,.35);color:#fde68a;border-radius:6px;padding:1px 7px;font-size:11px;font-weight:800;cursor:pointer;display:inline-flex;align-items:center;gap:3px;transition:all .14s ease}",
      ".chat-sender-btn:hover{background:rgba(212,175,55,.26);border-color:rgba(212,175,55,.7);color:#fff}",
      ".chat-msg-row{margin-bottom:5px;padding:3px 5px;border-radius:6px;transition:background .12s ease}",
      ".chat-msg-row:hover{background:rgba(255,255,255,.04)}",
      ".chat-ts{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;color:#cbd5e1;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.08);border-radius:5px;padding:1px 5px;margin-left:4px;vertical-align:middle}",
      "@media (max-width:640px){header{padding:8px 10px;gap:6px}.wrap{padding:8px;gap:8px}.card,.obs-box,.invite-box{padding:9px;border-radius:12px}.seat-top{flex-wrap:wrap}.seat-actions button{flex:1 1 auto}.invite-row select{min-width:0;width:100%}.invite-row button{flex:1 1 auto}.chat-box{max-height:190px;min-height:120px}.settings-modal{padding:12px;width:min(540px,96vw)}.hokm-row{flex-direction:column;align-items:stretch}.hokm-checks-inline{flex-wrap:wrap;overflow:visible}.ctx-menu{min-width:200px;max-width:calc(100vw - 16px)}.xp-table th,.xp-table td{padding:5px 6px}}",
      "@media (max-width:420px){.seat-top{font-size:11px}.obs-chip{width:100%;justify-content:space-between}}"
    ].join("\n");
    (document.head || document.documentElement).appendChild(st);
  }

  function ensureDom(){
    injectStyle();
    if (!byId("hostCtxMenu")) {
      var hm = document.createElement("div");
      hm.className = "ctx-menu";
      hm.id = "hostCtxMenu";
      document.body.appendChild(hm);
    }
    if (!byId("chatCtxMenu")) {
      var cm = document.createElement("div");
      cm.className = "ctx-menu";
      cm.id = "chatCtxMenu";
      document.body.appendChild(cm);
    }
    var list = byId("hostMembersList");
    if (list && list.parentNode && !byId("hostModRoleHint")) {
      var hint = document.createElement("div");
      hint.id = "hostModRoleHint";
      hint.style.cssText = "font-size:10px;color:#f3c44b;margin:2px 0 4px";
      list.parentNode.insertBefore(hint, list);
      var ban = document.createElement("div");
      ban.id = "hostBannedList";
      ban.style.cssText = "font-size:10px;margin-top:6px;color:#d9bfc2";
      list.parentNode.appendChild(ban);
    }
  }

  function renderMembers(){
    ensureDom();
    var host = getHost();
    var list = byId("hostMembersList");
    if (!host || !list) return;
    var me = getUser();
    var ownerName = getOwner();
    var mutedList = (Array.isArray(host.mutedUsers) ? host.mutedUsers : []).map(norm);
    var merged = [], seen = {};
    function add(name, role, seat, ready){
      if (!name) return;
      var k = norm(name);
      if (seen[k]) return;
      seen[k] = true;
      merged.push({ name: String(name), role: role || "standing", seat: seat, ready: Boolean(ready) });
    }
    (host.players || []).forEach(function(p){ add(p && p.name, "seated", p && p.seat, p && p.ready); });
    (host.observers || []).forEach(function(o){ add(o && o.name, "standing", -1, false); });
    (host.hostMembers || []).forEach(function(m){ add(m && m.name, m && m.role, m && m.seat, m && m.ready); });
    var roomM = bridge().getRoomMembers ? (bridge().getRoomMembers() || []) : [];
    var hc = getHostCode();
    roomM.forEach(function(m){ if (m && m.hostCode === hc) add(m.name, "standing", -1, m.ready); });
    var myEntry = (host.players || []).find(function(p){ return p && norm(p.name) === norm(me); });
    if (me) add(me, myEntry ? "seated" : "standing", myEntry ? myEntry.seat : -1, myEntry ? myEntry.ready : false);
    var amMgr = canModerate();
    var rows = merged.map(function(e){
      var k = norm(e.name);
      var isOwner = Boolean(ownerName && k === norm(ownerName));
      var isSelf = k === norm(me);
      var canClick = Boolean(amMgr && !isOwner && !isSelf);
      var isMuted = mutedList.indexOf(k) !== -1;
      var badge = e.role === "seated"
        ? '<span class="tag ' + (e.ready ? 'ready' : '') + '">صندلی ' + (Number(e.seat) + 1) + (e.ready ? ' · آماده' : '') + '</span>'
        : '<span class="tag obs">تماشاچی</span>';
      var muteBadge = "";
      if (isMuted) {
        var expMap = host.muteExpires || host.muteExpiries || {};
        var exp = Number(expMap[k] || 0);
        var rem = exp > Date.now() ? (" " + Math.max(1, Math.ceil((exp - Date.now()) / 60000)) + "د") : "";
        muteBadge = ' <span class="tag" style="background:#7f1d1d;color:#fecaca;border-color:#b91c1c">میوت' + rem + '</span>';
      }
      var left = canClick
        ? '<button type="button" class="host-user-btn" data-host-user="' + esc(e.name) + '" onclick="window.openHostCtxMenu(event,this.getAttribute(\'data-host-user\'))" oncontextmenu="event.preventDefault();window.openHostCtxMenu(event,this.getAttribute(\'data-host-user\'));return false;">' + esc(e.name) + ' ▾</button>'
        : '<span style="font-weight:700">' + esc(e.name) + '</span>';
      return '<div class="host-mod-row"><span class="host-mod-left">' + left + ' ' + badge + (isOwner ? ' <span class="tag">هاست</span>' : '') + muteBadge + '</span></div>';
    });
    list.innerHTML = rows.length ? rows.join("") : "کاربری در میز نیست.";
    var hint = byId("hostModRoleHint");
    if (hint) hint.textContent = amMgr ? ("شما هاست هستید (" + (ownerName || me) + ") — روی نام کاربران برای میوت/اخراج کلیک کنید") : ("هاست: " + (ownerName || "-"));
    var bBox = byId("hostBannedList");
    var banned = Array.isArray(host.bannedUsers) ? host.bannedUsers : [];
    if (bBox) {
      if (banned.length && ownerName && norm(ownerName) === norm(me)) {
        bBox.innerHTML = "اخراج‌شده‌ها: " + banned.map(function(u){
          return '<span class="host-mod-ban">' + esc(u) + ' <button type="button" data-unban-user="' + esc(u) + '" onclick="window.unbanHostUser(this.getAttribute(\'data-unban-user\'))">رفع اخراج</button></span>';
        }).join(" ");
      } else {
        bBox.innerHTML = "";
      }
    }
  }

  function placeMenu(menu, ev, fallbackW, fallbackH){
    var x = (ev && typeof ev.clientX === "number" && ev.clientX > 0) ? ev.clientX : 120;
    var y = (ev && typeof ev.clientY === "number" && ev.clientY > 0) ? ev.clientY : 120;
    if (ev && ev.currentTarget && ev.currentTarget.getBoundingClientRect && (!ev.clientX && !ev.clientY)) {
      var r = ev.currentTarget.getBoundingClientRect();
      x = r.left;
      y = r.bottom + 6;
    }
    menu.style.pointerEvents = "auto";
    menu.style.display = "block";
    var rect = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(x, window.innerWidth - (rect.width || fallbackW) - 8)) + "px";
    menu.style.top = Math.max(8, Math.min(y, window.innerHeight - (rect.height || fallbackH) - 8)) + "px";
  }

  function closeMenus(){
    var hm = byId("hostCtxMenu");
    if (hm) hm.style.display = "none";
    var cm = byId("chatCtxMenu");
    if (cm) cm.style.display = "none";
  }

  window.openHostCtxMenu = function(ev, targetName){
    if (ev && ev.preventDefault) ev.preventDefault();
    if (ev && ev.stopPropagation) ev.stopPropagation();
    closeMenus();
    if (!canModerate()) return;
    if (!targetName || norm(targetName) === norm(getUser()) || norm(targetName) === norm(getOwner())) return;
    hostCtxTarget = String(targetName);
    var menu = byId("hostCtxMenu");
    if (!menu) return;
    var host = getHost();
    var mutedList = (host && Array.isArray(host.mutedUsers)) ? host.mutedUsers.map(norm) : [];
    var isMuted = mutedList.indexOf(norm(hostCtxTarget)) !== -1;
    var html = '<div class="ctx-head">' +
        '<span class="ctx-title">' + esc(hostCtxTarget) + '</span>' +
        '<span class="ctx-sub">' + (isMuted ? 'وضعیت: میوت' : 'مدیریت کاربر') + '</span>' +
      '</div>';
    html += '<div class="ctx-sec">🔇 کنترل چت (میوت)</div>';
    html += '<div class="ctx-grid">';
    if (isMuted) {
      html += '<button type="button" class="ctx-unmute" onclick="window.ctxAction(\'unmute\')">خارج کردن از میوت</button>';
    } else {
      html += '<button type="button" onclick="window.ctxAction(\'mute\',60000)">۱ دقیقه</button>';
      html += '<button type="button" onclick="window.ctxAction(\'mute\',300000)">۵ دقیقه</button>';
      html += '<button type="button" onclick="window.ctxAction(\'mute\',900000)">۱۵ دقیقه</button>';
      html += '<button type="button" onclick="window.ctxAction(\'mute\',3600000)">۱ ساعت</button>';
      html += '<button type="button" onclick="window.ctxAction(\'mute\',86400000)">۱ روز</button>';
      html += '<button type="button" onclick="window.ctxAction(\'mute\',172800000)">۲ روز</button>';
      html += '<button type="button" class="ctx-unmute" style="background:rgba(212,175,55,.16);border-color:rgba(212,175,55,.55);color:#fde68a" data-ctx-action="mute" data-ctx-dur="match" onclick=\'window.ctxAction(this.getAttribute("data-ctx-action"),this.getAttribute("data-ctx-dur"))\'>میوت تا آخر بازی</button>';
    }
    html += '</div><div class="sep"></div>';
    html += '<div class="ctx-sec">⛔ اخراج زمان‌دار از هاست</div>';
    html += '<div class="ctx-grid">';
    html += '<button type="button" class="danger" onclick="window.ctxAction(\'kick\',900000)">۱۵ دقیقه</button>';
    html += '<button type="button" class="danger" onclick="window.ctxAction(\'kick\',3600000)">۱ ساعت</button>';
    html += '<button type="button" class="danger" onclick="window.ctxAction(\'kick\',86400000)">۱ روز</button>';
    html += '<button type="button" class="danger" onclick="window.ctxAction(\'kick\',172800000)">۲ روز</button>';
    html += '</div>';
    menu.innerHTML = html;
    placeMenu(menu, ev, 228, 300);
  };

  window.ctxAction = function(action, durationMs){
    closeMenus();
    if (!hostCtxTarget) return;
    var dur = (durationMs === "match") ? 0 : (Number(durationMs) || 0);
    if (action === "unmute") {
      send({ type: "HOST_UNMUTE", roomId: getRoomId(), hostCode: getHostCode(), targetName: hostCtxTarget, name: getUser() });
    } else if (action === "mute") {
      send({ type: "HOST_MUTE", roomId: getRoomId(), hostCode: getHostCode(), targetName: hostCtxTarget, durationMs: dur, name: getUser() });
    } else if (action === "kick") {
      send({ type: "HOST_KICK_TIMED", roomId: getRoomId(), hostCode: getHostCode(), targetName: hostCtxTarget, durationMs: dur || 900000, name: getUser() });
    }
    hostCtxTarget = null;
  };

  window.unbanHostUser = function(targetName){
    if (!targetName) return;
    send({ type: "HOST_UNBAN", roomId: getRoomId(), hostCode: getHostCode(), targetName: targetName, name: getUser() });
  };

  function removeChatMessagesUI(mode, msgId, targetName){
    var box = byId("chatBox");
    if (!box) return;
    var tKey = norm(targetName || "");
    Array.prototype.slice.call(box.querySelectorAll(".chat-msg-row")).forEach(function(row){
      var rId = row.getAttribute("data-msg-id") || "";
      var rSender = norm(row.getAttribute("data-sender") || "");
      if (mode === "one" && msgId && rId === msgId) {
        row.remove();
      } else if (mode === "all" && tKey && rSender === tKey) {
        row.remove();
      }
    });
  }

  function appendChat(from, text, msgId){
    var box = byId("chatBox");
    if (!box) return;
    var me = getUser();
    var id = msgId || ("m_" + Date.now() + "_" + (++chatSeq));
    var d = document.createElement("div");
    d.className = "chat-msg-row";
    d.setAttribute("data-msg-id", id);
    d.setAttribute("data-sender", from || "");
    var isSystem = norm(from) === norm("سیستم");
    var isSelf = norm(from) === norm(me);
    var senderHtml;
    if (!isSystem && !isSelf && canModerate()) {
      senderHtml = '<button type="button" class="chat-sender-btn" data-msg-id="' + esc(id) + '" data-sender="' + esc(from) + '" onclick="window.__hostMod.openChatCtxMenu(event,this.getAttribute(\'data-msg-id\'),this.getAttribute(\'data-sender\'))" oncontextmenu="event.preventDefault();return false;">' + esc(from) + ' ▾</button>';
    } else {
      senderHtml = '<strong style="color:#f3c44b">' + esc(from) + '</strong>';
    }
    var nowT = new Date();
    var pad2 = function(n){ return n < 10 ? "0" + n : "" + n; };
    var ts = pad2(nowT.getHours()) + ":" + pad2(nowT.getMinutes()) + ":" + pad2(nowT.getSeconds());
    d.innerHTML = '<span class="chat-ts" dir="ltr">' + ts + '</span> ' + senderHtml + ': ' + esc(text);
    box.appendChild(d);
    box.scrollTop = box.scrollHeight;
  }

  function openChatCtxMenu(ev, msgId, senderName){
    if (ev && ev.preventDefault) ev.preventDefault();
    if (ev && ev.stopPropagation) ev.stopPropagation();
    closeMenus();
    if (!canModerate()) return;
    if (!senderName || norm(senderName) === norm(getUser())) return;
    chatCtxTarget = { msgId: msgId || "", sender: String(senderName) };
    var menu = byId("chatCtxMenu");
    if (!menu) return;
    var html = '<div class="ctx-head">' +
        '<span class="ctx-title">' + esc(senderName) + '</span>' +
        '<span class="ctx-sub">مدیریت چت</span>' +
      '</div>';
    html += '<div class="ctx-sec">🧹 پاک‌سازی پیام‌ها</div>';
    if (msgId) {
      html += '<button type="button" class="danger" style="margin-bottom:4px" onclick="window.chatModAction(\'one\')">پاک کردن فقط همین پیام</button>';
    }
    html += '<button type="button" class="danger" onclick="window.chatModAction(\'all\')">پاک کردن تمام پیام‌های این کاربر</button>';
    menu.innerHTML = html;
    placeMenu(menu, ev, 228, 150);
  }

  window.chatModAction = function(mode){
    var ctx = chatCtxTarget;
    closeMenus();
    chatCtxTarget = null;
    if (!ctx) return;
    send({
      type: "HOST_DELETE_CHAT",
      roomId: getRoomId(),
      hostCode: getHostCode(),
      mode: mode === "all" ? "all" : "one",
      msgId: ctx.msgId || "",
      targetName: ctx.sender || "",
      name: getUser()
    });
  };

  window.removeChatMessagesUI = removeChatMessagesUI;

  window.__hostMod = {
    appendChat: appendChat,
    openChatCtxMenu: openChatCtxMenu,
    renderMembers: renderMembers,
    removeChatMessagesUI: removeChatMessagesUI,
    onMessage: function(msg){
      if (!msg || !msg.type) return;
      if (msg.type === "HOST_CHAT_DELETED" && msg.roomId === getRoomId()) {
        removeChatMessagesUI(msg.mode, msg.msgId, msg.targetName);
      }
      if (msg.type === "HOST_MUTE_UPDATE" && msg.hostCode === getHostCode()) {
        var host = getHost();
        if (host) host.mutedUsers = Array.isArray(msg.mutedUsers) ? msg.mutedUsers : [];
        appendChat("سیستم", (msg.targetName || "کاربر") + (msg.muted ? " توسط هاست میوت شد." : " توسط هاست آن‌میوت شد."));
      }
    },
    afterMessage: function(msg){
      if (!msg || !msg.type) return;
      if (msg.type === "ROOM_STATE" || msg.type === "HOST_MUTE_UPDATE") {
        try { renderMembers(); } catch(e){}
      }
    },
    render: renderMembers
  };

  document.addEventListener("click", function(e){
    var hm = byId("hostCtxMenu");
    if (hm && hm.style.display === "block" && !hm.contains(e.target)) hm.style.display = "none";
    var cm = byId("chatCtxMenu");
    if (cm && cm.style.display === "block" && !cm.contains(e.target)) cm.style.display = "none";
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function(){ try { ensureDom(); } catch(e){} });
  } else {
    try { ensureDom(); } catch(e){}
  }
})();
