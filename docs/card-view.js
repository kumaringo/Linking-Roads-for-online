import { COLOR_MAP, rotateCardCode } from "./card.js";
import { hasBlackEdge } from "./game-rules.js";

export const BASE_TILE_SIZE = 56;
export const BASE_TILE_GAP = 4;

export function createCardSvgElement(card, rotationOverride = null) {
  const baseCode = card && Array.isArray(card.raw) ? card.raw : [0, 0, 0, 0, 0];
  const turns =
    rotationOverride !== null && rotationOverride !== undefined
      ? rotationOverride
      : card && typeof card.rotation === "number"
        ? card.rotation
        : 0;
  const [num, top, right, bottom, left] = rotateCardCode(baseCode, turns);

  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 100 100");

  const baseRect = document.createElementNS(svgNS, "rect");
  baseRect.setAttribute("x", "0");
  baseRect.setAttribute("y", "0");
  baseRect.setAttribute("width", "100");
  baseRect.setAttribute("height", "100");
  baseRect.setAttribute("rx", "8");
  baseRect.setAttribute("fill", "#ffffff");
  baseRect.setAttribute("stroke", "#222222");
  baseRect.setAttribute("stroke-width", "2.5");
  svg.appendChild(baseRect);

  const center = 50;
  const hubRadius = 15;
  const edgeConfigs = [
    {
      code: top,
      line: { x1: center, y1: 14, x2: center, y2: center - hubRadius },
      rect: { x: center - 12, y: 2, width: 24, height: 12 },
      text: { x: center, y: 11 }
    },
    {
      code: right,
      line: { x1: center + hubRadius, y1: center, x2: 86, y2: center },
      rect: { x: 86, y: center - 12, width: 12, height: 24 },
      text: { x: 92, y: center + 4 }
    },
    {
      code: bottom,
      line: { x1: center, y1: center + hubRadius, x2: center, y2: 86 },
      rect: { x: center - 12, y: 86, width: 24, height: 12 },
      text: { x: center, y: 95 }
    },
    {
      code: left,
      line: { x1: 14, y1: center, x2: center - hubRadius, y2: center },
      rect: { x: 2, y: center - 12, width: 12, height: 24 },
      text: { x: 8, y: center + 4 }
    }
  ];

  for (const cfg of edgeConfigs) {
    const colorInfo = COLOR_MAP[cfg.code];
    if (!colorInfo) continue;

    const lineEl = document.createElementNS(svgNS, "line");
    lineEl.setAttribute("x1", String(cfg.line.x1));
    lineEl.setAttribute("y1", String(cfg.line.y1));
    lineEl.setAttribute("x2", String(cfg.line.x2));
    lineEl.setAttribute("y2", String(cfg.line.y2));
    lineEl.setAttribute("stroke", "#222222");
    lineEl.setAttribute("stroke-width", "2.5");
    svg.appendChild(lineEl);

    const rectEl = document.createElementNS(svgNS, "rect");
    rectEl.setAttribute("x", String(cfg.rect.x));
    rectEl.setAttribute("y", String(cfg.rect.y));
    rectEl.setAttribute("width", String(cfg.rect.width));
    rectEl.setAttribute("height", String(cfg.rect.height));
    rectEl.setAttribute("rx", "2");
    rectEl.setAttribute("fill", colorInfo.fill);
    rectEl.setAttribute("stroke", "#222222");
    rectEl.setAttribute("stroke-width", "2");
    svg.appendChild(rectEl);

    if (colorInfo.label) {
      const labelEl = document.createElementNS(svgNS, "text");
      labelEl.setAttribute("x", String(cfg.text.x));
      labelEl.setAttribute("y", String(cfg.text.y));
      labelEl.setAttribute("fill", "#ffffff");
      labelEl.setAttribute("font-size", "9");
      labelEl.setAttribute("font-weight", "bold");
      labelEl.setAttribute("text-anchor", "middle");
      labelEl.textContent = colorInfo.label;
      svg.appendChild(labelEl);
    }
  }

  const hubCircle = document.createElementNS(svgNS, "circle");
  hubCircle.setAttribute("cx", String(center));
  hubCircle.setAttribute("cy", String(center));
  hubCircle.setAttribute("r", String(hubRadius));
  hubCircle.setAttribute("fill", "#ffffff");
  hubCircle.setAttribute("stroke", "#222222");
  hubCircle.setAttribute("stroke-width", "2.5");
  svg.appendChild(hubCircle);

  if (num > 0) {
    const numText = document.createElementNS(svgNS, "text");
    numText.setAttribute("x", String(center));
    numText.setAttribute("y", String(center + 5.5));
    numText.setAttribute("fill", "#111111");
    numText.setAttribute("font-size", "16");
    numText.setAttribute("font-weight", "bold");
    numText.setAttribute("text-anchor", "middle");
    numText.textContent = String(num);
    svg.appendChild(numText);
  }

  return svg;
}

