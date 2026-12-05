import { COLOR_MAP, rotateCardCode } from "./card.js";

export const HAND_CARD_SIZE = 74;
export const HAND_CARD_GAP = 12;
export const TOUCH_DRAG_LIFT_Y = 44;

export function getCanvasBoardMetrics(canvas, panX = 0, panY = 0, scale = 1) {
  const width = canvas.width;
  const height = canvas.height;
  const baseTileSize = 56;
  const baseGap = 4;
  const tileSize = baseTileSize * scale;
  const gap = baseGap * scale;
  const step = tileSize + gap;

  const boardRect = {
    x: 166,
    y: 120,
    w: width - 324,
    h: 196
  };

  const originX = boardRect.x + boardRect.w / 2 - tileSize / 2 + panX;
  const originY = boardRect.y + boardRect.h / 2 - tileSize / 2 + panY;

  return {
    width,
    height,
    tileSize,
    gap,
    step,
    scale,
    boardRect,
    originX,
    originY
  };
}

export function getHandViewportRect(canvas) {
  const sideMargin = 62;
  const y = canvas.height - HAND_CARD_SIZE - 12;
  return {
    x: sideMargin,
    y,
    w: canvas.width - sideMargin * 2,
    h: HAND_CARD_SIZE + 4
  };
}

export function getHandScrollControlRects(canvas) {
  const viewport = getHandViewportRect(canvas);
  const btnW = 36;
  const btnH = HAND_CARD_SIZE;
  return {
    leftBtn: {
      x: viewport.x - btnW - 6,
      y: viewport.y,
      w: btnW,
      h: btnH
    },
    rightBtn: {
      x: viewport.x + viewport.w + 6,
      y: viewport.y,
      w: btnW,
      h: btnH
    }
  };
}

export function getHandCardRects(canvas, count, scrollX = 0) {
  if (count <= 0) return [];
  const viewport = getHandViewportRect(canvas);
  const totalWidth = count * HAND_CARD_SIZE + (count - 1) * HAND_CARD_GAP;
  const baseStartX =
    totalWidth <= viewport.w
      ? viewport.x + Math.floor((viewport.w - totalWidth) / 2)
      : viewport.x;

  const rects = [];
  for (let i = 0; i < count; i++) {
    const rawX = baseStartX + i * (HAND_CARD_SIZE + HAND_CARD_GAP) - scrollX;
    rects.push({
      x: rawX,
      y: viewport.y,
      w: HAND_CARD_SIZE,
      h: HAND_CARD_SIZE
    });
  }
  return rects;
}

function drawCardFace(ctx, card, x, y, size, rotationOverride = null, alpha = 1) {
  const baseCode = card && Array.isArray(card.raw) ? card.raw : [0, 0, 0, 0, 0];
  const turns =
    rotationOverride !== null && rotationOverride !== undefined
      ? rotationOverride
      : card && typeof card.rotation === "number"
        ? card.rotation
        : 0;
  const [num, top, right, bottom, left] = rotateCardCode(baseCode, turns);

  const scale = size / 100;
  const center = 50;
  const hubRadius = 15;

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(x, y);
  ctx.scale(scale, scale);

  ctx.fillStyle = "#ffffff";
  ctx.strokeStyle = "#222222";
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.roundRect(0, 0, 100, 100, 8);
  ctx.fill();
  ctx.stroke();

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

    ctx.strokeStyle = "#222222";
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(cfg.line.x1, cfg.line.y1);
    ctx.lineTo(cfg.line.x2, cfg.line.y2);
    ctx.stroke();

    ctx.fillStyle = colorInfo.fill;
    ctx.strokeStyle = "#222222";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(cfg.rect.x, cfg.rect.y, cfg.rect.width, cfg.rect.height, 2);
    ctx.fill();
    ctx.stroke();

    if (colorInfo.label) {
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 9px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      ctx.fillText(colorInfo.label, cfg.text.x, cfg.text.y);
    }
  }

  ctx.fillStyle = "#ffffff";
  ctx.strokeStyle = "#222222";
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(center, center, hubRadius, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  if (num > 0) {
    ctx.fillStyle = "#111111";
    ctx.font = "bold 16px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(String(num), center, center + 5.5);
  }

  ctx.restore();
}

