import { COLOR_MAP, isFfsCard, rotateCardCode } from "./card.js";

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
    { code: top, line: { x1: center, y1: 14, x2: center, y2: center - hubRadius }, rect: { x: center - 12, y: 2, width: 24, height: 12 }, text: { x: center, y: 11 } },
    { code: right, line: { x1: center + hubRadius, y1: center, x2: 86, y2: center }, rect: { x: 86, y: center - 12, width: 12, height: 24 }, text: { x: 92, y: center + 4 } },
    { code: bottom, line: { x1: center, y1: center + hubRadius, x2: center, y2: 86 }, rect: { x: center - 12, y: 86, width: 24, height: 12 }, text: { x: center, y: 95 } },
    { code: left, line: { x1: 14, y1: center, x2: center - hubRadius, y2: center }, rect: { x: 2, y: center - 12, width: 12, height: 24 }, text: { x: 8, y: center + 4 } }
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

  if (isFfsCard({ raw: baseCode })) {
    const ffsLabel = document.createElementNS(svgNS, "text");
    ffsLabel.setAttribute("x", "5");
    ffsLabel.setAttribute("y", "17.5");
    ffsLabel.setAttribute("fill", "#111111");
    ffsLabel.setAttribute("font-size", "15");
    ffsLabel.setAttribute("font-weight", "bold");
    ffsLabel.textContent = "FFS";
    svg.appendChild(ffsLabel);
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