export function renderOtherPlayersView(containerEl, { viewerName, maxPlayers, players, handsByPlayer, finishedOrder }) {
  const others = players.filter((name) => name !== viewerName).slice(0, Math.max(0, maxPlayers - 1));
  containerEl.innerHTML = "";

  others.forEach((name) => {
    const count = (handsByPlayer[name] || []).length;
    const rankIdx = finishedOrder.indexOf(name);
    const rankText = rankIdx >= 0 ? ` [${rankIdx + 1}位]` : "";

    const cardEl = document.createElement("div");
    cardEl.className = "other-player-card";

    const titleEl = document.createElement("div");
    titleEl.className = "other-player-title";
    titleEl.textContent = `${name}${rankText}（${count}枚）`;
    cardEl.appendChild(titleEl);

    const backsEl = document.createElement("div");
    backsEl.className = "other-player-backs";
    const visible = Math.min(count, 7);
    for (let i = 0; i < visible; i++) {
      const back = document.createElement("span");
      back.className = "mini-card-back";
      backsEl.appendChild(back);
    }
    if (count > 7) {
      const more = document.createElement("span");
      more.className = "mini-card-more";
      more.textContent = `+${count - 7}`;
      backsEl.appendChild(more);
    }
    cardEl.appendChild(backsEl);
    containerEl.appendChild(cardEl);
  });
}