function drawCardBack(ctx, x, y, w, h) {
  ctx.save();
  ctx.fillStyle = "#1e293b";
  ctx.strokeStyle = "#94a3b8";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 5);
  ctx.fill();
  ctx.stroke();

  ctx.strokeStyle = "#475569";
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 4, y + 4, w - 8, h - 8);
  ctx.restore();
}

function getOtherPlayerSlotPositions(canvasWidth, maxPlayers, otherCount) {
  const boxW = 190;
  const boxH = 82;
  const marginX = 28;
  const topY = 20;

  if (maxPlayers === 4 || otherCount >= 3) {
    const centerX = Math.floor((canvasWidth - boxW) / 2);
    const rightX = canvasWidth - marginX - boxW;
    return [
      { x: marginX, y: topY, w: boxW, h: boxH },
      { x: centerX, y: topY, w: boxW, h: boxH },
      { x: rightX, y: topY, w: boxW, h: boxH }
    ].slice(0, otherCount);
  }

  if (otherCount === 1) {
    return [{ x: marginX, y: topY, w: boxW, h: boxH }];
  }

  return [
    { x: marginX, y: topY, w: boxW, h: boxH },
    { x: canvasWidth - marginX - boxW, y: topY, w: boxW, h: boxH }
  ].slice(0, otherCount);
}

function drawOtherPlayers(ctx, canvasWidth, maxPlayers, otherPlayers) {
  const slots = getOtherPlayerSlotPositions(canvasWidth, maxPlayers, otherPlayers.length);

  otherPlayers.forEach((player, idx) => {
    const slot = slots[idx];
    if (!slot) return;

    ctx.save();
    ctx.fillStyle = "rgba(30, 41, 59, 0.9)";
    ctx.strokeStyle = "#475569";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(slot.x, slot.y, slot.w, slot.h, 8);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 12px system-ui, sans-serif";
    ctx.textAlign = "left";
    const rankSuffix =
      typeof player.rankIndex === "number" && player.rankIndex >= 0
        ? ` [${player.rankIndex + 1}位]`
        : "";
    ctx.fillText(`${player.name}${rankSuffix}（${player.cardCount}枚）`, slot.x + 10, slot.y + 18);

    const miniW = 18;
    const miniH = 26;
    const gap = 4;
    const visibleBacks = Math.min(player.cardCount, 7);
    const totalBacksW = visibleBacks * miniW + Math.max(0, visibleBacks - 1) * gap;
    const startX = slot.x + Math.floor((slot.w - totalBacksW) / 2);
    const backY = slot.y + 28;

    for (let i = 0; i < visibleBacks; i++) {
      drawCardBack(ctx, startX + i * (miniW + gap), backY, miniW, miniH);
    }

    if (player.cardCount > 7) {
      ctx.fillStyle = "#cbd5e1";
      ctx.font = "bold 11px system-ui, sans-serif";
      ctx.fillText(`+${player.cardCount - 7}`, startX + totalBacksW + 6, backY + 17);
    }

    ctx.restore();
  });
}

