export interface ReplayExportStep {
  step: number;
  action: string;
  target: string;
  url: string;
  fromX?: number;
  fromY?: number;
  x?: number;
  y?: number;
  rect?: { x: number; y: number; w: number; h: number };
  viewportW?: number;
  viewportH?: number;
  ms: number;
  tokensEst: number;
  frameDataUrl?: string;
}

export interface ReplayExportRun {
  id: string;
  title: string;
  tokensUsed: number;
  tokensSavedEst: number;
  timeSavedMsEst: number;
  steps: ReplayExportStep[];
}

function cleanHudTarget(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return 'element';
  if (/\{[^}]*\}/.test(s)) return 'page element';
  return s.replace(/^\[data-drishti-ref="(@e\d+)"\]$/i, '$1').slice(0, 48);
}

function loadImg(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/**
 * Renders a replay run (keyframes + animated Bezier cursor flow + click ripples + HUD)
 * onto an offscreen canvas and downloads a playable `.webm` video file.
 */
export async function exportReplayToWebM(run: ReplayExportRun): Promise<void> {
  if (!run?.steps?.length) return;
  const W = 1280;
  const H = 720;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const stream = canvas.captureStream(30);
  const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
    ? 'video/webm;codecs=vp9'
    : 'video/webm';
  const recorder = new MediaRecorder(stream, { mimeType });
  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  const done = new Promise<Blob>((resolve) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: 'video/webm' }));
  });

  recorder.start();
  let lastImg: HTMLImageElement | null = null;
  let prevX = W * 0.5;
  let prevY = H * 0.5;

  for (const st of run.steps) {
    if (st.frameDataUrl) {
      const loaded = await loadImg(st.frameDataUrl);
      if (loaded) lastImg = loaded;
    }
    const vw = st.viewportW || W;
    const vh = st.viewportH || H;
    const tx = st.x !== undefined ? (st.x / vw) * W : prevX;
    const ty = st.y !== undefined ? (st.y / vh) * H : prevY;
    const sx = st.fromX !== undefined ? (st.fromX / vw) * W : prevX;
    const sy = st.fromY !== undefined ? (st.fromY / vh) * H : prevY;
    const cx = (sx + tx) / 2;
    const cy = Math.min(sy, ty) - 60;

    const frames = 30;
    for (let f = 0; f <= frames; f++) {
      const t = f / frames;
      const ease = 1 - Math.pow(1 - t, 3);
      const curX = (1 - ease) * (1 - ease) * sx + 2 * (1 - ease) * ease * cx + ease * ease * tx;
      const curY = (1 - ease) * (1 - ease) * sy + 2 * (1 - ease) * ease * cy + ease * ease * ty;

      ctx.fillStyle = '#060a12';
      ctx.fillRect(0, 0, W, H);
      if (lastImg) {
        ctx.drawImage(lastImg, 0, 0, W, H);
      }

      if (st.rect && st.rect.w > 0 && st.rect.h > 0) {
        const rx = (st.rect.x / vw) * W;
        const ry = (st.rect.y / vh) * H;
        const rw = (st.rect.w / vw) * W;
        const rh = (st.rect.h / vh) * H;
        ctx.strokeStyle = '#22d3ee';
        ctx.lineWidth = 3;
        ctx.fillStyle = 'rgba(34, 211, 238, 0.16)';
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeRect(rx, ry, rw, rh);
      }

      // Bezier trail
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.quadraticCurveTo(cx, cy, curX, curY);
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.8)';
      ctx.lineWidth = 3;
      ctx.stroke();

      // Ripple + cursor dot
      if (t > 0.7) {
        ctx.beginPath();
        ctx.arc(tx, ty, 12 + (t - 0.7) * 45, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(34, 211, 238, ${1 - (t - 0.7) * 3})`;
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(curX, curY, 8, 0, Math.PI * 2);
      ctx.fillStyle = '#22d3ee';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.stroke();

      // HUD bar
      ctx.fillStyle = 'rgba(6, 10, 18, 0.86)';
      ctx.fillRect(16, H - 54, W - 32, 38);
      ctx.fillStyle = '#e2e8f0';
      ctx.font = 'bold 16px monospace';
      ctx.fillText(`Step ${st.step}/${run.steps.length} · ${st.action} -> ${cleanHudTarget(st.target)}`, 28, H - 29, W - 445);
      ctx.fillStyle = '#34d399';
      ctx.font = 'bold 15px monospace';
      ctx.fillText(`~${run.tokensSavedEst} tok saved · ~${(run.timeSavedMsEst / 1000).toFixed(1)}s saved`, W - 395, H - 29);

      await new Promise((r) => setTimeout(r, 34));
    }
    prevX = tx;
    prevY = ty;
  }

  recorder.stop();
  const blob = await done;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `drishti-replay-${run.id}.webm`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