export function renderBoardView(els, state, callbacks) {
  const {
    boardCells,
    boardPanX,
    boardPanY,
    boardScale,
    validSpotKeys,
    dragState,
    pendingPlacement,
    lastPlacedCell,
    isGameFinished,
    rankings,
    finishReason,
    myHandCount = 0
  } = state;

  const tileSize = BASE_TILE_SIZE * boardScale;
  const step = (BASE_TILE_SIZE + BASE_TILE_GAP) * boardScale;

  els.boardWorldEl.style.transform = `translate(${boardPanX}px, ${boardPanY}px)`;
  els.boardWorldEl.innerHTML = "";

  const vpRect = els.boardViewportEl.getBoundingClientRect();
  const halfW = vpRect.width > 0 ? vpRect.width / 2 : 450;
  const halfH = vpRect.height > 0 ? vpRect.height / 2 : 300;

  const minGx = Math.floor((-halfW - boardPanX) / step) - 1;
  const maxGx = Math.ceil((halfW - boardPanX) / step) + 1;
  const minGy = Math.floor((-halfH - boardPanY) / step) - 1;
  const maxGy = Math.ceil((halfH - boardPanY) / step) + 1;

  for (let gx = minGx; gx <= maxGx; gx++) {
    for (let gy = minGy; gy <= maxGy; gy++) {
      const key = `${gx},${gy}`;
      const cellEl = document.createElement("div");
      cellEl.className = "board-cell";
      cellEl.style.width = `${tileSize}px`;
      cellEl.style.height = `${tileSize}px`;
      cellEl.style.left = `${gx * step - tileSize / 2}px`;
      cellEl.style.top = `${gy * step - tileSize / 2}px`;

      if (validSpotKeys.has(key)) {
        cellEl.classList.add("valid-spot");
      }
      if (
        dragState &&
        dragState.isDragging &&
        dragState.hoverCell &&
        dragState.hoverCell.gx === gx &&
        dragState.hoverCell.gy === gy
      ) {
        cellEl.classList.add(dragState.hoverEval && dragState.hoverEval.isValid ? "drag-hover-ok" : "drag-hover-ng");
      }

      const placedEntry = boardCells[key];
      if (placedEntry && placedEntry.card) {
        const placedTile = document.createElement("div");
        placedTile.className = "game-card-tile";
        placedTile.style.width = "100%";
        placedTile.style.height = "100%";
        placedTile.appendChild(createCardSvgElement(placedEntry.card, placedEntry.card.rotation || 0));
        cellEl.appendChild(placedTile);
      }

      if (pendingPlacement && pendingPlacement.gx === gx && pendingPlacement.gy === gy) {
        const pTile = document.createElement("div");
        pTile.className = `game-card-tile pending-card ${pendingPlacement.isValidConnection ? "" : "invalid"}`;
        pTile.style.width = "100%";
        pTile.style.height = "100%";
        pTile.appendChild(createCardSvgElement(pendingPlacement.card, pendingPlacement.rotation || 0));
        cellEl.appendChild(pTile);
      }

      els.boardWorldEl.appendChild(cellEl);
    }
  }

  // 画面外配置インジケーター
  if (lastPlacedCell) {
    const cardLeft = vpRect.width / 2 + boardPanX + lastPlacedCell.gx * step - tileSize / 2;
    const cardTop = vpRect.height / 2 + boardPanY + lastPlacedCell.gy * step - tileSize / 2;
    const outLeft = cardLeft + tileSize < 0;
    const outRight = cardLeft > vpRect.width;
    const outTop = cardTop + tileSize < 0;
    const outBottom = cardTop > vpRect.height;

    if (outLeft || outRight || outTop || outBottom) {
      els.offscreenIndicatorEl.style.display = "block";
      els.offscreenIndicatorEl.style.left = outLeft
        ? "6px"
        : outRight
          ? `${vpRect.width - 16}px`
          : `${Math.max(10, Math.min(vpRect.width - 16, cardLeft + tileSize / 2))}px`;
      els.offscreenIndicatorEl.style.top = outTop
        ? "6px"
        : outBottom
          ? `${vpRect.height - 16}px`
          : `${Math.max(10, Math.min(vpRect.height - 16, cardTop + tileSize / 2))}px`;
    } else {
      els.offscreenIndicatorEl.style.display = "none";
    }
  } else {
    els.offscreenIndicatorEl.style.display = "none";
  }

  // 仮置きポップオーバー
  if (pendingPlacement && !isGameFinished) {
    els.pendingPopoverEl.style.display = "flex";
    els.pendingPopoverEl.innerHTML = "";

    const isBlackFinishBlocked = myHandCount === 1 && hasBlackEdge(pendingPlacement.card);
    const canConfirm = Boolean(pendingPlacement.isValidConnection && !isBlackFinishBlocked);

    const grid = document.createElement("div");
    grid.className = "pending-btn-grid";

    const buttons = [
      { label: "右回転", bg: "#1e293b", border: "#94a3b8", disabled: false, onClick: () => callbacks.onRotatePending(1) },
      { label: "左回転", bg: "#1e293b", border: "#94a3b8", disabled: false, onClick: () => callbacks.onRotatePending(-1) },
      {
        label: isBlackFinishBlocked ? "スペシャルを含むカードではあがれません" : "決定",
        bg: canConfirm ? "#15803d" : "#334155",
        border: canConfirm ? "#4ade80" : "#475569",
        disabled: !canConfirm,
        onClick: callbacks.onConfirmPending
      },
      { label: "戻る", bg: "#7f1d1d", border: "#f87171", disabled: false, onClick: callbacks.onCancelPending }
    ];

    buttons.forEach((b) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = b.label;
      btn.disabled = b.disabled;
      btn.style.background = b.bg;
      btn.style.borderColor = b.border;
      if (b.label === "スペシャルを含むカードではあがれません") {
        btn.style.gridColumn = "1 / -1";
      }
      btn.addEventListener("click", b.onClick);
      grid.appendChild(btn);
    });

    els.pendingPopoverEl.appendChild(grid);

    const reasonEl = document.createElement("div");
    reasonEl.className = `pending-reason ${canConfirm ? "ok" : "ng"}`;
    reasonEl.textContent = isBlackFinishBlocked
      ? "スペシャルを含むカードではあがれません（ドローして手札を増やしてください）"
      : pendingPlacement.reason || "";
    els.pendingPopoverEl.appendChild(reasonEl);
  } else {
    els.pendingPopoverEl.style.display = "none";
    els.pendingPopoverEl.innerHTML = "";
  }

  // 順位オーバーレイ
  if (isGameFinished) {
    els.rankingOverlayEl.style.display = "flex";
    els.rankingOverlayEl.innerHTML = "";

    const title = document.createElement("div");
    title.className = "ranking-title";
    title.textContent = "順位確定";
    els.rankingOverlayEl.appendChild(title);

    if (finishReason) {
      const rEl = document.createElement("div");
      rEl.className = "ranking-reason";
      rEl.textContent = finishReason;
      els.rankingOverlayEl.appendChild(rEl);
    }

    rankings.forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = `ranking-row ${idx === 0 ? "first" : ""}`;
      row.textContent = `${item.rank}位: ${item.name}（残り手札 ${item.cardCount}枚）`;
      els.rankingOverlayEl.appendChild(row);
    });
  } else {
    els.rankingOverlayEl.style.display = "none";
    els.rankingOverlayEl.innerHTML = "";
  }
}

