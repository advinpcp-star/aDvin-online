
    (function(){
      var params = new URLSearchParams(location.search);
      var roomId = (params.get("room") || "").trim();
      var hostCode = (params.get("host") || "").trim();
      var token = localStorage.getItem("mode_token") || "";
      var username = localStorage.getItem("advin_username") || params.get("name") || "بازیکن";
      var isAdmin = false, isReady = false, currentHost = null, roomMembers = [], currentRoomIsAi = false;
      var ws = null, reconnectTimer = null, hostMissingTimer = null, leavingPage = false;

      var WS_URL = (location.protocol === "https:" ? "wss://" : "ws://") + (location.host || "localhost:3000");

      function byId(id){ return document.getElementById(id); }
      function esc(s){ return String(s||"").replace(/[&<>"']/g,function(m){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[m];}); }
      var __htmlCache = new Map();
      function setHtmlCached(el, html){ if(!el) return; if(__htmlCache.get(el) === html) return; __htmlCache.set(el, html); el.innerHTML = html; }
      function sendWs(o){ if(ws && ws.readyState === WebSocket.OPEN){ ws.send(JSON.stringify(o)); return true; } return false; }
      function norm(s){ return String(s||"").trim().toLowerCase(); }
      function fmtSigned(n){ var v = Number(n) || 0; return v > 0 ? ("+" + v) : String(v); }
      function cleanupTimers(){ clearTimeout(reconnectTimer); clearTimeout(hostMissingTimer); reconnectTimer = null; hostMissingTimer = null; }
      function lobbyUrl(rId){ return rId ? ("/?room=" + encodeURIComponent(rId)) : "/"; }
      function navigateAfterSend(payload, targetUrl){
        var done = false;
        function go(){
          if(done) return;
          done = true;
          try{ if(ws) ws.close(); }catch(e){}
          location.replace(targetUrl);
        }
        if(ws && ws.readyState === WebSocket.OPEN){
          ws.send(JSON.stringify(payload));
          setTimeout(go, 120);
        } else {
          go();
        }
      }

      function getRealHostOwner(){
        if(!currentHost) return "";
        return currentHost.hostOwner || currentHost.ownerKey || currentHost.hostName || (currentHost.code && fixedHostOwnerByCode[currentHost.code]) || "";
      }
      function isCreator(){
        var owner = getRealHostOwner();
        if(owner && norm(owner) === norm(username)) return true;
        if(currentHost && Array.isArray(currentHost.players)){
          var seat0 = currentHost.players.find(function(p){ return Number(p.seat) === 0; });
          if(seat0 && norm(seat0.name) === norm(username)) return true;
        }
        return false;
      }

      function getHostSettings(){
        var targetScore = Number(byId("targetScoreSel").value) || 7;
        if([3,5,7].indexOf(targetScore) === -1) targetScore = 7;
        var turnSec = Number(byId("turnSecSel").value) || 30;
        if([3,5,8,10,15,20,30,45].indexOf(turnSec) === -1) turnSec = 30;
        var optNormEl = byId("optNormal");
        if(optNormEl){ optNormEl.checked = true; optNormEl.disabled = true; }
        var normal = true;
        var nars = Boolean(byId("optNars").checked);
        var tak_nars = Boolean(byId("optTakNars").checked);
        var saras = Boolean(byId("optSaras").checked);
        return { targetScore: targetScore, turnSec: turnSec, specials: { normal: normal, nars: nars, tak_nars: tak_nars, saras: saras } };
      }

      function syncSettingsLock(){
        var creator = isCreator();
        ["targetScoreSel","turnSecSel","optNars","optTakNars","optSaras"].forEach(function(id){
          var el = byId(id);
          if(el) el.disabled = !creator;
        });
        var optNorm = byId("optNormal");
        if(optNorm){ optNorm.checked = true; optNorm.disabled = true; }
        var note = byId("settingsLockNote");
        if(note) note.textContent = creator ? "قابل تنظیم توسط شما (حکم اصلی اجباری است)" : "فقط هاست می‌تواند تغییر دهد";
      }

      function isObserverMe(){
        var obs = (currentHost && currentHost.observers) || [];
        return obs.some(function(o){ return norm(o.name) === norm(username); });
      }

      var chatSeq = 0;
      var chatCtxTarget = null;
      function closeChatCtxMenu(){ var m = byId("chatCtxMenu"); if(m) m.style.display = "none"; }
      function canModerateHostChat(){
        var ownerName = (typeof getRealHostOwner === "function") ? getRealHostOwner() : ((currentHost && (currentHost.hostOwner || currentHost.hostName)) || "");
        return Boolean(isAdmin) || Boolean(ownerName && norm(ownerName) === norm(username));
      }
      window.openChatCtxMenu = function(ev, msgId, senderName){
        if(ev && ev.preventDefault) ev.preventDefault();
        if(ev && ev.stopPropagation) ev.stopPropagation();
        closeHostCtxMenu();
        if(!canModerateHostChat()) return;
        if(!senderName || norm(senderName) === norm(username)) return;
        chatCtxTarget = { msgId: msgId || "", sender: senderName };
        var menu = byId("chatCtxMenu");
        if(!menu) return;
        var html = '<div class="ctx-head">' +
            '<span class="ctx-title">' + esc(senderName) + '</span>' +
            '<span class="ctx-sub">مدیریت چت</span>' +
          '</div>';
        html += '<div class="ctx-sec">🧹 پاک‌سازی پیام‌ها</div>';
        if(msgId){
          html += '<button type="button" class="danger" style="margin-bottom:4px" onclick="window.chatModAction(\'one\')">پاک کردن فقط همین پیام</button>';
        }
        html += '<button type="button" class="danger" onclick="window.chatModAction(\'all\')">پاک کردن تمام پیام‌های این کاربر</button>';
        menu.innerHTML = html;
        var x = (ev && typeof ev.clientX === "number" && ev.clientX > 0) ? ev.clientX : 120;
        var y = (ev && typeof ev.clientY === "number" && ev.clientY > 0) ? ev.clientY : 120;
        if(ev && ev.currentTarget && ev.currentTarget.getBoundingClientRect && (!ev.clientX && !ev.clientY)){
          var r = ev.currentTarget.getBoundingClientRect();
          x = r.left; y = r.bottom + 6;
        }
        menu.style.pointerEvents = "auto";
        menu.style.display = "block";
        var rect = menu.getBoundingClientRect();
        menu.style.left = Math.max(8, Math.min(x, window.innerWidth - (rect.width || 228) - 8)) + "px";
        menu.style.top = Math.max(8, Math.min(y, window.innerHeight - (rect.height || 150) - 8)) + "px";
      };
      window.chatModAction = function(mode){
        var ctx = chatCtxTarget;
        closeChatCtxMenu();
        if(!ctx || !currentHost || !currentHost.code) return;
        sendWs({
          type: "HOST_DELETE_CHAT",
          roomId: roomId,
          hostCode: currentHost.code,
          mode: mode === "all" ? "all" : "one",
          msgId: ctx.msgId || "",
          targetName: ctx.sender || "",
          name: username
        });
      };
      window.removeChatMessagesUI = function(mode, msgId, targetName){
        var box = byId("chatBox");
        if(!box) return;
        var tKey = norm(targetName || "");
        Array.prototype.slice.call(box.querySelectorAll(".chat-msg-row")).forEach(function(row){
          var rId = row.getAttribute("data-msg-id") || "";
          var rSender = norm(row.getAttribute("data-sender") || "");
          if(mode === "one" && msgId && rId === msgId){
            row.remove();
          } else if(mode === "all" && tKey && rSender === tKey){
            row.remove();
          }
        });
      };
      function appendChat(from, text, msgId){
        var box = byId("chatBox");
        if(!box) return;
        var id = msgId || ("m_" + Date.now() + "_" + (++chatSeq));
        var d = document.createElement("div");
        d.className = "chat-msg-row";
        d.setAttribute("data-msg-id", id);
        d.setAttribute("data-sender", from || "");
        var isSystem = norm(from) === norm("سیستم");
        var isSelf = norm(from) === norm(username);
        var senderHtml;
        if(!isSystem && !isSelf && canModerateHostChat()){
          senderHtml = '<button type="button" class="chat-sender-btn" data-msg-id="' + esc(id) + '" data-sender="' + esc(from) + '" onclick="window.openChatCtxMenu(event,this.getAttribute(\'data-msg-id\'),this.getAttribute(\'data-sender\'))" oncontextmenu="event.preventDefault();return false;">' + esc(from) + ' ▾</button>';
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

      function renderXpSummary(state, myName){
        var box = byId("xpSummaryBox");
        var summary = state && state.xpSummary;
        if(!box || !summary || !Array.isArray(summary.players) || !summary.players.length){
          if(box){ box.style.display = "none"; box.innerHTML = ""; }
          return;
        }
        var meKey = norm(myName || localStorage.getItem("advin_username"));
        var kotTag = summary.isKot ? " (کُت)" : "";
        var rowsHtml = summary.players.map(function(p, idx){
          var gain = Number(p.deltaXp || 0);
          var ladderDelta = Number(p.ladderDelta || 0);
          var ladderTotal = Number(p.ladderPoints || 0);
          var isMe = !p.isBot && meKey && norm(p.name) === meKey;
          if(isMe){
            localStorage.setItem("advin_level", String(p.level || 1));
            localStorage.setItem("advin_xp", String(p.xp || 0));
            localStorage.setItem("advin_next_xp", String(p.nextLevelXp || 0));
            localStorage.setItem("advin_xp_pct", String(p.xpPct || 0));
            localStorage.setItem("advin_ladder_pts", String(ladderTotal));
            if(typeof p.onlinePoints === "number") localStorage.setItem("advin_online_pts", String(p.onlinePoints));
          }
          var uidText = p.uid != null && String(p.uid) !== "" ? String(p.uid) : "-";
          var botTag = p.isBot ? ' <span style="color:#5eead4">[بات]</span>' : "";
          return '<tr>' +
            '<td><strong>#' + (idx + 1) + ' ' + esc(p.name) + '</strong>' + botTag + '</td>' +
            '<td style="direction:ltr;text-align:right">' + esc(uidText) + '</td>' +
            '<td>Lv.' + (p.level || 1) + '</td>' +
            '<td class="' + (p.won ? "xp-win" : "xp-lose") + '">' + (p.won ? "برد" : "باخت") + '</td>' +
            '<td><span class="xp-gain ' + (gain === 0 ? "zero" : "") + '">+' + gain + ' XP</span></td>' +
            '<td><span class="ladder-gain ' + (ladderDelta < 0 ? "neg" : "") + '">' + fmtSigned(ladderDelta) + '</span></td>' +
            '<td><strong>' + ladderTotal + '</strong></td>' +
          '</tr>';
        }).join("");
        box.innerHTML =
          '<div class="xp-summary-title"><span>نتیجه، XP و لدر بازیکنان' + kotTag + '</span><span>تا Lv.50</span></div>' +
          '<table class="xp-table">' +
            '<thead><tr><th>بازیکن</th><th>UID</th><th>لول</th><th>نتیجه</th><th>XP</th><th>تغییر لدر</th><th>کل لدر</th></tr></thead>' +
            '<tbody>' + rowsHtml + '</tbody>' +
          '</table>';
        box.style.display = "block";
      }

      
      var hostCtxTarget = null;
      var fixedHostOwnerByCode = {};
      
      function closeHostCtxMenu(){ var m = byId('hostCtxMenu'); if(m) m.style.display = 'none'; }
      
      document.addEventListener("click", function(e){
        var menu = byId("hostCtxMenu");
        if(menu && !menu.contains(e.target)) menu.style.display = "none"; var cMenu = byId("chatCtxMenu"); if(cMenu && !cMenu.contains(e.target)) cMenu.style.display = "none";
      });
      window.unbanHostUser = function(targetName){
        sendWs({ type: "HOST_UNBAN", roomId: roomId, hostCode: hostCode, targetName: targetName, name: username });
      };


      function renderHostLobbyMembers(players, observers){
        if(currentHost && currentHost.code && currentHost.hostOwner){ fixedHostOwnerByCode[currentHost.code] = currentHost.hostOwner; }
        var ownerName = (currentHost && currentHost.code && fixedHostOwnerByCode[currentHost.code]) || (currentHost && currentHost.hostOwner) || (currentHost && currentHost.hostName) || "";
        var mutedList = (currentHost && Array.isArray(currentHost.mutedUsers)) ? currentHost.mutedUsers.map(norm) : [];
        var merged = [];
        var seen = {};
        function addEntry(name, role, seat, ready){
          if(!name) return;
          var k = norm(name);
          if(seen[k]) return;
          seen[k] = true;
          merged.push({ name: name, role: role, seat: seat, ready: Boolean(ready) });
        }
        (players || []).forEach(function(p){ addEntry(p.name, "seated", p.seat, p.ready); });
        (observers || []).forEach(function(o){ addEntry(o.name, "standing", -1, false); });
        if(currentHost && Array.isArray(currentHost.hostMembers)){
          currentHost.hostMembers.forEach(function(m){ addEntry(m.name, m.role || "standing", m.seat, m.ready); });
        }
        if(Array.isArray(roomMembers)){
          roomMembers.forEach(function(m){
            if(m && m.hostCode === hostCode) addEntry(m.name, "standing", -1, m.ready);
          });
        }
        if(username) addEntry(username, (players || []).some(function(p){ return norm(p.name) === norm(username); }) ? "seated" : "standing", -1, isReady);
        var amHostMgr = Boolean(isAdmin) || (ownerName && norm(ownerName) === norm(username));
        var rows = merged.map(function(entry){
          var k = norm(entry.name);
          var isOwner = ownerName && k === norm(ownerName);
          var isSelf = k === norm(username);
          var canClickTarget = Boolean(amHostMgr && !isOwner && !isSelf);
          var isMuted = mutedList.indexOf(k) !== -1;
          var badge = entry.role === "seated"
            ? ('<span class="tag ' + (entry.ready ? 'ready' : '') + '">صندلی ' + entry.seat + (entry.ready ? ' · آماده' : '') + '</span>')
            : '<span class="tag">تماشاچی</span>';
          var muteBadge = isMuted ? (' <span class="tag" style="background:#7f1d1d;color:#fecaca">میوت' + (function(){ var exp = currentHost && currentHost.muteExpires && currentHost.muteExpires[k]; if(!exp) return ''; var rem = Math.max(0, Math.ceil((exp - Date.now())/60000)); return rem ? (' ' + rem + 'د') : ''; })() + '</span>') : '';
          var leftPart = canClickTarget
            ? ('<button type="button" class="host-user-btn" data-host-user="' + esc(entry.name) + '" onclick="window.openHostCtxMenu(event,this.getAttribute(\'data-host-user\'))" oncontextmenu="event.preventDefault();window.openHostCtxMenu(event,this.getAttribute(\'data-host-user\'));return false;" style="background:rgba(212,175,55,.14);border:1px solid rgba(212,175,55,.45);color:#fef3c7;border-radius:6px;padding:3px 8px;font-size:11px;font-weight:800;cursor:pointer">' + esc(entry.name) + ' ▾</button>')
            : ('<span style="font-weight:700">' + esc(entry.name) + '</span>');
          return '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding:5px 6px;border-bottom:1px solid rgba(255,255,255,.06)">' +
            '<span style="display:flex;align-items:center;gap:4px;flex-wrap:wrap">' + leftPart + ' ' + badge +
            (isOwner ? ' <span class="tag host">هاست</span>' : '') +
            muteBadge + '</span></div>';
        });
        var box = byId("hostMembersList");
        if(box) setHtmlCached(box, rows.length ? rows.join("") : "کاربری در هاست نیست.");
        var hint = byId("hostModRoleHint");
        if(hint){
          var amOwnerNow = Boolean(isAdmin) || (ownerName && norm(ownerName) === norm(username));
          hint.textContent = amOwnerNow ? ("شما هاست هستید (" + (ownerName || username) + ") — کلیک چپ برای میوت/اخراج") : ("هاست: " + (ownerName || "-"));
        }
        var banned = (currentHost && Array.isArray(currentHost.bannedUsers)) ? currentHost.bannedUsers : [];
        var bBox = byId("hostBannedList");
        if(bBox){
          if(banned.length && norm(ownerName) === norm(username)){
            bBox.innerHTML = "اخراج‌شده‌ها: " + banned.map(function(u){
              return '<span style="display:inline-flex;align-items:center;gap:4px;margin:2px;padding:2px 6px;border-radius:6px;background:rgba(127,29,29,.45)">' + esc(u) + ' <button type="button" data-unban-user="' + esc(u) + '" onclick="window.unbanHostUser(this.getAttribute(\'data-unban-user\'))" style="padding:1px 5px;font-size:9px">رفع اخراج</button></span>';
            }).join(" ");
          } else {
            bBox.innerHTML = "";
          }
        }
      }

      function renderSeats(){
        var players = (currentHost && currentHost.players) || [];
        var observers = (currentHost && currentHost.observers) || [];
        var rawMaxObs = Number(currentHost && currentHost.maxObservers); var maxObs = (Number.isFinite(rawMaxObs) && rawMaxObs > 0 && rawMaxObs <= 50) ? rawMaxObs : 5;
        var botSeats = (currentHost && currentHost.botSeats) || [];
        var botNames = (currentHost && currentHost.botNames) || [];
        var myPlayer = players.find(function(p){ return norm(p.name) === norm(username); });
        var mySeat = myPlayer ? Number(myPlayer.seat) : -1;
        var amObserver = !myPlayer && isObserverMe();
        var creator = isCreator(), botIdx = 0;
        if(typeof window.syncHostSettingsBtn === 'function') window.syncHostSettingsBtn(creator);

        syncSettingsLock();

        if(myPlayer){
          isReady = Boolean(myPlayer.ready);
          byId("readyBtn").disabled = false;
          byId("readyBtn").textContent = isReady ? "آماده ✓" : "آماده‌ام";
        } else {
          isReady = false;
          byId("readyBtn").disabled = true;
          byId("readyBtn").textContent = amObserver ? "ناظر (نیاز به آماده‌باش نیست)" : "آماده‌ام";
        }

        
        

        for(var s = 0; s < 4; s++){
          var el = byId("seat" + s);
          var p = players.find(function(item){ return Number(item.seat) === s; });
          var isBot = !p && botSeats.indexOf(s) !== -1;
          var label = (s === 0 || s === 2) ? "تیم الف" : "تیم ب";
          var isReadySeat = Boolean(p && p.ready);
          el.className = "seat" + (p && norm(p.name) === norm(username) ? " mine" : "") + (isReadySeat ? " ready-seat" : "") + (isBot ? " bot" : "");
          if(p){
            var realOwner = getRealHostOwner();
            var isHostSeat = realOwner && norm(realOwner) === norm(p.name);
            var stateText = p.ready ? "آماده بازی" : "در انتظار";
            var badgeLabel = isHostSeat ? (p.ready ? "هاست · آماده بازی" : "هاست · در انتظار") : stateText;
            setHtmlCached(el, '<div class="seat-top"><span>صندلی ' + s + ' (' + label + '): ' + esc(p.name) + '</span><span class="tag ' + (p.ready ? "ready" : "") + '">' + badgeLabel + '</span></div><div class="seat-actions"><span style="font-size:10px;color:' + (isReadySeat ? '#f3e8ff' : '#d9bfc2') + '">' + (isReadySeat ? 'آماده بازی' : 'صندلی پر است') + '</span></div>');
          } else if(isBot){
            var bName = (Array.isArray(botNames) && botNames[botIdx] ? botNames[botIdx] : ("بات " + (s + 1))); botIdx++;
            setHtmlCached(el, '<div class="seat-top"><span>صندلی ' + s + ' (' + label + '): ' + esc(bName) + '</span><span class="tag bot">بات</span></div><div class="seat-actions">' + (s !== 0 ? '<button type="button" class="dark" onclick="window.pickSeat(' + s + ')">نشستن به‌جای بات</button>' : '') + (creator && currentRoomIsAi && s !== 0 ? '<button type="button" class="red" onclick="window.toggleBot(' + s + ')">حذف بات</button>' : '') + '</div>');
          } else {
            setHtmlCached(el, '<div class="seat-top"><span>صندلی ' + s + ' (' + label + '): خالی</span><span class="tag">خالی</span></div><div class="seat-actions"><button type="button" onclick="window.pickSeat(' + s + ')">نشستن اینجا</button>' + (creator && currentRoomIsAi && s !== 0 ? '<button type="button" class="ai" onclick="window.toggleBot(' + s + ')">قرار دادن بات</button>' : '') + '</div>');
          }
        }

        byId("obsTitle").textContent = "ناظرها / تماشاچی‌ها (" + observers.length + " / " + maxObs + ")";
        
          var hostOwner = (currentHost && (currentHost.hostOwner || currentHost.ownerKey || currentHost.hostName)) || (currentHost && currentHost.code && fixedHostOwnerByCode[currentHost.code]) || username || "";
          var mutedSet = (currentHost && Array.isArray(currentHost.mutedUsers)) ? currentHost.mutedUsers.map(norm) : [];
          var memberRows = [];
          players.forEach(function(p){
            var isHostCreator = norm(p.name) === norm(hostOwner);
            var isMuted = mutedSet.indexOf(norm(p.name)) !== -1;
            var actions = "";
            actions = '';
            memberRows.push('<div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;border-bottom:1px solid rgba(255,255,255,.06)"><span>' + esc(p.name) + ' <span class="tag">صندلی ' + p.seat + '</span>' + (isHostCreator ? ' <span class="tag host">سازنده</span>' : '') + (isMuted ? (' <span class="tag" style="background:#7f1d1d;color:#fecaca">میوت' + (function(){ var exp = currentHost && currentHost.muteExpiries && (function(){ var mk = norm(p.name); return currentHost.muteExpiries[mk]; })(); if(!exp) return ' (تا پایان بازی)'; var rem = Math.max(0, Math.ceil((exp - Date.now()) / 60000)); return ' (' + rem + 'د)'; })() + '</span>') : '') + '</span><span>' + actions + '</span></div>');
          });
          observers.forEach(function(o){
            var isHostCreator = norm(o.name) === norm(hostOwner);
            var isMuted = mutedSet.indexOf(norm(o.name)) !== -1;
            var actions = "";
            actions = '';
            memberRows.push('<div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;border-bottom:1px solid rgba(255,255,255,.06)"><span>' + esc(o.name) + ' <span class="tag">ایستاده / ناظر</span>' + (isHostCreator ? ' <span class="tag host">سازنده</span>' : '') + (isMuted ? (' <span class="tag" style="background:#7f1d1d;color:#fecaca">میوت' + (function(){ var exp = currentHost && currentHost.muteExpiries && (function(){ var mk = norm(o.name); return currentHost.muteExpiries[mk]; })(); if(!exp) return ' (تا پایان بازی)'; var rem = Math.max(0, Math.ceil((exp - Date.now()) / 60000)); return ' (' + rem + 'د)'; })() + '</span>') : '') + '</span><span>' + actions + '</span></div>');
          });
          renderHostLobbyMembers(players, observers);

          setHtmlCached(byId("obsList"), observers.length ? observers.map(function(o){
          var isMe = norm(o.name) === norm(username);
          return '<span class="obs-chip' + (isMe ? " me" : "") + '"><span>' + esc(o.name) + '</span><span class="tag obs">ناظر</span>' + (creator && !isMe ? '<button type="button" class="red" style="padding:2px 6px;font-size:10px" data-kick-user="' + esc(o.name) + '" onclick="window.kickMember(this.getAttribute(\'data-kick-user\'))">اخراج</button>' : '') + '</span>';
        }).join("") : '<span style="color:#b89cc9">ناظری وارد نشده است.</span>');

        var sel = byId("memberSelect");
        var candidates = roomMembers.filter(function(m){ return norm(m.name) !== norm(username); });
        setHtmlCached(sel, candidates.length ? candidates.map(function(m){ return '<option value="' + esc(m.name) + '">' + esc(m.name) + (m.hostCode ? ' (هاست #' + esc(m.hostCode) + ')' : '') + '</option>'; }).join("") : '<option value="">عضو دیگری در روم نیست</option>');

        var totalHumans = players.length;
        var readyHumans = players.filter(function(p){ return Boolean(p.ready); }).length;
        var allHumansReady = (totalHumans >= 1 && readyHumans === totalHumans) || (currentRoomIsAi && isReady);

        var partnerSeat = (mySeat === 0) ? 2 : (mySeat === 2 ? 0 : (mySeat === 1 ? 3 : 1));
        var partnerPlayer = players.find(function(item){ return Number(item.seat) === partnerSeat; });
        var partnerIsBot = !partnerPlayer && botSeats.indexOf(partnerSeat) !== -1;
        byId("statusNote").textContent = (amObserver ? "وضعیت شما: ناظر | " : "صندلی شما: " + (mySeat >= 0 ? mySeat : "-") + " | ") + "یار فعلی شما: " + (partnerPlayer ? partnerPlayer.name : (partnerIsBot ? "بات" : "خالی")) + " | ناظرها: " + observers.length + "/" + maxObs + " | بازیکنان آماده: " + readyHumans + " از " + totalHumans + (allHumansReady ? " (همه آماده‌اند؛ هاست می‌تواند شروع کند)" : " (منتظر آماده‌شدن بقیهٔ بازیکنان)");
        var hasAnyPlayer = players.length >= 1;
        var allReadyAi = (hasAnyPlayer && players.every(function(p){ return Boolean(p.ready); })) || (Boolean(myPlayer) && isReady);
        var isHostByName = currentHost && norm(currentHost.hostName || currentHost.hostOwner || currentHost.ownerKey || "") === norm(username);
        var aiCanStart = Boolean(creator || isHostByName || (myPlayer && Number(myPlayer.seat) === 0) || (myPlayer && isReady));
        var startBtnEl = byId("startBtn");
        var shouldEnableStart = Boolean(aiCanStart && allReadyAi);
        startBtnEl.disabled = !shouldEnableStart;
        if(shouldEnableStart){ startBtnEl.removeAttribute("disabled"); } else { startBtnEl.setAttribute("disabled", "disabled"); }
        byId("startBtn").textContent = aiCanStart ? "شروع بازی" : "شروع بازی (فقط هاست)";
      }

      window.pickSeat = function(seat){ sendWs({ type: "SET_SEAT", roomId: roomId, hostCode: hostCode, seat: seat, name: username }); };
      window.standUp = function(){ sendWs({ type: "STAND_UP", roomId: roomId, hostCode: hostCode, name: username }); };
      window.toggleBot = function(seat){
        if(!currentRoomIsAi){
          alert("قرار دادن بات فقط در اتاق‌های AI مجاز است.");
          return;
        } sendWs({ type: "TOGGLE_BOT_SEAT", roomId: roomId, hostCode: hostCode, seat: seat, name: username }); };
      window.toggleHostMute = function(targetName, mute){ if(!targetName) return; sendWs({ type: mute ? "HOST_MUTE" : "HOST_UNMUTE", roomId: roomId, hostCode: hostCode, targetName: targetName, name: username }); };
      
      var hostCtxTarget = null;
      
      
      window.syncHostSettingsBtn = function(isCreator){
        var show = Boolean(isCreator);
        ["openHostSettingsBtn","openHostSettingsTopBtn"].forEach(function(id){
          var b = byId(id);
          if(b) b.style.display = show ? "inline-flex" : "none";
        });
      };

      window.openHostSettingsModal = function(){
        var m = byId("hostSettingsModal");
        if(!m) return;
        m.classList.add("open");
        m.style.display = "flex";
        m.style.pointerEvents = "auto";
        if(typeof syncSettingsLock === "function") syncSettingsLock();
      };
      window.closeHostSettingsModal = function(){
        var m = byId("hostSettingsModal");
        if(!m) return;
        m.classList.remove("open");
        m.style.display = "none";
        m.style.pointerEvents = "none";
      };

      window.openHostCtxMenu = function(ev, targetName){
        if(ev && ev.preventDefault) ev.preventDefault();
        if(ev && ev.stopPropagation) ev.stopPropagation();
        var ownerName = (typeof getRealHostOwner === "function") ? getRealHostOwner() : ((currentHost && (currentHost.hostOwner || currentHost.hostName)) || "");
        var canManage = Boolean(isAdmin) || (ownerName && norm(ownerName) === norm(username));
        if(!canManage) return;
        if(!targetName || norm(targetName) === norm(username)) return;
        hostCtxTarget = targetName;
        var menu = byId("hostCtxMenu");
        if(!menu) return;
        var mutedList = (currentHost && Array.isArray(currentHost.mutedUsers)) ? currentHost.mutedUsers.map(norm) : [];
        var isMuted = mutedList.indexOf(norm(targetName)) !== -1;
        var html = '<div class="ctx-head">' +
            '<span class="ctx-title">' + esc(targetName) + '</span>' +
            '<span class="ctx-sub">' + (isMuted ? 'وضعیت: میوت' : 'مدیریت کاربر') + '</span>' +
          '</div>';
        html += '<div class="ctx-sec">🔇 کنترل چت (میوت)</div>';
        html += '<div class="ctx-grid">';
        if(isMuted){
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
        var x = (ev && typeof ev.clientX === "number" && ev.clientX > 0) ? ev.clientX : 120;
        var y = (ev && typeof ev.clientY === "number" && ev.clientY > 0) ? ev.clientY : 120;
        if (ev && ev.currentTarget && ev.currentTarget.getBoundingClientRect && (!ev.clientX && !ev.clientY)) {
          var rBtn = ev.currentTarget.getBoundingClientRect();
          x = rBtn.left;
          y = rBtn.bottom + 6;
        }
        menu.style.pointerEvents = "auto";
        menu.style.display = "block";
        var rect = menu.getBoundingClientRect();
        var left = Math.max(8, Math.min(x, window.innerWidth - (rect.width || 228) - 8));
        var top = Math.max(8, Math.min(y, window.innerHeight - (rect.height || 260) - 8));
        menu.style.left = left + "px";
        menu.style.top = top + "px";
      };
      window.ctxAction = function(action, durationMs){
        var menu = byId("hostCtxMenu");
        if(menu) menu.style.display = "none";
        if(!hostCtxTarget) return;
        if(action === "unmute"){
          sendWs({ type: "HOST_UNMUTE", roomId: roomId, hostCode: hostCode, targetName: hostCtxTarget, name: username });
        } else if(action === "mute"){
          sendWs({ type: "HOST_MUTE", roomId: roomId, hostCode: hostCode, targetName: hostCtxTarget, durationMs: durationMs || 0, name: username });
        } else if(action === "kick"){
          sendWs({ type: "HOST_KICK_TIMED", roomId: roomId, hostCode: hostCode, targetName: hostCtxTarget, durationMs: durationMs || 900000, name: username });
        }
        hostCtxTarget = null;
      };
      document.addEventListener("click", function(e){
        var menu = byId("hostCtxMenu");
        if(menu && !menu.contains(e.target)) menu.style.display = "none"; var cMenu = byId("chatCtxMenu"); if(cMenu && !cMenu.contains(e.target)) cMenu.style.display = "none";
      });
      window.unbanHostUser = function(targetName){
        sendWs({ type: "HOST_UNBAN", roomId: roomId, hostCode: hostCode, targetName: targetName, name: username });
      };

      window.kickMember = function(targetName){ if(targetName) sendWs({ type: "KICK_FROM_HOST", roomId: roomId, hostCode: hostCode, targetName: targetName, name: username }); };

      function connect(){
        if(leavingPage) return;
        clearTimeout(reconnectTimer);
        ws = new WebSocket(WS_URL);
        ws.onopen = function(){
          byId("wsChip").className = "pill ok";
          byId("wsChip").textContent = "● متصل";
          if(roomId) sendWs({ type: "ENTER_ROOM", roomId: roomId, name: username });
          if(hostCode) sendWs({ type: "JOIN_HOST", code: hostCode, name: username });
        };
        ws.onmessage = function(ev){
          var msg; try{ msg = JSON.parse(ev.data); }catch(e){ return; }
          if(msg.type === "ROOM_STATE"){
            if(roomId && msg.roomId && msg.roomId !== roomId) return;
            roomMembers = msg.members || [];
            currentRoomIsAi = true;
            byId("roomChip").textContent = "روم: " + (msg.roomName || roomId);
            var found = (msg.hosts || []).find(function(h){ return h.code === hostCode; });
            if(found){
              clearTimeout(hostMissingTimer);
              currentHost = found;
              if(typeof renderHostLobbyMembers === "function"){ renderHostLobbyMembers(found.players || [], found.observers || []); }
              var ownerLabel = found.hostOwner || found.hostName || username;
              byId("hostTitleChip").textContent = "هاست " + ownerLabel;
              if(byId("hostCodeChip")){ byId("hostCodeChip").textContent = "شخصی • " + (found.code || ""); }
              if(found.matchActive && !leavingPage){
                leavingPage = true;
                cleanupTimers();
                var myPlayer = (found.players || []).find(function(p){ return norm(p.name) === norm(username); });
                var role = myPlayer ? "player" : "observer";
                var seat = myPlayer ? Number(myPlayer.seat ?? 0) : -1;
                var bots = Number(found.botCount || (found.botSeats && found.botSeats.length) || 0);
                var sp = found.specials || {};
                var q = "?name=" + encodeURIComponent(username) +
                  "&admin=" + (isAdmin ? "1" : "0") +
                  "&role=" + encodeURIComponent(role) +
                  "&seat=" + encodeURIComponent(seat) +
                  "&room=" + encodeURIComponent(roomId) +
                  "&host=" + encodeURIComponent(hostCode) +
                  "&bots=" + encodeURIComponent(bots) +
                  "&targetScore=" + encodeURIComponent(Number(found.targetScore || 7)) +
                  "&turnSec=" + encodeURIComponent(Number(found.turnSec || 30)) +
                  "&normal=" + (sp.normal === false ? "0" : "1") +
                  "&nars=" + (sp.nars === false ? "0" : "1") +
                  "&tak_nars=" + (sp.tak_nars === false ? "0" : "1") +
                  "&saras=" + (sp.saras === false ? "0" : "1") +
                  "&ai=1&aiMode=1&mode=ai" +
                  "&live=1";
                location.replace("/hokm_ai.html" + q);
              }
            } else if(!currentHost && hostCode){
              clearTimeout(hostMissingTimer);
              hostMissingTimer = setTimeout(function(){
                if(!currentHost && !leavingPage){
                  leavingPage = true;
                  alert("این هاست بسته شده یا در این روم وجود ندارد.");
                  location.replace(lobbyUrl(roomId));
                }
              }, 8000);
            }
            renderSeats();
          }
          if(msg.type === "MATCH_STATE" && msg.state && msg.state.phase === "ended"){
            renderXpSummary(msg.state, username);
          }
          if(msg.type === "HOST_MUTE_UPDATE" && msg.hostCode === hostCode){ if(currentHost){ currentHost.mutedUsers = msg.mutedUsers || []; } appendChat("سیستم", (msg.targetName || "کاربر") + (msg.muted ? " توسط هاست میوت شد." : " توسط هاست آن‌میوت شد.")); renderSeats(); }
          if(msg.type === "ERROR"){ alert(msg.message || "خطا"); }
          if(msg.type === "HOST_CHAT_DELETED" && msg.roomId === roomId){ window.removeChatMessagesUI(msg.mode, msg.msgId, msg.targetName); }
          if(msg.type === "KICKED_FROM_HOST"){
            leavingPage = true;
            cleanupTimers();
            alert(msg.reason || "شما از هاست اخراج شدید.");
            location.replace(lobbyUrl(roomId));
          }
          if(msg.type === "ROOM_CHAT" && msg.roomId === roomId) appendChat(msg.from, msg.text, msg.msgId);
          if(msg.type === "MATCH_START"){
            leavingPage = true;
            cleanupTimers();
            var bots = Number(msg.bots || 0);
            var role = msg.role === "observer" ? "observer" : "player";
            var sp = msg.specials || {};
            var q = "?name=" + encodeURIComponent(username) +
              "&admin=" + (isAdmin ? "1" : "0") +
              "&role=" + encodeURIComponent(role) +
              "&seat=" + encodeURIComponent(Number(msg.seat ?? 0)) +
              "&room=" + encodeURIComponent(roomId) +
              "&host=" + encodeURIComponent(hostCode) +
              "&bots=" + encodeURIComponent(bots) +
              "&targetScore=" + encodeURIComponent(Number(msg.targetScore || 7)) +
              "&turnSec=" + encodeURIComponent(Number(msg.turnSec || 30)) +
              "&normal=" + (sp.normal === false ? "0" : "1") +
              "&nars=" + (sp.nars === false ? "0" : "1") +
              "&tak_nars=" + (sp.tak_nars === false ? "0" : "1") +
              "&saras=" + (sp.saras === false ? "0" : "1") +
              "&ai=1&aiMode=1&mode=ai";
            location.href = "/hokm_ai.html" + q;
          }
          if(msg.type === "ERROR" && msg.message) alert(msg.message);
        };
        ws.onclose = function(){
          byId("wsChip").className = "pill";
          byId("wsChip").textContent = "✕ قطع";
          if(!leavingPage) reconnectTimer = setTimeout(connect, 2500);
        };
      }

      async function init(){
        if(!token){ location.replace("/login.html"); return; }
        if(!roomId || !hostCode){ location.replace("/"); return; }
        try{
          var res = await fetch("/api/me", { headers: { Authorization: "Bearer " + token } });
          if(res.ok){
            var data = await res.json();
            username = data.username || username;
            isAdmin = Boolean(data.isAdmin);
          }
        }catch(e){}
        connect();
      }
      byId("readyBtn").addEventListener("click", function(){
        isReady = !isReady;
        byId("readyBtn").textContent = isReady ? "آماده ✓" : "آماده‌ام";
        sendWs({ type: "SET_READY", roomId: roomId, hostCode: hostCode, ready: isReady, name: username });
      });
      byId("startBtn").addEventListener("click", function(){
        var players = (currentHost && currentHost.players) || [];
        var allReady = players.length === 0 ? isReady : players.every(function(p){ return Boolean(p.ready); });
        if(!allReady && !isReady){ alert("ابتدا «آماده‌ام» را بزنید."); return; }
        var isHostByNameClick = currentHost && norm(currentHost.hostName || currentHost.hostOwner || currentHost.ownerKey || "") === norm(username);
        var myPlayerClick = players.find(function(p){ return norm(p.name) === norm(username); });
        var creatorClick = Boolean(currentHost && (norm(currentHost.hostName || currentHost.hostOwner || currentHost.ownerKey || "") === norm(username) || (currentHost.code && fixedHostOwnerByCode[currentHost.code] && norm(fixedHostOwnerByCode[currentHost.code]) === norm(username))));
        var canStartClick = Boolean(creatorClick || isHostByNameClick || (myPlayerClick && Number(myPlayerClick.seat) === 0) || (myPlayerClick && isReady));
        if(!canStartClick){ alert("فقط سازندهٔ هاست می‌تواند بازی را شروع کند."); return; }
        var cfg = getHostSettings();
        var syncedBots = Array.isArray(currentHost && currentHost.botSeats) ? currentHost.botSeats.length : Number((currentHost && currentHost.botCount) || 0);
        startBtnEl = byId("startBtn");
        if(startBtnEl){ startBtnEl.disabled = true; startBtnEl.textContent = "در حال شروع بازی..."; }
        var startPayload = { type: "START_MATCH", roomId: roomId, hostCode: hostCode, name: username, forceNew: true, bots: syncedBots, targetScore: cfg.targetScore, turnSec: cfg.turnSec, specials: cfg.specials };
        sendWs(startPayload);
        setTimeout(function(){
          if(leavingPage) return;
          var sp = cfg.specials || {};
          var mySeatClick = myPlayerClick ? Number(myPlayerClick.seat ?? 0) : -1;
          var fallbackRole = myPlayerClick ? "player" : "observer";
          var q = "?name=" + encodeURIComponent(username) +
            "&admin=" + (isAdmin ? "1" : "0") +
            "&role=" + fallbackRole +
            "&seat=" + encodeURIComponent(mySeatClick) +
            "&room=" + encodeURIComponent(roomId) +
            "&host=" + encodeURIComponent(hostCode) +
            "&bots=" + encodeURIComponent(syncedBots) +
            "&targetScore=" + encodeURIComponent(cfg.targetScore) +
            "&turnSec=" + encodeURIComponent(cfg.turnSec) +
            "&ai=1&aiMode=1" +
            "&normal=" + (sp.normal !== false ? "1" : "0") +
            "&nars=" + (sp.nars !== false ? "1" : "0") +
            "&tak_nars=" + (sp.tak_nars !== false ? "1" : "0") +
            "&saras=" + (sp.saras !== false ? "1" : "0") +
            "&mode=ai";
          leavingPage = true;
          cleanupTimers();
          location.replace("/hokm_ai.html" + q);
        }, 1200);
      });
      byId("invitePartnerBtn").addEventListener("click", function(){
        var targetName = byId("memberSelect").value;
        if(!targetName) return;
        var players = (currentHost && currentHost.players) || [];
        var me = players.find(function(p){ return norm(p.name) === norm(username); });
        var mySeat = me ? Number(me.seat) : 0;
        var partnerSeat = (mySeat === 0 || mySeat === 2) ? (mySeat === 0 ? 2 : 0) : (mySeat === 1 ? 3 : 1);
        sendWs({ type: "ROOM_CHAT", roomId: roomId, name: username, text: "دعوت به یاری: " + targetName + " بیا روی صندلی " + partnerSeat });
        alert("دعوت در چت روم فرستاده شد؛ از " + targetName + " بخواه روی صندلی " + partnerSeat + " بنشیند.");
      });
      byId("copyCodeBtn").addEventListener("click", function(){
        if(navigator.clipboard && hostCode) navigator.clipboard.writeText(hostCode).catch(function(){});
        alert("کد هاست: " + hostCode);
      });
      byId("backLobbyBtn").addEventListener("click", function(){
        leavingPage = true; cleanupTimers();
        location.replace(lobbyUrl(roomId));
      });
      byId("leaveHostBtn").addEventListener("click", function(){
        leavingPage = true; cleanupTimers();
        navigateAfterSend({ type: "LEAVE_HOST", roomId: roomId, hostCode: hostCode, name: username }, lobbyUrl(roomId));
      });
      byId("chatForm").addEventListener("submit", function(e){
        e.preventDefault();
        var txt = byId("chatInput").value.trim();
        if(!txt) return;
        sendWs({ type: "ROOM_CHAT", roomId: roomId, name: username, text: txt });
        byId("chatInput").value = "";
      });
      window.addEventListener("beforeunload", function(){
        leavingPage = true;
        cleanupTimers();
      });
      init();
    })();