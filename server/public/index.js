
    (function(){
      var ADMIN_USERS = ["advin", "kamyar", "admin"];
      var REGION_TREE = [
        {
          id: "Asia", label: "Asia (آسیا)", open: true,
          children: [
            {
              id: "Middle East", label: "Middle East (خاورمیانه)", open: true,
              countries: [
                { id: "Iran", label: "Iran (ایران)" },
                { id: "UAE", label: "UAE (امارات)" }
              ]
            },
            {
              id: "East Asia", label: "East Asia (شرق آسیا)", open: false,
              countries: [
                { id: "Japan", label: "Japan (ژاپن)" }
              ]
            }
          ]
        },
        {
          id: "Europe", label: "Europe (اروپا)", open: true,
          children: [
            {
              id: "Central & West", label: "Central & West", open: true,
              countries: [
                { id: "Germany", label: "Germany (آلمان)" },
                { id: "France", label: "France (فرانسه)" },
                { id: "UK", label: "UK (بریتانیا)" }
              ]
            }
          ]
        },
        {
          id: "Americas", label: "Americas (آمریکا)", open: false,
          children: [
            {
              id: "North America", label: "North America", open: false,
              countries: [
                { id: "USA", label: "USA" },
                { id: "Canada", label: "Canada" }
              ]
            }
          ]
        }
      ];

      var WS_BASE_URL = (location.protocol === "https:" ? "wss://" : "ws://") + (location.host || "localhost:3000");

      var ws = null, reconnectTimer = null, leavingPage = false;
      var token = localStorage.getItem("mode_token") || "";
      var username = localStorage.getItem("advin_username") || "";
      var myUid = localStorage.getItem("advin_uid") || "";
      var myLevel = Math.max(1, Math.min(50, Number(localStorage.getItem("advin_level") || 1) || 1));
      var myXp = Math.max(0, Number(localStorage.getItem("advin_xp") || 0) || 0);
      var myNextLevelXp = Math.max(0, Number(localStorage.getItem("advin_next_xp") || 200) || 200);
      var myXpPct = Math.max(0, Math.min(100, Number(localStorage.getItem("advin_xp_pct") || 0) || 0));
      var myOnlinePoints = Math.max(0, Number(localStorage.getItem("advin_online_pts") || 0) || 0);
      var myLadderPoints = Number(localStorage.getItem("advin_ladder_pts") || 0) || 0;
      var currentRoomName = "لیست روم‌ها";
      var currentPingText = "-- ms";
      var isAdmin = false, currentRoomId = null, currentRoomCap = 12, currentRoomMinLevel = 1, currentIsAiRoom = false;
      var activeHost = null, lobbyRooms = [], lastMembers = [], isReady = false, userRequestedRoom = false, pingSentAt = 0;
      var lastTreeHtml = "", lastRoomsHtml = "", lastCompactMembersHtml = "", lastMyCardHtml = "", lastHostsHtml = "";
      var selectedCountry = null, filterLabel = "کشوری انتخاب نشده";
      var pendingRoomPassId = null;
      var urlParams = new URLSearchParams(location.search);
      var pendingReturnRoom = (urlParams.get("room") || "").trim();
      var pendingJoinHost = "";
      var ctxMember = null;
      var activeHistoryMatches = [];

      function byId(id){ return document.getElementById(id); }
      function redirectLogin(){
        localStorage.removeItem("mode_token");
        localStorage.removeItem("advin_uid");
        location.replace("/login.html");
      }
      function esc(s){ return String(s||"").replace(/[&<>"']/g,function(m){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[m];}); }
      function checkAdmin(n, flag){ return typeof flag === "boolean" ? flag : ADMIN_USERS.indexOf(String(n||"").trim().toLowerCase()) !== -1; }
      function sendWs(o){ if(ws && ws.readyState === WebSocket.OPEN){ ws.send(JSON.stringify(o)); return true; } return false; }

      function setLeftPaneTab(mode){
        var isMembers = mode === "members";
        byId("rpTabMembers").classList.toggle("active", isMembers);
        byId("rpTabRooms").classList.toggle("active", !isMembers);
        byId("rpMembersPane").style.display = isMembers ? "flex" : "none";
        byId("rpRoomsPane").style.display = isMembers ? "none" : "flex";
        if(isMembers) renderRightCompactMembers(lastMembers);
      }

      function openHostRoom(rId, hCode){
        if(!rId || !hCode) return;
        location.href = window.advinHostPageUrl(rId, hCode, Boolean(currentIsAiRoom));
      }

      function countRoomsForCountry(countryId){
        return lobbyRooms.filter(function(r){ return r.country === countryId; }).length;
      }
      function countRoomsForSub(sub){
        return sub.countries.reduce(function(acc, ct){ return acc + countRoomsForCountry(ct.id); }, 0);
      }
      function countRoomsForContinent(cont){
        return cont.children.reduce(function(acc, sub){ return acc + countRoomsForSub(sub); }, 0);
      }

      function renderTree(){
        var html = "";

        REGION_TREE.forEach(function(cont, ci){
          html += '<div class="tree-node ' + (cont.open ? "open" : "") + '">';
          html += '<div class="tree-row is-group" data-kind="continent" data-ci="' + ci + '">' +
            '<span class="tree-toggle">' + (cont.open ? "−" : "+") + '</span>' +
            '<span>' + esc(cont.label) + '</span>' +
            '<span class="tree-count">' + countRoomsForContinent(cont) + '</span></div>';
          html += '<div class="tree-children">';

          (cont.children || []).forEach(function(sub, si){
            html += '<div class="tree-node ' + (sub.open ? "open" : "") + '">';
            html += '<div class="tree-row is-group" data-kind="subregion" data-ci="' + ci + '" data-si="' + si + '">' +
              '<span class="tree-toggle">' + (sub.open ? "−" : "+") + '</span>' +
              '<span>' + esc(sub.label) + '</span>' +
              '<span class="tree-count">' + countRoomsForSub(sub) + '</span></div>';
            html += '<div class="tree-children">';

            (sub.countries || []).forEach(function(ct){
              var kAct = selectedCountry === ct.id ? "active" : "";
              html += '<div class="tree-row ' + kAct + '" data-kind="country" data-country="' + esc(ct.id) + '" data-label="' + esc(cont.id + " / " + sub.id + " / " + ct.label) + '">' +
                '<span>▸ ' + esc(ct.label) + '</span>' +
                '<span class="tree-count">' + countRoomsForCountry(ct.id) + '</span></div>';
            });

            html += '</div></div>';
          });

          html += '</div></div>';
        });

        if(html === lastTreeHtml) return;
        lastTreeHtml = html;
        byId("regionTree").innerHTML = html;

        document.querySelectorAll("#regionTree .tree-row").forEach(function(row){
          row.addEventListener("click", function(){
            var kind = row.getAttribute("data-kind");
            var ci = Number(row.getAttribute("data-ci"));
            var si = Number(row.getAttribute("data-si"));

            if(kind === "continent"){
              REGION_TREE[ci].open = !REGION_TREE[ci].open;
              renderTree();
              return;
            }
            if(kind === "subregion"){
              REGION_TREE[ci].children[si].open = !REGION_TREE[ci].children[si].open;
              renderTree();
              return;
            }
            if(kind === "country"){
              selectedCountry = row.getAttribute("data-country");
              filterLabel = row.getAttribute("data-label");
              byId("selectedPathLabel").textContent = filterLabel;
              renderTree(); renderLobbyRooms(lobbyRooms);
            }
          });
        });
      }

      function getRoomMinLevel(r){
        if(r && Number.isFinite(Number(r.minLevel))) return Math.max(1, Number(r.minLevel));
        if(r && /vip/i.test(String(r.name || ""))) return 2;
        return 1;
      }

      function renderLobbyRooms(list){
        lobbyRooms = Array.isArray(list) ? list : [];
        renderTree();

        if(!selectedCountry){
          var emptyMsg = '<tr><td colspan="8" style="text-align:center;color:var(--muted);padding:18px">قاره و منطقه را باز کن و روی یک کشور (مثل Iran) کلیک کن تا روم‌های عادی و AI آن نمایش داده شوند.</td></tr>';
          if(emptyMsg !== lastRoomsHtml){ byId("roomsTbody").innerHTML = emptyMsg; lastRoomsHtml = emptyMsg; }
          return;
        }

        var rows = lobbyRooms.filter(function(r){ return r.country === selectedCountry; });
        if(!rows.length){
          var noneMsg = '<tr><td colspan="8" style="text-align:center;color:var(--muted);padding:16px">برای این کشور هنوز رومی ثبت نشده.</td></tr>';
          if(noneMsg !== lastRoomsHtml){ byId("roomsTbody").innerHTML = noneMsg; lastRoomsHtml = noneMsg; }
          return;
        }

        var roomsHtml = rows.map(function(r){
          var reqLvl = getRoomMinLevel(r);
          var lvlOk = isAdmin || myLevel >= reqLvl;
          var full = r.count >= r.maxPlayers;
          var canEnter = !full && lvlOk;
          var badge = r.isAiRoom ? '<span class="ai-pill">✦ AI</span>' : '';
          var lockBadge = r.locked ? '<span class="lock-pill">🔒 قفل</span>' : '';
          var lvlClass = reqLvl >= 2 ? "lvl-pill vip" : "lvl-pill";
          var btnLabel = !lvlOk ? ("لول " + reqLvl + "+") : (full ? "پر" : "ورود به روم");
          return '<tr>' +
            '<td><span class="room-name-wrap"><strong>' + esc(r.name) + '</strong>' + badge + lockBadge + '</span></td>' +
            '<td>' + esc(r.country || "-") + '</td>' +
            '<td>' + esc(r.continent || "-") + '</td>' +
            '<td><span class="' + lvlClass + '">Lv.' + reqLvl + '</span></td>' +
            '<td>' + r.count + ' / ' + r.maxPlayers + ' نفر</td>' +
            '<td>' + (r.hostsCount || 0) + ' هاست</td>' +
            '<td class="' + (full ? "st-full" : "st-open") + '">' + (full ? "پر" : "باز") + '</td>' +
            '<td><button type="button" ' + (canEnter ? "" : "disabled") + ' onclick="window.enterRoom(\'' + esc(r.id) + '\')">' + esc(btnLabel) + '</button></td>' +
          '</tr>';
        }).join("");
        if(roomsHtml !== lastRoomsHtml){ byId("roomsTbody").innerHTML = roomsHtml; lastRoomsHtml = roomsHtml; }
      }

      function applyAdminUI(){
        byId("roomCapCtrl").classList.toggle("locked", !isAdmin);
        byId("roomLvlCtrl").classList.toggle("locked", !isAdmin);
        byId("roomCapVal").textContent = String(currentRoomCap);
        byId("roomLvlVal").textContent = String(currentRoomMinLevel);
        byId("roomCapMinus").disabled = !isAdmin || currentRoomCap <= 4;
        byId("roomCapPlus").disabled = !isAdmin || currentRoomCap >= 48;
        byId("roomLvlMinus").disabled = !isAdmin || currentRoomMinLevel <= 1;
        byId("roomLvlPlus").disabled = !isAdmin || currentRoomMinLevel >= 50;
      }

      function showLobby(){
        byId("roomView").classList.remove("open");
        byId("lobbyView").style.display = "flex";
        byId("tabRoom").classList.remove("active");
        setLeftPaneTab("rooms");
      }

      function showRoom(){
        if(!currentRoomId) return;
        byId("lobbyView").style.display = "none";
        byId("roomView").classList.add("open");
        byId("tabRoom").classList.add("active");
        setLeftPaneTab("members");
      }

      window.toggleMemberCard = function(btn){
        var card = btn && btn.closest(".room-member-card");
        if(card) card.classList.toggle("is-collapsed");
      };

      function renderMemberCardHtml(opts){
        var safeName = esc(opts.name || "مهمان");
        var initial = safeName.charAt(0).toUpperCase() || "؟";
        var adm = Boolean(opts.isAdmin);
        var hasUid = opts.uid != null && String(opts.uid) !== "";
        var uidText = hasUid ? String(opts.uid) : "مهمان";
        var isOff = opts.connected === false;
        var statusText = esc(opts.status || (isOff ? "آفلاین" : "آنلاین"));
        var onlinePts = Math.max(0, Number(opts.onlinePoints) || 0);
        var ladderPts = Number(opts.ladderPoints) || 0;
        var levelNum = Math.max(1, Math.min(50, Number(opts.level) || 1));
        var levelText = hasUid ? String(levelNum) : "-";
        var clanText = hasUid ? "ندارد" : "-";
        var typeText = adm ? "ادمین" : (hasUid ? "عادی" : "مهمان");
        var xpVal = Math.max(0, Number(opts.xp) || 0);
        var nextXp = Math.max(0, Number(opts.nextLevelXp) || 0);
        var xpPct = hasUid
          ? (levelNum >= 50 ? 100 : Math.max(0, Math.min(100, Number(opts.xpPct) || 0)))
          : 0;
        var xpPctText = !hasUid ? "GUEST" : (levelNum >= 50 ? "MAX" : (xpPct + "%"));
        var xpNumText = !hasUid ? "-" : (levelNum >= 50 ? "Lv.50" : (xpVal + "/" + nextXp));
        var xpTitle = !hasUid
          ? "مهمان"
          : (levelNum >= 50 ? "MAX (Lv.50)" : (xpPct + "% (" + xpVal + "/" + nextXp + " XP)"));

        return '<div class="room-member-card ' + (adm ? "admin-card" : "") + '">' +
          '<div class="rmc-avatar-col">' +
            '<div class="rmc-avatar-box">' + initial + '</div>' +
            '<div class="rmc-xp-panel" title="' + esc(xpTitle) + '">' +
              '<div class="rmc-xp-head">' +
                '<span class="rmc-xp-pct">' + esc(xpPctText) + '</span>' +
                '<span class="rmc-xp-num">' + esc(xpNumText) + '</span>' +
              '</div>' +
              '<div class="rmc-xp-wrap">' +
                '<div class="rmc-xp-fill" style="width:' + xpPct + '%"></div>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="rmc-body">' +
            '<div class="rmc-top-row">' +
              '<span class="rmc-username ' + (adm ? "admin-txt" : "") + '">' + safeName + (adm ? '<span class="admin-tag">ادمین</span>' : '') + '</span>' +
              '<button type="button" class="rmc-win-btn" onclick="window.toggleMemberCard(this)" title="جمع/باز کردن">_</button>' +
            '</div>' +
            '<div class="rmc-status ' + (isOff ? "off" : "") + '">وضعیت: ' + statusText + '</div>' +
            '<div class="rmc-line"><span class="rmc-label">شناسه (UID):</span><span class="rmc-value">' + esc(uidText) + '</span></div>' +
            '<div class="rmc-line"><span class="rmc-label">امتیاز آنلاین:</span><span class="rmc-value online">' + esc(String(onlinePts)) + '</span></div>' +
            '<div class="rmc-line"><span class="rmc-label">امتیاز لدر:</span><span class="rmc-value ladder">' + esc(String(ladderPts)) + '</span></div>' +
            '<div class="rmc-line"><span class="rmc-label">سطح (Level):</span><span class="rmc-value">' + levelText + '</span></div>' +
            '<div class="rmc-line"><span class="rmc-label">کلن:</span><span class="rmc-value">' + clanText + '</span></div>' +
            '<div class="rmc-line"><span class="rmc-label">نوع عضویت:</span><span class="rmc-value">' + typeText + '</span></div>' +
          '</div>' +
        '</div>';
      }

      function renderRightCompactMembers(members){
        var list = Array.isArray(members) ? members : [];
        byId("rpMembersCount").textContent = String(list.length);
        var box = byId("rpMembersList");
        if(!box) return;
        if(!list.length){
          if(lastCompactMembersHtml !== '<div style="color:#8ab6f0;padding:8px">کاربری در روم نیست.</div>'){
            lastCompactMembersHtml = '<div style="color:#8ab6f0;padding:8px">کاربری در روم نیست.</div>';
            box.innerHTML = lastCompactMembersHtml;
          }
          return;
        }
        var compactHtml = list.map(function(m, idx){
          var st = m.hostCode ? ("میز #" + m.hostCode) : (m.connected === false ? "آفلاین" : "آنلاین");
          return '<div class="rp-member-row" data-m-idx="' + idx + '">' +
            '<div><strong>' + esc(m.name) + '</strong> <span style="color:#fde68a">Lv.' + (m.level || 1) + '</span></div>' +
            '<div style="color:#9fd3ff">' + esc(st) + ' · <span class="ltr-num">' + (m.ladderPoints ?? 1000) + '</span></div>' +
          '</div>';
        }).join("");
        if(compactHtml === lastCompactMembersHtml) return;
        lastCompactMembersHtml = compactHtml;
        box.innerHTML = compactHtml;

        box.querySelectorAll(".rp-member-row").forEach(function(el){
          el.addEventListener("click", function(ev){
            ev.stopPropagation();
            var m = list[Number(el.getAttribute("data-m-idx"))];
            if(!m) return;
            ctxMember = m;
            var menu = byId("memberCtx");
            var mgBtn = byId("ctxManageBtn");
            if(mgBtn){
              var isSelf = String(m.name || "").trim().toLowerCase() === String(username || "").trim().toLowerCase();
              mgBtn.style.display = (isAdmin && currentRoomId && !isSelf) ? "block" : "none";
            }
            menu.style.left = Math.min(ev.clientX, window.innerWidth - 170) + "px";
            menu.style.top = Math.min(ev.clientY, window.innerHeight - 90) + "px";
            menu.classList.add("open");
          });
        });
      }

      function renderMembers(members){
        var list = Array.isArray(members) ? members : [];
        var box = byId("membersList");

        var meKey = String(username || "").trim().toLowerCase();
        var meMember = list.find(function(m){
          return String(m.name || "").trim().toLowerCase() === meKey;
        });

        var myCardHtml = renderMemberCardHtml({
          name: username || "شما",
          uid: (meMember && meMember.uid != null) ? meMember.uid : (myUid || null),
          level: myLevel,
          xp: myXp,
          nextLevelXp: myNextLevelXp,
          xpPct: myXpPct,
          onlinePoints: myOnlinePoints,
          ladderPoints: myLadderPoints,
          isAdmin: isAdmin,
          status: meMember && meMember.hostCode ? ("هاست #" + meMember.hostCode) : "آنلاین",
          connected: meMember ? meMember.connected !== false : true
        });
        if(myCardHtml !== lastMyCardHtml){ box.innerHTML = myCardHtml; lastMyCardHtml = myCardHtml; }
        renderRightCompactMembers(list);
      }

      function renderHosts(hosts){
        var box = byId("hostsList");
        if(!hosts || !hosts.length){
          if(lastHostsHtml !== '<div style="grid-column:1/-1;color:#b9d4f8;font-size:11px;padding:8px">هنوز هاستی در این روم ساخته نشده؛ اولین هاست را بساز.</div>'){
            lastHostsHtml = '<div style="grid-column:1/-1;color:#b9d4f8;font-size:11px;padding:8px">هنوز هاستی در این روم ساخته نشده؛ اولین هاست را بساز.</div>';
            box.innerHTML = lastHostsHtml;
          }
          return;
        }
        var hostsHtml = hosts.map(function(h){
          var isJoined = activeHost && activeHost.code === h.code;
          var botCount = Number(h.botCount || 0);
          var humanSlots = Number(h.humanSlots || Math.max(1, 4 - botCount));
          var full = h.count >= humanSlots;
          var botInfo = botCount > 0 ? (" | بات: " + botCount) : "";
          var matchBadge = h.matchActive ? ' | <span style="color:var(--gold-soft)">در حال بازی</span>' : '';
          var obsCount = Number((h.observers && h.observers.length) || 0);
          var rawMaxObs = Number(h.maxObservers);
          var maxObs = (Number.isFinite(rawMaxObs) && rawMaxObs > 0 && rawMaxObs <= 50) ? rawMaxObs : 5;
          var obsBtn = (!isJoined && (full || h.matchActive))
            ? '<button type="button" class="obs" ' + (obsCount >= maxObs ? "disabled" : "") +
              ' onclick="window.joinObserver(\'' + esc(h.code) + '\')">تماشا (' + obsCount + '/' + maxObs + ')</button>'
            : '';
          return '<div class="host-card ' + (isJoined ? "joined" : "") + '">' +
            '<div class="host-top"><span>' + esc(h.hostName ? ('هاست ' + h.hostName) : h.title) + '</span><span>' + h.count + '/' + humanSlots + ' نفر' + botInfo + '</span></div>' +
            '<div style="color:#b9d4f8">سازنده: ' + esc(h.hostName) + ' | کد: ' + esc(h.code) + matchBadge + '</div>' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:4px;flex-wrap:wrap">' +
              '<span style="color:#86efac">' + esc(h.status) + '</span>' +
              '<div style="display:flex;gap:4px;flex-wrap:wrap">' +
                obsBtn +
                '<button type="button" ' + (full && !isJoined ? "disabled" : "") + ' onclick="window.joinHost(\'' + esc(h.code) + '\')">' + (isJoined ? "ورود به اتاق هاست" : "جوین هاست") + '</button>' +
              '</div>' +
            '</div>' +
          '</div>';
        }).join("");
        if(hostsHtml !== lastHostsHtml){ box.innerHTML = hostsHtml; lastHostsHtml = hostsHtml; }
      }

      function syncReadyButton(){
        isReady = false;
        if(activeHost && Array.isArray(activeHost.players)){
          var meKey = String(username || "").trim().toLowerCase();
          var me = activeHost.players.find(function(p){
            return String(p.name || "").trim().toLowerCase() === meKey;
          });
          if(me) isReady = Boolean(me.ready);
        }
        byId("readyBtn").textContent = isReady ? "آماده ✓" : "آماده‌ام";
      }

      function renderActiveHostBanner(){
        var banner = byId("activeHostBanner");
        if(!activeHost){
          isReady = false;
          byId("readyBtn").textContent = "آماده‌ام";
          banner.classList.remove("show");
          return;
        }
        var botCount = Number(activeHost.botCount || 0);
        var humanSlots = Number(activeHost.humanSlots || Math.max(1, 4 - botCount));
        var botInfo = botCount > 0 ? (" + " + botCount + " بات") : "";
        banner.classList.add("show");
        byId("activeHostInfo").textContent = activeHost.title + " (#" + activeHost.code + ") — " + activeHost.players.length + "/" + humanSlots + " نفر" + botInfo;
        byId("enterHokmBtn").textContent = "ورود به اتاق هاست";
        syncReadyButton();
      }

      function clearChat(){ byId("chatBox").innerHTML = ""; }
      function appendChat(from, text, senderAdmin){
        var adm = checkAdmin(from, senderAdmin);
        var d = document.createElement("div");
        d.style.marginBottom = "4px";
        d.innerHTML = '<strong class="' + (adm ? "admin-txt" : "") + '" style="color:' + (adm ? "#ffe699" : "#7dd3fc") + '">' +
          esc(from) + (adm ? '<span class="admin-tag">ادمین</span>' : '') + ':</strong> ' + esc(text);
        byId("chatBox").appendChild(d);
        byId("chatBox").scrollTop = byId("chatBox").scrollHeight;
      }

      window.enterRoom = function(roomId, password){
        userRequestedRoom = true;
        sendWs({ type: "ENTER_ROOM", roomId: roomId, password: password || "", name: username, level: myLevel });
      };
      window.joinHost = function(code){
        if(activeHost && activeHost.code === code && currentRoomId){
          openHostRoom(currentRoomId, code);
          return;
        }
        pendingJoinHost = code;
        sendWs({ type: "JOIN_HOST", code: code, name: username });
      };
      window.joinObserver = function(code){
        if(!currentRoomId || !code) return;
        pendingJoinHost = code;
        sendWs({ type: "JOIN_OBSERVER", roomId: currentRoomId, hostCode: code, name: username });
      };

      function measurePing(){ pingSentAt = performance.now(); sendWs({ type: "PING", t: Date.now() }); }
      function setPing(ms){
        var txt = typeof ms === "number" ? ms + " ms" : "-- ms";
        currentPingText = txt;
        byId("pingChip").textContent = "پینگ: " + txt;
      }

      function connect(){
        if(leavingPage) return;
        clearTimeout(reconnectTimer);
        if(ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)){
          try{ ws.close(); }catch(e){}
        }
        ws = new WebSocket(WS_BASE_URL + (token ? ("/?token=" + encodeURIComponent(token)) : ""));
        ws.onopen = function(){
          if(token){ sendWs({ type: "AUTH", token: token, name: username }); }
          byId("wsChip").className = "pill ok"; byId("wsChip").textContent = "● متصل";
          showLobby(); sendWs({ type: "LIST_ROOMS", name: username }); measurePing(); renderMembers(lastMembers);
          if(pendingReturnRoom){
            var target = pendingReturnRoom;
            pendingReturnRoom = "";
            userRequestedRoom = true;
            sendWs({ type: "ENTER_ROOM", roomId: target, name: username, level: myLevel });
          }
        };
        ws.onmessage = function(ev){
          var msg; try{ msg = JSON.parse(ev.data); }catch(e){ return; }
          if(msg.type === "PONG"){
            setPing(pingSentAt ? Math.max(1, Math.round(performance.now() - pingSentAt)) : 40);
            renderMembers(lastMembers);
          }
          if(msg.type === "LOBBY_CONFIG" && Array.isArray(msg.regionTree) && msg.regionTree.length){
            REGION_TREE = msg.regionTree;
            renderTree();
          }
          if(msg.type === "LOBBY_ROOMS") renderLobbyRooms(msg.rooms);
          if(msg.type === "ROOM_PASSWORD_REQUIRED"){
            userRequestedRoom = false;
            pendingRoomPassId = msg.roomId || null;
            byId("roomPassLabel").textContent = msg.message || ("روم «" + (pendingRoomPassId || "") + "» دارای رمز عبور است:");
            byId("roomPassInput").value = "";
            byId("roomPassModal").classList.add("open");
            byId("roomPassInput").focus();
          }
          if(msg.type === "HOST_CREATED"){
            openHostRoom(msg.roomId || currentRoomId, msg.hostCode);
            return;
          }
          if(msg.type === "ROOM_STATE"){
            if(!userRequestedRoom && currentRoomId && currentRoomId !== msg.roomId) return;
            var changed = currentRoomId !== msg.roomId;
            userRequestedRoom = false; currentRoomId = msg.roomId;
            currentIsAiRoom = Boolean(msg.isAiRoom || /\bAI\b/i.test(String(msg.roomId || "")));
            if(changed) clearChat();
            var members = msg.members || [];
            lastMembers = members;
            var meMember = members.find(function(m){
              return String(m.name || "").trim().toLowerCase() === String(username || "").trim().toLowerCase();
            });
            if(meMember){
              myLevel = Math.max(1, Math.min(50, Number(meMember.level) || myLevel));
              myXp = Math.max(0, Number(meMember.xp) || 0);
              myNextLevelXp = Math.max(0, Number(meMember.nextLevelXp) || 0);
              myXpPct = Math.max(0, Math.min(100, Number(meMember.xpPct) || 0));
              myOnlinePoints = Math.max(0, Number(meMember.onlinePoints) || 0);
              myLadderPoints = Number(meMember.ladderPoints) || 0;
              localStorage.setItem("advin_level", String(myLevel));
              localStorage.setItem("advin_xp", String(myXp));
              localStorage.setItem("advin_next_xp", String(myNextLevelXp));
              localStorage.setItem("advin_xp_pct", String(myXpPct));
              localStorage.setItem("advin_online_pts", String(myOnlinePoints));
              localStorage.setItem("advin_ladder_pts", String(myLadderPoints));
            }
            currentRoomCap = Number(msg.maxPlayers) || 12;
            currentRoomMinLevel = getRoomMinLevel(msg);
            activeHost = msg.activeHost || null;
            currentRoomName = msg.roomName || currentRoomId;
            applyAdminUI();
            byId("tabRoom").disabled = false;
            byId("aiRoomBox").classList.toggle("show", currentIsAiRoom);
            byId("hostCreateBar").style.display = currentIsAiRoom ? "none" : "flex";
            byId("hostsList").style.display = "grid";
            byId("roomTitle").textContent = msg.roomName + " (Lv." + currentRoomMinLevel + "+ | " + members.length + "/" + currentRoomCap + " نفر)";
            byId("roomMeta").textContent = (msg.continent || "") + " / " + (msg.country || "") + (currentIsAiRoom ? " | حالت هوش مصنوعی" : " | هاست‌های فعال: " + (msg.hosts ? msg.hosts.length : 0));
            renderMembers(members); renderHosts(msg.hosts || []); renderActiveHostBanner(); showRoom();
            if(pendingJoinHost){
              var rh = pendingJoinHost;
              pendingJoinHost = "";
              var inObs = activeHost && activeHost.code === rh && Array.isArray(activeHost.observers) &&
                activeHost.observers.some(function(o){
                  return String(o.name || "").trim().toLowerCase() === String(username || "").trim().toLowerCase();
                });
              if((activeHost && activeHost.code === rh) || inObs){
                openHostRoom(currentRoomId, rh);
              }
            }
          }
          if(msg.type === "ROOM_CHAT" && msg.roomId === currentRoomId) appendChat(msg.from, msg.text, msg.isAdmin);
          if(msg.type === "ROOM_MUTED" || msg.type === "USER_MUTED"){
            if(!msg.roomId || msg.roomId === currentRoomId){
              var expText = msg.expiresAt
                ? (" تا " + new Date(Number(msg.expiresAt)).toLocaleTimeString("fa-IR"))
                : " (دائم)";
              var mText = (msg.reason || "شما توسط مدیر در این روم میوت شدید.") + expText;
              var d = document.createElement("div");
              d.style.margin = "5px 0";
              d.style.padding = "6px 8px";
              d.style.borderRadius = "4px";
              d.style.background = "rgba(180,83,9,.22)";
              d.style.border = "1px solid #fbbf24";
              d.style.color = "#fde68a";
              d.style.fontWeight = "900";
              d.textContent = "🔇 " + mText;
              byId("chatBox").appendChild(d);
              byId("chatBox").scrollTop = byId("chatBox").scrollHeight;
              alert(mText);
            }
          }
          if(msg.type === "KICKED_FROM_ROOM"){
            var kickedRoomLabel = msg.roomName || msg.roomId || currentRoomName || "این روم";
            var expText = msg.expiresAt
              ? (" تا ساعت " + new Date(Number(msg.expiresAt)).toLocaleTimeString("fa-IR"))
              : " (دائم)";
            var kickMsg = "اخراج از روم «" + kickedRoomLabel + "»: " + (msg.reason || "شما توسط مدیر از این روم اخراج شدید.") + expText;
            if(!msg.roomId || msg.roomId === currentRoomId || !currentRoomId){
              userRequestedRoom = false;
              currentRoomId = null;
              currentIsAiRoom = false;
              activeHost = null;
              lastMembers = [];
              isReady = false;
              pendingJoinHost = "";
              pendingRoomPassId = null;
              byId("roomPassModal").classList.remove("open");
              clearChat();
              currentRoomName = "لیست روم‌ها";
              byId("aiRoomBox").classList.remove("show");
              byId("tabRoom").disabled = true;
              renderActiveHostBanner();
              showLobby();
              renderMembers([]);
            }
            alert(kickMsg);
            return;
          }
          if(msg.type === "LEFT_ROOM"){
            currentRoomId = null; currentIsAiRoom = false; activeHost = null; lastMembers = []; isReady = false; pendingJoinHost = ""; clearChat();
            currentRoomName = "لیست روم‌ها";
            byId("aiRoomBox").classList.remove("show");
            byId("tabRoom").disabled = true;
            renderActiveHostBanner(); showLobby(); renderMembers([]);
          }
          if(msg.type === "ADMIN_MOD_RESULT"){
            var actLabel = msg.action === "kick" ? "اخراج تایمی از روم" : "میوت تایمی در روم";
            var mins = Math.max(1, Math.round((Number(msg.durationSec) || 0) / 60));
            alert(msg.ok
              ? (actLabel + " برای «" + (msg.username || "") + "» به مدت " + mins + " دقیقه ثبت شد.")
              : "انجام عملیات مدیریت ناموفق بود.");
          }
          if(msg.type === "ERROR"){ userRequestedRoom = false; pendingJoinHost = ""; if(msg.message) alert(msg.message); }
        };
        ws.onclose = function(){
          byId("wsChip").className = "pill off"; byId("wsChip").textContent = "✕ قطع";
          setPing(null); renderMembers(lastMembers);
          if(!leavingPage) reconnectTimer = setTimeout(connect, 3000);
        };
      }

      async function verify(){
        if(!token) return redirectLogin();
        try{
          var res = await fetch("/api/me", { headers: { Authorization: "Bearer " + token } });
          if(!res.ok) return redirectLogin();
          var data = await res.json();
          username = String(data.username || username || "بازیکن").trim();
          myUid = data.uid != null ? String(data.uid) : "";
          myLevel = Math.max(1, Math.min(50, Number(data.level || myLevel || 1) || 1));
          myXp = Math.max(0, Number(data.xp ?? myXp ?? 0) || 0);
          myNextLevelXp = Math.max(0, Number(data.nextLevelXp ?? myNextLevelXp ?? 200) || 0);
          myXpPct = Math.max(0, Math.min(100, Number(data.xpPct ?? myXpPct ?? 0) || 0));
          myOnlinePoints = Math.max(0, Number(data.onlinePoints ?? myOnlinePoints ?? 0) || 0);
          myLadderPoints = Number(data.ladderPoints ?? myLadderPoints ?? 0) || 0;
          localStorage.setItem("advin_username", username);
          localStorage.setItem("advin_level", String(myLevel));
          localStorage.setItem("advin_xp", String(myXp));
          localStorage.setItem("advin_next_xp", String(myNextLevelXp));
          localStorage.setItem("advin_xp_pct", String(myXpPct));
          localStorage.setItem("advin_online_pts", String(myOnlinePoints));
          localStorage.setItem("advin_ladder_pts", String(myLadderPoints));
          if(myUid) localStorage.setItem("advin_uid", myUid);
          isAdmin = checkAdmin(username, data.isAdmin);
          applyAdminUI(); connect();
        }catch(e){ redirectLogin(); }
      }

      var pendingConfirmCallback = null;
      function openConfirmModal(title, message, onYes){
        byId("confirmTitle").textContent = title || "تایید عملیات";
        byId("confirmMessage").textContent = message || "مطمئن هستید؟";
        pendingConfirmCallback = typeof onYes === "function" ? onYes : null;
        byId("confirmModal").classList.add("open");
      }
      function closeConfirmModal(){
        pendingConfirmCallback = null;
        byId("confirmModal").classList.remove("open");
      }
      byId("closeConfirmBtn").addEventListener("click", closeConfirmModal);
      byId("confirmNoBtn").addEventListener("click", closeConfirmModal);
      byId("confirmYesBtn").addEventListener("click", function(){
        var cb = pendingConfirmCallback;
        closeConfirmModal();
        if(cb) cb();
      });

      function leaveRoom(){
        openConfirmModal(
          "خروج از روم",
          "مطمئن هستید می‌خواهید از روم خارج شوید؟",
          function(){ sendWs({ type: "LEAVE_ROOM", name: username }); }
        );
      }

      async function loadLadderModal(){
        var game = (byId("ladderGameSelect") && byId("ladderGameSelect").value) || "hokm";
        var sort = (byId("ladderSortSelect") && byId("ladderSortSelect").value) || "ladder";
        byId("ladderTbody").innerHTML = '<tr><td colspan="7" style="text-align:center;padding:14px">در حال بارگذاری...</td></tr>';
        try{
          var res = await fetch("/api/ladder?game=" + encodeURIComponent(game) + "&sort=" + encodeURIComponent(sort));
          var data = await res.json();
          var list = Array.isArray(data.players) ? data.players : [];
          if(!list.length){
            byId("ladderTbody").innerHTML = '<tr><td colspan="7" style="text-align:center;padding:14px">هنوز کاربری در لدر ثبت نشده است.</td></tr>';
            return;
          }
          byId("ladderTbody").innerHTML = list.map(function(p, idx){
            return '<tr>' +
              '<td><strong>#' + (idx + 1) + '</strong></td>' +
              '<td><strong>' + esc(p.username || "-") + '</strong></td>' +
              '<td>' + esc(p.uid ?? "-") + '</td>' +
              '<td>Lv.' + (p.level || 1) + '</td>' +
              '<td><span class="ltr-num"><strong>' + (p.ladderPoints ?? 1000) + '</strong></span></td>' +
              '<td>' + (p.wins || 0) + ' / ' + (p.losses || 0) + '</td>' +
              '<td>' + (p.onlineMinutes ?? p.onlinePoints ?? 0) + '</td>' +
            '</tr>';
          }).join("");
        }catch(e){
          byId("ladderTbody").innerHTML = '<tr><td colspan="7" style="text-align:center;padding:14px">خطا در دریافت لیست لدر.</td></tr>';
        }
      }

      byId("closeRoomPassBtn").addEventListener("click", function(){
        pendingRoomPassId = null;
        byId("roomPassModal").classList.remove("open");
      });
      byId("submitRoomPassBtn").addEventListener("click", function(){
        var rid = pendingRoomPassId;
        var pwd = byId("roomPassInput").value;
        pendingRoomPassId = null;
        byId("roomPassModal").classList.remove("open");
        if(rid) window.enterRoom(rid, pwd);
      });
      byId("roomPassInput").addEventListener("keydown", function(e){
        if(e.key === "Enter"){ e.preventDefault(); byId("submitRoomPassBtn").click(); }
      });

      byId("startAiMatchBtn").addEventListener("click", function(){
        var bots = Math.max(1, Math.min(3, Number(byId("aiBotsSelect") && byId("aiBotsSelect").value) || 3));
        if(!currentRoomId) return;
        sendWs({
          type: "CREATE_HOST",
          name: username,
          title: "میز AI (" + bots + " بات)",
          maxPlayers: 4,
          botCount: bots
        });
      });
      byId("roomCapMinus").addEventListener("click", function(){ if(isAdmin && currentRoomId && currentRoomCap > 4) sendWs({ type: "SET_ROOM_CAPACITY", roomId: currentRoomId, maxPlayers: currentRoomCap - 1, name: username }); });
      byId("roomCapPlus").addEventListener("click", function(){ if(isAdmin && currentRoomId && currentRoomCap < 48) sendWs({ type: "SET_ROOM_CAPACITY", roomId: currentRoomId, maxPlayers: currentRoomCap + 1, name: username }); });
      byId("roomLvlMinus").addEventListener("click", function(){ if(isAdmin && currentRoomId && currentRoomMinLevel > 1) sendWs({ type: "SET_ROOM_LEVEL", roomId: currentRoomId, minLevel: currentRoomMinLevel - 1, name: username }); });
      byId("roomLvlPlus").addEventListener("click", function(){ if(isAdmin && currentRoomId && currentRoomMinLevel < 50) sendWs({ type: "SET_ROOM_LEVEL", roomId: currentRoomId, minLevel: currentRoomMinLevel + 1, name: username }); });
      byId("createHostBtn").addEventListener("click", function(){
        if(!currentRoomId || currentIsAiRoom) return;
        var isAiCtx = Boolean((typeof currentRoomIsAi !== "undefined" && currentRoomIsAi) || (typeof currentIsAiRoom !== "undefined" && currentIsAiRoom) || /\bai\b/i.test(String(currentRoomId || "")));
        sendWs({ type: "CREATE_HOST", name: username, title: byId("hostTitleInput").value || ("هاست " + username), maxPlayers: Number(byId("hostCapSelect").value) || 4, botCount: isAiCtx ? 3 : 0 });
        byId("hostTitleInput").value = "";
      });
      byId("leaveHostBtn").addEventListener("click", function(){ sendWs({ type: "LEAVE_HOST", name: username }); });
      byId("readyBtn").addEventListener("click", function(){
        var nextReady = !isReady;
        isReady = nextReady;
        byId("readyBtn").textContent = isReady ? "آماده ✓" : "آماده‌ام";
        sendWs({ type: "SET_READY", ready: nextReady, name: username });
      });
      byId("enterHokmBtn").addEventListener("click", function(){
        if(!activeHost || !currentRoomId) return;
        openHostRoom(currentRoomId, activeHost.code);
      });
      byId("rpTabRooms").addEventListener("click", function(){ setLeftPaneTab("rooms"); });
      byId("rpTabMembers").addEventListener("click", function(){ setLeftPaneTab("members"); });
      document.addEventListener("click", function(){
        var m = byId("memberCtx");
        if(m) m.classList.remove("open");
      });
      byId("ctxStatusBtn").addEventListener("click", function(){
        if(!ctxMember) return;
        alert("نام: " + ctxMember.name + "\nUID: " + (ctxMember.uid ?? "مهمان") + "\nوضعیت: " + (ctxMember.hostCode ? ("در هاست #" + ctxMember.hostCode) : "در روم"));
      });
      byId("ctxManageBtn").addEventListener("click", function(){
        if(!isAdmin || !ctxMember || !currentRoomId) return;
        byId("modUserTitle").textContent = "مدیریت «" + ctxMember.name + "» در روم " + currentRoomName;
        byId("modActionSelect").value = "kick";
        byId("modDurationVal").value = "15";
        byId("modDurationUnit").value = "60";
        byId("modReasonInput").value = "";
        byId("modUserModal").classList.add("open");
      });
      byId("closeModUserBtn").addEventListener("click", function(){ byId("modUserModal").classList.remove("open"); });
      byId("cancelModUserBtn").addEventListener("click", function(){ byId("modUserModal").classList.remove("open"); });
      byId("submitModUserBtn").addEventListener("click", function(){
        if(!isAdmin || !ctxMember || !currentRoomId) return;
        var act = byId("modActionSelect").value === "mute" ? "mute" : "kick";
        var val = Math.max(1, Math.min(43200, Number(byId("modDurationVal").value) || 15));
        var unit = Number(byId("modDurationUnit").value) || 60;
        var durationSec = Math.max(1, Math.min(86400 * 30, Math.round(val * unit)));
        var reason = byId("modReasonInput").value.trim();
        var adminTok = sessionStorage.getItem("admin_panel_token_v1") || "";
        sendWs({
          type: act === "mute" ? "ADMIN_ROOM_MUTE" : "ADMIN_ROOM_KICK",
          roomId: currentRoomId,
          targetUsername: ctxMember.name,
          durationSec: durationSec,
          reason: reason,
          token: token,
          adminToken: adminTok,
          name: username
        });
        byId("modUserModal").classList.remove("open");
      });
      byId("ctxProfileBtn").addEventListener("click", async function(){
        if(!ctxMember) return;
        var uname = String(ctxMember.name || "").trim();
        byId("profileModalTitle").textContent = "پروفایل: " + uname;
        byId("profileStatsGrid").innerHTML = '<div class="stat-box">در حال بارگذاری...</div>';
        byId("profileHistoryList").innerHTML = "";
        byId("profileModal").classList.add("open");
        try{
          var r = await fetch("/api/players/" + encodeURIComponent(uname) + "/history?limit=30");
          var d = await r.json();
          if(!r.ok){
            byId("profileStatsGrid").innerHTML = '<div class="stat-box">' + esc(d.error || "هیستوری ثبت نشده است.") + '</div>';
            return;
          }
          var p = d.player || {};
          byId("profileStatsGrid").innerHTML =
            '<div class="stat-box">UID: <strong>' + esc(p.uid ?? "-") + '</strong></div>' +
            '<div class="stat-box">لول: <strong>' + (p.level || 1) + '</strong></div>' +
            '<div class="stat-box">لدر: <strong class="ltr-num">' + (p.ladderPoints ?? 1000) + '</strong></div>' +
            '<div class="stat-box">برد/باخت: <strong>' + (p.wins || 0) + ' / ' + (p.losses || 0) + '</strong></div>';
          activeHistoryMatches = Array.isArray(d.matches) ? d.matches : [];
          if(!activeHistoryMatches.length){
            byId("profileHistoryList").innerHTML = '<div style="color:#9fd3ff;font-size:11px">هنوز بازی ثبت‌شده‌ای ندارد.</div>';
            return;
          }
          byId("profileHistoryList").innerHTML = activeHistoryMatches.map(function(m, i){
            var earned = Number(m.matchEarnedScore ?? m.ladderDelta ?? 0);
            var sign = earned >= 0 ? "+" : "";
            return '<div class="match-item" data-mi="' + i + '">' +
              '<div><strong>' + (m.won ? "برد" : "باخت") + '</strong> · ' + esc(m.roomName || m.roomId || "حکم") + ' (' + (m.teamA || 0) + '-' + (m.teamB || 0) + ')</div>' +
              '<div>دست: <strong>' + (m.totalTricks || 0) + '</strong> · امتیاز بازی: <strong class="ltr-num">' + sign + earned + '</strong></div>' +
            '</div>';
          }).join("");
          byId("profileHistoryList").querySelectorAll(".match-item").forEach(function(item){
            item.addEventListener("click", function(){
              var m = activeHistoryMatches[Number(item.getAttribute("data-mi"))];
              if(!m) return;
              byId("matchModalTitle").textContent = "خلاصه بازی — " + (m.roomName || m.roomId || "حکم");
              var rows = (m.players || []).map(function(pl, idx){
                var sc = Number(pl.matchEarnedScore ?? pl.ladderDelta ?? 0);
                var sgn = sc >= 0 ? "+" : "";
                return '<tr>' +
                  '<td>' + (idx + 1) + '</td>' +
                  '<td>' + esc(pl.name) + '</td>' +
                  '<td>' + (pl.won ? "برد" : "باخت") + '</td>' +
                  '<td>' + (pl.totalTricks || 0) + '</td>' +
                  '<td><span class="ltr-num">' + sgn + sc + '</span></td>' +
                  '<td><span class="ltr-num">' + (pl.ladderPoints ?? 1000) + '</span></td>' +
                '</tr>';
              }).join("");
              byId("matchModalBody").innerHTML =
                '<div style="margin-bottom:8px;font-size:12px">نتیجه تیم‌ها: <strong>A ' + (m.teamA || 0) + ' - ' + (m.teamB || 0) + ' B</strong> | هدف: ' + (m.targetScore || 7) + '</div>' +
                '<table style="color:#0c192e"><thead><tr><th>#</th><th>بازیکن</th><th>نتیجه</th><th>کل دست</th><th>امتیاز بازی</th><th>لدر</th></tr></thead><tbody>' + rows + '</tbody></table>';
              byId("matchModal").classList.add("open");
            });
          });
        }catch(e){
          byId("profileStatsGrid").innerHTML = '<div class="stat-box">خطا در دریافت اطلاعات.</div>';
        }
      });
      byId("closeProfileModalBtn").addEventListener("click", function(){ byId("profileModal").classList.remove("open"); });
      byId("closeMatchModalBtn").addEventListener("click", function(){ byId("matchModal").classList.remove("open"); });
      byId("sideBackBtn").addEventListener("click", showLobby);
      byId("tabRoom").addEventListener("click", showRoom);
      byId("refreshLobbyBtn").addEventListener("click", function(){ sendWs({ type: "LIST_ROOMS", name: username }); measurePing(); });
      byId("pingBtn").addEventListener("click", measurePing);
      byId("leaveRoomBtn").addEventListener("click", leaveRoom);
      byId("chatForm").addEventListener("submit", function(e){
        e.preventDefault(); var txt = byId("chatInput").value.trim();
        if(!txt || !currentRoomId) return;
        sendWs({ type: "ROOM_CHAT", name: username, text: txt }); byId("chatInput").value = "";
      });
      byId("ladderBtn").addEventListener("click", function(){
        byId("ladderModal").classList.add("open");
        loadLadderModal();
      });
      byId("closeLadderModalBtn").addEventListener("click", function(){ byId("ladderModal").classList.remove("open"); });
      byId("refreshLadderBtn").addEventListener("click", loadLadderModal);
      byId("ladderGameSelect").addEventListener("change", loadLadderModal);
      byId("ladderSortSelect").addEventListener("change", loadLadderModal);

      byId("logoutBtn").addEventListener("click", function(){
        openConfirmModal(
          "خروج از برنامه",
          "مطمئنید از برنامه می‌خواهید خارج شوید؟",
          async function(){
            leavingPage = true;
            clearTimeout(reconnectTimer);
            try{ if(token) await fetch("/api/logout", { method: "POST", headers: { Authorization: "Bearer " + token } }); }catch(e){}
            localStorage.removeItem("mode_token");
            localStorage.removeItem("advin_uid");
            location.replace("/login.html");
          }
        );
      });
      window.addEventListener("beforeunload", function(){
        leavingPage = true;
        clearTimeout(reconnectTimer);
        try{ if(ws) ws.close(); }catch(e){}
      });

      renderTree(); applyAdminUI(); setInterval(measurePing, 15000); verify();
    })();
  
      window.advinHostPageUrl = function(roomId, hostCode, isAi){
        var flag = Boolean(isAi) || /\bai\b/i.test(String(roomId || ""));
        var page = flag ? "/host_ai.html" : "/host.html";
        return page + "?room=" + encodeURIComponent(roomId || "") + "&host=" + encodeURIComponent(hostCode || "");
      };