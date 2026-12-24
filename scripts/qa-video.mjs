import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// A recipe records `cast` or `webm` next to the main MP4; the simulator writes the MP4 itself.
// ffmpeg and ffprobe, one package, check every main video.
const TOOLS = { cast: ['agg', 'ffmpeg', 'ffprobe'], webm: ['ffmpeg', 'ffprobe'], mp4: ['ffmpeg', 'ffprobe'] };
export const RECORDINGS = Object.keys(TOOLS);
export const recordingBeside = (mainVideo, format) => mainVideo.replace(/\.mp4$/, `.${format}`);

// Called before a pass opens: opening clears the previous confirmation.
export function requireVideoTools(format) {
  const missing = TOOLS[format].filter(tool => {
    const { error, status } = spawnSync(tool, [tool === 'agg' ? '--version' : '-version'], { stdio: 'ignore' });
    return error || status !== 0;
  });
  const packages = new Set(missing.map(tool => tool === 'ffprobe' ? 'ffmpeg' : tool));
  if (missing.length) throw new Error(`QA не начата: для видео не запускается ${missing.join(' и ')}. Установите: brew install ${[...packages].join(' ')}`);
}

const reason = result => result.error?.code ?? result.signal ?? result.stderr.trim().split('\n').slice(-3).join(' ');

export function checkQaVideo(file) {
  const run = (tool, args) => {
    // A long healthy recording can print many timestamp warnings: only the exit code decides.
    const result = spawnSync(tool, ['-v', 'error', ...args], { encoding: 'utf8', maxBuffer: Infinity });
    if (result.error || result.status !== 0) throw new Error(`главное видео не читается, ${tool}: ${reason(result)}`);
    return result.stdout;
  };
  const { streams: [video], format } = JSON.parse(run('ffprobe', ['-count_packets', '-select_streams', 'v:0',
    '-show_entries', 'stream=nb_frames,nb_read_packets:format=format_name', '-of', 'json', file]));
  if (!format.format_name.includes('mp4')) throw new Error(`главное видео не MP4, а ${format.format_name}`);
  // Decoding misses a file cut exactly between frames; the header still names the full count.
  if (!(video?.nb_read_packets > 0) || video.nb_read_packets !== (video.nb_frames ?? video.nb_read_packets))
    throw new Error('в главном видео нет изображения или оно обрезано');
  run('ffmpeg', ['-nostdin', '-xerror', '-i', file, '-map', '0:v:0', '-f', 'null', '-']);
}

export function convertQaVideo({ from, to, timeout }) {
  // The simulator records the main video itself.
  if (fs.existsSync(from) && fs.existsSync(to) && fs.realpathSync(from) === fs.realpathSync(to)) return to;
  // The target appears only when complete, and an earlier one steps aside: a failure leaves no video. The source stays in place.
  const gif = `${to}.${process.pid}.gif`, part = `${to}.${process.pid}.part`;
  const run = (tool, args) => {
    const result = spawnSync(tool, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'ignore', 'pipe'] });
    if (result.error || result.status !== 0) throw new Error(`видео не переведено в MP4, ${tool}: ${reason(result)}`);
  };
  if (fs.existsSync(to)) fs.renameSync(to, `${to}.old`);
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
