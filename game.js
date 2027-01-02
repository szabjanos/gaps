(() => {
  const PEER_PREFIX = "wordshooter-v1-";
  const FALLBACK_DISTRACTORS = [
    "always", "never", "under", "above", "quickly", "bright",
    "between", "before", "after", "could", "should", "would",
    "through", "around", "because", "although", "unless", "while"
  ];

  // ================= STATE =================
  const state = {
    role: null, // "teacher" | "student"
    peer: null,
    roomCode: "",
    myId: "",
    myName: "",
    missPoints: 1,
    questions: [], // [{ sentence, answer }]
    wordPool: [],
    currentRound: 0,
    roundLocked: false,
    roundWinners: [], // [{ id, name, points }]
    players: new Map(), // peerId -> { id, name, score, conn }
    hostConn: null, // student's connection to teacher
    bubbles: [], // { el, word, x, y, vx, vy, angle, vAngle }
    animId: null,
    lastMissAt: 0
  };

  // ================= DOM HELPERS =================
  const $ = (id) => document.getElementById(id);
  const showScreen = (id) => {
    document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
    $(id).classList.add("active");
  };

  function generateRoomCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "";
    for (let i = 0; i < 4; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
  }

  // ================= NAVIGATION =================
  $("btn-choose-student").addEventListener("click", () => showScreen("screen-student-join"));
  $("btn-choose-teacher").addEventListener("click", () => showScreen("screen-teacher-setup"));

  document.querySelectorAll(".btn-back").forEach((btn) => {
    btn.addEventListener("click", () => showScreen(btn.dataset.target));
  });

  $("btn-leave-podium").addEventListener("click", () => {
    cleanupPeer();
    showScreen("screen-home");
  });

  // Auto-fill room code if opened via QR link (?room=XXXX)
  const urlParams = new URLSearchParams(window.location.search);
  const roomParam = urlParams.get("room");
  if (roomParam) {
    $("input-room-code").value = roomParam.toUpperCase().slice(0, 6);
    showScreen("screen-student-join");
  }

  // ================= TEACHER: CREATE ROOM =================
  $("btn-create-room").addEventListener("click", () => {
    const raw = $("input-sentences").value.trim();
    const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
    const parsed = [];

    for (const line of lines) {
      const parts = line.split("|");
      if (parts.length !== 2) continue;
      const sentence = parts[0].trim();
      const answer = parts[1].trim();
      if (sentence && answer) {
        parsed.push({ sentence, answer });
      }
    }

    if (parsed.length === 0) {
      $("setup-error").textContent = "Please enter at least one valid line: Sentence ____ | word";
      return;
    }

    $("setup-error").textContent = "";
    state.role = "teacher";
    state.questions = parsed;
    state.wordPool = Array.from(new Set(parsed.map((q) => q.answer)));
    const missVal = parseInt($("input-miss-points").value, 10);
    state.missPoints = Number.isNaN(missVal) ? 1 : Math.max(0, missVal);
    state.roomCode = generateRoomCode();
    state.players.clear();

    initTeacherPeer();
  });

  function initTeacherPeer() {
    cleanupPeer();
    const peerId = PEER_PREFIX + state.roomCode;
    state.peer = new Peer(peerId);

    state.peer.on("open", (id) => {
      state.myId = id;
      $("lobby-room-code").textContent = state.roomCode;
      $("teacher-lobby-controls").classList.remove("hidden");
      $("btn-stop-game").classList.remove("hidden");
      $("lobby-status").textContent = "Share the Room Code or QR code with your students.";

      const joinUrl = `${window.location.origin}${window.location.pathname}?room=${state.roomCode}`;
      const qrContainer = $("qrcode-container");
      qrContainer.innerHTML = "";
      new QRCode(qrContainer, { text: joinUrl, width: 110, height: 110 });

      renderLobbyPlayers();
      showScreen("screen-lobby");
    });

    state.peer.on("connection", (conn) => {
      conn.on("data", (msg) => handleTeacherMessage(conn, msg));
      conn.on("close", () => {
        if (state.players.has(conn.peer)) {
          state.players.delete(conn.peer);
          broadcastLobby();
        }
      });
    });

    state.peer.on("error", (err) => {
      $("setup-error").textContent = `Connection error: ${err.type || err.message}`;
    });
  }

  function handleTeacherMessage(conn, msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "JOIN") {
      const name = String(msg.name || "Player").trim().slice(0, 18) || "Player";
      state.players.set(conn.peer, { id: conn.peer, name, score: 0, conn });
      conn.send({ type: "JOINED", roomCode: state.roomCode, playerId: conn.peer });
      broadcastLobby();
    } else if (msg.type === "CLAIM_WORD") {
      if (state.roundLocked || msg.round !== state.currentRound) return;
      if (state.roundWinners.some((w) => w.id === conn.peer)) return;

      const q = state.questions[state.currentRound];
      const player = state.players.get(conn.peer);
      if (!q || !player) return;

      if (msg.word === q.answer) {
        const ROUND_POINTS = [3, 2, 1];
        const rank = state.roundWinners.length;
        const points = ROUND_POINTS[rank] || 1;
        player.score += points;
        state.roundWinners.push({ id: player.id, name: player.name, points });

        const targetWinners = Math.min(3, state.players.size);
        const remaining = targetWinners - state.roundWinners.length;

        conn.send({
          type: "PLAYER_SCORED",
          points,
          remaining,
          scores: getScoreboard()
        });

        broadcast({ type: "SCORE_UPDATE", scores: getScoreboard() });

        if (state.roundWinners.length >= targetWinners) {
          state.roundLocked = true;
          broadcast({
            type: "ROUND_COMPLETE",
            round: state.currentRound,
            winners: state.roundWinners,
            answer: q.answer,
            scores: getScoreboard()
          });

          setTimeout(() => {
            state.currentRound += 1;
            if (state.currentRound >= state.questions.length) {
              endGame();
            } else {
              startRound();
            }
          }, 2200);
        }
      } else {
        player.score = Math.max(0, player.score - state.missPoints);
        broadcast({ type: "SCORE_UPDATE", scores: getScoreboard() });
      }
    }
  }

  function broadcast(payload) {
    for (const p of state.players.values()) {
      if (p.conn && p.conn.open) {
        p.conn.send(payload);
      }
    }
    // Also apply locally for teacher view
    handleClientMessage(payload);
  }

  function broadcastLobby() {
    const list = Array.from(state.players.values()).map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score
    }));
    broadcast({ type: "LOBBY_UPDATE", players: list });
  }

  function getScoreboard() {
    return Array.from(state.players.values())
      .map((p) => ({ id: p.id, name: p.name, score: p.score }))
      .sort((a, b) => b.score - a.score);
  }

  $("btn-start-game").addEventListener("click", () => {
    state.currentRound = 0;
    for (const p of state.players.values()) p.score = 0;
    startRound();
  });

  $("btn-stop-game").addEventListener("click", () => {
    if (state.role === "teacher") {
      endGame();
    }
  });

  $("btn-play-again").addEventListener("click", () => {
    if (state.role === "teacher") {
      state.currentRound = 0;
      for (const p of state.players.values()) p.score = 0;
      startRound();
    }
  });

  function pickFloatingWords(targetWord) {
    const set = new Set([targetWord]);
    const candidates = [...state.wordPool, ...FALLBACK_DISTRACTORS].filter((w) => w !== targetWord);
    // Shuffle candidates
    for (let i = candidates.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
    }
    for (const w of candidates) {
      if (set.size >= 10) break;
      set.add(w);
    }
    return Array.from(set).sort(() => Math.random() - 0.5);
  }

  function startRound() {
    state.roundLocked = false;
    state.roundWinners = [];
    const q = state.questions[state.currentRound];
    const words = pickFloatingWords(q.answer);
    broadcast({
      type: "ROUND_START",
      round: state.currentRound,
      total: state.questions.length,
      sentence: q.sentence,
      words,
      scores: getScoreboard()
    });
  }

  function endGame() {
    state.roundLocked = true;
    broadcast({
      type: "GAME_OVER",
      scores: getScoreboard()
    });
  }

  // ================= STUDENT: JOIN ROOM =================
  $("btn-join-room").addEventListener("click", () => {
    const code = $("input-room-code").value.trim().toUpperCase();
    const name = $("input-student-name").value.trim();

    if (!code || code.length < 4) {
      $("join-error").textContent = "Please enter the 4-character Room Code.";
      return;
    }
    if (!name) {
      $("join-error").textContent = "Please enter your name.";
      return;
    }

    $("join-error").textContent = "";
    state.role = "student";
    state.roomCode = code;
    state.myName = name;

    cleanupPeer();
    state.peer = new Peer();

    state.peer.on("open", (id) => {
      state.myId = id;
      const conn = state.peer.connect(PEER_PREFIX + code, { reliable: true });
      state.hostConn = conn;

      conn.on("open", () => {
        conn.send({ type: "JOIN", name });
      });

      conn.on("data", (msg) => handleClientMessage(msg));

      conn.on("close", () => {
        alert("Disconnected from the teacher's room.");
        showScreen("screen-home");
      });
    });

    state.peer.on("error", () => {
      $("join-error").textContent = "Could not find that room. Check the code and try again.";
    });
  });

  // ================= SHARED CLIENT HANDLER =================
  function handleClientMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "JOINED") {
      $("lobby-room-code").textContent = msg.roomCode;
      $("teacher-lobby-controls").classList.add("hidden");
      $("btn-stop-game").classList.add("hidden");
      $("qrcode-container").innerHTML = "";
      $("lobby-status").textContent = `Joined as ${state.myName}! Waiting for teacher to start...`;
      showScreen("screen-lobby");
    } else if (msg.type === "LOBBY_UPDATE") {
      renderLobbyPlayers(msg.players);
    } else if (msg.type === "ROUND_START") {
      state.currentRound = msg.round;
      state.roundLocked = false;
      showScreen("screen-game");
      $("round-banner").classList.add("hidden");
      $("hud-round").textContent = `${msg.round + 1} / ${msg.total}`;
      renderSentence(msg.sentence);
      updateHudScores(msg.scores);
      spawnBubbles(msg.words);
    } else if (msg.type === "PLAYER_SCORED") {
      state.roundLocked = true;
      updateHudScores(msg.scores);
      const banner = $("round-banner");
      banner.textContent = msg.remaining > 0
        ? `✅ You earned +${msg.points} pts! Waiting for ${msg.remaining} more...`
        : `✅ You earned +${msg.points} pts!`;
      banner.classList.remove("hidden");
    } else if (msg.type === "ROUND_COMPLETE") {
      state.roundLocked = true;
      updateHudScores(msg.scores);
      const medals = ["🥇", "🥈", "🥉"];
      const summary = msg.winners
        .map((w, i) => `${medals[i] || ""} ${w.name} (+${w.points})`)
        .join("  •  ");
      const banner = $("round-banner");
      banner.textContent = `Answer: "${msg.answer}" — ${summary}`;
      banner.classList.remove("hidden");
    } else if (msg.type === "SCORE_UPDATE") {
      updateHudScores(msg.scores);
    } else if (msg.type === "GAME_OVER") {
      stopPhysics();
      renderPodium(msg.scores);
      if (state.role === "teacher") {
        $("teacher-podium-controls").classList.remove("hidden");
      } else {
        $("teacher-podium-controls").classList.add("hidden");
      }
      showScreen("screen-podium");
    }
  }

  function renderLobbyPlayers(playersList) {
    const list = playersList || Array.from(state.players.values());
    $("lobby-player-count").textContent = list.length;
    const container = $("lobby-player-list");
    container.innerHTML = "";
    list.forEach((p) => {
      const chip = document.createElement("span");
      chip.className = "player-chip";
      chip.textContent = p.name;
      container.appendChild(chip);
    });
    if (state.role === "teacher") {
      $("btn-start-game").disabled = list.length === 0;
    }
  }

  function renderSentence(sentence) {
    const escaped = sentence
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const formatted = escaped.replace(/_{2,}/g, '<span class="sentence-gap">&nbsp;&nbsp;&nbsp;&nbsp;</span>');
    $("sentence-text").innerHTML = formatted;
  }

  function updateHudScores(scores) {
    if (!scores) return;
    const me = scores.find((s) => s.id === state.myId);
    if (state.role === "student") {
      $("hud-my-score").textContent = `Score: ${me ? me.score : 0}`;
    } else {
      $("hud-my-score").textContent = `Players: ${scores.length}`;
    }

    const top3 = scores.slice(0, 3).map((s, i) => `${i + 1}. ${s.name}: ${s.score}`).join("  •  ");
    $("hud-mini-leaders").textContent = top3;
  }

  // ================= FLOATING & WHIRLING PHYSICS =================
  function stopPhysics() {
    if (state.animId) {
      cancelAnimationFrame(state.animId);
      state.animId = null;
    }
    state.bubbles.forEach((b) => b.el.remove());
    state.bubbles = [];
  }

  function spawnBubbles(words) {
    stopPhysics();
    const arena = $("arena");
    const rect = arena.getBoundingClientRect();
    const width = rect.width || window.innerWidth;
    const height = rect.height || window.innerHeight * 0.65;

    words.forEach((word) => {
      const el = document.createElement("button");
      el.className = "word-bubble";
      el.textContent = word;
      arena.appendChild(el);

      const bw = el.offsetWidth || 90;
      const bh = el.offsetHeight || 44;
      const x = Math.random() * Math.max(20, width - bw - 20) + 10;
      const y = Math.random() * Math.max(20, height - bh - 20) + 10;

      // Gentle floating & whirling velocity
      const speed = (0.6 + Math.random() * 0.8) * 0.2;
      const dir = Math.random() * Math.PI * 2;
      const bubble = {
        el,
        word,
        x,
        y,
        vx: Math.cos(dir) * speed,
        vy: Math.sin(dir) * speed,
        angle: (Math.random() - 0.5) * 16,
        vAngle: (Math.random() - 0.5) * 0.35
      };

      el.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        onBubbleTap(bubble);
      });

      state.bubbles.push(bubble);
    });

    const tick = () => {
      const r = arena.getBoundingClientRect();
      const maxW = r.width;
      const maxH = r.height;

      for (const b of state.bubbles) {
        const bw = b.el.offsetWidth;
        const bh = b.el.offsetHeight;

        b.x += b.vx;
        b.y += b.vy;
        b.angle += b.vAngle;

        if (b.x <= 4) {
          b.x = 4;
          b.vx = Math.abs(b.vx);
        } else if (b.x + bw >= maxW - 4) {
          b.x = Math.max(4, maxW - bw - 4);
          b.vx = -Math.abs(b.vx);
        }

        if (b.y <= 4) {
          b.y = 4;
          b.vy = Math.abs(b.vy);
        } else if (b.y + bh >= maxH - 4) {
          b.y = Math.max(4, maxH - bh - 4);
          b.vy = -Math.abs(b.vy);
        }

        b.el.style.transform = `translate3d(${b.x}px, ${b.y}px, 0) rotate(${b.angle}deg)`;
      }

      state.animId = requestAnimationFrame(tick);
    };

    state.animId = requestAnimationFrame(tick);
  }

  function onBubbleTap(bubble) {
    if (state.role !== "student" || state.roundLocked || !state.hostConn) return;

    const now = Date.now();
    if (now - state.lastMissAt < 350) return;

    // Optimistic visual feedback; teacher validates whether it's the target word
    state.hostConn.send({
      type: "CLAIM_WORD",
      round: state.currentRound,
      word: bubble.word
    });

    // If the teacher doesn't immediately lock the round, it was a miss:
    // We also send MISS_WORD only if it's not the answer, but since the student
    // doesn't know the answer locally, let's let the teacher handle scoring?
    // Wait: teacher can check `msg.word === q.answer` in CLAIM_WORD and deduct if wrong!
    // Let's keep it clean: teacher handles both hit and miss in CLAIM_WORD!
    bubble.el.classList.add("miss");
    state.lastMissAt = now;
    setTimeout(() => bubble.el.classList.remove("miss"), 320);
  }

  // ================= PODIUM =================
  function renderPodium(scores) {
    const stage = $("podium-stage");
    const list = $("final-leaderboard");
    stage.innerHTML = "";
    list.innerHTML = "";

    const medals = ["🥇", "🥈", "🥉"];
    scores.slice(0, 3).forEach((p, idx) => {
      const div = document.createElement("div");
      div.className = `podium-place place-${idx + 1}`;
      div.innerHTML = `
        <div class="podium-medal">${medals[idx]}</div>
        <div class="podium-name">${escapeHtml(p.name)}</div>
        <div class="podium-score">${p.score} pts</div>
      `;
      stage.appendChild(div);
    });

    scores.forEach((p) => {
      const li = document.createElement("li");
      li.innerHTML = `<span>${escapeHtml(p.name)}</span><strong>${p.score} pts</strong>`;
      list.appendChild(li);
    });
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function cleanupPeer() {
    stopPhysics();
    if (state.peer) {
      state.peer.destroy();
      state.peer = null;
    }
    state.hostConn = null;
  }
})();
