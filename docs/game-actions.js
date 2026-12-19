import { cellKey, hasAnyPhysicalConnectionSpot, hasBlackEdge } from "./game-rules.js";

export function createGameActions(ctx) {
  function finalizeOnDeckEmpty(reasonText) {
    const s = ctx.getState();
    if (s.isGameFinished) return;
    const players = ctx.getAllPlayers();
    const alive = players.filter((p) => !ctx.isDisconnected(p) && !s.finishedOrder.includes(p));
    const sorted = [...alive].sort(
      (a, b) => (s.handsByPlayer[a]?.length || 0) - (s.handsByPlayer[b]?.length || 0) || players.indexOf(a) - players.indexOf(b)
    );
    s.finishedOrder = [...s.finishedOrder.filter((p) => !ctx.isDisconnected(p)), ...sorted];
    s.rankings = ctx.buildRankings(s.finishedOrder, []);
    s.isGameFinished = true;
    s.finishReason = reasonText;
    s.resetPhase = "none";
    s.pendingPlacement = null;
    s.selectedHandCard = null;
    ctx.clearResetTimer();
  }

  function finishIfSoloRemaining(viewer) {
    const s = ctx.getState();
    if (!s.finishedOrder.includes(viewer)) s.finishedOrder.push(viewer);
    ctx.releaseDisconnectIfFinished();
    const alive = ctx.getAllPlayers().filter((p) => !s.finishedOrder.includes(p) && !ctx.isDisconnected(p));
    if (alive.length <= 1) {
      s.rankings = ctx.buildRankings(s.finishedOrder, alive);
      s.isGameFinished = true;
      s.finishReason = "順位が確定しました（勝ち抜け者は順位維持・退出者は最下位）。";
    } else {
      s.rankings = ctx.buildRankings(s.finishedOrder, []);
    }
    ctx.syncAndRender();
  }

  function performPassForPlayer(targetName) {
    const s = ctx.getState();
    const players = ctx.getAllPlayers();
    const activeCount = Math.max(1, players.filter((n) => !s.finishedOrder.includes(n) && !ctx.isDisconnected(n)).length);
    if (s.consecutivePassCount === 0 || !s.firstPassPlayerName || ctx.isDisconnected(s.firstPassPlayerName)) {
      s.firstPassPlayerName = targetName;
    }
    s.consecutivePassCount += 1;

    if (s.consecutivePassCount >= activeCount) {
      const firstIdx = players.indexOf(s.firstPassPlayerName);
      s.boardCells = {};
      s.lastPlacedCell = null;
      ctx.resetBoardView();
      const drewLast = s.sharedDeck.length === 1;
      if (s.sharedDeck.length > 0) {
        s.boardCells[cellKey(0, 0)] = { gx: 0, gy: 0, card: { ...s.sharedDeck.shift(), rotation: 0 } };
        s.lastPlacedCell = { gx: 0, gy: 0 };
      }
      s.currentTurnIndex =
        firstIdx >= 0 && !ctx.isDisconnected(players[firstIdx]) && !s.finishedOrder.includes(players[firstIdx])
          ? firstIdx
          : ctx.findNextAliveIndex(s.currentTurnIndex);
      s.consecutivePassCount = 0;
      s.firstPassPlayerName = null;
      s.hasDrawnThisTurn = false;
      s.pendingPenaltyCount = 0;
      s.boardResetNotice = `パスが1周したため盤面をリセットしました。${players[s.currentTurnIndex]} から置いてください。`;
      if (drewLast) finalizeOnDeckEmpty("最後の山札が引かれたため、手札が少ない順に順位を決定しました。");
      ctx.syncAndRender();
      return;
    }
    s.boardResetNotice = "";
    ctx.advanceTurn(0);
  }

  function confirmPendingPlacement() {
    const s = ctx.getState();
    if (!s.pendingPlacement?.isValidConnection || !ctx.isMyTurn() || s.resetPhase !== "none") return;
    const viewer = ctx.getViewerName();
    const hand = ctx.getViewerHand();
    const { gx, gy, card, rotation } = s.pendingPlacement;

    if (hand.length === 1 && hasBlackEdge(card)) {
      s.pendingPlacement.isValidConnection = false;
      s.pendingPlacement.reason = "スペシャルを含むカードではあがれません";
      ctx.requestRender();
      return;
    }

    s.handsByPlayer[viewer] = hand.filter((c) => c.uid !== card.uid);
    s.boardCells[cellKey(gx, gy)] = { gx, gy, card: { ...card, rotation } };
    s.lastConnectorName = viewer;
    s.lastPlacedCell = { gx, gy };
    s.consecutivePassCount = 0;
    s.firstPassPlayerName = null;
    s.pendingPlacement = null;
    s.selectedHandCard = null;

    if (s.handsByPlayer[viewer].length === 0) {
      s.boardResetNotice = `${viewer} が ${s.finishedOrder.length + 1}位で勝ち抜けました！`;
      finishIfSoloRemaining(viewer);
      return;
    }

    if (!hasAnyPhysicalConnectionSpot(s.boardCells, s.sharedDeck, s.handsByPlayer)) {
      const idx = ctx.getAllPlayers().indexOf(viewer);
      if (idx >= 0) s.currentTurnIndex = idx;
      s.resetPhase = "waiting_2s";
      s.resetTargetPlayer = viewer;
      s.selectedResetCardUid = null;
      s.boardResetNotice = "繋がる場所がなくなりました。2秒後にカード選択へ進みます...";
      ctx.syncAndRender();
      ctx.scheduleResetSelect(viewer);
      return;
    }

    s.boardResetNotice = "";
    ctx.advanceTurn(card.num > 0 ? s.pendingPenaltyCount + card.num : 0);
  }

  return { finalizeOnDeckEmpty, finishIfSoloRemaining, performPassForPlayer, confirmPendingPlacement };
}