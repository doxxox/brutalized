'use strict';
(function() {

const STATE = {
  screen: 'agegate',
  user: null,
  isGuest: true,
  socket: null,
  peerConn: null,
  localStream: null,
  currentMatch: null,
  myPsl: null,
  opponentPsl: null,
  matchType: null,
  matchTimer: null,
  arenaTimerInterval: null,
  queueTimerInterval: null,
  queueJoinTime: null,
  rematchTimeout: null,
  hasVoted: false,
  spectating: false,
  detectedCountry: null
};

const ELO_TIERS = [
  { name: 'Molecule', emoji: '🗿', min: -Infinity, max: 0 },
  { name: 'Sub3',     emoji: '🥀', min: 1, max: 500 },
  { name: 'LTN',      emoji: '🌙', min: 501, max: 1000 },
  { name: 'MTN',      emoji: '⭐', min: 1001, max: 1500 },
  { name: 'HTN',      emoji: '🌟', min: 1501, max: 2000 },
  { name: 'Chadlite', emoji: '⚜️', min: 2001, max: 3500 },
  { name: 'Chad',     emoji: '👑', min: 3501, max: 5000 },
  { name: 'Slayer',   emoji: '☠️', min: 5001, max: Infinity },
];
function getClientTier(elo, isAdam=false) {
  if (isAdam && elo >= 5001) return { name: 'Adam', emoji: '🍎' };
  for (let i=ELO_TIERS.length-1; i>=0; i--) {
    if (elo >= ELO_TIERS[i].min) return ELO_TIERS[i];
  }
  return ELO_TIERS[0];
}

function getCookie(name) {
  const v = document.cookie.match('(^|;) ?' + name + '=([^;]*)(;|$)');
  return v ? v[2] : null;
}
function setCookie(name, value, days) {
  let d = new Date();
  d.setTime(d.getTime() + 24*60*60*1000*days);
  document.cookie = name + "=" + value + ";path=/;expires=" + d.toGMTString();
}

window.showScreen = function(name) {
  document.querySelectorAll('[data-screen]').forEach(s => s.classList.remove('active'));
  const el = document.querySelector(`[data-screen='${name}']`);
  if (el) el.classList.add('active');
  STATE.screen = name;
  if (name !== 'agegate' && name !== 'banned' && name !== 'maintenance') {
    document.getElementById('site-header').style.display = 'flex';
  } else {
    document.getElementById('site-header').style.display = 'none';
  }
};

window.closeModals = function() {
  document.querySelectorAll('.modal-overlay').forEach(m => m.classList.remove('active'));
};

window.openMatchTypeModal = function(type) {
  if (type === 'ranked' && STATE.isGuest) {
    alert("Ranked requires signing in.");
    openAccountSettings();
    return;
  }
  document.getElementById('modal-match-type').classList.add('active');
};

window.openCustomRoomModal = function() {
  document.getElementById('modal-custom-room').classList.add('active');
};

window.openHowToMog = function() {
  document.getElementById('modal-how-to-mog').classList.add('active');
};

window.openAccountSettings = function() {
  const mod = document.getElementById('modal-account');
  mod.classList.add('active');
  document.getElementById('acc-avatar').innerText = STATE.user?.username ? STATE.user.username[0].toUpperCase() : '?';
  document.getElementById('acc-name').innerText = STATE.user?.username || 'GUEST';
  document.getElementById('acc-display-name').innerText = STATE.user?.username || '---';
  document.getElementById('acc-email').innerText = STATE.user?.google_id ? 'Linked' : '---';
  document.getElementById('acc-country').innerText = STATE.user?.country || STATE.detectedCountry || 'Unknown';
  
  const bContainer = document.getElementById('acc-badges');
  bContainer.innerHTML = '';
  if (STATE.user?.role) {
    bContainer.innerHTML += `<span class="role-badge role-${STATE.user.role}">${STATE.user.role}</span>`;
  }
  const tier = getClientTier(STATE.user?.elo || 400);
  bContainer.innerHTML += `<span class="tier-badge">${tier.emoji} ${tier.name}</span>`;
  
  if (!STATE.isGuest) {
    document.getElementById('acc-auth-section').innerHTML = `
      <div class="account-section-title display-font">ACCOUNT ACTIONS</div>
      <button class="btn btn-secondary" style="width:100%" onclick="logout()">SIGN OUT</button>
    `;
  }
};

window.logout = async function() {
  await fetch('/auth/logout', { method: 'POST' });
  window.location.reload();
};

async function fetchMe() {
  try {
    const res = await fetch('/api/me');
    const data = await res.json();
    STATE.user = data.user;
    STATE.isGuest = data.isGuest;
  } catch (e) { console.error(e); }
}

async function detectCountry() {
  try {
    const res = await fetch('/api/country');
    const data = await res.json();
    STATE.detectedCountry = data.country;
  } catch (e) {}
}

function renderHeader() {
  const hu = document.getElementById('header-user');
  if (STATE.isGuest) {
    hu.innerHTML = `<div class="avatar-circle">?</div><span>${STATE.user?.username || 'GUEST'}</span>`;
  } else {
    hu.innerHTML = `<div class="avatar-circle">${STATE.user.username[0].toUpperCase()}</div><span>${STATE.user.username}</span>`;
  }
}

function renderLobby() {
  const cElo = STATE.user?.elo || 400;
  const cTier = getClientTier(cElo);
  document.getElementById('lobby-c-name').innerText = STATE.user?.username || 'GUEST';
  document.getElementById('lobby-c-tier').innerText = cTier.emoji;
  document.getElementById('lobby-c-elo').innerText = cElo;
  document.getElementById('lobby-c-record').innerText = `${STATE.user?.wins||0}W - ${STATE.user?.losses||0}L`;
  
  const rElo = STATE.user?.ranked_elo || 400;
  const rTier = getClientTier(rElo);
  document.getElementById('lobby-r-name').innerText = STATE.user?.username || 'GUEST';
  document.getElementById('lobby-r-tier').innerText = rTier.emoji;
  document.getElementById('lobby-r-elo').innerText = rElo;
  document.getElementById('lobby-r-record').innerText = `${STATE.user?.ranked_wins||0}W - ${STATE.user?.ranked_losses||0}L`;
  
  // Progress calc
  const pctC = Math.min(100, Math.max(0, ((cElo - cTier.min) / (cTier.max - cTier.min)) * 100));
  document.getElementById('lobby-c-progress').style.width = `${pctC}%`;
  const pctR = Math.min(100, Math.max(0, ((rElo - rTier.min) / (rTier.max - rTier.min)) * 100));
  document.getElementById('lobby-r-progress').style.width = `${pctR}%`;
  
  const total = (STATE.user?.wins||0) + (STATE.user?.losses||0);
  document.getElementById('lobby-c-appeal').innerText = total > 0 ? Math.round(((STATE.user.wins)/total)*100) + '%' : '—';
}

function initSocket() {
  STATE.socket = io();
  STATE.socket.on('presence_update', data => {
    document.getElementById('header-online').innerText = `${data.online} ONLINE`;
    document.getElementById('queue-online-count').innerText = data.online;
    document.getElementById('queue-in-queue').innerText = data.in_queue;
  });
  STATE.socket.on('match_found', handleMatchFound);
  STATE.socket.on('webrtc_offer', handleWebRTCOffer);
  STATE.socket.on('webrtc_answer', handleWebRTCAnswer);
  STATE.socket.on('webrtc_ice', handleICECandidate);
  STATE.socket.on('psl_update', data => {
    if (data.playerId === STATE.user?.id) document.getElementById('arena-p1-psl').innerText = data.psl.toFixed(1);
    else document.getElementById('arena-p2-psl').innerText = data.psl.toFixed(1);
  });
  STATE.socket.on('vote_update', updateVoteBar);
  STATE.socket.on('timer_tick', data => updateTimer(data.remaining));
  STATE.socket.on('match_end', handleMatchEnd);
  STATE.socket.on('leaderboard_update', data => {
    if(STATE.screen === 'leaderboard') loadLeaderboard(data.players);
  });
  STATE.socket.on('announcement', data => {
    const b = document.getElementById('banner-announcement');
    b.className = `banner-${data.color || 'info'}`;
    document.getElementById('announcement-msg').innerText = data.message;
    b.classList.add('active');
    setTimeout(() => b.classList.remove('active'), 10000);
  });
  STATE.socket.on('maintenance_mode', data => {
    if(data.enabled) {
      document.getElementById('maintenance-msg').innerText = data.message;
      showScreen('maintenance');
    } else {
      if(STATE.screen==='maintenance') showScreen('lobby');
    }
  });
  STATE.socket.on('queue_timeout', data => {
    alert(data.message);
    leaveQueue();
  });
  STATE.socket.on('room_code_generated', data => {
    document.getElementById('display-room-code').innerText = data.code;
  });
}

// -- Camera & Lab
window.startCameraCheck = async function(nextStep, matchType=null) {
  closeModals();
  showScreen('camera');
  try {
    STATE.localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    const vid = document.getElementById('camera-preview');
    vid.srcObject = STATE.localStream;
    
    document.getElementById('check-device').innerHTML = `<span class="check-icon">✅</span> <span class="lbl">Camera detected</span>`;
    document.getElementById('check-device').classList.add('passed');
    
    // Mock passing others for speed
    setTimeout(() => {
      document.getElementById('check-lighting').innerHTML = `<span class="check-icon">✅</span> <span class="lbl">Lighting OK</span>`;
      document.getElementById('check-lighting').classList.add('passed');
    }, 500);
    setTimeout(() => {
      document.getElementById('check-framing').innerHTML = `<span class="check-icon">✅</span> <span class="lbl">Framing OK</span>`;
      document.getElementById('check-framing').classList.add('passed');
      document.getElementById('btn-camera-continue').disabled = false;
    }, 1000);
    
    document.getElementById('btn-camera-continue').onclick = () => {
      if(nextStep === 'lab') startLab();
      else if(nextStep === 'queue') joinQueue(matchType);
    };
  } catch (e) {
    alert("Camera access denied.");
    showScreen('lobby');
  }
};

async function startLab() {
  showScreen('lab');
  const vid = document.getElementById('lab-video');
  vid.srcObject = STATE.localStream;
  // Mock PSL analysis animation
  setTimeout(() => { document.getElementById('bar-sym').style.width = '80%'; document.getElementById('val-sym').innerText = '80%'; }, 500);
  setTimeout(() => { document.getElementById('bar-har').style.width = '75%'; document.getElementById('val-har').innerText = '75%'; }, 1000);
  setTimeout(() => { document.getElementById('bar-jaw').style.width = '90%'; document.getElementById('val-jaw').innerText = '90%'; }, 1500);
  setTimeout(() => { document.getElementById('bar-skn').style.width = '85%'; document.getElementById('val-skn').innerText = '85%'; }, 2000);
  setTimeout(() => { document.getElementById('bar-can').style.width = '70%'; document.getElementById('val-can').innerText = '70%'; }, 2500);
  
  setTimeout(() => {
    STATE.myPsl = 7.2; // Mock result
    document.getElementById('lab-psl-score').innerText = '7.2';
    document.getElementById('lab-tier').innerText = 'Chadlite';
    document.getElementById('lab-final-results').style.display = 'block';
  }, 3000);
  
  document.getElementById('btn-enter-queue').onclick = () => joinQueue('casual');
  document.getElementById('btn-lab-rescan').onclick = () => {
    document.getElementById('lab-final-results').style.display = 'none';
    startLab();
  };
}

// -- Queue
window.joinQueue = function(type) {
  STATE.matchType = type;
  STATE.queueJoinTime = Date.now();
  STATE.myPsl = STATE.myPsl || 5.5;
  STATE.socket.emit('join_queue', { matchType: type, elo: STATE.user?.elo || 400, psl: STATE.myPsl });
  showScreen('queue');
  STATE.queueTimerInterval = setInterval(() => {
    const diff = Math.floor((Date.now() - STATE.queueJoinTime)/1000);
    const m = Math.floor(diff/60);
    const s = diff%60;
    document.getElementById('queue-wait-time').innerText = `${m}:${s.toString().padStart(2,'0')}`;
    document.getElementById('queue-elo-range').innerText = 100 + Math.floor(diff/30)*25;
  }, 1000);
};

window.leaveQueue = function() {
  STATE.socket.emit('leave_queue');
  clearInterval(STATE.queueTimerInterval);
  showScreen('lobby');
};

// -- WebRTC & Arena
async function handleMatchFound(data) {
  clearInterval(STATE.queueTimerInterval);
  STATE.currentMatch = data;
  showScreen('arena');
  document.getElementById('arena-p1-name').innerText = 'YOU';
  document.getElementById('arena-p2-name').innerText = data.opponentName;
  document.getElementById('arena-p1-psl').innerText = '...';
  document.getElementById('arena-p2-psl').innerText = '...';
  document.getElementById('video-self').srcObject = STATE.localStream;
  
  STATE.socket.emit('send_psl', { matchId: data.matchId, psl: STATE.myPsl });
  STATE.hasVoted = false;
  document.getElementById('btn-vote-p1').disabled = false;
  document.getElementById('btn-vote-p2').disabled = false;
  updateVoteBar({ p1: 0, p2: 0, total: 0 });
  
  STATE.peerConn = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
  STATE.localStream.getTracks().forEach(t => STATE.peerConn.addTrack(t, STATE.localStream));
  
  STATE.peerConn.ontrack = e => {
    document.getElementById('video-opponent').srcObject = e.streams[0];
  };
  STATE.peerConn.onicecandidate = e => {
    if(e.candidate) STATE.socket.emit('webrtc_ice', { candidate: e.candidate, to: data.opponentSocketId });
  };
  
  if (data.isP1) {
    const offer = await STATE.peerConn.createOffer();
    await STATE.peerConn.setLocalDescription(offer);
    STATE.socket.emit('webrtc_offer', { offer, to: data.opponentSocketId });
  }
}

async function handleWebRTCOffer(data) {
  await STATE.peerConn.setRemoteDescription(new RTCSessionDescription(data.offer));
  const answer = await STATE.peerConn.createAnswer();
  await STATE.peerConn.setLocalDescription(answer);
  STATE.socket.emit('webrtc_answer', { answer, to: data.from });
}

async function handleWebRTCAnswer(data) {
  await STATE.peerConn.setRemoteDescription(new RTCSessionDescription(data.answer));
}

async function handleICECandidate(data) {
  try { await STATE.peerConn.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch(e){}
}

function updateVoteBar(v) {
  let p1pct = 50, p2pct = 50;
  if (v.total > 0) {
    p1pct = Math.round((v.p1 / v.total) * 100);
    p2pct = 100 - p1pct;
  }
  document.getElementById('vote-bar-p1').style.width = p1pct + '%';
  document.getElementById('vote-bar-p2').style.width = p2pct + '%';
  document.getElementById('vote-pct-p1').innerText = p1pct + '%';
  document.getElementById('vote-pct-p2').innerText = p2pct + '%';
  document.getElementById('live-voters').innerText = v.total;
}

function updateTimer(r) {
  const t = document.getElementById('arena-timer');
  t.innerText = r;
  if(r <= 5) t.classList.add('timer-critical');
  else t.classList.remove('timer-critical');
}

document.getElementById('btn-vote-p1').onclick = () => {
  if(STATE.hasVoted) return;
  STATE.socket.emit('cast_vote', { matchId: STATE.currentMatch.matchId, vote: 'p1' });
  STATE.hasVoted = true;
  document.getElementById('btn-vote-p1').disabled = true;
  document.getElementById('btn-vote-p2').disabled = true;
};
document.getElementById('btn-vote-p2').onclick = () => {
  if(STATE.hasVoted) return;
  STATE.socket.emit('cast_vote', { matchId: STATE.currentMatch.matchId, vote: 'p2' });
  STATE.hasVoted = true;
  document.getElementById('btn-vote-p1').disabled = true;
  document.getElementById('btn-vote-p2').disabled = true;
};

// -- Post Match
function handleMatchEnd(data) {
  if(STATE.peerConn) { STATE.peerConn.close(); STATE.peerConn = null; }
  showScreen('postmatch');
  const isP1 = STATE.currentMatch.isP1;
  const myId = STATE.user?.id;
  const won = data.winnerId === myId;
  
  const b = document.getElementById('pm-result');
  b.innerText = won ? 'VICTORY' : 'DEFEAT';
  b.className = 'pm-banner display-font ' + (won ? 'victory' : 'defeat');
  
  let myVotes = isP1 ? data.p1Votes : data.p2Votes;
  let total = data.p1Votes + data.p2Votes;
  let pct = total > 0 ? Math.round((myVotes/total)*100) : 50;
  document.getElementById('pm-audience').innerText = `Audience: ${pct}% in your favor`;
  
  if (STATE.currentMatch.matchType === 'ranked') {
    document.getElementById('pm-elo-section').style.display = 'block';
    let before = isP1 ? data.p1EloBefore : data.p2EloBefore;
    let after = isP1 ? data.p1EloAfter : data.p2EloAfter;
    document.getElementById('pm-elo-before').innerText = before;
    document.getElementById('pm-elo-after').innerText = after;
    document.getElementById('pm-elo-diff').innerText = `(${after >= before ? '+' : ''}${after-before})`;
    document.getElementById('pm-elo-diff').style.color = after >= before ? 'var(--accent-green)' : 'var(--accent-red)';
    // update local state
    if(STATE.user) STATE.user.ranked_elo = after;
  } else {
    document.getElementById('pm-elo-section').style.display = 'none';
  }
  
  document.getElementById('btn-rematch').disabled = false;
  document.getElementById('btn-rematch').innerText = 'REMATCH';
  document.getElementById('btn-new-match').onclick = () => joinQueue(STATE.currentMatch.matchType);
  fetchMe().then(renderLobby); // refresh stats
}

document.getElementById('btn-rematch').onclick = () => {
  STATE.socket.emit('request_rematch', { matchId: STATE.currentMatch.matchId });
  document.getElementById('btn-rematch').disabled = true;
  document.getElementById('btn-rematch').innerText = 'WAITING...';
};

window.openReportModal = function() {
  document.getElementById('modal-report').classList.add('active');
};
document.getElementById('btn-report-submit').onclick = () => {
  const r = document.getElementById('report-reason').value;
  const d = document.getElementById('report-detail').value;
  STATE.socket.emit('report_player', { matchId: STATE.currentMatch.matchId, targetId: STATE.currentMatch.opponentId, reason: r, detail: d });
  closeModals();
  alert("Report submitted.");
};

// -- Custom Room
document.getElementById('btn-generate-code').onclick = () => {
  STATE.socket.emit('generate_room_code');
};
document.getElementById('btn-join-room').onclick = () => {
  const code = document.getElementById('input-join-code').value.toUpperCase();
  if(code.length === 6) {
    STATE.socket.emit('join_custom_room', { roomCode: code });
    closeModals();
    showScreen('queue');
    document.getElementById('queue-in-queue').innerText = 'WAITING FOR OPPONENT...';
  }
};

// -- Leaderboard
window.loadLeaderboard = async function(dataList) {
  if(!dataList) {
    const res = await fetch('/api/leaderboard');
    dataList = await res.json();
  }
  const tb = document.querySelector('#leaderboard-table tbody');
  tb.innerHTML = '';
  dataList.forEach((p, i) => {
    let cls = '';
    if(i===0) cls='rank-gold'; else if(i===1) cls='rank-silver'; else if(i===2) cls='rank-bronze';
    if(p.id === STATE.user?.id) cls += ' rank-self';
    
    let roleB = p.role ? `<span class="role-badge role-${p.role}">${p.role}</span>` : '';
    let t = getClientTier(p.elo, i < 20);
    
    tb.innerHTML += `
      <tr class="${cls}">
        <td class="mono-font">#${i+1}</td>
        <td><div style="display:flex; align-items:center; gap:10px;">
          <div class="avatar-circle" style="width:24px; height:24px; font-size:0.7rem;">${p.username[0].toUpperCase()}</div>
          <span style="font-weight:bold;">${p.username}</span> ${roleB}
        </div></td>
        <td class="mono-font">${p.wins}</td>
        <td class="mono-font" style="color:var(--accent-gold); font-weight:bold;">${p.elo}</td>
        <td><span class="tier-badge">${t.emoji} ${t.name}</span></td>
      </tr>
    `;
  });
};

document.getElementById('btn-close-announcement').onclick = () => {
  document.getElementById('banner-announcement').classList.remove('active');
};

async function init() {
  if (!getCookie('age_verified')) { showScreen('agegate'); }
  else {
    await fetchMe();
    if (STATE.user?.banned_until) {
      document.getElementById('ban-reason').innerText = STATE.user.ban_reason;
      document.getElementById('ban-until').innerText = STATE.user.banned_until === -1 ? 'Permanent' : new Date(STATE.user.banned_until*1000).toLocaleString();
      showScreen('banned');
      return;
    }
    initSocket();
    detectCountry();
    showScreen('lobby');
    renderLobby();
    renderHeader();
  }
}

document.getElementById('btn-enter').onclick = () => {
  setCookie('age_verified', '1', 365);
  init();
};
document.getElementById('btn-under').onclick = () => {
  window.location.href = 'about:blank';
};

document.addEventListener('DOMContentLoaded', () => {
  if(getCookie('age_verified')) init();
});

})();
