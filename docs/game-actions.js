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
    const finishedOrder = [...s.finishedOrder.filter((p) => !ctx.isDisconnected(p)), ...sorted];
    ctx.setState({
      finishedOrder,
      rankings: ctx.buildRankings(finishedOrder, []),
      isGameFinished: true,
      finishReason: reasonText,
      resetPhase: "none",
      pendingPlacement: null,
      selectedHandCard: null
    });
    ctx.clearResetTimer();
  }

  function finishIfSoloRemaining(viewer, finishedOrder) {
    ctx.releaseDisconnectIfFinished();
    const alive = ctx.getAllPlayers().filter((p) => !finishedOrder.includes(p) && !ctx.isDisconnected(p));
    if (alive.length <= 1) {
      ctx.setState({
        finishedOrder,
        rankings: ctx.buildRankings(finishedOrder, alive),
        isGameFinished: true,
        finishReason: "順位が確定しました（勝ち抜け者は順位維持・退出者は最下位）。",
        resetPhase: "none",
        pendingPlacement: null,
        selectedHandCard: null
      });
    } else {
      ctx.setState({
        finishedOrder,
        rankings: ctx.buildRankings(finishedOrder, []),
        resetPhase: "none",
        pendingPlacement: null,
        selectedHandCard: null
      });
    }
  }

  function performPassForPlayer(targetName) {
    const s = ctx.getState();
    const players = ctx.getAllPlayers();
    const activeCount = Math.max(1, players.filter((n) => !s.finishedOrder.includes(n) && !ctx.isDisconnected(n)).length);
    const firstPassPlayerName =
      s.consecutivePassCount === 0 || !s.firstPassPlayerName || ctx.isDisconnected(s.firstPassPlayerName)
        ? targetName
        : s.firstPassPlayerName;
    const consecutivePassCount = s.consecutivePassCount + 1;

    if (consecutivePassCount >= activeCount) {
      const nextDeck = [...s.sharedDeck];
      const drewLast = nextDeck.length === 1;
      const boardCells = {};
      let lastPlacedCell = null;
      if (nextDeck.length > 0) {
        boardCells[cellKey(0, 0)] = { gx: 0, gy: 0, card: { ...nextDeck.shift(), rotation: 0 } };
        lastPlacedCell = { gx: 0, gy: 0 };
      }
      const firstIdx = players.indexOf(firstPassPlayerName);
      const currentTurnIndex =
        firstIdx >= 0 && !ctx.isDisconnected(players[firstIdx]) && !s.finishedOrder.includes(players[firstIdx])
          ? firstIdx
          : ctx.findNextAliveIndex(s.currentTurnIndex);
      ctx.resetBoardView();
      ctx.setState({
        sharedDeck: nextDeck,
        boardCells,
        lastPlacedCell,
        currentTurnIndex,
        consecutivePassCount: 0,
        firstPassPlayerName: null,
        hasDrawnThisTurn: false,
        pendingPenaltyCount: 0,
        pendingPlacement: null,
        selectedHandCard: null,
        boardResetNotice: `パスが1周したため盤面をリセットしました。${players[currentTurnIndex]} から置いてください。`
      });
      if (drewLast) finalizeOnDeckEmpty("最後の山札が引かれたため、手札が少ない順に順位を決定しました。");
      ctx.syncAndRender();
      return;
    }

    ctx.setState({ consecutivePassCount, firstPassPlayerName, boardResetNotice: "" });
    ctx.advanceTurn(0);
  }

  function confirmPendingPlacement() {
    const s = ctx.getState();
    if (!s.pendingPlacement?.isValidConnection || !ctx.isMyTurn() || s.resetPhase !== "none") return;
    const viewer = ctx.getViewerName();
    const hand = ctx.getViewerHand();
    const { gx, gy, card, rotation } = s.pendingPlacement;

    const nextHand = hand.filter((c) => c.uid !== card.uid);
    let nextDeck = [...s.sharedDeck];
    let handsByPlayer = { ...s.handsByPlayer, [viewer]: nextHand };
    let boardCells = { ...s.boardCells, [cellKey(gx, gy)]: { gx, gy, card: { ...card, rotation } } };

    ctx.setState({
      handsByPlayer,
      boardCells,
      lastConnectorName: viewer,
      lastPlacedCell: { gx, gy },
      consecutivePassCount: 0,
      firstPassPlayerName: null,
      pendingPlacement: null,
      selectedHandCard: null
    });

    const isClosedBoard = !hasAnyPhysicalConnectionSpot(boardCells, nextDeck, handsByPlayer);

    if (nextHand.length === 0 && hasBlackEdge(card) && !isClosedBoard) {
      ctx.setState({
        handsByPlayer: s.handsByPlayer,
        boardCells: s.boardCells,
        lastConnectorName: s.lastConnectorName,
        lastPlacedCell: s.lastPlacedCell,
        consecutivePassCount: s.consecutivePassCount,
        firstPassPlayerName: s.firstPassPlayerName,
        pendingPlacement: {
          ...s.pendingPlacement,
          isValidConnection: false,
          reason: "スペシャルを含むカードではあがれません"
        }
      });
      ctx.requestRender();
      return;
    }

    if (nextHand.length === 0) {
      const finishedOrder = s.finishedOrder.includes(viewer) ? [...s.finishedOrder] : [...s.finishedOrder, viewer];

      if (isClosedBoard) {
        ctx.setState({
          finishedOrder,
          resetPhase: "none",
          pendingPlacement: null,
          selectedHandCard: null,
          boardResetNotice: `${viewer} が閉じ切って ${finishedOrder.length}位で勝ち抜けました！`
        });
        finishIfSoloRemaining(viewer, finishedOrder);
        ctx.syncAndRender();
        if (ctx.getState().isGameFinished) return;

        if (nextDeck.length === 0) {
          finalizeOnDeckEmpty("閉じ切った状態で山札もないため、手札が少ない順に順位を決定しました。");
          ctx.syncAndRender();
          return;
        }

        const drawnCard = nextDeck.shift();
        boardCells = {
          [cellKey(0, 0)]: { gx: 0, gy: 0, card: { ...drawnCard, rotation: 0 } }
        };
        ctx.resetBoardView();
        ctx.setState({
          sharedDeck: nextDeck,
          boardCells,
          lastPlacedCell: { gx: 0, gy: 0 },
          hasDrawnThisTurn: false,
          pendingPenaltyCount: 0,
          boardResetNotice: `${viewer} が勝ち抜けて馬を流し、山札から1枚引いて場に出しました。`
        });
        ctx.advanceTurn(0);
        return;
      }

      ctx.setState({
        finishedOrder,
        resetPhase: "none",
        pendingPlacement: null,
        selectedHandCard: null,
        boardResetNotice: `${viewer} が ${finishedOrder.length}位で勝ち抜けました！`
      });
      finishIfSoloRemaining(viewer, finishedOrder);
      ctx.syncAndRender();
      if (!ctx.getState().isGameFinished) {
        ctx.advanceTurn(0);
      }
      return;
    }

    if (isClosedBoard) {
      const idx = ctx.getAllPlayers().indexOf(viewer);
      ctx.setState({
        currentTurnIndex: idx >= 0 ? idx : s.currentTurnIndex,
        resetPhase: "waiting_2s",
        resetTargetPlayer: viewer,
        selectedResetCardUid: null,
        pendingPlacement: null,
        selectedHandCard: null,
        boardResetNotice: "繋がる場所がなくなりました。2秒後にカード選択へ進みます..."
      });
      ctx.syncAndRender();
      ctx.scheduleResetSelect(viewer);
      return;
    }

    ctx.setState({ boardResetNotice: "" });
    ctx.advanceTurn(card.num > 0 ? s.pendingPenaltyCount + card.num : 0);
  }

  return { finalizeOnDeckEmpty, finishIfSoloRemaining, performPassForPlayer, confirmPendingPlacement };
}