function drawActionButton(ctx, rect, label, opts = {}) {
  const { disabled = false, bg = "#1e293b", fg = "#f8fafc", border = "#64748b", fontSize = 12 } = opts;

  ctx.save();
  ctx.globalAlpha = disabled ? 0.42 : 1;
  ctx.fillStyle = bg;
  ctx.strokeStyle = border;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(rect.x, rect.y, rect.w, rect.h, 7);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = fg;
  ctx.font = `bold ${fontSize}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, rect.x + rect.w / 2, rect.y + rect.h / 2 + 0.5);
  ctx.restore();
}

function drawBoardGrid(ctx, metrics, validSpotKeys = new Set()) {
  const { boardRect, tileSize, step, originX, originY } = metrics;
  const minGx = Math.floor((boardRect.x - originX) / step) - 1;
  const maxGx = Math.ceil((boardRect.x + boardRect.w - originX) / step) + 1;
  const minGy = Math.floor((boardRect.y - originY) / step) - 1;
  const maxGy = Math.ceil((boardRect.y + boardRect.h - originY) / step) + 1;

  ctx.save();
  for (let gx = minGx; gx <= maxGx; gx++) {
    for (let gy = minGy; gy <= maxGy; gy++) {
      const x = originX + gx * step;
      const y = originY + gy * step;
      const key = `${gx},${gy}`;
      if (validSpotKeys && validSpotKeys.has(key)) {
        ctx.fillStyle = "rgba(74, 222, 128, 0.14)";
        ctx.strokeStyle = "rgba(74, 222, 128, 0.72)";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.roundRect(x + 1, y + 1, tileSize - 2, tileSize - 2, 5);
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
        ctx.lineWidth = 1;
        ctx.strokeRect(x, y, tileSize, tileSize);
      }
    }
  }
  ctx.restore();
}

function drawOffscreenPlacedIndicator(ctx, metrics, lastPlacedCell) {
  if (!lastPlacedCell) return;

  const { boardRect, tileSize, step, originX, originY } = metrics;
  const cardLeft = originX + lastPlacedCell.gx * step;
  const cardTop = originY + lastPlacedCell.gy * step;
  const cardRight = cardLeft + tileSize;
  const cardBottom = cardTop + tileSize;

  const isOffLeft = cardRight < boardRect.x;
  const isOffRight = cardLeft > boardRect.x + boardRect.w;
  const isOffTop = cardBottom < boardRect.y;
  const isOffBottom = cardTop > boardRect.y + boardRect.h;

  if (!isOffLeft && !isOffRight && !isOffTop && !isOffBottom) {
    return;
  }

  const cardCenterX = cardLeft + tileSize / 2;
  const cardCenterY = cardTop + tileSize / 2;

  const pad = 12;
  const triSize = 11;

  let tipX = Math.max(boardRect.x + pad, Math.min(boardRect.x + boardRect.w - pad, cardCenterX));
  let tipY = Math.max(boardRect.y + pad, Math.min(boardRect.y + boardRect.h - pad, cardCenterY));

  let angle = 0;
  if (isOffLeft && !isOffTop && !isOffBottom) {
    tipX = boardRect.x + pad;
    tipY = Math.max(boardRect.y + pad + 8, Math.min(boardRect.y + boardRect.h - pad - 8, cardCenterY));
    angle = Math.PI;
  } else if (isOffRight && !isOffTop && !isOffBottom) {
    tipX = boardRect.x + boardRect.w - pad;
    tipY = Math.max(boardRect.y + pad + 8, Math.min(boardRect.y + boardRect.h - pad - 8, cardCenterY));
    angle = 0;
  } else if (isOffTop && !isOffLeft && !isOffRight) {
    tipX = Math.max(boardRect.x + pad + 8, Math.min(boardRect.x + boardRect.w - pad - 8, cardCenterX));
    tipY = boardRect.y + pad;
    angle = -Math.PI / 2;
  } else if (isOffBottom && !isOffLeft && !isOffRight) {
    tipX = Math.max(boardRect.x + pad + 8, Math.min(boardRect.x + boardRect.w - pad - 8, cardCenterX));
    tipY = boardRect.y + boardRect.h - pad;
    angle = Math.PI / 2;
  } else {
    tipX = isOffLeft ? boardRect.x + pad : isOffRight ? boardRect.x + boardRect.w - pad : tipX;
    tipY = isOffTop ? boardRect.y + pad : isOffBottom ? boardRect.y + boardRect.h - pad : tipY;
    angle = Math.atan2(cardCenterY - tipY, cardCenterX - tipX);
  }

  ctx.save();
  ctx.translate(tipX, tipY);
  ctx.rotate(angle);

  ctx.fillStyle = "#ef4444";
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(triSize, 0);
  ctx.lineTo(-triSize * 0.85, -triSize * 0.85);
  ctx.lineTo(-triSize * 0.85, triSize * 0.85);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.restore();
}

function drawRankingOverlay(ctx, boardRect, rankings, finishReason) {
  ctx.save();
  ctx.fillStyle = "rgba(15, 23, 42, 0.88)";
  ctx.fillRect(boardRect.x, boardRect.y, boardRect.w, boardRect.h);

  ctx.fillStyle = "#facc15";
  ctx.font = "bold 16px system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("順位確定", boardRect.x + boardRect.w / 2, boardRect.y + 28);

  if (finishReason) {
    ctx.fillStyle = "#cbd5e1";
    ctx.font = "11px system-ui, sans-serif";
    ctx.fillText(finishReason, boardRect.x + boardRect.w / 2, boardRect.y + 46);
  }

  rankings.forEach((item, idx) => {
    const rowY = boardRect.y + 68 + idx * 24;
    if (rowY > boardRect.y + boardRect.h - 10) return;
    ctx.fillStyle = idx === 0 ? "#fde047" : "#f8fafc";
    ctx.font = idx === 0 ? "bold 13px system-ui, sans-serif" : "12px system-ui, sans-serif";
    ctx.fillText(
      `${item.rank}位: ${item.name}（残り手札 ${item.cardCount}枚）`,
      boardRect.x + boardRect.w / 2,
      rowY
    );
  });

  ctx.restore();
}

function drawResetCardSelectionPanel(ctx, metrics, resetTargetPlayer, selectedResetCardUid, playerName) {
  const isTarget = !resetTargetPlayer || playerName === resetTargetPlayer;
  const btnW = 140;
  const btnH = 38;
  const btnX = metrics.boardRect.x + metrics.boardRect.w + 10;
  const btnY = Math.floor(metrics.boardRect.y + (metrics.boardRect.h - (btnH * 2 + 8)) / 2);

  const confirmRect = { x: btnX, y: btnY, w: btnW, h: btnH };
  const clearRect = { x: btnX, y: btnY + btnH + 8, w: btnW, h: btnH };

  ctx.save();
  ctx.fillStyle = "#fde68a";
  ctx.font = "bold 11px system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText(isTarget ? "手札を1枚選択" : `${resetTargetPlayer}が選択中`, btnX + btnW / 2, btnY - 12);
  ctx.restore();

  if (!isTarget) {
    return {};
  }

  const canConfirm = Boolean(selectedResetCardUid);
  drawActionButton(ctx, confirmRect, "決定（自動配置）", {
    disabled: !canConfirm,
    bg: canConfirm ? "#15803d" : "#334155",
    fg: "#ffffff",
    border: canConfirm ? "#4ade80" : "#475569",
    fontSize: 11
  });

  drawActionButton(ctx, clearRect, "選択解除", {
    disabled: !canConfirm,
    bg: "#1e293b",
    fg: "#f8fafc",
    border: "#64748b",
    fontSize: 11
  });

  return {
    confirmResetCard: confirmRect,
    clearResetCard: clearRect
  };
}

function drawTurnSideButton(
  ctx,
  metrics,
  canAct,
  hasDrawnThisTurn,
  pendingPenaltyCount,
  deckCount,
  isPending,
  selectedHandCard
) {
  if (!canAct) return {};

  const btnW = 140;
  const btnX = metrics.boardRect.x + metrics.boardRect.w + 10;
  const rects = {};

  if (selectedHandCard && !isPending) {
    const rotW = 67;
    const rotH = 32;
    const placeH = 38;
    const gap = 6;
    const startY = metrics.boardRect.y + 10;

    rects.rotateLeftSelected = { x: btnX, y: startY, w: rotW, h: rotH };
    rects.rotateRightSelected = { x: btnX + rotW + gap, y: startY, w: rotW, h: rotH };
    rects.placeSelected = { x: btnX, y: startY + rotH + gap, w: btnW, h: placeH };
    rects.unselectCard = { x: btnX, y: startY + rotH + gap + placeH + gap, w: btnW, h: 30 };

    drawActionButton(ctx, rects.rotateLeftSelected, "左回転", {
      bg: "#1e293b",
      fg: "#f8fafc",
      border: "#94a3b8",
      fontSize: 11
    });
    drawActionButton(ctx, rects.rotateRightSelected, "右回転", {
      bg: "#1e293b",
      fg: "#f8fafc",
      border: "#94a3b8",
      fontSize: 11
    });
    drawActionButton(ctx, rects.placeSelected, "配置", {
      bg: "#059669",
      fg: "#ffffff",
      border: "#34d399",
      fontSize: 12
    });
    drawActionButton(ctx, rects.unselectCard, "選択解除", {
      bg: "#334155",
      fg: "#e2e8f0",
      border: "#64748b",
      fontSize: 11
    });

    const bottomBtnY = startY + rotH + gap + placeH + gap + 36;
    if (bottomBtnY + 36 <= metrics.boardRect.y + metrics.boardRect.h) {
      if (pendingPenaltyCount > 0) {
        rects.penaltyDraw = { x: btnX, y: bottomBtnY, w: btnW, h: 36 };
        drawActionButton(ctx, rects.penaltyDraw, `ペナルティ(${pendingPenaltyCount})`, {
          disabled: deckCount <= 0,
          bg: deckCount > 0 ? "#be123c" : "#334155",
          fg: "#ffffff",
          border: "#fb7185",
          fontSize: 11
        });
      } else if (!hasDrawnThisTurn) {
        rects.drawCard = { x: btnX, y: bottomBtnY, w: btnW, h: 36 };
        drawActionButton(ctx, rects.drawCard, `ドロー (${deckCount})`, {
          disabled: deckCount <= 0,
          bg: deckCount > 0 ? "#0284c7" : "#334155",
          fg: "#ffffff",
          border: "#38bdf8",
          fontSize: 11
        });
      } else {
        rects.passTurn = { x: btnX, y: bottomBtnY, w: btnW, h: 36 };
        drawActionButton(ctx, rects.passTurn, "パス", {
          bg: "#d97706",
          fg: "#ffffff",
          border: "#fbbf24",
          fontSize: 11
        });
      }
    }

    return rects;
  }

  const btnH = 48;
  const btnY = Math.floor(metrics.boardRect.y + (metrics.boardRect.h - btnH) / 2);
  const rect = { x: btnX, y: btnY, w: btnW, h: btnH };

  if (pendingPenaltyCount > 0) {
    const canPenaltyDraw = deckCount > 0 && !isPending;
    drawActionButton(ctx, rect, `ペナルティドロー (${pendingPenaltyCount})`, {
      disabled: !canPenaltyDraw,
      bg: canPenaltyDraw ? "#be123c" : "#334155",
      fg: "#ffffff",
      border: canPenaltyDraw ? "#fb7185" : "#475569",
      fontSize: 11
    });

    ctx.save();
    ctx.fillStyle = "#fda4af";
    ctx.font = "bold 10px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("数字カードを出すか受取る", btnX + btnW / 2, btnY + btnH + 14);
    ctx.restore();

    return { penaltyDraw: rect };
  }

  if (!hasDrawnThisTurn) {
    const canDraw = deckCount > 0 && !isPending;
    drawActionButton(ctx, rect, `ドロー (${deckCount})`, {
      disabled: !canDraw,
      bg: canDraw ? "#0284c7" : "#334155",
      fg: "#ffffff",
      border: canDraw ? "#38bdf8" : "#475569",
      fontSize: 13
    });
    return { drawCard: rect };
  }

  const canPass = !isPending;
  drawActionButton(ctx, rect, "パス", {
    disabled: !canPass,
    bg: canPass ? "#d97706" : "#334155",
    fg: "#ffffff",
    border: canPass ? "#fbbf24" : "#475569",
    fontSize: 14
  });
  return { passTurn: rect };
}

function drawPendingControls(ctx, canvasWidth, canvasHeight, metrics, pendingPlacement) {
  const cardX = metrics.originX + pendingPlacement.gx * metrics.step;
  const cardY = metrics.originY + pendingPlacement.gy * metrics.step;

  const btnW = 72;
  const btnH = 32;
  const gap = 5;
  const totalW = btnW * 2 + gap;
  const totalH = btnH * 2 + gap;

  let panelX = cardX + metrics.tileSize + 10;
  if (panelX + totalW > metrics.boardRect.x + metrics.boardRect.w - 6) {
    panelX = cardX - totalW - 10;
  }
  if (panelX < metrics.boardRect.x + 6) {
    panelX = Math.max(
      metrics.boardRect.x + 6,
      Math.min(metrics.boardRect.x + metrics.boardRect.w - totalW - 6, cardX + (metrics.tileSize - totalW) / 2)
    );
  }

  let panelY = cardY - 4;
  if (panelY < metrics.boardRect.y + 6) {
    panelY = metrics.boardRect.y + 6;
  }
  if (panelY + totalH + 18 > metrics.boardRect.y + metrics.boardRect.h - 4) {
    panelY = metrics.boardRect.y + metrics.boardRect.h - totalH - 18;
  }

  const rotateRight = { x: panelX, y: panelY, w: btnW, h: btnH };
  const rotateLeft = { x: panelX + btnW + gap, y: panelY, w: btnW, h: btnH };
  const confirm = { x: panelX, y: panelY + btnH + gap, w: btnW, h: btnH };
  const cancel = { x: panelX + btnW + gap, y: panelY + btnH + gap, w: btnW, h: btnH };

  drawActionButton(ctx, rotateRight, "右回転", {
    bg: "#1e293b",
    fg: "#f8fafc",
    border: "#94a3b8",
    fontSize: 12
  });
  drawActionButton(ctx, rotateLeft, "左回転", {
    bg: "#1e293b",
    fg: "#f8fafc",
    border: "#94a3b8",
    fontSize: 12
  });
  drawActionButton(ctx, confirm, "決定", {
    disabled: !pendingPlacement.isValidConnection,
    bg: pendingPlacement.isValidConnection ? "#15803d" : "#334155",
    fg: "#ffffff",
    border: pendingPlacement.isValidConnection ? "#4ade80" : "#475569",
    fontSize: 12
  });
  drawActionButton(ctx, cancel, "戻る", {
    bg: "#7f1d1d",
    fg: "#fef2f2",
    border: "#f87171",
    fontSize: 12
  });

  ctx.save();
  ctx.font = "bold 11px system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.fillStyle = pendingPlacement.isValidConnection ? "#4ade80" : "#fca5a5";
  ctx.fillText(pendingPlacement.reason || "", panelX, panelY + totalH + 13);
  ctx.restore();

  return { rotateRight, rotateLeft, confirm, cancel };
}

function drawMyHandCenterBottom(
  ctx,
  canvas,
  canvasWidth,
  playerName,
  activePlayerName,
  canAct,
  myHand,
  handScrollX,
  dragCardUid,
  pendingCardUid,
  selectedCardUid
) {
  const viewport = getHandViewportRect(canvas);
  const scrollControls = getHandScrollControlRects(canvas);

  ctx.save();
  ctx.fillStyle = "#e2e8f0";
  ctx.font = "bold 12px system-ui, sans-serif";
  ctx.textAlign = "center";
  const turnText = canAct
    ? `${playerName}（あなたの番・手札 ${myHand.length}枚 / タップまたはドラッグ）`
    : `${playerName}（手札 ${myHand.length}枚 / 現在の手番: ${activePlayerName}）`;
  ctx.fillText(turnText, canvasWidth / 2, viewport.y - 8);

  drawActionButton(ctx, scrollControls.leftBtn, "◀", {
    disabled: handScrollX <= 0,
    bg: "#1e293b",
    fg: "#f8fafc",
    border: "#64748b",
    fontSize: 13
  });

  const totalWidth = myHand.length > 0 ? myHand.length * HAND_CARD_SIZE + (myHand.length - 1) * HAND_CARD_GAP : 0;
  const maxScroll = Math.max(0, totalWidth - viewport.w);

  drawActionButton(ctx, scrollControls.rightBtn, "▶", {
    disabled: handScrollX >= maxScroll,
    bg: "#1e293b",
    fg: "#f8fafc",
    border: "#64748b",
    fontSize: 13
  });

  ctx.beginPath();
  ctx.rect(viewport.x, viewport.y - 2, viewport.w, viewport.h + 4);
  ctx.clip();

  const rects = getHandCardRects(canvas, myHand.length, handScrollX);
  myHand.forEach((card, i) => {
    const r = rects[i];
    if (!r) return;
    if (r.x + r.w < viewport.x || r.x > viewport.x + viewport.w) return;
    const isHiddenInHand = card.uid === dragCardUid || card.uid === pendingCardUid;
    drawCardFace(ctx, card, r.x, r.y, r.w, card.rotation || 0, isHiddenInHand ? 0.3 : 1);

    if (selectedCardUid && card.uid === selectedCardUid) {
      ctx.strokeStyle = "#facc15";
      ctx.lineWidth = 3;
      ctx.strokeRect(r.x - 2, r.y - 2, r.w + 4, r.h + 4);
    }
  });

  ctx.restore();
}

export function drawGameFrame(ctx, canvas, state, _timestamp = 0) {
  if (!ctx || !canvas || !state) return;

  const {
    roomCode,
    playerName,
    activePlayerName,
    canAct = true,
    hasDrawnThisTurn = false,
    pendingPenaltyCount = 0,
    lastPlacedCell = null,
    boardResetNotice = "",
    resetPhase = "none",
    resetTargetPlayer = null,
    selectedResetCardUid = null,
    selectedHandCard = null,
    validSpotKeys = new Set(),
    rankings = [],
    isGameFinished = false,
    finishReason = "",
    handScrollX = 0,
    boardPanX = 0,
    boardPanY = 0,
    boardScale = 1,
    maxPlayers,
    deckCount,
    myHand = [],
    otherPlayers = [],
    boardCells = {},
    dragState = null,
    pendingPlacement = null
  } = state;

  const metrics = getCanvasBoardMetrics(canvas, boardPanX, boardPanY, boardScale);
  const { width, height, boardRect, tileSize, originX, originY, step } = metrics;

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, width, height);

  ctx.strokeStyle = "#334155";
  ctx.lineWidth = 2;
  ctx.strokeRect(10, 10, width - 20, height - 20);

  drawOtherPlayers(ctx, width, maxPlayers, otherPlayers);

  ctx.save();
  ctx.textAlign = "center";
  ctx.fillStyle = boardResetNotice ? "#fbbf24" : "#94a3b8";
  ctx.font = boardResetNotice ? "bold 11px system-ui, sans-serif" : "12px system-ui, sans-serif";
  const penaltyInfo = pendingPenaltyCount > 0 ? ` / 累積ペナルティ: ${pendingPenaltyCount}枚` : "";
  const zoomInfo = ` / ズーム: ${Math.round(boardScale * 100)}%`;
  const statusLine = isGameFinished
    ? `Room: ${roomCode}（${maxPlayers}人制） / ゲーム終了`
    : `Room: ${roomCode}（${maxPlayers}人制） / 山札残り: ${deckCount}枚 / 手番: ${activePlayerName}${penaltyInfo}${zoomInfo}`;
  ctx.fillText(boardResetNotice || statusLine, width / 2, 112);
  ctx.restore();

  ctx.save();
  ctx.fillStyle = "#111827";
  ctx.strokeStyle = "#334155";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(boardRect.x, boardRect.y, boardRect.w, boardRect.h, 10);
  ctx.fill();
  ctx.stroke();

  ctx.beginPath();
  ctx.roundRect(boardRect.x + 1, boardRect.y + 1, boardRect.w - 2, boardRect.h - 2, 9);
  ctx.clip();

  drawBoardGrid(ctx, metrics, validSpotKeys);

  if (dragState && dragState.hoverCell) {
    const hx = originX + dragState.hoverCell.gx * step;
    const hy = originY + dragState.hoverCell.gy * step;
    const canDropHere = !dragState.hoverEval || dragState.hoverEval.isValid;
    ctx.fillStyle = canDropHere ? "rgba(56, 189, 248, 0.24)" : "rgba(248, 113, 113, 0.18)";
    ctx.strokeStyle = canDropHere ? "#38bdf8" : "#f87171";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(hx, hy, tileSize, tileSize, 6);
    ctx.fill();
    ctx.stroke();
  }

  Object.values(boardCells).forEach((entry) => {
    const x = originX + entry.gx * step;
    const y = originY + entry.gy * step;
    drawCardFace(ctx, entry.card, x, y, tileSize, entry.card.rotation || 0, 1);
  });

  let buttonRects = {};
  if (pendingPlacement) {
    const px = originX + pendingPlacement.gx * step;
    const py = originY + pendingPlacement.gy * step;
    drawCardFace(
      ctx,
      pendingPlacement.card,
      px,
      py,
      tileSize,
      pendingPlacement.rotation || 0,
      0.92
    );

    ctx.strokeStyle = pendingPlacement.isValidConnection ? "#4ade80" : "#f87171";
    ctx.lineWidth = 2.5;
    ctx.strokeRect(px - 2, py - 2, tileSize + 4, tileSize + 4);

    buttonRects = {
      ...buttonRects,
      ...drawPendingControls(ctx, width, height, metrics, pendingPlacement)
    };
  }

  drawOffscreenPlacedIndicator(ctx, metrics, lastPlacedCell);

  if (isGameFinished) {
    drawRankingOverlay(ctx, boardRect, rankings, finishReason);
  }

  ctx.restore();

  if (!isGameFinished) {
    if (resetPhase === "selecting_card") {
      buttonRects = {
        ...buttonRects,
        ...drawResetCardSelectionPanel(ctx, metrics, resetTargetPlayer, selectedResetCardUid, playerName)
      };
    } else {
      buttonRects = {
        ...buttonRects,
        ...drawTurnSideButton(
          ctx,
          metrics,
          canAct,
          hasDrawnThisTurn,
          pendingPenaltyCount,
          deckCount,
          Boolean(pendingPlacement),
          selectedHandCard
        )
      };
    }
  }

  drawMyHandCenterBottom(
    ctx,
    canvas,
    width,
    playerName,
    activePlayerName,
    canAct,
    myHand,
    handScrollX,
    dragState && dragState.isDragging ? dragState.card.uid : null,
    pendingPlacement ? pendingPlacement.card.uid : null,
    selectedHandCard ? selectedHandCard.uid : null
  );

  if (dragState && dragState.isDragging) {
    const liftY = dragState.pointerType === "touch" ? TOUCH_DRAG_LIFT_Y : 0;
    const drawSize = dragState.pointerType === "touch" ? HAND_CARD_SIZE + 10 : HAND_CARD_SIZE;
    drawCardFace(
      ctx,
      dragState.card,
      dragState.pointerX - drawSize / 2,
      dragState.pointerY - drawSize / 2 - liftY,
      drawSize,
      dragState.card.rotation || 0,
      0.92
    );
  }

  return { buttonRects };
}