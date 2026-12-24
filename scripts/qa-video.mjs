import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// A recipe records `cast` or `webm` next to the main MP4; the simulator writes the MP4 itself.
// ffmpeg brings ffprobe, which checks every main video.
const TOOLS = { cast: ['agg', 'ffmpeg'], webm: ['ffmpeg'], mp4: ['ffmpeg'] };
export const RECORDINGS = Object.keys(TOOLS);
export const recordingBeside = (mainVideo, format) => mainVideo.replace(/\.mp4$/, `.${format}`);

// Called before a pass opens: opening clears the previous confirmation.
export function requireVideoTools(format) {
  const missing = TOOLS[format].filter(tool => {
    const { error, status } = spawnSync(tool, [tool === 'agg' ? '--version' : '-version'], { stdio: 'ignore' });
    return error || status !== 0;
  });
  if (missing.length) throw new Error(`QA не начата: для видео не запускается ${missing.join(' и ')}. Установите: brew install ${missing.join(' ')}`);
}

const reason = result => result.error?.code ?? result.signal ?? result.stderr.trim().split('\n').slice(-3).join(' ');

export function checkQaVideo(file) {
  const result = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', file], { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`главное видео не читается, ffprobe: ${reason(result)}`);
  const { streams = [], format = {} } = JSON.parse(result.stdout);
  if (!streams.length || !(Number(format.duration) > 0)) throw new Error('в главном видео нет изображения или длительности');
}

export function convertQaVideo({ from, to, timeout }) {
  // The target appears only when complete, and an earlier one steps aside: a failure leaves no video. The source stays in place.
  const gif = `${to}.${process.pid}.gif`, part = `${to}.${process.pid}.part`;
  const run = (tool, args) => {
    const result = spawnSync(tool, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'ignore', 'pipe'] });
    if (result.error || result.status !== 0) throw new Error(`видео не переведено в MP4, ${tool}: ${reason(result)}`);
  };
  if (fs.existsSync(to)) fs.renameSync(to, `${to}.${Date.now()}.old`);
  try {
    const terminal = path.extname(from) === '.cast';
    if (terminal) run('agg', ['-q', '--idle-time-limit', '3', '--font-size', '16', '--fps-cap', '10', '--last-frame-duration', '5', from, gif]);
    run('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', terminal ? gif : from, '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      // A constant rate keeps the hold of the last GIF frame, which ffmpeg otherwise shortens.
      '-movflags', '+faststart', '-vf', `${terminal ? 'fps=10,' : ''}scale=trunc(iw/2)*2:trunc(ih/2)*2`, '-f', 'mp4', part]);
    fs.renameSync(part, to);
    return to;
  } finally { for (const file of [gif, part]) fs.rmSync(file, { force: true }); }
}