export function renderSideAndHandView(els, state, callbacks) {
  const {
    viewerName,
    activePlayerName,
    canAct,
    myHand,
    resetPhase,
    resetTargetPlayer,
    selectedResetCardUid,
    selectedHandCard,
    pendingPlacement,
    pendingPenaltyCount,
    hasDrawnThisTurn,
    deckCount,
    dragState,
    isGameFinished
  } = state;

  // 右側アクションパネル
  els.sideActionPanelEl.innerHTML = "";
  if (!isGameFinished) {
    if (resetPhase === "selecting_card") {
      const isTarget = !resetTargetPlayer || viewerName === resetTargetPlayer;
      const hint = document.createElement("div");
      hint.className = "side-sub-hint";
      hint.style.color = "#fde68a";
      hint.textContent = isTarget ? "手札を1枚選択" : `${resetTargetPlayer}が選択中`;
      els.sideActionPanelEl.appendChild(hint);

      if (isTarget) {
        const confirmBtn = document.createElement("button");
        confirmBtn.type = "button";
        confirmBtn.textContent = "決定（自動配置）";
        confirmBtn.disabled = !selectedResetCardUid;
        confirmBtn.style.background = selectedResetCardUid ? "#15803d" : "#334155";
        confirmBtn.style.borderColor = selectedResetCardUid ? "#4ade80" : "#475569";
        confirmBtn.addEventListener("click", callbacks.onConfirmResetCard);

        const clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.textContent = "選択解除";
        clearBtn.disabled = !selectedResetCardUid;
        clearBtn.style.background = "#1e293b";
        clearBtn.style.borderColor = "#64748b";
        clearBtn.addEventListener("click", callbacks.onClearResetCard);

        els.sideActionPanelEl.appendChild(confirmBtn);
        els.sideActionPanelEl.appendChild(clearBtn);
      }
    } else if (canAct) {
      const isBlackFinishOnPending =
        pendingPlacement && myHand.length === 1 && hasBlackEdge(pendingPlacement.card);

      if (selectedHandCard && !pendingPlacement) {
        const rotRow = document.createElement("div");
        rotRow.className = "side-rot-row";

        const leftBtn = document.createElement("button");
        leftBtn.type = "button";
        leftBtn.textContent = "左回転";
        leftBtn.style.background = "#1e293b";
        leftBtn.style.borderColor = "#94a3b8";
        leftBtn.addEventListener("click", () => callbacks.onRotateSelected(-1));

        const rightBtn = document.createElement("button");
        rightBtn.type = "button";
        rightBtn.textContent = "右回転";
        rightBtn.style.background = "#1e293b";
        rightBtn.style.borderColor = "#94a3b8";
        rightBtn.addEventListener("click", () => callbacks.onRotateSelected(1));

        rotRow.appendChild(leftBtn);
        rotRow.appendChild(rightBtn);
        els.sideActionPanelEl.appendChild(rotRow);

        const placeBtn = document.createElement("button");
        placeBtn.type = "button";
        placeBtn.textContent = "配置";
        placeBtn.style.background = "#059669";
        placeBtn.style.borderColor = "#34d399";
        placeBtn.addEventListener("click", callbacks.onPlaceSelected);
        els.sideActionPanelEl.appendChild(placeBtn);

        const unselectBtn = document.createElement("button");
        unselectBtn.type = "button";
        unselectBtn.textContent = "選択解除";
        unselectBtn.style.background = "#334155";
        unselectBtn.style.borderColor = "#64748b";
        unselectBtn.addEventListener("click", callbacks.onUnselectCard);
        els.sideActionPanelEl.appendChild(unselectBtn);
      }

      const mainBtn = document.createElement("button");
      mainBtn.type = "button";
      if (pendingPenaltyCount > 0) {
        mainBtn.textContent = `ペナルティドロー (${pendingPenaltyCount})`;
        mainBtn.disabled = deckCount <= 0 || Boolean(pendingPlacement);
        mainBtn.style.background = deckCount > 0 && !pendingPlacement ? "#be123c" : "#334155";
        mainBtn.style.borderColor = deckCount > 0 && !pendingPlacement ? "#fb7185" : "#475569";
        mainBtn.addEventListener("click", callbacks.onPenaltyDraw);
        els.sideActionPanelEl.appendChild(mainBtn);

        const pHint = document.createElement("div");
        pHint.className = "side-sub-hint";
        pHint.textContent = "数字カードを出すか受取る";
        els.sideActionPanelEl.appendChild(pHint);
      } else if (!hasDrawnThisTurn) {
        mainBtn.textContent = `ドロー (${deckCount})`;
        const canDrawNow = deckCount > 0 && (!pendingPlacement || isBlackFinishOnPending);
        mainBtn.disabled = !canDrawNow;
        mainBtn.style.background = canDrawNow ? "#0284c7" : "#334155";
        mainBtn.style.borderColor = canDrawNow ? "#38bdf8" : "#475569";
        mainBtn.addEventListener("click", callbacks.onDrawCard);
        els.sideActionPanelEl.appendChild(mainBtn);

        if (isBlackFinishOnPending) {
          const bHint = document.createElement("div");
          bHint.className = "side-sub-hint";
          bHint.style.color = "#fde68a";
          bHint.textContent = "ドローして手札を増やせます";
          els.sideActionPanelEl.appendChild(bHint);
        }
      } else {
        mainBtn.textContent = "パス";
        mainBtn.disabled = Boolean(pendingPlacement);
        mainBtn.style.background = !pendingPlacement ? "#d97706" : "#334155";
        mainBtn.style.borderColor = !pendingPlacement ? "#fbbf24" : "#475569";
        mainBtn.addEventListener("click", callbacks.onPassTurn);
        els.sideActionPanelEl.appendChild(mainBtn);
      }
    }
  }

  // 下部手札バー
  els.handLabelEl.textContent = canAct
    ? `${viewerName}（あなたの番・手札 ${myHand.length}枚 / タップまたはドラッグ）`
    : `${viewerName}（手札 ${myHand.length}枚 / 現在の手番: ${activePlayerName}）`;

  els.handViewportEl.innerHTML = "";
  const dragUid = dragState && dragState.isDragging ? dragState.card.uid : null;
  const pendingUid = pendingPlacement ? pendingPlacement.card.uid : null;
  const selectedUid =
    resetPhase === "selecting_card"
      ? selectedResetCardUid
      : selectedHandCard
        ? selectedHandCard.uid
        : null;

  myHand.forEach((card) => {
    const tile = document.createElement("div");
    tile.className = "game-card-tile hand-card";

    if (selectedUid && card.uid === selectedUid) {
      tile.classList.add("selected-card");
    }
    if (card.uid === dragUid || card.uid === pendingUid) {
      tile.classList.add("hidden-in-hand");
    }

    const rot =
      selectedHandCard && selectedHandCard.uid === card.uid ? selectedHandCard.rotation || 0 : card.rotation || 0;
    tile.appendChild(createCardSvgElement(card, rot));
    tile.addEventListener("pointerdown", (e) => callbacks.onHandCardPointerDown(e, card), { passive: false });
    els.handViewportEl.appendChild(tile);
  });
}